import test from 'node:test';
import assert from 'node:assert/strict';
import {RequestHistory} from '../src/history.ts';
import {buildRequestHeaders,createRequestObserver} from '../src/telemetry.ts';

function request(id:string,outcome='stop',status=200) {
  const observer=createRequestObserver('vendor/model',undefined,0);
  observer.response({status,headers:{'x-omniroute-request-id':id}});
  return observer.finish({stopReason:outcome},10);
}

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
  observer.payload({messages:['prompt-private'],service_tier:'priority'});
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
  assert.doesNotMatch(JSON.stringify([entry,session.lastRequest]),/private|synthetic-api-key/);
});
