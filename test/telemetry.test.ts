import test from 'node:test';
import assert from 'node:assert/strict';
import {buildRequestHeaders, createRequestObserver, redactText} from '../src/telemetry.ts';
const off={stickySessions:false,bypassCache:false,bypassMemory:false,noLog:false};
test('request controls preserve other headers and use stable opaque session attribution',()=>{
  const a=buildRequestHeaders({...off,stickySessions:true,bypassCache:true,bypassMemory:true},'private/path/session',{Authorization:'Bearer secret','X-Test':'ok'});
  const b=buildRequestHeaders({...off,stickySessions:true},'private/path/session');
  const c=buildRequestHeaders({...off,stickySessions:true},'another-session');
  assert.equal(a.Authorization,'Bearer secret');assert.equal(a['X-Test'],'ok');
  assert.equal(a['X-OmniRoute-Session-Id'],b['X-OmniRoute-Session-Id']);assert.notEqual(a['X-OmniRoute-Session-Id'],c['X-OmniRoute-Session-Id']);
  assert.ok(!a['X-OmniRoute-Session-Id'].includes('private/path'));
  assert.equal(a['X-Session-Id'],a['X-OmniRoute-Session-Id']);assert.equal(a['X-OmniRoute-No-Cache'],'true');assert.equal(a['x-omniroute-no-memory'],'true');
  // Attribution is sent even without sticky sessions; sticky routing only pins X-Session-Id.
  const plain=buildRequestHeaders(off,'private/path/session');
  assert.equal(plain['X-OmniRoute-Session-Id'],b['X-OmniRoute-Session-Id']);assert.equal(plain['X-Session-Id'],undefined);
  assert.deepEqual(buildRequestHeaders(off,'session'),{'X-OmniRoute-Session-Id':buildRequestHeaders(off,'session')['X-OmniRoute-Session-Id']});
  assert.deepEqual(buildRequestHeaders(off),{});
  assert.equal(buildRequestHeaders({...off,noLog:true})['x-omniroute-no-log'],'true');assert.equal(a['x-omniroute-no-log'],undefined);
});
test('observer records whitelisted metadata, separates reported from estimated and excludes prompts/headers',()=>{
  const o=createRequestObserver('auto/fast','variable',100);
  o.response({status:200,headers:{'x-omniroute-request-id':'r1','x-omniroute-decision':'strategy=auto; provider=example; latency_ms=12','x-omniroute-provider':'example','x-omniroute-version':'3.8.54','authorization':'Bearer SECRET','set-cookie':'SECRET'}});
  o.sse(JSON.stringify({model:'served-model',provider:'example',choices:[{delta:{content:'PRIVATE PROMPT'}}],usage:{cost:0}}));
  const r=o.finish({usage:{input:100,output:10,cacheRead:0,cacheWrite:0,totalTokens:110,cost:{input:1,output:1,cacheRead:0,cacheWrite:0,total:2}},stopReason:'stop'},150);
  assert.equal(r.cost.source,'reported');assert.equal(r.cost.usd,0);assert.equal(r.elapsedMs,50);
  assert.equal(r.responseModel,'served-model');assert.equal(r.requestId,'r1');
  assert.ok(!JSON.stringify(r).includes('PRIVATE'));assert.ok(!JSON.stringify(r).includes('SECRET'));
});
test('observer preserves zero cost and routing identifiers after invalid or terminal events',()=>{
  const o=createRequestObserver('requested','estimated',0);
  o.sse('{"model":"served","provider":"upstream","id":"request","usage":{"cost":0.5}}');
  o.sse('{"usage":{"cost":0}}');
  assert.equal(o.reportedCost,0);
  for(const data of ['{','[DONE]','null','[]','0','true','"text"','{"usage":null}','{"usage":{"cost":-1}}']) {
    o.sse(data);
    assert.equal(o.reportedCost,0);
    const r=o.finish({},10);
    assert.deepEqual(r.cost,{source:'reported',usd:0});
    assert.equal(r.responseModel,'served');assert.equal(r.upstreamProvider,'upstream');assert.equal(r.requestId,'request');
  }
});
test('new response resets retry metadata and unknown cost is not reported as free',()=>{
  const o=createRequestObserver('auto/fast','variable',0);o.response({status:200,headers:{'x-omniroute-request-id':'attempt1'}});o.sse('{"usage":{"cost":0.5}}');
  o.response({status:200,headers:{'x-omniroute-request-id':'attempt2','x-omniroute-response-cost':'0.0000000000'}});
  const r=o.finish({usage:{cost:{total:0}}},10);
  assert.equal(r.cost.source,'unknown');assert.equal(r.cost.usd,undefined);assert.equal(r.requestId,'attempt2');
  assert.equal(r.gatewayCostHeaderUsd,0);assert.equal(r.observedResponses,2);
});
test('forwarded anthropic rate-limit headers are captured redacted and others ignored',()=>{
  const o=createRequestObserver('model','unknown',0,['sk-secretkey']);
  o.response({status:200,headers:{'anthropic-ratelimit-requests-remaining':'9','anthropic-ratelimit-tokens-remaining':'5000, sk-secretkey','anthropic-organization-id':'org','x-ratelimit-other':'1'}});
  const r=o.finish({},10);
  assert.deepEqual(r.rateLimits,{'anthropic-ratelimit-requests-remaining':'9','anthropic-ratelimit-tokens-remaining':'5000, [redacted]'});
  assert.ok(!('anthropic-organization-id' in (r.rateLimits??{})));
  const r2=createRequestObserver('model','unknown',0).finish({},10);
  assert.equal(r2.rateLimits,undefined);
});
test('estimated cost is labeled and inspection strings remove controls and secrets',()=>{
  const o=createRequestObserver('fixed','estimated',0);const r=o.finish({usage:{cost:{total:0.2}}},10);
  assert.equal(r.cost.source,'estimated');assert.equal(r.cost.usd,0.2);
  assert.equal(redactText('hi\u001b[31m secret\nline',['secret']).includes('secret'),false);
  assert.ok(!redactText('hi\u001b[31m secret\nline',['secret']).includes('\u001b'));
});
test('discarded attempts accumulate across response resets and bucket unknown reasons',()=>{
  const o=createRequestObserver('m','unknown',0);
  o.response({status:200,headers:{}});o.sse('{"usage":{"cost":0.001}}');
  o.discarded({usage:{totalTokens:5}},'empty-completion');
  o.response({status:200,headers:{}});
  o.discarded({usage:{totalTokens:7}},'provider-error');
  o.response({status:200,headers:{}});
  assert.deepEqual(o.finish({stopReason:'stop'},10).discardedAttempts,{count:2,reasons:{'empty-completion':1,'provider-error':1},tokens:12,reportedUsd:0.001});
  const p=createRequestObserver('m','unknown',0);p.discarded({},'something-new');
  assert.deepEqual(p.finish({},10).discardedAttempts,{count:1,reasons:{other:1},tokens:0});
  assert.equal(createRequestObserver('m','unknown',0).finish({},10).discardedAttempts,undefined);
});
test('a discarded attempt keeps its own reported cost',()=>{
  const o=createRequestObserver('m','unknown',0);
  o.response({status:200,headers:{}});o.sse('{"usage":{"cost":0.001}}');
  o.discarded({usage:{totalTokens:5}},'empty-completion');
  assert.equal(o.reportedCost,undefined);
  o.discarded({},'provider-error');
  const r=o.finish({stopReason:'error'},10);
  assert.equal(r.discardedAttempts?.reportedUsd,0.001);assert.deepEqual(r.cost,{source:'unknown'});
});
test('the gateway keepalive chunk never names the response model or request',()=>{
  const o=createRequestObserver('vendor/chat','estimated',0,[]);
  o.response({status:200,headers:{}});
  o.sse('{"id":"chatcmpl-keepalive","object":"chat.completion.chunk","created":0,"model":"keepalive","choices":[]}');
  o.sse('{"id":"real-1","model":"served-model","choices":[]}');
  const r=o.finish({stopReason:'stop',usage:{}},1);
  assert.deepEqual([r.responseModel,r.requestId],['served-model','real-1']);
});
