import type {Model,StreamOptions} from '@oh-my-pi/pi-ai';
import type {ExtensionAPI,ExtensionContext,ProviderConfig} from '@oh-my-pi/pi-coding-agent';
import {PROVIDER} from './catalog.ts';
import type {RequestInspection} from './history.ts';
import {cliOwner,sameDiscoveryScope,sharedOwners,type CliOwner,type DiscoveryPair} from './registration-owners.ts';
import {providerDisabled,RegistryGuard} from './registry-guard.ts';

export type NativeHook=NonNullable<ProviderConfig['stream']>;
export type ImageHook=NonNullable<ProviderConfig['generateImage']>;
export type ChatStream=NativeHook;
export type RouteOptions=Pick<StreamOptions,'sessionId'|'parentSessionId'|'promptCacheKey'|'providerSessionState'|'parentProviderSessionState'|'stallSignal'|'initiatorOverride'>;
type StateMap=NonNullable<StreamOptions['providerSessionState']>;
export interface Session {
  id:string;
  wireId?:string;
  compactingId?:string;
  inheritedKey?:string;
  child?:(id:string)=>Session;
  foreground?:boolean;
  stateful?:boolean;
  ownedMap?:WeakRef<StateMap>;
  wireState?:{map:StateMap;key:string;close():void};
  ensureNative?:(force?:boolean)=>boolean;
  registration?:{callbacks:DiscoveryPair;api:ExtensionAPI;manager:ExtensionContext['sessionManager'];cwd:string;restore():void};
  synthetic:boolean;
  agent:ExtensionContext['agent']['kind'];
  selected?:()=>Model|undefined;
  imageTextOnly?:(id:string)=>boolean;
  inspection:RequestInspection;
  stream?:ChatStream;
}

type Registry=ExtensionContext['modelRegistry'];
type Resolver=NonNullable<Model['resolveHeaders']>;
const routing=sharedOwners('sessions',()=>({
  active:new Set<WeakRef<SessionRoutes>>(),
  known:new WeakSet<object>(),
  // OMP clears the same map on /fresh and /clear. Its owner survives the
  // wire reset, but a retained map must not keep a retired session alive.
  mapOwners:new WeakMap<StateMap,WeakRef<Session>>(),
  guards:new WeakMap<Resolver,{owner:WeakRef<SessionRoutes>;resolve:Resolver}>(),
  reloadWires:new WeakMap<object,{id:string;wireId?:string;stateful?:boolean;map?:WeakRef<StateMap>;at:number}>(),
  wireBinding:0,
}));
const {active,known,mapOwners,guards,reloadWires}=routing;
const reloadWireTtlMs=30_000;
const uuidV7=/^[\da-f]{8}-[\da-f]{4}-7[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i;
const magicEditSession=/^magic-edit:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const snowflake=process.versions.bun?(await import('@oh-my-pi/pi-utils')).Snowflake:undefined;

export function isMagicEditSessionId(value:string|undefined):boolean {
  return typeof value==='string' && magicEditSession.test(value);
}

// OMP appends a hexadecimal Snowflake to /tan and one-shot side requests.
// Routing and sticky metadata must recognize exactly the same parent.
export function auxiliaryOwner(id:string|undefined,kind?:'tan'|'side'):string|undefined {
  if(!id)return;
  const suffix=/:(tan|side):([^:]+)$/.exec(id);
  if(suffix?.index && (!kind || kind===suffix[1]) && snowflake?.valid(suffix[2]))return id.slice(0,suffix.index);
}

export function resetWireSession(session:Session):void {
  const binding=session.wireState;
  if(binding && binding.map.get(binding.key)===binding)binding.map.delete(binding.key);
  session.wireState=undefined;
  session.wireId=undefined;
  session.compactingId=undefined;
  session.foreground=false;
  session.inspection.cancelDiagnostics();
}

// /fresh closes the provider state in place, without switching transcripts.
// A delayed close of an old binding must not invalidate its replacement.
function trackPrimary(session:Session,id:string,map:StateMap):void {
  const binding={map,key:`omniroute:wire:${++routing.wireBinding}`,close(){
    if(session.wireState===binding)resetWireSession(session);
  }};
  map.set(binding.key,binding);
  session.wireState=binding;
  if(!session.stateful) {
    mapOwners.set(map,new WeakRef(session));
    session.ownedMap=new WeakRef(map);
    session.stateful=true;
  }
  session.wireId=id;
  session.foreground=false;
}

export function parkReloadWireSession(manager:object|undefined,session:Session):void {
  if(!manager || session.synthetic || (!session.stateful && !session.wireId))return;
  reloadWires.set(manager,{
    id:session.id,wireId:session.wireId,stateful:session.stateful,
    map:session.wireState?new WeakRef(session.wireState.map):session.ownedMap,at:Date.now(),
  });
}

export function restoreReloadWireSession(manager:object|undefined,session:Session):void {
  if(!manager || session.synthetic)return;
  const saved=reloadWires.get(manager);
  if(!saved)return;
  if(Date.now()-saved.at>=reloadWireTtlMs){reloadWires.delete(manager);return;}
  if(saved.id!==session.id)return;
  reloadWires.delete(manager);
  const map=saved.map?.deref();
  if(saved.wireId){
    if(map)trackPrimary(session,saved.wireId,map);
    else{
      if(saved.stateful)session.stateful=true;
      session.wireId=saved.wireId;
    }
    return;
  }
  if(saved.stateful){
    session.stateful=true;
    if(map){
      mapOwners.set(map,new WeakRef(session));
      session.ownedMap=new WeakRef(map);
    }
  }
}

export function nativeRow(model:Model|undefined):boolean {
  return model?.provider===PROVIDER && (model.kind??'chat')==='chat';
}

// OMP resolves the snapshot's headers before both simple option mapping and
// raw dispatch. Check after the async resolver, including for retained rows.
function guardHeaders(resolve:Resolver,owner:WeakRef<SessionRoutes>,image:boolean):Resolver {
  const previous=guards.get(resolve);
  if(previous?.owner===owner)return resolve;
  resolve=previous?.resolve??resolve;
  const guarded:Resolver=async function(this:unknown,signal) {
    const headers=await resolve.call(this,signal);
    const routes=owner.deref();
    if(image) {
      if(!routes?.guard.registered)throw new Error('OmniRoute image source is no longer active.');
    } else if(!routes?.guard.registered || !routes.sessions.values().next().value?.ensureNative?.()) {
      throw new Error('OmniRoute cannot protect native chat; refusing dispatch.');
    }
    return headers;
  };
  guards.set(guarded,{owner,resolve});
  return guarded;
}

export function* activeRoutes(includeUnverified=false) {
  for(const ref of active) {
    const routes=ref.deref();
    if(!routes)active.delete(ref);
    else if(includeUnverified || routes.guard.registered)yield routes;
  }
}

// OMP resolves authorization by shallow-copying the row before dispatch. Its
// identity and cost objects still identify that registry's model snapshot.
function sameRow(row:Model|undefined,model:Model):boolean {
  return !!row && row.provider===PROVIDER && model.provider===PROVIDER &&
    row.id===model.id && row.api===model.api && row.baseUrl===model.baseUrl &&
    (row===model || !!row.identity && row.identity===model.identity || row.cost===model.cost);
}
function recognized(keys:WeakSet<object>,model:Model):boolean {
  return keys.has(model) || keys.has(model.identity) || keys.has(model.cost);
}

export class SessionRoutes {
  readonly sessions=new Set<Session>();
  readonly guard=new RegistryGuard();
  readonly #models=new WeakSet<object>();
  readonly #discoveryPeers=new WeakMap<DiscoveryPair,{cwd:string;epoch:object}>();
  readonly #ref=new WeakRef(this);
  #registry?:Registry;
  readonly baseUrl:string;
  image?:ImageHook;
  constructor(baseUrl:string){this.baseUrl=baseUrl;}

  get registry():Registry|undefined {return this.#registry;}
  attach(registry:Registry,session:Session):void {
    this.#registry=registry;
    this.sessions.add(session);
    if(session.stream)active.add(this.#ref);
  }
  detach(session:Session,reattaching:boolean):void {
    this.sessions.delete(session);
    session.stateful=false;
    if(!this.sessions.size && !reattaching) {
      active.delete(this.#ref);
      this.guard.stop();
      this.#registry=undefined;
      this.image=undefined;
    }
  }
  #hostedCwd(pair:DiscoveryPair):string|undefined {
    let cwd:string|undefined;
    for(const {registration,inspection} of this.sessions) {
      if(!registration || !inspection.binding || !sameDiscoveryScope(registration.callbacks,pair))continue;
      if(!registration.cwd || (registration.manager?.getCwd && registration.manager.getCwd()!==registration.cwd) ||
        cwd!==undefined && cwd!==registration.cwd)return;
      cwd=registration.cwd;
    }
    return cwd;
  }
  bindDiscoveryPeer(pair:DiscoveryPair,expectedCwd?:string):boolean {
    if(!pair.profile)return false;
    const epoch=this.guard.witness(pair),cwd=this.#hostedCwd(pair);
    if(!epoch || !cwd || expectedCwd!==undefined && cwd!==expectedCwd)return false;
    this.#discoveryPeers.set(pair,{cwd,epoch});
    return true;
  }
  ownsDiscoveryPeer(pair:DiscoveryPair,cwd:string):boolean {
    const peer=this.#discoveryPeers.get(pair);
    return !!peer && peer.cwd===cwd && peer.epoch===this.guard.witness(pair) && this.#hostedCwd(pair)===cwd;
  }
  retireDiscoveryPeer(pair:DiscoveryPair):void {
    this.#discoveryPeers.delete(pair);
  }
  remember(model:Model):void {
    const image=model.provider===PROVIDER && model.kind==='image';
    if((image || nativeRow(model)) && model.resolveHeaders)model.resolveHeaders=guardHeaders(model.resolveHeaders,this.#ref,image);
    this.#models.add(model).add(model.cost);
    known.add(model).add(model.cost);
    if(model.identity) {
      this.#models.add(model.identity);
      known.add(model.identity);
    }
  }
  owns(model:Model):boolean {
    if(recognized(this.#models,model))return true;
    // Picker-only discovery need not pass through the extension's syncModels.
    const current=this.#registry?.find(PROVIDER,model.id);
    if(current && sameRow(current,model)){this.remember(current);return true;}
    for(const session of this.sessions)if(sameRow(session.selected?.(),model))return true;
    return false;
  }
  mirrors(model:Model,kind:'chat'|'image'):boolean {
    const row=this.#registry?.find(PROVIDER,model.id);
    return model.provider===PROVIDER && !!row && row.id===model.id && row.api===model.api &&
      row.baseUrl===model.baseUrl && (row.kind??'chat')===kind;
  }
  wireId(session:Session):string|undefined {
    const id=session.wireId;
    if(!id || !this.guard.registered || !this.sessions.has(session))return undefined;
    for(const other of this.sessions)if(other!==session && matches(other,id))return undefined;
    return id;
  }
}

export interface ImageGateway {
  readonly baseUrl:string;
  readonly imageTextOnly?:Session['imageTextOnly'];
  live():boolean;
}

function attachedImageGateway(routes:SessionRoutes):ImageGateway {
  // The registry's own callback changes synchronously on removal or replacement,
  // even if another registration immediately restores the same endpoint.
  const registry=routes.registry;
  const source=registry?.getProviderWebSearch?.(PROVIDER);
  return {baseUrl:routes.baseUrl,imageTextOnly:routes.sessions.values().next().value?.imageTextOnly,
    live:()=>!!registry && routes.registry===registry && routes.guard.registered &&
    registry.getProviderWebSearch?.(PROVIDER)===source && !providerDisabled(registry,PROVIDER)};
}

// Pin the selected owner, not the latest process-wide hook or just a matching URL.
export function imageGateway(model:Model,owner:SessionRoutes,source?:CliOwner):ImageGateway {
  for(const routes of activeRoutes())if(routes.owns(model))return attachedImageGateway(routes);
  if(!recognized(known,model)) {
    const mirror=owner.guard.registered && owner.mirrors(model,'image');
    const cli=cliOwner(model,mirror);
    if(cli===undefined && mirror)return attachedImageGateway(owner);
    // A standalone CLI can expose a different cache view from the extension SDK.
    const selected=cli===undefined && source?.live()?source:cli;
    if(selected)return {baseUrl:selected.baseUrl,imageTextOnly:selected.session.imageTextOnly,live:()=>selected.active && selected.live()};
  }
  throw new Error('OmniRoute cannot verify the image source; refusing dispatch.');
}

function matches(session:Session,id:string):boolean {
  return session.wireId===id || session.id===id;
}
function refuse():never {
  throw new Error('OmniRoute cannot safely identify the request session; refusing dispatch.');
}

// Detached auto-learn has its own UUID and state map. Only the live parent
// map can identify its owner; cache affinity and a UUID are not enough.
function routeDetached(model:Model,id:string|undefined,parent:string|undefined,map:StateMap|undefined,parentMap:StateMap):Session {
  if(!id || !uuidV7.test(id) || !parent || id===parent || !map || mapOwners.has(map))return refuse();
  const source=mapOwners.get(parentMap)?.deref();
  const binding=source?.wireState;
  if(!source?.child || source.agent!=='main' || source.wireId!==parent || !binding ||
    binding.map!==parentMap || parentMap.get(binding.key)!==binding)return refuse();
  let proven=false;
  for(const routes of activeRoutes()) {
    for(const session of routes.sessions) {
      if(matches(session,id))return refuse();
      if(!matches(session,parent))continue;
      if(proven || session!==source || !routes.owns(model))return refuse();
      proven=true;
    }
  }
  // Leave both provider state and credentials with OMP; only the inspection
  // binding changes. A capture never becomes a primary or claims its map.
  return proven?source.child(id):refuse();
}

// A string denotes a worker-only child: its inspection lives for one request.
export function routeSession(model:Model,options:RouteOptions|undefined,owner:SessionRoutes):Session|string {
  const id=options?.sessionId,parent=options?.parentSessionId;
  const map=options?.providerSessionState,parentMap=options?.parentProviderSessionState;
  if(parentMap!==undefined)return routeDetached(model,id,parent,map,parentMap);
  // Only OMP's main loop adds RequestTrace's stall signal. Advisors share
  // the provider map and judges can carry the same ID and metadata.
  const hasStallSignal=!!options?.stallSignal;
  const loop=!!(map && !parent && hasStallSignal);
  const marker=loop?-1:id?.lastIndexOf(':side:')??-1;
  const primary=marker<0?id:id?.slice(0,marker);
  if(marker>=0 && (!primary || parent && parent!==primary))return refuse();
  const previous=map && mapOwners.get(map)?.deref();
  const mapped=previous?.stateful?previous:undefined;
  if(id && /^magic-edit:/i.test(id) && (hasStallSignal || parent || !isMagicEditSessionId(id) || mapped || (map && mapOwners.has(map)))) {
    return refuse();
  }
  const magicEdit=!!(map && !parent && !hasStallSignal && !mapped && !mapOwners.has(map) && isMagicEditSessionId(id));
  const tan=map && marker<0 && id?.includes(':tan:')?id:undefined;
  const tanOwner=tan?auxiliaryOwner(id,'tan'):undefined;
  const candidates:Session[]=[];
  let identified=false,knownTanParent=false;
  for(const routes of activeRoutes()) {
    const owns=routes.owns(model);
    for(const session of routes.sessions) {
      if(primary && matches(session,primary))identified=true;
      if(tanOwner && matches(session,tanOwner))knownTanParent=true;
      if(owns && (!mapped || mapped===session))candidates.push(session);
    }
  }
  if(!candidates.length) {
    if(recognized(known,model))return refuse(); // Retired registry.
    if(identified || mapped)return refuse();
    // A direct CLI call also arrives without a map and OMP supplies a random
    // inference UUID. Its discovery provenance takes precedence over a clone.
    const mayMirror=owner.guard.registered && owner.mirrors(model,'chat');
    const cli=cliOwner(model,mayMirror);
    if(cli!==undefined)return cli?.session??refuse();
    // Worker mirrors invoke the captured registration with a cloned row and
    // an OMP-minted session ID, not streamSimple's anonymous inference UUID.
    if(mayMirror && !map && id && primary && uuidV7.test(primary))return id;
    return refuse();
  }
  const direct=primary?candidates.filter(session=>matches(session,primary)):[];
  if(identified && !direct.length)return refuse(); // Registry and session disagree.
  // An untraced detached UUID must not borrow an attached session through
  // prompt-cache affinity, even when the two share a configured gateway.
  if(map && !mapped && !loop && !direct.length && id && uuidV7.test(id) &&
    (parent || options?.promptCacheKey && options.promptCacheKey!==id))return refuse();
  // /tan inherits the parent's cache affinity, but uses a new provider map
  // without a Task session_start. Never adopt that map or the current hook's owner.
  if(map && tan && !direct.length) {
    if(!tanOwner || mapOwners.has(map) || !options?.stallSignal || parent && parent!==tanOwner)return refuse();
    if(!knownTanParent) {
      // /fresh rotates the UUID without notifying the transcript. Only a
      // traced clone copying that UUID as its cache affinity can use this gap.
      if(!loop || !uuidV7.test(tanOwner) || options.promptCacheKey!==tanOwner)return refuse();
      const reset=candidates.filter(session=>session.agent==='main' && !session.synthetic && session.stateful && !session.wireId);
      if(reset.length!==1 || !reset[0].child)return refuse();
      return reset[0].child(tan);
    }
    const parents=candidates.filter(session=>matches(session,tanOwner));
    if(parents.length!==1)return refuse();
    const source=parents[0];
    // Only a first turn on resume may rely on the transcript instead of a pin.
    if(!source.child || (source.wireId??(source.synthetic || source.stateful?undefined:source.id))!==tanOwner)return refuse();
    return source.child(tan);
  }
  let targets=direct;
  if(!map && !parent && marker>=0 && options?.initiatorOverride==='agent' && auxiliaryOwner(id,'side')===primary) {
    // Legacy handoff has no map. A reset transcript's old ID isn't evidence
    // of its current wire ID; use the active compaction, not a fallback owner.
    targets=candidates.filter(session=>session.wireId===primary || !session.wireId &&
      (session.compactingId===primary || !session.stateful && !session.compactingId && session.id===primary));
    if(!targets.length)return refuse();
  }
  if(!targets.length && parent)targets=candidates.filter(session=>matches(session,parent));
  if(!targets.length && marker>=0)targets=candidates;
  if(!targets.length) {
    if(parent)return refuse();
    targets=candidates;
    if(targets.length>1 && loop)targets=targets.filter(session=>session.foreground);
    else if(targets.length>1 && id && (uuidV7.test(id) || magicEdit))targets=targets.filter(session=>session.agent==='main');
    if(targets.length>1)targets=targets.filter(session=>sameRow(session.selected?.(),model));
  }
  if(targets.length!==1)return refuse();
  const target=targets[0];
  if(magicEdit && !direct.length) {
    if(!target.child)return refuse();
    return target.child(id!);
  }
  if(map && target.stateful && !mapped)return refuse();
  if(marker>=0 && (target.wireId && target.wireId!==primary ||
    !target.wireId && target.stateful && target.id===primary))return refuse();
  if(id && loop && map && target.foreground && !target.wireId) {
    const selected=target.selected?.();
    if(!selected || selected.provider===PROVIDER && selected.id===model.id)trackPrimary(target,id,map);
  }
  return target;
}
