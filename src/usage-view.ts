import type {UsageLimit,UsageReport} from '@oh-my-pi/pi-ai';
import type {AgentSessionDetail,AgentSessionRequest,AgentSessionSummary,AgentSessionsReport} from './sessions.ts';
import {usageTimestamp,type SpendRange,type SpendReport} from './spend.ts';
import type {QuotaHistory} from './usage-insights.ts';
import {describeDailyEvidence,type KeySignals} from './usage-evidence.ts';
import {accountProvider,aliasAccountId,isAccountNotice,isUncappedSpend,quotaFooterClass,quotaWindowSource,tightestQuotaWindows,
  upstreamSampleTimes,usageFreshness,CACHED_QUOTA_CONTEXT,SELF_STATUS_SKIPPED} from './usage.ts';

export const usageTabs=['overview','accounts','budgets','spend','sessions','history','resets'] as const;
export type UsageTab=typeof usageTabs[number];
export type ReportSource='usage'|'sessions'|'current'|SpendRange;
export type SpendDisplay='breakdown'|'daily'|'daily-model';
export const spendMetrics=['totalTokens','costUsd','listPriceUsd'] as const;
export type SpendMetric=typeof spendMetrics[number];
const metricLabels={totalTokens:'Tokens',costUsd:'Billed',listPriceUsd:'List price'} as const;
export type DashboardReport=UsageReport|SpendReport|AgentSessionsReport|AgentSessionDetail;
interface LocalCacheSummary {
  requests:number;
  cache:{hits:number;misses:number;unknown:number;readTokens:number;readObservations:number;
    writeTokens:number;writeObservations:number;savedUsd?:number;savingsObservations:number};
}
export interface UsageViewContext {
  aliases?:ReadonlyMap<string,string>;
  focusAccount?:string;
  history?:QuotaHistory;
  localRequests?:LocalCacheSummary;
  liveRefreshNote?:string;
  dailyEvidence?:()=>KeySignals|undefined;
  spendDisplay?:SpendDisplay;
  spendMetric?:SpendMetric;
  spendModel?:string;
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
  model?:string;
  /** Snapshot position, never a raw or persistent account identifier. */
  limitIndex?:number;
}
export interface UsageView {
  barColumn?:number;
  warning?:string;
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

function windowName(row:UsageLimit) {
  return capitalize(singleLine(row.window?.label??'—').replaceAll('_',' ')).replace(/\b(ai|mcp)\b/gi,word=>word.toUpperCase());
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
function quotaRow(row:UsageLimit,now:number,account?:string,limitIndex?:number):DisplayRow {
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
    row.status==='exhausted'?'Exceeded':isUncappedSpend(row)?'No configured cap':isAccountNotice(row)?'Not reported':'Unknown';
  const label=singleLine(row.label.replace(/ \(status\)$/,''));
  const kind=account?(isAccountNotice(row)?'Account info':windowName(row)):metered?'Metered':row.scope.shared?'Key':row.scope.modelId?'Model':'Scoped';
  const timing=freshness?capitalize(freshness):resetLabel?resetMeaning(row,now).kind:date(resetsAt);
  const details=[...(row.notes??[])];
  const source=quotaWindowSource(row);
  const sample=source?.at;
  if(source)details.unshift(`Source: ${source.kind} · ${sample!==undefined && sample<=now?`sample ${new Date(sample).toISOString()}`:'sample time unconfirmed'}.`);
  else if(account){
    const observed=upstreamSampleTimes.get(row);
    details.unshift(`Source: Cached upstream account · ${typeof observed==='number'?`sample ${new Date(observed).toISOString()}`:'sample time unconfirmed'}.`);
  }
  if(resetsAt!==undefined)details.push(`${freshness?'Last reported time':capitalize(resetLabel??'Reset')}: ${new Date(resetsAt).toISOString()}`);
  if(!account || resetLabel || freshness)details.push(resetMeaning(row,now).description);
  if(row.scope.shared && !metered && !freshness && !quotaFooterClass(row)){
    details.push(usedFraction===undefined?'No confirmed fraction for the OMP footer.':'Outside the five-hour, daily and seven-day OMP footer classes.');
  }
  if(metered)details.push('Priced counter on metered routes, not a key-wide allowance.');
  if(!freshness && row.status && row.status!=='unknown')details.push(`Status: ${capitalize(row.status)}`);
  const tone=freshness?'muted':row.status==='exhausted'?'error':row.status==='warning'?'warning':row.status==='ok'?'success':'muted';
  return {cells:[account??label,kind,measurement,available,timing],details,tone,fraction:freshness?undefined:usedFraction,limitIndex};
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
  const guard=context.dailyEvidence && {title:'Daily guard evidence',lines:[describeDailyEvidence(context.dailyEvidence())]};
  const leadingWindows=tab==='accounts'?undefined:tightestQuotaWindows(report,now);
  const keyCaps=[...(leadingWindows??[])].map(([slot,row])=>{
    const period=slot==='5h'?'Five-hour':slot==='7d'?'Seven-day':'Daily';
    const unit=row.amount.unit==='usd'?'USD':row.amount.unit;
    const metric=/\b(input|output) tokens\b/.exec(row.label)?.[1];
    const left=(row.amount.remainingFraction??1-row.amount.usedFraction!)*100;
    return `${period} ${metric?metric+' ':''}${unit} · ${left>0 && left<.01?'<0.01':Number(left.toFixed(2))}% left on this cap`;
  });
  const capsNote=keyCaps.length?keyCaps.join(' / ')+'.':'No confirmed key-wide fraction for the OMP footer.';
  if(tab==='budgets')return {
    title:'Limits & budgets',headers:['Limit','Scope','Used / cap','Remaining','Reset UTC'],
    rows:budgets.map(row=>quotaRow(row,now)),section:guard,notes:[capsNote,`${refresh} ${checked}`,...notes,
      'These are separate caps; the tightest reading in each period does not guarantee acceptance of the next request.'],empty:'No limits or budgets reported for this key.',
  };
  const accounts=accountDisplays(report,context.aliases),leading=new Map<string,{row:DisplayRow;score:number}>();
  const rows:DisplayRow[]=[];
  let windows=0,warnings=0,exhausted=0,unconfirmed=0;
  const overview=tab==='overview',focus=overview?undefined:context.focusAccount;
  for(const [index,row] of report.limits.entries()){
    const account=row.scope.accountId?accounts.get(row.scope.accountId):undefined;
    if(!account || focus && account.id!==focus)continue;
    if(!isAccountNotice(row))windows++;
    const inactive=usageFreshness(row,now);
    if(inactive)unconfirmed++;
    else if(row.status==='warning')warnings++;
    else if(row.status==='exhausted')exhausted++;
    if(!overview){rows.push(quotaRow(row,now,account.display,index));continue;}
    const score=isAccountNotice(row)?-3:inactive?-2:row.amount.usedFraction??-1;
    if(score>(leading.get(account.provider)?.score??-Infinity))leading.set(account.provider,{row:quotaRow(row,now,account.display,index),score});
  }
  if(overview)for(const {row} of [...leading.values()].sort((a,b)=>b.score-a.score))rows.push(row);
  const status=unconfirmed?`${unconfirmed} stale, expired or unconfirmed. `:'';
  const gateway=budgets.length?` Budgets: ${budgets.length}.`:'';
  return {
    title:overview?'Upstream quotas · highest usage per provider':focus?'Account windows':'Upstream accounts',
    stats:overview?[
      ['Accounts',count(accounts.size)],['Windows',count(windows)],['Warnings',count(warnings),warnings?'warning':'muted'],
      ['Exhausted',count(exhausted),exhausted?'error':'muted'],
    ]:undefined,
    headers:['Provider','Window','Used','Remaining','Reset UTC'],rows,section:overview?guard:undefined,
    notes:[`${refresh} ${checked} ${status}Cached snapshots, not key-wide limits.${gateway}`,...(overview && budgets.length?[capsNote]:[]),...notes],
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
      const status=usageFreshness(row,now)?'Unknown':at!==undefined && at<=now?'Passed':
        row.status==='ok'?'OK':capitalize(row.status??'unknown');
      return {cells:[account?.display??singleLine(row.label.replace(/ \(status\)$/,'')),windowName(row),
        status,date(at),kind],details};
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
    if(!points || points.length<2)continue;
    const last=points[points.length-1];
    rows.push({cells:[account?.display??'Personal key',windowName(row),`${points.length} obs`,percent(last.fraction),
      points.map(({fraction})=>bars[Math.min(bars.length-1,Math.floor(fraction*bars.length))]).join('')],
      details:[`${date(points[0].at)} → ${date(last.at)} UTC`,points.map(({fraction,cached})=>`${percent(fraction)}${cached?'*':''}`).join(' → '),
        'Each bar is one observed snapshot; spacing is by observation, not elapsed time. Scale: 0–100% used.',
        ...(!account?['Recorded spend as a share of the same personal cap, not available headroom or a billing ledger. Values at or above the cap show 100%.']:[]),
        ...(points.some(point=>point.cached)?['* Cache reading at local check time; upstream measurement time was not reported.']:[])]});
  }
  return {
    title:'Quota history',headers:['Source','Window','Samples','Latest used','Trend'],rows,
    notes:[refresh,'Personal caps and upstream observations. Up to 32 per window over 30 days; no interpolation.'],
    empty:history?'Insufficient history: two distinct readings per window are needed.':'Quota history is disabled. Enable OMNIROUTE_USAGE_HISTORY to collect future observations.',
  };
}

function spend(report:SpendReport,context:UsageViewContext):UsageView {
  const {summary,coverage}=report;
  const {localRequests:local,spendDisplay='breakdown',spendModel,spendMetric='totalTokens'}=context;
  const localNotes:string[]=[];
  if(local?.requests){
    const {cache}=local;
    localNotes.push(`Local session · ${local.requests} retained request${local.requests===1?'':'s'} (up to 50), independent of the gateway range.`,
      `Semantic cache: ${cache.hits} hit, ${cache.misses} miss, ${cache.unknown} unknown.`,
      `Prompt-cache tokens: ${cache.readObservations?count(cache.readTokens):'unknown'} read, ${cache.writeObservations?count(cache.writeTokens):'unknown'} write (observed counters only).`,
      `Reported cache savings: ${cache.savingsObservations?`${dollars(cache.savedUsd)} (${cache.savingsObservations} observations)`:'unknown (not reported)'}; not a bill or extra charge.`);
  }else localNotes.push('No retained request inspections. Cache use and savings are unknown.');
  const isDaily=spendDisplay!=='breakdown',perModel=spendDisplay==='daily-model';
  const series=isDaily?(perModel?(spendModel?report.dailyByModel?.filter(row=>row.model===spendModel):report.dailyByModel):report.daily):undefined;
  const partial=isDaily?(perModel?report.dailyByModelTruncated && 'Daily model series is partial':report.dailyTruncated && 'Daily series is partial'):
    report.byProviderTruncated?(report.byModelTruncated?'Provider and model breakdowns are partial':'Provider breakdown is partial'):
      report.byModelTruncated && 'Model breakdown is partial';
  const warning=partial?`${partial}; ${perModel&&spendModel?'do not sum rows':'see the gateway summary for range totals'}.`:undefined;
  let maximum=0;
  if(series)for(const row of series)maximum=Math.max(maximum,row[spendMetric]??0);
  const showSuccess=(value?:number)=>value===undefined?'—':`${count(value)}%`;
  const showLatency=(value?:number)=>value===undefined?'—':`${count(value)} ms`;
  const breakdown=!isDaily?report.modelShares?.[0]:undefined;
  const shares=breakdown && new Map(breakdown.shares.map(row=>[row.modelId,row.usedPercentage]));
  const rows:DisplayRow[]=isDaily?(series??[]).map(row=>{
    const model='model' in row && typeof row.model==='string'?row.model:undefined;
    const value=row[spendMetric];
    return {cells:[model?`${row.date} · ${singleLine(model)}`:row.date,count(row.requests),count(row.totalTokens),dollars(row.costUsd),dollars(row.listPriceUsd)],model,
      details:perModel?[]:[`Input: ${count(row.promptTokens)} · Output: ${count(row.completionTokens)}`],
      fraction:value===undefined?undefined:maximum>0?value/maximum:0};
  }):[...report.byProvider,...report.byModel].map(row=>({
    cells:['model' in row?`Model · ${singleLine(row.model)}`:`Provider · ${singleLine(row.provider)}`,count(row.requests),count(row.totalTokens),dollars(row.costUsd),dollars(row.listPriceUsd)],
    ...('model' in row && breakdown && shares?.has(`${row.provider} · ${row.model}`)?{fraction:shares.get(`${row.provider} · ${row.model}`)!/100}:{}),
    details:['model' in row?`Per-model cost · ${singleLine(row.provider??'provider unknown')}`:'Provider subtotal',
      `Input: ${count(row.promptTokens)} · Output: ${count(row.completionTokens)}`,
      `Success rate: ${showSuccess(row.successRatePct)} · Mean latency: ${showLatency(row.avgLatencyMs)}`,
      ...('lastUsed' in row?[`Last used: ${row.lastUsed??'—'}`]:[]),
      ...(row.costUsd===undefined || row.listPriceUsd===undefined?['A dash means cost was not reported, not $0.']:[])],
  }));
  return {
    title:isDaily?`${perModel?'Daily by model':'Daily'} · ${report.range} UTC · ${metricLabels[spendMetric]}${spendModel?` · ${singleLine(spendModel)}`:''}`:`Key spend · ${report.range}`,
    ...(isDaily?{barColumn:2+spendMetrics.indexOf(spendMetric)}:breakdown?{barColumn:breakdown.metric==='costUsd'?3:2}:{}),
    stats:[['Billed',dollars(summary.costUsd)],['List price',dollars(summary.listPriceUsd)],['Requests',count(summary.requests)],['Tokens',count(summary.totalTokens)],
      ['Success',showSuccess(summary.successRatePct)],['Mean latency',showLatency(summary.avgLatencyMs)]],
    headers:[isDaily?'UTC date'+(perModel?' / model':''):'Breakdown','Requests','Tokens','Billed','List price'],rows,
    warning,notes:[...report.notes.slice(1),
      'Flat-rate subscriptions bill $0. List price is not extra. Unpriced requests can make totals partial; this endpoint does not identify them.',
      ...(isDaily?['Only reported UTC dates are shown; missing dates are not zero. First and last dates can be partial.',
        ...(perModel?['Daily model totals combine recorded providers and are not additive with other breakdowns.']:[])]:
        ['Provider and model rows overlap; do not add them together.',
          ...(breakdown?[`Bars: each model’s share of recorded ${breakdown.metric==='costUsd'?'billed USD':'tokens'} for this range, not remaining quota.`]:[])])],
    section:{title:'Local session cache and report details',lines:[...localNotes,
      ...(context.dailyEvidence?[describeDailyEvidence(context.dailyEvidence())]:[]),
      ...(report.generatedAt?[`Generated: ${report.generatedAt}`]:[]),
      ...(coverage?[`Requested coverage: ${coverage.from??'—'} to ${coverage.to??'—'}. Retention: ${coverage.retentionDays===undefined?'unknown':`${count(coverage.retentionDays)} days`}.`]:[]),
      `First request: ${summary.firstRequest??'—'} · Last request: ${summary.lastRequest??'—'}`,
      `Successful requests: ${count(summary.successfulRequests)} / ${count(summary.requests)} · Success rate: ${showSuccess(summary.successRatePct)}`,
      `Mean latency: ${showLatency(summary.avgLatencyMs)} · Distinct models: ${count(summary.uniqueModels)}`]},
    empty:warning?(isDaily?'No displayable daily samples.':'No displayable provider or model rows.'):
      isDaily?(series===undefined?'This gateway did not report this daily series.':'No daily samples in the selected range.'):'No provider or model breakdown reported.',
  };
}

// Session summaries and individual requests share token labels so the two views stay comparable.
function tokenLines(t:AgentSessionRequest['tokens']):string[] {
  return [`Tokens: ${count(t?.input)} input · ${count(t?.output)} output`,
    `Prompt cache: ${count(t?.cacheRead)} read · ${count(t?.cacheCreation)} write`,
    `Input / output details: ${count(t?.uncachedInput)} uncached · ${count(t?.reasoning)} reasoning`];
}
function sessionLines(s:AgentSessionSummary):string[] {
  return [`Session: ${s.id}`,`First seen: ${usageTimestamp(s.firstSeenAt)??'—'} · Last seen: ${usageTimestamp(s.lastSeenAt)??'—'}`,
    `Errors: ${count(s.errorCount)} · Unpriced: ${count(s.unpricedCount)}`,...tokenLines(s.tokens),
    'Token buckets may overlap. Total is the gateway-reported total.'];
}
// Name the page by its reported position; dropped rows or a missing offset make the range end unknowable.
function sessionsTitle({sessions,total,offset,incomplete}:AgentSessionsReport):string {
  const shown=sessions.length,start=offset??0;
  if(!shown)return `Gateway sessions · none${start?` after ${count(start)}`:''}${total===undefined?'':` · ${count(total)} total`}`;
  if(!Number.isSafeInteger(start+shown))return `Gateway sessions · ${count(shown)} shown · position unknown`;
  const of=total!==undefined && total>=start+shown?` of ${count(total)}`:'';
  if(offset===undefined || incomplete)return `Gateway sessions · ${count(shown)} shown${start?` from ${count(start+1)}`:''}${of}${incomplete?' · partial':''}`;
  return `Gateway sessions · ${count(start+1)}${shown>1?`–${count(start+shown)}`:''}${of}`;
}
function sessions(report:AgentSessionsReport):UsageView {
  const {sessions}=report;
  const partial=report.incomplete || sessions.some(s=>s.unpricedCount);
  return {
    title:sessionsTitle(report),
    headers:['Project / session','Last model','Requests','Tokens','Cost'],
    rows:sessions.map(s=>({
      cells:[s.projectName??s.id,singleLine(s.lastModel??'—'),count(s.requestCount),count(s.tokens?.total),dollars(s.costUsd)],
      details:sessionLines(s),
    })),
    notes:[...(partial?['Incomplete results or unpriced requests.']:[]),'Request-time session costs, not key-wide billed totals.'],
    empty:report.offset?'No attributed sessions on this page.':'No attributed sessions found.',
  };
}

// Zero is also the gateway's default when a timing was not recorded.
const timing=(ms?:number)=>ms===undefined?'—':`${count(ms)} ms${ms===0?'*':''}`;
function requestRow(r:AgentSessionRequest):DisplayRow {
  const at=usageTimestamp(r.timestamp);
  const outcome=r.success===undefined?undefined:r.success?'OK':'Failed';
  const result=r.status===undefined?outcome??'Unknown':outcome?`${outcome} · ${r.status}`:`Status ${r.status}`;
  return {
    cells:[singleLine(r.model??'—'),at?at.slice(5,19).replace('T',' '):'—',result,timing(r.latencyMs),timing(r.ttftMs)],
    details:[`Time: ${at??'not reported'}`,`Provider: ${singleLine(r.provider??'not reported')}`,
      ...(r.tokens?tokenLines(r.tokens):['Tokens: not reported'])],
  };
}
/** Bounded recent activity for one session, in gateway order. Not a ledger: requests carry no individual cost. */
function activity({session,recentRequests:requests}:AgentSessionDetail):UsageView {
  const shown=requests.length,total=session.requestCount;
  let failed=0,unknown=0,zero=false;
  const rows=requests.map(row=>{
    if(row.success===false)failed++;
    if(row.success===undefined)unknown++;
    zero||=row.latencyMs===0 || row.ttftMs===0;
    return requestRow(row);
  });
  return {
    title:`Recent requests · ${singleLine(session.projectName??session.id)}`,
    stats:[['Shown',`${count(shown)}${total!==undefined && total>=shown?` of ${count(total)}`:''}`],
      ['Failed',count(failed)],['Outcome unknown',count(unknown)]],
    headers:['Model','UTC time','Result','Latency','TTFT'],rows,
    notes:['Up to 50 recent requests, newest first. Not a billing history.',
      ...(zero?['* 0 ms can be a gateway default for an unrecorded timing, not immediate delivery.']:[]),
      'No per-request cost is reported. Token buckets may overlap; do not add them.'],
    section:{title:'Session summary',lines:[...(session.projectName?[`Project: ${singleLine(session.projectName)}`]:[]),...sessionLines(session),
      `Requests: ${count(total)} · Total tokens: ${count(session.tokens?.total)} · Request-time cost: ${dollars(session.costUsd)}`,
      `Last model: ${singleLine(session.lastModel??'—')}`]},
    empty:'No recent requests reported for this session. This view lists recent requests only.',
  };
}

export function usageView(report:DashboardReport,tab:UsageTab,context:UsageViewContext={}):UsageView {
  if('limits' in report)return quotas(report,tab,context);
  if('recentRequests' in report)return activity(report);
  return 'sessions' in report?sessions(report):spend(report,context);
}
