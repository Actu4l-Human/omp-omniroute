import {expect,test} from 'bun:test';
import {createHash} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {AuthStorage,completeSimple,type Model,type SimpleStreamOptions} from '@oh-my-pi/pi-ai';
import {closeModelCache} from '@oh-my-pi/pi-catalog/model-cache';
import type {ExtensionAPI,ProviderConfig} from '@oh-my-pi/pi-coding-agent';
import {ModelRegistry} from '@oh-my-pi/pi-coding-agent/config/model-registry';
import {__saveDirsForTests,setAgentDir} from '@oh-my-pi/pi-utils';
import {installOmniRoute} from '../src/extension.ts';

const primary='01965a7d-0800-7000-8000-000000000001';
const fresh='01965a7d-0800-7000-8000-000000000002';
const child='01965a7d-0800-7000-8000-000000000005';
const keyFor=(id?:string)=>id===primary?'fixture-primary':id===fresh?'fixture-fresh':id===child?'fixture-child':'fixture-auxiliary';
const tagFor=(id:string)=>'omp-'+createHash('sha256').update('omp-omniroute/session/'+id).digest('hex').slice(0,32);
type ProviderState=NonNullable<SimpleStreamOptions['providerSessionState']>;
type DispatchOptions=Pick<SimpleStreamOptions,'providerSessionState'|'parentSessionId'|'promptCacheKey'>;
type PrimarySession={
  state:ProviderState;
  freshSession:()=>void;
  reload:()=>Promise<void>;
  compacting:(id:string)=>Promise<void>;
  beforeTurn:()=>Promise<void>;
  beginTurn:()=>Promise<void>;
  startAgent:()=>Promise<void>;
  dispatch:(id:string,options?:DispatchOptions,credentialId?:string)=>Promise<void>;
  dispatchPrimary:(id:string)=>Promise<void>;
  checkCurrent:(id?:string)=>Promise<void>;
  history:()=>Promise<{agent:string;sessionTag:string}[]>;
};
type Scenario=(session:PrimarySession,retainChild:()=>Promise<PrimarySession>)=>Promise<void>;

async function withTranscript(run:Scenario){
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
      let selected:Model|undefined,notice='';
      const agent=kind==='main'?{kind,id:'Main',name:'main',depth:0}:{kind,id:'0-Explore',name:'explore',parentId:'Main',depth:1};
      const ctx={modelRegistry:registry,models:{current:()=>selected},isIdle:()=>true,hasUI:false,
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
      if(kind==='sub')registry.clearSourceRegistrations(sourceId);
      await installOmniRoute(pi as unknown as ExtensionAPI,{
        OMNIROUTE_BASE_URL:'http://127.0.0.1:20128/v1',OMNIROUTE_API_KEY:'fixture-catalog',
        OMNIROUTE_INSPECT_REQUESTS:'true',OMNIROUTE_TIMEOUT_MS:'1000',
      },async(input,init)=>{
        const request=new Request(input,init),url=new URL(request.url);
        if(url.pathname==='/v1/models')return Response.json({data:[{id:'fixture-native'}]});
        const tag=url.searchParams.get('clientSessionId');
        lookups.push({path:url.pathname,tag,authorization:request.headers.get('authorization')});
        return Response.json({sessions:[{id:'as_current',clientSessionId:tag}],total:1,limit:20,offset:0});
      });
      await registry.refreshRuntimeProviders('offline');
      await handlers.get('session_start')!({},ctx);
      selected=registry.find('omniroute','fixture-native');
      expect(selected?.api).toBe('openai-completions');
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
      const startAgent=async()=>{
        await handlers.get('agent_start')?.({type:'agent_start'},ctx);
      };
      const beforeTurn=async()=>{
        await handlers.get('before_agent_start')!({type:'before_agent_start',reason:'prompt',prompt:'Hello',systemPrompt:[]},ctx);
      };
      const beginTurn=async()=>{
        await beforeTurn();
        await startAgent();
      };
      const dispatch=async(sessionId:string,options:DispatchOptions={},credentialId=sessionId)=>{
        const calls:{path:string;tag:string|null;authorization:string|null}[]=[];
        const result=await completeSimple(selected!,{messages:[{role:'user',content:'Hello',timestamp:1}]},{
          ...options,sessionId,apiKey:registry.resolver(selected!,credentialId),signal:AbortSignal.timeout(2500),
          fetch:async(input,init)=>{
            const request=new Request(input,init);
            calls.push({path:new URL(request.url).pathname,tag:request.headers.get('x-omniroute-session-id'),
              authorization:request.headers.get('authorization')});
            const chunk={id:'r',choices:[{index:0,delta:{content:'ok'},finish_reason:'stop'}],
              usage:{prompt_tokens:8,completion_tokens:2,total_tokens:10}};
            return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`,{headers:{'content-type':'text/event-stream'}});
          },
        });
        expect(result.stopReason).toBe('stop');
        expect(calls).toEqual([{path:'/v1/chat/completions',tag:tagFor(sessionId),authorization:`Bearer ${keyFor(credentialId)}`}]);
        credentialIds.length=0;
      };
      const checkCurrent=async(id?:string)=>{
        if(!id){
          for(const [command,args] of [['omniroute-sessions','current'],['omniroute-spend','session'],['omniroute-spend','project']] as const){
            notice='';
            await commands.get(command)!(args,ctx);
            expect(credentialIds).toEqual([]);
            expect(lookups).toEqual([]);
            expect(notice).toMatch(/session.*unavailable/i);
          }
          return;
        }
        notice='';
        await commands.get('omniroute-sessions')!('current',ctx);
        expect(credentialIds.splice(0)).toEqual([id]);
        expect(lookups.splice(0)).toEqual([{path:'/v1/me/sessions',tag:tagFor(id),authorization:`Bearer ${keyFor(id)}`}]);
        expect(JSON.parse(notice)).toMatchObject({sessions:[{id:'as_current'}]});
      };
      const dispatchPrimary=async(id:string)=>{
        await dispatch(id,{providerSessionState:state});
        await handlers.get('agent_end')?.({type:'agent_end',messages:[]},ctx);
        await checkCurrent(id);
      };
      const history=async()=>{
        notice='';
        await commands.get('omniroute-requests')!('current',ctx);
        return JSON.parse(notice).requests;
      };
      return {state,freshSession,reload,compacting,beforeTurn,beginTurn,startAgent,dispatch,dispatchPrimary,checkCurrent,history};
    };
    try {
      const parent=await bind(primary,'main');
      // Give both the SDK's request resolver and the diagnostic command session-pinned keys.
      registry.getApiKeyWithCredentialForProvider=async(provider,id)=>{
        if(provider!=='omniroute')return undefined;
        credentialIds.push(id);
        return {apiKey:keyFor(id)};
      };
      await run(parent,()=>bind(child,'sub'));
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

async function withPrimary(run:Scenario){
  await withTranscript(async(session,retainChild)=>{
    await session.beginTurn();
    await session.dispatchPrimary(primary);
    await run(session,retainChild);
  });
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
        await dispatch(`${fresh}:side:731842596014382080`,{promptCacheKey:fresh},fresh);
      } else {
        await dispatch(`${fresh}:side:conversation:topic`,{promptCacheKey:fresh,parentSessionId:fresh,providerSessionState:state},fresh);
      }
      await checkCurrent();
      await beginTurn();
      await dispatchPrimary(fresh);
    });
  },10000);
}

test('/btw after /fresh belongs to the parent state map even with a retained task child in the registry',async()=>{
  await withPrimary(async(parent,retainChild)=>{
    const task=await retainChild();
    await task.beginTurn();
    await task.dispatchPrimary(child);
    await parent.checkCurrent(primary);
    parent.freshSession();
    await parent.checkCurrent();
    const side=`${fresh}:side:conversation:topic`;
    await parent.dispatch(side,{promptCacheKey:fresh,parentSessionId:fresh,providerSessionState:parent.state},fresh);
    await parent.checkCurrent();
    await task.checkCurrent(child);
    expect(await parent.history()).toMatchObject([
      {agent:'main',sessionTag:tagFor(side)},
      {agent:'main',sessionTag:tagFor(primary)},
    ]);
    expect(await task.history()).toMatchObject([{agent:'sub',sessionTag:tagFor(child)}]);
    await parent.beginTurn();
    await parent.dispatchPrimary(fresh);
    await task.checkCurrent(child);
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
