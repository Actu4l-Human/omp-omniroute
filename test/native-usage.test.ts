import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readConfig} from '../src/catalog.ts';
import {createUsageProvider,fetchUsageSnapshot,parseOmniRouteRateLimitHeaders} from '../src/usage.ts';
import {UsageInsights} from '../src/usage-insights.ts';
import {fetchSpend,mapSpend} from '../src/spend.ts';
import {usageView} from '../src/usage-view.ts';

const key='fixture-for-account-a',start=Date.parse('2026-12-17T08:00:00Z');
const config=readConfig({OMNIROUTE_BASE_URL:'https://fixture.invalid/team',OMNIROUTE_USAGE_SHARES:'true'});
const credential={provider:'omniroute',credential:{type:'api_key' as const,apiKey:key}};

test('stored native refresh updates personal spend without replacing live blocks or adopting their expiry',async t=>{
 t.mock.timers.enable({apis:['Date'],now:start});
 const live={...config,liveQuotaRefresh:true},insights=new UsageInsights(live),requests:string[]=[];
 const iso=(at:number)=>new Date(at).toISOString();
 const reset=start+600_000;
 const token=(id:string,scope:object,resetAt:number)=>({id,source:'token_limit',metric:'tokens',window:'daily',
  scope,periodStartAt:iso(start-3600_000),resetAt:iso(resetAt),used:100,limit:100,exceeded:true});
 let used=2,limits:unknown[]=[token('global',{type:'global',value:null},start+60_000),token('model',{type:'model',value:'cx/one'},reset)];
 const read:typeof fetch=async url=>{
  const path=new URL(String(url)).pathname;requests.push(path);
  return Response.json(path.endsWith('/me/status')?{generatedAt:iso(Date.now()),limits}:
    {allowed:true,personal:{dailySpentUsd:used,dailyLimitUsd:10,dailyWindowStartIso:iso(start-3600_000),dailyResetAtIso:iso(reset)}});
 };
 const original=await fetchUsageSnapshot(live,key,read);insights.observe(key,original);
 t.mock.timers.tick(30_000);used=3;
 const storedProvider=createUsageProvider(live,read,undefined,insights,()=> 'Daily guard reached.');
 await storedProvider.fetchUsage(credential,{fetch:read});
 assert.equal(requests.filter(path=>path.endsWith('/me/status')).length,1);
 assert.equal(insights.signals(key)?.dailyUsd,3);
 assert.equal(insights.signals(key)?.keyBlocked,true);
 assert.deepEqual([...insights.signals(key)!.blockedModels],['cx/one']);
 assert.equal(insights.signals('rotated-key'),undefined);
 t.mock.timers.tick(30_000);
 assert.equal(insights.signals(key)?.keyBlocked,undefined);
 assert.ok(insights.signals(key)?.blockedModels.has('cx/one'));
 limits=[{...token('global',{type:'global',value:null},reset),window:[]}];
 insights.observe(key,await fetchUsageSnapshot(live,key,read));
 assert.ok(insights.signals(key)?.blockedModels.has('cx/one'),'malformed status is not an authoritative clear');
 limits=[];t.mock.timers.tick(1000);
 insights.observe(key,await fetchUsageSnapshot(live,key,read));insights.observe(key,original);
 assert.equal(insights.signals(key)?.blockedModels.size,0);
});
test('a delayed stored reply does not supersede a newer sample or extend freshness',async t=>{
 t.mock.timers.enable({apis:['Date'],now:start});
 const insights=new UsageInsights(config),delayed=Promise.withResolvers<Response>();
 const usage=(usd:number)=>Response.json({allowed:true,personal:{dailySpentUsd:usd,dailyLimitUsd:10,
   dailyWindowStartIso:'2026-12-17T00:00:00Z',dailyResetAtIso:'2026-12-18T00:00:00Z'}});
 const waiting=fetchUsageSnapshot(config,key,async()=>delayed.promise);
 t.mock.timers.tick(30_000);
 insights.observe(key,await fetchUsageSnapshot(config,key,async()=>usage(4)));
 t.mock.timers.tick(30_000);delayed.resolve(usage(1));
 insights.observe(key,await waiting);
 assert.equal(insights.signals(key)?.dailyUsd,4);
 assert.equal(insights.signals(key)?.dailyExpiresAt,start+330_000);
 t.mock.timers.tick(270_000);
 assert.equal(insights.signals(key),undefined);
});

test('only an authoritative matching daily verdict can clear an older stored daily block',async t=>{
 t.mock.timers.enable({apis:['Date'],now:start});
 const insights=new UsageInsights(config),reset='2026-12-18T00:00:00Z',periodStartAt='2026-12-17T00:00:00Z';
 const stored=()=>Response.json({allowed:true,personal:{dailySpentUsd:2,dailyLimitUsd:8,dailyExceeded:true,
   dailyResetAtIso:reset,dailyWindowStartIso:periodStartAt}});
 insights.observe(key,await fetchUsageSnapshot(config,key,async()=>stored()));
 t.mock.timers.tick(1000);
 const cap={id:'usage_limit:daily',source:'usage_limit',metric:'usd',scope:{type:'global'},window:'daily',used:3,limit:8,exceeded:false,periodStartAt,resetAt:reset};
 const status=(resetAt:string,at=Date.now())=>fetchUsageSnapshot(config,key,async url=>String(url).endsWith('/me/status')?
   Response.json({generatedAt:new Date(at).toISOString(),limits:[{...cap,resetAt}]}):new Response(null,{status:403}),undefined,undefined,'live');
 insights.observe(key,await status('2026-12-17T20:00:00Z'));
 assert.equal(insights.signals(key)?.keyBlocked,true);
 t.mock.timers.tick(1000);insights.observe(key,await status(reset,Date.now()+10_000));
 assert.equal(insights.signals(key)?.keyBlocked,true,'future dates are not authoritative');
 insights.observe(key,await status(reset));
 const reading=insights.signals(key);
 assert.equal(reading?.dailyUsd,3);
 assert.equal(reading?.dailySource,'self-status');
 assert.equal(reading?.keyBlocked,undefined);
});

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
  const provider=createUsageProvider({...config,usageIdentity,usageScope:'request',baseUrl,liveQuotaRefresh},fetchImpl,'env-unrelated');
  assert.equal(provider.usesRequestKey,true);
  return provider.fetchUsage(credential,{fetch:fetchImpl});
 };
 assert.equal(createUsageProvider(config,fetchImpl).usesRequestKey,false);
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
 const native=async(usageShares=true)=>{
  const fetchImpl=async()=>Response.json({allowed:true,personal:{dailySpentUsd:3,dailyLimitUsd:10}});
  return createUsageProvider({...config,usageShares},fetchImpl,undefined,insights).fetchUsage(credential,{fetch:fetchImpl});
 };
 const projection=await native();
 const personalDaily=projection?.limits.find(limit=>limit.id==='personal:daily');
 assert.equal(personalDaily?.amount.limit,10);
 assert.equal(personalDaily?.amount.usedFraction,.3);
 assert.equal(personalDaily?.modelUsages?.[0].usedPercentage,75);
 const rows=projection?.limits.filter(limit=>limit.modelUsages?.length);
 assert.equal(rows?.length,2);
 const tokenRow=rows?.find(row=>row.amount.unit==='tokens');
 assert.ok(tokenRow && tokenRow.amount.limit===undefined && tokenRow.amount.usedFraction===undefined);
 assert.equal((await native(false))?.limits.some(row=>row.modelUsages),false);
 for(const invalid of [{byModelTruncated:true},{byModel:daily.byModel.slice(0,1)},{range:'7d'},
  {coverage:{...daily.coverage,from:'2026-12-17T06:00:00Z'}},{coverage:{...daily.coverage,truncatedByRetention:true}},
  {byModel:[...daily.byModel,{provider:'p',model:'private@example.test',costUsd:0,totalTokens:0}]}]){
  assert.equal((await spend(invalid)).modelShares,undefined);
 }
 t.mock.timers.tick(300000);assert.equal(insights.signals(key),undefined);
 assert.equal((await native())?.limits.some(row=>row.modelUsages),false);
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
 const native=await createUsageProvider(live,get,undefined,insights).fetchUsage(credential,{fetch:get});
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

test('parseRateLimitHeaders parses strictly key-scoped headers and ignores single-account upstream headers',()=>{
 const now=Date.parse('2026-12-17T08:00:00Z');
 // Upstream account headers must never produce key-wide blocks.
 assert.equal(parseOmniRouteRateLimitHeaders({
  'x-codex-primary-used-percent':'99','anthropic-ratelimit-unified-5h-status':'rejected','retry-after':'60',
 },now,{responseStatus:429}),null);
 // Explicit key-scoped OmniRoute headers are parsed cleanly.
 const parsed=parseOmniRouteRateLimitHeaders({
  'x-omniroute-key-ratelimit-requests-limit':'100',
  'x-omniroute-key-ratelimit-requests-remaining':'10',
  'x-omniroute-key-ratelimit-requests-reset':'60',
 },now);
 assert.ok(parsed);
 assert.equal(parsed.limits.length,1);
 assert.equal(parsed.limits[0].scope.shared,true);
 assert.equal(parsed.limits[0].amount.used,90);
 assert.equal(parsed.limits[0].amount.limit,100);
 assert.equal(parsed.limits[0].status,'warning');
 assert.equal(parsed.limits[0].window?.resetsAt,now+60_000);
 // Scoped HTTP 429 retry-after produces an exhausted retry-after window.
 const throttled=parseOmniRouteRateLimitHeaders({'x-omniroute-rate-limit-scope':'key','retry-after':'45'},now,{responseStatus:429});
 assert.ok(throttled);
 assert.equal(throttled.limits[0].status,'exhausted');
 assert.equal(throttled.limits[0].window?.id,'retry-after');
 assert.equal(throttled.limits[0].window?.resetsAt,now+45_000);
});

test('fetchUsage preserves fresh unexpired limits from ctx.previousReport on transient secondary probe failure',async t=>{
 t.mock.timers.enable({apis:['Date'],now:start});
 const live={...config,liveQuotaRefresh:true};
 const resetAt=start+3_600_000;
 const previousReport={
  provider:'omniroute',fetchedAt:start-60_000,
  limits:[{id:'status:daily',label:'Daily spend',scope:{provider:'omniroute',windowId:'status-daily',shared:true},
   window:{id:'status-daily',label:'daily',resetsAt:resetAt},amount:{unit:'usd',used:4,limit:10,usedFraction:.4},status:'ok' as const}],
 };
 const read:typeof fetch=async url=>{
  if(String(url).endsWith('/me/status'))return new Response('busy',{status:503});
  return Response.json({allowed:true,personal:{dailySpentUsd:2,dailyLimitUsd:10,dailyResetAtIso:new Date(resetAt).toISOString()}});
 };
 const provider=createUsageProvider(live,read);
 const report=await provider.fetchUsage(credential,{fetch:read,previousReport});
 assert.ok(report?.limits.some(l=>l.id==='personal:daily'));
 assert.ok(report?.limits.some(l=>l.id==='status:daily'),'fresh status limit carried over on 503');
 assert.match(report?.notes?.join(' ')??'',/previous|prior readings/i);
 // Stale previousReport is NOT carried over.
 const staleReport=await provider.fetchUsage(credential,{fetch:read,previousReport:{...previousReport,fetchedAt:start-600_000}});
 assert.equal(staleReport?.limits.some(l=>l.id==='status:daily'),false);
});
