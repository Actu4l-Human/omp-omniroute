import {createAssistantMessageEventStream,resolveCacheRetention,type AssistantMessage,type AssistantMessageEventStream,type Model,type Api,type Context,type SimpleStreamOptions,type StreamOptions,type OpenAICompletionsOptions,type OpenAIResponsesOptions,type AnthropicOptions,type ProviderLatch} from '@oh-my-pi/pi-ai';
import {hasResponsesVideoItems} from '@oh-my-pi/pi-ai/providers/openai-shared';
import {createInitialAssistantMessage} from '@oh-my-pi/pi-ai/providers/assistant-stream';
import {countContextOverrun,fitOutputTokensToContextWindow,Tokenizer} from '@oh-my-pi/pi-agent-core';
import {guardRemoteCompactionReplay} from './compaction.ts';
import * as defaultBuiltins from '@oh-my-pi/pi-ai/providers/register-builtins';
import {usesChatControls} from './catalog.ts';
import {attemptAccounting,type AttemptDispatch} from './attempt.ts';
import type {CompressionRequest} from './compression.ts';
import {readBoundedBody} from '@oh-my-pi/pi-utils';
import {auxiliaryOwner,isMagicEditSessionId} from './session-routing.ts';
import {asRecord,chatModelRejectionMessage,chatModelRejectionStatus,readChatModelRejection} from './gateway.ts';
import {buildRequestHeaders,confirmedCacheHit,createRequestObserver,routeLabel,sessionTag,type RequestControls,type RequestRecord} from './telemetry.ts';

interface AdapterSettings extends RequestControls {
  reportedCost:boolean;
  inspectRequests:boolean;
  compression?:CompressionRequest;
  leases?:boolean;
  backgroundPriority?:boolean;
  codexWebsockets?:boolean;
}
interface AdapterDependencies {
  getSettings():AdapterSettings;
  getPricingStatus?(modelId:string):string|undefined;
  /** Only for an overridden or child window requiring a per-request fit check. */
  inputCeiling?(model:Model,key:string|undefined):number|undefined;
  getSessionId?():string|undefined;
  ownerTag?:string;
  isBackground?:boolean;
  getInheritedPromptCacheKey?():string|undefined;
  getSecrets?():string[];
  /** Recheck the exact deployment, catalog and bearer when native media actually leaves the host. */
  allowsMedia?(model:Model,key:string,video:boolean,audio?:boolean,unsupported?:boolean):boolean;
  /** Wrap the final authenticated chat fetch inside native chat dispatch. */
  wrapFetch?:(fetchImpl:FetchImpl,modelId:string,sessionId:string|undefined)=>FetchImpl;
  /** Session IDs route the observation locally; they are not part of the record. */
  onRequest?(record:RequestRecord,sessionId?:string,parentSessionId?:string):void;
  /** Per-dispatch accounting sink. The wire authority never enters a request record. */
  accounting?(model:Model,options:Pick<StreamOptions,'sessionId'|'parentSessionId'|'providerSessionState'|'parentProviderSessionState'|'stallSignal'|'oneOff'>,
    retention:StreamOptions['cacheRetention']):(record:RequestRecord,key?:string,wire?:string)=>void;
}
type NativeChatStreams=Pick<typeof defaultBuiltins,'streamOpenAICompletions'|'streamOpenAIResponses'|'streamAnthropic'>;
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
  let message=refusalMessage;
  try{
    caller?.throwIfAborted();
    const body=await readBoundedBody(response.clone(),limit,{signal});
    caller?.throwIfAborted();
    if(!body||body.truncated||deadline.aborted)return response;
    const payload=asRecord(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(body.bytes)));
    const error=asRecord(payload?.error);
    if(response.status===403){
      if(error?.type==='permission_error'&&error.code==='blocked_by_key_policy'){
        message='OmniRoute or an upstream gateway denied this request because key policy excluded all eligible connections (blocked_by_key_policy). Check the connection allowlist and quota scopes.';
      }else if(error?.type!=='invalid_request_error'||error.code!=='cyber_policy')return response;
    }else if(error?.code!=='sensitive_words_detected'||(error.type!=='server_error'&&error.type!=='invalid_request_error'))return response;
  }catch{
    if(!caller?.aborted)return response;
    void response.body.cancel().catch(()=>{});
    throw caller.reason;
  }
  void response.body.cancel().catch(()=>{});
  return new Response(message,{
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
    return {...chat,compat:{...compat,extraBody}};
  }
  return chat;
}
function snapshotPricing(model:Model<Api>):string {
  const {input,output,cacheRead,cacheWrite}=model.cost;
  if(input>0||output>0||cacheRead>0||cacheWrite>0)return 'estimated';
  if(model.pricingStatus==='unknown'||model.pricingStatus==='variable')return model.pricingStatus;
  // OMP drops custom pricingStatus. mapCatalog marks every placeholder on the
  // dispatched name, leaving explicit zero-rate cards unmarked even offline.
  return / \[price (unknown|variable)\](?: \[credit-metered\])?$/.exec(model.name)?.[1]??'estimated';
}
// Reduce the prepared native request to capability flags, never a second copy of its attachments.
// Check the flags again at each physical POST: a catalog can retire while OMP waits to retry.
function mediaRequirements(payload:unknown,api:Api){
  const row=asRecord(payload);
  if(api==='openai-completions'){
    const messages=row?.messages;
    let video=false,audio=false,unsupported=false;
    if(Array.isArray(messages)){
      for(const msg of messages){
        const content=asRecord(msg)?.content;
        if(!Array.isArray(content))continue;
        for(const part of content){
          const type=asRecord(part)?.type;
          if(type==='video_url' || type==='video')video=true;
          else if(type==='input_audio' || type==='audio')audio=true;
          else if(type==='file' || type==='input_file')unsupported=true;
        }
      }
    }
    if(video || audio || unsupported)return {id:row?.model,video,audio,unsupported};
    return;
  }
  const input=row?.input;
  const videoTool=(tools:unknown)=>Array.isArray(tools) && tools.some(tool=>tool?.type==='video_read');
  let video=videoTool(row?.tools),audio=false;
  if(Array.isArray(input)){
    video||=hasResponsesVideoItems(input);
    for(const item of input){
      if(item?.type==='additional_tools')video||=videoTool(item.tools);
      if(Array.isArray(item?.content))audio||=item.content.some((part:unknown)=>asRecord(part)?.type==='input_audio');
    }
  }
  if(video || audio)return {id:row?.model,video,audio,unsupported:false};
}

/** Provider-scoped native chat hook. The native API is never replaced globally. */
export function createOmniRouteStream(deps:AdapterDependencies, nativeStreams:NativeChatStreams=defaultBuiltins) {
  const stream = <T extends SimpleStreamOptions | StreamOptions>(model:Model<Api>,options:T,delegate:(options:T)=>AssistantMessageEventStream):AssistantMessageEventStream=>{
    const settings=deps.getSettings();
    const controls=usesChatControls(settings);
    const sessionId=options.sessionId??(controls||deps.wrapFetch?deps.getSessionId?.():undefined);
    const parentSessionId=options.parentSessionId;
    const cacheAffinitySessionId=options.cacheAffinitySessionId;
    const sideOwner=auxiliaryOwner(sessionId);
    const summaryOwner=sessionId?.endsWith(STEP_SUMMARY_SUFFIX)?sessionId.slice(0,-STEP_SUMMARY_SUFFIX.length):undefined;
    const magicEdit=!options.stallSignal && isMagicEditSessionId(options.sessionId);
    const priority=settings.backgroundPriority && (deps.isBackground || !!parentSessionId || !!options.parentProviderSessionState || !!summaryOwner || magicEdit || options.oneOff===true)?'background':undefined;
    const headers=controls?buildRequestHeaders(settings,sessionId,options.headers,settings.compression,priority):options.headers;
    const nativeOptions={...options,headers};
    const inheritedKey=settings.stickySessions?deps.getInheritedPromptCacheKey?.():undefined;
    if(settings.stickySessions){
      // OMP builds native session headers and the implicit OpenAI prompt_cache_key
      // from these options after merging headers. Keep independent cache keys intact.
      if(sessionId)nativeOptions.sessionId=headers?.['X-Session-Id'];
      if(parentSessionId)nativeOptions.parentSessionId=model.api==='anthropic-messages'?undefined:sessionTag(parentSessionId);
      if(cacheAffinitySessionId)nativeOptions.cacheAffinitySessionId=model.api==='anthropic-messages'?undefined:sessionTag(cacheAffinitySessionId);
      // Handoff and /tan can use a rotated owner's wire ID without a parent
      // option, independently of the affinity inherited by the transcript.
      const key=options.promptCacheKey;
      if(key&&(key===sessionId||key===parentSessionId||key===cacheAffinitySessionId||key===inheritedKey||key===sideOwner)){
        nativeOptions.promptCacheKey=sessionTag(key);
      }
      // OMP's non-Anthropic provider metadata is exactly this single-field JSON
      // string. Don't parse, rewrite, or discard independently supplied user IDs.
      const userId=options.metadata?.user_id;
      if(typeof userId==='string'){
        const owner=[sessionId,parentSessionId,cacheAffinitySessionId,sideOwner,summaryOwner].find(id=>id&&userId===JSON.stringify({session_id:id}));
        if(owner)nativeOptions.metadata={...options.metadata,user_id:JSON.stringify({session_id:sessionTag(owner)})};
      }
    }
    // Responses needs the gateway's translated write counter even when both diagnostics and reported billing are off.
    const observe=settings.reportedCost||settings.inspectRequests||model.api==='openai-responses';
    // Positive cache reads let Chat finish before its trailing charge frame.
    // Complete OMP's bounded drain before a discard can advance this observer.
    if(observe&&model.api==='openai-completions')nativeOptions.waitForTerminalDrain=true;
    const output=createAssistantMessageEventStream();
    let secrets:string[]|undefined;
    const getSecrets=()=>secrets??=[...(deps.getSecrets?.()??[]),
      ...[options.apiKey,sessionId,sideOwner,summaryOwner,parentSessionId,cacheAffinitySessionId,inheritedKey].filter((key):key is string=>typeof key==='string'&&key.length>0)];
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
    const checkMedia=(model.api==='openai-responses' || model.api==='openai-completions') && deps.allowsMedia;
    // OMP retries a thrown fetch error even when no bytes were sent. Abort this delegate
    // on a local denial so a later refresh cannot turn a denied retry into an upload.
    const mediaFence=checkMedia?new AbortController():undefined;
    if(mediaFence)nativeOptions.signal=options.signal?AbortSignal.any([options.signal,mediaFence.signal]):mediaFence.signal;
    let media:{id:unknown;video:boolean;audio?:boolean;unsupported?:boolean}|undefined;
    function denyMedia(validRoute:boolean,req:{video:boolean;audio?:boolean;unsupported?:boolean}):never {
      const reason=new Error(!validRoute
        ?`OmniRoute ${model.api==='openai-completions'?'Chat Completions':'Responses'} media request was denied because the route, model ID, or Bearer credential did not match this registration.`
        :model.api==='openai-completions'
        ?(req.audio || req.unsupported
          ?'OmniRoute Chat Completions routes do not support inline audio or file attachments. Use a fresh verified Responses model (OMNIROUTE_MULTIMODAL=true and verified_audio_input) for audio.'
          :'OmniRoute video input requires OMNIROUTE_MULTIMODAL=true and a fresh verified Chat Completions model (verified_video_input) for this credential. Refresh the catalog before sending video.')
        :'OmniRoute media input requires a fresh verified Responses model for this credential. Refresh the catalog before sending attachments.');
      mediaFence!.abort(reason);
      throw reason;
    }
    if(checkMedia || observer){
      nativeOptions.onPayload=async(payload,wireModel,signal)=>{
        const replacement=await options.onPayload?.(payload,wireModel,signal);
        const prepared=replacement===undefined?payload:replacement;
        if(checkMedia){
          media=mediaRequirements(prepared,model.api);
          // Responses WebSockets bypass options.fetch; enforce media authorization before opening or writing a frame.
          if(media && model.api==='openai-responses' && (nativeOptions as OpenAIResponsesOptions).preferWebsockets===true){
            const key=typeof options.apiKey==='string' && /^[^\s,]+$/.test(options.apiKey)?options.apiKey:undefined;
            const validRoute=!!base && media.id===model.id && !!key;
            if(!validRoute || !checkMedia(model,key,media.video,media.audio,media.unsupported))denyMedia(validRoute,media);
          }
        }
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
        const expectedPath=model.api==='openai-completions'?'/chat/completions':'/responses';
        const validRoute=!!base && url?.origin===base.origin && url.pathname===`${base.pathname.replace(/\/+$/,'')}${expectedPath}` &&
          media.id===model.id && !!key && !actual.has('x-api-key');
        if(!validRoute || !checkMedia(model,key,media.video,media.audio,media.unsupported))denyMedia(validRoute,media);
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
          if(settings.inspectRequests&&observer&&(response.status===400||response.status===404||response.status===410)&&(!responseUrl||responseUrl.pathname===requestUrl.pathname)){
            if(chatPath(base,requestUrl.pathname)){
              return readChatModelRejection(response,init?.signal??(input instanceof Request?input.signal:undefined)).then(code=>{
                if(code)observer.noteModelUnavailable(code);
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
      const rejection=message.stopReason==='error'?observer?.modelRejectionCode:undefined;
      if(rejection){
        const reason=chatModelRejectionMessage(rejection);
        return {...message,errorMessage:reason,errorClassificationMessage:reason,errorId:chatModelRejectionStatus(rejection)};
      }
      return message;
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
          onSseEvent:(event,wireModel)=>{
            if(event.comment!==undefined)observer.sse('','comment');
            else observer.sse(event.data,event.event,attempts.usage);
            options.onSseEvent?.(event,wireModel);
          },
        }:{...nativeOptions,fetch:wireFetch});
        for await(const event of inner) {
          if(settings.inspectRequests&&(event.type==='text_delta'||event.type==='thinking_delta'||event.type==='toolcall_delta'))observer?.delta(event.delta);
          if(event.type==='done'){
            const message=attribute(event.message);
            finish(message);output.push(message===event.message?event:{...event,message});
          }else if(event.type==='error'){
            const error=describeFailure(event.error);
            finish(error);output.push(error===event.error?event:{...event,reason:error.stopReason==='aborted'?'aborted':'error',error});
          }else output.push(event);
        }
        if(!output.done) {
          const result=describeFailure(attribute(await inner.result()));
          finish(result);output.end(result);
        }
      }catch(error){finish({stopReason:options?.signal?.aborted?'aborted':'error'});output.fail(error);}
    })();
    return output;
  };
  return (model:Model<Api>,context:Context,options:StreamOptions={})=>{
    const ceiling=deps.inputCeiling?.(model,options.apiKey);
    if(ceiling && !options.signal?.aborted){
      const window=Math.min(ceiling,model.contextWindow??ceiling);
      const narrowed=model.contextWindow!==window;
      if(narrowed)model={...model,contextWindow:window};
      const tokenizer=new Tokenizer(model);
      const overrun=countContextOverrun(context,model,tokenizer);
      if(overrun!==undefined && overrun>window){
        const blocked=createAssistantMessageEventStream();
        const error=createInitialAssistantMessage(model.api,model.provider,model.id);
        error.stopReason='error';
        error.errorRequiresCompaction=true;
        error.errorMessage=`OmniRoute: estimated prompt exceeds the verified ${window}-token input window. No request was sent. Compact or select a larger model.`;
        blocked.push({type:'error',reason:'error',error});blocked.end();
        return blocked;
      }
      if(narrowed){
        const fitted=fitOutputTokensToContextWindow(model,context,options.maxTokens,tokenizer);
        if(fitted.maxTokens!==undefined)options={...options,maxTokens:fitted.maxTokens};
      }
    }
    if(model.contextWindow && model.maxTokens!==null && model.maxTokens>model.contextWindow)model={...model,maxTokens:model.contextWindow};
    if(model.contextWindow && options.maxTokens!==undefined && options.maxTokens>model.contextWindow)
      options={...options,maxTokens:model.contextWindow};
    if(model.api!=='anthropic-messages'&&typeof options.apiKey==='string'){
      model=withoutAuthorization(model);
      options=withoutAuthorization(options);
    }
    const tierOptions=withoutCopilotTier(model,options);
    switch(model.api) {
      case 'openai-responses': {
        const chat=model as Model<'openai-responses'>;
        const responseOptions:OpenAIResponsesOptions={...tierOptions,statefulResponses:false,storeResponses:false,
          preferWebsockets:chat.preferWebsockets===true};
        return stream(chat,responseOptions,opts=>nativeStreams.streamOpenAIResponses(chat,
          guardRemoteCompactionReplay(chat,context,opts.apiKey,deps.ownerTag),opts));
      }
      case 'anthropic-messages': {
        const chat=model as Model<'anthropic-messages'>;
        const headers={...tierOptions.headers};
        if(tierOptions.apiKey){
          for(const name of Object.keys(headers))if(name.toLowerCase()==='authorization')delete headers[name];
          headers.Authorization=`Bearer ${tierOptions.apiKey}`;
        }
        const messagesOptions:AnthropicOptions={...tierOptions,headers,isOAuth:false,statefulResponses:false};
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
  };
}
