import {expect,test} from 'bun:test';
import {createHash} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {AuthStorage,streamSimple,type Context,type Effort,type Model,type SimpleStreamOptions} from '@oh-my-pi/pi-ai';
import * as builtins from '@oh-my-pi/pi-ai/providers/register-builtins';
import {buildModel} from '@oh-my-pi/pi-catalog/build';
import {closeModelCache} from '@oh-my-pi/pi-catalog/model-cache';
import type {ExtensionAPI,ProviderConfig} from '@oh-my-pi/pi-coding-agent';
import {ModelRegistry} from '@oh-my-pi/pi-coding-agent/config/model-registry';
import type {SessionHeader} from '@oh-my-pi/pi-coding-agent/session/session-entries';
import {SessionManager} from '@oh-my-pi/pi-coding-agent/session/session-manager';
import {buildSessionMetadata} from '@oh-my-pi/pi-coding-agent/session/session-metadata';
import {__saveDirsForTests,setAgentDir} from '@oh-my-pi/pi-utils';
import {mapCatalog,readConfig} from '../src/catalog.ts';
import {installOmniRoute} from '../src/extension.ts';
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

function chatReply(id:string,content:string,usage:Record<string,number>,model=priced.id){
  const chunk={id,object:'chat.completion.chunk',model};
  const body=frame({...chunk,choices:[{index:0,delta:{role:'assistant'},finish_reason:null}]})+
    (content?frame({...chunk,choices:[{index:0,delta:{content},finish_reason:null}]}):'')+
    frame({...chunk,choices:[{index:0,delta:{},finish_reason:'stop'}],usage})+'data: [DONE]\n\n';
  return new Response(body,{headers:{'content-type':'text/event-stream','x-omniroute-request-id':id}});
}

for(const native of [false,true]){
  for(const [id,owned_by,fixed] of [
    ['ds/deepseek-flash-none','deepseek',true],
    ['opencode-go/deepseek-flash-high','opencode-go',true],
    ['opencode-zen/deepseek-flash-high','opencode-zen',false],
  ] as const){
    test(`${native?'native':'scoped legacy'} chat without controls ${fixed?'omits':'retains'} projected thinking for ${id}`,async()=>{
      const settings={reportedCost:false,inspectRequests:false,stickySessions:false,bypassCache:false,bypassMemory:false,noLog:false};
      const adapter=createOmniRouteStream({getSettings:()=>settings},builtins);
      const capabilities={reasoning:true,tool_calling:true,effort_tiers:['none','low','high','max']};
      const row=mapCatalog({data:[{id,owned_by,capabilities}]},config,{},native).models[0]!;
      // Both dispatch paths ultimately use the host's projected Chat Completions policy.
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
      const events=(native?adapter.native!:adapter)(target,context,options);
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

type Bind=(discover:typeof fetch,adapter?:ProviderConfig['streamSimple'])=>Promise<Registration>;
type RegisterProvider=(name:string,provider:ProviderConfig)=>void;
async function withRegistry(run:(registry:ModelRegistry,bind:Bind,registerProvider:RegisterProvider)=>Promise<void>){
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
    const bind:Bind=async(discover,adapter)=>{
      clear();
      registration=await registerOmniRouteProvider(pi as unknown as ExtensionAPI,readConfig(env),discover,env,adapter);
      return registration;
    };
    try {await run(registry,bind,pi.registerProvider);}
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
          await commands.get(name)!('',ctx);
          return notice;
        },
      });
    } finally {await handlers.get('session_shutdown')?.({},ctx);}
  });
}

async function exchange(target:Model,options:SimpleStreamOptions,reply:()=>Response){
  const calls:Request[]=[];
  const events=streamSimple(target,context,{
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

function messagesReply(){
  const event=(type:string,data:object)=>`event: ${type}\n${frame({type,...data})}`;
  const body=event('message_start',{message:{id:'msg_fixture',type:'message',role:'assistant',model:messagesRow.id,
    content:[],usage:{input_tokens:8,output_tokens:1}}})+
    event('content_block_start',{index:0,content_block:{type:'text',text:''}})+
    event('content_block_delta',{index:0,delta:{type:'text_delta',text:'ok'}})+
    event('content_block_stop',{index:0})+
    event('message_delta',{delta:{stop_reason:'end_turn'},usage:{output_tokens:2}})+event('message_stop',{});
  return new Response(body,{headers:{'content-type':'text/event-stream'}});
}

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
    const tanId=`${rotatedOwner}:tan:731842596014382080`;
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
      const last=await command('omniroute-last'),history=await command('omniroute-requests');
      for(const output of [last,history])expect(output).not.toContain(rotatedOwner);
      const record=JSON.parse(last);
      expect(record).toMatchObject({outcome:'stop',sessionTag:expectedTag(tanId),
        requestId:expect.stringContaining('req_'),responseModel:expect.stringContaining('served_')});
      expect(JSON.parse(history).requests).toEqual([record]);
    });
  },10000);
}

test('offline scoped legacy chat suppresses explicit Copilot priority and flex but retains Codex tiers',async()=>{
  await withRegistry(async(registry,bind)=>{
    const rows=['ghe-copilot','github','gh','codex'].map(owner=>({
      id:`${owner}/gpt-6.1-sol`,owned_by:owner,pricing:priced.pricing,
    }));
    // Seed the pre-native custom API, then let the real provider select the scoped path from disk.
    await bind(async()=>Response.json({data:rows}),createOmniRouteStream({getSettings:()=>config}));
    await registry.refreshRuntimeProviders('online');
    let discoveries=0;
    const offline=await bind(async()=>{discoveries++;return Response.json({data:[]});});
    await registry.refreshRuntimeProviders('offline');
    for(const row of rows){
      const cached=registry.find('omniroute',row.id);
      expect(cached?.api).toBe('omniroute-chat');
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
    const last=await command('omniroute-last');
    await branch(branchHeader);
    const history=await command('omniroute-requests');
    for(const output of [last,history]){
      // Catch split control-normalized echoes and a token straddling the inspection length limit.
      for(const key of [effective,configured])expect(output).not.toContain(key.slice(0,12));
    }
    const record=JSON.parse(last);
    expect(record).toMatchObject({outcome:'stop',requestId:expect.stringContaining('req_'),
      responseModel:expect.stringContaining('served_'),routingDecision:expect.stringContaining('ddd'),
      rateLimits:{'anthropic-ratelimit-requests-reset':expect.stringContaining('limit_')}});
    const {rateLimits,...shared}=record;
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
