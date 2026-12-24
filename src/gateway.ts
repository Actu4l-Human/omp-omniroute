import type { Config } from './catalog.ts';
import {containsCredential,stripDisplayControls,validCredential} from './redaction.ts';
import {DRILLDOWN_HANDLE_PATTERN,operationHints,type ChatModelRejectionCode,type GatewayHints} from './telemetry.ts';
export {DRILLDOWN_HANDLE_PATTERN};
export type {ChatModelRejectionCode};
import {mediaBill} from './media-billing.ts';
import {isQueryModelId,validModelQuery} from './model-query-input.ts';
export type GatewayEndpoint = 'models' | 'judges' | 'health' | 'usage' | 'sessions' | 'sessionMessages' | 'meStatus' | 'meUsage';
type RequestEndpoint = 'search' | 'video' | 'imageEdit' | 'falSubmit' | 'falStatus';
export type GatewayErrorCode = 'config' | 'cancelled' | 'timeout' | 'network' | 'http' | 'too-large' | 'too-deep' | 'invalid-json' | 'invalid-shape';
const policyErrors={
  budget_allowance_exceeded:[400,'OmniRoute budget allowance exhausted'],
  budget_pool_exceeded:[400,'OmniRoute shared budget pool exhausted'],
  budget_unpriced_usage:[400,'OmniRoute budget blocked usage because pricing is missing'],
  budget_exceeded:[429,'OmniRoute budget exhausted'],
} as const;
type GatewayPolicyCode=keyof typeof policyErrors;
// Only expose a stable protocol code, never a server-supplied message or identifier.
const operationErrors:Record<string,true>={
  model_not_found:true,model_shutdown:true,persistent_stale_discovery:true,persistent_access_revoked:true,persistent_not_offered:true,persistent_version_mismatch:true,
  persistent_unsupported_transport:true,persistent_steering_unsupported:true,connection_unavailable:true,not_found:true,
  PROVIDER_RETIRED:true,resource_pressure:true,
  PAYLOAD_TOO_LARGE:true,body_exceeds_budget:true,chat_history_too_large:true,
  unsupported_media_type:true,unsupported_content_encoding:true,invalid_content_encoding:true,chat_admission_busy:true,
  LEASE_SCOPE_REQUIRED:true,LEASE_KEY_CONFIGURATION_INVALID:true,LEASE_CAPACITY_UNAVAILABLE:true,LEASE_FENCE_STALE:true,
  LEASE_CONNECTION_MISMATCH:true,LEASE_NO_ELIGIBLE_CONNECTION:true,LEASE_ELIGIBILITY_UNAVAILABLE:true,LEASE_MODEL_INVALID:true,
};
const errorReasons:Record<string,true>={
  background_shed:true,connection_allowlist:true,quota_scope:true,allowlist_denied:true,model_not_allowed:true,
  upstream_provider_unconfigured:true,message_limit:true,structure_limit:true,
};
export const MODEL_UNAVAILABLE_MESSAGE='Model unavailable on this gateway route (model_not_supported)';
export const MODEL_SHUTDOWN_MESSAGE='Model has been shut down and retired (model_shutdown, HTTP 410). Refresh the catalog or switch to a replacement model.';
export const MODEL_NOT_FOUND_MESSAGE='Model not found or no longer available on this gateway route (model_not_found, HTTP 404). Refresh the catalog or check model visibility.';
export function chatModelRejectionMessage(code:ChatModelRejectionCode):string {
  if(code==='model_shutdown')return MODEL_SHUTDOWN_MESSAGE;
  if(code==='model_not_found')return MODEL_NOT_FOUND_MESSAGE;
  return MODEL_UNAVAILABLE_MESSAGE;
}
export function chatModelRejectionStatus(code:ChatModelRejectionCode):400|404|410 {
  if(code==='model_shutdown')return 410;
  if(code==='model_not_found')return 404;
  return 400;
}
export class GatewayError extends Error {
  readonly code: GatewayErrorCode;
  readonly status?: number;
  readonly policyCode?: GatewayPolicyCode;
  readonly serviceCode?:string;
  readonly retryAfterSeconds?:number;
  readonly reason?:string;
  constructor(message:string,code:GatewayErrorCode,status?:number,policyCode?:GatewayPolicyCode,serviceCode?:string,retryAfterSeconds?:number,reason?:string){
    super(message);this.name='GatewayError';this.code=code;this.status=status;
    this.policyCode=policyCode;this.retryAfterSeconds=retryAfterSeconds;
    if(serviceCode && (Object.hasOwn(operationErrors,serviceCode) ||
      serviceCode==='model_not_supported' && code==='http' && status===400 ||
      serviceCode==='permission_denied' && code==='http' && status===403))this.serviceCode=serviceCode;
    if(reason && Object.hasOwn(errorReasons,reason))this.reason=reason;
  }
}
const uuidV4=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
/** Fal job receipts and gateway request references use local randomUUIDs, not upstream IDs. */
export function isFalJobId(value:unknown):value is string{
  return typeof value==='string' && uuidV4.test(value);
}
export function localFalId(value:unknown,key:string,input:string):string|undefined {
  if(isFalJobId(value) &&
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
export type GatewayFailure = 'unauthorized' | 'unreachable' | 'invalid' | 'model-unavailable';
/** Coarse, display-safe classification of a gateway failure. Cancellation and foreign errors are not gateway failures. */
export function classifyGatewayError(error: unknown): GatewayFailure | undefined {
  if(!(error instanceof GatewayError) || error.code==='cancelled') return undefined;
  if(error.code==='http' && (
    error.status===400 && error.serviceCode==='model_not_supported' ||
    error.status===410 && error.serviceCode==='model_shutdown' ||
    error.status===404 && error.serviceCode==='model_not_found'
  )) return 'model-unavailable';
  if(error.code==='http' && (error.status===401 || error.status===403)) return 'unauthorized';
  if(error.code==='timeout' || error.code==='network') return 'unreachable';
  if(error.code==='http' && error.status!==undefined && (error.status===408 || error.status===429 || error.status>=500)) return 'unreachable';
  return 'invalid';
}
const MAX_JSON_DEPTH=64;
const MAX_JSON_BYTES=5*1024*1024;
/** OmniRoute caps GET /v1/video-bridge/drilldown JSON responses at 32 MiB (detail pages embed base64 JPEGs). */
export const MAX_DRILLDOWN_JSON_BYTES=32*1024*1024;
const MAX_ERROR_BYTES=8*1024;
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
  if(endpoint==='sessionMessages' && suffix.length<2)throw new GatewayError('Invalid OmniRoute session id','config');
  if((endpoint==='sessions'||endpoint==='sessionMessages') && suffix && !/^\/[\w.:%-]*$/.test(suffix)) throw new GatewayError('Invalid OmniRoute session id','config');
  if(endpoint==='models' || endpoint==='judges'){
    base.pathname=path+(endpoint==='models'?'/models':'/systemone/models');
    base.search=query??'';
  }
  else if(endpoint==='health') base.pathname=path+'/models/health';
  else if(endpoint==='usage'){base.pathname=path.slice(0,-3)+'/api/usage/om-usage';base.search='?format=json';}
  else if(endpoint==='meStatus')base.pathname=path+'/me/status';
  else if(endpoint==='meUsage'){base.pathname=path+'/me/usage';base.search=query??'';}
  else if(endpoint==='sessions'||endpoint==='sessionMessages'){
    const expected=path+'/me/sessions'+suffix+(endpoint==='sessionMessages'?'/messages':'');base.pathname=expected;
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

type SpecialtyPermissionScope='operation'|'model';

/** Only these fixed permission hints can cross the background job error boundary. */
export class SpecialtyPermissionError extends GatewayError {
  constructor(status:401|403,scope:SpecialtyPermissionScope,serviceCode?:string,reason?:string,upstreamProvider?:string){
    super(specialtyPermissionMessage(status,scope,upstreamProvider)!,'http',status,undefined,serviceCode,undefined,reason);
  }
}

/** Specialty 403s share one gateway code across model, combo and other key policies. */
export function specialtyPermissionMessage(status:number,scope:SpecialtyPermissionScope,upstreamProvider?:string):string|undefined {
  if(status===401){
    if(upstreamProvider){
      return `OmniRoute gateway has no credentials configured for upstream provider "${upstreamProvider}" (HTTP 401). Configure this provider in OmniRoute before retrying.`;
    }
    return 'OmniRoute could not authenticate this operation (HTTP 401). Check the session API key and gateway URL.';
  }
  if(status===403)return 'OmniRoute denied this operation (HTTP 403). Check permissions for this operation'+
    (scope==='model'?' and whether the key allows the model or combo on this route.':'.');
}

/** Dispatch one request. Never retry a submission that may already have incurred a charge. */
export async function requestGateway(config:Config,endpoint:RequestEndpoint,key:string,fetchImpl:typeof fetch,
  options:{body?:unknown;signal?:AbortSignal;timeoutMs?:number;jobId?:string;idempotencyKey?:string;priority?:'background'}):Promise<{payload:unknown;headers:Headers;falRequestId?:string}> {
  const {base,path}=gatewayBase(config);
  const {jobId,signal,timeoutMs=config.timeoutMs,body,idempotencyKey,priority}=options;
  if(idempotencyKey!==undefined && (endpoint!=='falSubmit' || asRecord(body)?.transport!=='queue' ||
    !/^omp-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(idempotencyKey))){
    throw new GatewayError('Invalid Fal queue reservation','config');
  }
  if(endpoint==='search')base.pathname=path+'/search';
  else if(endpoint==='video')base.pathname=path+'/videos/generations';
  else if(endpoint==='imageEdit')base.pathname=path+'/images/edits';
  else if(endpoint==='falSubmit')base.pathname=path+'/fal/run';
  else if(endpoint==='falStatus'){
    if(typeof jobId!=='string' || !/^[A-Za-z0-9_-]{1,128}$/.test(jobId))throw new GatewayError('Invalid OmniRoute fal job ID','config');
    base.pathname=path+'/fal/jobs/'+jobId;
    base.search='?result=true';
  }else throw new GatewayError('Unsupported OmniRoute endpoint','config');
  return sendGatewayJson(base.toString(),key,fetchImpl,{
    method:endpoint==='falStatus'?'GET':'POST',body,signal,timeoutMs,falSubmit:endpoint==='falSubmit',idempotencyKey,priority,
    maxBytes:endpoint==='search'?MAX_JSON_BYTES:MAX_MEDIA_BYTES,permissionScope:endpoint==='falStatus'?'operation':'model',
  });
}

export type CatalogAvailability='incomplete'|'cached'|'unmarked';
/** A catalog warning may be present on a successful listing or filtered query. */
export function catalogAvailability(headers:Headers):CatalogAvailability{
  const status=headers.get('x-omniroute-catalog-status')?.toLowerCase();
  const marker=headers.get('x-omniroute-catalog')?.toLowerCase();
  if(status==='partial' || status==='unavailable' || marker==='build-timeout')return 'incomplete';
  return marker==='last-good' || marker==='stale'?'cached':'unmarked';
}

export interface OperationOptions {
  recovery?:{session:string;turn:string};
  onRecoveryResponse?:(status:number,completed:boolean)=>void;
  onServedModel?:(served:string)=>void;
  onCatalogAvailability?:(availability:CatalogAvailability)=>void;
  onHints?:(hints:GatewayHints)=>void;
  /** Music generation only: null means explicitly unknown; no callback leaves legacy accounting intact. */
  onMediaBill?:(bill:number|null)=>void;
  method?:'GET'|'POST'|'DELETE'|'PATCH';
  query?:Record<string,string>;
  body?:unknown;
  response?:'json'|'text'|'bytes'|'auto';
  timeoutMs?:number;
  maxBytes?:number;
  priority?:'background';
}

// Paths are relative to the configured /v1 surface. No host, escaped path,
// absolute fallback or server-supplied URL is accepted. Management endpoints
// require explicit opt-in via config.managementApi.
const voiceIdPattern='[A-Za-z0-9_-]{1,128}';
const getPath=/^(?:combos|search|fal\/models|models\/(?!health$)[A-Za-z0-9][A-Za-z0-9._:@+()-]{0,199}(?:\/[A-Za-z0-9][A-Za-z0-9._:@+()-]{0,199}){0,5}|auto-combo\/[a-zA-Z0-9:_-]{1,128}\/candidates|explain\/routing|me\/quota\/[a-z0-9][a-z0-9._-]{0,63}|responses\/[a-zA-Z0-9_-]{1,128}|files(?:\/[a-zA-Z0-9_-]{1,160}(?:\/content)?)?|batches(?:\/[a-zA-Z0-9_-]{1,160})?|images\/upscale|music\/generations|voices|providers\/fishaudio\/voices(?:\/[A-Za-z0-9_-]{1,128})?|video-bridge\/drilldown|multimodal-embeddings|ws)$/;
const postPath=/^(?:responses(?:\/(?:input_tokens|[a-zA-Z0-9_-]{1,128}\/(?:steer|cancel)))?|messages\/count_tokens|session-leases|files|batches(?:\/[a-zA-Z0-9_-]{1,160}\/cancel)?|web\/(?:fetch|map)|moderations|classify|segment|ocr|images\/upscale|audio\/translations|music(?:\/(?:generations|plan|detailed|stream|detailed\/stream))?|sound-generation|providers\/fishaudio\/voices|text-to-speech\/[A-Za-z0-9_-]{1,128}|speech-to-text|multimodal-embeddings)$/;
const deletePath=/^(?:batches\/(?:batch_[a-f0-9]{24}|delete-completed)|files\/file-[a-f0-9]{24}|fal\/jobs\/[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}|video-bridge\/drilldown|providers\/fishaudio\/voices\/[A-Za-z0-9_-]{1,128})$/;
const patchPath=/^(?:me\/quota\/[a-z0-9][a-z0-9._-]{0,63}|providers\/fishaudio\/voices\/[A-Za-z0-9_-]{1,128})$/;
const managementGetPath=/^(?:api\/usage\/(?:by-run|route-explain\/[A-Za-z0-9._:-]{1,128}|cache-health|combo-health)|api\/cache\/stats|search\/analytics)$/;
const managementDeletePath=/^api\/cache\/stats$/;
const specialtyModelPaths:Record<string,true>={search:true,'web/fetch':true,'web/map':true,moderations:true,classify:true,
  segment:true,ocr:true,'images/upscale':true,'audio/translations':true,music:true,'music/generations':true,'music/plan':true,
  'music/detailed':true,'music/stream':true,'music/detailed/stream':true,'sound-generation':true,'speech-to-text':true,
  embeddings:true,'multimodal-embeddings':true,rerank:true};
const specialtyReadPaths:Record<string,true>={search:true,'images/upscale':true,'music/generations':true,voices:true,
  'providers/fishaudio/voices':true,'multimodal-embeddings':true};
const voiceIdRegex=new RegExp(`^${voiceIdPattern}$`);
const managementIdRegex=/^[A-Za-z0-9._:-]{1,128}$/;
/** OmniRoute combo-health strictly validates comboId as UUID v1–v5. */
export const COMBO_ID_PATTERN=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
/** OmniRoute usage by-run accepts `<lane>/<run-id>` up to 256 chars without traversal, leading/trailing `/`, whitespace or controls. */
const runIdSegmentPattern=/^[A-Za-z0-9._:-]+(?:\/[A-Za-z0-9._:-]+)*$/;
export function isValidRunId(value:unknown):value is string {
  return typeof value==='string' && value.length>=1 && value.length<=256 &&
    runIdSegmentPattern.test(value) && !value.includes('..') &&
    !value.split('/').some(segment=>segment==='.' || segment==='..');
}
const drilldownHandleRegex=DRILLDOWN_HANDLE_PATTERN;
export function isRecoveryTicket(path:string):boolean{
  const prefix='quota-recoveries/';
  return path.startsWith(prefix) && uuidV4.test(path.slice(prefix.length));
}

// Only one standalone user turn can opt in to durable server-side replay. Never
// send tools, an existing conversation, continuation IDs or caller headers.
function recoverySubmission(path:string,options:OperationOptions):boolean{
  const {recovery,method,query}=options,body=asRecord(options.body);
  if(!recovery || method!=='POST' || query!==undefined || path!=='chat/completions' && path!=='responses' ||
    typeof recovery.session!=='string' || !/^omp-[0-9a-f]{32}$/.test(recovery.session) ||
    typeof recovery.turn!=='string' || !uuidV4.test(recovery.turn) || !body || Object.keys(body).length!==3 ||
    body.stream!==false || !isQueryModelId(body.model))return false;
  const history=body[path==='responses'?'input':'messages'];
  const turn=Array.isArray(history) && history.length===1?asRecord(history[0]):undefined;
  return !!turn && Object.keys(turn).length===2 && turn.role==='user' && typeof turn.content==='string' &&
    turn.content.length<=16384 && !!turn.content.trim();
}

function lendingBody(value:unknown):boolean{
  const body=asRecord(value);
  if(!body || !Object.keys(body).every(k=>k==='pool'||k==='lendingPercent'||k==='lendingUntil'))return false;
  const {pool,lendingPercent:percent,lendingUntil:until}=body;
  if(typeof pool!=='string'||!/^qpr_[0-9a-f]{32}$/.test(pool)||typeof percent!=='number'||!Number.isInteger(percent)||percent<0||percent>100)return false;
  return until===undefined || percent>0 && typeof until==='number' && Number.isSafeInteger(until) && until>=100_000_000_000 && until<=8_640_000_000_000_000;
}

function operationQueryAllowed(method:NonNullable<OperationOptions['method']>,path:string,query:OperationOptions['query']):boolean{
  if(query===undefined)return path!=='ws' && path!=='api/usage/by-run';
  if(!asRecord(query))return false;
  const keys=Object.keys(query);
  if(method==='DELETE'){
    return path==='video-bridge/drilldown' && keys.length===1 && keys[0]==='handle' && typeof query.handle==='string' && drilldownHandleRegex.test(query.handle);
  }
  if(method==='PATCH'||path==='search')return false;
  if(method!=='GET')return true;
  if(path==='ws')return keys.length===1 && keys[0]==='handshake' && query.handshake==='1';
  if(path==='video-bridge/drilldown'){
    const allowed=['handle','variant','start','end','limit','page'];
    return typeof query.handle==='string' && drilldownHandleRegex.test(query.handle) &&
      keys.every(k=>allowed.includes(k) && typeof query[k]==='string' && query[k].length>0);
  }
  if(path==='api/usage/by-run'){
    return keys.length===1 && keys[0]==='run_id' && isValidRunId(query.run_id);
  }
  if(path==='api/usage/combo-health'){
    const allowed=['range','comboId','window','days','limit','provider','model'];
    return keys.every(k=>allowed.includes(k) && typeof query[k]==='string' && query[k].length>0 && query[k].length<=160) &&
      (query.comboId===undefined || COMBO_ID_PATTERN.test(query.comboId));
  }
  if(path==='api/usage/cache-health' || path==='api/cache/stats' || path==='search/analytics'){
    const allowed=['range','window','days','limit','provider','model'];
    return keys.every(k=>allowed.includes(k) && typeof query[k]==='string' && query[k].length>0 && query[k].length<=160);
  }
  if(/^(?:files|batches|api\/usage\/route-explain)\//.test(path)||path.startsWith('models/')&&path!=='models/health')return false;
  if(path!=='fal/models' && path!=='batches' && path!=='files')return true;
  const allowed=path==='fal/models'?(keys.length===1 && keys[0]==='endpoint_id'?['endpoint_id']:['q','category','limit','cursor']):
    path==='files'?['limit','after','purpose']:['limit','after'];
  return keys.every(k=>allowed.includes(k) && typeof query[k]==='string' && query[k].length>0);
}

export async function requestOperation(config:Config,key:string,fetchImpl:typeof fetch,path:string,
  options:OperationOptions={},signal?:AbortSignal,leaseOwner?:string):Promise<unknown> {
  const method=options.method??'GET';
  const defaultMaxBytes=method==='GET' && path==='video-bridge/drilldown'?MAX_DRILLDOWN_JSON_BYTES:MAX_JSON_BYTES;
  const {query,body,timeoutMs=config.timeoutMs,maxBytes=defaultMaxBytes,response='json',priority}=options;
  const effectiveQuery=method==='GET' && path==='api/usage/combo-health'
    ?(query===undefined?{range:'24h'}:asRecord(query) && !Object.hasOwn(query,'range')?{range:'24h',...query}:query)
    :query;
  const isManagement=(method==='GET' && managementGetPath.test(path)) || (method==='DELETE' && managementDeletePath.test(path));
  if(isManagement && config.managementApi!==true){
    throw new GatewayError('OmniRoute management API is disabled (set OMNIROUTE_MANAGEMENT_API=true to opt in)','config');
  }
  const routes=method==='GET'?getPath:method==='POST'?postPath:method==='DELETE'?deletePath:method==='PATCH'?patchPath:undefined;
  const falStatus=method==='GET' && /^fal\/jobs\/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(path) &&
    effectiveQuery?.result==='false' && Object.keys(effectiveQuery).length===1;
  const recover=options.recovery!==undefined;
  const ticket=isRecoveryTicket(path) && (method==='GET' || method==='DELETE') && effectiveQuery===undefined;
  const shortlist=method==='POST' && path==='models/query' && effectiveQuery===undefined && validModelQuery(body);
  if(recover && (config.noLog || !recoverySubmission(path,options)) ||
    (recover || ticket || shortlist) && (response!=='json' || maxBytes>MAX_JSON_BYTES)){
    throw new GatewayError('Invalid omniroute operation or limit','config');
  }
  const retrieval=!recover && method==='POST' && (path==='embeddings'||path==='rerank'||path==='chat/completions') && !effectiveQuery;
  const health=method==='GET' && path==='models/health' && !!effectiveQuery?.ids && Object.keys(effectiveQuery).length===1;
  const search=method==='POST' && path==='search' && typeof asRecord(body)?.query==='string';
  const validPatch=method!=='PATCH' || (path.startsWith('me/quota/')?lendingBody(body):!!asRecord(body));
  if(!isManagement && !falStatus && !retrieval && !recover && !ticket && !shortlist && !health && !search && !routes?.test(path) || !operationQueryAllowed(method,path,effectiveQuery) ||
    method!=='POST' && method!=='PATCH' && body!==undefined || !validPatch || path==='session-leases' && !leaseOwner ||
    leaseOwner!==undefined && (path!=='session-leases' || !/^vlo_[\w-]{43}$/.test(leaseOwner)) ||
    !Number.isSafeInteger(maxBytes) || maxBytes<1 || maxBytes>MAX_MEDIA_BYTES || timeoutMs>600_000){
    throw new GatewayError('Invalid omniroute operation or limit','config');
  }
  const {base,path:root}=gatewayBase(config);
  const expectedPath=path.startsWith('api/')?`${root.slice(0,-3)}/${path}`:`${root}/${path}`;
  base.pathname=expectedPath;
  if(effectiveQuery)base.search=new URLSearchParams(effectiveQuery).toString();
  if(base.pathname!==expectedPath || base.search.length>4096)throw new GatewayError('Invalid omniroute operation path','config');
  const isFishAudioVoiceRoute=path==='providers/fishaudio/voices' || path.startsWith('providers/fishaudio/voices/');
  const permissionScope=method==='POST' && (Object.hasOwn(specialtyModelPaths,path) || path.startsWith('text-to-speech/'))?'model':
    (method==='GET' && Object.hasOwn(specialtyReadPaths,path) || isFishAudioVoiceRoute)?'operation':undefined;
  const result=await sendGatewayJson(base.toString(),key,fetchImpl,{method,body,timeoutMs,signal,maxBytes,output:response,leaseOwner,retrieval,
    recovery:options.recovery,chatCompletions:path==='chat/completions',permissionScope,priority});
  if(recover || ticket)options.onRecoveryResponse?.(result.status,result.headers.get('x-omniroute-recovery-state')==='completed');
  if(shortlist)options.onCatalogAvailability?.(catalogAvailability(result.headers));
  if((retrieval || path==='multimodal-embeddings') && options.onServedModel){
    const served=result.headers.get('x-omniroute-model');
    if(served!==null)options.onServedModel(/^[a-z0-9][\w.:/+()-]{0,299}$/i.test(served) && !served.includes(key)?served:'');
  }
  const bill=method==='POST' && path==='music/generations' && (options.onMediaBill || options.onHints)
    ?mediaBill(result.headers):undefined;
  if(bill!==undefined)options.onMediaBill?.(bill);
  if(options.onHints){
    const hints=operationHints(result.headers);
    if(hints){
      if(bill===null)delete hints.gatewayCostHeaderUsd;
      options.onHints(hints);
    }
  }
  return result.payload;
}

/** Lightweight HEAD /v1/models liveness probe without building a full catalog payload. */
export async function probeModels(config:Config,key:string|undefined,fetchImpl:typeof fetch=fetch,signal?:AbortSignal):Promise<{status:number;headers:Headers}> {
  const result=await sendGatewayJson(gatewayUrl(config,'models'),key,fetchImpl,{
    method:'HEAD',signal,timeoutMs:config.timeoutMs,maxBytes:MAX_ERROR_BYTES,
  });
  return {status:result.status,headers:result.headers};
}

/** Probe Codex Responses WebSocket handshake readiness via GET /v1/ws?handshake=1. */
export async function probeCodexWebsocket(config:Config,key:string|undefined,fetchImpl:typeof fetch=fetch,signal?:AbortSignal):Promise<{payload:unknown;headers:Headers}> {
  const {base,path}=gatewayBase(config);
  base.pathname=`${path}/ws`;
  base.search='?handshake=1';
  const result=await sendGatewayJson(base.toString(),key,fetchImpl,{
    method:'GET',signal,timeoutMs:config.timeoutMs,maxBytes:MAX_JSON_BYTES,
  });
  return {payload:result.payload,headers:result.headers};
}

export type VideoBridgeDrilldownVariant='preview'|'standard'|'detail';
export interface VideoBridgeDrilldownQuery {
  handle:string;
  variant?:VideoBridgeDrilldownVariant;
  /** @deprecated Use `variant`; forwarded on the wire as `variant`. */
  tier?:VideoBridgeDrilldownVariant;
  start?:number;
  end?:number;
  limit?:number;
  page?:number;
}

export async function getVideoBridgeDrilldown(config:Config,key:string,fetchImpl:typeof fetch,query:VideoBridgeDrilldownQuery,signal?:AbortSignal):Promise<unknown> {
  if(!drilldownHandleRegex.test(query.handle))throw new GatewayError('Invalid video bridge drilldown handle','config');
  const params:Record<string,string>={handle:query.handle};
  if(query.variant!==undefined && query.tier!==undefined && query.variant!==query.tier){
    throw new GatewayError('Conflicting drilldown variant and tier','config');
  }
  const variant=query.variant??query.tier;
  if(variant!==undefined){
    if(variant!=='preview' && variant!=='standard' && variant!=='detail')throw new GatewayError('Invalid drilldown variant','config');
    params.variant=variant;
  }
  for(const [name,val] of [['start',query.start],['end',query.end],['limit',query.limit],['page',query.page]] as const){
    if(val===undefined)continue;
    if(typeof val!=='number' || !Number.isFinite(val) || val<0 || (name==='limit' && (!Number.isInteger(val) || val<1 || val>8)) ||
      (name==='page' && (!Number.isInteger(val) || val<0)))throw new GatewayError(`Invalid drilldown ${name}`,'config');
    params[name]=String(val);
  }
  if(query.start!==undefined && query.end!==undefined && query.start>=query.end){
    throw new GatewayError('Invalid drilldown window: start must be less than end','config');
  }
  return requestOperation(config,key,fetchImpl,'video-bridge/drilldown',{method:'GET',query:params,maxBytes:MAX_DRILLDOWN_JSON_BYTES},signal);
}

export async function deleteVideoBridgeDrilldown(config:Config,key:string,fetchImpl:typeof fetch,handle:string,signal?:AbortSignal):Promise<unknown> {
  if(!drilldownHandleRegex.test(handle))throw new GatewayError('Invalid video bridge drilldown handle','config');
  return requestOperation(config,key,fetchImpl,'video-bridge/drilldown',{method:'DELETE',query:{handle}},signal);
}

export async function deleteCompletedBatches(config:Config,key:string,fetchImpl:typeof fetch,signal?:AbortSignal):Promise<unknown> {
  return requestOperation(config,key,fetchImpl,'batches/delete-completed',{method:'DELETE'},signal);
}

export async function createFishAudioVoice(config:Config,key:string,fetchImpl:typeof fetch,body:FormData|Record<string,unknown>,signal?:AbortSignal):Promise<unknown> {
  return requestOperation(config,key,fetchImpl,'providers/fishaudio/voices',{method:'POST',body,maxBytes:MAX_MEDIA_BYTES},signal);
}

export async function getFishAudioVoice(config:Config,key:string,fetchImpl:typeof fetch,voiceId:string,signal?:AbortSignal):Promise<unknown> {
  if(!voiceIdRegex.test(voiceId))throw new GatewayError('Invalid Fish Audio voice ID','config');
  return requestOperation(config,key,fetchImpl,`providers/fishaudio/voices/${voiceId}`,{method:'GET'},signal);
}

export async function updateFishAudioVoice(config:Config,key:string,fetchImpl:typeof fetch,voiceId:string,body:Record<string,unknown>,signal?:AbortSignal):Promise<unknown> {
  if(!voiceIdRegex.test(voiceId))throw new GatewayError('Invalid Fish Audio voice ID','config');
  return requestOperation(config,key,fetchImpl,`providers/fishaudio/voices/${voiceId}`,{method:'PATCH',body},signal);
}

export async function deleteFishAudioVoice(config:Config,key:string,fetchImpl:typeof fetch,voiceId:string,signal?:AbortSignal):Promise<unknown> {
  if(!voiceIdRegex.test(voiceId))throw new GatewayError('Invalid Fish Audio voice ID','config');
  return requestOperation(config,key,fetchImpl,`providers/fishaudio/voices/${voiceId}`,{method:'DELETE'},signal);
}

export async function elevenLabsTextToSpeech(config:Config,key:string,fetchImpl:typeof fetch,voiceId:string,body:Record<string,unknown>,
  signal?:AbortSignal,options?:Pick<OperationOptions,'timeoutMs'|'maxBytes'|'onHints'>):Promise<Buffer> {
  if(!voiceIdRegex.test(voiceId))throw new GatewayError('Invalid ElevenLabs voice ID','config');
  return await requestOperation(config,key,fetchImpl,`text-to-speech/${voiceId}`,{
    method:'POST',body,response:'bytes',maxBytes:options?.maxBytes??MAX_MEDIA_BYTES,timeoutMs:options?.timeoutMs,onHints:options?.onHints,
  },signal) as Buffer;
}

export async function elevenLabsSpeechToText(config:Config,key:string,fetchImpl:typeof fetch,body:FormData|Record<string,unknown>,
  signal?:AbortSignal,options?:Pick<OperationOptions,'timeoutMs'|'maxBytes'|'onHints'>):Promise<unknown> {
  return requestOperation(config,key,fetchImpl,'speech-to-text',{
    method:'POST',body,response:'json',maxBytes:options?.maxBytes??MAX_MEDIA_BYTES,timeoutMs:options?.timeoutMs,onHints:options?.onHints,
  },signal);
}

export type ElevenLabsMusicVariant='plan'|'detailed'|'stream'|'detailed/stream';
export async function elevenLabsMusic(config:Config,key:string,fetchImpl:typeof fetch,variant:ElevenLabsMusicVariant,body:Record<string,unknown>,
  signal?:AbortSignal,options?:Pick<OperationOptions,'timeoutMs'|'maxBytes'|'onHints'>):Promise<unknown> {
  if(variant!=='plan' && variant!=='detailed' && variant!=='stream' && variant!=='detailed/stream')
    throw new GatewayError('Invalid ElevenLabs music variant','config');
  return requestOperation(config,key,fetchImpl,`music/${variant}`,{
    method:'POST',body,response:variant==='plan'?'json':'auto',maxBytes:options?.maxBytes??MAX_MEDIA_BYTES,timeoutMs:options?.timeoutMs,onHints:options?.onHints,
  },signal);
}

export async function listMultimodalEmbeddings(config:Config,key:string,fetchImpl:typeof fetch,signal?:AbortSignal):Promise<unknown> {
  return requestOperation(config,key,fetchImpl,'multimodal-embeddings',{method:'GET'},signal);
}

export async function createMultimodalEmbedding(config:Config,key:string,fetchImpl:typeof fetch,body:Record<string,unknown>,
  signal?:AbortSignal,options?:Pick<OperationOptions,'timeoutMs'|'maxBytes'|'onHints'|'onServedModel'>):Promise<unknown> {
  return requestOperation(config,key,fetchImpl,'multimodal-embeddings',{
    method:'POST',body,response:'json',maxBytes:options?.maxBytes??MAX_JSON_BYTES,timeoutMs:options?.timeoutMs,
    onHints:options?.onHints,onServedModel:options?.onServedModel,
  },signal);
}

export type ManagementEndpoint='usageByRun'|'routeExplain'|'cacheHealth'|'comboHealth'|'cacheStats'|'searchAnalytics';
export async function requestManagement(config:Config,key:string|undefined,fetchImpl:typeof fetch,endpoint:ManagementEndpoint,
  options:{id?:string;query?:Record<string,string>;method?:'GET'|'DELETE';signal?:AbortSignal;timeoutMs?:number}={}):Promise<{payload:unknown;headers:Headers}> {
  if(config.managementApi!==true){
    throw new GatewayError('OmniRoute management API is disabled (set OMNIROUTE_MANAGEMENT_API=true to opt in)','config');
  }
  const method=options.method??'GET';
  if(method!=='GET' && !(method==='DELETE' && endpoint==='cacheStats')){
    throw new GatewayError('Unsupported management HTTP method','config');
  }
  const {base,path:root}=gatewayBase(config);
  const apiRoot=root.slice(0,-3);
  let targetPath:string;
  if(endpoint==='usageByRun'){
    const runId=options.query?.run_id;
    if(!isValidRunId(runId))throw new GatewayError('Invalid run_id for usage by-run query','config');
    targetPath=`${apiRoot}/api/usage/by-run`;
  }else if(endpoint==='routeExplain'){
    if(!options.id || !managementIdRegex.test(options.id))throw new GatewayError('Invalid request ID for route-explain','config');
    targetPath=`${apiRoot}/api/usage/route-explain/${options.id}`;
  }else if(endpoint==='cacheHealth')targetPath=`${apiRoot}/api/usage/cache-health`;
  else if(endpoint==='comboHealth'){
    if(options.query?.comboId!==undefined && !COMBO_ID_PATTERN.test(options.query.comboId)){
      throw new GatewayError('Invalid comboId for combo-health query','config');
    }
    targetPath=`${apiRoot}/api/usage/combo-health`;
  }
  else if(endpoint==='cacheStats')targetPath=`${apiRoot}/api/cache/stats`;
  else if(endpoint==='searchAnalytics')targetPath=`${root}/search/analytics`;
  else throw new GatewayError('Unsupported management endpoint','config');
  base.pathname=targetPath;
  const query=endpoint==='comboHealth'?{range:'24h',...options.query}:options.query;
  if(query){
    base.search=new URLSearchParams(query).toString();
    if(base.search.length>4096)throw new GatewayError('Invalid management query','config');
  }
  if(base.pathname!==targetPath)throw new GatewayError('Invalid management endpoint path','config');
  const result=await sendGatewayJson(base.toString(),key,fetchImpl,{
    method,signal:options.signal,timeoutMs:options.timeoutMs??config.timeoutMs,maxBytes:MAX_JSON_BYTES,
  });
  return {payload:result.payload,headers:result.headers};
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

function discardBody(response:Response):void {
  void response.body?.cancel().catch(()=>{});
}

async function readResponse(response:Response,max:number,signal:AbortSignal,expiresAt:number,strictUtf8=false,output:OperationOptions['response']='json'){
  if(Number(response.headers.get('content-length'))>max){discardBody(response);throw new GatewayError('OmniRoute response is too large','too-large');}
  if(!response.body || response.body.locked)throw new GatewayError('OmniRoute response could not be read','network');
  const reader=response.body.getReader();
  const cancelReader=()=>{void reader.cancel().catch(()=>{});};
  signal.addEventListener('abort',cancelReader,{once:true});
  const binary=output==='bytes' || output==='auto' && !/^application\/(?:[\w.+-]+\+)?json(?:\s*;|$)/i.test(response.headers.get('content-type')??'');
  const chunks=binary?[] as Uint8Array[]:undefined;
  const decoder=new TextDecoder('utf-8',{fatal:strictUtf8});
  let text='',bytes=0;
  try{
    for(;;){
      if(signal.aborted || performance.now()>=expiresAt)throw timeoutError();
      let chunk:ReadableStreamReadResult<Uint8Array>;
      try{chunk=await reader.read();}catch{throw new GatewayError('OmniRoute response could not be read','network');}
      if(chunk.done)break;
      bytes+=chunk.value.byteLength;
      if(bytes>max)throw new GatewayError('OmniRoute response is too large','too-large');
      if(chunks){chunks.push(chunk.value);continue;}
      try{text+=decoder.decode(chunk.value,{stream:true});}
      catch{throw new GatewayError('OmniRoute response is not valid JSON','invalid-json');}
    }
  }catch(error){cancelReader();throw error;}
  finally{signal.removeEventListener('abort',cancelReader);reader.releaseLock();}
  if(signal.aborted || performance.now()>=expiresAt)throw timeoutError();
  if(chunks)return {payload:Buffer.concat(chunks,bytes),bytes};
  let payload:unknown;
  try{
    text+=decoder.decode();
    if(output==='text')return {payload:text,bytes};
    payload=JSON.parse(text);
  }catch{throw new GatewayError('OmniRoute response is not valid JSON','invalid-json');}
  if(jsonDepthExceeded(payload))throw new GatewayError('OmniRoute response is nested too deeply','too-deep');
  // Parsing and immediately settled reads can delay the deadline callback.
  if(performance.now()>=expiresAt)throw timeoutError();
  return {payload,bytes};
}

function hasJsonErrorBody(response:Response):boolean {
  return /^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type')??'');
}

function modelRejection(status:number,payload:unknown):ChatModelRejectionCode|undefined {
  const envelope=asRecord(payload),err=asRecord(envelope?.error);
  const code=err?.code??(status===410?envelope?.code:undefined);
  if(status===400 && code==='model_not_supported')return 'model_not_supported';
  if(status===410 && code==='model_shutdown')return 'model_shutdown';
  if(status===404 && code==='model_not_found')return 'model_not_found';
}

/** Inspect only the clone; the SDK still owns the real body and its cancellation. */
export async function readChatModelRejection(response:Response,signal?:AbortSignal):Promise<ChatModelRejectionCode|undefined> {
  if((response.status!==400 && response.status!==404 && response.status!==410) || signal?.aborted || !hasJsonErrorBody(response) || response.bodyUsed ||
    !response.body || response.body.locked || Number(response.headers.get('content-length'))>MAX_ERROR_BYTES)return;
  const deadline=new AbortController();
  const observed=signal?AbortSignal.any([signal,deadline.signal]):deadline.signal;
  const expiresAt=performance.now()+250;
  const timer=setTimeout(()=>deadline.abort(),250);
  // Do not wait for tee cancellation: it can depend on the SDK reading its branch.
  const interrupted=Promise.withResolvers<undefined>();
  const abort=()=>interrupted.resolve(undefined);
  observed.addEventListener('abort',abort,{once:true});
  try{
    const result=await Promise.race([interrupted.promise,readResponse(response.clone(),MAX_ERROR_BYTES,observed,expiresAt,true)]);
    if(result && !observed.aborted)return modelRejection(response.status,result.payload);
  }catch{/* An unreadable or incomplete body is not evidence. */}
  finally{
    clearTimeout(timer);
    observed.removeEventListener('abort',abort);
  }
}

function parseRetryAfter(response:Response,status:number):number|undefined {
  if(status!==429 && status!==503)return undefined;
  const retry=response.headers.get('retry-after');
  if(!retry || !/^\d{1,5}$/.test(retry))return undefined;
  const wait=Number(retry);
  return wait && wait<=86400?wait:undefined;
}

const upstreamProviderPattern=/^No credentials for provider:\s*([a-z][a-z0-9_-]{1,31})\.?$/i;
function unconfiguredUpstreamProvider(message:unknown,credential:string):string|undefined {
  if(typeof message!=='string' || message.length>128)return;
  const match=upstreamProviderPattern.exec(message.trim());
  if(!match)return;
  const provider=match[1].toLowerCase();
  if(/^(?:sk-|oma_live_|olx_)/i.test(provider) || provider===credential.toLowerCase() || containsCredential(provider,[credential]))return;
  return provider;
}

async function responseError(response:Response,signal:AbortSignal,expiresAt:number,max:number,operation:boolean,chatCompletions:boolean,
  credential:string,permissionScope?:SpecialtyPermissionScope):Promise<GatewayError>{
  const {status}=response;
  const wait=parseRetryAfter(response,status);
  // Only the gateway's documented OpenAI error envelope and status/code pairs
  // are policy evidence. Never retain its message, details, labels or reset data.
  const inspectEnvelope=[400,403,410,413,415,429,503].includes(status) || (operation || permissionScope!==undefined) && [401,404,409].includes(status);
  if(inspectEnvelope && hasJsonErrorBody(response)){
    try{
      const {payload}=await readResponse(response,Math.min(max,MAX_ERROR_BYTES),signal,expiresAt,true);
      const envelope=asRecord(payload),err=asRecord(envelope?.error);
      if(status===401){
        const provider=unconfiguredUpstreamProvider(err?.message??envelope?.message,credential);
        if(provider){
          return new SpecialtyPermissionError(401,permissionScope??'operation',undefined,'upstream_provider_unconfigured',provider);
        }
        if(permissionScope)return new SpecialtyPermissionError(401,permissionScope);
      }
      const rejection=chatCompletions?modelRejection(status,payload):undefined;
      if(rejection)return new GatewayError(chatModelRejectionMessage(rejection),'http',status,undefined,rejection);
      const code=err?.code??(status===410 || ((status===413 || status===415) && !err)?envelope?.code:undefined);
      const rawReason=err?.reason??envelope?.reason;
      const reason=typeof rawReason==='string' && Object.hasOwn(errorReasons,rawReason)?rawReason:undefined;
      if(status===403 && permissionScope){
        return new SpecialtyPermissionError(403,permissionScope,code==='permission_denied'?'permission_denied':undefined,reason);
      }
      if(status===403 && code==='permission_denied'){
        const message=reason==='connection_allowlist'
          ?'OmniRoute denied this request (permission_denied: connection_allowlist, HTTP 403). Check the key connection allowlist.'
          :reason==='quota_scope'
          ?'OmniRoute denied this request (permission_denied: quota_scope, HTTP 403). Check the key quota scopes.'
          :'OmniRoute request failed (HTTP 403)';
        return new GatewayError(message,'http',403,undefined,'permission_denied',undefined,reason);
      }
      if(status===410 && code==='PROVIDER_RETIRED'){
        return new GatewayError('OmniRoute provider retired (PROVIDER_RETIRED, HTTP 410)','http',410,undefined,'PROVIDER_RETIRED');
      }
      if(status===410 && code==='model_shutdown'){
        return new GatewayError(MODEL_SHUTDOWN_MESSAGE,'http',410,undefined,'model_shutdown');
      }
      if(status===413 && code==='PAYLOAD_TOO_LARGE'){
        return new GatewayError('OmniRoute rejected the request payload because it is too large (PAYLOAD_TOO_LARGE, HTTP 413). Reduce input size and retry.','http',413,undefined,'PAYLOAD_TOO_LARGE',undefined,reason);
      }
      if(status===413 && code==='body_exceeds_budget'){
        return new GatewayError('OmniRoute rejected the request body because it exceeds the gateway byte budget (body_exceeds_budget, HTTP 413). Reduce input size and retry.','http',413,undefined,'body_exceeds_budget',undefined,reason);
      }
      if(status===413 && code==='chat_history_too_large'){
        const detail=reason==='message_limit' || reason==='structure_limit'?`chat_history_too_large: ${reason}`:'chat_history_too_large';
        return new GatewayError(`OmniRoute rejected the conversation history because it exceeds gateway admission limits (${detail}, HTTP 413). Compact or shorten the conversation and retry.`,'http',413,undefined,'chat_history_too_large',undefined,reason);
      }
      if(status===415 && code==='unsupported_media_type'){
        return new GatewayError('OmniRoute rejected the request Content-Type (unsupported_media_type, HTTP 415). Send a supported media type such as application/json.','http',415,undefined,'unsupported_media_type');
      }
      if(status===415 && code==='unsupported_content_encoding'){
        return new GatewayError('OmniRoute rejected the request Content-Encoding (unsupported_content_encoding, HTTP 415).','http',415,undefined,'unsupported_content_encoding');
      }
      if((status===415 || status===400) && code==='invalid_content_encoding'){
        return new GatewayError(`OmniRoute rejected a malformed Content-Encoding header or body (invalid_content_encoding, HTTP ${status}).`,'http',status,undefined,'invalid_content_encoding');
      }
      if(status===503 && code==='resource_pressure'){
        const detail=reason==='background_shed'?'resource_pressure: background_shed':'resource_pressure';
        return new GatewayError(`omniroute ${detail} (HTTP 503)`,'http',503,undefined,'resource_pressure',wait,reason);
      }
      if(status===503 && code==='chat_admission_busy'){
        const retryHint=wait!==undefined?` Retry after ${wait}s.`:'';
        return new GatewayError(`OmniRoute chat admission is temporarily busy (chat_admission_busy, HTTP 503).${retryHint}`,'http',503,undefined,'chat_admission_busy',wait,reason);
      }
      if(operation && typeof code==='string' && Object.hasOwn(operationErrors,code)){
        return new GatewayError(`omniroute ${code} (HTTP ${status})`,'http',status,undefined,code,wait,reason);
      }
      if(typeof code==='string' && Object.hasOwn(policyErrors,code)){
        const policyCode=code as GatewayPolicyCode;
        const [expected,message]=policyErrors[policyCode];
        if(status===expected)return new GatewayError(`${message} (HTTP ${status})`,'http',status,policyCode,undefined,wait);
      }
    }catch(error){
      if(signal.aborted || performance.now()>=expiresAt || error instanceof GatewayError && error.code==='timeout')throw timeoutError();
      // Missing, malformed and excessively large envelopes aren't evidence.
    }
  }else discardBody(response);
  if(permissionScope && (status===401 || status===403))return new SpecialtyPermissionError(status,permissionScope);
  return new GatewayError(`OmniRoute request failed (HTTP ${status})`,'http',status,undefined,undefined,wait);
}

/** Bounded same-origin transport. Never surface upstream error bodies, keys, or arbitrary exception text. */
async function sendGatewayJson(url:string,key:string|undefined,fetchImpl:typeof fetch,
  options:{method:'GET'|'HEAD'|'POST'|'DELETE'|'PATCH';body?:unknown;signal?:AbortSignal;budget?:GatewayBudget;timeoutMs:number;maxBytes:number;falSubmit?:boolean;idempotencyKey?:string;output?:OperationOptions['response'];leaseOwner?:string;retrieval?:boolean;chatCompletions?:boolean;recovery?:OperationOptions['recovery'];permissionScope?:SpecialtyPermissionScope;priority?:'background'}){
  const {method,signal,budget,timeoutMs,maxBytes}=options;
  const credential=validCredential(key);
  if(!credential)throw new GatewayError('Set a valid OMNIROUTE_API_KEY','config');
  if(signal?.aborted)throw new GatewayError('OmniRoute request cancelled','cancelled');
  if(budget && (budget.deadline.aborted || performance.now()>=budget.expiresAt))throw timeoutError();
  if(!Number.isFinite(timeoutMs) || timeoutMs<=0 || timeoutMs>2147483647)throw new GatewayError('Invalid OmniRoute timeout','config');
  const expiresAt=budget?.expiresAt??performance.now()+timeoutMs;
  const headers:Record<string,string>={Authorization:`Bearer ${credential}`,Accept:'application/json'};
  if(options.idempotencyKey)headers['Idempotency-Key']=options.idempotencyKey;
  if(options.leaseOwner)headers['X-OmniRoute-Lease-Owner']=options.leaseOwner;
  if(options.priority==='background')headers['x-omniroute-priority']='background';
  if(options.recovery){
    headers['X-OmniRoute-Quota-Recovery']='auto';
    headers['X-OmniRoute-Session']=options.recovery.session;
    headers['X-OmniRoute-Recovery-Turn']=options.recovery.turn;
  }
  if(options.retrieval){
    headers['X-OmniRoute-No-Cache']='true';
    headers['X-OmniRoute-No-Memory']='true';
    headers['X-OmniRoute-No-Log']='true';
  }
  if(options.output==='bytes'||options.output==='auto')headers.Accept='*/*';
  let body:string|FormData|undefined;
  if(method==='POST'||method==='PATCH'){
    if(options.output && options.body instanceof FormData){
      body=options.body;
      let size=0;
      body.forEach((value,name)=>{
        size+=Buffer.byteLength(name)+(typeof value==='string'?Buffer.byteLength(value):value.size+Buffer.byteLength(value.name))+256;
      });
      if(size>MAX_MEDIA_BYTES)throw new GatewayError('omniroute upload is too large','too-large');
    }else{
      body=encodeBody(options.body??(options.output?{}:undefined),options.output?MAX_MEDIA_BYTES:maxBytes);
      headers['Content-Type']='application/json';
    }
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
    if(options.falSubmit && typeof body==='string'){
      falStatus=response.status;
      falRequestId=localFalId(response.headers.get('X-Request-ID'),credential,body);
      if(falRequestId===options.idempotencyKey?.slice(4))falRequestId=undefined;
    }
    if(controller.signal.aborted || performance.now()>=expiresAt){discardBody(response);throw timeoutError();}
    const max=Math.min(maxBytes,budget?.remainingBytes??Infinity);
    if(!response.ok)throw await responseError(response,controller.signal,expiresAt,max,options.output!==undefined,options.chatCompletions===true,credential,options.permissionScope);
    if(method==='HEAD'){
      discardBody(response);
      return {payload:undefined,status:response.status,headers:response.headers};
    }
    if(response.status===204){
      discardBody(response);
      const payload=options.output==='bytes'?Buffer.alloc(0):options.output==='text'?'':{};
      return {payload,status:response.status,headers:response.headers,...(falRequestId?{falRequestId}:{})};
    }
    const {payload,bytes}=await readResponse(response,max,controller.signal,expiresAt,options.output!==undefined,options.output);
    if(budget)budget.remainingBytes-=bytes;
    return {payload,status:response.status,headers:response.headers,...(falRequestId?{falRequestId}:{})};
  };
  try{return await Promise.race([work(),interrupted]);}
  catch(error){
    // HTTP 400 can result from malformed upstream JSON after dispatch.
    // A timeout is inconclusive even when the submission cannot be replayed.
    if(options.falSubmit && !(error instanceof GatewayError && error.policyCode) &&
      (falStatus===undefined || (falStatus>=200 && falStatus<300) || falStatus===400 || falStatus===408 || falStatus>=500)){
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
export function safeLabel(value:unknown,fallback:string):string {
  const label=typeof value==='string'?stripDisplayControls(value.slice(0,120)):'';
  return label.trim()?label:fallback;
}
