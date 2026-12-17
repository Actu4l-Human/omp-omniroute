import {createHmac} from 'node:crypto';
import type {UsageLimit,UsageReport} from '@oh-my-pi/pi-ai';
import {asRecord} from './gateway.ts';
import {containsCredential} from './redaction.ts';
import type {SpendReport} from './spend.ts';

export interface KeySignals {
  at:number;
  dailyUsd?:number;
  dailyLimit?:number;
  dailyReset?:number;
  keyBlocked?:true;
  blockedModels:ReadonlySet<string>;
}
interface Evidence {owner:string;expires:number;signals:KeySignals;shares?:UsageLimit[]}
const observations=new WeakMap<UsageReport|SpendReport,Evidence>();
const freshnessMs=300000;
const identity=(key:string,baseUrl:string)=>createHmac('sha256',key.trim()).update(`usage-evidence:${baseUrl}`).digest('hex');
const timestamp=(value:unknown)=>typeof value==='string' && /^\d{4}-\d\d-\d\dT/.test(value)?Date.parse(value):NaN;
const amount=(value:unknown):value is number=>typeof value==='number' && Number.isFinite(value) && value>=0;

// A normalized report from storage, a different account or an unverified caller
// cannot authorize routing. Never bind a bearer or raw account label to the DTO.
export function evidenceFor(report:UsageReport|SpendReport,key:string,baseUrl:string){
  const proof=observations.get(report);
  if(proof && proof.owner===identity(key,baseUrl) && Date.now()<proof.expires)return proof;
}

export function recordQuota(report:UsageReport,baseUrl:string,key:string,legacy:Record<string,unknown>|undefined,
  status:Record<string,unknown>|undefined,envKey?:string){
  const now=report.fetchedAt,asOf=timestamp(status?.generatedAt),live=asOf<=now && asOf>now-freshnessMs;
  const at=live?asOf:now,blockedModels=new Set<string>();
  const signals:KeySignals={at,blockedModels};
  let expires=at+freshnessMs,known=false;
  const personal=asRecord(legacy?.personal),end=timestamp(personal?.dailyResetAtIso),start=timestamp(personal?.dailyWindowStartIso);
  if(personal && start<=now && end>now && amount(personal.dailySpentUsd) && personal.dailyPricingFailure!==true){
    signals.dailyUsd=personal.dailySpentUsd;
    if(amount(personal.dailyLimitUsd))signals.dailyLimit=personal.dailyLimitUsd;
    signals.dailyReset=end;expires=Math.min(expires,end);known=true;
    if(personal.dailyExceeded===true)signals.keyBlocked=true;
  }
  if(live && Array.isArray(status?.limits))for(const raw of status.limits){
    const limit=asRecord(raw),scope=asRecord(limit?.scope),reset=timestamp(limit?.resetAt);
    if(!limit || !scope || !(reset>now) || !(timestamp(limit.periodStartAt)<=at) || typeof limit.exceeded!=='boolean' ||
      (limit.window!=='daily' && limit.window!=='weekly' && limit.window!=='monthly') ||
      !(limit.source==='usage_limit' && limit.metric==='usd' || limit.source==='token_limit' && limit.metric==='tokens' ||
        limit.source==='key_quota' && limit.metric==='requests'))continue;
    if(scope.type==='global' && scope.value==null){
      if(limit.exceeded)signals.keyBlocked=true;
      if(limit.id==='usage_limit:daily' && limit.source==='usage_limit' && limit.window==='daily' && amount(limit.used)){
        signals.dailyUsd=limit.used;signals.dailyLimit=amount(limit.limit)?limit.limit:undefined;signals.dailyReset=reset;
      }
    }else if(scope.type==='model' && typeof scope.value==='string' && /^[\w.-]+(?:\/[\w.-]+)*$/.test(scope.value) &&
      scope.value.length<=300 && !containsCredential(scope.value,[key,envKey]) && !/\b(?:sk-|oma_live_|olx_)/i.test(scope.value)){
      if(limit.exceeded && blockedModels.size<512)blockedModels.add(scope.value);
    }else continue;
    known=true;expires=Math.min(expires,reset);
  }
  if(known)observations.set(report,{owner:identity(key,baseUrl),signals,expires});
}

export function recordSpend(report:SpendReport,baseUrl:string,key:string){
  const now=Date.now(),at=timestamp(report.coverage?.to),from=timestamp(report.coverage?.from),generated=timestamp(report.generatedAt);
  if(!(from<at && at<=generated && generated<=now && at>now-freshnessMs) || report.coverage?.truncatedByRetention!==false)return;
  const day=new Date(at).toISOString().slice(0,10),midnight=Date.parse(day),reset=midnight+86400000;
  const signals:KeySignals={at,blockedModels:new Set()};
  const daily=report.daily?.find(row=>row.date===day);
  if(from<=midnight && now<reset && daily?.costUsd!==undefined){signals.dailyUsd=daily.costUsd;signals.dailyReset=reset;}
  // The gateway reports rolling spend, not a quota ledger. Scope shares to the
  // exact measurement itself: no invented limit, percentage left or reset.
  const shares=report.modelShares?.map(({metric,shares}):UsageLimit=>({
    id:`recorded:${report.range}:${metric}`,label:`Recorded ${metric==='costUsd'?'billed USD':'tokens'} · ${report.range}`,
    scope:{provider:'omniroute',shared:false},amount:{unit:metric==='costUsd'?'usd':'tokens',used:report.summary[metric]},
    status:'unknown',modelUsages:shares,notes:[`Informational share of recorded usage through ${report.coverage!.to}; not quota headroom.`],
  }));
  if(signals.dailyUsd!==undefined || shares?.length)observations.set(report,{owner:identity(key,baseUrl),signals,expires:Math.min(reset,at+freshnessMs),shares});
}
