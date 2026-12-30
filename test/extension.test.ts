import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import { installOmniRoute } from '../src/install.ts';
import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent';
const env = { OMNIROUTE_BASE_URL:'http://127.0.0.1:20128/v1', OMNIROUTE_API_KEY:'test-key' };
type DiscoveryFetch=(...args:Parameters<typeof fetch>)=>ReturnType<typeof fetch>;
function harness(fetchImpl:DiscoveryFetch,selectModel:(model:any)=>Promise<boolean>=async()=>true,settings:Record<string,string>={}) {
  const handlers = new Map<string,Function>(); const commands = new Map<string,any>();
  let provider:any; let registrations=0; const notices:string[]=[];const noticeTypes:string[]=[];const statuses:string[]=[]; const timers:Function[]=[];let clears=0;
  const timeouts=new Map<number,Function>();let timeoutId=0;let registry:any[]=[];const selections:any[]=[];
  let discoveryKey=settings.OMNIROUTE_API_KEY??env.OMNIROUTE_API_KEY;
  const ctx:any={ui:{notify:(s:string,type:string)=>{notices.push(s);noticeTypes.push(type);},setStatus:(_id:string,status:string)=>statuses.push(status)},isIdle:()=>true,
    models:{current:()=>ctx.model,list:()=>[]},
    setInterval:(f:Function)=>{timers.push(f);return -timers.length;},
    setTimeout:(f:Function)=>{const id=++timeoutId;timeouts.set(id,()=>{timeouts.delete(id);return f();});return id;},
    clearTimer:(id:number)=>{clears++;timeouts.delete(id);},
    sessionManager:{getSessionId:()=>'fixture-session'},
    modelRegistry:{getApiKeyForProvider:async()=>discoveryKey,hasConcreteAuth:()=>true,isSelectorSuppressed:()=>false,getAvailableForProviders:()=>[],
      refreshDiscoverableProviders:async(ids:string[],strategy:string)=>{
        assert.deepEqual(ids,['omniroute']);assert.equal(strategy,'online');
        try {registry=(await provider.fetchDynamicModels(discoveryKey)).map((model:any)=>({...model,provider:'omniroute'}));} catch { /* OMP retains last-good rows. */ }
      },find:(provider:string,id:string)=>registry.find(model=>model.provider===provider && model.id===id)}, hasUI:true};
  const pi:any={on(name:string,fn:Function){
      const previous=handlers.get(name);
      handlers.set(name,previous?async(...args:unknown[])=>{const result=await previous(...args);return await fn(...args)??result;}:fn);
    },registerCommand:(name:string,opts:any)=>commands.set(name,opts),registerComposerShape:()=>{},
    setModel:async(model:any)=>{if(!await selectModel(model))return false;selections.push(model);ctx.model=model;return true;},
    registerProvider:(name:string,p:any)=>{assert.equal(name,'omniroute');provider=p;registrations++;}};
  return {install:()=>installOmniRoute(pi as ExtensionAPI,{...env,...settings},fetchImpl as typeof fetch,(()=>{throw new Error('not used in lifecycle tests');})),handlers,commands,ctx,notices,noticeTypes,statuses,timers,timeouts,selections,
    setDiscoveryKey:(key:string)=>{discoveryKey=key;},get registry(){return registry;},get provider(){return provider;},get registrations(){return registrations;},get clears(){return clears;}};
}
test('registers exactly one env-auth provider and uses scoped periodic refresh with cleanup',async()=>{
  const requests:string[]=[];
  const h=harness(async url=>{requests.push(String(url));return Response.json({data:[{id:'m'}]});});
  await h.install();assert.equal(h.registrations,1);
  assert.equal(h.provider.apiKey,'OMNIROUTE_API_KEY');assert.equal(h.provider.authHeader,true);
  assert.equal(typeof h.provider.stream,'function');
  await h.handlers.get('session_start')!({},h.ctx);assert.equal(h.timers.length,1);
  await h.timers[0]();
  const firstPage='http://127.0.0.1:20128/v1/models?limit=500';
  assert.deepEqual(requests,[firstPage,firstPage]);
  await h.commands.get('omniroute').handler('status',h.ctx);assert.match(h.notices.at(-1)!,/1 model/);
  await h.handlers.get('session_shutdown')!({},h.ctx);assert.equal(h.clears,1);
});
test('an online pass that bypasses extension discovery cannot confirm freshness or a missing selection',async()=>{
  let calls=0;
  const h=harness(async()=>{calls++;return Response.json({data:[{id:calls===1?'old':'new'}]});});
  await h.install();await h.handlers.get('session_start')!({},h.ctx);
  const refresh=h.ctx.modelRegistry.refreshDiscoverableProviders;
  const selected=h.ctx.model={provider:'omniroute',id:'new',api:'omniroute-chat'};
  // A models.yml discovery manager can satisfy OMP's pass without calling the extension.
  h.ctx.modelRegistry.refreshDiscoverableProviders=async()=>{};
  await h.commands.get('omniroute').handler('status refresh',h.ctx);
  await h.commands.get('omniroute').handler('status',h.ctx);
  assert.deepEqual(h.noticeTypes,['warning','warning']);
  for(const notice of h.notices){
    assert.match(notice,/configured discovery.*shadow/i);
    assert.match(notice,/catalog freshness: unknown/i);
    assert.match(notice,/selected model: unknown/i);
  }
  assert.match(h.statuses.at(-1)!,/discovery/i);
  assert.doesNotMatch(h.notices.join('\n'),/absent|missing|catalog changed/i);
  assert.equal(h.ctx.model,selected);assert.equal(h.selections.length,0);assert.equal(calls,1);
  h.ctx.modelRegistry.refreshDiscoverableProviders=refresh;
  await h.commands.get('omniroute').handler('status refresh',h.ctx);
  assert.equal(h.noticeTypes.at(-1),'info');assert.match(h.notices.at(-1)!,/catalog freshness: unconfirmed/i);
  assert.match(h.notices.at(-1)!,/selected model: compatible/i);
  assert.doesNotMatch(h.notices.at(-1)!,/shadow/i);
  assert.equal(h.ctx.model.id,'new');assert.equal(calls,2);
  await h.handlers.get('session_shutdown')!({},h.ctx);
});
test('status distinguishes a server fallback from failed discovery and reports live interception readiness offline',async()=>{
  let calls=0;
  const h=harness(async()=>Response.json({data:[{id:'m'}]},{headers:{'X-OmniRoute-Catalog':++calls===1?'last-good':'fresh'}}));
  await h.install();await h.handlers.get('session_start')!({},h.ctx);
  h.ctx.model=h.registry[0];
  await h.commands.get('omniroute').handler('status',h.ctx);
  const notice=h.notices.at(-1)!;
  assert.match(notice,/connectivity: reachable/i);assert.match(notice,/credentials:.*catalog/i);
  assert.match(notice,/catalog freshness: last-good/i);assert.match(h.statuses.at(-1)!,/last-good/i);
  assert.match(notice,/catalog GET succeeded; inference not tested/i);
  assert.match(notice,/last successful catalog GET without a reported fallback: none/i);assert.match(h.statuses.at(-1)!,/reachable/i);
  assert.match(notice,/selected model: compatible with chat in last-good catalog/i);
  assert.match(notice,/chat interception: ready/i);assert.match(notice,/permissions: unknown.*\/omniroute doctor/i);
  assert.doesNotMatch(notice,/refresh failed/i);assert.equal(h.noticeTypes.at(-1),'warning');
  h.ctx.model={...h.ctx.model,api:'omniroute-chat'};
  await h.commands.get('omniroute').handler('status',h.ctx);
  assert.match(h.notices.at(-1)!,/chat interception: not ready/i);assert.equal(calls,1);
  await h.commands.get('omniroute').handler('status refresh',h.ctx);
  assert.match(h.notices.at(-1)!,/catalog freshness: unconfirmed/i);assert.doesNotMatch(h.notices.at(-1)!,/last-good/i);
  assert.equal(h.noticeTypes.at(-1),'info');assert.equal(calls,2);
  await h.handlers.get('session_shutdown')!({},h.ctx);
});
test('network failure after a first server fallback reports an unreachable gateway and a retained stale catalog',async()=>{
  let calls=0;
  const h=harness(async()=>{
    if(++calls>1)throw new TypeError('offline');
    return Response.json({data:[{id:'cached'}]},{headers:{'X-OmniRoute-Catalog':'last-good'}});
  });
  await h.install();await h.handlers.get('session_start')!({},h.ctx);
  h.ctx.model=h.registry[0];
  await h.timers[0]();
  await h.commands.get('omniroute').handler('status',h.ctx);
  const notice=h.notices.at(-1)!;
  assert.match(notice,/connectivity: unreachable/i);assert.match(notice,/credentials: unknown/i);
  assert.match(notice,/catalog freshness: stale.*retained.*last-good/i);
  assert.match(notice,/last successful catalog GET without a reported fallback: none/i);assert.match(notice,/refresh failed:.*network/i);
  assert.match(notice,/selected model: unknown/i);assert.doesNotMatch(notice,/catalog GET succeeded/i);
  assert.equal(h.statuses.at(-1),'omniroute: gateway unreachable');
  assert.equal(h.noticeTypes.at(-1),'warning');assert.equal(calls,2);
  await h.handlers.get('session_shutdown')!({},h.ctx);
});
test('a partial response keeps the selected roster and change baseline until the next complete discovery',async t=>{
  const replies=[
    Response.json({data:[{id:'working'}]}),
    Response.json({data:[{id:'partial-only'}]},{headers:{'X-OmniRoute-Catalog-Status':'partial'}}),
    Response.json({data:[{id:'working'},{id:'new'}]},{headers:{'X-OmniRoute-Catalog-Status':'complete'}}),
  ];
  const h=harness(async()=>replies.shift()!);
  await h.install();
  t.after(()=>h.handlers.get('session_shutdown')!({},h.ctx));
  await h.handlers.get('session_start')!({},h.ctx);
  const selected=h.ctx.model=h.registry[0];
  const command=h.commands.get('omniroute').handler;
  await command('status refresh',h.ctx);
  assert.deepEqual(h.registry.map(row=>row.id),['working']);
  assert.equal(h.ctx.model,selected);
  assert.match(h.notices.at(-1)!,/refresh failed:.*incomplete/i);
  assert.doesNotMatch(h.notices.join('\n'),/selected model: missing|partial-only/i);
  await command('status refresh',h.ctx);
  assert.deepEqual(h.registry.map(row=>row.id),['working','new']);
  await command('status changes',h.ctx);
  assert.match(h.notices.at(-1)!,/\bnew\b/);
  assert.doesNotMatch(h.notices.at(-1)!,/partial-only|working/);
});
test('a stale snapshot cannot advance the unmarked GET timestamp or establish that a selected model is missing',async(t)=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-01-01T00:00:00Z')});
  let stale=false;
  const h=harness(async()=>stale?Response.json({data:[]},{headers:{'X-OmniRoute-Catalog':'stale'}}):Response.json({data:[{id:'m'}]}));
  await h.install();await h.handlers.get('session_start')!({},h.ctx);
  const selected=h.ctx.model=h.registry[0];
  t.mock.timers.tick(60_000);stale=true;
  await h.commands.get('omniroute').handler('status refresh',h.ctx);
  const notice=h.notices.at(-1)!;
  assert.match(notice,/last successful catalog GET without a reported fallback: 2026-01-01T00:00:00\.000Z/i);
  assert.match(notice,/catalog freshness: last-good/i);assert.match(notice,/selected model: unknown/i);
  assert.doesNotMatch(h.notices.join('\n'),/absent|missing/i);
  assert.doesNotMatch(h.statuses.at(-1)!,/missing/i);assert.equal(h.ctx.model,selected);assert.deepEqual(h.selections,[]);
  await h.handlers.get('session_shutdown')!({},h.ctx);
});
for(const idle of [true,false])test(`a last-good ${idle?'refresh':'F5 during a queued refresh'} cannot write selected model metadata`,async t=>{
  let marked=false,rate=1,isIdle=true;
  const id='relay/exact:high';
  const h=harness(async()=>Response.json({data:[{id,pricing:{input:rate,output:2}}]},
    {headers:marked?{'X-OmniRoute-Catalog':'last-good'}:{}}));
  h.ctx.isIdle=()=>isIdle;
  await h.install();await h.handlers.get('session_start')!({},h.ctx);
  t.after(()=>h.handlers.get('session_shutdown')!({},h.ctx));
  const selected=h.ctx.model=h.registry[0];
  const command=h.commands.get('omniroute').handler;
  if(!idle){
    isIdle=false;rate=2;
    await h.timers[0]();
    assert.equal(h.timeouts.size,1);
  }
  marked=true;rate=3;
  if(idle)await command('status refresh',h.ctx);
  else {
    await h.ctx.modelRegistry.refreshDiscoverableProviders(['omniroute'],'online');
    isIdle=true;await [...h.timeouts.values()][0]();
  }
  assert.equal(h.registry[0].cost.input,3);
  assert.equal(h.ctx.model,selected);
  assert.deepEqual(h.selections,[]);assert.equal(h.timeouts.size,0);
  await command('status',h.ctx);
  assert.match(h.notices.at(-1)!,/last-good.*|server fallback/i);
  assert.match(h.notices.at(-1)!,/metadata.*(not applied|deferred)/i);
  assert.doesNotMatch(h.notices.at(-1)!,/waiting for the session/i);
  assert.ok(!(h.commands.get('omniroute').getArgumentCompletions('model relay/')??[]).length,'last-good cannot authorize fresh suggestions');
  marked=false;rate=1;
  await command('status refresh',h.ctx);
  assert.deepEqual(h.selections,[]);
});

test('identical last-good payload does not replace the selected model or authorize fresh-only policy',async t=>{
  const root=await mkdtemp(join(tmpdir(),'omniroute-catalog-policy-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const overrides=join(root,'overrides.json'),id='relay/verified';
  await writeFile(overrides,JSON.stringify({[id]:{max_context_window:16000}}));
  const body={data:[{id,context_length:8192,pricing:{input:1,output:2}}]};
  let marked=false;
  const h=harness(async()=>Response.json(body,{headers:marked?{'X-OmniRoute-Catalog':'last-good'}:{}}),undefined,
    {OMNIROUTE_OVERRIDES_FILE:overrides});
  await h.install();await h.handlers.get('session_start')!({},h.ctx);
  t.after(()=>h.handlers.get('session_shutdown')!({},h.ctx));
  const selected=h.ctx.model=h.registry[0],command=h.commands.get('omniroute');
  assert.equal(selected.maxContextWindow,16000);
  marked=true;await h.timers[0]();
  assert.equal(h.registry[0].maxContextWindow,undefined);
  assert.equal(h.ctx.model,selected);
  assert.deepEqual(command.getArgumentCompletions('model relay/')??[],[]);
  marked=false;await h.timers[0]();
  assert.equal(h.registry[0].maxContextWindow,16000);
  assert.equal(h.ctx.model,selected);
  assert.deepEqual(h.selections,[]);
  await command.handler('status changes',h.ctx);
  assert.match(h.notices.at(-1)!,/No catalog changes observed/);
});

test('a marked fallback retains a restrictive maximum without enabling stale promotion or a larger tier',async t=>{
  const root=await mkdtemp(join(tmpdir(),'omniroute-stale-window-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const overrides=join(root,'overrides.json'),id='relay/tiered';
  await writeFile(overrides,JSON.stringify({[id]:{max_context_window:500000,context_promotion_target:'omniroute/relay/large'}}));
  let stale=false,cap=872000;
  const h=harness(async()=>Response.json({data:[{id,context_window:272000,max_context_window:872000,context_length:872000,max_input_tokens:cap},
    {id:'relay/large',context_length:1000000}]},{headers:stale?{'X-OmniRoute-Catalog':'last-good'}:{}}),undefined,{OMNIROUTE_OVERRIDES_FILE:overrides});
  await h.install();t.after(()=>h.handlers.get('session_shutdown')!({},h.ctx));
  await h.handlers.get('session_start')!({},h.ctx);
  assert.equal(h.registry[0].maxContextWindow,500000);
  assert.equal(h.registry[0].contextPromotionTarget,'omniroute/relay/large');
  stale=true;await h.timers[0]();
  assert.equal(h.registry[0].maxContextWindow,500000);
  assert.equal(h.registry[0].contextPromotionTarget,undefined);
  cap=400000;await h.timers[0]();
  assert.equal(h.registry[0].maxContextWindow,400000);
});
test('a fallback page retains the timestamped comparable diff and recovery compares to the unmarked roster',async t=>{
  let rows=['baseline'],fallback=false;
  const h=harness(async url=>{
    if(!fallback)return Response.json({data:rows.map(id=>({id}))});
    return new URL(String(url)).searchParams.has('after')
      ?Response.json({data:[{id:'other-replica'}]},{headers:{'X-OmniRoute-Catalog':'unmarked, stale'}})
      :Response.json({data:[{id:'replica-page-one'}],has_more:true,last_id:'replica-page-one'});
  });
  await h.install();await h.handlers.get('session_start')!({},h.ctx);
  t.after(()=>h.handlers.get('session_shutdown')!({},h.ctx));
  const command=h.commands.get('omniroute').handler;
  rows.push('confirmed');await h.timers[0]();
  await command('status changes',h.ctx);
  const {at,changes}=JSON.parse(h.notices.at(-1)!);
  assert.deepEqual(changes.added.map(({id}:any)=>id),['confirmed']);
  fallback=true;await command('status refresh',h.ctx);
  assert.match(h.notices.at(-1)!,/last-good/i);
  await command('status changes',h.ctx);
  assert.deepEqual(JSON.parse(h.notices.at(-1)!),{at,changes});
  fallback=false;rows.push('recovered');await h.timers[0]();
  await command('status changes',h.ctx);
  assert.deepEqual(JSON.parse(h.notices.at(-1)!).changes,{added:[{id:'recovered',name:'recovered [price unknown]'}],removed:[],changed:[]});
  rows=[];await h.timers[0]();
  await command('status changes',h.ctx);
  assert.deepEqual(JSON.parse(h.notices.at(-1)!).changes.removed.map(({id}:any)=>id),['baseline','confirmed','recovered']);
});

test('first complete discovery after a fallback is a silent comparison baseline',async t=>{
  let fallback=true;
  const h=harness(async()=>Response.json({data:[{id:fallback?'replica':'live-model'}]},
    {headers:fallback?{'X-OmniRoute-Catalog':'last-good'}:{}}));
  await h.install();await h.handlers.get('session_start')!({},h.ctx);
  t.after(()=>h.handlers.get('session_shutdown')!({},h.ctx));
  fallback=false;
  await h.commands.get('omniroute').handler('status refresh',h.ctx);
  await h.commands.get('omniroute').handler('status changes',h.ctx);
  assert.doesNotMatch(h.notices.join('\n'),/catalog changed:|replica|live-model/i);
});

test('offline change details hide an unverified rotation, then a new key starts a new comparison baseline',async t=>{
  let rows=['key-a/one'],reads=0,failed=false;
  const credentials={generation:1};
  const h=harness(async()=>{
    reads++;
    return failed?new Response(null,{status:503}):Response.json({data:rows.map(id=>({id}))});
  });
  h.ctx.modelRegistry.authStorage={credentials};
  await h.install();await h.handlers.get('session_start')!({},h.ctx);
  t.after(()=>h.handlers.get('session_shutdown')!({},h.ctx));
  const command=h.commands.get('omniroute').handler;
  rows.push('key-a/changed');await h.timers[0]();
  await command('status changes',h.ctx);assert.match(h.notices.at(-1)!,/key-a\/changed/);
  credentials.generation++;
  await command('status changes',h.ctx);assert.doesNotMatch(h.notices.at(-1)!,/key-a\//);assert.equal(reads,2);
  await h.timers[0]();
  await command('status changes',h.ctx);assert.match(h.notices.at(-1)!,/key-a\/changed/);
  credentials.generation++;h.setDiscoveryKey('synthetic-b');failed=true;
  await command('status refresh',h.ctx);
  await command('status changes',h.ctx);assert.doesNotMatch(h.notices.at(-1)!,/key-a\//);assert.equal(reads,4);
  failed=false;rows=['key-b/one'];await h.timers[0]();
  await command('status changes',h.ctx);assert.doesNotMatch(h.notices.at(-1)!,/key-[ab]\//);
  rows.push('key-b/changed');await h.timers[0]();
  await command('status changes',h.ctx);assert.match(h.notices.at(-1)!,/key-b\/changed/);
  assert.doesNotMatch(h.notices.at(-1)!,/key-a\//);
  credentials.generation++;h.setDiscoveryKey(env.OMNIROUTE_API_KEY);rows=['key-a/returned'];await h.timers[0]();
  await command('status changes',h.ctx);assert.doesNotMatch(h.notices.at(-1)!,/key-[ab]\//);
});
test('delegated F5 compares only accepted rosters and retires old key badges',async t=>{
  let rows=['account-a/one'],mark:string|undefined,accept=true,reads=0;
  const h=harness(async()=>{
    reads++;
    return Response.json({data:rows.map(id=>({id}))},{headers:mark?{'X-OmniRoute-Catalog':mark}:{}});
  });
  const registry=h.ctx.modelRegistry,refresh=registry.refreshDiscoverableProviders,credentials={generation:1};
  registry.authStorage={credentials};
  registry.getProviderWebSearch=()=>h.provider?.webSearch;
  let receipt:object|undefined;
  registry.getProviderDiscoveryState=()=>receipt;
  registry.refreshDiscoverableProviders=async(ids:string[],strategy:string)=>{
    // OMP can receive the callback's rows but not publish a successful host receipt.
    await refresh(ids,strategy);
    receipt=accept?{provider:'omniroute',status:'ok',stale:false,source:'provider',models:h.registry.map(row=>row.id)}:
      {provider:'omniroute',status:'cached',stale:true,source:'cache',error:'fixture refusal'};
  };
  await h.install();await h.handlers.get('session_start')!({},h.ctx);
  t.after(()=>h.handlers.get('session_shutdown')!({},h.ctx));
  const command=h.commands.get('omniroute').handler,picker=()=>registry.refreshDiscoverableProviders(['omniroute'],'online');
  async function badge(expected:string[]){
    let labels:string[]=[];
    h.ctx.ui.searchSelect=async(_title:string,source:any)=>{
      const {items}=await source.search('change:added',undefined,new AbortController().signal);
      labels=items.map(({label}:any)=>label);
      return undefined;
    };
    await command('model',h.ctx);
    assert.deepEqual(labels,expected);
  }
  rows.push('account-a/two');await picker();
  await badge(['omniroute/account-a/two']);
  await command('status changes',h.ctx);
  assert.match(h.notices.at(-1)!,/account-a\/two/);
  assert.equal(reads,2);
  credentials.generation++;await badge([]);
  await command('status changes',h.ctx);assert.doesNotMatch(h.notices.at(-1)!,/account-a\//);
  h.setDiscoveryKey('synthetic-b');accept=false;rows=['account-b/rejected'];await picker();
  await badge([]);
  await command('status changes',h.ctx);assert.doesNotMatch(h.notices.at(-1)!,/account-[ab]\//);
  await command('status',h.ctx);assert.match(h.notices.at(-1)!,/catalog freshness: unknown|catalog freshness: stale/i);
  accept=true;mark='stale';rows=['account-b/fallback'];await picker();await badge([]);
  mark=undefined;rows=['account-b/one'];await picker();await badge([]);
  rows.push('account-b/two');await picker();await badge(['omniroute/account-b/two']);
  await command('status changes',h.ctx);
  assert.match(h.notices.at(-1)!,/account-b\/two/);assert.doesNotMatch(h.notices.at(-1)!,/account-a\/|rejected|fallback/);
  // Two native F5 passes can complete between local observations. Returning
  // to the old bearer must not resurrect its previously retired diff.
  h.setDiscoveryKey('synthetic-c');rows=['account-c/one'];await picker();
  h.setDiscoveryKey('synthetic-b');rows=['account-b/returned'];await picker();
  await badge([]);
  await command('status changes',h.ctx);assert.doesNotMatch(h.notices.at(-1)!,/account-[bc]\//);
  assert.equal(reads,8);assert.deepEqual(h.selections,[]);
});

test('[PR19] repeated unmarked catalog GETs advance the request timestamp without confirming cache freshness',async(t)=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-01-01T00:00:00Z')});
  const requests:string[]=[];
  const h=harness(async(url,init)=>{
    requests.push(`${init?.method} ${url}`);
    return Response.json({data:[{id:'m'}]});
  });
  await h.install();
  t.after(()=>h.handlers.get('session_shutdown')!({},h.ctx));
  await h.handlers.get('session_start')!({},h.ctx);
  h.ctx.model=h.registry[0];
  // The gateway can serve the same unmarked page during its 30s revalidation window after a 60s TTL.
  t.mock.timers.tick(70_000);
  await h.commands.get('omniroute').handler('status refresh',h.ctx);
  t.mock.timers.tick(10_000);
  await h.commands.get('omniroute').handler('status',h.ctx);
  const page='GET http://127.0.0.1:20128/v1/models?limit=500';
  assert.deepEqual(requests,[page,page]);
  assert.deepEqual(h.noticeTypes,['info','info']);
  for(const notice of h.notices){
    assert.match(notice,/catalog GET succeeded; inference not tested/i);
    assert.match(notice,/catalog freshness: unconfirmed/i);
    assert.match(notice,/last successful catalog GET without a reported fallback: 2026-01-01T00:01:10\.000Z/i);
    assert.match(notice,/selected model: compatible with chat/i);
    assert.doesNotMatch(notice,/\bfresh\b|last-good|\bstale\b/i);
  }
});
function doctorResponse(path:string):Response {
  switch(path){
    case '/v1/models':return Response.json({data:[{id:'m'}]},{headers:{'x-omniroute-version':'3.8.56-private-marker'}});
    case '/v1/models/health':return Response.json({data:[{id:'m',state:'ok'}]});
    case '/api/usage/om-usage':return Response.json({allowed:true,personal:{dailySpentUsd:1,dailyLimitUsd:5}});
    case '/v1/me/status':return Response.json({limits:[],usage:{tokens:{totalTokens:0}}});
    case '/v1/me/sessions':return Response.json({sessions:[],total:0,limit:20,offset:0});
    case '/v1/me/usage':return Response.json({range:'1d',summary:{requests:1}});
    default:return new Response('',{status:404});
  }
}
test('installed doctor share preserves structural values that match credentials',async()=>{
  const h=harness(async url=>doctorResponse(new URL(String(url)).pathname),undefined,{OMNIROUTE_API_KEY:'observed'});
  await h.install();await h.handlers.get('session_start')!({},h.ctx);
  try{
    await h.commands.get('omniroute').handler('doctor share',h.ctx);
    const message=h.notices.at(-1)!;
    assert.doesNotMatch(message,/127\.0\.0\.1|20128/);
    const report=JSON.parse(message);
    assert.equal(report.gateway.permissions.models,'observed');
    assert.equal(report.gateway.permissions.health,'observed');
    assert.equal(report.share,true);
  }finally{await h.handlers.get('session_shutdown')!({},h.ctx);}
});
test('status reports independent permission observations from the last doctor without probing or echoing its payload',async()=>{
  let calls=0;let refuseSessions=true;
  const h=harness(async url=>{
    calls++;
    const path=new URL(String(url)).pathname;
    return refuseSessions && path==='/v1/me/sessions'?new Response('private-marker',{status:403}):doctorResponse(path);
  },undefined,{OMNIROUTE_LIVE_QUOTA_REFRESH:'true'});
  await h.install();await h.handlers.get('session_start')!({},h.ctx);
  for(const denied of [true,false]){
    refuseSessions=denied;
    await h.commands.get('omniroute').handler('doctor',h.ctx);
    const before=calls;
    await h.commands.get('omniroute').handler('status',h.ctx);
    const status=h.notices.at(-1)!;
    assert.match(status,/permissions.*last.*doctor/i);
    assert.match(status,/\busage: ok/i);assert.match(status,/self-status: ok/i);assert.match(status,/self-usage: ok/i);
    assert.match(status,denied?/sessions: warning/i:/sessions: ok/i);
    assert.doesNotMatch(status,/private-marker|test-key/);assert.equal(calls,before);
  }
  await h.handlers.get('session_shutdown')!({},h.ctx);
});
test('a branch clears doctor state and ignores late doctor and model inspection results from the prior binding',{timeout:5000},async(t)=>{
  const entered=Promise.withResolvers<void>();const gate=Promise.withResolvers<void>();
  let delayed=0;let phase='initial';
  const h=harness(async url=>{
    const path=new URL(String(url)).pathname;
    if(phase==='branch' && path==='/v1/me/sessions')return new Response('',{status:403});
    if(phase==='pending' && path==='/v1/models/health'){
      if(++delayed===2)entered.resolve();
      await gate.promise;
    }
    return doctorResponse(path);
  });
  const work:Promise<void>[]=[];
  t.after(async()=>{gate.resolve();await Promise.allSettled(work);await h.handlers.get('session_shutdown')!({},h.ctx);});
  await h.install();await h.handlers.get('session_start')!({},h.ctx);
  const root=h.commands.get('omniroute');
  await root.handler('doctor',h.ctx);await root.handler('status',h.ctx);
  assert.match(h.notices.at(-1)!,/sessions: ok/i);

  phase='pending';
  work.push(root.handler('doctor',h.ctx),h.commands.get('omniroute').handler('model --health m',h.ctx));
  await entered.promise;
  phase='branch';h.ctx.sessionManager.getSessionId=()=>'branch-session';
  await h.handlers.get('session_branch')?.({type:'session_branch',reason:'fork',previousSessionFile:undefined},h.ctx);
  await root.handler('status',h.ctx);
  assert.match(h.notices.at(-1)!,/permissions: unknown/i);
  await root.handler('doctor',h.ctx);await root.handler('status',h.ctx);
  assert.match(h.notices.at(-1)!,/sessions: warning/i);
  const before=h.notices.length;
  gate.resolve();await Promise.all(work);
  assert.equal(h.notices.length,before);
  await root.handler('status',h.ctx);
  assert.match(h.notices.at(-1)!,/sessions: warning/i);
});
test('[R13] delayed healthy results cannot endorse a model removed during inspection',{timeout:5000},async(t)=>{
  const entered=Promise.withResolvers<void>(),gate=Promise.withResolvers<void>();
  let present=true;
  const h=harness(async url=>{
    const path=new URL(String(url)).pathname;
    if(path==='/v1/models')return Response.json({data:[{id:present?'m':'replacement',context_length:8192}]});
    if(path==='/v1/models/health'){entered.resolve();await gate.promise;}
    return doctorResponse(path);
  });
  let inspection:Promise<void>|undefined;
  t.after(async()=>{gate.resolve();await inspection;await h.handlers.get('session_shutdown')!({},h.ctx);});
  await h.install();await h.handlers.get('session_start')!({},h.ctx);
  inspection=h.commands.get('omniroute').handler('model --health m',h.ctx);
  await entered.promise;
  present=false;await h.timers[0]();
  assert.deepEqual(h.registry.map(model=>model.id),['replacement']);
  const next=h.notices.length;
  gate.resolve();await inspection;
  assert.equal(h.noticeTypes[next],'warning');
  assert.match(h.notices[next],/no metadata|removed|no longer/i);
  assert.doesNotMatch(h.notices[next],/"accepted":\s*true|context_length/i);
});
test('doctor follows live inspection controls and does not promise attribution when the selected model failed to rebind',async()=>{
  let accept=true;
  const h=harness(async url=>doctorResponse(new URL(String(url)).pathname),async()=>accept,{OMNIROUTE_INSPECT_REQUESTS:'false'});
  await h.install();await h.handlers.get('session_start')!({},h.ctx);
  h.ctx.model=h.registry[0];
  for(const [inspect,canRebind] of [['on',true],['off',true]] as const){
    accept=canRebind;
    await h.commands.get('omniroute').handler(`setup controls inspect ${inspect}`,h.ctx);
    const controls=JSON.parse(h.notices.at(-1)!);
    assert.equal(controls.inspectRequests,inspect==='on');
    assert.equal(controls.interceptionReady,true);
    await h.commands.get('omniroute').handler('doctor',h.ctx);
    const sessions=JSON.parse(h.notices.at(-1)!).checks.find((check:any)=>check.id==='sessions');
    if(inspect==='off')assert.match(sessions.message,/carry no X-OmniRoute-Session-Id/i);
    else assert.match(sessions.message,/chat requests carry X-OmniRoute-Session-Id/i);
  }
  await h.handlers.get('session_shutdown')!({},h.ctx);
});
test('a missing self-usage endpoint disables range spend in doctor and status, not session-backed project spend',async()=>{
  const h=harness(async url=>{
    const {pathname,searchParams}=new URL(String(url));
    if(pathname==='/v1/me/usage')return new Response('',{status:404});
    if(pathname==='/v1/me/sessions' && searchParams.get('project')==='fixture')
      return Response.json({total:1,limit:100,offset:0,sessions:[{id:'key:abc',projectName:'fixture',requestCount:2,costUsd:1.25}]});
    return doctorResponse(pathname);
  });
  await h.install();await h.handlers.get('session_start')!({},h.ctx);
  await h.commands.get('omniroute').handler('doctor',h.ctx);
  const usage=JSON.parse(h.notices.at(-1)!).checks.find((check:any)=>check.id==='self-usage');
  assert.match(usage.message,/404/);assert.match(usage.message,/range/i);
  assert.doesNotMatch(usage.message,/(?:^|[.;]\s+)\/omniroute usage spend is unavailable/i);
  await h.commands.get('omniroute').handler('status',h.ctx);
  assert.match(h.notices.at(-1)!,/self-usage: unavailable/i);
  assert.match(h.notices.at(-1)!,/sessions: ok/i);
  await h.commands.get('omniroute').handler('usage spend project fixture',h.ctx);
  const spend=JSON.parse(h.notices.at(-1)!);
  assert.equal(spend.scope,'project');assert.equal(spend.summary.costUsd,1.25);
  await h.handlers.get('session_shutdown')!({},h.ctx);
});
test('failed refresh does not replace retained metadata or claim success',async()=>{
  let fail=false;
  const h=harness(async()=>fail?new Response('never expose body',{status:503}):new Response(JSON.stringify({data:[{id:'m',effort_tiers:['high']}]})));
  await h.install();await h.handlers.get('session_start')!({},h.ctx);fail=true;
  await h.commands.get('omniroute').handler('status refresh',h.ctx);assert.match(h.notices.at(-1)!,/HTTP 503/);
  await h.commands.get('omniroute').handler('model m',h.ctx);assert.match(h.notices.at(-1)!,/effort_tiers/);
});
test('a discovery finishing after the host timed out cannot replace retained metadata or freshness',{timeout:5000},async(t)=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-01-01T00:00:00Z')});
  const entered=Promise.withResolvers<void>();const gate=Promise.withResolvers<void>();
  let delayed=false;
  const h=harness(async()=>{
    if(delayed){entered.resolve();await gate.promise;}
    return Response.json({data:[{id:'m',context_length:delayed?32768:8192,effort_tiers:[delayed?'low':'high']}]});
  });
  const pending:Promise<unknown>[]=[];
  t.after(async()=>{gate.resolve();await Promise.allSettled(pending);await h.handlers.get('session_shutdown')!({},h.ctx);});
  await h.install();h.ctx.model={provider:'omniroute',id:'m'};
  await h.handlers.get('session_start')!({},h.ctx);
  assert.equal(h.ctx.model.contextWindow,8192);
  t.mock.timers.tick(60_000);delayed=true;
  h.ctx.modelRegistry.refreshDiscoverableProviders=async()=>{
    pending.push(h.provider.fetchDynamicModels(env.OMNIROUTE_API_KEY));
    await entered.promise;
    // OMP's timeout returns with last-good rows without cancelling the underlying request.
  };
  await h.commands.get('omniroute').handler('status refresh',h.ctx);
  gate.resolve();await Promise.allSettled(pending);
  await h.commands.get('omniroute').handler('model m',h.ctx);
  const details=JSON.parse(h.notices.at(-1)!);
  assert.equal(details.raw.context_length,8192);assert.deepEqual(details.raw.effort_tiers,['high']);
  await h.commands.get('omniroute').handler('status',h.ctx);
  assert.match(h.notices.at(-1)!,/last successful catalog GET without a reported fallback: 2026-01-01T00:00:00\.000Z/i);
  assert.match(h.notices.at(-1)!,/catalog freshness: (?:stale|unknown)/i);
  assert.equal(h.ctx.model.contextWindow,8192);
});
for(const order of ['before','after']) {
  test(`a stale periodic pass finishing ${order} the competing picker cannot retire or roll back its discovery`,{timeout:5000},async(t)=>{
    t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-01-01T00:00:00Z')});
    const periodicStarted=Promise.withResolvers<void>(),pickerStarted=Promise.withResolvers<void>();
    const periodicGate=Promise.withResolvers<void>(),pickerGate=Promise.withResolvers<void>();
    let requests=0;
    const h=harness(async url=>{
      const path=new URL(String(url)).pathname;
      if(path!=='/v1/models')return doctorResponse(path);
      if(++requests===1)return Response.json({data:[{id:'m',context_length:8192}]});
      if(requests===2){
        periodicStarted.resolve();await periodicGate.promise;
        return Response.json({data:[{id:'m',context_length:16384,effort_tiers:['low']}]});
      }
      pickerStarted.resolve();await pickerGate.promise;
      return Response.json({data:[{id:'m',context_length:32768,effort_tiers:['high']},{id:'no-tools',capabilities:{tool_calling:false}}]});
    });
    const work:Promise<unknown>[]=[];
    t.after(async()=>{periodicGate.resolve();pickerGate.resolve();await Promise.allSettled(work);await h.handlers.get('session_shutdown')!({},h.ctx);});
    await h.install();await h.handlers.get('session_start')!({},h.ctx);
    const registry=h.ctx.modelRegistry,refresh=registry.refreshDiscoverableProviders;
    let discovery={status:'ok',stale:false};
    registry.getProviderDiscoveryState=()=>discovery;
    registry.refreshDiscoverableProviders=async(ids:string[],strategy:string)=>{
      await refresh(ids,strategy);
      // OMP retains the previous rows but replaces the discovery state on rejection.
      discovery={status:'unavailable',stale:true};
    };
    t.mock.timers.tick(60_000);
    const periodic=h.timers[0]();work.push(periodic);await periodicStarted.promise;
    const picker=h.provider.fetchDynamicModels(env.OMNIROUTE_API_KEY);work.push(picker);await pickerStarted.promise;
    if(order==='before'){periodicGate.resolve();await periodic;}
    t.mock.timers.tick(60_000);
    pickerGate.resolve();const rows=await picker;
    assert.equal(rows[0].contextWindow,32768);
    if(order==='after'){t.mock.timers.tick(60_000);periodicGate.resolve();await periodic;}
    await h.commands.get('omniroute').handler('status',h.ctx);
    const status=h.notices.at(-1)!;
    assert.equal(h.noticeTypes.at(-1),'info');
    assert.match(status,/catalog freshness: unconfirmed/i);
    assert.match(status,/last successful catalog GET without a reported fallback: 2026-01-01T00:02:00\.000Z/i);
    assert.match(status,/tools-required: 1/);
    assert.doesNotMatch(status,/refresh failed|stale|shadow/i);
    await h.commands.get('omniroute').handler('model m',h.ctx);
    const details=JSON.parse(h.notices.at(-1)!);
    assert.equal(details.accepted,true);assert.equal(details.raw.context_length,32768);
    assert.deepEqual(details.raw.effort_tiers,['high']);
  });
}
test('all-malformed discovery retains selected model metadata and freshness history without inventing removals',async(t)=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-01-01T00:00:00Z')});
  let malformed=false;
  const h=harness(async url=>{
    const path=new URL(String(url)).pathname;
    if(path!=='/v1/models')return doctorResponse(path);
    return Response.json({data:malformed?[{id:''},{id:42},{noId:true}]:[{id:'m',context_length:16384,effort_tiers:['high']}]});
  });
  await h.install();await h.handlers.get('session_start')!({},h.ctx);
  const selected=h.ctx.model=h.registry[0];
  t.mock.timers.tick(60_000);malformed=true;
  await h.commands.get('omniroute').handler('status refresh',h.ctx);
  assert.equal(h.noticeTypes.at(-1),'warning');
  const notice=h.notices.at(-1)!;
  assert.match(notice,/refresh failed/i);assert.match(notice,/catalog freshness: stale/i);
  assert.match(notice,/last successful catalog GET without a reported fallback: 2026-01-01T00:00:00\.000Z/i);
  assert.doesNotMatch(h.notices.join('\n'),/catalog GET succeeded|catalog changed|\d+ removed|selected .*model.*(?:absent|missing)/i);
  assert.equal(h.ctx.model,selected);assert.deepEqual(h.selections,[]);
  assert.equal(h.registry[0].contextWindow,16384);
  await h.commands.get('omniroute').handler('model m',h.ctx);
  const details=JSON.parse(h.notices.at(-1)!);
  assert.equal(details.accepted,true);assert.deepEqual(details.raw.effort_tiers,['high']);
  malformed=false;await h.timers[0]();
  await h.commands.get('omniroute').handler('status changes',h.ctx);
  assert.match(h.notices.at(-1)!,/no catalog changes/i);
  await h.handlers.get('session_shutdown')!({},h.ctx);
});
for(const order of ['before','after']){
  test(`[M3] a stalled continuation arriving ${order} F5 is cancelled and its manager adopts the winner`,{timeout:5000},async t=>{
    const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
    const cursors:(string|null)[]=[];
    let cancelled=false;
    const h=harness(async url=>{
      const after=new URL(String(url)).searchParams.get('after');
      cursors.push(after);
      if(cursors.length===1)return Response.json({data:[{id:'initial'}]});
      if(cursors.length===2)return Response.json({data:[{id:'old'}],has_more:true,last_id:'old'});
      if(after==='old'){
        entered.resolve();
        if(order==='after')await release.promise; // A transport ignoring abort may deliver headers late.
        return new Response(new ReadableStream({
          start(controller){controller.enqueue(new TextEncoder().encode('{"data":[{"id":"page2"}],"has_more":true,'));},
          cancel(){cancelled=true;},
        }));
      }
      return Response.json({data:[{id:'winner'}]});
    });
    t.after(async()=>{release.resolve();await h.handlers.get('session_shutdown')!({},h.ctx);});
    await h.install();await h.handlers.get('session_start')!({},h.ctx);
    const periodic=h.timers[0]();await entered.promise;await setImmediate();
    const winner=await h.provider.fetchDynamicModels(env.OMNIROUTE_API_KEY);
    release.resolve();await periodic;await setImmediate();
    assert.equal(cancelled,true);
    assert.deepEqual(cursors,[null,null,'old',null]);
    assert.equal(winner[0].id,'winner');
    assert.deepEqual(h.registry.map(row=>row.id),['winner']);
    await h.commands.get('omniroute').handler('status',h.ctx);
    assert.equal(h.noticeTypes.at(-1),'info');
    assert.doesNotMatch(h.notices.at(-1)!,/refresh failed|no longer active|did not accept/i);
  });
}
test('[M3] shutdown cancels a stalled continuation without publishing an error or a status',{timeout:5000},async()=>{
 const stalled=Promise.withResolvers<void>();let cancelled=0,gets=0;
 const h=harness(async()=>{
  if(++gets===1)return Response.json({data:[{id:'m'}],has_more:true,last_id:'m'});
  stalled.resolve();
  return new Response(new ReadableStream({cancel(){cancelled++;}}));
 });
 await h.install();
 const start=h.handlers.get('session_start')!({},h.ctx);
 // Startup itself stalls on page 2; a stalled pass must not block teardown.
 await Promise.race([stalled.promise,start.then(()=>{throw new Error('Expected a stalled continuation');})]);
 const statuses=h.statuses.length,notices=h.notices.length;
 await h.handlers.get('session_shutdown')!({},h.ctx);
 assert.equal(cancelled,1);assert.equal(gets,2);
 await start;
 assert.equal(h.statuses.length,statuses);assert.equal(h.notices.length,notices);assert.equal(gets,2);
});
test('coalesces simultaneous timer and manual refresh',async()=>{
  let resolve!:()=>void;let calls=0;
  const h=harness(async()=>{calls++;await new Promise<void>(r=>resolve=r);return new Response('{"data":[]}');});
  await h.install();const start=h.handlers.get('session_start')!({},h.ctx);
  await Promise.resolve();const manual=h.commands.get('omniroute').handler('status refresh',h.ctx);
  await Promise.resolve();assert.equal(calls,1);resolve();await Promise.all([start,manual]);
});
for(const enabled of [true,false]) {
  test(`coalesced controls complete one trailing pass to ${enabled?'scoped':'native'} chat`,{timeout:5000},async(t)=>{
    const entered=Promise.withResolvers<void>();const gate=Promise.withResolvers<void>();
    let requests=0;
    const h=harness(async()=>{requests++;return Response.json({data:[{id:'m'}]});},
      async()=>{entered.resolve();await gate.promise;return true;},
      {OMNIROUTE_INSPECT_REQUESTS:'false',OMNIROUTE_BYPASS_CACHE:String(!enabled)});
    const work:Promise<unknown>[]=[];
    t.after(async()=>{gate.resolve();await Promise.allSettled(work);await h.handlers.get('session_shutdown')!({},h.ctx);});
    await h.install();
    h.ctx.model={provider:'omniroute',id:'m',api:enabled?'openai-completions':'omniroute-chat'};
    work.push(h.handlers.get('session_start')!({},h.ctx));
    await entered.promise;
    let completed=0;
    for(let i=0;i<3;i++)work.push(h.commands.get('omniroute').handler(`setup controls cache-bypass ${enabled?'on':'off'}`,h.ctx).then(()=>completed++));
    await Promise.resolve();assert.equal(completed,0);assert.equal(requests,1);
    gate.resolve();await Promise.all(work);
    assert.equal(completed,3);assert.equal(requests,2);
    assert.equal(h.registry[0].api,'openai-completions');
    assert.deepEqual(h.ctx.model,h.registry[0]);assert.equal(h.selections.length,1);
  });
}
test('unchanged transport controls and alert changes retain ordinary refresh coalescing',{timeout:5000},async(t)=>{
  const entered=Promise.withResolvers<void>();const gate=Promise.withResolvers<void>();let requests=0;
  const h=harness(async()=>{requests++;return Response.json({data:[{id:'m'}]});},
    async()=>{entered.resolve();await gate.promise;return true;},{OMNIROUTE_INSPECT_REQUESTS:'false'});
  const work:Promise<unknown>[]=[];
  t.after(async()=>{gate.resolve();await Promise.allSettled(work);await h.handlers.get('session_shutdown')!({},h.ctx);});
  await h.install();h.ctx.model={provider:'omniroute',id:'m'};
  work.push(h.handlers.get('session_start')!({},h.ctx));await entered.promise;
  work.push(h.commands.get('omniroute').handler('setup controls cache-bypass off',h.ctx));
  await h.commands.get('omniroute').handler('setup controls alerts off',h.ctx);
  work.push(h.commands.get('omniroute').handler('status refresh',h.ctx));
  gate.resolve();await Promise.all(work);
  assert.equal(requests,1);assert.equal(h.ctx.model.api,'openai-completions');assert.equal(h.selections.length,1);
});
test('shutdown suppresses a control revision waiting behind authentication',{timeout:5000},async(t)=>{
  const entered=Promise.withResolvers<void>();const gate=Promise.withResolvers<void>();let requests=0;
  const h=harness(async()=>{requests++;return Response.json({data:[{id:'m'}]});},
    async()=>{entered.resolve();await gate.promise;return true;},{OMNIROUTE_INSPECT_REQUESTS:'false'});
  const work:Promise<unknown>[]=[];
  t.after(async()=>{gate.resolve();await Promise.allSettled(work);});
  await h.install();h.ctx.model={provider:'omniroute',id:'m'};
  work.push(h.handlers.get('session_start')!({},h.ctx));await entered.promise;
  work.push(h.commands.get('omniroute').handler('setup controls cache-bypass on',h.ctx));
  await h.handlers.get('session_shutdown')!({},h.ctx);
  gate.resolve();await Promise.all(work);
  // The host's in-flight setModel cannot be cancelled; no trailing work may start.
  assert.equal(requests,1);assert.equal(h.selections.length,1);assert.equal(h.timeouts.size,0);
  assert.equal(h.registry[0].api,'openai-completions');
});
for(const command of ['setup controls','status refresh']) {
  const interruptions=command==='setup controls'?['F5','shutdown','wire reset','overwrite']:['F5','shutdown','wire reset'];
  for(const interruption of interruptions) {
    test(`[REV-05] ${command} completion after ${interruption}`,{timeout:5000},async t=>{
      const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
      let requests=0;
      const h=harness(async()=>{
        if(++requests===2){entered.resolve();await release.promise;}
        return Response.json({data:[{id:'m'}]});
      });
      let pending:Promise<void>|undefined,newer:Promise<void>|undefined;
      t.after(async()=>{release.resolve();await Promise.allSettled([pending,newer]);await h.handlers.get('session_shutdown')!({},h.ctx);});
      await h.install();await h.handlers.get('session_start')!({},h.ctx);
      const before=h.notices.length;
      const {handler}=h.commands.get('omniroute');
      pending=handler(command==='setup controls'?'setup controls no-log on':command,h.ctx);
      await entered.promise;
      if(interruption==='overwrite')newer=handler('setup controls no-log off',h.ctx);
      if(interruption==='F5' || interruption==='overwrite')await h.ctx.modelRegistry.refreshDiscoverableProviders(['omniroute'],'online');
      else await h.handlers.get(interruption==='shutdown'?'session_shutdown':'session_clear')!({},h.ctx);
      release.resolve();await Promise.all([pending,newer]);
      const reports=h.notices.slice(before);
      if(interruption==='shutdown' || interruption==='wire reset'){assert.deepEqual(reports,[]);return;}
      assert.equal(reports.length,1);
      if(command==='setup controls'){
        const report=JSON.parse(reports[0]!);
        assert.equal(report.noLog,interruption!=='overwrite');
        if(interruption==='F5')assert.match(report.warning,/superseded/i);
      }else{
        assert.equal(h.noticeTypes.at(-1),'warning');
        assert.match(reports[0]!,/superseded/i);
        assert.doesNotMatch(reports[0]!,/catalog GET succeeded/i);
      }
    });
  }
}
test('a missing key offers native sign-in without registering discovery against an unbound gateway',async()=>{
  const entries:Parameters<ExtensionAPI['registerProvider']>[1][]=[];
  const pi:Pick<ExtensionAPI,'registerProvider'|'on'|'registerCommand'>={
    registerProvider:(_id,config)=>{entries.push(config);},on(){},registerCommand(){},
  };
  await installOmniRoute(pi as ExtensionAPI,{OMNIROUTE_BASE_URL:env.OMNIROUTE_BASE_URL});
  assert.deepEqual(entries.map(entry=>entry.oauth?.name),['omniroute']);
  assert.ok(entries.every(entry=>!entry.fetchDynamicModels && !entry.usage && !entry.apiKey));
});
test('rebinds an idle selected OmniRoute model after refreshing cached transport metadata',async()=>{
  const h=harness(async()=>new Response('{"data":[{"id":"m"}]}'));
  await h.install();
  // Use a separate host to exercise rebinding the cached transport descriptor.
  const handlers=new Map<string,Function>();let provider:any;let selected:any;
  const next={provider:'omniroute',id:'m',api:'omniroute-chat'};
  const pi:any={registerProvider:(_n:string,p:any)=>provider=p,registerCommand:()=>{},on:(n:string,f:Function)=>handlers.set(n,f),setModel:async(m:any)=>{selected=m;return true;}};
  await installOmniRoute(pi,{...env,OMNIROUTE_REPORTED_COST:'true'},async()=>new Response('{"data":[{"id":"m"}]}'),(()=>{throw new Error('not used');}));
  const ctx:any={...h.ctx,model:{provider:'omniroute',id:'m',api:'openai-completions'},models:{current:()=>ctx.model,list:()=>[]},isIdle:()=>true,
    modelRegistry:{...h.ctx.modelRegistry,refreshDiscoverableProviders:async()=>{await provider.fetchDynamicModels('test-key');},find:()=>next}};
  await handlers.get('session_start')!({},ctx);
  assert.equal(selected,next);
});
test('refresh rebinds changed metadata only while idle after successful discovery',async()=>{
  let fail=false;let idle=true;let selections=0;
  const fetchImpl:typeof fetch=async()=>fail?new Response('',{status:503}):Response.json({data:[{id:'m'}]});
  const h=harness(fetchImpl);
  const handlers=new Map<string,Function>();let provider:any;
  let current={provider:'omniroute',id:'m',api:'openai-completions',input:['text'],cost:{input:1,output:2}};
  const ctx:any={...h.ctx,model:structuredClone(current),models:{current:()=>ctx.model,list:()=>[]},isIdle:()=>idle,
    modelRegistry:{...h.ctx.modelRegistry,refreshDiscoverableProviders:async()=>{
      try {await provider.fetchDynamicModels('test-key');} catch { /* OMP retains last-good rows. */ }
    },find:()=>structuredClone(current)}};
  const pi:any={registerProvider:(_n:string,p:any)=>provider=p,registerCommand:()=>{},
    on:(n:string,f:Function)=>handlers.set(n,f),setModel:async(m:any)=>{selections++;ctx.model=m;return true;}};
  await installOmniRoute(pi,env,fetchImpl,(()=>{throw new Error('not used');}));
  await handlers.get('session_start')!({},ctx);
  await h.timers[0]();await h.timers[0]();
  assert.equal(selections,0);
  current={...current,api:'omniroute-chat',input:['text','image'],cost:{input:3,output:4}};
  await h.timers[0]();
  assert.equal(selections,1);assert.deepEqual(ctx.model,current);
  const selected=ctx.model;
  current={...current,cost:{input:5,output:6}};idle=false;
  await h.timers[0]();
  assert.equal(selections,1);assert.equal(ctx.model,selected);
  idle=true;fail=true;
  await h.timers[0]();
  assert.equal(selections,1);assert.equal(ctx.model,selected);
  await handlers.get('session_shutdown')!({},ctx);
});
test('idle refresh applies lower gateway context caps but retains the accepted windows during an outage',async t=>{
  let cap=872000,offline=false;
  const h=harness(async()=>offline?new Response(null,{status:503}):Response.json({data:[{
    id:'relay/context',context_window:272000,max_context_window:872000,context_length:872000,max_input_tokens:cap,
  }]}));
  await h.install();
  t.after(()=>h.handlers.get('session_shutdown')!({},h.ctx));
  await h.handlers.get('session_start')!({},h.ctx);
  h.ctx.model=h.registry[0];
  assert.equal(h.ctx.model.maxContextWindow,872000);
  cap=700000;await h.timers[0]();
  const accepted=h.ctx.model;
  assert.equal(accepted.contextWindow,272000);
  assert.equal(accepted.maxContextWindow,700000);
  assert.deepEqual(h.selections,[accepted]);

  cap=256000;offline=true;await h.timers[0]();
  assert.equal(h.ctx.model,accepted);
  assert.equal(h.registry[0],accepted);
  assert.deepEqual(h.selections,[accepted]);

  offline=false;await h.timers[0]();
  assert.equal(h.ctx.model.contextWindow,256000);
  assert.equal(h.ctx.model.maxContextWindow,undefined);
  assert.deepEqual(h.selections,[accepted,h.ctx.model]);
});
test('refresh ignores resolver identity without resolving credentials but retains header changes',async()=>{
  const h=harness(async()=>Response.json({data:[{id:'m'}]}));
  const handlers=new Map<string,Function>();let provider:any;let selections=0;let resolutions=0;
  const resolveHeaders=async()=>{resolutions++;return {Authorization:'Bearer fixture-key'};};
  let current:any={provider:'omniroute',id:'m',api:'openai-completions',headers:{'X-Fixture':'first'},resolveHeaders};
  const ctx:any={...h.ctx,model:{...current},models:{current:()=>ctx.model,list:()=>[]},
    modelRegistry:{...h.ctx.modelRegistry,refreshDiscoverableProviders:async()=>{await provider.fetchDynamicModels('test-key');},
      find:()=>({...current,...(current.resolveHeaders?{resolveHeaders:async()=>resolveHeaders()}: {})})}};
  const pi:any={registerProvider:(_name:string,p:any)=>provider=p,registerCommand:()=>{},
    on:(name:string,handler:Function)=>handlers.set(name,handler),
    setModel:async(model:any)=>{selections++;ctx.model=model;return true;}};
  try {
    await installOmniRoute(pi,env,async()=>Response.json({data:[{id:'m'}]}),()=>{throw new Error('No inference');});
    await handlers.get('session_start')!({},ctx);await h.timers[0]();
    assert.equal(selections,0);assert.equal(resolutions,0);
    current={...current,headers:{'X-Fixture':'second'}};await h.timers[0]();
    assert.equal(selections,1);assert.equal(ctx.model.headers['X-Fixture'],'second');
    current={...current,resolveHeaders:undefined};await h.timers[0]();
    assert.equal(selections,2);assert.equal(ctx.model.resolveHeaders,undefined);
    current={...current,resolveHeaders};await h.timers[0]();
    assert.equal(selections,3);assert.equal(resolutions,0);
  } finally {await handlers.get('session_shutdown')?.({},ctx);}
});
test('registers usage and doctor commands without making background management requests',async()=>{
  const paths:string[]=[];
  const h=harness(async(url)=>{const path=new URL(String(url)).pathname;paths.push(path);
    if(path==='/api/usage/om-usage')return Response.json({allowed:true,personal:{dailySpentUsd:1,dailyLimitUsd:5}});
    if(path==='/v1/models/health')return Response.json({data:[{id:'m',state:'ok'}]});
    return Response.json({data:[{id:'m'}]},{headers:{'x-omniroute-version':'3.8.54'}});
  });
  await h.install();assert.equal(typeof h.provider.usage.fetchUsage,'function');assert.equal(paths.length,0);
  await h.handlers.get('session_switch')!({},h.ctx);
  await h.commands.get('omniroute').handler('usage',h.ctx);assert.match(h.notices.at(-1)!,/Personal daily/);
  await h.commands.get('omniroute').handler('doctor',h.ctx);assert.match(h.notices.at(-1)!,/Inference was not tested/);
  assert.ok(paths.every(p=>p==='/v1/models'||p==='/v1/models/health'||p==='/api/usage/om-usage'||p==='/v1/me/status'||p==='/v1/me/sessions'||p==='/v1/me/usage'));
});
test('usage shortcuts keep detailed JSON for explicit output, headless and non-rendering RPC hosts',async()=>{
  let requests=0;
  const h=harness(async()=>{
    requests++;
    return Response.json({allowed:true,providers:[{provider:'claude',connectionId:'private-id',quotas:{weekly:{usedPercentage:89}}}]});
  });
  await h.install();await h.handlers.get('session_switch')!({},h.ctx);
  const root=h.commands.get('omniroute');
  let dialogs=0;
  h.ctx.ui.custom=async()=>{dialogs++;}; // RPC exposes custom() but never calls its factory.
  await root.handler('usage json',h.ctx);
  assert.equal(dialogs,0);
  await root.handler('usage accounts',h.ctx);
  assert.equal(dialogs,1);
  h.ctx.hasUI=false;
  await root.handler('usage budgets',h.ctx);
  await root.handler('usage',h.ctx);
  assert.equal(dialogs,1);
  assert.equal(requests,4);
  assert.equal(h.notices.length,4);
  for(const notice of h.notices){
    assert.equal(JSON.parse(notice).limits[0].amount.used,89);
    assert.doesNotMatch(notice,/private-id/);
  }
  await root.handler('usage accounts extra',h.ctx);
  assert.match(h.notices.at(-1)!,/Usage: .*accounts.*budgets.*json/);
  assert.equal(requests,4);
  assert.partialDeepStrictEqual(root.getArgumentCompletions('usage bu'),[{label:'budgets',value:'usage budgets'}]);
});
const diagnosticCases=[
  {name:'usage',args:'',paths:['/api/usage/om-usage','/v1/me/status']},
  {name:'usage sessions',args:'',paths:['/v1/me/sessions']},
  {name:'usage sessions',args:' key:abc ',paths:['/v1/me/sessions/key%3Aabc']},
  {name:'usage spend',args:' 7d ',paths:['/v1/me/usage']},
  {name:'doctor',args:'',paths:['/v1/models?limit=500','/v1/models/health','/v1/me/sessions','/v1/me/usage','/api/usage/om-usage','/v1/me/status']},
];
test('diagnostics use the active credential without guessing a wire ID before chat, and redact both keys in gateway echoes',async()=>{
  let sessionId='';let key='';
  const requests:{path:string;method:string|undefined;authorization:string|null}[]=[];
  const resolutions:[string,string|undefined][]=[];
  const h=harness(async(url,init)=>{
    const {pathname:path,search}=new URL(String(url));
    requests.push({path:path==='/v1/models'?path+search:path,method:init?.method,authorization:new Headers(init?.headers).get('Authorization')});
    const echo=`echo-${key}-${env.OMNIROUTE_API_KEY}`;
    switch(path){
      case '/api/usage/om-usage':return Response.json({allowed:true,providers:[{provider:echo,quotas:{daily:{used:1,total:5}}}]});
      case '/v1/me/status':return Response.json({limits:[{id:'limit',used:1,scope:{type:'model',value:echo}}]});
      case '/v1/me/sessions':return Response.json({sessions:[{id:'key:abc',projectName:echo}]});
      case '/v1/me/sessions/key%3Aabc':return Response.json({session:{id:'key:abc'},recentRequests:[{model:echo}]});
      case '/v1/me/usage':return Response.json({summary:{requests:1},byModel:[{model:echo}]});
      case '/v1/models':return Response.json({data:[{id:'m'}]},{headers:{'x-omniroute-version':`3.8.56-${echo}`}});
      case '/v1/models/health':return Response.json({data:[{id:'m',state:'ok'}]});
      default:return new Response('',{status:404});
    }
  },undefined,{OMNIROUTE_LIVE_QUOTA_REFRESH:'true'});
  h.ctx.sessionManager.getSessionId=()=>sessionId;
  h.ctx.modelRegistry.getApiKeyForProvider=async(provider:string,id?:string)=>{resolutions.push([provider,id]);return key;};
  await h.install();
  for(const [index,{name,args,paths}] of diagnosticCases.entries()){
    sessionId=`session-${index}`;key=`omp-override-${index}`;
    await h.handlers.get('session_switch')!({},h.ctx);
    await h.commands.get('omniroute').handler(`${name} ${args}`,h.ctx);
    assert.deepEqual(resolutions.splice(0),[['omniroute',undefined]]);
    if(name==='doctor')assert.equal(requests[0].path,'/v1/models?limit=500');
    for(const request of requests){
      assert.equal(request.method,'GET');assert.equal(request.authorization,`Bearer ${key}`);
    }
    assert.deepEqual(requests.splice(0).map(request=>request.path).sort(),paths.toSorted());
    if(name==='doctor'){
      // A credential-bearing version is not a deployment identifier, even after redaction.
      const report=JSON.parse(h.notices[index]);
      assert.equal(report.version,undefined);
      assert.equal(report.gateway.deploymentVersion,undefined);
      assert.equal(report.checks.find((check:any)=>check.id==='version').status,'warning');
      assert.doesNotMatch(h.notices[index],/echo-/);
    }else assert.match(h.notices[index],/echo-\[redacted\]-\[redacted\]/);
  }
  assert.doesNotMatch(h.notices.join('\n'),/omp-override-|test-key/);
});
test('diagnostics never fall back to the environment or expose resolver errors when OMP refuses credentials',async()=>{
  let requests=0;
  const h=harness(async()=>{requests++;return Response.json({});});
  await h.install();await h.handlers.get('session_switch')!({},h.ctx);
  for(const key of [undefined,'   ','N/A','OMNIROUTE_API_KEY','invalid\r\nkey','reject']){
    h.ctx.modelRegistry.getApiKeyForProvider=async()=>{
      if(key==='reject')throw new Error(`private resolver detail: ${env.OMNIROUTE_API_KEY} opaque-override`);
      return key;
    };
    for(const {name,args} of diagnosticCases){
      const before=h.notices.length;
      await h.commands.get('omniroute').handler(`${name} ${args}`,h.ctx);
      assert.equal(h.notices.length,before+1);
      assert.match(h.notices[before],/key|credential|auth/i);
      assert.doesNotMatch(h.notices[before],/private resolver detail|test-key|opaque-override|invalid\r\nkey/);
      assert.notEqual(h.noticeTypes[before],'info');
      assert.equal(requests,0);
    }
  }
});
test('/omniroute usage spend validates the range and requests the key-scoped usage endpoint',async()=>{
  const urls:string[]=[];
  const h=harness(async(url)=>{urls.push(String(url));
    if(new URL(String(url)).pathname==='/v1/me/usage')return Response.json({range:'7d',summary:{requests:2,costUsd:1.5,listPriceUsd:4},byProvider:[],byModel:[],byModelTruncated:false});
    return Response.json({data:[{id:'m'}]});
  });
  await h.install();await h.handlers.get('session_switch')!({},h.ctx);
  await h.commands.get('omniroute').handler('usage spend 2d',h.ctx);
  assert.match(h.notices.at(-1)!,/Usage: \/omniroute usage spend/);assert.equal(h.noticeTypes.at(-1),'warning');assert.equal(urls.length,0);
  await h.commands.get('omniroute').handler('usage spend 7d',h.ctx);
  assert.deepEqual(urls,['http://127.0.0.1:20128/v1/me/usage?range=7d']);
  assert.match(h.notices.at(-1)!,/"range": "7d"/);assert.match(h.notices.at(-1)!,/"costUsd": 1.5/);assert.match(h.notices.at(-1)!,/"listPriceUsd": 4/);
  assert.deepEqual(h.commands.get('omniroute').getArgumentCompletions('usage spend 3'),[{value:'usage spend 30d',label:'30d'}]);
});
test('/omniroute usage spend explains a missing endpoint',async()=>{
  const h=harness(async(url)=>new URL(String(url)).pathname==='/v1/me/usage'?new Response('',{status:404}):Response.json({data:[{id:'m'}]}));
  await h.install();await h.handlers.get('session_switch')!({},h.ctx);
  await h.commands.get('omniroute').handler('usage spend',h.ctx);
  assert.match(h.notices.at(-1)!,/release\/v3\.8\.55-line build/);assert.equal(h.noticeTypes.at(-1),'warning');
});
test('catalog alerts suppress baseline and unchanged refresh, then summarize real changes',async()=>{
  let model='one';const h=harness(async()=>Response.json({data:[{id:model}]}));
  await h.install();await h.handlers.get('session_start')!({},h.ctx);assert.equal(h.notices.length,0);
  await h.timers[0]();assert.equal(h.notices.length,0);
  model='two';await h.timers[0]();assert.match(h.notices.at(-1)!,/1 added.*1 removed/);
  const count=h.notices.length;await h.timers[0]();assert.equal(h.notices.length,count);
  await h.commands.get('omniroute').handler('status changes',h.ctx);assert.match(h.notices.at(-1)!,/two/);
});
test('compression changes do not enable paid features or accept arbitrary gateway engines',async()=>{
  const h=harness(async()=>Response.json({data:[{id:'m'}]}));
  await h.install();await h.handlers.get('session_start')!({},h.ctx);
  const command=h.commands.get('omniroute');
  for(const value of ['off','default','safe','inherit']){
    await command.handler('setup controls compression '+value,h.ctx);
    assert.equal(JSON.parse(h.notices.at(-1)!).compression,value);
  }
  for(const value of ['allow-lossy','engine:rtk']){
    await command.handler('setup controls compression '+value,h.ctx);
    assert.equal(h.noticeTypes.at(-1),'warning');
    assert.equal(h.notices.at(-1),'Changing to a lossy compression option requires confirmation in the main terminal. To configure it without a prompt, set OMNIROUTE_COMPRESSION in your trusted launch environment.');
  }
  for(const value of ['engine:unknown','engine: rtk']){
    await command.handler('setup controls compression '+value,h.ctx);
    assert.equal(h.noticeTypes.at(-1),'warning');
    assert.equal(h.notices.at(-1),'Usage: /omniroute setup controls [json] or [sticky|cache-bypass|memory-bypass|no-log|private|inspect|alerts|background-priority] [on|off] or compression [inherit|default|off|safe|allow-lossy|engine:<id>]');
  }
  await command.handler('setup controls json',h.ctx);
  assert.equal(JSON.parse(h.notices.at(-1)!).compression,'inherit');
  for(const prefix of ['jobs','route lease','media','online'])assert.equal(command.getArgumentCompletions(prefix),null,prefix);
  await h.handlers.get('session_shutdown')!({},h.ctx);
});

test('controls toggle only supported local settings, refresh routing, and reject arbitrary headers',async()=>{
  const h=harness(async()=>Response.json({data:[{id:'m'}]}));await h.install();
  await h.handlers.get('session_switch')!({},h.ctx);
  await h.commands.get('omniroute').handler('setup controls cache-bypass on',h.ctx);assert.match(h.notices.at(-1)!,/"bypassCache": true/);
  await h.commands.get('omniroute').handler('setup controls Authorization Bearer secret',h.ctx);assert.match(h.notices.at(-1)!,/Usage:/);
  await h.commands.get('omniroute').handler('requests latest',h.ctx);assert.match(h.notices.at(-1)!,/No inspected/);
});
test('private on/off changes all three privacy controls in one transport refresh per toggle',async()=>{
  let requests=0;
  const h=harness(async()=>{requests++;return Response.json({data:[{id:'m'}]});},async()=>true,{OMNIROUTE_INSPECT_REQUESTS:'false'});
  await h.install();await h.handlers.get('session_switch')!({},h.ctx);
  const controls=h.commands.get('omniroute');
  for(const enabled of [true,false]){
    const before=requests;
    await controls.handler(`setup controls private ${enabled?'on':'off'}`,h.ctx);
    assert.equal(requests,before+1);
    const state=JSON.parse(h.notices.at(-1)!);
    assert.equal(state.noLog,enabled);assert.equal(state.bypassMemory,enabled);assert.equal(state.bypassCache,enabled);
    assert.equal(state.inspectRequests,false);assert.equal(state.stickySessions,false);
    assert.equal(h.registry[0].api,'openai-completions');
  }
});
test('manual refresh respects a newer or cleared selection despite a command model snapshot',async()=>{
  for(const selection of [{provider:'omniroute',id:'b'},{provider:'another',id:'b'},undefined]) {
    const {promise:started,resolve:entered}=Promise.withResolvers<void>();
    const {promise:gate,resolve:release}=Promise.withResolvers<void>();
    const h=harness(async()=>{entered();await gate;return Response.json({data:[{id:'a'}]});});
    await h.install();h.ctx.model={provider:'omniroute',id:'a',api:'openai-completions'};
    const commandCtx={...h.ctx};
    const refreshing=h.commands.get('omniroute').handler('status refresh',commandCtx);
    await started;h.ctx.model=selection;release();await refreshing;
    assert.equal(h.ctx.model,selection);assert.deepEqual(h.selections,[]);
  }
});
test('a busy refresh applies changed metadata on becoming idle without another discovery',async()=>{
  let rate=1;let requests=0;let idle=true;
  const h=harness(async()=>{requests++;return Response.json({data:[{id:'m',pricing:{input:rate,output:2}}]});});
  h.ctx.isIdle=()=>idle;
  await h.install();await h.handlers.get('session_start')!({},h.ctx);
  h.ctx.model=structuredClone(h.registry[0]);rate=3;idle=false;
  await h.timers[0]();
  assert.equal(h.ctx.model.cost.input,1);assert.equal(h.timeouts.size,1);assert.equal(requests,2);
  await [...h.timeouts.values()][0]();
  assert.equal(h.ctx.model.cost.input,1);assert.equal(h.timeouts.size,1);
  idle=true;await [...h.timeouts.values()][0]();
  assert.equal(h.ctx.model.cost.input,3);assert.equal(h.selections.length,1);
  assert.equal(requests,2);assert.equal(h.timeouts.size,0);
  await h.timers[0]();assert.equal(h.selections.length,1);
  await h.handlers.get('session_shutdown')!({},h.ctx);
});
for(const path of ['manual','queued','already suppressed while busy'] as const)test(`a ${path} metadata refresh respects host cooldown for a literal selector`,async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000});
  const id='vendor/exact:high',selector=`omniroute/${id}`;
  let rate=1,idle=true,suppressedUntil=0,requests=0;
  const h=harness(async(url)=>{
    assert.equal(new URL(String(url)).pathname,'/v1/models');
    requests++;return Response.json({data:[{id,pricing:{input:rate,output:2}}]});
  },async()=>{suppressedUntil=0;return true;});
  h.ctx.isIdle=()=>idle;
  h.ctx.modelRegistry.isSelectorSuppressed=(candidate:string)=>candidate===selector && Date.now()<suppressedUntil;
  await h.install();await h.handlers.get('session_start')!({},h.ctx);
  t.after(()=>h.handlers.get('session_shutdown')!({},h.ctx));
  const selected=h.ctx.model=h.registry[0],command=h.commands.get('omniroute').handler;
  rate=3;
  if(path==='queued'){
    idle=false;await h.timers[0]();assert.equal(h.timeouts.size,1);
    suppressedUntil=2000;idle=true;await [...h.timeouts.values()][0]();
  }else{
    idle=path==='manual';suppressedUntil=2000;await command('status refresh',h.ctx);idle=true;
  }
  assert.equal(h.registry[0].cost.input,3);
  assert.equal(h.ctx.model,selected);assert.deepEqual(h.selections,[]);assert.equal(h.timeouts.size,0);
  assert.equal(h.ctx.modelRegistry.isSelectorSuppressed(selector),true);
  await command('status',h.ctx);assert.match(h.notices.at(-1)!,/cooldown/i);
  t.mock.timers.tick(1000);
  await command('status',h.ctx);assert.doesNotMatch(h.notices.at(-1)!,/cooldown/i);
  assert.equal(h.ctx.model,selected);assert.equal(requests,2);
  await h.timers[0]();
  assert.equal(h.ctx.model.cost.input,3);assert.equal(h.selections.length,1);assert.equal(requests,3);
});
test('/clear cancels a queued metadata update and removes its pending status',async t=>{
  let rate=1,idle=true;
  const h=harness(async()=>Response.json({data:[{id:'m',pricing:{input:rate,output:2}}]}));
  h.ctx.isIdle=()=>idle;
  await h.install();await h.handlers.get('session_start')!({},h.ctx);
  t.after(()=>h.handlers.get('session_shutdown')!({},h.ctx));
  h.ctx.model=structuredClone(h.registry[0]);rate=3;idle=false;
  await h.timers[0]();
  await h.commands.get('omniroute').handler('status',h.ctx);
  assert.match(h.notices.at(-1)!,/waiting for the session to become idle/i);
  const poll=[...h.timeouts.values()][0];
  await h.handlers.get('session_clear')!({},h.ctx);
  idle=true;await poll?.();
  await h.commands.get('omniroute').handler('status',h.ctx);
  assert.doesNotMatch(h.notices.at(-1)!,/waiting for the session to become idle/i);
  assert.equal(h.ctx.model.cost.input,1);
  assert.deepEqual(h.selections,[]);
});
for(const latestRate of [3,5,1]) {
  test(`[REV-04] a queued metadata update follows the picker price ${latestRate}`,async t=>{
    let rate=1,idle=true,requests=0;
    const h=harness(async()=>{requests++;return Response.json({data:[{id:'m',pricing:{input:rate,output:2}}]});});
    h.ctx.isIdle=()=>idle;
    await h.install();await h.handlers.get('session_start')!({},h.ctx);
    t.after(()=>h.handlers.get('session_shutdown')!({},h.ctx));
    h.ctx.model=structuredClone(h.registry[0]);rate=3;idle=false;
    await h.timers[0]();
    assert.equal(h.timeouts.size,1);
    assert.match(h.statuses.at(-1)!,/selected model pending/i);
    rate=latestRate;await h.ctx.modelRegistry.refreshDiscoverableProviders(['omniroute'],'online');
    idle=true;await [...h.timeouts.values()][0]();
    assert.equal(h.ctx.model.cost.input,latestRate);
    assert.equal(h.selections.length,latestRate===1?0:1);
    assert.equal(requests,3);assert.equal(h.timeouts.size,0);
    assert.doesNotMatch(h.statuses.at(-1)!,/pending/i);
    await h.commands.get('omniroute').handler('status',h.ctx);
    assert.doesNotMatch(h.notices.at(-1)!,/pending|waiting for the session/i);
  });
}
for(const projection of [
  {name:'the current standard window',window:272000,accept:true},
  {name:'the verified extended window',window:700000,tiers:{standard:272000,extended:700000},accept:true},
  {name:'a widened row without tier evidence',window:700000},
  {name:'a different standard tier',window:700000,tiers:{standard:256000,extended:700000}},
  {name:'an unrelated host window override',window:900000,tiers:{standard:272000,extended:900000}},
  {name:'an unrelated price override despite matching tiers',window:700000,tiers:{standard:272000,extended:700000},price:1},
  {name:'a stale maximum after the tiers collapse',window:256000,cap:256000,maximum:872000},
] as const)test(`a queued refresh accepts only the current cache projection: ${projection.name}`,async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-01-01T00:00:00Z')});
  const id='relay/context';
  let cap=872000,idle=true;
  const h=harness(async()=>Response.json({data:[{
    id,context_window:272000,max_context_window:872000,context_length:872000,max_input_tokens:cap,
  }]}));
  const registry=h.ctx.modelRegistry,refresh=registry.refreshDiscoverableProviders,find=registry.find;
  registry.authStorage={credentials:{generation:1}};
  registry.getProviderWebSearch=()=>h.provider?.webSearch;
  let receipt:{provider:string;source:'provider'|'cache';status:'ok'|'cached';stale:boolean;models:string[];fetchedAt:number}|undefined;
  registry.getProviderDiscoveryState=()=>receipt;
  registry.refreshDiscoverableProviders=async(ids:string[],strategy:string)=>{
    await refresh(ids,strategy);
    receipt={provider:'omniroute',source:'provider',status:'ok',stale:false,models:[id],fetchedAt:Date.now()};
  };
  registry.find=(provider:string,id:string)=>{
    const row=find(provider,id);
    if(!row)return;
    const {compat,...model}=row;
    return {...model,compatConfig:compat,contextWindow:receipt?.source==='cache'?projection.window:model.maxContextWindow??model.contextWindow,
      ...(receipt?.source==='cache' && 'maximum' in projection?{maxContextWindow:projection.maximum}:{}),
      ...(receipt?.source==='cache' && 'price' in projection?{cost:{...model.cost,input:projection.price}}:{})};
  };
  if('tiers' in projection)registry.contextWindowTiers=()=>projection.tiers;
  h.ctx.isIdle=()=>idle;
  await h.install();
  t.after(()=>h.handlers.get('session_shutdown')!({},h.ctx));
  await h.handlers.get('session_start')!({},h.ctx);
  const selected=h.ctx.model=registry.find('omniroute',id);
  assert.equal(selected.contextWindow,872000);

  idle=false;cap='cap' in projection?projection.cap:700000;
  await h.timers[0]();
  assert.match(h.statuses.at(-1)!,/selected model pending/i);
  assert.equal(h.ctx.model,selected);
  const queued=[...h.timeouts.values()][0];
  // Another manager installs a healthy cached projection of the same publication.
  t.mock.timers.tick(1);
  receipt={provider:'omniroute',source:'cache',status:'cached',stale:false,models:[id],fetchedAt:Date.now()};
  idle=true;await queued();
  if('accept' in projection){
    assert.equal(h.ctx.model.contextWindow,projection.window);
    assert.equal(h.ctx.model.maxContextWindow,700000);
    assert.deepEqual(h.selections,[h.ctx.model]);
  } else {
    assert.equal(h.ctx.model,selected);
    assert.deepEqual(h.selections,[]);
  }
  assert.doesNotMatch(h.statuses.at(-1)!,/pending/i);
});
test('a queued refresh accepts valid OMP long-context-capped cache projections and rejects tampered windows',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-01-01T00:00:00Z')});
  const id='relay/tiered-price';
  for(const scenario of [
    {name:'long-only capped standard',row:{id,context_length:1000000,max_input_tokens:1000000,pricing:{input:2,output:10,long_context:{threshold:200000,input:4,output:15}}},window:200000,tiers:{standard:200000,extended:1000000},accept:true},
    {name:'long-only extended',row:{id,context_length:1000000,max_input_tokens:1000000,pricing:{input:2,output:10,long_context:{threshold:200000,input:4,output:15}}},window:1000000,tiers:{standard:200000,extended:1000000},accept:true},
    {name:'long-and-max capped standard',row:{id,context_window:500000,max_context_window:1000000,context_length:1000000,max_input_tokens:1000000,pricing:{input:2,output:10,long_context:{threshold:200000,input:4,output:15}}},window:200000,tiers:{standard:200000,extended:1000000},accept:true},
    {name:'long-and-max extended',row:{id,context_window:500000,max_context_window:1000000,context_length:1000000,max_input_tokens:1000000,pricing:{input:2,output:10,long_context:{threshold:200000,input:4,output:15}}},window:1000000,tiers:{standard:200000,extended:1000000},accept:true},
    {name:'long-only tampered window',row:{id,context_length:1000000,max_input_tokens:1000000,pricing:{input:2,output:10,long_context:{threshold:200000,input:4,output:15}}},window:500000,tiers:{standard:200000,extended:1000000},accept:false},
  ] as const){
    let price=2,idle=true;
    const h=harness(async()=>Response.json({data:[{...scenario.row,pricing:{...scenario.row.pricing,input:price}}]}));
    const registry=h.ctx.modelRegistry,refresh=registry.refreshDiscoverableProviders,find=registry.find;
    registry.authStorage={credentials:{generation:1}};
    registry.getProviderWebSearch=()=>h.provider?.webSearch;
    let receipt:{provider:string;source:'provider'|'cache';status:'ok'|'cached';stale:boolean;models:string[];fetchedAt:number}|undefined;
    registry.getProviderDiscoveryState=()=>receipt;
    registry.refreshDiscoverableProviders=async(ids:string[],strategy:string)=>{
      await refresh(ids,strategy);
      receipt={provider:'omniroute',source:'provider',status:'ok',stale:false,models:[id],fetchedAt:Date.now()};
    };
    registry.find=(provider:string,modelId:string)=>{
      const row=find(provider,modelId);
      if(!row)return;
      const {compat,...model}=row;
      return {...model,compatConfig:compat,contextWindow:receipt?.source==='cache'?scenario.window:scenario.tiers.standard};
    };
    registry.contextWindowTiers=()=>scenario.tiers;
    h.ctx.isIdle=()=>idle;
    await h.install();
    await h.handlers.get('session_start')!({},h.ctx);
    const selected=h.ctx.model=registry.find('omniroute',id);
    idle=false;price=3;
    await h.timers[0]();
    const queued=[...h.timeouts.values()][0];
    t.mock.timers.tick(1);
    receipt={provider:'omniroute',source:'cache',status:'cached',stale:false,models:[id],fetchedAt:Date.now()};
    idle=true;await queued();
    if(scenario.accept)assert.equal(h.ctx.model.cost.input,3,scenario.name);
    else assert.equal(h.ctx.model,selected,scenario.name);
    await h.handlers.get('session_shutdown')!({},h.ctx);
  }
});

test('[AUD-007] explicit refresh can replace a just-received last-good snapshot and rebind', {timeout:5000},async(t)=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-01-01T00:00:00Z')});
  let live=false;
  let requests=0;
  const h=harness(async()=>{
    requests++;
    return Response.json({data:[{id:'m',pricing:{input:live?3:1,output:2}}]},
      {headers:{'X-OmniRoute-Catalog':live?'fresh':'last-good'}});
  });
  await h.install();
  t.after(()=>h.handlers.get('session_shutdown')!({},h.ctx));
  await h.handlers.get('session_start')!({},h.ctx);
  h.ctx.model=h.registry[0];
  live=true;
  await h.commands.get('omniroute').handler('status refresh',h.ctx);
  assert.equal(requests,2);
  assert.equal(h.ctx.model.cost.input,3);
  assert.equal(h.selections.length,1);
  assert.equal(h.noticeTypes.at(-1),'info');
  assert.doesNotMatch(h.notices.at(-1)!,/catalog freshness: last-good|refresh failed/i);
});
test('[AUD-007] a superseded rebind cannot publish a stale rejection',{timeout:5000},async t=>{
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  let size=8192;
  const h=harness(async()=>Response.json({data:[{id:'m',context_length:size}]}),async()=>{
    entered.resolve();await release.promise;return false;
  });
  await h.install();await h.handlers.get('session_start')!({},h.ctx);
  h.ctx.model=h.registry[0];size=16384;
  const previous=h.timers[0]();
  t.after(async()=>{release.resolve();await previous;await h.handlers.get('session_shutdown')!({},h.ctx);});
  await entered.promise;
  size=8192;await h.ctx.modelRegistry.refreshDiscoverableProviders(['omniroute'],'online');
  const before=h.notices.length;
  release.resolve();await previous;
  assert.equal(h.ctx.model.contextWindow,8192);
  assert.deepEqual(h.notices.slice(before),[]);
});
for(const [outcome,rateAfterPicker,writes,selectedRate] of [
  ['success',5,[3,5],5],
  ['rejection',5,[3],1],
  ['throw',5,[3],1],
  ['unchanged',3,[3],3],
  ['reversion',1,[3,1],1],
  ['new role',5,[3],3],
  ['cooldown',5,[3],3],
  ['last-good',5,[3],3],
  ['new credential',5,[3],3],
  ['new owner',5,[3],1],
] as const)test(`[REV-09] F5 overtakes a fired idle write: ${outcome}`,{timeout:5000},async t=>{
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  let rate=1,idle=true,gets=0,marked=false,suppressed=false;
  const attempts:number[]=[];
  const h=harness(async()=>{
    gets++;return Response.json({data:[{id:'m',pricing:{input:rate,output:2}}]},
      {headers:marked?{'X-OmniRoute-Catalog':'last-good'}:{}});
  },async next=>{
    attempts.push(next.cost.input);
    if(attempts.length!==1)return true;
    entered.resolve();await release.promise;
    if(outcome==='throw')throw new Error('obsolete authentication error');
    return outcome!=='rejection' && outcome!=='new owner';
  });
  h.ctx.isIdle=()=>idle;
  h.ctx.modelRegistry.isSelectorSuppressed=(selector:string)=>suppressed && selector==='omniroute/m';
  await h.install();await h.handlers.get('session_start')!({},h.ctx);
  t.after(()=>h.handlers.get('session_shutdown')!({},h.ctx));
  h.ctx.model=structuredClone(h.registry[0]);rate=3;idle=false;await h.timers[0]();
  assert.equal(h.timeouts.size,1);
  idle=true;const write=[...h.timeouts.values()][0]!();
  let statuses=0,notices=0;
  try {
    await entered.promise;
    marked=outcome==='last-good';
    if(outcome==='new credential')h.setDiscoveryKey('synthetic-other');
    rate=rateAfterPicker;await h.ctx.modelRegistry.refreshDiscoverableProviders(['omniroute'],'online');
    suppressed=outcome==='cooldown';
    if(outcome==='new role')h.ctx.sessionManager.getBranch=()=>[{type:'model_change',role:'analyst'}];
    if(outcome==='new owner') {
      h.ctx.sessionManager.getSessionId=()=> 'replacement-session';
      await h.handlers.get('session_switch')!({},h.ctx);
    }
    statuses=h.statuses.length;notices=h.notices.length;
  } finally {release.resolve();await write;}
  assert.deepEqual(attempts,writes);assert.equal(h.ctx.model.cost.input,selectedRate);
  assert.equal(gets,3);assert.equal(h.timeouts.size,0);assert.equal(h.notices.length,notices+(outcome==='cooldown'?1:0));
  if(outcome==='new owner')assert.equal(h.statuses.length,statuses);
  assert.doesNotMatch(h.statuses.at(-1)!,/selected model (pending|rejected|failed)/i);
  await h.commands.get('omniroute').handler('status',h.ctx);
  assert.doesNotMatch(h.notices.at(-1)!,/waiting for the session|metadata (was not applied because|could not be applied)/i);
  if(outcome==='cooldown')assert.match(h.notices.at(-1)!,/cooldown/i);
  if(outcome==='last-good')assert.match(h.notices.at(-1)!,/metadata was not applied from.*last-good/i);
});
test('[REV-09] a fired idle write reconciles after the pending F5 catalog arrives',{timeout:5000},async t=>{
  const writing=Promise.withResolvers<void>(),releaseWrite=Promise.withResolvers<void>();
  const fetching=Promise.withResolvers<void>(),releaseFetch=Promise.withResolvers<void>();
  let gets=0,idle=true;
  const attempts:number[]=[];
  const h=harness(async()=>{
    const request=++gets;
    if(request===3){fetching.resolve();await releaseFetch.promise;}
    return Response.json({data:[{id:'m',pricing:{input:request===1?1:request===2?3:5,output:2}}]});
  },async next=>{
    attempts.push(next.cost.input);
    if(attempts.length===1){writing.resolve();await releaseWrite.promise;}
    return true;
  });
  h.ctx.isIdle=()=>idle;
  await h.install();await h.handlers.get('session_start')!({},h.ctx);
  t.after(()=>h.handlers.get('session_shutdown')!({},h.ctx));
  h.ctx.model=structuredClone(h.registry[0]);idle=false;await h.timers[0]();
  assert.equal(h.timeouts.size,1);
  idle=true;const write=[...h.timeouts.values()][0]!();
  let picker:Promise<unknown>|undefined;
  try {
    await writing.promise;
    picker=h.ctx.modelRegistry.refreshDiscoverableProviders(['omniroute'],'online');
    await fetching.promise;
    releaseWrite.resolve();await setImmediate();
    // Let any idle timers fire while the picker GET is still gated.
    for(let i=0;i<3;i++)await [...h.timeouts.values()][0]?.();
    assert.deepEqual(attempts,[3]);
    assert.equal(h.ctx.model.cost.input,3);
    assert.equal(gets,3);
  } finally {
    releaseWrite.resolve();releaseFetch.resolve();await Promise.all([write,picker]);
  }
  assert.ok(h.timeouts.size<=1,'F5 must not leave more than one idle timer');
  await [...h.timeouts.values()][0]?.();
  assert.deepEqual(attempts,[3,5]);assert.equal(h.ctx.model.cost.input,5);
  assert.equal(gets,3);assert.equal(h.timeouts.size,0);
  assert.doesNotMatch(h.statuses.at(-1)!,/selected model pending/i);
  await h.commands.get('omniroute').handler('status',h.ctx);
  assert.doesNotMatch(h.notices.at(-1)!,/waiting for the session/i);
});
for(const [point,name] of [
  ['GET','a refresh superseded during its GET clears phantom idle status'],
  ['write','a refresh superseded during its direct write clears phantom idle status'],
  ['success','a replacement refresh keeps its new idle timer'],
] as const)test(`[REV-09] ${name}`,{timeout:5000},async t=>{
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  let gets=0,idle=true;
  const attempts:number[]=[];
  const h=harness(async()=>{
    const request=++gets;
    if(request===3 && point==='GET'){entered.resolve();await release.promise;}
    return Response.json({data:[{id:'m',pricing:{input:[1,3,4,5][request-1],output:2}}]});
  },async next=>{
    attempts.push(next.cost.input);
    if(next.cost.input===4 && point==='write'){entered.resolve();await release.promise;}
    return true;
  });
  h.ctx.isIdle=()=>idle;
  await h.install();await h.handlers.get('session_start')!({},h.ctx);
  t.after(()=>h.handlers.get('session_shutdown')!({},h.ctx));
  h.ctx.model=structuredClone(h.registry[0]);idle=false;await h.timers[0]();
  assert.equal(h.timeouts.size,1);
  idle=point==='write';
  const refresh=h.commands.get('omniroute').handler('status refresh',h.ctx);
  try {
    if(point!=='success'){
      await entered.promise;
      await h.ctx.modelRegistry.refreshDiscoverableProviders(['omniroute'],'online');
    }
  } finally {release.resolve();await refresh;}
  if(point==='success'){
    assert.equal(h.timeouts.size,1);
    await h.commands.get('omniroute').handler('status',h.ctx);
    assert.match(h.notices.at(-1)!,/waiting for the session/i);
  }
  assert.ok(h.timeouts.size<=1);
  idle=true;await [...h.timeouts.values()][0]?.();
  assert.equal(h.timeouts.size,0);
  assert.doesNotMatch(h.statuses.at(-1)!,/selected model pending/i);
  await h.commands.get('omniroute').handler('status',h.ctx);
  assert.doesNotMatch(h.notices.at(-1)!,/waiting for the session/i);
  assert.equal(gets,point==='success'?3:4);
  assert.ok(!attempts.includes(3),'the canceled write must not reapply the old price');
  if(point==='success'){
    assert.deepEqual(attempts,[4]);assert.equal(h.ctx.model.cost.input,4);
  }
});
test('a fired idle rebind awaiting authentication cannot leave B selected after a refresh reverts to A',{timeout:5000},async(t)=>{
  const entered=Promise.withResolvers<void>();const gate=Promise.withResolvers<void>();
  let context=8192;let idle=true;
  const h=harness(async()=>Response.json({data:[{id:'m',context_length:context}]}),async model=>{
    if(model.contextWindow===16384){entered.resolve();await gate.promise;}
    return true;
  });
  h.ctx.isIdle=()=>idle;
  const work:Promise<unknown>[]=[];
  t.after(async()=>{gate.resolve();await Promise.allSettled(work);await h.handlers.get('session_shutdown')!({},h.ctx);});
  await h.install();h.ctx.model={provider:'omniroute',id:'m'};
  await h.handlers.get('session_start')!({},h.ctx);
  assert.equal(h.ctx.model.contextWindow,8192);
  idle=false;context=16384;await h.timers[0]();
  assert.equal(h.registry[0].contextWindow,16384);assert.equal(h.timeouts.size,1);
  idle=true;work.push([...h.timeouts.values()][0]());
  await entered.promise;
  context=8192;work.push(h.commands.get('omniroute').handler('status refresh',h.ctx));
  // Drain the in-memory refresh, but also allow hosts that serialize it behind setModel.
  await setImmediate();
  gate.resolve();await Promise.all(work);
  assert.equal(h.registry[0].contextWindow,8192);
  assert.equal(h.ctx.model.contextWindow,8192);
  assert.equal(h.timeouts.size,0);
});
test('deferred rebinds stop after selection changes, discovery failure, session switch, branch or shutdown',async()=>{
  for(const stop of ['selection','failure','switch','branch','shutdown']) {
    let rate=1;let fail=false;let idle=true;
    const h=harness(async()=>fail?new Response('',{status:503}):Response.json({data:[{id:'m',pricing:{input:rate,output:2}}]}));
    h.ctx.isIdle=()=>idle;
    await h.install();await h.handlers.get('session_start')!({},h.ctx);
    h.ctx.model=structuredClone(h.registry[0]);rate=3;idle=false;await h.timers[0]();
    const queued=[...h.timeouts.values()][0];
    if(stop==='selection')h.ctx.model={provider:'omniroute',id:'new-selection'};
    if(stop==='failure'){fail=true;await h.timers[0]();assert.equal(h.timeouts.size,0);}
    if(stop==='switch'){
      h.ctx.sessionManager.getSessionId=()=>'resumed-session';
      rate=1;
      await h.handlers.get('session_switch')!({type:'session_switch',reason:'resume',previousSessionFile:undefined},h.ctx);
      assert.equal(h.timeouts.size,0);
    }
    if(stop==='branch'){
      h.ctx.sessionManager.getSessionId=()=>'branched-session';
      await h.handlers.get('session_branch')?.({type:'session_branch',reason:'btw',previousSessionFile:undefined},h.ctx);
      assert.equal(h.timeouts.size,0);
      await h.timers[0]();
      assert.equal(h.timeouts.size,0);
      await h.commands.get('omniroute').handler('status',h.ctx);
      assert.doesNotMatch(h.notices.at(-1)!,/waiting for the session to become idle/i);
    }
    if(stop==='shutdown'){await h.handlers.get('session_shutdown')!({},h.ctx);assert.equal(h.timeouts.size,0);}
    const selected=h.ctx.model;idle=true;await queued();
    assert.equal(h.ctx.model,selected);assert.deepEqual(h.selections,[]);assert.equal(h.timeouts.size,0);
    if(stop!=='shutdown')await h.handlers.get('session_shutdown')!({},h.ctx);
  }
});
for(const composer of ['true','false'])test(`model and moderation suggestions expire on rotation or failed discovery, composer=${composer}`,async t=>{
  const credentials={generation:1};
  let key='primary',failed=false,reads=0,requests=0;
  const h=harness(async()=>{
    requests++;
    if(failed)return new Response(null,{status:503});
    return Response.json({data:[
      {id:`${key}/safe`,context_length:32000,capabilities:{structured_output:true}},
      {id:`${key}/moderate`,type:'moderation'},
      {id:`${key}/req_1234567890`},{id:`${key}/fixture-session`},{id:`${key}/bad\u202evalue`},
    ]});
  },undefined,{OMNIROUTE_COMPOSER:composer,OMNIROUTE_ONLINE_TOOLS:'true'});
  h.ctx.modelRegistry.authStorage={credentials};
  h.ctx.modelRegistry.getApiKeyForProvider=async()=>{reads++;return env.OMNIROUTE_API_KEY;};
  await h.install();t.after(()=>h.handlers.get('session_shutdown')!({},h.ctx));
  await h.handlers.get('session_start')!({},h.ctx);
  const cmd=h.commands.get('omniroute'),complete=(prefix:string)=>cmd.getArgumentCompletions(prefix)??[];
  const visible=(prefix:string)=>complete(prefix).map((item:any)=>item.value);
  const before=reads;
  assert.deepEqual(visible('model primary/'),['model primary/safe','model primary/moderate']);
  const choice=complete('model primary/safe')[0];
  assert.match(choice.description,/structured output/i);
  assert.match(choice.state,/32,000/);
  assert.deepEqual(visible('online moderate --model pri'),['online moderate --model primary/moderate']);
  assert.equal(reads,before);assert.equal(requests,1);
  credentials.generation++;
  assert.deepEqual(visible('model ').map((name:string)=>name.trim()),['model query','model --','model --health']);
  assert.deepEqual(visible('online moderate --model '),[]);
  key='new';await h.timers[0]();
  assert.deepEqual(visible('model new/s'),['model new/safe']);
  assert.deepEqual(visible('model primary/'),[]);
  failed=true;await h.timers[0]();
  assert.deepEqual(visible('model ').map((name:string)=>name.trim()),['model query','model --','model --health']);
  assert.deepEqual(visible('online moderate --model '),[]);
});
test('model inspection explains skipped IDs, fallback limits, and qualified selectors',async()=>{
  const h=harness(async url=>new URL(String(url)).pathname==='/v1/models/health'
    ?Response.json({data:[{id:'vendor/chat',state:'ok'}]})
    :Response.json({data:[{id:'vendor/chat'},{id:'vendor/no-tools',capabilities:{tool_calling:false}},{id:'omniroute/vendor/chat',context_length:9000,max_output_tokens:1000}]}));
  await h.install();await h.handlers.get('session_start')!({},h.ctx);
  const inspect=h.commands.get('omniroute');
  await inspect.handler('model omniroute/vendor/no-tools',h.ctx);
  const skipped=JSON.parse(h.notices.at(-1)!);
  assert.equal(skipped.id,'vendor/no-tools');assert.equal(skipped.accepted,false);
  assert.deepEqual(skipped.rejections.map((r:any)=>r.reason),['tools-required']);
  await inspect.handler('model vendor/chat',h.ctx);
  const accepted=JSON.parse(h.notices.at(-1)!);
  assert.equal(accepted.accepted,true);assert.deepEqual(accepted.defaultsUsed,['context_length=8192','max_output_tokens=2048']);
  assert.match(accepted.guidance,/OMNIROUTE_OVERRIDES_FILE/);
  await inspect.handler('model omniroute/vendor/chat',h.ctx);
  assert.equal(JSON.parse(h.notices.at(-1)!).id,'omniroute/vendor/chat');
  await h.commands.get('omniroute').handler('status',h.ctx);
  assert.match(h.notices.at(-1)!,/tools-required: 1/);assert.match(h.notices.at(-1)!,/chat: 1 context, 1 output/);
  await h.handlers.get('session_shutdown')!({},h.ctx);
});
test('the model browser pages, filters and inspects locally; the explicit health flag checks only the chosen ID',async t=>{
  const requests:string[]=[];
  let changed=false;
  const h=harness(async url=>{
    const path=new URL(String(url)).pathname;
    requests.push(path);
    if(path.endsWith('/health'))return Response.json({data:[{id:'vendor/alpha',state:'ok',none_honored:false}]});
    return Response.json({data:[
      ...Array.from({length:75},(_,i)=>({id:`many/${i}`})),
      {id:'vendor/alpha',name:'Alpha',owned_by:'vendor',context_length:changed?160000:80000,
        capabilities:{vision:true,tool_calling:true,reasoning:true,effort_tiers:['none','low','high']},pricing:{input:1,output:4}},
      {id:'vendor/locked',capabilities:{tool_calling:false}},
      ...(changed?[{id:'vendor/embed',type:'embedding'}]:[]),
    ]});
  });
  await h.install();t.after(()=>h.handlers.get('session_shutdown')!({},h.ctx));
  await h.handlers.get('session_start')!({},h.ctx);
  changed=true;await h.timers[0]();
  const inspect=h.commands.get('omniroute');
  h.ctx.ui.searchSelect=async(_title:string,source:any)=>{
    const search=(q:string,cursor?:string)=>source.search(q,cursor,new AbortController().signal);
    const first=await search('many/');
    assert.ok(first.next);
    const second=await search('many/',first.next);
    assert.ok(second.items.length>0);
    assert.ok(!second.items.some((r:any)=>first.items.some((s:any)=>s.label===r.label)));
    const rejected=await search('provider:vendor status:rejected');
    assert.deepEqual(rejected.items.map((r:any)=>r.label),['omniroute/vendor/locked']);
    assert.match(rejected.items[0].description,/tool/i);
    assert.deepEqual((await search('change:added kind:embedding')).items.map((r:any)=>r.label),['omniroute/vendor/embed']);
    const match=await search('family:alpha provider:vendor kind:chat tools:yes vision:yes reasoning:high context:128k price:known change:changed');
    assert.deepEqual(match.items.map((r:any)=>r.label),['omniroute/vendor/alpha']);
    assert.deepEqual((await search('omniroute/vendor/alpha')).items,match.items);
    assert.deepEqual((await search('context:200k')).items,[]);
    assert.deepEqual(requests,['/v1/models','/v1/models']);
    return match.items[0].value;
  };
  await inspect.handler('model',h.ctx);
  assert.deepEqual(requests,['/v1/models','/v1/models']);
  assert.equal(JSON.parse(h.notices.at(-1)!).id,'vendor/alpha');
  await inspect.handler('model --health vendor/alpha',h.ctx);
  assert.equal(requests.at(-1),'/v1/models/health');
  assert.equal(requests.length,3);
  const report=JSON.parse(h.notices.at(-1)!);
  assert.equal(report.id,'vendor/alpha');assert.equal(report.health.none_honored,false);
  assert.deepEqual(report.reasoning.advertisedEfforts,['none','low','high']);
  assert.deepEqual(report.reasoning.selectableEfforts,['low','high']);
  assert.equal(report.reasoning.off,'none-effort');
  assert.deepEqual(h.selections,[]);
});
test('model inspection resolves an independent speech selector and never substitutes the transcription twin',async t=>{
  let speech=true;
  const h=harness(async url=>new URL(String(url)).pathname.endsWith('/health')?Response.json({data:[]}):
    Response.json({data:[
      {id:'vendor/duplex',type:'audio',subtype:'transcription'},
      ...(speech?[{id:'vendor/duplex',type:'audio',subtype:'speech',speech_formats:['mp3']}]:[]),
    ]}));
  await h.install();t.after(()=>h.handlers.get('session_shutdown')!({},h.ctx));
  await h.handlers.get('session_start')!({},h.ctx);
  const cmd=h.commands.get('omniroute');
  const selector='omniroute-speech/vendor/duplex';
  assert.deepEqual(cmd.getArgumentCompletions('model omniroute-speech/')?.map((choice:any)=>choice.value),[`model ${selector}`]);
  await cmd.handler(`model ${selector}`,h.ctx);
  const tts=JSON.parse(h.notices.at(-1)!);
  assert.deepEqual([tts.id,tts.kind,tts.selector,tts.speechFormats],['vendor/duplex','tts',selector,['mp3']]);
  h.ctx.ui.searchSelect=async(_title:string,source:any)=>{
    const page=await source.search(selector,undefined,new AbortController().signal);
    assert.deepEqual(page.items.map((row:any)=>row.label),[selector]);
    return page.items[0].value;
  };
  await cmd.handler('model',h.ctx);
  assert.equal(JSON.parse(h.notices.at(-1)!).kind,'tts');
  for(const name of ['vendor/duplex','omniroute/vendor/duplex']){
    await cmd.handler(`model ${name}`,h.ctx);
    assert.equal(JSON.parse(h.notices.at(-1)!).kind,'stt');
  }
  speech=false;await h.timers[0]();
  await cmd.handler(`model ${selector}`,h.ctx);
  assert.equal(h.noticeTypes.at(-1),'warning');assert.doesNotMatch(h.notices.at(-1)!,/transcription/);
});
test('legacy model picker supports paging, filtering, cancellation and invalidated session bindings',async t=>{
  let health=0;
  const h=harness(async url=>{
    if(new URL(String(url)).pathname.endsWith('/health')){health++;return Response.json({data:[]});}
    return Response.json({data:Array.from({length:80},(_,i)=>({id:`vendor/m${i}`,type:i===79?'rerank':'chat'}))});
  });
  await h.install();t.after(()=>h.handlers.get('session_shutdown')!({},h.ctx));
  await h.handlers.get('session_start')!({},h.ctx);
  const cmd=h.commands.get('omniroute');
  let page=0;
  h.ctx.ui.input=async()=> 'kind:rerank';
  h.ctx.ui.select=async(_title:string,choices:string[])=>{
    if(++page===1)return choices.find(label=>label.startsWith('Next'));
    if(page===2)return choices.find(label=>label.startsWith('Search'));
    return choices.find(label=>label.includes('vendor/m79'));
  };
  await cmd.handler('model',h.ctx);
  assert.equal(page,3);assert.equal(JSON.parse(h.notices.at(-1)!).id,'vendor/m79');
  h.ctx.ui.select=async()=>undefined;
  await cmd.handler('model',h.ctx);
  h.ctx.ui.searchSelect=async(_title:string,source:any)=>{
    const choice=(await source.search('m79',undefined,new AbortController().signal)).items[0];
    await h.handlers.get('session_branch')!({},h.ctx);
    return choice.value;
  };
  await cmd.handler('model',h.ctx);
  assert.equal(health,0,'local, cancelled or obsolete choices must not trigger a lookup');
  assert.deepEqual(h.selections,[]);
});
test('reasoning inspection separates advertised tiers from locked aliases and gateway policy',async t=>{
  const capabilities={reasoning:true,effort_tiers:['low','medium','high']};
  const h=harness(async url=>new URL(String(url)).pathname.endsWith('/health')?Response.json({data:[]}):Response.json({data:[
    {id:'cc/claude-opus-5-high',owned_by:'claude',capabilities},
    {id:'no-think/cc/claude-sonnet-4-6',capabilities},
    {id:'minimax/MiniMax-M3.1-Flash',owned_by:'minimax',capabilities},
    {id:'model/always',capabilities:{...capabilities,alwaysReasons:true}},
  ]}));
  await h.install();t.after(()=>h.handlers.get('session_shutdown')!({},h.ctx));
  await h.handlers.get('session_start')!({},h.ctx);
  const inspect=async(id:string)=>{
    await h.commands.get('omniroute').handler(`model ${id}`,h.ctx);
    return JSON.parse(h.notices.at(-1)!).reasoning;
  };
  const tier=await inspect('cc/claude-opus-5-high');
  assert.equal(tier.fixedEffort,'high');assert.deepEqual(tier.selectableEfforts,[]);
  assert.equal((await inspect('no-think/cc/claude-sonnet-4-6')).fixedEffort,'none');
  const mini=await inspect('minimax/MiniMax-M3.1-Flash');
  assert.match(mini.policy,/MINIMAX_M31_FORCE_ADAPTIVE_THINKING/);
  assert.match(mini.policy,/unknown|unconfirmed/);
  assert.equal((await inspect('model/always')).alwaysReasons,true);
});
test('a retired Claude Web selection is reported missing, never silently redirected to a new ID',async t=>{
  let initial=true;
  const h=harness(async()=>Response.json({data:[{id:initial?'cw/claude-opus-5':'cw/claude-sonnet-5-5',owned_by:'claude-web',capabilities:{tool_calling:false}}]}),
    async()=>true,{OMNIROUTE_REQUIRE_TOOLS:'false'});
  await h.install();t.after(()=>h.handlers.get('session_shutdown')!({},h.ctx));
  await h.handlers.get('session_start')!({},h.ctx);
  const old=h.ctx.model=h.registry[0];initial=false;
  await h.commands.get('omniroute').handler('status refresh',h.ctx);
  assert.match(h.notices.at(-1)!,/missing|absent/);
  assert.equal(h.ctx.model,old);assert.deepEqual(h.selections,[]);
  await h.commands.get('omniroute').handler('status changes',h.ctx);
  const diff=JSON.parse(h.notices.at(-1)!).changes;
  assert.equal(diff.removed[0].id,'cw/claude-opus-5');assert.equal(diff.added[0].id,'cw/claude-sonnet-5-5');
});
test('catalog success and changes survive rejected or thrown selected-model updates, including deferred updates',async()=>{
  for(const failure of ['rejected','failed'])for(const deferred of [false,true]) {
    let context=8192;let idle=true;let recover=false;
    const h=harness(async()=>Response.json({data:[{id:'m',context_length:context}]}),async()=>{
      if(recover)return true;
      if(failure==='failed')throw new Error('private host error');
      return false;
    });
    h.ctx.isIdle=()=>idle;
    await h.install();await h.handlers.get('session_start')!({},h.ctx);
    const selected=h.ctx.model=structuredClone(h.registry[0]);context=16384;idle=!deferred;
    await h.timers[0]();
    if(deferred){assert.equal(h.timeouts.size,1);idle=true;await [...h.timeouts.values()][0]();}
    assert.equal(h.registry[0].contextWindow,16384);assert.equal(h.ctx.model,selected);assert.deepEqual(h.selections,[]);
    assert.equal(h.statuses.at(-1),`omniroute: 1 models; selected model ${failure}`);
    await h.commands.get('omniroute').handler('status',h.ctx);assert.equal(h.noticeTypes.at(-1),'warning');
    assert.ok(!h.notices.join('\n').includes('private host error'));
    await h.commands.get('omniroute').handler('status changes',h.ctx);
    assert.deepEqual(JSON.parse(h.notices.at(-1)!).changes.changed.map((change:any)=>[change.id,change.categories]),[['m',['limits']]]);
    recover=true;await h.timers[0]();
    assert.equal(h.ctx.model.contextWindow,16384);assert.equal(h.selections.length,1);
    assert.equal(h.statuses.at(-1),'omniroute: 1 models');
    await h.commands.get('omniroute').handler('status',h.ctx);assert.equal(h.noticeTypes.at(-1),'info');
    await h.handlers.get('session_shutdown')!({},h.ctx);
  }
});
test('a selected chat ID rediscovered as an embedding warns once and rebinds only after chat returns',async()=>{
  let type='chat';let context=8192;
  const h=harness(async()=>Response.json({data:[{id:'m',type,context_length:context}]}));
  await h.install();await h.handlers.get('session_start')!({},h.ctx);
  const selected=h.ctx.model=structuredClone(h.registry[0]);
  type='embedding';context=16384;
  await h.timers[0]();await h.timers[0]();
  assert.equal(h.registry[0].kind,'embedding');
  assert.equal(h.ctx.model,selected);assert.deepEqual(h.selections,[]);assert.equal(h.timeouts.size,0);
  assert.equal(h.statuses.at(-1),'omniroute: 1 models; selected model incompatible');
  assert.equal(h.noticeTypes.filter(type=>type==='warning').length,1);
  await h.commands.get('omniroute').handler('status',h.ctx);
  assert.equal(h.noticeTypes.at(-1),'warning');assert.match(h.notices.at(-1)!,/incompatible.*chat/i);
  type='chat';await h.timers[0]();
  assert.equal(h.selections.length,1);assert.equal(h.ctx.model.kind,'chat');assert.equal(h.ctx.model.contextWindow,16384);
  await h.commands.get('omniroute').handler('status',h.ctx);
  assert.equal(h.noticeTypes.at(-1),'info');assert.equal(h.statuses.at(-1),'omniroute: 1 models');
  await h.handlers.get('session_shutdown')!({},h.ctx);
});
test('startup does not rebind a stale chat registry row when discovery assigned its ID to another kind',async()=>{
  const h=harness(async()=>Response.json({data:[{id:'m',type:'embedding'}]}));
  const selected=h.ctx.model={provider:'omniroute',id:'m',api:'omniroute-chat'};
  h.ctx.modelRegistry.find=()=>({...selected,contextWindow:16384});
  await h.install();await h.handlers.get('session_start')!({},h.ctx);
  await h.timers[0]();
  assert.equal(h.ctx.model,selected);assert.deepEqual(h.selections,[]);
  assert.equal(h.statuses.at(-1),'omniroute: 1 models; selected model incompatible');
  assert.equal(h.noticeTypes.filter(type=>type==='warning').length,1);
  await h.handlers.get('session_shutdown')!({},h.ctx);
});
test('idle rebinding rechecks both live host kinds even when the discovered ID is still chat',async()=>{
  for(const changed of ['selection','registry']) {
    let context=8192;let idle=true;
    const h=harness(async()=>Response.json({data:[{id:'m',context_length:context}]}));
    h.ctx.isIdle=()=>idle;
    await h.install();await h.handlers.get('session_start')!({},h.ctx);
    h.ctx.model=structuredClone(h.registry[0]);context=16384;idle=false;
    await h.timers[0]();assert.equal(h.timeouts.size,1);
    const image={...h.registry[0],kind:'image',api:'openai-images'};
    if(changed==='selection')h.ctx.model=image;
    else h.registry[0]=image;
    const selected=h.ctx.model;idle=true;
    await [...h.timeouts.values()][0]();
    assert.equal(h.ctx.model,selected);assert.deepEqual(h.selections,[]);assert.equal(h.timeouts.size,0);
    assert.equal(h.statuses.at(-1),'omniroute: 1 models; selected model incompatible');
    await h.handlers.get('session_shutdown')!({},h.ctx);
  }
});
test('a missing selected model warns without switching, deduplicates alerts, and recovers when it returns',async()=>{
  let present=true;
  const h=harness(async()=>Response.json({data:present?[{id:'m'}]:[]}));
  await h.install();await h.handlers.get('session_start')!({},h.ctx);
  const selected=h.ctx.model=structuredClone(h.registry[0]);present=false;
  await h.timers[0]();
  assert.equal(h.registry.length,0);assert.equal(h.ctx.model,selected);assert.deepEqual(h.selections,[]);
  assert.equal(h.statuses.at(-1),'omniroute: 0 models; selected model missing');
  const warnings=h.noticeTypes.filter(type=>type==='warning').length;assert.equal(warnings,1);
  await h.timers[0]();assert.equal(h.noticeTypes.filter(type=>type==='warning').length,warnings);
  present=true;await h.timers[0]();
  assert.equal(h.ctx.model,selected);assert.deepEqual(h.selections,[]);assert.equal(h.statuses.at(-1),'omniroute: 1 models');
  await h.commands.get('omniroute').handler('status',h.ctx);assert.equal(h.noticeTypes.at(-1),'info');
  await h.handlers.get('session_shutdown')!({},h.ctx);
});
test('selection warnings do not follow a different selected model or survive a failed catalog refresh',async()=>{
  let rows=[{id:'m'},{id:'other'}];let fail=false;
  const h=harness(async()=>fail?new Response('',{status:503}):Response.json({data:rows}));
  await h.install();await h.handlers.get('session_start')!({},h.ctx);
  const selected=h.ctx.model=structuredClone(h.registry[0]);rows=[{id:'other'}];await h.timers[0]();
  h.ctx.model=structuredClone(h.registry[0]);
  await h.commands.get('omniroute').handler('status',h.ctx);
  assert.equal(h.noticeTypes.at(-1),'info');assert.equal(h.statuses.at(-1),'omniroute: 1 models');
  h.ctx.model=selected;await h.timers[0]();fail=true;await h.timers[0]();
  assert.equal(h.statuses.at(-1),'omniroute: gateway unreachable');assert.equal(h.ctx.model,selected);
  await h.handlers.get('session_shutdown')!({},h.ctx);
});
test('discovery failures are classified as rejected credentials or an invalid response',async()=>{
  let response=()=>new Response('',{status:401});
  const h=harness(async()=>response());
  await h.install();await h.handlers.get('session_start')!({},h.ctx);
  assert.equal(h.statuses.at(-1),'omniroute: credentials rejected');
  await h.commands.get('omniroute').handler('status',h.ctx);assert.match(h.notices.at(-1)!,/OMNIROUTE_API_KEY/);
  assert.match(h.notices.at(-1)!,/credentials: rejected/i);assert.match(h.notices.at(-1)!,/catalog freshness: unavailable/i);
  assert.doesNotMatch(h.notices.at(-1)!,/retaining last successful/i);
  response=()=>new Response('not json',{status:200});await h.timers[0]();
  assert.equal(h.statuses.at(-1),'omniroute: catalog stale');
  await h.commands.get('omniroute').handler('status',h.ctx);assert.doesNotMatch(h.notices.at(-1)!,/rejected the API key|unreachable or overloaded/);
  await h.handlers.get('session_shutdown')!({},h.ctx);
});
test('toggling a transport control does not raise a catalog-change alert',async()=>{
  const h=harness(async()=>Response.json({data:[{id:'a'},{id:'b'}]}));
  await h.install();await h.handlers.get('session_start')!({},h.ctx);
  await h.commands.get('omniroute').handler('setup controls inspect off',h.ctx);
  assert.equal(h.registry[0].api,'openai-completions');
  assert.ok(!h.notices.some(n=>/catalog changed/.test(n)));
  await h.commands.get('omniroute').handler('status changes',h.ctx);assert.match(h.notices.at(-1)!,/No catalog changes observed/);
  await h.handlers.get('session_shutdown')!({},h.ctx);
});
test('/omniroute usage sessions lists, shows detail and refuses dot-segment ids without a request',async()=>{
  const urls:string[]=[];
  const h=harness(async(url)=>{
    const path=new URL(String(url)).pathname;urls.push(path);
    if(path==='/v1/me/sessions')return Response.json({sessions:[{id:'key:abc',requestCount:2}],total:1,limit:20,offset:0});
    if(path==='/v1/me/sessions/key%3Aabc')return Response.json({session:{id:'key:abc'},recentRequests:[{model:'m',status:200}]});
    return new Response('',{status:404});
  });
  await h.install();await h.handlers.get('session_switch')!({},h.ctx);
  const run=(args:string)=>h.commands.get('omniroute').handler(`usage sessions ${args}`,h.ctx);
  await run('');assert.equal(JSON.parse(h.notices.at(-1)!).sessions[0].id,'key:abc');
  await run('key:abc');assert.equal(JSON.parse(h.notices.at(-1)!).recentRequests[0].model,'m');
  const count=urls.length;
  for(const id of ['..','.']){await run(id);assert.match(h.notices.at(-1)!,/Invalid OmniRoute session id/);assert.equal(h.noticeTypes.at(-1),'warning');}
  assert.equal(urls.length,count);
});
test('DEL and C1 controls in raw gateway metadata never reach notifications',async()=>{
  const h=harness(async()=>Response.json({data:[{id:'m',note:'a\u009bb'}]}));
  await h.install();await h.handlers.get('session_start')!({},h.ctx);
  await h.commands.get('omniroute').handler('model m',h.ctx);
  assert.match(h.notices.at(-1)!,/"note"/);assert.ok(!h.notices.at(-1)!.includes('\u009b'));
  await h.handlers.get('session_shutdown')!({},h.ctx);
});
test('a gateway echo of an API key containing C1 controls is still redacted',async()=>{
  const apiKey='sk-echo\u009bsecret';
  const h=harness(async()=>Response.json({data:[{id:'m',note:`echo ${apiKey}`}]}),async()=>true,{OMNIROUTE_API_KEY:apiKey});
  await h.install();await h.handlers.get('session_start')!({},h.ctx);
  await h.commands.get('omniroute').handler('model m',h.ctx);
  const shown=h.notices.at(-1)!;
  assert.match(shown,/"note"/);assert.ok(!shown.includes('sk-echosecret'));assert.match(shown,/echo \[redacted\]/);
  await h.handlers.get('session_shutdown')!({},h.ctx);
});

test('route reset relies on the current authenticated catalog deployment version and does not probe on refusal',async()=>{
  let version:string|undefined='3.8.57';
  const requests:[string,string|undefined,string|null][]=[];
  const h=harness(async(url,init)=>{
    const path=new URL(String(url)).pathname;
    requests.push([path,init?.method,new Headers(init?.headers).get('authorization')]);
    if(path==='/v1/models')return Response.json({data:[{id:'codex/model'}],gatewayVersion:'3.8.58'},
      {headers:version===undefined?{}:{'X-OmniRoute-Version':version}});
    assert.equal(path,'/api/resilience/reset');
    assert.deepEqual(JSON.parse(String(init?.body)),{provider:'codex'});
    return Response.json({ok:true,resetCount:1,message:'Reset 1 circuit breaker(s) and model lockouts'});
  },async()=>true,{OMNIROUTE_MANAGEMENT_API:'true'});
  let confirmations=0,approve=false;
  Object.assign(h.ctx,{mode:'tui'});
  h.ctx.ui.confirm=async()=>{confirmations++;return approve;};
  await h.install();
  await h.handlers.get('session_start')!({},h.ctx);
  const command=(args:string)=>h.commands.get('omniroute').handler(args,h.ctx);
  try{
    for(const advertised of ['3.8.57','3.8.56',undefined,'not-a-version','3.8.58-rc.1']){
      if(version!==advertised){version=advertised;await command('status refresh');}
      const before=requests.length;
      await command('route reset codex');
      assert.match(h.notices.at(-1)??'',/scoped reset needs OmniRoute 3\.8\.58 or newer.*older builds ignore the scope/i);
      assert.equal(confirmations,0);
      assert.equal(requests.length,before);
    }
    version='3.8.58';await command('status refresh');
    const before=requests.length;
    await command('route reset codex');
    assert.equal(confirmations,1);
    assert.equal(requests.length,before);
    version='3.9.0';await command('status refresh');
    approve=true;
    await command('route reset codex');
    assert.equal(confirmations,2);
    assert.deepEqual(requests.filter(([path])=>path==='/api/resilience/reset'),[
      ['/api/resilience/reset','POST','Bearer test-key'],
    ]);
    assert.match(h.notices.at(-1)??'',/Reset 1 circuit breaker/);
    h.ctx.ui.confirm=async()=>{
      version='3.8.57';await command('status refresh');return true;
    };
    await command('route reset codex');
    assert.equal(requests.filter(([path])=>path==='/api/resilience/reset').length,1);
  }finally{
    await h.handlers.get('session_shutdown')!({},h.ctx);
  }
});
