import type {Model} from '@oh-my-pi/pi-ai';
import type {ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import type * as settingsSdk from '@oh-my-pi/pi-coding-agent/config/settings';
import type * as resolverSdk from '@oh-my-pi/pi-coding-agent/config/model-resolver';
import type * as rolesSdk from '@oh-my-pi/pi-coding-agent/config/model-roles';
import type * as modelSettingsSdk from '@oh-my-pi/pi-coding-agent/config/model-settings';
import type * as sessionSettingsSdk from '@oh-my-pi/pi-coding-agent/session/settings';
import {isModelId,mapCatalog,PROVIDER,type Catalog,type CatalogSkipReason,type Config} from './catalog.ts';
import {asRecord} from './gateway.ts';
import type {ModelOverrides} from './overrides.ts';
import {containsCredential} from './redaction.ts';
import type {Registration} from './registration.ts';

const speechProvider=`${PROVIDER}-speech`;
const providers=[PROVIDER,speechProvider,`${PROVIDER}-systemone`,`${PROVIDER}-decisions`];
const maxRoles=24,maxSelectors=8,maxRoleInputs=256,maxPatterns=64;
const efforts=['inherit','off','auto','minimal','low','medium','high','xhigh','max','persistent'] as const;
const speeds=['fast','ultrafast','slow','std'];
const kinds=['chat','tiny','image','tts','stt','judge','search','embedding','rerank','video'] as const;
type Kind=(typeof kinds)[number];
type Effort=(typeof efforts)[number];
type Secrets=readonly (string|undefined)[];
type RoleIssue='retired-claude-web'|'cached-not-listed'|'not-in-catalog'|'catalog-absence-unconfirmed'|
 'discovery-rejected'|'incompatible-kind'|'tools-unsupported'|'effort-unsupported'|'audio-companion-missing'|'not-available-in-omp';
interface RoleTarget {provider:string;id:string;kind?:Kind}
interface RoleSelector extends RoleTarget {effort?:Effort;issues:RoleIssue[];rejections?:CatalogSkipReason[]}
interface RoleAssignment {
 role:string;source?:'runtime'|'overlay'|'project'|'global'|'default';selectors:RoleSelector[];
 resolved?:RoleTarget;resolution?:'omniroute'|'other-provider'|'unresolved';
 presetOverride?:'applied'|'cleared'|'shadowed';presetSelectors?:RoleTarget[];omittedSelectors?:number;
}
export interface RoleDiagnostics {
 settings:'effective'|'registry'|'unavailable';current?:RoleSelector;
 preset?:{name?:string;state:'selected'|'missing'|'unknown';defaultThinkingLevel?:Effort};
 localCatalog:'observed'|'last-good'|'stale'|'cached'|'unconfirmed';assignments:RoleAssignment[];omittedRoles?:number;omittedRoleInputs?:number;
}
export interface RoleContext {ctx:ExtensionContext;provider?:Registration}

const retiredIds:Record<string,true>={'claude-fable-5-1':true,'claude-fable-5':true,'claude-opus-5':true,
 'claude-opus-4-8':true,'claude-opus-4-7':true,'claude-opus-4-6':true,'claude-sonnet-4-6':true,'claude-haiku-4-5-20251001':true};
export function retiredClaudeWebId(id:string):boolean {
 const slash=id.indexOf('/');
 return slash>0 && (id.slice(0,slash)==='cw' || id.slice(0,slash)==='claude-web') && Object.hasOwn(retiredIds,id.slice(slash+1));
}

export function displayModelId(value:unknown,secrets:Secrets):value is string {
 return isModelId(value) && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value) && !/\b(?:Bearer\s+\S|sk-[A-Za-z0-9_-]{8,})/i.test(value) && !containsCredential(value,secrets);
}

// OMP invokes commands under ExtensionRunner.runScoped. The registry settings may
// not be those of the calling session (e.g. a child can inherit the registry).
// Do not load Bun SDK code in Node adapters, or require private subpaths at startup.
type HostModules=[typeof settingsSdk|undefined,typeof resolverSdk|undefined,typeof rolesSdk|undefined,
 typeof modelSettingsSdk|undefined,typeof sessionSettingsSdk|undefined];
let sdk:Promise<HostModules>|undefined;
async function roleSettings(ctx:ExtensionContext){
 const modules=process.versions.bun?await (sdk??=Promise.all([
  import('@oh-my-pi/pi-coding-agent/config/settings').catch(()=>undefined),
  import('@oh-my-pi/pi-coding-agent/config/model-resolver').catch(()=>undefined),
  import('@oh-my-pi/pi-coding-agent/config/model-roles').catch(()=>undefined),
  import('@oh-my-pi/pi-coding-agent/config/model-settings').catch(()=>undefined),
  import('@oh-my-pi/pi-coding-agent/session/settings').catch(()=>undefined),
 ])):undefined;
 let settings:settingsSdk.Settings|undefined;
 let source:RoleDiagnostics['settings']='unavailable';
 try {
  if(ctx.cwd && typeof modules?.[0]?.findScopedSettings==='function'){
   settings=modules[0].findScopedSettings(ctx.cwd);
   if(settings)source='effective';
  }
  if(!settings){settings=ctx.modelRegistry?.mirrorInputs?.().settings;if(settings)source='registry';}
 }catch { /* No unrelated/global settings fallback. */ }
 return {settings,source,modules};
}

function kindOf(value:unknown):Kind|undefined {
 return kinds.find(kind=>kind===value);
}
function safeTarget(model:Model|undefined,secrets:Secrets):RoleTarget|undefined {
 if(!model || !providers.includes(model.provider) || !displayModelId(model.id,secrets))return;
 const kind=kindOf(model.kind??'chat');
 return {provider:model.provider,id:model.id,...(kind?{kind}:{})};
}
function splitEffort(value:string):Effort|undefined {
 const direct=efforts.find(effort=>effort===value);
 if(direct || value.length<2)return direct;
 const hits=efforts.filter(effort=>effort!=='auto' && effort.startsWith(value));
 return hits.length===1?hits[0]:undefined;
}
const nonChatRoles=['speech','dictation','image','web','judge'];
function compatibleKind(role:string,kind:Kind){
 switch(role){
  case 'speech':return kind==='tts';
  case 'dictation':return kind==='stt';
  case 'image':return kind==='image';
  case 'web':return kind==='search' || kind==='chat'; // Chat needs a host search hook; check it after resolution.
  case 'judge':return kind==='judge' || kind==='tiny' || kind==='chat';
  case 'tiny':case 'memory':return kind==='tiny' || kind==='chat';
  default:return kind==='chat';
 }
}

export interface RoleCatalog {payload:{data:unknown[]};ids:Set<string>;overrides?:ModelOverrides;absenceUsable:boolean}
export async function describeRoles({ctx,provider}:RoleContext,config:Config,secrets:Secrets,live?:RoleCatalog):Promise<RoleDiagnostics> {
 const {settings,source,modules}=await roleSettings(ctx);
 const report:RoleDiagnostics={settings:source,localCatalog:'unconfirmed',assignments:[]};
 const state=provider?.state;
 const local=state?.catalog;
 const registry=ctx.modelRegistry;
 const discovery=registry?.getProviderDiscoveryState?.(PROVIDER);
 report.localCatalog=state?.lastGood?'last-good':(state?.lastError && state.lastSuccess!==undefined) || discovery?.stale?'stale':
  state?.lastSuccess!==undefined?'observed':discovery?.status==='cached'?'cached':'unconfirmed';
 const current=ctx.models?.current?.()??ctx.model;
 const active=safeTarget(current,secrets);
 const effective=asRecord(settings?.getModelRoles?.())??{};
 if(typeof settings?.getModelRoles!=='function')report.settings='unavailable';
 const preset=settings?.sessionModelPreset;
 const lookup=typeof settings?.getOwnedModelPreset==='function';
 const saved=preset?settings?.getOwnedModelPreset?.(preset.preset):undefined;
 const savedRoles=asRecord(asRecord(saved?.entry)?.modelRoles);
 const edited=asRecord(preset?.roles);
 const configuredRoles=modules?.[3]?.cfgModelRoles;
 const underlying=edited && configuredRoles && settings?asRecord(settings.underlyingValue?.(configuredRoles)):undefined;
 const cached=new Map<string,Map<string,Model>>();
 for(const name of providers){
  const models=registry?.getProviderModels?.(name);
  if(!models)continue;
  const rows=new Map<string,Model>();
  for(const model of models)if(model.provider===name)rows.set(model.id,model);
  cached.set(name,rows);
 }
 function known(name:string,id:string){
  return cached.get(name)?.has(id) || name===current?.provider && current.id===id ||
   (name===speechProvider ? local?.speechTwins?.has(id) : name===PROVIDER && (live?.ids.has(id)||local?.metadata.has(id)||local?.rejections.has(id)));
 }
 // Always try the exact ID before OMP's optional routing/effort suffixes. An
 // unqualified selector is in scope only if we have evidence it names this gateway.
 function parse(pattern:string):Omit<RoleSelector,'issues'>|undefined {
  const slash=pattern.indexOf('/');
  const prefix=slash===-1?'':pattern.slice(0,slash).toLowerCase();
  const qualified=providers.includes(prefix);
  const name=qualified?prefix:PROVIDER;
  let id=qualified?pattern.slice(slash+1):pattern;
  let effort:Effort|undefined;
  if(!known(name,id)){
   for(let i=0;i<2;i++){
    const colon=id.lastIndexOf(':');
    if(colon<=0)break;
    const suffix=id.slice(colon+1),level=splitEffort(suffix);
    if(level)effort??=level;
    else if(suffix.length<2 || !speeds.some(speed=>speed.startsWith(suffix)))break;
    id=id.slice(0,colon);
    if(known(name,id))break;
   }
  }
  if(!displayModelId(id,secrets) || (!qualified && !known(name,id) && !retiredClaudeWebId(id)))return;
  return {provider:name,id,...(effort?{effort}:{})};
 }
 const resolver=modules?.[1];
 function patterns(value:unknown):string[]{
  if(typeof value!=='string' || value.length>4096)return [];
  // Configurable role aliases can branch recursively. Keep diagnostics finite,
  // including when one alias repeats an entire list of other aliases.
  let lookups=64;
  const roleLookup={getModelRole(role:string){
   const selector=Object.hasOwn(effective,role)?effective[role]:undefined;
   return --lookups>=0 && typeof selector==='string' && selector.length<=4096?selector:undefined;
  }};
  const expanded=resolver?.resolveConfiguredModelPatterns?.(value,roleLookup);
  return (expanded??value.split(',').map(pattern=>pattern.trim()).filter(Boolean)).slice(0,maxPatterns);
 }
 function parseTargets(patterns:string[]){
  const entries:Omit<RoleSelector,'issues'>[]=[];
  for(const pattern of patterns){
   const target=parse(pattern);
   if(target && !entries.some(({provider,id,effort})=>provider===target.provider && id===target.id && effort===target.effort))entries.push(target);
  }
  return entries;
 }
 const safeRole=(role:string)=>/^[a-z][\w-]{0,79}$/i.test(role) && displayModelId(role,secrets);
 function sourceOf(role:string){
  const provenance=settings?.getModelRoleProvenance?.(role)??settings?.getModelRoleSource?.(role);
  return provenance==='runtime'||provenance==='overlay'||provenance==='project'||provenance==='global'||provenance==='default'?provenance:undefined;
 }
 const prepared:{assignment:RoleAssignment;targets:Omit<RoleSelector,'issues'>[]}[]=[];
 const ids=new Set<string>();
 if(active?.provider===PROVIDER || active?.provider===speechProvider)ids.add(active.id);
 const builtInRoles:readonly string[]=settings?modules?.[2]?.MODEL_ROLE_IDS??[]:[];
 const roles=new Set(Object.keys(effective));
 for(const role of Object.keys(edited??{}))roles.add(role);
 for(const role of builtInRoles)roles.add(role);
 let available:Model[]|undefined;
 let omitted=0,examined=0;
 for(const role of roles){
  if(examined++===maxRoleInputs){report.omittedRoleInputs=roles.size-maxRoleInputs;break;}
  if(!safeRole(role))continue;
  const value=Object.hasOwn(effective,role)?effective[role]:undefined;
  const edit=edited && Object.hasOwn(edited,role)?edited[role]:undefined;
  // A preset tombstone clears the explicit value, not the host's built-in fallbacks.
  const implicit=value===undefined && role!=='default' && builtInRoles.includes(role);
  const selectors=patterns(implicit?`@${role}`:value);
  const routeTargets=parseTargets(selectors);
  const previous=edit===null?(savedRoles && Object.hasOwn(savedRoles,role)?savedRoles[role]:
   settings?.getProjectModelRole?.(role)??settings?.getGlobalModelRole?.(role)):edit;
  const editedTargets=parseTargets(patterns(previous));
  let model:Model|undefined;
  let resolved=false;
  // Resolve against the host's eligible models, not a gateway-only pool that
  // could falsely turn an unrelated fallback into the selected model.
  if(prepared.length<maxRoles && selectors.length && resolver?.resolveModelRoleValue && typeof registry?.getAvailable==='function'){
   available??=registry.getAvailable('all');
   const accepts=settings && modules?.[2]?.getRoleInfo?.(role,settings)?.accepts;
   // These patterns were already expanded, so don't re-expand aliases here.
   model=resolver.resolveModelRoleValue(selectors.join(','),accepts?available.filter(accepts):available,
    {settings,roleLookup:{getModelRole:()=>undefined}}).model;
   resolved=true;
  }
  const resolvedTarget=safeTarget(model,secrets);
  if(!routeTargets.length && !editedTargets.length && !resolvedTarget)continue;
  if(prepared.length===maxRoles){omitted++;continue;}
  const provenance=sourceOf(role);
  const assignment:RoleAssignment={role,selectors:[],...(provenance?{source:provenance}:{})};
  if(resolvedTarget)assignment.resolved=resolvedTarget;
  if(resolved)assignment.resolution=resolvedTarget?'omniroute':model && !providers.includes(model.provider)?'other-provider':'unresolved';
  if((routeTargets.length || editedTargets.length) && (edit===null || typeof edit==='string')){
   const matches=(candidate:unknown)=>edit===null?candidate==null:typeof candidate==='string' && candidate.trim()===edit.trim();
   // When an overlay shadows the edit but runtime sets the same value back,
   // the effective value alone is not evidence that the preset edit applied.
   const effectiveEdit=matches(value) && (!underlying || matches(Object.hasOwn(underlying,role)?underlying[role]:undefined));
   assignment.presetOverride=!effectiveEdit || provenance==='overlay'?'shadowed':edit===null?'cleared':'applied';
   if(assignment.presetOverride==='shadowed' && editedTargets.length)assignment.presetSelectors=editedTargets.slice(0,maxSelectors);
  }
  if(routeTargets.length>maxSelectors)assignment.omittedSelectors=routeTargets.length-maxSelectors;
  const limited=routeTargets.slice(0,maxSelectors);
  for(const {id,provider:name} of limited)if(name===PROVIDER || name===speechProvider)ids.add(id);
  prepared.push({assignment,targets:limited});
 }
 if(omitted)report.omittedRoles=omitted;
 if(preset && (prepared.length || active)){
  const name=preset.preset;
  const thinking=modules?.[4]?.cfgDefaultThinkingLevel;
  const configured=thinking && settings?thinking.get(settings):preset.defaultThinkingLevel;
  const level=typeof configured==='string'?splitEffort(configured):undefined;
  report.preset={state:lookup?(saved?'selected':'missing'):'unknown',
   ...(typeof name==='string' && safeRole(name)?{name}:{}),...(level?{defaultThinkingLevel:level}:{})};
 }
 const liveProjection=live && ids.size?mapCatalog({data:live.payload.data.filter(row=>{
  const id=asRecord(row)?.id;return typeof id==='string' && ids.has(id);
 })},config,live.overrides,true):undefined;
 const liveModels=new Map<string,Map<Kind,Catalog['models'][number]>>();
 for(const model of liveProjection?.models??[]){
  const kind=kindOf(model.kind);
  if(!kind)continue;
  let byKind=liveModels.get(model.id);
  if(!byKind)liveModels.set(model.id,byKind=new Map());
  byKind.set(kind,model);
 }
 function diagnose(target:Omit<RoleSelector,'issues'>,role:string,unresolved=false):RoleSelector {
   const {provider:name,id,effort}=target;
   const registered=cached.get(name)?.get(id)??(current?.provider===name && current.id===id?current:undefined);
   const primary=name===PROVIDER,companion=name===speechProvider;
   const byKind=liveModels.get(id);
   const twin=liveProjection?.speechTwins?.has(id)??false;
   const liveKind=kindOf((companion && twin?liveProjection?.speechTwins?.get(id):primary?liveProjection?.metadata.get(id):undefined)?.kind);
   const mappedKind=primary && twin && liveKind==='stt' && !provider?.speechProvider && registered?.kind==='tts'?'tts':liveKind;
   const localCatalogKind=kindOf((companion?local?.speechTwins?.get(id):primary?local?.metadata.get(id):undefined)?.kind);
   const kind=kindOf(registered?.kind??(registered?'chat':undefined))??mappedKind??localCatalogKind;
   const mapped=mappedKind?byKind?.get(mappedKind):undefined;
   const localRow=!live && localCatalogKind?local?.models.find(candidate=>candidate.id===id && candidate.kind===localCatalogKind):undefined;
   const row=registered??mapped??localRow;
   const issues:RoleIssue[]=[];
   if((primary || companion) && retiredClaudeWebId(id))issues.push('retired-claude-web');
   const rejections=primary||companion?(liveProjection?.rejections.get(id)??(!live?local?.rejections.get(id):undefined)):undefined;
   if(rejections?.length && !mappedKind && (!registered || live?.ids.has(id)))issues.push('discovery-rejected');
   if((primary||companion) && !live?.ids.has(id)){
    issues.push(live?.absenceUsable?(registered||localCatalogKind?'cached-not-listed':'not-in-catalog'):'catalog-absence-unconfirmed');
   }else if(!primary && !companion && !registered)issues.push('catalog-absence-unconfirmed');
   if((kind && !compatibleKind(role,kind)) || (mappedKind && !compatibleKind(role,mappedKind)) ||
    (role==='web' && registered && kind==='chat' && registered.webSearch===undefined))issues.push('incompatible-kind');
   if(!nonChatRoles.includes(role) && (row?.supportsTools===false || mapped?.supportsTools===false || rejections?.includes('tools-required')))issues.push('tools-unsupported');
   if(row && effort && effort!=='off' && effort!=='inherit' && effort!=='auto' &&
    (!row.reasoning || !row.thinking?.efforts?.some(supported=>supported===effort) ||
    (mapped && !mapped.thinking?.efforts?.some(supported=>supported===effort))))issues.push('effort-unsupported');
   const expectsCompanion=companion || primary && role==='speech' && (twin || local?.speechTwins?.has(id)) && registered?.kind!=='tts';
   const companionRow=cached.get(speechProvider)?.get(id)??(current?.provider===speechProvider && current.id===id?current:undefined);
   if(expectsCompanion){
    const discovery=registry?.getProviderDiscoveryState?.(speechProvider);
    if(companionRow?.kind!=='tts' || registry?.hasProvider?.(speechProvider)===false || state?.speechRefreshFailed ||
     discovery?.status==='unauthenticated' || discovery?.status==='unavailable' ||
     (available && !available.some(model=>model.provider===speechProvider && model.id===id && model.kind==='tts')))issues.push('audio-companion-missing');
   }
   if(unresolved && mappedKind && !issues.length)issues.push('not-available-in-omp');
   return {...target,...(kind?{kind}:{}),issues,...(rejections?.length?{rejections}:{})};
 }
 for(const {assignment,targets:scoped} of prepared){
  for(const target of scoped)assignment.selectors.push(diagnose(target,assignment.role,assignment.resolution==='unresolved'));
  report.assignments.push(assignment);
 }
 if(active)report.current=diagnose(active,active.kind==='tts'?'speech':active.kind==='stt'?'dictation':active.kind==='image'?'image':
  active.kind==='judge'?'judge':active.kind==='search'?'web':'default');
 return report;
}
