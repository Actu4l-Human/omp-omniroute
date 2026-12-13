import type { Config } from './catalog.ts';
import { validCredential } from './redaction.ts';
export type GatewayEndpoint = 'models' | 'judges' | 'health' | 'usage' | 'sessions' | 'meStatus' | 'meUsage';
type RequestEndpoint = 'search' | 'video' | 'falSubmit' | 'falStatus';
export type GatewayErrorCode = 'config' | 'cancelled' | 'timeout' | 'network' | 'http' | 'too-large' | 'too-deep' | 'invalid-json' | 'invalid-shape';
export class GatewayError extends Error {
  readonly code: GatewayErrorCode;
  readonly status?: number;
  constructor(message: string, code: GatewayErrorCode, status?: number) {super(message); this.name='GatewayError';this.code=code;this.status=status;}
}
/** Fal job receipts and gateway request references use local randomUUIDs, not upstream IDs. */
export function localFalId(value:unknown,key:string,input:string):string|undefined {
  if(typeof value==='string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value) &&
    !value.includes(key) && !key.includes(value) && !input.includes(value) && !(input.length>=8 && value.includes(input)))return value;
}
/** A failed submission may be billable. Keep the recovery ID out of serialized errors. */
export class FalSubmissionError extends GatewayError {
  readonly #requestId?:string;
  constructor(code:GatewayErrorCode,status?:number,requestId?:string){
    super(`OmniRoute Fal submission outcome unknown${status?` (HTTP ${status})`:''}`,code,status);
    this.#requestId=requestId;
  }
  get requestId(){return this.#requestId;}
}
export type GatewayFailure = 'unauthorized' | 'unreachable' | 'invalid';
/** Coarse, display-safe classification of a gateway failure. Cancellation and foreign errors are not gateway failures. */
export function classifyGatewayError(error: unknown): GatewayFailure | undefined {
  if(!(error instanceof GatewayError) || error.code==='cancelled') return undefined;
  if(error.code==='http' && (error.status===401 || error.status===403)) return 'unauthorized';
  if(error.code==='timeout' || error.code==='network') return 'unreachable';
  if(error.code==='http' && error.status!==undefined && (error.status===408 || error.status===429 || error.status>=500)) return 'unreachable';
  return 'invalid';
}
const MAX_JSON_DEPTH=64;
const MAX_JSON_BYTES=5*1024*1024;
export const MAX_MEDIA_BYTES=64*1024*1024;
function jsonDepthExceeded(root:unknown):boolean {
  const stack:[unknown,number][]=[[root,1]];
  while(stack.length){
    const [value,depth]=stack.pop()!;
    if(value===null || typeof value!=='object') continue;
    if(depth>MAX_JSON_DEPTH) return true;
    for(const child of Array.isArray(value)?value:Object.values(value)) if(child!==null && typeof child==='object') stack.push([child,depth+1]);
  }
  return false;
}
function gatewayBase(config:Config){
  let base:URL;
  try{base=new URL(config.baseUrl);}catch{throw new GatewayError('Invalid OmniRoute base URL','config');}
  if(base.username || base.password || base.search || base.hash || !['http:','https:'].includes(base.protocol)) throw new GatewayError('Invalid OmniRoute base URL','config');
  return {base,path:base.pathname.replace(/\/+$/,'')};
}
export function gatewayUrl(config: Config, endpoint: GatewayEndpoint, suffix = '', query?: string): string {
  const {base,path}=gatewayBase(config);
  if(endpoint==='sessions' && suffix && !/^\/[\w.:%-]*$/.test(suffix)) throw new GatewayError('Invalid OmniRoute session id','config');
  if(endpoint==='models' || endpoint==='judges'){
    base.pathname=path+(endpoint==='models'?'/models':'/systemone/models');
    base.search=query??'';
  }
  else if(endpoint==='health') base.pathname=path+'/models/health';
  else if(endpoint==='usage'){base.pathname=path.slice(0,-3)+'/api/usage/om-usage';base.search='?format=json';}
  else if(endpoint==='meStatus')base.pathname=path+'/me/status';
  else if(endpoint==='meUsage'){base.pathname=path+'/me/usage';base.search=query??'';}
  else if(endpoint==='sessions'){
    const expected=path+'/me/sessions'+suffix;base.pathname=expected;
    // The URL setter resolves dot segments; any change means the id escaped /me/sessions.
    if(base.pathname!==expected)throw new GatewayError('Invalid OmniRoute session id','config');
    base.search=query??'';
  }
  else throw new GatewayError('Unsupported OmniRoute endpoint','config');
  return base.toString();
}
/** Shared by sequential GETs that must fit one deadline and one decoded-body budget. */
interface GatewayBudget {deadline:AbortSignal;expiresAt:number;remainingBytes:number}
const timeoutError=()=>new GatewayError('OmniRoute request failed (timeout)','timeout');
export async function getGatewayJson(config:Config, endpoint:GatewayEndpoint, key:string|undefined, fetchImpl:typeof fetch=fetch, signal?:AbortSignal, suffix='', query?:string, budget?:GatewayBudget):Promise<{payload:unknown;headers:Headers}> {
  return sendGatewayJson(gatewayUrl(config,endpoint,suffix,query),key,fetchImpl,{
    method:'GET',signal,budget,timeoutMs:config.timeoutMs,maxBytes:MAX_JSON_BYTES,
  });
}

/** Dispatch one request. Never retry a submission that may already have incurred a charge. */
export async function requestGateway(config:Config,endpoint:RequestEndpoint,key:string,fetchImpl:typeof fetch,
  options:{body?:unknown;signal?:AbortSignal;timeoutMs?:number;jobId?:string;idempotencyKey?:string}):Promise<{payload:unknown;headers:Headers;falRequestId?:string}> {
  const {base,path}=gatewayBase(config);
  const {jobId,signal,timeoutMs=config.timeoutMs,body,idempotencyKey}=options;
  if(idempotencyKey!==undefined && (endpoint!=='falSubmit' || asRecord(body)?.transport!=='queue' ||
    !/^omp-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(idempotencyKey))){
    throw new GatewayError('Invalid Fal queue reservation','config');
  }
  if(endpoint==='search')base.pathname=path+'/search';
  else if(endpoint==='video')base.pathname=path+'/videos/generations';
  else if(endpoint==='falSubmit')base.pathname=path+'/fal/run';
  else if(endpoint==='falStatus'){
    if(typeof jobId!=='string' || !/^[A-Za-z0-9_-]{1,128}$/.test(jobId))throw new GatewayError('Invalid OmniRoute fal job ID','config');
    base.pathname=path+'/fal/jobs/'+jobId;
    base.search='?result=true';
  }else throw new GatewayError('Unsupported OmniRoute endpoint','config');
  return sendGatewayJson(base.toString(),key,fetchImpl,{
    method:endpoint==='falStatus'?'GET':'POST',body,signal,timeoutMs,falSubmit:endpoint==='falSubmit',idempotencyKey,
    maxBytes:endpoint==='search'?MAX_JSON_BYTES:MAX_MEDIA_BYTES,
  });
}

function encodeBody(value:unknown,maxBytes:number):string {
  let encoded:string|undefined,tooDeep:boolean;
  try{
    tooDeep=jsonDepthExceeded(value);
    if(!tooDeep)encoded=JSON.stringify(value);
  }catch{throw new GatewayError('Invalid OmniRoute request body','config');}
  if(tooDeep)throw new GatewayError('OmniRoute request is nested too deeply','too-deep');
  if(encoded===undefined)throw new GatewayError('Invalid OmniRoute request body','config');
  if(Buffer.byteLength(encoded)>maxBytes)throw new GatewayError('OmniRoute request is too large','too-large');
  return encoded;
}

/** Bounded same-origin transport. Never surface upstream error bodies, keys, or arbitrary exception text. */
async function sendGatewayJson(url:string,key:string|undefined,fetchImpl:typeof fetch,
  options:{method:'GET'|'POST';body?:unknown;signal?:AbortSignal;budget?:GatewayBudget;timeoutMs:number;maxBytes:number;falSubmit?:boolean;idempotencyKey?:string}){
  const {method,signal,budget,timeoutMs,maxBytes}=options;
  const credential=validCredential(key);
  if(!credential)throw new GatewayError('Set a valid OMNIROUTE_API_KEY','config');
  if(signal?.aborted)throw new GatewayError('OmniRoute request cancelled','cancelled');
  if(budget && (budget.deadline.aborted || performance.now()>=budget.expiresAt))throw timeoutError();
  if(!Number.isFinite(timeoutMs) || timeoutMs<=0 || timeoutMs>2147483647)throw new GatewayError('Invalid OmniRoute timeout','config');
  const expiresAt=budget?.expiresAt??performance.now()+timeoutMs;
  const headers:Record<string,string>={Authorization:`Bearer ${credential}`,Accept:'application/json'};
  if(options.idempotencyKey)headers['Idempotency-Key']=options.idempotencyKey;
  const body=method==='POST'?encodeBody(options.body,maxBytes):undefined;
  if(body!==undefined){
    headers['Content-Type']='application/json';
    if(signal?.aborted)throw new GatewayError('OmniRoute request cancelled','cancelled');
  }
  const remaining=expiresAt-performance.now();
  if(remaining<=0)throw timeoutError();
  const controller=new AbortController();
  let interrupt:(reason:GatewayError)=>void;
  const interrupted=new Promise<never>((_,reject)=>{interrupt=reject;});
  const abort=()=>{interrupt(new GatewayError('OmniRoute request cancelled','cancelled'));controller.abort();};
  const expire=()=>{interrupt(timeoutError());controller.abort();};
  signal?.addEventListener('abort',abort,{once:true});
  budget?.deadline.addEventListener('abort',expire,{once:true});
  const timer=budget?undefined:setTimeout(expire,Math.ceil(remaining));
  // Preserve the header across body timeouts. Middleware can set it even before a job is reserved.
  let falStatus:number|undefined,falRequestId:string|undefined;
  const work=async()=>{
    let response:Response;
    try {response=await fetchImpl(url,{method,redirect:'error',headers,body,signal:controller.signal});}
    catch{throw new GatewayError('OmniRoute request failed (network, redirect, or timeout)','network');}
    if(options.falSubmit && body){
      falStatus=response.status;
      falRequestId=localFalId(response.headers.get('X-Request-ID'),credential,body);
      if(falRequestId===options.idempotencyKey?.slice(4))falRequestId=undefined;
    }
    const cancel=()=>{void response.body?.cancel().catch(()=>{});};
    if(!response.ok){
      cancel();
      throw new GatewayError(`OmniRoute request failed (HTTP ${response.status})`,'http',response.status);
    }
    if(controller.signal.aborted){cancel();throw new GatewayError('OmniRoute request failed (timeout or cancelled)','timeout');}
    const max=Math.min(maxBytes,budget?.remainingBytes??Infinity);
    if(Number(response.headers.get('content-length'))>max){cancel();throw new GatewayError('OmniRoute response is too large','too-large');}
    if(!response.body || response.body.locked)throw new GatewayError('OmniRoute response could not be read','network');
    const reader=response.body.getReader();
    const cancelReader=()=>{void reader.cancel().catch(()=>{});}; controller.signal.addEventListener('abort',cancelReader,{once:true});
    const decoder=new TextDecoder();
    let text='',total=0;
    try {
      for(;;){
        if(controller.signal.aborted)throw timeoutError();
        if(performance.now()>=expiresAt){cancelReader();throw timeoutError();}
        let chunk:ReadableStreamReadResult<Uint8Array>;
        try{chunk=await reader.read();}catch{throw new GatewayError('OmniRoute response could not be read','network');}
        if(chunk.done)break;
        total+=chunk.value.byteLength;
        if(total>max){cancelReader();throw new GatewayError('OmniRoute response is too large','too-large');}
        text+=decoder.decode(chunk.value,{stream:true});
      }
    }finally{controller.signal.removeEventListener('abort',cancelReader);reader.releaseLock();}
    if(controller.signal.aborted)throw new GatewayError('OmniRoute request failed (timeout or cancelled)','timeout');
    let payload:unknown;try{payload=JSON.parse(text+decoder.decode());}catch{throw new GatewayError('OmniRoute response is not valid JSON','invalid-json');}
    if(jsonDepthExceeded(payload))throw new GatewayError('OmniRoute response is nested too deeply','too-deep');
    // Parsing and immediately settled reads can delay the deadline callback.
    if(performance.now()>=expiresAt)throw timeoutError();
    if(budget)budget.remainingBytes-=total;
    return {payload,headers:response.headers,...(falRequestId?{falRequestId}:{})};
  };
  try{return await Promise.race([work(),interrupted]);}
  catch(error){
    // HTTP 400 can result from malformed upstream JSON after dispatch. A
    // missing response or an unreadable success body is also inconclusive.
    if(options.falSubmit && (falStatus===undefined || (falStatus>=200 && falStatus<300) || falStatus===400 ||
      falStatus===408 && options.idempotencyKey || falStatus>=500)){
      throw new FalSubmissionError(error instanceof GatewayError?error.code:'network',falStatus,falRequestId);
    }
    throw error;
  } finally{
    clearTimeout(timer);
    signal?.removeEventListener('abort',abort);
    budget?.deadline.removeEventListener('abort',expire);
  }
}
export const asRecord=(value:unknown):Record<string,unknown>|undefined=>value!==null && typeof value==='object' && !Array.isArray(value)?value as Record<string,unknown>:undefined;
/** Strip terminal controls and bound remote labels before display. */
export const safeLabel=(value:unknown,fallback:string):string=>typeof value==='string' && value.trim()?value.replace(/[\x00-\x1f\x7f-\x9f]/g,'').slice(0,120):fallback;
