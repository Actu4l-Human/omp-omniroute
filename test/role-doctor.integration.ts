import {test,expect} from 'bun:test';
import type {ExtensionAPI,ExtensionCommandContext} from '@oh-my-pi/pi-coding-agent';
import {buildModel} from '@oh-my-pi/pi-catalog/build';
import {Settings,withActiveSettings} from '@oh-my-pi/pi-coding-agent/config/settings';
import {mapCatalog,readConfig} from '../src/catalog.ts';
import {diffCatalog} from '../src/changes.ts';
import * as roleDiagnostics from '../src/role-diagnostics.ts';
import {registerDiagnosticCommands} from '../src/commands.ts';
import {runDoctor,type DoctorReport} from '../src/doctor.ts';
import {doctorView} from '../src/doctor-view.ts';
import {createTestTerminal} from '@oh-my-pi/pi-tui/testing/terminal';

test('the interactive diagnostic sheet and JSON share exactly one completed set of probes, even if the host declines to mount',async()=>{
 for(const action of ['escape','j','no-surface','superseded','rpc']){
  const paths:string[]=[],shown:unknown[]=[],saved:DoctorReport[]=[];
  let handler:Parameters<ExtensionAPI['registerCommand']>[1]['handler']|undefined;
  const pi={} as ExtensionAPI;
  const config=readConfig({OMNIROUTE_BASE_URL:'https://fixture.invalid/v1',OMNIROUTE_LIVE_QUOTA_REFRESH:'true'});
  registerDiagnosticCommands({pi,add(name,definition){if(name==='doctor')handler=definition.handler;}},
   config,async(url,init)=>{
    expect(init?.method).toBe('GET');
    const path=new URL(String(url)).pathname;paths.push(path);
    if(path==='/v1/models')return Response.json({data:[{id:'example/chat'}]});
    if(path==='/v1/models/health')return Response.json({data:[]});
    return new Response(null,{status:403});
   },{},(_ctx,report)=>shown.push(report),report=>saved.push(report));
  const credentials={generation:1};let mounted=false,closed=false;
  const ctx={mode:action==='rpc'?'rpc':'tui',hasUI:true,sessionManager:{getSessionId:()=> 'diagnostic-fixture'},
   modelRegistry:{getApiKeyForProvider:async()=> 'fixture-credential',authStorage:{credentials}},ui:{
    custom:async(factory:Function)=>{
     if(action==='no-surface')return;
     mounted=true;const size=()=>({columns:88,rows:30});
     let result:unknown;
     const root=await factory({size},undefined,undefined,(value:unknown)=>{closed=true;result=value;});
     const term=createTestTerminal(()=>({layer:root}),size());
     try{
      term.focus(root);term.render();
      expect(term.screen().join('\n')).toMatch(/Inference not tested/i);
      if(action==='superseded')credentials.generation++;
      term.press(action==='escape'?'escape':'j');
      return result;
     }finally{term.dispose();}
    },
   }} as unknown as ExtensionCommandContext;
  await handler!('',ctx);
  expect(mounted).toBe(action!=='no-surface' && action!=='rpc');
  expect(closed).toBe(mounted);
  expect(paths.toSorted()).toEqual(['/api/usage/om-usage','/v1/me/sessions','/v1/me/status','/v1/me/usage','/v1/models','/v1/models/health']);
  expect(saved).toHaveLength(1);
  expect(shown).toEqual(action==='j'||action==='no-surface'||action==='rpc'?saved:[]);
 }
});

test('doctor reads the host-scoped preset, session edits and runtime precedence, not the registry settings',async()=>{
  const settings=Settings.isolated({'media.enabled':false,
    modelPresets:{work:{modelRoles:{slow:'omniroute/preset',task:'omniroute/preset',commit:'omniroute/preset',advisor:'omniroute/preset'}}}});
  settings.setModelRole('slow','omniroute/configured');
  settings.setModelRole('tiny','omniroute/configured');
  settings.setModelRole('smol','omniroute/runtime');
  settings.setSessionModelPreset({preset:'work',roles:{task:'omniroute/edited',commit:null,advisor:'omniroute/edited'},defaultThinkingLevel:'low'});
  settings.overrideModelRoles({advisor:'omniroute/runtime',plan:'@slow',vision:'foreign/private,omniroute/preset',
    wildcard:'omniroute/*',wildfallback:'omniroute/*,omniroute/example/family/chat',missing:'omniroute-speech/*'});
  const other=Settings.isolated({modelRoles:{slow:'omniroute/wrong-scope'}});
  const catalog=['preset','edited','runtime','configured','example/family/chat'];
  const models=[...catalog.map(id=>({id,provider:'omniroute'})),{id:'private',provider:'foreign'}].map(({id,provider})=>buildModel({
    id,provider,name:id,api:'openai-completions',baseUrl:'https://localhost/v1',reasoning:false,input:['text'],
    contextWindow:8192,maxTokens:2048,cost:{input:0,output:0,cacheRead:0,cacheWrite:0},
  }));
  let command:Parameters<ExtensionAPI['registerCommand']>[1]['handler']|undefined;
  const pi={getAllTools:()=>[{name:'eval',description:'private implementation'},{name:'omniroute_private_deployment'},{name:'omniroute_models'}],
    getActiveTools:()=>['omniroute_models','omniroute_health','omniroute_embed','private_tool'],
    registerCommand(name:string,options:Parameters<ExtensionAPI['registerCommand']>[1]){if(name==='doctor')command=options.handler;}} as unknown as ExtensionAPI;
  const ctx={cwd:settings.getCwd(),modelRegistry:{getApiKeyForProvider:async()=>'fixture-key',mirrorInputs:()=>({settings:other}),
    getProviderModels:()=>models,getAvailable:()=>models},sessionManager:{getSessionId:()=> 'fixture-session'},models:{current:()=>undefined}} as unknown as ExtensionCommandContext;
  const requests:string[]=[];
  let report:DoctorReport|undefined;
  registerDiagnosticCommands({pi,add:pi.registerCommand},readConfig({OMNIROUTE_BASE_URL:'https://localhost/v1'}),async(input,init)=>{
    if(init?.method!=='GET')throw new Error('Unexpected inference');
    const path=new URL(String(input)).pathname;
    requests.push(path);
    return path==='/v1/models'?Response.json({data:catalog.map(id=>({id}))}):new Response(null,{status:404});
  },{},()=>{},value=>{report=value;});
  await withActiveSettings(settings,()=>command!('',ctx));
  expect(report?.roles?.preset).toMatchObject({name:'work',state:'selected',defaultThinkingLevel:'low'});
  const disabled={tool:'eval',setting:'media.enabled',enabled:false,registered:true,active:false};
  expect(report?.native?.tools.tts).toMatchObject(disabled);
  expect(report?.native?.tools.tts.guidance).toMatch(/media\.enabled.*media\.speech\.speak/);
  expect(report?.native?.tools.generate_image).toMatchObject(disabled);
  expect(report?.native?.tools.generate_image.guidance).toMatch(/media\.enabled.*media\.image\.gen/);
  expect(report?.native?.agentTools.active).toEqual(['omniroute_models','omniroute_health','omniroute_embed']);
  expect(report?.native?.credentials).toBe('unconfirmed');
  expect(report?.native?.attachments.audio).toBe(false);
  const rows=Object.fromEntries(report!.roles!.assignments.map(assignment=>[assignment.role,assignment]));
  expect(rows).toMatchObject({
    slow:{selectors:[{id:'preset'}],resolved:{id:'preset'}},
    task:{selectors:[{id:'edited'}],presetOverride:'applied'},commit:{selectors:[],presetOverride:'cleared'},
    advisor:{selectors:[{id:'runtime'}],presetOverride:'shadowed'},
    plan:{selectors:[{id:'preset'}],resolved:{id:'preset'}},
    tiny:{selectors:[{id:'configured'}]},
    vision:{selectors:[{id:'preset'}],resolution:'other-provider'},
  });
  expect(rows.wildcard).toMatchObject({selectors:[{provider:'omniroute',id:'*',scope:'matched',issues:[]}],resolution:'unresolved'});
  expect(rows.wildcard?.resolved).toBeUndefined();
  expect(rows.wildfallback).toMatchObject({selectors:[{id:'*',scope:'matched',issues:[]},{id:'example/family/chat'}],
    resolved:{provider:'omniroute',id:'example/family/chat'}});
  expect(rows.missing).toMatchObject({selectors:[{provider:'omniroute-speech',scope:'unmatched'}],resolution:'unresolved'});
  expect(rows.missing?.selectors[0].issues).not.toContain('not-in-catalog');
  expect(JSON.stringify(report)).not.toMatch(/wrong-scope|foreign|private|not-for-reporting/);
  const pages=doctorView(report!,['fixture-key']).pages;
  const tools=JSON.stringify(pages.find(page=>page.id==='tools'));
  expect(tools).toContain('omniroute_health');expect(tools).toContain('media.enabled');
  expect(tools).not.toMatch(/private|not-for-reporting/);
  const roles=JSON.stringify(pages.find(page=>page.id==='roles'));
  expect(roles).toContain('advisor');expect(roles).toContain('omniroute/runtime');
  expect(roles).toMatch(/omniroute\/\*.*matches local OMP scope/);
  expect(roles).not.toMatch(/wrong-scope|foreign|private/);
  expect(requests).toEqual(['/v1/models','/v1/models/health','/v1/me/sessions','/v1/me/usage','/api/usage/om-usage']);
  // Clearing an explicit role masks configuration but not OMP's built-in role inheritance.
  settings.setSessionModelPreset({preset:'work',roles:{tiny:null}});
  await withActiveSettings(settings,()=>command!('',ctx));
  expect(report?.roles?.assignments.find(entry=>entry.role==='tiny')).toMatchObject({
    presetOverride:'cleared',selectors:[{id:'runtime'}],resolved:{id:'runtime'},
  });
});

test('doctor reports speech and image availability through the session eval tool',async()=>{
  const settings=Settings.isolated({'media.enabled':true});
  const config=readConfig({OMNIROUTE_BASE_URL:'https://fixture.invalid/v1'});
  const ctx={cwd:settings.getCwd(),models:{current:()=>undefined},modelRegistry:{getAvailable:()=>[],getProviderModels:()=>[]}} as unknown as ExtensionCommandContext;
  const data=[{id:'fixture/speech',type:'audio',subtype:'speech'},{id:'fixture/image',type:'image'}];
  for(const [registered,active,value,guidance] of [
    [true,true,'Active',undefined],
    [true,false,'Inactive',/eval is not active/],
    [false,false,'Not registered',/eval is not registered/],
  ] as const){
    const tools={getAllTools:()=>registered?[{name:'eval'}]:[],getActiveTools:()=>active?['eval']:[]};
    const report=await withActiveSettings(settings,()=>runDoctor(config,'fixture-key',async input=>
      new URL(String(input)).pathname==='/v1/models'?Response.json({data}):new Response(null,{status:404}),true,undefined,{ctx,tools}));
    const rows=doctorView(report,[]).pages.find(page=>page.id==='tools')!.rows;
    for(const [id,label] of [['tts','Speech'],['generate_image','Image generation']] as const){
      const tool=report.native!.tools[id];
      expect(tool).toMatchObject({tool:'eval',setting:'media.enabled',enabled:true,discovered:1,registered,active});
      if(guidance)expect(tool.guidance).toMatch(guidance);
      else expect(tool.guidance).toBeUndefined();
      const row=rows.find(item=>item.label===label)!;
      expect(row.value).toBe(value);
      if(active)expect(row.details).toContain('eval · registered: yes · active: yes.');
    }
  }
});

test('role diagnostics accept only host-served effort aliases backed by the gateway tier',async()=>{
  const config=readConfig({OMNIROUTE_BASE_URL:'https://localhost/v1'});
  const id='fixture/chat',selector=`omniroute/${id}`;
  const settings=Settings.isolated({modelRoles:{task:`${selector}:medium,${selector}:max,${selector}:high`}});
  const payload=(tier:string)=>({data:[{id,capabilities:{tool_calling:true,effort_tiers:[tier]}}]});
  const catalog=mapCatalog(payload('high'),config);
  const model=buildModel({...catalog.models[0],provider:'omniroute',api:'openai-completions',baseUrl:config.baseUrl,
    thinking:{mode:'effort',efforts:['high'],effortMap:{medium:'high'}}});
  const ctx={cwd:settings.getCwd(),models:{current:()=>undefined},modelRegistry:{getAvailable:()=>[model],
    getProviderModels:(provider:string)=>provider==='omniroute'?[model]:[]}} as unknown as ExtensionCommandContext;
  const host=await withActiveSettings(settings,()=>roleDiagnostics.roleSettings(ctx));
  const view={host,catalog,catalogCurrent:true,hasSecret:()=>false,onlyRole:'task'};
  const live=(tier:string)=>({payload:payload(tier),ids:new Set([id]),absenceUsable:true});
  const unsupported=['effort-unsupported'];
  const expected=[{effort:'medium',issues:[]},
    {effort:'max',issues:unsupported},{effort:'high',issues:[]}];
  for(const source of [undefined,live('high')]){
    const report=await roleDiagnostics.describeRoles({ctx},config,[],source,view);
    expect(report.assignments[0].selectors.map(({effort,issues})=>({effort,issues}))).toEqual(expected);
  }
  for(const source of [undefined,live('medium')]){
    const report=await roleDiagnostics.describeRoles({ctx},config,[],source,
      source?view:{...view,catalog:mapCatalog(payload('medium'),config)});
    expect(report.assignments[0].selectors[0].issues).toContain('effort-unsupported');
  }
  const fallback=await roleDiagnostics.describeRoles({ctx},config,[],undefined,{...view,host:{settings,source:'registry'}});
  expect(fallback.assignments[0].selectors[0].issues).toContain('effort-unsupported');
  expect(fallback.assignments[0].selectors[2].issues).not.toContain('effort-unsupported');
});

test('role diagnostics only suggest fresh exact gateway IDs and never change role settings',async()=>{
  const config=readConfig({OMNIROUTE_BASE_URL:'https://localhost/v1'});
  const settings=Settings.isolated({modelRoles:{plan:'omniroute/cc/cc/claude-opus-4-8:high',
    task:'omniroute/gh/mai-code-1.1-flash',commit:'omniroute/tasw/hunyuan',
    advisor:'omniroute/claude-web/claude-opus-4-8',vision:'omniroute/cc/cc/private',slow:'tasw/unrelated-provider-id'}});
  const replacement={id:'cc/claude-opus-4-8',owned_by:'claude',root:'claude-opus-4-8',parent:null,custom:true};
  const data=[replacement,{id:'gh/mai-code-2-flash',owned_by:'github',root:'mai-code-2-flash',parent:null},
    {id:'cc/private',owned_by:'claude',root:'private',parent:null,custom:true}];
  const ctx={cwd:settings.getCwd(),models:{current:()=>undefined},modelRegistry:{getAvailable:()=>[],getProviderModels:()=>[]}} as unknown as ExtensionCommandContext;
  const live=(rows:typeof data,fresh:boolean)=>({payload:{data:rows},ids:new Set(rows.map(row=>row.id)),absenceUsable:fresh});
  const describe=(rows:typeof data,fresh:boolean)=>withActiveSettings(settings,()=>roleDiagnostics.describeRoles({ctx},config,['private'],live(rows,fresh)));
  const select=(report:roleDiagnostics.RoleDiagnostics,role:string)=>report.assignments.find(row=>row.role===role)?.selectors[0];
  const fresh=await describe(data,true);
  expect(select(fresh,'plan')).toMatchObject({id:'cc/cc/claude-opus-4-8',effort:'high',suggestedId:replacement.id});
  expect(select(fresh,'plan')?.issues).toContain('legacy-stacked-alias');
  expect(select(fresh,'task')?.suggestedId).toBe('gh/mai-code-2-flash');
  expect(select(fresh,'task')?.issues).toContain('retired-copilot-mai-code-1.1-flash');
  expect(select(fresh,'commit')?.issues).toContain('retired-tencent-aistudio-web');
  expect(select(fresh,'commit')?.suggestedId).toBeUndefined();
  expect(select(fresh,'advisor')?.issues).toContain('retired-claude-web');
  expect(JSON.stringify(fresh)).not.toMatch(/private|unrelated-provider-id/);
  const stale=await describe(data,false);
  expect(select(stale,'plan')?.suggestedId).toBeUndefined();
  expect(select(stale,'task')?.issues).not.toContain('retired-copilot-mai-code-1.1-flash');
  const host=await withActiveSettings(settings,()=>roleDiagnostics.roleSettings(ctx));
  const catalog=mapCatalog({data},config);
  const localView={host,catalog,catalogCurrent:true,hasSecret:(id:string)=>id.includes('private')};
  const local=await roleDiagnostics.describeRoles({ctx},config,[],undefined,localView);
  expect(select(local,'plan')?.suggestedId).toBe(replacement.id);
  const staleLocal=await roleDiagnostics.describeRoles({ctx},config,[],live(data,false),localView);
  expect(select(staleLocal,'plan')?.suggestedId).toBeUndefined();
  const filtered=await withActiveSettings(settings,()=>roleDiagnostics.describeRoles({ctx},
    {...config,exclude:['cc/claude-*']},['private'],live(data,true)));
  expect(select(filtered,'plan')?.suggestedId).toBeUndefined();
  const custom=buildModel({id:'cc/cc/claude-opus-4-8',provider:'omniroute',name:'Local model',
    api:'openai-completions',baseUrl:config.baseUrl,reasoning:false,input:['text'],contextWindow:8192,maxTokens:2048,
    cost:{input:0,output:0,cacheRead:0,cacheWrite:0}});
  const localCustomCtx={...ctx,modelRegistry:{getAvailable:()=>[custom],getProviderModels:()=>[custom]}} as unknown as ExtensionCommandContext;
  const localCustom=await withActiveSettings(settings,()=>roleDiagnostics.describeRoles({ctx:localCustomCtx},config,['private'],live(data,true)));
  expect(select(localCustom,'plan')?.suggestedId).toBeUndefined();
  expect(select(localCustom,'plan')?.issues).not.toContain('legacy-stacked-alias');
  const present=await describe([...data,{...replacement,id:'cc/cc/claude-opus-4-8',root:'cc/claude-opus-4-8'},
    {id:'claude-web/claude-opus-4-8',owned_by:'custom',root:'claude-opus-4-8',parent:null,custom:true}],true);
  expect(select(present,'plan')?.suggestedId).toBeUndefined();
  expect(select(present,'advisor')?.issues).not.toContain('retired-claude-web');
  expect(settings.getModelRole('plan')).toBe('omniroute/cc/cc/claude-opus-4-8:high');
});

test('role retirement warnings require catalog absence and never reassign a saved route',async()=>{
  const config=readConfig({OMNIROUTE_BASE_URL:'https://localhost/v1'});
  const settings=Settings.isolated({modelRoles:{task:'omniroute/glb-gmi/chat',speech:'omniroute-speech/playht/voice',
    plan:'omniroute/lambda/vendor/chat',commit:'omniroute/clarifai/chat',slow:'lambda/unrelated'}});
  const cached=buildModel({id:'glb-gmi/chat',provider:'omniroute',name:'Cached model',api:'openai-completions',
    baseUrl:config.baseUrl,reasoning:false,input:['text'],contextWindow:8192,maxTokens:2048,
    cost:{input:0,output:0,cacheRead:0,cacheWrite:0}});
  const ctx={cwd:settings.getCwd(),models:{current:()=>cached},modelRegistry:{getAvailable:()=>[cached],
    getProviderModels:(provider:string)=>provider==='omniroute'?[cached]:[]}} as unknown as ExtensionCommandContext;
  const ids=new Set(['gitlawb/chat','glb/chat','gmi-serving/chat','gitlawb-gmi/other','lambda-ai/vendor/chat','clarifai/chat']);
  const payload={data:[...ids].map(id=>({id}))};
  const describe=(absenceUsable:boolean)=>withActiveSettings(settings,()=>roleDiagnostics.describeRoles({ctx},config,[],{payload,ids,absenceUsable}));
  const complete=await describe(true);
  const rows=Object.fromEntries(complete.assignments.map(row=>[row.role,row.selectors[0]]));
  expect(rows.task.issues).toContain('retired-gitlawb-gmi');
  expect(rows.task.issues).toContain('cached-not-listed');
  expect(rows.task.suggestedId).toBeUndefined();
  expect(complete.current?.issues).toContain('retired-gitlawb-gmi');
  expect(rows.speech.issues).toContain('retired-playht');
  expect(rows.plan.issues).not.toContain('retired-lambda-ai');
  expect(rows.commit.issues).not.toContain('retired-clarifai');
  expect(JSON.stringify(complete)).not.toContain('lambda/unrelated');
  const partial=await describe(false);
  expect(partial.current?.issues).toContain('catalog-absence-unconfirmed');
  expect(JSON.stringify(partial)).not.toMatch(/retired-gitlawb-gmi|retired-playht/);
  expect(settings.getModelRole('task')).toBe('omniroute/glb-gmi/chat');
});

test('affected roles uses scoped exact current references and expands saved role aliases without model or credential lookups',async()=>{
  const config=readConfig({OMNIROUTE_BASE_URL:'https://localhost/v1'});
  const row={id:'team/chat',context_length:8192},literal={id:'team/chat:fast'};
  const before=mapCatalog({data:[row,literal,{id:'retired'}]},config);
  const next=mapCatalog({data:[{...row,context_length:16384},literal]},config);
  const diff=diffCatalog(before,next)!;
  const settings=Settings.isolated({modelRoles:{slow:'omniroute/team/chat:high',team:'@slow',
    plan:'@team',task:'omniroute/retired,omniroute/team/chat:fast',commit:'omniroute/team/chat:fast',
    vision:'foreign/team/chat',wild:'omniroute/*'},modelPresets:{now:{modelRoles:{advisor:'@plan'}}}});
  settings.setSessionModelPreset({preset:'now'});
  const ctx={cwd:settings.getCwd(),get modelRegistry(){throw new Error('affected roles must not look up registry models or credentials');}} as ExtensionCommandContext;
  expect(typeof roleDiagnostics.affectedCatalogRoles).toBe('function');
  const result=await withActiveSettings(settings,()=>roleDiagnostics.affectedCatalogRoles(ctx,settings.getAgentDir(),diff,next));
  expect(result?.toSorted((a,b)=>a.role.localeCompare(b.role))).toEqual([
    {role:'advisor',selectors:['omniroute/team/chat']},{role:'plan',selectors:['omniroute/team/chat']},
    {role:'slow',selectors:['omniroute/team/chat']},{role:'task',selectors:['omniroute/retired']},
    {role:'team',selectors:['omniroute/team/chat']},
  ]);
  await withActiveSettings(settings,async()=>expect(await roleDiagnostics.affectedCatalogRoles(ctx,'wrong-profile',diff,next)).toBeUndefined());
});
