import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readConfig} from '../src/catalog.ts';
import {GatewayError,requestOperation} from '../src/gateway.ts';
import {managementCommands,runCacheHealth,runCacheStats,runComboHealth,runRouteExplain,runSearchAnalytics,runUsageByRun} from '../src/management.ts';
import type {Operation,OperationReport} from '../src/operations.ts';

function mockOp(opts:{managementApi?:boolean;confirm?:boolean;interactive?:boolean;respond?:(path:string,options?:unknown)=>unknown}={}) {
  const calls:[string,unknown][]=[];
  const reports:OperationReport[]=[];
  const notices:[string,string|undefined][]=[];
  const confirmations:string[]=[];
  const config=readConfig({
    OMNIROUTE_BASE_URL:'https://fixture.invalid/v1',
    ...(opts.managementApi?{OMNIROUTE_MANAGEMENT_API:'true'}:{}),
  });
  const op={
    ctx:{hasUI:true,mode:'tui',agent:{kind:'main'},isIdle:()=>true,hasPendingMessages:()=>false,
      ui:{confirm:async()=>opts.confirm??true},
      sessionModes:{getState:()=>({plan:{status:'inactive'}})}},
    config,
    scopedResilienceReset:true,
    interactive:opts.interactive??true,
    fromTool:false,
    background:false,
    signal:new AbortController().signal,
    sessionTag:'omp-0123456789abcdef0123456789abcdef',
    requests:[{requestId:'req_latest_1'}],
    current:()=>true,
    hasSecret:(v:string)=>v.includes('secret-key'),
    safe:(v:unknown)=>String(v??'').slice(0,160),
    notify:(msg:string,level?:string)=>{notices.push([msg,level]);},
    confirm:async(title:string,detail:string)=>{confirmations.push(`${title}\n${detail}`);return opts.confirm??true;},
    report:async(r:OperationReport)=>{reports.push(r);},
    request:async(path:string,options?:unknown,ready?:()=>boolean)=>{
      if(ready && !ready())throw new GatewayError('No gateway request was sent','config');
      calls.push([path,options]);
      return opts.respond?opts.respond(path,options):{ok:true,hits:42};
    },
  } as unknown as Operation;
  return {op,calls,reports,notices,confirmations};
}

test('management handlers refuse when OMNIROUTE_MANAGEMENT_API is false',async()=>{
  const h=mockOp({managementApi:false});
  await runUsageByRun(h.op,'');
  await runRouteExplain(h.op,'');
  await runCacheHealth(h.op,'');
  await runComboHealth(h.op,'');
  await runCacheStats(h.op,'');
  await runSearchAnalytics(h.op,'');
  assert.equal(h.calls.length,0);
  assert.equal(h.notices.length,6);
  assert.ok(h.notices.every(([msg,lvl])=>lvl==='warning' && /OMNIROUTE_MANAGEMENT_API=true/.test(msg)));
});

test('management handlers query exact endpoints with safe defaults and confirmation for DELETE',async()=>{
  const h=mockOp({managementApi:true,respond:(path)=>{
    if(path==='api/usage/combo-health')return {combos:[{name:'fast-combo',status:'healthy',latencyMs:120}]};
    return {requests:5,secretLeak:'secret-key',nested:{hitRate:0.92}};
  }});
  await runUsageByRun(h.op,'');
  await runRouteExplain(h.op,'');
  await runCacheHealth(h.op,'');
  await runComboHealth(h.op,'');
  await runCacheStats(h.op,'');
  await runCacheStats(h.op,'clear');
  await runSearchAnalytics(h.op,'');
  assert.deepEqual(h.calls.map(([p,o])=>[p,(o as {method?:string})?.method]),[
    ['api/usage/by-run','GET'],
    ['api/usage/route-explain/req_latest_1','GET'],
    ['api/usage/cache-health','GET'],
    ['api/usage/combo-health','GET'],
    ['api/cache/stats','GET'],
    ['api/cache/stats','DELETE'],
    ['search/analytics','GET'],
  ]);
  assert.equal(h.reports.length,7);
  assert.doesNotMatch(JSON.stringify(h.reports),/secret-key/);
  assert.match(JSON.stringify(h.reports[3]),/fast-combo/);
  assert.deepEqual((h.calls[3][1] as {query?:Record<string,string>})?.query,{range:'24h'});
});

test('management 403 error maps to clear management-key guidance without leaking internals',async()=>{
  const h=mockOp({managementApi:true,respond:()=>{throw new GatewayError('private','http',403);}});
  await assert.rejects(runCacheHealth(h.op,''),e=>e instanceof GatewayError && e.status===403 && /management-scoped API key/i.test(e.message) && !e.message.includes('private'));
});

test('combo-health sends required range, supports --range/--combo, and maps OmniRoute comboHealth fields',async()=>{
  const comboCmd=managementCommands.find(c=>c.name==='usage combo-health');
  assert.ok(comboCmd);
  assert.equal(comboCmd.noArguments,undefined);
  assert.deepEqual(comboCmd.complete?.('--range 2'),['--range 24h']);

  const comboUuid1='11111111-2222-4333-8444-555555555555';
  const comboUuid2='22222222-3333-5444-9555-666666666666';
  const h=mockOp({managementApi:true,respond:()=>({
    combos:[{
      comboId:comboUuid1,
      comboName:'coding-primary',
      strategy:'priority',
      models:['cc/claude-sonnet-5-6','cx/gpt-6.2-sol'],
      targetHealth:{status:'healthy',healthy:2,total:2},
      quotaHealth:{status:'ok',remainingPercent:85},
      usageSkew:{maxShare:0.72,skewed:false},
      performance:{avgLatencyMs:420,errorRate:0.01,requests:50},
    }],
  })});

  await runComboHealth(h.op,'');
  await runComboHealth(h.op,`--range 7d --combo ${comboUuid1}`);
  assert.deepEqual(h.calls.map(([,o])=>(o as {query?:Record<string,string>}).query),[
    {range:'24h'},
    {range:'7d',comboId:comboUuid1},
  ]);
  const report=h.reports[0];
  assert.deepEqual(report.headers,['Combo','Strategy','Health','Performance']);
  assert.equal(report.rows.length,1);
  assert.equal(report.rows[0].cells[0],'coding-primary');
  assert.equal(report.rows[0].cells[1],'priority');
  assert.match(report.rows[0].cells[2],/targets:.*healthy.*quota:.*ok/);
  assert.match(report.rows[0].cells[3],/avgLatencyMs=420/);
  const detailText=report.rows[0].details?.join('\n')??'';
  assert.match(detailText,new RegExp(`comboId: ${comboUuid1}`));
  assert.match(detailText,/models: cc\/claude-sonnet-5-6, cx\/gpt-6\.2-sol/);
  assert.match(detailText,/usageSkew: maxShare=0\.72, skewed=no/);

  // Single combo root object shape with nested OmniRoute targetHealth / quotaHealth.providers / usageSkew.modelDistribution arrays.
  const nested=mockOp({managementApi:true,respond:()=>({
    comboId:comboUuid2,
    comboName:'fast-fallback',
    strategy:'round-robin',
    models:['cc/claude-sonnet-5-6','cx/gpt-6.2-sol'],
    targetHealth:[
      {model:'cc/claude-sonnet-5-6',status:'healthy',circuitState:'closed',successRate:0.99,requests:42},
      {model:'cx/gpt-6.2-sol',status:'degraded',circuitState:'open',errorRate:0.4,requests:8,note:'secret-key'},
    ],
    quotaHealth:{
      status:'warning',
      providers:[
        {provider:'codex',status:'exhausted',remainingPercent:0},
        {provider:'claude',status:'ok',remainingPercent:85},
      ],
    },
    usageSkew:{
      skewed:true,
      maxShare:0.84,
      modelDistribution:[
        {model:'cc/claude-sonnet-5-6',share:0.84,requests:42},
        {model:'cx/gpt-6.2-sol',share:0.16,requests:8},
      ],
    },
    performance:{avgLatencyMs:180,requests:50},
  })});
  await runComboHealth(nested.op,`--range 1h --combo ${comboUuid2}`);
  const nestedRow=nested.reports[0].rows[0];
  assert.equal(nestedRow.cells[0],'fast-fallback');
  assert.equal(nestedRow.cells[1],'round-robin');
  assert.match(nestedRow.cells[2],/targets:.*cc\/claude-sonnet-5-6.*healthy.*cx\/gpt-6\.2-sol.*degraded/);
  assert.match(nestedRow.cells[2],/quota:.*codex.*exhausted.*claude.*ok/);
  assert.match(nestedRow.cells[2],/skew:.*modelDistribution=cc\/claude-sonnet-5-6.*0\.84/);
  assert.doesNotMatch(nestedRow.cells[2],/\b2 items\b/);
  const nestedDetails=nestedRow.details?.join('\n')??'';
  assert.match(nestedDetails,/targetHealth\[0\]: cc\/claude-sonnet-5-6.*circuitState=closed/);
  assert.match(nestedDetails,/targetHealth\[1\]: cx\/gpt-6\.2-sol.*circuitState=open/);
  assert.match(nestedDetails,/quotaHealth\.providers\[0\]: codex.*remainingPercent=0/);
  assert.match(nestedDetails,/quotaHealth\.providers\[1\]: claude.*remainingPercent=85/);
  assert.match(nestedDetails,/usageSkew\.modelDistribution\[0\]: cc\/claude-sonnet-5-6.*share=0\.84/);
  assert.match(nestedDetails,/usageSkew\.modelDistribution\[1\]: cx\/gpt-6\.2-sol.*share=0\.16/);
  assert.doesNotMatch(JSON.stringify(nested.reports[0]),/\b2 items\b|secret-key/);

  // Invalid args and non-UUID combo IDs warn without sending requests.
  const bad=mockOp({managementApi:true});
  for(const input of [
    '--range 2h','--unknown x','--combo secret-key','--range','--range 1h --range 24h',
    '--combo combo_1','--combo fast-combo',
    '--combo 11111111-2222-6333-8444-555555555555', // version 6 (not v1-v5)
    '--combo 11111111-2222-4333-0444-555555555555', // invalid variant nibble
  ]){
    await runComboHealth(bad.op,input);
  }
  assert.equal(bad.calls.length,0);
  assert.equal(bad.notices.length,9);
});

test('usage by-run maps OmniRoute costLedger fields, fallback names, and <lane>/<run-id> validation',async()=>{
  const h=mockOp({managementApi:true,respond:()=>({
    runId:'main/omp-0123456789abcdef0123456789abcdef',
    totalCostUsd:0.0157,
    rows:[
      // Live OmniRoute costLedger.ts shape
      {
        model:'cc/claude-sonnet-5-6',
        provider:'claude',
        tokensInput:2400,
        tokensOutput:510,
        tokensCacheRead:1200,
        tokensCacheCreation:300,
        tokensReasoning:90,
        amountUsd:0.01,
        requestId:'req_ledger_1',
        timestamp:'2026-12-23T11:20:00Z',
      },
      // Legacy / fallback field names
      {
        model:'cc/claude-haiku-5-5',
        provider:'claude',
        inputTokens:1200,
        outputTokens:340,
        costUsd:0.0042,
        latencyMs:412.4,
        status:200,
        requestId:'req_1',
      },
      {
        served_model:'cx/gpt-6.2-sol',
        upstream_provider:'codex',
        prompt_tokens:500,
        completion_tokens:100,
        cost_usd:0.0015,
        duration_ms:850,
        http_status:200,
        note:'contains secret-key',
      },
    ],
  })});
  await runUsageByRun(h.op,'main/omp-0123456789abcdef0123456789abcdef');
  assert.equal(h.reports.length,1);
  assert.deepEqual((h.calls[0][1] as {query?:Record<string,string>})?.query,{run_id:'main/omp-0123456789abcdef0123456789abcdef'});
  const report=h.reports[0];
  assert.deepEqual(report.headers,['Model','Provider','Tokens (in/out)','Cost','Request / Status']);
  assert.equal(report.rows.length,3);
  assert.deepEqual(report.rows[0].cells,[
    'cc/claude-sonnet-5-6',
    'claude',
    '2,400 / 510 (cache-r 1,200, cache-w 300, rsn 90)',
    '$0.01',
    'req_ledger_1 · 2026-12-23T11:20:00Z',
  ]);
  assert.deepEqual(report.rows[1].cells,['cc/claude-haiku-5-5','claude','1,200 / 340','$0.0042','200 · 412ms']);
  assert.deepEqual(report.rows[2].cells,['cx/gpt-6.2-sol','codex','500 / 100','$0.0015','200 · 850ms']);
  assert.doesNotMatch(JSON.stringify(report),/3 items/);
  assert.doesNotMatch(JSON.stringify(report),/secret-key/);

  // Accepts <lane>/<run-id> up to 256 chars; rejects traversal, leading/trailing '/', empty segments, whitespace, and >256 chars.
  const longRun=`lane-a/${'r'.repeat(249)}`;
  assert.equal(longRun.length,256);
  const longOk=mockOp({managementApi:true,respond:()=>({runId:longRun,rows:[]})});
  await runUsageByRun(longOk.op,longRun);
  assert.equal(longOk.calls.length,1);
  assert.equal(longOk.reports[0].rows.length,0);
  assert.match(longOk.reports[0].empty??'',/No usage records/);

  const badRun=mockOp({managementApi:true});
  for(const invalid of ['../escape','lane/../run','/leading','trailing/','lane//run','./run','lane/./run','has space','a\tb',`lane/${'x'.repeat(252)}`]){
    await runUsageByRun(badRun.op,invalid);
  }
  assert.equal(badRun.calls.length,0);
  assert.equal(badRun.notices.length,10);
});

function routeReset(){
  const command=managementCommands.find(c=>c.name==='route reset');
  assert.ok(command,'route reset is available as a management command');
  return command.run;
}

test('route reset refuses without opt-in, outside a terminal, or when declined',async()=>{
  const run=routeReset();
  const off=mockOp();
  await run(off.op,'codex');
  assert.match(off.notices[0]?.[0]??'',/management API is disabled/);
  assert.deepEqual(off.confirmations,[]);
  assert.deepEqual(off.calls,[]);

  const rpc=mockOp({managementApi:true});
  Object.assign(rpc.op.ctx,{mode:'rpc'});
  await run(rpc.op,'codex');
  assert.match(rpc.notices[0]?.[0]??'',/requires an idle main OMP terminal/);
  assert.deepEqual(rpc.confirmations,[]);
  assert.deepEqual(rpc.calls,[]);

  const declined=mockOp({managementApi:true,confirm:false});
  await run(declined.op,'codex');
  assert.match(declined.confirmations[0]??'',/codex/);
  assert.deepEqual(declined.calls,[]);
});

test('approved route reset confirms its exact scope and reports the scoped POST result',async()=>{
  const run=routeReset();
  const sent:unknown[]=[];
  const h=mockOp({managementApi:true,respond:(path,options)=>requestOperation(h.op.config,'fixture-key',async(url,init)=>{
    sent.push([new URL(String(url)).pathname,init?.method,JSON.parse(String(init?.body))]);
    return Response.json({ok:true,resetCount:0,message:'Reset 0 circuit breaker(s) and model lockouts'});
  },path,options as Parameters<typeof requestOperation>[4])});
  await run(h.op,'codex --connection conn_1 --model "vendor/model:small"');
  assert.equal(h.confirmations.length,1);
  for(const text of ['codex','conn_1','vendor/model:small','circuit-breaker','lock','gateway'])assert.ok(h.confirmations[0].includes(text),text);
  assert.deepEqual(sent,[['/api/resilience/reset','POST',{provider:'codex',connectionId:'conn_1',model:'vendor/model:small'}]]);
  assert.deepEqual(h.reports[0]?.rows.map(r=>r.cells),[
    ['ok','yes'],['resetCount','0'],['message','Reset 0 circuit breaker(s) and model lockouts'],
  ]);
});

test('route reset rejects invalid or secret scopes and rechecks eligibility before dispatch',async()=>{
  const run=routeReset();
  const h=mockOp({managementApi:true});
  for(const args of ['','--model mod','codex --model','codex --unknown x','codex --connection c1 --connection c2',
    'codex --model " "','codex --connection --model m','secret-key','codex --connection secret-key','codex --model secret-key',
    'codex --model '+ 'm'.repeat(1024)])await run(h.op,args);
  assert.deepEqual(h.confirmations,[]);
  assert.deepEqual(h.calls,[]);
  assert.doesNotMatch(JSON.stringify(h.notices),/secret-key/);
  h.op.confirm=async()=>{Object.assign(h.op.ctx,{isIdle:()=>false});return true;};
  await assert.rejects(run(h.op,'codex'),/No gateway request was sent/);
  assert.deepEqual(h.calls,[]);
});

test('route reset keeps management-key errors friendly and reports empty success',async()=>{
  const run=routeReset();
  for(const [status,message] of [[401,/requires authentication/],[403,/management-scoped API key/],[400,/HTTP 400/]] as const){
    const h=mockOp({managementApi:true,respond:(path,options)=>requestOperation(h.op.config,'fixture-key',async()=>
      Response.json({error:'private response detail'},{status}),path,options as Parameters<typeof requestOperation>[4])});
    await assert.rejects(run(h.op,'codex'),error=>error instanceof GatewayError && error.status===status &&
      message.test(error.message) && !error.message.includes('private response detail'));
  }
  for(const [status,body] of [[200,null],[200,''],[204,null]] as const){
    const h=mockOp({managementApi:true,respond:(path,options)=>requestOperation(h.op.config,'fixture-key',async()=>
      new Response(body,{status}),path,options as Parameters<typeof requestOperation>[4])});
    await run(h.op,'codex');
    assert.deepEqual(h.reports[0]?.rows.map(r=>r.cells),[['Result','Completed']]);
  }
});

test('usage session-reports enforces management opt-in, validates flags, and formats session report rows',async()=>{
  const run=managementCommands.find(c=>c.name==='usage session-reports')!.run;
  const off=mockOp();
  await run(off.op,'');
  assert.match(off.notices[0]?.[0]??'',/management API is disabled/);
  assert.deepEqual(off.calls,[]);

  const invalid=mockOp({managementApi:true});
  const rejectFilters=async(args:string)=>{
    await run(invalid.op,args);
    assert.deepEqual(invalid.calls,[]);
  };
  for(const args of ['--sort bogus','--limit 0','--limit 101','--outcome bad','--from 2026-12-30T12:00:00Z --to 2026-12-30T11:00:00Z',
    '--provider secret-key',`--search ${'x'.repeat(201)}`])await rejectFilters(args);
  for(const flag of ['--from','--to'])for(const value of ['2026-12-01','2026-12-01T00:00:00','2026-12-01T00:00:00+0530','2026-12-01T25:00:00Z']){
    await rejectFilters(`${flag} ${value}`);
  }
  assert.doesNotMatch(JSON.stringify(invalid.notices),/secret-key/);

  const from='2026-12-01T00:00:00+02:00',to='2026-12-01T00:00:00Z',search='x'.repeat(200);
  const h=mockOp({managementApi:true,respond:async(path,options)=>{
    assert.equal(path,'api/reports/sessions');
    assert.deepEqual(options,{method:'GET',query:{sort:'cost',limit:'10',provider:'claude',from,to,search}});
    return {total:1,sessions:[{sessionId:'sess-1',mainModel:'claude/claude-sonnet-5-5',requests:12,errors:1,tokens:{total:42000},costUsd:0.42,windowLastSeenAt:'2026-12-30T10:00:00.000Z'}]};
  }});
  await run(h.op,`--sort cost --limit 10 --provider claude --from ${from} --to ${to} --search ${search}`);
  assert.equal(h.reports.length,1);
  assert.deepEqual(h.reports[0]?.rows.map(r=>r.cells),[
    ['sess-1','claude/claude-sonnet-5-5','12','1','42,000','$0.42','2026-12-30T10:00:00.000Z'],
  ]);
  assert.match(h.reports[0]?.notes?.join(' ')??'',/Showing 1 of 1 matching session/);
});
