import test from 'node:test';
import assert from 'node:assert/strict';
import type {Model} from '@oh-my-pi/pi-ai';
import type {ExtensionAPI,ExtensionContext,ProviderConfig} from '@oh-my-pi/pi-coding-agent';
import {installOmniRoute} from '../src/extension.ts';

type Command=Parameters<ExtensionAPI['registerCommand']>[1];
type UI=ExtensionContext['ui'];
const label=(item:Parameters<UI['select']>[1][number])=>typeof item==='string'?item:item.label;

async function fixture(settings:Record<string,string>={}){
  const events=new Map<string,(event:unknown,ctx:ExtensionContext)=>unknown>();
  const notices:string[]=[];
  let command!:Command,provider!:ProviderConfig,model:Model|undefined;
  let requests=0,refreshes=0,authenticated=true,owns=true,idle=true,session='fixture-session';
  const authReads:string[]=[];
  const resolve=async(_provider:string,_id?:string,options?:{recordAffinity?:boolean})=>{
    authReads.push(options?.recordAffinity===false?'passive':'pin');
    return 'test-key';
  };
  let beforeFetch:(()=>Promise<void>)|undefined;
  const credentials={generation:0};
  const sessionManager={getSessionId:()=>session,getLeafId:()=>null,branchNavigationRevision:0};
  const ui={notify:(text:string)=>{notices.push(text);},
    select:async(_title:string,_items:Parameters<UI['select']>[1],_options?:Parameters<UI['select']>[2]):Promise<string|undefined>=>undefined,
    confirm:async(_title:string,_message:string,_options?:Parameters<UI['confirm']>[2])=>false,
    setStatus:()=>{}};
  const ctx={mode:'tui',hasUI:true,agent:{kind:'main',id:'fixture-main'},ui,sessionManager,isIdle:()=>idle,models:{current:()=>model},
    modelRegistry:{authStorage:{credentials,keys:{source:()=>({kind:'config'}),get:resolve}},
      hasConcreteAuth:()=>authenticated,getApiKeyForProvider:resolve,
      getProviderWebSearch:()=>owns?provider.webSearch:undefined,
      find:()=>model,refreshDiscoverableProviders:async()=>{
        refreshes++;
        const [row]=await provider.fetchDynamicModels!('test-key');
        model={...row,provider:'omniroute'} as typeof model;
      }},setInterval:()=>0,clearTimer:()=>{}};
  const pi={on:(name:string,handler:(event:unknown,ctx:ExtensionContext)=>unknown)=>events.set(name,handler),
    registerCommand:(name:string,def:Command)=>{if(name==='omniroute')command=def;},
    registerProvider:(_name:string,def:ProviderConfig)=>{provider=def;},setModel:async()=>true};
  const context=ctx as unknown as Parameters<Command['handler']>[1];
  await installOmniRoute(pi as unknown as ExtensionAPI,{
    OMNIROUTE_BASE_URL:'https://fixture.invalid/v1',OMNIROUTE_API_KEY:'test-key',OMNIROUTE_INSPECT_REQUESTS:'false',...settings,
  },async()=>{requests++;await beforeFetch?.();return Response.json({data:[{id:'fixture-model'}]});},()=>{throw new Error('unexpected stream');});
  await events.get('session_start')!({},context);
  notices.length=0;
  const run=(args='')=>command.handler('setup controls '+args,context);
  return {ctx,ui,notices,run,complete:(prefix:string)=>command.getArgumentCompletions?.('setup controls '+prefix),
    async report(){await run('json');return JSON.parse(notices.at(-1)!);},
    snapshot:()=>({requests,refreshes,authReads:[...authReads],api:model?.api}),
    stale(kind:string){
      if(kind==='session')session='another-session';
      if(kind==='branch')sessionManager.branchNavigationRevision++;
      if(kind==='credentials')credentials.generation++;
      if(kind==='source')owns=false;
      if(kind==='busy')idle=false;
      if(kind==='unauthenticated')authenticated=false;
    },
    navigate:()=>events.get('session_tree')!({},context),
    interceptFetch(hook:()=>Promise<void>){beforeFetch=hook;},
  };
}
function pick(h:{ui:Pick<UI,'select'>},...choices:RegExp[]){
  h.ui.select=async(_title,items)=>{
    const choice=choices.shift();
    assert.ok(choice,'unexpected select dialog');
    const selection=items.find(item=>choice.test(label(item)));
    assert.ok(selection,`missing choice ${choice}`);
    return label(selection);
  };
}

test('review applies mixed Private controls atomically without changing local inspection',async()=>{
  const h=await fixture({OMNIROUTE_NO_LOG:'true',OMNIROUTE_INSPECT_REQUESTS:'true'}),before=h.snapshot();
  let shownMixed=false,selects=0,reviewed=false;
  h.ui.select=async(_title,items,options)=>{
    assert.ok(options?.signal && !options.signal.aborted);
    assert.deepEqual(h.snapshot(),before);
    if(++selects===1){
      const privateItem=items.find(item=>/^Private\b/i.test(label(item)));
      assert.ok(privateItem);
      shownMixed=/mixed/i.test(typeof privateItem==='string'?privateItem:privateItem.label+' '+privateItem.description);
      return label(privateItem);
    }
    assert.ok(!items.some(item=>/^off$/i.test(label(item))),'Private must not offer an aggregate downgrade');
    return 'On';
  };
  h.ui.confirm=async(_title,description,options)=>{
    reviewed=true;
    assert.equal(options?.initialIndex,1);
    assert.match(description,/registry/i);
    assert.match(description,/inspection/i);
    assert.match(description,/guarantee/i);
    assert.deepEqual(h.snapshot(),before);
    const current=await h.report();
    assert.deepEqual([current.noLog,current.bypassCache,current.bypassMemory],[true,false,false]);
    return true;
  };
  await h.run();
  assert.ok(shownMixed && reviewed);
  const current=await h.report();
  assert.deepEqual([current.private,current.noLog,current.bypassCache,current.bypassMemory,current.inspectRequests],[true,true,true,true,true]);
  assert.deepEqual(h.snapshot(),{...before,requests:before.requests+1,refreshes:before.refreshes+1,authReads:[...before.authReads,'passive']});
});

for(const kind of ['cancel selector','cancel review','same choice','unknown choice','unknown value'])
  test(`${kind} never applies or refreshes native request controls`,async()=>{
    const h=await fixture(),before=h.snapshot();
    if(kind==='cancel selector')h.ui.select=async()=>undefined;
    if(kind==='cancel review')pick(h,/^No-log\b/i,/^On$/);
    if(kind==='same choice')pick(h,/^No-log\b/i,/^Off$/);
    if(kind==='unknown choice')h.ui.select=async()=> 'no-log on';
    if(kind==='unknown value'){
      let first=true;
      h.ui.select=async(_title,items)=>{
        if(!first)return 'no-log on';
        first=false;return label(items.find(item=>/^No-log\b/i.test(label(item)))!);
      };
    }
    h.ui.confirm=async()=>{assert.equal(kind,'cancel review');return false;};
    await h.run();
    assert.deepEqual(h.snapshot(),before);
    assert.equal(h.notices.length,0);
    assert.equal((await h.report()).noLog,false);
  });

for(const kind of ['session','branch','credentials','source','busy','unauthenticated','config'])
  test(`approval is discarded after ${kind} changes`,async()=>{
    const h=await fixture(),before=h.snapshot();
    pick(h,/^No-log\b/i,/^On$/);
    h.ui.confirm=async()=>{
      if(kind==='config')await h.run('alerts off');
      else h.stale(kind);
      h.notices.length=0;
      return true;
    };
    await h.run();
    assert.deepEqual(h.snapshot(),before);
    assert.deepEqual(h.notices,[]);
    assert.equal((await h.report()).noLog,false);
  });

test('a pending native selection is aborted by session tree navigation',async()=>{
  const h=await fixture(),before=h.snapshot(),{promise,resolve}=Promise.withResolvers<AbortSignal>();
  h.ui.select=async(_title,_items,options)=>{
    const signal=options?.signal;
    assert.ok(signal);
    resolve(signal);
    const pending=Promise.withResolvers<undefined>();
    signal.addEventListener('abort',()=>pending.resolve(undefined),{once:true});
    return pending.promise;
  };
  const selecting=h.run();
  const signal=await Promise.race([promise,selecting.then(()=>undefined)]);
  assert.ok(signal);
  await h.navigate();
  assert.ok(signal.aborted);
  await selecting;
  assert.deepEqual(h.snapshot(),{...before,authReads:[...before.authReads,'passive']});
  assert.deepEqual(h.notices,[]);
});

test('RPC, absent dialog methods and explicit json keep offline text reporting',async()=>{
  const h=await fixture(),before=h.snapshot();
  h.ui.select=async()=>{assert.fail('must not open chooser');};
  const current=await h.report();
  h.ctx.mode='rpc';
  await h.run();assert.deepEqual(JSON.parse(h.notices.at(-1)!),current);
  h.ctx.mode='tui';
  Reflect.deleteProperty(h.ui,'confirm');
  await h.run();assert.deepEqual(JSON.parse(h.notices.at(-1)!),current);
  await h.run('json on');assert.match(h.notices.at(-1)!,/^Usage:/);
  assert.ok(h.complete('j')?.some(item=>item.value==='setup controls json'));
  assert.deepEqual(h.snapshot(),before);
});

test('reviewed compression change refreshes the transport',async()=>{
  const h=await fixture(),before=h.snapshot();
  pick(h,/^Compression\b/i,/^Off$/);
  h.ui.confirm=async()=>true;
  await h.run();
  assert.equal((await h.report()).compression,'off');
  assert.deepEqual(h.snapshot(),{...before,requests:before.requests+1,refreshes:before.refreshes+1,authReads:[...before.authReads,'passive'],api:'omniroute-chat'});
});

for(const kind of ['busy','unauthenticated','subagent'])
  test(`no native chooser opens for ${kind}`,async()=>{
    const h=await fixture(),before=h.snapshot();
    if(kind==='subagent')h.ctx.agent.kind='sub';
    else h.stale(kind);
    h.ui.select=async()=>{assert.fail('must not open chooser');};
    await h.run();
    assert.match(h.notices.at(-1)!,/idle|authenticate|main terminal/);
    assert.deepEqual(h.snapshot(),before);
  });

test('a registry-wide approval cannot report into a different branch after refresh',async()=>{
  const h=await fixture(),{promise,resolve}=Promise.withResolvers<void>(),gate=Promise.withResolvers<void>();
  h.interceptFetch(()=>{resolve();return gate.promise;});
  pick(h,/^No-log\b/i,/^On$/);
  h.ui.confirm=async()=>true;
  const running=h.run();
  assert.equal(await Promise.race([promise.then(()=>true),running.then(()=>false)]),true);
  h.stale('branch');
  await h.navigate();
  gate.resolve();
  await running;
  assert.deepEqual(h.notices,[]);
  // The approved change happened before navigation and belongs to the registry, not the retired branch.
  assert.equal((await h.report()).noLog,true);
});

test('enabling Private never hides individual Off choices or turns off inspection',async()=>{
  const h=await fixture({OMNIROUTE_NO_LOG:'true',OMNIROUTE_BYPASS_MEMORY:'true',OMNIROUTE_BYPASS_CACHE:'true',OMNIROUTE_INSPECT_REQUESTS:'true'});
  pick(h,/^Memory bypass\b.*On$/i,/^Off$/);
  h.ui.confirm=async()=>true;
  await h.run();
  const current=await h.report();
  assert.deepEqual([current.private,current.noLog,current.bypassCache,current.bypassMemory,current.inspectRequests],[false,true,true,false,true]);
});
