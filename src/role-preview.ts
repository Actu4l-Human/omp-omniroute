import type {Model} from '@oh-my-pi/pi-ai';
import type {Settings} from '@oh-my-pi/pi-coding-agent/config/settings';
import type {ModelPreset} from '@oh-my-pi/pi-coding-agent/config/model-settings';
import type {ConfiguredThinkingLevel} from '@oh-my-pi/pi-coding-agent/utils/render-utils';
import type * as retrySdk from '@oh-my-pi/pi-coding-agent/session/retry-fallback-chains';
import type * as thinkingSdk from '@oh-my-pi/pi-catalog/model-thinking';
import type * as auxiliarySdk from '@oh-my-pi/pi-coding-agent/config/auxiliary-model-policy';
import {PROVIDER,type Catalog} from './catalog.ts';
import {preservesWireId} from './model-diagnostics.ts';
import type {CatalogView,OperationReport} from './operations.ts';
import {branchRevision} from './recovery.ts';
import {advertisedVision,configuredPatterns,displayModelId,roleSettings,safeRoleId,type RoleSettings} from './role-diagnostics.ts';
import {subagentEffortCaveat} from './subagent-routing.ts';
import {visionEvidence,wireVision} from './vision-wire.ts';

const scopeCaveat='Configured resolution; session --models restrictions are not visible here.';
const clearLabel='Clear the session preset';
const localProviders=new Set([PROVIDER,`${PROVIDER}-speech`,`${PROVIDER}-systemone`,`${PROVIDER}-decisions`]);
const stale='The preset preview is stale. Reopen it; nothing was changed.';
export const previewUsage='/omniroute route roles preview <preset|clear> (use preview preset <name> to name a preset called clear)';

// Scoped projections run on the Bun host. A compiled host without these public
// SDK subpaths cannot preview native fallback ordering or effective effort.
type PreviewModules=[typeof retrySdk,typeof thinkingSdk,typeof auxiliarySdk];
let sdk:Promise<PreviewModules|undefined>|undefined;

interface Candidate {key:string;text:string;status?:string}
interface RoleProjection {
 source:string;model:string;identity?:string;effort?:ConfiguredThinkingLevel;notice?:string;cleared?:boolean;
 fallbacks?:Candidate[];chain?:string;
}
interface PresetChoice {name:string;preset:ModelPreset;source:string|undefined}

function projection(op:CatalogView,catalog:Catalog,host:Required<Pick<RoleSettings,'settings'|'modules'>>,
 sdkModules:PreviewModules,view:Settings,preset?:PresetChoice){
 const {ctx,config}=op,{settings,modules}=host,registry=ctx.modelRegistry;
 const [,resolver,rolesSdk,modelSettings,sessionSettings]=modules;
 const [retry,thinking,auxiliary]=sdkModules;
 if(!resolver?.resolveModelRoleValue || !resolver.resolveConfiguredModelPatterns || !resolver.filterAvailableModelsByEnabledPatterns ||
  !rolesSdk?.getRoleInfo || !rolesSdk.getKnownRoleIds || !modelSettings?.cfgEnabledModels || !sessionSettings?.cfgDefaultThinkingLevel ||
  !retry.getRetryFallbackChains || !retry.resolveRetryFallbackChainKey || !retry.findRetryFallbackCandidates || !resolver.resolveRoutedModelSelector ||
  !thinking.clampThinkingLevelForModel || !auxiliary.cfgOffline ||
  !registry?.getAvailable || !registry.find || !registry.hasProvider || !registry.hasConfiguredAuth || !registry.isSelectorSuppressed)return;
 const {resolveModelRoleValue,filterAvailableModelsByEnabledPatterns,resolveRoutedModelSelector,formatModelStringWithRouting}=resolver;
 const {getRoleInfo,MODEL_ROLE_IDS}=rolesSdk;
 // The effective setting is already normalized by Settings, including preset aliases.
 const defaultLevel=sessionSettings.cfgDefaultThinkingLevel.get(view);
 const disabled=modelSettings.cfgDisabledProviders.get(settings);
 const all=registry.getAvailable('all').filter(model=>!disabled.includes(model.provider));
 const chat=all.filter(model=>(model.kind??'chat')==='chat');
 const enabled=modelSettings.cfgEnabledModels.get(settings);
 const scoped=enabled?.length?filterAvailableModelsByEnabledPatterns(chat,enabled,settings,view):chat;
 const kinds=all.filter(model=>(model.kind??'chat')!=='chat');
 const special=enabled?.length?[...kinds,...scoped]:all;
 const chains=retry.getRetryFallbackChains(view);
 const lookup={chains,modelLookup:registry,getModelRole:(role:string)=>view.getModelRole(role)};
 const roleValues=view.getModelRoles();
 const offline=auxiliary.cfgOffline.get(settings);
 const available=new Set(all.map(row=>`${row.provider}\0${row.id}`));

 function localIssue(model:Model):string|undefined{
  if(!localProviders.has(model.provider))return;
  const expected=model.provider===`${PROVIDER}-systemone`?config.baseUrl.replace(/\/v1$/,''):config.baseUrl;
  if(!preservesWireId(model) || model.baseUrl.replace(/\/$/,'')!==expected)return 'wire identity not verified';
  if(model.provider===PROVIDER && catalog.metadata.get(model.id)?.kind!==(model.kind??'chat') ||
   model.provider===`${PROVIDER}-speech` && !catalog.speechTwins?.has(model.id))return 'not in the accepted catalog';
 }
 function issue(model:Model,selector:string,configuredRole:string){
  if(disabled.includes(model.provider))return 'provider disabled';
  if(!registry.hasConfiguredAuth(model))return localProviders.has(model.provider)?'no configured auth':'not available in OMP';
  if(!available.has(`${model.provider}\0${model.id}`))return 'not available in OMP';
  if(!getRoleInfo(configuredRole,settings).accepts(model))return 'incompatible model kind';
  if(registry.isSelectorSuppressed(selector))return 'OMP cooldown';
  const route=localIssue(model);
  if(route)return route;
  if(configuredRole==='vision' && localProviders.has(model.provider)){
   const vision=wireVision(model);
   if(vision!==true)return visionEvidence(advertisedVision(catalog.metadata.get(model.id)),vision);
  }
 }
 function label(model:{provider:string;id:string},selector=`${model.provider}/${model.id}`):string{
  if(!localProviders.has(model.provider))return 'another provider';
  return displayModelId(selector,[]) && !op.hasSecret(selector)?selector:'private selector not shown';
 }
 function fallback(model:Model,role:string,level:RoleProjection['effort']):Pick<RoleProjection,'fallbacks'|'chain'> {
  const selector=retry.formatRetryFallbackSelector(model,level==='auto'?undefined:level);
  const chain=retry.resolveRetryFallbackChainKey(lookup,selector,model,role);
  if(!chain)return {fallbacks:[]};
  const candidates=retry.findRetryFallbackCandidates(lookup,chain,selector,model);
  const fallbacks=candidates.slice(0,32).map(candidate=>{
   const resolved=resolveRoutedModelSelector(registry,candidate.raw)?.model;
   const state=offline && candidate.provider!==model.provider?'cross-provider retry disabled by OMP offline mode':
    resolved?issue(resolved,candidate.raw,role):disabled.includes(candidate.provider)?'provider disabled':'not available in OMP';
   const text=resolved?label(resolved,formatModelStringWithRouting(resolved)):label(candidate);
   return {key:candidate.raw,text:localProviders.has(candidate.provider) && candidate.thinkingLevel?`${text} · configured effort ${candidate.thinkingLevel}`:text,
    status:state && !localProviders.has(candidate.provider) && !offline?'not available in OMP':state};
  });
  if(candidates.length>32)fallbacks.push({key:'',text:'Additional candidates omitted',status:undefined});
  return {fallbacks,chain:chain===role || chain==='default'?`role ${chain}`:
   chain.startsWith(`${PROVIDER}/`) && displayModelId(chain,[]) && !op.hasSecret(chain)?chain:'model selector'};
 }
 function resolve(role:string):RoleProjection{
  const value=view.getModelRole(role);
  const provenance=settings.getModelRoleProvenance(role);
  const presetValue=preset && Object.hasOwn(preset.preset.modelRoles,role)?preset.preset.modelRoles[role]:undefined;
  const cleared=view!==settings && presetValue===null && value===undefined;
  // The projected Settings flattens all layers. Keep the original source for untouched
  // roles; only runtime overrides and the selected preset can change it.
  const source=provenance==='overlay'?'config overlay':
   preset && (cleared || presetValue!==undefined && presetValue===value)?`preset${preset.source?` (${preset.source})`:''}`:
   provenance!=='runtime'?provenance:view===settings?'session / runtime':'configured settings';
  if(role==='default' && !value)return {source,model:'automatic default',notice:'selection unconfirmed',cleared};
  const fallbackPatterns=configuredPatterns(value??(MODEL_ROLE_IDS.some(id=>id===role)?`@${role}`:undefined),roleValues,resolver);
  if(!fallbackPatterns.length)return {source,model:'not configured',cleared};
  const {accepts,section}=getRoleInfo(role,settings);
  const pool=section==='kind' || role==='tiny' || role==='memory'?special:scoped;
  const patterns=fallbackPatterns.join(','),options={settings,roleLookup:{getModelRole:()=>undefined}};
  // The default uses OMP's chat allowlist directly so its native scope
  // marker (including upstream pins) is not lost to a second array filter.
  const resolved=resolveModelRoleValue(patterns,role==='default'?scoped:pool.filter(accepts),options);
  const model=resolved.model;
  if(!model){
   const outsideScope=enabled?.length && resolveModelRoleValue(patterns,all.filter(accepts),options).model;
   const exact=fallbackPatterns.find(pattern=>{
    const [provider]=pattern.split('/',1);
    return localProviders.has(provider) && !/[?*\[\]{}]/.test(pattern) && displayModelId(pattern,[]) && !op.hasSecret(pattern);
   });
   const candidate=exact?resolveRoutedModelSelector(registry,exact)?.model:undefined;
   const provider=exact?.slice(0,exact.indexOf('/'));
   const notice=outsideScope?'excluded by configured enabledModels':provider && disabled.includes(provider)?'provider disabled':
    exact && candidate?issue(candidate,exact,role)??'no available OMP match':'no available OMP match';
   return {source,model:exact?`${exact} (unavailable)`:'unavailable',notice,cleared};
  }
  // OMP's automatic mode clamps only the opt-in persistent selector. Other defaults remain configured levels.
  const level=resolved.explicitThinkingLevel?resolved.thinkingLevel:role!=='default'?undefined:
   defaultLevel==='persistent'?thinking.clampThinkingLevelForModel(model,defaultLevel):defaultLevel;
  const selector=formatModelStringWithRouting(model);
  let notice=issue(model,selector,role);
  if(notice && !localProviders.has(model.provider))notice='not available in OMP';
  if(!notice && resolved.warning)notice='OMP did not accept part of the configured selector';
  if(!notice && role==='default'){
   const matched=fallbackPatterns[resolved.matchedPatternIndex??0];
   const exact=resolveRoutedModelSelector(registry,matched)?.model;
   if(matched!==model.id && (!exact || formatModelStringWithRouting(exact)!==selector))notice='pattern match only; default unconfirmed';
  }
  return {source,model:label(model,selector),identity:selector,effort:level,notice,cleared,...fallback(model,role,level)};
 }
 return {resolve,names:rolesSdk.getKnownRoleIds(view),thinking:defaultLevel};
}

function printable(row:RoleProjection):string {
 return [row.model,row.model!=='another provider' && row.effort?`configured effort ${row.effort}`:undefined,row.source,row.cleared?'assignment cleared':undefined,row.notice]
  .filter(Boolean).join(' · ');
}

export async function previewRoles(op:CatalogView,argument:string):Promise<void>{
 argument=argument.trim();
 if(!op.catalogCurrent()){
  op.notify('Preset preview needs a current catalog; stale or unverified catalog rows cannot confirm a route.','warning');return;
 }
 const catalog=op.catalog,{ctx}=op,branch=branchRevision(ctx),session=ctx.sessionManager,sessionId=session?.getSessionId?.();
 const registry=ctx.modelRegistry,auth=registry?.authStorage,credentials=auth?.credentials,generation=credentials?.generation;
 const host=await roleSettings(ctx,op.profileDir),{settings,modules}=host;
 const presets=modules?.[6];
 if(host.source!=='effective' || !settings || !modules || !presets?.getModelPreset || !presets.getModelPresetNames ||
  typeof settings.previewSessionModelPreset!=='function'){
  op.notify('Native preset preview is unavailable for this settings scope. Use /modelpreset in OMP.','warning');return;
 }
 const revision=settings.revision;
 const current=()=>op.current() && !op.signal.aborted && op.catalogCurrent() && op.catalog===catalog &&
  ctx.sessionManager===session && session?.getSessionId?.()===sessionId && branchRevision(ctx)===branch &&
  ctx.modelRegistry===registry && registry?.authStorage===auth && auth?.credentials===credentials && credentials?.generation===generation && settings.revision===revision;
 if(!current())return;
 let name:string|undefined;
 if(!argument){
  if(!ctx.hasUI || ctx.mode!=='tui'){op.notify(`Usage: ${previewUsage}`);return;}
  const names=presets.getModelPresetNames(settings).filter(value=>safeRoleId(value) && !op.hasSecret(value));
  const choice=await op.choose('Preview a saved OMP model preset',[clearLabel,...names],'private');
  if(!choice || choice!==clearLabel && !names.includes(choice))return;
  if(choice!==clearLabel)name=choice;
 }else if(argument!=='clear'){
  name=argument.startsWith('preset ')?argument.slice('preset '.length).trim():argument;
  if(!safeRoleId(name) || op.hasSecret(name)){op.notify(`Usage: ${previewUsage}`,'warning');return;}
 }
 if(!current()){if(op.current())op.notify(stale,'warning');return;}
 const checked=name?presets.getModelPreset(settings,name):undefined;
 if(checked && checked.kind!=='found'){
  op.notify(checked.kind==='missing'?'No saved preset has that name.':'The saved preset is invalid. Review it in OMP.','warning');return;
 }
 const chosen=name && checked?.kind==='found'?{name,preset:checked.preset,source:settings.getOwnedModelPreset(name)?.source}:undefined;
 const sdkModules=await (sdk??=Promise.all([
  import('@oh-my-pi/pi-coding-agent/session/retry-fallback-chains'),
  import('@oh-my-pi/pi-catalog/model-thinking'),
  import('@oh-my-pi/pi-coding-agent/config/auxiliary-model-policy'),
 ]).catch(()=>undefined));
 const live=await roleSettings(ctx,op.profileDir);
 if(!current() || live.settings!==settings || live.source!=='effective'){if(op.current())op.notify(stale,'warning');return;}
 const scope={settings,modules};
 const before=sdkModules && projection(op,catalog,scope,sdkModules,settings);
 const after=sdkModules && projection(op,catalog,scope,sdkModules,settings.previewSessionModelPreset(chosen?{preset:chosen.name}:undefined),chosen);
 if(!before || !after){op.notify('Native role resolution or fallback preview is unavailable on this OMP host.','warning');return;}
 const names=new Set(['default',...before.names,...after.names,...Object.keys(chosen?.preset.modelRoles??{})]);
 const rows:OperationReport['rows']=[];
 let examined=0;
 for(const role of names){
  if(examined===256 || rows.length===48)break;
  examined++;
  if(!safeRoleId(role) || op.hasSecret(role))continue;
  const a=before.resolve(role),b=after.resolve(role),currentValue=printable(a),nextValue=printable(b);
  const fallbackChanged=a.chain!==b.chain || a.fallbacks?.length!==b.fallbacks?.length ||
   a.fallbacks?.some((candidate,index)=>candidate.key!==b.fallbacks?.[index]?.key || candidate.status!==b.fallbacks?.[index]?.status);
  if(currentValue===nextValue && a.identity===b.identity && !fallbackChanged && !b.notice)continue;
  const details:string[]=[];
  for(const [label,value,other,change] of [['Current',a,b,'removed'],['Proposed',b,a,'added']] as const){
   if(!value.fallbacks)continue;
   const items=value.fallbacks.map(candidate=>{
    const changeLabel=candidate.key && !other.fallbacks?.some(item=>item.key===candidate.key)?` (${change})`:'';
    return `${candidate.text}${candidate.status?` (${candidate.status})`:''}${changeLabel}`;
   });
   details.push(`${label} configured candidates${value.chain?` (${value.chain})`:''}: ${items.join(' → ')|| (value.chain?'empty chain':'none configured')}`);
  }
  rows.push({cells:[role,currentValue,nextValue],...(details.length?{details}:{})});
 }
 const notes=[scopeCaveat,'Configured candidates only, not the active retry walk, sticky keys, successful dispatch or the provider that ultimately serves a turn.',
  subagentEffortCaveat,
  'A native switch or clear drops runtime role overrides and session edits, updates the startup preset, and may switch the active model and thinking level.',
  `Configured thinking default: ${before.thinking} → ${after.thinking}.`,
  chosen?`To apply deliberately, use /modelpreset switch ${chosen.name}.`:'To apply deliberately, use /modelpreset clear.',
  'Preview only. No settings, models or history were changed.'];
 if(examined<names.size)notes.push('Additional roles were omitted.');
 if(current())await op.report({title:chosen?`omniroute · preview preset ${chosen.name}`:'omniroute · preview clearing the preset',
  headers:['Role','Current configured resolution','Proposed configured resolution'],rows,notes,empty:'No configured role changes or concerns.'});
}
