import {THINKING_EFFORTS,realizesPriorityServiceTier,serviceTierFamily,shouldSendServiceTier,type Effort,type Model,type ServiceTierByFamily} from '@oh-my-pi/pi-ai';
import type {ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import type {OmniRouteModel} from './catalog.ts';
import type {ModelChoice} from './model-inspector.ts';
import {preservesWireId} from './model-diagnostics.ts';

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

export function gatewayTierRoute(choice:ModelChoice,model:Model|undefined): model is Model {
  // Host classification alone cannot establish that a relay accepts the tier.
  const raw=choice.details?.raw,owner=raw?.owned_by;
  return !!model && /^(?:cx|codex)\/[^/]+$/.test(model.id) && raw?.custom!==true &&
    (owner===undefined || owner==='codex' || owner==='cx') && serviceTierFamily(model)==='openai' &&
    (model.api==='openai-responses' || model.api==='openai-completions');
}

export function modelSwitchCapabilities(choice:ModelChoice,model:Model|undefined,host:ModelControlHost) {
  const mapped=choice.model;
  const efforts:BrowserEffort[]=[];
  if(host.branch && host.thinking && model?.reasoning && mapped?.reasoning && !choice.details?.fixedEffort && !choice.details?.alwaysReasons){
    const reviewed=mapped.thinking?.efforts,available=model.thinking?.efforts;
    if(reviewed && available){
      for(const effort of THINKING_EFFORTS)if(reviewed.includes(effort) && available.includes(effort))efforts.push(effort);
      const compatOff=(candidate:OmniRouteModel|Model)=>candidate.compat && 'reasoningDisableMode' in candidate.compat &&
        candidate.compat.reasoningDisableMode==='none-effort';
      if(efforts.length && (model.api==='anthropic-messages' || compatOff(mapped) && compatOff(model)))efforts.push('off');
    }
  }
  const tiers:BrowserTier[]=[];
  if(host.branch && host.tiers && gatewayTierRoute(choice,model)){
    if(realizesPriorityServiceTier('priority',model))tiers.push('priority');
    if(shouldSendServiceTier('flex',model))tiers.push('flex');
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
