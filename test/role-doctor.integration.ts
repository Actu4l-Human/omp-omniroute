import {test,expect} from 'bun:test';
import type {ExtensionAPI,ExtensionCommandContext} from '@oh-my-pi/pi-coding-agent';
import {buildModel} from '@oh-my-pi/pi-catalog/build';
import {Settings,withActiveSettings} from '@oh-my-pi/pi-coding-agent/config/settings';
import {VERSION} from '@oh-my-pi/pi-utils';
import {compareVersions} from '@oh-my-pi/pi-utils/version';
import {readConfig} from '../src/catalog.ts';
import {registerDiagnosticCommands} from '../src/commands.ts';
import type {DoctorReport} from '../src/doctor.ts';

test('doctor reads the host-scoped preset, session edits and runtime precedence, not the registry settings',async()=>{
  const settings=Settings.isolated({'generate_image.enabled':true,'speechgen.enabled':false,
    modelPresets:{work:{modelRoles:{slow:'omniroute/preset',task:'omniroute/preset',commit:'omniroute/preset',advisor:'omniroute/preset'}}}});
  settings.setModelRole('slow','omniroute/configured');
  settings.setModelRole('tiny','omniroute/configured');
  settings.setModelRole('smol','omniroute/runtime');
  const presets=compareVersions(VERSION,'19.6.1')>=0;
  if(presets)settings.setSessionModelPreset({preset:'work',roles:{task:'omniroute/edited',commit:null,advisor:'omniroute/edited'},defaultThinkingLevel:'low'});
  settings.overrideModelRoles({advisor:'omniroute/runtime',plan:'@slow',vision:'foreign/private,omniroute/preset'});
  const other=Settings.isolated({modelRoles:{slow:'omniroute/wrong-scope'}});
  const catalog=['preset','edited','runtime','configured'];
  const models=[...catalog.map(id=>({id,provider:'omniroute'})),{id:'private',provider:'foreign'}].map(({id,provider})=>buildModel({
    id,provider,name:id,api:'openai-completions',baseUrl:'https://localhost/v1',reasoning:false,input:['text'],
    contextWindow:8192,maxTokens:2048,cost:{input:0,output:0,cacheRead:0,cacheWrite:0},
  }));
  let command:Parameters<ExtensionAPI['registerCommand']>[1]['handler']|undefined;
  const pi={getAllTools:()=>[{name:'generate_image',description:'private implementation'},{name:'omniroute_private_deployment'},{name:'omniroute_models'}],
    getActiveTools:()=>['omniroute_models','omniroute_health','omniroute_embed','private_tool'],
    registerCommand(name:string,options:Parameters<ExtensionAPI['registerCommand']>[1]){if(name==='omniroute-doctor')command=options.handler;}} as unknown as ExtensionAPI;
  const ctx={cwd:settings.getCwd(),modelRegistry:{getApiKeyForProvider:async()=>'fixture-key',mirrorInputs:()=>({settings:other}),
    getProviderModels:()=>models,getAvailable:()=>models},sessionManager:{getSessionId:()=> 'fixture-session'},models:{current:()=>undefined}} as unknown as ExtensionCommandContext;
  const requests:string[]=[];
  let report:DoctorReport|undefined;
  registerDiagnosticCommands(pi,readConfig({OMNIROUTE_BASE_URL:'https://localhost/v1'}),async(input,init)=>{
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
  expect(JSON.stringify(report)).not.toMatch(/wrong-scope|foreign|private|not-for-reporting/);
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
