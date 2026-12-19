import {createHmac} from 'node:crypto';
import type {UsageLimit,UsageReport} from '@oh-my-pi/pi-ai';
import {evidenceFor,type DailyReading,type KeySignals,type LiveReading,type UsageEvidence} from './usage-evidence.ts';
import type {SpendReport} from './spend.ts';
import type {Config} from './catalog.ts';
import {asRecord} from './gateway.ts';
import type {LocalStore} from './local-store.ts';
import {containsCredential} from './redaction.ts';
import {accountProvider,aliasAccountId,matchesPrivateAccountId,spendPressure,upstreamSampleTimes,usageFreshness} from './usage.ts';

export interface QuotaPoint {readonly at:number;readonly fraction:number;readonly cached?:true}
export type QuotaHistory=ReadonlyMap<string,readonly QuotaPoint[]>;
// A poll of a personal counter does not identify a new upstream sample. Keep
// this distinction when merging pending observations with another run's file.
type StoredPoint=QuotaPoint & {polled?:true};
type HistoryFile=Record<string,StoredPoint[]>;
type Listener=(key:string,summary:string,warning?:string)=>void;
type QuotaSummary=Readonly<{text:string;expiresAt:number;meters:{name:string;used:number}[]}>;
type Readings=Omit<UsageEvidence,'owner'|'live'> & {live?:Omit<LiveReading,'blocks'> & {blocks:Map<string|undefined,number>}};
const retainedMs=30*24*60*60_000,summaryMs=5*60_000,maxSeries=128,maxPoints=32,maxAliases=128;
const digestPattern=/^[0-9a-f]{64}$/;
const aliasPattern=/^[\p{L}\p{N}][\p{L}\p{N} -]{0,31}$/u;
const isStoredAlias=(value:unknown):value is string=>typeof value==='string' && aliasPattern.test(value) && !/\b(?:sk-|bearer\b)/i.test(value);
const isSample=(value:unknown):value is QuotaPoint=>{
 const r=asRecord(value);
 return !!r && typeof r.at==='number' && Number.isSafeInteger(r.at) && typeof r.fraction==='number' && r.fraction>=0 && r.fraction<=1;
};

function retainPoints(points:StoredPoint[],now:number) {
 const observed:StoredPoint[]=[];
 for(const {at,fraction,cached,polled} of points.sort((a,b)=>a.at-b.at || Number(!!a.cached)-Number(!!b.cached))){
  if(at<now-retainedMs || at>now)continue;
  const previous=observed.at(-1);
  if(previous?.at===at || (cached===true || polled===true) && previous?.fraction===fraction)continue;
  observed.push({at,fraction,...(cached===true?{cached}:{}),...(polled===true?{polled}:{})});
 }
 return observed.slice(-maxPoints);
}
function readHistory(value:unknown,now:number):HistoryFile {
 const file:HistoryFile={};
 for(const [id,points] of Object.entries(asRecord(value)??{})){
  if(!digestPattern.test(id)||!Array.isArray(points))continue;
  const valid=retainPoints(points.filter(isSample),now);
  if(valid.length)file[id]=valid;
 }
 return Object.fromEntries(Object.entries(file).sort((a,b)=>b[1].at(-1)!.at-a[1].at(-1)!.at).slice(0,maxSeries));
}
function mergeHistory(file:HistoryFile,additions:HistoryFile,now:number):HistoryFile{
 const result={...file};
 let changed=false;
 for(const [id,points] of Object.entries(additions)){
  const old=file[id];
  const combined=old?retainPoints([...old,...points],now):retainPoints(points,now);
  if(combined.length && (!old || combined.length!==old.length || combined.some((point,i)=>point.at!==old[i].at || point.cached!==old[i].cached))){
   result[id]=combined;changed=true;
  }
 }
 if(!changed)return file;
 const rows=Object.entries(result);
 return rows.length<=maxSeries?result:Object.fromEntries(rows.sort((a,b)=>b[1].at(-1)!.at-a[1].at(-1)!.at).slice(0,maxSeries));
}

// A blocked or expired measurement is not a new point, but the same cap can
// still identify earlier readings. A provider-specific week cannot.
function personalSeries(row:UsageLimit){
 const {limit}=row.amount;
 if(!limit || !(row.id==='personal:daily' || row.id==='personal:five-hour' || row.id==='personal:weekly' && row.scope.shared))return;
 // A changed cap starts a different series. Only its keyed digest is stored.
 return JSON.stringify([row.id,limit]);
}

/** Local quota observations: no polling, no credentials or private display labels in history. */
export class UsageInsights {
 readonly #listeners=new Set<Listener>();
 readonly #summaries=new Map<string,QuotaSummary>();
 readonly #evidence=new Map<string,Readings>();
 readonly #pressure=new Map<string,{at:number;high:boolean;reset?:number;cached:boolean;warnedAt?:number}>();
 #samples:HistoryFile={};
 #pending:HistoryFile={};
 #flush:Promise<void>|undefined;
 #aliases:Record<string,string>={};
 #aliasWrite=Promise.resolve();
 readonly #config:Config;
 readonly #store?:LocalStore;
 constructor(config:Config,store?:LocalStore){
  this.#config=config;
  this.#store=store;
 }

 #selector(key:string,category:string,id=''):string {
  return createHmac('sha256',key).update(JSON.stringify(['usage',category,this.#config.baseUrl,id])).digest('hex');
 }
 subscribe(callback:Listener):()=>void {
  this.#listeners.add(callback);
  return ()=>{this.#listeners.delete(callback);};
 }
 hasCachedSummary():boolean {
  const now=Date.now();
  for(const reading of this.#summaries.values())if(reading.expiresAt>now)return true;
  return false;
 }
 cachedSummary(key:string):QuotaSummary|undefined {
  const id=this.#selector(key,'summary');
  const reading=this.#summaries.get(id);
  if(reading && reading.expiresAt>Date.now())return reading;
  this.#summaries.delete(id);
 }
 #crossed(selector:string,observed:number,reset:number|undefined,high:boolean,cached:boolean,now:number):boolean {
  const previous=this.#pressure.get(selector);
  const sameSource=previous?.cached===cached,sameWindow=previous?.reset===reset;
  // Switching evidence sources establishes a baseline; never replace a dated reading with an undated repeat.
  if(previous && !(sameSource?observed>previous.at && (!cached || !sameWindow || high!==previous.high):!cached || !sameWindow))return false;
  let warnedAt=sameWindow?previous?.warnedAt:undefined;
  const crossed=!!previous && sameSource && sameWindow && !previous.high && high && (warnedAt===undefined || now-warnedAt>=summaryMs);
  if(crossed)warnedAt=now;
  this.#pressure.delete(selector);
  this.#pressure.set(selector,{at:observed,high,reset,cached,warnedAt});
  if(this.#pressure.size>maxSeries)this.#pressure.delete(this.#pressure.keys().next().value!);
  return crossed;
 }
 #remember(key:string,report:UsageReport|SpendReport){
  const current=evidenceFor(report,key,this.#config.baseUrl);
  if(!current)return false;
  const id=this.#selector(key,'evidence'),last=this.#evidence.get(id)??{},now=Date.now();
  let changed=false;
  for(const source of ['stored','statusDaily','clearStored','spend','shares'] as const){
   const reading=current[source];
   if(!reading || reading.at>now || reading.expires<=now || reading.at<=(last[source]?.at??-Infinity))continue;
   // These measurements never renew one another, even when the periods match.
   if(source==='shares')last.shares=current.shares;
   else if(source==='clearStored')last.clearStored=current.clearStored;
   else last[source]=current[source];
   changed=true;
  }
  const live=current.live;
  if(live && live.at<=now && live.expires>now && live.at>(last.live?.at??-Infinity)){
   const blocks=live.complete?new Map<string|undefined,number>():last.live?.blocks??new Map<string|undefined,number>();
   for(const [model,expiry] of blocks)if(expiry<=now)blocks.delete(model);
   for(const {model,expires} of live.blocks){
    if(expires<=now || model!==undefined && blocks.size>=512 && !blocks.has(model))continue;
    blocks.set(model,Math.max(expires,blocks.get(model)??0));
   }
   last.live={at:live.at,expires:live.expires,complete:live.complete,blocks};changed=true;
  }
  if(!changed)return false;
  // Retain observation order even after a window expires; an out-of-order response must not restore it.
  this.#evidence.delete(id);this.#evidence.set(id,last);
  if(this.#evidence.size>32)this.#evidence.delete(this.#evidence.keys().next().value!);
  return true;
 }
 /** An open menu can recheck expiry without retaining the credential or triggering a refresh. */
 dailyReview(key:string,limit:number){
  const id=this.#selector(key,'evidence');
  return ()=>{
   const reading=this.#signals(id);
   return reading?.dailyUsd===undefined || reading.dailyUsd>=limit ||
    reading.dailyExpiresAt===undefined || reading.dailyExpiresAt-Date.now()<=60_000;
  };
 }
 signals(key:string):KeySignals|undefined{
  return this.#signals(this.#selector(key,'evidence'));
 }
 #signals(id:string):KeySignals|undefined{
  const proof=this.#evidence.get(id);
  if(!proof)return;
  const now=Date.now(),fresh=(reading:DailyReading|undefined)=>reading && reading.at<=now && reading.expires>now?reading:undefined;
  const stored=fresh(proof.stored),status=fresh(proof.statusDaily),utc=fresh(proof.spend);
  const daily=status && (!stored || status.reset>stored.reset || status.reset===stored.reset && status.at>=stored.at)?status:stored??utc;
  const blocks=proof.live?.at!==undefined && proof.live.at<=now?proof.live.blocks:undefined;
  const blockedModels=new Set<string>();
  const clear=proof.clearStored;
  let blocked=stored?.blocked;
  if(blocked && stored && clear && clear.reset===stored.reset && clear.at>=stored.at && clear.at<=now && clear.expires>now)blocked=undefined;
  if(blocks)for(const [model,expires] of blocks){
   if(expires<=now)continue;
   if(model===undefined)blocked=true;
   else blockedModels.add(model);
  }
  if(!daily && !blocked && !blockedModels.size)return;
  return {at:daily?.at??proof.live!.at,blockedModels,...(blocked?{keyBlocked:true}:{}),
   ...(daily?{dailyUsd:daily.usd,dailyLimit:daily.limit,dailyReset:daily.reset,dailyObservedAt:daily.at,dailyExpiresAt:daily.expires,dailySource:daily.source}:{})};
 }
 modelShares(key:string){
  const shares=this.#evidence.get(this.#selector(key,'evidence'))?.shares,now=Date.now();
  return shares && shares.at<=now && shares.expires>now?shares.limits:[];
 }
 observeSpend(key:string,report:SpendReport):void{
  if(!this.#remember(key,report))return;
  const summary=this.cachedSummary(key)?.text??'';
  for(const callback of this.#listeners){
   try{callback(key,summary);}catch{/* A display cannot fail a spend query. */}
  }
 }
 observe(key:string,report:UsageReport):void {
  this.#remember(key,report);
  const history=this.#config.usageHistory,alerts=this.#config.quotaAlerts;
  const summary=this.#config.statusWidget || this.#listeners.size>0;
  if(!history && !alerts && !summary)return;
  const now=Date.now(),threshold=this.#config.quotaWarningPercent/100;
  let newlyHigh=0,keyWarnings=0;
  const spendWarnings:string[]=[];
  const leading=summary?new Map<string,{fraction:number;expiresAt:number}>():undefined;
  const additions:HistoryFile={};
  const seenSpend=new Set<string>();
  for(const row of report.limits){
   const id=row.scope.accountId,fraction=row.amount.usedFraction;
   if(fraction===undefined || !(fraction>=0 && fraction<=1) || usageFreshness(row,now))continue;
   const reset=row.window?.resetsAt;
   if(!id){
    const measurement=spendPressure(row);
    if(!measurement || measurement.at<=now-summaryMs || measurement.at>now)continue;
    const {used,limit}=row.amount;
    // Pricing refusals can force the native allowance to 100% below the cap.
    if(history && measurement.id===row.id && used!==undefined && limit && fraction===Math.min(1,used/limit)){
     const series=personalSeries(row);
     if(series)additions[this.#selector(key,'personal-window',series)]=[{at:measurement.at,fraction,polled:true}];
    }
    if(alerts && !seenSpend.has(measurement.id) && used!==undefined && limit!==undefined && limit>0){
     seenSpend.add(measurement.id);
     const warnAt=measurement.threshold??threshold;
     // The rolling expiry changes as spend ages out; it is not a new fixed window.
     const edge=row.window?.resetLabel?undefined:reset;
     // An unpriced or failed lookup can mark a limit exhausted without recording that spend.
     if(this.#crossed(this.#selector(key,'spend-pressure',measurement.id),measurement.at,edge,used>=limit*warnAt,false,now)){
      keyWarnings++;
      if(spendWarnings.length<3){
       const label=row.scope.tier==='metered'?'Primary metered budget':row.label.replace(/ \(status\)$/,'');
       spendWarnings.push(`${label} reached ${Number((warnAt*100).toFixed(2))}% used`);
      }
     }
    }
    continue;
   }
   const at=upstreamSampleTimes.get(row);
   const observed=at??report.fetchedAt;
   const stable=aliasAccountId(id);
   if(history && stable && at!==undefined && observed>=now-retainedMs && observed<=now){
    additions[this.#selector(key,'window',row.id)]=[{at:observed,fraction,...(at===null?{cached:true}:{})}];
   }
   // Legacy cache has no timestamp. A changed reading can still show pressure
   // within the same identified reset window, but never across a rollover.
   const cached=at===null;
   if(alerts && stable && at!==undefined && observed>now-summaryMs && observed<=now &&
    (!cached || (reset!==undefined && reset>now))){
    if(this.#crossed(this.#selector(key,'pressure',row.id),observed,reset,fraction>=threshold,cached,now))newlyHigh++;
   }
   const expiresAt=Math.min(observed+summaryMs,reset??Infinity);
   if(!leading || at===undefined || observed>now || expiresAt<=now)continue;
   const name=accountProvider(row).slice(0,26);
   const prior=leading.get(name);
   if(!prior || prior.fraction<fraction)leading.set(name,{fraction,expiresAt});
  }
  if(Object.keys(additions).length){
   this.#samples=mergeHistory(this.#samples,additions,now);
   if(this.#store){
    this.#pending=mergeHistory(this.#pending,additions,now);
    this.#scheduleHistory();
   }
  }
  if(!leading)return;
  const readings=[...leading].sort((a,b)=>b[1].fraction-a[1].fraction).slice(0,3);
  const selector=this.#selector(key,'summary');
  const text=readings.map(([name,{fraction}])=>{
   const percent=(1-fraction)*100;
   return `${name} ${percent>0 && percent<.1?'<0.1':Number(percent.toFixed(1))}% left`;
  }).join(' · ');
  this.#summaries.delete(selector);
  if(text){
    this.#summaries.set(selector,Object.freeze({text,expiresAt:Math.min(...readings.map(([,r])=>r.expiresAt)),
      meters:readings.map(([name,row])=>({name:`${name} · raw`,used:row.fraction}))}));
   if(this.#summaries.size>16)this.#summaries.delete(this.#summaries.keys().next().value!);
  }
  const warningParts:string[]=[];
  if(newlyHigh)warningParts.push(`Cached upstream quota: ${newlyHigh} ${newlyHigh===1?'window reached':'windows reached'} ${this.#config.quotaWarningPercent}% used`);
  if(spendWarnings.length)warningParts.push(...spendWarnings);
  if(keyWarnings>spendWarnings.length)warningParts.push(`${keyWarnings-spendWarnings.length} other spend windows reached their warning thresholds`);
  const warning=warningParts.length?`${warningParts.join('. ')}. See /omniroute usage.`:undefined;
  for(const callback of this.#listeners){
   try {callback(key,text,warning);} catch { /* Notification/rendering cannot fail usage polling. */ }
  }
 }
 #scheduleHistory():void {
  if(this.#flush || !Object.keys(this.#pending).length)return;
  this.#flush=this.#persistHistory().finally(()=>{this.#flush=undefined;this.#scheduleHistory();});
 }
 async #persistHistory():Promise<void> {
  const store=this.#store!;
  while(Object.keys(this.#pending).length){
   const additions=this.#pending;
   this.#pending={};
   const update=(input:unknown)=>{
    const now=Date.now();
    const file=readHistory(input,now),next=mergeHistory(file,additions,now);
    const stored=asRecord(input);
    const clean=!stored || (Object.keys(stored).length===Object.keys(file).length &&
      Object.entries(file).every(([id,points])=>{
       const existing=stored[id];
       return Array.isArray(existing) && existing.length===points.length;
      }));
    return next===file && clean?input:next;
   };
   try {
    if(store.update)await store.update('history',update);
    else {
     const current=await store.read('history'),next=update(current);
     if(next!==current)await store.write('history',next);
    }
   } catch { /* Session observations remain in memory when local storage is inaccessible. */ }
  }
 }
 async history(key:string,report:UsageReport):Promise<QuotaHistory|undefined> {
  if(!this.#config.usageHistory)return;
  while(this.#flush)await this.#flush;
  const now=Date.now();
  const stored=this.#store?await this.#store.read('history').catch(()=>undefined):undefined;
  const file=mergeHistory(readHistory(stored,now),readHistory(this.#samples,now),now);
  const output=new Map<string,readonly QuotaPoint[]>();
  for(const row of report.limits){
   const account=aliasAccountId(row.scope.accountId);
   const series=account?row.id:personalSeries(row);
   if(!series)continue;
   const points=file[this.#selector(key,account?'window':'personal-window',series)];
   if(points?.length)output.set(row.id,account?points:points.map(({at,fraction})=>({at,fraction})));
  }
  return output;
 }
 async aliases(key:string,report:UsageReport,envKey?:string):Promise<ReadonlyMap<string,string>> {
  await this.#aliasWrite;
  const value=this.#store?await this.#store.read('aliases').catch(()=>undefined):this.#aliases;
  const stored=asRecord(value),shown=new Map<string,string>(),checked=new Set<string>();
  for(const row of report.limits){
   const id=row.scope.accountId;
   if(!aliasAccountId(id)||checked.has(id))continue;
   checked.add(id);
   const alias=stored?.[this.#selector(key,'alias',id)];
   if(isStoredAlias(alias) && !containsCredential(alias,[key,envKey]) && !matchesPrivateAccountId(report,alias))shown.set(id,alias);
  }
  return shown;
 }
 async setAlias(key:string,report:UsageReport,id:string,value:string,envKey?:string,current?:()=>boolean):Promise<boolean> {
  const alias=value.trim();
  if(!aliasAccountId(id) || !report.limits.some(row=>row.scope.accountId===id) ||
   (alias && (!isStoredAlias(alias) || containsCredential(alias,[key,envKey]) || matchesPrivateAccountId(report,alias))))return false;
  const selector=this.#selector(key,'alias',id),store=this.#store;
  // The queued operation and persisted record contain only the selector and the alias.
  const write=async()=>{
   let applied=false;
   const update=(input:unknown)=>{
    if(current && !current())return input;
    const previous=asRecord(input);
    applied=true;
    if((alias||undefined)===previous?.[selector])return input;
    const valid=Object.entries(previous??{}).filter(([entry,name])=>entry!==selector && digestPattern.test(entry) && isStoredAlias(name));
    const next=Object.fromEntries(valid.slice(-(alias?maxAliases-1:maxAliases)));
    if(alias)next[selector]=alias;
    return next;
   };
   if(store?.update)await store.update('aliases',update);
   else if(store){
    const input=await store.read('aliases'),next=update(input);
    if(next!==input)await store.write('aliases',next);
   }else this.#aliases=update(this.#aliases) as Record<string,string>;
   return applied;
  };
  const result=this.#aliasWrite.then(write).catch(()=>false);
  this.#aliasWrite=result.then(()=>{});
  return result;
 }
}
