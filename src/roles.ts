import {isAbsolute,normalize} from 'node:path';
import type {Model} from '@oh-my-pi/pi-ai';
import {PROVIDER,type ModelMetadata} from './catalog.ts';
import type {Operation,OperationCommand,OperationReport} from './operations.ts';
import {describeRoles,displayModelId,roleModelEligible,roleSettings,type RoleDiagnostics,type RoleSettings} from './role-diagnostics.ts';

const speechProvider=`${PROVIDER}-speech`;
const defaultEffort='Use model default';
const reviewEdit='Review edit…';
const pageSize=35;
const tabs=['Validate','Compare'] as const;
const concreteEfforts=['minimal','low','medium','high','xhigh','max'] as const;
type Assignment=RoleDiagnostics['assignments'][number];
type Target={provider:string;id:string};
type Effort=(typeof concreteEfforts)[number];
interface Candidate {model:Model;details:ModelMetadata;efforts:Effort[];speeds?:string[]}
interface Edit {
 scope:'active profile'|'current project'|'this session’s preset';
 settings:NonNullable<RoleSettings['settings']>;
 revision:number;
 apply:(selector:string)=>void;
}

function roleValidation(op:Operation,diagnostics:RoleDiagnostics):OperationReport {
 const rows=diagnostics.assignments.map(row=>({cells:[row.role,row.source??'unknown',row.presetOverride??'—',
  row.resolved?`${row.resolved.provider}/${row.resolved.id}`:row.resolution==='other-provider'?'another provider':row.resolution??'—',
  [...row.selectors.map(item=>`${item.id}${item.issues.length?`: ${item.issues.join(', ')}`:''}`+
   (item.suggestedId?` · suggest ${item.provider}/${item.suggestedId}`:'')),
   ...(row.hasOtherSelectors?['other selectors not shown']:[])].join('; ')||'—'],
  details:[...row.selectors.map(item=>`${item.provider}/${item.id}${item.effort?` · effort ${item.effort}`:''}${item.speed?` · speed ${item.speed}`:''}`+
   `${item.issues.length?` · ${item.issues.join(', ')}`:''}${item.rejections?.length?` · ${item.rejections.join(', ')}`:''}`+
   `${item.suggestedId?` · Suggested API selector: ${item.provider}/${item.suggestedId} (not applied)`:''}`),
   ...(row.presetSelectors??[]).map(item=>`Shadowed preset selector: ${item.provider}/${item.id}`+
    (item.issues.length?` · ${item.issues.join(', ')}`:'')+
    (item.suggestedId?` · Suggested API selector: ${item.provider}/${item.suggestedId} (not applied)`:'')),
   ...(row.omittedSelectors?[`${row.omittedSelectors} more selectors omitted`]:[])],}));
 const preset=diagnostics.preset;
 const notes=[`OMP settings: ${diagnostics.settings}. omniroute catalog: ${diagnostics.localCatalog}.`,
  'A catalog or registry match does not prove live inference access. No settings were changed.'];
 if(preset)notes.push(`Preset: ${preset.name??'(name unavailable)'} · ${preset.state} · ${preset.source??'source unknown'}`+
  (preset.defaultThinkingLevel?` · effective thinking default: ${preset.defaultThinkingLevel}.`:'.'));
 if(diagnostics.current)notes.push(`Session model: ${diagnostics.current.provider}/${diagnostics.current.id}`+
  (diagnostics.current.issues.length?` · ${diagnostics.current.issues.join(', ')}`:''));
 if(diagnostics.omittedRoles || diagnostics.omittedRoleInputs)notes.push('Additional roles were omitted from this view.');
 if(!op.ctx.hasUI || op.ctx.mode!=='tui')notes.push('Open the OMP TUI to compare candidates or review an edit.');
 return {title:'omniroute role validation',headers:['Role','Source','Preset edit','OMP resolves to','Validation'],rows,notes,
  empty:'No effective OMP roles could be inspected in this session.'};
}

function alternatives(op:Operation,host:RoleSettings,role:string,targets?:readonly Target[]):Candidate[] {
 // Start with the host's available pool, never its full registry or catalog-only rows.
 const {settings,modules}=host,registry=op.ctx.modelRegistry;
 const models=typeof registry?.getAvailable==='function'?registry.getAvailable('all'):op.ctx.models?.list?.()??[];
 const accepts=settings && modules?.[2]?.getRoleInfo?.(role,settings).accepts;
 const mapped=new Map<string,{details:ModelMetadata;efforts?:readonly string[]}>();
 for(const row of op.catalog.models){
  const speech=row.kind==='tts' && op.catalog.speechTwins?.has(row.id);
  const details=speech?op.catalog.speechTwins?.get(row.id):op.catalog.metadata.get(row.id);
  if(!details || details.kind!==row.kind)continue;
  const selector=`${speech?speechProvider:PROVIDER}/${row.id}`;
  mapped.set(selector,{details,efforts:row.thinking?.efforts});
 }
 const result:Candidate[]=[];
 for(const model of models){
  if(model.provider!==PROVIDER && model.provider!==speechProvider)continue;
  if(targets && !targets.some(target=>target.provider===model.provider && target.id===model.id))continue;
  const selector=`${model.provider}/${model.id}`,entry=mapped.get(selector);
  if(!entry || entry.details.kind!==(model.kind??'chat') || !displayModelId(model.id,[]) || op.hasSecret(selector) ||
   model.baseUrl.replace(/\/$/,'')!==op.config.baseUrl || model.requestModelId && model.requestModelId!==model.id ||
   !/^[^\s,?*\[\]{}]+$/.test(model.id))continue;
  const {details,efforts:gatewayEfforts}=entry;
  // A current model may be ineligible; include it in the comparison, never in the alternatives picker.
  if(!targets && !roleModelEligible(role,model,accepts,details))continue;
  const efforts=model.reasoning&&!details.fixedEffort?concreteEfforts.filter(effort=>gatewayEfforts?.includes(effort) &&
   model.thinking?.efforts?.some(level=>level===effort)):[];
  result.push({model,details,efforts,speeds:modules?.[5]?.supportedModelSpeeds?.(model)});
 }
 return result;
}

async function pickCandidate(op:Operation,choices:readonly Candidate[]):Promise<Candidate|undefined> {
 let offset=0,query='';
 while(op.current()){
  const matches=query?choices.filter(({model})=>`${model.provider}/${model.id}`.toLowerCase().includes(query)):choices;
  const page=matches.slice(offset,offset+pageSize);
  const labels=page.map(({model},index)=>`${offset+index+1}. ${op.safe(`${model.provider}/${model.id}`,496)}`);
  const answer=await op.choose(`Eligible omniroute alternatives · ${matches.length} found`,[...labels,
   ...(offset+pageSize<matches.length?['Next page']:[]),...(offset?['Previous page']:[]),'Filter by model ID…']);
  if(!answer || !op.current())return;
  if(answer==='Next page'){offset+=pageSize;continue;}
  if(answer==='Previous page'){offset-=pageSize;continue;}
  if(answer==='Filter by model ID…'){
   const input=await op.input('Filter eligible model IDs (empty resets)');
   if(input!==undefined && input.length<=512 && !op.hasSecret(input)){query=input.trim().toLowerCase();offset=0;}
   continue;
  }
  return page[labels.indexOf(answer)];
 }
}

function comparison(row:Assignment,baseline:Target|undefined,before:Candidate|undefined,after:Candidate):OperationReport {
 function facts(item:Candidate|undefined,target:Target|undefined):string[] {
  if(!item)return [row.resolution==='other-provider'?'another provider (not inspected)':target?`${target.provider}/${target.id} (unverified)`:'no exact omniroute match',
   ...Array<string>(7).fill('—')];
  const {model,details,efforts,speeds}=item;
  const price=details.pricingStatus==='estimated'?`estimated · $${model.cost.input} in / $${model.cost.output} out`+
   (model.cost.longContext?' · long-context tiers apply':''):details.creditMetered?'unknown (credit-metered)':details.pricingStatus;
  const limit=(value:number|null,field:string,fallback:number)=>details.limits && value!==null?`${value}`+
   (value===fallback && details.defaultsUsed.some(defaultValue=>defaultValue.startsWith(`${field}=`))?' (mapping default)':''):'—';
  return [`${model.provider}/${model.id}`,`${model.kind??'chat'}`,
   limit(model.contextWindow,'context_length',8192),limit(model.maxTokens,'max_output_tokens',2048),price,
   `${model.supportsTools===false || details.tools===false?'no':details.tools===true?'yes':'unknown'} · vision ${model.input.includes('image')?'yes':'no'}`,
   details.fixedEffort?`fixed ${details.fixedEffort}`:efforts.join(', ')||'none verified',speeds?.join(', ')||'unknown'];
 }
 const current=facts(before,baseline??row.selectors[0]),proposed=facts(after,undefined);
 const attributes=['Selector','Kind','Context tokens','Max output tokens','USD per million tokens','Tools · vision','Selectable effort','OMP /model speeds'];
 return {title:`omniroute comparison · ${row.role}`,headers:['Attribute',baseline && !row.resolved?'Current session (no saved default)':'Current','Alternative'],
  rows:attributes.map((field,index)=>({cells:[field,current[index],proposed[index]]})),
  notes:['Token costs are estimates, not charges. Speed modifiers are not supported in saved OMP role selectors.']};
}

/** Settings setters queue native writes or record a session-local preset edit. Never resolve a path ourselves. */
function editTarget(op:Operation,host:RoleSettings,role:string):Edit|undefined {
 const {ctx,profileDir}=op,{settings,modules,source}=host;
 if(source!=='effective' || !settings || !profileDir || !isAbsolute(profileDir) || !op.current() || !op.catalogCurrent() ||
  !ctx.hasUI || ctx.mode!=='tui' || ctx.agent?.kind!=='main' || ctx.isIdle?.()!==true || ctx.isProjectTrusted?.()!==true ||
  ctx.sessionModes?.getState?.().plan.status==='active' ||
  !ctx.sessionManager?.getSessionId?.() || settings.getAgentDir?.()!==normalize(profileDir) || settings.getCwd?.()!==normalize(ctx.cwd) ||
  typeof settings.getConfigFiles!=='function' || settings.getConfigFiles().length || typeof settings.overlayParent!=='function' ||
  settings.overlayParent() || settings.isMirror!==false || !settings.getStorage?.() || !Number.isSafeInteger(settings.revision) ||
  ctx.modelRegistry?.mirrorInputs?.().settings!==settings) return;
 const modelSettings=modules?.[3],roles=modelSettings?.cfgModelRoles;
 const provenance=settings.getModelRoleProvenance?.(role);
 if(!modelSettings?.cfgModelRoleStorage || !roles || !provenance || provenance==='overlay')return;
 const preset=settings.sessionModelPreset;
 if(preset && typeof settings.sessionPresetDecides!=='function')return;
 let scope:Edit['scope'];
 if(settings.sessionPresetDecides?.(roles,role)){
  if(!preset || !/^[a-z][\w-]{0,79}$/i.test(preset.preset) || !displayModelId(preset.preset,[]) || op.hasSecret(preset.preset) ||
   typeof settings.ownOverrideValue!=='function' || modules?.[6]?.getModelPreset?.(settings,preset.preset).kind!=='found')return;
  scope='this session’s preset';
 }else{
  // A global write must not silently be shadowed by project scope or a bound preset.
  const storage=modelSettings.cfgModelRoleStorage.get(settings);
  if(storage==='global' && provenance!=='project')scope='active profile';
  else if(storage==='project')scope='current project';
  else return;
 }
 const runtime=scope==='this session’s preset'?settings.ownOverrideValue?.(roles):undefined;
 if(provenance==='runtime' && (!preset || scope!=='this session’s preset' ||
  runtime && typeof runtime==='object' && Object.hasOwn(runtime,role)) &&
  !(scope==='current project' && settings.isProjectModelRoleRuntimeOverrideActive?.(role))) return;
 const apply=scope==='this session’s preset' && typeof settings.setModelRole==='function'?
  (selector:string)=>settings.setModelRole(role,selector):scope==='current project' && typeof settings.setProjectModelRole==='function'?
  (selector:string)=>settings.setProjectModelRole(role,selector):scope==='active profile' && typeof roles.setEntry==='function'?
  (selector:string)=>roles.setEntry(settings,role,selector):undefined;
 if(apply)return {scope,settings,revision:settings.revision,apply};
}

function exactSelector(op:Operation,host:RoleSettings,role:string,candidate:Candidate,effort:Effort|undefined):string|undefined {
 const {model}=candidate;
 const selector=`${model.provider}/${model.id}${effort?`:${effort}`:''}`;
 const models=op.ctx.modelRegistry?.getAvailable?.('all');
 if(!models || !host.settings || op.hasSecret(selector) || effort && !candidate.efforts.includes(effort))return;
 const accepts=host.modules?.[2]?.getRoleInfo?.(role,host.settings).accepts;
 const resolved=host.modules?.[1]?.resolveModelRoleValue?.(selector,accepts?models.filter(accepts):models,{settings:host.settings});
 if(resolved?.model?.provider!==model.provider || resolved.model.id!==model.id || resolved.warning ||
  (effort?!resolved.explicitThinkingLevel||resolved.thinkingLevel!==effort:resolved.explicitThinkingLevel))return;
 return selector;
}

async function review(op:Operation,host:RoleSettings,row:Assignment,candidate:Candidate):Promise<void> {
 const edit=editTarget(op,host,row.role);
 if(!edit){op.notify('Settings edits are unavailable in this scope, host or catalog snapshot.','warning');return;}
 const effort=candidate.efforts.length?await op.choose('Effort for the role selector',[defaultEffort,...candidate.efforts]):defaultEffort;
 if(effort===undefined || effort!==defaultEffort && !candidate.efforts.some(value=>value===effort) || !op.current())return;
 const selectedEffort=candidate.efforts.find(value=>value===effort);
 const selector=exactSelector(op,host,row.role,candidate,selectedEffort);
 if(!selector){op.notify('OMP does not resolve that exact model and effort for this role. Nothing changed.','warning');return;}
 const existing=edit.settings.getModelRole(row.role);
 if(existing===selector){op.notify('This role already uses that selector.');return;}
 const previous=row.selectors.map(item=>`${item.provider}/${item.id}${item.effort?`:${item.effort}`:''}${item.speed?`:${item.speed}`:''}`).join(', ');
 const current=`${previous||'no omniroute selector'}${row.hasOtherSelectors || row.omittedSelectors?' (some selectors not shown)':''}`;
 const scope=edit.scope==='this session’s preset'?`${edit.scope} (${op.safe(edit.settings.sessionModelPreset?.preset)})`:edit.scope;
 const prompt=`Replace the entire ${row.role} selector in ${scope}.\nBefore: ${op.safe(current,530)}\nAfter: ${op.safe(selector,530)}\n`+
  (edit.scope==='this session’s preset'?'The saved preset is not changed. ':'')+'No inference or immediate model switch will be requested.';
 if(edit.settings.revision!==edit.revision || !op.current() || !op.catalogCurrent() || !await op.confirm('Apply omniroute role edit?',prompt))return;
 const liveHost=await roleSettings(op.ctx,op.profileDir);
 const liveEdit=editTarget(op,liveHost,row.role);
 const fresh=liveEdit && alternatives(op,liveHost,row.role).find(({model})=>model.provider===candidate.model.provider && model.id===candidate.model.id);
 if(!liveEdit || liveEdit.settings!==edit.settings || liveEdit.revision!==edit.revision || liveEdit.scope!==edit.scope || !fresh ||
  exactSelector(op,liveHost,row.role,fresh,selectedEffort)!==selector || !op.current() || !op.catalogCurrent()){
  op.notify('The preview is stale. No settings were changed.','warning');return;
 }
 liveEdit.apply(selector);
 op.notify(`Updated ${row.role} in ${scope} through OMP.${edit.scope==='this session’s preset'?' Use /modelpreset save to persist it as a saved preset.':''}`);
}

async function runRoles(op:Operation,args:string):Promise<void> {
 const action=args.trim().toLowerCase();
 if(action && action!=='validate' && action!=='compare'){
  op.notify('Usage: /omniroute-roles [validate|compare]','warning');return;
 }
 const interactive=op.ctx.hasUI && op.ctx.mode==='tui';
 const tab=action || (interactive?await op.choose('omniroute roles',tabs):'Validate')?.toLowerCase();
 if(!tab || !op.current())return;
 const host=await roleSettings(op.ctx,op.profileDir);
 const revision=host.settings?.revision;
 const diagnostics=await describeRoles({ctx:op.ctx},op.config,[],undefined,{host,catalog:op.catalog,
  catalogCurrent:op.catalogCurrent(),hasSecret:value=>op.hasSecret(value)});
 if(!op.current())return;
 if(tab==='validate' || !interactive || !diagnostics.assignments.length){await op.report(roleValidation(op,diagnostics));return;}
 const role=await op.choose('Which OMP role would you like to compare?',diagnostics.assignments.map(row=>row.role));
 const row=diagnostics.assignments.find(value=>value.role===role);
 if(!row || !op.current())return;
 const baseline=row.resolved??(row.role==='default' && row.source==='default' && !row.selectors.length?diagnostics.current:undefined);
 const candidates=alternatives(op,host,row.role).filter(({model})=>model.provider!==baseline?.provider || model.id!==baseline?.id);
 if(!candidates.length){op.notify('No other omniroute models are both catalog-listed and eligible for this OMP role.','warning');return;}
 const candidate=await pickCandidate(op,candidates);
 if(!candidate || !op.current())return;
 const before=baseline?alternatives(op,host,row.role,[baseline])[0]:undefined;
 await op.report(comparison(row,baseline,before,candidate));
 if(!op.current())return;
 if(!op.catalogCurrent() || revision!==host.settings?.revision || !editTarget(op,host,row.role)){
  op.notify('Comparison only: writes are unavailable for this scope, host or catalog snapshot.');return;
 }
 if(await op.choose('Next step',[reviewEdit,'Done'])===reviewEdit && revision===host.settings?.revision)await review(op,host,row,candidate);
}

export const roleCommands:OperationCommand[]=[{
 name:'omniroute-roles',description:'Validate OMP roles and presets, or compare exact omniroute alternatives',
 run:runRoles,complete:prefix=>['validate','compare'].filter(value=>value.startsWith(prefix)),
}];
