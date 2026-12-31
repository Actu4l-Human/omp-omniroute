import {catalogKind,isModelId} from './catalog-row.ts';
import {asRecord} from './gateway.ts';

export type MigrationReason='legacy-stacked-alias'|'retired-claude-web'|
 'retired-copilot-mai-code-1.1-flash'|'retired-tencent-aistudio-web'|
 'retired-tinycms-web'|'retired-felo-web'|'retired-gemini-cli'|
 'retired-qwen-web'|'retired-logfare'|'retired-cgpt-web'|'retired-microsoft-designer-web'|
 'retired-megabrain'|'retired-renderhour'|'retired-clarifai'|'retired-lambda-ai'|
 'retired-galadriel'|'retired-crof'|'retired-playht'|'retired-gitlawb-gmi';
export interface MigrationHint {reason?:MigrationReason;suggestedId?:string}

type CatalogRow=Record<string,unknown>;
type ExactRow=(id:string)=>CatalogRow|undefined;

const retiredClaude:Readonly<Record<string,true>>={'claude-fable-5-1':true,'claude-fable-5':true,'claude-opus-5':true,
 'claude-opus-4-8':true,'claude-opus-4-7':true,'claude-opus-4-6':true,'claude-sonnet-4-6':true,'claude-haiku-4-5-20251001':true};
const retiredMAI='mai-code-1.1-flash',replacementMAI='mai-code-2-flash';
type RetiredProviderReason=Exclude<MigrationReason,'legacy-stacked-alias'|'retired-claude-web'|'retired-copilot-mai-code-1.1-flash'>;
const retiredProviderAliases:Readonly<Record<RetiredProviderReason,readonly string[]>>={
 'retired-tencent-aistudio-web':['tasw','tencent-aistudio-web'],
 'retired-tinycms-web':['tcw','tinycms-web'],
 'retired-felo-web':['felo','felo-web'],
 'retired-gemini-cli':['gemini-cli'],
 'retired-qwen-web':['qw','qwen-web'],
 'retired-logfare':['logfare'],
 'retired-cgpt-web':['cgpt-web'],
 'retired-microsoft-designer-web':['msdesigner','microsoft-designer-web'],
 'retired-megabrain':['mb','megabrain'],
 'retired-renderhour':['renderhour'],
 'retired-clarifai':['clarifai'],
 'retired-lambda-ai':['lambda-ai','lambda'],
 'retired-galadriel':['galadriel'],
 'retired-crof':['crof'],
 'retired-playht':['playht'],
 'retired-gitlawb-gmi':['gitlawb-gmi','glb-gmi'],
};
const retiredPrefixReason=new Map<string,RetiredProviderReason>(
 Object.entries(retiredProviderAliases).flatMap(([reason,prefixes])=>prefixes.map(prefix=>[prefix,reason as RetiredProviderReason] as const)),
);
const reviewedAliases:Record<string,string>={cc:'claude',trk:'tokenrouter'};
const legacyAdaptaIds:Readonly<Record<string,true>>={'adapta-gpt':true,'adapta-claude':true,'adapta-gemini':true,'adapta-grok':true,'adapta-deepseek':true,'adapta-llama':true};
const codexForcedEffort=/^(cx|codex)\/([A-Za-z0-9][A-Za-z0-9._-]*?)(?:-(?:none|minimal|low|medium|high|xhigh|max|ultra)|\((?:max|ultra)\))$/;
const routeSuffix=/^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/;

export function retiredSelectorReason(id:string):MigrationReason|undefined {
 const slash=id.indexOf('/');
 if(slash<1)return;
 const prefix=id.slice(0,slash),bare=id.slice(slash+1);
 if((prefix==='cw' || prefix==='claude-web') && Object.hasOwn(retiredClaude,bare))return 'retired-claude-web';
 if((prefix==='gh' || prefix==='github') && bare===retiredMAI)return 'retired-copilot-mai-code-1.1-flash';
 const retiredProvider=retiredPrefixReason.get(prefix);
 if(retiredProvider && routeSuffix.test(bare))return retiredProvider;
}

/** Only the consolidated API prefix changed, not the Coding or Web routes. */
export function moonshotSuccessor(id:string):string|undefined {
 if(/^moonshot\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id))return `kimi/${id.slice('moonshot/'.length)}`;
}

export function isPublicModelRow(row:CatalogRow):boolean {
 return (row.object===undefined || row.object==='model') &&
  (row.visibility===undefined || row.visibility==='list') &&
  (row.supported_in_api===undefined || row.supported_in_api===true);
}

/** A duplicate ID cannot attest the identity of a replacement. Only index when asked. */
export function uniqueCatalogRows(rows:readonly unknown[]):ExactRow {
 let index:Map<string,CatalogRow|null>|undefined;
 return id=>{
  if(!index){
   index=new Map();
   for(const candidate of rows){
    const row=asRecord(candidate);
    if(row && isModelId(row.id))index.set(row.id,index.has(row.id)?null:row);
   }
  }
  return index.get(id)??undefined;
 };
}

function directRow(row:CatalogRow|undefined,owner:string,bare:string,parent:string|null,allowCustom:boolean):row is CatalogRow {
 return !!row && isPublicModelRow(row) && catalogKind(row)==='chat' && row.owned_by===owner && row.root===bare &&
  (row.parent??null)===parent && row.dynamic!==true &&
  (row.custom===undefined || row.custom===false || allowCustom && row.custom===true);
}

function aliasReplacement(alias:string,owner:string,bare:string,listed:Pick<ReadonlySet<string>,'has'>,exact:ExactRow,allowCustom:boolean){
 const id=`${alias}/${bare}`,mirror=`${owner}/${bare}`;
 // In canonical-only mode the public row has no parent. A missing alias
 // does not authorize a dangling mirror that still points at that alias.
 if(!listed.has(id))return listed.has(mirror) && directRow(exact(mirror),owner,bare,null,allowCustom)?mirror:undefined;
 const row=exact(id);
 if(!directRow(row,owner,bare,null,allowCustom))return;
 if(listed.has(mirror)){
  const canonical=exact(mirror);
  if(!directRow(canonical,owner,bare,id,allowCustom) || (canonical.custom===true)!==(row.custom===true) ||
   canonical.api_format!==row.api_format)return;
  const left=row.supported_endpoints,right=canonical.supported_endpoints;
  if(left!==right && (!Array.isArray(left) || !Array.isArray(right) ||
   left.length!==right.length || !left.every((endpoint,i)=>typeof endpoint==='string' && endpoint===right[i])))return;
 }
 return id;
}

function preferredReplacement(prefix:string,alias:string,owner:string,bare:string,visible:Pick<ReadonlySet<string>,'has'>,exact:ExactRow):string|undefined {
 const aliasId=`${alias}/${bare}`,canonicalId=`${owner}/${bare}`;
 const hasCanonical=visible.has(canonicalId);
 if((prefix===alias || !hasCanonical) && visible.has(aliasId) && directRow(exact(aliasId),owner,bare,null,false))return aliasId;
 if(!hasCanonical)return;
 const row=exact(canonicalId);
 if(directRow(row,owner,bare,null,false) ||
  directRow(row,owner,bare,aliasId,false) && aliasReplacement(alias,owner,bare,visible,exact,false)===aliasId)return canonicalId;
}

/** Compute a hint from one authoritative roster, never as a resolution fallback. */
export function modelMigration(id:string,visible:Pick<ReadonlySet<string>,'has'>,exact:ExactRow):MigrationHint|undefined {
 if(visible.has(id))return;
 const retired=retiredSelectorReason(id);
 if(retired==='retired-copilot-mai-code-1.1-flash'){
  if(visible.has(`gh/${retiredMAI}`) || visible.has(`github/${retiredMAI}`))return;
  const suggestedId=aliasReplacement('gh','github',replacementMAI,visible,exact,false);
  return {reason:retired,...(suggestedId?{suggestedId}:{})};
 }
 if(retired){
  const bare=id.slice(id.indexOf('/')+1);
  const aliases=retired==='retired-claude-web'?['cw','claude-web']:retiredProviderAliases[retired as RetiredProviderReason];
  if(!aliases.some(prefix=>visible.has(`${prefix}/${bare}`)))return {reason:retired};
  return;
 }
 const kimi=moonshotSuccessor(id);
 if(kimi && visible.has(kimi)){
  const row=exact(kimi),bare=kimi.slice('kimi/'.length);
  // Older gateways omitted owner and root on otherwise exact Moonshot API rows.
  if(row && isPublicModelRow(row) && catalogKind(row)==='chat' && (row.owned_by===undefined || row.owned_by==='kimi') &&
   (row.root===undefined || row.root===bare) && row.parent==null && row.dynamic!==true &&
   (row.custom===undefined || row.custom===false))return {suggestedId:kimi};
 }
 const slash=id.indexOf('/');
 if(slash>0){
  const prefix=id.slice(0,slash),bare=id.slice(slash+1);
  if((prefix==='adapta-web' || prefix==='adp-web') && Object.hasOwn(legacyAdaptaIds,bare)){
   const suggestedId=preferredReplacement(prefix,'adp-web','adapta-web','adapta-one',visible,exact);
   if(suggestedId)return {suggestedId};
  }
  const forced=codexForcedEffort.exec(id);
  if(forced){
   const suggestedId=preferredReplacement(forced[1],'cx','codex',forced[2],visible,exact);
   if(suggestedId)return {suggestedId};
  }
 }
 const next=id.indexOf('/',slash+1);
 if(slash<1 || next<0)return;
 const prefix=id.slice(0,slash),alias=id.slice(slash+1,next),bare=id.slice(next+1);
 const owner=Object.hasOwn(reviewedAliases,alias)?reviewedAliases[alias]:undefined;
 // These public aliases are distinct from their canonical providers. Do not
 // generalize to self-aliases, legitimate upstream namespaces, or other nodes.
 if(!owner || prefix!==alias && prefix!==owner || !routeSuffix.test(bare) ||
  bare.startsWith(`${alias}/`) || bare.startsWith(`${owner}/`) || alias==='cc' && bare.includes('/'))return;
 if(visible.has(`${prefix===alias?owner:alias}/${alias}/${bare}`))return;
 const suggestedId=aliasReplacement(alias,owner,bare,visible,exact,true);
 if(suggestedId)return {reason:'legacy-stacked-alias',suggestedId};
}
