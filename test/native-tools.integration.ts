import {test,expect} from 'bun:test';
import {mkdtemp,readFile,readdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {zod,type ExtensionAPI,type ExtensionContext,type ProviderConfig,type ToolDefinition} from '@oh-my-pi/pi-coding-agent';
import {createTestTerminal} from '@oh-my-pi/pi-tui/testing/terminal';
import {installOmniRoute} from '../src/extension.ts';

const key='fixture-dispatch-authority',session='private-fixture-session',text='Private example for categorization';
const base='https://loopback.invalid/org/v1';
const enabled={OMNIROUTE_AGENT_TOOLS:'approved',OMNIROUTE_ONLINE_TOOLS:'true',OMNIROUTE_IMAGE_EDIT:'true',OMNIROUTE_VIDEO:'true',OMNIROUTE_MEDIA:'true'};
async function fixture(flags:Record<string,string>,catalogExtras:Record<string,unknown>[]=[]){
  const tools=new Map<string,ToolDefinition>(),prompts:string[]=[],notices:string[]=[],calls:{path:string;body:unknown}[]=[];
  let provider:ProviderConfig|undefined,active=key;
  let discoveries=0;
  let command:Parameters<ExtensionAPI['registerCommand']>[1];
  const model={id:'example/chat',provider:'omniroute',kind:'chat',baseUrl:base};
  const pi={zod,on(){},registerProvider(id:string,config:ProviderConfig){if(id==='omniroute'&&config.fetchDynamicModels)provider=config;},
    registerCommand(name:string,definition:typeof command){if(name==='omniroute')command=definition;},
    registerTool(tool:ToolDefinition){if(tools.has(tool.name))throw new Error('duplicate tool');tools.set(tool.name,tool);}};
  const ctx={mode:'tui',hasUI:true,toolContext:{hasUI:true},cwd:process.cwd(),agent:{kind:'main'},isIdle:()=>false,
    models:{current:()=>model},sessionManager:{getSessionId:()=>session},
    modelRegistry:{getProviderWebSearch:()=>provider?.webSearch,getAvailable:()=>[model],getApiKeyForProvider:async()=>active},
    ui:{notify:(message:string)=>notices.push(message),approve:async({full,session:grant,grants}:any)=>{
      prompts.push(full);if(grant||grants)throw new Error('no remembered grants');return 'once';}}} as unknown as ExtensionContext;
  await installOmniRoute(pi as unknown as ExtensionAPI,{OMNIROUTE_API_KEY:key,OMNIROUTE_BASE_URL:base,...flags},async(url,init)=>{
    const path=new URL(String(url)).pathname;
    if(path==='/org/v1/models'){
      discoveries++;
      return Response.json({data:[{id:model.id,name:'PRIVATE_NAME',context_length:256000,capabilities:{tool_calling:true},
      pricing:{input:2,output:6},internal_note:session},{id:'do-not-expose/'+key},
      {id:'example/structured',capabilities:{structured_output:true}},
      {id:'example/explicit-no',capabilities:{structured_output:false,tool_calling:true,reasoning:true}},
      {id:'example/encoder',type:'embedding',dimensions:3,capabilities:{structured_output:true}},{id:'example/ranker',type:'rerank'},
      ...catalogExtras]});
    }
    calls.push({path,body:JSON.parse(String(init?.body??'{}'))});
    if(path==='/org/v1/models/health')return Response.json({data:[{id:'example/chat',state:'ok',private:session}]});
    if(path==='/org/v1/embeddings')return Response.json({model:'example/encoder',data:[{index:0,embedding:[1,0,2]}],usage:{cost:0.001}});
    if(path==='/org/v1/rerank')return Response.json({results:[{index:0,relevance_score:.2},{index:1,relevance_score:.9}]});
    if(path==='/org/v1/moderations' && new Headers(init?.headers).get('authorization')===`Bearer ${key}`)
      return Response.json({results:[{flagged:true,categories:{violence:true,'unsafe-field':true},note:'raw upstream private body'}],usage:{cost:0.003}});
    if(path==='/org/v1/segment' && init?.method==='POST' && new Headers(init.headers).get('authorization')===`Bearer ${key}`)
      return Response.json({num_tokens:4,tokenizer:`cl100k_base\u0007${key}`,chunks:['Chunk intended for export'],tokens:['upstream-token']});
    return new Response(null,{status:404});
  },()=>{throw new Error('No chat request expected');});
  await provider!.fetchDynamicModels!(key);
  const run=(name:string,params:Record<string,unknown>,signal?:AbortSignal)=>tools.get(`omniroute_${name}`)!.execute('tool-fixture',params,signal,undefined,ctx);
  return {tools,calls,ctx,notices,prompts,run,dispatch:(args:string)=>command.handler(args,ctx as Parameters<typeof command.handler>[1]),
    get discoveries(){return discoveries;},rotate(){active='changed-key';}};
}
const local=['omniroute_models','omniroute_preflight','omniroute_route'];
test('the native OMP tokenizer counts only supplied text, without a paid fallback, text echo or extra tool',async()=>{
  const h=await fixture({});
  const model=h.ctx.models.current()!;
  model.tokenizer='o200k';
  const inputs:string[]=[];
  Object.assign(h.ctx.ui,{input:async(label:string)=>{inputs.push(label);return 'Hello world!';}});
  await h.dispatch('context count --reserve 10');
  const local=JSON.parse(h.notices[0]);
  expect(local.rows[0].cells).toEqual(['example/chat','OMP estimate','3','255997','255987']);
  expect(local.notes.join(' ')).toContain('o200k');
  expect(inputs).toHaveLength(1);expect(inputs[0]).toMatch(/local/i);
  await h.dispatch('context count --model omniroute/example/structured --reserve 0 -- Hello world!');
  const fallback=JSON.parse(h.notices[1]);
  expect(fallback.rows[0].cells.slice(0,3)).toEqual(['example/structured','OMP estimate','3']);
  expect(fallback.notes.join(' ')).toMatch(/default.*o200k/i);
  expect(h.notices.join(' ')).not.toMatch(/Hello world|private-fixture-session|fixture-dispatch-authority/);
  expect(h.calls).toEqual([]);expect(h.prompts).toEqual([]);expect(h.tools.size).toBe(0);
});
test('local count preserves the same indentation and trailing whitespace as the input dialog',async()=>{
  const h=await fixture({});
  h.ctx.models.current()!.tokenizer='o200k';
  const snippet='    return 1\n\t';
  let prompts=0;
  Object.assign(h.ctx.ui,{input:async()=>{prompts++;return snippet;}});
  await h.dispatch('context count');
  await h.dispatch(`context count --reserve 0 -- ${snippet}`);
  await h.dispatch('context count -- return 1');
  const counts=h.notices.map(note=>JSON.parse(note).rows[0].cells[2]);
  expect(counts[1]).toBe(counts[0]);
  expect(Number(counts[0])).toBeGreaterThan(Number(counts[2]));
  expect(prompts).toBe(1);expect(h.calls).toEqual([]);expect(h.prompts).toEqual([]);
});
test('exporting a local estimate saves only the reviewed numbers and checks cancellation before publication',async()=>{
  const cwd=await mkdtemp(join(tmpdir(),'omni-text-count-'));
  try{
    const h=await fixture({});
    let allow=false;
    const reviews:string[]=[];
    Object.assign(h.ctx,{cwd,isIdle:()=>true});
    Object.assign(h.ctx.ui,{confirm:async(_title:string,review:string)=>{reviews.push(review);return allow;}});
    const command='context count --reserve 0 --out estimate.json -- Hello world!';
    await h.dispatch(command);
    expect(await readdir(cwd)).toEqual([]);
    allow=true;await h.dispatch(command);
    const content=await readFile(join(cwd,'estimate.json'),'utf8');
    expect(JSON.parse(content)).toMatchObject({model:'example/chat',source:'OMP estimate',inputTokens:3,reserve:0});
    expect(reviews).toHaveLength(2);
    expect(reviews[0]).toContain('estimate.json');
    expect([content,...reviews,...h.notices].join(' ')).not.toMatch(/Hello world|private-fixture-session|fixture-dispatch-authority/);
    expect(h.calls).toEqual([]);
  }finally{await rm(cwd,{recursive:true,force:true,maxRetries:3,retryDelay:100});}
});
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

test('local model tool filters structured output independently of tools, reasoning and specialty kinds',async()=>{
  const h=await fixture({OMNIROUTE_AGENT_TOOLS:'read',OMNIROUTE_REQUIRE_TOOLS:'false'});
  Object.assign(h.ctx,{hasUI:false,toolContext:{hasUI:false},mode:'print'});
  const list=async(params:Record<string,unknown>)=>{
    const result=await h.run('models',params),content=result.content[0];
    expect(result.isError).toBe(false);
    return content?.type==='text'?content.text:'';
  };
  const filtered=await list({capability:'structured',limit:1});
  expect(filtered.match(/^example\/\S+/gm)).toEqual(['example/structured']);
  expect(filtered).toMatch(/^example\/structured · chat · text, structured · /m);
  expect(await list({capability:'structured',kind:'embedding'})).toMatch(/No matching/);
  const all=await list({query:'example/'});
  expect(all).toMatch(/^example\/explicit-no · chat · text, tools, reasoning · /m);
  expect(all).toMatch(/^example\/chat · chat · text, tools · /m);
  expect(all).not.toMatch(/^example\/encoder.*structured/m);
  expect(h.prompts).toEqual([]);expect(h.calls).toEqual([]);
});

test('agent catalog results page after filtering, retain complete long IDs and never rediscover or cross keys',async()=>{
  const ids=Array.from({length:42},(_,i)=>`target/${String(i).padStart(2,'0')}-${'a'.repeat(272)}`);
  const h=await fixture({OMNIROUTE_AGENT_TOOLS:'read'},ids.flatMap((id,index)=>[
    {id:`target/unsupported-${index}`,type:'embedding'},
    {id,context_length:128000,max_input_tokens:96000,max_output_tokens:4096,pricing:{input:0,output:2},
     capabilities:{structured_output:true},name:'PRIVATE_NAME'},
  ]));
  const baseQuery={kind:'chat',query:'TARGET/',limit:25,capability:'structured',minContext:96000,minOutput:4096,pricing:'estimated'};
  let offset=0;
  const seen:string[]=[];
  for(let page=0;page<5;page++){
    const result=await h.run('models',{...baseQuery,offset});
    expect(result.isError).toBe(false);
    const body=result.content[0].text;
    expect(body.length).toBeLessThanOrEqual(8192);expect(body).toContain('not a live availability guarantee');
    expect(body).not.toMatch(/PRIVATE_NAME|unsupported-|private-fixture|fixture-dispatch-authority/);
    const rows=body.split('\n').filter(line=>line.startsWith('target/'));
    for(const row of rows){
      const [id,kind,capabilities,window,price,output,provider]=row.split(' · ');
      expect([kind,capabilities,window,price,output,provider]).toEqual(['chat','text, structured','96000','0 / 2','4096','omniroute']);
      seen.push(id);
    }
    const next=body.match(/next offset: (\d+)/i);
    if(!next)break;
    expect(Number(next[1])).toBeGreaterThan(offset);
    offset=Number(next[1]);expect(offset).toBe(seen.length);
  }
  expect(seen).toEqual(ids);
  for(const params of [{offset:ids.length},{minContext:96001},{minOutput:4097},{pricing:'unknown'}]){
    const result=await h.run('models',{...baseQuery,...params});
    expect(result.content[0].text).toMatch(/no (more )?matching/i);expect(result.content[0].text).not.toMatch(/next offset/i);
  }
  for(const params of [{offset:-1},{offset:1.5},{minContext:0},{minOutput:0}]){
    expect((await h.run('models',params)).isError).toBe(true);
  }
  h.rotate();
  const lost=await h.run('models',{...baseQuery,offset:1});
  expect(lost.isError).toBe(true);expect(JSON.stringify(lost)).not.toContain('target/');
  expect(h.discoveries).toBe(1);expect(h.calls).toEqual([]);expect(h.prompts).toEqual([]);
});

test('the local agent receives both audio providers and never uses catalog placeholders as known prices or limits',async()=>{
  const h=await fixture({OMNIROUTE_AGENT_TOOLS:'read',OMNIROUTE_REQUIRE_TOOLS:'false'},[
    {id:'audio/shared',type:'audio',subtype:'speech'},{id:'audio/shared',type:'audio',subtype:'transcription'},
    {id:'audio/plain',type:'audio',subtype:'speech'},
    {id:'kr/credits',owned_by:'kiro',pricing:{input:0,output:0}},
    {id:'sample/variable',pricing:{input:1,output:2,variable:true}},
  ]);
  const list=async(params:Record<string,unknown>)=>(await h.run('models',params)).content[0].text;
  const first=await list({query:'audio/',limit:1});
  expect(first).toMatch(/next offset: 1/i);
  const audio=first+'\n'+await list({query:'audio/',offset:1});
  expect(audio).toMatch(/^audio\/shared · tts .* · omniroute-speech$/m);
  expect(audio).toMatch(/^audio\/shared · stt .* · omniroute$/m);
  expect(audio).toMatch(/^audio\/plain · tts .* · omniroute$/m);
  const credits=await list({query:'kr/'});
  expect(credits).toContain('credits');expect(credits).not.toContain('0 / 0');
  expect(await list({query:'kr/',minContext:1})).toMatch(/No matching/);
  expect(await list({query:'example/chat',minOutput:1})).toMatch(/No matching/);
  expect(await list({query:'sample/',pricing:'variable'})).toContain('sample/variable');
  expect(h.discoveries).toBe(1);expect(h.calls).toEqual([]);
});

test('interactive approval is exact, per-action and separate from host grants; expanded native card shows actual outcome, not arguments',async()=>{
  const h=await fixture(enabled);
  expect([...h.tools.keys()].sort()).toEqual([...local,...['classify','fetch','image_edit','map','moderate','music','ocr','segment','sound','translate','upscale','video'].map(name=>'omniroute_'+name)].sort());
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

test('approved native segmentation saves only projected JSON and returns no source or chunk text to the model',async()=>{
  const cwd=await mkdtemp(join(tmpdir(),'omni-segment-'));
  try{
    const h=await fixture(enabled);
    Object.assign(h.ctx,{cwd});
    const params={text:'Explicit private source',return_chunks:true,max_chunk_length:100,output:'segments.json'};
    const approve=h.ctx.ui.approve!;
    Object.assign(h.ctx.ui,{approve:async()=> 'deny'});
    expect((await h.run('segment',params)).isError).toBe(true);
    expect(h.calls).toEqual([]);
    expect(await readdir(cwd)).toEqual([]);
    Object.assign(h.ctx.ui,{approve});
    const result=await h.run('segment',params);
    expect(result.isError).toBe(false);
    expect(h.prompts).toHaveLength(1);
    expect(h.prompts[0]).toMatch(/23 bytes.*100 characters/);
    expect(h.calls).toEqual([{path:'/org/v1/segment',body:{content:params.text,return_chunks:true,max_chunk_length:100}}]);
    const content=await readFile(join(cwd,'segments.json'),'utf8');
    expect(JSON.parse(content)).toEqual({tokens:4,tokenizer:'cl100k_base[redacted]',chunks:['Chunk intended for export']});
    expect(JSON.stringify(result.content)).toMatch(/25 characters/);
    expect(JSON.stringify(result)).not.toMatch(/Explicit private source|Chunk intended for export|fixture-dispatch-authority|upstream-token/);
  }finally{await rm(cwd,{recursive:true,force:true,maxRetries:3,retryDelay:100});}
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
