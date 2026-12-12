import type {Model,StreamOptions} from '@oh-my-pi/pi-ai';
import type {ExtensionContext,ProviderConfig} from '@oh-my-pi/pi-coding-agent';
import {PROVIDER} from './catalog.ts';
import type {RequestInspection} from './history.ts';

export type NativeHook=NonNullable<ProviderConfig['stream']>;
export type ChatStream=NonNullable<ProviderConfig['streamSimple']> & {native?:NativeHook};
export type RouteOptions=Pick<StreamOptions,'sessionId'|'parentSessionId'|'providerSessionState'>;
type StateMap=NonNullable<StreamOptions['providerSessionState']>;
export interface Session {
  id:string;
  wireId?:string;
  foreground?:boolean;
  stateful?:boolean;
  wireState?:{map:StateMap;key:string;close():void};
  ensureNative?:()=>boolean;
  synthetic:boolean;
  agent:ExtensionContext['agent']['kind'];
  selected?:()=>Model|undefined;
  inspection:RequestInspection;
  stream?:ChatStream;
}

type Registry=ExtensionContext['modelRegistry'];
const active=new Set<WeakRef<SessionRoutes>>();
const known=new WeakSet<object>();
let wireBinding=0;
const uuidV7=/^[\da-f]{8}-[\da-f]{4}-7[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i;

export function resetWireSession(session:Session):void {
  const binding=session.wireState;
  if(binding && binding.map.get(binding.key)===binding)binding.map.delete(binding.key);
  session.wireState=undefined;
  session.wireId=undefined;
  session.foreground=false;
}

// /fresh closes the provider state in place, without switching transcripts.
// A delayed close of an old binding must not invalidate its replacement.
function trackPrimary(session:Session,id:string,map?:StateMap):void {
  if(map && !session.wireState) {
    const binding={map,key:`omniroute:wire:${++wireBinding}`,close(){
      if(session.wireState===binding)resetWireSession(session);
    }};
    map.set(binding.key,binding);
    session.wireState=binding;
    session.stateful=true;
  }
  session.wireId=id;
  session.foreground=false;
}

export function nativeRow(model:Model|undefined):boolean {
  return model?.provider===PROVIDER && (model.kind??'chat')==='chat' && model.api!=='omniroute-chat';
}

// OMP resolves the snapshot's headers before both simple option mapping and
// raw dispatch. Check after the async resolver, including for retained rows.
type Resolver=NonNullable<Model['resolveHeaders']>;
const guards=new WeakMap<Resolver,{owner:WeakRef<SessionRoutes>;resolve:Resolver}>();
function guardHeaders(resolve:Resolver,owner:WeakRef<SessionRoutes>):Resolver {
  const previous=guards.get(resolve);
  if(previous?.owner===owner)return resolve;
  resolve=previous?.resolve??resolve;
  const guarded:Resolver=async function(this:unknown,signal) {
    const headers=await resolve.call(this,signal);
    const live=owner.deref()?.sessions.values().next().value;
    if(!live?.ensureNative?.())throw new Error('OmniRoute cannot protect native chat; refusing dispatch.');
    return headers;
  };
  guards.set(guarded,{owner,resolve});
  return guarded;
}

export function* activeRoutes() {
  for(const ref of active) {
    const routes=ref.deref();
    if(routes)yield routes;
    else active.delete(ref);
  }
}

// OMP resolves authorization by shallow-copying the row before dispatch. Its
// identity and cost objects still identify that registry's model snapshot.
function sameRow(row:Model|undefined,model:Model):boolean {
  return !!row && row.provider===PROVIDER && row.id===model.id &&
    (row===model || !!row.identity && row.identity===model.identity || row.cost===model.cost);
}
function recognized(keys:WeakSet<object>,model:Model):boolean {
  return keys.has(model) || keys.has(model.identity) || keys.has(model.cost);
}

export class SessionRoutes {
  readonly sessions=new Set<Session>();
  readonly #models=new WeakSet<object>();
  readonly #ref=new WeakRef(this);
  #registry?:Registry;

  attach(registry:Registry,session:Session):void {
    this.#registry=registry;
    this.sessions.add(session);
    if(session.stream)active.add(this.#ref);
  }
  detach(session:Session):void {
    this.sessions.delete(session);
    if(!this.sessions.size) {
      active.delete(this.#ref);
      this.#registry=undefined;
    }
  }
  hasChat(predicate:(model:Model|undefined)=>boolean):boolean {
    if(this.#registry?.getProviderModels(PROVIDER).some(predicate))return true;
    for(const session of this.sessions)if(predicate(session.selected?.()))return true;
    return false;
  }
  remember(model:Model):void {
    if(nativeRow(model) && model.resolveHeaders)model.resolveHeaders=guardHeaders(model.resolveHeaders,this.#ref);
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
  mirrors(model:Model):boolean {
    const row=this.#registry?.find(PROVIDER,model.id);
    return model.provider===PROVIDER && !!row && row.id===model.id && row.api===model.api &&
      row.baseUrl===model.baseUrl && (row.kind??'chat')==='chat';
  }
  wireId(session:Session):string|undefined {
    const id=session.wireId;
    if(!id || !this.sessions.has(session))return undefined;
    for(const other of this.sessions)if(other!==session && matches(other,id))return undefined;
    return id;
  }
}

function matches(session:Session,id:string):boolean {
  return session.wireId===id || session.id===id;
}
function refuse():never {
  throw new Error('OmniRoute cannot safely identify the request session; refusing dispatch.');
}

// A string denotes a worker-only child: its inspection lives for one request.
export function routeSession(model:Model,options:RouteOptions|undefined,owner:SessionRoutes,cli?:Session):Session|string {
  const id=options?.sessionId,parent=options?.parentSessionId;
  const marker=id?.indexOf(':side:')??-1;
  const primary=marker<0?id:id?.slice(0,marker);
  const candidates:Session[]=[];
  let identified=false;
  for(const routes of activeRoutes()) {
    const owns=routes.owns(model);
    for(const session of routes.sessions) {
      if(primary && matches(session,primary))identified=true;
      if(owns)candidates.push(session);
    }
  }
  if(!candidates.length) {
    if(recognized(known,model))return refuse(); // Retired registry.
    if(cli && !identified)return cli;
    // OMP's worker mirror invokes the captured registration with cloned rows
    // and no worker-local state map. Never infer its registry from a wire ID.
    if(id && !identified && !options?.providerSessionState && owner.mirrors(model))return id;
    return refuse();
  }
  const direct=primary?candidates.filter(session=>matches(session,primary)):[];
  if(identified && !direct.length)return refuse(); // Registry and session disagree.
  let targets=direct;
  if(!targets.length && parent)targets=candidates.filter(session=>matches(session,parent));
  if(!targets.length) {
    if(marker>=0 || parent)return refuse();
    targets=candidates;
    if(targets.length>1 && id && uuidV7.test(id)) {
      targets=targets.filter(session=>session.agent==='main');
    }
    if(targets.length>1)targets=targets.filter(session=>sameRow(session.selected?.(),model));
  }
  if(targets.length!==1)return refuse();
  const target=targets[0];
  // Titles and advisors have independent UUIDs; advisors even share the
  // primary's map. Only a foreground dispatch can establish a new wire ID.
  if(id && marker<0 && !parent) {
    const map=options?.providerSessionState;
    if(id===target.wireId)trackPrimary(target,id,map);
    else if(target.foreground && target.agent==='main' && uuidV7.test(id) && !target.wireState && (!target.stateful || map)) {
      const selected=target.selected?.();
      if(!selected || selected.provider===PROVIDER && selected.id===model.id)trackPrimary(target,id,map);
    }
  }
  return target;
}
