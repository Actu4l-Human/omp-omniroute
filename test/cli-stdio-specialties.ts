import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdir,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {AuthStorage} from '@oh-my-pi/pi-ai';

const prefix='/stdio-specialties/v1';
const primary='omniroute';
const speech='omniroute-speech';
const systemone='omniroute-systemone';
const decisions='omniroute-decisions';
const embedId='fixture/semantic-embedding';
const rankId='fixture/semantic-rerank';
const audioId='fixture/duplex';
const jevId='typesafe/jev-latest';
const decisionId='openai/gpt-6-luna';
const embedVector=[0.25,-0.5,0.75];
const transcription='The fixture was transcribed.';
// PCM WAV: a 44-byte mono 8 kHz / 16-bit header and two samples. The last
// sample differs between input and output so an echo cannot satisfy the check.
const wavHeader='524946462800000057415645666d74201000000001000100401f0000803e0000020010006461746104000000';
const audioIn=Buffer.from(`${wavHeader}00001000`,'hex');
const audioOut=Buffer.from(`${wavHeader}00002000`,'hex');
const state={check:'loopback fixture'};
const questions={ready:{type:'noul',instructions:'Is this the fixture?'}};
const callerBearer='stdio-caller-does-not-own-the-key';

function object(value:unknown):Record<string,unknown> {
  assert.ok(value!==null && typeof value==='object' && !Array.isArray(value),'Expected a JSON object');
  return value as Record<string,unknown>;
}
function list(value:unknown):unknown[] {
  assert.ok(Array.isArray(value),'Expected a JSON array');
  return value;
}

const frames=[
  {id:'catalog',path:'/v1/models'},
  {id:'embedding',path:'/v1/embeddings',headers:{authorization:`Bearer ${callerBearer}`},
    body:{model:`${primary}/${embedId}`,input:'loopback embedding text',dimensions:3,encoding_format:'float'}},
  {id:'rerank',path:'/v1/rerank',body:{model:`${primary}/${rankId}`,query:'relevant',
    documents:['irrelevant',{text:'relevant document'}],top_n:1,return_documents:true}},
  {id:'speech',path:'/v1/audio/speech',body:{model:`${speech}/${audioId}`,input:'Fixture audio.',voice:'alloy',response_format:'wav'}},
  {id:'transcription',path:'/v1/audio/transcriptions',body:{model:`${primary}/${audioId}`,
    input_audio:{format:'wav',data:audioIn.toString('base64')},language:'en',response_format:'json'}},
  {id:'systemone',path:'/v1/systemone',body:{model:`${systemone}/${jevId}`,state,questions}},
  {id:'decisions',path:'/alpha/decisions',body:{model:`${decisions}/${decisionId}`,state,questions}},
  // These are local protocol refusals: no inference, fallback, or grant.
  {id:'wrong-kind',path:'/v1/rerank',body:{model:`${primary}/${embedId}`,query:'irrelevant',documents:['irrelevant']}},
  {id:'bad-audio',path:'/v1/audio/transcriptions',body:{model:`${primary}/${audioId}`,input_audio:{format:'wav',data:'!not-base64'}}},
  {id:'upstream-only-decisions',path:'/v1/decisions',body:{model:`${decisions}/${decisionId}`,input:'loopback fixture',
    questions:[{name:'ready',type:'predicate',instructions:'Is this the fixture?'}]}},
  {id:'broker-snapshot',path:'/v1/snapshot'},
] satisfies Record<string,unknown>[];

export function createStdioSpecialtyFixture() {
  const keys=new Map([primary,speech,systemone,decisions].map(provider=>[provider,`fixture-${randomUUID()}`]));
  const requested=new Map<string,number>();
  let failure:unknown;

  function authorized(request:Request,...providers:string[]):boolean {
    // Don't include the received or expected secret when reporting a mismatch.
    return !request.headers.has('x-api-key') &&
      providers.some(provider=>request.headers.get('authorization')===`Bearer ${keys.get(provider)}`);
  }

  async function reply(request:Request,path:string):Promise<Response> {
    if(request.method==='GET' && path==='/models'){
      assert.ok(authorized(request,primary),'Native catalog discovery must use the stored primary credential');
      return Response.json({object:'list',data:[
        {id:embedId,type:'embedding',context_length:8192},
        {id:rankId,type:'rerank'},
        {id:audioId,type:'audio',subtype:'transcription'},
        {id:audioId,type:'audio',subtype:'speech'},
      ]});
    }
    if(request.method==='GET' && path==='/systemone/models'){
      assert.ok(authorized(request,systemone,decisions),'Judgment discovery must use one of the stored judgment credentials');
      return Response.json({object:'list',data:[
        {id:jevId,type:'decisions',api_format:'systemone',owned_by:'typesafe'},
        {id:decisionId,type:'decisions',api_format:'decisions',owned_by:'openai',supported_endpoints:['decisions']},
      ]},{headers:{'X-OmniRoute-Catalog-Status':'complete'}});
    }
    assert.equal(request.method,'POST','Unexpected specialty fixture method');
    requested.set(path,(requested.get(path)??0)+1);
    if(path==='/audio/transcriptions'){
      assert.ok(authorized(request,primary),'Transcription must use the stored primary credential, not the speech credential');
      const form=await request.formData();
      assert.equal(form.get('model'),audioId);
      assert.equal(form.get('response_format'),'json');
      assert.equal(form.get('language'),'en');
      const file=form.get('file');
      assert.ok(file instanceof File,'Native STT must upload decoded audio via multipart');
      assert.equal(file.name,'audio.wav');
      assert.match(file.type,/^audio\/(?:x-)?wav$/);
      assert.deepEqual(Buffer.from(await file.arrayBuffer()),audioIn);
      return Response.json({text:transcription,language:'en',usage:{seconds:0.00025}});
    }
    const payload=object(await request.json());
    switch(path){
      case '/embeddings':
        assert.ok(authorized(request,primary),'Embedding must use the stored primary credential, not the caller bearer');
        assert.deepEqual(payload,{model:embedId,input:'loopback embedding text',dimensions:3,encoding_format:'float'});
        return Response.json({object:'list',model:embedId,data:[{object:'embedding',index:0,embedding:embedVector}],
          usage:{prompt_tokens:4,total_tokens:4}});
      case '/rerank':
        assert.ok(authorized(request,primary),'Rerank must use the stored primary credential');
        assert.deepEqual(payload,{model:rankId,query:'relevant',documents:['irrelevant','relevant document'],top_n:1,return_documents:true});
        return Response.json({model:rankId,results:[{index:1,relevance_score:0.875}],usage:{total_tokens:9,cost:0.002}});
      case '/audio/speech':
        assert.ok(authorized(request,speech),'Speech must use the stored companion credential, not the primary credential');
        assert.deepEqual(payload,{model:audioId,input:'Fixture audio.',voice:'alloy',response_format:'wav'});
        return new Response(audioOut,{headers:{'Content-Type':'audio/wav'}});
      case '/systemone':
        assert.ok(authorized(request,systemone),'System One must use its own stored credential');
        assert.deepEqual(payload,{model:jevId,state,questions});
        return Response.json({model:jevId,answers:{ready:{type:'noul',noul:0.875}},usage:{input_tokens:10,output_tokens:1}});
      case '/decisions':
        assert.ok(authorized(request,decisions),'Decisions must use its own stored credential');
        assert.deepEqual(payload,{model:decisionId,input:'{"check":"loopback fixture"}',
          questions:[{name:'ready',type:'predicate',instructions:'Is this the fixture?'}]});
        return Response.json({model:decisionId,answers:[{name:'ready',type:'predicate',probability:0.625}],
          usage:{input_tokens:11,output_tokens:1}});
      default:
        assert.fail('Unexpected native specialty upstream endpoint');
    }
  }

  return {
    frames,
    async seed(agentDir:string,origin:string):Promise<void> {
      const binding=join(agentDir,'omniroute');
      await mkdir(binding,{mode:0o700});
      await writeFile(join(binding,'gateway.json'),JSON.stringify({baseUrl:origin+prefix}),{mode:0o600,flag:'wx'});
      const storage=await AuthStorage.create(join(agentDir,'agent.db'));
      try {
        for(const [provider,key] of keys)await storage.credentials.set(provider,{type:'api_key',key,source:'login'});
      }finally{storage.close();}
    },
    handle(request:Request,path:string):Promise<Response>|undefined {
      if(path.startsWith(`${prefix}/`))return reply(request,path.slice(prefix.length)).catch(error=>{
        failure??=error;
        return new Response('Invalid specialty fixture request',{status:400});
      });
    },
    assertNoSecrets(stdout:string,stderr:string):void {
      for(const key of keys.values()){
        assert.ok(!stdout.includes(key),'Stdio replies exposed a stored fixture credential');
        assert.ok(!stderr.includes(key),'Stdio diagnostics exposed a stored fixture credential');
      }
    },
    assertReplies(stdout:string,version:string):void {
      if(failure)throw failure;
      const [ready,...lines]=stdout.trim().split(/\r?\n/).map(line=>object(JSON.parse(line)));
      assert.equal(ready.ready,true,'OMP did not send the stdio ready frame');
      assert.equal(ready.version,version.replace(/^omp\//,''));
      const replies=new Map(lines.map(line=>[line.id,line]));
      assert.deepEqual(lines.map(line=>line.id).sort(),frames.map(frame=>frame.id).sort(),'Each request must have one correlated reply');
      function result(id:string,status=200) {
        const reply=replies.get(id)!;
        assert.equal(reply.status,status,`${id} stdio reply: ${JSON.stringify(reply.body)}`);
        return reply;
      }
      const catalog=list(object(result('catalog').body).data).map(row=>object(row));
      for(const [id,kind] of [
        [`${primary}/${embedId}`,'embedding'],[`${primary}/${rankId}`,'rerank'],
        [`${primary}/${audioId}`,'stt'],[`${speech}/${audioId}`,'tts'],
        [`${systemone}/${jevId}`,'judge'],[`${decisions}/${decisionId}`,'judge'],
      ]){
        assert.deepEqual(catalog.filter(row=>row.id===id).map(row=>row.kind),[kind],`Incorrect stdio catalog entry for ${id}`);
      }
      const embedded=object(result('embedding').body);
      assert.deepEqual(embedded.data,[{object:'embedding',index:0,embedding:embedVector}]);
      assert.equal(object(embedded.usage).total_tokens,4);
      const ranked=object(result('rerank').body);
      assert.deepEqual(ranked.results,[{index:1,relevance_score:0.875,document:{text:'relevant document'}}]);
      assert.equal(object(ranked.usage).cost,0.002);
      const synthesized=result('speech');
      assert.equal(synthesized.encoding,'base64');
      assert.equal(synthesized.body,audioOut.toString('base64'));
      const transcribed=object(result('transcription').body);
      assert.equal(transcribed.text,transcription);
      assert.equal(transcribed.language,'en');
      assert.equal(object(transcribed.usage).seconds,0.00025);
      assert.deepEqual(object(result('systemone').body).answers,{ready:{type:'noul',noul:0.875}});
      assert.deepEqual(object(result('decisions').body).answers,{ready:{type:'noul',noul:0.625}});
      result('wrong-kind',404);
      result('bad-audio',400);
      result('upstream-only-decisions',404);
      result('broker-snapshot',404);
      assert.deepEqual([...requested].sort(),[
        ['/audio/speech',1],['/audio/transcriptions',1],['/decisions',1],['/embeddings',1],['/rerank',1],['/systemone',1],
      ],'One exact upstream route per supported request, zero upstream work for rejected requests');
    },
  };
}
