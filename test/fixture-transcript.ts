import assert from 'node:assert/strict';
import type {ExtensionAPI,ExtensionCommandContext} from '@oh-my-pi/pi-coding-agent';
import {readConfig} from '../src/catalog.ts';
import {createCommandRouter} from '../src/command-router.ts';
import {registerDiagnosticCommands} from '../src/commands.ts';
import type {Registration} from '../src/registration.ts';

export const key='fixture-effective',envKey='fixture-environment';
const env={OMNIROUTE_BASE_URL:`https://${envKey}.example.test/proxy/v1`,OMNIROUTE_API_KEY:envKey};
const config=readConfig(env);

export function transcriptFixture(serve:(url:URL)=>Response|Promise<Response>=()=>assert.fail('Unexpected request')){
  let command!:Parameters<ExtensionAPI['registerCommand']>[1];
  const pi={registerCommand:(_name:string,route:typeof command)=>{command=route;}} as unknown as ExtensionAPI;
  const confirmations:{title:string;body:string;options:{signal:AbortSignal;timeout:number;initialIndex:number}}[]=[];
  const notices:{data:unknown;type?:string}[]=[],requests:{url:URL;method:string;authorization:string|null}[]=[];
  const lookups:(string|undefined)[]=[];
  const state={key,session:'local-transcript',wire:'wire-thread',branch:0,
    approve:():boolean|Promise<boolean>=>false,owned:true,source:{}};
  const manager={getSessionId:()=>state.session,get branchNavigationRevision(){return state.branch;}};
  const ctx={sessionManager:manager,modelRegistry:{getApiKeyForProvider:async(_provider:string,id?:string)=>{
    lookups.push(id);return state.key;
  }},hasUI:true,mode:'tui',ui:{
    confirm:async(title:string,body:string,options:(typeof confirmations)[number]['options'])=>{
      confirmations.push({title,body,options});return state.approve();
    },
    custom:async()=>{},
  }};
  const provider={state:{config},wireSessionId:()=>state.wire,ownsSource:()=>state.owned,sourceWitness:()=>state.source} as unknown as Registration;
  registerDiagnosticCommands(createCommandRouter(pi),config,async(input,init)=>{
    const url=new URL(String(input));
    requests.push({url,method:init?.method??'GET',authorization:new Headers(init?.headers).get('authorization')});
    return serve(url);
  },env,(_ctx,data,type)=>notices.push({data,type}),()=>{},undefined,provider);
  const run=(args:string,override:object={})=>command.handler(`usage sessions messages${args?' '+args:''}`,
    {...ctx,...override} as unknown as ExtensionCommandContext);
  const complete=(prefix:string)=>command.getArgumentCompletions?.(prefix)?.map(item=>item.value);
  return {ctx,state,run,complete,notices,requests,confirmations,lookups};
}
