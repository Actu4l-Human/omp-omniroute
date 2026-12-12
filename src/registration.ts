import {randomUUID} from 'node:crypto';
import type {Model,StreamOptions} from '@oh-my-pi/pi-ai';
import type {ExtensionAPI,ExtensionContext,ProviderConfig} from '@oh-my-pi/pi-coding-agent';
import {PROVIDER,fetchCatalog,mapCatalog,usesChatAdapter,type Catalog,type Config} from './catalog.ts';
import type {DoctorCheck} from './doctor.ts';
import {classifyGatewayError,type GatewayFailure} from './gateway.ts';
import {RequestHistory,type RequestInspection} from './history.ts';
import {loadOverrides} from './overrides.ts';
import {activeRoutes,routeSession,SessionRoutes,type Session} from './session-routing.ts';
import {createUsageProvider} from './usage.ts';
import {webSearchConfig} from './web-search.ts';

interface ProviderState {
  config:Config;
  controlRevision:number;
  catalog:Catalog;
  discoveryAttempts:number;
  lastGood:boolean;
  lastSuccess?:number;
  lastError?:string;
  lastFailure?:GatewayFailure;
  routes:SessionRoutes;
  history:RequestHistory;
}

export interface Registration {
  readonly state:ProviderState;
  readonly inspection:RequestInspection;
  doctorChecks?:DoctorCheck[];
  attach(ctx:ExtensionContext):void;
  detach():void;
  wireSessionId(ctx:ExtensionContext):string|undefined;
  resetWireSession():void;
  /** True when replacing the registration cleared OMP's in-memory roster. */
  syncModels(ctx:ExtensionContext,beforeTurn?:boolean):boolean;
  readiness(ctx:ExtensionContext):boolean;
}

// Task children bind fresh extension instances, replacing both the discovery
// callback and the wire hook. Their registry, not the most recent factory, owns
// the live controls and catalog. The registry becomes available at session_start.
const registries=new WeakMap<ExtensionContext['modelRegistry'],ProviderState>();
// Every factory routes through the same active bindings. Distinct scoped and
// paired adapters let the public custom API identify a drained registration.
type Adapter=NonNullable<ProviderConfig['streamSimple']>;
type Transport='native'|'scoped';
const adapters=new WeakMap<Adapter,Transport>();
const recheck=new WeakSet<SessionRoutes>();

function legacy(model:Model|undefined):boolean {
  return model?.provider===PROVIDER && model.api==='omniroute-chat';
}

function nativeRow(model:Model|undefined):boolean {
  return model?.provider===PROVIDER && (model.kind??'chat')==='chat' && !legacy(model);
}
function nativeRequired():boolean {
  for(const routes of activeRoutes())if(routes.hasChat(nativeRow))return true;
  return false;
}

export async function registerOmniRouteProvider(pi:ExtensionAPI,config:Config,fetchImpl:typeof fetch,
  env:Record<string,string|undefined>,adapter?:ProviderConfig['streamSimple']):Promise<Registration> {
  let pair:ProviderConfig|undefined;
  let transport:Transport='scoped';
  let readAdapter:(()=>Adapter|undefined)|undefined;
  let witnessed=false;
  let lateRegistration=false;
  function initialState():ProviderState {
    return {config,controlRevision:0,catalog:mapCatalog({data:[]},config),discoveryAttempts:0,lastGood:false,
      routes:new SessionRoutes(),history:new RequestHistory()};
  }
  let state=initialState();
  let registry:ExtensionContext['modelRegistry']|undefined;
  function newSession(ctx?:ExtensionContext):Session {
    const wireId=ctx?.sessionManager?.getSessionId?.() || undefined;
    const id=wireId??randomUUID();
    const agent=ctx?.agent?.kind??'main';
    return {id,wireId,synthetic:!wireId,agent,selected:ctx?.models.current,inspection:state.history.bind(id,agent)};
  }
  let session=newSession();
  let createStream:((target:Session,owner:ProviderState)=>Session['stream'])|undefined;
  const registration:ProviderConfig={
    baseUrl:config.baseUrl,apiKey:'OMNIROUTE_API_KEY',authHeader:true,usage:createUsageProvider(config,fetchImpl,env.OMNIROUTE_API_KEY),
    api:'omniroute-chat',streamSimple:adapter,
    ...webSearchConfig(config,fetchImpl),
    async fetchDynamicModels(key) {
      const owner=state;
      owner.discoveryAttempts++;
      try {
        const overrides=await loadOverrides(owner.config.overridesFile);
        const payload=await fetchCatalog(owner.config,key,fetchImpl,env.OMNIROUTE_API_KEY);
        // Never publish native rows before the hook is active. A one-shot
        // CLI may queue a late registration without ever draining it.
        const nativeChat=!!pair && (currentTransport()==='native' || owner===state && resumeNative());
        owner.catalog=mapCatalog(payload,owner.config,overrides,nativeChat);
        if(pair && !nativeChat && !usesChatAdapter(owner.config)) {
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

  function route(model:Model,options?:Pick<StreamOptions,'sessionId'|'parentSessionId'>) {
    return routeSession(model,options,!registry && session.inspection.binding?session:undefined).stream!;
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
      getSecrets:()=>[target.id,target.wireId??'',env.OMNIROUTE_API_KEY??''],
      onRequest:target.inspection.record,
    },builtins);
    session.stream=createStream(session,state);
    registration.streamSimple=routedStream();
    if(nativeChat) {
      const streamSimple=routedStream();
      adapters.set(registration.streamSimple,'scoped').set(streamSimple,'native');
      pair={api:'omniroute-chat',streamSimple,
        stream:(model,context,options)=>route(model,options).native!(model,context,options)};
      transport='native';
      // A hook makes OMP map simple options before dispatch, which fails for
      // a cached custom API. One-shot commands never emit session_start.
      if(major>19 || major===19 && (minor>5 || minor===5 && patch>=1)) {
        const {getCustomApi}=await import('@oh-my-pi/pi-ai');
        readAdapter=()=>getCustomApi('omniroute-chat')?.streamSimple;
        const {readModelCache}=await import('@oh-my-pi/pi-catalog/model-cache');
        const cached=readModelCache(PROVIDER,0,Date.now)?.models;
        if(cached?.some(legacy) && !cached.some(nativeRow) && !nativeRequired())transport='scoped';
      }
    }
  }
  pi.registerProvider(PROVIDER,transport==='native'?{...registration,...pair}:registration);

  function currentTransport():Transport|'lost' {
    // Factory registrations drain before discovery. A separately loaded SDK
    // may never see the host table, so absence alone isn't evidence of loss.
    const adapter=readAdapter?.();
    const observed=adapter && adapters.get(adapter);
    if(observed) {
      witnessed=true;
      transport=observed;
    } else if(witnessed)return 'lost';
    return transport;
  }
  function resumeNative():boolean {
    if(!pair)return false;
    if(!registry) {
      // A sessionless SDK can install this pair immediately; a one-shot CLI
      // can leave it queued forever. Only the paired wrapper proves the drain.
      if(!lateRegistration) {
        pi.registerProvider(PROVIDER,pair);
        lateRegistration=true;
      }
      return currentTransport()==='native';
    }
    pi.registerProvider(PROVIDER,pair);
    transport='native';
    return currentTransport()==='native';
  }
  function syncModels(ctx:ExtensionContext,beforeTurn=false):boolean {
    if(!pair)return false;
    const installed=currentTransport();
    const selected=ctx.models.current();
    const restore=recheck.delete(state.routes);
    if(beforeTurn && !restore && installed==='native' && !legacy(selected))return false;
    const models=ctx.modelRegistry.getProviderModels(PROVIDER);
    for(const model of models)state.routes.remember(model);
    if(selected?.provider===PROVIDER)state.routes.remember(selected);
    // A stale custom selection cannot be mapped by OMP while the hook is
    // installed. Fail that selection closed rather than unguard native chat.
    if(!state.routes.hasChat(legacy) || nativeRequired()) {
      if(restore || installed!=='native')resumeNative();
      return false;
    }
    if(installed!=='native') {
      if(restore || installed==='lost')pi.registerProvider(PROVIDER,{api:'omniroute-chat',streamSimple:registration.streamSimple});
      return false;
    }
    // Only a legacy-only roster can safely use the scoped adapter alone.
    // Restore auth, usage and discovery synchronously after removing the hook.
    ctx.modelRegistry.unregisterProvider(PROVIDER);
    pi.registerProvider(PROVIDER,registration);
    transport='scoped';
    return true;
  }
  function detach():void {
    state.routes.detach(session);
    session.inspection.detach();
    provider.doctorChecks=undefined;
    session.selected=undefined;
    session.wireId=undefined;
    if(registry && !state.routes.sessions.size) {
      registries.delete(registry);
      // Another registry clearing its source can remove the provider-wide
      // hook even if the surviving source still owns the custom API.
      if(pair)for(const routes of activeRoutes())recheck.add(routes);
    }
  }
  function attach(ctx:ExtensionContext):void {
    const owner=registries.get(ctx.modelRegistry);
    if(owner)state=owner;
    else {
      if(registry && registry!==ctx.modelRegistry)state=initialState();
      registries.set(ctx.modelRegistry,state);
    }
    registry=ctx.modelRegistry;
    session=newSession(ctx);
    session.stream=createStream?.(session,state);
    state.routes.attach(registry,session);
  }
  function readiness(ctx:ExtensionContext):boolean {
    const selected=ctx.models?.current();
    if(pair)return currentTransport()===(legacy(selected)?'scoped':'native');
    if(legacy(selected))return true;
    if(selected?.provider===PROVIDER)return false;
    return state.catalog.models.some(model=>model.api==='omniroute-chat');
  }
  const provider:Registration={
    get state(){return state;},get inspection(){return session.inspection;},attach,detach,syncModels,readiness,
    wireSessionId(ctx) {
      if(!registry)return ctx.sessionManager?.getSessionId?.();
      return registry===ctx.modelRegistry?state.routes.wireId(session):undefined;
    },
    resetWireSession(){session.wireId=undefined;},
  };
  return provider;
}
