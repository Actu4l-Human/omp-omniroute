import {createHmac,randomBytes} from 'node:crypto';
import type {ExtensionAPI,ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import type {Model,StreamOptions} from '@oh-my-pi/pi-ai';
import type * as retryFallbackSdk from '@oh-my-pi/pi-coding-agent/session/retry-fallback-chains';
import {calibration,isReplayedRequest,measureContext} from './context-metrics.ts';
import {branchRevision,recoveryJournal,rememberHint,type RecoveryState,type Reference} from './recovery.ts';
import {PROVIDER} from './catalog.ts';
import {nonnegative} from './cost.ts';
import {OMNIROUTE_TOOL_NAME_SET} from './doctor.ts';
import {MODEL_UNAVAILABLE_MESSAGE} from './gateway.ts';
import {unpricedDiscards,type RequestInspection} from './history.ts';
import {contextEvidence,exactHostModel,modelCoolingDown,preservesWireId} from './model-diagnostics.ts';
import {contextFitter} from './model-windows.ts';
import {describeDailyEvidence} from './usage-evidence.ts';
import type {Operation,OperationCommand} from './operations.ts';
import type {Registration} from './registration.ts';
import {displayModelId} from './role-diagnostics.ts';
import {sessionTag,suppliedTokenValue,type RequestRecord} from './telemetry.ts';
import type {UsageInsights} from './usage-insights.ts';

interface Sample {
  scope:string;id:string;failed:boolean;elapsed:number;ttft?:number;speed?:number;cacheRead?:number;retries:number;
  measurement?:RequestRecord['measurement'];route?:string;routeProvider?:string;
}
interface Stats {
  samples:number;completed:number;failureRate:number;latencyMs?:number;ttftMs?:number;tokensPerSecond?:number;retries:number;cacheRead?:number;
}
interface Totals {requests:number;reportedUsd?:number;estimatedUsd?:number;unpriced:number}
interface Ledger extends RecoveryState {wires:Map<string,Totals>;warned:Set<string>}
type Capture={measure?:(row:RequestRecord)=>RequestRecord['measurement'];turn?:FallbackTurn;arm?:FallbackArm};
interface FallbackArm {model:string;role:string;lifetime:AbortSignal;observed?:true}
interface FallbackTurn {
  current:()=>boolean;
  inFlight:number;
  ambiguous?:true;
  candidate?:{arm:FallbackArm;confirm:()=>void};
}
interface Timeline {
  modelRejection?:{model:string;wire:string;generation:number|undefined};
  rows:{cells:string[]}[];samples:Sample[];timers:Map<string,number>;fallback?:string;mode?:string;lastTurn?:number;lastScope?:string;
}
const money=(usd?:number)=>usd===undefined?'unknown':`$${Number(usd.toPrecision(8))}`;
const stat=(value?:number)=>value===undefined?'—':String(Number(value.toFixed(1)));
function median(values:number[]){
  if(!values.length)return;
  values.sort((a,b)=>a-b);
  const at=Math.floor(values.length/2);
  return values.length%2?values[at]:(values[at]+values[at-1])/2;
}

export function incrementalCacheHit(row:RequestRecord):boolean {
  return !row.idempotentReplay && (row.cacheHit===true || row.cacheStatus==='hit') && row.reportedCostSource==='cache-hit' && row.reportedUsd===0;
}

export function reportedReplyUsd(row:RequestRecord):number|undefined {
  return isReplayedRequest(row)?incrementalCacheHit(row)?0:undefined:
    nonnegative(row.reportedUsd)??(row.cost.source==='reported'?nonnegative(row.cost.usd):undefined);
}

function observedTokenValue(row:RequestRecord,field:'output'|'cacheRead'):number|undefined {
  const source=row.tokenSources?.[field];
  if(source===undefined || source==='reported')return suppliedTokenValue(row,field);
}

function add(totals:Totals,row:RequestRecord){
  totals.requests++;
  const reported=reportedReplyUsd(row);
  const discarded=nonnegative(row.discardedAttempts?.reportedUsd);
  const estimate=isReplayedRequest(row)?undefined:nonnegative(row.estimatedUsd)??(row.cost.source==='estimated'?nonnegative(row.cost.usd):undefined);
  if(reported!==undefined || discarded!==undefined)totals.reportedUsd=(totals.reportedUsd??0)+(reported??0)+(discarded??0);
  if(estimate!==undefined)totals.estimatedUsd=(totals.estimatedUsd??0)+estimate;
  totals.unpriced+=Number(reported===undefined)+unpricedDiscards(row.discardedAttempts);
}

export interface ActivityReloadSnapshot {
  saltHex:string;
  ledgers:{scope:string;requests:number;reportedUsd?:number;estimatedUsd?:number;unpriced:number;fallbacks:number;
    hints:RecoveryState['hints'];layout?:RecoveryState['layout'];wires:[string,Totals][];warned:string[]}[];
  timeline:{rows:{cells:string[]}[];samples:Sample[];fallback?:string;mode?:string;lastTurn?:number;lastScope?:string};
}

/** Spend survives /clear within a binding. The activity pane and timers do not. */
export class Activity {
  readonly #provider:Registration;
  readonly #insights:UsageInsights;
  #salt=randomBytes(32);
  readonly #ledgers=new WeakMap<RequestInspection,Map<string,Ledger>>();
  readonly #timelines=new WeakMap<AbortSignal,Timeline>();
  readonly #seen=new WeakSet<RequestRecord>();
  readonly #pi?:ExtensionAPI;
  #ctx?:ExtensionContext;
  #journal?:ReturnType<typeof recoveryJournal>;
  #turn?:FallbackTurn;
  #fallbackArm?:FallbackArm;
  onChat?:(row:RequestRecord,key:string,wire?:string,revision?:number)=>(()=>boolean)|undefined;
  onLayout?:(layout:RecoveryState['layout'],ctx?:ExtensionContext)=>void;
  constructor(provider:Registration,insights:UsageInsights,pi?:ExtensionAPI){this.#provider=provider;this.#insights=insights;this.#pi=pi;}
  bind(ctx:ExtensionContext){
    this.#turn=undefined;
    this.#fallbackArm=undefined;
    this.#ctx=ctx;
    this.#journal=this.#pi && this.#provider.state.config.sessionRecovery?recoveryJournal(this.#pi,this.#provider,ctx):undefined;
    if(this.#journal)this.onLayout?.(undefined);
  }
  /** Tree navigation selects a different history; /clear only changes the wire. */
  navigate(ctx:ExtensionContext){
    this.#ledgers.delete(this.#provider.inspection);
    this.bind(ctx);
  }
  release(){this.#ctx=undefined;this.#journal=undefined;this.#turn=undefined;this.#fallbackArm=undefined;}
  snapshotReload():ActivityReloadSnapshot|undefined {
    const inspection=this.#provider.inspection;
    if(!inspection.binding)return;
    const ledgers=[...(this.#ledgers.get(inspection)??[])].map(([scope,ledger])=>({
      scope,requests:ledger.requests,reportedUsd:ledger.reportedUsd,estimatedUsd:ledger.estimatedUsd,
      unpriced:ledger.unpriced,fallbacks:ledger.fallbacks,hints:structuredClone(ledger.hints),layout:ledger.layout,
      wires:[...ledger.wires].map(([wire,totals])=>[wire,{...totals}] as [string,Totals]),warned:[...ledger.warned],
    }));
    const current=this.timeline(inspection);
    return {
      saltHex:this.#salt.toString('hex'),
      ledgers,
      timeline:{rows:structuredClone(current.rows),samples:structuredClone(current.samples),
        fallback:current.fallback,mode:current.mode,lastTurn:current.lastTurn,lastScope:current.lastScope},
    };
  }
  restoreReload(snapshot:ActivityReloadSnapshot|undefined):void {
    const inspection=this.#provider.inspection,signal=inspection.diagnosticSignal;
    if(!snapshot || !inspection.binding || !signal || signal.aborted)return;
    if(/^[0-9a-f]{64}$/.test(snapshot.saltHex))this.#salt=Buffer.from(snapshot.saltHex,'hex');
    if(snapshot.ledgers.length){
      const restored=new Map<string,Ledger>();
      for(const item of snapshot.ledgers){
        restored.set(item.scope,{
          requests:item.requests,reportedUsd:item.reportedUsd,estimatedUsd:item.estimatedUsd,
          unpriced:item.unpriced,fallbacks:item.fallbacks,hints:structuredClone(item.hints),layout:item.layout,
          wires:new Map(item.wires.map(([wire,totals])=>[wire,{...totals}])),warned:new Set(item.warned),
        });
      }
      this.#ledgers.set(inspection,restored);
    }
    this.#timelines.set(signal,{
      rows:structuredClone(snapshot.timeline.rows),samples:structuredClone(snapshot.timeline.samples),
      timers:new Map(),fallback:snapshot.timeline.fallback,mode:snapshot.timeline.mode,
      lastTurn:snapshot.timeline.lastTurn,lastScope:snapshot.timeline.lastScope,
    });
  }
  armFallback(model:string|undefined,role:string,lifetime:AbortSignal):void {
    this.#fallbackArm=model?{model,role,lifetime}:undefined;
  }
  startFallbackTurn(ctx:ExtensionContext):void {
    this.endFallbackTurn();
    const provider=this.#provider,inspection=provider.inspection,signal=inspection.diagnosticSignal;
    const revision=branchRevision(ctx),registry=ctx.modelRegistry,credentials=registry?.authStorage?.credentials;
    const generation=credentials?.generation,state=provider.state;
    if(!signal || signal.aborted || ctx.agent?.kind!=='main' || !provider.ownsSource(ctx))return;
    this.#turn={inFlight:0,current:()=>!signal.aborted && inspection===provider.inspection && state===provider.state &&
      !state.config.noLog && state.config.inspectRequests && branchRevision(ctx)===revision && registry===ctx.modelRegistry &&
      credentials===registry?.authStorage?.credentials && generation===credentials?.generation && provider.ownsSource(ctx)};
  }
  endFallbackTurn():void {
    this.#turn=undefined;
    // Once a candidate has completed, a later turn cannot disambiguate a delayed event.
    if(this.#fallbackArm?.observed) this.#fallbackArm=undefined;
  }
  async confirmFallback(ctx:ExtensionContext,role:string,model:Promise<string|undefined>):Promise<void> {
    const turn=this.#turn,candidate=turn?.candidate,arm=this.#fallbackArm;
    if(!turn || !candidate || arm!==candidate.arm || arm.role!==role || turn.inFlight || turn.ambiguous || !turn.current())return;
    const id=await model;
    if(this.#turn!==turn || this.#fallbackArm!==arm || turn.inFlight || turn.ambiguous || !turn.current() || arm.model!==id)return;
    const selected=ctx.models.current();
    if(selected?.provider!==PROVIDER || selected.id!==id || selected.baseUrl!==this.#provider.state.config.baseUrl)return;
    this.#fallbackArm=undefined;
    turn.candidate=undefined;
    candidate.confirm();
  }
  recover(key:string):Ledger|undefined{
    if(this.#journal?.live())return this.#ledger(this.#provider.inspection,key);
  }
  saveLayout(key:string,layout:RecoveryState['layout']){
    const state=this.recover(key);
    if(!state || layout===state.layout)return;
    state.layout=layout;this.#journal!.save(key,state);
  }
  checkpoint(key:string,kind:Reference,digest:string,status:string){
    const state=this.recover(key);
    if(state && rememberHint(state,kind,digest,status))this.#journal!.save(key,state);
  }
  capture(inspection:RequestInspection,model:Model,retention:StreamOptions['cacheRetention']):Capture|undefined{
    const ctx=this.#ctx,provider=this.#provider,{catalog,config}=provider.state;
    if(!ctx || inspection!==provider.inspection || !config.inspectRequests || model.baseUrl!==config.baseUrl)return;
    const turn=this.#turn,arm=this.#fallbackArm;
    if(turn && ++turn.inFlight>1)turn.ambiguous=true;
    const meta=catalog.metadata.get(model.id);
    if(!meta || meta.kind!=='chat')return turn?{turn,arm}:undefined;
    let estimated:number|undefined;
    try{
      const selected=ctx.models.current();
      if(selected?.provider===PROVIDER && selected.id===model.id && selected.api===model.api)estimated=ctx.getContextUsage()?.tokens;
    }catch{/* Missing host occupancy must not interrupt a stream. */}
    const compat=model.compat;
    const tier=retention==='long' && model.api==='anthropic-messages' &&
      !(compat && 'supportsLongCacheRetention' in compat && compat.supportsLongCacheRetention)?'short':retention;
    return {turn,arm,measure:row=>{
      if(catalog!==provider.state.catalog || provider.state.lastError || provider.state.lastGood || row.requestedModel!==model.id)return;
      return measureContext(row,estimated,meta,config.bypassCache?undefined:model.promptCache,tier);
    }};
  }
  calibration(id:string,scope:string|undefined){
    if(this.#provider.state.config.inspectRequests)return calibration(this.timeline().samples,id,scope);
  }
  scope(key:string){return createHmac('sha256',this.#salt).update(key).digest('hex');}
  timeline(inspection=this.#provider.inspection):Timeline{
    const signal=inspection.diagnosticSignal;
    const existing=signal && this.#timelines.get(signal);
    if(existing)return existing;
    const value:Timeline={rows:[],samples:[],timers:new Map()};
    if(signal && !signal.aborted)this.#timelines.set(signal,value);
    return value;
  }
  note(event:string,detail:string,inspection=this.#provider.inspection){
    if(!this.#provider.state.config.inspectRequests || !inspection.binding)return;
    const {rows}=this.timeline(inspection);
    rows.unshift({cells:[new Date().toISOString().slice(11,19),event,detail]});
    if(rows.length>100)rows.pop();
  }
  #ledger(inspection:RequestInspection,key:string){
    const scope=this.scope(key);
    let ledgers=this.#ledgers.get(inspection);
    if(!ledgers)this.#ledgers.set(inspection,ledgers=new Map());
    let ledger=ledgers.get(scope);
    if(!ledger){
      const restored=inspection===this.#provider.inspection?this.#journal?.read(key):undefined;
      ledger={requests:0,unpriced:0,fallbacks:0,hints:[],...restored,wires:new Map(),warned:new Set()};
      ledgers.set(scope,ledger);
      if(ledgers.size>64)ledgers.delete(ledgers.keys().next().value!);
    }
    this.timeline(inspection).lastScope=scope;
    return ledger;
  }
  operationCost(inspection:RequestInspection,key:string,usd:number){
    if(!inspection.binding || !this.#provider.state.config.inspectRequests || nonnegative(usd)===undefined)return;
    const ledger=this.#ledger(inspection,key);
    ledger.reportedUsd=(ledger.reportedUsd??0)+usd;
    if(inspection===this.#provider.inspection)this.#journal?.save(key,ledger);
    this.note('operation_charge',`Reported ${money(usd)} · extension operation`,inspection);
  }
  modelUnavailable(ctx:ExtensionContext):boolean{
    const provider=this.#provider,{config,settingsUnreadable}=provider.state;
    if(!config.inspectRequests || settingsUnreadable || ctx.agent?.kind!=='main')return false;
    const signal=provider.inspection.diagnosticSignal;
    const rejection=signal && !signal.aborted && this.#timelines.get(signal)?.modelRejection;
    if(!rejection || !provider.ownsSource(ctx) || provider.wireSessionId(ctx)!==rejection.wire ||
      ctx.modelRegistry.authStorage?.credentials?.generation!==rejection.generation)return false;
    const model=ctx.models.current();
    return model?.provider===PROVIDER && model.baseUrl===config.baseUrl && model.id===rejection.model;
  }
  clearModelRejection():void{
    const signal=this.#provider.inspection.diagnosticSignal;
    const timeline=signal && this.#timelines.get(signal);
    if(timeline)delete timeline.modelRejection;
  }
  observe(inspection:RequestInspection,row:RequestRecord,key?:string,wire?:string,capture?:Capture,primary=false):void{
    if(!inspection.binding || !this.#provider.state.config.inspectRequests || this.#seen.has(row))return;
    this.#seen.add(row);
    const turn=capture?.turn;
    if(turn)turn.inFlight--;
    const successful=(row.outcome==='stop' || row.outcome==='toolUse' || row.outcome==='length') && (row.status??200)<400;
    const arm=capture?.arm;
    if(turn && successful && (!key || !primary || turn!==this.#turn)){
      turn.ambiguous=true;
      if(arm && arm.model===row.requestedModel && this.#fallbackArm===arm)this.#fallbackArm=undefined;
    }
    const modelRejected=row.gatewayErrorCode==='model_not_supported';
    if(modelRejected)this.note('chat_failure',MODEL_UNAVAILABLE_MESSAGE,inspection);
    if(primary && inspection===this.#provider.inspection){
      const timeline=this.timeline(inspection);
      if(modelRejected && row.outcome==='error' && wire){
        timeline.modelRejection={model:row.requestedModel,wire,generation:this.#ctx?.modelRegistry?.authStorage?.credentials?.generation};
      }else delete timeline.modelRejection;
    }
    if(row.accountFallbacks || row.fallbackAttempts || row.sameAccountRetries){
      this.note('gateway_routing',`Gateway fallback attempts: ${row.fallbackAttempts??'unknown'} · account changes: ${row.accountFallbacks??'unknown'} · same-account retries: ${row.sameAccountRetries??'unknown'}`,inspection);
    }
    if(!key)return;
    const scope=this.scope(key),ledger=this.#ledger(inspection,key);
    add(ledger,row);
    ledger.fallbacks+=row.fallbackAttempts??row.accountFallbacks??0;
    if(inspection===this.#provider.inspection){
      this.#journal?.save(key,ledger);
      const ctx=this.#ctx;
      const matchingTurn=primary && turn && turn===this.#turn && !turn.ambiguous && turn.current();
      if(capture?.measure && this.#provider.ownsCatalog(key))row.measurement=capture.measure(row);
      const eligible=matchingTurn && ctx && wire && this.#provider.wireSessionId(ctx)===wire && successful &&
        arm && arm===this.#fallbackArm && arm.lifetime===inspection.diagnosticSignal && !arm.lifetime.aborted && arm.model===row.requestedModel;
      // An applied arm can survive cancellation, but never relabel a later reply once a candidate completed.
      const catalog=this.#provider.state.catalog;
      const evidence:{confirmed?:true}|undefined=eligible && !arm.observed && this.onChat && this.#provider.ownsCatalog(key)?(row.hostFallback={}):undefined;
      const confirm=this.onChat?.(row,key,wire,ctx?.modelRegistry?.authStorage?.credentials?.generation);
      if(eligible){
        if(arm.observed)turn.ambiguous=true;
        arm.observed=true;
        turn.candidate=evidence && confirm?{arm,confirm:()=>{
          if(catalog===this.#provider.state.catalog && confirm())evidence.confirmed=true;
        }}:undefined;
      }
    }
    if(wire){
      const tag=sessionTag(wire),totals=ledger.wires.get(tag)??{requests:0,unpriced:0};
      add(totals,row);ledger.wires.set(tag,totals);
      if(ledger.wires.size>64)ledger.wires.delete(ledger.wires.keys().next().value!);
    }
    if(row.outcome==='aborted' || isReplayedRequest(row) || !displayModelId(row.requestedModel,[key,wire]))return;
    const {samples}=this.timeline(inspection);
    const failed=row.outcome==='error' || (row.status??0)>=400;
    const generation=row.ttftMs===undefined?0:row.elapsedMs-row.ttftMs;
    const output=generation>0?observedTokenValue(row,'output'):undefined;
    samples.push({scope,id:row.requestedModel,failed,elapsed:row.elapsedMs,ttft:row.ttftMs,
      speed:output?1000*output/generation:undefined,
      cacheRead:observedTokenValue(row,'cacheRead'),retries:row.retries?.count??0,
      measurement:row.measurement,route:row.measurement?row.servedModel:undefined,
      routeProvider:row.providerSource==='header'?row.upstreamProvider:undefined});
    if(samples.length>100)samples.shift();
  }
  models(inspection:RequestInspection,scope:string|undefined){
    const result=new Map<string,Stats>();
    if(!scope || !this.#provider.state.config.inspectRequests)return result;
    const groups=new Map<string,Sample[]>();
    for(const sample of this.timeline(inspection).samples){
      if(sample.scope!==scope)continue;
      const group=groups.get(sample.id);
      if(group)group.push(sample);else groups.set(sample.id,[sample]);
    }
    for(const [id,rows] of groups){
      const successful=rows.filter(row=>!row.failed);
      let cacheRead:number|undefined;
      for(const row of successful)if(row.cacheRead!==undefined)cacheRead=(cacheRead??0)+row.cacheRead;
      result.set(id,{samples:rows.length,completed:successful.length,failureRate:(rows.length-successful.length)/rows.length,
        latencyMs:median(successful.map(row=>row.elapsed)),ttftMs:median(successful.flatMap(row=>row.ttft??[])),
        tokensPerSecond:median(successful.flatMap(row=>row.speed??[])),cacheRead,
        retries:rows.reduce((n,row)=>n+row.retries,0)});
    }
    return result;
  }
  currentModels(scope:string|undefined){return this.models(this.#provider.inspection,scope);}
  totals(scope:string|undefined):Ledger|undefined;
  totals(scope:string|undefined,tag:string):Totals|undefined;
  totals(scope:string|undefined,tag?:string){
    const ledger=scope?this.#ledgers.get(this.#provider.inspection)?.get(scope):undefined;
    return tag?ledger?.wires.get(tag):ledger;
  }
  overview(inspection:RequestInspection,scope?:string){
    const {mode,fallback}=this.timeline(inspection);
    const ledger=scope?this.#ledgers.get(inspection)?.get(scope):undefined;
    return {mode,fallback,requests:ledger?.requests??0,reportedUsd:ledger?.reportedUsd,estimatedUsd:ledger?.estimatedUsd};
  }
  guard(ctx:ExtensionContext,key:string){
    if(this.#provider.ownsSource(ctx))return this.restriction(key,ctx);
  }
  restriction(key:string,ctx?:ExtensionContext){
    const provider=this.#provider,{config}=provider.state;
    if(!config.dailyBudgetUsd && !config.sessionBudgetUsd)return;
    const ledger=this.#ledgers.get(provider.inspection)?.get(this.scope(key))??
      (ctx?.hasUI && provider.inspection.binding?this.#ledger(provider.inspection,key):this.recover(key));
    const reading=config.dailyBudgetUsd?this.#insights.signals(key):undefined;
    const daily=reading && (!reading.dailyReset || reading.dailyReset>Date.now())?reading.dailyUsd:undefined;
    const rows=[['session',ledger?.reportedUsd,config.sessionBudgetUsd],['daily',daily,config.dailyBudgetUsd]] as const;
    for(const [period,spent,limit] of rows){
      if(!limit)continue;
      const exceeded=spent!==undefined && spent>=limit;
      const message=exceeded?`omniroute ${period} budget reached (${money(spent)} observed, ${money(limit)} threshold).`:
        spent===undefined?`Unknown or stale ${period} spend. Check /omniroute usage guard; this is not a hard limit.`:undefined;
      if(!message)continue;
      if(exceeded && config.budgetGuard==='block')return `${message} New paid action refused.`;
      if(ctx?.hasUI && !ledger?.warned.has(message)){
        ctx.ui.notify(message,'warning');
        if(ledger && ledger.warned.size<16)ledger.warned.add(message);
      }
    }
  }
  reportTimeline(op:Operation){
    return op.report({title:'omniroute · activity',headers:['UTC','Event','Details'],rows:op.config.inspectRequests?this.timeline().rows:[],
      notes:['Last 100 local events. OMP fallback is separate from gateway account retries.'],empty:'No events retained for this session. Check /omniroute setup controls inspect.'});
  }
}

async function performanceAlternative(op:Operation,stats:ReadonlyMap<string,Stats>){
  const {ctx,catalog,config}=op,selected=ctx.models.current();
  if(selected?.provider!==PROVIDER || !op.catalogCurrent() || op.spendSignals?.keyBlocked)return;
  const current=stats.get(selected.id);
  if(!current || current.samples<3 || stats.size<2)return;
  const fit=await contextFitter(ctx,op.profileDir);
  if(!op.catalogCurrent() || op.spendSignals?.keyBlocked)return;
  const active=ctx.models.current();
  if(active?.provider!==PROVIDER || active.id!==selected.id || active.api!==selected.api || (active.kind??'chat')!=='chat' ||
    active.baseUrl!==config.baseUrl || !preservesWireId(active))return;
  const source=catalog.models.find(row=>row.kind==='chat' && row.id===active.id && row.api===active.api),sourceDetails=catalog.metadata.get(active.id);
  if(!source || sourceDetails?.kind!=='chat')return;
  const usage=ctx.getContextUsage();
  const sourceWindow=contextEvidence(sourceDetails,active,usage?.contextWindow,source.maxContextWindow).usableInput;
  if(sourceWindow===undefined)return;
  const required=Math.max(sourceWindow,nonnegative(usage?.tokens)??0),available=ctx.models.list();
  let best:{id:string;stats:Stats}|undefined;
  for(const [id,row] of stats){
    if(id===active.id || row.completed<3 || row.failureRate>current.failureRate || op.hasSecret(id) || op.spendSignals?.blockedModels.has(id))continue;
    const target=catalog.models.find(model=>model.kind==='chat' && model.id===id),details=catalog.metadata.get(id);
    if(!target || details?.kind!=='chat' || source.reasoning && !target.reasoning || source.supportsTools===true && target.supportsTools!==true ||
      !source.input.every(value=>target.input.includes(value)))continue;
    const model=exactHostModel(available,target,false,row=>row.baseUrl===config.baseUrl && preservesWireId(row) && !modelCoolingDown(ctx,row));
    if(!model)continue;
    const window=contextEvidence(details,fit(model),undefined,target.maxContextWindow).usableInput;
    if(window===undefined || window<required)continue;
    if(!best || row.failureRate<best.stats.failureRate || row.failureRate===best.stats.failureRate && row.latencyMs!<best.stats.latencyMs!)best={id,stats:row};
  }
  if(!best)return;
  const lowerFailures=best.stats.failureRate<current.failureRate;
  if(lowerFailures || current.latencyMs && best.stats.latencyMs!<current.latencyMs*.8)
    return `Consider ${best.id}: ${lowerFailures?'lower observed failure rate':'lower median latency'}. Verify availability and quality; no model was changed.`;
}
async function performanceReport(op:Operation){
  const stats=op.activity!.currentModels(op.activityScope),notes=['Per requested model · last 100 measured attempts in this session. Medians exclude failed, aborted and synthetic cache timings.',
    'Token statistics include observed unmarked counters, not estimates or unknown counts. They do not verify metering.'];
  const alternative=await performanceAlternative(op,stats);
  if(alternative)notes.push(alternative);
  await op.report({title:'omniroute · model performance',headers:['Model','Samples','Failure %','Latency ms','TTFT ms','Observed tokens/s'],
    rows:[...stats].map(([model,row])=>({cells:[model,String(row.samples),stat(100*row.failureRate),stat(row.latencyMs),stat(row.ttftMs),stat(row.tokensPerSecond)],
      details:[`Retries: ${row.retries} · prompt cache read: ${row.cacheRead===undefined?'not observed':`${row.cacheRead} observed tokens`}`]})),notes,empty:'No measured chat requests for the active credential.'});
}
export const activityCommands:OperationCommand[]=[
  {name:'requests performance',noArguments:true,description:'Compare measured per-model performance and compatible alternatives',run:performanceReport},
  {name:'requests timeline',noArguments:true,description:'Inspect recent OMP and gateway retries, fallback and tool activity',run:op=>op.activity!.reportTimeline(op)},
  {name:'usage guard',noArguments:true,description:'Review observed session and daily spend and new-action policy',async run(op){
    const total=op.activity!.totals(op.activityScope),daily=op.spendSignals;
    await op.report({title:`omniroute · budget · ${op.config.budgetGuard}`,headers:['Scope','Reported','Warning threshold'],rows:[
      {cells:['Session',money(total?.reportedUsd),money(op.config.sessionBudgetUsd)],details:[`Estimates: ${money(total?.estimatedUsd)}; unpriced attempts: ${total?.unpriced??0}`]},
      {cells:['Daily',money(daily?.dailyUsd),money(op.config.dailyBudgetUsd)],details:[describeDailyEvidence(daily)]}],
      notes:['Only observed charges for this credential count. Estimates are not a bill. No reservation, host-wide limit or hidden polling.',
        'Read /omniroute usage spend 1d or /omniroute usage for a daily observation. Missing spend is unknown.']});
  }},
  {name:'usage reconcile',noArguments:true,description:'Compare local charges to the gateway’s current tagged session (manual read)',async run(op){
    if(!op.sessionTag || !op.reconcileSession){op.notify('Start a tagged omniroute session first.','warning');return;}
    const gateway=await op.reconcileSession();if(!op.current())return;
    const local=op.activity!.totals(op.activityScope,op.sessionTag);
    await op.report({title:'omniroute · reconciliation',headers:['Current key and wire','Requests','Reported','Unpriced'],rows:[
      {cells:['Local inspection',String(local?.requests??0),money(local?.reportedUsd),String(local?.unpriced??0)]},
      {cells:['Gateway sessions',stat(gateway.requests),money(gateway.reportedUsd),stat(gateway.unpriced)]}],
      notes:[`${gateway.incomplete || !local || local.unpriced || local.requests!==gateway.requests?'Partial coverage. ':''}Gateway request-time spend and locally observed charges are not settled billing. Untagged requests are excluded.`,
        ...(op.config.webSearch?['Search-response subtotals are key-wide and separate. See /omniroute online search stats.']:[])]});
  }},
];

export function registerActivity(pi:ExtensionAPI,provider:Registration,activity:Activity){
  const live=(ctx:ExtensionContext)=>provider.ownsSource(ctx) && provider.state.config.inspectRequests && ctx.agent?.kind!=='sub';
  const selected=(ctx:ExtensionContext)=>ctx.models.current()?.provider===PROVIDER;
  let parser:Promise<typeof retryFallbackSdk|undefined>|undefined;
  const routed=(value:string)=>value.startsWith(`${PROVIDER}/`);
  async function selector(pattern:string,ctx:ExtensionContext):Promise<string|undefined>{
    if(!routed(pattern))return;
    const {catalog}=provider.state,raw=pattern.slice(PROVIDER.length+1);
    if(catalog.metadata.has(raw) && displayModelId(raw,[]))return raw;
    if(!process.versions.bun)return;
    const parse=(await (parser??=import('@oh-my-pi/pi-coding-agent/session/retry-fallback-chains').catch(()=>undefined)))?.parseRetryFallbackSelector;
    if(!parse || !live(ctx) || catalog!==provider.state.catalog)return;
    const target=parse(pattern,{find:(name,id)=>{
      if(name!==PROVIDER || !catalog.metadata.has(id))return;
      const model=ctx.modelRegistry.find(name,id);
      if(model?.id===id && model.provider===name && model.baseUrl===provider.state.config.baseUrl)return model;
    }});
    if(target?.provider===PROVIDER && catalog.metadata.has(target.id) && displayModelId(target.id,[]))return target.id;
  }
  pi.on('turn_start',(_e,ctx)=>{if(live(ctx))activity.startFallbackTurn(ctx);});
  pi.on('agent_end',(_e,ctx)=>{if(live(ctx))activity.endFallbackTurn();});
  pi.on('retry_fallback_applied',async(e,ctx)=>{
    if(!live(ctx) || ![e.from,e.to].some(routed))return;
    const lifetime=provider.inspection.diagnosticSignal;
    const reason=/rate.limit|429/i.test(e.reason??'')?'rate limit':/timeout|timed out/i.test(e.reason??'')?'timeout':'OMP retry policy';
    const [from,to]=await Promise.all([selector(e.from,ctx),selector(e.to,ctx)]);
    if(!lifetime || lifetime.aborted || !live(ctx))return;
    if(e.role!=='advisor')activity.armFallback(to,e.role,lifetime);
    const text=`${from??'another model'} → ${to??'another model'} · ${reason}`;
    activity.timeline().fallback=text;activity.note(e.type,text);
  });
  pi.on('retry_fallback_succeeded',async(e,ctx)=>{
    if(!live(ctx) || !routed(e.model) && !activity.timeline().fallback)return;
    const lifetime=provider.inspection.diagnosticSignal;
    const model=selector(e.model,ctx);
    if(e.role!=='advisor')await activity.confirmFallback(ctx,e.role,model);
    const id=await model;
    if(!lifetime || lifetime.aborted || !live(ctx))return;
    const text=`Recovered on ${id??'another model'}`;
    activity.timeline().fallback=text;activity.note(e.type,text);
  });
  pi.on('credential_disabled',(e,ctx)=>{
    if(e.provider!==PROVIDER || !provider.ownsDiagnostics(ctx))return;
    activity.note(e.type,'Credential disabled by OMP');
    if(ctx.hasUI && ctx.agent?.kind==='main')ctx.ui.notify('omniroute credential disabled. Check /omniroute doctor or /login omniroute.','warning');
  });
  pi.on('after_provider_response',(e,ctx)=>{
    if(!live(ctx) || !selected(ctx) || !Number.isInteger(e.status) || e.status<100 || e.status>599)return;
    const cred=typeof e.credentialId==='number' && Number.isSafeInteger(e.credentialId)?` · cred #${e.credentialId}`:'';
    activity.note(e.type,`Host HTTP ${e.status}${cred}`);
  });
  pi.on('auto_retry_start',(e,ctx)=>{if(live(ctx) && selected(ctx))activity.note(e.type,`OMP attempt ${e.attempt}/${e.maxAttempts} · ${e.delayMs} ms delay`);});
  pi.on('auto_retry_end',(e,ctx)=>{if(live(ctx) && selected(ctx))activity.note(e.success?'retry_succeeded':'retry_failed',`OMP attempt ${e.attempt}`);});
  pi.on('tool_execution_start',(e,ctx)=>{
    if(!live(ctx) || !selected(ctx))return;
    const {timers}=activity.timeline();if(timers.size<128)timers.set(activity.scope(e.toolCallId),performance.now());
  });
  pi.on('tool_execution_end',(e,ctx)=>{
    if(!live(ctx))return;
    const {timers}=activity.timeline(),id=activity.scope(e.toolCallId),start=timers.get(id);
    if(start===undefined)return;timers.delete(id);
    const tool=OMNIROUTE_TOOL_NAME_SET.has(e.toolName) || /^(?:read|write|edit|bash|find|grep|task|web_search|eval|video_read)$/.test(e.toolName)?e.toolName:'tool';
    activity.note(e.type,`${tool} · ${e.isError?'failed':'completed'} · ${Math.round(performance.now()-start)} ms · cost not attributed`);
  });
  pi.on('mode_changed',(e,ctx)=>{
    if(!live(ctx))return;
    const name=(['plan','vibe','precise','goal','loop'] as const).find(key=>e.state[key]?.status==='active')??'normal';
    activity.timeline().mode=name;activity.note(e.type,name);
  });
  pi.on('cache_warming_decision',(e,ctx)=>{
    if(!provider.ownsSource(ctx) || !selected(ctx))return;
    const policy=provider.state.config.cacheWarming;
    const known=!!e.method && e.warmCost>0 && e.missCost>0 && e.spentCost>=0 && e.continuationProbability>=0 && e.continuationProbability<=1 &&
      [e.warmCost,e.missCost,e.spentCost].every(Number.isFinite);
    const stop=policy==='off' || policy==='economical' && e.action==='warm' && (!known || e.spentCost+e.warmCost>=e.missCost*e.continuationProbability);
    activity.note(e.type,`${stop?'stop':e.action} · ${known?`refresh ${money(e.warmCost)} vs miss ${money(e.missCost)} · spent ${money(e.spentCost)}`:'economics unknown'}`);
    if(stop && e.action!=='stop')return {action:'stop'};
  });
  pi.on('session_stop',(e,ctx)=>{
    if(!live(ctx) || !selected(ctx) || e.signal?.aborted || e.session_id!==ctx.sessionManager.getSessionId())return;
    const timeline=activity.timeline();if(timeline.lastTurn===e.turn_id)return;
    timeline.lastTurn=e.turn_id;activity.note(e.type,'Turn settled');
    if(!ctx.hasUI)return;
    const {samples,lastScope}=timeline,{sessionSummary,sessionBudgetUsd}=provider.state.config;
    const model=ctx.models.current();
    if(model && model.baseUrl===provider.state.config.baseUrl && lastScope && !provider.state.lastGood && !provider.state.lastError){
      const factor=activity.calibration(model.id,lastScope)?.factor;
      const usage=factor && ctx.getContextUsage();
      if(usage && factor && typeof usage.tokens==='number' && usage.tokens>0 && usage.contextWindow>0){
        const {catalog}=provider.state,meta=catalog.metadata.get(model.id);
        const mapped=catalog.models.find(row=>row.kind==='chat' && row.id===model.id && row.api===model.api);
        const usable=meta && preservesWireId(model)?contextEvidence(meta,model,usage.contextWindow,mapped?.maxContextWindow).usableInput:undefined;
        const limit=usable!==undefined?Math.min(usage.contextWindow,usable):usage.contextWindow;
        if(usage.tokens<usage.contextWindow && Math.ceil(usage.tokens*factor)>=limit)
          ctx.ui.notify('omniroute: Recent prompt counts suggest the next turn may exceed the context window before automatic compaction. Use /compact or switch models.','warning');
      }
    }
    const totals=activity.totals(lastScope);
    if(sessionSummary)ctx.ui.notify(`omniroute · Session summary: ${samples.length} recent requests · ${samples.filter(s=>s.failed).length} failures. Last observed key: ${money(totals?.reportedUsd)} reported, ${money(totals?.estimatedUsd)} estimated separately.`,'info');
    if(sessionBudgetUsd && totals?.reportedUsd!==undefined && totals.reportedUsd>=sessionBudgetUsd)
      ctx.ui.notify('omniroute session budget reached. Check /omniroute usage guard before new requests.','warning');
  });
}
