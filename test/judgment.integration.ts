import {afterAll,afterEach,beforeAll,beforeEach,expect,test} from 'bun:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setImmediate as nextTurn} from 'node:timers/promises';
import {AuthStorage,createNativeJudge,type FetchImpl,type Model} from '@oh-my-pi/pi-ai';
import {resolveJudgmentImageInput} from '@oh-my-pi/pi-catalog/compat/judgment-images';
import {resolveJudgmentQuestionsMax} from '@oh-my-pi/pi-catalog/compat/judgment-questions';
import {closeModelCache} from '@oh-my-pi/pi-catalog/model-cache';
import type {ExtensionAPI,ProviderConfig} from '@oh-my-pi/pi-coding-agent';
import {ModelRegistry} from '@oh-my-pi/pi-coding-agent/config/model-registry';
import {cfgDisabledProviders} from '@oh-my-pi/pi-coding-agent/config/model-settings';
import {resetSettingsForTest,Settings} from '@oh-my-pi/pi-coding-agent/config/settings';
import {resolveJudge} from '@oh-my-pi/pi-coding-agent/judgment';
import {__saveDirsForTests,setAgentDir} from '@oh-my-pi/pi-utils';
import {installOmniRoute} from '../src/install.ts';

const prefix='/proxy/v1/tenant/v1';
const systemone='omniroute-systemone',decisions='omniroute-decisions';
const jev='typesafe/jev-latest',luna='openai/gpt-6-luna',staleDecision='openai/gpt-6-luna-preview';
const png={type:'image' as const,mimeType:'image/png',
  data:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGM4EZDHAAAE8QGHteX2zwAAAABJRU5ErkJggg=='};
const ready={ready:{type:'noul' as const,instructions:'Ready?'}};
const first={id:jev,object:'model',type:'decisions',api_format:'systemone',owned_by:'typesafe',
  capabilities:{tool_calling:false},context_length:16000,max_input_tokens:12000,max_output_tokens:512,
  pricing:{credits:7},headers:{Authorization:'untrusted'},baseUrl:'https://not-the-gateway.invalid'};
const second={id:luna,object:'model',type:'decisions',api_format:'decisions',owned_by:'openai',pricing:null};
const drex=['nace/drex-max-v1.2','nace/drex-max-finance'];
const mirrored='openrouter/nace/drex-max-v1.2';
const openrouterVision='openrouter/google/gemini-decision-1';
const openrouterCustom='openrouter/custom/jev-overlay';
const liquid='liquid/d1.2-ultra';
const ollamaJudge='ollama-local/clef-2:35b-a3b';
const geminiJudge='gemini/gemini-decision-1';
const keys=new Map([['omniroute','fixture-chat'],[systemone,'fixture-systemone'],[decisions,'fixture-decisions']]);
const providers=new Map<string,ProviderConfig>();
const posts:{path:string;body:unknown}[]=[];
const postHeaders:Headers[]=[];
const discoveryKeys=new Set<string|null>(),chatDiscoveryKeys=new Set<string|null>();
let server:Bun.Server<undefined>,origin:string,root:string,auth:AuthStorage,registry:ModelRegistry;
let runtimeSettings:Settings;
let httpRequests=0;
let status:'complete'|'partial'|'unavailable'|'outage'|'malformed'|'empty'|'drex'='complete';
let failedKey:string|undefined;
let catalogPage:((url:URL)=>Response)|undefined;
let judgeFetch:FetchImpl|undefined;
let decisionsRejection:string|undefined;
interface JudgmentHost {
  notices:{message:string;type:string}[];
  start():Promise<void>;
  periodic():Promise<void>;
  command(name:string):Promise<void>;
  shutdown():Promise<void>;
}
let restoreDirs:()=>void,host:JudgmentHost;
const loopbackFetch:FetchImpl=async(input,init)=>{
  const url=new URL(input instanceof Request?input.url:String(input));
  assert.equal(url.origin,origin);
  if(judgeFetch && url.pathname===`${prefix}/systemone/models`)return judgeFetch(input,init);
  return fetch(input,{...init,redirect:'error'});
};

function isPredicateBatch(body:unknown):body is {questions:{name:string}[]}{
  return !!body && typeof body==='object' && 'questions' in body && Array.isArray(body.questions)
    && body.questions.every(question=>question?.type==='predicate' && typeof question.name==='string' && question.name.length>0
      && typeof question.instructions==='string' && question.instructions.length>0);
}

function isSystemOneBatch(body:unknown):body is {model:string;questions:Record<string,unknown>}{
  return !!body && typeof body==='object' && 'model' in body && typeof body.model==='string'
    && 'questions' in body && !!body.questions && typeof body.questions==='object' && !Array.isArray(body.questions);
}

beforeAll(()=>{
  server=Bun.serve({port:0,hostname:'127.0.0.1',fetch:async request=>{
    httpRequests++;
    const {pathname:path,searchParams}=new URL(request.url);
    const key=request.headers.get('authorization');
    // Count denied or unauthenticated probes too: disabled providers must not send a GET.
    if(request.method==='GET' && path===`${prefix}/models`)chatDiscoveryKeys.add(key);
    if(request.method==='GET' && path===`${prefix}/systemone/models`)discoveryKeys.add(key);
    if(request.method==='GET' && catalogPage)return catalogPage(new URL(request.url));
    if(request.method==='GET' && path===`${prefix}/models` && key==='Bearer fixture-chat'){
      return Response.json({object:'list',data:[{id:luna,owned_by:'openai',type:'chat',pricing:{input:3,output:9}}]});
    }
    if(request.method==='GET' && path===`${prefix}/systemone/models` &&
      (key==='Bearer fixture-systemone' || key==='Bearer fixture-decisions')){
      const outage=status==='outage'||key===failedKey;
      if(outage||status==='unavailable')return Response.json({object:'list',data:[],error:{message:'unavailable'}},
        {status:outage?503:200,headers:{'X-OmniRoute-Catalog-Status':'unavailable'}});
      if(status==='malformed')return Response.json({object:'list',data:[
        null,{...first,id:'typesafe/bad\u001b'},{...second,id:'x'.repeat(513)},{id:4,api_format:'decisions'},
      ]});
      if(status==='empty')return Response.json({object:'list',data:[]});
      if(status==='drex')return Response.json({object:'list',data:[first,second,
        ...drex.map(id=>({id,object:'model',owned_by:'nace',root:id.slice(5),type:'decisions',
          api_format:'systemone',supported_endpoints:['decisions']})),
        {id:mirrored,object:'model',owned_by:'openrouter',type:'decisions',api_format:'systemone'},
        {id:openrouterVision,object:'model',owned_by:'openrouter',type:'decisions',api_format:'systemone',
          supported_endpoints:['decisions'],input_modalities:['text','image'],capabilities:{vision:true}},
        {id:openrouterCustom,object:'model',owned_by:'openrouter',custom:true,type:'decisions',api_format:'systemone',
          supported_endpoints:['decisions'],input_modalities:['text','image'],capabilities:{vision:true}},
        {id:liquid,object:'model',owned_by:'liquid',type:'decisions',api_format:'systemone',supported_endpoints:['decisions']},
        {id:ollamaJudge,object:'model',owned_by:'ollama-local',type:'decisions',api_format:'systemone',
          supported_endpoints:['decisions'],input_modalities:['text','image'],capabilities:{vision:true}},
        {id:geminiJudge,object:'model',owned_by:'gemini',type:'decisions',api_format:'systemone',
          supported_endpoints:['decisions'],context_length:262144},
      ]});
      const after=searchParams.get('after');
      if(!after)return Response.json({object:'list',has_more:true,last_id:jev,data:[
        null,{id:4,api_format:'systemone'},{id:'typesafe/bad\u001b',api_format:'systemone'},
        {id:'typesafe/missing',type:'decisions'},{id:'typesafe/wrong',api_format:'typesafe'},
        {id:'typesafe/excluded',api_format:'systemone'},{id:'other/model',api_format:'decisions'},first,
      ]},{headers:{'X-OmniRoute-Catalog-Status':'complete'}});
      if(after===jev)return Response.json({object:'list',has_more:false,data:status==='partial'?
        [{id:'openai/incomplete',api_format:'decisions'}]:decisionsRejection?[second,{...second,id:staleDecision}]:[second,second]},
        {headers:{'X-OmniRoute-Catalog-Status':status}});
    }
    if(request.method==='POST' && path===`${prefix}/systemone` && key==='Bearer fixture-systemone'){
      const body=await request.json();
      posts.push({path,body});
      postHeaders.push(new Headers(request.headers));
      const state=body && typeof body==='object' && 'state' in body?body.state:undefined;
      if(typeof state==='string'?!state.trim():!state || typeof state!=='object' || Array.isArray(state)){
        return Response.json({error:{message:'Invalid request',type:'invalid_request_error',code:'bad_request'}},{status:400});
      }
      if(!isSystemOneBatch(body))return new Response('Invalid System One batch',{status:400});
      const names=Object.keys(body.questions);
      const answers=Object.fromEntries(names.map(name=>[name,{type:'noul',noul:0.875}]));
      return Response.json({model:body.model,answers,usage:{input_tokens:15,output_tokens:names.length,cost:0.003}});
    }
    if(request.method==='POST' && path===`${prefix}/decisions` && key==='Bearer fixture-decisions'){
      const json=await request.text();
      // Model the pinned gateway's full serialized-byte limit before it parses or proxies.
      if(Buffer.byteLength(json)>4*1024*1024)return Response.json({error:{message:'Decisions request body exceeds 4194304 bytes',
        code:'payload_too_large'}},{status:413});
      const body:unknown=JSON.parse(json);
      posts.push({path,body});
      if(!isPredicateBatch(body)||!body.questions.length||body.questions.length>400){
        return Response.json({error:{message:'Expected 1 to 400 questions',code:'bad_request'}},{status:400});
      }
      if('model' in body&&body.model===staleDecision&&decisionsRejection){
        return Response.json({error:{message:decisionsRejection,type:'invalid_request_error',code:'bad_request'}},{status:400});
      }
      const answers=body.questions.map(({name})=>({name,type:'predicate',probability:name==='check400'?0.25:0.625}));
      return Response.json({model:luna,answers,usage:{input_tokens:9,output_tokens:answers.length}});
    }
    return new Response('Unexpected endpoint or credential',{status:401});
  }});
  origin=`http://127.0.0.1:${server.port}`;
});
afterAll(()=>{server?.stop(true);});

function createRegistry(storage:AuthStorage){
  return new ModelRegistry(storage,join(root,'models.yml'),{
    settings:runtimeSettings,ignoreLocalModelConfig:true,cacheDbPath:join(root,'models.db'),
    fetch:async()=>{throw new Error('Unexpected registry network request');},
  });
}

async function openRegistry(registry:ModelRegistry,exclude='*/excluded',source=root):Promise<JudgmentHost>{
  const handlers=new Map<string,Function>(),commands=new Map<string,Function>();
  const notices:JudgmentHost['notices']=[];
  let selected:Model|undefined,interval:(()=>Promise<unknown>)|undefined;
  const ctx={modelRegistry:registry,models:{current:()=>selected},isIdle:()=>true,hasUI:false,
    sessionManager:{getSessionId:()=>'fixture-session'},
    setInterval:(callback:()=>Promise<unknown>)=>{interval=callback;return 1;},
    clearTimer:()=>{interval=undefined;},
    ui:{notify:(message:string,type:string)=>notices.push({message,type})}};
  const pending:{name:string;config:ProviderConfig}[]=[];
  const pi={on:handlers.set.bind(handlers),
    registerCommand:(name:string,command:{handler:Function})=>commands.set(name,command.handler),
    setModel:async(model:Model)=>{selected=model;return true;},
    registerProvider(name:string,config:ProviderConfig){pending.push({name,config});}};
  await installOmniRoute(pi as unknown as ExtensionAPI,{
    OMNIROUTE_BASE_URL:origin+prefix,OMNIROUTE_API_KEY:'fixture-env',OMNIROUTE_JUDGMENTS:'true',
    OMNIROUTE_INCLUDE:'typesafe/*,openai/*,nace/*,openrouter/*,liquid/*,ollama-local/*,gemini/*,aisenseapi/*,eu-jev/*',OMNIROUTE_EXCLUDE:exclude,OMNIROUTE_TIMEOUT_MS:'2000',
  },loopbackFetch as typeof fetch);
  // OMP clears the path's shared aliases after the factory returns, before draining its queue.
  registry.syncExtensionSources([source]);
  registry.clearSourceRegistrations(source);
  pi.registerProvider=(name,config)=>{
    if(config.apiKey){
      assert.equal(config.apiKey,'OMNIROUTE_API_KEY');
      providers.set(name,config);
    }
    registry.registerProvider(name,{...config,...(config.apiKey?{apiKey:keys.get(name)}:{})},source);
  };
  for(const {name,config} of pending)pi.registerProvider(name,config);
  pending.length=0;
  return {
    notices,
    start:async()=>{
      selected=registry.find('omniroute',luna);
      await handlers.get('session_start')!({type:'session_start'},ctx);
    },
    periodic:async()=>{assert.ok(interval);await interval();},
    command:async(name:string)=>{
      notices.length=0;
      await commands.get('omniroute')!(name,ctx);
    },
    shutdown:async()=>{await handlers.get('session_shutdown')!({type:'session_shutdown'},ctx);},
  };
}

beforeEach(async()=>{
  posts.length=0;postHeaders.length=0;status='complete';failedKey=undefined;decisionsRejection=undefined;
  root=await mkdtemp(join(tmpdir(),'omp-judgment-'));
  restoreDirs=__saveDirsForTests();
  setAgentDir(root);
  auth=await AuthStorage.create(':memory:');
  runtimeSettings=Settings.isolated();
  registry=createRegistry(auth);
  host=await openRegistry(registry);
  await registry.refreshRuntimeProviders('online');
  discoveryKeys.clear();chatDiscoveryKeys.clear();
},10000);

afterEach(async()=>{
  try {await host?.shutdown();}
  finally {
    registry?.clearSourceRegistrations(root);providers.clear();auth?.close();
    closeModelCache();restoreDirs();
    await rm(root,{recursive:true,force:true});
  }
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
    expect(registry.find(provider,id)).toMatchObject({kind:'judge',input:provider===decisions?['text','image']:['text'],supportsTools:false,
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

test('selector warnings survive registration without capping other System One judges or rewriting wire IDs',async()=>{
  const ai='aisenseapi/tev1',eu='eu-jev/eu-jeff-latest';
  judgeFetch=async()=>Response.json({data:[first,second,{...first,id:ai,owned_by:'aisenseapi'},{...first,id:eu,owned_by:'eu-jev'}]});
  try{
    await registry.refreshRuntimeProviders('online');
    expect(registry.find(systemone,ai)?.name).toContain('4 questions');
    expect(registry.find(systemone,eu)?.name).toContain('retries may be billed');
    for(const model of [ai,eu,jev]){
      const count=model===ai?4:5;
      const questions=Object.fromEntries(Array.from({length:count},(_,i)=>[`q${i}`,ready.ready]));
      const {answers}=await nativeJudge(systemone,model).judge({state:'fixture',questions},{signal:AbortSignal.timeout(3000)});
      expect(Object.keys(answers)).toHaveLength(count);
      expect(posts.splice(0)).toEqual([{path:`${prefix}/systemone`,body:{model,state:'fixture',questions}}]);
    }
  }finally{judgeFetch=undefined;}
});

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

for(const [label,rejection,shouldCoolDown] of [
  ['standard unknown model',`Unknown model: ${staleDecision}.`,true],
  ['different model ID',`Unknown model: ${staleDecision}-other.`,false],
  // OMP requires "unknown model" to be adjacent; OmniRoute inserts "Decisions".
  ['gateway Decisions wording',`Unknown Decisions model: ${staleDecision}. POST /v1/decisions serves "${luna}"; `+
    'System One models (typesafe/…, jev-*, openrouter/…) use POST /v1/systemone.',false],
] as const){
  test(`judge falls back after 400 and ${shouldCoolDown?'cools down':'does not cool down'} for ${label}`,async()=>{
    // Use the live host judge chain rather than createNativeJudge alone: cooldown spans calls.
    const settings=Settings.isolated({modelRoles:{judge:`${decisions}/${staleDecision}`},
      'retry.fallbackChains':{judge:[`${systemone}/${jev}`]}});
    decisionsRejection=rejection;
    await registry.refreshRuntimeProviders('online');
    expect(registry.find(decisions,staleDecision)?.kind).toBe('judge');
    const judge=resolveJudge({settings,registry,purpose:'fixture-judge-cooldown'});
    for(const sample of [1,2]){
      const result=await judge.judge({state:{sample},questions:{ready:{type:'noul',instructions:'Ready?'}}},
        {signal:AbortSignal.timeout(3000)});
      expect(result).toMatchObject({model:jev,answers:{ready:{type:'noul',noul:0.875}}});
    }
    const lead=`${prefix}/decisions`,fallback=`${prefix}/systemone`;
    expect(posts).toEqual((shouldCoolDown
      ?[lead,fallback,fallback]:[lead,fallback,lead,fallback]).map(path=>({path,
        body:expect.objectContaining({model:path===lead?staleDecision:jev})})));
  },10000);
}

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

test('the OMP judge role sends native Decisions images after text without changing questions',async()=>{
  const settings=Settings.isolated({modelRoles:{judge:`${decisions}/${luna}`}});
  const judge=resolveJudge({settings,registry,purpose:'fixture-native-decision-images'});
  const result=await judge.judge({state:{scene:'square'},
    images:[png,{...png,mimeType:'IMAGE/PNG',detail:'high'}],questions:ready},{signal:AbortSignal.timeout(3000)});
  expect(result.answers.ready).toEqual({type:'noul',noul:0.625});
  expect(posts).toEqual([{path:`${prefix}/decisions`,body:{model:luna,input:[{role:'user',content:[
    {type:'input_text',text:'{"scene":"square"}'},
    {type:'input_image',image_url:`data:image/png;base64,${png.data}`},
    {type:'input_image',image_url:`data:image/png;base64,${png.data}`,detail:'high'},
  ]}],questions:[{name:'ready',type:'predicate',instructions:'Ready?'}]}}]);
});

test('native Decisions applies decoded image limits before any gateway request',async()=>{
  const judge=nativeJudge(decisions,luna);
  const before=httpRequests;
  const image=(bytes:number)=>({...png,data:Buffer.alloc(bytes).toString('base64')});
  const mib=1024*1024;
  for(const [images,message] of [
    [[image(1.5*mib+1)],/accepts images up to/],
    [Array(3).fill(image(mib)),/image bytes per request/],
    [Array(9).fill(png),/at most 8 images/],
    [[{...png,mimeType:'image/svg+xml'}],/does not accept/],
    [[{...png,data:'not base64!'}],/base64/],
  ] as const){
    await assert.rejects(judge.judge({state:'Check image',images,questions:ready},{signal:AbortSignal.timeout(3000)}),message);
  }
  expect(httpRequests).toBe(before);
});

test('native Decisions keeps unknown aliases and System One text-only',async()=>{
  decisionsRejection='Unknown Decisions model';
  await registry.refreshRuntimeProviders('online');
  const before=httpRequests;
  for(const [provider,id] of [[decisions,staleDecision],[systemone,jev]]){
    await assert.rejects(nativeJudge(provider,id).judge({state:'Check image',images:[png],questions:ready},
      {signal:AbortSignal.timeout(3000)}),/does not support image inputs/);
  }
  expect(httpRequests).toBe(before);
});

test('native Decisions propagates a full-body 413 without retry, including encoded images and UTF-8 questions',async()=>{
  const judge=nativeJudge(decisions,luna);
  const before=httpRequests;
  // Both images fit the decoded limits. Their base64 plus UTF-8 input and instructions exceeds 4 MiB,
  // even though counting decoded bytes or counting UTF-16 code units would miss the overflow.
  const image={...png,data:Buffer.alloc(1024*1024).toString('base64')};
  const evidence='界'.repeat(256*1024);
  await assert.rejects(judge.judge({state:evidence,images:[image,image],
    questions:{ready:{type:'noul',instructions:evidence}}},{signal:AbortSignal.timeout(3000)}),
  {status:413,code:'payload_too_large'});
  expect(httpRequests-before).toBe(1);
  expect(posts).toEqual([]);
});

async function expectDecisionSplit(state:string){
  const names=Array.from({length:401},(_,i)=>`check${i}`);
  const questions=Object.fromEntries(names.map(name=>[name,{type:'noul' as const,instructions:`Did ${name} pass?`}]));
  const result=await nativeJudge(decisions,luna).judge({state,questions},{signal:AbortSignal.timeout(3000)});
  const batches=posts.map(({path,body})=>{
    expect(path).toBe(`${prefix}/decisions`);
    expect(body).toMatchObject({model:luna,input:state});
    assert.ok(isPredicateBatch(body));
    return body.questions.map(question=>question.name);
  });
  expect(batches.map(batch=>batch.length).sort((a,b)=>a-b)).toEqual([1,400]);
  expect(batches.flat().sort()).toEqual([...names].sort());
  expect(result.answers).toEqual(Object.fromEntries(names.map((name,i)=>[name,{type:'noul',noul:i===400?0.25:0.625}])));
  expect(result.usage).toMatchObject({input:18,output:401,totalTokens:419});
}

test('native Decisions splits 401 questions within the gateway cap and merges every answer and token count',async()=>{
  await expectDecisionSplit('Test run');
});

async function retireNeighbor(source:string){
  const storage=await AuthStorage.create(':memory:');
  const other=createRegistry(storage);
  try {
    const neighbor=await openRegistry(other,undefined,source);
    try {
      await neighbor.start();
      expect(other.find(decisions,luna)?.kind).toBe('judge');
    } finally {await neighbor.shutdown();}
  } finally {
    other.clearSourceRegistrations(source);
    storage.close();
  }
  return other;
}

async function expectCapAcrossNeighborUnload(){
  await retireNeighbor(join(root,'neighbor'));
  // createNativeJudge snapshots the rules. No refresh or pre-existing judge may rescue this call.
  await expectDecisionSplit('After neighbor unload');
  const retained=registry.find(decisions,luna)!;
  expect(resolveJudgmentImageInput(retained)).toMatchObject({maxTotalBytes:2*1024*1024});
  registry.clearSourceRegistrations(root);
  expect(registry.find(decisions,luna)).toBeUndefined();
  expect(resolveJudgmentQuestionsMax(retained)).toBeUndefined();
  expect(resolveJudgmentImageInput(retained)).toBeUndefined();
}

test('[R23] a new Decisions judge retains the 400 cap after another registry unloads, only until final clear',async()=>{
  await host.start();
  await expectCapAcrossNeighborUnload();
},10000);

test('[PR19] before session_start a discovered Decisions registry retains the 400+1 split across neighbor unload until final clear',async()=>{
  expect(registry.find(decisions,luna)?.kind).toBe('judge');
  await expectCapAcrossNeighborUnload();
},10000);

test('[PR19] exact Decisions attachment after a same-source drain restores 400+1 through another unload without reviving the neighbor',async()=>{
  const retained=registry.find(decisions,luna);
  assert.ok(retained);
  const retired=await retireNeighbor(root);
  expect(retired.getDiscoveryProviderId(decisions)).toBeUndefined();
  expect(registry.find(decisions,luna)?.kind).toBe('judge');
  // Both aliases are gone. Until A attaches, the shared table cannot identify a live owner.
  expect(resolveJudgmentQuestionsMax(retained)).toBeUndefined();

  await host.start();
  await expectDecisionSplit('After exact attachment');
  expect(retired.getDiscoveryProviderId(decisions)).toBeUndefined();
  posts.length=0;
  await expectCapAcrossNeighborUnload();
  expect(retired.getDiscoveryProviderId(decisions)).toBeUndefined();
},10000);

test('[R23] removing Decisions alone leaves no gateway cap on a disabled same-ID configured provider',async()=>{
  await host.shutdown();
  registry.clearSourceRegistrations(root);
  const path=join(root,'models.yml'),settings=Settings.isolated();
  await writeFile(path,JSON.stringify({providers:{[decisions]:{
    api:'openai-decisions',baseUrl:origin+'/configured/v1',apiKey:'fixture-configured',
    discovery:{type:'openai-models-list'},models:[{id:'configured-judge',kind:'judge'}],
  }}}));
  registry=new ModelRegistry(auth,path,{settings,fetch:async()=>{throw new Error('Unexpected registry network request');}});
  expect(registry.getDiscoverableProviders()).toContain(decisions);
  const configured=registry.find(decisions,'configured-judge');
  assert.ok(configured);
  expect(resolveJudgmentQuestionsMax(configured)).toBeUndefined();

  host=await openRegistry(registry);
  expect(resolveJudgmentQuestionsMax(configured)).toBe(400);
  cfgDisabledProviders.set(settings,[decisions]);
  await host.start();
  try {
    registry.unregisterProvider(decisions);
    expect(registry.find('omniroute',luna)?.kind).toBe('chat');
    expect(registry.getDiscoveryProviderId(decisions)).toBe(decisions);
    expect(registry.getDiscoverableProviders()).not.toContain(decisions);
    cfgDisabledProviders.set(settings,[]);
    const restored=registry.find(decisions,'configured-judge');
    assert.ok(restored);
    expect(restored.baseUrl).toBe(origin+'/configured/v1');
    expect(resolveJudgmentQuestionsMax(restored)).toBeUndefined();
  } finally {
    // A failed assertion must not leak a restored process-wide rule to the next case.
    cfgDisabledProviders.set(settings,[]);
    registry.unregisterProvider(decisions);
  }
},10000);

for(const id of drex){
  test(`[R24] ${id} splits 513 System One questions and describes inline media on both requests`,async()=>{
    status='drex';
    await host.start();
    const names=Array.from({length:513},(_,i)=>`item${i}`);
    const questions=Object.fromEntries(names.map(name=>[name,{type:'noul' as const,instructions:`Is ${name} present?`}]));
    const state={notes:['Scan data:image/png;base64,AAAA here','data:text/plain;base64,aGk=']};
    const result=await nativeJudge(systemone,id).judge({state,questions},{signal:AbortSignal.timeout(3000)});
    const batches=posts.map(({path,body})=>{
      expect(path).toBe(`${prefix}/systemone`);
      assert.ok(isSystemOneBatch(body));
      expect(body).toMatchObject({model:id,state:{notes:['Scan [image/png base64 data URL] here','data:text/plain;base64,aGk=']}});
      return Object.keys(body.questions);
    });
    expect(batches.map(batch=>batch.length).sort((a,b)=>a-b)).toEqual([1,512]);
    expect(batches.flat().sort()).toEqual([...names].sort());
    expect(result).toMatchObject({api:'nace-systemone',provider:systemone,model:id,usage:{input:30,output:513}});
    expect(Object.keys(result.answers).sort()).toEqual(names.sort());
  },10000);
}

test('Liquid, Jev and mirrored System One rows preserve the exact vendor selector and inline media',async()=>{
  status='drex';
  await host.start();
  const state={note:'Scan data:image/png;base64,AAAA here'};
  const questions={ready:{type:'noul' as const,instructions:'Ready?'}};
  for(const id of [jev,mirrored,liquid]){
    const result=await nativeJudge(systemone,id).judge({state,questions},{signal:AbortSignal.timeout(3000)});
    expect(result).toMatchObject({api:id===mirrored?'stencil-systemone':'typesafe',provider:systemone,model:id,answers:{ready:{type:'noul',noul:0.875}}});
  }
  expect(posts).toEqual([jev,mirrored,liquid].map(model=>({path:`${prefix}/systemone`,body:{model,state,questions}})));
},10000);

test('startup and manual refresh reapply exclusions to both freshly cached judge providers',async()=>{
  await host.shutdown();
  registry.clearSourceRegistrations(root);
  closeModelCache();
  registry=createRegistry(auth);
  host=await openRegistry(registry,`*/excluded,${jev}`);
  await registry.refreshRuntimeProviders('offline');
  expect(discoveryKeys.size).toBe(0);
  expect(registry.find(systemone,jev)?.kind).toBe('judge');
  expect(registry.find(decisions,luna)?.kind).toBe('judge');

  for(const refresh of [host.start,()=>host.command('status refresh')]){
    discoveryKeys.clear();
    await refresh();
    expect([...discoveryKeys].sort()).toEqual(['Bearer fixture-decisions','Bearer fixture-systemone']);
    expect(registry.find(systemone,jev)).toBeUndefined();
    expect(registry.getProviderModels(decisions).map(row=>row.id)).toEqual([luna]);
  }
  const result=await nativeJudge(decisions,luna).judge({state:'Test run',questions:{ready:{type:'noul',instructions:'Ready?'}}},
    {signal:AbortSignal.timeout(3000)});
  expect(result.answers.ready).toEqual({type:'noul',noul:0.625});
},10000);

const liveRefreshes={
  manual:()=>host.command('status refresh'),
  periodic:()=>host.periodic(),
  'host-initiated':()=>registry.refreshRuntimeProviders('online'),
};

async function expectJudgeDiscovery(refresh:()=>Promise<void>,disabled:string[],allowed:string[]){
  cfgDisabledProviders.set(runtimeSettings,disabled);
  discoveryKeys.clear();chatDiscoveryKeys.clear();host.notices.length=0;
  await refresh();
  expect([...discoveryKeys]).toEqual(allowed);
  expect([...chatDiscoveryKeys]).toEqual(['Bearer fixture-chat']);
  expect(host.notices.filter(({type})=>type==='warning' || type==='error')).toEqual([]);
  // A timer can record a failed probe without notifying until the next status command.
  await host.command('status');
  expect(host.notices.at(-1)?.type).toBe('info');
  expect(host.notices.at(-1)?.message).not.toMatch(/judgment refresh failed/i);
}

test('[PR19] session startup skips disabled runtime judge catalogs without a failure warning',async()=>{
  await expectJudgeDiscovery(host.start,[systemone,decisions],[]);
},10000);

for(const [mode,refresh] of Object.entries(liveRefreshes)){
  test(`[PR19] ${mode} discovery honors live, independent runtime judge toggles without failure warnings`,async()=>{
    await host.start();
    await expectJudgeDiscovery(refresh,[systemone,decisions],[]);
    await expectJudgeDiscovery(refresh,[decisions],['Bearer fixture-systemone']);
    await expectJudgeDiscovery(refresh,[systemone],['Bearer fixture-decisions']);
  },10000);
}

test('[S-12] unreadable attached settings prevent authenticated discovery without evicting cached models',async()=>{
  await host.start();
  const inputs=registry.mirrorInputs;
  registry.mirrorInputs=()=>{throw new Error('private host settings detail');};
  try {
    for(const refresh of Object.values(liveRefreshes)){
      const before=httpRequests;
      await refresh();
      await host.command('status');
      expect(httpRequests).toBe(before);
      expect(registry.find('omniroute',luna)?.kind).toBe('chat');
      expect(registry.find(systemone,jev)?.kind).toBe('judge');
      expect(registry.find(decisions,luna)?.kind).toBe('judge');
      const status=host.notices.at(-1)!;
      expect(status.type).toBe('warning');
      expect(status.message).toMatch(/settings could not be read.*discovery was skipped/i);
      expect(status.message).not.toMatch(/private host|gateway unreachable|credentials rejected|shadow/i);
    }
  } finally {registry.mirrorInputs=inputs;}
  discoveryKeys.clear();chatDiscoveryKeys.clear();
  await host.command('status refresh');
  expect([...chatDiscoveryKeys]).toEqual(['Bearer fixture-chat']);
  expect([...discoveryKeys].sort()).toEqual(['Bearer fixture-decisions','Bearer fixture-systemone']);
  expect(host.notices.at(-1)?.type).toBe('info');
  expect(host.notices.at(-1)?.message).not.toMatch(/settings could not be read|refresh failed/i);
},10000);

for(const [provider,original,row] of [
  ['omniroute',luna,{type:'chat'}],[systemone,jev,first],[decisions,luna,second],
] as const){
  test(`${provider} checks live settings before each continuation and before publishing a final page`,async()=>{
    await host.start();
    const inputs=registry.mirrorInputs;
    for(const more of [true,false])for(const unreadable of [false,true]){
      const cursors:(string|null)[]=[];
      catalogPage=url=>{
        const after=url.searchParams.get('after');
        cursors.push(after);
        if(after)return Response.json({data:[{...row,id:'openai/unwanted'}]});
        if(unreadable)registry.mirrorInputs=()=>{throw new Error('private settings detail');};
        else cfgDisabledProviders.set(runtimeSettings,[provider]);
        return Response.json({data:[{...row,id:'openai/new'}],has_more:more,last_id:'openai/new'});
      };
      try{
        await registry.refreshDiscoverableProviders([provider],'online');
      }finally{
        catalogPage=undefined;
        registry.mirrorInputs=inputs;
        cfgDisabledProviders.set(runtimeSettings,[]);
      }
      expect(cursors).toEqual([null]);
      expect(registry.getProviderModels(provider).map(model=>model.id)).toEqual([original]);
      expect(registry.getProviderDiscoveryState(provider)?.error).not.toContain('private settings detail');
    }
    await host.command('status refresh');
    expect(host.notices.at(-1)?.type).toBe('info');
  },10000);
}

for(const action of ['shutdown','unregister','replace','clear','removal with a disabled peer']){
  test(`${action} cancels a stalled judge catalog and rejects calls through the retired callback`,async()=>{
    await host.start();
    const discover=providers.get(systemone)!.fetchDynamicModels!;
    const entered=Promise.withResolvers<void>();
    let cancelled=false,calls=0;
    judgeFetch=async()=>{
      if(++calls>1)return Response.json({data:[]});
      return new Response(new ReadableStream({
        pull(){entered.resolve();},
        cancel(){cancelled=true;},
      },{highWaterMark:0}));
    };
    const participants=[discover(keys.get(systemone))];
    if(action==='removal with a disabled peer')participants.push(providers.get(decisions)!.fetchDynamicModels!(keys.get(systemone)));
    const pending=Promise.allSettled(participants);
    try{
      await Promise.race([entered.promise,pending.then(()=>{throw new Error('Expected stalled judge catalog');})]);
      if(action==='shutdown')await host.shutdown();
      if(action==='removal with a disabled peer')cfgDisabledProviders.set(runtimeSettings,[decisions]);
      if(action==='unregister' || action==='removal with a disabled peer')registry.unregisterProvider(systemone);
      if(action==='clear')registry.clearSourceRegistrations(root);
      if(action==='replace')registry.registerProvider(systemone,{...providers.get(systemone),fetchDynamicModels:async()=>[]},root);
      // Mirror delivery is batched into the next microtask, not the HTTP deadline.
      await nextTurn();
      expect(cancelled).toBe(true);
      for(const result of await pending)expect(result).toMatchObject({status:'rejected',reason:{code:'cancelled'}});
      await assert.rejects(discover(keys.get(systemone)),{code:'cancelled'});
      expect(calls).toBe(1);
    }finally{
      judgeFetch=undefined;
      cfgDisabledProviders.set(runtimeSettings,[]);
    }
    if(action==='shutdown'){
      discoveryKeys.clear();
      await host.start();
      expect(discoveryKeys.has('Bearer fixture-systemone')).toBe(true);
      expect(registry.find(systemone,jev)?.kind).toBe('judge');
    }
  },10000);
}

for(const change of ['disabled','removed'])test(`a shared judge read continues only for the survivor when one provider is ${change}`,async()=>{
  await host.start();
  const cursors:(string|null)[]=[];
  catalogPage=url=>{
    const after=url.searchParams.get('after');
    cursors.push(after);
    if(after)return Response.json({data:[second]});
    if(change==='removed')registry.unregisterProvider(systemone);
    else cfgDisabledProviders.set(runtimeSettings,[systemone]);
    return Response.json({data:[first],has_more:true,last_id:jev});
  };
  try{
    const [disabled,enabled]=await Promise.allSettled([systemone,decisions].map(id=>
      providers.get(id)!.fetchDynamicModels!(keys.get(decisions))));
    expect(cursors).toEqual([null,jev]);
    expect(disabled.status).toBe('rejected');
    assert.equal(enabled.status,'fulfilled');
    expect(enabled.value.map(model=>model.id)).toEqual([luna]);
  }finally{
    catalogPage=undefined;
    cfgDisabledProviders.set(runtimeSettings,[]);
  }
},10000);

test('[D15] initialized settings deny unbound chat and judge discovery without suppressing independently enabled attached settings',async()=>{
  const global=await Settings.init({cwd:root,agentDir:root,inMemory:true});
  try{
    for(const disabled of [['omniroute',systemone],[decisions],[]]){
      cfgDisabledProviders.set(global,disabled);
      discoveryKeys.clear();chatDiscoveryKeys.clear();
      await registry.refreshRuntimeProviders('online');
      expect([...chatDiscoveryKeys]).toEqual(disabled.includes('omniroute')?[]:['Bearer fixture-chat']);
      expect([...discoveryKeys].sort()).toEqual([
        ...(!disabled.includes(decisions)?['Bearer fixture-decisions']:[]),
        ...(!disabled.includes(systemone)?['Bearer fixture-systemone']:[]),
      ]);
    }
    cfgDisabledProviders.set(global,['omniroute',systemone,decisions]);
    await host.start();
    discoveryKeys.clear();chatDiscoveryKeys.clear();
    await registry.refreshRuntimeProviders('online');
    expect([...chatDiscoveryKeys]).toEqual(['Bearer fixture-chat']);
    expect([...discoveryKeys].sort()).toEqual(['Bearer fixture-decisions','Bearer fixture-systemone']);
  }finally{resetSettingsForTest();}
});

for(const [provider,pathname,id] of [['omniroute',`${prefix}/models`,luna],[systemone,`${prefix}/systemone/models`,jev]] as const){
  test(`[D15] sessionless ${provider} stops at the first page when the initialized scope disables it`,async()=>{
    const global=await Settings.init({cwd:root,agentDir:root,inMemory:true});
    const requests:string[]=[];
    catalogPage=url=>{
      requests.push(url.pathname);
      cfgDisabledProviders.set(global,[provider]);
      return Response.json({data:[provider==='omniroute'?{id}:first],has_more:true,last_id:id});
    };
    try {
      await assert.rejects(providers.get(provider)!.fetchDynamicModels!(keys.get(provider)),/disabled|no longer active/);
      expect(requests).toEqual([pathname]);
    }finally{catalogPage=undefined;resetSettingsForTest();}
  });
}

test('[D15] an unreadable attached settings scope refuses authenticated primary and judge discovery',async()=>{
  await host.start();
  const read=registry.mirrorInputs;
  registry.mirrorInputs=()=>{throw new Error('Unreadable settings fixture');};
  const before=httpRequests;
  try {
    for(const provider of ['omniroute',systemone,decisions]){
      await assert.rejects(providers.get(provider)!.fetchDynamicModels!(keys.get(provider)),/provider settings could not be read/i);
    }
    expect(httpRequests).toBe(before);
  }finally{registry.mirrorInputs=read;}
});

test('[PR19] disabling the live runtime chat provider stops primary catalog GETs until re-enabled',async()=>{
  await host.start();
  for(const disabled of [true,false]){
    cfgDisabledProviders.set(runtimeSettings,disabled?['omniroute']:[]);
    for(const refresh of Object.values(liveRefreshes)){
      chatDiscoveryKeys.clear();
      await refresh();
      expect([...chatDiscoveryKeys]).toEqual(disabled?[]:['Bearer fixture-chat']);
    }
  }
},10000);

test('[PR19] disabling chat during lifecycle credential resolution skips HTTP without failure or shadow warnings and refreshes after re-enable',async()=>{
  await host.start();
  cfgDisabledProviders.set(runtimeSettings,[systemone,decisions]);
  chatDiscoveryKeys.clear();
  const before=httpRequests;
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  auth.keys.setResolver(async config=>{
    if(config==='fixture-chat'){entered.resolve();await release.promise;}
    return config;
  });
  const refresh=host.command('status refresh');
  try {
    await Promise.race([entered.promise,refresh.then(()=>{throw new Error('Expected pending primary credential resolution');})]);
    cfgDisabledProviders.set(runtimeSettings,[systemone,decisions,'omniroute']);
  } finally {
    release.resolve();
    await refresh;
  }
  const expectNoFailure=()=>{
    expect(host.notices.map(({type})=>type)).toEqual(['info']);
    expect(host.notices[0].message).not.toMatch(/refresh failed|did not accept|did not invoke|shadow/i);
  };
  expect(httpRequests).toBe(before);
  expectNoFailure();
  await host.command('status');
  expectNoFailure();
  expect(httpRequests).toBe(before);

  cfgDisabledProviders.set(runtimeSettings,[systemone,decisions]);
  await host.command('status refresh');
  expect([...chatDiscoveryKeys]).toEqual(['Bearer fixture-chat']);
  expect(registry.getProviderDiscoveryState('omniroute')).toMatchObject({status:'ok',stale:false,source:'provider',models:[luna]});
  expectNoFailure();
},10000);

test('a failed Decisions refresh warns separately while System One updates and chat remains ready',async()=>{
  failedKey='Bearer fixture-decisions';
  status='empty';
  await host.start();
  expect(host.notices.some(({message,type})=>type==='warning' && /decisions/i.test(message))).toBe(true);
  expect(registry.getProviderModels(systemone)).toEqual([]);
  expect(registry.find(decisions,luna)?.kind).toBe('judge');
  for(const command of ['status refresh','status']){
    await host.command(command);
    const summary=host.notices.map(({message})=>message).join('\n');
    expect(summary).toMatch(/Catalog freshness: unconfirmed/i);
    expect(summary).toMatch(/Chat interception: ready/i);
    expect(host.notices.some(({message,type})=>type==='warning' && /decisions/i.test(message))).toBe(true);
    expect(registry.find('omniroute',luna)?.kind).toBe('chat');
    expect(registry.find(decisions,luna)?.kind).toBe('judge');
  }
  failedKey=undefined;status='complete';
  await host.command('status refresh');
  expect(host.notices.at(-1)?.type).toBe('info');
  expect(registry.find(systemone,jev)?.kind).toBe('judge');
},10000);

test('a malformed nonempty judge snapshot retains both rosters but a genuine empty one removes them',async()=>{
  status='malformed';
  await registry.refreshRuntimeProviders('online');
  expect([...discoveryKeys].sort()).toEqual(['Bearer fixture-decisions','Bearer fixture-systemone']);
  expect(registry.getProviderModels(systemone).map(row=>row.id)).toEqual([jev]);
  expect(registry.getProviderModels(decisions).map(row=>row.id)).toEqual([luna]);
  status='empty';
  await registry.refreshRuntimeProviders('online');
  expect(registry.getProviderModels(systemone)).toEqual([]);
  expect(registry.getProviderModels(decisions)).toEqual([]);
},10000);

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

test('ollama-local System One rows use native ollama-systemone with image input and 64-question cap; Gemini Decisions keeps 262k context',async()=>{
  status='drex';
  try {
    await registry.refreshRuntimeProviders('online');
    const ollama=registry.find(systemone,ollamaJudge);
    expect(ollama).toMatchObject({id:ollamaJudge,api:'ollama-systemone',kind:'judge',input:['text','image']});
    expect(resolveJudgmentQuestionsMax(ollama!)).toBe(64);
    const gemini=registry.find(systemone,geminiJudge);
    expect(gemini).toMatchObject({id:geminiJudge,api:'typesafe',kind:'judge',contextWindow:262144});
    posts.length=0;
    const judge=createNativeJudge(ollama!,{apiKey:'fixture-systemone',fetch:loopbackFetch});
    const answer=await judge.judge({state:'Inspect screenshot',images:[png],questions:ready});
    expect(answer.answers.ready).toMatchObject({type:'noul',noul:0.875});
    expect(posts).toHaveLength(1);
    expect(posts[0]!.path).toBe(`${prefix}/systemone`);
    expect(posts[0]!.body).toMatchObject({model:ollamaJudge,images:[png.data]});
  } finally {status='complete';}
},10000);

test('openrouter/* SystemOne judges use stencil-systemone portable question remapping and block image inputs before v1SystemOneSchema rejects array state',async()=>{
  status='drex';
  try {
    await registry.refreshRuntimeProviders('online');
    const vision=registry.find(systemone,openrouterVision);
    expect(vision).toMatchObject({id:openrouterVision,api:'stencil-systemone',kind:'judge',input:['text']});
    const textOnly=registry.find(systemone,mirrored);
    expect(textOnly).toMatchObject({id:mirrored,api:'stencil-systemone',kind:'judge',input:['text']});
    const customRow=registry.find(systemone,openrouterCustom);
    expect(customRow).toMatchObject({id:openrouterCustom,api:'typesafe',kind:'judge',input:['text']});

    posts.length=0;postHeaders.length=0;
    const judge=createNativeJudge(vision!,{apiKey:'fixture-systemone',fetch:loopbackFetch});
    const answer=await judge.judge({
      state:{panel:'checkout'},
      questions:{'ready.check/1':{type:'noul',instructions:'Is checkout visible?'}},
    },{signal:AbortSignal.timeout(3000)});
    expect(answer).toMatchObject({
      api:'stencil-systemone',
      provider:systemone,
      model:openrouterVision,
      answers:{'ready.check/1':{type:'noul',noul:0.875}},
    });
    expect(posts).toHaveLength(1);
    expect(posts[0]!.path).toBe(`${prefix}/systemone`);
    expect(posts[0]!.body).toEqual({
      model:openrouterVision,
      state:{panel:'checkout'},
      questions:{q0:{type:'noul',instructions:'Is checkout visible?'}},
    });
    expect(Object.hasOwn(posts[0]!.body as object,'assets')).toBe(false);
    expect(postHeaders[0]!.get('typesafe-danger-zone-images')).toBeNull();

    // All openrouter/* SystemOne rows (including vision-advertising and custom:true) reject images locally before HTTP dispatch.
    const before=httpRequests;
    for(const blocked of [openrouterVision,mirrored,openrouterCustom]){
      await assert.rejects(
        nativeJudge(systemone,blocked).judge({state:'Inspect',images:[png],questions:ready},{signal:AbortSignal.timeout(3000)}),
        /does not support image inputs/,
      );
    }
    expect(httpRequests).toBe(before);
  } finally {status='complete';}
},10000);
