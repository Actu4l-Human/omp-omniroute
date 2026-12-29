import assert from 'node:assert/strict';
import {test} from 'bun:test';
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {buildModel} from '@oh-my-pi/pi-catalog/build';
import type {Context,Model} from '@oh-my-pi/pi-ai';
import * as streams from '@oh-my-pi/pi-ai/providers/register-builtins';
import {Settings,withActiveSettings} from '@oh-my-pi/pi-coding-agent/config/settings';
import * as modelSettings from '@oh-my-pi/pi-coding-agent/config/model-settings';
import {applyModelPreset} from '@oh-my-pi/pi-coding-agent/config/model-presets';
import {filterAvailableModelsByEnabledPatterns} from '@oh-my-pi/pi-coding-agent/config/model-resolver';
import {applyModelOverride} from '@oh-my-pi/pi-coding-agent/config/model-patch';
import {getRetryFallbackChains,resolveRetryFallbackChainKey,findRetryFallbackCandidates} from '@oh-my-pi/pi-coding-agent/session/retry-fallback-chains';
import type {ExtensionUISearchSource} from '@oh-my-pi/pi-coding-agent/extensibility/extensions/search-select';
import type {ExtensionCommandContext} from '@oh-my-pi/pi-coding-agent';
import {mapCatalog,readConfig} from '../src/catalog.ts';
import {chooseModel,resolveModelTarget} from '../src/model-inspector.ts';
import type {Operation,OperationReport} from '../src/operations.ts';
import {modelMigration,uniqueCatalogRows} from '../src/selector-migrations.ts';
import {roleCommands} from '../src/roles.ts';
import {wireVision} from '../src/vision-wire.ts';
import {createOmniRouteStream} from '../src/reported-cost.ts';
import {routingCommands} from '../src/subagent-routing.ts';
import {inspectionActions} from '../src/preflight.ts';
import {createExtensionModelQuery} from '@oh-my-pi/pi-coding-agent/extensibility/extensions/model-api';

const config=readConfig({OMNIROUTE_BASE_URL:'https://localhost/v1',OMNIROUTE_REQUIRE_TOOLS:'false'});
const base='kimi/k2-test';
const better='kimi/k3-test';
const literal='kimi/k2-test:fast';
const data=[{id:base,context_length:32000,capabilities:{tool_calling:true}},
 {id:better,context_length:96000,pricing:{input:2,output:7},input_modalities:['text','image'],capabilities:{tool_calling:true}},
 {id:literal,capabilities:{tool_calling:true}},
 {id:'kimi/cached-only',capabilities:{tool_calling:true}},
 {id:'kimi/no-tools',capabilities:{tool_calling:false}}];
const catalog=mapCatalog({data},config);
const models:Model[]=catalog.models.filter(row=>row.id!=='kimi/cached-only').map(row=>buildModel({
 ...row,provider:'omniroute',api:row.api??'openai-completions',baseUrl:config.baseUrl,
}));
models.push(buildModel({...models[0],provider:'other',id:'kimi/not-in-gateway'}));

interface State {current:boolean;catalogCurrent:boolean;mode?:string;cooldown?:string;noAuth?:string;generation?:number;branch?:number}
function operation(settings:Settings,select:(label:string,choices:readonly string[])=>string|undefined,confirm:Operation['confirm'],
 state:State={current:true,catalogCurrent:true},profileDir=settings.getAgentDir(),available=models,roleCatalog=catalog) {
 const reports:OperationReport[]=[],notices:string[]=[];
 const ctx={cwd:settings.getCwd(),agent:{kind:'main'},mode:state.mode??'tui',hasUI:state.mode!=='print',isIdle:()=>true,isProjectTrusted:()=>true,
  sessionManager:{getSessionId:()=> 'fixture-session',get branchNavigationRevision(){return state.branch??0;}},
  modelRegistry:{mirrorInputs:()=>({settings}),authStorage:{credentials:{get generation(){return state.generation??0;}}},
   getAvailable:()=>available,getProviderModels:(provider:string)=>available.filter(row=>row.provider===provider),
   hasProvider:(provider:string)=>available.some(row=>row.provider===provider),
   hasConfiguredAuth:(model:Model)=>`${model.provider}/${model.id}`!==state.noAuth,
   find:(provider:string,id:string)=>available.find(row=>row.provider===provider && row.id===id),
   isSelectorSuppressed:(selector:string)=>state.cooldown===selector,
   getApiKeyForProvider:()=>assert.fail('role inspection resolved a credential')},
  models:{list:()=>available,current:()=>models[0]}} as unknown as ExtensionCommandContext;
 const op={ctx,profileDir,config,catalog:roleCatalog,signal:new AbortController().signal,current:()=>state.current,catalogCurrent:()=>state.catalogCurrent,
  hasSecret:()=>false,safe:(value:unknown)=>String(value),notify:(message:string)=>notices.push(message),report:async(value:OperationReport)=>{reports.push(value);},
  choose:async(label:string,choices:readonly string[])=>select(label,choices),input:async()=>'',confirm,
  request:()=>assert.fail('role inspection sent a gateway request')} as unknown as Operation;
 const run=(args:string)=>withActiveSettings(settings,()=>roleCommands[0].run(op,args));
 return {reports,notices,run};
}
const noWrite=async()=>assert.fail('inspection prompted for a write');

test('suggests only a visible exact API replacement, never a Coding or Web route',()=>{
 const visible=new Set(['kimi/k2-test','kimi/k3-test','moonshot/k3-test','kimi-coding/k2-test','kimi-web/k2-test']);
 const exact=uniqueCatalogRows([...visible].map(id=>({id})));
 assert.equal(modelMigration('moonshot/k2-test',visible,exact)?.suggestedId,'kimi/k2-test');
 for(const id of ['moonshot/k3-test','moonshot/missing','moonshot/','kimi-coding/k2-test','moonshot-web/k2-test','kimi-web/k2-test']){
  assert.equal(modelMigration(id,visible,exact),undefined,id);
 }
});

test('validates missing API selectors, literal suffix IDs and unsupported modifiers without editing',async()=>{
 const settings=Settings.isolated({modelRoles:{advisor:'omniroute/moonshot/k2-test',slow:`omniroute/${literal}`,
  smol:`omniroute/${better}:fast`,task:`omniroute/${base}:high`}});
 const {reports,run}=operation(settings,()=>undefined,async()=>assert.fail('validation prompted for a write'));
 await run('validate');
 const rows=JSON.stringify(reports);
 assert.match(rows,/moonshot\/k2-test.*suggest.*kimi\/k2-test/i);
 assert.doesNotMatch(JSON.stringify(reports[0].rows.find(row=>row.cells[0]==='slow')),/speed.unsupported/i);
 assert.match(JSON.stringify(reports[0].rows.find(row=>row.cells[0]==='smol')),/speed/i);
 const task=reports[0].rows.find(row=>row.cells[0]==='task')!;
 assert.equal(task.cells[3],`omniroute/${base}`);
 assert.ok(task.details?.some(detail=>detail.includes('configured effort high') && detail.includes('effort-unsupported')));
 assert.equal(settings.getModelRole('advisor'),'omniroute/moonshot/k2-test');
});

test('validates native provider wildcard scope independently of exact role fallbacks',async()=>{
 const settings=Settings.isolated({modelRoles:{task:'omniroute/*',advisor:'omniroute/*,other/kimi/not-in-gateway',smol:'omniroute/*:high'}});
 const confirm=async()=>assert.fail('validation prompted for a write');
 const h=operation(settings,()=>undefined,confirm);
 await h.run('validate');
 const [task,advisor,smol]=['task','advisor','smol'].map(role=>h.reports[0].rows.find(row=>row.cells[0]===role)!);
 assert.equal(task.cells[3],'unresolved'); // Native role resolution does not choose a winner from a glob.
 assert.equal(advisor.cells[3],'another provider');
 for(const row of [task,advisor]){
  assert.match(row.cells[4],/omniroute\/\*.*matches local OMP scope/i);
  assert.doesNotMatch(JSON.stringify(row),/not-in-catalog|k2-test|k3-test|not-in-gateway/);
 }
 assert.match(smol.cells[4],/omniroute\/\*:high.*matches local OMP scope/i);
 const unavailable=operation(settings,()=>undefined,confirm,undefined,undefined,models.filter(model=>model.provider==='other'));
 await unavailable.run('validate');
 const missing=unavailable.reports[0].rows.find(row=>row.cells[0]==='task')!;
 assert.equal(missing.cells[3],'unresolved');
 assert.match(missing.cells[4],/omniroute\/\*.*no match in local OMP scope/i);
 assert.doesNotMatch(JSON.stringify(missing),/not-in-catalog|k2-test/);
 const other=buildModel({...models[0],provider:'other',id:'omniroute/private-matching-id'});
 const mixed=operation(settings,()=>undefined,confirm,undefined,undefined,[other]);
 await mixed.run('validate');
 const nativeScope=mixed.reports[0].rows.find(row=>row.cells[0]==='task')!;
 assert.equal(nativeScope.cells[3],'unresolved');
 assert.match(nativeScope.cells[4],/matches local OMP scope/i); // OMP's ordinary bare-ID glob can match another provider.
 assert.doesNotMatch(JSON.stringify(nativeScope),/private-matching-id/);
});

test('wildcard comparison does not substitute a specific model that the role resolver did not choose',async()=>{
 const settings=Settings.isolated({modelRoles:{task:'omniroute/*'}});
 const h=operation(settings,(_label,choices)=>choices.find(choice=>choice==='task'||choice===`omniroute/${better}`),
  async()=>assert.fail('comparison prompted for a write'));
 await h.run('compare');
 const selector=h.reports[0].rows.find(row=>row.cells[0]==='Selector')!;
 assert.match(selector.cells[1],/omniroute\/\*.*matches local OMP scope/i);
 assert.equal(selector.cells[2],`omniroute/${better}`);
});

test('native role inspection follows the host fallback and never exposes unverified routes without a configured pool',async()=>{
 const task=`omniroute/missing-never,omniroute/${better}:high,omniroute/${better}:low`;
 const settings=Settings.isolated({modelRoles:{task,advisor:'@task',
  slow:'other/kimi/not-in-gateway',vision:`omniroute/${base}`,plan:`omniroute/${literal}`}});
 const revision=settings.revision;
 const reports:OperationReport[]=[],notices:string[]=[];
 const available=models.map(row=>row.id===better?buildModel({...row,reasoning:true,thinking:{mode:'effort',efforts:['low','high']}}):row);
 const registry={mirrorInputs:()=>({settings}),getAvailable:()=>available,getProviderModels:(provider:string)=>available.filter(m=>m.provider===provider),
  isSelectorSuppressed:()=>false};
 const ctx={cwd:settings.getCwd(),mode:'tui',hasUI:true,agent:{kind:'main'},modelRegistry:registry,
  models:createExtensionModelQuery(registry as never,settings,()=>models[0])} as unknown as ExtensionCommandContext;
 const op={ctx,interactive:true,profileDir:settings.getAgentDir(),config,catalog,current:()=>true,catalogCurrent:()=>true,hasSecret:()=>false,safe:String,
  notify:(message:string)=>notices.push(message),report:async(report:OperationReport)=>{reports.push(report);}} as unknown as Operation;
 const tool=inspectionActions.find(action=>action.name==='omniroute_route')!;
 const toolOp={...op,fromTool:true,getThinkingLevel:()=>assert.fail('A tool must not project current parent effort')};
 await withActiveSettings(settings,async()=>{
  for(const [level,evidence] of [['low','low'],['off','off'],[undefined,'unavailable'],['auto','unavailable']] as const){
   await routingCommands[0].run({...op,getThinkingLevel:()=>level} as Operation,'@advisor');
   const report=reports.pop()!;
   assert.equal(report.rows[0].cells[0],`omniroute/${better}`);
   assert.equal(report.rows[0].cells[report.headers.indexOf('Configured effort')],'high → low');
   assert.ok(report.notes?.some(note=>new RegExp(`^Current parent effort: ${evidence}\\b`,'i').test(note)));
   assert.doesNotMatch(report.headers.join(' '),/actual|effective/i);
  }
  await tool.run(toolOp,{role:'task'});
  await tool.run(toolOp,{role:'plan'});
  assert.deepEqual(reports.map(r=>r.rows[0].cells[0]),[`omniroute/${better}`,`omniroute/${literal}`]);
  assert.deepEqual(reports.map(r=>r.rows[0].cells[r.headers.indexOf('Configured effort')]),['high → low','—']);
  assert.doesNotMatch(reports[0].notes!.join(' '),/current parent effort/i);
  assert.match(JSON.stringify(reports[0]),/native|OMP resolves/i);
  assert.doesNotMatch(JSON.stringify(reports),/missing-never|not-in-gateway/);
  for(const role of ['slow','vision','not-known','constructor']){
   await routingCommands[0].run(op,role);
   assert.equal(reports.length,2,role);
  }
  // OMP can memoize a resolved model against the same available-model array.
  // The current registered target still has to match at the time of reporting.
  available[1]={...available[1],contextWindow:null};
  await tool.run(toolOp,{role:'task'});
  assert.equal(reports[2].rows[0].cells[1],'unknown');
  available[1]={...available[1],requestModelId:'hidden-route'};
  await tool.run(toolOp,{role:'task'});
  assert.equal(reports.length,3);
  assert.doesNotMatch(JSON.stringify(notices),/hidden-route|not-in-gateway|missing-never/);
  assert.equal(settings.getModelRole('advisor'),'@task');
  assert.equal(settings.getModelRole('task'),task);
  assert.equal(settings.revision,revision);
 });
});

test('compares only exact eligible models and uses effective context and honest price evidence',async()=>{
 const settings=Settings.isolated({modelRoles:{slow:`omniroute/${base}`}});
 const {run,reports}=operation(settings,(_label,choices)=>{
  if(choices.includes('slow'))return 'slow';
  const candidate=choices.find(choice=>choice.includes(better));
  if(candidate){
   assert.ok(choices.every(choice=>!/(cached-only|not-in-gateway|no-tools)/.test(choice)));
   return candidate;
  }
  return undefined;
 },async()=>assert.fail('comparison prompted for a write'));
 await run('compare');
 const rows=JSON.stringify(reports);
 assert.match(rows,/32000.*96000/);
 assert.match(rows,/unknown.*\$2.*\$7/i);
 assert.match(rows,/vision.*(omits|not advertised).*(would send|not verified)/i);
 assert.equal(settings.getModelRole('slow'),`omniroute/${base}`);
});

test('comparison hands an omitted preset role off to native Roles without changing the session, preset or profile',async()=>{
 const root=await mkdtemp(join(tmpdir(),'omni-role-test-'));
 const cwd=join(root,'project'),profile=join(root,'custom-profile');
 await Promise.all([mkdir(cwd),mkdir(profile)]);
 try{
  const file=join(profile,'config.yml'),source=`modelRoles:\n  default: omniroute/${base}\n  slow: omniroute/${base}\nmodelPresets:\n  work:\n    modelRoles:\n      slow: null\n`;
  await writeFile(file,source);
  const settings=await Settings.loadReadOnly({cwd,agentDir:profile});
  settings.setSessionModelPreset({preset:'work',roles:{advisor:`omniroute/${base}`}});
  const originalPreset=structuredClone(settings.sessionModelPreset),revision=settings.revision;
  const h=operation(settings,(_label,choices)=>choices.find(choice=>choice==='default'||choice===`omniroute/${better}`),noWrite);
  await h.run('compare');
  assert.match(JSON.stringify(h.reports),/\/model.*Roles.*default.*may switch the active model/i);
  assert.match(JSON.stringify(h.reports),/\/modelpreset save/);
  assert.equal(settings.getModelRole('default'),`omniroute/${base}`);
  assert.deepEqual(settings.sessionModelPreset,originalPreset);
  assert.equal(settings.revision,revision);
  assert.equal(await readFile(file,'utf8'),source);
 }finally{await rm(root,{force:true,recursive:true});}
});

test('previews switching and clearing a scoped preset, including native retry order, without applying it',async()=>{
 const root=await mkdtemp(join(tmpdir(),'omni-role-preview-'));
 const cwd=join(root,'project'),profile=join(root,'profile');
 await Promise.all([mkdir(cwd),mkdir(profile)]);
 try{
  const file=join(profile,'config.yml'),overlay=join(root,'override.yml');
  const original={modelRoles:{default:`omniroute/${base}`,slow:`omniroute/${base}`,plan:'@advisor',advisor:'@default',commit:`omniroute/${literal}`},
   enabledModels:['@plan',`omniroute/${literal}`],modelPresets:{work:{modelRoles:{slow:`omniroute/${better}`}},
    next:{modelRoles:{default:`omniroute/${better}:high`,slow:null,task:`omniroute/${better}:high`,advisor:'@default'}},clear:{modelRoles:{default:`omniroute/${literal}`}}},
   retry:{fallbackChains:{'omniroute/*':[`omniroute/${base}`],[`omniroute/${better}:high`]:[`omniroute/${literal}`,'other/kimi/not-in-gateway'],
    [ `omniroute/${base}`]:[],task:[]}}};
  const raw=JSON.stringify(original);
  await writeFile(file,raw);
  await writeFile(overlay,JSON.stringify({modelRoles:{commit:`omniroute/${literal}`},modelPresets:{next:{modelRoles:{
   ...original.modelPresets.next.modelRoles,vision:`omniroute/${base}`},defaultThinkingLevel:'low'}}}));
  const settings=await Settings.loadReadOnly({cwd,agentDir:profile,configFiles:[overlay]});
  const rows=models.map(row=>row.id===better?buildModel({...row,reasoning:true,thinking:{mode:'effort',efforts:['low','high']}}):row);
  settings.setSessionModelPreset({preset:'work',roles:{slow:`omniroute/${literal}`}});
  settings.overrideModelRoles({default:`omniroute/${literal}`});
  const state:State={current:true,catalogCurrent:true,mode:'print',cooldown:`omniroute/${literal}`};
  const h=operation(settings,()=>assert.fail('typed preview must not prompt'),noWrite,state,profile,rows);
  const revision=settings.revision,before=structuredClone(settings.sessionModelPreset);
  await h.run('preview next');
  await h.run('preview clear');
  await h.run('preview preset clear');
  assert.equal(h.reports.length,3);
  const [next,clear,literalClear]=h.reports;
  const role=(report:OperationReport,name:string)=>report.rows.find(row=>row.cells[0]===name)!;
  assert.match(role(next,'default').cells[1],/kimi\/k2-test:fast/);
  assert.match(role(next,'default').cells[2],/kimi\/k3-test.*configured effort high.*preset.*overlay/i);
  assert.match(role(next,'task').cells[2],/kimi\/k3-test.*configured effort high/i);
  assert.match(next.notes!.join(' '),/OMP caps subagent.*parent.*off.*floor.*\^model:level/i);
  assert.match(next.notes!.join(' '),/automatic and agent-initiated.*manual.*exceed.*task\.maxEffort.*reviv/i);
  assert.match(JSON.stringify(role(next,'slow')),/cleared|unset/);
  assert.match(JSON.stringify(role(next,'plan')),/kimi\/k3-test/);
  assert.match(JSON.stringify(role(next,'vision')),/enabledModels|unavailable|not-available/);
  assert.match(JSON.stringify(role(next,'default')),/configured candidates.*kimi\/k2-test:fast.*cooldown.*another provider.*added/i);
  assert.doesNotMatch(JSON.stringify(next),/not-in-gateway/);
  assert.match(role(clear,'default').cells[2],/kimi\/k2-test(?!:fast)/);
  assert.match(JSON.stringify(role(clear,'default')),/configured candidates.*empty/i);
  assert.match(role(literalClear,'default').cells[2],/kimi\/k2-test:fast/);
  assert.match(next.notes!.join(' '),/session --models restrictions are not visible here/i);
  assert.match(next.notes!.join(' '),/runtime.*override.*session.*edit|session.*edit.*runtime.*override/i);
  assert.deepEqual(settings.sessionModelPreset,before);
  assert.equal(settings.revision,revision);
  assert.equal(await readFile(file,'utf8'),raw);
  // Separate native oracle: compare the displayed configured default to what OMP applies in an unscoped session.
  const native=await Settings.loadReadOnly({cwd,agentDir:profile,configFiles:[overlay]});
  native.setSessionModelPreset(before);
  const result=await applyModelPreset(native,{modelRegistry:{hasConfiguredAuth:()=>true},scopedModels:[],scopedModelsFromSettings:true,
   getAvailableModels:lookup=>filterAvailableModelsByEnabledPatterns(rows,modelSettings.cfgEnabledModels.get(native),native,lookup),
   setModelPreset:preset=>native.setSessionModelPreset(preset),setModel:async()=>{},setThinkingLevel:()=>{},refreshScopedModels:async()=>{},
  } as Parameters<typeof applyModelPreset>[1],'next');
  assert.equal(result.kind,'switched');
  if(result.kind==='switched'){
   assert.equal(result.model.id,better);
   assert.equal(result.thinkingLevel,'high');
   const selector=`omniroute/${better}:high`,lookup={find:(provider:string,id:string)=>rows.find(row=>row.provider===provider && row.id===id),
    hasProvider:(provider:string)=>rows.some(row=>row.provider===provider)};
   const context={chains:getRetryFallbackChains(native),modelLookup:lookup,getModelRole:(name:string)=>native.getModelRole(name)};
   const chain=resolveRetryFallbackChainKey(context,selector,result.model,'default');
   assert.equal(chain,selector);
   const candidates=findRetryFallbackCandidates(context,chain!,selector,result.model);
   assert.deepEqual(candidates.map(row=>row.raw),[`omniroute/${literal}`,'other/kimi/not-in-gateway']);
  }
  const scoped=await applyModelPreset(native,{modelRegistry:{hasConfiguredAuth:()=>true},
   scopedModels:rows.filter(row=>row.id===base || row.id===literal).map(model=>({model})),scopedModelsFromSettings:false,
   setModel:async()=>assert.fail('a preset outside --models must not select a model'),
  } as Parameters<typeof applyModelPreset>[1],'next');
  assert.equal(scoped.kind,'unavailable');
 }finally{await rm(root,{force:true,recursive:true});}
});

test('does not display a preview after the preset, branch, or credential changes in its picker',async()=>{
 for(const change of ['preset','credential','branch']){
  const settings=Settings.isolated({modelPresets:{next:{modelRoles:{default:`omniroute/${better}`}}}});
  const state:State={current:true,catalogCurrent:true};
  const h=operation(settings,(_label,choices)=>{
   if(choices.includes('Preview'))return 'Preview';
   const next=choices.find(choice=>choice==='next');
   if(next && change==='preset')settings.setSessionModelPreset({preset:'next'});
   if(next && change==='credential')state.generation=1;
   if(next && change==='branch')state.branch=1;
   return next;
  },noWrite,state);
  await h.run('');
  assert.equal(h.reports.length,0,change);
  assert.match(h.notices.join(' '),/preview is stale/i);
 }
});

test('opens a configured-only preview from the Roles picker without naming an automatic default',async()=>{
 const settings=Settings.isolated({modelPresets:{next:{modelRoles:{}}}});
 const h=operation(settings,(_label,choices)=>choices.find(choice=>choice==='Preview'||choice==='next'),noWrite);
 await h.run('');
 const row=h.reports[0].rows.find(row=>row.cells[0]==='default')!;
 assert.match(row.cells[2],/automatic.*unconfirmed/i);
 assert.doesNotMatch(row.cells[2],/kimi/);
 assert.match(row.cells[2],/· default ·/);
 // Switching to an empty preset cannot turn every built-in default into a configured role.
 assert.equal(h.reports[0].rows.some(({cells})=>cells[1].endsWith(' · default') && cells[2].endsWith(' · configured settings')),false);
 assert.equal(settings.sessionModelPreset,undefined);
});

test('does not confirm a preset against stale catalog rows',async()=>{
 const settings=Settings.isolated({modelPresets:{next:{modelRoles:{default:`omniroute/${better}`}}}});
 const h=operation(settings,()=>undefined,noWrite,{current:true,catalogCurrent:false});
 await h.run('preview next');
 assert.match(JSON.stringify([...h.notices,...h.reports]),/stale|current catalog/i);
 assert.doesNotMatch(JSON.stringify(h.reports),new RegExp(better));
});

test('previews explicit defaults as unavailable if the provider is disabled or lacks configured authentication',async()=>{
 const settings=Settings.isolated({modelPresets:{next:{modelRoles:{default:`omniroute/${better}`}}}});
 const disabled=operation(Settings.isolated({disabledProviders:['omniroute'],modelPresets:{next:{modelRoles:{default:`omniroute/${better}`}}}}),
  ()=>undefined,noWrite);
 await disabled.run('preview next');
 assert.match(JSON.stringify(disabled.reports),/unavailable.*provider disabled/i);
 const noAuth=operation(settings,()=>undefined,noWrite,{current:true,catalogCurrent:true,noAuth:`omniroute/${better}`});
 await noAuth.run('preview next');
 assert.match(JSON.stringify(noAuth.reports),/no configured auth/i);
});

test('Vision alternatives exclude image declarations that OMP strips or cannot verify',async()=>{
 const flash={id:'ds/deepseek-v4-flash',owned_by:'deepseek',input_modalities:['text','image'],capabilities:{vision:true,tool_calling:true}};
 const mirror={...flash,id:'vendor/deepseek-v4-flash',owned_by:'vendor'};
 const custom={...flash,id:'deepseek/deepseek-v4-flash',custom:true};
 const text={id:'vendor/text',input_modalities:['text'],capabilities:{tool_calling:true}};
 const responses={...flash,id:'vendor/responses',owned_by:'vendor',api_format:'responses'};
 const legacy={...flash,id:'vendor/legacy',owned_by:'vendor'};
 const locallyStripped={...flash,id:'vendor/locally-stripped',owned_by:'vendor'};
 const fixtures=mapCatalog({data:[flash,mirror,custom,text,responses,locallyStripped]},config);
 const rows=fixtures.models.map(row=>{
  const model=buildModel({...row,provider:'omniroute',baseUrl:config.baseUrl,api:row.api!});
  return row.id===locallyStripped.id?applyModelOverride(model,{compat:{stripImageInput:true}}):model;
 });
 const settings=Settings.isolated({modelRoles:{vision:`omniroute/${mirror.id}`}});
 const h=operation(settings,(_label,choices)=>{
  if(choices.includes('vision'))return 'vision';
  if(choices.some(value=>value.includes(flash.id))){
   assert.deepEqual(new Set(choices),new Set([`omniroute/${flash.id}`,`omniroute/${responses.id}`]));
   return `omniroute/${flash.id}`;
  }
 },noWrite,undefined,undefined,rows,fixtures);
 await h.run('validate');
 const row=h.reports[0].rows.find(item=>item.cells[0]==='vision')!;
 assert.equal(row.cells[3],`omniroute/${mirror.id}`);
 assert.match(JSON.stringify(row),/advertis.*OMP omits/i);
 await h.run('compare');
 assert.match(JSON.stringify(h.reports[1]),/OMP omits.*OMP would send.*untested/i);
 const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X0XsAAAAASUVORK5CYII=';
 const context:Context={messages:[{role:'user',timestamp:1,content:[{type:'text',text:'Describe the pixel'},
  {type:'image',mimeType:'image/png',data:png}]}]};
 const adapter=createOmniRouteStream({getSettings:()=>config},streams);
 for(const [row,expected] of [[flash,true],[mirror,false],[custom,false],[text,false],[responses,true],[locallyStripped,false]] as const){
  const model=rows.find(candidate=>candidate.id===row.id)!;
  assert.equal(wireVision(model),expected,row.id);
  const requests:Request[]=[];
  const stream=adapter(model,context,{apiKey:'fixture-key',signal:AbortSignal.timeout(2500),fetch:async(input,init)=>{
   requests.push(new Request(input,init));
   return new Response('event: error\ndata: {"type":"error","error":{"message":"synthetic end"}}\n\n',{headers:{'content-type':'text/event-stream'}});
  }});
  for await(const _ of stream){}
  assert.equal(requests.length,1,row.id);
  assert.equal(new URL(requests[0].url).pathname,row===responses?'/v1/responses':'/v1/chat/completions');
  assert.equal(JSON.stringify(await requests[0].json()).includes(`data:image/png;base64,${png}`),expected,row.id);
 }
});

test('uses native icon options without changing literal lookup or the old string selector fallback',async()=>{
 const bare=resolveModelTarget(catalog,literal);
 assert.deepEqual(bare,{id:literal,speech:false});
 const live={mode:'tui',ui:{
  select:async(_title:string,options:({label:string;icon?:string}|string)[])=>{
   assert.ok(options.some(item=>typeof item==='object' && item.label===`omniroute/${literal}` && item.icon==='model'));
   return 'Search models…';
  },
  searchSelect:async(_title:string,source:ExtensionUISearchSource<number>)=>{
   const page=await source.search('',undefined,new AbortController().signal);
   return page.items.find(item=>item.label===`omniroute/${literal}`)?.value;
  },
 }} as unknown as ExtensionCommandContext;
 const old={ui:{select:async(_title:string,rows:string[])=>{
  assert.ok(rows.every(row=>typeof row==='string'));
  return rows.find(row=>row.startsWith(`omniroute/${literal} · `));
 },input:async()=>undefined,notify:()=>{},setStatus:()=>{}}} as unknown as ExtensionCommandContext;
 for(const ctx of [live,old]){
  const selected=await chooseModel(ctx,catalog,undefined,()=>true);
  assert.equal(selected?.id,literal);
  assert.equal(selected?.speech,false);
 }
});
