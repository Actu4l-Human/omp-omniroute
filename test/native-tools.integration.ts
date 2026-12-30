import {test,expect} from 'bun:test';
import {existsSync} from 'node:fs';
import {mkdtemp,readFile,readdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setImmediate as tick} from 'node:timers/promises';
import {AssistantMessageEventStream,AuthStorage,type AssistantMessage} from '@oh-my-pi/pi-ai';
import {buildModel} from '@oh-my-pi/pi-catalog/build';
import {closeModelCache} from '@oh-my-pi/pi-catalog/model-cache';
import {createAgentSession,convertToLlm,ModelRegistry,SessionManager,Settings,zod,
  type AgentSession,type ExtensionAPI,type ExtensionContext,type ProviderConfig,type ToolDefinition} from '@oh-my-pi/pi-coding-agent';
import {createTestTerminal} from '@oh-my-pi/pi-tui/testing/terminal';
import {__saveDirsForTests,setAgentDir} from '@oh-my-pi/pi-utils';
import {installOmniRoute} from '../src/install.ts';
import {registerResultCards,type ResultCardDetails} from '../src/result-cards.ts';
import {removeFixtureProfile} from './profile-cleanup.ts';
import {mp4} from './video-fixtures.ts';
import {startFixtureSession} from './fixture-session.ts';

const key='fixture-dispatch-authority',session='private-fixture-session',text='Private example for categorization';
const base='https://loopback.invalid/org/v1';
const enabled={OMNIROUTE_AGENT_TOOLS:'approved',OMNIROUTE_ONLINE_TOOLS:'true',OMNIROUTE_IMAGE_EDIT:'true',OMNIROUTE_VIDEO:'true',OMNIROUTE_MEDIA:'true'};
type CustomSend=Parameters<ExtensionAPI['sendMessage']>;
type CustomRenderer=Parameters<ExtensionAPI['registerMessageRenderer']>[1];
type FixtureOptions={cwd?:string;mode?:ExtensionContext['mode'];renderer?:'throw';sender?:'throw';
  file?:string;ensureOnDisk?:()=>Promise<void>;serve?:(path:string,init?:RequestInit)=>Response|undefined};
async function fixture(flags:Record<string,string>,catalogExtras:Record<string,unknown>[]=[],options:FixtureOptions={}){
  const tools=new Map<string,ToolDefinition>(),prompts:string[]=[],notices:string[]=[],calls:{path:string;body:unknown}[]=[];
  const focusChanges:((event:{agentId?:string},ctx:ExtensionContext)=>void)[]=[];
  const renders=new Map<string,CustomRenderer>(),sends:CustomSend[]=[];
  let sendAttempts=0;
  let provider:ProviderConfig|undefined,active=key;
  let discoveries=0;
  let command:Parameters<ExtensionAPI['registerCommand']>[1];
  let present:Parameters<ExtensionAPI['registerTranscriptPresenter']>[0]|undefined;
  let selected:typeof model|undefined;
  const model={id:'example/chat',provider:'omniroute',kind:'chat',api:'openai-completions',baseUrl:base,contextWindow:256000,maxTokens:2048};
  let start:Function;
  const pi={zod,on(name:string,listener:(event:{agentId?:string})=>void){
      if(name==='agent_view_changed')focusChanges.push(listener);
      if(name==='session_start')start=listener;
    },
    registerProvider(id:string,config:ProviderConfig){if(id==='omniroute'&&config.fetchDynamicModels)provider=config;},
    registerCommand(name:string,definition:typeof command){if(name==='omniroute')command=definition;},
    registerTranscriptPresenter(presenter:Parameters<ExtensionAPI['registerTranscriptPresenter']>[0]){present=presenter;},
    registerTool(tool:ToolDefinition){if(tools.has(tool.name))throw new Error('duplicate tool');tools.set(tool.name,tool);},
    registerMessageRenderer:(type:string,renderer:CustomRenderer)=>{
      if(options.renderer==='throw')throw new Error('private registration failure');
      if(renders.has(type))throw new Error('duplicate renderer');
      renders.set(type,renderer);
    },
    sendMessage:(...send:CustomSend)=>{
      sendAttempts++;
      if(options.sender==='throw')throw new Error('private send failure');
      sends.push(send);
    }};
  const ctx={mode:options.mode??'tui',hasUI:true,toolContext:{hasUI:true},cwd:options.cwd??process.cwd(),agent:{kind:'main'},isIdle:()=>false,
    models:{current:()=>selected,list:()=>[model]},sessionManager:{getSessionId:()=>session,getSessionFile:()=>options.file,ensureOnDisk:options.ensureOnDisk},
    modelRegistry:{getProviderWebSearch:()=>provider?.webSearch,getAvailable:()=>[model],find:()=>undefined,getApiKeyForProvider:async()=>active,
      isSelectorSuppressed:()=>false},
    ui:{getLinkClicksAvailable:()=>false,notify:(message:string)=>notices.push(message),confirm:async(_title:string,message:string)=>{prompts.push(message);return true;},
      approve:async({full,session:grant,grants}:any)=>{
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
    const served=options.serve?.(path,init);
    if(served)return served;
    if(path==='/org/v1/models/health')return Response.json({data:[{id:'example/chat',state:'ok',private:session}]});
    if(path==='/org/v1/embeddings')return Response.json({model:'example/encoder',data:[{index:0,embedding:[1,0,2]}],usage:{cost:0.001}});
    if(path==='/org/v1/rerank')return Response.json({results:[{index:0,relevance_score:.2},{index:1,relevance_score:.9}]});
    if(path==='/org/v1/moderations' && new Headers(init?.headers).get('authorization')===`Bearer ${key}`)
      return Response.json({results:[{flagged:true,categories:{violence:true,'unsafe-field':true},note:'raw upstream private body'}],usage:{cost:0.003}});
    if(path==='/org/v1/segment' && init?.method==='POST' && new Headers(init.headers).get('authorization')===`Bearer ${key}`)
      return Response.json({num_tokens:4,tokenizer:`cl100k_base\u0007${key}`,chunks:['Chunk intended for export'],tokens:['upstream-token']});
    return new Response(null,{status:404});
  },()=>{throw new Error('No chat request expected');});
  await startFixtureSession(ctx,provider!,key,start!);
  selected=model;
  const run=(name:string,params:Record<string,unknown>,signal?:AbortSignal)=>tools.get(`omniroute_${name}`)!.execute('tool-fixture',params,signal,undefined,ctx);
  return {tools,calls,ctx,notices,prompts,renders,sends,run,dispatch:(args:string)=>command.handler(args,ctx as Parameters<typeof command.handler>[1]),
    get sendAttempts(){return sendAttempts;},get discoveries(){return discoveries;},rotate(){active='changed-key';},
    focus(agentId?:string){for(const listener of focusChanges)listener({agentId},ctx);},
    present(result:unknown,toolName='omniroute_models'){return present?.({type:'toolCall',toolName,id:'tool-fixture',isError:false,isPartial:false,result} as never);}};
}
const local=['omniroute_models','omniroute_preflight','omniroute_route'];

test('a native local collection picker can revisit cached results, preview privately and close on focus loss without another embedding',async()=>{
  const selector=new URL('./ui/overlays/pickers/search-selector.tsx',import.meta.resolve('@oh-my-pi/pi-coding-agent'));
  const {SearchSelector}=await import(selector.href);
  const h=await fixture({OMNIROUTE_RETRIEVAL:'true'},[],{serve:path=>path==='/org/v1/embeddings'?
    Response.json({model:'example/encoder',data:[{index:0,embedding:[1,1,0]},{index:1,embedding:[0,1,1]}]}):undefined});
  Object.assign(h.ctx,{isIdle:()=>true});
  const docs=['unselected local contents','word '.repeat(150)+'Marker [a.b] private passage'];
  const input=['example/encoder',JSON.stringify(docs)];
  Object.assign(h.ctx.ui,{input:async()=>input.shift(),select:async()=>{throw new Error('Local passages cannot use a mirrored selector.');}});
  await h.dispatch('memory index');
  expect(h.notices.at(-1)).toContain('index ready');
  expect(h.calls.map(call=>call.path)).toEqual(['/org/v1/embeddings']);
  const size=()=>({rows:22,columns:68});
  let picker='',filtered='',restored='',detail='',closed=false,retired=false;
  Object.assign(h.ctx.ui,{
    searchSelect:async(title:string,source:unknown)=>{
      let choice:number|undefined;
      const layer=SearchSelector({source,title,onSelect:(value:number)=>{choice=value;},onCancel:()=>{}});
      const term=createTestTerminal(()=>({layer}),size());
      try{
        term.focus(layer);await tick();
        const screen=()=>{term.render();return term.screen().join('\n');};
        picker=screen();term.type('[A.B]');await tick();filtered=screen();
        term.type('!');await tick();term.press('backspace');await tick();restored=screen();
        term.press('enter');return choice;
      }finally{term.dispose();}
    },
    custom:async(build:Function,options:{signal:AbortSignal})=>{
      const layer=await build({size},undefined,undefined,()=>{closed=true;});
      const term=createTestTerminal(()=>({layer}),size());
      try{
        term.focus(layer);term.press('end');term.render();detail=term.screen().join('\n');
        term.press('escape');h.focus('child');retired=options.signal.aborted;
      }finally{term.dispose();}
    },
  });
  await h.dispatch('memory search local');
  expect(picker).toContain('Document 1');expect(picker).toContain('Document 2');
  for(const view of [filtered,restored]){
    expect(view).toContain('Document 2');expect(view).not.toMatch(/Document 1|private passage|unselected local/);
  }
  expect(detail.replace(/[│\s]+/g,' ')).toContain('Marker [a.b] private passage');expect(detail).not.toContain('unselected');
  expect(closed).toBe(true);expect(retired).toBe(true);
  expect(h.calls).toHaveLength(1);expect(h.prompts).toHaveLength(1);expect(h.sends).toEqual([]);
  expect(h.notices.join(' ')).not.toMatch(/passage|unselected|[aA]\.[bB]/);
  h.focus();
  Object.assign(h.ctx.ui,{searchSelect:async(_title:string,_source:unknown,{signal}:{signal:AbortSignal})=>{
    h.focus('child');retired=signal.aborted;return 0;
  }});
  detail='';retired=false;
  await h.dispatch('memory search local');
  expect(retired).toBe(true);expect(detail).toBe('');expect(h.calls).toHaveLength(1);
});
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
test('local token counting and the cached model tool use the same effective window without sending text',async()=>{
  const h=await fixture({OMNIROUTE_AGENT_TOOLS:'read'});
  Object.assign(h.ctx.models.current()!,{contextWindow:96000});
  await h.dispatch('context count --reserve 10 -- Hello world!');
  expect(JSON.parse(h.notices.at(-1)!).rows[0].cells).toEqual(['example/chat','OMP estimate','3','95997','95997']);
  const result=await h.run('models',{query:'example/chat',contextMode:'effective',minContext:96000});
  expect(result.isError).toBe(false);
  expect(result.content[0].text).toContain('example/chat · chat · text, tools · 96000 ·');
  expect((await h.run('models',{contextMode:'unrecognized'})).isError).toBe(true);
  expect((await h.run('models',{source:'gateway',contextMode:'standard'})).isError).toBe(true);
  expect(h.calls).toEqual([]);expect(h.prompts).toEqual([]);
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
    const h=await fixture({},[],{cwd});
    let allow=false;
    const reviews:string[]=[];
    Object.assign(h.ctx,{isIdle:()=>true});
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

test('only a completed untruncated local model result is eligible for native transcript compaction',async()=>{
  const h=await fixture({OMNIROUTE_AGENT_TOOLS:'read'});
  const local=await h.run('models',{query:'example/chat'});
  const original=structuredClone(local);
  expect(h.present(local)?.compact?.label).toContain('1 cached row');
  expect(local).toEqual(original);
  expect(local.content[0].text).toContain('example/chat');
  expect(h.present(await h.run('models',{limit:1}))).toBeUndefined();
  expect(h.present(await h.run('models',{query:'missing'}))).toBeUndefined();
  expect(h.calls).toEqual([]);
});

test('explicit gateway model discovery returns only current mapped IDs without changing the cached catalog',async()=>{
  const blocked='example/hidden-by-local-config',unknown='example/never-mapped';
  const h=await fixture({OMNIROUTE_AGENT_TOOLS:'read',OMNIROUTE_EXCLUDE:blocked},[{id:blocked}],{
    serve(path,init){
      if(path!=='/org/v1/models/query')return;
      expect(init?.method).toBe('POST');
      expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${key}`);
      return Response.json({object:'list',data:[{id:'example/chat',name:'PRIVATE_NAME',internal_note:session},
        {id:blocked},{id:unknown},{id:`example/${key}`}]});
    },
  });
  Object.assign(h.ctx,{hasUI:false,toolContext:{hasUI:false},mode:'print'});
  const result=await h.run('models',{source:'gateway',capabilities:['vision','tool_calling'],kind:'chat',minContext:128000,maxOutput:4096,limit:4});
  expect(result.isError).toBe(false);
  expect(result.details?.cost).toBe('Metadata only');
  expect(h.present(result)).toBeUndefined();
  expect(result.content[0].text).toMatch(/^example\/chat\s*$/m);
  expect(JSON.stringify(result)).not.toMatch(/hidden-by-local|never-mapped|PRIVATE_NAME|private-fixture-session|fixture-dispatch-authority/);
  expect(h.calls).toEqual([{path:'/org/v1/models/query',body:{capabilities:['vision','tool_calling'],kind:'chat',min_context:128000,max_output:4096,limit:4}}]);
  expect(h.prompts).toEqual([]);
  const cached=await h.run('models',{query:'example'});
  expect(cached.isError).toBe(false);expect(cached.details?.cost).toBe('Local only');
  expect(cached.content[0].text).toContain('example/structured');
  expect(h.discoveries).toBe(1);expect(h.calls).toHaveLength(1);
});

test('gateway model discovery refuses unsupported or free-text tool filters and stale roster access before dispatch',async()=>{
  const h=await fixture({OMNIROUTE_AGENT_TOOLS:'read'});
  for(const params of [{source:'gateway',query:'untrusted text'},{source:'gateway',q:'untrusted text'},
    {source:'gateway',owned_by:'private'},{source:'gateway',exclude:['hidden/model']},
    {source:'gateway',capabilities:['vision','arbitrary-data']},{source:'gateway',kind:'tts'},
    {source:'gateway',offset:1},{source:'gateway',pricing:'estimated'},
    {source:'gateway',minOutput:4096},{source:'gateway',capability:'tools'},
    {capabilities:['vision']},{source:'cached',maxOutput:4096},{source:'cached',limit:26}]){
    const result=await h.run('models',params);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).not.toMatch(/untrusted text|arbitrary-data|hidden\/model/);
  }
  h.rotate();
  const stale=await h.run('models',{source:'gateway'});
  expect(stale.isError).toBe(true);expect(stale.content[0].text).not.toContain('example/chat');
  expect(h.calls).toEqual([]);expect(h.prompts).toEqual([]);
});

test('gateway model discovery withholds the entire shortlist if the effective credential changes during the request',async()=>{
  let rotate:()=>void;
  const h=await fixture({OMNIROUTE_AGENT_TOOLS:'read'},[],{
    serve(path){
      if(path!=='/org/v1/models/query')return;
      rotate();
      return Response.json({object:'list',data:[{id:'example/chat'}]});
    },
  });
  rotate=h.rotate;
  const result=await h.run('models',{source:'gateway',limit:1});
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toMatch(/credential changed|results withheld/i);
  expect(result.content[0].text).not.toContain('example/chat');
  expect(h.calls).toEqual([{path:'/org/v1/models/query',body:{limit:1}}]);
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

const videoModel='provider/family/model-v1.1';
const videoPrompt='A private clip description';
const videoRequestId='req_private_video_card';
const falJob='5da65bda-d5a8-434a-a941-772c852c341d';
const videoCatalog=[{id:videoModel,type:'video'}];
const videoItem={b64_json:mp4.toString('base64'),format:'mp4'};
const cardFlags={...enabled,OMNIROUTE_RESULT_CARDS:'on',OMNIROUTE_INSPECT_REQUESTS:'false'};
const cardSummary='OmniRoute operation result.';
const generate=(output:string)=>`media video generate ${videoModel} ${output} ${videoPrompt}`;
function videoResponse(path:string,init?:RequestInit):Response|undefined{
  if(path==='/org/v1/videos/generations' && init?.method==='POST'){
    const request_id=JSON.parse(String(init.body)).prompt==='Restricted clip'?'tagtail':videoRequestId;
    return Response.json({data:[{...videoItem,request_id}]});
  }
  if(path===`/org/v1/fal/jobs/${falJob}` && init?.method==='GET'){
    return Response.json({id:falJob,status:'COMPLETED',output:{video:videoItem}});
  }
}

test('approved video commands publish a display-only transcript result after save, but the native tool does not',async()=>{
  const cwd=await mkdtemp(join(tmpdir(),'omni-result-video-'));
  try{
    const durable:Buffer[][]=[];
    const h=await fixture(cardFlags,videoCatalog,{cwd,serve:videoResponse,file:join(cwd,'session.jsonl'),
      async ensureOnDisk(){durable.push(await Promise.all((await readdir(cwd)).map(name=>readFile(join(cwd,name)))));}});
    Object.assign(h.ctx,{isIdle:()=>true});
    await h.dispatch(generate('clip.mp4'));
    expect(durable).toEqual([[mp4]]);
    expect(h.calls).toEqual([{path:'/org/v1/videos/generations',body:{model:videoModel,prompt:videoPrompt,response_format:'b64_json'}}]);
    expect(h.prompts).toHaveLength(1);
    expect(await readFile(join(cwd,'clip.mp4'))).toEqual(mp4);
    expect(h.sends).toEqual([[{customType:'omniroute-result',content:cardSummary,display:true,excludeFromContext:true,
      details:{kind:'video',status:'completed',modelId:videoModel,path:'./clip.mp4',bytes:mp4.length,elapsedMs:expect.any(Number)}},
      {triggerTurn:false}]]);
    expect(h.notices.join('\n')).not.toMatch(/Saved clip\.mp4/);
    expect(JSON.stringify(h.sends)).not.toMatch(/private clip|req_private_video_card|b64_json|fixture-dispatch-authority|private-fixture-session/);

    Object.assign(h.ctx,{isIdle:()=>false});
    const tool=await h.run('video',{action:'generate',model:videoModel,output:'tool.mp4',prompt:videoPrompt});
    expect(tool.isError).toBe(false);
    expect(JSON.stringify(tool.content)).toContain('Saved tool.mp4');
    expect(await readFile(join(cwd,'tool.mp4'))).toEqual(mp4);
    expect(h.calls).toHaveLength(2);
    expect(h.sends).toHaveLength(1);
    expect(durable).toHaveLength(1);

    Object.assign(h.ctx,{isIdle:()=>true});
    await h.dispatch(`media video generate ${videoModel} clip-tagtail.mp4 Restricted clip`);
    expect(await readFile(join(cwd,'clip-tagtail.mp4'))).toEqual(mp4);
    expect(h.sends).toHaveLength(2);
    expect(h.sends[1][0]).toMatchObject({details:{kind:'video',status:'completed',modelId:videoModel}});
    expect(h.sends[1][0]).not.toHaveProperty('details.path');
    expect(h.sends[1][0]).not.toHaveProperty('details.bytes');
    expect(JSON.stringify(h.sends)).not.toContain('tagtail');
    expect(h.notices).toContain(`Saved clip-tagtail.mp4 (${mp4.length} bytes).`);

    await h.dispatch(generate('batch_results_final.mp4'));
    expect(await readFile(join(cwd,'batch_results_final.mp4'))).toEqual(mp4);
    expect(h.sends).toHaveLength(3);
    expect(h.sends[2][0].details).toMatchObject({kind:'video',status:'completed'});
    expect(h.sends[2][0].details).not.toHaveProperty('bytes');
    expect(JSON.stringify(h.sends)).not.toContain('batch_results_final');
    expect(h.notices.filter(message=>message.includes('batch_results_final'))).toEqual([`Saved batch_results_final.mp4 (${mp4.length} bytes).`]);
  }finally{await rm(cwd,{recursive:true,force:true});}
});

for(const example of [
  {name:'cards off',flags:{OMNIROUTE_RESULT_CARDS:'off'},rendererStillPresent:true},
  {name:'no-log on',flags:{OMNIROUTE_NO_LOG:'true'},rendererStillPresent:true},
  {name:'renderer throws during registration',options:{renderer:'throw'}},
  {name:'send API throws',options:{sender:'throw'},sendAttempts:1},
  {name:'session materialization unavailable',options:{file:'session.jsonl'}},
  {name:'session materialization fails',options:{file:'session.jsonl',ensureOnDisk:async()=>{throw new Error('private disk failure');}}},
  {name:'non-TUI mode',options:{mode:'print'},poll:true},
] satisfies {name:string;flags?:Record<string,string>;options?:FixtureOptions;rendererStillPresent?:boolean;sendAttempts?:number;poll?:boolean}[]){
  test(`video keeps its saved-file notice when ${example.name}`,async()=>{
    const cwd=await mkdtemp(join(tmpdir(),'omni-result-fallback-'));
    try{
      const h=await fixture({...cardFlags,...example.flags},videoCatalog,{cwd,serve:videoResponse,...example.options});
      Object.assign(h.ctx,{isIdle:()=>true});
      await h.dispatch(example.poll?`media video poll ${falJob} clip.mp4`:generate('clip.mp4'));
      if(example.rendererStillPresent)expect(h.renders.has('omniroute-result')).toBe(true);
      expect(await readFile(join(cwd,'clip.mp4'))).toEqual(mp4);
      expect(h.calls).toHaveLength(1);
      expect(h.sends).toEqual([]);
      expect(h.sendAttempts).toBe(example.sendAttempts??0);
      expect(h.notices.filter(message=>message.startsWith('Saved '))).toEqual([`Saved clip.mp4 (${mp4.length} bytes).`]);
      expect(h.notices.join('\n')).not.toMatch(/private (?:registration|send|disk) failure/);
    }finally{await rm(cwd,{recursive:true,force:true});}
  });
}

const savedCard:ResultCardDetails={kind:'video',status:'completed',modelId:'example/video',path:'./clip.mp4',bytes:24,elapsedMs:1250};
const privateCardFields={modelId:'example/resp_1234567890',receiptId:'resp_1234567890',statusMessage:'raw upstream error',
  prompt:'raw card prompt',upstreamUrl:'https://private.invalid/file.mp4'};
function cardScreen(renderer:CustomRenderer,details:unknown,expanded=false):string{
  const card=renderer({role:'custom',customType:'omniroute-result',content:cardSummary,display:true,
    excludeFromContext:true,timestamp:1,details},{expanded},{} as never);
  expect(card).toBeDefined();
  const terminal=createTestTerminal(()=>({layer:card as never}),{columns:84,rows:12});
  try{return terminal.screen().join('\n');}finally{terminal.dispose();}
}

test('native result renderer projects saved metadata and rechecks untrusted restored fields',async()=>{
  const h=await fixture({OMNIROUTE_RESULT_CARDS:'off'});
  const render=h.renders.get('omniroute-result')!;
  const screen=cardScreen(render,savedCard);
  for(const label of ['omniroute','Video generation','Completed','./clip.mp4 · 24 bytes · 1.3 s','Model: example/video']){
    expect(screen).toContain(label);
  }
  const both={...savedCard,receiptId:'0123456789ab'};
  const compact=cardScreen(render,both);
  expect(compact).toContain('Receipt: 0123456789ab');
  expect(compact).not.toContain('Model: example/video');
  const expanded=cardScreen(render,both,true);
  expect(expanded).toContain('Model: example/video');
  expect(expanded).toContain('Receipt: 0123456789ab');
  expect(expanded.indexOf('Model: example/video')).toBeLessThan(expanded.indexOf('Receipt: 0123456789ab'));
  const sends:CustomSend[]=[];
  const emit=await registerResultCards({registerMessageRenderer(){},sendMessage(...send:CustomSend){sends.push(send);}} as unknown as ExtensionAPI);
  for(const path of ['./sk-testfake000000000.mp4','./resp_1234567890.mp4','./clip\u001b[31m.mp4']){
    const hostile={...savedCard,...privateCardFields,path};
    expect(await emit!(h.ctx,hostile,()=>true,()=>false)).toBe(false);
    const restored=cardScreen(render,hostile,true);
    expect(restored).toContain('Completed');
    expect(restored).toContain('1.3 s');
    expect(restored).not.toMatch(/sk-testfake|resp_1234567890|clip\.mp4|31m|24 bytes|raw upstream|raw card|private\.invalid/);
  }
  expect(sends.map(([payload])=>payload)).toEqual(Array.from({length:3},()=>({customType:'omniroute-result',
    content:cardSummary,display:true,excludeFromContext:true,details:{kind:'video',status:'completed',elapsedMs:1250}})));
  expect(render({role:'custom',customType:'omniroute-result',content:cardSummary,display:true,timestamp:1,
    details:{kind:'unknown',status:'completed'}},{expanded:false},{} as never)).toBeUndefined();
});

async function withCardSession(run:(sdk:AgentSession,manager:SessionManager,cwd:string)=>Promise<void>){
  const cwd=await mkdtemp(join(tmpdir(),'omni-result-transcript-'));
  const restore=__saveDirsForTests();
  let auth:AuthStorage|undefined,manager:SessionManager|undefined,sdk:AgentSession|undefined;
  try{
    setAgentDir(cwd);
    auth=await AuthStorage.create(':memory:');
    await auth.credentials.set('openai',{type:'api_key',source:'login',key});
    const settings=Settings.isolated({'advisor.enabled':false,'compaction.enabled':false,'retry.enabled':false,
      'providers.cacheWarming':'off','prewalk.auto':'off','find.enabled':'off'});
    const registry=new ModelRegistry(auth,join(cwd,'models.yml'),{ignoreLocalModelConfig:true,cacheDbPath:join(cwd,'models.db'),
      settings,fetch:async()=>{throw new Error('Registry must not reach the network');}});
    const model=buildModel({id:'fixture-transcript',name:'Transcript fixture',provider:'openai',api:'openai-completions',
      baseUrl:base,reasoning:false,input:['text'],cost:{input:0,output:0,cacheRead:0,cacheWrite:0},contextWindow:8192,maxTokens:2048});
    manager=SessionManager.create(cwd,cwd);
    ({session:sdk}=await createAgentSession({cwd,agentDir:cwd,model,modelRegistry:registry,settings,sessionManager:manager,
      bindProcessState:false,restrictToolNames:true,toolNames:[],enableMCP:false,enableLsp:false,
      enableIrc:false,skipPythonPreflight:true,skills:[],promptTemplates:[],noContextFiles:true,disableExtensionDiscovery:true,
      deferInteractiveStartupWork:true,systemPrompt:'Fixture assistant.',deadline:Date.now()+5000}));
    await run(sdk,manager,cwd);
  }finally{
    try{if(sdk)await sdk.dispose();else await manager?.close();}
    finally{
      // session.dispose() leaves the shared models.db open, blocking removal on Windows.
      try{await auth?.close();}
      finally{closeModelCache();restore();await removeFixtureProfile(cwd);}
    }
  }
}

async function wireStockCards(sdk:AgentSession,manager:SessionManager){
  const sends:CustomSend[]=[],accepted:Promise<boolean>[]=[];
  const emit=await registerResultCards({registerMessageRenderer(){},sendMessage(...send:CustomSend){
    sends.push(send);
    accepted.push(sdk.sendCustomMessage(...send));
  }} as unknown as ExtensionAPI);
  expect(emit).toBeDefined();
  const ctx={mode:'tui',hasUI:true,agent:{kind:'main'},sessionManager:manager,ui:{getLinkClicksAvailable:()=>false}} as unknown as ExtensionContext;
  const send=async(details:ResultCardDetails=savedCard,replacesNotice=true)=>{
    expect(await emit!(ctx,details,()=>true,value=>value.includes(key))).toBe(replacesNotice);
    await accepted.at(-1);
    return sends.at(-1)![0];
  };
  return {send};
}

function transcriptCards(manager:SessionManager){
  return manager.buildSessionContext({transcript:true}).messages
    .filter(message=>message.role==='custom' && message.customType==='omniroute-result');
}

test('stock OMP persists result cards at idle and after a held turn without exposing them to provider context',async()=>{
  await withCardSession(async(sdk,manager,cwd)=>{
    manager.appendCustomEntry('transcript-fixture-anchor',{});
    const {send}=await wireStockCards(sdk,manager);
    const displayEvents:unknown[]=[];
    const unsubscribe=sdk.subscribe(event=>{
      if(event.type==='message_end' && event.message.role==='custom' && event.message.customType==='omniroute-result'){
        displayEvents.push(event.message);
      }
    });
    const providerContexts:string[]=[];
    const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
    let turn:Promise<unknown>|undefined;
    sdk.agent.streamFn=(model,context)=>{
      const stream=new AssistantMessageEventStream();
      const answer:AssistantMessage={role:'assistant',api:model.api,provider:model.provider,model:model.id,
        content:[{type:'text',text:'A fixture reply.'}],stopReason:'stop',timestamp:Date.now(),
        usage:{input:1,output:1,cacheRead:0,cacheWrite:0,totalTokens:2,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}};
      providerContexts.push(JSON.stringify(context));
      const complete=()=>stream.push({type:'done',reason:'stop',message:answer});
      stream.push({type:'start',partial:{...answer,content:[]}});
      if(providerContexts.length===1){entered.resolve();void release.promise.then(complete);}
      else complete();
      return stream;
    };
    try{
      await send();
      await sdk.waitForIdle();
      expect(displayEvents).toEqual([expect.objectContaining({display:true,details:savedCard})]);
      expect(providerContexts).toEqual([]);
      expect(transcriptCards(manager)).toHaveLength(1);

      turn=sdk.prompt('Provider turn is intentionally held.');
      expect(await Promise.race([entered.promise.then(()=>true),turn.then(()=>false)])).toBe(true);
      const queuedCard={...savedCard,path:'./second.mp4',bytes:32};
      await send(queuedCard);
      expect(providerContexts).toHaveLength(1);
      expect(displayEvents).toHaveLength(1);
      expect(transcriptCards(manager)).toHaveLength(1);
      release.resolve();
      await turn;
      await sdk.waitForIdle();
      expect(providerContexts).toHaveLength(1);
      expect(displayEvents).toHaveLength(2);
      expect(displayEvents[1]).toMatchObject({display:true,details:queuedCard,excludeFromContext:true});
      expect(transcriptCards(manager)).toHaveLength(2);

      await sdk.prompt('Explicit follow-up afterwards.');
      await sdk.waitForIdle();
      expect(providerContexts).toHaveLength(2);
      expect(providerContexts[1]).toContain('Explicit follow-up afterwards.');
      for(const context of providerContexts)expect(context).not.toMatch(/OmniRoute operation result|clip\.mp4|second\.mp4|example\/video/);
      const file=manager.getSessionFile()!;
      await manager.flush();
      await sdk.dispose();
      const reopened=await SessionManager.open(file,cwd,undefined,{throwIfMissing:true});
      try{
        const restored=transcriptCards(reopened);
        expect(restored.map(message=>message.details)).toEqual([savedCard,queuedCard]);
        expect(restored.every(message=>message.excludeFromContext===true)).toBe(true);
        const provider=JSON.stringify(convertToLlm(reopened.buildSessionContext({transcript:true}).messages));
        expect(provider).toContain('Explicit follow-up afterwards.');
        expect(provider).not.toMatch(/OmniRoute operation result|clip\.mp4|second\.mp4|example\/video/);
        const first=reopened.getBranch().find(entry=>entry.type==='custom_message' && entry.customType==='omniroute-result');
        expect(first?.parentId).toBeTruthy();
        reopened.branch(first!.parentId!);
        expect(transcriptCards(reopened)).toEqual([]);
      }finally{await reopened.close();}
    }finally{release.resolve();await turn?.catch(()=>{});unsubscribe();}
  });
});

test('first-result-only stock OMP sessions keep a sanitized result after close and reopen',async()=>{
  await withCardSession(async(sdk,manager,cwd)=>{
    let providerCalls=0;
    sdk.agent.streamFn=()=>{providerCalls++;throw new Error('A result card must never contact the provider');};
    const file=manager.getSessionFile()!;
    expect(existsSync(file)).toBe(false);
    const {send}=await wireStockCards(sdk,manager);
    const details={...savedCard,...privateCardFields,path:`./${key}.mp4`};
    expect(await send(details,false)).toEqual({customType:'omniroute-result',content:cardSummary,display:true,excludeFromContext:true,
      details:{kind:'video',status:'completed',elapsedMs:1250}});
    await sdk.waitForIdle();
    expect(providerCalls).toBe(0);
    expect(existsSync(file)).toBe(true);
    await manager.flush();
    await sdk.dispose();
    const reopened=await SessionManager.open(file,cwd,undefined,{throwIfMissing:true});
    try{
      expect(transcriptCards(reopened)).toEqual([expect.objectContaining({excludeFromContext:true,
        details:{kind:'video',status:'completed',elapsedMs:1250}})]);
      expect(reopened.getBranch().some(entry=>entry.type==='message' && entry.message.role==='assistant')).toBe(false);
    }finally{await reopened.close();}
  });
});

test('approved native segmentation saves only projected JSON and returns no source or chunk text to the model',async()=>{
  const cwd=await mkdtemp(join(tmpdir(),'omni-segment-'));
  try{
    const h=await fixture(enabled,[],{cwd});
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
    // A command context for another workspace must not inherit this session's file access.
    Object.assign(h.ctx,{cwd:process.cwd()});
    expect((await h.run('segment',{...params,output:'moved.json'})).isError).toBe(true);
    expect(h.calls).toHaveLength(1);
    expect(h.prompts).toHaveLength(1);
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
  const interrupted=await h.run('moderate',{text},controller.signal);
  expect(interrupted.isError).toBe(true);
  expect(interrupted.content[0].text).toMatch(/no billable request sent/i);
  expect(interrupted.content[0].text).not.toMatch(/remote work may continue/i);
  Object.assign(h.ctx.ui,{approve:async()=>{h.rotate();return 'once';}});
  expect((await h.run('moderate',{text})).isError).toBe(true);
  expect(h.calls).toEqual([]);
});

test('registerTranscriptPresenter renders concise 1-row summaries for all non-models omniroute_* tools',async()=>{
  const h=await fixture({...enabled,OMNIROUTE_RETRIEVAL:'true'});
  const res=await h.run('moderate',{text});
  expect(res.isError).toBe(false);
  const compact=h.present(res,'omniroute_moderate');
  expect(compact?.compact?.label).toMatch(/OmniRoute Moderation · Completed · \d+ ms/);
  const health=await h.run('health',{model:'example/chat'});
  expect(health.isError).toBe(false);
  expect(h.present(health,'omniroute_health')?.compact?.label).toMatch(/OmniRoute Model health · Completed · \d+ ms/);
  // Unmarked omniroute_models never falls through to toolDisplayNames.
  expect(h.present(res,'omniroute_models')).toBeUndefined();
});
