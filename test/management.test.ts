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
});

test('management 403 error maps to clear management-key guidance without leaking internals',async()=>{
  const h=mockOp({managementApi:true,respond:()=>{throw new GatewayError('private','http',403);}});
  await assert.rejects(runCacheHealth(h.op,''),e=>e instanceof GatewayError && e.status===403 && /management-scoped API key/i.test(e.message) && !e.message.includes('private'));
});
