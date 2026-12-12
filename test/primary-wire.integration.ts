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
const keyFor=(id?:string)=>id===primary?'fixture-primary':id===fresh?'fixture-fresh':'fixture-auxiliary';
const tagFor=(id:string)=>'omp-'+createHash('sha256').update('omp-omniroute/session/'+id).digest('hex').slice(0,32);
type ProviderState=NonNullable<SimpleStreamOptions['providerSessionState']>;
type PrimarySession={
  state:ProviderState;
  beginTurn:()=>Promise<void>;
  dispatch:(id:string,state?:ProviderState)=>Promise<void>;
  checkCurrent:(id?:string)=>Promise<void>;
};

async function withPrimary(run:(session:PrimarySession)=>Promise<void>){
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
    const handlers=new Map<string,Function>();
    let current:Function,selected:Model|undefined,notice='';
    const ctx={modelRegistry:registry,models:{current:()=>selected},isIdle:()=>true,hasUI:false,
      agent:{kind:'main',id:'Main',name:'main',depth:0},sessionManager:{getSessionId:()=>primary},
      ui:{notify:(message:string)=>{notice=message;}},setInterval:()=>1,clearTimer:()=>{}};
    const pi={
      on:(name:string,handler:Function)=>handlers.set(name,handler),
      registerCommand:(name:string,command:{handler:Function})=>{if(name==='omniroute-sessions')current=command.handler;},
      registerProvider:(name:string,config:ProviderConfig)=>registry.registerProvider(name,{
        ...config,...(config.apiKey?{apiKey:'fixture-catalog'}:{}),
      },sourceId),
    };
    const lookups:{path:string;tag:string|null;authorization:string|null}[]=[];
    registry.syncExtensionSources([sourceId]);
    try {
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
      // Give both the SDK's request resolver and the diagnostic command session-pinned keys.
      registry.getApiKeyWithCredentialForProvider=async(provider,id)=>provider==='omniroute'?{apiKey:keyFor(id)}:undefined;
      const state:ProviderState=new Map();
      const beginTurn=async()=>{
        await handlers.get('before_agent_start')!({type:'before_agent_start',reason:'prompt',prompt:'Hello',systemPrompt:[]},ctx);
      };
      const dispatch=async(sessionId:string,providerSessionState?:ProviderState)=>{
        const calls:{path:string;tag:string|null;authorization:string|null}[]=[];
        const result=await completeSimple(selected!,{messages:[{role:'user',content:'Hello',timestamp:1}]},{
          sessionId,providerSessionState,apiKey:registry.resolver(selected!,sessionId),signal:AbortSignal.timeout(2500),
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
        expect(calls).toEqual([{path:'/v1/chat/completions',tag:tagFor(sessionId),authorization:`Bearer ${keyFor(sessionId)}`}]);
      };
      const checkCurrent=async(id?:string)=>{
        notice='';
        await current('current',ctx);
        if(!id){
          expect(lookups).toEqual([]);
          expect(notice).toMatch(/session.*unavailable/i);
          return;
        }
        expect(lookups.splice(0)).toEqual([{path:'/v1/me/sessions',tag:tagFor(id),authorization:`Bearer ${keyFor(id)}`}]);
        expect(JSON.parse(notice)).toMatchObject({sessions:[{id:'as_current'}]});
      };
      await beginTurn();
      await dispatch(primary,state);
      await checkCurrent(primary);
      await run({state,beginTurn,dispatch,checkCurrent});
    } finally {
      try {await handlers.get('session_shutdown')?.({},ctx);}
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

for(const [name,id] of [
  ['title','01965a7d-0800-7000-8000-000000000003'],
  ['advisor','01965a7d-0800-7000-8000-000000000004'],
  ['task label','0-Explore'],
] as const){
  test(`an unparented ${name} dispatch leaves current session attribution and credentials with the primary`,async()=>{
    await withPrimary(async({state,dispatch,checkCurrent})=>{
      await dispatch(id,name==='advisor'?state:undefined);
      await checkCurrent(primary);
    });
  },10000);
}

test('/fresh invalidates current diagnostics until the next foreground dispatch on the same transcript',async()=>{
  await withPrimary(async({state,beginTurn,dispatch,checkCurrent})=>{
    // AgentSession.freshSession closes provider state in place without emitting session_clear.
    for(const entry of state.values())entry.close();
    state.clear();
    await checkCurrent();
    await beginTurn();
    await checkCurrent();
    await dispatch(fresh,state);
    await checkCurrent(fresh);
  });
},10000);
