import {test,expect} from 'bun:test';
import type {ExtensionAPI,ExtensionCommandContext} from '@oh-my-pi/pi-coding-agent';
import {buildModel} from '@oh-my-pi/pi-catalog/build';
import {Settings,withActiveSettings} from '@oh-my-pi/pi-coding-agent/config/settings';
import {VERSION} from '@oh-my-pi/pi-utils';
import {compareVersions} from '@oh-my-pi/pi-utils/version';
import {readConfig} from '../src/catalog.ts';
import {registerDiagnosticCommands} from '../src/commands.ts';
import type {DoctorReport} from '../src/doctor.ts';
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
  const settings=Settings.isolated({'generate_image.enabled':true,'speechgen.enabled':false,
    modelPresets:{work:{modelRoles:{slow:'omniroute/preset',task:'omniroute/preset',commit:'omniroute/preset',advisor:'omniroute/preset'}}}});
  settings.setModelRole('slow','omniroute/configured');
  settings.setModelRole('tiny','omniroute/configured');
  settings.setModelRole('smol','omniroute/runtime');
  const presets=compareVersions(VERSION,'19.6.1')>=0;
  if(presets)settings.setSessionModelPreset({preset:'work',roles:{task:'omniroute/edited',commit:null,advisor:'omniroute/edited'},defaultThinkingLevel:'low'});
  const wildcards=compareVersions(VERSION,'19.8.3')>=0;
  settings.overrideModelRoles({advisor:'omniroute/runtime',plan:'@slow',vision:'foreign/private,omniroute/preset',
    ...(wildcards?{wildcard:'omniroute/*',wildfallback:'omniroute/*,omniroute/example/family/chat',missing:'omniroute-speech/*'}:{})});
  const other=Settings.isolated({modelRoles:{slow:'omniroute/wrong-scope'}});
  const catalog=['preset','edited','runtime','configured',...(wildcards?['example/family/chat']:[])];
  const models=[...catalog.map(id=>({id,provider:'omniroute'})),{id:'private',provider:'foreign'}].map(({id,provider})=>buildModel({
    id,provider,name:id,api:'openai-completions',baseUrl:'https://localhost/v1',reasoning:false,input:['text'],
    contextWindow:8192,maxTokens:2048,cost:{input:0,output:0,cacheRead:0,cacheWrite:0},
  }));
  let command:Parameters<ExtensionAPI['registerCommand']>[1]['handler']|undefined;
  const pi={getAllTools:()=>[{name:'generate_image',description:'private implementation'},{name:'omniroute_private_deployment'},{name:'omniroute_models'}],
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
  if(presets)expect(report?.roles?.preset).toMatchObject({name:'work',state:'selected',defaultThinkingLevel:'low'});
  else expect(report?.roles?.preset).toBeUndefined();
  expect(report?.native?.tools.tts).toMatchObject({enabled:false,registered:false,active:false});
  expect(report?.native?.tools.generate_image).toMatchObject({enabled:true,registered:true,active:false});
  expect(report?.native?.agentTools.active).toEqual(['omniroute_models','omniroute_health','omniroute_embed']);
  expect(report?.native?.credentials).toBe('unconfirmed');
  expect(report?.native?.attachments.audio).toBe(false);
  const rows=Object.fromEntries(report!.roles!.assignments.map(assignment=>[assignment.role,assignment]));
  const selected=presets?'preset':'configured';
  expect(rows).toMatchObject({
    slow:{selectors:[{id:selected}],resolved:{id:selected}},
    ...(presets?{task:{selectors:[{id:'edited'}],presetOverride:'applied'},commit:{selectors:[],presetOverride:'cleared'}}:{}),
    advisor:{selectors:[{id:'runtime'}],...(presets?{presetOverride:'shadowed'}:{})},
    plan:{selectors:[{id:selected}],resolved:{id:selected}},
    tiny:{selectors:[{id:'configured'}]},
    vision:{selectors:[{id:'preset'}],resolution:'other-provider'},
  });
  if(wildcards){
    expect(rows.wildcard).toMatchObject({selectors:[{provider:'omniroute',id:'*',scope:'matched',issues:[]}],resolution:'unresolved'});
    expect(rows.wildcard?.resolved).toBeUndefined();
    expect(rows.wildfallback).toMatchObject({selectors:[{id:'*',scope:'matched',issues:[]},{id:'example/family/chat'}],
      resolved:{provider:'omniroute',id:'example/family/chat'}});
    expect(rows.missing).toMatchObject({selectors:[{provider:'omniroute-speech',scope:'unmatched'}],resolution:'unresolved'});
    expect(rows.missing?.selectors[0].issues).not.toContain('not-in-catalog');
  }
  expect(JSON.stringify(report)).not.toMatch(/wrong-scope|foreign|private|not-for-reporting/);
  const pages=doctorView(report!,['fixture-key']).pages;
  const tools=JSON.stringify(pages.find(page=>page.id==='tools'));
  expect(tools).toContain('omniroute_health');expect(tools).toContain('speechgen.enabled');
  expect(tools).not.toMatch(/private|not-for-reporting/);
  const roles=JSON.stringify(pages.find(page=>page.id==='roles'));
  expect(roles).toContain('advisor');expect(roles).toContain('omniroute/runtime');
  if(wildcards)expect(roles).toMatch(/omniroute\/\*.*matches local OMP scope/);
  expect(roles).not.toMatch(/wrong-scope|foreign|private/);
  expect(requests).toEqual(['/v1/models','/v1/models/health','/v1/me/sessions','/v1/me/usage','/api/usage/om-usage']);
  if(presets){
    // Clearing an explicit role masks configuration but not OMP's built-in role inheritance.
    settings.setSessionModelPreset({preset:'work',roles:{tiny:null}});
    await withActiveSettings(settings,()=>command!('',ctx));
    expect(report?.roles?.assignments.find(entry=>entry.role==='tiny')).toMatchObject({
      presetOverride:'cleared',selectors:[{id:'runtime'}],resolved:{id:'runtime'},
    });
  }
});
