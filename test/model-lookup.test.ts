import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mapCatalog,readConfig} from '../src/catalog.ts';
import {absentReport,fetchModelPresence,lookupId,type ModelPresence} from '../src/model-lookup.ts';

const config=readConfig({OMNIROUTE_BASE_URL:'https://example.test/team/v1'});
const key='fixture-effective',envKey='fixture-environment';

test('lookup IDs match the exact-model route, including its segment and total bounds',()=>{
  for(const id of ['cx/gpt-6.2','openai/gpt-5.4','case/Exact:high','a@b','m(1)','query','health/x',
    'a/b/c/d/e/f','a'.repeat(200),`${'x'.repeat(200)}/${'x'.repeat(200)}/${'x'.repeat(110)}`]){
    assert.equal(lookupId(id,[key,envKey]),true,id);
  }
  for(const id of ['health','','/x','x/','a//b','a/./b','a/../b','.x','a b','a%2f','a?b','a#b','x\n',
    'a/b/c/d/e/f/g','x'.repeat(201),`${'x'.repeat(200)}/${'x'.repeat(200)}/${'x'.repeat(111)}`,`cw/${key}`,`cw/${envKey}`]){
    assert.equal(lookupId(id,[key,envKey]),false,JSON.stringify(id));
  }
});

test('exact lookup sends one scoped GET with literal model segments and reports canonical case',async()=>{
  const requests:Request[]=[];
  const inject:typeof fetch=async(input,init)=>{
    requests.push(new Request(input,init));
    return Response.json({id:'cw/New-Model',object:'model',owned_by:'cw',other:'private metadata'});
  };
  for(const [id,exact] of [['cw/New-Model',true],['cw/new-model',false]] as const){
    assert.deepEqual(await fetchModelPresence(config,key,id,inject,envKey),{state:'visible',id:'cw/New-Model',exact});
  }
  assert.deepEqual(requests.map(r=>[r.method,r.url,r.headers.get('authorization'),r.body,r.redirect]),[
    ['GET','https://example.test/team/v1/models/cw/New-Model',`Bearer ${key}`,null,'error'],
    ['GET','https://example.test/team/v1/models/cw/new-model',`Bearer ${key}`,null,'error'],
  ]);
});

test('only the exact 404 protocol code proves invisibility; other answers keep lookup inconclusive',async()=>{
  const rejection={error:{code:'model_not_found',type:'invalid_request_error',message:'untrusted detail'}};
  const cases: readonly [string,()=>Response,ModelPresence][]=[
    ['typed 404',()=>Response.json(rejection,{status:404}),{state:'not-visible'}],
    ['typed 400',()=>Response.json(rejection,{status:400}),{state:'unavailable',reason:'invalid'}],
    ['generic JSON 404',()=>Response.json({error:{message:'missing'}},{status:404}),{state:'unavailable',reason:'unsupported'}],
    ['HTML 404',()=>new Response('<html>',{status:404}),{state:'unavailable',reason:'unsupported'}],
    ['HTML 200',()=>new Response('<html>'),{state:'unavailable',reason:'unsupported'}],
    ['401',()=>Response.json({}, {status:401}),{state:'unavailable',reason:'unauthorized'}],
    ['403',()=>Response.json({}, {status:403}),{state:'unavailable',reason:'unauthorized'}],
    ['429',()=>Response.json({}, {status:429}),{state:'unavailable',reason:'unreachable'}],
    ['503',()=>Response.json({}, {status:503}),{state:'unavailable',reason:'unreachable'}],
    ['list',()=>Response.json({object:'list',id:'cw/new-model'}),{state:'unavailable',reason:'invalid'}],
    ['missing ID',()=>Response.json({object:'model'}),{state:'unavailable',reason:'invalid'}],
    ['unsafe ID',()=>Response.json({object:'model',id:'cw/unsafe\u001b'}),{state:'unavailable',reason:'invalid'}],
    ['different model ID',()=>Response.json({object:'model',id:'gh/mai-code-2-flash'}),{state:'unavailable',reason:'invalid'}],
    ['hidden model ID',()=>Response.json({object:'model',id:'cw/new-model',supported_in_api:false}),{state:'unavailable',reason:'invalid'}],
    ['explicitly unlisted model',()=>Response.json({object:'model',id:'cw/new-model',visibility:'hide'}),{state:'unavailable',reason:'invalid'}],
    ['path supplied as canonical ID',()=>Response.json({object:'model',id:'cw/../new-model'}),{state:'unavailable',reason:'invalid'}],
    ['effective key echo',()=>Response.json({object:'model',id:`cw/${key}`}),{state:'unavailable',reason:'invalid'}],
    ['environment key echo',()=>Response.json({object:'model',id:`cw/${envKey}`}),{state:'unavailable',reason:'invalid'}],
    ['oversized row',()=>Response.json({id:'cw/new-model',description:'x'.repeat(256*1024)}),{state:'unavailable',reason:'invalid'}],
  ];
  for(const [label,respond,want] of cases){
    let calls=0;
    assert.deepEqual(await fetchModelPresence(config,key,'cw/new-model',async()=>{calls++;return respond();},envKey),want,label);
    assert.equal(calls,1,label);
  }
  let calls=0;
  assert.deepEqual(await fetchModelPresence(config,key,'cw/new-model',async()=>{
    calls++;throw new Error('private network failure');
  }),{state:'unavailable',reason:'unreachable'});
  assert.equal(calls,1);
});

test('unsafe IDs never reach transport and a cancelled safe lookup propagates cancellation',async()=>{
  let calls=0;
  const inject:typeof fetch=async()=>{calls++;return Response.json({id:'unexpected'});};
  for(const id of ['health','a/../b','a/b/c/d/e/f/g','x'.repeat(201),`cw/${key}`,`cw/${envKey}`]){
    assert.deepEqual(await fetchModelPresence(config,key,id,inject,envKey),{state:'unchecked',reason:'unsafe-id'});
  }
  const abort=new AbortController();abort.abort();
  await assert.rejects(fetchModelPresence(config,key,'cw/new-model',inject,envKey,abort.signal),{code:'cancelled'});
  assert.equal(calls,0);
});

test('absent reports distinguish cached catalog misses from gateway visibility without echoing unsafe input',()=>{
  const catalog=mapCatalog({data:[{id:'cw/New-Model',owned_by:'cw'}]},config);
  const missing='No matching model in the cached catalog.';
  const report=(presence:ModelPresence,ownsCatalog=true,id='cw/new-model')=>absentReport(id,presence,catalog,ownsCatalog,missing);
  const exact=report({state:'visible',id:'cw/new-model',exact:true},false);
  assert.equal(exact.gateway,'visible');
  assert.equal(exact.localCatalog,'absent');
  assert.equal(exact.selector,'omniroute/cw/new-model');
  assert.match(String(exact.message),/did not include it.*different credential/);
  assert.match(String(exact.guidance),/status refresh/);

  const canonical=report({state:'visible',id:'cw/New-Model',exact:false});
  assert.equal(canonical.gateway,'visible-other-case');
  assert.equal(canonical.canonicalId,'cw/New-Model');
  assert.equal(canonical.guidance,'/omniroute model cw/New-Model');
  const unknownCase=report({state:'visible',id:'CW/new-model',exact:false});
  assert.match(String(unknownCase.guidance),/status refresh/);

  const invisible=report({state:'not-visible'});
  assert.equal(invisible.gateway,'not-visible');
  assert.match(String(invisible.message),/not visible to the current API key/);
  const unsafe=report({state:'unchecked',reason:'unsafe-id'},true,`cw/${key}`);
  assert.equal(unsafe.gateway,'unchecked');
  assert.equal(Object.hasOwn(unsafe,'selector'),false);
  assert.doesNotMatch(JSON.stringify(unsafe),/fixture-effective/);
  assert.match(String(unsafe.message),/gateway was not asked/);
  const noKey=report({state:'unchecked',reason:'no-credential'});
  assert.equal(noKey.gateway,'unchecked');
  assert.match(String(noKey.message),/could not resolve an OmniRoute credential/);
  for(const [reason,explanation] of [
    ['unauthorized',/rejected the credentials/],['unreachable',/unreachable, timed out/],
    ['unsupported',/no exact-model lookup route/],['invalid',/not a model row/],
  ] as const){
    const inconclusive=report({state:'unavailable',reason});
    assert.equal(inconclusive.gateway,'unchecked');
    assert.match(String(inconclusive.message),explanation);
    assert.ok(String(inconclusive.message).endsWith(missing));
  }
});
