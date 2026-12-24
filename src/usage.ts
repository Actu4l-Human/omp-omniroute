import {createHash,createHmac} from 'node:crypto';
import {quotaFreshnessMs,recordQuota} from './usage-evidence.ts';
import type {UsageProvider,UsageReport,UsageLimit,UsageAmount} from '@oh-my-pi/pi-ai';
const RETRY_AFTER_WINDOW_ID='retry-after';
import {PROVIDER,type Config} from './catalog.ts';
import {getGatewayJson,GatewayError,asRecord,safeLabel} from './gateway.ts';
import {containsCredential,redactCredentials} from './redaction.ts';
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
const fixedDuration=(start:number|undefined,end:number|undefined)=>start!==undefined && end!==undefined && end>start?end-start:undefined;
const pressureReadings=new WeakMap<UsageLimit,{at:number;id:string;threshold?:number}>();
const personalDetails=new WeakMap<UsageLimit,string[]>();
// An absent or malformed cap is not the same as an explicitly uncapped
// reading. Keep this provenance off the manual report and native cache.
const recordedSpend=new WeakSet<UsageLimit>(),uncappedWindows=new WeakSet<UsageLimit>();
export const isUncappedSpend=(row:UsageLimit):boolean=>uncappedWindows.has(row);
const windowSources=new WeakMap<UsageLimit,{kind:'Stored personal'|'Gateway self-status'|'Stored personal + gateway self-status';at?:number;confirmed?:boolean}>();
export function quotaWindowSource(row:UsageLimit){
 return windowSources.get(row);
}
const unpricedModelsLabel='Unpriced models: ';

/** Only personal spend and the primary pricing budget are key-wide spend warnings. */
export function spendPressure(row:UsageLimit):{at:number;id:string;threshold?:number}|undefined {
 return row.scope.shared?pressureReadings.get(row):undefined;
}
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
function mapPersonal(report:Report,personal:Record<string,unknown>,storedAt:number,secrets:readonly (string|undefined)[]):void{
 for(const [key,period] of [['daily','daily'],['weekly','weekly'],['fiveHour','five-hour']] as const){
  const used=numeric(personal[key+'SpentUsd']),limit=numeric(personal[key+'LimitUsd']),resetsAt=reset(personal[key+'ResetAtIso']);
  const exceeded=personal[key+'Exceeded'];
  if(used===undefined && limit===undefined && exceeded!==true)continue;
  // The gateway skips measuring a disabled five-hour window and returns a synthetic zero.
  if(key==='fiveHour' && personal.fiveHourLimitUsd===null && used===0 && exceeded!==true)continue;
  const reason=personal[key+'PricingFailure']===true?'pricing failure':personal[key+'HasUnpricedUsage']===true?'unpriced usage':undefined;
  // Only self-service can confirm the enforcement window for provider-based weekly resets.
  const durationMs=key==='daily'?fixedDuration(reset(personal.dailyWindowStartIso),resetsAt):undefined;
  const row:UsageLimit={id:`personal:${period}`,label:`Personal ${period}`,scope:{provider:PROVIDER,windowId:period,shared:key!=='weekly'},
   window:{id:period,label:period,...(resetsAt!==undefined?{resetsAt}:{}),...(durationMs!==undefined?{durationMs}:{}),...(key==='fiveHour'?{resetLabel:oldestSpend}:{})},
   ...allowance('usd',used,limit,exceeded,reason)};
  const details:string[]=[];
  if(reason==='pricing failure')details.push('Pricing lookup failed; recorded spend may be incomplete.');
  const unpriced=personal[key+'UnpricedModels'];
  if(Array.isArray(unpriced)){
   const names=new Set<string>();
   for(const name of unpriced){
    if(names.size>=20)break;
    if(typeof name!=='string'||name.length>120||containsCredential(name,secrets)
     || !/^[\w][\w.+:-]*(?:\/[\w][\w.+:-]*)*$/.test(name)||/^[a-z]:\//i.test(name))continue;
    names.add(name);
   }
   if(names.size)details.push(`${unpricedModelsLabel}${[...names].join(', ')}.`);
   if(names.size<unpriced.length)details.push('Some unpriced model labels were omitted.');
  }
  if(personal[key+'HasUnpricedUsage']===true)details.push('This window includes requests without pricing.');
  if(personal.unpricedUsagePolicy==='fail_closed')details.push('Pricing policy: fail closed; unpriced requests can block this allowance below the spend cap.');
  if(personal.unpricedUsagePolicy==='count_as_zero')details.push('Pricing policy: count unpriced usage as zero; a pricing lookup failure can still block this allowance.');
  if(details.length){personalDetails.set(row,details);(row.notes??=[]).push(...details);}
  if(personal[key+'LimitUsd']===null && exceeded!==true){
   uncappedWindows.add(row);
   if(key==='daily' && !reason && !(Array.isArray(unpriced) && unpriced.length))recordedSpend.add(row);
  }
  pressureReadings.set(row,{at:storedAt,id:`personal:${period}`});
  windowSources.set(row,{kind:'Stored personal',at:storedAt});
  report.limits.push(row);
 }
}
type Freshness={fetchedAt:number;stale:boolean};
type AccountReading={latest:Freshness;windows:Map<string,{row:UsageLimit;snapshot:Freshness}>;provider:string;unavailable?:string;
 plan?:string;cutoffs?:Record<string,unknown>};
const accountUnavailableReasons:Readonly<Record<string,string>>={connection_lookup_failed:'Connection information could not be read.',
 not_supported:'This provider/account does not support upstream quotas.',fetch_failed:'The provider quota refresh failed.',
 not_available:'The provider did not return quota windows.'};
// Plan can contain arbitrary upstream text, not only plan names. Show known names, never account labels.
const planPattern=/^(?:(?:chatgpt|claude|codex|gemini|github copilot|copilot|google ai|kimi|z\.ai|zai|cursor) )?(?:free|personal|go|plus|pro\+?|pro ?lite|pro ?max|max(?: (?:5x|20x))?|chatgpt ?team|team|teams|business|enterprise|edu|education|individual|standard|premium|advanced|ultra|lite|basic|paid)$/i;
const accountDisplayOnly=new WeakSet<UsageLimit>();
/** Whether a row explains the account instead of measuring a quota window. */
export const isAccountNotice=(row:UsageLimit):boolean=>accountDisplayOnly.has(row);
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
function mapAccounts(readings:Map<string,AccountReading>,snapshots:unknown[],labelText:UsageLabeler,source:string,warning:number,privateParts:Map<number,Set<string>>):void{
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
  const provider=labelText(accountLabel(rawProvider??undefined,'Provider'),'Provider',rawAccount);
  let group=readings.get(account);
  if(!group){group={latest:current,windows:new Map(),provider};readings.set(account,group);}
  const newest=current.fetchedAt>=group.latest.fetchedAt;
  if(newest){
   group.latest=current;
   group.provider=provider;
   const reason=snapshot.reason;
   group.unavailable=snapshot.available===false
    ?typeof reason==='string' && Object.hasOwn(accountUnavailableReasons,reason)?accountUnavailableReasons[reason]:'No upstream quota reading was made available.'
    :undefined;
   if(typeof snapshot.plan==='string' && planPattern.test(snapshot.plan.trim())){
    const label=labelText(snapshot.plan,'',rawAccount);
    if(planPattern.test(label))group.plan=label;
   }
  }
  const cutoffs=asRecord(snapshot.quotaWindowThresholds);
  if(cutoffs)group.cutoffs=cutoffs;
  const quotas=asRecord(snapshot.quotas);if(!quotas || snapshot.available===false)continue;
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
   const cutoff=group.cutoffs && Object.hasOwn(group.cutoffs,name)?numeric(group.cutoffs[name]):undefined;
   group.windows.set(quota,{snapshot:current,row:{id:quota,label:`${provider} ${label} (raw)`,scope:{provider:PROVIDER,accountId:account,windowId:quota},
    window:{id:quota,label,...(resetsAt!==undefined?{resetsAt}:{})},amount,status:status(amount,warning),
    ...(cutoff!==undefined && cutoff<=100?{notes:[`Account cutoff: ${cutoff}% used (gateway override; displayed readings remain raw).`]}:{})}});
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
const windowNotStarted='This fixed window has not started at the time of the sample; current allowance is unconfirmed.';
const weeklyUnconfirmed='Weekly reset not confirmed by self-service; this provider-specific window may differ from key enforcement.';
const budgetContext='Budget rules show priced spend on metered routes, not enforcement. Shadow mode can report exceeded counters without blocking; fail-closed policy can block metered requests for unpriced usage on a personal allowance even below its cap.';
const budgetExceeded='Gateway marked the spend counter exceeded.';
const totalsPrefix='Self-service token and list-price totals: ';
export const CACHED_QUOTA_CONTEXT='Provider quotas are raw cached upstream snapshots, not cutoff-adjusted usable allowance.';
const missingQuotaContext='No provider quota snapshots were returned. omniroute returns them only to keys holding the self:account-quota scope or a management scope.';
// OmniRoute 3.8.54+ key-scoped spend, token totals and limit entries.
function mergeSelfStatus(report:Report,root:Record<string,unknown>,readAt:number,labelText:UsageLabeler,expired:(at:number|undefined)=>boolean):void{
 const usage=asRecord(root.usage);const cost=asRecord(usage?.cost);const tokens=asRecord(usage?.tokens);
 const usedUsd=numeric(cost?.usedUsd),limitUsd=numeric(cost?.limitUsd);
 const period=cost?.period==='daily'||cost?.period==='weekly'||cost?.period==='monthly'?cost.period:undefined;
 const warning=numeric(cost?.warningThreshold),threshold=warning!==undefined && warning<=1?warning:undefined;
 const generatedAt=reset(root.generatedAt),at=generatedAt??readAt;
 const source={kind:'Gateway self-status' as const,at:generatedAt,
  confirmed:(root.generatedAt==null || generatedAt!==undefined && generatedAt<=readAt) && at>report.fetchedAt-quotaFreshnessMs};
 if(!source.confirmed)report.notes.push('Self-status freshness unconfirmed: the gateway sample time is invalid, in the future, or too old.');
 const hasPrimaryAmount=limitUsd!==undefined && limitUsd>0;
 let spend:UsageLimit|undefined;
 let primary:UsageLimit|undefined;
 let primaryPeriod=period;
 if(usedUsd!==undefined || limitUsd!==undefined || cost?.exceeded===true){
  const resetsAt=reset(cost?.resetAt),windowId=`status-${period??'cost'}`;
  const label=period?`${period[0].toUpperCase()}${period.slice(1)} spend`:'Spend';
  spend={id:`status:${period??'cost'}`,label,scope:{provider:PROVIDER,windowId,shared:true,tier:'metered'},
   window:{id:windowId,label:period??'spend',...(resetsAt!==undefined?{resetsAt}:{})},...allowance('usd',usedUsd,limitUsd,cost?.exceeded)};
  if(cost?.limitUsd===null && cost.exceeded!==true){
   uncappedWindows.add(spend);
   if(period && cost.currency==='USD' && (cost.unpricedRequests===undefined || numeric(cost.unpricedRequests)===0))recordedSpend.add(spend);
  }
  windowSources.set(spend,source);report.limits.push(spend);
 }
 const seen=new Set<string>();
 let hasBudgetRules=false;
 for(const entry of Array.isArray(root.limits)?root.limits:[]){
  const l=asRecord(entry);if(!l||typeof l.id!=='string'||!l.id.length||l.id.length>256||seen.has(l.id))continue;
  if(l.window!=null && typeof l.window!=='string')continue;
  const budgetRule=l.source==='budget_rule',used=numeric(l.used),limit=numeric(l.limit);
  const window=l.window==='daily'||l.window==='weekly'||l.window==='monthly'||(budgetRule && l.window==='total')||(!budgetRule && l.window==='minute')?l.window:undefined;
  const resetsAt=budgetRule && (!window || window==='total')?undefined:reset(l.resetAt);
  const periodStartAt=reset(l.periodStartAt);
  const premature=window!==undefined && window!=='minute' && window!=='total' && periodStartAt!==undefined && periodStartAt>at;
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
   const row:UsageLimit={id,label:`${label} (status)`,scope:{provider:PROVIDER,windowId:id,shared:false,tier:'metered'},
    window:{id,label,...(resetsAt!==undefined?{resetsAt}:{})},...reading};
   windowSources.set(row,source);report.limits.push(row);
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
  if(duplicate!==spend && (!source.confirmed || premature))duplicate=undefined;
  if(duplicate){
   const amount=duplicate.amount;
   if(rollover && priorReset>resetsAt)continue;
   const weekly=l.source==='usage_limit' && window==='weekly';
   if(weekly)duplicate.scope.shared=true;
   if(weekly || rollover || duplicate===spend)windowSources.set(duplicate,source);
   if(weekly || rollover)pressureReadings.set(duplicate,{at,id:`personal:${window}`});
   const durationMs=duplicate!==spend?fixedDuration(periodStartAt,resetsAt):undefined;
   if(rollover || (weekly && (priorReset!==resetsAt || amount.used!==used || amount.limit!==limit ||
    (l.exceeded===false && duplicate.status==='exhausted')))){
    if(priorReset!==resetsAt)personalDetails.delete(duplicate);
    duplicate.window={id:window,label:window,...(resetsAt!==undefined?{resetsAt}:{}),...(durationMs!==undefined?{durationMs}:{})};
    delete duplicate.notes;
    // Recover the configured weekly cap only when it rounds to the reported value.
    const cap=weekly && amount.limit!==undefined && Number(amount.limit.toFixed(6))===limit?amount.limit:limit;
    Object.assign(duplicate,allowance(unit,used,cap,l.exceeded));
    if(cap!==undefined || l.exceeded===true){recordedSpend.delete(duplicate);uncappedWindows.delete(duplicate);}
    continue;
   }
   if(duplicate.window){
    if(duplicate.window.resetsAt===undefined && resetsAt!==undefined)duplicate.window.resetsAt=resetsAt;
    if(durationMs!==undefined && duplicate.window.resetsAt===resetsAt)duplicate.window.durationMs=durationMs;
   }
   // usage.cost has no enforcement flag. The primary budget can allow exact
   // equality or block below its cap because of unpriced requests.
   if(duplicate===spend && typeof l.exceeded==='boolean'){
    delete duplicate.notes;
    Object.assign(duplicate,allowance(unit,used??amount.used,limit??amount.limit,l.exceeded));
    if(duplicate.amount.limit!==undefined || l.exceeded===true){recordedSpend.delete(duplicate);uncappedWindows.delete(duplicate);}
    continue;
   }
   if(amount.used===undefined || amount.limit===undefined || (l.exceeded===true && duplicate.status!=='exhausted')){
    const merged=allowance(unit,amount.used??used,amount.limit??limit,duplicate.status==='exhausted'?true:l.exceeded);
    if(amount.used===undefined && amount.limit===undefined)windowSources.set(duplicate,source);
    else windowSources.set(duplicate,{...source,kind:'Stored personal + gateway self-status'});
    if(duplicate.status!=='exhausted')delete duplicate.notes;
    duplicate.amount=merged.amount;duplicate.status=merged.status;duplicate.notes??=merged.notes;
    if(merged.amount.limit!==undefined || merged.status==='exhausted'){recordedSpend.delete(duplicate);uncappedWindows.delete(duplicate);}
   }
   continue;
  }
  const parts=[sourceLabel??'Limit'];
  if(window)parts.push(window);
  if(unit==='tokens'||unit==='requests')parts.push(l.tokenMetric==='input'||l.tokenMetric==='output'?`${l.tokenMetric} ${unit}`:unit);
  const value=scope?.type==='provider'||scope?.type==='model'?labelText(scope.value,''):'';
  if(value)parts.push(`[${value}]`);
  const id='status:'+opaqueId('quota','status',l.id),label=parts.join(' ');
  const durationMs=global && window!==undefined && window!=='minute' && l.source!=='budget'?fixedDuration(periodStartAt,resetsAt):undefined;
  const row:UsageLimit={id,label:`${label} (status)`,scope:{provider:PROVIDER,windowId:id,shared:global,...(l.source==='budget'?{tier:'metered'}:{}),...(scope?.type==='model' && value?{modelId:value}:{})},
   window:{id,label,...(resetsAt!==undefined?{resetsAt}:{}),...(durationMs!==undefined?{durationMs}:{}),...(window==='minute'?{resetLabel:minuteBucket}:{})},...allowance(unit,used,limit,l.exceeded)};
  if(global && unit==='usd' && l.source==='usage_limit' && (window==='daily'||window==='weekly'))pressureReadings.set(row,{at,id:`personal:${window}`});
  if(global && unit==='usd' && l.source==='budget' && l.id==='budget' && window!=='minute' && !expired(resetsAt)){
   primary=row;primaryPeriod=window;
  }
  if(window==='minute')(row.notes??=[]).push('Sliding minute quota: the previous bucket still counts after rollover. The bucket edge is not an unblock deadline.');
  if(premature){row.scope.shared=false;(row.notes??=[]).push(windowNotStarted);}
  if(l.limit===null && l.exceeded!==true && sourceLabel!==undefined)uncappedWindows.add(row);
  windowSources.set(row,source);report.limits.push(row);
 }
 const primaryBudget=primary??(hasPrimaryAmount?spend:undefined);
 if(primaryBudget){
  const usableThreshold=primaryPeriod===period?threshold:undefined;
  pressureReadings.set(primaryBudget,{at,id:`primary:${primaryPeriod??'spend'}`,threshold:usableThreshold});
  if(usableThreshold!==undefined){
   if(primaryBudget.status==='ok'||primaryBudget.status==='warning')primaryBudget.status=status(primaryBudget.amount,usableThreshold);
   (primaryBudget.notes??=[]).push(`Primary budget warning threshold: ${Number((usableThreshold*100).toFixed(2))}% used.`);
  }
 }
 if(hasBudgetRules)report.notes.push(budgetContext);
 const parts:string[]=[];
 if(tokens)for(const [key,label] of [['inputTokens','input'],['outputTokens','output'],['cacheReadTokens','cache read'],['cacheCreationTokens','cache write'],['reasoningTokens','reasoning'],['totalTokens','total tokens']] as const){const v=numeric(tokens[key]);if(v!==undefined)parts.push(`${label}: ${v}`);}
 const listPriceUsd=numeric(cost?.listPriceUsd),unpriced=numeric(cost?.unpricedRequests);
 if(listPriceUsd!==undefined)parts.push(`list-price: ${listPriceUsd}`);
 if(unpriced)parts.push(`partial list-price: ${unpriced} unpriced request${unpriced===1?'':'s'}`);
 // OmniRoute 3.8.56+ /v1/me/status returns usage.daily and usage.weekly summaries (with listPriceUsd).
 for(const period of ['daily','weekly'] as const){
  const windowData=asRecord(usage?.[period]);
  if(!windowData)continue;
  const winCost=numeric(windowData.costUsd),winList=numeric(windowData.listPriceUsd),winUnpriced=numeric(windowData.unpricedRequests);
  if(winCost!==undefined){
   const existing=report.limits.find(row=>row.id===`status:${period}` || row.id===`personal:${period}`);
   if(!existing){
    const windowId=`status-${period}`,label=`${period[0].toUpperCase()}${period.slice(1)} spend`;
    const row:UsageLimit={id:`status:${period}`,label,scope:{provider:PROVIDER,windowId,shared:true,tier:'metered'},
     window:{id:windowId,label:period},...allowance('usd',winCost,undefined,undefined),
     ...(winList!==undefined?{notes:[`List-price total: $${winList}.`]}:{})};
    uncappedWindows.add(row);
    if(winUnpriced===undefined || winUnpriced===0)recordedSpend.add(row);
    windowSources.set(row,source);
    report.limits.push(row);
   }else if(existing.amount.used===undefined){
    const merged=allowance('usd',winCost,existing.amount.limit,existing.status==='exhausted'?true:undefined);
    existing.amount=merged.amount;existing.status=merged.status;
    if(winList!==undefined)(existing.notes??=[]).push(`List-price total: $${winList}.`);
   }else if(winList!==undefined && !existing.notes?.some(n=>n.startsWith('List-price total:'))){
    (existing.notes??=[]).push(`List-price total: $${winList}.`);
   }
  }
  if(winList!==undefined)parts.push(`${period} list-price: ${winList}`);
  if(winUnpriced)parts.push(`${period} partial list-price: ${winUnpriced} unpriced request${winUnpriced===1?'':'s'}`);
 }
 if(parts.length)report.notes.push(totalsPrefix+parts.join(', '));
}
export async function fetchUsageSnapshot(config:Config,key:string|undefined,fetchImpl:typeof fetch=fetch,signal?:AbortSignal,envKey?:string,mode?:'live'|'stored'):Promise<UsageReport>{
 async function probe(endpoint:'usage'|'meStatus'):Promise<{data:Record<string,unknown>;at:number;error?:undefined}|{data?:undefined;at?:undefined;error:string}>{
  const legacy=endpoint==='usage',name=legacy?'omniroute usage':'omniroute self-service status';
  const permission=legacy?'allowUsageCommand permission':'self:usage scope';
  try{
   const data=asRecord((await getGatewayJson(config,endpoint,key,fetchImpl,signal)).payload);
   if(data?.allowed===false)return {error:`${name} request was refused; check the key and ${permission}`};
   if(!data || data.error || (legacy && data.allowed!==true))return {error:`${name} response has an invalid shape`};
   return {data,at:Date.now()};
  }catch(error){
   if(!(error instanceof GatewayError) || error.code==='cancelled' || error.code==='config')throw error;
   if(error.status===401)return {error:'omniroute usage authentication failed (HTTP 401); check your API key'};
   if(error.status===403)return {error:`${name} requires ${permission} for this API key (HTTP 403); ask your gateway administrator to enable it if desired`};
   return {error:`${name} unavailable: ${error.message.replace(/^OmniRoute\b/,'omniroute')}`};
  }
 }
 // These permissions are independent. Neither a refusal nor a missing proxy
 // route on one endpoint should hide measurements from the other.
 const live=mode===undefined?config.liveQuotaRefresh===true:mode==='live';
 // Legacy usage has no generation time. Anchor ordering and freshness to
 // dispatch; a slow reply is not evidence of a more recent sample.
 const storedAt=Date.now();
 const [legacy,self]=await Promise.all([probe('usage'),live?probe('meStatus'):undefined]);
 if(signal?.aborted)throw new GatewayError('omniroute request cancelled','cancelled');
 const report:Report={provider:PROVIDER,fetchedAt:Date.now(),limits:[],notes:[]};
 const secrets=[key,envKey],readings=new Map<string,AccountReading>(),privateParts=new Map<number,Set<string>>();
 const labelText:UsageLabeler=(value,fallback,privateId)=>{
  if(typeof value!=='string')return fallback;
  // Real identifiers can be embedded in labels; a one-letter fixture or ID
  // is not leaked merely by occurring inside an unrelated provider name.
  const withId=privateId && (privateId.length>=8 || value.trim()===privateId.trim());
  return safeLabel(redactCredentials(value,withId?[...secrets,privateId]:secrets),fallback);
 };
 const warning=config.quotaWarningPercent/100;
 const personal=asRecord(legacy.data?.personal);
 if(personal)mapPersonal(report,personal,storedAt,secrets);
 const weekly=report.limits.find(row=>row.id==='personal:weekly');
 const providers=legacy.data?.providers,provider=legacy.data?.provider;
 mapAccounts(readings,Array.isArray(providers)&&providers.length?providers:provider?[provider]:[],labelText,'usage',warning,privateParts);
 if(self?.data){
  const accounts=self.data.accountQuotas,account=self.data.accountQuota;
  mapAccounts(readings,Array.isArray(accounts)&&accounts.length?accounts:account?[account]:[],labelText,'meStatus',warning,privateParts);
 }
 const personalCount=report.limits.length;
 for(const [accountId,{latest,windows,plan,unavailable,provider:label}] of readings){
  const accountNotes=[...(plan?[`Plan: ${plan}.`]:[]),...(unavailable?[unavailable]:[])];
  if(!windows.size){
   if(!accountNotes.length)continue;
   const id=opaqueId('quota',accountId,null);
   const name=/^[\w .+-]{1,60}$/.test(label)?label:'Provider';
   const row:UsageLimit={id,label:`${name} Quota (raw)`,scope:{provider:PROVIDER,accountId,windowId:id},
    window:{id,label:'Quota'},amount:{unit:'unknown'},status:'unknown',notes:accountNotes};
   accountDisplayOnly.add(row);
   report.limits.push(row);
  }
  for(const {row,snapshot} of windows.values()){
   if(snapshot!==latest)(row.notes??=[]).push(accountUnconfirmed);
   if(snapshot.stale || latest.stale)(row.notes??=[]).push(accountStale);
   if(accountNotes.length)(row.notes??=[]).push(...accountNotes);
   if(snapshot.fetchedAt<=report.fetchedAt)upstreamSampleTimes.set(row,Number.isFinite(snapshot.fetchedAt)?snapshot.fetchedAt:null);
   report.limits.push(row);
  }
 }
 const hasAccounts=report.limits.length>personalCount;
 const hasReadings=hasAccounts && report.limits.some(row=>row.scope.accountId && !isAccountNotice(row));
 const expired=(at:number|undefined)=>at!==undefined && at<=report.fetchedAt;
 if(self?.data)mergeSelfStatus(report,self.data,self.at,labelText,expired);
 if(weekly && !weekly.scope.shared)(weekly.notes??=[]).push(weeklyUnconfirmed);
 for(const row of report.limits){
  const details=personalDetails.get(row);
  if(details && !row.notes?.includes(details[0]))(row.notes??=[]).push(...details);
  // Neither a sliding bucket edge nor the oldest rolling charge ends a fixed window.
  if(row.window?.resetLabel===minuteBucket || row.window?.resetLabel===oldestSpend || !expired(row.window?.resetsAt))continue;
  row.scope.shared=false;
  if(row.window)delete row.window.durationMs;
  (row.notes??=[]).push(windowExpired);
 }
 const usable=report.limits.length>0 || report.notes.length>0;
 const statusNote=self?self.error:SELF_STATUS_SKIPPED;
 if(legacy.error && !usable)throw new Error(statusNote && statusNote!==legacy.error?`${legacy.error}; ${statusNote}`:legacy.error);
 if(legacy.error)report.notes.push(legacy.error);
 if(statusNote)report.notes.push(statusNote);
 if(hasReadings)report.notes.push(CACHED_QUOTA_CONTEXT);
 else if(!hasAccounts && legacy.data)report.notes.push(missingQuotaContext);
 if(!usable)report.notes.push('No usable usage data is available; this does not mean zero usage.');
 if(privateParts.size)privateAccountParts.set(report,privateParts);
 if(key){
  const id=asRecord(self?.data?.apiKey)?.id;
  if(config.usageIdentity && typeof id==='string' && id.length<=256 && id.trim() && !containsCredential(id,secrets)){
   const token=createHmac('sha256',key.trim()).update(JSON.stringify([config.baseUrl,'account',id])).digest('hex');
   report.metadata={accountId:`Key ${token.slice(0,16)}`};
  }
  recordQuota(report,config.baseUrl,key,legacy.data,self?.data,storedAt,self?.at,envKey);
 }
 return report;
}
function accountLabel(value:string|undefined,fallback:string):string{
 // Bidi controls can make an untrusted label impersonate another provider.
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
 if(row.notes?.includes(accountUnconfirmed) || row.notes?.includes(weeklyUnconfirmed) || row.notes?.includes(windowNotStarted))return 'unconfirmed';
 const source=windowSources.get(row);
 if(source?.confirmed===false)return 'unconfirmed';
 if(now!==undefined && source?.at!==undefined && source.at<=now-quotaFreshnessMs)return 'stale';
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

export type FooterClass='5h'|'daily'|'7d';

/** Match the OMP footer's classes, without assigning a duration to unclassified limits. */
export function quotaFooterClass(row:UsageLimit):FooterClass|undefined{
 if(!row.scope.shared || row.scope.tier || row.scope.modelId || row.scope.accountId || row.amount.usedFraction===undefined)return;
 const {windowId}=row.scope,{durationMs,resetLabel}=row.window??{};
 if(resetLabel===oldestSpend || windowId==='5h')return '5h';
 if(windowId==='daily' || windowId==='24h' || windowId==='1d')return 'daily';
 if(windowId==='7d')return '7d';
 if(durationMs===undefined)return;
 if(Math.abs(durationMs-5*3_600_000)<=60_000)return '5h';
 if(Math.abs(durationMs-86_400_000)<=60_000)return 'daily';
 if(Math.abs(durationMs-7*86_400_000)<=60_000)return '7d';
}
export function tightestQuotaWindows(report:UsageReport,now=Date.now()):Map<FooterClass,UsageLimit>{
 const leading=new Map<FooterClass,UsageLimit>();
 for(const row of report.limits){
  if(usageFreshness(row,now))continue;
  const slot=quotaFooterClass(row);
  if(!slot)continue;
  const previous=leading.get(slot);
  if(!previous || previous.amount.usedFraction!<row.amount.usedFraction!)leading.set(slot,row);
 }
 return leading;
}

// OMP binds exhausted windows and schedules resets across a report, without
// separating upstream accounts or provider/model scopes. Keep only key-wide
// limits actionable and render the other measurements as informational notes.
function nativeReport(report:UsageReport):UsageReport{
 const accounts=new Set<string>(),accountStates:Counts={},scopedStates:Counts={};
 const examples:Partial<Record<'exhausted'|'warning',UsageLimit>>={};
 const amounts:UsageLimit[]=[];
 let windows=0,budgets=0,scoped=0,flaggedBudgetCounters=0,accountNotices=0;
 const leading=new Set(tightestQuotaWindows(report,report.fetchedAt).values());
 const eligible:UsageLimit[]=[];
 for(const row of report.limits){
  const freshness=usageFreshness(row,report.fetchedAt);
  // OMP schedules by timestamp alone. Later charges can still exhaust the
  // five-hour cap after the oldest expires, just as a minute bucket can carry over.
  if(row.window?.resetLabel===minuteBucket || row.window?.resetLabel===oldestSpend)delete row.window.resetsAt;
  // An accounting rollover is not a quota reset. Even a global budget
  // only gates metered routes, never an eligible flat-rate subscription.
  const metered=row.scope.tier==='metered',uncapped=row.amount.limit===undefined && row.status!=='exhausted';
  // OMP infers a fraction from used / limit even if we omit usedFraction.
  const uncertain=row.status==='unknown' && row.amount.used!==undefined && row.amount.limit!==undefined;
  if(row.scope.shared && !metered && !uncapped && !uncertain && !freshness){
   // Native reports can be cached by OMP. Keep identifiable model examples
   // in the explicitly requested dashboard, not the native quota cache.
   if(row.notes && personalDetails.has(row))row.notes=row.notes.filter(note=>!note.startsWith(unpricedModelsLabel));
   // OMP recognizes the duration independently of the expiry. This is a real
   // rolling five-hour cap; the oldest charge expiring does not reset the cap.
   if(row.window?.resetLabel===oldestSpend)row.window.durationMs=5*60*60*1000;
   eligible.push(row);
   continue;
  }
  const state=freshness??row.status??'unknown';
  const used=row.amount.used;
  // Native used-only amounts are text, never quotas. No window: OMP can
  // otherwise bind a longer exhausted window to the counter. OMP displays
  // USD to two decimals, so don't turn real sub-cent spend into "$0.00".
  if(uncapped && !freshness && row.window?.resetsAt!==undefined && recordedSpend.has(row) &&
   used!==undefined && (used===0 || used>=.005)){
   amounts.push({id:`recorded:${row.id}`,label:metered?`${row.label} (metered)`:'Personal daily spend',
    scope:{provider:PROVIDER,shared:false,windowId:row.window.label},amount:{unit:'usd',used},status:'unknown'});
   continue;
  }
  const account=row.scope.accountId;
  if(account){
   accounts.add(account);
   if(isAccountNotice(row)){accountNotices++;continue;}
   windows++;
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
 }
 // OMP takes the first candidate in each class. Keep all original actionable
 // rows and preserve stable tie order; only the per-class winner goes first.
 report.limits=leading.size?eligible.filter(row=>leading.has(row)).concat(eligible.filter(row=>!leading.has(row))):eligible;
 const notes:string[]=[];
 const refusals:string[]=[];
 if(windows||accountNotices)notes.push('Raw: '+[...readingStates(accountStates,true,examples),
  counted(accounts.size,'upstream account'),counted(windows,'cached window'),
  ...(accountNotices?[`${accountNotices} without quota readings`]:[])].join(', '));
 if(amounts.length){
  report.limits.push(...amounts);
  if(amounts.length>1)notes.push('Recorded spend periods can overlap; do not add them.');
 }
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
  }else if(/^Live quota refresh withheld:|^Self-status freshness unconfirmed:| permission| scope for this API key|authentication failed|unavailable:|refused|invalid shape/.test(note))refusals.push(note);
  else notes.push(note);
 }
 if(windows||accountNotices||budgets||scoped||totals||amounts.length){
  // The terminal truncates the joined notes to one line. Keep the shortcut visible.
  notes.unshift('/omniroute usage');
  notes.push('Informational only, not key-wide headroom or resets.');
 }
 report.notes=[...refusals,...notes];
 return report;
}
const liveRefreshIntervalMs=5*60_000;
const keyScopeHeader=(headers:Record<string,string>):boolean=>{
 const scope=(headers['x-omniroute-rate-limit-scope']??headers['x-omniroute-limit-scope']??'').trim().toLowerCase();
 return scope==='key' || scope==='api_key';
};
const parseResetMs=(raw:string|undefined,now:number):number|undefined=>{
 if(!raw)return;
 const trimmed=raw.trim();
 if(/^\d{1,6}$/.test(trimmed)){
  const secs=Number(trimmed);
  if(secs>0 && secs<=86400*31)return now+secs*1000;
 }
 if(/^\d{10}$/.test(trimmed)){
  const ts=Number(trimmed)*1000;
  if(ts>now && ts<=now+86400*366*1000)return ts;
 }
 const iso=reset(trimmed);
 if(iso!==undefined && iso>now)return iso;
};

/** Parse strictly key-scoped OmniRoute rate-limit headers. Upstream account headers (x-codex-*, anthropic-ratelimit-*) are never misattributed as key-wide blocks. */
export function parseOmniRouteRateLimitHeaders(headers:Record<string,string>,now=Date.now(),context?:{responseStatus?:number}):UsageReport|null {
 const normalized:Record<string,string>=Object.create(null);
 for(const [k,v] of Object.entries(headers))if(typeof v==='string')normalized[k.toLowerCase()]=v;
 const limits:UsageLimit[]=[];
 const scoped=keyScopeHeader(normalized);
 const specs:[string,string,UsageAmount['unit'],string,string,string,boolean][]=[
  ['key-requests','Key requests','requests','x-omniroute-key-ratelimit-requests-limit','x-omniroute-key-ratelimit-requests-remaining','x-omniroute-key-ratelimit-requests-reset',true],
  ['key-tokens','Key tokens','tokens','x-omniroute-key-ratelimit-tokens-limit','x-omniroute-key-ratelimit-tokens-remaining','x-omniroute-key-ratelimit-tokens-reset',true],
  ['key-requests','Key requests','requests','x-ratelimit-limit-requests','x-ratelimit-remaining-requests','x-ratelimit-reset-requests',scoped],
  ['key-tokens','Key tokens','tokens','x-ratelimit-limit-tokens','x-ratelimit-remaining-tokens','x-ratelimit-reset-tokens',scoped],
 ];
 const seen=new Set<string>();
 for(const [id,label,unit,limitKey,remKey,resetKey,allowed] of specs){
  if(!allowed || seen.has(id))continue;
  const limit=numeric(normalized[limitKey]),remaining=numeric(normalized[remKey]);
  if(limit===undefined || remaining===undefined || limit<=0 || remaining>limit)continue;
  seen.add(id);
  const used=limit-remaining,resetsAt=parseResetMs(normalized[resetKey],now);
  const amount:UsageAmount={unit,used,limit,remaining,usedFraction:usedFraction(used,limit),remainingFraction:remaining/limit};
  limits.push({id:`header:${id}`,label,scope:{provider:PROVIDER,windowId:id,shared:true},
   window:{id,label,...(resetsAt!==undefined?{resetsAt}:{})},amount,status:status(amount)});
 }
 if(!limits.length && scoped && context?.responseStatus===429){
  const retry=normalized['retry-after'];
  if(retry && /^\d{1,5}$/.test(retry.trim())){
   const wait=Number(retry.trim());
   if(wait>0 && wait<=86400){
    limits.push({
     id:`header:${RETRY_AFTER_WINDOW_ID}`,label:'Key rate limit',
     scope:{provider:PROVIDER,windowId:RETRY_AFTER_WINDOW_ID,shared:true},
     window:{id:RETRY_AFTER_WINDOW_ID,label:'retry-after',resetsAt:now+wait*1000},
     amount:{unit:'requests',usedFraction:1,remainingFraction:0},status:'exhausted',
    });
   }
  }
 }
 if(!limits.length)return null;
 return {provider:PROVIDER,fetchedAt:now,limits,notes:['Key-scoped rate-limit headers from gateway response.']};
}

function attachModelShares(limits:UsageLimit[],shares:readonly UsageLimit[]):UsageLimit[] {
 if(!shares.length)return limits;
 const result=limits.slice();
 const periodForRange=(id:string)=>id.includes(':1d:')?'daily':id.includes(':7d:')?'weekly':undefined;
 for(const share of shares){
  if(!share.modelUsages?.length)continue;
  const period=periodForRange(share.id);
  const unit=share.amount.unit;
  // Attach natively to a matching key-wide limit row when period and unit align,
  // avoiding synthetic extra UsageLimit rows alongside existing caps.
  const targetIndex=period?result.findIndex(row=>!row.modelUsages && row.amount.unit===unit &&
   (row.window?.id===period || row.window?.label===period || row.scope.windowId===period || row.scope.windowId===`status-${period}`)): -1;
  if(targetIndex>=0){
   result[targetIndex]={...result[targetIndex],modelUsages:share.modelUsages};
  }else{
   result.push(share);
  }
 }
 return result;
}

function mergePreviousFallback(result:UsageReport,previous:UsageReport|undefined,now:number):void {
 if(!previous || previous.provider!==PROVIDER || now-previous.fetchedAt>=quotaFreshnessMs)return;
 const notes=result.notes??[];
 const legacyTransient=notes.some(n=>n.startsWith('omniroute usage unavailable:'));
 const statusTransient=notes.some(n=>n.startsWith('omniroute self-service status unavailable:'));
 if(!legacyTransient && !statusTransient)return;
 const existingIds=new Set(result.limits.map(row=>row.id));
 let carried=0;
 for(const prior of previous.limits){
  if(existingIds.has(prior.id) || !prior.scope.shared)continue;
  if(prior.window?.resetsAt!==undefined && prior.window.resetsAt<=now)continue;
  const fromLegacy=prior.id.startsWith('personal:');
  const fromStatus=prior.id.startsWith('status:');
  if((legacyTransient && fromLegacy) || (statusTransient && fromStatus)){
   result.limits.push(prior);
   existingIds.add(prior.id);
   carried++;
  }
 }
 if(carried>0)(result.notes??=[]).push('Retained fresh prior readings from cached report after a transient secondary probe failure.');
}

export function createUsageProvider(config:Config,fetchImpl?:typeof fetch,envKey?:string,insights?:UsageInsights,guard?:(key:string)=>string|undefined):UsageProvider{
 const live=config.liveQuotaRefresh===true;
 // Stored and live reports and differing warning percentages cannot share a native cache.
 const shares=config.usageShares;
 const usesRequestKey=config.usageScope==='request';
 const cacheVersion=3626+2*(config.quotaWarningPercent-1)+Number(live)+200*Number(usesRequestKey)+400*Number(config.usageIdentity)+800*Number(shares);
 return {id:PROVIDER,cacheVersion,usesRequestKey,retainLastGoodOnFailure:false,validatesCredentials:false,
 ...(live?{onDemandOnly:true,minRefreshIntervalMs:liveRefreshIntervalMs,failureBackoffMs:liveRefreshIntervalMs}:{}),
 supports:params=>params.provider===PROVIDER && params.credential.type==='api_key',
 parseRateLimitHeaders:parseOmniRouteRateLimitHeaders,
 fetchUsage:async(params,ctx)=>{
  const key=params.credential.apiKey;
  const blocked=live && key && guard?.(key.trim());
  const report=await fetchUsageSnapshot(config,key,fetchImpl ?? ctx.fetch as typeof fetch,params.signal,envKey,live && !blocked?'live':'stored');
  if(blocked)(report.notes??=[]).unshift(`Live quota refresh withheld: ${blocked}`);
  // The transport trims bearer padding; the widget and manual commands do too.
  if(key)insights?.observe(key.trim(),report);
  const result=nativeReport(report);
  mergePreviousFallback(result,ctx.previousReport,result.fetchedAt);
  if(shares && key && insights)result.limits=attachModelShares(result.limits,insights.modelShares(key.trim()));
  return result;
 }};
}
