import {test,expect} from 'bun:test';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {AuthStorage,createAssistantMessageEventStream,resolveModelServiceTier,streamSimple,synthesizeSpeech} from '@oh-my-pi/pi-ai';
import '@oh-my-pi/pi-ai/providers/register-builtins';
import {ModelRegistry} from '@oh-my-pi/pi-coding-agent/config/model-registry';
import {Settings,withActiveSettings} from '@oh-my-pi/pi-coding-agent/config/settings';
import {cfgCompactionModelThresholds,cfgExtendedContext} from '@oh-my-pi/pi-coding-agent/session/context-settings';
import {createSubagentSettings} from '@oh-my-pi/pi-coding-agent/task/executor';
import {contextFitter} from '../src/model-windows.ts';
import {isThinkingSuffix} from '../src/subagent-routing.ts';
import {MAX_THINKING_SUFFIX_OPTIONS,parseThinkingSuffix} from '@oh-my-pi/pi-coding-agent/config/model-selector';
import type {ExtensionAPI,ExtensionContext,ProviderConfig} from '@oh-my-pi/pi-coding-agent';
import {closeModelCache} from '@oh-my-pi/pi-catalog/model-cache';
import {promptCacheRefresh} from '@oh-my-pi/pi-catalog/compat/prompt-cache-refresh';
import {resolveResponsesWebSocketPreference} from '@oh-my-pi/pi-catalog/compat/responses-websocket';
import {shouldUseCompactionV2Streaming} from '@oh-my-pi/pi-agent-core/compaction/compaction-v2-streaming';
import {shouldUseOpenAiRemoteCompaction} from '@oh-my-pi/pi-agent-core/compaction/openai';
import {shouldUseAnthropicNativeCompaction} from '@oh-my-pi/pi-agent-core/compaction/anthropic';
import {supportsAnthropicCompaction} from '@oh-my-pi/pi-ai/providers/anthropic-compaction';
import {readConfig,mapCatalog} from '../src/catalog.ts';
import {registerOmniRouteProvider} from '../src/registration.ts';
import {createOmniRouteStream} from '../src/reported-cost.ts';
import {audioCommands} from '../src/audio-tools.ts';
import type {Operation} from '../src/operations.ts';
import {credentialDigest} from '../src/redaction.ts';
import {localStore} from '../src/local-store.ts';
import {applyVoiceDefaults} from '../src/voices.ts';
import {inspectLocalModel,chooseModel} from '../src/model-inspector.ts';
import {pickOperationLabel} from '../src/operation-picker.ts';
import {showPreflight} from '../src/preflight.ts';
import type {OperationReport} from '../src/operations.ts';

test('effective model inspection follows native context policy, and its tier prediction matches the emitted request',async()=>{
 const root=await mkdtemp(join(tmpdir(),'omniroute-native-context-')),auth=await AuthStorage.create(':memory:');
 const settings=Settings.isolated(),url='http://127.0.0.1:20128/v1';
 const registry=new ModelRegistry(auth,join(root,'models.yml'),{ignoreLocalModelConfig:true,cacheDbPath:join(root,'models.db'),settings,
   fetch:async()=>{throw new Error('Unexpected registry network');}});
 const env=readConfig({OMNIROUTE_BASE_URL:url}),id='cx/gpt-6.2';
 const catalog=mapCatalog({data:[{id,owned_by:'codex',context_length:128000,max_output_tokens:8192,
   pricing:{input:2,output:8,long_context:{threshold:64000,inclusive:true,input:4,output:12}}}]},env);
 const reports:OperationReport[]=[];
 const current=()=>registry.fitContextWindow(registry.find('omniroute',id)!,settings);
 const ctx={models:{current,list:()=>registry.getAvailable()},modelRegistry:registry,getContextUsage:()=>undefined,getContextBreakdown:async()=>({
   model:current(),contextWindow:current().contextWindow,usedTokens:80000,categories:[],autoCompactBufferTokens:1000,
 })} as unknown as ExtensionContext;
 const op={ctx,config:env,catalog,current:()=>true,catalogCurrent:()=>true,safe:String,hasSecret:()=>false,requests:[],
   report:async(report:OperationReport)=>{reports.push(report);}} as unknown as Operation;
 const preferences={openai:'ultrafast'} as const;
 const inspect=()=>inspectLocalModel(ctx,catalog,{id,speech:false},{baseUrl:url,current:()=>true,availability:'current',
   getServiceTiers:()=>preferences});
 try{
  registry.registerProvider('omniroute',{baseUrl:url,apiKey:'fixture-projection-key',api:'openai-completions',
    fetchDynamicModels:async()=>catalog.models},root);
  await registry.refreshRuntimeProviders('online');
  for(const [extended,window] of [[false,64000],[true,128000]] as const){
   cfgExtendedContext.override(settings,extended);
   await showPreflight(op,id);
   const facts=Object.fromEntries(reports.at(-1)!.rows.map(row=>row.cells));
   expect(facts['OMP active window']).toBe(String(window));
   expect(facts['Usable input window']).toBe(String(window));
  }
  const projection=inspect()?.mapping;
  expect(projection?.tierPreference?.projected).toBe('priority');
  // This send is the explicit fixture action, not part of the local inspection.
  const requests:Record<string,unknown>[]=[];
  const model=current(),stream=streamSimple(model,{messages:[{role:'user',content:'Synthetic fixture',timestamp:1}]},{
    apiKey:'fixture-projection-key',serviceTier:resolveModelServiceTier(preferences,model),signal:AbortSignal.timeout(1500),
    fetch:async(input,init)=>{
      requests.push(await new Request(input,init).json() as Record<string,unknown>);
      const frame=(delta:Record<string,unknown>,finish_reason:string|null)=>`data: ${JSON.stringify({id:'fixture',object:'chat.completion.chunk',model:id,
        choices:[{index:0,delta,finish_reason}],...(finish_reason?{usage:{prompt_tokens:8,completion_tokens:2,total_tokens:10}}:{})})}\n\n`;
      return new Response(frame({role:'assistant',content:'ok'},null)+frame({},'stop')+'data: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
    },
  });
  const response=await stream.result();
  expect(response.stopReason).toBe('stop');
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({model:id,service_tier:projection?.tierPreference?.projected});
 }finally{registry.clearSourceRegistrations(root);auth.close();closeModelCache();await rm(root,{recursive:true,force:true});}
});

test('exact native Vision diagnostics agree with image encoding on official and guarded relay rows',async()=>{
 const root=await mkdtemp(join(tmpdir(),'omniroute-native-vision-')),auth=await AuthStorage.create(':memory:');
 const url='http://127.0.0.1:20128/v1',config=readConfig({OMNIROUTE_BASE_URL:url});
 const registry=new ModelRegistry(auth,join(root,'models.yml'),{ignoreLocalModelConfig:true,cacheDbPath:join(root,'models.db'),settings:Settings.isolated(),
   fetch:async()=>{throw new Error('Unexpected registry network');}});
 const flash={id:'ds/deepseek-v4-flash',owned_by:'deepseek',input_modalities:['text','image'],capabilities:{vision:true,tool_calling:true}};
 const mirror={...flash,id:'vendor/deepseek-v4-flash',owned_by:'vendor',custom:true};
 const catalog=mapCatalog({data:[flash,mirror]},config);
 const ctx={modelRegistry:registry,models:{list:()=>registry.getAvailable(),current:()=>undefined}} as unknown as ExtensionContext;
 const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
 try{
  registry.registerProvider('omniroute',{baseUrl:url,apiKey:'fixture-projection-key',api:'openai-completions',
    fetchDynamicModels:async()=>catalog.models},root);
  await registry.refreshRuntimeProviders('online');
  for(const [row,sends] of [[flash,true],[mirror,false]] as const){
   const {id}=row,target=registry.find('omniroute',id)!;
   const entry=inspectLocalModel(ctx,catalog,{id,speech:false},{baseUrl:url,current:()=>true,availability:'current'});
   expect(entry?.mapping?.input).toContain('image');
   expect(entry?.mapping?.visionWire).toMatch(sends?/OMP can send images.*untested/:/OMP omits images/);
   const bodies:unknown[]=[];
   const stream=streamSimple(target,{messages:[{role:'user',content:[{type:'text',text:'Synthetic'},
     {type:'image',mimeType:'image/png',data:png}],timestamp:1}]},{apiKey:'fixture-projection-key',signal:AbortSignal.timeout(1500),
     fetch:async(input,init)=>{
       const request=new Request(input,init);
       expect(new URL(request.url).pathname).toBe('/v1/chat/completions');
       bodies.push(await request.json());
       const chunk={id:'fixture',object:'chat.completion.chunk',model:id};
       const body=[{...chunk,choices:[{index:0,delta:{role:'assistant',content:'ok'},finish_reason:null}]},
        {...chunk,choices:[{index:0,delta:{},finish_reason:'stop'}],usage:{prompt_tokens:8,completion_tokens:2,total_tokens:10}}];
       return new Response(body.map(frame=>`data: ${JSON.stringify(frame)}\n\n`).join('')+'data: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
     }});
   expect((await stream.result()).stopReason).toBe('stop');
   const image=sends?{type:'image_url',image_url:{url:`data:image/png;base64,${png}`}}:
    {type:'text',text:'[image omitted: model does not support vision]'};
   expect(bodies).toHaveLength(1);
   expect(bodies[0]).toMatchObject({model:id,messages:[{role:'user',content:[{type:'text',text:'Synthetic'},image]}]});
  }
 }finally{registry.clearSourceRegistrations(root);auth.close();closeModelCache();await rm(root,{recursive:true,force:true});}
});

const baseUrl='https://fixture.invalid/v1',key='fixture-projection-key',speaker='elevenlabs/eleven_multilingual_v2';
const config=readConfig({OMNIROUTE_BASE_URL:baseUrl,OMNIROUTE_MEDIA:'true',OMNIROUTE_MULTIMODAL:'true'});
const source={id:'relay/large',owned_by:'relay',custom:true,api_format:'responses',supported_endpoints:['responses'],context_length:16384,
  input_modalities:['text','image','audio'],capabilities:{tool_calling:true,vision:true,video_read:true}};
const models={data:[{id:speaker,type:'audio',subtype:'speech',owned_by:'elevenlabs'},source,
  {id:'relay/small',context_length:4096},{id:'relay/compact',context_length:2048}]};
const catalog=()=>mapCatalog(models,config,{'relay/small':{max_context_window:8192,context_promotion_target:'omniroute/relay/large',compaction_model:'omniroute/relay/compact'},
  'relay/large':{api:'openai-responses',verified_audio_input:true,verified_video_read:true}},{fresh:true,trustedOverrides:true});

test('the real registry preserves reviewed cache metadata without warming or enabling ambient compaction',async()=>{
 const root=await mkdtemp(join(tmpdir(),'omniroute-model-policy-')),auth=await AuthStorage.create(':memory:');
 const registry=new ModelRegistry(auth,join(root,'models.yml'),{ignoreLocalModelConfig:true,cacheDbPath:join(root,'models.db'),settings:Settings.isolated(),
   fetch:async()=>{throw new Error('Unexpected registry network');}});
 const claude='anthropic/claude-opus-5-5',override='relay/pinned',v1='openai/gpt-5.5',v2='openai/gpt-6.1-sol';
 const pricing={input:2,output:3},responses={owned_by:'openai',api_format:'responses',supported_endpoints:['responses'],pricing};
 const data=[{id:claude,owned_by:'anthropic',pricing},{id:override,owned_by:'relay',pricing},
   {id:v1,...responses},{id:v2,...responses},{id:'relay/unknown',owned_by:'relay',pricing,prompt_cache:{short:300}}];
 try{
  const catalog=mapCatalog({data},{...config,remoteCompaction:true},{[claude]:{prompt_cache:{short:0,long:3600}},
    [override]:{tokenizer:'cl100k'},[v1]:{remote_compaction:'v1'},[v2]:{remote_compaction:'v2'}},
    {fresh:true,trustedOverrides:true});
  registry.registerProvider('omniroute',{baseUrl,apiKey:key,api:'openai-completions',fetchDynamicModels:async()=>catalog.models},root);
  await registry.refreshRuntimeProviders('online');
  const model=registry.find('omniroute',claude)!;
  expect(model.tokenizer).toBe('claude-v5');
  expect(registry.find('omniroute',override)?.tokenizer).toBe('cl100k');
  expect(model.promptCache).toEqual({short:0,long:3600});
  expect(promptCacheRefresh(model)).toBeUndefined();
  expect(registry.find('omniroute','relay/unknown')?.promptCache).toBeUndefined();
  expect(catalog.metadata.get(v1)?.remoteCompaction).toBe('v1');
  expect(catalog.metadata.get(v2)?.remoteCompaction).toBe('v2');
  for(const id of [v1,v2]){
   const model=registry.find('omniroute',id)!;
   expect(model.remoteCompaction).toBeUndefined();
   expect(shouldUseOpenAiRemoteCompaction(model)).toBe(false);
   expect(shouldUseCompactionV2Streaming(model)).toBe(false);
  }
 }finally{registry.clearSourceRegistrations(root);auth.close();closeModelCache();await rm(root,{recursive:true,force:true});}
});

test('native registry retains a confirmed speech default, per-request voice wins, and promotion stays an OMP decision',async()=>{
 const root=await mkdtemp(join(tmpdir(),'omniroute-preferences-')),auth=await AuthStorage.create(':memory:');
 const registry=new ModelRegistry(auth,join(root,'models.yml'),{ignoreLocalModelConfig:true,cacheDbPath:join(root,'models.db'),settings:Settings.isolated(),
   fetch:async()=>{throw new Error('Unexpected registry network');}});
 const store=localStore(root,baseUrl),initial=catalog();
 const op={config,catalog:initial,store,ctx:{mode:'tui',hasUI:true},hash:(id:string)=>credentialDigest(key,baseUrl,id),safe:String,
  current:()=>true,catalogCurrent:()=>true,hasSecret:()=>false,signal:new AbortController().signal,notify:()=>{},confirm:async()=>true,
  request:async()=>({voices:[{voice_id:'shared_voice',name:'Narrator',preview_url:'private'}]}),refresh:async()=>true,
  choose:async(_title:string,items:string[])=>items[0]} as unknown as Operation;
 try{
  const voices=audioCommands.find(row=>row.name==='media voices')!;
  await voices.run(op,'default elevenlabs');
  expect(JSON.stringify(await store.read('voices'))).not.toMatch(/private|fixture-projection-key|Narrator/);
  const other=catalog();await applyVoiceDefaults(other,store,'different-key',baseUrl);
  expect(other.models.find(row=>row.id===speaker)?.voice).toBeUndefined();
  registry.registerProvider('omniroute',{baseUrl,apiKey:key,api:'openai-completions',fetchDynamicModels:async()=>{
    const result=catalog();await applyVoiceDefaults(result,store,key,baseUrl);return result.models;
  }},root);
  await registry.refreshRuntimeProviders('online');
  const model=registry.find('omniroute',speaker)!;
  expect(model.voice).toBe('shared_voice');
  const sent:unknown[]=[];
  for(const voice of [undefined,'explicit_voice'])await synthesizeSpeech(model,{text:'Test',format:'mp3',voice},{apiKey:key,signal:AbortSignal.timeout(1500),
    fetch:async(input,init)=>{const req=new Request(input,init);expect(req.url).toBe(`${baseUrl}/audio/speech`);
      sent.push((await req.json()).voice);const bytes=new Uint8Array(417);bytes.set([255,251,144,192]);return new Response(bytes,{headers:{'Content-Type':'audio/mpeg'}});}});
  expect(sent).toEqual(['shared_voice','explicit_voice']);
  const chat=registry.find('omniroute','relay/small')!;
  expect(chat.contextPromotionTarget).toBe('omniroute/relay/large');expect(chat.compactionModel).toBe('omniroute/relay/compact');
  expect(chat.maxContextWindow).toBe(8192);
  const media=registry.find('omniroute',source.id)!;
  expect(media.input).toContain('audio');expect(media.compat?.supportsVideoRead).toBe(true);
  const {convertResponsesInputContent}=await import('@oh-my-pi/pi-ai/providers/openai-shared');
  const parts=convertResponsesInputContent([{type:'audio',data:'QUJD',mimeType:'audio/wav'},{type:'video',videoId:'local_video'}],true,true,false,media.input.includes('audio'),media.compat?.supportsVideoRead);
  expect(parts).toContainEqual({type:'input_audio',audio_url:'data:audio/wav;base64,QUJD'});
  expect(parts).toContainEqual({type:'input_video_reference',execution:'client',video_id:'local_video'});
 }finally{registry.clearSourceRegistrations(root);auth.close();closeModelCache();await rm(root,{recursive:true,force:true});}
});

test('Bun non-private pickers delegate fallback pagination to OMP native searchSelect()',async()=>{
  const labels=Array.from({length:40},(_,i)=>`entry-${i}`);
  let selectCalls=0,inputCalls=0;
  const picked=await pickOperationLabel({
    current:()=>true,signal:new AbortController().signal,notify:()=>{},
    ctx:{ui:{
      select:async(_title:string,options:string[])=>{
        selectCalls++;
        if(selectCalls===1){expect(options).toContain('Search choices…');return 'Search choices…';}
        return options.find(item=>item==='entry-38');
      },
      input:async()=>{inputCalls++;return 'entry-38';},
      notify:()=>{},setStatus:()=>{},
    }} as unknown as ExtensionContext,
  },'Pick entry',labels);
  expect(picked).toBe('entry-38');
  expect(selectCalls).toBe(2);
  expect(inputCalls).toBe(1);

  const cat=mapCatalog({data:[{id:'cx/alpha'},{id:'cx/target-beta'}]},config);
  let modelSelects=0;
  const chosen=await chooseModel({
    mode:'rpc',ui:{
      select:async(_title:string,options:string[])=>{
        modelSelects++;
        if(modelSelects===1){expect(options).toContain('Search models…');return 'Search models…';}
        return options.find(item=>item.startsWith('omniroute/cx/target-beta'));
      },
      input:async()=>'target-beta',
      notify:()=>{},setStatus:()=>{},
    },
  } as unknown as ExtensionContext,cat,undefined,()=>true);
  expect(chosen).toMatchObject({id:'cx/target-beta',speech:false});
});

test('real ModelRegistry preserves v7.1 maxContextWindow, snapcompactShape, premiumMultiplier and compat flags',async()=>{
  const root=await mkdtemp(join(tmpdir(),'omniroute-v71-models-')),auth=await AuthStorage.create(':memory:');
  const settings=Settings.isolated();
  const registry=new ModelRegistry(auth,join(root,'models.yml'),{ignoreLocalModelConfig:true,cacheDbPath:join(root,'models.db'),settings,
    fetch:async()=>{throw new Error('Unexpected registry network');}});
  const astra={id:'cx/gpt-6.3-astra',owned_by:'codex',root:'gpt-6.3-astra',api_format:'responses',supported_endpoints:['responses'],
    context_window:272000,max_context_window:872000,context_length:872000,max_input_tokens:872000,max_output_tokens:128000,
    pricing:{input:2,output:8}};
  const canonical={id:'codex/gpt-6.3-astra',owned_by:'codex',root:astra.root,parent:astra.id,
    context_length:872000,max_input_tokens:872000,max_output_tokens:128000};
  const sonnet={id:'cc/claude-sonnet-5-6',owned_by:'claude',root:'claude-sonnet-5-6',api_format:'messages',supported_endpoints:['messages'],
    pricing:{input:3,output:15}};
  const undeclared={...sonnet,id:'cc/claude-sonnet-5-5',root:'claude-sonnet-5-5'};
  const copilot={id:'gh/gpt-6-luna',owned_by:'github',root:'gpt-6-luna',premium_multiplier:0.33,pricing:{input:1,output:2}};
  const router={id:'openrouter/typesafe/jev-router',owned_by:'openrouter'};
  const mapped=mapCatalog({data:[astra,canonical,sonnet,undeclared,copilot,router]},{...config,codexWebsockets:true},{
    [sonnet.id]:{server_compaction:true,snapcompact_shape:{variant:'8x8u-bw',frameSize:768}},
  },{fresh:true,trustedOverrides:true});
  try{
    registry.registerProvider('omniroute',{baseUrl,apiKey:key,api:'openai-completions',fetchDynamicModels:async()=>mapped.models},root);
    await registry.refreshRuntimeProviders('online');
    const astraModel=registry.find('omniroute',astra.id)!;
    expect(astraModel.maxContextWindow).toBe(872000);
    expect(astraModel.preferWebsockets).toBe(true);
    for(const [enabled,window] of [[false,272000],[true,872000],[false,272000]] as const){
      cfgExtendedContext.override(settings,enabled);
      for(const id of [astra.id,canonical.id]){
        expect(registry.fitContextWindow(registry.find('omniroute',id)!,settings).contextWindow).toBe(window);
      }
    }
    const sonnetModel=registry.find('omniroute',sonnet.id)!;
    expect(sonnetModel.snapcompactShape).toEqual({variant:'8x8u-bw',frameSize:768});
    expect(sonnetModel.compat).toMatchObject({signingEndpoint:true,supportsServerCompaction:true});
    expect(shouldUseAnthropicNativeCompaction(sonnetModel)).toBe(true);
    expect(shouldUseAnthropicNativeCompaction({...sonnetModel,remoteCompaction:{enabled:true}})).toBe(false);
    expect(supportsAnthropicCompaction(sonnetModel,'https://rerouted.invalid/v1')).toBe(false);
    const unapproved=registry.find('omniroute',undeclared.id)!;
    expect(unapproved.api).toBe('anthropic-messages');
    expect(unapproved.remoteCompaction).toBeUndefined();
    expect(shouldUseAnthropicNativeCompaction(unapproved)).toBe(false);
    const copilotModel=registry.find('omniroute',copilot.id)!;
    expect(copilotModel.premiumMultiplier).toBe(0.33);
    const routerModel=registry.find('omniroute',router.id)!;
    expect(routerModel.compat).toMatchObject({modelRouter:true});
  }finally{registry.clearSourceRegistrations(root);auth.close();closeModelCache();await rm(root,{recursive:true,force:true});}
});

test('real ModelRegistry preserves sideTurnCache and omitMaxOutputTokens and accepts optionalRules',async()=>{
  const root=await mkdtemp(join(tmpdir(),'omniroute-optional-rules-')),auth=await AuthStorage.create(':memory:');
  const registry=new ModelRegistry(auth,join(root,'models.yml'),{ignoreLocalModelConfig:true,cacheDbPath:join(root,'models.db'),settings:Settings.isolated(),
    fetch:async()=>{throw new Error('Unexpected registry network');}});
  const combo={id:'combo/work',owned_by:'combo'};
  const proxy={id:'ollama/proxy',owned_by:'ollama'};
  const mapped=mapCatalog({data:[combo,proxy]},config,{
    [combo.id]:{side_turn_cache:'never',omit_max_output_tokens:false},
    [proxy.id]:{side_turn_cache:'turn-end',omit_max_output_tokens:true},
  },{fresh:true,trustedOverrides:true});
  try{
    registry.registerProvider('omniroute',{
      baseUrl,apiKey:key,api:'openai-completions',
      rules:{},
      optionalRules:{'future-unrecognized-directive-19-9':true,'side-turn-cache':'turn-end'},
      fetchDynamicModels:async()=>mapped.models,
    },root);
    await registry.refreshRuntimeProviders('online');
    expect(registry.getError()).toBeUndefined();
    const discovery=registry.getProviderDiscoveryState('omniroute');
    expect(discovery?.status).toBe('ok');
    expect(discovery?.error).toBeUndefined();
    const comboModel=registry.find('omniroute',combo.id)!;
    const proxyModel=registry.find('omniroute',proxy.id)!;
    expect(comboModel.id).toBe(combo.id);
    expect(proxyModel.id).toBe(proxy.id);
    expect(comboModel.omitMaxOutputTokens).toBe(false);
    expect(proxyModel.omitMaxOutputTokens).toBe(true);
    expect(comboModel.sideTurnCache).toBe('never');
    expect(proxyModel.sideTurnCache).toBe('turn-end');
  }finally{registry.clearSourceRegistrations(root);auth.close();closeModelCache();await rm(root,{recursive:true,force:true});}
});

test('real ModelRegistry preserves Claude Mythos 5.1/5.2 reviewed tokenizer, signingEndpoint, cache/compaction and reasoning guard',async()=>{
  const root=await mkdtemp(join(tmpdir(),'omniroute-mythos-models-')),auth=await AuthStorage.create(':memory:');
  const registry=new ModelRegistry(auth,join(root,'models.yml'),{ignoreLocalModelConfig:true,cacheDbPath:join(root,'models.db'),settings:Settings.isolated(),
    fetch:async()=>{throw new Error('Unexpected registry network');}});
  const mythos51={id:'cc/claude-mythos-5-1',owned_by:'claude',root:'claude-mythos-5-1',parent:null,
    context_length:1000000,max_output_tokens:128000,capabilities:{tool_calling:true,reasoning:true,file_input:true},
    pricing:{input:10,output:50,cached:0.25,cache_creation:12.5}};
  const mythos52={id:'claude/claude-mythos-5-2',owned_by:'claude',root:'claude-mythos-5-2',parent:'cc/claude-mythos-5-2',
    context_length:1000000,max_output_tokens:128000,capabilities:{tool_calling:true,reasoning:true,file_input:true},
    pricing:{input:8,output:40,cached:0.2,cache_creation:10}};
  const chatLatest={id:'openai/chat-latest',owned_by:'openai',root:'chat-latest',parent:null,
    context_length:128000,pricing:{input:5,output:30}};
  const mapped=mapCatalog({data:[mythos51,mythos52,chatLatest]},config,{
    [mythos51.id]:{prompt_cache:{short:300},server_compaction:true},
    [mythos52.id]:{server_compaction:true},
  },{fresh:true,trustedOverrides:true});
  try{
    registry.registerProvider('omniroute',{baseUrl,apiKey:key,api:'openai-completions',fetchDynamicModels:async()=>mapped.models},root);
    await registry.refreshRuntimeProviders('online');
    const m51=registry.find('omniroute',mythos51.id)!;
    expect(m51.api).toBe('anthropic-messages');
    expect(m51.tokenizer).toBe('claude-v5-sonnet');
    expect(m51.reasoning).toBe(false);
    expect(m51.promptCache).toEqual({short:300});
    expect(m51.compat).toMatchObject({signingEndpoint:true,supportsServerCompaction:true});
    const m52=registry.find('omniroute',mythos52.id)!;
    expect(m52.api).toBe('anthropic-messages');
    expect(m52.tokenizer).toBe('claude-v5-sonnet');
    expect(m52.reasoning).toBe(false);
    expect(m52.compat).toMatchObject({signingEndpoint:true,supportsServerCompaction:true});
    expect(shouldUseAnthropicNativeCompaction(m51)).toBe(true);
    expect(shouldUseAnthropicNativeCompaction(m52)).toBe(true);
    expect(registry.find('omniroute',chatLatest.id)?.tokenizer).toBe('o200k');
  }finally{registry.clearSourceRegistrations(root);auth.close();closeModelCache();await rm(root,{recursive:true,force:true});}
});

test('Codex discovery uses bundled standard windows only inside verified gateway capacity and respects child scope',async()=>{
  const root=await mkdtemp(join(tmpdir(),'omniroute-window-scope-')),auth=await AuthStorage.create(':memory:');
  auth.keys.setRuntime('omniroute',key);
  const settings=Settings.isolated({'task.agentCompactionThresholdOverrides':{reviewer:180000}});
  const registry=new ModelRegistry(auth,join(root,'models.yml'),{ignoreLocalModelConfig:true,cacheDbPath:join(root,'models.db'),
    settings:Settings.isolated(),fetch:async()=>{throw new Error('Unexpected registry network');}});
  const rows=[['gpt-6.3-astra',272000],['gpt-6.2-astra',272000],['gpt-6.2-sol',500000],['gpt-6.1-sol',500000],
    ['gpt-6.1-terra',500000],['gpt-6-astra',272000],['gpt-5.6-sol',872000]] as const;
  const data=rows.map(([root])=>({id:`codex/${root}`,owned_by:'codex',root,api_format:'responses',
    context_length:872000,max_input_tokens:872000,max_output_tokens:128000}));
  const pi={registerProvider(name:string,cfg:ProviderConfig){registry.registerProvider(name,cfg,root);}} as unknown as ExtensionAPI;
  const registration=await registerOmniRouteProvider(pi,config,async()=>Response.json({data}),{OMNIROUTE_BASE_URL:baseUrl});
  try{
    await registry.refreshRuntimeProviders('online');
    const ctx={cwd:settings.getCwd(),modelRegistry:registry} as unknown as ExtensionContext;
    await withActiveSettings(settings,async()=>{
      const fit=await contextFitter(ctx),child=await contextFitter(ctx,undefined,'reviewer');
      for(const enabled of [false,true,false]){
        cfgExtendedContext.override(settings,enabled);
        for(const [name,standard] of rows){
          const model=registry.find('omniroute',`codex/${name}`)!;
          expect(fit(model).contextWindow).toBe(enabled?872000:standard);
          expect(fit(model).maxTokens).toBe(model.maxTokens);
          expect(child(model).contextWindow).toBe(enabled?872000:standard);
        }
      }
      const astra=registry.find('omniroute','codex/gpt-6.3-astra')!;
      cfgCompactionModelThresholds.override(settings,{'omniroute/codex/gpt-6.3-astra':400000});
      expect(fit(astra).contextWindow).toBe(872000);
      expect(child(astra).contextWindow).toBe(272000);
      expect((await contextFitter(ctx,undefined,'task'))(astra).contextWindow).toBe(872000);
      const reviewer=createSubagentSettings(settings,{'compaction.modelThresholdsEnabled':false});
      await withActiveSettings(reviewer,async()=>{
        const nested={...ctx,agent:{kind:'sub',name:'reviewer',id:'reviewer',depth:1,parentId:'main'}} as ExtensionContext;
        expect((await contextFitter(nested))(astra).contextWindow).toBe(272000);
        expect((await contextFitter(nested,undefined,'task'))(astra).contextWindow).toBe(872000);
        expect((await contextFitter(nested,undefined,'reviewer'))(astra).contextWindow).toBe(272000);
      });
      expect(registry.find('omniroute',astra.id)!.contextWindow).toBe(272000);
    });
  }finally{
    await registration.detach(registry);
    registry.clearSourceRegistrations(root);auth.close();closeModelCache();await rm(root,{recursive:true,force:true});
  }
});

test('models.yml cannot lift the authenticated output ceiling on actual native provider dispatch',async()=>{
  const root=await mkdtemp(join(tmpdir(),'omniroute-native-override-')),auth=await AuthStorage.create(':memory:');
  const id='relay/tiered',path=join(root,'models.yml');
  await writeFile(path,JSON.stringify({providers:{omniroute:{modelOverrides:{[id]:{contextWindow:64000,maxTokens:32000}}}}}));
  const registry=new ModelRegistry(auth,path,{settings:Settings.isolated(),cacheDbPath:join(root,'models.db'),
    fetch:async()=>{throw new Error('Unexpected registry network');}});
  const pi={registerProvider(name:string,cfg:ProviderConfig){registry.registerProvider(name,{...cfg,apiKey:key},root);}} as unknown as ExtensionAPI;
  const data=[{id,context_length:64000,max_input_tokens:4096,max_output_tokens:8192}];
  const registration=await registerOmniRouteProvider(pi,config,async()=>Response.json({data}),{OMNIROUTE_BASE_URL:baseUrl,OMNIROUTE_API_KEY:key});
  try{
    await registry.refreshRuntimeProviders('online');
    const model=registry.find('omniroute',id)!;
    expect(model.contextWindow).toBe(64000);
    const caps:number[]=[];
    for(const apiKey of [key,`${key} `]){
      const stream=streamSimple(model,{messages:[{role:'user',content:'Hello',timestamp:1}]},{apiKey,maxTokens:32000,
        signal:AbortSignal.timeout(2500),fetch:async(input,init)=>{
          const body=await new Request(input,init).json() as Record<string,number>;
          caps.push(body.max_tokens??body.max_completion_tokens);
          return Response.json({error:{code:'context_length_exceeded',message:'Input exceeds maximum input tokens'}},{status:400});
        }});
      const result=await stream.result();
      expect(result.stopReason).toBe('error');
      expect(result.errorRequiresCompaction).toBeUndefined();
    }
    expect(caps).toEqual([4096,4096]);
    expect(model.contextWindow).toBe(64000);
  }finally{
    await registration.detach(registry);registry.clearSourceRegistrations(root);auth.close();closeModelCache();
    await rm(root,{recursive:true,force:true});
  }
});

test('a cached Codex roster keeps its tiers during an outage and forgets a revoked maximum on recovery',async()=>{
  const root=await mkdtemp(join(tmpdir(),'omniroute-window-refresh-')),auth=await AuthStorage.create(':memory:');
  const settings=Settings.isolated({extendedContext:true}),id='codex/gpt-6.3-astra';
  const registry=new ModelRegistry(auth,join(root,'models.yml'),{ignoreLocalModelConfig:true,cacheDbPath:join(root,'models.db'),settings,
    fetch:async()=>{throw new Error('Unexpected registry network');}});
  let cap=872000,outages=0;
  const current=()=>registry.fitContextWindow(registry.find('omniroute',id)!,settings);
  try{
    registry.registerProvider('omniroute',{baseUrl,apiKey:key,api:'openai-completions',fetchDynamicModels:async()=>{
      if(!cap){outages++;throw new Error('Offline fixture');}
      return mapCatalog({data:[{id,owned_by:'codex',api_format:'responses',context_length:872000,
        context_window:272000,max_context_window:872000,max_input_tokens:cap,max_output_tokens:128000}]},config).models;
    }},root);
    await registry.refreshRuntimeProviders('online');
    expect(current().contextWindow).toBe(872000);
    cap=0;
    await registry.refreshRuntimeProviders('online');
    expect(outages).toBeGreaterThan(0);
    cfgExtendedContext.override(settings,false);
    expect(current().contextWindow).toBe(272000);
    cfgExtendedContext.override(settings,true);
    expect(current().contextWindow).toBe(872000);
    for(cap of [400000,272000]){
      await registry.refreshRuntimeProviders('online');
      expect(current().contextWindow).toBe(cap);
    }
    expect(registry.contextWindowTiers(current())).toBeUndefined();
  }finally{registry.clearSourceRegistrations(root);auth.close();closeModelCache();await rm(root,{recursive:true,force:true});}
});

test('isThinkingSuffix matches OMP parseThinkingSuffix across full names, abbreviations and rejected values',()=>{
  for(const candidate of ['inherit','off','minimal','low','medium','high','xhigh','max','persistent','auto',
    'inh','of','min','lo','med','hi','xhi','ma','per','m','au','none','bogus','fast','']){
    expect(isThinkingSuffix(candidate)).toBe(parseThinkingSuffix(candidate,MAX_THINKING_SUFFIX_OPTIONS)!==undefined);
  }
});

test('real ModelRegistry long-context pricing tiers match the expected lifecycle cache projection bounds',async()=>{
  const root=await mkdtemp(join(tmpdir(),'omniroute-long-receipt-')),auth=await AuthStorage.create(':memory:');
  const settings=Settings.isolated({extendedContext:false});
  const registry=new ModelRegistry(auth,join(root,'models.yml'),{ignoreLocalModelConfig:true,cacheDbPath:join(root,'models.db'),settings,
    fetch:async()=>{throw new Error('Unexpected registry network');}});
  const catalog=mapCatalog({data:[
    {id:'vendor/long-only',context_length:1000000,max_input_tokens:1000000,max_output_tokens:64000,pricing:{input:2,output:10,long_context:{threshold:200000,input:4,output:15}}},
    {id:'vendor/long-and-max',context_window:500000,max_context_window:1000000,context_length:1000000,max_input_tokens:1000000,max_output_tokens:64000,pricing:{input:2,output:10,long_context:{threshold:200000,input:4,output:15}}},
  ]},config);
  try{
    registry.registerProvider('omniroute',{baseUrl,apiKey:key,api:'openai-completions',fetchDynamicModels:async()=>catalog.models},root);
    await registry.refreshRuntimeProviders('online');
    for(const extendedContext of [false,true]){
      cfgExtendedContext.override(settings,extendedContext);
      await registry.reapplyModelPolicies();
      for(const discovered of catalog.models){
        const row=registry.find('omniroute',discovered.id)!;
        const threshold=discovered.cost?.longContext?.inputThreshold;
        const expectedStandard=threshold!==undefined && threshold<discovered.contextWindow ? threshold : discovered.contextWindow;
        const expectedExtended=discovered.maxContextWindow??(expectedStandard!==discovered.contextWindow ? discovered.contextWindow : undefined);
        expect(row.contextWindow).toBe(extendedContext?expectedExtended!:expectedStandard);
        expect(registry.contextWindowTiers(row)).toEqual({standard:expectedStandard,extended:expectedExtended!});
      }
    }
  }finally{registry.clearSourceRegistrations(root);auth.close();closeModelCache();await rm(root,{recursive:true,force:true});}
});

test('registerOmniRouteProvider declares supports-websockets only when opted in and guards WebSocket media payloads',async()=>{
  const root=await mkdtemp(join(tmpdir(),'omniroute-ws-policy-'));
  const overridesPath=join(root,'overrides.json');
  await writeFile(overridesPath,JSON.stringify({'openai/gpt-5.5':{prefer_websockets:true}}));
  const payload={data:[
    {id:'cx/gpt-6.3-astra',owned_by:'codex',root:'gpt-6.3-astra',api_format:'responses',supported_endpoints:['responses'],pricing:{input:2,output:8}},
    {id:'openai/gpt-5.5',owned_by:'openai',root:'gpt-5.5',api_format:'responses',supported_endpoints:['responses'],pricing:{input:1,output:4}},
  ]};
  const fetchImpl:typeof fetch=async()=>Response.json(payload);
  async function runCase(env:Record<string,string|undefined>,suffix:string){
    const dir=join(root,suffix),auth=await AuthStorage.create(':memory:');
    auth.keys.setRuntime('omniroute',key);
    const registry=new ModelRegistry(auth,join(dir,'models.yml'),{ignoreLocalModelConfig:true,cacheDbPath:join(dir,'models.db'),settings:Settings.isolated(),
      fetch:async()=>{throw new Error('Unexpected registry network');}});
    const registered:ProviderConfig[]=[];
    const pi={registerProvider(name:string,cfg:ProviderConfig){if(name==='omniroute')registered.push(cfg);registry.registerProvider(name,cfg,dir);},
      supportsCatalogRule:(rule:string)=>rule==='supports-websockets'} as unknown as ExtensionAPI;
    const registration=await registerOmniRouteProvider(pi,readConfig(env),fetchImpl,env);
    try{
      await registry.refreshRuntimeProviders('online');
      return {
        rules:registered.find(cfg=>cfg.fetchDynamicModels)?.rules,
        astra:resolveResponsesWebSocketPreference(registry.find('omniroute','cx/gpt-6.3-astra')!),
        gpt:resolveResponsesWebSocketPreference(registry.find('omniroute','openai/gpt-5.5')!),
        astraModel:registry.find('omniroute','cx/gpt-6.3-astra')!,
      };
    }finally{
      await registration.detach(registry);
      registry.clearSourceRegistrations(dir);auth.close();closeModelCache();
    }
  }
  try{
    const baseEnv={OMNIROUTE_BASE_URL:baseUrl};
    const off=await runCase(baseEnv,'off');
    expect(off.rules?.['supports-websockets']).toBeUndefined();
    expect(off.astra).toBe(false);
    expect(off.gpt).toBe(false);

    const envOn=await runCase({...baseEnv,OMNIROUTE_CODEX_WEBSOCKETS:'true'},'env-on');
    expect(envOn.rules?.['supports-websockets']).toBe(true);
    expect(envOn.astra).toBe(true);
    expect(envOn.gpt).toBe(false);

    const overrideOn=await runCase({...baseEnv,OMNIROUTE_OVERRIDES_FILE:overridesPath},'override-on');
    expect(overrideOn.rules?.['supports-websockets']).toBe(true);
    expect(overrideOn.astra).toBe(false);
    expect(overrideOn.gpt).toBe(true);

    // Media guard blocks unverified Responses audio payloads before a WebSocket frame can open or send.
    let sentFrames=0;
    const hook=createOmniRouteStream({
      getSettings:()=>({inspectRequests:false,reportedCost:false,stickySessions:false,bypassCache:false,bypassMemory:false,noLog:false}),
      allowsMedia:()=>false,
    },{
      streamOpenAIResponses:((model, _ctx, opts)=>{
        const out=createAssistantMessageEventStream();
        void (async()=>{
          try{
            await opts?.onPayload?.({model:model.id,input:[{role:'user',content:[{type:'input_audio',data:'AAAA',format:'wav'}]}]},model,opts.signal);
            sentFrames++;
            out.end({role:'assistant',content:[],api:'openai-responses',provider:model.provider,model:model.id,usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},stopReason:'stop',timestamp:Date.now()});
          }catch(error){out.fail(error);}
        })();
        return out;
      }),
      streamAnthropic:()=>{throw new Error('unexpected');},
      streamOpenAICompletions:()=>{throw new Error('unexpected');},
    });
    const stream=hook(envOn.astraModel,{messages:[]},{apiKey:key});
    await expect(stream.result()).rejects.toThrow(/media input requires a fresh verified Responses model/i);
    expect(sentFrames).toBe(0);
  }finally{await rm(root,{recursive:true,force:true});}
});
