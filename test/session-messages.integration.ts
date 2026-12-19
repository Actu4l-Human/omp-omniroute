import {expect,test} from 'bun:test';
import assert from 'node:assert/strict';
import {setImmediate} from 'node:timers/promises';
import {createTestTerminal,type TestTerminal} from '@oh-my-pi/pi-tui/testing/terminal';
import type {UiNode} from '@oh-my-pi/pi-tui';
import type {ExtensionAPI} from '@oh-my-pi/pi-coding-agent';
import {readConfig} from '../src/catalog.ts';
import {createCommandRouter} from '../src/command-router.ts';
import {registerDiagnosticCommands} from '../src/commands.ts';
import {RequestHistory} from '../src/history.ts';
import type {Registration} from '../src/registration.ts';
import {sessionTag} from '../src/telemetry.ts';
import {envKey,key,transcriptFixture} from './fixture-transcript.ts';

const env={OMNIROUTE_BASE_URL:'http://127.0.0.1:20128/tenant/v1',OMNIROUTE_API_KEY:'fixture-env-key'};
const route='/tenant/v1/me/sessions/as_abc/messages';
const privateText=['P1 user message','P1 assistant reply','P2 user message','P2 assistant reply'];
const expectedRequests=[`GET ${route}?limit=2&order=desc`,`GET ${route}?limit=2&cursor=5&order=desc`];
const size=()=>({columns:104,rows:32});

function turn(id:number,user:string,assistant:string){
  return {id,sessionId:'as_abc',apiKeyId:'do-not-render-key-id',timestamp:'2026-01-02T03:04:05Z',
    provider:'codex',model:'gpt-fixture',success:true,user,assistant,tools:[],truncated:false};
}
function page(cursor:string|null){
  return Response.json({sessionId:'as_abc',capturing:true,
    messages:cursor===null?[turn(5,privateText[0],privateText[1])]:[turn(4,privateText[2],privateText[3])],
    nextCursor:cursor===null?5:null});
}
interface Viewer {
  term:TestTerminal;screen:()=>string;rotate:()=>void;
  requests:string[];closed:Promise<void>;signal:AbortSignal;
}
async function runViewer(options:{
  approved?:boolean;mount?:boolean;
  respond?:(cursor:string|null,signal:AbortSignal)=>Response|Promise<Response>;
  exercise?:(viewer:Viewer)=>Promise<void>;
}={}){
  type Handler=Parameters<ExtensionAPI['registerCommand']>[1]['handler'];
  const commands=new Map<string,Handler>(),requests:string[]=[],notices:unknown[][]=[],forbidden:unknown[][]=[];
  const confirmations:{title:string;message:string;requests:string[]}[]=[];
  const deny=(name:string)=>(...args:unknown[])=>{forbidden.push([name,...args]);throw new Error(`Unexpected ${name}`);};
  const pi={registerCommand:(name:string,entry:Parameters<ExtensionAPI['registerCommand']>[1])=>{commands.set(name,entry.handler);},
    appendEntry:deny('appendEntry'),sendMessage:deny('sendMessage')} as unknown as ExtensionAPI;
  const config=readConfig(env),inspection=new RequestHistory().bind('omp-session','main');
  const provider={state:{config},inspection,wireSessionId:()=> 'wire-session',ownsSource:()=>true} as unknown as Registration;
  let key='fixture-effective-key',customCalls=0,exerciseError:unknown;
  const fetchImpl=(async(input:URL|string,init:RequestInit)=>{
    const url=new URL(input);
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer fixture-effective-key');
    requests.push(`${init.method} ${url.pathname}${url.search}`);
    expect(url.pathname).toBe(route);
    return options.respond?options.respond(url.searchParams.get('cursor'),init.signal!):page(url.searchParams.get('cursor'));
  }) as typeof fetch;
  const ui={
    notify:(...args:unknown[])=>{notices.push(args);},select:deny('select'),approve:deny('approve'),input:deny('input'),editor:deny('editor'),
    setStatus:deny('setStatus'),setWidget:deny('setWidget'),setEditorText:deny('setEditorText'),
    confirm:async(title:string,message:string)=>{confirmations.push({title,message,requests:[...requests]});return options.approved??true;},
    custom:async(factory:(ui:{size:typeof size},theme:undefined,keys:undefined,done:()=>void)=>Promise<UiNode>,
      custom:{overlay?:boolean;signal:AbortSignal})=>{
      customCalls++;
      if(options.mount===false)return;
      expect(custom.overlay).toBe(true);
      const {signal}=custom,{promise:closed,resolve:done}=Promise.withResolvers<void>();
      signal.addEventListener('abort',done,{once:true});
      const root=await factory({size},undefined,undefined,done);
      const term=createTestTerminal(()=>({layer:root}),size());
      const screen=()=>{term.render();return term.screen().join('\n');};
      try{
        term.focus(root);screen();
        await setImmediate();
        await options.exercise?.({term,screen,rotate:()=>{key='replacement-key';},requests,closed,signal});
        await closed;
      }catch(error){exerciseError=error;throw error;}
      finally{signal.removeEventListener('abort',done);term.dispose();}
    },
  };
  registerDiagnosticCommands(createCommandRouter(pi),config,fetchImpl,env,(_ctx,msg,type)=>ui.notify(msg,type),()=>{},undefined,provider);
  const ctx={hasUI:true,mode:'tui',sessionManager:{getSessionId:()=> 'omp-session'},
    modelRegistry:{getApiKeyForProvider:async()=>key},ui} as unknown as Parameters<Handler>[1];
  await commands.get('omniroute')!('usage sessions messages as_abc --limit 2 --order desc',ctx);
  if(exerciseError)throw exerciseError;
  expect(forbidden).toEqual([]);
  expect(inspection.select('current')).toEqual([]);
  const outsideViewer=JSON.stringify({confirmations,notices,forbidden});
  for(const text of privateText)expect(outsideViewer).not.toContain(text);
  return {requests,notices,confirmations,customCalls};
}

test('explicit transcript consent stays local and never discloses credentials or probes the metadata route',async()=>{
  const f=transcriptFixture();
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

test('current transcript binds a unique gateway session to the captured wire tag before asking for text',async()=>{
  for(const total of [1,2]){
    const f=transcriptFixture(url=>{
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

test('key or source change during consent, stale branch and confirmation failure never open a viewer',async()=>{
  for(const scenario of ['key','source','branch','throw']){
    const f=transcriptFixture();
    let opens=0;
    f.ctx.ui.custom=async()=>{opens++;};
    f.state.approve=()=>{
      if(scenario==='key')f.state.key='replacement-key';
      else if(scenario==='source')f.state.source={};
      else if(scenario==='branch')f.state.branch++;
      else throw new Error('private confirmation error');
      return true;
    };
    await f.run('as_abc');
    assert.deepEqual(f.requests,[]);
    assert.equal(opens,0);
    if(scenario==='key')assert.deepEqual(f.notices,[{data:'Approval no longer matches the active OmniRoute session or has timed out. No request sent.',type:'warning'}]);
    else if(scenario==='branch'||scenario==='source')assert.deepEqual(f.notices,[]);
    else assert.deepEqual(f.notices,[{data:'Confirmation unavailable. No request sent.',type:'warning'}]);
  }
});

test('an unmounted transcript viewer reports no request and rejects a late host mount',async()=>{
  const f=transcriptFixture();
  f.state.approve=()=>true;
  let factory!:(ui:{size:()=>{rows:number;columns:number}},theme:unknown,keys:unknown,done:()=>void)=>Promise<unknown>;
  let viewerSignal!:AbortSignal;
  const custom=async(mount:typeof factory,options:{overlay:boolean;signal:AbortSignal})=>{
    assert.equal(options.overlay,true);
    assert.deepEqual(f.requests,[]);
    factory=mount;viewerSignal=options.signal;
  };
  await f.run('as_abc',{ui:{...f.ctx.ui,custom}});
  assert.deepEqual(f.notices,[{data:'The transcript viewer could not be opened. Nothing was requested or saved.',type:'warning'}]);
  assert.ok(viewerSignal.aborted);
  let closed=false;
  const root=await factory({size:()=>({rows:24,columns:80})},undefined,undefined,()=>{closed=true;});
  assert.equal(root,undefined);
  assert.equal(closed,true);
  assert.deepEqual(f.requests,[]);
});

test('a newer transcript command aborts the former approval before it can retrieve text',async()=>{
  const f=transcriptFixture();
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

test('session transcripts require one confirmation and page privately, with cached Back and Next',async()=>{
  const {confirmations,notices,requests}=await runViewer({exercise:async({term,screen,requests})=>{
    expect(screen()).toContain('Session transcript · local only');
    expect(screen()).toContain(privateText[0]);expect(screen()).toContain(privateText[1]);
    expect(screen()).not.toContain('do-not-render-key-id');
    expect(requests).toEqual(expectedRequests.slice(0,1));
    term.press('n');term.press('n');await setImmediate();
    expect(requests).toEqual(expectedRequests);
    expect(screen()).toContain(privateText[2]);expect(screen()).toContain(privateText[3]);
    expect(screen()).not.toContain(privateText[0]);
    term.press('b');expect(screen()).toContain(privateText[0]);
    term.press('right');expect(screen()).toContain(privateText[2]);
    expect(requests).toEqual(expectedRequests);
    term.press('escape');expect(screen()).not.toContain(privateText[2]);
  }});
  expect(confirmations).toHaveLength(1);
  expect(confirmations[0].requests).toEqual([]);
  expect(confirmations[0].message).toMatch(/prompt and reply text/);
  expect(confirmations[0].message).toMatch(/not saved/);
  expect(requests).toEqual(expectedRequests);expect(notices).toEqual([]);
});

test('the private viewer renders bounded tool labels without exposing or replaying stored tool calls',async()=>{
  const storedArgument='nested private tool instruction';
  const storedCall={id:'call_private',type:'function',function:{name:'private_function_name',
    arguments:JSON.stringify({request:{content:storedArgument}})}};
  const {requests,notices,confirmations}=await runViewer({
    respond:()=>Response.json({sessionId:'as_abc',capturing:true,nextCursor:null,
      messages:[{...turn(5,privateText[0],privateText[1]),tools:['read',storedCall]}]}),
    exercise:async({term,screen})=>{
      const text=screen();
      expect(text).toContain(privateText[1]);
      expect(text).toContain('Tools: read');
      expect(text).not.toMatch(/call_private|private_function_name|nested private tool instruction/);
      term.press('escape');
    },
  });
  expect(requests).toEqual(expectedRequests.slice(0,1));
  expect(notices).toEqual([]);
  expect(JSON.stringify(confirmations)).not.toMatch(/call_private|private_function_name|nested private tool instruction/);
});

test('transcripts scroll long turns and stop paging at ten cached pages',async()=>{
  const end='Final line of a long reply';
  const {requests,notices}=await runViewer({
    respond:cursor=>{
      const id=cursor===null?20:Number(cursor)-1;
      return Response.json({sessionId:'as_abc',capturing:true,nextCursor:id,
        messages:[turn(id,`Question ${id}`,id===20?'line\n'.repeat(45)+end:`Reply ${id}`)]});
    },
    exercise:async({term,screen,requests})=>{
      expect(screen()).toContain('Question 20');expect(screen()).not.toContain(end);
      term.press('end');expect(screen()).toContain(end);
      term.press('home');expect(screen()).toContain('Question 20');
      for(let i=19;i>=11;i--){
        term.press('n');await setImmediate();
        expect(screen()).toContain(`Question ${i}`);
      }
      term.press('n');await setImmediate();
      expect(screen()).toContain('Page limit reached.');expect(screen()).toContain('--cursor 11');
      term.press('b');expect(screen()).toContain('Question 12');
      expect(requests).toHaveLength(10);
      term.press('escape');
    },
  });
  expect(requests.at(-1)).toBe(`GET ${route}?limit=2&cursor=12&order=desc`);expect(notices).toEqual([]);
});

test('declining session transcript approval never opens the overlay or fetches turns',async()=>{
  const {requests,notices,confirmations,customCalls}=await runViewer({approved:false});
  expect(confirmations).toHaveLength(1);expect(customCalls).toBe(0);expect(requests).toEqual([]);
  expect(notices).toEqual([['Transcript request cancelled. No request sent.','info']]);
});

test('the private overlay explains disabled capture and still shows retained turns',async()=>{
  const {requests,notices}=await runViewer({
    respond:()=>Response.json({sessionId:'as_abc',capturing:false,messages:[turn(5,privateText[0],privateText[1])],nextCursor:null}),
    exercise:async({term,screen})=>{
      expect(screen()).toContain('Capture of conversation text is disabled');
      expect(screen()).toContain(privateText[0]);
      term.press('q');
    },
  });
  expect(requests).toEqual(expectedRequests.slice(0,1));expect(notices).toEqual([]);
});

test('credential rotation between pages closes the private overlay without requesting more turns',async()=>{
  const {requests,notices}=await runViewer({exercise:async({term,screen,rotate,closed,signal})=>{
    expect(screen()).toContain(privateText[0]);
    rotate();term.press('n');await setImmediate();
    expect(signal.aborted).toBe(true);await closed;
    expect(screen()).not.toContain(privateText[0]);
  }});
  expect(requests).toEqual(expectedRequests.slice(0,1));
  expect(notices).toEqual([['omniroute credentials changed. Transcript closed.','warning']]);
});

test('a custom UI that does not mount cannot cause a transcript to be fetched',async()=>{
  const {requests,notices,customCalls}=await runViewer({mount:false});
  expect(customCalls).toBe(1);expect(requests).toEqual([]);
  expect(notices).toEqual([['The transcript viewer could not be opened. Nothing was requested or saved.','warning']]);
});

test('the viewer keeps a failed page private and can go back without refetching',async()=>{
  const upstreamError='private gateway error text';
  const {requests,notices}=await runViewer({
    respond:cursor=>cursor===null?page(null):Response.json({error:{message:upstreamError}},{status:503}),
    exercise:async({term,screen,requests})=>{
      term.press('n');await setImmediate();
      expect(screen()).toContain('HTTP 503');expect(screen()).not.toContain(upstreamError);
      term.press('left');expect(screen()).toContain(privateText[0]);
      expect(requests).toEqual(expectedRequests);term.press('escape');
    },
  });
  expect(requests).toEqual(expectedRequests);expect(notices).toEqual([]);
});

test('closing the transcript aborts an in-flight page and withholds its late reply',async()=>{
  const {promise:pending,resolve:release}=Promise.withResolvers<Response>();
  let pageSignal:AbortSignal|undefined;
  const {requests,notices}=await runViewer({
    respond:(cursor,signal)=>{if(cursor===null)return page(null);pageSignal=signal;return pending;},
    exercise:async({term,screen})=>{
      term.press('n');await setImmediate();
      expect(pageSignal?.aborted).toBe(false);
      term.press('escape');expect(pageSignal?.aborted).toBe(true);
      release(page('5'));await setImmediate();
      expect(screen()).not.toContain(privateText[0]);expect(screen()).not.toContain(privateText[2]);
    },
  });
  expect(requests).toEqual(expectedRequests);expect(notices).toEqual([]);
});
