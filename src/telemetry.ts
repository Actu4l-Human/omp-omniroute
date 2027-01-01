import { createHash } from 'node:crypto';
import type {ContextMeasurement} from './context-metrics.ts';
import type { DiscardedAttemptReason, ProviderResponseMetadata } from '@oh-my-pi/pi-ai';
import { nonnegative, readUsageCost, readUsageMetadataCost, type UsageCost } from './cost.ts';
import {headerUsd} from './media-billing.ts';
import { containsCredential, containsCredentialText, redactCredentials, redactKnownTokens } from './redaction.ts';
import {compressionEngines,compressionRequests,parseCompressionSetting,type CompressionRequest,type CompressionSetting} from './compression.ts';

/** `service_tier` values OMP sends and OpenAI-style responses carry. `standard` is Claude's `speed` value, not an OpenAI tier. */
const OPENAI_TIERS=['auto','default','flex','scale','priority','ultrafast'] as const;
/** Anthropic `speed` literals; OMP sends `fast` for a `priority` selection and the stream may echo either. */
const CLAUDE_SPEEDS=['fast','standard'] as const;
// OMP's sticky provider-session serialization changes on our native transports.
const PROVIDER_LATCHES=['strict-tools','cache-control','cache-control-options','image-cap','thinking-prefix-drop',
  'encrypted-reasoning','native-history','thinking-replay','unsigned-thinking-replay','fast-mode','additional-tools','inline-tools'] as const;
const REASONING_MODES=['adaptive','enabled','disabled','between_tools','pro','off','none'] as const;
const REASONING_EFFORTS=['off','none','minimal','low','medium','high','xhigh','max'] as const;
const REASONING_SUMMARIES=['auto','concise','detailed'] as const;
const ACCOUNT_FALLBACK_REASONS=['capacity','stream_early_eof','stream_readiness','empty_content_sibling','pre_response_timeout','upstream_error'] as const;
const COMPRESSION_MODES=[
  ...compressionRequests,'lite','standard','aggressive','ultra','rtk','codex-responses','omniglyph','stacked',
  ...compressionEngines.map(engine=>`engine:${engine}` as const),
] as const;
const COMPRESSION_SOURCES=['request-header','api-key','routing-override','active-profile','auto-trigger','default','off'] as const;
const MAX_REASONING_BODY_CHARS=32*1024;
// The gateway's recovery includes names taken from upstream error bodies. Its
// syntax check does not make arbitrary names safe to display, even under messages.*.
const DROPPED_FIELD_NAMES:Readonly<Record<string,true>>={reasoning:true,reasoning_effort:true,reasoning_budget:true,reasoning_content:true,
  thinking:true,think:true,chat_template:true,context_management:true,diagnostics:true,verbosity:true,top_k:true,top_p:true,
  temperature:true,seed:true,user:true,response_format:true,tools:true,tool_choice:true,parallel_tool_calls:true,service_tier:true,speed:true,
  maxRetries:true,stream_options:true,cache_control:true,'cache_control.ttl':true,'response_format.json_schema':true,
  'messages.*.name':true,'messages.*.reasoning_content':true};
const MAX_DROPPED_FIELDS=32,MAX_DROPPED_FIELD_LENGTH=128;
const DROPPED_FIELDS_HEADER='x-omniroute-dropped-fields';
const DROPPED_UPSTREAM_HEADERS_HEADER='x-omniroute-dropped-upstream-headers';
const MAX_DROPPED_UPSTREAM_HEADERS=1000;
type ProviderLatchName=typeof PROVIDER_LATCHES[number];
type RequestedReasoning={mode?:typeof REASONING_MODES[number];effort?:typeof REASONING_EFFORTS[number];summary?:typeof REASONING_SUMMARIES[number];};
/** Responses API events whose `response` envelope reports the served tier and usage. */
const RESPONSE_TERMINAL=['response.completed','response.incomplete','response.failed','response.done'] as const;
const STREAM_ERROR_CODES=['bad_request','invalid_api_key','payment_required','permission_denied','model_not_found',
  'model_not_supported','model_shutdown','rate_limit_exceeded','subscription_sharing_usage_limit_exceeded','client_disconnected','internal_server_error',
  'bad_gateway','service_unavailable','gateway_timeout','invalid_authentication','upstream_error','stream_error','stream_interrupted',
  'stream_early_eof','invalid_sse_payload',
  'upstream_http2_stream_error','upstream_stream_truncated',
  'context_length_exceeded','context_window_exceeded','rate_limit_error','overloaded_error','content_filter','data_inspection_failed','sensitive_words_detected',
  'moderation_blocked','misalignment_policy_violation','content_policy_violation','provider_safety_rejection','cyber_policy','openrouter_prompt_injection_block',
  'billing_api_budget_exhausted','blocked_by_key_policy','no_eligible_targets','client_version_unsupported'] as const;
// OmniRoute preserves the wire spelling of these case-insensitive provider identifiers.
const CASE_INSENSITIVE_STREAM_ERROR_CODES=['responsibleaipolicyviolation','datainspectionfailed'] as const;
type StreamErrorCode=typeof STREAM_ERROR_CODES[number]|typeof CASE_INSENSITIVE_STREAM_ERROR_CODES[number];
export type ChatModelRejectionCode='model_not_supported'|'model_shutdown'|'model_not_found';
// Codex's default family and the additional family confirmed by the gateway's
// forwarding contract. An active family does not relabel another family's counters.
export const codexActiveLimitLabels={codex:'Codex',codex_other:'Additional Codex limit'} as const;
export const codexReachedTypeLabels={rate_limit_reached:'Rate limit reached',
  workspace_owner_credits_depleted:'Workspace owner credits depleted',workspace_member_credits_depleted:'Workspace member credits depleted',
  workspace_owner_usage_limit_reached:'Workspace owner usage limit reached',workspace_member_usage_limit_reached:'Workspace member usage limit reached'} as const;
const codexOtherLimitName='GPT-5-Codex-Spark';
type CodexWindows={primaryUsedPercent?:number;secondaryUsedPercent?:number};
type CodexQuota={scope:'upstream-account';activeLimit?:keyof typeof codexActiveLimitLabels;reachedType?:keyof typeof codexReachedTypeLabels;
  codex?:CodexWindows;other?:CodexWindows & {name?:typeof codexOtherLimitName}};
const RATE_LIMIT=/^anthropic-ratelimit-(?:requests|(?:input-|output-)?tokens)-(?:limit|remaining|reset)$/;
const UNIFIED_LIMIT=/^anthropic-ratelimit-unified-(?:(?:(?:(?:grace-)?(?:5h|7d)|overage|slow(?:-budget)?)-)?(?:status|reset|utilization|in-use|offer|retry-after|max-wait|surpassed-threshold|disabled-reason)|fallback-percentage|representative-claim|upgrade-paths)$/;
/** Protocol literals kept distinct: a Claude speed is never reported as an OpenAI tier. */
export type Tier=typeof OPENAI_TIERS[number]|typeof CLAUDE_SPEEDS[number];
/** `not-requested`: the payload omitted the field. `other`: a value outside the field's allowlist was sent and is not retained. */
type RequestedTier=Tier|'not-requested'|'other';
/** `unknown`: no protocol-defined field reported a recognizable tier. */
type ServedTier=Tier|'unknown';
export interface RequestControls { stickySessions:boolean; bypassCache:boolean; bypassMemory:boolean; noLog:boolean; }
export interface GatewayHints {
  gatewayCostHeaderUsd?:number;
  gatewayTokenHeaders?:{input?:number;output?:number};
}
type TokenSource='reported'|'estimated'|'unknown';
type TokenField='input'|'output'|'cacheRead'|'cacheWrite';
type TokenSources=Partial<Record<TokenField,TokenSource>>;

export interface RequestRecord extends GatewayHints {
  requestedModel:string; servedModel?:string; responseModel?:string; upstreamProvider?:string; requestId?:string;
  /** Provenance of upstreamProvider; body labels are not gateway route evidence. */
  providerSource?:'header'|'response';
  /** Explicit gateway replay marker, independent of semantic cache and incremental price. */
  idempotentReplay?:true;
  /** OmniRoute flushed an early synthetic SSE keepalive before upstream responded, deferring X-OmniRoute-* headers. */
  headersDeferredByKeepalive?:true;
  hostFallback?:{confirmed?:true};
  routingDecision?:string; gatewayVersion?:string; status?:number; observedResponses:number;
  tokensPerSecond?:number;
  selectedConnectionPlan?:string;
  gatewayProgress?:string;
  comboTrace?:string;
  modalityBridge?:string;
  videoDrilldown?:string;
  /** Additional gateway routing attempts reported for the final response. Omission is not proof of zero. */
  fallbackAttempts?:number;
  /** Gateway-reported translated upstream names from the final response. Omission is not proof of zero. */
  droppedFields?:{names:readonly string[];omitted:number};
  /** Count of upstream response headers dropped by OmniRoute's forwarding budget. Omission is not proof of zero. */
  droppedUpstreamHeaders?:number;
  accountFallbacks?:number; accountFallbackReasons?:Record<string,number>; sameAccountRetries?:number; routingWaitMs?:number;
  emergencyFallback?:{from:string;to:string};
  contextWindow?:number; contextWindowBelowRequested?:true;
  /** Opt-in non-streaming remaining context tokens (X-OmniRoute-Context-Remaining). */
  contextRemaining?:number;
  measurement?:ContextMeasurement;
  cacheWriteTier?:'short'|'long'|'split';
  /** Included in cacheWrite, not additional tokens or a gateway tariff declaration. */
  cacheWrite1hTokens?:number;
  /** The adapter trimmed or omitted prompt content, independently of gateway compression. */
  promptCompacted?:true;
  gatewayLatencyMs?:number;
  requestedCompression?:CompressionSetting|'other';
  compression?:{mode:typeof COMPRESSION_MODES[number];source:typeof COMPRESSION_SOURCES[number];beforeTokens?:number;afterTokens?:number};
  startedAt:string; finishedAt:string; elapsedMs:number; ttftMs?:number; outcome:string;
  /** The final failed attempt included an error frame, not an HTTP error response. */
  inStreamFailure?:true;
  streamErrorCode?:StreamErrorCode;
  /** Exact gateway model rejection, distinguished from a generic HTTP 400, 404, 406 or 410. */
  gatewayErrorCode?:ChatModelRejectionCode;
  /** Provider waits, including unbilled HTTP retries. Delay is scheduled, not measured. */
  retries?:{count:number;reasons:Record<string,number>;delayMs:number};
  /** Observed failed or interrupted attempts; excludes successful empty completions and does not count retry notices as attempts. */
  failedAttempts?:number;
  /** Allowlisted sticky OMP serialization changes, including flips during a replay. */
  providerLatches?:Partial<Record<ProviderLatchName,number>>;
  tokens?:{input?:number;output?:number;reasoning?:number;cacheRead?:number;cacheWrite?:number;total?:number};
  /** Valid wire counters on the final attempt (bit mask). Older records omit this witness. */
  suppliedTokens?:number;
  /** Explicit wire evidence, independent of native counts and price. Supplied dimensions without a source are unmarked. */
  tokenSources?:TokenSources;
  cost:{source:'reported'|'estimated'|'unknown';usd?:number};
  /** Catalog estimate before any accounting override, explicit incremental bill, and final OMP total. */
  estimatedUsd?:number; reportedUsd?:number; reportedCostSource?:UsageCost['source']|'cache-hit'; ompTotalUsd?:number;
  cacheHit?:boolean; costSavedUsd?:number; providerCredits?:number;
  /** A generic false HIT flag alone does not report a cache lookup. */
  cacheStatus?:'hit'|'miss'|'bypass'|'ineligible'|'unknown';
  cacheSimilarity?:number; cacheSavedTokens?:number; cacheSyntheticLatency?:true;
  rateLimits?:Record<string,string>;
  /** Forwarded quota for the serving upstream account, not for the caller's gateway key. */
  codexQuota?:CodexQuota;
  /** Unpriced attempts lack reported USD. Zero reported USD is a known amount. */
  discardedAttempts?:{count:number;reasons:Record<string,number>;tokens:number;reportedUsd?:number;unpriced?:number};
  /** Tier sent on the wire: an OpenAI `service_tier` or Claude `speed` literal. Absent until a request payload was observed. */
  requestedTier?:RequestedTier;
  /** Known options on the last readable, bounded outgoing payload, not reasoning applied by the server. */
  requestedReasoning?:RequestedReasoning;
  /** Explicit Claude translation reported by the gateway, not upstream execution. */
  effortRemap?:{requested:'max'|'xhigh';effective:'high'}|{requested:'minimal';effective:'none'};
  /** Known settings from OMP's prepared payload when that dispatch's wire body was unavailable. */
  preparedReasoning?:RequestedReasoning;
  reasoningSummaryObserved?:true;
  /** Tier the response itself reported, never inferred from the request or the host message. This is what the response said, not confirmed service. `unknown` means no recognized tier was observed in this response. */
  servedTier?:ServedTier;
}
const obj=(v:unknown):Record<string,unknown> => v && typeof v==='object' && !Array.isArray(v)?v as Record<string,unknown>:{};
const literal=<T extends string>(v:unknown,allow:readonly T[]):v is T=>typeof v==='string'&&(allow as readonly string[]).includes(v);
const TOKEN_FIELDS=['input','output','cacheRead','cacheWrite'] as const;
const TOKEN_SOURCE_VALUES=['reported','estimated','unknown'] as const;
const WIRE_TOKEN_FIELDS={input:'input',output:'output',cacheRead:'cacheRead',cacheWrite:'cacheCreation'} as const;

/** The raw transports and response metadata hooks must agree on a semantic hit. */
export function confirmedCacheHit(cache:unknown,hit:unknown):boolean {
  return hit==='true'||hit!=='false'&&cache==='HIT';
}

// Preserve explicit null as invalid rather than mistaking it for an omitted counter.
const counter=(fields:Record<string,unknown>,key:string):unknown=>fields[key]===null?false:fields[key];
const validTokenCounter=(value:unknown):value is number=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=0;

/** The SDK can normalize an absent wire counter to zero; keep that value for
 * diagnostics, but require a wire witness before using it as token evidence. */
export function suppliedTokenValue(row:RequestRecord,field:TokenField):number|undefined {
  if(row.suppliedTokens!==undefined && !(row.suppliedTokens&(1<<TOKEN_FIELDS.indexOf(field))))return;
  const value=row.tokens?.[field];
  return validTokenCounter(value)?value:undefined;
}

function cacheTierCounter(value:unknown,five:string,hour:string):unknown {
  if(value===undefined)return;
  const tiers=obj(value);
  const first=tiers[five],second=tiers[hour];
  if(validTokenCounter(first)&&(second===undefined||validTokenCounter(second)))return first;
  if(first===undefined&&validTokenCounter(second))return second;
  return false;
}
function wireToken(fields:Record<string,unknown>,name:TokenField):unknown {
  if(name==='input')return counter(fields,'prompt_tokens')??counter(fields,'input_tokens');
  if(name==='output')return counter(fields,'completion_tokens')??counter(fields,'output_tokens');
  const details=obj(fields.prompt_tokens_details??fields.input_tokens_details);
  if(name==='cacheRead')return counter(details,'cached_tokens')??counter(fields,'cache_read_input_tokens')??
    counter(fields,'cached_tokens')??counter(fields,'prompt_cache_hit_tokens')??counter(fields,'cachedContentTokenCount');
  // Unlike Responses cache-write buckets, the Anthropic TTL breakdown only
  // partitions an existing write count; DeepSeek misses are uncached input.
  return counter(details,'cache_creation_tokens')??counter(details,'cache_write_tokens')??counter(fields,'cache_creation_input_tokens')??
    counter(fields,'cache_created_input_tokens')??counter(fields,'cache_write_tokens')??
    cacheTierCounter(details.cache_write_tokens_details??fields.cache_write_tokens_details,'ttl_30m_tokens','ttl_12h_tokens');
}
function nonemptyError(value:unknown):Record<string,unknown>|undefined {
  if(!value||typeof value!=='object'||Array.isArray(value))return;
  for(const key in value)if(Object.hasOwn(value,key))return value as Record<string,unknown>;
}
function readStreamFailure(frame:Record<string,unknown>,type:string):{code?:StreamErrorCode;rejectionCode?:ChatModelRejectionCode}|undefined {
  const top=nonemptyError(frame.error);
  const response=type==='response.failed'||type==='response.completed'?obj(frame.response):undefined;
  const responseFailed=type==='response.failed'||response?.status==='failed';
  if(!responseFailed&&type!=='error'&&!top&&!(typeof frame.error==='string'&&frame.error.length))return;
  const error=responseFailed?nonemptyError(response?.error)??nonemptyError(response?.last_error)??top:top??(type==='error'?frame:undefined);
  const reportedCode=error?.code===undefined&&type==='error'?frame.code:error?.code;
  const code=literal(reportedCode,STREAM_ERROR_CODES)?reportedCode:typeof reportedCode==='string'?
    CASE_INSENSITIVE_STREAM_ERROR_CODES.find(known=>reportedCode.length===known.length&&reportedCode.toLowerCase()===known):undefined;
  if(!code)return {};
  const expectedStatus=error?.code==='model_not_supported'?400:error?.code==='model_shutdown'?410:error?.code==='model_not_found'?404:undefined;
  if(expectedStatus!==undefined){
    const {status,status_code:statusCode}=error!;
    const outerStatus=frame.type==='error'&&error!==frame?frame.status_code:undefined;
    if((status??statusCode??outerStatus)===expectedStatus&&
      (status===undefined||status===expectedStatus)&&(statusCode===undefined||statusCode===expectedStatus)&&(outerStatus===undefined||outerStatus===expectedStatus)){
      return {code,rejectionCode:error!.code as ChatModelRejectionCode};
    }
  }
  return {code};
}
function headerInteger(value:unknown,min=0,max=Number.MAX_SAFE_INTEGER):number|undefined {
  if(typeof value==='string'&&/^\d{1,16}$/.test(value)){
    const n=Number(value);
    if(n>=min&&n<=max)return n;
  }
}

function readRateLimits(entries:Iterable<[string,unknown]>,secrets:string[]):Record<string,string>|undefined {
  const rateLimits:Record<string,string>={};
  for(const [name,value] of entries){
    const key=name.toLowerCase();
    if((RATE_LIMIT.test(key)||UNIFIED_LIMIT.test(key)) && typeof value==='string' && value.trim()){
      rateLimits[key]=redactText(value,secrets);
    }
  }
  return Object.keys(rateLimits).length?rateLimits:undefined;
}

function readCodexQuota(header:(name:string)=>unknown,secrets:string[]):CodexQuota|undefined {
  const safe=(value:unknown):value is string=>typeof value==='string'&&value.length>0&&value.length<=64&&
    !/[^ -~]/.test(value)&&!containsCredential(value,secrets);
  const active=header('x-codex-active-limit');
  const id=safe(active)?active.toLowerCase().replaceAll('-','_'):undefined;
  const activeLimit=id!==undefined&&Object.hasOwn(codexActiveLimitLabels,id)&&!containsCredential(id,secrets)
    ?id as keyof typeof codexActiveLimitLabels:undefined;
  const reached=header('x-codex-rate-limit-reached-type');
  const reachedType=safe(reached)&&Object.hasOwn(codexReachedTypeLabels,reached)?reached as keyof typeof codexReachedTypeLabels:undefined;
  const rawName=header('x-codex-other-limit-name');
  const name=safe(rawName)&&rawName.toLowerCase()===codexOtherLimitName.toLowerCase()&&!containsCredential(codexOtherLimitName,secrets)
    ?codexOtherLimitName:undefined;
  const percent=(value:unknown):number|undefined=>{
    if(!safe(value)||!/^(?:100|[1-9]\d?|0)(?:\.\d{1,6})?$/.test(value))return;
    const n=Number(value);
    if(n<=100)return n;
  };
  function windows(prefix:'x-codex'|'x-codex-other'):CodexWindows|undefined {
    const primaryUsedPercent=percent(header(`${prefix}-primary-used-percent`));
    const secondaryUsedPercent=percent(header(`${prefix}-secondary-used-percent`));
    if(primaryUsedPercent===undefined&&secondaryUsedPercent===undefined)return;
    return {...(primaryUsedPercent!==undefined?{primaryUsedPercent}:{}),...(secondaryUsedPercent!==undefined?{secondaryUsedPercent}:{})};
  }
  const codex=windows('x-codex'),otherWindows=windows('x-codex-other');
  const other:CodexQuota['other']=name?{...otherWindows,name}:otherWindows;
  if(!activeLimit&&!reachedType&&!codex&&!other)return;
  return {scope:'upstream-account',...(activeLimit?{activeLimit}:{}),...(reachedType?{reachedType}:{}),
    ...(codex?{codex}:{}),...(other?{other}:{})};
}

// Header counters can be provisional or use a different input definition.
// Never merge them into SDK usage, token totals, prices or calibration.
function tokenHeaders(incoming:unknown,outgoing:unknown,placeholder=false):GatewayHints['gatewayTokenHeaders']{
  const min=placeholder?1:0,input=headerInteger(incoming,min),output=headerInteger(outgoing,min);
  if(input===undefined && output===undefined)return;
  return {...(input!==undefined?{input}:{}),...(output!==undefined?{output}:{})};
}

/** Only these numeric hints leave a successful operation's response headers. */
export function operationHints(headers:Headers):GatewayHints|undefined {
  const gatewayCostHeaderUsd=headerUsd(headers.get('x-omniroute-response-cost'));
  const gatewayTokenHeaders=tokenHeaders(headers.get('x-omniroute-tokens-in'),headers.get('x-omniroute-tokens-out'));
  if(gatewayCostHeaderUsd!==undefined || gatewayTokenHeaders)return {gatewayCostHeaderUsd,gatewayTokenHeaders};
}

/** A route label safe to display or persist as an OMP assistant identity. Never rewrite an unsafe ID. */
export function routeLabel(value:unknown,secrets:string[]=[]):string|undefined {
  if(typeof value==='string'&&/^[a-z\d][a-z\d._@:+/()\-]{0,159}$/i.test(value)&&
    !/:\/\/|\/\/|(?:^|\/)\.\.?(?:\/|$)|^[a-z]:\/|^(?:home|users|var|tmp|etc|root|opt|mnt|private)\/|omp-[\da-f]{32}|(?:^|\/)\b(?:sk-|oma_live_|olx_)[a-z\d_-]{8,}/i.test(value)&&
    !containsCredentialText(value)&&redactCredentials(value,secrets)===value)return value;
}

function readDroppedFields(value:unknown,secrets:string[]):RequestRecord['droppedFields'] {
  if(typeof value!=='string'||!value||value.length>MAX_DROPPED_FIELDS*(MAX_DROPPED_FIELD_LENGTH+2)-2)return;
  const fields=value.split(', ',MAX_DROPPED_FIELDS+1);
  if(fields.length>MAX_DROPPED_FIELDS)return;
  // A credential spanning list separators is not a list of public names.
  if(secrets.some(secret=>secret.includes(',')&&containsCredential(value,[secret])))return;
  const names:string[]=[];
  let omitted=0;
  for(const field of new Set(fields)){
    if(!field||field.length>MAX_DROPPED_FIELD_LENGTH||/[^A-Za-z0-9_.*[\]-]/.test(field))return;
    if(Object.hasOwn(DROPPED_FIELD_NAMES,field)&&!containsCredential(field,secrets))names.push(field);
    else omitted++;
  }
  return {names,omitted};
}

function readAccountReasons(value:unknown):Record<string,number>|undefined {
  if(typeof value!=='string'||value.length>256)return;
  let reasons:Record<string,number>|undefined;
  for(const entry of value.split(',',8)){
    const reason=entry.trim();
    if(!literal(reason,ACCOUNT_FALLBACK_REASONS)&&!/^http_[1-5]\d{2}$/.test(reason))continue;
    reasons??={};reasons[reason]=(reasons[reason]??0)+1;
  }
  return reasons;
}

function readCompression(value:unknown):RequestRecord['compression'] {
  if(typeof value!=='string'||value.length>1024)return;
  // Only parse the prefix; rule names and counters are operator-controlled.
  const [mode,origin,tokens]=value.split(/;\s*/,3);
  const source=origin?.startsWith('source=')?origin.slice(7):undefined;
  if(!literal(mode,COMPRESSION_MODES)||!literal(source,COMPRESSION_SOURCES))return;
  const pair=tokens?.match(/^tokens=(\d{1,16})->(\d{1,16})$/);
  const beforeTokens=headerInteger(pair?.[1]),afterTokens=headerInteger(pair?.[2]);
  return {mode,source,...(beforeTokens!==undefined&&afterTokens!==undefined?{beforeTokens,afterTokens}:{})};
}
function readEffortRemap(value:unknown,secrets:string[]):RequestRecord['effortRemap'] {
  if(typeof value!=='string'||value.length>40||containsCredential(value,secrets))return;
  switch(value){
    case 'requested=max; effective=high':return {requested:'max',effective:'high'};
    case 'requested=xhigh; effective=high':return {requested:'xhigh',effective:'high'};
    case 'requested=minimal; effective=none':return {requested:'minimal',effective:'none'};
  }
}
function headerNumber(value:unknown,min=0,max=1_000_000):number|undefined {
  if(typeof value==='number')return Number.isFinite(value)&&value>=min&&value<=max?value:undefined;
  if(typeof value==='string'&&/^\d+(?:\.\d{1,6})?$/.test(value.trim())){
    const n=Number(value.trim());
    if(Number.isFinite(n)&&n>=min&&n<=max)return n;
  }
}
function safeTelemetryHeader(value:unknown,secrets:string[],maxLen:number):string|undefined {
  if(typeof value!=='string')return;
  const trimmed=value.trim();
  if(!trimmed || trimmed.length>maxLen || /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(trimmed) || containsCredential(trimmed,secrets))return;
  const redacted=redactText(trimmed,secrets,maxLen).trim();
  if(redacted && redacted===trimmed && !/\[redacted\]/.test(redacted))return redacted;
}
// Middleware-only headers (e.g. x-omniroute-route-class: CLIENT_API and
// x-omniroute-version stamped on every admitted CLIENT_API response since PR #23818)
// are emitted even when OmniRoute flushes a synthetic SSE keepalive before upstream
// responds. Only real route/telemetry headers prove headers were not deferred.
const ROUTE_TELEMETRY_HEADERS=new Set([
  'x-omniroute-model','x-omniroute-provider','x-omniroute-decision',
  'x-omniroute-request-id','x-omniroute-cache',
  'x-omniroute-response-cost',
]);
export const CONNECTION_PLAN_PATTERN=/^(?:(?:(?:chatgpt|claude|codex|gemini|github copilot|copilot|google ai|kimi|z\.ai|zai|cursor) )?(?:free|personal|go|plus|pro\+?|pro ?lite|pro ?max|max(?: (?:5x|20x))?|chatgpt ?team|team|teams|business|enterprise|edu|education|individual|standard|premium|advanced|ultra|lite|basic|paid)|(?:default_)?claude_(?:max(?:_(?:5x|20x))?|pro|ai|team|teams|enterprise|free))$/i;
function safeConnectionPlan(value:unknown,secrets:string[]):string|undefined {
  const label=safeTelemetryHeader(value,secrets,64);
  return label && CONNECTION_PLAN_PATTERN.test(label)?label:undefined;
}
/** OmniRoute canonical video-bridge drill-down handle format (`v1.<43-char-base64url>` or 64-hex). */
export const DRILLDOWN_HANDLE_PATTERN=/^(?:v1\.[A-Za-z0-9_-]{43}|[0-9a-f]{64})$/;
const MAX_DRILLDOWN_HANDLES=4;
const MAX_MODALITY_BRIDGE_LENGTH=768;
function safeDrilldownHandle(value:unknown,secrets:string[]):string|undefined {
  if(typeof value!=='string')return;
  const trimmed=value.trim();
  if(!trimmed || trimmed.length>MAX_DRILLDOWN_HANDLES*64+(MAX_DRILLDOWN_HANDLES-1)*4 || containsCredential(trimmed,secrets))return;
  const rawTokens=trimmed.split(',');
  if(rawTokens.length>MAX_DRILLDOWN_HANDLES)return;
  const tokens:string[]=[];
  for(const raw of rawTokens){
    const token=raw.trim();
    if(!DRILLDOWN_HANDLE_PATTERN.test(token) || containsCredential(token,secrets))return;
    tokens.push(token);
  }
  const joined=tokens.join(',');
  if(!containsCredential(joined,secrets))return joined;
}
function isEmptyChatKeepaliveChunk(frame:Record<string,unknown>):boolean {
  if(frame.object!=='chat.completion.chunk')return false;
  if(typeof frame.model==='string' && frame.model.trim().length>0)return false;
  const choices=frame.choices;
  if(choices===undefined)return true;
  if(!Array.isArray(choices) || choices.length===0)return true;
  if(choices.length>1)return false;
  const first=obj(choices[0]);
  if(first.finish_reason!=null)return false;
  const delta=obj(first.delta);
  const content=delta.content,reasoning=delta.reasoning_content??delta.reasoning;
  if(typeof content==='string' && content.length>0)return false;
  if(typeof reasoning==='string' && reasoning.length>0)return false;
  if(Array.isArray(delta.tool_calls) && delta.tool_calls.length>0)return false;
  return true;
}
function readRequestedReasoning(payload:unknown):RequestedReasoning|undefined {
  const body=obj(payload);
  const reasoning=obj(body.reasoning),thinking=obj(body.thinking),template=obj(body.chat_template_kwargs);
  const enabled=reasoning.enabled??body.enable_thinking??template.enable_thinking??template.thinking;
  const mode=reasoning.mode??thinking.type??(typeof enabled==='boolean'?(enabled?'enabled':'disabled'):undefined);
  // Adaptive Claude requests can carry a default output_config.effort even when thinking is disabled/absent.
  const thinkingActive=thinking.type==='adaptive'||thinking.type==='enabled';
  const outputEffort=thinkingActive?obj(body.output_config).effort:undefined;
  const effort=body.reasoning_effort??reasoning.effort??thinking.effort??outputEffort??template.reasoning_effort;
  const summary=reasoning.summary;
  const recognizedMode=literal(mode,REASONING_MODES),recognizedEffort=literal(effort,REASONING_EFFORTS),recognizedSummary=literal(summary,REASONING_SUMMARIES);
  if(recognizedMode||recognizedEffort||recognizedSummary)return {
    ...(recognizedMode?{mode}:{}),...(recognizedEffort?{effort}:{}),...(recognizedSummary?{summary}:{}),
  };
}
function readWirePayload(body:string):Record<string,unknown>|undefined {
  // Don't reparse large prompts or claim prepared fields describe the wire.
  if(body.length>MAX_REASONING_BODY_CHARS)return;
  try{
    const value:unknown=JSON.parse(body);
    if(value&&typeof value==='object'&&!Array.isArray(value))return obj(value);
  }catch{/* No readable JSON observation. */}
}
const httpStatus=(value:unknown):value is number=>typeof value==='number'&&Number.isInteger(value)&&value>=100&&value<=599;
function retryReason(status:unknown,reason:unknown):string {
  if(httpStatus(status)&&status>=400)return `http-${status}`;
  if(typeof reason!=='string')return 'other';
  // The provider's first error line may contain private request data. Never store it, even redacted.
  const line=reason.slice(0,200);
  if(/^empty[ -]completion$/i.test(line))return 'empty-completion';
  if(/rate[ -]?limit|too many requests/i.test(line))return 'rate-limit';
  if(/overload|capacity/i.test(line))return 'overload';
  if(/timed? ?out|stalled/i.test(line))return 'timeout';
  if(/network|fetch failed|socket|connection|ECONN|ENOTFOUND/i.test(line))return 'network';
  return 'other';
}
export function redactText(s:string,secrets:string[]=[],maxLen=300):string {
  return redactKnownTokens(redactCredentials(s,secrets))
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu,' ').slice(0,maxLen);
}
export function sessionTag(sessionId:string):string {
  return 'omp-'+createHash('sha256').update('omp-omniroute/session/'+sessionId).digest('hex').slice(0,32);
}
export function buildRequestHeaders(controls:RequestControls,sessionId?:string,headers:Record<string,string>={},compression?:CompressionRequest,priority?:'background'):Record<string,string> {
  const result={...headers};
  const set=(name:string,value:string)=>{for(const old of Object.keys(result))if(old.toLowerCase()===name.toLowerCase())delete result[old];result[name]=value;};
  if(sessionId) {
    const tag=sessionTag(sessionId);
    // OmniRoute 3.8.54 attributes requests to agent sessions via x-omniroute-session-id
    // (read before client-native session headers). Sticky routing additionally pins X-Session-Id.
    set('X-OmniRoute-Session-Id',tag);
    if(controls.stickySessions)set('X-Session-Id',tag);
  }
  if(controls.bypassCache){
    set('X-OmniRoute-No-Cache','true');
    set('X-OpenRouter-Cache','false');
  }
  if(controls.bypassMemory)set('x-omniroute-no-memory','true');
  if(controls.noLog)set('x-omniroute-no-log','true');
  if(compression!==undefined)set('x-omniroute-compression',compression);
  if(priority==='background')set('x-omniroute-priority','background');
  return result;
}
export interface AttemptObserver {
  readonly reportedCost:number|undefined;
  readonly discardReason:DiscardedAttemptReason;
  discarded(message:unknown,reason:DiscardedAttemptReason):void;
  payload(payload?:unknown,serializedBody?:string):void;
  failedResponse(status:number):void;
  failedTransport():void;
}
export function createRequestObserver(modelId:string,pricingStatus:string|undefined,started=Date.now(),secrets:string[]=[],inspect=true,requestedContextWindow?:number) {
  let info:Partial<RequestRecord>={};let attempts=0,reasoningTokens:number|undefined;
  let tokenSources:TokenSources|undefined, suppliedTokens=0;
  type ObserveUsage=(usage:Record<string,unknown>,event:string)=>void;
  function noteTokenSources(fields:Record<string,unknown>):void {
    const raw=Object.hasOwn(fields,'usage_evidence')?fields.usage_evidence:fields.usageEvidence;
    const evidence=obj(raw);
    const invalidEvidence=raw!==undefined&&evidence!==raw;
    for(let i=0;i<TOKEN_FIELDS.length;i++){
      const name=TOKEN_FIELDS[i],key=WIRE_TOKEN_FIELDS[name],bit=1<<i;
      const hasMarker=Object.hasOwn(evidence,key);
      const source=obj(evidence[key]).source;
      const valid=literal(source,TOKEN_SOURCE_VALUES);
      const count=wireToken(fields,name);
      if(count===undefined){
        // An explicit unknown dimension without a counter can describe a
        // placeholder, but sparse frames cannot relabel earlier counters.
        if(!(suppliedTokens&bit)&&hasMarker&&(!valid||source==='unknown'))(tokenSources??={})[name]='unknown';
        continue;
      }
      if(!validTokenCounter(count)){
        suppliedTokens&=~bit;
        (tokenSources??={})[name]='unknown';
        continue;
      }
      suppliedTokens|=bit;
      if(invalidEvidence)(tokenSources??={})[name]='unknown';
      else if(hasMarker)(tokenSources??={})[name]=valid?source:'unknown';
      else if((name==='input'||name==='output')&&fields.estimated!==undefined&&fields.estimated!==false){
        (tokenSources??={})[name]=fields.estimated===true?'estimated':'unknown';
      }else if(tokenSources)delete tokenSources[name];
    }
  }
  const costRank=(source:RequestRecord['reportedCostSource']):number=>
    source==='usage.cost_in_usd_ticks'?3:source==='usage.cost'?2:source==='usage_metadata.amount'?1:0;
  const noteUsage=(usage:unknown,event:string,observe?:ObserveUsage,metadata?:unknown)=>{
    const hasUsage=Boolean(usage&&typeof usage==='object'&&!Array.isArray(usage));
    if(hasUsage){
      const fields=usage as Record<string,unknown>;
      observe?.(fields,event);
      if(inspect){
        noteTokenSources(fields);
        const details=obj(fields.output_tokens_details);
        const count=nonnegative(obj(fields.completion_tokens_details).reasoning_tokens)??
          nonnegative(details.reasoning_tokens)??nonnegative(details.thinking_tokens);
        if(count!==undefined&&Number.isSafeInteger(count))reasoningTokens=count;
      }
    }
    // Replayed credits and USD describe the original request, not the zero-cost hit.
    if(info.reportedCostSource==='cache-hit')return;
    if(hasUsage && inspect){
      const credits=nonnegative((usage as Record<string,unknown>).provider_credits);
      if(credits!==undefined)info.providerCredits=credits;
    }
    const amount=(hasUsage?readUsageCost(usage):undefined)??readUsageMetadataCost(metadata,hasUsage?usage:undefined);
    if(!amount||costRank(amount.source)<costRank(info.reportedCostSource))return;
    info.reportedUsd=amount.usd;
    info.reportedCostSource=amount.source;
  };
  // Not reset by response(): discarded attempts precede the delivered one.
  let discardedCount=0,discardedUnpriced=0,discardedTokens=0,discardedUsd:number|undefined;
  const discardedReasons:Record<string,number>={};
  let dispatched=false,failed=false,priorFailures=0;
  let providerLatches:RequestRecord['providerLatches'];
  // A retry may reuse prepared parameters without calling onPayload again.
  // Stage only the allowlisted selection, never the body or an unrecognized value.
  let prepared:RequestedTier|undefined,requested:RequestedTier|undefined;
  let stagedReasoning:RequestedReasoning|undefined;
  let requestedReasoning:RequestedReasoning|null|undefined;
  let preparedReasoning:RequestedReasoning|undefined;
  const prepare=(payload:unknown)=>{
    stagedReasoning=undefined;
    if(!payload||typeof payload!=='object'||Array.isArray(payload))return;
    const body=payload as Record<string,unknown>;
    const speed=body.service_tier===undefined;
    const sent=speed?body.speed:body.service_tier;
    prepared=sent===undefined?'not-requested':literal(sent,speed?CLAUDE_SPEEDS:OPENAI_TIERS)?sent:'other';
    stagedReasoning=readRequestedReasoning(body);
  };
  let served:Tier|undefined;
  let cacheEligibility:'eligible'|'ineligible'|'bypass'|undefined;
  let requestedCompression:RequestRecord['requestedCompression'];
  let retries:RequestRecord['retries'];
  let emptyRetry=false,streamFailure=false;
  let modelRejectionCode:ChatModelRejectionCode|undefined;
  let streamErrorCode:StreamErrorCode|undefined;
  let sawRouteHeader=false,sawSseFrame=false;
  const resetAttempt=()=>{
    info={};served=reasoningTokens=streamErrorCode=modelRejectionCode=undefined;emptyRetry=streamFailure=false;
    tokenSources=undefined;suppliedTokens=0;sawRouteHeader=false;sawSseFrame=false;
  };
  const retireFailure=()=>{
    if(failed||streamFailure)priorFailures++;
    dispatched=failed=false;
  };
  const noteServed=<T extends Tier>(v:unknown,allow:readonly T[])=>{if(literal(v,allow))served=v;};
  const text=(v:unknown)=>typeof v==='string'&&v.length>0?redactText(v,secrets):undefined;
  // Local inspection may show redaction markers. They must never become a
  // native served-model identity, nor allow a path or arbitrary reply text.
  const responseLabel=(value:unknown)=>{
    if(typeof value!=='string' || value.length>512)return;
    const redacted=redactCredentials(value,secrets);
    if(redacted===value)return routeLabel(value);
    return redacted.length<=160 && routeLabel(redacted.replaceAll('[redacted]','masked'))?redacted:undefined;
  };
  function accountQuota(h:(name:string)=>unknown):void {
    const quota=readCodexQuota(h,secrets);
    if(quota)info.codexQuota=quota;
    else delete info.codexQuota;
  }
  function accountRouting(h:(name:string)=>unknown):void {
    info.accountFallbacks=headerInteger(h('x-omniroute-account-fallbacks'),1,1_000_000);
    info.accountFallbackReasons=readAccountReasons(h('x-omniroute-account-fallback-reasons'));
    info.sameAccountRetries=headerInteger(h('x-omniroute-same-account-retries'),1,1_000_000);
    info.routingWaitMs=headerInteger(h('x-omniroute-routing-wait-ms'),1,1_000_000);
    const droppedFields=readDroppedFields(h(DROPPED_FIELDS_HEADER),secrets);
    if(droppedFields)info.droppedFields=droppedFields;
    else delete info.droppedFields;
    const droppedUpstreamHeaders=headerInteger(h(DROPPED_UPSTREAM_HEADERS_HEADER),1,MAX_DROPPED_UPSTREAM_HEADERS);
    if(droppedUpstreamHeaders!==undefined)info.droppedUpstreamHeaders=droppedUpstreamHeaders;
    else delete info.droppedUpstreamHeaders;
  }
  return {
    response(response:ProviderResponseMetadata) {
      resetAttempt();attempts++;
      const h:Record<string,unknown>=Object.create(null);
      for(const [key,value] of Object.entries(obj(response.headers))){
        const name=key.toLowerCase();
        if(ROUTE_TELEMETRY_HEADERS.has(name) && value!==undefined && value!=='')sawRouteHeader=true;
        // Fetch joins repeats with commas, but response hooks can supply a plain record.
        h[name]=inspect&&(name.startsWith('x-codex-')||name==='x-omniroute-prompt-compacted')&&Object.hasOwn(h,name)?undefined:value;
      }
      const cache=h['x-omniroute-cache'],hit=h['x-omniroute-cache-hit'];
      // Keep the explicit HIT accounting contract independent of local eligibility.
      const confirmedHit=confirmedCacheHit(cache,hit);
      const headerCost=headerUsd(h['x-omniroute-response-cost']);
      if(confirmedHit&&headerCost===0){
        info.reportedUsd=0;
        info.reportedCostSource='cache-hit';
      }
      if(!inspect)return;
      const stream=typeof h['content-type']==='string'&&/^text\/event-stream(?:\s*;|$)/i.test(h['content-type']);
      const placeholder=stream&&!confirmedHit;
      info.gatewayCostHeaderUsd=placeholder&&headerCost===0?undefined:headerCost;
      const hints=tokenHeaders(h['x-omniroute-tokens-in'],h['x-omniroute-tokens-out'],placeholder);
      if(hints)info.gatewayTokenHeaders=hints;
      const latency=headerInteger(h['x-omniroute-latency-ms']);
      info.gatewayLatencyMs=placeholder&&latency===0?undefined:latency;
      info.cacheStatus=confirmedHit?'hit':cache==='BYPASS'||cacheEligibility==='bypass'?'bypass':
        cache==='INELIGIBLE'||cacheEligibility==='ineligible'?'ineligible':cache==='MISS'&&cacheEligibility==='eligible'?'miss':'unknown';
      info.cacheHit=confirmedHit?true:info.cacheStatus==='miss'?false:undefined;
      if(h['x-omniroute-idempotent']==='true')info.idempotentReplay=true;
      if(confirmedHit){
        const similarity=headerUsd(h['x-omniroute-cache-similarity']);
        if(similarity!==undefined&&similarity<=1)info.cacheSimilarity=similarity;
        info.cacheSavedTokens=headerInteger(h['x-omniroute-savings-tokens']);
        if(h['x-omniroute-cache-latency']==='synthetic')info.cacheSyntheticLatency=true;
      }
      if(httpStatus(response.status)){
        dispatched=true;
        info.status=response.status;
        if(response.status>=400)failed=true;
      }
      info.requestId=text(h['x-omniroute-request-id'])??text(response.requestId);
      info.upstreamProvider=routeLabel(h['x-omniroute-provider'],secrets);
      if(info.upstreamProvider!==undefined)info.providerSource='header';
      info.servedModel=routeLabel(h['x-omniroute-model'],secrets);
      const decision=text(h['x-omniroute-decision']);
      info.routingDecision=placeholder?decision?.replace(/(?:^|;\s*)latency_ms=0(?=;|$)/,'').replace(/^;\s*/,'')||undefined:decision;
      const fallback=h['x-omniroute-fallback-attempts'];
      if(typeof fallback==='string'&&fallback[0]!=='0')info.fallbackAttempts=headerInteger(fallback,1);
      const header=(name:string)=>h[name];
      accountRouting(header);
      // A semantic hit can replay metadata from a different upstream account.
      if(!confirmedHit&&!info.idempotentReplay&&info.status!==undefined&&(info.status>=200&&info.status<300||info.status===429))accountQuota(header);
      const emergency=h['x-omniroute-emergency-fallback'];
      if(typeof emergency==='string'&&emergency.length<=330){
        const pair=emergency.match(/^from=([^;]+); to=([^;]+)$/);
        const from=routeLabel(pair?.[1],secrets),to=routeLabel(pair?.[2],secrets);
        if(from&&to)info.emergencyFallback={from,to};
      }
      info.contextWindow=headerInteger(h['x-omniroute-context-window'],1);
      if(info.contextWindow!==undefined&&requestedContextWindow!==undefined&&info.contextWindow<requestedContextWindow)info.contextWindowBelowRequested=true;
      info.contextRemaining=headerInteger(h['x-omniroute-context-remaining'],0);
      info.compression=readCompression(h['x-omniroute-compression']);
      if(info.status!==undefined && info.status>=200 && info.status<300 && h['x-omniroute-prompt-compacted']==='true')info.promptCompacted=true;
      const remap=readEffortRemap(h['x-omniroute-effort-applied'],secrets);
      if(remap)info.effortRemap=remap;
      info.gatewayVersion=text(h['x-omniroute-version']);
      info.costSavedUsd=headerUsd(h['x-omniroute-cost-saved']);
      const tps=headerNumber(h['x-omniroute-tokens-per-second'],0.000001,1_000_000);
      if(tps!==undefined)info.tokensPerSecond=tps;
      const connectionPlan=safeConnectionPlan(h['x-omniroute-selected-connection-plan'],secrets);
      if(connectionPlan)info.selectedConnectionPlan=connectionPlan;
      const progress=safeTelemetryHeader(h['x-omniroute-progress'],secrets,120);
      if(progress)info.gatewayProgress=progress;
      const comboTrace=safeTelemetryHeader(h['x-omniroute-combo-trace'],secrets,240);
      if(comboTrace)info.comboTrace=comboTrace;
      const modalityBridge=safeTelemetryHeader(h['x-omniroute-modality-bridge'],secrets,MAX_MODALITY_BRIDGE_LENGTH);
      if(modalityBridge)info.modalityBridge=modalityBridge;
      const videoDrilldown=safeDrilldownHandle(h['x-omniroute-video-drilldown'],secrets);
      if(videoDrilldown)info.videoDrilldown=videoDrilldown;
      // Per-key policy may forward upstream anthropic-ratelimit-* headers (OmniRoute 3.8.54).
      const rateLimits=readRateLimits(Object.entries(h),secrets);
      if(rateLimits)info.rateLimits=rateLimits;
    },
    prepare,
    /** Actual dispatch, with either a fresh payload or the last staged selection. */
    payload(payload?:unknown,serializedBody?:string,bypassCache=false) {
      if(inspect)retireFailure();
      resetAttempt();
      requestedCompression=undefined;
      if(!inspect)return;
      dispatched=true;
      if(payload!==undefined)prepare(payload);
      requested=prepared;
      const body=serializedBody!==undefined?readWirePayload(serializedBody):
        payload&&typeof payload==='object'&&!Array.isArray(payload)?obj(payload):undefined;
      requestedReasoning=body?readRequestedReasoning(body)??null:undefined;
      preparedReasoning=requestedReasoning===undefined?stagedReasoning:undefined;
      stagedReasoning=undefined;
      cacheEligibility=bypassCache?'bypass':body?body.temperature===0?'eligible':'ineligible':undefined;
    },
    cacheBypassed() {
      cacheEligibility='bypass';
    },
    compressionRequest(value:string|null):void {
      if(!inspect)return;
      if(value===null){requestedCompression='inherit';return;}
      const setting=parseCompressionSetting(value);
      requestedCompression=setting&&setting!=='inherit'&&!containsCredential(value,secrets)&&
        (value===setting||!containsCredential(setting,secrets))?setting:'other';
    },
    /** Non-2xx responses can bypass OMP's response hook. Don't count them as hook observations. */
    failedResponse(status:number) {
      if(!inspect||!httpStatus(status))return;
      info.status=status;
      delete info.codexQuota;
      modelRejectionCode=undefined;
      if(status>=300)failed=true;
    },
    noteModelUnavailable(code:ChatModelRejectionCode='model_not_supported'):void {
      const expected=code==='model_shutdown'?410:code==='model_not_found'?404:400;
      if(inspect&&info.status===expected)modelRejectionCode=code;
    },
    get modelUnavailable():boolean{return modelRejectionCode!==undefined;},
    get modelRejectionCode():ChatModelRejectionCode|undefined{return modelRejectionCode;},
    failedTransport() {
      if(inspect)failed=true;
    },
    failedRouting(headers:Headers) {
      // OMP may reject a response before its onResponse hook. Keep narrow
      // routing and HTTP 429 quota/rate-limit evidence without changing the hook count.
      if(!inspect)return;
      const header=(name:string)=>headers.get(name);
      accountRouting(header);
      if(info.status===429){
        accountQuota(header);
        const rateLimits=readRateLimits(headers.entries(),secrets);
        if(rateLimits)info.rateLimits=rateLimits;
      }
    },
    latch(value:unknown):void {
      if(!inspect)return;
      const {name}=obj(value);
      if(!literal(name,PROVIDER_LATCHES))return;
      providerLatches??={};
      providerLatches[name]=(providerLatches[name]??0)+1;
    },
    /** One SSE frame; `event` is the frame's `event:` name when the transport supplies one. */
    sse(data:string,event?:string|null,observe?:ObserveUsage) {
      // Read only bounded metadata and usage. Never retain content or error prose.
      const firstFrame=!sawSseFrame;
      sawSseFrame=true;
      // SSE comment keepalives (e.g. `: keepalive`) carry non-JSON data.
      if(event==='comment' && firstFrame && !sawRouteHeader){
        if(inspect)info.headersDeferredByKeepalive=true;
        return;
      }
      try {
        const payload:unknown=JSON.parse(data);
        const frame=obj(payload);
        // OmniRoute opens slow streams (~1s TTFT) with a synthetic keepalive that flushes HTTP
        // headers early, stripping X-OmniRoute-* route headers before upstream responds.
        if(frame.id==='chatcmpl-keepalive' || (firstFrame && !sawRouteHeader && isEmptyChatKeepaliveChunk(frame))){
          if(inspect && !sawRouteHeader)info.headersDeferredByKeepalive=true;
          return;
        }
        const type=typeof frame.type==='string'?frame.type:event??'';
        if(firstFrame && !sawRouteHeader && type==='ping'){
          if(inspect)info.headersDeferredByKeepalive=true;
          return;
        }
        const terminal=(RESPONSE_TERMINAL as readonly string[]).includes(type);
        const response=obj(frame.response);
        const provisional=type==='response.created'||type==='response.in_progress';
        const keepalive=provisional&&typeof response.id==='string'&&/^resp_keepalive_omniroute(?:_|$)/.test(response.id);
        if(keepalive){
          if(inspect && !sawRouteHeader)info.headersDeferredByKeepalive=true;
          if(type==='response.in_progress' || type==='response.created')return;
        }
        // Feed counters for sparse terminal receipts without treating
        // provisional envelope usage as a settlement.
        if(provisional&&!keepalive&&response.usage&&typeof response.usage==='object'&&!Array.isArray(response.usage)){
          const usage=response.usage as Record<string,unknown>;
          observe?.(usage,type);
          if(inspect)noteTokenSources(usage);
        }
        const envelope=terminal?response.usage:type==='message_start'?obj(frame.message).usage:frame.usage;
        const envelopeMeta=terminal?response.usage_metadata:undefined;
        if(envelope!==frame.usage||envelopeMeta!==undefined)noteUsage(envelope,type,observe,envelopeMeta);
        noteUsage(frame.usage,frame.error?'error':type,observe);
        if(!inspect)return;
        const reply=type==='message_start'?obj(frame.message):response;
        const trailing=obj(frame.omniroute??frame.x_omniroute??frame.omniroute_metadata??response.omniroute??response.x_omniroute);
        // Parse any trailing OmniRoute metadata emitted in SSE frames (e.g. after keepalive flush).
        if(Object.keys(trailing).length){
          info.servedModel??=routeLabel(trailing.served_model??trailing.model,secrets);
          if(info.upstreamProvider===undefined){
            const provider=routeLabel(trailing.provider,secrets);
            if(provider!==undefined){info.upstreamProvider=provider;info.providerSource='response';}
          }
          info.requestId??=text(trailing.request_id??trailing.requestId);
          info.routingDecision??=text(trailing.decision??trailing.routing_decision);
          info.tokensPerSecond??=headerNumber(trailing.tokens_per_second??trailing.tokensPerSecond,0.000001,1_000_000);
          info.selectedConnectionPlan??=safeConnectionPlan(trailing.selected_connection_plan??trailing.connection_plan,secrets);
          info.gatewayProgress??=safeTelemetryHeader(trailing.progress,secrets,120);
          info.comboTrace??=safeTelemetryHeader(trailing.combo_trace,secrets,240);
          info.modalityBridge??=safeTelemetryHeader(trailing.modality_bridge,secrets,MAX_MODALITY_BRIDGE_LENGTH);
          info.videoDrilldown??=safeDrilldownHandle(trailing.video_drilldown,secrets);
        }
        const failure=readStreamFailure(frame,type);
        if(failure){
          streamFailure=true;streamErrorCode??=failure.code;
          if(failure.rejectionCode&&(info.status===undefined||info.status>=200&&info.status<300))modelRejectionCode=failure.rejectionCode;
        }
        if((type==='response.reasoning_summary_text.delta'&&typeof frame.delta==='string'&&frame.delta.length)||
          (type==='response.reasoning_summary_text.done'&&typeof frame.text==='string'&&frame.text.length)||
          (type==='response.reasoning_summary_part.done'&&obj(frame.part).type==='summary_text'&&typeof obj(frame.part).text==='string'&&obj(frame.part).text)){
          info.reasoningSummaryObserved=true;
        }
        // Chat chunks name the model at the top level; Responses and Messages name it inside their envelope.
        info.responseModel??=responseLabel(frame.model)??responseLabel(reply.model);
        if(info.upstreamProvider===undefined){
          const provider=routeLabel(frame.provider,secrets)??routeLabel(reply.provider,secrets);
          if(provider!==undefined){info.upstreamProvider=provider;info.providerSource='response';}
        }
        info.requestId??=text(frame.id);
        // Latest recognized wire tier wins; never infer it from the request.
        if(terminal)noteServed(response.service_tier,OPENAI_TIERS);
        else if(type==='message_start'||type==='message_delta')noteServed(obj(envelope).speed,CLAUDE_SPEEDS);
        else noteServed(frame.service_tier,OPENAI_TIERS);
      }catch{}
    },
    /** Delivered output, not a raw SSE event: the host buffers replayable attempts. */
    delta(value:unknown,at?:number):void {
      if(info.ttftMs===undefined&&typeof value==='string'&&value.length)info.ttftMs=Math.max(0,(at??Date.now())-started);
    },
    retry(value:unknown):void {
      if(!value||typeof value!=='object'||Array.isArray(value))return;
      // OMP reports the wait BEFORE the billing hook. Leave the old cost intact until discard or replay.
      const {status,reason,delayMs}=obj(value);
      emptyRetry=reason==='empty completion';
      if(!inspect)return;
      const bucket=retryReason(status,reason);
      if(dispatched&&!emptyRetry&&bucket!=='empty-completion')failed=true;
      retries??={count:0,reasons:{},delayMs:0};
      retries.count++;
      retries.reasons[bucket]=(retries.reasons[bucket]??0)+1;
      const delay=nonnegative(delayMs);
      if(delay!==undefined&&delay<=Number.MAX_SAFE_INTEGER-retries.delayMs)retries.delayMs+=delay;
    },
    /** Host-discarded attempt (empty completion / provider error). Keeps only a count, a bounded reason, tokens and reported cost. */
    discarded(message:unknown,reason:unknown):void {
      requestedCompression=undefined;
      if(!inspect){resetAttempt();return;}
      discardedCount++;
      const bucket=reason==='empty-completion'||reason==='provider-error'?reason:'other';
      discardedReasons[bucket]=(discardedReasons[bucket]??0)+1;
      discardedTokens+=nonnegative(obj(obj(message).usage).totalTokens)??0;
      if(info.reportedUsd===undefined||info.idempotentReplay||(info.cacheHit===true&&info.reportedCostSource!=='cache-hit'))discardedUnpriced++;
      else discardedUsd=(discardedUsd??0)+info.reportedUsd;
      if(reason==='provider-error')failed=true;
      retireFailure();
      resetAttempt();
    },
    get reportedCost(){return info.reportedUsd;},
    get discardReason():DiscardedAttemptReason{return emptyRetry?'empty-completion':'provider-error';},
    finish(message:unknown,ended=Date.now(),originalTotal?:number|null,observedUsage?:unknown):RequestRecord {
      const m=obj(message);const usage=obj(observedUsage??m.usage);
      const observedSummary=info.reasoningSummaryObserved||(Array.isArray(m.content)&&m.content.some(block=>{
        const {type,summary,thinking}=obj(block);
        return type==='thinking'&&summary===true&&typeof thinking==='string'&&thinking.length>0;
      }));
      const ompTotalUsd=nonnegative(obj(obj(m.usage).cost).total);
      // null means an interrupted attempt supplied no counters, not an explicit zero.
      const estimatedUsd=pricingStatus==='estimated'?nonnegative(originalTotal===undefined?ompTotalUsd:originalTotal):undefined;
      const source=info.reportedUsd!==undefined?'reported':estimatedUsd!==undefined?'estimated':'unknown';
      const ttftMs=info.ttftMs??nonnegative(m.ttft);
      const interrupted=dispatched&&!emptyRetry&&(m.stopReason==='error'||m.stopReason==='aborted');
      const inStreamFailure=streamFailure&&m.stopReason==='error'&&(info.status===undefined||info.status>=200&&info.status<300);
      const failedAttempts=priorFailures+(failed||interrupted||inStreamFailure?1:0);
      const ttl=obj(usage.cttl),five=ttl.ephemeral5m===undefined?0:ttl.ephemeral5m,hour=ttl.ephemeral1h===undefined?0:ttl.ephemeral1h;
      const writes=usage.cacheWrite;
      // Only a supplied, coherent split partitions writes. A partial or mixed
      // split cannot establish a single cache expiry for the whole prompt.
      const split=inspect && originalTotal!==null && !!(suppliedTokens&(1<<TOKEN_FIELDS.indexOf('cacheWrite'))) &&
        tokenSources?.cacheWrite!=='unknown' && validTokenCounter(writes) && writes>0 &&
        validTokenCounter(five) && validTokenCounter(hour) && five+hour<=writes;
      return {...info,requestedModel:redactText(modelId,secrets),observedResponses:attempts,
        ...(inStreamFailure?{inStreamFailure:true,...(streamErrorCode?{streamErrorCode}:{})}:{}),
        ...(modelRejectionCode&&m.stopReason==='error'?{gatewayErrorCode:modelRejectionCode}:{}),
        ...(!streamFailure&&info.status===undefined&&m.stopReason==='error'&&httpStatus(m.errorStatus)&&m.errorStatus>=400?{status:m.errorStatus}:{}),
        ...(requestedCompression!==undefined?{requestedCompression}:{}),
        ...(ttftMs!==undefined?{ttftMs}:{}),
        ...(split && hour>0?{cacheWrite1hTokens:hour}:{}),
        ...(split && five+hour>0?{cacheWriteTier:hour===writes?'long':five===writes?'short':'split'}:{}),
        ...(retries?{retries:{...retries,reasons:{...retries.reasons}}}:{}),
        ...(failedAttempts?{failedAttempts}:{}),
        ...(providerLatches?{providerLatches:{...providerLatches}}:{}),
        ...(requestedReasoning?{requestedReasoning:{...requestedReasoning}}:{}),
        ...(preparedReasoning?{preparedReasoning:{...preparedReasoning}}:{}),
        ...(observedSummary?{reasoningSummaryObserved:true}:{}),
        ...(requested!==undefined?{requestedTier:requested}:{}),servedTier:served??'unknown',
        startedAt:new Date(started).toISOString(),finishedAt:new Date(ended).toISOString(),elapsedMs:Math.max(0,ended-started),
        outcome:text(m.stopReason)??'error',
        tokens:originalTotal===null?(reasoningTokens===undefined?undefined:{reasoning:reasoningTokens}):{
          input:nonnegative(usage.input),output:nonnegative(usage.output),cacheRead:nonnegative(usage.cacheRead),cacheWrite:nonnegative(usage.cacheWrite),total:nonnegative(usage.totalTokens),
          ...(reasoningTokens!==undefined?{reasoning:reasoningTokens}:{}),
        },
        ...(inspect?{suppliedTokens}:{}),
        ...(tokenSources&&Object.keys(tokenSources).length?{tokenSources:{...tokenSources}}:{}),
        ompTotalUsd,estimatedUsd,
        ...(discardedCount>0?{discardedAttempts:{count:discardedCount,reasons:{...discardedReasons},tokens:discardedTokens,
          ...(discardedUsd!==undefined?{reportedUsd:discardedUsd}:{}),...(discardedUnpriced?{unpriced:discardedUnpriced}:{})}}:{}),
        cost:{source,...(source!=='unknown'?{usd:info.reportedUsd??estimatedUsd}:{})},
      };
    },
  };
}
