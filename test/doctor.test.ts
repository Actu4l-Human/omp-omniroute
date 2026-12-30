import {test} from 'node:test';import assert from 'node:assert/strict';
import {setImmediate} from 'node:timers/promises';
import type {ExtensionAPI,ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import {readConfig,type Config} from '../src/catalog.ts';import {fetchModelHealth,OMNIROUTE_TOOL_NAMES,runDoctor,runLivenessProbe,type DoctorReport} from '../src/doctor.ts';
import {createCommandRouter} from '../src/command-router.ts';
import {registerDiagnosticCommands} from '../src/commands.ts';
import {doctorView} from '../src/doctor-view.ts';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';import {tmpdir} from 'node:os';import {join} from 'node:path';
const origin='https://127.0.0.1:20128';
const config=readConfig({OMNIROUTE_BASE_URL:origin+'/v1'});
const liveConfig=readConfig({OMNIROUTE_BASE_URL:config.baseUrl,OMNIROUTE_LIVE_QUOTA_REFRESH:'true'});
const paths=['/v1/models?limit=500','/v1/models/health','/v1/me/sessions','/v1/me/usage?range=1d','/api/usage/om-usage?format=json','/v1/me/status'];
const generatedAt='2026-12-01T12:00:00.000Z';
const periodStartAt='2026-12-01T00:00:00.000Z';
const emptyWindow={
 costUsd:0,listPriceUsd:0,unpricedRequests:0,requests:0,
 tokens:{input:0,output:0,cacheRead:0,cacheCreation:0,reasoning:0,total:0},
};
const selfStatus={
 apiKey:{id:'key-id',name:'private detail'},generatedAt,limits:[],
 usage:{
  cost:{period:'monthly',currency:'USD',periodStartAt,resetAt:'2027-01-01T00:00:00.000Z',usedUsd:0,limitUsd:null,
   remainingUsd:null,usedPercent:null,warningThreshold:null,listPriceUsd:0,unpricedRequests:0},
  tokens:{periodStartAt,inputTokens:0,outputTokens:0,cacheReadTokens:0,cacheCreationTokens:0,reasoningTokens:0,totalTokens:0},
  daily:{...emptyWindow,periodStartAt,resetAt:'2026-12-02T00:00:00.000Z'},
  weekly:{...emptyWindow,periodStartAt:'2026-11-30T00:00:00.000Z',resetAt:'2026-12-07T00:00:00.000Z'},
 },
};
function fixture(path:string):Response {
 switch(path){
  case '/v1/models?limit=500':return Response.json({data:[{id:'a'}]});
  case '/v1/models/health':return Response.json({data:[{id:'a',state:'ok'}]});
  case '/v1/me/sessions':return Response.json({sessions:[],total:0,limit:20,offset:0});
  case '/v1/me/usage?range=1d':return Response.json({
   range:'1d',generatedAt,coverage:{from:'2026-11-30T12:00:00.000Z',to:generatedAt,retentionDays:30,truncatedByRetention:false},
   summary:{requests:0,promptTokens:0,completionTokens:0,totalTokens:0,costUsd:0,listPriceUsd:0,successfulRequests:0,
    successRatePct:0,uniqueModels:0,avgLatencyMs:0,firstRequest:null,lastRequest:null},
   daily:[],dailyByModel:[],byProvider:[],byModel:[],byModelTruncated:false,
  });
  case '/api/usage/om-usage?format=json':return Response.json({allowed:true,personal:null,provider:null,providers:[]});
  case '/v1/me/status':return Response.json(selfStatus);
  default:return new Response(null,{status:404});
 }
}
test('doctor sheet puts actionable issues first, distinguishes a public catalog from key proof, and does not mutate the JSON report',async()=>{
 const key='private-doctor-fixture',envKey='env-doctor-fixture';
 const report=await runDoctor(config,key,async url=>{
  const path=String(url).slice(origin.length);
  if(path==='/v1/models?limit=500')return Response.json({data:[
   {id:'m',supported_endpoints:['responses','chat'],capabilities:{tool_calling:true,structured_output:false}},
   {id:'n',api_format:'responses',capabilities:{structured_output:true}},{id:'o',type:'chat'}]},
   {headers:{'x-model-catalog-version':'model-metadata-v3:static'}});
  if(path==='/v1/models/health')return Response.json({data:[{id:'m',state:'cooling'},{id:'unlisted',state:'ok'}]});
  return new Response('gateway-private-text',{status:403});
 });
 report.checks.push({id:'overrides-file',status:'error',message:`Bad ${key} ${envKey.replace('-','-\u200b')}\u001b[2J configuration`});
 const snapshot=structuredClone(report);
 const view=doctorView(report,[key,envKey]);
 assert.deepEqual(report,snapshot);
 assert.equal(view.bearer,'unconfirmed');assert.equal(view.models,3);assert.equal(view.errors,1);
 assert.ok(view.warnings>0);
 const checks=view.pages[0].rows;
 assert.equal(checks[0].state,'error');
 assert.ok(checks.some(row=>row.state==='unavailable' && row.details.some(line=>line.includes('OMNIROUTE_LIVE_QUOTA_REFRESH'))));
 assert.ok(checks.some(row=>row.state==='warning' && /key|bearer/i.test(row.label)));
 const catalog=view.pages.find(page=>page.id==='catalog')!;
 const structured=catalog.rows.find(row=>row.label==='Structured output');
 assert.ok(structured);assert.match(JSON.stringify(structured),/1 yes.*1 no.*1 unknown/i);
 assert.match(JSON.stringify(catalog),/2 unobserved/i);assert.match(JSON.stringify(catalog),/1 health-only/i);
 assert.match(JSON.stringify(catalog),/model-metadata-v3:static/);
 assert.doesNotMatch(JSON.stringify(view),/gateway-private-text|private-doctor|env-doctor|\\u001b|\u200b|sk-[a-z0-9]{8}/i);
});
test('missing credentials do not become zero models, while a real empty roster remains zero',async()=>{
 const denied=doctorView(await runDoctor(config,undefined,async()=>assert.fail('missing key is local')),[]);
 assert.equal(denied.models,undefined);assert.equal(denied.bearer,'unconfirmed');
 assert.equal(denied.pages[0].rows[0].state,'error');
 const empty=await runDoctor(config,'fixture-key',async url=>String(url).includes('/models?')?Response.json({data:[]}):fixture(String(url).slice(origin.length)));
 assert.equal(doctorView(empty,[]).models,0);
});
for(const live of [false,true]){
 test(`[H7] doctor ${live?'can verify the bearer through opted-in self-status alone':'leaves skipped self-status unavailable and the bearer unverified'}`,async()=>{
  const settings=readConfig({OMNIROUTE_BASE_URL:origin+'/v1',...(live?{OMNIROUTE_LIVE_QUOTA_REFRESH:'true'}:{})});
  const requested:string[]=[];
  const report=await runDoctor(settings,'fixture-key',async url=>{
   const path=String(url).slice(origin.length);
   requested.push(path);
   if(path.startsWith('/v1/models') || path==='/v1/me/status')return fixture(path);
   return new Response(null,{status:403});
  });
  assert.deepEqual(requested.sort(),paths.filter(path=>live || path!=='/v1/me/status').sort());
  const status=report.checks.find(c=>c.id==='self-status')!;
  const auth=report.checks.find(c=>c.id==='authentication')!;
  assert.equal(status.status,live?'ok':'unavailable');
  assert.equal(auth.status,live?'ok':'warning');
  if(!live){
   assert.match(status.message,/skipp|not (?:checked|queried|requested)|disabled/i);
   assert.match(auth.message,/no protected endpoint|unverified|not (?:verified|confirmed|validated)/i);
   assert.doesNotMatch(auth.message,/rejected|401/i);
  }
 });
}
test('doctor completes the paged catalog before starting five independent parallel GETs with live quota refresh enabled',async()=>{
 const requests:unknown[]=[];
 let concurrent=0;
 const r=await runDoctor(liveConfig,'secret',async(url,init)=>{
  const path=String(url).slice(origin.length);
  requests.push([url,init?.method,new Headers(init?.headers).get('authorization'),init?.redirect]);
  if(path==='/v1/models?limit=500')return Response.json({data:[{id:'vendor/a'}],has_more:true,last_id:'vendor/a'},{headers:{'x-omniroute-version':'3.8.56'}});
  if(path==='/v1/models?limit=500&after=vendor%2Fa')return Response.json({data:[{id:'b'}]},{headers:{'X-OmniRoute-Catalog':'last-good'}});
  if(path==='/v1/models/health'){
   await setImmediate();
   concurrent=requests.length;
   return Response.json({data:[{id:'vendor/a',state:'ok'},{id:'b',state:'cooling'}]});
  }
  return fixture(path);
 });
 assert.equal(concurrent,7);
 assert.deepEqual(requests,[paths[0],'/v1/models?limit=500&after=vendor%2Fa',...paths.slice(1)].map(path=>[origin+path,'GET','Bearer secret','error']));
 assert.equal(r.version,'3.8.56');assert.equal(r.modelCount,2);assert.equal(r.health?.states.cooling,1);
 assert.equal(r.health?.coverage.matched,2);assert.match(r.checks.map(c=>c.message).join(' '),/no pause observed/i);
 const models=r.checks.find(c=>c.id==='models')!;
 assert.equal(models.status,'warning');assert.match(models.message,/last-good/i);assert.match(models.message,/Inference was not tested/);
 for(const id of ['sessions','self-usage','usage','self-status','authentication'])assert.equal(r.checks.find(c=>c.id===id)?.status,'ok',id);
});
test('stale catalog warns, but an invalid continuation stops all optional probes',async()=>{
 const stale=await runDoctor(config,'secret',async url=>String(url).endsWith('?limit=500')
  ?Response.json({data:[{id:'a'}]},{headers:{'X-OmniRoute-Catalog':'STALE'}}):fixture(String(url).slice(origin.length)));
 const models=stale.checks.find(c=>c.id==='models')!;
 assert.equal(models.status,'warning');assert.match(models.message,/stale/i);
 const seen:string[]=[];
 const failed=await runDoctor(config,'secret',async url=>{
  seen.push(String(url));
  return Response.json({data:[{id:'a'}],has_more:true,last_id:'a'});
 });
 assert.deepEqual(seen,[origin+'/v1/models?limit=500',origin+'/v1/models?limit=500&after=a']);
 assert.equal(failed.modelCount,undefined);assert.equal(failed.checks.find(c=>c.id==='models')?.status,'error');
});
test('doctor stops at a 200 catalog error or refusal even when the page carries data',async()=>{
 for(const failure of [{error:{message:'private rejection'}},{allowed:false}]){
  for(const page of [1,2]){
   const seen:string[]=[];
   const report=await runDoctor(config,'secret',async url=>{
    const path=String(url).slice(origin.length);
    seen.push(path);
    if(seen.length<page)return Response.json({data:[{id:'a'}],has_more:true,last_id:'a'});
    if(seen.length===page)return Response.json({...failure,data:page===1?[]:[{id:'b'}],has_more:false});
    return fixture(path);
   });
   assert.deepEqual(seen,['/v1/models?limit=500','/v1/models?limit=500&after=a'].slice(0,page));
   assert.equal(report.modelCount,undefined);
   assert.equal(report.checks.find(c=>c.id==='models')?.status,'error');
   assert.notEqual(report.checks.find(c=>c.id==='authentication')?.status,'ok');
   assert.doesNotMatch(JSON.stringify(report),/private rejection|secret/);
  }
 }
});
test('catalog schema identity is not a deployment version or an unhealthy gateway',async()=>{
 const r=await runDoctor(liveConfig,'secret',async url=>String(url).endsWith('?limit=500')?Response.json({data:[{id:'a'}]},{headers:{'X-Model-Catalog-Version':'model-metadata-v1:static'}}):fixture(String(url).slice(origin.length)));
 assert.ok(r.checks.every(c=>c.status==='ok'));assert.equal(r.version,undefined);assert.equal(r.modelCount,1);assert.deepEqual(r.health,{total:1,states:{ok:1},coverage:{catalog:1,matched:1,unobserved:0,healthOnly:0}});
 assert.match(r.checks.find(c=>c.id==='version')!.message,/inference was not tested/i);
 assert.equal(r.gateway.catalog?.schema,'model-metadata-v1:static');
 assert.equal(r.gateway.inference,'not-tested');
});
test('gateway evidence distinguishes model declarations, read permissions and unknown live inference',async()=>{
 const r=await runDoctor(config,'secret',async url=>{
  const path=String(url).slice(origin.length);
  if(path===paths[0])return Response.json({data:[
   {id:'respond',api_format:'responses',supported_endpoints:['responses','responses','ws:/responses'],capabilities:{tool_calling:true,vision:false,structured_output:true}},
   {id:'respond',supported_endpoints:['responses'],capabilities:{structured_output:false}},
   {id:'talk',type:'audio',subtype:'speech',supported_endpoints:['audio-speech'],capabilities:{tool_calling:false}},
   {id:'talk',type:'audio',subtype:'transcription',supported_endpoints:['audio-transcriptions','private-endpoint']},
   {id:'bare',capabilities:{tool_calling:'true',reasoning:true,structured_output:'true'}},
  ]},{headers:{'X-Model-Catalog-Version':'model-metadata-v1:private-header','X-OmniRoute-Version':'3.8.56','X-OmniRoute-Catalog-Status':'partial'}});
  if(path===paths[2])return new Response('private-response',{status:403});
  if(path===paths[3])return new Response(null,{status:404});
  return fixture(path);
 });
 assert.partialDeepStrictEqual(r.gateway,{inference:'not-tested',bearer:'confirmed',deploymentVersion:'3.8.56',catalog:{rows:5,uniqueIds:3,completeness:'partial',freshness:'unconfirmed',
  declaredTransports:{responses:1,'responses-websocket':1,'audio-speech':1,'audio-transcriptions':1},undeclaredRows:1,
  declarations:{tools:{yes:1,no:1,unknown:3},vision:{yes:0,no:1,unknown:4},reasoning:{yes:1,no:0,unknown:4},structuredOutput:{yes:1,no:1,unknown:3}}},
  permissions:{models:'observed',health:'observed',sessions:'denied','self-usage':'not-found',usage:'observed','self-status':'not-tested'}});
 assert.equal(r.checks.find(c=>c.id==='models')?.status,'warning');
 assert.doesNotMatch(JSON.stringify(r),/private-(?:header|endpoint|response)|secret/);
});
test('override diagnostics report retired Claude Web IDs only and bound displayed mismatches',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'omp-doctor-'));
 try{
  const file=join(dir,'overrides.json');
  await writeFile(file,JSON.stringify(Object.fromEntries([
   'cw/claude-fable-5-1','omniroute/claude-web/claude-opus-4-8','cc/claude-opus-4-8','claude-web/claude-current',
   'cw/secret',...Array.from({length:100},(_,i)=>`unused-${i}`),
  ].map(id=>[id,{}]))));
  const r=await runDoctor({...config,overridesFile:file},'secret',async url=>fixture(String(url).slice(origin.length)));
  const missing=r.overrides?.unmatched??[];
  assert.deepEqual(missing.slice(0,4),[
   {id:'cw/claude-fable-5-1',reason:'retired-claude-web'},{id:'omniroute/claude-web/claude-opus-4-8',reason:'retired-claude-web'},
   {id:'cc/claude-opus-4-8'},{id:'claude-web/claude-current'},
  ]);
  assert.ok(missing.length<30);
  assert.match(r.checks.find(c=>c.id==='overrides-match')!.message,/105 unmatched/);
  assert.doesNotMatch(JSON.stringify(r),/secret/);
 }finally{await rm(dir,{recursive:true,force:true});}
});
test('present malformed and empty deployment versions warn without leaking the value',async()=>{
 for(const version of ['private-invalid-version','']){
  const r=await runDoctor(config,'secret',(async(url)=>String(url).includes('/health')?Response.json({data:[{id:'a',state:'ok'}]}):Response.json({data:[{id:'a'}]},{headers:{'x-omniroute-version':version}})) as typeof fetch);
  assert.equal(r.version,undefined);assert.equal(r.checks.find(c=>c.id==='version')?.status,'warning');
  if(version)assert.ok(!JSON.stringify(r).includes(version));
 }
});
test('a public catalog and health cannot validate a bearer rejected by protected routes',async()=>{
 const report=await runDoctor(liveConfig,'secret',async url=>{
  const path=String(url).slice(origin.length);
  if(path==='/v1/models?limit=500')return Response.json({data:[{id:'a'}]},{headers:{'X-OmniRoute-Version':'3.8.56-secret'}});
  if(path==='/v1/models/health')return fixture(path);
  return new Response('private rejection secret',{status:401});
 });
 const models=report.checks.find(c=>c.id==='models')!;
 assert.equal(models.status,'ok');assert.match(models.message,/bearer/i);assert.doesNotMatch(models.message,/authenticated catalog/i);
 const auth=report.checks.find(c=>c.id==='authentication')!;
 assert.equal(auth.status,'warning');assert.match(auth.message,/401/);assert.match(auth.message,/env(?:ironment)?-only/i);assert.match(auth.message,/public/i);
 for(const id of ['sessions','self-usage','usage','self-status']){
  const check=report.checks.find(c=>c.id===id)!;
  assert.equal(check.status,'warning');assert.match(check.message,/401/);
 }
 assert.doesNotMatch(JSON.stringify(report),/private rejection|secret/);
});
test('catalog denial is a hard failure without any optional requests or raw error output',async()=>{
 let calls=0;
 const report=await runDoctor(config,'secret',async()=>{calls++;return new Response('private rejection secret',{status:401});});
 assert.equal(calls,1);
 for(const id of ['models','authentication'])assert.equal(report.checks.find(c=>c.id===id)?.status,'error');
 assert.match(report.checks.find(c=>c.id==='authentication')!.message,/401/);
 assert.doesNotMatch(JSON.stringify(report),/private rejection|secret/);
});
test('arbitrary JSON and malformed optional payloads cannot validate a bearer',async()=>{
 for(const invalid of [false,true]){
  const r=await runDoctor(liveConfig,'secret',async url=>{
   const path=String(url).slice(origin.length);
   if(path==='/v1/models?limit=500')return fixture(path);
   if(!invalid)return Response.json({anything:'private detail'});
   switch(path){
    case '/v1/models/health':return Response.json({data:[{id:'a\u001b',state:'ok'}]});
    case '/v1/me/sessions':return Response.json({sessions:[{id:42}]});
    case '/v1/me/usage?range=1d':return Response.json({summary:{requests:'private detail'}});
    case '/api/usage/om-usage?format=json':return Response.json({allowed:'true'});
    default:return Response.json({limits:{},usage:{unrelated:true}});
   }
  });
  for(const id of ['sessions','self-usage','usage','self-status','health','authentication'])assert.equal(r.checks.find(c=>c.id===id)?.status,'warning',id);
  assert.equal(r.health,undefined);assert.doesNotMatch(JSON.stringify(r),/private detail|secret/);
 }
});
const protectedPaths={
 sessions:'/v1/me/sessions','self-usage':'/v1/me/usage?range=1d',
 usage:'/api/usage/om-usage?format=json','self-status':'/v1/me/status',
};
function doctorWithOnly(path:string,response:Response){
 return runDoctor(path===protectedPaths['self-status']?liveConfig:config,'secret',async url=>{
  const requested=String(url).slice(origin.length);
  if(requested===path)return response;
  if(requested.startsWith('/v1/models'))return fixture(requested);
  return new Response(null,{status:403});
 });
}
const minuteQuota={id:'key_quota:rpm',source:'key_quota',metric:'requests',window:'minute',scope:{type:'global',value:null},
 periodStartAt:generatedAt,resetAt:'2026-12-01T12:01:00.000Z',used:.5,limit:10,remaining:9.5,utilization:.05,exceeded:false};
test('fractional sliding-minute RPM and TPM independently verify the bearer through self-status',async()=>{
 for(const quota of [minuteQuota,{...minuteQuota,id:'key_quota:tpm',metric:'tokens'}]){
  const payload={...selfStatus,generatedAt:'2026-12-01T12:00:30.000Z',limits:[quota]};
  const report=await doctorWithOnly(protectedPaths['self-status'],Response.json(payload));
  for(const id of ['self-status','authentication'])assert.equal(report.checks.find(c=>c.id===id)?.status,'ok',quota.id);
  assert.doesNotMatch(JSON.stringify(report),/private detail|secret/);
 }
});
test('malformed quota counters and fractional non-sliding counts cannot verify the bearer',async()=>{
 for(const quota of [
  {...minuteQuota,used:-.5},{...minuteQuota,used:'0.5'},{...minuteQuota,used:null},{...minuteQuota,limit:10.5},
  {...minuteQuota,window:'daily'},{...minuteQuota,source:'token_limit',metric:'tokens',id:'token_limit:input'},
  {...minuteQuota,source:'token_limit',metric:'tokens',id:'token_limit:input',window:'daily'},
 ]){
  const report=await doctorWithOnly(protectedPaths['self-status'],Response.json({...selfStatus,limits:[quota]}));
  for(const id of ['self-status','authentication'])assert.equal(report.checks.find(c=>c.id===id)?.status,'warning',JSON.stringify(quota));
 }
});
test('malformed recognized fields and a bare allow flag are not protected authentication evidence',async()=>{
 for(const [id,payload] of [
  ['self-status',{usage:{tokens:{inputTokens:'private detail'}}}],
  ['self-status',{usage:{tokens:{totalTokens:1.5}}}],
  ['self-status',{usage:{cost:{usedUsd:-1}}}],
  ['self-status',{usage:{daily:{requests:'private detail'}}}],
  ['self-status',{usage:{weekly:{tokens:{total:-1}}}}],
  ['self-status',{limits:[]}],
  ['self-status',{limits:[],usage:{}}],
  ['self-status',{limits:[],usage:{cost:{limitUsd:null}}}],
  ['self-status',{limits:[{id:'daily',used:'private detail',limit:-1}]}],
  ['usage',{allowed:true}],
  ['usage',{allowed:true,personal:{dailySpentUsd:'private detail'}}],
  ['usage',{allowed:true,personal:null,provider:null,providers:'private detail'}],
  ['usage',{allowed:true,providers:[{provider:42,quotas:'private detail'}]}],
  ['self-usage',{summary:{requests:-1}}],
  ['sessions',{sessions:[],total:'private detail',limit:20,offset:0}],
 ] as const){
  const report=await doctorWithOnly(protectedPaths[id],Response.json(payload));
  for(const check of [id,'authentication'])assert.equal(report.checks.find(c=>c.id===check)?.status,'warning',JSON.stringify(payload));
  assert.doesNotMatch(JSON.stringify(report),/private detail|secret/);
 }
});
test('only a coherent first page of sessions can independently verify the bearer',async()=>{
 const sessions=[{id:'as_private'}];
 for(const [payload,expected] of [
  [{sessions,total:1,limit:20,offset:0},'ok'],
  [{sessions,total:2,limit:1,offset:0},'ok'],
  [{sessions},'warning'],
  [{sessions,limit:20,offset:0},'warning'],
  [{sessions,total:1,offset:0},'warning'],
  [{sessions,total:1,limit:20},'warning'],
  [{sessions,total:0,limit:20,offset:0},'warning'],
  [{sessions,total:2,limit:20,offset:1},'warning'],
  [{sessions,total:2,limit:20,offset:0},'warning'],
  [{sessions:[...sessions,{id:'as_second'}],total:2,limit:1,offset:0},'warning'],
 ] as const){
  const report=await doctorWithOnly(protectedPaths.sessions,Response.json(payload));
  for(const id of ['sessions','authentication'])assert.equal(report.checks.find(c=>c.id===id)?.status,expected,JSON.stringify(payload));
  assert.doesNotMatch(JSON.stringify(report),/as_private|as_second/);
 }
});
test('each protected route can independently verify a bearer even with zero usage or no configured limits',async()=>{
 for(const [id,path] of Object.entries(protectedPaths)){
  const report=await doctorWithOnly(path,fixture(path));
  assert.equal(report.checks.find(c=>c.id===id)?.status,'ok',id);
  assert.equal(report.checks.find(c=>c.id==='authentication')?.status,'ok',id);
  assert.doesNotMatch(JSON.stringify(report),/private detail|secret/);
 }
});
test('mixed protected responses distinguish scope, invalid bearer, and access to a valid endpoint',async()=>{
 const r=await runDoctor(liveConfig,'secret',async url=>{
  const path=String(url).slice(origin.length);
  if(path==='/v1/me/sessions')return new Response('private detail',{status:403});
  if(path==='/v1/me/usage?range=1d')return new Response('private detail',{status:401});
  if(path==='/api/usage/om-usage?format=json')return Response.json({allowed:false,error:{message:'private detail'}});
  if(path==='/v1/models/health')throw new Error('private detail secret');
  return fixture(path);
 });
 for(const id of ['sessions','self-usage','usage','health','authentication'])assert.equal(r.checks.find(c=>c.id===id)?.status,'warning',id);
 assert.match(r.checks.find(c=>c.id==='sessions')!.message,/self:usage/);
 assert.match(r.checks.find(c=>c.id==='usage')!.message,/allowUsageCommand/);
 assert.match(r.checks.find(c=>c.id==='authentication')!.message,/401/);
 assert.equal(r.checks.find(c=>c.id==='self-status')?.status,'ok');
 assert.doesNotMatch(JSON.stringify(r),/private detail|secret/);
});
test('an independently valid self-status can verify the bearer even without other permissions',async()=>{
 for(const payload of [
  {usage:{cost:{usedUsd:0}}},
  {limits:[],usage:{tokens:{totalTokens:0}}},
  {limits:[{id:'daily',metric:'usd',used:0,limit:10}]},
 ]){
  const r=await doctorWithOnly(protectedPaths['self-status'],Response.json(payload));
  for(const id of ['self-status','authentication'])assert.equal(r.checks.find(c=>c.id===id)?.status,'ok',JSON.stringify(payload));
  for(const id of ['sessions','self-usage','usage'])assert.equal(r.checks.find(c=>c.id===id)?.status,'warning',id);
  assert.match(r.checks.find(c=>c.id==='usage')!.message,/allowUsageCommand/);
 }
});
test('a refusal or error envelope is not a successful self-status even with plausible data',async()=>{
 for(const denial of [{allowed:false},{error:'private detail'}]){
  const r=await runDoctor(liveConfig,'secret',async url=>String(url).endsWith('/me/status')
   ?Response.json({...selfStatus,...denial}):fixture(String(url).slice(origin.length)));
  assert.equal(r.checks.find(c=>c.id==='self-status')?.status,'warning');
  assert.equal(r.checks.find(c=>c.id==='usage')?.status,'ok');
  assert.doesNotMatch(JSON.stringify(r),/private detail|secret/);
 }
});
test('optional missing health does not invalidate successful basic catalog',async()=>{
 const r=await runDoctor(config,'secret',(async(url)=>String(url).includes('/health')?new Response('secret',{status:404}):Response.json({data:[]})) as typeof fetch);
 assert.equal(r.checks.find(c=>c.id==='models')?.status,'ok');assert.equal(r.checks.find(c=>c.id==='health')?.status,'warning');assert.ok(!JSON.stringify(r).includes('secret'));
});
test('invalid catalog is reported, not silently accepted',async()=>{
 const r=await runDoctor(config,'secret',(async()=>Response.json({data:[{id:99}]})) as typeof fetch);assert.equal(r.checks.find(c=>c.id==='models')?.status,'error');
});
test('rows without a usable ID warn like discovery instead of failing the whole doctor run',async()=>{
 const r=await runDoctor(config,'secret',(async(url)=>String(url).includes('/health')?Response.json({data:[{id:'good',state:'ok'}]}):Response.json({data:[{id:'good'},{id:''},{noId:true},{id:'a\u001b'},{id:'x'.repeat(513)}]})) as typeof fetch);
 const models=r.checks.find(c=>c.id==='models')!;
 assert.equal(models.status,'warning');assert.match(models.message,/4 row\(s\) lack a usable model ID/);assert.equal(r.modelCount,5);
 assert.deepEqual(r.health?.coverage,{catalog:1,matched:1,unobserved:0,healthOnly:0});assert.ok(r.checks.some(c=>c.id==='sessions'));
});
test('session attribution wording follows the transport actually used',async()=>{
 const fetchImpl=(async(url:unknown)=>String(url).includes('/me/sessions')?Response.json({sessions:[],total:0,limit:20,offset:0}):Response.json({data:[{id:'a'}]})) as typeof fetch;
 const wrapped=await runDoctor(config,'secret',fetchImpl);
 assert.match(wrapped.checks.find(c=>c.id==='sessions')!.message,/Chat requests carry X-OmniRoute-Session-Id/);
 const native=await runDoctor({...config,inspectRequests:false},'secret',fetchImpl);
 assert.match(native.checks.find(c=>c.id==='sessions')!.message,/carry no X-OmniRoute-Session-Id/);
});
test('doctor shows validated endpoint and transport before other checks',async()=>{
 const r=await runDoctor(config,'secret',(async()=>Response.json({data:[]})) as typeof fetch);
 assert.equal(r.checks[0].id,'endpoint');assert.ok(r.checks[0].message.includes(config.baseUrl));assert.match(r.checks[0].message,/HTTPS/);
 const local=await runDoctor({...config,baseUrl:'http://localhost:20128/v1'},'secret',(async()=>Response.json({data:[]})) as typeof fetch);assert.match(local.checks[0].message,/loopback HTTP/);
});
function doctorCommand(settings:Config,key:string,fetchImpl:typeof fetch,modelId?:string){
 const commands:Parameters<ExtensionAPI['registerCommand']>[1][]=[];
 const pi={registerCommand:(_name,command)=>{commands.push(command);}} satisfies Pick<ExtensionAPI,'registerCommand'>;
 let notice='';
 const ctx={mode:'print',hasUI:false,ui:{notify:(text:string)=>{notice=text;}},models:{current:()=>modelId?{provider:'omniroute',id:modelId}:undefined},
  modelRegistry:{getApiKeyForProvider:async()=>key}} as ExtensionContext;
 registerDiagnosticCommands(createCommandRouter(pi as ExtensionAPI),settings,fetchImpl,{OMNIROUTE_API_KEY:key},(_ctx,data)=>{
  notice=typeof data==='string'?data:JSON.stringify(data);
 },()=>{});
 const [command]=commands;
 assert.ok(command);
 return {complete:command.getArgumentCompletions,run:async(args:string)=>{await command.handler(`doctor ${args}`.trimEnd(),ctx);return notice;}};
}

test('doctor share hides endpoint components throughout JSON without dropping diagnostic evidence',async()=>{
 const hostname='doctor-share-fixture.invalid',port='48291',prefix='/team-private';
 const gateway=`https://${hostname}:${port}`,baseUrl=`${gateway}${prefix}/v1`,key='fixture-doctor-share-bearer';
 const selected=`fixture/${hostname.toUpperCase()}:${port}${prefix}/v1/${port}`;
 const command=doctorCommand(readConfig({OMNIROUTE_BASE_URL:baseUrl}),key,async input=>{
  const path=String(input).slice(gateway.length).replace(prefix,'');
  if(path==='/v1/models?limit=500')return Response.json({data:[{id:'a'},{id:'b'}]},
   {headers:{'x-omniroute-version':'3.8.57','x-model-catalog-version':'model-metadata-v3:static'}});
  return fixture(path);
 },selected);
 const normal:DoctorReport=JSON.parse(await command.run(''));
 assert.ok(normal.checks.find(check=>check.id==='endpoint')?.message.includes(baseUrl));
 assert.equal(normal.roles?.current?.id,selected);
 const output=await command.run('share');
 assert.ok(output.startsWith('{'),'doctor share must return a JSON report');
 for(const secret of [hostname,port,prefix,key])assert.ok(!output.toLowerCase().includes(secret),'share report leaked endpoint details or credentials');
 const shared:DoctorReport=JSON.parse(output);
 assert.equal(shared.share,true);
 assert.deepEqual(shared.checks.find(check=>check.id==='endpoint'),{id:'endpoint',status:'ok',message:'Configured API endpoint: hidden (HTTPS).'});
 assert.equal(shared.version,'3.8.57');assert.equal(shared.modelCount,2);
 assert.equal(shared.gateway.catalog?.schema,'model-metadata-v3:static');assert.equal(shared.gateway.catalog?.rows,2);
 assert.deepEqual(shared.gateway,normal.gateway);
 assert.deepEqual(shared.checks.map(({id,status})=>[id,status]),normal.checks.map(({id,status})=>[id,status]));
 assert.match(JSON.stringify(doctorView(shared,[key])),/endpoint: hidden \(HTTPS\)/);
});

test('doctor share preserves diagnostic IDs and enums when they match the hostname or bearer',async()=>{
 for(const hostname of ['ok','models','unavailable','not-tested','unconfirmed']){
  const gateway=`https://${hostname}`;
  const command=doctorCommand({...config,baseUrl:`${gateway}/v1`},'observed',async input=>fixture(String(input).slice(gateway.length)),hostname);
  const shared:DoctorReport=JSON.parse(await command.run('share'));
  assert.equal(shared.checks.find(check=>check.id==='models')?.status,'ok');
  assert.equal(shared.checks.find(check=>check.id==='self-status')?.status,'unavailable');
  assert.equal(shared.gateway.permissions.models,'observed');
  assert.equal(shared.gateway.inference,'not-tested');
  assert.equal(shared.gateway.catalog?.freshness,'unconfirmed');
  assert.equal(shared.roles?.current?.id,'[hidden]');
  assert.equal(doctorView(shared,[]).pages[0].rows.find(row=>row.label==='Model discovery')?.state,'ok');
 }
});

test('doctor share scrubs role and preset values and overlapping credentials in tool guidance, not fixed tool IDs',async()=>{
 const gateway='https://image';
 const settings={getModelRoles:()=>({image:'omniroute/image'}),sessionModelPreset:{preset:'image',roles:{image:'omniroute/previous/image'}}};
 const ctx={models:{current:()=>undefined},modelRegistry:{mirrorInputs:()=>({settings})}} as ExtensionContext;
 const tools={getAllTools:()=>[],getActiveTools:()=>['omniroute_image_edit','private-tool']};
 const shared=await runDoctor({...config,baseUrl:`${gateway}/v1`},'matching',async input=>fixture(String(input).slice(gateway.length)),
  true,'matching model',{ctx,tools},'share');
 assert.equal(shared.roles?.preset?.name,'[hidden]');
 assert.partialDeepStrictEqual(shared.roles?.assignments[0],{role:'[hidden]',selectors:[{id:'[hidden]',issues:['not-in-catalog']}],
  presetOverride:'shadowed',presetSelectors:[{id:'previous/[hidden]'}]});
 assert.equal(shared.native?.tools.generate_image.role,'image');
 assert.equal(shared.native?.tools.generate_image.setting,'media.enabled');
 assert.equal(shared.native?.tools.generate_image.tool,'eval');
 assert.equal(shared.native?.tools.generate_image.enabled,undefined);
 assert.deepEqual(shared.native?.agentTools.active,['omniroute_image_edit']);
 assert.match(shared.native?.tools.generate_image.guidance??'',/\[redacted\] in this catalog/);
 assert.doesNotMatch(JSON.stringify(shared),/matching|private-tool|https:\/\/image/);
});

test('doctor share keeps the public /v1 path and words that contain the hostname',async()=>{
 const gateway='https://allow:48291';
 const command=doctorCommand({...readConfig({OMNIROUTE_BASE_URL:`${gateway}/v1`}),codexWebsockets:true},'fixture-key',async input=>{
  const path=String(input).slice(gateway.length);
  return path==='/v1/ws?handshake=1'?Response.json({error:{code:'permission_denied'}},{status:403}):fixture(path);
 });
 const normal:DoctorReport=JSON.parse(await command.run(''));
 assert.ok(normal.checks.find(check=>check.id==='endpoint')?.message.includes(gateway));
 const output=await command.run('share');
 assert.ok(output.startsWith('{'),'doctor share must return a JSON report');
 assert.doesNotMatch(output,/\/\/allow|allow:|48291/);
 const shared:DoctorReport=JSON.parse(output);
 const warning=shared.checks.find(check=>check.id==='codex-ws')!;
 assert.equal(warning.status,'warning');
 assert.match(warning.message,/\/v1\/ws\?handshake=1/);assert.match(warning.message,/HTTP 403.*connection allowlist/);
});

test('doctor offers probe and share, and rejects an unknown subcommand with usage',async()=>{
 const command=doctorCommand(config,'fixture-key',async()=>assert.fail('invalid subcommand must not send a request'));
 assert.equal(await command.run('unknown'),'Usage: /omniroute doctor [probe|share]');
 assert.deepEqual(command.complete?.('doctor ')?.map(item=>item.value),['doctor probe','doctor share']);
});

test('doctor rejects unsafe configured URLs without exposing components or sending requests',async()=>{
 for(const baseUrl of ['https://user:secret@127.0.0.1/v1',origin+'/v1?token=secret',origin+'/v1#secret']){
  let sent=false;const r=await runDoctor({...config,baseUrl},'secret',(async()=>{sent=true;return Response.json({data:[]});}) as typeof fetch);
  assert.equal(r.checks[0].id,'endpoint');assert.equal(r.checks[0].status,'error');assert.equal(sent,false);assert.ok(!JSON.stringify(r).includes('secret'));
 }
});
test('partial health coverage is informational and uses raw catalog IDs independently of filters',async()=>{
 const r=await runDoctor({...config,include:['not-listed']},'secret',(async(url)=>String(url).includes('/health')?Response.json({data:[{id:'a',state:'ok'}]}):Response.json({data:[{id:'a'},{id:'b'},{id:'c'}]})) as typeof fetch);
 assert.deepEqual(r.health,{total:1,states:{ok:1},coverage:{catalog:3,matched:1,unobserved:2,healthOnly:0}});
 assert.equal(r.checks.find(c=>c.id==='health')?.status,'ok');
});
test('disjoint health IDs do not imply catalog observations or unhealthy catalog models',async()=>{
 const r=await runDoctor(config,'secret',(async(url)=>String(url).includes('/health')?Response.json({data:[{id:'A',state:'ok'},{id:'a ',state:'ok'}]}):Response.json({data:[{id:'a'},{id:'b'}]})) as typeof fetch);
 assert.deepEqual(r.health?.coverage,{catalog:2,matched:0,unobserved:2,healthOnly:2});
 assert.equal(r.checks.find(c=>c.id==='health')?.status,'ok');
});
test('coverage counts unique exact IDs while health totals and states retain every observation',async()=>{
 const r=await runDoctor(config,'secret',(async(url)=>String(url).includes('/health')?Response.json({data:[{id:'a',state:'ok'},{id:'a',state:'cooling'},{id:'x',state:'ok'},{id:'x',state:'ok'}]}):Response.json({data:[{id:'a'},{id:'a'},{id:'b'},{id:'b'}]})) as typeof fetch);
 assert.equal(r.modelCount,4);assert.deepEqual(r.health,{total:4,states:{ok:3,cooling:1},coverage:{catalog:2,matched:1,unobserved:1,healthOnly:1}});
 assert.equal(r.checks.find(c=>c.id==='health')?.status,'warning');
});
test('empty health observations warn even when the catalog is empty',async()=>{
 for(const data of [[{id:'a'},{id:'a'},{id:'b'}],[]]){
  const r=await runDoctor(config,'secret',(async(url)=>String(url).includes('/health')?Response.json({data:[]}):Response.json({data})) as typeof fetch);
  const count=data.length?2:0;
  assert.deepEqual(r.health,{total:0,states:{},coverage:{catalog:count,matched:0,unobserved:count,healthOnly:0}});
  assert.equal(r.checks.find(c=>c.id==='health')?.status,'warning');
 }
});
test('selected health uses one GET per exact ID and preserves retry_after in seconds, false, null and zero',async()=>{
 const requests:unknown[]=[];
 for(const [none_honored,none_sample_size] of [[false,3],[null,0],[true,3]] as const){
  const health=await fetchModelHealth(config,'secret','vendor/a',async(url,init)=>{
   requests.push([url,init?.method,new Headers(init?.headers).get('authorization')]);
   return Response.json({object:'list',data:[
    {id:'Vendor/a',state:'ok'},{id:'vendor/a ',state:'ok'},{id:'a',state:'ok'},
    {id:'vendor/a',state:'cooling',retry_after:7,none_honored,none_sample_size,none_window_hours:24,
     observed_at:'2026-12-01T10:00:00.000Z',connectionId:'secret',error:'private detail'},
   ]});
  });
  assert.deepEqual(health,{id:'vendor/a',state:'cooling',retry_after:7,none_honored,none_sample_size,none_window_hours:24,observed_at:'2026-12-01T10:00:00.000Z'});
 }
 assert.deepEqual(requests,Array(3).fill([origin+'/v1/models/health','GET','Bearer secret']));
});
test('selected health omits invalid details and never substitutes a near match or an upstream failure',async()=>{
 const row={id:'a',state:'private detail',retry_after:0,none_honored:'true',none_sample_size:-1,none_window_hours:0,observed_at:'private detail'};
 const r=await fetchModelHealth(config,'secret','a',async()=>Response.json({data:[row]}));
 assert.deepEqual(r,{id:'a',state:'unknown',retry_after:0,none_window_hours:0});
 for(const response of [Response.json({data:[{id:'A',state:'ok'},{id:'a ',state:'ok'}]}),Response.json({data:[{id:'a'}]}),Response.json({}),new Response('secret',{status:403})]){
  assert.equal(await fetchModelHealth(config,'secret','a',async()=>response),undefined);
 }
});
test('self-usage check is informational when absent, warns on missing scope or failure',async()=>{
 for(const [status,expected] of [[404,'unavailable'],[403,'warning'],[500,'warning']] as const){
  const r=await runDoctor(config,'secret',async url=>{
   const path=String(url).slice(origin.length);
   return path===protectedPaths['self-usage']?new Response('never expose',{status}):fixture(path);
  });
  const check=r.checks.find(c=>c.id==='self-usage')!;
  assert.equal(check.status,expected);assert.doesNotMatch(JSON.stringify(r),/never expose/);
  for(const id of ['models','sessions','authentication'])assert.equal(r.checks.find(c=>c.id===id)?.status,'ok',id);
  if(status===404){
   assert.ok(!r.checks.some(c=>c.status==='warning'||c.status==='error'));
   assert.match(check.message,/404/);
   assert.match(check.message,/QUOTA_SELF_PANEL/);
   assert.match(check.message,/range/i);
   assert.match(check.message,/\bsession\b/i);
   assert.match(check.message,/\bproject\b/i);
   assert.match(check.message,/\/me\/sessions|separate|independent|unaffected|still available/i);
   assert.doesNotMatch(check.message,/\/omniroute usage spend is unavailable/i);
  }
 }
 const ok=await runDoctor(config,'secret',async url=>fixture(String(url).slice(origin.length)));
 assert.equal(ok.checks.find(c=>c.id==='self-usage')?.status,'ok');assert.match(ok.checks.find(c=>c.id==='self-usage')!.message,/available/);
});
test('doctor leaves override checks absent when no file is configured',async()=>{
 const r=await runDoctor(config,'secret',(async()=>Response.json({data:[]})) as typeof fetch);
 assert.equal(r.overrides,undefined);assert.ok(!r.checks.some(c=>c.id.startsWith('overrides')));
});
test('doctor validates overrides independently and continues network checks after sanitized failures',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'private-doctor-'));
 try{
  const path=join(dir,'private-overrides.json');
  for(const [contents,expected] of [[undefined,/not found/i],['{"private-model":',/valid JSON/i],['{"private-model":{"private-field":"private-value"}}',/unsupported field or value/i],[' '.repeat(262145),/256 KiB/]] as const){
   if(contents!==undefined)await writeFile(path,contents);
   const urls:string[]=[];
   const r=await runDoctor({...liveConfig,overridesFile:path},'private-key',(async(url)=>{urls.push(String(url));return Response.json({data:[{id:'a',state:'ok'}]});}) as typeof fetch);
   const check=r.checks.find(c=>c.id==='overrides-file')!;
   assert.equal(check.status,'error');assert.match(check.message,/OMNIROUTE_OVERRIDES_FILE/);assert.match(check.message,expected);
   assert.deepEqual(urls,paths.map(path=>origin+path));
   assert.equal(r.checks.find(c=>c.id==='models')?.status,'ok');assert.equal(r.checks.find(c=>c.id==='health')?.status,'ok');assert.equal(r.overrides,undefined);
   for(const privateText of [dir,path,'private-key','private-model','private-field','private-value'])assert.ok(!JSON.stringify(r).includes(privateText));
  }
  const unreadable=await runDoctor({...config,overridesFile:dir},'secret',(async()=>Response.json({data:[]})) as typeof fetch);
  assert.equal(unreadable.checks.find(c=>c.id==='overrides-file')?.status,'error');assert.ok(!JSON.stringify(unreadable).includes(dir));
 }finally{await rm(dir,{recursive:true,force:true});}
});
test('doctor audits exact raw override IDs independently of filters and never rewrites qualified keys',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'omp-doctor-'));
 try{
  const path=join(dir,'overrides.json');
  await writeFile(path,JSON.stringify({'vendor/a':{},'omniroute/vendor/a':{},'omniroute/vendor/b':{},missing:{}}));
  const r=await runDoctor({...config,overridesFile:path,include:['not-listed'],exclude:['*']},'secret',(async()=>Response.json({data:[{id:'vendor/a',state:'ok'},{id:'vendor/b',state:'ok'},{id:'omniroute/vendor/b',state:'ok'}]})) as typeof fetch);
  assert.equal(r.checks.find(c=>c.id==='overrides-file')?.status,'ok');
  assert.deepEqual(r.overrides,{matched:2,unmatched:[{id:'omniroute/vendor/a',suggestedId:'vendor/a'},{id:'missing'}]});
  const check=r.checks.find(c=>c.id==='overrides-match')!;
  assert.equal(check.status,'warning');
  await writeFile(path,JSON.stringify({'vendor/a':{}}));
  const matched=await runDoctor({...config,overridesFile:path},'secret',(async()=>Response.json({data:[{id:'vendor/a',state:'ok'}]})) as typeof fetch);
  assert.deepEqual(matched.overrides,{matched:1,unmatched:[]});assert.equal(matched.checks.find(c=>c.id==='overrides-match')?.status,'ok');
 }finally{await rm(dir,{recursive:true,force:true});}
});
test('doctor suggests only visible Kimi API replacements, never coding or web routes',async t=>{
 const root=await mkdtemp(join(tmpdir(),'omp-kimi-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const file=join(root,'overrides.json');
 await writeFile(file,JSON.stringify({'moonshot/example':{},'moonshot/old':{},'kimi-code/example':{},'kimi-web/example':{}}));
 const result=await runDoctor({...config,overridesFile:file},'fixture-key',async input=>{
  const url=new URL(String(input));
  return url.pathname==='/v1/models'?Response.json({data:[{id:'kimi/example',type:'chat'}]}):new Response(null,{status:403});
 });
 assert.deepEqual(result.overrides?.unmatched,[
  {id:'moonshot/example',suggestedId:'kimi/example'},{id:'moonshot/old'},{id:'kimi-code/example'},{id:'kimi-web/example'},
 ]);
 assert.match(JSON.stringify(doctorView(result,[]).pages.find(page=>page.id==='catalog')),/Suggested Kimi API ID: kimi\/example/);
});

test('doctor reports reviewed selector migrations without exposing or choosing substitute routes',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'omp-migration-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const file=join(dir,'overrides.json');
  const cc={id:'cc/claude-opus-4-8',owned_by:'claude',root:'claude-opus-4-8',parent:null,custom:true};
  const trk={id:'trk/deepseek/flash',owned_by:'tokenrouter',root:'deepseek/flash',parent:null,custom:true};
  const mai={id:'gh/mai-code-2-flash',owned_by:'github',root:'mai-code-2-flash',parent:null};
  const ids=['omniroute/cc/cc/claude-opus-4-8','tokenrouter/trk/deepseek/flash','github/mai-code-1.1-flash',
   'gh/mai-code-1.1-flash','tasw/hunyuan','tencent-aistudio-web/hunyuan','vendor/tasw/hunyuan','tesla/hunyuan',
   'nvidia/nvidia/nemotron','fta/fta/zai/glm','cc/cc/claude/model','cc/cc/secret','gh/mai-code-1-flash'];
  await writeFile(file,JSON.stringify(Object.fromEntries(ids.map(id=>[id,{}]))));
  const check=(rows:unknown[],headers?:HeadersInit)=>runDoctor({...config,overridesFile:file},'secret',async input=>
   new URL(String(input)).pathname==='/v1/models'?Response.json({data:rows},{headers}):new Response(null,{status:403}));
  const report=await check([cc,trk,mai,{id:'nvidia/nemotron',owned_by:'nvidia',root:'nemotron'},
   {id:'fta/zai/glm',owned_by:'freetheai',root:'zai/glm'},
   {id:'cc/claude/model',owned_by:'claude',root:'claude/model',custom:true}]);
  assert.deepEqual(report.overrides?.unmatched,[
   {id:ids[0],reason:'legacy-stacked-alias',suggestedId:cc.id},
   {id:ids[1],reason:'legacy-stacked-alias',suggestedId:trk.id},
   {id:ids[2],reason:'retired-copilot-mai-code-1.1-flash',suggestedId:mai.id},
   {id:ids[3],reason:'retired-copilot-mai-code-1.1-flash',suggestedId:mai.id},
   {id:ids[4],reason:'retired-tencent-aistudio-web'},{id:ids[5],reason:'retired-tencent-aistudio-web'},
   ...ids.slice(6).filter(id=>!id.includes('secret')).map(id=>({id})),
  ]);
  assert.doesNotMatch(JSON.stringify(report),/secret/);
  const view=JSON.stringify(doctorView(report,['secret']).pages.find(page=>page.id==='catalog'));
  assert.match(view,/Legacy stacked alias.*cc\/claude-opus-4-8/);
  assert.match(view,/Copilot MAI Code 1\.1 Flash retired.*gh\/mai-code-2-flash/);
  assert.match(view,/Tencent AI Studio Web retired/);
  const inconclusive=await check([cc,trk,mai],{'X-OmniRoute-Catalog':'last-good'});
  assert.ok(inconclusive.overrides?.unmatched.every(row=>!row.reason && !row.suggestedId));
  const partial=await check([cc,trk,mai],{'X-OmniRoute-Catalog-Status':'partial'});
  assert.ok(partial.overrides?.unmatched.every(row=>!row.reason && !row.suggestedId));
  const conflicting=await check([cc,{...cc,owned_by:'unknown'},trk,
   {id:'tokenrouter/deepseek/flash',owned_by:'unknown',root:trk.root,parent:trk.id},
   {...mai,custom:true},{id:'gh/mai-code-1.1-flash',custom:true},{id:'tasw/hunyuan',custom:true}]);
  assert.equal(conflicting.overrides?.matched,2);
  assert.ok(conflicting.overrides?.unmatched.every(row=>!row.suggestedId));
  assert.equal(conflicting.overrides?.unmatched.some(row=>row.id===ids[3] || row.id===ids[4]),false);
  assert.deepEqual((await check([cc,trk,mai,{id:'gh/mai-code-1.1-flash',custom:true}])).overrides?.unmatched.find(row=>row.id===ids[2]),{id:ids[2]});
  const dual=await check([cc,{...cc,id:'claude/claude-opus-4-8',parent:cc.id},trk,
   {...trk,id:'tokenrouter/deepseek/flash',parent:trk.id,custom:false},mai]);
  assert.equal(dual.overrides?.unmatched.find(row=>row.id===ids[0])?.suggestedId,cc.id);
  assert.equal(dual.overrides?.unmatched.find(row=>row.id===ids[1])?.suggestedId,undefined);
  const absent=await check([{...cc,supported_in_api:false},{...trk,visibility:'hidden'},
   {id:'ghe-copilot/mai-code-2-flash',owned_by:'ghe-copilot',root:mai.root}]);
  assert.ok(absent.overrides?.unmatched.every(row=>!row.suggestedId));
  const canonical=await check([{...cc,id:`claude/${cc.root}`},{...mai,id:`github/${mai.root}`}]);
  assert.equal(canonical.overrides?.unmatched.find(row=>row.id===ids[0])?.suggestedId,`claude/${cc.root}`);
  assert.equal(canonical.overrides?.unmatched.find(row=>row.id===ids[3])?.suggestedId,`github/${mai.root}`);
  const orphan=await check([{...mai,id:`github/${mai.root}`,parent:mai.id}]);
  assert.equal(orphan.overrides?.unmatched.find(row=>row.id===ids[3])?.suggestedId,undefined);
});

test('catalog outage or missing credentials retain file validation without claiming override matches',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'omp-doctor-'));
 try{
  const path=join(dir,'overrides.json');
  for(const valid of [true,false]){
   await writeFile(path,valid?'{"vendor/a":{}}':'{broken');
   for(const key of ['secret',undefined]){
    const r=await runDoctor({...config,overridesFile:path},key,(async()=>new Response('private-body',{status:503})) as typeof fetch);
    assert.equal(r.checks.find(c=>c.id==='overrides-file')?.status,valid?'ok':'error');
    assert.equal(r.checks.find(c=>c.id==='models')?.status,'error');
    assert.equal(r.overrides,undefined);assert.ok(!r.checks.some(c=>c.id==='overrides-match'));assert.ok(!JSON.stringify(r).includes('private-body'));
   }
  }
 }finally{await rm(dir,{recursive:true,force:true});}
});

test('canonical OMNIROUTE_TOOL_NAMES includes omniroute_segment and all 20 registered tools',()=>{
 assert.equal(OMNIROUTE_TOOL_NAMES.length,20);
 assert.ok(OMNIROUTE_TOOL_NAMES.includes('omniroute_segment'));
 assert.equal(new Set(OMNIROUTE_TOOL_NAMES).size,20);
});

test('runLivenessProbe uses HEAD /v1/models and surfaces 403 permission_denied connection-allowlist guidance',async()=>{
 const methods:string[]=[];
 const ok=await runLivenessProbe(config,'fixture-key',async(url,init)=>{
  methods.push(`${init?.method} ${String(url).slice(origin.length)}`);
  return new Response(null,{status:200,headers:{'x-omniroute-version':'3.8.56'}});
 });
 assert.equal(ok.ok,true);
 assert.equal(ok.version,'3.8.56');
 assert.deepEqual(methods,['HEAD /v1/models']);

 const denied=await runLivenessProbe(config,'fixture-key',async()=>Response.json(
  {error:{code:'permission_denied',message:'private-key-detail'}},{status:403}));
 assert.equal(denied.ok,false);
 assert.equal(denied.status,403);
 assert.match(denied.check.message,/connection allowlist/i);
 assert.doesNotMatch(denied.check.message,/private-key-detail/);
});

test('doctor probes /v1/ws?handshake=1 when codexWebsockets is enabled and surfaces 403 allowlist guidance',async()=>{
 const wsConfig={...config,codexWebsockets:true};
 const seen:string[]=[];
 const report=await runDoctor(wsConfig,'fixture-key',async url=>{
  const path=String(url).slice(origin.length);
  seen.push(path);
  if(path==='/v1/ws?handshake=1')return Response.json({ok:true,websocket:true});
  return fixture(path);
 });
 assert.ok(seen.includes('/v1/ws?handshake=1'));
 const wsCheck=report.checks.find(c=>c.id==='codex-ws');
 assert.equal(wsCheck?.status,'ok');

 const denied=await runDoctor(config,'fixture-key',async()=>Response.json(
  {error:{code:'permission_denied',message:'private-allowlist'}},{status:403}));
 assert.match(denied.checks.find(c=>c.id==='authentication')!.message,/connection allowlist/i);
 assert.doesNotMatch(JSON.stringify(denied),/private-allowlist/);

 const blockedByPolicy=await runLivenessProbe(config,'fixture-key',async()=>Response.json(
  {error:{code:'blocked_by_key_policy',message:'private-policy'}},{status:403}));
 assert.equal(blockedByPolicy.ok,false);
 assert.equal(blockedByPolicy.status,403);
 assert.match(blockedByPolicy.check.message,/blocked_by_key_policy/i);
 assert.doesNotMatch(blockedByPolicy.check.message,/private-policy/);

 const doctorBlocked=await runDoctor(config,'fixture-key',async()=>Response.json(
  {error:{code:'blocked_by_key_policy',message:'private-policy'}},{status:403}));
 assert.match(doctorBlocked.checks.find(c=>c.id==='authentication')!.message,/blocked_by_key_policy/i);
 assert.doesNotMatch(JSON.stringify(doctorBlocked),/private-policy/);
});
