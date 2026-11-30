import type { Config } from './catalog.ts';
export type GatewayEndpoint = 'models' | 'health' | 'usage' | 'sessions' | 'meStatus' | 'meUsage';
export type GatewayErrorCode = 'config' | 'cancelled' | 'timeout' | 'network' | 'http' | 'too-large' | 'too-deep' | 'invalid-json' | 'invalid-shape';
export class GatewayError extends Error {
  readonly code: GatewayErrorCode;
  readonly status?: number;
  constructor(message: string, code: GatewayErrorCode, status?: number) {super(message); this.name='GatewayError';this.code=code;this.status=status;}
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
export function gatewayUrl(config: Config, endpoint: GatewayEndpoint, suffix = '', query?: string): string {
  const base=new URL(config.baseUrl);
  if(base.username || base.password || base.search || base.hash || !['http:','https:'].includes(base.protocol)) throw new GatewayError('Invalid OmniRoute base URL','config');
  const path=base.pathname.replace(/\/+$/,'');
  if(endpoint==='sessions' && suffix && !/^\/[\w.:%-]*$/.test(suffix)) throw new GatewayError('Invalid OmniRoute session id','config');
  if(endpoint==='models') base.pathname=path+'/models';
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
/** Bounded same-origin GET. Never surfaces upstream error bodies, keys, or arbitrary exception text. */
export async function getGatewayJson(config:Config, endpoint:GatewayEndpoint, key:string|undefined, fetchImpl:typeof fetch=fetch, signal?:AbortSignal, suffix='', query?:string):Promise<{payload:unknown;headers:Headers}> {
  if(!key || key==='OMNIROUTE_API_KEY' || /[\r\n]/.test(key)) throw new GatewayError('Set a valid OMNIROUTE_API_KEY','config');
  if(signal?.aborted)throw new GatewayError('OmniRoute request cancelled','cancelled');
  const url=gatewayUrl(config,endpoint,suffix,query); const controller=new AbortController();
  let rejectCancellation:(reason:GatewayError)=>void;
  const cancellation=new Promise<never>((_,reject)=>{rejectCancellation=reject;});
  const abort=()=>{rejectCancellation(new GatewayError('OmniRoute request cancelled','cancelled'));controller.abort();};
  signal?.addEventListener('abort',abort,{once:true});if(signal?.aborted)abort();
  let timer:ReturnType<typeof setTimeout>;
  const deadline=new Promise<never>((_,reject)=>{timer=setTimeout(()=>{controller.abort();reject(new GatewayError('OmniRoute request failed (timeout)','timeout'));},config.timeoutMs);});
  const work=async()=>{
    let response:Response;
    try {response=await fetchImpl(url,{method:'GET',redirect:'error',headers:{Authorization:`Bearer ${key}`,Accept:'application/json'},signal:controller.signal});}
    catch{throw new GatewayError('OmniRoute request failed (network, redirect, or timeout)','network');}
    const cancel=()=>{void response.body?.cancel().catch(()=>{});};
    if(!response.ok){cancel();throw new GatewayError(`OmniRoute request failed (HTTP ${response.status})`,'http',response.status);}
    if(controller.signal.aborted){cancel();throw new GatewayError('OmniRoute request failed (timeout or cancelled)','timeout');}
    const max=5*1024*1024;
    if(Number(response.headers.get('content-length'))>max){cancel();throw new GatewayError('OmniRoute response is too large','too-large');}
    const reader=response.body?.getReader();if(!reader)throw new GatewayError('OmniRoute response has no body','network');
    const cancelReader=()=>{void reader.cancel().catch(()=>{});}; controller.signal.addEventListener('abort',cancelReader,{once:true});
    const chunks:Uint8Array[]=[];let total=0;
    try {for(;;){if(controller.signal.aborted)throw new GatewayError('OmniRoute request failed (timeout or cancelled)','timeout');const {done,value}=await reader.read();if(done)break;total+=value.byteLength;if(total>max){cancelReader();throw new GatewayError('OmniRoute response is too large','too-large');}chunks.push(value);}}
    catch(error){if(error instanceof GatewayError)throw error;throw new GatewayError('OmniRoute response could not be read','network');}
    finally{controller.signal.removeEventListener('abort',cancelReader);reader.releaseLock();}
    if(controller.signal.aborted)throw new GatewayError('OmniRoute request failed (timeout or cancelled)','timeout');
    const bytes=new Uint8Array(total);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.length;}
    let payload:unknown;try{payload=JSON.parse(new TextDecoder().decode(bytes));}catch{throw new GatewayError('OmniRoute response is not valid JSON','invalid-json');}
    if(jsonDepthExceeded(payload))throw new GatewayError('OmniRoute response is nested too deeply','too-deep');
    return {payload,headers:response.headers};
  };
  try{return await Promise.race([work(),deadline,cancellation]);}finally{clearTimeout(timer!);signal?.removeEventListener('abort',abort);}
}
export const asRecord=(value:unknown):Record<string,unknown>|undefined=>value!==null && typeof value==='object' && !Array.isArray(value)?value as Record<string,unknown>:undefined;
/** Strip terminal controls and bound remote labels before display. */
export const safeLabel=(value:unknown,fallback:string):string=>typeof value==='string' && value.trim()?value.replace(/[\x00-\x1f\x7f-\x9f]/g,'').slice(0,120):fallback;
