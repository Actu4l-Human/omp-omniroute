import {expect,test} from 'bun:test';
import {setImmediate as nextTurn} from 'node:timers/promises';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {AuthStorage,streamSimple,type AssistantMessage,type Context,type Model,type StreamOptions} from '@oh-my-pi/pi-ai';
import {ProviderHttpError} from '@oh-my-pi/pi-ai/error';
import {getProviderHooks,setProviderHooks} from '@oh-my-pi/pi-ai/provider-hooks';
import * as builtins from '@oh-my-pi/pi-ai/providers/register-builtins';
import {buildModel} from '@oh-my-pi/pi-catalog/build';
import {closeModelCache} from '@oh-my-pi/pi-catalog/model-cache';
import {createAgentSession,z,type AgentSession} from '@oh-my-pi/pi-coding-agent';
import {ModelRegistry} from '@oh-my-pi/pi-coding-agent/config/model-registry';
import {Settings} from '@oh-my-pi/pi-coding-agent/config/settings';
import {CostCapError,CostGate,guardStreamFn} from '@oh-my-pi/pi-coding-agent/session/cost-gate';
import {journalCompletion} from '@oh-my-pi/pi-coding-agent/session/model-usage-journal';
import {SessionManager} from '@oh-my-pi/pi-coding-agent/session/session-manager';
import {createSettingsAwareStreamFn} from '@oh-my-pi/pi-coding-agent/session/settings-stream-fn';
import codingAgentPackage from '@oh-my-pi/pi-coding-agent/package.json' with {type:'json'};
import {mapCatalog,readConfig} from '../src/catalog.ts';
import {summarizeRequests} from '../src/history.ts';
import {createOmniRouteStream} from '../src/reported-cost.ts';
import {generateOmniRouteImage} from '../src/images.ts';
import type {RequestRecord} from '../src/telemetry.ts';

const config=readConfig({OMNIROUTE_BASE_URL:'http://127.0.0.1:20128/v1',OMNIROUTE_API_KEY:'fixture-key'});
const context:Context={messages:[{role:'user',content:'Hello',timestamp:1}]};
function model(entry:Record<string,unknown>){
  const row=mapCatalog({data:[entry]},config).models[0]!;
  return buildModel({...row,api:row.api!,provider:'omniroute',baseUrl:config.baseUrl});
}
const messages=model({id:'cc/claude-sonnet-5-5',owned_by:'claude',pricing:{input:1,output:2,cache_creation:1.25}});
const responses=model({id:'codex/gpt-6.1-sol',api_format:'responses',pricing:{input:1,output:2}});
const free=model({id:'fixture-free',api_format:'responses',pricing:{input:0,output:0,cached:0,cache_creation:0}});
const credits=model({id:'kr/fixture-chat',owned_by:'kiro'});
const pricing={input:1,output:2,cached:0.25,cache_creation:3};
const pricedChat=model({id:'fixture-chat',pricing});
const pricedResponses=model({id:'fixture-responses',api_format:'responses',pricing});
const frame=(data:unknown)=>`data: ${JSON.stringify(data)}\n\n`;
const sse=(id:string,body:string|ReadableStream<Uint8Array>)=>new Response(body,{headers:{'content-type':'text/event-stream','x-omniroute-request-id':id}});

function interruptedMessages(usage:Record<string,unknown>={input_tokens:8,output_tokens:0,cost:0.125},delta?:Record<string,unknown>){
  return sse('first',`event: message_start\n`+frame({type:'message_start',message:{
    type:'message',id:'msg_partial',model:messages.id,role:'assistant',content:[],stop_reason:null,usage,
  }})+(delta?'event: message_delta\n'+frame({type:'message_delta',delta:{stop_reason:null},usage:delta}):''));
}
function failedResponses(target:Model,error:{code:string;message:string},usage:Record<string,unknown>){
  const response={id:'resp_first',model:target.id,output:[]};
  return sse('first',frame({type:'response.created',response:{...response,status:'in_progress'}})+
    frame({type:'response.failed',response:{...response,status:'failed',error,usage}}));
}
function interruptedResponses(){
  return failedResponses(responses,{code:'stream_incomplete',message:'Upstream websocket closed before response.completed'},
    {input_tokens:8,output_tokens:0,total_tokens:8,cost:0.125});
}
function chat(id:string,content:string,input:number,charge:Record<string,number>){
  const output=content?1:0;
  return chatReply(credits,id,content,{prompt_tokens:input,completion_tokens:output,total_tokens:input+output,...charge});
}
function chatReply(target:Model,id:string,content:string,usage:Record<string,unknown>){
  const chunk={id,object:'chat.completion.chunk',model:target.id};
  return sse(id,frame({...chunk,choices:[{index:0,delta:{role:'assistant'},finish_reason:null}]})+
    (content?frame({...chunk,choices:[{index:0,delta:{content},finish_reason:null}]}):'')+
    frame({...chunk,choices:[{index:0,delta:{},finish_reason:'stop'}],usage})+'data: [DONE]\n\n');
}
const emptyCredits=()=>chat('credit-only','',0,{provider_credits:0.2,cost_in_usd_ticks:40_000_000});
const replacement=()=>chat('replacement','ok',8,{cost:0.001});

async function exchange(target:Model,inspectRequests:boolean,replies:Response[],cancelDuringWait=false,
  controls:Pick<StreamOptions,'onResponse'|'waitForTerminalDrain'|'onDiscardedAttempt'>={}){
  const records:RequestRecord[]=[];
  const adapter=createOmniRouteStream({getSettings:()=>({...config,reportedCost:true,inspectRequests}),
    onRequest:record=>{records.push(record);}},builtins);
  const abort=new AbortController();
  const signal=AbortSignal.any([abort.signal,AbortSignal.timeout(3500)]);
  const discarded:{reason:string;tokens:number;usd:number;requests:number;cttl?:AssistantMessage['usage']['cttl']}[]=[];
  let requests=0,waits=0;
  const events=adapter(target,context,{
    apiKey:'fixture-key',signal,...controls,
    providerRetryWait:async()=>{
      waits++;
      if(cancelDuringWait)abort.abort();
      signal.throwIfAborted();
    },
    onDiscardedAttempt:(message,reason)=>{
      const {usage}=message;
      discarded.push({reason,tokens:usage.totalTokens,usd:usage.cost.total,requests,...(usage.cttl?{cttl:usage.cttl}:{})});
      controls.onDiscardedAttempt?.(message,reason);
    },
    fetch:async()=>{
      const response=replies[requests++];
      if(!response)throw new Error('Unexpected replay');
      return response;
    },
  });
  for await(const _ of events){}
  const result=await events.result();
  expect(requests).toBe(replies.length);
  expect(waits).toBe(cancelDuringWait?1:requests-1);
  expect(records).toHaveLength(inspectRequests?1:0);
  return {result,record:records[0]!,discarded};
}

test('the native Chat response hook preserves an adapter trim independently of gateway compression and billing',async()=>{
  const reply=chatReply(pricedChat,'web-fixture','ok',{prompt_tokens:10,completion_tokens:1,total_tokens:11,cost:0.001});
  reply.headers.set('X-OmniRoute-Provider','chatgpt-web');
  reply.headers.set('X-OmniRoute-Prompt-Compacted','true');
  reply.headers.set('X-OmniRoute-Compression','off; source=off');
  const {result,record}=await exchange(pricedChat,true,[reply]);
  expect(result).toMatchObject({stopReason:'stop',usage:{totalTokens:11,cost:{total:0.001}}});
  expect(record).toMatchObject({promptCompacted:true,compression:{mode:'off',source:'off'},upstreamProvider:'chatgpt-web',
    cost:{source:'reported',usd:0.001}});
  expect(summarizeRequests([record]).cache.promptCompactions).toBe(1);
});

for(const [included,native] of [[false,false],[true,false],[true,true]] as const){
  test(`[R14] translated Chat prices cache writes once (included=${included}, native counter=${native})`,async()=>{
    const usage={prompt_tokens:included?2100:100,completion_tokens:10,total_tokens:included?2110:110,
      prompt_tokens_details:{cache_creation_tokens:2000,cache_creation_in_prompt:included,...(native?{cache_write_tokens:2000}:{})}};
    const {result,record}=await exchange(pricedChat,true,[chatReply(pricedChat,'translated','ok',usage)]);
    expect(result.stopReason).toBe('stop');
    expect(record.tokens).toEqual({input:100,output:10,cacheRead:0,cacheWrite:2000,total:2110});
    expect(record.cost.source).toBe('estimated');
    expect(record.estimatedUsd).toBeCloseTo(0.00612,12);
    expect(record.cost.usd).toBeCloseTo(0.00612,12);
    // Inspection is not authority to replace the native bill.
    expect(result.usage.cost.total).toBeCloseTo(native?0.00612:included?0.00212:0.00012,12);
    expect(record.ompTotalUsd).toBe(result.usage.cost.total);
  },5000);
}

const inclusiveUsage={input_tokens:2140,output_tokens:10,total_tokens:2150,
  input_tokens_details:{cached_tokens:40,cache_creation_tokens:2000,cache_creation_in_prompt:true}};

function completedResponses(usage:Record<string,unknown>,target=pricedResponses){
  const message={type:'message',id:'msg_fixture',role:'assistant',status:'completed',content:[{type:'output_text',text:'ok'}]};
  const response={id:'resp_fixture',model:target.id};
  return sse('translated',frame({type:'response.created',response:{...response,status:'in_progress'}})+
    frame({type:'response.output_item.added',output_index:0,item:{...message,content:[]}})+
    frame({type:'response.output_text.delta',item_id:message.id,output_index:0,content_index:0,delta:'ok'})+
    frame({type:'response.output_item.done',output_index:0,item:message})+
    frame({type:'response.completed',response:{...response,status:'completed',output:[message],usage}}));
}

test('native cache replay preserves Responses and adaptive Claude probe budgets through OmniRoute',async()=>{
  const adapter=createOmniRouteStream({getSettings:()=>({...config,stickySessions:true,inspectRequests:true})},builtins);
  const previous=getProviderHooks('omniroute');
  setProviderHooks('omniroute',{stream:adapter});
  try{
    const claude=model({id:'cc/claude-sonnet-5-5',owned_by:'claude',root:'claude-sonnet-5-5',api_format:'messages',
      max_output_tokens:8192,capabilities:{reasoning:true,effort_tiers:['low','medium','high']}});
    const claims:{path:string;body:Record<string,unknown>}[]=[];
    const replayUsage={input_tokens:8,output_tokens:1,total_tokens:9};
    const anthropicReply=()=>{
      const event=(type:string,data:object)=>`event: ${type}\n${frame({type,...data})}`;
      return sse('claude-replay',event('message_start',{message:{id:'msg_fixture',type:'message',role:'assistant',model:claude.id,
        content:[],usage:{input_tokens:8,output_tokens:0}}})+
        event('content_block_start',{index:0,content_block:{type:'text',text:''}})+
        event('content_block_delta',{index:0,delta:{type:'text_delta',text:'ok'}})+event('content_block_stop',{index:0})+
        event('message_delta',{delta:{stop_reason:'end_turn'},usage:{output_tokens:1}})+event('message_stop',{}));
    };
    const sessionId='01965a7d-0800-7000-8000-000000000041';
    for(const [target,reply] of [[responses,()=>completedResponses(replayUsage,responses)],[claude,anthropicReply]] as const){
      for(const cacheReplay of [false,true]){
        const stream=streamSimple(target,context,{cacheReplay,maxTokens:1,reasoning:'low',sessionId,cacheRetention:'short',
          apiKey:'fixture-key',signal:AbortSignal.timeout(2500),fetch:async(input,init)=>{
            const request=new Request(input,init);
            const body=await request.json() as Record<string,unknown>;
            claims.push({path:new URL(request.url).pathname,body});
            expect(JSON.stringify(body)).not.toContain(sessionId);
            return reply();
          }});
        expect(await stream.result()).toMatchObject({stopReason:'stop',content:[{type:'text',text:'ok'}]});
      }
    }
    expect(claims).toMatchObject([
      {path:'/v1/responses',body:{model:responses.id,max_output_tokens:1,prompt_cache_key:'omp-c3b4f1f2acfeb456c11b95a498c67185'}},
      {path:'/v1/responses',body:{model:responses.id,max_output_tokens:16,prompt_cache_key:'omp-c3b4f1f2acfeb456c11b95a498c67185'}},
      {path:'/v1/messages',body:{model:claude.id,max_tokens:4097,thinking:{type:'adaptive'},output_config:{effort:'low'}}},
      {path:'/v1/messages',body:{model:claude.id,max_tokens:1,thinking:{type:'adaptive'},output_config:{effort:'low'}}},
    ]);
    for(const {body} of claims.slice(2))expect(body.thinking).not.toHaveProperty('budget_tokens');
  }finally{setProviderHooks('omniroute',previous);}
},5000);

for(const inspectRequests of [true,false]){
  test(`native strict-tool latch reaches the original callback even when the replay fails (inspection=${inspectRequests})`,async()=>{
    const providerSessionState:NonNullable<StreamOptions['providerSessionState']>=new Map();
    const records:RequestRecord[]=[];
    const latches:{name:string;modelId:string}[]=[];
    const sent:{strict?:boolean;effort?:string}[]=[];
    const adapter=createOmniRouteStream({getSettings:()=>({...config,reportedCost:true,inspectRequests}),
      onRequest:record=>{records.push(record);}},builtins);
    const strictModel={...pricedChat,compat:{...pricedChat.compat,supportsStrictMode:true,toolStrictMode:'all_strict'}} as Model;
    const ctx:Context={...context,tools:[{name:'fixture',description:'Fixture tool',parameters:{type:'object',properties:{name:{type:'string'}},required:['name'],additionalProperties:false}}]};
    const options:StreamOptions={apiKey:'fixture-key',providerSessionState,signal:AbortSignal.timeout(3500),
      onProviderLatch:latch=>{latches.push(latch);throw new Error('PRIVATE CALLBACK');},
      onPayload:payload=>({...payload as object,reasoning_effort:sent.length===0?'low':'none'}),
      fetch:async(_input,init)=>{
        const body=JSON.parse(String(init?.body));
        sent.push({strict:body.tools?.[0]?.function?.strict,effort:body.reasoning_effort});
        if(sent.length===1)return Response.json({error:{type:'invalid_request_error',message:'strict tools unsupported'}},{status:400});
        if(sent.length===2)return Response.json({error:{type:'invalid_request_error',message:'PRIVATE UPSTREAM'}},{status:400});
        return chatReply(pricedChat,'next','ok',{prompt_tokens:4,completion_tokens:1});
      },
    };
    try{
      const failed=await adapter(strictModel,ctx,options).result();
      expect(failed.errorStatus).toBe(400);
      expect(latches).toMatchObject([{name:'strict-tools',modelId:pricedChat.id}]);
      const success=await adapter(strictModel,ctx,options).result();
      expect(success.stopReason).toBe('stop');
      expect(sent).toEqual([{strict:true,effort:'low'},{strict:undefined,effort:'none'},{strict:undefined,effort:'none'}]);
      expect(latches).toHaveLength(1);
      if(inspectRequests){
        expect(records).toHaveLength(2);
        expect(records[0]).toMatchObject({requestedReasoning:{effort:'none'},failedAttempts:2});
        expect(records[0].providerLatches).toEqual({'strict-tools':1});
        expect(records[1]?.providerLatches).toBeUndefined();
        expect(records[1]?.failedAttempts).toBeUndefined();
        expect(JSON.stringify(records)).not.toContain('PRIVATE');
      }else expect(records).toEqual([]);
    }finally{
      for(const state of providerSessionState.values())state.close();
    }
  },5000);
}

test('requested reasoning reflects a Responses effort fallback even when OMP does not reinvoke onPayload',async()=>{
  const records:RequestRecord[]=[];
  const sent:string[]=[];
  let payloadCalls=0;
  const adapter=createOmniRouteStream({getSettings:()=>({...config,reportedCost:true,inspectRequests:true}),
    onRequest:record=>{records.push(record);}},builtins);
  const result=await adapter(pricedResponses,context,{apiKey:'fixture-key',signal:AbortSignal.timeout(3500),
    onPayload:payload=>{payloadCalls++;return {...payload as object,reasoning:{effort:'high'}};},
    fetch:async(_input,init)=>{
      sent.push(JSON.parse(String(init?.body)).reasoning?.effort);
      if(sent.length===1)return Response.json({error:{type:'invalid_request_error',param:'reasoning.effort',
        message:'Unsupported reasoning effort "high", supported values are: "low", "medium"'}},{status:400});
      return completedResponses({input_tokens:4,output_tokens:1,total_tokens:5});
    },
  }).result();
  expect(result.stopReason).toBe('stop');
  expect(payloadCalls).toBe(1);
  expect(sent).toEqual(['high','medium']);
  expect(records).toMatchObject([{requestedReasoning:{effort:'medium'},failedAttempts:1}]);
},5000);

test('direct Mistral Nano and Flash send only top_p while custom and unrelated routes retain temperature',async()=>{
  const adapter=createOmniRouteStream({getSettings:()=>config},builtins);
  for(const [id,custom,restricted] of [
    ['mistral/mistral-5-nano',false,true],['mistral/mistral-5-0-flash',false,true],
    ['mistral/mistral-5-nano',true,false],['mistral/mistral-large-4',false,false],
  ] as const){
    const target=model({id,owned_by:'mistral',custom});
    const sent:Record<string,unknown>[]=[];
    const result=await adapter(target,context,{apiKey:'fixture-key',signal:AbortSignal.timeout(3500),topP:0.8,temperature:0.4,
      fetch:async(_input,init)=>{
        sent.push(JSON.parse(String(init?.body)));
        return chatReply(target,'sample','ok',{prompt_tokens:5,completion_tokens:1});
      },
    }).result();
    expect(result.stopReason).toBe('stop');
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({model:id,top_p:0.8});
    expect(sent[0]!.temperature).toBe(restricted?undefined:0.4);
  }
});

test('[R14] inclusive Responses separates writes from uncached input in inspection and the native bill',async()=>{
  const {result,record}=await exchange(pricedResponses,true,[completedResponses(inclusiveUsage)]);
  expect(result.stopReason).toBe('stop');
  expect(record.tokens).toEqual({input:100,output:10,cacheRead:40,cacheWrite:2000,total:2150});
  expect(record.estimatedUsd).toBeCloseTo(0.00613,12);
  expect(record.cost.source).toBe('estimated');
  expect(record.cost.usd).toBeCloseTo(0.00613,12);
  expect(result.usage).toMatchObject({input:100,output:10,cacheRead:40,cacheWrite:2000,totalTokens:2150});
  expect(result.usage.cost.total).toBeCloseTo(0.00613,12);
  expect(record.ompTotalUsd).toBe(result.usage.cost.total);
},5000);

test('[R14] an empty Chat discard journals exclusive cache writes once and leaves the replacement alone',async()=>{
  const empty=chatReply(pricedChat,'empty','',{prompt_tokens:100,completion_tokens:0,total_tokens:100,
    prompt_tokens_details:{cache_creation_tokens:2000,cache_creation_in_prompt:false}});
  const next=chatReply(pricedChat,'next','ok',{prompt_tokens:8,completion_tokens:1,total_tokens:9});
  const {record,result,discarded}=await exchange(pricedChat,true,[empty,next]);
  expect(discarded).toHaveLength(1);
  expect(discarded[0]).toMatchObject({reason:'empty-completion',tokens:2100,requests:1});
  expect(discarded[0]!.usd).toBeCloseTo(0.0061,12);
  expect(record.discardedAttempts).toEqual({count:1,reasons:{'empty-completion':1},tokens:2100,unpriced:1});
  expect(record.tokens).toEqual({input:8,output:1,cacheRead:0,cacheWrite:0,total:9});
  expect(record.estimatedUsd).toBeCloseTo(0.00001,12);
  expect(result.usage.cost.total).toBeCloseTo(0.00001,12);
},5000);

test('[R14] an internally retried Responses failure journals inclusive writes at the write rate',async()=>{
  const failure=failedResponses(pricedResponses,{code:'stream_incomplete',message:'Upstream websocket closed before response.completed'},inclusiveUsage);
  const rejected=Response.json({error:{type:'invalid_request_error',message:'Invalid request'}},{status:400});
  const {record,result,discarded}=await exchange(pricedResponses,true,[failure,rejected]);
  expect(result.errorStatus).toBe(400);
  expect(result.usage.cost.total).toBe(0);
  expect(discarded).toHaveLength(1);
  expect(discarded[0]).toMatchObject({reason:'provider-error',tokens:2150,requests:1});
  expect(discarded[0]!.usd).toBeCloseTo(0.00613,12);
  expect(record.discardedAttempts).toEqual({count:1,reasons:{'provider-error':1},tokens:2150,unpriced:1});
},5000);

test('OMP replays an interrupted Chat stream before visible output and journals its bill once',async()=>{
  const chunk={id:'chatcmpl-interrupted',object:'chat.completion.chunk',created:1750000000,model:pricedChat.id};
  const interrupted=sse('interrupted',frame({...chunk,choices:[{index:0,delta:{role:'assistant'},finish_reason:null}]})+
    frame({...chunk,choices:[],usage:{prompt_tokens:60,completion_tokens:0,total_tokens:60,cost_in_usd_ticks:40_000_000}})+
    frame({error:{type:'stream_error',message:'Upstream stream failed before completion. The stream was interrupted; retry the request.'}}));
  const next=chatReply(pricedChat,'replacement','answer',{prompt_tokens:8,completion_tokens:1,total_tokens:9,cost_in_usd_ticks:10_000_000});
  const {result,record,discarded}=await exchange(pricedChat,true,[interrupted,next]);
  expect(result).toMatchObject({stopReason:'stop',responseId:'replacement',usage:{totalTokens:9,cost:{total:0.001}}});
  expect(result.content).toEqual([expect.objectContaining({type:'text',text:'answer'})]);
  expect(discarded).toEqual([{reason:'provider-error',tokens:60,usd:0.004,requests:1}]);
  expect(record).toMatchObject({status:200,outcome:'stop',requestId:'replacement',observedResponses:2,failedAttempts:1,
    tokens:{input:8,output:1,total:9},cost:{source:'reported',usd:0.001}});
  expect(record.discardedAttempts).toEqual({count:1,reasons:{'provider-error':1},tokens:60,reportedUsd:0.004});
  expect(record.inStreamFailure).toBeUndefined();
  expect(record.streamErrorCode).toBeUndefined();
},5000);

for(const target of [pricedChat,pricedResponses]){
  test(`${target.api} keeps billed attempts separate on an in-band HTTP/2 relay failure`,async()=>{
    // No 5xx status: the SDK needs to recognize the relay signal itself.
    const error={code:'upstream_http2_stream_error',message:'Upstream HTTP/2 stream failed; PRIVATE relay detail'};
    const firstUsage={prompt_tokens:60,completion_tokens:0,total_tokens:60,cost:0.004};
    const first=target===pricedChat?sse('first',
      frame({id:'chat-first',object:'chat.completion.chunk',model:target.id,choices:[],usage:firstUsage})+
      frame({error})):failedResponses(target,error,{input_tokens:60,output_tokens:0,total_tokens:60,cost:0.004});
    const next=target===pricedChat?chatReply(target,'replacement','ok',
      {prompt_tokens:8,completion_tokens:1,total_tokens:9,cost:0.001}):
      completedResponses({input_tokens:8,output_tokens:1,total_tokens:9,cost:0.001},target);
    const {result,record,discarded}=await exchange(target,true,[first,next]);
    expect(result).toMatchObject({stopReason:'stop',content:[{type:'text',text:'ok'}],usage:{totalTokens:9,cost:{total:0.001}}});
    expect(discarded).toEqual([{reason:'provider-error',tokens:60,usd:0.004,requests:1}]);
    expect(record).toMatchObject({status:200,outcome:'stop',observedResponses:2,failedAttempts:1,
      tokens:{input:8,output:1,total:9},cost:{source:'reported',usd:0.001},
      discardedAttempts:{count:1,reasons:{'provider-error':1},tokens:60,reportedUsd:0.004}});
    expect(record.inStreamFailure).toBeUndefined();
    expect(record.streamErrorCode).toBeUndefined();
    expect(JSON.stringify(record)).not.toContain('PRIVATE');
  },5000);
}

test('an HTTP JSON failure before SSE preserves Retry-After without billing a discarded turn',async()=>{
  const records:RequestRecord[]=[];
  const retries:{status?:number;delayMs:number}[]=[];
  const discarded:AssistantMessage[]=[];
  const adapter=createOmniRouteStream({getSettings:()=>({...config,reportedCost:true,inspectRequests:true}),
    onRequest:record=>records.push(record)},builtins);
  const abort=new AbortController();
  let requests=0;
  const result=await adapter(pricedChat,context,{
    apiKey:'fixture-key',signal:AbortSignal.any([abort.signal,AbortSignal.timeout(3500)]),
    fetch:async()=>{
      if(++requests!==1)throw new Error('Unexpected replay');
      return Response.json({error:{type:'rate_limit_error',code:'rate_limit_exceeded',message:'Rate limit exceeded'}},
        {status:429,headers:{'retry-after':'7'}});
    },
    // HTTP retry uses the host scheduler; abort at its notification instead of sleeping through backoff.
    onProviderRetry:({status,delayMs})=>{retries.push({status,delayMs});abort.abort();},
    onDiscardedAttempt:message=>discarded.push(message),
  }).result();
  expect(requests).toBe(1);
  expect(retries).toEqual([{status:429,delayMs:7000}]);
  expect(result).toMatchObject({stopReason:'aborted',usage:{totalTokens:0,cost:{total:0}}});
  expect(discarded).toEqual([]);
  expect(records).toMatchObject([{status:429,outcome:'aborted',observedResponses:0,failedAttempts:1,
    retries:{count:1,reasons:{'http-429':1},delayMs:7000}}]);
  expect(records[0]?.inStreamFailure).toBeUndefined();
  expect(records[0]?.discardedAttempts).toBeUndefined();
},5000);

const mixedTtl={ephemeral_5m_input_tokens:400,ephemeral_1h_input_tokens:1600};
for(const target of [pricedChat,pricedResponses]){
  const isChat=target===pricedChat;
  const completed=(usage:Record<string,unknown>)=>isChat?chatReply(target,'translated','ok',usage):completedResponses(usage);
  function mixedUsage(output:number,native:boolean){
    const details={...inclusiveUsage.input_tokens_details,...(native?{cache_write_tokens:2000,cache_creation:mixedTtl}:{})};
    return {
      ...(isChat?{prompt_tokens:2140,completion_tokens:output,prompt_tokens_details:details}:
        {input_tokens:2140,output_tokens:output,input_tokens_details:details}),
      total_tokens:2140+output,...(native?{}:{cache_creation:mixedTtl}),
    };
  }

  for(const native of [false,true]){
    test(`[PR19] ${target.api} estimates ${native?'nested mixed TTL with matching native writes':'top-level mixed TTL'} separately from the delivered flat rate`,async()=>{
      const {result,record}=await exchange(target,true,[completed(mixedUsage(10,native))]);
      expect(result.stopReason).toBe('stop');
      expect(record.tokens).toEqual({input:100,output:10,cacheRead:40,cacheWrite:2000,total:2150});
      expect(record.cacheWrite1hTokens).toBe(1600);
      // $/M: 100 input + 10×2 output + 40×0.25 reads + 400×3 five-minute + 1600×2 one-hour.
      expect(record.estimatedUsd).toBeCloseTo(0.00453,12);
      expect(record.cost.source).toBe('estimated');
      expect(record.cost.usd).toBeCloseTo(0.00453,12);
      const split=native||!isChat;
      expect(result.usage).toMatchObject({input:split?100:2100,output:10,cacheRead:40,cacheWrite:split?2000:0,totalTokens:2150});
      expect(result.usage.cost.total).toBeCloseTo(split?0.00613:0.00213,12);
      expect(record.ompTotalUsd).toBe(result.usage.cost.total);
    },5000);
  }

  for(const settled of [false,true]){
    test(`[PR19] ${target.api} journals a mixed-TTL discard once and isolates the replacement (settled=${settled})`,async()=>{
      const ledger=SessionManager.inMemory();
      const usage={...mixedUsage(0,!settled),...(settled?{cost_in_usd_ticks:40_000_000}:{})};
      const first=isChat?chatReply(target,'empty','',usage):
        failedResponses(target,{code:'stream_incomplete',message:'Upstream websocket closed before response.completed'},usage);
      const next=completed(settled?{...mixedUsage(10,true),cost_in_usd_ticks:10_000_000}:
        isChat?{prompt_tokens:8,completion_tokens:1,total_tokens:9}:{input_tokens:8,output_tokens:1,total_tokens:9});
      const {result,record,discarded}=await exchange(target,true,[first,next],false,{
        onDiscardedAttempt:(message,reason)=>journalCompletion(ledger,{purpose:`stream-retry:${reason}`,usageOnly:true})?.(message),
      });
      const reason=isChat?'empty-completion':'provider-error';
      expect(discarded).toHaveLength(1);
      expect(discarded[0]).toMatchObject({reason,requests:1,tokens:2140,cttl:{ephemeral5m:400,ephemeral1h:1600}});
      expect(discarded[0]!.usd).toBeCloseTo(settled?0.004:0.00451,12);
      expect(ledger.getUsageStatistics().cost).toBeCloseTo(settled?0.004:0.00451,12);
      expect(record.discardedAttempts).toEqual({count:1,reasons:{[reason]:1},tokens:2140,...(settled?{reportedUsd:0.004}:{unpriced:1})});
      expect(result.stopReason).toBe('stop');
      expect(result.usage.totalTokens).toBe(settled?2150:9);
      expect(result.usage.cost.total).toBeCloseTo(settled?0.001:0.00001,12);
      expect(record.ompTotalUsd).toBe(result.usage.cost.total);
      expect(record.estimatedUsd).toBeCloseTo(settled?0.00453:0.00001,12);
      expect(record.cacheWrite1hTokens).toBe(settled?1600:undefined);
      expect(record.cost.source).toBe(settled?'reported':'estimated');
      expect(record.cost.usd).toBeCloseTo(settled?0.001:0.00001,12);
      ledger.appendMessage(result);
      expect(ledger.getUsageStatistics().cost).toBeCloseTo(settled?0.005:0.00452,12);
    },5000);
  }
}

for(const [scenario,tiers,status,estimate] of [
  ['partial one-hour tier with flat-rate remainder',{ephemeral_1h_input_tokens:1600},undefined,0.00453],
  ['overcounted tiers',{...mixedTtl,ephemeral_5m_input_tokens:401},undefined,0.00613],
  ['invalid five-minute tier',{...mixedTtl,ephemeral_5m_input_tokens:'400'},undefined,0.00613],
  ['gateway-rejected tiers',mixedTtl,'invalid',0.00613],
] as const){
  test(`[PR19] translated Chat prices exclusive writes once with ${scenario}`,async()=>{
    const usage={prompt_tokens:140,completion_tokens:10,total_tokens:150,prompt_tokens_details:{
      cached_tokens:40,cache_creation_tokens:2000,cache_creation_in_prompt:false,
      cache_creation:tiers,cache_creation_tier_status:status,
    }};
    const {result,record}=await exchange(pricedChat,true,[chatReply(pricedChat,'translated','ok',usage)]);
    expect(record.tokens).toEqual({input:100,output:10,cacheRead:40,cacheWrite:2000,total:2150});
    expect(record.estimatedUsd).toBeCloseTo(estimate,12);
    expect(result.usage.cost.total).toBeCloseTo(0.00013,12);
  },5000);
}

test('[R15] cancelling Messages backoff retains observed counters and an estimate, not a second charge',async()=>{
  const partial=interruptedMessages({input_tokens:100,output_tokens:0,cache_read_input_tokens:40,cache_creation_input_tokens:2000});
  const {result,record,discarded}=await exchange(messages,true,[partial],true);
  expect(result.stopReason).toBe('aborted');
  expect(result.usage.totalTokens).toBe(0);
  expect(result.usage.cost.total).toBe(0);
  expect(record.ompTotalUsd).toBe(0);
  expect(discarded).toEqual([]);
  expect(record.discardedAttempts).toBeUndefined();
  expect(record.tokens).toEqual({input:100,output:0,cacheRead:40,cacheWrite:2000,total:2140});
  expect(record.cost.source).toBe('estimated');
  expect(record.estimatedUsd).toBeCloseTo(0.00264,12);
  expect(record.cost.usd).toBeCloseTo(0.00264,12);
},5000);

for(const explicitZero of [false,true]){
  test(`[R15] Chat EOF after visible text distinguishes missing usage from zero (explicit zero=${explicitZero})`,async()=>{
    const chunk={id:'partial',object:'chat.completion.chunk',model:pricedChat.id};
    const partial=sse('partial',frame({...chunk,choices:[{index:0,delta:{role:'assistant',content:'partial text'},finish_reason:null}]})+
      (explicitZero?frame({...chunk,choices:[],usage:{prompt_tokens:0,completion_tokens:0,total_tokens:0}}):''));
    const {result,record,discarded}=await exchange(pricedChat,true,[partial]);
    expect(result.stopReason).toBe('error');
    expect(result.content).toContainEqual(expect.objectContaining({type:'text',text:'partial text'}));
    expect(result.usage.cost.total).toBe(0);
    expect(record.ompTotalUsd).toBe(0);
    expect(discarded).toEqual([]);
    expect(record.estimatedUsd).toBe(explicitZero?0:undefined);
    expect(record.cost).toEqual(explicitZero?{source:'estimated',usd:0}:{source:'unknown'});
  },5000);
}

for(const inspectRequests of [false,true])for(const reportedCost of [false,true]){
  test(`Responses internal retry matches stock delivery and journals only the opted-in bridge (inspect=${inspectRequests}, cost=${reportedCost})`,async()=>{
    async function run(extension:boolean,journal:boolean){
      const ledger=journal?SessionManager.inMemory():undefined;
      const records:RequestRecord[]=[];
      const usage={input_tokens:8,output_tokens:1,total_tokens:9,cost:0.004,usage_evidence:{input:{source:'estimated'}}};
      const replies=[failedResponses(pricedResponses,{code:'stream_incomplete',message:'Upstream websocket closed before response.completed'},usage),
        completedResponses({input_tokens:3,output_tokens:2,total_tokens:5,cost:0.001})];
      const adapter=createOmniRouteStream({getSettings:()=>({...config,reportedCost,inspectRequests}),onRequest:record=>records.push(record)},builtins);
      let permits=0;
      const common:StreamOptions={apiKey:'fixture-key',signal:AbortSignal.timeout(3500),providerRetryWait:async()=>{},
        beforeDispatch:()=>{permits++;},maxInFlightRequests:{omniroute:1},
        fetch:async()=>{const response=replies.shift();if(!response)throw new Error('Unexpected send');return response;},
        ...(ledger?{onDiscardedAttempt:(message,reason)=>journalCompletion(ledger,{purpose:`stream-retry:${reason}`,usageOnly:true})?.(message)}:{})};
      try{
        const previous=getProviderHooks('omniroute');
        setProviderHooks('omniroute',extension?{stream:adapter}:{});
        let result:AssistantMessage;
        try{
          result=await streamSimple(pricedResponses,context,{...common,preferWebsockets:false,statefulResponses:false}).result();
        }finally{setProviderHooks('omniroute',previous);}
        expect(replies).toEqual([]);
        expect(permits).toBe(1);
        const entries=ledger?.getEntries().filter(entry=>entry.type==='model_usage')??[];
        return {result,records,entries,discardedUsd:ledger?.getUsageStatistics().cost??0};
      }finally{await ledger?.close();}
    }
    const stock=await run(false,true);
    expect(stock.entries).toHaveLength(0);
    for(const journal of [false,true]){
      const {result,records,entries,discardedUsd}=await run(true,journal);
      expect(result.content).toEqual(stock.result.content);
      expect(result.stopReason).toBe('stop');
      expect(result.usage.totalTokens).toBe(stock.result.usage.totalTokens);
      expect(result.usage.cost.total).toBe(reportedCost?0.001:stock.result.usage.cost.total);
      expect(entries).toHaveLength(reportedCost&&journal?1:0);
      expect(discardedUsd).toBe(reportedCost&&journal?0.004:0);
      if(inspectRequests){
        expect(records).toMatchObject([{discardedAttempts:{count:1,tokens:9,reportedUsd:0.004},reportedUsd:0.001}]);
        expect(records[0]?.tokenSources).toBeUndefined();
      }else expect(records).toEqual([]);
    }
  });
}

test('image extraBody cannot change the checked model before generation or editing',async()=>{
  const image=buildModel({...pricedChat,api:'openai-images',kind:'image'});
  let lookups=0,posts=0;
  for(const editing of [false,true]){
    const model=editing?'openrouter/recraft/recraft-v2':'openrouter/krea/k3-edit';
    const target={...image,compat:{...image.compat,extraBody:{model}}};
    const inputImages=editing?[{data:'AA==',mimeType:'image/png'}]:[];
    await expect(generateOmniRouteImage({baseUrl:image.baseUrl,live:()=>true},target,{prompt:'fixture',inputImages},
      {apiKey:()=>{lookups++;return 'fixture-key';},fetch:async()=>{posts++;return new Response(null,{status:400});}}))
      .rejects.toThrow(/model override/i);
  }
  expect(lookups).toBe(0);
  expect(posts).toBe(0);
});

test('native image extraBody cannot inject a mask outside the approved edit flow',async()=>{
  const image=buildModel({...pricedChat,api:'openai-images',kind:'image'});
  const target={...image,requestModelId:'openrouter/krea/k3-edit',compat:{...image.compat,extraBody:{mask:'data:image/png;base64,AA=='}}};
  let lookups=0,posts=0;
  await expect(generateOmniRouteImage({baseUrl:image.baseUrl,live:()=>true},target,
    {prompt:'fixture',inputImages:[{data:'AA==',mimeType:'image/png'}]},
    {apiKey:()=>{lookups++;return 'fixture-key';},fetch:async()=>{posts++;return new Response(null,{status:400});}}))
    .rejects.toThrow(/mask/i);
  expect(lookups).toBe(0);
  expect(posts).toBe(0);
});

test('a native edit 404 falls back only for generation-capable wire IDs',async()=>{
  const image=buildModel({...pricedChat,api:'openai-images',kind:'image'});
  const editOnly='openrouter/krea/k3-edit',ordinary='openrouter/krea/k3-edit-preview';
  const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const request={prompt:'fixture',inputImages:[{data:png,mimeType:'image/png'}]};
  for(const [id,requestModelId,throws] of [[editOnly,undefined,false],[ordinary,editOnly,false],
    [ordinary,'openrouter/recraft/remove-background',true],[editOnly,ordinary,false]] as const){
    const calls:[string,string][]=[];
    let lookups=0;
    const target={...image,id,requestModelId};
    const result=generateOmniRouteImage({baseUrl:image.baseUrl,live:()=>true},target,request,{
      apiKey:()=>{lookups++;return 'fixture-key';},signal:AbortSignal.timeout(2000),fetch:async(input,init)=>{
        calls.push([String(input),JSON.parse(String(init?.body)).model]);
        if(calls.length===1){
          if(throws)throw new ProviderHttpError('private upstream rejection',404);
          return new Response('private upstream rejection',{status:404});
        }
        return Response.json({data:[{b64_json:png}]});
      },
    });
    if(requestModelId===ordinary){
      expect((await result).images[0]?.data).toBe(png);
      expect(calls).toEqual([[`${image.baseUrl}/images/edits`,ordinary],[`${image.baseUrl}/images/generations`,ordinary]]);
    }else{
      await expect(result).rejects.toThrow(throws?/cannot fall back/i:/HTTP 404/);
      if(!throws)expect(lookups).toBe(1);
      expect(calls).toEqual([[`${image.baseUrl}/images/edits`,requestModelId??id]]);
    }
  }
});

test('image header pricing allocates a charge even when the native body is total-only',async()=>{
  const image=buildModel({...pricedChat,api:'openai-images',kind:'image'});
  const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  for(const [status,header,bodyCost,expectedTotal,expectedInput] of [
    ['known','0.0000000001',0.02,1e-10,1e-10],['known','0',0.02,0,0],
    ['unknown','0.2',0.02,0,0],[undefined,undefined,0.02,0.02,0],
  ] as const){
    const headers=new Headers();
    if(status)headers.set('x-omniroute-cost-status',status);
    if(header)headers.set('x-omniroute-response-cost',header);
    const result=await generateOmniRouteImage({baseUrl:image.baseUrl,live:()=>true},image,{prompt:'fixture',count:1},
      {apiKey:'fixture-key',fetch:async()=>Response.json({data:[{b64_json:png}],usage:{input_tokens:4,output_tokens:2,cost:bodyCost}},{headers})});
    expect(result.images).toEqual([{data:png,mimeType:'image/png'}]);
    expect(result.usage).toMatchObject({input:4,output:2,cost:{input:expectedInput,output:0,cacheRead:0,cacheWrite:0,total:expectedTotal}});
  }
});

test('translated Messages error retains only supplied usage and never becomes an empty success',async()=>{
  const first={type:'message_start',message:{id:'msg_kiro',type:'message',role:'assistant',model:messages.id,content:[],stop_reason:null,
    usage:{input_tokens:7,output_tokens:0,usage_evidence:{input:{source:'reported'}}}}};
  const error={type:'error',error:{type:'api_error',code:'bad_gateway',message:'PRIVATE translated failure'}};
  const feed=sse('translated-messages',[first,{type:'content_block_start',index:0,content_block:{type:'text',text:''}},
    {type:'content_block_delta',index:0,delta:{type:'text_delta',text:'partial text'}},error]
    .map(event=>`event: ${event.type}\n`+frame(event)).join(''));
  const target=buildModel({...messages,name:'Fixture [price unknown] [credit-metered]',cost:{input:0,output:0,cacheRead:0,cacheWrite:0}});
  const {result,record,discarded}=await exchange(target,true,[feed]);
  expect(result.stopReason).toBe('error');
  expect(discarded).toEqual([]);
  expect(record).toMatchObject({status:200,outcome:'error',observedResponses:1,failedAttempts:1,
    inStreamFailure:true,streamErrorCode:'bad_gateway',tokens:{input:7},tokenSources:{input:'reported'},cost:{source:'unknown'}});
  expect(record.providerCredits).toBeUndefined();
  expect(JSON.stringify(record)).not.toContain('PRIVATE');
});

function claudeStop(reason:'end_turn'|'stop_sequence'|'refusal',realText?:string){
  const events=[{type:'message_start',message:{id:'msg_clean',type:'message',role:'assistant',model:messages.id,content:[],stop_reason:null,
    usage:{input_tokens:7,output_tokens:0,usage_evidence:{input:{source:'reported'}}}}},
    ...(realText?[{type:'content_block_start',index:0,content_block:{type:'text',text:''}},
      {type:'content_block_delta',index:0,delta:{type:'text_delta',text:realText}},{type:'content_block_stop',index:0}]:[]),
    {type:'message_delta',delta:{stop_reason:reason,stop_sequence:reason==='stop_sequence'?'fixture-stop':null},
      usage:{output_tokens:realText?2:1,cost:realText?0.001:0.004,usage_evidence:{output:{source:'reported'}}}},
    {type:'message_stop'}];
  return sse(realText?'replacement':'first',events.map(event=>`event: ${event.type}\n`+frame(event)).join('').trimEnd());
}

for(const reason of ['end_turn','stop_sequence','refusal'] as const)test(`Messages ${reason} keeps native replay, cache warming and cancellation distinct`,async()=>{
  for(const scenario of (reason==='refusal'?['ordinary']:['ordinary','warm','cancel']) as readonly string[]){
    for(const extension of [false,true]){
      const inspect:RequestRecord[]=[];
      const adapter=createOmniRouteStream({getSettings:()=>({...config,reportedCost:true,inspectRequests:true}),onRequest:r=>inspect.push(r)},builtins);
      const abort=new AbortController();
      const seen:number[]=[];
      const discarded:{reason:string;tokens:number;usd:number}[]=[];
      const warm=scenario==='warm';
      const replies=[claudeStop(reason)];
      if(scenario==='ordinary'&&reason!=='refusal')replies.push(claudeStop('end_turn','real reply'));
      const opts:StreamOptions={apiKey:'fixture-key',signal:AbortSignal.any([abort.signal,AbortSignal.timeout(3500)]),
        ...(warm?{maxTokens:1,cacheReplay:true,acceptEmptyResponse:true}:{}),
        providerRetryWait:async()=>{if(scenario==='cancel'){abort.abort();abort.signal.throwIfAborted();}},
        onDiscardedAttempt:({usage},why)=>discarded.push({reason:why,tokens:usage.totalTokens,usd:usage.cost.total}),
        fetch:async(_input,init)=>{seen.push(JSON.parse(String(init?.body)).max_tokens);const response=replies.shift();
          if(!response)throw new Error('Unexpected Messages replay');return response;}};
      const result=await (extension?adapter(messages,context,opts):builtins.streamAnthropic(messages as Model<'anthropic-messages'>,
        context,{...opts,isOAuth:false,statefulResponses:false})).result();
      const replacementSend=scenario==='ordinary'&&reason!=='refusal';
      expect(seen).toHaveLength(replacementSend?2:1);
      if(warm)expect(seen).toEqual([1]);
      expect(result.stopReason).toBe(scenario==='cancel'?'aborted':reason==='refusal'?'error':'stop');
      if(replacementSend)expect(result.content).toContainEqual(expect.objectContaining({type:'text',text:'real reply'}));
      else expect(result.content).toEqual([]);
      if(extension){
        expect(inspect).toHaveLength(1);
        if(replacementSend){
          expect(discarded).toEqual([{reason:'empty-completion',tokens:8,usd:0.004}]);
          expect(inspect[0]).toMatchObject({discardedAttempts:{count:1,tokens:8,reportedUsd:0.004},
            reportedUsd:0.001,tokenSources:{input:'reported',output:'reported'}});
        }else if(warm){
          expect(discarded).toEqual([]);
          expect(inspect[0]).toMatchObject({tokens:{input:7,output:1,total:8},reportedUsd:0.004,
            tokenSources:{input:'reported',output:'reported'}});
        }else{
          expect(discarded).toEqual([]);
          expect(inspect[0]).toMatchObject({observedResponses:1,tokens:{input:7,output:1,total:8},reportedUsd:0.004});
          expect(inspect[0]?.discardedAttempts).toBeUndefined();
        }
      }
    }
  }
});

test('a real Messages session journals the provider empty replay without another session continuation',async()=>{
  const root=await mkdtemp(join(tmpdir(),'omniroute-empty-messages-'));
  const auth=await AuthStorage.create(':memory:');
  const previous=getProviderHooks('omniroute');
  const records:RequestRecord[]=[];
  const bodies:{model:string;messages:unknown[]}[]=[];
  const gateway=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(request){
    if(new URL(request.url).pathname!=='/v1/messages'||request.method!=='POST')return new Response(null,{status:404});
    bodies.push(await request.json() as (typeof bodies)[number]);
    if(bodies.length===1)return claudeStop('stop_sequence');
    if(bodies.length===2)return claudeStop('end_turn','real session reply');
    return new Response(null,{status:400});
  }});
  const baseUrl=`http://127.0.0.1:${gateway.port}/v1`;
  const settings=Settings.isolated({'advisor.enabled':false,'compaction.enabled':false,'providers.cacheWarming':'off',
    'prewalk.auto':'off','find.enabled':'off','retry.enabled':false});
  const registry=new ModelRegistry(auth,join(root,'models.yml'),{ignoreLocalModelConfig:true,cacheDbPath:join(root,'models.db'),settings,
    fetch:async()=>{throw new Error('Unexpected registry request');}});
  const manager=SessionManager.inMemory(root);
  let session:AgentSession|undefined;
  try{
    const adapter=createOmniRouteStream({getSettings:()=>({...config,baseUrl,reportedCost:true,inspectRequests:true}),onRequest:r=>records.push(r)},builtins);
    const spec=mapCatalog({data:[{id:messages.id,owned_by:'claude',pricing:{input:1,output:2,cache_creation:1.25}}]},config).models[0]!;
    registry.registerProvider('omniroute',{apiKey:'fixture-key',baseUrl,api:'anthropic-messages',models:[spec],stream:adapter},root);
    const selected=registry.find('omniroute',messages.id);
    expect(selected?.api).toBe('anthropic-messages');
    ({session}=await createAgentSession({cwd:root,agentDir:root,model:selected,modelRegistry:registry,settings,sessionManager:manager,
      bindProcessState:false,restrictToolNames:true,toolNames:[],enableMCP:false,enableLsp:false,enableIrc:false,skipPythonPreflight:true,
      skills:[],promptTemplates:[],noContextFiles:true,disableExtensionDiscovery:true,deferInteractiveStartupWork:true,systemPrompt:'Fixture assistant.',
      deadline:Date.now()+5000,assertDispatchModel(model){expect(model.baseUrl).toBe(baseUrl);}}));
    await session.prompt('Please reply.');
    await session.waitForIdle();
    expect(session.getLastAssistantMessage()).toMatchObject({stopReason:'stop',content:[{type:'text',text:'real session reply'}],usage:{cost:{total:0.001}}});
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toEqual(bodies[1]);
    expect(records).toMatchObject([{observedResponses:2,discardedAttempts:{count:1,tokens:8,reportedUsd:0.004},reportedUsd:0.001}]);
    expect(manager.getEntries().filter(entry=>entry.type==='model_usage')).toMatchObject([
      {purpose:'stream-retry:empty-completion',usage:{totalTokens:8,cost:{total:0.004}}},
    ]);
  }finally{
    try{if(session)await session.dispose();else await manager.close();}
    finally{
      registry.clearSourceRegistrations(root);
      setProviderHooks('omniroute',previous);
      gateway.stop(true);
      try{await auth.close();}
      finally{closeModelCache();await rm(root,{recursive:true,force:true});}
    }
  }
},5000);

test('a cut Chat answer cannot replay committed text or run the accompanying tool call',async()=>{
  const root=await mkdtemp(join(tmpdir(),'omniroute-cut-chat-'));
  const auth=await AuthStorage.create(':memory:');
  const previous=getProviderHooks('omniroute');
  const records:RequestRecord[]=[];
  const posts:{model:string;tools?:{function:{name:string}}[];messages?:Array<{role:string;content?:unknown;tool_call_id?:string;tool_calls?:Array<{id:string}>}>}[]=[];
  const toolName='fixture_effect';
  const chunk={id:'chat-cut',object:'chat.completion.chunk',model:pricedChat.id};
  const delta=(value:object,finish_reason:string|null=null)=>frame({...chunk,choices:[{index:0,delta:value,finish_reason}]});
  const continuesInterruptedToolTurn=Bun.semver.satisfies(codingAgentPackage.version,'>=19.9.2');
  const gateway=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(request){
    if(new URL(request.url).pathname!=='/v1/chat/completions'||request.method!=='POST')return new Response(null,{status:404});
    posts.push(await request.json() as (typeof posts)[number]);
    if(posts.length===2 && continuesInterruptedToolTurn){
      return sse('continue-chat',delta({role:'assistant',content:' continued'})+
        frame({...chunk,choices:[],usage:{prompt_tokens:24,completion_tokens:3,total_tokens:27,cost:0.002}})+
        delta({},'stop')+'data: [DONE]\n\n');
    }
    if(posts.length!==1)return Response.json({error:{message:'Unexpected replay'}},{status:400});
    return sse('cut-chat',delta({role:'assistant',content:'partial answer'})+
      delta({tool_calls:[{index:0,id:'call_fixture',type:'function',function:{name:toolName,arguments:'{"value":"fixture"}'}}]})+
      frame({...chunk,choices:[],usage:{prompt_tokens:16,completion_tokens:4,total_tokens:20,cost:0.004}})+
      frame({...chunk,choices:[{index:0,delta:{},finish_reason:'error'}],error:{
        code:'upstream_http2_stream_error',message:'Upstream HTTP/2 stream failed; PRIVATE relay detail'}})+'data: [DONE]\n\n');
  }});
  const baseUrl=`http://127.0.0.1:${gateway.port}/v1`;
  const settings=Settings.isolated({'advisor.enabled':false,'compaction.enabled':false,'providers.cacheWarming':'off',
    'prewalk.auto':'off','find.enabled':'off','retry.enabled':true,'retry.maxRetries':1,'retry.baseDelayMs':1});
  const registry=new ModelRegistry(auth,join(root,'models.yml'),{ignoreLocalModelConfig:true,cacheDbPath:join(root,'models.db'),settings,
    fetch:async()=>{throw new Error('Unexpected registry request');}});
  const manager=SessionManager.inMemory(root);
  let session:AgentSession|undefined;
  let effects=0;
  try{
    const adapter=createOmniRouteStream({getSettings:()=>({...config,baseUrl,reportedCost:true,inspectRequests:true}),onRequest:r=>records.push(r)},builtins);
    const spec=mapCatalog({data:[{id:pricedChat.id,api_format:'chat',pricing}]},config).models[0]!;
    registry.registerProvider('omniroute',{apiKey:'fixture-key',baseUrl,api:'openai-completions',models:[spec],stream:adapter},root);
    ({session}=await createAgentSession({cwd:root,agentDir:root,model:registry.find('omniroute',pricedChat.id),modelRegistry:registry,
      settings,sessionManager:manager,bindProcessState:false,restrictToolNames:true,allowRestrictedCustomTools:true,toolNames:[toolName],
      customTools:[{name:toolName,label:'Fixture effect',description:'Record a fixture-only effect',approval:'read',loadMode:'essential',
        parameters:z.object({value:z.string()}),async execute(){effects++;return {content:[{type:'text',text:'effect recorded'}]};}}],
      enableMCP:false,enableLsp:false,enableIrc:false,skipPythonPreflight:true,skills:[],promptTemplates:[],noContextFiles:true,
      disableExtensionDiscovery:true,deferInteractiveStartupWork:true,systemPrompt:'Fixture assistant.',deadline:Date.now()+5000,
      assertDispatchModel(target){expect(target.baseUrl).toBe(baseUrl);}}));
    session.setTextOutput('committed');
    const text:string[]=[];
    const unsubscribe=session.subscribe(event=>{
      if(event.type==='message_update'&&event.assistantMessageEvent.type==='text_delta')text.push(event.assistantMessageEvent.delta);
    });
    try{await session.prompt('Please reply.');await session.waitForIdle();}
    finally{unsubscribe();}
    expect(posts[0]?.tools?.map(tool=>tool.function.name)).toEqual([toolName]);
    expect(effects).toBe(0);
    if(continuesInterruptedToolTurn){
      // OMP 19.9.2+ continues resolved mid-stream HTTP/2 drops with preserveFailedTurn=true,
      // keeping committed text and synthetic unexecuted tool results rather than replaying.
      expect(posts).toHaveLength(2);
      expect(posts[1]?.messages?.some(m=>m.role==='assistant' && m.content==='partial answer' && m.tool_calls?.some(c=>c.id==='call_fixture'))).toBe(true);
      expect(posts[1]?.messages?.some(m=>m.role==='tool' && m.tool_call_id==='call_fixture')).toBe(true);
      expect(text.join('')).toBe('partial answer continued');
      expect(session.getLastAssistantMessage()).toMatchObject({stopReason:'stop',content:[{type:'text',text:' continued'}],
        usage:{totalTokens:27,cost:{total:0.002}}});
      expect(records).toMatchObject([
        {status:200,outcome:'error',requestId:'cut-chat',observedResponses:1,failedAttempts:1,
          inStreamFailure:true,streamErrorCode:'upstream_http2_stream_error',cost:{source:'reported',usd:0.004}},
        {status:200,outcome:'stop',requestId:'continue-chat',observedResponses:1,
          cost:{source:'reported',usd:0.002}},
      ]);
    }else{
      expect(posts).toHaveLength(1);
      expect(text.join('')).toBe('partial answer');
      expect(session.getLastAssistantMessage()).toMatchObject({stopReason:'error',content:[{type:'text',text:'partial answer'},
        {type:'toolCall',id:'call_fixture',name:toolName,arguments:{value:'fixture'}}],usage:{totalTokens:20,cost:{total:0.004}}});
      expect(records).toMatchObject([{status:200,outcome:'error',requestId:'cut-chat',observedResponses:1,failedAttempts:1,
        inStreamFailure:true,streamErrorCode:'upstream_http2_stream_error',cost:{source:'reported',usd:0.004}}]);
    }
    expect(records[0]?.discardedAttempts).toBeUndefined();
    expect(JSON.stringify(records)).not.toContain('PRIVATE');
  }finally{
    try{if(session)await session.dispose();else await manager.close();}
    finally{
      registry.clearSourceRegistrations(root);
      setProviderHooks('omniroute',previous);
      gateway.stop(true);
      try{await auth.close();}
      finally{closeModelCache();await rm(root,{recursive:true,force:true});}
    }
  }
},5000);

test('[R16] OMP journals both attempts but the live cost gate meters only the replacement',async()=>{
  const ledger=SessionManager.inMemory();
  try{
    const settings=Settings.isolated({'session.maxCost':0.003});
    const gate=new CostGate(settings,ledger.getUsageStatistics().cost,()=>{});
    let currentGate=gate;
    const records:RequestRecord[]=[];
    const adapter=createOmniRouteStream({getSettings:()=>({...config,reportedCost:true,inspectRequests:true}),
      onRequest:record=>{records.push(record);}},builtins);
    const replies=[emptyCredits(),replacement()];
    const stream=createSettingsAwareStreamFn(settings,(target,ctx,options)=>adapter(target,ctx,{
      ...options,apiKey:'fixture-key',
      fetch:async()=>{
        const reply=replies.shift();
        if(!reply)throw new Error('Unexpected replay');
        return reply;
      },
    }));
    const send=guardStreamFn(stream,()=>currentGate);
    const pending=send(credits,context,{
      signal:AbortSignal.timeout(3500),providerRetryWait:async()=>{},
      onDiscardedAttempt:(message,reason)=>journalCompletion(ledger,{purpose:`stream-retry:${reason}`,usageOnly:true})?.(message),
    });
    // A session switch during the replay must not move either charge to the new gate.
    currentGate=new CostGate(settings,0,()=>{});
    const events=await pending;
    for await(const _ of events){}
    const result=await events.result();
    expect(replies).toHaveLength(0);
    expect(result.stopReason).toBe('stop');
    expect(result.usage.cost.total).toBe(0.001);
    expect(ledger.getUsageStatistics().cost).toBe(0.004);
    ledger.appendMessage(result);
    const recorded=ledger.getUsageStatistics().cost;
    expect(recorded).toBeCloseTo(0.005,12);
    expect(currentGate.spent).toBe(0);
    expect(gate.spent).toBe(0.001);
    expect(gate.check()).toBeUndefined();
    const summary=summarizeRequests(records);
    expect(summary.delivered.reported).toEqual({count:1,usd:0.001});
    expect(summary.discarded).toEqual({count:1,reasons:{'empty-completion':1},tokens:0,reportedCount:1,reportedUsd:0.004,unpriced:0});
    expect(summary.failedAttempts).toBe(0);
    currentGate=new CostGate(settings,recorded,()=>{});
    expect(currentGate.check()?.cap).toBe(0.003);
    await expect(Promise.resolve(send(credits,context))).rejects.toBeInstanceOf(CostCapError);
  }finally{
    await ledger.close();
  }
},5000);

test('cancelled Responses backoff inspects the failed usage without billing the cleared native result',async()=>{
  const failure=failedResponses(responses,{code:'stream_incomplete',message:'Upstream websocket closed before response.completed'},
    {input_tokens:100,output_tokens:10,total_tokens:110});
  const {result,record,discarded}=await exchange(responses,true,[failure],true);
  expect(result.stopReason).toBe('aborted');
  expect(result.usage.totalTokens).toBe(0);
  expect(result.usage.cost.total).toBe(0);
  expect(discarded).toEqual([]);
  expect(record.discardedAttempts).toBeUndefined();
  expect(record.requestId).toBe('first');
  expect(record.outcome).toBe('aborted');
  expect(record.tokens).toEqual({input:100,output:10,cacheRead:0,cacheWrite:0,total:110});
  expect(record.estimatedUsd).toBeCloseTo(0.00012,12);
  expect(record.cost.source).toBe('estimated');
  expect(record.cost.usd).toBeCloseTo(0.00012,12);
  expect(record.ompTotalUsd).toBe(0);
},5000);

for(const clear of [false,true]){
  test(`discarded Messages prices one-hour writes across cumulative usage updates (clear=${clear})`,async()=>{
    const interrupted=interruptedMessages({
      input_tokens:8,output_tokens:0,cache_creation_input_tokens:100,
      cache_creation:{ephemeral_5m_input_tokens:20,ephemeral_1h_input_tokens:80},
    },{output_tokens:1,...(clear?{cache_creation_input_tokens:0,
      cache_creation:{ephemeral_5m_input_tokens:0,ephemeral_1h_input_tokens:0}}:{})});
    const rejected=Response.json({error:{type:'invalid_request_error',message:'Invalid request'}},{status:400});
    const {result,record,discarded}=await exchange(messages,true,[interrupted,rejected]);
    expect(result.errorStatus).toBe(400);
    expect(result.usage.cost.total).toBe(0);
    expect(discarded).toHaveLength(1);
    const attempt=discarded[0]!;
    expect(attempt).toMatchObject({reason:'provider-error',requests:1,tokens:clear?9:109});
    expect(attempt.cttl).toEqual(clear?undefined:{ephemeral5m:20,ephemeral1h:80});
    // $1/M input, $2/M output, $1.25/M five-minute and $2/M one-hour writes.
    expect(attempt.usd).toBeCloseTo(clear?0.00001:0.000195,12);
    expect(record.discardedAttempts).toEqual({count:1,reasons:{'provider-error':1},tokens:clear?9:109,unpriced:1});
  },5000);
}

for(const inspect of [true,false]){
  for(const [target,interrupted] of [[messages,interruptedMessages],[responses,interruptedResponses]] as const){
    test(`${target.api} HTTP 400 replay cannot inherit the interrupted HTTP 200 charge (inspect=${inspect})`,async()=>{
      const rejected=Response.json({error:{type:'invalid_request_error',message:'Invalid request'}},{status:400});
      const {result,record}=await exchange(target,inspect,[interrupted(),rejected]);
      expect(result.stopReason).toBe('error');
      expect(result.errorStatus).toBe(400);
      expect(result.usage.cost).toEqual({input:0,output:0,cacheRead:0,cacheWrite:0,total:0});
      if(inspect){
        expect(record.status).toBe(400);
        expect(record.requestId).not.toBe('first');
        expect(record.responseModel).toBeUndefined();
        expect(record.reportedUsd).toBeUndefined();
        expect(record.cost.source).not.toBe('reported');
        expect(record.ompTotalUsd).toBe(0);
      }
    },5000);

    test(`${target.api} cancellation during backoff retains the interrupted charge once (inspect=${inspect})`,async()=>{
      const {result,record,discarded}=await exchange(target,inspect,[interrupted()],true);
      expect(result.stopReason).toBe('aborted');
      expect(result.usage.cost.total).toBe(0.125);
      expect(discarded).toEqual([]);
      if(inspect){
        expect(record.status).toBe(200);
        expect(record.requestId).toBe('first');
        expect(record.cost).toEqual({source:'reported',usd:0.125});
        expect(record.discardedAttempts).toBeUndefined();
      }
    },5000);
  }

  test(`late Chat usage after a cached empty finish belongs only to the discard (inspect=${inspect})`,async()=>{
    const chunk={id:'empty',object:'chat.completion.chunk',model:credits.id};
    const usage={prompt_tokens:5,completion_tokens:0,total_tokens:5,prompt_tokens_details:{cached_tokens:3}};
    const encoder=new TextEncoder();
    const first=sse('empty',new ReadableStream<Uint8Array>({
      start(controller){
        controller.enqueue(encoder.encode(frame({...chunk,choices:[{index:0,delta:{role:'assistant'},finish_reason:null}]})+
          frame({...chunk,choices:[{index:0,delta:{},finish_reason:'stop'}],usage})));
      },
      async pull(controller){
        // Positive cached tokens let OMP finish immediately. Its ungated drain runs
        // beside the retry, which can reach replacement headers in this same turn.
        await nextTurn();
        controller.enqueue(encoder.encode(frame({...chunk,choices:[],usage:{...usage,provider_credits:0.2,
          cost_in_usd_ticks:40_000_000}})+'data: [DONE]\n\n'));
        controller.close();
      },
    },{highWaterMark:0}));
    const {result,record,discarded}=await exchange(credits,inspect,[first,replacement()],false,{
      waitForTerminalDrain:false,
      onResponse:async({headers})=>{
        if(headers['x-omniroute-request-id']==='replacement')await nextTurn();
      },
    });
    expect(discarded).toEqual([{reason:'empty-completion',tokens:5,usd:0.004,requests:1}]);
    expect(result.stopReason).toBe('stop');
    expect(result.usage.totalTokens).toBe(9);
    expect(result.usage.cost.total).toBe(0.001);
    if(inspect){
      expect(record.requestId).toBe('replacement');
      expect(record.cost).toEqual({source:'reported',usd:0.001});
      expect(record.providerCredits).toBeUndefined();
      expect(record.discardedAttempts).toEqual({count:1,reasons:{'empty-completion':1},tokens:5,reportedUsd:0.004});
    }
  },5000);

  test(`credit-only empty completion is journaled once before replacement (inspect=${inspect})`,async()=>{
    const {result,record,discarded}=await exchange(credits,inspect,[emptyCredits(),replacement()]);
    expect(result.stopReason).toBe('stop');
    expect(result.usage.totalTokens).toBe(9);
    expect(result.usage.cost.total).toBe(0.001);
    expect(discarded).toEqual([{reason:'empty-completion',tokens:0,usd:0.004,requests:1}]);
    if(inspect){
      expect(record.requestId).toBe('replacement');
      expect(record.cost).toEqual({source:'reported',usd:0.001});
      expect(record.ompTotalUsd).toBe(0.001);
      expect(record.providerCredits).toBeUndefined();
      expect(record.discardedAttempts).toEqual({count:1,reasons:{'empty-completion':1},tokens:0,reportedUsd:0.004});
    }
  },5000);

  test(`credit-only backoff cancellation keeps the delivered charge out of discards (inspect=${inspect})`,async()=>{
    const {result,record,discarded}=await exchange(credits,inspect,[emptyCredits()],true);
    expect(result.usage.cost.total).toBe(0.004);
    expect(discarded).toEqual([]);
    if(inspect){
      expect(record.cost).toEqual({source:'reported',usd:0.004});
      expect(record.discardedAttempts).toBeUndefined();
      expect(record.failedAttempts).toBeUndefined();
    }
  },5000);
}

test('credit-only and positive-token discards accumulate once each without changing the replacement',async()=>{
  const {result,record,discarded}=await exchange(credits,true,[emptyCredits(),chat('positive','',5,{cost:0.002}),replacement()]);
  expect(discarded).toEqual([
    {reason:'empty-completion',tokens:0,usd:0.004,requests:1},
    {reason:'empty-completion',tokens:5,usd:0.002,requests:2},
  ]);
  expect(record.discardedAttempts).toEqual({count:2,reasons:{'empty-completion':2},tokens:5,reportedUsd:0.006});
  expect(result.stopReason).toBe('stop');
  expect(result.usage.cost.total).toBe(0.001);
  expect(record.cost).toEqual({source:'reported',usd:0.001});
},5000);

for(const ticks of [false,true]){
  for(const [target,estimate] of [[responses,0.00012],[free,0]] as const){
    test(`failed Responses with 110 tokens distinguishes an explicit zero rate from missing pricing (${target.id}, ticks=${ticks})`,async()=>{
      const failure=failedResponses(target,{code:'invalid_request_error',message:'Tool schema is invalid'},
        {input_tokens:100,output_tokens:10,total_tokens:110,...(ticks?{cost_in_usd_ticks:40_000_000}:{})});
      const {result,record}=await exchange(target,true,[failure]);
      expect(result.stopReason).toBe('error');
      expect(record.tokens?.total).toBe(110);
      if(estimate===0||record.estimatedUsd!==undefined)expect(record.estimatedUsd).toBeCloseTo(estimate,12);
      if(ticks){
        expect(record.cost).toEqual({source:'reported',usd:0.004});
        expect(result.usage.cost.total).toBe(0.004);
      }else if(record.estimatedUsd===undefined){
        expect(record.cost).toEqual({source:'unknown'});
      }else{
        expect(record.cost.source).toBe('estimated');
        expect(record.cost.usd).toBeCloseTo(estimate,12);
      }
      expect(record.ompTotalUsd).toBe(result.usage.cost.total);
    },5000);
  }
}
