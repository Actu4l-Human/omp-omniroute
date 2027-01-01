import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { fetchCatalog, mapCatalog, readConfig } from '../src/catalog.ts';
import { getCatalogPages } from '../src/catalog-pages.ts';
import { getGatewayJson, gatewayUrl, classifyGatewayError, GatewayError, SpecialtyPermissionError, readChatModelRejection, requestGateway, requestOperation,
  MODEL_UNAVAILABLE_MESSAGE, MODEL_SHUTDOWN_MESSAGE, MODEL_NOT_FOUND_MESSAGE, chatModelRejectionMessage, chatModelRejectionStatus,
  MAX_MEDIA_BYTES, probeModels, probeCodexWebsocket } from '../src/gateway.ts';
import { DRILLDOWN_HANDLE_PATTERN } from '../src/telemetry.ts';
const config=readConfig({OMNIROUTE_BASE_URL:'https://example.test/prefix/v1'});
test('derived endpoints preserve proxy prefix and refuse arbitrary destinations',()=>{
 assert.equal(gatewayUrl(config,'usage'),'https://example.test/prefix/api/usage/om-usage?format=json');
 assert.equal(gatewayUrl(config,'meStatus'),'https://example.test/prefix/v1/me/status');
 assert.equal(gatewayUrl(config,'sessions'),'https://example.test/prefix/v1/me/sessions');
 assert.throws(()=>gatewayUrl(config,'sessions','/../../admin'),/Invalid OmniRoute session id/);
 for(const suffix of ['/..','/.','/%2e%2e'])assert.throws(()=>gatewayUrl(config,'sessions',suffix),/Invalid OmniRoute session id/);
 assert.equal(gatewayUrl(config,'sessions','/key%3Aabc'),'https://example.test/prefix/v1/me/sessions/key%3Aabc');
 assert.equal(gatewayUrl(config,'sessions','/as_abc'),'https://example.test/prefix/v1/me/sessions/as_abc');
 assert.equal(gatewayUrl(config,'sessionMessages','/as_abc','limit=2&order=desc'),
   'https://example.test/prefix/v1/me/sessions/as_abc/messages?limit=2&order=desc');
 assert.equal(gatewayUrl(config,'sessionMessages','/key%3Aabc'),'https://example.test/prefix/v1/me/sessions/key%3Aabc/messages');
 for(const suffix of ['','/','/..','/.','/%2e%2e','/a/b','a','/a?x','/a#x']){
  assert.throws(()=>gatewayUrl(config,'sessionMessages',suffix),/Invalid OmniRoute session id/,JSON.stringify(suffix));
 }
 assert.throws(()=>gatewayUrl(config,'https://evil.test' as any));
});
test('GET uses bearer, no redirects, bounds and sanitizes failures',async()=>{
 const r=await getGatewayJson(config,'models','secret',(async(url,init)=>{
 assert.equal(url,'https://example.test/prefix/v1/models'); assert.equal(init?.method,'GET'); assert.equal(init?.redirect,'error'); assert.equal(new Headers(init?.headers).get('authorization'),'Bearer secret');return Response.json({data:[]});}) as typeof fetch);
 assert.deepEqual(r.payload,{data:[]});
 await assert.rejects(getGatewayJson(config,'usage','secret',(async()=>new Response('secret',{status:403})) as typeof fetch),/HTTP 403/);
 await assert.rejects(getGatewayJson(config,'models','secret',(async()=>new Response('x',{headers:{'content-length':String(6*1024*1024)}})) as typeof fetch),/too large/);
 await assert.rejects(getGatewayJson(config,'models','secret',(async()=>{throw new Error('secret');}) as typeof fetch),e=>!String(e).includes('secret'));
});
test('deadline covers a stalled body even when mock fetch ignores signal',async()=>{
 await assert.rejects(getGatewayJson({...config,timeoutMs:20},'models','secret',(async()=>new Response(new ReadableStream({start(){}}))) as typeof fetch),/timeout/);
});
const local=readConfig({OMNIROUTE_BASE_URL:'http://127.0.0.1:8888/prefix/v1'});
test('decision catalogs retain the prefix, encoded cursor and degraded markers from later pages',async()=>{
 const urls:unknown[]=[];
 const result=await getCatalogPages(local,'fixture-key',async url=>{
  urls.push(url);
  if(urls.length===1)return Response.json({data:[{id:'judge/a+b'}],has_more:true,last_id:'judge/a+b'},{headers:{'X-OmniRoute-Catalog-Status':'complete'}});
  if(urls.length===2)return Response.json({data:[{id:'b'}],has_more:true,last_id:'b'},{headers:{'X-OmniRoute-Catalog-Status':'partial','X-OmniRoute-Catalog':'stale'}});
  return Response.json({data:[{id:'c'}],has_more:false},{headers:{'X-OmniRoute-Catalog-Status':'complete'}});
 },'judges');
 assert.deepEqual(urls,[
  'http://127.0.0.1:8888/prefix/v1/systemone/models?limit=500',
  'http://127.0.0.1:8888/prefix/v1/systemone/models?limit=500&after=judge%2Fa%2Bb',
  'http://127.0.0.1:8888/prefix/v1/systemone/models?limit=500&after=b',
 ]);
 assert.deepEqual(result.payload.data,[{id:'judge/a+b'},{id:'b'},{id:'c'}]);
 assert.equal(result.headers.get('x-omniroute-catalog-status'),'partial');
 assert.equal(result.headers.get('x-omniroute-catalog'),'stale');
});
test('an unavailable catalog page is not masked by a less severe warning',async()=>{
 let page=0;
 const result=await getCatalogPages(local,'fixture-key',async()=>{
  page++;
  return Response.json({data:[{id:String(page)}],has_more:page<3,last_id:String(page)},{
   headers:{'x-omniroute-catalog-status':page===2?'unavailable':'partial'},
  });
 },'judges');
 assert.equal(result.headers.get('x-omniroute-catalog-status'),'unavailable');
});
test('paid requests send JSON once to the configured gateway; fal polling only requests the result',async()=>{
 const requests:Request[]=[];
 const send:typeof fetch=async(url,init)=>{
  requests.push(new Request(url,init));
  return Response.json({id:'job-42'},{headers:{'X-Request-ID':'request-42'}});
 };
 for(const [endpoint,path,body] of [
  ['search','search',{query:'test'}],
  ['video','videos/generations',{model:'video/test',prompt:'fixture'}],
  ['imageEdit','images/edits',{model:'image/test',prompt:'fixture',image:'data:image/png;base64,AAAA'}],
  ['falSubmit','fal/run',{endpoint_id:'fal/test',input:{prompt:'fixture'},transport:'queue'}],
 ] as const){
  const result=await requestGateway(local,endpoint,'fixture-key',send,{body});
  const request=requests.at(-1)!;
  assert.equal(request.url,`http://127.0.0.1:8888/prefix/v1/${path}`);
  assert.equal(request.method,'POST');
  assert.equal(request.headers.get('content-type'),'application/json');
  assert.deepEqual(await request.json(),body);
  assert.deepEqual(result.payload,{id:'job-42'});
  assert.equal(result.headers.get('x-request-id'),'request-42');
 }
 await requestGateway(local,'falStatus','fixture-key',send,{jobId:'job-42'});
 assert.equal(requests.length,5);
 assert.equal(requests[4].url,'http://127.0.0.1:8888/prefix/v1/fal/jobs/job-42?result=true');
 assert.equal(requests[4].method,'GET');
 assert.equal(requests[4].body,null);
 for(const request of requests){
  assert.equal(request.redirect,'error');
  assert.equal(request.headers.get('authorization'),'Bearer fixture-key');
 }
});
test('idempotency is restricted to explicit Fal queue requests and never sent to other routes',async()=>{
 const body={endpoint_id:'fixture/video',transport:'queue',connection_id:'fixture',input:{prompt:'sample'}};
 const idempotencyKey='omp-5da65bda-d5a8-434a-a941-772c852c341d';
 const sent:Request[]=[];
 const send:typeof fetch=async(url,init)=>{sent.push(new Request(url,init));return Response.json({});};
 await requestGateway(local,'falSubmit','fixture-key',send,{body,idempotencyKey});
 for(const endpoint of ['search','video','falStatus'] as const){
  await assert.rejects(requestGateway(local,endpoint,'fixture-key',send,{body,idempotencyKey,jobId:'job'}),{code:'config'});
 }
 await assert.rejects(requestGateway(local,'falSubmit','fixture-key',send,{body:{...body,transport:'direct'},idempotencyKey}),{code:'config'});
 await assert.rejects(requestGateway(local,'falSubmit','fixture-key',send,{body,idempotencyKey:'bad\nvalue'}),{code:'config'});
 assert.equal(sent.length,1);
 assert.equal(sent[0].headers.get('Idempotency-Key'),idempotencyKey);
 assert.equal(sent[0].redirect,'error');
 assert.deepEqual(await sent[0].json(),body);
});
test('usage rejects ASCII controls, invisible formatting and malformed Unicode in bearer credentials before dispatch',async()=>{
 let sent=false;
 const send:typeof fetch=async()=>{sent=true;return Response.json({});};
 for(const key of ['\x00key','\tkey','bad\nkey','key\r','bad\x1bkey','\x1fkey','\x7fkey','k\u202Eey','key\u2028','k\ud800ey']){
  await assert.rejects(getGatewayJson(local,'usage',key,send),{code:'config'});
 }
 assert.equal(sent,false);
});
test('invalid job IDs, credentials, cancellation and unserializable bodies never dispatch a request',async()=>{
 let sent=false;
 const send:typeof fetch=async()=>{sent=true;return Response.json({});};
 for(const jobId of [undefined,'','..','../../admin','%2e%2e','x/y','x\\y','x?artifact=other','x#private','x\n','x'.repeat(1024)]){
  await assert.rejects(requestGateway(local,'falStatus','fixture-key',send,{jobId}),{code:'config'});
 }
 await assert.rejects(requestGateway(local,'video','bad\nkey',send,{body:{}}),{code:'config'});
 await assert.rejects(requestGateway(local,'search','fixture-key',send,{body:{},signal:AbortSignal.abort()}),{code:'cancelled'});
 await assert.rejects(requestGateway(local,'search','fixture-key',send,{body:{query:'x'.repeat(5*1024*1024)}}),{code:'too-large'});
 await assert.rejects(requestGateway(local,'video','fixture-key',send,{body:{},timeoutMs:NaN}),{code:'config'});
 const nested=JSON.parse('['.repeat(65)+']'.repeat(65));
 await assert.rejects(requestGateway(local,'falSubmit','fixture-key',send,{body:{input:nested}}),{code:'too-deep'});
 const controller=new AbortController();
 const cancelling={toJSON(){controller.abort();return {prompt:'private'};}};
 await assert.rejects(requestGateway(local,'video','fixture-key',send,{body:cancelling,signal:controller.signal}),{code:'cancelled'});
 const body={toJSON(){throw new Error('private request');}};
 await assert.rejects(requestGateway(local,'falSubmit','fixture-key',send,{body}),e=>e instanceof GatewayError && !e.message.includes('private'));
 assert.equal(sent,false);
});
test('paid video and image edit failures never retry, reflect private data or follow redirects',async()=>{
 for(const endpoint of ['video','imageEdit'] as const)for(const [reply,code,status] of [
  [()=>new Response('private',{status:401}),'http',401],
  [()=>Response.redirect('http://127.0.0.1:8889/private',307),'http',307],
  [()=>new Response('private',{status:503}),'http',503],
  [()=>new Response('private'),'invalid-json',undefined],
  [()=>new Response('['.repeat(65)+']'.repeat(65)),'too-deep',undefined],
  [()=>{throw new Error('private');},'network',undefined],
 ] as const){
  let calls=0;
  await assert.rejects(requestGateway(local,endpoint,'private-key',async()=>{
   calls++;
   return reply();
  },{body:{prompt:'private'}}),e=>e instanceof GatewayError && e.code===code && e.status===status && !e.message.includes('private'));
  assert.equal(calls,1);
 }
});
test('structured budget denials surface only fixed diagnostics at their documented HTTP statuses',async()=>{
 for(const [status,policyCode,hint] of [
  [400,'budget_allowance_exceeded',/allowance/i],
  [400,'budget_pool_exceeded',/pool/i],
  [400,'budget_unpriced_usage',/pricing/i],
  [429,'budget_exceeded',/budget/i],
 ] as const){
  await assert.rejects(requestGateway(local,'search','fixture-key',async()=>Response.json({
   error:{code:policyCode,message:'private-error',reset_at:'private-reset',upstream_details:{secret:'fixture-key'}},
  },{status}),{body:{query:'fixture'}}),e=>{
   assert.ok(e instanceof GatewayError);
   assert.equal(e.status,status);
   assert.equal(e.policyCode,policyCode);
   assert.match(e.message,hint);
   assert.doesNotMatch(JSON.stringify(e)+String(e),/private-|fixture-key/);
   return true;
  });
 }
});
test('lookalike or oversized policy bodies preserve the generic HTTP diagnostic',async()=>{
 const denied={error:{code:'budget_allowance_exceeded',message:'private-error'}};
 let cancelled=false;
 const input=new TextEncoder().encode(JSON.stringify(denied)+' '.repeat(64*1024));
 for(const response of [
  Response.json({code:'budget_allowance_exceeded',error:{message:'private-error'}},{status:400}),
  Response.json({error:{code:'private-code',message:'budget_allowance_exceeded'}},{status:400}),
  Response.json({error:{code:'budget_exceeded'}},{status:400}),
  Response.json({error:{code:'__proto__'}},{status:400}),
  Response.json(denied,{status:429}),
  new Response(JSON.stringify(denied),{status:400}),
  new Response(JSON.stringify(denied).slice(0,-1),{status:400,headers:{'content-type':'application/json'}}),
  new Response(new ReadableStream({start(stream){stream.enqueue(input);},cancel(){cancelled=true;}}),
   {status:400,headers:{'content-type':'application/json'}}),
 ]){
  await assert.rejects(requestGateway(local,'search','fixture-key',async()=>response,{body:{query:'fixture'}}),e=>{
   assert.ok(e instanceof GatewayError);
   assert.equal(e.message,`OmniRoute request failed (HTTP ${response.status})`);
   assert.equal(e.policyCode,undefined);
   return true;
  });
 }
 assert.equal(cancelled,true);
});
test('reading a stalled gateway error cannot escape request cancellation or the deadline',{timeout:1000},async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 for(const code of ['cancelled','timeout']){
  let cancelled=false;
  const abort=new AbortController();
  const pending=requestGateway(local,'search','fixture-key',async()=>new Response(new ReadableStream({
   cancel(){cancelled=true;},
  }),{status:400,headers:{'content-type':'application/json'}}),{body:{query:'fixture'},signal:abort.signal,timeoutMs:150});
  const rejected=assert.rejects(pending,{code});
  await nextTurn();
  if(code==='cancelled')abort.abort('private-abort-reason');
  else t.mock.timers.tick(150);
  await rejected;
  assert.equal(cancelled,true);
 }
});
test('streamed search results preserve split UTF-8 text and hide reader failures',async()=>{
 const input=new TextEncoder().encode('{"answer":"café"}');
 const result=await requestGateway(local,'search','fixture-key',async()=>new Response(new ReadableStream({
  start(stream){
   stream.enqueue(input.subarray(0,input.length-3));
   stream.enqueue(input.subarray(input.length-3));
   stream.close();
  },
 })),{body:{query:'fixture'}});
 assert.deepEqual(result.payload,{answer:'café'});
 await assert.rejects(requestGateway(local,'search','fixture-key',async()=>new Response(new ReadableStream({
  start(stream){stream.error(new Error('private'));},
 })),{body:{query:'fixture'}}),e=>e instanceof GatewayError && e.code==='network' && !e.message.includes('private'));
});
test('search keeps the small response limit while media results remain bounded',async()=>{
 const body={prompt:'fixture'};
 const send:typeof fetch=async()=>new Response(' '.repeat(5*1024*1024)+'{}');
 await assert.rejects(requestGateway(local,'search','fixture-key',send,{body}),{code:'too-large'});
 for(const endpoint of ['video','imageEdit','falSubmit','falStatus'] as const){
  const options=endpoint==='falStatus'?{jobId:'job-42'}:{body};
  const result=await requestGateway(local,endpoint,'fixture-key',send,options);
  assert.deepEqual(result.payload,{});
  await assert.rejects(requestGateway(local,endpoint,'fixture-key',async()=>new Response('{}',{
   headers:{'content-length':String(64*1024*1024+1)},
  }),options),{code:'too-large'});
 }
});
test('a per-request deadline interrupts a stalled media stream and cancels the reader',{timeout:1000},async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 let cancelled=false;
 const pending=requestGateway(local,'video','fixture-key',async()=>new Response(new ReadableStream({
  cancel(){cancelled=true;},
 })),{body:{prompt:'fixture'},timeoutMs:150});
 const rejected=assert.rejects(pending,{code:'timeout'});
 await nextTurn();
 t.mock.timers.tick(150);
 await rejected;
 assert.equal(cancelled,true);
});
test('catalog follows encoded model IDs without losing the proxy path, credentials or first-page headers',async()=>{
 const id='provider/name +?#&after=other';
 const calls:unknown[]=[];
 const result=await getCatalogPages(local,'fixture-key',async(url,init)=>{
  calls.push([url,init?.method,init?.redirect,new Headers(init?.headers).get('authorization')]);
  if(calls.length===1)return Response.json({data:[{id}],has_more:true,last_id:id},{headers:{'X-OmniRoute-Version':'3.8.56'}});
  if(calls.length===2)return Response.json({data:[{id:'b'}],has_more:true,last_id:'b'},{headers:{'X-OmniRoute-Catalog':'last-good'}});
  return Response.json({data:[{id:'c'}],has_more:false,last_id:'c'},{headers:{'X-OmniRoute-Version':'9.9.9','X-OmniRoute-Catalog':'fresh'}});
 });
 assert.deepEqual(calls,[
  ['http://127.0.0.1:8888/prefix/v1/models?limit=500','GET','error','Bearer fixture-key'],
  ['http://127.0.0.1:8888/prefix/v1/models?limit=500&after=provider%2Fname+%2B%3F%23%26after%3Dother','GET','error','Bearer fixture-key'],
  ['http://127.0.0.1:8888/prefix/v1/models?limit=500&after=b','GET','error','Bearer fixture-key'],
 ]);
 assert.deepEqual(result.payload,{data:[{id},{id:'b'},{id:'c'}]});
 assert.equal(result.headers.get('x-omniroute-version'),'3.8.56');
 assert.equal(result.headers.get('x-omniroute-catalog'),'last-good');
});
test('legacy catalogs and their stale warning do not require a cursor',async()=>{
 const result=await getCatalogPages(local,'fixture-key',async()=>Response.json({data:[{id:'old'}]},{headers:{'X-OmniRoute-Catalog':'stale'}}));
 assert.deepEqual(result.payload,{data:[{id:'old'}]});
 assert.equal(result.headers.get('x-omniroute-catalog'),'stale');
});
test('malformed continuation metadata cannot silently truncate a catalog or leak a cursor',async()=>{
 for(const page of [
  {data:{},has_more:false},{data:[],has_more:true,last_id:'x'},{data:[{id:'x'}],has_more:'true'},
  {data:[{id:'x'}],has_more:true},{data:[{id:'x'}],has_more:true,last_id:42},
  {data:[{id:' '}],has_more:true,last_id:' '},{data:[{id:'x'}],has_more:true,last_id:'private-cursor'},
 ]){
  let requests=0;
  await assert.rejects(getCatalogPages(local,'fixture-key',async()=>{
   requests++;return Response.json(page);
  }),e=>e instanceof GatewayError && e.code==='invalid-shape' && !e.message.includes('private-cursor'));
  assert.equal(requests,1);
 }
});
test('a matching last_id cannot put an echoed bearer in a second catalog GET',async()=>{
 const key='fixture+private-key';
 for(const endpoint of ['models','judges'] as const){
  for(const id of [key,`vendor/${key}-model`]){
   const requests:unknown[]=[];
   await assert.rejects(getCatalogPages(local,key,async(url,init)=>{
    requests.push([init?.method,url]);
    return Response.json(requests.length===1?{data:[{id}],has_more:true,last_id:id}:{data:[{id:'b'}]});
   },endpoint),e=>e instanceof GatewayError && e.code==='invalid-shape' && !e.message.includes(key));
   const path=endpoint==='models'?'models':'systemone/models';
   assert.deepEqual(requests,[['GET',`http://127.0.0.1:8888/prefix/v1/${path}?limit=500`]]);
  }
 }
});
test('trimmed echoes of either padded credential cannot become catalog continuation URLs',async()=>{
 const effective='fixture+effective',environment='fixture+environment';
 for(const endpoint of ['models','judges'] as const){
  for(const secret of [effective,environment]){
   const id=`vendor/${secret}-chat`;
   const urls:string[]=[];
   await assert.rejects(getCatalogPages(local,`  ${effective}  `,async url=>{
    urls.push(String(url));
    return Response.json(urls.length===1?{data:[{id}],has_more:true,last_id:id}:{data:[{id:'next'}]});
   },endpoint,`  ${environment}  `),e=>e instanceof GatewayError && e.code==='invalid-shape' && !e.message.includes(secret));
   const path=endpoint==='models'?'models':'systemone/models';
   assert.deepEqual(urls,[`http://127.0.0.1:8888/prefix/v1/${path}?limit=500`]);
  }
 }
});
test('explicitly incomplete 200 model pages cannot publish a roster or be masked by a cached page',async()=>{
 for(const warning of [
  {'X-OmniRoute-Catalog-Status':'PaRtIaL'},
  {'X-OmniRoute-Catalog-Status':'complete, unavailable'},
  {'X-OmniRoute-Catalog':'build-timeout'},
 ] as Record<string,string>[]){
  for(const page of [1,2]){
   let requests=0;
   await assert.rejects(fetchCatalog(local,'fixture-key',async()=>{
    if(++requests<page)return Response.json({data:[{id:'a'}],has_more:true,last_id:'a'},{headers:{'X-OmniRoute-Catalog':'last-good'}});
    return Response.json({data:page===1?[]:[{id:'b'}]},{headers:warning});
   }),e=>e instanceof GatewayError && e.code==='invalid-shape' && /incomplete/.test(e.message));
   assert.equal(requests,page);
  }
 }
});
test('endpoint-only audio twins survive pagination without replaying a different audio direction',async()=>{
 const id='audio/two',listen={id,supported_endpoints:['audio-transcriptions']},speak={id,supported_endpoints:['audio-speech']};
 const next={id:'next'};
 const pages=async(second:typeof speak)=>{
  let calls=0;
  return fetchCatalog(local,'fixture-key',async()=>Response.json(++calls===1?
   {data:[listen,speak],has_more:true,last_id:id}:{data:[second,next],has_more:false}));
 };
 const result=mapCatalog(await pages(speak),local);
 assert.deepEqual(result.models.map(m=>[m.id,m.kind]),[[id,'stt'],[id,'tts'],['next','chat']]);
 assert.equal(result.speechTwins?.get(id)?.kind,'tts');
 await assert.rejects(pages(listen),{code:'invalid-shape'});
});
test('a 200 error or refusal cannot publish an empty or partially successful catalog',async()=>{
 for(const failure of [{error:{message:'private rejection'}},{allowed:false}]){
  for(const [page,data] of [[1,[]],[1,[{id:'b'}]],[2,[{id:'b'}]]] as const){
   let requests=0;
   await assert.rejects(fetchCatalog(local,'fixture-key',async()=>{
    if(++requests<page)return Response.json({data:[{id:'a'}],has_more:true,last_id:'a'});
    return Response.json({...failure,data,has_more:false});
   }),e=>e instanceof GatewayError && !e.message.includes('private rejection'));
   assert.equal(requests,page);
  }
 }
});
test('[R26] removing the cursor from 501 distinct models cannot publish a restarted page with one new ID',async()=>{
 const rows=Array.from({length:501},(_,i)=>({id:`provider/chat-${i}`,type:'chat'}));
 const cursors:(string|null)[]=[];
 await assert.rejects(fetchCatalog(local,'fixture-key',async url=>{
  const query=new URL(String(url)).searchParams;
  const after=query.get('after');
  cursors.push(after);
  if(cursors.length===2)rows.splice(499,1);
  // OmniRoute continues after the first match, restarting at zero for a missing ID.
  const start=rows.findIndex(row=>row.id===after)+1;
  const end=start+Number(query.get('limit'));
  const data=rows.slice(start,end);
  return Response.json({object:'list',data,has_more:end<rows.length,last_id:data.at(-1)?.id});
 }),{code:'invalid-shape'});
 assert.deepEqual(cursors,[null,'provider/chat-499']);
});
test('[R26] a cursor on the second audio twin permits the exact suffix after the first twin',async()=>{
 const id='provider/audio';
 const transcription={id,type:'audio',subtype:'transcription'};
 const speech={id,type:'audio',subtype:'speech'};
 const middle={id:'provider/middle',type:'chat'};
 const next={id:'provider/next',type:'chat'};
 const first=[...Array.from({length:497},(_,i)=>({id:`provider/chat-${i}`,type:'chat'})),transcription,middle,speech];
 const cursors:(string|null)[]=[];
 const result=await fetchCatalog(local,'fixture-key',async url=>{
  cursors.push(new URL(String(url)).searchParams.get('after'));
  return Response.json(cursors.length===1?{data:first,has_more:true,last_id:id}:{data:[middle,speech,next],has_more:false,last_id:next.id});
 });
 assert.deepEqual(cursors,[null,id]);
 assert.deepEqual(result.data,[...first,next]);
 const {models}=mapCatalog(result,local);
 assert.deepEqual(models.slice(497).map(({id,kind})=>[id,kind]),[
  [id,'stt'],['provider/middle','chat'],[id,'tts'],['provider/next','chat'],
 ]);
});
test('[R26] an audio cursor does not excuse a truncated, reordered or extended replay',async()=>{
 const id='provider/audio';
 const transcription={id,type:'audio',subtype:'transcription'};
 const speech={id,type:'audio',subtype:'speech'};
 const middle={id:'provider/middle',type:'chat'};
 const next={id:'provider/next',type:'chat'};
 for(const replay of [[],[speech],[speech,middle],[middle,transcription],[middle,speech,transcription]]){
  let requests=0;
  await assert.rejects(fetchCatalog(local,'fixture-key',async()=>{
   if(++requests===1)return Response.json({data:[transcription,middle,speech],has_more:true,last_id:id});
   return Response.json({data:[...replay,next],has_more:false,last_id:next.id});
  }),{code:'invalid-shape'});
  assert.equal(requests,2);
 }
});
test('[R26] same-page duplicates are legal but cannot authorize a cursor replay',async()=>{
 const duplicate={id:'provider/chat',type:'chat'};
 const next={id:'provider/next'};
 const data=[duplicate,duplicate];
 assert.deepEqual((await fetchCatalog(local,'fixture-key',async()=>Response.json({data}))).data,data);
 const pages=[{data,has_more:true,last_id:duplicate.id},{data:[duplicate,next],has_more:false}];
 await assert.rejects(fetchCatalog(local,'fixture-key',async()=>Response.json(pages.shift())),{code:'invalid-shape'});
});
test('a terminal speech twin after a full page ending in transcription preserves all 501 listings',async()=>{
 const id='provider/audio';
 const first=[...Array.from({length:499},(_,i)=>({id:`provider/chat-${i}`,type:'chat'})),{id,type:'audio',subtype:'transcription'}];
 const speech={id,type:'audio',subtype:'speech'};
 const cursors:(string|null)[]=[];
 const result=await fetchCatalog(local,'fixture-key',async url=>{
  cursors.push(new URL(String(url)).searchParams.get('after'));
  return Response.json(cursors.length===1?{data:first,has_more:true,last_id:id}:{data:[speech],has_more:false,last_id:id});
 });
 assert.deepEqual(cursors,[null,id]);
 assert.deepEqual(result.data,[...first,speech]);
});
test('new metadata cannot advance a repeated listing and a new subtype cannot advance a repeated cursor',async()=>{
 const id='provider/audio';
 const transcription={id,type:'audio',subtype:'transcription'};
 for(const end of [
  {data:[{...transcription,created:2}],has_more:false,last_id:id},
  {data:[{...transcription,subtype:'speech'}],has_more:true,last_id:id},
 ]){
  let requests=0;
  await assert.rejects(fetchCatalog(local,'fixture-key',async()=>{
   if(++requests===1)return Response.json({data:[{...transcription,created:1}],has_more:true,last_id:id});
   return Response.json(end);
  }),{code:'invalid-shape'});
  assert.equal(requests,2);
 }
});
test('only unusable IDs on a continuation invalidate the entire catalog',async()=>{
 for(const id of ['x'.repeat(513),'vendor/bad\x00id','vendor/bad\x85id']){
  let requests=0;
  await assert.rejects(fetchCatalog(local,'fixture-key',async()=>{
   if(++requests===1)return Response.json({data:[{id:'a'}],has_more:true,last_id:'a'});
   return Response.json({data:[{id}],has_more:false});
  }),{code:'invalid-shape'});
  assert.equal(requests,2);
 }
});
test('an explicitly empty first and only page is a complete catalog',async()=>{
 const result=await fetchCatalog(local,'fixture-key',async()=>Response.json({data:[],has_more:false,last_id:null}));
 assert.deepEqual(result,{data:[]});
});
test('cycles, repeated terminal pages and empty follow-ups never return a partial roster',async()=>{
 const a={data:[{id:'a'}],has_more:true,last_id:'a'};
 const b={data:[{id:'b'}],has_more:true,last_id:'b'};
 for(const end of [a,{data:[{id:'a'}],has_more:false},{data:[],has_more:false},{data:[{id:'c'},{id:'a'}],has_more:true,last_id:'a'}]){
  const pages=[a,b,end];
  await assert.rejects(getCatalogPages(local,'fixture-key',async()=>Response.json(pages.shift())),{code:'invalid-shape'});
  assert.equal(pages.length,0);
 }
});
test('a later failed page keeps model-specific HTTP errors and rejects redirects and oversized responses',async()=>{
 for(const [response,code,message] of [
  [new Response('private',{status:403}),'http','OmniRoute models request failed (HTTP 403)'],
  [Response.redirect('http://127.0.0.1:8889/redirect'),'http','OmniRoute models request failed (HTTP 302)'],
  [new Response('private',{headers:{'content-length':String(5*1024*1024+1)}}),'too-large','OmniRoute models response is too large'],
 ] as const){
  let requests=0;
  await assert.rejects(fetchCatalog(local,'fixture-key',async()=>{
   if(++requests===1)return Response.json({data:[{id:'a'}],has_more:true,last_id:'a'});
   return response;
  }),{name:'GatewayError',code,message});
  assert.equal(requests,2);
 }
});
test('catalog bounds total pages and rows independently of cursor progress',async()=>{
 for(const [rowsPerPage,requestsAllowed] of [[1,50],[499,21]]){
  let requests=0;
  await assert.rejects(getCatalogPages(local,'fixture-key',async()=>{
   const page=++requests;
   const data=Array.from({length:rowsPerPage},(_,i)=>({id:`${page}/${i}`}));
   return Response.json({data,has_more:page<=requestsAllowed,last_id:data.at(-1)!.id});
  }),{code:'too-large'});
  assert.equal(requests,requestsAllowed);
 }
});
test('catalog counts actual streamed bytes, including whitespace, across pages',async()=>{
 const padding=new Uint8Array(4*1024*1024).fill(32);
 let requests=0;
 await assert.rejects(getCatalogPages(local,'fixture-key',async()=>{
  const id=String(++requests);
  return new Response(new ReadableStream({start(stream){
   stream.enqueue(padding);
   stream.enqueue(new TextEncoder().encode(JSON.stringify({data:[{id}],has_more:requests<5,last_id:id})));
   stream.close();
  }}));
 }),{code:'too-large'});
 assert.equal(requests,5);
});
test('catalog timeout spans all pages and interrupts a stalled second body',{timeout:1000},async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 let requests=0,cancelled=false;
 const pending=getCatalogPages({...local,timeoutMs:100},'fixture-key',async()=>{
  if(++requests===1){
   t.mock.timers.tick(60);
   return Response.json({data:[{id:'a'}],has_more:true,last_id:'a'});
  }
  return new Response(new ReadableStream({cancel(){cancelled=true;return Promise.withResolvers<void>().promise;}}));
 });
 const rejected=assert.rejects(pending,{code:'timeout'});
 await nextTurn();
 assert.equal(requests,2);
 t.mock.timers.tick(40);
 await rejected;
 assert.equal(cancelled,true);
});
test('already cancelled requests do not send credentials',async()=>{
 let sent=false;await assert.rejects(getGatewayJson(config,'models','secret',(async()=>{sent=true;return Response.json({data:[]});}) as typeof fetch,AbortSignal.abort()),/cancelled/);assert.equal(sent,false);
});
test('streamed oversized bodies are bounded without content-length',async()=>{
 await assert.rejects(getGatewayJson(config,'models','secret',(async()=>new Response(new Uint8Array(5*1024*1024+1))) as typeof fetch),/too large/);
});
test('[M3] an already cancelled catalog pass never sends credentials',async()=>{
 let sent=false;
 await assert.rejects(fetchCatalog(local,'fixture-key',async()=>{sent=true;return Response.json({data:[]});},
  undefined,AbortSignal.abort()),{code:'cancelled'});
 assert.equal(sent,false);
});
test('[M3] cancellation during page two prevents the next cursor request',async()=>{
 const superseded=new AbortController();
 const served:string[]=[];
 await assert.rejects(fetchCatalog(local,'fixture-key',async()=>{
  const id=`provider/chat-${served.length}`;
  served.push(id);
  if(served.length===2)superseded.abort();
  return Response.json({data:[{id}],has_more:true,last_id:id});
 },undefined,superseded.signal),{code:'cancelled'});
 assert.deepEqual(served,['provider/chat-0','provider/chat-1']);
});
test('external cancellation rejects promptly even if fetch ignores its signal',async()=>{
 const controller=new AbortController();
 const pending=getGatewayJson({...config,timeoutMs:150},'models','secret',(()=>new Promise<Response>(()=>{})) as typeof fetch,controller.signal);
 controller.abort();
 const outcome=await Promise.race([pending.then(()=> 'resolved',error=>String(error)),new Promise<string>(resolve=>setImmediate(()=>resolve('still waiting')))]);
 assert.match(outcome,/cancelled/);
});
test('failures carry typed codes and over-deep JSON is rejected iteratively',async()=>{
 const code=async(fetchImpl:typeof fetch)=>getGatewayJson(config,'models','secret',fetchImpl).then(()=>undefined,e=>e as GatewayError);
 const http=await code((async()=>new Response('x',{status:403})) as typeof fetch);assert.equal(http?.code,'http');assert.equal(http?.status,403);
 assert.equal((await code((async()=>{throw new Error('x');}) as typeof fetch))?.code,'network');
 assert.equal((await code((async()=>new Response(new Uint8Array(5*1024*1024+1))) as typeof fetch))?.code,'too-large');
 assert.equal((await code((async()=>new Response('{')) as typeof fetch))?.code,'invalid-json');
 const nested=(depth:number)=>'['.repeat(depth)+']'.repeat(depth);
 const deep=await code((async()=>new Response(nested(65))) as typeof fetch);assert.equal(deep?.code,'too-deep');assert.match(deep!.message,/nested too deeply/);
 await getGatewayJson(config,'models','secret',(async()=>new Response(nested(64))) as typeof fetch);
 // A hostile 100k-level payload fails the JSON parser or the depth bound, never the call stack.
 assert.ok(await code((async()=>new Response(nested(100000))) as typeof fetch));
});
test('gateway failures classify into credential, availability and shape problems',()=>{
 const e=(code:GatewayError['code'],status?:number)=>new GatewayError('x',code,status);
 assert.equal(classifyGatewayError(e('http',401)),'unauthorized');assert.equal(classifyGatewayError(e('http',403)),'unauthorized');
 assert.equal(classifyGatewayError(e('http',503)),'unreachable');assert.equal(classifyGatewayError(e('http',429)),'unreachable');
 assert.equal(classifyGatewayError(e('timeout')),'unreachable');assert.equal(classifyGatewayError(e('network')),'unreachable');
 assert.equal(classifyGatewayError(e('http',404)),'invalid');assert.equal(classifyGatewayError(e('too-deep')),'invalid');assert.equal(classifyGatewayError(e('invalid-json')),'invalid');
 assert.equal(classifyGatewayError(e('cancelled')),undefined);assert.equal(classifyGatewayError(new Error('x')),undefined);
});

test('direct specialty HTTP denials are actionable without treating ambiguous payloads as model-specific',async()=>{
 const privateDetail='PRIVATE operation or credential';
 const permission={type:'permission_error',code:'permission_denied',message:`Combo "${privateDetail}" is not allowed for this API key.`};
 const rerank={model:'combo/private',query:'fixture',documents:['sample']};
 const translation=new FormData();
 translation.append('model','openai/whisper-1');translation.append('file',new Blob(['fixture']),'audio.wav');
 for(const [path,body,status,payload,expected] of [
   ['embeddings',{model:'private/model',input:'fixture'},403,{error:{...permission,message:`Model "${privateDetail}" is not allowed for this API key`}},/denied this operation.*HTTP 403.*permissions.*model or combo/i],
   ['search',{query:'fixture',model:'combo/private'},403,{error:permission},/denied this operation.*HTTP 403.*permissions.*model or combo/i],
   ['rerank',rerank,403,{error:{...permission,code:'invalid_api_key'}},/denied this operation.*HTTP 403/i],
   ['rerank',rerank,403,{code:'permission_denied',error:[permission]},/denied this operation.*HTTP 403/i],
   ['rerank',rerank,403,undefined,/denied this operation.*HTTP 403/i],
   ['audio/translations',translation,401,{error:{type:'authentication_error',code:'invalid_api_key',message:privateDetail}},/could not authenticate.*HTTP 401.*session API key/i],
   ['audio/translations',translation,400,{error:{type:'invalid_request_error',code:'bad_request',message:`Model "${privateDetail}" is not enabled`}},/request failed \(HTTP 400\)/i],
   ['chat/completions',{model:'combo/private',messages:[{role:'user',content:'fixture'}]},403,{error:permission},/request failed \(HTTP 403\)/i],
 ] as const){
   let calls=0;
   await assert.rejects(requestOperation(config,'fixture-key',async()=>{
     calls++;
     return payload===undefined?new Response('{',{status,headers:{'content-type':'application/json'}}):Response.json(payload,{status});
   },path,{method:'POST',body}),error=>{
     assert.ok(error instanceof GatewayError);
     assert.equal(error.status,status);
     assert.match(error.message,expected);
     assert.doesNotMatch(String(error)+JSON.stringify(error),/PRIVATE|fixture-key|invalid_api_key|combo\/private|refused model access/i);
     if(status!==401)assert.doesNotMatch(error.message,/authenticate|session API key/i);
     if(status!==403)assert.doesNotMatch(error.message,/model or combo/i);
     return true;
   });
   assert.equal(calls,1);
 }
 await assert.rejects(getGatewayJson(config,'usage','fixture-key',async()=>Response.json({error:permission},{status:403})),
   {message:'OmniRoute request failed (HTTP 403)'});
});

test('an upstream API budget failure is not an OmniRoute key budget failure',async()=>{
 const payload={error:{type:'insufficient_quota',code:'billing_api_budget_exhausted',message:'PRIVATE provider guidance'}};
 await assert.rejects(requestOperation(config,'test-key',async()=>Response.json(payload,{status:402}),
   'chat/completions',{method:'POST'}),error=>{
   assert.ok(error instanceof GatewayError);
   assert.equal(error.status,402);
   assert.equal(error.policyCode,undefined);
   assert.equal(error.serviceCode,undefined);
   assert.equal(classifyGatewayError(error),'invalid');
   assert.doesNotMatch(String(error),/PRIVATE/);
   return true;
 });
});

const modelRejectionBody={error:{type:'invalid_request_error',code:'model_not_supported',message:'PRIVATE provider text'}};

test('only Chat Completions HTTP 400 exposes a proven model rejection',async()=>{
 const calls:string[]=[];
 const transport=(status:number,payload:unknown=modelRejectionBody)=>(async input=>{
   calls.push(new URL(String(input)).pathname);
   return Response.json(payload,{status});
 }) as typeof fetch;
 await assert.rejects(requestOperation(config,'test-key',transport(400),'chat/completions',{method:'POST'}),error=>{
   assert.ok(error instanceof GatewayError);
   assert.equal(error.message,'Model unavailable on this gateway route (model_not_supported)');
   assert.equal(error.status,400);
   assert.equal(error.serviceCode,'model_not_supported');
   assert.equal(classifyGatewayError(error),'model-unavailable');
   return true;
 });
 for(const [status,path,payload] of [
   [406,'chat/completions',modelRejectionBody],
   [400,'chat/completions',{code:'model_not_supported'}],
   [400,'embeddings',modelRejectionBody],
 ] as const){
   await assert.rejects(requestOperation(config,'test-key',transport(status,payload),path,{method:'POST'}),error=>{
     assert.ok(error instanceof GatewayError);
     assert.equal(error.message,`OmniRoute request failed (HTTP ${status})`);
     assert.equal(error.serviceCode,undefined);
     assert.equal(classifyGatewayError(error),'invalid');
     return true;
   });
 }
 await assert.rejects(getGatewayJson(config,'models','test-key',transport(400)),{message:'OmniRoute request failed (HTTP 400)'});
 for(const [code,status] of [['http',406],['config',400]] as const){
   const error=new GatewayError('fixture',code,status,undefined,'model_not_supported');
   assert.equal(error.serviceCode,undefined);
   assert.equal(classifyGatewayError(error),'invalid');
 }
 assert.deepEqual(calls,['/prefix/v1/chat/completions','/prefix/v1/chat/completions','/prefix/v1/chat/completions','/prefix/v1/embeddings','/prefix/v1/models']);
});

test('the chat probe requires exact, bounded JSON evidence and leaves the original body readable',async()=>{
 const json=JSON.stringify(modelRejectionBody);
 const nested='['.repeat(65)+'0'+']'.repeat(65);
 const invalidUtf8=new TextEncoder().encode(json);
 invalidUtf8[invalidUtf8.indexOf(80)]=0xff; // Invalid UTF-8 inside the ignored message field.
 const cases:{body:string|typeof invalidUtf8|null;status?:number;headers?:HeadersInit;want?:string}[]=[
   {body:json,headers:{'content-type':'Application/JSON; charset=utf-8'},want:'model_not_supported'},
   // Messages now adds an Anthropic discriminator without changing the nested code.
   {body:JSON.stringify({type:'error',...modelRejectionBody}),want:'model_not_supported'},
   {body:JSON.stringify({type:'error',...modelRejectionBody}),status:406},
   {body:JSON.stringify({type:'error',error:{type:'invalid_request_error',message:'model_not_supported'}})},
   {body:json,status:406},
   {body:json,headers:{'content-type':'text/plain'}},
   {body:json,headers:{'content-type':'application/json','content-length':'8193'}},
   {body:' '.repeat(8192)+json},
   {body:`{"error":${JSON.stringify(modelRejectionBody.error)},"extra":${nested}}`},
   {body:invalidUtf8},
   {body:json.slice(0,-1)},
   {body:'{"code":"model_not_supported"}'},
   {body:'{"error":{"code":"MODEL_NOT_SUPPORTED","message":"model_not_supported"}}'},
   {body:null},
 ];
 for(const {body,status=400,headers={'content-type':'application/json'},want} of cases){
   const response=new Response(body,{status,headers});
   assert.equal(await readChatModelRejection(response),want);
   assert.equal(response.bodyUsed,false);
   assert.equal(await response.text(),typeof body==='string'?body:body?new TextDecoder().decode(body):'');
 }
});

test('the chat probe stops on its own deadline or caller abort without waiting on the original branch',{timeout:1000},async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 for(const abort of [false,true]){
   const part='{"error":{"code":"model_not_supported"';
   const encoder=new TextEncoder();
   let source!:ReadableStreamDefaultController<Uint8Array>;
   const response=new Response(new ReadableStream<Uint8Array>({start(controller){
     source=controller;
     source.enqueue(encoder.encode(part));
   }}),{status:400,headers:{'content-type':'application/json'}});
   const caller=new AbortController();
   let evidence:unknown;
   try{
     const pending=readChatModelRejection(response,caller.signal);
     await nextTurn();
     if(abort)caller.abort();
     else t.mock.timers.tick(250);
     evidence=await Promise.race([pending,nextTurn('probe stalled')]);
   }finally{
     source.enqueue(encoder.encode('}}'));
     source.close();
   }
   assert.equal(evidence,undefined);
   assert.equal(response.bodyUsed,false);
   assert.equal(await response.text(),part+'}}');
 }
});

test('HTTP 410 PROVIDER_RETIRED, HTTP 503 resource_pressure (+ Retry-After) and 403 permission_denied parse cleanly',async()=>{
 await assert.rejects(getGatewayJson(local,'models','fixture-key',async()=>Response.json(
  {error:{code:'PROVIDER_RETIRED',message:'private provider detail'}},{status:410})),
  e=>e instanceof GatewayError && e.status===410 && e.serviceCode==='PROVIDER_RETIRED' && !e.message.includes('private'));
 await assert.rejects(getGatewayJson(local,'models','fixture-key',async()=>Response.json(
  {code:'PROVIDER_RETIRED'},{status:410})),
  e=>e instanceof GatewayError && e.status===410 && e.serviceCode==='PROVIDER_RETIRED');
 await assert.rejects(requestOperation(local,'fixture-key',async()=>Response.json(
  {error:{code:'resource_pressure',reason:'background_shed',message:'private'}},
  {status:503,headers:{'retry-after':'12'}}),'search',{method:'POST',body:{query:'q'}}),
  e=>e instanceof GatewayError && e.status===503 && e.serviceCode==='resource_pressure' &&
    e.reason==='background_shed' && e.retryAfterSeconds===12 && !e.message.includes('private'));
 await assert.rejects(getGatewayJson(local,'models','fixture-key',async()=>new Response('busy',{status:503,headers:{'retry-after':'30'}})),
  e=>e instanceof GatewayError && e.status===503 && e.retryAfterSeconds===30);
 await assert.rejects(getGatewayJson(local,'models','fixture-key',async()=>Response.json(
  {error:{code:'permission_denied',reason:'connection_allowlist',message:'private'}},{status:403})),
  e=>e instanceof GatewayError && e.status===403 && e.serviceCode==='permission_denied' &&
    e.reason==='connection_allowlist' && /connection_allowlist/.test(e.message) && !e.message.includes('private'));
});

test('v7.1 gateway probes and requestOperation dispatch bounded requests to exact endpoints and gate management API',async()=>{
 const calls:[string,string,string|null][]=[];
 const send:typeof fetch=async(url,init)=>{
  calls.push([init?.method??'GET',String(url),new Headers(init?.headers).get('x-omniroute-priority')]);
  return init?.method==='HEAD'?new Response(null,{status:200,headers:{'x-omniroute-version':'3.8.56'}}):
    Response.json({ok:true});
 };
 const validHandle=`v1.${'A'.repeat(43)}`;
 const head=await probeModels(local,'fixture-key',send);
 assert.equal(head.status,200);assert.equal(head.headers.get('x-omniroute-version'),'3.8.56');
 await probeCodexWebsocket(local,'fixture-key',send);
 await requestOperation(local,'fixture-key',send,'video-bridge/drilldown',{method:'GET',query:{handle:validHandle,variant:'detail',start:'0',end:'10',limit:'4',page:'0'}});
 await requestOperation(local,'fixture-key',send,'video-bridge/drilldown',{method:'DELETE',query:{handle:validHandle}});
 await requestOperation(local,'fixture-key',send,'batches/delete-completed',{method:'DELETE'});
 await requestOperation(local,'fixture-key',send,'providers/fishaudio/voices',{method:'POST',body:{title:'Sample'},maxBytes:MAX_MEDIA_BYTES});
 await requestOperation(local,'fixture-key',send,'providers/fishaudio/voices/voice_1',{method:'GET'});
 await requestOperation(local,'fixture-key',send,'providers/fishaudio/voices/voice_1',{method:'PATCH',body:{title:'Updated'}});
 await requestOperation(local,'fixture-key',send,'providers/fishaudio/voices/voice_1',{method:'DELETE'});
 const ttsBytes=await requestOperation(local,'fixture-key',send,'text-to-speech/el_voice_1',{method:'POST',body:{text:'hi'},response:'bytes',maxBytes:MAX_MEDIA_BYTES});
 assert.ok(Buffer.isBuffer(ttsBytes));
 await requestOperation(local,'fixture-key',send,'speech-to-text',{method:'POST',body:{audio:'data'},response:'json',maxBytes:MAX_MEDIA_BYTES});
 await requestOperation(local,'fixture-key',send,'music/plan',{method:'POST',body:{prompt:'ambient'},response:'json',maxBytes:MAX_MEDIA_BYTES});
 await requestOperation(local,'fixture-key',send,'multimodal-embeddings',{method:'GET'});
 await requestOperation(local,'fixture-key',send,'multimodal-embeddings',{method:'POST',body:{model:'jina/clip',input:'hi'}});
 await requestOperation(local,'fixture-key',send,'combos',{method:'GET',priority:'background'});
 assert.deepEqual(calls,[
  ['HEAD','http://127.0.0.1:8888/prefix/v1/models',null],
  ['GET','http://127.0.0.1:8888/prefix/v1/ws?handshake=1',null],
  ['GET',`http://127.0.0.1:8888/prefix/v1/video-bridge/drilldown?handle=${validHandle}&variant=detail&start=0&end=10&limit=4&page=0`,null],
  ['DELETE',`http://127.0.0.1:8888/prefix/v1/video-bridge/drilldown?handle=${validHandle}`,null],
  ['DELETE','http://127.0.0.1:8888/prefix/v1/batches/delete-completed',null],
  ['POST','http://127.0.0.1:8888/prefix/v1/providers/fishaudio/voices',null],
  ['GET','http://127.0.0.1:8888/prefix/v1/providers/fishaudio/voices/voice_1',null],
  ['PATCH','http://127.0.0.1:8888/prefix/v1/providers/fishaudio/voices/voice_1',null],
  ['DELETE','http://127.0.0.1:8888/prefix/v1/providers/fishaudio/voices/voice_1',null],
  ['POST','http://127.0.0.1:8888/prefix/v1/text-to-speech/el_voice_1',null],
  ['POST','http://127.0.0.1:8888/prefix/v1/speech-to-text',null],
  ['POST','http://127.0.0.1:8888/prefix/v1/music/plan',null],
  ['GET','http://127.0.0.1:8888/prefix/v1/multimodal-embeddings',null],
  ['POST','http://127.0.0.1:8888/prefix/v1/multimodal-embeddings',null],
  ['GET','http://127.0.0.1:8888/prefix/v1/combos','background'],
 ]);
 // Reject malformed voice IDs and music variants at the allowlist boundary.
 for(const badVoice of ['','../bad','a/b','voice?x=1']){
  await assert.rejects(requestOperation(local,'fixture-key',send,`providers/fishaudio/voices/${badVoice}`,{method:'GET'}),{code:'config'});
  await assert.rejects(requestOperation(local,'fixture-key',send,`providers/fishaudio/voices/${badVoice}`,{method:'PATCH',body:{title:'x'}}),{code:'config'});
  await assert.rejects(requestOperation(local,'fixture-key',send,`providers/fishaudio/voices/${badVoice}`,{method:'DELETE'}),{code:'config'});
  await assert.rejects(requestOperation(local,'fixture-key',send,`text-to-speech/${badVoice}`,{method:'POST',body:{text:'hi'}}),{code:'config'});
 }
 await assert.rejects(requestOperation(local,'fixture-key',send,'music/unknown',{method:'POST',body:{prompt:'ambient'}}),{code:'config'});
 // Management API is strictly gated on config.managementApi === true.
 await assert.rejects(requestOperation(local,'fixture-key',send,'api/usage/cache-health'),{code:'config'});
 await assert.rejects(requestOperation(local,'fixture-key',send,'api/cache/stats',{method:'DELETE'}),{code:'config'});
 await assert.rejects(requestOperation(local,'fixture-key',send,'search/analytics'),{code:'config'});
 const mgmt={...local,managementApi:true};
 const mgmtCalls:[string,string][]=[];
 const mgmtFetch:typeof fetch=async(url,init)=>{mgmtCalls.push([init?.method??'GET',String(url)]);return Response.json({ok:true});};
 const comboUuid='11111111-2222-4333-8444-555555555555';
 await requestOperation(mgmt,'fixture-key',mgmtFetch,'api/usage/by-run',{method:'GET',query:{run_id:'main/omp-1234'}});
 await requestOperation(mgmt,'fixture-key',mgmtFetch,'api/usage/route-explain/req_123',{method:'GET'});
 await requestOperation(mgmt,'fixture-key',mgmtFetch,'api/usage/cache-health',{method:'GET'});
 await requestOperation(mgmt,'fixture-key',mgmtFetch,'api/usage/combo-health',{method:'GET'});
 await requestOperation(mgmt,'fixture-key',mgmtFetch,'api/usage/combo-health',{method:'GET',query:{comboId:comboUuid}});
 await requestOperation(mgmt,'fixture-key',mgmtFetch,'api/usage/combo-health',{method:'GET',query:{range:'7d',comboId:comboUuid}});
 await requestOperation(mgmt,'fixture-key',mgmtFetch,'api/cache/stats',{method:'GET'});
 await requestOperation(mgmt,'fixture-key',mgmtFetch,'api/cache/stats',{method:'DELETE'});
 await requestOperation(mgmt,'fixture-key',mgmtFetch,'search/analytics',{method:'GET'});
 await assert.rejects(requestOperation(mgmt,'fixture-key',mgmtFetch,'api/usage/cache-health',{method:'DELETE'}),{code:'config'});
 await assert.rejects(requestOperation(mgmt,'fixture-key',mgmtFetch,'api/usage/by-run',{method:'GET'}),{code:'config'});
 for(const badId of ['','..','.','req/sub']){
  await assert.rejects(requestOperation(mgmt,'fixture-key',mgmtFetch,`api/usage/route-explain/${badId}`,{method:'GET'}),{code:'config'},badId);
 }
 // Reject non-UUID comboId and invalid run_id in requestOperation.
 for(const badCombo of ['fast-combo','combo_1','11111111-2222-6333-8444-555555555555','11111111-2222-4333-0444-555555555555','']){
  await assert.rejects(requestOperation(mgmt,'fixture-key',mgmtFetch,'api/usage/combo-health',{method:'GET',query:{comboId:badCombo}}),{code:'config'},badCombo);
  await assert.rejects(requestOperation(mgmt,'fixture-key',mgmtFetch,'api/usage/combo-health',{method:'GET',query:{range:'24h',comboId:badCombo}}),{code:'config'},badCombo);
 }
 for(const badRun of ['','../bad','lane/../bad','/leading','trailing/','lane//run','has space',`lane/${'x'.repeat(252)}`]){
  await assert.rejects(requestOperation(mgmt,'fixture-key',mgmtFetch,'api/usage/by-run',{method:'GET',query:{run_id:badRun}}),{code:'config'},badRun);
 }
 assert.deepEqual(mgmtCalls,[
  ['GET','http://127.0.0.1:8888/prefix/api/usage/by-run?run_id=main%2Fomp-1234'],
  ['GET','http://127.0.0.1:8888/prefix/api/usage/route-explain/req_123'],
  ['GET','http://127.0.0.1:8888/prefix/api/usage/cache-health'],
  ['GET','http://127.0.0.1:8888/prefix/api/usage/combo-health?range=24h'],
  ['GET',`http://127.0.0.1:8888/prefix/api/usage/combo-health?range=24h&comboId=${comboUuid}`],
  ['GET',`http://127.0.0.1:8888/prefix/api/usage/combo-health?range=7d&comboId=${comboUuid}`],
  ['GET','http://127.0.0.1:8888/prefix/api/cache/stats'],
  ['DELETE','http://127.0.0.1:8888/prefix/api/cache/stats'],
  ['GET','http://127.0.0.1:8888/prefix/v1/search/analytics'],
 ]);
});

test('HTTP 204 No Content returns empty payload cleanly without throwing network or invalid-json',async()=>{
 const noContent:typeof fetch=async()=>new Response(null,{status:204});
 assert.deepEqual(await requestOperation(local,'fixture-key',noContent,'providers/fishaudio/voices/voice_1',{method:'PATCH',body:{title:'Renamed'}}),{});
 assert.deepEqual(await requestOperation(local,'fixture-key',noContent,'providers/fishaudio/voices/voice_1',{method:'DELETE'}),{});
 assert.equal(await requestOperation(local,'fixture-key',noContent,'providers/fishaudio/voices/voice_1',{method:'DELETE',response:'text'}),'');
 const emptyBytes=await requestOperation(local,'fixture-key',noContent,'providers/fishaudio/voices/voice_1',{method:'DELETE',response:'bytes'});
 assert.ok(Buffer.isBuffer(emptyBytes) && emptyBytes.length===0);
});

test('HTTP 401 for unconfigured upstream provider distinguishes gateway credentials from session API key',async()=>{
 for(const [path,method,provider] of [
  ['providers/fishaudio/voices','GET','fishaudio'],
  ['voices','GET','elevenlabs'],
  ['providers/fishaudio/voices','POST','fishaudio'],
  ['text-to-speech/el_voice_1','POST','elevenlabs'],
 ] as const){
  const body=method==='POST'?{text:'hi'}:undefined;
  await assert.rejects(requestOperation(local,'fixture-key',async()=>Response.json({
   error:{message:`No credentials for provider: ${provider}`,type:'authentication_error',code:'invalid_api_key'},
  },{status:401}),path,{method,body}),error=>{
   assert.ok(error instanceof SpecialtyPermissionError);
   assert.equal(error.status,401);
   assert.equal(error.reason,'upstream_provider_unconfigured');
   assert.match(error.message,new RegExp(`no credentials configured for upstream provider "${provider}"`,'i'));
   assert.doesNotMatch(error.message,/session API key/i);
   return true;
  });
 }
 // Hostile or secret-bearing messages fall back cleanly without leaking.
 await assert.rejects(requestOperation(local,'sk-secretkey',async()=>Response.json({
  error:{message:'No credentials for provider: sk-secretkey',type:'authentication_error',code:'invalid_api_key'},
 },{status:401}),'voices',{method:'GET'}),error=>{
  assert.ok(error instanceof SpecialtyPermissionError);
  assert.equal(error.reason,undefined);
  assert.match(error.message,/session API key/i);
  assert.doesNotMatch(error.message,/sk-secretkey/);
  return true;
 });
});

test('video-bridge drilldown enforces OmniRoute variant, 0-based page, start < end, and canonical handle format',async()=>{
 const hexHandle='0123456789abcdef'.repeat(4);
 const v1Handle=`v1.${'aB_-0123456789'.repeat(3)}x`;
 assert.equal(v1Handle.length,46);
 assert.ok(DRILLDOWN_HANDLE_PATTERN.test(hexHandle));
 assert.ok(DRILLDOWN_HANDLE_PATTERN.test(v1Handle));

 const seenUrls:string[]=[];
 const okFetch:typeof fetch=async url=>{seenUrls.push(String(url));return Response.json({frames:[]});};
 await requestOperation(local,'fixture-key',okFetch,'video-bridge/drilldown',{method:'GET',query:{handle:hexHandle,variant:'standard',start:'1.5',end:'5',limit:'8',page:'0'}});
 await requestOperation(local,'fixture-key',okFetch,'video-bridge/drilldown',{method:'GET',query:{handle:v1Handle,variant:'preview',page:'2'}});
 assert.deepEqual(seenUrls,[
  `http://127.0.0.1:8888/prefix/v1/video-bridge/drilldown?handle=${hexHandle}&variant=standard&start=1.5&end=5&limit=8&page=0`,
  `http://127.0.0.1:8888/prefix/v1/video-bridge/drilldown?handle=${v1Handle}&variant=preview&page=2`,
 ]);

 // Reject raw `tier`, invalid variant/limit, missing query, start >= end, negative page, and non-canonical handles.
 await assert.rejects(requestOperation(local,'fixture-key',okFetch,'video-bridge/drilldown',{method:'GET'}),{code:'config'});
 await assert.rejects(requestOperation(local,'fixture-key',okFetch,'video-bridge/drilldown',{method:'DELETE'}),{code:'config'});
 await assert.rejects(requestOperation(local,'fixture-key',okFetch,'video-bridge/drilldown',{method:'GET',query:{handle:hexHandle,tier:'detail'}}),{code:'config'});
 await assert.rejects(requestOperation(local,'fixture-key',okFetch,'video-bridge/drilldown',{method:'GET',query:{handle:hexHandle,variant:'ultra'}}),{code:'config'});
 await assert.rejects(requestOperation(local,'fixture-key',okFetch,'video-bridge/drilldown',{method:'GET',query:{handle:hexHandle,start:'5',end:'5'}}),{code:'config'});
 await assert.rejects(requestOperation(local,'fixture-key',okFetch,'video-bridge/drilldown',{method:'GET',query:{handle:hexHandle,start:'10',end:'5'}}),{code:'config'});
 await assert.rejects(requestOperation(local,'fixture-key',okFetch,'video-bridge/drilldown',{method:'GET',query:{handle:hexHandle,page:'-1'}}),{code:'config'});
 await assert.rejects(requestOperation(local,'fixture-key',okFetch,'video-bridge/drilldown',{method:'GET',query:{handle:hexHandle,limit:'0'}}),{code:'config'});
 await assert.rejects(requestOperation(local,'fixture-key',okFetch,'video-bridge/drilldown',{method:'GET',query:{handle:hexHandle,limit:'9'}}),{code:'config'});
 for(const bad of ['vb_abc123','v1.short','A'.repeat(64),'0'.repeat(63),'../etc/passwd']){
  await assert.rejects(requestOperation(local,'fixture-key',okFetch,'video-bridge/drilldown',{method:'GET',query:{handle:bad}}),{code:'config'},bad);
  await assert.rejects(requestOperation(local,'fixture-key',okFetch,'video-bridge/drilldown',{method:'DELETE',query:{handle:bad}}),{code:'config'},bad);
 }
});

test('video-bridge drilldown allows up to 32 MiB JSON while normal JSON endpoints stay capped at 5 MiB',async()=>{
 const hexHandle='0123456789abcdef'.repeat(4);
 const sixMibBody=JSON.stringify({frames:[{timestampSeconds:1,dataUri:'A'.repeat(6*1024*1024)}],variant:'detail',page:0,durationSeconds:12,hasMore:false});
 const bigFetch:typeof fetch=async()=>new Response(sixMibBody,{headers:{'content-type':'application/json'}});
 const viaVariant=await requestOperation(local,'fixture-key',bigFetch,'video-bridge/drilldown',{method:'GET',query:{handle:hexHandle,variant:'detail'}});
 assert.equal((viaVariant as {variant:string}).variant,'detail');
 const viaOp=await requestOperation(local,'fixture-key',bigFetch,'video-bridge/drilldown',{method:'GET',query:{handle:hexHandle}});
 assert.equal((viaOp as {variant:string}).variant,'detail');
 await assert.rejects(requestOperation(local,'fixture-key',async()=>new Response('{}',{
  headers:{'content-length':String(32*1024*1024+1)},
 }),'video-bridge/drilldown',{method:'GET',query:{handle:hexHandle}}),{code:'too-large'});
 await assert.rejects(requestOperation(local,'fixture-key',bigFetch,'combos',{method:'GET'}),{code:'too-large'});
});

test('Fish Audio CRUD routes enforce SpecialtyPermissionError on HTTP 401 and 403',async()=>{
 const routes:[string,'GET'|'POST'|'PATCH'|'DELETE',Record<string,unknown>|undefined][]=[
  ['providers/fishaudio/voices','POST',{title:'Clone'}],
  ['providers/fishaudio/voices/voice_1','GET',undefined],
  ['providers/fishaudio/voices/voice_1','PATCH',{title:'Renamed'}],
  ['providers/fishaudio/voices/voice_1','DELETE',undefined],
 ];
 for(const [path,method,body] of routes){
  await assert.rejects(requestOperation(local,'fixture-key',async()=>Response.json(
   {error:{type:'authentication_error',code:'invalid_api_key',message:'private-detail'}},{status:401}
  ),path,{method,body}),error=>{
   assert.ok(error instanceof SpecialtyPermissionError,`${method} ${path} 401`);
   assert.equal(error.status,401);
   assert.match(error.message,/session API key/i);
   assert.doesNotMatch(error.message,/private-detail/);
   return true;
  });
  await assert.rejects(requestOperation(local,'fixture-key',async()=>Response.json(
   {error:{type:'permission_error',code:'permission_denied',reason:'allowlist_denied',message:'private-detail'}},{status:403}
  ),path,{method,body}),error=>{
   assert.ok(error instanceof SpecialtyPermissionError,`${method} ${path} 403`);
   assert.equal(error.status,403);
   assert.equal(error.serviceCode,'permission_denied');
   assert.equal(error.reason,'allowlist_denied');
   assert.match(error.message,/denied this operation.*HTTP 403/i);
   assert.doesNotMatch(error.message,/private-detail|model or combo/i);
   return true;
  });
 }
});

test('HTTP 410 model_shutdown and HTTP 404 model_not_found classify as model-unavailable with clear guidance',async()=>{
 assert.equal(chatModelRejectionMessage('model_not_supported'),MODEL_UNAVAILABLE_MESSAGE);
 assert.equal(chatModelRejectionMessage('model_shutdown'),MODEL_SHUTDOWN_MESSAGE);
 assert.equal(chatModelRejectionMessage('model_not_found'),MODEL_NOT_FOUND_MESSAGE);
 assert.equal(chatModelRejectionStatus('model_not_supported'),400);
 assert.equal(chatModelRejectionStatus('model_shutdown'),410);
 assert.equal(chatModelRejectionStatus('model_not_found'),404);

 // 410 model_shutdown on non-chat endpoints (nested and top-level) and chat/completions.
 for(const payload of [
  {error:{type:'invalid_request_error',code:'model_shutdown',message:'PRIVATE shutdown detail'}},
  {code:'model_shutdown',message:'PRIVATE shutdown detail'},
 ]){
  await assert.rejects(getGatewayJson(local,'models','fixture-key',async()=>Response.json(payload,{status:410})),e=>{
   assert.ok(e instanceof GatewayError);
   assert.equal(e.status,410);
   assert.equal(e.serviceCode,'model_shutdown');
   assert.equal(e.message,MODEL_SHUTDOWN_MESSAGE);
   assert.equal(classifyGatewayError(e),'model-unavailable');
   assert.doesNotMatch(e.message,/PRIVATE/);
   return true;
  });
  await assert.rejects(requestOperation(local,'fixture-key',async()=>Response.json(payload,{status:410}),
   'chat/completions',{method:'POST',body:{model:'mistral/codestral-latest',messages:[{role:'user',content:'hi'}]}}),e=>{
   assert.ok(e instanceof GatewayError);
   assert.equal(e.status,410);
   assert.equal(e.serviceCode,'model_shutdown');
   assert.equal(e.message,MODEL_SHUTDOWN_MESSAGE);
   assert.equal(classifyGatewayError(e),'model-unavailable');
   assert.doesNotMatch(e.message,/PRIVATE/);
   return true;
  });
 }

 // 404 model_not_found on chat/completions and on operation lookup.
 const notFoundPayload={error:{type:'invalid_request_error',code:'model_not_found',message:'PRIVATE retired detail'}};
 await assert.rejects(requestOperation(local,'fixture-key',async()=>Response.json(notFoundPayload,{status:404}),
  'chat/completions',{method:'POST',body:{model:'retired/model',messages:[{role:'user',content:'hi'}]}}),e=>{
  assert.ok(e instanceof GatewayError);
  assert.equal(e.status,404);
  assert.equal(e.serviceCode,'model_not_found');
  assert.equal(e.message,MODEL_NOT_FOUND_MESSAGE);
  assert.equal(classifyGatewayError(e),'model-unavailable');
  assert.doesNotMatch(e.message,/PRIVATE/);
  return true;
 });
 await assert.rejects(requestOperation(local,'fixture-key',async()=>Response.json(notFoundPayload,{status:404}),
  'models/retired/model',{method:'GET'}),e=>{
  assert.ok(e instanceof GatewayError);
  assert.equal(e.status,404);
  assert.equal(e.serviceCode,'model_not_found');
  assert.equal(classifyGatewayError(e),'model-unavailable');
  return true;
 });

 // Mismatched status/code combinations stay 'invalid'.
 for(const [status,serviceCode] of [
  [400,'model_shutdown'],[404,'model_shutdown'],[410,'model_not_found'],[400,'model_not_found'],
  [404,'not_found'],[410,'PROVIDER_RETIRED'],[404,undefined],
 ] as const){
  const err=new GatewayError('fixture','http',status,undefined,serviceCode);
  assert.equal(classifyGatewayError(err),'invalid',`${status}:${serviceCode}`);
 }
});

test('readChatModelRejection detects HTTP 410 model_shutdown and HTTP 404 model_not_found without consuming the body',async()=>{
 const cases:{body:string;status:number;want?:string}[]=[
  {status:410,body:JSON.stringify({error:{type:'invalid_request_error',code:'model_shutdown',message:'PRIVATE'}}),want:'model_shutdown'},
  {status:410,body:JSON.stringify({type:'error',error:{type:'invalid_request_error',code:'model_shutdown',message:'PRIVATE'}}),want:'model_shutdown'},
  {status:410,body:JSON.stringify({code:'model_shutdown'}),want:'model_shutdown'},
  {status:410,body:JSON.stringify({code:'model_shutdown',error:{code:'other'}})},
  {status:410,body:JSON.stringify({error:{code:'PROVIDER_RETIRED'}})},
  {status:410,body:JSON.stringify({error:{code:'model_not_found'}})},
  {status:404,body:JSON.stringify({error:{type:'invalid_request_error',code:'model_not_found',message:'PRIVATE'}}),want:'model_not_found'},
  {status:404,body:JSON.stringify({type:'error',error:{type:'invalid_request_error',code:'model_not_found',message:'PRIVATE'}}),want:'model_not_found'},
  {status:404,body:JSON.stringify({code:'model_not_found'})},
  {status:404,body:JSON.stringify({error:{code:'not_found'}})},
  {status:404,body:JSON.stringify({error:{code:'model_shutdown'}})},
  {status:400,body:JSON.stringify({error:{code:'model_shutdown'}})},
  {status:400,body:JSON.stringify({error:{code:'model_not_found'}})},
 ];
 for(const {body,status,want} of cases){
  const response=new Response(body,{status,headers:{'content-type':'application/json'}});
  assert.equal(await readChatModelRejection(response),want,`${status} ${body}`);
  assert.equal(response.bodyUsed,false);
  assert.equal(await response.text(),body);
 }
});

test('HTTP 413 payload/budget/history envelopes surface clean non-leaking structured diagnostics',async()=>{
 for(const [payload,serviceCode,reason,pattern] of [
  [{error:{code:'PAYLOAD_TOO_LARGE',message:'PRIVATE payload bytes'}}, 'PAYLOAD_TOO_LARGE', undefined, /PAYLOAD_TOO_LARGE.*HTTP 413/],
  [{error:'PRIVATE string',code:'PAYLOAD_TOO_LARGE'}, 'PAYLOAD_TOO_LARGE', undefined, /PAYLOAD_TOO_LARGE.*HTTP 413/],
  [{error:{code:'body_exceeds_budget',message:'PRIVATE byte cap'}}, 'body_exceeds_budget', undefined, /body_exceeds_budget.*HTTP 413/],
  [{error:{code:'chat_history_too_large',message:'PRIVATE history'}}, 'chat_history_too_large', undefined, /chat_history_too_large, HTTP 413/],
  [{error:{code:'chat_history_too_large',reason:'message_limit',message:'PRIVATE 999 msgs'}}, 'chat_history_too_large', 'message_limit', /chat_history_too_large: message_limit.*HTTP 413/],
  [{error:{code:'chat_history_too_large',reason:'structure_limit',message:'PRIVATE depth'}}, 'chat_history_too_large', 'structure_limit', /chat_history_too_large: structure_limit.*HTTP 413/],
  [{error:{code:'chat_history_too_large',reason:'private_reason',message:'PRIVATE'}}, 'chat_history_too_large', undefined, /chat_history_too_large, HTTP 413/],
 ] as const){
  for(const invoke of [
   ()=>getGatewayJson(local,'models','fixture-key',async()=>Response.json(payload,{status:413})),
   ()=>requestOperation(local,'fixture-key',async()=>Response.json(payload,{status:413}),'chat/completions',{method:'POST',body:{model:'cx/gpt',messages:[{role:'user',content:'hi'}]}}),
  ]){
   await assert.rejects(invoke(),e=>{
    assert.ok(e instanceof GatewayError);
    assert.equal(e.status,413);
    assert.equal(e.serviceCode,serviceCode);
    assert.equal(e.reason,reason);
    assert.match(e.message,pattern);
    assert.equal(classifyGatewayError(e),'invalid');
    assert.doesNotMatch(String(e)+JSON.stringify(e),/PRIVATE|private_reason/);
    return true;
   });
  }
 }
 // Non-JSON or unrecognized 413 falls back cleanly without leaking body.
 await assert.rejects(getGatewayJson(local,'models','fixture-key',async()=>new Response('PRIVATE body',{status:413})),e=>{
  assert.ok(e instanceof GatewayError);
  assert.equal(e.status,413);
  assert.equal(e.serviceCode,undefined);
  assert.equal(e.message,'OmniRoute request failed (HTTP 413)');
  return true;
 });
});

test('HTTP 415 media type and content encoding envelopes surface clean non-leaking diagnostics',async()=>{
 for(const [status,payload,serviceCode,pattern] of [
  [415,{error:{code:'unsupported_media_type',message:'PRIVATE content type'}},'unsupported_media_type',/unsupported_media_type.*HTTP 415/],
  [415,{error:'PRIVATE',code:'unsupported_media_type'},'unsupported_media_type',/unsupported_media_type.*HTTP 415/],
  [415,{error:{code:'unsupported_content_encoding',message:'PRIVATE encoding'}},'unsupported_content_encoding',/unsupported_content_encoding.*HTTP 415/],
  [415,{error:{code:'invalid_content_encoding',message:'PRIVATE malformed'}},'invalid_content_encoding',/invalid_content_encoding.*HTTP 415/],
  [400,{error:{code:'invalid_content_encoding',message:'PRIVATE malformed'}},'invalid_content_encoding',/invalid_content_encoding.*HTTP 400/],
 ] as const){
  await assert.rejects(requestOperation(local,'fixture-key',async()=>Response.json(payload,{status}),
   'chat/completions',{method:'POST',body:{model:'cx/gpt',messages:[{role:'user',content:'hi'}]}}),e=>{
   assert.ok(e instanceof GatewayError);
   assert.equal(e.status,status);
   assert.equal(e.serviceCode,serviceCode);
   assert.match(e.message,pattern);
   assert.equal(classifyGatewayError(e),'invalid');
   assert.doesNotMatch(String(e)+JSON.stringify(e),/PRIVATE/);
   return true;
  });
 }
 await assert.rejects(getGatewayJson(local,'models','fixture-key',async()=>Response.json({error:{code:'unknown_415',message:'PRIVATE'}},{status:415})),e=>{
  assert.ok(e instanceof GatewayError);
  assert.equal(e.status,415);
  assert.equal(e.serviceCode,undefined);
  assert.equal(e.message,'OmniRoute request failed (HTTP 415)');
  return true;
 });
});

test('HTTP 503 chat_admission_busy surfaces structured error and respects bounded Retry-After',async()=>{
 await assert.rejects(requestOperation(local,'fixture-key',async()=>Response.json(
  {error:{code:'chat_admission_busy',message:'PRIVATE admission queue full'}},
  {status:503,headers:{'retry-after':'15'}}),
  'chat/completions',{method:'POST',body:{model:'cx/gpt',messages:[{role:'user',content:'hi'}]}}),e=>{
  assert.ok(e instanceof GatewayError);
  assert.equal(e.status,503);
  assert.equal(e.serviceCode,'chat_admission_busy');
  assert.equal(e.retryAfterSeconds,15);
  assert.match(e.message,/chat_admission_busy, HTTP 503.*Retry after 15s\./);
  assert.equal(classifyGatewayError(e),'unreachable');
  assert.doesNotMatch(String(e)+JSON.stringify(e),/PRIVATE/);
  return true;
 });
 for(const headers of [{},{'retry-after':'0'},{'retry-after':'PRIVATE'}] as Record<string,string>[]){
  await assert.rejects(getGatewayJson(local,'models','fixture-key',async()=>Response.json(
   {error:{code:'chat_admission_busy',message:'PRIVATE busy'}},
   {status:503,headers})),e=>{
   assert.ok(e instanceof GatewayError);
   assert.equal(e.status,503);
   assert.equal(e.serviceCode,'chat_admission_busy');
   assert.equal(e.retryAfterSeconds,undefined);
   assert.match(e.message,/chat_admission_busy, HTTP 503/);
   assert.doesNotMatch(e.message,/Retry after|PRIVATE/);
   return true;
  });
 }
});

test('HTTP 403 blocked_by_key_policy, HTTP 503 no_eligible_targets, and HTTP 400/404 client_version_unsupported preserve serviceCode and Retry-After',async()=>{
 // 1. Specialty 403 blocked_by_key_policy
 for(const [reason,detail] of [
  ['connection_allowlist','blocked_by_key_policy: connection_allowlist'],
  ['quota_scope','blocked_by_key_policy: quota_scope'],
  ['model_not_allowed','blocked_by_key_policy'],
  ['PRIVATE detail','blocked_by_key_policy'],
 ]){
  await assert.rejects(requestOperation(local,'fixture-key',async()=>Response.json(
   {error:{type:'permission_error',code:'blocked_by_key_policy',reason,message:'PRIVATE pool detail'}},
   {status:403}),'voices',{method:'GET'}),e=>{
   assert.ok(e instanceof SpecialtyPermissionError);
   assert.equal(e.status,403);
   assert.equal(e.serviceCode,'blocked_by_key_policy');
   assert.equal(e.reason,reason==='PRIVATE detail'?undefined:reason);
   assert.equal(classifyGatewayError(e),'unauthorized');
   assert.match(e.message,/upstream gateway/i);
   assert.ok(e.message.includes(`(${detail}, HTTP 403)`),e.message);
   assert.doesNotMatch(String(e)+JSON.stringify(e),/PRIVATE/);
   return true;
  });
 }
 // 2. General GatewayError 403 blocked_by_key_policy
 await assert.rejects(getGatewayJson(local,'models','fixture-key',async()=>Response.json(
  {error:{code:'blocked_by_key_policy',reason:'quota_scope',message:'PRIVATE scope detail'}},
  {status:403})),e=>{
  assert.ok(e instanceof GatewayError);
  assert.equal(e.status,403);
  assert.equal(e.serviceCode,'blocked_by_key_policy');
  assert.equal(e.reason,'quota_scope');
  assert.equal(classifyGatewayError(e),'unauthorized');
  assert.match(e.message,/upstream gateway/i);
  assert.match(e.message,/blocked_by_key_policy: quota_scope, HTTP 403/i);
  assert.doesNotMatch(String(e)+JSON.stringify(e),/PRIVATE/);
  return true;
 });
 // 3. HTTP 503 no_eligible_targets with Retry-After
 await assert.rejects(requestOperation(local,'fixture-key',async()=>Response.json(
  {error:{code:'no_eligible_targets',message:'PRIVATE empty auto pool'}},
  {status:503,headers:{'retry-after':'22'}}),
  'chat/completions',{method:'POST',body:{model:'auto/coding',messages:[{role:'user',content:'hi'}]}}),e=>{
  assert.ok(e instanceof GatewayError);
  assert.equal(e.status,503);
  assert.equal(e.serviceCode,'no_eligible_targets');
  assert.equal(e.retryAfterSeconds,22);
  assert.equal(classifyGatewayError(e),'unreachable');
  assert.match(e.message,/no_eligible_targets, HTTP 503.*Retry after 22s\./);
  assert.doesNotMatch(String(e)+JSON.stringify(e),/PRIVATE/);
  return true;
 });
 // 4. HTTP 400 and 404 client_version_unsupported
 for(const status of [400,404] as const){
  await assert.rejects(requestOperation(local,'fixture-key',async()=>Response.json(
   {error:{code:'client_version_unsupported',message:'PRIVATE codex version'}},
   {status}),'chat/completions',{method:'POST',body:{model:'cx/gpt-6.3-astra',messages:[{role:'user',content:'hi'}]}}),e=>{
   assert.ok(e instanceof GatewayError);
   assert.equal(e.status,status);
   assert.equal(e.serviceCode,'client_version_unsupported');
   assert.equal(classifyGatewayError(e),'invalid');
   assert.match(e.message,new RegExp(`client_version_unsupported, HTTP ${status}`));
   assert.doesNotMatch(String(e)+JSON.stringify(e),/PRIVATE/);
   return true;
  });
 }
});

test('an empty auto pool never recommends replay against a gateway veto or malformed delay',async()=>{
 for(const headers of [{'retry-after':'61','x-should-retry':'false'},{'x-should-retry':'false'},{'retry-after':'-1'},{}]){
  let requests=0;
  await assert.rejects(requestOperation(local,'fixture-key',async()=>{
   requests++;
   return Response.json({error:{code:'no_eligible_targets',message:'PRIVATE pool'}},{status:503,headers});
  },'chat/completions',{method:'POST',body:{model:'auto',messages:[{role:'user',content:'hi'}]}}),e=>{
   assert.ok(e instanceof GatewayError);
   assert.equal(e.serviceCode,'no_eligible_targets');
   assert.equal(e.retryAfterSeconds,undefined);
   assert.doesNotMatch(e.message,/Retry after|PRIVATE/i);
   if(headers['x-should-retry'])assert.match(e.message,/do not retry/i);
   return true;
  });
  assert.equal(requests,1);
 }
});

test('resilience reset is POST-only, opted in and always scoped to a provider',async()=>{
 const path='api/resilience/reset';
 const optedIn=readConfig({OMNIROUTE_BASE_URL:'https://example.test/prefix/v1',OMNIROUTE_MANAGEMENT_API:'true'});
 const calls:unknown[]=[];
 const send:typeof fetch=async(url,init)=>{
  calls.push([String(url),init?.method,JSON.parse(String(init?.body))]);
  return Response.json({ok:true,resetCount:0,message:'Reset 0 circuit breaker(s) and model lockouts'});
 };
 const post=(body:unknown)=>requestOperation(optedIn,'fixture-key',send,path,{method:'POST',body});
 await assert.rejects(requestOperation(config,'fixture-key',send,path,{method:'POST',body:{provider:'codex'}}),
  {code:'config',message:/management API is disabled/});
 for(const body of [undefined,null,[],{}, {model:'model-a'},{provider:' '},{provider:7},{provider:'codex',extra:'x'},
  {provider:'codex',connectionId:null},{provider:'codex',model:false},{provider:'codex',model:undefined},
  {provider:'x'.repeat(1024)},{provider:'codex',connectionId:'x'.repeat(1024)},{provider:'codex',model:'x'.repeat(1024)},
  Object.create({provider:'codex'}),{provider:'codex',toJSON:()=>({})}]){
  await assert.rejects(post(body),{code:'config'});
 }
 for(const method of ['GET','DELETE','PATCH'] as const){
  await assert.rejects(requestOperation(optedIn,'fixture-key',send,path,method==='PATCH'?{method,body:{provider:'codex'}}:{method}),{code:'config'});
 }
 await assert.rejects(requestOperation(optedIn,'fixture-key',send,path,{method:'POST',body:{provider:'codex'},query:{provider:'other'}}),{code:'config'});
 assert.deepEqual(calls,[]);
 await post({provider:'codex'});
 await post({provider:'codex',connectionId:'conn_1',model:'vendor/model:small'});
 assert.deepEqual(calls,[
  ['https://example.test/prefix/api/resilience/reset','POST',{provider:'codex'}],
  ['https://example.test/prefix/api/resilience/reset','POST',{provider:'codex',connectionId:'conn_1',model:'vendor/model:small'}],
 ]);
});

test('upstream 403 refusals on search and web/fetch stay distinct from OmniRoute key-permission errors',async()=>{
 for(const [path,body,envelope] of [
  ['search',{query:'test',max_results:5},{error:{code:'upstream_error',message:'PRIVATE url_not_allowed'}}],
  ['web/fetch',{url:'https://example.com/',format:'markdown'},{error:{type:'web_fetch_error',message:'PRIVATE url_not_allowed'}}],
 ] as const){
  await assert.rejects(requestOperation(local,'fixture-key',async()=>Response.json(envelope,{status:403}),path,{method:'POST',body}),e=>{
   assert.ok(e instanceof GatewayError);
   assert.equal(e instanceof SpecialtyPermissionError,false);
   assert.equal(e.status,403);
   assert.equal(e.serviceCode,'upstream_error');
   assert.equal(classifyGatewayError(e),'invalid');
   assert.match(e.message,/Upstream provider refused this request \(HTTP 403\)/i);
   assert.doesNotMatch(e.message,/key allows the model or combo|PRIVATE/i);
   return true;
  });
 }
 for(const [code,pattern] of [
  ['permission_denied',/OmniRoute denied this operation \(HTTP 403\).*model or combo/i],
  ['blocked_by_key_policy',/blocked_by_key_policy, HTTP 403/i],
 ] as const){
  await assert.rejects(requestOperation(local,'fixture-key',async()=>Response.json(
   {error:{code,message:'PRIVATE policy detail'}},{status:403}),'search',{method:'POST',body:{query:'test',max_results:5}}),e=>{
   assert.ok(e instanceof SpecialtyPermissionError);
   assert.equal(e.status,403);
   assert.equal(e.serviceCode,code);
   assert.equal(classifyGatewayError(e),'unauthorized');
   assert.match(e.message,pattern);
   assert.doesNotMatch(e.message,/PRIVATE/);
   return true;
  });
 }
});

test('JSON gateway requests reject forced text/event-stream responses with a streaming-policy error while parsing application/json normally',async()=>{
 await assert.rejects(
  requestOperation(local,'fixture-key',async()=>new Response('data: {"id":"chatcmpl-1"}\n\n',{status:200,headers:{'content-type':'text/event-stream; charset=utf-8'}}),
   'chat/completions',{method:'POST',body:{model:'openai/gpt-6-luna',stream:false,messages:[{role:'user',content:'hi'}]}}),
  e=>e instanceof GatewayError && e.code==='invalid-json' && /forced streaming.*OMNIROUTE_STREAMING_POLICY/i.test(e.message),
 );
 const ok=await requestOperation(local,'fixture-key',async()=>Response.json({id:'chatcmpl-2'}),
  'chat/completions',{method:'POST',body:{model:'openai/gpt-6-luna',stream:false,messages:[{role:'user',content:'hi'}]}});
 assert.deepEqual(ok,{id:'chatcmpl-2'});
});

test('management GET api/reports/sessions enforces opt-in and validates query parameters',async()=>{
 const optedIn={...local,managementApi:true};
 await assert.rejects(requestOperation(local,'fixture-key',async()=>Response.json({sessions:[],total:0}),'api/reports/sessions'),
  {code:'config',message:/management API is disabled/});
 const rejectQuery=(query:Record<string,string>)=>assert.rejects(
  requestOperation(optedIn,'fixture-key',async()=>{throw new Error('must not dispatch');},'api/reports/sessions',{query}),
  {code:'config'},JSON.stringify(query));
 const badQueries:Record<string,string>[]=[
  {sort:'bogus'},{order:'up'},{outcome:'maybe'},{limit:'0'},{limit:'101'},{offset:'-1'},{tzOffset:'900'},
  {from:'2026-12-30T12:00:00Z',to:'2026-12-30T11:00:00Z'},{unknown:'1'},{search:'x'.repeat(201)},
 ];
 for(const query of badQueries)await rejectQuery(query);
 for(const key of ['from','to'])for(const value of ['not-a-date','2026-12-01','2026-12-01T00:00:00','2026-12-01T00:00:00+0530','2026-12-01T25:00:00Z']){
  await rejectQuery({[key]:value});
 }
 const from='2026-12-01T00:00:00+02:00',to='2026-12-01T00:00:00Z',search='x'.repeat(200);
 let seenUrl='';
 const data=await requestOperation(optedIn,'fixture-key',async(url)=>{seenUrl=String(url);return Response.json({sessions:[],total:0});},
  'api/reports/sessions',{query:{sort:'cost',order:'desc',limit:'25',outcome:'success',provider:'claude',from,to,search}});
 assert.deepEqual(data,{sessions:[],total:0});
 const url=new URL(seenUrl);
 assert.match(url.pathname,/\/api\/reports\/sessions$/);
 assert.deepEqual(Object.fromEntries(url.searchParams),{sort:'cost',order:'desc',limit:'25',outcome:'success',provider:'claude',from,to,search});
});

test('policyErrors maps HTTP 503 budget_unavailable without misclassifying other statuses or bare 503s',async()=>{
 await assert.rejects(
  requestOperation(local,'fixture-key',async()=>Response.json({error:{code:'budget_unavailable'}},{status:503}),'batches'),
  e=>e instanceof GatewayError && e.status===503 && e.policyCode==='budget_unavailable' &&
   e.message==='OmniRoute budget rules temporarily unavailable (HTTP 503)',
 );
 await assert.rejects(
  requestOperation(local,'fixture-key',async()=>Response.json({error:{code:'budget_unavailable'}},{status:400}),'batches'),
  e=>e instanceof GatewayError && e.status===400 && e.policyCode===undefined,
 );
 await assert.rejects(
  requestOperation(local,'fixture-key',async()=>Response.json({error:{message:'down'}},{status:503}),'batches'),
  e=>e instanceof GatewayError && e.status===503 && e.policyCode===undefined,
 );
});
