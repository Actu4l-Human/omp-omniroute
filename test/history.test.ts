import test from 'node:test';
import assert from 'node:assert/strict';
import {RequestHistory,summarizeRequests} from '../src/history.ts';
import {buildRequestHeaders,createRequestObserver} from '../src/telemetry.ts';

function request(id:string,outcome='stop',status=200) {
  const observer=createRequestObserver('vendor/model',undefined,0);
  observer.response({status,headers:{'x-omniroute-request-id':id}});
  return observer.finish({stopReason:outcome},10);
}

test('history keeps only a validated gateway count as fallback evidence',()=>{
  const history=new RequestHistory().bind('fixture','main');
  for(const value of ['2','0','1e2','-7','9007199254740992','2, 3']){
    const observer=createRequestObserver('combo',undefined,0);
    observer.response({status:200,headers:{'X-OmniRoute-Fallback-Attempts':value,'x-omniroute-model':'another-model'}});
    history.record(observer.finish({stopReason:'stop'},10));
    assert.equal(history.select('current')?.[0].fallbackAttempts,value==='2'?2:undefined);
  }
});

test('history preserves trim and one-hour evidence but summaries never attribute replayed work to a new request',()=>{
  const history=new RequestHistory().bind('fixture','main');
  const o=createRequestObserver('combo','estimated',0);
  for(const headers of [{},{'x-omniroute-idempotent':'true'},{'x-omniroute-cache':'HIT'}]){
    o.response({status:200,headers:{...headers,'x-omniroute-prompt-compacted':'true'}});
    o.sse('{"usage":{"cache_creation_input_tokens":200,"cost":0.25}}');
    history.record(o.finish({stopReason:'stop',usage:{cacheWrite:200,cttl:{ephemeral1h:120}}},20));
  }
  const rows=history.select('current')!;
  assert.equal(history.lastRequest?.promptCompacted,true);
  assert.equal(rows.at(-1)?.cacheWrite1hTokens,120);
  const {cache,delivered}=summarizeRequests(rows);
  assert.equal(cache.promptCompactions,1);
  assert.equal(cache.oneHourWriteObservations,1);
  assert.equal(cache.writeTokens,200);
  assert.equal(delivered.reported.usd,.25);
});

test('request history retains diagnostic token hints without counting a debit, estimate or cache credit',()=>{
  const history=new RequestHistory().bind('fixture','main');
  const observer=createRequestObserver('model','unknown',0);
  observer.response({status:200,headers:{'x-omniroute-tokens-in':'4000','x-omniroute-tokens-out':'12','x-omniroute-response-cost':'8.21'}});
  history.record(observer.finish({stopReason:'stop'},200));
  const rows=history.select('current')!;
  assert.deepEqual(rows[0].gatewayTokenHeaders,{input:4000,output:12});
  assert.equal(rows[0].tokens?.total,undefined);
  const summary=summarizeRequests(rows);
  assert.equal(summary.delivered.unknown,1);assert.equal(summary.delivered.reported.usd,undefined);
  assert.equal(summary.cache.savingsObservations,0);
});

test('latest, current and registry summaries only include dropped fields reported by each selected final response',()=>{
  const history=new RequestHistory();
  const parent=history.bind('fixture-parent','main');
  const child=history.bind('fixture-child','sub');
  const observe=(value:string)=>{
    const observer=createRequestObserver('combo',undefined,0);
    observer.response({status:200,headers:{'X-OmniRoute-Dropped-Fields':value}});
    return observer.finish({stopReason:'stop'},10);
  };
  parent.record(observe('messages.*.name, unknown_private, tools'));
  assert.deepEqual(parent.lastRequest?.droppedFields,{names:['messages.*.name','tools'],omitted:1});
  child.record(observe('reasoning, user'));
  parent.record(request('no-header'));
  assert.equal(parent.lastRequest?.droppedFields,undefined);
  assert.deepEqual(parent.select('current')?.map(row=>row.droppedFields),[undefined,{names:['messages.*.name','tools'],omitted:1}]);
  assert.deepEqual(summarizeRequests(parent.select('current')!).droppedFields,{responses:1,count:3,omitted:1});
  assert.deepEqual(summarizeRequests(parent.select('last 50')!).droppedFields,{responses:2,count:5,omitted:1});
  assert.equal(summarizeRequests(parent.select('last 1')!).droppedFields,undefined);
});

test('history evicts globally in completion order without evicting the active parent’s last request',()=>{
  const history=new RequestHistory();
  const parent=history.bind('parent','main');const child=history.bind('child','sub');
  parent.record(request('parent-first'));
  for(let i=1;i<=51;i++)child.record(request(`req-${i}`));
  const all=parent.select('last 50')!;
  assert.equal(all.length,50);assert.equal(all[0].requestId,'req-51');assert.equal(all.at(-1)?.requestId,'req-2');
  assert.equal(parent.lastRequest?.requestId,'parent-first');assert.deepEqual(parent.select('current'),[]);
  assert.deepEqual(parent.select('')!.map(r=>r.requestId),['req-51','req-50','req-49','req-48','req-47','req-46','req-45','req-44','req-43','req-42']);
  assert.deepEqual(parent.select('  last   1  ')!.map(r=>r.requestId),['req-51']);
  for(const invalid of ['last','last 0','last -1','last 51','last 1.5','last 1e1','last 2 extra','failed 10','other'])assert.equal(parent.select(invalid),undefined);
});

test('failed includes errors, aborts and final HTTP failures but not successful tool calls or recovered retries',()=>{
  const session=new RequestHistory().bind('session','main');
  session.record(request('failed','error'));session.record(request('cancelled','aborted'));
  session.record(request('http','stop',429));session.record(request('tool','toolUse'));
  const observer=createRequestObserver('vendor/model',undefined,0);
  observer.response({status:503,headers:{}});observer.discarded({},'provider-error');
  observer.response({status:200,headers:{'x-omniroute-request-id':'recovered'}});
  session.record(observer.finish({stopReason:'stop'},10));
  assert.deepEqual(session.select('failed')!.map(r=>r.requestId),['http','cancelled','failed']);
});

test('switch and child shutdown retire callbacks without losing completed registry history or changing other bindings',()=>{
  const history=new RequestHistory();const parent=history.bind('parent','main');const child=history.bind('child','sub');
  parent.record(request('first'));child.record(request('second'));
  assert.deepEqual(child.select('current')!.map(r=>r.requestId),['second']);
  child.detach();child.record(request('late-child'));
  assert.equal(child.lastRequest,undefined);assert.equal(parent.lastRequest?.requestId,'first');
  assert.deepEqual(parent.select('current')!.map(r=>r.requestId),['first']);
  parent.detach();const next=history.bind('next','main');parent.record(request('late-parent'));
  assert.equal(next.lastRequest,undefined);assert.deepEqual(next.select('current'),[]);
  assert.deepEqual(next.select('')!.map(r=>[r.requestId,r.agent]),[['second','sub'],['first','main']]);
  assert.deepEqual(new RequestHistory().bind('next','main').select(''),[]);
});

test('history uses the wire attribution tag but never keeps raw sessions, payloads, credentials or arbitrary headers',()=>{
  const fallback='private/fallback';const wire='private/side-session';const secret='synthetic-api-key';
  const session=new RequestHistory().bind(fallback,'main');
  const observer=createRequestObserver('vendor/model',undefined,0,[fallback,wire,secret]);
  observer.payload({messages:['prompt-private'],service_tier:'priority',reasoning:{mode:'pro',effort:'max',summary:'private'}});
  observer.latch({name:'native-history',modelId:'private'});
  observer.latch({name:'private'});
  observer.response({status:200,headers:{'x-omniroute-decision':`${wire} ${fallback} ${secret}`,'set-cookie':'cookie-private','anthropic-ratelimit-tokens-remaining':'42'}});
  observer.sse(JSON.stringify({id:'wire-request',choices:[{delta:{content:'reply-private'}}],usage:{cost:0}}));
  const record=observer.finish({stopReason:'stop',usage:{totalTokens:15}},10);
  session.record({...record,...{sessionId:wire,payload:'payload-private'}},wire);
  const [entry]=session.select('current')!;
  const controls={stickySessions:false,bypassCache:false,bypassMemory:false,noLog:false};
  assert.equal(entry.sessionTag,buildRequestHeaders(controls,wire)['X-OmniRoute-Session-Id']);
  assert.equal(entry.requestId,'wire-request');assert.equal(entry.cost.usd,0);assert.equal(entry.tokens?.total,15);
  assert.equal(entry.requestedTier,'priority');assert.equal(session.lastRequest?.rateLimits?.['anthropic-ratelimit-tokens-remaining'],'42');
  assert.ok(!('rateLimits' in entry));
  assert.deepEqual(entry.requestedReasoning,{mode:'pro',effort:'max'});
  assert.deepEqual(entry.providerLatches,{'native-history':1});
  assert.deepEqual(session.lastRequest?.providerLatches,{'native-history':1});
  assert.doesNotMatch(JSON.stringify([entry,session.lastRequest]),/private|synthetic-api-key/);
});

test('bounded summaries distinguish delivered, failed and discarded amounts without adding savings or estimates to charges',()=>{
  const registry=new RequestHistory();
  const parent=registry.bind('private/parent','main');
  const child=registry.bind('private/child','sub');
  const replay=createRequestObserver('m','estimated',0);
  replay.payload({});
  replay.response({status:200,headers:{}});
  replay.sse('{"usage":{"cost":0.125}}');
  replay.retry({reason:'empty completion',delayMs:5});
  replay.discarded({usage:{totalTokens:4}},'empty-completion');
  replay.payload({});
  replay.failedResponse(429);
  replay.retry({status:429,delayMs:7});
  replay.payload({});
  replay.response({status:200,headers:{}});
  replay.discarded({usage:{totalTokens:6}},'provider-error');
  replay.payload({});
  replay.latch({name:'cache-control'});
  replay.response({status:200,headers:{'x-omniroute-cache':'HIT','x-omniroute-response-cost':'0','x-omniroute-cost-saved':'1.25'}});
  parent.record(replay.finish({stopReason:'stop',usage:{cacheRead:20,cacheWrite:0,cost:{total:2}}},10), 'private/side');
  const estimate=createRequestObserver('m','estimated',0);
  estimate.payload({temperature:0});
  estimate.latch({name:'cache-control'});
  estimate.response({status:200,headers:{'x-omniroute-cache':'MISS'}});
  estimate.sse('{"usage":{"cache_read_input_tokens":12,"cache_creation_input_tokens":4}}');
  parent.record(estimate.finish({stopReason:'toolUse',usage:{cacheRead:12,cacheWrite:4,cost:{total:0.5}}},10));
  parent.record(request('unknown'));
  const failed=createRequestObserver('m','estimated',0);
  failed.payload({});
  failed.response({status:200,headers:{}});
  failed.sse('{"usage":{"cost":0.25,"cache_read_input_tokens":0}}');
  child.record(failed.finish({stopReason:'aborted',usage:{cacheRead:0,cost:{total:1}}},10));
  const all=summarizeRequests(parent.select('last 50')!);
  assert.deepEqual(all,{
    requests:4,failedRequests:1,failedAttempts:3,
    cache:{hits:1,misses:1,bypassed:0,ineligible:1,unknown:1,readTokens:12,readObservations:2,writeTokens:4,writeObservations:1,savedUsd:1.25,savingsObservations:1},
    providerLatches:{'cache-control':2},
    retries:{count:2,requests:1,delayMs:12,reasons:{'empty-completion':1,'http-429':1}},
    delivered:{reported:{count:1,usd:0},estimated:{count:1,usd:0.5},unknown:1},
    failedFinal:{reported:{count:1,usd:0.25},estimated:{count:0},unknown:0},
    discarded:{count:2,reasons:{'empty-completion':1,'provider-error':1},tokens:10,reportedCount:1,reportedUsd:0.125,unpriced:1},
  });
  const current=summarizeRequests(parent.select('current')!);
  assert.equal(current.requests,3);
  assert.equal(current.failedRequests,0);
  assert.equal(current.failedAttempts,2);
  assert.deepEqual(current.failedFinal,{reported:{count:0},estimated:{count:0},unknown:0});
  assert.deepEqual(current.discarded,all.discarded);
  assert.equal(summarizeRequests(child.select('current')!).requests,1);
  assert.doesNotMatch(JSON.stringify(current),/private/);
});

test('history separates reported cache measurements, estimates, placeholders and replays',()=>{
  const history=new RequestHistory().bind('fixture','main');
  for(const [headers,usage,cacheRead,cacheWrite] of [
    [{'x-omniroute-provider':'gateway'}, {cacheRead:{source:'reported'},cacheCreation:{source:'unknown',method:'PRIVATE'}},0,0],
    [{}, {cacheRead:{source:'estimated'},cacheCreation:{source:'estimated'}},5,3],
    [{'x-omniroute-cache':'HIT'}, {cacheRead:{source:'reported'},cacheCreation:{source:'reported'}},11,7],
    [{'x-omniroute-idempotent':'true'}, {cacheRead:{source:'reported'},cacheCreation:{source:'reported'}},9,6],
  ] as const){
    const observer=createRequestObserver('model','unknown',0);
    observer.response({status:200,headers:{...headers}});
    observer.sse(JSON.stringify({usage:{cache_read_input_tokens:cacheRead,cache_creation_input_tokens:cacheWrite,usage_evidence:usage,
      ...(cacheRead>5?{cost:0.2}:{})}}));
    history.record(observer.finish({stopReason:'stop',usage:{cacheRead,cacheWrite}},1));
  }
  const rows=history.select('current')!;
  assert.deepEqual(rows[3].tokenSources,{cacheRead:'reported',cacheWrite:'unknown'});
  assert.equal(rows[3].providerSource,'header');
  assert.equal(rows[0].idempotentReplay,true);
  assert.doesNotMatch(JSON.stringify(rows),/PRIVATE|usage_evidence/);
  const {cache,delivered}=summarizeRequests(rows);
  assert.equal(delivered.reported.count,0);
  assert.equal(delivered.estimated.count,0);
  assert.equal(delivered.unknown,4);
  assert.equal(cache.readObservations,1);
  assert.equal(cache.readTokens,0);
  assert.equal(cache.writeObservations,0);
  assert.equal(cache.estimatedReadTokens,5);
  assert.equal(cache.estimatedWriteTokens,3);
});

test('history only counts valid cache fields supplied by the final wire attempt, including legacy zero',()=>{
  const history=new RequestHistory().bind('fixture','main');
  for(const [read,write] of [[undefined,undefined],[0,-1],[null,0],[1.5,'0']] as const){
    const o=createRequestObserver('model','unknown',0);
    o.response({status:200,headers:{}});
    o.sse(JSON.stringify({usage:{prompt_tokens:12,completion_tokens:5,usage_evidence:{input:{source:'reported'},output:{source:'reported'}},
      prompt_tokens_details:{cached_tokens:read,cache_write_tokens:write}}}));
    history.record(o.finish({stopReason:'stop',usage:{input:12,output:5,cacheRead:0,cacheWrite:0,totalTokens:17}},10));
  }
  const rows=history.select('current')!;
  const mixed=rows.at(-1)!;
  assert.deepEqual(mixed.tokens,{input:12,output:5,cacheRead:0,cacheWrite:0,total:17});
  const noCache=summarizeRequests([mixed]).cache;
  assert.equal(noCache.readObservations,0);
  assert.equal(noCache.writeObservations,0);
  const {cache}=summarizeRequests(rows);
  assert.equal(cache.readObservations,1);
  assert.equal(cache.writeObservations,1);
});

test('DeepSeek cache misses paired with hits do not report a cache write count',()=>{
  const o=createRequestObserver('model','unknown',0);
  o.response({status:200,headers:{}});
  o.sse('{"usage":{"prompt_tokens":12,"completion_tokens":5,"prompt_cache_hit_tokens":4,"prompt_cache_miss_tokens":8}}');
  const {cache}=summarizeRequests([o.finish({stopReason:'stop',usage:{input:8,output:5,cacheRead:4,cacheWrite:0}},10)]);
  assert.equal(cache.readTokens,4);
  assert.equal(cache.writeObservations,0);
});

test('known replacement charge leaves wholly unpriced attempts missing, including old history groups',()=>{
  const o=createRequestObserver('model','unknown',0);
  o.discarded({usage:{totalTokens:7}},'provider-error');
  o.discarded({usage:{totalTokens:8}},'empty-completion');
  o.response({status:200,headers:{}});
  o.sse('{"usage":{"cost":0.001}}');
  const record=o.finish({stopReason:'stop'},1);
  assert.equal(record.discardedAttempts?.unpriced,2);
  const {delivered,discarded}=summarizeRequests([record]);
  assert.deepEqual(delivered.reported,{count:1,usd:0.001});
  assert.deepEqual(discarded,{count:2,tokens:15,reasons:{'provider-error':1,'empty-completion':1},reportedCount:0,unpriced:2});
  const {unpriced:_,...legacy}=record.discardedAttempts!;
  assert.equal(summarizeRequests([{...record,discardedAttempts:legacy}]).discarded.unpriced,2);
  assert.equal(summarizeRequests([{...record,discardedAttempts:{...legacy,reportedUsd:0}}]).discarded.unpriced,0);
});

test('a semantic hit has unknown incremental USD without explicit zero and keeps earlier discard evidence',()=>{
  const observer=createRequestObserver('model','unknown',0);
  observer.response({status:200,headers:{}});
  observer.sse('{"usage":{"cost":0.004}}');
  observer.discarded({usage:{totalTokens:8}},'provider-error');
  observer.payload({});
  observer.response({status:200,headers:{'x-omniroute-cache':'HIT'}});
  observer.sse('{"usage":{"cost":0.001}}');
  const row=observer.finish({stopReason:'stop'},1);
  assert.equal(row.reportedUsd,0.001);
  const {delivered,discarded}=summarizeRequests([row]);
  assert.equal(delivered.unknown,1);
  assert.equal(delivered.reported.count,0);
  assert.equal(discarded.reportedUsd,0.004);
  assert.equal(discarded.unpriced,0);
});

test('a discarded replayed amount is not counted as a newly priced upstream attempt',()=>{
  const observer=createRequestObserver('model','unknown',0);
  observer.response({status:200,headers:{'x-omniroute-idempotent':'true'}});
  observer.sse('{"usage":{"cost":0.2}}');
  observer.discarded({usage:{totalTokens:8}},'empty-completion');
  observer.payload({});
  observer.response({status:200,headers:{}});
  observer.sse('{"usage":{"cost":0.001}}');
  const {delivered,discarded}=summarizeRequests([observer.finish({stopReason:'stop'},1)]);
  assert.deepEqual(delivered.reported,{count:1,usd:0.001});
  assert.equal(discarded.reportedUsd,undefined);
  assert.equal(discarded.unpriced,1);
});

test('retained summaries do not count excluded lookups as misses or synthetic latency as upstream latency',()=>{
  const history=new RequestHistory().bind('fixture','main');
  for(const [payload,bypass,headers] of [
    [{temperature:0},true,{'x-omniroute-cache':'MISS'}],
    [{temperature:0.8},false,{'x-omniroute-cache':'MISS'}],
    [{temperature:0},false,{'x-omniroute-cache':'MISS'}],
    [{temperature:0},false,{'x-omniroute-cache':'HIT','x-omniroute-cache-latency':'synthetic','x-omniroute-savings-tokens':'12'}],
  ] as const){
    const observer=createRequestObserver('m',undefined,0);
    observer.payload(payload,undefined,bypass);
    observer.response({status:200,headers:{...headers,'x-omniroute-response-cost':'0','x-omniroute-latency-ms':'8'}});
    history.record(observer.finish({stopReason:'stop'},20));
  }
  const rows=history.select('current')!;
  assert.equal(rows[0].cacheSyntheticLatency,true);
  const {cache}=summarizeRequests(rows);
  assert.deepEqual({hit:cache.hits,miss:cache.misses,bypass:cache.bypassed,ineligible:cache.ineligible,unknown:cache.unknown},
    {hit:1,miss:1,bypass:1,ineligible:1,unknown:0});
  assert.equal(cache.savedTokens,12);
  assert.equal(cache.syntheticLatency,1);
});

test('hot-reload snapshot/restore preserves lastRequest rateLimits without leaking rateLimits into shared select() or normal session switches',()=>{
  const history1=new RequestHistory();
  const main1=history1.bind('reload-session','main');
  const sub1=history1.bind('reload-sub','sub');
  const obs=createRequestObserver('cc/claude-haiku-5-5',undefined,0);
  obs.response({status:200,headers:{
    'x-omniroute-request-id':'req-main-rl',
    'anthropic-ratelimit-tokens-remaining':'88',
    'anthropic-ratelimit-unified-7d-status':'allowed',
  }});
  main1.record(obs.finish({stopReason:'stop'},12));
  assert.deepEqual(main1.lastRequest?.rateLimits,{
    'anthropic-ratelimit-tokens-remaining':'88',
    'anthropic-ratelimit-unified-7d-status':'allowed',
  });
  // Even if 51 sibling subagent turns evict main's entry from #entries AND main detaches for reload before sub snapshots!
  for(let i=1;i<=51;i++)sub1.record(request(`sub-${i}`));

  main1.detach(true);
  const snap=history1.snapshot();
  sub1.detach(true);

  const history2=new RequestHistory();
  history2.restore(snap);
  const main2=history2.bind('reload-session','main');
  assert.equal(main2.lastRequest?.requestId,'req-main-rl');
  assert.deepEqual(main2.lastRequest?.rateLimits,{
    'anthropic-ratelimit-tokens-remaining':'88',
    'anthropic-ratelimit-unified-7d-status':'allowed',
  });
  for(const row of main2.select('last 50')!)assert.ok(!('rateLimits' in row));

  // Consecutive reload where main2 detaches for reload BEFORE snapshot() without recording a new request still preserves lastRequest and rateLimits!
  main2.detach(true);
  const snap2=history2.snapshot();
  const history3=new RequestHistory();
  history3.restore(snap2);
  const main3=history3.bind('reload-session','main');
  assert.deepEqual(main3.lastRequest?.rateLimits,{
    'anthropic-ratelimit-tokens-remaining':'88',
    'anthropic-ratelimit-unified-7d-status':'allowed',
  });

  // Normal detach + rebind on the same RequestHistory (session switch/branch, not reload) does not resurrect lastRequest!
  main3.detach();
  const rebound=history3.bind('reload-session','main');
  assert.equal(rebound.lastRequest,undefined);
});
