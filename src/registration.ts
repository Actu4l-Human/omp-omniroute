/// <reference lib="es2024.promise" />
import {AsyncLocalStorage} from 'node:async_hooks';
import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import type {getCustomApi as readCustomApi,Model} from '@oh-my-pi/pi-ai';
import type * as hookSdk from '@oh-my-pi/pi-ai/provider-hooks';
import type * as cascadeSdk from '@oh-my-pi/pi-catalog/compat/cascade';
import type {ExtensionAPI,ExtensionContext,ProviderConfig} from '@oh-my-pi/pi-coding-agent';
import {PROVIDER,fetchCatalog,mapCatalog,usesChatAdapter,type Catalog,type Config} from './catalog.ts';
import type {DoctorCheck} from './doctor.ts';
import {classifyGatewayError,GatewayError,type GatewayFailure} from './gateway.ts';
import {RequestHistory,type RequestInspection} from './history.ts';
import {loadOverrides} from './overrides.ts';
import {clearCliConflicts,CliOwner,cliOwners,sharedOwners,type CliHook} from './registration-owners.ts';
import {providerDisabled,readDisabledProviders,refreshProvider,rememberDiscovery,settingsWarning} from './registry-guard.ts';
import {activeRoutes,imageGateway,nativeRow,resetWireSession,routeSession,SessionRoutes,type ImageHook,type NativeHook,type RouteOptions,type Session} from './session-routing.ts';
import {createUsageProvider} from './usage.ts';
import {webSearchConfig} from './web-search.ts';

interface ProviderState {
  config:Config;
  controlRevision:number;
  catalog:Catalog;
  discoveryAttempts:number;
  discoveryGeneration:number;
  discoveryFloor:number;
  settingsUnreadable?:boolean;
  speechRefreshFailed?:boolean;
  discoveryPending?:{
    rows:Promise<Catalog['models']>;
    supersede?:()=>void;
    handoff(winner:Promise<Catalog['models']>):void;
    controller:AbortController;
  };
  speech?:Catalog['models'];
  lastGood:boolean;
  lastSuccess?:number;
  lastError?:string;
  lastFailure?:GatewayFailure;
  routes:SessionRoutes;
  history:RequestHistory;
}

interface SpeechProjection {
  fromPicker?:()=>Catalog['models'];
  rows?:Catalog['models'];
}

// Registry refreshes can overlap, including during async key resolution. Only
// the callback in this refresh's async chain can claim its generation.
const discoveryScope=sharedOwners('discovery',()=>new AsyncLocalStorage<{
  owner:ProviderState;
  generation:number;
  supersede?:()=>void;
  speech?:SpeechProjection;
}>());

// Release the old lifecycle caller on supersession. Its OMP manager still
// needs to land the winner, not the cache it captured before starting.
export async function refreshPrimary(owner:ProviderState,registry:ExtensionContext['modelRegistry']) {
  const {promise,resolve,reject}=Promise.withResolvers<boolean>();
  const pass={owner,generation:owner.discoveryGeneration,supersede:()=>resolve(false)};
  discoveryScope.run(pass,refreshProvider,registry,PROVIDER).then(resolve,reject);
  const accepted=await promise;
  return {generation:pass.generation,accepted};
}

// An ok/empty host result can belong to a configured manager with the same ID.
// Only this refresh's callback can confirm that our projection was accepted.
export async function refreshSpeech(owner:ProviderState,registry:ExtensionContext['modelRegistry'],id:string,
  fromPicker?:SpeechProjection['fromPicker']):Promise<boolean> {
  const generation=owner.discoveryGeneration;
  const speech:SpeechProjection={fromPicker};
  const accepted=await discoveryScope.run({owner,generation,speech},refreshProvider,registry,id);
  if(!accepted || !speech.rows || generation!==owner.discoveryGeneration || !registry.hasProvider(id))return false;
  owner.speech=speech.rows;
  return true;
}

function speechRows({models,speechTwins}:Catalog):Catalog['models'] {
  return speechTwins?models.filter(row=>row.kind==='tts' && speechTwins.has(row.id)):[];
}

export interface Registration {
  readonly state:ProviderState;
  readonly speechProvider?:string;
  readonly inspection:RequestInspection;
  doctorChecks?:DoctorCheck[];
  attach(ctx:ExtensionContext):void;
  detach(nextRegistry?:ExtensionContext['modelRegistry']):void;
  invalidateDiscovery():void;
  wireSessionId(ctx:ExtensionContext):string|undefined;
  resetWireSession():void;
  compacting(id?:string):void;
  foreground(active:boolean):void;
  /** True when replacing the registration cleared OMP's in-memory roster. */
  syncModels(ctx:ExtensionContext,beforeTurn?:boolean):boolean;
  readiness(ctx:ExtensionContext):boolean;
  ownsSource(ctx:ExtensionContext):boolean;
}

// Task children bind fresh extension instances, replacing both the discovery
// callback and the wire hook. Their registry, not the most recent factory, owns
// the live controls and catalog. A /tan clone may never emit session_start.
type Adapter=NonNullable<ProviderConfig['streamSimple']>;
type Transport='native'|'scoped';
const {registries,adapters,hooks,installedHooks,subscribed}=sharedOwners('registries',()=>({
  registries:new WeakMap<ExtensionContext['modelRegistry'],ProviderState>(),
  // Distinct scoped and paired adapters identify a drained registration.
  adapters:new WeakMap<Adapter,Transport>(),
  hooks:new WeakSet<NativeHook>(),
  installedHooks:new WeakMap<NativeHook,object>(),
  subscribed:new WeakSet<object>(),
}));

// A cached legacy chat uses only the scoped adapter, but its image hook
// still identifies this installation when another registry clears the table.
const imageInstalls=sharedOwners('image-installs',()=>new WeakMap<ImageHook,NativeHook>());

function invalidate(owner:ProviderState):void {
  owner.discoveryFloor=++owner.discoveryGeneration;
  const pending=owner.discoveryPending;
  owner.discoveryPending=undefined;
  pending?.controller.abort();
}

function nativeSurvivor(retiring?:SessionRoutes,table=retiring?.guard.witnessedHook):Session|undefined {
  for(const routes of activeRoutes()) {
    if(routes.guard.witnessedHook!==table || !retiring && !routes.guard.ownsWebSearch)continue;
    if(routes===retiring || !routes.guard.canRestore())continue;
    // Even an empty runtime roster can have a retained native row in flight.
    if(!routes.hasChat(nativeRow) && routes.hasChat(legacy))continue;
    for(const survivor of routes.sessions)if(survivor.ensureNative)return survivor;
  }
}

function refuseUnownedChat():never {
  throw new Error('OmniRoute cannot verify native chat ownership; refusing dispatch.');
}

async function refuseUnownedImage():Promise<never> {
  throw new Error('OmniRoute cannot verify the image source; refusing dispatch.');
}

// OMP clears the shared hook and the retiring registry's web callback before
// notifying rule listeners. Mirror batches arrive too late for a request that
// has already acquired its provider slot. This listener outlives all sessions.
function watchNativeClear(table:typeof hookSdk,cascade:typeof cascadeSdk,getCustomApi:typeof readCustomApi):void {
  const read=table.getProviderHooks;
  if(subscribed.has(read))return;
  subscribed.add(read);
  // A fresh registry drains by source *path*, deleting another registry's
  // alias without retiring its provider. Witness that transition only between
  // our own native installs in this hook table, never on a normal source clear.
  const sources=new Map<string,{alias:string;owner:WeakRef<CliOwner>}>();
  let installs=0,overlapping=false;
  function installed(stream:NativeHook,native:boolean):void {
    if(!hooks.has(stream) || installedHooks.get(stream)===read)return;
    installedHooks.set(stream,read);
    for(const owner of cliOwners()) {
      const hook=owner.hook;
      if(hook?.table!==read || hook.stream!==stream || !hook.registered())continue;
      const source=getCustomApi(hook.alias)?.sourceId;
      if(!source)return;
      // The installed stream also guards native rows from unseen SDK caches.
      if(native)owner.hasNative=true;
      // Even an idle installation can clear another's hook. Count distinct
      // drains, not paths or restorations of a previously witnessed stream.
      if(++installs===1)owner.startAlone();
      const previous=sources.get(source);
      // A live CLI can be serving images from a cache invisible to the factory.
      if(overlapping || previous && !getCustomApi(previous.alias) && previous.owner.deref()?.active) {
        // After the collision, a clear cannot tell us *which* registry left.
        overlapping=true;
        sources.clear();
        // Another same-path drain may replace this alias before any clear.
        // Its cache need not contain the displaced registry's warm rows.
        for(const candidate of cliOwners()) {
          const prior=candidate.hook;
          if(prior?.table===read && installedHooks.get(prior.stream)===read && !prior.registered())candidate.displace();
        }
      } else sources.set(source,{alias:hook.alias,owner:new WeakRef(owner)});
      return;
    }
  }
  let restoring=false;
  cascade.onCascadeRulesChange(()=>{
    if(restoring)return;
    const current=read(PROVIDER);
    if(current) {
      const stream=(current.generateImage && imageInstalls.get(current.generateImage))??current.stream;
      if(stream)installed(stream,current.stream===stream);
      return;
    }
    if(installs) {
      installs--;
      const before=sources.size;
      for(const [source,{alias}] of sources)if(!getCustomApi(alias))sources.delete(source);
      // unregisterProvider leaves aliases behind. Without a disappearing
      // source we cannot tell which CLI retired, even on the next drain.
      if(!installs || sources.size===before) {
        for(const owner of cliOwners()) {
          const hook=owner.hook;
          if(hook?.table!==read || installedHooks.get(hook.stream)!==read)continue;
          if(installs)owner.displace();
          else owner.detach();
        }
        if(!installs)clearCliConflicts(read);
        sources.clear();
        overlapping=installs>0;
      }
    }
    restoring=true;
    try {
      const survivor=nativeSurvivor(undefined,read);
      if(survivor?.ensureNative?.(true) || read(PROVIDER))return;
      let imageOnly:ImageHook|undefined;
      for(const routes of activeRoutes()) {
        if(routes.guard.witnessedHook===read && routes.guard.ownsWebSearch && routes.guard.canRestore() && routes.image) {
          imageOnly=routes.image;
          break;
        }
      }
      if(!installs && !imageOnly)return;
      // A one-shot CLI never drains pi.registerProvider again. Its unique
      // custom API disappears *before* this notification on source clear.
      // Restore only a witnessed native hook with that alias still installed.
      for(const owner of cliOwners()) {
        const hook=owner.hook;
        if(hook?.table!==read || installedHooks.get(hook.stream)!==read || !hook.registered())continue;
        if(!owner.hasNative) {
          imageOnly??=hook.generateImage;
          continue;
        }
        table.setProviderHooks(PROVIDER,{stream:hook.stream,generateImage:hook.generateImage});
        // Re-arm synchronous notification for further overlapping removals.
        cascade.setRuntimeProviderRule(PROVIDER,hook.rules);
        return;
      }
      if(overlapping) {
        // Never dispatch through a displaced owner. An empty rule observes
        // the next removal without restoring any source or web capability.
        table.setProviderHooks(PROVIDER,{stream:refuseUnownedChat,generateImage:imageOnly??refuseUnownedImage});
        cascade.setRuntimeProviderRule(PROVIDER,{});
      } else if(imageOnly) {
        table.setProviderHooks(PROVIDER,{generateImage:imageOnly});
        cascade.setRuntimeProviderRule(PROVIDER,{});
      } else {
        installs=0;
        sources.clear();
      }
    } finally {restoring=false;}
  });
}

function optionalSdkModule(error:unknown):undefined {
  if((error as NodeJS.ErrnoException)?.code!=='ERR_MODULE_NOT_FOUND')throw error;
}

function legacy(model:Model|undefined):boolean {
  return model?.provider===PROVIDER && model.api==='omniroute-chat';
}

function nativeRequired(table?:object):boolean {
  for(const routes of activeRoutes())if(routes.guard.witnessedHook===table && routes.hasChat(nativeRow))return true;
  for(const owner of cliOwners())if(owner.hasNative && owner.hook?.table===table && owner.hook?.registered())return true;
  return false;
}

export async function registerOmniRouteProvider(pi:ExtensionAPI,config:Config,fetchImpl:typeof fetch,
  env:Record<string,string|undefined>,adapter?:ProviderConfig['streamSimple']):Promise<Registration> {
  let pair:ProviderConfig|undefined;
  let transport:Transport='scoped';
  let readAdapter:(()=>Adapter|undefined)|undefined;
  let witnessed=false;
  let readHook:(()=>NativeHook|undefined)|undefined;
  let hookTable:typeof hookSdk|undefined;
  let cliHook:CliHook|undefined;
  let witnessedHook=false;
  let lateRegistration=false;
  let cli:CliOwner|undefined;
  let cached:readonly Model[]|undefined;
  const speechProvider=adapter?undefined:'omniroute-speech';
  let cachedSpeech:(()=>readonly Model[]|undefined)|undefined;
  let liveSource=()=>true;
  function initialState():ProviderState {
    return {config,controlRevision:0,catalog:mapCatalog({data:[]},config),discoveryAttempts:0,
      discoveryGeneration:0,discoveryFloor:0,lastGood:false,
      routes:new SessionRoutes(config.baseUrl),history:new RequestHistory()};
  }
  let state=initialState();
  let registry:ExtensionContext['modelRegistry']|undefined;
  function newSession(ctx?:ExtensionContext):Session {
    const transcript=ctx?.sessionManager?.getSessionId?.() || undefined;
    const id=transcript??randomUUID();
    const inheritedKey=ctx?.sessionManager?.getHeader?.()?.providerPromptCacheKey;
    const agent=ctx?.agent?.kind??'main';
    return {id,inheritedKey,synthetic:!transcript,agent,selected:ctx?.models.current,inspection:state.history.bind(id,agent)};
  }
  let session=newSession();
  let createStream:((target:Session,owner:ProviderState)=>Session['stream'])|undefined;

  // OMP keys rows by provider + id. Move only exact speech twins to the
  // companion, preserving both wire IDs and primary transcription.
  function primaryRows({models,speechTwins}:Catalog) {
    return speechProvider && speechTwins?models.filter(row=>row.kind!=='tts' || !speechTwins.has(row.id)):models;
  }
  const retired=()=>new GatewayError('OmniRoute discovery is no longer active','cancelled');
  function discoveryOwner():ProviderState {
    // Prepared extensions can replace an attached registry's managers before
    // session_start. Only its exact per-registration web callback identifies
    // the host; neither the endpoint nor the global stream hook does.
    if(!registry && session.inspection.binding && registration.webSearch) {
      for(const routes of activeRoutes()) {
        const host=routes.registry;
        if(!host || host.getProviderWebSearch?.(PROVIDER)!==registration.webSearch)continue;
        const owner=registries.get(host);
        if(owner?.routes!==routes)continue;
        registry=host;
        state=owner;
        cli?.detach();
        cli=undefined;
        break;
      }
    }
    return state;
  }
  function liveDiscovery(owner:ProviderState):boolean {
    return owner===state && (registry?owner.routes.guard.owns(registration.fetchDynamicModels!):!!session.inspection.binding && liveSource());
  }
  function discoveryRefusal(owner:ProviderState):GatewayError|undefined {
    if(!registry)return;
    const disabled=readDisabledProviders(registry);
    owner.settingsUnreadable=disabled===undefined;
    if(!disabled)return new GatewayError(settingsWarning,'cancelled');
    if(disabled.includes(PROVIDER))return retired();
  }
  const registration:ProviderConfig={
    baseUrl:config.baseUrl,apiKey:'OMNIROUTE_API_KEY',authHeader:true,usage:createUsageProvider(config,fetchImpl,env.OMNIROUTE_API_KEY),
    api:'omniroute-chat',streamSimple:adapter,
    ...webSearchConfig(config,fetchImpl,env.OMNIROUTE_API_KEY),
    fetchDynamicModels(key) {
      const owner=discoveryOwner();
      const pass=discoveryScope.getStore();
      if(!liveDiscovery(owner) || pass && (pass.owner!==owner || pass.generation<owner.discoveryFloor || pass.speech)) {
        return Promise.reject(retired());
      }
      const refusal=discoveryRefusal(owner);
      if(refusal)return Promise.reject(refusal);
      // The picker can also win while the lifecycle manager is resolving auth.
      if(pass && pass.generation!==owner.discoveryGeneration) {
        pass.supersede?.();
        return owner.discoveryPending?.rows??(owner.lastError?Promise.reject(retired()):Promise.resolve(primaryRows(owner.catalog)));
      }
      const pending=owner.discoveryPending;
      const generation=++owner.discoveryGeneration;
      if(pass)pass.generation=generation;
      const current=()=>owner.discoveryGeneration===generation && liveDiscovery(owner);
      // OMP's 15s clock includes override I/O and does not cancel the fetcher.
      const deadline=performance.now()+14_500;
      const previous=registry?.getProviderDiscoveryState?.(PROVIDER);
      const remaining=()=>{
        if(!current())throw retired();
        const blocked=discoveryRefusal(owner);
        if(blocked)throw blocked;
        const host=registry?.getProviderDiscoveryState?.(PROVIDER);
        const ms=Math.floor(deadline-performance.now());
        // A superseded manager can time out on its own, earlier deadline.
        if(ms<=0 || !pending && host && host!==previous && (host.stale || host.error || host.status==='unavailable' || host.status==='unauthenticated')) {
          throw new GatewayError('OmniRoute discovery expired before publication','timeout');
        }
        return ms;
      };
      owner.discoveryAttempts++;
      const controller=new AbortController();
      const {promise,resolve,reject}=Promise.withResolvers<Catalog['models']>();
      const work=(async()=>{
        const overrides=await loadOverrides(owner.config.overridesFile);
        const budget=remaining();
        const settings=owner.config;
        const payload=await fetchCatalog(budget<settings.timeoutMs?{...settings,timeoutMs:budget}:settings,key,fetchImpl,
          env.OMNIROUTE_API_KEY,controller.signal,remaining);
        remaining();
        // Never publish native rows before the hook is active. A one-shot
        // CLI may queue a late registration without ever draining it.
        const nativeChat=!!pair && (currentTransport()==='native' || resumeNative());
        const catalog=mapCatalog(payload,owner.config,overrides,nativeChat);
        if(pair && !nativeChat && !usesChatAdapter(owner.config)) {
          // Even with observation and controls off, keep the redirect guard.
          for(const row of catalog.models)if(row.kind==='chat')row.api='omniroute-chat';
        }
        remaining();
        const primary=primaryRows(catalog);
        remaining();
        // F5 restores the other providers from their warm caches. Update a
        // changed projection before that restore, without another catalog GET.
        // Lifecycle refreshes instead project after OMP accepts the primary.
        if(!pass && !payload.lastGood && speechProvider && registry?.hasProvider?.(speechProvider) && !providerDisabled(registry,speechProvider)) {
          const next=speechRows(catalog);
          if(owner.speechRefreshFailed || !isDeepStrictEqual(next,owner.speech)) {
            const accepted=await refreshSpeech(owner,registry,speechProvider,()=>{remaining();return next;});
            remaining();
            // Keep the primary result even if OMP must restore cached speech.
            owner.speechRefreshFailed=!accepted;
          }
        }
        cli?.remember(primary);
        owner.catalog=catalog;
        owner.lastGood=payload.lastGood===true;
        if(!owner.lastGood)owner.lastSuccess=Date.now();
        owner.lastError=undefined;owner.lastFailure=undefined;
        return primary;
      })().catch((error:unknown)=>{
        if(current() && !(error instanceof GatewayError && error.code==='cancelled')) {
          owner.lastError=error instanceof Error?error.message:'OmniRoute discovery failed';
          owner.lastFailure=classifyGatewayError(error);
        }
        // Throw rather than return []: OMP retains its last successful catalog.
        throw error;
      }).finally(()=>{
        if(owner.discoveryPending?.rows===promise)owner.discoveryPending=undefined;
      });
      // Adopt the next manager's exact result as soon as it takes ownership,
      // even if this GET hangs, rejects, or completes before the winner.
      owner.discoveryPending={rows:promise,controller,supersede:pass?.supersede,handoff(winner){
        resolve(winner);
        pass?.supersede?.();
        controller.abort();
      }};
      work.then(resolve,reject);
      pending?.handoff(promise);
      return promise;
    },
  };

  function childSession(id:string,owner:ProviderState,inheritedKey?:string):Session {
    const child:Session={id,wireId:id,inheritedKey,synthetic:false,agent:'sub',inspection:owner.history.bind(id,'sub')};
    child.stream=createStream!(child,owner);
    return child;
  }
  function route(model:Model,options?:RouteOptions) {
    const target=routeSession(model,options,state.routes);
    return (typeof target==='string'?childSession(target,state):target).stream!;
  }
  function routedStream():Adapter {
    return (model,context,options)=>route(model,options)(model,context,options);
  }
  if(!adapter) {
    // Node lifecycle fixtures inject an adapter and cannot load OMP's Bun SDK.
    const {createOmniRouteStream}=await import('./reported-cost.ts');
    const {VERSION}=await import('@oh-my-pi/pi-coding-agent');
    const [major,minor,patch]=VERSION.split('.').map(Number);
    const nativeChat=major>19 || major===19 && (minor>4 || minor===4 && patch>=4);
    const builtins=nativeChat?await import('@oh-my-pi/pi-ai/providers/register-builtins'):undefined;
    // Bind at dispatch: a retired session ignores late stream completions.
    createStream=(target,owner)=>createOmniRouteStream({
      getSettings:()=>owner.config,
      getSessionId:()=>target.wireId??(target.synthetic?target.id:undefined),
      getInheritedPromptCacheKey:()=>target.inheritedKey,
      getSecrets:()=>[target.id,target.wireId??'',env.OMNIROUTE_API_KEY??''],
      onRequest:target.inspection.record,
    },builtins);
    session.stream=createStream(session,state);
    registration.streamSimple=routedStream();
    if(nativeChat) {
      const streamSimple=routedStream();
      adapters.set(registration.streamSimple,'scoped').set(streamSimple,'native');
      // The image delegate, like the chat adapter, requires OMP's Bun SDK.
      const {generateOmniRouteImage}=await import('./images.ts');
      const generateImage:ImageHook=async(model,request,options)=>
        generateOmniRouteImage(imageGateway(model,state.routes,cli),model,request,options);
      registration.generateImage=generateImage;
      pair={api:'omniroute-chat',streamSimple,generateImage,
        stream:(model,context,options)=>route(model,options).native!(model,context,options)};
      hooks.add(pair.stream!);
      imageInstalls.set(generateImage,pair.stream!);
      transport='native';
      // A hook makes OMP map simple options before dispatch, which fails for
      // a cached custom API. One-shot commands never emit session_start.
      if(major>19 || major===19 && (minor>5 || minor===5 && patch>=1)) {
        const {getCustomApi}=await import('@oh-my-pi/pi-ai');
        readAdapter=()=>getCustomApi('omniroute-chat')?.streamSimple;
        // Standalone hosts may omit SDK subpaths; package CLIs can also
        // expose a separate, unrelated SDK hook table.
        const table=await import('@oh-my-pi/pi-ai/provider-hooks').catch(optionalSdkModule);
        if(table) {
          hookTable=table;
          readHook=()=>table.getProviderHooks(PROVIDER)?.stream;
          const cascade=await import('@oh-my-pi/pi-catalog/compat/cascade').catch(optionalSdkModule);
          if(typeof cascade?.onCascadeRulesChange==='function') {
            watchNativeClear(table,cascade,getCustomApi);
            // Both factories may finish before either drains. Witness even an
            // offline native install without enabling a search backend.
            registration.rules??={};
          }
        }
        const {readModelCache}=await import('@oh-my-pi/pi-catalog/model-cache');
        cached=readModelCache(PROVIDER,0,Date.now)?.models;
        if(speechProvider)cachedSpeech=()=>readModelCache(speechProvider,0,Date.now)?.models;
        if(cached?.some(legacy) && !cached.some(nativeRow) && !nativeRequired(table?.getProviderHooks))transport='scoped';
        // session_start never runs for the model CLI. A source-scoped API
        // survives another factory replacing the common hook, but OMP removes
        // it on source clear. It uses the real adapter and never touches rows
        // or headers, including rows serialized in the shared model cache.
        const alias=`omniroute-chat-${randomUUID()}`;
        pi.registerProvider(PROVIDER,{api:alias,streamSimple:registration.streamSimple});
        const registered=()=>getCustomApi(alias)?.streamSimple===registration.streamSimple;
        if(table && registration.rules)cliHook={table:table.getProviderHooks,alias,stream:pair.stream!,generateImage,registered,rules:registration.rules};
        let observed=false;
        liveSource=()=>{
          if(cli && !cli.active)return false;
          if(registered())observed=true;
          else if(observed || readAdapter?.() || cliHook && installedHooks.has(cliHook.stream))return false;
          return true;
        };
      }
    }
  }
  rememberDiscovery(registration.fetchDynamicModels!,registration.webSearch!,pi,cliHook);
  if(session.stream)cli=new CliOwner(session,config.baseUrl,liveSource,cached,cliHook);
  // The models CLI drains factory registrations just once. Give the projection
  // its own OMP cache, but never start discovery from it: the primary manager
  // may have a cache hit or be shadowed by models.yml.
  if(speechProvider)pi.registerProvider(speechProvider,{
    baseUrl:registration.baseUrl,apiKey:registration.apiKey,authHeader:true,api:'openai-speech',
    async fetchDynamicModels() {
      const owner=discoveryOwner(),binding=session;
      // A nested picker projection must not await its own primary callback.
      const pass=discoveryScope.getStore();
      if(pass?.speech) {
        if(pass.owner!==owner || pass.generation!==owner.discoveryGeneration || !liveDiscovery(owner))throw retired();
        if(pass.speech.fromPicker) {
          pass.speech.rows=pass.speech.fromPicker();
          return pass.speech.rows;
        }
      }
      // OMP starts both managers concurrently. Coalesce callbacks in this
      // batch before taking the primary promise, regardless of callback order.
      await (owner.discoveryPending?.rows??Promise.resolve().then(()=>owner.discoveryPending?.rows));
      if(binding!==session || !liveDiscovery(owner) || owner.discoveryPending || owner.lastError)throw retired();
      const {speechTwins,metadata}=owner.catalog;
      // A companion-only cache miss or server fallback cannot establish a
      // removal. Let OMP keep its own snapshot rather than replaying cached
      // runtime rows (which can include host-specific resolvers) as definitions.
      if(owner.lastGood || owner.lastSuccess===undefined) {
        const previous=owner.speech??registry?.getProviderModels(speechProvider)??cachedSpeech?.();
        if(previous?.some(row=>!speechTwins?.has(row.id)) && !previous.some(row=>metadata.get(row.id)?.kind==='tts')) {
          throw new GatewayError('OmniRoute speech is retaining the last successful catalog','cancelled');
        }
      }
      const rows=speechRows(owner.catalog);
      if(pass?.speech)pass.speech.rows=rows;
      else owner.speech=rows;
      return rows;
    },
  });
  pi.registerProvider(PROVIDER,transport==='native'?{...registration,...pair}:registration);

  function currentTransport():Transport|'lost' {
    // Factory registrations drain before discovery. A separately loaded SDK
    // may never see the host table, so absence alone isn't evidence of loss.
    const adapter=readAdapter?.();
    const observed=adapter && adapters.get(adapter);
    if(observed) {
      witnessed=true;
      transport=observed;
    }
    const hook=readHook?.();
    if(registry && hookTable && hookTable.getProviderHooks(PROVIDER)?.generateImage===registration.generateImage) {
      state.routes.guard.witnessedHook=hookTable.getProviderHooks;
    }
    if(hook && hookTable && hooks.has(hook)) {
      installedHooks.set(hook,hookTable.getProviderHooks);
      witnessedHook=true;
      if(registry)state.routes.guard.witnessedHook=hookTable.getProviderHooks;
      // Clearing another source can remove the shared custom API even
      // though the native dispatcher has already been restored.
      if(!adapter && transport==='native')return 'native';
    } else if(witnessedHook && transport==='native')return 'lost';
    if(!observed && witnessed)return 'lost';
    return transport;
  }
  function resumeNative():boolean {
    if(!pair || registry && !state.routes.guard.canRestore())return false;
    const current=readHook?.();
    if(current && !hooks.has(current))return false;
    if(!registry) {
      // A sessionless SDK can install this pair immediately; a one-shot CLI
      // can leave it queued forever. Only the paired wrapper proves the drain.
      if(!lateRegistration) {
        pi.registerProvider(PROVIDER,pair);
        lateRegistration=true;
      }
      return currentTransport()==='native';
    }
    // Re-arm the notification for subsequent overlapping source removals.
    pi.registerProvider(PROVIDER,witnessedHook?{...pair,rules:registration.rules??{}}:pair);
    transport='native';
    return currentTransport()==='native';
  }
  function ensureNative(force=false):boolean {
    return state.routes.guard.registered && ((!force || witnessedHook) && currentTransport()==='native' || resumeNative());
  }
  function syncModels(ctx:ExtensionContext,beforeTurn=false):boolean {
    if(!pair || !state.routes.guard.registered)return false;
    const installed=currentTransport();
    const selected=ctx.models.current();
    if(selected?.provider===PROVIDER)state.routes.remember(selected);
    if(beforeTurn && installed==='native' && !legacy(selected))return false;
    const models=ctx.modelRegistry.getProviderModels(PROVIDER);
    for(const model of models)state.routes.remember(model);
    // A stale custom selection cannot be mapped by OMP while the hook is
    // installed. Fail that selection closed rather than unguard native chat.
    if(!state.routes.hasChat(legacy) || nativeRequired(hookTable?.getProviderHooks)) {
      if(installed!=='native')resumeNative();
      return false;
    }
    if(installed!=='native') {
      if(installed==='lost')pi.registerProvider(PROVIDER,{api:'omniroute-chat',streamSimple:registration.streamSimple});
      return false;
    }
    // Only a legacy-only roster can safely use the scoped adapter alone.
    // Restore auth, usage and discovery synchronously after removing the hook.
    ctx.modelRegistry.unregisterProvider(PROVIDER);
    pi.registerProvider(PROVIDER,registration);
    transport='scoped';
    return true;
  }
  function detach(nextRegistry?:ExtensionContext['modelRegistry']):void {
    cli?.detach();
    cli=undefined;
    const routes=state.routes;
    const final=routes.sessions.size===1 && routes.sessions.has(session);
    const survivor=!nextRegistry && final && pair && routes.guard.registered?nativeSurvivor(routes):undefined;
    const unregister=survivor && routes.guard.canRestore();
    if(registry && registry===nextRegistry && routes.sessions.has(session)) {
      // Retire this transcript's work, but keep the registry manager's
      // handoff until its GET settles or the next discovery takes over.
      state.discoveryGeneration++;
      state.discoveryPending?.supersede?.();
    } else if(!registry || routes.sessions.has(session))invalidate(state);
    routes.detach(session);
    session.inspection.detach();
    provider.doctorChecks=undefined;
    session.selected=undefined;
    resetWireSession(session);
    if(registry && final) {
      registries.delete(registry);
      if(survivor) {
        // Auth may already have resolved before a request queued for a slot.
        // Sever this source's association before restoring the shared hook,
        // so the host's subsequent source clear cannot remove it again.
        if(unregister)registry.unregisterProvider(PROVIDER);
        survivor.ensureNative!(true);
      }
    }
  }
  function attach(ctx:ExtensionContext):void {
    const owner=registries.get(ctx.modelRegistry);
    if(owner)state=owner;
    else {
      if(registry && registry!==ctx.modelRegistry)state=initialState();
      registries.set(ctx.modelRegistry,state);
    }
    cli?.detach();
    cli=undefined;
    registry=ctx.modelRegistry;
    if(!state.routes.sessions.size) {
      const attached=state;
      const host=registry;
      attached.routes.guard.start(host,()=>{
        invalidate(attached);
        nativeSurvivor(attached.routes)?.ensureNative?.(true);
      },()=>{
        if(pair)for(const row of host.getProviderModels(PROVIDER))attached.routes.remember(row);
      });
    }
    session=newSession(ctx);
    if(createStream) {
      const attached=state,{inheritedKey}=session;
      session.stream=createStream(session,attached);
      session.child=id=>childSession(id,attached,inheritedKey);
    }
    if(pair)session.ensureNative=ensureNative;
    state.routes.image=registration.generateImage;
    state.routes.attach(registry,session);
  }
  function readiness(ctx:ExtensionContext):boolean {
    const selected=ctx.models?.current();
    if(registry && !state.routes.guard.registered)return false;
    if(pair)return currentTransport()===(legacy(selected)?'scoped':'native');
    if(legacy(selected))return true;
    if(selected?.provider===PROVIDER)return false;
    return state.catalog.models.some(model=>model.api==='omniroute-chat');
  }
  const provider:Registration={
    get state(){return state;},get inspection(){return session.inspection;},speechProvider,attach,detach,syncModels,readiness,
    invalidateDiscovery(){invalidate(state);},
    ownsSource(ctx) {
      // The mirror can lag behind replacement. The registry's web callback is
      // installed even with search off and changes synchronously on removal.
      return !!registry && registry===ctx.modelRegistry && state.routes.sessions.has(session) &&
        !!registration.webSearch && registry.getProviderWebSearch?.(PROVIDER)===registration.webSearch &&
        state.routes.guard.owns(registration.fetchDynamicModels!) && !providerDisabled(registry,PROVIDER);
    },
    wireSessionId(ctx) {
      if(!registry)return ctx.sessionManager?.getSessionId?.();
      return registry===ctx.modelRegistry?state.routes.wireId(session):undefined;
    },
    resetWireSession(){resetWireSession(session);},
    compacting(id){session.compactingId=id;},
    foreground(active){session.foreground=active;session.compactingId=undefined;},
  };
  return provider;
}
