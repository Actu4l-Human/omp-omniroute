import {expect,test} from 'bun:test';
import {createHash} from 'node:crypto';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createAgentSession,type ExtensionAPI,type ExtensionContext,type ExtensionUIContext,type ProviderConfig} from '@oh-my-pi/pi-coding-agent';
import {AuthStorage} from '@oh-my-pi/pi-ai';
import {closeModelCache} from '@oh-my-pi/pi-catalog/model-cache';
import {ModelRegistry} from '@oh-my-pi/pi-coding-agent/config/model-registry';
import {Settings} from '@oh-my-pi/pi-coding-agent/config/settings';
import {SessionManager} from '@oh-my-pi/pi-coding-agent/session/session-manager';
import {initializeExtensions} from '@oh-my-pi/pi-coding-agent/modes/runtime-init';
import {__saveDirsForTests,setAgentDir} from '@oh-my-pi/pi-utils';
import {installOmniRoute} from '../src/install.ts';
import {registerOmniRouteProvider} from '../src/registration.ts';
import {readConfig} from '../src/catalog.ts';
import type {UiNode} from '@oh-my-pi/pi-tui';
import {getBlob} from '@oh-my-pi/pi-tui/native/blobs';
import {createTestTerminal} from '@oh-my-pi/pi-tui/testing/terminal';
import type {Operation,OperationReport} from '../src/operations.ts';
import {createReceipts,receiptArtifact} from '../src/receipts.ts';

// One structurally valid MP4 signature is sufficient here to exercise the
// receipt's view. Video container validation already belongs to saveVideo.
const mp4=Buffer.from('00000018667479706d703432','hex');
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGM4EZDHAAAE8QGHteX2zwAAAABJRU5ErkJggg==','base64');

test('terminal status observations are shown once per opaque resource and never become charges',async()=>{
  const lifetime=new AbortController(),receipts=createReceipts({on:()=>{}} as Pick<ExtensionAPI,'on'>);
  let output:OperationReport|undefined;
  let charged=0;
  const op={ctx:{hasUI:false,agent:{kind:'main'}},signal:lifetime.signal,receiptLifetime:lifetime.signal,activityScope:'fixture-authority',
    config:{inspectRequests:true,noLog:false},recordCost:()=>charged++,current:()=>true,hasSecret:()=>false,
    report:async(value:OperationReport)=>{output=value;}} as unknown as Operation;
  function record(target:string,outcome:'completed'|'failed'){
    receipts.terminal(op,target,{operation:'job',outcome,reportedUsd:.025});
  }
  const a=createHash('sha256').update('first fixture').digest('hex');
  const b=createHash('sha256').update('second fixture').digest('hex');
  record(a,'completed');record(a,'failed');record(b,'failed');
  op.config.noLog=true;
  record('c'.repeat(64),'completed');
  op.config.noLog=false;
  await receipts.command.run(op,'');
  expect(output?.rows.map(row=>row.cells)).toEqual([['Job','Failed','Reported $0.025'],['Job','Completed','Reported $0.025']]);
  for(const row of output!.rows)expect(row.details!.join(' ')).toMatch(/status observation.*did not add another charge/i);
  expect(JSON.stringify(output)).not.toMatch(/fixture-authority|[a-f0-9]{64}/);
  expect(charged).toBe(0);
});

for(const manuallyReselect of [false,true])test(`native OMP ${manuallyReselect?'does not label a manually reselected destination':'labels a fallback that survives cancellation'} in the exact receipt`,async()=>{
  const root=await mkdtemp(join(tmpdir(),'omp-receipt-fallback-'));
  const restoreDirs=__saveDirsForTests();
  const primary='fixture/primary',fallback='fixture/fallback:high';
  const rows=[primary,fallback].map(id=>({id,pricing:{input:1,output:1},context_length:32768}));
  const sends:string[]=[],events:string[]=[];
  const server=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(request){
    const path=new URL(request.url).pathname;
    if(request.method==='GET' && path==='/v1/models')return Response.json({data:rows});
    if(request.method!=='POST' || path!=='/v1/chat/completions')return new Response(null,{status:404});
    const body=await request.json() as {model:string};
    sends.push(body.model);
    if(body.model===primary)return Response.json({error:{message:'Rate limit exceeded',type:'rate_limit_error',code:'rate_limit_exceeded'}},
      {status:429,headers:{'retry-after':'0','x-ratelimit-reset-requests':'0'}});
    const response={id:'chatcmpl-fixture',object:'chat.completion.chunk',created:1,model:body.model,
      choices:[{index:0,delta:{content:'ok'},finish_reason:'stop'}],usage:{prompt_tokens:2,completion_tokens:1,total_tokens:3,cost:.001}};
    return new Response(`data: ${JSON.stringify(response)}\n\ndata: [DONE]\n\n`,{headers:{'content-type':'text/event-stream'}});
  }});
  const baseUrl=`http://127.0.0.1:${server.port}/v1`,env={OMNIROUTE_BASE_URL:baseUrl,OMNIROUTE_API_KEY:'fixture-key'};
  let auth:AuthStorage|undefined;
  const previousKey=process.env.OMNIROUTE_API_KEY;
  try{
    process.env.OMNIROUTE_API_KEY=env.OMNIROUTE_API_KEY;
    setAgentDir(root);
    auth=await AuthStorage.create(join(root,'auth.db'));
    auth.keys.setResolver(async()=>'fixture-key');
    await auth.credentials.set('omniroute',{type:'api_key',source:'login',key:'fixture-key'});
    const notices:string[]=[];
    const registry=new ModelRegistry(auth,undefined,{ignoreLocalModelConfig:true,
      fetch:async()=>{throw new Error('Unexpected registry network request');}});
    const source=join(root,'fixture-seed.ts');
    registry.syncExtensionSources([source]);
    const seed={registerProvider:(name:string,config:ProviderConfig)=>registry.registerProvider(name,{...config,apiKey:'fixture-key'},source)};
    await registerOmniRouteProvider(seed as unknown as ExtensionAPI,readConfig(env),fetch,env);
    await registry.refreshRuntimeProviders('online');
    const seeded=registry.find('omniroute',primary);
    expect(seeded?.id).toBe(primary);
    registry.clearSourceRegistrations(source);
    const settings=Settings.isolated({'advisor.enabled':false,'compaction.enabled':false,'providers.cacheWarming':'off',
      'prewalk.auto':'off','find.enabled':'off','retry.enabled':true,'retry.modelFallback':true,'retry.baseDelayMs':500,
      'retry.maxRetries':1,'retry.fallbackRevertPolicy':'never','retry.fallbackChains':{default:[`omniroute/${fallback}`]},
      modelRoles:{default:`omniroute/${primary}`}});
    const {session,startBackgroundModelDiscovery}=await createAgentSession({cwd:root,agentDir:root,modelRegistry:registry,model:seeded,
      settings,sessionManager:SessionManager.inMemory(root),bindProcessState:false,hasUI:true,toolNames:[],
      enableMCP:false,enableLsp:false,enableIrc:false,skipPythonPreflight:true,skills:[],promptTemplates:[],noContextFiles:true,
      disableExtensionDiscovery:true,extensions:[async pi=>{await installOmniRoute(pi,env,fetch);
        pi.on('retry_fallback_applied',()=>{events.push('applied');session.abortRetry();});
        pi.on('retry_fallback_succeeded',()=>{events.push('succeeded');});
      }],deadline:Date.now()+4000});
    try{
      const ui={notify:(text:string)=>notices.push(text),setStatus:()=>{},setWidget:()=>{}} as unknown as ExtensionUIContext;
      await initializeExtensions(session,{mode:'rpc',uiContext:ui,reportSendError:(_,error)=>{throw error;},reportRuntimeError:error=>{throw new Error(error.error);}});
      await startBackgroundModelDiscovery?.();
      await registry.refreshRuntimeProviders('online');
      const a=registry.find('omniroute',primary),b=registry.find('omniroute',fallback);
      expect(a?.id).toBe(primary);expect(b?.id).toBe(fallback);
      await session.setModel(a!);
      await session.prompt('Trigger the test rate limit.');await session.waitForIdle();
      expect(events).toEqual(['applied']);
      expect(new Set(sends)).toEqual(new Set([primary]));
      const before=sends.length;
      expect(session.model?.id).toBe(fallback);
      if(manuallyReselect)await session.setModel(b!);
      await session.prompt('Now give the fixture reply.');await session.waitForIdle();
      expect(sends.slice(before)).toEqual([fallback]);
      expect(events).toEqual(manuallyReselect?['applied']:['applied','succeeded']);
      notices.length=0;
      await session.prompt('/omniroute requests receipts');
      const receipt=notices.join('\n');
      expect(receipt).toContain(fallback);
      expect(receipt.includes('OMP fallback: host-confirmed')).toBe(!manuallyReselect);
      expect(sends.slice(before)).toEqual([fallback]);
    }finally{await session.dispose();}
  }finally{
    if(previousKey===undefined)delete process.env.OMNIROUTE_API_KEY;
    else process.env.OMNIROUTE_API_KEY=previousKey;
    server.stop(true);
    try{auth?.close();}finally{try{closeModelCache();}finally{restoreDirs();await rm(root,{recursive:true,force:true});}}
  }
},10000);

for(const {name,media,mime,operation} of [
  {name:'clip.mp4',media:mp4,mime:'video/mp4',operation:'video'},
  {name:'still.png',media:png,mime:'image/png',operation:'image'},
] as const)test(`${operation} preview closes without asking, and review adds only an inert draft reference`,async()=>{
  const cwd=await mkdtemp(join(tmpdir(),'omniroute-native-receipts-'));
  try {
    await writeFile(join(cwd,name),media);
    const life=new AbortController(),receipts=createReceipts({on:()=>{}} as Pick<ExtensionAPI,'on'>);
    let key='escape',confirmations=0;
    const pasted:string[]=[];
    const size=()=>({columns:84,rows:25});
    const ctx={cwd,hasUI:true,mode:'tui',isIdle:()=>true,ui:{supportsEditor:true,getEditorText:()=>'',
      searchSelect:async()=>0,confirm:async()=>{confirmations++;return true;},pasteToEditor:(text:string)=>pasted.push(text),
      custom:async(factory:(host:{size:typeof size},theme:undefined,keys:undefined,done:(value:boolean)=>void)=>UiNode)=>{
        let result:boolean|undefined;
        const overlay=factory({size},undefined,undefined,value=>{result=value;});
        const terminal=createTestTerminal(()=>({layer:overlay}),size());
        try {
          terminal.focus(overlay);terminal.render();
          const screen=terminal.screen().join('\n');
          expect(screen).toContain(`Verified ${mime}`);
          expect(screen).toContain(`./${name}`);
          expect(screen).not.toContain(cwd);
          if(operation==='image'){
            const image=overlay.children().find(child=>child.kind==='image')?.props();
            const blob=image && 'blob' in image?image.blob:undefined;
            expect(typeof blob).toBe('string');
            expect(getBlob(String(blob))?.mime).toBe('image/png');
          }
          terminal.press(key);
          return result;
        } finally {terminal.dispose();}
      },
    }} as unknown as ExtensionContext;
    const op={ctx,signal:life.signal,receiptLifetime:life.signal,activityScope:'fixture-owner',current:()=>true,
      hasSecret:()=>false,report:async()=>{throw new Error('Expected native preview');},notify:()=>{},
    } as unknown as Operation & {receiptLifetime:AbortSignal};
    const artifact=receiptArtifact(name,{size:media.length,digest:createHash('sha256').update(media).digest('hex')});
    expect(artifact).toBeDefined();
    receipts.record(op,{operation,artifact});
    await receipts.command.run(op,'');
    expect(confirmations).toBe(0);
    key='i';
    await receipts.command.run(op,'');
    expect(confirmations).toBe(1);
    expect(pasted).toEqual([`Local ${operation} artifact: \`./${name}\``]);
  } finally {await rm(cwd,{force:true,recursive:true});}
});
