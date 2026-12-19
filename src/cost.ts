export const nonnegative=(v:unknown):number|undefined=>typeof v==='number'&&Number.isFinite(v)&&v>=0?v:undefined;
export interface UsageCost {usd:number;source:'usage.cost_in_usd_ticks'|'usage.cost';}

/** Exact provider ticks take precedence over a decimal total. Credits have no universal USD conversion. */
export function readUsageCost(usage:unknown):UsageCost|undefined {
  if (!usage || typeof usage!=='object' || Array.isArray(usage)) return undefined;
  const fields=usage as Record<string,unknown>;
  const ticks=nonnegative(fields.cost_in_usd_ticks);
  if(ticks!==undefined)return {usd:ticks/1e10,source:'usage.cost_in_usd_ticks'};
  const usd=nonnegative(fields.cost);
  return usd===undefined?undefined:{usd,source:'usage.cost'};
}
export function readReportedCost(payload: unknown): number|undefined {
  if (!payload || typeof payload!=='object' || Array.isArray(payload)) return undefined;
  return readUsageCost((payload as Record<string,unknown>).usage)?.usd;
}
/** For transports whose prior total can differ from the sum of their components. */
export function applyReportedCost(cost:{input:number;output:number;cacheRead:number;cacheWrite:number;total:number},reported:number):void {
  if (!Number.isFinite(reported) || reported<0) return;
  const estimate=cost.input+cost.output+cost.cacheRead+cost.cacheWrite;
  if (Number.isFinite(estimate) && estimate>0) {
    cost.input=(cost.input/estimate)*reported;cost.output=(cost.output/estimate)*reported;
    cost.cacheRead=(cost.cacheRead/estimate)*reported;cost.cacheWrite=(cost.cacheWrite/estimate)*reported;
  } else {
    // OMP also has component-only aggregators. This is an accounting allocation,
    // not a claim that the entire request was billed as input tokens.
    cost.input=reported;cost.output=0;cost.cacheRead=0;cost.cacheWrite=0;
  }
  cost.total=reported;
}
