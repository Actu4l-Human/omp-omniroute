import {expect,test} from 'bun:test';
import {createHash} from 'node:crypto';
import {mock} from 'node:test';
import type {ExtensionAgentRunContext,ExtensionAgentSpec,ExtensionAgentStarted,ExtensionAPI,ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import {AsyncJobManager} from '@oh-my-pi/pi-coding-agent/async/job-manager';
import {Settings} from '@oh-my-pi/pi-coding-agent/config/settings';
import {startExtensionAgent} from '@oh-my-pi/pi-coding-agent/extensibility/extensions/agent-run';
import {IrcBus} from '@oh-my-pi/pi-coding-agent/irc/bus';
import {OPERATOR_SENDER_ID} from '@oh-my-pi/pi-coding-agent/irc/irc-types';
import {InputController} from '@oh-my-pi/pi-coding-agent/modes/controllers/input-controller';
import {AgentRegistry} from '@oh-my-pi/pi-coding-agent/registry/agent-registry';
import {asyncJobSnapshot} from '@oh-my-pi/pi-coding-agent/session/async-job-views';
import {SessionManager} from '@oh-my-pi/pi-coding-agent/session/session-manager';
import {AgentOutputManager} from '@oh-my-pi/pi-coding-agent/task/output-manager';
import {MonitorManager,registerMonitors} from '../src/background.ts';
import {GatewayError} from '../src/gateway.ts';
import {jobCommands} from '../src/jobs.ts';
import type {Operation} from '../src/operations.ts';
import type {Registration} from '../src/registration.ts';

const model='openai/gpt-6.2-sol',first='resp_fixture_first',next='resp_fixture_next';
const original='Private original assignment.',followUp='Private independent follow-up.';
const row=(id:string,status='queued')=>({object:'response',id,model,status,output:[]});

function withHub(mode:'deadline'|'follow-up'|'stop'|'cancelled'|'cancelling'|'failed'){
  const cwd=process.cwd(),ownerId='main';
  const sessionManager=SessionManager.inMemory(cwd),manager=new AsyncJobManager({});
  const registry=new AgentRegistry(),bus=new IrcBus(registry);
  const outputManager=new AgentOutputManager(()=>null),controller=new AbortController();
  const teardown=new Set<()=>Promise<void>>();
  const calls:string[]=[],notices:string[]=[];
  let receipt:unknown,posts=0,follow:'refuse'|'accept'|'unknown'='refuse';
  let started!:ExtensionAgentStarted;
  let cancelled=false;
  const config={jobs:true,remoteAgents:true,backgroundJobs:true,noLog:false,baseUrl:'http://127.0.0.1:20128/v1'};
  const provider={inspection:{binding:Symbol(),diagnosticSignal:controller.signal},state:{config},
    wireSessionId:()=>undefined,ownsSource:()=>true} as unknown as Registration;
  const ctx={cwd,agent:{kind:'main',id:ownerId},mode:'tui',hasUI:true,sessionManager,modelRegistry:{},
    ui:{notify:(text:string)=>notices.push(text)},cancelAsyncJob:(id:string)=>manager.cancel(id),
    getAsyncJobSnapshot:()=>asyncJobSnapshot(manager,ownerId),setTimeout,clearTimer:clearTimeout,
    async startAgent(spec:ExtensionAgentSpec,run:(turn:ExtensionAgentRunContext)=>Promise<string>){
      started=await startExtensionAgent({cwd,ownerId,registry,manager,sessionManager,settings:undefined,bus:()=>bus,outputManager,
        lifecycle:undefined,emitFrame(){},onTeardown(close){teardown.add(close);return ()=>teardown.delete(close);}},spec,run);
      return started;
    }} as unknown as ExtensionContext;
  const op={ctx,config,monitors:new MonitorManager(provider),signal:controller.signal,current:()=>!controller.signal.aborted,catalogCurrent:()=>true,interactive:true,
    catalog:{metadata:new Map([[model,{kind:'chat',raw:{root:'gpt-6.2-sol',owned_by:'openai'}}]])},
    hash:(value:string)=>createHash('sha256').update(value).digest('hex'),hasSecret:()=>false,safe:String,
    input:async()=>original,confirm:async()=>true,notify:(text:string)=>notices.push(text),report:async()=>{},
    store:{read:async()=>receipt,update:async(_name:string,change:(value:unknown)=>unknown)=>{receipt=change(receipt);}},
    async request(path:string,options?:Parameters<Operation['request']>[1]){
      calls.push(`${options?.method??'GET'} ${path}`);
      if(path==='responses'){posts++;return row(first);}
      if(path.endsWith('/cancel')){cancelled=true;return row(first,mode);}
      return row(path.split('/')[1],cancelled?'cancelled':mode==='follow-up'?'completed':mode==='failed'?'failed':'queued');
    },
  } as unknown as Operation;
  const resume:NonNullable<Operation['resume']>=async(signal,work)=>{
    if(signal.aborted || !op.current())return;
    return work({...op,signal,current:()=>!signal.aborted && op.current()});
  };
  Object.assign(op,{resume,resumeTurn:async(signal:AbortSignal,work:(fresh:Operation)=>Promise<unknown>)=>{
    let dispatched=false;
    if(signal.aborted || !op.current())return;
    return work({...op,signal,current:()=>!signal.aborted && op.current(),get dispatched(){return dispatched;},
      async request(path,options){
        if(path!=='responses')return op.request(path,options);
        if(follow==='refuse')throw new GatewayError('private reason','config');
        dispatched=true;posts++;calls.push('POST responses');
        if(follow==='unknown')throw new GatewayError('private reason','network');
        return row(next);
      }});
  }});
  return {manager,calls,notices,get posts(){return posts;},get receipt(){return receipt;},
    get agent(){return registry.get(started.id);},get firstJob(){return manager.getJob(started.jobId);},
    start:()=>jobCommands[0].run(op,`agent ${model} --follow-up`),
    cancel:()=>jobCommands[0].run(op,`cancel ${first}`),
    follow:async(action:typeof follow)=>{
      follow=action;
      const previous=new Set(manager.getAllJobs({ownerId}).map(job=>job.id));
      const response=await bus.send({from:OPERATOR_SENDER_ID,to:started.id,body:followUp,localOnly:true});
      expect(response.outcome).toBe('injected');
      await manager.waitForAll();
      const job=manager.getAllJobs({ownerId}).find(job=>!previous.has(job.id));
      expect(job).toBeDefined();
      return job!;
    },
    async dispose(){controller.abort();await Promise.all([...teardown].map(close=>close()));await manager.dispose({timeoutMs:100});await sessionManager.close();},
  };
}

const drain=()=>{const {promise,resolve}=Promise.withResolvers<void>();setImmediate(resolve);return promise;};

test('stock OMP main composer reload aliases stop only local watches',async()=>{
  const cwd=process.cwd(),sessionManager=SessionManager.inMemory(cwd),controller=new AbortController();
  const notices:string[]=[],outputs:string[]=[],errors:string[]=[];
  const config={baseUrl:'https://fixture.invalid/v1'},settings=Settings.isolated();
  const working={mode:'tui',agent:{kind:'main',id:'main'},hasUI:true,cwd,sessionManager,modelRegistry:{},
    ui:{notify:(message:string)=>notices.push(message),setStatus(){}},setTimeout,clearTimer:clearTimeout};
  const ctx=working as unknown as ExtensionContext;
  const provider={inspection:{binding:Symbol(),diagnosticSignal:controller.signal},state:{config},
    wireSessionId:()=> 'fixture-wire',ownsSource:()=>true} as unknown as Registration;
  let onInput!:(event:{source:string;text:string},ctx:ExtensionContext)=>void;
  const pi={on(name:string,handler:typeof onInput){if(name==='input')onInput=handler;}} as unknown as ExtensionAPI;
  const monitors=registerMonitors(pi,provider);
  const composer={pendingImages:[],pendingImageLinks:[],pendingAudios:[],pendingAudioLinks:[],text:()=>'',
    onSubmit:async(_text:string,_richText:readonly string[])=>{},clearDraft(){},addToHistory(){},setRichText(){}};
  let reloads=0,tree=0,polls=0;
  const core={composer,sessionManager,settings,skillCommands:new Map(),fileSlashCommands:new Map(),
    session:{sessionManager,settings,effectiveExtensionRoots:{explicit:[],mode:'explicit-only'},agentKind:'main',customCommands:[],promptTemplates:[],
      extensionRunner:{hasHandlers:()=>true,getCommand:()=>undefined,async emitInput(text:string,_images:unknown,source:string){return onInput({source,text},ctx);}},
      async foldHead(reload:()=>Promise<void>){await reload();return true;},
      async reloadAll(reload:()=>Promise<unknown>){await reload();return {head:'unchanged' as const,errors:[]};},
      async reloadSources(_restart?:boolean,hooks?:{beforeExtensionStart?:()=>void;reconnectMcpServers?:()=>Promise<void>;refreshCommands?:()=>void}){
        reloads++;hooks?.beforeExtensionStart?.();await hooks?.reconnectMcpServers?.();hooks?.refreshCommands?.();return null;
      },
      async reloadSubagents(keep:boolean){expect(keep).toBe(true);tree++;return {failed:[],reloaded:0,changed:[]};}},
    refreshSkillState:async()=>{reloads++;},refreshSlashCommandState:async()=>{},isGuidedGoalInterviewActive:()=>false,
    showStatus:(text:string)=>outputs.push(text),showWarning:(text:string)=>outputs.push(text),showError:(text:string)=>errors.push(text),
  } as unknown as ConstructorParameters<typeof InputController>[0];
  new InputController(core).setupEditorSubmitHandler();
  try{
    for(const command of ['/reload tree keep','/refresh']){
      const scope=monitors.capture(ctx,controller.signal,'fixture-authority')!;
      expect(monitors.start(scope,'Synthetic watch','silent',async(signal,work)=>work({current:()=>!signal.aborted,signal} as Operation),
        async()=>{polls++;return {status:'queued',phase:'waiting'};})).toBeDefined();
      await drain();
      await composer.onSubmit(`${command} invalid`,[`${command} invalid`]);
      expect(errors).toEqual([]);
      expect(monitors.rows(scope)).toHaveLength(1);
      await composer.onSubmit(command,[command]);
      expect(errors).toEqual([]);
      expect(monitors.rows(scope)).toHaveLength(0);
    }
    expect(reloads).toBe(2);expect(tree).toBe(1);expect(polls).toBe(2);
    expect(notices).toHaveLength(2);
    expect(notices.every(text=>/stopped locally.*no remote cancellation/i.test(text))).toBe(true);
    expect(outputs.filter(text=>text.includes('Usage: /reload'))).toHaveLength(2);
    expect(errors).toEqual([]);
  }finally{controller.abort();await sessionManager.close();}
});

test('stock OMP Hub keeps the deadline result and parks only after native settlement',async()=>{
  mock.timers.enable({apis:['setTimeout']});
  const f=withHub('deadline');
  try{
    await f.start();await drain();
    mock.timers.tick(30*60_000);await f.manager.waitForAll();
    expect(f.firstJob?.status).toBe('failed');
    expect(f.firstJob?.errorText).toMatch(/deadline.*reattach.*original response ID/i);
    expect(f.calls).toEqual(['POST responses',`GET responses/${first}`]);
    expect(JSON.stringify(f.receipt)).not.toMatch(/resp_fixture|Private original/);
    mock.timers.tick(100);await drain();
    expect(f.agent?.status).toBe('parked');
    expect(f.firstJob?.status).toBe('failed');
  }finally{mock.timers.reset();await f.dispose();}
});

test('stock OMP Hub allows fresh approval after a local refusal but parks after an uncertain send',async()=>{
  mock.timers.enable({apis:['setTimeout']});
  const f=withHub('follow-up');
  try{
    await f.start();await f.manager.waitForAll();
    expect(f.firstJob?.status).toBe('completed');
    expect((await f.follow('refuse')).errorText).toMatch(/refused before dispatch/);
    expect(f.agent?.status).toBe('idle');
    expect(f.posts).toBe(1);
    expect((await f.follow('accept')).status).toBe('completed');
    expect(f.posts).toBe(2);
    expect((await f.follow('unknown')).errorText).toMatch(/outcome is unknown.*not retried/);
    expect(f.posts).toBe(3);
    mock.timers.tick(100);await drain();
    expect(f.agent?.status).toBe('parked');
    expect(f.calls.some(call=>call.includes('/cancel'))).toBe(false);
  }finally{mock.timers.reset();await f.dispose();}
});

for(const status of ['cancelling','cancelled'] as const)test(`stock OMP Hub settles an operator ${status} response without another agent result`,async()=>{
  mock.timers.enable({apis:['setTimeout']});
  const f=withHub(status);
  try{
    await f.start();await drain();
    expect(f.firstJob?.status).toBe('running');
    await f.cancel();
    if(status==='cancelling'){
      expect(f.firstJob?.status).toBe('running');
      mock.timers.tick(1000);await drain();
    }
    expect(f.firstJob?.status).toBe('cancelled');
    await f.manager.waitForAll();
    expect(f.notices.filter(note=>/cancelled/i.test(note))).toHaveLength(1);
    expect(f.calls.filter(call=>call.startsWith('POST'))).toEqual(['POST responses',`POST responses/${first}/cancel`]);
    expect(f.firstJob?.errorText??'').not.toMatch(/reattach|resubmit/);
  }finally{mock.timers.reset();await f.dispose();}
});

test('stock OMP Hub preserves a confirmed terminal failure and parks without reattach guidance',async()=>{
  mock.timers.enable({apis:['setTimeout']});
  const f=withHub('failed');
  try{
    await f.start();await f.manager.waitForAll();
    expect(f.firstJob?.status).toBe('failed');
    expect(f.firstJob?.errorText).toMatch(/failed/i);
    expect(f.firstJob?.errorText).not.toMatch(/reattach|resubmit/i);
    mock.timers.tick(100);await drain();
    expect(f.agent?.status).toBe('parked');
    expect(f.calls).toEqual(['POST responses',`GET responses/${first}`]);
  }finally{mock.timers.reset();await f.dispose();}
});

test('stock OMP Hub local stop leaves the remote job alone',async()=>{
  const f=withHub('stop');
  try{
    await f.start();await drain();
    expect(f.manager.cancel(f.firstJob!.id)).toBe(true);
    await f.manager.waitForAll();
    expect(f.firstJob?.status).toBe('cancelled');
    expect(f.calls).toEqual(['POST responses',`GET responses/${first}`]);
    expect(f.agent?.status).toBe('aborted');
  }finally{await f.dispose();}
});
