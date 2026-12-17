import {expect,test} from 'bun:test';
import {setImmediate} from 'node:timers/promises';
import type {ExtensionAPI,ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import {bubbleEvent,pathTo} from '@oh-my-pi/pi-tui/dispatch';
import {Reconciler} from '@oh-my-pi/pi-tui/native/reconcile';
import {createTestTerminal,type TestTerminal} from '@oh-my-pi/pi-tui/testing/terminal';
import {signal,type Signal,type UiNode} from '@oh-my-pi/pi-tui';
import {readConfig} from '../src/catalog.ts';
import {RequestHistory,type RequestInspection} from '../src/history.ts';
import type {Registration} from '../src/registration.ts';
import {openRequestInspector,registerUsageWidget,updateUsageWidget} from '../src/request-tools.ts';
import {createRequestObserver} from '../src/telemetry.ts';
import type {UsageInsights} from '../src/usage-insights.ts';

function observed(requested:string,failed=false) {
  const observer=createRequestObserver(requested,'estimated',0,['private-id','fixture-private-key']);
  observer.payload({service_tier:'priority',messages:[{content:'private-prompt'}]});
  if(!failed){
    observer.retry({status:429,delayMs:100});
    observer.discarded({usage:{totalTokens:5}},'provider-error');
  }
  observer.response({status:failed?503:200,headers:failed?{'x-omniroute-model':'omp-0123456789abcdef0123456789abcdef'}:{
    'x-omniroute-model':'gateway-model','x-omniroute-provider':'gateway-provider','x-omniroute-fallback-attempts':'2',
    'x-omniroute-request-id':'private-id','x-omniroute-cost-saved':'0.08','set-cookie':'private-cookie',
    'anthropic-ratelimit-requests-limit':'private-header',
  }});
  if(!failed){
    observer.sse(JSON.stringify({model:'response-model',service_tier:'default',choices:[{delta:{tool_calls:[{function:{arguments:'private-tool-args'}}]}}],
      usage:{cost:0.013,completion_tokens_details:{reasoning_tokens:23}}}));
    observer.delta('text',120);
  }
  return observer.finish(failed?{stopReason:'error'}:{stopReason:'stop',usage:{input:111,output:45,cacheRead:19,cacheWrite:2,totalTokens:177}},250,failed?null:0.02);
}

async function display(inspection:RequestInspection,exercise:(term:TestTerminal,screen:()=>string,size:Signal<{columns:number;rows:number}>)=>void){
  const size=signal({columns:112,rows:34});
  const ctx={hasUI:true,mode:'tui',ui:{custom:async(factory:(host:{size:typeof size},theme:undefined,keys:undefined,done:()=>void)=>Promise<UiNode>)=>{
    const {promise,resolve}=Promise.withResolvers<void>();
    const root=await factory({size},undefined,undefined,resolve);
    const term=createTestTerminal(()=>({layer:root}),size());
    try{
      term.focus(root);
      exercise(term,()=>{term.render();return term.screen().join('\n');},size);
      term.press('q');
      await promise;
    }finally{term.dispose();}
  }}} as unknown as ExtensionContext;
  expect(await openRequestInspector(ctx,inspection)).toBe(true);
}

test('local inspector scopes history, distinguishes evidence, and never serializes private metadata to Tern',async()=>{
  const history=new RequestHistory();
  const active=history.bind('private-session','main');
  const other=history.bind('private-other','sub');
  active.record(observed('requested-model'));
  other.record(observed('failed-model',true));
  await display(active,(term,screen,size)=>{
    expect(screen()).toContain('failed-model');
    expect(screen()).toContain('requested-model');
    term.press('down');term.press('enter');
    expect(screen()).toContain('gateway-model');
    expect(screen()).not.toContain('failed-model');
    term.press('escape');term.press('right');
    expect(screen()).not.toContain('failed-model');
    term.press('enter');
    let detail=screen();
    for(const value of ['requested-model','gateway-model','gateway-provider','response-model','250 ms','120 ms','111','45','23','19','$0.013','$0.02','$0.08','priority','default']){
      expect(detail).toContain(value);
    }
    expect(detail).toMatch(/Fallback attempts\s+2/i);
    expect(detail).toMatch(/Discarded attempts\s+1/i);
    expect(detail).toMatch(/Retries\s+1/i);
    const wire=new Reconciler(term.surface,'requests',{cols:()=>112,rows:()=>34,hasFeature:()=>false},()=>{});
    try{
      const patches=JSON.stringify(wire.reconcile().ops);
      expect(patches).toContain('gateway-provider');
      expect(patches).not.toMatch(/private-|omp-[0-9a-f]{32}/);
      term.press('escape');
      wire.reconcile();
      const roots=term.surface.layer();
      const scopes=roots.flatMap(root=>root.children()).flatMap(row=>row.children()).find(node=>node.kind==='tabs');
      if(!scopes)throw new Error('No scope tabs');
      bubbleEvent(pathTo(roots,scopes),{type:'select',key:wire.idOf(scopes)!,item:'failed'});
      expect(screen()).not.toContain('requested-model');
      term.press('enter');
      detail=screen();
      expect(detail).toContain('503');
      expect(detail).not.toMatch(/0\.013|Fallback attempts\s+2|omp-[0-9a-f]{32}/);
    }finally{wire.dispose();}
    term.press('escape');term.press('left');term.press('s');
    expect(screen()).toContain('$0.013');
    expect(screen()).toContain('$0.08');
    size.set({columns:48,rows:18});term.resize(48,18);
    expect(screen()).toContain('Summary');
    term.press('escape');term.press('enter');
    expect(screen()).toContain('Requested');
    term.press('end');
    expect(screen()).toMatch(/Retries|Discarded|Back/);
  });
});

test('headless and unsupported custom UI retain text fallback',async()=>{
  const inspection=new RequestHistory().bind('fixture','main');
  expect(await openRequestInspector({hasUI:false} as ExtensionContext,inspection)).toBe(false);
  expect(await openRequestInspector({hasUI:true,ui:{custom:async()=>{}}} as unknown as ExtensionContext,inspection)).toBe(false);
});

function widget(options:{enabled?:boolean;alerts?:boolean}={}){
  const session='private-session',mainConfig=readConfig({OMNIROUTE_BASE_URL:'http://127.0.0.1:20128/v1',
    OMNIROUTE_STATUS_WIDGET:String(!!options.enabled),OMNIROUTE_QUOTA_ALERTS:String(!!options.alerts)});
  const history=new RequestHistory();
  let inspection=history.bind(session,'main'),active=true,model={provider:'omniroute',id:'requested-model',baseUrl:mainConfig.baseUrl};
  let effective='fixture-effective-key',wire='wire-session',generation=1,apiReads=0;
  let nowUntil=Date.now()+60_000;
  let resolveKey:((value:string)=>void)|undefined;
  let hold=false;
  const input={mode:'tui',hasUI:true,agent:{kind:'main'},models:{current:()=>model},
    sessionManager:{getSessionId:()=>session},modelRegistry:{authStorage:{credentials:{get generation(){return generation;}}},
      getApiKeyForProvider:async(_provider:string,id:string)=>{
        expect(id).toBe(wire);apiReads++;
        if(!hold)return effective;
        const {promise,resolve}=Promise.withResolvers<string>();
        resolveKey=resolve;
        return promise;
      }},
    ui:{setWidget:(_id:string,content:readonly string[]|undefined,options?:{placement:string})=>{
      if(content)expect(options?.placement).toBe('aboveEditor');
      visible=content?.join('\n')??'';
    },notify:(message:string,type:string)=>notices.push({type,message})},
    setInterval:(tick:()=>void)=>{ticks.add(tick);return tick;},clearTimer:(tick:()=>void)=>{ticks.delete(tick);}};
  const ctx=input as unknown as ExtensionContext;
  const state={config:mainConfig,lastSuccess:1,lastGood:true};
  const provider={state,get inspection(){return inspection;},ownsSource:(context:ExtensionContext)=>active && context.modelRegistry===ctx.modelRegistry,
    wireSessionId:()=>wire} as unknown as Registration;
  type Observe=Parameters<UsageInsights['subscribe']>[0];
  const observers=new Set<Observe>(),notices:{type:string;message:string}[]=[],ticks=new Set<()=>void>();
  let visible='',quota:string|undefined;
  const insights={subscribe:(observer:Observe)=>{observers.add(observer);return ()=>observers.delete(observer);},
    hasCachedSummary:()=>!!quota && nowUntil>Date.now(),
    cachedSummary:(key:string)=>key===effective && quota?{text:quota,expiresAt:nowUntil}:undefined} as unknown as UsageInsights;
  let command:Parameters<ExtensionAPI['registerCommand']>[1]['handler'];
  let changeView:(event:{agentId?:string},ctx:ExtensionContext)=>void;
  registerUsageWidget({
    registerCommand:(_name:string,options:Parameters<ExtensionAPI['registerCommand']>[1])=>{command=options.handler;},
    on:(_event:string,handler:typeof changeView)=>{changeView=handler;},
  } as unknown as ExtensionAPI,provider,insights);
  function observe(key:string,summary:string,warning?:string){quota=summary;for(const observer of observers)observer(key,summary,warning);}
  return {ctx,provider,state,notices,ticks,observe,get visible(){return visible;},get inspection(){return inspection;},get apiReads(){return apiReads;},
    select:(p:string,id:string,baseUrl=mainConfig.baseUrl)=>{model={provider:p,id,baseUrl};},
    showAgent:(agentId?:string)=>changeView({agentId},ctx),
    expire:()=>{nowUntil=Date.now()-1;},
    block:()=>{hold=true;},resolve:(key:string)=>{hold=false;resolveKey!(key);},
    rotate:()=>{generation++;effective='fixture-new-key';}, deactivate:()=>{active=false;},
    switchSession:()=>{inspection.detach();inspection=history.bind('private-next','main');wire='different-wire';updateUsageWidget(provider,ctx,'reset');},
    command:(args:string)=>command(args,ctx as Parameters<typeof command>[1]),tick:()=>{for(const tick of ticks)tick();}};
}

test('opt-in above-editor widget updates and clears on model, session, credential, and inspection transitions',async()=>{
  const h=widget();
  h.inspection.record(observed('requested-model'));
  updateUsageWidget(h.provider,h.ctx,'reset');
  expect(h.visible).toBe('');expect(h.ticks.size).toBe(0);
  await h.command('on');
  expect(h.visible).toMatch(/OmniRoute.*reachable/i);
  // No new requests were observed after enabling; the same active selection is safe to display.
  expect(h.visible).toMatch(/gateway-provider.*gateway-model/);
  h.select('omniroute','requested-model','https://different.example/v1');h.tick();expect(h.visible).toBe('');
  h.select('omniroute','requested-model');h.tick();expect(h.visible).not.toContain('gateway-model');
  h.inspection.record(observed('requested-model'));h.tick();
  expect(h.visible).toMatch(/priority.*default/);
  expect(h.visible).toMatch(/observed.*\$0\.026/i);
  h.observe('fixture-effective-key','Claude 12% left');await setImmediate();
  expect(h.visible).toMatch(/cached.*12%/i);
  h.rotate();h.tick();expect(h.visible).not.toMatch(/12%|gateway-model|\$0\.026/);
  h.select('another-provider','other');h.tick();expect(h.visible).toBe('');
  h.select('omniroute','different-model');h.tick();expect(h.visible).not.toContain('gateway-model');
  h.switchSession();expect(h.visible).not.toContain('$0.013');
  h.inspection.record(observed('different-model'));
  updateUsageWidget(h.provider,h.ctx);
  expect(h.visible).toContain('gateway-model');
  h.state.config.inspectRequests=false;
  updateUsageWidget(h.provider,h.ctx);
  expect(h.visible).toBe('');
  h.state.config.inspectRequests=true;
  updateUsageWidget(h.provider,h.ctx);
  expect(h.visible).not.toContain('gateway-model');
  await h.command('off');expect(h.visible).toBe('');expect(h.ticks.size).toBe(0);
  expect(h.apiReads).toBe(1);
  updateUsageWidget(h.provider,h.ctx,'shutdown');
});

test('explicitly enabling the widget reuses only the matching unexpired quota snapshot',async()=>{
  const h=widget();
  updateUsageWidget(h.provider,h.ctx,'reset');
  h.observe('fixture-effective-key','Claude 8% left');
  expect(h.apiReads).toBe(0);
  await h.command('on');await setImmediate();
  expect(h.visible).toContain('Cached quota · Claude 8% left');
  h.expire();h.observe('fixture-effective-key','Claude 8% left');await setImmediate();
  expect(h.visible).not.toContain('Cached quota');
  h.showAgent('child');expect(h.visible).toBe('');expect(h.ticks.size).toBe(0);
  h.showAgent();expect(h.visible).toContain('OmniRoute');
  updateUsageWidget(h.provider,h.ctx,'shutdown');
  expect(h.visible).toBe('');expect(h.ticks.size).toBe(0);
});

test('quota alerts work with the widget off and drop mismatched, duplicate, and retired observations',async()=>{
  const h=widget({alerts:true});
  updateUsageWidget(h.provider,h.ctx,'reset');
  h.observe('wrong-key','','Exceeded Claude weekly');await setImmediate();
  expect(h.notices).toEqual([]);
  h.observe('fixture-effective-key','Claude 1% left','Exceeded Claude weekly');await setImmediate();
  h.observe('fixture-effective-key','Claude 0% left','Exceeded Claude weekly');await setImmediate();
  expect(h.notices).toEqual([{type:'warning',message:expect.stringContaining('Exceeded Claude weekly')}]);
  h.block();h.observe('fixture-effective-key','','Exceeded Z.AI daily');
  h.switchSession();h.resolve('fixture-effective-key');await setImmediate();
  expect(h.notices).toHaveLength(1);
  h.showAgent('child');h.observe('fixture-effective-key','','Exceeded Gemini daily');await setImmediate();
  expect(h.notices).toHaveLength(1);
  h.showAgent();h.deactivate();h.observe('fixture-effective-key','','Exceeded Gemini daily');await setImmediate();
  expect(h.notices).toHaveLength(1);
  expect(h.visible).toBe('');expect(h.ticks.size).toBe(0);
  updateUsageWidget(h.provider,h.ctx,'shutdown');
});
