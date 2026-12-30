import assert from 'node:assert/strict';
import test from 'node:test';
import {activeRates,measureContext,cacheLifetime,calibration} from '../src/context-metrics.ts';
import type {ModelMetadata} from '../src/catalog.ts';
import {createRequestObserver,type RequestRecord} from '../src/telemetry.ts';

const prices:ModelMetadata={kind:'chat',pricingStatus:'estimated',raw:{},tools:true,defaultsUsed:[],
  cost:{input:4,output:10,cacheRead:1,cacheWrite:5},missingPriceFields:[]};
const at=Date.parse('2026-12-15T13:00:00Z');
function sample(attrs:Partial<RequestRecord>={}):RequestRecord{
  return {requestedModel:'cc/direct',upstreamProvider:'claude',outcome:'stop',elapsedMs:500,observedResponses:1,
    cost:{source:'unknown'},startedAt:new Date(at-500).toISOString(),finishedAt:new Date(at).toISOString(),
    tokens:{input:500,cacheRead:600,cacheWrite:100,output:30,total:1230},
    tokenSources:{input:'reported',cacheRead:'reported',cacheWrite:'reported'},...attrs};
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
    {promptCompacted:true},{promptCompacted:true,compression:{mode:'off',source:'off'}},
    {tokens:{output:50}},{tokens:{input:0,cacheWrite:0,cacheRead:0}},{compression:{mode:'default',source:'client',beforeTokens:1000,afterTokens:600}}]){
    assert.equal(measureContext(sample(skip as Partial<RequestRecord>),1000,prices,{short:300},'short'),undefined);
  }
});

test('one-hour writes are part of the total: distinguish tiered and flat estimates without inferring a gateway charge',()=>{
  const observer=createRequestObserver('cc/direct','estimated',at-500);
  observer.response({status:200,headers:{}});
  observer.sse(JSON.stringify({usage:{input_tokens:500,cache_read_input_tokens:600,cache_creation_input_tokens:100,
    usage_evidence:{input:{source:'reported'},cacheRead:{source:'reported'},cacheCreation:{source:'reported'}},cost:0}}));
  const record=(cttl:object)=>observer.finish({stopReason:'stop',usage:{...sample().tokens,cttl}},at,.004);
  const mixed=record({ephemeral5m:40,ephemeral1h:60});
  assert.equal(mixed.cacheWrite1hTokens,60);
  assert.deepEqual(mixed.cost,{source:'reported',usd:0});
  assert.equal(mixed.estimatedUsd,.004);
  const measured=measureContext(mixed,1000,prices,{short:300,long:3600},'long')!;
  assert.equal(measured.reported,1200);
  assert.equal(measured.writeUsd,.00068); // 40 × $5/M and 60 × $8/M
  assert.equal(measured.flatWriteUsd,.0005);
  assert.ok(Math.abs(measured.netSavedUsd!-.00152)<1e-12);
  assert.equal(measured.expiresAt,undefined,'mixed lifetimes have no single expiry');
  for(const [cttl,expected] of [[{ephemeral5m:40},.0005],[{ephemeral1h:60},.00068]] as const){
    for(const requested of ['short','long'] as const){
      const partial=measureContext(record(cttl),1000,prices,{short:300,long:3600},requested)!;
      assert.equal(partial.expiresAt,undefined,'a partial tier cannot confirm the requested lifetime');
      assert.equal(partial.writeUsd,expected);
    }
  }
  const fiveMinutes=record({ephemeral5m:100});
  assert.equal(measureContext(fiveMinutes,1000,prices,{short:300,long:3600},'long')?.expiresAt,at+300000);
  const hourly=record({ephemeral1h:100});
  assert.equal(measureContext(hourly,1000,prices,{long:3600},'short')?.expiresAt,at+3600000);
  const tiered={...prices,cost:{...prices.cost,longContext:{inputThreshold:1200,inputThresholdInclusive:true,input:8,output:20,cacheRead:2,cacheWrite:10}}};
  assert.equal(measureContext(hourly,1000,tiered,{},'short')?.writeUsd,.0016);
  assert.equal(measureContext(mixed,1000,{...prices,pricingStatus:'variable'},{},'short')?.flatWriteUsd,undefined);
  assert.equal(measureContext(mixed,1000,{...prices,missingPriceFields:['cacheWrite']},{},'short')?.netSavedUsd,undefined);
  for(const cttl of [{ephemeral1h:0},{ephemeral1h:101},{ephemeral1h:90,ephemeral5m:20},{ephemeral1h:60,ephemeral5m:-1},
    {ephemeral1h:1.5},{ephemeral1h:'100'}]){
    const unknown=record(cttl);
    assert.equal(unknown.cacheWrite1hTokens,undefined);
    assert.equal(measureContext(unknown,1000,prices,{},'short')?.writeUsd,.0005);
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

test('explicitly uncertain prompt buckets cannot calibrate, but an output estimate does not disqualify a verified prompt',()=>{
  const reported={input:'reported',cacheRead:'reported',cacheWrite:'reported'} as const;
  const measure=(tokenSources:RequestRecord['tokenSources'])=>measureContext(sample({tokenSources}),1000,prices,{},'short');
  assert.equal(measure({...reported,output:'estimated'})?.estimate,1000);
  for(const field of ['input','cacheRead','cacheWrite']){
    for(const source of ['estimated','unknown'])assert.equal(measure({...reported,[field]:source}),undefined,`${field}/${source}`);
  }
  for(const unmarked of [undefined,{input:'reported',cacheRead:'reported'}] as const){
    const result=measure(unmarked);
    assert.equal(result?.estimate,undefined);
    assert.equal(result?.reported,undefined);
  }
  assert.equal(measureContext(sample({idempotentReplay:true}),1000,prices,{},'short'),undefined);
});

test('prompt comparison requires reported cache fields even when OMP supplies zero defaults',()=>{
  const observer=createRequestObserver('cc/direct','unknown',at-500);
  observer.response({status:200,headers:{}});
  const usage_evidence={input:{source:'reported'},output:{source:'estimated'},cacheRead:{source:'reported'},cacheCreation:{source:'reported'}};
  const native={stopReason:'stop',usage:{input:1200,output:30,cacheRead:0,cacheWrite:0,totalTokens:1230}};
  const measure=(usage:object)=>{
    observer.sse(JSON.stringify({usage}));
    return measureContext(observer.finish(native,at),1000,prices,{},'short');
  };
  assert.equal(measure({input_tokens:1200,output_tokens:30,usage_evidence})?.reported,undefined);
  assert.deepEqual(measure({cache_read_input_tokens:0,cache_creation_input_tokens:0,usage_evidence}),{estimate:1000,reported:1200});
});

test('activeRates respects inclusive and exclusive thresholds and excludes unpriced or credit-metered rows',()=>{
  const base={input:1,output:2,cacheRead:0.1,cacheWrite:1.25};
  const tier={inputThreshold:80000,inputThresholdInclusive:false,input:4,output:8,cacheRead:0.4,cacheWrite:5};
  const exclusive={pricingStatus:'estimated' as const,cost:{...base,longContext:tier}};
  const inclusive={pricingStatus:'estimated' as const,cost:{...base,longContext:{...tier,inputThresholdInclusive:true}}};
  assert.equal(activeRates(exclusive,80000),exclusive.cost);
  assert.equal(activeRates(exclusive,80001),exclusive.cost.longContext);
  assert.equal(activeRates(inclusive,80000),inclusive.cost.longContext);
  assert.equal(activeRates({...exclusive,creditMetered:true},90000),undefined);
  assert.equal(activeRates({...exclusive,pricingStatus:'unknown'},90000),undefined);
});

test('non-measurements are neutral but a measurement without comparable route or estimate breaks calibration',()=>{
  const point={id:'cc/direct',scope:'active',route:'named-provider/exact-model',measurement:{reported:1200,estimate:1000}};
  const history=[point,point,point];
  for(const breaker of [{...point,route:undefined},{...point,measurement:{reported:1200}}]){
    const result=calibration([...history,breaker,point],'cc/direct','active');
    assert.equal(result?.factor,undefined);
    assert.equal(result?.affinityChanged,false);
  }
  assert.equal(calibration([...history,{...point,route:'different',measurement:undefined}],'cc/direct','active')?.factor,1.2);
  assert.equal(calibration(history.map(row=>({...row,route:undefined})),'cc/direct','active')?.factor,undefined);
});
