import type {Api,AssistantMessage,DiscardedAttemptReason,Model,StreamOptions} from '@oh-my-pi/pi-ai';
import {populateResponsesUsageFromResponse} from '@oh-my-pi/pi-ai/providers/openai-shared';
import {calculateCost} from '@oh-my-pi/pi-catalog/models';
import {applyReportedCost,nonnegative} from './cost.ts';
import type {AttemptObserver} from './telemetry.ts';

/** OmniRoute's tiers partition existing writes; they never add tokens. OMP
 * prices the remainder at the flat rate when only one tier was reported. */
function translatedTtl(frame:Record<string,unknown>,details:Record<string,unknown>|undefined,writes:number) {
  const tiers=frame.cache_creation??details?.cache_creation;
  if(!writes||!tiers||typeof tiers!=='object'||Array.isArray(tiers))return;
  const status=frame.cache_creation_tier_status??details?.cache_creation_tier_status;
  if(status==='invalid'||status==='inconsistent')return;
  const {ephemeral_5m_input_tokens:five,ephemeral_1h_input_tokens:hour}=tiers as Record<string,unknown>;
  const ephemeral5m=nonnegative(five??0);
  const ephemeral1h=nonnegative(hour??0);
  if(ephemeral5m===undefined||ephemeral1h===undefined||!Number.isSafeInteger(ephemeral5m)||!Number.isSafeInteger(ephemeral1h))return;
  const sum=ephemeral5m+ephemeral1h;
  if(!sum||sum>writes||(five!=null&&hour!=null&&sum!==writes))return;
  return {...(ephemeral5m?{ephemeral5m}:{}),...(ephemeral1h?{ephemeral1h}:{})};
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
  let sawCounters=false;
  const message=():AssistantMessage=>({
    role:'assistant',api:model.api,provider:model.provider,model:model.id,content:[],timestamp,stopReason:'error',
    usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,
      cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},
  });
  // Messages updates are cumulative snapshots with optional fields. Responses
  // clears its failed output *before* notifying the host of an internal retry.
  function usage(frame:Record<string,unknown>,event:string) {
    const chat=model.api==='openai-completions';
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
    const details=(chat?frame.prompt_tokens_details:frame.input_tokens_details) as Record<string,unknown>|undefined;
    const creation=nonnegative(details?.cache_creation_tokens);
    const native=nonnegative(details?.cache_write_tokens);
    const writes=creation??native??0;
    if(!counters&&!writes)return; // A later charge-only frame must not erase token evidence.
    sawCounters=true;
    // OMP expects writes inside the prompt. OmniRoute's Claude translation can
    // report them separately; Responses normally folds them back in already.
    const extra=details?.cache_creation_in_prompt===false?writes:0;
    const translated=extra>0||(creation!==undefined&&creation!==(native??0));
    const cttl=translatedTtl(frame,details,writes);
    // The SDK may recognize the write total but not Claude's TTL breakdown.
    // It can also throw before parsing Chat usage / clear a failed Responses attempt.
    if(!translated&&!cttl&&event!==(chat?'error':'response.failed'))return;
    const snapshot=message();
    if(chat){
      const u=snapshot.usage;
      u.cacheRead=nonnegative(details?.cached_tokens)??nonnegative(frame.cached_tokens)??nonnegative(frame.prompt_cache_hit_tokens)??0;
      u.cacheWrite=writes;
      u.input=Math.max(0,(prompt??0)+extra-u.cacheRead-writes);
      u.output=output??0;
      u.totalTokens=u.input+u.output+u.cacheRead+u.cacheWrite;
    }else{
      const total=nonnegative(frame.total_tokens);
      populateResponsesUsageFromResponse(snapshot,translated?{
        ...frame,input_tokens:(prompt??0)+extra,total_tokens:total===undefined?undefined:total+extra,
        input_tokens_details:{...details,cache_write_tokens:writes},
      }:frame);
    }
    if(cttl)snapshot.usage.cttl=cttl;
    observed=snapshot;
  }
  function charge(result:AssistantMessage) {
    const reported=observer.reportedCost;
    if(reportedCost&&reported!==undefined)applyReportedCost(result.usage.cost,reported);
  }
  function account(result:AssistantMessage,estimateUsage=false) {
    const interrupted=result.stopReason==='error'||result.stopReason==='aborted';
    const cleared=interrupted&&result.usage.totalTokens===0;
    // Native Messages can include more than the last snapshot. Only fall back
    // to that snapshot if cancellation or an error cleared the native usage.
    const inspected=observed&&(model.api!=='anthropic-messages'||cleared)?observed:result;
    const {usage}=inspected;
    const estimate=cleared&&!sawCounters?null:estimateUsage&&inspected!==result
      ?calculateCost(model,usage,inspected.timestamp).total:usage.cost.total;
    charge(result);
    return {estimate,usage};
  }
  function reset() {
    observed=undefined;
    sawCounters=false;
  }
  function discarded(result:AssistantMessage,reason:DiscardedAttemptReason) {
    // The journal consumes this attempt alone, not the delivered replacement.
    if(observed&&(result===observed||model.api!=='anthropic-messages')){
      if(result!==observed)result={...result,usage:{...result.usage,...observed.usage}};
      calculateCost(model,result.usage,result.timestamp);
    }
    charge(result);
    reset();
    observer.discarded(result,reason);
    try{onDiscardedAttempt?.(result,reason);}catch{/* Like OMP, don't fail inference on journal errors. */}
  }
  const begin:AttemptDispatch['begin']=(serializedBody)=>{
    // A host discard already consumed both its usage and its observed cost. A
    // cancelled backoff never reaches this point, so it keeps the original bill.
    if((observer.reportedCost??0)>0||(observed?.usage.totalTokens??0)>0){
      const prior=observed??message();
      const reason=observer.discardReason;
      if(reason==='empty-completion')prior.stopReason='stop';
      discarded(prior,reason);
    }else reset();
    timestamp=Date.now();
    observer.payload(undefined,serializedBody);
  };
  return {account,usage,discarded,begin,failedResponse:observer.failedResponse,failedTransport:observer.failedTransport};
}
