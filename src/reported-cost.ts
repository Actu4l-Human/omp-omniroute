import {createAssistantMessageEventStream,resolveCacheRetention,streamSimple,type AssistantMessage,type AssistantMessageEventStream,type Model,type Api,type Context,type SimpleStreamOptions,type StreamOptions,type OpenAICompletionsOptions,type OpenAIResponsesOptions,type AnthropicOptions,type ProviderLatch,type ToolCall} from '@oh-my-pi/pi-ai';
import {resolveModelPolicy} from '@oh-my-pi/pi-catalog/compat/resolve';
import {hasResponsesVideoItems} from '@oh-my-pi/pi-ai/providers/openai-shared';
import {guardRemoteCompactionReplay} from './compaction.ts';
import type * as builtins from '@oh-my-pi/pi-ai/providers/register-builtins';
import {usesChatAdapter} from './catalog.ts';
import {attemptAccounting,type AttemptDispatch} from './attempt.ts';
import type {CompressionRequest} from './compression.ts';
import {readBoundedBody} from '@oh-my-pi/pi-utils';
import {auxiliaryOwner} from './session-routing.ts';
import {asRecord,MODEL_UNAVAILABLE_MESSAGE,readChatModelRejection} from './gateway.ts';
import {buildRequestHeaders,confirmedCacheHit,createRequestObserver,routeLabel,sessionTag,type RequestControls,type RequestRecord} from './telemetry.ts';

export interface AdapterSettings extends RequestControls {reportedCost:boolean;inspectRequests:boolean;compression?:CompressionRequest;}
export interface AdapterDependencies {
  getSettings():AdapterSettings;
  getPricingStatus?(modelId:string):string|undefined;
  getSessionId?():string|undefined;
  ownerTag?:string;
  getInheritedPromptCacheKey?():string|undefined;
  getSecrets?():string[];
  /** Recheck the exact deployment, catalog and bearer when native media actually leaves the host. */
  allowsMedia?(model:Model,key:string,video:boolean):boolean;
  /** Wrap the final authenticated chat fetch, inside both native and scoped dispatch. */
  wrapFetch?:(fetchImpl:FetchImpl,modelId:string,sessionId:string|undefined)=>FetchImpl;
  /** Session IDs route the observation locally; they are not part of the record. */
  onRequest?(record:RequestRecord,sessionId?:string,parentSessionId?:string):void;
  /** Per-dispatch accounting sink. The wire authority never enters a request record. */
  accounting?(model:Model,options:Pick<StreamOptions,'sessionId'|'parentSessionId'|'providerSessionState'|'parentProviderSessionState'|'stallSignal'>,
    retention:StreamOptions['cacheRetention']):(record:RequestRecord,key?:string,wire?:string)=>void;
}
type NativeChatStreams=Pick<typeof builtins,'streamOpenAICompletions'|'streamOpenAIResponses'|'streamAnthropic'>;
type FetchImpl=NonNullable<SimpleStreamOptions['fetch']>;
const STEP_SUMMARY_SUFFIX='-step-summary';
type ChatFetchObserver={
  authorize?(input:Parameters<FetchImpl>[0],init?:RequestInit):void;
  dispatch(input:Parameters<FetchImpl>[0],init?:RequestInit):void;
  response(response:Response,input:Parameters<FetchImpl>[0],init?:RequestInit):void|Promise<void>;
};
function chatPath(base:URL,path:string):boolean{
  const root=base.pathname.replace(/\/+$/,'');
  return path===`${root}/chat/completions`||path===`${root}/responses`||path===`${root}/messages`;
}

const refusalMessage='OmniRoute declined this request under its safety policy.';
const refusalFrameLimit=8192;
const refusalFrame=new TextEncoder().encode(`data: ${JSON.stringify({
  error:{type:'invalid_request_error',code:'sensitive_words_detected',message:refusalMessage},
})}\n\n`);

/** Chat's replay runs inside the SDK and its raw-frame hook is read-only.
 * Normalize just the terminal NewAPI refusal before the SDK classifies it. */
function normalizeChatPolicyStream(response:Response):Response {
  if(!response.body||response.body.locked||!/^text\/event-stream(?:\s*;|$)/i.test(response.headers.get('content-type')??''))return response;
  const decoder=new TextDecoder('utf-8',{fatal:true});
  let pending:Uint8Array|undefined,length=0,overflow=false;
  let hasLineBytes=false,afterCr=false,frameEnded=false,replaced=false;
  function rewrite(bytes:Uint8Array):Uint8Array {
    try{
      const text=decoder.decode(bytes);
      if(!text.includes('sensitive_words_detected')&&!text.includes('\\u'))return bytes;
      let data:string|undefined;
      for(const line of text.split(/\r\n|\r|\n/)){
        if(!line.startsWith('data:'))continue;
        const value=line.slice(line[5]===' '?6:5);
        data=data===undefined?value:`${data}\n${value}`;
      }
      const frame=data===undefined?undefined:asRecord(JSON.parse(data));
      const error=asRecord(frame?.error);
      if(error?.type==='server_error'&&error.code==='sensitive_words_detected'&&
        (frame?.choices===undefined||Array.isArray(frame.choices)&&frame.choices.length===0)){
        replaced=true;
        return refusalFrame;
      }
    }catch{/* Preserve malformed and unrelated frames for the native decoder. */}
    return bytes;
  }
  function emit(bytes:Uint8Array,complete:boolean,out:TransformStreamDefaultController<Uint8Array>):void {
    if(!overflow&&length+bytes.length>refusalFrameLimit){
      if(pending&&length)out.enqueue(pending.subarray(0,length));
      pending=undefined;length=0;overflow=true;
    }
    if(overflow){
      if(bytes.length)out.enqueue(bytes);
    }else if(complete&&!length){
      if(bytes.length)out.enqueue(rewrite(bytes));
    }else if(bytes.length){
      pending??=new Uint8Array(refusalFrameLimit);
      pending.set(bytes,length);
      length+=bytes.length;
    }
    if(complete){
      if(pending&&length){
        const original=pending.subarray(0,length),emitted=rewrite(original);
        out.enqueue(emitted);
        if(emitted===original)pending=undefined;
      }
      length=0;overflow=false;
    }
  }
  const body=response.body.pipeThrough(new TransformStream<Uint8Array,Uint8Array>({
    transform(chunk,out){
      let from=0;
      for(let i=0;i<chunk.length;i++){
        const byte=chunk[i]!;
        if(afterCr){
          afterCr=false;
          // A CR terminates its line immediately; an optional LF is only
          // the second byte of that terminator, not a new blank line.
          if(byte===10){
            if(frameEnded){
              if(!replaced)out.enqueue(chunk.subarray(i,i+1));
              from=i+1;
            }
            frameEnded=false;
            continue;
          }
          frameEnded=false;
        }
        if(byte!==13&&byte!==10){hasLineBytes=true;continue;}
        const crlf=byte===13&&chunk[i+1]===10;
        if(crlf)i++;
        afterCr=byte===13&&!crlf&&i===chunk.length-1;
        if(!hasLineBytes){
          replaced=false;
          emit(chunk.subarray(from,i+1),true,out);from=i+1;
          frameEnded=afterCr;
        }
        hasLineBytes=false;
      }
      if(from<chunk.length)emit(chunk.subarray(from),false,out);
    },
    flush(out){if(pending&&length)out.enqueue(rewrite(pending.subarray(0,length)));},
  }));
  const headers=new Headers(response.headers);
  headers.delete('content-length');
  return new Response(body,{status:response.status,statusText:response.statusText,headers});
}

// Request-scoped refusals must not trigger credential rotation (403) or a
// transient server retry (NewAPI 500). Inspection has already seen the wire status.
async function normalizeChatPolicyRefusal(response:Response,input:Parameters<FetchImpl>[0],init:RequestInit|undefined,baseUrl:string):Promise<Response>{
  const request=input instanceof Request?input:undefined;
  if((init?.method??request?.method??'GET').toUpperCase()!=='POST'||response.redirected)return response;
  const base=URL.parse(baseUrl),url=URL.parse(input instanceof Request?input.url:input);
  if(!base||url?.origin!==base.origin||!chatPath(base,url.pathname))return response;
  if(response.url){
    const actual=URL.parse(response.url);
    if(actual?.origin!==url.origin||actual.pathname!==url.pathname)return response;
  }
  const limit=refusalFrameLimit;
  if(!/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type')??'')||
    !response.body||response.body.locked||Number(response.headers.get('content-length'))>limit)return response;
  const caller=init?.signal??request?.signal;
  const deadline=AbortSignal.timeout(1000);
  const signal=caller?AbortSignal.any([caller,deadline]):deadline;
  try{
    caller?.throwIfAborted();
    const body=await readBoundedBody(response.clone(),limit,{signal});
    caller?.throwIfAborted();
    if(!body||body.truncated||deadline.aborted)return response;
    const payload=asRecord(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(body.bytes)));
    const error=asRecord(payload?.error);
    if(response.status===403){
      if(error?.type!=='invalid_request_error'||error.code!=='cyber_policy')return response;
    }else if(error?.code!=='sensitive_words_detected'||(error.type!=='server_error'&&error.type!=='invalid_request_error'))return response;
  }catch{
    if(!caller?.aborted)return response;
    void response.body.cancel().catch(()=>{});
    throw caller.reason;
  }
  void response.body.cancel().catch(()=>{});
  return new Response(refusalMessage,{
    status:422,headers:{'content-type':'text/plain; charset=utf-8','x-should-retry':'false'},
  });
}

/** Refuse to follow redirects on chat requests: the API key must only reach the configured gateway origin. */
export function rejectRedirects(base:FetchImpl,attempts?:AttemptDispatch,observe?:ChatFetchObserver,chatBaseUrl?:string,messages=false):FetchImpl {
  const chatBase=chatBaseUrl?URL.parse(chatBaseUrl):null;
  const root=chatBase?.pathname.replace(/\/+$/,'');
  const guarded:FetchImpl=async(input,init)=>{
    const request=input instanceof Request?input:undefined;
    const post=(init?.method??request?.method??'GET').toUpperCase()==='POST';
    const url=post&&chatBase?URL.parse(input instanceof Request?input.url:input):null;
    const sameOrigin=chatBase!==null&&url?.origin===chatBase.origin;
    if(messages&&sameOrigin&&url.pathname===`${root}/messages`){
      const headers=new Headers(init?.headers??request?.headers);
      if(headers.has('x-app')||headers.has('anthropic-dangerous-direct-browser-access')){
        // The trusted relay is not the Claude Code app or a direct browser client.
        headers.delete('x-app');
        headers.delete('anthropic-dangerous-direct-browser-access');
        init={...init,headers};
      }
    }
    if(post){
      observe?.authorize?.(input,init);
      attempts?.begin(typeof init?.body==='string'?init.body:undefined);
      observe?.dispatch(input,init);
    }
    let response:Response;
    try{response=await base(input,{...init,redirect:'manual'});}
    catch(error){if(post)attempts?.failedTransport();throw error;}
    if(post&&!response.ok)attempts?.failedResponse(response.status);
    if((response.status>=300&&response.status<400)||response.type==='opaqueredirect'){
      void response.body?.cancel().catch(()=>{});
      throw new Error('omniroute chat request was redirected; refusing to follow redirects');
    }
    if(post){
      const observation=observe?.response(response,input,init);
      if(observation)await observation;
    }
    if(chatBaseUrl && (response.status===403 || response.status===500))return normalizeChatPolicyRefusal(response,input,init,chatBaseUrl);
    if(response.status===200&&sameOrigin&&url.pathname===`${root}/chat/completions`&&!response.redirected){
      const actual=response.url?URL.parse(response.url):url;
      if(actual?.origin===url.origin&&actual.pathname===url.pathname)return normalizeChatPolicyStream(response);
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
// Older hosts pre-resolve literal imports, even in branches they never run.
// Only newer hosts that set markupDefused and offer editPayload provide these helpers.
const markupModule='@oh-my-pi/pi-ai/utils/tool-markup-defuse';
const glyphModule='@oh-my-pi/pi-ai/utils/glyph-codec';
const extraEditEscape=/@@\u200b(?=\u200b+:(?:open|find|repn?|before|after)\b)/g;
// Undo the redundant layer while retaining the host's original edit protection.
const removeExtraEditEscape=(text:string)=>text.replace(extraEditEscape,'@@');
// The outer SDK assembles text from deltas, not the final message. After an
// escape, wait for text_end so a split opener is restored exactly once. The
// inner stream already holds the text; keep only its emitted prefix length.
function scopedQuotations(chat:Model,tools:Context['tools']){
  let sent=0,held=false;
  const editTools=tools?.filter(tool=>tool.editPayload);
  const restoredEdits=editTools?.length?new WeakSet<ToolCall>():undefined;
  const restoreEdit=async(call:ToolCall)=>{
    if(!restoredEdits||restoredEdits.has(call)||!editTools?.some(tool=>tool.name===call.name||tool.customWireName===call.name))return;
    restoredEdits.add(call);
    const {transformValue}:{transformValue?:(value:unknown,map:(text:string)=>string)=>unknown}=await import(glyphModule);
    if(transformValue)call.arguments=transformValue(call.arguments,removeExtraEditEscape) as ToolCall['arguments'];
  };
  const restore=async(text:string)=>{
    if(!text.includes('\u200b'))return text;
    const {restoreToolMarkup}:{restoreToolMarkup:(value:string,model:Model)=>string}=await import(markupModule);
    // Inline edit detection still runs in the agent loop. Never re-arm its headers.
    const protectedEdit='@@\u200b';
    // The custom and native layers both protect edit-tool headers. Remove
    // only the redundant escape; the inline parser still needs the original.
    const visible=text.split(protectedEdit).map(part=>restoreToolMarkup(part,chat)).join(protectedEdit);
    return restoredEdits?removeExtraEditEscape(visible):visible;
  };
  return {
    hold(delta:string){
      if(delta.includes('\u200b'))held=true;
      if(!held)sent+=delta.length;
      return held;
    },
    async end(text:string){
      const content=held?await restore(text):text;
      const tail=held?content.slice(sent):'';
      sent=0;held=false;
      return {content,tail};
    },
    restoreEdit,
    async finish(message:AssistantMessage){
      for(const block of message.content){
        if(block.type==='text')block.text=await restore(block.text);
        else if(block.type==='toolCall')await restoreEdit(block);
      }
    },
  };
}

// Reduce the prepared native request to capability flags, never a second copy of its attachments.
// Check the flags again at each physical POST: a catalog can retire while OMP waits to retry.
function mediaRequirements(payload:unknown){
  const row=asRecord(payload),input=row?.input;
  const videoTool=(tools:unknown)=>Array.isArray(tools) && tools.some(tool=>tool?.type==='video_read');
  let video=videoTool(row?.tools),audio=false;
  if(Array.isArray(input)){
    video||=hasResponsesVideoItems(input);
    for(const item of input){
      if(item?.type==='additional_tools')video||=videoTool(item.tools);
      if(Array.isArray(item?.content))audio||=item.content.some((part:unknown)=>asRecord(part)?.type==='input_audio');
    }
  }
  if(video || audio)return {id:row?.model,video};
}

/** Provider-scoped wrapper. The native API is never replaced globally. */
export function createOmniRouteStream(deps:AdapterDependencies, nativeStreams?:NativeChatStreams) {
  // Both entry points share observation and headers; only the legacy adapter
  // re-enters the host dispatcher to translate its simple options.
  const stream = <T extends SimpleStreamOptions | StreamOptions>(model:Model<Api>,options:T,delegate:(options:T)=>AssistantMessageEventStream,
    quotes?:ReturnType<typeof scopedQuotations>):AssistantMessageEventStream=>{
    const settings=deps.getSettings();
    const controls=usesChatAdapter(settings);
    const sessionId=options.sessionId??(controls||deps.wrapFetch?deps.getSessionId?.():undefined);
    const parentSessionId=options.parentSessionId;
    const headers=controls?buildRequestHeaders(settings,sessionId,options.headers,settings.compression):options.headers;
    const nativeOptions={...options,headers};
    const inheritedKey=settings.stickySessions?deps.getInheritedPromptCacheKey?.():undefined;
    const sideOwner=auxiliaryOwner(sessionId);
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
    const observe=settings.reportedCost||settings.inspectRequests;
    // Positive cache reads let Chat finish before its trailing charge frame.
    // Complete OMP's bounded drain before a discard can advance this observer.
    if(observe&&model.api==='openai-completions')nativeOptions.waitForTerminalDrain=true;
    const output=createAssistantMessageEventStream();
    let secrets:string[]|undefined;
    const getSecrets=()=>secrets??=[...(deps.getSecrets?.()??[]),
      ...[options.apiKey,sessionId,sideOwner,summaryOwner,parentSessionId,inheritedKey].filter((key):key is string=>typeof key==='string'&&key.length>0)];
    const pricing=settings.inspectRequests?deps.getPricingStatus?.(model.id)??snapshotPricing(model):undefined;
    const observer=observe?createRequestObserver(model.id,pricing,Date.now(),settings.inspectRequests?getSecrets():[],settings.inspectRequests,model.contextWindow??undefined):undefined;
    const attempts=observer&&attemptAccounting(model,observer,settings.reportedCost,options.onDiscardedAttempt);
    let upstreamModel:string|undefined,upstreamProvider:string|undefined;
    const account=settings.inspectRequests?deps.accounting?.(model,options,
      model.promptCache?resolveCacheRetention(options.cacheRetention,'short'):undefined):undefined;
    let authority:string|undefined,mixedAuthority=false;
    const base=URL.parse(model.baseUrl),origin=base?.origin;
    function noteAuth(headers:Headers):void {
      const bearer=headers.get('authorization')?.match(/^Bearer\s+(.+)$/i)?.[1];
      const apiKey=headers.get('x-api-key');
      const leaseOwner=headers.get('x-omniroute-lease-owner');
      const known=getSecrets();
      if(bearer&&!known.includes(bearer))known.push(bearer);
      if(apiKey&&!known.includes(apiKey))known.push(apiKey);
      if(leaseOwner&&!known.includes(leaseOwner))known.push(leaseOwner);
    }
    const checkMedia=model.api==='openai-responses' && deps.allowsMedia;
    // OMP retries a thrown fetch error even when no bytes were sent. Abort this delegate
    // on a local denial so a later refresh cannot turn a denied retry into an upload.
    const mediaFence=checkMedia?new AbortController():undefined;
    if(mediaFence)nativeOptions.signal=options.signal?AbortSignal.any([options.signal,mediaFence.signal]):mediaFence.signal;
    let media:{id:unknown;video:boolean}|undefined;
    if(checkMedia || observer){
      nativeOptions.onPayload=async(payload,wireModel,signal)=>{
        const replacement=await options.onPayload?.(payload,wireModel,signal);
        const prepared=replacement===undefined?payload:replacement;
        if(checkMedia)media=mediaRequirements(prepared);
        if(settings.inspectRequests){
          try{observer?.prepare(prepared);}catch{/* Inspection must not break inference. */}
        }
        return replacement;
      };
    }
    const guarded=rejectRedirects(options.fetch??fetch,attempts,{
      authorize(input,init){
        if(!media || !checkMedia)return;
        const url=URL.parse(input instanceof Request?input.url:input);
        const actual=new Headers(init?.headers??(input instanceof Request?input.headers:undefined));
        const key=actual.get('authorization')?.match(/^Bearer ([^\s,]+)$/i)?.[1];
        if(!base || url?.origin!==base.origin || url.pathname!==`${base.pathname.replace(/\/+$/,'')}/responses` ||
          media.id!==model.id || !key || actual.has('x-api-key') || !checkMedia(model,key,media.video)){
          const reason=new Error('OmniRoute media input requires a fresh verified Responses model for this credential. Refresh the catalog before sending attachments.');
          mediaFence!.abort(reason);
          throw reason;
        }
      },
      dispatch(input,init){
        upstreamModel=upstreamProvider=undefined;
        if(settings.inspectRequests){
          const actual=new Headers(init?.headers??(input instanceof Request?input.headers:undefined));
          noteAuth(actual);
          const url=input instanceof Request?input.url:input;
          const sameOrigin=origin!==undefined&&URL.parse(url)?.origin===origin;
          if(sameOrigin)observer?.compressionRequest(actual.get('x-omniroute-compression'));
          if(account){
            const bearer=actual.get('authorization')?.match(/^Bearer ([^\s,]+)$/i)?.[1];
            const candidate=actual.get('x-api-key') || bearer;
            if(!candidate || !sameOrigin || bearer && bearer!==candidate || authority && authority!==candidate)mixedAuthority=true;
            else authority=candidate;
          }
          if(actual.get('x-omniroute-no-cache')?.toLowerCase()==='true'||actual.get('cache-control')?.toLowerCase().includes('no-cache'))observer?.cacheBypassed();
        }
      },
      response(response,input,init){
        const requestUrl=URL.parse(input instanceof Request?input.url:input);
        const responseUrl=response.url?URL.parse(response.url):undefined;
        if(!base||requestUrl?.origin!==base.origin||response.redirected||(response.url&&responseUrl?.origin!==base.origin))return;
        if(!response.ok){
          observer?.failedRouting(response.headers);
          if(settings.inspectRequests&&observer&&response.status===400&&(!responseUrl||responseUrl.pathname===requestUrl.pathname)){
            if(chatPath(base,requestUrl.pathname)){
              return readChatModelRejection(response,init?.signal??(input instanceof Request?input.signal:undefined)).then(code=>{
                if(code==='model_not_supported')observer.noteModelUnavailable();
              });
            }
          }
          return;
        }
        if(confirmedCacheHit(response.headers.get('x-omniroute-cache'),response.headers.get('x-omniroute-cache-hit'))||
          response.headers.get('x-omniroute-idempotent')==='true')return;
        const rawModel=response.headers.get('x-omniroute-model'),rawProvider=response.headers.get('x-omniroute-provider');
        if(!rawModel&&!rawProvider)return;
        if(!settings.inspectRequests)noteAuth(new Headers(init?.headers??(input instanceof Request?input.headers:undefined)));
        const privateValues=getSecrets();
        upstreamModel=routeLabel(rawModel,privateValues);
        upstreamProvider=rawProvider&&/^[a-z\d][a-z\d._-]{0,159}$/i.test(rawProvider)?routeLabel(rawProvider,privateValues):undefined;
      },
    },model.baseUrl,model.api==='anthropic-messages');
    const wireFetch=deps.wrapFetch?.(guarded,model.id,sessionId)??guarded;
    const onProviderLatch=options.onProviderLatch;
    let recorded=false;
    const finish=(message:AssistantMessage|{stopReason:string})=>{
      if(recorded)return;recorded=true;
      const billing='usage' in message?attempts?.account(message,pricing==='estimated'):undefined;
      if(!observer||!settings.inspectRequests)return;
      try{
        const record=observer.finish(message,Date.now(),billing?.estimate,billing?.usage);
        try{account?.(record,mixedAuthority?undefined:authority,sessionId);}catch{/* Keep inspection independent of accounting. */}
        deps.onRequest?.(record,sessionId,parentSessionId);
      }catch{/* Observability must not break inference. */}
    };
    function describeFailure(message:AssistantMessage):AssistantMessage {
      if(mediaFence?.signal.aborted && !options.signal?.aborted){
        const reason=mediaFence.signal.reason.message;
        return {...message,stopReason:'error',errorMessage:reason,errorClassificationMessage:reason,errorStatus:undefined,errorId:undefined};
      }
      return message.stopReason==='error'&&observer?.modelUnavailable?{...message,
        errorMessage:MODEL_UNAVAILABLE_MESSAGE,errorClassificationMessage:MODEL_UNAVAILABLE_MESSAGE,errorId:400,
      }:message;
    }
    function attribute(message:AssistantMessage):AssistantMessage {
      if(message.stopReason==='error'||message.stopReason==='aborted'||options.signal?.aborted)return message;
      const served=message.upstreamModel===undefined&&message.model===model.id&&upstreamModel!==message.model?upstreamModel:undefined;
      const provider=message.upstreamProvider===undefined?upstreamProvider:undefined;
      // Preserve the native transport's replay identity and any signed model evidence.
      return served||provider?{...message,...(served?{upstreamModel:served}:{}),...(provider?{upstreamProvider:provider}:{})}:message;
    }
    void(async()=>{
      try {
        const inner=delegate(observer&&attempts?{
          ...nativeOptions,
          fetch:wireFetch,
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
        }:{...nativeOptions,fetch:wireFetch});
        for await(const event of inner) {
          if(settings.inspectRequests&&(event.type==='text_delta'||event.type==='thinking_delta'||event.type==='toolcall_delta'))observer?.delta(event.delta);
          if(quotes&&event.type==='toolcall_end')await quotes.restoreEdit(event.toolCall);
          if(quotes && event.type==='text_delta' && quotes.hold(event.delta))continue;
          if(quotes && event.type==='text_end'){
            const {content,tail}=await quotes.end(event.content);
            if(tail)output.push({type:'text_delta',contentIndex:event.contentIndex,partial:event.partial,delta:tail});
            output.push(content===event.content?event:{...event,content});
          }else if(event.type==='done'){
            const message=attribute(event.message);
            if(quotes)await quotes.finish(message);
            finish(message);output.push(message===event.message?event:{...event,message});
          }else if(event.type==='error'){
            const error=describeFailure(event.error);
            finish(error);output.push(error===event.error?event:{...event,reason:error.stopReason==='aborted'?'aborted':'error',error});
          }else output.push(event);
        }
        if(!output.done) {
          const result=describeFailure(attribute(await inner.result()));
          if(quotes)await quotes.finish(result);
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
    let chat=chatDispatchModel(model,guarded);
    let quotes:ReturnType<typeof scopedQuotations>|undefined;
    if(chat.compat===undefined){
      // The outer custom API can mark the context before it knows the native
      // call grammar. Both delegates must prepare the wire with that same grammar.
      const {compat}=resolveModelPolicy({...chat,api:'openai-completions',compat:chat.compatConfig});
      chat={...chat,compat};
      const pattern=compat.streamMarkupHealingPattern;
      // With in-band tools the host has already written live dialect syntax
      // and removed structured tools. Don't escape that syntax a second time.
      if(context.markupDefused && context.tools?.length && (compat.neutralizeDeepseekSpecialTokens || pattern && pattern!=='thinking')){
        quotes=scopedQuotations(chat,context.tools);
        const {markupDefused:_outer,...wire}=context;
        context=wire;
      }
    }
    return stream(chat,guarded,opts=>send(chat,guardRemoteCompactionReplay(chat,context,opts.apiKey,deps.ownerTag),opts),quotes);
  };
  const legacy=(model:Model<Api>,context:Context,options:SimpleStreamOptions={})=>{
    if(typeof options.apiKey==='string'){
      model=withoutAuthorization(model);
      options=withoutAuthorization(options);
    }
    return legacyChat(model,context,withoutCopilotTier(model,options),(chat,ctx,opts)=>{
      // On a scoped legacy row the outer dispatcher already resolved auth and
      // took the permit. Re-entering streamSimple with the inner cap disabled
      // would risk losing the outer waitForTerminalDrain guarantee.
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
        return stream(chat,responseOptions,opts=>nativeStreams.streamOpenAIResponses(chat,
          guardRemoteCompactionReplay(chat,context,opts.apiKey,deps.ownerTag),opts));
      }
      case 'anthropic-messages': {
        const chat=model as Model<'anthropic-messages'>;
        const headers={...options.headers};
        if(options.apiKey){
          for(const name of Object.keys(headers))if(name.toLowerCase()==='authorization')delete headers[name];
          headers.Authorization=`Bearer ${options.apiKey}`;
        }
        const messagesOptions:AnthropicOptions={...options,headers,isOAuth:false,statefulResponses:false};
        return stream(chat,messagesOptions,opts=>nativeStreams.streamAnthropic(chat,
          guardRemoteCompactionReplay(chat,context,opts.apiKey,deps.ownerTag),opts));
      }
      case 'openai-completions': {
        const chat=chatDispatchModel(model,tierOptions);
        const completionOptions:OpenAICompletionsOptions=tierOptions;
        return stream(chat,completionOptions,opts=>nativeStreams.streamOpenAICompletions(chat,
          guardRemoteCompactionReplay(chat,context,opts.apiKey,deps.ownerTag),opts));
      }
      default: throw new Error('Unsupported omniroute chat API');
    }
  });
  return Object.assign(legacy,{native});
}
