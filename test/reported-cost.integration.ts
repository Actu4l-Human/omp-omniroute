import { test, expect } from 'bun:test';
import { createOmniRouteStream,rejectRedirects } from '../src/reported-cost.ts';
import type { Model, Context, Effort } from '@oh-my-pi/pi-ai';
import {installOmniRoute} from '../src/extension.ts';
import type {ExtensionAPI,ProviderConfig} from '@oh-my-pi/pi-coding-agent';
import {AuthStorage} from '@oh-my-pi/pi-ai';
import {ModelRegistry} from '@oh-my-pi/pi-coding-agent/config/model-registry';
import {setProviderHooks} from '@oh-my-pi/pi-ai/provider-hooks';
import {buildModel} from '@oh-my-pi/pi-catalog/build';
const model=buildModel({id:'fixture-chat',name:'Fixture',provider:'omniroute',api:'omniroute-chat',baseUrl:'https://router.example/v1',reasoning:false,input:['text'],cost:{input:1,output:2,cacheRead:0,cacheWrite:0},contextWindow:8192,maxTokens:2048,compat:{supportsUsageInStreaming:true}});
const context:Context={messages:[{role:'user',content:'Hello',timestamp:Date.now()}]};
const frame=(obj:unknown)=>`data: ${JSON.stringify(obj)}\n\n`;
const noControls={stickySessions:false,bypassCache:false,bypassMemory:false,noLog:false};
const streamOmniRoute=createOmniRouteStream({getSettings:()=>({...noControls,reportedCost:true,inspectRequests:false})});
const streamNative=createOmniRouteStream({getSettings:()=>({...noControls,reportedCost:false,inspectRequests:false})});
for(const reported of [0,0.0123,undefined]) {
  test(`real OMP adapter preserves streamed response and applies cost ${reported}`,async()=>{
    let body:any;
    const fetchImpl:typeof fetch=async(_url,init)=>{
      body=JSON.parse(String(init?.body));
      return new Response(frame({id:'r1',object:'chat.completion.chunk',choices:[{index:0,delta:{role:'assistant',content:'Hello'},finish_reason:null}]})+
        frame({id:'r1',object:'chat.completion.chunk',choices:[{index:0,delta:{},finish_reason:'stop'}]})+
        frame({id:'r1',object:'chat.completion.chunk',choices:[],usage:{prompt_tokens:100,completion_tokens:10,total_tokens:110,...(reported===undefined?{}:{cost:reported})}})+
        'data: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
    };
    const stream=streamOmniRoute(model,context,{apiKey:'test-key',fetch:fetchImpl});
    const events=[];for await(const event of stream)events.push(event);
    const result=await stream.result();
    expect(result.stopReason).toBe('stop');expect(result.content).toContainEqual(expect.objectContaining({type:'text',text:'Hello'}));
    expect(result.usage.input).toBe(100);expect(result.usage.output).toBe(10);
    expect(result.usage.cost.total).toBeCloseTo(reported??0.00012,10);
    expect(body.model).toBe('fixture-chat');expect(body.stream_options.include_usage).toBe(true);
    expect(events.at(-1)?.type).toBe('done');
  });
}

import {registerCustomApi,unregisterCustomApis,streamSimple} from '@oh-my-pi/pi-ai';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

for(const [mode,adapter] of [['reported',streamOmniRoute],['disabled',streamNative]] as const) {
test(`registered ${mode} adapter completes under a one-request provider cap and dispatches once`,async()=>{
  let dispatches=0,fetches=0;
  registerCustomApi('omniroute-chat',adapter,'omniroute-regression');
  try {
    const events=streamSimple(model,context,{
      apiKey:'key',maxInFlightRequests:{omniroute:1},signal:AbortSignal.timeout(1500),
      beforeDispatch:()=>{dispatches++;},
      fetch:async()=>{
        fetches++;
        return new Response(frame({id:'r',choices:[{index:0,delta:{content:'bounded'},finish_reason:'stop'}],usage:{prompt_tokens:1,completion_tokens:1,total_tokens:2,cost:0}})+'data: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
      },
    });
    for await(const _ of events){}
    expect((await events.result()).stopReason).toBe('stop');
    expect(fetches).toBe(1);expect(dispatches).toBe(1);
  } finally {
    unregisterCustomApis('omniroute-regression');
  }
});
}
test('a looping reply costs the wrapper no more upstream requests than the native transport',async()=>{
  const loop='again and again. '.repeat(40);
  const run=async(target:Model<any>)=>{
    let fetches=0;
    const events=streamSimple(target,context,{apiKey:'key',signal:AbortSignal.timeout(4000),fetch:async()=>{
      fetches++;
      return new Response(frame({id:'l',object:'chat.completion.chunk',choices:[{index:0,delta:{role:'assistant',content:loop},finish_reason:null}]})+
        frame({id:'l',object:'chat.completion.chunk',choices:[{index:0,delta:{},finish_reason:'stop'}]})+'data: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
    }});
    for await(const _ of events){}
    return fetches;
  };
  const native=await run({...model,api:'openai-completions'});
  expect(native).toBeGreaterThan(0);
  registerCustomApi('omniroute-chat',streamOmniRoute,'omniroute-loop');
  try{expect(await run(model)).toBe(native);}finally{unregisterCustomApis('omniroute-loop');}
},10000);
test('adapter sends optional controls and records sanitized routing/cost metadata without changing native accounting',async()=>{
  let headers:Headers|undefined;let inspection:any;
  const stream=createOmniRouteStream({getSettings:()=>({reportedCost:false,inspectRequests:true,stickySessions:true,bypassCache:true,bypassMemory:true,noLog:true}),getPricingStatus:()=> 'estimated',getSessionId:()=> 'session1',onRequest:r=>inspection=r,getSecrets:()=>['test-key']});
  const events=stream(model,context,{apiKey:'test-key',fetch:async(_url,init)=>{
    headers=new Headers(init?.headers);
    return new Response(frame({id:'r',model:'served',provider:'p',choices:[{index:0,delta:{content:'hello'},finish_reason:null}]})+
      frame({id:'r',choices:[{index:0,delta:{},finish_reason:'stop'}]})+
      frame({id:'r',choices:[],usage:{prompt_tokens:100,completion_tokens:10,total_tokens:110,cost:0.0123}})+'data: [DONE]\n\n',{
      headers:{'content-type':'text/event-stream','x-omniroute-request-id':'req1','x-omniroute-decision':'strategy=auto; provider=p; latency_ms=3','set-cookie':'secret'},
    });
  }});
  for await(const _ of events){}const result=await events.result();
  expect(headers!.get('x-omniroute-no-cache')).toBe('true');expect(headers!.get('x-omniroute-no-memory')).toBe('true');
  expect(headers!.get('x-session-id')).toStartWith('omp-');
  expect(result.usage.cost.total).toBeCloseTo(0.00012,10);
  expect(inspection.cost).toEqual({source:'reported',usd:0.0123});expect(inspection.requestId).toBe('req1');
  expect(JSON.stringify(inspection)).not.toContain('hello');expect(JSON.stringify(inspection)).not.toContain('test-key');
});
test('disabled controls and observer errors never prevent response delivery',async()=>{
  const stream=createOmniRouteStream({getSettings:()=>({reportedCost:true,inspectRequests:true,stickySessions:false,bypassCache:false,bypassMemory:false,noLog:false}),onRequest:()=>{throw new Error('observer error');}});
  const events=stream(model,context,{apiKey:'key',fetch:async(_url,init)=>{
    const sent=new Headers(init?.headers);
    // OMP 19 itself adds a random generic x-session-id; the extension must add neither its session tag nor any control header.
    expect(sent.get('x-session-id')??'').not.toStartWith('omp-');
    for(const name of ['x-omniroute-session-id','x-omniroute-no-cache','x-omniroute-no-memory'])expect(sent.has(name)).toBe(false);
    return new Response(frame({id:'r',choices:[{index:0,delta:{content:'safe'},finish_reason:'stop'}],usage:{prompt_tokens:1,completion_tokens:1,total_tokens:2,cost:0}})+'data: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
  }});
  for await(const _ of events){}expect((await events.result()).usage.cost.total).toBe(0);
});
test('discarded empty attempts are counted in the inspection record and still reach the caller hook',async()=>{
  let inspection:any;let fetches=0;const discarded:unknown[]=[];
  const stream=createOmniRouteStream({getSettings:()=>({reportedCost:false,inspectRequests:true,stickySessions:false,bypassCache:false,bypassMemory:false,noLog:false}),onRequest:r=>inspection=r});
  const events=stream(model,context,{apiKey:'key',onDiscardedAttempt:(_message,reason)=>{discarded.push(reason);},fetch:async()=>{
    fetches++;
    const body=fetches===1
      ?frame({id:'e',choices:[{index:0,delta:{},finish_reason:'stop'}],usage:{prompt_tokens:5,completion_tokens:0,total_tokens:5,cost:0.001}})
      :frame({id:'r',choices:[{index:0,delta:{content:'second try'},finish_reason:'stop'}],usage:{prompt_tokens:1,completion_tokens:1,total_tokens:2,cost:0}});
    return new Response(body+'data: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
  }});
  for await(const _ of events){}
  const result=await events.result();
  expect(fetches).toBe(2);expect(result.stopReason).toBe('stop');expect(JSON.stringify(result.content)).toContain('second try');
  expect(discarded).toEqual(['empty-completion']);
  expect(inspection.discardedAttempts).toEqual({count:1,reasons:{'empty-completion':1},tokens:5,reportedUsd:0.001});
},5000);
test('the redirect guard refuses 3xx responses without following them or naming the target',async()=>{
  const seen:(RequestRedirect|undefined)[]=[];
  const guarded=rejectRedirects((async(_url,init)=>{seen.push(init?.redirect);return new Response(null,{status:307,headers:{location:'https://elsewhere.example/secret-path'}});}) as typeof fetch);
  const error=await guarded('https://router.example/v1/chat/completions',{redirect:'follow'}).then(()=>undefined,e=>e as Error);
  expect(error?.message).toMatch(/redirected/);expect(error?.message).not.toContain('elsewhere');expect(seen).toEqual(['manual']);
  const ok=await rejectRedirects((async()=>new Response('fine')) as typeof fetch)('https://router.example/x');
  expect(await ok.text()).toBe('fine');
});
test('chat requests stay on the gateway host with redirects set to manual',async()=>{
  const calls:{url:string;redirect?:RequestRedirect}[]=[];const abort=new AbortController();
  const stream=createOmniRouteStream({getSettings:()=>({reportedCost:true,inspectRequests:false,stickySessions:false,bypassCache:false,bypassMemory:false,noLog:false})});
  const events=stream(model,context,{apiKey:'key',signal:abort.signal,fetch:async(url,init)=>{
    calls.push({url:String(url),redirect:init?.redirect});setTimeout(()=>abort.abort(),20);
    return new Response(null,{status:307,headers:{location:'https://elsewhere.example/v1/chat/completions'}});
  }});
  let stopReason='';
  for await(const event of events){if(event.type==='error')stopReason=event.reason;}
  expect(stopReason).not.toBe('');expect(calls.length).toBeGreaterThan(0);
  for(const call of calls){expect(new URL(call.url).host).toBe('router.example');expect(call.redirect).toBe('manual');}
});
test('a cache-bypass change during native rebinding reaches the next real adapter request',async()=>{
  const entered=Promise.withResolvers<void>();const gate=Promise.withResolvers<void>();
  const handlers=new Map<string,Function>();const commands=new Map<string,any>();
  let provider:ProviderConfig;let registry:Model<any>[]=[];let selected:Model<any>|undefined;let pause=false;
  const work:Promise<unknown>[]=[];const headers:Headers[]=[];
  const pi={
    on:(name:string,handler:Function)=>handlers.set(name,handler),
    registerCommand:(name:string,command:any)=>commands.set(name,command),
    registerProvider:(_name:string,config:ProviderConfig)=>{
      if(config.fetchDynamicModels)provider=config;
      if(config.streamSimple)registerCustomApi('omniroute-chat',config.streamSimple,'omniroute-control-race');
      if(config.stream)setProviderHooks('omniroute',{stream:config.stream});
    },
    setModel:async(next:Model<any>)=>{if(pause){entered.resolve();await gate.promise;}selected=next;return true;},
  };
  const ctx:any={
    models:{current:()=>selected},isIdle:()=>true,hasUI:false,ui:{notify:()=>{}},
    setInterval:()=>1,clearTimer:()=>{},
    modelRegistry:{
      refreshDiscoverableProviders:async()=>{
        registry=(await provider.fetchDynamicModels!('fixture-key')).map(row=>buildModel({...row,api:row.api!,provider:'omniroute',baseUrl:provider.baseUrl!}));
      },
      find:(name:string,id:string)=>registry.find(row=>row.provider===name && row.id===id),
      getProviderModels:()=>registry,
    },
  };
  const request=async()=>{
    const events=streamSimple(selected!,context,{apiKey:'fixture-key',signal:AbortSignal.timeout(1500),fetch:async(_url,init)=>{
      headers.push(new Headers(init?.headers));
      return new Response(frame({id:'r',choices:[{index:0,delta:{content:'applied'},finish_reason:'stop'}],usage:{prompt_tokens:1,completion_tokens:1,total_tokens:2}})+'data: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
    }});
    for await(const _ of events){}
    expect((await events.result()).stopReason).toBe('stop');
  };
  try {
    await installOmniRoute(pi as unknown as ExtensionAPI,{
      OMNIROUTE_BASE_URL:'https://router.example/v1',OMNIROUTE_API_KEY:'fixture-key',OMNIROUTE_INSPECT_REQUESTS:'false',
    },async()=>Response.json({data:[{id:'fixture-chat'}]}));
    await handlers.get('session_start')!({},ctx);selected=registry[0];
    expect(selected.api).toBe('openai-completions');
    await request();expect(headers[0].has('X-OmniRoute-No-Cache')).toBe(false);
    selected={...selected,name:'Stale fixture name'};pause=true;
    const refresh=commands.get('omniroute-refresh').handler('',ctx);
    work.push(refresh);
    await Promise.race([entered.promise,refresh.then(()=>{throw new Error('Refresh completed without rebinding the stale selection');})]);
    let completed=false;
    work.push(commands.get('omniroute-controls').handler('cache-bypass on',ctx).then(()=>{completed=true;}));
    await Promise.resolve();expect(completed).toBe(false);
    gate.resolve();await Promise.all(work);
    expect(completed).toBe(true);expect(selected?.name).toBe('fixture-chat [price unknown]');
    await request();expect(headers[1].get('X-OmniRoute-No-Cache')).toBe('true');
  } finally {
    gate.resolve();await Promise.allSettled(work);
    await handlers.get('session_shutdown')?.({},ctx);
    unregisterCustomApis('omniroute-control-race');
    setProviderHooks('omniroute',undefined);
  }
},15000);

test('real owner registry retains sanitized names and skips unchanged authenticated refreshes',async()=>{
  const root=await mkdtemp(join(tmpdir(),'omp-registry-'));
  let auth:AuthStorage|undefined;let registry:ModelRegistry|undefined;
  const handlers=new Map<string,Function>();const commands=new Map<string,any>();const timers:Function[]=[];
  let selected:Model<any>|undefined;let selections=0;
  let row={id:'fixture-registry',name:'\u0000',context_length:8192,pricing:{input:1,output:2}};
  const ctx:any={
    models:{current:()=>selected},isIdle:()=>true,hasUI:false,ui:{notify:()=>{}},
    setInterval:(callback:Function)=>{timers.push(callback);return 1;},clearTimer:()=>{},
  };
  try {
    auth=await AuthStorage.create(join(root,'auth.db'));
    registry=new ModelRegistry(auth,join(root,'models.yml'),{
      ignoreLocalModelConfig:true,cacheDbPath:join(root,'models.db'),
      fetch:async()=>{throw new Error('Unexpected registry network request');},
    });
    ctx.modelRegistry=registry;
    const pi={
      on:(name:string,handler:Function)=>handlers.set(name,handler),
      registerCommand:(name:string,command:any)=>commands.set(name,command),
      registerProvider:(name:string,config:ProviderConfig)=>registry!.registerProvider(name,{...config,apiKey:'fixture-key'}),
      setModel:async(next:Model<any>)=>{selected=next;selections++;return true;},
    };
    await installOmniRoute(pi as unknown as ExtensionAPI,{
      OMNIROUTE_BASE_URL:'https://router.example/v1',OMNIROUTE_API_KEY:'fixture-key',OMNIROUTE_INSPECT_REQUESTS:'false',
    },async()=>Response.json({data:[row]}),()=>{throw new Error('No inference in registry regression');});
    await handlers.get('session_start')!({},ctx);
    selected=registry.find('omniroute',row.id);
    expect(selected?.name).toBe(row.id);
    expect(registry.getProviderModels('omniroute').map(model=>model.id)).toEqual([row.id]);
    await timers[0]();await timers[0]();
    expect(selections).toBe(0);
    row={...row,context_length:16384};await timers[0]();
    expect(selections).toBe(1);expect(selected?.contextWindow).toBe(16384);
    row={...row,pricing:{input:3,output:2}};await timers[0]();
    expect(selections).toBe(2);expect(selected?.cost.input).toBe(3);
    await commands.get('omniroute-controls').handler('cache-bypass on',ctx);
    expect(selections).toBe(3);expect(selected?.api).toBe('omniroute-chat');
    await timers[0]();expect(selections).toBe(3);
  } finally {
    await handlers.get('session_shutdown')?.({},ctx);
    registry?.unregisterProvider('omniroute');auth?.close();
    await rm(root,{recursive:true,force:true});
  }
},10000);

test('upgrading with an old catalog preserves chat during discovery outage and restores native tiers after recovery',async()=>{
  const root=await mkdtemp(join(tmpdir(),'omp-tier-upgrade-'));
  const row={id:'cx/gpt-6.1-sol',pricing:{input:1,output:2}};
  const env={OMNIROUTE_BASE_URL:'https://router.example/v1',OMNIROUTE_API_KEY:'fixture-key',OMNIROUTE_REPORTED_COST:'true'};
  const cacheDbPath=join(root,'models.db');
  let auth:AuthStorage|undefined;let registry:ModelRegistry|undefined;
  const handlers=new Map<string,Function>();const commands=new Map<string,any>();
  let selected:Model|undefined;let unavailable=false;let notice='';
  const ctx={models:{current:()=>selected},get modelRegistry(){return registry;},isIdle:()=>true,hasUI:false,
    ui:{notify:(message:string)=>{notice=message;}},setInterval:()=>1,clearTimer:()=>{}};
  const pi={on:(name:string,handler:Function)=>handlers.set(name,handler),
    registerCommand:(name:string,command:any)=>commands.set(name,command),
    registerProvider:(name:string,config:ProviderConfig)=>registry!.registerProvider(name,{
      ...config,...(config.apiKey?{apiKey:'fixture-key'}:{}),
    },'omniroute-upgrade'),
    setModel:async(next:Model)=>{selected=next;return true;}};
  const discover=async()=>unavailable?new Response(null,{status:503}):Response.json({data:[row]});
  const request=async(serviceTier?:'priority')=>{
    let tier:unknown;let dispatches=0;let fetches=0;
    const events=streamSimple(selected!,context,{apiKey:'fixture-key',serviceTier,maxInFlightRequests:{omniroute:1},
      beforeDispatch:()=>{dispatches++;},signal:AbortSignal.timeout(1500),fetch:async(_url,init)=>{
        fetches++;tier=JSON.parse(String(init?.body)).service_tier;
        expect(init?.redirect).toBe('manual');
        return new Response(frame({id:'r',choices:[{index:0,delta:{content:'ok'},finish_reason:'stop'}],...(serviceTier?{service_tier:'default'}:{}),usage:{prompt_tokens:1,completion_tokens:1,total_tokens:2,cost:0.0123}})+'data: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
      }});
    for await(const _ of events){}
    const result=await events.result();
    expect(result.stopReason).toBe('stop');expect(result.usage.cost.total).toBe(0.0123);
    expect(tier).toBe(serviceTier);expect(fetches).toBe(1);expect(dispatches).toBe(1);
    await commands.get('omniroute-last').handler('',ctx);
    const inspection=JSON.parse(notice);
    expect(inspection.requestedTier).toBe(serviceTier??'not-requested');
    expect(inspection.servedTier).toBe(serviceTier?'default':'unknown');
  };
  try {
    auth=await AuthStorage.create(join(root,'auth.db'));
    auth.keys.setResolver(()=> 'fixture-key');
    registry=new ModelRegistry(auth,join(root,'models.yml'),{cacheDbPath,ignoreLocalModelConfig:true});
    await installOmniRoute(pi as unknown as ExtensionAPI,env,discover,streamOmniRoute);
    await registry.refreshRuntimeProviders('online');
    expect(registry.find('omniroute',row.id)?.api).toBe('omniroute-chat');
    registry.unregisterProvider('omniroute');unregisterCustomApis('omniroute-upgrade');
    unavailable=true;
    registry=new ModelRegistry(auth,join(root,'models.yml'),{cacheDbPath,ignoreLocalModelConfig:true});
    await installOmniRoute(pi as unknown as ExtensionAPI,env,discover);
    await registry.refreshRuntimeProviders('offline');
    selected=registry.find('omniroute',row.id);
    await handlers.get('session_start')!({},ctx);
    await request();
    unavailable=false;
    await commands.get('omniroute-refresh').handler('',ctx);
    expect(selected?.api).toBe('openai-completions');
    await request('priority');
  } finally {
    await handlers.get('session_shutdown')?.({},ctx);
    registry?.unregisterProvider('omniroute');unregisterCustomApis('omniroute-upgrade');auth?.close();
    await rm(root,{recursive:true,force:true});
  }
},10000);

for(const inspect of ['true','false'] as const) {
test(`thinking off sends reasoning_effort none only for rows advertising a none tier, and the image budget reaches the host row (inspection ${inspect})`,async()=>{
  const root=await mkdtemp(join(tmpdir(),'omp-thinking-off-'));
  let auth:AuthStorage|undefined;let registry:ModelRegistry|undefined;
  const handlers=new Map<string,Function>();
  const sourceId=`omniroute-thinking-off-${inspect}`;
  const rows=[
    {id:'with-none',context_length:8192,max_output_tokens:1024,input_modalities:['text','image'],capabilities:{reasoning:true,tool_calling:true,effort_tiers:['none','low','high']},pricing:{input:1,output:2}},
    {id:'without-none',context_length:8192,max_output_tokens:1024,input_modalities:['text'],capabilities:{reasoning:true,tool_calling:true,effort_tiers:['low','high']},pricing:{input:1,output:2}},
  ];
  const ctx:Record<string,unknown>={models:{current:()=>undefined},isIdle:()=>true,hasUI:false,ui:{notify:()=>{}},setInterval:()=>1,clearTimer:()=>{}};
  // The host copies imageCountBudget onto the row it runs; its public Model type omits the field.
  const budgetOf=(model:object|undefined)=>model&&'imageCountBudget' in model&&typeof model.imageCountBudget==='number'?model.imageCountBudget:undefined;
  try {
    auth=await AuthStorage.create(join(root,'auth.db'));
    registry=new ModelRegistry(auth,join(root,'models.yml'),{
      ignoreLocalModelConfig:true,cacheDbPath:join(root,'models.db'),
      fetch:async()=>{throw new Error('Unexpected registry network request');},
    });
    ctx.modelRegistry=registry;
    const pi={
      on:(name:string,handler:Function)=>handlers.set(name,handler),
      registerCommand:()=>{},
      registerProvider:(name:string,config:ProviderConfig)=>registry!.registerProvider(name,{...config,apiKey:'fixture-key'},sourceId),
      setModel:async()=>true,
    };
    await installOmniRoute(pi as unknown as ExtensionAPI,{
      OMNIROUTE_BASE_URL:'https://router.example/v1',OMNIROUTE_API_KEY:'fixture-key',OMNIROUTE_INSPECT_REQUESTS:inspect,OMNIROUTE_IMAGE_COUNT_BUDGET:'40',
    },async()=>Response.json({data:rows}));
    await handlers.get('session_start')!({},ctx);
    const bodies:Record<string,Record<string,unknown>>={};
    for(const row of rows) {
      const hostModel=registry.find('omniroute',row.id);
      expect(hostModel?.api).toBe('openai-completions');
      const events=streamSimple(hostModel!,context,{
        apiKey:'fixture-key',disableReasoning:true,signal:AbortSignal.timeout(1500),
        fetch:async(_url,init)=>{
          bodies[row.id]=JSON.parse(String(init?.body));
          return new Response(frame({id:'r',object:'chat.completion.chunk',choices:[{index:0,delta:{role:'assistant',content:'ok'},finish_reason:null}]})+
            frame({id:'r',object:'chat.completion.chunk',choices:[{index:0,delta:{},finish_reason:'stop'}]})+'data: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
        },
      });
      for await(const _ of events){}
      expect((await events.result()).stopReason).toBe('stop');
    }
    expect(bodies['with-none'].reasoning_effort).toBe('none');
    expect(bodies['without-none'].reasoning_effort).toBe('low');
    expect(budgetOf(registry.find('omniroute','with-none'))).toBe(40);
    expect(budgetOf(registry.find('omniroute','without-none'))).toBeUndefined();
  } finally {
    await handlers.get('session_shutdown')?.({},ctx);
    registry?.unregisterProvider('omniroute');unregisterCustomApis(sourceId);auth?.close();
    await rm(root,{recursive:true,force:true});
  }
},10000);
}

for(const inspect of ['true','false'] as const) {
test(`a selected effort reaches the gateway as reasoning_effort in one request (inspection ${inspect})`,async()=>{
  const root=await mkdtemp(join(tmpdir(),'omp-selected-effort-'));
  let auth:AuthStorage|undefined;let registry:ModelRegistry|undefined;
  const handlers=new Map<string,Function>();
  const sourceId=`omniroute-effort-${inspect}`;
  const cases=[
    {id:'vendor/plain',effort:'high',tiers:['low','high']},
    {id:'grok-build-0.1',effort:'xhigh',tiers:['low','medium','high','xhigh']},
    {id:'openrouter/x-ai/grok-4.20',effort:'max',tiers:['none','low','medium','high','xhigh','max']},
    {id:'qwen3.8-27b',effort:'high',tiers:['low','medium','high']},
    {id:'openrouter/xiaomi/mimo-v2.6-flash-mopd',effort:'xhigh',tiers:['low','medium','high','xhigh']},
  ];
  const rows=cases.map(c=>({id:c.id,context_length:8192,max_output_tokens:1024,input_modalities:['text'],capabilities:{reasoning:true,tool_calling:true,effort_tiers:c.tiers},pricing:{input:1,output:2}}));
  const ctx:Record<string,unknown>={models:{current:()=>undefined},isIdle:()=>true,hasUI:false,ui:{notify:()=>{}},setInterval:()=>1,clearTimer:()=>{}};
  try {
    auth=await AuthStorage.create(join(root,'auth.db'));
    registry=new ModelRegistry(auth,join(root,'models.yml'),{
      ignoreLocalModelConfig:true,cacheDbPath:join(root,'models.db'),
      fetch:async()=>{throw new Error('Unexpected registry network request');},
    });
    ctx.modelRegistry=registry;
    const pi={
      on:(name:string,handler:Function)=>handlers.set(name,handler),
      registerCommand:()=>{},
      registerProvider:(name:string,config:ProviderConfig)=>registry!.registerProvider(name,{...config,apiKey:'fixture-key'},sourceId),
      setModel:async()=>true,
    };
    await installOmniRoute(pi as unknown as ExtensionAPI,{
      OMNIROUTE_BASE_URL:'https://router.example/v1',OMNIROUTE_API_KEY:'fixture-key',OMNIROUTE_INSPECT_REQUESTS:inspect,
    },async()=>Response.json({data:rows}));
    await handlers.get('session_start')!({},ctx);
    const observed=[];
    for(const c of cases) {
      const bodies:Record<string,unknown>[]=[];
      const hostModel=registry.find('omniroute',c.id);
      const events=streamSimple(hostModel!,context,{
        apiKey:'fixture-key',reasoning:c.effort as Effort,signal:AbortSignal.timeout(3000),
        fetch:async(_url,init)=>{
          bodies.push(JSON.parse(String(init?.body)));
          return new Response(frame({id:'r',object:'chat.completion.chunk',choices:[{index:0,delta:{role:'assistant',content:'ok'},finish_reason:null}]})+
            frame({id:'r',object:'chat.completion.chunk',choices:[{index:0,delta:{},finish_reason:'stop'}]})+'data: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
        },
      });
      for await(const _ of events){}
      expect((await events.result()).stopReason).toBe('stop');
      observed.push({id:c.id,requests:bodies.length,effort:bodies.at(-1)?.reasoning_effort??null,enableThinking:Object.hasOwn(bodies.at(-1)??{},'enable_thinking')});
    }
    expect(observed).toEqual(cases.map(c=>({id:c.id,requests:1,effort:c.effort,enableThinking:false})));
  } finally {
    await handlers.get('session_shutdown')?.({},ctx);
    registry?.unregisterProvider('omniroute');unregisterCustomApis(sourceId);auth?.close();
    await rm(root,{recursive:true,force:true});
  }
},15000);
}
