import type {Config} from './catalog.ts';
import {getGatewayJson,GatewayError,asRecord,safeLabel} from './gateway.ts';

/** OmniRoute release/v3.8.55-line GET /v1/me/usage (key-scoped, requires the self:usage scope and the QUOTA_SELF_PANEL flag). */
export type SpendRange='1d'|'7d'|'30d'|'90d';
export const SPEND_RANGES:readonly SpendRange[]=['1d','7d','30d','90d'];
export interface SpendTotals {requests?:number;promptTokens?:number;completionTokens?:number;totalTokens?:number;costUsd?:number;listPriceUsd?:number;}
export interface SpendReport {
  range:SpendRange; generatedAt?:string;
  coverage?:{from?:string;to?:string;retentionDays?:number;truncatedByRetention?:boolean};
  summary:SpendTotals&{successRatePct?:number;uniqueModels?:number;avgLatencyMs?:number;firstRequest?:string;lastRequest?:string};
  byProvider:(SpendTotals&{provider:string;successRatePct?:number;avgLatencyMs?:number})[];
  byModel:(SpendTotals&{model:string;provider?:string;successRatePct?:number;avgLatencyMs?:number;lastUsed?:string})[];
  byModelTruncated:boolean;
  notes:string[];
}
const MAX_PROVIDERS=20,MAX_MODELS=10;
const num=(v:unknown):number|undefined=>typeof v==='number'&&Number.isFinite(v)&&v>=0?v:undefined;
const str=(v:unknown,max=120):string|undefined=>typeof v==='string'&&v.trim()?safeLabel(v,'').slice(0,max)||undefined:undefined;
const totals=(r:Record<string,unknown>):SpendTotals=>({
  requests:num(r.requests),promptTokens:num(r.promptTokens),completionTokens:num(r.completionTokens),totalTokens:num(r.totalTokens),
  costUsd:num(r.costUsd),listPriceUsd:num(r.listPriceUsd),
});

export function mapSpend(payload:unknown,range:SpendRange):SpendReport {
  const root=asRecord(payload);const summary=asRecord(root?.summary);
  if(!root || !summary) throw new Error('OmniRoute self-service usage response has an invalid shape');
  const coverage=asRecord(root.coverage);
  const byProvider:SpendReport['byProvider']=[];
  for(const candidate of Array.isArray(root.byProvider)?root.byProvider:[]) {
    const r=asRecord(candidate);const provider=str(r?.provider);if(!r || !provider)continue;
    if(byProvider.length>=MAX_PROVIDERS)break;
    byProvider.push({provider,...totals(r),successRatePct:num(r.successRatePct),avgLatencyMs:num(r.avgLatencyMs)});
  }
  const models:SpendReport['byModel']=[];let validModels=0;
  for(const candidate of Array.isArray(root.byModel)?root.byModel:[]) {
    const r=asRecord(candidate);const model=str(r?.model);if(!r || !model)continue;
    validModels++;
    if(models.length>=MAX_MODELS)continue;
    models.push({model,provider:str(r.provider),...totals(r),successRatePct:num(r.successRatePct),avgLatencyMs:num(r.avgLatencyMs),lastUsed:str(r.lastUsed,40)});
  }
  const notes=['costUsd is the billed cost (flat-rate subscriptions count $0); listPriceUsd prices the same usage at list price. Totals can be partial for requests without a price.'];
  if(coverage?.truncatedByRetention===true)notes.push('The requested range exceeds the gateway usage-history retention; totals cover retained history only.');
  return {
    range,generatedAt:str(root.generatedAt,40),
    ...(coverage?{coverage:{from:str(coverage.from,40),to:str(coverage.to,40),retentionDays:num(coverage.retentionDays),...(typeof coverage.truncatedByRetention==='boolean'?{truncatedByRetention:coverage.truncatedByRetention}:{})}}:{}),
    summary:{...totals(summary),successRatePct:num(summary.successRatePct),uniqueModels:num(summary.uniqueModels),avgLatencyMs:num(summary.avgLatencyMs),firstRequest:str(summary.firstRequest,40),lastRequest:str(summary.lastRequest,40)},
    byProvider,byModel:models,byModelTruncated:root.byModelTruncated===true || validModels>MAX_MODELS,notes,
  };
}
export async function fetchSpend(config:Config,key:string|undefined,range:SpendRange='30d',fetchImpl:typeof fetch=fetch,signal?:AbortSignal):Promise<SpendReport> {
  if(!SPEND_RANGES.includes(range))throw new Error('Invalid spend range');
  try {return mapSpend((await getGatewayJson(config,'meUsage',key,fetchImpl,signal,'','?range='+range)).payload,range);}
  catch(error){
    if(error instanceof GatewayError && error.status===403)throw new Error('OmniRoute self-service usage requires the self:usage key scope (HTTP 403); ask your gateway administrator to enable it if desired');
    if(error instanceof GatewayError && error.status===401)throw new Error('OmniRoute self-service usage authentication failed (HTTP 401); check your API key');
    if(error instanceof GatewayError && error.status===404)throw new Error('OmniRoute self-service usage endpoint not found; it needs an OmniRoute release/v3.8.55-line build with the QUOTA_SELF_PANEL feature flag enabled');
    throw error;
  }
}
