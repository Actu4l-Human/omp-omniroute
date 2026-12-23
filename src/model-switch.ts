import type {Effort,Model,ServiceTier,ServiceTierByFamily,ServiceTierFamily} from '@oh-my-pi/pi-ai';
import type {ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import type {OmniRouteModel} from './catalog.ts';
import type {ModelChoice} from './model-inspector.ts';
import {preservesWireId} from './model-diagnostics.ts';

// Plain Node metadata consumers cannot load OMP's Bun SDK runtime.
const sdk=process.versions.bun?await import('@oh-my-pi/pi-ai'):undefined;

export type BrowserEffort=Effort|'off';
export type BrowserTier='priority'|'flex'|'clear';
export interface ModelControlHost {
  model:()=>Model|undefined;
  branch?:Pick<ExtensionContext['sessionManager'],'getLeafId'|'getEntry'>;
  thinking?:{get:()=>BrowserEffort|'inherit'|undefined;set:(value:BrowserEffort)=>void};
  tiers?:{get:()=>Readonly<ServiceTierByFamily>;set:(value:BrowserTier)=>void};
  canSwitch:(model?:Model)=>boolean;
}

export function sameModel(a:Model|undefined,b:Model|undefined):boolean {
  return a===b || !!a && !!b && a.provider===b.provider && a.id===b.id && a.api===b.api && a.baseUrl===b.baseUrl &&
    preservesWireId(a) && preservesWireId(b);
}

// The extension removes `service_tier` before dispatch on these routes (reported-cost.ts).
const copilotRoute=/^(?:claude\/)?(?:gh|github|ghe-copilot)\//;

/** Reviewed gateway forwarding for the catalog row alone, independent of the OMP mapping or any observed reply. */
export type TierRouteEvidence='codex'|'copilot-withheld'|'unverified';
export function tierRouteEvidence(choice:ModelChoice):TierRouteEvidence {
  if(copilotRoute.test(choice.id))return 'copilot-withheld';
  const raw=choice.details?.raw,owner=raw?.owned_by;
  return choice.details?.kind==='chat' && /^(?:cx|codex)\/[^/]+$/.test(choice.id) && raw?.custom!==true &&
    (owner===undefined || owner==='codex' || owner==='cx')?'codex':'unverified';
}

export function gatewayTierRoute(choice:ModelChoice,model:Model|undefined): model is Model {
  // Host classification alone cannot establish that a relay accepts the tier.
  return !!model && model.id===choice.id && tierRouteEvidence(choice)==='codex' && sdk?.serviceTierFamily(model)==='openai' &&
    (model.api==='openai-responses' || model.api==='openai-completions');
}

/** Extract declared tier IDs from a raw catalog row's `service_tiers` array, if present. */
export function declaredServiceTiers(raw?:Record<string,unknown>):Set<string>|undefined {
  const list=raw?.service_tiers;
  if(!Array.isArray(list) || !list.length)return;
  const ids=new Set<string>();
  for(const entry of list){
    const rawId=typeof entry==='string'?entry:entry && typeof entry==='object' && 'id' in entry && typeof entry.id==='string'?entry.id:undefined;
    const normalized=rawId?.trim().toLowerCase();
    if(normalized)ids.add(normalized);
  }
  return ids.size?ids:undefined;
}

/** What OMP's own /fast and /slow realize on the exact registered mapping, bounded by declared gateway `service_tiers` when present. */
export type NativeTierToggle=
  |{state:'unconfirmed';reason:'no-mapping'|'wire-id'|'host-policy'}
  |{state:'unsupported';family?:ServiceTierFamily}
  |{state:'supported';family:ServiceTierFamily;priority:boolean;flex:boolean};
export function nativeTierToggle(model:Model|undefined,raw?:Record<string,unknown>):NativeTierToggle {
  if(!model)return {state:'unconfirmed',reason:'no-mapping'};
  if(!preservesWireId(model))return {state:'unconfirmed',reason:'wire-id'};
  if(!sdk)return {state:'unconfirmed',reason:'host-policy'};
  const family=sdk.serviceTierFamily(model);
  const declared=declaredServiceTiers(raw);
  // Claude rows resolve to the anthropic family, but OMP realizes Fast only for a first-party provider.
  const priority=!!family && sdk.realizesPriorityServiceTier('priority',model) && (!declared || declared.has('priority'));
  const flex=!!family && sdk.shouldSendServiceTier('flex',model) && (!declared || declared.has('flex'));
  return family && (priority || flex)?{state:'supported',family,priority,flex}:{state:'unsupported',family};
}

/** The session's tier intent for this mapping's family and whether OMP would serialize it. Intent is never wire evidence. */
export type TierDelivery='codex'|'unverified'|'withheld'|'not-sent'|'overridden';
export interface TierPreference {
  family:ServiceTierFamily;
  tier?:ServiceTier;
  projected?:ServiceTier;
  delivery?:TierDelivery;
}
export function tierPreference(choice:ModelChoice,model:Model|undefined,tiers:Readonly<ServiceTierByFamily>|undefined):TierPreference|undefined {
  if(!sdk || !model || !tiers || !preservesWireId(model))return;
  const family=sdk.serviceTierFamily(model);
  if(!family)return;
  const tier=tiers[family],route=tierRouteEvidence(choice);
  const compat=model.compat;
  const extraBody=model.api==='openai-completions' && compat && 'extraBody' in compat?compat.extraBody:undefined;
  if(extraBody && Object.hasOwn(extraBody,'service_tier'))return {family,tier,delivery:'overridden'};
  if(!tier)return {family};
  const wire=sdk.resolveModelServiceTier(tiers,model);
  const sent=wire==='priority'?sdk.realizesPriorityServiceTier(wire,model):sdk.shouldSendServiceTier(wire,model);
  return {family,tier,projected:route==='copilot-withheld'||!sent?undefined:wire,
    delivery:route==='copilot-withheld'?'withheld':!sent?'not-sent':route};
}

export function modelSwitchCapabilities(choice:ModelChoice,model:Model|undefined,host:ModelControlHost) {
  const mapped=choice.model;
  const efforts:BrowserEffort[]=[];
  if(sdk && host.branch && host.thinking && model?.reasoning && mapped?.reasoning && !choice.details?.fixedEffort && !choice.details?.alwaysReasons){
    const reviewed=mapped.thinking?.efforts,available=model.thinking?.efforts;
    if(reviewed && available){
      for(const effort of sdk.THINKING_EFFORTS)if(reviewed.includes(effort) && available.includes(effort))efforts.push(effort);
      const compatOff=(candidate:OmniRouteModel|Model)=>candidate.compat && 'reasoningDisableMode' in candidate.compat &&
        candidate.compat.reasoningDisableMode==='none-effort';
      if(efforts.length && (model.api==='anthropic-messages' || compatOff(mapped) && compatOff(model)))efforts.push('off');
    }
  }
  const tiers:BrowserTier[]=[];
  if(sdk && host.branch && host.tiers && gatewayTierRoute(choice,model)){
    const declared=declaredServiceTiers(choice.details?.raw);
    if(sdk.realizesPriorityServiceTier('priority',model) && (!declared || declared.has('priority')))tiers.push('priority');
    if(sdk.shouldSendServiceTier('flex',model) && (!declared || declared.has('flex')))tiers.push('flex');
    if(tiers.length)tiers.push('clear');
  }
  return {efforts,tiers};
}

/** OMP's native setModel appends the exact model change, then may re-clamp thinking and append that change too. */
export function switchAdvancedOnBranch(branch:NonNullable<ModelControlHost['branch']>,before:string|null,selector:string):boolean {
  let leaf=branch.getLeafId();
  if(leaf===before || leaf===null)return false;
  let entry=branch.getEntry(leaf);
  if(entry?.type==='thinking_level_change' && entry.parentId!==null && entry.parentId!==before){
    leaf=entry.parentId;entry=branch.getEntry(leaf);
  }
  return entry?.type==='model_change' && entry.model===selector && entry.parentId===before && !entry.resolvedModelIsFallback;
}
