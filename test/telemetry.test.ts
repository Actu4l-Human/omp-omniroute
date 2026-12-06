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
test('requested and served tiers are distinct observations from the sent payload and the stream',()=>{
  const o=createRequestObserver('cx/gpt','variable',0);
  o.payload({model:'cx/gpt',messages:[{role:'user',content:'PRIVATE PROMPT'}],service_tier:'priority'});
  o.response({status:200,headers:{}});
  o.sse(JSON.stringify({id:'r1',object:'chat.completion.chunk',choices:[{index:0,delta:{content:'PRIVATE REPLY'},finish_reason:'stop'}],service_tier:'flex'}),'chat.completion.chunk');
  const r=o.finish({stopReason:'stop',serviceTier:'priority'},10);
  assert.equal(r.requestedTier,'priority');assert.equal(r.servedTier,'flex');
  assert.ok(!JSON.stringify(r).includes('PRIVATE'));
});
test('requested tier distinguishes an omitted field from an unrecognized one and is absent until a payload is observed',()=>{
  const omitted=createRequestObserver('m','unknown',0);
  omitted.payload({model:'m',messages:[]});omitted.response({status:200,headers:{}});omitted.sse('{"id":"r","service_tier":"default"}');
  const o=omitted.finish({},10);
  assert.equal(o.requestedTier,'not-requested');assert.equal(o.servedTier,'default');
  const blind=createRequestObserver('m','unknown',0);
  blind.response({status:200,headers:{}});blind.sse('{"id":"r","service_tier":"default"}');
  const b=blind.finish({},10);
  assert.ok(!('requestedTier' in b));assert.equal(b.servedTier,'default');
  const cases:[string,unknown,string][]=[
    ['undefined is dropped by JSON',{service_tier:undefined},'not-requested'],['null is kept by JSON, so it was sent',{service_tier:null},'other'],['undefined speed',{speed:undefined},'not-requested'],
    ['claude speed stays literal',{speed:'fast'},'fast'],['the tier field wins',{service_tier:'flex',speed:'fast'},'flex'],
    ['unknown speed',{speed:'turbo'},'other'],['standard is not an openai tier',{service_tier:'standard'},'other'],
    ['claude speed in the tier field',{service_tier:'fast'},'other'],['openai tier in the speed field',{speed:'priority'},'other'],
  ];
  for(const [label,payload,expected] of cases) {
    const p=createRequestObserver('m','unknown',0);p.payload(payload);
    const r=p.finish({},10);
    assert.equal(r.requestedTier,expected,label);assert.ok(!JSON.stringify(r).includes('turbo'),label);
  }
});
test('served tier is unknown when no protocol field reports one and is never inferred from the request or host message',()=>{
  const o=createRequestObserver('m','unknown',0);
  o.payload({model:'m',service_tier:'priority'});o.response({status:200,headers:{}});
  o.sse('{"id":"r","model":"served","choices":[{"delta":{"service_tier":"priority"}}]}');
  const r=o.finish({stopReason:'stop',serviceTier:'priority'},10);
  assert.equal(r.requestedTier,'priority');assert.equal(r.servedTier,'unknown');assert.equal(r.responseModel,'served');
  const failed=createRequestObserver('m','unknown',0);
  failed.payload({model:'m',service_tier:'priority'});
  const f=failed.finish({stopReason:'error'},10);
  assert.equal(f.requestedTier,'priority');assert.equal(f.servedTier,'unknown');
  assert.equal(createRequestObserver('m','unknown',0).finish({},10).servedTier,'unknown');
});
test('retries keep the current request selection and never leak a previous attempt tier',()=>{
  const o=createRequestObserver('m','unknown',0);
  o.payload({model:'m',service_tier:'priority'});o.response({status:200,headers:{'x-omniroute-request-id':'a1'}});
  o.sse('{"id":"a1","service_tier":"priority","usage":{"cost":0.001}}');
  o.discarded({usage:{totalTokens:5}},'empty-completion');
  assert.equal(o.finish({stopReason:'error'},10).servedTier,'unknown');
  o.response({status:200,headers:{'x-omniroute-request-id':'a2'}});
  const kept=o.finish({stopReason:'stop'},10);
  assert.equal(kept.requestedTier,'priority');assert.equal(kept.servedTier,'unknown');assert.equal(kept.requestId,'a2');assert.equal(kept.observedResponses,2);
  o.payload({model:'m',service_tier:'flex'});o.response({status:200,headers:{'x-omniroute-request-id':'a3'}});o.sse('{"id":"a3","service_tier":"flex"}');
  const r=o.finish({stopReason:'stop'},10);
  assert.equal(r.requestedTier,'flex');assert.equal(r.servedTier,'flex');assert.equal(r.observedResponses,3);
  assert.deepEqual(r.discardedAttempts,{count:1,reasons:{'empty-completion':1},tokens:5,reportedUsd:0.001});
});
test('responses terminal events supply the served tier and reported cost; earlier envelopes do not',()=>{
  const o=createRequestObserver('m','unknown',0);
  o.payload({model:'m',service_tier:'priority'});o.response({status:200,headers:{}});
  o.sse(JSON.stringify({type:'response.created',response:{service_tier:'priority',usage:null}}));
  assert.equal(o.reportedCost,undefined);assert.equal(o.finish({},10).servedTier,'unknown');
  o.sse(JSON.stringify({type:'response.output_text.delta',response:{service_tier:'priority',usage:{cost:0}}}));
  assert.equal(o.reportedCost,undefined);assert.equal(o.finish({},10).servedTier,'unknown');
  o.sse(JSON.stringify({type:'response.completed',response:{service_tier:'flex',usage:{cost:0}}}));
  const r=o.finish({stopReason:'stop'},10);
  assert.equal(r.servedTier,'flex');assert.deepEqual(r.cost,{source:'reported',usd:0});
  const named=createRequestObserver('m','unknown',0);
  named.response({status:200,headers:{}});
  named.sse(JSON.stringify({response:{service_tier:'scale',usage:{cost:0.02}}}),'response.incomplete');
  assert.equal(named.reportedCost,0.02);assert.equal(named.finish({},10).servedTier,'scale');
  const failedEvent=createRequestObserver('m','unknown',0);
  failedEvent.response({status:200,headers:{}});
  failedEvent.sse(JSON.stringify({type:'response.failed',response:{service_tier:'default',usage:{cost:0.3}}}));
  assert.equal(failedEvent.reportedCost,0.3);assert.equal(failedEvent.finish({stopReason:'error'},10).servedTier,'default');
});
test('claude speed keeps its own literals from the sent field and from message_start and message_delta usage',()=>{
  const o=createRequestObserver('m','unknown',0);
  o.payload({model:'m',speed:'fast'});o.response({status:200,headers:{}});
  o.sse(JSON.stringify({type:'message_start',message:{id:'msg_1',type:'message',usage:{input_tokens:3,output_tokens:1,speed:'fast',cost:0}}}),'message_start');
  assert.equal(o.reportedCost,0);
  o.sse(JSON.stringify({type:'message_delta',delta:{stop_reason:'end_turn'},usage:{output_tokens:4,speed:'standard',cost:0.25}}),'message_delta');
  const r=o.finish({stopReason:'stop'},10);
  assert.equal(r.requestedTier,'fast');assert.equal(r.servedTier,'standard');assert.equal(r.cost.usd,0.25);
  const unrequested=createRequestObserver('m','unknown',0);
  unrequested.payload({model:'m',messages:[]});unrequested.response({status:200,headers:{}});
  unrequested.sse(JSON.stringify({type:'message_delta',delta:{stop_reason:'end_turn'},usage:{output_tokens:4,speed:'fast'}}),'message_delta');
  const u=unrequested.finish({stopReason:'stop'},10);
  assert.equal(u.requestedTier,'not-requested');assert.equal(u.servedTier,'fast');
});
test('the answering model is read from the Responses and Messages envelopes, and a top-level model still wins',()=>{
  const responses=createRequestObserver('cx/gpt-6.1-sol','unknown',0);
  responses.response({status:200,headers:{}});
  responses.sse(JSON.stringify({type:'response.created',response:{id:'resp_1',model:'gpt-6.1-sol',service_tier:'auto'}}),'response.created');
  responses.sse(JSON.stringify({type:'response.completed',response:{id:'resp_1',model:'gpt-6.1-sol-2026',service_tier:'default'}}),'response.completed');
  assert.equal(responses.finish({stopReason:'stop'},10).responseModel,'gpt-6.1-sol');
  const messages=createRequestObserver('cc/claude-sonnet-5-5','unknown',0);
  messages.response({status:200,headers:{}});
  messages.sse(JSON.stringify({type:'message_start',message:{id:'msg_1',type:'message',model:'claude-sonnet-5-5',usage:{speed:'standard'}}}),'message_start');
  messages.sse(JSON.stringify({type:'message_delta',delta:{stop_reason:'end_turn'},usage:{output_tokens:4}}),'message_delta');
  assert.equal(messages.finish({stopReason:'stop'},10).responseModel,'claude-sonnet-5-5');
  const chat=createRequestObserver('codex/gpt-6.1-sol','unknown',0);
  chat.response({status:200,headers:{}});
  chat.sse(JSON.stringify({id:'c1',model:'gpt-6.1-sol',choices:[]}));
  chat.sse(JSON.stringify({type:'response.completed',response:{model:'other-model'}}),'response.completed');
  assert.equal(chat.finish({stopReason:'stop'},10).responseModel,'gpt-6.1-sol');
  const both=createRequestObserver('m','unknown',0);
  both.response({status:200,headers:{}});
  both.sse(JSON.stringify({type:'response.created',model:'top-level-model',response:{model:'envelope-model'}}),'response.created');
  assert.equal(both.finish({stopReason:'stop'},10).responseModel,'top-level-model');
  const hostile=createRequestObserver('m','unknown',0,['sk-secretkey']);
  hostile.response({status:200,headers:{}});
  hostile.sse(JSON.stringify({type:'response.created',response:{model:{name:'x'}}}));
  hostile.sse(JSON.stringify({type:'message_start',message:{model:['x']}}));
  hostile.sse(JSON.stringify({type:'response.created',response:{model:'sk-secretkey-model'}}));
  const h=hostile.finish({stopReason:'stop'},10);
  assert.ok(!JSON.stringify(h).includes('sk-secretkey'));
});
test('hostile tier and cost values neither replace valid observations nor retain raw values',()=>{
  const o=createRequestObserver('m','unknown',0);
  o.response({status:200,headers:{}});o.sse('{"usage":{"cost":0.5},"service_tier":"flex"}');
  for(const data of [
    '{"service_tier":"ultrafast-sk-secretkey"}','{"service_tier":["flex"]}','{"service_tier":{"tier":"flex"}}','{"service_tier":true}','{"service_tier":123}','{"service_tier":null}',
    '{"service_tier":"FLEX"}','{"service_tier":" flex "}','{"service_tier":"fast"}','{"service_tier":"standard"}',
    '{"response":{"service_tier":"priority"}}','{"message":{"usage":{"speed":"fast"}}}','{"usage":{"speed":"fast"}}','{"type":"message_start","message":{"speed":"fast"}}',
    '{"type":"response.created","response":{"service_tier":"priority","usage":{"cost":9}}}','{"type":"response.output_text.delta","response":{"service_tier":"priority","usage":{"cost":0}}}',
    '{"type":"message_delta","usage":{"speed":"priority"}}',
    '{"type":"message_delta","usage":{"cost":-1}}','{"type":"message_delta","usage":{"cost":"0"}}','{"type":"message_delta","usage":{"cost":null}}','{"type":"message_delta","usage":{"cost":NaN}}',
  ]) {
    o.sse(data);
    assert.equal(o.reportedCost,0.5,data);
    assert.equal(o.finish({},10).servedTier,'flex',data);
  }
  const h=createRequestObserver('m','unknown',0,['sk-secretkey']);
  h.payload('sk-secretkey');h.payload(null);h.payload(['sk-secretkey']);
  const p=h.finish({},10);
  assert.ok(!('requestedTier' in p));assert.ok(!JSON.stringify(p).includes('sk-'));
  h.payload({model:'m',service_tier:'sk-secretkey',messages:[{role:'user',content:'PRIVATE PROMPT'}]});
  const r=h.finish({stopReason:'stop'},10);
  assert.equal(r.requestedTier,'other');assert.equal(r.servedTier,'unknown');
  assert.ok(!JSON.stringify(r).includes('PRIVATE')&&!JSON.stringify(r).includes('sk-'));
});
