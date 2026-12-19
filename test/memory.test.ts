import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import {mapCatalog,readConfig} from '../src/catalog.ts';
import type {ActionHost,MenuAction} from '../src/command-router.ts';
import type {Operation,OperationHost} from '../src/operations.ts';
import * as memory from '../src/memory.ts';
import {createMemoryCommand,type MemoryHost,type MemoryIndex} from '../src/memory.ts';

function fixture(options:{index?:MemoryIndex;approvals?:boolean[];reply?:unknown;hostAvailable?:boolean;served?:string}={}){
 const config={...readConfig({OMNIROUTE_BASE_URL:'https://gateway.invalid/tenant/v1/'}),memorySetup:true};
 const catalog=mapCatalog({data:[{id:'vendor/embed-exact',type:'embedding',dimensions:3},{id:'vendor/chat',type:'chat'}]},config);
 const consent:string[]=[],notices:string[]=[],calls:unknown[]=[],files:{content:string;reindex:boolean}[]=[];
 let leaf:string|null='start',revision=1,index:MemoryIndex=options.index??{state:'empty',dbPath:'/fixture/profile/memory/mnemopi.db',scoping:'per-project',bank:''};
 let onConfirm:((n:number)=>void)|undefined,onDispatch:(()=>void)|undefined;
 const guard=()=>!op.signal.aborted;
 const ctx={hasUI:true,mode:'tui',cwd:'/fixture/project',agent:{kind:'main'},isIdle:()=>true,
  hasPendingMessages:()=>false,isProjectTrusted:()=>true,sessionManager:{getCwd:()=>'/fixture/project',getSessionId:()=> 'session',getLeafId:()=>leaf}} as unknown as ExtensionContext;
 const op={ctx,config,catalog,profileDir:'/fixture/profile',signal:new AbortController().signal,current:guard,catalogCurrent:guard,
  safe:(value:string)=>value,hasSecret:(value:string)=>value.includes('fixture-private-bearer'),
  notify:(message:string)=>notices.push(message),report:async()=>{},
  confirm:async(title:string,description:string)=>{consent.push(`${title}\n${description}`);onConfirm?.(consent.length);return options.approvals?.[consent.length-1]??true;},
  choose:async()=> 'vendor/embed-exact',request:async(path:string,body:unknown,guard:()=>boolean)=>{
   onDispatch?.();
   if(!guard())throw new Error('Probe fenced before transport');
   const {onServedModel,...request}=body as {onServedModel?:(model:string)=>void};
   if(options.served!==undefined)onServedModel?.(options.served);
   calls.push({path,body:request});return options.reply??{object:'list',model:'vendor/embed-exact',data:[{object:'embedding',index:0,embedding:[1,2,3]}]};
  },
 } as unknown as Operation;
 const host:MemoryHost={profileName:'fixture',ready:()=>revision===1,inspect:()=>index,publish:(content,reindex)=>{
  files.push({content,reindex});return '/fixture/profile/omniroute/mnemopi-setup.yaml';
 },freshDbPath:'/fixture/profile/omniroute/memory-fixture/mnemopi.db'};
 const command=createMemoryCommand(async()=>options.hostAvailable===false?undefined:host);
 return {op,consent,notices,calls,files,run:(args='vendor/embed-exact')=>command.run(op,args),
  changeOnConfirm:(callback:(n:number)=>void)=>{onConfirm=callback;},changeOnDispatch:(callback:()=>void)=>{onDispatch=callback;},
  branch:()=>{leaf='branch';},supersede:()=>revision++,index:(value:MemoryIndex)=>{index=value;}};
}

test('only the idle main operator and an exact fresh embedding row can reach the wizard',async()=>{
 for(const change of ['tool','background','rpc','child','busy','queued','plan','off','stale','chat','suffix','selector','unsafe-url','absent']){
  const h=fixture({hostAvailable:change!=='absent'});let id='vendor/embed-exact';
  if(change==='tool'||change==='background')Object.assign(h.op,{[change==='tool'?'fromTool':'background']:true});
  if(change==='rpc')Object.assign(h.op.ctx,{mode:'rpc'});
  if(change==='child')Object.assign(h.op.ctx,{agent:{kind:'subagent'}});
  if(change==='busy')Object.assign(h.op.ctx,{isIdle:()=>false});
  if(change==='queued')Object.assign(h.op.ctx,{hasPendingMessages:()=>true});
  if(change==='plan')Object.assign(h.op.ctx,{sessionModes:{getState:()=>({plan:{status:'active'}})}});
  if(change==='unsafe-url')Object.assign(h.op.config,{baseUrl:'https://gateway.invalid/%66ixture-private-bearer/v1'});
  if(change==='off')Object.assign(h.op.config,{memorySetup:false});
  if(change==='stale')Object.assign(h.op,{catalogCurrent:()=>false});
  if(change==='chat')id='vendor/chat';
  if(change==='suffix')id+=':fast';
  if(change==='selector')id='omniroute/'+id;
  await h.run(id);
  assert.deepEqual([h.consent.length,h.calls.length,h.files.length],[0,0,0],change);
 }
});

test('probe and publication require separate consent; probe sends synthetic text only',async()=>{
 const declined=fixture({approvals:[false]});await declined.run();assert.equal(declined.calls.length,0);assert.equal(declined.files.length,0);
 const noSave=fixture({approvals:[true,false]});await noSave.run();assert.equal(noSave.calls.length,1);assert.equal(noSave.files.length,0);
 const h=fixture();await h.run();
 assert.equal(h.calls.length,1);
 assert.deepEqual(h.calls[0],{path:'embeddings',body:{method:'POST',body:{model:'vendor/embed-exact',input:['OmniRoute embedding setup dimension check.']},maxBytes:512*1024}});
 assert.match(h.consent[0],/gateway\.invalid\/tenant\/v1/);
 assert.match(h.consent[0],/bill|charge|cost/i);
 assert.match(h.consent[1],/stored memory|memory text/i);
 assert.equal(h.files.length,1);
 const settings=JSON.parse(h.files[0].content);
 assert.deepEqual(settings.memory,{backend:'mnemopi'});
 assert.deepEqual([settings.mnemopi.embeddingModel,settings.mnemopi.embeddingApiUrl,settings.mnemopi.embeddingApiKey],
  ['vendor/embed-exact','https://gateway.invalid/tenant/v1','OMNIROUTE_MNEMOPI_API_KEY']);
 assert.equal(settings.mnemopi.autoRecall,false);assert.equal(settings.mnemopi.autoRetain,false);
 assert.equal(settings.mnemopi.dbPath,'/fixture/profile/omniroute/memory-fixture/mnemopi.db');
 assert.match(h.notices.join('\n'),/omp .*--config/);
});

test('an inherited nonempty query prefix blocks setup before consent or a probe',async()=>{
 const name='MNEMOPI_EMBEDDING_QUERY_PREFIX',prior=process.env[name];
 const prefix='fixture-prefix-not-for-display';
 try{
  process.env[name]=prefix;
  const h=fixture();await h.run();
  assert.deepEqual([h.consent.length,h.calls.length,h.files.length],[0,0,0]);
  assert.match(h.notices.join('\n'),/MNEMOPI_EMBEDDING_QUERY_PREFIX.*dotenv.*trusted/i);
  assert.ok(h.notices.every(message=>!message.includes(prefix)));

  for(const approval of [1,2]){
   delete process.env[name];
   const changed=fixture();changed.changeOnConfirm(n=>{if(n===approval)process.env[name]=prefix;});
   await changed.run();
   assert.deepEqual([changed.calls.length,changed.files.length],[approval-1,0]);
  }
 }finally{if(prior===undefined)delete process.env[name];else process.env[name]=prior;}
});

test('memory check refuses non-operator and unsupported sessions without invoking a backend or credential resolver',async()=>{
 assert.equal(typeof memory.registerMemoryCheck,'function','A local memory check must be available to the operator');
 for(const change of ['rpc','child','busy','queued','tool','plan','detached','disabled','args','unsupported']){
  const h=fixture();
  const effect=()=>assert.fail('A local memory check must not use a credential resolver, gateway, or backend status');
  const ctx=Object.assign(h.op.ctx,{ui:{notify:(message:string)=>h.notices.push(message)},memory:{status:effect},
   modelRegistry:{getApiKeyForProvider:effect}});
  const config={...h.op.config,memorySetup:change!=='disabled'};
  const host={profileDir:h.op.profileDir,fetchImpl:effect,provider:{state:{config},inspection:{diagnosticSignal:h.op.signal},
   ownsSource:()=>change!=='detached'}} as unknown as OperationHost;
  if(change==='rpc')Object.assign(ctx,{mode:'rpc'});
  if(change==='child')Object.assign(ctx,{agent:{kind:'sub'}});
  if(change==='busy')Object.assign(ctx,{isIdle:()=>false});
  if(change==='queued')Object.assign(ctx,{hasPendingMessages:()=>true});
  if(change==='tool')Object.assign(ctx,{toolContext:{}});
  if(change==='plan')Object.assign(ctx,{sessionModes:{getState:()=>({plan:{status:'active'}})}});
  let command:MenuAction|undefined;
  memory.registerMemoryCheck({add:(_path,action)=>{command=action;}} as ActionHost,host);
  await command!.handler(change==='args'?'fixture-hidden-argument':'',ctx);
  const text=h.notices.join('\n');
  if(change==='unsupported')assert.match(text,/unsupported.*\/settings/s);
  else if(change==='disabled')assert.match(text,/\/memory.*\/settings/s);
  else if(change==='args'){assert.match(text,/Usage.*memory check/);assert.ok(!text.includes('fixture-hidden-argument'));}
  else assert.doesNotMatch(text,/Embedding API root|Mnemopi worker/);
 }
});

test('memory setup refuses ambiguous embedding identities and mismatched model evidence even when the dimensions agree',async()=>{
 for(const metadata of [{owned_by:'combo'},{dynamic:true},{supported_endpoints:['chat']},{supported_endpoints:'embeddings'}]){
  const h=fixture();Object.assign(h.op.catalog.metadata.get('vendor/embed-exact')!.raw,metadata);
  await h.run();assert.equal(h.calls.length,0);assert.equal(h.files.length,0);
 }
 const duplicate=fixture();duplicate.op.catalog.rejections.set('vendor/embed-exact',['duplicate']);
 await duplicate.run();assert.equal(duplicate.calls.length,0);
 for(const h of [fixture({served:'other/embed-exact'}),fixture({served:''}),fixture({reply:{model:'other/encoder',data:[{index:0,embedding:[1,2,3]}]}})]){
  await h.run();assert.equal(h.calls.length,1);assert.equal(h.consent.length,1);assert.equal(h.files.length,0);
 }
});
test('bad dimension or nonfloat vectors never produce an overlay; paid probes never retry',async()=>{
 for(const vector of [[],[1,2],[0,0,0],[1,2,1e40],[1,2,'3']]){
  const h=fixture({reply:{model:'vendor/embed-exact',data:[{index:0,embedding:vector}]}});await h.run();
  assert.equal(h.calls.length,1);assert.equal(h.files.length,0);assert.match(h.notices.join(' '),/dimension|embedding/i);
 }
});

test('a branch or native settings change across approval cannot publish a stale overlay',async()=>{
 for(const at of [1,2])for(const change of ['branch','supersede'] as const){
  const h=fixture();h.changeOnConfirm(n=>{if(n===at)h[change]();});await h.run();
  assert.equal(h.calls.length,at-1);assert.equal(h.files.length,0);
 }
 for(const change of ['branch','supersede'] as const){
  const h=fixture();h.changeOnDispatch(h[change]);
  await assert.rejects(h.run(),/fenced/);assert.equal(h.calls.length,0);assert.equal(h.files.length,0);
 }
});

test('different index stamps need explicit reindex, while same-stamp or fixed-width mismatch cannot use native migration',async()=>{
 const index={dbPath:'/fixture/profile/memory/mnemopi.db',scoping:'per-project' as const,bank:'existing'};
 const stale={...index,state:'indexed' as const,groups:[{model:'prior/model',dimensions:2,count:4}],liveRows:6,widths:[],fingerprint:'original'};
 const fresh=fixture({index:stale});await fresh.run();assert.equal(fresh.files[0].reindex,false);
 assert.notEqual(JSON.parse(fresh.files[0].content).mnemopi.dbPath,index.dbPath);
 const reviewed=fixture({index:stale});await reviewed.run('reindex vendor/embed-exact');
 assert.equal(reviewed.files[0].reindex,true);assert.equal(JSON.parse(reviewed.files[0].content).mnemopi.dbPath,index.dbPath);
 assert.match(reviewed.consent[1],/rebuild|reindex/i);
 assert.match(reviewed.consent[1],/6 rows observed/);
 const raced=fixture({index:stale});raced.changeOnConfirm(n=>{if(n===2)raced.index({...stale,fingerprint:'changed'});});
 await raced.run('reindex vendor/embed-exact');assert.equal(raced.files.length,0);
 for(const incompatible of [{...stale,groups:[{model:'vendor/embed-exact',dimensions:2,count:1}]},{...stale,widths:[2]}]){
  const h=fixture({index:incompatible});await h.run('reindex vendor/embed-exact');assert.equal(h.files.length,0);
 }
});
