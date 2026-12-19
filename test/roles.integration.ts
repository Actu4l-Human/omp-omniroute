import assert from 'node:assert/strict';
import {test} from 'bun:test';
import {mkdir,mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {buildModel} from '@oh-my-pi/pi-catalog/build';
import type {Model} from '@oh-my-pi/pi-ai';
import {Settings,withActiveSettings} from '@oh-my-pi/pi-coding-agent/config/settings';
import * as modelSettings from '@oh-my-pi/pi-coding-agent/config/model-settings';
import {VERSION} from '@oh-my-pi/pi-utils';
import {compareVersions} from '@oh-my-pi/pi-utils/version';
import type {ExtensionUISearchSource} from '@oh-my-pi/pi-coding-agent/extensibility/extensions/search-select';
import type {ExtensionCommandContext} from '@oh-my-pi/pi-coding-agent';
import {mapCatalog,readConfig} from '../src/catalog.ts';
import {chooseModel,resolveModelTarget} from '../src/model-inspector.ts';
import type {Operation,OperationReport} from '../src/operations.ts';
import {kimiReplacement} from '../src/role-diagnostics.ts';
import {roleCommands} from '../src/roles.ts';
import {routingCommands} from '../src/subagent-routing.ts';
import {inspectionActions} from '../src/preflight.ts';
import {createExtensionModelQuery} from '@oh-my-pi/pi-coding-agent/extensibility/extensions/model-api';

const config=readConfig({OMNIROUTE_BASE_URL:'https://localhost/v1',OMNIROUTE_REQUIRE_TOOLS:'false'});
const structuredOptions=compareVersions(VERSION,'19.7.0')>=0;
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

interface State {current:boolean;catalogCurrent:boolean;plan?:boolean}
function operation(settings:Settings,select:(label:string,choices:readonly string[])=>string|undefined,confirm:Operation['confirm'],
 state:State={current:true,catalogCurrent:true},profileDir=settings.getAgentDir(),available=models) {
 const reports:OperationReport[]=[];
 const ctx={cwd:settings.getCwd(),agent:{kind:'main'},mode:'tui',hasUI:true,isIdle:()=>true,isProjectTrusted:()=>true,
  sessionModes:{getState:()=>({plan:{status:state.plan?'active':'inactive'}})},
  sessionManager:{getSessionId:()=> 'fixture-session'},modelRegistry:{mirrorInputs:()=>({settings}),
   getAvailable:()=>available,getProviderModels:()=>models},models:{list:()=>available,current:()=>models[0]}} as unknown as ExtensionCommandContext;
 const op={ctx,profileDir,config,catalog,signal:new AbortController().signal,current:()=>state.current,catalogCurrent:()=>state.catalogCurrent,
  hasSecret:()=>false,safe:(value:unknown)=>String(value),notify:()=>{},report:async(value:OperationReport)=>{reports.push(value);},
  choose:async(label:string,choices:readonly string[])=>select(label,choices),input:async()=>'',confirm} as unknown as Operation;
 const run=(args:string)=>withActiveSettings(settings,()=>roleCommands[0].run(op,args));
 return {reports,run};
}

test('suggests only a visible exact API replacement, never a Coding or Web route',()=>{
 const visible=new Set(['kimi/k2-test','kimi/k3-test','moonshot/k3-test','kimi-coding/k2-test','kimi-web/k2-test']);
 assert.equal(kimiReplacement('moonshot/k2-test',visible),'kimi/k2-test');
 for(const id of ['moonshot/k3-test','moonshot/missing','moonshot/','kimi-coding/k2-test','moonshot-web/k2-test','kimi-web/k2-test']){
  assert.equal(kimiReplacement(id,visible),undefined,id);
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
 assert.match(JSON.stringify(reports[0].rows.find(row=>row.cells[0]==='task')),/effort.*unsupported/i);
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
 if(compareVersions(VERSION,'19.8.3')<0){
  assert.match(task.cells[4],/not-in-catalog/); // The older host keeps its previous interpretation.
  return;
 }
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
 if(compareVersions(VERSION,'19.8.3')<0)return;
 const settings=Settings.isolated({modelRoles:{task:'omniroute/*'}});
 const h=operation(settings,(_label,choices)=>choices.find(choice=>choice==='task'||choice===`omniroute/${better}`),
  async()=>assert.fail('comparison prompted for a write'));
 await h.run('compare');
 const selector=h.reports[0].rows.find(row=>row.cells[0]==='Selector')!;
 assert.match(selector.cells[1],/omniroute\/\*.*matches local OMP scope/i);
 assert.equal(selector.cells[2],`omniroute/${better}`);
});

test('native role inspection follows the host fallback and never exposes unverified routes without a configured pool',async()=>{
 const settings=Settings.isolated({modelRoles:{task:`omniroute/missing-never,omniroute/${better}`,advisor:'@task',
  slow:'other/kimi/not-in-gateway',vision:`omniroute/${base}`,plan:`omniroute/${literal}`}});
 const reports:OperationReport[]=[],notices:string[]=[];
 const available=[...models];
 const registry={mirrorInputs:()=>({settings}),getAvailable:()=>available,getProviderModels:(provider:string)=>available.filter(m=>m.provider===provider)};
 const ctx={cwd:settings.getCwd(),mode:'print',hasUI:false,modelRegistry:registry,
  models:createExtensionModelQuery(registry as never,settings,()=>models[0])} as unknown as ExtensionCommandContext;
 const op={ctx,profileDir:settings.getAgentDir(),config,catalog,current:()=>true,catalogCurrent:()=>true,hasSecret:()=>false,safe:String,
  notify:(message:string)=>notices.push(message),report:async(report:OperationReport)=>{reports.push(report);}} as unknown as Operation;
 const tool=inspectionActions.find(action=>action.name==='omniroute_route')!;
 await withActiveSettings(settings,async()=>{
  await routingCommands[0].run(op,'@advisor');
  await tool.run(op,{role:'task'});
  await tool.run(op,{role:'plan'});
  assert.deepEqual(reports.map(r=>r.rows[0].cells[0]),[`omniroute/${better}`,`omniroute/${better}`,`omniroute/${literal}`]);
  assert.match(JSON.stringify(reports[0]),/native|OMP resolves/i);
  assert.doesNotMatch(JSON.stringify(reports),/missing-never|not-in-gateway/);
  for(const role of ['slow','vision','not-known','constructor']){
   await routingCommands[0].run(op,role);
   assert.equal(reports.length,3,role);
  }
  // OMP can memoize a resolved model against the same available-model array.
  // The current registered target still has to match at the time of reporting.
  available[1]={...available[1],contextWindow:null};
  await tool.run(op,{role:'task'});
  assert.equal(reports[3].rows[0].cells[1],'unknown');
  available[1]={...available[1],requestModelId:'hidden-route'};
  await tool.run(op,{role:'task'});
  assert.equal(reports.length,4);
  assert.doesNotMatch(JSON.stringify(notices),/hidden-route|not-in-gateway|missing-never/);
  assert.equal(settings.getModelRole('advisor'),'@task');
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
 assert.match(rows,/vision.*no.*yes/i);
 assert.equal(settings.getModelRole('slow'),`omniroute/${base}`);
});

test('writes a role to the verified custom profile only with an unchanged confirmed preview',async()=>{
 const root=await mkdtemp(join(tmpdir(),'omni-role-test-'));
 const cwd=join(root,'project'),profile=join(root,'custom-profile');
 await Promise.all([mkdir(cwd),mkdir(profile)]);
 const settings=await Settings.loadIsolated({cwd,agentDir:profile});
 try {
  modelSettings.cfgModelRoles.setEntry(settings,'slow',`omniroute/${base}`);
  const select=(_label:string,choices:readonly string[])=>choices.find(choice=>choice==='slow'||choice.includes(better)||
   /^(review|use model default|preview)/i.test(choice));
  const apply=(confirm:Operation['confirm'],state:State={current:true,catalogCurrent:true},dir=profile)=>operation(settings,select,confirm,state,dir).run('compare');
  const expectUnchanged=()=>assert.equal(settings.getModelRole('slow'),`omniroute/${base}`);
  await apply(async(_title,body)=>{
   assert.match(body,/profile.*slow|slow.*profile/i);
   assert.ok(body.includes(`omniroute/${better}`));
   expectUnchanged();
   return false;
  });
  expectUnchanged();
  const state={current:true,catalogCurrent:true};
  await apply(async()=>{state.catalogCurrent=false;return true;},state);
  expectUnchanged();
  await apply(async()=>assert.fail('mismatched profile prompted to write'),undefined,join(root,'another-profile'));
  expectUnchanged();
  await apply(async()=>assert.fail('restricted plan session prompted to write'),{current:true,catalogCurrent:true,plan:true});
  expectUnchanged();
  await apply(async()=>{settings.overrideModelRoles({advisor:`omniroute/${base}`});return true;});
  expectUnchanged();
  let approved=false;
  await apply(async()=>{approved=true;return true;});
  assert.equal(approved,true);
  assert.equal(settings.getModelRole('slow'),`omniroute/${better}`);
  await settings.flush();
  const loaded=await Settings.loadReadOnly({cwd,agentDir:profile});
  assert.equal(loaded.getModelRole('slow'),`omniroute/${better}`);

  const preset='fixture';
  if(modelSettings.cfgModelPresets && typeof settings.setSessionModelPreset==='function' && typeof settings.sessionPresetDecides==='function'){
   const savedRoles={slow:`omniroute/${base}`,advisor:'omniroute/moonshot/k2-test'};
   modelSettings.cfgModelPresets.setEntry(settings,preset,{modelRoles:savedRoles});
   settings.setSessionModelPreset({preset});
   const presetHarness=operation(settings,select,async(_title,body)=>{
    assert.match(body,/session.*preset.*fixture/i);
    assert.equal(settings.getModelRole('slow'),`omniroute/${base}`);
    return true;
   });
   await presetHarness.run('validate');
   const advisor=presetHarness.reports[0].rows.find(row=>row.cells[0]==='advisor');
   assert.match(JSON.stringify(advisor),/shadowed.*moonshot\/k2-test.*suggest.*kimi\/k2-test/i);
   await presetHarness.run('compare');
   assert.equal(settings.getModelRole('slow'),`omniroute/${better}`);
   assert.deepEqual(settings.sessionModelPreset?.roles,{slow:`omniroute/${better}`});
   assert.deepEqual(settings.getOwnedModelPreset?.(preset)?.entry,{modelRoles:savedRoles});
  }else{
   modelSettings.cfgModelPresets.setEntry(settings,preset,{modelRoles:{...settings.getModelRoles()}});
   const legacy=operation(settings,select,async()=>assert.fail('validation prompted to write'));
   await legacy.run('validate');
   assert.match(JSON.stringify(legacy.reports),/Preset: fixture.*matches-settings.*global/);
   assert.match(JSON.stringify(legacy.reports),/slow.*kimi\/k3-test/);
   assert.equal(settings.getModelRole('slow'),`omniroute/${better}`);
  }
 } finally {
  await settings.flush();
  // The isolated integration runner owns the temp directory; SQLite may hold a file open on Windows until it exits.
  await rm(root,{force:true,recursive:true}).catch(error=>{
   if(process.platform!=='win32' || !(error instanceof Error && 'code' in error && ['EBUSY','EPERM'].includes(String(error.code))))throw error;
  });
 }
});

test('uses native icon options without changing literal lookup or the old string selector fallback',async()=>{
 const bare=resolveModelTarget(catalog,literal);
 assert.deepEqual(bare,{id:literal,speech:false});
 const live=structuredOptions?{mode:'tui',ui:{
  select:async(_title:string,options:({label:string;icon?:string}|string)[])=>{
   assert.ok(options.some(item=>typeof item==='object' && item.label===`omniroute/${literal}` && item.icon==='model'));
   return 'Search models…';
  },
  searchSelect:async(_title:string,source:ExtensionUISearchSource<number>)=>{
   const page=await source.search('',undefined,new AbortController().signal);
   return page.items.find(item=>item.label===`omniroute/${literal}`)?.value;
  },
 }} as unknown as ExtensionCommandContext:undefined;
 const old={ui:{select:async(_title:string,rows:string[])=>{
  assert.ok(rows.every(row=>typeof row==='string'));
  return rows.find(row=>row.startsWith(`omniroute/${literal} · `));
 }}} as unknown as ExtensionCommandContext;
 for(const ctx of live?[live,old]:[old]){
  const selected=await chooseModel(ctx,catalog,undefined,()=>true);
  assert.equal(selected?.id,literal);
  assert.equal(selected?.speech,false);
 }
});
