import test from 'node:test';
import assert from 'node:assert/strict';
import {buildRequestHeaders} from '../src/telemetry.ts';
import {browseSessions,fetchSessions,fetchSessionDetail,fetchSessionMessages,mapSessions,mapTranscript,sessionPage} from '../src/sessions.ts';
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

const second={...session,id:'key:def'};
test('only complete session pages with reliable bounds can navigate',()=>{
  const first=mapSessions({sessions:[session,second],total:5,limit:2,offset:0});
  const middle=mapSessions({sessions:[session,second],total:5,limit:2,offset:2});
  const last=mapSessions({sessions:[session],total:5,limit:2,offset:4});
  assert.equal(sessionPage(first,-1),undefined);
  assert.deepEqual(sessionPage(first,1),{offset:2,limit:2});
  assert.deepEqual(sessionPage(middle,-1),{offset:0,limit:2});
  assert.deepEqual(sessionPage(middle,1),{offset:4,limit:2});
  assert.deepEqual(sessionPage(last,-1),{offset:2,limit:2});
  assert.equal(sessionPage(last,1),undefined);
  const terminalFull=mapSessions({sessions:[session,second],total:4,limit:2,offset:2});
  assert.equal(sessionPage(terminalFull,1),undefined);
  for(const report of [
    {...middle,total:undefined},{...middle,limit:undefined},{...middle,offset:undefined},
    {...middle,total:Number.MAX_SAFE_INTEGER+1},{...middle,offset:Number.MAX_SAFE_INTEGER+1},{...middle,limit:1.5},
    {...middle,total:0},{...middle,total:3},{...middle,total:2},
    {...middle,sessions:[]},{...middle,sessions:[session]},{...middle,sessions:[session,second,{...second,id:'third'}]},
    {...middle,sessions:[session,session]},{...middle,incomplete:true},
    {...last,total:Number.MAX_SAFE_INTEGER,offset:Number.MAX_SAFE_INTEGER-1},
    mapSessions({sessions:[],total:0,limit:20,offset:0}),
    mapSessions({sessions:[session,{noId:true}],total:3,limit:2,offset:0}),
  ]){
    assert.equal(sessionPage(report,-1),undefined);
    assert.equal(sessionPage(report,1),undefined);
  }
  // The dashboard must not use duplicate rows for navigation; the ordinary report still retains them.
  const ordinary=mapSessions({sessions:[session,session],total:3,limit:2,offset:0});
  assert.deepEqual(ordinary.sessions.map(row=>row.id),[session.id,session.id]);
  assert.equal(sessionPage(ordinary,1),undefined);
});

test('continuation sends a single bounded GET on the existing prefix and retains the verified current scope',async()=>{
  const key='fixture-active-key',envKey='fixture-environment-key';
  const records=[{...session,clientSessionId:tag},{...second,clientSessionId:tag}];
  let calls=0;
  const fetchPage=(async (input,init)=>{
    calls++;
    const url=new URL(String(input));
    assert.equal(url.pathname,'/proxy/v1/me/sessions');
    assert.deepEqual(Object.fromEntries(url.searchParams),{limit:'2',sort:'lastSeen',order:'desc',offset:'2',clientSessionId:tag});
    assert.equal(init?.method,'GET');
    assert.equal(init?.body,undefined);
    assert.equal(init?.redirect,'error');
    assert.equal(new Headers(init?.headers).get('authorization'),`Bearer ${key}`);
    assert.doesNotMatch(url.href,/fixture-(?:active|environment)-key|\/private\//);
    return Response.json({sessions:records,total:5,limit:2,offset:2});
  }) as typeof fetch;
  const signal=new AbortController().signal;
  const report=await browseSessions(config,key,{offset:2,limit:2},fetchPage,signal,envKey,tag);
  assert.ok('sessions' in report);
  assert.deepEqual(report.sessions.map(row=>row.id),['key:abc','key:def']);
  assert.deepEqual([report.offset,report.limit,report.total],[2,2,5]);
  assert.doesNotMatch(JSON.stringify(report),/clientSessionId|omp-[a-f0-9]{32}/);
  assert.equal(calls,1);
  const all=await browseSessions(config,key,{offset:0,limit:2},(async input=>{
    assert.equal(new URL(String(input)).searchParams.has('clientSessionId'),false);
    return Response.json({sessions:[],total:0,offset:0,limit:2});
  }) as typeof fetch,signal);
  assert.ok('sessions' in all);
  assert.deepEqual([all.sessions,all.total,all.offset],[[],0,0]);
});

test('continuations reject a changed or missing position and ignored current filters without broadening or retrying',async()=>{
  const signal=new AbortController().signal;
  const page={sessions:[{...session,clientSessionId:tag}],total:3,limit:2,offset:2};
  for(const [change,expected] of [
    [{offset:0},/page|paging|offset/i],[{offset:undefined},/page|paging|offset/i],
    [{limit:1},/page|paging|limit/i],[{limit:undefined},/page|paging|limit/i],
    [{sessions:[session]},/filter|match/i],
    [{sessions:[{...session,clientSessionId:'different-scope'}]},/filter|match/i],
    [{sessions:[page.sessions[0],{clientSessionId:'different-scope'}]},/filter|match|invalid shape/i],
  ] as const){
    let calls=0;
    const fetchPage=(async input=>{
      calls++;
      assert.equal(new URL(String(input)).searchParams.get('clientSessionId'),tag);
      return Response.json({...page,...change});
    }) as typeof fetch;
    await assert.rejects(browseSessions(config,'fixture-key',{offset:2,limit:2},fetchPage,signal,undefined,tag),expected);
    assert.equal(calls,1);
  }
});

test('recent request history uses the exact encoded id and retains only allowed fields, measured zeros and missing values',async()=>{
  const key='fixture-active-key',envKey='fixture-environment-key';
  const timestamp='2026-11-10T00:00:00Z';
  const recentRequests=[{
    timestamp,provider:'gateway',model:'model-a',status:429,success:false,tokens:{input:0,output:0,cacheRead:0,reasoning:0},
    latencyMs:0,ttftMs:0,path:'/private/request',connectionId:'private-connection',apiKey:key,prompt:'private-prompt',projectName:'private-repo',costUsd:5,
  },{timestamp,model:envKey,status:null,success:true},...Array.from({length:50},()=>({status:'200',success:true}))];
  const signal=new AbortController().signal;
  let calls=0;
  const fetchDetail=(async (input,init)=>{
    calls++;
    const url=new URL(String(input));
    assert.equal(url.pathname,'/proxy/v1/me/sessions/key%3Aabc');
    assert.equal(url.search,'');
    assert.equal(init?.method,'GET');
    assert.equal(init?.body,undefined);
    assert.equal(init?.redirect,'error');
    assert.equal(new Headers(init?.headers).get('authorization'),`Bearer ${key}`);
    assert.doesNotMatch(url.href,/fixture-(?:active|environment)-key|\/private\//);
    return Response.json({session:{...session,clientSessionId:tag},recentRequests});
  }) as typeof fetch;
  const detail=await browseSessions(config,key,{id:session.id},fetchDetail,signal,envKey,tag);
  assert.ok('recentRequests' in detail);
  assert.equal(detail.session.id,'key:abc');
  assert.equal(detail.recentRequests.length,50);
  assert.equal(calls,1);
  assert.deepEqual(JSON.parse(JSON.stringify(detail.recentRequests[0])),{
    timestamp,provider:'gateway',model:'model-a',status:429,success:false,tokens:{input:0,output:0,cacheRead:0,reasoning:0},latencyMs:0,ttftMs:0,
  });
  assert.deepEqual(JSON.parse(JSON.stringify(detail.recentRequests[1])),{timestamp,model:'[redacted]',success:true});
  assert.doesNotMatch(JSON.stringify(detail),/private|fixture-(?:active|environment)-key|clientSessionId|omp-[a-f0-9]{32}/);
  const empty=await browseSessions(config,key,{id:session.id},(async input=>{
    assert.equal(new URL(String(input)).search,'');
    return Response.json({session});
  }) as typeof fetch,signal,envKey);
  assert.ok('recentRequests' in empty);
  assert.deepEqual(empty.recentRequests,[]);
});

test('recent request history rejects a different raw id or current tag without falling back to an unfiltered call',async()=>{
  const signal=new AbortController().signal;
  for(const record of [{...second,clientSessionId:tag},session,{...session,clientSessionId:'different-scope'}]){
    let calls=0;
    const fetchDetail=(async input=>{
      calls++;
      assert.equal(new URL(String(input)).search,'');
      return Response.json({session:record,recentRequests:[{model:'private-unrelated'}]});
    }) as typeof fetch;
    await assert.rejects(browseSessions(config,'fixture-key',{id:session.id},fetchDetail,signal,undefined,tag),error=>
      /match|invalid shape|filter/i.test(String(error))&&!/private-unrelated|different-scope/.test(String(error)));
    assert.equal(calls,1);
  }
});

test('invalid session read parameters cannot put credentials in URLs or request unbounded pages',async()=>{
  const key='fixture-active-key',envKey='fixture-environment-key';
  let calls=0;
  const send=(async()=>{calls++;return Response.json({});}) as typeof fetch;
  const signal=new AbortController().signal;
  for(const read of [{id:`s:${key}`},{id:`s:${envKey}`},{id:'..'},{id:'key/foo'},
    {offset:Number.MAX_SAFE_INTEGER,limit:2},{offset:-1,limit:2},{offset:0.5,limit:2},{offset:0,limit:0},{offset:0,limit:101}]){
    await assert.rejects(browseSessions(config,key,read,send,signal,envKey),/invalid/i);
  }
  for(const invalidTag of ['',key,envKey,'omp-zyx']){
    await assert.rejects(browseSessions(config,key,{offset:0,limit:2},send,signal,envKey,invalidTag),/invalid/i);
    await assert.rejects(browseSessions(config,key,{id:session.id},send,signal,envKey,invalidTag),/invalid/i);
  }
  await assert.rejects(browseSessions(config,tag,{id:session.id},send,signal,envKey,tag),/invalid/i);
  assert.equal(calls,0);
});

test('session browsing stops a pending request on caller cancellation or the configured deadline',async()=>{
  const short=readConfig({OMNIROUTE_BASE_URL:config.baseUrl,OMNIROUTE_TIMEOUT_MS:'100'});
  const caller=new AbortController();
  let sent:AbortSignal|null|undefined,calls=0;
  const pending=(async (_input,init)=>{
    calls++;
    sent=init?.signal;
    return new Promise<Response>(()=>{});
  }) as typeof fetch;
  const result=browseSessions(config,'fixture-key',{offset:2,limit:2},pending,caller.signal);
  caller.abort();
  await assert.rejects(result,{code:'cancelled'});
  assert.equal(sent?.aborted,true);
  await assert.rejects(browseSessions(config,'fixture-key',{id:session.id},pending,caller.signal),{code:'cancelled'});
  assert.equal(calls,1);
  await assert.rejects(browseSessions(short,'fixture-key',{id:session.id},pending,new AbortController().signal),{code:'timeout'});
  assert.equal(sent?.aborted,true);
  assert.equal(calls,2);
});

const transcriptId='as_abc';
const transcriptRow=(id:number)=>({id,sessionId:transcriptId,apiKeyId:'private-key-id',
  timestamp:'2026-11-10T00:00:00Z',provider:'codex',model:'gpt-example',success:true,truncated:false,
  user:null,assistant:null,tools:[]});
const transcriptPayload=(messages:unknown[],nextCursor:unknown=null)=>({sessionId:transcriptId,capturing:true,messages,nextCursor});

test('transcripts read one exact key-scoped page and project only safe viewer fields',async()=>{
  const calls:string[]=[];
  const fetchImpl=(async(url,init)=>{
    calls.push(String(url));
    assert.equal(init?.method,'GET');
    assert.equal(new Headers(init?.headers).get('authorization'),'Bearer secret');
    return Response.json(transcriptPayload([
      {...transcriptRow(6),user:'hi \u001b[31mred\u001b[0m\u001b]0;title\u0007 there',assistant:'ok\r\nline2\ttext\u2028\u2029\u202e\n',
        tools:['search','secret','env-key'],upstreamDetails:'private-metadata'},
      {...transcriptRow(5),user:'the secret and env-key',success:false,truncated:true},
    ],5));
  }) as typeof fetch;
  const page=await fetchSessionMessages(config,'secret',transcriptId,{limit:2,cursor:7,order:'desc'},fetchImpl,undefined,'env-key');
  assert.deepEqual(calls,[`${config.baseUrl}/me/sessions/as_abc/messages?limit=2&cursor=7&order=desc`]);
  assert.deepEqual(page,{capturing:true,nextCursor:5,omitted:0,turns:[
    {id:6,at:'2026-11-10T00:00:00Z',provider:'codex',model:'gpt-example',ok:true,truncated:false,
      user:'hi red there',assistant:'ok\nline2\ttext',tools:['search','[redacted]','[redacted]']},
    {id:5,at:'2026-11-10T00:00:00Z',provider:'codex',model:'gpt-example',ok:false,truncated:true,
      user:'the [redacted] and [redacted]',assistant:undefined,tools:[]},
  ]});
  assert.doesNotMatch(JSON.stringify(page),/private-|sessionId|apiKeyId|secret|env-key|\\u001b/);
});

test('transcripts reject a wrong session, invalid rows, and unreliable cursor boundaries',()=>{
  const first=transcriptRow(6),second=transcriptRow(5);
  const query={limit:2,cursor:7,order:'desc'} as const;
  for(const payload of [
    {...transcriptPayload([first]),sessionId:'other'},
    {...transcriptPayload([first]),capturing:undefined},
    transcriptPayload([first,second,transcriptRow(4)]),
    transcriptPayload([second,first]),transcriptPayload([first,first]),
    transcriptPayload([transcriptRow(7)]),transcriptPayload([transcriptRow(Number.MAX_SAFE_INTEGER+1)]),
    transcriptPayload([{...first,sessionId:'other'}]),transcriptPayload([{...first,user:{}}]),
    transcriptPayload([{...first,assistant:undefined}]),transcriptPayload([{...first,tools:'search'}]),
    ...[0,1.5,'5',4].map(cursor=>transcriptPayload([first,second],cursor)),transcriptPayload([],5),
  ])assert.throws(()=>mapTranscript(payload,transcriptId,query,[]),/invalid shape/);
  const ascending=mapTranscript(transcriptPayload([second,first]),transcriptId,{cursor:4},[]);
  assert.deepEqual(ascending.turns.map(turn=>turn.id),[5,6]);
  assert.throws(()=>mapTranscript(transcriptPayload([second,first]),transcriptId,{cursor:5},[]),/invalid shape/);
  assert.throws(()=>mapTranscript({...transcriptPayload([]),error:'private-error'},transcriptId,{},[]),
    e=>/refused or failed/.test(String(e))&&!String(e).includes('private-error'));
});

test('transcripts clip individual fields and page by displayed UTF-8 bytes without skipping turns',()=>{
  const messages=Array.from({length:20},(_,i)=>({...transcriptRow(i+1),user:'é'.repeat(6000),assistant:'あ'.repeat(4000),
    tools:Array.from({length:21},(_,i)=>`tool-${i}`)}));
  const page=mapTranscript(transcriptPayload(messages,20),transcriptId,{},[]);
  assert.equal(page.turns[0].user?.length,4000);
  assert.equal(page.turns[0].tools.length,20);
  assert.equal(page.turns.length,13); // 20,000 UTF-8 bytes per displayed turn.
  assert.equal(page.omitted,7);
  assert.equal(page.nextCursor,13);
  const next=mapTranscript(transcriptPayload(messages.slice(13)),transcriptId,{cursor:page.nextCursor},[]);
  assert.deepEqual(next.turns.map(turn=>turn.id),[14,15,16,17,18,19,20]);
  assert.equal(next.nextCursor,undefined);
  assert.equal(mapTranscript(transcriptPayload(messages),transcriptId,{},[]).nextCursor,13);
  assert.throws(()=>mapTranscript(transcriptPayload([...messages.slice(0,19),{...messages[19],sessionId:'other'}],20),
    transcriptId,{},[]),/invalid shape/);
  const disabled=mapTranscript({...transcriptPayload([transcriptRow(1)]),capturing:false},transcriptId,{},[]);
  assert.equal(disabled.capturing,false);
  assert.deepEqual(disabled.turns.map(turn=>turn.id),[1]);
});

test('transcript fetch rejects private and unsafe IDs locally and reports fixed gateway failures',async()=>{
  const calls:string[]=[];
  const fetchImpl=(async(input)=>{calls.push(String(input));return Response.json(transcriptPayload([]));}) as typeof fetch;
  for(const id of ['bad id','..','.','a%2Fb','as_secret','as_env-key','a\n'])
    await assert.rejects(fetchSessionMessages(config,'secret',id,{},fetchImpl,undefined,'env-key'),/Invalid session id/);
  const aborted=AbortSignal.abort();
  await assert.rejects(fetchSessionMessages(config,'secret',transcriptId,{},fetchImpl,aborted),{code:'cancelled'});
  assert.deepEqual(calls,[]);
  for(const [status,message] of [[401,/authentication failed/],[403,/require the self:usage key scope/],
    [404,/gateway does not offer session transcripts/],[400,/request failed \(HTTP 400\)/],[503,/request failed \(HTTP 503\)/]] as const){
    const fetchError=(async(input)=>{calls.push(String(input));return new Response('private-gateway-text',{status});}) as typeof fetch;
    await assert.rejects(fetchSessionMessages(config,'secret',transcriptId,{},fetchError),
      e=>message.test(String(e))&&!String(e).includes('private-gateway-text'));
  }
  assert.deepEqual(calls,Array(5).fill(`${config.baseUrl}/me/sessions/as_abc/messages`));
});

test('transcript fetch preserves encoded session IDs and the gateway response byte cap',async()=>{
  const calls:string[]=[];
  const fetchImpl=(async(input)=>{
    calls.push(String(input));
    return new Response('private transcript body',{headers:{'content-length':String(5*1024*1024+1)}});
  }) as typeof fetch;
  await assert.rejects(fetchSessionMessages(config,'secret','key:abc',{limit:1},fetchImpl),{code:'too-large'});
  assert.deepEqual(calls,[`${config.baseUrl}/me/sessions/key%3Aabc/messages?limit=1`]);
});
