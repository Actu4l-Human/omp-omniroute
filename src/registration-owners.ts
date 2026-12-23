import type {Model} from '@oh-my-pi/pi-ai';
import type {ExtensionAPI,ExtensionContext,ProviderConfig} from '@oh-my-pi/pi-coding-agent';
import {PROVIDER,type OmniRouteModel} from './catalog.ts';
import type {ImageHook,NativeHook,Session} from './session-routing.ts';

// OMP can load multiple copies of the extension against one SDK dispatcher.
// Share weak provenance indexes, not a "current" session or its credentials.
export function sharedOwners<T>(name:string,create:()=>T):T {
  const slot=Symbol.for(`omp-omniroute.owners.v1.${name}`);
  const host=globalThis as typeof globalThis & {[slot]?:T};
  return host[slot]??=create();
}

const {owners,inputs}=sharedOwners('cli',()=>({
  owners:new Set<WeakRef<CliOwner>>(),
  // The runtime rebuilds cost and identity, but can retain the original input
  // array through discovery, projection and the auth-resolved shallow copy.
  inputs:new WeakMap<object,WeakRef<CliOwner>>(),
}));
const hookOwners=sharedOwners('cli-hooks',()=>new WeakMap<NativeHook,WeakRef<CliOwner>>());

export function cliHookOwner(stream:NativeHook):CliOwner|undefined {
  const ref=hookOwners.get(stream);
  if(!ref)return;
  const owner=ref.deref();
  if(!owner)hookOwners.delete(stream);
  return owner;
}

// A displaced CLI can still serve rows from a private cache we cannot inspect.
// Retain only the affected endpoint until the overlapping installations clear.
const displaced=sharedOwners('displacedEndpoints',()=>new WeakMap<object,Set<string>>());

export function clearCliConflicts(table:object):void {
  displaced.delete(table);
}

export function* cliOwners() {
  for(const ref of owners) {
    const owner=ref.deref();
    if(owner)yield owner;
    else owners.delete(ref);
  }
}

/** The two callbacks are inseparable evidence from one factory, not provider-global identity. */
export interface DiscoveryPair {
  readonly fetcher:object;
  readonly search:object;
  readonly baseUrl:string;
  readonly profile?:string;
}

const launchAuthorities=sharedOwners('discovery-launch-authorities',()=>new WeakMap<DiscoveryPair,string>());

export function rememberLaunchAuthority(pair:DiscoveryPair,proof:string):void {
  launchAuthorities.set(pair,proof);
}

export function sameDiscoveryScope(a:DiscoveryPair,b:DiscoveryPair):boolean {
  return a.baseUrl===b.baseUrl && a.profile===b.profile && launchAuthorities.get(a)===launchAuthorities.get(b);
}

const companions=sharedOwners('companion-registrations',()=>new WeakMap<ExtensionAPI,Map<string,ProviderConfig>>());

export function registerCompanion(pi:ExtensionAPI,name:string,config:ProviderConfig):void {
  let registrations=companions.get(pi);
  if(!registrations)companions.set(pi,registrations=new Map());
  registrations.set(name,config);
  pi.registerProvider(name,config);
}

export function handoffCompanions(registry:ExtensionContext['modelRegistry'],
  departing:ExtensionAPI,surviving:ExtensionAPI,primary:DiscoveryPair):void {
  const previous=companions.get(departing),next=companions.get(surviving);
  if(!previous || !next)return;
  const {snapshot:{changes},unsubscribe}=registry.subscribeMirror(()=>{});
  unsubscribe();
  function latest(name:string){
    for(let i=changes.length-1;i>=0;i--){
      const change=changes[i];
      if(change.kind==='register' && change.name===name && change.config.fetchDynamicModels)return change;
    }
  }
  const installed=latest(PROVIDER);
  if(installed?.config.fetchDynamicModels!==primary.fetcher || installed.config.webSearch!==primary.search)return;
  for(const [name,config] of next){
    const active=latest(name);
    if(active && active.sourceId===installed.sourceId && active.config.fetchDynamicModels===previous.get(name)?.fetchDynamicModels)
      surviving.registerProvider(name,config);
  }
}

export interface CliHook {
  table:object;
  alias:string;
  stream:NativeHook;
  generateImage:ImageHook;
  registered:()=>boolean;
  rules:Readonly<Record<string,unknown>>;
}

export class CliOwner {
  readonly #ref=new WeakRef(this);
  readonly #cached=new Map<string,string>();
  readonly #current=new Map<string,string>();
  #sharedCache?:Map<string,string>;
  readonly session:Session;
  readonly baseUrl:string;
  readonly live:()=>boolean;
  readonly hook?:CliHook;
  hasNative=false;
  constructor(session:Session,baseUrl:string,live:()=>boolean,cached?:readonly Model[],hook?:CliHook) {
    this.session=session;
    this.baseUrl=baseUrl;
    this.live=live;
    this.hook=hook;
    if(cached)for(const model of cached) {
      if(model.provider!==PROVIDER || (model.kind??'chat')!=='chat' && model.kind!=='image')continue;
      this.#cached.set(model.id,model.api);
      if(model.kind!=='image')this.hasNative=true;
    }
    // Draining this factory can clear a live registry's alias for the same
    // source path. Remember overlapping cache hits before that evidence is lost.
    // Freshly discovered rows already have input-array provenance.
    if(this.#cached.size)for(const owner of cliOwners()) {
      if(owner.hook?.table!==hook?.table || owner.baseUrl!==baseUrl || !owner.cached.size || !owner.live())continue;
      for(const [id,api] of this.#cached)if(owner.cached.get(id)===api) {
        (this.#sharedCache??=new Map()).set(id,api);
      }
    }
    owners.add(this.#ref);
    if(hook)hookOwners.set(hook.stream,this.#ref);
  }
  // Access through the original class: other module graphs have distinct brands.
  get cached():ReadonlyMap<string,string> {return this.#cached;}
  get active():boolean {return owners.has(this.#ref);}
  // A replacement factory can be prepared before the previous registry is
  // cleared. Only the drain tells us it actually starts a new installation set.
  startAlone():void {this.#sharedCache=undefined;}
  // Suspend removes this owner from active lookup on hook clear while keeping
  // stream provenance so an exact replay (e.g. a throwaway provider trial) can
  // reactivate it. Permanent retirement uses detach().
  suspend():void {owners.delete(this.#ref);}
  reactivate():void {
    if(this.active)return;
    this.#sharedCache=undefined;
    if(this.#cached.size)for(const owner of cliOwners()) {
      if(owner.hook?.table!==this.hook?.table || owner.baseUrl!==this.baseUrl || !owner.cached.size || !owner.live())continue;
      for(const [id,api] of this.#cached)if(owner.cached.get(id)===api) {
        (this.#sharedCache??=new Map()).set(id,api);
      }
    }
    owners.add(this.#ref);
  }
  detach():void {
    owners.delete(this.#ref);
    if(this.hook && hookOwners.get(this.hook.stream)===this.#ref)hookOwners.delete(this.hook.stream);
  }
  displace():void {
    this.detach();
    if(!this.hook)return;
    const {table}=this.hook;
    let endpoints=displaced.get(table);
    if(!endpoints)displaced.set(table,endpoints=new Set());
    endpoints.add(this.baseUrl);
  }
  remember(models:readonly OmniRouteModel[]):void {
    this.#current.clear();
    for(const model of models)if((model.kind==='chat' || model.kind==='image') && model.api) {
      inputs.set(model.input,this.#ref);
      this.#current.set(model.id,model.api);
      // A retained row can still be waiting for a provider slot after refresh.
      if(model.kind!=='image')this.hasNative=true;
    }
  }
  matches(model:Model):boolean {
    return model.baseUrl===this.baseUrl && (this.#current.get(model.id)===model.api || this.#cached.get(model.id)===model.api);
  }
  ambiguous(model:Model):boolean {
    return this.#sharedCache?.get(model.id)===model.api ||
      !!this.hook && !!displaced.get(this.hook.table)?.has(this.baseUrl);
  }
}

// null is conflicting or retired evidence, never permission to try a mirror.
export function cliOwner(model:Model,mayMirror:boolean):CliOwner|null|undefined {
  if(model.provider!==PROVIDER || (model.kind??'chat')!=='chat' && model.kind!=='image')return;
  const key=inputs.get(model.input);
  if(key) {
    const owner=key.deref();
    return owner && owners.has(key) && owner.matches(model) && owner.live()?owner:null;
  }
  // A missing row in the standard cache cannot rule out a private cache.
  // Without discovery provenance, establish uniqueness before matching the ID.
  let match:CliOwner|undefined;
  for(const owner of cliOwners()) {
    if(owner.baseUrl!==model.baseUrl || !owner.live())continue;
    if(mayMirror || match || owner.ambiguous(model))return null;
    match=owner;
  }
  return match?.matches(model)?match:undefined;
}
