import type {Model} from '@oh-my-pi/pi-ai';
import {PROVIDER,type ModelMetadata} from './catalog.ts';
import {preservesWireId} from './model-diagnostics.ts';
import type {CatalogView,OperationCommand,OperationReport} from './operations.ts';
import {advertisedVision,describeRoles,displayModelId,roleModelEligible,roleSettings,type RoleDiagnostics,type RoleSettings} from './role-diagnostics.ts';
import {previewRoles,previewUsage} from './role-preview.ts';
import {subagentEffortCaveat} from './subagent-routing.ts';
import {visionEvidence,wireVision} from './vision-wire.ts';

const speechProvider=`${PROVIDER}-speech`;
const tabs=['Validate','Compare','Preview'] as const;
const concreteEfforts=['minimal','low','medium','high','xhigh','max'] as const;
type Assignment=RoleDiagnostics['assignments'][number];
type Target={provider:string;id:string};
type Effort=(typeof concreteEfforts)[number];
interface Candidate {model:Model;details:ModelMetadata;efforts:Effort[];speeds?:string[]}

const scopeLabels={matched:'matches local OMP scope',unmatched:'no match in local OMP scope',unverified:'local OMP scope not checked'} as const;
function scopeLabel(item:Assignment['selectors'][number]|undefined):string|undefined {
 if(item?.scope)return `${item.provider}/${item.id}${item.effort?`:${item.effort}`:''} · ${scopeLabels[item.scope]}`;
}

export function roleDetails(row:Assignment):string[]{
 return [...row.selectors.map(item=>scopeLabel(item)??(`${item.provider}/${item.id}${item.effort?` · configured effort ${item.effort}`:''}${item.speed?` · speed ${item.speed}`:''}`+
   `${item.issues.length?` · ${item.issues.join(', ')}`:''}${item.rejections?.length?` · ${item.rejections.join(', ')}`:''}`+
   `${item.vision?` · ${item.vision}`:''}`+
   `${item.suggestedId?` · Suggested API selector: ${item.provider}/${item.suggestedId} (not applied)`:''}`)),
   ...(row.presetSelectors??[]).map(item=>`Shadowed preset selector: `+(scopeLabel(item)??(`${item.provider}/${item.id}`+
    (item.issues.length?` · ${item.issues.join(', ')}`:'')+
    (item.suggestedId?` · Suggested API selector: ${item.provider}/${item.suggestedId} (not applied)`:'')))),
   ...(row.resolvedVision?[`Resolved Vision route: ${row.resolvedVision}`]:[]),
   ...(row.omittedSelectors?[`${row.omittedSelectors} more selectors omitted`]:[])];
}

function roleValidation(op:CatalogView,diagnostics:RoleDiagnostics):OperationReport {
 const rows=diagnostics.assignments.map(row=>({cells:[row.role,row.source??'unknown',row.presetOverride??'—',
  row.resolved?`${row.resolved.provider}/${row.resolved.id}`:row.resolution==='other-provider'?'another provider':row.resolution??'—',
  [...row.selectors.map(item=>scopeLabel(item)??(`${item.id}${item.issues.length?`: ${item.issues.join(', ')}`:''}`+
   (item.vision?` · ${item.vision}`:'')+
   (item.suggestedId?` · suggest ${item.provider}/${item.suggestedId}`:''))),
   ...(row.hasOtherSelectors?['other selectors not shown']:[])].join('; ')||'—'],
  details:roleDetails(row)}));
 const preset=diagnostics.preset;
 const notes=[`OMP settings: ${diagnostics.settings}. omniroute catalog: ${diagnostics.localCatalog}.`,
  'A catalog or registry match does not prove live inference access. No settings were changed.',subagentEffortCaveat];
 if(preset)notes.push(`Preset: ${preset.name??'(name unavailable)'} · ${preset.state} · ${preset.source??'source unknown'}`+
  (preset.defaultThinkingLevel?` · configured thinking default: ${preset.defaultThinkingLevel}.`:'.'));
 if(diagnostics.current)notes.push(`Session model: ${diagnostics.current.provider}/${diagnostics.current.id}`+
  (diagnostics.current.issues.length?` · ${diagnostics.current.issues.join(', ')}`:''));
 if(diagnostics.omittedRoles || diagnostics.omittedRoleInputs)notes.push('Additional roles were omitted from this view.');
 if(!op.ctx.hasUI || op.ctx.mode!=='tui')notes.push(`Open the OMP TUI to compare candidates, or use ${previewUsage}.`);
 return {title:'omniroute role validation',headers:['Role','Source','Preset edit','OMP resolves to','Validation'],rows,notes,
  empty:'No effective OMP roles could be inspected in this session.'};
}

function alternatives(op:CatalogView,host:RoleSettings,role:string,targets?:readonly Target[]):Candidate[] {
 // Start with the host's available pool, never its full registry or catalog-only rows.
 const {settings,modules}=host,registry=op.ctx.modelRegistry;
 const models=registry.getAvailable('all');
 const accepts=settings && modules?.[2]?.getRoleInfo?.(role,settings)?.accepts;
 const disabled=settings && modules?.[3]?.cfgDisabledProviders?.get(settings);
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
   model.baseUrl.replace(/\/$/,'')!==op.config.baseUrl || !preservesWireId(model) ||
   !/^[^\s,?*\[\]{}]+$/.test(model.id))continue;
  const {details,efforts:gatewayEfforts}=entry;
  // A current model may be ineligible; include it in the comparison, never in the alternatives picker.
  if(!targets && (disabled?.includes(model.provider) || registry.isSelectorSuppressed(selector) ||
   !roleModelEligible(role,model,accepts,details)))continue;
  const efforts=model.reasoning&&!details.fixedEffort?concreteEfforts.filter(effort=>gatewayEfforts?.includes(effort) &&
   model.thinking?.efforts?.some(level=>level===effort)):[];
  const fitted=settings && details.kind==='chat'?registry.fitContextWindow?.(model,settings)??model:model;
  result.push({model:fitted,details,efforts,speeds:modules?.[5]?.supportedModelSpeeds?.(model)});
 }
 return result;
}

async function pickCandidate(op:CatalogView,choices:readonly Candidate[]):Promise<Candidate|undefined> {
 const labels=choices.map(({model})=>`${model.provider}/${model.id}`);
 const answer=await op.choose(`Eligible omniroute alternatives · ${choices.length}`,labels);
 if(answer && op.current())return choices[labels.indexOf(answer)];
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
   `${model.supportsTools===false || details.tools===false?'no':details.tools===true?'yes':'unknown'} · vision: ${visionEvidence(advertisedVision(details),wireVision(model))}`,
   details.fixedEffort?`fixed ${details.fixedEffort}`:efforts.join(', ')||'none verified',speeds?.join(', ')||'unknown'];
 }
 const selector=row.selectors[0];
 const current=facts(before,baseline??selector),proposed=facts(after,undefined);
 const scope=!baseline && row.resolution!=='other-provider' && scopeLabel(selector);
 if(scope)current[0]=scope;
 const attributes=['Selector','Kind','Context tokens','Max output tokens','USD per million tokens','Tools · vision','Selectable effort','OMP /model speeds'];
 return {title:`omniroute comparison · ${row.role}`,headers:['Attribute',baseline && !row.resolved?'Current session (no saved default)':'Current','Alternative'],
  rows:attributes.map((field,index)=>({cells:[field,current[index],proposed[index]]})),
  notes:['Token costs are estimates, not charges. Speed modifiers are not supported in saved OMP role selectors.',subagentEffortCaveat,
   `To assign ${after.model.provider}/${after.model.id}, open /model → Roles and choose ${row.role}. Changing the native default may switch the active model.`,
   'With a preset active, native role edits stay in this session until you explicitly use /modelpreset save. No settings were changed.']};
}

async function runRoles(op:CatalogView,args:string):Promise<void> {
 const [action='',rest='']=args.trim().match(/^(\S*)(?:\s+([\s\S]*))?$/)?.slice(1)??[];
 const typed=action.toLowerCase();
 if(typed && !['validate','compare','preview'].includes(typed) || rest && typed!=='preview'){
  op.notify(`Usage: /omniroute route roles [validate|compare] or ${previewUsage}`,'warning');return;
 }
 const interactive=op.ctx.hasUI && op.ctx.mode==='tui';
 const tab=typed || (interactive?await op.choose('omniroute roles',tabs):'Validate')?.toLowerCase();
 if(!tab || !op.current())return;
 if(tab==='preview'){await previewRoles(op,rest);return;}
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
 const live=await roleSettings(op.ctx,op.profileDir);
 if(!op.current())return;
 if(!op.catalogCurrent() || live.settings!==host.settings || revision!==live.settings?.revision){
  op.notify('The comparison is stale. Refresh the catalog and compare again.','warning');return;
 }
 const fresh=alternatives(op,live,row.role).find(item=>item.model.provider===candidate.model.provider && item.model.id===candidate.model.id);
 if(!fresh){op.notify('That alternative is no longer eligible. Compare again.','warning');return;}
 const before=baseline?alternatives(op,live,row.role,[baseline])[0]:undefined;
 await op.report(comparison(row,baseline,before,fresh));
}

export const roleCommands:OperationCommand[]=[{
 name:'route roles',scope:'catalog',description:'Validate OMP roles, preview a preset switch or clear, or compare exact alternatives',
 run:runRoles,complete:prefix=>['validate','compare','preview','preview clear','preview preset'].filter(value=>value.startsWith(prefix)),
}];
