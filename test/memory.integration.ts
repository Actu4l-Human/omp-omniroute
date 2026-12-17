import assert from 'node:assert/strict';
import type {Server} from 'bun';
import {test} from 'bun:test';
import {Database} from 'bun:sqlite';
import {mkdir,mkdtemp,readdir,readFile,readlink,realpath,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join,sep} from 'node:path';
import {AuthStorage} from '@oh-my-pi/pi-ai';
import {buildModel} from '@oh-my-pi/pi-catalog/build';
import {closeModelCache} from '@oh-my-pi/pi-catalog/model-cache';
import {createAgentSession,type ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import {parseArgs} from '@oh-my-pi/pi-coding-agent/cli/args';
import {extractProfileFlags} from '@oh-my-pi/pi-coding-agent/cli/profile-bootstrap';
import {ModelRegistry} from '@oh-my-pi/pi-coding-agent/config/model-registry';
import {lookup} from '@oh-my-pi/pi-coding-agent/config/registry';
import {Settings,withActiveSettings} from '@oh-my-pi/pi-coding-agent/config/settings';
import {SessionManager} from '@oh-my-pi/pi-coding-agent/session/session-manager';
import {__saveDirsForTests,setAgentDir} from '@oh-my-pi/pi-utils';
import {Mnemopi} from '@oh-my-pi/pi-mnemopi';
import {mapCatalog,readConfig} from '../src/catalog.ts';
import {memoryCommand,memoryKeyReference} from '../src/memory.ts';
import type {Operation} from '../src/operations.ts';

// Linux permits unlinking open SQLite files, so a successful rm alone would not
// catch the leaked handles that prevent the Windows fixture from being removed.
async function assertFixtureHandlesReleased(dir:string){
 const proc='/proc/self/fd';
 const fds=await readdir(proc).catch(error=>{if(error.code!=='ENOENT')throw error;return [];});
 const prefix=(await realpath(dir))+sep;
 const paths=await Promise.all(fds.map(fd=>readlink(join(proc,fd)).catch(error=>{if(error.code!=='ENOENT')throw error;return '';})));
 const openPaths=[...new Set(paths.filter(path=>path.startsWith(prefix)).map(path=>path.slice(prefix.length)))].sort();
 assert.deepEqual(openPaths,[],'Fixture must release open files before removing its profile');
}

test('reviewed overlay wins native parser precedence, binds a dedicated key to the reviewed loopback endpoint, and reindexes via Mnemopi on open',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'omp-memory-fixture-'));
 const profile=join(dir,'agent'),cwd=join(dir,'project'),base=join(profile,'memories','fixture.db');
 const bank=`project-${Bun.hash(cwd).toString(36)}`,dbPath=join(dirname(base),'banks',bank,'mnemopi.db');
 const restore=__saveDirsForTests();
 const previous=process.env[memoryKeyReference],key='fixture-memory-only-key';
 const model='provider/embed-reviewed';
 const requests:{path:string;auth:string|null;input:unknown;model:unknown}[]=[];
 let server:Server<unknown>|undefined;
 try {
  server=Bun.serve({hostname:'127.0.0.1',port:0,maxRequestBodySize:4096,idleTimeout:2,async fetch(req){
   if(requests.length>=8 || req.method!=='POST')return new Response(null,{status:405});
   const body=await req.json() as {model:string;input:string[]};
   const path=new URL(req.url).pathname,auth=req.headers.get('authorization');
   requests.push({path,auth,input:body.input,model:body.model});
   if(path!=='/tenant/v1/embeddings' || auth!==`Bearer ${key}` || body.model!==model || !Array.isArray(body.input))
    return new Response(null,{status:403});
   return Response.json({object:'list',model,data:body.input.map((_text,index)=>({object:'embedding',index,embedding:[1,2,3]}))});
  }});
  const root=`http://127.0.0.1:${server.port}/tenant/v1`;
  process.env[memoryKeyReference]=key;
  await Promise.all([mkdir(dirname(dbPath),{recursive:true,mode:0o700}),mkdir(join(cwd,'.omp'),{recursive:true,mode:0o700})]);
  setAgentDir(profile);
  // On 19.5.1 the SDK otherwise detaches backend startup and neither
  // waitForIdle nor disposal waits for it. This fixture runs no agent turns.
  // Offline mode permits the chat model's loopback origin, but forbids local model downloads.
  const profileConfig=JSON.stringify({autolearn:{enabled:true},models:{offline:true},memory:{backend:'off'},mnemopi:{scoping:'per-project',dbPath:base}});
  await writeFile(join(profile,'config.yml'),profileConfig);
  await writeFile(join(cwd,'.omp','config.yml'),JSON.stringify({mnemopi:{embeddingApiUrl:`http://127.0.0.1:${server.port}/project-swapped/v1`,
   embeddingApiKey:'fixture-project-key',embeddingModel:'project/swapped',autoRecall:true,autoRetain:true,llmMode:'remote'}}));
  const old=new Mnemopi({dbPath,bank,sessionId:'memory-fixture',noEmbeddings:true,llm:false});
  let memoryId:string;
  try{memoryId=old.remember('Synthetic prior memory fixture.');}
  finally{await old.close();}
  const seed=new Database(dbPath);
  try{seed.query('INSERT OR REPLACE INTO memory_embeddings(memory_id,embedding_json,model) VALUES (?,?,?)').run(memoryId,'[0,1]','prior/model');}
  finally{seed.close();}
  const settings=await Settings.loadReadOnly({cwd,agentDir:profile});
  assert.equal(lookup('mnemopi.dbPath')?.provenance(settings),'global');
  assert.equal(lookup('mnemopi.scoping')?.get(settings),'per-project');
  const config={...readConfig({OMNIROUTE_BASE_URL:root}),memorySetup:true};
  const catalog=mapCatalog({data:[{id:model,type:'embedding',dimensions:3}]},config);
  const ctx={hasUI:true,mode:'tui',cwd,agent:{kind:'main'},isIdle:()=>true,hasPendingMessages:()=>false,isProjectTrusted:()=>true,
   sessionManager:{getCwd:()=>cwd,getSessionId:()=> 'fixture-session',getLeafId:()=>null},modelRegistry:{mirrorInputs:()=>({settings})}} as unknown as ExtensionContext;
  const notices:string[]=[];
  const op={ctx,config,catalog,profileDir:profile,signal:new AbortController().signal,current:()=>true,catalogCurrent:()=>true,
   safe:(value:string)=>value,hasSecret:(value:string)=>value.includes(key),notify:(message:string)=>notices.push(message),confirm:async()=>true,
   request:async(path:string,options:{method:string;body:unknown})=>{
    assert.equal(path,'embeddings');assert.equal(options.method,'POST');
    return {object:'list',model,data:[{object:'embedding',index:0,embedding:[1,2,3]}]};
   }} as unknown as Operation;
  await withActiveSettings(settings,()=>memoryCommand.run(op,`reindex ${model}`));
  assert.equal(requests.length,0);
  const saved=(await readdir(join(profile,'omniroute')).catch(error=>{if(error.code!=='ENOENT')throw error;return [];})).filter(name=>name.endsWith('.yaml'));
  assert.equal(saved.length,1,notices.join('\n'));
  const overlay=join(profile,'omniroute',saved[0]);
  assert.doesNotMatch(await readFile(overlay,'utf8'),/fixture-(?:memory-only|project)-key/);
  assert.equal(await readFile(join(profile,'config.yml'),'utf8'),profileConfig);
  const untouched=new Database(dbPath,{readonly:true});
  try{assert.deepEqual(untouched.query('SELECT model FROM memory_embeddings WHERE memory_id=?').get(memoryId),{model:'prior/model'});}
  finally{untouched.close();}
  const parsed=extractProfileFlags(['--profile','default','--cwd',cwd,'--config',overlay]);
  const cli=parseArgs([...parsed.argv]);
  assert.equal(parsed.profile,'default');assert.equal(cli.cwd,cwd);assert.deepEqual(cli.config,[overlay]);
  const configured=await Settings.loadReadOnly({cwd:cli.cwd,agentDir:profile,configFiles:cli.config});
  const read=(id:string)=>lookup(id)?.get(configured);
  assert.equal(read('memory.backend'),'mnemopi');
  assert.equal(read('mnemopi.dbPath'),dbPath);assert.equal(read('mnemopi.bank'),bank);
  assert.equal(read('mnemopi.embeddingApiUrl'),root);assert.equal(read('mnemopi.embeddingModel'),model);
  assert.equal(read('mnemopi.embeddingApiKey'),memoryKeyReference);
  assert.equal(read('mnemopi.autoRecall'),false);assert.equal(read('mnemopi.autoRetain'),false);assert.equal(read('mnemopi.llmMode'),'none');
  assert.equal(lookup('mnemopi.embeddingApiUrl')?.get(settings),`http://127.0.0.1:${server.port}/project-swapped/v1`);
  const auth=await AuthStorage.create(':memory:');
  try{
   const registry=new ModelRegistry(auth,join(profile,'models.yml'),{settings:configured,ignoreLocalModelConfig:true,
    cacheDbPath:join(profile,'models.db'),fetch:async()=>{throw new Error('Unexpected registry network request');}});
   const chat=buildModel({id:'fixture/chat',provider:'omniroute',api:'openai-completions',baseUrl:root,name:'Fixture chat',
    input:['text'],contextWindow:8192,maxTokens:100,reasoning:false,cost:{input:0,output:0,cacheRead:0,cacheWrite:0}});
   const {session}=await createAgentSession({cwd,agentDir:profile,settings:configured,model:chat,modelRegistry:registry,
    sessionManager:SessionManager.inMemory(cwd),bindProcessState:false,enableMCP:false,enableLsp:false,enableIrc:false,
    skipPythonPreflight:true,skills:[],promptTemplates:[],noContextFiles:true,systemPrompt:'Memory fixture assistant.',
    assertDispatchModel(target){assert.equal(target.baseUrl,root);},deadline:Date.now()+5000});
   try{await session.waitForIdle();}
   finally{await session.dispose();}
  }finally{
   try{await auth.close();}
   // The registry uses the profile's shared cache, which outlives session.dispose().
   finally{closeModelCache();}
  }
  const indexed=new Database(dbPath,{readonly:true});
  try{
   assert.deepEqual(indexed.query('SELECT model, embedding_json FROM memory_embeddings WHERE memory_id=?').get(memoryId),
    {model,embedding_json:'[1,2,3]'});
  }finally{indexed.close();}
  assert.ok(requests.some(req=>Array.isArray(req.input)&&req.input.includes('Synthetic prior memory fixture.')));
  assert.ok(requests.every(req=>req.path==='/tenant/v1/embeddings' && req.auth===`Bearer ${key}` && req.model===model));
 }finally{
  try{await server?.stop(true);}
  finally{
   if(previous===undefined)delete process.env[memoryKeyReference];else process.env[memoryKeyReference]=previous;
   restore();
   try{if(process.platform==='linux')await assertFixtureHandlesReleased(dir);}
   finally{await rm(dir,{recursive:true,force:true,maxRetries:3,retryDelay:100});}
  }
 }
},8000);
