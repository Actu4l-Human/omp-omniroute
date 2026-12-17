import {test} from 'node:test';import assert from 'node:assert/strict';
import {readConfig} from '../src/catalog.ts';import {gatewayUrl} from '../src/gateway.ts';
import {fetchSpend,mapSpend} from '../src/spend.ts';
import {scopedSpend} from '../src/session-query.ts';
import {buildRequestHeaders} from '../src/telemetry.ts';
const config=readConfig({OMNIROUTE_BASE_URL:'http://127.0.0.1:20128/prefix/v1'});
const payload=(extra:Record<string,unknown>={})=>({
  range:'7d',generatedAt:'2026-11-29T00:00:00Z',coverage:{from:'a',to:'b',retentionDays:30,truncatedByRetention:false},
  summary:{requests:3,promptTokens:10,completionTokens:5,totalTokens:15,costUsd:1.5,listPriceUsd:4,successRatePct:100,uniqueModels:1,avgLatencyMs:20,firstRequest:null,lastRequest:'2026-11-28T00:00:00Z'},
  byProvider:[{provider:'p',requests:3,costUsd:1.5}],byModel:[{model:'m',provider:'p',requests:3,costUsd:1.5,lastUsed:null}],byModelTruncated:false,...extra,
});
test('spend endpoint preserves the proxy prefix and range query',()=>{
  assert.equal(gatewayUrl(config,'meUsage','','?range=7d'),'http://127.0.0.1:20128/prefix/v1/me/usage?range=7d');
});
test('daily usage keeps UTC dates and distinct cross-provider model totals instead of inventing missing days',()=>{
  const r=mapSpend(payload({daily:[{date:'2026-11-28',requests:1,totalTokens:10,costUsd:0},
    {date:'2026-11-26',requests:2,totalTokens:5,costUsd:1.5},{date:'2026-11-31',requests:9}],
    dailyByModel:[{date:'2026-11-28',model:'m',totalTokens:6,costUsd:0,listPriceUsd:1},
      {date:'2026-11-26',model:'m',totalTokens:5,costUsd:1.5,listPriceUsd:3},
      {date:'2026-11-28',model:'other',totalTokens:4,costUsd:0},{date:'2026-11-28',model:'C:\\private\\path'}]}),'7d');
  assert.deepEqual(r.daily?.map(d=>[d.date,d.requests,d.costUsd]),[['2026-11-26',2,1.5],['2026-11-28',1,0]]);
  assert.deepEqual(r.dailyByModel?.map(d=>[d.date,d.model,d.totalTokens]),[['2026-11-26','m',5],['2026-11-28','m',6],['2026-11-28','other',4]]);
});

test('a rolling one-day range can cover two UTC dates, never a date outside the reported window',()=>{
  const r=mapSpend(payload({range:'1d',generatedAt:'2026-11-29T02:00:00+02:00',
    coverage:{from:'2026-11-28T02:00:00+01:00',to:'2026-11-29T02:00:00+01:00',retentionDays:10},
    daily:[{date:'2026-11-27',requests:10},{date:'2026-11-28',requests:3},{date:'2026-11-29',requests:5}]}),'1d');
  assert.equal(r.generatedAt,'2026-11-29T00:00:00.000Z');
  assert.deepEqual(r.daily?.map(row=>row.date),['2026-11-28','2026-11-29']);
  assert.equal(r.coverage?.from,'2026-11-28T01:00:00.000Z');
});

test('schema-shaped usage maps billed and list-price totals without inventing absent fields',()=>{
  const r=mapSpend(payload(),'7d');
  assert.equal(r.range,'7d');assert.equal(r.summary.costUsd,1.5);assert.equal(r.summary.listPriceUsd,4);assert.equal(r.summary.firstRequest,undefined);
  assert.equal(r.byProvider[0].provider,'p');assert.equal(r.byProvider[0].listPriceUsd,undefined);
  assert.equal(r.byModel[0].model,'m');assert.equal(r.byModel[0].lastUsed,undefined);assert.equal(r.byModelTruncated,false);
  assert.equal(r.notes.length,1);assert.match(r.notes[0],/billed cost/);
});
test('the requested range wins over the echoed one and model rows are bounded',()=>{
  const rows=Array.from({length:52},(_,i)=>({model:`m${i}`,requests:52-i}));
  const r=mapSpend(payload({range:'1d',byModel:rows}),'90d');
  assert.equal(r.range,'90d');assert.equal(r.byModel.length,50);assert.equal(r.byModelTruncated,true);assert.equal(r.byModel[49].model,'m49');
  assert.equal(mapSpend(payload({byModelTruncated:true}),'7d').byModelTruncated,true);
});
test('spend warns on contradictory ranges without reflecting the gateway value or changing totals',()=>{
  const {notes,...expected}=mapSpend(payload(),'7d');
  assert.deepEqual(mapSpend(payload({range:undefined}),'7d').notes,notes);
  const warning=mapSpend(payload({range:'1d'}),'7d').notes;
  assert.match(warning.at(-1)!,/range.*different period/i);
  for(const range of ['1d',null,{range:'private'},'private\u001b[31m']){
    const report=mapSpend(payload({range}),'7d');
    assert.deepEqual(report,{...expected,notes:warning});
    assert.doesNotMatch(JSON.stringify(report),/private|1d|\\u001b/);
  }
});
test('hiding a path-like model marks the breakdown incomplete without changing billed totals',()=>{
  for(const count of [1,10]){
    const visible=Array.from({length:count},(_,i)=>({model:`m${i}`,requests:1,costUsd:1}));
    const hidden={model:'C:\\models\\private-local.gguf',requests:1,costUsd:2};
    const summary={requests:count+1,uniqueModels:count+1,costUsd:count+2};
    const report=mapSpend(payload({summary,byProvider:[],byModel:[hidden,...visible]}),'7d');
    assert.partialDeepStrictEqual(report.summary,summary);
    assert.deepEqual(report.byModel.map(row=>row.model),visible.map(row=>row.model));
    assert.doesNotMatch(JSON.stringify(report),/private-local|gguf|C:\\/);
    assert.equal(report.byModelTruncated,true);
  }
});
test('remote labels are sanitized and bounded; retention truncation adds a note',()=>{
  const r=mapSpend(payload({range:'30d',byModel:[{model:'bad\u001b[31m'+'x'.repeat(500)}],coverage:{truncatedByRetention:true}}),'30d');
  assert.ok(!r.byModel[0].model.includes('\u001b'));assert.ok(r.byModel[0].model.length<=120);
  assert.equal(r.notes.length,2);assert.match(r.notes[1],/retention/);
});
test('key spend reports do not retain bearer prefixes in coverage, summary or model breakdown labels',async()=>{
  const key='billing-bearer-fixture';
  const timestamp='t'.repeat(28)+key;
  const label='p'.repeat(108)+key;
  const data=payload({coverage:{from:timestamp,to:timestamp,retentionDays:30},
    summary:{requests:3,firstRequest:timestamp,lastRequest:timestamp},
    byModel:[{model:'safe-model',provider:label,lastUsed:timestamp,requests:3}]});
  const report=await fetchSpend(config,key,'7d',async()=>Response.json(data));
  assert.equal(report.coverage?.retentionDays,30);
  assert.equal(report.summary.requests,3);
  assert.equal(report.byModel[0].model,'safe-model');
  assert.doesNotMatch(JSON.stringify(report),/billing-bear/);
});
test('status codes become actionable messages and invalid shapes are rejected',async()=>{
  for(const [status,expected] of [[403,/self:usage/],[401,/authentication failed/],[404,/release\/v3\.8\.55-line build/]] as const)
    await assert.rejects(fetchSpend(config,'secret','7d',(async()=>new Response('never expose',{status})) as typeof fetch),e=>expected.test(String(e))&&!String(e).includes('never expose'));
  assert.throws(()=>mapSpend({},'7d'),/invalid shape/);
  await assert.rejects(fetchSpend(config,'secret','7d',(async()=>Response.json({})) as typeof fetch),/invalid shape/);
});
type FixtureFetch=(...args:Parameters<typeof fetch>)=>ReturnType<typeof fetch>;
const fixtureFetch=(request:FixtureFetch)=>request as typeof fetch;
test('[AUD-004] key spend rejects HTTP 200 failure envelopes, not valid zero totals',async()=>{
  for(const failure of [{allowed:false},{error:'opaque-gateway-text'}]){
    await assert.rejects(fetchSpend(config,'secret','7d',fixtureFetch(async()=>Response.json(payload(failure)))),error=>{
      assert.ok(error instanceof Error);
      assert.match(error.message,/refus|denied|fail|invalid/i);
      assert.doesNotMatch(error.message,/opaque-gateway-text/);
      return true;
    });
  }
  const zero=await fetchSpend(config,'secret','7d',fixtureFetch(async()=>Response.json({range:'7d',summary:{requests:0,costUsd:0},byModel:[],byProvider:[]})));
  assert.deepEqual([zero.summary.requests,zero.summary.costUsd],[0,0]);
});

test('an invalid range is rejected before any request',async()=>{
  let calls=0;
  await assert.rejects(fetchSpend(config,'secret','2d' as never,(async()=>{calls++;return Response.json(payload());}) as typeof fetch),/Invalid spend range/);
  assert.equal(calls,0);
});
test('malformed usage is not treated as an empty or free account',()=>{
  for(const bad of [{summary:{}},{summary:{other:5}},{summary:{requests:'12'}},{summary:{requests:2,costUsd:-1}},
    {summary:{requests:0},byModel:{}},{summary:{requests:1},byProvider:'private'}])
    assert.throws(()=>mapSpend(bad,'1d'),/invalid shape/);
  assert.equal(mapSpend({summary:{requests:0,costUsd:0}},'1d').summary.costUsd,0);
});
const sessionId='/private/session';
const clientSessionId=buildRequestHeaders({stickySessions:false,bypassCache:false,bypassMemory:false,noLog:false},sessionId)['X-OmniRoute-Session-Id'];
const row={id:'as_1',clientSessionId,projectName:'R&D + C#',projectPath:'/private',apiKeyId:'private',requestCount:4,errorCount:1,
  tokens:{input:40,output:20,cacheRead:30,cacheCreation:3,uncachedInput:7,total:60,reasoning:4},costUsd:1.5,unpricedCount:0};
test('session spend uses actual session totals, not key usage or a sum of overlapping token buckets',async()=>{
  let url='';
  const report=await scopedSpend(config,'secret','session',sessionId,(async input=>{
    url=String(input);return Response.json({sessions:[row],total:1,offset:0,limit:100});
  }) as typeof fetch);
  const target=new URL(url);
  assert.equal(target.pathname,'/prefix/v1/me/sessions');assert.equal(target.searchParams.get('clientSessionId'),clientSessionId);
  assert.equal(target.searchParams.has('project'),false);assert.doesNotMatch(url,/private/);
  assert.equal(report.scope,'session');assert.equal(report.incomplete,false);assert.equal(report.sessionCount,1);
  assert.deepEqual(report.summary,{requests:4,errorCount:1,promptTokens:40,completionTokens:20,totalTokens:60,
    cacheRead:30,cacheCreation:3,uncachedInput:7,reasoning:4,costUsd:1.5,unpricedCount:0});
  assert.doesNotMatch(JSON.stringify(report),/private|as_1|clientSessionId|listPriceUsd/);
});
test('[R19] complete tagged pages do not imply complete transcript spend after interception resumes',async()=>{
  const report=await scopedSpend(config,'secret','session',sessionId,async input=>{
    const offset=Number(new URL(String(input)).searchParams.get('offset'));
    return Response.json({sessions:[offset===0?row:{...row,id:'as_2',costUsd:0.25}],total:2,limit:1,offset});
  });
  assert.equal(report.incomplete,false);
  assert.equal(report.sessionCount,2);
  assert.equal(report.summary.costUsd,1.75);
  const notes=report.notes.join(' ');
  assert.match(notes,/\b(?:tagged|attributed|attribution)\b/i);
  assert.match(notes,/transcript|interception|untagged|unattributed/i);
});
test('implicit project resolves the current row first, then pages the exact project and flags unpriced requests',async()=>{
  const urls:URL[]=[];
  const report=await scopedSpend(config,'secret','project',sessionId,(async input=>{
    const url=new URL(String(input));urls.push(url);
    if(urls.length===1)return Response.json({sessions:[row],total:1,limit:1,offset:0});
    const offset=Number(url.searchParams.get('offset'));
    return Response.json({total:2,limit:1,offset,sessions:[offset===0?row:{...row,id:'as_2',clientSessionId:'other',costUsd:0,unpricedCount:2}]});
  }) as typeof fetch);
  assert.deepEqual(urls.map(url=>[url.searchParams.get('clientSessionId'),url.searchParams.get('project')]),[[clientSessionId,null],[null,'R&D + C#'],[null,'R&D + C#']]);
  assert.equal(report.scope,'project');assert.equal(report.projectName,'R&D + C#');assert.equal(report.sessionCount,2);
  assert.equal(report.summary.requests,8);assert.equal(report.summary.totalTokens,120);assert.equal(report.summary.costUsd,1.5);
  assert.equal(report.summary.unpricedCount,2);assert.equal(report.incomplete,true);assert.match(report.notes.join(' '),/unpriced/i);
});
test('explicit project can be queried without a session; missing counts and costs stay unknown',async()=>{
  let url='';
  const report=await scopedSpend(config,'secret','project R&D + C#',undefined,(async input=>{
    url=String(input);return Response.json({sessions:[{id:'as_1',projectName:'R&D + C#',requestCount:2}],total:1,limit:100,offset:0});
  }) as typeof fetch);
  assert.equal(new URL(url).searchParams.get('project'),'R&D + C#');
  assert.equal(report.summary.requests,2);assert.equal(report.summary.costUsd,undefined);assert.equal(report.summary.unpricedCount,undefined);
  assert.equal(report.summary.totalTokens,undefined);assert.equal(report.incomplete,true);
});
for(const args of ['project','project R&D + C#']){
  test(`[AUD-004] spend rejects mixed HTTP 200 failure on ${args==='project'?'project attribution':'a project continuation'}`,async()=>{
    for(const failure of [{allowed:false},{error:{message:'opaque-gateway-text'}}]){
      const requests:URLSearchParams[]=[];
      await assert.rejects(scopedSpend(config,'secret',args,sessionId,fixtureFetch(async input=>{
        const params=new URL(String(input)).searchParams;requests.push(params);
        const lookup=params.has('clientSessionId'),offset=Number(params.get('offset'));
        return Response.json({sessions:[{...row,id:`as_${offset}`}],total:lookup?1:3,limit:1,offset,...(lookup||offset>0?failure:{})});
      })),error=>{
        assert.ok(error instanceof Error);
        assert.match(error.message,/refus|denied|fail|invalid/i);
        assert.doesNotMatch(error.message,/opaque-gateway-text/);
        return true;
      });
      assert.deepEqual(requests.map(params=>[params.get('clientSessionId'),params.get('project'),params.get('offset')]),
        args==='project'?[[clientSessionId,null,null]]:[[null,'R&D + C#','0'],[null,'R&D + C#','1']]);
    }
  });
}

for(const [description,fields,record] of [
  ['missing total',{total:undefined},row],['zero total',{total:0},row],['multiple totals',{total:2},row],
  ['nonzero first offset',{offset:1},row],['missing project name',{}, {...row,projectName:undefined}],
  ['invalid project name',{}, {...row,projectName:'/private'}],
  ['missing tag',{}, {...row,clientSessionId:undefined}],['wrong tag',{}, {...row,clientSessionId:'wrong'}],
] as const){
  test(`[AUD-005] implicit project spend stops at the lookup with ${description}`,async()=>{
    const requests:URLSearchParams[]=[];
    await assert.rejects(scopedSpend(config,'secret','project',sessionId,fixtureFetch(async input=>{
      requests.push(new URL(String(input)).searchParams);
      return Response.json({sessions:[record],total:1,offset:0,limit:1,...fields});
    })),error=>/session|project|filter/i.test(String(error))&&!/private/.test(String(error)));
    assert.deepEqual(requests.map(params=>[params.get('clientSessionId'),params.get('project')]),[[clientSessionId,null]]);
  });
}

test('ignored filters, absent attribution, and missing endpoints never broaden spend scope',async()=>{
  for(const [args,rows] of [
    ['session',[{...row,clientSessionId:'wrong'}]],['session',[]],['project demo',[row]],['project demo',[]],
  ] as const){
    let calls=0;
    await assert.rejects(scopedSpend(config,'secret',args,sessionId,(async()=>{calls++;return Response.json({sessions:rows,total:rows.length});}) as typeof fetch),
      e=>/session|project|filter/i.test(String(e))&&!/private/.test(String(e)));
    assert.equal(calls,1);
  }
  await assert.rejects(scopedSpend(config,'secret','session',sessionId,(async()=>new Response('private',{status:404})) as typeof fetch),
    e=>/not found/i.test(String(e))&&!/private/.test(String(e)));
});
test('unsafe scopes and absent session ids never send a request',async()=>{
  let calls=0;
  const request=(async()=>{calls++;return Response.json({sessions:[]});}) as typeof fetch;
  for(const args of ['','session','session extra','project','project ""','project ../private','project --limit 1','project a\nb','project '+'x'.repeat(121)])
    await assert.rejects(scopedSpend(config,'secret',args,undefined,request),e=>!/private/.test(String(e)));
  assert.equal(calls,0);
});
test('repeated rows and stalled pagination never inflate project totals',async()=>{
  let calls=0;
  const report=await scopedSpend(config,'secret','project "R&D + C#"',undefined,(async()=>{
    return Response.json({sessions:[row],total:1000,limit:1,offset:calls++});
  }) as typeof fetch);
  assert.equal(calls,2);assert.equal(report.incomplete,true);assert.equal(report.sessionCount,1);assert.equal(report.summary.costUsd,1.5);
});
test('a larger project than the bounded page budget is labelled incomplete',async()=>{
  let calls=0;
  const report=await scopedSpend(config,'secret','project R&D + C#',undefined,(async()=>{
    return Response.json({sessions:[{...row,id:`as_${calls}`}],total:1000,limit:1,offset:calls++});
  }) as typeof fetch);
  assert.ok(calls>1&&calls<1000);assert.equal(report.incomplete,true);assert.equal(report.summary.requests,4*calls);
});
test('a missing total is not reliable evidence of a complete page, and real zero charges are preserved',async()=>{
  const report=await scopedSpend(config,'secret','session',sessionId,(async()=>Response.json({sessions:[{...row,costUsd:0}]})) as typeof fetch);
  assert.equal(report.incomplete,true);assert.equal(report.summary.costUsd,0);assert.equal(report.summary.unpricedCount,0);
});
test('a mismatched continuation cannot contribute to or silently complete a project report',async()=>{
  let calls=0;
  await assert.rejects(scopedSpend(config,'secret','project R&D + C#',undefined,(async()=>{
    const offset=calls++;return Response.json({sessions:[offset===0?row:{...row,id:'as_2',projectName:'private'}],limit:1,total:2,offset});
  }) as typeof fetch),e=>/filter|match/i.test(String(e))&&!/private/.test(String(e)));
  assert.equal(calls,2);
});
