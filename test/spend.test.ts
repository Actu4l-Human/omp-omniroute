import {test} from 'node:test';import assert from 'node:assert/strict';
import {readConfig} from '../src/catalog.ts';import {gatewayUrl} from '../src/gateway.ts';
import {fetchSpend,mapSpend} from '../src/spend.ts';
const config=readConfig({OMNIROUTE_BASE_URL:'https://example.test/prefix/v1'});
const payload=(extra:Record<string,unknown>={})=>({
  range:'7d',generatedAt:'2026-11-29T00:00:00Z',coverage:{from:'a',to:'b',retentionDays:30,truncatedByRetention:false},
  summary:{requests:3,promptTokens:10,completionTokens:5,totalTokens:15,costUsd:1.5,listPriceUsd:4,successRatePct:100,uniqueModels:1,avgLatencyMs:20,firstRequest:null,lastRequest:'2026-11-28T00:00:00Z'},
  byProvider:[{provider:'p',requests:3,costUsd:1.5}],byModel:[{model:'m',provider:'p',requests:3,costUsd:1.5,lastUsed:null}],byModelTruncated:false,...extra,
});
test('spend endpoint preserves the proxy prefix and range query',()=>{
  assert.equal(gatewayUrl(config,'meUsage','','?range=7d'),'https://example.test/prefix/v1/me/usage?range=7d');
});
test('schema-shaped usage maps billed and list-price totals without inventing absent fields',()=>{
  const r=mapSpend(payload(),'7d');
  assert.equal(r.range,'7d');assert.equal(r.summary.costUsd,1.5);assert.equal(r.summary.listPriceUsd,4);assert.equal(r.summary.firstRequest,undefined);
  assert.equal(r.byProvider[0].provider,'p');assert.equal(r.byProvider[0].listPriceUsd,undefined);
  assert.equal(r.byModel[0].model,'m');assert.equal(r.byModel[0].lastUsed,undefined);assert.equal(r.byModelTruncated,false);
  assert.equal(r.notes.length,1);assert.match(r.notes[0],/billed cost/);
});
test('the requested range wins over the echoed one and model rows are bounded',()=>{
  const rows=Array.from({length:12},(_,i)=>({model:`m${i}`,requests:12-i}));
  const r=mapSpend(payload({range:'1d',byModel:rows}),'90d');
  assert.equal(r.range,'90d');assert.equal(r.byModel.length,10);assert.equal(r.byModelTruncated,true);assert.equal(r.byModel[0].model,'m0');
  assert.equal(mapSpend(payload({byModelTruncated:true}),'7d').byModelTruncated,true);
});
test('remote labels are sanitized and bounded; retention truncation adds a note',()=>{
  const r=mapSpend(payload({byModel:[{model:'bad\u001b[31m'+'x'.repeat(500)}],coverage:{truncatedByRetention:true}}),'30d');
  assert.ok(!r.byModel[0].model.includes('\u001b'));assert.ok(r.byModel[0].model.length<=120);
  assert.equal(r.notes.length,2);assert.match(r.notes[1],/retention/);
});
test('status codes become actionable messages and invalid shapes are rejected',async()=>{
  for(const [status,expected] of [[403,/self:usage/],[401,/authentication failed/],[404,/release\/v3\.8\.55-line build/]] as const)
    await assert.rejects(fetchSpend(config,'secret','7d',(async()=>new Response('never expose',{status})) as typeof fetch),e=>expected.test(String(e))&&!String(e).includes('never expose'));
  assert.throws(()=>mapSpend({},'7d'),/invalid shape/);
  await assert.rejects(fetchSpend(config,'secret','7d',(async()=>Response.json({})) as typeof fetch),/invalid shape/);
});
test('an invalid range is rejected before any request',async()=>{
  let calls=0;
  await assert.rejects(fetchSpend(config,'secret','2d' as never,(async()=>{calls++;return Response.json(payload());}) as typeof fetch),/Invalid spend range/);
  assert.equal(calls,0);
});
