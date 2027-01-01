import test from 'node:test';
import assert from 'node:assert/strict';
import { readReportedCost, applyReportedCost } from '../src/cost.ts';
test('accepts only finite nonnegative numeric usage.cost in a parsed object payload',()=>{
  assert.equal(readReportedCost({usage:{cost:0}}),0);
  assert.equal(readReportedCost({usage:{cost:0.0123}}),0.0123);
  for(const payload of [undefined,null,[],0,true,'[DONE]',{}, {usage:null},{usage:[]},{usage:'cost'},
    {usage:{cost:-1}},{usage:{cost:'0.1'}},{usage:{cost:NaN}},{usage:{cost:Infinity}}]) {
    assert.equal(readReportedCost(payload),undefined);
  }
});
test('exact USD ticks win over usage.cost, including zero and one tick',()=>{
  assert.equal(readReportedCost({usage:{cost_in_usd_ticks:123456789,cost:9}}),0.0123456789);
  assert.equal(readReportedCost({usage:{cost_in_usd_ticks:0,cost:9}}),0);
  assert.equal(readReportedCost({usage:{cost_in_usd_ticks:1}}),1e-10);
  assert.equal(readReportedCost({usage:{cost_in_usd_ticks:0.5}}),5e-11);
  for(const invalid of [null,false,'','0',-1,NaN,Infinity,[],{}]) {
    assert.equal(readReportedCost({usage:{cost_in_usd_ticks:invalid,cost:0.125}}),0.125);
    assert.equal(readReportedCost({usage:{cost_in_usd_ticks:invalid,provider_credits:7}}),undefined);
  }
});
test('one tick stays additive across input, output and cache buckets',()=>{
  const cost={input:1,output:1,cacheRead:1,cacheWrite:1,total:4};
  applyReportedCost(cost,1e-10);
  assert.deepEqual(cost,{input:2.5e-11,output:2.5e-11,cacheRead:2.5e-11,cacheWrite:2.5e-11,total:1e-10});
});
test('uses the reported total, scaling estimated buckets without inventing a detailed bill',()=>{
  const cost={input:1,output:3,cacheRead:0,cacheWrite:0,total:4};
  applyReportedCost(cost,0.4);
  assert.deepEqual(cost,{input:0.1,output:0.30000000000000004,cacheRead:0,cacheWrite:0,total:0.4});
  applyReportedCost(cost,0);assert.equal(cost.total,0);assert.equal(cost.output,0);
});
test('keeps tiny positive estimates finite and additive when applying a reported total',()=>{
  const cost={input:1e-308,output:0,cacheRead:0,cacheWrite:0,total:1e-308};
  applyReportedCost(cost,10);
  assert.deepEqual(cost,{input:10,output:0,cacheRead:0,cacheWrite:0,total:10});
  assert.ok(Object.values(cost).every(Number.isFinite));
  assert.equal(cost.input+cost.output+cost.cacheRead+cost.cacheWrite,cost.total);
});
test('allocation uses actual priced buckets when a native total conflicts with its breakdown',()=>{
  const cost={input:1,output:3,cacheRead:0,cacheWrite:0,total:8};
  applyReportedCost(cost,1e-10);
  assert.deepEqual(cost,{input:2.5e-11,output:7.5e-11,cacheRead:0,cacheWrite:0,total:1e-10});
});

test('keeps component-only aggregators additive when price was unknown',()=>{
  const cost={input:0,output:0,cacheRead:0,cacheWrite:0,total:0};
  applyReportedCost(cost,0.25);assert.deepEqual(cost,{input:0.25,output:0,cacheRead:0,cacheWrite:0,total:0.25});
});

test('reads usage_metadata.amount fallback only for USD and never overrides usage.cost or ticks',()=>{
  assert.equal(readReportedCost({usage:{currency:'USD'},usage_metadata:{amount:'0.0012'}}),0.0012);
  assert.equal(readReportedCost({usage_metadata:{amount:'0'}}),0);
  assert.equal(readReportedCost({usage:{cost:0.05},usage_metadata:{amount:'0.99'}}),0.05);
  assert.equal(readReportedCost({usage:{cost_in_usd_ticks:2e8},usage_metadata:{amount:'0.99'}}),0.02);
  assert.equal(readReportedCost({usage:{currency:'EUR',cost:0.5},usage_metadata:{amount:'0.5'}}),undefined);
  assert.equal(readReportedCost({usage:{cost_currency:'CNY',cost:0.5}}),undefined);
  assert.equal(readReportedCost({usage_metadata:{amount:2.5,currency:'EUR'}}),undefined);
  assert.equal(readReportedCost({usage_metadata:{amount:'2.5',cost_currency:'credits'}}),undefined);
  assert.equal(readReportedCost({usage_metadata:{amount:'0.015',currency:'USD'}}),0.015);
  for(const bad of ['', '-0.1', '1e-3', 'NaN', 'abc', null, false, {}]){
    assert.equal(readReportedCost({usage_metadata:{amount:bad}}),undefined);
  }
});
