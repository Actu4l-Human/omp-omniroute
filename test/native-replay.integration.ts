import {expect,test} from 'bun:test';
import {setImmediate as nextTurn} from 'node:timers/promises';
import type {AssistantMessage,Context,Model,StreamOptions} from '@oh-my-pi/pi-ai';
import * as builtins from '@oh-my-pi/pi-ai/providers/register-builtins';
import {buildModel} from '@oh-my-pi/pi-catalog/build';
import {mapCatalog,readConfig} from '../src/catalog.ts';
import {createOmniRouteStream} from '../src/reported-cost.ts';
import type {RequestRecord} from '../src/telemetry.ts';

const config=readConfig({OMNIROUTE_BASE_URL:'http://127.0.0.1:20128/v1',OMNIROUTE_API_KEY:'fixture-key'});
const context:Context={messages:[{role:'user',content:'Hello',timestamp:1}]};
function model(entry:Record<string,unknown>){
  const row=mapCatalog({data:[entry]},config,{},true).models[0]!;
  return buildModel({...row,api:row.api!,provider:'omniroute',baseUrl:config.baseUrl});
}
const messages=model({id:'cc/claude-sonnet-5-5',owned_by:'claude',pricing:{input:1,output:2,cache_creation:1.25}});
const responses=model({id:'codex/gpt-6.1-sol',api_format:'responses',pricing:{input:1,output:2}});
const free=model({id:'fixture-free',api_format:'responses',pricing:{input:0,output:0,cached:0,cache_creation:0}});
const credits=model({id:'kr/fixture-chat',owned_by:'kiro'});
const frame=(data:unknown)=>`data: ${JSON.stringify(data)}\n\n`;
const sse=(id:string,body:string|ReadableStream<Uint8Array>)=>new Response(body,{headers:{'content-type':'text/event-stream','x-omniroute-request-id':id}});

function interruptedMessages(usage:Record<string,unknown>={input_tokens:8,output_tokens:0,cost:0.125},delta?:Record<string,unknown>){
  return sse('first',`event: message_start\n`+frame({type:'message_start',message:{
    type:'message',id:'msg_partial',model:messages.id,role:'assistant',content:[],stop_reason:null,usage,
  }})+(delta?'event: message_delta\n'+frame({type:'message_delta',delta:{stop_reason:null},usage:delta}):''));
}
function failedResponses(target:Model,error:{code:string;message:string},usage:Record<string,number>){
  const response={id:'resp_first',model:target.id,output:[]};
  return sse('first',frame({type:'response.created',response:{...response,status:'in_progress'}})+
    frame({type:'response.failed',response:{...response,status:'failed',error,usage}}));
}
function interruptedResponses(){
  return failedResponses(responses,{code:'stream_incomplete',message:'Upstream websocket closed before response.completed'},
    {input_tokens:8,output_tokens:0,total_tokens:8,cost:0.125});
}
function chat(id:string,content:string,input:number,charge:Record<string,number>){
  const chunk={id,object:'chat.completion.chunk',model:credits.id};
  const output=content?1:0;
  const usage={prompt_tokens:input,completion_tokens:output,total_tokens:input+output,...charge};
  return sse(id,frame({...chunk,choices:[{index:0,delta:{role:'assistant'},finish_reason:null}]})+
    (content?frame({...chunk,choices:[{index:0,delta:{content},finish_reason:null}]}):'')+
    frame({...chunk,choices:[{index:0,delta:{},finish_reason:'stop'}],usage})+'data: [DONE]\n\n');
}
const emptyCredits=()=>chat('credit-only','',0,{provider_credits:0.2,cost_in_usd_ticks:40_000_000});
const replacement=()=>chat('replacement','ok',8,{cost:0.001});

async function exchange(target:Model,inspectRequests:boolean,replies:Response[],cancelDuringWait=false,
  controls:Pick<StreamOptions,'onResponse'|'waitForTerminalDrain'>={}){
  const records:RequestRecord[]=[];
  const adapter=createOmniRouteStream({getSettings:()=>({...config,reportedCost:true,inspectRequests}),
    onRequest:record=>{records.push(record);}},builtins);
  const abort=new AbortController();
  const signal=AbortSignal.any([abort.signal,AbortSignal.timeout(3500)]);
  const discarded:{reason:string;tokens:number;usd:number;requests:number;cttl?:AssistantMessage['usage']['cttl']}[]=[];
  let requests=0,waits=0;
  const events=adapter.native!(target,context,{
    apiKey:'fixture-key',signal,...controls,
    providerRetryWait:async()=>{
      waits++;
      if(cancelDuringWait)abort.abort();
      signal.throwIfAborted();
    },
    onDiscardedAttempt:({usage},reason)=>{
      discarded.push({reason,tokens:usage.totalTokens,usd:usage.cost.total,requests,...(usage.cttl?{cttl:usage.cttl}:{})});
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
    expect(record.discardedAttempts).toEqual({count:1,reasons:{'provider-error':1},tokens:clear?9:109});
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
