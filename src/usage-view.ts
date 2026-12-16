import type {UsageLimit,UsageReport} from '@oh-my-pi/pi-ai';
import type {AgentSessionsReport} from './sessions.ts';
import type {SpendRange,SpendReport} from './spend.ts';
import {accountProvider,usageFreshness,CACHED_QUOTA_CONTEXT,SELF_STATUS_SKIPPED} from './usage.ts';

export const usageTabs=['overview','accounts','budgets','spend','sessions'] as const;
export type UsageTab=typeof usageTabs[number];
export type ReportSource='usage'|'sessions'|'current'|SpendRange;
export type DashboardReport=UsageReport|SpendReport|AgentSessionsReport;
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

// A cached fixed window can expire between tab selections. Rolling charge
// expiries and sliding bucket edges aren't fixed resets.
function windowState(row:UsageLimit,now:number) {
  const {resetsAt,resetLabel}=row.window??{};
  return !resetLabel && resetsAt!==undefined && resetsAt<=now?'expired':usageFreshness(row);
}
function quotaRow(row:UsageLimit,now:number,account?:string):DisplayRow {
  const {used,limit,remaining,unit,usedFraction}=row.amount;
  const {resetsAt,resetLabel}=row.window??{};
  const freshness=windowState(row,now);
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
  const timing=resetLabel?(resetLabel.startsWith('oldest')?'Rolling':'Sliding'):date(resetsAt);
  const details=[...(row.notes??[])];
  if(resetsAt!==undefined)details.push(`${capitalize(resetLabel??'Reset')}: ${new Date(resetsAt).toISOString()}`);
  if(metered)details.push('Priced counter on metered routes, not a key-wide allowance.');
  if(!freshness && row.status && row.status!=='unknown')details.push(`Status: ${capitalize(row.status)}`);
  const tone=freshness?'muted':row.status==='exhausted'?'error':row.status==='warning'?'warning':row.status==='ok'?'success':'muted';
  return {cells:[account??label,kind,measurement,available,timing],details,tone,fraction:freshness?undefined:usedFraction};
}

function quotas(report:UsageReport,tab:UsageTab):UsageView {
  const now=Date.now();
  const live=!report.notes?.includes(SELF_STATUS_SKIPPED);
  const notes=report.notes?.filter(note=>note!==SELF_STATUS_SKIPPED && note!==CACHED_QUOTA_CONTEXT)??[];
  const refresh=live?'Live quota refresh can incur inference charges.':'Live refresh off.';
  const checked=`Checked ${date(report.fetchedAt)} UTC.`;
  const budgets=report.limits.filter(row=>!row.scope.accountId);
  if(tab==='budgets')return {
    title:'Limits & budgets',headers:['Limit','Scope','Used / cap','Remaining','Reset UTC'],
    rows:budgets.map(row=>quotaRow(row,now)),notes:[`${refresh} ${checked}`,...notes],empty:'No limits or budgets reported for this key.',
  };
  const groups=new Map<string,Map<string,UsageLimit[]>>();
  for(const row of report.limits){
    const id=row.scope.accountId;
    if(!id)continue;
    const name=singleLine(accountProvider(row));
    let accounts=groups.get(name);
    if(!accounts){accounts=new Map();groups.set(name,accounts);}
    const windows=accounts.get(id);
    if(windows)windows.push(row);
    else accounts.set(id,[row]);
  }
  const rows:DisplayRow[]=[];
  let accounts=0,windows=0,warnings=0,exhausted=0,unconfirmed=0;
  const overview=tab==='overview';
  for(const [name,group] of groups){
    let index=0,highest=-Infinity,leading:UsageLimit|undefined,leader='';
    for(const readings of group.values()){
      const label=group.size>1?`${name} ${++index}`:name;
      accounts++;
      for(const row of readings){
        windows++;
        const inactive=windowState(row,now);
        if(inactive)unconfirmed++;
        else if(row.status==='warning')warnings++;
        else if(row.status==='exhausted')exhausted++;
        if(!overview){rows.push(quotaRow(row,now,label));continue;}
        const score=inactive?-2:row.amount.usedFraction??-1;
        if(score>highest){highest=score;leading=row;leader=label;}
      }
    }
    if(leading)rows.push(quotaRow(leading,now,leader));
  }
  if(overview)rows.sort((a,b)=>(b.fraction??-1)-(a.fraction??-1));
  const status=unconfirmed?`${unconfirmed} stale, expired or unconfirmed. `:'';
  const gateway=budgets.length?` Budgets: ${budgets.length}.`:'';
  return {
    title:overview?'Upstream quotas · highest usage per provider':'Upstream accounts',
    stats:overview?[
      ['Accounts',count(accounts)],['Windows',count(windows)],['Warnings',count(warnings),warnings?'warning':'muted'],
      ['Exhausted',count(exhausted),exhausted?'error':'muted'],
    ]:undefined,
    headers:['Provider','Window','Used','Remaining','Reset UTC'],rows,
    notes:[`${refresh} ${checked} ${status}Cached snapshots, not key-wide limits.${gateway}`,...notes],
    empty:'No upstream account quotas available.',
  };
}

function spend(report:SpendReport):UsageView {
  const {summary}=report;
  return {
    title:`Key spend · ${report.range}`,
    stats:[['Billed',dollars(summary.costUsd)],['List price',dollars(summary.listPriceUsd)],['Requests',count(summary.requests)],['Tokens',count(summary.totalTokens)]],
    headers:['Provider / model','Requests','Tokens','Billed','List price'],
    rows:[...report.byProvider,...report.byModel].map(row=>({
      cells:['model' in row?`Model · ${singleLine(row.model)}`:singleLine(row.provider),count(row.requests),count(row.totalTokens),dollars(row.costUsd),dollars(row.listPriceUsd)],
      details:['model' in row?`Model · ${singleLine(row.provider??'provider not reported')}`:'Provider',`Input: ${count(row.promptTokens)} · Output: ${count(row.completionTokens)}`],
    })),
    notes:[...report.notes.slice(1),...(report.byModelTruncated?['Only some models are shown.']:[]),'Flat-rate subscriptions bill $0. List price is not extra. Unpriced requests can make totals partial.'],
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

export function usageView(report:DashboardReport,tab:UsageTab):UsageView {
  if('limits' in report)return quotas(report,tab);
  return 'sessions' in report?sessions(report):spend(report);
}
