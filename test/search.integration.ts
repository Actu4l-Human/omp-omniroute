import {afterAll,afterEach,beforeAll,beforeEach,expect,test} from 'bun:test';
import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {basename,join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {AuthStorage,type FetchImpl,type Model} from '@oh-my-pi/pi-ai';
import {closeModelCache} from '@oh-my-pi/pi-catalog/model-cache';
import type {ExtensionAPI,ProviderConfig} from '@oh-my-pi/pi-coding-agent';
import {ModelRegistry} from '@oh-my-pi/pi-coding-agent/config/model-registry';
import {roleCandidatePool} from '@oh-my-pi/pi-coding-agent/config/model-roles';
import {cfgDisabledProviders} from '@oh-my-pi/pi-coding-agent/config/model-settings';
import {Settings} from '@oh-my-pi/pi-coding-agent/config/settings';
import {SessionManager} from '@oh-my-pi/pi-coding-agent/session/session-manager';
import type {MainThreadLink} from '@oh-my-pi/pi-coding-agent/thread/protocol';
import {type RpcFrame,RpcLink} from '@oh-my-pi/pi-coding-agent/thread/rpc';
import {authService} from '@oh-my-pi/pi-coding-agent/thread/services/auth';
import {settingsThreadService} from '@oh-my-pi/pi-coding-agent/thread/services/settings';
import {runSearchQuery} from '@oh-my-pi/pi-coding-agent/web/search';
import {parseSearchQuery} from '@oh-my-pi/pi-coding-agent/web/search/query';
import type {SearchResultDetails} from '@oh-my-pi/pi-coding-agent/web/search/types';
import {__saveDirsForTests,setAgentDir} from '@oh-my-pi/pi-utils';
import {readConfig} from '../src/catalog.ts';
import {registerOmniRouteProvider} from '../src/registration.ts';
import type {Operation,OperationReport} from '../src/operations.ts';
import {SearchMetrics,searchCommands,webSearchConfig} from '../src/web-search.ts';

const webRole={modelRoles:{web:'omniroute/fixture-chat'},'retry.fallbackChains':{web:[]}};
let settings:Settings;
let server:Bun.Server<undefined>,root:string,auth:AuthStorage,registry:ModelRegistry,chat:Model;
let restoreDirs:()=>void,discoveryRequests=0,cooldownId:string;
const requests:{path:string;method:string;authorization:string|null;body:unknown;override:string|null}[]=[];
const invalidSources=[null,{url:'javascript:alert(1)'},{url:'file:///tmp/data'},{url:'https://user:password@example.test/'},{url:'not a URL'}];
const effectiveKey='fixture-session',launchKey='fixture-discovery',alternateKey='fixture-rotated';
// The date and snippet limits cut through the key if clipping happens before redaction.
const reflected={provider:launchKey,usage:{queries_used:2,llm_tokens:17},results:[
  {url:`https://docs.example.test/${effectiveKey}`,title:'Effective key in a destination'},
  {url:`https://docs.example.test/?token=${launchKey}`,title:'Launch key in a destination'},
  {url:'https://docs.example.test/?token=fixture%2Dsession',title:'Encoded key in a destination'},
  {url:'https://docs.example.test/title',title:`Token ${effectiveKey} in a title`,snippet:'The title is redacted, not the source'},
  {url:'https://docs.example.test/controls',title:'Token fix\u202eture-session with a removed control',snippet:'Bearer fi\u0085xture-session redacted'},
  {url:'https://docs.example.test/date',title:'Dated',published_at:'d'.repeat(54)+launchKey},
  {url:'https://docs.example.test/clip',title:'Clip boundary',snippet:'s'.repeat(1014)+effectiveKey},
  {url:'https://docs.example.test/last',title:'Still returned'},
]};
const redactedSources=[
  {url:'https://docs.example.test/title',title:'Token [redacted] in a title',snippet:'The title is redacted, not the source'},
  {url:'https://docs.example.test/controls',title:'Token [redacted] with a removed control',snippet:'Bearer [redacted] redacted'},
  {url:'https://docs.example.test/date',title:'Dated',publishedDate:'d'.repeat(54)+'[redacted]'},
  {url:'https://docs.example.test/clip',title:'Clip boundary',snippet:'s'.repeat(1014)+'[redacted]'},
  {url:'https://docs.example.test/last',title:'Still returned'},
];
beforeAll(()=>{
  server=Bun.serve({port:0,hostname:'127.0.0.1',async fetch(request){
    const path=new URL(request.url).pathname,authorization=request.headers.get('authorization');
    if(path==='/proxy/v1/models' && request.method==='GET'){
      discoveryRequests++;
      if(authorization!=='Bearer fixture-discovery')return new Response('wrong key',{status:401});
      return Response.json({data:[{id:'fixture-chat',type:'chat'},{id:cooldownId,type:'chat'},{id:'fixture-embedding',type:'embedding'}]});
    }
    const body=await request.json() as {query:string};
    requests.push({path,method:request.method,authorization,body,override:request.headers.get('x-fixture')});
     if(path!=='/proxy/v1/search' || ![`Bearer ${effectiveKey}`,`Bearer ${alternateKey}`].includes(authorization??''))return new Response('wrong route',{status:401});
     if(body.query==='unavailable')return Response.json({error:{message:'private-upstream-error'}},{status:503});
     if(body.query==='search grant required')return Response.json({error:{type:'permission_error',code:'permission_denied',
       message:'Model "search" is not allowed for this API key'},upstream_details:{private:'private-model'}},{status:403});
     if(body.query==='upstream geo refusal')return Response.json({error:{type:'upstream_error',code:'upstream_error',
       message:'url_not_allowed: private-geo-detail'}},{status:403});
     if(body.query==='budget denied')return Response.json({error:{code:'budget_pool_exceeded',message:'private-budget'}},{status:400});
     if(body.query==='legacy budget denied')return Response.json({error:{code:'budget_exceeded',message:'private-budget'}},{status:429});
     if(body.query==='unknown policy')return Response.json({error:{code:'private-code',message:'budget_pool_exceeded'}},{status:400});
    if(body.query==='rate limited')return Response.json({error:{message:'private-upstream-error'}},{status:429});
    if(body.query==='reflected')return Response.json({id:'search-fixture',query:body.query,...reflected,errors:[]});
    if(body.query==='reflected only')return Response.json({results:reflected.results.slice(0,3)});
    if(body.query==='keyless backend')return Response.json({provider:'duckduckgo-free',query:body.query,
      results:[{url:'https://example.test/keyless',title:'Gateway fallback'}],usage:{queries_used:1}});
    if(body.query==='no matching results')return Response.json({id:'search-fixture',provider:'deepseek-search',query:body.query,
      results:[],answer:null,usage:{queries_used:1,search_cost_usd:0},cached:false,
      metrics:{response_time_ms:9,upstream_latency_ms:9,total_results_available:0},errors:[]});
    if(body.query==='no sources')return Response.json({results:invalidSources,errors:[{message:'private-upstream-error'}],answer:{text:'private-answer'}});
    if(body.query==='failed without matches')return Response.json({results:[],errors:[{message:'private-upstream-error'}]});
    return Response.json({id:'search-fixture',provider:'brave-search',query:body.query,results:[
      ...invalidSources,
      {url:'https://docs.example.test/news',title:'Release\u001b',snippet:'First release',published_at:'2026-01-05T10:00:00Z',provider_raw:{debug:'private-upstream-error'}},
      {url:'http://example.test/more',title:'More'},
      {url:'https://example.test/extra',title:'Extra'},
    ],usage:{queries_used:2,llm_tokens:17,search_cost_usd:0.005},errors:[]});
  }});
});
afterAll(()=>{server?.stop(true);});

async function openRegistry(activeSettings:Settings,enabled:boolean){
  const env={OMNIROUTE_WEB_SEARCH:String(enabled),OMNIROUTE_BASE_URL:`http://127.0.0.1:${server.port}/proxy/v1`,
    OMNIROUTE_API_KEY:launchKey,OMNIROUTE_TIMEOUT_MS:'2000'};
  auth=await AuthStorage.create(':memory:');
  registry=new ModelRegistry(auth,undefined,{
    settings:activeSettings,ignoreLocalModelConfig:true,
    fetch:async()=>{throw new Error('Unexpected registry network request');},
  });
  const pi={registerProvider:(name:string,config:ProviderConfig)=>registry.registerProvider(name,{...config,apiKey:env.OMNIROUTE_API_KEY},root)};
  await registerOmniRouteProvider(pi as unknown as ExtensionAPI,readConfig(env),fetch,env);
  await registry.refreshRuntimeProviders(enabled?'online':'offline');
  const selected=registry.find('omniroute','fixture-chat');
  assert.ok(selected);chat=selected;
  assert.equal(chat.baseUrl,env.OMNIROUTE_BASE_URL);
  auth.keys.setRuntime('omniroute',effectiveKey);
}

function closeRegistry(){
  registry?.clearSourceRegistrations(root);
  auth?.close();
}

beforeEach(async()=>{
  root=await mkdtemp(join(tmpdir(),'omp-search-'));
  cooldownId=`fixture-cooldown-${basename(root)}`;
  restoreDirs=__saveDirsForTests();
  setAgentDir(root);
  requests.length=0;discoveryRequests=0;
  settings=Settings.isolated({...webRole,'models.offline':true});
  await openRegistry(settings,true);
},10000);
afterEach(async()=>{
  try {closeRegistry();}
  finally {
    try {closeModelCache();}
    finally {restoreDirs();await rm(root,{recursive:true,force:true,maxRetries:3,retryDelay:100});}
  }
});

function context(){
  return {authStorage:auth,modelRegistry:registry,settings,sessionId:'search-session',sessionModel:chat};
}

test('the native web role admits only OmniRoute chat rows and searches through the selected gateway credential',async()=>{
  const eligible=roleCandidatePool('web',settings,registry).filter(model=>model.provider==='omniroute');
  expect(eligible.map(model=>model.id).sort()).toEqual(['fixture-chat',cooldownId]);
  const query='"first release" site:example.test';
  const {details,content}=await runSearchQuery({query,limit:2,recency:'week'},context());
  expect(details.error).toBeUndefined();
  expect(requests.at(-1)).toEqual({path:'/proxy/v1/search',method:'POST',authorization:'Bearer fixture-session',override:null,
    body:{query,max_results:2,time_range:'week',filters:{include_domains:['example.test']}}});
  expect(details.response).toMatchObject({provider:'omniroute',model:'brave-search',usage:{searchRequests:2,totalTokens:17}});
  expect(details.response.sources).toEqual([
    {url:'https://docs.example.test/news',title:'Release',snippet:'First release',publishedDate:'2026-01-05T10:00:00Z'},
    {url:'http://example.test/more',title:'More'},
  ]);
  expect(content[0].text).toContain('First release');
  expect(JSON.stringify(details)).not.toContain('private-upstream-error');
});

test('gateway domain and language filters retain raw syntax and OMP path postfilters',async()=>{
  const query='release site:docs.example.test/news site:example.test -site:excluded.test -site:example.test/extra lang:EN-US';
  const {details}=await runSearchQuery({query},context());
  expect(requests.at(-1)?.body).toEqual({query,max_results:5,language:'en-us',filters:{
    include_domains:['docs.example.test','example.test'],exclude_domains:['excluded.test'],
  }});
  expect(details.response.sources.map(source=>source.title)).toEqual(['Release','More']);
});

test('an oversized any-of include list is omitted, not narrowed to the first twenty domains',async()=>{
  const query=`release ${Array.from({length:20},(_,i)=>`site:x${i}.test`).join(' ')} site:example.test -site:skip.test`;
  const {details}=await runSearchQuery({query},context());
  expect(requests.at(-1)?.body).toEqual({query,max_results:5,filters:{exclude_domains:['skip.test']}});
  expect(details.response.sources.map(source=>source.title)).toEqual(['Release','More','Extra']);
});

test('search stats account for cached and billed results without retaining the query or crossing key scope',async()=>{
  const metrics=new SearchMetrics(),config=readConfig({OMNIROUTE_WEB_SEARCH:'true',OMNIROUTE_BASE_URL:chat.baseUrl});
  const search=webSearchConfig(config,fetch,launchKey,metrics).webSearch!;
  registry.registerProvider('omniroute',{baseUrl:chat.baseUrl,webSearch:search},root);
  const respond=(cached:boolean):FetchImpl=>async()=>Response.json({cached,provider:'brave-search',query:'private-query',
    results:[{url:'https://example.test/result',title:'private-query'}],usage:{queries_used:2,llm_tokens:17,search_cost_usd:0.005,cost_source:'provider_reported'}});
  const usageLedger=SessionManager.inMemory(root);
  try{
    let cached=false;
    registry.registerProvider('omniroute',{baseUrl:chat.baseUrl,webSearch:webSearchConfig(config,async()=>respond(cached)(''),launchKey,metrics).webSearch},root);
    const native=()=>runSearchQuery({query:'private-query'},{...context(),usageLedger});
    const uncached=await native();
    expect(uncached.details.response.usage).toEqual({searchRequests:2,totalTokens:17});
    cached=true;
    const replay=await native();
    expect(replay.details.response.sources[0]?.url).toBe('https://example.test/result');
    expect(replay.details.response.usage).toBeUndefined();
    expect(usageLedger.getEntries().filter(entry=>entry.type==='model_usage')).toEqual([]);
  }finally{await usageLedger.close();}
  registry.registerProvider('omniroute',{baseUrl:chat.baseUrl,webSearch:search},root);
  auth.keys.setRuntime('omniroute',alternateKey);
  await search({...context(),model:chat,query:'alternate-private-query',systemPrompt:'',fetch:respond(true)});
  const stats=searchCommands(metrics)[0];
  const readStats=async(key:string)=>{
    let report:OperationReport|undefined;
    await stats.run({hash:(value:string)=>createHmac('sha256',key).update(JSON.stringify([config.baseUrl,value])).digest('hex'),
      current:()=>true,report:async(value:OperationReport)=>{report=value;}} as Operation,'stats');
    return report;
  };
  const report=await readStats(effectiveKey);
  expect(report?.rows[0]?.cells).toEqual(['2','1','2','17','$0.005','—','0']);
  expect(JSON.stringify(report)).not.toMatch(/private-query|fixture-session|brave-search/);
  expect((await readStats(alternateKey))?.rows[0]?.cells).toEqual(['1','1','—','—','—','—','0']);
  await expect(search({...context(),model:chat,query:'no matching results'})).rejects.toThrow(/found no matching results/i);
  expect((await readStats(alternateKey))?.rows[0]?.cells).toEqual(['2','1','1','—','—','$0','0']);
  const delayed:FetchImpl=async(input,init)=>{
    metrics.clear();
    return respond(false)(input,init);
  };
  await search({...context(),model:chat,query:'in flight at reset',systemPrompt:'',fetch:delayed});
  expect((await readStats(effectiveKey))?.rows).toEqual([]);
  expect((await readStats(alternateKey))?.rows).toEqual([]);
});

test('[PR19] a credentialed web role can return a gateway-selected keyless backend with OMP keyless services off',async()=>{
  const options={...context(),settings:Settings.isolated({...webRole,'models.offline':true,'providers.webKeyless':false})};
  const {details}=await runSearchQuery({query:'keyless backend'},options);
  expect(requests).toEqual([{path:'/proxy/v1/search',method:'POST',authorization:'Bearer fixture-session',override:null,
    body:{query:'keyless backend',max_results:5}}]);
  expect(details.error).toBeUndefined();
  expect(details.response).toMatchObject({provider:'omniroute',model:'duckduckgo-free',
    sources:[{url:'https://example.test/keyless',title:'Gateway fallback'}]});
});

test('[S-14] reflected credentials never reach tool text or structured details on a direct search',async()=>{
  const {details,content}=await runSearchQuery({query:'reflected'},context());
  expect(requests.at(-1)).toMatchObject({path:'/proxy/v1/search',authorization:'Bearer fixture-session',
    body:{query:'reflected',max_results:5}});
  expect(details.error).toBeUndefined();
  expect(details.response).toMatchObject({provider:'omniroute',usage:{searchRequests:2,totalTokens:17}});
  // Unsafe destinations and backend labels are dropped; safe sources keep their order.
  expect(details.response.model).toBeUndefined();
  expect(details.response.sources).toEqual(redactedSources);
  expect(content[0].text).toContain('Token [redacted] in a title');
  expect(JSON.stringify({details,content})).not.toMatch(/fixture-(?:se|di)|fixture%2Dsession/i);
});

test('[S-14] a response of only unsafe destinations fails without echoing one',async()=>{
  const result=await runSearchQuery({query:'reflected only'},context());
  expect(result.details.error).toMatch(/no .*sources/i);
  expect(result.details.response.sources).toEqual([]);
  expect(JSON.stringify(result)).not.toMatch(/private-|fixture-(?:se|di)|fixture%2Dsession/i);
});

test('[S-14] a destination carrying the resolved key is dropped as sent, normalized or percent-encoded',async()=>{
  const search=registry.getProviderWebSearch('omniroute');assert.ok(search);
  const key='fixture/session';
  auth.keys.setRuntime('omniroute',key);
  const respond:FetchImpl=async()=>Response.json({provider:'brave-search',results:[
    {url:'https://docs.example.test/fixture/session/..',title:'Only present before normalization'},
    {url:'https://docs.example.test/fixture/./session',title:'Only present after normalization'},
    {url:'https://docs.example.test/?token=fixture%2Fsession',title:'Percent-encoded'},
    {url:'https://docs.example.test/%zz?token=fixture%2Fsession',title:'Malformed escape beside the key'},
    {url:`https://docs.example.test/?token=${launchKey}`,title:'Launch key'},
    {url:'https://docs.example.test/kept',title:'Kept'},
  ]});
  const result=await search({...context(),model:chat,query:'destinations',fetch:respond});
  expect(result.sources).toEqual([{url:'https://docs.example.test/kept',title:'Kept'}]);
  expect(JSON.stringify(result)).not.toMatch(/fixture|session/);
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

for(const [query,reason] of [
  ['unavailable',/503/],['no sources',/no usable sources/i],['failed without matches',/no usable sources/i],
  ['no matching results',/found no matching results/i],
] as const){
  test(`native search reports ${query} without leaking upstream text or retrying`,async()=>{
    const before=requests.length;
    const result=await runSearchQuery({query},context());
    expect(requests.slice(before)).toEqual([{path:'/proxy/v1/search',method:'POST',authorization:`Bearer ${effectiveKey}`,
      override:null,body:{query,max_results:5}}]);
    expect(result.details.error).toMatch(reason);
    expect(JSON.stringify(result)).not.toMatch(/private-|fixture-session/);
  });
}

function expandedWebSettings(){
  // Leave retry.fallbackChains unset: web/hosted expands to the same model as the explicit role.
  return Settings.isolated({modelRoles:webRole.modelRoles,'models.offline':true});
}

const expandedCases=[
  ['unavailable',/503/],
  ['search grant required',/403/],
  ['no sources',/no .*sources/i],
  ['no matching results',/found no matching results/i],
  // Valid gateway results which OMP itself discards after applying site constraints.
  ['release site:elsewhere.test',undefined],
] as const;

function expectExpandedSearch(details:SearchResultDetails,query:string,reason:RegExp|undefined,attempt:number){
  expect(requests).toHaveLength(attempt);
  expect(requests[attempt-1]).toMatchObject({path:'/proxy/v1/search',method:'POST',authorization:'Bearer fixture-session',
    body:{query,max_results:5,...(reason ? {} : {filters:{include_domains:['elsewhere.test']}})}});
  if(reason)expect(details.error).toMatch(reason);
  else expect(details.error).toBeUndefined();
  expect(details.response.sources).toEqual([]);
  expect(JSON.stringify(details)).not.toMatch(/private-|fixture-session/);
}

for(const [query,reason] of expandedCases){
  test(`[R25] explicit web and default hosted send one POST per independent search: ${query}`,async()=>{
    const options={...context(),settings:expandedWebSettings()};
    for(const attempt of [1,2]){
      const {details}=await runSearchQuery({query},options);
      expectExpandedSearch(details,query,reason,attempt);
    }
  });
}

for(const configured of [true,false]){
  const chain=configured?'explicit web with configured web/hosted':'thinking-qualified web with default hosted';
  test(`[R25] ${chain} sends one POST per direct search on a shared signal`,async()=>{
    const roles=configured?{modelRoles:webRole.modelRoles,'retry.fallbackChains':{web:['web/hosted']}}:
      {modelRoles:{web:'omniroute/fixture-chat:high'}};
    const options={...context(),settings:Settings.isolated({...roles,'models.offline':true}),signal:AbortSignal.timeout(3000)};
    for(const attempt of [1,2]){
      const {details}=await runSearchQuery({query:'unavailable'},options);
      expectExpandedSearch(details,'unavailable',/503/,attempt);
      expect(requests[attempt-1].body).toEqual({query:'unavailable',max_results:5});
    }
  });
}

test('native search retains a sanitized permission hint and HTTP status at the provider boundary',async()=>{
  const search=registry.getProviderWebSearch('omniroute');assert.ok(search);
  await assert.rejects(search({...context(),model:chat,query:'search grant required',systemPrompt:''}),error=>{
    assert.ok(error instanceof Error);
    assert.equal((error as Error & {status?:number}).status,403);
    assert.match(error.message,/denied.*HTTP 403.*permissions.*model or combo/i);
    assert.doesNotMatch(String(error)+JSON.stringify(error),/private-model|fixture-session|authenticate/i);
    return true;
  });
  expect(requests).toHaveLength(1);
});

test('[R25] a direct automatic search is independent of a failed explicit-only call on the same signal',async()=>{
  const options={...context(),signal:AbortSignal.timeout(3000)};
  const explicit=await runSearchQuery({query:'unavailable'},options);
  const automatic=await runSearchQuery({query:'unavailable'},{...options,settings:Settings.isolated({'models.offline':true})});
  expect(requests).toHaveLength(2);
  expect(explicit.details.error).toMatch(/503/);
  expect(automatic.details.error).toMatch(/503/);
});

test('disabling search on a fresh offline registry prevents sessionless web-role requests through either transport',async()=>{
  // Only discovery is offline: a sessionless query with models.offline would skip every provider.
  const oneShot=Settings.isolated({...webRole,'models.offline':false,'providers.webKeyless':false});
  const search=(query:string)=>runSearchQuery({query},{authStorage:auth,modelRegistry:registry,settings:oneShot,signal:AbortSignal.timeout(3000)});
  const enabled=await search('enabled control');
  expect(enabled.details.response).toMatchObject({provider:'omniroute'});
  expect(requests.map(request=>request.path)).toEqual(['/proxy/v1/search']);
  expect(discoveryRequests).toBe(1);

  // Unload the enabled provider's process-wide rules before hydrating its cached chat.
  closeRegistry();
  closeModelCache();
  await openRegistry(oneShot,false);
  const disabled=await search('must stay local');
  expect(discoveryRequests).toBe(1);
  expect(requests.map(request=>request.path)).toEqual(['/proxy/v1/search']);
  expect(disabled.details.error).toBeTruthy();
  expect(disabled.details.response.sources).toEqual([]);
},10000);

test('an HTTP 429 cools down the automatic hosted search candidate without sending a second query',async()=>{
  // No configured role, fallback or CLI selector: the default web/hosted entry expands to this model.
  // OMP keys its process-wide cooldown by provider/model, so isolate it from fixture-chat.
  const sessionModel=registry.find('omniroute',cooldownId);assert.ok(sessionModel);
  const automatic={authStorage:auth,modelRegistry:registry,sessionModel,settings:Settings.isolated({'models.offline':true}),
    signal:AbortSignal.timeout(3000)};
  const first=await runSearchQuery({query:'rate limited'},automatic);
  const second=await runSearchQuery({query:'must skip'},automatic);
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({path:'/proxy/v1/search',method:'POST',body:{query:'rate limited'}});
  expect(first.details.failures).toMatchObject([{status:429}]);
  expect(second.details.error).toMatch(/skipped.*rate-limited.*429/i);
  expect(JSON.stringify([first,second])).not.toMatch(/private-|fixture-session/);
});

for(const [query,status] of [['budget denied',400],['legacy budget denied',429]] as const){
  test(`an HTTP ${status} budget denial cools only the matching model and credential`,async()=>{
    const search=(query:string)=>runSearchQuery({query},context());
    const first=await search(query);
    const repeated=await search('must skip');
    expect(first.details.error).toMatch(new RegExp(`budget.*${status}`,'i'));
    expect(repeated.details.error).toMatch(/skipped.*budget/i);
    expect(requests.map(r=>r.authorization)).toEqual([`Bearer ${effectiveKey}`]);

    const hook=registry.getProviderWebSearch('omniroute')!;
    const lookup=registry.getApiKey;
    try {
      registry.getApiKey=async()=>undefined;
      await expect(hook({...context(),model:chat,query:'missing credentials',systemPrompt:''})).rejects.toThrow(/credentials unavailable/i);
      expect(requests).toHaveLength(1);
    }finally{registry.getApiKey=lookup;}

    const other=registry.find('omniroute',cooldownId)!;
    expect((await hook({...context(),model:other,query:'other model',systemPrompt:''})).sources[0].title).toBe('Release');
    auth.keys.setRuntime('omniroute',alternateKey);
    expect((await search('different credential')).details.response.sources[0].title).toBe('Release');
    auth.keys.setRuntime('omniroute',effectiveKey);
    expect((await search('previous credential')).details.error).toMatch(/skipped.*budget/i);
    expect(requests.map(r=>r.authorization)).toEqual([`Bearer ${effectiveKey}`,`Bearer ${effectiveKey}`,`Bearer ${alternateKey}`]);
    expect(JSON.stringify([first,repeated])).not.toMatch(/private-|fixture-session/);
  });
}

test('an unknown HTTP 400 error does not cool down a search model',async()=>{
  const denied=await runSearchQuery({query:'unknown policy'},context());
  const next=await runSearchQuery({query:'still available'},context());
  expect(denied.details.error).toMatch(/HTTP 400/);
  expect(denied.details.error).not.toMatch(/budget|private-code/);
  expect(next.details.response.sources[0].title).toBe('Release');
  expect(requests).toHaveLength(2);
});

test('[G6] the 429 cooldown evicts the oldest model, respects refreshes and expires independently',async()=>{
  // Exercise the hook directly, before the host's separate cooldown can intercept the request.
  const search=registry.getProviderWebSearch('omniroute');assert.ok(search);
  let posts=0;
  const limited:FetchImpl=async()=>{posts++;return new Response(null,{status:429});};
  const attempt=async(index:number,send:boolean,explicit=false)=>{
    const before=posts;
    const model={...chat,id:`fixture-evict-${index}`};
    await expect(search({...context(),model,query:'test',fetch:limited,explicit,
      sessionId:explicit?undefined:'search-session'})).rejects.toThrow(/429/);
    expect(posts-before).toBe(send?1:0);
  };
  const realNow=Date.now;
  let now=realNow();
  try{
    Date.now=()=>now;
    for(let i=0;i<256;i++)await attempt(i,true);
    await attempt(0,false);
    now+=1000;
    await attempt(0,true,true); // An explicit sessionless 429 renews model 0.
    await attempt(256,true); // Evicts 1, not 0.
    await attempt(0,false);
    await attempt(1,true);
    await attempt(3,false);
    now+=299_000;
    await attempt(3,true); // Five minutes after the original 429.
    await attempt(0,false); // The renewal is still active.
  }finally{Date.now=realNow;}
},10000);

async function disableProvider(enabled:SearchResultDetails){
  expect(enabled.error).toBeUndefined();
  expect(enabled.response).toMatchObject({provider:'omniroute',model:'brave-search'});
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({path:'/proxy/v1/search',method:'POST',body:{query:'enabled control'}});
  cfgDisabledProviders.set(settings,['omniroute']);
  expect(await auth.keys.get('omniroute','search-session')).toBe('fixture-session');
  expect(await registry.getApiKey(chat,'search-session')).toBeUndefined();
}

function expectDisabledSearch(disabled:SearchResultDetails){
  expect(requests).toHaveLength(1);
  expect(disabled.error).toBeTruthy();
  expect(disabled.response.sources).toEqual([]);
}

test('[H5] a retained hosted search cannot POST after disabledProviders changes on the live registry',async()=>{
  // Leave automatic web/hosted selection intact; only the registry's provider toggle changes.
  const retained={...context(),settings:Settings.isolated({'models.offline':true})};
  const search=async(query:string)=>(await runSearchQuery({query},{...retained,signal:AbortSignal.timeout(3000)})).details;
  await disableProvider(await search('enabled control'));
  expectDisabledSearch(await search('must stay local'));
});

for(const change of ['disable','unreadable','remove','replace','none']){
  test(`search checks the live registration after a credential lookup: ${change}`,async()=>{
    const search=registry.getProviderWebSearch('omniroute');assert.ok(search);
    const inputs=registry.mirrorInputs;
    auth.keys.removeRuntime('omniroute');
    auth.keys.setConfig('omniroute','fixture-config-key');
    // OMP checks enablement before resolving a command-backed key.
    auth.keys.setResolver(async()=>{
      if(change==='disable')cfgDisabledProviders.set(settings,['omniroute']);
      if(change==='unreadable')registry.mirrorInputs=()=>{throw new Error('private settings detail');};
      if(change==='remove')registry.unregisterProvider('omniroute');
      if(change==='replace'){
        const config=readConfig({OMNIROUTE_WEB_SEARCH:'true',OMNIROUTE_BASE_URL:chat.baseUrl});
        registry.registerProvider('omniroute',{baseUrl:chat.baseUrl,...webSearchConfig(config,fetch)},root);
      }
      return effectiveKey;
    });
    try{
      const result=search({...context(),model:chat,query:'late key',signal:AbortSignal.timeout(3000)});
      if(change==='none'){
        expect((await result).sources[0]?.title).toBe('Release');
        expect(requests.map(r=>r.path)).toEqual(['/proxy/v1/search']);
      }else{
        await assert.rejects(result,/no longer active/i);
        expect(requests).toEqual([]);
      }
    }finally{registry.mirrorInputs=inputs;}
  });
}

async function withSearchWorker(run:(link:MainThreadLink)=>Promise<void>){
  // Use OMP's real service codecs in a separate realm: an error factory installed only on main
  // cannot restore SearchProviderError identity in the worker running the automatic chain.
  const workerPath=join(root,'search-mirror.ts');
  const moduleUrl=(name:string)=>JSON.stringify(import.meta.resolve(name));
  await writeFile(workerPath,`
    import {parentPort} from 'node:worker_threads';
    import {setAgentDir} from ${moduleUrl('@oh-my-pi/pi-utils')};
    import {closeModelCache} from ${moduleUrl('@oh-my-pi/pi-catalog/model-cache')};
    import {RpcLink} from ${moduleUrl('@oh-my-pi/pi-coding-agent/thread/rpc')};
    import {authService} from ${moduleUrl('@oh-my-pi/pi-coding-agent/thread/services/auth')};
    import {settingsThreadService} from ${moduleUrl('@oh-my-pi/pi-coding-agent/thread/services/settings')};
    import {runSearchQuery,WebSearchTool} from ${moduleUrl('@oh-my-pi/pi-coding-agent/web/search')};

    parentPort.once('message',({root,port,counter})=>{
      setAgentDir(root);
      const link=new RpcLink({
        send:frame=>parentPort.postMessage(frame),
        listen(handler){
          parentPort.on('message',handler);
          return ()=>parentPort.off('message',handler);
        },
      },{name:'search-worker',sync:{port,counter:new Int32Array(counter)},syncTimeoutMs:3000});
      settingsThreadService.installWorker(link);
      authService.installWorker(link);
      const run=async({registry,settings,otherSettings,cooldownId,report,disableProvider,repeatQuery,batch,reflect,rejectionQuery='rate limited'})=>{
        if(disableProvider){
          const sessionModel=registry.find('omniroute','fixture-chat');
          if(!sessionModel)throw new Error('Missing mirrored session model');
          const search=async query=>(await runSearchQuery({query},{sessionModel,settings,modelRegistry:registry,
            authStorage:registry.authStorage,sessionId:'search-session',signal:AbortSignal.timeout(3000)})).details;
          await disableProvider(await search('enabled control'));
          await report(await search('must stay local'));
          return;
        }
        if(otherSettings || repeatQuery || batch || reflect){
          // Keep the session model fixed: only the configured web role switches candidates.
          const sessionModel=registry.find('omniroute','fixture-chat');
          if(!sessionModel)throw new Error('Missing mirrored session model');
          const tool=activeSettings=>new WebSearchTool({
            authStorage:registry.authStorage,modelRegistry:registry,settings:activeSettings,
            getActiveModel:()=>sessionModel,getSessionId:()=>'search-session',
          });
          const primary=tool(settings);
          if(reflect){
            for(const {id,query} of reflect){
              const {content,details}=await primary.execute(id,{query},AbortSignal.timeout(3000));
              await report(content,details);
            }
            return;
          }
          if(batch){
            const signal=AbortSignal.timeout(3000);
            for(const group of batch){
              const results=await Promise.all(group.map(({other,id,...params})=>
                (other?tool(otherSettings):primary).execute(id,params,signal)));
              await report(...results.map(result=>result.details));
            }
            return;
          }
          if(repeatQuery){
            // OMP can share a signal between independent tool calls in the same batch.
            const signal=AbortSignal.timeout(3000);
            for(const id of ['first','second']){
              await report((await primary.execute(id,{query:repeatQuery},signal)).details);
            }
            return;
          }
          const search=async(target,query)=>(await target.execute(query,{query},AbortSignal.timeout(3000))).details;
          await report(await search(primary,rejectionQuery),await search(primary,'must skip'),
            await search(tool(otherSettings),'other model'));
          return;
        }
        const search=async(id,query)=>{
          const sessionModel=registry.find('omniroute',id);
          if(!sessionModel)throw new Error('Missing mirrored model: '+id);
          const {details}=await runSearchQuery({query},{sessionModel,settings,modelRegistry:registry,
            authStorage:registry.authStorage,signal:AbortSignal.timeout(3000)});
          return details;
        };
        await report(await search(cooldownId,rejectionQuery),await search(cooldownId,'must skip'),
          await search('fixture-chat','other model'));
      };
      // The mirror opens its own models.db. Release it before the single boot RPC settles.
      link.handle('boot',args=>run(args).finally(()=>{closeModelCache();port.close();}));
      parentPort.postMessage('ready');
    });
  `);
  const worker=new Worker(pathToFileURL(workerPath).href,{type:'module'});
  const {port1,port2}=new MessageChannel(),counter=new SharedArrayBuffer(4);
  const ready=Promise.withResolvers<void>();
  const link:MainThreadLink=new RpcLink({
    send:frame=>worker.postMessage(frame),
    listen(handler){
      const receive=({data}:MessageEvent<RpcFrame|'ready'>)=>data==='ready'?ready.resolve():handler(data);
      worker.addEventListener('message',receive);
      return ()=>worker.removeEventListener('message',receive);
    },
  },{name:'search-main',syncReplies:{port:port1,counter:new Int32Array(counter)}});
  const peer={threadId:'w1' as const,link},services=[settingsThreadService,authService];
  const fail=(message:string)=>{ready.reject(new Error(message));link.close(message);};
  worker.onerror=event=>fail(event.message);
  const timer=setTimeout(()=>fail('Search worker timed out'),10000);
  try{
    for(const service of services)service.installMain?.(peer);
    worker.postMessage({root,port:port2,counter},[port2]);
    await ready.promise;
    await run(link);
  }finally{
    clearTimeout(timer);
    link.close();
    for(const service of services)service.onWorkerExit?.(peer,'test done');
    port1.close();
    await worker.terminate();
  }
}

test('[H5] a worker retaining a mirrored hosted model cannot POST after main disables its provider',()=>
  withSearchWorker(async link=>{
    const results:SearchResultDetails[]=[];
    await link.call('boot',{registry,settings:Settings.isolated({'models.offline':true}),disableProvider,
      report:(details:SearchResultDetails)=>{results.push(details);}});
    expectDisabledSearch(results[0]);
  }),15000);

test('a worker search cannot dispatch a key resolved while the main provider was disabled',()=>
  withSearchWorker(async link=>{
    const get=registry.getApiKey;
    const results:SearchResultDetails[]=[];
    try{
      await link.call('boot',{registry,settings:Settings.isolated({'models.offline':true}),
        disableProvider:(control:SearchResultDetails)=>{
          expect(control.error).toBeUndefined();
          registry.getApiKey=async function(...args){
            const key=await get.call(this,...args);
            cfgDisabledProviders.set(settings,['omniroute']);
            return key;
          };
        },
        report:(details:SearchResultDetails)=>{results.push(details);}});
      expectDisabledSearch(results[0]);
    }finally{registry.getApiKey=get;}
  }),15000);

for(const [query,reason] of expandedCases){
  test(`[R25] mirrored web tool sends one POST per independent call with default hosted: ${query}`,()=>
    withSearchWorker(async link=>{
      let calls=0;
      await link.call('boot',{registry,settings:expandedWebSettings(),repeatQuery:query,
        report:(details:SearchResultDetails)=>expectExpandedSearch(details,query,reason,++calls)});
      expect(calls).toBe(2);
    }),15000);
}

test('[R25] mirrored concurrent searches consume only their own hosted retries, once',()=>
  withSearchWorker(async link=>{
    const results:SearchResultDetails[]=[];
    await link.call('boot',{registry,settings:expandedWebSettings(),otherSettings:Settings.isolated({'models.offline':true}),
      batch:[
        [{id:'a',query:'unavailable'},{id:'b',query:'unavailable'},{id:'c',query:'no sources'}],
        [{id:'d',query:'unavailable',other:true}],
      ],report:(...details:SearchResultDetails[])=>{results.push(...details);}});
    expect(requests.map(({body})=>body && typeof body==='object' && 'query' in body && body.query).sort()).toEqual([
      'no sources','unavailable','unavailable','unavailable',
    ]);
    expect(results[0].error).toMatch(/503/);
    expect(results[1].error).toMatch(/503/);
    expect(results[2].error).toMatch(/no .*sources/i);
    expect(results[3].error).toMatch(/503/);
  }),15000);

test('[R25] mirrored success and changed search parameters never block independent automatic calls',()=>
  withSearchWorker(async link=>{
    const results:SearchResultDetails[]=[];
    await link.call('boot',{registry,settings,otherSettings:Settings.isolated({'models.offline':true}),
      batch:[
        [{id:'a',query:'release'}],[{id:'b',query:'release',other:true}],
        [{id:'c',query:'no sources',limit:1}],[{id:'d',query:'no sources',limit:2,other:true}],
      ],report:(...details:SearchResultDetails[])=>{results.push(...details);}});
    expect(requests.map(request=>request.body)).toEqual([
      {query:'release',max_results:5},{query:'release',max_results:5},
      {query:'no sources',max_results:1},{query:'no sources',max_results:2},
    ]);
    expect(results[0].response.sources[0].title).toBe('Release');
    expect(results[1].response.sources[0].title).toBe('Release');
    expect(results[2].error).toMatch(/no .*sources/i);
    expect(results[3].error).toMatch(/no .*sources/i);
  }),15000);

test('[S-14] a mirrored worker search keeps reflected credentials out of its tool text and details',()=>
  withSearchWorker(async link=>{
    const results:{content:unknown;details:SearchResultDetails}[]=[];
    await link.call('boot',{registry,settings,reflect:[{id:'a',query:'reflected'},{id:'b',query:'reflected only'}],
      report:(content:unknown,details:SearchResultDetails)=>{results.push({content,details});}});
    const [mirrored,unsafe]=results;
    expect(requests.map(request=>request.body)).toEqual([{query:'reflected',max_results:5},{query:'reflected only',max_results:5}]);
    expect(requests.every(request=>request.authorization==='Bearer fixture-session')).toBe(true);
    expect(mirrored.details).toMatchObject({response:{provider:'omniroute',sources:redactedSources}});
    expect(mirrored.details.response.model).toBeUndefined();
    expect(JSON.stringify(mirrored.content)).toContain('Token [redacted] in a title');
    expect(unsafe.details.error).toMatch(/no .*sources/i);
    expect(unsafe.details.response.sources).toEqual([]);
    expect(JSON.stringify(results)).not.toMatch(/fixture-(?:se|di)|fixture%2Dsession/i);
  }),15000);

async function mirroredSearch(configured:boolean){
  await withSearchWorker(async link=>{
    const results:SearchResultDetails[]=[];
    const roleSettings=(id:string)=>Settings.isolated({'models.offline':true,
      modelRoles:{web:`omniroute/${id}`},'retry.fallbackChains':{web:[]}});
    await link.call('boot',{registry,cooldownId,
      settings:configured?roleSettings(cooldownId):Settings.isolated({'models.offline':true}),
      otherSettings:configured?roleSettings('fixture-chat'):undefined,
      report:(...details:SearchResultDetails[])=>{results.push(...details);}});
    const [first,second,other]=results;
    expect(requests).toHaveLength(2);
    expect(requests[0]).toMatchObject({path:'/proxy/v1/search',method:'POST',body:{query:'rate limited'}});
    expect(requests[1]).toMatchObject({path:'/proxy/v1/search',method:'POST',body:{query:'other model'}});
    expect(first.error).toMatch(/429/);
    expect(second.error).toMatch(/429|rate[- ]limit/i);
    expect(other.error).toBeUndefined();
    expect(other.response).toMatchObject({provider:'omniroute',model:'brave-search'});
    expect(JSON.stringify(results)).not.toMatch(/private-|fixture-session/);
  });
}

test('a mirrored automatic search respects a 429 across worker RPC without blocking another model',
  ()=>mirroredSearch(false),15000);

test('a session-bound worker tool respects a configured web role’s 429 without blocking another model',
  ()=>mirroredSearch(true),15000);

 test('a mirrored session-bound budget denial cools the matching model without affecting fallback models',()=>
  withSearchWorker(async link=>{
    const results:SearchResultDetails[]=[];
    await link.call('boot',{registry,cooldownId,
      settings:Settings.isolated({'models.offline':true,modelRoles:{web:`omniroute/${cooldownId}`},'retry.fallbackChains':{web:[]}}),
      otherSettings:settings,rejectionQuery:'budget denied',report:(...details:SearchResultDetails[])=>{results.push(...details);}});
    expect(requests.map(r=>r.body)).toEqual([{query:'budget denied',max_results:5},{query:'other model',max_results:5}]);
    expect(results[0].error).toMatch(/budget.*400/i);
    expect(results[1].error).toMatch(/skipped.*budget/i);
    expect(results[2].response.sources[0].title).toBe('Release');
    expect(JSON.stringify(results)).not.toMatch(/private-budget|fixture-session/);
  }),15000);

test('independent worker searches with host invocation IDs do not suppress each other',async()=>{
  const search=registry.getProviderWebSearch('omniroute')!;
  const query='unavailable',signal=AbortSignal.timeout(3000);
  for(const [invocationId,explicit] of [['explicit',true],['automatic',false]] as const){
    const params={...context(),model:chat,query,systemPrompt:'',parsedQuery:parseSearchQuery(query),
      fetch:undefined,signal,explicit,invocationId};
    await expect(search(params)).rejects.toThrow(/503/);
  }
  expect(requests.map(r=>r.body)).toEqual([{query,max_results:5},{query,max_results:5}]);
});

test('native locale and domain changes do not reuse a retry ticket for the same raw query',async()=>{
  const search=registry.getProviderWebSearch('omniroute')!;
  const query='unavailable',signal=AbortSignal.timeout(3000);
  const base={...context(),model:chat,query,systemPrompt:'',signal,explicit:true,invocationId:'native-filter-fixture'};
  const first={...base,parsedQuery:parseSearchQuery('unavailable site:one.test lang:fr')};
  const second={...base,parsedQuery:parseSearchQuery('unavailable site:two.test lang:en')};
  await expect(search(first)).rejects.toThrow(/503/);
  await expect(search({...first,explicit:false})).rejects.toThrow(/already attempted/i);
  await expect(search(second)).rejects.toThrow(/503/);
  expect(requests.map(request=>request.body)).toEqual([
    {query,max_results:5,language:'fr',filters:{include_domains:['one.test']}},
    {query,max_results:5,language:'en',filters:{include_domains:['two.test']}},
  ]);
});

for(const invocationId of [undefined,'fixture-invocation']){
  test(`a mirrored retry with ${invocationId?'an invocation ID':'a stock signal'} cannot suppress a rotated credential`,async()=>{
    const search=registry.getProviderWebSearch('omniroute')!;
    const query='unavailable',signal=AbortSignal.timeout(3000);
    const params=()=>({...context(),model:chat,query,systemPrompt:'',parsedQuery:parseSearchQuery(query),fetch:undefined,
      signal:invocationId?AbortSignal.timeout(3000):signal,invocationId});
    await expect(search({...params(),explicit:true})).rejects.toThrow(/503/);
    auth.keys.setRuntime('omniroute',alternateKey);
    await expect(search({...params(),explicit:false})).rejects.toThrow(/503/);
    auth.keys.setRuntime('omniroute',effectiveKey);
    await expect(search({...params(),explicit:!!invocationId})).rejects.toThrow(/already attempted/i);
    expect(requests.map(r=>r.authorization)).toEqual([`Bearer ${effectiveKey}`,`Bearer ${alternateKey}`]);
  });
}

test('prose colons after host or temporal prepositions stay in the forwarded query without bogus domain filters',async()=>{
  for(const query of ['Agent host: tgrep','Retry after: 5 seconds']){
    const {details}=await runSearchQuery({query,limit:2},context());
    expect(details.error).toBeUndefined();
    expect(requests.at(-1)?.body).toEqual({query,max_results:2});
  }
});

test('a cancelled search or invalid query never submits a gateway request',async()=>{
  const before=requests.length;
  await assert.rejects(runSearchQuery({query:'cancelled'},{...context(),signal:AbortSignal.abort()}),{name:'ToolAbortError'});
  const {details}=await runSearchQuery({query:'a'.repeat(501)},context());
  expect(details.error).toContain('500');
  expect(requests.length).toBe(before);
});

test('upstream 403 search refusals preserve their upstream message instead of reporting an OmniRoute API key error',async()=>{
  const refused=await runSearchQuery({query:'upstream geo refusal'},context());
  expect(refused.details.error).toMatch(/Upstream provider refused this request \(HTTP 403\)/i);
  expect(refused.details.error).not.toMatch(/authorization failed|Check API key|private-geo-detail/i);

  const denied=await runSearchQuery({query:'search grant required'},context());
  expect(denied.details.error).toMatch(/authorization failed \(403\)/i);
  expect(denied.details.error).not.toMatch(/private-model/i);
});
