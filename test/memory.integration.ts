import assert from 'node:assert/strict';
import type {Server} from 'bun';
import {test} from 'bun:test';
import {Database} from 'bun:sqlite';
import {mkdir,mkdtemp,readdir,readFile,stat,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {AuthStorage} from '@oh-my-pi/pi-ai';
import {buildModel} from '@oh-my-pi/pi-catalog/build';
import {closeModelCache} from '@oh-my-pi/pi-catalog/model-cache';
import {createAgentSession,type ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import {parseArgs} from '@oh-my-pi/pi-coding-agent/cli/args';
import {extractProfileFlags} from '@oh-my-pi/pi-coding-agent/cli/profile-bootstrap';
import {ModelRegistry} from '@oh-my-pi/pi-coding-agent/config/model-registry';
import {lookup} from '@oh-my-pi/pi-coding-agent/config/registry';
import {Settings,withActiveSettings} from '@oh-my-pi/pi-coding-agent/config/settings';
import {createSessionMemoryRuntimeContext} from '@oh-my-pi/pi-coding-agent/memory-backend/runtime';
import {SessionManager} from '@oh-my-pi/pi-coding-agent/session/session-manager';
import {__saveDirsForTests,setAgentDir} from '@oh-my-pi/pi-utils';
import {Mnemopi} from '@oh-my-pi/pi-mnemopi';
import {mapCatalog,readConfig} from '../src/catalog.ts';
import type {ActionHost,MenuAction} from '../src/command-router.ts';
import * as memory from '../src/memory.ts';
import {memoryCommand} from '../src/memory.ts';
import {memoryKeyReference} from '../src/memory-host.ts';
import type {Operation,OperationHost} from '../src/operations.ts';
import {removeFixtureProfile} from './profile-cleanup.ts';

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
  // This fixture runs no agent turns. Offline mode permits the chat model's loopback origin,
  // but forbids local model downloads.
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
  const configuredCtx={...ctx,modelRegistry:{mirrorInputs:()=>({settings:configured})}} as unknown as ExtensionContext;
  await withActiveSettings(configured,()=>memoryCommand.run({...op,ctx:configuredCtx,request:async()=>assert.fail('Unexpected setup request with active overlay')},`reindex ${model}`));
  assert.match(notices.at(-1)??'',/active.*--config.*relaunch/i);
  assert.doesNotMatch(notices.at(-1)??'',/19\.7\.1|upgrade/i);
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
   try{
    await session.waitForIdle();
    const started=session.getMnemopiSessionState();
    assert.ok(started,'The deliberate launch must initialize native memory');
    await started.memory.flushExtractions();
    assert.ok(requests.some(req=>Array.isArray(req.input)&&req.input.includes('Synthetic prior memory fixture.')));
    assert.equal(typeof memory.registerMemoryCheck,'function','The operator must be able to check effective native settings');
    const native=createSessionMemoryRuntimeContext(session,profile,cwd);
    const effect=()=>assert.fail('The check must not enter an effectful native status or gateway/credential operation');
    let owns=true;
    const checkHost={provider:{state:{config},inspection:{diagnosticSignal:new AbortController().signal},ownsSource:()=>owns},profileDir:profile,
     fetchImpl:effect} as unknown as OperationHost;
    let action:MenuAction|undefined;
    memory.registerMemoryCheck({add:(_path,command)=>{action=command;}} as ActionHost,checkHost);
    const invoke=async(current:Settings,revoke=false)=>{
     const scoped={...ctx,sessionManager:session.sessionManager,modelRegistry:{mirrorInputs:()=>({settings:current}),getApiKeyForProvider:effect},
      memory:{...native,search:effect,save:effect},ui:{notify:(text:string)=>notices.push(text)}} as unknown as ExtensionContext;
     const previous=notices.length;
     await withActiveSettings(current,()=>{
      const pending=action!.handler('',scoped);
      if(revoke)owns=false;
      return pending;
     });
     const text=notices.length>previous?notices.at(-1)!:'';
     for(const hidden of [profile,cwd,dbPath,bank,model,root,key,'fixture-ambient-prefix','secret-surprise-model','secret-extra-bank',
      'fixture-project-key','Synthetic prior memory fixture.'])assert.ok(!text.includes(hidden));
     return text;
    };
    // Read file sizes and modification timestamps only. Include the WAL and all subdirectories so
    // a new bank, marker, sidecar or changed overlay cannot satisfy a read-only check.
    const snapshot=async()=>{
     const paths=(await readdir(dir,{recursive:true})).sort();
     return Promise.all(paths.map(async path=>{const info=await stat(join(dir,path),{bigint:true});return [path,info.size,info.mtimeNs,info.ctimeNs];}));
    };
    const changedFile=join(cwd,'changed.yml'),lookalike=join(dirname(overlay),'mnemopi-setup-c329dcf0-79f2-45c9-a606-633f7b7d846e.yaml');
    await writeFile(changedFile,JSON.stringify({mnemopi:{embeddingApiUrl:'https://alternative.invalid/v1',embeddingModel:'secret-surprise-model'}}));
    await writeFile(lookalike,JSON.stringify({memory:{backend:'mnemopi'},mnemopi:{embeddingModel:'secret-surprise-model'}}),{mode:0o600});
    const shifted=await Settings.loadReadOnly({cwd,agentDir:profile,configFiles:[overlay,changedFile]});
    const unverified=await Settings.loadReadOnly({cwd,agentDir:profile,configFiles:[lookalike]});
    // Simulate different runtime settings without reconfiguring the already-open fixture bank.
    const overridden=await Settings.loadReadOnly({cwd,agentDir:profile,configFiles:[overlay]});
    const before=await snapshot(),network=requests.length;
    const healthy=await invoke(configured);
    if(process.platform==='win32')assert.match(healthy,/ownership.*unverified/i);
    else {
     assert.match(healthy,/Overlay:.*matches/i);
     assert.match(healthy,/Embedding API root: matches/i);
     assert.match(healthy,/Embedding model: matches/i);
     assert.match(healthy,/Dedicated credential reference: matches/i);
     const shadowed=await invoke(shifted);
     assert.match(shadowed,/Overlay:.*not last/i);
     assert.match(shadowed,/Embedding API root: changed/i);
     assert.match(shadowed,/Embedding model: changed/i);
     const shape=await invoke(unverified);
     assert.match(shape,/Overlay: file shape or private ownership could not be verified/i);
     assert.doesNotMatch(shape,/Embedding model: matches/i);
    }
    assert.match(healthy,/Native backend: Mnemopi.*active: yes/i);
    assert.match(healthy,/does not prove.*review.*embedding/i);
    const prefix='MNEMOPI_EMBEDDING_QUERY_PREFIX',batch='MNEMOPI_EMBEDDING_BATCH_SIZE';
    const oldPrefix=process.env[prefix],oldBatch=process.env[batch];
    try{
     process.env[prefix]='fixture-ambient-prefix';process.env[batch]='99176';delete process.env[memoryKeyReference];
     lookup('mnemopi.autoRecall')!.override(overridden,true);
     lookup('mnemopi.scoping')!.override(overridden,'per-project-tagged');
     lookup('mnemopi.bank')!.override(overridden,'secret-extra-bank');
     const inherited=await invoke(overridden);
     assert.match(inherited,/Query prefix: inherited.*MNEMOPI_EMBEDDING_QUERY_PREFIX/i);
     assert.match(inherited,/MNEMOPI_EMBEDDING_BATCH_SIZE.*present/i);
     assert.doesNotMatch(inherited,/99176/);
     assert.match(inherited,/Dedicated credential: missing.*literal/i);
     lookup('mnemopi.embeddingQueryPrefix')!.override(overridden,'fixture-native-prefix');
     const explicit=await invoke(overridden);
     assert.match(explicit,/Query prefix: a nonblank native setting is in effect.*ambient variable present/i);
     assert.doesNotMatch(explicit,/fixture-native-prefix|Query prefix: inherited/);
     if(process.platform!=='win32'){
      assert.match(inherited,/Bank scope: changed.*runtime/i);
      assert.match(inherited,/Automatic recall: changed.*runtime/i);
     }
    }finally{
     if(oldPrefix===undefined)delete process.env[prefix];else process.env[prefix]=oldPrefix;
     if(oldBatch===undefined)delete process.env[batch];else process.env[batch]=oldBatch;
     process.env[memoryKeyReference]=key;
    }
    const other=await invoke(settings);
    assert.match(other,/Native backend: not Mnemopi.*status skipped/i);
    assert.equal(await invoke(configured,true),'','Revocation during the read must suppress stale evidence');
    assert.match(await invoke(configured),/scope.*unavailable/i);
    assert.equal(requests.length,network);
    assert.deepEqual(await snapshot(),before);
   }finally{await session.dispose();}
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
  assert.ok(requests.every(req=>req.path==='/tenant/v1/embeddings' && req.auth===`Bearer ${key}` && req.model===model));
 }finally{
  try{await server?.stop(true);}
  finally{
   if(previous===undefined)delete process.env[memoryKeyReference];else process.env[memoryKeyReference]=previous;
   restore();
   await removeFixtureProfile(dir);
  }
 }
},8000);
