import assert from 'node:assert/strict';
import test from 'node:test';
import {canWatch,holdRemoteCancellation,monitorCommand,registerMonitors,remoteMonitorTarget,reconcileRemoteCancellation,watchFal,watchRemote,type MonitorStatus} from '../src/background.ts';
import {GatewayError} from '../src/gateway.ts';
import type {Operation,OperationReport} from '../src/operations.ts';
import type {AsyncJobSnapshot,AsyncJobSnapshotItem,ExtensionAPI,ExtensionAsyncJobRunContext,ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import type {Registration} from '../src/registration.ts';
import type {ResultCardDetails} from '../src/result-cards.ts';

const id='11111111-1111-4111-8111-111111111111';
const otherId='22222222-2222-4222-8222-222222222222';
const pending={id,status:'IN_QUEUE',queue_position:4,request_id:'upstream-reference',logs:['private log']};
function fixture(get:()=>unknown,cards=false){
  const controller=new AbortController(),progress:string[]=[],calls:Parameters<Operation['request']>[]=[],resultCards:ResultCardDetails[]=[];
  let run:Function;
  const op={config:{backgroundJobs:true},current:()=>!controller.signal.aborted,signal:controller.signal,
    hasSecret:()=>false,safe:String,hash:()=> '1234567890ab',notify:()=>{},confirm:async()=>true,
    ctx:{startAsyncJob(_label:string,body:Function){run=body;return 'job-1';}},
    request:async(...args:Parameters<Operation['request']>)=>{calls.push(args);return get();},
    resultCard:cards?async()=>false:undefined,
    resume:async(signal:AbortSignal,work:Function)=>!signal.aborted?work({...op,signal,resultCard:cards?async(details:ResultCardDetails)=>{
      resultCards.push(details);return true;
    }:undefined}):undefined} as unknown as Operation;
  return {calls,progress,resultCards,watch:async()=>{await watchFal(op,id);return run({jobId:'job-1',signal:controller.signal,isShutdown:()=>false,
    reportProgress:async(text:string)=>{progress.push(text);}});},cancel:()=>controller.abort()};
}
const drain=()=>new Promise<void>(resolve=>setImmediate(resolve));

// The gateway, not the local interval, sets the earliest next status read after a rate limit.
test('watch honors bounded Retry-After and its own deadline without retrying confirmed policy refusals',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for(const [hint,wait] of [[20,20_000],[undefined,1_000],[86_401,1_000],[1.5,1_000]] as const){
    let first=true;
    const f=fixture(()=>{
      if(first){first=false;throw new GatewayError('private', 'http',429,undefined,undefined,hint);}
      return {id,status:'COMPLETED'};
    });
    const done=f.watch();await drain();
    t.mock.timers.tick(wait-1);await drain();assert.equal(f.calls.length,1);
    t.mock.timers.tick(1);assert.match(await done,/COMPLETED/);
    assert.equal(f.calls.length,2);
  }
  for(const stop of ['deadline','operator','policy'] as const){
    const f=fixture(()=>{throw new GatewayError('private','http',429,stop==='policy'?'budget_exceeded':undefined,undefined,3600);});
    const done=assert.rejects(f.watch(),stop==='policy'?/policy.*refused/i:stop==='operator'?/stopped locally/i:/deadline/i);
    await drain();
    if(stop==='operator')f.cancel();
    else if(stop==='deadline')t.mock.timers.tick(30*60_000);
    else t.mock.timers.tick(1000);
    await done;
    assert.equal(f.calls.length,1);
  }
});

test('a Retry-After above the backoff cap is honored and three consecutive failures stop the watch',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  let phase:'waiting'|'failure'='waiting';
  const f=fixture(()=>{if(phase==='waiting')return pending;
    throw new GatewayError('private','http',429,undefined,undefined,60);});
  const done=assert.rejects(f.watch(),/three consecutive attempts/);await drain();
  for(const ms of [1000,2000,4000,8000,16000]){t.mock.timers.tick(ms);await drain();}
  phase='failure';t.mock.timers.tick(30_000);await drain();assert.equal(f.calls.length,7);
  t.mock.timers.tick(59_999);await drain();assert.equal(f.calls.length,7);
  t.mock.timers.tick(1);await drain();assert.equal(f.calls.length,8);
  t.mock.timers.tick(60_000);await done;assert.equal(f.calls.length,9);
});

test('declining a status monitor also prevents OMP auto-delivery from triggering an unapproved new model turn',async()=>{
  let review='',scheduled=false;
  const op={config:{backgroundJobs:true},current:()=>true,signal:new AbortController().signal,hasSecret:()=>false,hash:()=> 'opaque-receipt',safe:String,
    resume:async()=>{},ctx:{startAsyncJob(){scheduled=true;}},confirm:async(_title:string,scope:string)=>{review=scope;return false;}} as unknown as Operation;
  await watchFal(op,id);
  assert.match(review,/paid.*turn|billable.*turn/i);assert.equal(scheduled,false);
});

test('Fal status monitor backs off after transient failure without disclosing output or sending a remote mutation',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});let n=0;
  const f=fixture(()=>{if(n++===0)return pending;if(n===2)throw new GatewayError('private error','http',503);
    return {id,status:'COMPLETED',url:'https://example.invalid/video.mp4'};});
  const done=f.watch();await drain();assert.equal(f.calls.length,1);assert.match(f.progress.join(' '),/IN_QUEUE.*4/);
  t.mock.timers.tick(1000);await drain();assert.equal(f.calls.length,2);
  t.mock.timers.tick(1999);await drain();assert.equal(f.calls.length,2);
  t.mock.timers.tick(1);const outcome=await done;
  assert.match(outcome,/COMPLETED/);assert.doesNotMatch([outcome,...f.progress].join(' '),/example.invalid|private|upstream-reference/);
  assert.equal(f.calls.length,3);
  for(const [path,options] of f.calls){assert.equal(path,`fal/jobs/${id}`);assert.equal(options?.method??'GET','GET');assert.deepEqual(options?.query,{result:'false'});}
});

test('native monitoring without a manager still delivers the card through its resumed operation',async()=>{
  const f=fixture(()=>({id,status:'COMPLETED'}),true);
  assert.equal(await f.watch(),'Fal video 1234567890ab: COMPLETED · Use /omniroute media video poll to save the result.');
  assert.equal(f.calls.length,1);
  assert.deepEqual(f.resultCards.map(({kind,status,receiptId})=>({kind,status,receiptId})),
    [{kind:'falVideo',status:'completed',receiptId:'1234567890ab'}]);
});

test('local stop, forbidden remote status and timeout never cancel or resubmit a job',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for(const reason of ['cancel','timeout','denied']){
    const f=fixture(()=>{if(reason==='denied')throw new GatewayError('private error','http',403);return pending;});
    const done=assert.rejects(f.watch(),err=>err instanceof Error && /no remote cancellation/i.test(err.message)&&!err.message.includes('private error'));
    await drain();if(reason==='cancel')f.cancel();if(reason==='timeout')t.mock.timers.tick(30*60_000);
    await done;assert.equal(f.calls.length,1);
  }
});

const nativeId='native-1';
const nativeRow=(fields:Partial<AsyncJobSnapshotItem>={}):AsyncJobSnapshotItem=>({
  id:nativeId,type:'extension',status:'running',ownerId:'agent-1',startTime:1,
  label:'private title',intent:'private intent',caption:'private caption',command:'private command',...fields,
});
const jobSnapshot=(running:AsyncJobSnapshotItem[]=[],recent:AsyncJobSnapshotItem[]=[]):AsyncJobSnapshot=>({
  running,recent,delivery:{queued:0,delivering:false,pendingJobIds:[]},
});

function terminalFixture({mode='silent',approved=true,hasManagedTimers=true,runNative=false,jobId=nativeId,kind='main',cards=false}:
  {mode?:'native'|'silent'|'ask';approved?:boolean;hasManagedTimers?:boolean;runNative?:boolean;jobId?:string;kind?:'main'|'sub';cards?:boolean}={}){
  const controller=new AbortController();
  const events=new Map<string,(event:unknown,ctx:ExtensionContext)=>unknown>();
  const notices:string[]=[],reviews:string[]=[],reports:OperationReport[]=[],calls:Parameters<Operation['request']>[]=[],
    statuses:(string|undefined)[]=[],checkpoints:string[][]=[],jobLabels:string[]=[],nativeStops:string[]=[];
  const generationListeners=new Set<()=>void>();
  const credentials={generation:1,onGeneration(fn:()=>void){generationListeners.add(fn);return ()=>generationListeners.delete(fn);}};
  const config={backgroundJobs:true,monitorMode:mode,baseUrl:'https://fixture.invalid/v1'};
  const inspection={binding:Symbol(),diagnosticSignal:controller.signal};
  let wire='wire-1',session='session-1',sameSource=true,lookUp=()=> 'credential-1',select=(choices:readonly string[])=>choices[0];
  let response:(path:string)=>unknown=()=>pending,review=async()=>approved,readSnapshot:ExtensionContext['getAsyncJobSnapshot']=()=>null;
  const jobs=new Map<string,AbortController>(),requestSignals:AbortSignal[]=[],jobProgress:string[]=[],settled:string[]=[];
  const resultCards:ResultCardDetails[]=[],noticeLevels:(string|undefined)[]=[];
  let beforeCard=async()=>true;
  let stopNative=(job:string)=>{jobs.get(job)?.abort();return true;};
  const ctx={mode:'tui',hasUI:true,agent:{kind,id:'agent-1'},cwd:'/workspace',
    sessionManager:{getSessionId:()=>session,getCwd:()=>'/workspace'},modelRegistry:{authStorage:{credentials}},
    isIdle:()=>true,setTimeout:hasManagedTimers?setTimeout:undefined,clearTimer:hasManagedTimers?clearTimeout:undefined,
    ui:{setStatus:(_key:string,value?:string)=>statuses.push(value),notify:(message:string,level?:string)=>{notices.push(message);noticeLevels.push(level);}},
    getAsyncJobSnapshot:()=>readSnapshot(),
    startAsyncJob(label:string,run:(job:ExtensionAsyncJobRunContext)=>Promise<string>){
      jobLabels.push(label);
      const nativeJob=jobLabels.length===1?jobId:`${jobId}-${jobLabels.length}`;
      if(runNative){
        const jobController=new AbortController();
        jobs.set(nativeJob,jobController);
        void run({jobId:nativeJob,signal:jobController.signal,isShutdown:()=>false,
          reportProgress:async(text:string)=>{jobProgress.push(text);}}).then(
          value=>{settled.push(value);},(error:Error)=>{settled.push(error.message);},
        );
      }
      return nativeJob;
    },
    cancelAsyncJob:(value:string)=>{nativeStops.push(value);return stopNative(value);},
  } as unknown as ExtensionContext;
  const provider={inspection,state:{config},wireSessionId:()=>wire,ownsSource:()=>sameSource} as unknown as Registration;
  const pi={on:(name:string,fn:(event:unknown,ctx:ExtensionContext)=>unknown)=>events.set(name,fn)} as unknown as ExtensionAPI;
  const monitors=registerMonitors(pi,provider);
  const operation=():Operation=>{
    const proof=lookUp();
    const op={config,monitors,signal:controller.signal,ctx,current:()=>!controller.signal.aborted && sameSource,
      hash:(value:string)=>value===id||value===otherId?'1234567890ab':`${proof}:${value.replace(id,'digest').replace(otherId,'other-digest')}`,hasSecret:()=>false,safe:String,
      notify:(message:string)=>notices.push(message),report:async(report:OperationReport)=>{reports.push(report);},
      choose:async(_title:string,choices:string[])=>select(choices),
      confirm:async(_title:string,scope:string)=>{reviews.push(scope);return review();},
      checkpoint:(...parts:string[])=>checkpoints.push(parts),
      resultCard:cards?async()=>false:undefined,
      resume:async(signal:AbortSignal,read:(fresh:Operation)=>Promise<unknown>)=>{
        const current=()=>!signal.aborted && op.current() && proof===lookUp();
        if(!current())return;
        return read({...op,signal,current,
          request:async(...args:Parameters<Operation['request']>)=>{requestSignals.push(signal);calls.push(args);return response(args[0]);},
          resultCard:cards?async(details:ResultCardDetails)=>{
            if(!await beforeCard() || !current())return false;
            resultCards.push(details);return true;
          }:undefined,
        });
      },
    } as unknown as Operation;
    return op;
  };
  return {notices,noticeLevels,reviews,reports,calls,statuses,checkpoints,jobLabels,nativeStops,requestSignals,jobProgress,settled,operation,resultCards,
    beforeCard:(run:()=>Promise<boolean>)=>{beforeCard=run;},
    watch:(target=id)=>watchFal(operation(),target),manage:(args='')=>monitorCommand.run(operation(),args),
    snapshot:(read:ExtensionContext['getAsyncJobSnapshot'])=>{readSnapshot=read;},
    cancelJob:()=>jobs.get(jobId)?.abort(),
    failNativeStop:()=>{stopNative=()=>{throw new Error('private host error');};},
    respond:(get:(path:string)=>unknown)=>{response=get;},review:(confirm:()=>Promise<boolean>)=>{review=confirm;},
    choose:(pick:(choices:readonly string[])=>string)=>{select=pick;},
    emit:(name:string,event?:unknown)=>events.get(name)?.(event??{type:name},ctx),
    cancel:()=>controller.abort(),changeAuthority:()=>{sameSource=false;},changeWire:()=>{wire='wire-2';},
    changeSession:()=>{session='session-2';},replaceKey:()=>{lookUp=()=> 'credential-2';},
    rotate:()=>{credentials.generation++;for(const fn of generationListeners)fn();},
  };
}

const uiOutput=(fixture:{notices:string[];reports:OperationReport[];statuses:(string|undefined)[]})=>
  JSON.stringify([fixture.notices,fixture.reports,fixture.statuses]);

test('only valid main interactive reload aliases stop active watches and announce the local stop',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for(const command of ['/reload tree keep','/refresh keep TREE']){
    const f=terminalFixture();await f.watch();await drain();
    for(const [source,text] of [['interactive','/reload invalid'],['interactive','/refresh tree no'],['rpc','/refresh'],['interactive',' /refresh']])
      f.emit('input',{source,text});
    assert.match(f.statuses.at(-1)??'',/silent monitor/);
    assert.equal(f.notices.length,1);
    assert.equal(f.emit('input',{source:'interactive',text:command}),undefined);
    assert.equal(f.statuses.at(-1),undefined);
    assert.match(f.notices.at(-1)??'',/stopped locally.*no remote cancellation/i);
    t.mock.timers.tick(1000);await drain();
    assert.equal(f.calls.length,1);
    f.cancel();
  }
});

test('acknowledged cancellation stays pending during a late read and settles locally without agent delivery',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for(const mode of ['silent','native'] as const){
    const f=terminalFixture({mode,runNative:true,cards:true}),late=Promise.withResolvers<unknown>();
    const op=f.operation(),monitors=op.monitors!,target=op.hash('test:monitor');
    f.respond(()=>late.promise);
    await watchRemote(op,'Test job',async fresh=>await fresh.request('response') as MonitorStatus,undefined,target);await drain();
    const scope=monitors.capture(op.ctx,op.signal,op.hash('status-monitors'))!;
    monitors.markCancelling(scope,target);
    f.respond(()=>({status:'cancelled',phase:'cancelled'}));
    late.resolve({status:'queued',phase:'waiting'});await drain();
    await f.manage('list');
    assert.match(f.reports.at(-1)?.rows[0]?.cells.at(-1)??'',/cancelling/i);
    t.mock.timers.tick(1000);await drain();
    assert.equal(f.notices.filter(notice=>/test job: cancelled/i.test(notice)).length,1);
    assert.doesNotMatch(f.settled.join(' '),/test job: cancelled/i);
    assert.doesNotMatch(f.jobProgress.join(' '),/queued|cancelled/i);
    assert.deepEqual(f.nativeStops,mode==='native'?[nativeId]:[]);
    assert.deepEqual(f.resultCards,[]);
    await f.manage('list');assert.deepEqual(f.reports.at(-1)?.rows,[]);
    f.cancel();
  }
});

test('a refused cancellation releases an independently observed terminal status',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const f=terminalFixture({mode:'native',runNative:true}),late=Promise.withResolvers<unknown>();
  const op=f.operation(),target=op.hash('test:monitor');
  f.respond(()=>late.promise);
  await watchRemote(op,'Test job',async fresh=>await fresh.request('response') as MonitorStatus,undefined,target);await drain();
  const release=holdRemoteCancellation(op,target);
  late.resolve({status:'cancelled',phase:'cancelled'});await drain();
  assert.deepEqual(f.settled,[]);
  release();await drain();
  assert.deepEqual(f.settled,['Test job: cancelled']);
  assert.deepEqual(f.nativeStops,[]);
  f.cancel();
});

test('silent Fal watch reads status only, shows local progress, and never submits a model result',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const f=terminalFixture();
  await f.watch();await drain();
  assert.match(f.reviews[0],/does not.*model turn/i);
  assert.equal(f.calls.length,1);
  assert.equal(f.jobLabels.length,0);
  assert.match(f.statuses.at(-1)??'',/1.*monitor.*\/omniroute jobs monitors/);
  await f.manage('list');
  assert.doesNotMatch(f.reports.at(-1)?.notes?.join(' ')??'',/OMP \/jobs/);
  assert.match(uiOutput(f),/IN_QUEUE.*queue position 4/);
  f.respond(()=>({id,status:'COMPLETED',video_url:'https://private.invalid/video',logs:['gateway-private']}));
  t.mock.timers.tick(1000);await drain();
  assert.match(f.notices.at(-1)??'',/COMPLETED/);
  assert.equal(f.statuses.at(-1),undefined);
  assert.deepEqual(f.checkpoints.at(-1),['video','credential-1:video:id:digest','COMPLETED']);
  assert.doesNotMatch(uiOutput(f),new RegExp(`${id}|private\\.invalid|gateway-private|upstream-reference`));
  for(const [path,options] of f.calls){
    assert.equal(path,`fal/jobs/${id}`);assert.equal(options?.method??'GET','GET');assert.deepEqual(options?.query,{result:'false'});
  }
});

test('Fal terminal cards replace only silent success and keep native job results',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for(const [mode,delivery] of [['silent','silent'],['native','native'],['ask','silent'],['ask','native']] as const){
    const f=terminalFixture({mode,cards:true,runNative:true});
    f.choose(choices=>choices.find(choice=>choice.toLowerCase().startsWith(delivery))!);
    await f.watch();await drain();
    assert.deepEqual(f.resultCards,[]);
    f.respond(()=>({id,status:'COMPLETED',video_url:'https://private.invalid/video',logs:['private-gateway-output']}));
    t.mock.timers.tick(1000);await drain();
    assert.equal(f.resultCards.length,1);
    const [{elapsedMs,...details}]=f.resultCards;
    assert.ok(Number.isSafeInteger(elapsedMs) && elapsedMs!>=0);
    assert.deepEqual(details,{kind:'falVideo',status:'completed',receiptId:'1234567890ab'});
    assert.equal(f.notices.length,1,'only the startup notice remains');
    assert.equal(f.jobLabels.length,delivery==='native'?1:0);
    assert.deepEqual(f.settled,delivery==='native'?
      ['Fal video 1234567890ab: COMPLETED · Use /omniroute media video poll to save the result.']:[]);
    assert.equal(f.calls.length,2);
    for(const [path,options] of f.calls){
      assert.equal(path,`fal/jobs/${id}`);assert.equal(options?.method??'GET','GET');assert.deepEqual(options?.query,{result:'false'});
    }
    assert.doesNotMatch(JSON.stringify([f.resultCards,f.notices,f.jobProgress,f.settled]),new RegExp(`${id}|private`));
    f.cancel();
  }
});

test('Fal result cards omit the receipt field if it contains an upstream identifier',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const f=terminalFixture({cards:true});
  f.respond(()=>({id,status:'COMPLETED',request_id:'567890'}));
  await f.watch();await drain();
  assert.equal(f.resultCards.length,1);
  assert.equal(f.resultCards[0].receiptId,undefined);
  assert.equal(f.resultCards[0].status,'completed');
  assert.equal(f.notices.length,1);
  f.cancel();
});

test('failed and cancelled Fal states keep their warnings and synthetic terminal states produce no card',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for(const [status,cardStatus,notice] of [
    ['FAILED','failed',/FAILED/],['CANCELED','cancelled',/CANCELED/],
    ['SUBMISSION_UNKNOWN',undefined,/Tracking is incomplete. Do not resubmit./],
    ['forbidden',undefined,/no matching, readable remote status/],
  ] as const){
    const f=terminalFixture({cards:true});
    f.respond(()=>{if(status==='forbidden')throw new GatewayError('private gateway body','http',403);return {id,status};});
    await f.watch();await drain();
    assert.deepEqual(f.resultCards.map(card=>card.status),cardStatus?[cardStatus]:[]);
    assert.match(f.notices.at(-1)??'',notice);
    assert.equal(f.noticeLevels.at(-1),'warning');
    assert.doesNotMatch(uiOutput(f),/private gateway body/);
    assert.equal(f.calls.length,1);
    f.cancel();
  }
});

test('non-admitted or rejected result cards leave the original monitor outcomes untouched',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for(const mode of ['silent','native'] as const){
    for(const throws of [true,false]){
      const f=terminalFixture({mode,cards:true,runNative:true});
      f.beforeCard(async()=>{if(throws)throw new Error('private renderer error');return false;});
      f.respond(()=>({id,status:'COMPLETED'}));
      await f.watch();await drain();
      const completion='Fal video 1234567890ab: COMPLETED · Use /omniroute media video poll to save the result.';
      if(mode==='silent')assert.equal(f.notices.at(-1),completion);
      else {assert.deepEqual(f.settled,[completion]);assert.equal(f.notices.length,1);}
      assert.equal(f.calls.length,1);
      f.cancel();
    }
  }
});

test('ask honors only the chosen delivery mode and still requires confirmation',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const declined=terminalFixture({mode:'ask',approved:false});
  declined.choose(choices=>choices.find(label=>/silent/i.test(label))!);
  await declined.watch();await drain();
  assert.match(declined.reviews[0],/does not.*model turn/i);
  assert.equal(declined.calls.length,0);assert.equal(declined.jobLabels.length,0);
  const native=terminalFixture({mode:'ask'});
  native.choose(choices=>choices.find(label=>/native/i.test(label))!);
  await native.watch();
  assert.match(native.reviews[0],/paid model turn/i);
  assert.equal(native.jobLabels.length,1);
  native.cancel();
});

test('watch only offers available delivery channels and never promotes an unavailable silent monitor',async()=>{
  const f=terminalFixture({mode:'ask',hasManagedTimers:false,approved:false});
  f.choose(choices=>{assert.equal(choices.length,1);assert.match(choices[0],/native/i);return choices[0];});
  const op=f.operation();
  assert.equal(canWatch(op),true);await f.watch();
  assert.match(f.reviews[0],/paid/);
  Object.assign(op.ctx,{startAsyncJob:undefined});
  assert.equal(canWatch(op),false);
  assert.equal(canWatch(terminalFixture({mode:'silent',hasManagedTimers:false}).operation()),false);
  assert.equal(canWatch(terminalFixture({kind:'sub'}).operation()),false);
  assert.deepEqual(f.jobLabels,[]);assert.deepEqual(f.calls,[]);
});

test('changing a local receipt during delivery selection or approval cannot start an OMP job',async()=>{
  for(const stage of ['mode','approval','late-rotation']){
    const f=terminalFixture({mode:'ask'}),op=f.operation();
    let valid=true;
    f.choose(choices=>{if(stage==='mode')valid=false;return choices.find(choice=>/native/i.test(choice))!;});
    f.review(()=>{if(stage==='approval')valid=false;return true;});
    await watchRemote(op,'Batch example',async()=>{throw new Error('unexpected monitor');},async()=>{
      if(stage==='late-rotation'&&f.reviews.length)f.changeSession();
      return valid;
    });
    assert.equal(f.reviews.length,stage==='mode'?0:1);
    assert.deepEqual(f.jobLabels,[]);assert.deepEqual(f.calls,[]);
  }
});

test('silent monitoring without managed timers cannot fall back to a native job',async()=>{
  const f=terminalFixture({hasManagedTimers:false});
  await f.watch();await drain();
  assert.match(f.notices.at(-1)??'',/no native job/i);
  assert.equal(f.calls.length,0);assert.equal(f.jobLabels.length,0);
});

test('stop, scope loss and deadline win over an awaited Fal terminal card',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for(const move of ['local-stop','rotation','branch','native-stop','deadline'] as const){
    const f=terminalFixture({cards:true,mode:move==='native-stop'?'native':'silent',runNative:true});
    const admission=Promise.withResolvers<boolean>();
    let awaiting=false;
    f.respond(()=>({id,status:'COMPLETED'}));
    f.beforeCard(()=>{awaiting=true;return admission.promise;});
    await f.watch();await drain();
    assert.equal(awaiting,true);
    if(move==='local-stop')await f.manage('stop m1');
    else if(move==='rotation')f.rotate();
    else if(move==='branch')f.emit('session_before_branch');
    else if(move==='native-stop')f.cancelJob();
    else t.mock.timers.tick(30*60_000);
    admission.resolve(true);await drain();
    assert.deepEqual(f.resultCards,[]);
    assert.equal(f.statuses.at(-1),undefined);
    assert.doesNotMatch([uiOutput(f),...f.settled].join(' '),/COMPLETED/);
    if(move==='deadline')assert.match(f.notices.at(-1)??'',/local monitoring deadline reached/);
    assert.equal(f.calls.length,1);
    f.cancel();
  }
});

test('monitor stop only accepts a local monitor ID and cancels a pending read without publishing a late result',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const f=terminalFixture({cards:true}),late=Promise.withResolvers<unknown>();
  f.respond(()=>late.promise);
  await f.watch();await drain();
  await f.manage('list');
  const local=f.reports.at(-1)?.rows[0]?.cells[0];
  assert.ok(local);
  await f.manage(`stop ${id}`);
  assert.match(f.statuses.at(-1)??'',/1.*monitor/);
  await f.manage(`stop ${local}`);
  assert.match(f.notices.at(-1)??'',/stopped locally.*no remote cancellation/i);
  late.resolve({id,status:'COMPLETED'});
  await drain();t.mock.timers.tick(30*60_000);await drain();
  assert.equal(f.statuses.at(-1),undefined);
  assert.equal(f.calls.length,1);assert.equal(f.checkpoints.length,0);
  assert.doesNotMatch(uiOutput(f),/COMPLETED/);
  assert.deepEqual(f.resultCards,[]);
});

function confirmFalCancellation(op:Operation,id:string){
  return reconcileRemoteCancellation(op,remoteMonitorTarget(op,'video',id),'cancelled');
}

test('confirmed Fal cancellation stops only the exact watch even when the display tags collide',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const f=terminalFixture(),late=Promise.withResolvers<unknown>();
  const target=`fal/jobs/${id}`,other=`fal/jobs/${otherId}`;
  f.respond(path=>path===target?late.promise:{id:otherId,status:'IN_QUEUE'});
  await f.watch();await drain();
  await f.watch(otherId);await drain();
  await f.watch();await drain();
  assert.deepEqual(f.calls.map(([path])=>path),[target,other]);
  assert.equal(confirmFalCancellation(f.operation(),id),true);
  assert.equal(confirmFalCancellation(f.operation(),id),false);
  assert.deepEqual(f.requestSignals.map(signal=>signal.aborted),[true,false]);
  late.resolve({id,status:'COMPLETED'});
  await drain();t.mock.timers.tick(1000);await drain();
  await f.manage('list');
  assert.equal(f.reports.at(-1)?.rows.length,1);
  assert.deepEqual(f.calls.map(([path])=>path),[target,other,other]);
  for(const [,options] of f.calls){
    assert.equal(options?.method??'GET','GET');
    assert.deepEqual(options?.query,{result:'false'});
  }
  assert.doesNotMatch(uiOutput(f),/COMPLETED/);
  f.cancel();await drain();
});

test('a targeted Fal watch and an untargeted watch may share a display label',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const f=terminalFixture();
  await f.watch();await drain();
  const label='Fal video 1234567890ab';
  const read=async()=>({phase:'waiting' as const,status:'unrelated'});
  await watchRemote(f.operation(),label,read);await drain();
  await watchRemote(f.operation(),label,read);await drain();
  assert.equal(confirmFalCancellation(f.operation(),id),true);
  await f.manage('list');
  const rows=f.reports.at(-1)?.rows;
  assert.deepEqual(rows?.map(row=>row.cells.at(-1)),['unrelated']);
  f.cancel();await drain();
});

test('a different session or credential cannot stop an owned Fal watch',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const f=terminalFixture(),owner=f.operation();
  await f.watch();await drain();
  const otherSession={...owner,ctx:{...owner.ctx,sessionManager:{...owner.ctx.sessionManager,getSessionId:()=> 'session-2'}}};
  assert.equal(confirmFalCancellation(otherSession,id),false);
  f.replaceKey();
  assert.equal(confirmFalCancellation(f.operation(),id),false);
  assert.equal(f.requestSignals[0].aborted,false);
  f.cancel();await drain();
});

test('a closing terminal cannot interrupt local Fal monitor removal',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const f=terminalFixture(),late=Promise.withResolvers<unknown>(),op=f.operation();
  f.respond(()=>late.promise);
  await f.watch();await drain();
  op.ctx.ui.setStatus=()=>{throw new Error('private terminal error');};
  assert.equal(confirmFalCancellation(op,id),true);
  assert.equal(f.requestSignals[0].aborted,true);
  late.resolve({id,status:'COMPLETED'});await drain();
  await f.manage('list');
  assert.equal(f.reports.at(-1)?.rows.length,0);
  assert.doesNotMatch(uiOutput(f),/COMPLETED|private terminal error/);
  f.cancel();
});

test('scope changes abort active monitors and block unconfirmed launches completing after a transition',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for(const event of ['session_before_switch','session_before_branch','session_before_tree','session_shutdown','message_end','owner-abort','rotation','input','resources_discover']){
    const f=terminalFixture();await f.watch();await drain();
    if(event==='owner-abort')f.cancel();
    else if(event==='rotation')f.rotate();
    else if(event==='message_end')f.emit(event,{message:{role:'assistant',stopReason:'aborted'}});
    else if(event==='input')assert.equal(f.emit(event,{source:'interactive',text:'/reload tree keep'}),undefined);
    else if(event==='resources_discover')f.emit(event,{reason:'reload'});
    else f.emit(event);
    await drain();
    assert.equal(f.statuses.at(-1),undefined);
    t.mock.timers.tick(1000);await drain();
    assert.equal(f.calls.length,1);
  }
  const f=terminalFixture(),late=Promise.withResolvers<boolean>();
  f.review(()=>late.promise);
  const start=f.watch();await drain();
  f.emit('session_before_tree');late.resolve(true);await start;await drain();
  assert.equal(f.calls.length,0);assert.equal(f.jobLabels.length,0);
});

test('a late Fal terminal result is not delivered after credential rotation or branch navigation',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for(const invalidate of ['rotation','branch'] as const){
    const f=terminalFixture({cards:true}),late=Promise.withResolvers<unknown>();
    f.respond(()=>late.promise);
    await f.watch();await drain();
    assert.equal(f.calls.length,1);
    if(invalidate==='rotation')f.rotate();else f.emit('session_before_branch');
    late.resolve({id,status:'COMPLETED'});await drain();
    assert.deepEqual(f.resultCards,[]);
    assert.doesNotMatch(uiOutput(f),/COMPLETED/);
    f.cancel();
  }
});

test('a silent watch loses its scope when the credential, gateway ownership, or session changes without a lifecycle event',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for(const move of ['changeSession','changeWire','changeAuthority','replaceKey'] as const){
    const f=terminalFixture();await f.watch();await drain();
    f[move]();
    await f.manage('list');
    assert.ok(!f.reports.some(report=>report.rows.length));
    t.mock.timers.tick(1000);await drain();
    assert.equal(f.calls.length,1);
    assert.equal(f.statuses.at(-1),undefined);
  }
});

test('pruning an old watch cannot cancel a native job ID through a repointed session context',async()=>{
  const same=terminalFixture({mode:'native'});
  await same.watch();await same.manage('list');
  const local=same.reports.at(-1)?.rows[0]?.cells[0];
  assert.ok(local);
  await same.manage(`stop ${local}`);
  assert.deepEqual(same.nativeStops,['native-1']);
  const moved=terminalFixture({mode:'native'});
  await moved.watch();moved.changeSession();
  await moved.manage('list');
  assert.equal(moved.reports.at(-1)?.rows.length,0);
  assert.deepEqual(moved.nativeStops,[]);
});

test('native monitor list correlates a watch to /jobs without copying snapshot text or unrelated jobs',async()=>{
  const f=terminalFixture({mode:'native'});
  f.snapshot(()=>jobSnapshot([nativeRow(),nativeRow({id:'unrelated-native'})],
    [nativeRow({ownerId:'unrelated-agent',status:'cancelled'})]));
  await f.watch();await f.manage('list');
  const report=f.reports.at(-1)!;
  const row=report.rows[0];
  assert.match(row.cells[0],/^m[1-9]\d*$/);
  assert.equal(report.rows.length,1);
  assert.match(row.cells.join(' '),/native-1.*Running/);
  assert.match(report.notes?.join(' ')??'',/OMP \/jobs/);
  assert.match(f.jobLabels[0],new RegExp(`\\b${row.cells[0]}\\b`));
  assert.match(f.notices[0],/\/omniroute jobs monitors/);
  assert.doesNotMatch(uiOutput(f),new RegExp(`${id}|private |unrelated-`));
  f.cancel();
});

test('a missing, unrelated or unavailable native job snapshot does not stop status reads',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const f=terminalFixture({mode:'native',runNative:true});
  await f.watch();await drain();
  for(const [snapshot,label] of [
    [()=>jobSnapshot([],[nativeRow({ownerId:'unrelated-agent',status:'failed'}),nativeRow({type:'bash',status:'cancelled'})]),'Not in snapshot'],
    [()=>null,'Snapshot unavailable'],
    [()=>{throw new Error('private snapshot error');},'Snapshot unavailable'],
  ] as const){
    f.snapshot(snapshot);
    await f.manage('list');
    const row=f.reports.at(-1)?.rows[0];
    assert.ok(row);
    assert.match(row.cells.join(' '),new RegExp(`native-1.*${label}`));
    assert.match(row.cells.join(' '),/IN_QUEUE/);
  }
  t.mock.timers.tick(1000);await drain();
  assert.equal(f.calls.length,2);
  assert.deepEqual(f.nativeStops,[]);
  assert.doesNotMatch(uiOutput(f),/unrelated-agent|private snapshot error/);
  f.cancel();await drain();
});

test('a confirmed native finish or cancellation aborts a pending monitor read without requesting cancellation',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for(const status of ['completed','failed','cancelled'] as const){
    const f=terminalFixture({mode:'native',runNative:true}),late=Promise.withResolvers<unknown>();
    f.respond(()=>late.promise);
    f.snapshot(()=>jobSnapshot([nativeRow()]));
    await f.watch();await drain();
    assert.equal(f.calls.length,1);
    f.snapshot(()=>jobSnapshot([],[nativeRow({status,endTime:2})]));
    await f.manage('list');
    assert.equal(f.reports.at(-1)?.rows.length,0);
    assert.equal(f.requestSignals[0].aborted,true);
    late.resolve({id,status:'COMPLETED'});
    await drain();
    t.mock.timers.tick(30*60_000);await drain();
    f.rotate();
    assert.deepEqual(f.nativeStops,[]);
    assert.equal(f.calls.length,1);
    assert.equal(f.checkpoints.length,0);
    assert.doesNotMatch([uiOutput(f),...f.jobProgress,...f.settled].join(' '),/COMPLETED|private /);
  }
});

test('the next status poll reconciles a confirmed native stop without a new remote read',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const f=terminalFixture({mode:'native',runNative:true});
  f.snapshot(()=>jobSnapshot([nativeRow()]));
  await f.watch();await drain();
  f.snapshot(()=>jobSnapshot([],[nativeRow({status:'cancelled',endTime:2})]));
  t.mock.timers.tick(1000);await drain();
  assert.equal(f.calls.length,1);
  assert.match(f.settled[0]??'',/monitoring stopped locally/i);
  assert.deepEqual(f.nativeStops,[]);
});

test('native /jobs cancellation wins over a late status response and does not get repeated on rotation',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const f=terminalFixture({mode:'native',runNative:true}),late=Promise.withResolvers<unknown>();
  f.respond(()=>late.promise);
  await f.watch();await drain();
  f.cancelJob();f.rotate();
  assert.equal(f.requestSignals[0].aborted,true);
  late.resolve({id,status:'COMPLETED'});
  await drain();await f.manage('list');
  assert.equal(f.reports.at(-1)?.rows.length,0);
  assert.deepEqual(f.nativeStops,[]);
  assert.equal(f.checkpoints.length,0);
  assert.doesNotMatch(f.settled.join(' '),/COMPLETED/);
});

test('a late response is not published after the native job has already settled',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const f=terminalFixture({mode:'native',runNative:true}),late=Promise.withResolvers<unknown>();
  f.respond(()=>late.promise);
  f.snapshot(()=>jobSnapshot([nativeRow()]));
  await f.watch();await drain();
  f.snapshot(()=>jobSnapshot([],[nativeRow({status:'completed',endTime:2})]));
  late.resolve({id,status:'COMPLETED'});
  await drain();
  assert.match(f.settled[0]??'',/monitoring stopped locally/i);
  assert.doesNotMatch(f.jobProgress.join(' '),/COMPLETED/);
  assert.deepEqual(f.nativeStops,[]);
});

test('stopping native monitoring aborts local requests even when OMP cannot cancel the job',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const f=terminalFixture({mode:'native',runNative:true}),late=Promise.withResolvers<unknown>();
  f.respond(()=>late.promise);f.failNativeStop();
  await f.watch();await drain();await f.manage('list');
  const local=f.reports.at(-1)?.rows[0]?.cells[0];
  await f.manage(`stop ${local}`);
  assert.equal(f.requestSignals[0].aborted,true);
  assert.match(f.notices.at(-1)??'',/stopped locally/i);
  late.resolve({id,status:'COMPLETED'});await drain();
  assert.doesNotMatch([uiOutput(f),...f.settled].join(' '),/private host error|COMPLETED/);
});

test('confirmed Fal cancellation stops only its native job, even if host cancellation throws',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for(const throws of [false,true]){
    const f=terminalFixture({mode:'native',runNative:true}),late=Promise.withResolvers<unknown>();
    f.respond(path=>path===`fal/jobs/${id}`?late.promise:{id:otherId,status:'IN_QUEUE'});
    if(throws)f.failNativeStop();
    await f.watch();await drain();
    await f.watch(otherId);await drain();
    assert.equal(confirmFalCancellation(f.operation(),id),true);
    assert.deepEqual(f.nativeStops,[nativeId]);
    assert.deepEqual(f.requestSignals.map(signal=>signal.aborted),[true,false]);
    late.resolve({id,status:'COMPLETED'});await drain();
    assert.match(f.settled[0]??'',/monitoring stopped locally/i);
    assert.doesNotMatch([uiOutput(f),...f.jobProgress,...f.settled].join(' '),/private host error|COMPLETED/);
    await f.manage('list');
    assert.deepEqual(f.reports.at(-1)?.rows.map(row=>row.cells[3]),['native-1-2']);
    f.cancel();await drain();
  }
});

test('an invalid native job reference is not echoed in the monitor list or startup notice',async()=>{
  for(const jobId of ['private job\n\x1b[1m',id]){
    const f=terminalFixture({mode:'native',jobId});
    await f.watch();await f.manage('list');
    assert.equal(f.reports.at(-1)?.rows.length,1);
    assert.doesNotMatch(uiOutput(f),new RegExp(`${id}|private job|proc://`));
    f.cancel();
  }
});

test('native watch cannot be started by a subagent',async()=>{
  const f=terminalFixture({mode:'native',kind:'sub'});
  await f.watch();await f.manage('list');
  assert.equal(f.reviews.length,0);
  assert.equal(f.jobLabels.length,0);
  assert.equal(f.reports.length,0);
});
