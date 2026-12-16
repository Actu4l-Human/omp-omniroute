import type {Config} from './catalog.ts';
import {getGatewayJson,GatewayError,asRecord} from './gateway.ts';
import {reportLabel} from './sessions.ts';
import {nonnegative as num} from './cost.ts';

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
function totals(r:Record<string,unknown>):SpendTotals {
  const result:SpendTotals={};
  for(const field of ['requests','promptTokens','completionTokens','totalTokens','costUsd','listPriceUsd'] as const){
    if(r[field]==null)continue;
    const value=num(r[field]);
    if(value===undefined||(!field.endsWith('Usd')&&!Number.isSafeInteger(value)))throw new Error('OmniRoute self-service usage response has an invalid shape');
    result[field]=value;
  }
  return result;
}

export function mapSpend(payload:unknown,range:SpendRange,secrets:readonly (string|undefined)[]=[]):SpendReport {
  const str=(value:unknown,max?:number)=>reportLabel(value,max,secrets);
  const root=asRecord(payload);
  if(root?.allowed===false||root?.error)throw new Error('OmniRoute self-service usage request was refused or failed; check the key and self:usage scope');
  const summary=asRecord(root?.summary);
  const summaryTotals=summary&&totals(summary);
  if(!root || !summary || !summaryTotals || !Object.keys(summaryTotals).length
    || (root.coverage!==undefined&&!asRecord(root.coverage)) || (root.byProvider!==undefined&&!Array.isArray(root.byProvider))
    || (root.byModel!==undefined&&!Array.isArray(root.byModel)))throw new Error('OmniRoute self-service usage response has an invalid shape');
  const coverage=asRecord(root.coverage);
  const byProvider:SpendReport['byProvider']=[];
  for(const candidate of Array.isArray(root.byProvider)?root.byProvider:[]) {
    const r=asRecord(candidate);const provider=str(r?.provider);if(!r || !provider)continue;
    if(byProvider.length>=MAX_PROVIDERS)break;
    byProvider.push({provider,...totals(r),successRatePct:num(r.successRatePct),avgLatencyMs:num(r.avgLatencyMs)});
  }
  const models:SpendReport['byModel']=[];
  const rows=Array.isArray(root.byModel)?root.byModel:[];
  for(const candidate of rows) {
    if(models.length>=MAX_MODELS)break;
    const r=asRecord(candidate);const model=str(r?.model);if(!r || !model)continue;
    models.push({model,provider:str(r.provider),...totals(r),successRatePct:num(r.successRatePct),avgLatencyMs:num(r.avgLatencyMs),lastUsed:str(r.lastUsed,40)});
  }
  const notes=['costUsd is the billed cost (flat-rate subscriptions count $0); listPriceUsd prices the same usage at list price. Totals can be partial for requests without a price.'];
  if(coverage?.truncatedByRetention===true)notes.push('The requested range exceeds the gateway usage-history retention; totals cover retained history only.');
  if(root.range!==undefined && root.range!==range)notes.push('The gateway range does not match the requested range. Totals may cover a different period.');
  return {
    range,generatedAt:str(root.generatedAt,40),
    ...(coverage?{coverage:{from:str(coverage.from,40),to:str(coverage.to,40),retentionDays:num(coverage.retentionDays),...(typeof coverage.truncatedByRetention==='boolean'?{truncatedByRetention:coverage.truncatedByRetention}:{})}}:{}),
    summary:{...summaryTotals,successRatePct:num(summary.successRatePct),uniqueModels:num(summary.uniqueModels),avgLatencyMs:num(summary.avgLatencyMs),firstRequest:str(summary.firstRequest,40),lastRequest:str(summary.lastRequest,40)},
    byProvider,byModel:models,byModelTruncated:root.byModelTruncated===true || models.length<rows.length,notes,
  };
}
export async function fetchSpend(config:Config,key:string|undefined,range:SpendRange='30d',fetchImpl:typeof fetch=fetch,signal?:AbortSignal,envKey?:string):Promise<SpendReport> {
  if(!SPEND_RANGES.includes(range))throw new Error('Invalid spend range');
  try {return mapSpend((await getGatewayJson(config,'meUsage',key,fetchImpl,signal,'','?range='+range)).payload,range,[key,envKey]);}
  catch(error){
    if(error instanceof GatewayError && error.status===403)throw new Error('OmniRoute self-service usage requires the self:usage key scope (HTTP 403); ask your gateway administrator to enable it if desired');
    if(error instanceof GatewayError && error.status===401)throw new Error('OmniRoute self-service usage authentication failed (HTTP 401); check your API key');
    if(error instanceof GatewayError && error.status===404)throw new Error('OmniRoute self-service usage endpoint not found; it needs an OmniRoute release/v3.8.55-line build with the QUOTA_SELF_PANEL feature flag enabled');
    throw error;
  }
}
