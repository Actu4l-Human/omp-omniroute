import {beforeAll,afterAll,test,expect} from 'bun:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {AuthStorage,completeSimple,embed,generateImage,synthesizeSpeech,transcribeAudio,rerank,type Model,type Api,type Effort,type FetchImpl} from '@oh-my-pi/pi-ai';
import {speechModelSupportsFormat} from '@oh-my-pi/pi-ai/speech';
import type {ExtensionAPI,ProviderConfig} from '@oh-my-pi/pi-coding-agent';
import {ModelRegistry} from '@oh-my-pi/pi-coding-agent/config/model-registry';
import {Settings} from '@oh-my-pi/pi-coding-agent/config/settings';
import {SessionManager} from '@oh-my-pi/pi-coding-agent/session/session-manager';
import {ttsTool} from '@oh-my-pi/pi-coding-agent/tools/tts';
import {readConfig} from '../src/catalog.ts';
import {registerOmniRouteProvider} from '../src/registration.ts';

const pngBase64='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const forcedRoutes={
  'type-tts':{type:'audio',subtype:'speech'},'api-tts':{api:'openai-speech'},
  'type-stt':{type:'audio',subtype:'transcription'},'api-stt':{api:'openai-transcriptions'},
  'type-rerank':{type:'rerank'},'api-rerank':{api:'openrouter-rerank'},
  'type-image':{type:'image'},'api-image':{api:'openai-images'},
  'type-embedding':{type:'embedding'},'api-embedding':{api:'openai-embeddings'},
};
const qwenSpeech='qwen-cloud-token-plan/qwen-audio-3.0-tts-plus';
const fixedClaude='tabitoken/claude-opus-5-thinking-high';
const literalClaude='cu/claude-opus-5-thinking-high';
const data=[
  {id:'fixture-embedding',type:'embedding',context_length:8192},{id:'fixture-image',type:'image'},
  {id:'fixture-tts',type:'audio',subtype:'speech'},{id:'fixture-stt',type:'audio',subtype:'transcription'},{id:'fixture-rerank',type:'rerank'},
  {id:'ollama-local/phonon',owned_by:'ollama-local',type:'audio',subtype:'speech'},
  {id:'gtts/default',owned_by:'gtts',type:'audio',subtype:'speech'},
  {id:qwenSpeech,owned_by:'qwen-cloud-token-plan',type:'audio',subtype:'speech'},
  ...[{id:fixedClaude,owned_by:'tabitoken'},{id:literalClaude,owned_by:'cursor'}].map(row=>({
    ...row,type:'chat',capabilities:{reasoning:true,tool_calling:true,effort_tiers:['low','medium','high']},
  })),
  {id:'topaz/topaz-enhance',owned_by:'topaz',type:'image',input_modalities:['image'],output_modalities:['image']},
  {id:'untyped-image',supported_endpoints:['images-generations']},
  {id:'restricted-tts',type:'audio',subtype:'speech'},
  ...Object.keys(forcedRoutes).map(id=>({id})),
];
let server:Bun.Server<undefined>,root:string,auth:AuthStorage,registry:ModelRegistry;
const requests:{path:string;model:unknown;format?:unknown}[]=[];
const chatRequests:Record<string,unknown>[]=[];
const failures:unknown[]=[];
beforeAll(async()=>{
  root=await mkdtemp(join(tmpdir(),'omp-specialty-'));
  server=Bun.serve({port:0,hostname:'127.0.0.1',fetch:async request=>{
    if(request.headers.get('authorization')!=='Bearer fixture-key')return new Response('Unauthorized',{status:401});
    const path=new URL(request.url).pathname;
    try{
      if(path==='/v1/models'){
        assert.equal(request.method,'GET');
        return Response.json({object:'list',data});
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
      if(path==='/v1/chat/completions'){
        chatRequests.push(payload);
        const chunk={id:'fixture-chat',object:'chat.completion.chunk',model:payload.model,
          choices:[{index:0,delta:{role:'assistant',content:'ok'},finish_reason:'stop'}]};
        return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`,{headers:{'content-type':'text/event-stream'}});
      }
      if(path==='/v1/audio/speech'){
        assert.equal(payload.input,'hello');
        requests.push({path,model:payload.model,format:payload.response_format});
        const wav=payload.model!==qwenSpeech && payload.response_format==='wav';
        return new Response(new Uint8Array([1,2,3,4]),{headers:{'content-type':wav?'audio/wav':'audio/mpeg'}});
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
    OMNIROUTE_TIMEOUT_MS:'2000',OMNIROUTE_OVERRIDES_FILE:join(root,'overrides.json')};
  await Bun.write(env.OMNIROUTE_OVERRIDES_FILE,JSON.stringify({...forcedRoutes,'restricted-tts':{speech_formats:['wav']}}));
  auth=await AuthStorage.create(':memory:');
  registry=new ModelRegistry(auth,join(root,'models.yml'),{
    ignoreLocalModelConfig:true,cacheDbPath:join(root,'models.db'),
    fetch:async()=>{throw new Error('Unexpected registry network request');},
  });
  const pi={registerProvider:(name:string,config:ProviderConfig)=>registry.registerProvider(name,{...config,apiKey:'fixture-key'},root)};
  await registerOmniRouteProvider(pi as unknown as ExtensionAPI,readConfig(env),fetch,env);
  await registry.refreshRuntimeProviders('online');
},10000);
afterAll(async()=>{
  server?.stop(true);registry?.clearSourceRegistrations(root);auth?.close();
  if(root)await rm(root,{recursive:true,force:true});
});

function model(id:string):Model<Api>{
  const found=registry.find('omniroute',id);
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

for(const id of [fixedClaude,literalClaude]){
  test(`explicit low effort ${id===fixedClaude?'cannot override the gateway alias':'reaches the literal upstream ID'} ${id}`,async()=>{
    const target=model(id);
    const result=await completeSimple(target,{messages:[{role:'user',content:'hello',timestamp:1}]},{
      ...options(target),reasoning:'low' as Effort,
    });
    expect(result.stopReason).toBe('stop');
    const calls=chatRequests.filter(body=>body.model===id);
    expect(calls).toHaveLength(1);
    if(id===literalClaude)expect(calls[0].reasoning_effort).toBe('low');
    else expect(calls[0]).not.toHaveProperty('reasoning_effort');
    expect(calls[0]).not.toHaveProperty('reasoning.effort');
    expect(calls[0]).not.toHaveProperty('output_config.effort');
  },10000);
}
for(const id of ['fixture-embedding','type-embedding','api-embedding']){
  test(`${id} invokes the native embedding transport and returns indexed vectors and usage`,async()=>{
    const target=model(id);
    const result=await embed(target,{input:'test text',encodingFormat:'float'},options(target));
    expectRequest(id,'/v1/embeddings');
    expect(result.embeddings).toEqual([{index:0,embedding:[0.0123,-0.0456,0.0789]}]);
    expect(result.usage.input).toBe(4);expect(result.usage.totalTokens).toBe(4);
  });
}
test('the text-to-image registry excludes image-only Topaz enhancement',()=>{
  expect(registry.find('omniroute','topaz/topaz-enhance')).toBeUndefined();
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
for(const id of ['fixture-tts','type-tts','api-tts']){
  test(`${id} posts JSON to /audio/speech and returns the audio bytes`,async()=>{
    const target=model(id);
    const result=await synthesizeSpeech(target,{text:'hello',format:'mp3'},options(target));
    expectRequest(id,'/v1/audio/speech','mp3');
    expect([...result.audio]).toEqual([1,2,3,4]);expect(result.mimeType).toBe('audio/mpeg');
  });
}
for(const [id,formats,requested,codec] of [
  ['ollama-local/phonon',['wav','pcm'],'mp3','wav'],
  ['gtts/default',['mp3'],'wav','mp3'],
  [qwenSpeech,['mp3'],'wav','mp3'],
  ['restricted-tts',['wav'],'mp3','wav'],
] as const){
  test(`OMP rebuilds ${id} speech formats and writes ${codec} instead of unsupported ${requested}`,async()=>{
    const target=model(id);
    const settings=Settings.isolated({modelRoles:{speech:`omniroute/${id}`},'retry.fallbackChains':{speech:[]}});
    const stem=id.replaceAll('/','-');
    const result=await ttsTool.execute('tts',{text:'hello',output_path:`${stem}.${requested}`},undefined,{
      sessionManager:SessionManager.inMemory(root),modelRegistry:registry,model:target,settings,
      isIdle:()=>true,hasQueuedMessages:()=>false,abort(){throw new Error('Unexpected session abort');},fetch:loopbackFetch,
    },AbortSignal.timeout(5000));
    expectRequest(id,'/v1/audio/speech',codec);
    expect(target.speechFormats).toEqual(formats);
    expect(speechModelSupportsFormat(target,requested)).toBe(false);
    expect(speechModelSupportsFormat(target,codec)).toBe(true);
    expect(result.details).toMatchObject({backend:'openai-speech',codec,bytes:4});
    expect([...await Bun.file(join(root,`${stem}.${codec}`)).bytes()]).toEqual([1,2,3,4]);
    expect(await Bun.file(join(root,`${stem}.${requested}`)).exists()).toBe(false);
  },10000);
}
for(const id of ['fixture-stt','type-stt','api-stt']){
  test(`${id} posts multipart to /audio/transcriptions and returns text`,async()=>{
    const target=model(id);
    const result=await transcribeAudio(target,{audio:new Uint8Array([1,2,3]),mimeType:'audio/wav',fileName:'a.wav',responseFormat:'json'},options(target));
    expectRequest(id,'/v1/audio/transcriptions');
    expect(result.text).toBe('hello');
  });
}
for(const id of ['fixture-rerank','type-rerank','api-rerank']){
  test(`${id} posts Cohere-shaped JSON to /rerank and normalizes results`,async()=>{
    const target=model(id);
    const result=await rerank(target,{query:'q',documents:['a','b'],topN:1},options(target));
    expectRequest(id,'/v1/rerank');
    expect(result.results).toEqual([{index:1,relevanceScore:0.9,document:'b'}]);expect(result.model).toBe(id);
  });
}
