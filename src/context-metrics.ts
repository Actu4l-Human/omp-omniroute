import type {ModelMetadata} from './catalog.ts';
import type {RequestRecord} from './telemetry.ts';

export interface ContextMeasurement {
  estimate?:number;
  reported:number;
  expiresAt?:number;
  readUsd?:number;
  writeUsd?:number;
  netSavedUsd?:number;
}

const count=(v:unknown):v is number=>typeof v==='number' && Number.isSafeInteger(v) && v>=0;
/** Native usage normalizes non-cached input, reads and writes into disjoint
 * buckets. A gateway response-cache replay does not measure a new prompt. */
export function measureContext(row:RequestRecord,estimate:number|undefined,meta:ModelMetadata,
  ttl:{short?:number;long?:number}|undefined,retention:'none'|'short'|'long'|undefined):ContextMeasurement|undefined{
  if(row.cacheHit || row.cacheStatus==='hit' || row.cacheSyntheticLatency || row.outcome==='error' || row.outcome==='aborted' ||
    (row.status??0)>=400 || row.compression && row.compression.beforeTokens!==row.compression.afterTokens)return;
  const {input,cacheRead=0,cacheWrite=0}=row.tokens??{};
  if(!count(input)||!count(cacheRead)||!count(cacheWrite))return;
  const reported=input+cacheRead+cacheWrite;
  if(!reported || !count(reported))return;
  const result:ContextMeasurement={reported};
  if(count(estimate) && estimate>0 && !row.discardedAttempts && !row.retries?.count && !row.emergencyFallback)result.estimate=estimate;
  if(!cacheRead && !cacheWrite)return result;
  const tierName=row.cacheWriteTier??retention;
  const seconds=tierName==='long'?ttl?.long:tierName==='short'?ttl?.short:undefined;
  const end=Date.parse(row.finishedAt);
  if(seconds && Number.isFinite(end) && !row.accountFallbacks && !row.fallbackAttempts)result.expiresAt=end+1000*seconds;
  if(meta.pricingStatus!=='estimated'||meta.creditMetered)return result;
  const {cost,missingPriceFields}=meta,tier=cost.longContext;
  const rates=tier && (reported>tier.inputThreshold||tier.inputThresholdInclusive&&reported===tier.inputThreshold)?tier:cost;
  if(cacheRead && !missingPriceFields.includes('cacheRead'))result.readUsd=cacheRead*rates.cacheRead/1e6;
  if(cacheWrite && !missingPriceFields.includes('cacheWrite'))result.writeUsd=cacheWrite*rates.cacheWrite/1e6;
  if((!cacheRead||result.readUsd!==undefined) && (!cacheWrite||result.writeUsd!==undefined) && !missingPriceFields.includes('input')){
    result.netSavedUsd=((rates.input-rates.cacheRead)*cacheRead+(rates.input-rates.cacheWrite)*cacheWrite)/1e6;
  }
  return result;
}

export function cacheLifetime(observation:ContextMeasurement|undefined,now=Date.now()):string|undefined{
  if(!observation?.expiresAt)return;
  const seconds=Math.ceil((observation.expiresAt-now)/1000);
  return seconds<=0?'Estimated lifetime elapsed':`Estimated TTL · ${seconds>=60?`${Math.floor(seconds/60)}m `:''}${seconds%60}s`;
}

interface Point {scope:string;id:string;measurement?:ContextMeasurement;route?:string}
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
    if(point.route!==latest.route){affinityChanged=true;break;}
    const {estimate,reported}=point.measurement;
    if(estimate)ratios.push(reported/estimate);
    if(ratios.length===3)break;
  }
  if(!latest)return;
  const factor=ratios.length===3 && ratios.every(ratio=>ratio>1.05)?ratios.sort((a,b)=>a-b)[1]:undefined;
  return {latest:latest.measurement!,affinityChanged,factor};
}
