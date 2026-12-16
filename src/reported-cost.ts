import {createAssistantMessageEventStream,streamSimple,type AssistantMessage,type AssistantMessageEventStream,type Model,type Api,type Context,type SimpleStreamOptions,type StreamOptions,type OpenAICompletionsOptions,type OpenAIResponsesOptions,type AnthropicOptions,type ProviderLatch} from '@oh-my-pi/pi-ai';
import type * as builtins from '@oh-my-pi/pi-ai/providers/register-builtins';
import {usesChatAdapter} from './catalog.ts';
import {attemptAccounting,type AttemptDispatch} from './attempt.ts';
import {buildRequestHeaders,createRequestObserver,sessionTag,type RequestControls,type RequestRecord} from './telemetry.ts';

export interface AdapterSettings extends RequestControls {reportedCost:boolean;inspectRequests:boolean;}
export interface AdapterDependencies {
  getSettings():AdapterSettings;
  getPricingStatus?(modelId:string):string|undefined;
  getSessionId?():string|undefined;
  getInheritedPromptCacheKey?():string|undefined;
  getSecrets?():string[];
  /** Session IDs route the observation locally; they are not part of the record. */
  onRequest?(record:RequestRecord,sessionId?:string,parentSessionId?:string):void;
}
type NativeChatStreams=Pick<typeof builtins,'streamOpenAICompletions'|'streamOpenAIResponses'|'streamAnthropic'>;
type FetchImpl=NonNullable<SimpleStreamOptions['fetch']>;
const STEP_SUMMARY_SUFFIX='-step-summary';
/** Refuse to follow redirects on chat requests: the API key must only reach the configured gateway origin. */
export function rejectRedirects(base:FetchImpl,attempts?:AttemptDispatch):FetchImpl {
  const guarded:FetchImpl=async(input,init)=>{
    const post=attempts&&(init?.method??(input instanceof Request?input.method:'GET')).toUpperCase()==='POST'?attempts:undefined;
    post?.begin(typeof init?.body==='string'?init.body:undefined);
    let response:Response;
    try{response=await base(input,{...init,redirect:'manual'});}
    catch(error){post?.failedTransport();throw error;}
    if(post&&!response.ok)post.failedResponse(response.status);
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
function withoutCopilotTier<T extends SimpleStreamOptions|StreamOptions>(model:Model<Api>,options:T):T {
  return 'serviceTier' in options&&options.serviceTier&&/^(?:claude\/)?(?:gh|github|ghe-copilot)\//.test(model.id)?{...options,serviceTier:undefined}:options;
}
function chatDispatchModel(model:Model<Api>,options:Pick<SimpleStreamOptions,'disableReasoning'|'forceReasoningOff'>):Model<'openai-completions'> {
  const chat=model as Model<'openai-completions'>;
  const {compat}=chat;
  // OMP overlays registry-inferred extraBody after applying the caller's effort.
  // Do not let an inherited enable switch contradict Off or a fixed alias.
  const fixed=compat?.supportsReasoningParams===false && compat.omitReasoningEffort===true && compat.reasoningDisableMode==='omit';
  const off=compat?.reasoningDisableMode==='none-effort' && (options.disableReasoning || options.forceReasoningOff);
  const thinking=compat?.extraBody?.thinking;
  const enabled=thinking && typeof thinking==='object' && 'type' in thinking && thinking.type==='enabled';
  if(compat?.extraBody && thinking!==undefined && (fixed || off && enabled)){
    const {thinking:_thinking,...extraBody}=compat.extraBody;
    return {...chat,api:'openai-completions',compat:{...compat,extraBody}};
  }
  return model.api==='openai-completions'?chat:{...chat,api:'openai-completions'};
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
    if(!usesChatAdapter(settings))return delegate({...options,fetch:rejectRedirects(options.fetch??fetch)});
    const sessionId=options.sessionId??deps.getSessionId?.();
    const parentSessionId=options.parentSessionId;
    const headers=buildRequestHeaders(settings,sessionId,options.headers);
    const nativeOptions={...options,headers};
    const inheritedKey=settings.stickySessions?deps.getInheritedPromptCacheKey?.():undefined;
    const suffix=sessionId?.search(/:(?:side|tan):\d+$/)??-1;
    const sideOwner=suffix>0?sessionId?.slice(0,suffix):undefined;
    const summaryOwner=sessionId?.endsWith(STEP_SUMMARY_SUFFIX)?sessionId.slice(0,-STEP_SUMMARY_SUFFIX.length):undefined;
    if(settings.stickySessions){
      // OMP builds native session headers and the implicit OpenAI prompt_cache_key
      // from these options after merging headers. Keep independent cache keys intact.
      if(sessionId)nativeOptions.sessionId=headers?.['X-Session-Id'];
      if(parentSessionId)nativeOptions.parentSessionId=model.api==='anthropic-messages'?undefined:sessionTag(parentSessionId);
      // Handoff and /tan can use a rotated owner's wire ID without a parent
      // option, independently of the affinity inherited by the transcript.
      const key=options.promptCacheKey;
      if(key&&(key===sessionId||key===parentSessionId||key===inheritedKey||key===sideOwner)){
        nativeOptions.promptCacheKey=sessionTag(key);
      }
      // OMP's non-Anthropic provider metadata is exactly this single-field JSON
      // string. Don't parse, rewrite, or discard independently supplied user IDs.
      const userId=options.metadata?.user_id;
      if(typeof userId==='string'){
        const owner=[sessionId,parentSessionId,sideOwner,summaryOwner].find(id=>id&&userId===JSON.stringify({session_id:id}));
        if(owner)nativeOptions.metadata={...options.metadata,user_id:JSON.stringify({session_id:sessionTag(owner)})};
      }
    }
    if(!settings.reportedCost&&!settings.inspectRequests) return delegate({...nativeOptions,fetch:rejectRedirects(options.fetch??fetch)});
    // Positive cache reads let Chat finish before its trailing charge frame.
    // Complete OMP's bounded drain before a discard can advance this observer.
    if(model.api==='openai-completions')nativeOptions.waitForTerminalDrain=true;
    const output=createAssistantMessageEventStream();
    const secrets:string[]=[];
    if(settings.inspectRequests){
      secrets.push(...(deps.getSecrets?.()??[]));
      if(typeof options.apiKey==='string')secrets.push(options.apiKey);
      if(sessionId)secrets.push(sessionId);
      if(sideOwner)secrets.push(sideOwner);
      if(summaryOwner)secrets.push(summaryOwner);
      if(parentSessionId)secrets.push(parentSessionId);
      if(inheritedKey)secrets.push(inheritedKey);
    }
    const pricing=settings.inspectRequests?deps.getPricingStatus?.(model.id)??snapshotPricing(model):undefined;
    const observer=createRequestObserver(model.id,pricing,Date.now(),secrets,settings.inspectRequests);
    const attempts=attemptAccounting(model,observer,settings.reportedCost,options.onDiscardedAttempt);
    const onProviderLatch=options.onProviderLatch;
    let recorded=false;
    const finish=(message:AssistantMessage|{stopReason:string})=>{
      if(recorded)return;recorded=true;
      const billing='usage' in message?attempts.account(message,pricing==='estimated'):undefined;
      if(!settings.inspectRequests)return;
      try{deps.onRequest?.(observer.finish(message,Date.now(),billing?.estimate,billing?.usage),sessionId,parentSessionId);}catch{/* Observability must not break inference. */}
    };
    void(async()=>{
      try {
        const inner=delegate({
          ...nativeOptions,
          fetch:rejectRedirects(options.fetch??fetch,attempts),
          onPayload:async(payload,wireModel,signal)=>{
            const replacement=await options.onPayload?.(payload,wireModel,signal);
            if(settings.inspectRequests){
              try{observer.prepare(replacement===undefined?payload:replacement);}catch{/* Inspection must not break inference. */}
            }
            return replacement;
          },
          onProviderRetry:(retry,wireModel)=>{
            observer.retry(retry);
            options.onProviderRetry?.(retry,wireModel);
          },
          ...(settings.inspectRequests?{onProviderLatch:(latch:ProviderLatch)=>{
            try{observer.latch(latch);}catch{/* Inspection must not break the callback chain. */}
            onProviderLatch?.(latch);
          }}:{}),
          onResponse:async(response,wireModel,signal)=>{observer.response(response);await options?.onResponse?.(response,wireModel,signal);},
          onDiscardedAttempt:attempts.discarded,
          onSseEvent:(event,wireModel)=>{observer.sse(event.data,event.event,attempts.usage);options?.onSseEvent?.(event,wireModel);},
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
    const chat=chatDispatchModel(model,guarded);
    return stream(chat,guarded,opts=>send(chat,context,opts));
  };
  const legacy=(model:Model<Api>,context:Context,options:SimpleStreamOptions={})=>{
    if(typeof options.apiKey==='string'){
      model=withoutAuthorization(model);
      options=withoutAuthorization(options);
    }
    return legacyChat(model,context,withoutCopilotTier(model,options),(chat,ctx,opts)=>{
      // On a scoped legacy row the outer dispatcher already resolved auth and
      // took the permit. Re-entering streamSimple with the inner cap disabled
      // would also overwrite waitForTerminalDrain with false on OMP 19.5.1.
      if(!nativeStreams||options.waitForTerminalDrain===undefined||!opts.waitForTerminalDrain||typeof opts.apiKey!=='string'){
        return streamSimple(chat,ctx,opts);
      }
      return nativeStreams.streamOpenAICompletions(chat,ctx,{
        ...opts,apiKey:opts.apiKey,maxTokens:opts.maxTokens??chat.maxTokens??undefined,maxTokensExplicit:opts.maxTokens!==undefined,
        reasoning:chat.reasoning&&chat.thinking?opts.reasoning:undefined,
        disableReasoning:opts.disableReasoning||opts.forceReasoningOff,
      });
    });
  };
  const native=nativeStreams && ((model:Model<Api>,context:Context,options:StreamOptions)=>{
    if(model.api!=='anthropic-messages'&&typeof options.apiKey==='string'){
      model=withoutAuthorization(model);
      options=withoutAuthorization(options);
    }
    const tierOptions=withoutCopilotTier(model,options);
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
        const chat=chatDispatchModel(model,tierOptions);
        const completionOptions:OpenAICompletionsOptions=tierOptions;
        return stream(chat,completionOptions,opts=>nativeStreams.streamOpenAICompletions(chat,context,opts));
      }
      default: throw new Error('Unsupported OmniRoute chat API');
    }
  });
  return Object.assign(legacy,{native});
}
