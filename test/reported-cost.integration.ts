import { test, expect } from 'bun:test';
import {createHash} from 'node:crypto';
import type {RequestRecord} from '../src/telemetry.ts';
import {RequestHistory} from '../src/history.ts';
import {mapCatalog,readConfig} from '../src/catalog.ts';
import { createOmniRouteStream,rejectRedirects } from '../src/reported-cost.ts';
import {MODEL_NOT_FOUND_MESSAGE,MODEL_SHUTDOWN_MESSAGE} from '../src/gateway.ts';
import type { AssistantMessage, Model, Context, Effort, SimpleStreamOptions } from '@oh-my-pi/pi-ai';
import {installOmniRoute} from '../src/install.ts';
import {pinGateway} from '../src/local-store.ts';
import {createAgentSession,type ExtensionAPI,type ExtensionContext,type ProviderConfig} from '@oh-my-pi/pi-coding-agent';
import {AuthStorage,generateImage,getOAuthProviders,validateToolCall} from '@oh-my-pi/pi-ai';
import * as builtins from '@oh-my-pi/pi-ai/providers/register-builtins';
import {type} from '@oh-my-pi/omptype';
import {ModelRegistry} from '@oh-my-pi/pi-coding-agent/config/model-registry';
import {cfgDisabledProviders} from '@oh-my-pi/pi-coding-agent/config/model-settings';
import {formatModelStringWithRouting} from '@oh-my-pi/pi-coding-agent/config/model-resolver';
import {Agent} from '@oh-my-pi/pi-agent-core';
import {Settings} from '@oh-my-pi/pi-coding-agent/config/settings';
import {runExtensionSetModel} from '@oh-my-pi/pi-coding-agent/extensibility/extensions/compact-handler';
import {createNoOpUIContext} from '@oh-my-pi/pi-coding-agent/extensibility/extensions/noop-ui-context';
import {initializeExtensions} from '@oh-my-pi/pi-coding-agent/modes/runtime-init';
import {ModelControls,type ModelControlsHost} from '@oh-my-pi/pi-coding-agent/session/model-controls';
import {RequestTrace} from '@oh-my-pi/pi-coding-agent/session/request-trace';
import {installRetryFallbackRole} from '@oh-my-pi/pi-coding-agent/session/retry-fallback-chains';
import {SessionManager} from '@oh-my-pi/pi-coding-agent/session/session-manager';
import {TurnRecovery,type TurnRecoveryHost} from '@oh-my-pi/pi-coding-agent/session/turn-recovery';
import {getProviderHooks,setProviderHooks} from '@oh-my-pi/pi-ai/provider-hooks';
import {withResolvedHeaders} from '@oh-my-pi/pi-ai/utils/model-headers';
import {buildModel} from '@oh-my-pi/pi-catalog/build';
import {closeModelCache} from '@oh-my-pi/pi-catalog/model-cache';
import {__saveDirsForTests,setAgentDir,Snowflake} from '@oh-my-pi/pi-utils';
import {getSupportedEfforts} from '@oh-my-pi/pi-catalog/model-thinking';
import {calculateCost} from '@oh-my-pi/pi-catalog/models';
const model=buildModel({id:'fixture-chat',name:'Fixture',provider:'omniroute',api:'openai-completions',baseUrl:'https://router.example/v1',reasoning:false,input:['text'],cost:{input:1,output:2,cacheRead:0,cacheWrite:0},contextWindow:8192,maxTokens:2048,compat:{supportsUsageInStreaming:true}});
const context:Context={messages:[{role:'user',content:'Hello',timestamp:Date.now()}]};
const frame=(obj:unknown)=>`data: ${JSON.stringify(obj)}\n\n`;
const expectedTag=(id:string)=>'omp-'+createHash('sha256').update('omp-omniroute/session/'+id).digest('hex').slice(0,32);
const noControls={stickySessions:false,bypassCache:false,bypassMemory:false,noLog:false};
const streamOmniRoute=createOmniRouteStream({getSettings:()=>({...noControls,reportedCost:true,inspectRequests:false})});
const streamNative=createOmniRouteStream({getSettings:()=>({...noControls,reportedCost:false,inspectRequests:false})});
for(const reported of [0,0.0123,undefined]) {
  test(`real OMP adapter preserves streamed response and applies cost ${reported}`,async()=>{
    let body:any;
    const fetchImpl:typeof fetch=async(_url,init)=>{
      body=JSON.parse(String(init?.body));
      return new Response(frame({id:'r1',object:'chat.completion.chunk',choices:[{index:0,delta:{role:'assistant',content:'Hello'},finish_reason:null}]})+
        frame({id:'r1',object:'chat.completion.chunk',choices:[{index:0,delta:{},finish_reason:'stop'}]})+
        frame({id:'r1',object:'chat.completion.chunk',choices:[],usage:{prompt_tokens:100,completion_tokens:10,total_tokens:110,...(reported===undefined?{}:{cost:reported})}})+
        'data: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
    };
    const stream=streamOmniRoute(model,context,{apiKey:'test-key',fetch:fetchImpl});
    const events=[];for await(const event of stream)events.push(event);
    const result=await stream.result();
    expect(result.stopReason).toBe('stop');expect(result.content).toContainEqual(expect.objectContaining({type:'text',text:'Hello'}));
    expect(result.usage.input).toBe(100);expect(result.usage.output).toBe(10);
    expect(result.usage.cost.total).toBeCloseTo(reported??0.00012,10);
    expect(body.model).toBe('fixture-chat');expect(body.stream_options.include_usage).toBe(true);
    expect(events.at(-1)?.type).toBe('done');
  });
}

import {__providerInFlightForTesting,getCustomApi,registerCustomApi,unregisterCustomApis,shouldSendServiceTier,stream,streamSimple} from '@oh-my-pi/pi-ai';
import {cp,mkdtemp,rm,symlink,writeFile} from 'node:fs/promises';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

function billingReply(id:string,content:string,usage:Record<string,number>,hit=false){
  const chunk={id,object:'chat.completion.chunk',model:'fixture-chat'};
  const body=frame({...chunk,choices:[{index:0,delta:{role:'assistant'},finish_reason:null}]})+
    (content?frame({...chunk,choices:[{index:0,delta:{content},finish_reason:null}]}):'')+
    frame({...chunk,choices:[{index:0,delta:{},finish_reason:'stop'}],usage})+'data: [DONE]\n\n';
  return new Response(body,{headers:{
    'content-type':'text/event-stream','x-omniroute-cache':hit?'HIT':'MISS',
    'x-omniroute-cache-hit':String(hit),'x-omniroute-response-cost':'0.0000000000',
    ...(hit?{'x-omniroute-cost-saved':'0.0123000000'}:{}),
  }});
}

for(const {name,hit,charge,expected} of [
  {name:'a HIT supersedes the original streamed charge',hit:true,charge:{cost:0.0123},expected:0},
  {name:'a HIT supersedes the replay token estimate',hit:true,charge:{},expected:0},
  {name:'a streaming MISS keeps the reported cost despite a zero header',hit:false,charge:{cost:0.0123},expected:0.0123},
  {name:'a streaming MISS keeps the estimate despite a zero header',hit:false,charge:{},expected:0.00012},
  {name:'exact ticks take precedence over usage.cost',hit:false,charge:{cost_in_usd_ticks:37_756_000,cost:0.0123},expected:0.0037756},
  {name:'zero ticks take precedence over positive usage.cost',hit:false,charge:{cost_in_usd_ticks:0,cost:0.0123},expected:0},
] as const) {
  test(`OMP reported accounting without inspection: ${name}`,async()=>{
    const events=streamOmniRoute({...model,baseUrl:'http://127.0.0.1:20128/v1'},context,{
      apiKey:'fixture-key',signal:AbortSignal.timeout(2500),
      fetch:async()=>billingReply('chatcmpl-billing','ok',{prompt_tokens:100,completion_tokens:10,total_tokens:110,...charge},hit),
    });
    for await(const _ of events){}
    const result=await events.result();
    expect(result.stopReason).toBe('stop');
    expect(result.usage.totalTokens).toBe(110);
    const cost=result.usage.cost;
    if(expected===0)expect(cost).toEqual({input:0,output:0,cacheRead:0,cacheWrite:0,total:0});
    else {
      expect(cost.total).toBeCloseTo(expected,12);
      expect(cost.input+cost.output+cost.cacheRead+cost.cacheWrite).toBeCloseTo(expected,12);
    }
  });
}

test('OMP prices the whole cache-inclusive prompt at the mapped 200K boundary, not a flat rate',()=>{
  const config=readConfig({OMNIROUTE_BASE_URL:'http://127.0.0.1:20128/v1'});
  const base={input:2,output:8,cached:0.5,cache_creation:3};
  const tier={threshold:200_000,input:4,output:12,cached:1,cache_creation:6};
  const data=[
    {id:'fixture-flat',pricing:base},
    {id:'fixture-exclusive',pricing:{...base,long_context:{...tier,inclusive:false}}},
    {id:'fixture-inclusive',pricing:{...base,long_context:{...tier,inclusive:true}}},
  ].map(row=>({...row,context_length:400_000,max_output_tokens:8192}));
  const [flat,exclusive,inclusive]=mapCatalog({data},config).models.map(row=>
    buildModel({...row,api:row.api!,provider:'omniroute',baseUrl:config.baseUrl}));
  // 20K cache reads + 10K writes count toward the threshold; the 1K output does not.
  for(const [prompt,flatUsd,exclusiveUsd,inclusiveUsd] of [
    [199_999,0.387998,0.387998,0.387998],
    [200_000,0.388,0.388,0.772],
    [200_001,0.388002,0.772004,0.772004],
  ] as const){
    const price=(target:Model)=>calculateCost(target,{
      input:prompt-30_000,output:1000,cacheRead:20_000,cacheWrite:10_000,totalTokens:prompt+1000,
      cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0},
    }).total;
    expect(price(flat)).toBeCloseTo(flatUsd,10);
    expect(price(exclusive)).toBeCloseTo(exclusiveUsd,10);
    expect(price(inclusive)).toBeCloseTo(inclusiveUsd,10);
  }
});

for(const [mode,adapter] of [['reported',streamOmniRoute],['disabled',streamNative]] as const) {
test(`registered ${mode} native hook completes under a one-request provider cap and dispatches once`,async()=>{
  let dispatches=0,fetches=0;
  setProviderHooks('omniroute',{stream:adapter});
  try {
    const events=streamSimple(model,context,{
      apiKey:'key',maxInFlightRequests:{omniroute:1},signal:AbortSignal.timeout(1500),
      beforeDispatch:()=>{dispatches++;},
      fetch:async()=>{
        fetches++;
        return new Response(frame({id:'r',choices:[{index:0,delta:{content:'bounded'},finish_reason:'stop'}],usage:{prompt_tokens:1,completion_tokens:1,total_tokens:2,cost:0}})+'data: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
      },
    });
    for await(const _ of events){}
    expect((await events.result()).stopReason).toBe('stop');
    expect(fetches).toBe(1);expect(dispatches).toBe(1);
  } finally {
    setProviderHooks('omniroute',undefined);
  }
});
}

test('a looping reply costs the wrapper no more upstream requests than the native transport',async()=>{
  const loop='again and again. '.repeat(40);
  const run=async(target:Model<any>)=>{
    let fetches=0;
    const events=streamSimple(target,context,{apiKey:'key',signal:AbortSignal.timeout(4000),fetch:async()=>{
      fetches++;
      return new Response(frame({id:'l',object:'chat.completion.chunk',choices:[{index:0,delta:{role:'assistant',content:loop},finish_reason:null}]})+
        frame({id:'l',object:'chat.completion.chunk',choices:[{index:0,delta:{},finish_reason:'stop'}]})+'data: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
    }});
    for await(const _ of events){}
    return fetches;
  };
  const native=await run({...model,api:'openai-completions'});
  expect(native).toBeGreaterThan(0);
  setProviderHooks('omniroute',{stream:streamOmniRoute});
  try{expect(await run(model)).toBe(native);}finally{setProviderHooks('omniroute',undefined);}
},10000);
test('adapter sends optional controls and records sanitized routing/cost metadata without changing native accounting',async()=>{
  let headers:Headers|undefined;let inspection:any;
  const stream=createOmniRouteStream({getSettings:()=>({reportedCost:false,inspectRequests:true,stickySessions:true,bypassCache:true,bypassMemory:true,noLog:true}),getPricingStatus:()=> 'estimated',getSessionId:()=> 'session1',onRequest:r=>inspection=r,getSecrets:()=>['test-key']});
  const events=stream(model,context,{apiKey:'test-key',fetch:async(_url,init)=>{
    headers=new Headers(init?.headers);
    return new Response(frame({id:'r',model:'served',provider:'p',choices:[{index:0,delta:{content:'hello'},finish_reason:null}]})+
      frame({id:'r',choices:[{index:0,delta:{},finish_reason:'stop'}]})+
      frame({id:'r',choices:[],usage:{prompt_tokens:100,completion_tokens:10,total_tokens:110,cost:0.0123}})+'data: [DONE]\n\n',{
      headers:{'content-type':'text/event-stream','x-omniroute-request-id':'req1','x-omniroute-decision':'strategy=auto; provider=p; latency_ms=3','set-cookie':'secret'},
    });
  }});
  for await(const _ of events){}const result=await events.result();
  expect(headers!.get('x-omniroute-no-cache')).toBe('true');expect(headers!.get('x-omniroute-no-memory')).toBe('true');
  expect(headers!.get('X-OpenRouter-Cache')).toBe('false');
  expect(headers!.get('x-session-id')).toStartWith('omp-');
  expect(result.usage.cost.total).toBeCloseTo(0.00012,10);
  expect(inspection.cost).toEqual({source:'reported',usd:0.0123});expect(inspection.requestId).toBe('req1');
  expect(JSON.stringify(inspection)).not.toContain('hello');expect(JSON.stringify(inspection)).not.toContain('test-key');
});

test('compression inspection records the dispatched header separately from the final gateway report',async()=>{
  const history=new RequestHistory().bind('compression-session','main');
  const wire:(string|null)[]=[];
  const target={...model,baseUrl:'http://127.0.0.1:20128/v1'};
  let compression:'engine:rtk'|undefined='engine:rtk';
  const chat=createOmniRouteStream({getSettings:()=>({...noControls,reportedCost:false,inspectRequests:true,compression}),
    onRequest:r=>history.record(r)});
  const fetchImpl:typeof fetch=async(_url,init)=>{
    const headers=new Headers(init?.headers);
    wire.push(headers.get('x-omniroute-compression'));
    const response=billingReply('chatcmpl-compression','ok',{prompt_tokens:1,completion_tokens:1,total_tokens:2});
    if(wire.length===1)response.headers.set('X-OmniRoute-Compression','stacked; source=active-profile; tokens=700->500; rules: private-rule');
    return response;
  };
  for(const headers of [{'X-OmniRoute-CoMpReSsIoN':'off'},{'X-OmniRoute-Compression':'private-profile'},{}] as Record<string,string>[]){
    const events=chat(target,context,{apiKey:'fixture-key',fetch:fetchImpl,headers});
    for await(const _ of events){}
    expect((await events.result()).stopReason).toBe('stop');
    compression=undefined;
  }
  expect(wire).toEqual(['engine:rtk','private-profile',null]);
  const [absent,unknown,engine]=history.select('current')!;
  expect(engine?.requestedCompression).toBe('engine:rtk');
  expect(engine?.compression).toEqual({mode:'stacked',source:'active-profile',beforeTokens:700,afterTokens:500});
  expect(unknown?.requestedCompression).toBe('other');
  expect(unknown?.compression).toBeUndefined();
  expect(absent?.requestedCompression).toBe('inherit');
  expect(absent?.compression).toBeUndefined();
  expect(JSON.stringify(history.select('current'))).not.toMatch(/private-profile|private-rule/);
});

for(const explicit of [false,true]) {
  test(`legacy stream attributes inspection and wire headers to the same ${explicit?'explicit':'fallback'} session`,async()=>{
    const fallback='fixture-fallback';const child='fixture-child';const parent='fixture-parent';
    const expectedSession=explicit?child:fallback;
    let lookups=0;
    const tags:(string|null)[]=[];
    const observations:{record:RequestRecord;sessionId?:string;parentSessionId?:string}[]=[];
    const stream=createOmniRouteStream({
      getSettings:()=>({...noControls,reportedCost:false,inspectRequests:true}),
      getSessionId:()=>{lookups++;return fallback;},
      onRequest:(record,sessionId,parentSessionId)=>{observations.push({record,sessionId,parentSessionId});},
    });
    const events=stream({...model,baseUrl:'http://127.0.0.1:20128/v1'},context,{
      apiKey:'fixture-key',signal:AbortSignal.timeout(1500),
      ...(explicit?{sessionId:child,parentSessionId:parent}:{}),
      fetch:async(_url,init)=>{
        tags.push(new Headers(init?.headers).get('x-omniroute-session-id'));
        return new Response(frame({id:'r',choices:[{index:0,delta:{content:'ok'},finish_reason:'stop'}],usage:{prompt_tokens:1,completion_tokens:1,total_tokens:2}})+'data: [DONE]\n\n',{
          headers:{'content-type':'text/event-stream','x-omniroute-decision':explicit?`child=${child}; parent=${parent}`:`session=${fallback}`},
        });
      },
    });
    for await(const _ of events){}
    expect((await events.result()).stopReason).toBe('stop');
    expect(lookups).toBe(explicit?0:1);
    expect(observations).toHaveLength(1);
    const {record,sessionId,parentSessionId}=observations[0]!;
    expect(sessionId).toBe(expectedSession);
    expect(parentSessionId).toBe(explicit?parent:undefined);
    expect(tags).toEqual([expectedTag(expectedSession)]);
    const serialized=JSON.stringify(record);
    for(const id of [fallback,child,parent])expect(serialized).not.toContain(id);
  },5000);
}
test('disabled controls and observer errors never prevent response delivery',async()=>{
  const stream=createOmniRouteStream({getSettings:()=>({reportedCost:true,inspectRequests:true,stickySessions:false,bypassCache:false,bypassMemory:false,noLog:false}),onRequest:()=>{throw new Error('observer error');}});
  const events=stream(model,context,{apiKey:'key',fetch:async(_url,init)=>{
    const sent=new Headers(init?.headers);
    // OMP 19 itself adds a random generic x-session-id; the extension must add neither its session tag nor any control header.
    expect(sent.get('x-session-id')??'').not.toStartWith('omp-');
    for(const name of ['x-omniroute-session-id','x-omniroute-no-cache','x-omniroute-no-memory','x-openrouter-cache'])expect(sent.has(name)).toBe(false);
    return new Response(frame({id:'r',choices:[{index:0,delta:{content:'safe'},finish_reason:'stop'}],usage:{prompt_tokens:1,completion_tokens:1,total_tokens:2,cost:0}})+'data: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
  }});
  for await(const _ of events){}expect((await events.result()).usage.cost.total).toBe(0);
});
test('discarded empty attempts are counted in the inspection record and still reach the caller hook',async()=>{
  let inspection:any;let fetches=0;const discarded:unknown[]=[];
  const stream=createOmniRouteStream({getSettings:()=>({reportedCost:false,inspectRequests:true,stickySessions:false,bypassCache:false,bypassMemory:false,noLog:false}),onRequest:r=>inspection=r});
  const events=stream(model,context,{apiKey:'key',onDiscardedAttempt:(_message,reason)=>{discarded.push(reason);},fetch:async()=>{
    fetches++;
    const body=fetches===1
      ?frame({id:'e',choices:[{index:0,delta:{},finish_reason:'stop'}],usage:{prompt_tokens:5,completion_tokens:0,total_tokens:5,cost:0.001}})
      :frame({id:'r',choices:[{index:0,delta:{content:'second try'},finish_reason:'stop'}],usage:{prompt_tokens:1,completion_tokens:1,total_tokens:2,cost:0}});
    return new Response(body+'data: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
  }});
  for await(const _ of events){}
  const result=await events.result();
  expect(fetches).toBe(2);expect(result.stopReason).toBe('stop');expect(JSON.stringify(result.content)).toContain('second try');
  expect(discarded).toEqual(['empty-completion']);
  expect(inspection.discardedAttempts).toEqual({count:1,reasons:{'empty-completion':1},tokens:5,reportedUsd:0.001});
},5000);
test('the redirect guard refuses 3xx responses without following them or naming the target',async()=>{
  const seen:(RequestRedirect|undefined)[]=[];
  const guarded=rejectRedirects((async(_url,init)=>{seen.push(init?.redirect);return new Response(null,{status:307,headers:{location:'https://elsewhere.example/secret-path'}});}) as typeof fetch);
  const error=await guarded('https://router.example/v1/chat/completions',{redirect:'follow'}).then(()=>undefined,e=>e as Error);
  expect(error?.message).toMatch(/redirected/);expect(error?.message).not.toContain('elsewhere');expect(seen).toEqual(['manual']);
  const ok=await rejectRedirects((async()=>new Response('fine')) as typeof fetch)('https://router.example/x');
  expect(await ok.text()).toBe('fine');
});

const policyRefusalEnvelope={
  error:{type:'invalid_request_error',code:'cyber_policy',message:'private-refusal-fixture'},
  upstream_details:{message:'private-upstream-fixture'},
};
const policyRefusalBody=JSON.stringify(policyRefusalEnvelope);
const keyPolicyRefusal={error:{type:'permission_error',code:'blocked_by_key_policy',message:'private-refusal-fixture'}};
const newApiRefusal={error:{...policyRefusalEnvelope.error,type:'server_error',code:'sensitive_words_detected'}};
const policyRefusalBase='https://router.example/tenant/v1';
const policyRefusalUrl=`${policyRefusalBase}/chat/completions?fixture=1`;
const jsonType='application/json';

for(const [status,code] of [[401,'invalid_api_key'],[403,'permission_denied']] as const){
  test(`native ${status} ${code} still rotates to a working credential`,async()=>{
    const previous=getProviderHooks('omniroute');
    setProviderHooks('omniroute',{stream:streamNative});
    try{
      const sent:(string|null)[]=[];
      const events=streamSimple(model,context,{
        apiKey:({error})=>error===undefined?'fixture-first':'fixture-sibling',signal:AbortSignal.timeout(2500),
        fetch:async(input,init)=>{
          sent.push(new Request(input,init).headers.get('authorization'));
          return sent.length===1?Response.json({error:{type:status===401?'authentication_error':'permission_error',code,
            message:'Credential rejected'}},{status}):billingReply('replacement','ok',{prompt_tokens:1,completion_tokens:1});
        },
      });
      expect(await events.result()).toMatchObject({stopReason:'stop',content:[{type:'text',text:'ok'}]});
      expect(sent).toEqual(['Bearer fixture-first','Bearer fixture-sibling']);
    }finally{setProviderHooks('omniroute',previous);}
  });
}

test('only a leading native SSE comment without route headers signals deferred headers',async()=>{
  const records:RequestRecord[]=[];
  const adapter=createOmniRouteStream({getSettings:()=>({...noControls,inspectRequests:true,reportedCost:false}),
    onRequest:record=>records.push(record)},builtins);
  const comment=': PRIVATE keepalive\n\n';
  const content=frame({id:'first',choices:[{index:0,delta:{role:'assistant',content:'ok'},finish_reason:null}]});
  const end=frame({id:'first',choices:[{index:0,delta:{},finish_reason:'stop'}],usage:{prompt_tokens:3,completion_tokens:1}})+'data: [DONE]\n\n';
  for(const [prefix,routed,deferred] of [
    [comment+content,false,true],[comment+content,true,undefined],[content+comment,false,undefined],['\n\n'+content,false,undefined],
  ] as const){
    const comments:string[]=[];
    const result=await adapter(model,context,{apiKey:'fixture-key',signal:AbortSignal.timeout(2500),
      onSseEvent:event=>{if(event.comment!==undefined)comments.push(event.comment);},
      fetch:async()=>new Response(prefix+end,{headers:{'content-type':'text/event-stream','x-omniroute-version':'3.8.57',
        ...(routed?{'x-omniroute-provider':'fixture'}:{})}}),
    }).result();
    expect(result).toMatchObject({stopReason:'stop',content:[{type:'text',text:'ok'}],usage:{totalTokens:4}});
    expect(comments).toEqual(prefix.includes(comment)?['PRIVATE keepalive']:[]);
    expect(records.at(-1)).toMatchObject({status:200,outcome:'stop',tokens:{total:4}});
    expect(records.at(-1)?.headersDeferredByKeepalive).toBe(deferred);
  }
  expect(JSON.stringify(records)).not.toContain('PRIVATE');
});

test('Chat refusal rewrite preserves every unrelated SSE byte across bounded, multiline and split frames',async()=>{
  const kept=': comment\r\n\r\n'+
    'data: {"choices":[{"delta":{"content":"sensitive_words_detected 😺"}}]}\r\n\r\n'+
    'data: '+JSON.stringify(newApiRefusal).replace('sensitive_words_detected','sensitive_words_detected_other')+'\r\n\r\n'+
    'data: '+JSON.stringify({...newApiRefusal,choices:[{}]})+'\r\n\r\n'+
    'data: '+JSON.stringify({...newApiRefusal,padding:'x'.repeat(9000)})+'\r\n\r\n';
  const refusal='event: error\r\ndata: {"error":\r\ndata: {"type":"server_error","code":"sensitive\\u005fwords_detected","message":"private refusal"}}\r\n\r\n';
  const tail=': final comment\r\rdata: [DONE]\r';
  const encoded=new TextEncoder().encode(kept+refusal+tail);
  // Cover both several frames in a chunk and splits within CRLF, JSON and UTF-8.
  for(const stride of [encoded.length,17,1]){
    const fetchChat=rejectRedirects(async()=>{
      let start=0;
      return new Response(new ReadableStream({pull(out){
        if(start===encoded.length){out.close();return;}
        const end=Math.min(start+stride,encoded.length);
        out.enqueue(encoded.subarray(start,end));start=end;
      }}),{headers:{'content-type':'text/event-stream; charset=utf-8','content-length':String(encoded.length),'x-omniroute-request-id':'keep'}});
    },undefined,undefined,policyRefusalBase);
    const repaired=await fetchChat(policyRefusalUrl,{method:'POST'});
    expect(repaired.headers.get('content-length')).toBeNull();
    expect(repaired.headers.get('x-omniroute-request-id')).toBe('keep');
    expect(await repaired.text()).toBe(kept+
      'data: {"error":{"type":"invalid_request_error","code":"sensitive_words_detected","message":"OmniRoute declined this request under its safety policy."}}\n\n'+tail);
    const original=await fetchChat(`${policyRefusalBase}/responses`,{method:'POST'});
    expect(await original.text()).toBe(kept+refusal+tail);
  }
});

for(const mode of ['caller cancellation','first-event timeout','first-event timeout before headers'] as const){
  test(`native Chat preserves ${mode} on a silent loopback gateway`,async()=>{
    const entered=Promise.withResolvers<void>(),disconnected=Promise.withResolvers<void>();
    const caller=new AbortController();
    let requestCount=0;
    const server=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(request){
      expect(new URL(request.url).pathname).toBe('/tenant/v1/chat/completions');
      requestCount++;
      if(requestCount>1)return new Response(null,{status:400});
      if(mode==='first-event timeout before headers'){
        const closed=Promise.withResolvers<void>();
        request.signal.addEventListener('abort',()=>{closed.resolve();disconnected.resolve();},{once:true});
        entered.resolve();
        await closed.promise;
        return new Response(null,{status:204});
      }
      return new Response(new ReadableStream({
        start(out){out.enqueue(new TextEncoder().encode(': keep-alive\n\n'));entered.resolve();},
        cancel(){disconnected.resolve();},
      }),{headers:{'content-type':'text/event-stream'}});
    }});
    try{
      const chat=buildModel({...model,api:'openai-completions',baseUrl:`http://127.0.0.1:${server.port}/tenant/v1`});
      const records:RequestRecord[]=[];
      const adapter=createOmniRouteStream({getSettings:()=>({...noControls,inspectRequests:true,reportedCost:false}),onRequest:r=>records.push(r)},builtins);
      const isCaller=mode==='caller cancellation';
      const reason=new Error('Fixture caller cancelled with a reason');
      const safety=AbortSignal.timeout(2500);
      const events=adapter(chat,context,{apiKey:'fixture-key',signal:AbortSignal.any([caller.signal,safety]),
        streamFirstEventTimeoutMs:isCaller?1000:80,streamIdleTimeoutMs:1000,maxHttpAttempts:1});
      const run=(async()=>{for await(const _ of events){}return events.result();})();
      await Promise.race([entered.promise,run.then(()=>{throw new Error('Expected a pending fixture request');})]);
      if(isCaller)caller.abort(reason);
      const result=await run;
      expect(result.stopReason).toBe(isCaller?'aborted':'error');
      expect(result.errorMessage).toMatch(isCaller?/Fixture caller cancelled with a reason/:/first (?:real )?(?:stream )?event/i);
      expect(safety.aborted).toBe(false);
      expect(requestCount).toBe(1);
      expect(records).toHaveLength(1);
      expect(records[0]?.outcome).toBe(isCaller?'aborted':'error');
      expect(records[0]?.inStreamFailure).toBeUndefined();
      const deadline=Promise.withResolvers<void>();
      safety.addEventListener('abort',()=>deadline.reject(safety.reason),{once:true});
      await Promise.race([disconnected.promise,deadline.promise]);
    }finally{caller.abort();server.stop(true);}
  },4000);
}

test('Messages fetch strips only the two Claude CLI headers on an exact gateway POST',async()=>{
  const headers=new Headers({'X-aPp':'cli','Anthropic-Dangerous-Direct-Browser-Access':'true',
    'Authorization':'Bearer fixture-key','Anthropic-Version':'2023-06-01','Anthropic-Beta':'fixture-beta','X-Caller':'keep'});
  const base=`${policyRefusalBase}/`;
  const url=`${base}messages?beta=true`;
  let sent!:Request;
  const send=async(input:RequestInfo|URL,init?:RequestInit)=>{sent=new Request(input,init);return new Response(null,{status:204});};
  const guarded=rejectRedirects(send,undefined,undefined,base,true);
  for(const [input,init,strip] of [
    [new Request(url,{method:'POST',body:'request',headers}),undefined,true],
    [new Request(url,{headers:{'X-Unused':'request'}}),{method:'POST',body:'init',headers},true],
    [url,{method:'POST',body:'init',headers},true],
    [url,{method:'GET',headers},false],
    [`${policyRefusalBase}/chat/completions`,{method:'POST',headers},false],
    [`${policyRefusalBase}/messages/other`,{method:'POST',headers},false],
    ['https://router.example/v1/messages',{method:'POST',headers},false],
    ['https://other.example/tenant/v1/messages',{method:'POST',headers},false],
  ] as const){
    await guarded(input,init);
    const form=input instanceof Request?'request':'init';
    if(sent.body)expect(await sent.text()).toBe(init?.body??form);
    expect(sent.redirect).toBe('manual');
    for(const name of ['x-app','anthropic-dangerous-direct-browser-access'])expect(sent.headers.has(name)).toBe(!strip);
    for(const name of ['authorization','anthropic-version','anthropic-beta','x-caller'])expect(sent.headers.get(name)).toBe(headers.get(name));
  }
  await rejectRedirects(send,undefined,undefined,base)(url,{method:'POST',headers});
  expect(sent.headers.get('x-app')).toBe('cli');
  expect(headers.get('anthropic-dangerous-direct-browser-access')).toBe('true');
});

test('redirect guard leaves unqualified request-scoped OmniRoute refusal responses readable',async()=>{
  const oversized=JSON.stringify({...policyRefusalEnvelope,padding:' '.repeat(8192)});
  const encoder=new TextEncoder();
  const invalidUtf8=encoder.encode(policyRefusalBody);
  invalidUtf8[policyRefusalBody.indexOf('private-refusal-fixture')]=0xff;
  const cases=[
    {label:'another code',body:JSON.stringify({error:{type:'invalid_request_error',code:'permission_denied'}})},
    {label:'another type',body:JSON.stringify({error:{type:'permission_error',code:'cyber_policy'}})},
    {label:'key policy wrong type',body:JSON.stringify({error:{...keyPolicyRefusal.error,type:'authentication_error'}})},
    {label:'key policy only in prose',body:JSON.stringify({error:{type:'permission_error',message:'blocked_by_key_policy'}})},
    {label:'key policy wrong envelope',body:JSON.stringify({upstream_details:keyPolicyRefusal})},
    {label:'key policy wrong status',status:401,body:JSON.stringify(keyPolicyRefusal)},
    {label:'key policy different mount',url:'https://router.example/v1/responses',body:JSON.stringify(keyPolicyRefusal)},
    {label:'key policy oversized stream',body:JSON.stringify({...keyPolicyRefusal,padding:' '.repeat(8192)})},
    {label:'unrelated server error',status:500,body:JSON.stringify({error:{code:'internal_server_error',message:'sensitive_words_detected'}})},
    {label:'similar code',status:500,body:JSON.stringify({error:{type:'server_error',code:'sensitive_words_detected_other'}})},
    {label:'wrong status',status:503,body:JSON.stringify(newApiRefusal)},
    {label:'wrong envelope',status:500,body:JSON.stringify({upstream_details:newApiRefusal})},
    {label:'authentication failure',status:403,body:JSON.stringify(newApiRefusal)},
    {label:'unauthorized status',status:401},
    {label:'bad request status',status:400},
    {label:'committed stream',status:200,body:frame(policyRefusalEnvelope),contentType:'text/event-stream'},
    {label:'truncated JSON',body:policyRefusalBody.slice(0,-1)},
    {label:'invalid UTF-8 in a message field',body:invalidUtf8},
    {label:'oversized stream',body:oversized},
    {label:'oversized declared length',contentLength:'8193'},
    {label:'non-JSON',contentType:'text/plain'},
    {label:'non-chat path',url:`${policyRefusalBase}/files`},
    {label:'different mount',url:'https://router.example/v1/chat/completions'},
    {label:'different origin',url:'https://other.example/tenant/v1/chat/completions'},
    {label:'different response path',responseUrl:`${policyRefusalBase}/files`},
    {label:'different response origin',responseUrl:'https://other.example/tenant/v1/chat/completions'},
    {label:'redirected response',responseUrl:policyRefusalUrl,redirected:true},
    {label:'not a POST',method:'GET'},
  ];
  for(const {label,status=403,body=policyRefusalBody,contentType=jsonType,contentLength,url=policyRefusalUrl,
    method='POST',responseUrl,redirected} of cases){
    const headers=new Headers({'content-type':contentType});
    if(contentLength)headers.set('content-length',contentLength);
    const response=new Response(body,{status,headers});
    if(responseUrl)Object.defineProperty(response,'url',{value:responseUrl});
    if(redirected)Object.defineProperty(response,'redirected',{value:true});
    const guarded=rejectRedirects(async()=>response,undefined,undefined,policyRefusalBase);
    const returned=await guarded(url,{method});
    expect(returned.status,label).toBe(status);
    expect(new Uint8Array(await returned.arrayBuffer()),label).toEqual(typeof body==='string'?encoder.encode(body):body);
  }
});

test('redirect guard propagates caller abort during a request-scoped OmniRoute refusal probe',async()=>{
  const caller=new AbortController();
  const reason=new DOMException('Fixture call cancelled','AbortError');
  const pulled=Promise.withResolvers<void>();
  let body!:ReadableStreamDefaultController<Uint8Array>,cancelled=false;
  const response=new Response(new ReadableStream<Uint8Array>({
    start(controller){body=controller;},pull(){pulled.resolve();},cancel(){cancelled=true;},
  },{highWaterMark:0}),{status:403,headers:{'content-type':jsonType}});
  const guarded=rejectRedirects(async()=>response,undefined,undefined,policyRefusalBase);
  const pending=guarded(new Request(policyRefusalUrl,{method:'POST',signal:caller.signal}));
  try{
    await Promise.race([pulled.promise,pending.then(()=>{throw new Error('Expected a pending refusal probe');})]);
    caller.abort(reason);
    await expect(pending).rejects.toBe(reason);
  }finally{
    caller.abort(reason);
    if(!cancelled)body.close();
  }
});

test('chat requests stay on the gateway host with redirects set to manual',async()=>{
  const calls:{url:string;redirect?:RequestRedirect}[]=[];const abort=new AbortController();
  const stream=createOmniRouteStream({getSettings:()=>({reportedCost:true,inspectRequests:false,stickySessions:false,bypassCache:false,bypassMemory:false,noLog:false})});
  const events=stream(model,context,{apiKey:'key',signal:abort.signal,fetch:async(url,init)=>{
    calls.push({url:String(url),redirect:init?.redirect});setTimeout(()=>abort.abort(),20);
    return new Response(null,{status:307,headers:{location:'https://elsewhere.example/v1/chat/completions'}});
  }});
  let stopReason='';
  for await(const event of events){if(event.type==='error')stopReason=event.reason;}
  expect(stopReason).not.toBe('');expect(calls.length).toBeGreaterThan(0);
  for(const call of calls){expect(new URL(call.url).host).toBe('router.example');expect(call.redirect).toBe('manual');}
});
test('a cache-bypass change during native rebinding reaches the next real adapter request',async()=>{
  const entered=Promise.withResolvers<void>();const gate=Promise.withResolvers<void>();
  const handlers=new Map<string,Function>();const commands=new Map<string,any>();
  let provider:ProviderConfig;let registry:Model<any>[]=[];let selected:Model<any>|undefined;let pause=false;
  const work:Promise<unknown>[]=[];const headers:Headers[]=[];
  const pi={
    on:(name:string,handler:Function)=>handlers.set(name,handler),
    registerCommand:(name:string,command:any)=>commands.set(name,command),
    registerProvider:(_name:string,config:ProviderConfig)=>{
      if(config.fetchDynamicModels)provider=config;
      if(config.stream)setProviderHooks('omniroute',{stream:config.stream});
    },
    setModel:async(next:Model<any>)=>{if(pause){entered.resolve();await gate.promise;}selected=next;return true;},
  };
  const ctx:any={
    models:{current:()=>selected},isIdle:()=>true,hasUI:false,ui:{notify:()=>{}},
    setInterval:()=>1,clearTimer:()=>{},
    modelRegistry:{
      refreshDiscoverableProviders:async()=>{
        registry=(await provider.fetchDynamicModels!('fixture-key')).map(row=>buildModel({...row,api:row.api!,provider:'omniroute',baseUrl:provider.baseUrl!}));
      },
      find:(name:string,id:string)=>registry.find(row=>row.provider===name && row.id===id),
      getProviderModels:()=>registry,
      hasConcreteAuth:()=>true,
      getProviderWebSearch:()=>provider.webSearch,
      isSelectorSuppressed:()=>false,
    },
  };
  const request=async()=>{
    const events=streamSimple(selected!,context,{apiKey:'fixture-key',signal:AbortSignal.timeout(1500),fetch:async(_url,init)=>{
      headers.push(new Headers(init?.headers));
      return new Response(frame({id:'r',choices:[{index:0,delta:{content:'applied'},finish_reason:'stop'}],usage:{prompt_tokens:1,completion_tokens:1,total_tokens:2}})+'data: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
    }});
    for await(const _ of events){}
    expect((await events.result()).stopReason).toBe('stop');
  };
  try {
    await installOmniRoute(pi as unknown as ExtensionAPI,{
      OMNIROUTE_BASE_URL:'https://router.example/v1',OMNIROUTE_API_KEY:'fixture-key',OMNIROUTE_INSPECT_REQUESTS:'false',
    },async()=>Response.json({data:[{id:'fixture-chat'}]}));
    await handlers.get('session_start')!({},ctx);selected=registry[0];
    expect(selected.api).toBe('openai-completions');
    await request();expect(headers[0].has('X-OmniRoute-No-Cache')).toBe(false);
    expect(headers[0].has('X-OpenRouter-Cache')).toBe(false);
    selected={...selected,name:'Stale fixture name'};pause=true;
    const refresh=commands.get('omniroute').handler('status refresh',ctx);
    work.push(refresh);
    await Promise.race([entered.promise,refresh.then(()=>{throw new Error('Refresh completed without rebinding the stale selection');})]);
    let completed=false;
    work.push(commands.get('omniroute').handler('setup controls cache-bypass on',ctx).then(()=>{completed=true;}));
    await Promise.resolve();expect(completed).toBe(false);
    gate.resolve();await Promise.all(work);
    expect(completed).toBe(true);expect(selected?.name).toBe('fixture-chat [price unknown]');
    await request();expect(headers[1].get('X-OmniRoute-No-Cache')).toBe('true');
    expect(headers[1].get('X-OpenRouter-Cache')).toBe('false');
  } finally {
    gate.resolve();await Promise.allSettled(work);
    await handlers.get('session_shutdown')?.({},ctx);
    unregisterCustomApis('omniroute-control-race');
    setProviderHooks('omniroute',undefined);
  }
},15000);

test('real owner registry retains sanitized names and skips unchanged authenticated refreshes',async()=>{
  const root=await mkdtemp(join(tmpdir(),'omp-registry-'));
  let auth:AuthStorage|undefined;let registry:ModelRegistry|undefined;
  const handlers=new Map<string,Function>();const commands=new Map<string,any>();const timers:Function[]=[];
  let selected:Model<any>|undefined;let selections=0;
  let row={id:'fixture-registry',name:'\u0000',context_length:8192,pricing:{input:1,output:2}};
  const ctx:any={
    models:{current:()=>selected},isIdle:()=>true,hasUI:false,ui:{notify:()=>{}},
    setInterval:(callback:Function)=>{timers.push(callback);return 1;},clearTimer:()=>{},
  };
  try {
    auth=await AuthStorage.create(join(root,'auth.db'));
    registry=new ModelRegistry(auth,join(root,'models.yml'),{
      ignoreLocalModelConfig:true,cacheDbPath:join(root,'models.db'),
      fetch:async()=>{throw new Error('Unexpected registry network request');},
    });
    ctx.modelRegistry=registry;
    const pi={
      on:(name:string,handler:Function)=>handlers.set(name,handler),
      registerCommand:(name:string,command:any)=>commands.set(name,command),
      registerProvider:(name:string,config:ProviderConfig)=>registry!.registerProvider(name,{...config,apiKey:'fixture-key'}),
      setModel:async(next:Model<any>)=>{selected=next;selections++;return true;},
    };
    await installOmniRoute(pi as unknown as ExtensionAPI,{
      OMNIROUTE_BASE_URL:'https://router.example/v1',OMNIROUTE_API_KEY:'fixture-key',OMNIROUTE_INSPECT_REQUESTS:'false',
    },async()=>Response.json({data:[row]}),()=>{throw new Error('No inference in registry regression');});
    await handlers.get('session_start')!({},ctx);
    selected=registry.find('omniroute',row.id);
    expect(selected?.name).toBe(row.id);
    expect(registry.getProviderModels('omniroute').map(model=>model.id)).toEqual([row.id]);
    await timers[0]();await timers[0]();
    expect(selections).toBe(0);
    row={...row,context_length:16384};await timers[0]();
    expect(selections).toBe(1);expect(selected?.contextWindow).toBe(16384);
    row={...row,pricing:{input:3,output:2}};await timers[0]();
    expect(selections).toBe(2);expect(selected?.cost.input).toBe(3);
    await commands.get('omniroute').handler('setup controls cache-bypass on',ctx);
    expect(selections).toBe(2);expect(selected?.api).toBe('openai-completions');
    await timers[0]();expect(selections).toBe(2);
  } finally {
    await handlers.get('session_shutdown')?.({},ctx);
    registry?.unregisterProvider('omniroute');auth?.close();
    await rm(root,{recursive:true,force:true});
  }
},10000);

const chatRow={id:'fixture-native',pricing:{input:1,output:2}};
const messagesRow={id:'cc/claude-sonnet-5-5',owned_by:'claude',pricing:{input:5,output:6}};
const privateEnv={OMNIROUTE_NO_LOG:'true',OMNIROUTE_BYPASS_MEMORY:'true',OMNIROUTE_BYPASS_CACHE:'true'};
const nativeCatalog=async()=>Response.json({data:[chatRow,messagesRow]});
type BoundSession={
  readonly sourceId:string;
  readonly selected:Model|undefined;
  readonly nativeHook:ProviderConfig['stream'];
  readonly noticeType:string|undefined;
  readonly footer:string|undefined;
  readonly uiWrites:number;
  readonly notifications:number;
  readonly intervalActive:boolean;
  periodic:()=>Promise<unknown>;
  runTimeouts:()=>Promise<void>;
  command:(name:string,args?:string)=>Promise<string>;
  complete:(prefix:string)=>string[];
  beginTurn:()=>Promise<void>;
  traceTurn:<T>(wireId:string,send:(target:Model,options:SimpleStreamOptions)=>Promise<T>)=>Promise<T>;
  endTurn:(willContinue?:boolean)=>Promise<void>;
  completeTurn:(requestId:string,wireId:string)=>Promise<Headers>;
  fresh:()=>void;
  clear:()=>Promise<void>;
  branch:(nextId:string)=>Promise<void>;
  tree:()=>Promise<void>;
  switchTo:(nextId:string)=>Promise<void>;
  start:()=>Promise<void>;
  shutdown:(reason?:'reload')=>Promise<void>;
};
type SelectionHost={sessionManager:SessionManager;current:()=>Model|undefined;setModel:(next:Model)=>Promise<boolean>};
type BindingOptions={reuseSource?:boolean;deferStart?:boolean;ui?:boolean;isIdle?:()=>boolean;confirm?:()=>Promise<boolean>;storedAuth?:boolean};
type DiscoveryFetch=(...args:Parameters<typeof fetch>)=>ReturnType<typeof fetch>;
type BindFactory=(sessionId?:string,settings?:Record<string,string>,discover?:DiscoveryFetch,
  kind?:ExtensionContext['agent']['kind'],restore?:string|SelectionHost,options?:BindingOptions)=>Promise<BoundSession>;

async function separateExtension(root:string):Promise<typeof installOmniRoute>{
  const repo=fileURLToPath(new URL('../',import.meta.url));
  await cp(join(repo,'src'),join(root,'src'),{recursive:true});
  // A second extension graph, but the same SDK modules and provider hook table.
  await symlink(join(repo,'node_modules'),join(root,'node_modules'),'junction');
  const copy=await import(pathToFileURL(join(root,'src','install.ts')).href);
  expect(copy.installOmniRoute).not.toBe(installOmniRoute);
  return copy.installOmniRoute;
}

type OpenRegistry=(cacheDbPath?:string)=>{registry:ModelRegistry;bind:BindFactory};
async function withNativeRegistry(run:(registry:ModelRegistry,bind:BindFactory,root:string,openRegistry:OpenRegistry)=>Promise<void>,
  seed?:(previous:ModelRegistry,sourceId:string)=>Promise<void>,registrations:'live'|'once'='live',load?:typeof separateExtension){
  const root=await mkdtemp(join(tmpdir(),'omp-native-lifecycle-'));
  const restoreDirs=__saveDirsForTests();
  const sourceId=join(root,'index.ts');
  const active=new Set<BoundSession>();
  let auth:AuthStorage|undefined;
  try {
    // The factory and both registries must see the same active profile before session_start.
    setAgentDir(root);
    auth=await AuthStorage.create(join(root,'auth.db'));
    auth.keys.setResolver(async()=> 'fixture-key');
    const createRegistry=(cacheDbPath?:string)=>new ModelRegistry(auth!,undefined,{
      ignoreLocalModelConfig:true,cacheDbPath,
      fetch:async()=>{throw new Error('Unexpected registry network request');},
    });
    if(seed){
      const previous=createRegistry();
      try {await seed(previous,sourceId);}
      finally {previous.clearSourceRegistrations(sourceId);}
    }
    const install=load?await load(root):installOmniRoute;
    const bindRegistry=(registry:ModelRegistry):BindFactory=>async(sessionId,settings={},discover=nativeCatalog,kind='main',restore,options={})=>{
      const selection=typeof restore==='object'?restore:undefined;
      const handlers=new Map<string,Function>();const commands=new Map<string,any>();
      const pending:{name:string;config:ProviderConfig}[]=[];
      let notice='';let noticeType:string|undefined;let selected:Model|undefined;let footer:string|undefined;
      let uiWrites=0,notifications=0,nextTimerId=0;
      const intervals=new Map<number,()=>Promise<unknown>>();
      const timeouts=new Map<number,()=>Promise<unknown>>();
      const agent:ExtensionContext['agent']=kind==='sub'
        ?{kind,id:'0-Explore',name:'explore',parentId:'Main',depth:1}
        :{kind,id:'Main',name:'main',depth:0};
      const ctx={cwd:root,modelRegistry:registry,models:{current:selection?.current??(()=>selected),
        list:()=>registry.getAvailableForProviders(new Set(['omniroute']))},isIdle:options.isIdle??(()=>true),hasUI:options.ui??false,
        agent,sessionManager:selection?.sessionManager??{getSessionId:()=>sessionId},mode:options.confirm?'tui':'print',
        ui:{confirm:options.confirm,notify:(message:string,type?:string)=>{uiWrites++;notifications++;notice=message;noticeType=type;},
          setStatus:(key:string,text:string|undefined)=>{uiWrites++;if(key==='omniroute')footer=text;}},
        setTimeout:(callback:()=>Promise<unknown>)=>{
          timeouts.set(++nextTimerId,callback);return nextTimerId;
        },
        setInterval:(callback:()=>Promise<unknown>)=>{
          intervals.set(++nextTimerId,callback);return nextTimerId;
        },clearTimer:(id:number)=>{intervals.delete(id);timeouts.delete(id);}};
      const pi={
        on:(name:string,handler:Function)=>{
          const previous=handlers.get(name);
          handlers.set(name,previous?async (...args:unknown[])=>{await previous(...args);return handler(...args);}:handler);
        },
        registerCommand:(name:string,command:any)=>commands.set(name,command),
        registerComposerShape:()=>{},
        registerProvider:(name:string,config:ProviderConfig)=>{pending.push({name,config});},
        setModel:selection?.setModel??(async(next:Model)=>{selected=next;return true;}),
      };
      await install(pi as unknown as ExtensionAPI,{
        OMNIROUTE_BASE_URL:'http://127.0.0.1:20128/v1',...(options.storedAuth?{}:{OMNIROUTE_API_KEY:'fixture-key'}),
        OMNIROUTE_REPORTED_COST:'true',OMNIROUTE_INSPECT_REQUESTS:'true',OMNIROUTE_TIMEOUT_MS:'1000',...settings,
      },discover as typeof fetch);
      let nativeHook:ProviderConfig['stream'];
      const register=(name:string,config:ProviderConfig)=>{
        registry.registerProvider(name,{...config,...(config.apiKey?{apiKey:'fixture-key'}:{})},sourceId);
        if(name==='omniroute' && config.stream)nativeHook=config.stream;
      };
      // Default: reproduce a drain. Equivalent attachments instead keep the existing
      // discovery manager and its exact callback, not merely the same provider/path.
      if(!options.reuseSource){
        registry.syncExtensionSources([sourceId]);registry.clearSourceRegistrations(sourceId);
        for(const {name,config} of pending)register(name,config);
      }
      pending.length=0;
      // The SDK binds subsequent calls to the registry; the models CLI never drains again.
      if(registrations==='live')pi.registerProvider=register;
      const providerSessionState:NonNullable<SimpleStreamOptions['providerSessionState']>=new Map();
      const closeProviderSessions=()=>{
        for(const state of providerSessionState.values())state.close();
        providerSessionState.clear();
      };
      let retired=false;
      const binding:BoundSession={
        sourceId,get nativeHook(){return nativeHook;},get selected(){return ctx.models.current();},
        get noticeType(){return noticeType;},get footer(){return footer;},get uiWrites(){return uiWrites;},get notifications(){return notifications;},
        get intervalActive(){return intervals.size>0;},
        periodic:async()=>{await Promise.all([...intervals.values()].map(callback=>callback()));},
        runTimeouts:async()=>{
          for(const [id,callback] of [...timeouts])if(timeouts.delete(id))await callback();
        },
        command:async(name,args='')=>{notice='';noticeType=undefined;await commands.get('omniroute').handler(args?`${name} ${args}`:name,ctx);return notice;},
        complete:prefix=>commands.get('omniroute').getArgumentCompletions(prefix)?.map((item:{value:string})=>item.value)??[],
        beginTurn:async()=>{
          await handlers.get('before_agent_start')?.({type:'before_agent_start',reason:'prompt',prompt:'Hello',systemPrompt:[]},ctx);
          await handlers.get('agent_start')?.({type:'agent_start'},ctx);
        },
        traceTurn:async(wireId,send)=>{
          const target=registry.find('omniroute',chatRow.id);
          expect(target?.api).toBe('openai-completions');
          const options={sessionId:wireId,providerSessionState};
          const trace=RequestTrace.forModel(target!);
          try{return await send(target!,{...options,...trace.instrument(options)});}
          finally{trace.end();}
        },
        endTurn:async(willContinue)=>{
          await handlers.get('agent_end')?.({type:'agent_end',messages:[],willContinue},ctx);
        },
        completeTurn:async(requestId,wireId)=>{
          const {headers}=await binding.traceTurn(wireId,(target,options)=>nativeExchange(target,requestId,options));
          await binding.endTurn();
          return headers;
        },
        fresh:closeProviderSessions,
        clear:async()=>{
          closeProviderSessions();
          await handlers.get('session_clear')!({type:'session_clear'},ctx);
        },
        branch:async(nextId)=>{
          sessionId=nextId;
          await handlers.get('session_branch')?.({type:'session_branch',reason:'branch',previousSessionFile:undefined},ctx);
        },
        tree:async()=>{await handlers.get('session_tree')!({type:'session_tree'},ctx);},
        switchTo:async(nextId)=>{
          closeProviderSessions();sessionId=nextId;
          await handlers.get('session_switch')!({type:'session_switch',reason:'resume'},ctx);
        },
        start:async()=>{
          active.add(binding);
          if(!options.reuseSource)await registry.refreshRuntimeProviders('offline');
          if(typeof restore==='string'){
            selected=registry.find('omniroute',restore);
            expect(selected).toBeDefined();
          }
          await handlers.get('session_start')!({},ctx);
        },
        shutdown:async(reason)=>{
          if(retired)return;
          retired=true;
          if(active.delete(binding) && reason!=='reload')await handlers.get('session_before_shutdown')?.({},ctx);
          await handlers.get('session_shutdown')?.(reason?{type:'session_shutdown',reason}:{},ctx);
        },
      };
      if(sessionId && !options.deferStart)await binding.start();
      return binding;
    };
    const registries:ModelRegistry[]=[];
    const openRegistry:OpenRegistry=cacheDbPath=>{
      const registry=createRegistry(cacheDbPath);
      registries.push(registry);
      return {registry,bind:bindRegistry(registry)};
    };
    const {registry,bind}=openRegistry();
    try {await run(registry,bind,root,openRegistry);}
    finally {
      try {await Promise.all(Array.from(active,binding=>binding.shutdown()));}
      finally {for(const host of registries)host.clearSourceRegistrations(sourceId);}
    }
  } finally {
    try {auth?.close();}
    finally {
      try {closeModelCache();}
      finally {restoreDirs();await rm(root,{recursive:true,force:true});}
    }
  }
}

function messagesReply(id:string){
  const event=(type:string,data:object)=>`event: ${type}\n${frame({type,...data})}`;
  return event('message_start',{message:{id:'msg_fixture',type:'message',role:'assistant',model:id,content:[],usage:{input_tokens:8,output_tokens:1}}})+
    event('content_block_start',{index:0,content_block:{type:'text',text:''}})+
    event('content_block_delta',{index:0,delta:{type:'text_delta',text:'ok'}})+
    event('content_block_stop',{index:0})+
    event('message_delta',{delta:{stop_reason:'end_turn'},usage:{output_tokens:2,cost:0.0123}})+event('message_stop',{});
}

function responsesReply(id:string){
  const message={type:'message',id:'msg_fixture',role:'assistant',status:'completed',content:[{type:'output_text',text:'ok'}]};
  return frame({type:'response.created',response:{id:'resp_fixture',status:'in_progress'}})+
    frame({type:'response.output_item.added',output_index:0,item:{...message,content:[]}})+
    frame({type:'response.output_text.delta',item_id:message.id,output_index:0,content_index:0,delta:'ok'})+
    frame({type:'response.output_item.done',output_index:0,item:message})+
    frame({type:'response.completed',response:{id:'resp_fixture',status:'completed',model:id,service_tier:'default',
      output:[message],usage:{input_tokens:8,output_tokens:2,total_tokens:10,cost:0.0123}}});
}

async function nativeExchange(target:Model,requestId:string,options:SimpleStreamOptions,send:typeof streamSimple|typeof stream=streamSimple,
  extraHeaders:Record<string,string>={}){
  const messages=target.api==='anthropic-messages';const responses=target.api==='openai-responses';
  const calls:{path:string;headers:Headers;redirect:RequestRedirect;body:Record<string,unknown>}[]=[];
  let dispatches=0;
  const events=send(target,context,{
    ...options,apiKey:'fixture-key',signal:AbortSignal.timeout(2500),maxInFlightRequests:{omniroute:1},
    beforeDispatch:()=>{dispatches++;},
    fetch:async(input,init)=>{
      const request=new Request(input,init);
      calls.push({path:new URL(request.url).pathname,headers:request.headers,redirect:request.redirect,body:await request.json() as Record<string,unknown>});
      const body=messages?messagesReply(target.id):responses?responsesReply(target.id):
        frame({id:'r',service_tier:'default',choices:[{index:0,delta:{content:'ok'},finish_reason:'stop'}],
          usage:{prompt_tokens:8,completion_tokens:2,total_tokens:10,cost:0.0123}})+'data: [DONE]\n\n';
      return new Response(body,{headers:{'content-type':'text/event-stream','x-omniroute-request-id':requestId,...extraHeaders}});
    },
  });
  for await(const _ of events){}
  const result=await events.result();
  expect(result.stopReason).toBe('stop');expect(result.usage.cost.total).toBe(0.0123);
  expect(dispatches).toBe(1);expect(calls).toHaveLength(1);
  expect(calls[0].path).toBe(messages?'/v1/messages':responses?'/v1/responses':'/v1/chat/completions');
  expect(calls[0].redirect).toBe('manual');expect(calls[0].body.model).toBe(target.id);
  return calls[0];
}

test('native Responses rechecks cached attachment capabilities at dispatch, including when observation is off',async()=>{
  await withNativeRegistry(async(registry,bind,root)=>{
    const id='relay/verified-media',sessionId='verified-media-session',file=join(root,'media.json');
    await writeFile(file,JSON.stringify({[id]:{api:'openai-responses',verified_audio_input:true,verified_video_read:true}}));
    const row={id,owned_by:'relay',custom:true,api_format:'responses',supported_endpoints:['responses'],context_length:16384,
      input_modalities:['text','image','audio'],capabilities:{tool_calling:true,vision:true,video_read:true}};
    let stale=false;
    const session=await bind(sessionId,{OMNIROUTE_MULTIMODAL:'true',OMNIROUTE_OVERRIDES_FILE:file,
      OMNIROUTE_INSPECT_REQUESTS:'false',OMNIROUTE_REPORTED_COST:'false'},async()=>
      Response.json({data:[row]},{headers:stale?{'x-omniroute-catalog':'last-good'}:{}}));
    const selected=registry.find('omniroute',id)!;
    expect(selected.input).toContain('audio');expect(selected.compat?.supportsVideoRead).toBe(true);
    const sent:string[]=[];
    const send=async(kind:'audio'|'video'|'text',key='fixture-key',retire=false)=>{
      const content:Context['messages'][number]['content']=kind==='audio'?[{type:'audio',data:'QUJD',mimeType:'audio/wav'}]:
        kind==='video'?[{type:'video',videoId:'local_clip'}]:'Discuss input_audio and video_read as plain text.';
      const events=streamSimple(selected,{messages:[{role:'user',content,timestamp:1}]},{
        apiKey:key,sessionId,signal:AbortSignal.timeout(2500),providerRetryWait:async()=>{},
        onPayload:async()=>{if(retire){stale=true;await session.periodic();}},
        fetch:async(input,init)=>{
          const body=await new Request(input,init).json();
          sent.push(JSON.stringify(body.input));
          return new Response(responsesReply(id),{headers:{'content-type':'text/event-stream'}});
        },
      });
      for await(const _ of events){}
      return events.result();
    };
    expect((await send('audio')).stopReason).toBe('stop');expect(sent[0]).toContain('"input_audio"');
    expect((await send('video')).stopReason).toBe('stop');expect(sent[1]).toContain('"input_video_reference"');
    expect((await send('audio','different-account')).stopReason).toBe('error');
    expect((await send('audio','fixture-key',true)).stopReason).toBe('error');
    expect((await send('video')).stopReason).toBe('error');
    expect(sent).toHaveLength(2);
    expect((await send('text')).stopReason).toBe('stop');
    expect(sent).toHaveLength(3);
    stale=false;await session.periodic();
    expect((await send('audio')).stopReason).toBe('stop');
    expect(sent).toHaveLength(4);
  });
},15000);

test('a confirmed lease fences only this native chat wire, even without request inspection, and /clear retires it',async()=>{
  await withNativeRegistry(async(registry,bind)=>{
    const id='lease-transcript';
    let owner:string|null=null;
    const main=await bind(id,{OMNIROUTE_LEASES:'true',OMNIROUTE_INSPECT_REQUESTS:'false'},async(input,init)=>{
      const wire=new Request(input,init);
      if(new URL(wire.url).pathname==='/v1/session-leases'){
        expect(wire.headers.get('authorization')).toBe('Bearer fixture-key');
        expect(await wire.json()).toEqual({action:'acquire',model:chatRow.id});
        owner=wire.headers.get('X-OmniRoute-Lease-Owner');
        return Response.json({state:'ACTIVE',generation:23,expiresAt:new Date(Date.now()+120000).toISOString()});
      }
      return nativeCatalog();
    },'main',{sessionManager:{getSessionId:()=>id} as SessionManager,current:()=>registry.find('omniroute',chatRow.id),setModel:async()=>true},
    {ui:true,confirm:async()=>true});
    const result=await main.command('route lease','acquire');
    expect(result).toMatch(/exclusive lease.*expires/i);
    expect(owner).toMatch(/^vlo_/);
    await main.beginTurn();
    const leased=await main.completeTurn('with-lease',id);
    expect(leased.get('X-OmniRoute-Lease-Owner')).toBe(owner);
    expect(leased.get('X-OmniRoute-Lease-Generation')).toBe('23');
    await main.clear();await main.beginTurn();
    const next=await main.completeTurn('after-clear',id);
    expect(next.has('X-OmniRoute-Lease-Owner')).toBe(false);
    expect(next.has('X-OmniRoute-Lease-Generation')).toBe(false);
  });
},10000);

async function nativeRequest(registry:ModelRegistry,requestId:string,sessionId?:string,parentSessionId?:string,messages=false){
  const target=registry.find('omniroute',messages?messagesRow.id:chatRow.id);
  expect(target?.api).toBe(messages?'anthropic-messages':'openai-completions');
  return (await nativeExchange(target!,requestId,{sessionId,parentSessionId})).headers;
}
function expectPrivate(headers:Headers,enabled=true){
  for(const name of ['x-omniroute-no-log','x-omniroute-no-memory','x-omniroute-no-cache'])expect(headers.get(name)).toBe(enabled?'true':null);
  expect(headers.get('X-OpenRouter-Cache')).toBe(enabled?'false':null);
}
async function inspected(session:BoundSession,args='current'):Promise<(RequestRecord & {sessionTag:string;agent:string})[]>{
  return JSON.parse(await session.command('requests',args)).requests;
}

for(const api of ['openai-completions','openai-responses'] as const){
  test(`native ${api} strips parent service tiers for Copilot only, retaining Codex priority and flex`,async()=>{
    await withNativeRegistry(async(registry,bind)=>{
      const rows=['ghe-copilot','github','gh','codex'].map(prefix=>({
        id:`${prefix}/gpt-6.1-sol`,owned_by:prefix,pricing:chatRow.pricing,
        ...(api==='openai-responses'?{api_format:'responses'}:{}),
      }));
      const parentSessionId='tier-parent';
      const parent=await bind(parentSessionId,{},async()=>Response.json({data:rows}));
      for(const row of rows){
        const target=registry.find('omniroute',row.id);
        expect(target?.api).toBe(api);
        for(const serviceTier of ['priority','flex'] as const){
          // Without the adapter, OMP would forward both tiers for every one of these GPT identities.
          expect(shouldSendServiceTier(serviceTier,target!)).toBe(true);
          const expected=row.owned_by==='codex'?serviceTier:undefined;
          const payloadTiers:unknown[]=[];
          const {body}=await nativeExchange(target!,`${row.owned_by}-${serviceTier}`,{
            sessionId:'tier-child',parentSessionId,serviceTier,
            onPayload:payload=>{payloadTiers.push((payload as Record<string,unknown>).service_tier);},
          });
          expect(payloadTiers).toEqual([expected]);
          expect(body.service_tier).toBe(expected);
          const record:RequestRecord=JSON.parse(await parent.command('requests latest'));
          expect(record.requestedModel).toBe(row.id);
          expect(record.requestedTier).toBe(expected??'not-requested');
          expect(record.servedTier).toBe('default');
          expect(record.cost).toEqual({source:'reported',usd:0.0123});
        }
      }
    });
  },15000);
}

test('gateway Claude effort and no-think aliases do not acquire a competing OMP effort dial',async()=>{
  await withNativeRegistry(async(registry,bind)=>{
    const sessionId='claude-aliases';
    const ids=['cc/claude-opus-5-5-high','no-think/cc/claude-sonnet-4-6','no-think/claude/claude-sonnet-4-6'];
    const data=ids.map(id=>({...messagesRow,id,capabilities:{reasoning:true,tool_calling:true,effort_tiers:['low','medium','high','xhigh']}}));
    await bind(sessionId,{},async()=>Response.json({data}));
    for(const id of ids){
      const target=registry.find('omniroute',id);
      expect(target?.api).toBe('openai-completions');
      expect(getSupportedEfforts(target!)).toEqual([]);
      for(const controls of [{disableReasoning:true},{reasoning:'low' as Effort}]){
        const {body}=await nativeExchange(target!,'alias-request',{sessionId,...controls});
        if(id==='cc/claude-opus-5-5-high')expect(body).toHaveProperty('reasoning_effort','high');
        else expect(body).not.toHaveProperty('reasoning_effort');
        expect(body).not.toHaveProperty('reasoning.effort');
        expect(body).not.toHaveProperty('output_config.effort');
      }
    }
  });
},10000);

test('an empty effort override removes the native Claude dial without changing the Messages route',async()=>{
  await withNativeRegistry(async(registry,bind,root)=>{
    const sessionId='claude-override';
    const overridden='cc/claude-sonnet-4-6';
    const path=join(root,'overrides.json');
    await writeFile(path,JSON.stringify({[overridden]:{capabilities:{effort_tiers:[]}}}));
    const data=[messagesRow.id,overridden].map(id=>({...messagesRow,id,capabilities:{reasoning:true,tool_calling:true,effort_tiers:['low','high']}}));
    await bind(sessionId,{OMNIROUTE_OVERRIDES_FILE:path},async()=>Response.json({data}));
    const native=registry.find('omniroute',overridden);
    expect(native?.api).toBe('anthropic-messages');
    expect(getSupportedEfforts(native!)).toEqual([]);
    const {body}=await nativeExchange(native!,'empty-efforts',{sessionId,reasoning:'high' as Effort});
    expect(body).not.toHaveProperty('output_config.effort');
    const control=registry.find('omniroute',messagesRow.id);
    expect(control?.api).toBe('anthropic-messages');
    const ordinary=await nativeExchange(control!,'native-efforts',{sessionId,reasoning:'high' as Effort});
    expect(ordinary.body).toHaveProperty('output_config.effort','high');
  });
},10000);

test('native OMP reports each billed attempt once, correcting the empty completion before the caller hook',async()=>{
  await withNativeRegistry(async(registry,bind)=>{
    const sessionId='billing-retry';
    const session=await bind(sessionId);
    const target=registry.find('omniroute',chatRow.id);
    expect(target?.api).toBe('openai-completions');
    let fetches=0;
    const discarded:{reason:string;tokens:number;input:number;total:number}[]=[];
    const retries:{model?:string;reason?:string;delayMs:number}[]=[];
    const events=streamSimple(target!,context,{
      apiKey:'fixture-key',sessionId,signal:AbortSignal.timeout(3500),
      onProviderRetry:(retry,wireModel)=>{retries.push({model:wireModel?.id,reason:retry.reason,delayMs:retry.delayMs});},
      onDiscardedAttempt:({usage},reason)=>{
        // Snapshot inside the original hook: OMP can aggregate these values immediately.
        discarded.push({reason,tokens:usage.totalTokens,input:usage.cost.input,total:usage.cost.total});
      },
      fetch:async()=>++fetches===1
        ?billingReply('chatcmpl-empty','',{prompt_tokens:5,completion_tokens:0,total_tokens:5,cost:0.001})
        :billingReply('chatcmpl-retry','second try',{prompt_tokens:100,completion_tokens:10,total_tokens:110,cost:0.0123}),
    });
    for await(const _ of events){}
    const result=await events.result();
    expect(fetches).toBe(2);
    expect(result.stopReason).toBe('stop');
    expect(result.content).toContainEqual(expect.objectContaining({type:'text',text:'second try'}));
    expect(discarded).toEqual([{reason:'empty-completion',tokens:5,input:0.001,total:0.001}]);
    expect(result.usage.totalTokens).toBe(110);
    expect(result.usage.cost.total).toBe(0.0123);
    const record:RequestRecord=JSON.parse(await session.command('requests latest'));
    expect(record.discardedAttempts).toEqual({count:1,reasons:{'empty-completion':1},tokens:5,reportedUsd:0.001});
    expect(retries).toEqual([{model:chatRow.id,reason:'empty completion',delayMs:expect.any(Number)}]);
    expect(retries[0]!.delayMs).toBeGreaterThan(0);
    expect(record.retries).toEqual({count:1,reasons:{'empty-completion':1},delayMs:retries[0]!.delayMs});
    expect(record.ttftMs).toBeGreaterThanOrEqual(0);
    expect(record.ttftMs).toBeLessThanOrEqual(record.elapsedMs);
    expect(record.cost).toEqual({source:'reported',usd:0.0123});
    expect(record.ompTotalUsd).toBe(0.0123);
  });
},10000);

test('late Chat SSE error keeps HTTP 200 and only the allowlisted error code in request history',async()=>{
  await withNativeRegistry(async(registry,bind)=>{
    const sessionId='late-chat-sse-error';
    const session=await bind(sessionId);
    const target=registry.find('omniroute',chatRow.id);
    expect(target?.api).toBe('openai-completions');
    const requests:{method:string|undefined;path:string}[]=[];
    const chunk={id:'chatcmpl-late-error',object:'chat.completion.chunk',model:chatRow.id};
    const events=streamSimple(target!,context,{apiKey:'fixture-key',sessionId,signal:AbortSignal.timeout(3500),
      fetch:async(input,init)=>{
        const url=input instanceof Request?input.url:String(input);
        requests.push({method:init?.method??(input instanceof Request?input.method:undefined),path:new URL(url).pathname});
        return new Response(frame({...chunk,choices:[{index:0,delta:{role:'assistant',content:'PRIVATE text delta'},finish_reason:null}]})+
          frame({error:{code:'bad_request',type:'invalid_request_error',message:'PRIVATE gateway error',status:400,retry_after:17}})+
          'data: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
      },
    });
    let terminalErrors=0;
    for await(const event of events)if(event.type==='error')terminalErrors++;
    expect((await events.result()).stopReason).toBe('error');
    expect(terminalErrors).toBe(1);
    expect(requests).toEqual([{method:'POST',path:'/v1/chat/completions'}]);

    const latest=await session.command('requests latest');
    const failed=await session.command('requests','failed');
    const record=JSON.parse(latest);
    const expected={outcome:'error',status:200,observedResponses:1,inStreamFailure:true,streamErrorCode:'bad_request',failedAttempts:1};
    expect(record).toMatchObject(expected);
    expect(JSON.parse(failed).requests).toEqual([expect.objectContaining(expected)]);
    expect(latest+failed).not.toMatch(/PRIVATE|retry_after|invalid_request_error/);
    expect(record).not.toHaveProperty('retries');
  });
},10000);

const unavailableMessage='Model unavailable on this gateway route (model_not_supported)';
const privateRejection='PRIVATE upstream route diagnostic';
const rejectionEnvelope={error:{code:'model_not_supported',type:'invalid_request_error',message:privateRejection}};

async function rejectNativeModel(target:Model,options:SimpleStreamOptions,respond:()=>Response|Promise<Response>){
  const requests:{method:string|undefined;path:string}[]=[];
  const statuses:number[]=[];
  const events=streamSimple(target,context,{
    apiKey:'fixture-key',signal:AbortSignal.timeout(2500),...options,
    onResponse:async(response,...args)=>{statuses.push(response.status);await options.onResponse?.(response,...args);},
    fetch:async(input,init)=>{
      const url=input instanceof Request?input.url:String(input);
      requests.push({method:init?.method??(input instanceof Request?input.method:undefined),path:new URL(url).pathname});
      return respond();
    },
  });
  const errors=[];
  for await(const event of events)if(event.type==='error')errors.push(event.error);
  expect(requests).toEqual([{method:'POST',path:'/v1/chat/completions'}]);
  expect(errors).toHaveLength(1);
  return {result:await events.result(),event:errors[0]!,statuses};
}

test('model_not_supported: a proven HTTP 400 is explained without exposing the upstream error',async()=>{
  await withNativeRegistry(async(registry,bind)=>{
    const sessionId='http-model-rejection';
    const session=await bind(sessionId);
    const target=registry.find('omniroute',chatRow.id)!;
    expect(target.api).toBe('openai-completions');
    const {result,event,statuses}=await rejectNativeModel(target,{sessionId},()=>Response.json(rejectionEnvelope,{status:400}));
    for(const terminal of [event,result]){
      expect(terminal).toMatchObject({stopReason:'error',errorStatus:400,errorMessage:unavailableMessage,errorClassificationMessage:unavailableMessage});
      expect(JSON.stringify(terminal)).not.toContain(privateRejection);
    }
    expect(statuses).toEqual([]);
    const latest=await session.command('requests latest');
    const history=await session.command('requests','failed');
    const receipts=await session.command('requests receipts');
    const expected={outcome:'error',status:400,observedResponses:0,failedAttempts:1,gatewayErrorCode:'model_not_supported'};
    expect(JSON.parse(latest)).toMatchObject(expected);
    expect(JSON.parse(latest)).not.toHaveProperty('inStreamFailure');
    expect(JSON.parse(history).requests).toEqual([expect.objectContaining(expected)]);
    expect(JSON.parse(receipts).rows).toContainEqual(expect.objectContaining({cells:['Chat','Failed','Unknown']}));
    expect(latest+history+receipts).not.toMatch(/PRIVATE|invalid_request_error/);
  });
},10000);

test('model_not_supported: generic HTTP errors do not become a learned model rejection without bounded proof',async()=>{
  await withNativeRegistry(async(registry,bind)=>{
    const sessionId='unproven-http-model-rejection';
    const session=await bind(sessionId);
    const target=registry.find('omniroute',chatRow.id)!;
    const largeBody=JSON.stringify({...rejectionEnvelope,padding:' '.repeat(8192)});
    const cases:[label:string,status:number,reply:()=>Response][]=[
      ['false envelope',400,()=>Response.json({error:false,message:privateRejection},{status:400})],
      ['flat code',400,()=>Response.json({code:'model_not_supported',message:privateRejection},{status:400})],
      ['unknown code',400,()=>Response.json({error:{code:'fixture_unknown',message:privateRejection}},{status:400})],
      ['invalid JSON',400,()=>new Response('{"error":{"code":"model_not_supported"',{status:400,headers:{'content-type':'application/json'}})],
      ['non-JSON media type',400,()=>new Response(JSON.stringify(rejectionEnvelope),{status:400})],
      ['invalid UTF-8',400,()=>new Response(Buffer.concat([Buffer.from('{"error":{"code":"model_not_supported","message":"'),
        Buffer.from([0xff]),Buffer.from('"}}')]),{status:400,headers:{'content-type':'application/json'}})],
      ['declared oversized body',400,()=>new Response(largeBody,{status:400,headers:{
        'content-type':'application/json','content-length':String(Buffer.byteLength(largeBody)),
      }})],
      ['oversized body without content length',400,()=>new Response(new ReadableStream({start(controller){
        controller.enqueue(new TextEncoder().encode(largeBody));controller.close();
      }}),{status:400,headers:{'content-type':'application/json'}})],
      ['overdeep body',400,()=>new Response(`{"error":${JSON.stringify(rejectionEnvelope.error)},"extra":${'['.repeat(65)}0${']'.repeat(65)}}`,
        {status:400,headers:{'content-type':'application/json'}})],
      ['406 with the same code',406,()=>Response.json(rejectionEnvelope,{status:406})],
    ];
    for(const [label,status,reply] of cases){
      const observed=await rejectNativeModel(target,{sessionId},reply);
      expect(observed.result,label).toMatchObject({stopReason:'error',errorStatus:status});
      expect(observed.result.errorMessage,label).not.toBe(unavailableMessage);
      expect(observed.event.errorMessage,label).not.toBe(unavailableMessage);
      expect(observed.statuses,label).toEqual([]);
      const latest=await session.command('requests latest');
      expect(JSON.parse(latest),label).toMatchObject({outcome:'error',status});
      expect(JSON.parse(latest),label).not.toHaveProperty('gatewayErrorCode');
      expect(latest,label).not.toContain(privateRejection);
    }
  });
  // Active bindings in one registry intentionally share provider controls.
  await withNativeRegistry(async(registry,bind)=>{
    const disabledId='model-rejection-inspection-off';
    const disabled=await bind(disabledId,{OMNIROUTE_INSPECT_REQUESTS:'false'});
    const result=await rejectNativeModel(registry.find('omniroute',chatRow.id)!,{sessionId:disabledId},
      ()=>Response.json(rejectionEnvelope,{status:400}));
    expect(result.result).toMatchObject({stopReason:'error',errorStatus:400});
    expect(result.result.errorMessage).not.toBe(unavailableMessage);
    expect(await disabled.command('requests latest')).toMatch(/no inspected chat request/i);
    expect(JSON.parse(await disabled.command('requests','current')).requests).toEqual([]);
  });
},10000);

test('model_not_supported: a stalled or aborted probe leaves the original HTTP response to the SDK',async()=>{
  await withNativeRegistry(async(registry,bind)=>{
    const sessionId='bounded-model-rejection-probe';
    const session=await bind(sessionId);
    const target=registry.find('omniroute',chatRow.id)!;
    for(const abort of [false,true]){
      const caller=new AbortController();
      const pulled=Promise.withResolvers<void>();
      let body!:ReadableStreamDefaultController<Uint8Array>;
      const response=new Response(new ReadableStream<Uint8Array>({
        start(controller){body=controller;},pull(){pulled.resolve();},
      },{highWaterMark:0}),{status:400,headers:{'content-type':'application/json'}});
      const originalText=response.text.bind(response);
      // The original body is readable, but no bytes arrive during the clone probe.
      // Release it when the SDK takes over, or during cleanup on a failed assertion.
      let released=false;
      response.text=()=>{
        if(!released){
          released=true;
          body.enqueue(new TextEncoder().encode(JSON.stringify(rejectionEnvelope)));
          body.close();
        }
        return originalText();
      };
      const run=rejectNativeModel(target,{sessionId,signal:AbortSignal.any([caller.signal,AbortSignal.timeout(2500)])},()=>response);
      try{
        if(abort){
          await Promise.race([pulled.promise,run.then(()=>{throw new Error('Expected a pending response body');})]);
          caller.abort();
        }
        const {result}=await run;
        expect(result.stopReason).toBe(abort?'aborted':'error');
        expect(result.errorMessage).not.toBe(unavailableMessage);
        if(!abort){expect(result.errorStatus).toBe(400);expect(result.errorMessage).toContain(privateRejection);}
        const latest=JSON.parse(await session.command('requests latest'));
        expect(latest.outcome).toBe(abort?'aborted':'error');
        expect(latest).not.toHaveProperty('gatewayErrorCode');
      }finally{
        if(!released){released=true;body.close();}
      }
    }
  });
},10000);

test('model_not_supported: a committed Chat stream needs an exact inner 400 as well as the code',async()=>{
  await withNativeRegistry(async(registry,bind)=>{
    const sessionId='committed-model-rejection';
    const session=await bind(sessionId);
    const target=registry.find('omniroute',chatRow.id)!;
    for(const inner of [{status:400},{},{status:406},{status:400,status_code:406}]){
      const proven=inner.status===400 && inner.status_code===undefined;
      const {result,event,statuses}=await rejectNativeModel(target,{sessionId},()=>new Response(
        frame({id:'chatcmpl-model-rejection',object:'chat.completion.chunk',model:target.id,
          choices:[{index:0,delta:{role:'assistant',content:'partial'},finish_reason:null}]})+
        frame({error:{...rejectionEnvelope.error,...inner}})+'data: [DONE]\n\n',
        {headers:{'content-type':'text/event-stream'}},
      ));
      expect(result.stopReason).toBe('error');
      expect(statuses).toEqual([200]);
      const latest=await session.command('requests latest');
      const record=JSON.parse(latest);
      expect(record).toMatchObject({outcome:'error',status:200,inStreamFailure:true,streamErrorCode:'model_not_supported',failedAttempts:1});
      expect(latest).not.toContain(privateRejection);
      if(proven){
        expect(result.errorMessage).toBe(unavailableMessage);
        expect(event.errorMessage).toBe(unavailableMessage);
        expect(record.gatewayErrorCode).toBe('model_not_supported');
        expect(JSON.parse(await session.command('requests','failed')).requests[0].gatewayErrorCode).toBe('model_not_supported');
      }else{
        expect(result.errorMessage).not.toBe(unavailableMessage);
        expect(event.errorMessage).not.toBe(unavailableMessage);
        expect(record).not.toHaveProperty('gatewayErrorCode');
      }
    }
  });
},10000);

test('model_not_supported: only a current traced main turn warns in status and the footer',async()=>{
  await withNativeRegistry(async(registry,bind)=>{
    let transcript='model-rejection-turn',selected=chatRow.id;
    const session=await bind(transcript,{},nativeCatalog,'main',{
      sessionManager:{getSessionId:()=>transcript} as SessionManager,
      current:()=>registry.find('omniroute',selected),
      setModel:async model=>{selected=model.id;return true;},
    },{ui:true,confirm:async()=>true});
    const reply=()=>Response.json(rejectionEnvelope,{status:400});
    let wire=transcript;
    const footer=()=>session.footer??'';
    const status=async(expected:boolean)=>{
      const result=await session.command('status');
      expect(result).toContain('Connectivity: reachable. Credentials: catalog GET succeeded; inference not tested.');
      expect(result).not.toMatch(/PRIVATE|Refresh failed|credentials rejected/i);
      if(expected){
        expect(result.split('\n')).toContain(unavailableMessage);
        expect(session.noticeType).toBe('warning');
        expect(footer()).toContain(`; ${unavailableMessage}`);
      }else{
        expect(result).not.toContain(unavailableMessage);
        expect(footer()).not.toContain(unavailableMessage);
      }
    };
    const rejectPrimary=async(respond:()=>Response|Promise<Response>=reply)=>{
      const result=await session.traceTurn(wire,(target,options)=>rejectNativeModel(target,options,respond));
      expect(result.result.errorMessage).toBe(unavailableMessage);
    };
    const paint=async()=>{
      await session.beginTurn();
      await rejectPrimary();
      await session.endTurn();
      // Check the event-driven footer before /status gets a chance to repaint it.
      expect(footer()).toContain(`; ${unavailableMessage}`);
      await status(true);
    };
    const noFooter=()=>expect(footer()).not.toContain(unavailableMessage);

    await session.beginTurn();
    await session.completeTurn('model-rejection-initial-success',wire);
    const target=registry.find('omniroute',chatRow.id)!;
    for(const options of [{sessionId:wire},{sessionId:'model-rejection-side-call',parentSessionId:wire}]){
      const {result}=await rejectNativeModel(target,options,reply);
      expect(result.errorMessage).toBe(unavailableMessage);
      expect(JSON.parse(await session.command('requests latest')).gatewayErrorCode).toBe('model_not_supported');
      await session.endTurn();
      noFooter();await status(false);
    }

    await session.beginTurn();
    await rejectPrimary();
    await session.endTurn(true);
    noFooter();
    await session.endTurn();
    expect(footer()).toContain(unavailableMessage);

    await session.beginTurn();
    noFooter();
    await session.completeTurn('model-rejection-next-success',wire);
    expect(JSON.parse(await session.command('requests latest'))).toMatchObject({outcome:'stop',requestId:'model-rejection-next-success'});
    await status(false);

    await paint();
    await session.tree();
    noFooter();await status(false);

    await paint();
    await session.clear();
    noFooter();await status(false);
    wire='01965a7d-0800-7000-8000-000000000009';

    await paint();
    wire=transcript='switched-model-rejection-turn';
    await session.switchTo(wire);
    noFooter();await status(false);

    await paint();
    selected=messagesRow.id;
    await status(false);
    selected=chatRow.id;

    const credentials=registry.authStorage.credentials;
    await paint();
    await credentials.set('omniroute',{type:'api_key',source:'login',key:'fixture-replacement-key'});
    await status(false);

    // A credential change after dispatch must also suppress a new footer hint.
    await session.beginTurn();
    const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
    const inFlight=rejectPrimary(async()=>{entered.resolve();await release.promise;return reply();});
    try{
      await Promise.race([entered.promise,inFlight.then(()=>{throw new Error('Expected a pending inference POST');})]);
      const generation=credentials.generation;
      await credentials.set('omniroute',{type:'api_key',source:'login',key:'fixture-next-replacement-key'});
      expect(credentials.generation).not.toBe(generation);
    }finally{release.resolve();await inFlight;}
    await session.endTurn();
    noFooter();await status(false);
  });
},10000);

test('request history shows the latest ten, current session and failed retries without disclosing input',async()=>{
  await withNativeRegistry(async(registry,bind)=>{
    const sessionId='private-parent-session',childId='private-child-session',sideId='private-side-session';
    const session=await bind(sessionId);
    const main=await nativeRequest(registry,'oldest',sessionId);
    const childSession=await bind(childId,{},nativeCatalog,'sub');
    // A side request has its own wire id but no binding; the parent owns its history.
    const side=await nativeRequest(registry,'side-result',sideId,sessionId);
    for(let i=1;i<=8;i++)await nativeRequest(registry,`success-${i}`,sessionId);
    const child=await nativeRequest(registry,'child-result',childId);
    const statuses:number[]=[];
    let calls=0;
    const events=streamSimple(registry.find('omniroute',chatRow.id)!,context,{
      apiKey:'fixture-key',sessionId,signal:AbortSignal.timeout(3500),
      onResponse:response=>{statuses.push(response.status);},
      fetch:async()=>++calls===1
        ?billingReply('discarded-id','',{prompt_tokens:5,completion_tokens:0,total_tokens:5,cost:0.001})
        :Response.json({error:{message:'PRIVATE gateway error'}},{status:400}),
    });
    for await(const _ of events){}
    expect((await events.result()).stopReason).toBe('error');
    expect(calls).toBe(2);expect(statuses).toEqual([200]);
    const history=async(args:string,viewer=session)=>{
      const output=await viewer.command('requests',args);
      for(const secret of [sessionId,childId,sideId,'fixture-key','Hello','PRIVATE','discarded-id'])expect(output).not.toContain(secret);
      return JSON.parse(output).requests as (RequestRecord & {sessionTag:string;agent:string})[];
    };
    const recent=await history('last 10');
    expect(recent).toHaveLength(10);
    expect(recent[0]).toMatchObject({outcome:'error',status:400,observedResponses:1,retries:{count:1},agent:'main',sessionTag:main.get('x-omniroute-session-id')});
    expect(recent[0]).not.toHaveProperty('requestId');
    expect(recent[1]).toMatchObject({requestId:'child-result',agent:'sub',sessionTag:child.get('x-omniroute-session-id')});
    expect(recent.slice(2).map(record=>record.requestId)).toEqual([
      'success-8','success-7','success-6','success-5','success-4','success-3','success-2','success-1',
    ]);
    const current=await history('current');
    expect(current[0]).toEqual(recent[0]);
    expect(current.some(record=>record.requestId==='success-8')).toBe(true);
    expect(current.some(record=>record.requestId==='child-result')).toBe(false);
    expect(current.find(record=>record.requestId==='side-result')).toMatchObject({agent:'main',sessionTag:side.get('x-omniroute-session-id')});
    expect(await history('current',childSession)).toEqual([recent[1]]);
    expect(await history('failed')).toEqual([recent[0]]);
    const all=JSON.parse(await session.command('requests','summary'));
    const own=JSON.parse(await session.command('requests','summary current'));
    const childSummary=JSON.parse(await childSession.command('requests','summary current'));
    expect(own.scope).toBe('current');
    expect(own.summary.requests).toBe(current.length);
    expect(own.summary.failedRequests).toBe(1);
    expect(own.summary.discarded.reportedUsd).toBeCloseTo(0.001,10);
    expect(childSummary.summary.requests).toBe(1);
    expect(childSummary.summary.discarded.count).toBe(0);
    expect(all.scope).toBe('registry');
    expect(all.summary.requests).toBe(current.length+1);
    expect(JSON.stringify(all)).not.toMatch(/child-result|success-8|PRIVATE|fixture-key/);
  });
},10000);
test('sessionless CLI discovery protects native requests and applies reported cost, including cached rows',async()=>{
  await withNativeRegistry(async(registry,bind)=>{
    await bind(undefined,privateEnv);
    await registry.refreshRuntimeProviders();
    expectPrivate(await nativeRequest(registry,'cli-online'));
    await bind(undefined,privateEnv);
    await registry.refreshRuntimeProviders('offline');
    expectPrivate(await nativeRequest(registry,'cli-cached'));
  });
},10000);

const imageRow={id:'fixture-render',type:'image'};
const imageDiscovery=async()=>Response.json({data:[imageRow]});
const imageRequest={prompt:'a square'};
const imageResult='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
async function checkImageDispatch(target:Model,baseUrl:string){
  const calls:{url:string;method?:string;redirect?:string;auth:string|null}[]=[];
  let inline=true;
  const send=()=>generateImage(target,imageRequest,{apiKey:'fixture-image-key',signal:AbortSignal.timeout(2000),
    fetch:async(input,init)=>{
      calls.push({url:String(input),method:init?.method,redirect:init?.redirect,auth:new Headers(init?.headers).get('authorization')});
      return Response.json({data:[inline?{b64_json:imageResult}:{url:`${baseUrl}/private-result`}]});
    }});
  expect((await send()).images[0]?.data).toBe(imageResult);
  inline=false;
  await expect(send()).rejects.toThrow();
  const post={url:`${baseUrl}/images/generations`,method:'POST',redirect:'error',auth:'Bearer fixture-image-key'};
  expect(calls).toEqual([post,post]);
}

test('native OpenRouter edit-only models require references before credentials or dispatch',async()=>{
  const ids=['openrouter/krea/k3-edit','openrouter/recraft/remove-background','openrouter/recraft/recraft-v4-styles',
    'openrouter/recraft/recraft-v4-styles-pro','openrouter/recraft/recraft-v4-styles-vector','openrouter/recraft/recraft-v4-styles-pro-vector'];
  const ordinary='openrouter/recraft/recraft-v4-styles-preview';
  const data=ids.map(id=>({id,type:'image',owned_by:'openrouter',input_modalities:['text','image']}));
  data.push({id:ordinary,type:'image',owned_by:'openrouter',input_modalities:['text']});
  await withNativeRegistry(async(registry,bind)=>{
    await bind(undefined,{},async()=>Response.json({data}));
    await registry.refreshRuntimeProviders('online');
    let lookups=0;
    const calls:{url:string;body:unknown}[]=[];
    const send=(id:string,inputImages?:{data:string;mimeType:string}[])=>generateImage(registry.find('omniroute',id)!,{...imageRequest,inputImages},{
      apiKey:()=>{lookups++;return 'fixture-image-key';},signal:AbortSignal.timeout(2000),
      fetch:async(input,init)=>{
        calls.push({url:String(input),body:JSON.parse(String(init?.body))});
        return Response.json({data:[{b64_json:imageResult}]});
      },
    });
    const reference=[{data:imageResult,mimeType:'image/png'}];
    for(const id of ids)await expect(send(id,[])).rejects.toThrow(/reference image/i);
    await expect(send(ordinary,reference)).rejects.toThrow(/text.only/i);
    expect(lookups).toBe(0);
    expect(calls).toEqual([]);
    for(const id of ids){
      await send(id,reference);
      expect(calls.at(-1)).toMatchObject({url:expect.stringMatching(/\/images\/edits$/),
        body:{model:id,images:[{image_url:`data:image/png;base64,${imageResult}`}]}});
    }
    await send(ordinary);
    expect(calls.at(-1)).toMatchObject({url:expect.stringMatching(/\/images\/generations$/),body:{model:ordinary}});
  });
},10000);

test('native image edits use the selected registry’s declared inputs, not another registry or the default text input',async()=>{
  const row={id:'openrouter/vendor/render',type:'image',owned_by:'openrouter'};
  await withNativeRegistry(async(first,bindFirst)=>{
    await bindFirst('text-only',{},async()=>Response.json({data:[{...row,input_modalities:['text']}]}));
    const restricted=first.find('omniroute',row.id)!;
    await withNativeRegistry(async(second,bindSecond)=>{
      await bindSecond('unknown-input',{},async()=>Response.json({data:[row]}));
      const calls:string[]=[];
      const edit=(target:Model)=>generateImage(target,{...imageRequest,inputImages:[{data:imageResult,mimeType:'image/png'}]},
        {apiKey:'fixture-image-key',signal:AbortSignal.timeout(2000),fetch:async input=>{
          calls.push(String(input));return Response.json({data:[{b64_json:imageResult}]});
        }});
      await expect(edit(restricted)).rejects.toThrow(/text.only/i);
      expect(calls).toEqual([]);
      await edit(second.find('omniroute',row.id)!);
      expect(calls).toEqual([`${restricted.baseUrl}/images/edits`]);
    });
  });
},10000);

test('image hooks bind each registry to its own gateway and survive removal of the newer source',async()=>{
  await withNativeRegistry(async(first,bindFirst)=>{
    const a='http://127.0.0.1:20128/a/v1',b='http://127.0.0.1:20128/b/v1';
    const original=await bindFirst('image-first',{OMNIROUTE_BASE_URL:a},imageDiscovery);
    const retained=first.find('omniroute',imageRow.id)!;
    await withNativeRegistry(async(second,bindSecond)=>{
      const other=await bindSecond('image-second',{OMNIROUTE_BASE_URL:b},imageDiscovery);
      const neighbor=second.find('omniroute',imageRow.id)!;
      await checkImageDispatch({...retained},a);
      await checkImageDispatch(neighbor,b);
      let resolved=0;
      const send=(model:Model)=>generateImage(model,imageRequest,{apiKey:()=>{resolved++;return 'fixture-key';},
        fetch:async()=>Response.json({data:[{b64_json:imageResult}]})});
      await expect(send({...retained,baseUrl:b})).rejects.toThrow();
      // Removing the registry that installed the shared hook must not retire the selected owner.
      const targets:string[]=[];
      await generateImage(retained,imageRequest,{
        apiKey:async()=>{second.clearSourceRegistrations(other.sourceId);return 'fixture-key';},
        fetch:async input=>{targets.push(String(input));return Response.json({data:[{b64_json:imageResult}]});},
      });
      expect(targets).toEqual([`${a}/images/generations`]);
      await checkImageDispatch(retained,a);
      await expect(send(neighbor)).rejects.toThrow();
      expect(resolved).toBe(0);
    },undefined,'live',separateExtension);
    const captured=getProviderHooks('omniroute')!.generateImage!;
    let posts=0;
    const send=async()=>{posts++;return Response.json({data:[]});};
    await expect(generateImage({...retained,resolveHeaders:undefined},imageRequest,{
      apiKey:async()=>{first.clearSourceRegistrations(original.sourceId);return 'fixture-key';},fetch:send,
    })).rejects.toThrow();
    expect(getProviderHooks('omniroute')).toBeUndefined();
    await expect(captured(retained,imageRequest,{apiKey:'fixture-key',fetch:send})).rejects.toThrow();
    expect(posts).toBe(0);
  });
},15000);

test('an ambiguous same-source CLI removal cannot expose the native URL downloader',async()=>{
  await withNativeRegistry(async(first,bindFirst,_root,openRegistry)=>{
    const owner=await bindFirst(undefined,{},imageDiscovery);
    await first.refreshRuntimeProviders('online');
    const target=first.find('omniroute',imageRow.id)!;
    const next=openRegistry();
    const neighbor=await next.bind();
    expect(neighbor.sourceId).toBe(owner.sourceId);
    next.registry.clearSourceRegistrations(neighbor.sourceId);
    const calls:string[]=[];
    await expect(generateImage(target,imageRequest,{apiKey:'fixture-key',fetch:async input=>{
      calls.push(String(input));
      return Response.json({data:[{url:'https://unapproved.invalid/result'}]});
    }})).rejects.toThrow();
    // Ambiguous ownership can refuse before the POST, never after a download.
    expect(calls.filter(url=>url!==`${target.baseUrl}/images/generations`)).toEqual([]);
    expect(calls.length).toBeLessThanOrEqual(1);
    first.clearSourceRegistrations(owner.sourceId);
    expect(getProviderHooks('omniroute')).toBeUndefined();
  },undefined,'once');
},10000);

async function seedImageCache(previous:ModelRegistry,sourceId:string,scoped=false){
  const config=readConfig({OMNIROUTE_BASE_URL:'http://127.0.0.1:20128/v1'});
  previous.registerProvider('omniroute',{baseUrl:config.baseUrl,apiKey:'fixture-key',authHeader:true,
    fetchDynamicModels:async()=>
      mapCatalog({data:scoped?[chatRow,imageRow]:[imageRow]},config).models},sourceId);
  await previous.refreshRuntimeProviders('online');
}

async function expectAmbiguousImage(target:Model){
  let lookups=0,posts=0;
  await expect(generateImage(target,imageRequest,{
    apiKey:()=>{lookups++;return 'fixture-key';},
    fetch:async()=>{posts++;return Response.json({data:[{b64_json:imageResult}]});},
  })).rejects.toThrow(/image source/i);
  expect(lookups).toBe(0);
  expect(posts).toBe(0);
}

test('a private image cache cannot borrow a second live CLI at the same gateway',async()=>{
  await withNativeRegistry(async(_first,_bind,root,openRegistry)=>{
    const {registry,bind}=openRegistry(join(root,'private.db'));
    await seedImageCache(registry,join(root,'seed.ts'));
    await bind();
    await registry.refreshRuntimeProviders('offline');
    const cached=registry.find('omniroute',imageRow.id)!;
    await withNativeRegistry(async(other,bindOther)=>{
      const neighbor=await bindOther(undefined,{},imageDiscovery);
      await expectAmbiguousImage(cached);
      await other.refreshRuntimeProviders('online');
      // Fresh provenance still works; just matching an ID and URL is not enough.
      await checkImageDispatch(other.find('omniroute',imageRow.id)!,cached.baseUrl);
      await expectAmbiguousImage(cached);
      other.clearSourceRegistrations(neighbor.sourceId);
      await checkImageDispatch(cached,cached.baseUrl);
    },undefined,'once');
  },undefined,'once');
},15000);

test('a sessionless image in a private offline cache stays guarded across distinct and same-path clears',async()=>{
  await withNativeRegistry(async(samePath,bindSame,root,openRegistry)=>{
    const {registry,bind}=openRegistry(join(root,'private.db'));
    await seedImageCache(registry,join(root,'seed.ts'));
    let discoveries=0;
    const owner=await bind(undefined,{},async()=>{discoveries++;return new Response(null,{status:503});});
    await registry.refreshRuntimeProviders('offline');
    const cached=registry.find('omniroute',imageRow.id)!;
    expect(cached.kind).toBe('image');
    await withNativeRegistry(async(other,bindOther)=>{
      const neighbor=await bindOther();
      other.clearSourceRegistrations(neighbor.sourceId);
      await checkImageDispatch(cached,cached.baseUrl);
    },undefined,'once');

    // Losing the alias makes ownership ambiguous. Refusal is safe, SDK fallback is not.
    const neighbor=await bindSame();
    await expectAmbiguousImage(cached);
    samePath.clearSourceRegistrations(neighbor.sourceId);
    await expectAmbiguousImage(cached);
    expect(discoveries).toBe(0);
    registry.clearSourceRegistrations(owner.sourceId);
    expect(getProviderHooks('omniroute')).toBeUndefined();
  },undefined,'once');
},15000);

for(const [stage,status] of [['initial lookup',0],['credential refresh',401],['edit fallback',404]] as const){
  test(`removing a cached CLI image source during ${stage} blocks the pending POST`,async()=>{
    await withNativeRegistry(async(registry,bind)=>{
      let discoveries=0;
      const offline=async()=>{discoveries++;return new Response(null,{status:503});};
      const owner=await bind(undefined,{},offline);
      await registry.refreshRuntimeProviders('offline');
      const cached=registry.find('omniroute',imageRow.id)!;
      const request=status===404?{...imageRequest,inputImages:[{data:imageResult,mimeType:'image/png'}]}:imageRequest;
      const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
      const posts:string[]=[];
      const result=generateImage(cached,request,{
        signal:AbortSignal.timeout(3000),
        apiKey:async()=>{
          if(status && !posts.length)return 'initial-key';
          entered.resolve();
          await release.promise;
          return 'late-key';
        },
        fetch:async input=>{
          posts.push(new URL(String(input)).pathname);
          if(status && posts.length===1)return new Response(null,{status});
          return Response.json({data:[{b64_json:imageResult}]});
        },
      }).then(()=>undefined,error=>error);
      try{
        await Promise.race([entered.promise,result.then(()=>{throw new Error('Expected pending image credentials');})]);
        registry.clearSourceRegistrations(owner.sourceId);
        // An identical replacement registration cannot authorize the old request.
        if(status)await bind(undefined,{},offline);
      }finally{release.resolve();}
      const error=await result;
      expect(posts).toEqual(status?[status===404?'/v1/images/edits':'/v1/images/generations']:[]);
      expect(String(error)).toMatch(/image source.*no longer active/i);
      expect(discoveries).toBe(0);
    },seedImageCache,'once');
  },10000);
}

  test(`a warm image stays guarded without rediscovery after another CLI clears its hooks`,async()=>{
    const baseUrl='http://127.0.0.1:20128/v1';
    await withNativeRegistry(async(first,bindFirst)=>{
      let discoveries=0;
      const owner=await bindFirst(undefined,{},async()=>{discoveries++;return new Response(null,{status:503});});
      await first.refreshRuntimeProviders('offline');
      const cached=first.find('omniroute',imageRow.id)!;
      await checkImageDispatch(cached,baseUrl);
      await withNativeRegistry(async(second,bindSecond)=>{
        const neighbor=await bindSecond();
        await second.refreshRuntimeProviders('online');
        second.clearSourceRegistrations(neighbor.sourceId);
        await checkImageDispatch(cached,baseUrl);
      },undefined,'once');
      expect(discoveries).toBe(0);
      first.clearSourceRegistrations(owner.sourceId);
      expect(getProviderHooks('omniroute')).toBeUndefined();
    },(previous,sourceId)=>seedImageCache(previous,sourceId,false),'once');
  },15000);

const legacyRow={id:'cx/gpt-6.1-sol',pricing:{input:1,output:2}};
async function seedNativeChat(previous:ModelRegistry,sourceId:string,baseUrl='http://127.0.0.1:20128/v1'){
  previous.registerProvider('omniroute',{
    baseUrl,apiKey:'fixture-key',authHeader:true,
    fetchDynamicModels:async()=>[{
      id:legacyRow.id,name:legacyRow.id,kind:'chat',api:'openai-completions',input:['text'],reasoning:false,
      cost:{...legacyRow.pricing,cacheRead:0,cacheWrite:0},contextWindow:8192,maxTokens:2048,
      compat:{supportsUsageInStreaming:true},
    }],
  },sourceId);
  await previous.refreshRuntimeProviders('online');
  expect(previous.find('omniroute',legacyRow.id)?.api).toBe('openai-completions');
}

const refusalKeys=['fixture-refusal-primary','fixture-refusal-sibling'] as const;
const refusalResponsesRow={id:'codex/gpt-6.1-sol',owned_by:'codex',api_format:'responses',pricing:chatRow.pricing};
type RefusalFixture={
  registry:ModelRegistry;binding:BoundSession;target:Model;root:string;baseUrl:string;sessionId:string;
  checkCredentials:(dispatchSessionId:string)=>Promise<void>;
  checkPost:(path:string)=>void;
};
async function withRefusalFixture(row:{id:string},scoped:boolean,run:(fixture:RefusalFixture)=>Promise<void>,
  refusal:{status:number;body:unknown;sse?:true}={status:403,body:policyRefusalEnvelope}){
  const keys=refusalKeys.slice(0,scoped?1:2),bearers=keys.map(key=>`Bearer ${key}`);
  const posts:{path:string;authorization:string|null}[]=[];
  let discoveryGets=0;
  const server=Bun.serve({hostname:'127.0.0.1',port:0,fetch(request){
    const path=new URL(request.url).pathname,authorization=request.headers.get('authorization');
    if(request.method==='GET'&&path==='/tenant/v1/models'){
      discoveryGets++;
      return bearers.some(bearer=>bearer===authorization)?Response.json({data:[row]}):new Response(null,{status:401});
    }
    if(request.method==='POST'){
      posts.push({path,authorization});
      return refusal.sse?new Response(frame(refusal.body)+'data: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}}):
        Response.json(refusal.body,{status:refusal.status});
    }
    return new Response(null,{status:404});
  }});
  const baseUrl=`http://127.0.0.1:${server.port}/tenant/v1`;
  try{
    await withNativeRegistry(async(registry,bind,root)=>{
      const {credentials,keys:keyLookup,limits}=registry.authStorage;
      keyLookup.setResolver(async value=>value);
      await credentials.set('omniroute',keys.map(key=>({type:'api_key',source:'login',key})));
      const credentialIds=()=>credentials.list('omniroute').map(({id})=>id).sort((a,b)=>a-b);
      const activeIds=credentialIds(),disabled:number[]=[];
      expect(activeIds).toHaveLength(keys.length);
      const unsubscribe=credentials.onDisabled(event=>{disabled.push(event.credentialId);});
      try{
        const sessionId='request-scoped-refusal';
        const binding=await bind(scoped?undefined:sessionId,{
          OMNIROUTE_BASE_URL:baseUrl,
          ...(scoped?{OMNIROUTE_INSPECT_REQUESTS:'false',OMNIROUTE_REPORTED_COST:'false'}:{}),
        },fetch,'main',undefined,{storedAuth:true});
        if(scoped){
          await registry.refreshRuntimeProviders('offline');
          expect(discoveryGets).toBe(0);
          expect(getProviderHooks('omniroute')?.stream).toBeUndefined();
        }
        const target=registry.find('omniroute',row.id);
        expect(target?.baseUrl).toBe(baseUrl);
        await run({registry,binding,target:target!,root,baseUrl,sessionId,
          async checkCredentials(dispatchSessionId){
            expect(credentialIds()).toEqual(activeIds);
            expect(await credentials.listDisabled('omniroute')).toEqual([]);
            expect(disabled).toEqual([]);
            const blocks=limits.credentialBlocks('omniroute',dispatchSessionId,row.id);
            expect(blocks.map(({credentialId})=>credentialId).sort((a,b)=>a-b)).toEqual(activeIds);
            for(const block of blocks)expect(block.blockedUntilMs).toBeUndefined();
          },
          checkPost(path){
            expect(posts.map(post=>post.path)).toEqual([`/tenant/v1/${path}`]);
            expect(bearers).toContain(posts[0]?.authorization??'');
          },
        });
      }finally{unsubscribe();}
    },scoped?(previous,sourceId)=>seedLegacyChat(previous,sourceId,baseUrl):undefined,'live',async root=>{
      await pinGateway(root,baseUrl);
      return (pi,env,fetchImpl,adapter)=>installOmniRoute(pi,env,fetchImpl,adapter,
        {agentDir:root,profilesDir:join(root,'profiles'),name:'test',broker:false});
    });
  }finally{server.stop(true);}
}

function expectPolicyRefusal(message:AssistantMessage|undefined){
  expect(message).toMatchObject({stopReason:'error',errorStatus:422,
    errorMessage:'422 OmniRoute declined this request under its safety policy.'});
  expect(JSON.stringify(message)).not.toMatch(/private-refusal-fixture|private-upstream-fixture/);
}

for(const [api,row,path] of [
  ['openai-completions',chatRow,'chat/completions'],
  ['openai-responses',refusalResponsesRow,'responses'],
  ['anthropic-messages',messagesRow,'messages'],
] as const){
  test(`request-scoped OmniRoute refusal leaves stored credentials usable on ${api}`,async()=>{
    await withRefusalFixture(row,false,async({registry,binding,target,sessionId,checkCredentials,checkPost})=>{
      expect(target.api).toBe(api);
      expect(binding.nativeHook).toBeDefined();
      const events=streamSimple(target,context,{apiKey:registry.resolver(target,sessionId),sessionId,signal:AbortSignal.timeout(2500)});
      const terminal=[];
      for await(const event of events)if(event.type==='error'||event.type==='done')terminal.push(event);
      expect(terminal).toEqual([expect.objectContaining({type:'error',reason:'error'})]);
      expectPolicyRefusal(await events.result());
      checkPost(path);
      await checkCredentials(sessionId);
      if(api==='openai-completions'){
        const latest=await binding.command('requests latest');
        expect(JSON.parse(latest)).toMatchObject({outcome:'error',status:403,failedAttempts:1,observedResponses:0});
        expect(latest).not.toMatch(/private-refusal-fixture|private-upstream-fixture/);
      }
    });
  },10000);
}

for(const [label,refusal] of [
  ['HTTP 403',{status:403,body:policyRefusalEnvelope}],
  ['HTTP 403 key policy',{status:403,body:keyPolicyRefusal}],
  ['HTTP 500',{status:500,body:newApiRefusal}],
  ['in-band after HTTP 200',{status:200,body:newApiRefusal,sse:true}],
] as const)
  test(`request-scoped OmniRoute refusal (${label}) ends a real foreground turn without replay or credential cooldown`,()=>
  withRefusalFixture(chatRow,false,async({registry,binding,target,root,baseUrl,checkCredentials,checkPost})=>{
    expect(target.api).toBe('openai-completions');
    const settings=Settings.isolated({'advisor.enabled':false,'compaction.enabled':false,
      'providers.cacheWarming':'off','prewalk.auto':'off','find.enabled':'off',
      'retry.enabled':true,'retry.modelFallback':false,'retry.fallbackChains':{}});
    const {session,startBackgroundModelDiscovery}=await createAgentSession({cwd:root,agentDir:root,model:target,modelRegistry:registry,
      settings,sessionManager:SessionManager.inMemory(root),bindProcessState:false,
      restrictToolNames:true,toolNames:[],enableMCP:false,enableLsp:false,enableIrc:false,skipPythonPreflight:true,
      skills:[],promptTemplates:[],noContextFiles:true,systemPrompt:'Fixture assistant.',deadline:Date.now()+5000,
      assertDispatchModel(dispatched){expect(dispatched).toMatchObject({provider:'omniroute',id:chatRow.id,baseUrl});},
    });
    try{
      await session.prompt('Please answer.');
      await session.waitForIdle();
      const result=session.getLastAssistantMessage();
      if('sse' in refusal){
        expect(result).toMatchObject({stopReason:'error',errorMessage:'OmniRoute declined this request under its safety policy.'});
        expect(result?.errorStatus).toBeUndefined();
        expect(JSON.stringify(result)).not.toMatch(/private-refusal-fixture|private-upstream-fixture/);
        const latest=await binding.command('requests latest');
        expect(JSON.parse(latest)).toMatchObject({outcome:'error',status:200,failedAttempts:1,inStreamFailure:true,streamErrorCode:'sensitive_words_detected'});
        expect(latest).not.toMatch(/private-refusal-fixture|private-upstream-fixture/);
      }else if(refusal.body===keyPolicyRefusal){
        expect(result).toMatchObject({stopReason:'error',errorStatus:422});
        expect(result?.errorMessage).toContain('blocked_by_key_policy');
        expect(result?.errorMessage).toMatch(/upstream gateway/i);
        expect(result?.errorMessage).not.toContain('safety policy');
        const latest=await binding.command('requests latest');
        expect(JSON.parse(latest)).toMatchObject({outcome:'error',status:403,failedAttempts:1,observedResponses:0});
        expect(JSON.stringify([result,latest])).not.toContain('private-refusal-fixture');
      }else expectPolicyRefusal(result);
      checkPost('chat/completions');
      await checkCredentials(session.sessionId);
    }finally{
      try{await startBackgroundModelDiscovery?.();}
      finally{await session.dispose();}
    }
  },refusal),10000);

test('one-shot CLI protects offline and newly discovered chat when late registrations stay queued',async()=>{
  await withNativeRegistry(async(registry,bind)=>{
    let discoveries=0;
    const cli=await bind(undefined,privateEnv,async()=>{
      discoveries++;
      return Response.json({data:[chatRow]});
    });
    await registry.refreshRuntimeProviders('offline');
    expect(discoveries).toBe(0);
    const cached=registry.find('omniroute',legacyRow.id);
    expect(cached?.api).toBe('openai-completions');
    expectPrivate((await nativeExchange(cached!,'cli-offline',{})).headers);
    expect(discoveries).toBe(0);

    await registry.refreshRuntimeProviders('online');
    expect(discoveries).toBe(1);
    // A different id proves this is the refreshed roster, not a retained cached row.
    const recovered=registry.find('omniroute',chatRow.id);
    expect(recovered).toBeDefined();
    expectPrivate((await nativeExchange(recovered!,'cli-recovered',{})).headers);
    const history:RequestRecord[]=JSON.parse(await cli.command('requests')).requests;
    expect(history.map(record=>record.requestId)).toEqual(['cli-recovered','cli-offline']);
    expect(history[0]).toMatchObject({requestedModel:chatRow.id,observedResponses:1,cost:{source:'reported',usd:0.0123}});
    expect(history[1]).toMatchObject({requestedModel:legacyRow.id,observedResponses:1,cost:{source:'reported',usd:0.0123}});
  },seedNativeChat,'once');
},10000);

test('picker-only refresh restores native controls when startup has no roster',async()=>{
  await withNativeRegistry(async(registry,bind)=>{
    let online=false;
    await bind('picker-session',privateEnv,async()=>online?nativeCatalog():new Response(null,{status:503}));
    expect(registry.getProviderModels('omniroute')).toEqual([]);
    online=true;
    await registry.refreshProvider('omniroute','online');
    expectPrivate(await nativeRequest(registry,'picker-recovered','picker-session'));
  });
},10000);

for(const order of ['before','after']){
  test(`[R12] periodic discovery finishing ${order} F5 leaves the real picker and inspector on the F5 catalog`,async()=>{
    await withNativeRegistry(async(registry,bind)=>{
      const periodicStarted=Promise.withResolvers<void>(),pickerStarted=Promise.withResolvers<void>();
      const periodicGate=Promise.withResolvers<void>(),pickerGate=Promise.withResolvers<void>();
      const catalog=(context_length:number)=>Response.json({data:[{...chatRow,context_length}]});
      let requests=0;
      const session=await bind('refresh-race',{},async url=>{
        const path=new URL(String(url)).pathname;
        if(path==='/v1/models/health')return Response.json({data:[{id:chatRow.id,state:'ok'}]});
        if(path!=='/v1/models')throw new Error(`Unexpected discovery path ${path}`);
        if(++requests===1)return catalog(8192);
        if(requests===2){
          periodicStarted.resolve();await periodicGate.promise;
          return catalog(16384);
        }
        pickerStarted.resolve();await pickerGate.promise;
        return catalog(32768);
      });
      // Exercise OMP's cache restore, not just the in-memory row left by session_start.
      await registry.refreshDiscoverableProviders(['omniroute'],'offline');
      expect(registry.getProviderDiscoveryState('omniroute')).toMatchObject({source:'cache',models:[chatRow.id]});
      expect(registry.find('omniroute',chatRow.id)?.contextWindow).toBe(8192);

      const periodic=session.periodic();
      let picker:Promise<void>|undefined;
      try {
        await Promise.race([periodicStarted.promise,periodic.then(()=>{throw new Error('Periodic discovery skipped');})]);
        picker=registry.refreshProvider('omniroute','online',{refreshCommandCredentials:true});
        await Promise.race([pickerStarted.promise,picker.then(()=>{throw new Error('F5 discovery skipped');})]);
        if(order==='before'){periodicGate.resolve();await periodic;}
        pickerGate.resolve();await picker;
        expect(registry.find('omniroute',chatRow.id)?.contextWindow).toBe(32768);
        if(order==='after'){periodicGate.resolve();await periodic;}
        const discovery=registry.getProviderDiscoveryState('omniroute');
        const status=await session.command('status');
        const details=JSON.parse(await session.command('model',chatRow.id));
        expect(status).toMatch(/catalog freshness: unconfirmed/i);
        expect(details).toMatchObject({accepted:true,raw:{context_length:32768},limits:{contextWindow:32768}});
        expect(registry.find('omniroute',chatRow.id)?.contextWindow).toBe(32768);
        expect(discovery).toMatchObject({status:'ok',stale:false,source:'provider',models:[chatRow.id]});
        expect(discovery?.error).toBeUndefined();
      } finally {
        periodicGate.resolve();pickerGate.resolve();
        await Promise.allSettled([periodic,picker]);
      }
    });
  },10000);
}

async function pickerSnapshot(registry:ModelRegistry,parent:BoundSession){
  const details=JSON.parse(await parent.command('model',chatRow.id));
  return {picker:registry.find('omniroute',chatRow.id)?.contextWindow,accepted:details.accepted,
    raw:details.raw.context_length,mapped:details.limits.contextWindow,
    discovery:registry.getProviderDiscoveryState('omniroute'),status:await parent.command('status')};
}

function freshSnapshot(window:number){
  return {picker:window,accepted:true,raw:window,mapped:window,status:expect.stringMatching(/catalog freshness: unconfirmed/i),
    discovery:{status:'ok',stale:false,source:'provider',models:[chatRow.id]}};
}

test('[R12] a /tan factory drain without session_start keeps F5 and lifecycle discovery with the private parent',async()=>{
  await withNativeRegistry(async(registry,bind,root)=>{
    let context_length=8192,gets=0;
    const releases:unknown[]=[];
    const discover:DiscoveryFetch=async(input,init)=>{
      const request=new Request(input,init);
      const path=new URL(request.url).pathname;
      if(path==='/v1/session-leases'){
        expect(request.headers.get('Authorization')).toBe('Bearer fixture-key');
        const body=await request.json() as {action:string};
        if(body.action==='release')releases.push(body);
        return Response.json({state:body.action==='release'?'RELEASED':'ACTIVE',generation:42,expiresAt:new Date(Date.now()+120000).toISOString()});
      }
      if(path==='/v1/models/health')return Response.json({data:[{id:chatRow.id,state:'ok'}]});
      if(path!=='/v1/models')throw new Error(`Unexpected discovery path ${path}`);
      gets++;
      return Response.json({data:[{...chatRow,context_length}]});
    };
    const manager=SessionManager.inMemory(root),id=manager.getSessionId(),flags={OMNIROUTE_LEASES:'true'};
    await registry.authStorage.credentials.set('omniroute',{type:'api_key',source:'login',key:'fixture-key'});
    const parent=await bind(id,flags,discover,'main',{
      sessionManager:manager,current:()=>registry.find('omniroute',chatRow.id),setModel:async()=>true,
    },{ui:true,confirm:async()=>true});
    expect(await parent.command('route lease','acquire')).toMatch(/exclusive lease.*expires/i);
    await parent.command('setup controls','private on');
    await parent.beginTurn();
    expectPrivate(await parent.completeTurn('before-drain',id));

    // sdk.ts drains the prepared factory into this same registry before the clone prompts.
    const original=discoveryCallback(registry),clone=await bind(undefined,flags,discover,'sub',{
      sessionManager:SessionManager.inMemory(root),current:()=>undefined,setModel:async()=>false,
    });
    expect(await parent.command('usage guard')).not.toMatch(/omniroute · budget/i);
    expect(await clone.command('usage guard')).not.toMatch(/omniroute · budget/i);
    await registry.refreshRuntimeProviders('offline');
    expect(registry.find('omniroute',chatRow.id)?.contextWindow).toBe(8192);
    context_length=16384;
    await registry.refreshProvider('omniroute','online',{refreshCommandCredentials:true});
    const picker=await pickerSnapshot(registry,parent);
    expect(await parent.command('usage guard')).toMatch(/omniroute · budget/i);
    expect(await clone.command('usage guard')).not.toMatch(/omniroute · budget/i);
    expectPrivate(await nativeRequest(registry,'after-picker',id));

    context_length=32768;
    await parent.command('status refresh');
    const lifecycle=await pickerSnapshot(registry,parent);
    await parent.beginTurn();
    expectPrivate(await parent.completeTurn('after-refresh',id));
    expect((await inspected(parent)).map(row=>row.requestId)).toEqual(['after-refresh','after-picker','before-drain']);
    expect([picker,lifecycle]).toMatchObject([freshSnapshot(16384),freshSnapshot(32768)]);
    const diff=await parent.command('status changes'),beforeRetirement=gets;
    expect(JSON.parse(diff)).toMatchObject({changes:{changed:[{id:chatRow.id,categories:['limits']}]}});
    await clone.shutdown();
    expect(discoveryCallback(registry)).toBe(original);
    expect(await parent.command('status changes')).toBe(diff);
    expect(await parent.command('usage guard')).toMatch(/omniroute · budget/i);
    expect(JSON.parse(await parent.command('model',chatRow.id)).source).toBe('Current local discovery · no live probe');
    expect(gets).toBe(beforeRetirement);
    expect(releases).toEqual([]);
    await parent.shutdown();
    expect(releases).toEqual([{action:'release',reason:'OWNER_EXIT',generation:42}]);
  });
},10000);

test('[R12] branching during periodic discovery cannot roll the same registry back after F5 lands',async()=>{
  await withNativeRegistry(async(registry,bind)=>{
    const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
    let context_length=8192;
    const parent=await bind('before-branch',{},async url=>{
      const path=new URL(String(url)).pathname;
      if(path==='/v1/models/health')return Response.json({data:[{id:chatRow.id,state:'ok'}]});
      if(path!=='/v1/models')throw new Error(`Unexpected discovery path ${path}`);
      const row={...chatRow,context_length};
      if(context_length===16384){entered.resolve();await release.promise;}
      return Response.json({data:[row]});
    });
    await registry.refreshDiscoverableProviders(['omniroute'],'offline');
    expect(registry.getProviderDiscoveryState('omniroute')).toMatchObject({source:'cache',models:[chatRow.id]});
    expect(registry.find('omniroute',chatRow.id)?.contextWindow).toBe(8192);

    // Supersession can release the lifecycle caller before OMP lands its manager's rows.
    const refresh=registry.refreshDiscoverableProviders,managers:Promise<void>[]=[];
    registry.refreshDiscoverableProviders=(ids,strategy)=>{
      const manager=refresh.call(registry,ids,strategy);
      managers.push(manager);
      return manager;
    };
    context_length=16384;
    const periodic=parent.periodic();
    try {
      await Promise.race([entered.promise,periodic.then(()=>{throw new Error('Periodic discovery skipped');})]);
      await parent.branch('after-branch');
      context_length=32768;
      await registry.refreshProvider('omniroute','online',{refreshCommandCredentials:true});
      expect(registry.find('omniroute',chatRow.id)?.contextWindow).toBe(32768);
    } finally {
      release.resolve();
      registry.refreshDiscoverableProviders=refresh;
      await Promise.all([periodic,...managers]);
    }
    expect(await pickerSnapshot(registry,parent)).toMatchObject(freshSnapshot(32768));
    expect(registry.getProviderDiscoveryState('omniroute')?.error).toBeUndefined();
  });
},10000);

test('[R13] F5 restoring the same selection clears its missing-model warning without a lifecycle refresh',async()=>{
  await withNativeRegistry(async(registry,bind)=>{
    await bind();
    await registry.refreshRuntimeProviders('online');
    let present=false;
    const session=await bind('picker-restore',{},async()=>Response.json({data:present?[chatRow,messagesRow]:[messagesRow]}),'main',chatRow.id);
    const selected=session.selected;
    expect(selected?.id).toBe(chatRow.id);
    expect(registry.find('omniroute',chatRow.id)).toBeUndefined();
    expect(await session.command('status')).toMatch(/selected model: missing/i);
    expect(session.noticeType).toBe('warning');

    present=true;
    await registry.refreshProvider('omniroute','online',{refreshCommandCredentials:true});
    expect(registry.find('omniroute',chatRow.id)?.id).toBe(chatRow.id);
    expect(session.selected).toBe(selected);
    const status=await session.command('status');
    expect(status).toMatch(/selected model: compatible with chat/i);
    expect(status).not.toMatch(/absent|missing/i);
    expect(session.noticeType).toBe('info');
  });
},10000);

test('online discovery finishing after shutdown cannot reinstall the removed provider',async()=>{
  await withNativeRegistry(async(registry,bind)=>{
    const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
    let paused=false;
    const session=await bind('late-discovery',{},async()=>{
      if(paused){entered.resolve();await release.promise;}
      return nativeCatalog();
    });
    paused=true;
    const refresh=session.command('status refresh');
    const expectRemoved=()=>{
      expect(getCustomApi('omniroute-chat')).toBeUndefined();
      expect(getProviderHooks('omniroute')?.stream).toBeUndefined();
    };
    try {
      await Promise.race([entered.promise,refresh.then(()=>{throw new Error('Expected discovery to wait for the gateway');})]);
      await session.shutdown();
      registry.clearSourceRegistrations(session.sourceId);
      expectRemoved();
    } finally {
      release.resolve();
      await refresh;
    }
    expectRemoved();
  });
},10000);

async function waitForDiscovery(entered:Promise<void>,work:Promise<unknown>){
  let timer:ReturnType<typeof setTimeout>|undefined;
  try{
    await Promise.race([entered,work.then(()=>{throw new Error('Discovery finished before reaching the gate');}),
      new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error('Discovery did not reach the gate')),2000);})]);
  }finally{clearTimeout(timer);}
}

function observeDiscoveryRow(registry:ModelRegistry,window:number){
  let publications=0;
  const {unsubscribe}=registry.subscribeMirror(({discovery})=>{
    const rows=discovery && ('catalog' in discovery?discovery.catalog.models:discovery.models?.added);
    if(rows?.some(row=>row.provider==='omniroute' && row.id===chatRow.id && row.contextWindow===window))publications++;
  });
  return {get publications(){return publications;},unsubscribe};
}

for(const survivorKind of ['main','sub'] as const){
  for(const pause of ['GET','credentials'] as const){
    test(`[AUD-006] ${survivorKind} keeps discovery when its sibling shuts down during ${pause}`,async()=>{
      await withNativeRegistry(async(registry,bind)=>{
        const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
        let refreshing=false,aborts=0;
        const authorized:string[]=[];
        const retired=await bind('retire-sibling',{},nativeCatalog,survivorKind==='main'?'sub':'main',undefined,{ui:true});
        const survivor=await bind('keep-sibling',{},async(_url,init)=>{
          if(!refreshing)return nativeCatalog();
          authorized.push(new Headers(init?.headers).get('authorization')??'');
          const abort=()=>{aborts++;};
          init?.signal?.addEventListener('abort',abort,{once:true});
          try{
            if(pause==='GET'){entered.resolve();await release.promise;}
            return Response.json({data:[{...chatRow,context_length:16384}]});
          }finally{init?.signal?.removeEventListener('abort',abort);}
        },survivorKind,undefined,{ui:true});
        const callback=registry.getProviderWebSearch('omniroute');
        const observer=observeDiscoveryRow(registry,16384);
        registry.authStorage.keys.setResolver(async config=>{
          if(config!=='fixture-key')return config;
          if(pause==='credentials'){entered.resolve();await release.promise;}
          return 'fixture-resolved';
        });
        refreshing=true;
        const retiredWrites=retired.uiWrites;
        const work=survivor.command('status refresh');
        try{
          await waitForDiscovery(entered.promise,work);
          await retired.shutdown();
        }finally{
          release.resolve();
          try {await work;} finally {observer.unsubscribe();}
        }
        expect(registry.getProviderWebSearch('omniroute')).toBe(callback);
        expect({authorized,aborts,publications:observer.publications,retiredWrites:retired.uiWrites-retiredWrites})
          .toEqual({authorized:['Bearer fixture-resolved'],aborts:0,publications:1,retiredWrites:0});
        expect(registry.find('omniroute',chatRow.id)?.contextWindow).toBe(16384);
        expect(await work).toMatch(/catalog freshness: unconfirmed/i);
      });
    },10000);
  }
}

for(const removal of ['final shutdown','source clear'] as const){
  test(`[AUD-006] ${removal} cancels discovery without publishing obsolete rows or UI`,async()=>{
    await withNativeRegistry(async(registry,bind)=>{
      const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
      let refreshing=false,aborts=0;
      const session=await bind('retiring-owner',{},async(_url,init)=>{
        if(!refreshing)return nativeCatalog();
        const abort=()=>{aborts++;};
        init?.signal?.addEventListener('abort',abort,{once:true});
        try{
          entered.resolve();await release.promise;
          return Response.json({data:[{...chatRow,context_length:16384}]});
        }finally{init?.signal?.removeEventListener('abort',abort);}
      },'main',undefined,{ui:true});
      const observer=observeDiscoveryRow(registry,16384);
      refreshing=true;
      const uiWrites=session.uiWrites;
      const work=session.command('status refresh');
      try{
        await waitForDiscovery(entered.promise,work);
        if(removal==='final shutdown')await session.shutdown();
        else registry.clearSourceRegistrations(session.sourceId);
        // Deliver source removal while the GET is still pending.
        await Promise.resolve();
      }finally{
        release.resolve();
        try {await work;} finally {observer.unsubscribe();}
      }
      expect({aborts,publications:observer.publications,uiWrites:session.uiWrites-uiWrites,notice:await work})
        .toEqual({aborts:1,publications:0,uiWrites:0,notice:''});
      expect(registry.find('omniroute',chatRow.id)?.contextWindow).not.toBe(16384);
      if(removal==='source clear'){
        expect(registry.getProviderWebSearch('omniroute')).toBeUndefined();
        expect(discoveryCallback(registry)).toBeUndefined();
      }
    });
  },10000);
}

function discoveryCallback(registry:ModelRegistry,provider='omniroute'){
  const {snapshot,unsubscribe}=registry.subscribeMirror(()=>{});
  unsubscribe();
  for(const change of [...snapshot.changes].reverse()){
    if(change.kind==='register' && change.name===provider && change.config.fetchDynamicModels)return change.config.fetchDynamicModels;
  }
}

function trackDiscoveryManagers(registry:ModelRegistry){
  const refresh=registry.refreshDiscoverableProviders,managers:Promise<void>[]=[];
  registry.refreshDiscoverableProviders=(ids,strategy)=>{
    const manager=refresh.call(registry,ids,strategy);
    managers.push(manager);
    return manager;
  };
  return {managers,async settle(...operations:(Promise<unknown>|undefined)[]){
    try{
      const lifecycle=await Promise.allSettled(operations);
      const host=await Promise.allSettled(managers);
      for(const result of [...lifecycle,...host])if(result.status==='rejected')throw result.reason;
    }finally{registry.refreshDiscoverableProviders=refresh;}
  }};
}

function settledCatalogSnapshot(window:number,lastGood:boolean){
  const snapshot=freshSnapshot(window);
  if(lastGood)snapshot.status=expect.stringMatching(/catalog freshness: last-good/i);
  return snapshot;
}

for(const route of ['manual','picker','warm startup'] as const){
for(const live of route==='warm startup'?['confirmed'] as const:
  ['confirmed','last-good','rotated again','unreadable','in flight',
    ...(route==='manual'?['warm during confirmation','same-key refresh during confirmation'] as const:[])] as const){
test(`[AUD-007] an older credential lookup cannot dispatch or falsely publish a newer ${route} catalog (${live})`,async()=>{
  await withNativeRegistry(async(registry,bind)=>{
    const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
    const getEntered=Promise.withResolvers<void>(),getRelease=Promise.withResolvers<void>();
    const confirmationEntered=Promise.withResolvers<void>(),confirmationRelease=Promise.withResolvers<void>();
    const calls:string[]=[];
    const warm=route==='warm startup',lastGood=live==='last-good',inFlight=live==='in flight';
    const warmDuringConfirmation=live==='warm during confirmation';
    const refreshedDuringConfirmation=live==='same-key refresh during confirmation';
    const window=warm?8192:32768;
    let measuring=false;
    const original=await bind('slow-auth-parent',{},async(url,init)=>{
      if(new URL(String(url)).pathname==='/v1/models/health')return Response.json({data:[]});
      if(!measuring)return Response.json({data:[{...chatRow,context_length:8192}]});
      const bearer=new Headers(init?.headers).get('authorization')??'';
      calls.push(bearer);
      if(inFlight){getEntered.resolve();await getRelease.promise;}
      const context_length=bearer==='Bearer fixture-new'?(refreshedDuringConfirmation && calls.length>1?65536:32768):16384;
      return Response.json({data:[{...chatRow,context_length}]},
        lastGood?{headers:{'X-OmniRoute-Catalog':'last-good'}}:undefined);
    });
    const newer=await bind('new-auth-child',{},undefined,'sub',undefined,{reuseSource:true,deferStart:warm});
    const follower=warmDuringConfirmation?
      await bind('warm-auth-child',{},undefined,'sub',undefined,{reuseSource:true,deferStart:true}):undefined;
    const source=discoveryCallback(registry);
    let key=warm?'fixture-intermediate':'fixture-old';
    let unreadable=false,holdConfirmation=false;
    const rawAuthError='private resolver failure fixture';
    registry.authStorage.keys.setResolver(async config=>{
      if(config!=='fixture-key')return config;
      if(unreadable)throw new Error(rawAuthError);
      if(holdConfirmation){
        holdConfirmation=false;
        confirmationEntered.resolve();
        await confirmationRelease.promise;
      }
      const resolved=key;
      if(resolved==='fixture-old'||resolved==='fixture-intermediate'){entered.resolve();await release.promise;}
      return resolved;
    });
    measuring=true;
    const {managers,settle}=trackDiscoveryManagers(registry);
    const old=original.command('status refresh');
    let current:Promise<unknown>|undefined;
    let takeover:Promise<string>|undefined;
    let attached:Promise<void>|undefined;
    try{
      await waitForDiscovery(entered.promise,old);
      key=warm?'fixture-key':'fixture-new';
      const next=managers.length;
      current=route==='picker'?registry.refreshProvider('omniroute','online',{refreshCommandCredentials:true}):
        warm?newer.start():newer.command('status refresh');
      if(inFlight){
        await waitForDiscovery(getEntered.promise,current);
        release.resolve();
        await old;
        await new Promise<void>(resolve=>setImmediate(resolve));
        getRelease.resolve();
      }
      await current;
      if(route!=='picker')await managers[next];
      expect(registry.find('omniroute',chatRow.id)?.contextWindow).toBe(window);
      expect(registry.getProviderDiscoveryState('omniroute')).toMatchObject({status:'ok',stale:false,source:'provider'});
      if(follower || refreshedDuringConfirmation){
        const olderManager=managers[0];
        if(!olderManager)throw new Error('Older discovery did not reach the host manager');
        holdConfirmation=true;
        release.resolve();
        await waitForDiscovery(confirmationEntered.promise,olderManager);
        const next=managers.length;
        if(follower){
          attached=follower.start().then(()=>{
            const manager=managers[next];
            if(!manager)throw new Error('Warm discovery did not reach the host manager');
            return manager;
          });
          await waitForDiscovery(attached,olderManager);
        }else{
          takeover=newer.command('status refresh');
          await takeover;
          await managers[next];
          expect(registry.find('omniroute',chatRow.id)?.contextWindow).toBe(65536);
        }
      }
      if(live==='rotated again')key='fixture-third';
      if(live==='unreadable')unreadable=true;
    }finally{
      release.resolve();getRelease.resolve();confirmationRelease.resolve();
      await settle(old,current,attached,takeover);
    }
    expect(calls).toEqual(warm?[]:refreshedDuringConfirmation?['Bearer fixture-new','Bearer fixture-new']:['Bearer fixture-new']);
    if(refreshedDuringConfirmation){
      expect(await pickerSnapshot(registry,original)).toMatchObject(freshSnapshot(65536));
    }else if(live==='confirmed' || warmDuringConfirmation || lastGood || inFlight){
      expect(await pickerSnapshot(registry,original)).toMatchObject(settledCatalogSnapshot(window,lastGood));
    }else{
      const state=registry.getProviderDiscoveryState('omniroute');
      expect(state).not.toMatchObject({status:'ok',stale:false});
      expect(`${await old} ${JSON.stringify(state)}`).not.toContain(rawAuthError);
    }
    expect(discoveryCallback(registry)).toBe(source);
  });
},10000);
}
}

for(const winner of ['manual refresh','second F5'] as const){
test(`[REV-06] an older manager following a held F5 lands the newer same-key ${winner}`,async()=>{
  await withNativeRegistry(async(registry,bind)=>{
    const lookup=Promise.withResolvers<void>(),releaseKey=Promise.withResolvers<void>();
    const get=Promise.withResolvers<void>(),releaseGet=Promise.withResolvers<void>();
    const calls:string[]=[];
    let measuring=false,holdKey=true;
    const parent=await bind('picker-handoff-parent',{},async(url,init)=>{
      if(new URL(String(url)).pathname==='/v1/models/health')return Response.json({data:[]});
      if(!measuring)return Response.json({data:[{...chatRow,context_length:8192}]});
      calls.push(new Headers(init?.headers).get('authorization')??'');
      const first=calls.length===1;
      if(first){get.resolve();await releaseGet.promise;}
      return Response.json({data:[{...chatRow,context_length:first?16384:65536}]});
    });
    registry.authStorage.keys.setResolver(async config=>{
      if(config==='fixture-key' && holdKey){
        holdKey=false;lookup.resolve();await releaseKey.promise;
        return 'fixture-old';
      }
      return config;
    });
    const {settle}=trackDiscoveryManagers(registry);
    const f5=()=>registry.refreshProvider('omniroute','online',{refreshCommandCredentials:true});
    measuring=true;
    const old=parent.command('status refresh');
    let firstPicker:Promise<void>|undefined,takeover:Promise<unknown>|undefined;
    try{
      await waitForDiscovery(lookup.promise,old);
      firstPicker=f5();
      await waitForDiscovery(get.promise,firstPicker);
      releaseKey.resolve();
      await old;
      // Let the superseded host callback reach the held picker's rows.
      await new Promise<void>(resolve=>setImmediate(resolve));
      takeover=winner==='second F5'?f5():parent.command('status refresh');
      await takeover;
      expect(registry.find('omniroute',chatRow.id)?.contextWindow).toBe(65536);
    }finally{
      releaseKey.resolve();releaseGet.resolve();
      await settle(old,firstPicker,takeover);
    }
    expect(calls).toEqual(['Bearer fixture-key','Bearer fixture-key']);
    expect(await pickerSnapshot(registry,parent)).toMatchObject(freshSnapshot(65536));
  });
},10000);
}

for(const action of ['no-log off','no-log on','private on'] as const){
test(`[REV-10] a late manager preserves the latest catalog after ${action} during independent confirmation`,async()=>{
  await withNativeRegistry(async(registry,bind)=>{
    const lookup=Promise.withResolvers<void>(),releaseLookup=Promise.withResolvers<void>();
    const confirming=Promise.withResolvers<void>(),releaseConfirmation=Promise.withResolvers<void>();
    let measuring=false,gets=0,holdLookup=true,holdConfirmation=false;
    const parent=await bind('revision-parent',{},async url=>{
      if(new URL(String(url)).pathname==='/v1/models/health')return Response.json({data:[]});
      const context_length=measuring?(++gets===1?32768:65536):8192;
      return Response.json({data:[{...chatRow,context_length}]});
    });
    registry.authStorage.keys.setResolver(async config=>{
      if(config!=='fixture-key')return config;
      if(holdLookup){holdLookup=false;lookup.resolve();await releaseLookup.promise;}
      else if(holdConfirmation){holdConfirmation=false;confirming.resolve();await releaseConfirmation.promise;}
      return config;
    });
    const {managers,settle}=trackDiscoveryManagers(registry);
    measuring=true;
    const late=parent.periodic();
    try{
      await waitForDiscovery(lookup.promise,late);
      const manager=managers[0];
      if(!manager)throw new Error('Periodic refresh did not reach the host manager');
      await registry.refreshProvider('omniroute','online',{refreshCommandCredentials:true});
      expect(registry.find('omniroute',chatRow.id)?.contextWindow).toBe(32768);
      holdConfirmation=true;
      releaseLookup.resolve();
      await waitForDiscovery(confirming.promise,manager);
      await late;
      const report=await parent.command('setup controls',action);
      expect(JSON.parse(report)).toMatchObject({noLog:action!=='no-log off',private:action==='private on'});
      expect(registry.find('omniroute',chatRow.id)?.contextWindow).toBe(65536);
    }finally{
      releaseLookup.resolve();releaseConfirmation.resolve();
      await settle(late);
    }
    expect(gets).toBe(2);
    expect(await pickerSnapshot(registry,parent)).toMatchObject(freshSnapshot(65536));
  });
},10000);
}

for(const change of ['equal clone','different timestamp','different rows','new timeout'] as const){
  test(`a concurrent mirror republishes a stale primary cache during a live GET: ${change}`,async()=>{
    await withNativeRegistry(async(registry,bind)=>{
      const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
      let gets=0;
      const parent=await bind('mirror-owner',{},async input=>{
        expect(new URL(String(input)).pathname).toBe('/v1/models');
        if(++gets===2){entered.resolve();await release.promise;}
        return Response.json({data:[{...chatRow,context_length:gets===1?8192:32768}]});
      });
      const read=registry.getProviderDiscoveryState,initial=read.call(registry,'omniroute')!;
      let mirrored={...initial,status:'cached',source:'cache',stale:true} as typeof initial;
      registry.getProviderDiscoveryState=id=>{
        const actual=read.call(registry,id);
        return id==='omniroute' && actual===initial?mirrored:actual;
      };
      const refresh=parent.command('status refresh');
      try{
        await waitForDiscovery(entered.promise,refresh);
        // An unrelated judge's refresh can deliver an entire structured-cloned state array.
        mirrored=structuredClone(mirrored);
        if(change==='different timestamp')mirrored={...mirrored,fetchedAt:(initial.fetchedAt??0)+1};
        if(change==='different rows')mirrored={...mirrored,models:['other-model']};
        if(change==='new timeout')mirrored={...mirrored,error:'model discovery timed out after 15000ms'};
      }finally{
        release.resolve();
        try{await refresh;}finally{registry.getProviderDiscoveryState=read;}
      }
      const estimate=await parent.command('context count',`--model ${chatRow.id} --reserve 0 -- Hello world!`);
      if(change==='equal clone'){
        expect(registry.find('omniroute',chatRow.id)?.contextWindow).toBe(32768);
        expect(JSON.parse(estimate).rows[0].cells.slice(0,3)).toEqual([chatRow.id,'OMP estimate','3']);
      }else{
        expect(registry.find('omniroute',chatRow.id)?.contextWindow).toBe(8192);
        expect(estimate).toContain('Refresh the live catalog');
      }
      expect(gets).toBe(2);
    });
  },10000);
}

for(const [failing,landing] of [[false,undefined],[true,undefined],[false,'retired'],[true,'retired'],[false,'timeout']] as const){
test(landing?`[REV-10-R2] a ${landing} fallback lands during the newer controls GET (prior GET ${failing?'fails':'succeeds'})`:
  `[REV-10-R1] an issued ${failing?'failing':'successful'} GET settles while peer controls resolve credentials`,async()=>{
  await withNativeRegistry(async(registry,bind)=>{
    const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
    const key=Promise.withResolvers<void>(),permit=Promise.withResolvers<void>();
    const nextGet=Promise.withResolvers<void>(),nextReply=Promise.withResolvers<void>();
    const settings={OMNIROUTE_CATALOG_ALERTS:'false'};
    let measuring=false,holdKey=false,gets=0;
    const a=await bind('issued-refresh',settings,async(url,init)=>{
      const path=new URL(String(url)).pathname;
      if(path==='/v1/models/health')return Response.json({data:[]});
      if(path!=='/v1/models' || init?.method!=='GET')throw new Error('Unexpected discovery request');
      const attempt=measuring?++gets:0;
      if(attempt===1){
        entered.resolve();await release.promise;
        if(failing)throw new Error('Fixture obsolete GET failed');
      }
      if(attempt===2 && landing){nextGet.resolve();await nextReply.promise;}
      return Response.json({data:[{...chatRow,context_length:attempt===1?16384:attempt?32768:8192}]});
    },'main',undefined,{ui:true});
    const b=await bind('pending-controls',settings,undefined,'main',undefined,{ui:true,reuseSource:true});
    registry.authStorage.keys.setResolver(async value=>{
      if(value==='fixture-key' && holdKey){holdKey=false;key.resolve();await permit.promise;}
      return value;
    });
    const read=registry.getProviderDiscoveryState;
    const before=read.call(registry,'omniroute');
    const {managers,settle}=trackDiscoveryManagers(registry);
    let change:Promise<string>|undefined;
    measuring=true;const old=a.command('status refresh');
    const bogusError=/OMP did not accept|refresh failed|discovery failed|catalog freshness: stale/i;
    try{
      await waitForDiscovery(entered.promise,old);
      holdKey=true;change=b.command('setup controls','no-log on');
      await waitForDiscovery(key.promise,change);
      release.resolve();await old;
      expect(gets).toBe(1);
      if(!failing)expect(await a.command('status')).not.toMatch(bogusError);
      if(landing){
        // The lifecycle caller can finish before the SDK manager lands its fallback.
        await managers[0]!;
        expect(before).toMatchObject({status:'ok',stale:false,source:'provider'});
        const fallback=read.call(registry,'omniroute');
        if(!fallback)throw new Error('Missing old manager fallback');
        expect([fallback.status,fallback.stale,fallback.source,fallback.models]).toEqual(['cached',true,'cache',[chatRow.id]]);
        expect(typeof fallback.error).toBe('string');
        // Delay only the observation of the real receipt until the newer GET is on the wire.
        registry.getProviderDiscoveryState=id=>id==='omniroute'?before:read.call(registry,id);
        permit.resolve();
        await waitForDiscovery(nextGet.promise,change);
        registry.getProviderDiscoveryState=read;
        if(landing==='timeout'){
          const expired={...fallback,error:'model discovery timed out after 15000ms'};
          registry.getProviderDiscoveryState=id=>{
            const state=read.call(registry,id);
            return id==='omniroute' && state===fallback?expired:state;
          };
        }
        nextReply.resolve();
      }
      permit.resolve();
      const report=JSON.parse(await change);
      expect(report).toMatchObject({noLog:true});
      if(landing==='timeout')expect(report.warning).toMatch(/failed|superseded/i);
      else expect(report.warning??'').not.toMatch(/failed|superseded/i);
    }finally{
      registry.getProviderDiscoveryState=read;
      release.resolve();permit.resolve();nextReply.resolve();await settle(old,change);
    }
    expect(gets).toBe(2);
    const snapshot=await pickerSnapshot(registry,b);
    if(landing==='timeout'){
      expect(snapshot).toMatchObject({picker:8192,raw:8192,mapped:8192,discovery:{stale:true}});
    }else{
      expect(snapshot.status).not.toMatch(bogusError);
      expect(snapshot).toMatchObject(freshSnapshot(32768));
    }
  });
},10000);
}

for(const winner of ['manual','picker','tick'] as const){
test(`[REV-06/08] ${winner} replaces an authorized GET after credential rotation without publishing its fallback`,async()=>{
  await withNativeRegistry(async(registry,bind)=>{
    const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
    const prior=Array.from({length:420},(_,i)=>({
      ...chatRow,id:i?`fixture-extra-${i}`:chatRow.id,context_length:8192,
    }));
    const calls:string[]=[];
    let measuring=false,key='fixture-original',aborts=0;
    const parent=await bind('rotating-get-parent',{},async(url,init)=>{
      const path=new URL(String(url)).pathname;
      if(path==='/v1/models/health')return Response.json({data:[]});
      if(path!=='/v1/models' || init?.method!=='GET')throw new Error('Unexpected discovery request');
      if(!measuring)return Response.json({data:prior});
      const bearer=new Headers(init.headers).get('authorization')??'';
      calls.push(bearer);
      if(bearer==='Bearer fixture-original'){
        const abort=()=>{aborts++;};
        init.signal?.addEventListener('abort',abort,{once:true});
        try{entered.resolve();await release.promise;}
        finally{init.signal?.removeEventListener('abort',abort);}
        return Response.json({data:[{...chatRow,context_length:16384}]});
      }
      if(bearer!=='Bearer fixture-current')return new Response(null,{status:401});
      return Response.json({data:[{...chatRow,context_length:32768}]});
    });
    const child=await bind('rotating-get-child',{},undefined,'sub',undefined,{reuseSource:true});
    expect(registry.getProviderModels('omniroute')).toHaveLength(420);
    registry.authStorage.keys.setResolver(async config=>config==='fixture-key'?key:config);
    const invalidPublications:unknown[]=[];
    const observe=()=>{
      const state=registry.getProviderDiscoveryState('omniroute');
      const window=registry.find('omniroute',chatRow.id)?.contextWindow;
      const count=registry.getProviderModels('omniroute').length;
      if(!state || state.stale || state.error || !(window===8192 && count===420 || window===32768 && count===1)){
        invalidPublications.push({status:state?.status,stale:state?.stale,error:state?.error,window,count});
      }
    };
    // Observe actual publications, even when a later manager would cover up a fallback.
    const {unsubscribe}=registry.subscribeMirror(({discovery})=>{if(discovery)observe();});
    const {managers,settle}=trackDiscoveryManagers(registry);
    measuring=true;
    const old=parent.command('status refresh');
    let takeover:Promise<unknown>|undefined;
    try{
      await Promise.race([entered.promise,old.then(()=>{throw new Error('Original GET did not reach the gate');})]);
      const oldManager=managers[0];
      if(!oldManager)throw new Error('Original GET did not reach the host manager');
      void oldManager.then(observe,()=>{});
      key='fixture-current';
      takeover=winner==='picker'?registry.refreshProvider('omniroute','online',{refreshCommandCredentials:true}):
        winner==='tick'?parent.periodic():child.command('status refresh');
      await takeover;
    }finally{
      release.resolve();
      try{await settle(old,takeover);}finally{unsubscribe();}
    }
    expect(calls).toEqual(['Bearer fixture-original','Bearer fixture-current']);
    expect(aborts).toBe(1);
    expect(invalidPublications).toEqual([]);
    expect(registry.getProviderModels('omniroute').map(row=>row.id)).toEqual([chatRow.id]);
    const snapshot=await pickerSnapshot(registry,parent);
    expect(snapshot).toMatchObject(freshSnapshot(32768));
    expect(snapshot.discovery?.error).toBeUndefined();
  });
},10000);
}

for(const kind of ['manual','periodic'] as const){
test(`[REV-07] a warm child does not satisfy a pending same-key ${kind} refresh`,async()=>{
  await withNativeRegistry(async(registry,bind)=>{
    const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
    let measuring=false,holdKey=true,gets=0;
    const parent=await bind('warm-refresh-parent',{},async url=>{
      if(new URL(String(url)).pathname==='/v1/models/health')return Response.json({data:[]});
      if(measuring)gets++;
      return Response.json({data:[{...chatRow,context_length:measuring?32768:8192}]});
    });
    const child=await bind('warm-refresh-child',{},undefined,'sub',undefined,{reuseSource:true,deferStart:true});
    registry.authStorage.keys.setResolver(async config=>{
      if(config==='fixture-key' && holdKey){holdKey=false;entered.resolve();await release.promise;}
      return config;
    });
    const {managers,settle}=trackDiscoveryManagers(registry);
    measuring=true;
    const pending=kind==='manual'?parent.command('status refresh'):parent.periodic();
    let attached:Promise<void>|undefined;
    try{
      await waitForDiscovery(entered.promise,pending);
      const next=managers.length;
      attached=child.start();
      await attached;
      await managers[next];
      expect(gets).toBe(0);
      expect(registry.find('omniroute',chatRow.id)?.contextWindow).toBe(8192);
    }finally{
      release.resolve();
      await settle(pending,attached);
    }
    expect(gets).toBe(1);
    expect(await pickerSnapshot(registry,parent)).toMatchObject(freshSnapshot(32768));
  });
},10000);
}

for(const [kind,authority,age,secondWarm] of [
  ['manual','current',undefined],['manual','previous',undefined],
  ['manual','third',undefined],['manual','unreadable',undefined],
  ['manual','current',29999],['manual','current',30000],['manual','third',30000],
  ['periodic','current',29999],['periodic','current',30000],['periodic','third',30000],
  ['manual','current',30000,true],
] as const){
test(age===undefined?`[REV-07] a warm startup leaves a pending changed-key manual refresh subject to ${authority} authority`:
  `[REV-12] pending ${kind} refresh honors ${authority} authority at ${age}ms${secondWarm?' after a second warm claim':''}`,async()=>{
  const realNow=Date.now;
  let now=realNow();
  const run:Parameters<typeof withNativeRegistry>[0]=async(registry,bind)=>{
    const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
    const proof=secondWarm?{entered:Promise.withResolvers<void>(),release:Promise.withResolvers<void>()}:undefined;
    const calls:boolean[]=[];
    let measuring=false,holdKey=true,holdProof=false;
    let currentKey:string|undefined='fixture-key';
    const settings:Record<string,string>=age===undefined?{}:{OMNIROUTE_REFRESH_MS:'30000'};
    const parent=await bind('warm-rotation-parent',settings,async(url,init)=>{
      if(new URL(String(url)).pathname==='/v1/models/health')return Response.json({data:[]});
      const changed=new Headers(init?.headers).get('authorization')==='Bearer fixture-current';
      if(measuring)calls.push(changed);
      return Response.json({data:[{...chatRow,context_length:changed?32768:8192}]});
    });
    const child=await bind('warm-rotation-child',settings,undefined,'sub',undefined,{reuseSource:true,deferStart:true});
    const follower=proof?await bind('warm-rotation-follower',settings,undefined,'sub',undefined,{reuseSource:true,deferStart:true}):undefined;
    registry.authStorage.keys.setResolver(async config=>{
      if(config!=='fixture-key')return config;
      if(holdKey){holdKey=false;entered.resolve();await release.promise;return 'fixture-current';}
      if(holdProof && proof){holdProof=false;proof.entered.resolve();await proof.release.promise;}
      if(!currentKey)throw new Error('Fixture auth unavailable');
      return currentKey;
    });
    const {managers,settle}=trackDiscoveryManagers(registry);
    if(age!==undefined)now+=29995;
    measuring=true;
    const pending=kind==='manual'?parent.command('status refresh'):parent.periodic();
    let attached:Promise<void>|undefined;
    const startWarm=async(session:BoundSession)=>{
      const next=managers.length;
      await session.start();
      const warmManager=managers[next];
      if(!warmManager)throw new Error('Warm startup did not reach the host manager');
      await warmManager;
      expect(calls).toEqual([]);
      expect(registry.find('omniroute',chatRow.id)?.contextWindow).toBe(8192);
    };
    try{
      await waitForDiscovery(entered.promise,pending);
      attached=startWarm(child);
      await attached;
      if(follower && proof){
        const original=managers[0];
        if(!original)throw new Error('Pending refresh did not reach the host manager');
        holdProof=true;release.resolve();
        await waitForDiscovery(proof.entered.promise,original);
        attached=startWarm(follower);
        await attached;
      }
      if(age!==undefined)now+=age-29995;
      currentKey=authority==='current'?'fixture-current':authority==='previous'?'fixture-key':
        authority==='third'?'fixture-third':undefined;
    }finally{
      release.resolve();
      proof?.release.resolve();
      await settle(pending,attached);
    }
    expect(calls).toEqual(authority==='current'?[true]:[]);
    if(authority==='current' || authority==='previous'){
      expect(await pickerSnapshot(registry,parent)).toMatchObject(freshSnapshot(authority==='current'?32768:8192));
    }else{
      expect(registry.find('omniroute',chatRow.id)?.contextWindow).toBe(8192);
      expect(registry.getProviderDiscoveryState('omniroute')).toMatchObject({stale:true});
    }
  };
  try{
    if(age!==undefined)Date.now=()=>now;
    await withNativeRegistry(run);
  }finally{Date.now=realNow;}
},10000);
}

for(const order of ['older first','newer first'] as const){
test(`[AUD-007] overlapping refreshes preserve the newer credential (${order})`,async()=>{
  await withNativeRegistry(async(registry,bind)=>{
    const entered=[Promise.withResolvers<void>(),Promise.withResolvers<void>()];
    const release=[Promise.withResolvers<void>(),Promise.withResolvers<void>()];
    const calls:string[]=[];
    let measuring=false,lookup=0,key='fixture-old';
    const parent=await bind('overlap-auth-parent',{},async(url,init)=>{
      if(new URL(String(url)).pathname==='/v1/models/health')return Response.json({data:[]});
      let context_length=8192;
      if(measuring){
        const bearer=new Headers(init?.headers).get('authorization')??'';
        calls.push(bearer);
        context_length=bearer==='Bearer fixture-new'?32768:16384;
      }
      return Response.json({data:[{...chatRow,context_length}]});
    });
    const child=await bind('overlap-auth-child',{},undefined,'sub',undefined,{reuseSource:true});
    registry.authStorage.keys.setResolver(async config=>{
      if(config!=='fixture-key')return config;
      const resolved=key,index=lookup++;
      if(index<2){entered[index]!.resolve();await release[index]!.promise;}
      return resolved;
    });
    const {managers,settle}=trackDiscoveryManagers(registry);
    measuring=true;
    const older=parent.command('status refresh');
    let newer:Promise<string>|undefined;
    try{
      await waitForDiscovery(entered[0]!.promise,older);
      key='fixture-new';
      newer=child.command('status refresh');
      await waitForDiscovery(entered[1]!.promise,newer);
      const first=order==='older first'?0:1;
      release[first]!.resolve();
      await Promise.all([first===0?older:newer,managers[first]]);
    }finally{
      for(const gate of release)gate.resolve();
      await settle(older,newer);
    }
    expect(calls).toEqual(order==='older first'?['Bearer fixture-old','Bearer fixture-new']:['Bearer fixture-new']);
    expect(await pickerSnapshot(registry,parent)).toMatchObject(freshSnapshot(32768));
  });
},10000);
}

test('[AUD-007] an explicit refresh reaches the replacement source while the old source is pending',async()=>{
  await withNativeRegistry(async(registry,bind)=>{
    const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
    let hold=false,replacementGets=0;
    const parent=await bind('replace-source-parent',{},async()=>{
      if(!hold)return nativeCatalog();
      entered.resolve();await release.promise;
      return Response.json({data:[{...chatRow,context_length:16384}]});
    });
    const oldSource=discoveryCallback(registry);
    hold=true;
    const old=parent.command('status refresh');
    let replacement:Promise<string>|undefined;
    try{
      await waitForDiscovery(entered.promise,old);
      await bind('replacement-source',{},async()=>{
        replacementGets++;
        return Response.json({data:[{...chatRow,context_length:32768}]});
      },'sub',undefined,{deferStart:true});
      expect(discoveryCallback(registry)).not.toBe(oldSource);
      replacement=parent.command('status refresh');
    }finally{
      release.resolve();
      await Promise.all([old,replacement]);
    }
    expect(replacementGets).toBe(1);
    expect(registry.find('omniroute',chatRow.id)?.contextWindow).toBe(32768);
  });
},10000);

for(const [winner,lastGood] of [['picker',false],['periodic',true],['picker',true]] as const){
test(`[AUD-007] a startup follower shares the ${winner} ${lastGood?'last-good':'fresh'} result`,async()=>{
  await withNativeRegistry(async(registry,bind)=>{
    const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
    const lookedUp=Promise.withResolvers<void>();
    const settings={OMNIROUTE_TIMEOUT_MS:'3000'};
    let measuring=false,retrying=false,requests=0;
    const parent=await bind('handoff-parent',settings,async(url)=>{
      if(new URL(String(url)).pathname==='/v1/models/health')return Response.json({data:[]});
      if(!measuring)return Response.json({data:[{...chatRow,context_length:8192}]});
      const request=++requests;
      if(request===1){entered.resolve();await release.promise;}
      const context_length=retrying?65536:winner==='picker' && request===1?16384:32768;
      return Response.json({data:[{...chatRow,context_length}]},lastGood && !retrying
        ?{headers:{'X-OmniRoute-Catalog':winner==='picker'?'last-good':'stale'}}:undefined);
    });
    const child=await bind('handoff-child',settings,undefined,'sub',undefined,{reuseSource:true,deferStart:true});
    const {managers,settle}=trackDiscoveryManagers(registry);
    let observed:ReturnType<ModelRegistry['getProviderDiscoveryState']>|undefined;
    measuring=true;
    const automatic=parent.periodic();
    let follower:Promise<void>|undefined;
    try{
      await waitForDiscovery(entered.promise,automatic);
      const next=managers.length;
      registry.authStorage.keys.setResolver(async config=>{
        if(config==='fixture-key')lookedUp.resolve();
        return config;
      });
      follower=child.start();
      await waitForDiscovery(lookedUp.promise,follower);
      let followerSettled=false;
      const joined=managers[next];
      expect(joined).toBeDefined();
      void joined!.then(()=>{
        followerSettled=true;
        observed=registry.getProviderDiscoveryState('omniroute');
      },()=>{followerSettled=true;});
      // Drain the resolver continuations; the actual follower manager must
      // still be waiting, with no GET of its own before the held GET settles.
      await new Promise<void>(resolve=>setImmediate(resolve));
      expect(followerSettled).toBe(false);
      expect(requests).toBe(1);
      if(winner==='picker')await registry.refreshProvider('omniroute','online',{refreshCommandCredentials:true});
    }finally{
      release.resolve();
      await settle(automatic,follower);
    }
    const joinedGets=winner==='picker'?2:1;
    expect(requests).toBe(joinedGets);
    expect(observed).toMatchObject({status:'ok',stale:false});
    expect(await pickerSnapshot(registry,parent)).toMatchObject(settledCatalogSnapshot(32768,lastGood));
    if(lastGood){
      retrying=true;
      const retry=await bind('handoff-after-fallback',settings,undefined,'sub',undefined,{reuseSource:true,deferStart:true});
      await trackDiscoveryManagers(registry).settle(retry.start());
      expect(requests).toBe(joinedGets+1);
      expect(await pickerSnapshot(registry,parent)).toMatchObject(freshSnapshot(65536));
    }
  });
},10000);
}

test('[AUD-007] a surviving child takes over periodic discovery after its parent detaches',async()=>{
  await withNativeRegistry(async(registry,bind)=>{
    let requests=0,window=8192;
    const discover=async()=>{
      requests++;
      return Response.json({data:[{...chatRow,context_length:window}]});
    };
    const parent=await bind('timer-parent',{},discover);
    const child=await bind('timer-child',{},discover,'sub',undefined,{reuseSource:true});
    const source=discoveryCallback(registry);
    const before=requests;
    await parent.shutdown();
    expect([parent.intervalActive,child.intervalActive]).toEqual([false,true]);
    window=32768;
    await child.periodic();
    expect(requests-before).toBe(1);
    expect(registry.find('omniroute',chatRow.id)?.contextWindow).toBe(32768);
    expect(discoveryCallback(registry)).not.toBe(source);
    await child.shutdown();
    expect(child.intervalActive).toBe(false);
  });
},10000);

for(const scenario of ['no-log off','no-log on','offline host restore','picker then offline','warm child then offline','active child then offline','pending peer GET','selection auth succeeds','selection auth rejects'] as const){
test(`[REV-11] queued metadata rebind: ${scenario}`,async()=>{
  await withNativeRegistry(async(registry,bind,root)=>{
    const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
    const selecting=scenario==='selection auth succeeds'||scenario==='selection auth rejects';
    const warm=scenario==='warm child then offline',active=scenario==='active child then offline';
    const offline=warm||active||scenario==='picker then offline'||scenario==='offline host restore';
    let context_length=8192,gets=0,idle=true;
    const writes:Model['contextWindow'][]=[];
    const discover:DiscoveryFetch=async url=>{
      if(new URL(String(url)).pathname==='/v1/models/health')return Response.json({data:[]});
      gets++;
      const requested=context_length;
      if((active||scenario==='pending peer GET') && requested===32768){entered.resolve();await release.promise;}
      return Response.json({data:[{...chatRow,context_length:requested}]});
    };
    const a=await bind('controls-peer',{},discover,'main',undefined,{ui:true});
    const manager=SessionManager.inMemory(root);
    let selected:Model|undefined;
    const b=await bind(manager.getSessionId(),{},discover,'main',{
      sessionManager:manager,current:()=>selected,
      setModel:async row=>{
        writes.push(row.contextWindow);
        if(selecting && writes.length===1){
          entered.resolve();await release.promise;
          if(scenario==='selection auth rejects')return false;
        }
        selected=row;return true;
      },
    },{reuseSource:true,ui:true,isIdle:()=>idle});
    selected=registry.find('omniroute',chatRow.id);
    expect(selected?.contextWindow).toBe(8192);
    const startup=active?await bind('active-child',{},undefined,'sub',undefined,
      {reuseSource:true,deferStart:true}):undefined;
    const before=gets,{managers,settle}=trackDiscoveryManagers(registry);
    let tick:Promise<unknown>|undefined,change:Promise<unknown>|undefined;
    let poll:Promise<void>|undefined,follower:Promise<void>|undefined;
    const realNow=Date.now;let now=realNow();
    try{
      if(warm)Date.now=()=>now;
      // Give the two managers distinct host receipts even in the same real millisecond.
      else if(active)Date.now=()=>++now;
      idle=false;
      context_length=16384;
      tick=(b.intervalActive?b:a).periodic();
      await tick;
      await Promise.all(managers);
      expect(registry.find('omniroute',chatRow.id)?.contextWindow).toBe(16384);
      const first=registry.getProviderDiscoveryState('omniroute');
      expect(await b.command('status')).toMatch(/waiting for the session to become idle/i);
      if(selecting){
        idle=true;poll=b.runTimeouts();
        await waitForDiscovery(entered.promise,poll);
      }
      const expectedWindow=warm?16384:32768;
      context_length=32768;
      if(startup){
        change=a.command('status refresh');
        await waitForDiscovery(entered.promise,change);
        const next=managers.length,lookedUp=Promise.withResolvers<void>();
        registry.authStorage.keys.setResolver(async config=>{
          if(config==='fixture-key')lookedUp.resolve();
          return config;
        });
        follower=startup.start();
        await waitForDiscovery(lookedUp.promise,follower);
        const joined=managers[next];
        if(!joined)throw new Error('Startup did not reach the host manager');
        expect(await Promise.race([joined.then(()=>true),
          new Promise<false>(resolve=>setImmediate(()=>resolve(false)))])).toBe(false);
        expect(gets-before).toBe(2);
        release.resolve();
      }else if(warm){
        now+=100;
        change=bind('warm-child',{},undefined,'sub',undefined,{reuseSource:true});
      }else if(scenario==='picker then offline')change=registry.refreshDiscoverableProviders(['omniroute'],'online');
      else change=a.command('setup controls',scenario==='no-log off'?'no-log off':'no-log on');
      if(scenario==='pending peer GET'){
        await waitForDiscovery(entered.promise,change);
        idle=true;poll=b.runTimeouts();
        await new Promise<void>(resolve=>setImmediate(resolve));
        expect(writes).toEqual([]);
        release.resolve();
      }
      await change;
      await follower;
      await Promise.all(managers);
      expect(await pickerSnapshot(registry,a)).toMatchObject(freshSnapshot(expectedWindow));
      if(offline){
        const fetchedAt=registry.getProviderDiscoveryState('omniroute')?.fetchedAt;
        expect(fetchedAt).toEqual(expect.any(Number));
        if(warm){expect(first?.fetchedAt).toEqual(expect.any(Number));expect(fetchedAt).not.toBe(first?.fetchedAt);}
        await registry.refreshDiscoverableProviders(['omniroute'],'offline');
        expect(registry.getProviderDiscoveryState('omniroute')).toMatchObject({source:'cache',status:'cached',stale:false,fetchedAt});
        expect(registry.find('omniroute',chatRow.id)?.contextWindow).toBe(expectedWindow);
        expect(writes).toEqual([]);
        expect(b.selected?.contextWindow).toBe(8192);
      }
      release.resolve();
      await poll;
      idle=true;
      await b.runTimeouts();
      if(scenario==='selection auth rejects'){
        expect(writes).toEqual([16384]);
        expect(b.selected?.contextWindow).toBe(8192);
      }else{
        expect(writes).toEqual(selecting?[16384,32768]:[expectedWindow]);
        expect(b.selected).toEqual(registry.find('omniroute',chatRow.id));
      }
      expect(gets-before).toBe(warm?1:2);
      expect(await b.command('status')).not.toMatch(/waiting for the session to become idle/i);
    }finally{
      release.resolve();
      try{await settle(tick,change,follower,poll);}finally{if(warm||active)Date.now=realNow;}
    }
  });
},10000);
}

for(const action of ['sticky off','sticky on'] as const){
test(`[REV-13] each live UI receives one accurate controls report when the peer runs ${action}`,async()=>{
  await withNativeRegistry(async(registry,bind)=>{
    const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
    let measuring=false,gets=0;
    const settings={OMNIROUTE_CATALOG_ALERTS:'false'};
    const a=await bind('first-controls-ui',settings,async url=>{
      if(new URL(String(url)).pathname==='/v1/models/health')return Response.json({data:[]});
      if(measuring && ++gets===1){entered.resolve();await release.promise;}
      return Response.json({data:[{...chatRow,context_length:measuring?32768:8192}]});
    },'main',undefined,{ui:true});
    const b=await bind('second-controls-ui',settings,undefined,'main',undefined,{reuseSource:true,ui:true});
    const beforeA=a.notifications,beforeB=b.notifications,{settle}=trackDiscoveryManagers(registry);
    measuring=true;
    const first=a.command('setup controls','no-log on');
    let peer:Promise<string>|undefined;
    try{
      await waitForDiscovery(entered.promise,first);
      peer=b.command('setup controls',action);
      await peer;
    }finally{
      release.resolve();
      await settle(first,peer);
    }
    const changed=action==='sticky on',expected={noLog:true,stickySessions:changed};
    expect([a.notifications-beforeA,b.notifications-beforeB]).toEqual([1,1]);
    const own=JSON.parse(await first);
    expect(own).toMatchObject(expected);
    if(changed)expect(own.warning).toMatch(/superseded/i);
    expect(JSON.parse((await peer)??'')).toMatchObject(expected);
    expect(gets).toBe(2);
    expect(await pickerSnapshot(registry,a)).toMatchObject(freshSnapshot(32768));
  });
},10000);
}

for(const phase of ['GET','credentials'] as const){
test(`[REV-08] a shared tick updates both bindings with one catalog GET while manual ${phase} is pending`,async()=>{
  await withNativeRegistry(async(registry,bind,root)=>{
    const get=Promise.withResolvers<void>(),releaseGet=Promise.withResolvers<void>();
    const lookup=Promise.withResolvers<void>(),releaseKey=Promise.withResolvers<void>();
    const tickLookup=Promise.withResolvers<void>();
    let measuring=false,gets=0,aborts=0,keyReads=0;
    const discover:DiscoveryFetch=async(url,init)=>{
      if(new URL(String(url)).pathname==='/v1/models/health')return Response.json({data:[]});
      if(!measuring)return Response.json({data:[{...chatRow,context_length:8192}]});
      if(++gets===1){
        const signal=init?.signal,abort=()=>{aborts++;};
        signal?.addEventListener('abort',abort,{once:true});
        try{get.resolve();await releaseGet.promise;}
        finally{signal?.removeEventListener('abort',abort);}
      }
      return Response.json({data:[{...chatRow,context_length:32768}]});
    };
    const parentManager=SessionManager.inMemory(root),writes:Model['contextWindow'][]=[];
    let selected:Model|undefined;
    const parent=await bind(parentManager.getSessionId(),{},discover,'main',{
      sessionManager:parentManager,current:()=>selected,
      setModel:async next=>{writes.push(next.contextWindow);selected=next;return true;},
    },{ui:true});
    const source=discoveryCallback(registry);
    expect(source).toBeDefined();
    const initial=selected=registry.find('omniroute',chatRow.id);
    expect(initial?.contextWindow).toBe(8192);
    const childManager=SessionManager.inMemory(root);
    childManager.appendModelChange(`omniroute/${chatRow.id}`,'subagent:0-Explore');
    let childSelection=initial;
    const child=await bind(childManager.getSessionId(),{},undefined,'sub',{
      sessionManager:childManager,current:()=>childSelection,
      setModel:async next=>{childSelection=next;return true;},
    },{reuseSource:true,ui:true});
    registry.authStorage.keys.setResolver(async config=>{
      if(config!=='fixture-key')return config;
      const read=++keyReads;
      if(read===1 && phase==='credentials'){lookup.resolve();await releaseKey.promise;}
      if(read===2)tickLookup.resolve();
      return config;
    });
    const {managers,settle}=trackDiscoveryManagers(registry);
    measuring=true;
    const manual=parent.command('status refresh');
    let tick:Promise<unknown>|undefined;
    try{
      await waitForDiscovery(phase==='GET'?get.promise:lookup.promise,manual);
      const next=managers.length;
      tick=parent.periodic();
      await waitForDiscovery(tickLookup.promise,tick);
      if(phase==='credentials'){
        await waitForDiscovery(get.promise,tick);
        releaseGet.resolve();
        const manager=managers[next];
        if(!manager)throw new Error('Shared tick did not reach the host manager');
        await waitForDiscovery(manager,manual);
      }else{
        // Drain the tick's post-credential continuation with the manual GET held.
        await new Promise<void>(resolve=>setImmediate(resolve));
      }
    }finally{
      releaseGet.resolve();releaseKey.resolve();
      await settle(manual,tick);
    }
    expect(await manual).toMatch(phase==='GET'?/catalog freshness: unconfirmed/i:/refresh was superseded/i);
    expect(gets).toBe(1);
    expect(aborts).toBe(0);
    expect(writes).toEqual([32768]);
    expect(parent.selected?.contextWindow).toBe(32768);
    expect(await pickerSnapshot(registry,parent)).toMatchObject(freshSnapshot(32768));
    expect(child.selected).toBe(initial);
    expect(await child.command('status')).toMatch(/deferred to preserve the current role/i);
    expect(discoveryCallback(registry)).toBe(source);

    // A real registration drain still replaces the callback and permits fresh discovery.
    await bind(undefined,{},discover,'sub');
    await registry.refreshRuntimeProviders('offline');
    const replacement=discoveryCallback(registry);
    expect(replacement).toBeDefined();
    expect(replacement).not.toBe(source);
    await registry.refreshProvider('omniroute','online',{refreshCommandCredentials:true});
    expect(gets).toBe(2);
  });
},10000);
}

test('[AUD-007] one unchanged discovery source serves a parent and eight children',async()=>{
  await withNativeRegistry(async(registry,bind)=>{
    const realNow=Date.now;
    let now=realNow(),key='fixture-authority-a',contextWindow=8192,stale=false;
    let aborts=0;
    const authority:string[]=[];
    const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
    let hold=true;
    const discover:DiscoveryFetch=async(url,init)=>{
      if(init?.method!=='GET' || new URL(String(url)).pathname!=='/v1/models')throw new Error('Unexpected fixture request');
      authority.push(new Headers(init.headers).get('authorization')??'');
      const signal=init.signal,abort=()=>{aborts++;};
      signal?.addEventListener('abort',abort,{once:true});
      try{
        if(hold){entered.resolve();await release.promise;}
        return Response.json({data:[{...chatRow,context_length:contextWindow}]},{headers:{'X-OmniRoute-Catalog':stale?'stale':'fresh'}});
      }finally{signal?.removeEventListener('abort',abort);}
    };
    const settings={OMNIROUTE_REFRESH_MS:'30000',OMNIROUTE_TIMEOUT_MS:'3000'};
    const prepare=(id:string,kind:'main'|'sub',reuseSource=false,fetcher:DiscoveryFetch=discover)=>
      bind(id,settings,fetcher,kind,undefined,{reuseSource,deferStart:true});
    const bindings:BoundSession[]=[];
    const pending:Promise<unknown>[]=[];
    const start=(session:BoundSession)=>{const work=session.start();pending.push(work);return work;};
    const timers=()=>bindings.filter(session=>session.intervalActive).length;
    Date.now=()=>now;
    try{
      const parent=await prepare('discovery-parent','main');bindings.push(parent);
      registry.authStorage.keys.setResolver(async config=>config==='fixture-key'?key:config);
      // Request/session auth is deliberately stable; the OMP discovery callback sees the rotating key.
      registry.getApiKeyForProvider=async()=> 'fixture-request-key';
      const callback=discoveryCallback(registry);
      const children:BoundSession[]=[];
      for(let i=0;i<8;i++)children.push(await prepare(`discovery-child-${i}`,'sub',true));
      bindings.push(...children);

      const cold=start(parent);
      await waitForDiscovery(entered.promise,cold);
      expect(authority).toEqual(['Bearer fixture-authority-a']);
      const overlap=children.slice(0,4).map(start);
      await new Promise<void>(resolve=>setImmediate(resolve));
      hold=false;release.resolve();
      await Promise.all([cold,...overlap]);
      expect(authority).toHaveLength(1);
      for(const child of children.slice(4,7))await start(child);
      expect(authority).toHaveLength(1);

      key='fixture-authority-b';contextWindow=16384;
      await start(children[7]!);
      expect(authority.slice(1)).toEqual(['Bearer fixture-authority-b']);
      expect(registry.find('omniroute',chatRow.id)?.contextWindow).toBe(16384);
      expect(callback).toBeDefined();
      expect(discoveryCallback(registry)).toBe(callback);
      expect(timers()).toBe(1);

      now+=30_001;stale=true;
      await Promise.all(bindings.map(session=>session.periodic()));
      expect(authority.slice(2)).toEqual(['Bearer fixture-authority-b']);
      expect(await parent.command('status')).toContain('Catalog freshness: last-good');

      stale=false;contextWindow=32768;
      await parent.command('status refresh');
      expect(authority.slice(3)).toEqual(['Bearer fixture-authority-b']);
      expect(registry.find('omniroute',chatRow.id)?.contextWindow).toBe(32768);
      await children[7]!.shutdown();
      // A drain is a different authority even when it uses the same path, URL and key.
      const replacement=await prepare('discovery-child-7','sub',false,(url,init)=>discover(url,init));bindings.push(replacement);
      expect(discoveryCallback(registry)).not.toBe(callback);
      contextWindow=65536;
      await start(replacement);
      expect(authority.slice(4)).toEqual(['Bearer fixture-authority-b']);
      expect(registry.find('omniroute',chatRow.id)?.contextWindow).toBe(65536);

      for(const session of bindings)await session.shutdown();
      expect(timers()).toBe(0);
      expect(aborts).toBe(0);
    }finally{
      hold=false;release.resolve();Date.now=realNow;
      await Promise.allSettled(pending);
    }
  });
},10000);

test('[D1] shared registry suppression survives an idle or deferred default-model refresh',async()=>{
  await withNativeRegistry(async(registry,bind,root)=>{
    let idle=true,price=1;
    const discover=async(url:RequestInfo|URL)=>{
      const path=new URL(String(url)).pathname;
      if(path==='/v1/models/health')return Response.json({data:[]});
      expect(path).toBe('/v1/models');
      return Response.json({data:[{...chatRow,pricing:{input:price,output:2}}]});
    };
    const manager=SessionManager.inMemory(root);
    manager.appendModelChange(`omniroute/${chatRow.id}`,'default');
    let selected:Model|undefined;
    const writes:number[]=[];
    const parent=await bind(manager.getSessionId(),{},discover,'main',{
      sessionManager:manager,current:()=>selected,setModel:async next=>{writes.push(next.cost.input);selected=next;return true;},
    },{ui:true,isIdle:()=>idle});
    const original=selected=registry.find('omniroute',chatRow.id)!;
    const selector=formatModelStringWithRouting(original);
    await bind('suppression-child',{},undefined,'sub',undefined,{reuseSource:true});
    const originalRole=manager.getLastModelChangeRole({skipEphemeral:true});
    const originalLeaf=manager.getLeafId();
    const now=Date.now;let time=now();
    Date.now=()=>time;
    try{
      registry.suppressSelector(selector,time+60000);
      price=3;
      await parent.periodic();
      expect(registry.find('omniroute',chatRow.id)?.cost.input).toBe(3);
      expect(selected).toBe(original);
      expect(writes).toEqual([]);
      idle=false;price=4;
      await parent.command('status refresh');
      idle=true;
      await parent.endTurn();
      await parent.runTimeouts();
      expect(registry.find('omniroute',chatRow.id)?.cost.input).toBe(4);
      expect(selected).toBe(original);
      expect(registry.isSelectorSuppressed(selector)).toBe(true);
      expect(manager.getLastModelChangeRole({skipEphemeral:true})).toBe(originalRole);
      expect(manager.getLeafId()).toBe(originalLeaf);
      time+=60001;
      await parent.command('status refresh');
      expect(writes).toEqual([4]);
      expect(registry.isSelectorSuppressed(selector)).toBe(false);
    }finally{Date.now=now;}
  });
});

for(const [kind,role,activeWalk] of [
  ['sub','subagent:0-Explore',false],
  ['sub','subagent:0-Explore',true],
  ['main','smol',false],
] as const){
test(`[H6] same-ID price refresh preserves the idle ${kind==='sub'?'child':'foreground role'}'s ${activeWalk?'active fallback walk':'explicitly empty retry chain'}`,async()=>{
  await withNativeRegistry(async(registry,bind,root)=>{
    await bind();
    await registry.refreshRuntimeProviders('online');
    const selected=registry.find('omniroute',chatRow.id)!;
    expect(selected.cost.input).toBe(1);
    const current=`omniroute/${chatRow.id}`;
    const primary=activeWalk?`omniroute/${messagesRow.id}`:current;
    const settings=Settings.isolated({modelRoles:{default:current},'retry.fallbackChains':{default:['fixture-alternate/backup']}});
    installRetryFallbackRole(settings,role,{primary,chain:activeWalk?[current]:[]});
    // A child or a resumed foreground session can already have a role at session_start.
    const sessionManager=SessionManager.inMemory(root);
    sessionManager.appendModelChange(primary,'default');
    sessionManager.appendModelChange(primary,role);
    if(activeWalk)sessionManager.appendModelChange(current,'fallback');
    const agent=new Agent({initialState:{model:selected},streamFn:()=>{throw new Error('Unexpected inference');}});
    const host={agent,settings,sessionManager,modelRegistry:registry,model:()=>agent.state.model,configuredThinkingLevel:()=>undefined};
    const recovery=new TurnRecovery(host as unknown as TurnRecoveryHost,{
      deferFallbackChainValidation:true,
      initialRetryFallback:activeWalk?{role,originalSelector:primary,originalThinkingLevel:undefined}:undefined,
    });
    const controls=new ModelControls({
      ...host,resolveActiveEditMode:()=>'replace',syncAfterModelChange:async()=>{},
      setModelWithProviderSessionReset:async(model:Model)=>agent.setModel(model),
      clearActiveRetryFallback:()=>recovery.clearActiveRetryFallback(),
      clearInheritedProviderPromptCacheKey:()=>{},notePromptShapeChanging:()=>{},emit:()=>{},
    } as unknown as ModelControlsHost,{});
    const session={modelRegistry:registry,setModel:(model:Model)=>controls.setModel(model)};
    // TurnRecovery resolves the live journal hint through resolveRetryFallbackChainKey.
    const candidates=(key:string)=>recovery.findRetryFallbackCandidates(key,current).map(entry=>entry.raw);
    const routing=()=>{
      const keys=recovery.retryFallbackChainKeys(current);
      return {role:sessionManager.getLastModelChangeRole({skipEphemeral:true}),keys,candidates:keys.flatMap(candidates)};
    };
    expect(candidates('default')).toEqual(['fixture-alternate/backup']);
    const expected=activeWalk?{role,keys:[role,'default'],candidates:['fixture-alternate/backup']}:{role,keys:[role],candidates:[]};
    expect(routing()).toEqual(expected);
    const changed={...chatRow,pricing:{input:3,output:2}};
    const bound=await bind(sessionManager.getSessionId(),{},async()=>Response.json({data:[changed,messagesRow]}),kind,{
      sessionManager,current:host.model,setModel:next=>runExtensionSetModel(session,next),
    });
    expect(registry.find('omniroute',chatRow.id)?.cost.input).toBe(3);
    expect(bound.selected).toMatchObject({provider:'omniroute',id:chatRow.id});
    expect(routing()).toEqual(expected);
  });
},15000);
}

test('adding an equally priced base model cannot rebind the selected thinking variant to a different wire ID',async()=>{
  await withNativeRegistry(async(registry,bind)=>{
    const sessionId='variant-selection';
    const thinking={...chatRow,id:'vendor/x-thinking'},base={...chatRow,id:'vendor/x'};
    const data=[thinking];
    const discover=async()=>Response.json({data});
    await bind(undefined,{},discover);
    await registry.refreshRuntimeProviders('online');
    const session=await bind(sessionId,{},discover,'main',thinking.id);
    expect(session.selected?.id).toBe(thinking.id);

    data.push(base);
    await session.command('status refresh');
    expect(registry.find('omniroute',base.id)?.id).toBe(base.id);
    expect(session.selected).toMatchObject({provider:'omniroute',id:thinking.id});
    await nativeExchange(session.selected!,'variant-answer',{sessionId,disableReasoning:true});
  });
},10000);

test('[D14] the parent can use guarded operator commands after a child drain and receives full registration back on detach',async()=>{
  await withNativeRegistry(async(registry,bind,root,openRegistry)=>{
    const manager=SessionManager.inMemory(root),releases:unknown[]=[];
    let gets=0,confirms=0;
    const discover:DiscoveryFetch=async(input,init)=>{
      const request=new Request(input,init);
      const path=new URL(request.url).pathname;
      if(path==='/v1/session-leases'){
        expect(request.headers.get('Authorization')).toBe('Bearer fixture-key');
        const body=await request.json() as {action:string};
        if(body.action==='release')releases.push(body);
        return Response.json({state:body.action==='release'?'RELEASED':'ACTIVE',generation:42,expiresAt:new Date(Date.now()+120000).toISOString()});
      }
      if(path==='/v1/models/health')return Response.json({data:[]});
      if(path==='/v1/systemone/models')return Response.json({data:[{id:'example/decision',api_format:'decisions',type:'decisions'}]});
      expect(path).toBe('/v1/models');gets++;
      return nativeCatalog();
    };
    const flags={OMNIROUTE_LEASES:'true',OMNIROUTE_JUDGMENTS:'true',OMNIROUTE_COMPOSER:'true'};
    await registry.authStorage.credentials.set('omniroute',{type:'api_key',source:'login',key:'fixture-key'});
    const parent=await bind(manager.getSessionId(),flags,discover,'main',{
      sessionManager:manager,current:()=>registry.find('omniroute',chatRow.id),setModel:async()=>true,
    },{ui:true,confirm:async()=>{confirms++;return true;}});
    const assertFresh=async()=>{
      expect(await parent.command('status')).toMatch(/Catalog freshness: unconfirmed\.\n/);
      const report=await parent.command('model',chatRow.id);
      expect(report).toContain('Current local discovery · no live probe');
      expect(JSON.parse(report)).toMatchObject({accepted:true,hostRow:'Active and available in OMP'});
      expect(parent.complete('model '+chatRow.id.slice(0,-1))).toContain('model '+chatRow.id);
    };
    await assertFresh();
    expect(await parent.command('usage guard')).toMatch(/omniroute · budget/i);
    expect(await parent.command('route lease','acquire')).toMatch(/exclusive lease.*expires/i);
    const originalSearch=registry.getProviderWebSearch('omniroute'),originalFetch=discoveryCallback(registry);
    const originalJudge=discoveryCallback(registry,'omniroute-decisions');
    const child=await bind('review-child',flags,discover,'sub');
    expect(originalJudge).toBeDefined();
    expect(discoveryCallback(registry,'omniroute-decisions')).not.toBe(originalJudge);
    expect(registry.getProviderWebSearch('omniroute')).not.toBe(originalSearch);
    expect(discoveryCallback(registry)).not.toBe(originalFetch);
    expect(await parent.command('usage guard')).toMatch(/omniroute · budget/i);
    expect(JSON.parse(await parent.command('setup controls','compression allow-lossy'))).toMatchObject({compression:'allow-lossy'});
    expect(confirms).toBe(2);
    const beforeDetach=gets;
    await parent.endTurn();
    await assertFresh();
    await child.shutdown();
    expect(registry.getProviderWebSearch('omniroute')).toBe(originalSearch);
    expect(discoveryCallback(registry)).toBe(originalFetch);
    expect(discoveryCallback(registry,'omniroute-decisions')).toBe(originalJudge);
    expect(registry.find('omniroute-decisions','example/decision')?.kind).toBe('judge');
    expect(registry.find('omniroute',chatRow.id)?.id).toBe(chatRow.id);
    await assertFresh();
    expect(gets).toBe(beforeDetach);
    expect(await parent.command('usage guard')).toMatch(/omniroute · budget/i);
    const other=openRegistry();
    const separateChild=await other.bind('separate-review-child',flags,discover,'sub');
    expect(registry.getProviderWebSearch('omniroute')).toBe(originalSearch);
    expect(await parent.command('usage guard')).toMatch(/omniroute · budget/i);
    expect(releases).toEqual([]);
    await parent.shutdown();
    await separateChild.shutdown();
    expect(releases).toEqual([{action:'release',reason:'OWNER_EXIT',generation:42}]);
  });
});

test('[D14] a native parent runner remains an operator while a prepared child factory is attached',async()=>{
  await withNativeRegistry(async(registry,_bind,root)=>{
    const source=join(root,'index.ts');
    let gets=0;
    const prepared=[{path:source,resolvedPath:source,error:null,factory:(pi:ExtensionAPI)=>installOmniRoute(pi,{
      OMNIROUTE_BASE_URL:'http://127.0.0.1:20128/v1',OMNIROUTE_API_KEY:'fixture-key',
    },async(input,init)=>{
      const request=new Request(input,init);
      const path=new URL(request.url).pathname;
      if(path==='/v1/models/health')return Response.json({data:[]});
      expect(request.method).toBe('GET');expect(path).toBe('/v1/models');
      gets++;
      return nativeCatalog();
    })}];
    const settings=Settings.isolated({'advisor.enabled':false,'compaction.enabled':false,'providers.cacheWarming':'off','find.enabled':'off'});
    const notices:string[]=[];
    const ui={...createNoOpUIContext(),notify:(message:string)=>{notices.push(message);}};
    const open=(taskDepth:number,tanFork=false)=>createAgentSession({cwd:root,agentDir:root,modelRegistry:registry,settings,
      sessionManager:SessionManager.inMemory(root),bindProcessState:false,taskDepth,tanFork,hasUI:!taskDepth && !tanFork,
      ...(tanFork?{parentTaskPrefix:'tan-fixture',parentAgentId:'Main'}:{}),
      preloadedPreparedExtensions:prepared,
      enableMCP:false,enableLsp:false,enableIrc:false,skipPythonPreflight:true,skills:[],promptTemplates:[],
      noContextFiles:true,systemPrompt:'Fixture assistant.',deadline:Date.now()+5000,
      assertDispatchModel(){throw new Error('Unexpected inference');},
    });
    const start=async({session,startBackgroundModelDiscovery}:Awaited<ReturnType<typeof open>>)=>{
      session.modelRegistry.authStorage.keys.setRuntime('omniroute','fixture-key');
      await startBackgroundModelDiscovery?.();
      await initializeExtensions(session,{uiContext:ui,reportSendError:(_action,error)=>{throw error;},
        reportRuntimeError:error=>{throw new Error(error.error);}});
      return session.extensionRunner!;
    };
    const parent=await open(0);
    try {
      const runner=await start(parent),command=runner.getCommand('omniroute')!;
      const guard=async()=>{
        notices.length=0;
        await command.handler('usage guard',runner.createCommandContext(command.extensionPath));
        expect(notices.at(-1)).toMatch(/omniroute · budget/i);
      };
      await guard();
      const callback=discoveryCallback(registry);
      const child=await open(1);
      let beforeDetach=0;
      try {
        await start(child);
        expect(discoveryCallback(registry)).not.toBe(callback);
        await guard();
        beforeDetach=gets;
      }finally{await child.session.dispose();}
      expect(discoveryCallback(registry)).toBe(callback);
      expect(gets).toBe(beforeDetach);
      await guard();
      // The real warm /tan neither starts the extension session nor runs provider discovery.
      // Teardown must also work if OMP cancels the child before its first turn.
      for(const prompt of [false,true]){
        beforeDetach=gets;
        const warm=await open(0,true);
        try {
          expect(discoveryCallback(registry)).not.toBe(callback);
          if(prompt){
            await warm.session.extensionRunner!.emit({type:'agent_start'});
            await guard();
          }
        }finally{await warm.session.dispose();}
        expect(discoveryCallback(registry)).toBe(callback);
        expect(gets).toBe(beforeDetach);
        await guard();
      }
      // /tan creates another runner but never initializes its extension lifecycle.
      const tan=await open(0,true);
      try {
        expect(discoveryCallback(registry)).not.toBe(callback);
        // A cache hit at SDK startup need not run the callback. Invoke the
        // registry's real online path to establish the discovery binding.
        await tan.startBackgroundModelDiscovery?.();
        await registry.refreshProvider('omniroute','online',{refreshCommandCredentials:true});
        await guard();
        beforeDetach=gets;
      }finally{await tan.session.dispose();}
      expect(discoveryCallback(registry)).toBe(callback);
      expect(gets).toBe(beforeDetach);
      await guard();
    }finally{await parent.session.dispose();}
  });
},10000);

for(const obstruction of ['different key','stale receipt','in-flight refresh'] as const){
  test(`[D14] handoff does not grant a fresh catalog with ${obstruction}`,async()=>{
    await withNativeRegistry(async(registry,bind)=>{
      let stale=false,pause=false;
      const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
      const discover:DiscoveryFetch=async(input)=>{
        expect(new URL(String(input)).pathname).toBe('/v1/models');
        if(pause){entered.resolve();await release.promise;}
        return stale?new Response(null,{status:503}):nativeCatalog();
      };
      const parent=await bind('retained-parent',{OMNIROUTE_COMPOSER:'true'},discover,'main',undefined,{ui:true});
      const original=discoveryCallback(registry);
      const child=await bind('retiring-child',{},discover,'sub');
      await parent.command('status refresh');
      const prefix='model '+chatRow.id.slice(0,-1);
      expect(await parent.command('model',chatRow.id)).toContain('Current local discovery · no live probe');
      expect(parent.complete(prefix)).toContain('model '+chatRow.id);
      let refresh:Promise<void>|undefined;
      if(obstruction==='different key')registry.authStorage.keys.setRuntime('omniroute','fixture-replacement-key');
      if(obstruction==='stale receipt'){
        stale=true;
        await registry.refreshProvider('omniroute','online',{refreshCommandCredentials:true});
        expect(registry.getProviderDiscoveryState('omniroute')?.stale).toBe(true);
      }
      if(obstruction==='in-flight refresh'){
        pause=true;
        refresh=registry.refreshProvider('omniroute','online',{refreshCommandCredentials:true}).then(()=>{});
        await Promise.race([entered.promise,refresh.then(()=>{throw new Error('Expected a pending discovery');})]);
      }
      try {await child.shutdown();}
      finally{release.resolve();await refresh;}
      expect(discoveryCallback(registry)).toBe(original);
      await parent.endTurn();
      expect(await parent.command('model',chatRow.id)).not.toContain('Current local discovery · no live probe');
      expect(parent.complete(prefix)).not.toContain('model '+chatRow.id);
    });
  });
}

test('[D14] a sessionless factory under another launch credential cannot borrow parent authority',async()=>{
  await withNativeRegistry(async(registry,bind,root)=>{
    const parent=await bind('hosted-parent');
    const original=discoveryCallback(registry);
    const clone=await bind(undefined,{OMNIROUTE_API_KEY:'fixture-other-launch'},async()=>{
      throw new Error('Foreign launch must not discover through the parent');
    },'sub',{sessionManager:SessionManager.inMemory(root),current:()=>undefined,setModel:async()=>false});
    await registry.refreshProvider('omniroute','online',{refreshCommandCredentials:true});
    expect(registry.getProviderDiscoveryState('omniroute')?.error).toMatch(/no longer active/);
    expect(await parent.command('usage guard')).not.toMatch(/omniroute · budget/i);
    await clone.shutdown();
    expect(discoveryCallback(registry)).not.toBe(original);
    expect(await parent.command('usage guard')).not.toMatch(/omniroute · budget/i);
  });
});

for(const reason of ['unattached clone','proven clone handoff','warm clone handoff','foreign fetcher','branch','unload','disabled provider'] as const){
  test(`[D14] an approval cannot dispatch after ${reason}`,async()=>{
    await withNativeRegistry(async(registry,bind,root)=>{
      const entered=Promise.withResolvers<void>(),approve=Promise.withResolvers<boolean>();
      const manager=SessionManager.inMemory(root),settings=Settings.isolated();
      const inputs=registry.mirrorInputs();
      const readInputs=registry.mirrorInputs.bind(registry);
      registry.mirrorInputs=()=>({...inputs,settings});
      const posts:string[]=[];
      const discover:DiscoveryFetch=async(input,init)=>{
        const request=new Request(input,init);
        const path=new URL(request.url).pathname;
        if(path==='/v1/session-leases'){
          const {action,reason}=await request.json() as {action:string;reason?:string};
          posts.push(reason??action);
          return Response.json({state:action==='release'?'RELEASED':'ACTIVE',generation:42,expiresAt:new Date(Date.now()+120000).toISOString()});
        }
        if(path==='/v1/models/health')return Response.json({data:[]});
        return nativeCatalog();
      };
      const flags={OMNIROUTE_LEASES:'true'};
      const provenHandoff=reason==='proven clone handoff'||reason==='warm clone handoff';
      let opening=provenHandoff;
      const parent=await bind(manager.getSessionId(),flags,discover,'main',{
        sessionManager:manager,current:()=>registry.find('omniroute',chatRow.id),setModel:async()=>true,
      },{ui:true,confirm:()=>{
        if(opening){opening=false;return Promise.resolve(true);}
        entered.resolve();return approve.promise;
      }});
      if(provenHandoff)expect(await parent.command('route lease','acquire')).toMatch(/exclusive lease.*expires/i);
      const grant=parent.command('route lease',provenHandoff?'renew':'acquire');
      try {
        await Promise.race([entered.promise,grant.then(()=>{throw new Error('The real lease review did not open');})]);
        if(reason==='unattached clone')await bind(undefined,flags,discover,'sub');
        if(provenHandoff){
          const original=discoveryCallback(registry);
          const clone=await bind(undefined,flags,discover,'sub',{
            sessionManager:SessionManager.inMemory(root),current:()=>undefined,setModel:async()=>false,
          });
          if(reason==='warm clone handoff'){
            await registry.refreshRuntimeProviders('offline');
            await clone.beginTurn();
          }else await registry.refreshProvider('omniroute','online',{refreshCommandCredentials:true});
          expect(await clone.command('usage guard')).not.toMatch(/omniroute · budget/i);
          expect(await parent.command('model',chatRow.id)).toContain('Current local discovery · no live probe');
          await clone.shutdown();
          expect(discoveryCallback(registry)).toBe(original);
          expect(await parent.command('model',chatRow.id)).toContain('Current local discovery · no live probe');
        }
        if(reason==='foreign fetcher')registry.registerProvider('omniroute',{baseUrl:'http://127.0.0.1:20128/v1',api:'openai-completions',
          fetchDynamicModels:async()=>[]},parent.sourceId); // Replaces only one callback; web identity remains unchanged.
        if(reason==='branch')await parent.branch('new-branch');
        if(reason==='unload')registry.clearSourceRegistrations(parent.sourceId);
        if(reason==='disabled provider')cfgDisabledProviders.set(settings,['omniroute']);
      }finally{approve.resolve(true);await grant;registry.mirrorInputs=readInputs;}
      expect(posts).toEqual(provenHandoff?['acquire']:[]);
      if(provenHandoff){
        await parent.shutdown();
        expect(posts).toEqual(['acquire','OWNER_EXIT']);
      }
    });
  });
}

test('a child rebinding the same provider source preserves parent controls and per-session inspection',async()=>{
  await withNativeRegistry(async(registry,bind)=>{
    const parentId='fixture-parent';const childId='fixture-child';
    const parent=await bind(parentId);
    await parent.command('setup controls','private on');
    const child=await bind(childId,{},nativeCatalog,'sub');
    expectPrivate(await nativeRequest(registry,'parent-during',parentId));
    expectPrivate(await nativeRequest(registry,'child-request',childId,parentId));
    expect(JSON.parse(await parent.command('requests latest')).requestId).toBe('parent-during');
    expect(JSON.parse(await child.command('requests latest')).requestId).toBe('child-request');
    await child.shutdown();
    expectPrivate(await nativeRequest(registry,'parent-after',parentId));
    expect(JSON.parse(await parent.command('requests latest')).requestId).toBe('parent-after');
  });
},15000);

for(const sameId of [false,true]){
test(`two live registries retain opposite privacy settings and histories after OMP resolves auth headers${sameId?' (same transcript ID)':''}`,async()=>{
  await withNativeRegistry(async(first,bindFirst)=>{
    const firstId='private-transcript';
    const privateSession=await bindFirst(firstId,privateEnv);
    await withNativeRegistry(async(second,bindSecond)=>{
      const secondId=sameId?firstId:'ordinary-transcript';
      const ordinarySession=await bindSecond(secondId);
      // authHeader installs a resolver; OMP dispatches a copy, not the registry's model object.
      for(const registry of [first,second])expect(typeof registry.find('omniroute',chatRow.id)?.resolveHeaders).toBe('function');
      const [privateHeaders,ordinaryHeaders]=await Promise.all([
        nativeRequest(first,'private-answer',firstId),
        nativeRequest(second,'ordinary-answer',secondId),
      ]);
      expectPrivate(privateHeaders);
      expectPrivate(ordinaryHeaders,false);
      for(const [headers,id] of [[privateHeaders,firstId],[ordinaryHeaders,secondId]] as const){
        expect(headers.get('authorization')).toBe('Bearer fixture-key');
        expect(headers.get('x-omniroute-session-id')).toBe(expectedTag(id));
      }
      const side=await nativeRequest(first,'private-side','title-wire-id',firstId);
      expectPrivate(side);
      expect((await inspected(privateSession,'last 10')).map(row=>row.requestId)).toEqual(['private-side','private-answer']);
      expect((await inspected(ordinarySession,'last 10')).map(row=>row.requestId)).toEqual(['ordinary-answer']);
      expect(JSON.parse(await privateSession.command('requests latest')).requestId).toBe('private-side');
      expect(JSON.parse(await ordinarySession.command('requests latest')).requestId).toBe('ordinary-answer');
    });
    // The second registry has shut down and cleared its source's provider hooks.
    await privateSession.beginTurn();
    const resumed=await nativeRequest(first,'private-resumed',firstId);
    expectPrivate(resumed);
    expect(resumed.get('x-omniroute-session-id')).toBe(expectedTag(firstId));
    expect((await inspected(privateSession)).map(row=>row.requestId)).toEqual(['private-resumed','private-side','private-answer']);
    expect(JSON.parse(await privateSession.command('requests latest')).requestId).toBe('private-resumed');
  });
},15000);
}

const protectedEnv={...privateEnv,OMNIROUTE_STICKY_SESSIONS:'true'};
function expectProtected(headers:Headers,id:string){
  expectPrivate(headers);
  expect(headers.get('authorization')).toBe('Bearer fixture-key');
  expect(headers.get('x-omniroute-session-id')).toBe(expectedTag(id));
  expect(headers.get('x-session-id')).toBe(expectedTag(id));
}

async function privateChatOrRefusal(owner:BoundSession,target:Model,requestId:string,options:SimpleStreamOptions,
  send:typeof streamSimple|typeof stream=streamSimple){
  const requests:Request[]=[];
  const dispatch=async()=>{
    const events=send(target,context,{
      ...options,apiKey:'fixture-key',signal:AbortSignal.timeout(2500),
      fetch:async(input,init)=>{
        requests.push(new Request(input,init));
        const reply=billingReply('chatcmpl-private','guarded',{prompt_tokens:8,completion_tokens:2,total_tokens:10,cost:0.0123});
        reply.headers.set('x-omniroute-request-id',requestId);
        return reply;
      },
    });
    for await(const _ of events){}
    return events.result();
  };
  const result=await dispatch().catch(error=>({stopReason:'error' as const,errorMessage:String(error)}));
  if(result.stopReason==='error'){
    expect(requests).toHaveLength(0);
    expect(result.errorMessage).toMatch(/omniroute/i);
    expect(result.errorMessage).toMatch(/legacy|interception|protect|unsafe|mixed|refus|rebind|upgrade|ambiguous|identify|owner|unavailable/i);
    return;
  }
  expect(result.stopReason).toBe('stop');
  expect(requests).toHaveLength(1);
  const request=requests[0];
  expectPrivate(request.headers);
  expect(request.redirect).toBe('manual');
  expect(request.headers.get('authorization')).toBe('Bearer fixture-key');
  expect(result.usage.cost.total).toBe(0.0123);
  expect(await request.json()).toMatchObject({model:target.id});
  const record=(await inspected(owner,'last 10')).find(row=>row.requestId===requestId);
  expect(record).toMatchObject({requestedModel:target.id,observedResponses:1,cost:{source:'reported',usd:0.0123},
    sessionTag:request.headers.get('x-omniroute-session-id')});
  return request;
}

for(const [name,removal] of [
  ['a private request waiting for a provider slot stays guarded when another source is cleared','shutdown'],
  ['a queued private request stays guarded when another source is cleared directly before slot release','waiting'],
  ['a queued private request stays guarded when another source is cleared after the permit resolves','dispatch'],
] as const){
test(name,async()=>{
  await withNativeRegistry(async(registry,bind)=>{
    const sessionId='queued-transcript';
    const owner=await bind(sessionId,protectedEnv);
    const target=registry.find('omniroute',chatRow.id)!;
    await withNativeRegistry(async(other,bindOther)=>{
      const nested=await bindOther('queued-neighbor');
      const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
      const waiting=Promise.withResolvers<void>();
      const holding=nativeExchange(target,'held-answer',{
        sessionId,onResponse:async()=>{entered.resolve();await release.promise;},
      });
      let queued:Promise<Request|undefined>|undefined;
      let clearedAtDispatch=false;
      try {
        await Promise.race([entered.promise,holding.then(()=>{throw new Error('Expected a held provider slot');})]);
        // OMP only queues for a slot after it has resolved the model's auth headers.
        __providerInFlightForTesting.setWaitObserver(provider=>{if(provider==='omniroute')waiting.resolve();});
        queued=privateChatOrRefusal(owner,target,'queued-answer',{
          sessionId,maxInFlightRequests:{omniroute:1},
          // OMP invokes this synchronously after acquisition, before looking up the provider hook.
          beforeDispatch:removal==='dispatch'?()=>{
            other.clearSourceRegistrations(nested.sourceId);
            clearedAtDispatch=true;
          }:undefined,
        });
        await Promise.race([waiting.promise,queued.then(()=>{throw new Error('Expected a queued request');})]);
        if(removal==='dispatch')expect(clearedAtDispatch).toBe(false);
        else {
          if(removal==='shutdown')await nested.shutdown();
          other.clearSourceRegistrations(nested.sourceId);
        }
      } finally {
        __providerInFlightForTesting.setWaitObserver(undefined);
        release.resolve();
        const [held,answer]=await Promise.all([holding,queued]);
        expectProtected(held.headers,sessionId);
        if(answer)expectProtected(answer.headers,sessionId);
        if(removal==='dispatch')expect(clearedAtDispatch).toBe(true);
      }
    });
  });
},15000);
}

test('a picker-only row stays guarded on its first side call after another source is cleared',async()=>{
  await withNativeRegistry(async(registry,bind)=>{
    const sessionId='picker-owner',sideId=`${sessionId}:side:${Snowflake.formatParts(0xabcdef,0)}`;
    const data=[chatRow];
    const owner=await bind(sessionId,protectedEnv,async()=>Response.json({data}));
    await nativeRequest(registry,'picker-primary',sessionId);
    const picked={...chatRow,id:'picker-new'};
    data.push(picked);
    await registry.refreshProvider('omniroute','online');
    const target=registry.find('omniroute',picked.id)!;
    expect(target.id).toBe(picked.id);
    await withNativeRegistry(async(_,bindOther)=>{await bindOther('picker-neighbor');});
    const answer=await privateChatOrRefusal(owner,target,'picker-side',{sessionId:sideId});
    if(answer)expectProtected(answer.headers,sideId);
  });
},15000);

async function privateCliChat(owner:BoundSession,target:Model,requestId:string,options:SimpleStreamOptions={}){
  const answer=await privateChatOrRefusal(owner,target,requestId,options);
  if(!answer)return;
  expect(answer.url).toBe('http://127.0.0.1:20128/v1/chat/completions');
  const tag=answer.headers.get('x-omniroute-session-id');
  expect(tag).toMatch(/^omp-[a-f0-9]{32}$/);
  expect(answer.headers.get('x-session-id')).toBe(tag);
  expect((await inspected(owner)).find(row=>row.requestId===requestId)).toMatchObject({agent:'main',sessionTag:tag});
}

async function withQueuedChat(target:Model,queue:()=>Promise<void>,handoff:()=>Promise<void>,sessionId?:string){
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>(),waiting=Promise.withResolvers<void>();
  const holding=nativeExchange(target,'holding',{sessionId,onResponse:async()=>{entered.resolve();await release.promise;}});
  let queued:Promise<void>|undefined;
  try {
    await Promise.race([entered.promise,holding.then(()=>{throw new Error('Expected a held provider slot');})]);
    __providerInFlightForTesting.setWaitObserver(provider=>{if(provider==='omniroute')waiting.resolve();});
    queued=queue();
    await Promise.race([waiting.promise,queued.then(()=>{throw new Error('Expected a queued request');})]);
    // Header resolution has already finished, but OMP has not looked up the dispatch hook.
    await handoff();
  } finally {
    __providerInFlightForTesting.setWaitObserver(undefined);
    release.resolve();
    const [held]=await Promise.all([holding,queued]);
    if(sessionId)expectProtected(held.headers,sessionId);
    else expectPrivate(held.headers);
  }
}

async function queuedCliChat(owner:BoundSession,target:Model,handoff:()=>Promise<void>){
  await withQueuedChat(target,()=>privateCliChat(owner,target,'cli-queued',{maxInFlightRequests:{omniroute:1}}),handoff);
}

for(const registrations of ['live','once'] as const){
  test(`[H3] new private sessionless chat after the attached owner clears its source (${registrations})`,async()=>{
    await withNativeRegistry(async(registry,bind)=>{
      const cli=await bind(undefined,protectedEnv);
      await registry.refreshRuntimeProviders('online');
      expectPrivate(await nativeRequest(registry,'cli-before'));
      await withNativeRegistry(async(other,bindOther)=>{
        const neighbor=await bindOther('neighbor');
        expectPrivate(await nativeRequest(other,'neighbor-answer','neighbor'),false);
        await neighbor.shutdown();
        other.clearSourceRegistrations(neighbor.sourceId);
        // No outstanding call, new turn or refresh can rescue A before this fresh dispatch.
        const target=registry.find('omniroute',chatRow.id)!;
        expect(target.api).toBe('openai-completions');
        await privateCliChat(cli,target,'cli-after');
        expect(getCustomApi('omniroute-chat')?.sourceId).not.toBe(neighbor.sourceId);
      });
    },undefined,registrations);
  },15000);
}

test('[H3] new one-shot CLI chat stays private after a sessionless neighbor clears the same source path',async()=>{
  await withNativeRegistry(async(first,bindFirst,_root,openRegistry)=>{
    const cli=await bindFirst(undefined,protectedEnv);
    await first.refreshRuntimeProviders('online');
    const retained=first.find('omniroute',chatRow.id)!;
    expect(retained.api).toBe('openai-completions');
    expect(typeof retained.resolveHeaders).toBe('function');
    expectPrivate((await nativeExchange(retained,'cli-before',{})).headers);

    const {registry:second,bind:bindSecond}=openRegistry();
    const neighbor=await bindSecond();
    expect(neighbor.sourceId).toBe(cli.sourceId);
    expect(neighbor.nativeHook).toBeDefined();
    expect(getProviderHooks('omniroute')?.stream).toBe(neighbor.nativeHook);
    second.clearSourceRegistrations(neighbor.sourceId);
    // Neither factory gets session_start or another registration drain.
    await privateCliChat(cli,retained,'cli-after');
    expect(await inspected(neighbor,'last 10')).toEqual([]);
    expect(getCustomApi('omniroute-chat')).toBeUndefined();
    first.clearSourceRegistrations(cli.sourceId);
    expect(getProviderHooks('omniroute')).toBeUndefined();
  },undefined,'once');
},15000);

test('[H3] repeated same-path drains protect the survivor across an independent registration without leaving a hook',async()=>{
  await withNativeRegistry(async(first,bindFirst,_root,openRegistry)=>{
    // Even a native registration that never discovered a row can clear the shared hook.
    const idle=openRegistry(),empty=await idle.bind();
    const cli=await bindFirst(undefined,protectedEnv);
    await first.refreshRuntimeProviders('online');
    const retained=first.find('omniroute',chatRow.id)!;
    expect(retained.api).toBe('openai-completions');
    const second=openRegistry(),third=openRegistry();
    const b=await second.bind(),c=await third.bind();
    expect(b.sourceId).toBe(cli.sourceId);
    expect(c.sourceId).toBe(cli.sourceId);
    second.registry.clearSourceRegistrations(b.sourceId);
    await privateCliChat(cli,retained,'after-second-clear');
    third.registry.clearSourceRegistrations(c.sourceId);
    await privateCliChat(cli,retained,'after-third-clear');
    idle.registry.clearSourceRegistrations(empty.sourceId);
    await privateCliChat(cli,retained,'after-idle-clear');
    await withNativeRegistry(async(other,bindOther)=>{
      const independent=await bindOther('new-owner');
      expect(independent.sourceId).not.toBe(cli.sourceId);
      expect(getProviderHooks('omniroute')?.stream).toBe(independent.nativeHook);
      expectPrivate(await nativeRequest(other,'independent-answer','new-owner'),false);
    },undefined,'live',separateExtension);
    await privateCliChat(cli,retained,'after-independent-clear');
    expect(await inspected(b,'last 10')).toEqual([]);
    expect(await inspected(c,'last 10')).toEqual([]);
    first.clearSourceRegistrations(cli.sourceId);
    expect(getProviderHooks('omniroute')).toBeUndefined();
    expect(getCustomApi('omniroute-chat')).toBeUndefined();
  },undefined,'once');
},15000);

test('[H3] unregistering the only sessionless provider does not resurrect its native hook',async()=>{
  await withNativeRegistry(async(registry,bind)=>{
    const cli=await bind(undefined,protectedEnv);
    await registry.refreshRuntimeProviders('online');
    expectPrivate(await nativeRequest(registry,'before-unregister'));
    expect(cli.nativeHook).toBeDefined();
    expect(getProviderHooks('omniroute')?.stream).toBe(cli.nativeHook);

    // Unlike a source clear, OMP unregisters the provider without removing its custom APIs.
    registry.unregisterProvider('omniroute');
    expect(registry.hasProvider('omniroute')).toBe(false);
    expect(getProviderHooks('omniroute')).toBeUndefined();
  },undefined,'once');
},15000);

test('[H3] explicit provider unregister protects a distinct CLI until the last owner retires',async()=>{
  await withNativeRegistry(async(first,bindFirst)=>{
    const cli=await bindFirst(undefined,protectedEnv);
    await first.refreshRuntimeProviders('online');
    const retained=first.find('omniroute',chatRow.id)!;
    expect(retained.api).toBe('openai-completions');
    await withNativeRegistry(async(second,bindSecond)=>{
      const neighbor=await bindSecond();
      expect(neighbor.sourceId).not.toBe(cli.sourceId);
      await second.refreshRuntimeProviders('online');
      expect(second.find('omniroute',chatRow.id)?.api).toBe('openai-completions');
      expect(neighbor.nativeHook).toBeDefined();
      expect(getProviderHooks('omniroute')?.stream).toBe(neighbor.nativeHook);

      second.unregisterProvider('omniroute');
      expect(second.hasProvider('omniroute')).toBe(false);
      expect(first.hasProvider('omniroute')).toBe(true);
      await privateCliChat(cli,retained,'surviving-cli');
      expect(await inspected(neighbor,'last 10')).toEqual([]);

      // Check before either fixture clears its source and removes the aliases.
      first.unregisterProvider('omniroute');
      expect(first.hasProvider('omniroute')).toBe(false);
      expect(getProviderHooks('omniroute')).toBeUndefined();
    },undefined,'once');
  },undefined,'once');
},15000);

test('[H3] queued one-shot CLI chat survives a second source taking and clearing the hook',async()=>{
  await withNativeRegistry(async(registry,bind)=>{
    const cli=await bind(undefined,protectedEnv);
    await registry.refreshRuntimeProviders('online');
    await withNativeRegistry(async(other,bindOther)=>{
      await queuedCliChat(cli,registry.find('omniroute',chatRow.id)!,async()=>{
        const neighbor=await bindOther('queued-neighbor');
        other.clearSourceRegistrations(neighbor.sourceId);
      });
    });
  },undefined,'once');
},15000);

for(const [graph,load] of [['shared',undefined],['independent',separateExtension]] as const){
  for(const queued of [false,true]){
    test(`[H4] ${queued?'queued':'direct'} mapless CLI chat is not an attached registry's worker (${graph} extension graph)`,async()=>{
      await withNativeRegistry(async(registry,bind)=>{
        const cli=await bind(undefined,protectedEnv);
        await registry.refreshRuntimeProviders('online');
        const target=registry.find('omniroute',chatRow.id)!;
        expect(target.api).toBe('openai-completions');
        await withNativeRegistry(async(other,bindOther)=>{
          let attached:BoundSession|undefined;
          const handoff=async()=>{
            attached=await bindOther('ordinary-parent',{OMNIROUTE_STICKY_SESSIONS:'false'});
            const row=other.find('omniroute',chatRow.id);
            expect(row).toMatchObject({id:target.id,api:target.api,baseUrl:target.baseUrl});
            expect(row).not.toBe(target);
            expect(attached.nativeHook).toBeDefined();
            expect(getProviderHooks('omniroute')?.stream).toBe(attached.nativeHook);
          };
          try {
            if(queued)await queuedCliChat(cli,target,handoff);
            else {
              await handoff();
              // No session ID or state map: streamSimple supplies its own inference UUID.
              await privateCliChat(cli,target,'cli-direct');
            }
          } finally {
            if(attached)expect(await inspected(attached,'last 10')).toEqual([]);
          }
          expectPrivate(await nativeRequest(other,'ordinary-answer','ordinary-parent'),false);
          expect(await inspected(attached!,'last 10')).toMatchObject([{agent:'main',requestId:'ordinary-answer'}]);
          expect((await inspected(cli,'last 10')).map(row=>row.requestId)).not.toContain('ordinary-answer');
        },undefined,'live',load);
      },undefined,'once');
    },15000);
  }
}

test('[H4] queued mapless side chat stays with its attached owner across an independent hook handoff',async()=>{
  await withNativeRegistry(async(first,bindFirst)=>{
    const id='01965a7d-0800-7000-8000-000000000004',sideId=`${id}:side:${Snowflake.formatParts(0xabcdef,1)}`;
    const owner=await bindFirst(id,protectedEnv);
    const target=first.find('omniroute',chatRow.id)!;
    expect(target.api).toBe('openai-completions');
    await withNativeRegistry(async(other,bindOther)=>{
      let neighbor:BoundSession|undefined;
      await withQueuedChat(target,async()=>{
        const side=await nativeExchange(target,'queued-side',{sessionId:sideId});
        expectProtected(side.headers,sideId);
      },async()=>{
        neighbor=await bindOther('ordinary-parent',{OMNIROUTE_STICKY_SESSIONS:'false'});
        expect(neighbor.nativeHook).toBeDefined();
        expect(getProviderHooks('omniroute')?.stream).toBe(neighbor.nativeHook);
      },id);
      const ordinary=await nativeRequest(other,'ordinary-answer','ordinary-parent');
      expectPrivate(ordinary,false);
      expect(ordinary.get('x-omniroute-session-id')).toBe(expectedTag('ordinary-parent'));
      // Without sticky routing OMP supplies the ordinary, unpinned conversation ID.
      expect(ordinary.get('x-session-id')).toBe('ordinary-parent');
      expect(await inspected(neighbor!,'last 10')).toMatchObject([
        {agent:'main',requestId:'ordinary-answer',sessionTag:expectedTag('ordinary-parent')},
      ]);
      expect(await inspected(owner,'last 10')).toMatchObject([
        {agent:'main',requestId:'queued-side',sessionTag:expectedTag(sideId)},
        {agent:'main',requestId:'holding',sessionTag:expectedTag(id)},
      ]);
    },undefined,'live',separateExtension);
  });
},15000);

test('two sessionless registries with the same model ID keep controls and histories isolated',async()=>{
  await withNativeRegistry(async(first,bindFirst)=>{
    const privateCli=await bindFirst(undefined,protectedEnv);
    await first.refreshRuntimeProviders('online');
    const privateModel=first.find('omniroute',chatRow.id)!;
    await withNativeRegistry(async(second,bindSecond)=>{
      const ordinaryCli=await bindSecond(undefined,{OMNIROUTE_BASE_URL:'http://127.0.0.1:20129/v1'});
      await second.refreshRuntimeProviders('online');
      const ordinaryModel=second.find('omniroute',chatRow.id)!;
      expect(ordinaryModel.baseUrl).not.toBe(privateModel.baseUrl);
      const ordinary=await nativeExchange(ordinaryModel,'ordinary-cli',{});
      expectPrivate(ordinary.headers,false);
      const answer=await privateChatOrRefusal(privateCli,privateModel,'private-cli',{});
      const history=await inspected(privateCli,'last 10');
      expect(history.map(row=>row.requestId)).not.toContain('ordinary-cli');
      if(answer){
        expect(answer.url).toBe('http://127.0.0.1:20128/v1/chat/completions');
        const tag=answer.headers.get('x-omniroute-session-id');
        expect(tag).toMatch(/^omp-[a-f0-9]{32}$/);
        expect(answer.headers.get('x-session-id')).toBe(tag);
        expect(history).toMatchObject([{requestId:'private-cli',sessionTag:tag}]);
      }
      expect((await inspected(ordinaryCli,'last 10')).map(row=>row.requestId)).toEqual(['ordinary-cli']);
    });
  });
},15000);

test('same-origin sessionless registries cannot borrow the latest binding for an identical model ID',async()=>{
  await withNativeRegistry(async(first,bindFirst)=>{
    const privateCli=await bindFirst(undefined,protectedEnv);
    await first.refreshRuntimeProviders('online');
    const privateModel=first.find('omniroute',chatRow.id)!;
    await withNativeRegistry(async(second,bindSecond)=>{
      const ordinaryCli=await bindSecond();
      await second.refreshRuntimeProviders('online');
      expect(second.find('omniroute',chatRow.id)?.baseUrl).toBe(privateModel.baseUrl);
      const answer=await privateChatOrRefusal(privateCli,privateModel,'same-origin-private',{});
      if(answer){
        expect(answer.url).toBe('http://127.0.0.1:20128/v1/chat/completions');
        const tag=answer.headers.get('x-omniroute-session-id');
        expect(tag).toMatch(/^omp-[a-f0-9]{32}$/);
        expect(answer.headers.get('x-session-id')).toBe(tag);
      }
      expect(await inspected(ordinaryCli,'last 10')).toEqual([]);
    },undefined,'once');
  },undefined,'once');
},15000);

const sharedCacheRow={...chatRow,id:'fixture-shared-cache'};
async function seedSharedCache(previous:ModelRegistry,sourceId:string){
  const config=readConfig({OMNIROUTE_BASE_URL:'http://127.0.0.1:20128/v1'});
  previous.registerProvider('omniroute',{
    baseUrl:config.baseUrl,apiKey:'fixture-key',authHeader:true,api:'openai-completions',
    fetchDynamicModels:async()=>mapCatalog({data:[sharedCacheRow]},config).models,
  },sourceId);
  await previous.refreshRuntimeProviders('online');
  expect(previous.find('omniroute',sharedCacheRow.id)?.api).toBe('openai-completions');
}

test('a private offline native chat cache stays protected after a distinct CLI unloads',async()=>{
  await withNativeRegistry(async(_first,_bind,root,openRegistry)=>{
    const {registry,bind}=openRegistry(join(root,'private.db'));
    await seedSharedCache(registry,join(root,'seed.ts'));
    const cli=await bind(undefined,protectedEnv);
    await registry.refreshRuntimeProviders('offline');
    const target=registry.find('omniroute',sharedCacheRow.id)!;
    expect(target.api).toBe('openai-completions');
    await withNativeRegistry(async(other,bindOther)=>{
      const neighbor=await bindOther();
      other.clearSourceRegistrations(neighbor.sourceId);
      await privateChatOrRefusal(cli,target,'private-simple',{},streamSimple);
      await privateChatOrRefusal(cli,target,'private-raw',{},stream);
    },undefined,'once');
    await registry.refreshRuntimeProviders('online');
    expectPrivate(await nativeRequest(registry,'after-private-refresh'));
  },undefined,'once');
},15000);

test('two live sessionless registries sharing an extension path cannot trade controls through a warm catalog',async()=>{
  const row=sharedCacheRow;
  await withNativeRegistry(async(first,bindFirst,_root,openRegistry)=>{
    let discoveries=0;
    const offline=async()=>{discoveries++;throw new Error('Expected a warm catalog');};
    const privateCli=await bindFirst(undefined,protectedEnv,offline);
    await first.refreshRuntimeProviders();
    const privateModel=first.find('omniroute',row.id);
    expect(privateModel?.api).toBe('openai-completions');

    // The SDK clears the same source path while draining B's factory. A is still live,
    // but neither registry has run discovery to associate its cached row with an owner.
    const {registry:second,bind:bindSecond}=openRegistry();
    const ordinaryCli=await bindSecond(undefined,{},offline);
    await second.refreshRuntimeProviders('offline');
    expect(ordinaryCli.sourceId).toBe(privateCli.sourceId);
    const ordinaryModel=second.find('omniroute',row.id);
    expect(ordinaryModel).toMatchObject({id:row.id,api:'openai-completions',baseUrl:privateModel!.baseUrl});
    expect(ordinaryModel).not.toBe(privateModel);
    expect(discoveries).toBe(0);

    const answer=await privateChatOrRefusal(privateCli,privateModel!,'shared-cache-private',{});
    if(answer){
      expect(answer.url).toBe('http://127.0.0.1:20128/v1/chat/completions');
      const tag=answer.headers.get('x-omniroute-session-id');
      expect(tag).toMatch(/^omp-[a-f0-9]{32}$/);
      expect(answer.headers.get('x-session-id')).toBe(tag);
    }
    expect(await inspected(ordinaryCli,'last 10')).toEqual([]);
  },seedSharedCache,'once');
},15000);

test('[PR19] a third one-shot CLI cannot claim a private warm-cache row after a same-path neighbor clears',async()=>{
  await withNativeRegistry(async(first,bindFirst,_root,openRegistry)=>{
    let discoveries=0;
    const offline=async()=>{discoveries++;throw new Error('Expected a warm catalog');};
    const privateCli=await bindFirst(undefined,protectedEnv,offline);
    await first.refreshRuntimeProviders();
    const retained=first.find('omniroute',sharedCacheRow.id)!;
    expect(retained.api).toBe('openai-completions');

    const openOrdinary=async()=>{
      const {registry,bind}=openRegistry();
      const cli=await bind(undefined,{},offline);
      expect(cli.sourceId).toBe(privateCli.sourceId);
      await registry.refreshRuntimeProviders();
      const model=registry.find('omniroute',sharedCacheRow.id)!;
      expect(model).toMatchObject({id:retained.id,api:retained.api,baseUrl:retained.baseUrl});
      expect(model).not.toBe(retained);
      expect(discoveries).toBe(0);
      return {registry,cli,model};
    };

    // B's clear removes shared aliases, not A's provider. Let C drain before
    // A's first dispatch, with no discovery or prior request to identify A.
    const second=await openOrdinary();
    second.registry.clearSourceRegistrations(second.cli.sourceId);
    expect(second.registry.hasProvider('omniroute')).toBe(false);
    const third=await openOrdinary();
    expect(first.hasProvider('omniroute')).toBe(true);
    await privateCliChat(privateCli,retained,'retained-private');
    expect(await inspected(second.cli,'last 10')).toEqual([]);
    expect(await inspected(third.cli,'last 10')).toEqual([]);

    third.registry.clearSourceRegistrations(third.cli.sourceId);
    first.clearSourceRegistrations(privateCli.sourceId);
    expect(getProviderHooks('omniroute')).toBeUndefined();
    expect(getCustomApi('omniroute-chat')).toBeUndefined();

    // A new, non-overlapping owner must be able to use the very same cache.
    const clean=await openOrdinary();
    expectPrivate((await nativeExchange(clean.model,'clean-owner',{})).headers,false);
    expect((await inspected(clean.cli,'last 10')).map(row=>row.requestId)).toEqual(['clean-owner']);
    expect((await inspected(privateCli,'last 10')).map(row=>row.requestId)).not.toContain('clean-owner');
    expect(discoveries).toBe(0);
    clean.registry.clearSourceRegistrations(clean.cli.sourceId);
    expect(getProviderHooks('omniroute')).toBeUndefined();
    expect(getCustomApi('omniroute-chat')).toBeUndefined();
  },seedSharedCache,'once');
},15000);

async function checkSurvivingSource(registry:ModelRegistry,bind:BindFactory,removeOtherSource:(survivor:BoundSession)=>Promise<void>){
  const id='surviving-transcript',sideId=`${id}:side:${Snowflake.formatParts(0xabcdef,2)}`;
  const survivor=await bind(id,protectedEnv);
  const retained=registry.find('omniroute',chatRow.id);
  expect(retained?.api).toBe('openai-completions');
  await nativeRequest(registry,'before-teardown',id);
  await removeOtherSource(survivor);
  // No turn, refresh or readiness check runs before a side call on the retained row.
  const {headers}=await nativeExchange(retained!,'after-teardown',{sessionId:sideId});
  expectProtected(headers,sideId);
  const side={requestId:'after-teardown',sessionTag:expectedTag(sideId),agent:'main',
    observedResponses:1,cost:{source:'reported',usd:0.0123}};
  expect(JSON.parse(await survivor.command('requests latest'))).toMatchObject(side);
  expect(await inspected(survivor)).toMatchObject([side,{requestId:'before-teardown',sessionTag:expectedTag(id)}]);
}

test('a side call stays protected immediately after another registry shuts down and clears its source',async()=>{
  await withNativeRegistry(async(registry,bind)=>{
    await checkSurvivingSource(registry,bind,async survivor=>{
      await withNativeRegistry(async(other,bindOther)=>{
        const nested=await bindOther('nested-transcript');
        expect(nested.sourceId).not.toBe(survivor.sourceId);
        expectPrivate(await nativeRequest(other,'nested-answer','nested-transcript'),false);
      });
    });
  });
},15000);

test('clearing an earlier sessionless source cannot unguard a survivor that still owns the custom API',async()=>{
  await withNativeRegistry(async(cliRegistry,bindCli)=>{
    const cli=await bindCli();
    await cliRegistry.refreshRuntimeProviders('online');
    expectPrivate(await nativeRequest(cliRegistry,'cli-answer'),false);
    await withNativeRegistry(async(registry,bind)=>{
      await checkSurvivingSource(registry,bind,async survivor=>{
        expect(cli.sourceId).not.toBe(survivor.sourceId);
        // OMP clears provider-wide hooks even though this source no longer owns the custom API.
        cliRegistry.clearSourceRegistrations(cli.sourceId);
        expect(getProviderHooks('omniroute')?.stream).toBeDefined();
      });
    });
    expect((await inspected(cli,'last 10')).map(row=>row.requestId)).toEqual(['cli-answer']);
  },undefined,'once');
},15000);

test('a mirrored worker hook protects a cloned unparented request and isolates its subagent history',async()=>{
  await withNativeRegistry(async(registry,bind)=>{
    const parentId='mirror-parent',childId='01965a7d-0800-7000-8000-000000000003';
    const sessionQueries:(string|null)[]=[];
    const parent=await bind(parentId,protectedEnv,async(input,init)=>{
      const url=new URL(new Request(input,init).url);
      if(url.pathname==='/v1/models')return nativeCatalog();
      if(url.pathname!=='/v1/me/sessions')throw new Error('Unexpected mirror fixture endpoint');
      const clientSessionId=url.searchParams.get('clientSessionId');
      sessionQueries.push(clientSessionId);
      return Response.json({sessions:[{id:'as_parent',clientSessionId}],total:1,limit:20,offset:0});
    });
    await parent.beginTurn();
    expectProtected(await parent.completeTurn('parent-answer',parentId),parentId);
    const nativeHook=parent.nativeHook;
    expect(nativeHook).toBeDefined();
    const target=registry.find('omniroute',chatRow.id);
    expect(target?.api).toBe('openai-completions');
    // OMP's model-registry mirror retains the registration callback on main. The worker
    // sends resolved data by value, with neither a main-thread child binding nor a parent ID.
    const wire=structuredClone({model:await withResolvedHeaders(target!,AbortSignal.timeout(2500)),context,
      options:{sessionId:childId,apiKey:'fixture-key',waitForTerminalDrain:false}});
    await withNativeRegistry(async(_,bindOther)=>{
      const other=await bindOther('other-transcript');
      const requests:Request[]=[];
      const events=nativeHook!(wire.model,wire.context,{
        ...wire.options,signal:AbortSignal.timeout(2500),fetch:async(input,init)=>{
          requests.push(new Request(input,init));
          const reply=billingReply('chatcmpl-worker','ok',{prompt_tokens:8,completion_tokens:2,total_tokens:10,cost:0.0123});
          reply.headers.set('x-omniroute-request-id','worker-answer');
          return reply;
        },
      });
      for await(const _ of events){}
      const result=await events.result();
      expect(result.stopReason).toBe('stop');
      expect(result.usage.cost.total).toBe(0.0123);
      expect(requests).toHaveLength(1);
      expect(requests[0].url).toBe('http://127.0.0.1:20128/v1/chat/completions');
      expect(requests[0].redirect).toBe('manual');
      expectProtected(requests[0].headers,childId);
      expect(await inspected(other,'last 10')).toEqual([]);
      const main={requestId:'parent-answer',agent:'main',sessionTag:expectedTag(parentId)};
      const history=await inspected(parent,'last 10');
      expect(history).toMatchObject([{
        requestId:'worker-answer',agent:'sub',sessionTag:expectedTag(childId),requestedModel:chatRow.id,
        observedResponses:1,cost:{source:'reported',usd:0.0123},
      },main]);
      expect(await inspected(parent)).toEqual([history[1]]);
      expect(JSON.parse(await parent.command('requests latest'))).toMatchObject(main);
      expect(JSON.parse(await parent.command('usage sessions','current'))).toMatchObject({sessions:[{id:'as_parent'}]});
      expect(sessionQueries).toEqual([expectedTag(parentId)]);
    });
  });
},15000);

test('a child handoff without parentSessionId belongs to the child, not the first active binding',async()=>{
  await withNativeRegistry(async(registry,bind)=>{
    const parentId='handoff-parent',childId='handoff-child';
    const parent=await bind(parentId,privateEnv);
    const child=await bind(childId,privateEnv,nativeCatalog,'sub');
    await nativeRequest(registry,'parent-answer',parentId);
    await nativeRequest(registry,'child-answer',childId,parentId);
    const sideId=`${childId}:side:${Snowflake.formatParts(0xabcdef,3)}`;
    const headers=await nativeRequest(registry,'handoff-answer',sideId);
    expectPrivate(headers);
    expect(headers.get('x-omniroute-session-id')).toBe(expectedTag(sideId));
    expect(JSON.parse(await parent.command('requests latest')).requestId).toBe('parent-answer');
    expect(JSON.parse(await child.command('requests latest'))).toMatchObject({
      requestId:'handoff-answer',agent:'sub',sessionTag:expectedTag(sideId),
    });
    expect((await inspected(parent)).map(row=>row.requestId)).toEqual(['parent-answer']);
    expect((await inspected(child)).map(row=>[row.requestId,row.agent])).toEqual([
      ['handoff-answer','sub'],['child-answer','sub'],
    ]);
  });
},10000);

test('/fresh and /clear rotate current diagnostics and session credentials without letting side calls take over',async()=>{
  await withNativeRegistry(async(registry,bind)=>{
    const transcript='fixed-transcript';
    const fresh='01965a7d-0800-7000-8000-000000000001',cleared='01965a7d-0800-7000-8000-000000000002';
    const calls:{path:string;tag:string|null;authorization:string|null}[]=[];
    const gateway:typeof fetch=async(input,init)=>{
      const request=new Request(input,init),url=new URL(request.url);
      if(url.pathname==='/v1/models')return nativeCatalog();
      const tag=url.searchParams.get('clientSessionId');
      calls.push({path:url.pathname,tag,authorization:request.headers.get('authorization')});
      return Response.json({sessions:[{id:'as_current',clientSessionId:tag,costUsd:0.25}],total:1,limit:20,offset:0});
    };
    const primary=await bind(transcript,privateEnv,gateway);
    // A provider can pin different credentials to each OMP wire session.
    registry.getApiKeyForProvider=async(provider,id)=>provider!=='omniroute'?undefined:
      id===fresh?'fixture-fresh':id===cleared?'fixture-cleared':'fixture-transcript';
    const sessionCommands=[['usage sessions','current'],['usage spend','session']] as const;
    const checkUnavailable=async()=>{
      for(const [name,args] of sessionCommands){
        const output=await primary.command(name,args);
        expect(calls).toEqual([]);
        expect(output).toMatch(/session.*unavailable/i);
      }
    };
    const checkCurrent=async(id:string,key:string)=>{
      for(const [name,args] of sessionCommands){
        const output=await primary.command(name,args);
        expect(calls.splice(0)).toEqual([{path:'/v1/me/sessions',tag:expectedTag(id),authorization:`Bearer ${key}`}]);
        expect(JSON.parse(output)).toMatchObject(args==='current'?{sessions:[{id:'as_current'}]}:{summary:{costUsd:0.25}});
      }
    };
    await primary.beginTurn();
    await primary.completeTurn('original-answer',transcript);
    await checkCurrent(transcript,'fixture-transcript');
    // Neither in-place reset emits a session switch or changes getSessionId().
    primary.fresh();
    await checkUnavailable();
    await primary.beginTurn();
    await checkUnavailable();
    const afterFresh=await primary.completeTurn('fresh-answer',fresh);
    expect(afterFresh.get('x-omniroute-session-id')).toBe(expectedTag(fresh));
    await nativeRequest(registry,'handoff-after-fresh',`${fresh}:side:${Snowflake.formatParts(0xabcdef,4)}`);
    await checkCurrent(fresh,'fixture-fresh');

    const child=await bind('rotation-child',privateEnv,gateway,'sub');
    await nativeRequest(registry,'child-before-clear','rotation-child',fresh);
    await primary.clear();
    await checkUnavailable();
    await primary.beginTurn();
    await checkUnavailable();
    const afterClear=await primary.completeTurn('clear-answer',cleared);
    expect(afterClear.get('x-omniroute-session-id')).toBe(expectedTag(cleared));
    await nativeRequest(registry,'title-after-clear','title-after-reset',cleared);
    await checkCurrent(cleared,'fixture-cleared');
    expect((await inspected(child)).map(row=>row.requestId)).toEqual(['child-before-clear']);
  });
},15000);

test('branching resets current inspection and ignores a late completion from the old transcript',async()=>{
  await withNativeRegistry(async(registry,bind)=>{
    const original='transcript-before-branch',branch='transcript-after-branch';
    const session=await bind(original,privateEnv);
    await nativeRequest(registry,'before-branch',original);
    expect(JSON.parse(await session.command('requests latest')).requestId).toBe('before-branch');
    const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
    const late=nativeExchange(registry.find('omniroute',chatRow.id)!,'late-answer',{
      sessionId:original,onResponse:async()=>{entered.resolve();await release.promise;},
    });
    try {
      await Promise.race([entered.promise,late.then(()=>{throw new Error('Expected a pending response before branching');})]);
      await session.branch(branch);
      expect(await session.command('requests latest')).toMatch(/no inspected chat request/i);
      expect(await inspected(session)).toEqual([]);
    } finally {
      release.resolve();
      await late;
    }
    expect(await session.command('requests latest')).toMatch(/no inspected chat request/i);
    expect((await inspected(session,'last 10')).map(row=>row.requestId)).not.toContain('late-answer');
    expectPrivate(await nativeRequest(registry,'branch-answer',branch));
    expect(await inspected(session)).toMatchObject([{requestId:'branch-answer',sessionTag:expectedTag(branch)}]);
  });
},10000);

test('a missing legacy selection cannot leave another session with a bare native transport',async()=>{
  await withNativeRegistry(async(registry,bind)=>{
    const parent=await bind('retained-parent',privateEnv,nativeCatalog,'main',legacyRow.id);
    expect(await parent.command('status')).toMatch(/selected model: missing|absent from the latest/i);
    const childId='native-child';
    const child=await bind(childId,privateEnv,nativeCatalog,'sub',chatRow.id);
    const target=registry.find('omniroute',chatRow.id);
    expect(target?.api).toBe('openai-completions');
    await child.beginTurn();
    const answer=await privateChatOrRefusal(child,target!,'mixed-answer',{sessionId:childId,parentSessionId:'retained-parent'});
    if(!answer)return;
    expect(await inspected(child)).toMatchObject([{
      requestId:'mixed-answer',agent:'sub',requestedModel:chatRow.id,observedResponses:1,cost:{source:'reported',usd:0.0123},
    }]);
    expect(await inspected(parent)).toEqual([]);
  },seedNativeChat);
},10000);

test('sticky native Messages sends no raw Claude, generic or OmniRoute session id',async()=>{
  await withNativeRegistry(async(registry,bind)=>{
    const sessionId='raw-claude-session';const parentId='raw-parent-session';
    await bind(sessionId,{OMNIROUTE_STICKY_SESSIONS:'true'});
    const sent=await nativeRequest(registry,'sticky-messages',sessionId,parentId,true);
    const tag=sent.get('x-omniroute-session-id');
    expect(sent.has('x-app')).toBe(false);
    expect(sent.has('anthropic-dangerous-direct-browser-access')).toBe(false);
    expect(sent.get('authorization')).toBe('Bearer fixture-key');
    expect(sent.get('anthropic-version')).toBe('2023-06-01');
    expect(tag).toMatch(/^omp-[a-f0-9]{32}$/);expect(sent.get('x-session-id')).toBe(tag);
    if(sent.has('x-claude-code-session-id'))expect(sent.get('x-claude-code-session-id')).toBe(tag);
  });
},10000);

test('upgrading with an old catalog preserves chat during discovery outage and restores native tiers after recovery',async()=>{
  const root=await mkdtemp(join(tmpdir(),'omp-tier-upgrade-'));
  const row={id:'cx/gpt-6.1-sol',pricing:{input:1,output:2}};
  const env={OMNIROUTE_BASE_URL:'https://router.example/v1',OMNIROUTE_API_KEY:'fixture-key',OMNIROUTE_REPORTED_COST:'true'};
  const cacheDbPath=join(root,'models.db');
  let auth:AuthStorage|undefined;let registry:ModelRegistry|undefined;
  const handlers=new Map<string,Function>();const commands=new Map<string,any>();
  let selected:Model|undefined;let unavailable=false;let notice='';
  const ctx={models:{current:()=>selected},get modelRegistry(){return registry;},isIdle:()=>true,hasUI:false,
    ui:{notify:(message:string)=>{notice=message;}},setInterval:()=>1,clearTimer:()=>{}};
  const pi={on:(name:string,handler:Function)=>handlers.set(name,handler),
    registerCommand:(name:string,command:any)=>commands.set(name,command),
    registerProvider:(name:string,config:ProviderConfig)=>registry!.registerProvider(name,{
      ...config,...(config.apiKey?{apiKey:'fixture-key'}:{}),
    },'omniroute-upgrade'),
    setModel:async(next:Model)=>{selected=next;return true;}};
  const discover=async()=>unavailable?new Response(null,{status:503}):Response.json({data:[row]});
  const request=async(serviceTier?:'priority')=>{
    let tier:unknown;let dispatches=0;let fetches=0;
    const events=streamSimple(selected!,context,{apiKey:'fixture-key',serviceTier,maxInFlightRequests:{omniroute:1},
      beforeDispatch:()=>{dispatches++;},signal:AbortSignal.timeout(1500),fetch:async(_url,init)=>{
        fetches++;tier=JSON.parse(String(init?.body)).service_tier;
        expect(init?.redirect).toBe('manual');
        return new Response(frame({id:'r',choices:[{index:0,delta:{content:'ok'},finish_reason:'stop'}],...(serviceTier?{service_tier:'default'}:{}),usage:{prompt_tokens:1,completion_tokens:1,total_tokens:2,cost:0.0123}})+'data: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
      }});
    for await(const _ of events){}
    const result=await events.result();
    expect(result.stopReason).toBe('stop');expect(result.usage.cost.total).toBe(0.0123);
    expect(tier).toBe(serviceTier);expect(fetches).toBe(1);expect(dispatches).toBe(1);
    await commands.get('omniroute').handler('requests latest',ctx);
    const inspection=JSON.parse(notice);
    expect(inspection.requestedTier).toBe(serviceTier??'not-requested');
    expect(inspection.servedTier).toBe(serviceTier?'default':'unknown');
  };
  try {
    auth=await AuthStorage.create(join(root,'auth.db'));
    auth.keys.setResolver(async()=> 'fixture-key');
    registry=new ModelRegistry(auth,join(root,'models.yml'),{cacheDbPath,ignoreLocalModelConfig:true});
    await installOmniRoute(pi as unknown as ExtensionAPI,env,discover,streamOmniRoute);
    await registry.refreshRuntimeProviders('online');
    expect(registry.find('omniroute',row.id)?.api).toBe('openai-completions');
    registry.unregisterProvider('omniroute');unregisterCustomApis('omniroute-upgrade');
    unavailable=true;
    registry=new ModelRegistry(auth,join(root,'models.yml'),{cacheDbPath,ignoreLocalModelConfig:true});
    await installOmniRoute(pi as unknown as ExtensionAPI,env,discover);
    await registry.refreshRuntimeProviders('offline');
    selected=registry.find('omniroute',row.id);
    await handlers.get('session_start')!({},ctx);
    await request();
    unavailable=false;
    await commands.get('omniroute').handler('status refresh',ctx);
    expect(selected?.api).toBe('openai-completions');
    await request('priority');
  } finally {
    await handlers.get('session_shutdown')?.({},ctx);
    registry?.unregisterProvider('omniroute');unregisterCustomApis('omniroute-upgrade');auth?.close();
    await rm(root,{recursive:true,force:true});
  }
},10000);

for(const inspect of ['true','false'] as const) {
test(`thinking off sends reasoning_effort none only for rows advertising a none tier, and the image budget reaches the host row (inspection ${inspect})`,async()=>{
  const root=await mkdtemp(join(tmpdir(),'omp-thinking-off-'));
  let auth:AuthStorage|undefined;let registry:ModelRegistry|undefined;
  const handlers=new Map<string,Function>();
  const sourceId=`omniroute-thinking-off-${inspect}`;
  const rows=[
    {id:'with-none',context_length:8192,max_output_tokens:1024,input_modalities:['text','image'],capabilities:{reasoning:true,tool_calling:true,effort_tiers:['none','low','high']},pricing:{input:1,output:2}},
    {id:'without-none',context_length:8192,max_output_tokens:1024,input_modalities:['text'],capabilities:{reasoning:true,tool_calling:true,effort_tiers:['low','high']},pricing:{input:1,output:2}},
  ];
  const ctx:Record<string,unknown>={models:{current:()=>undefined},isIdle:()=>true,hasUI:false,ui:{notify:()=>{}},setInterval:()=>1,clearTimer:()=>{}};
  // The host copies imageCountBudget onto the row it runs; its public Model type omits the field.
  const budgetOf=(model:object|undefined)=>model&&'imageCountBudget' in model&&typeof model.imageCountBudget==='number'?model.imageCountBudget:undefined;
  try {
    auth=await AuthStorage.create(join(root,'auth.db'));
    registry=new ModelRegistry(auth,join(root,'models.yml'),{
      ignoreLocalModelConfig:true,cacheDbPath:join(root,'models.db'),
      fetch:async()=>{throw new Error('Unexpected registry network request');},
    });
    ctx.modelRegistry=registry;
    const pi={
      on:(name:string,handler:Function)=>handlers.set(name,handler),
      registerCommand:()=>{},
      registerProvider:(name:string,config:ProviderConfig)=>registry!.registerProvider(name,{...config,apiKey:'fixture-key'},sourceId),
      setModel:async()=>true,
    };
    await installOmniRoute(pi as unknown as ExtensionAPI,{
      OMNIROUTE_BASE_URL:'https://router.example/v1',OMNIROUTE_API_KEY:'fixture-key',OMNIROUTE_INSPECT_REQUESTS:inspect,OMNIROUTE_IMAGE_COUNT_BUDGET:'40',
    },async()=>Response.json({data:rows}));
    await handlers.get('session_start')!({},ctx);
    const bodies:Record<string,Record<string,unknown>>={};
    for(const row of rows) {
      const hostModel=registry.find('omniroute',row.id);
      expect(hostModel?.api).toBe('openai-completions');
      const events=streamSimple(hostModel!,context,{
        apiKey:'fixture-key',disableReasoning:true,signal:AbortSignal.timeout(1500),
        fetch:async(_url,init)=>{
          bodies[row.id]=JSON.parse(String(init?.body));
          return new Response(frame({id:'r',object:'chat.completion.chunk',choices:[{index:0,delta:{role:'assistant',content:'ok'},finish_reason:null}]})+
            frame({id:'r',object:'chat.completion.chunk',choices:[{index:0,delta:{},finish_reason:'stop'}]})+'data: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
        },
      });
      for await(const _ of events){}
      expect((await events.result()).stopReason).toBe('stop');
    }
    expect(bodies['with-none'].reasoning_effort).toBe('none');
    expect(bodies['without-none'].reasoning_effort).toBe('low');
    expect(budgetOf(registry.find('omniroute','with-none'))).toBe(40);
    expect(budgetOf(registry.find('omniroute','without-none'))).toBeUndefined();
  } finally {
    await handlers.get('session_shutdown')?.({},ctx);
    registry?.unregisterProvider('omniroute');unregisterCustomApis(sourceId);auth?.close();
    await rm(root,{recursive:true,force:true});
  }
},10000);
}

for(const inspect of ['true','false'] as const) {
test(`a selected effort reaches the gateway as reasoning_effort in one request (inspection ${inspect})`,async()=>{
  const root=await mkdtemp(join(tmpdir(),'omp-selected-effort-'));
  let auth:AuthStorage|undefined;let registry:ModelRegistry|undefined;
  const handlers=new Map<string,Function>();
  const sourceId=`omniroute-effort-${inspect}`;
  const cases=[
    {id:'vendor/plain',effort:'high',tiers:['low','high']},
    {id:'grok-build-0.1',effort:'xhigh',tiers:['low','medium','high','xhigh']},
    {id:'openrouter/x-ai/grok-4.20',effort:'max',tiers:['none','low','medium','high','xhigh','max']},
    {id:'qwen3.8-27b',effort:'high',tiers:['low','medium','high']},
    {id:'openrouter/xiaomi/mimo-v2.6-flash-mopd',effort:'xhigh',tiers:['low','medium','high','xhigh']},
  ];
  const rows=cases.map(c=>({id:c.id,context_length:8192,max_output_tokens:1024,input_modalities:['text'],capabilities:{reasoning:true,tool_calling:true,effort_tiers:c.tiers},pricing:{input:1,output:2}}));
  const ctx:Record<string,unknown>={models:{current:()=>undefined},isIdle:()=>true,hasUI:false,ui:{notify:()=>{}},setInterval:()=>1,clearTimer:()=>{}};
  try {
    auth=await AuthStorage.create(join(root,'auth.db'));
    registry=new ModelRegistry(auth,join(root,'models.yml'),{
      ignoreLocalModelConfig:true,cacheDbPath:join(root,'models.db'),
      fetch:async()=>{throw new Error('Unexpected registry network request');},
    });
    ctx.modelRegistry=registry;
    const pi={
      on:(name:string,handler:Function)=>handlers.set(name,handler),
      registerCommand:()=>{},
      registerProvider:(name:string,config:ProviderConfig)=>registry!.registerProvider(name,{...config,apiKey:'fixture-key'},sourceId),
      setModel:async()=>true,
    };
    await installOmniRoute(pi as unknown as ExtensionAPI,{
      OMNIROUTE_BASE_URL:'https://router.example/v1',OMNIROUTE_API_KEY:'fixture-key',OMNIROUTE_INSPECT_REQUESTS:inspect,
    },async()=>Response.json({data:rows}));
    await handlers.get('session_start')!({},ctx);
    const observed=[];
    for(const c of cases) {
      const bodies:Record<string,unknown>[]=[];
      const hostModel=registry.find('omniroute',c.id);
      const events=streamSimple(hostModel!,context,{
        apiKey:'fixture-key',reasoning:c.effort as Effort,signal:AbortSignal.timeout(3000),
        fetch:async(_url,init)=>{
          bodies.push(JSON.parse(String(init?.body)));
          return new Response(frame({id:'r',object:'chat.completion.chunk',choices:[{index:0,delta:{role:'assistant',content:'ok'},finish_reason:null}]})+
            frame({id:'r',object:'chat.completion.chunk',choices:[{index:0,delta:{},finish_reason:'stop'}]})+'data: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
        },
      });
      for await(const _ of events){}
      expect((await events.result()).stopReason).toBe('stop');
      observed.push({id:c.id,requests:bodies.length,effort:bodies.at(-1)?.reasoning_effort??null,enableThinking:Object.hasOwn(bodies.at(-1)??{},'enable_thinking')});
    }
    expect(observed).toEqual(cases.map(c=>({id:c.id,requests:1,effort:c.effort,enableThinking:false})));
  } finally {
    await handlers.get('session_shutdown')?.({},ctx);
    registry?.unregisterProvider('omniroute');unregisterCustomApis(sourceId);auth?.close();
    await rm(root,{recursive:true,force:true});
  }
},15000);
}

test('response metadata forwards credentialId without retaining it in request history or accepting body router models',async()=>{
  const baseUrl='http://127.0.0.1:20128/v1';
  await withNativeRegistry(async(registry,bind)=>{
    const {credentials,keys}=registry.authStorage;
    keys.setResolver(async value=>value);
    await credentials.set('omniroute',[{type:'api_key',source:'login',key:'fixture-key'}]);
    const [stored]=credentials.list('omniroute');
    expect(typeof stored?.id).toBe('number');
    const binding=await bind('cred-meta',{OMNIROUTE_BASE_URL:baseUrl},async()=>Response.json({data:[chatRow]}),'main',undefined,{storedAuth:true});
    const target=registry.find('omniroute',chatRow.id)!;
    const responseCredentials:(number|undefined)[]=[];
    const run=async(headers:Record<string,string>)=>{
      const chunk={id:'chatcmpl-cred',object:'chat.completion.chunk',created:1,model:'body-spoofed-model'};
      const sse=frame({...chunk,choices:[{index:0,delta:{role:'assistant',content:'ok'},finish_reason:null}]})+
        frame({...chunk,choices:[{index:0,delta:{},finish_reason:'stop'}],usage:{prompt_tokens:10,completion_tokens:2,total_tokens:12}})+'data: [DONE]\n\n';
      const events=streamSimple(target,context,{
        apiKey:registry.resolver(target,'cred-meta'),sessionId:'cred-meta',signal:AbortSignal.timeout(2500),
        onResponse:(meta)=>{responseCredentials.push(meta.credentialId);},
        fetch:async()=>new Response(sse,{headers:{'content-type':'text/event-stream',...headers}}),
      });
      for await(const _ of events){}
      return events.result();
    };
    const withoutHeader=await run({});
    expect(withoutHeader.stopReason).toBe('stop');
    expect(withoutHeader.credentialId).toBe(stored.id);
    expect(withoutHeader.upstreamModel).toBeUndefined();
    const withHeader=await run({'x-omniroute-model':'gateway-attested-model'});
    expect(withHeader.credentialId).toBe(stored.id);
    expect(withHeader.upstreamModel).toBe('gateway-attested-model');
    expect(responseCredentials).toEqual([stored.id,stored.id]);
    const latest=await binding.command('requests latest');
    expect(JSON.parse(latest)).not.toHaveProperty('credentialId');
    expect(latest).not.toContain('credentialId');
  },undefined,'live',async root=>{
    await pinGateway(root,baseUrl);
    return (pi,env,fetchImpl,adapter)=>installOmniRoute(pi,env,fetchImpl,adapter,
      {agentDir:root,profilesDir:join(root,'profiles'),name:'test',broker:false});
  });
},10000);

test('StreamOptions.oneOff tags background priority when enabled and stays backward-compatible when omitted',async()=>{
  const run=async(backgroundPriority:boolean,oneOff?:boolean)=>{
    let priority:string|null=null;
    const adapter=createOmniRouteStream({
      getSettings:()=>({...noControls,reportedCost:false,inspectRequests:false,backgroundPriority}),
    });
    const events=adapter(model,context,{
      apiKey:'fixture-key',
      ...(oneOff===undefined?{}:{oneOff}),
      fetch:async(_url,init)=>{
        priority=new Headers(init?.headers).get('x-omniroute-priority');
        return new Response(frame({id:'r',choices:[{index:0,delta:{content:'ok'},finish_reason:'stop'}],
          usage:{prompt_tokens:1,completion_tokens:1,total_tokens:2}})+'data: [DONE]\n\n',
        {headers:{'content-type':'text/event-stream'}});
      },
    });
    for await(const _ of events){}
    expect((await events.result()).stopReason).toBe('stop');
    return priority;
  };
  expect(await run(true,true)).toBe('background');
  expect(await run(true,false)).toBeNull();
  expect(await run(true,undefined)).toBeNull();
  expect(await run(false,true)).toBeNull();
},10000);

test('StreamOptions.oneOff excludes one-off calls sharing the primary wire ID from primary diagnostics',async()=>{
  await withNativeRegistry(async(_registry,bind)=>{
    const sessionId='oneoff-primary-gate';
    const owner=await bind(sessionId,{OMNIROUTE_BACKGROUND_PRIORITY:'true'});
    await owner.beginTurn();
    // Establish primary turn diagnostics with a normal foreground request.
    const primaryHeaders=await owner.completeTurn('primary-normal',sessionId);
    expect(primaryHeaders.get('x-omniroute-priority')).toBeNull();

    // A one-off call reusing the primary wire ID + providerSessionState + stallSignal must:
    // 1. carry X-OmniRoute-Priority: background when OMNIROUTE_BACKGROUND_PRIORITY=true, and
    // 2. NOT trigger primary modelRejection diagnostics even on a model_not_supported 400.
    // Note: use stream() directly because OMP 19.8.12's streamSimple/mapOptionsForApi only
    // forwards oneOff on antigravity-acp and custom APIs; stream() forwards it to ProviderHooks.
    let oneOffPriority:string|null=null;
    await owner.traceTurn(sessionId,async(target,options)=>{
      const events=stream(target,context,{
        ...options,
        apiKey:'fixture-key',
        oneOff:true,
        signal:AbortSignal.timeout(2500),
        fetch:async(_url,init)=>{
          oneOffPriority=new Headers(init?.headers).get('x-omniroute-priority');
          return Response.json(
            {error:{code:'model_not_supported',message:'one-off model unavailable'}},
            {status:400},
          );
        },
      });
      for await(const _ of events){}
      const result=await events.result();
      expect(result.stopReason).toBe('error');
    });
    expect(oneOffPriority).toBe('background');
    // Status must NOT claim the selected model was rejected by the gateway (primary-only diagnostic).
    const status=await owner.command('status');
    expect(status).not.toMatch(/gateway rejected|rejected by the gateway|model_not_supported/i);
  });
},10000);

test('stickySessions pseudonymizes cacheAffinitySessionId on OpenAI lanes, clears it on Messages, and always redacts it',async()=>{
  const rawSession='raw-fork-child-uuid-9991';
  const rawAffinity='raw-cache-affinity-uuid-7773';
  const expectedAffinityTag=expectedTag(rawAffinity);
  const seenOptions:Record<string,{cacheAffinitySessionId?:string;promptCacheKey?:string;metadataUserId?:unknown}>={};
  // 1. Verify exact native options forwarded to each transport under stickySessions=true.
  const observations:RequestRecord[]=[];
  const adapter=createOmniRouteStream({
    getSettings:()=>({...noControls,reportedCost:false,inspectRequests:true,stickySessions:true}),
    onRequest:r=>observations.push(r),
  },{
    streamOpenAICompletions:(target,_ctx,opts)=>{
      seenOptions['openai-completions']={cacheAffinitySessionId:opts?.cacheAffinitySessionId,promptCacheKey:opts?.promptCacheKey,metadataUserId:opts?.metadata?.user_id};
      return builtins.streamOpenAICompletions(target,context,{...opts,fetch:async(url,init)=>opts!.fetch!(url,init)});
    },
    streamOpenAIResponses:(_target,_ctx,opts)=>{
      seenOptions['openai-responses']={cacheAffinitySessionId:opts?.cacheAffinitySessionId,promptCacheKey:opts?.promptCacheKey,metadataUserId:opts?.metadata?.user_id};
      return builtins.streamOpenAICompletions({...model,baseUrl:'http://127.0.0.1:20128/v1'},context,{apiKey:'fixture-key',fetch:opts!.fetch});
    },
    streamAnthropic:(_target,_ctx,opts)=>{
      seenOptions['anthropic-messages']={cacheAffinitySessionId:opts?.cacheAffinitySessionId,promptCacheKey:opts?.promptCacheKey,metadataUserId:opts?.metadata?.user_id};
      return builtins.streamOpenAICompletions({...model,baseUrl:'http://127.0.0.1:20128/v1'},context,{apiKey:'fixture-key',fetch:opts!.fetch});
    },
  });
  const okReply=()=>new Response(
    frame({id:'r',choices:[{index:0,delta:{content:'ok'},finish_reason:'stop'}],usage:{prompt_tokens:1,completion_tokens:1,total_tokens:2}})+'data: [DONE]\n\n',
    {headers:{'content-type':'text/event-stream','x-omniroute-model':`leak/${rawAffinity}`,'x-omniroute-decision':`affinity=${rawAffinity}`}},
  );
  const models:Model<any>[]=[
    {...model,api:'openai-completions',baseUrl:'http://127.0.0.1:20128/v1'},
    buildModel({...model,id:'fixture-resp',api:'openai-responses',baseUrl:'http://127.0.0.1:20128/v1'}),
    buildModel({...model,id:'cc/claude-sonnet-5-5',api:'anthropic-messages',baseUrl:'http://127.0.0.1:20128/v1'}),
  ];
  for(const target of models){
    const events=adapter(target,context,{
      apiKey:'fixture-key',
      sessionId:rawSession,
      cacheAffinitySessionId:rawAffinity,
      promptCacheKey:rawAffinity,
      metadata:{user_id:JSON.stringify({session_id:rawAffinity})},
      fetch:async()=>okReply(),
    });
    for await(const _ of events){}
    const res=await events.result();
    expect(res.stopReason).toBe('stop');
    expect(res.upstreamModel).toBeUndefined();
  }
  expect(seenOptions['openai-completions']).toEqual({
    cacheAffinitySessionId:expectedAffinityTag,
    promptCacheKey:expectedAffinityTag,
    metadataUserId:JSON.stringify({session_id:expectedAffinityTag}),
  });
  expect(seenOptions['openai-responses']).toEqual({
    cacheAffinitySessionId:expectedAffinityTag,
    promptCacheKey:expectedAffinityTag,
    metadataUserId:JSON.stringify({session_id:expectedAffinityTag}),
  });
  expect(seenOptions['anthropic-messages']).toEqual({
    cacheAffinitySessionId:undefined,
    promptCacheKey:expectedAffinityTag,
    metadataUserId:JSON.stringify({session_id:expectedAffinityTag}),
  });
  expect(observations).toHaveLength(3);
  for(const rec of observations){
    expect(JSON.stringify(rec)).not.toContain(rawAffinity);
    expect(JSON.stringify(rec)).not.toContain(rawSession);
  }

  // 2. Verify real builtins wire requests never leak raw cacheAffinitySessionId under stickySessions=true,
  //    and reflected headers still redact it even when stickySessions=false.
  const sentHeaders:Headers[]=[];
  const sentBodies:string[]=[];
  const realAdapter=createOmniRouteStream({
    getSettings:()=>({...noControls,reportedCost:false,inspectRequests:true,stickySessions:true}),
  });
  for(const target of [
    {...model,api:'openai-completions',baseUrl:'http://127.0.0.1:20128/v1'},
    buildModel({...model,id:'cc/claude-sonnet-5-5',api:'anthropic-messages',baseUrl:'http://127.0.0.1:20128/v1'}),
  ] as Model<any>[]){
    const events=realAdapter(target,context,{
      apiKey:'fixture-key',
      sessionId:rawSession,
      cacheAffinitySessionId:rawAffinity,
      fetch:async(_url,init)=>{
        sentHeaders.push(new Headers(init?.headers));
        sentBodies.push(typeof init?.body==='string'?init.body:'');
        if(target.api==='anthropic-messages'){
          return new Response(
            'event: message_start\ndata: {"type":"message_start","message":{"id":"m1","type":"message","role":"assistant","model":"cc/claude-sonnet-5-5","content":[],"usage":{"input_tokens":1,"output_tokens":0}}}\n\n'+
            'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\n'+
            'event: message_stop\ndata: {"type":"message_stop"}\n\n',
            {headers:{'content-type':'text/event-stream'}},
          );
        }
        return okReply();
      },
    });
    for await(const _ of events){}
    expect((await events.result()).stopReason).toBe('stop');
  }
  for(const h of sentHeaders)expect(JSON.stringify([...h.entries()])).not.toContain(rawAffinity);
  for(const b of sentBodies)expect(b).not.toContain(rawAffinity);

  let nonStickyRecord:RequestRecord|undefined;
  const nonSticky=createOmniRouteStream({
    getSettings:()=>({...noControls,reportedCost:false,inspectRequests:true,stickySessions:false}),
    onRequest:r=>{nonStickyRecord=r;},
  });
  const nonStickyEvents=nonSticky({...model,baseUrl:'http://127.0.0.1:20128/v1'},context,{
    apiKey:'fixture-key',
    cacheAffinitySessionId:rawAffinity,
    fetch:async()=>okReply(),
  });
  for await(const _ of nonStickyEvents){}
  expect((await nonStickyEvents.result()).upstreamModel).toBeUndefined();
  expect(JSON.stringify(nonStickyRecord)).not.toContain(rawAffinity);
},10000);

test('chat responses attribute HTTP 410 model_shutdown and 404 model_not_found cleanly without misclassifying other statuses',async()=>{
  for(const [status,body,expectedCode,expectedMessage] of [
    [410,{error:{code:'model_shutdown',message:'private-shutdown-detail'}},'model_shutdown',MODEL_SHUTDOWN_MESSAGE],
    [410,{code:'model_shutdown',message:'private-shutdown-top'},'model_shutdown',MODEL_SHUTDOWN_MESSAGE],
    [404,{error:{code:'model_not_found',message:'private-not-found-detail'}},'model_not_found',MODEL_NOT_FOUND_MESSAGE],
    [404,{error:{code:'not_found',message:'unrelated-404'}},undefined,undefined],
    [410,{error:{code:'PROVIDER_RETIRED',message:'unrelated-410'}},undefined,undefined],
  ] as const){
    let observed:RequestRecord|undefined;
    const adapter=createOmniRouteStream({
      getSettings:()=>({...noControls,reportedCost:false,inspectRequests:true}),
      onRequest:r=>{observed=r;},
    });
    const events=adapter({...model,baseUrl:'http://127.0.0.1:20128/v1'},context,{
      apiKey:'fixture-key',
      maxHttpAttempts:1,
      signal:AbortSignal.timeout(2500),
      fetch:async()=>Response.json(body,{status}),
    });
    let errorEvent:AssistantMessage|undefined;
    for await(const event of events)if(event.type==='error')errorEvent=event.error;
    const result=await events.result();
    expect(result.stopReason).toBe('error');
    if(expectedCode){
      expect(result.errorMessage).toBe(expectedMessage);
      expect(result.errorClassificationMessage).toBe(expectedMessage);
      expect(result.errorId).toBe(status);
      expect(errorEvent?.errorMessage).toBe(expectedMessage);
      expect(observed?.gatewayErrorCode).toBe(expectedCode);
      expect(JSON.stringify(observed)).not.toContain('private-');
    }else{
      expect(observed?.gatewayErrorCode).toBeUndefined();
      expect(result.errorMessage).not.toMatch(/model_shutdown|model_not_found/);
    }
  }
},10000);

test('parallel magic-edit:<uuid> calls succeed after stateful main turn with concurrent subagent, pseudonymize wire IDs, tag background priority, and preserve primary state',async()=>{
  await withNativeRegistry(async(registry,bind)=>{
    const mainId='01965a7d-0800-7000-8000-000000000071';
    const subId='01965a7d-0800-7000-8000-000000000072';
    const settings={OMNIROUTE_STICKY_SESSIONS:'true',OMNIROUTE_BACKGROUND_PRIORITY:'true'};
    const main=await bind(mainId,settings);
    const sub=await bind(subId,settings,nativeCatalog,'sub');
    const target=registry.find('omniroute',chatRow.id)!;

    // Stateful interactive turns on both main and concurrent subagent.
    await main.beginTurn();
    const firstTurnHeaders=await main.completeTurn('main-turn-1',mainId);
    expect(firstTurnHeaders.get('x-omniroute-priority')).toBeNull();
    expect(firstTurnHeaders.get('x-session-id')).toBe(expectedTag(mainId));

    await sub.beginTurn();
    const subTurnHeaders=await sub.completeTurn('sub-turn-1',subId);
    expect(subTurnHeaders.get('x-omniroute-priority')).toBe('background');

    // Dispatch parallel magic-edit:<uuid> requests with fresh unowned Maps and no parent/stallSignal.
    const magicIds=[`magic-edit:${crypto.randomUUID()}`,`magic-edit:${crypto.randomUUID()}`] as const;
    const wireSeen=await Promise.all(magicIds.map(async magicId=>{
      let headers!:Headers,rawBody='';
      const events=streamSimple(target,context,{
        apiKey:'fixture-key',
        sessionId:magicId,
        providerSessionState:new Map(),
        cacheRetention:'short',
        signal:AbortSignal.timeout(2500),
        fetch:async(_url,init)=>{
          headers=new Headers(init?.headers);
          rawBody=String(init?.body??'');
          return new Response(
            frame({id:'m',choices:[{index:0,delta:{content:'edited'},finish_reason:'stop'}],
              usage:{prompt_tokens:4,completion_tokens:2,total_tokens:6}})+'data: [DONE]\n\n',
            {headers:{'content-type':'text/event-stream'}},
          );
        },
      });
      for await(const _ of events){}
      expect((await events.result()).stopReason).toBe('stop');
      return {magicId,headers,rawBody};
    }));

    expect(wireSeen[0].headers.get('x-session-id')).toBe(expectedTag(magicIds[0]));
    expect(wireSeen[1].headers.get('x-session-id')).toBe(expectedTag(magicIds[1]));
    expect(wireSeen[0].headers.get('x-session-id')).not.toBe(wireSeen[1].headers.get('x-session-id'));
    for(const {magicId,headers,rawBody} of wireSeen){
      expect(headers.get('x-omniroute-session-id')).toBe(expectedTag(magicId));
      expect(headers.get('x-omniroute-priority')).toBe('background');
      const serialized=JSON.stringify([...headers.entries()])+rawBody;
      expect(serialized).not.toContain(magicId);
      expect(serialized).not.toContain('magic-edit:');
    }

    // Spoofed magic-edit with stallSignal or malformed magic-edit ID with an unowned Map must still refuse dispatch.
    for(const bad of [
      {sessionId:`magic-edit:${crypto.randomUUID()}`,providerSessionState:new Map(),stallSignal:new AbortController().signal},
      {sessionId:'magic-edit:not-a-uuid',providerSessionState:new Map()},
    ]){
      let fetched=false;
      const events=stream(target,context,{
        ...bad,
        apiKey:'fixture-key',
        signal:AbortSignal.timeout(2500),
        fetch:async()=>{fetched=true;return new Response(null,{status:500});},
      });
      await expect((async()=>{
        for await(const _ of events){}
        await events.result();
      })()).rejects.toThrow(/refusing dispatch/i);
      expect(fetched).toBe(false);
    }

    // Subsequent interactive foreground turn on main's original providerSessionState Map remains intact.
    await main.beginTurn();
    const secondTurnHeaders=await main.completeTurn('main-turn-2',mainId);
    expect(secondTurnHeaders.get('x-session-id')).toBe(expectedTag(mainId));
    expect(secondTurnHeaders.get('x-omniroute-priority')).toBeNull();
  });
},15000);

test('Chat Completions media fence blocks unattested inline video/audio and permits verified_video_input only on fresh multimodal routes',async()=>{
  await withNativeRegistry(async(registry,bind,root)=>{
    const id='gemini/gemini-3.5-flash',sessionId='chat-video-session',file=join(root,'chat-video.json');
    await writeFile(file,JSON.stringify({[id]:{verified_video_input:true}}));
    const row={id,owned_by:'gemini',root:'gemini-3.5-flash',context_length:32768,max_output_tokens:4096,
      input_modalities:['text','image','video'],capabilities:{tool_calling:true,vision:true},pricing:{input:1,output:2}};

    // 1. Default OMNIROUTE_MULTIMODAL=false blocks inline video_url even if a user modelOverride patches input:['text','image','video'].
    const gated=await bind('gated-video-session',{OMNIROUTE_MULTIMODAL:'false'},async()=>Response.json({data:[row]}));
    const patchedModel={...registry.find('omniroute',id)!,input:['text','image','video'] as any};
    let gatedFetched=false;
    const gatedEvents=streamSimple(patchedModel,{messages:[{role:'user',content:[
      {type:'text',text:'Describe clip'},
      {type:'video',data:'QUJD',mimeType:'video/mp4'} as any,
    ],timestamp:1}]},{
      apiKey:'fixture-key',sessionId:'gated-video-session',signal:AbortSignal.timeout(2500),providerRetryWait:async()=>{},
      fetch:async()=>{gatedFetched=true;return new Response(null,{status:500});},
    });
    for await(const _ of gatedEvents){}
    const gatedResult=await gatedEvents.result();
    expect(gatedResult.stopReason).toBe('error');
    expect(gatedFetched).toBe(false);
    await gated.shutdown();

    // 2. OMNIROUTE_MULTIMODAL=true + trusted verified_video_input permits inline video_url while fresh, blocks when last-good stale or audio is patched in.
    let stale=false;
    const session=await bind(sessionId,{OMNIROUTE_MULTIMODAL:'true',OMNIROUTE_OVERRIDES_FILE:file},
      async()=>Response.json({data:[row]},{headers:stale?{'x-omniroute-catalog':'last-good'}:{}}));
    const verified=registry.find('omniroute',id)!;
    expect(verified.input).toEqual(['text','image','video']);
    const sentBodies:string[]=[];
    const sendVideo=async(targetModel=verified,content:any=[{type:'text',text:'Watch'},{type:'video',data:'QUJD',mimeType:'video/mp4'}],retire=false)=>{
      const events=streamSimple(targetModel,{messages:[{role:'user',content,timestamp:1}]},{
        apiKey:'fixture-key',sessionId,signal:AbortSignal.timeout(2500),providerRetryWait:async()=>{},
        onPayload:async()=>{if(retire){stale=true;await session.periodic();}},
        fetch:async(input,init)=>{
          const body=await new Request(input,init).json();
          sentBodies.push(JSON.stringify(body.messages));
          return billingReply('chatcmpl-vid','seen',{prompt_tokens:10,completion_tokens:2,total_tokens:12});
        },
      });
      for await(const _ of events){}
      return events.result();
    };
    expect((await sendVideo()).stopReason).toBe('stop');
    expect(sentBodies[0]).toContain('"video_url"');
    // Route/model mismatch on an otherwise attested video model reports route/model/credential mismatch, not verified_video_input!
    const tamperedEvents=streamSimple(verified,{messages:[{role:'user',content:[{type:'text',text:'Watch'},{type:'video',data:'QUJD',mimeType:'video/mp4'}] as any,timestamp:1}]},{
      apiKey:'fixture-key',sessionId,signal:AbortSignal.timeout(2500),providerRetryWait:async()=>{},
      onPayload:payload=>({...(payload as Record<string,unknown>),model:'tampered/other-model'}),
      fetch:async()=>{sentBodies.push('tampered');return new Response(null,{status:500});},
    });
    for await(const _ of tamperedEvents){}
    const tamperedDenied=await tamperedEvents.result();
    expect(tamperedDenied.stopReason).toBe('error');
    expect(tamperedDenied.errorMessage).toMatch(/route, model ID, or Bearer credential did not match/i);
    expect(tamperedDenied.errorMessage).not.toMatch(/verified_video_input/i);
    expect(sentBodies).toHaveLength(1);
    // Unattested audio patched onto openai-completions is still fenced with an audio/file message (not verified_video_input)!
    const audioPatched={...verified,input:['text','image','video','audio'] as any};
    const audioDenied=await sendVideo(audioPatched,[{type:'audio',data:'QUJD',mimeType:'audio/wav'}]);
    expect(audioDenied.stopReason).toBe('error');
    expect(audioDenied.errorMessage).toMatch(/do not support inline audio or file attachments/i);
    expect(audioDenied.errorMessage).not.toMatch(/verified_video_input/i);
    expect(sentBodies).toHaveLength(1);
    // Stale last-good catalog fences video_url at dispatch with the verified_video_input guidance!
    const staleDenied=await sendVideo(verified,[{type:'video',data:'QUJD',mimeType:'video/mp4'}],true);
    expect(staleDenied.stopReason).toBe('error');
    expect(staleDenied.errorMessage).toMatch(/verified_video_input/);
    expect(sentBodies).toHaveLength(1);
  });
},15000);

test('OMP 19.8.15 extension hot-reload preserves post-/fresh wire routing for /tan & /btw, inspection history, spend guard, and active leases across module graphs',async()=>{
  await withNativeRegistry(async(registry,bind,root)=>{
    const reloadRoot=await mkdtemp(join(tmpdir(),'omp-hot-reload-graph-'));
    try {
      const reloadedInstall=await separateExtension(reloadRoot);
      const transcriptId='01965a7d-0800-7000-8000-000000000091';
      const rotatedWireId='01965a7d-0800-7000-8000-000000000092';
      const subWireId='01965a7d-0800-7000-8000-000000000093';
      let selected:Model|undefined;
      const sharedSessionManager={getSessionId:()=>transcriptId,getCwd:()=>root} as unknown as SessionManager;
      const providerSessionState:NonNullable<SimpleStreamOptions['providerSessionState']>=new Map();
      let leaseOwner:string|null=null;
      const leaseCalls:Record<string,unknown>[]=[];
      const discover:DiscoveryFetch=async(input,init)=>{
        const wire=new Request(input,init);
        if(new URL(wire.url).pathname==='/v1/session-leases'){
          leaseOwner??=wire.headers.get('X-OmniRoute-Lease-Owner');
          const body=await wire.json();
          leaseCalls.push(body);
          return Response.json({state:body.action==='release'?'RELEASED':'ACTIVE',generation:41,expiresAt:new Date(Date.now()+120000).toISOString()});
        }
        return nativeCatalog();
      };

      // Bind initial extension instance (module graph 1) manually so we can trigger `{ reason: 'reload' }` directly.
      const handlers1=new Map<string,Function>(),commands1=new Map<string,any>();
      const pending1:{name:string;config:ProviderConfig}[]=[];
      let notice1='';
      const sourceId=join(root,'index.ts');
      const ctx1:any={
        cwd:root,modelRegistry:registry,
        models:{current:()=>selected,list:()=>registry.getAvailableForProviders(new Set(['omniroute']))},
        isIdle:()=>true,hasUI:true,mode:'tui',
        agent:{kind:'main',id:'Main',name:'main',depth:0},
        sessionManager:sharedSessionManager,
        ui:{confirm:async()=>true,notify:(msg:string)=>{notice1=msg;},setStatus:()=>{}},
        setTimeout:()=>1,setInterval:()=>1,clearTimer:()=>{},
      };
      const pi1:any={
        on:(name:string,fn:Function)=>{
          const prev=handlers1.get(name);
          handlers1.set(name,prev?async(...a:unknown[])=>{await prev(...a);return fn(...a);}:fn);
        },
        registerCommand:(name:string,cmd:any)=>commands1.set(name,cmd),
        registerProvider:(name:string,cfg:ProviderConfig)=>{pending1.push({name,config:cfg});},
        setModel:async(next:Model)=>{selected=next;return true;},
      };
      const settings={
        OMNIROUTE_BASE_URL:'http://127.0.0.1:20128/v1',OMNIROUTE_API_KEY:'fixture-key',
        OMNIROUTE_REPORTED_COST:'true',OMNIROUTE_INSPECT_REQUESTS:'true',OMNIROUTE_STICKY_SESSIONS:'true',
        OMNIROUTE_LEASES:'true',OMNIROUTE_SESSION_BUDGET_USD:'1.00',OMNIROUTE_TIMEOUT_MS:'1000',
      };
      await installOmniRoute(pi1,settings,discover as typeof fetch);
      registry.syncExtensionSources([sourceId]);registry.clearSourceRegistrations(sourceId);
      for(const {name,config} of pending1)registry.registerProvider(name,{...config,...(config.apiKey?{apiKey:'fixture-key'}:{})},sourceId);
      pi1.registerProvider=(name:string,config:ProviderConfig)=>registry.registerProvider(name,{...config,...(config.apiKey?{apiKey:'fixture-key'}:{})},sourceId);
      await registry.refreshRuntimeProviders('offline');
      await handlers1.get('session_start')!({},ctx1);
      selected=registry.find('omniroute',chatRow.id);
      expect(selected).toBeDefined();

      // Run initial turn on transcriptId, then simulate /fresh rotating wire ID to rotatedWireId, run a turn + acquire lease!
      const runTracedTurn=async(handlers:Map<string,Function>,ctx:any,wireId:string,reqId:string,respHeaders:Record<string,string>={})=>{
        await handlers.get('before_agent_start')?.({type:'before_agent_start',reason:'prompt',prompt:'Hi',systemPrompt:[]},ctx);
        await handlers.get('agent_start')?.({type:'agent_start'},ctx);
        const target=registry.find('omniroute',chatRow.id)!;
        const opts={sessionId:wireId,providerSessionState};
        const trace=RequestTrace.forModel(target);
        try {
          const res=await nativeExchange(target,reqId,{...opts,...trace.instrument(opts)},streamSimple,respHeaders);
          await handlers.get('agent_end')?.({type:'agent_end',messages:[]},ctx);
          return res.headers;
        } finally {trace.end();}
      };
      await runTracedTurn(handlers1,ctx1,transcriptId,'turn-before-fresh');
      for(const state of providerSessionState.values())state.close();
      providerSessionState.clear();
      await runTracedTurn(handlers1,ctx1,rotatedWireId,'turn-after-fresh',{'anthropic-ratelimit-tokens-remaining':'88'});

      await commands1.get('omniroute').handler('route lease acquire',ctx1);
      expect(leaseOwner).toMatch(/^vlo_/);
      expect(leaseCalls).toHaveLength(1);

      // Attach a concurrent subagent BEFORE reload so main detaches while routes.sessions.size === 2 (final === false)!
      const sub1=await bind('01965a7d-0800-7000-8000-000000000094',{OMNIROUTE_STICKY_SESSIONS:'true'},discover,'sub',undefined,{reuseSource:true});

      // Now simulate OMP 19.8.15 `/reload`: main shuts down with reason: 'reload' first (final === false), then sub1 shuts down with reason: 'reload' (final === true)!
      await handlers1.get('session_shutdown')!({type:'session_shutdown',reason:'reload'},ctx1);
      await sub1.shutdown('reload');
      expect(leaseCalls).toHaveLength(1); // Lease NOT released on reload!

      const handlers2=new Map<string,Function>(),commands2=new Map<string,any>();
      const pending2:{name:string;config:ProviderConfig}[]=[];
      let notice2='';
      const ctx2:any={...ctx1,ui:{confirm:async()=>true,notify:(msg:string)=>{notice2=msg;},setStatus:()=>{}}};
      const pi2:any={
        on:(name:string,fn:Function)=>{
          const prev=handlers2.get(name);
          handlers2.set(name,prev?async(...a:unknown[])=>{await prev(...a);return fn(...a);}:fn);
        },
        registerCommand:(name:string,cmd:any)=>commands2.set(name,cmd),
        registerProvider:(name:string,cfg:ProviderConfig)=>{pending2.push({name,config:cfg});},
        setModel:async(next:Model)=>{selected=next;return true;},
      };
      await reloadedInstall(pi2,settings,discover as typeof fetch);
      registry.clearSourceRegistrations(sourceId);
      for(const {name,config} of pending2)registry.registerProvider(name,{...config,...(config.apiKey?{apiKey:'fixture-key'}:{})},sourceId);
      pi2.registerProvider=(name:string,config:ProviderConfig)=>registry.registerProvider(name,{...config,...(config.apiKey?{apiKey:'fixture-key'}:{})},sourceId);
      await registry.refreshRuntimeProviders('offline');
      await handlers2.get('session_start')!({},ctx2);

      // Attach a concurrent subagent so multi-session /btw routing requires exact rotatedWireId match!
      const sub=await bind(subWireId,{OMNIROUTE_STICKY_SESSIONS:'true'},discover,'sub',undefined,{reuseSource:true});

      // 1. Inspection history, latest rateLimits, and Activity session spend survived reload!
      await commands2.get('omniroute').handler('requests current',ctx2);
      const retained=JSON.parse(notice2).requests;
      expect(retained.length).toBe(2);
      expect('rateLimits' in retained[0]).toBe(false);
      await commands2.get('omniroute').handler('requests latest',ctx2);
      expect(JSON.parse(notice2).rateLimits).toEqual({'anthropic-ratelimit-tokens-remaining':'88'});
      await commands2.get('omniroute').handler('usage guard',ctx2);
      expect(notice2).toContain('$0.0246');

      // 2. Immediate `/tan` (`rotatedWireId:tan:<snowflake>`) BEFORE any post-reload main turn succeeds!
      const tanSnow=Snowflake.formatParts(0xabcdef,10);
      const tanId=`${rotatedWireId}:tan:${tanSnow}`;
      const target=registry.find('omniroute',chatRow.id)!;
      const tanMap=new Map();
      const tanTrace=RequestTrace.forModel(target);
      try {
        const tanOpts={sessionId:tanId,promptCacheKey:rotatedWireId,providerSessionState:tanMap};
        const tanRes=await nativeExchange(target,'tan-after-reload',{...tanOpts,...tanTrace.instrument(tanOpts)});
        expect(tanRes.headers.get('x-session-id')).toBe(expectedTag(tanId));
        // Lease only fences the primary wire, never a /tan child!
        expect(tanRes.headers.has('X-OmniRoute-Lease-Owner')).toBe(false);
      } finally {tanTrace.end();}

      // 3. Immediate `/btw` (`rotatedWireId:side:conversation:btw:...`, parentSessionId=rotatedWireId) with concurrent subagent succeeds!
      const btwId=`${rotatedWireId}:side:conversation:btw:q1:${Snowflake.formatParts(0xabcdef,11)}`;
      const btwRes=await nativeExchange(target,'btw-after-reload',{sessionId:btwId,parentSessionId:rotatedWireId,promptCacheKey:rotatedWireId});
      expect(btwRes.headers.get('x-session-id')).toBe(expectedTag(btwId));

      // 4. Primary turn on rotatedWireId carries the preserved exclusive lease fence!
      const postReloadHeaders=await runTracedTurn(handlers2,ctx2,rotatedWireId,'main-after-reload');
      expect(postReloadHeaders.get('X-OmniRoute-Lease-Owner')).toBe(leaseOwner);
      expect(postReloadHeaders.get('X-OmniRoute-Lease-Generation')).toBe('41');

      await sub.shutdown();
      // Real session exit releases the preserved lease!
      await handlers2.get('session_before_shutdown')?.({},ctx2);
      await handlers2.get('session_shutdown')?.({},ctx2);
      expect(leaseCalls).toHaveLength(2);
      expect(leaseCalls[1]).toEqual({action:'release',reason:'OWNER_EXIT',generation:41});
    } finally {
      await rm(reloadRoot,{recursive:true,force:true});
    }
  });
},20000);
