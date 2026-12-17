import type {UsageLimit,UsageReport} from '@oh-my-pi/pi-ai';
import type {AgentSessionsReport} from './sessions.ts';
import type {SpendRange,SpendReport} from './spend.ts';
import type {QuotaHistory} from './usage-insights.ts';
import {accountProvider,aliasAccountId,usageFreshness,CACHED_QUOTA_CONTEXT,SELF_STATUS_SKIPPED} from './usage.ts';

export const usageTabs=['overview','accounts','budgets','spend','sessions','history','resets'] as const;
export type UsageTab=typeof usageTabs[number];
export type ReportSource='usage'|'sessions'|'current'|SpendRange;
export type DashboardReport=UsageReport|SpendReport|AgentSessionsReport;
interface LocalCacheSummary {
  requests:number;
  cache:{hits:number;misses:number;unknown:number;readTokens:number;readObservations:number;
    writeTokens:number;writeObservations:number;savedUsd?:number;savingsObservations:number};
}
export interface UsageViewContext {
  aliases?:ReadonlyMap<string,string>;
  history?:QuotaHistory;
  localRequests?:LocalCacheSummary;
  liveRefreshNote?:string;
}
export interface DashboardContent {report:DashboardReport;context:UsageViewContext}
export function reportSource(tab:UsageTab,range:SpendRange='30d',current=false):ReportSource {
  return tab==='spend'?range:tab==='sessions'?(current?'current':'sessions'):'usage';
}

type Tone='warning'|'error'|'success'|'muted'|'accent';
export interface DisplayRow {
  cells:string[];
  details:string[];
  tone?:Tone;
  fraction?:number;
}
export interface UsageView {
  title:string;
  stats?:[label:string,value:string,tone?:Tone][];
  headers:string[];
  rows:DisplayRow[];
  notes:string[];
  empty:string;
  section?:{title:string;lines:string[]};
}

const numbers=new Intl.NumberFormat('en-US',{maximumFractionDigits:6});
function count(value?:number):string {
  if(value===undefined)return '—';
  return value>0 && value<.000001?'<0.000001':numbers.format(value);
}
function dollars(value?:number):string {
  return value===undefined?'—':'$'+count(value);
}
function date(value:number|undefined):string {
  return value===undefined?'—':new Date(value).toISOString().slice(5,16).replace('T',' ');
}
const capitalize=(value:string)=>value.charAt(0).toUpperCase()+value.slice(1);
// Gateway labels are already redacted. Keep every untrusted label on one visual line.
function singleLine(value:string) {
  return value.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu,' ');
}

// Group by provider but keep each account's opaque identity and fallback number.
type AccountNames=Map<string,{id:string;provider:string;display:string;aliasable:boolean}>;
export function accountDisplays(report:UsageReport,aliases?:ReadonlyMap<string,string>):AccountNames {
  const accounts:AccountNames=new Map(),counts=new Map<string,number>();
  for(const row of report.limits){
    const id=row.scope.accountId;
    if(!id || accounts.has(id))continue;
    const provider=singleLine(accountProvider(row)),index=(counts.get(provider)??0)+1;
    counts.set(provider,index);
    const name=aliases?.get(id);
    accounts.set(id,{id,provider,display:`${provider} ${index}${name?` · ${name}`:''}`,aliasable:aliasAccountId(id)});
  }
  return accounts;
}
function resetMeaning(row:UsageLimit,now:number):{kind:string;description:string;at?:number}{
  const at=row.window?.resetsAt;
  const rolling=row.window?.resetLabel?.startsWith('oldest'),sliding=row.window?.resetLabel?.startsWith('sliding');
  const freshness=usageFreshness(row,now);
  if(freshness)return {kind:capitalize(freshness),description:'No future reset asserted for this reading.'};
  if(rolling)return {kind:at===undefined?'Rolling · expiry unknown':at<=now?'Rolling · expiry passed':'Rolling · oldest spend',at,
    description:'Only the oldest spend expires at this time. Later spend may keep the cap exceeded; this is not an unblock deadline.'};
  if(sliding)return {kind:at===undefined?'Sliding · edge unknown':at<=now?'Sliding · edge passed':'Sliding minute · bucket edge',at,
    description:'The previous bucket still counts after rollover. The edge is not an unblock deadline.'};
  if(at===undefined)return {kind:'No reset reported',description:'No current reset time is known for this reading.'};
  if(row.scope.tier==='metered')return {kind:'Accounting rollover',at,description:'This rolls over a priced counter; it does not imply quota unblock.'};
  if(row.scope.accountId)return {kind:'Upstream reset',at,description:'Provider-reported reset for one cached window. It does not guarantee route availability.'};
  return {kind:'Fixed reset',at,description:'Gateway-reported window end; other limits can still block a request.'};
}
function quotaRow(row:UsageLimit,now:number,account?:string):DisplayRow {
  const {used,limit,remaining,unit,usedFraction}=row.amount;
  const {resetsAt,resetLabel}=row.window??{};
  const freshness=usageFreshness(row,now);
  const metered=row.scope.tier==='metered';
  const format=unit==='usd'?dollars:count;
  const suffix=unit==='tokens'||unit==='requests'?` ${unit}`:'';
  // The Used column must not repeat the remaining reading, especially on stale rows.
  const measured=unit==='percent' && used===undefined && remaining!==undefined?100-remaining:used;
  const measurement=unit==='percent'?`${count(measured)}%`:
    used===undefined && limit===undefined?'Unknown':`${format(used)} / ${format(limit)}${suffix}`;
  // Upstream totals may be counts even when the denominator happens to be 100.
  const left=remaining??(account && used!==undefined && limit!==undefined?Math.max(0,limit-used):undefined);
  const available=freshness?capitalize(freshness):left!==undefined?`${format(left)}${unit==='percent'?'%':''} left`:
    row.status==='exhausted'?'Exceeded':'Unknown';
  const label=singleLine(row.label.replace(/ \(status\)$/,''));
  const kind=account
    ?capitalize(singleLine(row.window?.label??'Quota').replaceAll('_',' ')).replace(/\b(ai|mcp)\b/gi,word=>word.toUpperCase())
    :metered?'Metered':row.scope.shared?'Key':row.scope.modelId?'Model':'Scoped';
  const timing=freshness?capitalize(freshness):resetLabel?resetMeaning(row,now).kind:date(resetsAt);
  const details=[...(row.notes??[])];
  if(resetsAt!==undefined)details.push(`${freshness?'Last reported time':capitalize(resetLabel??'Reset')}: ${new Date(resetsAt).toISOString()}`);
  if(resetLabel || (resetsAt!==undefined && freshness))details.push(resetMeaning(row,now).description);
  if(metered)details.push('Priced counter on metered routes, not a key-wide allowance.');
  if(!freshness && row.status && row.status!=='unknown')details.push(`Status: ${capitalize(row.status)}`);
  const tone=freshness?'muted':row.status==='exhausted'?'error':row.status==='warning'?'warning':row.status==='ok'?'success':'muted';
  return {cells:[account??label,kind,measurement,available,timing],details,tone,fraction:freshness?undefined:usedFraction};
}

function quotas(report:UsageReport,tab:UsageTab,context:UsageViewContext):UsageView {
  const now=Date.now();
  const live=!report.notes?.includes(SELF_STATUS_SKIPPED);
  const notes=report.notes?.filter(note=>note!==SELF_STATUS_SKIPPED && note!==CACHED_QUOTA_CONTEXT)??[];
  const refresh=context.liveRefreshNote??(live?'Live quota refresh can incur inference charges.':'Live refresh off.');
  const checked=`Checked ${date(report.fetchedAt)} UTC.`;
  if(tab==='history' || tab==='resets'){
    const names=accountDisplays(report,context.aliases);
    return tab==='history'?historyView(report,names,context.history,refresh):resetTimeline(report,names,now,refresh);
  }
  const budgets=report.limits.filter(row=>!row.scope.accountId);
  if(tab==='budgets')return {
    title:'Limits & budgets',headers:['Limit','Scope','Used / cap','Remaining','Reset UTC'],
    rows:budgets.map(row=>quotaRow(row,now)),notes:[`${refresh} ${checked}`,...notes],empty:'No limits or budgets reported for this key.',
  };
  const accounts=accountDisplays(report,context.aliases),leading=new Map<string,{row:DisplayRow;score:number}>();
  const rows:DisplayRow[]=[];
  let windows=0,warnings=0,exhausted=0,unconfirmed=0;
  const overview=tab==='overview';
  for(const row of report.limits){
    const account=row.scope.accountId?accounts.get(row.scope.accountId):undefined;
    if(!account)continue;
    windows++;
    const inactive=usageFreshness(row,now);
    if(inactive)unconfirmed++;
    else if(row.status==='warning')warnings++;
    else if(row.status==='exhausted')exhausted++;
    if(!overview){rows.push(quotaRow(row,now,account.display));continue;}
    const score=inactive?-2:row.amount.usedFraction??-1;
    if(score>(leading.get(account.provider)?.score??-Infinity))leading.set(account.provider,{row:quotaRow(row,now,account.display),score});
  }
  if(overview)for(const {row} of [...leading.values()].sort((a,b)=>b.score-a.score))rows.push(row);
  const status=unconfirmed?`${unconfirmed} stale, expired or unconfirmed. `:'';
  const gateway=budgets.length?` Budgets: ${budgets.length}.`:'';
  return {
    title:overview?'Upstream quotas · highest usage per provider':'Upstream accounts',
    stats:overview?[
      ['Accounts',count(accounts.size)],['Windows',count(windows)],['Warnings',count(warnings),warnings?'warning':'muted'],
      ['Exhausted',count(exhausted),exhausted?'error':'muted'],
    ]:undefined,
    headers:['Provider','Window','Used','Remaining','Reset UTC'],rows,
    notes:[`${refresh} ${checked} ${status}Cached snapshots, not key-wide limits.${gateway}`,
      ...(!overview && context.aliases?['Name an identifiable account locally with /omniroute-usage alias.']:[]),...notes],
    empty:'No upstream account quotas available.',
  };
}

function resetTimeline(report:UsageReport,accounts:AccountNames,now:number,refresh:string):UsageView {
  const timeline=report.limits.map(row=>({row,event:resetMeaning(row,now)}));
  const priority=(at?:number)=>at!==undefined && at>now?at:Infinity;
  timeline.sort((a,b)=>priority(a.event.at)-priority(b.event.at));
  return {
    title:'Reset timeline · UTC',headers:['Limit / account','Window','Status','Reported UTC','Timing'],
    rows:timeline.map(({row,event})=>{
      const {kind,at,description}=event;
      const account=row.scope.accountId?accounts.get(row.scope.accountId):undefined;
      const details=[description,...(row.notes??[])];
      const reported=row.window?.resetsAt;
      if(reported!==undefined)details.push(`${at===undefined?'Last reported time (not projected)':'Reported time'}: ${new Date(reported).toISOString()}`);
      return {cells:[account?.display??singleLine(row.label.replace(/ \(status\)$/,'')),singleLine(row.window?.label??'—'),
        at!==undefined && at<=now?'Passed':'—',date(at),kind],details};
    }),
    notes:[refresh,'Reported window timings, not predicted unblock times.'],empty:'No reset information was reported for this key.',
  };
}

const bars='▁▂▃▄▅▆▇█';
const percent=(fraction:number)=>`${Number((fraction*100).toFixed(2))}%`;
function historyView(report:UsageReport,accounts:AccountNames,history:QuotaHistory|undefined,refresh:string):UsageView {
  const rows:DisplayRow[]=[];
  if(history)for(const row of report.limits){
    const points=history.get(row.id),account=row.scope.accountId?accounts.get(row.scope.accountId):undefined;
    if(!account || !points || points.length<2)continue;
    const last=points[points.length-1];
    rows.push({cells:[account.display,singleLine(row.window?.label??'Quota'),`${points.length} obs`,percent(last.fraction),
      points.map(({fraction})=>bars[Math.min(bars.length-1,Math.floor(fraction*bars.length))]).join('')],
      details:[`${date(points[0].at)} → ${date(last.at)} UTC`,points.map(({fraction,cached})=>`${percent(fraction)}${cached?'*':''}`).join(' → '),
        'Each bar is one observed snapshot; spacing is by observation, not elapsed time. Scale: 0–100% used.',
        ...(points.some(point=>point.cached)?['* Cache reading at local check time; upstream measurement time was not reported.']:[])]});
  }
  return {
    title:'Upstream quota history',headers:['Account','Window','Samples','Latest used','Trend'],rows,
    notes:[refresh,'Recorded cache and upstream snapshots only. Up to 32 per window over 30 days; no interpolation.'],
    empty:history?'Insufficient history: two distinct readings per window are needed.':'Quota history is disabled. Enable OMNIROUTE_USAGE_HISTORY to collect future observations.',
  };
}

function spend(report:SpendReport,local?:UsageViewContext['localRequests']):UsageView {
  const {summary}=report;
  const localNotes:string[]=[];
  if(local?.requests){
    const {cache}=local;
    localNotes.push(`Local session · ${local.requests} retained request${local.requests===1?'':'s'} (up to 50), independent of the gateway range.`,
      `Semantic cache: ${cache.hits} hit, ${cache.misses} miss, ${cache.unknown} unknown.`,
      `Prompt-cache tokens: ${cache.readObservations?count(cache.readTokens):'unknown'} read, ${cache.writeObservations?count(cache.writeTokens):'unknown'} write (observed counters only).`,
      `Reported cache savings: ${cache.savingsObservations?`${dollars(cache.savedUsd)} (${cache.savingsObservations} observations)`:'unknown (not reported)'}; not a bill or extra charge.`);
  }else localNotes.push('No retained request inspections. Cache use and savings are unknown.');
  return {
    title:`Key spend · ${report.range}`,
    stats:[['Billed',dollars(summary.costUsd)],['List price',dollars(summary.listPriceUsd)],['Requests',count(summary.requests)],['Tokens',count(summary.totalTokens)]],
    headers:['Breakdown','Requests','Tokens','Billed','List price'],
    rows:[...report.byProvider,...report.byModel].map(row=>({
      cells:['model' in row?`Model · ${singleLine(row.model)}`:`Provider · ${singleLine(row.provider)}`,count(row.requests),count(row.totalTokens),dollars(row.costUsd),dollars(row.listPriceUsd)],
      details:['model' in row?`Per-model cost · ${singleLine(row.provider??'provider not reported')}`:'Provider subtotal',
        `Input: ${count(row.promptTokens)} · Output: ${count(row.completionTokens)}`,
        ...(row.costUsd===undefined || row.listPriceUsd===undefined?['A dash means cost was not reported, not $0.']:[])],
    })),
    notes:[...report.notes.slice(1),...(report.byModelTruncated?['Only some models are shown.']:[]),
      'Flat-rate subscriptions bill $0. List price is not extra. Unpriced requests can make totals partial.',
      'Provider and model rows overlap; do not add them together.'],
    section:{title:'Local session cache',lines:localNotes},
    empty:'No provider or model breakdown reported.',
  };
}

function sessions(report:AgentSessionsReport):UsageView {
  const {sessions,total}=report;
  const partial=report.incomplete || sessions.some(s=>s.unpricedCount);
  return {
    title:`Gateway sessions · ${sessions.length}${total===undefined?'':` of ${count(total)}`}`,
    headers:['Project / session','Last model','Requests','Tokens','Cost'],
    rows:sessions.map(s=>({
      cells:[s.projectName??s.id,singleLine(s.lastModel??'—'),count(s.requestCount),count(s.tokens?.total),dollars(s.costUsd)],
      details:[`Session: ${s.id}`,`Last seen: ${singleLine(s.lastSeenAt??'—')}`,`Errors: ${count(s.errorCount)} · Unpriced: ${count(s.unpricedCount)}`],
    })),
    notes:[...(partial?['Incomplete results or unpriced requests.']:[]),'Request-time session costs, not key-wide billed totals.'],
    empty:'No attributed sessions found.',
  };
}

export function usageView(report:DashboardReport,tab:UsageTab,context:UsageViewContext={}):UsageView {
  if('limits' in report)return quotas(report,tab,context);
  return 'sessions' in report?sessions(report):spend(report,context.localRequests);
}
