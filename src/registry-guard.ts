import type {ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import {PROVIDER} from './catalog.ts';
import {sharedOwners} from './registration-owners.ts';

type Registry=ExtensionContext['modelRegistry'];
type Batch=Parameters<Parameters<Registry['subscribeMirror']>[0]>[0];
const {discoveries,searches}=sharedOwners('callbacks',()=>({
  discoveries:new WeakSet<object>(),searches:new WeakSet<object>(),
}));

export function rememberDiscovery(fetcher:object,search:object):void {
  discoveries.add(fetcher);
  searches.add(search);
}

export const DECISIONS=`${PROVIDER}-decisions`;
const decisionTables=sharedOwners('decisionTables',()=>new WeakMap<object,object>());

export function rememberDecisions(fetcher:object,table:object):void {
  decisionTables.set(fetcher,table);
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

// The native hook is process-wide, but ModelRegistry clears it even when an
// unrelated registry owns the current hook. Watch the actual source changes,
// including removals that have no corresponding session_shutdown event.
export class RegistryGuard {
  #unsubscribe?:()=>void;
  #source?:string;
  #fetcher?:object;
  #registry?:Registry;
  witnessedHook?:object;

  // Unlike the process-wide hook, the web callback belongs to this registry.
  // OMP deletes it synchronously on source clear, before the mirror can run.
  get ownsWebSearch():boolean {
    const search=this.#registry?.getProviderWebSearch?.(PROVIDER);
    return !!search && searches.has(search);
  }
  get registered():boolean {
    return !!this.#registry && (!this.#unsubscribe || !!this.#fetcher &&
      (typeof this.#registry.getProviderWebSearch!=='function' || this.ownsWebSearch));
  }
  owns(fetcher:object):boolean {
    return this.registered && (!this.#unsubscribe || this.#fetcher===fetcher);
  }
  ownsDecisions(table:object):boolean {
    const registry=this.#registry;
    if(!registry?.subscribeMirror || !registry.getDiscoveryProviderId(DECISIONS))return false;
    // Even disabled configured providers have discovery IDs. OMP removes live
    // registrations before notifying rule listeners, but queues mirror deltas.
    const {snapshot,unsubscribe}=registry.subscribeMirror(()=>{});
    unsubscribe();
    if(!this.registered)return false;
    for(let i=snapshot.changes.length-1;i>=0;i--) {
      const change=snapshot.changes[i];
      if(change.kind==='register' && change.name===DECISIONS && change.config.fetchDynamicModels) {
        return decisionTables.get(change.config.fetchDynamicModels)===table;
      }
    }
    return false;
  }
  canRestore():boolean {
    // A second removal in this same turn may still be waiting for its batch.
    return this.registered && (this.#registry!.hasProvider?.(PROVIDER)??true);
  }
  start(registry:Registry,removed:()=>void,refresh:()=>void):void {
    this.#registry=registry;
    if(!registry.subscribeMirror)return;
    const apply=({changes,discovery}:Batch,initial=false)=>{
      let cleared=false;
      for(const change of changes) {
        if(change.kind==='register' && change.name===PROVIDER) {
          const fetcher=change.config.fetchDynamicModels;
          if(change.sourceId!==this.#source || fetcher) {
            this.#source=change.sourceId;
            this.#fetcher=fetcher && discoveries.has(fetcher)?fetcher:undefined;
          }
        } else if(this.#fetcher && (change.kind==='unregister' && change.name===PROVIDER ||
          change.kind==='clearSources' && this.#source && change.sourceIds.includes(this.#source) ||
          change.kind==='syncSources' && this.#source && !change.activeSourceIds.includes(this.#source))) {
          this.#source=undefined;
          this.#fetcher=undefined;
          cleared=true;
        }
      }
      // A task can clear and replace the same source in one batch. Never
      // register from a registration notification or revive a removed source.
      if(initial)return;
      if(cleared && !this.registered)removed();
      if(this.registered && (discovery || changes.some(change=>change.kind==='reload' || change.kind==='invalidateProjections')))refresh();
    };
    const {snapshot,unsubscribe}=registry.subscribeMirror(apply);
    this.#unsubscribe=unsubscribe;
    apply(snapshot,true);
  }
  stop():void {
    this.witnessedHook=undefined;
    this.#unsubscribe?.();
    this.#unsubscribe=undefined;
    this.#registry=undefined;
    this.#fetcher=undefined;
    this.#source=undefined;
  }
}
