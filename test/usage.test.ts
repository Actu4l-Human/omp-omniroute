import {test} from 'node:test'; import assert from 'node:assert/strict';
import {usageView} from '../src/usage-view.ts';
import {readConfig} from '../src/catalog.ts'; import {accountProvider,fetchUsageSnapshot,createUsageProvider,usageFreshness} from '../src/usage.ts';
import {CONNECTION_PLAN_PATTERN} from '../src/telemetry.ts';
import {registerDiagnosticCommands} from '../src/commands.ts';
import {RequestHistory} from '../src/history.ts';
import type {Registration} from '../src/registration.ts';
import type {ExtensionAPI,ExtensionCommandContext} from '@oh-my-pi/pi-coding-agent';
const config=readConfig({OMNIROUTE_BASE_URL:'http://127.0.0.1:20128/v1'});
const liveConfig=readConfig({OMNIROUTE_BASE_URL:config.baseUrl,OMNIROUTE_LIVE_QUOTA_REFRESH:'true'});
const response=(data:unknown)=> (async()=>Response.json(data)) as typeof fetch;
function endpoints(legacy:()=>Response,self:()=>Response):typeof fetch{
 return (async(url:unknown)=>String(url).endsWith('/v1/me/status')?self():legacy()) as typeof fetch;
}
async function usageReport(native:boolean,key:string,payload:unknown,self?:unknown,envKey?:string){
 const settings=self===undefined?config:liveConfig;
 const fetchImpl=endpoints(()=>Response.json(payload),()=>self instanceof Response?self:Response.json(self));
 const report=native?await createUsageProvider(settings,fetchImpl,envKey).fetchUsage({provider:'omniroute',credential:{type:'api_key',apiKey:key}},{fetch:fetchImpl}):await fetchUsageSnapshot(settings,key,fetchImpl,undefined,envKey);
 assert.ok(report);return report;
}
function budgetRule(id:string,window:'daily'|'weekly'|'monthly'|'total',label:string,used:number,limit:number,resetAt:string|null,exceeded=used>=limit){
 return {id:`budget_rule:${id}`,source:'budget_rule',metric:'usd',window,label,used,limit,exceeded,resetAt,
  scope:{type:'global',value:null},periodStartAt:window==='total'?null:'2026-12-01T00:00:00Z',
  remaining:Math.max(0,limit-used),utilization:Math.min(1,used/limit)};
}

function coldQuotaGateway(legacyAllowed:boolean){
 const requests:string[]=[],inference:string[]=[];
 // A cold shared Anthropic account learns its quota from a downstream messages response.
 function postMessages(){
  inference.push('POST /v1/messages');
  return {requests:{usedPercentage:25,remainingPercentage:75}};
 }
 let cached:unknown;
 const fetchImpl:typeof fetch=async input=>{
  const {pathname,search}=new URL(String(input));
  requests.push(pathname+search);
  if(pathname==='/api/usage/om-usage')return legacyAllowed
   ?Response.json({allowed:true,personal:{dailySpentUsd:2,dailyLimitUsd:8},provider:null,providers:[]})
   :Response.json({allowed:false},{status:403});
  if(pathname!=='/v1/me/status')return new Response(null,{status:404});
  cached??=postMessages();
  return Response.json({
   accountQuotas:[{provider:'anthropic',connectionId:'fixture-account',shared:true,quotas:cached}],
   limits:[{id:'key_quota:rpm',source:'key_quota',metric:'requests',window:'minute',scope:{type:'global',value:null},used:3,limit:10}],
  });
 };
 const poll=(live?:string)=>createUsageProvider(readConfig({
  OMNIROUTE_BASE_URL:'http://127.0.0.1:20128/v1',OMNIROUTE_LIVE_QUOTA_REFRESH:live,
 })).fetchUsage({provider:'omniroute',credential:{type:'api_key',apiKey:'fixture-key'}},{fetch:fetchImpl});
 return {poll,requests,inference};
}
for(const live of [undefined,'false','']){
 test(`[H7] native polling reads stored usage without cold-account inference (${live===undefined?'unset':live||'empty'})`,async()=>{
  const gateway=coldQuotaGateway(true);
  const report=await gateway.poll(live);
  assert.deepEqual(gateway.inference,[]);
  assert.deepEqual(gateway.requests,['/api/usage/om-usage?format=json']);
  assert.deepEqual(report?.limits.map(row=>[row.amount.unit,row.amount.used,row.amount.remaining]),[['usd',2,6]]);
 });
}
test('[H7] native polling cannot fall back to live quota refresh after legacy denial',async()=>{
 const gateway=coldQuotaGateway(false);
 await assert.rejects(gateway.poll(),/allowUsageCommand/);
 assert.deepEqual(gateway.inference,[]);
 assert.deepEqual(gateway.requests,['/api/usage/om-usage?format=json']);
});
test('live quota is on demand with a refresh floor',()=>{
  const provider=createUsageProvider(liveConfig);
  assert.equal(provider.onDemandOnly,true);
  assert.ok(provider.minRefreshIntervalMs!>=60_000);
 });
test('[H7] explicit live polling can refresh a cold account and return self-only limits',async()=>{
 const gateway=coldQuotaGateway(false);
 const report=await gateway.poll('true');
 assert.deepEqual(gateway.inference,['POST /v1/messages']);
 assert.deepEqual(gateway.requests.sort(),['/api/usage/om-usage?format=json','/v1/me/status']);
 assert.deepEqual(report?.limits.map(row=>[row.amount.unit,row.amount.used,row.amount.remaining]),[['requests',3,7]]);
 const notes=report?.notes?.join(' ')??'';
 assert.match(notes,/1 upstream account\b.*1 cached window\b/i);
 assert.match(notes,/allowUsageCommand/);
});
test('[H7] non-boolean live quota settings cannot authorize a refresh',()=>{
 for(const value of ['1','yes','TRUE',' true ']){
  assert.throws(()=>readConfig({OMNIROUTE_BASE_URL:config.baseUrl,OMNIROUTE_LIVE_QUOTA_REFRESH:value}),/OMNIROUTE_LIVE_QUOTA_REFRESH/);
 }
});
test('personal daily and weekly USD usage maps without fabricating absent fields',async()=>{
 const r=await fetchUsageSnapshot(config,'secret',response({allowed:true,personal:{dailySpentUsd:1.25,dailyLimitUsd:5,dailyResetAtIso:'2026-11-09T00:00:00Z',weeklyLimitUsd:20}}));
 assert.equal(r.provider,'omniroute'); assert.equal(r.limits.length,2); assert.equal(r.limits[0].amount.used,1.25);assert.equal(r.limits[0].amount.limit,5);assert.equal(r.limits[0].window?.resetsAt,Date.parse('2026-11-09T00:00:00Z')); assert.equal(r.limits[1].amount.used,undefined);assert.equal(r.limits[1].status,'unknown');assert.equal(r.raw,undefined);
 assert.equal(r.limits[0].amount.usedFraction,.25);assert.equal(r.limits[0].amount.remaining,3.75);assert.equal(r.limits[0].amount.remainingFraction,.75);assert.equal(r.limits[0].status,'ok');
 assert.deepEqual(r.limits[1].amount,{unit:'usd',limit:20});
 assert.equal(r.limits[0].id,'personal:daily');assert.equal(r.limits[1].id,'personal:weekly');assert.equal(r.limits[0].scope.windowId,'daily');assert.equal(r.limits[0].window?.id,'daily');
});
test('personal five-hour window maps beside daily and weekly',async()=>{
 const r=await fetchUsageSnapshot(config,'secret',response({allowed:true,personal:{dailySpentUsd:1,dailyLimitUsd:5,fiveHourSpentUsd:2,fiveHourLimitUsd:4,fiveHourResetAtIso:'2026-12-04T05:00:00Z',fiveHourExceeded:true}}));
 assert.deepEqual(r.limits.map(l=>l.id),['personal:daily','personal:five-hour']);
 const five=r.limits[1];
 assert.deepEqual(five.amount,{unit:'usd',used:2,limit:4,usedFraction:1,remaining:0,remainingFraction:0});
 assert.match(five.notes!.join(' '),/exceeded/i);
 assert.equal(five.status,'exhausted');assert.equal(five.label,'Personal five-hour');assert.equal(five.scope.windowId,'five-hour');
 assert.equal(five.window?.resetsAt,Date.parse('2026-12-04T05:00:00Z'));
 const unset=await fetchUsageSnapshot(config,'secret',response({allowed:true,personal:{dailySpentUsd:1,dailyLimitUsd:5,fiveHourLimitUsd:null,fiveHourSpentUsd:0,fiveHourResetAtIso:null,fiveHourExceeded:false}}));
 assert.deepEqual(unset.limits.map(l=>l.id),['personal:daily']);
 const measured=await usageReport(true,'secret',{allowed:true,personal:{fiveHourLimitUsd:4,fiveHourSpentUsd:0}});
 assert.deepEqual(measured.limits[0].amount,{unit:'usd',used:0,limit:4,usedFraction:0,remaining:4,remainingFraction:1});
});
test('provider snapshots map explicit raw quotas and do not guess units',async()=>{
 const s={connectionId:'a',provider:'claude',quotas:{session:{usedPercentage:60,resetAt:'2026-11-09T00:00:00Z'},ambiguous:{used:10},requests:{used:5,total:10}}};
 const r=await fetchUsageSnapshot(config,'secret',response({allowed:true,provider:s,providers:[s]}));
 assert.equal(r.limits.length,3);assert.equal(r.limits[0].amount.usedFraction,.6);assert.equal(r.limits[1].amount.usedFraction,undefined);assert.equal(r.limits[1].status,'unknown');assert.equal(r.limits[2].amount.usedFraction,.5);assert.match(r.notes!.join(' '),/cutoff/i);
});
test('personal zero limits, missing limits and explicit zero spending remain distinct',async()=>{
 for(const [personal,amount,status] of [
  [{dailySpentUsd:0,dailyLimitUsd:5},{unit:'usd',used:0,limit:5,usedFraction:0,remaining:5,remainingFraction:1},'ok'],
  [{dailySpentUsd:0,dailyLimitUsd:0},{unit:'usd',used:0,limit:0},'exhausted'],
  [{dailyLimitUsd:0},{unit:'usd',limit:0},'unknown'],
  [{dailySpentUsd:2},{unit:'usd',used:2},'unknown'],
 ] as const){
  const r=await fetchUsageSnapshot(config,'secret',response({allowed:true,personal}));
  assert.deepEqual(r.limits[0].amount,amount);assert.equal(r.limits[0].status,status);
 }
});
test('personal overage and extreme finite ratios expose finite exhausted amounts',async()=>{
 for(const [used,limit] of [[6.25,5],[Number.MAX_VALUE,Number.MIN_VALUE]]){
  const r=await fetchUsageSnapshot(config,'secret',response({allowed:true,personal:{dailySpentUsd:used,dailyLimitUsd:limit}}));
  assert.deepEqual(r.limits[0].amount,{unit:'usd',used,limit,usedFraction:1,remaining:0,remainingFraction:0});assert.equal(r.limits[0].status,'exhausted');
  for(const value of Object.values(r.limits[0].amount))if(typeof value==='number')assert.ok(Number.isFinite(value));
 }
});
test('OmniRoute 3.8.54 explicit exceeded flags override ratio-derived status',async()=>{
 // Exceeded true exhausts even when the ratio alone would read as ok/warning.
 const exceeded=await fetchUsageSnapshot(config,'secret',response({allowed:true,personal:{dailySpentUsd:1,dailyLimitUsd:5,dailyExceeded:true,weeklySpentUsd:2,weeklyLimitUsd:20,weeklyExceeded:true}}));
 assert.equal(exceeded.limits[0].status,'exhausted');assert.equal(exceeded.limits[1].status,'exhausted');
 assert.deepEqual(exceeded.limits[0].amount,{unit:'usd',used:1,limit:5,usedFraction:1,remaining:0,remainingFraction:0});
 assert.match(exceeded.limits[0].notes!.join(' '),/exceeded/i);
 // Exceeded false preserves the ratio-derived status.
 const fine=await fetchUsageSnapshot(config,'secret',response({allowed:true,personal:{dailySpentUsd:1,dailyLimitUsd:5,dailyExceeded:false}}));
 assert.equal(fine.limits[0].status,'ok');
 // A lone exceeded flag still reports the limit row rather than dropping it.
 const bare=await fetchUsageSnapshot(config,'secret',response({allowed:true,personal:{weeklyExceeded:true}}));
 assert.equal(bare.limits[0].id,'personal:weekly');assert.equal(bare.limits[0].status,'exhausted');
});
test('raw explicit percentage overage stays exhausted while invalid remaining and bare amounts stay unknown',async()=>{
 const r=await fetchUsageSnapshot(config,'secret',response({allowed:true,provider:{connectionId:'a',provider:'upstream',quotas:{
  overage:{usedPercentage:125,remainingPercentage:25},
  extremePercentage:{usedPercentage:Number.MAX_VALUE},
  extremeRatio:{used:Number.MAX_VALUE,total:Number.MIN_VALUE},
  invalidRemaining:{remainingPercentage:101},
  negativeRemaining:{remainingPercentage:-1},
  invalidUsed:{usedPercentage:-1},
  bareUsed:{used:125},
  bareRemaining:{remaining:0},
 }}}));
 assert.equal(r.limits.length,8);
 assert.deepEqual(r.limits[0].amount,{unit:'percent',used:125,limit:100,usedFraction:1});
 assert.equal(r.limits[1].amount.used,Number.MAX_VALUE);assert.equal(r.limits[2].amount.used,Number.MAX_VALUE);assert.equal(r.limits[2].amount.limit,Number.MIN_VALUE);
 for(const limit of r.limits.slice(0,3)){
  assert.equal(limit.status,'exhausted');assert.equal(limit.amount.usedFraction,1);
  for(const value of Object.values(limit.amount))if(typeof value==='number')assert.ok(Number.isFinite(value));
 }
 for(const limit of r.limits.slice(3)){assert.deepEqual(limit.amount,{unit:'unknown'});assert.equal(limit.status,'unknown');}
});
test('empty, invalid, refused and forbidden usage are never zero',async()=>{
 assert.deepEqual((await fetchUsageSnapshot(config,'secret',response({allowed:true,personal:null,provider:null,providers:[]}))).limits,[]);
 await assert.rejects(fetchUsageSnapshot(config,'secret',response({allowed:false,error:{message:'secret'}})),/refused/);
 await assert.rejects(fetchUsageSnapshot(config,'secret',response({})),/invalid/);
 await assert.rejects(fetchUsageSnapshot(config,'secret',(async()=>new Response('secret',{status:403})) as typeof fetch),/allowUsageCommand/);
});
test('self:usage alone exposes key limits with the effective credential despite legacy denial',async()=>{
 const key='sk-session-value',requests:string[]=[];
 const fetchImpl=(async(url:unknown,init?:RequestInit)=>{
  const route=new URL(String(url));
  requests.push(`${route.pathname}${route.search} ${new Headers(init?.headers).get('Authorization')}`);
  if(route.pathname==='/api/usage/om-usage')return Response.json({allowed:false,error:{message:`private ${key}`}},{status:403});
  return Response.json({apiKey:{id:'private-key-id',name:'private-key-name'},usage:{tokens:{inputTokens:77}},limits:[
   {id:'key_quota:rpm',source:'key_quota',metric:'requests',window:'minute',scope:{type:'global',value:null},limit:8,used:2,exceeded:false,resetAt:'2026-12-08T00:01:00Z'},
  ]});
 }) as typeof fetch;
 const report=await createUsageProvider(liveConfig).fetchUsage({provider:'omniroute',credential:{type:'api_key',apiKey:key}},{fetch:fetchImpl});
 assert.ok(report);assert.deepEqual(requests.sort(),[`/api/usage/om-usage?format=json Bearer ${key}`,`/v1/me/status Bearer ${key}`]);
 assert.deepEqual(report.limits.map(l=>[l.amount.unit,l.amount.used,l.amount.remaining,l.scope.shared]),[['requests',2,6,true]]);
 assert.match(report.notes!.join(' '),/allowUsageCommand/);assert.match(report.notes!.join(' '),/self-service totals/i);
 const full=await fetchUsageSnapshot(liveConfig,key,fetchImpl);
 assert.match(full.notes!.join(' '),/input: 77/);
 assert.doesNotMatch(JSON.stringify(report),/sk-session|private|No usable usage/);
});
test('usable data survives a failed sibling; no denied payload or missing amount is treated as zero',async()=>{
 const denied=()=>Response.json({error:'private',allowed:false,usage:{cost:{usedUsd:0,limitUsd:1}}});
 const statusOnly=await fetchUsageSnapshot(liveConfig,'secret',endpoints(denied,()=>Response.json({usage:{tokens:{outputTokens:3}}})));
 assert.deepEqual(statusOnly.limits,[]);assert.match(statusOnly.notes!.join(' '),/output: 3/);
 assert.doesNotMatch(statusOnly.notes!.join(' '),/No usable usage|private/);
 const legacyOnly=await fetchUsageSnapshot(liveConfig,'secret',endpoints(()=>Response.json({allowed:true,personal:{weeklyLimitUsd:9}}),()=>new Response('private',{status:403})));
 assert.deepEqual(legacyOnly.limits.map(l=>l.amount),[{unit:'usd',limit:9}]);
 assert.match(legacyOnly.notes!.join(' '),/self:usage/);
 await assert.rejects(fetchUsageSnapshot(liveConfig,'secret',endpoints(denied,denied)),/refused/);
 for(const [legacy,self,reason] of [[403,403,/allowUsageCommand.*self:usage/],[401,401,/authentication failed.*401/],[404,403,/self:usage/]] as const){
  await assert.rejects(fetchUsageSnapshot(liveConfig,'secret',endpoints(()=>new Response('private secret',{status:legacy}),()=>new Response('private secret',{status:self}))),error=>{
   assert.ok(error instanceof Error);assert.match(error.message,reason);assert.doesNotMatch(error.message,/private|secret/);return true;
  });
 }
 await assert.rejects(fetchUsageSnapshot(liveConfig,'secret',endpoints(()=>new Response('private',{status:403}),()=>Response.json({limits:[],usage:{cost:{usedUsd:null}}}))),/allowUsageCommand/);
});
for(const native of [false,true]){
 test(`[AUD-004] ${native?'native':'manual'} usage ignores figures and limits from an HTTP 200 failed sibling`,async()=>{
  const legacy={allowed:true,personal:{dailySpentUsd:0,dailyLimitUsd:5}};
  const self={usage:{tokens:{inputTokens:0}},limits:[
   {id:'key_quota:rpm',source:'key_quota',metric:'requests',window:'minute',scope:{type:'global',value:null},used:0,limit:8},
  ]};
  const badLegacy={allowed:true,error:{message:'opaque-gateway-text'},personal:{dailySpentUsd:973,dailyLimitUsd:974}};
  await assert.rejects(usageReport(native,'secret',badLegacy),error=>{
   assert.ok(error instanceof Error);
   assert.match(error.message,/refus|denied|fail|invalid/i);
   assert.doesNotMatch(error.message,/opaque-gateway-text|973|974/);
   return true;
  });
  const statusOnly=await usageReport(native,'secret',badLegacy,self);
  assert.deepEqual(statusOnly.limits.map(l=>[l.amount.unit,l.amount.used,l.amount.limit]),[['requests',0,8]]);
  assert.match(statusOnly.notes!.join(' '),native?/self-service totals/i:/input: 0/);
  assert.match(statusOnly.notes!.join(' '),/invalid shape/i);
  assert.doesNotMatch(JSON.stringify(statusOnly),/opaque-gateway-text|\b(?:973|974)\b/);

  const badSelf={allowed:false,error:'opaque-gateway-text',usage:{tokens:{inputTokens:976}},limits:[{...self.limits[0],used:975}]};
  const legacyOnly=await usageReport(native,'secret',legacy,badSelf);
  assert.deepEqual(legacyOnly.limits.map(l=>[l.amount.unit,l.amount.used,l.amount.limit]),[['usd',0,5]]);
  assert.match(legacyOnly.notes!.join(' '),/refused.*self:usage/i);
  assert.doesNotMatch(JSON.stringify(legacyOnly),/opaque-gateway-text|\b(?:975|976)\b/);
 });
}

test('cancelling a probe never returns a partial report or discloses the abort reason',async()=>{
 const controller=new AbortController();
 const fetchImpl=endpoints(()=>Response.json({allowed:true,personal:{dailySpentUsd:3}}),()=>{
  controller.abort('private secret');return Response.json({usage:{cost:{usedUsd:2}}});
 });
 await assert.rejects(fetchUsageSnapshot(liveConfig,'secret',fetchImpl,controller.signal),{code:'cancelled',message:/cancelled$/});
});
for(const newer of ['legacy','self']){
 test(`daily rollover keeps the entire later ${newer} window in both reports`,async t=>{
  // The read happens inside the later window; the earlier window ended nine hours ago.
  const yesterday='2026-12-08T03:00:00Z',today='2026-12-09T03:00:00Z',tomorrow='2026-12-10T03:00:00Z';
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-09T12:00:00Z')});
  for(const blocked of [false,true]){
   const previous={periodStartAt:yesterday,resetAt:today,used:blocked?1:6,limit:6,exceeded:!blocked};
   const current={periodStartAt:today,resetAt:tomorrow,used:blocked?5.25:0,limit:5,exceeded:blocked};
   const [legacy,self]=newer==='legacy'?[current,previous]:[previous,current];
   const personal={dailyWindowStartIso:legacy.periodStartAt,dailyResetAtIso:legacy.resetAt,
    dailySpentUsd:legacy.used,dailyLimitUsd:legacy.limit,dailyExceeded:legacy.exceeded};
   const daily={id:'usage_limit:daily',source:'usage_limit',metric:'usd',window:'daily',scope:{type:'global',value:null},...self};
   for(const native of [false,true]){
    const report=await usageReport(native,'secret',{allowed:true,personal},{limits:[daily]});
    assert.deepEqual(report.limits.map(l=>[l.id,l.window?.resetsAt,l.status]),[
     ['personal:daily',Date.parse(tomorrow),blocked?'exhausted':'ok'],
    ]);
    assert.deepEqual(report.limits[0].amount,blocked
     ?{unit:'usd',used:5.25,limit:5,usedFraction:1,remaining:0,remainingFraction:0}
     :{unit:'usd',used:0,limit:5,usedFraction:0,remaining:5,remainingFraction:1});
   }
  }
 });
}
for(const access of ['denied','omitted']){
 test(`legacy weekly measurement stays informational when self-service weekly is ${access}`,async t=>{
  const dailyReset='2026-12-10T03:00:00Z',weeklyReset='2026-12-11T12:00:00Z';
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-09T12:00:00Z')});
  const legacy={allowed:true,personal:{
   dailySpentUsd:2,dailyLimitUsd:8,dailyResetAtIso:dailyReset,dailyExceeded:false,
   weeklyWindowStartIso:'2026-12-04T12:00:00Z',weeklyResetAtIso:weeklyReset,weeklySpentUsd:9,weeklyLimitUsd:8,weeklyExceeded:true,
  }};
  const rpm={id:'key_quota:rpm',source:'key_quota',metric:'requests',window:'minute',scope:{type:'global',value:null},
   used:2,limit:10,exceeded:false,resetAt:'2026-12-09T12:01:00Z'};
  const run=(native:boolean)=>usageReport(native,'secret',legacy,access==='denied'?new Response(null,{status:403}):{limits:[rpm]});
  const full=await run(false);
  const weekly=full.limits.find(l=>l.id==='personal:weekly');
  assert.ok(weekly);assert.equal(weekly.window?.resetsAt,Date.parse(weeklyReset));
  assert.deepEqual(weekly.amount,{unit:'usd',used:9,limit:8,usedFraction:1,remaining:0,remainingFraction:0});
  if(access==='denied')assert.match(full.notes!.join(' '),/self:usage/);
  const native=await run(true);
  assert.deepEqual(native.limits.map(l=>[l.amount.unit,l.amount.used,l.amount.limit,l.status,l.window?.resetsAt]),[
   ['usd',2,8,'ok',Date.parse(dailyReset)],
   ...(access==='denied'?[]:[['requests',2,10,'ok',undefined]]),
  ]);
  const notes=native.notes!.join(' ');
  assert.match(notes,/1 scoped counter\b.*1 unconfirmed/i);
  if(access==='denied')assert.match(notes,/self:usage/);
  assert.doesNotMatch(notes,/No usable usage/);
 });
}
for(const native of [false,true]){
 test(`a week expiring between probes stays informational in the ${native?'native':'full'} report`,async t=>{
  const resetAt='2026-12-14T00:00:00Z';
  t.mock.timers.enable({apis:['Date'],now:Date.parse(resetAt)-1_000});
  const weekly={id:'usage_limit:weekly',source:'usage_limit',metric:'usd',window:'weekly',scope:{type:'global',value:null},
   periodStartAt:'2026-12-07T00:00:00Z',resetAt,used:5,limit:5,remaining:0,utilization:1,exceeded:true};
  const fetchImpl:typeof fetch=async url=>{
   if(String(url).endsWith('/v1/me/status'))return Response.json({generatedAt:new Date().toISOString(),limits:[weekly]});
   // Let self-service sample the exhausted week before the legacy request crosses Monday midnight.
   await Promise.resolve();
   t.mock.timers.tick(2_000);
   return Response.json({allowed:true,personal:{
    weeklyWindowStartIso:resetAt,weeklyResetAtIso:'2026-12-21T00:00:00Z',weeklySpentUsd:0,weeklyLimitUsd:5,weeklyExceeded:false,
   }});
  };
  const report=native?await createUsageProvider(liveConfig,fetchImpl).fetchUsage({provider:'omniroute',credential:{type:'api_key',apiKey:'secret'}},{fetch:fetchImpl})
   :await fetchUsageSnapshot(liveConfig,'secret',fetchImpl);
  assert.ok(report);
  if(native){
   // OMP counts even expired limits, and the new legacy week alone cannot establish key-wide headroom.
   assert.deepEqual(report.limits,[]);
   const notes=report.notes!.join(' ');
   assert.match(notes,/1 expired/i);
   assert.match(notes,/1 unconfirmed/i);
   assert.doesNotMatch(notes,/exhausted|% left/i);
   assert.doesNotMatch(notes,/No usable usage/);
  }else{
   assert.ok(report.limits.some(l=>l.amount.limit===5 && l.amount.unit==='usd'));
   assert.ok(report.limits.every(l=>!l.scope.shared));
  }
 });
}
for(const native of [false,true]){
 test(`[R18] a daily token limit expiring during the probes is informational in the ${native?'native':'full'} report`,async t=>{
  const resetAt='2026-12-10T00:00:00Z',next='2026-12-11T00:00:00Z';
  t.mock.timers.enable({apis:['Date'],now:Date.parse(resetAt)-1_000});
  const daily={id:'token_limit:daily',source:'token_limit',metric:'tokens',window:'daily',scope:{type:'global',value:null},
   periodStartAt:'2026-12-09T00:00:00Z',resetAt,used:2500,limit:2500,remaining:0,utilization:1,exceeded:true};
  const fetchImpl:typeof fetch=async url=>{
   if(String(url).endsWith('/v1/me/status'))return Response.json({generatedAt:new Date().toISOString(),limits:[daily]});
   await Promise.resolve();
   t.mock.timers.tick(2_000);
   return Response.json({allowed:true,personal:{dailyWindowStartIso:resetAt,dailyResetAtIso:next,dailySpentUsd:1,dailyLimitUsd:8,dailyExceeded:false}});
  };
  const report=native?await createUsageProvider(liveConfig,fetchImpl).fetchUsage({provider:'omniroute',credential:{type:'api_key',apiKey:'secret'}},{fetch:fetchImpl})
   :await fetchUsageSnapshot(liveConfig,'secret',fetchImpl);
  assert.ok(report);
  assert.deepEqual(report.limits.filter(l=>native||l.scope.shared).map(l=>[l.amount.unit,l.amount.remaining,l.status,l.window?.resetsAt]),
   [['usd',7,'ok',Date.parse(next)]]);
  const expired=report.limits.find(l=>l.amount.unit==='tokens');
  if(!native)assert.equal(expired?.amount.used,2500);
  const notes=(native?report.notes:expired?.notes)?.join(' ')??'';
  if(native)assert.doesNotMatch(notes,/2500|exhausted|% left/i);
  else assert.equal(usageFreshness(expired!),'expired');
  assert.match(notes,/expired|stale|rollover|no longer current/i);
 });
}
test('[R18] stored daily usage that expires while reading cannot bind the new day without live refresh',async t=>{
 const resetAt='2026-12-10T00:00:00Z';
 t.mock.timers.enable({apis:['Date'],now:Date.parse(resetAt)-1_000});
 const fetchImpl:typeof fetch=async()=>{
  const personal={dailySpentUsd:5,dailyLimitUsd:5,dailyExceeded:true,dailyResetAtIso:resetAt};
  t.mock.timers.tick(1_000);
  return Response.json({allowed:true,personal});
 };
 const native=await createUsageProvider(config,fetchImpl).fetchUsage({provider:'omniroute',credential:{type:'api_key',apiKey:'secret'}},{fetch:fetchImpl});
 assert.deepEqual(native?.limits,[]);
 assert.match(native!.notes!.join(' '),/expired|stale|rollover|no longer current/i);
});
test('[R18] a month ending mid-probe cannot supply headroom or mix old spend with a new budget',async t=>{
 const edge='2027-01-01T00:00:00Z',next='2027-02-01T00:00:00Z';
 t.mock.timers.enable({apis:['Date'],now:Date.parse(edge)-1_000});
 const fetchImpl:typeof fetch=async url=>{
  if(!String(url).endsWith('/v1/me/status'))return Response.json({allowed:true});
  const cost={period:'monthly',usedUsd:10,limitUsd:10,resetAt:edge};
  const quota={id:'key_quota:monthly',source:'key_quota',window:'monthly',metric:'usd',used:5,limit:8,exceeded:false,resetAt:edge};
  t.mock.timers.tick(1_000);
  const budget={id:'budget',source:'budget',window:'monthly',metric:'usd',used:0,limit:10,exceeded:false,resetAt:next};
  return Response.json({usage:{cost},limits:[quota,budget]});
 };
 const report=await fetchUsageSnapshot(liveConfig,'secret',fetchImpl);
 const expired=report.limits.filter(l=>l.window?.resetsAt===Date.parse(edge));
 assert.deepEqual(expired.map(l=>l.amount.used),[10,5]);
 for(const row of expired){
  assert.equal(row.scope.shared,false);
  assert.match(row.notes?.join(' ')??'',/expired|stale|rollover/i);
 }
 const current=report.limits.find(l=>l.window?.resetsAt===Date.parse(next));
 assert.equal(current?.scope.tier,'metered');
 assert.equal(current?.amount.remaining,10);
});
test('[R18] a sliding minute bucket edge is not an unblock deadline, even with the scheduler grace period',async t=>{
 const edge='2026-12-09T12:01:00Z',fixedReset='2027-01-01T00:00:00Z';
 t.mock.timers.enable({apis:['Date'],now:Date.parse(edge)-1_000});
 const scope={type:'global',value:null};
 const monthly={id:'key_quota:monthly',source:'key_quota',window:'monthly',scope,metric:'usd',used:2,limit:5,exceeded:false,resetAt:fixedReset};
 // With no new traffic, half the previous bucket still counts at OMP's +30s grace.
 for(const [used,periodStartAt,resetAt] of [[3000,'2026-12-09T12:00:00Z',edge],[1500,edge,'2026-12-09T12:02:00Z']] as const){
  const tpm={id:'key_quota:tpm',source:'key_quota',window:'minute',scope,metric:'tokens',used,limit:1000,
   remaining:0,utilization:1,exceeded:true,periodStartAt,resetAt};
  const self={generatedAt:new Date().toISOString(),limits:[tpm,monthly]};
  const native=await usageReport(true,'secret',{allowed:true},self);
  assert.deepEqual(native.limits.map(l=>[l.amount.unit,l.amount.used,l.status,l.window?.resetsAt]),[
   ['tokens',used,'exhausted',undefined],['usd',2,'ok',Date.parse(fixedReset)],
  ]);
  const full=await usageReport(false,'secret',{allowed:true},self);
  const minute=full.limits.find(l=>l.amount.unit==='tokens');
  assert.equal(minute?.amount.used,used);
  assert.match([minute?.window?.resetLabel,...(minute?.notes??[]),...(full.notes??[])].join(' '),/sliding|bucket/i);
  if(resetAt===edge)t.mock.timers.tick(31_000);
 }
});
for(const live of [false,true]){
 const mode=live?'opted-in':'stored';
 test(`[PR19] ${mode} usage labels the oldest five-hour spend expiry without scheduling it`,async()=>{
  // Charges of $1.000001 and $5 an hour apart. At the first expiry plus OMP's
  // 30-second grace, the second charge alone still exhausts the $5 cap.
  const firstExpiry=Date.now()+3_600_000;
  for(const [used,expiry] of [[6.000001,firstExpiry],[5,firstExpiry+3_600_000]] as const){
   const personal={fiveHourSpentUsd:used,fiveHourLimitUsd:5,fiveHourExceeded:true,fiveHourResetAtIso:new Date(expiry).toISOString()};
   const legacy={allowed:true,personal,provider:null,providers:[]},self=live?{limits:[]}:undefined;
   const amount={unit:'usd',used,limit:5,usedFraction:1,remaining:0,remainingFraction:0};
   const native=await usageReport(true,'fixture-key',legacy,self);
   assert.deepEqual(native.limits.map(l=>[l.id,l.amount,l.status,l.window?.resetsAt]),[
    ['personal:five-hour',amount,'exhausted',undefined],
   ]);
   const full=await usageReport(false,'fixture-key',legacy,self);
   const five=full.limits.find(l=>l.id==='personal:five-hour');
   assert.ok(five);assert.deepEqual(five.amount,amount);assert.equal(five.status,'exhausted');
   assert.equal(five.window?.resetsAt,expiry);
   assert.match(five.window?.resetLabel??'',/oldest (?:spend|charge|usage|request)/i);
  }
 });
 test(`[PR19] ${mode} usage keeps fixed resets and five-hour enforcement even below the cap`,async()=>{
  const expiry=new Date(Date.now()+3_600_000).toISOString(),resetAt=new Date(Date.now()+14*3_600_000).toISOString();
  for(const exceeded of [false,true]){
   const personal={dailySpentUsd:8,dailyLimitUsd:8,dailyExceeded:true,dailyResetAtIso:resetAt,
    fiveHourSpentUsd:1.234375,fiveHourLimitUsd:4,fiveHourExceeded:exceeded,fiveHourPricingFailure:exceeded,fiveHourResetAtIso:expiry};
   const self=live?{limits:[{id:'usage_limit:daily',source:'usage_limit',metric:'usd',window:'daily',scope:{type:'global',value:null},
    used:8,limit:8,exceeded:true,resetAt}]}:undefined;
   for(const native of [false,true]){
    const report=await usageReport(native,'fixture-key',{allowed:true,personal},self);
    const daily=report.limits.find(l=>l.id==='personal:daily'),five=report.limits.find(l=>l.id==='personal:five-hour');
    assert.equal(daily?.window?.resetsAt,Date.parse(resetAt));
    assert.ok(five);assert.equal(five.status,exceeded?'exhausted':'ok');
    assert.deepEqual(five.amount,exceeded
     ?{unit:'usd',used:1.234375,limit:4,usedFraction:1,remaining:0,remainingFraction:0}
     :{unit:'usd',used:1.234375,limit:4,usedFraction:.30859375,remaining:2.765625,remainingFraction:.69140625});
    assert.equal(five.window?.resetsAt,native?undefined:Date.parse(expiry));
   }
  }
 });
}
test('weekly spend, cap, block and reset come from the same enforcement window in both reports',async t=>{
 const resetAt='2026-12-14T00:00:00Z';
 t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-10T00:00:00Z')});
 const weekly={id:'usage_limit:weekly',source:'usage_limit',metric:'usd',window:'weekly',scope:{type:'global',value:null},
  periodStartAt:'2026-12-07T00:00:00Z',resetAt,limit:8};
 for(const native of [false,true]){
  for(const blocked of [false,true]){
   const personal={weeklyWindowStartIso:'2026-12-04T12:00:00Z',weeklyResetAtIso:'2026-12-11T12:00:00Z',
    weeklyLimitUsd:12,weeklySpentUsd:blocked?1:3,weeklyExceeded:!blocked,weeklyHasUnpricedUsage:!blocked};
   const report=await usageReport(native,'secret',{allowed:true,personal},{limits:[{...weekly,used:blocked?5:2,exceeded:blocked}]});
   assert.deepEqual(report.limits.map(l=>[l.id,l.window?.resetsAt,l.status]),[
    ['personal:weekly',Date.parse(resetAt),blocked?'exhausted':'ok'],
   ]);
   const row=report.limits[0];
   assert.deepEqual(row.amount,blocked
    ?{unit:'usd',used:5,limit:8,usedFraction:1,remaining:0,remainingFraction:0}
    :{unit:'usd',used:2,limit:8,usedFraction:.25,remaining:6,remainingFraction:.75});
   assert.doesNotMatch(row.notes?.join(' ')??'',/unpriced/i);
  }
 }
});
test('six-decimal weekly status rounding does not exhaust a precise personal cap',async t=>{
 const resetAt='2026-12-14T00:00:00Z';
 t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-10T00:00:00Z')});
 const weekly={id:'usage_limit:weekly',source:'usage_limit',metric:'usd',window:'weekly',scope:{type:'global',value:null},
  periodStartAt:'2026-12-07T00:00:00Z',resetAt,limit:1,used:1,remaining:0,utilization:1,exceeded:false};
 for(const native of [false,true]){
  for(const personal of [
   {weeklyLimitUsd:1.0000004,weeklySpentUsd:1,weeklyExceeded:false,weeklyResetAtIso:resetAt},
   {weeklyLimitUsd:1.0000004,weeklySpentUsd:2,weeklyExceeded:true,weeklyResetAtIso:'2026-12-11T12:00:00Z'},
  ]){
   const report=await usageReport(native,'secret',{allowed:true,personal},{limits:[weekly]});
   assert.deepEqual(report.limits.map(l=>[l.id,l.window?.resetsAt,l.status]),[['personal:weekly',Date.parse(resetAt),'warning']]);
   const {amount}=report.limits[0];
   assert.equal(amount.used,1);assert.equal(amount.limit,1.0000004);
   assert.ok(amount.remaining!==undefined && Math.abs(amount.remaining-0.0000004)<1e-15);
   assert.ok(amount.remainingFraction!==undefined && Math.abs(amount.remainingFraction-0.00000039999984)<1e-15);
   assert.ok(amount.usedFraction!==undefined && Math.abs(amount.usedFraction-0.99999960000016)<1e-15);
  }
 }
});
for(const entry of [
 {id:'usage_limit:weekly',source:'usage_limit',metric:'usd',window:'weekly',periodStartAt:'2026-12-07T00:00:00Z',resetAt:'2026-12-14T00:00:00Z'},
 {id:'key_quota:rpm',source:'key_quota',metric:'requests',window:'minute',periodStartAt:'2026-12-09T12:00:00Z',resetAt:'2026-12-09T12:01:00Z'},
]){
 const counter={...entry,scope:{type:'global',value:null},used:1,limit:1,remaining:0,utilization:1};
 test(`rounded self-only ${entry.id} equality cannot block a key explicitly marked below its limit`,async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-09T12:00:00Z')});
  const self={limits:[{...counter,exceeded:false}]};
  const full=await usageReport(false,'secret',{allowed:false},self);
  assert.deepEqual(full.limits.map(l=>[l.amount.unit,l.amount.used,l.amount.limit,l.window?.resetsAt]),[
   [entry.metric,1,1,Date.parse(entry.resetAt)],
  ]);
  const row=full.limits[0];
  assert.notEqual(row.status,'exhausted');
  assert.equal(row.amount.usedFraction,undefined);assert.equal(row.amount.remainingFraction,undefined);
  const native=await usageReport(true,'secret',{allowed:false},self);
  // OMP also derives a binding fraction from raw used / limit when the fraction is omitted.
  assert.deepEqual(native.limits,[]);
  const notes=native.notes!.join(' ');
  assert.match(row.notes?.join(' ')??'',/round|precision/i);
  assert.match(notes,/1 unknown/i);assert.doesNotMatch(notes,/exhausted|No usable usage/);
 });
 test(`self-only ${entry.id} equality still blocks with explicit exhaustion or no enforcement flag`,async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-09T12:00:00Z')});
  for(const limit of [{...counter,exceeded:true},counter]){
   for(const native of [false,true]){
    const report=await usageReport(native,'secret',{allowed:false},{limits:[limit]});
    assert.deepEqual(report.limits.map(l=>[l.status,l.window?.resetsAt,l.amount]),[
     ['exhausted',native&&entry.window==='minute'?undefined:Date.parse(entry.resetAt),{unit:entry.metric,used:1,limit:1,usedFraction:1,remaining:0,remainingFraction:0}],
    ]);
   }
  }
 });
}
test('uncapped accounting rollovers are visible but cannot supply a native reset',async t=>{
 t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-09T12:00:00Z')});
 const resetAt='2027-01-01T00:00:00Z';
 const self={usage:{cost:{period:'monthly',currency:'USD',usedUsd:3.25,limitUsd:null,remainingUsd:null,resetAt}},limits:[]};
 const legacy={allowed:true,personal:{dailySpentUsd:1.5,dailyLimitUsd:null,dailyResetAtIso:'2026-12-10T00:00:00Z'}};
 const full=await usageReport(false,'secret',legacy,self);
 assert.deepEqual(full.limits.map(l=>[l.id,l.amount.used,l.amount.limit,l.window?.resetsAt]),[
  ['personal:daily',1.5,undefined,Date.parse('2026-12-10T00:00:00Z')],['status:monthly',3.25,undefined,Date.parse(resetAt)],
 ]);
 const native=await usageReport(true,'secret',legacy,self);
 assert.deepEqual(native.limits.map(row=>[row.label,row.amount,row.window,row.scope.shared,row.status]),[
  ['Personal daily spend',{unit:'usd',used:1.5},undefined,false,'unknown'],
  ['Monthly spend (metered)',{unit:'usd',used:3.25},undefined,false,'unknown'],
 ]);
 const notes=native.notes!.join(' ');
 assert.match(notes,/not key-wide/i);assert.match(notes,/overlap/i);
 assert.doesNotMatch(notes,/No usable usage/);
});
test('unknown prices, malformed caps, expired periods and amounts that would round to a false zero stay off native cards',async t=>{
 const now=Date.parse('2026-12-09T12:00:00Z'),future='2026-12-10T00:00:00Z';
 t.mock.timers.enable({apis:['Date'],now});
 const personal={dailySpentUsd:1.5,dailyLimitUsd:null,dailyResetAtIso:future};
 const cost={period:'daily',currency:'USD',usedUsd:1,limitUsd:null,resetAt:future};
 for(const [local,remote] of [
  [{dailyPricingFailure:true},{unpricedRequests:4}],
  [{dailyHasUnpricedUsage:true},{currency:'EUR'}],
  [{dailyLimitUsd:'bad'},{limitUsd:'unknown'}],
  [{dailyResetAtIso:new Date(now).toISOString()},{resetAt:new Date(now).toISOString()}],
  [{dailySpentUsd:.001},{usedUsd:.0049}],
  [{dailyResetAtIso:null},{period:'unknown'}],
 ]){
  const report=await usageReport(true,'secret',{allowed:true,personal:{...personal,...local}},{usage:{cost:{...cost,...remote}}});
  assert.deepEqual(report.limits,[]);
 }
 const zero=await usageReport(true,'secret',{allowed:true,personal:{...personal,dailySpentUsd:0}});
 assert.deepEqual(zero.limits.map(row=>row.amount),[{unit:'usd',used:0}]);
});

test('only the matching primary budget merges in the full report, keeping fail-closed flags and independent resets',async t=>{
 t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-08T12:00:00Z')});
 const budget=(id:string,window:string,used:number,limit:number,resetAt:string)=>({id,source:'budget',metric:'usd',window,scope:{type:'global',value:null},used,limit,exceeded:true,resetAt});
 const daily=budget('budget','daily',2,10,'2026-12-09T00:00:00Z');
 const monthly=budget('budget:monthly','monthly',7,80,'2027-01-01T00:00:00Z');
 const run=(limits:unknown[],period='daily')=>usageReport(false,'secret',{allowed:true},{usage:{cost:{period,currency:'USD',usedUsd:2,limitUsd:10,resetAt:daily.resetAt}},limits});
 const first=await run([daily,monthly]);
 assert.deepEqual(first.limits.map(l=>[l.label,l.amount.used,l.amount.limit,l.window?.resetsAt]),[
  ['Daily spend',2,10,Date.parse(daily.resetAt)],['Budget monthly (status)',7,80,Date.parse(monthly.resetAt)],
 ]);
 for(const row of first.limits){
  assert.equal(row.status,'exhausted');assert.equal(row.amount.usedFraction,1);assert.equal(row.amount.remainingFraction,0);assert.equal(row.amount.remaining,0);
  assert.match(row.notes!.join(' '),/exceeded/i);
 }
 assert.notEqual(first.limits[0].id,first.limits[1].id);assert.notEqual(first.limits[0].window?.id,first.limits[1].window?.id);
 const again=await run([{...monthly,used:9},daily]);
 assert.deepEqual(again.limits.map(l=>l.id),first.limits.map(l=>l.id));
 const other=await run([daily,monthly],'weekly');
 assert.deepEqual(other.limits.map(l=>l.label),['Weekly spend','Budget daily (status)','Budget monthly (status)']);
 assert.notEqual(other.limits[0].id,first.limits[0].id);assert.equal(other.limits[2].id,first.limits[1].id);
 const partial=await usageReport(false,'secret',{allowed:true},{usage:{cost:{period:'daily',usedUsd:2,limitUsd:null}},limits:[daily]});
 assert.deepEqual(partial.limits.map(l=>[l.id,l.amount.limit,l.status,l.window?.resetsAt]),[['status:daily',10,'exhausted',Date.parse(daily.resetAt)]]);
});
for(const [when,now] of [['future','2026-12-08T12:00:00Z'],['past','2026-12-10T12:00:00Z']] as const){
 test(`different ${when} resets keep the primary budget and spend summary separate`,async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse(now)});
  const cost={period:'daily',usedUsd:4,limitUsd:10,resetAt:'2026-12-09T00:00:00Z'};
  const budget={id:'budget',source:'budget',metric:'usd',window:'daily',used:9,limit:12,exceeded:true,resetAt:'2026-12-09T06:00:00Z'};
  const self={usage:{cost},limits:[budget]};
  const full=await usageReport(false,'secret',{allowed:true},self);
  assert.deepEqual(full.limits.map(l=>[l.amount.used,l.amount.limit,l.status,l.window?.resetsAt,l.scope.tier,l.scope.shared]),[
   [4,10,'ok',Date.parse(cost.resetAt),'metered',when==='future'],
   [9,12,'exhausted',Date.parse(budget.resetAt),'metered',when==='future'],
  ]);
  const native=await usageReport(true,'secret',{allowed:true},self);
  assert.deepEqual(native.limits,[]);
  const notes=native.notes!.join(' ');
  assert.match(notes,/2 metered budget counters/i);
  assert.match(notes,when==='past'?/2 expired/i:/1 exhausted/i);
  assert.doesNotMatch(notes,/00:00:00|06:00:00/);
 });
}
for(const exceeded of [false,true]){
 test(`[R17] the primary metered budget respects exceeded=${exceeded} at the displayed cap`,async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-09T12:00:00Z')});
  const periodStartAt='2026-12-09T00:00:00Z',resetAt='2026-12-10T00:00:00Z';
  const cost={period:'daily',currency:'USD',usedUsd:10,limitUsd:10,remainingUsd:0,usedPercent:100,periodStartAt,resetAt};
  const budget={id:'budget',source:'budget',scope:{type:'global',value:null},window:'daily',metric:'usd',
   used:10,limit:10,remaining:0,utilization:1,periodStartAt,resetAt,exceeded};
  const self={usage:{cost},limits:[budget]};
  const full=await usageReport(false,'secret',{allowed:true},self);
  assert.deepEqual(full.limits.map(l=>[l.amount.used,l.amount.limit,l.status,l.amount.usedFraction,l.amount.remaining,l.amount.remainingFraction]),
   [[10,10,exceeded?'exhausted':'unknown',exceeded?1:undefined,exceeded?0:undefined,exceeded?0:undefined]]);
  const native=await usageReport(true,'secret',{allowed:true},self);
  assert.deepEqual(native.limits,[]);
  const notes=native.notes!.join(' ');
  assert.match(notes,/1 metered budget counter\b/i);
  assert.match(notes,exceeded?/1 exhausted/i:/1 unknown/i);
  if(!exceeded)assert.doesNotMatch(notes,/exhausted/i);
 });
}
test('exhausted metered budgets cannot block a subscription or replace the key-wide reset',async t=>{
 t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-09T12:00:00Z')});
 const scope={type:'global',value:null};
 const daily={id:'budget',source:'budget',scope,metric:'usd',window:'daily',used:10,limit:10,exceeded:true,resetAt:'2026-12-10T00:00:00Z'};
 const monthly={...daily,id:'budget:monthly',window:'monthly',used:42,limit:40,resetAt:'2027-01-01T00:00:00Z'};
 const weekly={id:'usage_limit:weekly',source:'usage_limit',scope,metric:'usd',window:'weekly',used:12,limit:100,exceeded:false,resetAt:'2026-12-14T00:00:00Z'};
 const self={usage:{cost:{period:'daily',currency:'USD',usedUsd:10,limitUsd:10,resetAt:daily.resetAt}},limits:[daily,monthly,weekly]};
 const subscription={provider:'claude',connectionId:'private-plan',plan:'Pro',shared:true,quotas:{session:{usedPercentage:20,remainingPercentage:80}}};
 // No account scope is not evidence that every route is metered.
 for(const accountQuotas of [[subscription],undefined]){
  const native=await usageReport(true,'secret',{allowed:true},{...self,accountQuotas});
  assert.deepEqual(native.limits.map(l=>[l.amount.used,l.amount.limit,l.status,l.window?.resetsAt]),[
   [12,100,'ok',Date.parse(weekly.resetAt)],
  ]);
  const notes=native.notes!.join(' ');
  assert.match(notes,/2 metered budget counters.*2 exhausted/i);
  if(accountQuotas)assert.match(notes,/1 upstream account\b.*1 cached window\b/i);
 }
});
test('a metered budget with headroom is not a native reset candidate either',async t=>{
 t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-09T12:00:00Z')});
 const resetAt='2026-12-10T00:00:00Z';
 const cost={period:'daily',currency:'USD',usedUsd:2,limitUsd:10,resetAt};
 const budget={id:'budget',source:'budget',scope:{type:'global',value:null},metric:'usd',window:'daily',used:2,limit:10,exceeded:false,resetAt};
 for(const self of [{usage:{cost}},{limits:[budget]}]){
  const native=await usageReport(true,'secret',{allowed:true},self);
  assert.deepEqual(native.limits,[]);
  assert.match(native.notes!.join(' '),/1 metered budget counter\b/i);
  assert.doesNotMatch(native.notes!.join(' '),/exhausted/i);
 }
});
test('list-price totals disclose unpriced requests even when the known subtotal is zero',async()=>{
 for(const native of [false,true]){
  for(const listPriceUsd of [0,4.75]){
   const report=await usageReport(native,'secret',{allowed:true},{usage:{cost:{listPriceUsd,unpricedRequests:7}}});
   const notes=report.notes!.join(' ');
   if(!native)assert.match(notes,listPriceUsd===0?/list[- ]price[^0-9]*0\b/i:/list[- ]price[^0-9]*4\.75\b/i);
   assert.match(notes,/partial/i);
   assert.match(notes,/\b7 unpriced requests\b|unpriced requests\D*7\b/i);
  }
  const complete=await usageReport(native,'secret',{allowed:true},{usage:{cost:{listPriceUsd:0,unpricedRequests:0}}});
  assert.match(complete.notes!.join(' '),native?/self-service totals/i:/list[- ]price[^0-9]*0\b/i);
  assert.doesNotMatch(complete.notes!.join(' '),/partial/i);
 }
});
test('duplicate personal spend preserves a gateway pricing block without leaking unpriced model names',async t=>{
 t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-09T12:00:00Z')});
 const resetAt='2026-12-14T00:00:00Z';
 const report=await usageReport(true,'secret',{allowed:true,personal:{dailySpentUsd:1,dailyLimitUsd:8,dailyExceeded:false,weeklySpentUsd:0,weeklyLimitUsd:12,weeklyResetAtIso:resetAt,weeklyExceeded:true,weeklyHasUnpricedUsage:true,weeklyUnpricedModels:['private-name'],unpricedUsagePolicy:'fail_closed'}},
  {limits:[
   {id:'usage_limit:daily',source:'usage_limit',metric:'usd',window:'daily',used:1,limit:8,exceeded:true,scope:{type:'global',value:null}},
   {id:'usage_limit:weekly',source:'usage_limit',metric:'usd',window:'weekly',used:0,limit:12,exceeded:true,scope:{type:'global',value:null},resetAt},
  ]});
 assert.deepEqual(report.limits.map(l=>[l.id,l.status,l.amount.used,l.amount.usedFraction,l.amount.remaining]),[
  ['personal:daily','exhausted',1,1,0],['personal:weekly','exhausted',0,1,0],
 ]);
 assert.match(report.limits[1].notes!.join(' '),/unpriced/i);assert.doesNotMatch(JSON.stringify(report),/private-name/);
});
test('only key-wide windows enter native binding and reset scheduling; scoped measurements remain visible',async t=>{
 t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-07T12:00:00Z')});
 const account={provider:'upstream',connectionId:'private-id',quotas:{session:{usedPercentage:100,resetAt:'2027-01-01T00:00:00Z'}}};
 const legacy={allowed:true,personal:{dailySpentUsd:2,dailyLimitUsd:8,dailyResetAtIso:'2026-12-08T00:00:00Z'},providers:[account]};
 const token={source:'token_limit',metric:'tokens',window:'weekly',limit:100,used:100,exceeded:true,resetAt:'2026-12-14T00:00:00Z'};
 const self={limits:[
  {...token,id:'token_limit:1',scope:{type:'provider',value:'vendor'}},
  {...token,id:'token_limit:2',scope:{type:'model',value:'vendor/chat'}},
  {...token,id:'token_limit:3',scope:{type:'model',value:'vendor/se\x00cret'}},
 ],accountQuotas:[{...account,label:'private-label',shared:true}]};
 const report=await usageReport(false,'secret',legacy,self);
 assert.deepEqual(report.limits.map(l=>l.scope.modelId),[undefined,undefined,undefined,'vendor/chat','vendor/[redacted]']);
 assert.equal(report.limits[1].amount.usedFraction,1);assert.ok(report.limits[1].scope.accountId);
 const native=await usageReport(true,'secret',legacy,self);
 assert.deepEqual(native.limits.map(l=>[l.id,l.status,l.amount.remaining]),[['personal:daily','ok',6]]);
 const notes=native.notes!.join(' ');
 assert.deepEqual(report.limits.slice(2).map(l=>[l.amount.used,l.amount.unit,l.status]),Array(3).fill([100,'tokens','exhausted']));
 assert.match(notes,/1 critical.*upstream session/i);
 assert.match(notes,/3 scoped counters.*3 exhausted/i);
 assert.match(notes,/omniroute usage/);
 assert.doesNotMatch(JSON.stringify([native,report]),/private-|secret|\\u0000/);
});
test('compact usage counts equally spent accounts without deduplicating their windows',async()=>{
 const account=(connectionId:string)=>({provider:'vendor',connectionId,quotas:{weekly:{remainingPercentage:20}}});
 const report=await usageReport(true,'secret',{allowed:true,providers:[account('private-a'),account('private-b')]});
 const notes=report.notes!.join(' ');
 assert.match(notes.slice(0,48),/raw: 2 warnings/i);
 assert.match(notes,/2 upstream accounts.*2 cached windows/i);
 assert.match(notes,/vendor weekly.*20% left/i);
 assert.doesNotMatch(JSON.stringify(report),/private-/);
});
test('a refreshed self-service reading replaces a conflicting cached account window without duplicating it',async t=>{
 t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-09T00:00:00Z')});
 const account={provider:'claude',connectionId:'private-id'};
 const legacy={allowed:true,providers:[{...account,quotas:{weekly:{usedPercentage:125,resetAt:'2026-12-07T00:00:00Z'}}}]};
 const refreshed={...account,shared:true,fetchedAt:'2026-12-08T12:00:00Z',quotas:{
  weekly:{usedPercentage:15,remainingPercentage:85,resetAt:'2026-12-14T00:00:00Z'},
 }};
 const self={accountQuotas:[refreshed],accountQuota:refreshed};
 const full=await usageReport(false,'secret',legacy,self);
 assert.deepEqual(full.limits.map(l=>[l.amount.used,l.amount.usedFraction,l.status,l.window?.resetsAt]),[
  [15,.15,'ok',Date.parse('2026-12-14T00:00:00Z')],
 ]);
 const native=await usageReport(true,'secret',legacy,self);
 assert.deepEqual(native.limits,[]);
 const notes=native.notes!.join(' ');
 assert.match(notes,/1 upstream account\b.*1 cached window\b/i);
 assert.doesNotMatch(notes,/critical|warning|stale|expired|% left/i);
});
test('a partial account refresh cannot present a dropped exhausted window as current',async()=>{
 const account={provider:'github',connectionId:'private-id'};
 const legacy={allowed:true,providers:[{...account,quotas:{chat:{usedPercentage:70},premium_interactions:{usedPercentage:100}}}]};
 const self={accountQuotas:[{...account,shared:true,fetchedAt:'2026-12-08T12:00:00Z',quotas:{chat:{usedPercentage:15,remainingPercentage:85}}}]};
 const warning=/unconfirmed|not confirmed|stale/i;
 const full=await usageReport(false,'secret',legacy,self);
 const chat=full.limits.filter(l=>l.window?.label==='chat');
 assert.deepEqual(chat.map(l=>[l.amount.used,l.status]),[[15,'ok']]);
 assert.doesNotMatch(chat[0].notes?.join(' ')??'',warning);
 const premium=full.limits.find(l=>l.window?.label==='premium_interactions');
 assert.equal(premium?.amount.used,100);assert.equal(usageFreshness(premium!),'unconfirmed');
 const native=await usageReport(true,'secret',legacy,self);
 assert.deepEqual(native.limits,[]);
 const notes=native.notes!.join(' ');
 assert.match(notes,/1 unconfirmed.*2 cached windows/i);
 assert.doesNotMatch(notes,/critical|% left/i);
});
test('stale accounts without normalized quotas cannot leave apparently current cached readings',async()=>{
 const account={provider:'github',connectionId:'private-id'};
 const legacy={allowed:true,providers:[
  {...account,quotas:{premium_interactions:{usedPercentage:100}}},
  {provider:'github',connectionId:'private-other',quotas:{chat:{usedPercentage:25}}},
 ]};
 for(const snapshot of [{quotas:{}},{plan:'Pro'},{available:false,reason:'not_available'}]){
  const self={accountQuota:{...account,...snapshot,shared:true,stale:true,fetchedAt:'2026-12-08T09:00:00Z'}};
  const full=await usageReport(false,'secret',legacy,self);
  const other=full.limits.filter(l=>l.window?.label==='chat');
  assert.deepEqual(other.map(l=>l.amount.used),[25]);assert.doesNotMatch(other[0].notes?.join(' ')??'',/stale|unconfirmed/i);
  const premium=full.limits.find(l=>l.window?.label==='premium_interactions');
  assert.equal(premium?.amount.used,100);assert.equal(usageFreshness(premium!),'stale');
  const native=await usageReport(true,'secret',legacy,self);
  assert.deepEqual(native.limits,[]);
  const notes=native.notes!.join(' ');
  assert.match(notes,/1 stale.*2 upstream accounts.*2 cached windows/i);
  assert.doesNotMatch(notes,/critical|% left/i);
 }
});
test('matching self-service copies preserve raw overages and carry the stale warning only when flagged',async t=>{
 t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-09T00:00:00Z')});
 const account={provider:'claude',connectionId:'private-id'},resetAt='2026-12-14T00:00:00Z';
 const legacy={allowed:true,provider:{...account,quotas:{weekly:{usedPercentage:125,resetAt}}}};
 for(const stale of [true,undefined]){
  const self={accountQuota:{...account,shared:true,stale,fetchedAt:'2026-12-08T09:00:00Z',
   quotas:{weekly:{usedPercentage:100,remainingPercentage:0,resetAt}}}};
  const full=await usageReport(false,'secret',legacy,self);
  assert.deepEqual(full.limits.map(l=>[l.amount.used,l.amount.usedFraction,l.status]),[[125,1,'exhausted']]);
  assert.equal(/stale/i.test(full.limits[0].notes?.join(' ')??''),stale===true);
  const native=await usageReport(true,'secret',legacy,self);
  assert.deepEqual(native.limits,[]);
  const notes=native.notes!.join(' ');
  assert.match(notes,stale?/1 stale/i:/1 critical.*Claude weekly/i);
  assert.equal(/critical/i.test(notes),!stale);
  assert.doesNotMatch(notes,/125%|% left/i);
 }
});
test('self-service account snapshots alone are informational, not schedulable key windows',async()=>{
 const account={provider:'vendor',connectionId:'private-id',label:'private-label',stale:true,shared:true,quotas:{weekly:{usedPercentage:75,remainingPercentage:25}}};
 const self={accountQuotas:[account],accountQuota:account};
 const detailed=await usageReport(false,'secret',{allowed:false},self);
 assert.deepEqual(detailed.limits.map(l=>[l.label,l.amount.usedFraction]),[['vendor weekly (raw)',.75]]);
 const native=await usageReport(true,'secret',{allowed:false},self);
 assert.deepEqual(native.limits,[]);assert.match(native.notes!.join(' '),/1 stale.*1 cached window\b/i);
 assert.doesNotMatch(native.notes!.join(' '),/75%|25%|% left/i);
 assert.doesNotMatch(JSON.stringify([native,detailed]),/private-|No usable usage/);
});
test('native overview bounds details while counting all account windows and flagging unavailable readings',async t=>{
 t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-09T00:00:00Z')});
 const legacy={allowed:true,providers:[
  {provider:'zai',connectionId:'private-zai',quotas:{weekly:{usedPercentage:92}}},
  {provider:'github',connectionId:'private-github',quotas:Object.fromEntries(
   Array.from({length:24},(_,i)=>[`request-window-${i}`,{usedPercentage:86}]),
  )},
  {provider:'codex',connectionId:'private-codex',quotas:{session:{used:22,total:22},ambiguous:{used:9}}},
  {provider:'anthropic',connectionId:'private-anthropic',stale:true,quotas:{weekly:{remainingPercentage:1}}},
  {provider:'claude',connectionId:'private-claude',quotas:{expired:{remainingPercentage:2,resetAt:'2026-12-08T00:00:00Z'}}},
 ]};
 const native=await usageReport(true,'secret',legacy);
 assert.deepEqual(native.limits,[]);
 const notes=native.notes!.join(' ');
 assert.match(notes,/5 upstream accounts.*29 cached windows/i);
 assert.match(notes,/25 warnings.*Z\.AI weekly: 8% left/i);
 assert.match(notes.slice(0,72),/raw: 1 critical.*Codex session/i);
 for(const state of ['stale','expired','unknown'])assert.match(notes,new RegExp(`1 ${state}`,'i'));
 assert.match(notes,/not key-wide/i);
 assert.match(notes.slice(0,72),/\/omniroute usage/);
 assert.doesNotMatch(notes,/request-window|private-|14%|[12]% left|OMNIROUTE_LIVE_QUOTA_REFRESH|not cutoff-adjusted/i);
 assert.ok(notes.length<350,'native overview must not grow a note for every upstream window');
 const full=await usageReport(false,'secret',legacy);
 assert.equal(full.limits.length,29);
 assert.equal(full.limits.filter(l=>l.status==='warning').length,27);
 assert.match(full.notes!.join(' '),/billable inference.*not cutoff-adjusted/i);
});

test('account provider names use the complete sanitized prefix, not the first word or quota name',async()=>{
 const key='sk-private-provider';
 const report=await usageReport(false,key,{allowed:true,providers:[
   ...['claude','Anthropic','codex','github','zai','Multi Word weekly','Custom '+key,'sk-private-\u202eprovider'].map(provider=>({
   provider,connectionId:'private-id',quotas:{'weekly (raw) quota':{usedPercentage:90}},
  })),
 ]});
 assert.deepEqual(report.limits.filter(l=>l.scope.accountId).map(accountProvider),[
  'Claude','Anthropic','Codex','GitHub','Z.AI','Multi Word weekly','Custom [redacted]','Provider',
 ]);
});

test('returning to a cached dashboard distinguishes a passed fixed reset from a rolling charge expiry',async t=>{
 const now=Date.parse('2026-12-07T12:00:00Z'),resetAt=new Date(now+60_000).toISOString();
 t.mock.timers.enable({apis:['Date'],now});
 const report=await usageReport(false,'secret',{allowed:true,
  personal:{fiveHourSpentUsd:3,fiveHourLimitUsd:5,fiveHourResetAtIso:resetAt},
  provider:{provider:'upstream',quotas:{daily:{usedPercentage:100,resetAt}}}});
 assert.deepEqual(usageView(report,'overview').rows.map(row=>row.fraction),[1]);
 t.mock.timers.tick(60_000);
 const account=usageView(report,'accounts').rows[0];
 assert.ok(account.cells.includes('Expired'));
 assert.equal(account.fraction,undefined);
 assert.ok(usageView(report,'budgets').rows[0].cells.includes('$2 left'));
});
test('native warning examples are bounded and do not turn raw counts into percentages',async()=>{
 const provider='Custom upstream '+ 'a'.repeat(100),window='window-'+ 'b'.repeat(100);
 const legacy={allowed:true,provider:{provider,connectionId:'private-id',quotas:{[window]:{used:19,total:20}}}};
 const full=await usageReport(false,'secret',legacy);
 assert.equal(accountProvider(full.limits[0]),provider);
 assert.equal(full.limits[0].window?.label,window);
 assert.equal(full.limits[0].amount.unit,'unknown');
 const native=await usageReport(true,'secret',legacy);
 const notes=native.notes!.join(' ');
 assert.match(notes,/1 warning.*Custom upstream/i);
 assert.ok(!notes.includes(provider) && !notes.includes(window));
 assert.doesNotMatch(notes,/%|19 \/ 20/);
});

test('native provider uses credential and avoids stale last-good reports',async()=>{
 const provider=createUsageProvider(config,response({allowed:true})); assert.equal(provider.id,'omniroute');assert.equal(provider.retainLastGoodOnFailure,false);
 const result=await provider.fetchUsage({provider:'omniroute',credential:{type:'api_key',apiKey:'secret'}},{fetch:fetch as any});assert.deepEqual(result?.limits,[]);
});
for(const native of [false,true]){
 const mode=native?'native':'direct';
 test(`${mode} usage normalizes credential echoes before redaction and truncation`,async()=>{
  const marker='sk-private-test-value',controlEcho='sk-\x1bprivate-test-value';
  for(const [key,envKey] of [[marker,undefined],['fixture-key',controlEcho]] as const){
   const report=await usageReport(native,key,{allowed:true,providers:[{
    provider:`provider-${controlEcho}`,connectionId:`account-${controlEcho}`,quotas:{
     [`window-${marker}`]:{usedPercentage:25},
     [`window-${controlEcho}`]:{usedPercentage:100},
     ['x'.repeat(115)+controlEcho]:{usedPercentage:30},
    },
   },{provider:'x'.repeat(115)+controlEcho,connectionId:'x'.repeat(115)+controlEcho,quotas:{session:{usedPercentage:40}}}]},{},envKey);
   const text=JSON.stringify(report);assert.ok(!text.includes(marker));assert.ok(!text.includes('sk-pr'));assert.ok(!text.includes('\\u001b'));assert.match(text,/redacted/);
   if(native){assert.deepEqual(report.limits,[]);assert.match(report.notes!.join(' '),/1 critical.*provider-\[redacted\] window-\[redacted\]/);continue;}
   assert.equal(report.limits.length,4);assert.equal(report.limits[0].label,'provider-[redacted] window-[redacted] (raw)');assert.equal(report.limits[0].window?.label,'window-[redacted]');
   assert.equal(report.limits[2].window?.label,'x'.repeat(115)+'[reda');
   // This provider label is also the entire private connection ID, not just a credential echo.
   assert.equal(report.limits[3].label,'[redacted] session (raw)');
   assert.equal(report.limits[0].amount.usedFraction,.25);assert.equal(report.limits[1].amount.usedFraction,1);assert.equal(report.limits[1].status,'exhausted');
   assert.equal(new Set(report.limits.map(limit=>limit.id)).size,4);
  }
 });
 test(`${mode} usage keeps colliding account labels distinct and raw identities stable`,async()=>{
  const key='sk-private-test-value',long='a'.repeat(120);
  for(const [first,second] of [
   [{provider:'upstream',connectionId:'a'},{provider:'upstream',connectionId:'a\x1b'}],
   [{provider:'upstream',connectionId:long+'1'},{provider:'upstream',connectionId:long+'2'}],
   [{provider:'upstream',connectionId:key},{provider:'upstream',connectionId:'[redacted]'}],
   [{provider:'upstream',connectionId:'a'},{provider:'upstream\x1b',connectionId:'a'}],
   [{provider:'first',connectionId:'shared'},{provider:'second',connectionId:'shared'}],
   [{provider:'a:b',connectionId:'c'},{provider:'a',connectionId:'b:c'}],
  ]){
   const a={...first,quotas:{session:{usedPercentage:25}}},b={...second,quotas:{session:{usedPercentage:100}}};
   const forward=await usageReport(native,key,{allowed:true,providers:[a,b,{...a}]});
   const reverse=await usageReport(native,key,{allowed:true,providers:[b,a,{...b}]});
   if(native){
    assert.deepEqual(forward.limits,[]);assert.deepEqual(reverse.limits,[]);
    for(const report of [forward,reverse]){
     assert.match(report.notes!.join(' '),/1 critical.*2 upstream accounts.*2 cached windows/i);
     assert.ok(!JSON.stringify(report).includes(key));
    }
    continue;
   }
   assert.equal(forward.limits.length,2);assert.notEqual(forward.limits[0].scope.accountId,forward.limits[1].scope.accountId);assert.notEqual(forward.limits[0].id,forward.limits[1].id);
   assert.deepEqual(forward.limits.map(limit=>[limit.amount.usedFraction,limit.status]),[[.25,'ok'],[1,'exhausted']]);assert.deepEqual(reverse.limits,[...forward.limits].reverse());
   assert.ok(!JSON.stringify(forward).includes(key));
   const changed=await usageReport(native,key,{allowed:true,providers:[{...a,quotas:{session:{usedPercentage:50}}}]});
   assert.equal(changed.limits[0].id,forward.limits[0].id);assert.equal(changed.limits[0].scope.accountId,forward.limits[0].scope.accountId);
  }
 });
 test(`${mode} usage uses raw quota names rather than colliding display labels for identity`,async()=>{
  const key='sk-private-test-value',long='q'.repeat(120),names=['session','session\x1b',long+'1',long+'2',`window-${key}`,'window-[redacted]'];
  const entries=names.map((name,i)=>[name,{usedPercentage:(i+1)*10}] as const);
  const forward=await usageReport(native,key,{allowed:true,provider:{provider:'upstream',connectionId:'a',quotas:Object.fromEntries(entries)}});
  const reverse=await usageReport(native,key,{allowed:true,provider:{provider:'upstream',connectionId:'a',quotas:Object.fromEntries([...entries].reverse())}});
  if(native){
   assert.deepEqual(forward.limits,[]);assert.deepEqual(reverse.limits,[]);
   for(const report of [forward,reverse])assert.match(report.notes!.join(' '),/1 upstream account\b.*6 cached windows/i);
   assert.ok(!JSON.stringify(forward).includes(key));return;
  }
  assert.equal(forward.limits.length,names.length);assert.deepEqual(reverse.limits,[...forward.limits].reverse());
  assert.equal(new Set(forward.limits.map(limit=>limit.id)).size,names.length);assert.equal(new Set(forward.limits.map(limit=>limit.scope.windowId)).size,names.length);assert.equal(new Set(forward.limits.map(limit=>limit.window?.id)).size,names.length);
  assert.equal(new Set(forward.limits.map(limit=>limit.scope.accountId)).size,1);
  assert.deepEqual(forward.limits.map(limit=>limit.window?.label),['session','session',long,long,'window-[redacted]','window-[redacted]']);
  for(const limit of forward.limits){assert.equal(limit.window?.id,limit.scope.windowId);assert.equal(limit.label,`upstream ${limit.window?.label} (raw)`);}
  assert.ok(!JSON.stringify(forward).includes(key));
 });
 test(`${mode} usage anonymous fallbacks cannot collide with real connection names`,async()=>{
  const report=await usageReport(native,'secret',{allowed:true,providers:[
   {provider:'upstream',quotas:{session:{usedPercentage:25}}},
   {provider:'upstream',connectionId:'snapshot-1',quotas:{session:{usedPercentage:100}}},
   {provider:'upstream',quotas:{session:{usedPercentage:50}}},
  ]});
  if(native){
   assert.deepEqual(report.limits,[]);assert.match(report.notes!.join(' '),/3 upstream accounts.*3 cached windows/i);
   assert.doesNotMatch(JSON.stringify(report),/snapshot-1/);return;
  }
  assert.equal(report.limits.length,3);assert.equal(new Set(report.limits.map(limit=>limit.scope.accountId)).size,3);assert.equal(new Set(report.limits.map(limit=>limit.id)).size,3);
  assert.deepEqual(report.limits.map(limit=>limit.amount.usedFraction),[.25,1,.5]);
 });
}
test('absent provider quota snapshots are explained; present ones are not',async()=>{
 const hidden=await fetchUsageSnapshot(config,'secret',response({allowed:true,personal:{dailySpentUsd:1,dailyLimitUsd:5},provider:null,providers:[]}));
 assert.match(hidden.notes!.join(' '),/self:account-quota/);
 const shown=await fetchUsageSnapshot(config,'secret',response({allowed:true,providers:[{provider:'claude',connectionId:'a',quotas:{session:{usedPercentage:10}}}]}));
 assert.doesNotMatch(shown.notes!.join(' '),/self:account-quota/);
});
test('self-status limits map the gateway entry shape: units, labels, exceeded flags, stable ids',async t=>{
 t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-11-30T12:00:00Z')});
 const entry=(id:string,source:string,metric:string,window:string,used:number,limit:number,extra:object={})=>({id,source,metric,window,scope:{type:'global',value:null},limit,used,exceeded:false,resetAt:'2026-12-08T00:00:00Z',...extra});
 const limits=(used:number)=>[
  entry('usage_limit:weekly','usage_limit','usd','weekly',used,100),
  entry('key_quota:tpm','key_quota','tokens','minute',10,1000),
  entry('key_quota:rpm','key_quota','requests','minute',1,10,{exceeded:true}),
  entry('token_limit:t1','token_limit','tokens','daily',0,0,{tokenMetric:'input',scope:{type:'model',value:'vendor/chat'}}),
  entry('unrecognized','constructor','other','unknown',1,2,{scope:{type:'provider',value:'vendor/se\u0000cret'}}),
  entry('key_quota:tpm','key_quota','tokens','minute',999,1000),
  entry('budget','budget','usd','weekly',9,8,{exceeded:true}),
  entry('','key_quota','usd','monthly',1,2),
  entry('x'.repeat(257),'key_quota','usd','monthly',1,2),
  {id:'no-amount',exceeded:true},
  {source:'key_quota',metric:'usd',window:'monthly',used:1,limit:2},
 ];
 const run=async(list:unknown[],personal?:object)=>fetchUsageSnapshot(liveConfig,'secret',(async(url:unknown)=>String(url).endsWith('/me/status')
  ?Response.json({usage:{cost:{period:'weekly',usedUsd:2,limitUsd:8,listPriceUsd:5,resetAt:'2026-12-01T00:00:00Z'},tokens:{inputTokens:10,outputTokens:4}},limits:list})
  :Response.json({allowed:true,...(personal?{personal}:{})})) as typeof fetch);
 const a=await run(limits(1)),b=await run(limits(50).reverse());
 const cost=a.limits.find(l=>l.id==='status:weekly')!;
 assert.equal(cost.label,'Weekly spend');assert.deepEqual(cost.amount,{unit:'usd',used:2,limit:8,usedFraction:.25,remaining:6,remainingFraction:.75});
 assert.deepEqual(cost.window,{id:'status-weekly',label:'weekly',resetsAt:Date.parse('2026-12-01T00:00:00Z')});
 const rest=a.limits.filter(l=>l.id!=='status:weekly');
 assert.deepEqual(rest.map(l=>[l.label,l.amount.unit,l.status]),[
  ['Spend limit weekly (status)','usd','ok'],['Key quota minute tokens (status)','tokens','ok'],
  ['Key quota minute requests (status)','requests','exhausted'],['Token limit daily input tokens [vendor/chat] (status)','tokens','exhausted'],
  ['Limit [vendor/[redacted]] (status)','unknown','ok'],['Budget weekly (status)','usd','exhausted'],
 ]);
 assert.equal(rest[5].amount.used,9);
 assert.equal(rest[5].window?.resetsAt,Date.parse('2026-12-08T00:00:00Z'));
 assert.deepEqual(rest[0].amount,{unit:'usd',used:1,limit:100,usedFraction:.01,remaining:99,remainingFraction:.99});
 assert.deepEqual(rest[0].window,{id:rest[0].id,label:'Spend limit weekly',resetsAt:Date.parse('2026-12-08T00:00:00Z')});
 assert.equal(new Set(rest.map(l=>l.id)).size,6);assert.equal(rest[0].scope.windowId,rest[0].id);
 assert.equal(rest[1].amount.used,10);assert.equal(b.limits.find(l=>l.label===rest[1].label)?.amount.used,999);
 const ids=(r:typeof a)=>Object.fromEntries(r.limits.map(l=>[l.label,l.id]));
 assert.deepEqual(ids(b),ids(a));assert.equal(b.limits.find(l=>l.label==='Spend limit weekly (status)')?.amount.usedFraction,.5);
 const both=await run(limits(1),{weeklySpentUsd:1,weeklyLimitUsd:100});
 assert.deepEqual(both.limits.map(l=>l.label).filter(label=>/weekly/i.test(label)),['Personal weekly','Weekly spend','Budget weekly (status)']);
 assert.match(a.notes!.join(' '),/input: 10, output: 4, list-price: 5/);assert.doesNotMatch(a.notes!.join(' '),/No usable usage data/);
});

for(const [when,offset] of [['already past',-1],['exact boundary',0],['future',1]] as const){
 test(`[M1] fixed windows at ${when} preserve dated counters but only future limits bind`,async t=>{
  const now=Date.parse('2026-12-09T12:00:00Z'),resetAt=new Date(now+offset).toISOString();
  t.mock.timers.enable({apis:['Date'],now});
  for(const used of [2,8]){
   const legacy={allowed:true,personal:{dailySpentUsd:used,dailyLimitUsd:8,dailyResetAtIso:resetAt}};
   const self={limits:[
    {id:'token_limit:weekly',source:'token_limit',metric:'tokens',window:'weekly',used,limit:8,resetAt},
    {id:'budget:monthly',source:'budget',metric:'usd',window:'monthly',used,limit:8,resetAt},
   ]};
   const full=await usageReport(false,'secret',legacy,self);
   const status=used===8?'exhausted':'ok';
   assert.deepEqual(full.limits.map(l=>[l.amount.used,l.status,l.scope.shared,l.window?.resetsAt]),
    Array(3).fill([used,status,offset>0,now+offset]));
   for(const mode of [undefined,self]){
    const native=await usageReport(true,'secret',legacy,mode);
    assert.deepEqual(native.limits.map(l=>l.amount.unit),offset<=0?[]:mode?['usd','tokens']:['usd']);
    if(offset<=0){
     const notes=native.notes!.join(' ');
     assert.match(notes,mode?/3 expired/i:/1 expired/i);
     assert.doesNotMatch(notes,/exhausted|% left|T12:00:00/i);
    }
   }
  }
 });
}

test('[M1] an expired week cannot confirm a live legacy cap or supply precision to a live self-service cap',async t=>{
 const past='2026-12-09T00:00:00Z',future='2026-12-16T00:00:00Z';
 t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-09T12:00:00Z')});
 for(const staleSelf of [true,false]){
  const legacy={allowed:true,personal:{weeklySpentUsd:2,weeklyLimitUsd:1.0000004,weeklyExceeded:true,
   weeklyResetAtIso:staleSelf?future:past}};
  const self={limits:[{id:'usage_limit:weekly',source:'usage_limit',metric:'usd',window:'weekly',
   used:0.25,limit:1,exceeded:false,resetAt:staleSelf?past:future}]};
  const full=await usageReport(false,'secret',legacy,self);
  assert.deepEqual(full.limits.map(l=>[l.amount.used,l.scope.shared,l.window?.resetsAt]),
   [[2,false,Date.parse(staleSelf?future:past)],[0.25,!staleSelf,Date.parse(staleSelf?past:future)]]);
  const native=await usageReport(true,'secret',legacy,self);
  assert.deepEqual(native.limits.map(l=>[l.amount.used,l.amount.limit,l.amount.remaining,l.status]),
   staleSelf?[]:[[0.25,1,0.75,'ok']]);
 }
});

test('[M1] a past sliding edge or oldest charge expiry is not a fixed-window reset',async t=>{
 const resetAt='2026-12-09T12:00:00Z';
 t.mock.timers.enable({apis:['Date'],now:Date.parse(resetAt)+1000});
 const legacy={allowed:true,personal:{fiveHourSpentUsd:6,fiveHourLimitUsd:5,fiveHourResetAtIso:resetAt}};
 const self={limits:[{id:'key_quota:tpm',source:'key_quota',metric:'tokens',window:'minute',used:900,limit:1000,resetAt}]};
 const native=await usageReport(true,'secret',legacy,self);
 assert.deepEqual(native.limits.map(l=>[l.amount.used,l.status,l.window?.resetsAt]),
  [[6,'exhausted',undefined],[900,'warning',undefined]]);
});

test('budget rule counters retain priced headroom and historical deadlines without binding key resets',async t=>{
 const now='2026-12-10T00:00:00Z',day='2026-12-11T00:00:00Z',week='2026-12-14T00:00:00Z',month='2027-01-01T00:00:00Z';
 t.mock.timers.enable({apis:['Date'],now:Date.parse(now)});
 const rules=[
  budgetRule('allowance:daily','daily','Personal override',1.125,4,day),
  budgetRule('pool:private-week:weekly','weekly','Shared space',5,4,week),
  budgetRule('pool:private-old:daily','daily','Expired space',1,2,now),
  budgetRule('allowance:monthly','monthly','Rounded',.000001,.000001,month,false),
  budgetRule('allowance:total','total','All time',10.5,20,month), // Even a spurious timestamp must not reset a lifetime allowance.
 ];
 const legacy={allowed:true,personal:{dailySpentUsd:8,dailyLimitUsd:8,dailyExceeded:true,dailyResetAtIso:day}};
 const keyQuota={id:'key_quota:monthly',source:'key_quota',metric:'usd',window:'monthly',scope:{type:'global',value:null},used:5,limit:12,resetAt:month};
 const self={limits:[...rules,keyQuota]};
 const full=await usageReport(false,'secret',legacy,self);
 const [daily,weekly,expired,rounded,lifetime]=full.limits.slice(1,-1);
 assert.match(daily.label,/allowance.*daily.*Personal override/i);
 assert.match(weekly.label,/pool.*weekly.*Shared space/i);
 assert.match(lifetime.label,/allowance.*lifetime.*All time/i);
 assert.deepEqual([daily,weekly,expired,rounded,lifetime].map(row=>[row.scope.tier,row.scope.shared,row.window?.resetsAt,row.status]),[
  ['metered',false,Date.parse(day),'ok'],['metered',false,Date.parse(week),'exhausted'],
  ['metered',false,Date.parse(now),'ok'],['metered',false,Date.parse(month),'unknown'],['metered',false,undefined,'ok'],
 ]);
 assert.deepEqual(daily.amount,{unit:'usd',used:1.125,limit:4,usedFraction:.28125,remaining:2.875,remainingFraction:.71875});
 assert.deepEqual(weekly.amount,{unit:'usd',used:5,limit:4,usedFraction:1,remaining:0,remainingFraction:0});
 assert.equal(rounded.amount.remaining,undefined);
 assert.match(expired.notes?.join(' ')??'',/expired.*unknown/i);
 assert.doesNotMatch(JSON.stringify(full),/private-week|private-old/);
 const native=await usageReport(true,'secret',legacy,self);
 assert.deepEqual(native.limits.map(row=>[row.amount.unit,row.status,row.window?.resetsAt]),[
  ['usd','exhausted',Date.parse(day)],['usd','ok',Date.parse(month)],
 ]);
 assert.match(lifetime.notes?.join(' ')??'',/no reset/i);
 const notes=native.notes?.join(' ')??'';
 assert.match(notes,/5 metered budget counters.*1 exhausted.*1 expired.*1 unknown/i);
 assert.doesNotMatch(notes,/Personal override|Shared space|Expired space|All time|2\.875/i);
 assert.match(notes,/shadow.*without blocking/i);
 assert.match(notes,/fail.closed.*unpriced.*below.*personal/i);
});

test('same-label budget pools stay distinguishable without exposing group ids or credential text',async()=>{
 const key='session-key',envKey='environment-key';
 const pool=(group:string)=>({...budgetRule(`pool:${group}:total`,'total',`Team\x1b ${group} sess\x00ion-key environ\u202ement-key`,3,4,null),
  scope:{type:'model',value:'private-internal-model'}});
 const limits=[pool('pool-private-a'),pool('pool-private-b')];
 const full=await usageReport(false,key,{allowed:true},{limits},envKey);
 const reversed=await usageReport(false,key,{allowed:true},{limits:[limits[1],limits[0]]},envKey);
 assert.deepEqual(full.limits.map(row=>row.id),reversed.limits.map(row=>row.id).reverse());
 assert.notEqual(full.limits[0].window?.id,full.limits[1].window?.id);
 const native=await usageReport(true,key,{allowed:true},{limits},envKey);
 assert.deepEqual(native.limits,[]);
 assert.match(native.notes?.join(' ')??'',/2 metered budget counters/i);
 for(const row of full.limits)assert.match(row.label,/Team \[redacted\] \[redacted\] \[redacted\]/);
 assert.doesNotMatch(JSON.stringify([full,native]),/pool-private|private-internal-model|session-key|environment-key|\\u001b|\\u202e|\u202e/i);
});

test('self-status defaults only known legacy limit sources to a key-wide scope',async t=>{
 const resetAt='2026-12-14T00:00:00Z';
 t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-10T00:00:00Z')});
 const row={metric:'tokens',window:'weekly',used:12,limit:12,exceeded:true,resetAt};
 const self={limits:[
  {...row,id:'future:1',source:'future_limit'},
  {...row,id:'future:2',source:'constructor',scope:{type:'global',value:null}},
  {...row,id:'future:3',scope:{type:'global',value:null}},
  {...row,id:'token_limit:unknown-scope',source:'token_limit',scope:{type:'future_scope',value:'private-scope'}},
  {...row,id:'token_limit:null-scope',source:'token_limit',scope:null},
  {...row,id:'token_limit:invalid-global',source:'token_limit',scope:{type:'global',value:'private-scope'}},
  {...row,id:'token_limit:weekly',source:'token_limit'},
 ]};
 const full=await usageReport(false,'secret',{allowed:true},self);
 assert.deepEqual(full.limits.map(row=>row.scope.shared),[false,false,false,false,false,false,true]);
 const native=await usageReport(true,'secret',{allowed:true},self);
 assert.deepEqual(native.limits.map(row=>[row.id,row.status,row.window?.resetsAt]),[[full.limits[6].id,'exhausted',Date.parse(resetAt)]]);
 assert.doesNotMatch(JSON.stringify([full,native]),/future_scope|private-scope|future_limit/);
});

test('budget rule details require live quota consent and the self-status route',async()=>{
 const self={limits:[budgetRule('allowance:total','total','Rule consent',1,2,null)]};
 let liveCalls=0;
 const fetchImpl=endpoints(()=>Response.json({allowed:true,...self}),()=>{liveCalls++;return Response.json(self);});
 const stored=await fetchUsageSnapshot(config,'secret',fetchImpl);
 assert.equal(liveCalls,0);assert.deepEqual(stored.limits,[]);
 assert.match(stored.notes?.join(' ')??'',/live quota refresh.*billable/i);
 const live=await fetchUsageSnapshot(liveConfig,'secret',fetchImpl);
 assert.equal(liveCalls,1);
 assert.deepEqual(live.limits.map(row=>row.amount.remaining),[1]);
 assert.match(live.limits[0].label,/Rule consent/);
});

test('stored and live quota caches cannot reuse verbose native reports',()=>{
 const versions=[createUsageProvider(config).cacheVersion,createUsageProvider(liveConfig).cacheVersion];
 assert.notEqual(versions[0],versions[1]);
 for(const version of versions)assert.ok(version!==undefined && version>22);
});

function liveUsageCommand(settings=config,change?:'unrelated'|'active'){
 let handler:Parameters<ExtensionAPI['registerCommand']>[1]['handler']|undefined;
 let apiKey='fixture-key',sessionId='fixture-session';
 const credentials={generation:1};
 const paths:string[]=[],notices:unknown[]=[],confirmations:string[]=[];
 let approve:()=>boolean=()=>true;
 const pi:Pick<ExtensionAPI,'registerCommand'>={registerCommand:(name,command)=>{if(name==='usage')handler=command.handler;}};
 const fetchImpl:typeof fetch=async(input,init)=>{
  assert.equal(new Headers(init?.headers).get('authorization'),'Bearer fixture-key');
  paths.push(new URL(String(input)).pathname);
  if(change && paths.at(-1)==='/v1/me/status'){
   credentials.generation++;if(change==='active')apiKey='replacement';
  }
  return Response.json({allowed:true,personal:{dailySpentUsd:1,dailyLimitUsd:5}});
 };
 const provider={state:{config:settings},wireSessionId:()=>sessionId,ownsSource:()=>true} as unknown as Registration;
 registerDiagnosticCommands({pi:pi as ExtensionAPI,add:pi.registerCommand},settings,fetchImpl,{},(_ctx,message)=>notices.push(message),()=>{},undefined,provider);
 const run=(args='live',mode:ExtensionCommandContext['mode']='tui')=>handler!(args,{
  hasUI:true,mode,sessionManager:{getSessionId:()=>sessionId},modelRegistry:{authStorage:{credentials},getApiKeyForProvider:async()=>apiKey},
  ui:{confirm:async(_title:string,message:string)=>{confirmations.push(message);return approve();}},
 } as unknown as ExtensionCommandContext);
 return {run,paths,notices,confirmations,approval:(fn:()=>boolean)=>{approve=fn;},
  setKey:(key:string)=>{apiKey=key;},setSession:(id:string)=>{sessionId=id;}};
}
test('one approved live refresh survives an unrelated credential change but never relays an old account to a new key',async()=>{
 for(const change of ['unrelated','active'] as const){
  const command=liveUsageCommand(config,change);
  await command.run();
  assert.deepEqual(command.paths,['/api/usage/om-usage','/v1/me/status']);
  assert.equal(JSON.stringify(command.notices).includes('Personal daily'),change==='unrelated');
  if(change==='active')assert.match(String(command.notices.at(-1)),/credential.*withheld.*charges/i);
 }
});

test('explicit live usage requires one TUI billing confirmation per invocation; its opt-in is not sticky',async()=>{
 const command=liveUsageCommand();
 await command.run();await command.run();await command.run('json');
 assert.equal(command.confirmations.length,2);
 for(const prompt of command.confirmations)assert.match(prompt,/billable inference/i);
 assert.deepEqual(command.paths,Array(2).fill(['/api/usage/om-usage','/v1/me/status']).flat().concat('/api/usage/om-usage'));
});
test('one-time usage before chat verifies the UI session but never substitutes its transcript id for the current key',async()=>{
 const config=readConfig({OMNIROUTE_BASE_URL:'http://127.0.0.1:20128/v1'});
 const history=new RequestHistory(),inspection=history.bind('not-a-wire-id','main');
 const provider={state:{config},inspection,wireSessionId:()=>undefined,ownsSource:()=>true} as unknown as Registration;
 let command:Parameters<ExtensionAPI['registerCommand']>[1]['handler']|undefined;
 const pi:Pick<ExtensionAPI,'registerCommand'>={registerCommand:(name,cmd)=>{if(name==='usage')command=cmd.handler;}};
 const ids:(string|undefined)[]=[],calls:string[]=[];
 const load:typeof fetch=async input=>{calls.push(new URL(String(input)).pathname);return Response.json({allowed:true});};
 registerDiagnosticCommands({pi:pi as ExtensionAPI,add:pi.registerCommand},config,load,{},()=>{},()=>{},undefined,provider);
 let transcript='not-a-wire-id';
 const run=(confirm:()=>Promise<boolean>)=>command!('live',{mode:'tui',hasUI:true,sessionManager:{getSessionId:()=>transcript},
  modelRegistry:{getApiKeyForProvider:async(_provider:string,id?:string)=>{ids.push(id);return 'fixture';}},ui:{confirm},
 } as unknown as ExtensionCommandContext);
 await run(async()=>{transcript='replacement';return true;});assert.deepEqual(calls,[]);
 await run(async()=>true);
 assert.ok(ids.every(id=>id===undefined));
 assert.deepEqual(calls,['/api/usage/om-usage','/v1/me/status']);
});
test('explicit live usage cannot turn an independent live setting or an RPC dialog into approval',async()=>{
 const command=liveUsageCommand(liveConfig);
 for(const mode of ['rpc','print','json'] as const)await command.run('live',mode);
 assert.deepEqual(command.confirmations,[]);
 command.approval(()=>false);
 await command.run();
 assert.deepEqual(command.paths,[]);
 assert.match(String(command.notices.at(-1)),/cancel/i);
});
test('explicit live usage discards stale approvals when the session or effective key has changed',async()=>{
 for(const change of ['session','key']){
  const command=liveUsageCommand();
  command.approval(()=>{
   if(change==='key')command.setKey('other-key');else command.setSession('other-session');
   return true;
  });
  await command.run();
  assert.equal(command.confirmations.length,1);
  assert.deepEqual(command.paths,[]);
 }
});

test('an expired live approval cannot authorize the probe even if the host returns Yes',async t=>{
 t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-17T08:00:00Z')});
 const command=liveUsageCommand();
 command.approval(()=>{t.mock.timers.tick(60_001);return true;});
 await command.run();
 assert.deepEqual(command.paths,[]);
 assert.match(String(command.notices.at(-1)),/timed out/i);
});

test('reset timeline distinguishes fixed resets, rolling expiries, sliding edges and stale readings',async t=>{
 const now=Date.parse('2026-12-17T08:00:00Z');
 t.mock.timers.enable({apis:['Date'],now});
 const stamp=(mins:number)=>new Date(now+mins*60_000).toISOString();
 const report=await usageReport(false,'secret',{allowed:true,
  personal:{dailySpentUsd:5,dailyLimitUsd:5,dailyResetAtIso:stamp(10),fiveHourSpentUsd:3,fiveHourLimitUsd:3,fiveHourResetAtIso:stamp(15)},
  providers:[{provider:'stale-upstream',connectionId:'private',stale:true,quotas:{week:{usedPercentage:90,resetAt:stamp(5)}}},
   {provider:'expired-upstream',connectionId:'private2',quotas:{day:{usedPercentage:100,resetAt:stamp(-5)}}}],
 },{limits:[{id:'key_quota:rpm',source:'key_quota',metric:'requests',window:'minute',used:10,limit:10,resetAt:stamp(1)}]});
 const rows=usageView(report,'resets').rows;
 assert.match(rows[0].cells.join(' '),/sliding/i);
 assert.match(rows[1].cells.join(' '),/Personal daily.*fixed/i);
 assert.match(rows[2].cells.join(' '),/rolling/i);
 assert.match(rows[0].details.join(' '),/not an unblock/i);
 assert.match(rows[2].details.join(' '),/not.*(?:unblock|restore)/i);
 assert.deepEqual(rows[3].cells.slice(3),['—','Stale']);
 assert.deepEqual(rows[4].cells.slice(3),['—','Expired']);
 t.mock.timers.tick(2*60_000);
 assert.match(usageView(report,'resets').rows.find(row=>row.cells.join(' ').includes('Sliding'))?.cells.join(' ')??'',/edge passed/i);
});

test('fixed key limits use reported start and reset; rolling and metered edges stay unscheduled',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-17T08:00:00Z')});
  const prior='2026-12-16T20:00:00Z',next='2026-12-17T20:00:00Z',month='2027-01-01T00:00:00Z';
  const full=await usageReport(false,'secret',{allowed:true,personal:{dailyWindowStartIso:prior,dailyResetAtIso:next,dailySpentUsd:1,dailyLimitUsd:4,
    fiveHourWindowStartIso:prior,fiveHourResetAtIso:next,fiveHourSpentUsd:1,fiveHourLimitUsd:4}},
    {limits:[{id:'token_limit:month',source:'token_limit',periodStartAt:'2026-12-01T00:00:00Z',resetAt:month,window:'monthly',metric:'tokens',used:5,limit:10},
      {id:'budget:daily',source:'budget',periodStartAt:prior,resetAt:next,window:'daily',metric:'usd',used:5,limit:10}]});
  assert.deepEqual(full.limits.map(r=>r.window?.durationMs),[86_400_000,undefined,2_678_400_000,undefined]);
 });
test('unavailable accounts explain known reasons without reflecting raw labels or hiding current accounts',async()=>{
  const r=await usageReport(false,'secret',{allowed:true,providers:[{provider:'codex',plan:'ChatGPT Plus',quotas:{weekly:{usedPercentage:10}},
    quotaWindowThresholds:{weekly:85}}]},{accountQuotas:[{provider:'anthropic',connectionId:'private-connection-a',available:false,reason:'fetch_failed'},
    {provider:'github',connectionId:'private-connection-b',available:false,plan:'private@example.com',reason:'raw-private-error'}]});
  const view=usageView(r,'accounts');
  assert.match(JSON.stringify(view),/ChatGPT Plus/);
  assert.match(JSON.stringify(view),/85%.*cutoff|cutoff.*85%/i);
  assert.match(JSON.stringify(view),/refresh failed/i);
  assert.doesNotMatch(JSON.stringify(view),/private-connection|raw-private-error|private@example\.com/);
 });
test('personal pricing policy exposes valid unpriced models but keeps raw data private',async()=>{
  const r=await usageReport(false,'test-secret',{allowed:true,personal:{dailySpentUsd:1,dailyLimitUsd:5,
    dailyHasUnpricedUsage:true,dailyUnpricedModels:['cx/safe','cx/test-secret','C:\\private\\keys','//bad.example/private'],
    unpricedUsagePolicy:'count_as_zero'}});
  const details=usageView(r,'budgets').rows[0].details.join(' ');
  assert.match(details,/Unpriced models: cx\/safe/);
  assert.match(details,/count unpriced usage as zero.*pricing lookup failure/i);
  assert.doesNotMatch(details,/test-secret|private|bad\.example/);
 });
test('upstream warning percentage changes account status without changing budget warnings',async()=>{
 const settings=readConfig({OMNIROUTE_BASE_URL:config.baseUrl,OMNIROUTE_QUOTA_WARNING_PERCENT:'65'});
 const r=await fetchUsageSnapshot(settings,'fixture',response({allowed:true,personal:{dailySpentUsd:7,dailyLimitUsd:10},
  provider:{provider:'example',connectionId:'private',quotas:{notice:{remainingPercentage:35},under:{usedPercentage:64},full:{usedPercentage:100}}}}));
 assert.deepEqual(r.limits.map(row=>row.status),['ok','warning','ok','exhausted']);
});

test('mergeSelfStatus parses usage.daily and usage.weekly with listPriceUsd even when legacy usage returns 403',async()=>{
 const settings=readConfig({OMNIROUTE_BASE_URL:config.baseUrl,OMNIROUTE_LIVE_QUOTA_REFRESH:'true'});
 const r=await fetchUsageSnapshot(settings,'fixture',async url=>{
  if(String(url).endsWith('/me/status'))return Response.json({
   generatedAt:new Date().toISOString(),
   usage:{
    daily:{costUsd:1.25,listPriceUsd:4.5,requests:10,unpricedRequests:0},
    weekly:{costUsd:9.75,listPriceUsd:32.0,requests:80,unpricedRequests:2},
   },
  });
  return new Response('forbidden',{status:403});
 });
 const daily=r.limits.find(row=>row.id==='status:daily');
 const weekly=r.limits.find(row=>row.id==='status:weekly');
 assert.equal(daily?.amount.used,1.25);
 assert.equal(weekly?.amount.used,9.75);
 assert.match(daily?.notes?.join(' ')??'',/List-price total: \$4\.5/);
 assert.match(weekly?.notes?.join(' ')??'',/List-price total: \$32/);
 assert.match(r.notes?.join(' ')??'',/daily list-price: 4\.5.*weekly list-price: 32/);
});

test('usage account plan allowlist accepts Go, Pro Lite, Pro Max, ChatGPT Team, Edu, Education and Claude OAuth rate_limit_tier slugs',async()=>{
 const validPlans=[
  'Go','Pro Lite','ProLite','Pro Max','ProMax','ChatGPT Team','ChatGPTTeam','Edu','Education',
  'ChatGPT Go','Codex Pro Lite','Codex Pro Max','Codex Edu','ChatGPT Education',
  'default_claude_max_20x','default_claude_max_5x','default_claude_pro','default_claude_ai',
 ];
 const providers=validPlans.map((plan,i)=>({
  provider:plan.includes('claude')?'claude':'codex',connectionId:`conn-${i}`,plan,quotas:{weekly:{usedPercentage:10}},
 }));
 providers.push({provider:'claude',connectionId:'conn-bad',plan:'default_claude_private_org',quotas:{weekly:{usedPercentage:10}}});
 const r=await fetchUsageSnapshot(config,'secret',response({allowed:true,providers}));
 const notes=r.limits.flatMap(l=>l.notes??[]);
 for(const plan of validPlans){
  assert.equal(CONNECTION_PLAN_PATTERN.test(plan),true,`shared CONNECTION_PLAN_PATTERN should match ${plan}`);
  assert.ok(notes.includes(`Plan: ${plan}.`),`expected plan badge for ${plan}`);
 }
 assert.equal(CONNECTION_PLAN_PATTERN.test('default_claude_private_org'),false);
 assert.ok(!notes.some(n=>n.includes('default_claude_private_org')));
});
