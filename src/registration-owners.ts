import type {Model} from '@oh-my-pi/pi-ai';
import {PROVIDER,type OmniRouteModel} from './catalog.ts';
import type {NativeHook,Session} from './session-routing.ts';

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
      if(model.provider!==PROVIDER || (model.kind??'chat')!=='chat')continue;
      this.#cached.set(model.id,model.api);
      if(model.api!=='omniroute-chat')this.hasNative=true;
    }
    // Draining this factory can clear a live registry's alias for the same
    // source path. Remember overlapping cache hits before that evidence is lost.
    // Freshly discovered rows already have input-array provenance.
    if(this.#cached.size)for(const owner of cliOwners()) {
      if(owner.baseUrl!==baseUrl || !owner.cached.size || !owner.live())continue;
      for(const [id,api] of this.#cached)if(owner.cached.get(id)===api) {
        (this.#sharedCache??=new Map()).set(id,api);
      }
    }
    owners.add(this.#ref);
  }
  // Access through the original class: other module graphs have distinct brands.
  get cached():ReadonlyMap<string,string> {return this.#cached;}
  get active():boolean {return owners.has(this.#ref);}
  detach():void {owners.delete(this.#ref);}
  remember(models:readonly OmniRouteModel[]):void {
    this.#current.clear();
    for(const model of models)if(model.kind==='chat' && model.api) {
      inputs.set(model.input,this.#ref);
      this.#current.set(model.id,model.api);
      // A retained row can still be waiting for a provider slot after refresh.
      if(model.api!=='omniroute-chat')this.hasNative=true;
    }
  }
  matches(model:Model):boolean {
    return model.baseUrl===this.baseUrl && (this.#current.get(model.id)===model.api || this.#cached.get(model.id)===model.api);
  }
  ambiguous(model:Model):boolean {
    return this.#sharedCache?.get(model.id)===model.api;
  }
}

// null is conflicting or retired evidence, never permission to try a mirror.
export function cliSession(model:Model,mayMirror:boolean):Session|null|undefined {
  if(model.provider!==PROVIDER || (model.kind??'chat')!=='chat')return;
  const key=inputs.get(model.input);
  if(key) {
    const owner=key.deref();
    return owner && owners.has(key) && owner.matches(model) && owner.live()?owner.session:null;
  }
  let match:Session|undefined;
  for(const owner of cliOwners()) {
    if(!owner.matches(model) || !owner.live())continue;
    if(mayMirror || match || owner.ambiguous(model))return null;
    match=owner.session;
  }
  return match;
}
