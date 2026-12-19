import test from 'node:test';
import assert from 'node:assert/strict';
import type {ExtensionAPI,ExtensionCommandContext} from '@oh-my-pi/pi-coding-agent';
import {readConfig} from '../src/catalog.ts';
import {createCommandRouter} from '../src/command-router.ts';
import {registerDiagnosticCommands} from '../src/commands.ts';
import type {Registration} from '../src/registration.ts';
import {parseMessageArgs} from '../src/session-query.ts';
import {mapTranscript} from '../src/sessions.ts';
import {sessionTag} from '../src/telemetry.ts';

const usage='Usage: /omniroute usage sessions messages <session-id|current> [--limit 1-100] [--cursor n] [--order asc|desc]';
const refusal='Session transcripts are shown only in the interactive OMP terminal. No request sent.';
const unopened='The transcript viewer could not be opened. Nothing was requested or saved.';
const key='fixture-effective',envKey='fixture-environment';
const env={OMNIROUTE_BASE_URL:`https://${envKey}.example.test/proxy/v1`,OMNIROUTE_API_KEY:envKey};
const config=readConfig(env);
const invalid=['','current extra','current --limit 0','current --limit 101','current --limit 1.5',
  'current --cursor 0','current --cursor -1','current --cursor x','current --cursor 9007199254740992',
  'current --order up','current --limit 2 --limit=3','current --limit','current --limit=',
  '..','.','a/b','as_\u001babc','\tas_abc','as_abc'+' '.repeat(512)];

function fixture(serve:(url:URL)=>Response|Promise<Response>=()=>assert.fail('Unexpected request')){
  let command!:Parameters<ExtensionAPI['registerCommand']>[1];
  const pi={registerCommand:(_name:string,route:typeof command)=>{command=route;}} as unknown as ExtensionAPI;
  const confirmations:{title:string;body:string;options:{signal:AbortSignal;timeout:number;initialIndex:number}}[]=[];
  const notices:{data:unknown;type?:string}[]=[],requests:{url:URL;method:string;authorization:string|null}[]=[];
  const lookups:(string|undefined)[]=[];
  const state={key,session:'local-transcript',wire:'wire-thread',branch:0,
    approve:():boolean|Promise<boolean>=>false,owned:true};
  const manager={getSessionId:()=>state.session,get branchNavigationRevision(){return state.branch;}};
  const host=()=>({sessionManager:manager,modelRegistry:{getApiKeyForProvider:async(_provider:string,id?:string)=>{
    lookups.push(id);return state.key;
  }},hasUI:true,mode:'tui',ui:{
    confirm:async(title:string,body:string,options:(typeof confirmations)[number]['options'])=>{
      confirmations.push({title,body,options});return state.approve();
    },
    custom:async()=>{},
  }});
  const ctx=host();
  const provider={state:{config},wireSessionId:()=>state.wire,ownsSource:()=>state.owned} as unknown as Registration;
  registerDiagnosticCommands(createCommandRouter(pi),config,async(input,init)=>{
    const url=new URL(String(input));
    requests.push({url,method:init?.method??'GET',authorization:new Headers(init?.headers).get('authorization')});
    return serve(url);
  },env,(_ctx,data,type)=>notices.push({data,type}),()=>{},undefined,provider);
  const run=(args:string,override:object={})=>command.handler(`usage sessions messages${args?' '+args:''}`,
    {...ctx,...override} as unknown as ExtensionCommandContext);
  const complete=(prefix:string)=>command.getArgumentCompletions?.(prefix)?.map(item=>item.value);
  return {ctx,state,run,complete,notices,requests,confirmations,lookups};
}

test('stored tool details cannot turn into transcript labels',()=>{
  const payload={sessionId:'as_abc',capturing:true,nextCursor:null,messages:[{
    id:1,sessionId:'as_abc',user:'Question',assistant:'Reply',success:true,truncated:false,
    tools:['read',{id:'call_private',type:'function',function:{name:'private-param-tool',
      arguments:JSON.stringify({nested:{text:'private argument'}})}},
    `/tmp/private-file`, 'x'.repeat(80),...Array.from({length:16},(_,i)=>`tool_${i}`),'past-limit'],
  }]};
  const page=mapTranscript(payload,'as_abc',{},[key,envKey]);
  assert.deepEqual(page.turns.map(turn=>turn.tools),[['read','x'.repeat(60),...Array.from({length:16},(_,i)=>`tool_${i}`)]]);
  assert.doesNotMatch(JSON.stringify(page),/call_private|private-param-tool|private argument|private-file|past-limit/);
});

test('transcript arguments accept bounded limits, safe cursors and both option separators',()=>{
  assert.deepEqual(parseMessageArgs('current'),{target:'current',query:{}});
  assert.deepEqual(parseMessageArgs('as_abc --limit 100 --cursor 9 --order desc'),{target:'as_abc',query:{limit:100,cursor:9,order:'desc'}});
  assert.deepEqual(parseMessageArgs('current --limit=5 --order=asc'),{target:'current',query:{limit:5,order:'asc'}});
  for(const args of invalid)assert.throws(()=>parseMessageArgs(args),{message:usage},JSON.stringify(args));
});

test('invalid transcript commands warn without resolving auth or making the old metadata request',async()=>{
  const f=fixture();
  for(const args of invalid){
    await f.run(args);
    assert.deepEqual(f.notices.splice(0),[{data:usage,type:'warning'}],JSON.stringify(args));
  }
  assert.deepEqual(f.lookups,[]);
  assert.deepEqual(f.confirmations,[]);
  assert.deepEqual(f.requests,[]);
});

test('transcripts refuse nonterminal, subagent and unsupported UI before resolving auth',async()=>{
  const f=fixture();
  const variants:object[]=[{mode:'print'},{mode:'rpc'},{mode:'json'},{hasUI:false},{agent:{kind:'sub'}},
    {ui:{confirm:f.ctx.ui.confirm}},{ui:{custom:f.ctx.ui.custom}}];
  if(!process.versions.bun)variants.push({});
  for(const variant of variants){
    await f.run('as_abc',variant);
    assert.deepEqual(f.notices.splice(0),[{data:refusal,type:'warning'}]);
  }
  assert.deepEqual(f.lookups,[]);
  assert.deepEqual(f.confirmations,[]);
  assert.deepEqual(f.requests,[]);
});

test('transcript completion stays in the sessions leaf and offers only relevant values',()=>{
  const f=fixture();
  for(const [prefix,expected] of [
    ['m','messages'],['messages cur','messages current'],
    ['messages current --o','messages current --order'],['messages current --order a','messages current --order asc'],
    ['messages as_abc --limit=5 --o','messages as_abc --limit=5 --order'],
  ])assert.deepEqual(f.complete('usage sessions '+prefix),['usage sessions '+expected]);
  assert.deepEqual(f.complete('usage sessions messages current --limit 5 --'),[
    'usage sessions messages current --limit 5 --cursor','usage sessions messages current --limit 5 --order',
  ]);
  assert.deepEqual(f.lookups,[]);
  assert.deepEqual(f.requests,[]);
});

test('explicit transcript consent stays local and never discloses credentials or probes the metadata route',{skip:!process.versions.bun},async()=>{
  const f=fixture();
  const cancelled={data:'Transcript request cancelled. No request sent.',type:'info'};
  await f.run('as_abc --limit=2');
  assert.deepEqual(f.notices.splice(0),[cancelled]);
  const [consent]=f.confirmations;
  assert.equal(consent.title,'Show conversation text from the gateway?');
  assert.match(consent.body,/up to 2 stored turns \(prompt and reply text\) of gateway session as_abc/);
  assert.match(consent.body,/not saved, shared with collaboration guests, sent to the model/);
  assert.doesNotMatch(consent.body,/fixture-environment|fixture-effective/);
  assert.equal(consent.options.initialIndex,1);
  assert.equal(consent.options.timeout,60_000);
  assert.deepEqual(f.requests,[]);
  for(const secret of [key,envKey]){
    await f.run('as_'+secret);
    assert.equal(f.confirmations.length,1);
    assert.equal(f.notices.length,1);
    assert.doesNotMatch(JSON.stringify(f.notices.splice(0)),/fixture-environment|fixture-effective/);
  }
  assert.deepEqual(f.requests,[]);
});

test('current transcript binds a unique gateway session to the captured wire tag before asking for text',{skip:!process.versions.bun},async()=>{
  for(const total of [1,2]){
    const f=fixture(url=>{
      assert.equal(url.pathname,'/proxy/v1/me/sessions');
      return Response.json({total,limit:1,offset:0,sessions:[{id:'as_abc',clientSessionId:sessionTag('wire-thread')}]});
    });
    await f.run('current');
    assert.deepEqual(f.requests.map(({url,method,authorization})=>[url.search,method,authorization]),[
      [`?clientSessionId=${sessionTag('wire-thread')}&limit=1`,'GET',`Bearer ${key}`],
    ]);
    assert.deepEqual(f.lookups,['wire-thread']);
    if(total===1){
      assert.match(f.confirmations[0].body,/the current OMP session/);
      assert.doesNotMatch(f.confirmations[0].body,/local-transcript|wire-thread|as_abc/);
    }else{
      assert.deepEqual(f.confirmations,[]);
      assert.match(String(f.notices[0]?.data),/Cannot resolve a unique gateway session/);
    }
  }
});

test('key change during consent, stale branch and confirmation failure never open a viewer',{skip:!process.versions.bun},async()=>{
  for(const scenario of ['key','branch','throw']){
    const f=fixture();
    let opens=0;
    f.ctx.ui.custom=async()=>{opens++;};
    f.state.approve=()=>{
      if(scenario==='key')f.state.key='replacement-key';
      else if(scenario==='branch')f.state.branch++;
      else throw new Error('private confirmation error');
      return true;
    };
    await f.run('as_abc');
    assert.deepEqual(f.requests,[]);
    assert.equal(opens,0);
    if(scenario==='key')assert.deepEqual(f.notices,[{data:'Approval no longer matches the active OmniRoute session or has timed out. No request sent.',type:'warning'}]);
    else if(scenario==='branch')assert.deepEqual(f.notices,[]);
    else assert.deepEqual(f.notices,[{data:'Confirmation unavailable. No request sent.',type:'warning'}]);
  }
});

test('an unmounted transcript viewer reports no request and rejects a late host mount',{skip:!process.versions.bun},async()=>{
  const f=fixture();
  f.state.approve=()=>true;
  let factory!:(ui:{size:()=>{rows:number;columns:number}},theme:unknown,keys:unknown,done:()=>void)=>Promise<unknown>;
  let viewerSignal!:AbortSignal;
  const custom=async(mount:typeof factory,options:{overlay:boolean;signal:AbortSignal})=>{
    assert.equal(options.overlay,true);
    assert.deepEqual(f.requests,[]);
    factory=mount;viewerSignal=options.signal;
  };
  await f.run('as_abc',{ui:{...f.ctx.ui,custom}});
  assert.deepEqual(f.notices,[{data:unopened,type:'warning'}]);
  assert.ok(viewerSignal.aborted);
  let closed=false;
  const root=await factory({size:()=>({rows:24,columns:80})},undefined,undefined,()=>{closed=true;});
  assert.equal(root,undefined);
  assert.equal(closed,true);
  assert.deepEqual(f.requests,[]);
});

test('a newer transcript command aborts the former approval before it can retrieve text',{skip:!process.versions.bun},async()=>{
  const f=fixture();
  const first=Promise.withResolvers<boolean>(),started=Promise.withResolvers<void>();
  f.state.approve=()=>{started.resolve();return first.promise;};
  const pending=f.run('as_old');
  await started.promise;
  f.state.approve=()=>false;
  await f.run('as_new');
  assert.ok(f.confirmations[0].options.signal.aborted);
  first.resolve(true);
  await pending;
  assert.deepEqual(f.notices,[{data:'Transcript request cancelled. No request sent.',type:'info'}]);
  assert.deepEqual(f.requests,[]);
});
