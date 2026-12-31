import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {chmodSync,lstatSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,readlinkSync,realpathSync,rmdirSync,rmSync,symlinkSync,writeFileSync,type PathLike,type StatOptions} from 'node:fs';
import fs from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import {homedir,tmpdir} from 'node:os';
import {dirname,join,sep} from 'node:path';
import {setImmediate as nextTurn} from 'node:timers/promises';
import type {ExtensionAPI,ExtensionCommandContext,ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import {Activity} from '../src/activity.ts';
import {MonitorManager} from '../src/background.ts';
import {mapCatalog,readConfig,type Catalog} from '../src/catalog.ts';
import {RequestHistory} from '../src/history.ts';
import {observeMedia} from '../src/media-receipts.ts';
import {runOperation,type Operation,type OperationReport} from '../src/operations.ts';
import {createReceipts} from '../src/receipts.ts';
import type {Registration} from '../src/registration.ts';
import {registerVideo} from '../src/video.ts';
import {credentialDigest} from '../src/redaction.ts';
import {projectResultCard,type ResultCardDetails,type ResultCardEmitter} from '../src/result-cards.ts';
import {UsageInsights} from '../src/usage-insights.ts';
import {preflightVideoOutput} from '../src/video-output.ts';
import {mp4 as video,webm} from './video-fixtures.ts';

const root='https://127.0.0.1:20128/proxy';
const config=readConfig({OMNIROUTE_BASE_URL:root,OMNIROUTE_VIDEO:'true'});
const key='fixture-effective-key';
const job='5da65bda-d5a8-434a-a941-772c852c341d';
const media=`${root}/api/v1/media/0123456789abcdef__5da65bdad5a8434aa941772c852c341d.mp4`;
const item={b64_json:video.toString('base64'),format:'mp4'};
const prompt='private-prompt  with spacing';
const generate=`generate provider/family/model-v1.1 clip.mp4 ${prompt}`;
const queue=`queue bytedance/seedance-2.5/text-to-video ${prompt}`;
const poll=`poll ${job} clip.mp4`;

const transitions=[
  {type:'session_before_switch',reason:'new'},
  {type:'session_before_branch',reason:'branch',entryId:'fixture-entry'},
] as const;

function harness(t:TestContext,serve:(init?:RequestInit)=>Response|Promise<Response>,resolve=async(provider:string,id?:string):Promise<string|undefined>=>
  provider==='omniroute' && id==='video-session'?key:undefined,
  options:{wireSessionId?:(ctx:ExtensionContext)=>string|undefined;timeoutMs?:number;catalog?:()=>Catalog;
    owns?:(ctx:ExtensionContext)=>boolean;ownsCatalog?:(key:string)=>boolean;guard?:(ctx:ExtensionContext,key:string)=>string|undefined;
    monitors?:boolean;foreground?:null|((ctx:ExtensionContext,work:(op:Operation)=>Promise<void>)=>Promise<void>);
    cards?:'off'|'on';noLog?:boolean;beforeCard?:()=>void;background?:boolean;receipts?:boolean}={}) {
  const cwd=mkdtempSync(join(tmpdir(),'omp-video-'));
  t.after(()=>rmSync(cwd,{recursive:true,force:true}));
  type Command=Parameters<ExtensionAPI['registerCommand']>[1];
  const commands=new Map<string,Command>();
  const handlers=new Map<string,Function>();
  const pi={registerCommand:(name:string,command:Command)=>commands.set(name,command),
    on:(name:string,handler:Function)=>handlers.set(name,handler)} as unknown as ExtensionAPI;
  const requests:{url:string;method?:string;body?:unknown;auth:string|null}[]=[];
  const marks:(string|null)[]=[];
  const notices:{message:string;type?:string}[]=[];
  const progress:unknown[][]=[];
  const source=async()=>assert.fail('Unexpected web search');
  const ctx={cwd,mode:'tui',hasUI:true,isIdle:()=>true,sessionManager:{getSessionId:()=>'video-session',getCwd:():string=>ctx.cwd},
    modelRegistry:{getApiKeyForProvider:resolve,getProviderWebSearch:()=>source},
    ui:{confirm:async()=>true,notify:(message:string,type?:string)=>notices.push({message,type}),
      setWorkingMessage:(...args:unknown[])=>progress.push(['working',...args]),
      setStatus:(...args:unknown[])=>progress.push(['status',...args])}} as unknown as ExtensionCommandContext;
  const settings={...config,timeoutMs:options.timeoutMs??config.timeoutMs,backgroundJobs:!!(options.monitors || options.background),
    resultCards:options.cards??config.resultCards,noLog:options.noLog??config.noLog};
  const cards:ResultCardDetails[]=[];
  const fetchImpl:typeof fetch=async(input,init)=>{
    const headers=new Headers(init?.headers);
    requests.push({url:String(input),method:init?.method,body:init?.body?JSON.parse(String(init.body)):undefined,
      auth:headers.get('authorization')});
    marks.push(headers.get('idempotency-key'));
    return serve(init);
  };
  const inspection=new RequestHistory().bind('video-session','main');
  const provider={inspection,ownsSource:options.owns??(()=>true),
    ownsCatalog:options.ownsCatalog??(()=>false),wireSessionId:options.wireSessionId??((context:ExtensionContext)=>context.sessionManager.getSessionId()),
    state:{config:settings,catalog:mapCatalog({data:[]},settings)}} as unknown as Registration;
  const accounting=options.receipts?{provider,fetchImpl,activity:new Activity(provider,new UsageInsights(settings)),receipts:createReceipts(pi)}:undefined;
  async function receiptReport(){
    assert.ok(accounting);
    const {receipts,activity}=accounting;
    await runOperation({...accounting,ctx:{...ctx,hasUI:false}},op=>receipts.command.run(op,''));
    const {rows}=JSON.parse(notices.at(-1)!.message) as OperationReport;
    return {rows,reported:activity.totals(activity.scope(key))?.reportedUsd};
  }
  const monitors=options.monitors?new MonitorManager(provider):undefined;
  if(monitors)t.after(()=>monitors.invalidate());
  const foreground=options.foreground===null?undefined:options.foreground??((ctx,work)=>runOperation({ctx,provider,fetchImpl,monitors},work));
  const resultCards:ResultCardEmitter=async(_ctx,details,current,isPrivate)=>{
    options.beforeCard?.();
    if(!current())return false;
    const card=projectResultCard(details,isPrivate);
    if(!card)return false;
    cards.push(card);
    return details.path===card.path;
  };
  const action=registerVideo({pi,add:pi.registerCommand},settings,fetchImpl,provider.wireSessionId,
    options.catalog,context=>provider.ownsSource(context)?context.modelRegistry.getProviderWebSearch('omniroute'):undefined,
    options.ownsCatalog,options.guard,foreground,
    options.background?(ctx,work)=>runOperation({ctx,provider,fetchImpl,resultCards},work,{background:true}):undefined,
    accounting && observeMedia(accounting),resultCards,()=>provider.state.config);
  const command=commands.get('media video')!;
  const run=(args:string,hasUI=true)=>command.handler(args,{...ctx,hasUI});
  async function transitionBlocked(event:typeof transitions[number]){
    const result=await handlers.get(event.type)?.(event,ctx);
    return result?.cancel===true;
  }
  async function assertTransitionsBlocked(blocked:boolean){
    for(const event of transitions)assert.equal(await transitionBlocked(event),blocked,event.type);
  }
  function assertUncertainSubmission(){
    assert.deepEqual(requests.map(r=>[r.method,r.url]),[['POST',`${root}/v1/fal/run`]]);
    assert.deepEqual(readdirSync(cwd),[]);
    const notice=notices.at(-1)!;
    assert.equal(notice.type,'warning');
    assert.ok(notice.message.includes(job));
    assert.match(notice.message,/unknown|uncertain|may (?:have|be)|possibly/i);
    assert.match(notice.message,/(?:do not|don't|avoid|before|never).*(?:resubmit|retry|submit|queue again)/i);
    assert.doesNotMatch(JSON.stringify(notices),/upstream-id|private-error|fixture-effective|private-prompt|https:|saved|omniroute media video poll/i);
    return notice.message;
  }
  function assertIndeterminateGeneration(){
    assert.deepEqual(requests.map(r=>[r.method,r.url]),[['POST',`${root}/v1/videos/generations`]]);
    assert.deepEqual(readdirSync(cwd),[]);
    const notice=notices.at(-1)!;
    assert.equal(notice.type,'error');
    assert.match(notice.message,/may have been charged.*do not resubmit.*operator/i);
    assert.doesNotMatch(JSON.stringify(notices),/private-error|upstream-id|fixture-effective|private-prompt|https:|saved|omniroute media video poll|new filename|before resubmit/i);
    assert.ok(!notice.message.includes(job));
  }
  return {ctx,run,complete:(prefix:string)=>command.getArgumentCompletions?.(prefix),requests,marks,notices,progress,cards,settings,provider,cwd,action,inspection,
    transitionBlocked,assertTransitionsBlocked,assertUncertainSubmission,assertIndeterminateGeneration,receiptReport,
    shutdown:()=>handlers.get('session_shutdown')?.({},ctx),files:()=>readdirSync(cwd),clip:(name='clip.mp4')=>readFileSync(join(cwd,name))};
}

const falEndpoint='bytedance/seedance-2.5/text-to-video';
const discoveryPath=`${root}/v1/fal/models`;
const invalidDiscovery='The gateway returned an invalid or oversized Fal discovery response.';
const privateDiscovery='Remove private identifiers or secrets from the Fal discovery arguments. No request sent.';
function discoveryReport(notices:readonly {message:string;type?:string}[]):OperationReport {
  assert.equal(notices.length,1);
  assert.equal(notices[0].type,'info');
  return JSON.parse(notices[0].message) as OperationReport;
}

test('Fal endpoint discovery sends one scoped metadata GET and projects only safe catalog fields',async t=>{
  const h=harness(t,()=>Response.json({
    models:[{endpoint_id:falEndpoint,metadata:{category:'image-to-video',kind:'inference',description:'private-metadata'},
      url:'https://private.invalid/model'}, {endpoint_id:'fal-ai/../bad-id'}],has_more:true,next_cursor:'Mw==',
  }),async(provider,id)=>provider==='omniroute' && id==='wire-session'?'wire-key':'transcript-key',
  {wireSessionId:ctx=>ctx.sessionManager.getSessionId()==='video-session'?'wire-session':undefined});
  h.ctx.ui.confirm=async()=>assert.fail('Fal metadata reads do not ask for paid approval');
  h.ctx.isIdle=()=>false;
  await h.run('endpoints --limit 2 --category image-to-video --cursor Mg== "wind & rain"',false);
  assert.deepEqual(h.requests,[{url:`${discoveryPath}?q=wind+%26+rain&category=image-to-video&limit=2&cursor=Mg%3D%3D`,
    method:'GET',body:undefined,auth:'Bearer wire-key'}]);
  const report=discoveryReport(h.notices);
  assert.equal(report.title,'Fal endpoints');
  assert.deepEqual(report.headers,['Endpoint ID','Category','Kind']);
  assert.deepEqual(report.rows,[{cells:[falEndpoint,'image-to-video','inference']}]);
  assert.deepEqual(report.notes,['Next page: use --cursor Mw== with the same filters and limit.']);
  assert.doesNotMatch(h.notices[0].message,/private-metadata|private\.invalid|bad-id|wind & rain|wire-key|transcript-key/);
  assert.deepEqual(h.files(),[]);
});

test('Fal endpoint listing defaults to 20 and will not expose unsafe cursors or duplicate IDs',async t=>{
  const h=harness(t,()=>Response.json({models:[{endpoint_id:falEndpoint},{endpoint_id:falEndpoint,metadata:{kind:'training'}},
    {endpoint_id:`fal-ai/${key}`},{endpoint_id:'fal-ai/sample',metadata:{category:'bad category',kind:'unknown'}}],
    has_more:true,next_cursor:key}));
  await h.run('endpoints');
  assert.deepEqual(h.requests.map(r=>r.url),[`${discoveryPath}?limit=20`]);
  const report=discoveryReport(h.notices);
  assert.deepEqual(report.rows,[{cells:[falEndpoint,'—','—']},{cells:['fal-ai/sample','—','—']}]);
  assert.deepEqual(report.notes,['More endpoints are available, but the gateway cursor cannot be displayed safely.']);
  assert.doesNotMatch(h.notices[0].message,/fixture-effective|bad category|training/);
});

test('Fal endpoint listing treats a quoted option-looking phrase as query after the option delimiter',async t=>{
  const h=harness(t,()=>Response.json({models:[],has_more:false}));
  await h.run("endpoints --limit 1 -- '--limit 51'");
  assert.deepEqual(h.requests.map(r=>r.url),[`${discoveryPath}?q=--limit+51&limit=1`]);
  const report=discoveryReport(h.notices);
  assert.deepEqual(report.rows,[]);
  assert.equal(report.empty,'No matching Fal endpoints.');
  assert.deepEqual(report.notes,[]);
});

test('invalid Fal discovery syntax and private arguments never trigger a request',async t=>{
  const h=harness(t,()=>assert.fail('Invalid Fal discovery request reached fetch'));
  h.ctx.ui.confirm=async()=>assert.fail('Invalid Fal discovery request reached confirmation');
  const listUsage='Usage: /omniroute media video endpoints [--category <c>] [--limit <n>] [--cursor <c>] [query...]';
  const detailUsage='Usage: /omniroute media video endpoint <endpoint_id>';
  for(const args of ['endpoints --limit 51','endpoints --limit 2 --limit 3','endpoints --category','endpoints --cursor ""',
    'endpoints --category=image-to-video','endpoints --expand models','endpoints rain --limit 2',
    'endpoints wind"rain"','endpoints "unclosed','endpoints ""','endpoints "   "','endpoints bad\u001btext',
    'endpoints --cursor abc=def',`endpoints ${'x'.repeat(257)}`,`endpoints '${'x'.repeat(2048)}'`,
    'endpoint fal-ai/../x','endpoint x',`endpoint ${falEndpoint} extra`]){
    h.notices.length=0;
    await h.run(args);
    assert.deepEqual(h.notices,[{type:'warning',message:args.startsWith('endpoints ')?listUsage:detailUsage}],args);
  }
  for(const args of [`endpoints ${key}`,`endpoints --category ${key}`,`endpoints --cursor ${key}`,
    `endpoint fal-ai/${key}`,'endpoints "Bearer private-token"']){
    h.notices.length=0;
    await h.run(args);
    assert.deepEqual(h.notices,[{type:'warning',message:privateDiscovery}]);
  }
  assert.deepEqual(h.requests,[]);
});

test('Fal endpoint detail renders bounded field types without exposing schema values',async t=>{
  const h=harness(t,()=>Response.json({endpoint_id:falEndpoint,openapi:{private_schema:'private-schema'},capabilities:{
    category:'text-to-video',kind:'inference',verification:'schema-validated',
    transports:{direct:false,queue:true,stream:true,realtime:false,'http-websocket':true},
    required:['private-required'],reasoning:'private-reasoning',
    inputs:{prompt:{type:'string',description:'private-description',default:'private-default'},reference:{$ref:'#/private-reference'},
      mixed:{type:['string','number','string','null']},[key]:{type:'object'},'invalid field':{type:'string'},
      ...Object.fromEntries(Array.from({length:20},(_,i)=>[`field${i}`,{type:'integer'}]))},
    transport_inputs:{stream:{inputs:{seed:{type:'integer'}}},realtime:{inputs:{hidden:{type:'array'}}}},
  }}));
  let confirms=0;
  h.ctx.isIdle=()=>true;
  h.ctx.ui.confirm=async()=>{confirms++;return false;};
  await h.run(`endpoint "${falEndpoint}"`);
  assert.equal(confirms,0);
  assert.deepEqual(h.requests,[{url:`${discoveryPath}?endpoint_id=bytedance%2Fseedance-2.5%2Ftext-to-video`,
    method:'GET',body:undefined,auth:`Bearer ${key}`}]);
  const report=discoveryReport(h.notices);
  assert.equal(report.title,'Fal endpoint');
  assert.deepEqual(report.headers,['Endpoint ID','Category','Kind','Transports','Verification']);
  assert.deepEqual(report.rows,[{cells:[falEndpoint,'text-to-video','inference','queue, stream, http-websocket','schema-validated'],details:[
    'Input fields (direct; first 20 shown):','prompt: string','reference: unknown','mixed: null | number | string',
    ...Array.from({length:17},(_,i)=>`field${i}: integer`),'Input fields (stream):','seed: integer',
  ]}]);
  assert.doesNotMatch(h.notices[0].message,/private-|fixture-effective|invalid field|hidden/);
  assert.deepEqual(h.files(),[]);
});

test('Fal discovery declines malformed, oversized or mismatched responses without exposing upstream text',async t=>{
  const cases:[string,()=>Response][]=[
    [`endpoint ${falEndpoint}`,()=>Response.json({endpoint_id:'fal-ai/other-endpoint',capabilities:{
      verification:'schema-validated',transports:{direct:true,queue:true,stream:false,realtime:false,'http-websocket':false},inputs:{}}})],
    ['endpoints',()=>Response.json({models:[{endpoint_id:'fal-ai/../bad-id'}],has_more:false})],
    ['endpoints',()=>Response.json({models:[],has_more:true,next_cursor:23})],
    ['endpoints --limit 1',()=>Response.json({models:[{endpoint_id:falEndpoint},{endpoint_id:'fal-ai/sample'}],has_more:false})],
    ['endpoints',()=>Response.json({models:[],has_more:false,error:{message:'private-error'}})],
    ['endpoints',()=>Response.json({models:[],has_more:false,allowed:false})],
    ['endpoints',()=>new Response('{"models":["private-error"', {headers:{'content-type':'application/json'}})],
    ['endpoints',()=>new Response(`{"models":[],"has_more":false,"payload":${'['.repeat(200)}"private-error"${']'.repeat(200)}}`,
      {headers:{'content-type':'application/json'}})],
    ['endpoints',()=>Response.json({models:[],has_more:false,payload:'private-error'.repeat(100_000)})],
  ];
  for(const [args,response] of cases){
    const h=harness(t,response);
    await h.run(args);
    assert.equal(h.requests.length,1,args);
    assert.deepEqual(h.notices,[{type:'warning',message:invalidDiscovery}],args);
    assert.deepEqual(h.files(),[]);
  }
});

test('Fal endpoint discovery maps failed gateway reads to fixed notices without replay',async t=>{
  for(const [args,status,message] of [
    ['endpoints',400,'Fal discovery rejected the query or endpoint definition.'],
    ['endpoints',422,'Fal discovery rejected the query or endpoint definition.'],
    ['endpoints',401,'Fal discovery is not authorized. Check the OmniRoute key and Fal connection.'],
    ['endpoints',403,'Fal discovery is not authorized. Check the OmniRoute key and Fal connection.'],
    ['endpoints',404,'Fal endpoint discovery is unavailable on this gateway.'],
    [`endpoint ${falEndpoint}`,404,'Fal endpoint not found, or Fal endpoint discovery is unavailable.'],
    ['endpoints',429,'Fal discovery is rate limited. Try again later.'],
    ['endpoints',408,'Fal discovery timed out.'],
    ['endpoints',504,'Fal discovery timed out.'],
    ['endpoints',503,'Fal discovery failed. Check the gateway and Fal connection.'],
  ] as const){
    const h=harness(t,()=>Response.json({error:{message:'private-error'}},{status}));
    await h.run(args);
    assert.equal(h.requests.length,1,`${status} ${args}`);
    assert.deepEqual(h.notices,[{type:'warning',message}],`${status} ${args}`);
  }
  for(const serve of [()=>{throw new Error('private-network-error');},()=>Response.redirect('https://private.invalid/redirect')]){
    const h=harness(t,serve);
    await h.run('endpoints');
    assert.equal(h.requests.length,1);
    assert.deepEqual(h.notices,[{type:'warning',message:'Fal discovery failed. Check the gateway and Fal connection.'}]);
  }
});

test('Fal discovery is foreground-only and discards a response after source retirement',async t=>{
  let ownsSource=true;
  const started=Promise.withResolvers<void>(),reply=Promise.withResolvers<Response>();
  const h=harness(t,()=>{started.resolve();return reply.promise;},undefined,{owns:()=>ownsSource});
  for(const args of ['--background endpoints',`--background endpoint ${falEndpoint}`]){
    await h.run(args);
    assert.deepEqual(h.requests,[]);
    assert.deepEqual(h.notices.splice(0),[{type:'warning',message:'Use --background with generate or queue in a host with native jobs.'}]);
  }
  const running=h.run('endpoints');
  await Promise.race([started.promise,running.then(()=>assert.fail('The discovery request did not start'))]);
  ownsSource=false;
  reply.resolve(Response.json({models:[{endpoint_id:falEndpoint}],has_more:false}));
  await running;
  assert.deepEqual(h.notices,[]);
  assert.deepEqual(h.files(),[]);
});

function paidCommand(t:TestContext,args:string) {
  return harness(t,()=>args===queue?Response.json({id:job,status:'IN_QUEUE'},{status:202}):Response.json({data:[item]}));
}

test('headless commands never submit a paid queue or generation request without a visible receipt',async t=>{
  for(const args of [queue,generate]){
    const h=paidCommand(t,args);
    await h.run(args,false);
    assert.deepEqual(h.requests,[]);
    assert.deepEqual(h.files(),[]);
  }
});

for(const mode of ['rpc','json','print'] as const){
  test(`UI approval in ${mode} mode cannot authorize paid requests without a visible receipt`,async t=>{
    for(const args of [queue,generate]){
      const h=paidCommand(t,args);
      // ACP can expose confirmation over RPC while routing notifications only to debug logs.
      h.ctx.mode=mode;
      h.ctx.ui.confirm=async()=>true;
      await h.run(args,true);
      assert.deepEqual(h.requests,[]);
      assert.deepEqual(h.files(),[]);
    }
  });
}

function assertDeliveryLimits(help:string) {
  assert.match(help,/64\s*MiB/i);
  assert.match(help,/JSON/i);
  assert.match(help,/(?:<|under|less than|below)\s*48\s*MiB/i);
  assert.match(help,/inline|base64/i);
  assert.match(help,/download/i);
  assert.match(help,/\b(?:10\s*(?:min|m\b)|600\s*s|600_?000\s*ms)/i);
  assert.match(help,/OMNIROUTE_TIMEOUT_MS|\b12\s*s|\b12_?000\s*ms/i);
}

test('video usage discloses JSON, inline, download and timeout limits before any submission',async t=>{
  const h=harness(t,()=>Response.json({data:[item]}));
  await h.run('');
  assert.deepEqual(h.requests,[]);
  assertDeliveryLimits(h.notices.map(n=>n.message).join(' '));
});

test('declining generation or queue after seeing delivery limits sends no request and produces no video or receipt',async t=>{
  for(const args of [generate,queue]){
    const h=harness(t,()=>assert.fail('Video approval was declined'),undefined,{cards:'on'});
    let confirmations=0;
    h.ctx.ui.confirm=async(title,message)=>{
      assert.deepEqual(h.requests,[]);
      assertDeliveryLimits(`${title} ${message}`);
      await h.assertTransitionsBlocked(false);
      confirmations++;
      return false;
    };
    await h.run(args,true);
    assert.equal(confirmations,1);
    await h.assertTransitionsBlocked(false);
    assert.deepEqual(h.requests,[]);
    assert.deepEqual(h.files(),[]);
    assert.deepEqual(h.notices,[]);
    assert.deepEqual(h.cards,[]);
  }
});

test('approving generation or queue after switching sessions cannot submit with the previous session key',async t=>{
  for(const args of [generate,queue]){
    const h=paidCommand(t,args);
    let switched=false;
    h.ctx.ui.confirm=async()=>{
      h.ctx.sessionManager.getSessionId=()=>'other-session';
      switched=true;
      return true;
    };
    await h.run(args,true);
    assert.ok(switched);
    assert.deepEqual(h.requests,[]);
    assert.deepEqual(h.files(),[]);
    assert.deepEqual(h.notices,[]);
  }
});

async function approvedGeneration(t:TestContext){
  const h=paidCommand(t,generate);
  const confirming=Promise.withResolvers<boolean>();
  const approval=Promise.withResolvers<boolean>();
  h.ctx.ui.confirm=()=>{
    confirming.resolve(true);
    return approval.promise;
  };
  const running=h.run(generate);
  assert.equal(await Promise.race([confirming.promise,running]),true);
  approval.resolve(true);
  // The handler awaits this promise first. Resume after it starts the final
  // preflight, before the filesystem can complete its asynchronous checks.
  await approval.promise;
  assert.deepEqual(h.requests,[]);
  return {h,running};
}

for(const event of transitions){
  for(const phase of ['initial key lookup','confirmation']){
    test(`[R30] ${event.type} admitted during ${phase} invalidates consent before the session ID changes`,async t=>{
      for(const args of [generate,queue]){
        const entered=Promise.withResolvers<boolean>();
        const resume=Promise.withResolvers<void>();
        const pause=async()=>{entered.resolve(true);await resume.promise;};
        const h=harness(t,()=>args===queue?Response.json({id:job,status:'IN_QUEUE'},{status:202}):Response.json({data:[item]}),
          async()=>{if(phase==='initial key lookup')await pause();return key;});
        h.ctx.ui.confirm=async()=>{if(phase==='confirmation')await pause();return true;};
        const running=h.run(args);
        try {
          assert.equal(await Promise.race([entered.promise,running]),true);
          assert.equal(await h.transitionBlocked(event),false);
        } finally {
          // OMP is still flushing the old session. Neither transcript nor wire ID has changed.
          resume.resolve();
          await running;
        }
        assert.deepEqual(h.requests,[]);
        assert.deepEqual(h.files(),[]);
        assert.doesNotMatch(JSON.stringify(h.notices),/fixture-effective|private-prompt|omniroute media video poll|saved/i);
      }
    });
  }

  test(`${event.type} during approved generation preflight cannot leave a stale paid request`,async t=>{
    const {h,running}=await approvedGeneration(t);
    // OMP checks cancellation once, then awaits abort/flush with the old ID still visible.
    const blocked=await h.transitionBlocked(event);
    await running;
    if(blocked){
      assert.deepEqual(h.requests.map(r=>r.method),['POST']);
      assert.deepEqual(h.clip(),video);
    } else {
      assert.deepEqual(h.requests,[]);
      assert.deepEqual(h.files(),[]);
    }
    await h.assertTransitionsBlocked(false);
  });
}

test('rotating the key during the final generation preflight invalidates approval',async t=>{
  const {h,running}=await approvedGeneration(t);
  h.ctx.modelRegistry.getApiKeyForProvider=async()=>'rotated-key';
  await running;
  assert.deepEqual(h.requests,[]);
  assert.deepEqual(h.files(),[]);
  assert.match(h.notices[0].message,/no request sent/i);
  await h.assertTransitionsBlocked(false);
});

for(const entry of ['file','dangling symlink','inaccessible destination','missing directory']){
  test(`generation refuses a changed output during the final credential lookup: ${entry}`,
    {skip:entry==='dangling symlink' && process.platform==='win32'},async t=>{
      const h=paidCommand(t,generate);
      const path=join(h.cwd,'clip.mp4');
      h.ctx.ui.confirm=async()=>{
        h.ctx.modelRegistry.getApiKeyForProvider=async()=>{
          if(entry==='file')writeFileSync(path,'keep',{flag:'wx'});
          else if(entry==='dangling symlink')symlinkSync('missing',path);
          else {
            rmdirSync(h.cwd);
            if(entry==='inaccessible destination')writeFileSync(h.cwd,'keep',{flag:'wx'});
          }
          return key;
        };
        return true;
      };
      await h.run(generate);
      assert.deepEqual(h.requests,[]);
      if(entry==='dangling symlink')assert.equal(readlinkSync(path),'missing');
      else if(entry!=='missing directory')assert.equal(readFileSync(entry==='file'?path:h.cwd,'utf8'),'keep');
      assert.match(h.notices[0].message,/already exists|could not check/i);
      assert.doesNotMatch(h.notices[0].message,/charged|resubmit|private-prompt|fixture-effective/i);
      await h.assertTransitionsBlocked(false);
    });
}

test('/move during approved generation preflight invalidates consent despite an unchanged command cwd and session ID',async t=>{
  const {h,running}=await approvedGeneration(t);
  const moved=join(h.cwd,'moved');
  mkdirSync(moved,{mode:0o700});
  h.ctx.sessionManager.getCwd=()=>moved;
  await running;
  assert.deepEqual(h.requests,[]);
  assert.deepEqual(h.files(),['moved']);
  assert.deepEqual(readdirSync(moved),[]);
  await h.assertTransitionsBlocked(false);
});

for(const outcome of ['generation','queued','uncertain'] as const){
  test(`paid ${outcome} POST blocks session switches and branches until delivery`,async t=>{
    const dispatched=Promise.withResolvers<void>();
    const response=Promise.withResolvers<Response>();
    const h=harness(t,()=>{
      dispatched.resolve();
      return response.promise;
    });
    // Probing the guard emits real transition events; do so before starting this consent.
    await h.assertTransitionsBlocked(false);
    const running=h.run(outcome==='generation'?generate:queue);
    try {
      await Promise.race([dispatched.promise,running]);
      assert.deepEqual(h.requests.map(r=>r.method),['POST']);
      await h.assertTransitionsBlocked(true);
    } finally {
      response.resolve(outcome==='generation'?Response.json({data:[item]}):
        outcome==='queued'?Response.json({id:job,status:'IN_QUEUE'},{status:202}):
          Response.json({error:{message:`upstream-id ${key} ${prompt}`}},{status:502,headers:{'X-Request-ID':job}}));
      await running;
    }
    const notice=h.notices.at(-1)!;
    if(outcome==='generation'){
      assert.deepEqual(h.clip(),video);
      assert.match(notice.message,/clip\.mp4/);
    } else if(outcome==='queued')assert.ok(notice.message.includes(`/omniroute media video poll ${job} `));
    else h.assertUncertainSubmission();
    await h.assertTransitionsBlocked(false);
    assert.equal(h.requests.length,1);
    assert.doesNotMatch(JSON.stringify(h.notices),/upstream-id|fixture-effective|private-prompt/);
  });
}

test('video commands use the credential pinned to the resolved wire session, not the transcript',async t=>{
  for(const args of [generate,queue,poll]){
    const h=harness(t,()=>args===generate?Response.json({data:[item]}):Response.json({id:job,status:'IN_QUEUE'}),
      async(provider,id)=>provider==='omniroute' && id==='wire-session'?'wire-key':'transcript-key',
      {wireSessionId:ctx=>ctx.sessionManager.getSessionId()==='video-session'?'wire-session':undefined});
    await h.run(args);
    assert.deepEqual(h.requests.map(r=>r.auth),['Bearer wire-key']);
    assert.doesNotMatch(JSON.stringify(h.notices),/wire-key|transcript-key/);
  }
});

test('approval cannot charge a stale wire identity after a reset in the same transcript',async t=>{
  for(const args of [generate,queue]){
    let wireId='initial-wire';
    const h=harness(t,()=>Response.json({}),async()=>key,{wireSessionId:()=>wireId});
    h.ctx.ui.confirm=async()=>{
      wireId='replacement-wire';
      return true;
    };
    await h.run(args);
    assert.equal(wireId,'replacement-wire');
    assert.deepEqual(h.requests,[]);
    assert.deepEqual(h.files(),[]);
  }
});

test('oversized inline JSON envelopes are refused before publishing generation or Fal output',async t=>{
  for(const args of [generate,poll]){
    const result=args===generate?{data:[item]}:{id:job,status:'COMPLETED',output:{video:item}};
    const h=harness(t,()=>Response.json(result,{headers:{'Content-Length':String(64*1024*1024+1)}}));
    await h.run(args);
    assert.equal(h.requests.length,1);
    assert.deepEqual(h.files(),[]);
    assert.equal(h.notices[0].type,'error');
    assert.match(h.notices[0].message,/size|too large|limit/i);
  }
});

test('video generation preserves the gateway model and prompt and writes only the requested MP4 with the session credential',async t=>{
  const dispatched=Promise.withResolvers<void>(),reply=Promise.withResolvers<Response>();
  const h=harness(t,()=>{h.progress.push(['POST']);dispatched.resolve();return reply.promise;});
  h.ctx.ui.confirm=async()=>{h.progress.push(['confirm']);return true;};
  const notify=h.ctx.ui.notify;
  h.ctx.ui.notify=(message,type)=>{h.progress.push(['notify']);notify(message,type);};
  const work=h.run(generate);
  const pending=[['confirm'],['working','OmniRoute: Video generation …'],
    ['status','omniroute-foreground','OmniRoute: Video generation …'],['POST']];
  try{
    await Promise.race([dispatched.promise,work.then(()=>assert.fail('Video generation ended before dispatch'))]);
    assert.deepEqual(h.progress,pending);
    assert.deepEqual(h.files(),[]);
  }finally{
    reply.resolve(Response.json({created:123,data:[{...item,file_name:'other.mp4'}]}));
    await work;
  }
  assert.deepEqual(h.progress,[...pending,['working'],['status','omniroute-foreground',undefined],['notify']]);
  assert.deepEqual(h.requests,[{url:`${root}/v1/videos/generations`,method:'POST',auth:`Bearer ${key}`,
    body:{model:'provider/family/model-v1.1',prompt,response_format:'b64_json'}}]);
  assert.deepEqual(h.files(),['clip.mp4']);
  assert.deepEqual(h.clip(),video);
  assert.deepEqual(h.cards,[]);
  assert.match(h.notices[0].message,/clip\.mp4/);
  assert.doesNotMatch(JSON.stringify(h.notices),/private-prompt|fixture-effective|other\.mp4/);
});

test('command video cards replace only clean saves and omit filenames containing a response identifier',async t=>{
  const h=harness(t,()=>Response.json({data:[{...item,request_id:'short-id',private:prompt}]}),undefined,{
    cards:'on',beforeCard:()=>{
      assert.deepEqual(h.clip(h.cards.length?'clip-short-id.mp4':'clip.mp4'),video);
      h.progress.push(['card']);
    },
  });
  await h.run(generate);
  await h.run(generate.replace('clip.mp4','clip-short-id.mp4'));
  assert.deepEqual(h.clip(),video);
  assert.deepEqual(h.clip('clip-short-id.mp4'),video);
  assert.deepEqual(h.cards.map(({elapsedMs,...details})=>{
    assert.ok(typeof elapsedMs==='number' && Number.isSafeInteger(elapsedMs) && elapsedMs>=0);
    return details;
  }),[
    {kind:'video',status:'completed',modelId:'provider/family/model-v1.1',path:'./clip.mp4',bytes:video.byteLength},
    {kind:'video',status:'completed',modelId:'provider/family/model-v1.1'},
  ]);
  const delivery=[['working','OmniRoute: Video generation …'],['status','omniroute-foreground','OmniRoute: Video generation …'],
    ['working'],['status','omniroute-foreground',undefined],['card']];
  assert.deepEqual(h.progress,[...delivery,...delivery]);
  assert.deepEqual(h.notices,[{message:`Saved clip-short-id.mp4 (${video.byteLength} bytes).`,type:'info'}]);
});

test('declining video generation does not open a working label or dispatch',async t=>{
  const h=harness(t,()=>assert.fail('Declined video generation reached fetch'));
  h.ctx.ui.confirm=async()=>{h.progress.push(['confirm']);return false;};
  await h.run(generate);
  assert.deepEqual(h.progress,[['confirm']]);
  assert.deepEqual(h.requests,[]);
});

test('video keeps its save notice without a terminal card for a pending or unknown generation status',async t=>{
  for(const status of ['PENDING','UNKNOWN'] as const){
    const h=harness(t,()=>Response.json({data:[{...item,status}]}),undefined,{cards:'on'});
    await h.run(generate);
    assert.deepEqual(h.clip(),video);
    assert.deepEqual(h.cards,[]);
    assert.match(h.notices[0].message,/Saved clip\.mp4/);
  }
});

test('video cards respect initial settings, current key and the original branch at send time',async t=>{
  for(const stop of ['off','no-log','rotation','branch'] as const)await t.test(stop,async t=>{
    let effectiveKey=key;
    const h=harness(t,()=>{
      if(stop==='rotation')effectiveKey='different-key';
      return Response.json({data:[item]});
    },async()=>effectiveKey,{cards:stop==='off'?'off':'on',noLog:stop==='no-log',beforeCard:()=>{
      if(stop==='branch')Object.assign(h.ctx.sessionManager,{branchNavigationRevision:2});
    }});
    Object.assign(h.ctx.sessionManager,{branchNavigationRevision:1});
    await h.run(generate);
    assert.deepEqual(h.clip(),video);
    assert.deepEqual(h.cards,[]);
  });
});

test('a gateway media URL returned instead of requested base64 is downloaded without exposing the URL',async t=>{
  const replies=[Response.json({created:123,data:[{url:media,format:'mp4',request_id:'already-complete'}]}),
    new Response(video,{headers:{'Content-Type':'video/mp4'}})];
  const h=harness(t,()=>replies.shift()!);
  await h.run(generate);
  assert.deepEqual(h.requests.map(r=>[r.method,r.url]),[['POST',`${root}/v1/videos/generations`],['GET',media]]);
  assert.deepEqual(h.clip(),video);
  assert.doesNotMatch(JSON.stringify(h.notices),/https:|already-complete|private-prompt|fixture-effective/);
});

test('[R31] generation warns before approval that external URLs may leave a paid job undeliverable',async t=>{
  const h=paidCommand(t,generate);
  let disclosure='';
  h.ctx.ui.confirm=async(title,message)=>{
    disclosure=`${title} ${message}`;
    return false;
  };
  await h.run(generate);
  assert.match(disclosure,/external|third.party|provider.url|off.gateway/i);
  assert.match(disclosure,/cannot|can't|won't|will not|unsupported|refus|no (?:file|download)|not (?:saved|downloaded|fetched)/i);
  assert.deepEqual(h.requests,[]);
});

test('approval explains the longer synchronous wait and URL delivery only on the matching video routes',async t=>{
  const h=harness(t,()=>assert.fail('declined'));
  let approval='';
  h.ctx.ui.confirm=async(_title,message)=>{approval=message;return false;};
  for(const model of ['cheaperinference/wan-v2.7-t2v','cinf/wan-v2.7-t2v']){
    await h.run(`generate ${model} clip.mp4 ${prompt}`);
    assertDeliveryLimits(approval);
    assert.match(approval,/at least 800 s/i);
    assert.match(approval,/Duration: 5 s/i);
    assert.match(approval,/still (?:run|finish)|continue/i);
    assert.match(approval,/prefer.*URL/i);
    assert.doesNotMatch(approval,/private-prompt|fixture-effective/);
    approval='';
  }
  await h.run(`generate minimax-cn/MiniMax-Hailuo-02 clip.mp4 ${prompt}`);
  assert.match(approval,/returns? an? (?:MP4 )?(?:download )?URL/i);
  assert.match(approval,/external.*(?:cannot|not).*download/i);
  assert.doesNotMatch(approval,/800 s/i);
  for(const model of ['wan-v2.7-t2v','other/cinf/wan-v2.7-t2v','cinf-custom/wan-v2.7-t2v','minimax-cn2/T2V-01']){
    approval='';
    await h.run(`generate ${model} clip.mp4 ${prompt}`);
    assertDeliveryLimits(approval);
    assert.doesNotMatch(approval,/800 s|prefer.*URL|returns? an? (?:MP4 )?(?:download )?URL/i);
  }
  assert.deepEqual(h.requests,[]);
});

const geminiOmni='gemini/gemini-omni-1.2-flash';

test('Gemini Omni forwards supported options and refuses unsupported values before confirmation',async t=>{
  const catalog=mapCatalog({data:[{id:geminiOmni,type:'video',supported_sizes:['1280x720']}]},config);
  const h=harness(t,()=>Response.json({data:[item]}),undefined,{catalog:()=>catalog});
  let approval='';
  h.ctx.ui.confirm=async(_title,message)=>{approval=message;return true;};
  await h.run(`generate ${geminiOmni} clip.mp4 --duration 8 --resolution 1080p --aspect-ratio 9:16 -- ${prompt}`);
  assert.match(approval,/Duration: 8 s.*9:16.*1080p/);
  assert.deepEqual(h.clip(),video);
  await h.run(`generate ${geminiOmni} large.mp4 --resolution 4k -- ${prompt}`);
  await h.run(`generate ${geminiOmni} short.mp4 --duration 3 --resolution 360p --aspect-ratio 16:9 -- ${prompt}`);
  await h.run(`generate ${geminiOmni} long.mp4 --duration 15 --resolution 720p -- ${prompt}`);
  const base={model:geminiOmni,prompt,response_format:'b64_json'};
  assert.deepEqual(h.requests.map(r=>r.body),[
    {...base,duration:8,resolution:'1080p',aspect_ratio:'9:16'}, {...base,resolution:'4k'},
    {...base,duration:3,resolution:'360p',aspect_ratio:'16:9'}, {...base,duration:15,resolution:'720p'},
  ]);
  h.ctx.ui.confirm=async()=>assert.fail('invalid options reached confirmation');
  for(const flags of ['--aspect-ratio 1:1','--duration 2','--duration 20','--size 1280x720','--resolution 480p']){
    await h.run(`generate ${geminiOmni} bad.mp4 ${flags} -- ${prompt}`);
    assert.match(h.notices.at(-1)!.message,/Unsupported video option.*No request sent/,flags);
  }
  assert.equal(h.requests.length,4);
});

test('Gemini Omni approval describes the background job, default duration and delivery risk',async t=>{
  const h=harness(t,()=>assert.fail('declined'));
  let approval='';
  h.ctx.ui.confirm=async(_title,message)=>{approval=message;return false;};
  await h.run(`generate ${geminiOmni} clip.mp4 ${prompt}`);
  assert.match(approval,/background Gemini Omni job.*360 s.*600 s.*inline MP4/i);
  assert.match(approval,/billing can continue after a timeout or disconnect/i);
  assert.match(approval,/Duration: 5 s/);
  assert.doesNotMatch(approval,/private-prompt|fixture-effective/);
  await h.run(`generate other/gemini-omni-1.2-flash clip.mp4 ${prompt}`);
  assert.match(approval,/Duration: provider default/);
  assert.doesNotMatch(approval,/Gemini Omni job/i);
  assert.deepEqual(h.requests,[]);
});

test('Gemini Omni warns once about continued generation after a lost wait, not a bad request',async t=>{
  for(const status of [504,400,499]){
    const h=harness(t,()=>new Response(privateDetail,{status}));
    await h.run(`generate ${geminiOmni} clip.mp4 ${prompt}`);
    h.assertIndeterminateGeneration();
    const message=h.notices[0].message;
    assert.ok(message.includes(`HTTP ${status}`));
    assert.equal(message.match(/still be running/gi)?.length??0,status===400?0:1);
    if(status===504)assert.match(message,/provider may still be running after the local wait ends/i);
    else assert.doesNotMatch(message,/after the local wait ends/i);
  }
});

test('a synchronous route does not imply support for video options without catalog evidence',async t=>{
  const model='cinf/wan-v2.7-t2v';
  let catalog=mapCatalog({data:[{id:model,type:'video'}]},config);
  const h=harness(t,()=>Response.json({data:[item]}),undefined,{catalog:()=>catalog});
  let approval='';
  h.ctx.ui.confirm=async(_title,message)=>{approval=message;return true;};
  const args=`generate ${model} clip.mp4 --duration 8 -- ${prompt}`;
  await h.run(args);
  assert.equal(approval,'');
  assert.deepEqual(h.requests,[]);
  catalog=mapCatalog({data:[{id:model,type:'video',media_capabilities:{supported_durations:[8]}}]},config);
  await h.run(args);
  assert.match(approval,/Duration: 8 s/i);
  assert.deepEqual(h.requests.map(r=>r.body),[{model,prompt,response_format:'b64_json',duration:8}]);
});

test('video generation retains only a numeric cost hint on a delivered clip, never a second charge',async t=>{
  for(const [amount,usage,reported,hint] of [
    ['0.25',undefined,undefined,/cost hint.*\$0\.25.*not a confirmed charge/i],
    ['0',undefined,undefined,/cost hint.*zero can mean unpriced/i],
    ['0.25 USD',undefined,undefined,undefined],
    ['0.25',{cost:0},0,undefined],
    ['0.25',{cost:.4,cost_in_usd_ticks:1250000000},.125,undefined],
  ] as const){
    const h=harness(t,()=>Response.json({data:[item],usage},{headers:{'X-OmniRoute-Response-Cost':amount,'X-Private':'private-header'}}),
      undefined,{receipts:true});
    await h.run(`generate cheaperinference/wan-v2.7-t2v clip.mp4 ${prompt}`);
    assert.deepEqual(h.clip(),video);
    const report=await h.receiptReport();
    assert.equal(report.reported,reported);
    assert.deepEqual(report.rows.map(row=>row.cells),[['Video','Completed',reported===undefined?'Unknown':`Reported $${reported}`]]);
    const details=report.rows[0].details!.join(' ');
    assert.match(details,/Local artifact: video\/mp4/);
    if(hint)assert.match(details,hint);else assert.doesNotMatch(details,/cost hint/i);
    assert.doesNotMatch(JSON.stringify(report),/private-header|private-prompt|fixture-effective/);
  }
});

test('a video cost header with unknown pricing does not imply a free clip',async t=>{
  const h=harness(t,()=>Response.json({data:[item]},{headers:{'X-OmniRoute-Response-Cost':'0','X-OmniRoute-Cost-Status':'unknown'}}),
    undefined,{receipts:true});
  await h.run(generate);
  const {rows,reported}=await h.receiptReport();
  assert.equal(reported,undefined);
  assert.deepEqual(rows[0].cells,['Video','Completed','Unknown']);
  assert.doesNotMatch(JSON.stringify(rows),/cost hint|\$0/);
});

test('a provider URL leaves a reply receipt without an artifact, download, poll or resubmission',async t=>{
  const url='https://cdn.invalid/private-result.mp4?token=signed-secret';
  for(const [model,cost] of [['cinf/wan-v2.7-t2v',undefined],['minimax-cn/T2V-01',.25]] as const){
    const h=harness(t,()=>Response.json({data:[{url,format:'mp4'}],usage:{cost}},{headers:{'X-OmniRoute-Response-Cost':'0.75'}}),
      undefined,{receipts:true,cards:'on'});
    await h.run(`generate ${model} clip.mp4 ${prompt}`);
    h.assertIndeterminateGeneration();
    assert.deepEqual(h.cards,[]);
    const report=await h.receiptReport();
    assert.equal(report.reported,cost);
    assert.deepEqual(report.rows.map(row=>row.cells),[['Video','Reply received',cost===undefined?'Unknown':'Reported $0.25']]);
    if(cost===undefined)assert.match(report.rows[0].details!.join(' '),/cost hint.*\$0\.75.*not a confirmed charge/i);
    assert.doesNotMatch(JSON.stringify(h.notices),/Local artifact|signed-secret|private-result|private-prompt|fixture-effective/);
    assert.equal(h.requests.length,1);
  }
});

test('a same-origin video download cannot replace the generation cost and a Fal poll does not bill it again',async t=>{
  const headers={'X-OmniRoute-Response-Cost':'0.75'};
  const replies=[Response.json({data:[{url:media,format:'mp4'}]},{headers:{'X-OmniRoute-Response-Cost':'0.12'}}),
    new Response(video,{headers:{...headers,'Content-Type':'video/mp4'}}),
    Response.json({id:job,status:'COMPLETED',usage:{cost:.75},output:{video:item}},{headers})];
  const h=harness(t,()=>replies.shift()!,undefined,{receipts:true});
  await h.run(`generate minimax-cn/T2V-01 clip.mp4 ${prompt}`);
  await h.run(`poll ${job} later.mp4`);
  assert.deepEqual(h.requests.map(r=>r.method),['POST','GET','GET']);
  assert.deepEqual(h.clip(),video);
  assert.deepEqual(h.clip('later.mp4'),video);
  const {rows,reported}=await h.receiptReport();
  assert.equal(reported,undefined);
  assert.deepEqual(rows.map(row=>row.cells[2]),['Unknown','Unknown']);
  assert.match(rows[1].details!.join(' '),/cost hint.*\$0\.12/i);
  assert.doesNotMatch(JSON.stringify(rows),/0\.75/);
});

test('no-log suppresses video delivery receipts but preserves reported usage on save failure',async t=>{
  const h=harness(t,()=>Response.json({data:[{url:'https://cdn.invalid/private.mp4'}],usage:{cost:.5}},
    {headers:{'X-OmniRoute-Response-Cost':'0.1'}}),undefined,{receipts:true,noLog:true});
  await h.run(generate);
  h.assertIndeterminateGeneration();
  assert.deepEqual(await h.receiptReport(),{rows:[],reported:.5});
});

for(const [provider,requestId] of [['xai',undefined],['uc','render_42-A']] as const){
  test(`[R31] ${provider} external URL success gives recovery advice without a download, poll or second charge`,async t=>{
    const url=`https://127.0.0.1:3840/private-result.mp4?signature=signed-secret&token=${key}`;
    const result=requestId?{url,format:'mp4',request_id:requestId}:{url,format:'mp4'};
    const h=harness(t,()=>Response.json({created:123,data:[result]}));
    await h.run(`generate ${provider}/video-model clip.mp4 ${prompt}`);
    assert.deepEqual(h.requests.map(r=>[r.method,r.url]),[['POST',`${root}/v1/videos/generations`]]);
    assert.deepEqual(h.files(),[]);
    const message=h.notices.map(n=>n.message).join(' ');
    assert.notEqual(h.notices.at(-1)?.type,'info');
    assert.match(message,/external|provider.url|unsupported.*url|off.gateway/i);
    assert.match(message,/(?:do not|don't|avoid|never).*(?:resubmit|retry|generate again|repeat)/i);
    assert.match(message,/provider|operator|gateway/i);
    if(requestId)assert.ok(message.includes(requestId));
    assert.doesNotMatch(message,/new filename|different filename|omniroute media video poll|https:|private-result|signed-secret|fixture-effective|private-prompt/i);
  });
}

test('[R31] external video recovery suppresses secret, prompt-derived and malformed references',async t=>{
  for(const request_id of [key,'private-prompt','sk-secret-id','../unsafe-id']){
    const h=harness(t,()=>Response.json({created:123,data:[{url:'https://127.0.0.1:3840/private-result.mp4',format:'mp4',request_id}]}));
    await h.run(generate);
    assert.deepEqual(h.requests.map(r=>r.method),['POST']);
    const output=JSON.stringify(h.notices);
    assert.match(output,/(?:do not|don't|avoid|never).*(?:resubmit|retry|generate again|repeat)/i);
    assert.doesNotMatch(output,/fixture-effective|private-prompt|sk-secret|unsafe-id|https:|private-result|omniroute media video poll/i);
  }
});

test('a gateway-aborted video poll does not imply that the paid provider job stopped',async t=>{
  const h=harness(t,()=>Response.json({error:{message:'private-error',code:'client_disconnected'}},{status:499}),
    undefined,{cards:'on'});
  await h.run(generate);
  h.assertIndeterminateGeneration();
  assert.match(h.notices[0].message,/wait for video generation was interrupted.*HTTP 499.*provider job may still be running/i);
  assert.deepEqual(h.cards,[]);
});

test('callback-only generation returns a request reference but never starts a made-up poll or claims a file',async t=>{
  const h=harness(t,()=>Response.json({created:123,data:[{status:'pending',request_id:'callback-42',format:'mp4'}]}),undefined,{cards:'on'});
  await h.run(generate);
  assert.equal(h.requests.length,1);
  assert.deepEqual(h.files(),[]);
  assert.deepEqual(h.cards,[]);
  assert.match(h.notices[0].message,/callback-42/);
  assert.match(h.notices[0].message,/callback.only/i);
  assert.doesNotMatch(h.notices[0].message,/omniroute media video poll|saved|private-prompt/i);
});

test('native Fal receipts give the local job ID to poll, not the upstream request ID or any remote URL',async t=>{
  for(const receipt of [
    {id:job,status:'IN_QUEUE',request_id:'upstream-id',kind:'video',status_url:`/v1/fal/jobs/${job}`,
      response_url:`/v1/fal/jobs/${job}?result=true`,cancel_url:null},
    {id:job,status:'QUEUED',request_id:'upstream-id'},
  ]){
    const h=harness(t,()=>Response.json(receipt,{status:202}),undefined,{cards:'on'});
    await h.run(queue);
    assert.deepEqual(h.cards,[]);
    assert.deepEqual(h.requests,[{url:`${root}/v1/fal/run`,method:'POST',auth:`Bearer ${key}`,
      body:{endpoint_id:'bytedance/seedance-2.5/text-to-video',transport:'queue',input:{prompt}}}]);
    assert.ok(h.notices[0].message.includes(`/omniroute media video poll ${job} `));
    assert.match(h.notices[0].message,/\.webm/i);
    assert.doesNotMatch(h.notices[0].message,/upstream-id|private-prompt|\/v1\/fal/);
    assert.deepEqual(h.files(),[]);
  }
});

test('SUBMITTED without tracking retains the local reference but does not recommend polling again',async t=>{
  for(const args of [queue,poll]){
    const h=harness(t,()=>Response.json({id:job,status:'SUBMITTED',request_id:'upstream-id'},{status:202}));
    await h.run(args);
    assert.equal(h.requests.length,1);
    assert.deepEqual(h.files(),[]);
    const notice=h.notices[0];
    assert.notEqual(notice.type,'info');
    assert.ok(notice.message.includes(job));
    assert.match(notice.message,/tracking|not pollable|cannot (?:poll|track)/i);
    assert.doesNotMatch(notice.message,/omniroute media video poll|poll.*again|upstream-id|private-prompt|saved/i);
  }
});

const privateDetail=`private-error upstream-id ${key} ${prompt} ${media}`;
const accepted={status:202,headers:{'X-Request-ID':job}};

const cancel=`cancel ${job}`;
const falJobPath=`${root}/v1/fal/jobs/${job}`;
const noRefund='Cancellation is not a refund.';
const cancelUsage=`Usage: /omniroute media video cancel <job>. Use the gateway Fal queue job ID. ${noRefund}`;
const cancelGate=`Cancel Fal jobs from the idle main OMP terminal outside plan mode. No request sent. ${noRefund}`;
const cancelUnknown='Fal cancellation was not confirmed. Check job status before trying again.';

function deleteRequest(auth=key){
  return {url:falJobPath,method:'DELETE',auth:`Bearer ${auth}`,body:undefined};
}

test('Fal cancellation uses the gateway-local queue ID and only sends one approved DELETE with the effective bearer',async t=>{
  const upstream='upstream-id',cancelUrl='https://private.invalid/fal/cancel';
  const h=harness(t,init=>init?.method==='POST'?
    Response.json({id:job,status:'IN_QUEUE',request_id:upstream,cancel_url:cancelUrl},{status:202}):
    Response.json({id:job,status:'CANCELLED'}),
  async(provider,id)=>provider==='omniroute' && id==='wire-session'?'wire-key':'transcript-key',
  {wireSessionId:()=> 'wire-session'});
  await h.run(queue);
  assert.ok(h.notices[0]?.message.includes(job));
  assert.doesNotMatch(h.notices[0].message,/upstream-id|private\.invalid/);
  const requests=h.requests.splice(0);
  assert.equal(requests.length,1);
  assert.equal(requests[0].method,'POST');
  h.notices.length=0;
  let approvals=0;
  h.ctx.ui.confirm=async(title,description,options)=>{
    assert.deepEqual(h.requests,[]);
    assert.equal(title,'Cancel a Fal video job?');
    assert.equal(description,`Ask OmniRoute to cancel Fal job ${job}. Work may already have run or incurred charges. ${noRefund}`);
    assert.equal(options?.initialIndex,1);
    assert.equal(options?.timeout,60_000);
    approvals++;
    return true;
  };
  for(const id of [upstream,cancelUrl,`vr:${job}`,'m1',job.toUpperCase(),job.replace('-434a-','-134a-'),
    `${job} extra`,`${job}\u0000`,`"${job}"extra`,'']){
    await h.run(`cancel ${id}`);
    assert.deepEqual(h.requests,[],id);
    assert.deepEqual(h.notices.splice(0),[{message:cancelUsage,type:'warning'}],id);
  }
  assert.equal(approvals,0);
  await h.run(`cancel "${job}"`);
  assert.deepEqual(h.requests,[deleteRequest('wire-key')]);
  assert.deepEqual(h.notices,[{message:`Fal job cancelled. ${noRefund}`,type:'info'}]);
  assert.equal(approvals,1);
  assert.deepEqual(h.files(),[]);
});

test('Fal cancellation refuses private IDs, background invocation and a missing foreground runner',async t=>{
  const privateId=harness(t,()=>assert.fail('Unexpected DELETE'),async()=>job);
  const noRunner=harness(t,()=>assert.fail('Unexpected DELETE'),undefined,{foreground:null});
  for(const [h,args,message] of [
    [privateId,cancel,cancelUsage],
    [privateId,`--background ${cancel}`,`Use --background with generate or queue in a host with native jobs. ${noRefund}`],
    [noRunner,cancel,`Fal commands require an active OmniRoute session. No request sent. ${noRefund}`],
  ] as const){
    h.ctx.ui.confirm=async()=>assert.fail('Unexpected approval prompt');
    await h.run(args);
    assert.deepEqual(h.requests,[]);
    assert.deepEqual(h.notices.splice(0),[{message,type:'warning'}]);
  }
});

test('Fal cancellation requires an idle main TUI with confirmation and no active plan',async t=>{
  for(const mode of ['headless','rpc','busy','subagent','no confirm','plan'] as const){
    const h=harness(t,()=>assert.fail('Unexpected DELETE'));
    h.ctx.ui.confirm=async()=>assert.fail('Unexpected approval prompt');
    if(mode==='rpc')Object.assign(h.ctx,{mode:'rpc'});
    if(mode==='busy')Object.assign(h.ctx,{isIdle:()=>false});
    if(mode==='subagent')Object.assign(h.ctx,{agent:{kind:'sub',id:'child'}});
    if(mode==='no confirm')Object.assign(h.ctx.ui,{confirm:undefined});
    if(mode==='plan')Object.assign(h.ctx,{sessionModes:{getState:()=>({plan:{status:'active'}})}});
    await h.run(cancel,mode!=='headless');
    assert.deepEqual(h.requests,[],mode);
    assert.deepEqual(h.notices,[{message:cancelGate,type:'warning'}],mode);
  }
});

test('Fal cancellation does not dispatch after a decline or approval invalidation',async t=>{
  for(const change of ['decline','plan during confirmation','plan at dispatch','key','wire'] as const){
    let activeKey=key,wire='wire-session',planned=false,rechecks=0,approvals=0;
    const h=harness(t,()=>assert.fail('Unexpected DELETE'),async()=>{
      if(approvals && change==='plan at dispatch' && ++rechecks===2)planned=true;
      return activeKey;
    },{wireSessionId:()=>wire});
    Object.assign(h.ctx,{sessionModes:{getState:()=>({plan:{status:planned?'active':'inactive'}})}});
    h.ctx.ui.confirm=async()=>{
      approvals++;
      if(change==='decline')return false;
      if(change==='plan during confirmation')planned=true;
      if(change==='key')activeKey='replacement-key';
      if(change==='wire')wire='replacement-wire';
      return true;
    };
    await h.run(cancel);
    assert.equal(approvals,1,change);
    assert.deepEqual(h.requests,[],change);
    if(change==='decline')assert.deepEqual(h.notices,[{message:`Fal cancellation not sent. ${noRefund}`,type:'warning'}]);
    else if(change.startsWith('plan'))assert.deepEqual(h.notices,[{message:cancelGate,type:'warning'}],change);
    else if(change==='key')assert.deepEqual(h.notices,[{message:'Session or credential changed. Results withheld. Not submitted. No billable request sent.',type:'warning'}]);
    else assert.deepEqual(h.notices,[]);
  }
});

test('Fal cancellation reports only exact gateway acknowledgements and never replays an uncertain DELETE',async t=>{
  for(const [detail,reply,message] of [
    ['requested',()=>Response.json({id:job,status:'CANCELLATION_REQUESTED',request_id:privateDetail},{status:202}),'Fal cancellation requested, but not confirmed.'],
    ['socket closed',()=>Response.json({id:job,status:'CLOSED',cancel_url:privateDetail}),'The Fal connection closed; queue cancellation was not confirmed.'],
    ['non-pollable 202',()=>Response.json({id:job,status:'SUBMITTED',request_id:privateDetail},{status:202}),cancelUnknown],
    ['lowercase status',()=>Response.json({id:job,status:'cancelled'}),cancelUnknown],
    ['socket submission unknown',()=>Response.json({id:job,status:'SUBMISSION_UNKNOWN'}),cancelUnknown],
    ['different ID',()=>Response.json({id:'b7812d73-1d3b-4f11-9a87-48c354ce3eb2',status:'CANCELLED'}),cancelUnknown],
    ['missing ID',()=>Response.json({status:'CANCELLED'}),cancelUnknown],
    ['wrapped error',()=>Response.json({id:job,status:'CANCELLED',error:privateDetail}),cancelUnknown],
    ['wrapped denial',()=>Response.json({id:job,status:'CANCELLED',allowed:false}),cancelUnknown],
    ['not supported',()=>Response.json({error:{message:privateDetail}},{status:409}),'Remote cancellation is not available for this Fal job.'],
    ['not found',()=>Response.json({error:{message:privateDetail}},{status:404}),'Fal job not found or Fal cancellation is unavailable on this gateway.'],
    ['unauthorized',()=>new Response(privateDetail,{status:401}),'Fal cancellation is not authorized. Check the OmniRoute key and Fal connection.'],
    ['forbidden',()=>new Response(privateDetail,{status:403}),'Fal cancellation is not authorized. Check the OmniRoute key and Fal connection.'],
    ['limited',()=>new Response(privateDetail,{status:429}),'Fal cancellation was rate limited. Check job status before trying again.'],
    ['gateway timeout',()=>new Response(privateDetail,{status:504}),cancelUnknown],
    ['other HTTP error',()=>new Response(privateDetail,{status:502}),cancelUnknown],
    ['connection lost',()=>{throw new Error(privateDetail);},cancelUnknown],
    ['redirect',()=>Response.redirect('https://private.invalid/redirect'),cancelUnknown],
    ['invalid JSON',()=>new Response(`{"error": "${privateDetail}`),cancelUnknown],
    ['too large',()=>Response.json({id:job,status:'CANCELLED',detail:privateDetail},{headers:{'Content-Length':'65537'}}),cancelUnknown],
    ['too deep',()=>new Response(`{"id":"${job}","status":"CANCELLED","nested":${'['.repeat(65)}0${']'.repeat(65)}}`),cancelUnknown],
  ] as const){
    const h=harness(t,reply);
    await h.run(cancel);
    assert.deepEqual(h.requests,[deleteRequest()],detail);
    assert.deepEqual(h.notices,[{message:`${message} ${noRefund}`,type:'warning'}],detail);
    assert.deepEqual(h.files(),[],detail);
  }
});

test('Fal cancellation times out a stalled response without replay or a success notice',{timeout:3000},async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const dispatched=Promise.withResolvers<void>();
  let cancelled=false;
  const h=harness(t,()=>{
    dispatched.resolve();
    return new Response(new ReadableStream({cancel(){cancelled=true;}}));
  });
  const running=h.run(cancel);
  await Promise.race([dispatched.promise,running.then(()=>assert.fail('The cancellation request did not start'))]);
  await nextTurn();
  t.mock.timers.tick(15_000);
  await running;
  assert.deepEqual(h.requests,[deleteRequest()]);
  assert.deepEqual(h.notices,[{message:`${cancelUnknown} ${noRefund}`,type:'warning'}]);
  assert.ok(cancelled);
});

test('Fal cancellation still reports a confirmed result after dispatch if only idle or plan state changes',async t=>{
  let planned=false;
  const h=harness(t,()=>{planned=true;return Response.json({id:job,status:'CANCELLED'});});
  Object.assign(h.ctx,{isIdle:()=>!planned,sessionModes:{getState:()=>({plan:{status:planned?'active':'inactive'}})}});
  await h.run(cancel);
  assert.deepEqual(h.requests,[deleteRequest()]);
  assert.deepEqual(h.notices,[{message:`Fal job cancelled. ${noRefund}`,type:'info'}]);
});

test('Fal cancellation withholds a late result after the command scope is lost or aborted',async t=>{
  for(const change of ['source retired','signal aborted'] as const){
    let owns=true;
    const dispatched=Promise.withResolvers<void>(),reply=Promise.withResolvers<Response>();
    const h=harness(t,()=>{dispatched.resolve();return reply.promise;},undefined,{owns:()=>owns});
    const running=h.run(cancel);
    await Promise.race([dispatched.promise,running.then(()=>assert.fail('The cancellation request did not start'))]);
    if(change==='source retired')owns=false;
    else h.inspection.cancelDiagnostics();
    reply.resolve(Response.json({id:job,status:'CANCELLED'}));
    await running;
    assert.deepEqual(h.requests,[deleteRequest()],change);
    assert.deepEqual(h.notices,[],change);
  }
});

test('only confirmed Fal cancellation stops a live watch and asks OMP to cancel its local job',{timeout:3000},async t=>{
  for(const status of ['CANCELLED','CANCELLATION_REQUESTED','CLOSED','SUBMITTED'] as const){
    const started=Promise.withResolvers<AbortSignal>(),reply=Promise.withResolvers<Response>();
    const completed=Response.json({id:job,status:'COMPLETED'});
    const nativeStops:string[]=[],jobId='native-fal-watch';
    const controller=new AbortController(),native:{outcome?:Promise<string>}={};
    const h=harness(t,init=>{
      if(init?.method==='GET'){
        assert.ok(init.signal);
        started.resolve(init.signal);
        return reply.promise;
      }
      return Response.json({id:job,status},{status:status==='CANCELLED'||status==='SUBMITTED'?202:200});
    },undefined,{monitors:true});
    h.ctx.startAsyncJob=(_label,work)=>{
      native.outcome=work({jobId,signal:controller.signal,isShutdown:()=>false,reportProgress:async()=>{}})
        .catch((error:Error)=>error.message);
      return jobId;
    };
    h.ctx.cancelAsyncJob=id=>{nativeStops.push(id);return true;};
    try{
      await h.run(`watch ${job}`);
      const finished=native.outcome;
      assert.ok(finished,'The watch must start a native job before cancellation');
      const watchSignal=await Promise.race([started.promise,finished.then(result=>assert.fail(`Watch did not dispatch: ${result}`))]);
      assert.equal(watchSignal.aborted,false);
      h.notices.length=0;
      await h.run(cancel);
      assert.deepEqual(h.requests,[{url:`${falJobPath}?result=false`,method:'GET',auth:`Bearer ${key}`,body:undefined},deleteRequest()],status);
      assert.deepEqual(nativeStops,status==='CANCELLED'?[jobId]:[],status);
      assert.equal(watchSignal.aborted,status==='CANCELLED',status);
      reply.resolve(completed);
      assert.match(await finished,status==='CANCELLED'?/monitoring stopped locally after confirmed remote cancellation/i:/COMPLETED/,status);
      assert.equal(h.requests.length,2,status);
      assert.deepEqual(h.progress,[]);
    }finally{
      controller.abort();
      reply.resolve(completed);
      await native.outcome;
    }
  }
});

for(const [reason,serve] of [
  ['proxy failure',()=>new Response(privateDetail,{status:502,headers:{'X-Request-ID':job}})],
  ['request timeout',()=>new Response(privateDetail,{status:408})],
  ['ambiguous bad request',()=>new Response(privateDetail,{status:400})],
  ['network loss',()=>{throw new Error(privateDetail);}],
  ['unreadable body',()=>new Response(new ReadableStream({start(controller){controller.error(new Error(privateDetail));}}))],
  ['truncated JSON',()=>new Response(JSON.stringify({data:[{request_id:key}]}).slice(0,-1))],
  ['malformed JSON',()=>new Response(privateDetail)],
  ['invalid envelope',()=>Response.json({})],
  ['too deeply nested',()=>new Response('['.repeat(65)+']'.repeat(65))],
  ['oversized body',()=>Response.json({data:[item]},{headers:{'Content-Length':String(64*1024*1024+1)}})],
] as const){
  test(`[S-7] ${reason} after generate warns of a possible charge without retrying`,async t=>{
    const h=harness(t,serve);
    await h.run(generate);
    h.assertIndeterminateGeneration();
  });
}

test('[S-7] a stalled generation body is cancelled at the deadline without suggesting resubmission',{timeout:3000},async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const dispatched=Promise.withResolvers<void>();
  let cancelled=false;
  const h=harness(t,()=>{
    dispatched.resolve();
    return new Response(new ReadableStream({cancel(){cancelled=true;}}));
  });
  const running=h.run(generate);
  await dispatched.promise;
  await nextTurn();
  t.mock.timers.tick(10*60_000);
  await running;
  h.assertIndeterminateGeneration();
  assert.match(h.notices.at(-1)!.message,/timed out/i);
  assert.ok(cancelled);
});

for(const model of ['cinf/wan-v2.7-t2v',geminiOmni]){
  test(`the local wait for ${model} can expire without starting another job`,{timeout:3000},async t=>{
    t.mock.timers.enable({apis:['setTimeout']});
    const dispatched=Promise.withResolvers<void>();
    const h=harness(t,()=>{dispatched.resolve();return new Response(new ReadableStream());},undefined,{receipts:true});
    const running=h.run(`generate ${model} clip.mp4 ${prompt}`);
    await dispatched.promise;
    await nextTurn();
    t.mock.timers.tick(600_000);
    await running;
    h.assertIndeterminateGeneration();
    assert.match(h.notices[0].message,/timed out.*provider may still be running/i);
    assert.deepEqual(await h.receiptReport(),{rows:[],reported:undefined});
  });
}

test('[S-7] a preflight collision and a denied generation are not indeterminate charges',async t=>{
  const h=harness(t,()=>new Response(privateDetail,{status:403}));
  const notify=h.ctx.ui.notify;
  h.ctx.ui.notify=(message,type)=>{h.progress.push(['notify']);notify(message,type);};
  writeFileSync(join(h.cwd,'clip.mp4'),'keep');
  await h.run(generate);
  assert.deepEqual(h.requests,[]);
  assert.deepEqual(h.progress,[['notify']]);
  assert.match(h.notices.at(-1)!.message,/already exists/i);
  h.progress.length=0;
  await h.run(generate.replace('clip.mp4','other.mp4'));
  assert.deepEqual(h.requests.map(r=>r.method),['POST']);
  assert.deepEqual(h.progress,[['working','OmniRoute: Video generation …'],['status','omniroute-foreground','OmniRoute: Video generation …'],
    ['working'],['status','omniroute-foreground',undefined],['notify']]);
  assert.match(h.notices.at(-1)!.message,/denied.*HTTP 403.*permissions.*model or combo/i);
  assert.doesNotMatch(JSON.stringify(h.notices),/charged|resubmit|private-error|fixture-effective|authenticate/i);
  assert.deepEqual(h.files(),['clip.mp4']);
});

test('video generation shows the key-policy reason without replaying or exposing the gateway message',async t=>{
  const h=harness(t,()=>Response.json({error:{code:'blocked_by_key_policy',reason:'quota_scope',message:privateDetail}},{status:403}));
  await h.run(generate);
  assert.deepEqual(h.requests.map(r=>r.method),['POST']);
  assert.match(h.notices.at(-1)!.message,/blocked_by_key_policy: quota_scope, HTTP 403/);
  assert.doesNotMatch(JSON.stringify(h.notices),/charged|resubmit|private-error|fixture-effective/i);
  assert.deepEqual(h.files(),[]);
});

test('video authentication failure ends a confirmed request without replay',async t=>{
  const h=harness(t,()=>Response.json({error:{type:'authentication_error',code:'invalid_api_key',message:privateDetail}},{status:401}));
  await h.run(generate);
  assert.deepEqual(h.requests.map(r=>[r.method,r.url]),[['POST',`${root}/v1/videos/generations`]]);
  assert.match(h.notices.at(-1)!.message,/could not authenticate.*HTTP 401.*session API key/i);
  assert.doesNotMatch(JSON.stringify(h.notices),/private-error|fixture-effective|model or combo/i);
  assert.deepEqual(h.files(),[]);
});

for(const [failure,serve] of [
  ['malformed JSON',()=>new Response(privateDetail,accepted)],
  ['truncated JSON',()=>new Response(JSON.stringify({request_id:privateDetail,status:'IN_QUEUE'}).slice(0,-1),accepted)],
  ['unreadable body',()=>new Response(new ReadableStream({start(controller){controller.error(new Error(privateDetail));}}),accepted)],
  ['missing job ID',()=>Response.json({status:'IN_QUEUE',request_id:'upstream-id',error:privateDetail},accepted)],
  ['invalid receipt',()=>Response.json({id:key,status:'IN_QUEUE',request_id:'upstream-id',error:privateDetail},accepted)],
  ['invalid job status',()=>Response.json({id:job,status:privateDetail},accepted)],
] as const){
  test(`Fal 202 with ${failure} retains the safe header and warns against resubmission`,async t=>{
    const h=harness(t,serve);
    await h.run(queue);
    h.assertUncertainSubmission();
  });
}

test('Fal 202 with a stalled body retains the safe header across the request deadline',{timeout:1000},async t=>{
  let cancelled=false;
  const h=harness(t,()=>new Response(new ReadableStream({
    start(controller){controller.enqueue(Buffer.from(`{"request_id":"${privateDetail}`));},
    cancel(){cancelled=true;},
  }),accepted),undefined,{timeoutMs:30});
  await h.run(queue);
  h.assertUncertainSubmission();
  assert.ok(cancelled);
});

function assertRequestReference(message:string,id:string){
  assert.match(message,new RegExp(String.raw`(?:request|correlation|recovery|header)\b[^;(),\n]{0,32}${id}`,'i'));
  assert.doesNotMatch(message,new RegExp(String.raw`\bjob(?:\s+id)?\s*[:#=]?\s*${id}`,'i'));
}

test('a bodyless Fal 400 can have a correlation UUID even when no job was reserved',async t=>{
  const h=harness(t,()=>new Response(null,{status:400,headers:{'X-Request-ID':job}}));
  await h.run(queue);
  assertRequestReference(h.assertUncertainSubmission(),job);
});

test('conflicting Fal 202 IDs retain distinct body and header references without recommending a poll',async t=>{
  const request='c3c801b2-948f-4528-9a61-7d93c7b45231';
  const h=harness(t,()=>Response.json({id:job,status:'IN_QUEUE',request_id:'upstream-id',status_url:media},
    {status:202,headers:{'X-Request-ID':request}}));
  await h.run(queue);
  const message=h.assertUncertainSubmission();
  assert.match(message,new RegExp(String.raw`\b(?:job|body|receipt)\b[^;(),\n]{0,32}${job}`,'i'));
  assertRequestReference(message,request);
});

const uncertainStatuses=[400,408,500,501,502,503,504,599];
for(const status of uncertainStatuses){
  test(`an uncertain Fal ${status} submission preserves the request reference and warns against resubmission`,async t=>{
    const h=harness(t,()=>Response.json({error:{message:privateDetail}},{status,headers:{'X-Request-ID':job}}));
    await h.run(queue);
    const notice=h.assertUncertainSubmission();
    assertRequestReference(notice,job);
    assert.doesNotMatch(notice,/vr:/);
    assert.deepEqual(h.marks,[null]);
  });
}

for(const status of [202,...uncertainStatuses]){
  test(`uncertain Fal ${status} errors never echo invalid, secret or prompt-matching request IDs`,async t=>{
    for(const [id,credential,input] of [
      ['../invalid-job',key,prompt],
      ['upstream-id',key,prompt],
      ['sk-private-token',key,prompt],
      [job,job,prompt],
      [job,key,job],
    ] as const){
      const h=harness(t,()=>Response.json({error:{message:'private-error'}},
        {status,headers:{'X-Request-ID':id}}),async()=>credential);
      await h.run(`queue fal-ai/clip ${input}`);
      assert.equal(h.requests.length,1);
      assert.deepEqual(h.files(),[]);
      assert.notEqual(h.notices[0].type,'info');
      const output=JSON.stringify(h.notices);
      assert.ok(!output.includes(id));
      assert.doesNotMatch(output,/private-error|fixture-effective|private-prompt|omniroute media video poll/i);
    }
  });
}

test('one poll reports pending or terminal failure without retrying, downloading, or echoing provider details',async t=>{
  for(const status of ['SUBMITTING','IN_QUEUE','QUEUED','IN_PROGRESS','FAILED','CANCELLED','SUBMISSION_UNKNOWN']){
    const h=harness(t,()=>Response.json({id:job,status,request_id:'upstream-id',queue_position:2,metrics:null,
      error:`${key} ${prompt} ${media}`,output:{video:item}}));
    await h.run(poll);
    assert.deepEqual(h.requests,[{url:`${root}/v1/fal/jobs/${job}?result=true`,method:'GET',auth:`Bearer ${key}`,body:undefined}]);
    assert.deepEqual(h.files(),[]);
    const notice=h.notices[0];
    if(['SUBMITTING','IN_QUEUE','QUEUED','IN_PROGRESS'].includes(status))assert.match(notice.message,/pending|in progress|queued/i);
    else assert.match(notice.message,/fail|cancel|unknown/i);
    assert.doesNotMatch(notice.message,/saved|fixture-effective|private-prompt|https:|upstream-id/i);
  }
});

test('completed Fal output selects the video artifact, not a thumbnail, and signed or untrusted names never become filenames',async t=>{
  const thumbnail={url:`${root}/preview.png`,content_type:'image/png'};
  const clip={url:media,content_type:'video/mp4',file_name:'untrusted.mp4'};
  const replies=[Response.json({id:job,status:'COMPLETED',output:{thumbnail,render:clip},
    artifacts:[{path:'$.thumbnail',...thumbnail},{path:'$.render',...clip}]}),
    new Response(video,{headers:{'Content-Type':'video/mp4'}})];
  const h=harness(t,()=>replies.shift()!);
  await h.run(poll);
  assert.deepEqual(h.requests.map(r=>r.url),[`${root}/v1/fal/jobs/${job}?result=true`,media]);
  assert.deepEqual(h.files(),['clip.mp4']);
  assert.deepEqual(h.clip(),video);
  assert.doesNotMatch(JSON.stringify(h.notices),/https:|untrusted|fixture-effective/);
});

test('completed native output also supports inline video bytes not indexed as Fal URL artifacts',async t=>{
  const h=harness(t,()=>Response.json({id:job,status:'COMPLETED',model:'unknown/provider',output:{video:item},artifacts:[]}),undefined,{cards:'on'});
  await h.run(poll);
  assert.equal(h.requests.length,1);
  assert.deepEqual(h.clip(),video);
  assert.deepEqual(h.cards.map(({elapsedMs:_elapsedMs,...card})=>card),[{kind:'falVideo',status:'completed',
    receiptId:credentialDigest(key,config.baseUrl,job).slice(0,12),path:'./clip.mp4',bytes:video.byteLength}]);
  assert.deepEqual(h.notices,[]);
});

test('terminal direct and Fal video cards keep operational directions and failure notices',async t=>{
  for(const [args,body,kind,status,notice] of [
    [generate,{data:[{status:'CANCELED'}]},'video','cancelled',/failed or was cancelled/],
    [queue,{id:job,status:'COMPLETED'},'falVideo','completed',new RegExp(`media video poll ${job}`)],
    [poll,{id:job,status:'FAILED',error:'private diagnostics'},'falVideo','failed',/failed or was cancelled/],
  ] as const)await t.test(`${args.split(' ')[0]} ${status}`,async t=>{
    const h=harness(t,()=>Response.json(body),undefined,{cards:'on'});
    await h.run(args);
    assert.deepEqual(h.files(),[]);
    assert.deepEqual(h.cards.map(({elapsedMs:_elapsedMs,...card})=>card),[kind==='video'?
      {kind,status,modelId:'provider/family/model-v1.1'}:
      {kind,status,receiptId:credentialDigest(key,config.baseUrl,job).slice(0,12),...(args===queue?{modelId:falEndpoint}:{})}]);
    assert.match(h.notices[0].message,notice);
  });
});

test('generation and Fal data URLs decode locally without exposing or fetching the embedded video',async t=>{
  const mp4Url=`data:video/mp4;base64,${item.b64_json}`;
  const webmUrl=`data:video/webm;base64,${webm.toString('base64')}`;
  for(const [args,result,filename,bytes] of [
    [generate,{data:[{url:mp4Url,format:'mp4'}]},'clip.mp4',video],
    [`poll ${job} clip.webm`,{id:job,status:'COMPLETED',output:{video_url:webmUrl}},'clip.webm',webm],
    [`poll ${job} clip.webm`,{id:job,status:'COMPLETED',artifacts:[{path:'$.render',url:webmUrl}]},'clip.webm',webm],
  ] as const){
    const h=harness(t,()=>Response.json(result));
    await h.run(args);
    assert.equal(h.requests.length,1);
    assert.deepEqual(h.clip(filename),bytes);
    assert.doesNotMatch(JSON.stringify(h.notices),/data:|base64|fixture-effective/);
  }
});

test('Fal recognizes WebM by MIME, format or extension without selecting a preview',async t=>{
  for(const artifact of [
    {url:`${root}/v1/media/clip`,content_type:'video/webm'},
    {url:`${root}/v1/media/clip`,format:'webm'},
    {url:`${root}/v1/media/clip.webm`},
  ]){
    const replies=[Response.json({id:job,status:'COMPLETED',artifacts:[
      {path:'$.thumbnail',url:`${root}/v1/media/preview`,content_type:'image/png'},{path:'$.render',...artifact},
    ]}),new Response(webm,{headers:{'Content-Type':'video/webm'}})];
    const h=harness(t,()=>replies.shift()!);
    await h.run(`poll ${job} clip.webm`);
    assert.deepEqual(h.requests.map(r=>r.url),[`${root}/v1/fal/jobs/${job}?result=true`,artifact.url]);
    assert.deepEqual(h.clip('clip.webm'),webm);
  }
});

test('ambiguous video sources and malformed or mismatched data URLs never fall back to another source',async t=>{
  for(const result of [
    {data:[{...item,url:media,request_id:'do-not-report'}]},
    {data:[{...item,url:null}]},
    {data:[{b64_json:'',url:media}]},
    {data:[{url:`data:video/webm;base64,${item.b64_json}`}]},
    {data:[{url:`data:video/mp4;base64,${item.b64_json}`,format:'webm'}]},
    {data:[{url:`data:image/png;base64,${item.b64_json}`}]},
    {data:[{url:`data:video/mp4;base64,${item.b64_json}!!!!`}]},
    {data:[{url:`data:video/mp4;base64,${webm.toString('base64')}`}]},
    {id:job,status:'COMPLETED',output:{video:{...item,url:media}},artifacts:[{path:'$.video',url:media}]},
  ]){
    const h=harness(t,()=>Response.json(result),undefined,{cards:'on'});
    await h.run('id' in result?poll:generate);
    assert.equal(h.requests.length,1);
    assert.deepEqual(h.files(),[]);
    assert.deepEqual(h.cards,[]);
    assert.equal(h.notices[0].type,'error');
    assert.doesNotMatch(JSON.stringify(h.notices),/do-not-report|https:|data:|base64|fixture-effective|private-prompt/i);
  }
});

for(const [action,args] of [['generation',generate],['poll',poll]] as const){
  for(const alias of [false,true]){
    test(`[R29] pending generation excludes a competing ${action} for the ${alias?'aliased':'same'} destination`,
      {skip:alias && process.platform==='win32'},async t=>{
        const dispatched=Promise.withResolvers<boolean>();
        const response=Promise.withResolvers<Response>();
        let first=true;
        const h=harness(t,()=>{
          if(first){
            first=false;
            dispatched.resolve(true);
            return response.promise;
          }
          return args===poll?Response.json({id:job,status:'COMPLETED',output:{video:item}}):Response.json({data:[item]});
        });
        const directory=join(h.cwd,'output');
        mkdirSync(directory,{mode:0o700});
        const alternate=join(h.cwd,'alias');
        if(alias)symlinkSync(directory,alternate,'dir');
        h.ctx.cwd=directory;
        const running=h.run(generate);
        try {
          assert.equal(await Promise.race([dispatched.promise,running]),true);
          if(alias)h.ctx.cwd=alternate;
          await h.run(args);
          assert.deepEqual(h.requests.map(r=>[r.method,r.url]),[['POST',`${root}/v1/videos/generations`]]);
          assert.match(h.notices.at(-1)?.message??'',/in use|pending|reserved|busy|already|progress/i);
          assert.deepEqual(readdirSync(directory),[]);
          // Reservations are per destination, not a global ban on parallel delivery.
          await h.run(args.replace('clip.mp4','other.mp4'));
          assert.deepEqual(readFileSync(join(directory,'other.mp4')),video);
        } finally {
          h.ctx.cwd=directory;
          response.resolve(Response.json({data:[item]}));
          await running;
        }
        assert.deepEqual(readFileSync(join(directory,'clip.mp4')),video);
        assert.deepEqual(readdirSync(directory).sort(),['clip.mp4','other.mp4']);
      });
  }
}

test('[R29] a pending confirmation reserves the output across registrations until declined',async t=>{
  const first=paidCommand(t,generate);
  const other=paidCommand(t,generate);
  other.ctx.cwd=first.cwd;
  const confirming=Promise.withResolvers<boolean>();
  const approval=Promise.withResolvers<boolean>();
  first.ctx.ui.confirm=()=>{confirming.resolve(true);return approval.promise;};
  const running=first.run(generate);
  try {
    assert.equal(await Promise.race([confirming.promise,running]),true);
    await other.run(generate);
    assert.equal(other.requests.length,0);
    assert.deepEqual(first.files(),[]);
  } finally {
    approval.resolve(false);
    await running;
  }
  assert.deepEqual(first.requests,[]);
  await other.run(generate);
  assert.deepEqual(other.requests.map(r=>r.method),['POST']);
  assert.deepEqual(first.clip(),video);
});

test('[R29] replacing the reserved directory with a symlink cannot redirect publication',{skip:process.platform==='win32'},async t=>{
  const h=harness(t,()=>{
    rmdirSync(h.ctx.cwd);
    symlinkSync(h.cwd,h.ctx.cwd,'dir');
    return Response.json({data:[item]});
  });
  h.ctx.cwd=join(h.cwd,'output');
  mkdirSync(h.ctx.cwd,{mode:0o700});
  await h.run(generate);
  assert.deepEqual(h.requests.map(r=>r.method),['POST']);
  assert.deepEqual(h.files(),['output']);
  assert.ok(lstatSync(h.ctx.cwd).isSymbolicLink());
  assert.equal(h.notices.at(-1)?.type,'error');
});

test('[R29] a poll holds its destination through download and releases it on failure',async t=>{
  const downloading=Promise.withResolvers<boolean>();
  const response=Promise.withResolvers<Response>();
  let calls=0;
  const h=harness(t,()=>{
    if(++calls===1)return Response.json({id:job,status:'COMPLETED',output:{video:{url:media}}});
    if(calls===2){downloading.resolve(true);return response.promise;}
    return Response.json({data:[item]});
  });
  const running=h.run(poll);
  try {
    assert.equal(await Promise.race([downloading.promise,running]),true);
    await h.run(generate);
    assert.deepEqual(h.requests.map(r=>[r.method,r.url]),[['GET',`${root}/v1/fal/jobs/${job}?result=true`],['GET',media]]);
  } finally {
    response.resolve(new Response(null,{status:503}));
    await running;
  }
  assert.deepEqual(h.files(),[]);
  await h.run(generate);
  assert.deepEqual(h.requests.map(r=>r.method),['GET','GET','POST']);
  assert.deepEqual(h.clip(),video);
});

for(const phase of ['initial','post-approval']){
  test(`[R32] ${phase} preflight refuses a writable volume without hard links before dispatch`,{skip:process.platform==='win32'},async t=>{
    const h=paidCommand(t,generate);
    const directory=realpathSync(h.cwd);
    let approved=false;
    h.ctx.ui.confirm=async()=>{approved=true;return true;};
    const link=fs.link;
    const probes:{source:string;destination:string;file:boolean;mode:number;parentMode:number}[]=[];
    const mock=t.mock.method(fs,'link',async(source:PathLike,destination:PathLike)=>{
      if(phase==='post-approval' && !approved)return link(source,destination);
      const info=lstatSync(source);
      probes.push({source:String(source),destination:String(destination),file:info.isFile(),mode:info.mode,
        parentMode:lstatSync(dirname(String(source))).mode});
      throw Object.assign(new Error(`private-volume ${directory} ${key}`),{code:'EOPNOTSUPP'});
    });
    syncBuiltinESMExports();
    try {await h.run(generate);}
    finally {mock.mock.restore();syncBuiltinESMExports();}
    assert.deepEqual(h.requests,[]);
    assert.equal(approved,phase==='post-approval');
    assert.ok(probes.length>0);
    for(const probe of probes){
      assert.ok(probe.source.startsWith(directory+sep) && probe.destination.startsWith(directory+sep));
      assert.equal(dirname(probe.destination),directory);
      assert.notEqual(probe.destination,join(directory,'clip.mp4'));
      assert.ok(probe.file);
      assert.equal(probe.mode&0o077,0);
      assert.equal(probe.parentMode&0o077,0);
    }
    assert.deepEqual(h.files(),[]);
    assert.match(h.notices.at(-1)?.message??'',/link|save|directory|output/i);
    assert.ok(!JSON.stringify(h.notices).includes(directory));
    assert.doesNotMatch(JSON.stringify(h.notices),/private-volume|fixture-effective|private-prompt|\.omniroute-/);
  });
}

// Keep built-in ESM spies, cwd changes and both filesystem roots in a dedicated process.
function inProbeSandbox(t:TestContext):boolean {
  if(process.env.OMP_VIDEO_LINK_CASE===t.name)return true;
  const sandbox=mkdtempSync(join(tmpdir(),'omp-video-volume-'));
  t.after(()=>rmSync(sandbox,{recursive:true,force:true}));
  const profile=join(sandbox,'profile'),temp=join(sandbox,'temp');
  mkdirSync(profile,{mode:0o700});
  mkdirSync(temp,{mode:0o700});
  const env={HOME:profile,USERPROFILE:profile,TMPDIR:temp,TMP:temp,TEMP:temp,OMP_VIDEO_LINK_CASE:t.name};
  const pattern=t.name.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  const result=spawnSync(process.execPath,['--test','--test-reporter=tap',`--test-name-pattern=^${pattern}$`,import.meta.filename],
    {cwd:sandbox,env,encoding:'utf8',timeout:10000});
  if(result.error)throw result.error;
  assert.equal(result.status,0,result.stdout+result.stderr);
  assert.match(result.stdout,/^# pass 1$/m,result.stdout);
  return false;
}

test('[PR19] a nonsticky writable workspace refuses generation before probing or approval',{skip:process.platform==='win32'},async t=>{
  if(!inProbeSandbox(t))return;
  const h=paidCommand(t,generate);
  chmodSync(h.cwd,0o770);
  let approved=false;
  h.ctx.ui.confirm=async()=>{approved=true;return true;};
  const links=t.mock.method(fs,'link');
  syncBuiltinESMExports();
  try {await h.run(generate);}
  finally {links.mock.restore();syncBuiltinESMExports();}
  assert.equal(links.mock.callCount(),0);
  assert.equal(approved,false);
  assert.deepEqual(h.requests,[]);
  assert.deepEqual(h.files(),[]);
  assert.deepEqual(readdirSync(tmpdir()).map(name=>join(tmpdir(),name)),[h.cwd]);
  assert.equal(h.notices.at(-1)?.type,'error');
  assert.match(h.notices.at(-1)?.message??'',/link|save|directory|output/i);
  assert.doesNotMatch(JSON.stringify(h.notices),/private-volume|fixture-effective|private-prompt|\.omniroute-/);
});

test('[PR19] same-device EXDEV from private staging to the working directory prevents paid dispatch',{skip:process.platform==='win32'},async t=>{
  if(!inProbeSandbox(t))return;
  const h=paidCommand(t,generate);
  const directory=realpathSync(h.cwd),staging=realpathSync(tmpdir());
  chmodSync(directory,0o700);
  assert.notEqual(directory,staging);
  assert.equal(lstatSync(directory).dev,lstatSync(staging).dev);
  const original=process.cwd();
  const link=fs.link;
  const collisions:string[]=[];
  const mock=t.mock.method(fs,'link',async(source:PathLike,destination:PathLike)=>{
    const from=String(source),to=String(destination);
    // Links within the stage still work. Only crossing into the output directory fails.
    if(dirname(dirname(from))!==directory||dirname(to)!==directory)return link(source,destination);
    assert.equal(lstatSync(dirname(from)).mode&0o077,0);
    assert.equal(lstatSync(from).dev,lstatSync(directory).dev);
    // A failed link never owned the target. A racing writer's file must survive cleanup.
    writeFileSync(to,'keep',{flag:'wx'});
    collisions.push(to);
    throw Object.assign(new Error(`private-volume ${directory} ${key}`),{code:'EXDEV'});
  });
  try {
    process.chdir(directory);
    h.ctx.cwd=process.cwd();
    syncBuiltinESMExports();
    await h.run(generate);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
    process.chdir(original);
  }
  assert.deepEqual(h.requests,[]);
  assert.equal(h.notices.at(-1)?.type,'error');
  assert.match(h.notices.at(-1)?.message??'',/link|save|directory|output/i);
  assert.doesNotMatch(JSON.stringify(h.notices),/private-volume|fixture-effective|private-prompt|\.omniroute-/);
  assert.equal(collisions.length,1);
  assert.notEqual(collisions[0],join(directory,'clip.mp4'));
  assert.equal(readFileSync(collisions[0],'utf8'),'keep');
  assert.deepEqual(h.files().map(name=>join(directory,name)),collisions);
  assert.deepEqual(readdirSync(staging).map(name=>join(staging,name)),[directory]);
});

test('[PR19] Windows probes hard links on the verified profile volume without unlinking workspace entries',{skip:process.platform!=='win32'},async t=>{
  if(!inProbeSandbox(t))return;
  assert.equal(homedir(),process.env.USERPROFILE);
  // Match the command's native realpath; realpathSync can preserve Windows short names.
  const cwd=tmpdir();
  const profile=await fs.realpath(homedir()),directory=await fs.realpath(cwd);
  assert.notEqual(profile,directory);
  assert.equal(lstatSync(profile).dev,lstatSync(directory).dev);
  const links=t.mock.method(fs,'link'),removals=t.mock.method(fs,'unlink');
  const lstat=fs.lstat;
  let otherVolume=false;
  const volumes=t.mock.method(fs,'lstat',async(path:PathLike,options?:StatOptions)=>{
    const info=await lstat(path,options);
    if(otherVolume&&String(path)===directory)info.dev=typeof info.dev==='bigint'?info.dev+1n:info.dev+1;
    return info;
  });
  syncBuiltinESMExports();
  try {
    await preflightVideoOutput(cwd,directory);
    assert.equal(links.mock.callCount(),1);
    const [source,target]=links.mock.calls[0].arguments.map(String);
    assert.ok(source.startsWith(profile+sep)&&target.startsWith(profile+sep));
    assert.notEqual(dirname(source),profile);
    assert.equal(dirname(target),dirname(source));
    assert.deepEqual(readdirSync(profile),[]);
    assert.deepEqual(readdirSync(directory),[]);

    // A matching drive letter alone does not establish a common volume.
    otherVolume=true;
    await assert.rejects(preflightVideoOutput(cwd,directory));
    assert.equal(links.mock.callCount(),1);
    otherVolume=false;
    links.mock.mockImplementation(async()=>{throw Object.assign(new Error('unsupported'),{code:'EOPNOTSUPP'});});
    await assert.rejects(preflightVideoOutput(cwd,directory));
    assert.equal(links.mock.callCount(),2);
    // A workspace writer could substitute a different file after any identity check.
    assert.ok(removals.mock.callCount()>0);
    for(const call of removals.mock.calls)assert.ok(String(call.arguments[0]).startsWith(profile+sep));
    assert.deepEqual(readdirSync(profile),[]);
    assert.deepEqual(readdirSync(directory),[]);
  } finally {
    volumes.mock.restore();
    removals.mock.restore();
    links.mock.restore();
    syncBuiltinESMExports();
  }
});

test('[R32] failed video delivery reports both HTTP failure and incomplete cleanup without leaking paths',{skip:process.platform==='win32'},async t=>{
  let submitted=false;
  const h=harness(t,()=>{
    if(!submitted){submitted=true;return Response.json({data:[{url:media,format:'mp4',request_id:'render-503'}]});}
    const [stage]=h.files();
    writeFileSync(join(h.cwd,stage,'private-marker'),'keep');
    return new Response(`private-error ${key}`,{status:503});
  });
  await h.run(generate);
  assert.deepEqual(h.requests.map(r=>r.method),['POST','GET']);
  const message=h.notices.map(n=>n.message).join(' ');
  assert.match(message,/HTTP 503/);
  assert.match(message,/render-503/);
  assert.match(message,/charg|bill/i);
  assert.match(message,/do not resubmit/i);
  assert.match(message,/operator|provider/i);
  assert.doesNotMatch(message,/new filename|omniroute media video poll/i);
  assert.match(message,/cleanup|temporary|staging/i);
  assert.ok(!message.includes(h.cwd));
  assert.doesNotMatch(message,/\.omniroute-|private-marker|private-error|fixture-effective|private-prompt|https:|saved/i);
  assert.ok(!h.files().includes('clip.mp4'));
});

test('existing video outputs prevent a paid generation request',async t=>{
  const h=harness(t,()=>Response.json({data:[item]}));
  writeFileSync(join(h.cwd,'clip.mp4'),'keep');
  await h.run(generate);
  assert.deepEqual(h.requests,[]);
  assert.equal(h.clip().toString(),'keep');
  assert.match(h.notices[0].message,/exists|unused|new filename/i);
});

test('a destination created during confirmation prevents a paid generation request',async t=>{
  const h=paidCommand(t,generate);
  h.ctx.ui.confirm=async()=>{
    writeFileSync(join(h.cwd,'clip.mp4'),'keep');
    return true;
  };
  await h.run(generate);
  assert.deepEqual(h.requests,[]);
  assert.equal(h.clip().toString(),'keep');
  assert.deepEqual(h.files(),['clip.mp4']);
  assert.match(h.notices[0].message,/exists|unused|new filename/i);
  await h.assertTransitionsBlocked(false);
});

test('a writable nonsticky ancestor of a private output directory prevents paid generation',{skip:process.platform==='win32'},async t=>{
  for(const mode of [0o770,0o707]){
    const h=paidCommand(t,generate);
    const shared=join(h.cwd,'shared');
    mkdirSync(shared);
    chmodSync(shared,mode);
    h.ctx.cwd=join(shared,'private');
    mkdirSync(h.ctx.cwd,{mode:0o700});
    h.ctx.ui.confirm=async()=>true;
    await h.run(generate);
    assert.deepEqual(h.requests,[]);
    assert.deepEqual(h.files(),['shared']);
    assert.deepEqual(readdirSync(shared),['private']);
    assert.deepEqual(readdirSync(h.ctx.cwd),[]);
    assert.notEqual(h.notices[0].type,'info');
  }
});

test('a dangling output symlink also prevents a paid request',{skip:process.platform==='win32'},async t=>{
  const h=harness(t,()=>Response.json({data:[item]}));
  const path=join(h.cwd,'clip.mp4');
  symlinkSync('missing',path);
  await h.run(generate);
  assert.deepEqual(h.requests,[]);
  assert.equal(readlinkSync(path),'missing');
  assert.deepEqual(h.files(),['clip.mp4']);
});

test('[PR19] exclusive publication protects a racing output and warns against resubmitting successful generation',async t=>{
  for(const request_id of [undefined,'render_42-A',key,'private-prompt','sk-secret-id','../unsafe-id']){
    const h=harness(t,()=>{
      writeFileSync(join(h.cwd,'clip.mp4'),'keep',{flag:'wx'});
      return Response.json({created:123,data:[{...item,request_id}]});
    });
    await h.run(generate);
    assert.deepEqual(h.requests.map(r=>[r.method,r.url]),[['POST',`${root}/v1/videos/generations`]]);
    assert.equal(h.clip().toString(),'keep');
    assert.deepEqual(h.files(),['clip.mp4']);
    assert.equal(h.notices[0].type,'error');
    const message=h.notices.map(n=>n.message).join(' ');
    assert.match(message,/save|deliver|publish|writ/i);
    assert.match(message,/charg|bill/i);
    assert.match(message,/(?:do not|don't|avoid|never).*(?:resubmit|retry|generate again|repeat)/i);
    assert.match(message,/operator|provider/i);
    if(request_id==='render_42-A')assert.ok(message.includes(request_id));
    assert.doesNotMatch(message,/(?:new|different|another|unused) file\s*name|omniroute media video poll|fixture-effective|private-prompt|sk-secret|unsafe-id|https:|base64/i);
  }
});

test('[PR19] a completed Fal poll can recover a save collision with a new filename and no paid submission',async t=>{
  const h=harness(t,()=>{
    if(h.requests.length===1)writeFileSync(join(h.cwd,'clip.mp4'),'keep',{flag:'wx'});
    return Response.json({id:job,status:'COMPLETED',output:{video:item},artifacts:[]});
  },undefined,{cards:'on'});
  const lookup=['GET',`${root}/v1/fal/jobs/${job}?result=true`];
  await h.run(poll);
  assert.deepEqual(h.requests.map(r=>[r.method,r.url]),[lookup]);
  assert.deepEqual(h.cards,[]);
  assert.equal(h.notices[0].type,'error');
  assert.match(h.notices[0].message,/(?:new|different|another|unused) file\s*name/i);
  assert.deepEqual(h.files(),['clip.mp4']);
  assert.equal(h.clip().toString(),'keep');
  await h.run(`poll ${job} recovered.mp4`);
  assert.deepEqual(h.requests.map(r=>[r.method,r.url]),[lookup,lookup]);
  assert.equal(h.clip().toString(),'keep');
  assert.deepEqual(h.clip('recovered.mp4'),video);
  assert.deepEqual(h.files().sort(),['clip.mp4','recovered.mp4']);
  assert.equal(h.cards[0].path,'./recovered.mp4');
  assert.equal(h.notices.length,1);
});

test('invalid model, endpoint, prompt, job and output paths fail before any paid request',async t=>{
  const h=harness(t,()=>Response.json({data:[item]}));
  for(const args of ['generate provider/model ../clip.mp4 private-prompt','generate provider/model clip.mp4',
    'generate https://127.0.0.1/model clip.mp4 private-prompt','queue fal-ai/../bad private-prompt',
    'queue fal-ai/clip','queue fal-ai/clip private-prompt\x00','poll ../bad clip.mp4',`poll ${job} /tmp/clip.mp4`,
    `poll ${job} clip.mp4 private-prompt`]){
    await h.run(args);
    const notice=h.notices.pop()!;
    assert.notEqual(notice.type,'info');
    assert.doesNotMatch(notice.message,/private-prompt|https:|\/tmp\//);
  }
  assert.deepEqual(h.requests,[]);
  assert.deepEqual(h.files(),[]);
});

test('missing or failing session credentials never fall back to an environment key or disclose the exception',async t=>{
  for(const resolve of [async()=>undefined,async()=>'N/A',async()=>{throw new Error(`${key} ${prompt}`); }]){
    const h=harness(t,()=>Response.json({}),resolve);
    await h.run(queue);
    assert.deepEqual(h.requests,[]);
    assert.match(h.notices[0].message,/key|auth/i);
    assert.doesNotMatch(h.notices[0].message,/fixture-effective|private-prompt/);
  }
});

test('invalid receipts, mismatched jobs and upstream errors do not leak secrets or write bytes',async t=>{
  const unsafe=`https://127.0.0.1:3840/private.mp4?token=${key}&input=${prompt}`;
  for(const [args,serve] of [
    [queue,()=>Response.json({status:'IN_QUEUE',request_id:'not-a-local-job'})],
    [queue,()=>Response.json({status:'IN_QUEUE',id:key})],
    ['queue fal-ai/clip private-prompt',()=>Response.json({status:'IN_QUEUE',id:'private-prompt'})],
    [poll,()=>Response.json({id:'another-job',status:'COMPLETED',output:{video:item}})],
    [generate,()=>Response.json({data:[{request_id:unsafe,status:'pending'}]})],
    [generate,()=>Response.json({data:[{url:unsafe,format:'mp4'}]})],
    [generate,()=>new Response(unsafe,{status:403})],
    [queue,()=>{throw new Error(unsafe);}],
  ] as const){
    const h=harness(t,serve);
    await h.run(args);
    assert.equal(h.requests.length,1);
    assert.deepEqual(h.files(),[]);
    assert.notEqual(h.notices[0].type,'info');
    assert.doesNotMatch(JSON.stringify(h.notices),/not-a-local-job|private-prompt|fixture-effective|https:|another-job|saved/i);
  }
});

const connection='fixture-connection';
const endpoint='bytedance/seedance-2.5/text-to-video';
const recoverable=`queue-recoverable ${connection} ${endpoint} ${prompt}`;
const otherJob='9b4b7a9e-6a2f-4f0e-9c47-2d0d3f5b6a11';
const handlePattern=/\bvr:[0-9a-f-]{36}\b/;
const hit=()=>Response.json({id:job,status:'IN_QUEUE'},accepted);
const lost=()=>new Response(privateDetail,{status:502,headers:{'X-Request-ID':job}});
const recoveryCommand=(message:string,original=prompt)=>{
  const handle=handlePattern.exec(message)?.[0];
  assert.ok(handle,'a lost recoverable receipt should offer a local reference');
  return `recover ${handle} ${original}`;
};

const videoModel='runwayml/gen4.5';
const videoCatalog=()=>mapCatalog({data:[
  {id:videoModel,type:'video',supported_sizes:['1280x720','720x1280']},
  {id:'vertex/veo-3.1-generate-001',type:'video'},
  {id:'syntx/grok_video/grok_t2v',type:'video',media_capabilities:{supported_durations:[5,10],supported_resolutions:['480p','720p']}},
  {id:'private/sk-do-not-show-credential',type:'video'},
  {id:`private/${key}`,type:'video'},
  {id:'chat/unrelated',type:'chat'},
]},config);

const queueInput={action:'queue',endpoint:'bytedance/seedance-2.5/text-to-video'};
test('a video form never treats timeout or cancellation as approval, and watch accepts only gateway Fal job IDs',async t=>{
  let foregroundCalls=0;
  const h=harness(t,()=>Response.json({id:job,status:'IN_QUEUE'},{status:202}),undefined,{foreground:async()=>{foregroundCalls++;}});
  let result:unknown,approvals=0;
  Object.assign(h.ctx.ui,{formDialog:async()=>result,confirm:async()=>{approvals++;return true;}});
  await h.run('form');result={data:{...queueInput,prompt},timedOut:true};await h.run('form');
  assert.equal(approvals,0);assert.deepEqual(h.requests,[]);
  result={data:{...queueInput,prompt}};await h.run('form');assert.equal(approvals,1);
  assert.deepEqual(h.requests.map(r=>r.body),[{endpoint_id:queueInput.endpoint,transport:'queue',input:{prompt}}]);
  await h.run('watch upstream-123');await h.run(`watch ${job} extra`);
  assert.equal(foregroundCalls,0);
  await h.run(`watch ${job}`);
  assert.equal(foregroundCalls,1);assert.equal(h.requests.length,1);
});

for(const action of ['generate','queue'] as const){
  test(`native video ${action} delivers one result card without changing the job outcome`,async t=>{
    const catalog=videoCatalog();
    const h=harness(t,()=>Response.json(action==='generate'?{data:[item]}:{id:job,status:'COMPLETED'}),undefined,
      {catalog:()=>catalog,cards:'on',background:true});
    let outcome:Promise<string>|undefined;
    const controller=new AbortController();
    Object.assign(h.ctx,{startAsyncJob:(_name:string,start:Function)=>{
      outcome=start({signal:controller.signal,reportProgress:async()=>{}});
      return 'native-card-job';
    }});
    await h.run(`--background ${action==='generate'?`generate ${videoModel} clip.mp4 ${prompt}`:queue}`);
    assert.ok(outcome);
    assert.match(await outcome,/completed\.$/);
    assert.equal(h.requests.length,1);
    assert.deepEqual(h.progress,[]);
    assert.equal(h.cards.length,1);
    if(action==='generate'){
      assert.deepEqual(h.clip(),video);
      assert.equal(h.cards[0].path,'./clip.mp4');
      assert.doesNotMatch(JSON.stringify(h.notices),/Saved clip\.mp4/);
    }else{
      assert.equal(h.cards[0].receiptId,credentialDigest(key,config.baseUrl,job).slice(0,12));
      assert.match(h.notices.at(-1)!.message,/media video poll/);
    }
  });
}

function videoOperation(h:ReturnType<typeof harness>,overrides:Partial<Operation>={}):Operation {
  h.ctx.isIdle=()=>false;
  return {ctx:h.ctx,config:h.settings,signal:new AbortController().signal,fromTool:true,current:()=>true,catalogCurrent:()=>true,
    confirm:async()=>true,notify:(message:string,type?:string)=>h.notices.push({message,type}),
    hash:(value:string)=>credentialDigest(key,h.settings.baseUrl,value),...overrides} as Operation;
}
test('video tools use typed generation fields and keep prompt flags inert in an active turn',async t=>{
  const catalog=videoCatalog(),h=harness(t,()=>Response.json({data:[item]}),undefined,{catalog:()=>catalog,cards:'on'});
  const text='--seed 35 is part of the description';
  await h.action.run(videoOperation(h,{resultCard:async details=>{h.cards.push(details);return true;}}),
    {action:'generate',model:videoModel,output:'clip.mp4',prompt:text,duration:8});
  assert.deepEqual(h.cards,[]);
  assert.deepEqual(h.requests.map(r=>r.body),[{model:videoModel,prompt:text,response_format:'b64_json',duration:8}]);
  assert.deepEqual(h.progress,[]);
  assert.deepEqual(h.clip(),video);
  assert.doesNotMatch(JSON.stringify(h.notices),/--seed|fixture-effective/);
});

test('video tool obtains separate read approval before opening Fal JSON, and cannot spend after a budget or identity change',async t=>{
  let blocked=false;
  const h=harness(t,()=>Response.json({id:job,status:'IN_QUEUE'},{status:202}),undefined,{guard:()=>blocked?'Budget blocked.':undefined});
  const input={...queueInput,input_file:'input.json'};
  let approvals=0;
  await h.action.run(videoOperation(h,{confirm:async(_title,details)=>{
    assert.match(details,/input\.json/);
    if(++approvals===1)writeFileSync(join(h.cwd,'input.json'),JSON.stringify({prompt,duration:4}));
    else blocked=true;
    return true;
  }}),input);
  assert.equal(approvals,2);assert.deepEqual(h.requests,[]);
  blocked=false;await h.action.run(videoOperation(h,{hash:()=>''}),input);assert.deepEqual(h.requests,[]);
  await h.action.run(videoOperation(h),input);
  assert.deepEqual(h.requests.map(r=>r.body),[{endpoint_id:queueInput.endpoint,transport:'queue',input:{prompt,duration:4}}]);
});

test('video completions fill verbs and flags without exposing unauthenticated catalog contents',t=>{
  const h=harness(t,hit,undefined,{catalog:videoCatalog});
  const values=(prefix:string)=>h.complete(prefix)?.map(item=>item.value)??[];
  assert.deepEqual(values('mo'),['models']);
  assert.deepEqual(values('generate r'),[]);
  assert.deepEqual(values(`generate ${videoModel} clip.mp4 --du`),[`generate ${videoModel} clip.mp4 --duration`]);
  assert.deepEqual(values(`generate ${videoModel} clip.mp4 --duration 8 --du`),[]);
  assert.deepEqual(values(`generate ${videoModel} clip.mp4 a private prompt --du`),[]);
  assert.deepEqual(values('queue fal-ai/clip --in'),['queue fal-ai/clip --input']);
});

test('browsing only shows owned video rows and cannot reuse a selection after catalog authority is lost',async t=>{
  const catalog=videoCatalog();
  let ownsCatalog=true;
  const h=harness(t,hit,undefined,{catalog:()=>catalog,ownsCatalog:resolved=>resolved===key && ownsCatalog});
  h.ctx.ui.select=async(_title,models)=>{
    const labels=models.map(item=>typeof item==='string'?item:item.label);
    assert.ok(labels.includes(videoModel));
    assert.ok(!labels.some(label=>label.includes('unrelated')||label.includes('credential')||label.includes(key)));
    return videoModel;
  };
  let reads=0;
  h.ctx.ui.input=async()=>++reads===1?'browse.mp4':prompt;
  h.ctx.ui.confirm=async()=>{ownsCatalog=false;return true;};
  await h.run('models');
  assert.equal(reads,2);
  assert.deepEqual(h.requests,[]);
  assert.deepEqual(h.files(),[]);
  h.ctx.ui.select=async()=>assert.fail('a stale catalog cannot be displayed');
  await h.run('models');
  assert.deepEqual(h.requests,[]);
});

test('browsing uses a refreshed catalog and submits the selected exact model after confirmation',async t=>{
  let catalog=videoCatalog();
  const h=harness(t,()=>Response.json({data:[item]}),undefined,{catalog:()=>catalog,ownsCatalog:resolved=>resolved===key});
  catalog=mapCatalog({data:[{id:'syntx/grok_video/grok_t2v',type:'video',media_capabilities:{supported_durations:[5,10]}}]},config);
  h.ctx.ui.select=async(title,models)=>{
    assert.match(title,/omniroute video models/);
    assert.equal(models.length,1);
    const item=models[0];
    assert.ok(typeof item!=='string' && item.description?.includes('5|10'));
    return item.label;
  };
  const answers=['browse.mp4',`--duration 10 -- ${prompt}`];
  h.ctx.ui.input=async()=>answers.shift();
  await h.run('');
  assert.deepEqual(h.requests.map(r=>r.body),[{model:'syntx/grok_video/grok_t2v',prompt,response_format:'b64_json',duration:10}]);
  assert.deepEqual(h.clip('browse.mp4'),video);
});

test('generation forwards supported options with the exact typed prompt and discloses parameters without text',async t=>{
  const catalog=videoCatalog();
  const h=harness(t,()=>Response.json({data:[item]}),undefined,{catalog:()=>catalog});
  let approval='';
  h.ctx.ui.confirm=async(_title,message)=>{approval=message;return true;};
  await h.run(`generate ${videoModel} clip.mp4 --size 720x1280 --duration 8 --aspect-ratio 9:16 --seed 0 -- ${prompt}`);
  assert.deepEqual(h.requests.map(r=>r.body),[{model:videoModel,prompt,response_format:'b64_json',size:'720x1280',duration:8,aspect_ratio:'9:16',seed:0}]);
  assert.match(approval,/runwayml\/gen4\.5.*720x1280.*8 s.*9:16/is);
  assert.doesNotMatch(approval,/private-prompt|fixture-effective/);
  await h.run(`generate vertex/veo-3.1-generate-001 veo.mp4 --negative-prompt "private exclusions" ${prompt}`);
  assert.deepEqual(h.requests[1]?.body,{model:'vertex/veo-3.1-generate-001',prompt,response_format:'b64_json',negative_prompt:'private exclusions'});
  assert.doesNotMatch(approval,/private exclusions|private-prompt|fixture-effective/);
  h.ctx.ui.confirm=async()=>assert.fail('unsupported controls must fail before presenting consent');
  await h.run(`generate ${videoModel} bad.mp4 --negative-prompt "private exclusions" ${prompt}`);
  await h.run(`generate syntx/grok_video/grok_t2v bad.mp4 --duration 7 ${prompt}`);
  await h.run(`generate vertex/veo-3.1-generate-001 bad.mp4 --negative-prompt --duration 8 ${prompt}`);
  assert.equal(h.requests.length,2);
});

test('Fal file recovery requires the same validated body and one explicit, newly confirmed attempt',async t=>{
  const path='render-input.json',name=`--input ${path}`;
  const original={prompt:'private file prompt',duration:'8',aspect_ratio:'9:16',resolution:'720p',generate_audio:false};
  const h=harness(t,()=>h.requests.length===1?lost():hit());
  const approvals:string[]=[];
  h.ctx.ui.confirm=async(_title,message)=>{approvals.push(message);return true;};
  writeFileSync(join(h.cwd,path),JSON.stringify(original));
  await h.run(`queue-recoverable ${connection} ${endpoint} ${name}`);
  const retry=recoveryCommand(h.notices.at(-1)!.message,name);
  assert.match(h.notices.at(-1)!.message,/--input/);
  assert.deepEqual(h.requests[0].body,{endpoint_id:endpoint,connection_id:connection,transport:'queue',input:original});
  writeFileSync(join(h.cwd,path),JSON.stringify({...original,duration:'12'}));
  await h.run(retry);
  assert.equal(approvals.length,1);
  assert.equal(h.requests.length,1);
  writeFileSync(join(h.cwd,path),JSON.stringify({resolution:'720p',aspect_ratio:'9:16',duration:'8',generate_audio:false,prompt:'private file prompt'},null,2));
  await h.run(retry);
  await h.run(retry);
  assert.equal(h.requests.length,2);
  assert.deepEqual(h.requests[1].body,h.requests[0].body);
  assert.ok(h.marks[0]);
  assert.equal(h.marks[1],h.marks[0]);
  assert.match(approvals[0],/seedance-2\.5.*8 s.*9:16.*720p.*audio/is);
  assert.doesNotMatch(JSON.stringify([...approvals,...h.notices]),/private file prompt|fixture-effective|render-input\.json/);
});

test('a plain Fal JSON queue keeps the endpoint-specific duration type and never sets a recovery key',async t=>{
  const h=harness(t,hit);
  writeFileSync(join(h.cwd,'queue settings.json'),JSON.stringify({prompt:'rain over a lake',duration:6,seed:0}));
  await h.run('queue fal-ai/wan/text-to-video --input "queue settings.json"');
  assert.deepEqual(h.requests.map(r=>r.body),[{endpoint_id:'fal-ai/wan/text-to-video',transport:'queue',
    input:{prompt:'rain over a lake',duration:6,seed:0}}]);
  assert.deepEqual(h.marks,[null]);
  assert.match(h.notices[0].message,/omniroute media video poll/);
});

test('Fal JSON queue rejects unsafe data, paths, and a file changed while awaiting consent',async t=>{
  const h=harness(t,hit);
  const path=join(h.cwd,'input.json');
  h.ctx.ui.confirm=async()=>assert.fail('unsafe input must fail before confirmation');
  for(const contents of ['{"prompt":','null','[]','{"prompt":"valid","duration":"5","duration":"8"}',
    JSON.stringify({prompt:'private file prompt',image_url:'https://example.test/ref.png'}),
    JSON.stringify({prompt:'private file prompt',duration:{value:6}}),
    JSON.stringify({prompt:'private file prompt',negative_prompt:'https://example.test/ref.png'}),
    JSON.stringify({prompt:'private file prompt',negative_prompt:'https:%2f%2fexample.test/ref.png'}),
    JSON.stringify({prompt:`private file prompt ${key}`}),JSON.stringify({prompt:'sk-do-not-show-this-key'}),
    '{"prompt":"raw file prompt","__proto__":"unexpected"}',
    JSON.stringify({prompt:'x'.repeat(70_000)})]){
    writeFileSync(path,contents);
    await h.run('queue fal-ai/clip --input input.json');
  }
  for(const input of ['../input.json','.env.json','input.json extra'])await h.run(`queue fal-ai/clip --input ${input}`);
  if(process.platform!=='win32'){
    symlinkSync(path,join(h.cwd,'link.json'));
    await h.run('queue fal-ai/clip --input link.json');
  }
  assert.deepEqual(h.requests,[]);
  assert.doesNotMatch(JSON.stringify(h.notices),/private file prompt|fixture-effective|example\.test|sk-do-not-show-this-key|\.env\.json/);
  writeFileSync(path,JSON.stringify({prompt:'private file prompt',duration:6}));
  h.ctx.ui.confirm=async()=>{
    writeFileSync(path,JSON.stringify({prompt:'private file prompt',duration:8}));
    return true;
  };
  await h.run('queue fal-ai/clip --input input.json');
  assert.deepEqual(h.requests,[]);
  assert.match(h.notices.at(-1)!.message,/changed.*no request sent/i);
});

test('changing provider ownership before dispatch blocks paid submissions and even read-only Fal polling',async t=>{
  for(const args of [queue,poll]){
    let owns=true;
    const h=harness(t,hit,async()=>{if(args===poll)owns=false;return key;},{owns:()=>owns});
    h.ctx.ui.confirm=async()=>{owns=false;return true;};
    await h.run(args);
    assert.deepEqual(h.requests,[]);
    assert.deepEqual(h.files(),[]);
  }
});

test('an authenticated media download cannot reuse the key after source ownership or credentials change',async t=>{
  for(const change of ['owner','credential']){
    let owned=true,activeKey=key;
    const h=harness(t,()=>{
      if(change==='owner')owned=false;
      else activeKey='replacement-key';
      return Response.json({id:job,status:'COMPLETED',output:{video:{url:media,format:'mp4'}}});
    },async()=>activeKey,{owns:()=>owned});
    await h.run(poll);
    assert.deepEqual(h.requests.map(r=>r.url),[`${root}/v1/fal/jobs/${job}?result=true`]);
    assert.deepEqual(h.files(),[]);
  }
});

test('paid commands refuse changed, missing or failed credentials after confirmation',async t=>{
  for(const args of [generate,queue,recoverable])for(const replacement of ['rotated-key',undefined,'N/A',new Error('private-resolver')]){
    const h=harness(t,hit);
    h.ctx.ui.confirm=async()=>{
      h.ctx.modelRegistry.getApiKeyForProvider=async()=>{
        if(replacement instanceof Error)throw replacement;
        return replacement;
      };
      return true;
    };
    await h.run(args);
    assert.deepEqual(h.requests,[]);
    assert.deepEqual(h.files(),[]);
    assert.match(h.notices[0].message,/no request sent/i);
    assert.doesNotMatch(JSON.stringify(h.notices),/rotated-key|fixture-effective|private-resolver|private-prompt|vr:/);
    await h.assertTransitionsBlocked(false);
  }
});

for(const change of ['removed','replaced']){
  test(`a provider ${change} before a verified wire session invalidates paid video consent`,async t=>{
    for(const phase of ['initial lookup','confirmation','final lookup'])for(const args of [generate,queue,recoverable]){
      const h=harness(t,hit,async()=>key,{wireSessionId:()=>undefined});
      const replace=()=>{
        const replacement=async()=>assert.fail('Unexpected web search');
        h.ctx.modelRegistry.getProviderWebSearch=()=>change==='removed'?undefined:replacement;
      };
      let approved=false;
      h.ctx.modelRegistry.getApiKeyForProvider=async()=>{
        if(phase===(approved?'final lookup':'initial lookup'))replace();
        return key;
      };
      h.ctx.ui.confirm=async()=>{
        if(phase==='confirmation')replace();
        approved=true;
        return true;
      };
      await h.run(args);
      assert.deepEqual(h.requests,[]);
      assert.deepEqual(h.files(),[]);
      assert.equal(approved,phase!=='initial lookup');
      assert.match(h.notices[0].message,/no request sent/i);
      assert.doesNotMatch(JSON.stringify(h.notices),/fixture-effective|private-prompt|charged|vr:/);
      await h.assertTransitionsBlocked(false);
    }
  });
}

test('shutdown invalidates a pending approval before the host clears its provider',async t=>{
  const h=harness(t,hit,async()=>key,{wireSessionId:()=>undefined});
  h.ctx.ui.confirm=async()=>{await h.shutdown();return true;};
  await h.run(queue);
  assert.deepEqual(h.requests,[]);
  assert.deepEqual(h.notices,[]);
});

test('a same-key replacement cannot inherit an outstanding recovery reference',async t=>{
  const h=harness(t,lost,async()=>key,{wireSessionId:()=>undefined});
  await h.run(recoverable);
  const retry=recoveryCommand(h.notices[0].message);
  const replacement=async()=>assert.fail('Unexpected web search');
  h.ctx.modelRegistry.getProviderWebSearch=()=>replacement;
  h.ctx.ui.confirm=async()=>assert.fail('a different registration cannot offer replay');
  await h.run(retry);
  assert.equal(h.requests.length,1);
  assert.match(h.notices.at(-1)!.message,/unavailable|no request sent/i);
});

test('recovering a terminal Fal receipt emits one opaque card and preserves the billing warning',async t=>{
  const h=harness(t,()=>h.requests.length===1?lost():Response.json({id:job,status:'COMPLETED'},accepted),
    undefined,{cards:'on'});
  await h.run(recoverable);
  assert.deepEqual(h.cards,[]);
  await h.run(recoveryCommand(h.notices[0].message));
  assert.equal(h.requests.length,2);
  assert.deepEqual(h.cards.map(({elapsedMs:_elapsedMs,...card})=>card),[{kind:'falVideo',status:'completed',modelId:endpoint,
    receiptId:credentialDigest(key,config.baseUrl,job).slice(0,12)}]);
  assert.deepEqual(h.progress,[]);
  assert.match(h.notices.at(-1)!.message,/Recovery may have submitted a new paid job/);
  assert.ok(h.notices.at(-1)!.message.includes(`media video poll ${job}`));
});

test('a maximum-length recoverable command can repeat its whole prompt behind a longer handle',async t=>{
  const prefix='queue-recoverable c fal/m ';
  const original='x'.repeat(16_384-prefix.length);
  const h=harness(t,()=>h.requests.length===1?lost():hit());
  await h.run(prefix+original+'x');
  assert.deepEqual(h.requests,[]);
  await h.run(prefix+original);
  assert.equal(h.requests.length,1);
  const retry=recoveryCommand(h.notices.at(-1)!.message,original);
  await h.run(retry+'x');
  assert.equal(h.requests.length,1);
  await h.run(retry);
  assert.equal(h.requests.length,2);
  assert.deepEqual(h.requests[1].body,h.requests[0].body);
  assert.equal(h.marks[1],h.marks[0]);
  assert.ok(h.notices.at(-1)!.message.includes(`/omniroute media video poll ${job} `));
});

test('plain queue, generation and polling never carry a reservation key or pinned connection',async t=>{
  for(const args of [generate,queue,poll]){
    const h=harness(t,()=>args===generate?Response.json({data:[item]}):Response.json({id:job,status:'IN_QUEUE'}));
    await h.run(args);
    if(args!==generate)assert.deepEqual(h.progress,[]);
    assert.deepEqual(h.marks,[null]);
    const {body}=h.requests[0];
    assert.ok(body===undefined || typeof body==='object' && body!==null && !('connection_id' in body));
  }
});

test('a lost queue receipt can be recovered once with the same binding and fresh consent; polling stays manual',async t=>{
  const h=harness(t,()=>h.requests.length===1?lost():hit());
  const dialogs:string[]=[];
  let agree=false;
  h.ctx.ui.confirm=async(title,body)=>{dialogs.push(`${title} ${body}`);return agree;};
  await h.run(recoverable);
  assert.equal(h.requests.length,0);
  assertDeliveryLimits(dialogs[0]);
  assert.match(dialogs[0],/operator/i);
  assert.match(dialogs[0],/idempotency/i);
  assert.match(dialogs[0],/connection/i);
  agree=true;
  await h.run(recoverable);
  assert.equal(h.requests.length,1);
  assert.match(h.notices[0].message,/may have been charged/i);
  const retry=recoveryCommand(h.notices[0].message);
  agree=false;
  await h.run(retry);
  assert.equal(h.requests.length,1);
  assert.match(dialogs.at(-1)!,/charge.*again|second charge/i);
  agree=true;
  await h.run(retry);
  assert.equal(dialogs.length,4);
  assert.deepEqual(h.requests,Array(2).fill({url:`${root}/v1/fal/run`,method:'POST',auth:`Bearer ${key}`,
    body:{endpoint_id:endpoint,connection_id:connection,transport:'queue',input:{prompt}}}));
  assert.match(h.marks[0]!,/^omp-[0-9a-f-]{36}$/);
  assert.equal(h.marks[0],h.marks[1]);
  assert.ok(h.notices.at(-1)!.message.includes(`/omniroute media video poll ${job} `));
  await h.run(retry);
  assert.equal(h.requests.length,2);
  await h.run(poll);
  assert.equal(h.requests[2].method,'GET');
  assert.equal(h.marks[2],null);
  const output=JSON.stringify([...h.notices,...dialogs]);
  assert.doesNotMatch(output,/fixture-effective|private-prompt|private-error|upstream-id/);
  assert.ok(!output.includes(h.marks[0]!));
  assert.deepEqual(h.files(),[]);
});

test('a reservation miss or ignored key can dispatch again; a mismatched reference is not a poll instruction',async t=>{
  for(const original of [lost,()=>{throw new Error(privateDetail);}]){
    const h=harness(t,()=>h.requests.length===1?original():Response.json({id:otherJob,status:'IN_QUEUE'},
      {status:202,headers:{'X-Request-ID':otherJob}}));
    await h.run(recoverable);
    await h.run(recoveryCommand(h.notices[0].message));
    assert.equal(h.requests.length,2);
    const notice=h.notices.at(-1)!;
    assert.equal(notice.type,'warning');
    assert.ok(notice.message.includes(otherJob));
    assert.match(notice.message,/new.*job|charged again/i);
    if(original===lost){
      assert.ok(notice.message.includes(job));
      assert.doesNotMatch(notice.message,/omniroute media video poll/);
    }
    assert.doesNotMatch(notice.message,handlePattern);
  }
});

test('known receipts, conflicting IDs and refused or unsupported connections never authorize a replay',async t=>{
  for(const serve of [hit,()=>Response.json({id:otherJob,status:'IN_QUEUE'},accepted),
    ()=>Response.json({id:job,status:'SUBMISSION_UNKNOWN'},accepted),
    ...[401,403,404,422,429].map(status=>()=>new Response(privateDetail,{status}))]){
    const h=harness(t,serve);
    await h.run(recoverable);
    assert.equal(h.requests.length,1);
    assert.doesNotMatch(h.notices[0].message,handlePattern);
    if(serve===hit)assert.ok(h.notices[0].message.includes(`/omniroute media video poll ${job} `));
    else assert.doesNotMatch(h.notices[0].message,/omniroute media video poll|private-error/);
  }
});

test('a Fal HTTP 400 with a budget lookalike still warns about uncertain submission',async t=>{
  const h=harness(t,()=>Response.json({error:{code:'budget_exceeded',message:`budget_pool_exceeded ${privateDetail}`}},
    {status:400,headers:{'X-Request-ID':job}}));
  await h.run(queue);
  assert.match(h.assertUncertainSubmission(),/HTTP 400/);
});

test('a fresh Fal budget denial is confirmed pre-dispatch, without a recovery offer or upstream details',async t=>{
  for(const [status,code] of [[400,'budget_allowance_exceeded'],[400,'budget_pool_exceeded'],
    [400,'budget_unpriced_usage'],[429,'budget_exceeded']] as const){
    const h=harness(t,()=>Response.json({error:{code,message:privateDetail}},{status,headers:{'X-Request-ID':job}}));
    await h.run(recoverable);
    assert.equal(h.requests.length,1);
    assert.deepEqual(h.files(),[]);
    assert.equal(h.notices[0].type,'error');
    assert.match(h.notices[0].message,/budget/i);
    assert.match(h.notices[0].message,/before dispatch/i);
    assert.doesNotMatch(h.notices[0].message,/unknown|charged|do not resubmit|vr:|private-error|fixture-effective|private-prompt|omniroute media video poll/i);
  }
});

test('a denied Fal recovery does not resolve the original uncertain submission or permit a second recovery',async t=>{
  for(const original of [lost,()=>{throw new Error(privateDetail);}] as const){
    const h=harness(t,()=>h.requests.length===1?original():Response.json({error:{code:'budget_pool_exceeded',message:privateDetail}},
      {status:400,headers:{'X-Request-ID':otherJob}}));
    await h.run(recoverable);
    const retry=recoveryCommand(h.notices[0].message);
    await h.run(retry);
    const notice=h.notices[1];
    assert.equal(notice.type,'warning');
    assert.match(notice.message,/budget/i);
    assert.match(notice.message,/original.*(?:unknown|uncertain)/i);
    assert.match(notice.message,/may have been charged.*do not resubmit/i);
    if(original===lost)assert.ok(notice.message.includes(job));
    assert.ok(!notice.message.includes(otherJob));
    assert.doesNotMatch(notice.message,/may have submitted a new|vr:|private-error|omniroute media video poll/i);
    await h.run(retry);
    assert.equal(h.requests.length,2);
  }
});

test('a recovery authorization denial preserves both the permission diagnostic and the original uncertainty',async t=>{
  const h=harness(t,()=>h.requests.length===1?lost():new Response(privateDetail,{status:403}));
  await h.run(recoverable);
  const retry=recoveryCommand(h.notices[0].message);
  await h.run(retry);
  const notice=h.notices[1];
  assert.equal(notice.type,'warning');
  assert.match(notice.message,/denied.*HTTP 403.*check.*permissions/i);
  assert.match(notice.message,/original.*unknown.*may have been charged.*do not resubmit/i);
  assert.ok(notice.message.includes(job));
  assert.doesNotMatch(notice.message,/private-error|vr:|omniroute media video poll/i);
  await h.run(retry);
  assert.equal(h.requests.length,2);
});

test('ambiguous receipt loss allows one confirmed replay, never an automatic or third submission',async t=>{
  for(const first of [()=>new Response(null,{status:408}),()=>new Response('{',{status:202}),
    ()=>new Response(null,{status:400,headers:{'X-Request-ID':job}})]){
    const h=harness(t,()=>h.requests.length===1?first():new Response(privateDetail,{status:400,headers:{'X-Request-ID':otherJob}}));
    await h.run(recoverable);
    const retry=recoveryCommand(h.notices[0].message);
    assert.equal(h.requests.length,1);
    await h.run(retry);
    assert.match(h.notices[1].message,/unknown/i);
    assert.doesNotMatch(h.notices[1].message,/vr:|omniroute media video poll|private-error/);
    await h.run(retry);
    assert.equal(h.requests.length,2);
  }
});

test('a reflected idempotency key cannot become a receipt or be disclosed after a failed recovery',async t=>{
  const h=harness(t,()=>{
    const mark=h.marks.at(-1)!;
    return Response.json({id:mark.slice(4),status:'IN_QUEUE'},{status:202,headers:{'X-Request-ID':mark}});
  });
  await h.run(recoverable);
  const retry=recoveryCommand(h.notices[0].message);
  await h.run(retry);
  await h.run(retry);
  assert.equal(h.requests.length,2);
  assert.doesNotMatch(JSON.stringify(h.notices),/omp-|omniroute media video poll/);
  assert.ok(!JSON.stringify(h.notices).includes(h.marks[0]!.slice(4)));
  assert.doesNotMatch(h.notices[1].message,handlePattern);
});

test('recovery is unavailable to headless clients and other registrations, credentials, sessions, roots or inputs',async t=>{
  let activeKey=key,wire='pin';
  const h=harness(t,lost,async()=>activeKey,{wireSessionId:()=>wire});
  await h.run(recoverable);
  const retry=recoveryCommand(h.notices[0].message);
  const other=harness(t,lost);
  await other.run(retry);
  assert.equal(other.requests.length,0);
  h.ctx.ui.confirm=async()=>assert.fail('invalid recovery reached confirmation');
  for(const mode of ['rpc','json','print'] as const){
    h.ctx.mode=mode;
    await h.run(recoverable);await h.run(retry);
    assert.match(h.notices.at(-1)!.message,/TUI/);
  }
  h.ctx.mode='tui';
  await h.run(retry,false);
  await h.run(retry+' changed');
  await h.run(`poll ${retry.split(' ')[1]} clip.mp4`);
  activeKey='another-key';await h.run(retry);activeKey=key;
  wire='other';await h.run(retry);wire='pin';
  const before=h.settings.baseUrl;
  h.settings.baseUrl='https://other.invalid/v1';await h.run(retry);h.settings.baseUrl=before;
  h.ctx.sessionManager.getSessionId=()=>'other-session';await h.run(retry);
  assert.equal(h.requests.length,1);
});

test('expiry and credential rotation while a recovery confirmation is open prevent dispatch',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000});
  for(const change of ['expire','rotate','switch']){
    let activeKey=key;
    const h=harness(t,lost,async()=>activeKey);
    await h.run(recoverable);
    let confirmations=0;
    h.ctx.ui.confirm=async()=>{
      confirmations++;
      if(change==='expire')t.mock.timers.tick(600_000);
      if(change==='rotate')activeKey='new-key';
      if(change==='switch')await h.transitionBlocked(transitions[0]);
      return true;
    };
    await h.run(recoveryCommand(h.notices[0].message));
    assert.equal(confirmations,1);
    assert.equal(h.requests.length,1);
  }
});

test('independent submissions get distinct keys and a bounded reference can be claimed only once',{timeout:3000},async t=>{
  const h=harness(t,lost);
  for(let i=0;i<17;i++)await h.run(recoverable);
  assert.equal(new Set(h.marks).size,17);
  const first=recoveryCommand(h.notices[0].message),last=recoveryCommand(h.notices[16].message);
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<boolean>();
  h.ctx.ui.confirm=async()=>assert.fail('an evicted reference reached confirmation');
  await h.run(first);
  h.ctx.ui.confirm=async()=>{entered.resolve();return release.promise;};
  const pending=h.run(last);
  await Promise.race([entered.promise,pending.then(()=>assert.fail('confirmation expected'))]);
  h.ctx.ui.confirm=async()=>assert.fail('a concurrent recovery reached confirmation');
  try{await h.run(last);}finally{release.resolve(true);await pending;}
  assert.equal(h.requests.length,18);
  assert.equal(h.marks[17],h.marks[16]);
});

test('video bridge drilldown inspects frames with 32 MiB ceiling, variant/page/durationSeconds/hasMore metadata, and removed-aware delete',async t=>{
  const v1Handle=`v1.${'A'.repeat(43)}`;
  const hexHandle='a'.repeat(64);
  let deleteRemoved=1;
  let responseMode:'normal'|'large6m'|'over32m'='normal';
  const h=harness(t,init=>{
    if(init?.method==='DELETE')return Response.json({removed:deleteRemoved});
    if(responseMode==='over32m')return new Response('{}',{headers:{'content-length':String(32*1024*1024+1)}});
    if(responseMode==='large6m'){
      return Response.json({
        frames:[{timestampSeconds:4.2,width:1280,height:720,dataUri:`data:image/jpeg;base64,${'A'.repeat(6*1024*1024)}`}],
        durationSeconds:45.5,
        page:1,
        variant:'detail',
        hasMore:false,
      });
    }
    return Response.json({
      frames:[{timestampSeconds:2.5,width:640,height:360,caption:'Opening scene'}],
      durationSeconds:18.5,
      page:0,
      variant:'detail',
      hasMore:true,
    });
  });

  // Accepts --variant and 0-indexed --page 0, displaying durationSeconds, page, variant, hasMore and suggesting --page 1 next
  await h.run(`drilldown ${v1Handle} --variant detail --start 1 --end 5 --limit 4 --page 0`);
  assert.equal(h.requests.length,1);
  assert.equal(h.requests[0].method,'GET');
  assert.match(h.requests[0].url,/\/v1\/video-bridge\/drilldown\?/);
  assert.match(h.requests[0].url,new RegExp(`handle=${v1Handle}`));
  assert.match(h.requests[0].url,/variant=detail/);
  assert.doesNotMatch(h.requests[0].url,/tier=/);
  assert.match(h.requests[0].url,/page=0/);
  const report1=JSON.parse(h.notices.at(-1)!.message) as OperationReport;
  assert.deepEqual(report1.rows,[{cells:['2.5s','Opening scene']}]);
  const notes1=report1.notes?.join(' ')??'';
  assert.match(notes1,/variant: detail/);
  assert.match(notes1,/page: 0/);
  assert.match(notes1,/duration: 18\.5s/);
  assert.match(notes1,/hasMore: yes/);
  assert.doesNotMatch(notes1,/Total frames:/);
  assert.ok(report1.notes?.some(n=>n.includes('pass --page 1.')));

  // Accepts --tier CLI alias and forwards as variant on the wire; default page 0 suggests --page 1
  await h.run(`drilldown ${hexHandle} --tier preview`);
  assert.equal(h.requests.length,2);
  assert.match(h.requests[1].url,new RegExp(`handle=${hexHandle}`));
  assert.match(h.requests[1].url,/variant=preview/);
  assert.doesNotMatch(h.requests[1].url,/tier=/);
  const report2=JSON.parse(h.notices.at(-1)!.message) as OperationReport;
  assert.ok(report2.notes?.some(n=>n.includes('pass --page 1.')));

  // Accepts >5 MiB (6 MiB) detail drill-down payloads up to OmniRoute's 32 MiB ceiling without leaking dataUri
  responseMode='large6m';
  await h.run(`drilldown ${v1Handle} --variant detail --page 1`);
  const reportLarge=JSON.parse(h.notices.at(-1)!.message) as OperationReport;
  assert.deepEqual(reportLarge.rows,[{cells:['4.2s','1280×720']}]);
  const notesLarge=reportLarge.notes?.join(' ')??'';
  assert.match(notesLarge,/duration: 45\.5s/);
  assert.match(notesLarge,/page: 1/);
  assert.match(notesLarge,/hasMore: no/);
  assert.doesNotMatch(notesLarge,/pass --page/);
  assert.doesNotMatch(h.notices.at(-1)!.message,/data:image\/jpeg/);

  // Still rejects >32 MiB payloads
  responseMode='over32m';
  await h.run(`drilldown ${v1Handle} --variant detail`);
  assert.equal(h.notices.at(-1)!.type,'warning');
  assert.match(h.notices.at(-1)!.message,/inspection failed/i);
  responseMode='normal';

  // Rejects invalid handles and start >= end before sending any request
  for(const bad of [
    'drilldown vb_handle_123',
    `drilldown ${v1Handle} --start 5 --end 5`,
    `drilldown ${v1Handle} --start 6 --end 5`,
    `drilldown ${v1Handle} --variant detail --tier preview`,
  ]){
    const before=h.requests.length;
    await h.run(bad);
    assert.equal(h.requests.length,before,bad);
    assert.equal(h.notices.at(-1)!.type,'warning',bad);
  }

  // DELETE reports deleted when removed > 0, and not-found/expired when removed === 0
  await h.run(`drilldown delete ${v1Handle}`);
  assert.equal(h.requests.at(-1)!.method,'DELETE');
  assert.match(h.requests.at(-1)!.url,new RegExp(`handle=${v1Handle}`));
  assert.equal(h.notices.at(-1)!.type,'info');
  assert.match(h.notices.at(-1)!.message,/deleted/i);

  deleteRemoved=0;
  await h.run(`drilldown delete ${v1Handle}`);
  assert.equal(h.notices.at(-1)!.type,'warning');
  assert.match(h.notices.at(-1)!.message,/not found|expired/i);
});

test('foreground video command reads live provider.state.config.noLog instead of launch config',async t=>{
  const h=harness(t,()=>Response.json({data:[item]}),undefined,{cards:'on',noLog:true});
  assert.equal(h.settings.noLog,true);
  // Replace provider.state.config immutably as /omniroute setup controls no-log off does
  h.provider.state.config={...h.settings,noLog:false};
  await h.run(generate);
  assert.equal(h.cards.length,1);
  assert.equal(h.cards[0].kind,'video');
  assert.equal(h.cards[0].path,'./clip.mp4');
});

test('pixelrouter and imagineart video models display the URL-only delivery warning before confirmation',async t=>{
  for(const id of ['pixelrouter/auto-video','imagineart/happy-wan']){
    const confirmations:string[]=[];
    const h=harness(t,()=>Response.json({data:[item]}),undefined,{
      catalog:()=>mapCatalog({data:[{id,owned_by:id.split('/')[0],type:'video'}]},config),
    });
    h.ctx.ui.confirm=async(_title:string,detail:string)=>{confirmations.push(detail);return false;};
    await h.run(`generate ${id} clip.mp4 A short clip`);
    assert.equal(h.requests.length,0);
    assert.match(confirmations[0]??'',/returns an MP4 download URL, not inline video/i,id);
  }
});
