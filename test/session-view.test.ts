import test from 'node:test';
import assert from 'node:assert/strict';
import {readConfig} from '../src/catalog.ts';
import {fetchSessionDetail,type AgentSessionSummary} from '../src/sessions.ts';
import {usageView} from '../src/usage-view.ts';
const config=readConfig({OMNIROUTE_BASE_URL:'http://127.0.0.1:20128/proxy/v1'});
const session={id:'key:abc',client:'omp',projectName:'demo',lastModel:'claude-x',firstSeenAt:'2026-12-17T09:00:00Z',lastSeenAt:'2026-12-17T10:03:07Z',
  requestCount:120,errorCount:1,tokens:{input:100,output:10,cacheRead:40,cacheCreation:5,uncachedInput:55,reasoning:2,total:110},costUsd:1.5,unpricedCount:0};
const titled=(report:Parameters<typeof usageView>[0])=>usageView(report,'sessions');

test('session pages title the reported offset and total instead of first-page counts',()=>{
  const page:AgentSessionSummary[]=Array.from({length:10},(_,i)=>({id:`s${i}`,requestCount:1}));
  assert.match(titled({sessions:page,total:30,limit:10,offset:20}).title,/21–30 of 30/);
  assert.match(titled({sessions:page,total:1500,limit:10,offset:1000}).title,/1,001–1,010 of 1,500/);
  assert.match(titled({sessions:page.slice(0,1),total:30,offset:20}).title,/21 of 30/);
  const partial=titled({sessions:page.slice(0,9),total:30,offset:20,incomplete:true});
  assert.match(partial.title,/9 shown.*21.*30.*partial/);
  assert.doesNotMatch(partial.title,/21–29/);
  assert.doesNotMatch(titled({sessions:page,total:25,offset:20}).title,/of 25/);
  assert.doesNotMatch(titled({sessions:page,total:25,offset:Number.MAX_SAFE_INTEGER}).title,/9,007/);
  assert.match(titled({sessions:page.slice(0,2),total:5}).title,/2 shown of 5/);
  assert.match(titled({sessions:[],total:30,limit:10,offset:30}).empty,/this page/);
  assert.match(titled({sessions:[],total:0,limit:20,offset:0}).title,/0 total/);
});

test('recent requests keep gateway order and separate outcome flags, status, unknowns and zero timings',async()=>{
  const detail=await fetchSessionDetail(config,'sk-private-test-key',session.id,(async()=>Response.json({
    session:{...session,clientSessionId:'omp-private-tag',accountId:'acct-private'},
    recentRequests:[
      {timestamp:'2026-12-17T10:03:07.123Z',provider:'anthropic',model:'claude-x',status:200,success:true,latencyMs:1234,ttftMs:0,
        tokens:{input:10,output:0,cacheRead:0,cacheCreation:3,uncachedInput:7,reasoning:0},connectionId:'conn-private',path:'/v1/private'},
      {timestamp:'2026-12-17 10:04:00',provider:'openai',model:'gpt-x',status:429,success:false,latencyMs:0},
      {timestamp:'private text, not a date',status:null,success:null},
      {model:'m',status:'503'},
      {model:'m',success:true,latencyMs:12.5,ttftMs:3},
    ]})) as unknown as typeof fetch);
  const view=usageView(detail,'sessions');
  assert.match(view.title,/Recent requests.*demo/);
  assert.deepEqual(view.rows.map(r=>r.cells),[
    ['claude-x','12-17 10:03:07','OK · 200','1,234 ms','0 ms*'],
    ['gpt-x','12-17 10:04:00','Failed · 429','0 ms*','—'],
    ['—','—','Unknown','—','—'],
    ['m','—','Status 503','—','—'],
    ['m','—','OK','12.5 ms','3 ms'],
  ]);
  const details=view.rows[0].details.join(' ');
  assert.match(details,/2026-12-17T10:03:07\.123Z.*anthropic.*10 input.*0 output/);
  assert.match(details,/0 read.*3 write.*7 uncached.*0 reasoning/);
  assert.match(view.rows[2].details.join(' '),/Tokens: not reported/);
  assert.deepEqual(view.stats,[['Shown','5 of 120'],['Failed','1'],['Outcome unknown','2']]);
  assert.match(view.notes.join(' '),/50 recent.*not a billing history.*0 ms.*default.*no per-request cost/i);
  assert.match(view.section?.lines.join(' ')??'',/key:abc.*40 read.*5 write.*110.*\$1\.5/);
  assert.doesNotMatch(JSON.stringify(view),/private|conn-|acct-|clientSessionId/);
});

test('empty recent activity names the session and states the recent-only limit',()=>{
  const view=usageView({session:{id:'as_abc',requestCount:0},recentRequests:[]},'sessions');
  assert.match(view.title,/as_abc/);
  assert.equal(view.rows.length,0);
  assert.match(view.empty,/No recent requests/);
  assert.match(view.section?.lines.join(' ')??'',/Requests: 0.*Total tokens: —.*cost: —/);
  // An unknown session total never claims older requests or a denominator.
  assert.deepEqual(usageView({session:{id:'as_abc'},recentRequests:[{model:'m'}]},'sessions').stats?.[0],['Shown','1']);
});
