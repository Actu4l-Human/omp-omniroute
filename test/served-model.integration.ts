import {expect,test} from 'bun:test';
import type {AssistantMessage,Context,StreamOptions} from '@oh-my-pi/pi-ai';
import * as builtins from '@oh-my-pi/pi-ai/providers/register-builtins';
import {buildModel} from '@oh-my-pi/pi-catalog/build';
import {createOmniRouteStream} from '../src/reported-cost.ts';
import type {RequestRecord} from '../src/telemetry.ts';

const model=buildModel({provider:'omniroute',id:'fixture-combo',name:'Fixture',api:'openai-completions',baseUrl:'https://router.example/v1',
  reasoning:false,input:['text'],cost:{input:0,output:0,cacheRead:0,cacheWrite:0},contextWindow:8192,maxTokens:2048,
  compat:{supportsUsageInStreaming:true}});
const context:Context={messages:[{role:'user',content:'Hello',timestamp:1}]};
const controls={stickySessions:false,bypassCache:false,bypassMemory:false,noLog:false,reportedCost:false,inspectRequests:false};
const timeoutMs=3500;
const frame=(obj:unknown)=>`data: ${JSON.stringify(obj)}\n\n`;
function reply(text:string,metadata:Record<string,string>={},provider?:string,reasoning?:unknown){
  const chunk={id:'fixture-chunk',object:'chat.completion.chunk',model:'untrusted-body-model',provider};
  return new Response(frame({...chunk,choices:[{index:0,delta:{role:'assistant',content:text,reasoning_details:reasoning},finish_reason:null}]})+
    frame({...chunk,choices:[{index:0,delta:{},finish_reason:'stop'}],usage:{prompt_tokens:1,completion_tokens:text?1:0,total_tokens:text?2:1}})+'data: [DONE]\n\n',
  {headers:{'content-type':'text/event-stream',...metadata}});
}

for(const inspectRequests of [false,true]){
  test(`native chat delivers the verified gateway model with inspection ${inspectRequests?'on':'off'}`,async()=>{
    const records:RequestRecord[]=[];
    const adapter=createOmniRouteStream({getSettings:()=>({...controls,inspectRequests}),onRequest:r=>records.push(r)},builtins);
    const events=adapter.native!(model,context,{apiKey:'test-key',signal:AbortSignal.timeout(timeoutMs),
      fetch:async()=>reply('answer',{'x-omniroute-model':'claude-opus-5','x-omniroute-provider':'gateway-provider',
        'X-OmniRoute-Dropped-Fields':'messages.*.name, private-field, top_k'},'native-provider'),
    });
    let done:AssistantMessage|undefined;
    for await(const event of events)if(event.type==='done')done=event.message;
    const result=await events.result();
    expect(result).toBe(done);
    expect(result.model).toBe(model.id);
    expect(result.upstreamModel).toBe('claude-opus-5');
    expect(result.upstreamProvider).toBe('native-provider');
    expect(records).toHaveLength(inspectRequests?1:0);
    if(inspectRequests)expect(records[0].droppedFields).toEqual({names:['messages.*.name','top_k'],omitted:1});
    expect(JSON.stringify(records)).not.toContain('private-field');
    expect(result.content).toContainEqual(expect.objectContaining({type:'text',text:'answer'}));
  });
}

for(const inspectRequests of [false,true])test(`semantic HIT never injects gateway route labels into native attribution (inspection=${inspectRequests})`,async()=>{
  const records:RequestRecord[]=[];
  const adapter=createOmniRouteStream({getSettings:()=>({...controls,inspectRequests,reportedCost:true}),onRequest:r=>records.push(r)},builtins);
  for(const provider of [undefined,'native-provider']){
    const result=await adapter.native!(model,context,{apiKey:'fixture-key',signal:AbortSignal.timeout(timeoutMs),
      fetch:async()=>reply('cached',{'x-omniroute-model':'prior-model','x-omniroute-provider':'prior-provider',
        'x-omniroute-cache':'HIT','x-omniroute-cache-latency':'synthetic','x-omniroute-response-cost':'0'},provider),
    }).result();
    expect(result).toMatchObject({model:model.id,usage:{cost:{total:0}},stopReason:'stop'});
    expect(result.upstreamModel).toBeUndefined();
    expect(result.upstreamProvider).toBe(provider);
  }
  if(inspectRequests)expect(records).toEqual(Array.from({length:2},()=>expect.objectContaining({cacheHit:true,cacheSyntheticLatency:true,
    servedModel:'prior-model',upstreamProvider:'prior-provider',providerSource:'header',responseModel:'untrusted-body-model',reportedCostSource:'cache-hit'})));
  else expect(records).toEqual([]);
});

test('concurrent requests for the same route keep each reply and its evidence bound to its own stream',async()=>{
  const records:RequestRecord[]=[];
  const adapter=createOmniRouteStream({getSettings:()=>({...controls,inspectRequests:true}),onRequest:r=>records.push(r)},builtins);
  const waiting=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  const first=adapter.native!(model,context,{apiKey:'fixture-key',signal:AbortSignal.timeout(timeoutMs),
    fetch:async()=>{waiting.resolve();await release.promise;return reply('first',{'x-omniroute-request-id':'first','x-omniroute-model':'first-model'},'body-provider');},
  });
  const settled=first.result();
  try{
    await waiting.promise;
    const second=await adapter.native!(model,context,{apiKey:'fixture-key',signal:AbortSignal.timeout(timeoutMs),
      fetch:async()=>reply('second',{'x-omniroute-request-id':'second','x-omniroute-model':'cached-model','x-omniroute-provider':'cached-provider',
        'x-omniroute-idempotent':'true'}),
    }).result();
    expect(second).toMatchObject({content:[{type:'text',text:'second'}],stopReason:'stop'});
    expect(second.upstreamModel).toBeUndefined();
    expect(second.upstreamProvider).toBeUndefined();
  }finally{release.resolve();await settled;}
  expect(await settled).toMatchObject({content:[{type:'text',text:'first'}],upstreamModel:'first-model',upstreamProvider:'body-provider'});
  expect(records).toMatchObject([
    {requestId:'second',servedModel:'cached-model',upstreamProvider:'cached-provider',providerSource:'header',idempotentReplay:true},
    {requestId:'first',servedModel:'first-model',upstreamProvider:'body-provider',providerSource:'response'},
  ]);
  expect(records[1]?.idempotentReplay).toBeUndefined();
});

test('Chat keepalive with empty identity leaves the real completion and response model intact',async()=>{
  const records:RequestRecord[]=[];
  const adapter=createOmniRouteStream({getSettings:()=>({...controls,inspectRequests:true}),onRequest:r=>records.push(r)},builtins);
  const chunk={id:'chatcmpl-real',object:'chat.completion.chunk',created:1750000000,model:'claude-sonnet-5-5'};
  const body=frame({id:'',object:'chat.completion.chunk',created:0,model:'',choices:[]})+
    frame({...chunk,choices:[{index:0,delta:{role:'assistant'},finish_reason:null}]})+
    frame({...chunk,choices:[{index:0,delta:{content:'answer'},finish_reason:null}]})+
    frame({...chunk,choices:[{index:0,delta:{},finish_reason:'stop'}]})+'data: [DONE]\n\n';
  let requests=0;
  const result=await adapter.native!(model,context,{apiKey:'fixture-key',signal:AbortSignal.timeout(timeoutMs),
    fetch:async()=>{
      if(++requests!==1)throw new Error('Unexpected replay');
      return new Response(body,{headers:{'content-type':'text/event-stream'}});
    },
  }).result();
  expect(requests).toBe(1);
  expect(result).toMatchObject({stopReason:'stop',model:'fixture-combo',responseId:'chatcmpl-real'});
  expect(result.content).toEqual([expect.objectContaining({type:'text',text:'answer'})]);
  expect(records).toMatchObject([{status:200,requestId:'chatcmpl-real',responseModel:'claude-sonnet-5-5'}]);
});

for (const api of ['openai-responses','anthropic-messages'] as const) {
  test(`${api} delivers gateway attribution without replacing native response identity`,async()=>{
    const target=buildModel({provider:'omniroute',id:'fixture-combo',name:'Fixture',api,baseUrl:model.baseUrl,
      reasoning:false,input:['text'],cost:model.cost,contextWindow:8192,maxTokens:2048});
    const records:RequestRecord[]=[];
    const adapter=createOmniRouteStream({getSettings:()=>({...controls,inspectRequests:true}),onRequest:r=>records.push(r)},builtins);
    const id=api==='openai-responses'?'resp_fixture':'msg_fixture';
    const responsesMessage={type:'message',id:'msg_output',role:'assistant',status:'completed',content:[{type:'output_text',text:'ok'}]};
    const response={id,model:'body-model'};
    const body=api==='openai-responses'?
      frame({type:'response.created',response:{...response,status:'in_progress'}})+
      frame({type:'response.output_item.added',output_index:0,item:{...responsesMessage,content:[]}})+
      frame({type:'response.output_text.delta',item_id:responsesMessage.id,output_index:0,content_index:0,delta:'ok'})+
      frame({type:'response.output_item.done',output_index:0,item:responsesMessage})+
      frame({type:'response.completed',response:{...response,status:'completed',output:[responsesMessage],usage:{input_tokens:8,output_tokens:1,total_tokens:9}}}):
      [
        {type:'message_start',message:{...response,type:'message',role:'assistant',content:[],stop_reason:null,usage:{input_tokens:8,output_tokens:0}}},
        {type:'content_block_start',index:0,content_block:{type:'text',text:''}},
        {type:'content_block_delta',index:0,delta:{type:'text_delta',text:'ok'}},
        {type:'content_block_stop',index:0},
        {type:'message_delta',delta:{stop_reason:'end_turn',stop_sequence:null},usage:{output_tokens:1}},
        {type:'message_stop'},
      ].map(event=>`event: ${event.type}\n`+frame(event)).join('');
    const result=await adapter.native!(target,context,{apiKey:'fixture-key',signal:AbortSignal.timeout(timeoutMs),
      fetch:async()=>new Response(body,{headers:{'content-type':'text/event-stream','x-omniroute-model':'claude-opus-5','x-omniroute-provider':'cc',
        'x-omniroute-dropped-fields':'reasoning, verbosity'}}),
    }).result();
    expect(result).toMatchObject({stopReason:'stop',api,provider:'omniroute',model:'fixture-combo',responseId:id,upstreamModel:'claude-opus-5',upstreamProvider:'cc'});
    expect(records[0].droppedFields).toEqual({names:['reasoning','verbosity'],omitted:0});
    expect(result.content).toContainEqual(expect.objectContaining({type:'text',text:'ok'}));
  });
}

for(const returned of [{model:'omp-00112233445566778899aabbccddeeff',provider:'private-key'}, {model:model.id,provider:'https://unsafe.example'}]){
  test(`invalid or non-distinct native role identity is not attributed (${returned.model})`,async()=>{
    const adapter=createOmniRouteStream({getSettings:()=>controls},builtins);
    const result=await adapter.native!(model,context,{apiKey:'private-key',signal:AbortSignal.timeout(timeoutMs),
      fetch:async()=>reply('answer',{'x-omniroute-model':returned.model,'x-omniroute-provider':returned.provider}),
    }).result();
    expect(result.stopReason).toBe('stop');
    expect(result.upstreamModel).toBeUndefined();
    expect(result.upstreamProvider).toBeUndefined();
  });
}

test('native signed reasoning identity wins over the gateway model header',async()=>{
  // A minimal Anthropic signature envelope with the serving model in header field 6.
  const served='claude-haiku-4-5-20251001';
  const signature=Buffer.concat([Buffer.from([0x12,served.length+4,0x0a,served.length+2,0x32,served.length]),Buffer.from(served)]).toString('base64');
  const reasoning=[{type:'reasoning.signature',format:'anthropic-claude-v1',signature,index:0}];
  const adapter=createOmniRouteStream({getSettings:()=>controls},builtins);
  const result=await adapter.native!(model,context,{apiKey:'fixture-key',signal:AbortSignal.timeout(timeoutMs),
    fetch:async()=>reply('answer',{'x-omniroute-model':'claude-opus-5','x-omniroute-provider':'cc'},undefined,reasoning),
  }).result();
  expect(result.stopReason).toBe('stop');
  expect(result.upstreamModel).toBe(served);
  expect(result.upstreamProvider).toBe('cc');
});

test('a replay never adds its discarded route to either the final or discarded message',async()=>{
  const records:RequestRecord[]=[];
  const adapter=createOmniRouteStream({getSettings:()=>({...controls,inspectRequests:true,reportedCost:true}),onRequest:r=>records.push(r)},builtins);
  const replies=[reply('',{'x-omniroute-model':'discarded-model','x-omniroute-provider':'discarded-provider',
    'x-omniroute-dropped-fields':'reasoning_effort'}),reply('final')];
  let discarded:AssistantMessage|undefined;
  const result=await adapter.native!(model,context,{apiKey:'fixture-key',signal:AbortSignal.timeout(timeoutMs),providerRetryWait:async()=>{},
    onDiscardedAttempt:message=>{discarded=message;},fetch:async()=>replies.shift()!,
  }).result();
  expect(result.stopReason).toBe('stop');
  expect(result.upstreamModel).toBeUndefined();
  expect(result.upstreamProvider).toBeUndefined();
  expect(discarded).toBeDefined();
  expect(discarded?.upstreamModel).toBeUndefined();
  expect(discarded?.upstreamProvider).toBeUndefined();
  expect(records).toHaveLength(1);
  expect(records[0].droppedFields).toBeUndefined();
});

test('managed lease wrapper sees authenticated native POSTs even with all observation disabled',async()=>{
  let sent:Headers|undefined;
  let redirect:RequestRedirect|undefined;
  const adapter=createOmniRouteStream({getSettings:()=>({...controls,compression:'off'}),
    wrapFetch:(send,id,sessionId)=>async(url,init)=>{
      const headers=new Headers(init?.headers);
      if(id===model.id&&sessionId==='fixture-session'&&init?.method==='POST'&&headers.get('authorization')==='Bearer fixture-key'){
        headers.set('x-fixture-lease','lease-fixture');
      }
      return send(url,{...init,headers});
    },
  },builtins);
  const options:StreamOptions={sessionId:'fixture-session',apiKey:'fixture-key',signal:AbortSignal.timeout(timeoutMs),
    fetch:async(_url,init)=>{sent=new Headers(init?.headers);redirect=init?.redirect;return reply('ok');},
  };
  expect((await adapter.native!(model,context,options).result()).stopReason).toBe('stop');
  expect(sent?.get('x-fixture-lease')).toBe('lease-fixture');
  expect(sent?.get('x-omniroute-compression')).toBe('off');
  expect(redirect).toBe('manual');
});

test('final HTTP refusal preserves safe account routing counts without retaining selected-account details',async()=>{
  const records:RequestRecord[]=[];
  const adapter=createOmniRouteStream({getSettings:()=>({...controls,inspectRequests:true}),onRequest:r=>{records.push(r);}},builtins);
  const result=await adapter.native!(model,context,{apiKey:'fixture-key',signal:AbortSignal.timeout(timeoutMs),
    fetch:async()=>new Response('{"error":{"message":"fixture refusal"}}',{status:400,headers:{
      'content-type':'application/json','x-omniroute-account-fallbacks':'2','x-omniroute-account-fallback-reasons':'http_429,capacity',
      'x-omniroute-selected-connection-id':'private-account','x-omniroute-selected-connection-plan':'private-plan',
    }}),
  }).result();
  expect(result.stopReason).toBe('error');
  expect(records).toHaveLength(1);
  expect(records[0]).toMatchObject({status:400,accountFallbacks:2,accountFallbackReasons:{http_429:1,capacity:1}});
  expect(JSON.stringify(records[0])).not.toMatch(/private-account|private-plan|fixture refusal/);
});
