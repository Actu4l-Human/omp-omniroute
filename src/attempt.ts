import type {Api,AssistantMessage,DiscardedAttemptReason,Model,StreamOptions} from '@oh-my-pi/pi-ai';
import {calculateOpenAIUsageAccounting,populateResponsesUsageFromResponse} from '@oh-my-pi/pi-ai/providers/openai-shared';
import {calculateCost} from '@oh-my-pi/pi-catalog/models';
import {applyReportedCost,nonnegative} from './cost.ts';
import {asRecord} from './gateway.ts';
import type {AttemptObserver} from './telemetry.ts';

interface OpenAIUsageEvidence {
  prompt?:number; output?:number; total?:number; read?:number; writes?:number;
  hit?:number; miss?:number; reasoning?:number;
  orchestrationInput?:number; orchestrationRead?:number; orchestrationOutput?:number;
  native30m?:number; native12h?:number;
  five?:number; hour?:number;
  exclusive?:boolean; translated?:boolean; needsInspection?:boolean; terminalTranslation?:boolean; aliasReconciliation?:boolean;
}

function updateTtl(state:OpenAIUsageEvidence,tiers:unknown,status:unknown) {
  const buckets=asRecord(tiers);
  const rawFive=buckets?.ephemeral_5m_input_tokens, rawHour=buckets?.ephemeral_1h_input_tokens;
  const five=nonnegative(rawFive),hour=nonnegative(rawHour);
  if(status==='invalid'||status==='inconsistent'||(tiers!=null&&!buckets)||
    (rawFive!=null&&!Number.isSafeInteger(five))||(rawHour!=null&&!Number.isSafeInteger(hour))){
    state.five=state.hour=undefined;
  }else{
    state.five=five??state.five;
    state.hour=hour??state.hour;
  }
}

/** OmniRoute's tiers partition existing writes; they never add tokens. OMP
 * prices the remainder at the flat rate when only one tier was reported. */
function translatedTtl({five,hour}:OpenAIUsageEvidence,writes:number) {
  const sum=(five??0)+(hour??0);
  if(!sum||sum>writes||(five!==undefined&&hour!==undefined&&sum!==writes))return;
  return {...(five?{ephemeral5m:five}:{}),...(hour?{ephemeral1h:hour}:{})};
}

export interface AttemptDispatch {
  begin(serializedBody?:string):void;
  failedResponse(status:number):void;
  failedTransport():void;
}

/** OMP journals its own replay-safe discards, but not provider-internal retries or
 * zero-token completions. Never retain the prompt, response body or raw error. */
export function attemptAccounting(model:Model<Api>,observer:AttemptObserver,
  reportedCost:boolean,onDiscardedAttempt:StreamOptions['onDiscardedAttempt']) {
  let timestamp=0;
  let observed:AssistantMessage|undefined;
  let evidence:OpenAIUsageEvidence|undefined;
  let sawCounters=false;
  const chat=model.api==='openai-completions';
  const message=():AssistantMessage=>({
    role:'assistant',api:model.api,provider:model.provider,model:model.id,content:[],timestamp,stopReason:'error',
    usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,
      cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},
  });
  // Wire usage updates are cumulative snapshots with optional fields. Responses
  // clears its failed output *before* notifying the host of an internal retry.
  function usage(frame:Record<string,unknown>,event:string) {
    const prompt=nonnegative(chat?frame.prompt_tokens:frame.input_tokens);
    const output=nonnegative(chat?frame.completion_tokens:frame.output_tokens);
    const counters=prompt!==undefined||output!==undefined||frame.total_tokens===0;
    if(model.api==='anthropic-messages'){
      if(event!=='message_start'&&event!=='message_delta')return;
      const u=(observed??=message()).usage;
      u.input=prompt??u.input;
      u.output=output??u.output;
      u.cacheRead=nonnegative(frame.cache_read_input_tokens)??u.cacheRead;
      u.cacheWrite=nonnegative(frame.cache_creation_input_tokens)??u.cacheWrite;
      u.totalTokens=u.input+u.output+u.cacheRead+u.cacheWrite;
      sawCounters||=counters||u.totalTokens>0;
      // As in OMP's applyAnthropicUsageExtras, an omitted breakdown carries
      // forward; a supplied breakdown replaces both buckets, even at zero.
      const creation=frame.cache_creation as Record<string,unknown>|undefined;
      if(creation!=null){
        const ephemeral5m=nonnegative(creation.ephemeral_5m_input_tokens);
        const ephemeral1h=nonnegative(creation.ephemeral_1h_input_tokens);
        if(ephemeral5m||ephemeral1h)u.cttl={...(ephemeral5m?{ephemeral5m}:{}),...(ephemeral1h?{ephemeral1h}:{})};
        else delete u.cttl;
      }
      return;
    }
    const details=asRecord(chat?frame.prompt_tokens_details:frame.input_tokens_details);
    const hit=nonnegative(frame.prompt_cache_hit_tokens),miss=nonnegative(frame.prompt_cache_miss_tokens);
    const read=nonnegative(details?.cached_tokens)??(chat?nonnegative(frame.cached_tokens)??hit??nonnegative(frame.cachedContentTokenCount):hit);
    const creation=nonnegative(details?.cache_creation_tokens);
    const native=nonnegative(details?.cache_write_tokens);
    const writes=creation??native;
    const tiers=frame.cache_creation??details?.cache_creation;
    const nativeTiers=chat?undefined:asRecord(details?.cache_write_tokens_details??frame.cache_write_tokens_details);
    const native30m=nonnegative(nativeTiers?.ttl_30m_tokens),native12h=nonnegative(nativeTiers?.ttl_12h_tokens);
    const hasCounters=counters||read!==undefined||writes!==undefined||native30m!==undefined||native12h!==undefined;
    if(!evidence&&!hasCounters&&!tiers)return;
    sawCounters||=hasCounters;
    const state=evidence??={};
    // Only the latest supplied value for each counter is evidence. In
    // particular a details-only frame can carry writes but no prompt total.
    state.needsInspection=event===(chat?'error':'response.failed')||
      (prompt===undefined&&(state.prompt??0)>0)||(output===undefined&&(state.output??0)>0)||
      (read===undefined&&(state.read??0)>0)||(writes===undefined&&(state.writes??0)>0);
    state.total=nonnegative(frame.total_tokens)??
      ((prompt===undefined||prompt===state.prompt)&&(output===undefined||output===state.output)?state.total:undefined);
    state.prompt=prompt??state.prompt;
    state.output=output??state.output;
    state.read=read??state.read;
    state.hit=hit??state.hit;
    state.miss=miss??state.miss;
    const outputDetails=asRecord(chat?frame.completion_tokens_details:frame.output_tokens_details);
    state.reasoning=nonnegative(outputDetails?.reasoning_tokens)??state.reasoning;
    if(!chat){
      state.orchestrationInput=nonnegative(details?.orchestration_input_tokens)??state.orchestrationInput;
      state.orchestrationRead=nonnegative(details?.orchestration_input_cached_tokens)??state.orchestrationRead;
      state.orchestrationOutput=nonnegative(outputDetails?.orchestration_output_tokens)??state.orchestrationOutput;
      state.native30m=native30m??state.native30m;
      state.native12h=native12h??state.native12h;
    }
    if(writes!==undefined){
      state.writes=writes;
      state.translated=creation!==undefined&&creation!==(chat?native??0:native);
    }
    const included=details?.cache_creation_in_prompt;
    if(typeof included==='boolean')state.exclusive=!included;
    else if(prompt!==undefined&&native!==undefined&&creation===undefined)state.exclusive=false;
    if(chat&&prompt!==undefined)state.aliasReconciliation=native!==undefined&&native>0&&state.exclusive===true;
    // A sparse receipt can supplement inspection, but provisional prompt counts are not a final bill.
    if(!chat)state.terminalTranslation=prompt!==undefined&&creation!==undefined&&(state.translated||state.exclusive)&&
      (event==='response.completed'||event==='response.done'||event==='response.incomplete'||event==='response.failed');
    if(state.writes===0){
      state.five=state.hour=undefined;
    }else if(tiers!==undefined||state.five!==undefined||state.hour!==undefined){
      updateTtl(state,tiers,frame.cache_creation_tier_status??details?.cache_creation_tier_status);
    }
  }
  function openAISnapshot(state:OpenAIUsageEvidence,cttl?:AssistantMessage['usage']['cttl']) {
    const {writes,read,output,prompt,total,exclusive,hit,miss,reasoning}=state;
    // OMP expects writes inside the prompt; translated Claude can report them separately.
    const extra=exclusive?writes??0:0;
    const snapshot=message();
    if(chat){
      Object.assign(snapshot.usage,calculateOpenAIUsageAccounting({
        promptTokens:(prompt??0)+extra,outputTokens:output??0,cachedTokens:read??0,reasoningTokens:reasoning??0,
        cacheWriteOpenRouter:writes,cacheWriteDeepSeek:miss,hasDeepSeekCacheHitAndMiss:hit!==undefined&&miss!==undefined,
      }));
    }else{
      populateResponsesUsageFromResponse(snapshot,{
        input_tokens:(prompt??0)+extra,output_tokens:output,total_tokens:total===undefined?undefined:total+extra,
        prompt_cache_hit_tokens:hit,prompt_cache_miss_tokens:miss,
        input_tokens_details:{cached_tokens:read,cache_write_tokens:writes,
          cache_write_tokens_details:{ttl_30m_tokens:state.native30m,ttl_12h_tokens:state.native12h},
          orchestration_input_tokens:state.orchestrationInput,orchestration_input_cached_tokens:state.orchestrationRead},
        output_tokens_details:{reasoning_tokens:reasoning,orchestration_output_tokens:state.orchestrationOutput},
      });
    }
    cttl??=translatedTtl(state,snapshot.usage.cacheWrite);
    if(cttl)snapshot.usage.cttl=cttl;
    return snapshot;
  }
  function inspectOpenAI(cleared:boolean) {
    if(!evidence)return;
    const cttl=translatedTtl(evidence,evidence.writes??0);
    if(cleared||evidence.needsInspection||evidence.translated||evidence.exclusive||cttl){
      return openAISnapshot(evidence,cttl);
    }
  }
  function charge(result:AssistantMessage) {
    const reported=observer.reportedCost;
    // Native Messages can sum priced iterations independently of each bucket.
    if(reportedCost&&reported!==undefined)applyReportedCost(result.usage.cost,reported);
  }
  function account(result:AssistantMessage,estimateUsage=false) {
    const interrupted=result.stopReason==='error'||result.stopReason==='aborted';
    const cleared=interrupted&&result.usage.totalTokens===0;
    // Native Messages can include more than the last snapshot. Only fall back
    // to that snapshot if cancellation or an error cleared the native usage.
    let inspected=(model.api==='anthropic-messages'?(cleared?observed:undefined):inspectOpenAI(cleared))??result;
    if(!cleared&&(evidence?.terminalTranslation||evidence?.aliasReconciliation)&&inspected!==result){
      // Reuse OMP's normalized buckets. TTL pricing stays inspection-only; preserve native annotations.
      const {cost:_cost,cttl,...counters}=inspected.usage;
      Object.assign(result.usage,counters);
      calculateCost(model,result.usage,result.timestamp);
      if(!cttl)inspected=result;
    }
    const {usage}=inspected;
    const estimate=cleared&&!sawCounters?null:estimateUsage&&inspected!==result
      ?calculateCost(model,usage,inspected.timestamp).total:usage.cost.total;
    charge(result);
    return {estimate,usage};
  }
  function reset() {
    observed=undefined;
    evidence=undefined;
    sawCounters=false;
  }
  function retireDiscard(result:AssistantMessage,reason:DiscardedAttemptReason,original?:AssistantMessage) {
    charge(result);
    reset();
    observer.discarded(result,reason);
    const journal=reportedCost?result:original;
    if(journal)try{onDiscardedAttempt?.(journal,reason);}catch{/* Like OMP, don't fail inference on journal errors. */}
  }
  function discarded(original:AssistantMessage,reason:DiscardedAttemptReason) {
    let result=original;
    const snapshot=inspectOpenAI(result.usage.totalTokens===0);
    if(snapshot){
      result={...result,usage:{...result.usage,...snapshot.usage}};
      calculateCost(model,result.usage,result.timestamp);
    }
    retireDiscard(result,reason,original);
  }
  const begin:AttemptDispatch['begin']=(serializedBody)=>{
    // A genuine host discard has already cleared its snapshot. A cancelled
    // backoff never reaches this point, so it keeps the final attempt's bill.
    const prior=observed??(evidence&&openAISnapshot(evidence));
    if(observer.reportedCost!==undefined||(prior?.usage.totalTokens??0)>0){
      const result=prior??message();
      const reason=observer.discardReason;
      if(reason==='empty-completion')result.stopReason='stop';
      // An internal retry gets a synthetic journal entry only in accounting mode.
      if(prior&&reportedCost&&onDiscardedAttempt)calculateCost(model,result.usage,result.timestamp);
      retireDiscard(result,reason);
    }else reset();
    timestamp=Date.now();
    observer.payload(undefined,serializedBody);
  };
  return {account,usage,discarded,begin,failedResponse:observer.failedResponse,failedTransport:observer.failedTransport};
}
