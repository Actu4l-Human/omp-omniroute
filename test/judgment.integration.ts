import {afterAll,beforeAll,beforeEach,expect,test} from 'bun:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {AuthStorage,createNativeJudge,type FetchImpl} from '@oh-my-pi/pi-ai';
import type {ExtensionAPI,ProviderConfig} from '@oh-my-pi/pi-coding-agent';
import {ModelRegistry} from '@oh-my-pi/pi-coding-agent/config/model-registry';
import {installOmniRoute} from '../src/extension.ts';

const prefix='/proxy/v1/tenant/v1';
const systemone='omniroute-systemone',decisions='omniroute-decisions';
const jev='typesafe/jev-latest',luna='openai/gpt-6-luna';
const first={id:jev,object:'model',type:'decisions',api_format:'systemone',owned_by:'typesafe',
  capabilities:{tool_calling:false},context_length:16000,max_input_tokens:12000,max_output_tokens:512,
  pricing:{credits:7},headers:{Authorization:'untrusted'},baseUrl:'https://not-the-gateway.invalid'};
const second={id:luna,object:'model',type:'decisions',api_format:'decisions',owned_by:'openai',pricing:null};
const keys=new Map([['omniroute','fixture-chat'],[systemone,'fixture-systemone'],[decisions,'fixture-decisions']]);
const providers=new Map<string,ProviderConfig>();
const posts:{path:string;body:unknown}[]=[];
const discoveryKeys=new Set<string>();
let server:Bun.Server<undefined>,origin:string,root:string,auth:AuthStorage,registry:ModelRegistry;
let status:'complete'|'partial'|'unavailable'|'outage'='complete';
const loopbackFetch:FetchImpl=async(input,init)=>{
  assert.equal(new URL(input instanceof Request?input.url:String(input)).origin,origin);
  return fetch(input,{...init,redirect:'error'});
};

beforeAll(async()=>{
  root=await mkdtemp(join(tmpdir(),'omp-judgment-'));
  server=Bun.serve({port:0,hostname:'127.0.0.1',fetch:async request=>{
    const {pathname:path,searchParams}=new URL(request.url);
    const key=request.headers.get('authorization');
    if(request.method==='GET' && path===`${prefix}/models` && key==='Bearer fixture-chat'){
      return Response.json({object:'list',data:[{id:luna,owned_by:'openai',type:'chat',pricing:{input:3,output:9}}]});
    }
    if(request.method==='GET' && path===`${prefix}/systemone/models` &&
      (key==='Bearer fixture-systemone' || key==='Bearer fixture-decisions')){
      discoveryKeys.add(key);
      if(status==='outage'||status==='unavailable')return Response.json({object:'list',data:[],error:{message:'unavailable'}},
        {status:status==='outage'?503:200,headers:{'X-OmniRoute-Catalog-Status':'unavailable'}});
      const after=searchParams.get('after');
      if(!after)return Response.json({object:'list',has_more:true,last_id:jev,data:[
        null,{id:4,api_format:'systemone'},{id:'typesafe/bad\u001b',api_format:'systemone'},
        {id:'typesafe/missing',type:'decisions'},{id:'typesafe/wrong',api_format:'typesafe'},
        {id:'typesafe/excluded',api_format:'systemone'},{id:'other/model',api_format:'decisions'},first,
      ]},{headers:{'X-OmniRoute-Catalog-Status':'complete'}});
      if(after===jev)return Response.json({object:'list',has_more:false,data:status==='partial'?
        [{id:'openai/incomplete',api_format:'decisions'}]:[first,second,second]},
        {headers:{'X-OmniRoute-Catalog-Status':status}});
    }
    if(request.method==='POST' && path===`${prefix}/systemone` && key==='Bearer fixture-systemone'){
      const body=await request.json();
      posts.push({path,body});
      const state=body && typeof body==='object' && 'state' in body?body.state:undefined;
      if(typeof state==='string'?!state.trim():!state || typeof state!=='object' || Array.isArray(state)){
        return Response.json({error:{message:'Invalid request',type:'invalid_request_error',code:'bad_request'}},{status:400});
      }
      return Response.json({model:jev,answers:{ready:{type:'noul',noul:0.875}},usage:{input_tokens:15,output_tokens:1,cost:0.003}});
    }
    if(request.method==='POST' && path===`${prefix}/decisions` && key==='Bearer fixture-decisions'){
      posts.push({path,body:await request.json()});
      return Response.json({model:luna,answers:[{name:'ready',type:'predicate',probability:0.625}],usage:{input_tokens:9,output_tokens:1}});
    }
    return new Response('Unexpected endpoint or credential',{status:401});
  }});
  origin=`http://127.0.0.1:${server.port}`;
  auth=await AuthStorage.create(':memory:');
  registry=new ModelRegistry(auth,join(root,'models.yml'),{
    ignoreLocalModelConfig:true,cacheDbPath:join(root,'models.db'),
    fetch:async()=>{throw new Error('Unexpected registry network request');},
  });
  const handlers=new Map<string,unknown>(),commands=new Map<string,unknown>();
  const pi={on:handlers.set.bind(handlers),registerCommand:commands.set.bind(commands),
    registerProvider(name:string,config:ProviderConfig){
      assert.equal(config.apiKey,'OMNIROUTE_API_KEY');
      providers.set(name,config);
      registry.registerProvider(name,{...config,apiKey:keys.get(name)},root);
    }};
  await installOmniRoute(pi as unknown as ExtensionAPI,{
    OMNIROUTE_BASE_URL:origin+prefix,OMNIROUTE_API_KEY:'fixture-env',OMNIROUTE_JUDGMENTS:'true',
    OMNIROUTE_INCLUDE:'typesafe/*,openai/*',OMNIROUTE_EXCLUDE:'*/excluded',OMNIROUTE_TIMEOUT_MS:'2000',
  },loopbackFetch as typeof fetch);
  await registry.refreshRuntimeProviders('online');
},10000);

beforeEach(()=>{posts.length=0;});

afterAll(async()=>{
  server?.stop(true);registry?.clearSourceRegistrations(root);auth?.close();
  if(root)await rm(root,{recursive:true,force:true});
});

test('the authorized decision catalog isolates wire formats, filters IDs and does not inherit chat pricing or headers',async()=>{
  expect(registry.find('omniroute',luna)).toMatchObject({kind:'chat',baseUrl:origin+prefix,cost:{input:3,output:9}});
  expect(registry.find(systemone,jev)).toMatchObject({contextWindow:12000,maxTokens:512});
  for(const [provider,id] of [[systemone,jev],[decisions,luna]]){
    const discover=providers.get(provider)!.fetchDynamicModels!;
    await assert.rejects(discover(undefined),/OMNIROUTE_API_KEY/);
    const rows=await discover(keys.get(provider));
    expect(rows.map(row=>row.id)).toEqual([id]);
    expect(rows[0].headers).toBeUndefined();
    expect(registry.getProviderModels(provider).map(row=>row.id)).toEqual([id]);
    expect(registry.find(provider,id)).toMatchObject({kind:'judge',input:['text'],supportsTools:false,
      cost:{input:0,output:0,cacheRead:0,cacheWrite:0}});
  }
});

function nativeJudge(provider:string,id:string){
  const target=registry.find(provider,id);
  assert.ok(target);
  return createNativeJudge(target,{apiKey:registry.resolver(target),fetch:loopbackFetch});
}

for(const [provider,id,api,route,probability] of [
  [systemone,jev,'typesafe','systemone',0.875],[decisions,luna,'openai-decisions','decisions',0.625],
] as const){
  test(`${provider} answers typed questions through its own prefixed native endpoint`,async()=>{
    const judge=nativeJudge(provider,id);
    const result=await judge.judge({state:{tests:'passing'},questions:{ready:{type:'noul',instructions:'Ready?'}}},
      {signal:AbortSignal.timeout(3000)});
    expect(result).toMatchObject({api,provider,model:id,answers:{ready:{type:'noul',noul:probability}}});
    expect(result.usage.cost.total).toBe(provider===systemone?0.003:0);
    const path=`${prefix}/${route}`;
    expect(posts).toEqual([{path,body:provider===systemone?
      {model:jev,state:{tests:'passing'},questions:{ready:{type:'noul',instructions:'Ready?'}}}:
      {model:luna,input:'{"tests":"passing"}',questions:[{name:'ready',type:'predicate',instructions:'Ready?'}]}}]);
  });
}

test('native System One preserves array items explicitly wrapped in a state record',async()=>{
  const judge=nativeJudge(systemone,jev);
  const items=[{suite:'unit',passed:true},{suite:'integration',passed:false}];
  const result=await judge.judge({state:{items},questions:{ready:{type:'noul',instructions:'Ready?'}}},
    {signal:AbortSignal.timeout(3000)});
  expect(result.answers.ready).toEqual({type:'noul',noul:0.875});
  expect(posts).toEqual([{path:`${prefix}/systemone`,body:{
    model:jev,state:{items:[{suite:'unit',passed:true},{suite:'integration',passed:false}]},
    questions:{ready:{type:'noul',instructions:'Ready?'}},
  }}]);
});

test('native System One surfaces the gateway 400 for raw array state without resubmitting',async()=>{
  const judge=nativeJudge(systemone,jev);
  await assert.rejects(judge.judge({state:['unit','integration'],questions:{ready:{type:'noul',instructions:'Ready?'}}},
    {signal:AbortSignal.timeout(3000)}),{status:400,code:'bad_request'});
  expect(posts).toEqual([{path:`${prefix}/systemone`,body:{
    model:jev,state:['unit','integration'],questions:{ready:{type:'noul',instructions:'Ready?'}},
  }}]);
});

test('native Decisions encodes raw array state as JSON input',async()=>{
  const judge=nativeJudge(decisions,luna);
  const result=await judge.judge({state:['unit','integration'],questions:{ready:{type:'noul',instructions:'Ready?'}}},
    {signal:AbortSignal.timeout(3000)});
  expect(result.answers.ready).toEqual({type:'noul',noul:0.625});
  expect(posts).toEqual([{path:`${prefix}/decisions`,body:{
    model:luna,input:'["unit","integration"]',questions:[{name:'ready',type:'predicate',instructions:'Ready?'}],
  }}]);
});

test('an unavailable or partially refreshed decision catalog leaves both last-good rosters in OMP',async()=>{
  try {
    for(const degraded of ['outage','unavailable','partial'] as const){
      status=degraded;
      discoveryKeys.clear();
      await registry.refreshRuntimeProviders('online');
      expect([...discoveryKeys].sort()).toEqual(['Bearer fixture-decisions','Bearer fixture-systemone']);
      expect(registry.getProviderModels(systemone).map(row=>row.id)).toEqual([jev]);
      expect(registry.getProviderModels(decisions).map(row=>row.id)).toEqual([luna]);
    }
  } finally {status='complete';}
},10000);
