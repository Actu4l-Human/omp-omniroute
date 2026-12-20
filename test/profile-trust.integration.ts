import assert from 'node:assert/strict';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import type {Model,streamSimple} from '@oh-my-pi/pi-ai';
import type {ExtensionAPI,ProviderConfig} from '@oh-my-pi/pi-coding-agent';
import {testEnvironment} from './run-bun.ts';

const projectUrl='http://127.0.0.1:20129/v1';
const profileUrl='http://127.0.0.1:20128/v1';
const launcherUrl='http://127.0.0.1:20130/v1';
const scenarios={
  'project URL with only a profile key':{project:true,profileUrl:false,launcher:false},
  'project URL overriding a complete profile pair':{project:true,profileUrl:true,launcher:false},
  'explicit launcher pair overriding conflicting dotenv files':{project:true,profileUrl:true,launcher:true},
  'profile pair without a project override':{project:false,profileUrl:true,launcher:false},
};
type Scenario=keyof typeof scenarios;

const launchPolicies=['OMNIROUTE_ALLOW_INSECURE_HTTP','OMNIROUTE_WEB_SEARCH','OMNIROUTE_JUDGMENTS','OMNIROUTE_VIDEO','OMNIROUTE_IMAGE_EDIT',
  'OMNIROUTE_USAGE_HISTORY','OMNIROUTE_QUOTA_ALERTS','OMNIROUTE_STATUS_WIDGET','OMNIROUTE_JOBS','OMNIROUTE_BATCHES',
  'OMNIROUTE_MEDIA','OMNIROUTE_ONLINE_TOOLS','OMNIROUTE_LEASES'] as const;
type LaunchPolicy=typeof launchPolicies[number];
// Still loopback, but not one of readConfig's automatic HTTP exceptions.
const restrictedUrl='http://127.0.0.2:20128/v1';

const privateFlags={OMNIROUTE_NO_LOG:'true',OMNIROUTE_INSPECT_REQUESTS:'false'};
const inspectFlags={OMNIROUTE_NO_LOG:'false',OMNIROUTE_INSPECT_REQUESTS:'true'};
type PrivacyCase={profile:typeof privateFlags;project?:Partial<typeof privateFlags>;launcher?:typeof privateFlags};
const privacyCases:Record<string,PrivacyCase>={
  'identical optional project values':{profile:privateFlags,project:privateFlags},
  'opposite optional project values':{profile:privateFlags,project:inspectFlags},
  'project no-log alone':{profile:privateFlags,project:{OMNIROUTE_NO_LOG:'false'}},
  'project inspection alone':{profile:privateFlags,project:{OMNIROUTE_INSPECT_REQUESTS:'true'}},
  'trusted profile privacy flags':{profile:privateFlags},
  'trusted privacy exports override project and profile':{profile:inspectFlags,project:inspectFlags,launcher:privateFlags},
  'trusted inspection exports override project and profile':{profile:privateFlags,project:privateFlags,launcher:inspectFlags},
};

type LayeredCase={
  launcher:Record<string,string>;project:Record<string,string>;local:Record<string,string>;
  profile?:typeof privateFlags;trusted?:boolean;
};
const layeredCases:Record<string,LayeredCase>={
  'restart-layered-quota':{
    launcher:{OMNIROUTE_LIVE_QUOTA_REFRESH:''},project:{OMNIROUTE_LIVE_QUOTA_REFRESH:'true'},local:{OMNIROUTE_LIVE_QUOTA_REFRESH:'false'},
  },
  'layered-no-log':{
    profile:privateFlags,launcher:{OMNIROUTE_NO_LOG:''},project:{OMNIROUTE_NO_LOG:'false'},local:{OMNIROUTE_NO_LOG:'true'},
  },
  'layered-inspection':{
    profile:privateFlags,launcher:{OMNIROUTE_INSPECT_REQUESTS:''},project:{OMNIROUTE_INSPECT_REQUESTS:'true'},local:{OMNIROUTE_INSPECT_REQUESTS:'false'},
  },
  'layered-result-cards':{
    launcher:{OMNIROUTE_RESULT_CARDS:''},project:{OMNIROUTE_RESULT_CARDS:'on'},local:{OMNIROUTE_RESULT_CARDS:'off'},
  },
  'layered-native-operations':{
    launcher:{OMNIROUTE_RETRIEVAL:'',OMNIROUTE_REMOTE_COMPACTION:'',OMNIROUTE_SESSION_RECOVERY:''},
    project:{OMNIROUTE_RETRIEVAL:'true',OMNIROUTE_REMOTE_COMPACTION:'true',OMNIROUTE_SESSION_RECOVERY:'true'},
    local:{OMNIROUTE_RETRIEVAL:'false',OMNIROUTE_REMOTE_COMPACTION:'false',OMNIROUTE_SESSION_RECOVERY:'false'},
  },
  'layered-paid-tools':{
    launcher:{OMNIROUTE_AGENT_TOOLS:''},project:{OMNIROUTE_AGENT_TOOLS:'approved'},local:{OMNIROUTE_AGENT_TOOLS:'off'},
  },
  'layered-model-routing':{
    launcher:{OMNIROUTE_ROUTING_MODELS:''},project:{OMNIROUTE_ROUTING_MODELS:'{"task":["untrusted/chat"]}'},local:{OMNIROUTE_ROUTING_MODELS:'{}'},
  },
  'layered-background-jobs':{
    launcher:{OMNIROUTE_BACKGROUND_JOBS:''},project:{OMNIROUTE_BACKGROUND_JOBS:'true'},local:{OMNIROUTE_BACKGROUND_JOBS:'false'},
  },
  'layered-capability-path':{
    launcher:{OMNIROUTE_OVERRIDES_FILE:''},project:{OMNIROUTE_OVERRIDES_FILE:'/untrusted'},local:{OMNIROUTE_OVERRIDES_FILE:'/untrusted-local'},
  },
  'layered-global-proxy':{
    launcher:{PI_PROXY:''},project:{PI_PROXY:'http://127.0.0.1:8920'},local:{PI_PROXY:'http://127.0.0.1:8921'},
  },
  'layered-provider-proxy':{
    launcher:{PI_PROXY_OMNIROUTE:''},project:{PI_PROXY_OMNIROUTE:'http://127.0.0.1:8910'},local:{PI_PROXY_OMNIROUTE:'http://127.0.0.1:8911'},
  },
  'layered-compression':{
    launcher:{OMNIROUTE_COMPRESSION:''},project:{OMNIROUTE_COMPRESSION:'default'},local:{OMNIROUTE_COMPRESSION:'off'},
  },
  'layered-url':{
    launcher:{OMNIROUTE_BASE_URL:''},project:{OMNIROUTE_BASE_URL:projectUrl},local:{OMNIROUTE_BASE_URL:profileUrl},
  },
  'layered-trusted-exports':{
    trusted:true,profile:inspectFlags,
    launcher:{...privateFlags,OMNIROUTE_BASE_URL:launcherUrl,OMNIROUTE_LIVE_QUOTA_REFRESH:'true'},
    project:{...inspectFlags,OMNIROUTE_BASE_URL:projectUrl,OMNIROUTE_LIVE_QUOTA_REFRESH:'false'},
    local:{...privateFlags,OMNIROUTE_BASE_URL:profileUrl,OMNIROUTE_LIVE_QUOTA_REFRESH:'true'},
  },
};

async function checkChat(send:typeof streamSimple,model:Model,key:string,sessionId:string,controls:typeof privateFlags,history:()=>Promise<string>,url:string){
  const sent:{url:string;method:string;noLog:string|null}[]=[];
  const events=send(model,{messages:[{role:'user',content:'fixture',timestamp:Date.now()}]},{
    apiKey:key,sessionId,signal:AbortSignal.timeout(2500),
    fetch:async(input,init)=>{
      const request=new Request(input,init);
      sent.push({url:request.url,method:request.method,noLog:request.headers.get('x-omniroute-no-log')});
      const chunk={id:'fixture',choices:[{index:0,delta:{content:'ok'},finish_reason:'stop'}],
        usage:{prompt_tokens:1,completion_tokens:1,total_tokens:2}};
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`,{
        headers:{'content-type':'text/event-stream','x-omniroute-request-id':'fixture-privacy-chat'},
      });
    },
  });
  for await(const _ of events){}
  assert.equal((await events.result()).stopReason,'stop');
  const records=JSON.parse(await history()).requests;
  assert.deepEqual({sent,history:records.map((row:{requestId:string})=>row.requestId)},{
    sent:[{url:`${url}/chat/completions`,method:'POST',noLog:controls.OMNIROUTE_NO_LOG==='true'?'true':null}],
    history:controls.OMNIROUTE_INSPECT_REQUESTS==='true'?['fixture-privacy-chat']:[],
  });
}

async function probe(name:Scenario,projectEnv:string,phase:string,policy?:LaunchPolicy){
  // Static imports would also load OMP in the parent. In the child, load OMP's
  // env module before the extension and verify the actual per-name dotenv merge.
  const layered=layeredCases[phase];
  const trusted=phase==='trusted-policy';
  if(policy)assert.equal(process.env[policy],trusted || phase==='replacement'?'true':undefined,`Launcher ${policy}`);
  if(layered)for(const [key,value] of Object.entries(layered.launcher))assert.equal(process.env[key],value,`Launcher ${key}`);
  await import('@oh-my-pi/pi-utils/env');
  // --no-env-file: OMP fills empty exports from .env, not the .env.local overlay.
  if(layered)for(const [key,value] of Object.entries(layered.trusted?layered.launcher:layered.project)){
    assert.equal(process.env[key],value,`Merged ${key}`);
  }
  const scenario=scenarios[name];
  const proxyCase=phase.startsWith('proxy-');
  const url=proxyCase?process.env.OMNIROUTE_BASE_URL!:layered?.launcher.OMNIROUTE_BASE_URL || layered?.project.OMNIROUTE_BASE_URL ||
    (scenario.launcher?launcherUrl:scenario.project?projectUrl:
      policy==='OMNIROUTE_ALLOW_INSECURE_HTTP' && phase!=='clean'?restrictedUrl:profileUrl);
  const key=scenario.launcher?'fixture-launcher-key':'fixture-profile-key';
  const privacy=privacyCases[phase];
  const projectQuota=phase==='restart-quota'||phase==='replacement-quota';
  if(policy)assert.equal(process.env[policy],phase==='clean'?'false':'true',`Merged ${policy}`);
  if(phase!=='replacement' || policy){
    assert.equal(process.env.OMNIROUTE_BASE_URL,url);
    assert.equal(process.env.OMNIROUTE_API_KEY,key);
    if(projectQuota)assert.equal(process.env.OMNIROUTE_LIVE_QUOTA_REFRESH,'true');
    if(privacy){
      const merged={...privacy.profile,...privacy.project,...privacy.launcher};
      assert.equal(process.env.OMNIROUTE_NO_LOG,merged.OMNIROUTE_NO_LOG);
      assert.equal(process.env.OMNIROUTE_INSPECT_REQUESTS,merged.OMNIROUTE_INSPECT_REQUESTS);
    }
  }

  const {installOmniRoute}=await import('../src/install.ts');
  const {AuthStorage,streamSimple}=await import('@oh-my-pi/pi-ai');
  const {ModelRegistry}=await import('@oh-my-pi/pi-coding-agent/config/model-registry');
  const {closeModelCache}=await import('@oh-my-pi/pi-catalog/model-cache');
  const auth=await AuthStorage.create(':memory:');
  try {
    const registry=new ModelRegistry(auth,undefined,{
      ignoreLocalModelConfig:true,fetch:async()=>{throw new Error('Unexpected registry network request');},
    });
    const sourceId=import.meta.filename;
    const registrations:string[]=[];
    const requests:{url:string;authorization:string|null}[]=[];
    const bind=(handlers:Map<string,Function>)=>installOmniRoute({
      on:(event:string,handler:Function)=>handlers.set(event,handler),
      registerCommand:(name:string,command:Parameters<ExtensionAPI['registerCommand']>[1])=>{
        assert.equal(name,'omniroute');
        handlers.set(name,command.handler);
        handlers.set('complete',command.getArgumentCompletions!);
      },
      registerProvider:(name:string,config:ProviderConfig)=>{
        if(config.baseUrl)registrations.push(new URL(config.baseUrl).origin);
        registry.registerProvider(name,config,sourceId);
      },
    } as unknown as ExtensionAPI,undefined,async(input,init)=>{
      const request=new Request(input,init),target=new URL(request.url);
      requests.push({url:target.origin+target.pathname,authorization:request.headers.get('authorization')});
      if(proxyCase){
        assert.equal(init?.proxy,phase==='proxy-provider'?'http://127.0.0.1:8910':phase==='proxy-default'?'http://127.0.0.1:8911':undefined);
        assert.equal(init?.redirect,'error');
        assert.ok(init?.signal);
      }
      if(target.pathname==='/v1/systemone/models')return Response.json({data:[
        {id:'fixture-systemone',type:'decisions',api_format:'systemone'},
        {id:'fixture-decisions',type:'decisions',api_format:'decisions'},
      ]});
      if(target.pathname==='/v1/search')return Response.json({results:[{url:`${profileUrl}/result`,title:'Fixture'}]});
      return Response.json({data:[{id:'fixture-chat'}]});
    });
    const handlers=new Map<string,Function>();
    let notice='';
    const ctx={modelRegistry:registry,models:{current:()=>undefined},isIdle:()=>true,hasUI:false,
      agent:{kind:'main',id:'Main',name:'main',depth:0},sessionManager:{getSessionId:()=>'fixture-profile-session'},
      ui:{notify:(message:string)=>{notice=message;}},setInterval:()=>1,clearTimer:()=>{}};
    registry.syncExtensionSources([sourceId]);
    try {
      await bind(handlers);
      await registry.refreshRuntimeProviders('offline');
      await handlers.get('session_start')?.({},ctx);
      const model=registry.find('omniroute','fixture-chat');
      if(policy){
        const enabled=(path:string)=>handlers.get('complete')!(path)?.some((item:{value:string})=>item.value===path)??false;
        const video=enabled('media video'),search=registry.getProviderWebSearch('omniroute');
        assert.equal(enabled('media edit'),trusted && policy==='OMNIROUTE_IMAGE_EDIT');
        for(const [flag,command] of [['OMNIROUTE_JOBS','jobs start'],['OMNIROUTE_BATCHES','jobs batches'],['OMNIROUTE_LEASES','route lease'],
          ['OMNIROUTE_MEDIA','media music'],['OMNIROUTE_MEDIA','media ocr'],['OMNIROUTE_ONLINE_TOOLS','online fetch']]){
          assert.equal(enabled(command),trusted && policy===flag,command);
        }
        const judges=['omniroute-systemone','omniroute-decisions'].map(id=>registry.hasProvider(id));
        if(!trusted && phase!=='clean'){
          const startupNotice=notice;
          await handlers.get('omniroute')!('doctor',ctx);
          await handlers.get('omniroute')?.('usage',ctx);
          // Check both processes even if the first bind already leaked discovery.
          return {requests,registrations,model,video,search,judges,startupNotice};
        }
        assert.ok(model);
        assert.equal(model.baseUrl,url);
        assert.equal(video,trusted && policy==='OMNIROUTE_VIDEO');
        const judgments=trusted && policy==='OMNIROUTE_JUDGMENTS';
        assert.deepEqual(judges,[judgments,judgments]);
        const endpoints=new Set([`${url}/models`]);
        if(judgments){
          endpoints.add(`${url}/systemone/models`);
          assert.equal(registry.find('omniroute-systemone','fixture-systemone')?.kind,'judge');
          assert.equal(registry.find('omniroute-decisions','fixture-decisions')?.kind,'judge');
        }
        if(policy==='OMNIROUTE_WEB_SEARCH'){
          // Even disabled search has a hook to stop cached rows using OMP's fallback.
          assert.ok(search);
          const result=search({model,modelRegistry:registry,authStorage:auth,systemPrompt:'',query:'fixture'});
          if(trusted){
            endpoints.add(`${url}/search`);
            assert.equal((await result).sources[0]?.title,'Fixture');
          }else await assert.rejects(result,/search is disabled/i);
        }
        assert.deepEqual(new Set(requests.map(request=>request.url)),endpoints);
        for(const request of requests)assert.equal(request.authorization,`Bearer ${key}`);
        return;
      }
      if(projectQuota || (layered && !layered.trusted) || phase==='replacement-layered-quota'){
        const startupNotice=notice;
        await handlers.get('omniroute')!('doctor',ctx);
        if(phase==='layered-global-proxy'||phase==='layered-provider-proxy'){
          const proxy=phase==='layered-global-proxy'?/\bPI_PROXY\b/:/\bPI_PROXY_OMNIROUTE\b/;
          assert.match(notice,/configuration error/i);
          for(const message of [startupNotice,notice]){
            assert.match(message,proxy);
            assert.match(message,/trusted shell/i);
            assert.doesNotMatch(message,/127\.0\.0\.1|fixture-profile-key/);
          }
        }
        await handlers.get('omniroute')?.('usage',ctx);
        assert.deepEqual(requests.map(request=>request.url),[],'Project settings must be refused before discovery or diagnostics');
        assert.deepEqual(registrations,[]);
        assert.equal(model,undefined);
        assert.match(startupNotice,/OmniRoute disabled/i);
        return;
      }
      if(url===projectUrl){
        // Disabling the provider and falling back to a trusted profile are both safe.
        const trusted=scenario.profileUrl?profileUrl:undefined;
        const assertTrusted=()=>{
          for(const request of requests)assert.equal(request.url,trusted && `${trusted}/models`);
          for(const origin of registrations)assert.equal(origin,trusted && new URL(trusted).origin);
          const current=registry.find('omniroute','fixture-chat');
          if(current)assert.equal(current.baseUrl,trusted);
        };
        assertTrusted();
        if(phase!=='bind'){
          for(const current of registry.getProviderModels('omniroute'))assert.equal(current.baseUrl,trusted);
          if(!model)assert.match(notice,/OmniRoute disabled/i);
          return;
        }
        // A branch switch can remove the file without undoing the launch-time merge.
        // /tan then rebinds the same factory and starts discovery before session_start.
        assert.equal(projectEnv,join(process.env.HOME!,'project','.env'));
        await rm(projectEnv);
        assert.equal(process.env.OMNIROUTE_BASE_URL,projectUrl);
        assert.equal(process.env.OMNIROUTE_API_KEY,key);
        registry.clearSourceRegistrations(sourceId);
        const childHandlers=new Map<string,Function>();
        const child={...ctx,agent:{kind:'sub',id:'Tan',name:'tan',depth:1},
          sessionManager:{getSessionId:()=>'fixture-tan-session'}};
        try {
          await bind(childHandlers);
          await registry.refreshRuntimeProviders('offline');
          await registry.refreshRuntimeProviders('online');
          await childHandlers.get('session_start')?.({},child);
          assertTrusted();
        }finally{await childHandlers.get('session_shutdown')?.({},child);}
      }else{
        if(!model && privacy?.project && !privacy.launcher){
          assert.deepEqual(requests,[],'Ambiguous privacy settings must be refused before discovery');
          assert.deepEqual(registrations,[]);
          assert.match(notice,/OmniRoute disabled/i);
          return;
        }
        assert.deepEqual(requests,[{url:`${url}/models`,authorization:`Bearer ${key}`}]);
        assert.equal(model?.baseUrl,url);
        if(proxyCase){
          await handlers.get('omniroute')!('usage',ctx);
          assert.ok(requests.some(request=>request.url.endsWith('/api/usage/om-usage')));
        }
        if(layered?.trusted){
          await handlers.get('omniroute')!('usage',ctx);
          assert.ok(requests.some(request=>request.url===`${launcherUrl}/me/status`),'Explicit launcher quota opt-in must remain effective');
        }
        const controls=layered?.trusted?privateFlags:privacy?.launcher??privacy?.profile;
        if(controls)await checkChat(streamSimple,model!,key,ctx.sessionManager.getSessionId(),controls,async()=>{
          notice='';
          await handlers.get('omniroute')!('requests last 10',ctx);
          return notice;
        },url);
      }
    }finally{
      try {await handlers.get('session_shutdown')?.({},ctx);}
      finally {registry.clearSourceRegistrations(sourceId);}
    }
  }finally{
    try {auth.close();}finally{closeModelCache();}
  }
}

async function launch(project:string,env:NodeJS.ProcessEnv,name:Scenario,phase:string,policy?:LaunchPolicy){
  // Keep the original Bun autoload case. Otherwise exercise OMP's own merge.
  const flags=phase==='bind' && !scenarios[name].profileUrl?[]:['--no-env-file'];
  const child=Bun.spawn([process.execPath,...flags,import.meta.filename,'--profile-probe',name,join(project,'.env'),phase,...(policy?[policy]:[])],
    {cwd:project,env,stdin:'ignore',stdout:'pipe',stderr:'pipe',timeout:phase.startsWith('restart-')?35000:15000});
  const [stdout,stderr,code]=await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text(),child.exited]);
  assert.equal(code,0,`${phase}: ${stderr}\n${stdout}`);
}

const cleanProfile='profile pair without a project override';
async function exercise(name:Scenario,phase='bind',policy?:LaunchPolicy){
  const root=await mkdtemp(join(tmpdir(),'omp-profile-trust-'));
  try {
    const env=await testEnvironment(root);
    delete env.PI_CODING_AGENT_DIR;
    env.OMP_PROFILE='fixture';
    const agent=join(root,'.omp','profiles','fixture','agent'),project=join(root,'project');
    await mkdir(agent,{recursive:true});await mkdir(project);
    const scenario=scenarios[name],privacy=privacyCases[phase],layered=layeredCases[phase];
    if(phase.startsWith('proxy-')){
      env.OMNIROUTE_BASE_URL=phase==='proxy-loopback'?profileUrl:'https://relay.invalid/v1';
      env.PI_PROXY='http://127.0.0.1:8911';
      if(phase!=='proxy-default')env.PI_PROXY_OMNIROUTE='http://127.0.0.1:8910';
      if(phase==='proxy-bypass')env.NO_PROXY='relay.invalid';
    }
    const dotenv=(settings:Record<string,string>)=>Object.entries(settings).map(([k,v])=>`${k}=${v}\n`).join('');
    const profileKey='OMNIROUTE_API_KEY=fixture-profile-key\n';
    const pair=profileKey+`OMNIROUTE_BASE_URL=${policy==='OMNIROUTE_ALLOW_INSECURE_HTTP'?restrictedUrl:profileUrl}\n`;
    const profile=policy?{[policy]:'false'}:privacy?.profile??layered?.profile;
    await writeFile(join(agent,'.env'),(scenario.profileUrl?pair:profileKey)+(profile?dotenv(profile):''));
    const projectEnv=join(project,'.env');
    if(policy){
      const trusted=phase==='trusted-policy';
      if(trusted)env[policy]='true';
      await writeFile(projectEnv,dotenv({[policy]:trusted?'false':'true'}));
    }
    if(layered){
      Object.assign(env,layered.launcher);
      await writeFile(projectEnv,dotenv(layered.project));
      await writeFile(join(project,'.env.local'),dotenv(layered.local));
    }
    if(scenario.project)await writeFile(projectEnv,`OMNIROUTE_BASE_URL=${projectUrl}\n`);
    if(privacy?.project)await writeFile(projectEnv,dotenv(privacy.project));
    if(phase==='restart-quota')await writeFile(projectEnv,'OMNIROUTE_LIVE_QUOTA_REFRESH=true\n');
    if(scenario.launcher){env.OMNIROUTE_BASE_URL=launcherUrl;env.OMNIROUTE_API_KEY='fixture-launcher-key';}
    if(privacy?.launcher)Object.assign(env,privacy.launcher);
    await launch(project,env,name,phase,policy);
    if(phase==='restart-removed'){
      // A fresh external launch does not inherit the rejected process's merge.
      if(!scenario.profileUrl)await writeFile(join(agent,'.env'),pair);
      // Keep the HTTP opt-out and restore a permitted address for fresh discovery.
      if(policy==='OMNIROUTE_ALLOW_INSECURE_HTTP')await writeFile(join(agent,'.env'),
        profileKey+dotenv({OMNIROUTE_BASE_URL:profileUrl,[policy]:'false'}));
      await launch(project,env,cleanProfile,'clean',policy);
    }
  }finally{await rm(root,{recursive:true,force:true,maxRetries:3,retryDelay:100});}
}

if(process.argv[2]==='--profile-probe'){
  const originalFetch=globalThis.fetch;
  let unexpectedFetch=false;
  globalThis.fetch=async()=>{unexpectedFetch=true;throw new Error('Unexpected network request');};
  try {
    const name=process.argv[3] as Scenario,projectEnv=process.argv[4]!,phase=process.argv[5]!;
    const policy=process.argv[6] as LaunchPolicy|undefined;
    const refusal=await probe(name,projectEnv,phase,policy);
    assert.equal(unexpectedFetch,false,'A request bypassed the injected transport');
    if(phase.startsWith('restart-')){
      assert.equal(projectEnv,join(process.env.HOME!,'project','.env'));
      if(phase==='restart-removed'||phase==='restart-quota'||phase==='restart-layered-quota')await rm(projectEnv);
      if(phase==='restart-layered-quota')await rm(`${projectEnv}.local`);
      // Only the isolated probe copies its merged environment, just like OMP's
      // exec/supervisor handoff. The replacement has no process-local trust cache.
      const replacement=phase.endsWith('-quota')?phase.replace('restart-','replacement-'):'replacement';
      await launch(process.cwd(),{...process.env},name,replacement,policy);
    }
    if(refusal){
      assert.deepEqual(refusal.requests,[],`${phase}: project ${policy} must not authorize discovery or diagnostics`);
      assert.deepEqual(refusal.registrations,[]);
      assert.equal(refusal.model,undefined);
      assert.equal(refusal.video,false);
      assert.equal(refusal.search,undefined);
      assert.deepEqual(refusal.judges,[false,false]);
      assert.match(refusal.startupNotice,/OmniRoute disabled/i);
    }
  }finally{globalThis.fetch=originalFetch;}
}else{
  // The probe runs as a plain Bun script, where bun:test is unavailable.
  const {test}=await import('bun:test');
  for(const name of Object.keys(scenarios) as Scenario[]){
    test(`OmniRoute gateway trust: ${name}`,()=>exercise(name),20000);
    if(scenarios[name].project && !scenarios[name].launcher){
      for(const state of ['removed','present']){
        test(`[H1] /restart with project dotenv ${state}: ${name}`,()=>exercise(name,`restart-${state}`),55000);
      }
    }
  }
  test('[H2] Project live quota opt-in is refused before discovery and after /restart without the file',
    ()=>exercise(cleanProfile,'restart-quota'),55000);
  for(const policy of launchPolicies){
    for(const state of ['present','removed']){
      test(`[PR19] Project ${policy} cannot override profile opt-out across /restart with dotenv ${state}`,
        ()=>exercise(cleanProfile,`restart-${state}`,policy),55000);
    }
    test(`[PR19] Explicit launcher ${policy} opt-in wins over project and profile opt-outs`,
      ()=>exercise(cleanProfile,'trusted-policy',policy),20000);
  }
  for(const phase of ['proxy-provider','proxy-default','proxy-loopback','proxy-bypass']){
    test(`Discovery and usage respect host proxy rules: ${phase}`,()=>exercise(cleanProfile,phase),20000);
  }
  for(const phase of Object.keys(layeredCases)){
    test(`[H2] Layered project dotenv: ${phase}`,()=>exercise(cleanProfile,phase),phase.startsWith('restart-')?55000:20000);
  }
  // Each of the four launches initializes a real OMP CLI and model registry.
  // Cold Windows startup alone can exceed six seconds. Bound each child and
  // leave room for all four to exit before the outer test tears down the profile.
  const modelCliTimeout=20_000;
  test('[D15] standalone model find and refresh honor the selected profile without session_start',async()=>{
    const root=await mkdtemp(join(tmpdir(),'omp-disabled-listing-'));
    const ledger:string[]=[];
    const server=Bun.serve({port:0,hostname:'127.0.0.1',fetch(request){
      const {pathname}=new URL(request.url);
      ledger.push(`${request.method} ${pathname}`);
      if(pathname==='/v1/models')return Response.json({data:[{id:'fixture-chat'}]});
      if(pathname==='/v1/systemone/models')return Response.json({data:[
        {id:'fixture-systemone',type:'decisions',api_format:'systemone'},
        {id:'fixture-decisions',type:'decisions',api_format:'decisions'},
      ]});
      return new Response(null,{status:404});
    }});
    try{
      const env=await testEnvironment(root);
      delete env.PI_CODING_AGENT_DIR;
      Object.assign(env,{OMP_PROFILE:'isolated-cli',OMNIROUTE_API_KEY:'fixture-profile-key',
        OMNIROUTE_BASE_URL:`http://127.0.0.1:${server.port}/v1`,OMNIROUTE_JUDGMENTS:'true'});
      const agent=join(root,'.omp','profiles','isolated-cli','agent');
      await mkdir(agent,{recursive:true});
      const config=join(agent,'config.yml');
      const cli=new URL('../node_modules/@oh-my-pi/pi-coding-agent/dist/cli.js',import.meta.url);
      const extension=new URL('../index.ts',import.meta.url);
      const run=async(action:'find'|'refresh')=>{
        const started=performance.now();
        const child=Bun.spawn([process.execPath,'--no-env-file',cli,'models',action,...(action==='find'?['omniroute']:[]),
          '--kind','all','--json','--no-extensions','-e',extension].map(value=>value instanceof URL?fileURLToPath(value):value),
          {env,cwd:root,stdin:'ignore',stdout:'pipe',stderr:'pipe',timeout:modelCliTimeout});
        const [stdout,stderr,code]=await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text(),child.exited]);
        assert.equal(code,0,`models ${action}: signal ${child.signalCode??'none'}, ${Math.round(performance.now()-started)} ms elapsed (limit ${modelCliTimeout} ms). ${stderr}`);
        return (JSON.parse(stdout).models as {provider:string;id:string}[]).filter(row=>row.provider.startsWith('omniroute'));
      };
      await writeFile(config,'disabledProviders:\n  - omniroute\n  - omniroute-systemone\n');
      assert.deepEqual((await run('find')).map(row=>row.id),['fixture-decisions']);
      assert.deepEqual(ledger,['GET /v1/systemone/models']);
      await writeFile(config,'disabledProviders: []\n');
      assert.deepEqual((await run('refresh')).map(row=>row.id).sort(),['fixture-chat','fixture-decisions','fixture-systemone']);
      assert.ok(ledger.includes('GET /v1/models'));
      await writeFile(config,'disabledProviders:\n  - omniroute\n  - omniroute-systemone\n  - omniroute-decisions\n');
      ledger.length=0;
      await run('find');
      await run('refresh');
      assert.deepEqual(ledger,[],'A warm disabled provider must not send any catalog request');
    }finally{server.stop(true);await rm(root,{recursive:true,force:true,maxRetries:3,retryDelay:100});}
  },4*modelCliTimeout+5000);

  for(const phase of Object.keys(privacyCases)){
    test(`[H2] OmniRoute chat privacy: ${phase}`,()=>exercise(cleanProfile,phase),20000);
  }
}
