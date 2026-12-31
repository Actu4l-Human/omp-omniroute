import {beforeAll,afterAll,test,expect} from 'bun:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {AuthStorage,completeSimple,embed,generateImage,synthesizeSpeech,transcribeAudio,rerank,type Model,type Api,type Effort,type FetchImpl} from '@oh-my-pi/pi-ai';
import {speechModelSupportsFormat} from '@oh-my-pi/pi-ai/speech';
import {sendsImageInputOnWire} from '@oh-my-pi/pi-ai/providers/vision-guard';
import {calculateCost} from '@oh-my-pi/pi-catalog/models';
import {createAgentSession,type AgentSession,type ExtensionAPI,type ProviderConfig} from '@oh-my-pi/pi-coding-agent';
import {ModelRegistry} from '@oh-my-pi/pi-coding-agent/config/model-registry';
import {cfgDisabledProviders} from '@oh-my-pi/pi-coding-agent/config/model-settings';
import {Settings} from '@oh-my-pi/pi-coding-agent/config/settings';
import {cfgExtendedContext} from '@oh-my-pi/pi-coding-agent/session/context-settings';
import {SessionManager} from '@oh-my-pi/pi-coding-agent/session/session-manager';
import {mediaAvailability} from '@oh-my-pi/pi-coding-agent/tools/media/availability';
import {runMediaSpeechAction} from '@oh-my-pi/pi-coding-agent/tools/media/speech';
import {__saveDirsForTests,setAgentDir} from '@oh-my-pi/pi-utils';

import {installOmniRoute} from '../src/install.ts';

const pngBase64='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const leonardoImage='leonardo/lucid-origin',openAIImage='openai/gpt-image-1.5';
const forcedRoutes={
  'type-tts':{type:'audio',subtype:'speech'},'api-tts':{api:'openai-speech'},
  'type-stt':{type:'audio',subtype:'transcription'},'api-stt':{api:'openai-transcriptions'},
  'type-rerank':{type:'rerank'},'api-rerank':{api:'openrouter-rerank'},
  'type-image':{type:'image'},'api-image':{api:'openai-images'},
  'type-embedding':{type:'embedding'},'api-embedding':{api:'openai-embeddings'},
};
const qwenSpeech='qwen-cloud-token-plan/qwen-audio-3.0-tts-plus';
const geminiSpeech='google/gemini-2.5-flash-preview-tts';
const vertexSpeech='vertex/gemini-2.5-pro-preview-tts';
const pollySpeech='aws-polly/neural';
const jadeSpeech='uc/jade';
const customGoogle='google/gemini-3.1-flash-tts';
const customVertex='vertex/gemini-2.5-pro-tts';
const minimaxSpeech='minimax/speech-2.8-hd';
const customMiniMax='minimax/speech-studio';
const hyperbolicSpeech='hyperbolic/melo-tts';
const audioTwin='fixture/duplex';
const transcriptionOnly='asr-node/whisper';
const changingAudio='fixture/rolling';
// One silent PCM16 sample in a mono 24 kHz RIFF/WAVE container.
const wavAudio=new Uint8Array([
  0x52,0x49,0x46,0x46,38,0,0,0,0x57,0x41,0x56,0x45,0x66,0x6d,0x74,0x20,
  16,0,0,0,1,0,1,0,0xc0,0x5d,0,0,0x80,0xbb,0,0,2,0,16,0,
  0x64,0x61,0x74,0x61,2,0,0,0,0,0,
]);
// One MPEG-1 Layer III frame, 128 kbps, 44.1 kHz mono.
const mp3Audio=new Uint8Array(417);
mp3Audio.set([0xff,0xfb,0x90,0xc0]);
const deepseek='ds/deepseek-v4-flash';
const deepseek41='ds/deepseek-flash';
const goFlash='opencode-go/deepseek-flash';
const goFlash41='opencode-go/deepseek-v4.1-flash';
const fixedClaude='tabitoken/claude-opus-5-thinking-high';
const literalClaude='cu/claude-opus-5-thinking-high';
const antigravityHigh='agy/claude-opus-5-5-high',antigravityXhigh='agy/claude-opus-5-5-xhigh';
const addedProviders=[
  ['pipellm','gpt-55'],['matrixorigin','qwen3-32b'],['jiekou','claude-opus-45'],
  ['tokenfactory','deepseek-v3.2'],['tokenplus','qwen3-coder'],['tokenflux','deepseek-v3.2'],
  ['merkium','gpt-4.1-mini'],['gonka-broker','Qwen/Qwen3-235B-A22B-Instruct-2507'],
  ['moark','DeepSeek-V3.2'],['munito','qwen3-32b'],['experiential-labs','gpt-4.1-mini'],
] as const;
const offAlias='no-think/cc/claude-opus-5-5',pinnedAlias='cc/claude-opus-5-5-high';
const fixedRows=[offAlias,pinnedAlias].map(id=>({id,owned_by:'claude',type:'chat',
  capabilities:{reasoning:true,tool_calling:true,effort_tiers:['none','low','high']}}));
const imageBudgetModel='fixture/vision-chat',retryModel='fixture/primary',soloModel='fixture/no-fallback',fallbackModel='fixture/fallback';
const tieredFallback='fixture/tiered-fallback';
const responsesVision='fixture/vision-responses';
const data=[
  {id:'fixture-embedding',type:'embedding',context_length:8192},{id:'fixture-image',type:'image'},
  {id:leonardoImage,type:'image',owned_by:'leonardo'},{id:openAIImage,type:'image',owned_by:'openai'},
  {id:'fixture-tts',type:'audio',subtype:'speech'},{id:'fixture-stt',type:'audio',subtype:'transcription'},{id:'fixture-rerank',type:'rerank'},
  {id:'endpoint-embedding',supported_endpoints:['embeddings']},{id:'endpoint-rerank',supported_endpoints:['rerank']},
  {id:'endpoint-tts',supported_endpoints:['audio-speech']},{id:'endpoint-stt',supported_endpoints:['audio-transcriptions']},
  {id:'ollama-local/phonon',owned_by:'ollama-local',type:'audio',subtype:'speech'},
  {id:'gtts/default',owned_by:'gtts',type:'audio',subtype:'speech'},
  {id:qwenSpeech,owned_by:'qwen-cloud-token-plan',type:'audio',subtype:'speech'},
  {id:geminiSpeech,owned_by:'google',type:'audio',subtype:'speech'},
  {id:vertexSpeech,owned_by:'vertex',type:'audio',subtype:'speech'},
  {id:pollySpeech,owned_by:'aws-polly',type:'audio',subtype:'speech'},
  {id:jadeSpeech,owned_by:'uc',type:'audio',subtype:'speech'},
  ...[customGoogle,customVertex].map(id=>{
    const [owner,name]=id.split('/');
    return {id,owned_by:owner,type:'audio',subtype:'speech',custom:true,
      root:name,name,api_format:'audio-speech',supported_endpoints:['audio-speech']};
  }),
  {id:minimaxSpeech,owned_by:'minimax',type:'audio',subtype:'speech'},
  {id:customMiniMax,owned_by:'minimax',type:'audio',subtype:'speech',custom:true,
    root:'speech-studio',api_format:'audio-speech',supported_endpoints:['audio-speech']},
  {id:hyperbolicSpeech,owned_by:'hyperbolic',type:'audio',subtype:'speech'},
  {id:'tts-ai/kokoro',owned_by:'tts-ai',type:'audio',subtype:'speech',speech_formats:['mp3','opus']},
  {id:'tts-ai/piper',owned_by:'tts-ai',type:'audio',subtype:'speech'},
  {id:audioTwin,type:'audio',subtype:'transcription'},{id:audioTwin,type:'audio',subtype:'speech'},
  ...['transcription','speech'].map(subtype=>({
    id:transcriptionOnly,object:'model',created:1,owned_by:'asr-node',permission:[],root:'whisper',parent:null,
    type:'audio',subtype,supported_endpoints:['audio-transcriptions'],
  })),
  {id:changingAudio,type:'audio',subtype:'speech'},
  ...[deepseek,`${deepseek}-none`,`${deepseek}-max`,deepseek41,`${deepseek41}-none`].map(id=>({
    id,owned_by:'deepseek',type:'chat',capabilities:{reasoning:true,tool_calling:true,effort_tiers:['none','low','high','max']},
  })),
  ...[goFlash,`${goFlash}-high`,goFlash41,`${goFlash41}-max`].map(id=>({
    id,owned_by:'opencode-go',type:'chat',capabilities:{reasoning:true,tool_calling:true,effort_tiers:['low','high','max']},
  })),
  ...[{id:'cache-absent',rates:{}},{id:'cache-zero',rates:{cached:0}}].map(({id,rates})=>({
    id,type:'chat',context_length:400_000,pricing:{input:2,output:8,...rates,long_context:{threshold:200_000,input:4}},
  })),
  ...[{id:fixedClaude,owned_by:'tabitoken'},{id:literalClaude,owned_by:'cursor'},
    {id:antigravityHigh,owned_by:'antigravity'},{id:antigravityXhigh,owned_by:'antigravity'}].map(row=>({
    ...row,type:'chat',capabilities:{reasoning:true,tool_calling:true,effort_tiers:['low','medium','high']},
  })),
  ...addedProviders.map(([owner,root])=>({id:`${owner}/${root}`,root,owned_by:owner,type:'chat',supported_endpoints:['chat'],
    capabilities:{tool_calling:true,reasoning:true,effort_tiers:['none','low','high']}})),
  ...fixedRows,
  {id:imageBudgetModel,type:'chat',input_modalities:['text','image'],capabilities:{tool_calling:true,vision:true}},
  {id:responsesVision,type:'chat',custom:true,api_format:'responses',supported_endpoints:['chat','responses'],
    input_modalities:['text','image'],capabilities:{vision:true}},
  ...[retryModel,soloModel,fallbackModel].map(id=>({id,type:'chat',context_length:16000,max_output_tokens:2048})),
  {id:tieredFallback,type:'chat',context_window:1024,max_context_window:16000,context_length:16000,max_input_tokens:16000,max_output_tokens:512},
  {id:'topaz/topaz-enhance',owned_by:'topaz',type:'image',input_modalities:['image'],output_modalities:['image']},
  {id:'openrouter/recraft/remove-background',owned_by:'openrouter',type:'image',input_modalities:['image'],output_modalities:['image']},
  {id:'untyped-image',supported_endpoints:['images-generations']},
  {id:'restricted-tts',type:'audio',subtype:'speech'},
  ...Object.keys(forcedRoutes).map(id=>({id})),
];
let server:Bun.Server<undefined>,root:string,auth:AuthStorage,registry:ModelRegistry,settings:Settings;
let primary:ProviderConfig;
const requests:{path:string;model:unknown;format?:unknown}[]=[];
const chatRequests:Record<string,unknown>[]=[];
const responsesRequests:Record<string,unknown>[]=[];
const failures:unknown[]=[];
const handlers=new Map<string,Function>();
const commands=new Map<string,{handler:(args:string,ctx:unknown)=>Promise<void>}>();
let catalogGets=0,includeTranscription=false;
let refuseModelOnce:string|undefined;
beforeAll(async()=>{
  root=await mkdtemp(join(tmpdir(),'omp-specialty-'));
  server=Bun.serve({port:0,hostname:'127.0.0.1',fetch:async request=>{
    if(request.headers.get('authorization')!=='Bearer fixture-key')return new Response('Unauthorized',{status:401});
    const path=new URL(request.url).pathname;
    try{
      if(path==='/v1/models'){
        assert.equal(request.method,'GET');
        catalogGets++;
        return Response.json({object:'list',data:includeTranscription?
          [...data,{id:changingAudio,type:'audio',subtype:'transcription'}]:data});
      }
      assert.equal(request.method,'POST');
      if(path==='/v1/audio/transcriptions'){
        const form=await request.formData();
        assert.equal(form.get('response_format'),'json');assert.ok(form.get('file') instanceof Blob);
        requests.push({path,model:form.get('model')});
        return Response.json({text:'hello',noSpeechDetected:false});
      }
      const body:unknown=await request.json();
      assert.ok(body!==null && typeof body==='object' && !Array.isArray(body));
      const payload=body as Record<string,unknown>;
      if(request.headers.get('x-fixture-model-denial')==='1'){
        requests.push({path,model:payload.model});
        return Response.json({error:{type:'permission_error',code:'permission_denied',message:`Model "${payload.model}" is not allowed for this API key`}},{status:403});
      }
      if(path==='/v1/chat/completions'){
        chatRequests.push(payload);
        if(refuseModelOnce!==undefined&&payload.model===refuseModelOnce){
          refuseModelOnce=undefined;
          return Response.json({error:{message:'Temporarily unavailable',type:'server_error',code:'upstream_unavailable'}},
            {status:503,headers:{'x-should-retry':'false'}});
        }
        const chunk={id:'fixture-chat',object:'chat.completion.chunk',model:payload.model,
          choices:[{index:0,delta:{role:'assistant',content:'ok'},finish_reason:'stop'}]};
        return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`,{headers:{'content-type':'text/event-stream'}});
      }
      if(path==='/v1/responses'&&payload.model===responsesVision){
        responsesRequests.push(payload);
        const item={id:'msg_vision',type:'message',role:'assistant',status:'completed',content:[{type:'output_text',text:'ok'}]};
        const events=[{type:'response.output_item.added',output_index:0,item:{...item,content:[]}},
          {type:'response.output_text.delta',item_id:item.id,output_index:0,content_index:0,delta:'ok'},
          {type:'response.output_item.done',output_index:0,item},
          {type:'response.completed',response:{id:'resp_vision',status:'completed',model:payload.model,output:[item],
            usage:{input_tokens:8,output_tokens:2,total_tokens:10}}}];
        return new Response(events.map(event=>`data: ${JSON.stringify(event)}\n\n`).join(''),{headers:{'content-type':'text/event-stream'}});
      }
      if(path==='/v1/audio/speech'){
        assert.equal(payload.input,'hello');
        if(payload.model==='tts-ai/piper')assert.equal(payload.voice,'fixture-voice');
        requests.push({path,model:payload.model,format:payload.response_format});
        // Polly maps WAV to headerless PCM; Jade always returns MPEG. Gemini wraps all non-PCM output as WAV.
        const gemini=payload.model===geminiSpeech || payload.model===vertexSpeech || payload.model===customGoogle || payload.model===customVertex;
        if((payload.model===pollySpeech && (payload.response_format==='wav' || payload.response_format==='pcm')) ||
          (gemini && payload.response_format==='pcm')){
          return new Response(wavAudio.subarray(44),{headers:{'content-type':'audio/pcm'}});
        }
        const wav=gemini || payload.model==='ollama-local/phonon' || payload.model==='restricted-tts';
        return new Response(wav?wavAudio:mp3Audio,{headers:{'content-type':wav?'audio/wav':'audio/mpeg'}});
      }
      requests.push({path,model:payload.model});
      if(path==='/v1/embeddings'){
        assert.equal(payload.input,'test text');assert.equal(payload.encoding_format,'float');
        return Response.json({object:'list',model:payload.model,data:[{object:'embedding',index:0,embedding:[0.0123,-0.0456,0.0789]}],usage:{prompt_tokens:4,total_tokens:4}});
      }
      if(path==='/v1/rerank'){
        assert.equal(payload.query,'q');assert.deepEqual(payload.documents,['a','b']);assert.equal(payload.top_n,1);
        return Response.json({results:[{index:1,relevance_score:0.9,document:{text:'b'}}]});
      }
      assert.equal(path,'/v1/images/generations');
      assert.equal(payload.prompt,'a red cube');assert.equal(payload.n,1);assert.equal(payload.size,'1024x1024');
      return Response.json({created:1731000000,data:[{b64_json:pngBase64}]});
    }catch(error){failures.push(error);return new Response('Malformed specialty request',{status:400});}
  }});
  const env={OMNIROUTE_BASE_URL:`http://127.0.0.1:${server.port}/v1`,OMNIROUTE_API_KEY:'fixture-key',
    OMNIROUTE_VIDEO:'true',OMNIROUTE_TIMEOUT_MS:'2000',OMNIROUTE_OVERRIDES_FILE:join(root,'overrides.json')};
  await Bun.write(env.OMNIROUTE_OVERRIDES_FILE,JSON.stringify({
    ...forcedRoutes,'restricted-tts':{speech_formats:['wav']},
    [imageBudgetModel]:{image_count_budget:20},
    [pollySpeech]:{speech_formats:['wav','mp3']},[jadeSpeech]:{speech_formats:['wav']},
    [customGoogle]:{speech_formats:['mp3','wav']},[customVertex]:{speech_formats:['mp3','wav','pcm']},
  }));
  auth=await AuthStorage.create(':memory:');
  settings=Settings.isolated();
  registry=new ModelRegistry(auth,join(root,'models.yml'),{
    ignoreLocalModelConfig:true,cacheDbPath:join(root,'models.db'),settings,
    fetch:async()=>{throw new Error('Unexpected registry network request');},
  });
  const pi={on:handlers.set.bind(handlers),registerCommand:commands.set.bind(commands),
    registerProvider:(name:string,config:ProviderConfig)=>{
      const installed={...config,...(config.apiKey?{apiKey:'fixture-key'}:{})};
      if(name==='omniroute' && config.fetchDynamicModels)primary=installed;
      registry.registerProvider(name,installed,root);
    }};
  await installOmniRoute(pi as unknown as ExtensionAPI,env,fetch);
  await registry.refreshRuntimeProviders('online');
},10000);
afterAll(async()=>{
  await handlers.get('session_shutdown')?.({type:'session_shutdown'});
  server?.stop(true);registry?.clearSourceRegistrations(root);auth?.close();
  if(root)await rm(root,{recursive:true,force:true});
});

function model(id:string,provider='omniroute'):Model<Api>{
  const found=registry.find(provider,id);
  assert.ok(found,`Missing registry model: ${id}`);
  assert.equal(found.baseUrl,`http://127.0.0.1:${server.port}/v1`);
  return found;
}
const loopbackFetch:FetchImpl=async(input,init)=>{
  const url=new URL(input instanceof Request?input.url:String(input));
  assert.equal(url.origin,`http://127.0.0.1:${server.port}`);
  return fetch(input,{...init,redirect:'error'});
};
function options(target:Model<Api>){
  return {apiKey:registry.resolver(target),signal:AbortSignal.timeout(5000),fetch:loopbackFetch};
}
function expectRequest(model:string,path:string,format?:string){
  expect(failures).toEqual([]);
  expect(requests.filter(request=>request.model===model)).toEqual([{path,model,...(format?{format}:{})}]);
}

for(const [id,requested,wireEffort] of [
  [fixedClaude,'low',undefined],[literalClaude,'low','low'],
  [antigravityHigh,'low','low'],[antigravityXhigh,'low',undefined],
  [`${deepseek}-none`,'high',undefined],[`${deepseek}-max`,'off',undefined],
  [deepseek,'high','high'],[deepseek,'off','none'],
  [deepseek41,'high','high'],[deepseek41,'off','none'],
  [`${deepseek41}-none`,'high',undefined],
  [`${goFlash}-high`,'low',undefined],[`${goFlash41}-max`,'low',undefined],
] as const){
  test(`${id} with thinking ${requested} ${wireEffort?`sends effort ${wireEffort}`:'omits explicit effort on the gateway request'}`,async()=>{
    const target=model(id);
    const start=chatRequests.length;
    const result=await completeSimple(target,{messages:[{role:'user',content:'hello',timestamp:1}]},{
      ...options(target),...(requested==='off'?{disableReasoning:true}:{reasoning:requested as Effort}),
    });
    expect(result.stopReason).toBe('stop');
    const calls=chatRequests.filter((body,index)=>index>=start && body.model===id);
    expect(calls).toHaveLength(1);
    if(wireEffort)expect(calls[0].reasoning_effort).toBe(wireEffort);
    else expect(calls[0]).not.toHaveProperty('reasoning_effort');
    expect(calls[0]).not.toHaveProperty('reasoning');
    expect(calls[0]).not.toHaveProperty('thinking');
    expect(calls[0]).not.toHaveProperty('output_config.effort');
  },10000);
}
test('new OpenAI-compatible lanes keep the entire gateway ID on discovery and Chat dispatch',async()=>{
  for(const [owner,root] of addedProviders){
    const id=`${owner}/${root}`;
    const target=model(id);
    expect(target).toMatchObject({api:'openai-completions',provider:'omniroute',kind:'chat',supportsTools:true});
    if(root==='gpt-55'||root==='claude-opus-45'){
      const isGPT=root==='gpt-55';
      expect(target.identity).toMatchObject(isGPT?{class:'openai',family:'gpt'}:{class:'anthropic',family:'opus'});
      expect(target.identity.revision).toBe(isGPT?'5.5.0':'4.5.0');
    }
    const start=chatRequests.length;
    const result=await completeSimple(target,{messages:[{role:'user',content:'hello',timestamp:1}]},{...options(target),reasoning:'high'});
    expect(result).toMatchObject({stopReason:'stop',model:id,content:[{type:'text',text:'ok'}]});
    expect(chatRequests.slice(start)).toEqual([expect.objectContaining({model:id,reasoning_effort:'high'})]);
  }
},10000);

test('no-think, pinned thinking and explicitly disabled reasoning produce distinct gateway requests',async()=>{
  for(const [id,reasoning,disableReasoning,expectedEffort] of [
    [offAlias,'high',false,undefined],
    [pinnedAlias,'low',false,'high'],
    [pinnedAlias,undefined,true,'high'],
    ['pipellm/gpt-55',undefined,true,'none'],
  ] as const){
    const target=model(id);
    const start=chatRequests.length;
    const result=await completeSimple(target,{messages:[{role:'user',content:'hello',timestamp:1}]},
      {...options(target),reasoning,disableReasoning});
    expect(result).toMatchObject({stopReason:'stop',model:id});
    const sent=chatRequests.slice(start);
    expect(sent).toEqual([expect.objectContaining({model:id})]);
    expect(sent[0].reasoning_effort).toBe(expectedEffort);
    expect(sent[0]).not.toHaveProperty('thinking');
  }
},10000);

async function withCodingSession(id:string,overrides:Record<string,unknown>,run:(session:AgentSession)=>Promise<void>){
  const agentDir=await mkdtemp(join(tmpdir(),'omp-specialty-session-'));
  const restore=__saveDirsForTests();
  setAgentDir(agentDir);
  try{
    const sessionSettings=Settings.isolated({'advisor.enabled':false,'compaction.enabled':false,
      'providers.cacheWarming':'off','prewalk.auto':'off','find.enabled':'off',...overrides});
    const {session,startBackgroundModelDiscovery}=await createAgentSession({cwd:agentDir,agentDir,model:model(id),modelRegistry:registry,
      settings:sessionSettings,sessionManager:SessionManager.inMemory(agentDir),bindProcessState:false,
      restrictToolNames:true,toolNames:[],enableMCP:false,enableLsp:false,enableIrc:false,skipPythonPreflight:true,
      skills:[],promptTemplates:[],noContextFiles:true,systemPrompt:'Fixture assistant.',deadline:Date.now()+5000,
      assertDispatchModel(target){assert.equal(target.baseUrl,`http://127.0.0.1:${server.port}/v1`);},
    });
    try{await run(session);}
    finally {
      try{await startBackgroundModelDiscovery?.();}
      finally{await session.dispose();}
    }
  }finally{restore();await rm(agentDir,{recursive:true,force:true});}
}

for(const useFallback of [false,true]){
  test(`x-should-retry false ${useFallback?'advances to the configured fallback':'ends the turn without replay'} on current OMP`,async()=>{
    const start=chatRequests.length;
    const primary=useFallback?retryModel:soloModel;
    refuseModelOnce=primary;
    try{
      await withCodingSession(primary,{'retry.enabled':true,'retry.maxRetries':1,'retry.baseDelayMs':1,
        'retry.fallbackChains':{'omniroute/*':useFallback?[`omniroute/${fallbackModel}`]:[]}},async session=>{
        await session.prompt('Please answer.');
        await session.waitForIdle();
        const sent=chatRequests.slice(start).map(({model})=>model);
        const answer=session.messages.findLast(message=>message.role==='assistant');
        if(useFallback){
          expect(sent).toEqual([primary,fallbackModel]);
          expect(answer).toMatchObject({stopReason:'stop',model:fallbackModel});
        }else{
          expect(sent).toEqual([primary]);
          expect(answer).toMatchObject({stopReason:'error',errorStatus:503});
        }
      });
    }finally{refuseModelOnce=undefined;}
  },10000);
}

test('OMP retries on the first fallback whose selected context tier fits the conversation',async()=>{
  try{
    for(const extendedContext of [false,true]){
      cfgExtendedContext.override(settings,extendedContext);
      await registry.reapplyModelPolicies();
      const start=chatRequests.length;
      refuseModelOnce=retryModel;
      await withCodingSession(retryModel,{extendedContext,'retry.enabled':true,'retry.maxRetries':1,'retry.baseDelayMs':1,
        'retry.fallbackChains':{'omniroute/*':[`omniroute/${tieredFallback}`,`omniroute/${fallbackModel}`]}},async session=>{
        await session.prompt(' test'.repeat(2400));
        await session.waitForIdle();
        const expected=extendedContext?tieredFallback:fallbackModel;
        expect(chatRequests.slice(start).map(request=>request.model)).toEqual([retryModel,expected]);
        expect(session.getLastAssistantMessage()).toMatchObject({model:expected,stopReason:'stop'});
      });
    }
  }finally{
    refuseModelOnce=undefined;
    cfgExtendedContext.override(settings,false);
    await registry.reapplyModelPolicies();
  }
},10000);

test('a vision-only custom discovery overlay keeps its original Responses image wire',async()=>{
  const target=model(responsesVision);
  expect(target.api).toBe('openai-responses');
  expect(sendsImageInputOnWire(target)).toBe(true);
  const beforeResponses=responsesRequests.length,beforeChat=chatRequests.length;
  const result=await completeSimple(target,{messages:[{role:'user',timestamp:1,content:[
    {type:'text',text:'Describe this pixel'},{type:'image',mimeType:'image/png',data:pngBase64},
  ]}]},options(target));
  expect(result).toMatchObject({model:responsesVision,stopReason:'stop',content:[{type:'text',text:'ok'}]});
  expect(chatRequests.slice(beforeChat)).toEqual([]);
  expect(responsesRequests.slice(beforeResponses)).toEqual([expect.objectContaining({model:responsesVision,input:[
    expect.objectContaining({role:'user',content:[{type:'input_text',text:'Describe this pixel'},
      expect.objectContaining({type:'input_image',image_url:`data:image/png;base64,${pngBase64}`})]}),
  ]})]);
});

for(const exact of [false,true]){
  test(`OMP retains the newest gateway vision images with ${exact?'exact':'default'} eviction`,async()=>{
    const start=chatRequests.length;
    await withCodingSession(imageBudgetModel,exact?{'images.evictionStep':0}:{},async session=>{
      const history=Array.from({length:21},(_,index)=>({role:'user' as const,timestamp:index+1,content:[
        {type:'text' as const,text:`Image ${index+1}`},{type:'image' as const,mimeType:'image/png',data:pngBase64},
      ]}));
      session.agent.replaceMessages(history);
      await session.prompt('Describe the attached images.');
      await session.waitForIdle();
      expect(session.messages.at(-1)).toMatchObject({role:'assistant',stopReason:'stop',model:imageBudgetModel});
      const sent=chatRequests.slice(start);
      expect(sent).toEqual([expect.objectContaining({model:imageBudgetModel})]);
      const messages=sent[0].messages as {role:string;content:string|{type:string;text?:string;image_url?:{url:string}}[]}[];
      const imageTurns=messages.filter(({role,content})=>role==='user'&&Array.isArray(content)&&
        content.some(block=>block.type==='image_url'&&block.image_url?.url.startsWith('data:image/')));
      const dropped=exact?1:5;
      expect(imageTurns.map(({content})=>Array.isArray(content)&&content.find(block=>block.text?.startsWith('Image '))?.text))
        .toEqual(Array.from({length:21-dropped},(_,index)=>`Image ${index+dropped+1}`));
      const stored=session.messages.filter(message=>message.role==='user'&&Array.isArray(message.content)&&
        message.content.some(block=>block.type==='image'));
      expect(stored).toHaveLength(21);
    });
  },10000);
}

for(const [id,prompt,expected] of [
  ['cache-absent',200_000,0.40],['cache-zero',200_000,0.20],
  ['cache-absent',300_000,1.20],['cache-zero',300_000,0.80],
] as const){
  test(`OMP prices ${prompt} prompt tokens including 100k cached for ${id}`,()=>{
    const cost=calculateCost(model(id),{
      input:prompt-100_000,cacheRead:100_000,cacheWrite:0,output:0,totalTokens:prompt,
      cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0},
    });
    expect(cost.total).toBeCloseTo(expected,10);
  });
}
for(const id of ['fixture-embedding','type-embedding','api-embedding','endpoint-embedding']){
  test(`${id} invokes the native embedding transport and returns indexed vectors and usage`,async()=>{
    const target=model(id);
    const result=await embed(target,{input:'test text',encodingFormat:'float'},options(target));
    expectRequest(id,'/v1/embeddings');
    expect(result.embeddings).toEqual([{index:0,embedding:[0.0123,-0.0456,0.0789]}]);
    expect(result.usage.input).toBe(4);expect(result.usage.totalTokens).toBe(4);
  });
}
test('the text-to-image registry excludes image-only enhancement and background removal',()=>{
  expect(registry.find('omniroute','topaz/topaz-enhance')).toBeUndefined();
  expect(registry.find('omniroute','openrouter/recraft/remove-background')).toBeUndefined();
  expect(model('untyped-image').kind).toBe('image');
});
for(const id of ['fixture-image','untyped-image','type-image','api-image']){
  test(`${id} invokes text-to-image HTTP transport and returns PNG data`,async()=>{
    const target=model(id);
    const result=await generateImage(target,{prompt:'a red cube',count:1,imageSize:'1024x1024'},options(target));
    expectRequest(id,'/v1/images/generations');
    expect(result.images).toEqual([{data:pngBase64,mimeType:'image/png'}]);
  });
}
test('native Leonardo image generation lists each reusable reference once',async()=>{
  const target=model(leonardoImage);
  const ref='leonardo:fixture-Generation._1';
  const item={b64_json:pngBase64,omniroute_image_ref:ref};
  const result=await generateImage(target,{prompt:'a red cube',count:2},{...options(target),
    fetch:async()=>Response.json({data:[item,item]}),
  });
  expect(result.images).toEqual(Array.from({length:2},()=>({data:pngBase64,mimeType:'image/png'})));
  expect(result.text?.split('\n')).toHaveLength(1);
  expect(result.text).toContain(`Leonardo image_ref: ${ref} (`);
  expect(result.text).toContain(`/omniroute media edit ${leonardoImage} <output> --image-ref ${ref} -- <prompt>`);
});

for(const [name,id,ref] of [
  ['a non-Leonardo model',openAIImage,'leonardo:fixture-Generation._1'],
  ['a missing Leonardo prefix',leonardoImage,'fixture-Generation._1'],
  ['a reference with spaces',leonardoImage,'leonardo:fixture Generation'],
  ['an oversized reference',leonardoImage,`leonardo:${'r'.repeat(760)}`],
  ['a reference containing the active Bearer key',leonardoImage,'leonardo:prefix.fixture-key.suffix'],
] as const){
  test(`native image generation omits image_ref for ${name}`,async()=>{
    const target=model(id);
    const result=await generateImage(target,{prompt:'a red cube'},{...options(target),apiKey:'fixture-key',
      fetch:async()=>Response.json({data:[{b64_json:pngBase64,omniroute_image_ref:ref}]}),
    });
    expect(result.images).toEqual([{data:pngBase64,mimeType:'image/png'}]);
    expect(result.text).toBeUndefined();
  });
}

test('image edits preserve native input encoding, 404 fallback, credential refresh and inline usage',async()=>{
  const target=model('fixture-image');
  const calls:{path:string;auth:string|null;body:unknown}[]=[];
  const result=await generateImage(target,{prompt:'edit',inputImages:[{data:pngBase64,mimeType:'image/png'}]},{
    signal:AbortSignal.timeout(3000),apiKey:({error})=>error?'refreshed':'initial',
    fetch:async(input,init)=>{
      const request=new Request(input,init);
      expect(request.method).toBe('POST');
      expect(request.redirect).toBe('error');
      calls.push({path:request.url,auth:request.headers.get('authorization'),body:await request.json()});
      if(calls.length===1)return new Response('private challenge',{status:401});
      if(calls.length===2)return new Response('private error',{status:404});
      return Response.json({data:[{b64_json:pngBase64,url:'https://unapproved.invalid/ignored'}],usage:{input_tokens:7,output_tokens:3,cost:0.03}},
        {headers:{'X-OmniRoute-Cost-Status':'known','X-OmniRoute-Response-Cost':'0.045'}});
    },
  });
  expect(calls.map(({path,auth})=>[path,auth])).toEqual([
    [`${target.baseUrl}/images/edits`,'Bearer initial'],
    [`${target.baseUrl}/images/edits`,'Bearer refreshed'],
    [`${target.baseUrl}/images/generations`,'Bearer initial'],
  ]);
  for(const call of calls)expect(call.body).toMatchObject({model:target.id,prompt:'edit',response_format:'b64_json',
    images:[{image_url:`data:image/png;base64,${pngBase64}`}]});
  expect(result.images).toEqual([{data:pngBase64,mimeType:'image/png'}]);
  expect(result.usage).toMatchObject({input:7,output:3,cost:{total:0.045}});
},5000);

test('native image edit retains HTTP 403 and permission guidance without refreshing or falling back',async()=>{
  const target=model('fixture-image');
  const before=requests.length;
  await assert.rejects(generateImage(target,{prompt:'edit',inputImages:[{data:pngBase64,mimeType:'image/png'}]},{
    ...options(target),apiKey:({error})=>error?assert.fail('403 must not trigger credential refresh'):'fixture-key',
    fetch:(input,init)=>{
      const headers=new Headers(init?.headers);headers.set('x-fixture-model-denial','1');
      return loopbackFetch(input,{...init,headers});
    },
  }),error=>{
    assert.ok(error instanceof Error);
    assert.equal((error as Error & {status?:number}).status,403);
    assert.match(error.message,/denied.*HTTP 403.*permissions.*model or combo/i);
    assert.doesNotMatch(String(error)+JSON.stringify(error),/fixture-image|fixture-key|authenticate/i);
    return true;
  });
  expect(requests.slice(before)).toEqual([{path:'/v1/images/edits',model:target.id}]);
});

test('native image generations and edits retain the gateway bill without losing inline results or token usage',async()=>{
  const target=model('fixture-image');
  for(const [edit,status,cost,bodyCost,expected] of [
    [true,'known','0.0312500000',0.02,0.03125],
    [true,'known','0.0000000000',0.02,0],
    [true,'unknown','0.42',0.02,0],
    [true,'known','0.42, 0.51',undefined,0],
    [true,undefined,undefined,0.02,0.02],
    [false,'known','0.0312500000',0.02,0.03125],
    [false,'known','0.0312500000',undefined,0.03125],
    [false,'known','0.0000000000',0.02,0],
    [false,'unknown','0.42',0.02,0],
    [false,'known','0.42, 0.51',0.02,0.02],
    [false,'known','-1',0.02,0.02],
    [false,undefined,'0.42',0.02,0.02],
    [false,undefined,undefined,0.02,0.02],
  ] as const){
    const sent:string[]=[];
    const result=await generateImage(target,{prompt:'edit',...(edit?{inputImages:[{data:pngBase64,mimeType:'image/png'}]}:{})},{
      apiKey:'fixture-key',signal:AbortSignal.timeout(2000),fetch:async(input,init)=>{
        expect(init?.method).toBe('POST');
        sent.push(String(input));
        const headers=new Headers();
        if(status!==undefined)headers.set('X-OmniRoute-Cost-Status',status);
        if(cost!==undefined)headers.set('X-OmniRoute-Response-Cost',cost);
        return Response.json({created:123,data:[{b64_json:pngBase64}],usage:{input_tokens:7,output_tokens:3,cost:bodyCost}},{headers});
      },
    });
    expect(sent).toEqual([`${target.baseUrl}/images/${edit?'edits':'generations'}`]);
    expect(result.images).toEqual([{data:pngBase64,mimeType:'image/png'}]);
    expect(result.usage).toMatchObject({input:7,output:3,totalTokens:10,cost:{total:expected}});
  }
},5000);

test('image batches reject invalid counts before dispatch and excess inline results before delivery',async()=>{
  const target=model('fixture-image');
  const sent:number[]=[];
  const generate=(count:number|undefined,returned:number)=>generateImage(target,{prompt:'batch',count},{
    apiKey:'fixture-key',signal:AbortSignal.timeout(2000),fetch:async(_input,init)=>{
      sent.push(JSON.parse(String(init?.body)).n);
      return Response.json({data:Array.from({length:returned},()=>({b64_json:pngBase64})),usage:{output_tokens:7}});
    },
  });
  await assert.rejects(generate(undefined,2),/more images|count/i);
  await assert.rejects(generate(2,3),/more images|count/i);
  for(const count of [0,1.5,11])await assert.rejects(generate(count,1),/count/i);
  const batch=await generate(10,10);
  expect(batch.images).toHaveLength(10);
  expect(batch.usage.output).toBe(7);
  expect(sent).toEqual([1,2,10]);
},5000);

test('image URL-only replies never reach a secondary destination or expose the selected URL',async()=>{
  const target=model('fixture-image');
  for(const url of [`${target.baseUrl}/private-result`,'https://unapproved.invalid/private-result','data:image/png;base64,private-result']){
    const sent:string[]=[];
    await assert.rejects(generateImage(target,{prompt:'render'},{apiKey:'fixture-key',fetch:async input=>{
      sent.push(String(input));
      return Response.json({data:[{url}]});
    }}),error=>/inline/i.test(String(error)) && !/private-result|fixture-key|unapproved/.test(String(error)));
    expect(sent).toEqual([`${target.baseUrl}/images/generations`]);
  }
});

test('image redirects, advertised oversize and HTTP errors cancel even a stalled body without reflecting it',async()=>{
  const target=model('fixture-image');
  for(const status of [307,503,200]){
    let cancelled=false;
    const error=await generateImage(target,{prompt:'render'},{apiKey:'fixture-key',signal:AbortSignal.timeout(2000),fetch:async()=>{
      const body=new ReadableStream({start(c){c.enqueue(new TextEncoder().encode('private body'));},cancel(){cancelled=true;}});
      return new Response(body,{status,headers:{location:'https://unapproved.invalid/',...(status===200?{'Content-Length':'67108865'}:{})}});
    }}).then(()=>assert.fail('unsafe response accepted'),err=>err);
    expect(cancelled).toBe(true);
    expect(String(error)).toMatch(status===307?/redirect/i:status===503?/503/:/large|limit/i);
    expect(String(error)).not.toMatch(/unapproved|private|fixture-key/);
  }
},5000);

test('image decoding stops on the first excess chunk even when Content-Length claims one byte',async()=>{
  const chunk=new Uint8Array(1024*1024);
  let pulls=0,cancelled=false;
  const request=generateImage(model('fixture-image'),{prompt:'render'},{apiKey:'fixture-key',signal:AbortSignal.timeout(4000),fetch:async()=>
    new Response(new ReadableStream({
      pull(controller){if(++pulls>65)controller.close();else controller.enqueue(chunk);},
      cancel(){cancelled=true;},
    },{highWaterMark:0}),{headers:{'Content-Length':'1'}})});
  await assert.rejects(request,/large|limit/i);
  expect(pulls).toBe(65);
  expect(cancelled).toBe(true);
},5000);

for(const stage of ['before','fetch','body'] as const){
  test(`image cancellation at ${stage} rejects promptly and cleans up a late or stalled body`,async()=>{
    const abort=new AbortController();
    const pending=Promise.withResolvers<void>(),release=Promise.withResolvers<void>(),cancelled=Promise.withResolvers<void>();
    let sends=0;
    if(stage==='before')abort.abort();
    const request=generateImage(model('fixture-image'),{prompt:'render'},{apiKey:'fixture-key',signal:abort.signal,fetch:async()=>{
      sends++;
      if(stage==='fetch'){pending.resolve();await release.promise;}
      return new Response(new ReadableStream({pull(){pending.resolve();},cancel(){cancelled.resolve();}},{highWaterMark:0}));
    }});
    try{
      if(stage!=='before'){await pending.promise;abort.abort();}
      await assert.rejects(request,{name:'AbortError'});
    }finally{release.resolve();}
    if(stage!=='before')await cancelled.promise;
    expect(sends).toBe(stage==='before'?0:1);
  },3000);
}

test('an image credential resolver failure cannot expose provider details',async()=>{
  await assert.rejects(generateImage(model('fixture-image'),{prompt:'render'},{
    apiKey:()=>{throw new Error('private resolver credential');},
    fetch:async()=>assert.fail('credential failed before dispatch'),
  }),error=>/image/i.test(String(error)) && !/private resolver/.test(String(error)));
});

for(const id of ['fixture-tts','type-tts','api-tts','endpoint-tts']){
  test(`${id} posts JSON to /audio/speech and returns the audio bytes`,async()=>{
    const target=model(id);
    const result=await synthesizeSpeech(target,{text:'hello',format:'mp3'},options(target));
    expectRequest(id,'/v1/audio/speech','mp3');
    expect(result.audio).toEqual(mp3Audio);expect(result.mimeType).toBe('audio/mpeg');
  });
}
test('TTS.ai Piper registers only native codecs and keeps the selected voice and gateway ID on the speech wire',async()=>{
  const target=model('tts-ai/piper');
  expect(target.speechFormats).toEqual(['mp3','wav','flac']);
  for(const format of ['pcm','aac','opus'] as const)expect(speechModelSupportsFormat(target,format)).toBe(false);
  const result=await synthesizeSpeech(target,{text:'hello',format:'mp3',voice:'fixture-voice'},options(target));
  expectRequest(target.id,'/v1/audio/speech','mp3');
  expect(result.audio).toEqual(mp3Audio);
});
for(const [id,formats,requested,codec,prefix=''] of [
  [pollySpeech,['mp3'],'wav','mp3','[R22] '],
  [jadeSpeech,['mp3'],'wav','mp3','[R22] '],
  [customGoogle,['wav'],'mp3','wav','[R22] '],
  [customVertex,['wav','pcm'],'mp3','wav','[R22] '],
  ['ollama-local/phonon',['wav','pcm'],'mp3','wav'],
  ['gtts/default',['mp3'],'wav','mp3'],
  [qwenSpeech,['mp3'],'wav','mp3'],
  [geminiSpeech,['wav','pcm'],'mp3','wav'],
  [vertexSpeech,['wav','pcm'],'mp3','wav'],
  [minimaxSpeech,['mp3'],'wav','mp3'],
  [customMiniMax,['mp3'],'wav','mp3'],
  [hyperbolicSpeech,['mp3'],'wav','mp3'],
  ['tts-ai/kokoro',['mp3'],'wav','mp3'],
  ['restricted-tts',['wav'],'mp3','wav'],
] as const){
  test(`${prefix}OMP rebuilds ${id} speech formats and writes ${codec} instead of unsupported ${requested}`,async()=>{
    const target=model(id);
    const settings=Settings.isolated({modelRoles:{speech:`omniroute/${id}`},'retry.fallbackChains':{speech:[]}});
    const stem=id.replaceAll('/','-');
    const expected=codec==='wav'?wavAudio:mp3Audio;
    const result=await runMediaSpeechAction('speak',{text:'hello',output_path:`${stem}.${requested}`},
      mediaAvailability(settings,registry,target,[]),'fixture-speech',
      {sessionManager:SessionManager.inMemory(root),modelRegistry:registry,model:target,settings,fetch:loopbackFetch},
      AbortSignal.timeout(5000));
    expect(result.details.files[0]).toMatchObject({size:expected.length});
    expectRequest(id,'/v1/audio/speech',codec);
    expect(target.speechFormats).toEqual(formats);
    expect(speechModelSupportsFormat(target,requested)).toBe(false);
    expect(speechModelSupportsFormat(target,codec)).toBe(true);
    expect(await Bun.file(join(root,`${stem}.${codec}`)).bytes()).toEqual(expected);
    expect(await Bun.file(join(root,`${stem}.${requested}`)).exists()).toBe(false);
  },10000);
}
test('[PR19] a synced transcription-only node transcribes without registering a speech companion',async()=>{
  const target=model(transcriptionOnly);
  expect(target.kind).toBe('stt');
  const transcript=await transcribeAudio(target,{
    audio:wavAudio,mimeType:'audio/wav',fileName:'sample.wav',responseFormat:'json',
  },options(target));
  expect(transcript.text).toBe('hello');
  expectRequest(transcriptionOnly,'/v1/audio/transcriptions');
  expect(registry.getAll('tts').filter(row=>row.id===transcriptionOnly)).toEqual([]);
  expect(registry.find('omniroute-speech',transcriptionOnly)).toBeUndefined();
},10000);
test('same-ID speech and transcription twins are individually selectable and keep their gateway ID on both wires',async()=>{
  function twin(kind:'tts'|'stt'){
    const rows=registry.getAll(kind).filter(row=>row.id===audioTwin);
    expect(rows).toHaveLength(1);
    const target=model(audioTwin,rows[0].provider);
    expect(target.kind).toBe(kind);
    return target;
  }
  const speech=twin('tts'),transcription=twin('stt');
  const result=await synthesizeSpeech(speech,{text:'hello',format:'mp3'},options(speech));
  expect(result.audio).toEqual(mp3Audio);
  const transcript=await transcribeAudio(transcription,{
    audio:result.audio,mimeType:result.mimeType,fileName:'twin.mp3',responseFormat:'json',
  },options(transcription));
  expect(transcript.text).toBe('hello');
  expect(requests.filter(request=>request.model===audioTwin)).toEqual([
    {path:'/v1/audio/speech',model:audioTwin,format:'mp3'},
    {path:'/v1/audio/transcriptions',model:audioTwin},
  ]);
},10000);
for(const id of ['fixture-stt','type-stt','api-stt','endpoint-stt']){
  test(`${id} posts multipart to /audio/transcriptions and returns text`,async()=>{
    const target=model(id);
    const result=await transcribeAudio(target,{audio:new Uint8Array([1,2,3]),mimeType:'audio/wav',fileName:'a.wav',responseFormat:'json'},options(target));
    expectRequest(id,'/v1/audio/transcriptions');
    expect(result.text).toBe('hello');
  });
}
for(const id of ['fixture-rerank','type-rerank','api-rerank','endpoint-rerank']){
  test(`${id} posts Cohere-shaped JSON to /rerank and normalizes results`,async()=>{
    const target=model(id);
    const result=await rerank(target,{query:'q',documents:['a','b'],topN:1},options(target));
    expectRequest(id,'/v1/rerank');
    expect(result.results).toEqual([{index:1,relevanceScore:0.9,document:'b'}]);expect(result.model).toBe(id);
  });
}
test('native rerank preserves a denial for the requested model without replaying the request',async()=>{
  const target=model('fixture-rerank');
  const before=requests.length;
  await assert.rejects(rerank(target,{query:'q',documents:['a','b'],topN:1},{
    ...options(target),apiKey:({error})=>error?assert.fail('403 must not trigger credential refresh'):'fixture-key',
    fetch:(input,init)=>{
      const headers=new Headers(init?.headers);headers.set('x-fixture-model-denial','1');
      return loopbackFetch(input,{...init,headers});
    },
  }),{status:403,code:'permission_denied'});
  expect(requests.slice(before)).toEqual([{path:'/v1/rerank',model:target.id}]);
});

for(const change of ['disabled','replaced'])test(`a provider ${change} during the final paid credential lookup receives no queue submission`,async()=>{
  const get=registry.getApiKeyForProvider;
  const source=registry.getProviderWebSearch('omniroute')!;
  let approved=false;
  const notices:string[]=[];
  const ctx={modelRegistry:registry,cwd:root,hasUI:true,mode:'tui',sessionManager:{getSessionId:()=>'video-session'},
    models:{current:()=>undefined},isIdle:()=>true,setInterval,clearTimer:clearInterval,
    ui:{setStatus(){},confirm:async()=>{approved=true;return true;},notify:(message:string)=>notices.push(message)}};
  await handlers.get('session_switch')!({type:'session_switch'},ctx);
  const before=requests.length;
  registry.getApiKeyForProvider=async function(...args){
    const key=await get.call(this,...args);
    if(approved){
      if(change==='disabled')cfgDisabledProviders.set(settings,['omniroute']);
      else registry.registerProvider('omniroute',{webSearch:params=>source(params)},root);
    }
    return key;
  };
  try{
    await commands.get('omniroute')!.handler('media video queue fixture/video a square',ctx);
    expect(approved).toBe(true);
    expect(requests.slice(before)).toEqual([]);
    expect(notices.join(' ')).toMatch(/no request sent/i);
  }finally{
    registry.getApiKeyForProvider=get;
    // A web-only replacement cannot restore the verified discovery/stream registration.
    if(change==='replaced')registry.registerProvider('omniroute',primary,root);
    cfgDisabledProviders.set(settings,[]);
    await handlers.get('session_shutdown')!({type:'session_shutdown'},ctx);
  }
},5000);

test('primary-only picker refresh moves speech into and out of the warm companion without losing either twin',async()=>{
  const ctx={modelRegistry:registry,cwd:root,models:{current:()=>undefined},isIdle:()=>true,hasUI:false,
    sessionManager:SessionManager.inMemory(root),setInterval,clearTimer:clearInterval,
    ui:{notify:(message:string)=>failures.push(message)}};
  await handlers.get('session_start')!({type:'session_start'},ctx);
  const providers=new Set(['omniroute','omniroute-speech']);
  function checkPicker(twins:boolean){
    const available=registry.getAvailableForProviders(providers,'all');
    const routes=(id:string)=>available.filter(row=>row.id===id).map(row=>`${row.provider}:${row.kind}`).sort();
    const pair=['omniroute-speech:tts','omniroute:stt'];
    expect(routes(audioTwin)).toEqual(pair);
    expect(routes(changingAudio)).toEqual(twins?pair:['omniroute:tts']);
    expect(model(audioTwin,'omniroute-speech').kind).toBe('tts');
    expect(model(changingAudio).kind).toBe(twins?'stt':'tts');
    if(!twins)expect(registry.find('omniroute-speech',changingAudio)).toBeUndefined();
  }
  checkPicker(false);
  for(const twins of [true,false]){
    includeTranscription=twins;
    const before=catalogGets,start=requests.length;
    await registry.refreshProvider('omniroute','online',{refreshCommandCredentials:true});
    checkPicker(twins);
    const speech=model(changingAudio,twins?'omniroute-speech':'omniroute');
    const result=await synthesizeSpeech(speech,{text:'hello',format:'mp3'},options(speech));
    expect(result.audio).toEqual(mp3Audio);
    if(twins){
      const transcription=model(changingAudio);
      const transcript=await transcribeAudio(transcription,{
        audio:result.audio,mimeType:result.mimeType,fileName:'rolling.mp3',responseFormat:'json',
      },options(transcription));
      expect(transcript.text).toBe('hello');
    }
    expect(requests.slice(start)).toEqual([
      {path:'/v1/audio/speech',model:changingAudio,format:'mp3'},
      ...(twins?[{path:'/v1/audio/transcriptions',model:changingAudio}]:[]),
    ]);
    expect(catalogGets-before).toBe(1);
    expect(failures).toEqual([]);
  }
},10000);

test('[M2] companion failures preserve primary and cached twins, then clear on recovery or disable',async()=>{
  const speech='omniroute-speech';
  const notices:{message:string;type:string}[]=[],statuses:string[]=[];
  const ctx={modelRegistry:registry,cwd:root,models:{current:()=>undefined},isIdle:()=>true,hasUI:true,
    sessionManager:{getSessionId:()=>'speech-refresh'},setInterval,clearTimer:clearInterval,
    ui:{notify:(message:string,type:string)=>notices.push({message,type}),setStatus:(_id:string,status:string)=>statuses.push(status)}};
  const command=async(name:string)=>{
    notices.length=0;
    await commands.get('omniroute')!.handler(name,ctx);
    return notices.at(-1)!;
  };
  const refresh=registry.refreshDiscoverableProviders,state=registry.getProviderDiscoveryState;
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  let mode='ok',projections=0;
  registry.refreshDiscoverableProviders=async function(ids,strategy){
    if(ids.includes(speech)){
      projections++;
      if(mode==='late'){entered.resolve();await release.promise;throw new Error('late companion failure');}
      if(mode==='thrown')throw new Error('private companion host detail');
      if(mode==='stale' || mode==='shadowed')return;
    }
    return refresh.call(this,ids,strategy);
  };
  registry.getProviderDiscoveryState=function(id){
    const found=state.call(this,id);
    // A configured manager can succeed without invoking the extension's projection.
    if(id===speech && mode==='shadowed')return {provider:speech,status:'ok',stale:false,models:['another-voice']};
    return id===speech && mode==='stale' && found?{...found,stale:true}:found;
  };
  try{
    await handlers.get('session_start')!({type:'session_start'},ctx);
    const cached=model(audioTwin,speech);
    for(const failure of ['shadowed','stale','thrown']){
      mode=failure;
      const before=catalogGets;
      const notice=await command('status refresh');
      expect(notice.type).toBe('warning');
      expect(notice.message).toMatch(/omniroute-speech/);
      expect(notice.message).toMatch(/Connectivity: reachable.*Catalog freshness: unconfirmed/s);
      expect(notice.message).not.toMatch(/private companion|gateway unreachable|credentials rejected/);
      expect(statuses.at(-1)).toMatch(/speech catalog unconfirmed/);
      expect(model(audioTwin).kind).toBe('stt');
      expect(model(audioTwin,speech).kind).toBe('tts');
      expect((await synthesizeSpeech(cached,{text:'hello',format:'mp3'},options(cached))).audio).toEqual(mp3Audio);
      expect((await command('status')).message).toContain(speech);
      expect(catalogGets-before).toBe(1);
    }
    mode='ok';
    expect((await command('status refresh')).type).toBe('info');
    expect(statuses.at(-1)).not.toMatch(/speech catalog unconfirmed/);

    // F5 must publish the changed primary even if the new projection cannot land.
    for(const [failure,twins] of [['thrown',true],['stale',false]] as const){
      mode=failure;
      includeTranscription=twins;
      const before=catalogGets;
      await registry.refreshProvider('omniroute','online',{refreshCommandCredentials:true});
      expect(model(changingAudio).kind).toBe(twins?'stt':'tts');
      expect(model(audioTwin,speech).kind).toBe('tts');
      expect(registry.find(speech,changingAudio)?.kind).toBe(twins?undefined:'tts');
      const notice=await command('status');
      expect(notice.type).toBe('warning');
      expect(notice.message).toMatch(/speech catalog unconfirmed/i);
      expect(notice.message).not.toMatch(/private companion|refresh failed|catalog freshness: stale/i);
      expect(catalogGets-before).toBe(1);

      mode='ok';
      await registry.refreshProvider('omniroute','online',{refreshCommandCredentials:true});
      expect(registry.find(speech,changingAudio)?.kind).toBe(twins?'tts':undefined);
      expect((await command('status')).type).toBe('info');
      expect(catalogGets-before).toBe(2);
    }

    // A newer picker generation must not inherit a delayed failure.
    mode='late';
    const pending=command('status refresh');
    await entered.promise;
    mode='ok';
    await registry.refreshProvider('omniroute','online',{refreshCommandCredentials:true});
    release.resolve();await pending;
    expect((await command('status')).message).not.toContain(speech);

    mode='stale';
    expect((await command('status refresh')).type).toBe('warning');
    const before=projections;
    cfgDisabledProviders.set(settings,[speech]);
    expect((await command('status refresh')).message).not.toContain(speech);
    expect(projections).toBe(before);
  }finally{
    release.resolve();
    registry.refreshDiscoverableProviders=refresh;registry.getProviderDiscoveryState=state;
    includeTranscription=false;
    cfgDisabledProviders.set(settings,[]);
    await handlers.get('session_shutdown')!({type:'session_shutdown'},ctx);
  }
  expect(failures).toEqual([]);
},10000);

test('attached image requests recheck live settings before the initial, refresh and edit fallback POSTs',async()=>{
  const ctx={modelRegistry:registry,cwd:root,models:{current:()=>undefined},isIdle:()=>true,hasUI:false,
    sessionManager:{getSessionId:()=>'image-guard'},setInterval,clearTimer:clearInterval,
    ui:{notify:(message:string)=>failures.push(message)}};
  await handlers.get('session_start')!({type:'session_start'},ctx);
  try{
    const target=model('fixture-image');
    for(const status of [0,401,404]){
      const paths:string[]=[];
      const request=status===404?{prompt:'edit',inputImages:[{data:pngBase64,mimeType:'image/png'}]}:{prompt:'render'};
      const result=generateImage(target,request,{
        signal:AbortSignal.timeout(2000),
        apiKey:async()=>{
          if(!status || paths.length)cfgDisabledProviders.set(settings,['omniroute']);
          return paths.length?'refreshed':'initial';
        },
        fetch:async input=>{
          paths.push(new URL(String(input)).pathname);
          if(status && paths.length===1)return new Response(null,{status});
          return Response.json({data:[{b64_json:pngBase64}]});
        },
      });
      await assert.rejects(result,/no longer active|disabled/i);
      expect(paths).toEqual(status?[status===404?'/v1/images/edits':'/v1/images/generations']:[]);
      cfgDisabledProviders.set(settings,[]);
    }
  }finally{
    cfgDisabledProviders.set(settings,[]);
    await handlers.get('session_shutdown')!({type:'session_shutdown'},ctx);
  }
},10000);
