import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readConfig} from '../src/catalog.ts';
import {GatewayError} from '../src/gateway.ts';
import {managementCommands,runCacheHealth,runCacheStats,runComboHealth,runRouteExplain,runSearchAnalytics,runUsageByRun} from '../src/management.ts';
import type {Operation,OperationReport} from '../src/operations.ts';

function mockOp(opts:{managementApi?:boolean;confirm?:boolean;interactive?:boolean;respond?:(path:string,options?:unknown)=>unknown}={}) {
  const calls:[string,unknown][]=[];
  const reports:OperationReport[]=[];
  const notices:[string,string|undefined][]=[];
  const config=readConfig({
    OMNIROUTE_BASE_URL:'https://fixture.invalid/v1',
    ...(opts.managementApi?{OMNIROUTE_MANAGEMENT_API:'true'}:{}),
  });
  const op={
    ctx:{hasUI:true,mode:'tui',agent:{kind:'main'},isIdle:()=>true,hasPendingMessages:()=>false,
      ui:{confirm:async()=>opts.confirm??true},
      sessionModes:{getState:()=>({plan:{status:'inactive'}})}},
    config,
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
    confirm:async()=>opts.confirm??true,
    report:async(r:OperationReport)=>{reports.push(r);},
    request:async(path:string,options?:unknown)=>{
      calls.push([path,options]);
      return opts.respond?opts.respond(path,options):{ok:true,hits:42};
    },
  } as unknown as Operation;
  return {op,calls,reports,notices};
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
  assert.equal(managementCommands.length,6);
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

  const h=mockOp({managementApi:true,respond:()=>({
    combos:[{
      comboId:'combo_1',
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
  await runComboHealth(h.op,'--range 7d --combo combo_1');
  assert.deepEqual(h.calls.map(([,o])=>(o as {query?:Record<string,string>}).query),[
    {range:'24h'},
    {range:'7d',comboId:'combo_1'},
  ]);
  const report=h.reports[0];
  assert.deepEqual(report.headers,['Combo','Strategy','Health','Performance']);
  assert.equal(report.rows.length,1);
  assert.equal(report.rows[0].cells[0],'coding-primary');
  assert.equal(report.rows[0].cells[1],'priority');
  assert.match(report.rows[0].cells[2],/targets:.*healthy.*quota:.*ok/);
  assert.match(report.rows[0].cells[3],/avgLatencyMs=420/);
  const detailText=report.rows[0].details?.join('\n')??'';
  assert.match(detailText,/comboId: combo_1/);
  assert.match(detailText,/models: cc\/claude-sonnet-5-6, cx\/gpt-6\.2-sol/);
  assert.match(detailText,/usageSkew: maxShare=0\.72, skewed=no/);

  // Single combo root object shape (when filtered by comboId) also maps cleanly.
  const single=mockOp({managementApi:true,respond:()=>({
    comboId:'combo_2',
    comboName:'fast-fallback',
    strategy:'round-robin',
    models:['zai/glm-5.3-flash'],
    targetHealth:{healthy:1,total:1},
    quotaHealth:{status:'ok'},
    usageSkew:{maxShare:1},
    performance:{avgLatencyMs:180},
  })});
  await runComboHealth(single.op,'--range 1h --combo combo_2');
  assert.equal(single.reports[0].rows[0].cells[0],'fast-fallback');
  assert.equal(single.reports[0].rows[0].cells[1],'round-robin');

  // Invalid args warn without sending requests.
  const bad=mockOp({managementApi:true});
  for(const input of ['--range 2h','--unknown x','--combo secret-key','--range','--range 1h --range 24h']){
    await runComboHealth(bad.op,input);
  }
  assert.equal(bad.calls.length,0);
  assert.equal(bad.notices.length,5);
});

test('usage by-run renders per-call rows[] details instead of collapsing rows to N items',async()=>{
  const h=mockOp({managementApi:true,respond:()=>({
    runId:'omp-0123456789abcdef0123456789abcdef',
    totalCostUsd:0.0057,
    rows:[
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
  await runUsageByRun(h.op,'');
  assert.equal(h.reports.length,1);
  const report=h.reports[0];
  assert.deepEqual(report.headers,['Model','Provider','Tokens (in/out)','Cost','Status / Latency']);
  assert.equal(report.rows.length,2);
  assert.deepEqual(report.rows[0].cells,['cc/claude-haiku-5-5','claude','1,200 / 340','$0.0042','200 · 412ms']);
  assert.deepEqual(report.rows[1].cells,['cx/gpt-6.2-sol','codex','500 / 100','$0.0015','200 · 850ms']);
  assert.doesNotMatch(JSON.stringify(report),/2 items/);
  assert.doesNotMatch(JSON.stringify(report),/secret-key/);

  // Empty rows array renders empty state cleanly.
  const empty=mockOp({managementApi:true,respond:()=>({runId:'run_empty',rows:[]})});
  await runUsageByRun(empty.op,'run_empty');
  assert.equal(empty.reports[0].rows.length,0);
  assert.match(empty.reports[0].empty??'',/No usage records/);
});
