import {expect,test} from 'bun:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {AuthStorage,streamSimple,unregisterCustomApis,type Model} from '@oh-my-pi/pi-ai';
import {getProviderHooks,setProviderHooks} from '@oh-my-pi/pi-ai/provider-hooks';
import {setRuntimeProviderRule} from '@oh-my-pi/pi-catalog/compat/cascade';
import {closeModelCache} from '@oh-my-pi/pi-catalog/model-cache';
import type {ExtensionAPI,ProviderConfig} from '@oh-my-pi/pi-coding-agent';
import {ModelRegistry} from '@oh-my-pi/pi-coding-agent/config/model-registry';
import {Settings} from '@oh-my-pi/pi-coding-agent/config/settings';
import {__saveDirsForTests,setAgentDir,VERSION} from '@oh-my-pi/pi-utils';
import {installOmniRoute} from '../src/install.ts';

interface PendingRegistration {
  name:string;
  config:ProviderConfig;
  sourceId:string;
}

const chatRow={id:'gateway-trial-chat',pricing:{input:1,output:2}};
const frame=(obj:unknown)=>`data: ${JSON.stringify(obj)}\n\n`;

async function runProviderTrial(
  registrations:readonly PendingRegistration[],
  settings:Settings,
):Promise<PendingRegistration[]> {
  if(Bun.semver.satisfies(VERSION,'>=19.8.12')) {
    const trialPath='@oh-my-pi/pi-coding-agent/config/provider-trial';
    const mod=await import(trialPath) as {
      usableProviderRegistrations(
        regs:readonly PendingRegistration[],
        settings:Settings,
      ):Promise<PendingRegistration[]>;
    };
    return mod.usableProviderRegistrations(registrations,settings);
  }
  // Fallback for minimum-host CI (19.8.10-19.8.11): reproduce OMP 19.8.12's
  // throwaway ModelRegistry + dropRegistrations() sequence.
  const storage=await AuthStorage.create(':memory:');
  try {
    const tryBatch=async(batch:readonly PendingRegistration[])=>{
      try {
        const trial=new ModelRegistry(storage,undefined,{
          ignoreLocalModelConfig:true,settings,
          fetch:()=>Promise.reject(new Error('no requests in a trial')),
        });
        for(const {name,config,sourceId} of batch)trial.registerProvider(name,config,sourceId);
        await trial.refresh('offline');
        trial.getAll('all');
      } finally {
        for(const {name,sourceId} of batch) {
          unregisterCustomApis(sourceId);
          setProviderHooks(name,undefined);
          setRuntimeProviderRule(name,undefined);
          storage.keys.removeConfig(name);
          storage.usage.removeProvider(name);
          storage.credentials.removeSource(name);
        }
      }
    };
    try {
      await tryBatch(registrations);
      return [...registrations];
    } catch {
      const usable:PendingRegistration[]=[];
      for(const candidate of registrations) {
        try {
          await tryBatch([...usable,candidate]);
          usable.push(candidate);
        } catch {/* Skip broken sibling provider, matching provider-trial.ts. */}
      }
      return usable;
    }
  } finally {
    storage.close();
  }
}

async function prepareCliRegistrations(
  sourceId:string,
  env:Record<string,string>,
  discover:typeof fetch=async()=>Response.json({data:[chatRow]}),
  profile?:Parameters<typeof installOmniRoute>[4],
):Promise<PendingRegistration[]> {
  const pending:PendingRegistration[]=[];
  const pi={
    on(){},
    registerCommand(){},
    registerProvider(name:string,config:ProviderConfig){
      pending.push({name,config,sourceId});
    },
    setModel:async()=>true,
  };
  await installOmniRoute(pi as unknown as ExtensionAPI,{
    OMNIROUTE_BASE_URL:'http://127.0.0.1:20128/v1',
    OMNIROUTE_API_KEY:'fixture-key',
    OMNIROUTE_NO_LOG:'true',
    OMNIROUTE_INSPECT_REQUESTS:'true',
    OMNIROUTE_TIMEOUT_MS:'1000',
    ...env,
  },discover,undefined,profile);
  return pending;
}

async function dispatchChat(target:Model):Promise<Headers> {
  let sent!:Headers;
  const events=streamSimple(target,{messages:[{role:'user',content:'Hello',timestamp:1}]},{
    apiKey:'fixture-key',
    signal:AbortSignal.timeout(2500),
    fetch:async(_url,init)=>{
      sent=new Headers(init?.headers);
      return new Response(
        frame({id:'r1',object:'chat.completion.chunk',choices:[{index:0,delta:{content:'ok'},finish_reason:'stop'}],
          usage:{prompt_tokens:4,completion_tokens:2,total_tokens:6}})+'data: [DONE]\n\n',
        {headers:{'content-type':'text/event-stream'}},
      );
    },
  });
  for await(const _ of events){}
  const result=await events.result();
  expect(result.stopReason).toBe('stop');
  return sent;
}

test('auth-gateway serve provider trial + replay keeps CliOwner active for discovery and dispatch',async()=>{
  const root=await mkdtemp(join(tmpdir(),'omp-auth-gateway-trial-'));
  const restoreDirs=__saveDirsForTests();
  const sourceId=join(root,'index.ts');
  let auth:AuthStorage|undefined;
  let registry:ModelRegistry|undefined;
  try {
    setAgentDir(root);
    const settings=Settings.isolated();
    auth=await AuthStorage.create(join(root,'auth.db'));
    auth.keys.setResolver(async()=>'fixture-key');
    registry=new ModelRegistry(auth,undefined,{
      ignoreLocalModelConfig:true,settings,
      fetch:async()=>{throw new Error('Unexpected registry network request');},
    });
    const pending=await prepareCliRegistrations(sourceId,{});
    const primary=pending.find(item=>item.name==='omniroute' && item.config.fetchDynamicModels);
    expect(primary).toBeDefined();

    // 1. Run OMP 19.8.12's throwaway provider trial (usableProviderRegistrations -> dropRegistrations).
    const usable=await runProviderTrial(pending,settings);
    expect(usable.length).toBe(pending.length);
    // While dropped between trial and live registration, hooks are cleared and discovery refuses.
    expect(getProviderHooks('omniroute')).toBeUndefined();
    await expect(primary!.config.fetchDynamicModels!('fixture-key')).rejects.toThrow(/no longer active/i);

    // 2. Replay the exact same pending registrations onto the live gateway ModelRegistry.
    registry.syncExtensionSources([sourceId]);
    registry.clearSourceRegistrations(sourceId);
    for(const {name,config,sourceId:src} of usable) {
      registry.registerProvider(name,{...config,...(config.apiKey?{apiKey:'fixture-key'}:{})},src);
    }
    expect(getProviderHooks('omniroute')?.stream).toBeDefined();

    // 3. Subsequent rebuildCatalog() / refreshRuntimeProviders('online') and chat dispatch must succeed.
    await registry.refreshRuntimeProviders('online');
    const discovered=registry.find('omniroute',chatRow.id);
    expect(discovered?.api).toBe('openai-completions');
    const headers=await dispatchChat(discovered!);
    expect(headers.get('x-omniroute-no-log')).toBe('true');
    expect(headers.get('x-omniroute-session-id')).toMatch(/^omp-[a-f0-9]{32}$/);

    // 4. Legitimate source clear still detaches CliOwner cleanly.
    registry.clearSourceRegistrations(sourceId);
    expect(getProviderHooks('omniroute')).toBeUndefined();
    await expect(primary!.config.fetchDynamicModels!('fixture-key')).rejects.toThrow(/no longer active/i);
  } finally {
    registry?.clearSourceRegistrations(sourceId);
    auth?.close();
    closeModelCache();
    restoreDirs();
    await rm(root,{recursive:true,force:true});
  }
},15000);

test('multi-trial fallback after a broken sibling provider keeps CliOwner live on replay',async()=>{
  const root=await mkdtemp(join(tmpdir(),'omp-auth-gateway-trial-fallback-'));
  const restoreDirs=__saveDirsForTests();
  const sourceId=join(root,'index.ts');
  let auth:AuthStorage|undefined;
  let registry:ModelRegistry|undefined;
  try {
    setAgentDir(root);
    const settings=Settings.isolated();
    auth=await AuthStorage.create(join(root,'auth.db'));
    auth.keys.setResolver(async()=>'fixture-key');
    registry=new ModelRegistry(auth,undefined,{
      ignoreLocalModelConfig:true,settings,
      fetch:async()=>{throw new Error('Unexpected registry network request');},
    });
    const pending=await prepareCliRegistrations(sourceId,{});
    // A broken sibling forces usableProviderRegistrations() to retry one-by-one,
    // installing and dropping omniroute's CliOwner multiple times before live replay.
    const broken:PendingRegistration={
      name:'broken-sibling',
      sourceId:join(root,'broken.ts'),
      config:{streamSimple:()=>{throw new Error('never called');}},
    };
    const usable=await runProviderTrial([...pending,broken],settings);
    expect(usable.map(item=>item.name)).not.toContain('broken-sibling');
    expect(usable.length).toBe(pending.length);

    for(const {name,config,sourceId:src} of usable) {
      registry.registerProvider(name,{...config,...(config.apiKey?{apiKey:'fixture-key'}:{})},src);
    }
    await registry.refreshRuntimeProviders('online');
    const discovered=registry.find('omniroute',chatRow.id);
    expect(discovered?.api).toBe('openai-completions');
    const headers=await dispatchChat(discovered!);
    expect(headers.get('x-omniroute-no-log')).toBe('true');
  } finally {
    registry?.clearSourceRegistrations(sourceId);
    auth?.close();
    closeModelCache();
    restoreDirs();
    await rm(root,{recursive:true,force:true});
  }
},15000);

test('provider trial with env-first login (separate oauth + primary entries) keeps CliOwner live on replay',async()=>{
  const root=await mkdtemp(join(tmpdir(),'omp-auth-gateway-trial-oauth-'));
  const restoreDirs=__saveDirsForTests();
  const sourceId=join(root,'index.ts');
  let auth:AuthStorage|undefined;
  let registry:ModelRegistry|undefined;
  try {
    setAgentDir(root);
    const settings=Settings.isolated();
    auth=await AuthStorage.create(join(root,'auth.db'));
    auth.keys.setResolver(async()=>'fixture-key');
    registry=new ModelRegistry(auth,undefined,{
      ignoreLocalModelConfig:true,settings,
      fetch:async()=>{throw new Error('Unexpected registry network request');},
    });
    const pending=await prepareCliRegistrations(sourceId,{},undefined,{
      agentDir:root,profilesDir:join(root,'profiles'),name:'test',broker:false,
    });
    expect(pending.filter(item=>item.name==='omniroute').length).toBeGreaterThanOrEqual(3);
    const usable=await runProviderTrial(pending,settings);
    expect(usable.length).toBe(pending.length);
    expect(getProviderHooks('omniroute')).toBeUndefined();

    for(const {name,config,sourceId:src} of usable) {
      registry.registerProvider(name,{...config,...(config.apiKey?{apiKey:'fixture-key'}:{})},src);
    }
    await registry.refreshRuntimeProviders('online');
    const discovered=registry.find('omniroute',chatRow.id);
    expect(discovered?.api).toBe('openai-completions');
    const headers=await dispatchChat(discovered!);
    expect(headers.get('x-omniroute-no-log')).toBe('true');

    // Explicit unregisterProvider still detaches the reactivated CliOwner without resurrecting hooks.
    registry.unregisterProvider('omniroute');
    expect(getProviderHooks('omniroute')).toBeUndefined();
    const primary=pending.find(item=>item.name==='omniroute' && item.config.fetchDynamicModels);
    await expect(primary!.config.fetchDynamicModels!('fixture-key')).rejects.toThrow(/no longer active/i);
  } finally {
    registry?.clearSourceRegistrations(sourceId);
    auth?.close();
    closeModelCache();
    restoreDirs();
    await rm(root,{recursive:true,force:true});
  }
},15000);

test('reactivated CliOwner after provider trial still survives a later distinct source takeover and clear',async()=>{
  const root=await mkdtemp(join(tmpdir(),'omp-auth-gateway-trial-handoff-'));
  const restoreDirs=__saveDirsForTests();
  const sourceA=join(root,'a','index.ts');
  const sourceB=join(root,'b','index.ts');
  let auth:AuthStorage|undefined;
  let registryA:ModelRegistry|undefined;
  let registryB:ModelRegistry|undefined;
  try {
    setAgentDir(root);
    const settings=Settings.isolated();
    auth=await AuthStorage.create(join(root,'auth.db'));
    auth.keys.setResolver(async()=>'fixture-key');
    registryA=new ModelRegistry(auth,undefined,{
      ignoreLocalModelConfig:true,settings,
      fetch:async()=>{throw new Error('Unexpected registry A network request');},
    });
    registryB=new ModelRegistry(auth,undefined,{
      ignoreLocalModelConfig:true,settings,
      fetch:async()=>{throw new Error('Unexpected registry B network request');},
    });

    // Trial and replay gateway A.
    const pendingA=await prepareCliRegistrations(sourceA,{OMNIROUTE_BASE_URL:'http://127.0.0.1:20128/v1',OMNIROUTE_NO_LOG:'true'});
    const usableA=await runProviderTrial(pendingA,settings);
    for(const {name,config,sourceId:src} of usableA) {
      registryA.registerProvider(name,{...config,...(config.apiKey?{apiKey:'fixture-key'}:{})},src);
    }
    await registryA.refreshRuntimeProviders('online');
    const modelA=registryA.find('omniroute',chatRow.id)!;
    expect(modelA.api).toBe('openai-completions');

    // A second distinct CLI B registers, dispatches with its own settings, and then clears its source.
    const pendingB=await prepareCliRegistrations(sourceB,{OMNIROUTE_BASE_URL:'http://127.0.0.1:20129/v1',OMNIROUTE_NO_LOG:'false'});
    for(const {name,config,sourceId:src} of pendingB) {
      registryB.registerProvider(name,{...config,...(config.apiKey?{apiKey:'fixture-key'}:{})},src);
    }
    await registryB.refreshRuntimeProviders('online');
    const modelB=registryB.find('omniroute',chatRow.id)!;
    expect((await dispatchChat(modelB)).get('x-omniroute-no-log')).toBeNull();
    expect((await dispatchChat(modelA)).get('x-omniroute-no-log')).toBe('true');

    // Clearing B restores reactivated A cleanly; clearing A removes hooks cleanly.
    registryB.clearSourceRegistrations(sourceB);
    expect(getProviderHooks('omniroute')?.stream).toBeDefined();
    expect((await dispatchChat(modelA)).get('x-omniroute-no-log')).toBe('true');
    registryA.clearSourceRegistrations(sourceA);
    expect(getProviderHooks('omniroute')).toBeUndefined();
  } finally {
    registryB?.clearSourceRegistrations(sourceB);
    registryA?.clearSourceRegistrations(sourceA);
    auth?.close();
    closeModelCache();
    restoreDirs();
    await rm(root,{recursive:true,force:true});
  }
},15000);
