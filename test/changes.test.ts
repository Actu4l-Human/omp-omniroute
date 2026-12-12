import test from 'node:test';
import assert from 'node:assert/strict';
import { diffCatalog } from '../src/changes.ts';
import { mapCatalog, readConfig } from '../src/catalog.ts';
const config=readConfig({OMNIROUTE_BASE_URL:'https://router.example'});
const row=(id:string, extra={})=>({id,name:id,pricing:{input:1,output:2},...extra});
const catalog=(rows:unknown[])=>mapCatalog({data:rows},config);
test('suppresses initial and unchanged catalogs including arbitrary raw changes',()=>{
  const a=catalog([row('a')]);
  assert.equal(diffCatalog(undefined,a),undefined);
  assert.equal(diffCatalog(a,catalog([row('a',{irrelevant:123})])),undefined);
});
test('reports added removed and categorized changes by stable model ID',()=>{
  const before=catalog([row('a'),row('removed')]);
  const after=catalog([row('a',{type:'embedding',context_length:99,capabilities:{vision:true},pricing:{input:4,output:8}}),row('added')]);
  assert.deepEqual(diffCatalog(before,after),{added:[{id:'added',name:'added'}],removed:[{id:'removed',name:'removed'}],changed:[{id:'a',name:'a',categories:['rates','capabilities','limits','transport']}]});
});
test('distinguishes unknown zero placeholders from explicitly zero prices',()=>{
  const a=catalog([row('a',{pricing:{}})]);
  const b=catalog([row('a',{pricing:{input:0,output:0,cached:0,cache_creation:0}})]);
  assert.deepEqual(diffCatalog(a,b)?.changed[0]?.categories,['rates']);
});
test('tier rates, threshold, boundary and tier removal are rate changes',()=>{
  const priced=(long_context?:object)=>catalog([row('a',{pricing:{input:1,output:2,long_context}})]);
  const tier={threshold:1000,input:3};
  const before=priced(tier);
  for(const change of [{input:4},{output:5},{cached:1},{cache_creation:6},{threshold:999},{inclusive:true}]){
    assert.deepEqual(diffCatalog(before,priced({...tier,...change}))?.changed[0]?.categories,['rates']);
  }
  assert.deepEqual(diffCatalog(before,priced())?.changed[0]?.categories,['rates']);
  assert.equal(diffCatalog(before,priced({...tier,inclusive:false,output:2})),undefined);
});
test('credit metering is distinct from unknown pricing but ignores changes to unusable token rates',()=>{
  const unknown=catalog([row('a',{pricing:{}})]);
  const credit=catalog([row('a',{owned_by:'kr',pricing:{}})]);
  assert.deepEqual(diffCatalog(unknown,credit)?.changed[0]?.categories,['rates']);
  const before=catalog([row('a',{owned_by:'kiro'})]);
  const after=catalog([row('a',{owned_by:'kiro',pricing:{input:4,output:8,long_context:{threshold:10,input:6}}})]);
  assert.equal(diffCatalog(before,after),undefined);
});
test('ignores ordering of semantic sets and reports meaningful capability changes',()=>{
  const a=catalog([row('a',{capabilities:{reasoning:true,effort_tiers:['low','high']}})]);
  const b=structuredClone(a); b.models[0].thinking!.efforts!.reverse();
  assert.equal(diffCatalog(a,b),undefined);
  b.metadata.get('a')!.tools=false;
  assert.deepEqual(diffCatalog(a,b)?.changed[0]?.categories,['capabilities']);
});
test('a none effort tier appearing or disappearing is a capability change',()=>{
  const caps=(tiers:string[])=>({capabilities:{reasoning:true,effort_tiers:tiers}});
  const diff=diffCatalog(catalog([row('a',caps(['low','high']))]),catalog([row('a',caps(['none','low','high']))]));
  assert.deepEqual(diff?.changed[0]?.categories,['capabilities']);
});
test('changes to independent token ceilings are visible even when OMP limits stay clamped',()=>{
  const limits={context_length:64000,max_input_tokens:8000,max_output_tokens:16000};
  const before=catalog([row('a',limits)]);
  for(const change of [{context_length:128000},{max_output_tokens:32000},{max_input_tokens:6000}]) {
    const after=catalog([row('a',{...limits,...change})]);
    assert.deepEqual(diffCatalog(before,after)?.changed[0]?.categories,['limits']);
  }
  const totalBound=(max_input_tokens:number)=>catalog([row('a',{context_length:4096,max_input_tokens})]);
  assert.deepEqual(diffCatalog(totalBound(8192),totalBound(16384))?.changed[0]?.categories,['limits']);
});
test('a speech-format restriction is a capability change independent of order',()=>{
  const speech=(speech_formats:string[])=>catalog([row('a',{type:'audio',subtype:'speech',speech_formats})]);
  const before=speech(['pcm','wav']);
  assert.equal(diffCatalog(before,speech(['wav','pcm'])),undefined);
  assert.deepEqual(diffCatalog(before,speech(['wav']))?.changed[0]?.categories,['capabilities']);
});
test('local transport controls do not read as catalog changes',()=>{
  const rows=[row('a')];
  assert.equal(diffCatalog(mapCatalog({data:rows},config),mapCatalog({data:rows},{...config,inspectRequests:false})),undefined);
});
test('reports a switch to Responses without reporting wrapper-only configuration changes',()=>{
  const before=mapCatalog({data:[row('a')]},config,{},true);
  const after=mapCatalog({data:[row('a',{api_format:'responses'})]},config,{},true);
  assert.deepEqual(diffCatalog(before,after)?.changed,[{id:'a',name:'a',categories:['transport']}]);
});
