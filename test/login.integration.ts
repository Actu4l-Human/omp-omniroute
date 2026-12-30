import {test,expect} from 'bun:test';
import {mkdtemp,rm,mkdir,writeFile,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {AuthStorage,getOAuthProviders,isLoginListed} from '@oh-my-pi/pi-ai';
import {closeModelCache} from '@oh-my-pi/pi-catalog/model-cache';
import type {ExtensionAPI,ExtensionContext,ProviderConfig} from '@oh-my-pi/pi-coding-agent';
import {ModelRegistry} from '@oh-my-pi/pi-coding-agent/config/model-registry';
import {Settings} from '@oh-my-pi/pi-coding-agent/config/settings';
import {cfgDisabledProviders} from '@oh-my-pi/pi-coding-agent/config/model-settings';
import {__saveDirsForTests,setAgentDir} from '@oh-my-pi/pi-utils';
import {createTestTerminal} from '@oh-my-pi/pi-tui/testing/terminal';
import omniroute from '../index.ts';
import {installOmniRoute} from '../src/install.ts';
import {mapCatalog,readConfig} from '../src/catalog.ts';
import {recordCatalogAcceptance} from '../src/catalog-acceptance.ts';
import {completeOmniRouteArguments} from '../src/composer.ts';
import {RequestHistory} from '../src/history.ts';
import {sessionAccess} from '../src/session-access.ts';
import {registerDiagnosticCommands} from '../src/commands.ts';
import {runOperation} from '../src/operations.ts';

const provider='omniroute',rootUrl='https://gateway.invalid/team/v1',key='fixture-saved-api-key';

test('the published factory refuses an unsupported host before registration and consumes commands locally',async()=>{
  const root=await mkdtemp(join(tmpdir(),'omp-host-boundary-')),restore=__saveDirsForTests();
  try{
    setAgentDir(root);
    const supported=['19.9.0','19.9.0+local.3','19.10.0','20.0.0'];
    for(const version of ['19.5.1','19.8.3','19.8.4','19.8.9','19.8.10-beta.1','19.8.10','19.8.10+local.3','19.8.16',
      '19.9.0-beta.1','19.9.0-rc.1','20.0.x','19.09.1','20.0','20.0.0.0',undefined,...supported]){
      const accepted=supported.includes(version??'');
      const registrations:ProviderConfig[]=[],messages:string[]=[],tools:string[]=[];
      const commands=new Map<string,Parameters<ExtensionAPI['registerCommand']>[1]>();
      const handlers=new Map<string,Function>();
      await omniroute({pi:{VERSION:version},on(name:string,fn:Function){handlers.set(name,fn);},
        registerCommand(name:string,handler:Parameters<ExtensionAPI['registerCommand']>[1]){commands.set(name,handler);},
        registerProvider(_name:string,config:ProviderConfig){registrations.push(config);},
        registerTool(tool:{name:string}){tools.push(tool.name);},
      } as unknown as ExtensionAPI);
      if(accepted){
        expect(registrations.some(row=>!!row.oauth)).toBe(true);
        expect(registrations.some(row=>!!row.fetchDynamicModels)).toBe(false);
        continue;
      }
      expect(registrations).toEqual([]);expect(tools).toEqual([]);
      const ctx={hasUI:true,ui:{notify:(message:string)=>messages.push(message)}} as unknown as ExtensionContext;
      await handlers.get('session_start')?.({},ctx);
      expect(messages.join(' ')).toMatch(/19\.9\.0/);
      messages.length=0;
      await commands.get('omniroute')!.handler('model sensitive-fixture',ctx as never);
      expect(messages.join(' ')).toMatch(/upgrade.*OMP/i);
      expect(messages.join(' ')).not.toContain('sensitive-fixture');
    }
  }finally{restore();await rm(root,{recursive:true,force:true});}
});
// The host's actual component is TSX, not a runtime import of the extension.
async function pickLogin(auth:AuthStorage){
  const source=new URL('./ui/overlays/pickers/oauth-selector.tsx',import.meta.resolve('@oh-my-pi/pi-coding-agent'));
  const {OAuthSelector}=await import(source.href);
  let selected:string|undefined;
  const layer=OAuthSelector({mode:'login',auth,onSelect:(id:string)=>{selected=id;},onCancel:()=>{}});
  const term=createTestTerminal(()=>({layer}),{columns:100,rows:30});
  try {
    term.focus(layer.children()[0]);
    term.type('omniroute');
    const screen=term.screen().join('\n');
    expect(screen).toMatch(/❯\s+omniroute\b/);
    term.press('enter');
    expect(selected).toBe(provider);
  }finally{term.dispose();}
}

async function isolatedRegistry(run:(auth:AuthStorage,registry:ModelRegistry,settings:Settings,database:string)=>Promise<void>){
  const root=await mkdtemp(join(tmpdir(),'omp-operator-keys-')),database=join(root,'auth.db');
  const auth=await AuthStorage.create(database);
  try{
    const settings=Settings.isolated();
    const registry=new ModelRegistry(auth,join(root,'models.yml'),{ignoreLocalModelConfig:true,settings,cacheDbPath:join(root,'catalog.db'),
      fetch:async()=>{throw new Error('Registry must not use the network');}});
    await run(auth,registry,settings,database);
  }finally{auth.close();closeModelCache();await rm(root,{recursive:true,force:true});}
}

test('basic completions distinguish an OMP config override from a fallback with the same source kind',async()=>{
  await isolatedRegistry(async(auth,modelRegistry)=>{
    const config=readConfig({OMNIROUTE_BASE_URL:rootUrl}),catalog=mapCatalog({data:[{id:'vendor/private-model'}]},config);
    const ctx={hasUI:true,agent:{kind:'main'},modelRegistry,sessionManager:{getSessionId:()=> 'fixture-session'}} as unknown as ExtensionContext;
    const state={config,catalog,lastSuccess:1};
    modelRegistry.registerProvider(provider,{baseUrl:rootUrl,apiKey:key,api:'openai-completions',fetchDynamicModels:async()=>catalog.models},'scoped-catalog');
    await modelRegistry.refreshDiscoverableProviders([provider],'online');
    recordCatalogAcceptance(state as never,catalog,modelRegistry);
    const access=sessionAccess({on(){}} as ExtensionAPI,{
      envKey:key,fetchImpl:async()=>{throw new Error('No gateway request expected');},
      provider:{state,inspection:new RequestHistory().bind('fixture-session','main'),
        ownsSource:()=>true,wireSessionId:()=>undefined,ownsCatalog:(value:string)=>value===key} as never,
    });
    const choices=()=>completeOmniRouteArguments('model','vendor/',access.snapshot())?.map(item=>item.value);
    let lookups=0;
    auth.keys.setResolver(async reference=>{lookups++;return reference;});
    auth.keys.setConfig(provider,'another-key');
    await access.update(ctx);
    expect(choices()).toEqual([]);
    auth.keys.setConfig(provider,key,{fallback:true});
    await access.update(ctx);
    const before=lookups;
    expect(choices()).toEqual(['vendor/private-model']);
    expect(choices()).toEqual(['vendor/private-model']);
    expect(lookups).toBe(before);
    auth.keys.setConfig(provider,'another-key');
    const changed=access.update(ctx);
    expect(choices()).toEqual([]);
    await changed;
    expect(choices()).toEqual([]);
  });
},20000);

test('usage and operator lookups honor a stored login without recording a chat pin or bypassing disabled providers',async()=>{
  await isolatedRegistry(async(auth,modelRegistry,settings,database)=>{
    const wire='fixture-wire';
    await auth.credentials.set(provider,{type:'api_key',source:'login',key});
    const notices:string[]=[];
    const ctx={modelRegistry,hasUI:false,sessionManager:{getSessionId:()=>wire},
      ui:{notify:(message:string)=>notices.push(message)}} as unknown as ExtensionContext;
    const config=readConfig({OMNIROUTE_BASE_URL:rootUrl});
    const urls:string[]=[];
    const fetchImpl:typeof fetch=async(input,init)=>{
      urls.push(new Headers(init?.headers).get('authorization')===`Bearer ${key}`?new URL(String(input)).pathname:'unexpected credential');
      return Response.json({allowed:true});
    };
    let usage:(args:string,ctx:ExtensionContext)=>Promise<void>;
    registerDiagnosticCommands({pi:{} as ExtensionAPI,add:(path,action)=>{if(path==='usage')usage=action.handler;}},
      config,fetchImpl,{},()=>{},()=>{});
    const registration={state:{config,catalog:mapCatalog({data:[{id:'fixture-chat'}]},config)},inspection:new RequestHistory().bind(wire,'main'),
      ownsSource:()=>true,ownsCatalog:(value:string)=>value===key,wireSessionId:()=>wire} as never;
    const inspect=()=>runOperation({ctx,provider:registration,fetchImpl},async op=>{
      await op.request('models/health',{query:{ids:'fixture-chat'}});
    });
    const peer=await AuthStorage.create(database);
    try{await peer.credentials.set('unrelated',{type:'api_key',key:'fixture-unrelated-key'});}
    finally{peer.close();}
    await usage!('json',ctx);await inspect();
    expect(notices).toEqual([]);
    expect(urls).toEqual(['/team/api/usage/om-usage','/team/v1/models/health']);
    expect(auth.sessions.sticky?.(provider,wire)).toBeUndefined();
    cfgDisabledProviders.set(settings,[provider]);
    await usage!('json',ctx);await inspect();
    expect(urls).toHaveLength(2);
    cfgDisabledProviders.set(settings,[]);
    await modelRegistry.getApiKeyForProvider(provider,wire);
    expect(auth.sessions.sticky?.(provider,wire)?.type).toBe('api_key');
  });
});

test('a generated provider blocks duplicate registration and a conflict introduced in the login dialog receives no bearer',async()=>{
  const root=await mkdtemp(join(tmpdir(),'omp-managed-source-'));
  const profile={agentDir:join(root,'agent'),profilesDir:join(root,'profiles'),name:'default',broker:false};
  const file=join(profile.agentDir,'models.yml');
  const yaml=['providers:','  omniroute:',`    baseUrl: ${rootUrl}`,'    api: openai-completions','    apiKey: OMNIROUTE_API_KEY',
    '    authHeader: true','    discovery:','      type: openai-models-list',''].join('\n');
  const commands=new Map<string,Parameters<ExtensionAPI['registerCommand']>[1]>(),registered:ProviderConfig[]=[];
  const pi:Pick<ExtensionAPI,'on'|'registerProvider'|'registerCommand'>={
    on(){},registerProvider(id,p){if(id===provider)registered.push(p);},registerCommand(name,c){commands.set(name,c);},
  };
  const calls:string[]=[];
  const load=(settings:Record<string,string>)=>installOmniRoute(pi as ExtensionAPI,settings,async input=>{
    calls.push(String(input));return new Response(null,{status:403});
  },undefined,profile);
  try{
    await mkdir(profile.agentDir);await load({});
    const first=registered[0].oauth!;
    const answers=[rootUrl,'yes',key];
    await expect(first.login({onAuth(){},onBrowserSession:async()=>{},onPrompt:async prompt=>{
      if(prompt.secret)await writeFile(file,yaml);
      return answers.shift()!;
    }})).rejects.toThrow(/omniroute setup/);
    expect(calls).toEqual([]);
    for(const settings of [{OMNIROUTE_BASE_URL:rootUrl,OMNIROUTE_API_KEY:key},{OMNIROUTE_API_KEY:key}]){
      registered.length=0;commands.clear();await load(settings);
      const notices:string[]=[];
      await commands.get('omniroute')!.handler('doctor',{ui:{notify:(text:string)=>notices.push(text)}} as never);
      expect(notices.join(' ')).toContain('/omniroute setup');
      expect(notices.join(' ')).not.toContain(key);
      expect(registered).toEqual([]);
      expect(calls).toEqual([]);
      expect(await readFile(file,'utf8')).toBe(yaml);
    }
  }finally{await rm(root,{recursive:true,force:true});}
});

for(const withEnv of [false,true]){
  test(`native /login is listed and the registry uses the saved key until /logout ${withEnv?'with an environment fallback':'without any environment settings'}`,async()=>{
    const root=await mkdtemp(join(tmpdir(),'omp-login-flow-'));
    const profile={agentDir:join(root,'agent'),profilesDir:join(root,'profiles'),name:'default',broker:false};
    const restore=__saveDirsForTests();
    const source=join(root,'index.ts');
    const saved=join(profile.agentDir,'agent.db');
    const requests:{path:string;auth:string|null}[]=[];
    let auth:AuthStorage|undefined,registry:ModelRegistry|undefined;
    const envKey=withEnv?'fixture-launch-key':undefined;
    const env=withEnv?{OMNIROUTE_BASE_URL:rootUrl,OMNIROUTE_API_KEY:envKey}:{};
    const start=async(settings:Record<string,string|undefined>)=>{
      const current=auth=await AuthStorage.create(saved);
      await current.credentials.reload();
      const models=registry=new ModelRegistry(current,undefined,{ignoreLocalModelConfig:true,fetch:async()=>{throw new Error('Unexpected external request');}});
      models.syncExtensionSources([source]);
      const pi:Pick<ExtensionAPI,'registerCommand'|'on'|'registerProvider'>={
        on(){},registerCommand(){},
        registerProvider(name:string,config:ProviderConfig){
          const runtime=config.apiKey==='OMNIROUTE_API_KEY'?{...config,apiKey:envKey}:config;
          models.registerProvider(name,runtime,source);
        },
      };
      await installOmniRoute(pi as ExtensionAPI,settings,async(input,init)=>{
        const url=new URL(String(input));
        if(url.origin!=='https://gateway.invalid'||init?.method!=='GET')throw new Error('Unexpected network request');
        requests.push({path:url.pathname,auth:new Headers(init.headers).get('authorization')});
        if(url.pathname==='/team/v1/models')return Response.json({data:[{id:'fixture-chat',type:'chat'},
          {id:'fixture/duplex',type:'audio',subtype:'transcription'},{id:'fixture/duplex',type:'audio',subtype:'speech'}]});
        if(url.pathname==='/team/v1/me/sessions')return Response.json({sessions:[],total:0,offset:0,limit:1});
        if(url.pathname==='/team/api/usage/om-usage')return Response.json({allowed:true,personal:{dailyLimitUsd:10,dailySpentUsd:3}});
        return new Response(null,{status:404});
      },undefined,profile);
      return {current,models};
    };
    function close(){registry?.clearSourceRegistrations(source);auth?.close();registry=undefined;auth=undefined;closeModelCache();}
    try {
      await mkdir(profile.agentDir);setAgentDir(profile.agentDir);
      const {current,models}=await start(env);
      const logins=getOAuthProviders().filter(p=>p.id===provider&&p.available&&isLoginListed(p,current.credentials));
      expect(logins.map(p=>p.name)).toEqual(['omniroute']);
      await pickLogin(current);
      expect(requests).toHaveLength(0);
      const answers=withEnv?['yes',key]:[rootUrl,'yes',key];
      const identity=await current.oauth.login(provider,{
        onAuth(){throw new Error('Not an OAuth redirect flow');},onBrowserSession:async()=>{throw new Error('No browser');},
        onPrompt:async prompt=>{const value=answers.shift();if(value===key)expect(prompt.secret).toBe(true);return value??'';},
      });
      expect(identity?.type).toBe('api_key');expect(answers).toHaveLength(0);
      await models.refreshProvider(provider,'online');
      const model=models.find(provider,'fixture-chat');
      expect(model?.baseUrl).toBe(rootUrl);
      expect(await models.getApiKey(model!)).toBe(key);
      expect(JSON.stringify(model)).not.toContain(key);
      const reports=await current.usage.reports({provider});
      expect(reports?.[0].limits[0].amount.remaining).toBe(7);
      expect(requests.every(r=>r.auth===`Bearer ${key}`)).toBe(true);
      expect(requests.some(r=>r.path.endsWith('/me/status'))).toBe(false);
      close();requests.length=0;
      const changed=await start({...env,OMNIROUTE_BASE_URL:'https://other.invalid/v1'});
      await changed.models.refreshRuntimeProviders('online');
      expect(requests).toHaveLength(0);
      expect(changed.models.getProviderWebSearch(provider)).toBeUndefined();
      close();
      const next=await start(env);
      await next.models.refreshRuntimeProviders('online');
      expect(await next.models.getApiKeyForProvider(provider)).toBe(key);
      expect(next.models.find(provider,'fixture/duplex')?.kind).toBe('stt');
      // Speech must wait for primary discovery even when the primary uses
      // the saved login and the companion resolves a launch fallback.
      const speech='omniroute-speech';
      expect(await next.models.getApiKeyForProvider(speech)).toBe(envKey);
      if(withEnv)expect(next.models.find(speech,'fixture/duplex')?.kind).toBe('tts');
      expect(requests.some(r=>r.auth===`Bearer ${key}`)).toBe(true);
      await next.current.credentials.remove(provider);
      expect(await next.models.getApiKeyForProvider(provider)).toBe(envKey);
      requests.length=0;
      await next.models.refreshProvider(provider,'online');
      if(withEnv)expect(requests.some(r=>r.auth===`Bearer ${envKey}`)).toBe(true);
      else expect(requests).toHaveLength(0);
    }finally{close();restore();await rm(root,{recursive:true,force:true});}
  },15000);
}
