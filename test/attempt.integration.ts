import {expect,test} from 'bun:test';
import type {AssistantMessage,Context,Model} from '@oh-my-pi/pi-ai';
import * as builtins from '@oh-my-pi/pi-ai/providers/register-builtins';
import {buildModel} from '@oh-my-pi/pi-catalog/build';
import {readConfig} from '../src/catalog.ts';
import {summarizeRequests} from '../src/history.ts';
import {createOmniRouteStream} from '../src/reported-cost.ts';
import type {RequestRecord} from '../src/telemetry.ts';

const config=readConfig({OMNIROUTE_BASE_URL:'http://127.0.0.1:20128/v1',OMNIROUTE_API_KEY:'fixture-key'});
const context:Context={messages:[{role:'user',content:'Hello',timestamp:1}]};
function model(api:'openai-completions'|'openai-responses'){
  return buildModel({api,id:'fixture',name:'Fixture',provider:'omniroute',baseUrl:config.baseUrl,reasoning:false,input:['text'],
    cost:{input:1,output:2,cacheRead:0.25,cacheWrite:3},contextWindow:8192,maxTokens:2048,compat:{supportsUsageInStreaming:true}});
}
const chat=model('openai-completions'),responses=model('openai-responses');
const messages=buildModel({api:'anthropic-messages',id:'fixture',name:'Fixture',provider:'omniroute',baseUrl:config.baseUrl,
  reasoning:false,input:['text'],cost:{input:1,output:2,cacheRead:0.25,cacheWrite:3},contextWindow:8192,maxTokens:2048});
const frame=(data:unknown)=>`data: ${JSON.stringify(data)}\n\n`;
const sse=(id:string,...events:object[])=>new Response(events.map(frame).join('')+'data: [DONE]\n\n',{
  headers:{'content-type':'text/event-stream','x-omniroute-request-id':id},
});
const chatChunk={id:'chatcmpl-fixture',object:'chat.completion.chunk',model:chat.id};
const chatUsage={prompt_tokens:5000,completion_tokens:100,total_tokens:5100,prompt_tokens_details:{cached_tokens:300}};
const chatInterrupted={error:{type:'server_error',code:'stream_interrupted',message:'PRIVATE interrupted upstream'}};
const chatDelta=(delta:object,finish_reason:string|null=null)=>({...chatChunk,choices:[{index:0,delta,finish_reason}]});
const translated={cache_creation_tokens:1200,cache_creation_in_prompt:false};
const expiresInFiveMinutes={ephemeral_5m_input_tokens:1200};
test('Chat replays a billed server stream interruption before output exactly once',async()=>{
  const {result,record,discarded,deltas}=await exchange(chat,
    sse('interrupted',chatDelta({role:'assistant'}),{...chatChunk,choices:[],usage:{prompt_tokens:50,completion_tokens:0,total_tokens:50,
      prompt_tokens_details:{cached_tokens:0},usage_evidence:{cacheRead:{source:'reported'}},cost:0.02}},chatInterrupted),
    sse('replacement',chatDelta({content:'replacement'},'stop'),{...chatChunk,choices:[],usage:{prompt_tokens:8,completion_tokens:2,total_tokens:10,cost:0.01}}));
  expect(result).toMatchObject({stopReason:'stop',content:[{type:'text',text:'replacement'}],usage:{totalTokens:10,cost:{total:0.01},cacheRead:0,cacheWrite:0}});
  expect(summarizeRequests([record]).cache).toMatchObject({readObservations:0,writeObservations:0});
  expect(deltas).toEqual(['text_delta']);
  expect(record).toMatchObject({status:200,outcome:'stop',observedResponses:2,failedAttempts:1,requestId:'replacement',
    discardedAttempts:{count:1,reasons:{'provider-error':1},tokens:50,reportedUsd:0.02},reportedUsd:0.01});
  expect(record).not.toHaveProperty('inStreamFailure');
  expect(record).not.toHaveProperty('streamErrorCode');
  expect(discarded).toEqual([{reason:'provider-error',usage:expect.objectContaining({totalTokens:50,cost:expect.objectContaining({total:0.02})})}]);
  expect(JSON.stringify(record)).not.toContain('PRIVATE');
});

for(const receipt of [false,true])test(`a gateway-stitched Chat answer keeps delivered reasoning once (receipt=${receipt})`,async()=>{
  // The synthesized suffix and stop do not carry IDs or usage. A receipt, if
  // the gateway supplies one, is for this response, not a second client attempt.
  const {result,record,discarded,deltas,posts}=await exchange(chat,sse('stitched',
    chatDelta({role:'assistant',reasoning_content:'initial reasoning'}),
    {choices:[{index:0,delta:{content:'final answer'}}]},
    {choices:[{index:0,delta:{},finish_reason:'stop'}]},
    ...(receipt?[{...chatChunk,choices:[],usage:{prompt_tokens:8,completion_tokens:3,total_tokens:11,
      completion_tokens_details:{reasoning_tokens:2},cost:0.001}}]:[])));
  expect(posts).toEqual(['/v1/chat/completions']);
  expect(result.stopReason).toBe('stop');
  expect(result.content).toEqual([
    expect.objectContaining({type:'thinking',thinking:'initial reasoning'}),
    expect.objectContaining({type:'text',text:'final answer'}),
  ]);
  expect(deltas).toEqual(['thinking_delta','text_delta']);
  expect(discarded).toEqual([]);
  expect(record).toMatchObject({status:200,outcome:'stop',requestId:'stitched',observedResponses:1});
  if(receipt){
    expect(result.usage).toMatchObject({totalTokens:11,cost:{total:0.001}});
    expect(record).toMatchObject({tokens:{input:8,output:3,total:11,reasoning:2},cost:{source:'reported',usd:0.001}});
  }else expect(record.reportedUsd).toBeUndefined();
  expect(record.failedAttempts).toBeUndefined();
  expect(record.discardedAttempts).toBeUndefined();
  expect(record.inStreamFailure).toBeUndefined();
});

for(const [event,delta] of [
  ['thinking_delta',{reasoning_content:'partial thinking'}],
  ['text_delta',{content:'partial visible text'}],
  ['toolcall_delta',{tool_calls:[{index:0,id:'call_fixture',type:'function',function:{name:'example',arguments:'{"x":'}}]}],
] as const){
  test(`Chat does not replay a server stream interruption after ${event}`,async()=>{
    const {result,record,discarded,deltas,posts}=await exchange(chat,sse('interrupted',chatDelta(delta),
      {...chatDelta({},'error'),...chatInterrupted}));
    expect(posts).toEqual(['/v1/chat/completions']);
    expect(result).toMatchObject({stopReason:'error',errorStatus:500});
    expect(deltas).toEqual([event]);
    expect(discarded).toEqual([]);
    expect(record).toMatchObject({status:200,outcome:'error',observedResponses:1,failedAttempts:1,
      inStreamFailure:true,streamErrorCode:'stream_interrupted'});
    expect(JSON.stringify(record)).not.toContain('PRIVATE');
  });
}
test('Chat EOF in a partial SSE frame keeps already delivered reasoning without producing an answer',async()=>{
  const cut=new Response(frame(chatDelta({reasoning_content:'initial reasoning'}))+
    'data: {"choices":[{"index":0,"delta":{"content":"unframed answer',{
    headers:{'content-type':'text/event-stream','x-omniroute-request-id':'partial-frame'},
  });
  const {result,record,discarded,deltas,posts}=await exchange(chat,cut);
  expect(posts).toEqual(['/v1/chat/completions']);
  expect(result.stopReason).toBe('error');
  expect(result.content).toEqual([expect.objectContaining({type:'thinking',thinking:'initial reasoning'})]);
  expect(deltas).toEqual(['thinking_delta']);
  expect(discarded).toEqual([]);
  expect(record).toMatchObject({status:200,outcome:'error',requestId:'partial-frame',observedResponses:1,failedAttempts:1,
    cost:{source:'unknown'}});
  expect(record.tokens).toBeUndefined();
  expect(record.inStreamFailure).toBeUndefined(); // EOF is not an explicit SSE error envelope.
});

test('Kiro-derived Chat failure retains a usage-only pre-error tail without converting credits to USD',async()=>{
  const target=buildModel({...chat,id:'kr/fixture',name:'Fixture [price unknown] [credit-metered]',cost:{input:0,output:0,cacheRead:0,cacheWrite:0}});
  const {result,record,discarded,deltas}=await exchange(target,sse('kiro',
    chatDelta({role:'assistant',content:'partial text'}),
    {...chatChunk,choices:[],usage:{prompt_tokens:11,completion_tokens:7,total_tokens:18,provider_credits:0.2,
      usage_evidence:{input:{source:'reported'},output:{source:'estimated'}}}},
    {error:{type:'server_error',code:'bad_gateway',message:'PRIVATE Kiro failure'}}));
  expect(result.stopReason).toBe('error');
  expect(result.content).toEqual([expect.objectContaining({type:'text',text:'partial text'})]);
  expect(deltas).toEqual(['text_delta']);
  expect(discarded).toEqual([]);
  expect(record).toMatchObject({status:200,outcome:'error',observedResponses:1,failedAttempts:1,inStreamFailure:true,
    streamErrorCode:'bad_gateway',tokens:{input:11,output:7,total:18},tokenSources:{input:'reported',output:'estimated'},
    providerCredits:0.2,cost:{source:'unknown'}});
  expect(record.discardedAttempts).toBeUndefined();
  expect(JSON.stringify(record)).not.toContain('PRIVATE');
});

test('translated Responses failure without terminal usage does not create a metering receipt',async()=>{
  const target=buildModel({...responses,id:'kr/fixture-responses',name:'Fixture [price unknown] [credit-metered]'});
  const assistant={type:'message',id:'msg_partial',role:'assistant',status:'in_progress',content:[]};
  const upstream={id:'resp_partial',model:target.id,status:'in_progress',output:[]};
  const {result,record,discarded,deltas}=await exchange(target,sse('translated-responses',
    {type:'response.created',response:upstream},
    {type:'response.output_item.added',output_index:0,item:assistant},
    {type:'response.output_text.delta',item_id:assistant.id,output_index:0,content_index:0,delta:'partial text'},
    {type:'response.failed',response:{...upstream,status:'failed',error:{type:'server_error',code:'bad_gateway',message:'PRIVATE relay error'}}}));
  expect(result.stopReason).toBe('error');
  expect(deltas).toEqual(['text_delta']);
  expect(discarded).toEqual([]);
  expect(record).toMatchObject({status:200,outcome:'error',inStreamFailure:true,streamErrorCode:'bad_gateway',observedResponses:1,
    failedAttempts:1,cost:{source:'unknown'}});
  expect(record.tokens).toBeUndefined();
  expect(record.providerCredits).toBeUndefined();
  expect(JSON.stringify(record)).not.toContain('PRIVATE');
});

test('a truncated Responses stream keeps partial text and only the failed terminal receipt',async()=>{
  const response={id:'resp_partial',object:'response',model:responses.id,status:'in_progress',output:[]};
  const assistant={type:'message',id:'msg_partial',role:'assistant',status:'in_progress',content:[]};
  const error={type:'server_error',code:'upstream_stream_truncated',message:'PRIVATE relay detail'};
  const failed={type:'response.failed',sequence_number:5,response:{...response,status:'failed',error,
    usage:{input_tokens:12,output_tokens:3,total_tokens:15,cost:0.004}}};
  const cut=new Response([
    {type:'response.created',sequence_number:1,response},
    {type:'response.in_progress',sequence_number:2,response:{...response,
      usage:{input_tokens:10,output_tokens:0,total_tokens:10,cost:0.02}}},
    {type:'response.output_item.added',sequence_number:3,output_index:0,item:assistant},
    {type:'response.output_text.delta',sequence_number:4,item_id:assistant.id,output_index:0,content_index:0,delta:'partial answer'},
    failed,
  ].map(event=>`event: ${event.type}\n${frame(event)}`).join(''),{
    headers:{'content-type':'text/event-stream','x-omniroute-request-id':'truncated-responses'},
  });
  const {result,record,discarded,deltas,posts}=await exchange(responses,cut);
  expect(posts).toEqual(['/v1/responses']);
  expect(result).toMatchObject({stopReason:'error',content:[{type:'text',text:'partial answer'}],usage:{totalTokens:15,cost:{total:0.004}}});
  expect(deltas).toEqual(['text_delta']);
  expect(discarded).toEqual([]);
  expect(record).toMatchObject({status:200,outcome:'error',requestId:'truncated-responses',observedResponses:1,failedAttempts:1,
    inStreamFailure:true,streamErrorCode:'upstream_stream_truncated',
    tokens:{input:12,output:3,total:15},cost:{source:'reported',usd:0.004}});
  expect(record.discardedAttempts).toBeUndefined();
  expect(JSON.stringify(record)).not.toContain('PRIVATE');
});

const observedTokens={input:4700,output:100,cacheRead:300,cacheWrite:1200,total:6300};
const response={id:'resp_fixture',model:responses.id,output:[]};
const created={type:'response.created',response:{...response,status:'in_progress'}};
const progress={type:'response.in_progress',response:{...response,status:'in_progress',usage:{
  input_tokens:5000,output_tokens:100,total_tokens:5100,input_tokens_details:{cached_tokens:300},cost:0.02,
}}};
function completed(id:string,usage:object,...previous:object[]){
  const item={type:'message',id:'msg_fixture',role:'assistant',status:'completed',content:[{type:'output_text',text:'ok'}]};
  return sse(id,created,...previous,
    {type:'response.output_item.added',output_index:0,item:{...item,content:[]}},
    {type:'response.output_text.delta',item_id:item.id,output_index:0,content_index:0,delta:'ok'},
    {type:'response.output_item.done',output_index:0,item},
    {type:'response.completed',response:{...response,status:'completed',output:[item],usage}});
}

async function exchange(target:Model,...replies:Response[]){
  const records:RequestRecord[]=[];
  const discarded:{reason:string;usage:AssistantMessage['usage']}[]=[];
  const adapter=createOmniRouteStream({getSettings:()=>({...config,reportedCost:true,inspectRequests:true}),
    onRequest:record=>{records.push(record);}},builtins);
  const posts:string[]=[];
  const events=adapter(target,context,{apiKey:'fixture-key',signal:AbortSignal.timeout(3500),
    providerRetryWait:async()=>{},
    onDiscardedAttempt:({usage},reason)=>discarded.push({usage,reason}),
    fetch:async(input,init)=>{
      const request=input instanceof Request?input:undefined;
      expect(init?.method??request?.method).toBe('POST');
      posts.push(new URL(request?.url??String(input)).pathname);
      const reply=replies.shift();
      if(!reply)throw new Error('Unexpected fixture request');
      return reply;
    },
  });
  const deltas:string[]=[];
  for await(const event of events){
    if(event.type==='text_delta'||event.type==='thinking_delta'||event.type==='toolcall_delta')deltas.push(event.type);
  }
  const result=await events.result();
  expect(replies).toEqual([]);
  expect(records).toHaveLength(1);
  return {result,record:records[0]!,discarded,deltas,posts};
}

for(const reported of [false,true]){
  test(`Chat trailing exclusive write usage preserves the base snapshot (reported=${reported})`,async()=>{
    const wire=sse('chat',
      {...chatChunk,choices:[{index:0,delta:{role:'assistant',content:'ok'},finish_reason:null}]},
      {...chatChunk,choices:[{index:0,delta:{},finish_reason:'stop'}],usage:{...chatUsage,...(reported?{cost_in_usd_ticks:0}:{})}},
      {...chatChunk,choices:[],usage:{...(reported?{cost:0.08}:{}),cache_creation:expiresInFiveMinutes,prompt_tokens_details:translated}});
    const {result,record}=await exchange(chat,wire);
    expect(result.stopReason).toBe('stop');
    expect(record.tokens).toEqual(observedTokens);
    expect(record.cacheWriteTier).toBe('short');
    // 4,700×$1 + 100×$2 + 300×$0.25 + 1,200×$3, per million.
    expect(record.estimatedUsd).toBeCloseTo(0.008575,12);
    if(reported){
      expect(record.reportedCostSource).toBe('usage.cost_in_usd_ticks');
      expect(record.cost).toEqual({source:'reported',usd:0});
      expect(result.usage.cost.total).toBe(0);
    }else{
      expect(record.cost.source).toBe('estimated');
      expect(record.cost.usd).toBeCloseTo(0.008575,12);
    }
    // The inspector must not install its reconstructed counters on the SDK output.
    expect(result.usage.cacheWrite).toBe(0);
  },5000);
}

test('Claude-to-Chat terminal usage keeps cache reads when the Claude delta repeats only uncached input',async()=>{
  const chunk={...chatChunk,id:'chatcmpl-msg_fixture',created:1750000000,model:'claude-sonnet-5-5'};
  // Claude message_start billed 100 uncached, 300 read and 1,200 written. Its message_delta
  // repeated input_tokens:100 and added output_tokens:10, but omitted the cache fields.
  // The client receives the translated terminal Chat chunk, not the Claude events.
  const wire=sse('claude-translated',
    {...chunk,choices:[{index:0,delta:{role:'assistant'},finish_reason:null}]},
    {...chunk,choices:[{index:0,delta:{content:'ok'},finish_reason:null}]},
    {...chunk,choices:[{index:0,delta:{},finish_reason:'stop'}],usage:{
      prompt_tokens:400,completion_tokens:10,total_tokens:410,
      prompt_tokens_details:{cached_tokens:300,cache_creation_tokens:1200,cache_creation_in_prompt:false},
    }});
  const {result,record}=await exchange(chat,wire);
  expect(result).toMatchObject({stopReason:'stop',usage:{input:100,output:10,cacheRead:300,totalTokens:410}});
  expect(record.tokens).toEqual({input:100,output:10,cacheRead:300,cacheWrite:1200,total:1610});
  expect(record.estimatedUsd).toBeCloseTo(0.003795,12);
});

test('Chat in-band error uses the last explicit zeroes without losing prior input',async()=>{
  const wire=sse('error',
    {...chatChunk,choices:[{index:0,delta:{role:'assistant',content:'partial'},finish_reason:null}],usage:{
      ...chatUsage,prompt_tokens_details:{...chatUsage.prompt_tokens_details,...translated,cache_creation:expiresInFiveMinutes},
    }},
    {error:{type:'invalid_request_error',code:'invalid_request_error',message:'Fixture stream error'},usage:{
      completion_tokens:0,prompt_tokens_details:{cache_write_tokens:0,cached_tokens:0},
    }});
  const {result,record}=await exchange(chat,wire);
  expect(result.stopReason).toBe('error');
  expect(record).toMatchObject({status:200,inStreamFailure:true,failedAttempts:1});
  expect(record).not.toHaveProperty('streamErrorCode');
  expect(record.tokens).toEqual({input:5000,output:0,cacheRead:0,cacheWrite:0,total:5000});
  expect(record.cacheWriteTier).toBeUndefined();
  expect(record.estimatedUsd).toBeCloseTo(0.005,12);
});

for(const [included,native] of [[true,false],[false,false],[true,true],[false,true]] as const){
  test(`Responses charges translated writes once in the assistant and inspection (included=${included}, native=${native})`,async()=>{
    const input=included?6200:5000;
    const {result,record,posts}=await exchange(responses,completed('translated',{
      input_tokens:input,output_tokens:100,total_tokens:input+100,
      input_tokens_details:{cached_tokens:300,cache_creation_tokens:1200,cache_creation_in_prompt:included,
        ...(native?{cache_write_tokens:1200}:{})},output_tokens_details:{reasoning_tokens:20},
    }));
    expect(posts).toEqual(['/v1/responses']);
    expect(result).toMatchObject({stopReason:'stop',usage:{input:4700,output:100,cacheRead:300,cacheWrite:1200,
      totalTokens:6300,reasoningTokens:20}});
    expect(result.usage.cost.cacheWrite).toBeCloseTo(0.0036,12);
    expect(result.usage.cost.total).toBeCloseTo(0.008575,12);
    expect(record.tokens).toEqual({...observedTokens,reasoning:20});
    expect(record.estimatedUsd).toBeCloseTo(0.008575,12);
    expect(record.ompTotalUsd).toBe(result.usage.cost.total);
  });
}

for(const duplicate of [{cache_write_tokens:1200},{cache_write_tokens_details:{ttl_30m_tokens:1200}}]){
  test(`Responses honors translated zero and zero charge over ${Object.keys(duplicate)[0]}`,async()=>{
    const {result,record}=await exchange(responses,completed('zero',{
      input_tokens:5000,output_tokens:100,total_tokens:5100,input_tokens_details:{cached_tokens:300,
        cache_creation_tokens:0,...duplicate},cost_in_usd_ticks:0,cost:0.03,
    },progress));
    expect(result).toMatchObject({stopReason:'stop',usage:{input:4700,output:100,cacheRead:300,cacheWrite:0,totalTokens:5100,cost:{total:0}}});
    expect(record.tokens).toEqual({input:4700,output:100,cacheRead:300,cacheWrite:0,total:5100});
    expect(record.cost).toEqual({source:'reported',usd:0});
    expect(record.estimatedUsd).toBeCloseTo(0.004975,12);
  });
}

test('Responses corrects delivered cache buckets even with inspection and reported billing disabled',async()=>{
  const records:RequestRecord[]=[];
  const adapter=createOmniRouteStream({getSettings:()=>({...config,reportedCost:false,inspectRequests:false}),
    onRequest:r=>records.push(r)},builtins);
  const events=adapter(responses,context,{apiKey:'fixture-key',signal:AbortSignal.timeout(2500),
    fetch:async()=>completed('unobserved',{input_tokens:6200,output_tokens:100,total_tokens:6300,cost:0,
      input_tokens_details:{cached_tokens:300,cache_creation_tokens:1200}}),
  });
  const terminal=[];
  for await(const event of events)if(event.type==='done')terminal.push({...event.message.usage});
  expect(terminal).toEqual([expect.objectContaining({input:4700,cacheWrite:1200,cacheRead:300,totalTokens:6300})]);
  expect((await events.result()).usage.cost.total).toBeCloseTo(0.008575,12);
  expect(records).toEqual([]);
});

test('Responses completes with a sparse cache receipt and ignores provisional cost',async()=>{
  const keepalive={type:'response.in_progress',response:{...progress.response,id:'resp_keepalive_omniroute_fixture',usage:{
    input_tokens:50000,output_tokens:1000,total_tokens:51000,cost:0.5,
  }}};
  const {result,record}=await exchange(responses,completed('receipted',{
    input_tokens_details:translated,cache_creation:expiresInFiveMinutes,
  },progress,keepalive));
  expect(result.stopReason).toBe('stop');
  expect(record.tokens).toEqual(observedTokens);
  expect(record.estimatedUsd).toBeCloseTo(0.008575,12);
  expect(record.cost.source).toBe('estimated');
  expect(result.usage.totalTokens).toBe(0);
  expect(result.usage.cost.total).toBe(0);
});

test('partial native Messages and Responses report only supplied cache counters, including a later frame',async()=>{
  const inputSource={input:{source:'reported'}};
  const outputSource={output:{source:'reported'}};
  for(const laterRead of [false,true]){
    const msgEvents=[
      {type:'message_start',message:{type:'message',id:'msg_fixture',model:messages.id,role:'assistant',content:[],stop_reason:null,
        usage:{input_tokens:12,usage_evidence:inputSource}}},
      {type:'content_block_start',index:0,content_block:{type:'text',text:''}},
      {type:'content_block_delta',index:0,delta:{type:'text_delta',text:'ok'}},
      {type:'content_block_stop',index:0},
      {type:'message_delta',delta:{stop_reason:'end_turn'},usage:{output_tokens:5,usage_evidence:outputSource,
        cache_creation:{ephemeral_5m_input_tokens:0},...(laterRead?{cache_read_input_tokens:0}:{})}},
      {type:'message_stop'},
    ];
    const messageWire=new Response(msgEvents.map(event=>`event: ${event.type}\n`+frame(event)).join(''),{
      headers:{'content-type':'text/event-stream','x-omniroute-request-id':'partial-messages'},
    });
    for(const [target,wire] of [[messages,messageWire],
      [responses,completed('partial-responses',{input_tokens:12,output_tokens:5,total_tokens:17,usage_evidence:outputSource,
        cache_creation:{ephemeral_5m_input_tokens:0},
        ...(laterRead?{input_tokens_details:{cached_tokens:0}}:{})},
      {type:'response.in_progress',response:{...response,status:'in_progress',usage:{input_tokens:12,usage_evidence:inputSource}}})]] as const){
      const {result,record}=await exchange(target,wire);
      expect(result).toMatchObject({stopReason:'stop',usage:{input:12,output:5,cacheRead:0,cacheWrite:0,totalTokens:17}});
      expect(summarizeRequests([record]).cache).toMatchObject({readObservations:Number(laterRead),writeObservations:0});
    }
  }
});

test('Chat-to-Responses delivers real trailing usage in the completion without a client DONE',async()=>{
  const inProgress={...response,object:'response',created_at:1750000000,status:'in_progress',background:false,error:null};
  const itemId='msg_resp_fixture_0',content={type:'output_text',text:'ok',annotations:[],logprobs:[]};
  const item={id:itemId,type:'message',role:'assistant',status:'completed',content:[content]};
  const position={item_id:itemId,output_index:0,content_index:0};
  // Upstream Chat may send usage:{} or all-zero usage before its actual trailing usage chunk.
  // Neither translates to an early response.completed; the real usage arrives before upstream
  // [DONE], which the gateway consumes rather than forwarding to Responses clients.
  const events=[
    {type:'response.created',response:inProgress},
    {type:'response.in_progress',response:inProgress},
    {type:'response.output_item.added',output_index:0,item:{...item,status:'in_progress',content:[]}},
    {type:'response.content_part.added',...position,part:{...content,text:''}},
    {type:'response.output_text.delta',...position,delta:'ok',logprobs:[]},
    {type:'response.output_text.done',...position,text:'ok',logprobs:[]},
    {type:'response.content_part.done',...position,part:content},
    {type:'response.output_item.done',output_index:0,item},
    {type:'response.completed',response:{...inProgress,status:'completed',output:[item],usage:{
      input_tokens:120,output_tokens:7,total_tokens:127,input_tokens_details:{cached_tokens:20},output_tokens_details:{reasoning_tokens:0},
    }}},
  ];
  const wire=new Response(events.map((event,index)=>`event: ${event.type}\n`+
    frame({...event,sequence_number:index+1})).join(''),{
    headers:{'content-type':'text/event-stream','x-omniroute-request-id':'responses-translated'},
  });
  const {result,record}=await exchange(responses,wire);
  expect(result).toMatchObject({stopReason:'stop',responseId:'resp_fixture',
    usage:{input:100,output:7,cacheRead:20,totalTokens:127}});
  expect(result.content).toEqual([expect.objectContaining({type:'text',text:'ok'})]);
  expect(record.tokens).toEqual({input:100,output:7,reasoning:0,cacheRead:20,cacheWrite:0,total:127});
  expect(record.estimatedUsd).toBeCloseTo(0.000119,12);
});

test('Responses prices split TTL evidence on the discarded attempt, not the replacement',async()=>{
  const first=sse('interrupted',created,progress,
    {type:'response.in_progress',response:{...response,status:'in_progress',usage:{
      output_tokens:100,input_tokens_details:{...translated,cache_creation_tokens:400},
      cache_creation:{ephemeral_5m_input_tokens:400},
    }}},
    // Use an allowlisted code so the failed attempt has evidence to retire on replay.
    {type:'response.failed',response:{...response,status:'failed',error:{code:'stream_error',message:'Upstream websocket closed before response.completed'},
      usage:{input_tokens_details:translated,cache_creation:{ephemeral_1h_input_tokens:800}}}});
  const replacement=completed('replacement',{input_tokens:9,output_tokens:1,total_tokens:10});
  const {result,record,discarded}=await exchange(responses,first,replacement);
  expect(result.stopReason).toBe('stop');
  expect(discarded).toHaveLength(1);
  expect(discarded[0]).toMatchObject({reason:'provider-error',usage:{
    input:4700,output:100,cacheRead:300,cacheWrite:1200,totalTokens:6300,cttl:{ephemeral5m:400,ephemeral1h:800},
  }});
  // The one-hour bucket is 2× input price; the five-minute bucket uses the flat $3/M write rate.
  expect(discarded[0]!.usage.cost.total).toBeCloseTo(0.007775,12);
  expect(record.discardedAttempts).toEqual({count:1,reasons:{'provider-error':1},tokens:6300,unpriced:1});
  expect(record).toMatchObject({status:200,outcome:'stop',observedResponses:2,failedAttempts:1,requestId:'replacement'});
  expect(record).not.toHaveProperty('inStreamFailure');
  expect(record).not.toHaveProperty('streamErrorCode');
  expect(record.tokens).toEqual({input:9,output:1,cacheRead:0,cacheWrite:0,total:10});
  expect(record.reportedUsd).toBeUndefined();
  expect(record.estimatedUsd).toBeCloseTo(0.000011,12);
  expect(result.usage.cost.total).toBeCloseTo(0.000011,12);
},5000);

for(const {label,id,model:servedModel,wireUsage,usage,inspected} of [
  {label:'adds writes when the alias explicitly excludes them from the prompt',id:'claude/claude-sonnet-5-5',model:'claude-sonnet-5-5',
    wireUsage:{prompt_tokens_details:{cache_creation_tokens:800,cache_write_tokens:800,cache_creation_in_prompt:false}},
    usage:{input:1000,output:100,cacheRead:0,cacheWrite:800,totalTokens:1900}},
  {label:'does not double-count unmarked OpenRouter Claude writes',id:'openrouter/anthropic/claude-sonnet-5-5',model:'anthropic/claude-sonnet-5-5',
    wireUsage:{cache_creation_input_tokens:300,prompt_tokens_details:{cached_tokens:600,cache_write_tokens:300}},
    usage:{input:100,output:100,cacheRead:600,cacheWrite:300,totalTokens:1100}},
  {label:'subtracts explicitly inclusive zcode writes from the prompt',id:'zcode/glm-5',model:'glm-5',
    wireUsage:{prompt_tokens_details:{cache_creation_tokens:800,cache_write_tokens:800,cache_creation_in_prompt:true}},
    usage:{input:200,output:100,cacheRead:0,cacheWrite:800,totalTokens:1100}},
  {label:'leaves native usage untouched without the write alias',id:'claude/claude-sonnet-5-5',model:'claude-sonnet-5-5',
    wireUsage:{prompt_tokens_details:{cache_creation_tokens:800}},
    usage:{input:1000,output:100,cacheRead:0,cacheWrite:0,totalTokens:1100},
    inspected:{input:200,output:100,cacheRead:0,cacheWrite:800,total:1100}},
]){
  test(`Chat cache accounting ${label}`,async()=>{
    const chunk={...chatChunk,model:servedModel};
    const wire=sse('cache-writes',
      {...chunk,choices:[{index:0,delta:{role:'assistant',content:'ok'},finish_reason:null}]},
      {...chunk,choices:[{index:0,delta:{},finish_reason:'stop'}],usage:{
        prompt_tokens:1000,completion_tokens:100,total_tokens:1100,...wireUsage,
      }});
    const {result,record}=await exchange(buildModel({...chat,id}),wire);
    expect(result.usage).toMatchObject(usage);
    const {totalTokens,...tokens}=usage;
    expect(record.tokens).toMatchObject(inspected??{...tokens,total:totalTokens});
  });
}
