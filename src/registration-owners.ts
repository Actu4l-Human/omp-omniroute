import type {Model} from '@oh-my-pi/pi-ai';
import {PROVIDER,type OmniRouteModel} from './catalog.ts';
import type {Session} from './session-routing.ts';

const owners=new Set<WeakRef<CliOwner>>();
// The runtime rebuilds cost and identity, but can retain the original input
// array through discovery, projection and the auth-resolved shallow copy.
const inputs=new WeakMap<object,WeakRef<CliOwner>>();

export class CliOwner {
  readonly #ref=new WeakRef(this);
  readonly #cached=new Map<string,string>();
  readonly #current=new Map<string,string>();
  #sharedCache?:Map<string,string>;
  readonly session:Session;
  readonly baseUrl:string;
  readonly live:()=>boolean;
  constructor(session:Session,baseUrl:string,live:()=>boolean,cached?:readonly Model[]) {
    this.session=session;
    this.baseUrl=baseUrl;
    this.live=live;
    if(cached)for(const model of cached) {
      if(model.provider===PROVIDER && (model.kind??'chat')==='chat')this.#cached.set(model.id,model.api);
    }
    // Draining this factory can clear a live registry's alias for the same
    // source path. Remember overlapping cache hits before that evidence is lost.
    // Freshly discovered rows already have input-array provenance.
    if(this.#cached.size)for(const ref of owners) {
      const owner=ref.deref();
      if(!owner){owners.delete(ref);continue;}
      if(owner.baseUrl!==baseUrl || !owner.#cached.size || !owner.live())continue;
      for(const [id,api] of this.#cached)if(owner.#cached.get(id)===api) {
        (this.#sharedCache??=new Map()).set(id,api);
      }
    }
    owners.add(this.#ref);
  }
  detach():void {owners.delete(this.#ref);}
  remember(models:readonly OmniRouteModel[]):void {
    this.#current.clear();
    for(const model of models)if(model.kind==='chat' && model.api) {
      inputs.set(model.input,this.#ref);
      this.#current.set(model.id,model.api);
    }
  }
  matches(model:Model):boolean {
    return model.baseUrl===this.baseUrl && (this.#current.get(model.id)===model.api || this.#cached.get(model.id)===model.api);
  }
  ambiguous(model:Model):boolean {
    return this.#sharedCache?.get(model.id)===model.api;
  }
}

export function cliSession(model:Model):Session|undefined {
  if(model.provider!==PROVIDER || (model.kind??'chat')!=='chat')return;
  const key=inputs.get(model.input);
  let match:Session|undefined;
  for(const ref of owners) {
    const owner=ref.deref();
    if(!owner){owners.delete(ref);continue;}
    if(key && key!==ref || !owner.matches(model) || !owner.live())continue;
    if(match || !key && owner.ambiguous(model))return;
    match=owner.session;
  }
  return match;
}
