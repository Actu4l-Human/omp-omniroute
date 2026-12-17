import { PROVIDER, type Catalog, type OmniRouteModel } from './catalog.ts';
export type ChangeCategory='rates'|'capabilities'|'limits'|'transport';
export interface CatalogModelName {id:string;name:string;kind?:'stt'|'tts';selector?:string}
export interface CatalogDiff {
  added:CatalogModelName[];
  removed:CatalogModelName[];
  changed:(CatalogModelName & {categories:ChangeCategory[]})[];
}
const sorted=(values:readonly string[]|undefined)=>[...(values??[])].sort();
function signature(catalog:Catalog,model:OmniRouteModel):Record<ChangeCategory,unknown> {
  const speech=model.kind==='tts'?catalog.speechTwins?.get(model.id):undefined;
  const meta=speech??catalog.metadata.get(model.id);
  return {
    rates:[model.cost,meta?.pricingStatus,meta?.creditMetered,sorted(meta?.missingPriceFields)],
    capabilities:[model.reasoning,meta?.fixedEffort,meta?.alwaysReasons,model.supportsTools,meta?.tools,meta?.structuredOutput,sorted(model.input),
      sorted(model.speechFormats),model.thinking?.mode,sorted(model.thinking?.efforts),
      model.compat && 'supportsReasoningEffort' in model.compat ? model.compat.supportsReasoningEffort : undefined,
      model.compat && 'reasoningDisableMode' in model.compat ? model.compat.reasoningDisableMode : undefined],
    limits:[model.contextWindow,model.maxTokens,model.imageCountBudget,meta?.limits?.contextLength,meta?.limits?.maxInputTokens,meta?.limits?.maxOutputTokens],
    transport:[model.kind,model.api==='omniroute-chat'?'openai-completions':model.api],
  };
}
/** undefined means initial baseline or no meaningful change; raw metadata is deliberately ignored. */
export function diffCatalog(previous:Catalog|undefined,next:Catalog):CatalogDiff|undefined {
  if(!previous) return undefined;
  // Split speech from the primary listing on both sides of a twin addition/removal.
  // NUL is forbidden in gateway IDs; the comparison key never leaves this function.
  const split=(id:string)=>previous.speechTwins?.has(id)||next.speechTwins?.has(id);
  const listingKey=(model:OmniRouteModel)=>model.kind==='tts' && split(model.id)?`tts\0${model.id}`:model.id;
  const identity=(catalog:Catalog,{id,name=id,kind}:OmniRouteModel):CatalogModelName=>{
    if((kind!=='tts' && kind!=='stt') || !split(id))return {id,name};
    const provider=kind==='tts' && catalog.speechTwins?.has(id)?`${PROVIDER}-speech`:PROVIDER;
    return {id,name,kind,selector:`${provider}/${id}`};
  };
  const before=new Map<string,OmniRouteModel>();
  for(const model of previous.models)before.set(listingKey(model),model);
  const diff:CatalogDiff={added:[],removed:[],changed:[]};
  for(const model of next.models) {
    const listing=listingKey(model);
    const old=before.get(listing);
    if(!old) {diff.added.push(identity(next,model));continue;}
    before.delete(listing);
    const a=signature(previous,old),b=signature(next,model);
    const categories=(Object.keys(a) as ChangeCategory[]).filter(key=>JSON.stringify(a[key])!==JSON.stringify(b[key]));
    if(categories.length) diff.changed.push({...identity(next,model),categories});
  }
  for(const model of before.values())diff.removed.push(identity(previous,model));
  return diff.added.length||diff.removed.length||diff.changed.length?diff:undefined;
}
