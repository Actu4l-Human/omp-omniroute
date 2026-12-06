import { createHash } from 'node:crypto';
import type { ProviderResponseMetadata } from '@oh-my-pi/pi-ai';
import { readReportedCost } from './cost.ts';

/** `service_tier` values OMP sends and OpenAI-style responses carry. `standard` is Claude's `speed` value, not an OpenAI tier. */
const OPENAI_TIERS=['auto','default','flex','scale','priority','ultrafast'] as const;
/** Anthropic `speed` literals; OMP sends `fast` for a `priority` selection and the stream may echo either. */
const CLAUDE_SPEEDS=['fast','standard'] as const;
/** Responses API events whose `response` envelope reports the served tier and usage. */
const RESPONSE_TERMINAL=['response.completed','response.incomplete','response.failed','response.done'] as const;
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
  startedAt:string; finishedAt:string; elapsedMs:number; outcome:string;
  tokens?:{input?:number;output?:number;cacheRead?:number;cacheWrite?:number;total?:number};
  cost:{source:'reported'|'estimated'|'unknown';usd?:number};
  gatewayCostHeaderUsd?:number; ompTotalUsd?:number; cacheHit?:boolean;
  rateLimits?:Record<string,string>;
  discardedAttempts?:{count:number;reasons:Record<string,number>;tokens:number;reportedUsd?:number};
  /** Tier sent on the wire: an OpenAI `service_tier` or Claude `speed` literal. Absent until a request payload was observed. */
  requestedTier?:RequestedTier;
  /** Tier the response itself reported, never inferred from the request or the host message. This is what the response said, not confirmed service. `unknown` means no recognized tier was observed in this response. */
  servedTier?:ServedTier;
}
const obj=(v:unknown):Record<string,unknown> => v && typeof v==='object' && !Array.isArray(v)?v as Record<string,unknown>:{};
const nonnegative=(v:unknown):number|undefined=>typeof v==='number'&&Number.isFinite(v)&&v>=0?v:undefined;
const literal=<T extends string>(v:unknown,allow:readonly T[]):v is T=>typeof v==='string'&&(allow as readonly string[]).includes(v);
export function redactText(s:string,secrets:string[]=[]):string {
  for(const secret of secrets.filter(x=>x.length>0))s=s.split(secret).join('[redacted]');
  return s.replace(/Bearer\s+[^\s;,]+/gi,'Bearer [redacted]').replace(/\bsk-[A-Za-z0-9_-]{8,}/g,'[redacted]')
    .replace(/[\x00-\x1f\x7f-\x9f]/g,' ').slice(0,300);
}
export function buildRequestHeaders(controls:RequestControls,sessionId?:string,headers:Record<string,string>={}):Record<string,string> {
  const result={...headers};
  const set=(name:string,value:string)=>{for(const old of Object.keys(result))if(old.toLowerCase()===name.toLowerCase())delete result[old];result[name]=value;};
  if(sessionId) {
    const tag='omp-'+createHash('sha256').update('omp-omniroute/session/'+sessionId).digest('hex').slice(0,32);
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
export function createRequestObserver(modelId:string,pricingStatus:string|undefined,started=Date.now(),secrets:string[]=[]) {
  let reported:number|undefined;
  let info:Partial<RequestRecord>={};let attempts=0;
  // Not reset by response(): discarded attempts precede the delivered one.
  let discardedCount=0,discardedTokens=0,discardedUsd:number|undefined;const discardedReasons:Record<string,number>={};
  // Per request, not per response: a retry only reports the payload again when onPayload fires again.
  let requested:RequestedTier|undefined;
  // Like `reported`: reset by response() and consumed by discarded(), so an attempt's tier never leaks into the next.
  let served:Tier|undefined;
  const noteServed=<T extends Tier>(v:unknown,allow:readonly T[])=>{if(literal(v,allow))served=v;};
  const text=(v:unknown)=>typeof v==='string'&&v.length>0?redactText(v,secrets):undefined;
  return {
    response(response:ProviderResponseMetadata) {
      reported=undefined;served=undefined;info={};attempts++;
      const h=Object.fromEntries(Object.entries(response.headers).map(([k,v])=>[k.toLowerCase(),v]));
      info.status=response.status;
      info.requestId=text(h['x-omniroute-request-id'])??text(response.requestId);
      info.upstreamProvider=text(h['x-omniroute-provider']);
      info.servedModel=text(h['x-omniroute-model']);
      info.routingDecision=text(h['x-omniroute-decision']);
      info.gatewayVersion=text(h['x-omniroute-version']);
      const raw=h['x-omniroute-response-cost'];
      if(raw && /^\d+(?:\.\d+)?$/.test(raw))info.gatewayCostHeaderUsd=nonnegative(Number(raw));
      const hit=h['x-omniroute-cache-hit'];if(hit==='true'||hit==='false')info.cacheHit=hit==='true';
      else if(h['x-omniroute-cache']==='HIT'||h['x-omniroute-cache']==='MISS')info.cacheHit=h['x-omniroute-cache']==='HIT';
      // Per-key policy may forward upstream anthropic-ratelimit-* headers (OmniRoute 3.8.54).
      const rateLimits:Record<string,string>={};
      for(const [name,value] of Object.entries(h))if(name.startsWith('anthropic-ratelimit-') && typeof value==='string' && value.trim())rateLimits[name]=redactText(value,secrets);
      if(Object.keys(rateLimits).length)info.rateLimits=rateLimits;
    },
    /** Outgoing request body as sent. Reads only the allowlisted tier/speed literals; never retains prompt bytes. */
    payload(payload:unknown) {
      if(!payload||typeof payload!=='object'||Array.isArray(payload))return;
      const body=payload as Record<string,unknown>;
      // JSON serialization drops `undefined` properties, so only a defined value reached the wire.
      // Each field validates against its own protocol: `service_tier` is OpenAI's, `speed` is Claude's.
      const speed=body.service_tier===undefined;
      const sent=speed?body.speed:body.service_tier;
      if(sent===undefined)requested='not-requested';
      else if(literal(sent,speed?CLAUDE_SPEEDS:OPENAI_TIERS))requested=sent;
      else requested='other';
    },
    /** One SSE frame; `event` is the frame's `event:` name when the transport supplies one. */
    sse(data:string,event?:string|null) {
      // Read only routing identifiers, the served tier and usage cost. Never retain prompt/content bytes.
      try {
        const payload:unknown=JSON.parse(data);
        const frame=obj(payload);
        // OmniRoute opens slow streams with a synthetic chunk that names no real model or request.
        if(frame.id==='chatcmpl-keepalive')return;
        const type=typeof frame.type==='string'?frame.type:event??'';
        const terminal=(RESPONSE_TERMINAL as readonly string[]).includes(type);
        const response=obj(frame.response);
        const envelope=terminal?response.usage:type==='message_start'?obj(frame.message).usage:frame.usage;
        const cost=readReportedCost(payload)??nonnegative(obj(envelope).cost);if(cost!==undefined)reported=cost;
        // Chat chunks name the model at the top level; Responses and Messages name it inside their envelope.
        const envelopeModel=type==='message_start'?obj(frame.message).model:response.model;
        info.responseModel??=text(frame.model)??text(envelopeModel);info.upstreamProvider??=text(frame.provider);info.requestId??=text(frame.id);
        // Latest recognized wire tier wins; never infer it from the request.
        if(terminal)noteServed(response.service_tier,OPENAI_TIERS);
        else if(type==='message_start'||type==='message_delta')noteServed(obj(envelope).speed,CLAUDE_SPEEDS);
        else noteServed(frame.service_tier,OPENAI_TIERS);
      }catch{}
    },
    /** Host-discarded attempt (empty completion / provider error). Keeps only a count, a bounded reason, tokens and reported cost. */
    discarded(message:unknown,reason:unknown):void {
      discardedCount++;
      const bucket=reason==='empty-completion'||reason==='provider-error'?reason:'other';
      discardedReasons[bucket]=(discardedReasons[bucket]??0)+1;
      discardedTokens+=nonnegative(obj(obj(message).usage).totalTokens)??0;
      if(reported!==undefined){discardedUsd=(discardedUsd??0)+reported;reported=undefined;}
      served=undefined;
    },
    get reportedCost(){return reported;},
    finish(message:unknown,ended=Date.now()):RequestRecord {
      const m=obj(message);const usage=obj(m.usage);const cost=obj(usage.cost);const estimate=nonnegative(cost.total);
      const source=reported!==undefined?'reported':pricingStatus==='estimated'&&estimate!==undefined?'estimated':'unknown';
      return {...info,requestedModel:redactText(modelId,secrets),observedResponses:attempts,
        ...(requested!==undefined?{requestedTier:requested}:{}),servedTier:served??'unknown',
        startedAt:new Date(started).toISOString(),finishedAt:new Date(ended).toISOString(),elapsedMs:Math.max(0,ended-started),
        outcome:text(m.stopReason)??'error',
        tokens:{input:nonnegative(usage.input),output:nonnegative(usage.output),cacheRead:nonnegative(usage.cacheRead),cacheWrite:nonnegative(usage.cacheWrite),total:nonnegative(usage.totalTokens)},
        ompTotalUsd:estimate,
        ...(discardedCount>0?{discardedAttempts:{count:discardedCount,reasons:{...discardedReasons},tokens:discardedTokens,...(discardedUsd!==undefined?{reportedUsd:discardedUsd}:{})}}:{}),
        cost:{source,...(source==='reported'?{usd:reported}:source==='estimated'?{usd:estimate}:{})},
      };
    },
  };
}
