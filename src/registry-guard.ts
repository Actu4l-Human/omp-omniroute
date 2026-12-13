import type {ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import {PROVIDER} from './catalog.ts';

type Registry=ExtensionContext['modelRegistry'];
type Batch=Parameters<Parameters<Registry['subscribeMirror']>[0]>[0];
const discoveries=new WeakSet<object>();

export function rememberDiscovery(fetcher:object):void {
  discoveries.add(fetcher);
}

// The native hook is process-wide, but ModelRegistry clears it even when an
// unrelated registry owns the current hook. Watch the actual source changes,
// including removals that have no corresponding session_shutdown event.
export class RegistryGuard {
  #unsubscribe?:()=>void;
  #source?:string;
  #fetcher?:object;
  #registry?:Registry;

  get registered():boolean {
    return !!this.#registry && (!this.#unsubscribe || !!this.#fetcher);
  }
  owns(fetcher:object):boolean {
    return this.registered && (!this.#unsubscribe || this.#fetcher===fetcher);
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
    this.#unsubscribe?.();
    this.#unsubscribe=undefined;
    this.#registry=undefined;
    this.#fetcher=undefined;
    this.#source=undefined;
  }
}
