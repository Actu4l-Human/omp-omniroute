import {beforeAll,afterAll,test,expect} from 'bun:test';
import assert from 'node:assert/strict';
import {embed,generateImage,synthesizeSpeech,transcribeAudio,rerank,type Model,type Api} from '@oh-my-pi/pi-ai';
import {readConfig,mapCatalog} from '../src/catalog.ts';

const pngBase64='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
let server:Bun.Server<undefined>;
let embeddingModel:Model<Api>,imageModel:Model<Api>,speechModel:Model<Api>,transcriptionModel:Model<Api>,rerankModel:Model<Api>;
const requests:string[]=[];
const failures:unknown[]=[];
beforeAll(()=>{
  server=Bun.serve({port:0,hostname:'127.0.0.1',fetch:async request=>{
    if(request.headers.get('authorization')!=='Bearer fixture-key')return new Response('Unauthorized',{status:401});
    const path=new URL(request.url).pathname;
    if(!['/v1/embeddings','/v1/images/generations','/v1/audio/speech','/v1/audio/transcriptions','/v1/rerank'].includes(path))return new Response('Not found',{status:404});
    try{
      assert.equal(request.method,'POST');
      if(path==='/v1/audio/transcriptions'){
        const form=await request.formData();
        assert.equal(form.get('model'),'fixture-stt');assert.equal(form.get('response_format'),'json');assert.ok(form.get('file') instanceof Blob);
        requests.push(path);
        return Response.json({text:'hello',noSpeechDetected:false});
      }
      const body:unknown=await request.json();
      assert.ok(body!==null && typeof body==='object' && !Array.isArray(body));
      const payload=body as Record<string,unknown>;
      requests.push(path);
      if(path==='/v1/embeddings'){
        assert.equal(payload.model,'fixture-embedding');assert.equal(payload.input,'test text');assert.equal(payload.encoding_format,'float');
        return Response.json({object:'list',model:'fixture-embedding',data:[{object:'embedding',index:0,embedding:[0.0123,-0.0456,0.0789]}],usage:{prompt_tokens:4,total_tokens:4}});
      }
      if(path==='/v1/audio/speech'){
        assert.equal(payload.model,'fixture-tts');assert.equal(payload.input,'hello');assert.equal(payload.response_format,'mp3');
        return new Response(new Uint8Array([1,2,3,4]),{headers:{'content-type':'audio/mpeg'}});
      }
      if(path==='/v1/rerank'){
        assert.equal(payload.model,'fixture-rerank');assert.equal(payload.query,'q');assert.deepEqual(payload.documents,['a','b']);assert.equal(payload.top_n,1);
        return Response.json({results:[{index:1,relevance_score:0.9,document:{text:'b'}}]});
      }
      assert.equal(payload.model,'fixture-image');assert.equal(payload.prompt,'a red cube');assert.equal(payload.n,1);assert.equal(payload.size,'1024x1024');
      return Response.json({created:1731000000,data:[{b64_json:pngBase64}]});
    }catch(error){failures.push(error);return new Response('Malformed specialty request',{status:400});}
  }});
  const config=readConfig({OMNIROUTE_BASE_URL:`http://127.0.0.1:${server.port}/v1`});
  const catalog=mapCatalog({data:[{id:'fixture-embedding',type:'embedding',context_length:8192},{id:'fixture-image',type:'image'},
    {id:'fixture-tts',type:'audio',subtype:'speech'},{id:'fixture-stt',type:'audio',subtype:'transcription'},{id:'fixture-rerank',type:'rerank'}]},config);
  const materialize=(id:string):Model<Api>=>{
    const mapped=catalog.models.find(model=>model.id===id);assert.ok(mapped);
    return {...mapped,provider:'omniroute',baseUrl:config.baseUrl};
  };
  embeddingModel=materialize('fixture-embedding');imageModel=materialize('fixture-image');
  speechModel=materialize('fixture-tts');transcriptionModel=materialize('fixture-stt');rerankModel=materialize('fixture-rerank');
});
afterAll(()=>{server?.stop(true);});

test('mapped embedding model invokes the native HTTP transport and returns indexed vectors and usage',async()=>{
  const result=await embed(embeddingModel,{input:'test text',encodingFormat:'float'},{apiKey:'fixture-key',signal:AbortSignal.timeout(5000)});
  expect(failures).toEqual([]);expect(requests.filter(path=>path==='/v1/embeddings')).toEqual(['/v1/embeddings']);
  expect(result.embeddings).toEqual([{index:0,embedding:[0.0123,-0.0456,0.0789]}]);
  expect(result.usage.input).toBe(4);expect(result.usage.totalTokens).toBe(4);
});
test('mapped image model invokes text-to-image HTTP transport and returns PNG data',async()=>{
  const result=await generateImage(imageModel,{prompt:'a red cube',count:1,imageSize:'1024x1024'},{apiKey:'fixture-key',signal:AbortSignal.timeout(5000)});
  expect(failures).toEqual([]);expect(requests.filter(path=>path==='/v1/images/generations')).toEqual(['/v1/images/generations']);
  expect(result.images).toEqual([{data:pngBase64,mimeType:'image/png'}]);
});
test('mapped speech model posts JSON to /audio/speech and returns the audio bytes',async()=>{
  const result=await synthesizeSpeech(speechModel,{text:'hello',format:'mp3'},{apiKey:'fixture-key',signal:AbortSignal.timeout(5000)});
  expect(failures).toEqual([]);expect(requests).toContain('/v1/audio/speech');
  expect([...result.audio]).toEqual([1,2,3,4]);expect(result.mimeType).toBe('audio/mpeg');
});
test('mapped transcription model posts multipart to /audio/transcriptions and returns text',async()=>{
  const result=await transcribeAudio(transcriptionModel,{audio:new Uint8Array([1,2,3]),mimeType:'audio/wav',fileName:'a.wav',responseFormat:'json'},{apiKey:'fixture-key',signal:AbortSignal.timeout(5000)});
  expect(failures).toEqual([]);expect(requests).toContain('/v1/audio/transcriptions');
  expect(result.text).toBe('hello');
});
test('mapped rerank model posts Cohere-shaped JSON to /rerank and normalizes results',async()=>{
  const result=await rerank(rerankModel,{query:'q',documents:['a','b'],topN:1},{apiKey:'fixture-key',signal:AbortSignal.timeout(5000)});
  expect(failures).toEqual([]);expect(requests).toContain('/v1/rerank');
  expect(result.results).toEqual([{index:1,relevanceScore:0.9,document:'b'}]);expect(result.model).toBe('fixture-rerank');
});
