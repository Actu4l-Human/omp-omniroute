import type {ExtensionAPI,ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import {PROVIDER} from './catalog.ts';
import {GatewayError} from './gateway.ts';
import {validCredential} from './redaction.ts';
import {sameDiscoveryScope,sharedOwners,type CliHook,type DiscoveryPair} from './registration-owners.ts';

type Registry=ExtensionContext['modelRegistry'];
type Batch=Parameters<Parameters<Registry['subscribeMirror']>[0]>[0];
const discoveries=sharedOwners('discovery-pairs',()=>new WeakMap<object,DiscoveryPair>());

// Node adapters have no OMP settings singleton. Standalone hosts can omit
// SDK subpaths; uninitialized settings mean no disabled IDs, as in OMP.
const settingsSdk=process.versions.bun?await Promise.all([
  import('@oh-my-pi/pi-coding-agent/config/model-settings'),
  import('@oh-my-pi/pi-coding-agent/config/settings'),
]).catch((error:unknown)=>{
  if((error as NodeJS.ErrnoException)?.code!=='ERR_MODULE_NOT_FOUND')throw error;
}):undefined;

const none:readonly string[]=[];
export const settingsWarning='OMP provider settings could not be read. Authenticated discovery was skipped. Check settings and run /omniroute status refresh.';

/** An unavailable SDK has no list; a throwing read must not authorize discovery. */
export function readDisabledProviders(registry?:Registry):readonly string[]|undefined {
  if(!settingsSdk)return none;
  const [{cfgDisabledProviders},{settings,isSettingsInitialized}]=settingsSdk;
  try {
    const scope=registry?.mirrorInputs?.().settings??(isSettingsInitialized()?settings:undefined);
    return scope?cfgDisabledProviders.get(scope):none;
  }catch {return undefined;}
}

export function providerDisabled(registry:Registry,id:string):boolean {
  return readDisabledProviders(registry)?.includes(id)??true;
}

/** OMP's registry drops recordAffinity for stored logins. A menu or diagnostic
 * must not pin a row as though it had served a chat. Keep the registry's own
 * resolver for overrides, provider-wide settings and no-auth sentinels. */
export async function operatorKey(registry:Registry,wire:string|undefined,signal:AbortSignal):Promise<string|undefined>{
  if(signal.aborted || providerDisabled(registry,PROVIDER))return;
  const auth=registry.authStorage,keys=auth?.keys;
  const {promise:interrupted,resolve}=Promise.withResolvers<undefined>();
  const abort=()=>resolve(undefined);
  signal.addEventListener('abort',abort,{once:true});
  try{
    const source=keys?.source?.(PROVIDER)?.kind;
    if(source==='oauth')return;
    const options={signal,recordAffinity:false};
    const lookup=source==='api_key'?keys.getWithCredential(PROVIDER,wire,options).then(row=>row?.apiKey):
      registry.getApiKeyForProvider(PROVIDER,wire,options);
    // Config resolvers may finish after their caller's signal, or ignore it.
    const key=await Promise.race([lookup,interrupted]);
    if(!signal.aborted && auth===registry.authStorage && source===keys?.source?.(PROVIDER)?.kind &&
      !providerDisabled(registry,PROVIDER))return validCredential(key);
  }catch{
    // Resolver failures may contain the key or the command that produced it.
    return;
  }finally{signal.removeEventListener('abort',abort);}
}

/** OMP may adopt another process's auth write during key selection. A single
 * same-key confirmation on a stable generation is enough; never retry HTTP. */
export async function stableOperatorKey(registry:Registry,wire:string|undefined,signal:AbortSignal,bound:()=>boolean){
  const auth=registry.authStorage,store=auth?.credentials;
  const attached=()=>!signal.aborted && auth===registry.authStorage && store===auth?.credentials && bound();
  let generation=store?.generation;
  const key=await operatorKey(registry,wire,signal);
  if(!attached())return;
  if(generation!==store?.generation){
    generation=store?.generation;
    if(!key || await operatorKey(registry,wire,signal)!==key || !attached() || generation!==store?.generation)return;
  }
  return {key,generation};
}

export const DECISIONS=`${PROVIDER}-decisions`;
export const judgmentProviders=[`${PROVIDER}-systemone`,DECISIONS] as const;
interface JudgeBinding {
  id:string;
  source?:string;
  retired:boolean;
  retire:()=>void;
  registry?:WeakRef<Registry>;
  decision?:{ref:WeakRef<object>;restore:()=>void};
  registered?:()=>boolean;
  witnessed:boolean;
}
const {sources,judges,decisions}=sharedOwners('judgments',()=>({
  sources:new WeakMap<ExtensionAPI,()=>boolean>(),
  judges:new WeakMap<object,JudgeBinding>(),
  decisions:new Set<WeakRef<object>>(),
}));

export function rememberDiscovery(pair:DiscoveryPair,pi:ExtensionAPI,hook?:CliHook):void {
  discoveries.set(pair.fetcher,pair);
  if(hook)sources.set(pi,hook.registered);
}

// The dynamic callback gets only a key. Bind it by exact callback identity
// when OMP supplies the registry, never by provider ID, key or gateway URL.
export function rememberJudgment(pi:ExtensionAPI,id:string,fetcher:object,retire:()=>void,restore?:()=>void):()=>boolean {
  const registered=sources.get(pi);
  const decision=restore && {ref:new WeakRef(fetcher),restore};
  const binding:JudgeBinding={id,retire,retired:false,decision,registered,witnessed:!!registered?.()};
  judges.set(fetcher,binding);
  if(decision)decisions.add(decision.ref);
  return ()=>{
    if(binding.retired)return true;
    const registry=binding.registry?.deref();
    if(registry) {
      if(!ownsJudgment(registry,id,fetcher))return true;
    }else {
      if(binding.registry)return true;
      if(binding.registered?.())binding.witnessed=true;
      else if(binding.witnessed)return true;
    }
    // A sessionless models command has no attached registry. An initialized
    // global disable can veto its GET, but never overrides an attached scope.
    const disabled=readDisabledProviders(registry);
    if(!disabled)throw new GatewayError(settingsWarning,'cancelled');
    return disabled.includes(id);
  };
}

function ownsJudgment(registry:Registry,id:string,fetcher:object):boolean {
  if(!registry.getDiscoveryProviderId(id))return false;
  // A configured provider can share the ID. The mirror snapshot, unlike a
  // queued change notification, already excludes an unregistered callback.
  const {snapshot,unsubscribe}=registry.subscribeMirror(()=>{});
  unsubscribe();
  for(let i=snapshot.changes.length-1;i>=0;i--) {
    const change=snapshot.changes[i];
    if(change.kind==='register' && change.name===id && change.config.fetchDynamicModels)return change.config.fetchDynamicModels===fetcher;
  }
  return false;
}

export function decisionsSurvive(restore:()=>void):boolean {
  let live=false,retired=false;
  const unattached:WeakRef<object>[]=[];
  for(const ref of decisions) {
    const fetcher=ref.deref();
    if(!fetcher){decisions.delete(ref);continue;}
    const binding=judges.get(fetcher)!;
    if(binding.decision?.restore!==restore || !binding.witnessed)continue;
    const registry=binding.registry?.deref();
    if(registry && ownsJudgment(registry,DECISIONS,fetcher))live=true;
    else if(!binding.registry && binding.registered?.())unattached.push(ref);
    else {
      // A collected registry isn't evidence of which registration just left.
      if(registry || !binding.registry)retired=true;
      decisions.delete(ref);
    }
  }
  // Before attachment a source alias can prove a neighbor disappeared, but
  // unregisterProvider alone leaves aliases intact. Don't guess who survived.
  if(!retired)for(const ref of unattached)decisions.delete(ref);
  return live || retired && unattached.length>0;
}

// An online pass can resolve with cached rows and a discovery error. A
// successful empty result, however, is authoritative.
export async function refreshProvider(registry:Registry,id:string):Promise<boolean> {
  try {
    await registry.refreshDiscoverableProviders([id],'online');
    if(typeof registry.getProviderDiscoveryState!=='function')return true;
    const state=registry.getProviderDiscoveryState(id);
    return !!state && state.error===undefined && !state.stale && (state.status==='ok' || state.status==='empty');
  } catch {
    // Never expose host errors, which may include credential resolver details.
    return false;
  }
}

function removedBy(change:Batch['changes'][number],id:string,source?:string):boolean {
  return change.kind==='unregister' && change.name===id || !!source && (
    change.kind==='clearSources' && change.sourceIds.includes(source) ||
    change.kind==='syncSources' && !change.activeSourceIds.includes(source));
}

// The native hook is process-wide, but ModelRegistry clears it even when an
// unrelated registry owns the current hook. Watch the actual source changes,
// including removals that have no corresponding session_shutdown event.
export class RegistryGuard {
  #unsubscribe?:()=>void;
  #source?:string;
  #lineage?:{source:string|undefined;pair:DiscoveryPair};
  #installed?:DiscoveryPair;
  #epoch?:object;
  #registry?:Registry;
  witnessedHook?:object;
  readonly #judges=new Map<string,JudgeBinding>();

  #retire(judge:JudgeBinding):void {
    this.#judges.delete(judge.id);
    judge.retired=true;
    judge.retire();
  }

  // Unlike the process-wide hook, the web callback belongs to this registry.
  // OMP deletes it synchronously on source clear, before the mirror can run.
  get ownsWebSearch():boolean {
    return !!this.#installed && this.#registry?.getProviderWebSearch?.(PROVIDER)===this.#installed.search;
  }
  get installed():DiscoveryPair|undefined {
    return this.ownsWebSearch?this.#installed:undefined;
  }
  get registered():boolean {
    return !!this.#registry && (!this.#unsubscribe || !!this.installed);
  }
  owns(pair:DiscoveryPair):boolean {
    return this.registered && (!this.#unsubscribe || this.installed===pair);
  }
  #install(pair:DiscoveryPair|undefined):void {
    if(this.#installed===pair)return;
    this.#installed=pair;
    this.#epoch=pair?{}:undefined;
  }
  witness(pair:DiscoveryPair):object|undefined {
    return this.installed===pair?this.#epoch:undefined;
  }
  confirm():DiscoveryPair|undefined {
    const registry=this.#registry;
    if(!registry?.subscribeMirror)return this.installed;
    // A fetch-only replacement can leave the old web callback installed.
    // Flush the real mirror before granting operator authority in that window.
    const {unsubscribe}=registry.subscribeMirror(()=>{});
    unsubscribe();
    return this.installed;
  }
  canRestore():boolean {
    // A second removal in this same turn may still be waiting for its batch.
    return this.registered && !providerDisabled(this.#registry!,PROVIDER) && (this.#registry!.hasProvider?.(PROVIDER)??true);
  }
  start(registry:Registry,expected:DiscoveryPair,removed:()=>void,refresh:()=>void):void {
    this.#registry=registry;
    if(!registry.subscribeMirror)return;
    const apply=({changes,discovery}:Batch,initial=false)=>{
      let cleared=false,displaced=false;
      for(const change of changes) {
        for(const judge of this.#judges.values()){
          if(removedBy(change,judge.id,judge.source) || change.kind==='register' && change.name===judge.id &&
            (change.sourceId!==judge.source || change.config.fetchDynamicModels && judges.get(change.config.fetchDynamicModels)!==judge)){
            this.#retire(judge);
          }
        }
        if(change.kind==='register' && change.config.fetchDynamicModels) {
          const fetcher=change.config.fetchDynamicModels;
          const judge=judges.get(fetcher);
          if(judge) {
            const {decision}=judge;
            // A same-source drain can erase both aliases. Only a current,
            // exact registration (not a queued, retired one) restores ownership.
            if(change.name!==judge.id || !ownsJudgment(registry,judge.id,fetcher))continue;
            this.#judges.set(judge.id,judge);
            judge.source=change.sourceId;
            judge.registry=new WeakRef(registry);
            judge.retired=false;
            judge.witnessed=true;
            if(decision) {
              decisions.add(decision.ref);
              decision.restore();
            }
          }
        }
        if(change.kind==='register' && change.name===PROVIDER) {
          const fetcher=change.config.fetchDynamicModels;
          if(change.sourceId!==this.#source || fetcher || change.config.webSearch) {
            const pair=fetcher && discoveries.get(fetcher);
            this.#source=change.sourceId;
            if(!this.#lineage && pair===expected && change.config.webSearch===expected.search)
              this.#lineage={source:change.sourceId,pair};
            const lineage=this.#lineage;
            if(pair && lineage && change.config.webSearch===pair.search && change.sourceId===lineage.source &&
              (pair===lineage.pair || !!lineage.source && sameDiscoveryScope(pair,lineage.pair))) {
              this.#install(pair);
            }else {
              if(this.#installed || lineage && (fetcher || change.config.webSearch))displaced=true;
              this.#install(undefined);
            }
          }
        } else if(this.#installed && removedBy(change,PROVIDER,this.#source)) {
          this.#source=undefined;
          this.#install(undefined);
          cleared=true;
        }
      }
      // A task can clear and replace the same source in one batch. Never
      // register from a registration notification or revive a removed source.
      if(initial)return;
      if(displaced || cleared && !this.registered)removed();
      if(this.registered && (discovery || changes.some(change=>change.kind==='reload' || change.kind==='invalidateProjections')))refresh();
    };
    const {snapshot,unsubscribe}=registry.subscribeMirror(apply);
    this.#unsubscribe=unsubscribe;
    apply(snapshot,true);
  }
  stop():void {
    this.witnessedHook=undefined;
    this.#unsubscribe?.();
    for(const judge of this.#judges.values())this.#retire(judge);
    this.#unsubscribe=undefined;
    this.#registry=undefined;
    this.#install(undefined);
    this.#lineage=undefined;
    this.#source=undefined;
  }
}
