import {expect,test} from 'bun:test';
import {createHash} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {AuthStorage,completeSimple,type Model,type SimpleStreamOptions} from '@oh-my-pi/pi-ai';
import {closeModelCache} from '@oh-my-pi/pi-catalog/model-cache';
import type {ExtensionAPI,ProviderConfig} from '@oh-my-pi/pi-coding-agent';
import {ModelRegistry} from '@oh-my-pi/pi-coding-agent/config/model-registry';
import {RequestTrace} from '@oh-my-pi/pi-coding-agent/session/request-trace';
import {buildSessionMetadata} from '@oh-my-pi/pi-coding-agent/session/session-metadata';
import {__saveDirsForTests,setAgentDir,Snowflake} from '@oh-my-pi/pi-utils';
import {installOmniRoute} from '../src/install.ts';

// Use the SDK's real hexadecimal suffix. All-digit IDs miss a routed clone's normal wire format.
const suffix=(seq:number)=>Snowflake.formatParts(0xabcdef,seq);
const primary='01965a7d-0800-7000-8000-000000000001';
const fresh='01965a7d-0800-7000-8000-000000000002';
const child='01965a7d-0800-7000-8000-000000000005';
const capture='01965a7d-0800-7000-8000-000000000006';
const lineage='lineage';
const keyFor=(id?:string)=>id===primary?'fixture-primary':id===fresh?'fixture-fresh':id===child?'fixture-child':
  id===lineage?'fixture-lineage':'fixture-auxiliary';
const tagFor=(id:string)=>'omp-'+createHash('sha256').update('omp-omniroute/session/'+id).digest('hex').slice(0,32);
type ProviderState=NonNullable<SimpleStreamOptions['providerSessionState']>;
type DispatchOptions=Pick<SimpleStreamOptions,'providerSessionState'|'parentProviderSessionState'|'parentSessionId'|'promptCacheKey'|'metadata'|'initiatorOverride'>;
type PrimarySession={
  state:ProviderState;
  freshSession:()=>void;
  reload:()=>Promise<void>;
  compacting:(id:string)=>Promise<void>;
  compacted:()=>Promise<void>;
  refuse:(id:string,options:DispatchOptions,credentialId?:string)=>Promise<void>;
  refuseLoop:(id:string,map:ProviderState,promptCacheKey?:string)=>Promise<void>;
  beforeTurn:()=>Promise<void>;
  beginTurn:()=>Promise<void>;
  startAgent:()=>Promise<void>;
  dispatch:(id:string,options?:DispatchOptions,credentialId?:string)=>Promise<void>;
  dispatchLoop:(id:string,map:ProviderState,promptCacheKey?:string)=>Promise<void>;
  dispatchPrimary:(id:string)=>Promise<void>;
  checkCurrent:(id?:string)=>Promise<void>;
  checkSpend:(id:string)=>Promise<void>;
  history:(filter?:'current'|'')=>Promise<{agent:string;sessionTag:string}[]>;
};
type Scenario=(session:PrimarySession,retainAnother:(kind?:'main'|'sub')=>Promise<PrimarySession>)=>Promise<void>;

async function withTranscript(run:Scenario,noLog=false,sticky=false){
  const root=await mkdtemp(join(tmpdir(),'omp-primary-wire-'));
  const restoreDirs=__saveDirsForTests();
  const sourceId=join(root,'index.ts');
  let auth:AuthStorage|undefined;
  try {
    setAgentDir(root);
    auth=await AuthStorage.create(join(root,'auth.db'));
    auth.keys.setResolver(async()=>'fixture-catalog');
    const registry=new ModelRegistry(auth,undefined,{
      ignoreLocalModelConfig:true,fetch:async()=>{throw new Error('Unexpected registry network request');},
    });
    const lookups:{path:string;tag:string|null;authorization:string|null}[]=[];
    const credentialIds:(string|undefined)[]=[];
    const shutdown:(()=>Promise<void>)[]=[];
    registry.syncExtensionSources([sourceId]);
    const bind=async(transcript:string,kind:'main'|'sub'):Promise<PrimarySession>=>{
      const handlers=new Map<string,Function>(),commands=new Map<string,Function>();
      const sessionFile=join(root,`${transcript}.jsonl`);
      let selected:Model|undefined,notice='',idle=true;
      const agent=kind==='main'?{kind,id:'Main',name:'main',depth:0}:{kind,id:'0-Explore',name:'explore',parentId:'Main',depth:1};
      const ctx={modelRegistry:registry,models:{current:()=>selected},isIdle:()=>idle,hasUI:false,
        agent,sessionManager:{getSessionId:()=>transcript,getSessionFile:()=>sessionFile},
        ui:{notify:(message:string)=>{notice=message;}},setInterval:()=>1,clearTimer:()=>{}};
      shutdown.push(async()=>{await handlers.get('session_shutdown')?.({},ctx);});
      const pi={
        on:(name:string,handler:Function)=>handlers.set(name,handler),
        registerCommand:(name:string,command:{handler:Function})=>commands.set(name,command.handler),
        registerProvider:(name:string,config:ProviderConfig)=>registry.registerProvider(name,{
          ...config,...(config.apiKey?{apiKey:'fixture-catalog'}:{}),
        },sourceId),
      };
      if(transcript!==primary)registry.clearSourceRegistrations(sourceId);
      await installOmniRoute(pi as unknown as ExtensionAPI,{
        OMNIROUTE_BASE_URL:'http://127.0.0.1:20128/v1',OMNIROUTE_API_KEY:'fixture-catalog',
        OMNIROUTE_INSPECT_REQUESTS:'true',OMNIROUTE_TIMEOUT_MS:'1000',OMNIROUTE_NO_LOG:String(noLog),
        OMNIROUTE_STICKY_SESSIONS:String(sticky),
      },async(input,init)=>{
        const request=new Request(input,init),url=new URL(request.url);
        if(url.pathname==='/v1/models')return Response.json({data:[{id:'fixture-native'}]});
        const tag=url.searchParams.get('clientSessionId');
        lookups.push({path:url.pathname,tag,authorization:request.headers.get('authorization')});
        return Response.json({sessions:[{id:'as_current',clientSessionId:tag,requestCount:1,costUsd:0.012}],
          total:1,limit:Number(url.searchParams.get('limit')??20),offset:0});
      });
      await registry.refreshRuntimeProviders('offline');
      await handlers.get('session_start')!({},ctx);
      const row=registry.find('omniroute','fixture-native');
      expect(row?.api).toBe('openai-completions');
      // Make the cache affinity observable in the native Chat Completions payload.
      selected=sticky && row?{...row,compat:{...row.compat,supportsPromptCacheKey:true}}:row;
      const state:ProviderState=new Map();
      const freshSession=()=>{
        // AgentSession.freshSession closes provider state in place without emitting session_clear.
        for(const entry of state.values())entry.close();
        state.clear();
      };
      const reload=async()=>{
        await handlers.get('session_switch')!({type:'session_switch',reason:'resume',previousSessionFile:sessionFile},ctx);
      };
      const compacting=async(sessionId:string)=>{
        await handlers.get('session.compacting')?.({type:'session.compacting',sessionId,messages:[]},ctx);
      };
      const compacted=async()=>{
        const compactionEntry={type:'compaction',method:'handoff',id:'summary',parentId:'last',timestamp:new Date(1).toISOString(),
          summary:'## Goal\nContinue',firstKeptEntryId:'last',tokensBefore:100};
        await handlers.get('session_compact')?.({type:'session_compact',compactionEntry,fromExtension:false},ctx);
      };
      const startAgent=async()=>{
        idle=false;
        await handlers.get('agent_start')?.({type:'agent_start'},ctx);
      };
      const beforeTurn=async()=>{
        await handlers.get('before_agent_start')!({type:'before_agent_start',reason:'prompt',prompt:'Hello',systemPrompt:[]},ctx);
      };
      const beginTurn=async()=>{
        await beforeTurn();
        await startAgent();
      };
      const exchange=(sessionId:string,options:DispatchOptions,credentialId:string)=>{
        const calls:{path:string;tag:string|null;authorization:string|null;noLog:string|null;nativeTag:string|null;cacheKey?:string}[]=[];
        const response=completeSimple(selected!,{messages:[{role:'user',content:'Hello',timestamp:1}]},{
          ...options,sessionId,apiKey:registry.resolver(selected!,credentialId),signal:AbortSignal.timeout(2500),cacheRetention:'short',
          fetch:async(input,init)=>{
            const request=new Request(input,init);
            expect(request.headers.get('commandcode-session-id')).toBeNull();
            calls.push({path:new URL(request.url).pathname,tag:request.headers.get('x-omniroute-session-id'),
              authorization:request.headers.get('authorization'),noLog:request.headers.get('x-omniroute-no-log'),
              nativeTag:request.headers.get('x-session-id'),cacheKey:(await request.json()).prompt_cache_key});
            const chunk={id:'r',choices:[{index:0,delta:{content:'ok'},finish_reason:'stop'}],
              usage:{prompt_tokens:8,completion_tokens:2,total_tokens:10}};
            return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`,{headers:{'content-type':'text/event-stream'}});
          },
        });
        return {calls,response};
      };
      const dispatch=async(sessionId:string,options:DispatchOptions={},credentialId=sessionId)=>{
        const {calls,response}=exchange(sessionId,options,credentialId);
        expect((await response).stopReason).toBe('stop');
        expect(calls).toEqual([{path:'/v1/chat/completions',tag:tagFor(sessionId),authorization:`Bearer ${keyFor(credentialId)}`,
          noLog:noLog?'true':null,nativeTag:sticky?tagFor(sessionId):options.parentSessionId??sessionId,
          cacheKey:sticky?tagFor(options.promptCacheKey??sessionId):undefined}]);
        credentialIds.length=0;
      };
      const refuse=async(id:string,options:DispatchOptions,credentialId=id)=>{
        const {calls,response}=exchange(id,options,credentialId);
        const error=await response.then(message=>message.errorMessage,String);
        expect(calls).toEqual([]);
        expect(error).toMatch(/OmniRoute.*(?:identify|ambiguous|refus)/i);
        credentialIds.length=0;
      };
      // sdk.ts instruments main-loop requests (including a tan's loop), not advisor or judge calls.
      const traced=(send:typeof refuse)=>async(id:string,map:ProviderState,promptCacheKey?:string)=>{
        const trace=RequestTrace.forModel(selected!);
        try {
          await send(id,{providerSessionState:map,promptCacheKey,
            metadata:buildSessionMetadata(id,selected!.provider,auth),...trace.instrument({})});
        } finally {trace.end();}
      };
      const dispatchLoop=traced(dispatch),refuseLoop=traced(refuse);
      const checkCurrent=async(id?:string)=>{
        if(!id){
          for(const [command,args] of [['usage sessions','current'],['usage spend','session'],['usage spend','project']] as const){
            notice='';
            await commands.get('omniroute')!(`${command} ${args}`,ctx);
            expect(credentialIds).toEqual([]);
            expect(lookups).toEqual([]);
            expect(notice).toMatch(/session.*unavailable/i);
          }
          return;
        }
        notice='';
        await commands.get('omniroute')!('usage sessions current',ctx);
        expect(credentialIds.splice(0)).toEqual([id]);
        expect(lookups.splice(0)).toEqual([{path:'/v1/me/sessions',tag:tagFor(id),authorization:`Bearer ${keyFor(id)}`}]);
        expect(JSON.parse(notice)).toMatchObject({sessions:[{id:'as_current'}]});
      };
      const checkSpend=async(id:string)=>{
        notice='';
        await commands.get('omniroute')!('usage spend session',ctx);
        expect(credentialIds.splice(0)).toEqual([id]);
        expect(lookups.splice(0)).toEqual([{path:'/v1/me/sessions',tag:tagFor(id),authorization:`Bearer ${keyFor(id)}`}]);
        expect(JSON.parse(notice)).toMatchObject({scope:'session',sessionCount:1,summary:{requests:1,costUsd:0.012}});
      };
      const dispatchPrimary=async(id:string)=>{
        await dispatchLoop(id,state);
        await handlers.get('agent_end')?.({type:'agent_end',messages:[]},ctx);
        idle=true;
        await checkCurrent(id);
      };
      const history=async(filter:'current'|''='current')=>{
        notice='';
        await commands.get('omniroute')!(`requests ${filter}`,ctx);
        return JSON.parse(notice).requests;
      };
      return {state,freshSession,reload,compacting,compacted,refuse,refuseLoop,beforeTurn,beginTurn,startAgent,
        dispatch,dispatchLoop,dispatchPrimary,checkCurrent,checkSpend,history};
    };
    try {
      const parent=await bind(primary,'main');
      // Give both the SDK's request resolver and the diagnostic command session-pinned keys.
      registry.getApiKeyWithCredentialForProvider=async(provider,id)=>{
        if(provider!=='omniroute')return undefined;
        credentialIds.push(id);
        return {apiKey:keyFor(id)};
      };
      await run(parent,(kind='sub')=>bind(child,kind));
    } finally {
      try {await Promise.all(shutdown.map(stop=>stop()));}
      finally {registry.clearSourceRegistrations(sourceId);}
    }
  } finally {
    try {auth?.close();}
    finally {
      try {closeModelCache();}
      finally {restoreDirs();await rm(root,{recursive:true,force:true});}
    }
  }
}

async function withPrimary(run:Scenario,sticky=false){
  await withTranscript(async(session,retainChild)=>{
    await session.beginTurn();
    await session.dispatchPrimary(primary);
    await run(session,retainChild);
  },false,sticky);
}

test('a resumed transcript alone cannot authorize current diagnostics before primary dispatch',async()=>{
  await withTranscript(async({beginTurn,dispatchPrimary,checkCurrent})=>{
    await checkCurrent();
    await beginTurn();
    await checkCurrent();
    await dispatchPrimary(primary);
  });
},10000);

test('a mapless auto-thinking judge using the transcript ID cannot authorize current diagnostics, even across /fresh',async()=>{
  await withTranscript(async({beforeTurn,dispatch,checkCurrent,freshSession,beginTurn,dispatchPrimary})=>{
    await beforeTurn();
    // OMP classifies before agent_start, with the session ID but no parent or provider state.
    await dispatch(primary);
    await checkCurrent();
    freshSession();
    await checkCurrent();
    await beginTurn();
    await dispatchPrimary(fresh);
  });
},10000);

test('/fresh before the first chat never looks up the old transcript key or tag',async()=>{
  await withTranscript(async({freshSession,beginTurn,dispatchPrimary,checkCurrent})=>{
    freshSession();
    await checkCurrent();
    await beginTurn();
    await checkCurrent();
    await dispatchPrimary(fresh);
  });
},10000);

test('same-file reload after /fresh does not restore the transcript as the provider session',async()=>{
  await withPrimary(async({freshSession,reload,beginTurn,dispatchPrimary,checkCurrent})=>{
    freshSession();
    await reload();
    await checkCurrent();
    await beginTurn();
    await checkCurrent();
    await dispatchPrimary(fresh);
  });
},10000);

for(const [name,id] of [
  ['title','01965a7d-0800-7000-8000-000000000003'],
  ['advisor','01965a7d-0800-7000-8000-000000000004'],
  ['task label','0-Explore'],
] as const){
  test(`an unparented ${name} dispatch leaves current session attribution and credentials with the primary`,async()=>{
    await withPrimary(async({state,dispatch,checkCurrent})=>{
      await dispatch(id,{providerSessionState:name==='advisor'?state:undefined});
      await checkCurrent(primary);
    });
  },10000);
}

test('/fresh invalidates current diagnostics until the next foreground dispatch on the same transcript',async()=>{
  await withPrimary(async({freshSession,beginTurn,dispatchPrimary,checkCurrent})=>{
    freshSession();
    await checkCurrent();
    await beginTurn();
    await checkCurrent();
    await dispatchPrimary(fresh);
  });
},10000);

for(const side of ['handoff','btw'] as const){
  test(`/${side} can use a rotated side session before primary dispatch without making it current`,async()=>{
    await withPrimary(async({state,freshSession,compacting,beginTurn,dispatch,dispatchPrimary,checkCurrent})=>{
      freshSession();
      if(side==='handoff'){
        await compacting(fresh);
        await dispatch(`${fresh}:side:${suffix(0)}`,{promptCacheKey:fresh,initiatorOverride:'agent'},fresh);
      } else {
        await dispatch(`${fresh}:side:conversation:topic`,{promptCacheKey:fresh,parentSessionId:fresh,providerSessionState:state},fresh);
      }
      await checkCurrent();
      await beginTurn();
      await dispatchPrimary(fresh);
    });
  },10000);
}

for(const sticky of [false,true])test(`/btw reuses its named topic but not its pre-/fresh identity (sticky ${sticky?'on':'off'})`,async()=>{
  await withPrimary(async(parent,retainChild)=>{
    const task=await retainChild();
    await task.beginTurn();
    await task.dispatchPrimary(child);
    const ask=(owner:string)=>parent.dispatch(`${owner}:side:conversation:topic`,{
      promptCacheKey:owner,parentSessionId:owner,providerSessionState:parent.state,
    },owner);
    await ask(primary);
    await parent.checkCurrent(primary);
    parent.freshSession();
    await parent.checkCurrent();
    await ask(fresh);
    await ask(fresh);
    await parent.checkCurrent();
    await task.checkCurrent(child);
    expect(await parent.history()).toMatchObject([
      {agent:'main',sessionTag:tagFor(`${fresh}:side:conversation:topic`)},
      {agent:'main',sessionTag:tagFor(`${fresh}:side:conversation:topic`)},
      {agent:'main',sessionTag:tagFor(`${primary}:side:conversation:topic`)},
      {agent:'main',sessionTag:tagFor(primary)},
    ]);
    expect(await task.history()).toMatchObject([{agent:'sub',sessionTag:tagFor(child)}]);
    await parent.beginTurn();
    await parent.dispatchPrimary(fresh);
    await task.checkCurrent(child);
  },sticky);
},10000);

test('[R8] /tan can be the first request on resume without claiming the parent wire or provider map',async()=>{
  await withTranscript(async parent=>{
    await parent.reload();
    const id=`${primary}:tan:${suffix(2)}`,clone:ProviderState=new Map();
    try {
      await parent.dispatchLoop(id,clone,primary);
      await parent.checkCurrent();
      expect(await parent.history()).toEqual([]);
      expect(await parent.history('')).toMatchObject([{agent:'sub',sessionTag:tagFor(id)}]);
      // The parent must be able to use its own map while the clone is still alive.
      await parent.beginTurn();
      await parent.dispatchPrimary(primary);
    } finally {
      for(const entry of clone.values())entry.close();
      clone.clear();
    }
    await parent.checkCurrent(primary);
    expect(await parent.history()).toMatchObject([{agent:'main',sessionTag:tagFor(primary)}]);
  },true);
},10000);

test('an unrecognized /tan suffix cannot claim a resumed parent’s first turn',async()=>{
  await withTranscript(async parent=>{
    await parent.reload();
    for(const malformed of ['123','12345678901234567','0123456789abcdeg','0123456789ABCDEF']){
      await parent.refuseLoop(`${primary}:tan:${malformed}`,new Map(),primary);
    }
    await parent.checkCurrent();
    expect(await parent.history('')).toEqual([]);
    await parent.beginTurn();
    await parent.dispatchPrimary(primary);
  });
},10000);

test('[R8] a /tan clone with a separate provider map dispatches as a child without displacing the mapped parent',async()=>{
  await withPrimary(async parent=>{
    // The clone inherits cache affinity, not the parent's map or an ordinary Task session_start.
    const id=`${primary}:tan:${suffix(0)}`,clone:ProviderState=new Map();
    await parent.dispatchLoop(id,clone,primary);
    await parent.checkCurrent(primary);
    expect(await parent.history('')).toMatchObject([
      {agent:'sub',sessionTag:tagFor(id)},
      {agent:'main',sessionTag:tagFor(primary)},
    ]);
    for(const entry of clone.values())entry.close();
    clone.clear();
    await parent.checkCurrent(primary);
    await parent.beginTurn();
    await parent.dispatchPrimary(primary);
    expect(await parent.history()).toMatchObject([
      {agent:'main',sessionTag:tagFor(primary)},
      {agent:'main',sessionTag:tagFor(primary)},
    ]);
  });
},10000);

test('[R8] a /tan keeps its own registry privacy and history across a native hook handoff',async()=>{
  await withTranscript(async parent=>{
    await parent.beginTurn();
    await parent.dispatchPrimary(primary);
    // The other registry owns the latest hook, not this clone or its parent's controls.
    await withTranscript(async neighbor=>{
      const id=`${primary}:tan:${suffix(1)}`;
      await parent.dispatchLoop(id,new Map(),primary);
      expect(await neighbor.history('')).toEqual([]);
      expect(await parent.history('')).toMatchObject([
        {agent:'sub',sessionTag:tagFor(id)},
        {agent:'main',sessionTag:tagFor(primary)},
      ]);
      await parent.checkCurrent(primary);
    });
  },true);
},10000);

test('[PR19] /tan immediately after /fresh stays private and child-only until the parent rebinds',async()=>{
  await withTranscript(async parent=>{
    await parent.beginTurn();
    await parent.dispatchPrimary(primary);
    parent.freshSession();
    await parent.checkCurrent();
    // /tan copies the rotated cache affinity, not the transcript ID or the parent's state map.
    const id=`${fresh}:tan:${suffix(3)}`,clone:ProviderState=new Map();
    try {
      await parent.dispatchLoop(id,clone,fresh);
      await parent.checkCurrent();
      const history=await parent.history('');
      expect(history).toMatchObject([
        {agent:'sub',sessionTag:tagFor(id)},
        {agent:'main',sessionTag:tagFor(primary)},
      ]);
      expect(JSON.stringify(history)).not.toContain(fresh);
      expect(await parent.history()).toMatchObject([{agent:'main',sessionTag:tagFor(primary)}]);
      await parent.beginTurn();
      // Even a traced request with the right rotated ID cannot bind through the clone's map.
      await parent.refuseLoop(fresh,clone);
      await parent.checkCurrent();
      await parent.dispatchPrimary(fresh);
    } finally {
      for(const entry of clone.values())entry.close();
      clone.clear();
    }
    await parent.checkCurrent(fresh);
    await parent.checkSpend(fresh);
  },true);
},10000);

test('[PR19] a reset parent rejects a /tan on its own map, an untraced clone and an unknown foreground map',async()=>{
  await withPrimary(async parent=>{
    const id=`${fresh}:tan:${suffix(4)}`;
    await parent.refuseLoop(id,new Map(),fresh);
    await parent.checkCurrent(primary);
    parent.freshSession();
    await parent.refuseLoop(id,parent.state,fresh);
    await parent.refuse(id,{providerSessionState:new Map(),promptCacheKey:fresh});
    await parent.checkCurrent();
    await parent.beginTurn();
    await parent.refuseLoop(fresh,new Map());
    await parent.checkCurrent();
    await parent.dispatchPrimary(fresh);
  });
},10000);

test('[PR19] a traced /tan cannot choose between two reset main sessions sharing a registry',async()=>{
  await withPrimary(async(parent,retainAnother)=>{
    const other=await retainAnother('main');
    await other.beginTurn();
    await other.dispatchPrimary(child);
    parent.freshSession();
    other.freshSession();
    await parent.refuseLoop(`${fresh}:tan:${suffix(5)}`,new Map(),fresh);
    await parent.checkCurrent();
    await other.checkCurrent();
    await parent.beginTurn();
    await parent.dispatchPrimary(fresh);
    await other.checkCurrent();
  });
},10000);

for(const current of [true,false]){
  test(`/handoff after /fresh uses ${current?'the main map':'only active compaction'} with a retained task child`,async()=>{
    await withPrimary(async(parent,retainChild)=>{
      const task=await retainChild();
      await task.beginTurn();
      await task.dispatchPrimary(child);
      const handoff=(owner:string,state=parent.state):DispatchOptions=>({promptCacheKey:owner,initiatorOverride:'agent',
        ...(current?{parentSessionId:owner,providerSessionState:state}:{})});
      const before=`${primary}:side:${suffix(0)}`;
      await parent.dispatch(before,handoff(primary),primary);
      await parent.checkCurrent(primary);
      if(current){
        await parent.refuse(before,handoff(primary,task.state),primary);
        await parent.refuse(before,handoff(child),primary);
      }
      parent.freshSession();
      await parent.checkCurrent();
      // The old transcript ID does not become a live wire ID again on reset.
      await parent.refuse(before,handoff(primary),primary);
      if(!current){
        await parent.refuse(`${fresh}:side:${suffix(0)}`,handoff(fresh),fresh);
        await parent.compacting(fresh);
      }
      const side=`${fresh}:side:${suffix(1)}`;
      await parent.dispatch(side,handoff(fresh),fresh);
      await parent.checkCurrent();
      if(!current){
        await parent.compacted();
        await parent.refuse(`${fresh}:side:${suffix(2)}`,handoff(fresh),fresh);
      }
      await task.checkCurrent(child);
      expect(await parent.history()).toMatchObject([
        {agent:'main',sessionTag:tagFor(side)},
        {agent:'main',sessionTag:tagFor(before)},
        {agent:'main',sessionTag:tagFor(primary)},
      ]);
      expect(await task.history()).toMatchObject([{agent:'sub',sessionTag:tagFor(child)}]);
      await parent.beginTurn();
      await parent.dispatchPrimary(fresh);
      await task.checkCurrent(child);
    });
  },10000);
}

test('detached auto-learn uses child history and sticky affinity',async()=>{
  await withTranscript(async parent=>{
    await parent.beginTurn();
    await parent.dispatchPrimary(lineage);
    // As in OMP, the cloned agent has its own UUID/map but uses the source agent's key resolver.
    const state:ProviderState=new Map();
    try {
      await withTranscript(async neighbor=>{
        const options={providerSessionState:state,parentProviderSessionState:parent.state,parentSessionId:lineage,promptCacheKey:lineage};
        await parent.dispatch(capture,options,lineage);
        await parent.checkCurrent(lineage);
        await parent.checkSpend(lineage);
        expect(await neighbor.history('')).toEqual([]);
        expect(await parent.history()).toMatchObject([{agent:'main',sessionTag:tagFor(lineage)}]);
        expect(await parent.history('')).toMatchObject([
          {agent:'sub',sessionTag:tagFor(capture)},
          {agent:'main',sessionTag:tagFor(lineage)},
        ]);
      });
    } finally {
      for(const entry of state.values())entry.close();
      state.clear();
    }
    await parent.checkCurrent(lineage);
  },true,true);
},10000);

test('capture cannot run before a primary wire binding, even with parent identity and state',async()=>{
  await withTranscript(async parent=>{
    const options={providerSessionState:new Map(),promptCacheKey:primary};
    await parent.refuse(capture,options,primary);
    await parent.refuse(capture,{...options,parentSessionId:primary},primary);
    await parent.refuse(capture,{...options,parentSessionId:primary,parentProviderSessionState:parent.state},primary);
    await parent.checkCurrent();
    expect(await parent.history('')).toEqual([]);
    await parent.beginTurn();
    await parent.dispatchPrimary(primary);
  });
},10000);

test('detached capture refuses unproven ownership without changing either foreground binding',async()=>{
  await withPrimary(async(parent,retainChild)=>{
    const task=await retainChild();
    await task.beginTurn();
    await task.dispatchPrimary(child);
    const state:ProviderState=new Map();
    const match={providerSessionState:state,parentProviderSessionState:parent.state,parentSessionId:primary,promptCacheKey:primary};
    for(const options of [
      {providerSessionState:state,promptCacheKey:primary},
      {...match,parentProviderSessionState:undefined},
      {...match,parentProviderSessionState:new Map()},
      {...match,parentProviderSessionState:task.state},
      // Without the separate parent map these are legitimate mapless or
      // same-map side calls, not a malformed detached capture.
      {...match,providerSessionState:undefined},
      {...match,providerSessionState:parent.state},
      {...match,providerSessionState:task.state},
      {...match,parentSessionId:fresh},
    ]) await parent.refuse(capture,options,primary);
    await parent.refuse(primary,match,primary);
    await parent.refuse(child,match,primary);
    await parent.refuse('not-a-detached-capture-id',match,primary);
    await parent.checkCurrent(primary);
    await task.checkCurrent(child);
    parent.freshSession();
    await parent.refuse(capture,match,primary);
    await parent.refuse(capture,{...match,parentSessionId:fresh},fresh);
    await parent.checkCurrent();
    await parent.beginTurn();
    await parent.dispatchPrimary(fresh);
    await parent.refuse(capture,match,primary);
    await withTranscript(async neighbor=>{
      await neighbor.refuse(capture,{...match,parentSessionId:fresh,promptCacheKey:fresh},fresh);
      expect(await neighbor.history('')).toEqual([]);
    });
    await parent.checkCurrent(fresh);
    await task.checkCurrent(child);
  });
},10000);

test('a reset child map cannot be reused by a detached capture',async()=>{
  await withPrimary(async(parent,retainChild)=>{
    const task=await retainChild();
    await task.beginTurn();
    await task.dispatchPrimary(child);
    task.freshSession();
    await parent.refuse(capture,{providerSessionState:task.state,parentProviderSessionState:parent.state,
      parentSessionId:primary,promptCacheKey:primary},primary);
    await task.checkCurrent();
    await parent.checkCurrent(primary);
  });
},10000);

test('a detached capture cannot choose a parent whose wire ID collides with a retained transcript',async()=>{
  await withTranscript(async(parent,retainChild)=>{
    await parent.beginTurn();
    await parent.dispatchPrimary(child);
    const task=await retainChild();
    await parent.refuse(capture,{providerSessionState:new Map(),parentProviderSessionState:parent.state,
      parentSessionId:child,promptCacheKey:child},child);
    await task.checkCurrent();
  });
},10000);

test('[R10] --provider-session-id lineage pins current sessions and spend only after authenticated foreground dispatch',async()=>{
  await withTranscript(async parent=>{
    await parent.beforeTurn();
    // Auto-thinking can carry the same provider ID and generated metadata but has no state map.
    await parent.dispatch(lineage,{metadata:buildSessionMetadata(lineage,'omniroute',undefined)});
    await parent.checkCurrent();
    await parent.startAgent();
    await parent.checkCurrent();
    await parent.dispatchPrimary(lineage);
    await parent.checkSpend(lineage);
    parent.freshSession();
    await parent.checkCurrent();
  });
},10000);

test('[R10] an advisor sharing the foreground map and model cannot claim an unbound primary',async()=>{
  await withTranscript(async parent=>{
    const advisor='01965a7d-0800-7000-8000-000000000004';
    await parent.beginTurn();
    await parent.dispatch(advisor,{providerSessionState:parent.state,promptCacheKey:advisor,
      metadata:buildSessionMetadata(advisor,'omniroute',undefined)});
    await parent.checkCurrent();
    await parent.dispatchPrimary(lineage);
  });
},10000);

test('[R10] a retained task does not hide the foreground owner of an opaque lineage',async()=>{
  await withTranscript(async(parent,retainChild)=>{
    const task=await retainChild();
    await task.beginTurn();
    await task.dispatchPrimary(child);
    await parent.beginTurn();
    await parent.dispatchPrimary(lineage);
    await task.checkCurrent(child);
    expect(await parent.history()).toMatchObject([{agent:'main',sessionTag:tagFor(lineage)}]);
  });
},10000);

test('resume or manual retry after /fresh rebinds current on agent_start without before_agent_start',async()=>{
  await withPrimary(async({freshSession,startAgent,dispatchPrimary,checkCurrent})=>{
    freshSession();
    await startAgent();
    await checkCurrent();
    await dispatchPrimary(fresh);
  });
},10000);
