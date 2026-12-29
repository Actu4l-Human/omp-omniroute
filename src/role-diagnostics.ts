import type {Effort as ModelEffort,Model} from '@oh-my-pi/pi-ai';
import type * as thinkingSdk from '@oh-my-pi/pi-catalog/model-thinking';
import type {ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import type * as settingsSdk from '@oh-my-pi/pi-coding-agent/config/settings';
import type * as resolverSdk from '@oh-my-pi/pi-coding-agent/config/model-resolver';
import type * as rolesSdk from '@oh-my-pi/pi-coding-agent/config/model-roles';
import type * as modelSettingsSdk from '@oh-my-pi/pi-coding-agent/config/model-settings';
import type * as sessionSettingsSdk from '@oh-my-pi/pi-coding-agent/session/settings';
import type * as speedSdk from '@oh-my-pi/pi-coding-agent/config/service-tier';
import type * as presetsSdk from '@oh-my-pi/pi-coding-agent/config/model-presets';
import type {CatalogDiff} from './changes.ts';
import {visionEvidence,wireVision} from './vision-wire.ts';
import {normalize} from 'node:path';
import {mapCatalog,PROVIDER,type Catalog,type CatalogSkipReason,type Config,type ModelMetadata} from './catalog.ts';
import {isModelId} from './catalog-row.ts';
import {asRecord} from './gateway.ts';
import type {ModelOverrides} from './overrides.ts';
import {containsCredential} from './redaction.ts';
import type {Registration} from './registration.ts';
import {judgmentProviders} from './registry-guard.ts';
import {preservesWireId} from './model-diagnostics.ts';
import {modelMigration,moonshotSuccessor,retiredSelectorReason,uniqueCatalogRows,type MigrationHint,type MigrationReason} from './selector-migrations.ts';

const speechProvider=`${PROVIDER}-speech`;
const providers=[PROVIDER,speechProvider,...judgmentProviders];
const maxRoles=24,maxSelectors=8,maxRoleInputs=256,maxPatterns=64;
const efforts=['inherit','off','auto','minimal','low','medium','high','xhigh','max','persistent'] as const;
const speeds=['fast','ultrafast','slow','std'] as const;
type Speed=(typeof speeds)[number];
const kinds=['chat','tiny','image','tts','stt','judge','search','embedding','rerank','video'] as const;
type Kind=(typeof kinds)[number];
type Effort=(typeof efforts)[number];
type Secrets=readonly (string|undefined)[];
type RoleIssue=MigrationReason|
 'cached-not-listed'|'not-in-catalog'|'catalog-absence-unconfirmed'|'discovery-rejected'|
 'incompatible-kind'|'vision-unsupported'|'vision-unverified'|'tools-unsupported'|'effort-unsupported'|
 'speed-unsupported'|'speed-unverified'|'speed-ignored-by-role'|'audio-companion-missing'|'not-available-in-omp'|'wire-id-overridden';
interface RoleTarget {provider:string;id:string;kind?:Kind}
interface RoleSelector extends RoleTarget {
 effort?:Effort;speed?:Speed;suggestedId?:string;issues:RoleIssue[];rejections?:CatalogSkipReason[];
 scope?:'matched'|'unmatched'|'unverified';vision?:string;
}
type ParsedSelector=Omit<RoleSelector,'issues'> & {scopePattern?:string};
interface RoleAssignment {
 role:string;source?:'runtime'|'overlay'|'project'|'global'|'default';selectors:RoleSelector[];
 resolved?:RoleTarget;resolution?:'omniroute'|'other-provider'|'unresolved';resolvedVision?:string;
 presetOverride?:'applied'|'cleared'|'shadowed';presetSelectors?:RoleSelector[];omittedSelectors?:number;
 hasOtherSelectors?:boolean;
}
export interface RoleDiagnostics {
 settings:'effective'|'registry'|'unavailable';current?:RoleSelector;
 preset?:{name?:string;state:'selected'|'missing'|'unknown'|'invalid'|'matches-settings';defaultThinkingLevel?:Effort;source?:'runtime'|'overlay'|'project'|'global'};
 localCatalog:'observed'|'last-good'|'stale'|'cached'|'unconfirmed';assignments:RoleAssignment[];omittedRoles?:number;omittedRoleInputs?:number;
}
export interface RoleContext {ctx:ExtensionContext;provider?:Registration}
interface RoleView {
 catalog:Catalog;catalogCurrent:boolean;hasSecret:(value:string)=>boolean;
 host:RoleSettings;onlyRole?:string;
}

const safeRoleName=/^[a-z][\w-]{0,79}$/i;

export function safeRoleId(value:string):boolean {
 return safeRoleName.test(value) && !Object.hasOwn(Object.prototype,value) && displayModelId(value,[]);
}

/** Expand aliases using OMP's precedence, with the same bounds for every diagnostic. */
export function configuredPatterns(value:string|undefined,roles:Readonly<Record<string,unknown>>,
 resolver:typeof resolverSdk|undefined):string[] {
 if(!value || value.length>4096)return [];
 let lookups=64;
 return (resolver?.resolveConfiguredModelPatterns?.(value,{getModelRole(role){
  const selector=Object.hasOwn(roles,role)?roles[role]:undefined;
  return --lookups>=0 && typeof selector==='string' && selector.length<=4096?selector:undefined;
 }})??value.split(',').map(pattern=>pattern.trim()).filter(Boolean)).slice(0,maxPatterns);
}

export function displayModelId(value:unknown,secrets:Secrets):value is string {
 return isModelId(value) &&
  !/(?:^|\/)(?:\.{1,2}|~)?\/|\\|:\/\//.test(value) && !/(?:^|\/)[a-z]:\//i.test(value) &&
  !/\b(?:Bearer\s+\S|(?:sk-|oma_live_|olx_)[\w-]{8,})/i.test(value) && !containsCredential(value,secrets);
}

// OMP invokes commands under ExtensionRunner.runScoped. The registry settings may
// not be those of the calling session (e.g. a child can inherit the registry).
// Do not load Bun SDK code in Node adapters, or require private subpaths at startup.
type HostModules=[typeof settingsSdk|undefined,typeof resolverSdk|undefined,typeof rolesSdk|undefined,
 typeof modelSettingsSdk|undefined,typeof sessionSettingsSdk|undefined,typeof speedSdk|undefined,typeof presetsSdk|undefined,
 typeof thinkingSdk|undefined];
export interface RoleSettings {settings?:settingsSdk.Settings;source:RoleDiagnostics['settings'];modules?:HostModules}
let sdk:Promise<HostModules>|undefined;
async function roleSdk(){
 if(!process.versions.bun)return;
 return sdk??=Promise.all([
  import('@oh-my-pi/pi-coding-agent/config/settings').catch(()=>undefined),
  import('@oh-my-pi/pi-coding-agent/config/model-resolver').catch(()=>undefined),
  import('@oh-my-pi/pi-coding-agent/config/model-roles').catch(()=>undefined),
  import('@oh-my-pi/pi-coding-agent/config/model-settings').catch(()=>undefined),
  import('@oh-my-pi/pi-coding-agent/session/settings').catch(()=>undefined),
  import('@oh-my-pi/pi-coding-agent/config/service-tier').catch(()=>undefined),
  import('@oh-my-pi/pi-coding-agent/config/model-presets').catch(()=>undefined),
  import('@oh-my-pi/pi-catalog/model-thinking').catch(()=>undefined),
 ]);
}

export async function roleSettings(ctx:ExtensionContext,profileDir?:string):Promise<RoleSettings> {
 const modules=await roleSdk();
 let settings:settingsSdk.Settings|undefined;
 let source:RoleDiagnostics['settings']='unavailable';
 try {
  if(ctx.cwd && typeof modules?.[0]?.findScopedSettings==='function'){
   settings=modules[0].findScopedSettings(ctx.cwd,profileDir);
   if(settings && (settings.getCwd()!==normalize(ctx.cwd) || profileDir && settings.getAgentDir()!==normalize(profileDir)))return {source,modules};
   if(settings)source='effective';
  }
  if(!settings){
   settings=ctx.modelRegistry?.mirrorInputs?.().settings;
   if(settings && profileDir && (settings.getAgentDir?.()!==normalize(profileDir) || settings.getCwd?.()!==normalize(ctx.cwd)))return {source,modules};
   if(settings)source='registry';
  }
 }catch {
  // A failed ownership lookup must not expose a partial or unrelated settings instance.
  return {source:'unavailable',modules};
 }
 return {settings,source,modules};
}

/** Current exact configured references to a caller's accepted diff, not a historical settings snapshot. */
export async function affectedCatalogRoles(ctx:ExtensionContext,profileDir:string|undefined,diff:CatalogDiff,catalog:Catalog):
 Promise<{role:string;selectors:string[]}[]|undefined> {
 const [host,resolver]=await roleSdk()??[];
 if(!ctx.cwd || !host?.findScopedSettings || !resolver?.resolveConfiguredModelPatterns)return;
 const settings=host.findScopedSettings(ctx.cwd,profileDir);
 if(!settings || settings.getCwd()!==normalize(ctx.cwd) || profileDir && settings.getAgentDir()!==normalize(profileDir))return;
 const primary=new Set<string>(),speech=new Set<string>();
 for(const rows of [diff.added,diff.removed,diff.changed])for(const row of rows){
  if(!displayModelId(row.id,[]))continue;
  (row.selector===`${speechProvider}/${row.id}`?speech:primary).add(row.id);
 }
 const roles=settings.getModelRoles(),affected:{role:string;selectors:string[]}[]=[];
 let examined=0;
 for(const role in roles){
  if(examined++===maxRoleInputs || affected.length===maxRoles)break;
  if(!safeRoleId(role))continue;
  const selectors=new Set<string>();
  for(const pattern of configuredPatterns(roles[role],roles,resolver)){
   if(!displayModelId(pattern,[]) || /[?*\[\]{}]/.test(pattern))continue;
   const name=pattern.startsWith(`${speechProvider}/`)?speechProvider:PROVIDER;
   const qualified=pattern.startsWith(`${name}/`);
   // Without looking at other providers, a slash-qualified selector may name
   // one of those rather than a bare gateway ID. Report exact references only.
   if(!qualified && pattern.includes('/'))continue;
   const changed=name===speechProvider?speech:primary;
   const known=(id:string)=>changed.has(id) || (name===speechProvider?catalog.speechTwins?.has(id):catalog.metadata.has(id)||catalog.rejections.has(id));
   let id=qualified?pattern.slice(name.length+1):pattern;
   // A literal suffix ID in either accepted roster wins over a thinking modifier.
   if(!known(id)){
    const colon=id.lastIndexOf(':');
    if(colon>0 && splitEffort(id.slice(colon+1)))id=id.slice(0,colon);
   }
   if(!changed.has(id))continue;
   selectors.add(`${name}/${id}`);
   if(selectors.size===maxSelectors)break;
  }
  if(selectors.size)affected.push({role,selectors:[...selectors]});
 }
 return affected;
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
function isModelEffort(value:Effort|undefined):value is ModelEffort {
 return value!==undefined && value!=='off' && value!=='inherit' && value!=='auto';
}
const nonChatRoles=['speech','dictation','image','web','judge'];
/** Read the gateway declaration separately from OMP's effective image policy. */
export function advertisedVision(details:ModelMetadata|undefined):boolean|undefined {
 const declaration=details?.raw,modalities=declaration?.input_modalities,flag=asRecord(declaration?.capabilities)?.vision;
 return Array.isArray(modalities)?modalities.includes('image'):typeof flag==='boolean'?flag:undefined;
}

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

/** Use OMP role predicates when available; apply the extension's tool/vision requirements as well. */
export function roleModelEligible(role:string,model:Model,accepts?:((model:Model)=>boolean),details?:ModelMetadata):boolean {
 const kind=kindOf(model.kind??'chat');
 return !!kind && compatibleKind(role,kind) && (!accepts || accepts(model)) &&
  (role!=='web' || kind!=='chat' || !!model.webSearch) && (role!=='vision' || wireVision(model)===true) &&
  (nonChatRoles.includes(role) || model.supportsTools!==false && details?.tools!==false);
}

export interface RoleCatalog {payload:{data:unknown[]};ids:Set<string>;overrides?:ModelOverrides;absenceUsable:boolean}
export async function describeRoles({ctx,provider}:RoleContext,config:Config,secrets:Secrets,live?:RoleCatalog,view?:RoleView):Promise<RoleDiagnostics> {
 const {settings,source,modules}=view?.host??await roleSettings(ctx);
 const report:RoleDiagnostics={settings:source,localCatalog:'unconfirmed',assignments:[]};
 const state=provider?.state;
 const local=view?.catalog??state?.catalog;
 const registry=ctx.modelRegistry;
 const discovery=registry?.getProviderDiscoveryState?.(PROVIDER);
 report.localCatalog=state?.lastGood?'last-good':(state?.lastError && state.lastSuccess!==undefined) || discovery?.stale?'stale':
  view?.catalogCurrent || state?.lastSuccess!==undefined?'observed':discovery?.status==='cached'?'cached':'unconfirmed';
 const current=ctx.models.current();
 const safeId=(id:unknown):id is string=>displayModelId(id,secrets) && !view?.hasSecret(id);
 const currentTarget=safeTarget(current,secrets);
 const active=currentTarget && safeId(currentTarget.id)?currentTarget:undefined;
 const effective=asRecord(settings?.getModelRoles?.())??{};
 if(typeof settings?.getModelRoles!=='function')report.settings='unavailable';
 const preset=settings?.sessionModelPreset;
 const lookup=typeof settings?.getOwnedModelPreset==='function';
 const presetName=preset?.preset??(view && settings?(modules?.[3]?.cfgModelPreset?.get(settings)??
  modules?.[6]?.findActiveModelPreset?.(settings)):undefined);
 const saved=presetName?settings?.getOwnedModelPreset?.(presetName):undefined;
 const savedRoles=asRecord(asRecord(saved?.entry)?.modelRoles);
 const edited=asRecord(preset?.roles);
 const configuredRoles=modules?.[3]?.cfgModelRoles;
 const underlying=edited && configuredRoles && settings?asRecord(settings.underlyingValue?.(configuredRoles)):undefined;
 const visible=live?live.absenceUsable?live.ids:undefined:view?.catalogCurrent && local?{
  has:(id:string)=>local.metadata.has(id) || local.rejections.has(id) || !!local.video?.has(id) || !!local.moderation?.has(id),
 }:undefined;
 const exact=live?uniqueCatalogRows(live.payload.data):(id:string)=>local?.rejections.get(id)?.includes('duplicate')?
  undefined:local?.metadata.get(id)?.raw;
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
 const migrations=new Map<string,MigrationHint|undefined>();
 function migration(id:string){
  if(!visible)return;
  if(!migrations.has(id))migrations.set(id,modelMigration(id,visible,exact));
  return migrations.get(id);
 }
 // Always try the exact ID before OMP's optional routing/effort suffixes. An
 // unqualified selector is in scope only if we have evidence it names this gateway.
 function parse(pattern:string):ParsedSelector|undefined {
  if(!safeId(pattern))return;
  const slash=pattern.indexOf('/');
  const prefix=slash===-1?'':pattern.slice(0,slash).toLowerCase();
  const qualified=providers.includes(prefix);
  const name=qualified?prefix:PROVIDER;
  let id=qualified?pattern.slice(slash+1):pattern;
  let effort:Effort|undefined,speed:Speed|undefined;
  for(let i=0;i<2 && !known(name,id) && (name!==PROVIDER || !migration(id)?.suggestedId);i++){
   const colon=id.lastIndexOf(':');
   if(colon<=0)break;
   const suffix=id.slice(colon+1),level=splitEffort(suffix);
   const routing=suffix.length>=2?speeds.find(mode=>mode.startsWith(suffix)):undefined;
   if(level && !effort)effort=level;
   else if(routing && !speed)speed=routing;
   else break;
   id=id.slice(0,colon);
  }
  if(!safeId(id) || (!qualified && !known(name,id) && retiredSelectorReason(id)!=='retired-claude-web' &&
    !(moonshotSuccessor(id) && migration(id)?.suggestedId)))return;
  return {provider:name,id,...(effort?{effort}:{}),...(speed?{speed}:{}),
   ...(qualified && id==='*' && !speed?{scopePattern:pattern}:{})};
 }
 const resolver=modules?.[1];
 const patterns=(value:unknown)=>configuredPatterns(typeof value==='string'?value:undefined,effective,resolver);
 function parseTargets(patterns:string[]){
  const entries:ParsedSelector[]=[];
  let hasOther=false;
  for(const pattern of patterns){
   const target=parse(pattern);
   if(!target)hasOther=true;
   else if(!entries.some(({provider,id,effort,speed})=>provider===target.provider && id===target.id && effort===target.effort && speed===target.speed))entries.push(target);
  }
  return {entries,hasOther};
 }
 const safeRole=(role:string)=>safeRoleId(role) && safeId(role);
 function sourceOf(role:string){
  const provenance=settings?.getModelRoleProvenance?.(role)??settings?.getModelRoleSource?.(role);
  return provenance==='runtime'||provenance==='overlay'||provenance==='project'||provenance==='global'||provenance==='default'?provenance:undefined;
 }
 const prepared:{assignment:RoleAssignment;targets:ParsedSelector[];shadowed:ParsedSelector[];resolvedModel?:Model}[]=[];
 const ids=new Set<string>();
 if(active?.provider===PROVIDER || active?.provider===speechProvider)ids.add(active.id);
 const builtInRoles:readonly string[]=settings?modules?.[2]?.MODEL_ROLE_IDS??[]:[];
 const roles=new Set(view?.onlyRole?[view.onlyRole]:Object.keys(effective));
 if(!view?.onlyRole){
  for(const role of Object.keys(edited??{}))roles.add(role);
  if(view && settings){
   for(const role of Object.keys(savedRoles??{}))roles.add(role);
   for(const role of modules?.[2]?.getKnownRoleIds?.(settings)??[])roles.add(role);
  }
  for(const role of builtInRoles)roles.add(role);
 }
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
  const {entries:routeTargets,hasOther}=parseTargets(selectors);
  const savedValue=savedRoles && Object.hasOwn(savedRoles,role)?savedRoles[role]:undefined;
  const previous=edit===null?(savedValue??settings?.getProjectModelRole?.(role)??settings?.getGlobalModelRole?.(role)):
   edit??(view && preset?savedValue:undefined);
  const {entries:editedTargets}=parseTargets(patterns(previous));
  let model:Model|undefined;
  let resolved=false;
  // Resolve against the host's eligible models, not a gateway-only pool that
  // could falsely turn an unrelated fallback into the selected model.
  if(prepared.length<maxRoles && selectors.length && resolver?.resolveModelRoleValue){
   available??=registry.getAvailable('all');
   const accepts=settings && modules?.[2]?.getRoleInfo?.(role,settings)?.accepts;
   // These patterns were already expanded, so don't re-expand aliases here.
   model=resolver.resolveModelRoleValue(selectors.join(','),accepts?available.filter(accepts):available,
    {settings,roleLookup:{getModelRole:()=>undefined}}).model;
   resolved=true;
  }
  const target=safeTarget(model,secrets);
  const resolvedTarget=target && safeId(target.id)?target:undefined;
  if(!view && !routeTargets.length && !editedTargets.length && !resolvedTarget)continue;
  if(prepared.length===maxRoles){omitted++;continue;}
  const provenance=sourceOf(role);
  const assignment:RoleAssignment={role,selectors:[],...(provenance?{source:provenance}:{})};
  if(view && hasOther)assignment.hasOtherSelectors=true;
  if(resolvedTarget)assignment.resolved=resolvedTarget;
  if(resolved)assignment.resolution=resolvedTarget?'omniroute':model && !providers.includes(model.provider)?'other-provider':'unresolved';
  if((view || routeTargets.length || editedTargets.length) && (edit===null || typeof edit==='string')){
   const matches=(candidate:unknown)=>edit===null?candidate==null:typeof candidate==='string' && candidate.trim()===edit.trim();
   // When an overlay shadows the edit but runtime sets the same value back,
   // the effective value alone is not evidence that the preset edit applied.
   const effectiveEdit=matches(value) && (!underlying || matches(Object.hasOwn(underlying,role)?underlying[role]:undefined));
   assignment.presetOverride=!effectiveEdit || provenance==='overlay'?'shadowed':edit===null?'cleared':'applied';
  }else if(view && preset && (savedValue===null || typeof savedValue==='string') &&
   (provenance!=='runtime' || (savedValue===null?value!=null:value!==savedValue))){
   assignment.presetOverride='shadowed';
  }
  if(routeTargets.length>maxSelectors)assignment.omittedSelectors=routeTargets.length-maxSelectors;
  const limited=routeTargets.slice(0,maxSelectors);
  const shadowed=assignment.presetOverride==='shadowed'?editedTargets.slice(0,maxSelectors):[];
  for(const {id,provider:name,scopePattern} of [...limited,...shadowed])if(!scopePattern && (name===PROVIDER || name===speechProvider)){
   ids.add(id);
   const suggestion=live && name===PROVIDER?migration(id)?.suggestedId:undefined;
   if(safeId(suggestion))ids.add(suggestion);
  }
  if(role==='vision' && resolvedTarget?.provider===PROVIDER)ids.add(resolvedTarget.id);
  prepared.push({assignment,targets:limited,shadowed,resolvedModel:resolvedTarget?model:undefined});
 }
 if(omitted)report.omittedRoles=omitted;
 if(presetName && (view || prepared.length || active)){
  const thinking=modules?.[4]?.cfgDefaultThinkingLevel;
  const configured=thinking && settings?thinking.get(settings):preset?.defaultThinkingLevel;
  const level=typeof configured==='string'?splitEffort(configured):undefined;
  const presetSource=saved?.source;
  const checked=settings && modules?.[6]?.getModelPreset?.(settings,presetName);
  report.preset={state:checked?.kind==='invalid'?'invalid':lookup?(saved?(preset?'selected':'matches-settings'):'missing'):'unknown',
   ...(safeRole(presetName)?{name:presetName}:{}),...(level?{defaultThinkingLevel:level}:{}),
   ...(presetSource==='runtime'||presetSource==='overlay'||presetSource==='project'||presetSource==='global'?{source:presetSource}:{})};
 }
 const liveProjection=live && ids.size?mapCatalog({data:live.payload.data.filter(row=>{
  const id=asRecord(row)?.id;return typeof id==='string' && ids.has(id);
 })},config,live.overrides):undefined;
 const liveModels=new Map<string,Map<Kind,Catalog['models'][number]>>();
 for(const model of liveProjection?.models??[]){
  const kind=kindOf(model.kind);
  if(!kind)continue;
  let byKind=liveModels.get(model.id);
  if(!byKind)liveModels.set(model.id,byKind=new Map());
  byKind.set(kind,model);
 }
 let scopes:Map<string,NonNullable<RoleSelector['scope']>>|undefined;
 function diagnose(target:ParsedSelector,role:string,unresolved=false,model?:Model):RoleSelector {
   if(target.scopePattern){
    // Native scope matching can find candidates, but only the role resolver above can name a selected model.
    const {scopePattern,...selector}=target;
    scopes??=new Map();
    let scope=scopes.get(scopePattern);
    if(!scope){
     scope=available && resolver?.filterAvailableModelsByEnabledPatterns?
      resolver.filterAvailableModelsByEnabledPatterns(available,[scopePattern],settings).length?'matched':'unmatched':'unverified';
     scopes.set(scopePattern,scope);
    }
    return {...selector,scope,issues:scope==='unmatched'?['not-available-in-omp']:[]};
   }
   const {provider:name,id,effort,speed}=target;
   const effective=available?.find(model=>model.provider===name && model.id===id);
   const registered=effective??cached.get(name)?.get(id)??(current?.provider===name && current.id===id?current:undefined);
   const primary=name===PROVIDER,companion=name===speechProvider;
   const byKind=liveModels.get(id);
   const twin=liveProjection?.speechTwins?.has(id)??false;
   const liveKind=kindOf((companion && twin?liveProjection?.speechTwins?.get(id):primary?liveProjection?.metadata.get(id):undefined)?.kind);
   const mappedKind=primary && twin && liveKind==='stt' && !provider?.speechProvider && registered?.kind==='tts'?'tts':liveKind;
   const localCatalogKind=kindOf((companion?local?.speechTwins?.get(id):primary?local?.metadata.get(id):undefined)?.kind);
   const kind=kindOf(registered?.kind??(registered?'chat':undefined))??mappedKind??localCatalogKind;
   const mapped=mappedKind?byKind?.get(mappedKind):undefined;
   const localRow=!live && localCatalogKind?local?.models.find(candidate=>candidate.id===id && candidate.kind===localCatalogKind):undefined;
   const gateway=mapped??localRow;
   const row=registered??gateway;
   const issues:RoleIssue[]=[];
   if((primary || companion) && registered && !preservesWireId(registered))issues.push('wire-id-overridden');
   const hint=primary || companion?migration(id):undefined;
   // A retired upstream route can linger in OMP's cache. Never suggest a
   // different ID over a registered model, which may also be user-defined.
   const candidate=primary && !registered?hint?.suggestedId:undefined;
   const suggestedId=safeId(candidate) && (!live || liveProjection?.metadata.has(candidate))?candidate:undefined;
   if(hint?.reason && (primary || hint.reason==='retired-claude-web') &&
     (hint.reason!=='legacy-stacked-alias' || suggestedId))issues.push(hint.reason);
   const rejections=primary||companion?(liveProjection?.rejections.get(id)??(!live?local?.rejections.get(id):undefined)):undefined;
   if(rejections?.length && !mappedKind && (!registered || live?.ids.has(id)))issues.push('discovery-rejected');
   const listed=live?.ids.has(id)??(primary?local?.metadata.has(id)||local?.rejections.has(id):local?.speechTwins?.has(id));
   if((primary||companion) && !listed){
    issues.push(visible?(registered||localCatalogKind?'cached-not-listed':'not-in-catalog'):'catalog-absence-unconfirmed');
   }else if(!primary && !companion && !registered)issues.push('catalog-absence-unconfirmed');
   if((kind && !compatibleKind(role,kind)) || (mappedKind && !compatibleKind(role,mappedKind)) ||
    (role==='web' && registered && kind==='chat' && registered.webSearch===undefined))issues.push('incompatible-kind');
   let vision:string|undefined;
   if(role==='vision'){
    const exact=model??effective;
    const matchesWire=exact && preservesWireId(exact) && exact.baseUrl.replace(/\/$/,'')===config.baseUrl;
    const sends=matchesWire?wireVision(exact):undefined;
    vision=visionEvidence(advertisedVision((liveProjection??local)?.metadata.get(id)),sends);
    if(sends!==true)issues.push(sends===false?'vision-unsupported':'vision-unverified');
   }
   if(!nonChatRoles.includes(role) && (row?.supportsTools===false || mapped?.supportsTools===false || rejections?.includes('tools-required')))issues.push('tools-unsupported');
   const details=companion?(liveProjection??local)?.speechTwins?.get(id):(liveProjection??local)?.metadata.get(id);
   if(row && isModelEffort(effort)){
    const resolveServed=modules?.[7]?.resolveServedEffortForModel;
    const served=registered && typeof resolveServed==='function'?resolveServed(registered,effort):
     row.reasoning && row.thinking?.efforts?.includes(effort)?effort:undefined;
    // An alias needs evidence for its destination tier, not just the configured spelling.
    if(details?.fixedEffort || !served || (gateway?!gateway.thinking?.efforts?.includes(served):served!==effort))issues.push('effort-unsupported');
   }else if(effort==='off' && details && (details.alwaysReasons || details.fixedEffort && details.fixedEffort!=='none'))issues.push('effort-unsupported');
   if(speed){
    const supported=registered && modules?.[5]?.supportedModelSpeeds?.(registered);
    if(!supported && speed!=='std')issues.push('speed-unverified');
    else if(supported && !supported.includes(speed))issues.push('speed-unsupported');
    // CLI and /model interpret speed suffixes, but native role/preset settings don't apply them.
    issues.push('speed-ignored-by-role');
   }
   const expectsCompanion=companion || primary && role==='speech' && (twin || local?.speechTwins?.has(id)) && registered?.kind!=='tts';
   const companionRow=cached.get(speechProvider)?.get(id)??(current?.provider===speechProvider && current.id===id?current:undefined);
   if(expectsCompanion){
    const discovery=registry?.getProviderDiscoveryState?.(speechProvider);
    if(companionRow?.kind!=='tts' || registry?.hasProvider?.(speechProvider)===false || state?.speechRefreshFailed ||
     discovery?.status==='unauthenticated' || discovery?.status==='unavailable' ||
     (available && !available.some(model=>model.provider===speechProvider && model.id===id && model.kind==='tts')))issues.push('audio-companion-missing');
   }
   if((unresolved || view && available && !available.some(model=>model.provider===name && model.id===id)) &&
    (mappedKind || localCatalogKind) && !issues.includes('discovery-rejected'))issues.push('not-available-in-omp');
   return {...target,...(kind?{kind}:{}),issues,...(vision?{vision}:{}),...(rejections?.length?{rejections}:{}),...(suggestedId?{suggestedId}:{})};
 }
 for(const {assignment,targets:scoped,shadowed,resolvedModel} of prepared){
  let exactVision=false;
  for(const target of scoped){
   const selected=target.provider===resolvedModel?.provider && target.id===resolvedModel.id?resolvedModel:undefined;
   const selector=diagnose(target,assignment.role,assignment.resolution==='unresolved',selected);
   if(selected && selector.vision)exactVision=true;
   assignment.selectors.push(selector);
  }
  if(assignment.role==='vision' && assignment.resolved && resolvedModel && !exactVision)
   assignment.resolvedVision=diagnose(assignment.resolved,'vision',false,resolvedModel).vision;
  if(shadowed.length)assignment.presetSelectors=shadowed.map(target=>diagnose(target,assignment.role));
  report.assignments.push(assignment);
 }
 if(active)report.current=diagnose(active,active.kind==='tts'?'speech':active.kind==='stt'?'dictation':active.kind==='image'?'image':
  active.kind==='judge'?'judge':active.kind==='search'?'web':'default');
 return report;
}
