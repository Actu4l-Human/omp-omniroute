import {test} from 'node:test';import assert from 'node:assert/strict';
import {setImmediate} from 'node:timers/promises';
import {readConfig} from '../src/catalog.ts';import {fetchModelHealth,runDoctor} from '../src/doctor.ts';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';import {tmpdir} from 'node:os';import {join} from 'node:path';
const origin='https://127.0.0.1:20128';
const config=readConfig({OMNIROUTE_BASE_URL:origin+'/v1'});
const paths=['/v1/models?limit=500','/v1/models/health','/v1/me/sessions','/v1/me/usage?range=1d','/api/usage/om-usage?format=json','/v1/me/status'];
function fixture(path:string):Response {
 switch(path){
  case '/v1/models?limit=500':return Response.json({data:[{id:'a'}]});
  case '/v1/models/health':return Response.json({data:[{id:'a',state:'ok'}]});
  case '/v1/me/sessions':return Response.json({sessions:[],total:0,limit:20,offset:0});
  case '/v1/me/usage?range=1d':return Response.json({summary:{requests:0},byProvider:[],byModel:[]});
  case '/api/usage/om-usage?format=json':return Response.json({allowed:true,personal:{},providers:[]});
  case '/v1/me/status':return Response.json({usage:{tokens:{inputTokens:0}},limits:[]});
  default:return new Response(null,{status:404});
 }
}
test('doctor completes the paged catalog before starting five independent parallel read-only probes',async()=>{
 const requests:unknown[]=[];
 let concurrent=0;
 const r=await runDoctor(config,'secret',async(url,init)=>{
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
test('catalog schema identity is not a deployment version or an unhealthy gateway',async()=>{
 const r=await runDoctor(config,'secret',async url=>String(url).endsWith('?limit=500')?Response.json({data:[{id:'a'}]},{headers:{'X-Model-Catalog-Version':'model-metadata-v1:static'}}):fixture(String(url).slice(origin.length)));
 assert.ok(r.checks.every(c=>c.status==='ok'));assert.equal(r.version,undefined);assert.equal(r.modelCount,1);assert.deepEqual(r.health,{total:1,states:{ok:1},coverage:{catalog:1,matched:1,unobserved:0,healthOnly:0}});
 assert.match(r.checks.find(c=>c.id==='version')!.message,/inference was not tested/i);
});
test('present malformed and empty deployment versions warn without leaking the value',async()=>{
 for(const version of ['private-invalid-version','']){
  const r=await runDoctor(config,'secret',(async(url)=>String(url).includes('/health')?Response.json({data:[{id:'a',state:'ok'}]}):Response.json({data:[{id:'a'}]},{headers:{'x-omniroute-version':version}})) as typeof fetch);
  assert.equal(r.version,undefined);assert.equal(r.checks.find(c=>c.id==='version')?.status,'warning');
  if(version)assert.ok(!JSON.stringify(r).includes(version));
 }
});
test('a public catalog and health cannot validate a bearer rejected by protected routes',async()=>{
 const report=await runDoctor(config,'secret',async url=>{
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
  const r=await runDoctor(config,'secret',async url=>{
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
test('mixed protected responses distinguish scope, invalid bearer, and access to a valid endpoint',async()=>{
 const r=await runDoctor(config,'secret',async url=>{
  const path=String(url).slice(origin.length);
  if(path==='/v1/me/sessions')return new Response('private detail',{status:403});
  if(path==='/v1/me/usage?range=1d')return new Response('private detail',{status:401});
  if(path==='/api/usage/om-usage?format=json')return Response.json({allowed:false,error:{message:'private detail'}});
  if(path==='/v1/me/status')return Response.json({limits:[]});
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
 const r=await runDoctor(config,'secret',async url=>{
  const path=String(url).slice(origin.length);
  if(path==='/v1/me/status')return Response.json({usage:{cost:{usedUsd:0}}});
  if(path.startsWith('/v1/models'))return fixture(path);
  return new Response('private detail',{status:403});
 });
 for(const id of ['self-status','authentication'])assert.equal(r.checks.find(c=>c.id===id)?.status,'ok',id);
 for(const id of ['sessions','self-usage','usage'])assert.equal(r.checks.find(c=>c.id===id)?.status,'warning',id);
 assert.match(r.checks.find(c=>c.id==='usage')!.message,/allowUsageCommand/);
});
test('a refusal or error envelope is not a successful self-status even with plausible data',async()=>{
 for(const denial of [{allowed:false},{error:'private detail'}]){
  const r=await runDoctor(config,'secret',async url=>String(url).endsWith('/me/status')
   ?Response.json({...denial,usage:{tokens:{inputTokens:0}},limits:[]}):fixture(String(url).slice(origin.length)));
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
 for(const [status,expected] of [[404,'ok'],[403,'warning'],[500,'warning']] as const){
  const r=await runDoctor(config,'secret',(async(url)=>String(url).includes('/me/usage')?new Response('never expose',{status}):Response.json({data:[{id:'a'}]})) as typeof fetch);
  const check=r.checks.find(c=>c.id==='self-usage')!;
  assert.equal(check.status,expected);assert.ok(!check.message.includes('never expose'));
  assert.equal(r.checks.find(c=>c.id==='models')?.status,'ok');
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
   const r=await runDoctor({...config,overridesFile:path},'private-key',(async(url)=>{urls.push(String(url));return Response.json({data:[{id:'a',state:'ok'}]});}) as typeof fetch);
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
