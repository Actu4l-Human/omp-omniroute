import test from 'node:test';
import assert from 'node:assert/strict';
import type {ExtensionAPI,ExtensionContext,ProviderConfig} from '@oh-my-pi/pi-coding-agent';
import {mapCatalog,readConfig} from '../src/catalog.ts';
import {carryCatalogAcceptance,recordCatalogAcceptance} from '../src/catalog-acceptance.ts';
import {RequestHistory} from '../src/history.ts';
import {registerOmniRouteProvider,sameCatalogAuthority,type Registration} from '../src/registration.ts';
import {ToolVisibility} from '../src/tool-visibility.ts';
import {sessionAccess} from '../src/session-access.ts';
import {isMagicEditSessionId,routeSession,SessionRoutes,type Session} from '../src/session-routing.ts';
import {sessionTag} from '../src/telemetry.ts';
import {completeOmniRouteArguments} from '../src/composer.ts';
import {randomUUID} from 'node:crypto';
import type {Model} from '@oh-my-pi/pi-ai';

const key='sensitive-fixture-identity';
test('separate catalogs without a credential witness are not one discovery authority',()=>{
  const config=readConfig({OMNIROUTE_BASE_URL:'https://loopback.invalid'});
  const catalog=mapCatalog({data:[{id:'model'}]},config);
  assert.equal(sameCatalogAuthority(catalog,catalog),true);
  assert.equal(sameCatalogAuthority(catalog,mapCatalog({data:[{id:'model'}]},config)),false);
});
test('offline discovery authority observes a failed credential change without resolving an operator key',async()=>{
  const config=readConfig({OMNIROUTE_BASE_URL:'https://loopback.invalid'});
  let registration:ProviderConfig|undefined,failed=false,reads=0;
  const pi={registerProvider:(_name:string,source:ProviderConfig)=>{registration=source;}} as unknown as ExtensionAPI;
  const credentials={generation:1};
  const ctx={models:{current:()=>undefined},sessionManager:{getSessionId:()=> 'authority-fixture'},modelRegistry:{
    getProviderWebSearch:()=>registration?.webSearch,authStorage:{credentials,keys:{source:()=>({kind:'config'})}},
    getApiKeyForProvider:async()=>assert.fail('Offline authority cannot resolve another key'),
  }} as unknown as ExtensionContext;
  const provider=await registerOmniRouteProvider(pi,config,async()=>{
    reads++;
    return failed?new Response(null,{status:503}):Response.json({data:[{id:'provider/known'}]});
  },{},()=>assert.fail('Offline authority cannot start inference'));
  provider.attach(ctx);
  try {
    const discover=registration!.fetchDynamicModels!;
    await discover('fixture-a');
    const first=provider.state.catalog,revision=provider.state.catalogScopeRevision;
    assert.equal(provider.catalogAuthority(ctx,first),'current');
    credentials.generation++;
    assert.equal(provider.catalogAuthority(ctx,first),'unknown');
    await discover('fixture-a');
    assert.equal(sameCatalogAuthority(provider.state.catalog,first),true);
    assert.equal(provider.state.catalogScopeRevision,revision);
    assert.equal(provider.catalogAuthority(ctx,first),'current');
    failed=true;
    await assert.rejects(discover('fixture-a'));
    assert.equal(provider.catalogAuthority(ctx,first),'current');
    await assert.rejects(discover('fixture-b'));
    assert.equal(provider.catalogAuthority(ctx,first),'different');
    assert.equal(provider.state.catalogScopeRevision,revision+1);
    failed=false;
    await discover('fixture-b');
    const second=provider.state.catalog;
    assert.equal(sameCatalogAuthority(first,second),false);
    assert.equal(provider.catalogAuthority(ctx,second),'current');
    await discover('fixture-a');
    assert.equal(provider.state.catalogScopeRevision,revision+2);
    assert.equal(reads,6);
  }finally{provider.detach();}
});

function setup(){
  let active=['read','omniroute_models','omniroute_ocr','unrelated'],credential=key,blocked=false;
  const events=new Map<string,Function>(),config=readConfig({OMNIROUTE_BASE_URL:'https://loopback.invalid',OMNIROUTE_COMPOSER:'true'});
  const catalog=mapCatalog({data:[{id:`unsafe/${key}`},{id:'provider/eligible',capabilities:{tool_calling:true}}]},config);
  const provider={state:{catalog,config,lastSuccess:10},inspection:new RequestHistory().bind('session-1','main'),
    ownsSource:()=>true,wireSessionId:()=> 'wire-1',ownsCatalog:(v:string)=>v===key} as unknown as Registration;
  const pi={getActiveTools:()=>active,setActiveTools:async(names:string[])=>{active=names;},on:(name:string,fn:Function)=>events.set(name,fn)} as unknown as ExtensionAPI;
  const credentials={generation:1};
  let source='config';
  const ctx={hasUI:true,mode:'tui',agent:{kind:'main'},models:{current:()=>({provider:'omniroute',id:'provider/eligible',supportsTools:true})},
    sessionManager:{getSessionId:()=> 'session-1'},modelRegistry:{authStorage:{credentials,keys:{source:()=>({kind:source})}},getApiKeyForProvider:async(_provider:string,_id:string,o:{recordAffinity:boolean})=>{
      assert.equal(o.recordAffinity,false);return credential;}}} as unknown as ExtensionContext;
  recordCatalogAcceptance(provider.state,catalog,ctx.modelRegistry);
  const service=sessionAccess(pi,{provider,fetchImpl:async()=>assert.fail('no network permitted'),
    insights:{signals:()=>blocked?{keyBlocked:true}:undefined} as never},new ToolVisibility(pi,[{name:'omniroute_ocr',access:'paid'},{name:'omniroute_models',access:'local'}]));
  const suggestions=(value:string)=>completeOmniRouteArguments('model',value,service.snapshot())?.map(row=>row.value);
  return {provider,credentials,service,ctx,get active(){return active;},mode:(status:string)=>events.get('mode_changed')!({state:{plan:{status}}},ctx),
    limit:(value:boolean)=>{blocked=value;},rotate(){credential='rotated';credentials.generation++;},
    override(){source='runtime';credential='other-key';},suggestions};
}
test('handoff does not re-enable native catalog access on a replaced host receipt',async()=>{
  const h=setup(),{state}=h.provider,{catalog}=state,registry=h.ctx.modelRegistry;
  Object.assign(state,{discoveryFloor:1,discoveryGeneration:2,controlRevision:0,catalogScopeRevision:0});
  const accepted={provider:'omniroute',source:'provider',status:'ok',stale:false,optional:false,models:['provider/eligible']} as const;
  let receipt={...accepted,models:[...accepted.models]};
  registry.getProviderDiscoveryState=()=>receipt;
  recordCatalogAcceptance(state,catalog,registry);
  await h.service.update(h.ctx);
  assert.deepEqual(h.suggestions('prov'),['provider/eligible']);
  const carry=carryCatalogAcceptance(state,registry);
  assert.ok(carry);
  state.discoveryFloor=++state.discoveryGeneration;
  receipt={...receipt}; // Same fields, but no longer the actual accepted result.
  carry();
  await h.service.update(h.ctx);
  assert.deepEqual(h.suggestions('prov'),[]);
  assert.ok(!h.active.includes('omniroute_models'));
});
test('handback preserves only a matching healthy offline projection of the accepted provider result',async()=>{
  for(const change of ['none','model','timestamp','stale','new receipt'] as const){
    const h=setup(),{state}=h.provider,registry=h.ctx.modelRegistry;
    Object.assign(state,{discoveryFloor:1,discoveryGeneration:2,controlRevision:0,catalogScopeRevision:0});
    const accepted={provider:'omniroute',source:'provider',status:'ok',stale:false,optional:false,fetchedAt:10,models:['provider/eligible']} as const;
    const live={...accepted,models:[...accepted.models]};
    const cached={...live,source:'cache',status:'cached',models:change==='model'?['provider/other']:[...accepted.models],
      stale:change==='stale',fetchedAt:change==='timestamp'?11:10} as const;
    let receipt:typeof live|typeof cached=live;
    registry.getProviderDiscoveryState=()=>receipt;
    recordCatalogAcceptance(state,state.catalog,registry);
    receipt=cached;
    const carry=carryCatalogAcceptance(state,registry);
    state.discoveryFloor=++state.discoveryGeneration;
    if(change==='new receipt')receipt={...cached};
    carry?.();
    await h.service.update(h.ctx);
    assert.deepEqual(h.suggestions('prov'),change==='none'?['provider/eligible']:[],change);
    assert.equal(h.active.includes('omniroute_models'),change==='none',change);
  }
});

test('a peer auth update during selection needs a stable same-key read to keep completions and tools',async()=>{
  for(const change of ['unrelated','other-key','moving']){
    const h=setup();
    let reads=0;
    h.ctx.modelRegistry.getApiKeyForProvider=async()=>{
      if(!reads++ || change==='moving')h.credentials.generation++;
      return change==='other-key' && reads>1?'different-fixture':key;
    };
    await h.service.update(h.ctx);
    const authorized=change==='unrelated';
    assert.deepEqual(h.suggestions('prov'),authorized?['provider/eligible']:[]);
    assert.equal(h.active.includes('omniroute_models'),authorized);
    assert.equal(reads,2);
  }
});

test('a runtime API-key override expires suggestions even without a stored credential generation change',async()=>{
  const h=setup();
  await h.service.update(h.ctx);
  assert.deepEqual(h.suggestions('prov'),['provider/eligible']);
  h.override();
  assert.deepEqual(h.suggestions('prov'),[]);
  await h.service.update(h.ctx);
  assert.deepEqual(h.active,['read','unrelated']);
});
test('live completions and tool availability expire with their credential; plan and spend switches never change unrelated tools',async()=>{
  const h=setup();await h.service.update(h.ctx);
  assert.deepEqual(h.suggestions('prov'),['provider/eligible']);
  assert.deepEqual(h.suggestions('omniroute/prov'),['omniroute/provider/eligible']);
  assert.ok(!h.suggestions('')?.some(x=>x.includes(key)));
  await h.mode('active');assert.deepEqual(h.active,['read','omniroute_models','unrelated']);
  await h.mode('inactive');assert.ok(h.active.includes('omniroute_ocr'));
  h.limit(true);await h.service.update(h.ctx);assert.ok(!h.active.includes('omniroute_ocr'));
  h.limit(false);await h.service.update(h.ctx);assert.ok(h.active.includes('omniroute_ocr'));
  h.rotate();assert.deepEqual(h.suggestions('prov'),[]);
  await h.service.update(h.ctx);assert.deepEqual(h.active,['read','unrelated']);
});

test('isMagicEditSessionId validates exact magic-edit:<uuid> ephemeral section session IDs',()=>{
  assert.equal(isMagicEditSessionId(`magic-edit:${randomUUID()}`),true);
  assert.equal(isMagicEditSessionId('magic-edit:550e8400-e29b-41d4-a716-446655440000'),true);
  assert.equal(isMagicEditSessionId('magic-edit:01965A7D-0800-7000-8000-000000000001'),true);
  for(const invalid of [
    undefined,'','magic-edit:','magic-edit:not-a-uuid','550e8400-e29b-41d4-a716-446655440000',
    'magic-edit:00000000-0000-0000-8000-000000000000',
    'magic-edit:550e8400-e29b-41d4-0716-446655440000',
    'magic-edit:550e8400-e29b-41d4-a716-446655440000:extra',
    'other:550e8400-e29b-41d4-a716-446655440000',
  ]){
    assert.equal(isMagicEditSessionId(invalid),false,String(invalid));
  }
});

test('routeSession routes parallel magic-edit:<uuid> calls as ephemeral children of main without stealing stateful primary tracking',t=>{
  const baseUrl='https://loopback.invalid/v1';
  const model={id:'provider/eligible',provider:'omniroute',api:'openai-completions',kind:'chat',baseUrl,
    cost:{input:1,output:2,cacheRead:0,cacheWrite:0},identity:{}} as unknown as Model;
  const routes=new SessionRoutes(baseUrl);
  const registry={find:(provider:string,id:string)=>provider==='omniroute' && id===model.id?model:undefined} as unknown as ExtensionContext['modelRegistry'];
  routes.guard.start(registry,{fetcher:async()=>[],search:{} as never,baseUrl},()=>{},()=>{});
  routes.remember(model);
  const history=new RequestHistory();
  const noop=(()=>{throw new Error('noop');}) as unknown as NonNullable<Session['stream']>;
  const makeChild=(owner:'main'|'sub')=>(id:string):Session=>({
    id,wireId:id,synthetic:false,agent:'sub',inspection:history.bind(`${owner}:${id}`,'sub'),stream:noop,
  });
  const main:Session={
    id:'transcript-main',foreground:true,synthetic:false,agent:'main',
    selected:()=>model,inspection:history.bind('transcript-main','main'),stream:noop,child:makeChild('main'),
  };
  routes.attach(registry,main);
  t.after(()=>routes.detach(main,false));

  // 1. Interactive foreground turn establishes stateful primary wire tracking on mainMap.
  const mainMap=new Map<string,{close():void}>();
  const mainWire='01965a7d-0800-7000-8000-000000000010';
  const stall=new AbortController().signal;
  assert.equal(routeSession(model,{sessionId:mainWire,providerSessionState:mainMap,stallSignal:stall},routes),main);
  assert.equal(main.stateful,true);
  assert.equal(main.wireId,mainWire);
  assert.equal(main.wireState?.map,mainMap);
  assert.equal(mainMap.size,1);

  // 2. Parallel magic-edit:<uuidV4> calls with fresh Maps succeed as distinct ephemeral children and leave mainMap intact.
  const sectionA=`magic-edit:${randomUUID()}`,sectionB=`magic-edit:${randomUUID()}`;
  const mapA=new Map<string,{close():void}>(),mapB=new Map<string,{close():void}>();
  const routedA=routeSession(model,{sessionId:sectionA,providerSessionState:mapA},routes);
  const routedB=routeSession(model,{sessionId:sectionB,providerSessionState:mapB},routes);
  assert.notEqual(typeof routedA,'string');
  assert.notEqual(typeof routedB,'string');
  const childA=routedA as Session,childB=routedB as Session;
  assert.notEqual(childA,main);
  assert.notEqual(childB,main);
  assert.equal(childA.agent,'sub');
  assert.equal(childB.agent,'sub');
  assert.equal(childA.wireId,sectionA);
  assert.equal(childB.wireId,sectionB);
  assert.notEqual(sessionTag(childA.wireId!),sessionTag(childB.wireId!));
  assert.match(sessionTag(childA.wireId!),/^omp-[0-9a-f]{32}$/);
  assert.equal(mapA.size,0);
  assert.equal(mapB.size,0);
  assert.equal(main.wireId,mainWire);
  assert.equal(main.wireState?.map,mainMap);
  assert.equal(routes.wireId(main),mainWire);

  // Subsequent interactive turn on mainMap continues seamlessly.
  assert.equal(routeSession(model,{sessionId:mainWire,providerSessionState:mainMap,stallSignal:stall},routes),main);

  // 3. Concurrent attached subagent (candidates.length > 1): magic-edit:<uuidV4> narrows to main and succeeds.
  const sub:Session={
    id:'transcript-sub',foreground:true,synthetic:false,agent:'sub',
    selected:()=>model,inspection:history.bind('transcript-sub','sub'),stream:noop,child:()=>assert.fail('must narrow to main, not sub'),
  };
  routes.attach(registry,sub);
  t.after(()=>routes.detach(sub,false));
  const subMap=new Map<string,{close():void}>();
  const subWire='01965a7d-0800-7000-8000-000000000020';
  assert.equal(routeSession(model,{sessionId:subWire,providerSessionState:subMap,stallSignal:stall},routes),sub);
  assert.equal(sub.stateful,true);

  const sectionC=`magic-edit:${randomUUID()}`;
  const routedC=routeSession(model,{sessionId:sectionC,providerSessionState:new Map()},routes) as Session;
  assert.equal(routedC.wireId,sectionC);
  assert.equal(main.wireId,mainWire);
  assert.equal(sub.wireId,subWire);

  // 4. Spoofed interactive turn (stallSignal present), malformed magic-edit ID, or reused/parented Map still refuses!
  assert.throws(()=>routeSession(model,{sessionId:`magic-edit:${randomUUID()}`,providerSessionState:new Map(),stallSignal:stall},routes),/refusing dispatch/i);
  assert.throws(()=>routeSession(model,{sessionId:'magic-edit:not-a-uuid',providerSessionState:new Map()},routes),/refusing dispatch/i);
  assert.throws(()=>routeSession(model,{sessionId:`magic-edit:${randomUUID()}`,providerSessionState:mainMap},routes),/refusing dispatch/i);
  assert.throws(()=>routeSession(model,{sessionId:`magic-edit:${randomUUID()}`,providerSessionState:new Map(),parentSessionId:mainWire},routes),/refusing dispatch/i);
  assert.throws(()=>routeSession(model,{sessionId:'unlinked-random-session',providerSessionState:new Map()},routes),/refusing dispatch/i);
});
