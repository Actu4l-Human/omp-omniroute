import test from 'node:test';
import assert from 'node:assert/strict';
import {readConfig,mapCatalog} from '../src/catalog.ts';
import {registerSubagentRouting} from '../src/subagent-routing.ts';
import {RequestHistory} from '../src/history.ts';
import type {ExtensionAPI} from '@oh-my-pi/pi-coding-agent';

function fixture(policy:string){
  const config=readConfig({OMNIROUTE_BASE_URL:'https://fixture.invalid',OMNIROUTE_ROUTING_POLICY:policy,
    OMNIROUTE_ROUTING_MODELS:'{"task":["a","b","c","unknown"]}',OMNIROUTE_SUBSCRIPTION_MODELS:'c'});
  const catalog=mapCatalog({data:['a','b','c','unknown','other'].map((id,index)=>({id,context_length:1000*(index+1),max_output_tokens:100,
    capabilities:{tool_calling:true},pricing:index===3?undefined:{input:[3,1,2,0,0][index],output:1}}))},config);
  const inspection=new RequestHistory().bind('session-a','main'),state={config,catalog,lastSuccess:Date.now(),lastGood:false};
  let key='fixture-routing-key';const blockedModels=new Set<string>();
  let handler:Function;
  const ctx={sessionManager:{getSessionId:()=>'session-a'},getContextUsage:()=>({tokens:2200}),
    modelRegistry:{getAvailable:()=>catalog.models.map(row=>({...row,provider:'omniroute',baseUrl:config.baseUrl})),
      getApiKeyForProvider:async()=>key,authStorage:{credentials:{generation:1}}}};
  const provider={state,inspection,ownsSource:()=>true,ownsCatalog:(value:string)=>value==='fixture-routing-key',wireSessionId:()=>'fixture-wire'};
  registerSubagentRouting({on(name:string,callback:Function){if(name==='before_subagent_spawn')handler=callback;}} as ExtensionAPI,
    provider as any,{signals:()=>({at:Date.now(),blockedModels})} as any,
    {scope:()=>key,models:()=>new Map([['a',{samples:4,latencyMs:950,failureRate:0}],['c',{samples:6,latencyMs:120,failureRate:0}]])} as any);
  return {state,blockedModels,rotate(){key='other-key';},run:(extra:object={})=>handler({agent:'task',modelRole:'task',patterns:['omniroute/a:high','omniroute/b'],...extra},ctx)};
}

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
