import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readConfig} from '../src/catalog.ts';
import type {ExtensionAPI,ExtensionCommandContext} from '@oh-my-pi/pi-coding-agent';
import {registerDiagnosticCommands} from '../src/commands.ts';
import type {LocalStore} from '../src/local-store.ts';
import type {Registration} from '../src/registration.ts';
import {fetchUsageSnapshot,createUsageProvider} from '../src/usage.ts';
import {UsageInsights} from '../src/usage-insights.ts';
import {usageView} from '../src/usage-view.ts';

const env={OMNIROUTE_BASE_URL:'http://127.0.0.1:20128/v1',OMNIROUTE_USAGE_HISTORY:'true',OMNIROUTE_QUOTA_WARNING_PERCENT:'65',OMNIROUTE_QUOTA_ALERTS:'true'};
const config=readConfig(env);
const key='private-effective-key';
const connectionId='raw-private-connection';
const start=Date.parse('2026-12-17T08:00:00Z');
const memoryStore=()=>{
 const data=new Map<string,unknown>();
 const store:LocalStore={read:async name=>structuredClone(data.get(name)),write:async(name,value)=>{data.set(name,structuredClone(value));}};
 return {data,store};
};
function fixture(usedPercentage:number,fetchedAt?:number,extras:{stale?:boolean;expires?:number;anonymous?:boolean}={}){
 return {allowed:true,provider:{provider:'claude',connectionId:extras.anonymous?undefined:connectionId,stale:extras.stale,
  fetchedAt:fetchedAt===undefined?undefined:new Date(fetchedAt).toISOString(),
  quotas:{weekly:{usedPercentage,...(extras.expires===undefined?{}:{resetAt:new Date(extras.expires).toISOString()})}},
 }};
}
const fetchFixture=(data:unknown):typeof fetch=>async()=>Response.json(data);
const snapshot=(used:number,at?:number,extras?:Parameters<typeof fixture>[2])=>fetchUsageSnapshot(config,key,fetchFixture(fixture(used,at,extras)));

test('quota history records distinct real upstream timestamps, without repeats, invented points or private fields',async t=>{
 t.mock.timers.enable({apis:['Date'],now:start+60_000});
 const {data,store}=memoryStore(),insights=new UsageInsights(config,store);
 const first=await snapshot(15,start),second=await snapshot(85,start+30_000);
 for(const r of [first,first,await snapshot(100,start+35_000,{stale:true}),
  await snapshot(100,start+35_000,{expires:start+40_000}),await snapshot(100,start+45_000,{anonymous:true}),second])insights.observe(key,r);
 const id=first.limits[0].id;
 assert.deepEqual((await insights.history(key,second))?.get(id),[{at:start,fraction:.15},{at:start+30_000,fraction:.85}]);
 const restarted=await new UsageInsights(config,store).history(key,second);
 assert.deepEqual(restarted?.get(id),[{at:start,fraction:.15},{at:start+30_000,fraction:.85}]);
 assert.equal((await insights.history('other-credential',second))?.size,0);
 assert.equal((await new UsageInsights(readConfig({...env,OMNIROUTE_BASE_URL:'http://127.0.0.1:20129/v1'}),store).history(key,second))?.size,0);
 assert.doesNotMatch(JSON.stringify(data.get('history')),/private|claude|weekly|127\.0\.0\.1/);
 const chart=usageView(second,'history',{history:restarted});
 assert.match(chart.rows[0].details.join(' '),/15%.*85%/);
});

test('native and manual observations chart personal spend only for the same key, gateway and cap',async t=>{
 t.mock.timers.enable({apis:['Date'],now:start});
 const {data,store}=memoryStore(),insights=new UsageInsights(config,store),urls:string[]=[];
 const read=(dailySpentUsd:number,overrides:Record<string,unknown>={})=>({
  allowed:true,personal:{dailySpentUsd,dailyLimitUsd:450,weeklySpentUsd:60,weeklyLimitUsd:800,
   fiveHourSpentUsd:dailySpentUsd,fiveHourLimitUsd:225,...overrides},
 });
 const native=createUsageProvider(config,async url=>{
  urls.push(String(url));
  return Response.json(read(0));
 },undefined,insights);
 await native.fetchUsage({provider:'omniroute',credential:{type:'api_key',apiKey:key}},{fetch:fetchFixture({})});
 assert.deepEqual(urls,['http://127.0.0.1:20128/api/usage/om-usage?format=json']);
 t.mock.timers.tick(10_000);
 const denied=await fetchUsageSnapshot(config,key,fetchFixture(read(9,{dailyExceeded:true,dailyPricingFailure:true,fiveHourLimitUsd:null})));
 insights.observe(key,denied);
 t.mock.timers.tick(10_000);
 const report=await fetchUsageSnapshot(config,key,fetchFixture(read(225)));
 insights.observe(key,report);
 const current=await insights.history(key,report);
 assert.deepEqual(current?.get('personal:daily'),[{at:start,fraction:0},{at:start+20_000,fraction:.5}]);
 assert.deepEqual(current?.get('personal:five-hour'),[{at:start,fraction:0},{at:start+20_000,fraction:1}]);
 assert.equal(current?.has('personal:weekly'),false,'a provider-specific week is not a verified key window');
 const chart=usageView(report,'history',{history:current});
 assert.deepEqual(chart.rows.map(row=>row.cells.slice(0,4)),[
  ['Personal key','Daily','2 obs','50%'],['Personal key','Five-hour','2 obs','100%'],
 ]);
 assert.match(chart.rows[0].details.join(' '),/spend.*not.*headroom/i);
 assert.doesNotMatch(JSON.stringify(data.get('history')),/private|personal|daily|weekly|five-hour|127\.0\.0\.1|:450\b|:225\b/);
 const restarted=new UsageInsights(config,store);
 assert.deepEqual(await restarted.history(key,report),current);
 assert.equal((await restarted.history('different-key',report))?.size,0);
 const elsewhere=new UsageInsights({...config,baseUrl:'https://elsewhere.invalid/v1'},store);
 assert.equal((await elsewhere.history(key,report))?.size,0);
 const resized=await fetchUsageSnapshot(config,key,fetchFixture(read(225,{dailyLimitUsd:900})));
 const afterChange=await restarted.history(key,resized);
 assert.equal(afterChange?.has('personal:daily'),false);
 assert.deepEqual(afterChange?.get('personal:five-hour'),current?.get('personal:five-hour'));
 assert.equal(urls.length,1);
});

test('idle polls and restarts preserve personal spend changes; blocked or expired readings cannot hide them or invent spend',async t=>{
 t.mock.timers.enable({apis:['Date'],now:start});
 const {data,store}=memoryStore();
 let insights=new UsageInsights(config,store);
 async function observe(dailySpentUsd:number,extra:Record<string,unknown>={}){
  const report=await fetchUsageSnapshot(config,key,fetchFixture({allowed:true,personal:{dailySpentUsd,dailyLimitUsd:10,...extra}}));
  insights.observe(key,report);
  return (await insights.history(key,report))?.get('personal:daily');
 }
 await observe(1);
 t.mock.timers.tick(30_000);
 const measured=[{at:start,fraction:.1},{at:start+30_000,fraction:.2}];
 assert.deepEqual(await observe(2),measured);
 const persisted=data.get('history');
 for(let i=0;i<40;i++){
  if(i===20)insights=new UsageInsights(config,store);
  t.mock.timers.tick(300_000);
  assert.deepEqual(await observe(2),measured);
 }
 assert.equal(data.get('history'),persisted,'identical polls must not rewrite the history file');
 for(const [usd,flags] of [[2,{dailyExceeded:true,dailyPricingFailure:true}],[10,{dailyExceeded:false}],
   [6,{dailyResetAtIso:new Date(Date.now()).toISOString()}]] as const){
  t.mock.timers.tick(1_000);
  assert.deepEqual(await observe(usd,flags),measured);
 }
 t.mock.timers.tick(5_000);
 assert.deepEqual(await observe(0),[...measured,{at:Date.now(),fraction:0}]);
});

test('actual upstream sample times survive unchanged values, unlike polling a personal spend counter',async t=>{
 t.mock.timers.enable({apis:['Date'],now:start+60_000});
 const insights=new UsageInsights(config),first=await snapshot(35,start),next=await snapshot(35,start+60_000);
 insights.observe(key,first);insights.observe(key,next);
 assert.deepEqual((await insights.history(key,next))?.get(first.limits[0].id),[{at:start,fraction:.35},{at:start+60_000,fraction:.35}]);
});

test('personal readings never coalesce identically named upstream windows across accounts',async t=>{
 t.mock.timers.enable({apis:['Date'],now:start});
 const insights=new UsageInsights(config);
 async function collect(a:number,b:number,personal:number){
  const report=await fetchUsageSnapshot(config,key,fetchFixture({allowed:true,personal:{dailySpentUsd:personal,dailyLimitUsd:100},
   providers:[a,b].map((usedPercentage,i)=>({provider:'claude',connectionId:`private-${i}`,
    fetchedAt:new Date(Date.now()).toISOString(),quotas:{daily:{usedPercentage}}}))}));
  insights.observe(key,report);return report;
 }
 await collect(5,8,0);t.mock.timers.tick(1000);
 const report=await collect(20,70,15);
 const rows=usageView(report,'history',{history:await insights.history(key,report)}).rows;
 assert.deepEqual(rows.map(row=>[row.cells[0],row.cells[3]]),[['Personal key','15%'],['Claude 1','20%'],['Claude 2','70%']]);
 assert.doesNotMatch(JSON.stringify(rows),/private-|account:|quota:/);
});
test('legacy cache history records real changes but does not turn unchanged polls into new samples',async t=>{
 t.mock.timers.enable({apis:['Date'],now:start});
 const {store}=memoryStore();
 let insights=new UsageInsights(config,store);
 const first=await snapshot(15);
 insights.observe(key,first);
 await insights.history(key,first);
 insights=new UsageInsights(config,store);
 t.mock.timers.tick(1000);
 insights.observe(key,await snapshot(15));
 t.mock.timers.tick(1000);
 const next=await snapshot(85);
 insights.observe(key,next);
 const history=await insights.history(key,next);
 assert.deepEqual(history?.get(first.limits[0].id),[{at:start,fraction:.15,cached:true},{at:start+2000,fraction:.85,cached:true}]);
 assert.match(usageView(next,'history',{history}).rows[0].details.join(' '),/local check time.*not reported/);
});

test('history is disabled by default and prunes old and excess observations',async t=>{
 t.mock.timers.enable({apis:['Date'],now:start});
 const {data,store}=memoryStore(),inert=new UsageInsights(readConfig({OMNIROUTE_BASE_URL:config.baseUrl}),store);
 const fixture=await snapshot(85,start);
 inert.observe(key,fixture);
 assert.equal(await inert.history(key,fixture),undefined);
 assert.match(usageView(fixture,'history').empty,/disabled/i);
 assert.equal(data.has('history'),false);
 const insights=new UsageInsights(config,store);
 for(let i=0;i<40;i++){
  t.mock.timers.tick(1000);
  insights.observe(key,await snapshot(i,Date.now()));
 }
 const id=fixture.limits[0].id;
 const observed=(await insights.history(key,fixture))?.get(id);
 assert.equal(observed?.length,32);
 assert.equal(observed?.[0]?.fraction,.08);
 t.mock.timers.tick(31*24*60*60*1000);
 assert.equal((await insights.history(key,fixture))?.size,0);
 assert.match(usageView(fixture,'history',{history:new Map()}).empty,/insufficient/i);
});

test('genuine quota threshold crossings notify once and stale or expired pressure is never actionable',async t=>{
 t.mock.timers.enable({apis:['Date'],now:start});
 const insights=new UsageInsights(config),alerts:string[]=[],summaries:string[]=[];
 const unsubscribe=insights.subscribe((_key,summary,warning)=>{summaries.push(summary);if(warning)alerts.push(warning);});
 async function observe(used:number,mode?:'expired'|'stale'){
  t.mock.timers.tick(1000);
  const report=await snapshot(used,Date.now(),mode==='stale'?{stale:true}:mode==='expired'?{expires:Date.now()}:undefined);
  insights.observe(key,report);insights.observe(key,report);
 }
 await observe(60);await observe(65);await observe(95);await observe(100,'expired');
 assert.match(summaries.at(-1)??' ',/^$/);
 await observe(100,'stale');await observe(87); // Inactive records must not rearm a previous alert.
 assert.equal(alerts.length,1);assert.match(alerts[0],/65%/);
 await observe(64);await observe(72);
 assert.equal(alerts.length,1);
 const cached=insights.cachedSummary(key);
 assert.match(cached?.text??'',/28% left/);
 assert.equal(insights.cachedSummary('other-credential'),undefined);
 t.mock.timers.tick(301_000);
 assert.equal(insights.cachedSummary(key),undefined);
 await observe(35);await observe(91);
 assert.equal(alerts.length,2);
 unsubscribe();
 t.mock.timers.tick(301_000);
 await observe(35);await observe(91);
 assert.equal(alerts.length,2);
});

test('two windows may each warn in five minutes, without repeating a flapping window',async t=>{
 t.mock.timers.enable({apis:['Date'],now:start});
 const insights=new UsageInsights(config),alerts:string[]=[];
 insights.subscribe((_key,_summary,warning)=>{if(warning)alerts.push(warning);});
 async function read(weekly:number,daily:number){
  t.mock.timers.tick(60_000);
  const reply=fixture(weekly,Date.now());
  Object.assign(reply.provider.quotas,{daily:{usedPercentage:daily}});
  insights.observe(key,await fetchUsageSnapshot(config,key,fetchFixture(reply)));
 }
 await read(60,50);await read(80,60);
 assert.equal(alerts.length,1);
 await read(40,90);
 assert.equal(alerts.length,2);
 await read(90,90);
 assert.equal(alerts.length,2);
 assert.ok(alerts.every(text=>/1 window reached 65%/.test(text)));
});

test('personal and primary budget warnings use distinct thresholds and per-window cooldowns',async t=>{
 t.mock.timers.enable({apis:['Date'],now:start});
 const insights=new UsageInsights(config),alerts:string[]=[];
 insights.subscribe((_key,_summary,warning)=>{if(warning)alerts.push(warning);});
 const resetAt='2026-12-18T00:00:00Z',periodStartAt='2026-12-17T00:00:00Z';
 async function observe(personal:number,budget:number,secondary:number,pricingFailure=false){
  const report=await fetchUsageSnapshot(config,key,async url=>Response.json(String(url).endsWith('/me/status')?{
   usage:{cost:{period:'daily',periodStartAt,resetAt,usedUsd:budget,limitUsd:10,warningThreshold:.45}},
   limits:[{id:'budget:weekly',source:'budget',window:'weekly',metric:'usd',limit:10,used:secondary,resetAt}],
  }:{allowed:true,personal:{dailySpentUsd:personal,dailyLimitUsd:10,dailyWindowStartIso:periodStartAt,dailyResetAtIso:resetAt,
   dailyExceeded:pricingFailure,dailyPricingFailure:pricingFailure}}),undefined,undefined,'live');
  insights.observe(key,report);t.mock.timers.tick(1000);
 }
 await observe(6,4,1);await observe(6,4,9,true);
 assert.deepEqual(alerts,[]); // Neither a pricing failure nor a secondary meter proves a spend crossing.
 await observe(7,5,9);
 assert.equal(alerts.length,1);assert.match(alerts[0],/Personal daily.*65%/i);assert.match(alerts[0],/budget.*45%/i);
 await observe(6,4,1);await observe(7,5,9);
 assert.equal(alerts.length,1);
 t.mock.timers.tick(5*60_000);
 await observe(6,4,1);await observe(7,5,9);
 assert.equal(alerts.length,2);
});

test('undated legacy cache alerts require a changed same-window reading with an identified future reset',async t=>{
 t.mock.timers.enable({apis:['Date'],now:start});
 const insights=new UsageInsights(config),alerts:string[]=[];
 insights.subscribe((_key,_summary,warning)=>{if(warning)alerts.push(warning);});
 async function observe(used:number,expires?:number,stale?:boolean){
  t.mock.timers.tick(1000);
  insights.observe(key,await snapshot(used,undefined,{expires,stale}));
 }
 await observe(50);await observe(90);
 const reset=start+120_000,later=start+240_000;
 await observe(90,reset);await observe(50,reset,true);await observe(95,reset);
 await observe(50,reset);await observe(90,later);
 assert.deepEqual(alerts,[]);
 await observe(50,later);await observe(90,later);await observe(90,later);
 assert.equal(alerts.length,1);
 assert.match(alerts[0],/cached upstream quota.*65% used/i);
});

test('native polling feeds insights before actionable filtering and observer failures do not break polling',async t=>{
 t.mock.timers.enable({apis:['Date'],now:start});
 const insights=new UsageInsights(config);
 insights.subscribe(()=>{throw new Error('simulated UI');});
 const raw=await snapshot(87,start),fetchImpl=fetchFixture(fixture(87,start));
 const native=await createUsageProvider(config,fetchImpl,undefined,insights).fetchUsage({provider:'omniroute',credential:{type:'api_key',apiKey:` ${key} `}},{fetch:fetchImpl});
 assert.deepEqual(native?.limits,[]);
 assert.match(insights.cachedSummary(key)?.text??'',/13% left/);
 assert.match(native?.notes?.join(' ')??'',/1 upstream account/);
 assert.equal((await insights.history(key,raw))?.size,1);
});

test('local alias adds a private display name without modifying identity or crossing credentials and deployments',async()=>{
 const {data,store}=memoryStore(),insights=new UsageInsights(config,store);
 const report=await snapshot(45),row=report.limits[0];
 const id=row.scope.accountId!;
 assert.equal(await insights.setAlias(key,report,id,connectionId),false);
 assert.equal(await insights.setAlias(key,report,id,'sk-a-secret-string'),false);
 assert.equal(await insights.setAlias(key,report,id,'https://private.example'),false);
 assert.equal(await insights.setAlias(key,report,id,'Work'),true);
 const restarted=new UsageInsights(config,store);
 const aliases=await restarted.aliases(key,report);
 assert.equal(aliases.get(id),'Work');
 assert.match(usageView(report,'accounts',{aliases}).rows[0].cells[0],/Claude 1.*Work/);
 assert.equal(report.limits[0].scope.accountId,id);
 assert.doesNotMatch(JSON.stringify(report),/Work|raw-private-connection/);
 assert.doesNotMatch(JSON.stringify(data.get('aliases')),/raw-private-connection|private-effective-key|127\.0\.0\.1/);
 assert.equal((await restarted.aliases('other-credential',report)).size,0);
 const other=new UsageInsights(readConfig({...env,OMNIROUTE_BASE_URL:'http://127.0.0.1:20129/v1'}),store);
 assert.equal((await other.aliases(key,report)).size,0);
 await restarted.setAlias(key,report,id,'');
 const cleared=await new UsageInsights(config,store).aliases(key,report);
 assert.equal(cleared.size,0);
 assert.equal(usageView(report,'accounts',{aliases:cleared}).rows[0].cells[0],'Claude 1');
});

test('alias command chooses an opaque account without refreshing or clearing the live block',async t=>{
 t.mock.timers.enable({apis:['Date'],now:start});
 const settings=readConfig({...env,OMNIROUTE_LIVE_QUOTA_REFRESH:'true'});
 const {store}=memoryStore(),insights=new UsageInsights(settings,store),paths:string[]=[],notices:unknown[]=[];
 let usage:Parameters<ExtensionAPI['registerCommand']>[1]['handler']|undefined;
 const pi:Pick<ExtensionAPI,'registerCommand'>={registerCommand:(name,cmd)=>{if(name==='usage')usage=cmd.handler;}};
 const stored={...fixture(41),personal:{dailySpentUsd:3,dailyLimitUsd:8,dailyWindowStartIso:'2026-12-17T00:00:00Z',dailyResetAtIso:'2026-12-18T00:00:00Z'}};
 const live={generatedAt:new Date(start).toISOString(),limits:[{id:'global-tokens',scope:{type:'global'},source:'token_limit',
  metric:'tokens',window:'daily',used:100,limit:100,exceeded:true,periodStartAt:'2026-12-17T00:00:00Z',resetAt:'2026-12-18T00:00:00Z'}]};
 insights.observe(key,await fetchUsageSnapshot(settings,key,async url=>Response.json(String(url).endsWith('/me/status')?live:stored)));
 t.mock.timers.tick(1_000);
 const fetchImpl:typeof fetch=async input=>{
  paths.push(new URL(String(input)).pathname);
  return Response.json({...stored,personal:{...stored.personal,dailySpentUsd:4}});
 };
 const provider={state:{config:settings},wireSessionId:()=> 'test-session',ownsSource:()=>true} as unknown as Registration;
 registerDiagnosticCommands({pi:pi as ExtensionAPI,add:pi.registerCommand},settings,fetchImpl,{},(_ctx,msg)=>notices.push(msg),()=>{},undefined,provider,insights);
 let operation='Set alias',confirmed=false;
 const ctx={hasUI:true,mode:'tui',sessionManager:{getSessionId:()=> 'test-session'},modelRegistry:{getApiKeyForProvider:async()=>key},ui:{
  select:async(title:string,options:string[])=>{
   if(title.startsWith('Choose')){
    assert.deepEqual(options,['1. Claude 1']);
    return options[0];
   }
   return operation;
  },input:async()=> 'Main plan',
  confirm:async(_title:string,description:string,options:{initialIndex:number})=>{
   assert.match(description,/Claude 1/);
   assert.doesNotMatch(description,/Main plan|private-/);
   assert.equal(options.initialIndex,1);confirmed=true;
   return true;
  },
 }} as unknown as ExtensionCommandContext;
 await usage!('alias',ctx);
 const report=await snapshot(41),id=report.limits[0].scope.accountId!;
 assert.equal((await insights.aliases(key,report)).get(id),'Main plan');
 assert.equal(confirmed,false);
 operation='Clear alias';
 await usage!('alias',ctx);
 assert.equal(confirmed,true);
 assert.equal((await insights.aliases(key,report)).get(id),undefined);
 assert.deepEqual(paths,['/api/usage/om-usage','/api/usage/om-usage']);
 assert.equal(insights.signals(key)?.dailyUsd,4);
 assert.equal(insights.signals(key)?.keyBlocked,true);
 assert.doesNotMatch(JSON.stringify(notices),/private-|Main plan/);
});