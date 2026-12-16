import test from 'node:test';
import assert from 'node:assert/strict';
import {buildRequestHeaders} from '../src/telemetry.ts';
import {fetchSessions,fetchSessionDetail,mapSessions} from '../src/sessions.ts';
import {querySessions} from '../src/session-query.ts';
import {readConfig} from '../src/catalog.ts';
const config=readConfig({OMNIROUTE_BASE_URL:'http://127.0.0.1:20128/proxy/v1'});
const response=(payload:unknown)=>(async()=>new Response(JSON.stringify(payload),{headers:{'content-type':'application/json'}})) as unknown as typeof fetch;
const session={id:'key:abc',client:'omp',projectName:'demo',lastModel:'m',firstSeenAt:'2026-11-09T00:00:00Z',lastSeenAt:'2026-11-10T00:00:00Z',requestCount:4,errorCount:1,tokens:{input:100,output:10,cacheRead:40,cacheCreation:5,uncachedInput:55,total:110},costUsd:1.5,unpricedCount:0};
test('sessions map cached-token breakdown and totals without fabricating fields',async()=>{
  const r=await fetchSessions(config,'secret',response({sessions:[session],total:1,limit:20,offset:0}));
  assert.equal(r.total,1);assert.equal(r.sessions.length,1);
  const s=r.sessions[0];
  assert.equal(s.tokens?.cacheRead,40);assert.equal(s.tokens?.uncachedInput,55);assert.equal(s.costUsd,1.5);
  assert.equal(s.requestCount,4);assert.equal(s.errorCount,1);
});
test('invalid session rows are skipped and shape failures throw',async()=>{
  const r=await fetchSessions(config,'secret',response({sessions:[session,{noId:true},'x'],total:3,limit:20,offset:0}));
  assert.equal(r.sessions.length,1);
  const hostile=await fetchSessions(config,'secret',response({sessions:[session,{id:'a\u009bb'},{id:'x'.repeat(257)}],total:3,limit:20,offset:0}));
  assert.equal(hostile.sessions.length,1);
  await assert.rejects(fetchSessions(config,'secret',response({})),/invalid shape/);
});
for(const [reason,failure] of [['refusal',{allowed:false}],['error',{allowed:true,error:{message:'opaque-gateway-text'}}]] as const){
  test(`[AUD-004] session list and detail reject HTTP 200 ${reason} before displaying data`,async()=>{
    const sanitized=(error:unknown)=>{
      assert.ok(error instanceof Error);
      assert.match(error.message,/refus|denied|fail|invalid/i);
      assert.doesNotMatch(error.message,/opaque-gateway-text/);
      return true;
    };
    await assert.rejects(fetchSessions(config,'secret',response({sessions:[session],total:1,limit:20,offset:0,...failure})),sanitized);
    const detail={session,recentRequests:[{status:200,tokens:{input:33}}],...failure};
    await assert.rejects(fetchSessionDetail(config,'secret',session.id,response(detail)),sanitized);
  });
}
test('[AUD-004] successful session reports preserve empty lists and measured zeros',async()=>{
  const empty=await fetchSessions(config,'secret',response({sessions:[],total:0,limit:20,offset:0}));
  assert.deepEqual([empty.total,empty.sessions],[0,[]]);
  const detail=await fetchSessionDetail(config,'secret',session.id,response({session:{...session,requestCount:0,costUsd:0}}));
  assert.deepEqual([detail.session.requestCount,detail.session.costUsd],[0,0]);
});
test('friendly errors for auth, scope and pre-3.8.54 deployments',async()=>{
  const status=(code:number)=>((async()=>new Response('',{status:code})) as unknown as typeof fetch);
  await assert.rejects(fetchSessions(config,'secret',status(403)),/self:usage/);
  await assert.rejects(fetchSessions(config,'secret',status(401)),/authentication failed/);
  await assert.rejects(fetchSessions(config,'secret',status(404)),/3\.8\.54/);
});
test('session detail maps the same row shape and bounds the id',async()=>{
  const detail=await fetchSessionDetail(config,'secret','key:abc',response({session,recentRequests:[{id:1}]}));
  assert.equal(detail.session.tokens?.cacheCreation,5);assert.equal(detail.recentRequests.length,1);
  await assert.rejects(fetchSessionDetail(config,'secret','bad id'),/Invalid session id/);
});
test('session reports do not retain clipped bearer prefixes in timestamps or recent request labels',async()=>{
  const key='session-bearer-fixture';
  const stamped={...session,firstSeenAt:'x'.repeat(28)+key,lastModel:'y'.repeat(108)+key};
  const list=await fetchSessions(config,key,response({sessions:[stamped],total:1,limit:20,offset:0}));
  const detail=await fetchSessionDetail(config,key,session.id,response({session:stamped,recentRequests:[
    {provider:'p'.repeat(108)+key,model:'safe-model',timestamp:'t'.repeat(28)+key,status:200},
  ]}));
  assert.equal(list.sessions[0].requestCount,4);
  assert.equal(detail.recentRequests[0].model,'safe-model');
  assert.doesNotMatch(JSON.stringify([list,detail]),/session-bear/);
});
test('dot-segment session ids are refused before any request is sent',async()=>{
  let calls=0;const counting=(async()=>{calls++;return Response.json({session});}) as unknown as typeof fetch;
  for(const id of ['..','.'])await assert.rejects(fetchSessionDetail(config,'secret',id,counting),/Invalid OmniRoute session id/);
  assert.equal(calls,0);
});
test('session queries preserve list defaults and route only an exact encoded id to detail',async()=>{
  const urls:string[]=[];
  const request=(async(url,init)=>{
    assert.equal(init?.method,'GET');urls.push(String(url));
    return Response.json(urls.length===1?{sessions:[session],total:1,limit:20,offset:0}:{session,recentRequests:[
      {status:'429',success:false,tokens:{reasoning:2,uncachedInput:40},connectionId:'private'},
      {status:200},{status:'private\nmessage'},{status:'x'.repeat(500)},
    ]});
  }) as typeof fetch;
  const list=await querySessions(config,'secret','',undefined,request);
  assert.ok('sessions' in list);assert.equal(list.sessions[0].id,'key:abc');
  const detail=await querySessions(config,'secret',' key:abc ',undefined,request);
  assert.ok('recentRequests' in detail);
  assert.deepEqual(detail.recentRequests.map(row=>row.status),['429',200,undefined,undefined]);
  assert.equal(detail.recentRequests[0].success,false);assert.equal(detail.recentRequests[0].tokens?.uncachedInput,40);
  assert.doesNotMatch(JSON.stringify(detail),/private|connectionId/);
  assert.deepEqual(urls,['http://127.0.0.1:20128/proxy/v1/me/sessions?limit=20&sort=lastSeen&order=desc','http://127.0.0.1:20128/proxy/v1/me/sessions/key%3Aabc']);
  await assert.rejects(querySessions(config,'secret','key:abc',undefined,response({session:{id:'other'}})),/invalid shape|match/);
  await assert.rejects(querySessions(config,'secret','key:abc',undefined,(async()=>new Response('private',{status:404})) as typeof fetch),
    e=>/not found/i.test(String(e))&&!/private/.test(String(e)));
});
const privateId='/private/fixture-session';
const tag=buildRequestHeaders({stickySessions:false,bypassCache:false,bypassMemory:false,noLog:false},privateId)['X-OmniRoute-Session-Id'];
test('current uses the attribution header hash, encoded gateway filters and last-seen ISO timestamps',async()=>{
  const projectName='R&D + C#';
  const record={...session,clientSessionId:tag,projectName,apiKeyId:'private',projectRepo:'private',projectPath:'/private/path',lastConnectionId:'private',gitBranch:'private'};
  const args='current --project "R&D + C#" --client omp --limit 1 --offset 0 --sort cost --order asc --from 2026-11-09T01:00:00+01:00 --to 2026-11-11';
  let url='';
  const report=await querySessions(config,'secret',args,privateId,(async input=>{
    url=String(input);return Response.json({sessions:[record],total:1,limit:1,offset:0});
  }) as typeof fetch);
  assert.deepEqual(Object.fromEntries(new URL(url).searchParams),{
    project:'R&D + C#',client:'omp',clientSessionId:tag,limit:'1',offset:'0',sort:'cost',order:'asc',
    from:'2026-11-09T00:00:00.000Z',to:'2026-11-11T00:00:00.000Z',
  });
  assert.doesNotMatch(url,/private/);
  assert.ok('sessions' in report);assert.equal(report.sessions[0].projectName,projectName);
  assert.doesNotMatch(JSON.stringify(report),/private|clientSessionId|omp-[a-f0-9]{32}/);
});
test('list options support all gateway sort keys, offsets and bounded page sizes',async()=>{
  for(const sort of ['lastSeen','firstSeen','requests','tokens','cost']){
    let url='';
    await querySessions(config,'secret',`--sort ${sort} --order desc --limit 100 --offset 42`,undefined,(async input=>{
      url=String(input);return Response.json({sessions:[],total:0,offset:42,limit:100});
    }) as typeof fetch);
    assert.deepEqual(Object.fromEntries(new URL(url).searchParams),{sort,order:'desc',limit:'100',offset:'42'});
  }
});
test('ignored filters never display unrelated rows, including missing or sanitized identities',async()=>{
  for(const [args,row] of [
    ['current',session],['current',{...session,clientSessionId:'wrong'}],['--project demo',{...session,projectName:'de\u0000mo'}],
    ['--client other',session],['--from 2026-11-11',session],['--to 2026-11-09',session],
  ] as const)await assert.rejects(querySessions(config,'secret',args,privateId,response({sessions:[row]})),/filter|match/i);
});
test('invalid queries fail without fetching or echoing private values',async()=>{
  let calls=0;
  const request=(async()=>{calls++;return Response.json({sessions:[]});}) as typeof fetch;
  for(const args of ['--limit 0','--limit 101','--limit 1.2','--offset -1','--offset 9007199254740992','--sort date','--order up',
    '--limit 1 --limit 2','--project','--client --limit 1','--project ""','--project /private/path','--client a\nprivate','--project "unterminated',
    '--from 2026-02-29','--to tomorrow','--to 2026-01-01T10:00:00','--from 2026-01-02 --to 2026-01-01',
    '--bad private','--clientSessionId private','key:abc --sort cost','../private','%2e%2e']){
    await assert.rejects(querySessions(config,'secret',args,privateId,request),e=>!/private/.test(String(e)));
  }
  await assert.rejects(querySessions(config,'secret','current',undefined,request),/session/i);
  assert.equal(calls,0);
});
test('malformed session lists do not pass as a successful empty report',()=>{
  for(const payload of [{sessions:[{}]},{sessions:[{id:'../private'}]},{sessions:[],total:-1},{sessions:[],limit:101},{sessions:[],offset:0.5},
    {sessions:[{id:'as_1',tokens:'wrong'}]},{sessions:[{id:'as_1',requestCount:-1}]}])
    assert.throws(()=>mapSessions(payload),/invalid shape/);
  assert.deepEqual(mapSessions({sessions:[]}).sessions,[]);
});
test('paths in unexpected session labels are not displayed or used as project names',()=>{
  const report=mapSessions({sessions:[{...session,projectName:'C:\\private',client:'/private',lastModel:'../private'}]});
  assert.equal(report.sessions[0].requestCount,4);assert.doesNotMatch(JSON.stringify(report),/private/);
});
