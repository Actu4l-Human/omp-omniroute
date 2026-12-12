import {createAssistantMessageEventStream,streamSimple,type AssistantMessage,type AssistantMessageEventStream,type Model,type Api,type Context,type SimpleStreamOptions,type StreamOptions,type OpenAICompletionsOptions,type OpenAIResponsesOptions,type AnthropicOptions} from '@oh-my-pi/pi-ai';
import type * as builtins from '@oh-my-pi/pi-ai/providers/register-builtins';
import {usesChatAdapter} from './catalog.ts';
import {applyReportedCost} from './cost.ts';
import {buildRequestHeaders,createRequestObserver,sessionTag,type RequestControls,type RequestRecord} from './telemetry.ts';

export interface AdapterSettings extends RequestControls {reportedCost:boolean;inspectRequests:boolean;}
export interface AdapterDependencies {
  getSettings():AdapterSettings;
  getPricingStatus?(modelId:string):string|undefined;
  getSessionId?():string|undefined;
  getSecrets?():string[];
  /** Session IDs route the observation locally; they are not part of the record. */
  onRequest?(record:RequestRecord,sessionId?:string,parentSessionId?:string):void;
}
type NativeChatStreams=Pick<typeof builtins,'streamOpenAICompletions'|'streamOpenAIResponses'|'streamAnthropic'>;
type FetchImpl=NonNullable<SimpleStreamOptions['fetch']>;
/** Refuse to follow redirects on chat requests: the API key must only reach the configured gateway origin. */
export function rejectRedirects(base:FetchImpl):FetchImpl {
  const guarded:FetchImpl=async(input,init)=>{
    const response=await base(input,{...init,redirect:'manual'});
    if((response.status>=300&&response.status<400)||response.type==='opaqueredirect'){
      void response.body?.cancel().catch(()=>{});
      throw new Error('OmniRoute chat request was redirected; refusing to follow redirects');
    }
    return response;
  };
  if(base.preconnect)guarded.preconnect=base.preconnect;
  return guarded;
}
// OMP otherwise prefers a configured Authorization over the resolved request key.
// Leave bearer construction (including the no-auth sentinel) to OMP's OpenAI transports.
function withoutAuthorization<T extends {headers?:Record<string,string>}>(source:T):T {
  let headers:Record<string,string>|undefined;
  for(const name in source.headers){
    if(name.toLowerCase()!=='authorization')continue;
    headers??={...source.headers};
    delete headers[name];
  }
  return headers?{...source,headers}:source;
}
function snapshotPricing(model:Model<Api>):string {
  const {input,output,cacheRead,cacheWrite}=model.cost;
  if(input>0||output>0||cacheRead>0||cacheWrite>0)return 'estimated';
  if(model.pricingStatus==='unknown'||model.pricingStatus==='variable')return model.pricingStatus;
  // OMP drops custom pricingStatus. mapCatalog marks every placeholder on the
  // dispatched name, leaving explicit zero-rate cards unmarked even offline.
  return / \[price (unknown|variable)\](?: \[credit-metered\])?$/.exec(model.name)?.[1]??'estimated';
}
/** Provider-scoped wrapper. The native API is never replaced globally. */
export function createOmniRouteStream(deps:AdapterDependencies, nativeStreams?:NativeChatStreams) {
  // Both entry points share observation and headers; only the legacy adapter
  // re-enters the host dispatcher to translate its simple options.
  const stream = <T extends SimpleStreamOptions | StreamOptions>(model:Model<Api>,options:T,delegate:(options:T)=>AssistantMessageEventStream):AssistantMessageEventStream=>{
    const settings=deps.getSettings();
    const enabled=usesChatAdapter(settings);
    const sessionId=options.sessionId??(enabled?deps.getSessionId?.():undefined);
    const parentSessionId=options.parentSessionId;
    const headers=enabled?buildRequestHeaders(settings,sessionId,options.headers):options.headers;
    const nativeOptions={...options,headers,fetch:rejectRedirects(options.fetch??fetch)};
    if(settings.stickySessions){
      // OMP builds native session headers and the implicit OpenAI prompt_cache_key
      // from these options after merging headers. Keep independent cache keys intact.
      if(sessionId)nativeOptions.sessionId=headers?.['X-Session-Id'];
      if(parentSessionId)nativeOptions.parentSessionId=model.api==='anthropic-messages'?undefined:sessionTag(parentSessionId);
      if(options.promptCacheKey&&options.promptCacheKey===sessionId)nativeOptions.promptCacheKey=nativeOptions.sessionId;
      else if(options.promptCacheKey&&options.promptCacheKey===parentSessionId)nativeOptions.promptCacheKey=nativeOptions.parentSessionId;
      // Handoff compaction uses the owner's cache key but sends no parent ID.
      else if(options.promptCacheKey&&options.promptCacheKey===sessionId?.replace(/:side:\d+$/,''))nativeOptions.promptCacheKey=sessionTag(options.promptCacheKey);
    }
    if(!settings.reportedCost&&!settings.inspectRequests) return delegate(nativeOptions);
    const output=createAssistantMessageEventStream();
    const secrets:string[]=[];
    if(settings.inspectRequests){
      secrets.push(...(deps.getSecrets?.()??[]));
      if(typeof options.apiKey==='string')secrets.push(options.apiKey);
      if(sessionId)secrets.push(sessionId);
      if(parentSessionId)secrets.push(parentSessionId);
    }
    const pricing=settings.inspectRequests?deps.getPricingStatus?.(model.id)??snapshotPricing(model):undefined;
    const observer=createRequestObserver(model.id,pricing,Date.now(),secrets,settings.inspectRequests);
    const account=(message:AssistantMessage)=>{
      const cost=message.usage.cost;
      const originalTotal=cost.total;
      const reported=observer.reportedCost;
      if(settings.reportedCost&&reported!==undefined)applyReportedCost(cost,reported);
      return originalTotal;
    };
    let recorded=false;
    const finish=(message:AssistantMessage|{stopReason:string})=>{
      if(recorded)return;recorded=true;
      const originalTotal='usage' in message?account(message):undefined;
      if(!settings.inspectRequests)return;
      try{deps.onRequest?.(observer.finish(message,Date.now(),originalTotal),sessionId,parentSessionId);}catch{/* Observability must not break inference. */}
    };
    void(async()=>{
      try {
        const inner=delegate({
          ...nativeOptions,
          onPayload:async(payload,wireModel,signal)=>{
            let sent:unknown;
            try{
              const replacement=await options.onPayload?.(payload,wireModel,signal);
              if(settings.inspectRequests)sent=replacement===undefined?payload:replacement;
              return replacement;
            }finally{
              // Retire a tokenless attempt even if the new payload hook rejects before HTTP.
              try{observer.payload(sent);}catch{/* Inspection must not break inference. */}
            }
          },
          onProviderRetry:(retry,wireModel)=>{
            observer.retry(retry);
            options.onProviderRetry?.(retry,wireModel);
          },
          onResponse:async(response,wireModel,signal)=>{observer.response(response);await options?.onResponse?.(response,wireModel,signal);},
          onDiscardedAttempt:(message,reason)=>{
            // OMP journals this attempt separately. Settle it before the observer resets.
            account(message);
            try{observer.discarded(message,reason);}catch{/* Observability must not break inference. */}
            options?.onDiscardedAttempt?.(message,reason);
          },
          onSseEvent:(event,wireModel)=>{observer.sse(event.data,event.event);options?.onSseEvent?.(event,wireModel);},
        });
        for await(const event of inner) {
          if(settings.inspectRequests&&(event.type==='text_delta'||event.type==='thinking_delta'||event.type==='toolcall_delta'))observer.delta(event.delta);
          if(event.type==='done'||event.type==='error') {
            const message=event.type==='done'?event.message:event.error;
            finish(message);
          }
          output.push(event);
        }
        if(!output.done) {
          const result=await inner.result();
          finish(result);output.end(result);
        }
      }catch(error){finish({stopReason:options?.signal?.aborted?'aborted':'error'});output.fail(error);}
    })();
    return output;
  };
  const legacyChat=<T extends SimpleStreamOptions>(model:Model<Api>,context:Context,options:T,
    send:(chat:Model<'openai-completions'>,context:Context,options:T)=>AssistantMessageEventStream)=>{
    // The outer dispatch owns the permit, callback and loop guard.
    const guarded=options.waitForTerminalDrain===undefined?options:{
      ...options,maxInFlightRequests:{},beforeDispatch:undefined,loopGuard:{...options.loopGuard,enabled:false},
    };
    const chat={...model,api:'openai-completions'} as Model<'openai-completions'>;
    return stream(chat,guarded,opts=>send(chat,context,opts));
  };
  const legacy=(model:Model<Api>,context:Context,options:SimpleStreamOptions={})=>{
    if(typeof options.apiKey==='string'){
      model=withoutAuthorization(model);
      options=withoutAuthorization(options);
    }
    return legacyChat(model,context,options,streamSimple);
  };
  const native=nativeStreams && ((model:Model<Api>,context:Context,options:StreamOptions)=>{
    if(model.api!=='anthropic-messages'&&typeof options.apiKey==='string'){
      model=withoutAuthorization(model);
      options=withoutAuthorization(options);
    }
    const tierOptions=/^(?:gh|github|ghe-copilot)\//.test(model.id)?{...options,serviceTier:undefined}:options;
    switch(model.api) {
      case 'omniroute-chat':
        // A raw dispatch can retain an old row after recovery. Re-entering
        // streamSimple here would run this provider hook and observe it twice.
        return legacyChat(model,context,tierOptions,nativeStreams.streamOpenAICompletions);
      case 'openai-responses': {
        const chat=model as Model<'openai-responses'>;
        const responseOptions:OpenAIResponsesOptions={...tierOptions,statefulResponses:false,storeResponses:false,preferWebsockets:false};
        return stream(chat,responseOptions,opts=>nativeStreams.streamOpenAIResponses(chat,context,opts));
      }
      case 'anthropic-messages': {
        const chat=model as Model<'anthropic-messages'>;
        const headers={...options.headers};
        if(options.apiKey){
          for(const name of Object.keys(headers))if(name.toLowerCase()==='authorization')delete headers[name];
          headers.Authorization=`Bearer ${options.apiKey}`;
        }
        const messagesOptions:AnthropicOptions={...options,headers,isOAuth:false,omitClaudeCodeAppHeaders:true,statefulResponses:false};
        return stream(chat,messagesOptions,opts=>nativeStreams.streamAnthropic(chat,context,opts));
      }
      case 'openai-completions': {
        const chat=model as Model<'openai-completions'>;
        const completionOptions:OpenAICompletionsOptions=tierOptions;
        const settings=deps.getSettings();
        if(!usesChatAdapter(settings))return nativeStreams.streamOpenAICompletions(chat,context,completionOptions);
        return stream(chat,completionOptions,opts=>nativeStreams.streamOpenAICompletions(chat,context,opts));
      }
      default: throw new Error('Unsupported OmniRoute chat API');
    }
  });
  return Object.assign(legacy,{native});
}
