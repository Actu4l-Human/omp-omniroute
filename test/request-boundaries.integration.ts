import {expect,test} from 'bun:test';
import {createHash} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {AuthStorage,streamSimple,type Context,type Model} from '@oh-my-pi/pi-ai';
import * as builtins from '@oh-my-pi/pi-ai/providers/register-builtins';
import {buildModel} from '@oh-my-pi/pi-catalog/build';
import {closeModelCache} from '@oh-my-pi/pi-catalog/model-cache';
import type {ExtensionAPI,ProviderConfig} from '@oh-my-pi/pi-coding-agent';
import {ModelRegistry} from '@oh-my-pi/pi-coding-agent/config/model-registry';
import {__saveDirsForTests,setAgentDir} from '@oh-my-pi/pi-utils';
import {mapCatalog,readConfig} from '../src/catalog.ts';
import {registerOmniRouteProvider,type Registration} from '../src/registration.ts';
import {createOmniRouteStream} from '../src/reported-cost.ts';

const env={OMNIROUTE_BASE_URL:'http://127.0.0.1:20128/v1',OMNIROUTE_API_KEY:'fixture-key',
  OMNIROUTE_INSPECT_REQUESTS:'true',OMNIROUTE_TIMEOUT_MS:'1000'};
const config=readConfig(env);
const context:Context={messages:[{role:'user',content:'Hello',timestamp:1}]};
const priced={id:'fixture-chat',pricing:{input:1,output:2}};
const [chat,responses]=mapCatalog({data:[priced,{id:'codex/gpt-6.1-sol',api_format:'responses'}]},config,{},true)
  .models.map(row=>buildModel({...row,api:row.api!,provider:'omniroute',baseUrl:config.baseUrl}));
const frame=(value:unknown)=>`data: ${JSON.stringify(value)}\n\n`;

function chatReply(id:string,content:string,usage:Record<string,number>){
  const chunk={id,object:'chat.completion.chunk',model:priced.id};
  const body=frame({...chunk,choices:[{index:0,delta:{role:'assistant'},finish_reason:null}]})+
    (content?frame({...chunk,choices:[{index:0,delta:{content},finish_reason:null}]}):'')+
    frame({...chunk,choices:[{index:0,delta:{},finish_reason:'stop'}],usage})+'data: [DONE]\n\n';
  return new Response(body,{headers:{'content-type':'text/event-stream','x-omniroute-request-id':id}});
}

for(const [field,amount] of [['cost',0.0123],['cost_in_usd_ticks',37_756_000]] as const){
  test(`accounting without inspection never charges an HTTP 400 retry for tokenless ${field}`,async()=>{
    const adapter=createOmniRouteStream({getSettings:()=>({...config,reportedCost:true,inspectRequests:false})},builtins);
    const retries:string[]=[];
    let calls=0;
    const events=adapter.native!(chat!,context,{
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

function responsesReply(){
  const message={type:'message',id:'msg_fixture',role:'assistant',status:'completed',content:[{type:'output_text',text:'ok'}]};
  const body=frame({type:'response.created',response:{id:'resp_fixture',status:'in_progress'}})+
    frame({type:'response.output_item.added',output_index:0,item:{...message,content:[]}})+
    frame({type:'response.output_text.delta',item_id:message.id,output_index:0,content_index:0,delta:'ok'})+
    frame({type:'response.output_item.done',output_index:0,item:message})+
    frame({type:'response.completed',response:{id:'resp_fixture',status:'completed',model:responses!.id,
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
        const events=adapter.native!(model,context,{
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
  const events=adapter.native!(responses!,context,{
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

const sessionId='raw-child-session',parentSessionId='raw-parent-session';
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
    const {body,wire}=await stickyResponse({sessionId:`${ownerId}:side:731842596014382080`,promptCacheKey});
    expect(wire).not.toContain(ownerId);
    expect(body.prompt_cache_key).toBe(promptCacheKey===ownerId?expectedTag(ownerId):promptCacheKey);
  },5000);
}

type Bind=(discover:typeof fetch)=>Promise<Registration>;
async function withPricingRegistry(run:(registry:ModelRegistry,bind:Bind)=>Promise<void>){
  const root=await mkdtemp(join(tmpdir(),'omp-pricing-snapshot-'));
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
    const bind:Bind=async discover=>{
      clear();
      registration=await registerOmniRouteProvider(pi as unknown as ExtensionAPI,readConfig(env),discover,env);
      return registration;
    };
    try {await run(registry,bind);}
    finally {clear();}
  } finally {
    try {auth?.close();}
    finally {
      try {closeModelCache();}
      finally {restoreDirs();await rm(root,{recursive:true,force:true});}
    }
  }
}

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
  await withPricingRegistry(async(registry,bind)=>{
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
  await withPricingRegistry(async(registry,bind)=>{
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
