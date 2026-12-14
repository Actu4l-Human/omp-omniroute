import type {Model} from '@oh-my-pi/pi-ai';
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
      if(model.kind!=='image' && model.api!=='omniroute-chat')this.hasNative=true;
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
  }
  // Access through the original class: other module graphs have distinct brands.
  get cached():ReadonlyMap<string,string> {return this.#cached;}
  get active():boolean {return owners.has(this.#ref);}
  // A replacement factory can be prepared before the previous registry is
  // cleared. Only the drain tells us it actually starts a new installation set.
  startAlone():void {this.#sharedCache=undefined;}
  detach():void {owners.delete(this.#ref);}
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
      if(model.kind!=='image' && model.api!=='omniroute-chat')this.hasNative=true;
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
