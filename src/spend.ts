import type {Config} from './catalog.ts';
import {getGatewayJson,GatewayError,asRecord} from './gateway.ts';
import {reportLabel} from './sessions.ts';
import {recordSpend} from './usage-evidence.ts';
import {nonnegative as num} from './cost.ts';
import {containsCredential} from './redaction.ts';

/** OmniRoute release/v3.8.55-line GET /v1/me/usage (key-scoped, requires the self:usage scope and the QUOTA_SELF_PANEL flag). */
export type SpendRange='1d'|'7d'|'30d'|'90d';
export const SPEND_RANGES:readonly SpendRange[]=['1d','7d','30d','90d'];
export interface SpendTotals {requests?:number;promptTokens?:number;completionTokens?:number;totalTokens?:number;costUsd?:number;listPriceUsd?:number;}
export interface SpendReport {
  range:SpendRange; generatedAt?:string;
  coverage?:{from?:string;to?:string;retentionDays?:number;truncatedByRetention?:boolean};
  summary:SpendTotals&{successfulRequests?:number;successRatePct?:number;uniqueModels?:number;avgLatencyMs?:number;firstRequest?:string;lastRequest?:string};
  byProvider:(SpendTotals&{provider:string;successRatePct?:number;avgLatencyMs?:number})[];
  byModel:(SpendTotals&{model:string;provider?:string;successRatePct?:number;avgLatencyMs?:number;lastUsed?:string})[];
  daily?:({date:string}&SpendTotals)[];
  dailyByModel?:({date:string;model:string}&SpendTotals)[];
  // Breakdown omissions are independent of the summary and gateway retention.
  byProviderTruncated?:true;
  byModelTruncated:boolean;
  dailyTruncated?:true;
  dailyByModelTruncated?:true;
  modelShares?:{metric:'costUsd'|'totalTokens';shares:{modelId:string;usedPercentage:number}[]}[];
  notes:string[];
}
const MAX_PROVIDERS=20,MAX_MODELS=50,MAX_DAYS=91; // A rolling 90d interval can touch 91 UTC dates.
const invalidShape=()=>new Error('omniroute self-service usage response has an invalid shape');
const percent=(value:unknown)=>{const n=num(value);return n!==undefined && n<=100?n:undefined;};
const datePattern=/^\d{4}-\d\d-\d\d$/;
function utcDay(value:unknown):string|undefined {
  if(typeof value!=='string'||!datePattern.test(value))return;
  const at=Date.parse(value);
  return Number.isFinite(at)&&new Date(at).toISOString().slice(0,10)===value?value:undefined;
}
export function usageTimestamp(value:unknown):string|undefined {
  if(typeof value!=='string'||!/^\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)?$/.test(value)||!utcDay(value.slice(0,10)))return;
  const at=Date.parse(/[Z+-]/.test(value.slice(10))?value:value+'Z');
  return Number.isFinite(at)?new Date(at).toISOString():undefined;
}
function totals(r:Record<string,unknown>):SpendTotals {
  const result:SpendTotals={};
  for(const field of ['requests','promptTokens','completionTokens','totalTokens','costUsd','listPriceUsd'] as const){
    if(r[field]==null)continue;
    const value=num(r[field]);
    if(value===undefined||(!field.endsWith('Usd')&&!Number.isSafeInteger(value)))throw invalidShape();
    result[field]=value;
  }
  return result;
}

export function mapSpend(payload:unknown,range:SpendRange,secrets:readonly (string|undefined)[]=[]):SpendReport {
  const str=(value:unknown)=>{
    const label=reportLabel(value,120,secrets);
    return label && !/:\/\/|(?:^|\/)\.\.?(?:\/|$)|@/.test(label)?label:undefined;
  };
  const root=asRecord(payload);
  if(root?.allowed===false||root?.error)throw new Error('omniroute self-service usage request was refused or failed; check the key and self:usage scope');
  const summary=asRecord(root?.summary);
  const summaryTotals=summary&&totals(summary);
  if(!root || !summary || !summaryTotals || !Object.keys(summaryTotals).length
    || (root.coverage!==undefined&&!asRecord(root.coverage)) || (root.byProvider!==undefined&&!Array.isArray(root.byProvider))
    || (root.byModel!==undefined&&!Array.isArray(root.byModel)) || (root.daily!==undefined&&!Array.isArray(root.daily))
    || (root.dailyByModel!==undefined&&!Array.isArray(root.dailyByModel)))throw invalidShape();
  const coverage=asRecord(root.coverage);
  const time=(value:unknown)=>{
    if(typeof value!=='string'||containsCredential(value,secrets))return;
    const at=usageTimestamp(value);
    return at && !containsCredential(at,secrets)?at:undefined;
  };
  const from=time(coverage?.from),to=time(coverage?.to),fromDay=from?.slice(0,10),toDay=to?.slice(0,10);
  const validDay=(value:unknown)=>{
    const day=utcDay(value);
    return day && !containsCredential(day,secrets) && (!fromDay||day>=fromDay) && (!toDay||day<=toDay)?day:undefined;
  };
  const byProvider:SpendReport['byProvider']=[];
  const providerRows=Array.isArray(root.byProvider)?root.byProvider:[];
  for(const candidate of providerRows) {
    if(byProvider.length>=MAX_PROVIDERS)break;
    const r=asRecord(candidate);const provider=str(r?.provider);if(!r || !provider)continue;
    byProvider.push({provider,...totals(r),successRatePct:percent(r.successRatePct),avgLatencyMs:num(r.avgLatencyMs)});
  }
  const models:SpendReport['byModel']=[],modelLabels=new Map<string,string>(),usedModelLabels=new Set<string>();
  // The dashboard filters daily rows by their display label, so two raw names
  // that sanitize to the same label cannot share a daily series.
  const rememberModel=(raw:string,label:string)=>{
    if(usedModelLabels.has(label))return false;
    modelLabels.set(raw,label);usedModelLabels.add(label);return true;
  };
  const rows=Array.isArray(root.byModel)?root.byModel:[];
  for(const candidate of rows) {
    if(models.length>=MAX_MODELS)break;
    const r=asRecord(candidate);if(!r || typeof r.model!=='string')continue;
    const model=str(r.model);if(!model)continue;
    rememberModel(r.model,model);
    models.push({model,provider:str(r.provider),...totals(r),successRatePct:percent(r.successRatePct),avgLatencyMs:num(r.avgLatencyMs),lastUsed:time(r.lastUsed)});
  }
  const daily:SpendReport['daily']=Array.isArray(root.daily)?[]:undefined;
  if(Array.isArray(root.daily) && daily){
    const days=new Set<string>();
    for(const candidate of root.daily){
      if(days.size===MAX_DAYS)break;
      const r=asRecord(candidate),date=validDay(r?.date);
      if(!r||!date||days.has(date))continue;
      days.add(date);
      daily.push({date,...totals(r)});
    }
    daily.sort((a,b)=>a.date.localeCompare(b.date));
  }
  const dailyByModel:SpendReport['dailyByModel']=Array.isArray(root.dailyByModel)?[]:undefined;
  if(Array.isArray(root.dailyByModel) && dailyByModel){
    const daysByModel=new Map<string,Set<string>>();
    for(const candidate of root.dailyByModel){
      const r=asRecord(candidate),date=validDay(r?.date);
      if(!r||!date||typeof r.model!=='string')continue;
      let model=modelLabels.get(r.model);
      if(!model){
        if(modelLabels.size>=MAX_MODELS)continue;
        model=str(r.model);
        if(!model || !rememberModel(r.model,model))continue;
      }
      let days=daysByModel.get(r.model);
      if(!days){days=new Set();daysByModel.set(r.model,days);}
      if(days.size===MAX_DAYS||days.has(date))continue;
      days.add(date);
      dailyByModel.push({date,model,...totals(r)});
    }
    dailyByModel.sort((a,b)=>a.date.localeCompare(b.date)||a.model.localeCompare(b.model));
  }
  const notes=['costUsd is the billed cost (flat-rate subscriptions count $0); listPriceUsd prices the same usage at list price. Totals can be partial for requests without a price.'];
  if(coverage?.truncatedByRetention===true)notes.push('The requested range exceeds the gateway usage-history retention; totals cover retained history only.');
  if(root.range!==undefined && root.range!==range)notes.push('The gateway range does not match the requested range. Totals may cover a different period.');
  return {
    range,generatedAt:time(root.generatedAt),
    ...(coverage?{coverage:{from,to,retentionDays:num(coverage.retentionDays),...(typeof coverage.truncatedByRetention==='boolean'?{truncatedByRetention:coverage.truncatedByRetention}:{})}}:{}),
    summary:{...summaryTotals,successfulRequests:Number.isSafeInteger(summary.successfulRequests)?num(summary.successfulRequests):undefined,
      successRatePct:percent(summary.successRatePct),uniqueModels:num(summary.uniqueModels),avgLatencyMs:num(summary.avgLatencyMs),
      firstRequest:time(summary.firstRequest),lastRequest:time(summary.lastRequest)},
    byProvider,byModel:models,byModelTruncated:root.byModelTruncated===true || models.length<rows.length,
    ...(byProvider.length<providerRows.length?{byProviderTruncated:true as const}:{}),
    ...(daily?{daily,...(Array.isArray(root.daily) && daily.length<root.daily.length?{dailyTruncated:true as const}:{})}:{}),
    ...(dailyByModel?{dailyByModel,...(Array.isArray(root.dailyByModel) && dailyByModel.length<root.dailyByModel.length?{dailyByModelTruncated:true as const}:{})}:{}),notes,
  };
}
function modelShares(report:SpendReport){
  const {summary,byModel,coverage}=report;
  if(!byModel.length || report.byModelTruncated || coverage?.truncatedByRetention!==false ||
    !coverage.from || !coverage.to || Date.parse(coverage.to)-Date.parse(coverage.from)!==parseInt(report.range,10)*86400000)return;
  if(summary.requests!==undefined && byModel.every(row=>row.requests!==undefined) &&
    byModel.reduce((n,row)=>n+row.requests!,0)!==summary.requests)return;
  const names=byModel.map(row=>`${row.provider} · ${row.model}`);
  if(new Set(names).size!==names.length || byModel.some(row=>!row.provider || !/^[\w.-]+$/.test(row.provider) ||
    !/^[\w.:+/-]+$/.test(row.model) || /\b(?:sk-|oma_live_|olx_)/i.test(`${row.provider}/${row.model}`)))return;
  const result:NonNullable<SpendReport['modelShares']>=[];
  for(const metric of ['costUsd','totalTokens'] as const){
    const total=summary[metric];
    if(!total || byModel.some(row=>row[metric]===undefined))continue;
    const sum=byModel.reduce((n,row)=>n+row[metric]!,0);
    if(Math.abs(sum-total)>(metric==='costUsd'?total*1e-8:0))continue;
    const shares=byModel.map((row,i)=>({modelId:names[i],usedPercentage:100*(row[metric]!/total)}));
    result.push({metric,shares:shares.sort((a,b)=>b.usedPercentage-a.usedPercentage)});
  }
  return result.length?result:undefined;
}

export async function fetchSpend(config:Config,key:string|undefined,range:SpendRange='30d',fetchImpl:typeof fetch=fetch,signal?:AbortSignal,envKey?:string):Promise<SpendReport> {
  if(!SPEND_RANGES.includes(range))throw new Error('Invalid spend range');
  try {
    const {payload}=await getGatewayJson(config,'meUsage',key,fetchImpl,signal,'','?range='+range);
    const report=mapSpend(payload,range,[key,envKey]),raw=asRecord(payload);
    if(key && raw?.range===range && !signal?.aborted){
      if(config.usageShares && raw.byModelTruncated===false){
        const shares=modelShares(report);
        if(shares)report.modelShares=shares;
      }
      if(!report.dailyTruncated)recordSpend(report,config.baseUrl,key);
    }
    return report;
  }
  catch(error){
    if(error instanceof GatewayError && error.status===403)throw new Error('omniroute self-service usage requires the self:usage key scope (HTTP 403); ask your gateway administrator to enable it if desired');
    if(error instanceof GatewayError && error.status===401)throw new Error('omniroute self-service usage authentication failed (HTTP 401); check your API key');
    if(error instanceof GatewayError && error.status===404)throw new Error('omniroute self-service usage endpoint not found; it needs a release/v3.8.55-line build with the QUOTA_SELF_PANEL feature flag enabled');
    if(error instanceof GatewayError && error.message.startsWith('OmniRoute'))throw new GatewayError(error.message.replace(/^OmniRoute\b/,'omniroute'),error.code,error.status);
    throw error;
  }
}
