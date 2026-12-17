import {createHash} from 'node:crypto';
import type {UsageProvider,UsageReport,UsageLimit,UsageAmount} from '@oh-my-pi/pi-ai';
import {PROVIDER,type Config} from './catalog.ts';
import {getGatewayJson,GatewayError,asRecord,safeLabel} from './gateway.ts';
import {redactCredentials} from './redaction.ts';
import type {UsageInsights} from './usage-insights.ts';
export const SELF_STATUS_SKIPPED='Self-status not checked: OMNIROUTE_LIVE_QUOTA_REFRESH is disabled. A live quota refresh can trigger billable inference.';
const numeric=(v:unknown):number|undefined=>typeof v==='number' && Number.isFinite(v) && v>=0?v:typeof v==='string' && /^\d+(\.\d+)?$/.test(v) && Number.isFinite(Number(v))?Number(v):undefined;
const reset=(v:unknown):number|undefined=>typeof v==='string' && /^\d{4}-\d\d-\d\dT/.test(v) && Number.isFinite(Date.parse(v))?Date.parse(v):undefined;
// Fractions describe consumed allowance (0..1); raw amounts retain any overage.
const usedFraction=(used:number,limit:number):number=>used>=limit?1:used/limit;
// Hash raw, domain-separated identity tuples, never lossy display labels.
const opaqueId=(namespace:'account'|'anonymous'|'quota',...identity:(string|number|null)[]):string=>`${namespace}:${createHash('sha256').update(JSON.stringify([namespace,...identity])).digest('hex')}`;
function status(amount:UsageAmount,warning=.8):UsageLimit['status']{
 const ratio=amount.usedFraction ?? (amount.used!==undefined && amount.limit!==undefined && amount.limit>0?usedFraction(amount.used,amount.limit):undefined);
 if(ratio!==undefined)return ratio>=1?'exhausted':ratio>=warning?'warning':'ok';
 return amount.used!==undefined && amount.limit===0?'exhausted':'unknown';
}
type UsageLabeler=(value:unknown,fallback:string,privateId?:string)=>string;
type Report=UsageReport & {notes:string[]};
function allowance(unit:UsageAmount['unit'],used:number|undefined,limit:number|undefined,exceeded:unknown,reason?:string):Pick<UsageLimit,'amount'|'status'|'notes'>{
 const amount:UsageAmount={unit,...(used!==undefined?{used}:{}),...(limit!==undefined?{limit}:{})};
 // Status rounds USD to six decimals and sliding counters to two. An explicit
 // non-block at equality leaves headroom unknown, not zero. A directional
 // token limit of zero, unlike a tiny USD cap, is an actual zero allowance.
 if(exceeded===false && limit!==undefined && used===limit && (limit>0 || unit==='usd')){
  return {amount,status:'unknown',notes:['Gateway reports this limit is not exceeded; rounded counters cannot determine remaining allowance.']};
 }
 if(used!==undefined && limit!==undefined && limit>0){
  amount.usedFraction=usedFraction(used,limit);amount.remaining=Math.max(0,limit-used);amount.remainingFraction=amount.remaining/limit;
 }
 // OMP computes headroom from the fraction, not just status. A pricing block can
 // exhaust the window even when the known, priced portion is well below its cap.
 if(exceeded===true && amount.usedFraction!==1){
  amount.usedFraction=1;amount.remainingFraction=0;
  if(limit!==undefined)amount.remaining=0;
  return {amount,status:'exhausted',notes:[`Gateway marked this limit exceeded${reason?` (${reason})`:''}; raw usage is retained but no allowance is available.`]};
 }
 return {amount,status:status(amount)};
}
const oldestSpend='oldest spend expires';
function mapPersonal(report:Report,personal:Record<string,unknown>):void{
 for(const [key,period] of [['daily','daily'],['weekly','weekly'],['fiveHour','five-hour']] as const){
  const used=numeric(personal[key+'SpentUsd']),limit=numeric(personal[key+'LimitUsd']),resetsAt=reset(personal[key+'ResetAtIso']);
  const exceeded=personal[key+'Exceeded'];
  if(used===undefined && limit===undefined && exceeded!==true)continue;
  // The gateway skips measuring a disabled five-hour window and returns a synthetic zero.
  if(key==='fiveHour' && personal.fiveHourLimitUsd===null && used===0 && exceeded!==true)continue;
  const reason=personal[key+'PricingFailure']===true?'pricing failure':personal[key+'HasUnpricedUsage']===true?'unpriced usage':undefined;
  // Only self-service can confirm the enforcement window for provider-based weekly resets.
  report.limits.push({id:`personal:${period}`,label:`Personal ${period}`,scope:{provider:PROVIDER,windowId:period,shared:key!=='weekly'},
   window:{id:period,label:period,...(resetsAt!==undefined?{resetsAt}:{}),...(key==='fiveHour'?{resetLabel:oldestSpend}:{})},
   ...allowance('usd',used,limit,exceeded,reason)});
 }
}
type Freshness={fetchedAt:number;stale:boolean};
type AccountReadings=Map<string,{latest:Freshness;windows:Map<string,{row:UsageLimit;snapshot:Freshness}>}>;
// Private provenance follows original rows only. Keep neither raw IDs nor
// provenance in reports projected to native usage, JSON, or the Tern wire.
export const upstreamSampleTimes=new WeakMap<UsageLimit,number|null>(); // null: legacy cache has no source timestamp
export const aliasAccountId=(id:string|undefined):id is string=>!!id && /^account:[0-9a-f]{64}$/.test(id);
const privateAccountParts=new WeakMap<UsageReport,Map<number,Set<string>>>();
export function matchesPrivateAccountId(report:UsageReport,alias:string):boolean{
 for(const [length,part] of privateAccountParts.get(report)??[]){
  if(length<8 && alias.length!==length)continue;
  for(let i=0;i+length<=alias.length;i++){
   if(part.has(opaqueId('account',alias.slice(i,i+length))))return true;
  }
 }
 return false;
}
function mapAccounts(readings:AccountReadings,snapshots:unknown[],labelText:UsageLabeler,source:string,warning:number,privateParts:Map<number,Set<string>>):void{
 for(const [i,candidate] of snapshots.entries()){
  const snapshot=asRecord(candidate);if(!snapshot)continue;
  // Dated snapshots win over undated ones; self-service wins ties.
  const current={fetchedAt:reset(snapshot.fetchedAt)??-Infinity,stale:snapshot.stale===true};
  const rawProvider=typeof snapshot.provider==='string'?snapshot.provider:null;
  const rawAccount=typeof snapshot.connectionId==='string' && snapshot.connectionId.trim()?snapshot.connectionId:undefined;
  if(rawAccount){
   const trimmed=rawAccount.replace(/[\p{Cc}\p{Cf}]/gu,'').trim();
   if(trimmed && trimmed.length<=32){
    let parts=privateParts.get(trimmed.length);
    if(!parts){parts=new Set();privateParts.set(trimmed.length,parts);}
    parts.add(opaqueId('account',trimmed));
   }
  }
  // Missing connection IDs have only snapshot-local identity, separate from real account names.
  const account=rawAccount!==undefined?opaqueId('account',rawProvider,rawAccount):opaqueId('anonymous',source,rawProvider,i);
  // Self-service may omit every normalized window but still report account freshness.
  let group=readings.get(account);
  if(!group){group={latest:current,windows:new Map()};readings.set(account,group);}
  else if(current.fetchedAt>=group.latest.fetchedAt)group.latest=current;
  const quotas=asRecord(snapshot.quotas);if(!quotas || snapshot.available===false)continue;
  const provider=labelText(snapshot.provider,'Provider',rawAccount);
  for(const [name,value] of Object.entries(quotas)){
   const q=asRecord(value);if(!q)continue;const label=labelText(name,'Quota',rawAccount),quota=opaqueId('quota',account,name);
   const prior=group.windows.get(quota);
   if(prior && prior.snapshot.fetchedAt>current.fetchedAt)continue;
   const used=numeric(q.used),total=numeric(q.total),usedPercent=numeric(q.usedPercentage),remainingPercent=numeric(q.remainingPercentage);
   let amount:UsageAmount={unit:'unknown'};
   if(usedPercent!==undefined){amount.unit='percent';amount.used=usedPercent;amount.limit=100;amount.usedFraction=usedFraction(usedPercent,100);}
   else if(used!==undefined && total!==undefined && total>0){amount.used=used;amount.limit=total;amount.usedFraction=usedFraction(used,total);}
   else if(remainingPercent!==undefined && remainingPercent<=100){amount.unit='percent';amount.remaining=remainingPercent;amount.limit=100;amount.remainingFraction=remainingPercent/100;amount.usedFraction=(100-remainingPercent)/100;}
   // A bare used/remaining value has no reliable unit; do not guess a percentage.
   const resetsAt=reset(q.resetAt);
   // Self-service refreshes the legacy cache, but clamps percentages to 100
   // and rounds to two decimals. Keep matching raw counts and overages.
   const raw=prior?.row;
   if(raw?.amount.usedFraction!==undefined){
    if(amount.usedFraction===undefined)continue;
    if(raw.window?.resetsAt===resetsAt && Number((raw.amount.usedFraction*100).toFixed(2))===usedPercent)amount=raw.amount;
   }
   group.windows.set(quota,{snapshot:current,row:{id:quota,label:`${provider} ${label} (raw)`,scope:{provider:PROVIDER,accountId:account,windowId:quota},
    window:{id:quota,label,...(resetsAt!==undefined?{resetsAt}:{})},amount,status:status(amount,warning)}});
  }
 }
}
const limitSourceLabels:Readonly<Record<string,string>>={usage_limit:'Spend limit',budget:'Budget',token_limit:'Token limit',key_quota:'Key quota'};
const minuteBucket='sliding minute bucket edge';
const ruleIdPrefix='status:budget-rule:';
const poolPrefix='budget_rule:pool:';
const stripBidi=(text:string)=>text.replace(/\p{Bidi_Control}/gu,'');
const accountUnconfirmed='Cached reading not confirmed by the latest account snapshot.';
const accountStale='Cached snapshot is stale.';
const windowExpired='This window has expired; current allowance is unknown.';
const weeklyUnconfirmed='Weekly reset not confirmed by self-service; this provider-specific window may differ from key enforcement.';
const budgetContext='Budget rules show priced spend on metered routes, not enforcement. Shadow mode can report exceeded counters without blocking; fail-closed policy can block metered requests for unpriced usage on a personal allowance even below its cap.';
const budgetExceeded='Gateway marked the spend counter exceeded.';
const totalsPrefix='Self-service token and list-price totals: ';
export const CACHED_QUOTA_CONTEXT='Provider quotas are raw cached upstream snapshots, not cutoff-adjusted usable allowance.';
const missingQuotaContext='No provider quota snapshots were returned. OmniRoute returns them only to keys holding the self:account-quota scope or a management scope.';
// OmniRoute 3.8.54+ key-scoped spend, token totals and limit entries.
function mergeSelfStatus(report:Report,root:Record<string,unknown>,labelText:UsageLabeler,expired:(at:number|undefined)=>boolean):void{
 const usage=asRecord(root.usage);const cost=asRecord(usage?.cost);const tokens=asRecord(usage?.tokens);
 const usedUsd=numeric(cost?.usedUsd),limitUsd=numeric(cost?.limitUsd);
 const period=cost?.period==='daily'||cost?.period==='weekly'||cost?.period==='monthly'?cost.period:undefined;
 let spend:UsageLimit|undefined;
 if(usedUsd!==undefined || limitUsd!==undefined || cost?.exceeded===true){
  const resetsAt=reset(cost?.resetAt),windowId=`status-${period??'cost'}`;
  const label=period?`${period[0].toUpperCase()}${period.slice(1)} spend`:'Spend';
  spend={id:`status:${period??'cost'}`,label,scope:{provider:PROVIDER,windowId,shared:true,tier:'metered'},
   window:{id:windowId,label:period??'spend',...(resetsAt!==undefined?{resetsAt}:{})},...allowance('usd',usedUsd,limitUsd,cost?.exceeded)};
  report.limits.push(spend);
 }
 const seen=new Set<string>();
 let hasBudgetRules=false;
 for(const entry of Array.isArray(root.limits)?root.limits:[]){
  const l=asRecord(entry);if(!l||typeof l.id!=='string'||!l.id.length||l.id.length>256||seen.has(l.id))continue;
  const budgetRule=l.source==='budget_rule',used=numeric(l.used),limit=numeric(l.limit);
  const window=l.window==='daily'||l.window==='weekly'||l.window==='monthly'||(budgetRule && l.window==='total')||(!budgetRule && l.window==='minute')?l.window:undefined;
  const resetsAt=budgetRule && (!window || window==='total')?undefined:reset(l.resetAt);
  const unit=l.metric==='usd'||l.metric==='tokens'||l.metric==='requests'?l.metric:'unknown';
  if(used===undefined && limit===undefined && !(l.exceeded===true && window && unit!=='unknown'))continue;
  seen.add(l.id);
  if(budgetRule){
   hasBudgetRules=true;
   const pool=l.id.startsWith(poolPrefix),end=l.id.lastIndexOf(':');
   const group=pool?l.id.slice(poolPrefix.length,end<poolPrefix.length?undefined:end):undefined;
   const name=labelText(typeof l.label==='string'?stripBidi(l.label):l.label,'',group && stripBidi(group)).trim();
   const kind=pool?'Budget rule shared pool':l.id.startsWith('budget_rule:allowance:')?'Budget rule personal allowance':'Budget rule';
   const period=window==='total'?'lifetime total':window;
   const label=`${kind}${period?` ${period}`:''}${name?` [${name}]`:''}`;
   const id=ruleIdPrefix+opaqueId('quota','budget_rule',l.id);
   // Exceeded describes a spend counter, not a pricing or routing verdict.
   // Preserve priced headroom instead of forcing it to zero from that flag.
   const reading=allowance(unit,used,limit,l.exceeded===false?false:undefined);
   if(l.exceeded===true && reading.status!=='exhausted')(reading.notes??=[]).push(budgetExceeded);
   if(window==='total')(reading.notes??=[]).push('Lifetime total over recorded spend; no reset.');
   report.limits.push({id,label:`${label} (status)`,scope:{provider:PROVIDER,windowId:id,shared:false,tier:'metered'},
    window:{id,label,...(resetsAt!==undefined?{resetsAt}:{})},...reading});
   continue;
  }
  const sourceLabel=typeof l.source==='string'&&Object.hasOwn(limitSourceLabels,l.source)?limitSourceLabels[l.source]:undefined;
  const scope=asRecord(l.scope),global=sourceLabel!==undefined && (l.scope===undefined || scope?.type==='global' && (scope.value===null || scope.value===undefined));
  // Only the primary "budget" aliases usage.cost. "budget:monthly" etc.
  // enforce separate periods and must keep their own counters and reset times.
  let duplicate:UsageLimit|undefined;
  if(global && unit==='usd' && window){
   if(l.source==='budget' && l.id==='budget' && window===period)duplicate=spend;
   if(l.source==='usage_limit' && l.id===`usage_limit:${window}`)duplicate=report.limits.find(row=>row.id===`personal:${window}`);
  }
  // Take a later daily reading whole. A budget cannot supply counters for
  // a different summary window, even if neither reset has passed yet.
  const priorReset=duplicate?.window?.resetsAt;
  const differentResets=priorReset!==undefined && resetsAt!==undefined && priorReset!==resetsAt;
  const rollover=l.source==='usage_limit' && window==='daily' && differentResets;
  if(duplicate && !rollover && (expired(resetsAt)!==expired(priorReset) || duplicate===spend && differentResets))duplicate=undefined;
  if(duplicate){
   const amount=duplicate.amount;
   if(rollover && priorReset>resetsAt)continue;
   const weekly=l.source==='usage_limit' && window==='weekly';
   if(weekly)duplicate.scope.shared=true;
   if(rollover || (weekly && (priorReset!==resetsAt || amount.used!==used || amount.limit!==limit ||
    (l.exceeded===false && duplicate.status==='exhausted')))){
    duplicate.window={id:window,label:window,...(resetsAt!==undefined?{resetsAt}:{})};
    delete duplicate.notes;
    // Recover the configured weekly cap only when it rounds to the reported value.
    const cap=weekly && amount.limit!==undefined && Number(amount.limit.toFixed(6))===limit?amount.limit:limit;
    Object.assign(duplicate,allowance(unit,used,cap,l.exceeded));
    continue;
   }
   if(duplicate.window && duplicate.window.resetsAt===undefined && resetsAt!==undefined)duplicate.window.resetsAt=resetsAt;
   // usage.cost has no enforcement flag. The primary budget can allow exact
   // equality or block below its cap because of unpriced requests.
   if(duplicate===spend && typeof l.exceeded==='boolean'){
    delete duplicate.notes;
    Object.assign(duplicate,allowance(unit,used??amount.used,limit??amount.limit,l.exceeded));
    continue;
   }
   if(amount.used===undefined || amount.limit===undefined || (l.exceeded===true && duplicate.status!=='exhausted')){
    const merged=allowance(unit,amount.used??used,amount.limit??limit,duplicate.status==='exhausted'?true:l.exceeded);
    if(duplicate.status!=='exhausted')delete duplicate.notes;
    duplicate.amount=merged.amount;duplicate.status=merged.status;duplicate.notes??=merged.notes;
   }
   continue;
  }
  const parts=[sourceLabel??'Limit'];
  if(window)parts.push(window);
  if(unit==='tokens'||unit==='requests')parts.push(l.tokenMetric==='input'||l.tokenMetric==='output'?`${l.tokenMetric} ${unit}`:unit);
  const value=scope?.type==='provider'||scope?.type==='model'?labelText(scope.value,''):'';
  if(value)parts.push(`[${value}]`);
  const id='status:'+opaqueId('quota','status',l.id),label=parts.join(' ');
  const row:UsageLimit={id,label:`${label} (status)`,scope:{provider:PROVIDER,windowId:id,shared:global,...(l.source==='budget'?{tier:'metered'}:{}),...(scope?.type==='model' && value?{modelId:value}:{})},
   window:{id,label,...(resetsAt!==undefined?{resetsAt}:{}),...(window==='minute'?{resetLabel:minuteBucket}:{})},...allowance(unit,used,limit,l.exceeded)};
  if(window==='minute')(row.notes??=[]).push('Sliding minute quota: the previous bucket still counts after rollover. The bucket edge is not an unblock deadline.');
  report.limits.push(row);
 }
 if(hasBudgetRules)report.notes.push(budgetContext);
 const parts:string[]=[];
 if(tokens)for(const [key,label] of [['inputTokens','input'],['outputTokens','output'],['cacheReadTokens','cache read'],['cacheCreationTokens','cache write'],['reasoningTokens','reasoning']] as const){const v=numeric(tokens[key]);if(v!==undefined)parts.push(`${label}: ${v}`);}
 const listPriceUsd=numeric(cost?.listPriceUsd),unpriced=numeric(cost?.unpricedRequests);
 if(listPriceUsd!==undefined)parts.push(`list-price: ${listPriceUsd}`);
 if(unpriced)parts.push(`partial list-price: ${unpriced} unpriced request${unpriced===1?'':'s'}`);
 if(parts.length)report.notes.push(totalsPrefix+parts.join(', '));
}
export async function fetchUsageSnapshot(config:Config,key:string|undefined,fetchImpl:typeof fetch=fetch,signal?:AbortSignal,envKey?:string,mode?:'live'|'stored'):Promise<UsageReport>{
 async function probe(endpoint:'usage'|'meStatus'):Promise<{data?:Record<string,unknown>;error?:string}>{
  const legacy=endpoint==='usage',name=legacy?'OmniRoute usage':'OmniRoute self-service status';
  const permission=legacy?'allowUsageCommand permission':'self:usage scope';
  try{
   const data=asRecord((await getGatewayJson(config,endpoint,key,fetchImpl,signal)).payload);
   if(data?.allowed===false)return {error:`${name} request was refused; check the key and ${permission}`};
   if(!data || data.error || (legacy && data.allowed!==true))return {error:`${name} response has an invalid shape`};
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
 const live=mode===undefined?config.liveQuotaRefresh===true:mode==='live';
 const [legacy,self]=await Promise.all([probe('usage'),live?probe('meStatus'):undefined]);
 if(signal?.aborted)throw new GatewayError('OmniRoute request cancelled','cancelled');
 const report:Report={provider:PROVIDER,fetchedAt:Date.now(),limits:[],notes:[]};
 const secrets=[key,envKey],readings:AccountReadings=new Map(),privateParts=new Map<number,Set<string>>();
 const labelText:UsageLabeler=(value,fallback,privateId)=>{
  if(typeof value!=='string')return fallback;
  // Real identifiers can be embedded in labels; a one-letter fixture or ID
  // is not leaked merely by occurring inside an unrelated provider name.
  const withId=privateId && (privateId.length>=8 || value.trim()===privateId.trim());
  return safeLabel(redactCredentials(value,withId?[...secrets,privateId]:secrets),fallback);
 };
 const warning=config.quotaWarningPercent/100;
 const personal=asRecord(legacy.data?.personal);
 if(personal)mapPersonal(report,personal);
 const weekly=report.limits.find(row=>row.id==='personal:weekly');
 const providers=legacy.data?.providers,provider=legacy.data?.provider;
 mapAccounts(readings,Array.isArray(providers)&&providers.length?providers:provider?[provider]:[],labelText,'usage',warning,privateParts);
 if(self?.data){
  const accounts=self.data.accountQuotas,account=self.data.accountQuota;
  mapAccounts(readings,Array.isArray(accounts)&&accounts.length?accounts:account?[account]:[],labelText,'meStatus',warning,privateParts);
 }
 const personalCount=report.limits.length;
 for(const {latest,windows} of readings.values()){
  for(const {row,snapshot} of windows.values()){
   if(snapshot!==latest)row.notes=[accountUnconfirmed];
   if(snapshot.stale || latest.stale)(row.notes??=[]).push(accountStale);
   if(snapshot.fetchedAt<=report.fetchedAt)upstreamSampleTimes.set(row,Number.isFinite(snapshot.fetchedAt)?snapshot.fetchedAt:null);
   report.limits.push(row);
  }
 }
 const hasReadings=report.limits.length>personalCount;
 const expired=(at:number|undefined)=>at!==undefined && at<=report.fetchedAt;
 if(self?.data)mergeSelfStatus(report,self.data,labelText,expired);
 if(weekly && !weekly.scope.shared)(weekly.notes??=[]).push(weeklyUnconfirmed);
 for(const row of report.limits){
  // Neither a sliding bucket edge nor the oldest rolling charge ends a fixed window.
  if(row.window?.resetLabel===minuteBucket || row.window?.resetLabel===oldestSpend || !expired(row.window?.resetsAt))continue;
  row.scope.shared=false;
  (row.notes??=[]).push(windowExpired);
 }
 const usable=report.limits.length>0 || report.notes.length>0;
 const statusNote=self?self.error:SELF_STATUS_SKIPPED;
 if(legacy.error && !usable)throw new Error(statusNote && statusNote!==legacy.error?`${legacy.error}; ${statusNote}`:legacy.error);
 if(legacy.error)report.notes.push(legacy.error);
 if(statusNote)report.notes.push(statusNote);
 if(hasReadings)report.notes.push(CACHED_QUOTA_CONTEXT);
 else if(legacy.data)report.notes.push(missingQuotaContext);
 if(!usable)report.notes.push('No usable usage data is available; this does not mean zero usage.');
 if(privateParts.size)privateAccountParts.set(report,privateParts);
 return report;
}
function accountLabel(value:string|undefined,fallback:string):string{
 // Discard bidi labels rather than joining parts of a credential that bidi
 // controls kept apart when the snapshot was originally redacted.
 return value && !/[\p{Cf}\u2028\u2029]/u.test(value)?value.trim()||fallback:fallback;
}

/** The redacted provider display name from a snapshot row with an account ID. */
export function accountProvider(row:UsageLimit):string{
 if(!row.scope.accountId || !row.window)return 'Provider';
 const suffix=` ${row.window.label} (raw)`;
 if(!row.label.endsWith(suffix))return 'Provider';
 const provider=accountLabel(row.label.slice(0,-suffix.length),'Provider');
 switch(provider.toLowerCase()){
  case 'claude':return 'Claude';
  case 'anthropic':return 'Anthropic';
  case 'codex':return 'Codex';
  case 'github':return 'GitHub';
  case 'zai':return 'Z.AI';
  default:return provider;
 }
}

/** Why a row cannot describe a current window as of the snapshot's fetch time. */
export function usageFreshness(row:UsageLimit,now?:number):'stale'|'unconfirmed'|'expired'|undefined{
 const {resetsAt,resetLabel}=row.window??{};
 if(row.notes?.includes(windowExpired) || (now!==undefined && !resetLabel && resetsAt!==undefined && resetsAt<=now))return 'expired';
 if(row.notes?.includes(accountStale))return 'stale';
 if(row.notes?.includes(accountUnconfirmed) || row.notes?.includes(weeklyUnconfirmed))return 'unconfirmed';
 return undefined;
}

const counted=(count:number,singular:string,plural=`${singular}s`)=>`${count} ${count===1?singular:plural}`;
const summaryStates=['exhausted','warning','expired','stale','unconfirmed','unknown','uncapped'] as const;
type SummaryState=typeof summaryStates[number];
type Counts=Partial<Record<SummaryState,number>>;
function countState(counts:Counts,state:SummaryState):void{counts[state]=(counts[state]??0)+1;}
function readingStates(counts:Counts,accounts=false,examples?:Partial<Record<'exhausted'|'warning',UsageLimit>>):string[]{
 const parts:string[]=[];
 for(const state of summaryStates){
  const count=counts[state];if(!count)continue;
  const row=state==='exhausted'||state==='warning'?examples?.[state]:undefined;
  const label=state==='warning'?counted(count,'warning'):state==='exhausted' && accounts?`${count} critical`:`${count} ${state}`;
  if(!row){parts.push(label);continue;}
  const example=`${accountProvider(row)} ${accountLabel(row.window?.label,'window')}`;
  const short=example.length>52?`${example.slice(0,51)}…`:example;
  const {unit,used,remaining:reported}=row.amount;
  const left=state==='warning' && unit==='percent'?reported??(used===undefined?undefined:100-used):undefined;
  const remaining=left===undefined?'':`: ${left>0 && left<.01?'<0.01':Number(left.toFixed(2))}% left`;
  parts.push(`${label} (${short}${remaining})`);
 }
 return parts;
}

// OMP binds exhausted windows and schedules resets across a report, without
// separating upstream accounts or provider/model scopes. Keep only key-wide
// limits actionable and render the other measurements as informational notes.
function nativeReport(report:UsageReport):UsageReport{
 const accounts=new Set<string>(),accountStates:Counts={},scopedStates:Counts={};
 const examples:Partial<Record<'exhausted'|'warning',UsageLimit>>={};
 let windows=0,budgets=0,scoped=0,flaggedBudgetCounters=0;
 report.limits=report.limits.filter(row=>{
  // OMP schedules by timestamp alone. Later charges can still exhaust the
  // five-hour cap after the oldest expires, just as a minute bucket can carry over.
  if(row.window?.resetLabel===minuteBucket || row.window?.resetLabel===oldestSpend)delete row.window.resetsAt;
  // An accounting rollover is not a quota reset. Even a global budget
  // only gates metered routes, never an eligible flat-rate subscription.
  const metered=row.scope.tier==='metered',uncapped=row.amount.limit===undefined && row.status!=='exhausted';
  // OMP infers a fraction from used / limit even if we omit usedFraction.
  const uncertain=row.status==='unknown' && row.amount.used!==undefined && row.amount.limit!==undefined;
  if(row.scope.shared && !metered && !uncapped && !uncertain)return true;
  const freshness=usageFreshness(row),state=freshness??row.status??'unknown';
  const account=row.scope.accountId;
  if(account){
   accounts.add(account);windows++;
   if(state!=='ok')countState(accountStates,state);
   if(state==='exhausted')examples.exhausted??=row;
   if(state==='warning'){
    // Prefer a meaningful percentage example, never a ratio of unknown units.
    const preceding=examples.warning?.amount;
    if(!preceding || row.amount.unit==='percent' && (preceding.unit!=='percent' || (row.amount.usedFraction??0)>(preceding.usedFraction??0)))examples.warning=row;
   }
  }else{
   if(metered)budgets++;else scoped++;
   if(!freshness && uncapped)countState(scopedStates,'uncapped');
   else if(state!=='ok')countState(scopedStates,state);
   if(!freshness && row.notes?.includes(budgetExceeded))flaggedBudgetCounters++;
  }
  return false;
 });
 const notes:string[]=[];
 if(windows)notes.push([counted(accounts.size,'upstream account'),counted(windows,'cached window'),...readingStates(accountStates,true,examples)].join(', '));
 if(budgets||scoped){
  const parts=readingStates(scopedStates);
  if(budgets)parts.unshift(counted(budgets,'metered budget counter'));
  if(scoped)parts.unshift(counted(scoped,'scoped counter'));
  if(flaggedBudgetCounters)parts.push(`${flaggedBudgetCounters} marked exceeded by the gateway`);
  notes.push(parts.join(', '));
 }
 let totals=false;
 for(const note of report.notes??[]){
  if(note===SELF_STATUS_SKIPPED || note===CACHED_QUOTA_CONTEXT)continue;
  if(note===missingQuotaContext){
   if(!report.limits.length && !windows && !budgets && !scoped)notes.push('No account quotas returned (may require self:account-quota scope).');
  }else if(note===budgetContext){
   notes.push('Budget rules show priced spend, not enforcement: shadow mode can exceed without blocking; fail-closed can block metered requests for unpriced usage below a personal cap.');
  }else if(note.startsWith(totalsPrefix)){
   totals=true;
   const partial=/partial list-price: (.+)$/.exec(note)?.[1];
   notes.push(partial?`Self-service totals: partial list-price (${partial}).`:'Self-service totals available.');
  }else notes.push(note);
 }
 if(windows||budgets||scoped||totals){
  // The terminal truncates the joined notes to one line. Keep the shortcut visible.
  notes.unshift('/omniroute-usage');
  notes.push(`${windows?'Raw upstream readings':'Informational only'}, not key-wide headroom or resets.`);
 }
 report.notes=notes;
 return report;
}
export function createUsageProvider(config:Config,fetchImpl?:typeof fetch,envKey?:string,insights?:UsageInsights):UsageProvider{
 // Stored and live reports and differing warning percentages cannot share a native cache.
 const cacheVersion=25+2*(config.quotaWarningPercent-1)+Number(config.liveQuotaRefresh===true);
 return {id:PROVIDER,cacheVersion,retainLastGoodOnFailure:false,validatesCredentials:false,
 supports:params=>params.provider===PROVIDER && params.credential.type==='api_key',
 fetchUsage:async(params,ctx)=>{
  const key=params.credential.apiKey;
  const report=await fetchUsageSnapshot(config,key,fetchImpl ?? ctx.fetch as typeof fetch,params.signal,envKey);
  insights?.observe(key,report);
  return nativeReport(report);
 }};
}
