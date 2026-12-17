import assert from 'node:assert/strict';
import test from 'node:test';
import {measureContext,cacheLifetime,calibration} from '../src/context-metrics.ts';
import type {ModelMetadata} from '../src/catalog.ts';
import type {RequestRecord} from '../src/telemetry.ts';

const prices:ModelMetadata={kind:'chat',pricingStatus:'estimated',raw:{},tools:true,defaultsUsed:[],
  cost:{input:4,output:10,cacheRead:1,cacheWrite:5},missingPriceFields:[]};
const at=Date.parse('2026-12-15T13:00:00Z');
function sample(attrs:Partial<RequestRecord>={}):RequestRecord{
  return {requestedModel:'cc/direct',upstreamProvider:'claude',outcome:'stop',elapsedMs:500,observedResponses:1,
    cost:{source:'unknown'},startedAt:new Date(at-500).toISOString(),finishedAt:new Date(at).toISOString(),
    tokens:{input:500,cacheRead:600,cacheWrite:100,output:30,total:1230},...attrs};
}
test('preflight compares only prompt buckets, not output, and separates provider cache reads from gateway hits',()=>{
  const observed=measureContext(sample(),1000,prices,{short:300,long:3600},'short')!;
  assert.equal(observed.reported,1200);assert.equal(observed.estimate,1000);
  assert.equal(observed.readUsd,.0006);assert.equal(observed.writeUsd,.0005);
  assert.equal(observed.expiresAt,at+300000);
  assert.match(cacheLifetime(observed,at+295000)??'',/5s/);
  assert.match(cacheLifetime(observed,at+300000)??'',/elapsed|expired/i);
  assert.equal(measureContext(sample(),1000,prices,{short:300},'none')?.expiresAt,undefined);
  assert.equal(measureContext(sample(),1000,{...prices,pricingStatus:'variable'},{},'short')?.readUsd,undefined);
  for(const skip of [{cacheHit:true},{cacheStatus:'hit' as const},{outcome:'error'},{outcome:'aborted'},{cacheSyntheticLatency:true as const},
    {tokens:{output:50}},{tokens:{input:0,cacheWrite:0,cacheRead:0}},{compression:{mode:'default',source:'client',beforeTokens:1000,afterTokens:600}}]){
    assert.equal(measureContext(sample(skip as Partial<RequestRecord>),1000,prices,{short:300},'short'),undefined);
  }
});

test('only persistent underestimation triggers headroom advice; a changed serving route invalidates previous calibration',()=>{
  const point=measureContext(sample(),1000,prices,{},'short')!;
  const row={measurement:point,id:'cc/direct',scope:'active',route:'first'};
  const evidence=[row,row,{...row,scope:'unrelated'},{...row,id:'other'}];
  assert.equal(calibration(evidence,'cc/direct','active')?.factor,undefined);
  evidence.push(row);
  assert.equal(calibration(evidence,'cc/direct','active')?.factor,1.2);
  evidence.push({...row,route:'changed'});
  const next=calibration(evidence,'cc/direct','active');
  assert.equal(next?.factor,undefined);assert.equal(next?.affinityChanged,true);
  assert.equal(calibration(evidence,'cc/direct','missing'),undefined);
});
