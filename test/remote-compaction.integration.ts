import {expect,test} from 'bun:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {CompactionPreparation,SessionEntry} from '@oh-my-pi/pi-agent-core/compaction';
import {AuthStorage,type Context,type Model} from '@oh-my-pi/pi-ai';
import {closeModelCache} from '@oh-my-pi/pi-catalog/model-cache';
import {resolveResponsesWebSocketPreference} from '@oh-my-pi/pi-catalog/compat/responses-websocket';
import {ModelRegistry} from '@oh-my-pi/pi-coding-agent/config/model-registry';
import {Settings} from '@oh-my-pi/pi-coding-agent/config/settings';
import * as native from '@oh-my-pi/pi-ai/providers/register-builtins';
import {createOmniRouteStream} from '../src/reported-cost.ts';
import {buildModel} from '@oh-my-pi/pi-catalog/build';
import {buildSessionContext} from '@oh-my-pi/pi-coding-agent/session/session-context';
import {defaultConvertToLlm,prepareCompaction} from '@oh-my-pi/pi-agent-core/compaction';
import {convertToLlm} from '@oh-my-pi/pi-coding-agent/session/messages';
import {guardRemoteCompactionReplay,runRemoteCompaction,type RemoteCompactionInput} from '../src/compaction.ts';

const key='fixture-current-key',id='openai/gpt-5.5',path='/relay/v1/responses';
const tag='omp-0123456789abcdef0123456789abcdef';
const owner='omp-0123456789abcdef0123456789abcdea';
const timestamp='2026-01-01T00:00:00.000Z';
const user={role:'user',content:'Remember the fixture label.',timestamp:1} as const;
const retained={role:'user',content:'Retain this recent fixture message.',timestamp:2} as const;
const entries:SessionEntry[]=[
  {type:'message',id:'user-old',parentId:null,timestamp,message:user},
  {type:'message',id:'user-kept',parentId:'user-old',timestamp,message:retained},
];
const preparation:CompactionPreparation={firstKeptEntryId:'user-kept',lastSummarizedEntryId:'user-old',
  messagesToSummarize:[user],turnPrefixMessages:[],recentMessages:[retained],recentEntryIds:['user-kept'],
  isSplitTurn:false,tokensBefore:120,fileOps:{read:new Set(),written:new Set(),edited:new Set()},
  settings:{enabled:true,keepRecentTokens:8,remoteEndpoint:'https://fixture.invalid/must-not-use'}};
const usage={input_tokens:12,output_tokens:3,total_tokens:15,input_tokens_details:{cached_tokens:4}};
const compactItem={type:'compaction',id:'cmp_fixture',encrypted_content:'fixture-opaque-wire-payload'};
const frame=(value:unknown)=>`data: ${JSON.stringify(value)}\n\n`;
const sse=(...events:unknown[])=>new Response(events.map(frame).join(''),{headers:{'content-type':'text/event-stream'}});
const compactResponse=(mode:'v1'|'v2',item=compactItem)=>mode==='v1'
  ?Response.json({id:'resp_compact',object:'response.compaction',created_at:1,output:[item],usage})
  :sse({type:'response.output_item.done',output_index:0,item},
    {type:'response.completed',response:{id:'resp_compact',status:'completed',output:[item],usage}});

interface Call {path:string;method:string;headers:Headers;body:Record<string,unknown>}
async function loopback(reply:(call:Call)=>Response|Promise<Response>,run:(baseUrl:string,calls:Call[])=>Promise<void>){
  const calls:Call[]=[];
  const server=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(request){
    const call={path:new URL(request.url).pathname,method:request.method,headers:request.headers,body:await request.json() as Record<string,unknown>};
    calls.push(call);
    return reply(call);
  }});
  try {await run(`http://127.0.0.1:${server.port}/relay/v1`,calls);}finally{server.stop(true);}
}

function fixture(baseUrl:string,mode:'v1'|'v2',changes:Partial<RemoteCompactionInput>={}):RemoteCompactionInput {
  const model=buildModel({id,name:id,provider:'omniroute',api:'openai-responses',baseUrl,
    input:['text'],reasoning:false,cost:{input:1,output:2,cacheRead:.1,cacheWrite:0},contextWindow:128000,maxTokens:8192,
    headers:{Authorization:'Bearer stale-fixture-key','X-Arbitrary':'private'}});
  const network=async (url:string|URL|Request,init?:RequestInit)=>{
    const request=new Request(url,init);
    expect(request.url.startsWith(`${baseUrl}/`)).toBe(true);
    expect(request.redirect).toBe('error');
    expect(init?.credentials).toBe('omit');
    return fetch(url,init);
  };
  return {mode,model,baseUrl,preparation,apiKey:key,signal:AbortSignal.timeout(2500),fetch:network,
    current:()=>true,sensitive:text=>text.includes('authority-fixture-secret'),sessionTag:tag,ownerTag:owner,bypassCache:true,...changes};
}

for(const mode of ['v1','v2'] as const){
  test(`native ${mode} compacts exact history and preserves opaque next-turn replay on the proxy prefix`,async()=>{
    await loopback(call=>{
      if(call.path===path && Array.isArray(call.body.input) && !call.body.input.some(item=>item.type==='compaction_trigger')){
        const message={id:'msg_next',type:'message',role:'assistant',status:'completed',content:[{type:'output_text',text:'Replayed.',annotations:[]}]};
        return sse({type:'response.output_item.added',output_index:0,item:{...message,content:[]}},
          {type:'response.output_text.delta',item_id:message.id,output_index:0,content_index:0,delta:'Replayed.'},
          {type:'response.output_item.done',output_index:0,item:message},
          {type:'response.completed',response:{id:'resp_next',model:id,status:'completed',output:[message],usage}});
      }
      return compactResponse(mode);
    },async(baseUrl,calls)=>{
      let resolved=0;
      const input=fixture(baseUrl,mode);
      input.model={...input.model,resolveHeaders:async()=>{resolved++;return input.model.headers;}};
      const {compaction,usageMessage}=await runRemoteCompaction(input);
      const meter=usageMessage?.usage;
      expect(resolved).toBe(1);
      expect(meter).toMatchObject({input:8,cacheRead:4,output:3,totalTokens:15});
      expect(compaction.firstKeptEntryId).toBe('user-kept');
      expect(compaction.summary).not.toContain(compactItem.encrypted_content);
      expect(calls.map(call=>call.path)).toEqual([mode==='v1'?`${path}/compact`:path]);
      const [sent]=calls;
      expect(sent!.method).toBe('POST');
      expect(sent!.headers.get('authorization')).toBe(`Bearer ${key}`);
      expect(sent!.headers.get('x-arbitrary')).toBeNull();
      expect(sent!.headers.get('x-omniroute-no-log')).toBe('true');
      expect(sent!.headers.get('x-omniroute-no-memory')).toBe('true');
      expect(sent!.headers.get('x-omniroute-no-cache')).toBe('true');
      expect(sent!.headers.get('x-omniroute-session-id')).toBe(tag);
      expect(sent!.body).not.toHaveProperty('prompt_cache_key');
      expect(sent!.body.model).toBe(id);
      const history=sent!.body.input as Record<string,unknown>[];
      expect(JSON.stringify(history)).toContain(user.content);
      expect(JSON.stringify(history)).toContain(retained.content);
      expect(history.filter(item=>item.type==='compaction_trigger')).toEqual(mode==='v1'?[]:[{type:'compaction_trigger'}]);
      if(mode==='v2'){
        expect(history.at(-1)?.type).toBe('compaction_trigger');
        expect(sent!.body).toMatchObject({stream:true,store:false});
      }
      const stored:SessionEntry=JSON.parse(JSON.stringify({type:'compaction',id:'native-compact',parentId:'user-kept',timestamp,...compaction}));
      const followup={type:'message',id:'user-next',parentId:'native-compact',timestamp,
        message:{role:'user',content:'Use the retained context.',timestamp:3}} as const;
      const branch=buildSessionContext([...entries,stored,followup],followup.id,undefined,{model:input.model});
      const context:Context={messages:defaultConvertToLlm(branch.messages)};
      const model={...input.model,resolveHeaders:undefined,headers:undefined};
      expect(()=>guardRemoteCompactionReplay(model,context,'rotated-fixture-key',owner)).toThrow();
      expect(()=>guardRemoteCompactionReplay({...model,id:'openai/another-model'},context,key,owner)).toThrow();
      expect(()=>guardRemoteCompactionReplay({...model,requestModelId:'gateway/alias'},context,key,owner)).toThrow();
      expect(()=>guardRemoteCompactionReplay({...model,baseUrl:baseUrl.replace('/relay','/other')},context,key,owner)).toThrow();
      expect(()=>guardRemoteCompactionReplay(model,context,key,tag)).toThrow();
      const altered=structuredClone(context);
      const payload=altered.messages.flatMap(message=>'providerPayload' in message&&message.providerPayload?.type==='openaiResponsesHistory'
        ?[message.providerPayload]:[])[0]!;
      payload.items.unshift({type:'message',role:'user',content:[{type:'input_text',text:'Injected into replay.'}]});
      expect(()=>guardRemoteCompactionReplay(model,altered,key,owner)).toThrow();
      payload.items.shift();
      const item=payload.items.find(item=>item.type==='compaction')!;
      delete item.omnirouteCompactionScope;
      expect(()=>guardRemoteCompactionReplay(model,altered,key,owner)).toThrow();
      const adapter=createOmniRouteStream({getSettings:()=>({inspectRequests:true,reportedCost:false,stickySessions:false,
        bypassCache:false,bypassMemory:false,noLog:false}),ownerTag:owner},native);
      const rejected=adapter(model,context,{apiKey:'rotated-credential',signal:AbortSignal.timeout(1500),
        fetch:async()=>{throw new Error('Unexpected replay');}});
      await expect(rejected.result()).rejects.toThrow(/history/);
      const stream=adapter(model,context,{apiKey:key,signal:AbortSignal.timeout(1500),fetch:async(url,init)=>{
        expect(new Request(url,init).url).toBe(`${baseUrl}/responses`);
        return fetch(url,{...init,redirect:'error'});
      }});
      for await(const _ of stream){}
      expect(await stream.result()).toMatchObject({stopReason:'stop',content:[{type:'text',text:'Replayed.'}]});
      expect(calls.map(call=>call.path)).toEqual([mode==='v1'?`${path}/compact`:path,path]);
      const replay=calls[1]!.body.input as Record<string,unknown>[];
      expect(replay.filter(item=>item.type==='compaction')).toEqual([{type:'compaction',encrypted_content:compactItem.encrypted_content}]);
      expect(replay.some(item=>item.type==='compaction_trigger')).toBe(false);
      expect(JSON.stringify(replay)).toContain(followup.message.content);
      if(mode==='v2')expect(JSON.stringify(replay).split(retained.content)).toHaveLength(2);
      const nextPreparation={...preparation,messagesToSummarize:[followup.message],recentMessages:[],
        previousSummary:compaction.summary,previousPreserveData:compaction.preserveData};
      await expect(runRemoteCompaction({...input,preparation:nextPreparation,ownerTag:tag})).rejects.toThrow();
      expect(calls).toHaveLength(2);
      const recompact=await runRemoteCompaction({...input,preparation:nextPreparation});
      expect(recompact.compaction.firstKeptEntryId).toBe('user-kept');
      const again=calls[2]!.body.input as Record<string,unknown>[];
      expect(again.filter(item=>item.type==='compaction')).toEqual([expect.objectContaining({encrypted_content:compactItem.encrypted_content})]);
      expect(JSON.stringify(again)).not.toContain('omnirouteCompactionScope');
      expect(again.filter(item=>item.type==='compaction_trigger')).toEqual(mode==='v1'?[]:[{type:'compaction_trigger'}]);
    });
  });
}

for(const mode of ['v1','v2'] as const){
  test(`native ${mode} compaction never sends context-excluded executions or cards`,async()=>{
    const execution={exitCode:0,cancelled:false,truncated:false,timestamp:1};
    const branch:SessionEntry[]=[
      entries[0]!,
      {type:'message',id:'visible-bash',parentId:'user-old',timestamp,
        message:{...execution,role:'bashExecution',command:'echo diagnostic',output:'Visible shell output'}},
      {type:'message',id:'hidden-bash',parentId:'visible-bash',timestamp,
        message:{...execution,role:'bashExecution',command:'echo hidden shell command',output:'Hidden shell output',excludeFromContext:true}},
      {type:'message',id:'hidden-python',parentId:'hidden-bash',timestamp,
        message:{...execution,role:'pythonExecution',code:'print("hidden Python command")',output:'Hidden Python output',excludeFromContext:true}},
      {type:'custom_message',id:'hidden-card',parentId:'hidden-python',timestamp,customType:'omniroute-result',
        content:'Hidden card contents',details:{path:'hidden-card-path'},display:true,excludeFromContext:true},
      {...entries[1]!,parentId:'hidden-card'},
    ];
    await loopback(()=>compactResponse(mode),async(baseUrl,calls)=>{
      const input=fixture(baseUrl,mode);
      const prepared=prepareCompaction(branch,preparation.settings,input.model);
      if(!prepared)throw new Error('Fixture did not produce a compaction boundary');
      await runRemoteCompaction({...input,preparation:prepared,convertToLlm:messages=>convertToLlm(messages,input.model)});
      expect(calls.map(call=>call.path)).toEqual([mode==='v1'?`${path}/compact`:path]);
      const wire=JSON.stringify(calls[0]!.body.input);
      expect(wire).toContain(user.content);
      expect(wire).toContain(retained.content);
      expect(wire).toContain('Visible shell output');
      expect(wire).not.toMatch(/hidden (shell|Python|card)|hidden-card-path/i);
    });
  });

  test(`native ${mode} cancellation after dispatch discards the remote reply and never replays`,async()=>{
    const abort=new AbortController();
    await loopback(()=>{
      abort.abort();
      return compactResponse(mode);
    },async(baseUrl,calls)=>{
      await expect(runRemoteCompaction(fixture(baseUrl,mode,{signal:AbortSignal.any([abort.signal,AbortSignal.timeout(2500)])})))
        .rejects.toThrow(/cancelled or timed out after dispatch.*nothing was applied/);
      expect(calls.map(call=>call.path)).toEqual([mode==='v1'?`${path}/compact`:path]);
    });
  });

  test(`native ${mode} rejects an oversized streamed body without replaying or rendering it`,async()=>{
    const encoder=new TextEncoder();
    // Padding is valid JSON whitespace or SSE comments: without the byte cap, the response can compact.
    const chunk=encoder.encode(mode==='v1'?' '.repeat(1024*1024):': private-oversized-material'.padEnd(1024*1024,' ')+'\n\n');
    await loopback(async()=>{
      let count=0;
      const tail=encoder.encode(await compactResponse(mode).text());
      return new Response(new ReadableStream({pull(controller){
        if(count++<6)controller.enqueue(chunk);
        else {controller.enqueue(tail);controller.close();}
      }}),{headers:{'content-type':mode==='v1'?'application/json':'text/event-stream'}});
    },async(baseUrl,calls)=>{
      const error=await runRemoteCompaction(fixture(baseUrl,mode)).then(()=>undefined,String);
      expect(error).toMatch(/did not produce safe native history.*nothing was applied/);
      expect(error).not.toContain('private-oversized-material');
      expect(calls.map(call=>call.path)).toEqual([mode==='v1'?`${path}/compact`:path]);
    });
  });
}

test('incompatible chat and a credential in history are refused before disclosure',async()=>{
  await loopback(()=>new Response(null,{status:500}),async(baseUrl,calls)=>{
    const input=fixture(baseUrl,'v1');
    const chat={...input.model,api:'openai-completions'} as Model;
    await expect(runRemoteCompaction({...input,model:chat})).rejects.toThrow();
    for(const privateText of [key,'authority-fixture-secret',`Bearer ghp_${'x'.repeat(36)}`]){
      const messagesToSummarize=[{...user,content:`Must not send ${privateText}.`}];
      let error:unknown;
      try{await runRemoteCompaction({...input,preparation:{...preparation,messagesToSummarize}});}catch(caught){error=caught;}
      expect(error).toBeInstanceOf(Error);
      expect(String(error)).not.toContain(privateText);
    }
    expect(calls).toEqual([]);
  });
});

test('a Chat Completions success or oversized native response cannot become V1 replay data',async()=>{
  await loopback(call=>call.headers.get('x-omniroute-no-cache')
    ?Response.json({object:'chat.completion',choices:[{message:{content:'not-a-native-compaction'}}]})
    :new Response(null,{headers:{'content-type':'application/json','content-length':'5242881'}}),async(baseUrl,calls)=>{
    await expect(runRemoteCompaction(fixture(baseUrl,'v1'))).rejects.toThrow('nothing was applied');
    await expect(runRemoteCompaction(fixture(baseUrl,'v1',{bypassCache:false}))).rejects.toThrow('nothing was applied');
    expect(calls.map(call=>call.path)).toEqual([`${path}/compact`,`${path}/compact`]);
  });
});
test('V2 tolerates ancillary completed items but persists only the one opaque boundary and verified usage',async()=>{
  const reasoning={type:'response.output_item.done',output_index:0,item:{type:'reasoning',id:'rs_extra',summary:[]}};
  const item={type:'response.output_item.done',output_index:1,item:compactItem};
  const assistant={type:'response.output_item.done',output_index:2,item:{type:'message',role:'assistant',content:[{type:'output_text',text:'not the new summary'}]}};
  const tool={type:'response.output_item.done',output_index:3,item:{type:'function_call',id:'fc_private',
    call_id:'call_private',name:'fixture_stored_tool',arguments:JSON.stringify({nested:{text:'private compaction tool argument'}}),status:'completed'}};
  const done={type:'response.completed',response:{id:'resp_compact',status:'completed',usage:{...usage,cost:.15}}};
  let attempt=0;
  await loopback(()=>++attempt===1?sse(reasoning,item,assistant,tool,done):sse(item,item,done),async(baseUrl,calls)=>{
    const result=await runRemoteCompaction(fixture(baseUrl,'v2'));
    expect(result.reportedUsd).toBe(.15);
    expect(result.usageMessage?.content).toEqual([]);
    expect(JSON.stringify(result.compaction)).not.toMatch(/rs_extra|not the new summary|fc_private|call_private|fixture_stored_tool|private compaction tool argument/);
    await expect(runRemoteCompaction(fixture(baseUrl,'v2'))).rejects.toThrow('nothing was applied');
    expect(calls).toHaveLength(2);
  });
});
test('V2 failure does not retry or fall back, and gateway errors never escape',async()=>{
  await loopback(()=>sse({type:'response.failed',response:{error:{code:'server_error',message:'private-error-echo'}}}),async(baseUrl,calls)=>{
    let error:unknown;
    try{await runRemoteCompaction(fixture(baseUrl,'v2'));}catch(caught){error=caught;}
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).not.toContain('private-error-echo');
    expect(calls.map(call=>call.path)).toEqual([path]);
  });
});

test('same-origin redirect does not repeat V1 disclosure at another path',async()=>{
  await loopback(()=>new Response(null,{status:307,headers:{location:`${path}/redirect-target`}}),async(baseUrl,calls)=>{
    await expect(runRemoteCompaction(fixture(baseUrl,'v1'))).rejects.toThrow();
    expect(calls.map(call=>call.path)).toEqual([`${path}/compact`]);
  });
});

test('a retired native registration cannot send compaction after resolving its headers',async()=>{
  await loopback(()=>new Response(null,{status:500}),async(baseUrl,calls)=>{
    const input=fixture(baseUrl,'v1');
    input.model={...input.model,resolveHeaders:async()=>{throw new Error('private-registration-diagnostic');}};
    await expect(runRemoteCompaction(input)).rejects.toThrow('refused before dispatch');
    expect(calls).toEqual([]);
  });
});
test('owner retirement while the gateway responds discards native replay state',async()=>{
  let current=true;
  await loopback(()=>{current=false;return compactResponse('v1');},async(baseUrl,calls)=>{
    await expect(runRemoteCompaction(fixture(baseUrl,'v1',{current:()=>current}))).rejects.toThrow();
    expect(calls.map(call=>call.path)).toEqual([`${path}/compact`]);
  });
});

test('V2 compaction stays on HTTP safeFetch even when supports-websockets and preferWebsockets are enabled',async()=>{
  const root=await mkdtemp(join(tmpdir(),'omniroute-compact-ws-')),auth=await AuthStorage.create(':memory:');
  const registry=new ModelRegistry(auth,join(root,'models.yml'),{ignoreLocalModelConfig:true,cacheDbPath:join(root,'models.db'),settings:Settings.isolated(),
    fetch:async()=>{throw new Error('Unexpected registry network');}});
  try{
    await loopback(()=>compactResponse('v2'),async(baseUrl,calls)=>{
      registry.registerProvider('omniroute',{baseUrl,apiKey:key,api:'openai-responses',rules:{'supports-websockets':true},
        models:[{id,name:id,api:'openai-responses',input:['text'],reasoning:false,cost:{input:1,output:2,cacheRead:.1,cacheWrite:0},
          contextWindow:128000,maxTokens:8192,preferWebsockets:true}]},root);
      await registry.refreshRuntimeProviders('online');
      const registered=registry.find('omniroute',id) as Model<'openai-responses'>;
      expect(resolveResponsesWebSocketPreference(registered)).toBe(true);
      let fetchCalls=0;
      const base=fixture(baseUrl,'v2',{model:registered});
      const result=await runRemoteCompaction({...base,fetch:async(url,init)=>{fetchCalls++;return base.fetch(url,init);}});
      expect(result.compaction.firstKeptEntryId).toBe('user-kept');
      expect(fetchCalls).toBe(1);
      expect(calls.map(call=>call.path)).toEqual([path]);
      expect(calls[0]!.headers.get('x-omniroute-no-log')).toBe('true');
      expect(calls[0]!.headers.get('x-omniroute-no-memory')).toBe('true');
    });
  }finally{registry.clearSourceRegistrations(root);auth.close();closeModelCache();await rm(root,{recursive:true,force:true});}
});

test('V2 compaction normalizes split UTF-16 surrogates in retained user text before HMAC sealing so 19.9.1 load repair keeps replay valid',async()=>{
  const splitUser={role:'user',content:'Retained text ending in lone surrogate \uD83D',timestamp:2} as const;
  const emojiUser={role:'user',content:'Well-formed emoji 😀 retained text',timestamp:3} as const;
  const splitPrep:CompactionPreparation={...preparation,recentMessages:[splitUser,emojiUser]};
  await loopback(()=>compactResponse('v2'),async(baseUrl)=>{
    const input=fixture(baseUrl,'v2',{preparation:splitPrep});
    const {compaction}=await runRemoteCompaction(input);
    const native=compaction.preserveData?.openaiRemoteCompaction as {replacementHistory:Record<string,unknown>[]};
    const items=structuredClone(native.replacementHistory);
    // Simulate OMP 19.9.1's repairSplitRetainedText running toWellFormed() on session load.
    let sawNormalized=false,sawEmoji=false;
    for(const item of items){
      if(item.role!=='user' || !Array.isArray(item.content))continue;
      for(const part of item.content){
        if(part && typeof part==='object' && typeof (part as {text?:unknown}).text==='string'){
          const text=(part as {text:string}).text;
          expect(text.isWellFormed()).toBe(true);
          if(text.includes('\uFFFD'))sawNormalized=true;
          if(text.includes('😀'))sawEmoji=true;
          (part as {text:string}).text=text.toWellFormed();
        }
      }
    }
    expect(sawNormalized).toBe(true);
    expect(sawEmoji).toBe(true);
    const replayed=guardRemoteCompactionReplay(input.model,{messages:[{role:'assistant',api:'openai-responses',provider:'omniroute',
      model:id,content:[],stopReason:'stop',timestamp:4,usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,
        cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},
      providerPayload:{type:'openaiResponsesHistory',provider:'omniroute',items}}]},key,owner);
    expect(replayed.messages).toHaveLength(1);
  });
});
