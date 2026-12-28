import test from 'node:test';
import assert from 'node:assert/strict';
import {readConfig,mapCatalog} from '../src/catalog.ts';
import {registerSubagentRouting} from '../src/subagent-routing.ts';
import {recordCatalogAcceptance} from '../src/catalog-acceptance.ts';
import {RequestHistory} from '../src/history.ts';
import type {ExtensionAPI} from '@oh-my-pi/pi-coding-agent';

function fixture(policy:string,role='task'){
  const config=readConfig({OMNIROUTE_BASE_URL:'https://fixture.invalid',OMNIROUTE_ROUTING_POLICY:policy,
    OMNIROUTE_ROUTING_MODELS:JSON.stringify({[role]:['a','b','c','unknown']}),OMNIROUTE_SUBSCRIPTION_MODELS:'c'});
  const catalog=mapCatalog({data:['a','b','c','unknown','other'].map((id,index)=>({id,context_length:1000*(index+1),max_output_tokens:100,
    capabilities:{tool_calling:true},pricing:index===3?undefined:{input:[3,1,2,0,0][index],output:1}}))},config);
  const inspection=new RequestHistory().bind('session-a','main'),state={config,catalog,lastSuccess:Date.now(),lastGood:false};
  let key='fixture-routing-key';const blockedModels=new Set<string>();
  let handler:Function;
  const ctx={sessionManager:{getSessionId:()=>'session-a'},getContextUsage:()=>({tokens:2200}),
    models:{resolve:(selector:string)=>ctx.modelRegistry.getAvailable().find(row=>row.id===selector.slice('omniroute/'.length).split(':')[0])},
    modelRegistry:{isSelectorSuppressed:()=>false,
      getAvailable:()=>catalog.models.map(row=>({...row,provider:'omniroute',baseUrl:config.baseUrl})),
      getApiKeyForProvider:async()=>key,authStorage:{credentials:{generation:1}}}};
  const provider={state,inspection,ownsSource:()=>true,ownsCatalog:(value:string)=>value==='fixture-routing-key',wireSessionId:()=>'fixture-wire'};
  recordCatalogAcceptance(state as never,catalog,ctx.modelRegistry as never);
  registerSubagentRouting({on(name:string,callback:Function){if(name==='before_subagent_spawn')handler=callback;}} as ExtensionAPI,
    provider as any,{signals:()=>({at:Date.now(),blockedModels})} as any,
    {scope:()=>key,models:()=>new Map([['a',{samples:4,latencyMs:950,failureRate:0}],['c',{samples:6,latencyMs:120,failureRate:0}]])} as any);
  return {state,ctx,blockedModels,rotate(){key='other-key';},run:(extra:object={})=>handler({agent:'task',modelRole:role,patterns:['omniroute/a:high','omniroute/b'],...extra},ctx)};
}

test('strict Vision routing does not treat advertised images on a legacy or unverified wire as eligible',async()=>{
  const h=fixture('strict','vision'),models=h.ctx.modelRegistry.getAvailable();
  Object.assign(models[0],{api:'omniroute-chat',input:['text','image']});
  assert.equal(h.state.config.routingPolicy,'strict');
  h.ctx.modelRegistry.getAvailable=()=>models;
  const patterns=['omniroute/a'];
  assert.equal((await h.run({patterns}))?.block,true);
  assert.equal(await h.run({patterns,modelRole:undefined}),undefined);
});

test('non-manual policies rank only authorized available gateway selectors with scoped evidence',async()=>{
  for(const [policy,id] of [['balanced','a:high'],['economy','b'],['performance','c'],['subscription-first','c'],['context-aware','c'],['quota-aware','b']]){
    const h=fixture(policy);if(policy==='quota-aware')h.blockedModels.add('a');
    const result=await h.run();assert.equal(result?.model[0],`omniroute/${id}`,policy);
    assert.ok(!result.model.includes('omniroute/other'));assert.ok(result.note);assert.equal(result.modelRole,undefined);
    assert.equal(await h.run({modelRole:undefined}),undefined);assert.equal(await h.run({modelRole:'designer'}),undefined);
    assert.equal(await h.run({patterns:['another/a']}),undefined);
    h.rotate();assert.equal(await h.run(),undefined);
  }
  assert.equal(await fixture('manual').run(),undefined);
});

test('quota-aware routing cannot fall through to OMP’s original exhausted pool when every approved model is blocked',async()=>{
  const h=fixture('quota-aware');
  for(const model of ['a','b','c','unknown'])h.blockedModels.add(model);
  assert.equal((await h.run()).block,true);
  assert.equal(await h.run({patterns:['another/a']}),undefined);
});

test('automatic policies never grant a different wire route under the same displayed ID',async()=>{
  for(const changes of [
    {requestModelId:'other-route'},
    {thinking:{effortRouting:{off:'other-route'}}},
    {compat:{extraBody:{model:'other-route'}}},
    {compat:{wireModelIdMode:'fireworks'}},
  ]){
    for(const policy of ['balanced','strict']){
      const h=fixture(policy),models=h.ctx.modelRegistry.getAvailable();
      Object.assign(models[0],changes);
      h.ctx.modelRegistry.getAvailable=()=>models;
      const result=await h.run({patterns:['omniroute/a']});
      if(policy==='strict')assert.equal(result?.block,true);
      else{
        assert.equal(result?.model[0],'omniroute/b');
        assert.ok(!result.model.includes('omniroute/a'));
      }
      assert.doesNotMatch(JSON.stringify(result),/other-route/);
      assert.equal(await h.run({modelRole:undefined,patterns:['omniroute/a']}),undefined);
    }
  }
});

test('a literal suffix or unrecognized pattern is neither an effort grant nor a quota-block target',async()=>{
  for(const policy of ['strict','balanced','quota-aware']){
    for(const pattern of ['omniroute/a:high','omniroute/a:high:fast','omniroute/a:low:medium','omniroute/a:bad']){
      const h=fixture(policy);
      for(const id of h.state.config.routingModels.task)h.blockedModels.add(id);
      h.state.catalog.metadata.set('a:high',h.state.catalog.metadata.get('a')!);
      const result=await h.run({patterns:[pattern]});
      if(policy==='strict')assert.equal(result?.block,true);else assert.equal(result,undefined);
    }
  }
  const h=fixture('balanced');
  Object.assign(h.ctx,{models:{resolve:()=>({provider:'omniroute',id:'a:high',baseUrl:h.state.config.baseUrl})}});
  assert.equal(await h.run(),undefined);
});

test('an absent or remapped effort target leaves authorized fallback candidates intact, except in strict mode',async()=>{
  for(const policy of ['strict','balanced','economy','subscription-first','context-aware','quota-aware','performance']){
    for(const scenario of ['absent','aliased','unresolved']){
      const h=fixture(policy),rows=h.ctx.modelRegistry.getAvailable();
      if(scenario==='absent')rows.shift();
      if(scenario==='aliased')Object.assign(rows[0],{requestModelId:'another-route'});
      h.ctx.modelRegistry.getAvailable=()=>rows;
      Object.assign(h.ctx,{models:{resolve:()=>scenario==='unresolved'?undefined:rows[0]}});
      const result=await h.run();
      if(policy==='strict')assert.equal(result?.block,true,scenario);
      else{
        assert.ok(result?.model.includes('omniroute/c'),`${policy} ${scenario}`);
        assert.ok(!result.model.some((selector:string)=>selector.startsWith('omniroute/a')));
        if(policy==='balanced')assert.deepEqual(result.model,['omniroute/b','omniroute/c','omniroute/unknown']);
      }
    }
  }
});

test('automatic routes retain exact ordered effort and speed suffixes for native spawn resolution',async()=>{
  const h=fixture('balanced');
  const patterns=['omniroute/a:fast:high','omniroute/a:low:slow','omniroute/b'];
  const result=await h.run({patterns});
  assert.deepEqual(result?.model,['omniroute/a:fast:high','omniroute/a:low:slow','omniroute/b','omniroute/c','omniroute/unknown']);
  assert.deepEqual(patterns,['omniroute/a:fast:high','omniroute/a:low:slow','omniroute/b']);
  assert.equal(await h.run({modelRole:undefined,patterns:['omniroute/a:high']}),undefined);
});

test('changing branch, session or auth source during key resolution invalidates automatic selection',async()=>{
  for(const policy of ['strict','balanced'])for(const change of ['branch','session','authority','source']){
    const h=fixture(policy),registry=h.ctx.modelRegistry,gate=Promise.withResolvers<string>();
    let source='env',session='session-a';
    Object.assign(h.ctx.sessionManager,{branchNavigationRevision:0,getSessionId:()=>session});
    Object.assign(registry.authStorage,{keys:{source:()=>({kind:source})}});
    registry.getApiKeyForProvider=()=>gate.promise;
    const pending=h.run();
    if(change==='branch')Object.assign(h.ctx.sessionManager,{branchNavigationRevision:1});
    if(change==='session')session='session-b';
    if(change==='authority')registry.authStorage={credentials:{generation:1}};
    if(change==='source')source='runtime';
    gate.resolve('fixture-routing-key');
    const result=await pending;
    if(policy==='strict')assert.equal(result?.block,true);else assert.equal(result,undefined);
  }
});

test('strict routing refuses stale, ambiguous and unapproved role patterns but never replaces explicit user selectors',async()=>{
  const h=fixture('strict');
  assert.equal(await h.run({modelRole:undefined,patterns:['another/a']}),undefined);
  for(const pattern of ['omniroute/other','omniroute/*','another/a','omniroute/b:invalid']){
    assert.equal((await h.run({patterns:[pattern]})).block,true);
  }
  assert.equal((await h.run({patterns:['omniroute/a']})).model[0],'omniroute/a');
  h.state.lastGood=true;assert.equal((await h.run()).block,true);
  h.state.lastGood=false;h.rotate();assert.equal((await h.run()).block,true);
});
