import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readConfig} from '../src/catalog.ts';
import {createUsageProvider,fetchUsageSnapshot} from '../src/usage.ts';
import {UsageInsights} from '../src/usage-insights.ts';
import {fetchSpend,mapSpend} from '../src/spend.ts';
import {usageView} from '../src/usage-view.ts';

const key='fixture-for-account-a',start=Date.parse('2026-12-17T08:00:00Z');
const config=readConfig({OMNIROUTE_BASE_URL:'https://fixture.invalid/team',OMNIROUTE_USAGE_SHARES:'true'});
const credential={provider:'omniroute',credential:{type:'api_key' as const,apiKey:key}};
const daily={range:'1d',generatedAt:new Date(start).toISOString(),coverage:{from:'2026-12-16T08:00:00Z',to:'2026-12-17T08:00:00Z',truncatedByRetention:false},
  summary:{requests:4,totalTokens:40,costUsd:10},daily:[{date:'2026-12-16',costUsd:7},{date:'2026-12-17',costUsd:3,listPriceUsd:200}],
  byModelTruncated:false,byModel:[{provider:'vendor',model:'one',costUsd:7.5,totalTokens:10},{provider:'vendor',model:'two',costUsd:2.5,totalTokens:30}]};

test('only live verified key IDs make opt-in deployment-specific pseudonyms; native request scope preserves the actual credential',async()=>{
 const fetchImpl:typeof fetch=async(input,init)=>{
  assert.equal(new Headers(init?.headers).get('authorization'),`Bearer ${key}`);
  return Response.json(String(input).endsWith('/me/status')?{apiKey:{id:'gateway-internal-key-id',email:'private@example.test',name:'leak',projectId:'wrong'}}:
    {allowed:true,apiKey:{id:'unverified'},personal:{dailySpentUsd:1,dailyLimitUsd:5}});
 };
 const native=async(usageIdentity:boolean,baseUrl=config.baseUrl,liveQuotaRefresh=true)=>{
  const provider=createUsageProvider({...config,usageIdentity,usageScope:'request',baseUrl,liveQuotaRefresh},fetchImpl,'env-unrelated',undefined,'19.7.0');
  assert.equal(provider.usesRequestKey,true);
  return provider.fetchUsage(credential,{fetch:fetchImpl});
 };
 assert.equal(createUsageProvider(config,fetchImpl,undefined,undefined,'19.5.1').usesRequestKey,false);
 const report=await native(true),id=report?.metadata?.accountId;
 assert.match(String(id),/^Key [a-f0-9]{16}$/);assert.equal((await native(true))?.metadata?.accountId,id);
 assert.notEqual((await native(true,'https://another.invalid/v1'))?.metadata?.accountId,id);
 assert.equal((await native(false))?.metadata?.accountId,undefined);assert.equal((await native(true,undefined,false))?.metadata?.accountId,undefined);
 assert.doesNotMatch(JSON.stringify(report),/private@|gateway-internal|wrong|fixture-for-account-a|unverified/);
});

test('explicit spend reads support scoped, complete per-model shares, not mixed quota or list-price counters',async t=>{
 t.mock.timers.enable({apis:['Date'],now:start});
 const insights=new UsageInsights(config);
 const spend=(extra:object={})=>fetchSpend(config,key,'1d',async()=>Response.json({...daily,...extra}));
 const report=await spend();
 insights.observeSpend(key,mapSpend(daily,'1d'));assert.equal(insights.signals(key),undefined);
 insights.observeSpend('other-key',report);assert.equal(insights.signals('other-key'),undefined);
 insights.observeSpend(key,report);assert.equal(insights.signals(key)?.dailyUsd,3);
 assert.equal(insights.signals(key)?.dailyLimit,undefined);
 assert.equal(insights.signals(key)?.dailyReset,Date.parse('2026-12-18T00:00:00Z'));
 const dashboard=usageView(report,'spend',{});
 assert.equal(dashboard.rows[0].fraction,.75);
 const native=async(version:string)=>{
  const fetchImpl=async()=>Response.json({allowed:true,personal:{dailySpentUsd:3,dailyLimitUsd:10}});
  return createUsageProvider(config,fetchImpl,undefined,insights,version).fetchUsage(credential,{fetch:fetchImpl});
 };
 const projection=await native('19.7.0');
 assert.equal(projection?.limits.find(limit=>limit.id==='personal:daily')?.modelUsages,undefined);
 const rows=projection?.limits.filter(limit=>limit.modelUsages?.length);
 assert.equal(rows?.length,2);assert.ok(rows?.every(row=>row.amount.limit===undefined && row.amount.usedFraction===undefined));
 assert.equal(rows?.find(row=>row.amount.unit==='usd')?.modelUsages?.[0].usedPercentage,75);
 assert.equal((await native('19.5.1'))?.limits.some(row=>row.modelUsages),false);
 for(const invalid of [{byModelTruncated:true},{byModel:daily.byModel.slice(0,1)},{range:'7d'},
  {coverage:{...daily.coverage,from:'2026-12-17T06:00:00Z'}},{coverage:{...daily.coverage,truncatedByRetention:true}},
  {byModel:[...daily.byModel,{provider:'p',model:'private@example.test',costUsd:0,totalTokens:0}]}]){
  assert.equal((await spend(invalid)).modelShares,undefined);
 }
 t.mock.timers.tick(300000);assert.equal(insights.signals(key),undefined);
 assert.equal((await native('19.7.0'))?.limits.some(row=>row.modelUsages),false);
});

test('invalid self-status window values never throw away a valid personal reading or stop dispatch',async t=>{
 t.mock.timers.enable({apis:['Date'],now:start});
 const live={...config,liveQuotaRefresh:true},insights=new UsageInsights(live);
 const generatedAt=new Date(start).toISOString(),resetAt=new Date(start+60_000).toISOString();
 const cap={source:'token_limit',metric:'tokens',scope:{type:'global',value:null},periodStartAt:generatedAt,resetAt,
  exceeded:true,used:100,limit:100};
 const limits=[{...cap,id:'broken',window:{toString:0}},{...cap,id:'nested',window:['daily']},
  {...cap,id:'model',window:['weekly'],scope:{type:'model',value:'cx/test'}}];
 const get:typeof fetch=async url=>Response.json(String(url).endsWith('/me/status')?{generatedAt,limits}:
  {allowed:true,personal:{dailyLimitUsd:10,dailySpentUsd:3,dailyWindowStartIso:generatedAt,dailyResetAtIso:resetAt}});
 const report=await fetchUsageSnapshot(live,key,get);
 insights.observe(key,report);
 const signals=insights.signals(key);
 assert.equal(signals?.dailyUsd,3);
 assert.equal(signals?.keyBlocked,undefined);assert.equal(signals?.blockedModels.size,0);
 const native=await createUsageProvider(live,get,undefined,insights,'19.7.1').fetchUsage(credential,{fetch:get});
 assert.deepEqual(native?.limits.map(row=>[row.id,row.amount.remaining]),[['personal:daily',7]]);
});

test('routing gates require current key or model enforcement, not raw account or metered snapshots',async t=>{
 t.mock.timers.enable({apis:['Date'],now:start});
 const live={...config,liveQuotaRefresh:true},insights=new UsageInsights(live);
 const resetAt=new Date(start+10000).toISOString(),periodStartAt='2026-12-17T03:00:00Z';
 const cap={id:'usage_limit:daily',source:'usage_limit',metric:'usd',window:'daily',scope:{type:'global',value:null},used:5,limit:5,exceeded:true,resetAt,periodStartAt};
 const token={source:'token_limit',metric:'tokens',window:'daily',used:10,limit:10,exceeded:true,resetAt,periodStartAt};
 const read=(limits:unknown[])=>fetchUsageSnapshot(live,key,async request=>Response.json(String(request).endsWith('/me/status')?
   {generatedAt:new Date(Date.now()).toISOString(),limits}:{allowed:true,provider:{provider:'example',connectionId:'raw',quotas:{weekly:{usedPercentage:100}}}}));
 const blocked=await read([cap,{...token,id:'token_limit:one',scope:{type:'model',value:'cx/one'}},
  {...token,id:'token_limit:two',scope:{type:'provider',value:'unrelated'}},{...token,id:'token_limit:email',scope:{type:'model',value:'private@example.test'}},
  {...cap,id:'budget',source:'budget'},{...cap,id:'budget_rule:pool',source:'budget_rule'}]);
 insights.observe('another-key',blocked);assert.equal(insights.signals('another-key'),undefined);
 insights.observe(key,blocked);
 const first=insights.signals(key);
 assert.equal(first?.dailyUsd,5);assert.equal(first?.dailyLimit,5);assert.equal(first?.dailyReset,start+10000);
 assert.equal(first?.keyBlocked,true);assert.deepEqual([...first!.blockedModels],['cx/one']);
 t.mock.timers.tick(1000);insights.observe(key,await read([{...cap,exceeded:false}]));insights.observe(key,blocked);
 assert.equal(insights.signals(key)?.keyBlocked,undefined);assert.equal(insights.signals(key)?.blockedModels.size,0);
 t.mock.timers.tick(9000);assert.equal(insights.signals(key),undefined);
});
