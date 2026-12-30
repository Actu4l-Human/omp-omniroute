/// <reference lib="es2024.promise" />
import {AsyncLocalStorage} from 'node:async_hooks';
import {createHmac,randomBytes,randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import type {getCustomApi as readCustomApi,AuthSource,Model} from '@oh-my-pi/pi-ai';
import type * as hookSdk from '@oh-my-pi/pi-ai/provider-hooks';
import type * as cascadeSdk from '@oh-my-pi/pi-catalog/compat/cascade';
import type {ExtensionAPI,ExtensionContext,ProviderConfig} from '@oh-my-pi/pi-coding-agent';
import {isAbsolute} from 'node:path';
import {PROVIDER,fetchCatalog,mapCatalog,type Catalog,type Config} from './catalog.ts';
import {catalogAccepted,carryCatalogAcceptance} from './catalog-acceptance.ts';
import {hasVerifiedVideoRead,preservesWireId} from './model-diagnostics.ts';
import type {Activity,ActivityReloadSnapshot} from './activity.ts';
import type {LocalStore} from './local-store.ts';
import {applyModelPolicy} from './model-policy.ts';
import {isTextOnlyOpenRouterImage} from './media-descriptors.ts';
import {applyVoiceDefaults} from './voices.ts';
import type {DoctorCheck} from './doctor.ts';
import {classifyGatewayError,GatewayError,type GatewayFailure} from './gateway.ts';
import {RequestHistory,type RequestInspection} from './history.ts';
import type {ProfileLogin} from './login.ts';
import {loadOverrides} from './overrides.ts';
import {clearCliConflicts,cliHookOwner,CliOwner,cliOwners,handoffCompanions,registerCompanion,rememberLaunchAuthority,sameDiscoveryScope,sharedOwners,type CliHook,type DiscoveryPair} from './registration-owners.ts';
import {validCredential} from './redaction.ts';
import {sessionTag} from './telemetry.ts';
import {providerDisabled,readDisabledProviders,refreshProvider,rememberDiscovery,settingsWarning} from './registry-guard.ts';
import {activeRoutes,imageGateway,parkReloadWireSession,resetWireSession,restoreReloadWireSession,routeSession,SessionRoutes,type ImageHook,type NativeHook,type RouteOptions,type Session} from './session-routing.ts';
import {createUsageProvider} from './usage.ts';
import type {UsageInsights} from './usage-insights.ts';
import {webSearchConfig,type SearchMetrics} from './web-search.ts';
import {restoreReloadLease,wrapLeaseFetch} from './leases.ts';

type DiscoveryState=ReturnType<NonNullable<ExtensionContext['modelRegistry']['getProviderDiscoveryState']>>;

interface DiscoveryWork {
  source:object;
  scope:string;
  generation:number;
  revision:number;
  rows:Promise<Catalog['models']>;
  hostResult?:Promise<boolean>;
  accepted?:boolean;
  warmAfter?:number;
  published?:{before:DiscoveryState;catalog:Catalog};
}

interface ProviderState {
  config:Config;
  controlRevision:number;
  catalog:Catalog;
  discoveryAttempts:number;
  discoveryStarted:number;
  discoveryClaimed:number;
  discoveryGeneration:number;
  discoveryFloor:number;
  catalogScopeRevision:number;
  discoveryWork?:DiscoveryWork;
  settingsUnreadable?:boolean;
  speechRefreshFailed?:boolean;
  discoveryPending?:{
    rows:Promise<Catalog['models']>;
    supersede?:()=>void;
    handoff(winner?:Promise<Catalog['models']>):void;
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

export interface DiscoveryIntent { startup:boolean; periodic?:boolean; reused?:true }

// Order lifecycle starts before async key resolution. Only the callback in
// this refresh's async chain can claim its ticket.
const discoveryScope=sharedOwners('discovery',()=>new AsyncLocalStorage<{
  owner:ProviderState;
  generation:number;
  revision?:number;
  ticket?:number;
  supersede?:()=>void;
  speech?:SpeechProjection;
  intent?:DiscoveryIntent;
  hostResult?:Promise<boolean>;
}>());
const discoverySecret=sharedOwners('discovery-secret',()=>randomBytes(32));
// Bind visibility to the exact published catalog object: a failed refresh
// can restore a previous catalog, including one discovered with another key.
const catalogCredentials=sharedOwners('catalog-credentials',()=>new WeakMap<Catalog,string>());
const catalogDigest=(baseUrl:string,key:string)=>createHmac('sha256',discoverySecret).update(JSON.stringify([baseUrl,key])).digest('hex');

export function sameCatalogAuthority(a:Catalog,b:Catalog):boolean {
  const authority=catalogCredentials.get(a);
  return a===b || authority!==undefined && authority===catalogCredentials.get(b);
}

type Registry=ExtensionContext['modelRegistry'];
interface AuthStamp {
  auth:Registry['authStorage'];
  generation?:number;
  source?:AuthSource['kind'];
  digest?:string;
}
function authStamp(host:Registry):AuthStamp|undefined {
  try {
    const auth=host.authStorage;
    return {auth,generation:auth?.credentials?.generation,source:auth?.keys?.source?.(PROVIDER)?.kind};
  }catch {return undefined;}
}
const catalogAuthorityStamps=sharedOwners('catalog-authority-stamps',()=>new WeakMap<ProviderState,AuthStamp>());

// Release the old lifecycle caller on supersession. Its OMP manager still
// needs to land the winner, not the cache it captured before starting.
export async function refreshPrimary(owner:ProviderState,registry:ExtensionContext['modelRegistry'],intent:DiscoveryIntent) {
  const {promise,resolve}=Promise.withResolvers<boolean>();
  const pass={owner,generation:owner.discoveryGeneration,revision:owner.controlRevision,ticket:++owner.discoveryStarted,
    supersede:()=>{pass.generation=-1;resolve(false);},intent,hostResult:promise};
  const finish=(accepted:boolean)=>{
    // A control change can obsolete this pass before any successor claims a generation.
    if(pass.revision!==owner.controlRevision)pass.supersede();
    else resolve(accepted);
  };
  discoveryScope.run(pass,refreshProvider,registry,PROVIDER).then(finish,()=>finish(false));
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
  activity?:Activity;
  attach(ctx:ExtensionContext):void;
  detach(nextRegistry?:ExtensionContext['modelRegistry'],retiringContext?:ExtensionContext,reloading?:boolean):void|Promise<void>;
  wireSessionId(ctx:ExtensionContext):string|undefined;
  resetWireSession():void;
  compacting(id?:string):void;
  foreground(active:boolean):void;
  /** Track current provider models and repair the native hook if displaced. */
  syncModels(ctx:ExtensionContext,beforeTurn?:boolean):void;
  readiness(ctx:ExtensionContext):boolean;
  ownsSource(ctx:ExtensionContext):boolean;
  sourceWitness?(ctx:ExtensionContext):object|undefined;
  ownsDiagnostics(ctx:ExtensionContext):boolean;
  ownsCatalog(key:string):boolean;
  catalogAuthority(ctx:ExtensionContext,catalog:Catalog):'current'|'different'|'unknown';
}

// Task children bind fresh extension instances, replacing both the discovery
// callback and the wire hook. Their registry, not the most recent factory, owns
// the live controls and catalog. A /tan clone may never emit session_start.
const {registries,hooks,installedHooks,subscribed}=sharedOwners('registries',()=>({
  registries:new WeakMap<ExtensionContext['modelRegistry'],ProviderState>(),
  hooks:new WeakSet<NativeHook>(),
  installedHooks:new WeakMap<NativeHook,object>(),
  subscribed:new WeakSet<object>(),
}));

interface ReloadStateSnapshot {
  at:number;
  baseUrl:string;
  configJson:string;
  history:ReturnType<RequestHistory['snapshot']>;
  activity?:ActivityReloadSnapshot;
  catalog:Catalog;
  catalogDigest?:string;
  lastGood:boolean;
  lastSuccess?:number;
}
const reloadStateTtlMs=30_000;
const reloadStates=sharedOwners('reload-states',()=>new WeakMap<ExtensionContext['modelRegistry'],ReloadStateSnapshot>());
const reloadActivities=sharedOwners('reload-activities',()=>new WeakMap<object,{at:number;baseUrl:string;id:string;activity:ActivityReloadSnapshot}>());
const pendingActivityRestores=new WeakMap<ProviderState,ActivityReloadSnapshot>();

// Image-only registrations still identify this installation when another registry clears the table.
const imageInstalls=sharedOwners('image-installs',()=>new WeakMap<ImageHook,NativeHook>());
export function invalidateDiscovery(owner:ProviderState):void {
  owner.discoveryFloor=++owner.discoveryGeneration;
  const pending=owner.discoveryPending;
  owner.discoveryPending=undefined;
  owner.discoveryWork=undefined;
  pending?.controller.abort();
}

function nativeSurvivor(retiring?:SessionRoutes,table=retiring?.guard.witnessedHook):Session|undefined {
  for(const routes of activeRoutes()) {
    if(routes.guard.witnessedHook!==table || !retiring && !routes.guard.ownsWebSearch)continue;
    if(routes===retiring || !routes.guard.canRestore())continue;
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
    const owner=cliHookOwner(stream);
    const hook=owner?.hook;
    if(!owner || hook?.table!==read || hook.stream!==stream || !hook.registered())return;
    const source=getCustomApi(hook.alias)?.sourceId;
    if(!source)return;
    // A throwaway provider trial (OMP 19.8.12 auth-gateway serve) drops and
    // replays the exact same pending registrations onto the live registry.
    if(!owner.active)owner.reactivate();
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
      for(const [source,{alias,owner}] of sources)if(!getCustomApi(alias)) {
        sources.delete(source);
        const cleared=owner.deref();
        if(cleared?.hook?.table===read) {
          installedHooks.delete(cleared.hook.stream);
          cleared.suspend();
        }
      }
      // unregisterProvider leaves aliases behind. Without a disappearing
      // source we cannot tell which CLI retired, even on the next drain.
      if(!installs || sources.size===before) {
        for(const owner of cliOwners()) {
          const hook=owner.hook;
          if(hook?.table!==read || installedHooks.get(hook.stream)!==read)continue;
          if(installs)owner.displace();
          else {
            installedHooks.delete(hook.stream);
            owner.suspend();
          }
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

export function supportsCatalogRule(pi:Partial<Pick<ExtensionAPI,'supportsCatalogRule'>>,name:string):boolean {
  return typeof pi.supportsCatalogRule==='function' && pi.supportsCatalogRule(name)===true;
}

/** Required 19.9.0 rules take precedence. Only advertise optional directives the host recognizes. */
export function filterOptionalCatalogRules(
  pi:Partial<Pick<ExtensionAPI,'supportsCatalogRule'>>,
  candidates:Readonly<Record<string,unknown>>,
  requiredRules?:Readonly<Record<string,unknown>>,
):Record<string,unknown>|undefined {
  const supported:Record<string,unknown>={};
  for(const [name,value] of Object.entries(candidates)){
    if(requiredRules && Object.hasOwn(requiredRules,name))continue;
    if(supportsCatalogRule(pi,name))supported[name]=value;
  }
  return Object.keys(supported).length?supported:undefined;
}

// Future 19.9.x+ directives only. A stateless relay must not opt into `"handoff-session": "live"`.
const OPTIONAL_CATALOG_RULES:Readonly<Record<string,unknown>>={};

export async function registerOmniRouteProvider(pi:ExtensionAPI,config:Config,fetchImpl:typeof fetch,
  env:Record<string,string|undefined>,adapter?:ProviderConfig['streamSimple'],login?:ProfileLogin,insights?:UsageInsights,search?:SearchMetrics,store?:LocalStore):Promise<Registration> {
  let profile:string|undefined;
  let pair:ProviderConfig|undefined;
  let readHook:(()=>NativeHook|undefined)|undefined;
  let hookTable:typeof hookSdk|undefined;
  let cliHook:CliHook|undefined;
  let witnessedHook=false;
  let lateRegistration=false;
  let cli:CliOwner|undefined;
  let cached:readonly Model[]|undefined;
  let codexStandard:((slug:string)=>number|null|undefined)|undefined;
  const speechProvider=adapter?undefined:'omniroute-speech';
  let cachedSpeech:(()=>readonly Model[]|undefined)|undefined;
  let liveSource=()=>true;
  function initialState():ProviderState {
    return {config,controlRevision:0,catalog:mapCatalog({data:[]},config),discoveryAttempts:0,
      discoveryStarted:0,discoveryClaimed:0,discoveryGeneration:0,discoveryFloor:0,catalogScopeRevision:0,lastGood:false,
      routes:new SessionRoutes(config.baseUrl),history:new RequestHistory()};
  }
  let state=initialState();
  let registry:ExtensionContext['modelRegistry']|undefined;
  function newSession(ctx?:ExtensionContext):Session {
    const transcript=ctx?.sessionManager?.getSessionId?.() || undefined;
    const id=transcript??randomUUID();
    const inheritedKey=ctx?.sessionManager?.getHeader?.()?.providerPromptCacheKey;
    const agent=ctx?.agent?.kind??'main';
    const owner=state;
    return {id,inheritedKey,synthetic:!transcript,agent,selected:ctx?.models.current,inspection:owner.history.bind(id,agent),
      imageTextOnly:modelId=>isTextOnlyOpenRouterImage(modelId,owner.catalog.metadata.get(modelId)?.raw.input_modalities)};
  }
  let session=newSession();
  let foregroundRevision=0;
  let createStream:((target:Session,owner:ProviderState)=>Session['stream'])|undefined;

  // OMP keys rows by provider + id. Move only exact speech twins to the
  // companion, preserving both wire IDs and primary transcription.
  function primaryRows({models,speechTwins}:Catalog) {
    return speechProvider && speechTwins?models.filter(row=>row.kind!=='tts' || !speechTwins.has(row.id)):models;
  }
  const retiredMessage='OmniRoute discovery is no longer active';
  const retired=()=>new GatewayError(retiredMessage,'cancelled');
  let retiredReceipt:{
    owner:WeakRef<ProviderState>;floor:number;generation:number;revision:number;
    before?:WeakRef<NonNullable<DiscoveryState>>;
  }|undefined;
  function useHostedRegistry(host:ExtensionContext['modelRegistry'],owner:ProviderState){
    registry=host;
    state=owner;
    cli?.detach();
    cli=undefined;
  }
  // A warm /tan can skip both session_start and discovery. Its turn (or
  // shutdown on early cancellation) still identifies the exact registry.
  // Share the hosted routes, but never attach the clone as an operator.
  function bindWarmPeer(ctx:ExtensionContext){
    if(registry || !session.synthetic || !session.inspection.binding || ctx.agent?.kind!=='sub' ||
      !ctx.cwd || ctx.sessionManager.getCwd?.()!==ctx.cwd)return;
    const host=ctx.modelRegistry,owner=registries.get(host);
    if(!owner || owner.routes.registry!==host || owner.routes.guard.confirm()!==sourcePair ||
      !owner.routes.guard.canRestore() || !owner.routes.bindDiscoveryPeer(sourcePair,ctx.cwd))return;
    useHostedRegistry(host,owner);
  }
  function discoveryOwner():ProviderState {
    // Prepared extensions can replace an attached registry's managers before
    // session_start. Only its exact per-registration web callback identifies
    // the host; neither the endpoint nor the global stream hook does.
    if(!registry && session.inspection.binding && registration.webSearch) {
      for(const routes of activeRoutes(true)) {
        const host=routes.registry;
        if(!host || host.getProviderWebSearch?.(PROVIDER)!==registration.webSearch)continue;
        const owner=registries.get(host);
        if(owner?.routes!==routes)continue;
        // A known registry with an unproven pair is not a sessionless CLI.
        // Bind for refusal; only liveDiscovery may authorize its callback.
        routes.guard.confirm();
        useHostedRegistry(host,owner);
        break;
      }
    }
    return state;
  }
  function liveDiscovery(owner:ProviderState):boolean {
    return owner===state && !!session.inspection.binding && (registry?owner.routes.guard.owns(sourcePair):liveSource());
  }
  function discoveryRefusal(owner:ProviderState):GatewayError|undefined {
    // The models CLI drains registrations without attaching a session. Its
    // initialized host settings can veto a read, not grant scoped authority.
    const disabled=readDisabledProviders(registry);
    owner.settingsUnreadable=disabled===undefined;
    if(!disabled)return new GatewayError(settingsWarning,'cancelled');
    if(disabled.includes(PROVIDER))return retired();
  }
  const registration:ProviderConfig={
    baseUrl:config.baseUrl,authHeader:true,
    // An unset reference can resolve to its literal name. Only offer a real fallback.
    apiKey:env.OMNIROUTE_API_KEY?'OMNIROUTE_API_KEY':undefined,
    usage:createUsageProvider(config,fetchImpl,env.OMNIROUTE_API_KEY,insights,key=>provider.activity?.restriction(key)),
    ...(adapter?{stream:adapter}:{}),
    ...webSearchConfig(config,fetchImpl,env.OMNIROUTE_API_KEY,search,key=>provider.activity?.restriction(key)),
    fetchDynamicModels(key) {
      const owner=discoveryOwner();
      const pass=discoveryScope.getStore();
      if(!liveDiscovery(owner) || pass && (pass.owner!==owner || pass.generation<owner.discoveryFloor || pass.speech)) {
        return Promise.reject(retired());
      }
      const refusal=discoveryRefusal(owner);
      if(refusal)return Promise.reject(refusal);
      // An invoked primary callback can also establish this binding before the first turn.
      if(registry && validCredential(key) && !owner.routes.sessions.has(session))owner.routes.bindDiscoveryPeer(sourcePair);
      const ticket=pass?.ticket??++owner.discoveryStarted;
      const settings=owner.config;
      const source=registration.fetchDynamicModels!;
      // The discovery manager supplies the actual bearer. Session/request auth
      // can resolve a different credential; never retain either one here.
      const hostRegistry=registry;
      const scoped=!!hostRegistry?.getProviderWebSearch;
      const revision=pass?.revision??owner.controlRevision;
      const fingerprint=(candidate:string|undefined,controlRevision:number)=>{
        const credential=validCredential(candidate);
        return credential?createHmac('sha256',discoverySecret).update(JSON.stringify([settings.baseUrl,controlRevision,credential])).digest('hex'):undefined;
      };
      const scope=scoped?fingerprint(key,revision):undefined;
      const matches=(work:DiscoveryWork|undefined):work is DiscoveryWork=>
        !!scope && work?.scope===scope && work.source===source;
      const floor=owner.discoveryFloor;
      const currentWinner=()=>{
        const winner=owner.discoveryWork;
        if(winner?.source===source && winner.generation===owner.discoveryGeneration &&
          winner.revision===owner.controlRevision &&
          floor===owner.discoveryFloor && settings.baseUrl===owner.config.baseUrl && registry===hostRegistry &&
          liveDiscovery(owner) && !discoveryRefusal(owner))return winner;
      };
      const hostState=()=>hostRegistry?.getProviderDiscoveryState?.(PROVIDER);
      const witnessRetirement=()=>{
        if(floor!==owner.discoveryFloor || registry!==hostRegistry || !liveDiscovery(owner) || discoveryRefusal(owner))return;
        const before=hostState();
        retiredReceipt={owner:new WeakRef(owner),floor,generation:owner.discoveryGeneration,revision:owner.controlRevision,
          before:before && new WeakRef(before)};
      };
      const hostAccepted=(work:DiscoveryWork,host:DiscoveryState)=>!!work.published && !!host &&
        host!==work.published.before && host.source==='provider' && !host.stale && host.error===undefined &&
        (host.status==='ok' || host.status==='empty');
      const inFlight=(work:DiscoveryWork)=>owner.discoveryPending?.rows===work.rows;
      const fresh=(work:DiscoveryWork)=>{
        const age=Date.now()-(owner.lastSuccess??Infinity);
        return !owner.lastGood && !owner.lastError && age>=0 && age<settings.refreshMs && hostAccepted(work,hostState());
      };
      async function adopt(initial:DiscoveryWork):Promise<Catalog['models']> {
        let winner:DiscoveryWork|undefined=initial;
        while(winner) {
          if(!matches(winner))return reauthorizeWinner(true);
          const work:DiscoveryWork=winner;
          const accepted=!work.hostResult || await work.hostResult;
          winner=currentWinner();
          if(winner!==work)continue;
          // An overlapping callback shares the result, not the warm-cache policy.
          if(!accepted)throw retired();
          let rows:Catalog['models'];
          try {rows=await work.rows;}
          catch(error) {
            winner=currentWinner();
            if(winner===work)throw error;
            continue;
          }
          winner=currentWinner();
          if(winner===work)return rows;
        }
        throw retired();
      }
      // OMP's 15s clock includes override I/O and does not cancel the fetcher.
      const deadline=performance.now()+14_500;
      async function reauthorizeWinner(superseded=false,warm?:DiscoveryWork):Promise<Catalog['models']> {
        const keys=hostRegistry?.authStorage?.keys;
        const peek=keys?.peek;
        if(!scope || typeof peek!=='function')throw retired();
        const liveWinner=()=>{
          const winner=performance.now()<deadline && currentWinner();
          if(!winner)throw retired();
          return winner;
        };
        const initial=liveWinner();
        const follow=async()=>{
          let first=!superseded;
          for(let winner=initial;;winner=liveWinner()) {
            // A successor started during an await, so its row handoff can
            // reach us before OMP installs its receipt, even after its GET cleared.
            const joinedPicker=!winner.hostResult && (!first || inFlight(winner));
            first=false;
            if(winner.hostResult) {
              const accepted=await winner.hostResult;
              if(liveWinner()!==winner)continue;
              if(!accepted)throw retired();
            }
            let rows:Catalog['models'];
            try {rows=await winner.rows;}
            catch(error) {
              if(liveWinner()!==winner)continue;
              throw error;
            }
            if(liveWinner()!==winner)continue;
            const host=hostState(),published=winner.published;
            if(!published || owner.lastError ||
              !hostAccepted(winner,host) && !(joinedPicker && host===published.before))throw retired();
            // Confirm the current authority through OMP's non-rotating lookup,
            // without letting this old manager restore its cache.
            const freshDemand=winner===warm && winner.revision===revision;
            // Another startup may claim the same warm work during a proof.
            const proofClaim=owner.discoveryClaimed;
            let prepared:Awaited<ReturnType<typeof loadOverrides>>|undefined;
            let confirmed:string|undefined;
            try {
              if(freshDemand) {
                // Do override I/O before proving a different bearer so it
                // cannot separate that proof from claiming the new GET.
                prepared=await loadOverrides(settings.overridesFile);
                if(liveWinner()!==winner || owner.discoveryClaimed!==proofClaim)continue;
              }
              confirmed=fingerprint(await peek.call(keys,PROVIDER),winner.revision);
            } catch {
              if(liveWinner()!==winner || freshDemand && owner.discoveryClaimed!==proofClaim)continue;
              throw retired();
            }
            if(liveWinner()!==winner || freshDemand && owner.discoveryClaimed!==proofClaim)continue;
            const state=hostState();
            if(owner.lastError || state!==host && !hostAccepted(winner,state))throw retired();
            if(confirmed===winner.scope)return rows;
            // The host receipt still matters here; cache age only limits warm
            // startup reuse, not an independently authenticated fresh demand.
            if(prepared!==undefined && confirmed===scope && !owner.lastGood && hostAccepted(winner,state)) {
              clearTimeout(timeout);
              return startDiscovery(prepared);
            }
            throw retired();
          }
        };
        const {promise:expired,reject}=Promise.withResolvers<never>();
        const timeout=setTimeout(()=>reject(retired()),deadline-performance.now());
        try {return await Promise.race([follow(),expired]);}
        finally {clearTimeout(timeout);}
      }
      // This manager may have started its credential lookup before the controls changed.
      // Only an independently verified replacement can satisfy it now.
      if(revision!==owner.controlRevision) {
        // No GET was issued, but this rejection can still land after the next GET starts.
        if(scope && pass?.generation===owner.discoveryGeneration && !currentWinner()) {
          witnessRetirement();
          return Promise.reject(retired());
        }
        return reauthorizeWinner(true);
      }
      const claimed=owner.discoveryClaimed;
      const overtaken=!!pass && ticket<claimed;
      const intent=pass?.intent;
      const latest=intent && (intent.startup || intent.periodic || overtaken)?currentWinner():undefined;
      const winner=matches(latest)?latest:undefined;
      const joinTick=intent?.periodic && winner && inFlight(winner) && winner.accepted!==false;
      // Only settled startup reuse can leave a fresh demand in this generation
      // behind the claimed ticket without a newer GET to satisfy that demand.
      const warm=overtaken && intent && !intent.startup && pass?.generation===owner.discoveryGeneration &&
        latest?.warmAfter!==undefined && ticket>latest.warmAfter?latest:undefined;
      // A newer pass can win while this manager resolves auth. A different
      // bearer is not permission for the obsolete manager to start another GET.
      if(pass && overtaken && !joinTick && (!warm || warm.scope!==scope)) {
        if(warm && scope)return reauthorizeWinner(false,warm).finally(()=>{
          // Only a proven fresh demand can claim a new generation here.
          if(pass.generation===warm.generation)pass.supersede?.();
        });
        pass.supersede?.();
        if(scoped)return reauthorizeWinner();
        return owner.discoveryPending?.rows??(owner.lastError?Promise.reject(retired()):Promise.resolve(primaryRows(owner.catalog)));
      }
      owner.discoveryClaimed=Math.max(ticket,claimed);
      if(pass && intent && winner) {
        const joinStartup=intent.startup && (winner.hostResult?winner.accepted===undefined:inFlight(winner));
        const warm=intent.startup && !joinStartup && (!winner.hostResult || winner.accepted===true) && fresh(winner);
        if(joinTick || joinStartup || warm) {
          if(warm)winner.warmAfter??=claimed;
          pass.generation=winner.generation;
          intent.reused=true;
          return adopt(winner);
        }
      }
      return startDiscovery();

      function startDiscovery(prepared?:Awaited<ReturnType<typeof loadOverrides>>):Promise<Catalog['models']> {
        if(revision!==owner.controlRevision)return Promise.reject(retired());
        const pending=owner.discoveryPending,previousWork=owner.discoveryWork;
        const generation=++owner.discoveryGeneration;
        if(hostRegistry){
          const credential=validCredential(key);
          const digest=credential && catalogDigest(settings.baseUrl,credential);
          const previous=catalogAuthorityStamps.get(owner),stamp=authStamp(hostRegistry);
          if(previous && (previous.digest!==digest || !stamp))owner.catalogScopeRevision++;
          if(stamp){stamp.digest=digest;catalogAuthorityStamps.set(owner,stamp);}
          else catalogAuthorityStamps.delete(owner);
        }
        if(pass)pass.generation=generation;
        const current=()=>owner.discoveryGeneration===generation && revision===owner.controlRevision && liveDiscovery(owner);
        const previous=hostState(),witness=retiredReceipt;
        retiredReceipt=undefined;
        const canLandLate=!!scope && witness?.owner.deref()===owner && witness.floor===floor &&
          witness.generation===generation-1 && witness.revision===revision &&
          (previous? witness.before?.deref()===previous:witness.before===undefined);
        let lateReceipt:DiscoveryState;
        const remaining=()=>{
          if(!current())throw retired();
          const blocked=discoveryRefusal(owner);
          if(blocked)throw blocked;
          const host=hostState();
          const ms=Math.floor(deadline-performance.now());
          if(ms<=0)throw new GatewayError('OmniRoute discovery expired before publication','timeout');
          // An older manager can install its fallback after its callback
          // rejected. Attribute only one exact retired receipt, not later errors.
          if(!pending && host && host!==previous && (host.stale || host.error || host.status==='unavailable' || host.status==='unauthenticated')) {
            // Another provider can republish OMP's entire mirrored state array.
            // A copied stale cache with no error is not a new failure of this GET.
            if(host.source==='cache' && host.status==='cached' && host.stale && host.error===undefined &&
              isDeepStrictEqual(host,previous))return ms;
            if(canLandLate && host.stale && host.error===retiredMessage &&
              (host.status==='cached' && host.source==='cache' || host.status==='unavailable' && host.source==='bundled') &&
              host===(lateReceipt??=host))return ms;
            throw new GatewayError('OmniRoute discovery expired before publication','timeout');
          }
          return ms;
        };
        owner.discoveryAttempts++;
        const controller=new AbortController();
        const {promise,resolve,reject}=Promise.withResolvers<Catalog['models']>();
        const entry:DiscoveryWork|undefined=scope?{source,scope,generation,revision,rows:promise,hostResult:pass?.hostResult}:undefined;
        // Adopt the next manager's exact result as soon as it takes ownership,
        // even if this GET hangs, rejects, or completes before the winner.
        owner.discoveryPending={rows:promise,controller,supersede:pass?.supersede,handoff(winner=reauthorizeWinner()){
          resolve(winner);
          pass?.supersede?.();
          controller.abort();
        }};
        owner.discoveryWork=entry;
        if(entry)void entry.hostResult?.then(accepted=>{entry.accepted=accepted;});
        const work=(async()=>{
          const overrides=prepared??await loadOverrides(settings.overridesFile);
          const budget=remaining();
          const payload=await fetchCatalog(budget<settings.timeoutMs?{...settings,timeoutMs:budget}:settings,key,fetchImpl,
            env.OMNIROUTE_API_KEY,controller.signal,remaining);
          remaining();
          // Never publish native rows before the hook is active. A one-shot
          // CLI may queue a late registration without ever draining it.
          const nativeChat=!pair || currentTransport()==='native' || resumeNative();
          if(!nativeChat)throw new GatewayError('OmniRoute native chat hook is not active; refusing to publish native rows','config');
          const fresh=payload.lastGood!==true;
          const catalog=mapCatalog(payload,owner.config,overrides,{
            trustedOverrides:!!settings.overridesFile && isAbsolute(settings.overridesFile),fresh,codexStandard,
          });
          if(payload.scopedResilienceReset)catalog.scopedResilienceReset=true;
          const credential=validCredential(key);
          if(store && credential){
            await applyModelPolicy(catalog,store,credential,settings.baseUrl,!fresh);
            if(fresh && settings.media)await applyVoiceDefaults(catalog,store,credential,settings.baseUrl);
            remaining();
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
          if(credential)catalogCredentials.set(catalog,catalogDigest(settings.baseUrl,credential));
          owner.catalog=catalog;
          owner.lastGood=payload.lastGood===true;
          if(!owner.lastGood)owner.lastSuccess=Date.now();
          owner.lastError=undefined;owner.lastFailure=undefined;
          if(entry)entry.published={before:hostState(),catalog};
          return primary;
        })().catch((error:unknown)=>{
          if(revision!==owner.controlRevision) {
            if(entry && owner.discoveryWork===entry && !entry.published)witnessRetirement();
            throw retired();
          }
          if(current() && !(error instanceof GatewayError && error.code==='cancelled')) {
            owner.lastError=error instanceof Error?error.message:'OmniRoute discovery failed';
            owner.lastFailure=classifyGatewayError(error);
          }
          // Throw rather than return []: OMP retains its last successful catalog.
          throw error;
        }).finally(()=>{
          if(owner.discoveryPending?.rows===promise)owner.discoveryPending=undefined;
        });
        work.then(resolve,reject);
        // A different scope must follow under the superseded callback's own guards.
        pending?.handoff(!scoped || matches(previousWork)?promise:undefined);
        return promise;
      }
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
  if(!adapter) {
    // Node lifecycle fixtures inject an adapter and cannot load OMP's Bun SDK.
    const {createOmniRouteStream}=await import('./reported-cost.ts');
    // Keep Bun-only SDK imports off the injected Node adapter path.
    const [{getAgentDir},builtins,models]=await Promise.all([
      import('@oh-my-pi/pi-utils'),import('@oh-my-pi/pi-ai/providers/register-builtins'),
      import('@oh-my-pi/pi-catalog/models').catch(optionalSdkModule),
    ]);
    if(models?.getBundledModel)codexStandard=slug=>models.getBundledModel('openai-codex',slug)?.contextWindow;
    profile=getAgentDir();
    // Bind at dispatch: a retired session ignores late stream completions.
    createStream=(target,owner)=>createOmniRouteStream({
      getSettings:()=>owner.config,
      getSessionId:()=>target.wireId??(target.synthetic?target.id:undefined),
      ownerTag:target.synthetic?undefined:sessionTag(target.id),
      isBackground:target.agent==='sub',
      getInheritedPromptCacheKey:()=>target.inheritedKey,
      getSecrets:()=>[target.id,target.wireId??'',env.OMNIROUTE_API_KEY??''],
      inputCeiling(model,key){
        const {catalog,config}=owner,meta=catalog.metadata.get(model.id);
        if(meta?.kind!=='chat' || !meta.limits || !(meta.limits.contextLength || meta.limits.maxInputTokens) ||
          model.provider!==PROVIDER || model.baseUrl!==config.baseUrl || !key)return;
        const child=target.agent==='sub' && config.routingPolicy==='context-aware';
        if(!child && model.contextWindow && model.contextWindow<=meta.limits.contextWindow)return;
        const credential=validCredential(key);
        if(!credential || !preservesWireId(model) || catalogCredentials.get(catalog)!==catalogDigest(config.baseUrl,credential))return;
        const row=catalog.models.find(row=>row.kind==='chat' && row.id===model.id && row.api===model.api);
        if(!row)return;
        const maximum=row.maxContextWindow??row.contextWindow;
        if(child || !model.contextWindow || model.contextWindow>maximum)return maximum;
      },
      allowsMedia(model,key,video,audio,unsupported){
        const {catalog,config,routes}=owner,host=routes.registry;
        if(unsupported || !host || !config.multimodal || model.baseUrl!==config.baseUrl || !target.inspection.binding ||
          !catalogAccepted(owner,catalog,host) || providerDisabled(host,PROVIDER) ||
          catalogCredentials.get(catalog)!==catalogDigest(config.baseUrl,key))return false;
        const installed=routes.guard.confirm();
        if(!installed || !sameDiscoveryScope(installed,sourcePair))return false;
        const row=catalog.models.find(candidate=>candidate.kind==='chat' && candidate.id===model.id);
        if(row?.api==='openai-completions')return !audio && video && row.input.includes('video');
        return row?.api==='openai-responses' && row.input.includes('audio') && (!video || hasVerifiedVideoRead(row));
      },
      onRequest:target.inspection.record,
      accounting:(model,options,retention)=>{
        const {inspection}=target,signal=inspection.diagnosticSignal;
        // Exclude judges, advisors, warmers, detached requests, compactors and
        // 19.8.12+ one-off calls from primary diagnostics, even when they reuse the primary wire ID.
        const primary=target.agent==='main' && options.sessionId===target.wireId && !options.parentSessionId &&
          !options.parentProviderSessionState && !!options.providerSessionState && !!options.stallSignal && !options.oneOff;
        const capture=primary?provider.activity?.capture(inspection,model,retention):undefined;
        // Consecutive turns can share a wire and diagnostic signal.
        const revision=foregroundRevision,host=primary?owner.routes.registry:undefined;
        const generation=host?.authStorage?.credentials?.generation;
        return (row,key,wire)=>{
          if(signal?.aborted===false)provider.activity?.observe(inspection,row,key,wire,capture,
            primary && revision===foregroundRevision && model.baseUrl===owner.config.baseUrl &&
            generation===host?.authStorage?.credentials?.generation);
        };
      },
      wrapFetch:config.leases?(base,id,wire)=>wrapLeaseFetch(base,wire && target.wireId && wire!==target.wireId?
        undefined:target.inspection.diagnosticSignal,owner.config.baseUrl,id):undefined,
    },builtins);
    session.stream=createStream(session,state);
    const {generateOmniRouteImage}=await import('./images.ts');
    const generateImage:ImageHook=async(model,request,options)=>
      generateOmniRouteImage(imageGateway(model,state.routes,cli),model,request,options);
    registration.generateImage=generateImage;
    pair={generateImage,stream:(model,context,options)=>route(model,options)(model,context,options)};
    hooks.add(pair.stream!);
    imageInstalls.set(generateImage,pair.stream!);
    const {getCustomApi}=await import('@oh-my-pi/pi-ai');
    // Standalone hosts may omit SDK subpaths; package CLIs can also expose
    // a separate, unrelated SDK hook table.
    const table=await import('@oh-my-pi/pi-ai/provider-hooks').catch(optionalSdkModule);
    if(table) {
      hookTable=table;
      readHook=()=>table.getProviderHooks(PROVIDER)?.stream;
      const cascade=await import('@oh-my-pi/pi-catalog/compat/cascade').catch(optionalSdkModule);
      if(typeof cascade?.onCascadeRulesChange==='function') {
        watchNativeClear(table,cascade,getCustomApi);
        // Witness even an offline native install without enabling a search backend.
        registration.rules??={};
      }
    }
    if(config.multimodal) {
      // OpenAI/Codex Responses audio decoder limits (60 MiB against 64 MiB cap at 48 kB/s).
      registration.rules={
        ...registration.rules,
        'decoded-audio-byte-budget':60*1024*1024,
        'decoded-audio-bytes-per-second':48_000,
      };
    }
    const websocketOptIn=config.codexWebsockets===true || (typeof config.overridesFile==='string' && isAbsolute(config.overridesFile));
    if(websocketOptIn && (typeof pi.supportsCatalogRule!=='function' || pi.supportsCatalogRule('supports-websockets')===true)) {
      // Each Responses model still opts in separately via `preferWebsockets`.
      registration.rules={...registration.rules,'supports-websockets':true};
    }
    const optionalRules=filterOptionalCatalogRules(pi,OPTIONAL_CATALOG_RULES,registration.rules);
    if(optionalRules)registration.optionalRules=optionalRules;
    const {readModelCache}=await import('@oh-my-pi/pi-catalog/model-cache');
    cached=readModelCache(PROVIDER,0,Date.now)?.models;
    if(speechProvider)cachedSpeech=()=>readModelCache(speechProvider,0,Date.now)?.models;
    // A one-shot CLI never drains again. This sentinel alias survives replacement of
    // the shared hook, and is removed by the host on source clear.
    const alias=`omniroute-source-${randomUUID()}`;
    const sentinel:NonNullable<ProviderConfig['streamSimple']>=()=>{throw new Error('OmniRoute sentinel API cannot be invoked directly.');};
    pi.registerProvider(PROVIDER,{api:alias,streamSimple:sentinel});
    const registered=()=>getCustomApi(alias)?.streamSimple===sentinel;
    const effectiveRules=registration.rules || registration.optionalRules
      ? {...registration.optionalRules,...registration.rules}
      : undefined;
    if(table && effectiveRules)cliHook={table:table.getProviderHooks,alias,stream:pair.stream!,generateImage,registered,rules:effectiveRules};
    let observed=false;
    liveSource=()=>{
      if(cli && !cli.active)return false;
      if(registered())observed=true;
      else if(observed || cliHook && installedHooks.has(cliHook.stream))return false;
      return true;
    };
  }
  const launchKey=env.OMNIROUTE_API_KEY;
  const sourcePair:DiscoveryPair={fetcher:registration.fetchDynamicModels!,search:registration.webSearch!,baseUrl:config.baseUrl,profile};
  if(launchKey)rememberLaunchAuthority(sourcePair,catalogDigest(config.baseUrl,launchKey));
  rememberDiscovery(sourcePair,pi,cliHook);
  if(session.stream)cli=new CliOwner(session,config.baseUrl,liveSource,cached,cliHook);
  // The models CLI drains factory registrations just once. Give the projection
  // its own OMP cache, but never start discovery from it: the primary manager
  // may have a cache hit or be shadowed by models.yml.
  if(speechProvider)registerCompanion(pi,speechProvider,{
    baseUrl:registration.baseUrl,apiKey:registration.apiKey,authHeader:true,api:'openai-speech',
    // Match the primary's credential lookup policy. An overriding config key
    // would skip OMP's login lookup and race ahead of primary discovery.
    // The two OMP pools stay separate; never copy the primary's login key.
    ...(login && !login.preferEnvironment?{oauth:{...login.oauth,name:`${PROVIDER} · Shared-ID speech`}}:{}),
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
  function registerPrimary(hooks?:ProviderConfig) {
    // OMP treats apiKey beside oauth as a fallback. Until sign-in binds this
    // profile, publish them separately so unrelated stored keys cannot win.
    if(login?.preferEnvironment)pi.registerProvider(PROVIDER,{oauth:login.oauth});
    const oauth=login?.preferEnvironment?undefined:login?.oauth;
    pi.registerProvider(PROVIDER,hooks || oauth?{...registration,...hooks,oauth}:registration);
  }
  registerPrimary(pair);

  function currentTransport():'native'|'lost' {
    // Factory registrations drain before discovery. A separately loaded SDK
    // may never see the host table, so absence alone isn't evidence of loss.
    const hook=readHook?.();
    if(registry && hookTable && hookTable.getProviderHooks(PROVIDER)?.generateImage===registration.generateImage) {
      state.routes.guard.witnessedHook=hookTable.getProviderHooks;
    }
    if(hook && hookTable && hooks.has(hook)) {
      installedHooks.set(hook,hookTable.getProviderHooks);
      witnessedHook=true;
      if(registry)state.routes.guard.witnessedHook=hookTable.getProviderHooks;
      return 'native';
    }
    return witnessedHook?'lost':'native';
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
    pi.registerProvider(PROVIDER,witnessedHook
      ? {...pair,rules:registration.rules??{},...(registration.optionalRules?{optionalRules:registration.optionalRules}:{})}
      : pair);
    return currentTransport()==='native';
  }
  function ensureNative(force=false):boolean {
    return state.routes.guard.registered && ((!force || witnessedHook) && currentTransport()==='native' || resumeNative());
  }
  function syncModels(ctx:ExtensionContext,beforeTurn=false):void {
    if(beforeTurn && !state.routes.sessions.has(session)){
      bindWarmPeer(ctx);
      return;
    }
    if(!pair || !state.routes.guard.registered || providerDisabled(ctx.modelRegistry,PROVIDER))return;
    const installed=currentTransport();
    const selected=ctx.models.current();
    if(selected?.provider===PROVIDER)state.routes.remember(selected);
    if(beforeTurn && installed==='native')return;
    const models=ctx.modelRegistry.getProviderModels(PROVIDER);
    for(const model of models)state.routes.remember(model);
    if(installed!=='native')resumeNative();
  }
  function detach(nextRegistry?:ExtensionContext['modelRegistry'],retiringContext?:ExtensionContext,reloading=false):void|Promise<void> {
    if(retiringContext)bindWarmPeer(retiringContext);
    cli?.detach();
    cli=undefined;
    const routes=state.routes;
    const final=routes.sessions.size===1 && routes.sessions.has(session);
    if(reloading && registry && registry!==nextRegistry){
      const manager=session.registration?.manager??retiringContext?.sessionManager;
      parkReloadWireSession(manager,session);
      const activity=!session.synthetic?provider.activity?.snapshotReload():undefined;
      if(manager && activity)reloadActivities.set(manager,{at:Date.now(),baseUrl:state.config.baseUrl,id:session.id,activity});
      if(final)reloadStates.set(registry,{
        at:Date.now(),
        baseUrl:state.config.baseUrl,
        configJson:JSON.stringify(state.config),
        history:state.history.snapshot(),
        catalog:structuredClone(state.catalog),
        catalogDigest:catalogCredentials.get(state.catalog),
        lastGood:state.lastGood,
        lastSuccess:state.lastSuccess,
      });
    }
    if(final && !nextRegistry)search?.clear();
    const reattaching=!!registry && registry===nextRegistry;
    let restoreAcceptance:Promise<void>|undefined;
    const host=registry,owner=state;
    const attached=routes.sessions.has(session)?session.registration:undefined;
    const departing=attached?.cwd??retiringContext?.cwd;
    if(!reattaching && !final && host && routes.registry===host && routes.guard.confirm()===sourcePair && routes.guard.canRestore() &&
      (attached || retiringContext?.modelRegistry===host &&
        retiringContext.sessionManager.getCwd?.()===retiringContext.cwd && routes.ownsDiscoveryPeer(sourcePair,retiringContext.cwd))){
      for(const peer of routes.sessions){
        const handoff=peer.registration;
        if(peer===session || !peer.inspection.binding || !handoff || handoff.cwd!==departing ||
          handoff.manager?.getCwd && handoff.manager.getCwd()!==departing || !sameDiscoveryScope(handoff.callbacks,sourcePair))continue;
        const carry=carryCatalogAcceptance(owner,host);
        const digest=catalogCredentials.get(owner.catalog);
        const stamp=catalogAuthorityStamps.get(owner);
        // Reinstall without unregistering: OMP keeps the live rows and receipt.
        invalidateDiscovery(owner);
        handoffCompanions(host,pi,handoff.api,sourcePair);
        handoff.restore();
        if(carry && digest && stamp?.digest===digest && routes.guard.confirm()===handoff.callbacks) {
          const epoch=routes.guard.witness(handoff.callbacks);
          // The host can change an override without changing credential generation.
          // Check the discovery bearer without recording affinity or another catalog GET.
          restoreAcceptance=host.authStorage.keys.peek(PROVIDER).then(key=>{
            const live=authStamp(host);
            if(key && epoch && live?.auth===stamp.auth && live.generation===stamp.generation && live.source===stamp.source &&
              routes.guard.confirm()===handoff.callbacks && routes.guard.witness(handoff.callbacks)===epoch &&
              peer.inspection.binding && routes.sessions.has(peer) && !providerDisabled(host,PROVIDER) &&
              catalogAuthorityStamps.get(owner)===stamp && catalogDigest(owner.config.baseUrl,key)===digest)carry();
          },()=>{});
        }
        break;
      }
    }
    routes.retireDiscoveryPeer(sourcePair);
    const survivor=!nextRegistry && final && pair && routes.guard.registered?nativeSurvivor(routes):undefined;
    const unregister=survivor && routes.guard.canRestore();
    if(final && registry && registry===nextRegistry) {
      // A same-registry transition keeps the old manager's handoff.
      state.discoveryClaimed=++state.discoveryStarted;
      state.discoveryGeneration++;
      state.discoveryPending?.supersede?.();
    } else if(final || !registry || !attached && routes.guard.owns(sourcePair))invalidateDiscovery(state);
    // A sibling may still be resolving the key or awaiting the live source.
    // The session's lifecycle retires its UI independently of registry work.
    routes.detach(session,reattaching);
    session.inspection.detach(reloading);
    provider.doctorChecks=undefined;
    session.selected=undefined;
    resetWireSession(session);
    if(registry && final && !reattaching) {
      registries.delete(registry);
      if(survivor) {
        // Auth may already have resolved before a request queued for a slot.
        // Sever this source's association before restoring the shared hook,
        // so the host's subsequent source clear cannot remove it again.
        if(unregister)registry.unregisterProvider(PROVIDER);
        survivor.ensureNative!(true);
      }
    }
    return restoreAcceptance;
  }
  function attach(ctx:ExtensionContext):void {
    const owner=registries.get(ctx.modelRegistry);
    if(owner)state=owner;
    else {
      if(registry && registry!==ctx.modelRegistry)state=initialState();
      const parked=reloadStates.get(ctx.modelRegistry);
      if(parked){
        reloadStates.delete(ctx.modelRegistry);
        if(Date.now()-parked.at<reloadStateTtlMs && parked.baseUrl===state.config.baseUrl){
          state.history.restore(parked.history);
          if(parked.activity)pendingActivityRestores.set(state,parked.activity);
          if(parked.configJson===JSON.stringify(state.config)){
            state.catalog=parked.catalog;
            if(parked.catalogDigest)catalogCredentials.set(state.catalog,parked.catalogDigest);
            state.lastGood=parked.lastGood;
            state.lastSuccess=parked.lastSuccess;
          }
        }
      }
      registries.set(ctx.modelRegistry,state);
    }
    cli?.detach();
    cli=undefined;
    registry=ctx.modelRegistry;
    if(state.routes.registry!==registry) {
      const attached=state;
      const host=registry;
      attached.routes.guard.start(host,sourcePair,()=>{
        invalidateDiscovery(attached);
        if(catalogAuthorityStamps.delete(attached))attached.catalogScopeRevision++;
        for(const peer of attached.routes.sessions)peer.inspection.cancelDiagnostics();
        // Native hooks are process-wide. Repair a separate live registry
        // outside the mirror callback, never register during mirror delivery.
        queueMicrotask(()=>nativeSurvivor(attached.routes)?.ensureNative?.(true));
      },()=>{
        if(pair)for(const row of host.getProviderModels(PROVIDER))attached.routes.remember(row);
      });
    }
    session=newSession(ctx);
    restoreReloadWireSession(ctx.sessionManager,session);
    restoreReloadLease(ctx.sessionManager,session.inspection.diagnosticSignal,state.config.baseUrl,state.config.leases);
    if(createStream) {
      const attached=state,{inheritedKey}=session;
      session.stream=createStream(session,attached);
      session.child=id=>childSession(id,attached,inheritedKey);
    }
    if(pair)session.ensureNative=ensureNative;
    const routes=state.routes;
    session.registration={callbacks:sourcePair,api:pi,manager:ctx.sessionManager,cwd:ctx.cwd,restore(){
      registerPrimary(pair);
      routes.image=registration.generateImage;
    }};
    state.routes.image=registration.generateImage;
    state.routes.attach(registry,session);
    const parkedActivity=ctx.sessionManager && !session.synthetic?reloadActivities.get(ctx.sessionManager):undefined;
    if(parkedActivity){
      if(Date.now()-parkedActivity.at>=reloadStateTtlMs || parkedActivity.baseUrl!==state.config.baseUrl)reloadActivities.delete(ctx.sessionManager);
      else if(parkedActivity.id===session.id){
        reloadActivities.delete(ctx.sessionManager);
        provider.activity?.restoreReload(parkedActivity.activity);
      }
    }else{
      const restoredActivity=pendingActivityRestores.get(state);
      if(restoredActivity){
        pendingActivityRestores.delete(state);
        provider.activity?.restoreReload(restoredActivity);
      }
    }
  }
  function readiness(ctx:ExtensionContext):boolean {
    const selected=ctx.models.current();
    if(registry && !state.routes.guard.registered)return false;
    // v6-session resume guard: sessions persisted before v7.0 may reference retired omniroute-chat.
    if(selected?.provider===PROVIDER && selected.api==='omniroute-chat')return false;
    if(pair)return currentTransport()==='native';
    return true;
  }
  function sourceWitness(ctx:ExtensionContext):object|undefined {
    const host=ctx.modelRegistry,{routes}=state;
    if(!session.inspection.binding || registry!==host || routes.registry!==host || !routes.sessions.has(session) ||
      !session.registration || session.registration.manager!==ctx.sessionManager || session.registration.cwd!==ctx.cwd ||
      (ctx.sessionManager?.getCwd && ctx.sessionManager.getCwd()!==ctx.cwd) || providerDisabled(host,PROVIDER))return;
    if(!host.subscribeMirror)return host.getProviderWebSearch?.(PROVIDER)===sourcePair.search || !!adapter && !host.getProviderWebSearch?sourcePair:undefined;
    const installed=routes.guard.confirm();
    if(!installed || !sameDiscoveryScope(installed,sourcePair))return;
    for(const peer of routes.sessions)if(peer.registration?.callbacks===installed && peer.inspection.binding &&
      peer.registration.cwd===ctx.cwd && (!peer.registration.manager?.getCwd || peer.registration.manager.getCwd()===ctx.cwd))
      return routes.guard.witness(installed);
    if(routes.ownsDiscoveryPeer(installed,ctx.cwd))return routes.guard.witness(installed);
  }
  const provider:Registration={
    get state(){return state;},get inspection(){return session.inspection;},speechProvider,attach,detach,syncModels,readiness,
    sourceWitness,ownsSource:ctx=>!!sourceWitness(ctx),
    ownsCatalog(key) {
      return catalogCredentials.get(state.catalog)===catalogDigest(state.config.baseUrl,key);
    },
    catalogAuthority(ctx,catalog) {
      if(!provider.ownsSource(ctx))return 'unknown';
      const stamp=catalogAuthorityStamps.get(state),known=catalogCredentials.get(catalog);
      if(!stamp?.digest || !known)return 'unknown';
      const live=authStamp(ctx.modelRegistry);
      // The host exposes no synchronous revision for runtime key overrides.
      if(!live || live.source==='runtime' || stamp.auth!==live.auth || stamp.generation!==live.generation || stamp.source!==live.source)return 'unknown';
      return stamp.digest===known?'current':'different';
    },
    ownsDiagnostics(ctx) {
      if(provider.ownsSource(ctx))return true;
      if(!registry || registry!==ctx.modelRegistry || !state.routes.sessions.has(session) ||
        session.registration?.manager!==ctx.sessionManager || providerDisabled(registry,PROVIDER))return false;
      const installed=state.routes.guard.confirm();
      return !!installed && sameDiscoveryScope(installed,sourcePair);
    },
    wireSessionId(ctx) {
      if(!registry)return ctx.sessionManager?.getSessionId?.();
      return registry===ctx.modelRegistry && session.registration?.manager===ctx.sessionManager?state.routes.wireId(session):undefined;
    },
    resetWireSession(){resetWireSession(session);},
    compacting(id){session.compactingId=id;},
    foreground(active){foregroundRevision++;session.foreground=active;session.compactingId=undefined;},
  };
  return provider;
}
