import type {Model} from '@oh-my-pi/pi-ai';
import type {ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import {roleSettings} from './role-diagnostics.ts';

export type FitContextWindow = (model:Model)=>Model;
const unchanged:FitContextWindow=model=>model;

/** Registry rows can belong to another session. OMP fits each projected row
 * to the caller's current settings, not to the active model's window. */
export async function contextFitter(ctx:ExtensionContext,profileDir?:string,agent?:string):Promise<FitContextWindow>{
  const registry=ctx.modelRegistry;
  if(!process.versions.bun || !registry?.fitContextWindow)return unchanged;
  const {settings}=await roleSettings(ctx,profileDir);
  if(!settings)return unchanged;
  let scope=settings;
  if(agent){
    // The Bun task runtime restores root thresholds for grandchildren before
    // applying the named child's override. A plain settings overlay cannot.
    const {cfgTaskAgentCompactionThresholdOverrides}=await import('@oh-my-pi/pi-coding-agent/task/settings');
    const overrides=cfgTaskAgentCompactionThresholdOverrides.get(settings);
    const named=Object.hasOwn(overrides,agent) && overrides[agent]!=null;
    if(named || ctx.agent?.kind==='sub'){
      const {createSubagentSettings}=await import('@oh-my-pi/pi-coding-agent/task/executor');
      scope=createSubagentSettings(settings,named?{'compaction.modelThresholdsEnabled':false}:undefined);
    }
  }
  return model=>registry.fitContextWindow(model,scope);
}
