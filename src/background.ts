import type {AsyncJobSnapshot,AsyncJobSnapshotItem,ExtensionAPI,ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import {asRecord,classifyGatewayError,GatewayError,isFalJobId} from './gateway.ts';
import type {Operation,OperationCommand,OperationReport} from './operations.ts';
import type {Registration} from './registration.ts';
import type {ResultCardDetails} from './result-cards.ts';

export const statusTimeoutMs=15000;
const monitorDuration=30*60_000;
const stopNote='No remote cancellation was sent.';
const monitorStatusKey='omniroute-monitors';
const monitorPath='/omniroute jobs monitors';
const silentChoice='Silent · terminal only (no model turn)';
const nativeChoice='Native · OMP /jobs (may start a paid model turn)';
export interface MonitorStatus {status:string;phase:'waiting'|'completed'|'failed';detail?:string;resultCard?:ResultCardDetails}
type StatusReader=(op:Operation)=>Promise<MonitorStatus>;
type Resume=NonNullable<Operation['resume']>;
type Progress=(text:string)=>void|Promise<void>;
type TerminalDelivery=(result:MonitorStatus,elapsedMs:number,signal:AbortSignal)=>Promise<boolean>;
type Delivery='native'|'silent';
type Schedule=(callback:()=>void,ms:number)=>()=>void;
type Credentials=NonNullable<ExtensionContext['modelRegistry']['authStorage']>['credentials'];

function pause(ms:number,signal:AbortSignal,schedule:Schedule){
  if(signal.aborted)return;
  const {promise,resolve}=Promise.withResolvers<void>();
  const cancel=schedule(done,ms);
  function done(){cancel();signal.removeEventListener('abort',done);resolve();}
  signal.addEventListener('abort',done,{once:true});
  return promise;
}

class MonitorFailure extends Error {
  readonly lostScope:boolean;
  constructor(message:string,lostScope:boolean){super(message);this.lostScope=lostScope;}
}

/** Only the status reader is retried. Neither admission nor submission occurs here. */
export function monitorRemote(resume:Resume,signal:AbortSignal,reference:string,read:StatusReader,progress:Progress,
  onTerminal?:TerminalDelivery):Promise<string>{
  return pollRemote(resume,signal,reference,read,progress,(callback,ms)=>{
    const timer=setTimeout(callback,ms);
    return ()=>clearTimeout(timer);
  },onTerminal);
}

async function pollRemote(resume:Resume,signal:AbortSignal,reference:string,read:StatusReader,progress:Progress,schedule:Schedule,
  onTerminal?:TerminalDelivery):Promise<string>{
  if(signal.aborted)throw new MonitorFailure(`${reference}: monitoring stopped locally. ${stopNote}`,false);
  const startedAt=onTerminal?performance.now():0;
  const deadline=new AbortController(),cancel=schedule(()=>deadline.abort(),monitorDuration);
  const bounded=AbortSignal.any([signal,deadline.signal]);
  signal.addEventListener('abort',cancel,{once:true});
  const failure=(reason:string,lostScope=false)=>new MonitorFailure(`${reference}: ${reason}. ${stopNote}`,lostScope);
  const stop=()=>{
    if(signal.aborted)throw failure('monitoring stopped locally');
    if(deadline.signal.aborted)throw failure('local monitoring deadline reached; use watch again');
  };
  let backoff=1000,failures=0;
  try{
    while(true){
      stop();
      let result:MonitorStatus|undefined;
      try{
        result=await resume(bounded,read);
        stop();
        if(!result)throw new GatewayError('Lost scope','cancelled');
        failures=0;
      }catch(error){
        stop();
        if(error instanceof GatewayError && error.code==='cancelled')throw failure('the session, key or gateway changed',true);
        if(classifyGatewayError(error)!=='unreachable')throw failure('no matching, readable remote status; check ownership and retention');
        if(++failures>=3)throw failure('remote status unavailable after three consecutive attempts');
      }
      const message=result?`${reference}: ${result.status}${result.detail?` · ${result.detail}`:''}`:`${reference}: remote status unavailable; retrying`;
      try{await progress(message);}catch{stop();throw failure('the local monitor closed');}
      stop();
      if(onTerminal && result?.resultCard && result.phase!=='waiting'){
        try{await onTerminal(result,Math.max(0,Math.round(performance.now()-startedAt)),bounded);}
        catch{/* Presentation cannot change the remote outcome or cause another status read. */}
        stop();
      }
      if(result?.phase==='completed')return message;
      if(result?.phase==='failed')throw failure(result.status+(result.detail?` · ${result.detail}`:''));
      await pause(backoff,bounded,schedule);backoff=Math.min(30000,backoff*2);
    }
  }finally{signal.removeEventListener('abort',cancel);cancel();}
}

function nativeSnapshot(ctx:ExtensionContext){
  try{return ctx.getAsyncJobSnapshot?.()??null;}
  catch{return null;}
}

function nativeState(snapshot:AsyncJobSnapshot|null,id:string|undefined,ownerId:string|undefined){
  if(!id || !ownerId || !snapshot)return 'Snapshot unavailable';
  const matches=(job:AsyncJobSnapshotItem)=>job.id===id && job.type==='extension' && job.ownerId===ownerId;
  if(snapshot.running.some(job=>matches(job) && job.status==='running'))return 'Running';
  if(snapshot.recent.some(job=>matches(job) && (job.status==='completed' || job.status==='failed' || job.status==='cancelled')))
    return 'Finished';
  return 'Not in snapshot';
}

function displayJobId(id:string|undefined){
  // OMP auto-names extension jobs with one or two bounded slug tokens and an optional collision suffix.
  return id && /^[a-z0-9]{1,14}(?:-[a-z0-9]{1,14})?(?:-\d{1,16})?$/.test(id)?id:undefined;
}

interface MonitorScope {
  readonly ctx:ExtensionContext;
  readonly ownerId?:string;
  readonly signal:AbortSignal;
  readonly proof:string;
  readonly credentials?:Credentials;
  attached():boolean;
  live():boolean;
  owns(other:MonitorScope):boolean;
}
interface MonitorEntry {
  readonly scope:MonitorScope;
  readonly label:string;
  readonly target?:string;
  readonly delivery:Delivery;
  readonly controller:AbortController;
  status:string;
  nativeId?:string;
  unsubscribe?:()=>void;
}

export class MonitorManager {
  readonly #entries=new Map<string,MonitorEntry>();
  #epoch=0;
  #next=0;
  readonly #provider:Registration;

  constructor(provider:Registration){this.#provider=provider;}

  capture(ctx:ExtensionContext,signal:AbortSignal,proof:string):MonitorScope|undefined {
    const provider=this.#provider,{inspection,state}=provider,{baseUrl}=state.config;
    const binding=inspection.binding,owner=inspection.diagnosticSignal,epoch=this.#epoch;
    const {modelRegistry:registry,sessionManager:session,cwd,agent}=ctx;
    const sessionId=session.getSessionId(),wire=provider.wireSessionId(ctx);
    const credentials=registry.authStorage?.credentials,generation=credentials?.generation;
    if(!binding || !owner || !sessionId)return;
    const ownerId=agent?.id,kind=agent?.kind;
    const attached=()=>registry===ctx.modelRegistry && session===ctx.sessionManager && sessionId===session.getSessionId() &&
      ownerId===ctx.agent?.id && kind===ctx.agent?.kind;
    const live=()=>attached() && epoch===this.#epoch && !signal.aborted && !owner.aborted &&
      inspection===provider.inspection && binding===inspection.binding && state===provider.state && baseUrl===state.config.baseUrl &&
      cwd===ctx.cwd && (!session.getCwd || session.getCwd()===cwd) && wire===provider.wireSessionId(ctx) &&
      credentials===registry.authStorage?.credentials && generation===credentials?.generation && provider.ownsSource(ctx);
    return live()?{ctx,ownerId,signal:owner===signal?signal:AbortSignal.any([signal,owner]),proof,credentials,attached,live,
      owns:other=>other.ctx.sessionManager===session && other.ctx.modelRegistry===registry && other.ownerId===ownerId && other.proof===proof}:undefined;
  }

  invalidate(){
    this.#epoch++;
    for(const [id,entry] of this.#entries)this.#remove(id,entry,true);
  }

  #remove(id:string,entry:MonitorEntry,cancelNative:boolean){
    if(!this.#entries.delete(id))return;
    entry.unsubscribe?.();
    entry.controller.abort();
    if(cancelNative && entry.nativeId && entry.scope.attached()){
      try{entry.scope.ctx.cancelAsyncJob?.(entry.nativeId);}
      catch{/* The local poller has stopped even if the OMP job manager is closing. */}
    }
    if(entry.delivery==='silent'){
      try{this.#updateStatus(entry.scope.ctx);}
      catch{/* A closing terminal cannot undo local monitor removal. */}
    }
  }

  #updateStatus(ctx:ExtensionContext){
    let count=0;
    for(const entry of this.#entries.values())if(entry.delivery==='silent' && entry.scope.live())count++;
    ctx.ui.setStatus(monitorStatusKey,count?`${count} silent monitor${count===1?'':'s'} · ${monitorPath}`:undefined);
  }

  #prune(scope:MonitorScope){
    let snapshot:AsyncJobSnapshot|null|undefined;
    for(const [id,entry] of this.#entries){
      if(!entry.scope.live())this.#remove(id,entry,true);
      else if(entry.nativeId && scope.live() && scope.owns(entry.scope)){
        if(snapshot===undefined)snapshot=nativeSnapshot(scope.ctx);
        // The recent list is bounded; absence never proves a job stopped.
        if(nativeState(snapshot,entry.nativeId,scope.ownerId)==='Finished')this.#remove(id,entry,false);
      }
    }
    return snapshot??null;
  }

  rows(scope:MonitorScope):OperationReport['rows'] {
    const snapshot=this.#prune(scope),rows:OperationReport['rows']=[];
    if(scope.live())for(const [id,entry] of this.#entries)if(scope.owns(entry.scope)){
      rows.push({cells:[id,entry.label,entry.delivery,displayJobId(entry.nativeId)??'—',
        entry.delivery==='native'?nativeState(snapshot,entry.nativeId,scope.ownerId):'—',entry.status]});
    }
    return rows;
  }

  stop(scope:MonitorScope,id:string):boolean {
    this.#prune(scope);
    const entry=this.#entries.get(id);
    if(!scope.live() || !entry || !scope.owns(entry.scope))return false;
    this.#remove(id,entry,true);
    return true;
  }

  stopTarget(scope:MonitorScope,target:string):boolean {
    if(!scope.live())return false;
    for(const [id,entry] of this.#entries){
      if(entry.target!==target || !scope.owns(entry.scope) || !entry.scope.live())continue;
      this.#remove(id,entry,true);
      return true;
    }
    return false;
  }

  start(scope:MonitorScope,label:string,delivery:Delivery,resume:Resume,read:StatusReader,target?:string,onTerminal?:TerminalDelivery):
    {id:string;nativeId?:string}|undefined {
    this.#prune(scope);
    if(!scope.live())return;
    if(this.#entries.size>=8)return;
    for(const entry of this.#entries.values())if(scope.owns(entry.scope) &&
      (target!==undefined?entry.target===target:entry.target===undefined && entry.label===label))return;
    const {ctx}=scope,id=`m${++this.#next}`;
    const controller=new AbortController(),entry:MonitorEntry={scope,label,target,delivery,controller,status:'Checking status'};
    this.#entries.set(id,entry);
    const cancel=()=>this.#remove(id,entry,true);
    // A generation can cover several providers. Stop conservatively rather than
    // keep a watch alive across a possible credential rotation.
    const unsubscribe=scope.credentials?.onGeneration?.(cancel);
    scope.signal.addEventListener('abort',cancel,{once:true});
    entry.unsubscribe=()=>{unsubscribe?.();scope.signal.removeEventListener('abort',cancel);};
    const reconcileNative=()=>{
      if(entry.nativeId && nativeState(nativeSnapshot(ctx),entry.nativeId,scope.ownerId)==='Finished')this.#remove(id,entry,false);
    };
    const scopedResume:Resume=async(signal,work)=>{
      if(!scope.live() || signal.aborted)return;
      reconcileNative();
      if(signal.aborted)return;
      let result;
      try{
        result=await resume(signal,async fresh=>{
          if(!scope.live() || signal.aborted || !fresh.current())throw new GatewayError('Lost monitor scope','cancelled');
          return work(fresh);
        });
      }finally{
        if(entry.nativeId && !signal.aborted && scope.live())reconcileNative();
      }
      return scope.live() && !signal.aborted?result:undefined;
    };
    const progress=(text:string)=>{entry.status=text.slice(label.length+2);};
    let delivered=false;
    const deliver:TerminalDelivery|undefined=onTerminal?async(result,elapsedMs,signal)=>{
      if(!scope.live() || signal.aborted)return false;
      reconcileNative();
      if(signal.aborted)return false;
      try{delivered=await onTerminal(result,elapsedMs,signal);}
      finally{
        if(!scope.live())cancel();
        else if(!signal.aborted)reconcileNative();
      }
      return delivered && !signal.aborted;
    }:undefined;
    try {
      if(delivery==='silent'){
        this.#updateStatus(ctx);
        const schedule:Schedule=(callback,ms)=>{
          const timer=ctx.setTimeout(callback,ms);
          return ()=>ctx.clearTimer(timer);
        };
        void pollRemote(scopedResume,controller.signal,label,read,progress,schedule,deliver).then(
          result=>{if(!delivered && scope.live() && !controller.signal.aborted)ctx.ui.notify(result,'info');},
          (error:unknown)=>{
            if(scope.live() && !controller.signal.aborted && !(error instanceof MonitorFailure && error.lostScope))
              ctx.ui.notify(error instanceof MonitorFailure?error.message:`Monitoring stopped locally. ${stopNote}`,'warning');
          },
        ).finally(()=>this.#remove(id,entry,false)).catch(()=>{
          // The terminal surface may already be torn down; never deliver this via OMP jobs.
        });
      }else{
        entry.nativeId=ctx.startAsyncJob!(`omniroute · ${id} · ${label}`,async job=>{
          entry.nativeId=job.jobId;
          const nativeStopped=()=>this.#remove(id,entry,false);
          if(job.signal.aborted)nativeStopped();
          else job.signal.addEventListener('abort',nativeStopped,{once:true});
          const signal=AbortSignal.any([job.signal,controller.signal]);
          try {
            const result=await monitorRemote(scopedResume,signal,label,read,text=>{
              progress(text);return job.reportProgress(text);
            },deliver);
            if(!scope.live())cancel();
            return result;
          } catch(error) {
            if(!scope.live() || error instanceof MonitorFailure && error.lostScope)cancel();
            throw error;
          } finally {
            job.signal.removeEventListener('abort',nativeStopped);
            this.#remove(id,entry,false);
          }
        },{intent:'Status only. Local cancellation does not stop remote work.'});
      }
    }catch{cancel();return;}
    return {id,nativeId:entry.nativeId};
  }
}

/** One manager per extension instance, also installed when the first login activates it. */
export function registerMonitors(pi:ExtensionAPI,provider:Registration):MonitorManager {
  const manager=new MonitorManager(provider),reset=()=>manager.invalidate();
  pi.on('session_before_switch',reset);
  pi.on('session_before_branch',reset);
  pi.on('session_before_tree',reset);
  pi.on('session_before_shutdown',reset);
  pi.on('session_switch',reset);
  pi.on('session_branch',reset);
  pi.on('session_tree',reset);
  pi.on('session_clear',reset);
  pi.on('session_shutdown',reset);
  pi.on('resources_discover',event=>{if(event.reason==='reload')reset();});
  // OMP 19.7.1's built-in /reload keeps the extension runner attached.
  pi.on('input',event=>{
    if(event.source==='interactive' && /^\/reload(?:\s+(?:tree|keep))*\s*$/i.test(event.text.trim()))reset();
  });
  pi.on('message_end',(event,ctx)=>{
    if(ctx.agent?.kind!=='sub' && event.message.role==='assistant' && event.message.stopReason==='aborted')reset();
  });
  return manager;
}

const monitorUsage=`Usage: ${monitorPath} [list | stop [<local monitor ID>]]. Stopping a monitor does not cancel remote work.`;
export const monitorCommand:OperationCommand={
  name:'jobs monitors',description:'List or stop OmniRoute status monitors in this session. Remote work is not cancelled.',
  complete:prefix=>['list','stop'].filter(verb=>verb.startsWith(prefix)),
  async run(op,args){
    if(!op.current() || op.signal.aborted || op.fromTool || op.ctx.agent?.kind==='sub')return;
    const manager=op.monitors,scope=manager?.capture(op.ctx,op.signal,op.hash('status-monitors'));
    if(!manager || !scope){op.notify('No status monitor manager for this session.','warning');return;}
    const [verb,id,...extra]=args.trim().split(/\s+/);
    if(!verb || verb==='list' && !id){
      const rows=manager.rows(scope),notes=[monitorUsage];
      if(op.ctx.hasUI && op.ctx.mode==='tui' && rows.some(({cells})=>cells[3]!=='—'))
        notes.push('Match the OMP job ID (also in row Details) in OMP /jobs. Cancelling that local job stops status checks only.');
      await op.report({title:'OmniRoute status monitors',headers:['Local ID','Monitor','Delivery','OMP job ID','OMP state','Remote status'],rows,
        empty:'No active monitors for this session and credential.',notes});return;
    }
    if(verb!=='stop' || extra.length || id && !/^m[1-9]\d{0,15}$/.test(id)){op.notify(monitorUsage,'warning');return;}
    let target:string|undefined=id;
    if(!target){
      const rows=manager.rows(scope);
      if(!rows.length){op.notify('No active monitors for this session and credential.');return;}
      const choices=rows.map(({cells})=>`${cells[0]} · ${cells[1]} · ${cells[2]}`);
      const choice=await op.choose('Stop which local monitor? Remote work is not cancelled.',choices,'private');
      if(choice===undefined)return;
      target=rows[choices.indexOf(choice)]?.cells[0];
    }
    if(!op.current() || !scope.live())return;
    if(!target || !manager.stop(scope,target)){op.notify('No matching active local monitor for this session and credential.','warning');return;}
    op.notify(`Monitor ${target} stopped locally. ${stopNote}`);
  },
};

function silentAvailable({ctx,monitors}:Operation){
  return !!monitors && ctx.hasUI && ctx.mode==='tui' && ctx.agent?.kind!=='sub' &&
    typeof ctx.setTimeout==='function' && typeof ctx.clearTimer==='function' && typeof ctx.ui.setStatus==='function';
}

export function canWatch(op:Operation):boolean{
  if(!op.config.backgroundJobs || !op.resume || op.fromTool || op.ctx.agent?.kind==='sub' || !op.current())return false;
  const mode=op.config.monitorMode??'native';
  return mode!=='silent' && !!op.ctx.startAsyncJob || mode!=='native' && silentAvailable(op);
}

export async function watchRemote(op:Operation,label:string,read:StatusReader,ready?:()=>Promise<boolean>,target?:string):Promise<void>{
  if(!op.current() || op.signal.aborted || op.fromTool || op.ctx.agent?.kind==='sub')return;
  if(!op.config.backgroundJobs){op.notify('Set OMNIROUTE_BACKGROUND_JOBS=true to use watch.','warning');return;}
  const {resume,ctx,signal,monitors}=op;
  if(!resume){op.notify('Open watch in the main interactive terminal or use a one-time status command.','warning');return;}
  const scope=monitors?.capture(ctx,signal,op.hash('status-monitors'));
  if(monitors && !scope)return;
  const mode=op.config.monitorMode??'native';
  let delivery:Delivery;
  if(mode==='ask'){
    const choices=[...(silentAvailable(op)?[silentChoice]:[]),...(ctx.startAsyncJob?[nativeChoice]:[])];
    if(!choices.length){op.notify('No status monitor is available here. Use a one-time status check.','warning');return;}
    const choice=await op.choose('How should this status monitor deliver updates?',choices);
    if(!choice || !choices.includes(choice))return;
    delivery=choice===silentChoice?'silent':'native';
  }else delivery=mode;
  const live=()=>op.current() && !signal.aborted && scope?.live()!==false;
  if(!live() || ready && (!await ready() || !live()))return;
  if(delivery==='native' && !ctx.startAsyncJob){op.notify('No OMP job manager; use a one-time status command.','warning');return;}
  if(delivery==='silent' && (!scope || !silentAvailable(op))){
    op.notify('Silent monitoring is unavailable in this terminal; use a one-time status command. No native job was started.','warning');return;
  }
  const reference=op.safe(label,96);
  const outcome=delivery==='native'?'OMP delivers the outcome to the main agent and may automatically start a new paid model turn.':
    'The terminal shows progress and notifies you when monitoring ends. This does not start a model turn or send the result to the agent.';
  if(!await op.confirm(delivery==='native'?'Start an OMP status monitor?':'Start a silent status monitor?',
    `${reference}. Read remote status for up to 30 minutes. ${outcome} Stopping the monitor does not cancel remote work.`) ||
    !live() || ready && (!await ready() || !live()))return;
  const status:StatusReader=async fresh=>{
    const result=await read(fresh);
    if(!fresh.current() || fresh.signal.aborted)throw new GatewayError('Lost monitor scope','cancelled');
    return {phase:result.phase,status:fresh.safe(result.status,64),detail:result.detail?fresh.safe(result.detail,256):undefined,
      resultCard:result.resultCard};
  };
  // The initiating operation is closed by the time a watch finishes.
  const onTerminal:TerminalDelivery|undefined=op.resultCard?async({resultCard},elapsedMs,bounded)=>{
    if(!resultCard || bounded.aborted || scope?.live()===false)return false;
    const delivered=await resume(bounded,async fresh=>{
      if(!fresh.current() || fresh.signal.aborted || scope?.live()===false)return false;
      return fresh.resultCard?.({...resultCard,elapsedMs})??false;
    });
    return delivered===true && !bounded.aborted && scope?.live()!==false;
  }:undefined;
  if(monitors && scope){
    const entry=monitors.start(scope,reference,delivery,resume,status,target,onTerminal);
    if(!entry){op.notify(`Could not start the monitor. Use ${monitorPath} to check for an existing watch or stop one.`,'warning');return;}
    const jobId=displayJobId(entry.nativeId);
    const location=jobId?`proc://${jobId} (monitor ${entry.id})`:`monitor ${entry.id}`;
    op.notify(`Watching ${reference} in ${location}. Use ${monitorPath} to view or stop status checks; remote work is not cancelled.`);
    return;
  }
  try {
    const id=ctx.startAsyncJob!(`omniroute · ${reference}`,job=>monitorRemote(resume,AbortSignal.any([signal,job.signal]),reference,status,
      text=>job.reportProgress(text),onTerminal),
      {intent:'Status only. Local cancellation does not stop remote work.'});
    const jobId=displayJobId(id);
    op.notify(`Watching ${reference}${jobId?` in proc://${jobId}`:''}. Local cancellation stops status checks only.`);
  }catch{op.notify('OMP could not start the status monitor. Check /jobs or use a one-time status check.','warning');}
}

function falMonitorTarget(op:Operation,id:string):string {
  return op.hash('video:id:'+id);
}

export function stopFalMonitor(op:Operation,id:string):boolean {
  const {monitors,ctx,signal}=op;
  if(!monitors || !op.current() || signal.aborted)return false;
  const scope=monitors.capture(ctx,signal,op.hash('status-monitors'));
  return scope?monitors.stopTarget(scope,falMonitorTarget(op,id)):false;
}

const waiting=['SUBMITTING','IN_QUEUE','IN_PROGRESS','PENDING','QUEUED','PROCESSING','RUNNING','CANCELLATION_REQUESTED'];
export async function watchFal(op:Operation,id:string):Promise<void>{
  if(!isFalJobId(id) || op.hasSecret(id)){
    op.notify('Use the gateway Fal queue job ID, not a provider request ID.','warning');return;
  }
  const receiptId=op.hash(id).slice(0,12);
  await watchRemote(op,`Fal video ${receiptId}`,async fresh=>{
    const value=asRecord(await fresh.request(`fal/jobs/${id}`,{query:{result:'false'},timeoutMs:statusTimeoutMs,maxBytes:64*1024}));
    if(value?.id!==id || typeof value.status!=='string' || value.error)throw new GatewayError('Invalid video status','invalid-shape');
    if(!fresh.current() || fresh.signal.aborted)throw new GatewayError('Lost monitor scope','cancelled');
    const status=value.status.toUpperCase();
    const incomplete=status==='SUBMITTED'||status==='SUBMISSION_UNKNOWN';
    const failed=['FAILED','ERROR','CANCELLED','CANCELED','CLOSED'].includes(status);
    if(status!=='COMPLETED' && !incomplete && !failed && !waiting.includes(status))throw new GatewayError('Unsupported status','invalid-shape');
    fresh.checkpoint?.('video',falMonitorTarget(fresh,id),status);
    if(status==='COMPLETED' || failed){
      const upstream=value.request_id;
      const resultCard:ResultCardDetails|undefined=fresh.resultCard && value.allowed!==false?{
        kind:'falVideo',status:status==='COMPLETED'?'completed':status==='CANCELLED'||status==='CANCELED'?'cancelled':'failed',
        ...(typeof upstream==='string' && upstream && receiptId.includes(upstream)?{}:{receiptId}),
      }:undefined;
      return status==='COMPLETED'?{status,phase:'completed',detail:'Use /omniroute media video poll to save the result.',resultCard}:
        {status,phase:'failed',resultCard};
    }
    if(incomplete)return {status,phase:'failed',detail:'Tracking is incomplete. Do not resubmit.'};
    const position=value.queue_position;
    return {status,phase:'waiting',detail:typeof position==='number' && Number.isSafeInteger(position) && position>=0?`queue position ${position}`:undefined};
  },undefined,falMonitorTarget(op,id));
}
