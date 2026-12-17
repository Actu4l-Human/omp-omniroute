import {test,expect} from 'bun:test';
import {zod,type ExtensionAPI,type ExtensionContext,type ProviderConfig,type ToolDefinition} from '@oh-my-pi/pi-coding-agent';
import {createTestTerminal} from '@oh-my-pi/pi-tui/testing/terminal';
import {installOmniRoute} from '../src/extension.ts';

const key='fixture-dispatch-authority',session='private-fixture-session',text='Private example for categorization';
const base='https://loopback.invalid/org/v1';
const enabled={OMNIROUTE_AGENT_TOOLS:'approved',OMNIROUTE_ONLINE_TOOLS:'true',OMNIROUTE_IMAGE_EDIT:'true',OMNIROUTE_VIDEO:'true',OMNIROUTE_MEDIA:'true'};
async function fixture(flags:Record<string,string>){
  const tools=new Map<string,ToolDefinition>(),prompts:string[]=[],notices:string[]=[],calls:{path:string;body:unknown}[]=[];
  let provider:ProviderConfig|undefined,active=key;
  const model={id:'example/chat',provider:'omniroute',kind:'chat',baseUrl:base};
  const pi={zod,on(){},registerProvider(id:string,config:ProviderConfig){if(id==='omniroute'&&config.fetchDynamicModels)provider=config;},
    registerCommand(){},registerTool(tool:ToolDefinition){if(tools.has(tool.name))throw new Error('duplicate tool');tools.set(tool.name,tool);}};
  const ctx={mode:'tui',hasUI:true,toolContext:{hasUI:true},cwd:process.cwd(),agent:{kind:'main'},isIdle:()=>false,
    models:{current:()=>model},sessionManager:{getSessionId:()=>session},
    modelRegistry:{getProviderWebSearch:()=>provider?.webSearch,getAvailable:()=>[model],getApiKeyForProvider:async()=>active},
    ui:{notify:(message:string)=>notices.push(message),approve:async({full,session:grant,grants}:any)=>{
      prompts.push(full);if(grant||grants)throw new Error('no remembered grants');return 'once';}}} as unknown as ExtensionContext;
  await installOmniRoute(pi as unknown as ExtensionAPI,{OMNIROUTE_API_KEY:key,OMNIROUTE_BASE_URL:base,...flags},async(url,init)=>{
    const path=new URL(String(url)).pathname;
    if(path==='/org/v1/models')return Response.json({data:[{id:model.id,name:'PRIVATE_NAME',context_length:256000,capabilities:{tool_calling:true},
      pricing:{input:2,output:6},internal_note:session},{id:'do-not-expose/'+key},
      {id:'example/encoder',type:'embedding',dimensions:3},{id:'example/ranker',type:'rerank'}]});
    calls.push({path,body:JSON.parse(String(init?.body??'{}'))});
    if(path==='/org/v1/models/health')return Response.json({data:[{id:'example/chat',state:'ok',private:session}]});
    if(path==='/org/v1/embeddings')return Response.json({model:'example/encoder',data:[{index:0,embedding:[1,0,2]}],usage:{cost:0.001}});
    if(path==='/org/v1/rerank')return Response.json({results:[{index:0,relevance_score:.2},{index:1,relevance_score:.9}]});
    if(path==='/org/v1/moderations' && new Headers(init?.headers).get('authorization')===`Bearer ${key}`)
      return Response.json({results:[{flagged:true,categories:{violence:true,'unsafe-field':true},note:'raw upstream private body'}],usage:{cost:0.003}});
    return new Response(null,{status:404});
  },()=>{throw new Error('No chat request expected');});
  await provider!.fetchDynamicModels!(key);
  const run=(name:string,params:Record<string,unknown>,signal?:AbortSignal)=>tools.get(`omniroute_${name}`)!.execute('tool-fixture',params,signal,undefined,ctx);
  return {tools,calls,ctx,notices,prompts,run,rotate(){active='changed-key';}};
}
const local=['omniroute_models','omniroute_preflight','omniroute_route'];
test('native tools require both launch authorization and the specific service, read-only discovery does not publish raw catalog data',async()=>{
  const off=await fixture({...enabled,OMNIROUTE_AGENT_TOOLS:'off'});expect(off.tools.size).toBe(0);
  for(const flags of [{...enabled,OMNIROUTE_AGENT_TOOLS:'read'},{OMNIROUTE_AGENT_TOOLS:'approved'}]){
    const h=await fixture(flags);expect([...h.tools.keys()].sort()).toEqual(local);
    Object.assign(h.ctx,{hasUI:false,toolContext:{hasUI:false},mode:'print'});
    const result=await h.run('models',{query:'example'});
    expect(result.isError).not.toBe(true);expect(JSON.stringify(result.content)).toContain('example/chat');
    expect(JSON.stringify(result)).not.toMatch(/PRIVATE_NAME|fixture-dispatch-authority|private-fixture-session|internal_note/);
    expect(h.prompts).toEqual([]);expect(h.calls).toEqual([]);
    h.rotate();const stale=await h.run('models',{});expect(stale.isError).toBe(true);expect(JSON.stringify(stale)).not.toContain('example/chat');
  }
});

test('interactive approval is exact, per-action and separate from host grants; expanded native card shows actual outcome, not arguments',async()=>{
  const h=await fixture(enabled);
  expect([...h.tools.keys()].sort()).toEqual([...local,...['classify','fetch','image_edit','map','moderate','music','ocr','sound','translate','upscale','video'].map(name=>'omniroute_'+name)].sort());
  const tool=h.tools.get('omniroute_moderate')!;
  expect(tool.loadMode).toBe('discoverable');expect(tool.approval).not.toBe('read');
  const proposal={text};
  const events:unknown[]=[];
  const result=await tool.execute('test',proposal,undefined,event=>events.push(event),h.ctx);
  expect(result.isError).not.toBe(true);expect(events.length).toBeGreaterThan(0);
  expect(h.prompts).toHaveLength(1);expect(h.prompts[0]).toContain(text);expect(h.prompts[0]).toContain('omni-moderation-latest');
  expect(h.calls).toEqual([{path:'/org/v1/moderations',body:{model:'omni-moderation-latest',input:[text]}}]);
  expect(JSON.stringify(result)).toMatch(/violence/i);
  expect(JSON.stringify(result.details)).toContain('$0.003');
  expect(JSON.stringify([events,result])).not.toMatch(/Private example|unsafe-field|raw upstream|fixture-dispatch-authority|private-fixture-session/);
  const node=tool.renderResult!(result,{expanded:true,isPartial:false},{} as never,proposal);
  const terminal=createTestTerminal(()=>({layer:node as never}),{columns:84,rows:12});
  try{const screen=terminal.screen().join('\n');expect(screen).toMatch(/omniroute/);expect(screen).toMatch(/violence/i);expect(screen).not.toContain(text);}
  finally{terminal.dispose();}
  await h.run('moderate',proposal);expect(h.prompts).toHaveLength(2);expect(h.calls).toHaveLength(2);
});

test('retrieval selects exact models, confirms each disclosure and does not give the metadata action paid authority',async()=>{
  const h=await fixture({OMNIROUTE_AGENT_TOOLS:'approved',OMNIROUTE_RETRIEVAL:'true'});
  const health=await h.run('health',{model:'example/chat'});
  expect(health.isError).toBe(false);expect(h.prompts).toHaveLength(0);
  expect(JSON.stringify(health)).not.toContain(session);
  const embedding=await h.run('embed',{model:'example/encoder',text:'Find this sentence'});
  expect(embedding.isError).toBe(false);expect(JSON.stringify(embedding.content)).toContain('[1,0,2]');
  expect(embedding.details?.cost).toBe('Reported $0.001');
  const ranked=await h.run('rerank',{model:'example/ranker',query:'Match',documents:['First','Second'],top_k:1});
  expect(ranked.isError).toBe(false);expect(JSON.stringify(ranked.content)).toContain('Document 2');
  expect(h.prompts).toHaveLength(2);expect(h.prompts[1]).toContain('Second');
  expect(h.calls.map(call=>call.path)).toEqual(['/org/v1/models/health','/org/v1/embeddings','/org/v1/rerank']);
});
test('a reported operation charge enforces a session threshold before a subsequent approved POST',async()=>{
  const h=await fixture({...enabled,OMNIROUTE_SESSION_BUDGET_USD:'0.003',OMNIROUTE_BUDGET_GUARD:'block'});
  expect((await h.run('moderate',{text})).isError).toBe(false);
  const result=await h.run('moderate',{text});
  expect(result.isError).toBe(true);expect(JSON.stringify(result)).toMatch(/session budget/i);
  expect(h.calls.length).toBe(1);
});

test('in-turn tool cannot make an implicit or stale charge, even in a UI-bearing RPC context or with a cached approval',async()=>{
  const h=await fixture(enabled),controller=new AbortController();
  for(const invalid of [{text,approved:true},{text,background:true},{text:key},{text:`abc ${session}`},{text:'sk-testfake000000000'},{text:1}]){
    expect((await h.run('moderate',invalid)).isError).toBe(true);
  }
  expect(h.prompts).toEqual([]);
  for(const override of [{agent:{kind:'sub'}},{mode:'rpc'},{toolContext:{hasUI:false}},{hasUI:false},{sessionModes:{getState:()=>({plan:{status:'active'}})}}]){
    const ctx={...h.ctx,...override} as ExtensionContext;
    const result=await h.tools.get('omniroute_moderate')!.execute('blocked',{text},undefined,undefined,ctx);
    expect(result.isError).toBe(true);
  }
  expect(h.prompts).toEqual([]);
  for(const answer of ['session',{grant:'target',always:true},'deny',undefined]){
    Object.assign(h.ctx.ui,{approve:async()=>answer});expect((await h.run('moderate',{text})).isError).toBe(true);
  }
  Object.assign(h.ctx.ui,{approve:async()=>{controller.abort();return 'once';}});
  expect((await h.run('moderate',{text},controller.signal)).isError).toBe(true);
  Object.assign(h.ctx.ui,{approve:async()=>{h.rotate();return 'once';}});
  expect((await h.run('moderate',{text})).isError).toBe(true);
  expect(h.calls).toEqual([]);
});
