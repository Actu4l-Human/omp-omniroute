import type {ModelMetadata} from './catalog.ts';
import {suppliedTokenValue,type RequestRecord} from './telemetry.ts';

export interface ContextMeasurement {
  estimate?:number;
  reported?:number;
  expiresAt?:number;
  readUsd?:number;
  writeUsd?:number;
  /** The same writes without OMP's 1h premium. Neither estimate is a bill. */
  flatWriteUsd?:number;
  netSavedUsd?:number;
}

const count=(v:unknown):v is number=>typeof v==='number' && Number.isSafeInteger(v) && v>=0;
const promptBuckets=['input','cacheRead','cacheWrite'] as const;
const unverifiedPrompt:ContextMeasurement=Object.freeze({});
export function isReplayedRequest(row:Pick<RequestRecord,'cacheHit'|'cacheStatus'|'cacheSyntheticLatency'|'idempotentReplay'>):boolean {
  return !!(row.cacheHit || row.cacheStatus==='hit' || row.cacheSyntheticLatency || row.idempotentReplay);
}
export function activeRates({pricingStatus,creditMetered,cost}:Pick<ModelMetadata,'pricingStatus'|'creditMetered'|'cost'>,inputTokens:number){
  if(creditMetered || pricingStatus!=='estimated')return;
  const tier=cost.longContext;
  return tier && (inputTokens>tier.inputThreshold || tier.inputThresholdInclusive && inputTokens===tier.inputThreshold)?tier:cost;
}
export const tokenBuckets=['input','output','cacheRead','cacheWrite'] as const;
export type TokenBucket=typeof tokenBuckets[number];

/** Native usage normalizes non-cached input, reads and writes into disjoint
 * buckets. A gateway response-cache replay does not measure a new prompt. */
export function measureContext(row:RequestRecord,estimate:number|undefined,meta:ModelMetadata,
  ttl:{short?:number;long?:number}|undefined,retention:'none'|'short'|'long'|undefined):ContextMeasurement|undefined{
  if(isReplayedRequest(row) || row.promptCompacted || row.outcome==='error' || row.outcome==='aborted' ||
    (row.status??0)>=400 || row.compression && row.compression.beforeTokens!==row.compression.afterTokens)return;
  if(!promptBuckets.every(field=>row.tokenSources?.[field]===undefined || row.tokenSources[field]==='reported'))return;
  const {input,cacheRead=0,cacheWrite=0}=row.tokens??{};
  if(!count(input)||!count(cacheRead)||!count(cacheWrite))return;
  const reported=input+cacheRead+cacheWrite;
  if(!reported || !count(reported))return;
  // Keep the streak break without presenting a legacy counter or synthesized zero as measured.
  if(!promptBuckets.every(field=>row.tokenSources?.[field]==='reported' && suppliedTokenValue(row,field)!==undefined))return unverifiedPrompt;
  const result:ContextMeasurement={reported};
  if(count(estimate) && estimate>0 && !row.discardedAttempts && !row.retries?.count && !row.emergencyFallback)result.estimate=estimate;
  if(!cacheRead && !cacheWrite)return result;
  const hour=row.cacheWrite1hTokens??0;
  const tierName=row.cacheWriteTier??retention;
  const seconds=tierName==='long'?ttl?.long:tierName==='short'?ttl?.short:undefined;
  const end=Date.parse(row.finishedAt);
  if(seconds && Number.isFinite(end) && !row.accountFallbacks && !row.fallbackAttempts)result.expiresAt=end+1000*seconds;
  const rates=activeRates(meta,reported);
  if(!rates)return result;
  const {missingPriceFields}=meta;
  if(cacheRead && !missingPriceFields.includes('cacheRead'))result.readUsd=cacheRead*rates.cacheRead/1e6;
  if(cacheWrite && !missingPriceFields.includes('cacheWrite')){
    const flat=cacheWrite*rates.cacheWrite/1e6;
    if(hour){
      result.flatWriteUsd=flat;
      // Match OMP's catalog estimate; the gateway's 1h billing opt-in is not observable.
      if(!missingPriceFields.includes('input'))result.writeUsd=((cacheWrite-hour)*rates.cacheWrite+hour*2*rates.input)/1e6;
    }else result.writeUsd=flat;
  }
  if((!cacheRead||result.readUsd!==undefined) && (!cacheWrite||result.writeUsd!==undefined) && !missingPriceFields.includes('input')){
    result.netSavedUsd=((cacheRead+cacheWrite)*rates.input)/1e6-(result.readUsd??0)-(result.writeUsd??0);
  }
  return result;
}

export function cacheLifetime(observation:ContextMeasurement|undefined,now=Date.now()):string|undefined{
  if(!observation?.expiresAt)return;
  const seconds=Math.ceil((observation.expiresAt-now)/1000);
  return seconds<=0?'Estimated lifetime elapsed':`Estimated TTL · ${seconds>=60?`${Math.floor(seconds/60)}m `:''}${seconds%60}s`;
}

interface Point {scope:string;id:string;measurement?:ContextMeasurement;route?:string;routeProvider?:string}
/** Require three consecutive comparable undercounts on the current route.
 * Do not rewrite the host's token count, billing data or compaction limits. */
export function calibration(history:readonly Point[],id:string,scope:string|undefined){
  if(!scope)return;
  let latest:Point|undefined,affinityChanged=false;
  const ratios:number[]=[];
  for(let i=history.length-1;i>=0;i--){
    const point=history[i];
    if(point.scope!==scope || point.id!==id || !point.measurement)continue;
    latest??=point;
    const {estimate,reported}=point.measurement;
    if(!point.route || !latest.route || reported===undefined || latest.measurement?.reported===undefined)break;
    if(point.route!==latest.route || point.routeProvider && latest.routeProvider && point.routeProvider!==latest.routeProvider){
      affinityChanged=true;break;
    }
    if(!estimate || point.routeProvider!==latest.routeProvider)break;
    ratios.push(reported/estimate);
    if(ratios.length===3)break;
  }
  if(!latest)return;
  const factor=ratios.length===3 && ratios.every(ratio=>ratio>1.05)?ratios.sort((a,b)=>a-b)[1]:undefined;
  return {latest:latest.measurement!,affinityChanged,factor};
}
