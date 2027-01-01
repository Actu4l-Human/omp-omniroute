import test from 'node:test';
import assert from 'node:assert/strict';
import {buildRequestHeaders, CONNECTION_PLAN_PATTERN, createRequestObserver, redactText, routeLabel, sessionTag} from '../src/telemetry.ts';
import {compressionEngines} from '../src/compression.ts';
const off={stickySessions:false,bypassCache:false,bypassMemory:false,noLog:false};

test('Claude effort remaps are final-response evidence, distinct from the effort sent on the wire',()=>{
  for(const [requested,effective] of [['max','high'],['xhigh','high'],['minimal','none']]){
    const observer=createRequestObserver('combo',undefined,0);
    observer.payload({reasoning_effort:requested});
    observer.response({status:200,headers:{'X-OmniRoute-Effort-Applied':`requested=${requested}; effective=${effective}`}});
    const record=observer.finish({stopReason:'stop'},1);
    assert.deepEqual(record.requestedReasoning,{effort:requested});
    assert.deepEqual(record.effortRemap,{requested,effective});
    observer.payload({reasoning_effort:'low'});
    observer.response({status:200,headers:{}});
    assert.equal(observer.finish({stopReason:'stop'},2).effortRemap,undefined);
  }
});

test('inspection ignores unknown, duplicated or sensitive remap values and never retains raw header text',()=>{
  const valid='requested=xhigh; effective=high';
  for(const [value,secrets,inspect] of [
    ['requested=xhigh; effective=private-value',[],true],['requested=low; effective=high',[],true],
    ['requested=minimal; effective=high',[],true],[valid+', '+valid,[],true],
    [valid+'; token=private-value',[],true],[valid,['high'],true],[valid,[],false],
  ] as const){
    const observer=createRequestObserver('combo',undefined,0,[...secrets],inspect);
    observer.response({status:200,headers:{'x-omniroute-effort-applied':value}});
    const record=observer.finish({},1);
    assert.equal(record.effortRemap,undefined);
    assert.doesNotMatch(JSON.stringify(record),/private-value|requested=xhigh/);
  }
});

test('reasoning tokens follow the latest recognized usage of the final attempt without treating missing as zero',()=>{
  for(const frame of [
    {usage:{completion_tokens_details:{reasoning_tokens:23}}},
    {type:'response.completed',response:{usage:{output_tokens_details:{reasoning_tokens:23}}}},
    {type:'message_delta',usage:{output_tokens_details:{thinking_tokens:23}}},
  ]){
    const observer=createRequestObserver('fixture',undefined,0);
    observer.sse(JSON.stringify(frame));
    observer.sse('{"usage":{"output_tokens_details":{"reasoning_tokens":-1}}}');
    assert.equal(observer.finish({},1).tokens?.reasoning,23);
    observer.payload({});
    assert.equal(observer.finish({},2).tokens?.reasoning,undefined);
  }
  const observer=createRequestObserver('fixture',undefined,0);
  observer.sse('{"usage":{"completion_tokens_details":{"reasoning_tokens":0}}}');
  assert.equal(observer.finish({},1).tokens?.reasoning,0);
  assert.equal(observer.finish({},1,null).tokens?.reasoning,0);
});
test('request controls preserve other headers and use stable opaque session attribution',()=>{
  const a=buildRequestHeaders({...off,stickySessions:true,bypassCache:true,bypassMemory:true},'private/path/session',{Authorization:'Bearer secret','X-Test':'ok'});
  const b=buildRequestHeaders({...off,stickySessions:true},'private/path/session');
  const c=buildRequestHeaders({...off,stickySessions:true},'another-session');
  assert.equal(a.Authorization,'Bearer secret');assert.equal(a['X-Test'],'ok');
  assert.equal(a['X-OmniRoute-Session-Id'],b['X-OmniRoute-Session-Id']);assert.notEqual(a['X-OmniRoute-Session-Id'],c['X-OmniRoute-Session-Id']);
  assert.ok(!a['X-OmniRoute-Session-Id'].includes('private/path'));
  assert.equal(a['X-Session-Id'],a['X-OmniRoute-Session-Id']);assert.equal(a['X-OmniRoute-No-Cache'],'true');assert.equal(a['x-omniroute-no-memory'],'true');
  assert.equal(a['X-OpenRouter-Cache'],'false');
  // Attribution is sent even without sticky sessions; sticky routing only pins X-Session-Id.
  const plain=buildRequestHeaders(off,'private/path/session');
  assert.equal(plain['X-OmniRoute-Session-Id'],b['X-OmniRoute-Session-Id']);assert.equal(plain['X-Session-Id'],undefined);
  assert.deepEqual(buildRequestHeaders(off,'session'),{'X-OmniRoute-Session-Id':sessionTag('session')});
  assert.deepEqual(buildRequestHeaders(off),{});
  assert.equal(buildRequestHeaders({...off,noLog:true})['x-omniroute-no-log'],'true');assert.equal(a['x-omniroute-no-log'],undefined);
  const inherited={'X-OmniRoute-Compression':'gateway-profile','x-omniroute-COMPRESSION':'off'};
  assert.deepEqual(buildRequestHeaders(off,undefined,inherited),inherited);
  for(const override of ['off','default','safe','allow-lossy','engine:rtk'] as const){
    assert.deepEqual(buildRequestHeaders(off,undefined,inherited,override),{'x-omniroute-compression':override});
  }
});
test('cache bypass alone sets both cache opt-outs without changing caller headers',()=>{
  const original={'x-openrouter-cache':'true'};
  assert.deepEqual(buildRequestHeaders(off,undefined,original),original);
  assert.equal(buildRequestHeaders(off)['X-OpenRouter-Cache'],undefined);
  assert.deepEqual(buildRequestHeaders({...off,bypassCache:true},undefined,original),{
    'X-OmniRoute-No-Cache':'true','X-OpenRouter-Cache':'false',
  });
  assert.deepEqual(original,{'x-openrouter-cache':'true'});
});
test('sticky attribution overrides every casing of caller session headers without mutating them',()=>{
  const original={'x-session-id':'private/parent','X-SESSION-ID':'private/child','x-OMNIROUTE-session-id':'private/parent'};
  const headers=buildRequestHeaders({...off,stickySessions:true},'private/child',original);
  const tag=headers['X-OmniRoute-Session-Id'];
  assert.match(tag,/^omp-[a-f0-9]{32}$/);
  assert.deepEqual(headers,{'X-OmniRoute-Session-Id':tag,'X-Session-Id':tag});
  assert.equal(original['x-session-id'],'private/parent');
  assert.equal(original['X-SESSION-ID'],'private/child');
});
test('inspection excludes session identities echoed in gateway metadata',()=>{
  const observer=createRequestObserver('model',undefined,0,['private/child','private/parent']);
  observer.response({status:200,headers:{'x-omniroute-decision':'parent=private/parent','x-session-id':'private/child'}});
  observer.sse('{"id":"request-private/child","model":"served"}');
  const record=observer.finish({stopReason:'stop',sessionId:'private/child',parentSessionId:'private/parent'},10);
  assert.equal(record.routingDecision,'parent=[redacted]');
  assert.equal(record.requestId,'request-[redacted]');
  assert.equal(record.responseModel,'served');
  assert.ok(!JSON.stringify(record).includes('private/'));
});
test('observer classifies context_window_exceeded and overloaded_error stream errors from OmniRoute combos',()=>{
  const o=createRequestObserver('combo/work','variable',100);
  o.response({status:200,headers:{}});
  o.sse(JSON.stringify({type:'response.failed',response:{status:'failed',error:{code:'context_window_exceeded',message:'Context window exceeded'}}}));
  const r=o.finish({stopReason:'error'},150);
  assert.equal(r.inStreamFailure,true);
  assert.equal(r.streamErrorCode,'context_window_exceeded');

  // HTTP 529 overloaded_error mid-stream error frames (OmniRoute PR #23772) across all 3 transports.
  for(const frame of [
    {error:{code:'overloaded_error',message:'Overloaded'}},
    {type:'response.failed',response:{status:'failed',error:{code:'overloaded_error',message:'Overloaded'}}},
    {type:'error',error:{code:'overloaded_error',message:'Overloaded'}},
  ]){
    const obs=createRequestObserver('combo/work','variable',100);
    obs.response({status:200,headers:{}});
    obs.sse(JSON.stringify(frame));
    const rec=obs.finish({stopReason:'error'},160);
    assert.equal(rec.inStreamFailure,true);
    assert.equal(rec.streamErrorCode,'overloaded_error');
  }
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
const dropHeader='X-OmniRoute-Dropped-Fields';

test('dropped-field evidence keeps exact public upstream names, not unknown names or credential echoes',()=>{
  const o=createRequestObserver('fixture',undefined,0,[' seed ','soning_b']);
  o.payload({service_tier:'priority',reasoning:{effort:'high'}});
  o.response({status:200,headers:{[dropHeader]:['context_management','messages.*.name','messages.*.reasoning_content',
    'private.lookup','reasoning','reasoning_budget','reasoning_effort','seed','service_tier','thinking','tools','top_k','user','verbosity','verbosity'].join(', ')}});
  const record=o.finish({stopReason:'stop'},10);
  assert.deepEqual(record.droppedFields,{names:['context_management','messages.*.name','messages.*.reasoning_content','reasoning',
    'reasoning_effort','service_tier','thinking','tools','top_k','user','verbosity'],omitted:3});
  assert.doesNotMatch(JSON.stringify(record),/private\.lookup|reasoning_budget|seed/);
  assert.equal(record.requestedTier,'priority');
  assert.equal(record.servedTier,'unknown');
});

test('dropped-field evidence rejects corrupt headers and bounds the complete list',()=>{
  const o=createRequestObserver('fixture',undefined,0,['thinking, user']);
  for(const value of [undefined,'','reasoning, ','reasoning,,tools','reasoning,tools','reasoning, tools\n',
    'reasoning, \u001b[31mtools','reasoning, /etc/passwd','reasoning, key=value','reasoning,  tools','thinking, user',
    `reasoning, ${'x'.repeat(129)}`,Array(33).fill('tools').join(', '),'x'.repeat(4159)]){
    o.response({status:200,headers:value===undefined?{}:{[dropHeader]:value}});
    assert.equal(o.finish({},10).droppedFields,undefined,JSON.stringify(value?.slice(0,48)));
  }
  const maxLength=Array.from({length:32},(_,i)=>String(i).padStart(3,'0')+'x'.repeat(125)).join(', ');
  o.response({status:200,headers:{[dropHeader]:maxLength}});
  assert.deepEqual(o.finish({},10).droppedFields,{names:[],omitted:32});
});

test('dropped fields come from the final response, not requests, events or discarded attempts',()=>{
  const o=createRequestObserver('fixture',undefined,0);
  o.payload({reasoning:{effort:'high'}});
  o.sse(JSON.stringify({[dropHeader]:'reasoning',droppedFields:['reasoning']}));
  assert.equal(o.finish({},10).droppedFields,undefined);
  o.response({status:200,headers:{[dropHeader]:'reasoning'}});
  o.retry({reason:'empty completion',delayMs:5});
  assert.deepEqual(o.finish({stopReason:'aborted'},10).droppedFields,{names:['reasoning'],omitted:0});
  o.discarded({},'empty-completion');
  assert.equal(o.finish({},10).droppedFields,undefined);
  o.response({status:200,headers:{[dropHeader]:'thinking'}});
  o.payload();
  assert.equal(o.finish({},10).droppedFields,undefined);
  o.response({status:200,headers:{[dropHeader]:'tools'}});
  o.response({status:200,headers:{[dropHeader]:'seed'}});
  assert.deepEqual(o.finish({},10).droppedFields,{names:['seed'],omitted:0});
  o.response({status:200,headers:{}});
  assert.equal(o.finish({},10).droppedFields,undefined);
  o.payload();
  o.failedResponse(422);
  o.failedRouting(new Headers({[dropHeader]:'tools'}));
  assert.deepEqual(o.finish({stopReason:'error'},10).droppedFields,{names:['tools'],omitted:0});
  o.payload();
  o.failedResponse(503);
  o.failedRouting(new Headers());
  assert.equal(o.finish({stopReason:'error'},10).droppedFields,undefined);
  const disabled=createRequestObserver('fixture',undefined,0,[],false);
  disabled.response({status:200,headers:{[dropHeader]:'tools'}});
  disabled.failedRouting(new Headers({[dropHeader]:'reasoning'}));
  assert.equal(disabled.finish({},10).droppedFields,undefined);
});

test('exact costs and provider credits survive lower-priority or malformed frames on every chat transport',()=>{
  for(const [event,frame] of [
    ['chat.completion.chunk',{usage:{cost_in_usd_ticks:1,cost:9,provider_credits:0.25}}],
    ['response.completed',{response:{usage:{cost_in_usd_ticks:1,cost:9,provider_credits:0.25}}}],
    ['message_start',{message:{usage:{cost_in_usd_ticks:1,cost:9,provider_credits:0.25}}}],
    ['message_delta',{usage:{cost_in_usd_ticks:1,cost:9,provider_credits:0.25}}],
  ] as const) {
    const o=createRequestObserver('m','estimated',0);
    o.response({status:200,headers:{}});
    o.sse(JSON.stringify(frame),event);
    for(const data of ['[DONE]','{','null','{"usage":{"cost":1}}','{"usage":{"cost_in_usd_ticks":1e999,"provider_credits":"PRIVATE"}}'])o.sse(data);
    const record=o.finish({usage:{cost:{total:0.2}}},10);
    assert.equal(o.reportedCost,1e-10,event);
    assert.deepEqual(record.cost,{source:'reported',usd:1e-10});
    assert.equal(record.reportedUsd,1e-10);
    assert.equal(record.reportedCostSource,'usage.cost_in_usd_ticks');
    assert.equal(record.providerCredits,0.25);
    assert.equal(record.estimatedUsd,0.2);
    assert.equal(record.ompTotalUsd,0.2);
    assert.ok(!JSON.stringify(record).includes('PRIVATE'));
    o.sse('{"usage":{"cost_in_usd_ticks":0,"provider_credits":0}}');
    assert.equal(o.reportedCost,0);
    assert.equal(o.finish({},10).providerCredits,0);
  }
});
test('credits alone never become dollars; invalid or missing credits are not recorded as zero',()=>{
  const o=createRequestObserver('m','variable',0);
  o.response({status:200,headers:{}});
  o.sse('{"usage":{"provider_credits":1.5}}');
  const credits=o.finish({usage:{cost:{total:0}}},10);
  assert.equal(credits.providerCredits,1.5);
  assert.deepEqual(credits.cost,{source:'unknown'});
  assert.equal(credits.estimatedUsd,undefined);
  assert.equal(credits.reportedUsd,undefined);
  assert.equal(credits.reportedCostSource,undefined);
  o.response({status:200,headers:{}});
  for(const value of [undefined,null,-1,'0',false,{},['PRIVATE']]) {
    o.sse(JSON.stringify({usage:{provider_credits:value,cost_in_usd_ticks:'0',cost:0.125}}));
    const r=o.finish({},10);
    assert.equal(r.providerCredits,undefined);
    assert.equal(r.reportedUsd,0.125);
    assert.equal(r.reportedCostSource,'usage.cost');
  }
});
test('an explicit cache hit with zero incremental cost overrides replayed usage without billing savings',()=>{
  for(const hit of [{'X-OmniRoute-Cache-Hit':'true'},{'X-OmniRoute-Cache':'HIT'}]) {
    const o=createRequestObserver('m','estimated',0);
    o.response({status:200,headers:{...hit,'X-OmniRoute-Response-Cost':'0.0000000000','X-OmniRoute-Cost-Saved':'0.1234567890'}});
    o.sse('{"usage":{"cost":0.4,"cost_in_usd_ticks":1234567890}}');
    assert.equal(o.reportedCost,0);
    const r=o.finish({usage:{totalTokens:125,cost:{total:0.8}}},10);
    assert.equal(r.cacheHit,true);
    assert.equal(r.gatewayCostHeaderUsd,0);
    assert.equal(r.costSavedUsd,0.123456789);
    assert.equal(r.tokens?.total,125);
    assert.equal(r.estimatedUsd,0.8);
    assert.equal(r.reportedUsd,0);
    assert.equal(r.reportedCostSource,'cache-hit');
    assert.deepEqual(r.cost,{source:'reported',usd:0});
  }
});
test('[R19] a semantic cache replay does not report a second provider-credit debit',()=>{
  const o=createRequestObserver('kr/fixture-chat','unknown',0);
  const usage=JSON.stringify({usage:{provider_credits:0.2,cost_in_usd_ticks:40_000_000}});
  o.response({status:200,headers:{'x-omniroute-cache':'MISS','x-omniroute-response-cost':'0'}});
  o.sse(usage);
  const first=o.finish({},10);
  assert.equal(first.providerCredits,0.2);
  assert.equal(first.reportedUsd,0.004);
  o.response({status:200,headers:{'x-omniroute-cache':'HIT','x-omniroute-cache-hit':'true',
    'x-omniroute-cache-similarity':'0.9810','x-omniroute-response-cost':'0.0000000000','x-omniroute-cost-saved':'0.004'}});
  o.sse(usage);
  const replay=o.finish({},20);
  assert.deepEqual(replay.cost,{source:'reported',usd:0});
  assert.equal(replay.costSavedUsd,0.004);
  assert.equal(replay.providerCredits,undefined);
});
test('neither a MISS nor an incomplete or invalid cache signal can zero a bill',()=>{
  for(const headers of [
    {'x-omniroute-cache':'MISS','x-omniroute-response-cost':'0'},
    {'x-omniroute-cache-hit':'false','x-omniroute-response-cost':'0.0000000000'},
    {'x-omniroute-cache':'HIT'},
    {'x-omniroute-cache':'HIT','x-omniroute-response-cost':'0.4'},
    {'x-omniroute-cache':'HIT','x-omniroute-response-cost':'0 USD'},
    {'x-omniroute-cache':'HIT','x-omniroute-response-cost':`0.${'0'.repeat(325)}1`},
  ]) {
    const o=createRequestObserver('m','estimated',0);
    o.response({status:200,headers:{...headers,'x-omniroute-cost-saved':'-1'}});
    const r=o.finish({usage:{cost:{total:0.25}}},10);
    assert.deepEqual(r.cost,{source:'estimated',usd:0.25});
    assert.equal(r.costSavedUsd,undefined);
    assert.equal(r.reportedUsd,undefined);
    o.sse('{"usage":{"cost":0.125}}');
    assert.equal(o.reportedCost,0.125);
  }
});
test('discarded cache-hit billing and credits cannot leak into the delivered attempt',()=>{
  const o=createRequestObserver('m','estimated',0);
  o.response({status:200,headers:{'x-omniroute-cache-hit':'true','x-omniroute-response-cost':'0','x-omniroute-cost-saved':'0.75'}});
  o.sse('{"usage":{"cost_in_usd_ticks":10,"provider_credits":4}}');
  o.discarded({usage:{totalTokens:12}},'empty-completion');
  assert.equal(o.reportedCost,undefined);
  o.response({status:200,headers:{}});
  o.sse('{"usage":{"cost":0.02}}');
  const r=o.finish({usage:{cost:{total:0.02}}},10,0.4);
  assert.equal(r.discardedAttempts?.reportedUsd,0);
  assert.equal(r.providerCredits,undefined);
  assert.equal(r.costSavedUsd,undefined);
  assert.equal(r.estimatedUsd,0.4);
  assert.equal(r.reportedUsd,0.02);
  assert.equal(r.ompTotalUsd,0.02);
  assert.equal(r.reportedCostSource,'usage.cost');
});
test('forwarded anthropic rate-limit headers are captured redacted and others ignored',()=>{
  const o=createRequestObserver('model','unknown',0,['sk-secretkey']);
  o.response({status:200,headers:{'anthropic-ratelimit-requests-remaining':'9','anthropic-ratelimit-tokens-remaining':'5000, sk-secretkey',
    'anthropic-ratelimit-unified-5h-utilization':'0.25','anthropic-ratelimit-sk-secretkey':'PRIVATE','anthropic-organization-id':'org','x-ratelimit-other':'1'}});
  const r=o.finish({},10);
  assert.deepEqual(r.rateLimits,{'anthropic-ratelimit-requests-remaining':'9','anthropic-ratelimit-tokens-remaining':'5000, [redacted]','anthropic-ratelimit-unified-5h-utilization':'0.25'});
  assert.ok(!('anthropic-organization-id' in (r.rateLimits??{})));
  const r2=createRequestObserver('model','unknown',0).finish({},10);
  assert.equal(r2.rateLimits,undefined);
});
test('forwarded Codex quota distinguishes account limits and their own utilization windows',()=>{
  const o=createRequestObserver('combo','unknown',0);
  o.response({status:200,headers:{
    'X-Codex-Active-Limit':'CODEX-OTHER','X-Codex-Other-Limit-Name':'GPT-5-Codex-Spark',
    'X-Codex-Rate-Limit-Reached-Type':'workspace_member_usage_limit_reached',
    'X-Codex-Primary-Used-Percent':'41','x-codex-secondary-used-percent':'12.5',
    'x-codex-other-primary-used-percent':'100','x-codex-other-secondary-used-percent':'0',
    'x-codex-plan-type':'private-plan','x-codex-credits-balance':'383926',
    'x-codex-promo-message':'private-promo','x-codex-turn-state':'private-state',
    'x-codex-account-id':'private-account','x-codex-custom-primary-used-percent':'56',
  }});
  const record=o.finish({stopReason:'stop'},10);
  assert.deepEqual(record.codexQuota,{
    scope:'upstream-account',activeLimit:'codex_other',reachedType:'workspace_member_usage_limit_reached',
    codex:{primaryUsedPercent:41,secondaryUsedPercent:12.5},
    other:{name:'GPT-5-Codex-Spark',primaryUsedPercent:100,secondaryUsedPercent:0},
  });
  assert.deepEqual(record.cost,{source:'unknown'});
  assert.equal(record.rateLimits,undefined);
  assert.doesNotMatch(JSON.stringify(record),/private-|383926|x-codex-/);
});

test('Codex quota rejects unrecognized labels, malformed percentages and credential echoes',()=>{
  const o=createRequestObserver('combo','unknown',0,['codex_other','GPT-5-Codex-Spark','41','workspace_member_usage_limit_reached']);
  o.response({status:200,headers:{
    'x-codex-active-limit':'CODEX-OTHER','x-codex-other-limit-name':'GPT-5-Codex-Spark',
    'x-codex-rate-limit-reached-type':'workspace_member_usage_limit_reached',
    'x-codex-primary-used-percent':'41.00','x-codex-secondary-used-percent':'10.25',
    'x-codex-other-primary-used-percent':'Infinity',
  }});
  assert.deepEqual(o.finish({stopReason:'stop'},10).codexQuota,{scope:'upstream-account',codex:{secondaryUsedPercent:10.25}});
  o.response({status:200,headers:{
    'x-codex-active-limit':'codex','X-Codex-Active-Limit':'codex',
    'x-codex-other-limit-name':'GPT-5-Codex-SparK','x-codex-primary-used-percent':'23','X-Codex-Primary-Used-Percent':'90',
  }});
  assert.equal(o.finish({},10).codexQuota,undefined);
  for(const value of ['','-1','101','100.001','1e1','0x12','01','41, 42','1.2.5','9\n','0.00000000000000042','9'.repeat(160)]){
    o.response({status:200,headers:{
      'x-codex-active-limit':'constructor','x-codex-other-limit-name':'GPT-5-Codex-Spark, private-name',
      'x-codex-rate-limit-reached-type':'private-reason','x-codex-primary-used-percent':value,
      'x-codex-secondary-used-percent':'NaN','x-codex-other-secondary-used-percent':'23% ',
    }});
    const record=o.finish({stopReason:'stop'},10);
    assert.equal(record.codexQuota,undefined,value);
    assert.doesNotMatch(JSON.stringify(record),/private-|x-codex-/);
  }
});

test('Codex quota on an HTTP 429 is final-attempt evidence, not an SDK response hook or retry',()=>{
  const o=createRequestObserver('combo','unknown',0);
  const headers={'x-codex-active-limit':'codex','x-codex-primary-used-percent':'100',
    'x-codex-rate-limit-reached-type':'rate_limit_reached','retry-after':'180'};
  o.payload({});
  o.failedResponse(429);
  o.failedRouting(new Headers(headers));
  const rejected=o.finish({stopReason:'error'},10);
  assert.deepEqual(rejected.codexQuota,{scope:'upstream-account',activeLimit:'codex',
    reachedType:'rate_limit_reached',codex:{primaryUsedPercent:100}});
  assert.equal(rejected.status,429);
  assert.equal(rejected.observedResponses,0);
  assert.equal(rejected.failedAttempts,1);
  assert.equal(rejected.retries,undefined);
  o.discarded({},'provider-error');
  assert.equal(o.finish({},11).codexQuota,undefined);
  o.response({status:200,headers});
  assert.equal(o.finish({},12).codexQuota?.activeLimit,'codex');
  o.payload({});
  assert.equal(o.finish({},13).codexQuota,undefined);
  o.response({status:200,headers});
  o.response({status:200,headers:{}});
  assert.equal(o.finish({},14).codexQuota,undefined);
  o.response({status:200,headers:{...headers,'x-omniroute-cache-hit':'true'}});
  assert.equal(o.finish({},15).codexQuota,undefined);
  o.failedResponse(503);
  o.failedRouting(new Headers(headers));
  assert.equal(o.finish({},16).codexQuota,undefined);
  o.response({status:429,headers});
  assert.deepEqual(o.finish({stopReason:'error'},17).codexQuota,rejected.codexQuota);
  const disabled=createRequestObserver('combo','unknown',0,[],false);
  disabled.response({status:200,headers});
  assert.equal(disabled.finish({},10).codexQuota,undefined);
  disabled.failedResponse(429);
  disabled.failedRouting(new Headers(headers));
  assert.equal(disabled.finish({},12).codexQuota,undefined);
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
  assert.deepEqual(o.finish({stopReason:'stop'},10).discardedAttempts,{count:2,reasons:{'empty-completion':1,'provider-error':1},tokens:12,reportedUsd:0.001,unpriced:1});
  const p=createRequestObserver('m','unknown',0);p.discarded({},'something-new');
  assert.deepEqual(p.finish({},10).discardedAttempts,{count:1,reasons:{other:1},tokens:0,unpriced:1});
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
test('synthetic Responses progress cannot claim the answering model before real events',()=>{
  for(const id of ['resp_keepalive_omniroute','resp_keepalive_omniroute_abcdef-123']) {
    const o=createRequestObserver('requested',undefined,0);
    const response={id,status:'in_progress',model:'keepalive',output:[]};
    o.sse(JSON.stringify({type:'response.in_progress',response}));
    o.sse(JSON.stringify({response}),'response.in_progress');
    assert.equal(o.finish({},1).responseModel,undefined);
    o.sse('{"type":"response.created","response":{"id":"resp_1","model":"actual"}}');
    assert.equal(o.finish({},2).responseModel,'actual');
  }
  const real=createRequestObserver('requested',undefined,0);
  real.sse('{"type":"response.in_progress","response":{"id":"resp_keepalive_omniroute2","model":"actual"}}');
  assert.equal(real.finish({},1).responseModel,'actual');
});
test('TTFT starts at the first nonempty output delta, never at headers, empty deltas or SSE heartbeats',()=>{
  const o=createRequestObserver('m',undefined,100);
  o.response({status:200,headers:{}});
  o.sse('{"id":"chatcmpl-keepalive","choices":[]}');
  for(const value of ['',null,0,[],{text:'PRIVATE'}])o.delta(value,105);
  assert.equal(o.finish({},110).ttftMs,undefined);
  o.delta('PRIVATE REPLY',125);o.delta('later',150);
  const record=o.finish({stopReason:'stop',ttft:2},170);
  assert.equal(record.ttftMs,25);assert.equal(record.elapsedMs,70);
  assert.ok(!JSON.stringify(record).includes('PRIVATE'));
  const fallback=createRequestObserver('m',undefined,100);
  for(const ttft of [0,12.5])assert.equal(fallback.finish({ttft},120).ttftMs,ttft);
  for(const ttft of [-1,'12',NaN,Infinity,null,false,{}])assert.equal(fallback.finish({ttft},120).ttftMs,undefined);
});
test('a discarded 200 leaves no served metadata when the retry fails before its response hook',()=>{
  const o=createRequestObserver('m','variable',0);
  o.payload({service_tier:'priority'});
  o.response({status:200,headers:{'x-omniroute-request-id':'old-id','x-omniroute-model':'old-model','x-omniroute-cache':'MISS'}});
  o.sse('{"model":"old-model","service_tier":"flex","usage":{"cost":0.001}}');
  o.delta('discarded',5);
  // OMP announces the wait first and only then journals the billed discard.
  o.retry({attempt:1,reason:'empty completion',delayMs:100});
  o.discarded({usage:{totalTokens:5}},'empty-completion');
  const record=o.finish({stopReason:'error',errorMessage:'PRIVATE'},120);
  assert.deepEqual(record.retries,{count:1,reasons:{'empty-completion':1},delayMs:100});
  assert.equal(record.discardedAttempts?.reportedUsd,0.001);
  assert.equal(record.observedResponses,1);assert.equal(record.status,undefined);
  assert.equal(record.requestedTier,'priority');assert.equal(record.servedTier,'unknown');
  assert.equal(record.requestId,undefined);assert.equal(record.responseModel,undefined);assert.equal(record.servedModel,undefined);
  assert.equal(record.cacheHit,undefined);assert.equal(record.reportedUsd,undefined);assert.equal(record.ttftMs,undefined);
  assert.equal(o.finish({stopReason:'error',errorStatus:400},120).status,400);
  assert.ok(!JSON.stringify(record).includes('PRIVATE'));
});
test('a replay without a billed discard retires the previous response as the next payload goes out',()=>{
  const o=createRequestObserver('m',undefined,0);
  o.response({status:200,headers:{'x-omniroute-request-id':'retired'}});
  o.sse('{"service_tier":"flex","model":"retired"}');
  o.retry({reason:'rate limited',delayMs:0});
  o.payload({service_tier:'priority'});
  const record=o.finish({stopReason:'error'},100);
  assert.equal(record.status,undefined);assert.equal(record.requestId,undefined);assert.equal(record.responseModel,undefined);
  assert.equal(record.requestedTier,'priority');assert.equal(record.servedTier,'unknown');
  assert.deepEqual(record.retries,{count:1,delayMs:0,reasons:{'rate-limit':1}});
  assert.equal(record.discardedAttempts,undefined);
});
test('retry metadata uses bounded reason buckets and ignores malformed status and delay values',()=>{
  const o=createRequestObserver('m',undefined,0);
  o.retry({status:429,reason:'PRIVATE upstream text',delayMs:5});
  o.retry({status:503,delayMs:10});
  o.retry({reason:'Network timeout for PRIVATE',delayMs:2.5});
  o.retry({reason:'fetch failed: PRIVATE',delayMs:-1});
  o.retry({status:'500',reason:'PRIVATE',delayMs:Infinity});
  o.retry({status:999,reason:{text:'PRIVATE'},delayMs:'PRIVATE'});
  o.retry({status:500.5,reason:'__proto__',delayMs:NaN});
  o.discarded({usage:{totalTokens:1}},'provider-error');
  const record=o.finish({stopReason:'error',errorStatus:'PRIVATE',providerRetries:[{reason:'PRIVATE'}]},100);
  assert.deepEqual(record.retries,{count:7,delayMs:17.5,reasons:{'http-429':1,'http-503':1,timeout:1,network:1,other:3}});
  assert.equal(record.status,undefined);assert.ok(!JSON.stringify(record).includes('PRIVATE'));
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

test('request reasoning uses only known scalar selections from the dispatched payload',()=>{
  const o=createRequestObserver('m','unknown',0);
  for(const [payload,expected] of [
    [{reasoning_effort:'none'},{effort:'none'}],
    [{reasoning:{mode:'pro',effort:'xhigh',summary:'PRIVATE'}},{mode:'pro',effort:'xhigh'}],
    [{thinking:{type:'adaptive',budget_tokens:4000},output_config:{effort:'max'}},{mode:'adaptive',effort:'max'}],
    [{thinking:{type:'disabled'}},{mode:'disabled'}],
    [{thinking:{type:'enabled',effort:'low'}},{mode:'enabled',effort:'low'}],
    [{chat_template_kwargs:{enable_thinking:false}},{mode:'disabled'}],
    [{enable_thinking:true,chat_template_kwargs:{reasoning_effort:'medium'}},{mode:'enabled',effort:'medium'}],
    [{reasoning:{enabled:false,effort:'off'}},{mode:'disabled',effort:'off'}],
  ] as const){
    o.payload(payload);
    o.response({status:200,headers:{}});
    const record=o.finish({},10);
    assert.deepEqual(record.requestedReasoning,expected);
    assert.doesNotMatch(JSON.stringify(record),/PRIVATE|budget_tokens|servedReasoning/);
  }
  o.prepare({reasoning_effort:'low'});
  o.payload(undefined,'{"reasoning":{"effort":"PRIVATE","mode":["pro"]},"thinking":{"type":{"text":"PRIVATE"}},"messages":[{"reasoning_effort":"high"}]}');
  o.sse('{"response":{"reasoning":{"effort":"medium"}},"reasoning_effort":"high"}');
  const hostile=o.finish({reasoning:'max'},10);
  assert.equal(hostile.requestedReasoning,undefined);
  assert.equal(hostile.preparedReasoning,undefined);
  o.payload(undefined,'{"reasoning_effort":"high"}');
  assert.deepEqual(o.finish({},10).requestedReasoning,{effort:'high'});
  o.payload(undefined,'{"messages":[]}');
  assert.equal(o.finish({},10).requestedReasoning,undefined);
  o.prepare({reasoning_effort:'low'});
  o.payload(undefined,JSON.stringify({reasoning_effort:'medium',messages:['p'.repeat(65536)]}));
  assert.equal(o.finish({},10).requestedReasoning,undefined);
  assert.deepEqual(o.finish({},10).preparedReasoning,{effort:'low'});
  o.payload();
  assert.equal(o.finish({},10).preparedReasoning,undefined);
  o.payload(undefined,'{"reas\\u006fning_effort":"low"}');
  assert.deepEqual(o.finish({},10).requestedReasoning,{effort:'low'});
});

test('latch flips survive a replay without carrying unknown names or host event fields into diagnostics',()=>{
  const o=createRequestObserver('m','unknown',0);
  o.payload({});
  for(const name of ['strict-tools','cache-control','cache-control-options','image-cap','thinking-prefix-drop','encrypted-reasoning',
    'native-history','thinking-replay','unsigned-thinking-replay','fast-mode','additional-tools','thinking-prefix-drop',
    'PRIVATE','__proto__','constructor',['strict-tools']])o.latch({name,api:'PRIVATE',provider:'PRIVATE',modelId:'PRIVATE'});
  o.failedResponse(400);
  o.payload({});
  o.response({status:200,headers:{}});
  const record=o.finish({stopReason:'stop'},10);
  assert.deepEqual(record.providerLatches,{'strict-tools':1,'cache-control':1,'cache-control-options':1,'image-cap':1,
    'thinking-prefix-drop':2,'encrypted-reasoning':1,'native-history':1,'thinking-replay':1,
    'unsigned-thinking-replay':1,'fast-mode':1,'additional-tools':1});
  assert.equal(record.failedAttempts,1);
  assert.doesNotMatch(JSON.stringify(record),/PRIVATE|__proto__|constructor/);
  assert.equal(createRequestObserver('m','unknown',0).finish({},10).providerLatches,undefined);
});

test('failed-attempt evidence is not counted again on discard, retry notification or final error',()=>{
  const o=createRequestObserver('m','unknown',0);
  o.payload({});
  o.failedResponse(429);
  o.retry({status:429});
  o.retry({status:429});
  o.discarded({},'provider-error');
  o.payload({});
  o.response({status:200,headers:{}});
  o.sse('{"type":"response.failed","response":{"error":{"message":"PRIVATE"}}}');
  o.payload({});
  o.response({status:200,headers:{}});
  o.retry({reason:'empty completion'});
  o.discarded({},'empty-completion');
  o.payload({});
  o.failedResponse(400);
  assert.equal(o.finish({stopReason:'error',errorStatus:400},10).failedAttempts,3);
  const neverDispatched=createRequestObserver('m','unknown',0);
  assert.equal(neverDispatched.finish({stopReason:'aborted'},10).failedAttempts,undefined);
});

test('late Chat, Messages and Responses errors retain only the first allowlisted stream code',()=>{
  const nested={code:'rate_limit_exceeded',message:'PRIVATE',status:429,retry_after:45,reset_at:'PRIVATE-RESET'};
  const cases:[string,unknown,string?][]=[
    ['Chat',{error:nested}],
    ['Messages',{type:'error',code:'bad_request',error:nested},'error'],
    ['named Messages',{code:'rate_limit_exceeded',message:'PRIVATE'},'error'],
    ['Messages outer code fallback',{type:'error',code:'rate_limit_exceeded',error:{message:'PRIVATE'}}],
    ['Responses failure',{type:'response.failed',response:{error:nested,last_error:{code:'bad_request'}},error:{code:'internal_server_error'}}],
    ['Responses completed/failed',{type:'response.completed',response:{status:'failed',error:{},last_error:nested},error:{code:'bad_request'}}],
    ['Responses top-level fallback',{type:'response.failed',response:{},error:nested}],
  ];
  for(const [name,frame,event] of cases){
    const o=createRequestObserver('m','unknown',0);
    o.payload({});
    o.response({status:200,headers:{'content-type':'text/event-stream'}});
    o.sse(JSON.stringify({choices:[{delta:{content:'PRIVATE-CONTENT'}}]}));
    o.sse('{"error":{"code":"PRIVATE-CODE"}}');
    o.sse(JSON.stringify(frame),event);
    o.sse('{"error":{"code":"service_unavailable"}}');
    const record=o.finish({stopReason:'error',errorStatus:429,errorMessage:'PRIVATE-HOST-ERROR'},10);
    assert.equal(record.outcome,'error',name);
    assert.equal(record.status,200,name);
    assert.equal(record.inStreamFailure,true,name);
    assert.equal(record.streamErrorCode,'rate_limit_exceeded',name);
    assert.equal(record.failedAttempts,1,name);
    assert.equal(record.retries,undefined,name);
    assert.doesNotMatch(JSON.stringify(record),/PRIVATE|retry_after|reset_at/,name);
  }
});

test('late gateway projections retain known provider error codes, not provider messages or retry hints',()=>{
  const cases=[
    // A translated choice-less rate_limit_error frame is rebuilt as a Chat error object.
    [{error:{type:'server_error',code:'rate_limit_error',message:'PRIVATE'}},'rate_limit_error'],
    [{error:{type:'server_error',code:'stream_interrupted',message:'PRIVATE'}},'stream_interrupted'],
    [{error:{type:'server_error',code:'stream_interrupted_PRIVATE',message:'PRIVATE'}},undefined],
    // Public error projection keeps the original spelling of the provider identifier.
    [{error:{type:'invalid_request_error',code:'ResponsibleAIPolicyViolation',message:'PRIVATE'}},'responsibleaipolicyviolation'],
    [{error:{type:'invalid_request_error',code:'DataInspectionFailed',message:'PRIVATE'}},'datainspectionfailed'],
    [{error:{type:'invalid_request_error',code:'data_inspection_failed',message:'PRIVATE'}},'data_inspection_failed'],
    [{error:{type:'invalid_request_error',code:'content_filter',message:'PRIVATE'}},'content_filter'],
    [{error:{type:'server_error',code:'sensitive_words_detected',message:'PRIVATE'}},'sensitive_words_detected'],
    [{type:'error',error:{type:'invalid_request_error',code:'moderation_blocked',message:'PRIVATE'}},'moderation_blocked'],
    // A slow Chat stream retains this original HTTP 402 as nested status after committing 200.
    [{error:{type:'insufficient_quota',code:'billing_api_budget_exhausted',status:402,message:'PRIVATE'}},'billing_api_budget_exhausted'],
    [{error:{type:'rate_limit_error',code:'rate_limit_exceeded',message:'PRIVATE',retry_after:30,reset_at:'2026-12-18T00:00:30.000Z'}},'rate_limit_exceeded'],
    [{error:{type:'invalid_request_error',code:'content_filter_unrelated',message:'PRIVATE'}},undefined],
    [{error:{type:'insufficient_quota',code:'billing_api_budget_exhausted_PRIVATE',message:'PRIVATE'}},undefined],
  ] as const;
  for(const [frame,code] of cases){
    const o=createRequestObserver('m','unknown',0);
    o.response({status:200,headers:{'content-type':'text/event-stream'}});
    o.sse(JSON.stringify(frame));
    const record=o.finish({stopReason:'error'},10);
    assert.equal(record.status,200);
    assert.equal(record.inStreamFailure,true);
    assert.equal(record.streamErrorCode,code,frame.error.code);
    assert.equal(record.gatewayErrorCode,undefined);
    assert.equal(record.failedAttempts,1);
    assert.equal(record.retries,undefined);
    assert.doesNotMatch(JSON.stringify(record),/PRIVATE|retry_after|reset_at/);
  }
});

test('an event can prove an in-stream failure without a public error code',()=>{
  for(const frame of [
    {error:{code:'429'}},{error:{code:429}},{error:{code:'private_code'}},{error:{code:'BAD_REQUEST'}},
    {error:{type:'bad_request',message:'bad_request'}},{error:'bad_request'},
    {type:'error',code:'bad_request',error:{code:429}},
    {type:'response.failed',response:{error:{message:'PRIVATE'},last_error:{code:'bad_request'}}},
    {type:'response.failed',response:{}},{type:'response.completed',response:{status:'failed'}},
  ]){
    const o=createRequestObserver('m','unknown',0);
    o.response({status:201,headers:{}});
    o.sse(JSON.stringify(frame));
    const record=o.finish({stopReason:'error'},10);
    assert.equal(record.status,201);
    assert.equal(record.inStreamFailure,true,JSON.stringify(frame));
    assert.equal(Object.hasOwn(record,'streamErrorCode'),false,JSON.stringify(frame));
    assert.equal(record.failedAttempts,1);
  }
});

test('ordinary or malformed frames and transport errors do not look like in-stream failures',()=>{
  const o=createRequestObserver('m','unknown',0);
  o.payload({});
  o.response({status:200,headers:{'content-type':'text/event-stream'}});
  for(const data of ['[DONE]',': comment','{"error":','{"error":null}','{"error":{}}','{"error":""}',
    '{"error":429}','{"choices":[{"delta":{"content":"bad_request"}}]}',
    '{"type":"response.completed","response":{"status":"completed"}}',
    '{"type":"response.output_text.delta","response":{"error":{"code":"bad_request"}}}'])o.sse(data);
  o.failedTransport();
  const record=o.finish({stopReason:'error',errorMessage:'bad_request'},10);
  assert.equal(record.status,200);
  assert.equal(record.failedAttempts,1);
  assert.equal(Object.hasOwn(record,'inStreamFailure'),false);
  assert.equal(Object.hasOwn(record,'streamErrorCode'),false);
});

test('stream failure is final-attempt evidence and is shown only for an SDK error after a successful HTTP response',()=>{
  const frame='{"error":{"code":"bad_request","status":400}}';
  for(const stopReason of ['stop','aborted'] as const){
    const o=createRequestObserver('m','unknown',0);
    o.payload({});o.response({status:200,headers:{}});o.sse(frame);
    const record=o.finish({stopReason},10);
    assert.equal(record.outcome,stopReason);
    assert.equal(record.failedAttempts,stopReason==='aborted'?1:undefined);
    assert.equal(Object.hasOwn(record,'inStreamFailure'),false);
    assert.equal(Object.hasOwn(record,'streamErrorCode'),false);
  }
  for(const reset of ['discarded','payload','response'] as const){
    const o=createRequestObserver('m','unknown',0);
    o.payload({});o.response({status:200,headers:{}});o.sse(frame);
    if(reset==='discarded')o.discarded({usage:{totalTokens:5}},'provider-error');
    else if(reset==='payload')o.payload({});
    else o.response({status:202,headers:{}});
    const record=o.finish({stopReason:'error'},10);
    assert.equal(Object.hasOwn(record,'inStreamFailure'),false,reset);
    assert.equal(Object.hasOwn(record,'streamErrorCode'),false,reset);
    if(reset==='discarded'){
      assert.equal(record.discardedAttempts?.tokens,5);
      assert.equal(record.failedAttempts,1);
      o.payload({});o.response({status:200,headers:{}});
      const success=o.finish({stopReason:'stop'},11);
      assert.equal(success.outcome,'stop');
      assert.equal(success.failedAttempts,1);
      assert.equal(success.inStreamFailure,undefined);
      assert.equal(success.streamErrorCode,undefined);
    }
  }
  for(const [status,sawErrorFrame,inspect,wantStatus,wantStream] of [
    [undefined,true,true,undefined,true],
    [undefined,false,true,400,undefined],
    [503,true,true,503,undefined],
    [200,true,false,400,undefined],
  ] as const){
    const o=createRequestObserver('m','unknown',0,[],inspect);
    if(status!==undefined)o.response({status,headers:{}});
    if(sawErrorFrame)o.sse(frame);
    const record=o.finish({stopReason:'error',errorStatus:400},10);
    assert.equal(record.status,wantStatus);
    assert.equal(record.inStreamFailure,wantStream);
    assert.equal(record.streamErrorCode,wantStream?'bad_request':undefined);
    if(wantStream)assert.equal(record.failedAttempts,1);
  }
});

test('model rejection requires an exact stream code and unambiguous numeric 400 on the same failure',()=>{
  const code='model_not_supported';
  const cases:[string,unknown,boolean,string?][]=[
    ['Chat',{error:{code,status:400}},true],
    ['Responses failure',{type:'response.failed',response:{error:{code,status_code:400}}},true],
    ['Responses fallback',{type:'response.completed',response:{status:'failed',last_error:{code,status:400}}},true],
    ['flat Responses error',{type:'error',code,status_code:400},true],
    ['outer Responses status',{type:'error',error:{code},status_code:400},true],
    ['406',{error:{code,status:406}},false],
    ['string status',{error:{code,status:'400'}},false],
    ['missing status',{error:{code}},false],
    ['conflicting nested statuses',{error:{code,status:400,status_code:406}},false],
    ['conflicting outer status',{type:'error',error:{code,status:406},status_code:400},false],
    ['conflicting nested status',{type:'error',error:{code,status:400},status_code:406},false],
    ['event name alone does not establish the outer JSON form',{error:{code},status_code:400},false,'error'],
    ['code and status split across errors',{type:'response.failed',response:{error:{code},last_error:{status:400}}},false],
    ['outer code is not proof for a nested error',{type:'error',code,error:{status:400}},false],
  ];
  for(const [name,frame,verified,event] of cases){
    const o=createRequestObserver('m','unknown',0);
    o.payload({});o.response({status:200,headers:{}});o.sse(JSON.stringify(frame),event);
    const result=o.finish({stopReason:'error',errorStatus:400,errorMessage:'PRIVATE'},10);
    assert.equal(result.status,200,name);
    assert.equal(result.streamErrorCode,code,name);
    assert.equal(result.inStreamFailure,true,name);
    assert.equal(result.gatewayErrorCode,verified?code:undefined,name);
    assert.doesNotMatch(JSON.stringify(result),/PRIVATE/,name);
  }
});

test('model rejection proof belongs to the final failed attempt, not a host status or earlier response',()=>{
  const frame='{"error":{"code":"model_not_supported","status":400}}';
  for(const via of ['http','sse'] as const){
    const proved=(inspect=true)=>{
      const o=createRequestObserver('m','unknown',0,[],inspect);
      o.payload({});
      if(via==='http'){o.failedResponse(400);o.noteModelUnavailable();}
      else{o.response({status:200,headers:{}});o.sse(frame);}
      return o;
    };
    const o=proved();
    assert.equal(o.finish({stopReason:'error'},10).gatewayErrorCode,'model_not_supported',via);
    for(const stopReason of ['stop','aborted'])assert.equal(o.finish({stopReason},10).gatewayErrorCode,undefined,`${via} ${stopReason}`);
    for(const reset of ['payload','response','discarded']){
      const o=proved();
      if(reset==='payload')o.payload({});
      else if(reset==='response')o.response({status:200,headers:{}});
      else o.discarded({},'provider-error');
      assert.equal(o.finish({stopReason:'error',errorStatus:400},10).gatewayErrorCode,undefined,`${via} ${reset}`);
    }
    assert.equal(proved(false).finish({stopReason:'error',errorStatus:400},10).gatewayErrorCode,undefined,via);
  }
  const o=createRequestObserver('m','unknown',0);
  o.payload({});o.failedResponse(400);
  assert.equal(o.finish({stopReason:'error',errorStatus:400},10).gatewayErrorCode,undefined,'HTTP 400 alone is not proof');
  o.noteModelUnavailable();o.failedResponse(406);
  assert.equal(o.finish({stopReason:'error',errorStatus:406},10).gatewayErrorCode,undefined,'HTTP proof cannot survive a conflicting status');
  o.noteModelUnavailable();
  assert.equal(o.finish({stopReason:'error',errorStatus:406},10).gatewayErrorCode,undefined,'HTTP 406 cannot establish the rejection');
  o.failedResponse(503);o.sse(frame);
  assert.equal(o.finish({stopReason:'error'},10).gatewayErrorCode,undefined,'HTTP status conflicts with SSE evidence');
  o.payload({});o.response({status:200,headers:{}});
  o.sse('{"error":{"code":"model_not_supported","status":406}}');
  o.sse('{"error":{"code":"bad_request","status":400}}');
  assert.equal(o.finish({stopReason:'error'},10).gatewayErrorCode,undefined,'evidence from separate frames cannot combine');
});

test('prompt trimming is independent of compression and belongs only to the response that disclosed it',()=>{
  const marker='X-OmniRoute-Prompt-Compacted';
  for(const content of ['application/json','text/event-stream']){
    const o=createRequestObserver('combo/fixture','estimated',0);
    o.response({status:200,headers:{[marker]:'true','content-type':content,'x-omniroute-compression':'off; source=off'}});
    const first=o.finish({stopReason:'stop'},80);
    assert.equal(first.promptCompacted,true);
    assert.equal(first.compression?.mode,'off');
    o.discarded({usage:{totalTokens:30}},'provider-error');
    o.payload({});
    o.response({status:200,headers:{}});
    assert.equal(o.finish({stopReason:'stop'},90).promptCompacted,undefined);
  }
  for(const [headers,status,inspect] of [
    [{[marker]:'false'},200,true],[{[marker]:'true, true'},200,true],
    [{[marker]:'private-content',[marker.toLowerCase()]:'true'},200,true],
    [{[marker]:'true'},403,true],[{[marker]:'true'},200,false],
  ] as const){
    const o=createRequestObserver('combo',undefined,0,[],inspect);
    o.response({status,headers});
    const row=o.finish({stopReason:'error'},80);
    assert.equal(row.promptCompacted,undefined);
    assert.doesNotMatch(JSON.stringify(row),/private-content/);
  }
});

test('relay interruptions disclose only the final allowlisted code, not the error or partial output',()=>{
  for(const code of ['upstream_http2_stream_error','upstream_stream_truncated','upstream_stream_truncated private']){
    const o=createRequestObserver('combo',undefined,0);
    o.response({status:200,headers:{}});
    o.sse(JSON.stringify({type:'error',error:{code,message:'private diagnostic'}}));
    const row=o.finish({stopReason:'error'},30);
    assert.equal(row.inStreamFailure,true);
    assert.equal(row.streamErrorCode,code.endsWith('private')?undefined:code);
    assert.doesNotMatch(JSON.stringify(row),/private/);
    o.payload({});
    o.response({status:200,headers:{}});
    assert.equal(o.finish({stopReason:'stop'},40).streamErrorCode,undefined);
  }
});

test('final gateway routing and compression evidence contains only bounded aggregates and public routes',()=>{
  const o=createRequestObserver('combo/fixture','estimated',0,['private-model'],true,128000);
  o.payload({temperature:0,reasoning:{summary:'concise'}});
  o.compressionRequest('EnGiNe: RTK');
  o.response({status:200,headers:{
    'x-omniroute-account-fallbacks':'3','x-omniroute-account-fallback-reasons':'http_429,capacity,http_429,private-connection',
    'x-omniroute-selected-connection-id':'private-connection','x-omniroute-selected-connection-plan':'private-plan',
    'x-omniroute-routing-wait-ms':'27','x-omniroute-same-account-retries':'1',
    'x-omniroute-emergency-fallback':'from=cx/requested; to=example/served','x-omniroute-context-window':'32768',
    'x-omniroute-compression':'stacked; source=active-profile; tokens=500->320; rules: private-rulex2; tokens=999->1',
  }});
  o.sse('{"type":"response.reasoning_summary_text.delta","delta":"private-summary"}');
  const r=o.finish({stopReason:'length'},80);
  assert.equal(r.accountFallbacks,3);
  assert.deepEqual(r.accountFallbackReasons,{http_429:2,capacity:1});
  assert.equal(r.sameAccountRetries,1);assert.equal(r.routingWaitMs,27);
  assert.deepEqual(r.emergencyFallback,{from:'cx/requested',to:'example/served'});
  assert.equal(r.contextWindow,32768);assert.equal(r.contextWindowBelowRequested,true);
  assert.equal(r.requestedCompression,'engine:rtk');
  assert.deepEqual(r.compression,{mode:'stacked',source:'active-profile',beforeTokens:500,afterTokens:320});
  assert.deepEqual(r.requestedReasoning,{summary:'concise'});assert.equal(r.reasoningSummaryObserved,true);
  assert.doesNotMatch(JSON.stringify(r),/private-/);
  o.payload({});
  o.response({status:200,headers:{
    'x-omniroute-account-fallbacks':'1000001','x-omniroute-routing-wait-ms':'-2','x-omniroute-same-account-retries':'1e2',
    'x-omniroute-emergency-fallback':'from=cx/requested; to=private-model',
    'x-omniroute-context-window':'9007199254740992','x-omniroute-compression':'custom-rule; source=private-source',
  }});
  const next=o.finish({stopReason:'stop'},90);
  for(const field of ['accountFallbacks','accountFallbackReasons','sameAccountRetries','routingWaitMs','emergencyFallback','contextWindow',
    'contextWindowBelowRequested','requestedCompression','compression','reasoningSummaryObserved'] as const)assert.equal(next[field],undefined,field);
});

test('compression inspection distinguishes an absent header, unknown directives and credential echoes',()=>{
  const o=createRequestObserver('fixture','estimated',0,['engine:rtk']);
  for(const [header,expected] of [[null,'inherit'],['inherit','other'],['private-profile','other'],
    ['engine:rtk','other'],['EnGiNe: RTK','other'],['allow-lossy','allow-lossy']] as const){
    o.payload({});
    o.compressionRequest(header);
    const r=o.finish({stopReason:'stop'},1);
    assert.equal(r.requestedCompression,expected);
    assert.doesNotMatch(JSON.stringify(r),/private-profile|engine:rtk/);
  }
  o.discarded({usage:{totalTokens:1}},'provider-error');
  assert.equal(Object.hasOwn(o.finish({stopReason:'error'},2),'requestedCompression'),false);
});

test('cache outcomes distinguish request exclusions and unknowns from an observed miss',()=>{
  const o=createRequestObserver('m','estimated',0);
  const live={'x-omniroute-cache':'MISS','x-omniroute-cache-hit':'false'};
  for(const [body,bypass,headers,expected] of [
    [{temperature:0},undefined,live,'miss'],
    [{temperature:0},true,live,'bypass'],
    [{temperature:0.2},undefined,live,'ineligible'],
    [{},undefined,live,'ineligible'],
    [undefined,undefined,live,'unknown'],
    [{temperature:0},undefined,{'x-omniroute-cache-hit':'false'},'unknown'],
    [{temperature:0.2},true,{'x-omniroute-cache':'HIT','x-omniroute-cache-hit':'true'},'hit'],
  ] as const){
    o.payload(body,undefined,bypass);o.response({status:200,headers:{...headers}});
    assert.equal(o.finish({stopReason:'stop'},10).cacheStatus,expected);
  }
});

test('gateway token headers are bounded per-attempt hints, never a replacement for body usage',()=>{
  const o=createRequestObserver('m','unknown',0);
  o.response({status:200,headers:{'X-OmniRoute-Tokens-In':'32','X-OmniRoute-Tokens-Out':'0','X-OmniRoute-Response-Cost':'0.1234'}});
  const row=o.finish({stopReason:'stop',usage:{input:9,output:2,totalTokens:11}},10);
  assert.deepEqual(row.gatewayTokenHeaders,{input:32,output:0});
  assert.equal(row.tokens?.input,9);assert.equal(row.tokens?.output,2);assert.equal(row.tokens?.total,11);
  assert.equal(row.cost.source,'unknown');assert.equal(row.reportedUsd,undefined);
  o.response({status:200,headers:{'content-type':'text/event-stream','x-omniroute-tokens-in':'0','x-omniroute-tokens-out':'8'}});
  const partial=o.finish({stopReason:'error'},20,null);
  assert.deepEqual(partial.gatewayTokenHeaders,{output:8});assert.equal(partial.tokens,undefined);
  for(const value of ['0.1','-1','1e4','12, 34','9007199254740992','private-header']){
    o.response({status:200,headers:{'x-omniroute-tokens-in':value,'x-omniroute-tokens-out':value}});
    assert.equal(o.finish({},30).gatewayTokenHeaders,undefined);
  }
  o.response({status:200,headers:{'x-omniroute-tokens-in':'123'}});
  o.payload({});assert.equal(o.finish({stopReason:'aborted'},50).gatewayTokenHeaders,undefined);
  const off=createRequestObserver('m','unknown',0,[],false);
  off.response({status:200,headers:{'x-omniroute-tokens-in':'123'}});
  assert.equal(off.finish({},20).gatewayTokenHeaders,undefined);
});

test('wire token sources follow cumulative counters without retaining methods or weakening cost evidence',()=>{
  const o=createRequestObserver('m','unknown',0);
  o.payload({});
  o.response({status:200,headers:{}});
  o.sse(JSON.stringify({usage:{prompt_tokens:12,completion_tokens:10,prompt_tokens_details:{cached_tokens:0,cache_creation_tokens:0},
    estimated:true,usage_evidence:{input:{source:'reported'},output:{source:'estimated',method:'PRIVATE METHOD'},
      cacheRead:{source:'reported'},cacheCreation:{source:'unknown'}},cost:0.001}}));
  assert.deepEqual(o.finish({},1).tokenSources,{input:'reported',output:'estimated',cacheRead:'reported',cacheWrite:'unknown'});
  o.sse('{"usage":{"cost_in_usd_ticks":10000000}}');
  o.sse('{"usage":{"completion_tokens":5,"usage_evidence":{"output":{"source":"reported"}}}}');
  const latest=o.finish({},2);
  assert.deepEqual(latest.tokenSources,{input:'reported',output:'reported',cacheRead:'reported',cacheWrite:'unknown'});
  assert.deepEqual(latest.cost,{source:'reported',usd:0.001});
  assert.doesNotMatch(JSON.stringify(latest),/PRIVATE METHOD|usage_evidence/);
  o.sse('{"usage":{"prompt_tokens":12,"estimated":true,"usage_evidence":{"input":{"source":"PRIVATE"}}}}');
  assert.equal(o.finish({},3).tokenSources?.input,'unknown');
  o.sse('{"usage":{"prompt_tokens":14}}');
  assert.deepEqual(o.finish({},4).tokenSources,{output:'reported',cacheRead:'reported',cacheWrite:'unknown'});
  o.sse('{"usage":{"prompt_tokens":"private number","usage_evidence":{"input":{"source":"reported"}}}}');
  const invalid=o.finish({},5);
  assert.equal(invalid.tokenSources?.input,'unknown');
  assert.doesNotMatch(JSON.stringify(invalid),/private number/);
  o.discarded({usage:{totalTokens:19}},'provider-error');
  o.payload({});
  o.response({status:200,headers:{}});
  o.sse('{"usage":{"prompt_tokens":2,"completion_tokens":1,"estimated":true}}');
  assert.deepEqual(o.finish({},10).tokenSources,{input:'estimated',output:'estimated'});
});

test('sparse native usage keeps prior sources and does not promote provisional charges',()=>{
  const o=createRequestObserver('m','unknown',0);
  o.response({status:200,headers:{}});
  o.sse('{"type":"message_start","message":{"usage":{"input_tokens":7,"usage_evidence":{"input":{"source":"reported"}}}}}');
  o.sse('{"type":"message_delta","usage":{"output_tokens":1,"usage_evidence":{"output":{"source":"reported"},"input":{"source":"unknown"}}}}');
  assert.deepEqual(o.finish({},1).tokenSources,{input:'reported',output:'reported'});
  o.payload({});
  o.response({status:200,headers:{}});
  o.sse('{"type":"response.in_progress","response":{"usage":{"input_tokens":8,"usage_evidence":{"input":{"source":"reported"}},"cost":3}}}');
  o.sse('{"type":"response.completed","response":{"usage":{"output_tokens":4,"usage_evidence":{"output":{"source":"estimated"}}}}}');
  const final=o.finish({},2);
  assert.deepEqual(final.tokenSources,{input:'reported',output:'estimated'});
  assert.deepEqual(final.cost,{source:'unknown'});
});

test('route provenance and replay markers are bounded to the final response',()=>{
  const o=createRequestObserver('combo','unknown',0,['private-fixture-key']);
  o.response({status:200,headers:{'x-omniroute-provider':'gateway','x-omniroute-model':'served','x-omniroute-idempotent':'true'}});
  o.sse('{"provider":"body","model":"combo","usage":{"cost":0.2}}');
  const replay=o.finish({},1);
  assert.equal(replay.providerSource,'header');
  assert.equal(replay.upstreamProvider,'gateway');
  assert.equal(replay.servedModel,'served');
  assert.equal(replay.responseModel,'combo');
  assert.equal(replay.idempotentReplay,true);
  assert.notEqual(replay.cacheHit,true);
  assert.deepEqual(replay.cost,{source:'reported',usd:0.2});
  o.payload({});
  o.response({status:200,headers:{'x-omniroute-provider':'private-fixture-key','x-omniroute-idempotent':'true, true'}});
  o.sse('{"type":"message_start","message":{"provider":"body","model":"body-model"}}');
  const body=o.finish({},2);
  assert.equal(body.servedModel,undefined);
  assert.equal(body.providerSource,'response');
  assert.equal(body.upstreamProvider,'body');
  assert.equal(body.responseModel,'body-model');
  assert.equal(body.idempotentReplay,undefined);
  assert.doesNotMatch(JSON.stringify(body),/private-fixture-key/);
});

test('zero streaming placeholders are omitted without hiding measured latency or semantic hit savings',()=>{
  const o=createRequestObserver('m','estimated',0);
  const common={'content-type':'text/event-stream','x-omniroute-response-cost':'0.0000000000'};
  o.response({status:200,headers:{...common,'x-omniroute-cache':'MISS','x-omniroute-latency-ms':'0',
    'x-omniroute-decision':'strategy=single; provider=example; latency_ms=0'}});
  o.sse('{"usage":{"cost":0.125}}');
  const live=o.finish({stopReason:'stop'},10);
  assert.equal(live.gatewayCostHeaderUsd,undefined);assert.equal(live.gatewayLatencyMs,undefined);
  assert.equal(live.routingDecision,'strategy=single; provider=example');assert.equal(live.reportedUsd,0.125);
  o.response({status:200,headers:{...common,'x-omniroute-cache':'HIT','x-omniroute-cache-latency':'synthetic',
    'x-omniroute-cache-similarity':'0.9810','x-omniroute-savings-tokens':'200','x-omniroute-latency-ms':'0',
    'x-omniroute-cost-saved':'0.25'}});
  o.sse('{"usage":{"cost":2}}');
  const hit=o.finish({stopReason:'stop'},10);
  assert.equal(hit.gatewayLatencyMs,0);assert.equal(hit.gatewayCostHeaderUsd,0);assert.equal(hit.reportedUsd,0);
  assert.equal(hit.cacheSimilarity,.981);assert.equal(hit.cacheSavedTokens,200);
  assert.equal(hit.cacheSyntheticLatency,true);assert.equal(hit.costSavedUsd,.25);
  o.response({status:200,headers:{...common,'x-omniroute-latency-ms':'14','x-omniroute-cache-similarity':'0.5'}});
  const uncached=o.finish({stopReason:'stop'},25);
  assert.equal(uncached.gatewayLatencyMs,14);assert.equal(uncached.cacheSimilarity,undefined);
});

test('SSE keepalive header flush records headersDeferredByKeepalive and explains route deferral',async()=>{
  const {explainRequest}=await import('../src/request-tools.ts');
  const {routeLabel}=await import('../src/telemetry.ts');
  // 1) /responses keepalive with middleware-only x-omniroute-route-class header (live v3.8.56 behavior)
  const o=createRequestObserver('cx/gpt-6.2-sol','estimated',0);
  o.response({status:200,headers:{'content-type':'text/event-stream','x-request-id':'req-uuid','x-omniroute-route-class':'CLIENT_API'}});
  o.sse(JSON.stringify({type:'response.in_progress',response:{id:'resp_keepalive_omniroute_123'}}));
  o.sse(JSON.stringify({type:'response.completed',response:{id:'resp_real',model:'cx/gpt-6.2-sol',usage:{input_tokens:10,output_tokens:5}}}));
  const respRecord=o.finish({stopReason:'stop'},1500);
  assert.equal(respRecord.headersDeferredByKeepalive,true);
  const explained=explainRequest(respRecord,routeLabel);
  assert.ok(explained.route.some(([,v])=>/SSE keepalive.*headers deferred/i.test(v)));

  // 2) /chat/completions empty first chunk with x-omniroute-route-class header + trailing metadata
  const validDrillHandle=`v1.${'A'.repeat(43)}`;
  const o2=createRequestObserver('zai/glm-5.3-flash','estimated',0);
  o2.response({status:200,headers:{'content-type':'text/event-stream','x-omniroute-route-class':'CLIENT_API'}});
  o2.sse(JSON.stringify({id:'chatcmpl-1',object:'chat.completion.chunk',model:'',choices:[{index:0,delta:{},finish_reason:null}]}));
  o2.sse(JSON.stringify({id:'chatcmpl-1',object:'chat.completion.chunk',model:'glm-5.3-flash',choices:[{index:0,delta:{content:'ok'},finish_reason:'stop'}],
    omniroute:{tokens_per_second:42.5,connection_plan:'Pro',progress:'100%',combo_trace:'primary->ok',modality_bridge:'video->frames',video_drilldown:validDrillHandle}}));
  const chatRecord=o2.finish({stopReason:'stop'},1200);
  assert.equal(chatRecord.headersDeferredByKeepalive,true);
  assert.equal(chatRecord.tokensPerSecond,42.5);
  assert.equal(chatRecord.selectedConnectionPlan,'Pro');
  assert.equal(chatRecord.gatewayProgress,'100%');
  assert.equal(chatRecord.comboTrace,'primary->ok');
  assert.equal(chatRecord.modalityBridge,'video->frames');
  assert.equal(chatRecord.videoDrilldown,validDrillHandle);

  // 3) Anthropic /messages ping first-frame keepalive and SSE comment keepalive with x-omniroute-route-class
  const o3=createRequestObserver('cc/claude-haiku-5-5','estimated',0);
  o3.response({status:200,headers:{'content-type':'text/event-stream','x-omniroute-route-class':'CLIENT_API'}});
  o3.sse(JSON.stringify({type:'ping'}),'ping');
  o3.sse(JSON.stringify({type:'message_start',message:{id:'msg_1',model:'claude-haiku-5-5',usage:{input_tokens:10}}}));
  assert.equal(o3.finish({stopReason:'stop'},1600).headersDeferredByKeepalive,true);

  const o4=createRequestObserver('cc/claude-haiku-5-5','estimated',0);
  o4.response({status:200,headers:{'content-type':'text/event-stream','x-omniroute-route-class':'CLIENT_API'}});
  o4.sse('keepalive','comment');
  o4.sse(JSON.stringify({type:'message_start',message:{id:'msg_2',model:'claude-haiku-5-5',usage:{input_tokens:10}}}));
  assert.equal(o4.finish({stopReason:'stop'},1600).headersDeferredByKeepalive,true);
});

test('adaptive Claude with thinking disabled/absent does not record preparedReasoning effort',()=>{
  const o=createRequestObserver('cc/claude-haiku-5-5','estimated',0);
  o.prepare({model:'cc/claude-haiku-5-5',output_config:{effort:'low'}});
  o.payload();
  assert.equal(o.finish({stopReason:'stop'},10).preparedReasoning,undefined);

  o.prepare({model:'cc/claude-haiku-5-5',thinking:{type:'disabled'},output_config:{effort:'low'}});
  o.payload();
  assert.deepEqual(o.finish({stopReason:'stop'},20).preparedReasoning,{mode:'disabled'});

  o.prepare({model:'cc/claude-sonnet-5-6',thinking:{type:'adaptive'},output_config:{effort:'high'}});
  o.payload();
  assert.deepEqual(o.finish({stopReason:'stop'},30).preparedReasoning,{mode:'adaptive',effort:'high'});
});

test('new OmniRoute 3.8.56 telemetry headers and background priority header are handled safely',()=>{
  const headers=buildRequestHeaders({stickySessions:false,bypassCache:false,bypassMemory:false,noLog:false},'sess-1',{},undefined,'background');
  assert.equal(headers['x-omniroute-priority'],'background');
  const hexHandle='0123456789abcdef'.repeat(4);
  const o=createRequestObserver('combo/a','estimated',0,['secret-token']);
  o.response({status:200,headers:{
    'x-omniroute-tokens-per-second':'88.25',
    'x-omniroute-selected-connection-plan':'Claude Max 20x',
    'x-omniroute-progress':'stage=2/3',
    'x-omniroute-combo-trace':'step1:skip,step2:ok',
    'x-omniroute-modality-bridge':'audio->transcript',
    'x-omniroute-video-drilldown':hexHandle,
  }});
  const r=o.finish({stopReason:'stop'},50);
  assert.equal(r.tokensPerSecond,88.25);
  assert.equal(r.selectedConnectionPlan,'Claude Max 20x');
  assert.equal(r.gatewayProgress,'stage=2/3');
  assert.equal(r.comboTrace,'step1:skip,step2:ok');
  assert.equal(r.modalityBridge,'audio->transcript');
  assert.equal(r.videoDrilldown,hexHandle);
});

test('X-OmniRoute-Version from middleware (PR #23818) does not suppress headersDeferredByKeepalive',()=>{
  for(const [label,frame,event] of [
    ['responses keepalive',JSON.stringify({type:'response.in_progress',response:{id:'resp_keepalive_omniroute_99'}}),undefined],
    ['chat empty chunk',JSON.stringify({id:'chatcmpl-1',object:'chat.completion.chunk',model:'',choices:[{index:0,delta:{},finish_reason:null}]}),undefined],
    ['anthropic ping',JSON.stringify({type:'ping'}),'ping'],
    ['sse comment','keepalive','comment'],
  ] as const){
    const o=createRequestObserver('cx/gpt-6.2-sol','estimated',0);
    o.response({status:200,headers:{
      'content-type':'text/event-stream',
      'x-omniroute-version':'3.8.56',
      'x-omniroute-route-class':'CLIENT_API',
    }});
    o.sse(frame,event);
    const r=o.finish({stopReason:'stop'},1200);
    assert.equal(r.headersDeferredByKeepalive,true,label);
    assert.equal(r.gatewayVersion,'3.8.56',label);
  }
  // A real route header alongside X-OmniRoute-Version still proves headers were not deferred.
  const normal=createRequestObserver('cx/gpt-6.2-sol','estimated',0);
  normal.response({status:200,headers:{
    'content-type':'text/event-stream',
    'x-omniroute-version':'3.8.56',
    'x-omniroute-route-class':'CLIENT_API',
    'x-omniroute-model':'cx/gpt-6.2-sol',
  }});
  normal.sse(JSON.stringify({type:'ping'}),'ping');
  const normalRecord=normal.finish({stopReason:'stop'},200);
  assert.equal(normalRecord.headersDeferredByKeepalive,undefined);
  assert.equal(normalRecord.gatewayVersion,'3.8.56');
});

test('connection plan allowlist accepts all 12 CODEX_PLAN_TIERS and rejects private labels',()=>{
  const validPlans=[
    'free','go','plus','pro','prolite','promax','team','chatgptteam','business','enterprise','edu','education',
    'ChatGPT Go','Codex ProLite','Codex ProMax','ChatGPT Team','Codex Edu','ChatGPT Education',
  ];
  for(const plan of validPlans){
    const o=createRequestObserver('cx/gpt-6.2-sol','estimated',0);
    o.response({status:200,headers:{'x-omniroute-selected-connection-plan':plan}});
    assert.equal(o.finish({stopReason:'stop'},10).selectedConnectionPlan,plan,plan);
  }
  for(const invalid of ['private-plan','secret-tier','org-internal-123']){
    const o=createRequestObserver('cx/gpt-6.2-sol','estimated',0);
    o.response({status:200,headers:{'x-omniroute-selected-connection-plan':invalid}});
    assert.equal(o.finish({stopReason:'stop'},10).selectedConnectionPlan,undefined,invalid);
  }
});

test('video drilldown accepts up to 4 comma-separated handles and modality bridge accepts multi-modality headers',()=>{
  const hexHandles=[
    'a'.repeat(64),'b'.repeat(64),'c'.repeat(64),'d'.repeat(64),
  ];
  const fourHex=hexHandles.join(',');
  assert.equal(fourHex.length,259);
  const v1Handles=[
    `v1.${'A'.repeat(43)}`,`v1.${'B'.repeat(43)}`,`v1.${'C'.repeat(43)}`,`v1.${'D'.repeat(43)}`,
  ];
  const longBridge=`video=${'provider/long-video-bridge-model-name-'.repeat(5)}; audio=${'provider/long-audio-bridge-model-name-'.repeat(5)}; image=${'provider/long-image-bridge-model-name-'.repeat(5)}`;
  assert.ok(longBridge.length>500 && longBridge.length<=768);

  const o=createRequestObserver('combo/multi','estimated',0,['secret-handle-token']);
  o.response({status:200,headers:{
    'x-omniroute-video-drilldown':fourHex,
    'x-omniroute-modality-bridge':longBridge,
  }});
  const r=o.finish({stopReason:'stop'},50);
  assert.equal(r.videoDrilldown,fourHex);
  assert.equal(r.modalityBridge,longBridge);

  const oV1=createRequestObserver('combo/multi','estimated',0);
  oV1.response({status:200,headers:{'x-omniroute-video-drilldown':v1Handles.join(', ')}});
  assert.equal(oV1.finish({stopReason:'stop'},50).videoDrilldown,v1Handles.join(','));

  // Trailing SSE modality_bridge also accepts > 120 chars.
  const oSse=createRequestObserver('combo/multi','estimated',0);
  oSse.response({status:200,headers:{'content-type':'text/event-stream','x-omniroute-route-class':'CLIENT_API'}});
  oSse.sse(JSON.stringify({id:'c1',object:'chat.completion.chunk',model:'m',choices:[],omniroute:{modality_bridge:longBridge,video_drilldown:fourHex}}));
  const sseRecord=oSse.finish({stopReason:'stop'},60);
  assert.equal(sseRecord.modalityBridge,longBridge);
  assert.equal(sseRecord.videoDrilldown,fourHex);

  // Reject >4 handles, non-canonical handles, empty tokens, invalid characters, secrets, and oversized bridge headers.
  for(const bad of [
    'vb_handle_1',
    'vb_12345',
    'v1.short',
    'A'.repeat(64),
    [...hexHandles,'e'.repeat(64)].join(','),
    `${hexHandles[0]},,${hexHandles[1]}`,
    `,${hexHandles[0]}`,
    `${hexHandles[0]},`,
    `${hexHandles[0]},bad handle`,
    `${hexHandles[0]},secret-handle-token`,
  ]){
    const b=createRequestObserver('combo/multi','estimated',0,['secret-handle-token']);
    b.response({status:200,headers:{'x-omniroute-video-drilldown':bad}});
    assert.equal(b.finish({stopReason:'stop'},10).videoDrilldown,undefined,bad);
  }
  const tooLongBridge='x'.repeat(769);
  const b2=createRequestObserver('combo/multi','estimated',0);
  b2.response({status:200,headers:{'x-omniroute-modality-bridge':tooLongBridge}});
  assert.equal(b2.finish({stopReason:'stop'},10).modalityBridge,undefined);
});

test('observer captures subscription_sharing_usage_limit_exceeded stream error and between_tools reasoning mode',()=>{
  for(const frame of [
    {error:{type:'rate_limit_error',code:'subscription_sharing_usage_limit_exceeded',message:'PRIVATE quota detail'}},
    {type:'response.failed',response:{status:'failed',error:{type:'rate_limit_error',code:'subscription_sharing_usage_limit_exceeded'}}},
    {type:'error',error:{type:'rate_limit_error',code:'subscription_sharing_usage_limit_exceeded'}},
  ]){
    const o=createRequestObserver('codex/gpt-5.4','estimated',0);
    o.response({status:200,headers:{}});
    o.sse(JSON.stringify(frame));
    const r=o.finish({stopReason:'error'},15);
    assert.equal(r.inStreamFailure,true);
    assert.equal(r.streamErrorCode,'subscription_sharing_usage_limit_exceeded');
    assert.doesNotMatch(JSON.stringify(r),/PRIVATE/);
  }

  // Anthropic between_tools thinking mode (OMP supportsBetweenToolsThinking).
  const anthropic=createRequestObserver('cc/claude-sonnet-5-5','estimated',0);
  anthropic.payload({thinking:{type:'between_tools'},output_config:{effort:'high'}});
  anthropic.response({status:200,headers:{}});
  assert.deepEqual(anthropic.finish({stopReason:'stop'},10).requestedReasoning,{mode:'between_tools'});

  const explicit=createRequestObserver('cc/claude-sonnet-5-5','estimated',0);
  explicit.payload({reasoning:{mode:'between_tools',effort:'low'}});
  explicit.response({status:200,headers:{}});
  assert.deepEqual(explicit.finish({stopReason:'stop'},10).requestedReasoning,{mode:'between_tools',effort:'low'});
});

test('observer records model_shutdown (410) and model_not_found (404) rejections on matching HTTP or SSE status only',()=>{
  for(const [code,status,wrongStatus] of [
    ['model_shutdown',410,404],
    ['model_not_found',404,410],
  ] as const){
    const httpObs=createRequestObserver('retired/model','unknown',0);
    httpObs.payload({});
    httpObs.failedResponse(status);
    httpObs.noteModelUnavailable(code);
    assert.equal(httpObs.modelUnavailable,true,code);
    assert.equal(httpObs.modelRejectionCode,code,code);
    assert.equal(httpObs.finish({stopReason:'error'},10).gatewayErrorCode,code,code);

    // Mismatched status must not record the rejection.
    const wrongObs=createRequestObserver('retired/model','unknown',0);
    wrongObs.payload({});
    wrongObs.failedResponse(wrongStatus);
    wrongObs.noteModelUnavailable(code);
    assert.equal(wrongObs.modelUnavailable,false,`wrong status for ${code}`);
    assert.equal(wrongObs.modelRejectionCode,undefined,`wrong status for ${code}`);
    assert.equal(wrongObs.finish({stopReason:'error'},10).gatewayErrorCode,undefined,`wrong status for ${code}`);

    // Matching in-stream SSE failure records both streamErrorCode and gatewayErrorCode.
    const sseObs=createRequestObserver('retired/model','unknown',0);
    sseObs.payload({});
    sseObs.response({status:200,headers:{}});
    sseObs.sse(JSON.stringify({error:{code,status}}));
    const rec=sseObs.finish({stopReason:'error'},10);
    assert.equal(rec.inStreamFailure,true,code);
    assert.equal(rec.streamErrorCode,code,code);
    assert.equal(rec.gatewayErrorCode,code,code);
  }
});

test('dropped-field evidence includes stream_options, cache_control, and cache_control.ttl (PR #23941)',()=>{
  const o=createRequestObserver('combo/prompt','estimated',0);
  o.response({status:200,headers:{[dropHeader]:'stream_options, cache_control, cache_control.ttl, unknown_private_field'}});
  const record=o.finish({stopReason:'stop'},10);
  assert.deepEqual(record.droppedFields,{names:['stream_options','cache_control','cache_control.ttl'],omitted:1});
  assert.doesNotMatch(JSON.stringify(record),/unknown_private_field/);
});

test('dropped-field evidence names the schema downgrade but withholds arbitrary response_format paths',()=>{
  const observe=(value:string)=>{
    const o=createRequestObserver('combo/prompt','estimated',0);
    o.response({status:200,headers:{[dropHeader]:value}});
    return o.finish({stopReason:'stop'},10);
  };
  assert.deepEqual(observe('response_format.json_schema, reasoning').droppedFields,
    {names:['response_format.json_schema','reasoning'],omitted:0});
  const record=observe('response_format.json_schema.schema, response_format.foo');
  assert.deepEqual(record.droppedFields,{names:[],omitted:2});
  assert.doesNotMatch(JSON.stringify(record),/json_schema\.schema|response_format\.foo/);
});

test('compression echo accepts default, safe, allow-lossy, and all engine:<id> modes from request-header',()=>{
  const echoedModes=['default','safe','allow-lossy',...compressionEngines.map(engine=>`engine:${engine}`)] as const;
  for(const mode of echoedModes){
    const o=createRequestObserver('combo/compress','estimated',0);
    o.response({status:200,headers:{'x-omniroute-compression':`${mode}; source=request-header`}});
    assert.deepEqual(o.finish({stopReason:'stop'},10).compression,{mode,source:'request-header'},mode);
  }
  const withTokens=createRequestObserver('combo/compress','estimated',0);
  withTokens.response({status:200,headers:{'x-omniroute-compression':'engine:rtk; source=request-header; tokens=800->420; rules: private-rule'}});
  const rec=withTokens.finish({stopReason:'stop'},10);
  assert.deepEqual(rec.compression,{mode:'engine:rtk',source:'request-header',beforeTokens:800,afterTokens:420});
  assert.doesNotMatch(JSON.stringify(rec),/private-rule/);

  for(const invalid of [
    'engine:unknown-engine; source=request-header',
    'engine:RTK; source=request-header',
    'engine:; source=request-header',
    'inherit; source=request-header',
    'safe; source=private-source',
  ]){
    const o=createRequestObserver('combo/compress','estimated',0);
    o.response({status:200,headers:{'x-omniroute-compression':invalid}});
    assert.equal(o.finish({stopReason:'stop'},10).compression,undefined,invalid);
  }
});

test('X-OmniRoute-Dropped-Upstream-Headers parses bounded integer 1..1000 and resets per attempt',()=>{
  const header='X-OmniRoute-Dropped-Upstream-Headers';
  for(const [raw,expected] of [['1',1],['7',7],['1000',1000]] as const){
    const o=createRequestObserver('combo/hdrs','estimated',0);
    o.response({status:200,headers:{[header]:raw}});
    assert.equal(o.finish({stopReason:'stop'},10).droppedUpstreamHeaders,expected,raw);
  }
  for(const invalid of [undefined,'','0','-1','1001','1.5','2, 3','abc','private-secret']){
    const o=createRequestObserver('combo/hdrs','estimated',0);
    o.response({status:200,headers:invalid===undefined?{}:{[header]:invalid}});
    const r=o.finish({stopReason:'stop'},10);
    assert.equal(r.droppedUpstreamHeaders,undefined,String(invalid));
    assert.doesNotMatch(JSON.stringify(r),/private-secret/);
  }
  const lifecycle=createRequestObserver('combo/hdrs','estimated',0);
  lifecycle.response({status:200,headers:{[header]:'4'}});
  assert.equal(lifecycle.finish({stopReason:'stop'},10).droppedUpstreamHeaders,4);
  lifecycle.discarded({},'provider-error');
  assert.equal(lifecycle.finish({stopReason:'error'},11).droppedUpstreamHeaders,undefined);
  lifecycle.response({status:200,headers:{[header]:'2'}});
  lifecycle.payload({});
  assert.equal(lifecycle.finish({stopReason:'stop'},12).droppedUpstreamHeaders,undefined);
  lifecycle.failedResponse(502);
  lifecycle.failedRouting(new Headers({[header]:'5'}));
  assert.equal(lifecycle.finish({stopReason:'error'},13).droppedUpstreamHeaders,5);
  const disabled=createRequestObserver('combo/hdrs','estimated',0,[],false);
  disabled.response({status:200,headers:{[header]:'3'}});
  disabled.failedRouting(new Headers({[header]:'3'}));
  assert.equal(disabled.finish({stopReason:'stop'},10).droppedUpstreamHeaders,undefined);
});

test('exported CONNECTION_PLAN_PATTERN matches canonical plan labels and Claude OAuth rate_limit_tier slugs while rejecting arbitrary text',()=>{
  assert.equal(CONNECTION_PLAN_PATTERN.test('Claude Max 20x'),true);
  assert.equal(CONNECTION_PLAN_PATTERN.test('ChatGPT Go'),true);
  for(const slug of ['default_claude_max_20x','default_claude_max_5x','default_claude_pro','default_claude_ai','default_claude_team','default_claude_enterprise','claude_max_20x']){
    assert.equal(CONNECTION_PLAN_PATTERN.test(slug),true,slug);
  }
  assert.equal(CONNECTION_PLAN_PATTERN.test('private-org-plan'),false);
  assert.equal(CONNECTION_PLAN_PATTERN.test('default_claude_private_user'),false);
});

test('telemetry retains inline-tools latch, maxRetries dropped field, new 3.8.57 streamErrorCodes, 5 live unified Claude rate-limit headers, and scrubs oma_live_/olx_/acl-token',()=>{
  const o=createRequestObserver('cc/claude-haiku-5-5','estimated',0);
  o.latch({name:'inline-tools'});
  o.response({
    status:200,
    headers:{
      'x-omniroute-dropped-fields':'maxRetries, stream_options',
      'x-omniroute-selected-connection-plan':'default_claude_max_20x',
      'anthropic-ratelimit-unified-7d-surpassed-threshold':'0.75',
      'anthropic-ratelimit-unified-fallback-percentage':'0.5',
      'anthropic-ratelimit-unified-overage-disabled-reason':'org_level_disabled',
      'anthropic-ratelimit-unified-representative-claim':'seven_day',
      'anthropic-ratelimit-unified-upgrade-paths':'overage',
    },
  });
  const finished=o.finish({stopReason:'stop'},25);
  assert.equal(finished.providerLatches?.['inline-tools' as keyof NonNullable<typeof finished.providerLatches>],1);
  assert.deepEqual(finished.droppedFields,{names:['maxRetries','stream_options'],omitted:0});
  assert.equal(finished.selectedConnectionPlan,'default_claude_max_20x');
  assert.deepEqual(finished.rateLimits,{
    'anthropic-ratelimit-unified-7d-surpassed-threshold':'0.75',
    'anthropic-ratelimit-unified-fallback-percentage':'0.5',
    'anthropic-ratelimit-unified-overage-disabled-reason':'org_level_disabled',
    'anthropic-ratelimit-unified-representative-claim':'seven_day',
    'anthropic-ratelimit-unified-upgrade-paths':'overage',
  });

  for(const code of ['blocked_by_key_policy','no_eligible_targets','client_version_unsupported'] as const){
    const errObs=createRequestObserver('auto','variable',0);
    errObs.response({status:200,headers:{}});
    errObs.sse(JSON.stringify({error:{code,message:'PRIVATE'}}));
    assert.equal(errObs.finish({stopReason:'error'},10).streamErrorCode,code);
  }

  // redactText and routeLabel scrub oma_live_*, olx_*, and acl-token even without caller secrets.
  const scrubbed=redactText('leak oma_live_1234567890abcdef and olx_abcdef123456 and acl-token: secret_tok_99');
  assert.doesNotMatch(scrubbed,/oma_live_|olx_|secret_tok_99/);
  assert.equal(routeLabel('oma_live_1234567890abcdef'),undefined);
  assert.equal(routeLabel('vendor/olx_abcdef123456'),undefined);
});

test('readStreamFailure preserves all 7 OmniRoute 3.8.57 streamErrorCode values across SSE transports',()=>{
  const addedCodes=[
    'stream_early_eof',
    'invalid_sse_payload',
    'misalignment_policy_violation',
    'content_policy_violation',
    'provider_safety_rejection',
    'cyber_policy',
    'openrouter_prompt_injection_block',
  ] as const;
  for(const code of addedCodes){
    for(const frame of [
      {error:{code,message:'PRIVATE stream failure detail'}},
      {type:'response.failed',response:{status:'failed',error:{code,message:'PRIVATE responses detail'}}},
      {type:'error',error:{code,message:'PRIVATE anthropic detail'}},
    ]){
      const o=createRequestObserver('combo/safety','variable',100);
      o.response({status:200,headers:{}});
      o.sse(JSON.stringify(frame));
      const r=o.finish({stopReason:'error'},140);
      assert.equal(r.inStreamFailure,true,code);
      assert.equal(r.streamErrorCode,code,code);
      assert.doesNotMatch(JSON.stringify(r),/PRIVATE/);
    }
  }
});

test('failedRouting captures forwarded Claude unified rate-limit headers on HTTP 429 only, and response parses X-OmniRoute-Context-Remaining',()=>{
  const o429=createRequestObserver('claude/claude-opus-5-5','estimated',100);
  o429.failedResponse(429);
  o429.failedRouting(new Headers({
    'anthropic-ratelimit-unified-5h-status':'rejected',
    'anthropic-ratelimit-unified-5h-utilization':'1.0',
    'anthropic-ratelimit-unified-5h-reset':'1767139200',
  }));
  const r429=o429.finish({stopReason:'error'},120);
  assert.deepEqual(r429.rateLimits,{
    'anthropic-ratelimit-unified-5h-status':'rejected',
    'anthropic-ratelimit-unified-5h-utilization':'1.0',
    'anthropic-ratelimit-unified-5h-reset':'1767139200',
  });

  const o500=createRequestObserver('claude/claude-opus-5-5','estimated',100);
  o500.failedResponse(500);
  o500.failedRouting(new Headers({'anthropic-ratelimit-unified-5h-status':'rejected'}));
  assert.equal(o500.finish({stopReason:'error'},120).rateLimits,undefined);

  const oCtx=createRequestObserver('openai/gpt-6-luna','estimated',100);
  oCtx.response({status:200,headers:{'x-omniroute-context-window':'128000','x-omniroute-context-remaining':'0'}});
  const rCtx=oCtx.finish({stopReason:'stop'},130);
  assert.equal(rCtx.contextWindow,128000);
  assert.equal(rCtx.contextRemaining,0);
});

test('terminal Responses usage_metadata.amount sets reportedUsd unless cache-hit or higher-precedence cost is present',()=>{
  const o=createRequestObserver('openai/gpt-6-luna','estimated',100);
  o.response({status:200,headers:{}});
  o.sse(JSON.stringify({type:'response.completed',response:{usage:{currency:'USD',input_tokens:10,output_tokens:5},usage_metadata:{amount:'0.0012'}}}));
  const r=o.finish({stopReason:'stop'},140);
  assert.equal(r.reportedUsd,0.0012);
  assert.equal(r.reportedCostSource,'usage_metadata.amount');

  const hit=createRequestObserver('openai/gpt-6-luna','estimated',100);
  hit.response({status:200,headers:{'x-omniroute-cache':'HIT','x-omniroute-response-cost':'0'}});
  hit.sse(JSON.stringify({type:'response.completed',response:{usage:{currency:'USD',input_tokens:10,output_tokens:5},usage_metadata:{amount:'0.0012'}}}));
  const rHit=hit.finish({stopReason:'stop'},140);
  assert.equal(rHit.reportedUsd,0);
  assert.equal(rHit.reportedCostSource,'cache-hit');

  const nonUsd=createRequestObserver('openai/gpt-6-luna','estimated',100);
  nonUsd.response({status:200,headers:{}});
  nonUsd.sse(JSON.stringify({type:'response.completed',response:{usage:{currency:'EUR',input_tokens:10,output_tokens:5},usage_metadata:{amount:'0.0012'}}}));
  assert.equal(nonUsd.finish({stopReason:'stop'},140).reportedUsd,undefined);
});
