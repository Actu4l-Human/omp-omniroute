import assert from 'node:assert/strict';
import test from 'node:test';
import {monitorCommand,registerMonitors,watchFal} from '../src/background.ts';
import {GatewayError} from '../src/gateway.ts';
import type {Operation,OperationReport} from '../src/operations.ts';
import type {ExtensionAPI,ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import type {Registration} from '../src/registration.ts';

const id='11111111-1111-4111-8111-111111111111';
const pending={id,status:'IN_QUEUE',queue_position:4,request_id:'upstream-reference',logs:['private log']};
function fixture(get:()=>unknown){
  const controller=new AbortController(),progress:string[]=[],calls:Parameters<Operation['request']>[]=[];
  let run:Function;
  const op={config:{backgroundJobs:true},current:()=>true,signal:controller.signal,
    hasSecret:()=>false,safe:String,hash:()=> 'opaque-receipt',notify:()=>{},confirm:async()=>true,
    ctx:{startAsyncJob(_label:string,body:Function){run=body;return 'job-1';}},
    request:async(...args:Parameters<Operation['request']>)=>{calls.push(args);return get();},
    resume:async(signal:AbortSignal,work:Function)=>!signal.aborted?work({...op,signal}):undefined} as unknown as Operation;
  return {calls,progress,watch:async()=>{await watchFal(op,id);return run({jobId:'job-1',signal:controller.signal,isShutdown:()=>false,
    reportProgress:async(text:string)=>{progress.push(text);}});},cancel:()=>controller.abort()};
}
const drain=()=>new Promise<void>(resolve=>setImmediate(resolve));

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

test('local stop, forbidden remote status and timeout never cancel or resubmit a job',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for(const reason of ['cancel','timeout','denied']){
    const f=fixture(()=>{if(reason==='denied')throw new GatewayError('private error','http',403);return pending;});
    const done=assert.rejects(f.watch(),err=>err instanceof Error && /no remote cancellation/i.test(err.message)&&!err.message.includes('private error'));
    await drain();if(reason==='cancel')f.cancel();if(reason==='timeout')t.mock.timers.tick(30*60_000);
    await done;assert.equal(f.calls.length,1);
  }
});

function terminalFixture({mode='silent',approved=true,hasManagedTimers=true}:
  {mode?:'native'|'silent'|'ask';approved?:boolean;hasManagedTimers?:boolean}={}){
  const controller=new AbortController();
  const events=new Map<string,(event:unknown,ctx:ExtensionContext)=>unknown>();
  const notices:string[]=[],reviews:string[]=[],reports:OperationReport[]=[],calls:Parameters<Operation['request']>[]=[],
    statuses:(string|undefined)[]=[],checkpoints:string[][]=[],jobLabels:string[]=[],nativeStops:string[]=[];
  const generationListeners=new Set<()=>void>();
  const credentials={generation:1,onGeneration(fn:()=>void){generationListeners.add(fn);return ()=>generationListeners.delete(fn);}};
  const config={backgroundJobs:true,monitorMode:mode,baseUrl:'https://fixture.invalid/v1'};
  const inspection={binding:Symbol(),diagnosticSignal:controller.signal};
  let wire='wire-1',session='session-1',sameSource=true,lookUp=()=> 'credential-1',select=(choices:readonly string[])=>choices[0];
  let response:()=>unknown=()=>pending,review=async()=>approved;
  const ctx={mode:'tui',hasUI:true,agent:{kind:'main',id:'agent-1'},cwd:'/workspace',
    sessionManager:{getSessionId:()=>session,getCwd:()=>'/workspace'},modelRegistry:{authStorage:{credentials}},
    isIdle:()=>true,setTimeout:hasManagedTimers?setTimeout:undefined,clearTimer:hasManagedTimers?clearTimeout:undefined,
    ui:{setStatus:(_key:string,value?:string)=>statuses.push(value),notify:(message:string)=>notices.push(message)},
    startAsyncJob(label:string){jobLabels.push(label);return 'native-1';},
    cancelAsyncJob:(value:string)=>{nativeStops.push(value);return true;},
  } as unknown as ExtensionContext;
  const provider={inspection,state:{config},wireSessionId:()=>wire,ownsSource:()=>sameSource} as unknown as Registration;
  const pi={on:(name:string,fn:(event:unknown,ctx:ExtensionContext)=>unknown)=>events.set(name,fn)} as unknown as ExtensionAPI;
  const monitors=registerMonitors(pi,provider);
  const operation=():Operation=>{
    const proof=lookUp();
    const op={config,monitors,signal:controller.signal,ctx,current:()=>!controller.signal.aborted && sameSource,
      hash:(value:string)=>value===id?'1234567890ab':`${proof}:${value.replaceAll(id,'digest')}`,hasSecret:()=>false,safe:String,
      notify:(message:string)=>notices.push(message),report:async(report:OperationReport)=>{reports.push(report);},
      choose:async(_title:string,choices:string[])=>select(choices),
      confirm:async(_title:string,scope:string)=>{reviews.push(scope);return review();},
      checkpoint:(...parts:string[])=>checkpoints.push(parts),
      request:async(...args:Parameters<Operation['request']>)=>{calls.push(args);return response();},
      resume:async(signal:AbortSignal,read:(fresh:Operation)=>Promise<unknown>)=>{
        if(!signal.aborted && proof===lookUp())return read({...op,signal} as unknown as Operation);
      },
    } as unknown as Operation;
    return op;
  };
  return {notices,reviews,reports,calls,statuses,checkpoints,jobLabels,nativeStops,
    watch:()=>watchFal(operation(),id),manage:(args='')=>monitorCommand.run(operation(),args),
    respond:(get:()=>unknown)=>{response=get;},review:(confirm:()=>Promise<boolean>)=>{review=confirm;},
    choose:(pick:(choices:readonly string[])=>string)=>{select=pick;},
    emit:(name:string,event?:unknown)=>events.get(name)?.(event??{type:name},ctx),
    cancel:()=>controller.abort(),changeAuthority:()=>{sameSource=false;},changeWire:()=>{wire='wire-2';},
    changeSession:()=>{session='session-2';},replaceKey:()=>{lookUp=()=> 'credential-2';},
    rotate:()=>{credentials.generation++;for(const fn of generationListeners)fn();},
  };
}

const uiOutput=(fixture:{notices:string[];reports:OperationReport[];statuses:(string|undefined)[]})=>
  JSON.stringify([fixture.notices,fixture.reports,fixture.statuses]);

test('silent Fal watch reads status only, shows local progress, and never submits a model result',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const f=terminalFixture();
  await f.watch();await drain();
  assert.match(f.reviews[0],/does not.*model turn/i);
  assert.equal(f.calls.length,1);
  assert.equal(f.jobLabels.length,0);
  assert.match(f.statuses.at(-1)??'',/1.*monitor/);
  await f.manage('list');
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

test('silent monitoring without managed timers cannot fall back to a native job',async()=>{
  const f=terminalFixture({hasManagedTimers:false});
  await f.watch();await drain();
  assert.match(f.notices.at(-1)??'',/no native job/i);
  assert.equal(f.calls.length,0);assert.equal(f.jobLabels.length,0);
});

test('monitor stop only accepts a local monitor ID and cancels a pending read without publishing a late result',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const f=terminalFixture(),late=Promise.withResolvers<unknown>();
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
