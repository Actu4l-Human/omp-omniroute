import test from 'node:test';
import assert from 'node:assert/strict';
import type {Model} from '@oh-my-pi/pi-ai';
import type {ExtensionAPI,ExtensionContext,ProviderConfig} from '@oh-my-pi/pi-coding-agent';
import {installOmniRoute} from '../src/install.ts';

type Command=Parameters<ExtensionAPI['registerCommand']>[1];
type UI=ExtensionContext['ui'];
const label=(item:Parameters<UI['select']>[1][number])=>typeof item==='string'?item:item.label;

async function fixture(settings:Record<string,string>={}){
  type Listener=(event:unknown,ctx:ExtensionContext)=>unknown;
  const events=new Map<string,Listener[]>();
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
  const pi={on:(name:string,handler:Listener)=>{
    const list=events.get(name);
    if(list)list.push(handler);else events.set(name,[handler]);
  },
    registerCommand:(name:string,def:Command)=>{if(name==='omniroute')command=def;},
    registerProvider:(_name:string,def:ProviderConfig)=>{provider=def;},setModel:async()=>true};
  const context=ctx as unknown as Parameters<Command['handler']>[1];
  await installOmniRoute(pi as unknown as ExtensionAPI,{
    OMNIROUTE_BASE_URL:'https://fixture.invalid/v1',OMNIROUTE_API_KEY:'test-key',OMNIROUTE_INSPECT_REQUESTS:'false',...settings,
  },async()=>{requests++;await beforeFetch?.();return Response.json({data:[{id:'fixture-model'}]});},()=>{throw new Error('unexpected stream');});
  async function emit(name:string){for(const handler of events.get(name)??[])await handler({},context);}
  await emit('session_start');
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
    navigate:()=>emit('session_tree'),
    shutdown:()=>emit('session_shutdown'),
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

for(const authority of ['replaced source','foreign registry','detached','unconfirmed credential','unavailable credential API'])
  test(`typed controls refuse when authority is ${authority} without resolving credentials`,async()=>{
    const h=await fixture({OMNIROUTE_NO_LOG:'true',OMNIROUTE_BYPASS_CACHE:'true',OMNIROUTE_BYPASS_MEMORY:'true'});
    if(authority==='replaced source')h.stale('source');
    if(authority==='unconfirmed credential')h.stale('unauthenticated');
    if(authority==='detached')await h.shutdown();
    if(authority==='unavailable credential API')Reflect.deleteProperty(h.ctx.modelRegistry,'hasConcreteAuth');
    if(authority==='foreign registry')h.ctx.modelRegistry={...h.ctx.modelRegistry,getProviderWebSearch:()=>async()=>undefined};
    const before=h.snapshot();
    for(const change of ['private off','inspect on','alerts off','compression safe']){
      await h.run(change);
      assert.match(h.notices.at(-1)!,/live authenticated OmniRoute provider/);
    }
    assert.equal((await h.report()).private,true);
    assert.equal((await h.report()).interceptionReady,false);
    assert.deepEqual(h.snapshot(),before);
  });

test('typed private off clears the three requested flags in the live RPC registry only',async()=>{
  const settings={OMNIROUTE_NO_LOG:'true',OMNIROUTE_BYPASS_CACHE:'true',OMNIROUTE_BYPASS_MEMORY:'true'};
  const h=await fixture(settings),independent=await fixture(settings);
  h.ctx.mode='rpc';
  await h.run('private off');
  const current=await h.report();
  assert.deepEqual([current.private,current.noLog,current.bypassCache,current.bypassMemory],[false,false,false,false]);
  assert.equal((await independent.report()).private,true);
  assert.match(current.scope,/\/reload and \/refresh do not restore launch defaults/);
  assert.match(current.scope,/\/omniroute setup controls json/);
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

for(const directive of ['off','safe'])
  test(`reviewed compression ${directive} refreshes without a lossy opt-in warning`,async()=>{
    const h=await fixture(),before=h.snapshot();
    pick(h,/^Compression\b/i,new RegExp(`^${directive}$`,'i'));
    h.ui.confirm=async(_title,description)=>{
      assert.doesNotMatch(description,/Tool results and conversation history may be altered\./);
      return true;
    };
    await h.run();
    assert.equal((await h.report()).compression,directive);
    assert.deepEqual(h.snapshot(),{...before,requests:before.requests+1,refreshes:before.refreshes+1,authReads:[...before.authReads,'passive'],api:'openai-completions'});
  });

for(const directive of ['allow-lossy','engine:lite'])
  test(`direct ${directive} requires review and refreshes once only when newly approved`,async()=>{
    const h=await fixture(),before=h.snapshot(),args=`compression ${directive}`;
    let approved=false,reviews=0;
    h.ui.select=async()=>assert.fail('direct compression review must not open a chooser');
    h.ui.confirm=async(title,description,options)=>{
      reviews++;
      assert.equal(title,'Apply this request control change?');
      assert.equal(options?.initialIndex,1);
      assert.ok(options?.signal && !options.signal.aborted);
      assert.match(description,/Tool results and conversation history may be altered\./);
      assert.match(description,directive==='allow-lossy'?/allow lossy/i:/engine:lite/);
      assert.deepEqual(h.snapshot(),before);
      assert.equal((await h.report()).compression,'inherit');
      return approved;
    };
    await h.run(args);
    assert.equal(reviews,1);
    assert.equal((await h.report()).compression,'inherit');
    assert.deepEqual(h.snapshot(),before);

    approved=true;
    await h.run(args);
    assert.equal(reviews,2);
    assert.equal(JSON.parse(h.notices.at(-1)!).compression,directive);
    const refreshed={...before,requests:before.requests+1,refreshes:before.refreshes+1,authReads:[...before.authReads,'passive'],api:'openai-completions'};
    assert.deepEqual(h.snapshot(),refreshed);
    await h.run(args);
    assert.equal(reviews,2);
    assert.equal(JSON.parse(h.notices.at(-1)!).compression,directive);
    assert.deepEqual(h.snapshot(),refreshed);
  });

for(const outcome of ['approved','declined','source retired'])
  test(`engine picker with ${outcome} review only changes the active directive on approval`,async()=>{
    const h=await fixture({OMNIROUTE_COMPRESSION:'engine:lite'}),before=h.snapshot();
    let selections=0,reviews=0;
    h.ui.select=async(title,items,options)=>{
      assert.ok(options?.signal && !options.signal.aborted);
      assert.deepEqual(h.snapshot(),before);
      const labels=items.map(label);
      switch(++selections){
        case 1:
          assert.ok(labels.includes('Compression · engine:lite'));
          return 'Compression · engine:lite';
        case 2:
          assert.deepEqual(labels,['Cancel','Inherit','Default','Off','Safe','Allow lossy','Choose engine…']);
          return 'Choose engine…';
        case 3:
          assert.equal(title,'Compression · choose an engine');
          assert.equal(labels[0],'Cancel');
          assert.ok(labels.includes('rtk') && !labels.includes('engine:rtk'));
          return 'rtk';
        default:return assert.fail('unexpected compression picker');
      }
    };
    h.ui.confirm=async(_title,description,options)=>{
      reviews++;
      assert.equal(options?.initialIndex,1);
      assert.match(description,/engine:lite → engine:rtk/);
      assert.match(description,/Tool results and conversation history may be altered\./);
      assert.deepEqual(h.snapshot(),before);
      assert.equal((await h.report()).compression,'engine:lite');
      if(outcome==='source retired')h.stale('source');
      return outcome!=='declined';
    };
    await h.run();
    assert.equal(selections,3);
    assert.equal(reviews,1);
    assert.equal((await h.report()).compression,outcome==='approved'?'engine:rtk':'engine:lite');
    assert.deepEqual(h.snapshot(),outcome==='approved'?{
      ...before,requests:before.requests+1,refreshes:before.refreshes+1,authReads:[...before.authReads,'passive'],api:'openai-completions',
    }:before);
  });

for(const kind of ['RPC with confirmation','TUI without confirmation'])
  test(`an explicit lossy preference cannot be changed in ${kind}`,async()=>{
    const h=await fixture({OMNIROUTE_COMPRESSION:'engine:lite'}),before=h.snapshot();
    h.ui.select=async()=>assert.fail('must not open chooser');
    h.ui.confirm=async()=>assert.fail('must not open review');
    if(kind.startsWith('RPC'))h.ctx.mode='rpc';
    else Reflect.deleteProperty(h.ui,'confirm');
    await h.run('compression engine:lite');
    assert.equal(JSON.parse(h.notices.at(-1)!).compression,'engine:lite');
    await h.run('compression engine:rtk');
    assert.match(h.notices.at(-1)!,/requires confirmation in the main terminal/);
    assert.equal((await h.report()).compression,'engine:lite');
    assert.deepEqual(h.snapshot(),before);
  });

test('compression completion offers bounded directives, not gateway profiles or placeholders',async()=>{
  const h=await fixture(),before=h.snapshot();
  assert.deepEqual(h.complete('compression engine:rt')?.map(item=>item.value),['setup controls compression engine:rtk']);
  assert.deepEqual(h.complete('compression ')?.map(item=>item.value),[
    'inherit','default','off','safe','allow-lossy','engine:session-dedup','engine:ccr','engine:lite','engine:rtk','engine:codex-responses',
    'engine:headroom','engine:relevance','engine:caveman','engine:aggressive','engine:llmlingua','engine:lean-ctx','engine:ultra','engine:omniglyph',
  ].map(value=>`setup controls compression ${value}`));
  assert.deepEqual(h.snapshot(),before);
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

test('a typed control never reports a finished refresh under a changed credential generation',async()=>{
  const h=await fixture(),entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  h.interceptFetch(()=>{entered.resolve();return release.promise;});
  const applying=h.run('inspect on');
  assert.equal(await Promise.race([entered.promise.then(()=>true),applying.then(()=>false)]),true);
  h.stale('credentials');
  release.resolve();
  await applying;
  assert.deepEqual(h.notices,[]);
  assert.equal((await h.report()).inspectRequests,true); // already applied before the credential changed
});

test('enabling Private never hides individual Off choices or turns off inspection',async()=>{
  const h=await fixture({OMNIROUTE_NO_LOG:'true',OMNIROUTE_BYPASS_MEMORY:'true',OMNIROUTE_BYPASS_CACHE:'true',OMNIROUTE_INSPECT_REQUESTS:'true'});
  pick(h,/^Memory bypass\b.*On$/i,/^Off$/);
  h.ui.confirm=async()=>true;
  await h.run();
  const current=await h.report();
  assert.deepEqual([current.private,current.noLog,current.bypassCache,current.bypassMemory,current.inspectRequests],[false,true,true,false,true]);
});
