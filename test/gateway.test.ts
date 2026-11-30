import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readConfig } from '../src/catalog.ts';
import { getGatewayJson, gatewayUrl, classifyGatewayError, GatewayError } from '../src/gateway.ts';
const config=readConfig({OMNIROUTE_BASE_URL:'https://example.test/prefix/v1'});
test('derived endpoints preserve proxy prefix and refuse arbitrary destinations',()=>{
 assert.equal(gatewayUrl(config,'usage'),'https://example.test/prefix/api/usage/om-usage?format=json');
 assert.equal(gatewayUrl(config,'meStatus'),'https://example.test/prefix/v1/me/status');
 assert.equal(gatewayUrl(config,'sessions'),'https://example.test/prefix/v1/me/sessions');
 assert.throws(()=>gatewayUrl(config,'sessions','/../../admin'),/Invalid OmniRoute session id/);
 for(const suffix of ['/..','/.','/%2e%2e'])assert.throws(()=>gatewayUrl(config,'sessions',suffix),/Invalid OmniRoute session id/);
 assert.equal(gatewayUrl(config,'sessions','/key%3Aabc'),'https://example.test/prefix/v1/me/sessions/key%3Aabc');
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
test('already cancelled requests do not send credentials',async()=>{
 let sent=false;await assert.rejects(getGatewayJson(config,'models','secret',(async()=>{sent=true;return Response.json({data:[]});}) as typeof fetch,AbortSignal.abort()),/cancelled/);assert.equal(sent,false);
});
test('streamed oversized bodies are bounded without content-length',async()=>{
 await assert.rejects(getGatewayJson(config,'models','secret',(async()=>new Response(new Uint8Array(5*1024*1024+1))) as typeof fetch),/too large/);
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
