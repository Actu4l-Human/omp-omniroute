import {test,expect} from 'bun:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {AuthStorage,synthesizeSpeech} from '@oh-my-pi/pi-ai';
import {ModelRegistry} from '@oh-my-pi/pi-coding-agent/config/model-registry';
import {Settings} from '@oh-my-pi/pi-coding-agent/config/settings';
import {VERSION} from '@oh-my-pi/pi-utils';
import {closeModelCache} from '@oh-my-pi/pi-catalog/model-cache';
import {promptCacheRefresh} from '@oh-my-pi/pi-catalog/compat/prompt-cache-refresh';
import {shouldUseCompactionV2Streaming} from '@oh-my-pi/pi-agent-core/compaction/compaction-v2-streaming';
import {shouldUseOpenAiRemoteCompaction} from '@oh-my-pi/pi-agent-core/compaction/openai';
import {readConfig,mapCatalog,supportsMultimodalHost} from '../src/catalog.ts';
import {audioCommands} from '../src/audio-tools.ts';
import type {Operation} from '../src/operations.ts';
import {credentialDigest} from '../src/redaction.ts';
import {localStore} from '../src/local-store.ts';
import {applyVoiceDefaults} from '../src/voices.ts';

const baseUrl='https://fixture.invalid/v1',key='fixture-projection-key',speaker='elevenlabs/eleven_multilingual_v2';
const config=readConfig({OMNIROUTE_BASE_URL:baseUrl,OMNIROUTE_MEDIA:'true',OMNIROUTE_MULTIMODAL:'true'});
const source={id:'relay/large',owned_by:'relay',custom:true,api_format:'responses',supported_endpoints:['responses'],context_length:16384,
  input_modalities:['text','image','audio'],capabilities:{tool_calling:true,vision:true,video_read:true}};
const models={data:[{id:speaker,type:'audio',subtype:'speech',owned_by:'elevenlabs'},source,
  {id:'relay/small',context_length:4096},{id:'relay/compact',context_length:2048}]};
const catalog=()=>mapCatalog(models,config,{'relay/small':{max_context_window:8192,context_promotion_target:'omniroute/relay/large',compaction_model:'omniroute/relay/compact'},
  'relay/large':{api:'openai-responses',verified_audio_input:true,verified_video_read:true}},true,{multimodalHost:supportsMultimodalHost(VERSION),fresh:true,trustedOverrides:true});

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
    [override]:{tokenizer:'cl100k'},[v1]:{remote_compaction:'v1'},[v2]:{remote_compaction:'v2'}},true,
    {hostVersion:VERSION,multimodalHost:false,fresh:true,trustedOverrides:true});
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
  if(supportsMultimodalHost(VERSION)){
    expect(media.input).toContain('audio');expect(media.compat?.supportsVideoRead).toBe(true);
    const {convertResponsesInputContent}=await import('@oh-my-pi/pi-ai/providers/openai-shared');
    const parts=convertResponsesInputContent([{type:'audio',data:'QUJD',mimeType:'audio/wav'},{type:'video',videoId:'local_video'}],true,true,false,media.input.includes('audio'),media.compat?.supportsVideoRead);
    expect(parts).toContainEqual({type:'input_audio',audio_url:'data:audio/wav;base64,QUJD'});
    expect(parts).toContainEqual({type:'input_video_reference',execution:'client',video_id:'local_video'});
  }else{expect(media.input).not.toContain('audio');expect(media.compat?.supportsVideoRead).not.toBe(true);}
 }finally{registry.clearSourceRegistrations(root);auth.close();closeModelCache();await rm(root,{recursive:true,force:true});}
});
