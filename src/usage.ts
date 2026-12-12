import {createHash} from 'node:crypto';
import type {UsageProvider,UsageReport,UsageLimit,UsageAmount} from '@oh-my-pi/pi-ai';
import {PROVIDER,type Config} from './catalog.ts';
import {getGatewayJson,GatewayError,asRecord,safeLabel} from './gateway.ts';
const numeric=(v:unknown):number|undefined=>typeof v==='number' && Number.isFinite(v) && v>=0?v:typeof v==='string' && /^\d+(\.\d+)?$/.test(v) && Number.isFinite(Number(v))?Number(v):undefined;
const reset=(v:unknown):number|undefined=>typeof v==='string' && /^\d{4}-\d\d-\d\dT/.test(v) && Number.isFinite(Date.parse(v))?Date.parse(v):undefined;
// Fractions describe consumed allowance (0..1); raw amounts retain any overage.
const usedFraction=(used:number,limit:number):number=>used>=limit?1:used/limit;
const normalizeLabel=(value:string):string=>value.replace(/[\x00-\x1f\x7f-\x9f]/g,'');
// Hash raw, domain-separated identity tuples, never lossy display labels.
const opaqueId=(namespace:'account'|'anonymous'|'quota',...identity:(string|number|null)[]):string=>`${namespace}:${createHash('sha256').update(JSON.stringify([namespace,...identity])).digest('hex')}`;
function status(amount:UsageAmount):UsageLimit['status']{
 const ratio=amount.usedFraction ?? (amount.used!==undefined && amount.limit!==undefined && amount.limit>0?usedFraction(amount.used,amount.limit):undefined);
 if(ratio!==undefined)return ratio>=1?'exhausted':ratio>=.8?'warning':'ok';
 return amount.used!==undefined && amount.limit===0?'exhausted':'unknown';
}
type UsageLabeler=(value:unknown,fallback:string)=>string;
function usageLabeler(key:string|undefined):UsageLabeler{
 const normalizedKey=key?normalizeLabel(key):'';
 return (value:unknown,fallback:string)=>{
  const normalized=typeof value==='string'?normalizeLabel(value):value;
  return safeLabel(typeof normalized==='string' && normalizedKey?normalized.split(normalizedKey).join('[redacted]'):normalized,fallback);
 };
}
type Report=UsageReport & {notes:string[]};
function allowance(unit:UsageAmount['unit'],used:number|undefined,limit:number|undefined,exceeded:boolean,reason?:string):Pick<UsageLimit,'amount'|'status'|'notes'>{
 const amount:UsageAmount={unit,...(used!==undefined?{used}:{}),...(limit!==undefined?{limit}:{})};
 if(used!==undefined && limit!==undefined && limit>0){
  amount.usedFraction=usedFraction(used,limit);amount.remaining=Math.max(0,limit-used);amount.remainingFraction=amount.remaining/limit;
 }
 // OMP computes headroom from the fraction, not just status. A pricing block can
 // exhaust the window even when the known, priced portion is well below its cap.
 if(exceeded && amount.usedFraction!==1){
  amount.usedFraction=1;amount.remainingFraction=0;
  if(limit!==undefined)amount.remaining=0;
  return {amount,status:'exhausted',notes:[`Gateway marked this limit exceeded${reason?` (${reason})`:''}; raw usage is retained but no allowance is available.`]};
 }
 return {amount,status:status(amount)};
}
function mapPersonal(report:Report,personal:Record<string,unknown>):void{
 for(const [key,period] of [['daily','daily'],['weekly','weekly'],['fiveHour','five-hour']] as const){
  const used=numeric(personal[key+'SpentUsd']),limit=numeric(personal[key+'LimitUsd']),resetsAt=reset(personal[key+'ResetAtIso']);
  const exceeded=personal[key+'Exceeded']===true;
  if(used===undefined && limit===undefined && !exceeded)continue;
  // The gateway skips measuring a disabled five-hour window and returns a synthetic zero.
  if(key==='fiveHour' && personal.fiveHourLimitUsd===null && used===0 && !exceeded)continue;
  const reason=personal[key+'PricingFailure']===true?'pricing failure':personal[key+'HasUnpricedUsage']===true?'unpriced usage':undefined;
  report.limits.push({id:`personal:${period}`,label:`Personal ${period}`,scope:{provider:PROVIDER,windowId:period,shared:true},
   window:{id:period,label:period,...(resetsAt!==undefined?{resetsAt}:{})},...allowance('usd',used,limit,exceeded,reason)});
 }
}
function mapAccounts(report:Report,snapshots:unknown[],labelText:UsageLabeler,seen:Set<string>,source:string):void{
 for(const [i,candidate] of snapshots.entries()){
  const snapshot=asRecord(candidate);const quotas=asRecord(snapshot?.quotas);if(!snapshot || !quotas || snapshot.available===false)continue;
  const provider=labelText(snapshot.provider,'Provider');
  const rawProvider=typeof snapshot.provider==='string'?snapshot.provider:null;
  const rawAccount=typeof snapshot.connectionId==='string' && snapshot.connectionId.trim()?snapshot.connectionId:undefined;
  // Missing connection IDs have only snapshot-local identity, separate from real account names.
  const account=rawAccount!==undefined?opaqueId('account',rawProvider,rawAccount):opaqueId('anonymous',source,rawProvider,i);
  for(const [name,value] of Object.entries(quotas)){
   const q=asRecord(value);if(!q)continue;const label=labelText(name,'Quota'),quota=opaqueId('quota',account,name);
   if(seen.has(quota))continue;seen.add(quota);
   const used=numeric(q.used),total=numeric(q.total),usedPercent=numeric(q.usedPercentage),remainingPercent=numeric(q.remainingPercentage);
   const amount:UsageAmount={unit:'unknown'};
   if(usedPercent!==undefined){amount.unit='percent';amount.used=usedPercent;amount.limit=100;amount.usedFraction=usedFraction(usedPercent,100);}
   else if(remainingPercent!==undefined && remainingPercent<=100){amount.unit='percent';amount.remaining=remainingPercent;amount.limit=100;amount.remainingFraction=remainingPercent/100;amount.usedFraction=1-remainingPercent/100;}
   else if(used!==undefined && total!==undefined && total>0){amount.used=used;amount.limit=total;amount.usedFraction=usedFraction(used,total);}
   // A bare used/remaining value has no reliable unit; do not guess a percentage.
   const resetsAt=reset(q.resetAt);
   report.limits.push({id:quota,label:`${provider} ${label} (raw)`,scope:{provider:PROVIDER,accountId:account,windowId:quota},
    window:{id:quota,label,...(resetsAt!==undefined?{resetsAt}:{})},amount,status:status(amount),...(snapshot.stale===true?{notes:['Cached snapshot is stale.']}:{})});
  }
 }
}
const limitSourceLabels:Readonly<Record<string,string>>={usage_limit:'Spend limit',budget:'Budget',token_limit:'Token limit',key_quota:'Key quota'};
// OmniRoute 3.8.54+ key-scoped spend, token totals and limit entries.
function mergeSelfStatus(report:Report,root:Record<string,unknown>,labelText:UsageLabeler):void{
 const usage=asRecord(root.usage);const cost=asRecord(usage?.cost);const tokens=asRecord(usage?.tokens);
 const usedUsd=numeric(cost?.usedUsd),limitUsd=numeric(cost?.limitUsd);
 const period=cost?.period==='daily'||cost?.period==='weekly'||cost?.period==='monthly'?cost.period:undefined;
 let spend:UsageLimit|undefined;
 if(usedUsd!==undefined || limitUsd!==undefined || cost?.exceeded===true){
  const resetsAt=reset(cost?.resetAt),windowId=`status-${period??'cost'}`;
  const label=period?`${period[0].toUpperCase()}${period.slice(1)} spend`:'Spend';
  spend={id:`status:${period??'cost'}`,label,scope:{provider:PROVIDER,windowId,shared:true},
   window:{id:windowId,label:period??'spend',...(resetsAt!==undefined?{resetsAt}:{})},...allowance('usd',usedUsd,limitUsd,cost?.exceeded===true)};
  report.limits.push(spend);
 }
 const seen=new Set<string>();
 for(const entry of Array.isArray(root.limits)?root.limits:[]){
  const l=asRecord(entry);if(!l||typeof l.id!=='string'||!l.id.length||l.id.length>256||seen.has(l.id))continue;
  const used=numeric(l.used),limit=numeric(l.limit),resetsAt=reset(l.resetAt);
  const window=l.window==='minute'||l.window==='daily'||l.window==='weekly'||l.window==='monthly'?l.window:undefined;
  const unit=l.metric==='usd'||l.metric==='tokens'||l.metric==='requests'?l.metric:'unknown';
  if(used===undefined && limit===undefined && !(l.exceeded===true && window && unit!=='unknown'))continue;
  seen.add(l.id);
  const scope=asRecord(l.scope),global=l.scope===undefined || scope?.type==='global';
  // Only the primary "budget" aliases usage.cost. "budget:monthly" etc.
  // enforce separate periods and must keep their own counters and reset times.
  let duplicate:UsageLimit|undefined;
  if(global && unit==='usd' && window){
   if(l.source==='budget' && l.id==='budget' && window===period)duplicate=spend;
   if(l.source==='usage_limit' && l.id===`usage_limit:${window}`)duplicate=report.limits.find(row=>row.id===`personal:${window}`);
  }
  if(duplicate){
   if(duplicate.window && duplicate.window.resetsAt===undefined && resetsAt!==undefined)duplicate.window.resetsAt=resetsAt;
   const amount=duplicate.amount;
   if(amount.used===undefined || amount.limit===undefined || (l.exceeded===true && duplicate.status!=='exhausted')){
    const merged=allowance(unit,amount.used??used,amount.limit??limit,l.exceeded===true || duplicate.status==='exhausted');
    duplicate.amount=merged.amount;duplicate.status=merged.status;duplicate.notes??=merged.notes;
   }
   continue;
  }
  const parts=[typeof l.source==='string'&&Object.hasOwn(limitSourceLabels,l.source)?limitSourceLabels[l.source]:'Limit'];
  if(window)parts.push(window);
  if(unit==='tokens'||unit==='requests')parts.push(l.tokenMetric==='input'||l.tokenMetric==='output'?`${l.tokenMetric} ${unit}`:unit);
  const value=scope?.type==='provider'||scope?.type==='model'?labelText(scope.value,''):'';
  if(value)parts.push(`[${value}]`);
  const id='status:'+opaqueId('quota','status',l.id),label=parts.join(' ');
  report.limits.push({id,label:`${label} (status)`,scope:{provider:PROVIDER,windowId:id,shared:global,...(scope?.type==='model' && value?{modelId:value}:{})},
   window:{id,label,...(resetsAt!==undefined?{resetsAt}:{})},...allowance(unit,used,limit,l.exceeded===true)});
 }
 const parts:string[]=[];
 if(tokens)for(const [key,label] of [['inputTokens','input'],['outputTokens','output'],['cacheReadTokens','cache read'],['cacheCreationTokens','cache write'],['reasoningTokens','reasoning']] as const){const v=numeric(tokens[key]);if(v!==undefined)parts.push(`${label}: ${v}`);}
 const listPriceUsd=numeric(cost?.listPriceUsd);
 if(listPriceUsd!==undefined)parts.push(`list-price: ${listPriceUsd}`);
 if(parts.length)report.notes.push(`Self-service token and list-price totals: ${parts.join(', ')}`);
}
export async function fetchUsageSnapshot(config:Config,key:string|undefined,fetchImpl:typeof fetch=fetch,signal?:AbortSignal):Promise<UsageReport>{
 async function probe(endpoint:'usage'|'meStatus'):Promise<{data?:Record<string,unknown>;error?:string}>{
  const legacy=endpoint==='usage',name=legacy?'OmniRoute usage':'OmniRoute self-service status';
  const permission=legacy?'allowUsageCommand permission':'self:usage scope';
  try{
   const data=asRecord((await getGatewayJson(config,endpoint,key,fetchImpl,signal)).payload);
   if(data?.allowed===false)return {error:`${name} request was refused; check the key and ${permission}`};
   if(!data || (legacy?data.allowed!==true:!!data.error))return {error:`${name} response has an invalid shape`};
   return {data};
  }catch(error){
   if(!(error instanceof GatewayError) || error.code==='cancelled' || error.code==='config')throw error;
   if(error.status===401)return {error:'OmniRoute usage authentication failed (HTTP 401); check your API key'};
   if(error.status===403)return {error:`${name} requires ${permission} for this API key (HTTP 403); ask your gateway administrator to enable it if desired`};
   return {error:`${name} unavailable: ${error.message}`};
  }
 }
 // These permissions are independent. Neither a refusal nor a missing proxy
 // route on one endpoint should hide measurements from the other.
 const [legacy,self]=await Promise.all([probe('usage'),probe('meStatus')]);
 if(signal?.aborted)throw new GatewayError('OmniRoute request cancelled','cancelled');
 const report:Report={provider:PROVIDER,fetchedAt:Date.now(),limits:[],notes:[]};
 const labelText=usageLabeler(key),seen=new Set<string>();
 const personal=asRecord(legacy.data?.personal);
 if(personal)mapPersonal(report,personal);
 const providers=legacy.data?.providers,provider=legacy.data?.provider;
 const accounts=self.data?.accountQuotas,account=self.data?.accountQuota;
 mapAccounts(report,Array.isArray(providers)&&providers.length?providers:provider?[provider]:[],labelText,seen,'usage');
 mapAccounts(report,Array.isArray(accounts)&&accounts.length?accounts:account?[account]:[],labelText,seen,'meStatus');
 if(self.data)mergeSelfStatus(report,self.data,labelText);
 const usable=report.limits.length>0 || report.notes.length>0;
 if(legacy.error && !usable)throw new Error(self.error && self.error!==legacy.error?`${legacy.error}; ${self.error}`:legacy.error);
 if(legacy.error)report.notes.push(legacy.error);
 if(self.error)report.notes.push(self.error);
 if(seen.size)report.notes.push('Provider quotas are raw cached upstream snapshots, not cutoff-adjusted usable allowance.');
 else if(legacy.data)report.notes.push('No provider quota snapshots were returned. OmniRoute returns them only to keys holding the self:account-quota scope or a management scope.');
 if(!usable)report.notes.push('No usable usage data is available; this does not mean zero usage.');
 return report;
}
// OMP binds exhausted windows and schedules resets across a report, without
// separating upstream accounts or provider/model scopes. Keep only key-wide
// limits actionable and render the other measurements as informational notes.
function nativeReport(report:UsageReport):UsageReport{
 const notes=report.notes!;
 let scoped=false;
 report.limits=report.limits.filter(row=>{
  if(row.scope.shared)return true;
  if(!scoped)notes.push('Informational only: upstream and scoped limits are not key-wide. See /omniroute-usage for details.');
  scoped=true;
  // OMP deduplicates note text. Distinguish equal readings without exposing connection IDs.
  const kind=row.scope.accountId?`Account ${row.scope.accountId.slice(-12)}`:row.scope.modelId?'Model':'Provider';
  const {used,limit,remaining,unit}=row.amount;
  const measurement=unit==='percent'?(used!==undefined?`${used}% used`:`${remaining}% remaining`)
   :`${used??'unknown'} / ${limit??'unknown'}${unit==='unknown'?'':` ${unit}`}`;
  const deadline=row.window?.resetsAt;
  notes.push(`${kind}: ${row.label}: ${measurement}, ${row.status}${deadline===undefined?'':`, resets ${new Date(deadline).toISOString()}`}${row.notes?`. ${row.notes.join(' ')}`:''}`);
  return false;
 });
 return report;
}
export function createUsageProvider(config:Config,fetchImpl?:typeof fetch):UsageProvider{
 return {id:PROVIDER,cacheVersion:8,retainLastGoodOnFailure:false,validatesCredentials:false,
 supports:params=>params.provider===PROVIDER && params.credential.type==='api_key',
 fetchUsage:async(params,ctx)=>nativeReport(await fetchUsageSnapshot(config,params.credential.apiKey,fetchImpl ?? ctx.fetch as typeof fetch,params.signal))};
}
