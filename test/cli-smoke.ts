import { existsSync } from 'node:fs';
import { mkdtemp, rm, mkdir, copyFile, cp, open, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { join, parse } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readModelCache } from '@oh-my-pi/pi-catalog/model-cache';
import { DEFAULT_CACHE_TTL_MS } from '@oh-my-pi/pi-catalog/model-manager';
import { RpcClient } from '@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client';
import { VERSION as sdkVersion } from '@oh-my-pi/pi-utils';
import { createStdioSpecialtyFixture } from './cli-stdio-specialties.ts';
import { cliSmokeSuccess, smokeCliPath, testEnvironment } from './run-bun.ts';

// The SDK launcher also prints omp/<version>. Check the resolved file before even running --version.
async function standaloneCli(path:string){
  const target=await realpath(path);
  const message='OMNIROUTE_SMOKE_CLI must point to a standalone OMP native executable, not an SDK launcher or script';
  assert.ok((await stat(target)).isFile(),message);
  const file=await open(target,'r');
  try{
    const header=Buffer.alloc(64);
    const read=async(offset:number)=>assert.equal((await file.read(header,0,header.length,offset)).bytesRead,header.length,message);
    await read(0);
    const magic=header.readUInt32BE(0);
    if(process.platform==='linux'){
      // ELF64, little endian, executable or position-independent executable.
      assert.ok(magic===0x7f454c46&&header[4]===2&&header[5]===1&&[2,3].includes(header.readUInt16LE(16))&&header.readBigUInt64LE(24)!==0n,message);
    }else if(process.platform==='win32'){
      // Bun's global package launcher is itself a PE executable.
      const {dir,name}=parse(target);
      assert.ok(!existsSync(join(dir,`${name}.bunx`)),message);
      assert.equal(header.readUInt16BE(0),0x4d5a,message);
      await read(header.readUInt32LE(60));
      // PE signature and IMAGE_FILE_EXECUTABLE_IMAGE, excluding DLLs.
      assert.ok(header.readUInt32BE(0)===0x50450000&&(header.readUInt16LE(22)&0x2002)===2,message);
    }else{
      assert.equal(process.platform,'darwin',message);
      // Universal Mach-O files point to their first architecture's Mach header.
      if(magic===0xcafebabe)await read(header.readUInt32BE(16));
      if(magic===0xcafebabf)await read(Number(header.readBigUInt64BE(16)));
      assert.ok(header.readUInt32LE(0)===0xfeedfacf&&header.readUInt32LE(12)===2,message);
    }
  }finally{await file.close();}
  return target;
}

const repo=fileURLToPath(new URL('../',import.meta.url));
const externalCli=smokeCliPath();
const cliCommand=externalCli===undefined?[process.execPath,'--no-env-file',join(repo,'node_modules/@oh-my-pi/pi-coding-agent/dist/cli.js')]:[await standaloneCli(externalCli)];
const calls:string[]=[];const chatRequests:{headers:Headers;model:unknown}[]=[];
let failModels=false;let failedDiscoveries=0;
const codexId='cx/gpt-6.1-sol';
const codexRequests:{model:unknown;tier:unknown;tag:string|null}[]=[];
const marker='OMNIROUTE_TOOL_FIXTURE_7b42';
const searchQuery='loopback catalog fixture';const searchMarker='OMNIROUTE_SEARCH_FIXTURE_9a37';
const inlineImage='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
let toolScenario:{name:'read'|'web_search'|'omniroute_models';requests:number;followUp:boolean;failure?:unknown}|undefined;
// Native-protocol rows: Responses is selected by api_format:'responses' or supported_endpoints without 'chat';
// Messages only for verified Claude ownership. IDs are preserved verbatim on the wire, prefix included.
// codex/ and gh/ cover the canonical and alias Responses prefixes; cx/ stays the chat-completions tier row.
const responsesId='codex/gpt-6.1-sol';
const responsesAliasId='gh/gpt-6.1-sol';
const claudeId='cc/claude-sonnet-5-5';
const anthropicId='anthropic/claude-haiku-4-5-20251001';
type WireRequest={path:string;method:string;headers:Headers;body:Record<string,unknown>};
const nativeRequests:WireRequest[]=[];
const responsesCost=0.0211;const messagesCost=0.0337;
const frame=(data:unknown)=>`data: ${JSON.stringify(data)}\n\n`;
/** One Anthropic Messages SSE stream in canonical frame order. */
const anthropicFrame=(type:string,payload:Record<string,unknown>)=>`event: ${type}\ndata: ${JSON.stringify({type,...payload})}\n\n`;
function anthropicStream(messageId:string,model:string,blocks:Record<string,unknown>[],stop:'end_turn'|'tool_use',outputTokens:number,cost:number){
  return anthropicFrame('message_start',{message:{id:messageId,type:'message',role:'assistant',model,content:[],usage:{input_tokens:120,output_tokens:1}}})+
    blocks.flatMap((block,index)=>[
      anthropicFrame('content_block_start',{index,content_block:block.start}),
      ...block.deltas.map(delta=>anthropicFrame('content_block_delta',{index,delta})),
      anthropicFrame('content_block_stop',{index}),
    ]).join('')+
    anthropicFrame('message_delta',{delta:{stop_reason:stop},usage:{output_tokens:outputTokens,cost}})+
    anthropicFrame('message_stop',{});
}
function record(value:unknown):Record<string,unknown>{
  assert.ok(value!==null && typeof value==='object' && !Array.isArray(value),'Expected a JSON object');
  return value as Record<string,unknown>;
}
function records(value:unknown):Record<string,unknown>[]{
  assert.ok(Array.isArray(value),'Expected a JSON array');return value.map(record);
}
function satisfiesHost(version:string,host:string){
  const runtime=record(globalThis).Bun;
  const semver=record(record(runtime).semver);
  assert.ok(typeof semver.satisfies==='function','CLI smoke requires Bun.semver.satisfies');
  return semver.satisfies(version,host)===true;
}
let gatewayPrefix='/v1';let nativeFailure:unknown;let fastRequested=false;
const stdioSpecialties=createStdioSpecialtyFixture();
async function gatewayResponse(request:Request){
  // A configured gateway prefix precedes /v1 on the wire; strip it so each route asserts the full path once.
  const pathname=new URL(request.url).pathname;calls.push(pathname);
  const specialty=stdioSpecialties.handle(request,pathname);
  if(specialty)return specialty;
  const path=pathname.slice(gatewayPrefix.length);
  if(request.headers.get('authorization')!=='Bearer fixture-key'){
    if(toolScenario)toolScenario.failure=new Error('Missing fixture bearer');
    if(path.startsWith('/images/'))nativeFailure=new Error('Missing image fixture bearer');
    return new Response('Unauthorized',{status:401});
  }
  if(pathname==='/audio/v1/models' && request.method==='GET' && !request.headers.has('x-api-key')){
    return Response.json({object:'list',data:[
      {id:'duplex',type:'audio',subtype:'speech'},
      {id:'duplex',type:'audio',subtype:'transcription'},
    ]});
  }
  if(pathname==='/v1/systemone/models' && request.method==='GET' && !request.headers.has('x-api-key')){
    return Response.json({object:'list',data:[
      {id:'openai/gpt-6-luna',object:'model',owned_by:'openai',type:'decisions',api_format:'decisions',supported_endpoints:['decisions'],capabilities:{decision:true},pricing:null},
      {id:'typesafe/jev-latest',object:'model',owned_by:'typesafe',type:'decisions',api_format:'systemone'},
      {id:'openrouter/typesafe/jev-1.13',object:'model',owned_by:'openrouter',type:'decisions',api_format:'systemone',supported_endpoints:['decisions']},
    ]},{headers:{'X-OmniRoute-Catalog-Status':'complete'}});
  }
  if(pathname==='/v1/search' && request.method==='POST' && toolScenario?.name==='web_search'){
    const body=record(await request.json());
    if(body.query!==searchQuery)return new Response('Unexpected search query',{status:400});
    return Response.json({provider:'brave-search',results:[{title:searchMarker,url:'https://example.test/result',snippet:'Fixture snippet'}],usage:{queries_used:1}});
  }
  if((path==='/images/generations' || path==='/images/edits') && request.method==='POST'){
    const body=record(await request.json());
    if(body.model!=='fixture-image' || body.prompt!=='a cube' || (path==='/images/edits' && !Array.isArray(body.images))){
      nativeFailure=new Error('Invalid image request');
      return new Response(null,{status:400});
    }
    if(path==='/images/generations')return Response.json({data:[{b64_json:inlineImage}]});
    return Response.json({data:[{url:new URL('/unapproved-image',request.url).href}]});
  }
  if(path==='/models' && failModels){
    failedDiscoveries++;
    return new Response('Fixture outage',{status:503});
  }
  if(path==='/models')return Response.json({data:[
    {id:'fixture-chat',type:'chat',context_length:8192,max_output_tokens:1024,capabilities:{tool_calling:true},pricing:{input:1,output:2}},
    {id:'fixture-embedding',type:'embedding',context_length:8192},
    {id:'fixture-image',type:'image'},
    {id:codexId,type:'chat',owned_by:'cx',context_window:500000,max_context_window:872000,
      context_length:872000,max_input_tokens:872000,max_output_tokens:1024,capabilities:{tool_calling:true}},
    {id:responsesId,type:'chat',owned_by:'cx',api_format:'responses',context_length:8192,max_output_tokens:1024,capabilities:{tool_calling:true},pricing:{input:3,output:4}},
    {id:responsesAliasId,type:'chat',owned_by:'gh',supported_endpoints:['responses','ws:/responses'],context_length:8192,max_output_tokens:1024,capabilities:{tool_calling:true}},
    {id:claudeId,type:'chat',owned_by:'claude',context_length:8192,max_output_tokens:1024,capabilities:{tool_calling:true,reasoning:true,effort_tiers:['low','high']},pricing:{input:5,output:6}},
    {id:anthropicId,type:'chat',owned_by:'anthropic',context_length:8192,max_output_tokens:1024,capabilities:{tool_calling:true}},
  ]});
  if(path==='/models/health')return Response.json({data:[{id:'fixture-chat',state:'ok'}]});
  if(pathname===gatewayPrefix.slice(0,-3)+'/api/usage/om-usage')return Response.json({allowed:true,personal:{dailySpentUsd:1.25,dailyLimitUsd:5}});
  if(path==='/chat/completions'){
    const body=record(await request.clone().json());
    chatRequests.push({headers:request.headers,model:body.model});
    if(body.model===codexId)codexRequests.push({model:body.model,tier:body.service_tier,tag:request.headers.get('x-omniroute-session-id')});
  }
  if(path==='/chat/completions' && toolScenario){
    try{
      assert.equal(request.method,'POST');
      const body=record(await request.json());assert.equal(body.model,'fixture-chat');
      const {name}=toolScenario;const callId=`call_${name}_1`;
      const input=name==='read'?{path:fixturePath}:name==='web_search'?{query:searchQuery}:{query:'fixture-image',offset:0,limit:1};
      // OMP also activates non-hidden extension tools alongside an explicit built-in list.
      const declared=records(body.tools).map(tool=>record(tool.function).name).filter(tool=>tool!=='report_issue');
      assert.deepEqual(declared.sort(),name==='omniroute_models'?['omniroute_models','omniroute_preflight','omniroute_route']:[name]);
      toolScenario.requests++;
      const messages=records(body.messages);const results=messages.filter(message=>message.role==='tool');
      if(toolScenario.requests===1){
        assert.equal(results.length,0);
        const args=JSON.stringify(input);const split=Math.floor(args.length/2);
        return new Response(
          frame({id:'tool-r',object:'chat.completion.chunk',choices:[{index:0,delta:{role:'assistant',tool_calls:[{index:0,id:callId,type:'function',function:{name,arguments:args.slice(0,split)}}]},finish_reason:null}]})+
          frame({id:'tool-r',object:'chat.completion.chunk',choices:[{index:0,delta:{tool_calls:[{index:0,function:{arguments:args.slice(split)}}]},finish_reason:null}]})+
          frame({id:'tool-r',object:'chat.completion.chunk',choices:[{index:0,delta:{},finish_reason:'tool_calls'}]})+'data: [DONE]\n\n',
          {headers:{'content-type':'text/event-stream'}});
      }
      assert.equal(toolScenario.requests,2,'Unexpected extra chat request');
      assert.equal(results.length,1);assert.equal(results[0].tool_call_id,callId);
      const expected=name==='read'?marker:name==='web_search'?searchMarker:'fixture-image';
      assert.ok(JSON.stringify(results[0].content).includes(expected),`${name} did not return the fixture marker`);
      if(name==='omniroute_models')assert.match(JSON.stringify(results[0].content),/fixture-image · image .* · omniroute/);
      const toolCalls=messages.flatMap(message=>message.tool_calls===undefined?[]:records(message.tool_calls));
      assert.equal(toolCalls.length,1);const call=record(toolCalls[0].function);assert.equal(call.name,name);
      assert.equal(typeof call.arguments,'string');assert.deepEqual(JSON.parse(String(call.arguments)),input);
      toolScenario.followUp=true;
      const content=name==='read'?'File contents verified.':name==='web_search'?'Search results verified.':'Native catalog verified.';
      return new Response(
        frame({id:'tool-final',object:'chat.completion.chunk',choices:[{index:0,delta:{role:'assistant',content},finish_reason:null}]})+
        frame({id:'tool-final',object:'chat.completion.chunk',choices:[{index:0,delta:{},finish_reason:'stop'}]})+
        frame({id:'tool-final',object:'chat.completion.chunk',choices:[],usage:{prompt_tokens:100,completion_tokens:10,total_tokens:110,cost:0.0123}})+'data: [DONE]\n\n',
        {headers:{'content-type':'text/event-stream'}});
    }catch(error){toolScenario.failure=error;return new Response('Invalid tool scenario request',{status:400});}
  }
  if(path==='/chat/completions')return new Response(frame({id:'r',object:'chat.completion.chunk',choices:[{index:0,delta:{role:'assistant',content:'OmniRoute smoke passed.'},finish_reason:null}]})+
    frame({id:'r',object:'chat.completion.chunk',choices:[{index:0,delta:{},finish_reason:'stop'}]})+
    frame({id:'r',object:'chat.completion.chunk',choices:[],usage:{prompt_tokens:100,completion_tokens:10,total_tokens:110,cost:0.0123}})+'data: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
  if(path==='/responses'||path==='/messages')return nativeProtocol(path,pathname,request);
  return new Response('Not found',{status:404});
  /** Responses and Messages round trips: a streamed read call, the real file result, then final text. */
  async function nativeProtocol(route:'/responses'|'/messages',fullPath:string,request:Request):Promise<Response>{
    try{
      assert.equal(request.method,'POST');
      const body=record(await request.json());const headers=request.headers;
      nativeRequests.push({path:fullPath,method:request.method,headers,body});
      const responses=route==='/responses';
      const expectedModel=responses?(gatewayPrefix==='/v1'?responsesId:responsesAliasId):(gatewayPrefix==='/v1'?claudeId:anthropicId);
      assert.equal(body.model,expectedModel,'Wire model ID must be the exact gateway ID');
      assert.equal(headers.get('authorization'),'Bearer fixture-key');
      assert.equal(headers.get('x-api-key'),null,'Bearer-only gateway must not receive x-api-key');
      const sse={headers:{'content-type':'text/event-stream'}};
      if(responses){
        assert.equal(body.stream,true);assert.equal(body.store,false);assert.equal(body.previous_response_id,undefined);
        // OMP sends `service_tier` only when a Fast tier is requested; the wrapper strips it for
        // Copilot-shaped ids. The served-tier echo is nested in the terminal event and may downgrade.
        const copilotShape=/^(?:gh|github)\//.test(expectedModel);
        assert.equal(body.service_tier,fastRequested&&!copilotShape?'priority':undefined,'Unexpected service_tier for '+expectedModel);
        const servedTier=fastRequested&&!copilotShape?'priority':'default';
        assert.deepEqual(records(body.tools).map(tool=>tool.name).filter(name=>name!=='report_issue'),['read']);
        const outputs=records(body.input).filter(item=>item.type==='function_call_output');
        if(outputs.length===0){
          const args=JSON.stringify({path:fixturePath});const split=Math.floor(args.length/2);
          const call={type:'function_call',id:'fc_tool_1',call_id:'call_read_native_1',name:'read',arguments:args};
          return new Response(
            frame({type:'response.created',response:{id:'resp_tool',status:'in_progress'}})+
            frame({type:'response.output_item.added',output_index:0,item:{...call,arguments:''}})+
            frame({type:'response.function_call_arguments.delta',item_id:call.id,output_index:0,delta:args.slice(0,split)})+
            frame({type:'response.function_call_arguments.delta',item_id:call.id,output_index:0,delta:args.slice(split)})+
            frame({type:'response.function_call_arguments.done',item_id:call.id,output_index:0,arguments:args})+
            frame({type:'response.output_item.done',output_index:0,item:call})+
            frame({type:'response.completed',response:{id:'resp_tool',status:'completed',model:body.model,service_tier:servedTier,output:[call],usage:{input_tokens:120,output_tokens:14,total_tokens:134,cost:responsesCost}}}),sse);
        }
        assert.equal(outputs.length,1,'Unexpected extra Responses request');assert.equal(outputs[0].call_id,'call_read_native_1');
        assert.ok(String(outputs[0].output).includes(marker),'Read tool did not return the file marker');
        const message={type:'message',id:'msg_final',role:'assistant',status:'completed',content:[{type:'output_text',text:'Native fixture verified.'}]};
        return new Response(
          frame({type:'response.created',response:{id:'resp_final',status:'in_progress'}})+
          frame({type:'response.output_item.added',output_index:0,item:{...message,content:[]}})+
          frame({type:'response.output_text.delta',item_id:message.id,output_index:0,content_index:0,delta:'Native fixture verified.'})+
          frame({type:'response.output_item.done',output_index:0,item:message})+
          frame({type:'response.completed',response:{id:'resp_final',status:'completed',model:body.model,service_tier:servedTier,output:[message],usage:{input_tokens:130,output_tokens:9,total_tokens:139,cost:responsesCost}}}),sse);
      }
      // A selected effort must reach the gateway as native adaptive thinking and output_config.
      assert.equal(body.stream,true);assert.ok(Number(body.max_tokens)>0);
      if(expectedModel===claudeId){
        assert.equal(record(body.thinking).type,'adaptive');
        assert.equal(record(body.output_config).effort,'high');
      }
      // A gateway relay is not the first-party endpoint: no Claude Code OAuth profile or beta fingerprint.
      const beta=headers.get('anthropic-beta')??'';
      assert.ok(!/claude-code|oauth-|cch=/.test(beta),'Relay must not carry Claude Code/OAuth betas: '+beta);
      assert.equal(headers.get('x-app'),null);
      assert.equal(headers.get('anthropic-dangerous-direct-browser-access'),null);
      assert.equal(headers.get('anthropic-version'),'2023-06-01');
      assert.deepEqual(records(body.tools).map(tool=>tool.name).filter(name=>name!=='report_issue'),['read']);
      const messages=records(body.messages);
      const blocks=(role:string)=>messages.filter(message=>message.role===role&&typeof message.content!=='string').flatMap(message=>records(message.content));
      const results=blocks('user').filter(block=>block.type==='tool_result');
      if(results.length===0){
        const args=JSON.stringify({path:fixturePath});const split=Math.floor(args.length/2);
        return new Response(anthropicStream('msg_native_tool',body.model,[
          {start:{type:'text',text:''},deltas:[{type:'text_delta',text:'Reading the fixture.'}]},
          {start:{type:'tool_use',id:'toolu_native_1',name:'read',input:{}},deltas:[{type:'input_json_delta',partial_json:args.slice(0,split)},{type:'input_json_delta',partial_json:args.slice(split)}]},
        ],'tool_use',24,messagesCost),sse);
      }
      assert.equal(results.length,1,'Unexpected extra Messages request');
      assert.equal(results[0].tool_use_id,'toolu_native_1');assert.equal(results[0].is_error,false);
      assert.ok(JSON.stringify(results[0].content).includes(marker),'Read tool did not return the file marker');
      const uses=blocks('assistant').filter(block=>block.type==='tool_use');
      assert.equal(uses.length,1);assert.equal(uses[0].id,'toolu_native_1');assert.equal(uses[0].name,'read');
      assert.deepEqual(uses[0].input,{path:fixturePath});
      return new Response(anthropicStream('msg_native_final',body.model,[
        {start:{type:'text',text:''},deltas:[{type:'text_delta',text:'Native fixture '},{type:'text_delta',text:'verified.'}]},
      ],'end_turn',9,messagesCost),sse);
    }catch(error){nativeFailure=error;return new Response('Invalid native scenario request',{status:400});}
  }
}
// Observe HTTP and HTTPS CONNECT attempts even if discovery swallows the error.
let blockedConnections=0;
const blockedHosts=new Set<string>();
const denyProxySocket={
  open(){blockedConnections++;},
  data(socket:{end(response:string):void},data:Uint8Array){
    // Keep only an unambiguous proxy target host, never userinfo, paths, queries or headers.
    const prefix=new TextDecoder().decode(data.subarray(0,512));
    const host=/^(?:CONNECT |[A-Z]+ https?:\/\/)([a-z0-9.-]+|\[[a-f0-9:]+\])(?::\d+)?[ /?#]/i.exec(prefix)?.[1];
    if(host)blockedHosts.add(host);
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
  },
};
let gatewayUrl:string,proxyEnv:Record<string,string>;
const assertIsolated=()=>assert.equal(blockedConnections,0,'Unexpected HTTP(S) egress from the OMP smoke child'+
  (blockedHosts.size?`: ${[...blockedHosts].join(', ')}`:''));
const cliEnvironment=(reported:boolean,extra:Record<string,string>={},baseUrl=`${gatewayUrl}/v1`):Record<string,string>=>({...cliEnv,
  OMNIROUTE_BASE_URL:baseUrl,OMNIROUTE_API_KEY:'fixture-key',OMNIROUTE_REPORTED_COST:String(reported),OMNIROUTE_INSPECT_REQUESTS:String(reported),...extra,...proxyEnv,
});
function run(args:string[],reported:boolean,extraEnv:Record<string,string>={},baseUrl?:string,input?:Record<string,unknown>):Promise<string> {
  return runChild(args,cliEnvironment(reported,extraEnv,baseUrl),input===undefined?undefined:[input]);
}
async function runChild(args:string[],env:Record<string,string>,input?:readonly Record<string,unknown>[]):Promise<string> {
  const stdin=input===undefined?'ignore':Buffer.from(input.map(frame=>JSON.stringify(frame)+'\n').join(''));
  const proc=Bun.spawn([...cliCommand,...args],{cwd:env.HOME,env,stdin,stdout:'pipe',stderr:'pipe',timeout:45000});
  const [stdout,stderr,code]=await Promise.all([new Response(proc.stdout).text(),new Response(proc.stderr).text(),proc.exited]);
  checkChild(args,stdout,stderr,code);
  return stdout;
}
function checkChild(args:string[],stdout:string,stderr:string,code:number){
  stdioSpecialties.assertNoSecrets(stdout,stderr);
  assertIsolated();
  if(nativeFailure)throw nativeFailure;
  if(toolScenario?.failure)throw toolScenario.failure;
  // `omp models` can report loader errors on stderr and still exit 0 with an empty catalog.
  if(args[0]==='models'&&stderr.includes('Failed to load extension:')){
    if(/Failed to load extension:[^\r\n]*Cannot find package\b/i.test(stderr)){
      assert.fail('OmniRoute model discovery: Failed to load extension: Cannot find package. Check runtime imports in the isolated OMP profile.');
    }
    assert.fail('OmniRoute model discovery: Failed to load extension. Check the extension entry point and its compatibility with the selected OMP CLI.');
  }
  assert.equal(code,0,stderr+'\n'+stdout);
}
// RpcClient consumes extension UI frames internally. Read the stock JSONL
// protocol here so the check observes the menu a client actually receives.
async function checkMenu(args:string[],env:Record<string,string>,media:boolean){
  const before=calls.length;
  const options=['--mode','rpc','--model','omniroute/fixture-chat',...args];
  if(!media){
    // Load the staged helper in the child host, not through this runner's local SDK.
    const probe=join(env.HOME,'window-scope-fixture.ts');
    await writeFile(probe,`
      import {Settings,withActiveSettings} from '@oh-my-pi/pi-coding-agent/config/settings';
      import {contextFitter} from './agent/extensions/omniroute/src/model-windows.ts';
      export default function(pi){
        pi.registerCommand('fixture-window-scope',{description:'Inspect the fixture child scope',async handler(_,ctx){
          const settings=Settings.isolated({'compaction.modelThresholds':{'omniroute/${codexId}':600000},
            'task.agentCompactionThresholdOverrides':{reviewer:180000}});
          const model=ctx.modelRegistry.find('omniroute','${codexId}');
          await withActiveSettings(settings,async()=>{
            const scope={modelRegistry:ctx.modelRegistry,cwd:settings.getCwd()};
            const fit=await contextFitter(scope,undefined,'task'),child=await contextFitter(scope,undefined,'reviewer');
            ctx.ui.notify('Scoped windows: '+fit(model).contextWindow+' / '+child(model).contextWindow,'info');
          });
        }});
      }`);
    options.push('-e',probe);
  }
  const prompts=[
    {id:'menu',message:'/omniroute help media',notice:/\/omniroute media|Unknown or unavailable action/},
    {id:'local-count',message:'/omniroute context count --model fixture-chat --reserve 0 -- Hello world!',notice:/OMP estimate/},
    {id:'mapping',message:'/omniroute model -- fixture-chat',notice:/"effectiveContext"/},
    ...(!media?[{id:'windows',message:'/fixture-window-scope',notice:/Scoped windows: 872000 \/ 500000/}]:[]),
    {id:'preview',message:'/omniroute route roles preview clear',notice:/Configured resolution; session --models restrictions|preview.*unavailable/i},
    {id:'retired',message:'/omniroute-video generate private-fixture-marker',notice:/retired/},
  ];
  const proc=Bun.spawn([...cliCommand,...options],{cwd:env.HOME,env,stdin:'pipe',stdout:'pipe',stderr:'pipe',timeout:45000});
  const stderr=new Response(proc.stderr).text(),lines:string[]=[],notes:string[]=[];
  // Prompt success acknowledges admission. Closing stdin at that point can
  // dispose the session before an async slash command delivers its result.
  let step=0;
  function send(){
    const {id,message}=prompts[step];
    proc.stdin.write(JSON.stringify({id,type:'prompt',message})+'\n');
    return proc.stdin.flush();
  }
  try{
    await send();
    for await(const line of createInterface({input:Readable.fromWeb(proc.stdout)})){
      lines.push(line);
      const frame=record(JSON.parse(line));
      if(frame.type==='response')assert.equal(frame.success,true,`RPC rejected ${frame.id}`);
      if(frame.type==='prompt_result' && step<prompts.length && frame.id===prompts[step].id)
        assert.fail(`Command ${prompts[step].id} settled without its expected notification (${frame.status}).`);
      if(frame.type!=='extension_ui_request'||frame.method!=='notify')continue;
      const text=String(frame.message);
      notes.push(text);
      assert.notEqual(frame.notifyType,'error',`Command ${prompts[step]?.id} failed`);
      if(!prompts[step]?.notice.test(text))continue;
      if(++step===prompts.length)await proc.stdin.end();
      else await send();
    }
  }finally{
    if(step<prompts.length)proc.kill();
    await proc.exited;
  }
  checkChild(options,lines.join('\n'),await stderr,await proc.exited);
  const menu=notes.find(text=>prompts[0].notice.test(text));
  assert.ok(menu,'Missing local media help');
  assert.equal(menu.includes('/omniroute media video'),media);
  assert.equal(menu.includes('/omniroute media edit'),media);
  const retired=notes.find(text=>text.includes('retired')&&text.includes('/omniroute help'));
  assert.ok(retired);
  assert.equal(retired.includes('/omniroute media video'),media);
  const count=notes.find(note=>note.includes('OMP estimate'));
  assert.ok(count,'The packaged OMP host must count a synthetic snippet locally.');
  assert.deepEqual(JSON.parse(count).rows[0].cells.slice(0,3),['fixture-chat','OMP estimate','3']);
  assert.doesNotMatch(count,/Hello world/);
  const mapping=JSON.parse(notes.find(note=>note.includes('"effectiveContext"'))!);
  assert.equal(mapping.id,'fixture-chat');
  assert.equal(mapping.accepted,true);
  assert.equal(mapping.health,undefined);
  assert.match(mapping.source,/current local discovery/i);
  assert.match(mapping.visionWire,/OMP omits images|OMP can send images/i);
  const preview=notes.find(note=>note.includes('Configured resolution; session --models restrictions'));
  assert.ok(preview,'Packaged OMP should project the current session’s native preset and retry settings.');
  assert.match(preview,/No settings, models or history were changed/);
  assert.ok(!notes.join('').includes('private-fixture-marker'));
  assert.ok(calls.slice(before).every(path=>path.endsWith('/models')||path.endsWith('/om-usage')),
    'Help, local token counting and retired commands must never submit content');
}
const privateControls={OMNIROUTE_BYPASS_CACHE:'true',OMNIROUTE_BYPASS_MEMORY:'true',OMNIROUTE_NO_LOG:'true'};
function readWarmCache(path:string,version:string){
  if(version===`omp/${sdkVersion}`){
    const entry=readModelCache('omniroute',DEFAULT_CACHE_TTL_MS,Date.now,path);
    if(entry||externalCli===undefined)return entry;
  }
  // [PR19] A standalone build's app version or rules hash can differ from the SDK's.
  // Each fresh profile has one writer. Keep its exact payload and matching side row for comparison.
  const db=new DatabaseSync(path,{readOnly:true});
  try{
    const rows=records(db.prepare(`
      SELECT m.*, f.updated_at AS refreshed_at, f.authoritative AS refresh_authoritative
      FROM model_cache m LEFT JOIN model_cache_freshness f
        ON f.provider_id=m.provider_id AND f.materialization_policy=m.materialization_policy
        AND f.payload_updated_at=m.updated_at
      WHERE m.provider_id='omniroute' AND m.materialization_policy GLOB ?
    `).all(`app-${version.slice(4)}:*`));
    assert.equal(rows.length,1,`Expected one OmniRoute cache payload written by ${version}`);
    const [row]=rows;
    // In schema 15 only compat can be a compact reference; id and api are literal JSON fields.
    assert.ok(row.version===15&&typeof row.models==='string',`Unsupported ${version} model cache; install the matching OMP SDK`);
    const age=Date.now()-Number(row.refreshed_at??row.updated_at);
    return {row:{...row},models:records(JSON.parse(row.models)),payloadIdentity:row.models_hash,
      fresh:age>=0&&age<=DEFAULT_CACHE_TTL_MS,authoritative:(row.refresh_authoritative??row.authoritative)===1,
      payloadAuthoritative:row.authoritative===1};
  }finally{db.close();}
}
async function checkWarmChat(env:Record<string,string>,version:string,api:'openai-completions'){
  const path=join(env.PI_CODING_AGENT_DIR,'models.db');
  // The SDK can reuse parsed model objects across reads; snapshot the complete entry, including side-row freshness.
  const snapshot=structuredClone(readWarmCache(path,version));
  assert.ok(snapshot?.payloadIdentity,'Expected a materialized host cache payload');
  assert.ok(snapshot.fresh && snapshot.authoritative && snapshot.payloadAuthoritative,'Expected a fresh authoritative discovery');
  assert.equal(snapshot.models.find(row=>row.id==='fixture-chat')?.api,api);
  const before=calls.length;
  failModels=true;
  const request={id:'warm',path:'/v1/chat/completions',body:{model:'omniroute/fixture-chat',messages:[{role:'user',content:'Say hello.'}]}};
  const output=await run(['auth-gateway','stdio'],true,{...env,...privateControls},undefined,request);
  failModels=false;
  const replies=output.trim().split(/\r?\n/).map(line=>record(JSON.parse(line)));
  const reply=replies.find(line=>line.id===request.id);
  assert.ok(reply,output);
  assert.equal(reply.status,200,output);
  const choices=records(record(reply.body).choices);
  assert.equal(record(choices[0].message).content,'OmniRoute smoke passed.');
  assert.deepEqual(calls.slice(before),['/v1/chat/completions'],`${api} cache must serve one chat without rediscovery`);
  const sent=chatRequests.at(-1)!;
  assert.equal(sent.model,'fixture-chat');
  assert.match(sent.headers.get('x-omniroute-session-id')??'',/^omp-[a-f0-9]{32}$/);
  for(const name of ['x-omniroute-no-cache','x-omniroute-no-memory','x-omniroute-no-log'])assert.equal(sent.headers.get(name),'true',name);
  assert.deepEqual(readWarmCache(path,version),snapshot,`Sessionless dispatch must not rewrite the ${api} cache or refresh its timestamp`);
}
let cliEnv:Record<string,string>;
async function exerciseCli(){
  cliEnv=await testEnvironment(root);
  const extensionDir=join(root,'agent','extensions','omniroute');await mkdir(extensionDir,{recursive:true});
  if(process.argv[2]){
    // Windows runners can spend more than ten seconds creating the source tree.
    // Keep a single bounded extraction; never retry into a partially staged profile.
    const started=performance.now(),timeout=60_000;
    const unpack=Bun.spawn(['tar','-xzf',process.argv[2],'-C',extensionDir,'--strip-components=1'],{env:cliEnv,stdout:'ignore',stderr:'pipe',timeout});
    const [stderr,code]=await Promise.all([new Response(unpack.stderr).text(),unpack.exited]);
    if(code!==0)assert.fail(`Packed extension extraction failed: tar exit ${code}, signal ${unpack.signalCode??'none'}, `+
      `${Math.round(performance.now()-started)} ms elapsed (limit ${timeout} ms). ${stderr.trim()}`);
  }else{
    for(const file of ['index.ts','package.json'])await copyFile(join(repo,file),join(extensionDir,file));
    await cp(join(repo,'src'),join(extensionDir,'src'),{recursive:true});
  }
  const version=(await run(['--version'],false)).trim();
  assert.match(version,/^omp\/\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
  if(externalCli!==undefined)console.log('Standalone OMP CLI:',JSON.stringify({path:cliCommand[0],version,sdkVersion}));
  const extension=join(extensionDir,'index.ts');
  // OMP reads omp.extensions, not omp.compatibility. Check the actual staged manifest against the selected CLI.
  const manifest=JSON.parse(await readFile(join(extensionDir,'package.json'),'utf8'));
  const host:unknown=manifest.omp.compatibility.host;
  assert.ok(typeof host==='string');
  const unsupported=process.argv[3]?.match(/^--expect-unsupported=(\d+\.\d+\.\d+)$/)?.[1];
  if(unsupported){
    assert.ok(externalCli,'Refusal checks require an explicit standalone host');
    assert.equal(version,`omp/${unsupported}`);
    assert.equal(satisfiesHost(unsupported,host),false,'Choose a host below the minimum');
    // RPC needs a selected model even for local commands. Use a separate static loopback provider.
    await writeFile(join(root,'agent','models.yml'),JSON.stringify({providers:{'smoke-only':{
      baseUrl:`${gatewayUrl}/v1`,api:'openai-completions',apiKey:'fixture-unused',models:[{id:'unused',name:'Unused fixture'}],
    }}}));
    for(const args of [[],['--no-extensions','-e',extension]]){
      const listed=record(JSON.parse(await run(['models','omniroute','--kind','all','--json',...args],false)));
      assert.deepEqual(listed.models,[]);
      // An absent or unloadable extension is not a successful refusal.
      const client=new RpcClient({args:[...args,'--offline','--no-lsp','--no-skills','--no-rules','--no-context-files','--no-session','--no-title'],
        model:'smoke-only/unused',command:cliCommand,cwd:root,env:cliEnvironment(false)});
      try{
        await client.start();
        const local=(await client.getAvailableCommands()).filter(c=>c.name==='omniroute');
        assert.equal(local.length,1);
        assert.ok(local[0].description?.includes(host.slice(2)),'Missing local upgrade guidance');
      }finally{await client.stop();}
    }
    assert.deepEqual(calls,[],'An unsupported OMP must not contact the gateway');
    assertIsolated();
    console.log(`OMP ${unsupported} refused before discovery: automatic and explicit packed extension loads`);
    return;
  }
  assert.ok(satisfiesHost(version.slice(4),host),`[R33] ${version} is outside the advertised host range ${host}`);

  // Use OMP's local credential store only: no inherited or fixture launch key.
  const stdioEnv={...await testEnvironment(join(root,'stdio-specialties')),...proxyEnv,OMNIROUTE_JUDGMENTS:'true'};
  await cp(extensionDir,join(stdioEnv.PI_CODING_AGENT_DIR,'extensions','omniroute'),{recursive:true});
  await stdioSpecialties.seed(stdioEnv.PI_CODING_AGENT_DIR,gatewayUrl);
  stdioSpecialties.assertReplies(await runChild(['auth-gateway','stdio'],stdioEnv,stdioSpecialties.frames),version);
  console.log('CLI stdio specialties: stored profile credentials served embedding, rerank, speech, transcription and both judgment formats; no broker snapshot route.');

  const discovered=JSON.parse(await run(['models','omniroute','--kind','all','--json'],false));
  assert.ok(calls.includes('/v1/models'),'Fresh profile must discover models through the authenticated loopback fixture');
  assert.deepEqual(records(record(discovered).models).map(m=>({id:m.id,kind:m.kind})).sort((a,b)=>String(a.id).localeCompare(String(b.id))),[
    {id:anthropicId,kind:'chat'},
    {id:claudeId,kind:'chat'},{id:responsesId,kind:'chat'},{id:codexId,kind:'chat'},
    {id:'fixture-chat',kind:'chat'},{id:'fixture-embedding',kind:'embedding'},{id:'fixture-image',kind:'image'},
    {id:responsesAliasId,kind:'chat'},
  ]);
  console.log('Automatic directory discovery in a fresh profile:',JSON.stringify(discovered));
  await checkWarmChat(cliEnv,version,'openai-completions');
  console.log('[R34] CLI sessionless native cache hit: one private chat, no rediscovery or cache changes');
  // The image hook must also run before session_start, with only cached rows.
  for(const action of ['generations','edits']){
    const path=`/v1/images/${action}`,before=calls.length;
    const body={model:'omniroute/fixture-image',prompt:'a cube',...(action==='edits'?{image:inlineImage}:{})};
    const output=await run(['auth-gateway','stdio'],false,{},undefined,{id:action,path,body});
    const reply=output.trim().split(/\r?\n/).map(line=>record(JSON.parse(line))).find(line=>line.id===action);
    assert.ok(reply,output);
    assert.deepEqual(calls.slice(before),[path],'One authenticated image POST, no discovery or result download');
    if(action==='generations'){
      assert.equal(reply.status,200,output);
      assert.equal(records(record(reply.body).data)[0].b64_json,inlineImage);
    }else{
      assert.ok(Number(reply.status)>=400,output);
      assert.doesNotMatch(output,/unapproved-image/);
    }
  }
  console.log('CLI cached images: accepted inline generation, refused a URL-only edit without a second request');
  const judgeArgs=['models','find','omniroute','--kind','judge','--json'];
  assert.deepEqual(record(JSON.parse(await run(judgeArgs,false))).models,[],'Judgment providers must be opt-in');
  const beforeUsage=calls.length;
  const usage=record(JSON.parse(await run(['usage','--provider','omniroute','--json'],false)));
  assert.ok(!calls.includes('/v1/me/status',beforeUsage),'Default CLI usage must not request live quota refresh');
  const reports=records(usage.reports);assert.equal(reports.length,1);
  const personal=records(reports[0].limits).find(limit=>limit.id==='personal:daily');
  assert.ok(personal);
  assert.equal(record(personal.amount).usedFraction,.25);assert.equal(record(personal.amount).remaining,3.75);
  console.log('Actual CLI personal usage fractions and remaining allowance: passed');
  await writeFile(fixturePath,marker,'utf8');
  for(const reported of [false,true]) {
    const models=JSON.parse(await run(['models','omniroute','--kind','all','--json','--no-extensions','-e',extension],reported));
    console.log(`Model-list mode reported-cost=${reported}:`,JSON.stringify(models));
    const text=JSON.stringify(models);
    for(const name of ['fixture-chat','fixture-embedding','fixture-image'])assert.ok(text.includes(name));
    assert.deepEqual(models.models.map((m:any)=>m.kind).sort(),['chat','chat','chat','chat','chat','chat','embedding','image']);
    const response=await run(['--no-extensions','-e',extension,'--tools=','--no-lsp','--no-skills','--no-rules','--no-context-files','--no-session','--no-title','--model','omniroute/fixture-chat','--mode','json','-p','Say hello.'],reported);
    assert.ok(response.includes('OmniRoute smoke passed.'),response);
    if(reported)assert.ok(response.includes('0.0123'),response);
    console.log(`CLI chat mode reported-cost=${reported}: passed`);
    toolScenario={name:'read',requests:0,followUp:false};
    const toolResponse=await run(['--no-extensions','-e',extension,'--tools','read','--no-lsp','--no-skills','--no-rules','--no-context-files','--no-session','--no-title','--model','omniroute/fixture-chat','--mode','json','-p','Read the fixture file and confirm its contents.'],reported);
    assert.equal(toolScenario.failure,undefined);assert.equal(toolScenario.requests,2);assert.equal(toolScenario.followUp,true);
    assert.ok(toolResponse.includes('File contents verified.'),toolResponse);
    console.log(`CLI read-tool round trip reported-cost=${reported}: two requests, file marker received, final text delivered`);
    toolScenario=undefined;
  }
  toolScenario={name:'omniroute_models',requests:0,followUp:false};
  const catalogResponse=await run(['--no-extensions','-e',extension,'--tools','omniroute_models','--no-lsp','--no-skills','--no-rules','--no-context-files','--no-session','--no-title','--model','omniroute/fixture-chat','--mode','json','-p','Find the image model.'],false,{OMNIROUTE_AGENT_TOOLS:'read'});
  assert.equal(toolScenario.failure,undefined);assert.equal(toolScenario.requests,2);assert.ok(toolScenario.followUp);
  assert.ok(catalogResponse.includes('Native catalog verified.'),catalogResponse);
  toolScenario=undefined;
  console.log('CLI native omniroute_models tool: discovered, executed, visible catalog returned to the model');
  // Native Responses and Messages read-tool round trips on the real CLI: Bearer-only auth, exact wire
  // model IDs, a streamed read call, the real file result, then final text with a nested reported cost.
  const nativeArgs=(model:string)=>['--no-extensions','-e',extension,'--tools','read','--no-lsp','--no-skills','--no-rules','--no-context-files','--no-session','--no-title','--model',`omniroute/${model}`,'--mode','json','-p','Read the fixture file and confirm its contents.'];
  const nativeRoundTrips:[string,string,number][]=[[responsesId,'/v1/responses',responsesCost],[claudeId,'/v1/messages',messagesCost]];
  for(const [model,route,cost] of nativeRoundTrips) {
    nativeFailure=undefined;nativeRequests.length=0;fastRequested=model===responsesId;
    const response=await run([...(model===claudeId?['--thinking','high']:[]),...nativeArgs(fastRequested?`${model}:fast`:model)],true);
    assert.ok(response.includes('Native fixture verified.'),response);
    assert.ok(response.includes(String(cost)),'Nested reported cost missing on '+route);
    assert.deepEqual(nativeRequests.map(r=>r.path),[route,route],'Expected exactly two '+route+' requests');
    assert.ok(nativeRequests.every(r=>r.method==='POST'));
    for(const sent of nativeRequests)assert.match(sent.headers.get('x-omniroute-session-id')??'',/^omp-[a-f0-9]{32}$/);
    console.log(`CLI native ${route} read-tool round trip: two requests, exact wire ID ${model}, Bearer only, file marker received, nested reported cost ${cost}`);
  }
  // A configured gateway prefix precedes /v1 on every native route; alias rows keep their exact IDs too.
  gatewayPrefix='/gateway/v1';
  const prefixedBase=`${gatewayUrl}/gateway/v1`;
  for(const [model,route] of [[responsesAliasId,'/gateway/v1/responses'],[anthropicId,'/gateway/v1/messages']] as const) {
    nativeFailure=undefined;nativeRequests.length=0;fastRequested=model===responsesAliasId;
    const response=await run(nativeArgs(fastRequested?`${model}:fast`:model),true,{},prefixedBase);
    assert.ok(response.includes('Native fixture verified.'),response);
    assert.deepEqual(nativeRequests.map(r=>r.path),[route,route],'Prefixed '+route+' requests did not preserve the gateway path');
  }
  gatewayPrefix='/v1';nativeRequests.length=0;
  assert.ok(calls.includes('/gateway/v1/models'),'Prefixed discovery did not preserve the gateway path');
  console.log('CLI native Responses/Messages prefixed gateway path: alias rows preserved exact IDs and /gateway/v1 prefix');
  const overridesPath=join(root,'overrides.json');await writeFile(overridesPath,JSON.stringify({'fixture-chat':{context_length:16384,capabilities:{vision:true},pricing:{input:3,output:4}}}));
  const controlled=await run(['--no-extensions','-e',extension,'--tools=','--no-lsp','--no-skills','--no-rules','--no-context-files','--no-session','--no-title','--model','omniroute/fixture-chat','--mode','json','-p','Say hello.'],true,{
    OMNIROUTE_OVERRIDES_FILE:overridesPath,OMNIROUTE_STICKY_SESSIONS:'true',OMNIROUTE_BYPASS_CACHE:'true',OMNIROUTE_BYPASS_MEMORY:'true',OMNIROUTE_NO_LOG:'true',
    OMNIROUTE_COMPRESSION:'off',OMNIROUTE_MEDIA:'true',OMNIROUTE_ONLINE_TOOLS:'true',OMNIROUTE_LEASES:'true',OMNIROUTE_JOBS:'true',OMNIROUTE_BATCHES:'true',
    OMNIROUTE_AGENT_TOOLS:'approved',OMNIROUTE_BACKGROUND_JOBS:'true',OMNIROUTE_REMOTE_AGENTS:'true',
  });
  assert.ok(controlled.includes('OmniRoute smoke passed.'));
  const controlledHeaders=chatRequests.at(-1)!.headers;
  assert.equal(controlledHeaders.get('x-omniroute-compression'),'off');
  assert.equal(controlledHeaders.has('x-omniroute-lease-owner'),false);
  assert.equal(controlledHeaders.get('x-omniroute-no-cache'),'true');assert.equal(controlledHeaders.get('x-omniroute-no-memory'),'true');assert.equal(controlledHeaders.get('x-omniroute-no-log'),'true');assert.match(controlledHeaders.get('x-session-id')??'',/^omp-[a-f0-9]{32}$/);
  const overridden=JSON.parse(await run(['models','omniroute','--kind','all','--json','--no-extensions','-e',extension],true));
  assert.equal(overridden.models.find((m:any)=>m.id==='fixture-chat').contextWindow,16384);
  console.log('Actual CLI request controls and persisted override mapping: passed');
  const headlessArgs=['--no-lsp','--no-skills','--no-rules','--no-context-files','--no-session','--no-title'];
  const chatArgs=['--no-extensions','-e',extension,'--tools=',...headlessArgs];
  const rpc=new RpcClient({args:chatArgs,model:`omniroute/${codexId}`,command:cliCommand,cwd:root,env:cliEnvironment(true)});
  try {
    await rpc.start();
    const available=await rpc.getAvailableCommands();
    assert.deepEqual(available.filter(c=>c.name.startsWith('omniroute')).map(c=>c.name),['omniroute']);
    const before=calls.length;
    await rpc.promptAndWait('/omniroute usage json',undefined,5000);
    assert.deepEqual(calls.slice(before),['/api/usage/om-usage'],'Grouped report runs locally, using stored quota only');
    assert.deepEqual(await rpc.setFastMode(true),{enabled:true,active:true});
    const state=await rpc.getState();
    assert.equal(state.fastModeSupported,true);
    assert.equal(state.fastModeEnabled,true);
    assert.equal(state.fastModeActive,true);
    assert.equal(state.slowModeSupported,true);
    assert.equal(state.planModeEnabled,false);
    assert.equal(state.extendedContextEnabled,false);
    assert.equal(state.model?.contextWindow,500000);
    for(const [mode,window] of [['on',872000],['off',500000]] as const){
      await rpc.promptAndWait(`/extended-context ${mode}`,undefined,5000);
      const fitted=await rpc.getState();
      assert.equal(fitted.extendedContextEnabled,mode==='on');
      assert.equal(fitted.model?.contextWindow,window);
    }
    assert.equal(state.computerActive,false);
    assert.equal(state.dictationAvailable,false);
    assert.ok(!state.advisorEnabled || state.advisors.every(item=>!item.model || !('headers' in item.model)));
    const fast=await rpc.promptAndWait('Run on the fast tier.',undefined,5000);
    assert.ok(JSON.stringify(fast).includes('0.0123'),'Reported cost missing on Fast turn');
    assert.deepEqual(await rpc.setFastMode(false),{enabled:false,active:false});
    await rpc.promptAndWait('Run without a tier override.',undefined,5000);
    assert.equal(await rpc.setSlowMode(true),true);
    await rpc.promptAndWait('Run on the flex tier.',undefined,5000);
    await rpc.setModel('omniroute','fixture-chat');
    const standard=await rpc.getState();
    assert.equal(standard.fastModeSupported,false);
    assert.equal(standard.fastModeActive,false);
    assert.equal(standard.slowModeEnabled,false);
    await assert.rejects(rpc.setFastMode(true),/Fast mode is unavailable/);
  } finally {await rpc.stop();}
  assertIsolated();
  await checkMenu(chatArgs,cliEnvironment(true),false);
  const fastSelector=await run([...chatArgs,'--model',`omniroute/${codexId}:fast`,'--mode','json','-p','Run with the fast selector.'],true);
  assert.ok(fastSelector.includes('0.0123'));
  assert.deepEqual(codexRequests.map(r=>[r.model,r.tier]),[[codexId,'priority'],[codexId,undefined],[codexId,'flex'],[codexId,'priority']]);
  for(const request of codexRequests)assert.match(request.tag??'',/^omp-[a-f0-9]{32}$/);
  console.log('Native OMP Fast/Flex controls and :fast selector: passed');
  // Reuse the persisted catalog with cost mode now disabled and discovery down.
  const beforeOutage=failedDiscoveries;
  failModels=true;
  const cached=await run(['--no-extensions','-e',extension,'--tools=','--no-lsp','--no-skills','--no-rules','--no-context-files','--no-session','--no-title','--model','omniroute/fixture-chat','--mode','json','-p','Say hello.'],false);
  assert.ok(failedDiscoveries>beforeOutage,'Cached fallback must survive a failed discovery in this invocation');
  assert.ok(cached.includes('OmniRoute smoke passed.'));assert.ok(!cached.includes('0.0123'));
  console.log('Cached catalog fallback after disabling reported-cost mode: passed');
  assert.ok(calls.includes('/v1/models'));assert.ok(calls.includes('/v1/chat/completions'));assert.ok(calls.includes('/v1/responses'));assert.ok(calls.includes('/v1/messages'));
  assert.ok(!calls.includes('/v1/systemone/models') && !calls.includes('/v1/search'),'Disabled options must not contact specialty endpoints');
  failModels=false;

  // One-shot listings must expose both audio routes without a session_start or a second discovery.
  const audioRoot=join(root,'audio');
  const audioEnv=await testEnvironment(audioRoot);
  await cp(extensionDir,join(audioRoot,'agent','extensions','omniroute'),{recursive:true});
  const audioBase=`${gatewayUrl}/audio/v1`;
  for(const phase of ['first','cached']){
    const before=calls.length;
    // `models omniroute` prefers an exact provider match and would hide the speech companion.
    const listing=await run(['models','find','omniroute','--kind','all','--json'],false,audioEnv,audioBase);
    const rows=records(record(JSON.parse(listing)).models);
    assert.deepEqual(rows.map(({provider,id,kind,selector})=>({provider,id,kind,selector})),[
      {provider:'omniroute',id:'duplex',kind:'stt',selector:'omniroute/duplex'},
      {provider:'omniroute-speech',id:'duplex',kind:'tts',selector:'omniroute-speech/duplex'},
    ],`${phase} CLI listing must retain both same-ID audio routes`);
    assert.deepEqual(calls.slice(before),phase==='first'?['/audio/v1/models']:[],
      `[R35] ${phase} audio listing: expected one authenticated cold GET and no warm requests`);
  }
  console.log('[R35] CLI first and cached listings: both audio selectors preserved, one cold GET and no warm requests');

  // A fresh profile keeps the default catalog and persisted overrides out of opt-in discovery.
  const optRoot=join(root,'opt-in');
  const optEnv={...await testEnvironment(optRoot),OMNIROUTE_JUDGMENTS:'true',OMNIROUTE_WEB_SEARCH:'true',OMNIROUTE_VIDEO:'true',OMNIROUTE_IMAGE_EDIT:'true'};
  await cp(extensionDir,join(optRoot,'agent','extensions','omniroute'),{recursive:true});
  // A one-shot CLI may list cached rows even when disabled. Check actual traffic, not a filtered list.
  const profileConfig=join(optEnv.PI_CODING_AGENT_DIR,'config.yml');
  async function disabledDiscovery(action:'find'|'refresh'){
    await writeFile(profileConfig,'disabledProviders: [omniroute, omniroute-systemone, omniroute-decisions]\n');
    const before=calls.length;
    const listing=await run(['models',action,...(action==='find'?['omniroute']:[]),'--kind','all','--json'],false,optEnv);
    records(record(JSON.parse(listing)).models);
    assert.deepEqual(calls.slice(before),[],`Disabled profiles must not contact the gateway during models ${action}`);
    await writeFile(profileConfig,'disabledProviders: []\n');
  }
  await disabledDiscovery('find');
  const judges=records(record(JSON.parse(await run(judgeArgs,false,optEnv))).models);
  assert.deepEqual(judges.map(({provider,id,kind,selector})=>({provider,id,kind,selector})),[
    {provider:'omniroute-decisions',id:'openai/gpt-6-luna',kind:'judge',selector:'omniroute-decisions/openai/gpt-6-luna'},
    {provider:'omniroute-systemone',id:'openrouter/typesafe/jev-1.13',kind:'judge',selector:'omniroute-systemone/openrouter/typesafe/jev-1.13'},
    {provider:'omniroute-systemone',id:'typesafe/jev-latest',kind:'judge',selector:'omniroute-systemone/typesafe/jev-latest'},
  ]);
  assert.ok(calls.includes('/v1/systemone/models'));
  await disabledDiscovery('refresh');
  console.log('Disabled standalone discovery: no gateway traffic on cold find or warm refresh; both judges available on re-enable');
  // Pin the web role to the loopback chat provider; never try a public fallback engine.
  const searchConfig=join(optRoot,'search.yml');
  await writeFile(searchConfig,JSON.stringify({modelRoles:{web:'omniroute/fixture-chat'},retry:{fallbackChains:{web:[]}}}));
  const optRpc=new RpcClient({args:[...headlessArgs,'--offline','--config',searchConfig,'--tools','web_search'],
    model:'omniroute/fixture-chat',command:cliCommand,cwd:optRoot,env:cliEnvironment(false,optEnv)});
  try {
    await optRpc.start();
    const available=await optRpc.getAvailableCommands();
    assert.deepEqual(available.filter(c=>c.name.startsWith('omniroute')).map(c=>[c.name,c.source]),[['omniroute','extension']]);
    toolScenario={name:'web_search',requests:0,followUp:false};
    const search=await optRpc.promptAndWait('Search for the loopback fixture.',undefined,10000);
    assert.equal(toolScenario.failure,undefined);assert.equal(toolScenario.requests,2);assert.equal(toolScenario.followUp,true);
    assert.equal(calls.filter(path=>path==='/v1/search').length,1);
    assert.ok(JSON.stringify(search).includes('Search results verified.'));
  } finally {toolScenario=undefined;await optRpc.stop();}
  assertIsolated();
  await checkMenu(headlessArgs,cliEnvironment(false,optEnv),true);
}

const launched=process.env.OMNIROUTE_SMOKE_LAUNCHED==='1';
const root=await mkdtemp(join(tmpdir(),'omp-omniroute-smoke-'));
const fixturePath=join(root,'tool-fixture.txt');
try{
  const server=Bun.serve({port:0,hostname:'127.0.0.1',fetch:gatewayResponse});
  try{
    const denyProxy=Bun.listen({hostname:'127.0.0.1',port:0,socket:denyProxySocket});
    try{
      const proxy=`http://127.0.0.1:${denyProxy.port}`;
      const address=`127.0.0.1:${server.port}`;
      gatewayUrl=`http://${address}`;
      proxyEnv={HTTP_PROXY:proxy,HTTPS_PROXY:proxy,ALL_PROXY:proxy,PI_PROXY_OMNIROUTE:proxy,NO_PROXY:address};
      await exerciseCli();
    }finally{await denyProxy.stop(true);}
  }finally{await server.stop(true);}
}finally{
  // Under run-bun.ts, tmpdir() is inside its private root; Node cleans it after Bun releases its handles.
  if(!launched)await rm(root,{recursive:true,force:true,maxRetries:3,retryDelay:100});
}
if(!launched)console.log(cliSmokeSuccess);
