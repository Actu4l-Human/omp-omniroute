import {createHmac} from 'node:crypto';
import type {UsageLimit,UsageReport} from '@oh-my-pi/pi-ai';
import {asRecord} from './gateway.ts';
import {containsCredential} from './redaction.ts';
import type {SpendReport} from './spend.ts';

export type DailySource='personal-stored'|'self-status'|'billed-utc';
export interface KeySignals {
  at:number;
  dailyUsd?:number;
  dailyLimit?:number;
  dailyReset?:number;
  dailySource?:DailySource;
  dailyObservedAt?:number;
  dailyExpiresAt?:number;
  keyBlocked?:true;
  blockedModels:ReadonlySet<string>;
}
interface Sample {at:number;expires:number}
export interface DailyReading extends Sample {source:DailySource;usd:number;limit?:number;reset:number;blocked?:true}
interface Block {model?:string;expires:number}
export interface LiveReading extends Sample {complete:boolean;blocks:readonly Block[]}
export interface UsageEvidence {
  owner:string;
  stored?:DailyReading;
  statusDaily?:DailyReading;
  clearStored?:Sample & {reset:number};
  live?:LiveReading;
  spend?:DailyReading;
  shares?:Sample & {limits:UsageLimit[]};
}
const observations=new WeakMap<UsageReport|SpendReport,UsageEvidence>();
export const quotaFreshnessMs=300_000;
const identity=(key:string,baseUrl:string)=>createHmac('sha256',key.trim()).update(`usage-evidence:${baseUrl}`).digest('hex');
const timestamp=(value:unknown)=>typeof value==='string' && /^\d{4}-\d\d-\d\dT/.test(value)?Date.parse(value):NaN;
const amount=(value:unknown):value is number=>typeof value==='number' && Number.isFinite(value) && value>=0;

// Keep raw gateway/account identifiers and credentials outside the display DTO.
export function evidenceFor(report:UsageReport|SpendReport,key:string,baseUrl:string):UsageEvidence|undefined {
  const proof=observations.get(report);
  if(proof?.owner===identity(key,baseUrl))return proof;
}

export function describeDailyEvidence(signals:KeySignals|undefined):string {
  if(!signals?.dailySource || signals.dailyObservedAt===undefined || signals.dailyExpiresAt===undefined)
    return 'Daily guard evidence unavailable; missing spend is not $0.';
  const reading=signals.dailySource==='billed-utc'?'Billed UTC day-to-date (not a quota window)':
    signals.dailySource==='self-status'?'Gateway self-status personal daily window':'Stored personal daily window';
  const reset=signals.dailyReset===undefined?'':` · ${signals.dailySource==='billed-utc'?'UTC day ends':'Gateway window ends'} ${new Date(signals.dailyReset).toISOString()}`;
  return `Daily guard source: ${reading} · as of ${new Date(signals.dailyObservedAt).toISOString()} · expires ${new Date(signals.dailyExpiresAt).toISOString()}${reset}.`;
}

export function recordQuota(report:UsageReport,baseUrl:string,key:string,legacy:Record<string,unknown>|undefined,
  status:Record<string,unknown>|undefined,storedAt:number,statusReadAt:number|undefined,envKey?:string){
  const now=report.fetchedAt,asOf=timestamp(status?.generatedAt);
  const personal=asRecord(legacy?.personal),end=timestamp(personal?.dailyResetAtIso),start=timestamp(personal?.dailyWindowStartIso);
  const proof:UsageEvidence={owner:identity(key,baseUrl)};
  if(personal && start<=storedAt && end>now && amount(personal.dailySpentUsd) && personal.dailyPricingFailure!==true && storedAt+quotaFreshnessMs>now){
    proof.stored={source:'personal-stored',at:storedAt,expires:Math.min(storedAt+quotaFreshnessMs,end),usd:personal.dailySpentUsd,
      limit:amount(personal.dailyLimitUsd)?personal.dailyLimitUsd:undefined,reset:end,...(personal.dailyExceeded===true?{blocked:true}:{})};
  }
  if(statusReadAt!==undefined && asOf<=statusReadAt && asOf>now-quotaFreshnessMs && Array.isArray(status?.limits)){
    const expires=asOf+quotaFreshnessMs,blocks:Block[]=[];
    let complete=true;
    for(const raw of status.limits){
      const limit=asRecord(raw),scope=asRecord(limit?.scope),reset=timestamp(limit?.resetAt),periodStart=timestamp(limit?.periodStartAt);
      if(!limit){complete=false;continue;}
      // Metered, detached and sliding limits do not establish this key's fixed-window enforcement.
      if(limit.source==='budget'||limit.source==='budget_rule'||limit.window==='minute'||scope?.type==='provider')continue;
      if(!(limit.source==='usage_limit' && limit.metric==='usd' || limit.source==='token_limit' && limit.metric==='tokens' ||
          limit.source==='key_quota' && limit.metric==='requests') ||
         !(limit.window==='daily'||limit.window==='weekly'||limit.window==='monthly') ||
         !(periodStart<=asOf && reset>periodStart) || typeof limit.exceeded!=='boolean'){
        complete=false;continue;
      }
      if(scope?.type==='global' && scope.value==null){
        if(reset<=now)continue;
        if(limit.exceeded)blocks.push({expires:Math.min(expires,reset)});
        if(limit.id==='usage_limit:daily' && limit.source==='usage_limit' && limit.window==='daily'){
          const window={at:asOf,expires:Math.min(expires,reset),reset};
          if(amount(limit.used))proof.statusDaily={...window,source:'self-status',usd:limit.used,limit:amount(limit.limit)?limit.limit:undefined};
          if(!limit.exceeded)proof.clearStored=window;
        }
      }else if(scope?.type==='model' && typeof scope.value==='string' && /^[\w.-]+(?:\/[\w.-]+)*$/.test(scope.value) &&
        scope.value.length<=300 && !containsCredential(scope.value,[key,envKey]) && !/\b(?:sk-|oma_live_|olx_)/i.test(scope.value)){
        if(limit.exceeded && reset>now && blocks.length<512)blocks.push({model:scope.value,expires:Math.min(expires,reset)});
      }else complete=false;
    }
    if(complete || blocks.length)proof.live={at:asOf,expires,complete,blocks};
  }
  if(proof.stored || proof.statusDaily || proof.clearStored || proof.live)observations.set(report,proof);
}

export function recordSpend(report:SpendReport,baseUrl:string,key:string,now:number){
  const at=timestamp(report.coverage?.to),from=timestamp(report.coverage?.from),generated=timestamp(report.generatedAt);
  if(!(from<at && at<=generated && generated<=now && at>now-quotaFreshnessMs) || report.coverage?.truncatedByRetention!==false)return;
  const day=new Date(at).toISOString().slice(0,10),midnight=Date.parse(day),reset=midnight+86400000;
  const expires=at+quotaFreshnessMs;
  const daily=report.daily?.find(row=>row.date===day);
  const proof:UsageEvidence={owner:identity(key,baseUrl)};
  if(!report.dailyTruncated && from<=midnight && now<reset && daily?.costUsd!==undefined)
    proof.spend={source:'billed-utc',at,usd:daily.costUsd,reset,expires:Math.min(reset,expires)};
  // A rolling usage-share observation does not depend on today's UTC cutoff.
  if(report.modelShares?.length)proof.shares={at,expires,limits:report.modelShares.map(({metric,shares}):UsageLimit=>({
    id:`recorded:${report.range}:${metric}`,label:`Recorded ${metric==='costUsd'?'billed USD':'tokens'} · ${report.range}`,
    scope:{provider:'omniroute',shared:false},amount:{unit:metric==='costUsd'?'usd':'tokens',used:report.summary[metric]},
    status:'unknown',modelUsages:shares,notes:[`Informational share of recorded usage through ${report.coverage!.to}; not quota headroom.`],
  }))};
  if(proof.spend || proof.shares)observations.set(report,proof);
}
