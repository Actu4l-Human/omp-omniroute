import assert from 'node:assert/strict';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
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

async function probe(name:Scenario,projectEnv:string){
  // Static imports would also load OMP in the parent. In the child, load OMP's
  // env module before the extension and verify the actual per-name dotenv merge.
  await import('@oh-my-pi/pi-utils/env');
  const scenario=scenarios[name];
  const url=scenario.launcher?launcherUrl:scenario.project?projectUrl:profileUrl;
  const key=scenario.launcher?'fixture-launcher-key':'fixture-profile-key';
  assert.equal(process.env.OMNIROUTE_BASE_URL,url);
  assert.equal(process.env.OMNIROUTE_API_KEY,key);

  const {installOmniRoute}=await import('../src/extension.ts');
  const {AuthStorage}=await import('@oh-my-pi/pi-ai');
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
      registerCommand:(name:string,command:{handler:Function})=>handlers.set(name,command.handler),
      registerProvider:(name:string,config:ProviderConfig)=>{
        if(config.baseUrl)registrations.push(new URL(config.baseUrl).origin);
        registry.registerProvider(name,config,sourceId);
      },
    } as unknown as ExtensionAPI,undefined,async(input,init)=>{
      const request=new Request(input,init),target=new URL(request.url);
      requests.push({url:target.origin+target.pathname,authorization:request.headers.get('authorization')});
      return Response.json({data:[{id:'fixture-chat'}]});
    });
    const handlers=new Map<string,Function>();
    const ctx={modelRegistry:registry,models:{current:()=>undefined},isIdle:()=>true,hasUI:false,
      agent:{kind:'main',id:'Main',name:'main',depth:0},sessionManager:{getSessionId:()=>'fixture-profile-session'},
      ui:{notify:()=>{}},setInterval:()=>1,clearTimer:()=>{}};
    registry.syncExtensionSources([sourceId]);
    try {
      await bind(handlers);
      await registry.refreshRuntimeProviders('offline');
      await handlers.get('session_start')?.({},ctx);
      const model=registry.find('omniroute','fixture-chat');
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
        assert.deepEqual(requests,[{url:`${url}/models`,authorization:`Bearer ${key}`}]);
        assert.equal(model?.baseUrl,url);
      }
    }finally{
      try {await handlers.get('session_shutdown')?.({},ctx);}
      finally {registry.clearSourceRegistrations(sourceId);}
    }
  }finally{
    try {auth.close();}finally{closeModelCache();}
  }
}

if(process.argv[2]==='--profile-probe'){
  const originalFetch=globalThis.fetch;
  let unexpectedFetch=false;
  globalThis.fetch=async()=>{unexpectedFetch=true;throw new Error('Unexpected network request');};
  try {
    await probe(process.argv[3] as Scenario,process.argv[4]!);
    assert.equal(unexpectedFetch,false,'A request bypassed the injected transport');
  }finally{globalThis.fetch=originalFetch;}
}else{
  // The probe runs as a plain Bun script, where bun:test is unavailable.
  const {test}=await import('bun:test');
  for(const name of Object.keys(scenarios) as Scenario[]){
    test(`OmniRoute gateway trust: ${name}`,async()=>{
      const root=await mkdtemp(join(tmpdir(),'omp-profile-trust-'));
      try {
        const env=await testEnvironment(root);
        delete env.PI_CODING_AGENT_DIR;
        env.OMP_PROFILE='fixture';
        const agent=join(root,'.omp','profiles','fixture','agent'),project=join(root,'project');
        await mkdir(agent,{recursive:true});await mkdir(project);
        const scenario=scenarios[name];
        await writeFile(join(agent,'.env'),'OMNIROUTE_API_KEY=fixture-profile-key\n'+
          (scenario.profileUrl?`OMNIROUTE_BASE_URL=${profileUrl}\n`:''));
        const projectEnv=join(project,'.env');
        if(scenario.project)await writeFile(projectEnv,`OMNIROUTE_BASE_URL=${projectUrl}\n`);
        if(scenario.launcher){env.OMNIROUTE_BASE_URL=launcherUrl;env.OMNIROUTE_API_KEY='fixture-launcher-key';}
        // Exercise Bun's own project autoload as well as OMP's independent dotenv loader.
        const flags=scenario.profileUrl?['--no-env-file']:[];
        const child=Bun.spawn([process.execPath,...flags,import.meta.filename,'--profile-probe',name,projectEnv],
          {cwd:project,env,stdin:'ignore',stdout:'pipe',stderr:'pipe',timeout:15000});
        const [stdout,stderr,code]=await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text(),child.exited]);
        assert.equal(code,0,stderr+'\n'+stdout);
      }finally{await rm(root,{recursive:true,force:true,maxRetries:3,retryDelay:100});}
    },20000);
  }
}
