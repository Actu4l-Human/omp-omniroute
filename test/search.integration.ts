import {afterAll,beforeAll,expect,test} from 'bun:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {AuthStorage,type FetchImpl,type Model} from '@oh-my-pi/pi-ai';
import type {ExtensionAPI,ProviderConfig} from '@oh-my-pi/pi-coding-agent';
import {ModelRegistry} from '@oh-my-pi/pi-coding-agent/config/model-registry';
import {roleCandidatePool} from '@oh-my-pi/pi-coding-agent/config/model-roles';
import {Settings} from '@oh-my-pi/pi-coding-agent/config/settings';
import {runSearchQuery} from '@oh-my-pi/pi-coding-agent/web/search';
import {readConfig} from '../src/catalog.ts';
import {registerOmniRouteProvider} from '../src/registration.ts';

const settings=Settings.isolated({modelRoles:{web:'omniroute/fixture-chat'},'retry.fallbackChains':{web:[]},'models.offline':true});
let server:Bun.Server<undefined>,root:string,auth:AuthStorage,registry:ModelRegistry,chat:Model;
const requests:{path:string;method:string;authorization:string|null;body:unknown;override:string|null}[]=[];
const invalidSources=[null,{url:'javascript:alert(1)'},{url:'file:///tmp/data'},{url:'https://user:password@example.test/'},{url:'not a URL'}];
beforeAll(async()=>{
  root=await mkdtemp(join(tmpdir(),'omp-search-'));
  server=Bun.serve({port:0,hostname:'127.0.0.1',async fetch(request){
    const path=new URL(request.url).pathname,authorization=request.headers.get('authorization');
    if(path==='/proxy/v1/models' && request.method==='GET' && authorization==='Bearer fixture-discovery'){
      return Response.json({data:[{id:'fixture-chat',type:'chat'},{id:'fixture-embedding',type:'embedding'}]});
    }
    const body=await request.json() as {query:string};
    requests.push({path,method:request.method,authorization,body,override:request.headers.get('x-fixture')});
    if(path!=='/proxy/v1/search' || authorization!=='Bearer fixture-session')return new Response('wrong route',{status:401});
    if(body.query==='unavailable')return Response.json({error:{message:'private-upstream-error'}},{status:503});
    if(body.query==='no sources')return Response.json({results:invalidSources,errors:[{message:'private-upstream-error'}],answer:{text:'private-answer'}});
    return Response.json({id:'search-fixture',provider:'brave-search',query:body.query,results:[
      ...invalidSources,
      {url:'https://docs.example.test/news',title:'Release\u001b',snippet:'First release',published_at:'2026-01-05T10:00:00Z',provider_raw:{debug:'private-upstream-error'}},
      {url:'http://example.test/more',title:'More'},
      {url:'https://example.test/extra',title:'Extra'},
    ],usage:{queries_used:2,llm_tokens:17,search_cost_usd:0.005},errors:[]});
  }});
  const env={OMNIROUTE_WEB_SEARCH:'true',OMNIROUTE_BASE_URL:`http://127.0.0.1:${server.port}/proxy/v1`,OMNIROUTE_API_KEY:'fixture-discovery'};
  auth=await AuthStorage.create(':memory:');
  registry=new ModelRegistry(auth,join(root,'models.yml'),{
    settings,ignoreLocalModelConfig:true,cacheDbPath:join(root,'models.db'),
    fetch:async()=>{throw new Error('Unexpected registry network request');},
  });
  const pi={registerProvider:(name:string,config:ProviderConfig)=>registry.registerProvider(name,{...config,apiKey:env.OMNIROUTE_API_KEY},root)};
  await registerOmniRouteProvider(pi as unknown as ExtensionAPI,readConfig(env),fetch,env);
  await registry.refreshRuntimeProviders('online');
  const selected=registry.find('omniroute','fixture-chat');
  assert.ok(selected);chat=selected;
  auth.keys.setRuntime('omniroute','fixture-session');
},10000);
afterAll(async()=>{
  server?.stop(true);registry?.clearSourceRegistrations(root);auth?.close();
  if(root)await rm(root,{recursive:true,force:true});
});

function context(){
  return {authStorage:auth,modelRegistry:registry,settings,sessionId:'search-session',sessionModel:chat};
}

test('the native web role admits only OmniRoute chat rows and searches through the selected gateway credential',async()=>{
  const eligible=roleCandidatePool('web',settings,registry).filter(model=>model.provider==='omniroute');
  expect(eligible.map(model=>model.id)).toEqual(['fixture-chat']);
  const query='"first release" site:example.test';
  const {details,content}=await runSearchQuery({query,limit:2,recency:'week'},context());
  expect(details.error).toBeUndefined();
  expect(requests.at(-1)).toEqual({path:'/proxy/v1/search',method:'POST',authorization:'Bearer fixture-session',override:null,
    body:{query,max_results:2,time_range:'week'}});
  expect(details.response).toMatchObject({provider:'omniroute',model:'brave-search',usage:{searchRequests:2,totalTokens:17}});
  expect(details.response.sources).toEqual([
    {url:'https://docs.example.test/news',title:'Release',snippet:'First release',publishedDate:'2026-01-05T10:00:00Z'},
    {url:'http://example.test/more',title:'More'},
  ]);
  expect(content[0].text).toContain('First release');
  expect(JSON.stringify(details)).not.toContain('private-upstream-error');
});

test('a per-call fetch and num_search_results override the defaults without selecting a chat backend',async()=>{
  const search=registry.getProviderWebSearch('omniroute');assert.ok(search);
  const fetchOverride:FetchImpl=async(input,init)=>{
    assert.equal(new URL(input instanceof Request?input.url:String(input)).origin,`http://127.0.0.1:${server.port}`);
    const headers=new Headers(init?.headers);headers.set('x-fixture','override');
    return fetch(input,{...init,headers});
  };
  const result=await search({...context(),model:chat,systemPrompt:'not sent',query:'overrides',limit:9,numSearchResults:1,fetch:fetchOverride});
  expect(requests.at(-1)).toMatchObject({override:'override',body:{query:'overrides',max_results:1}});
  expect(result.sources.map(source=>source.title)).toEqual(['Release']);
  await runSearchQuery({query:'upper bound',num_search_results:999,recency:'year'},context());
  expect(requests.at(-1)?.body).toEqual({query:'upper bound',max_results:100,time_range:'year'});
});

for(const [query,reason] of [['unavailable',/503/],['no sources',/no .*sources/i]] as const){
  test(`native search reports ${query} without leaking upstream text or retrying`,async()=>{
    const before=requests.length;
    const result=await runSearchQuery({query},context());
    expect(requests.length-before).toBe(1);
    expect(result.details.error).toMatch(reason);
    expect(JSON.stringify(result)).not.toMatch(/private-|fixture-session/);
  });
}

test('a cancelled search or invalid query never submits a gateway request',async()=>{
  const before=requests.length;
  await assert.rejects(runSearchQuery({query:'cancelled'},{...context(),signal:AbortSignal.abort()}),{name:'ToolAbortError'});
  const {details}=await runSearchQuery({query:'a'.repeat(501)},context());
  expect(details.error).toContain('500');
  expect(requests.length).toBe(before);
});
