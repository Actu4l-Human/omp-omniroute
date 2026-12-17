import { createHash } from 'node:crypto';
import type { DiscardedAttemptReason, ProviderResponseMetadata } from '@oh-my-pi/pi-ai';
import { nonnegative, readUsageCost, type UsageCost } from './cost.ts';
import { redactCredentials } from './redaction.ts';

/** `service_tier` values OMP sends and OpenAI-style responses carry. `standard` is Claude's `speed` value, not an OpenAI tier. */
const OPENAI_TIERS=['auto','default','flex','scale','priority','ultrafast'] as const;
/** Anthropic `speed` literals; OMP sends `fast` for a `priority` selection and the stream may echo either. */
const CLAUDE_SPEEDS=['fast','standard'] as const;
// OMP's sticky provider-session serialization changes on our native transports.
const PROVIDER_LATCHES=['strict-tools','cache-control','cache-control-options','image-cap','thinking-prefix-drop',
  'encrypted-reasoning','native-history','thinking-replay','unsigned-thinking-replay','fast-mode','additional-tools'] as const;
const REASONING_MODES=['adaptive','enabled','disabled','pro','off','none'] as const;
const REASONING_EFFORTS=['off','none','minimal','low','medium','high','xhigh','max'] as const;
const MAX_REASONING_BODY_CHARS=32*1024;
type ProviderLatchName=typeof PROVIDER_LATCHES[number];
type RequestedReasoning={mode?:typeof REASONING_MODES[number];effort?:typeof REASONING_EFFORTS[number];};
/** Responses API events whose `response` envelope reports the served tier and usage. */
const RESPONSE_TERMINAL=['response.completed','response.incomplete','response.failed','response.done'] as const;
const RATE_LIMIT=/^anthropic-ratelimit-(?:requests|(?:input-|output-)?tokens)-(?:limit|remaining|reset)$/;
const UNIFIED_LIMIT=/^anthropic-ratelimit-unified-(?:(?:(?:grace-)?(?:5h|7d)|overage|slow(?:-budget)?)-)?(?:status|reset|utilization|in-use|offer|retry-after|max-wait)$/;
/** Protocol literals kept distinct: a Claude speed is never reported as an OpenAI tier. */
export type Tier=typeof OPENAI_TIERS[number]|typeof CLAUDE_SPEEDS[number];
/** `not-requested`: the payload omitted the field. `other`: a value outside the field's allowlist was sent and is not retained. */
export type RequestedTier=Tier|'not-requested'|'other';
/** `unknown`: no protocol-defined field reported a recognizable tier. */
export type ServedTier=Tier|'unknown';
export interface RequestControls { stickySessions:boolean; bypassCache:boolean; bypassMemory:boolean; noLog:boolean; }
export interface RequestRecord {
  requestedModel:string; servedModel?:string; responseModel?:string; upstreamProvider?:string; requestId?:string;
  routingDecision?:string; gatewayVersion?:string; status?:number; observedResponses:number;
  /** Additional gateway routing attempts reported for the final response. Omission is not proof of zero. */
  fallbackAttempts?:number;
  startedAt:string; finishedAt:string; elapsedMs:number; ttftMs?:number; outcome:string;
  /** Provider waits, including unbilled HTTP retries. Delay is scheduled, not measured. */
  retries?:{count:number;reasons:Record<string,number>;delayMs:number};
  /** Observed failed or interrupted attempts; excludes successful empty completions and does not count retry notices as attempts. */
  failedAttempts?:number;
  /** Allowlisted sticky OMP serialization changes, including flips during a replay. */
  providerLatches?:Partial<Record<ProviderLatchName,number>>;
  tokens?:{input?:number;output?:number;reasoning?:number;cacheRead?:number;cacheWrite?:number;total?:number};
  cost:{source:'reported'|'estimated'|'unknown';usd?:number};
  /** Catalog estimate before any accounting override, explicit incremental bill, and final OMP total. */
  estimatedUsd?:number; reportedUsd?:number; reportedCostSource?:UsageCost['source']|'cache-hit'; ompTotalUsd?:number;
  gatewayCostHeaderUsd?:number; cacheHit?:boolean; costSavedUsd?:number; providerCredits?:number;
  rateLimits?:Record<string,string>;
  /** Unpriced attempts lack reported USD; unpriced is explicit when mixed with reported amounts. */
  discardedAttempts?:{count:number;reasons:Record<string,number>;tokens:number;reportedUsd?:number;unpriced?:number};
  /** Tier sent on the wire: an OpenAI `service_tier` or Claude `speed` literal. Absent until a request payload was observed. */
  requestedTier?:RequestedTier;
  /** Known options on the last readable, bounded outgoing payload, not reasoning applied by the server. */
  requestedReasoning?:RequestedReasoning;
  /** Known settings from OMP's prepared payload when that dispatch's wire body was unavailable. */
  preparedReasoning?:RequestedReasoning;
  /** Tier the response itself reported, never inferred from the request or the host message. This is what the response said, not confirmed service. `unknown` means no recognized tier was observed in this response. */
  servedTier?:ServedTier;
}
const obj=(v:unknown):Record<string,unknown> => v && typeof v==='object' && !Array.isArray(v)?v as Record<string,unknown>:{};
function headerUsd(value:unknown):number|undefined {
  if(typeof value!=='string'||!/^\d+(?:\.\d+)?$/.test(value))return undefined;
  const usd=Number(value);
  // A positive decimal that underflowed is not an explicit zero-cost cache hit.
  return usd===0&&/[1-9]/.test(value)?undefined:nonnegative(usd);
}
const literal=<T extends string>(v:unknown,allow:readonly T[]):v is T=>typeof v==='string'&&(allow as readonly string[]).includes(v);
function readRequestedReasoning(payload:unknown):RequestedReasoning|undefined {
  const body=obj(payload);
  const reasoning=obj(body.reasoning),thinking=obj(body.thinking),template=obj(body.chat_template_kwargs);
  const enabled=reasoning.enabled??body.enable_thinking??template.enable_thinking??template.thinking;
  const mode=reasoning.mode??thinking.type??(typeof enabled==='boolean'?(enabled?'enabled':'disabled'):undefined);
  const effort=body.reasoning_effort??reasoning.effort??thinking.effort??obj(body.output_config).effort??template.reasoning_effort;
  const recognizedMode=literal(mode,REASONING_MODES),recognizedEffort=literal(effort,REASONING_EFFORTS);
  if(recognizedMode||recognizedEffort)return {...(recognizedMode?{mode}:{}),...(recognizedEffort?{effort}:{})};
}
function readWireReasoning(body:string):RequestedReasoning|null|undefined {
  // OMP can mutate Responses efforts after onPayload or reuse a payload on
  // retry. Don't reparse large prompts or claim that an earlier effort was sent.
  if(body.length>MAX_REASONING_BODY_CHARS)return;
  try{return readRequestedReasoning(JSON.parse(body))??null;}catch{/* No readable JSON observation. */}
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
export function redactText(s:string,secrets:string[]=[]):string {
  return redactCredentials(s,secrets).replace(/Bearer\s+[^\s;,]+/gi,'Bearer [redacted]').replace(/\bsk-[A-Za-z0-9_-]{8,}/g,'[redacted]')
    .replace(/[\x00-\x1f\x7f-\x9f]/g,' ').slice(0,300);
}
export function sessionTag(sessionId:string):string {
  return 'omp-'+createHash('sha256').update('omp-omniroute/session/'+sessionId).digest('hex').slice(0,32);
}
export function buildRequestHeaders(controls:RequestControls,sessionId?:string,headers:Record<string,string>={}):Record<string,string> {
  const result={...headers};
  const set=(name:string,value:string)=>{for(const old of Object.keys(result))if(old.toLowerCase()===name.toLowerCase())delete result[old];result[name]=value;};
  if(sessionId) {
    const tag=sessionTag(sessionId);
    // OmniRoute 3.8.54 attributes requests to agent sessions via x-omniroute-session-id
    // (read before client-native session headers). Sticky routing additionally pins X-Session-Id.
    set('X-OmniRoute-Session-Id',tag);
    if(controls.stickySessions)set('X-Session-Id',tag);
  }
  if(controls.bypassCache)set('X-OmniRoute-No-Cache','true');
  if(controls.bypassMemory)set('x-omniroute-no-memory','true');
  if(controls.noLog)set('x-omniroute-no-log','true');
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
export function createRequestObserver(modelId:string,pricingStatus:string|undefined,started=Date.now(),secrets:string[]=[],inspect=true) {
  let info:Partial<RequestRecord>={};let attempts=0,reasoningTokens:number|undefined;
  type ObserveUsage=(usage:Record<string,unknown>,event:string)=>void;
  const noteUsage=(usage:unknown,event:string,observe?:ObserveUsage)=>{
    if(!usage||typeof usage!=='object'||Array.isArray(usage))return;
    const fields=usage as Record<string,unknown>;
    observe?.(fields,event);
    if(inspect){
      const details=obj(fields.output_tokens_details);
      const count=nonnegative(obj(fields.completion_tokens_details).reasoning_tokens)??
        nonnegative(details.reasoning_tokens)??nonnegative(details.thinking_tokens);
      if(count!==undefined&&Number.isSafeInteger(count))reasoningTokens=count;
    }
    // Replayed credits and USD describe the original request, not the zero-cost hit.
    if(info.reportedCostSource==='cache-hit')return;
    if(inspect){
      const credits=nonnegative(fields.provider_credits);
      if(credits!==undefined)info.providerCredits=credits;
    }
    const amount=readUsageCost(usage);
    if(!amount||(info.reportedCostSource==='usage.cost_in_usd_ticks'&&amount.source==='usage.cost'))return;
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
  let retries:RequestRecord['retries'];
  let emptyRetry=false;
  const resetAttempt=()=>{info={};served=reasoningTokens=undefined;emptyRetry=false;};
  const retireFailure=()=>{
    if(failed)priorFailures++;
    dispatched=failed=false;
  };
  const noteServed=<T extends Tier>(v:unknown,allow:readonly T[])=>{if(literal(v,allow))served=v;};
  const text=(v:unknown)=>typeof v==='string'&&v.length>0?redactText(v,secrets):undefined;
  return {
    response(response:ProviderResponseMetadata) {
      resetAttempt();attempts++;
      const h=Object.fromEntries(Object.entries(obj(response.headers)).map(([k,v])=>[k.toLowerCase(),v]));
      info.gatewayCostHeaderUsd=headerUsd(h['x-omniroute-response-cost']);
      const hit=h['x-omniroute-cache-hit'];if(hit==='true'||hit==='false')info.cacheHit=hit==='true';
      else if(h['x-omniroute-cache']==='HIT'||h['x-omniroute-cache']==='MISS')info.cacheHit=h['x-omniroute-cache']==='HIT';
      // An ordinary zero response-cost header can mean unpriced, not free.
      if(info.cacheHit&&info.gatewayCostHeaderUsd===0){
        info.reportedUsd=0;
        info.reportedCostSource='cache-hit';
      }
      if(!inspect)return;
      if(httpStatus(response.status)){
        dispatched=true;
        info.status=response.status;
        if(response.status>=400)failed=true;
      }
      info.requestId=text(h['x-omniroute-request-id'])??text(response.requestId);
      info.upstreamProvider=text(h['x-omniroute-provider']);
      info.servedModel=text(h['x-omniroute-model']);
      info.routingDecision=text(h['x-omniroute-decision']);
      const fallback=h['x-omniroute-fallback-attempts'];
      if(typeof fallback==='string'&&/^[1-9]\d{0,15}$/.test(fallback)&&Number.isSafeInteger(Number(fallback)))info.fallbackAttempts=Number(fallback);
      info.gatewayVersion=text(h['x-omniroute-version']);
      info.costSavedUsd=headerUsd(h['x-omniroute-cost-saved']);
      // Per-key policy may forward upstream anthropic-ratelimit-* headers (OmniRoute 3.8.54).
      const rateLimits:Record<string,string>={};
      for(const [name,value] of Object.entries(h))if((RATE_LIMIT.test(name)||UNIFIED_LIMIT.test(name)) && typeof value==='string' && value.trim())rateLimits[name]=redactText(value,secrets);
      if(Object.keys(rateLimits).length)info.rateLimits=rateLimits;
    },
    prepare,
    /** Actual dispatch, with either a fresh payload or the last staged selection. */
    payload(payload?:unknown,serializedBody?:string) {
      resetAttempt();
      if(!inspect)return;
      retireFailure();
      dispatched=true;
      if(payload!==undefined)prepare(payload);
      requested=prepared;
      requestedReasoning=serializedBody!==undefined?readWireReasoning(serializedBody)
        :payload!==undefined?stagedReasoning??null:undefined;
      preparedReasoning=requestedReasoning===undefined?stagedReasoning:undefined;
      stagedReasoning=undefined;
    },
    /** Non-2xx responses can bypass OMP's response hook. Don't count them as hook observations. */
    failedResponse(status:number) {
      if(!inspect||!httpStatus(status))return;
      info.status=status;
      if(status>=300)failed=true;
    },
    failedTransport() {
      if(inspect)failed=true;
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
      // Read only routing identifiers, the served tier and usage cost. Never retain prompt/content bytes.
      try {
        const payload:unknown=JSON.parse(data);
        const frame=obj(payload);
        // OmniRoute opens slow streams with a synthetic chunk that names no real model or request.
        if(frame.id==='chatcmpl-keepalive')return;
        const type=typeof frame.type==='string'?frame.type:event??'';
        const terminal=(RESPONSE_TERMINAL as readonly string[]).includes(type);
        const response=obj(frame.response);
        if(type==='response.in_progress'&&typeof response.id==='string'&&/^resp_keepalive_omniroute(?:_|$)/.test(response.id))return;
        const envelope=terminal?response.usage:type==='message_start'?obj(frame.message).usage:frame.usage;
        if(envelope!==frame.usage)noteUsage(envelope,type,observe);
        noteUsage(frame.usage,frame.error?'error':type,observe);
        if(!inspect)return;
        if(type==='response.failed'||type==='error'||frame.error)failed=true;
        // Chat chunks name the model at the top level; Responses and Messages name it inside their envelope.
        const envelopeModel=type==='message_start'?obj(frame.message).model:response.model;
        info.responseModel??=text(frame.model)??text(envelopeModel);info.upstreamProvider??=text(frame.provider);info.requestId??=text(frame.id);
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
      if(!inspect){resetAttempt();return;}
      discardedCount++;
      const bucket=reason==='empty-completion'||reason==='provider-error'?reason:'other';
      discardedReasons[bucket]=(discardedReasons[bucket]??0)+1;
      discardedTokens+=nonnegative(obj(obj(message).usage).totalTokens)??0;
      if(info.reportedUsd===undefined)discardedUnpriced++;
      else discardedUsd=(discardedUsd??0)+info.reportedUsd;
      if(reason==='provider-error')failed=true;
      retireFailure();
      resetAttempt();
    },
    get reportedCost(){return info.reportedUsd;},
    get discardReason():DiscardedAttemptReason{return emptyRetry?'empty-completion':'provider-error';},
    finish(message:unknown,ended=Date.now(),originalTotal?:number|null,observedUsage?:unknown):RequestRecord {
      const m=obj(message);const usage=obj(observedUsage??m.usage);
      const ompTotalUsd=nonnegative(obj(obj(m.usage).cost).total);
      // null means an interrupted attempt supplied no counters, not an explicit zero.
      const estimatedUsd=pricingStatus==='estimated'?nonnegative(originalTotal===undefined?ompTotalUsd:originalTotal):undefined;
      const source=info.reportedUsd!==undefined?'reported':estimatedUsd!==undefined?'estimated':'unknown';
      const ttftMs=info.ttftMs??nonnegative(m.ttft);
      const interrupted=dispatched&&!emptyRetry&&(m.stopReason==='error'||m.stopReason==='aborted');
      const failedAttempts=priorFailures+(failed||interrupted?1:0);
      return {...info,requestedModel:redactText(modelId,secrets),observedResponses:attempts,
        ...(info.status===undefined&&m.stopReason==='error'&&httpStatus(m.errorStatus)&&m.errorStatus>=400?{status:m.errorStatus}:{}),
        ...(ttftMs!==undefined?{ttftMs}:{}),
        ...(retries?{retries:{...retries,reasons:{...retries.reasons}}}:{}),
        ...(failedAttempts?{failedAttempts}:{}),
        ...(providerLatches?{providerLatches:{...providerLatches}}:{}),
        ...(requestedReasoning?{requestedReasoning:{...requestedReasoning}}:{}),
        ...(preparedReasoning?{preparedReasoning:{...preparedReasoning}}:{}),
        ...(requested!==undefined?{requestedTier:requested}:{}),servedTier:served??'unknown',
        startedAt:new Date(started).toISOString(),finishedAt:new Date(ended).toISOString(),elapsedMs:Math.max(0,ended-started),
        outcome:text(m.stopReason)??'error',
        tokens:originalTotal===null?(reasoningTokens===undefined?undefined:{reasoning:reasoningTokens}):{
          input:nonnegative(usage.input),output:nonnegative(usage.output),cacheRead:nonnegative(usage.cacheRead),cacheWrite:nonnegative(usage.cacheWrite),total:nonnegative(usage.totalTokens),
          ...(reasoningTokens!==undefined?{reasoning:reasoningTokens}:{}),
        },
        ompTotalUsd,estimatedUsd,
        ...(discardedCount>0?{discardedAttempts:{count:discardedCount,reasons:{...discardedReasons},tokens:discardedTokens,
          ...(discardedUsd!==undefined?{reportedUsd:discardedUsd,...(discardedUnpriced?{unpriced:discardedUnpriced}:{})}:{})}}:{}),
        cost:{source,...(source!=='unknown'?{usd:info.reportedUsd??estimatedUsd}:{})},
      };
    },
  };
}
