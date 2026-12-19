import type {ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import {PROVIDER,type Catalog} from './catalog.ts';
import type {Registration} from './registration.ts';
import {sharedOwners} from './registration-owners.ts';

type Registry=ExtensionContext['modelRegistry'];
type Owner=Registration['state'];
const acceptances=sharedOwners('catalog-acceptance',()=>new WeakMap<Catalog,{
  owner:Owner;registry:Registry;floor:number;revision:number;fetchedAt:number|undefined;
}>());

/** Record a lifecycle pass only after OMP accepts the primary result. */
export function recordCatalogAcceptance(owner:Owner,catalog:Catalog,registry:Registry):void {
  acceptances.set(catalog,{owner,registry,floor:owner.discoveryFloor,revision:owner.controlRevision,
    fetchedAt:registry.getProviderDiscoveryState?.(PROVIDER)?.fetchedAt});
}

/** Check host acceptance, separately from the caller's discovery/dispatch authority. */
export function catalogAccepted(owner:Owner,catalog:Catalog,registry:Registry|undefined):boolean {
  if(!registry || owner.catalog!==catalog || owner.lastSuccess===undefined || owner.lastGood || owner.lastError ||
    owner.settingsUnreadable || owner.discoveryPending)return false;
  const work=owner.discoveryWork;
  const known=acceptances.get(catalog);
  const recorded=known?.owner===owner && known.registry===registry && known.floor===owner.discoveryFloor && known.revision===owner.controlRevision;
  if(typeof registry.getProviderDiscoveryState!=='function')return recorded && typeof registry.getProviderWebSearch!=='function';
  const receipt=registry.getProviderDiscoveryState(PROVIDER);
  if(receipt?.provider!==PROVIDER || receipt.stale || receipt.error!==undefined)return false;
  const online=receipt.source==='provider' && (receipt.status==='ok' || receipt.status==='empty');
  if(recorded && (online || receipt.source==='cache' && receipt.status==='cached' &&
    known.fetchedAt!==undefined && receipt.fetchedAt===known.fetchedAt))return true;
  // F5 doesn't run our lifecycle: require the current publication and a new
  // provider receipt rather than treating a cached roster as discovery proof.
  if(work?.published?.catalog!==catalog || work.generation!==owner.discoveryGeneration || work.revision!==owner.controlRevision ||
    work.hostResult && work.accepted!==true || receipt===work.published.before || !online)return false;
  recordCatalogAcceptance(owner,catalog,registry);
  return true;
}
