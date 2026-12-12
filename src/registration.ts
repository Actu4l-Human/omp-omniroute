import {randomUUID} from 'node:crypto';
import type {Model,StreamOptions} from '@oh-my-pi/pi-ai';
import type {ExtensionAPI,ExtensionContext,ProviderConfig} from '@oh-my-pi/pi-coding-agent';
import {PROVIDER,fetchCatalog,mapCatalog,usesChatAdapter,type Catalog,type Config} from './catalog.ts';
import type {DoctorCheck} from './doctor.ts';
import {classifyGatewayError,type GatewayFailure} from './gateway.ts';
import {RequestHistory,type RequestInspection} from './history.ts';
import {loadOverrides} from './overrides.ts';
import {createUsageProvider} from './usage.ts';
import {webSearchConfig} from './web-search.ts';

type NativeHook=NonNullable<ProviderConfig['stream']>;
type ChatStream=NonNullable<ProviderConfig['streamSimple']> & {native?:NativeHook};
interface Session {
  id:string;
  selected?:()=>Model|undefined;
  inspection:RequestInspection;
  stream?:ChatStream;
}
interface ProviderState {
  config:Config;
  controlRevision:number;
  catalog:Catalog;
  discoveryAttempts:number;
  lastGood:boolean;
  lastSuccess?:number;
  lastError?:string;
  lastFailure?:GatewayFailure;
  sessions:Map<string,Session>;
  history:RequestHistory;
  native?:NativeHook;
  paused:boolean;
}

export interface Registration {
  readonly state:ProviderState;
  readonly inspection:RequestInspection;
  doctorChecks?:DoctorCheck[];
  attach(ctx:ExtensionContext):void;
  detach():void;
  /** True when replacing the registration cleared OMP's in-memory roster. */
  syncModels(ctx:ExtensionContext):boolean;
  readiness(ctx:ExtensionContext):boolean;
}

// Task children bind fresh extension instances, replacing both the discovery
// callback and the wire hook. Their registry, not the most recent factory, owns
// the live controls and catalog. The registry becomes available at session_start.
const registries=new WeakMap<ExtensionContext['modelRegistry'],ProviderState>();
// OMP's hook table is per provider, not per registry. A model from another
// active registry must still dispatch through its own sessions.
const modelOwners=new WeakMap<Model,ProviderState>();
// A later factory takes over the provider-wide hook. Don't let a refresh or
// shutdown in an older registry replace it, or keep that factory alive here.
let latestNative:WeakRef<NativeHook>|undefined;

function legacy(model:Model|undefined):boolean {
  return model?.provider===PROVIDER && model.api==='omniroute-chat';
}

export async function registerOmniRouteProvider(pi:ExtensionAPI,config:Config,fetchImpl:typeof fetch,
  env:Record<string,string|undefined>,adapter?:ProviderConfig['streamSimple']):Promise<Registration> {
  function initialState():ProviderState {
    return {config,controlRevision:0,catalog:mapCatalog({data:[]},config),discoveryAttempts:0,lastGood:false,
      sessions:new Map(),history:new RequestHistory(),paused:false};
  }
  let state=initialState();
  let registry:ExtensionContext['modelRegistry']|undefined;
  function newSession(ctx?:ExtensionContext):Session {
    const id=ctx?.sessionManager?.getSessionId?.() || randomUUID();
    return {id,selected:ctx?.models.current,inspection:state.history.bind(id,ctx?.agent?.kind??'main')};
  }
  let session=newSession();
  let native:NativeHook|undefined;
  let createStream:((target:Session)=>ChatStream)|undefined;
  let lateStream:ChatStream|undefined;
  let lateInstalled:(()=>boolean)|undefined;
  const registration:ProviderConfig={
    baseUrl:config.baseUrl,apiKey:'OMNIROUTE_API_KEY',authHeader:true,usage:createUsageProvider(config,fetchImpl),
    api:'omniroute-chat',streamSimple:adapter,
    ...(config.webSearch?webSearchConfig(config,fetchImpl):{}),
    async fetchDynamicModels(key) {
      const owner=state;
      owner.discoveryAttempts++;
      try {
        const overrides=await loadOverrides(owner.config.overridesFile);
        const payload=await fetchCatalog(owner.config,key,fetchImpl);
        // A live session can rebind its stale selection after the refresh.
        // Without a runner, publish native rows only once the hook is installed.
        if(owner===state && owner.paused)resumeNative();
        const scopedOnly=owner.paused && !registry;
        owner.catalog=mapCatalog(payload,owner.config,overrides,!!native && !scopedOnly);
        if(scopedOnly && !usesChatAdapter(owner.config)) {
          // Even with observation and controls off, keep the redirect guard.
          for(const row of owner.catalog.models)if(row.kind==='chat')row.api='omniroute-chat';
        }
        owner.lastGood=payload.lastGood===true;
        if(!owner.lastGood)owner.lastSuccess=Date.now();
        owner.lastError=undefined;owner.lastFailure=undefined;
      } catch(error) {
        owner.lastError=error instanceof Error?error.message:'OmniRoute discovery failed';
        owner.lastFailure=classifyGatewayError(error);
        // Throw rather than return []: OMP retains its last successful catalog.
        throw error;
      }
      return owner.catalog.models;
    },
  };

  function route(model:Model,options?:Pick<StreamOptions,'sessionId'|'parentSessionId'>):ChatStream {
    const active=modelOwners.get(model)?.sessions??state.sessions;
    const target=(options?.sessionId && active.get(options.sessionId)) ||
      (options?.parentSessionId && active.get(options.parentSessionId)) || active.values().next().value || session;
    return target.stream!;
  }
  function routedStream():ChatStream {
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
    createStream=target=>createOmniRouteStream({
      getSettings:()=>state.config,getPricingStatus:id=>state.catalog.metadata.get(id)?.pricingStatus,
      getSessionId:()=>target.id,getSecrets:()=>[target.id,env.OMNIROUTE_API_KEY??''],
      onRequest:target.inspection.record,
    },builtins);
    session.stream=createStream(session);
    registration.streamSimple=routedStream();
    if(nativeChat) {
      native=(model,context,options)=>route(model,options).native!(model,context,options);
      state.native=native;
      // A hook makes OMP map simple options before dispatch, which fails for
      // a cached custom API. One-shot commands never emit session_start.
      if(major>19 || major===19 && (minor>5 || minor===5 && patch>=1)) {
        const {readModelCache}=await import('@oh-my-pi/pi-catalog/model-cache');
        state.paused=readModelCache(PROVIDER,0,Date.now)?.models.some(legacy)??false;
        if(state.paused) {
          const {getCustomApi}=await import('@oh-my-pi/pi-ai');
          lateInstalled=()=>!!lateStream && getCustomApi('omniroute-chat')?.streamSimple===lateStream;
        }
      }
    }
  }
  pi.registerProvider(PROVIDER,native && !state.paused?{...registration,stream:native}:registration);
  if(native)latestNative=new WeakRef(native);

  function hasLegacySelection():boolean {
    for(const active of state.sessions.values())if(legacy(active.selected?.()))return true;
    return false;
  }
  function resumeNative():void {
    if(!state.native || state.native!==latestNative?.deref() || hasLegacySelection())return;
    if(!registry && lateInstalled) {
      // SDK hosts can apply this immediately. One-shot runtimes may only
      // queue it after their sole drain. A fresh adapter identifies this pair.
      if(!lateStream) {
        lateStream=routedStream();
        pi.registerProvider(PROVIDER,{api:'omniroute-chat',streamSimple:lateStream,stream:state.native});
      }
      state.paused=!lateInstalled();
    } else {
      pi.registerProvider(PROVIDER,{stream:state.native});
      state.paused=false;
    }
  }
  function syncModels(ctx:ExtensionContext):boolean {
    if(!native)return false;
    const models=ctx.modelRegistry.getProviderModels(PROVIDER);
    for(const model of models)modelOwners.set(model,state);
    const selected=ctx.models.current();
    if(selected?.provider===PROVIDER)modelOwners.set(selected,state);
    if(!state.native || state.native!==latestNative?.deref())return false;
    const legacyRows=models.some(legacy);
    if(state.paused) {
      if(!legacyRows)resumeNative();
      return false;
    }
    if(!legacyRows && !hasLegacySelection())return false;
    // OMP maps options before entering a provider hook and cannot map
    // omniroute-chat. Registrations are additive: only unregister removes the
    // hook. Restore auth, usage, the scoped adapter and discovery synchronously.
    ctx.modelRegistry.unregisterProvider(PROVIDER);
    pi.registerProvider(PROVIDER,registration);
    state.paused=true;
    return true;
  }
  function detach():void {
    if(state.sessions.get(session.id)===session)state.sessions.delete(session.id);
    session.inspection.detach();
    provider.doctorChecks=undefined;
    session.selected=undefined;
    if(!registry)return;
    if(!state.sessions.size)registries.delete(registry);
    else if(state.paused && !registry.getProviderModels(PROVIDER).some(legacy))resumeNative();
  }
  function attach(ctx:ExtensionContext):void {
    if(!registry && lateInstalled?.())state.paused=false;
    const paused=state.paused;
    const owner=registries.get(ctx.modelRegistry);
    if(owner)state=owner;
    else {
      if(registry && registry!==ctx.modelRegistry)state=initialState();
      registries.set(ctx.modelRegistry,state);
    }
    registry=ctx.modelRegistry;
    session=newSession(ctx);
    session.stream=createStream?.(session);
    state.sessions.set(session.id,session);
    // A newly drained child may have deferred its hook independently of
    // the parent. A session switch does not drain registrations.
    if(native && native===latestNative?.deref() && state.native!==native) {
      state.native=native;
      state.paused=paused;
    }
  }
  function readiness(ctx:ExtensionContext):boolean {
    const selected=ctx.models.current();
    if(legacy(selected))return !state.native || state.paused;
    if(state.native)return !state.paused && state.native===latestNative?.deref();
    if(selected?.provider===PROVIDER)return false;
    return state.catalog.models.some(model=>model.api==='omniroute-chat');
  }
  const provider:Registration={get state(){return state;},get inspection(){return session.inspection;},attach,detach,syncModels,readiness};
  return provider;
}
