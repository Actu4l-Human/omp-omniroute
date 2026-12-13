import type {Api,AssistantMessage,DiscardedAttemptReason,Model,StreamOptions} from '@oh-my-pi/pi-ai';
import {populateResponsesUsageFromResponse} from '@oh-my-pi/pi-ai/providers/openai-shared';
import {calculateCost} from '@oh-my-pi/pi-catalog/models';
import {applyReportedCost,nonnegative} from './cost.ts';
import type {AttemptObserver} from './telemetry.ts';

/** OMP journals its own replay-safe discards, but not provider-internal retries or
 * zero-token completions. Never retain the prompt, response body or raw error. */
export function attemptAccounting(model:Model<Api>,observer:AttemptObserver,
  reportedCost:boolean,onDiscardedAttempt:StreamOptions['onDiscardedAttempt']) {
  let timestamp=0;
  let input=0,output=0,cacheRead=0,cacheWrite=0;
  let cttl:AssistantMessage['usage']['cttl'];
  let failure:AssistantMessage|undefined;
  const message=():AssistantMessage=>({
    role:'assistant',api:model.api,provider:model.provider,model:model.id,content:[],timestamp,stopReason:'error',
    usage:{input,output,cacheRead,cacheWrite,...(cttl?{cttl}:{}),totalTokens:input+output+cacheRead+cacheWrite,
      cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},
  });
  // Messages updates are cumulative snapshots with optional fields. Responses
  // clears its failed output *before* notifying the host of an internal retry.
  function usage(frame:Record<string,unknown>,event:string) {
    if(model.api==='anthropic-messages'&&(event==='message_start'||event==='message_delta')){
      input=nonnegative(frame.input_tokens)??input;
      output=nonnegative(frame.output_tokens)??output;
      cacheRead=nonnegative(frame.cache_read_input_tokens)??cacheRead;
      cacheWrite=nonnegative(frame.cache_creation_input_tokens)??cacheWrite;
      // As in OMP's applyAnthropicUsageExtras, an omitted breakdown carries
      // forward; a supplied breakdown replaces both buckets, even at zero.
      const creation=frame.cache_creation as Record<string,unknown>|undefined;
      if(creation!=null){
        const ephemeral5m=nonnegative(creation.ephemeral_5m_input_tokens);
        const ephemeral1h=nonnegative(creation.ephemeral_1h_input_tokens);
        cttl=ephemeral5m||ephemeral1h?{...(ephemeral5m?{ephemeral5m}:{}),...(ephemeral1h?{ephemeral1h}:{})}:undefined;
      }
    }else if(model.api==='openai-responses'&&event==='response.failed'&&
      (frame.input_tokens!==undefined||frame.output_tokens!==undefined)){
      const failed=message();
      populateResponsesUsageFromResponse(failed,frame);
      failure=failed;
    }else if(model.api==='openai-completions'&&event==='error'){
      // In-band Chat errors throw before OMP parses the chunk's usage.
      const details=frame.prompt_tokens_details as Record<string,unknown>|undefined;
      cacheRead=nonnegative(details?.cached_tokens)??nonnegative(frame.cached_tokens)??nonnegative(frame.prompt_cache_hit_tokens)??0;
      cacheWrite=nonnegative(details?.cache_write_tokens)??0;
      input=Math.max(0,(nonnegative(frame.prompt_tokens)??0)-cacheRead-cacheWrite);
      output=nonnegative(frame.completion_tokens)??0;
    }
  }
  function charge(result:AssistantMessage) {
    const reported=observer.reportedCost;
    if(reportedCost&&reported!==undefined)applyReportedCost(result.usage.cost,reported);
  }
  function account(result:AssistantMessage,estimateFailure=false) {
    // Cancellation during a Responses retry wait delivers an empty native
    // result. Inspect the retained failure, but only bill the delivered result.
    const inspected=result.stopReason==='aborted'&&result.usage.totalTokens===0&&failure?failure:result;
    const {usage}=inspected;
    // response.failed bypasses native pricing. Never change OMP's totals just to estimate it.
    const estimate=estimateFailure&&model.api==='openai-responses'&&inspected.stopReason==='error'&&usage.totalTokens>0&&usage.cost.total===0
      ?calculateCost(model,{...usage,cost:{...usage.cost}},inspected.timestamp).total:usage.cost.total;
    charge(result);
    return {estimate,usage};
  }
  function reset() {
    input=output=cacheRead=cacheWrite=0;
    cttl=undefined;
    failure=undefined;
  }
  function discarded(result:AssistantMessage,reason:DiscardedAttemptReason) {
    charge(result);
    reset();
    observer.discarded(result,reason);
    try{onDiscardedAttempt?.(result,reason);}catch{/* Like OMP, don't fail inference on journal errors. */}
  }
  function begin() {
    // A host discard already consumed both its usage and its observed cost. A
    // cancelled backoff never reaches this point, so it keeps the original bill.
    if((observer.reportedCost??0)>0||(failure?.usage.totalTokens??0)>0||input+output+cacheRead+cacheWrite>0){
      const prior=failure??message();
      const reason=observer.discardReason;
      if(reason==='empty-completion')prior.stopReason='stop';
      if(prior.usage.totalTokens>0)calculateCost(model,prior.usage,prior.timestamp);
      discarded(prior,reason);
    }else reset();
    timestamp=Date.now();
    observer.payload();
  }
  return {account,usage,discarded,begin,failedResponse:observer.failedResponse};
}
