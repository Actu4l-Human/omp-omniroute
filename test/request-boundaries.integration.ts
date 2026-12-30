import {expect,test} from 'bun:test';
import {createHash} from 'node:crypto';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Agent} from '@oh-my-pi/pi-agent-core';
import {AuthStorage,isBillingCapUsageLimit,shouldSendServiceTier,streamSimple,type Context,type Effort,type Model,type SimpleStreamOptions} from '@oh-my-pi/pi-ai';
import {Flag,is as hasErrorFlag,isContextOverflow,status as errorStatus} from '@oh-my-pi/pi-ai/error';
import {type} from '@oh-my-pi/omptype';
import * as builtins from '@oh-my-pi/pi-ai/providers/register-builtins';
import {sendsImageInputOnWire} from '@oh-my-pi/pi-ai/providers/vision-guard';
import {buildModel} from '@oh-my-pi/pi-catalog/build';
import {closeModelCache} from '@oh-my-pi/pi-catalog/model-cache';
import {clampThinkingLevelForModel,getSupportedEfforts} from '@oh-my-pi/pi-catalog/model-thinking';
import {createAgentSession,type ExtensionAPI,type ProviderConfig} from '@oh-my-pi/pi-coding-agent';
import {Settings} from '@oh-my-pi/pi-coding-agent/config/settings';
import {ModelRegistry} from '@oh-my-pi/pi-coding-agent/config/model-registry';
import type {SessionHeader} from '@oh-my-pi/pi-coding-agent/session/session-entries';
import {SessionManager} from '@oh-my-pi/pi-coding-agent/session/session-manager';
import {buildSessionMetadata} from '@oh-my-pi/pi-coding-agent/session/session-metadata';
import {__saveDirsForTests,setAgentDir,Snowflake} from '@oh-my-pi/pi-utils';
import {mapCatalog,readConfig} from '../src/catalog.ts';
import {installOmniRoute} from '../src/install.ts';
import {registerOmniRouteProvider,type Registration} from '../src/registration.ts';
import {createOmniRouteStream} from '../src/reported-cost.ts';

const env={OMNIROUTE_BASE_URL:'http://127.0.0.1:20128/v1',OMNIROUTE_API_KEY:'fixture-key',
  OMNIROUTE_INSPECT_REQUESTS:'true',OMNIROUTE_TIMEOUT_MS:'1000'};
const config=readConfig(env);
const context:Context={messages:[{role:'user',content:'Hello',timestamp:1}]};
const priced={id:'fixture-chat',pricing:{input:1,output:2}};
const [chat,responses]=mapCatalog({data:[priced,{id:'codex/gpt-6.1-sol',api_format:'responses'}]},config)
  .models.map(row=>buildModel({...row,api:row.api!,provider:'omniroute',baseUrl:config.baseUrl}));
const pixelPng='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const frame=(value:unknown)=>`data: ${JSON.stringify(value)}\n\n`;
const responsesEvents=(events:readonly {type:string}[])=>new Response(
  events.map(event=>`event: ${event.type}\n${frame(event)}`).join(''),{headers:{'content-type':'text/event-stream'}});

function chatReply(id:string,content:string,usage:Record<string,number>,model=priced.id){
  const chunk={id,object:'chat.completion.chunk',model};
  const body=frame({...chunk,choices:[{index:0,delta:{role:'assistant'},finish_reason:null}]})+
    (content?frame({...chunk,choices:[{index:0,delta:{content},finish_reason:null}]}):'')+
    frame({...chunk,choices:[{index:0,delta:{},finish_reason:'stop'}],usage})+'data: [DONE]\n\n';
  return new Response(body,{headers:{'content-type':'text/event-stream','x-omniroute-request-id':id}});
}

test('a widened native override clamps dispatched output to the verified ceiling without forcing synthetic compaction',async()=>{
  const widened={...chat!,contextWindow:128000,maxTokens:32000};
  const requests:Record<string,unknown>[]=[];
  const stream=createOmniRouteStream({getSettings:()=>config,inputCeiling:()=>8192},builtins);
  const small=await stream(widened,context,{apiKey:'fixture-key',maxTokens:32000,signal:AbortSignal.timeout(2500),
    fetch:async(input:RequestInfo|URL,init?:RequestInit)=>{
      requests.push(await new Request(input,init).json() as Record<string,unknown>);
      return chatReply('small','ok',{prompt_tokens:8,completion_tokens:1,total_tokens:9});
    }}).result();
  expect(small.stopReason).toBe('stop');
  expect(requests).toHaveLength(1);
  expect(requests[0].max_tokens??requests[0].max_completion_tokens).toBeLessThanOrEqual(8192);
  expect(widened.contextWindow).toBe(128000);
  const gatewayOverflow={error:{type:'invalid_request_error',code:'context_length_exceeded',
    message:'Input exceeds maximum input tokens for codex/gpt-6.3-astra: estimated 359809 input tokens, max input 272000. Reduce the prompt or route to a model with a larger input limit.'}};
  for(const [target,reply] of [
    [widened,()=>Response.json(gatewayOverflow,{status:400})],
    [responses!,()=>Response.json(gatewayOverflow,{status:400})],
    [responses!,()=>responsesEvents([{type:'response.failed',response:{id:'resp_overflow',status:'failed',error:gatewayOverflow.error}} as {type:string}])],
  ] as const){
    const rejected=await stream(target,{messages:[{role:'user',content:' token'.repeat(10000),timestamp:1}]},{
      apiKey:'fixture-key',signal:AbortSignal.timeout(2500),fetch:async()=>reply(),
    }).result();
    expect(rejected.stopReason).toBe('error');
    expect(rejected.errorRequiresCompaction).toBeUndefined();
    expect(hasErrorFlag(rejected.errorId,Flag.ContextOverflow)).toBe(true);
    expect(isContextOverflow(rejected,target.contextWindow)).toBe(true);
  }
});

test('OMP classifies OmniRoute max-input context_length_exceeded as overflow and runs native promotion recovery',async()=>{
  const restoreDirs=__saveDirsForTests();
  const root=await mkdtemp(join(tmpdir(),'omniroute-overflow-recovery-')),auth=await AuthStorage.create(':memory:');
  setAgentDir(root);
  auth.keys.setRuntime('omniroute',env.OMNIROUTE_API_KEY);
  const astra='codex/gpt-6.3-astra',opus='claude/claude-opus-5-5',overrides=join(root,'overrides.json');
  await writeFile(overrides,JSON.stringify({[astra]:{context_promotion_target:`omniroute/${opus}`}}));
  const catalogBody={data:[
    {id:astra,owned_by:'codex',api_format:'responses',context_window:272000,max_context_window:872000,
      context_length:872000,max_input_tokens:272000,max_output_tokens:128000,capabilities:{tool_calling:true}},
    {id:opus,owned_by:'claude',api_format:'messages',context_length:1000000,max_input_tokens:1000000,
      max_output_tokens:32000,capabilities:{tool_calling:true}},
  ]};
  const calls:string[]=[];
  const server=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(request){
    if(request.method==='GET')return Response.json(catalogBody);
    const body=await request.json() as {model:string};
    calls.push(body.model);
    if(body.model===astra)return Response.json({error:{type:'invalid_request_error',code:'context_length_exceeded',
      message:`Input exceeds maximum input tokens for ${astra}: estimated 359809 input tokens, max input 272000. Reduce the prompt or route to a model with a larger input limit.`}},{status:400});
    return messagesReply(body.model);
  }});
  try{
    const baseUrl=`http://127.0.0.1:${server.port}/v1`;
    const environment={...env,OMNIROUTE_BASE_URL:baseUrl,OMNIROUTE_OVERRIDES_FILE:overrides};
    const settings=Settings.isolated({'advisor.enabled':false,'compaction.enabled':true,'contextPromotion.enabled':true,
      'providers.cacheWarming':'off','prewalk.auto':'off','find.enabled':'off','retry.enabled':false});
    const registry=new ModelRegistry(auth,join(root,'models.yml'),{ignoreLocalModelConfig:true,cacheDbPath:join(root,'models.db'),settings,fetch});
    const {session,startBackgroundModelDiscovery}=await createAgentSession({cwd:root,agentDir:root,modelRegistry:registry,
      settings,sessionManager:SessionManager.inMemory(root),bindProcessState:false,hasUI:true,enableMCP:false,enableLsp:false,
      enableIrc:false,skipPythonPreflight:true,skills:[],promptTemplates:[],noContextFiles:true,disableExtensionDiscovery:true,
      extensions:[pi=>installOmniRoute(pi,environment,fetch)],deadline:Date.now()+4000});
    try{
      const {initializeExtensions}=await import('@oh-my-pi/pi-coding-agent/modes/runtime-init');
      await initializeExtensions(session,{reportSendError:(_,error)=>{throw error;},reportRuntimeError:error=>{throw new Error(error.error);}});
      await startBackgroundModelDiscovery?.();
      await registry.refreshRuntimeProviders('online');
      await session.setModel(registry.find('omniroute',astra)!);
      expect(session.model?.contextPromotionTarget).toBe(`omniroute/${opus}`);
      await session.prompt('Continue this long conversation.');
      await session.waitForIdle();
      expect(calls).toEqual([astra,opus]);
      expect(session.model?.id).toBe(opus);
      expect(session.getLastAssistantMessage()).toMatchObject({stopReason:'stop',content:[{type:'text',text:'ok'}]});
    }finally{await session.dispose();}
  }finally{
    server.stop(true);auth.close();closeModelCache();restoreDirs();await rm(root,{recursive:true,force:true});
  }
},10000);

test('standard and extended requests bound the same declared output allowance to the selected window',async()=>{
  const sent:number[]=[];
  const stream=createOmniRouteStream({getSettings:()=>config},builtins);
  for(const contextWindow of [8192,128000]){
    const result=await stream({...chat!,contextWindow,maxTokens:32768},context,{apiKey:'fixture-key',maxTokens:32768,
      signal:AbortSignal.timeout(2500),fetch:async(input,init)=>{
        const body=await new Request(input,init).json() as Record<string,number>;
        sent.push(body.max_tokens??body.max_completion_tokens);
        return chatReply('output','ok',{prompt_tokens:8,completion_tokens:1,total_tokens:9});
      }}).result();
    expect(result.stopReason).toBe('stop');
  }
  expect(sent).toEqual([8192,32768]);
});

test('only the credential on the authenticated POST scopes accounting; inspection-off omits it and the public record stays secret-free',async()=>{
  for(const inspectRequests of [true,false]){
    let wire:string|undefined,observations=0;const records:unknown[]=[];
    const adapter=createOmniRouteStream({getSettings:()=>({...config,inspectRequests}),
      accounting:()=> (row,key)=>{observations++;wire=key;records.push(row);},
      onRequest:(...args)=>{records.push(args);},
    },builtins);
    const request=adapter(chat!,context,{apiKey:'effective-private-fixture',signal:AbortSignal.timeout(2500),
      fetch:async()=>chatReply('fixture-1','ok',{prompt_tokens:8,completion_tokens:2,total_tokens:10,cost:.25})});
    for await(const _ of request){}
    expect((await request.result()).stopReason).toBe('stop');
    expect(observations).toBe(Number(inspectRequests));expect(wire).toBe(inspectRequests?'effective-private-fixture':undefined);
    expect(JSON.stringify(records)).not.toContain('effective-private-fixture');
  }
});

for(const [id,owned_by,fixed] of [
  ['ds/deepseek-flash-none','deepseek',true],
  ['opencode-go/deepseek-flash-high','opencode-go',true],
  ['opencode-zen/deepseek-flash-high','opencode-zen',false],
] as const){
  test(`native chat without controls ${fixed?'omits':'retains'} projected thinking for ${id}`,async()=>{
    const settings={reportedCost:false,inspectRequests:false,stickySessions:false,bypassCache:false,bypassMemory:false,noLog:false};
    const adapter=createOmniRouteStream({getSettings:()=>settings},builtins);
    const capabilities={reasoning:true,tool_calling:true,effort_tiers:['none','low','high','max']};
    const row=mapCatalog({data:[{id,owned_by,capabilities}]},config).models[0]!;
    const projected=buildModel({...row,api:'openai-completions',provider:'omniroute',baseUrl:config.baseUrl}) as Model<'openai-completions'>;
    const extraBody={...projected.compat.extraBody,thinking:{type:'enabled'},fixture_tag:'keep'};
    const target={...projected,api:row.api!,compat:{...projected.compat,extraBody}};
    const original=structuredClone(target);
    const calls:Request[]=[];
    const options={
      apiKey:'fixture-key',reasoning:'low' as Effort,signal:AbortSignal.timeout(2500),
      fetch:async(input,init)=>{
        calls.push(new Request(input,init));
        return chatReply('alias','ok',{prompt_tokens:8,completion_tokens:2,total_tokens:10},id);
      },
    } satisfies SimpleStreamOptions;
    const events=adapter(target,context,options);
    for await(const _ of events){}
    expect((await events.result()).stopReason).toBe('stop');
    expect(target).toEqual(original);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`${config.baseUrl}/chat/completions`);
    const body=await calls[0]!.json();
    expect(body).toMatchObject({model:id,fixture_tag:'keep'});
    if(fixed){
      expect(body).not.toHaveProperty('thinking');
      expect(body).not.toHaveProperty('reasoning_effort');
      expect(body).not.toHaveProperty('reasoning');
    }else{
      expect(body).toMatchObject({thinking:{type:'enabled'},reasoning_effort:'low'});
    }
  },5000);
}

for(const [field,amount] of [['cost',0.0123],['cost_in_usd_ticks',37_756_000]] as const){
  test(`accounting without inspection never charges an HTTP 400 retry for tokenless ${field}`,async()=>{
    const adapter=createOmniRouteStream({getSettings:()=>({...config,reportedCost:true,inspectRequests:false})},builtins);
    const retries:string[]=[];
    let calls=0;
    const events=adapter(chat!,context,{
      apiKey:'fixture-key',signal:AbortSignal.timeout(3500),
      onProviderRetry:retry=>{retries.push(retry.reason??'');},
      fetch:async()=>++calls===1
        ?chatReply('empty','',{prompt_tokens:0,completion_tokens:0,total_tokens:0,[field]:amount})
        :Response.json({error:{message:'invalid retry'}},{status:400}),
    });
    for await(const _ of events){}
    const result=await events.result();
    expect(calls).toBe(2);
    expect(retries).toEqual(['empty completion']);
    expect(result.stopReason).toBe('error');
    expect(result.errorStatus).toBe(400);
    expect(result.usage.cost).toEqual({input:0,output:0,cacheRead:0,cacheWrite:0,total:0});
  },5000);
}

function responsesReply(model=responses!.id){
  const message={type:'message',id:'msg_fixture',role:'assistant',status:'completed',content:[{type:'output_text',text:'ok'}]};
  const body=frame({type:'response.created',response:{id:'resp_fixture',status:'in_progress'}})+
    frame({type:'response.output_item.added',output_index:0,item:{...message,content:[]}})+
    frame({type:'response.output_text.delta',item_id:message.id,output_index:0,content_index:0,delta:'ok'})+
    frame({type:'response.output_item.done',output_index:0,item:message})+
    frame({type:'response.completed',response:{id:'resp_fixture',status:'completed',model,
      output:[message],usage:{input_tokens:8,output_tokens:2,total_tokens:10}}});
  return new Response(body,{headers:{'content-type':'text/event-stream'}});
}

for(const [target,path] of [[chat!,'chat/completions'],[responses!,'responses']] as const){
  for(const guarded of [false,true]){
    for(const name of ['Authorization','authorization','AuThOrIzAtIoN']){
      test(`${path} uses only the effective bearer over ${name} (${guarded?'guarded':'no controls'})`,async()=>{
        const adapter=createOmniRouteStream({getSettings:()=>({...config,inspectRequests:guarded,noLog:guarded})},builtins);
        const model={...target,headers:{[name]:'Bearer fixture-key','X-Model-Fixture':'model'}};
        const requests:Request[]=[];
        const events=adapter(model,context,{
          apiKey:'fixture-effective-key',signal:AbortSignal.timeout(2500),
          headers:{'X-Request-Fixture':'request',...(name==='AuThOrIzAtIoN'?{AUTHORIZATION:'Bearer stale-option-key'}:{})},
          fetch:async(input,init)=>{
            requests.push(new Request(input,init));
            return path==='responses'?responsesReply():chatReply('chat-auth','ok',{prompt_tokens:8,completion_tokens:2,total_tokens:10});
          },
        });
        for await(const _ of events){}
        expect((await events.result()).stopReason).toBe('stop');
        expect(requests).toHaveLength(1);
        const {url,headers}=requests[0]!;
        expect(url).toBe(`${config.baseUrl}/${path}`);
        expect(headers.get('authorization')).toBe('Bearer fixture-effective-key');
        expect(headers.get('x-model-fixture')).toBe('model');
        expect(headers.get('x-request-fixture')).toBe('request');
        expect(headers.get('x-omniroute-no-log')).toBe(guarded?'true':null);
      },5000);
    }
  }
}

const expectedTag=(id:string)=>'omp-'+createHash('sha256').update('omp-omniroute/session/'+id).digest('hex').slice(0,32);
async function stickyResponse(options:{sessionId:string;parentSessionId?:string;promptCacheKey?:string}){
  const adapter=createOmniRouteStream({getSettings:()=>({...config,stickySessions:true})},builtins);
  const calls:{url:string;headers:Headers;body:Record<string,unknown>}[]=[];
  const events=adapter(responses!,context,{
    apiKey:'fixture-key',signal:AbortSignal.timeout(2500),...options,cacheRetention:'short',
    fetch:async(input,init)=>{
      const request=new Request(input,init);
      calls.push({url:request.url,headers:request.headers,body:await request.json() as Record<string,unknown>});
      return responsesReply();
    },
  });
  for await(const _ of events){}
  expect((await events.result()).stopReason).toBe('stop');
  expect(calls).toHaveLength(1);
  const {url,headers,body}=calls[0]!;
  expect(url).toBe(`${config.baseUrl}/responses`);
  const tag=headers.get('x-omniroute-session-id');
  expect(tag).toMatch(/^omp-[a-f0-9]{32}$/);
  expect(tag).toBe(expectedTag(options.sessionId));
  expect(headers.get('x-session-id')).toBe(tag);
  return {body,wire:JSON.stringify({headers:[...headers],body})};
}

const sessionId='01965a7d-0800-7000-8000-000000000021',parentSessionId='01965a7d-0800-7000-8000-000000000022';
for(const promptCacheKey of [undefined,sessionId,parentSessionId]){
  test(`sticky Responses masks both session IDs on the wire (cache key: ${promptCacheKey??'implicit'})`,async()=>{
    const {body,wire}=await stickyResponse({sessionId,parentSessionId,promptCacheKey});
    for(const raw of [sessionId,parentSessionId]){
      expect(body.prompt_cache_key).not.toBe(raw);
      expect(wire).not.toContain(raw);
    }
  },5000);
}

const ownerId='raw-handoff-owner';
for(const promptCacheKey of [ownerId,'shared-prompt-cache']){
  test(`sticky Responses handoff masks the owner but preserves unrelated keys (cache key: ${promptCacheKey})`,async()=>{
    const {body,wire}=await stickyResponse({sessionId:`${ownerId}:side:${Snowflake.formatParts(0xabcdef,0)}`,promptCacheKey});
    expect(wire).not.toContain(ownerId);
    expect(body.prompt_cache_key).toBe(promptCacheKey===ownerId?expectedTag(ownerId):promptCacheKey);
  },5000);
}

type Bind=(discover:typeof fetch,adapter?:ProviderConfig['streamSimple'],environment?:typeof env)=>Promise<Registration>;
type RegisterProvider=(name:string,provider:ProviderConfig)=>void;
async function withRegistry(run:(registry:ModelRegistry,bind:Bind,registerProvider:RegisterProvider,root:string)=>Promise<void>){
  const root=await mkdtemp(join(tmpdir(),'omp-request-boundaries-'));
  const restoreDirs=__saveDirsForTests();
  const sourceId=join(root,'index.ts');
  let auth:AuthStorage|undefined;
  try {
    setAgentDir(root);
    auth=await AuthStorage.create(join(root,'auth.db'));
    auth.keys.setResolver(async()=>'fixture-key');
    const registry=new ModelRegistry(auth,undefined,{
      ignoreLocalModelConfig:true,fetch:async()=>{throw new Error('Unexpected registry network request');},
    });
    registry.syncExtensionSources([sourceId]);
    const pi={registerProvider:(name:string,provider:ProviderConfig)=>registry.registerProvider(name,{
      ...provider,...(provider.apiKey?{apiKey:'fixture-key'}:{}),
    },sourceId)};
    let registration:Registration|undefined;
    const clear=()=>{registration?.detach();registry.clearSourceRegistrations(sourceId);};
    const bind:Bind=async(discover,adapter,environment=env)=>{
      clear();
      registration=await registerOmniRouteProvider(pi as unknown as ExtensionAPI,readConfig(environment),discover,environment,adapter);
      return registration;
    };
    try {await run(registry,bind,pi.registerProvider,root);}
    finally {clear();}
  } finally {
    try {auth?.close();}
    finally {
      try {closeModelCache();}
      finally {restoreDirs();await rm(root,{recursive:true,force:true});}
    }
  }
}

const messagesRow={id:'cc/claude-sonnet-5-5',owned_by:'claude',pricing:priced.pricing};
const source:SessionHeader={type:'session',id:'01965a7d-0800-7000-8000-000000000011',cwd:'/fixture',timestamp:'2026-01-01T00:00:00Z'};
function fork(parent:SessionHeader,id:string):SessionHeader {
  return {...source,id,parentSession:`/fixture/${parent.id}.jsonl`,
    providerPromptCacheKey:SessionManager.getInheritedProviderPromptCacheKey(parent)};
}
type BoundSession={
  registry:ModelRegistry;
  branch(next:SessionHeader):Promise<void>;
  command(name:string):Promise<string>;
};
async function withSession(initial:SessionHeader,run:(session:BoundSession)=>Promise<void>,environmentKey=env.OMNIROUTE_API_KEY){
  await withRegistry(async(registry,_bind,registerProvider)=>{
    let header=initial,notice='';
    const handlers=new Map<string,Function>(),commands=new Map<string,Function>();
    const ctx={modelRegistry:registry,models:{current:()=>undefined},isIdle:()=>true,hasUI:false,
      agent:{kind:'main',id:'Main',name:'main',depth:0},
      sessionManager:{getSessionId:()=>header.id,getHeader:()=>header},
      ui:{notify:(message:string)=>{notice=message;}},setInterval:()=>1,clearTimer:()=>{}};
    const pi={registerProvider,on:(name:string,fn:Function)=>handlers.set(name,fn),
      registerCommand:(name:string,command:{handler:Function})=>commands.set(name,command.handler)};
    try {
      await installOmniRoute(pi as unknown as ExtensionAPI,{
        ...env,OMNIROUTE_STICKY_SESSIONS:'true',OMNIROUTE_API_KEY:environmentKey,
      },async()=>Response.json({data:[priced,messagesRow,{id:responses!.id,api_format:'responses'}]}));
      await registry.refreshRuntimeProviders('offline');
      await handlers.get('session_start')!({type:'session_start'},ctx);
      await run({registry,
        async branch(next){
          header=next;
          await handlers.get('session_branch')!({type:'session_branch',reason:'branch'},ctx);
        },
        async command(name){
          notice='';
          await commands.get('omniroute')!(name,ctx);
          return notice;
        },
      });
    } finally {await handlers.get('session_shutdown')?.({},ctx);}
  });
}

interface WireRequest {path:string;headers:Headers;body:Record<string,unknown>;wire:string}
async function exchange(target:Model,options:SimpleStreamOptions,reply:()=>Response,input:Context=context):Promise<WireRequest>{
  const calls:Request[]=[];
  const events=streamSimple(target,input,{
    apiKey:'fixture-key',...options,signal:AbortSignal.timeout(2500),
    fetch:async(input,init)=>{calls.push(new Request(input,init));return reply();},
  });
  for await(const _ of events){}
  expect((await events.result()).stopReason).toBe('stop');
  expect(calls).toHaveLength(1);
  const request=calls[0]!;
  const body=await request.json() as Record<string,unknown>;
  expect(body.model).toBe(target.id);
  const {headers,url}=request;
  return {headers,body,path:new URL(url).pathname,wire:JSON.stringify({url,headers:[...headers],body})};
}

test('translated Responses refusal deltas arrive as one answer without replacing or duplicating the text',async()=>{
  await withRegistry(async(registry,bind)=>{
    const id='openai/gpt-55';
    await bind(async()=>Response.json({data:[{id,owned_by:'openai',api_format:'responses'}]}));
    await registry.refreshRuntimeProviders('online');
    const model=registry.find('omniroute',id)!;
    const refusal='I cannot help with that.';
    const response={id:'resp_refusal',object:'response',created_at:1,model:id,error:null};
    const item={id:'msg_resp_refusal_0',type:'message',role:'assistant'};
    const identity={item_id:item.id,output_index:0,content_index:0};
    const part={type:'refusal',refusal};
    const completed={...item,status:'completed',content:[part]};
    const frames=[
      {type:'response.created',response:{...response,status:'in_progress',output:[]}},
      {type:'response.output_item.added',output_index:0,item:{...item,status:'in_progress',content:[]}},
      {type:'response.content_part.added',...identity,part:{type:'refusal',refusal:''}},
      {type:'response.refusal.delta',...identity,delta:'I cannot '},
      {type:'response.refusal.delta',...identity,delta:'help with that.'},
      {type:'response.refusal.done',...identity,refusal},
      {type:'response.content_part.done',...identity,part},
      {type:'response.output_item.done',output_index:0,item:completed},
      {type:'response.completed',response:{...response,status:'completed',output:[completed],
        usage:{input_tokens:8,output_tokens:6,total_tokens:14}}},
    ];
    const events=streamSimple(model,context,{apiKey:'fixture-key',signal:AbortSignal.timeout(2500),
      fetch:async(input,init)=>{
        const request=new Request(input,init);
        expect(new URL(request.url).pathname).toBe('/v1/responses');
        expect(await request.json()).toMatchObject({model:id,stream:true});
        return responsesEvents(frames);
      }});
    const deltas:string[]=[];
    for await(const event of events)if(event.type==='text_delta')deltas.push(event.delta);
    expect(deltas).toEqual(['I cannot ','help with that.']);
    expect(await events.result()).toMatchObject({stopReason:'stop',model:id,
      content:[{type:'text',text:refusal}],usage:{input:8,output:6,totalTokens:14}});
  });
},10000);

for(const failOnAbort of [false,true]){
  test(`translated Responses abort ${failOnAbort?'reports failure':'retains legacy completion'} and keeps usage`,async()=>{
    await withRegistry(async(registry,bind)=>{
      const id='gemini/gemini-2.5-pro';
      const registration=await bind(async()=>Response.json({data:[{...priced,id,owned_by:'gemini',api_format:'responses'}]}));
      await registry.refreshRuntimeProviders('online');
      const model=registry.find('omniroute',id)!;
      const response={id:'resp_partial',object:'response',created_at:1,model:id};
      const part={type:'output_text',text:'First observation.',annotations:[],logprobs:[]};
      const item={type:'message',id:'msg_partial',role:'assistant',status:'completed',content:[part]};
      const identity={item_id:item.id,output_index:0,content_index:0};
      const frames=[
        {type:'response.created',response:{...response,status:'in_progress',error:null,output:[]}},
        {type:'response.output_item.added',output_index:0,item:{...item,status:'in_progress',content:[]}},
        {type:'response.content_part.added',...identity,part:{...part,text:''}},
        {type:'response.output_text.delta',...identity,delta:part.text,logprobs:[]},
        {type:'response.output_item.done',output_index:0,item},
        {type:failOnAbort?'response.failed':'response.completed',response:{...response,
          status:failOnAbort?'failed':'completed',output:[item],usage:{input_tokens:50,output_tokens:10,total_tokens:60},
          error:failOnAbort?{code:'502',type:'server_error',message:'Upstream ended the turn early (finish_reason: abort)'}:null}},
      ];
      let requests=0;
      const events=streamSimple(model,context,{apiKey:'fixture-key',signal:AbortSignal.timeout(2500),
        fetch:async input=>{
          expect(new URL(input instanceof Request?input.url:String(input)).pathname).toBe('/v1/responses');
          expect(++requests).toBe(1);
          return responsesEvents(frames);
        }});
      const outcomes:string[]=[];
      const deltas:string[]=[];
      for await(const event of events){
        if(event.type==='text_delta')deltas.push(event.delta);
        if(event.type==='done'||event.type==='error')outcomes.push(event.type);
      }
      expect(outcomes).toEqual([failOnAbort?'error':'done']);
      expect(deltas).toEqual(['First observation.']);
      const outcome=failOnAbort?'error':'stop';
      expect(await events.result()).toMatchObject({stopReason:outcome,usage:{input:50,output:10,totalTokens:60}});
      expect(registration.inspection.lastRequest).toMatchObject({outcome,observedResponses:1,
        tokens:{input:50,output:10,total:60},cost:{source:'estimated'}});
      expect(registration.inspection.lastRequest?.cost.usd).toBeCloseTo(0.00007,12);
      expect(JSON.stringify(registration.inspection.lastRequest)).not.toMatch(/First observation|Upstream ended the turn early/);
    });
  },10000);
}

test('a translated tool call executes once and keeps its exact arguments on the wire, not in inspection',async()=>{
  await withRegistry(async(registry,bind)=>{
    const id='codex/gpt-55';
    const {inspection}=await bind(async()=>Response.json({data:[{id,owned_by:'codex',supported_endpoints:['chat','responses']}]}));
    await registry.refreshRuntimeProviders('online');
    const model=registry.find('omniroute',id)!;
    const executionInput='line one: "quoted"\nline two: λ \\ path';
    const callId='call_ct1',toolName='inspect_text';
    const execution:{id:string;input:string}[]=[];
    const calls:Record<string,unknown>[]=[];
    const agent=new Agent({initialState:{model,tools:[{name:toolName,label:'Inspect text',
      description:'Measure the supplied text',parameters:type({input:'string'}),intent:'omit',
      execute:async(id,args)=>{
        execution.push({id,input:args.input});
        return {content:[{type:'text',text:`Measured ${args.input.split('\n').length} lines`}],details:{}};
      }}]},getApiKey:async()=>'fixture-key',streamFn:(target,input,options)=>streamSimple(target,input,{
      ...options,signal:AbortSignal.timeout(2500),fetch:async(input,init)=>{
        const request=new Request(input,init);
        expect(new URL(request.url).pathname).toBe('/v1/chat/completions');
        expect(request.headers.get('authorization')).toBe('Bearer fixture-key');
        const payload=await request.json() as Record<string,unknown>;
        expect(payload.model).toBe(id);
        calls.push(payload);
        if(calls.length===1){
          const chunk={id:'chatcmpl_custom',object:'chat.completion.chunk',model:id};
          const choice=(delta:object,finish_reason:string|null=null)=>frame({...chunk,choices:[{index:0,delta,finish_reason}]});
          return new Response(choice({role:'assistant',tool_calls:[{index:0,id:callId,type:'function',function:{name:toolName,arguments:''}}]})+
            choice({tool_calls:[{index:0,function:{arguments:JSON.stringify({input:executionInput})}}]})+
            choice({},'tool_calls')+frame({...chunk,choices:[],usage:{prompt_tokens:10,completion_tokens:8,total_tokens:18}})+'data: [DONE]\n\n',
          {headers:{'content-type':'text/event-stream'}});
        }
        expect(calls.length).toBe(2);
        return chatReply('chatcmpl_tool_result','Tool result received.',{prompt_tokens:19,completion_tokens:4,total_tokens:23},id);
      },
    })});
    await agent.prompt('Measure this text using inspect_text.');
    expect(execution).toEqual([{id:callId,input:executionInput}]);
    expect(calls).toHaveLength(2);
    expect(calls[0].tools).toEqual([expect.objectContaining({type:'function',function:expect.objectContaining({name:toolName})})]);
    const messages=calls[1].messages as Record<string,unknown>[];
    const toolCalls=messages.flatMap(message=>(message.tool_calls??[]) as {id:string;function:{name:string;arguments:string}}[]);
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0]).toMatchObject({id:callId,function:{name:toolName}});
    expect(JSON.parse(toolCalls[0].function.arguments)).toEqual({input:executionInput});
    expect(messages.filter(message=>message.role==='tool')).toEqual([
      expect.objectContaining({tool_call_id:callId,content:'Measured 2 lines'}),
    ]);
    expect(agent.state.messages.at(-1)).toMatchObject({role:'assistant',stopReason:'stop',content:[{type:'text',text:'Tool result received.'}]});
    expect(inspection.lastRequest).toMatchObject({outcome:'stop',requestedModel:id});
    const history=inspection.select('');
    expect(history).toHaveLength(2);
    expect(JSON.stringify([inspection.lastRequest,history])).not.toMatch(/call_ct1|inspect_text|line one|Tool result received/);
  });
},10000);

for(const [failure,wording] of [
  ['exhausted credit','Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.'],
  ['invalid request','messages: required field is missing'],
] as const)test(`native Messages distinguishes Anthropic ${failure} from ordinary 400 errors before rotating keys`,async()=>{
  await withRegistry(async(registry,bind)=>{
    await bind(async()=>Response.json({data:[messagesRow]}));
    await registry.refreshRuntimeProviders('online');
    const model=registry.find('omniroute',messagesRow.id)!;
    const sent:string[]=[];
    const resolution:{status:number|undefined;rotate:boolean;billing:boolean}[]=[];
    const events=streamSimple(model,context,{signal:AbortSignal.timeout(2500),
      apiKey:({error,lastChance})=>{
        if(!error)return 'fixture-credit-empty';
        const status=errorStatus(error);
        resolution.push({status,rotate:lastChance,billing:isBillingCapUsageLimit(status,String(error))});
        return 'fixture-credit-full';
      },
      fetch:async(input,init)=>{
        const request=new Request(input,init);
        expect(new URL(request.url).pathname).toBe('/v1/messages');
        expect(await request.json()).toMatchObject({model:messagesRow.id});
        const auth=request.headers.get('x-api-key')??request.headers.get('authorization')?.replace(/^Bearer /,'');
        sent.push(auth??'');
        if(auth==='fixture-credit-full')return messagesReply();
        return Response.json({type:'error',error:{type:'invalid_request_error',message:wording}},{status:400});
      },
    });
    for await(const _ of events){}
    const result=await events.result();
    if(failure==='exhausted credit'){
      expect(result).toMatchObject({stopReason:'stop',content:[{type:'text',text:'ok'}]});
      expect(sent).toEqual(['fixture-credit-empty','fixture-credit-full']);
      expect(resolution).toEqual([{status:400,rotate:true,billing:true}]);
    }else{
      expect(result).toMatchObject({stopReason:'error',errorStatus:400});
      expect(sent).toEqual(['fixture-credit-empty']);
      expect(resolution).toEqual([]);
    }
  });
},10000);

function messagesReply(model=messagesRow.id){
  const event=(type:string,data:object)=>`event: ${type}\n${frame({type,...data})}`;
  const body=event('message_start',{message:{id:'msg_fixture',type:'message',role:'assistant',model,
    content:[],usage:{input_tokens:8,output_tokens:1}}})+
    event('content_block_start',{index:0,content_block:{type:'text',text:''}})+
    event('content_block_delta',{index:0,delta:{type:'text_delta',text:'ok'}})+
    event('content_block_stop',{index:0})+
    event('message_delta',{delta:{stop_reason:'end_turn'},usage:{output_tokens:2}})+event('message_stop',{});
  return new Response(body,{headers:{'content-type':'text/event-stream'}});
}

const wireLanes=[
  {path:'/v1/chat/completions',row:{id:'command-code/fixture-chat',owned_by:'command-code',api_format:'chat'}},
  {path:'/v1/responses',row:{id:'openai/gpt-5.5',owned_by:'openai',api_format:'responses'}},
  {path:'/v1/messages',row:{...messagesRow,api_format:'messages'}},
] as const;

type SendWire=(model:Model,options:SimpleStreamOptions,input?:Context)=>Promise<WireRequest>;
async function withWireRegistry(sticky:boolean,run:(registry:ModelRegistry,send:SendWire,inspection:Registration['inspection'])=>Promise<void>){
  await withRegistry(async(registry,bind)=>{
    const capabilities={reasoning:true,tool_calling:true,structured_output:true,effort_tiers:['none','low','high']};
    const discovery=async()=>Response.json({data:wireLanes.map(({row})=>({...row,capabilities,max_output_tokens:16000}))});
    const calls:{path:string;headers:Headers;body:Record<string,unknown>}[]=[];
    const server=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(request){
      const path=new URL(request.url).pathname;
      if(request.method!=='POST'||!wireLanes.some(lane=>lane.path===path))return new Response(null,{status:404});
      const body=await request.json() as Record<string,unknown>;
      calls.push({path,headers:request.headers,body});
      const id=String(body.model);
      if(path==='/v1/responses')return responsesReply(id);
      if(path==='/v1/messages')return messagesReply(id);
      return chatReply('fixture-wire','ok',{prompt_tokens:8,completion_tokens:2,total_tokens:10},id);
    }});
    try{
      const baseUrl=`http://127.0.0.1:${server.port}/v1`;
      const environment={...env,OMNIROUTE_BASE_URL:baseUrl,OMNIROUTE_STICKY_SESSIONS:String(sticky)};
      const {inspection}=await bind(discovery,undefined,environment);
      await registry.refreshRuntimeProviders('online');
      const send:SendWire=async(target,options,input=context)=>{
        expect(target.baseUrl).toBe(baseUrl);
        const events=streamSimple(target,input,{apiKey:'fixture-key',...options,signal:AbortSignal.timeout(2500),
          fetch:async(input,init)=>{
            const request=new Request(input,init);
            expect(new URL(request.url).origin).toBe(new URL(baseUrl).origin);
            return fetch(request,{redirect:'error'});
          }});
        for await(const _ of events){}
        expect(await events.result()).toMatchObject({stopReason:'stop',model:target.id});
        expect(calls).toHaveLength(1);
        const {path,headers,body}=calls.pop()!;
        expect(body.model).toBe(target.id);
        return {path,headers,body,wire:JSON.stringify({headers:[...headers],body})};
      };
      await run(registry,send,inspection);
    }finally{server.stop(true);}
  });
}

for(const sticky of [false,true])test(`native session affinity at the gateway with sticky ${sticky?'on':'off'}`,async()=>{
  await withWireRegistry(sticky,async(registry,send)=>{
    const callerKey='01965a7d-0800-7000-8000-000000000023';
    const cases=[
      {name:'primary',id:parentSessionId,native:parentSessionId,key:parentSessionId},
      {name:'side with parent retention',id:sessionId,parent:parentSessionId,native:parentSessionId,key:parentSessionId},
      {name:'side without cache retention',id:sessionId,parent:parentSessionId,native:sessionId,retention:'none',key:undefined},
      {name:'independent child',id:sessionId,native:sessionId,key:sessionId},
      {name:'explicit caller cache key',id:sessionId,parent:parentSessionId,native:parentSessionId,key:callerKey},
      {name:'sessionless caller with its own key',key:callerKey},
      {name:'sessionless caller with an implicit key',key:undefined},
    ] as const;
    for(const {path,row} of wireLanes){
      const target=registry.find('omniroute',row.id)!;
      // Only Chat needs an explicit compatibility declaration to enable this wire field.
      const model=target.api==='openai-completions'?{...target,compat:{...target.compat,supportsPromptCacheKey:true}}:target;
      for(const testCase of cases){
        const {name,key}=testCase;
        const id='id' in testCase?testCase.id:undefined;
        const parent='parent' in testCase?testCase.parent:undefined;
        const routing='native' in testCase?testCase.native:undefined;
        const {path:actual,headers,body,wire}=await send(model,{
          sessionId:id,parentSessionId:parent,cacheRetention:'retention' in testCase?testCase.retention:'short',
          promptCacheKey:key===callerKey||key===parent?key:undefined,
          metadata:id?buildSessionMetadata(parent??id,'omniroute',undefined):undefined,
        });
        expect(actual).toBe(path);
        // OmniRoute's executor derives CommandCode-Session-Id server-side. This checks only OMP -> gateway.
        expect(headers.get('commandcode-session-id')).toBeNull();
        const native=headers.get('x-session-id'),tag=headers.get('x-omniroute-session-id');
        if(id){
          expect(tag).toBe(expectedTag(id));
          expect(native).toBe(sticky?expectedTag(id):routing);
        }else if(sticky){
          // A sessionless streamSimple caller gets a fresh host UUID; only its opaque form leaves OMP.
          expect(tag).toMatch(/^omp-[a-f0-9]{32}$/);
          expect(native).toBe(tag);
          expect(wire.replaceAll(callerKey,'')).not.toMatch(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/);
        }else{
          expect(native).toMatch(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
          expect(tag).toBe(expectedTag(native!));
        }
        if(path==='/v1/messages'){
          expect(headers.get('x-claude-code-session-id')).toBe(sticky?tag:id??native);
          if(id)expect(body.metadata).toMatchObject({user_id:JSON.stringify({session_id:sticky?expectedTag(parent??id):parent??id})});
          expect(body).not.toHaveProperty('prompt_cache_key');
        }else{
          const cacheKey=id?(sticky&&key&&key!==callerKey?expectedTag(key):key):key??native;
          expect(body.prompt_cache_key,`${path}: ${name}`).toBe(cacheKey);
        }
        if(sticky)for(const raw of [sessionId,parentSessionId])expect(wire).not.toContain(raw);
      }
    }
  });
},10000);

test('adjustable and off requests preserve protocol-specific effort, instructions and output caps',async()=>{
  await withWireRegistry(false,async(registry,send,inspection)=>{
    const schema={type:'object',properties:{answer:{type:'string'}},required:['answer'],additionalProperties:false};
    const formats={
      '/v1/chat/completions':{response_format:{type:'json_schema',json_schema:{name:'answer',strict:true,schema}}},
      '/v1/responses':{text:{format:{type:'json_schema',name:'answer',strict:true,schema}}},
      '/v1/messages':{output_config:{format:{type:'json_schema',schema}}},
    };
    for(const {path,row} of wireLanes){
      const routed=registry.find('omniroute',row.id)!;
      // No OmniRoute hook is registered for this provider; the resolved model and API stay the same.
      const stock={...routed,provider:'fixture-stock-wire'};
      for(const [reasoning,maxTokens,system,summary] of [
        ['low',320,'First system instruction','concise'],['high',640,'Second system instruction','detailed'],
        ['off',480,'Third system instruction',undefined],
      ] as const){
        const options:SimpleStreamOptions={sessionId,cacheRetention:'none',maxTokens,reasoningSummary:summary,
          ...(reasoning==='off'?{disableReasoning:true}:{reasoning}),
          onPayload:payload=>{
            const body=payload as Record<string,unknown>;
            const format=formats[path];
            if('output_config' in format)return {...body,output_config:{...body.output_config as object,...format.output_config}};
            return {...body,...format};
          },
        };
        const input={...context,systemPrompt:[system]};
        const {body,path:actual}=await send(routed,options,input);
        const {body:reference}=await send(stock,options,input);
        expect(actual).toBe(path);
        // This fixture reports no gateway reasoning outcome. The inspector can only describe the body it sent.
        const recorded=inspection.lastRequest;
        expect(recorded).toMatchObject({requestedModel:row.id,outcome:'stop'});
        expect(recorded?.preparedReasoning).toBeUndefined();
        expect(recorded?.reasoningSummaryObserved).toBeUndefined();
        expect(recorded?.droppedFields).toBeUndefined();
        expect(JSON.stringify(recorded)).not.toContain(system);
        if(path==='/v1/chat/completions'){
          expect(body.reasoning_effort).toBe(reasoning==='off'?'none':reasoning);
          expect(recorded?.requestedReasoning).toEqual({effort:reasoning==='off'?'none':reasoning});
          expect(body.max_completion_tokens??body.max_tokens).toBe(maxTokens);
          expect(JSON.stringify(body.messages)).toContain(system);
          expect(body.response_format).toEqual(formats[path].response_format);
          for(const foreign of ['reasoning','output_config'])expect(body).not.toHaveProperty(foreign);
        }else if(path==='/v1/responses'){
          expect(body.reasoning).toEqual(reasoning==='off'?{effort:'none'}:{effort:reasoning,summary});
          expect(recorded?.requestedReasoning).toEqual(body.reasoning);
          expect(body.max_output_tokens).toBe(maxTokens);
          expect(JSON.stringify([body.instructions,body.input])).toContain(system);
          expect(body.text).toEqual(formats[path].text);
          for(const foreign of ['reasoning_effort','output_config'])expect(body).not.toHaveProperty(foreign);
        }else{
          expect(body.output_config).toEqual({...formats[path].output_config,...(reasoning==='off'?{}:{effort:reasoning})});
          if(reasoning!=='off')expect(recorded?.requestedReasoning).toMatchObject({mode:'adaptive',effort:reasoning});
          expect(body.max_tokens).toBe(reference.max_tokens); // Native Messages budgets thinking in addition to the requested output.
          expect(Number(body.max_tokens)).toBeGreaterThanOrEqual(maxTokens);
          expect(JSON.stringify(body.system)).toContain(system);
          for(const foreign of ['reasoning_effort','reasoning'])expect(body).not.toHaveProperty(foreign);
        }
        for(const field of ['reasoning_effort','reasoning','thinking','output_config','max_tokens','max_completion_tokens','max_output_tokens']){
          expect(body[field],`${path}: ${field}`).toEqual(reference[field]);
        }
      }
    }
  });
},10000);

test('sticky Messages tags OMP session metadata without replacing independent user IDs',async()=>{
  await withSession(source,async({registry})=>{
    const target=registry.find('omniroute',messagesRow.id);
    expect(target?.api).toBe('anthropic-messages');
    const generated=buildSessionMetadata(source.id,'omniroute',undefined);
    const custom=JSON.stringify({session_id:'separate-client-session',tenant:'fixture'});
    for(const [metadata,userId] of [
      [generated,JSON.stringify({session_id:expectedTag(source.id)})],
      [{user_id:custom},custom],
      [{user_id:'opaque-customer-id'},'opaque-customer-id'],
    ] as const){
      const {headers,body,path,wire}=await exchange(target!,{sessionId:source.id,parentSessionId,metadata},messagesReply);
      expect(path).toBe('/v1/messages');
      expect(headers.get('x-session-id')).toBe(expectedTag(source.id));
      expect(body.metadata).toMatchObject({user_id:userId});
      expect(wire).not.toContain(source.id);
      expect(wire).not.toContain(parentSessionId);
    }
    expect(generated.user_id).toBe(JSON.stringify({session_id:source.id}));
  });
},10000);

test('[R11] sticky Messages masks the step-summary owner without a parent option or state map',async()=>{
  await withSession(source,async({registry})=>{
    const target=registry.find('omniroute',messagesRow.id);
    expect(target?.api).toBe('anthropic-messages');
    // completeSideRequest routes the caption independently; prepareSimpleStreamOptions adds the owner's metadata.
    const sessionId=`${source.id}-step-summary`;
    const caller=JSON.stringify({session_id:'independent-caller'});
    const generated=buildSessionMetadata(source.id,'omniroute',undefined);
    for(const [metadata,userId] of [
      [{user_id:caller},caller],
      [generated,JSON.stringify({session_id:expectedTag(source.id)})],
    ] as const){
      const {headers,body,path,wire}=await exchange(target!,{
        sessionId,metadata,disableReasoning:true,maxTokens:512,temperature:0,
      },messagesReply);
      expect(path).toBe('/v1/messages');
      expect(headers.get('x-omniroute-session-id')).toBe(expectedTag(sessionId));
      expect(headers.get('x-session-id')).toBe(expectedTag(sessionId));
      expect(body.metadata).toMatchObject({user_id:userId});
      expect(wire).not.toContain(source.id);
    }
    expect(generated.user_id).toBe(JSON.stringify({session_id:source.id}));
  });
},10000);

const branchHeader=fork(source,'01965a7d-0800-7000-8000-000000000012');
const nestedHeader=fork(branchHeader,'01965a7d-0800-7000-8000-000000000013');
for(const [name,active] of [['branch',branchHeader],['reopened nested fork',nestedHeader]] as const){
  test(`sticky Responses tags the inherited affinity on a ${name} without a parent option`,async()=>{
    // The nested fork is opened cold: neither its immediate parent nor the affinity owner has been attached.
    await withSession(active===branchHeader?source:active,async({registry,branch})=>{
      if(active===branchHeader)await branch(active);
      const target=registry.find('omniroute',responses!.id);
      expect(target?.api).toBe('openai-responses');
      const custom='01965a7d-0800-7000-8000-000000000014';
      for(const [promptCacheKey,expected] of [[active.providerPromptCacheKey,expectedTag(source.id)],[custom,custom]] as const){
        const {path,body,headers,wire}=await exchange(target!,{sessionId:active.id,promptCacheKey,cacheRetention:'short'},responsesReply);
        expect(path).toBe('/v1/responses');
        expect(headers.get('x-omniroute-session-id')).toBe(expectedTag(active.id));
        expect(headers.get('x-session-id')).toBe(expectedTag(active.id));
        expect(body.prompt_cache_key).toBe(expected);
        for(const raw of [source.id,branchHeader.id,active.id])expect(wire).not.toContain(raw);
      }
    });
  },10000);
}

const rotatedOwner='01965a7d-0800-7000-8000-000000000015';
const customKey='01965a7d-0800-7000-8000-000000000016';
for(const [name,promptCacheKey,expected] of [
  ['rotated owner',rotatedOwner,expectedTag(rotatedOwner)],['independent UUID',customKey,customKey],
] as const){
  test(`sticky Responses /tan after /fresh protects the owner on the wire and in history (${name})`,async()=>{
    // The fork header inherits the old transcript's affinity, not the rotated wire UUID.
    const tanId=`${rotatedOwner}:tan:${Snowflake.formatParts(0xabcdef,1)}`;
    await withSession(branchHeader,async({registry,command})=>{
      const target=registry.find('omniroute',responses!.id);
      expect(target?.api).toBe('openai-responses');
      const {body,headers,wire}=await exchange(target!,{sessionId:tanId,promptCacheKey,cacheRetention:'short'},()=>{
        const response=responsesReply(`served_${rotatedOwner}`);
        response.headers.set('x-omniroute-request-id',`req_${rotatedOwner}`);
        return response;
      });
      expect(headers.get('x-omniroute-session-id')).toBe(expectedTag(tanId));
      expect(headers.get('x-session-id')).toBe(expectedTag(tanId));
      expect(body.prompt_cache_key).toBe(expected);
      expect(wire).not.toContain(rotatedOwner);
      const last=await command('requests latest'),history=await command('requests');
      for(const output of [last,history])expect(output).not.toContain(rotatedOwner);
      const record=JSON.parse(last);
      expect(record).toMatchObject({outcome:'stop',sessionTag:expectedTag(tanId),
        requestId:expect.stringContaining('req_'),responseModel:expect.stringContaining('served_')});
      const {explanation,...stored}=record;
      expect(explanation.requested).toBe(record.requestedModel);
      expect(JSON.parse(history).requests).toEqual([stored]);
    });
  },10000);
}

test('a real fork retains inherited cache affinity through staged model and thinking reversals, until a change is sent',async()=>{
  await withRegistry(async(registry,bind,_registerProvider,root)=>{
    const a={id:'openai/gpt-5.5',owned_by:'openai',api_format:'responses',pricing:priced.pricing,
      capabilities:{reasoning:true,effort_tiers:['low','medium','high']}};
    const b={...a,id:'codex/gpt-6.1-sol',owned_by:'codex'};
    const discovery=async()=>Response.json({data:[a,b]});
    const origin=SessionManager.create(root,root);
    origin.appendModelChange(`omniroute/${a.id}`);
    origin.appendThinkingLevelChange('low');
    origin.appendMessage({role:'user',content:'This information belongs in the shared prefix.',timestamp:1});
    const inherited=origin.getSessionId();
    const originFile=origin.getSessionFile()!;
    await origin.ensureOnDisk();
    await origin.close();
    const forked=await SessionManager.forkFrom(originFile,root,root);
    const calls:{path:string;model:unknown;effort:unknown;cacheKey:unknown;tag:string|null;wire:string}[]=[];
    const server=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(request){
      const path=new URL(request.url).pathname;
      if(request.method==='GET')return discovery();
      const body=await request.json() as {model:string;reasoning?:{effort?:string};reasoning_effort?:string;prompt_cache_key?:string};
      calls.push({path,model:body.model,effort:body.reasoning?.effort??body.reasoning_effort,cacheKey:body.prompt_cache_key,
        tag:request.headers.get('x-omniroute-session-id'),wire:JSON.stringify({body,headers:[...request.headers]})});
      if(path==='/v1/responses')return responsesReply(body.model);
      if(path==='/v1/chat/completions')return chatReply('fixture-real-fork','ok',{prompt_tokens:8,completion_tokens:2,total_tokens:10},body.model);
      return new Response(null,{status:404});
    }});
    try{
      const baseUrl=`http://127.0.0.1:${server.port}/v1`;
      const environment={...env,OMNIROUTE_BASE_URL:baseUrl,OMNIROUTE_STICKY_SESSIONS:'true'};
      await bind(discovery,undefined,environment);
      await registry.refreshRuntimeProviders('online');
      registry.clearSourceRegistrations(join(root,'index.ts'));
      const settings=Settings.isolated({'advisor.enabled':false,'compaction.enabled':false,'providers.cacheRetention':'short',
        'providers.cacheWarming':'off','prewalk.auto':'off','find.enabled':'off','retry.enabled':false});
      const {session,startBackgroundModelDiscovery}=await createAgentSession({cwd:root,agentDir:root,modelRegistry:registry,
        settings,sessionManager:forked,bindProcessState:false,hasUI:true,enableMCP:false,enableLsp:false,enableIrc:false,
        skipPythonPreflight:true,skills:[],promptTemplates:[],noContextFiles:true,disableExtensionDiscovery:true,
        extensions:[pi=>installOmniRoute(pi,environment,fetch)],deadline:Date.now()+3500,
        assertDispatchModel(model){expect(model.baseUrl).toBe(baseUrl);}});
      try{
        const {initializeExtensions}=await import('@oh-my-pi/pi-coding-agent/modes/runtime-init');
        await initializeExtensions(session,{reportSendError:(_,error)=>{throw error;},reportRuntimeError:error=>{throw new Error(error.error);}});
        await startBackgroundModelDiscovery?.();
        const find=(id:string)=>registry.find('omniroute',id)!;
        const ask=async(prompt:string)=>{
          await session.prompt(prompt);
          await session.waitForIdle();
          expect(session.getLastAssistantMessage()).toMatchObject({stopReason:'stop',content:[{type:'text',text:'ok'}]});
        };
        expect(session.model?.id).toBe(a.id);
        await ask('Read the shared prefix.');
        const stateMap=session.agent.providerSessionState!;
        const stateKey='openai-responses:omniroute';
        const originalState=stateMap.get(stateKey) as {closeCount:number}|undefined;
        expect(originalState?.closeCount).toBe(0);
        await session.setModel(find(b.id));
        session.setThinkingLevel('high');
        expect(stateMap.has(stateKey)).toBe(false);
        await session.setModel(find(a.id));
        session.setThinkingLevel('low');
        expect(calls).toHaveLength(1);
        await ask('Continue with the same model and effort.');
        expect(stateMap.get(stateKey)).toBe(originalState);
        // Use the catalog mapper's fresh projections with the same registered credentials.
        const repriced={...a,pricing:{input:4,output:6}};
        const refreshed=mapCatalog({data:[repriced]},readConfig(environment)).models[0]!;
        const priceRefresh={...find(a.id),cost:refreshed.cost};
        await session.setModel(priceRefresh);
        await ask('Continue after a pricing-only refresh.');
        expect(session.getLastAssistantMessage()?.usage.cost.total).toBeCloseTo(.000044,12);
        expect(stateMap.get(stateKey)).toBe(originalState);
        expect(originalState?.closeCount).toBe(0);

        // Same ID but a different wire route. The host parks the old state immediately
        // and retires it only once the new route sends. This is separate from inherited affinity.
        const chatRoute=mapCatalog({data:[{...repriced,api_format:'chat'}]},readConfig(environment)).models[0]!;
        await session.setModel(buildModel({...chatRoute,api:'openai-completions',provider:'omniroute',baseUrl}));
        expect(stateMap.has(stateKey)).toBe(false);
        expect(originalState?.closeCount).toBe(0);
        await ask('Use the refreshed Chat route for the same model ID.');
        expect(originalState?.closeCount).toBe(1);
        await session.setModel(priceRefresh);
        await ask('Return to Responses after it was retired.');
        const refreshedState=stateMap.get(stateKey) as {closeCount:number}|undefined;
        expect(refreshedState?.closeCount).toBe(0);
        expect(refreshedState).not.toBe(originalState);

        await session.setModel(find(b.id));
        session.setThinkingLevel('high');
        await ask('Commit the new model and effort.');
        expect(refreshedState?.closeCount).toBe(1);
        await session.setModel(find(a.id));
        session.setThinkingLevel('low');
        await ask('Return after the committed divergence.');
        const tag=expectedTag(session.sessionId),inheritedTag=expectedTag(inherited);
        expect(calls.map(({path,model,tag})=>({path,model,tag}))).toEqual([
          {path:'/v1/responses',model:a.id,tag},
          {path:'/v1/responses',model:a.id,tag},
          {path:'/v1/responses',model:a.id,tag},
          {path:'/v1/chat/completions',model:a.id,tag},
          {path:'/v1/responses',model:a.id,tag},
          {path:'/v1/responses',model:b.id,tag},
          {path:'/v1/responses',model:a.id,tag},
        ]);
        const responseCalls=calls.filter(call=>call.path==='/v1/responses');
        expect(responseCalls.map(row=>row.effort)).toEqual(['low','low','low','low','high','low']);
        expect(responseCalls.map(row=>row.cacheKey)).toEqual([inheritedTag,inheritedTag,inheritedTag,inheritedTag,tag,tag]);
        for(const {wire} of calls){expect(wire).not.toContain(inherited);expect(wire).not.toContain(session.sessionId);}
        expect(forked.getHeader()?.providerPromptCacheKey).toBeUndefined();
      } finally {await session.dispose();}
    } finally {server.stop(true);await forked.close();}
  });
},10000);

async function checkFoldedClaude(id:string,root:string,owned_by:string,effort_tiers:string[]){
  await withRegistry(async(registry,bind)=>{
    // Only the base is live and authorized. /models appends variants, copying the base capabilities.
    const base={id,root,owned_by,pricing:priced.pricing,context_length:1_000_000,max_output_tokens:128_000,
      capabilities:{reasoning:true,tool_calling:true,effort_tiers}};
    const variants=['low','high'].map(level=>({...base,id:`${base.id}-${level}`,root:`${base.root}-${level}`}));
    await bind(async()=>Response.json({data:[base,...variants]}));
    await registry.refreshRuntimeProviders('online');

    for(const options of [{},{reasoning:'medium' as Effort},{disableReasoning:true}]){
      for(const [row,effort] of [[variants[0]!,'low'],[variants[1]!,'high']] as const){
        const target=registry.find('omniroute',row.id);
        expect(target?.api).toBe('openai-completions');
        expect(getSupportedEfforts(target!)).toEqual([]);
        const {body,path}=await exchange(target!,options,()=>chatReply('fixed-claude','ok',{
          prompt_tokens:8,completion_tokens:2,total_tokens:10,
        },row.id));
        expect(path).toBe('/v1/chat/completions');
        expect(body).toMatchObject({model:row.id,reasoning_effort:effort});
        for(const foreign of ['thinking','reasoning','output_config'])expect(body).not.toHaveProperty(foreign);
      }
    }
  });
}
test('[R20] generated low and high Claude selectors keep their exact ID and distinct pinned Chat effort',async()=>{
  await checkFoldedClaude('cc/claude-opus-5-5','claude-opus-5-5','claude',['low','medium','high','xhigh']);
},10000);
test('[PR19] TabiToken Opus 5 low and high keep their exact ID and distinct pinned Chat effort',async()=>{
  await checkFoldedClaude('tabitoken/claude-opus-5','claude-opus-5','tabitoken',['low','medium','high','xhigh','max']);
},10000);
test('[PR19] TabiToken effort pins exclude the separate thinking base, custom IDs and literal provider tiers',async()=>{
  // OMP collapses co-listed X-high and X-thinking-high into one effort-routed model.
  for(const row of [
    {id:'tabitoken/claude-opus-5-thinking-high',owned_by:'tabitoken'},
    {id:'tabitoken/claude-opus-5-high',owned_by:'tabitoken',custom:true},
    {id:'cu/claude-opus-5-high',owned_by:'cursor'},
  ]){
    await withRegistry(async(registry,bind)=>{
      const data=[{...row,root:row.id.split('/')[1],capabilities:{reasoning:true,tool_calling:true,effort_tiers:['low','high']}}];
      await bind(async()=>Response.json({data}));
      await registry.refreshRuntimeProviders('online');
      const target=registry.find('omniroute',row.id);
      expect(target?.api).toBe('openai-completions');
      const {body,path}=await exchange(target!,{reasoning:'low' as Effort},()=>chatReply('unfolded','ok',{
        prompt_tokens:8,completion_tokens:2,total_tokens:10,
      },row.id));
      expect(path).toBe('/v1/chat/completions');
      if(row.owned_by==='cursor')expect(body.reasoning_effort).toBe('low');
      else expect(body).not.toHaveProperty('reasoning_effort');
    });
  }
},10000);

test('[R21] only the official vision-enabled DeepSeek V4 Flash row sends PNG bytes on Chat',async()=>{
  await withRegistry(async(registry,bind)=>{
    const png=pixelPng;
    const text={type:'text' as const,text:'Describe this pixel'};
    const input:Context={messages:[{role:'user',timestamp:1,content:[text,{type:'image',mimeType:'image/png',data:png}]}]};
    const flash={id:'ds/deepseek-v4-flash',owned_by:'deepseek',input_modalities:['text','image'],
      capabilities:{vision:true,tool_calling:true,reasoning:true,effort_tiers:['none','low','high','max']}};
    const other={...flash,id:'vendor/deepseek-v4-flash',owned_by:'vendor'};
    const pro={...flash,id:'ds/deepseek-v4-pro',input_modalities:['text'],capabilities:{...flash.capabilities,vision:false}};
    await bind(async()=>Response.json({data:[flash,other,pro]}));
    await registry.refreshRuntimeProviders('online');
    const check=async(row:typeof flash,advertised:boolean,sendsImages:boolean)=>{
      const target=registry.find('omniroute',row.id)!;
      expect(target.api).toBe('openai-completions');
      expect(target.input.includes('image')).toBe(advertised);
      expect(sendsImageInputOnWire(target)).toBe(sendsImages);
      const {body,path}=await exchange(target!,{},()=>chatReply('vision','ok',{
        prompt_tokens:8,completion_tokens:2,total_tokens:10,
      },row.id),input);
      expect(path).toBe('/v1/chat/completions');
      const attachment=sendsImages?{type:'image_url',image_url:{url:`data:image/png;base64,${png}`}}
        :{type:'text',text:'[image omitted: model does not support vision]'};
      expect(body.messages).toEqual([{role:'user',content:[text,attachment]}]);
    };
    await check(other,true,false);
    await check(pro,false,false);
    await check(flash,true,true);
    // The same exact gateway ID becomes a custom overlay, not an official exemption.
    const custom={...flash,custom:true};
    await bind(async()=>Response.json({data:[custom]}));
    await registry.refreshRuntimeProviders('online');
    await check(custom,true,false);
  });
},10000);

test('adjustable DeepSeek V4 resolves medium on the native Chat wire without overriding explicit, fixed or off tiers',async()=>{
  await withRegistry(async(registry,bind)=>{
    const v4=(slug:string,effort_tiers=['none','low','high','max'])=>({
      id:`ds/${slug}`,owned_by:'deepseek',capabilities:{tool_calling:true,reasoning:true,effort_tiers},
    });
    const pro=v4('deepseek-v4-pro'),flash=v4('deepseek-v4-flash',['none','low','medium','high','max']);
    const fixed=v4('deepseek-v4-pro-max');
    await bind(async()=>Response.json({data:[pro,flash,fixed]}));
    await registry.refreshRuntimeProviders('online');
    for(const [row,options,effort] of [
      [pro,{reasoning:'medium'},'high'],
      [flash,{reasoning:'medium'},'medium'],
      [pro,{disableReasoning:true},'none'],
      [fixed,{reasoning:'medium'},undefined],
      [fixed,{disableReasoning:true},undefined],
    ] satisfies readonly [typeof pro,SimpleStreamOptions,string|undefined][]){
      const target=registry.find('omniroute',row.id)!;
      // The host's model controls resolve a requested tier before asking the stream for a wire effort.
      const selected=options.reasoning && getSupportedEfforts(target).length
        ?{...options,reasoning:clampThinkingLevelForModel(target,options.reasoning)}:options;
      const {path,body}=await exchange(target,selected,()=>chatReply('deepseek-effort','ok',{
        prompt_tokens:8,completion_tokens:2,total_tokens:10,
      },row.id));
      expect(path).toBe('/v1/chat/completions');
      if(effort===undefined)expect(body).not.toHaveProperty('reasoning_effort');
      else expect(body.reasoning_effort).toBe(effort);
      expect(body).not.toHaveProperty('thinking');
    }
  });
},10000);

test('Gemini Helium route spellings forward explicit gateway effort without a numeric budget',async()=>{
  await withRegistry(async(registry,bind)=>{
    // Fixture advertises a supported ladder explicitly; this only checks the extension-to-gateway hop.
    const rows=['gemini/gemini-helium','gemini/gemini-4-helium'].map(id=>({id,owned_by:'gemini',api_format:'chat',
      capabilities:{reasoning:true,effort_tiers:['low','medium','high','xhigh']}}));
    await bind(async()=>Response.json({data:rows}));
    await registry.refreshRuntimeProviders('online');
    for(const [row,effort] of [[rows[0]!,'xhigh'],[rows[1]!,'medium']] as const){
      const {body,path}=await exchange(registry.find('omniroute',row.id)!,{reasoning:effort},()=>chatReply('helium','ok',{
        prompt_tokens:8,completion_tokens:2,total_tokens:10,
      },row.id));
      expect(path).toBe('/v1/chat/completions');
      expect(body.reasoning_effort).toBe(effort);
      expect(body).not.toHaveProperty('thinking_budget');
      expect(body).not.toHaveProperty('thinking');
    }
  });
},10000);

test('Command Code Flash vision follows exact gateway input metadata, not a name or image output',async()=>{
  await withRegistry(async(registry,bind)=>{
    const base='cmd/deepseek/deepseek-v4.1-flash';
    const row=(id:string,vision:boolean)=>({id,owned_by:'command-code',input_modalities:vision?['text','image']:['text'],
      capabilities:{vision,tool_calling:true},context_length:1_000_000});
    const rows=[row(`${base}-fast`,true),row(`${base}:free`,true),row('cmd/deepseek/deepseek-v4-flash-fast',false),
      {id:`${base}-fast:free`,owned_by:'command-code',output_modalities:['text','image'],capabilities:{tool_calling:true}}];
    const png=pixelPng;
    const text={type:'text' as const,text:'Describe this pixel'};
    const input:Context={messages:[{role:'user',timestamp:1,content:[text,{type:'image',mimeType:'image/png',data:png}]}]};
    await bind(async()=>Response.json({data:rows}));
    await registry.refreshRuntimeProviders('online');
    // The executor's own /alpha/generate fallback is outside this client's wire boundary.
    for(const [fixture,hasImage] of [[rows[0]!,true],[rows[1]!,true],[rows[2]!,false],[rows[3]!,false]] as const){
      const {body,path}=await exchange(registry.find('omniroute',fixture.id)!,{},()=>chatReply('command-code-vision','ok',{
        prompt_tokens:8,completion_tokens:2,total_tokens:10,
      },fixture.id),input);
      expect(path).toBe('/v1/chat/completions');
      const part=hasImage?{type:'image_url',image_url:{url:`data:image/png;base64,${png}`}}
        :{type:'text',text:'[image omitted: model does not support vision]'};
      expect(body.messages).toEqual([{role:'user',content:[text,part]}]);
    }
  });
},10000);

// Eight turns share one deadline with the cold archive render. On Windows the
// render alone can exceed the short wire-fixture timeout before OMP commits it.
const imageSessionMs=15_000;
test('the configured image count limits OMP history and Snapcompact archive images on the OmniRoute wire',async()=>{
  await withRegistry(async(registry,bind,_registerProvider,root)=>{
    const row={id:'fixture-vision',input_modalities:['text','image'],context_length:128_000,max_output_tokens:2048};
    const discovery=async()=>Response.json({data:[row]});
    const markers=['First attachment.','Second attachment.','Third attachment.'];
    const afterArchive='Read the archive and this new attachment.';
    const posts:{attachments:string[];images:number}[]=[];
    const server=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(request){
      const path=new URL(request.url).pathname;
      if(request.method!=='POST'||path!=='/v1/chat/completions')return new Response(null,{status:404});
      const body=await request.json() as {model:string;messages:{role:string;content:string|{type:string;text?:string}[]}[]};
      expect(body.model).toBe(row.id);
      const postsImages={attachments:[] as string[],images:0};
      for(const message of body.messages){
        if(message.role!=='user'||!Array.isArray(message.content))continue;
        const images=message.content.filter(part=>part.type==='image_url').length;
        if(!images)continue;
        postsImages.images+=images;
        for(const part of message.content)if(part.text&&(part.text===afterArchive||markers.includes(part.text)))postsImages.attachments.push(part.text);
      }
      posts.push(postsImages);
      return chatReply('image-budget','ok',{prompt_tokens:8,completion_tokens:2,total_tokens:10},row.id);
    }});
    try{
      const baseUrl=`http://127.0.0.1:${server.port}/v1`;
      await bind(discovery,undefined,{...env,OMNIROUTE_BASE_URL:baseUrl,OMNIROUTE_IMAGE_COUNT_BUDGET:'2'});
      await registry.refreshRuntimeProviders('online');
      const settings=Settings.isolated({'advisor.enabled':false,'compaction.enabled':false,'compaction.keepRecentTokens':100,
        'providers.cacheRetention':'short','providers.cacheWarming':'off','prewalk.auto':'off','find.enabled':'off','retry.enabled':false});
      const model=registry.find('omniroute',row.id)!;
      const deadline=Date.now()+imageSessionMs,signal=AbortSignal.timeout(imageSessionMs);
      const {session,startBackgroundModelDiscovery}=await createAgentSession({cwd:root,agentDir:root,
        model:{...model,snapcompactShape:{variant:'8on22-bw',frameSize:544}},
        modelRegistry:registry,settings,sessionManager:SessionManager.inMemory(root),bindProcessState:false,
        restrictToolNames:true,toolNames:[],enableMCP:false,enableLsp:false,enableIrc:false,skipPythonPreflight:true,
        skills:[],promptTemplates:[],noContextFiles:true,disableExtensionDiscovery:true,systemPrompt:'Fixture assistant.',deadline,
        assertDispatchModel(model){expect(model.baseUrl).toBe(baseUrl);}});
      try{
        await startBackgroundModelDiscovery?.();
        const image={type:'image' as const,mimeType:'image/png',data:pixelPng};
        for(const marker of markers){await session.prompt(marker,{images:[image]});await session.waitForIdle();}
        // Drop the newest attachment from history without starting a new prompt-cache epoch.
        const newest=markers[2]!;
        session.agent.replaceMessages(session.messages.map(message=>message.role==='user'&&Array.isArray(message.content)&&
          message.content.some(part=>part.type==='text'&&part.text===newest)?{...message,content:newest}:message));
        await session.prompt('Continue without a new attachment.');await session.waitForIdle();
        expect(posts).toEqual([
          {attachments:markers.slice(0,1),images:1},{attachments:markers.slice(0,2),images:2},
          {attachments:markers.slice(1),images:2},{attachments:markers.slice(1,2),images:1},
        ]);

        // An older ASCII turn fills multiple small archive frames; a recent turn stays outside the archive.
        const older=Array.from({length:180},(_,i)=>`Record ${i}: the subject is a synthetic archive budget fixture.`).join('\n');
        await session.prompt(older);await session.waitForIdle();
        await session.prompt('Keep this new turn.');await session.waitForIdle();
        await session.compact(undefined,{mode:'snapcompact',signal});
        expect(posts).toHaveLength(6); // Snapcompact itself performs no model call.
        await session.prompt('Read the local archive.');await session.waitForIdle();
        await session.prompt(afterArchive,{images:[image]});await session.waitForIdle();
        expect(session.getLastAssistantMessage()).toMatchObject({stopReason:'stop',content:[{type:'text',text:'ok'}]});
        expect(posts.slice(6)).toEqual([
          {attachments:[],images:1},
          {attachments:[afterArchive],images:2},
        ]);
      }finally{await session.dispose();}
    }finally{server.stop(true);}
  });
},imageSessionMs+5000);

test('malformed in-band calls are not executed through native OmniRoute Chat',async()=>{
  await withRegistry(async(registry,bind)=>{
    const id='kimi/kimi-k2.6',toolName='measure_text';
    const discover=async()=>Response.json({data:[{id,owned_by:'kimi',capabilities:{tool_calling:true}}]});
    await bind(discover);
    await registry.refreshRuntimeProviders('online');
    const model=registry.find('omniroute',id)!;
    expect(model.api).toBe('openai-completions');
    const opener='<|tool_call_begin|>';
    const markup=(args:string)=>`<|tool_calls_section_begin|>${opener}functions.${toolName}:0<|tool_call_argument_begin|>${args}<|tool_call_end|><|tool_calls_section_end|>`;
    const quote=markup('{"input":"ordinary quoted sample"}');
    const broken=`{"input":@${opener}@} trailing {`;
    const usage={prompt_tokens:8,completion_tokens:2,total_tokens:10};
    type ChatMessage={role:string;content:string|{type:string;text?:string}[]};
    const text=(message:ChatMessage)=>typeof message.content==='string'?message.content:message.content?.map(part=>part.text??'').join('')??'';
    const runCase=async(textToolCalls?:boolean)=>{
      const posts:ChatMessage[][]=[];
      let executions=0;
      const agent=new Agent({initialState:{model,tools:[{name:toolName,label:'Measure text',description:'Measure supplied text',
        parameters:type({input:'string'}),intent:'omit',execute:async()=>{executions++;return {content:[{type:'text',text:'executed'}],details:{}};}}]},
        getApiKey:async()=>'fixture-key',streamFn:(target,input,options)=>streamSimple(target,input,{
          ...options,...(textToolCalls===undefined?{}:{textToolCalls}),signal:AbortSignal.timeout(2500),fetch:async(input,init)=>{
            const request=new Request(input,init);
            expect(new URL(request.url).pathname).toBe('/v1/chat/completions');
            const body=await request.json() as {model:string;messages:ChatMessage[]};
            expect(body.model).toBe(id);
            posts.push(body.messages);
            if(posts.length===1)return chatReply('malformed-call',markup(broken),usage,id);
            if(posts.length===2)return chatReply('quoted-sample',text(body.messages.find(message=>message.role==='user')!).replace('Quote this text: ',''),usage,id);
            return new Response(null,{status:400});
          },
        })});
      await agent.prompt(`Quote this text: ${quote}`);
      return {agent,posts,executions};
    };

    // With textToolCalls enabled, malformed in-band calls are never executed and keep repair evidence.
    const enabled=await runCase(true);
    expect(enabled.executions).toBe(0);
    expect(enabled.posts).toHaveLength(2);
    const user=enabled.posts[1]!.find(message=>message.role==='user')!;
    expect(text(user)).not.toContain(opener);
    expect(text(user).replaceAll('\u200b','')).toBe(`Quote this text: ${quote}`);
    const diagnostic=enabled.posts[1]!.find(message=>message.role==='tool')!;
    expect(text(diagnostic)).toContain('Tool call arguments are not valid JSON');
    // Model-authored repair evidence stays intact, unlike quotes read from user context.
    expect(text(diagnostic)).toContain(broken);
    expect(enabled.agent.state.messages.at(-1)).toMatchObject({role:'assistant',stopReason:'stop',content:[{type:'text',text:quote}]});

    const defaultOff=await runCase();
    expect(defaultOff.executions).toBe(0);
    expect(defaultOff.posts).toHaveLength(2);
    const refused=defaultOff.posts[1]!.find(message=>message.role==='tool')!;
    expect(text(refused)).toContain('this tool call was written as text');
    expect(defaultOff.agent.state.messages.at(-1)).toMatchObject({role:'assistant',stopReason:'stop',content:[{type:'text',text:quote}]});
  });
},10000);

for(const api of ['openai-completions','openai-responses'] as const){
  test(`[R27] native ${api} suppresses priority and flex on Claude discovery mirrors of Copilot only`,async()=>{
    await withRegistry(async(registry,bind)=>{
      const rows=['codex','ghe-copilot','github','gh'].map(prefix=>({
        id:`claude/${prefix}/gpt-6.1-sol`,root:'gpt-6.1-sol',owned_by:prefix==='gh'?'github':prefix,
        ...(api==='openai-responses'?{api_format:'responses'}:{}),
      }));
      const registration=await bind(async()=>Response.json({data:rows}));
      await registry.refreshRuntimeProviders('online');
      for(const row of rows){
        const target=registry.find('omniroute',row.id);
        expect(target?.api).toBe(api);
        for(const serviceTier of ['priority','flex'] as const){
          expect(shouldSendServiceTier(serviceTier,target!)).toBe(true);
          const {body,path}=await exchange(target!,{serviceTier},()=>api==='openai-responses'
            ?responsesReply(row.id):chatReply('mirror-tier','ok',{prompt_tokens:8,completion_tokens:2,total_tokens:10},row.id));
          const expected=row.owned_by==='codex'?serviceTier:undefined;
          expect(path).toBe(api==='openai-responses'?'/v1/responses':'/v1/chat/completions');
          expect(body.service_tier).toBe(expected);
          expect(registration.inspection.lastRequest).toMatchObject({requestedModel:row.id,requestedTier:expected??'not-requested'});
        }
      }
    });
  },10000);
}

test('offline cached native chat suppresses explicit Copilot priority and flex but retains Codex tiers',async()=>{
  await withRegistry(async(registry,bind)=>{
    const rows=['ghe-copilot','github','gh','codex'].map(owner=>({
      id:`${owner}/gpt-6.1-sol`,owned_by:owner,pricing:priced.pricing,
    }));
    await bind(async()=>Response.json({data:rows}));
    await registry.refreshRuntimeProviders('online');
    let discoveries=0;
    const offline=await bind(async()=>{discoveries++;return Response.json({data:[]});});
    await registry.refreshRuntimeProviders('offline');
    for(const row of rows){
      const cached=registry.find('omniroute',row.id);
      expect(cached?.api).toBe('openai-completions');
      for(const serviceTier of ['priority','flex'] as const){
        const {body,path}=await exchange(cached!,{serviceTier},()=>chatReply('legacy-tier','ok',{
          prompt_tokens:8,completion_tokens:2,total_tokens:10,
        },row.id));
        const expected=row.owned_by==='codex'?serviceTier:undefined;
        expect(path).toBe('/v1/chat/completions');
        expect(body.service_tier).toBe(expected);
        expect(offline.inspection.lastRequest).toMatchObject({requestedModel:row.id,requestedTier:expected??'not-requested'});
      }
    }
    expect(discoveries).toBe(0);
  });
},10000);

test('inspection redacts padded effective and environment keys in headers and SSE before sharing history',async()=>{
  const effective='sk-runtimeFixtureA6289',configured='sk-catalogFixtureB9735';
  const echo=(separator:string)=>[effective,configured].map(key=>key.slice(0,12)+separator+key.slice(12)).join('_');
  await withSession(source,async({registry,branch,command})=>{
    const target=registry.find('omniroute',priced.id);
    expect(target?.api).toBe('openai-completions');
    await exchange(target!,{apiKey:`  ${effective}  `,sessionId:source.id},()=>{
      const response=chatReply(`req_${echo('')}`,'ok',{prompt_tokens:8,completion_tokens:2,total_tokens:10},`served_${echo('\u007f')}`);
      response.headers.set('anthropic-ratelimit-requests-reset',`limit_${echo('\t')}`);
      response.headers.set('x-omniroute-decision','d'.repeat(285)+effective);
      return response;
    });
    const last=await command('requests latest');
    await branch(branchHeader);
    const history=await command('requests');
    for(const output of [last,history]){
      // Catch split control-normalized echoes and a token straddling the inspection length limit.
      for(const key of [effective,configured])expect(output).not.toContain(key.slice(0,12));
    }
    const record=JSON.parse(last);
    expect(record).toMatchObject({outcome:'stop',requestId:expect.stringContaining('req_'),
      responseModel:expect.stringContaining('served_'),routingDecision:expect.stringContaining('ddd'),
      rateLimits:{'anthropic-ratelimit-requests-reset':expect.stringContaining('limit_')}});
    const {rateLimits,explanation,...shared}=record;
    expect(explanation.requested).toBe(record.requestedModel);
    expect(JSON.parse(history).requests).toEqual([shared]);
  },`  ${configured}  `);
},10000);

async function inspect(registration:Registration,target:Model,requestId:string){
  const events=streamSimple(target,context,{
    apiKey:'fixture-key',signal:AbortSignal.timeout(2500),
    fetch:async()=>chatReply(requestId,'ok',{prompt_tokens:100,completion_tokens:10,total_tokens:110}),
  });
  for await(const _ of events){}
  const result=await events.result();
  expect(result.stopReason).toBe('stop');
  expect(result.usage.totalTokens).toBe(110);
  const record=registration.inspection.lastRequest;
  expect(record?.requestId).toBe(requestId);
  return record!;
}

test('a priced cached model retains its nonzero estimate before live discovery',async()=>{
  await withRegistry(async(registry,bind)=>{
    await bind(async()=>Response.json({data:[priced]}));
    await registry.refreshRuntimeProviders('online');
    let discoveries=0;
    const offline=await bind(async()=>{discoveries++;return Response.json({data:[]});});
    await registry.refreshRuntimeProviders('offline');
    const cached=registry.find('omniroute',priced.id);
    expect(cached?.api).toBe('openai-completions');
    const record=await inspect(offline,cached!,'cached');
    expect(discoveries).toBe(0);
    expect(record.estimatedUsd).toBeCloseTo(0.00012,12);
    expect(record.cost.source).toBe('estimated');
    expect(record.cost.usd).toBeCloseTo(0.00012,12);
  });
},10000);

test('repricing an ID does not turn a retained unknown-price snapshot into a zero-dollar estimate',async()=>{
  await withRegistry(async(registry,bind)=>{
    let row:{id:string;pricing?:typeof priced.pricing}={id:priced.id};
    const registration=await bind(async()=>Response.json({data:[row]}));
    await registry.refreshRuntimeProviders('online');
    const stale=registry.find('omniroute',priced.id);
    expect(stale?.cost.input).toBe(0);
    row=priced;
    await registry.refreshRuntimeProviders('online');
    const current=registry.find('omniroute',priced.id);
    const fresh=await inspect(registration,current!,'repriced');
    expect(fresh.estimatedUsd).toBeCloseTo(0.00012,12);
    // A failed selection rebind leaves the old model dispatchable under the same ID.
    const retained=await inspect(registration,stale!,'retained');
    expect(retained.ompTotalUsd).toBe(0);
    expect(retained.estimatedUsd).toBeUndefined();
    expect(retained.cost).toEqual({source:'unknown'});
  });
},10000);
