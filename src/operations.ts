import type {ExtensionAPI,ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import type {ActionHost,ActionPath} from './command-router.ts';
import type {Activity} from './activity.ts';
import type {MonitorManager} from './background.ts';
import type {RetrievalStore} from './retrieval.ts';
import {branchRevision,type Reference} from './recovery.ts';
import type {ResultCardDetails,ResultCardEmitter} from './result-cards.ts';
import type {ReceiptInput,createReceipts} from './receipts.ts';
import {readReportedCost} from './cost.ts';
import type {NativeCall} from './native-api.ts';
import {scopedSpend} from './session-query.ts';
import type {UsageInsights} from './usage-insights.ts';
import {PROVIDER,type Catalog,type Config} from './catalog.ts';
import {stableOperatorKey} from './registry-guard.ts';
import {asRecord,GatewayError,isRecoveryTicket,requestOperation,resilienceResetPath,SpecialtyPermissionError,type OperationOptions} from './gateway.ts';
import type {LocalStore} from './local-store.ts';
import {reserveOperationOutput,readOperationFile,saveOperationFile} from './operation-files.ts';
import {pickOperationLabel,type NativeSearchSelect} from './operation-picker.ts';
import {containsCredential,containsCredentialText,credentialDigest,redactCredentials,redactKnownTokens} from './redaction.ts';
import type {Registration} from './registration.ts';
import {catalogAccepted} from './catalog-acceptance.ts';
import {sessionTag,type GatewayHints,type RequestRecord} from './telemetry.ts';

export interface OperationReport {
  title:string;
  headers:string[];
  rows:{cells:string[];details?:string[]}[];
  notes?:string[];
  empty?:string;
}
export type CatalogView=Pick<Operation,'ctx'|'config'|'catalog'|'profileDir'|'signal'|'current'|'catalogCurrent'|'hasSecret'|'notify'|'choose'|'report'>;
export type OperationCommand={
  name:ActionPath;
  description:string;
  complete?:(prefix:string)=>string[];
  noArguments?:true;
  literalText?:true;
} & ({scope:'catalog';run:(view:CatalogView,args:string)=>Promise<void>}|
  {scope?:undefined;run:(op:Operation,args:string)=>Promise<void>});
type Level='info'|'warning'|'error';
type SubmissionStage='sent'|'received'|'saving'|'saved';

export interface Operation {
  readonly ctx:ExtensionContext;
  /** An idle, current main terminal, not a tool, monitor or background task. */
  readonly interactive:boolean;
  readonly fromTool?:boolean;
  readonly background?:boolean;
  /** Only the actual charge-bearing fetch marks a submission. Each resumption has its own witness. */
  readonly dispatched?:boolean;
  getServiceTiers?:ExtensionAPI['getServiceTiers'];
  getThinkingLevel?:ExtensionAPI['getThinkingLevel'];
  markSubmission?(stage:SubmissionStage):void;
  observeTerminal?(target:string,receipt:ReceiptInput):void;
  readonly activity?:Activity;
  readonly activityScope?:string;
  readonly monitors?:MonitorManager;
  readonly retrieval?:{store:RetrievalStore;lifetime:AbortSignal};
  readonly receiptLifetime?:AbortSignal;
  checkpoint?(kind:Reference,digest:string,status:string):void;
  resultCard?(details:ResultCardDetails,privateValues?:readonly string[]):Promise<boolean>;
  recordCost?(payload:unknown):void;
  readonly insights?:UsageInsights;
  readonly spendSignals?:ReturnType<UsageInsights['signals']>;
  reconcileSession?():Promise<{requests?:number;reportedUsd?:number;unpriced?:number;incomplete:boolean}>;
  refresh?():Promise<boolean>;
  resume?<T>(signal:AbortSignal,work:(op:Operation)=>Promise<T>):Promise<T|undefined>;
  resumeTurn?:NonNullable<Operation['resume']>;
  perform?(label:string,work:()=>Promise<void>,onSkipped?:()=>void):Promise<void>;
  readonly config:Config;
  readonly catalog:Catalog;
  readonly signal:AbortSignal;
  readonly profileDir?:string;
  readonly store?:LocalStore;
  readonly sessionTag?:string;
  readonly requests:readonly RequestRecord[];
  readonly scopedResilienceReset?:boolean;
  current():boolean;
  revalidate?(options?:{force?:boolean;signal?:AbortSignal}):Promise<void>;
  catalogCurrent():boolean;
  hash(value:string):string;
  hasSecret(value:string):boolean;
  safe(value:unknown,max?:number):string;
  notify(message:string,level?:Level):void;
  report(report:OperationReport,options?:{private:true;local?:boolean;signal?:AbortSignal}):Promise<void>;
  input(label:string,placeholder?:string):Promise<string|undefined>;
  choose(label:string,choices:readonly string[],scope?:'private'):Promise<string|undefined>;
  confirm(title:string,description:string,requests?:number):Promise<boolean>;
  localApprovalCurrent?():boolean;
  request(path:string,options?:OperationOptions,ready?:()=>boolean):Promise<unknown>;
  lease(owner:string,body:unknown):Promise<unknown>;
  read(name:string,maxBytes?:number):Promise<Buffer>;
  checkOutput(name:string):Promise<void>;
  save(name:string,data:string|Uint8Array):Promise<void>;
}
export interface OperationHost {
  provider:Registration;
  getServiceTiers?:ExtensionAPI['getServiceTiers'];
  getThinkingLevel?:ExtensionAPI['getThinkingLevel'];
  searchSelect?:NativeSearchSelect;
  fetchImpl:typeof fetch;
  envKey?:string;
  profileDir?:string;
  store?:LocalStore;
  activity?:Activity;
  insights?:UsageInsights;
  monitors?:MonitorManager;
  retrievalStore?:RetrievalStore;
  receipts?:ReturnType<typeof createReceipts>;
  resultCards?:ResultCardEmitter;
  refresh?:(ctx:ExtensionContext)=>Promise<boolean>;
}

type Host=OperationHost & {ctx:ExtensionContext};
type Invocation={tool?:NativeCall;signal?:AbortSignal;background?:boolean;followUp?:boolean};

type ForegroundOperation='Video generation'|'Document OCR'|'Image upscale'|'Music generation'|'Image edit'|'Remote compaction';
interface WorkingLabel {text:string;session:string|undefined;branch:ReturnType<typeof branchRevision>}
const workingLabels=new WeakMap<ExtensionContext['ui'],WorkingLabel[]>();

function paintWorking(ui:ExtensionContext['ui'],label?:WorkingLabel){
  try{
    if(typeof ui.setWorkingMessage==='function'){
      if(label)ui.setWorkingMessage(label.text);
      else ui.setWorkingMessage();
    }
  }catch{/* The footer can still show progress. */}
  try{if(typeof ui.setStatus==='function')ui.setStatus('omniroute-foreground',label?.text);}
  catch{/* Closing UI must not change the operation result. */}
}

export async function withWorkingMessage<T>(ctx:ExtensionContext,operation:ForegroundOperation,work:()=>Promise<T>):Promise<T>{
  if(!ctx?.hasUI || ctx.mode!=='tui' || ctx.agent && ctx.agent.kind!=='main')return work();
  const {ui}=ctx;
  const stack=workingLabels.get(ui)??[];
  const label={text:`OmniRoute: ${operation} …`,session:ctx.sessionManager?.getSessionId?.(),branch:branchRevision(ctx)};
  if(!stack.length)workingLabels.set(ui,stack);
  stack.push(label);
  paintWorking(ui,label);
  try{return await work();}
  finally{
    const index=stack.indexOf(label);
    if(index>=0)stack.splice(index,1);
    if(index===stack.length){
      const session=ctx.sessionManager?.getSessionId?.(),branch=branchRevision(ctx);
      // Retired owners must never clear a later turn's working row when they settle.
      let previous=stack.at(-1);
      while(previous && (previous.session!==session || previous.branch!==branch)){
        stack.pop();previous=stack.at(-1);
      }
      if(!previous)workingLabels.delete(ui);
      paintWorking(ui,previous);
    }
  }
}

export async function perform(op:Operation,label:string,work:()=>Promise<void>,
  options?:{onSkipped?:()=>void;working?:ForegroundOperation}):Promise<void>{
  const run=()=>op.perform?op.perform(label,work,options?.onSkipped):work();
  if(options?.working && !op.background && !op.fromTool && op.current() && !op.signal.aborted)
    return withWorkingMessage(op.ctx,options.working,run);
  return run();
}

const receiptKinds=new Map<string,ReceiptInput['operation']>([
  ['ocr','ocr'],['images/upscale','upscale'],['audio/translations','translation'],['music','music'],
  ['music/generations','music'],['sound-generation','sound'],['moderations','moderation'],
  ['embeddings','embedding'],['rerank','rerank'],['chat/completions','benchmark'],
  ['search','search'],['web/fetch','webFetch'],['web/map','siteMap'],['classify','classification'],
  ['responses/input_tokens','tokenCount'],['messages/count_tokens','tokenCount'],
]);
const approvalMs=60_000;
const cancelled=()=>new GatewayError('Session, provider or credential changed. Reopen the command.','cancelled');
const refused=(reason:string)=>new GatewayError(reason,'config');

// Monitors can outlive the invoking command, but not the signed-in authority.
// Close over a digest and ownership tests, never the bearer or an existing permit.
function resumer(host:Host,live:()=>boolean,proof:string,followUp=false):NonNullable<Operation['resume']>{
  return async(signal,work)=>{
    if(!live() || signal.aborted)return;
    return execute(host,work,{signal,followUp},key=>live() && credentialDigest(key,host.provider.state.config.baseUrl,'monitor')===proof);
  };
}

export function canConfirmRemoteMutation(op:Operation):boolean{
  const {ctx}=op;
  return op.current() && !op.signal.aborted && !op.fromTool && !op.background && ctx.hasUI===true && ctx.mode==='tui' &&
    (!ctx.agent || ctx.agent.kind==='main') && typeof ctx.ui.confirm==='function' && ctx.isIdle?.()===true &&
    ctx.sessionModes?.getState().plan.status!=='active';
}

function reportText(secrets:readonly string[]){
  const clean=(s:string,max:number,multiline=false)=>{
    const redacted=redactKnownTokens(redactCredentials(s,secrets)).replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu,c=>multiline && c==='\n'?'\n':' ');
    return redacted.length>max?redacted.slice(0,Math.max(0,max-1))+'…':redacted;
  };
  const safe=(value:unknown,max=160)=>typeof value==='string'?clean(value,max):'';
  const project=(report:OperationReport):OperationReport=>({
    title:safe(report.title,128),headers:report.headers.map(h=>safe(h,60)),
    rows:report.rows.slice(0,500).map(row=>({cells:row.cells.map(cell=>safe(cell,512)),
      details:row.details?.slice(0,64).map(detail=>clean(detail,4096,true))})),
    empty:report.empty?safe(report.empty,512):undefined,
    notes:[...(report.notes??[]).slice(0,16).map(note=>safe(note,1024)),...(report.rows.length>500?['First 500 results shown.']:[])],
  });
  return {clean,safe,project};
}

/** Catalog-only actions get no key resolver, request or write capability, even via a menu choice. */
async function viewCatalog({ctx,provider,profileDir,envKey}:Host,run:(view:CatalogView,args:string)=>Promise<void>,args:string){
  const {inspection,state}=provider,{catalog,config}=state;
  const {modelRegistry:registry,sessionManager}=ctx;
  const lifetime=inspection.diagnosticSignal,session=sessionManager?.getSessionId?.(),wire=provider.wireSessionId(ctx);
  const branch=branchRevision(ctx),source=provider.sourceWitness?.(ctx);
  if(!lifetime || !session || ctx.agent?.kind==='sub'){
    ctx.ui.notify('Open the active OmniRoute session to inspect its catalog.','warning');return;
  }
  const retirement=new AbortController(),signal=AbortSignal.any([lifetime,retirement.signal]);
  const current=()=>!signal.aborted && provider.inspection===inspection && provider.state===state &&
    config===state.config && catalog===state.catalog && registry===ctx.modelRegistry && sessionManager===ctx.sessionManager &&
    session===sessionManager.getSessionId() && wire===provider.wireSessionId(ctx) && branch===branchRevision(ctx) &&
    source===provider.sourceWitness?.(ctx) && provider.ownsSource(ctx) && provider.catalogAuthority(ctx,catalog)==='current';
  const catalogCurrent=()=>current() && catalogAccepted(state,catalog,registry);
  if(!current()){
    ctx.ui.notify('The catalog for this session could not be verified. Use /omniroute status refresh.','warning');return;
  }
  const secrets=[envKey,session,wire].filter((v):v is string=>!!v);
  const {clean,safe,project}=reportText(secrets);
  const interactive=()=>ctx.hasUI && ctx.mode==='tui' && ctx.agent?.kind==='main' && ctx.isIdle();
  const op:CatalogView={ctx,config,catalog,profileDir,signal,current,catalogCurrent,
    hasSecret:value=>containsCredential(value,secrets) || containsCredentialText(value),
    notify(message,level='info'){if(current())ctx.ui.notify(clean(message,2048,true),level);},
    async choose(title,choices){
      if(!interactive() || !current() || choices.some(label=>safe(label,544)!==label))return;
      const choice=await pickOperationLabel(op,safe(title,512),[...choices],'private');
      if(choice!==undefined && choices.includes(choice) && current() && interactive())return choice;
    },
    async report(data){
      if(!current())return;
      const report=project(data);
      if(interactive() && typeof ctx.ui.custom==='function' && process.versions.bun){
        const {reportPanel}=await import('./report-panel.ts');
        if(!current())return;
        await ctx.ui.custom<void>((ui,_theme,_keys,done)=>reportPanel(report,()=>ui.size(),done),{overlay:true,signal});
      }else ctx.ui.notify(JSON.stringify(report,null,2),'info');
    },
  };
  const unsubscribe=registry.authStorage?.credentials?.onGeneration?.(()=>retirement.abort());
  try{await run(op,args);}
  catch{op.notify('Role inspection unavailable. Review the configured roles in /model or /modelpreset.','warning');}
  finally{unsubscribe?.();retirement.abort();}
}

const busy=new WeakSet<object>();
async function exclusive(host:Host,run:()=>Promise<void>,tool?:NativeCall){
  const owner=host.provider.inspection;
  if(busy.has(owner)){
    const message='Finish the open omniroute operation before starting another.';
    if(tool)tool.notify(message,'warning');else host.ctx.ui.notify(message,'warning');
    return;
  }
  busy.add(owner);
  try{await run();}finally{busy.delete(owner);}
}

export function runOperation(host:Host,action:(op:Operation)=>Promise<void>,input:Invocation={}):Promise<void>{
  return exclusive(host,()=>execute(host,action,input),input.tool);
}

// No command or tool receives a bearer to save, log or forward to an arbitrary destination.
async function execute<T>(host:Host,action:(op:Operation)=>Promise<T>,input:Invocation,monitor?:(key:string)=>boolean):Promise<T|undefined>{
  const {ctx,provider,fetchImpl,profileDir,store,envKey,activity,insights}=host,{tool,background,followUp}=input;
  const warning=(message:string)=>{
    if(tool)tool.notify(message,'warning');
    else if(!monitor)ctx.ui.notify(message,'warning');
  };
  const {inspection,state}=provider,{config,catalog}=state;
  const {cwd,modelRegistry:registry}=ctx;
  const branch=branchRevision(ctx);
  const ownerSignal=inspection.diagnosticSignal,session=ctx.sessionManager?.getSessionId?.(),wire=provider.wireSessionId(ctx);
  if(!ownerSignal || !session || !provider.ownsSource(ctx)){
    warning('An active omniroute session is required. Check /omniroute setup and /login omniroute.');return;
  }
  let signal=input.signal?AbortSignal.any([ownerSignal,input.signal]):ownerSignal;
  const interactive=()=>ctx.hasUI && ctx.mode==='tui' && (!ctx.agent || ctx.agent.kind==='main') &&
    (!tool || ctx.agent?.kind==='main' && ctx.toolContext?.hasUI===true) &&
    (!(tool || followUp) || ctx.sessionModes?.getState().plan.status!=='active');
  if(followUp && (!monitor || !config.remoteAgents || !config.jobs || config.noLog || !interactive() || ctx.agent?.kind!=='main'))return;
  if(tool && ctx.models.current()?.supportsTools===false){
    warning('The selected model does not support tool calls.');return;
  }
  if(tool && (config.nativeTools==='off' || tool.access==='paid' && (config.nativeTools!=='approved'||!interactive()))){
    warning('This tool requires explicit approval in the main, non-planning OMP terminal. No operation started.');return;
  }
  if(background && (!config.backgroundJobs || !ctx.startAsyncJob || !interactive())){
    warning('Background work requires OMNIROUTE_BACKGROUND_JOBS=true and an interactive OMP job manager.');return;
  }
  const revision=()=>registry.authStorage?.credentials?.generation;
  let generation=revision(),closed=false,transferred=false,jobFailed=false,delivered=false,approvedOutput=false;
  let submission:SubmissionStage|undefined,mutationSent=false;
  function outcome(){
    if(mutationSent)return 'A change request was sent. Its outcome is unconfirmed; check the gateway before repeating it.';
    switch(submission){
      case 'sent':return 'Submission outcome unknown. Remote work may continue; check the gateway before retrying.';
      case 'received':return 'Reply received, but completion was not confirmed. Check the gateway before retrying.';
      case 'saving':return 'Reply received, but local publication failed. Check the output before retrying; do not resubmit.';
      case 'saved':return 'Output saved, but local delivery could not be confirmed. Do not resubmit.';
      default:return 'Not submitted. No billable request sent.';
    }
  }
  const dispatch=(billable:boolean):typeof fetch=>(input,init)=>{
    guard();
    if(config!==state.config || !authorized())throw cancelled();
    mutationSent=!billable;
    if(billable){
      tool?.submitted?.();
      submission='sent';
    }
    return fetchImpl(input,init);
  };
  let job:Parameters<Parameters<NonNullable<ExtensionContext['startAsyncJob']>>[1]>[0]|undefined;
  const outputs=new Map<string,Awaited<ReturnType<typeof reserveOperationOutput>>>();
  const close=()=>{
    closed=true;
    for(const output of outputs.values())output.release();
    outputs.clear();
  };
  const attached=()=>!ownerSignal.aborted && inspection===provider.inspection && state===provider.state &&
    config.baseUrl===state.config.baseUrl && (!monitor || state.config===config) &&
    session===ctx.sessionManager.getSessionId() && branch===branchRevision(ctx) && cwd===ctx.cwd &&
    (!ctx.sessionManager.getCwd || ctx.sessionManager.getCwd()===cwd) && registry===ctx.modelRegistry && provider.ownsSource(ctx);
  const live=()=>attached() && wire===provider.wireSessionId(ctx);
  // The first native job delivery may start the first chat and assign its
  // wire. A resumed operation resolves and verifies the original key anew;
  // never allow a wire change inside an approval or after a primary was pinned.
  let primary=wire;
  const canResume=()=>{
    if(!attached())return false;
    const next=provider.wireSessionId(ctx);
    primary??=next;
    return primary===next;
  };
  const bound=()=>!closed && !signal.aborted && live();
  const current=()=>bound() && generation===revision();
  const guard=()=>{if(!current())throw cancelled();};
  // A verified peer can serve new operations but cannot inherit an approval in progress.
  const witness=()=>provider.sourceWitness?provider.sourceWitness(ctx):registry.getProviderWebSearch?.(PROVIDER);
  const source=witness();
  const authorized=()=>source===witness() && interactive() && (!!tool || !!monitor || !!job || ctx.isIdle());
  const requireUi=()=>{guard();if(!interactive() || tool && tool.access!=='paid')throw refused('Open this command in the main interactive OMP terminal.');};
  function progress(stage:string){
    if(job)void job.reportProgress(stage).catch(()=>{});
    else tool?.progress(stage);
  }
  const resolve=async(attempt?:AbortSignal)=>{
    if(!bound())throw cancelled();
    const signals=[signal,AbortSignal.timeout(config.timeoutMs)];
    if(attempt)signals.push(attempt);
    const verified=await stableOperatorKey(registry,wire,AbortSignal.any(signals),bound);
    if(!bound() || verified && verified.generation!==revision())throw cancelled();
    return verified?.key;
  };
  try {
    const resolved=await resolve();
    if(!resolved){warning('No usable omniroute credential. Use /login omniroute.');return;}
    if(monitor && !monitor(resolved))return;
    const key=resolved;
    generation=revision();
    activity?.recover(key);
    const secrets=[key,envKey,session,wire].filter((v):v is string=>!!v);
    const hasSecret=(text:string)=>containsCredential(text,secrets);
    const sensitive=(value:string|Uint8Array)=>typeof value==='string'?hasSecret(value):
      secrets.some(secret=>Buffer.from(value.buffer,value.byteOffset,value.byteLength).includes(secret));
    const {clean,safe,project}=reportText(secrets);
    const notify=(message:string,level:Level='info')=>{
      if(!current())return;
      const text=clean(message,32768,true);
      if(job){
        if(level==='info')delivered=true;
        else jobFailed=true;
      }
      if(tool && !job)tool.notify(text,level);
      else if(!monitor || followUp)ctx.ui.notify(text,level);
    };
    if(tool && (hasSecret(tool.proposal)||containsCredentialText(tool.proposal))){
      warning('Tool arguments may contain a private identifier. Nothing sent.');return;
    }
    const verify=async(attempt?:AbortSignal)=>{
      if(await resolve(attempt)!==key)throw cancelled();
      generation=revision();
    };
    async function ask(title:string,description:string):Promise<boolean>{
      requireUi();
      if(!authorized())throw refused('Wait for an idle session before approving this operation.');
      const scope=background?'\nRun as an OMP job. Delivery of the status can start an extra paid model turn. Local cancellation may not stop a remote charge.':'';
      const full=description+scope+(tool?`\nExact agent proposal (data only):\n${tool.proposal}\nApprove this operation once. No grant is saved.`:'');
      if(full.length>32768 || title.length>240)throw refused('This proposal is too long to review in full. Shorten it and try again.');
      const name=clean(title,240),details=clean(full,32768,true);
      const deadline=Date.now()+approvalMs,options={signal,timeout:approvalMs,initialIndex:1};
      progress('Waiting for one-time approval');
      const prompt=`${name}\n${details}`;
      const yes=(tool || monitor) && ctx.ui.approve?
        await ctx.ui.approve({full:prompt,compact:prompt},options)==='once':
        await ctx.ui.confirm(name,details,options)===true;
      if(!yes){tool?.notify('Not approved. No further action taken.','warning');return false;}
      await verify();
      if(Date.now()>=deadline || !authorized() || state.config!==config)throw refused('Approval expired or the session changed. No request sent.');
      return true;
    }
    // A two-call approval is only for uploading and then processing that exact file.
    let approval:{expires:number;step?:'files'|'batches';file?:string}|undefined;
    function recordCharge(charge:number){
      activity?.operationCost(inspection,key,charge);
      if(!job)tool?.charge(charge);
    }
    let sentTurn=false,receipt:ReceiptInput|undefined;
    function flushReceipt(){
      if(!receipt)return;
      if(current() && state.config===config)host.receipts?.record(op,receipt);
      receipt=undefined;
    }
    async function request(path:string,options:OperationOptions={},ready?:()=>boolean,leaseOwner?:string){
      const shortlist=options.method==='POST' && path==='models/query';
      const ticket=isRecoveryTicket(path),recovery=options.recovery!==undefined;
      const readOnly=(options.method??'GET')==='GET';
      const charged=path.startsWith('me/quota/') && options.method!=='PATCH' || !shortlist && options.method==='POST' && path!==resilienceResetPath && !path.endsWith('/cancel') &&
        (path!=='session-leases' || asRecord(options.body)?.action==='acquire');
      const guarded=charged||options.method==='POST'&&!shortlist||options.method==='PATCH'||options.method==='DELETE'||path.endsWith('/content')||path==='images/upscale';
      const monitorPath=followUp
        ? readOnly?/^responses\/[\w-]+$/.test(path):path==='responses' && options.method==='POST' && !sentTurn
        : readOnly?ticket || /^(?:responses|batches|fal\/jobs)\/[\w-]+$/.test(path):options.method==='POST' && /^responses\/[\w-]+\/steer$/.test(path);
      const metadata=shortlist || readOnly && (/^auto-combo\/[\w:-]+\/candidates$/.test(path) || path==='models/health' && config.retrieval);
      if(monitor && !monitorPath || tool && (tool.access==='local' || tool.access==='metadata' && !metadata) ||
        path==='search' && !readOnly && (!config.webSearch || !!tool) ||
        path==='embeddings' && !config.retrieval && !config.memorySetup ||
        (ticket || recovery) && (!config.jobs || !!tool || !!background || !!followUp) ||
        (path==='rerank'||path==='chat/completions' && !recovery) && !config.retrieval)
        throw refused('That operation is not available in this context.');
      const permit=guarded?approval:undefined;
      if(guarded){
        approval=undefined;
        if(!authorized() || !permit || Date.now()>=permit.expires ||
          permit.step && (path!==permit.step || options.method!=='POST') ||
          permit.step==='batches' && asRecord(options.body)?.input_file_id!==permit.file)
          throw refused('This action needs a new interactive confirmation. No request sent.');
      }
      if(hasSecret(path)||Object.values(options.query??{}).some(hasSecret))throw refused('Private identifiers cannot be sent as path or query parameters.');
      await verify();
      if(permit){
        for(const output of outputs.values())await output.verify();
        guard();
        if(config!==state.config || Date.now()>=permit.expires || !authorized())
          throw refused('Approval expired, settings changed or the agent became busy. No request sent.');
      }
      if((ticket || recovery) && (state.config!==config || !monitor && (!authorized() || ctx.sessionModes?.getState().plan.status==='active') ||
        recovery && (config.noLog || !op.catalogCurrent()))){
        if(monitor)throw cancelled();
        throw refused('The current settings or session no longer permit this quota recovery action. No request sent.');
      }
      if(shortlist && tool && !op.catalogCurrent())throw cancelled();
      const restriction=charged && activity?.guard(ctx,key);
      if(restriction)throw refused(restriction);
      if(charged && (tool || followUp) && insights?.signals(key)?.keyBlocked)throw refused('The latest key-wide allowance is exhausted.');
      progress(charged?'Request approved · waiting for the gateway':'Checking gateway metadata');
      guard();
      const inspectedRoute=path==='embeddings' || path==='rerank' || path==='chat/completions';
      if(ready && !ready())throw refused('The operation changed before dispatch. No gateway request was sent for this step.');
      if(charged && (followUp || tool || inspectedRoute) && !op.catalogCurrent())throw cancelled();
      if(followUp && charged)sentTurn=true;
      flushReceipt();
      const operation=charged && !recovery && !monitor && host.receipts && config.inspectRequests && !config.noLog?receiptKinds.get(path):undefined;
      const music=charged && path==='music/generations';
      let hints:GatewayHints|undefined,bill:number|null|undefined,direct=false;
      const transport=operation || music || recovery?{...options}:options;
      if(recovery)transport.onRecoveryResponse=(status,completed)=>{
        direct=status===200;
        options.onRecoveryResponse?.(status,completed);
      };
      if(operation)transport.onHints=value=>{hints=value;};
      // Collect explicit music billing even when the receipt is not visible.
      if(music)transport.onMediaBill=value=>{bill=value;};
      const send=charged || guarded && !readOnly?dispatch(charged):fetchImpl;
      const result=await requestOperation(config,key,send,path,transport,signal,leaseOwner);
      if(charged)submission='received';
      // A change to another provider must not lose this receipt or its charge.
      if(generation!==revision())await verify();
      guard();
      // A 202 ticket is not the model result. Its eventual cost belongs to the tracked receipt.
      const account=recovery?direct:charged && path!=='responses' && !path.endsWith('/steer');
      const reportedUsd=bill===null?undefined:bill??(account || operation?readReportedCost(result):undefined);
      if(account && reportedUsd!==undefined)recordCharge(reportedUsd);
      if(operation){
        const model=options.body instanceof FormData?options.body.get('model'):asRecord(options.body)?.model;
        receipt={operation,outcome:'received',reportedUsd,hints,
          route:typeof model==='string'?{requestedModel:model}:undefined};
      }
      if(permit?.step==='files'){
        const file=asRecord(result)?.id;
        if(typeof file==='string')approval={step:'batches',file,expires:Date.now()+approvalMs};
      }
      return result;
    }
    const visible=provider.ownsCatalog(key);
    const emit=host.resultCards;
    const resultCard:Operation['resultCard']=emit && !tool && config.resultCards==='on' && !config.noLog?async(details,privateValues)=>{
      const active=()=>current() && state.config===config;
      if(!active())return false;
      const sent=await emit(ctx,details,active,value=>hasSecret(value) || !!privateValues && containsCredential(value,privateValues));
      if(sent && job && active())delivered=true;
      return sent;
    }:undefined;
    const op:Operation={ctx,config,profileDir,store,current,safe,notify,hasSecret,request,activity,insights,background,fromTool:!!tool,
      resultCard,monitors:host.monitors,receiptLifetime:ownerSignal,
      get dispatched(){return submission!==undefined;},
      getServiceTiers:host.getServiceTiers,getThinkingLevel:host.getThinkingLevel,
      markSubmission(stage){
        // Dedicated image/video transports don't pass through request(). Consume their permit here.
        if(stage==='sent'){
          guard();
          const permit=approval;
          approval=undefined;
          if(!permit || permit.step || Date.now()>=permit.expires || state.config!==config || !authorized() ||
            tool && insights?.signals(key)?.keyBlocked)throw refused('Approval or allowance changed. No request sent.');
          tool?.submitted?.();
        }
        submission=stage;
      },
      observeTerminal(target,input){
        if(current() && state.config===config && config.inspectRequests && !config.noLog)
          host.receipts?.terminal(op,target,input);
      },
      retrieval:config.retrieval && host.retrievalStore?{store:host.retrievalStore,lifetime:ownerSignal}:undefined,
      checkpoint(kind,digest,status){if(current())activity?.checkpoint(key,kind,digest,status);},
      get signal(){return signal;},
      get interactive(){
        return !tool && !monitor && !background && current() && state.config===config && authorized() &&
          typeof ctx.ui.select==='function' && typeof ctx.ui.input==='function';
      },
      async revalidate(options){
        if(options?.force || generation!==revision())await verify(options?.signal);
        guard();
      },
      get spendSignals(){return current()?insights?.signals(key):undefined;},
      get activityScope(){return activity?.scope(key);},
      recordCost(payload){
        if(!current())return;
        const charge=readReportedCost(payload);
        if(charge!==undefined)recordCharge(charge);
      },
      refresh:host.refresh?async()=>{await verify();return current() && await host.refresh!(ctx);}:undefined,
      async reconcileSession(){
        if(tool || monitor || !wire)throw refused('No active tagged session is available to reconcile.');
        await verify();
        const {summary,incomplete}=await scopedSpend(config,key,'session',wire,async(url,init)=>{
          guard();
          return fetchImpl(url,{...init,signal:init?.signal?AbortSignal.any([signal,init.signal]):signal});
        },envKey);
        await verify();
        return {requests:summary.requests,reportedUsd:summary.costUsd,unpriced:summary.unpricedCount,incomplete};
      },
      resume:monitor || tool?undefined:resumer(host,canResume,credentialDigest(key,config.baseUrl,'monitor')),
      resumeTurn:!monitor && !tool && !background && config.remoteAgents && config.jobs && !config.noLog && ctx.agent?.kind==='main' && interactive()
        ?resumer(host,canResume,credentialDigest(key,config.baseUrl,'monitor'),true):undefined,
      async perform(label,work,onSkipped){
        if(!background)return work();
        guard();
        if(!approval || transferred || !authorized() || monitor || !ctx.startAsyncJob)
          throw refused('Background work requires a fresh confirmation.');
        const name=safe(label,80);
        if(Date.now()>=approval.expires || state.config!==config)
          throw refused('Approval expired or settings changed. Not submitted.');
        const block=activity?.guard(ctx,key);
        if(block)throw refused(`${block} Not submitted.`);
        if(tool && insights?.signals(key)?.keyBlocked)throw refused('The latest key-wide allowance is exhausted. Not submitted.');
        const run:Parameters<NonNullable<ExtensionContext['startAsyncJob']>>[1]=async task=>{
          job=task;
          // A completed handoff belongs to /jobs, not to the foreground
          // turn. Esc on a later tool must not discard this paid result.
          signal=AbortSignal.any([ownerSignal,task.signal]);
          let started=false;
          try {
            await verify();
            if(!transferred || !approval || Date.now()>=approval.expires || !authorized() || state.config!==config)throw cancelled();
            progress('Approved · preparing operation');
            started=true;
            await work();
            if(jobFailed || !delivered || !op.dispatched)throw refused('The operation did not produce a completion receipt.');
            await op.revalidate!();
            flushReceipt();
            return `omniroute · ${name} completed.`;
          }catch(error){
            if(error instanceof SpecialtyPermissionError)notify(error.message,'warning');
            throw new Error(`omniroute · ${name}: ${outcome()}`);
          }finally{
            try{if(!started)onSkipped?.();}finally{close();}
          }
        };
        let id:string;
        try{
          id=ctx.startAsyncJob(`omniroute · ${name}`,run,{
            intent:'One approved gateway operation. Local cancellation does not stop remote work; delivery may start a paid turn.',
          });
        }catch{
          // A job-limit error may include other agents' private labels.
          throw refused('OMP could not admit the background job. Not submitted. Check /jobs.');
        }
        transferred=true;
        if(tool)tool.queued(id);
        else ctx.ui.notify(`omniroute · ${name} started: proc://${safe(id)}. Local cancellation does not guarantee remote cancellation.`,'info');
      },
      get catalog(){
        if(!visible || state.catalog!==catalog)throw refused('Refresh the omniroute catalog with the active credential and reopen this command.');
        return catalog;
      },
      sessionTag:wire?sessionTag(wire):undefined,
      get requests(){return config.inspectRequests && current()?inspection.select('current')??[]:[];},
      get scopedResilienceReset(){return catalog.scopedResilienceReset===true && state.config===config && op.catalogCurrent();},
      catalogCurrent:()=>visible && current() && catalogAccepted(state,catalog,registry),
      hash:value=>credentialDigest(key,config.baseUrl,value),
      lease:(owner,body)=>request('session-leases',{method:'POST',body},undefined,owner),
      localApprovalCurrent:()=>!!approval && !approval.step && Date.now()<approval.expires && current() &&
        state.config===config && authorized() && canConfirmRemoteMutation(op),
      async confirm(title,description,requests=1){
        approval=undefined;approvedOutput=false;
        if(requests!==1 && (requests!==2 || tool || monitor))throw refused('Invalid operation count.');
        if(!await ask(title,description))return false;
        approvedOutput=true;
        approval={expires:Date.now()+approvalMs,step:requests===2?'files':undefined};
        return true;
      },
      async input(label,placeholder){
        requireUi();
        if(tool || monitor)throw refused('The tool must supply complete input.');
        const result=await ctx.ui.input(safe(label,512),placeholder?safe(placeholder,512):undefined,{signal});
        guard();
        if(result && (result.length>1_048_576 || hasSecret(result)))throw refused('Input is too large or contains a private identifier.');
        return result;
      },
      async choose(title,choices,scope){
        requireUi();if(!choices.length)return;
        if(tool || monitor)throw refused('The tool must specify a valid choice.');
        // Long exact IDs can also include the omniroute-speech/ selector prefix.
        const labels=choices.map(label=>safe(label,544));
        const choice=await pickOperationLabel(op,safe(title,512),labels,scope,host.searchSelect);
        guard();
        if(state.config!==config)throw cancelled();
        if(choice===undefined)return;
        const index=labels.indexOf(choice);
        if(index<0 || labels.lastIndexOf(choice)!==index || labels[index]!==choices[index])throw refused('This choice is ambiguous or unsafe.');
        return choices[index];
      },
      async report(data,options){
        guard();
        flushReceipt();
        const viewSignal=options?.signal?AbortSignal.any([signal,options.signal]):signal;
        if(viewSignal.aborted)return;
        const privateWarning=options?.local?'Private local viewer unavailable. No search request sent.':
          'Private viewer unavailable. Check the gateway before retrying; a request may already have been accepted.';
        const privateReady=()=>!viewSignal.aborted && op.interactive && ctx.sessionModes?.getState().plan.status!=='active';
        if(options?.private && !privateReady()){
          if(!tool && !monitor && !job)notify(privateWarning,'warning');
          return;
        }
        const report=project(data);let mounted=false;
        if(job){notify(report.title);return;}
        if(tool){tool.report(report);return;}
        if(interactive() && typeof ctx.ui.custom==='function'){
          try {
            await ctx.ui.custom<void>(async(ui,_theme,_keys,done)=>{
              const {reportPanel}=await import('./report-panel.ts');
              if(options?.private){
                await verify();
                if(!privateReady())throw cancelled();
              }
              guard();mounted=true;
              return reportPanel(report,()=>ui.size(),done);
            },{overlay:true,signal:viewSignal});
          } catch {
            if(viewSignal.aborted)return;
            if(mounted){notify('The report closed unexpectedly. Reopen it to inspect the results.','warning');return;}
          }
        }
        if(!mounted && current() && !viewSignal.aborted){
          if(options?.private)notify(privateWarning,'warning');
          else ctx.ui.notify(JSON.stringify(report,null,2),'info');
        }
      },
      async read(name,maxBytes){
        requireUi();
        if(monitor || hasSecret(name) || tool && !await ask('Read a local file?',`Read ${JSON.stringify(name)} inside the current working directory for validation. This does not approve uploading it.`))
          throw refused('No local input was read.');
        const data=await readOperationFile(cwd,name,maxBytes);
        guard();if(sensitive(data))throw refused('The input includes a private identifier.');
        return data;
      },
      async checkOutput(name){
        requireUi();
        if(hasSecret(name))throw refused('Choose a filename without private identifiers.');
        const output=outputs.get(name);
        if(output)await output.verify();
        else outputs.set(name,await reserveOperationOutput(cwd,name));
        guard();
      },
      async save(name,data){
        requireUi();
        if(submission==='received')submission='saving';
        if(sensitive(data))throw refused('The result contains a private identifier; refusing to save it.');
        if(monitor || tool && !approvedOutput)throw refused('Output publication requires explicit approval.');
        progress('Validating and saving the approved output');
        if(!outputs.has(name))await op.checkOutput(name);
        await verify();await saveOperationFile(cwd,name,data,current,outputs.get(name));
        if(submission)submission='saved';
        delivered=true;
        if(host.receipts && current() && config.inspectRequests && !config.noLog){
          host.receipts.published(op,name,data,receipt);
          receipt=undefined;
        }
      },
    };
    if(tool && !op.catalogCurrent()){warning('Refresh the live omniroute catalog for this credential before using tools.');return;}
    const result=await action(op);
    if(!transferred && (tool || monitor))await verify();
    if(!transferred)flushReceipt();
    return result;
  }catch(error){
    if(monitor){
      if(current() && !(error instanceof GatewayError && error.code==='cancelled'))throw error;
      return;
    }
    if(!current() || error instanceof GatewayError && error.code==='cancelled'){
      if(tool || bound())warning(`Session or credential changed. Results withheld. ${outcome()}`);
      return;
    }
    warning(error instanceof GatewayError?redactCredentials(error.message,[envKey,session,wire]):
      'The operation could not be completed. Check its inputs and gateway permissions.');
  }finally{
    if(!transferred)close();
  }
}

export function registerOperations({add}:ActionHost,host:OperationHost,commands:readonly OperationCommand[]){
  for(const command of commands){
    add(command.name,{
      description:command.description,
      ...(command.complete?{getArgumentCompletions:(prefix:string)=>{
        const choices=command.complete!(prefix.trimStart());
        return choices.length?choices.map(value=>({label:value,value})):null;
      }}:{}),
      async handler(args,ctx){
        if(command.noArguments && args.trim()){
          ctx.ui.notify(`Usage: /omniroute ${command.name}`,'warning');return;
        }
        const background=/^media (ocr|upscale|music|sound|translate)$/.test(command.name) && /^--background(?:\s|$)/.test(args.trim());
        const input=background?args.trim().slice('--background'.length).trim():command.literalText?args:args.trim();
        const context={...host,ctx};
        if(command.scope==='catalog')return exclusive(context,()=>viewCatalog(context,command.run,input));
        await runOperation(context,op=>command.run(op,input),{background});
      },
    });
  }
}
