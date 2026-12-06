import {createAssistantMessageEventStream,streamSimple,type AssistantMessageEventStream,type Model,type Api,type Context,type SimpleStreamOptions,type StreamOptions,type OpenAICompletionsOptions,type OpenAIResponsesOptions,type AnthropicOptions} from '@oh-my-pi/pi-ai';
import type * as builtins from '@oh-my-pi/pi-ai/providers/register-builtins';
import {usesChatAdapter} from './catalog.ts';
import {applyReportedCost} from './cost.ts';
import {buildRequestHeaders,createRequestObserver,type RequestControls,type RequestRecord} from './telemetry.ts';

export interface AdapterSettings extends RequestControls {reportedCost:boolean;inspectRequests:boolean;}
export interface AdapterDependencies {
  getSettings():AdapterSettings;
  getPricingStatus?(modelId:string):string|undefined;
  getSessionId?():string|undefined;
  getSecrets?():string[];
  onRequest?(record:RequestRecord):void;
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
/** Provider-scoped wrapper. The native API is never replaced globally. */
export function createOmniRouteStream(deps:AdapterDependencies, nativeStreams?:NativeChatStreams) {
  // Both entry points share observation and headers; only the legacy adapter
  // re-enters the host dispatcher to translate its simple options.
  const stream = <T extends SimpleStreamOptions | StreamOptions>(model:Model<Api>,options:T,delegate:(options:T)=>AssistantMessageEventStream):AssistantMessageEventStream=>{
    const settings=deps.getSettings();
    const headers=usesChatAdapter(settings)?buildRequestHeaders(settings,options.sessionId??deps.getSessionId?.(),options.headers):options.headers;
    const nativeOptions={...options,headers,fetch:rejectRedirects(options.fetch??fetch)};
    if(!settings.reportedCost&&!settings.inspectRequests) return delegate(nativeOptions);
    const output=createAssistantMessageEventStream();
    const secrets=[...(deps.getSecrets?.()??[]),...(typeof options?.apiKey==='string'?[options.apiKey]:[])];
    const observer=createRequestObserver(model.id,deps.getPricingStatus?.(model.id),Date.now(),secrets);
    let recorded=false;
    const finish=(message:unknown)=>{
      if(recorded||!settings.inspectRequests)return;recorded=true;
      try{deps.onRequest?.(observer.finish(message));}catch{/* Observability must not break inference. */}
    };
    void(async()=>{
      try {
        const inner=delegate({
          ...nativeOptions,
          ...(settings.inspectRequests?{onPayload:async(payload,wireModel,signal)=>{
            const replacement=await options.onPayload?.(payload,wireModel,signal);
            try{observer.payload(replacement===undefined?payload:replacement);}catch{/* Inspection must not break inference. */}
            return replacement;
          }}:{}),
          onResponse:async(response,wireModel,signal)=>{observer.response(response);await options?.onResponse?.(response,wireModel,signal);},
          onDiscardedAttempt:(message,reason)=>{
            try{observer.discarded(message,reason);}catch{/* Observability must not break inference. */}
            options?.onDiscardedAttempt?.(message,reason);
          },
          onSseEvent:(event,wireModel)=>{observer.sse(event.data,event.event);options?.onSseEvent?.(event,wireModel);},
        });
        for await(const event of inner) {
          if(event.type==='done'||event.type==='error') {
            const message=event.type==='done'?event.message:event.error;
            if(settings.reportedCost&&observer.reportedCost!==undefined)applyReportedCost(message.usage.cost,observer.reportedCost);
            finish(message);
          }
          output.push(event);
        }
        if(!output.done) {
          const result=await inner.result();
          if(settings.reportedCost&&observer.reportedCost!==undefined)applyReportedCost(result.usage.cost,observer.reportedCost);
          finish(result);output.end(result);
        }
      }catch(error){finish({stopReason:options?.signal?.aborted?'aborted':'error'});output.fail(error);}
    })();
    return output;
  };
  const legacy=(model:Model<Api>,context:Context,options:SimpleStreamOptions={}):AssistantMessageEventStream=>{
    // The outer custom-API dispatch owns the permit, callback and loop guard.
    const guarded=options.waitForTerminalDrain===undefined?options:{
      ...options,maxInFlightRequests:{},beforeDispatch:undefined,loopGuard:{...options.loopGuard,enabled:false},
    };
    return stream(model,guarded,opts=>streamSimple({...model,api:'openai-completions'},context,opts));
  };
  const native=nativeStreams && ((model:Model<Api>,context:Context,options:StreamOptions)=>{
    const tierOptions=/^(?:gh|github)\//.test(model.id)?{...options,serviceTier:undefined}:options;
    switch(model.api) {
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
