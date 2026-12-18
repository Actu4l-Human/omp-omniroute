import assert from 'node:assert/strict';
import test from 'node:test';
import type {Model} from '@oh-my-pi/pi-ai';
import type {ExtensionAPI,ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import {mapCatalog,readConfig} from '../src/catalog.ts';
import {chooseModel,inspectedModel,openModelBrowser} from '../src/model-inspector.ts';
import type {ModelOverride} from '../src/overrides.ts';

const config=readConfig({OMNIROUTE_BASE_URL:'https://example.invalid'});
const id='cx/gpt-6.2';
const catalog=mapCatalog({data:[{id,api_format:'responses',capabilities:{tool_calling:true}}]},config,{},true);
const legacyGemini={id:'gemini/gemini-2.5-flash',owned_by:'gemini',root:'gemini-2.5-flash',parent:null,
  type:'chat',api_format:'chat',supported_endpoints:['chat'],capabilities:{tool_calling:true,structured_output:true}};
const advertisedVideoInput='advertises video input (Chat video_url); not sendable from OMP';
const registered={...catalog.models[0],id,provider:'omniroute',baseUrl:config.baseUrl,tokenizer:'o200k',
  promptCache:{short:300,long:3600},remoteCompaction:{enabled:true,api:'openai-responses',v2StreamingEnabled:true,
    endpoint:'https://private.invalid/secret',model:'private-model'}} as Model;

test('text model inspection reports only exact selected host diagnostics without compaction endpoints or model IDs',()=>{
  const target={id,speech:false};
  const mapping=inspectedModel(catalog,target,registered)?.mapping;
  assert.equal(mapping?.tokenizer,'o200k');
  assert.deepEqual(mapping?.promptCache,{shortSeconds:300,longSeconds:3600});
  assert.equal(mapping?.remoteCompaction,'configured streaming (V2)');
  assert.doesNotMatch(JSON.stringify(mapping),/private/);
  for(const model of [{...registered,id:`${id}-other`},{...registered,provider:'openai'},{...registered,api:'openai-completions'}] as Model[]){
    assert.equal(inspectedModel(catalog,target,model)?.mapping?.tokenizer,undefined);
  }
});

test('inspection cautions about tool-bearing schema requests on canonical Gemini 1.x and 2.x without rewriting schema evidence',()=>{
  const older={...legacyGemini,id:'gemini/gemini-1.5-pro',root:'gemini-1.5-pro',api_format:undefined,
    supported_endpoints:undefined,capabilities:undefined};
  const cases=[
    {row:legacyGemini,native:true,api:'openai-completions',schema:true},
    {row:older,native:false,api:'omniroute-chat',schema:undefined},
    {row:{...older,id:'gemini/Gemini-2',root:'Gemini-2'},native:true,api:'openai-completions',schema:undefined},
    {row:{...legacyGemini,api_format:'chat-completions',supported_endpoints:['responses','chat']},
      native:true,api:'openai-completions',schema:true},
    ...['messages','anthropic-messages'].map(format=>({
      row:{...legacyGemini,api_format:format,supported_endpoints:['messages'],capabilities:{tool_calling:true,structured_output:false}},
      native:true,api:'anthropic-messages',schema:false,
    })),
  ];
  for(const {row,native,api,schema} of cases){
    const catalog=mapCatalog({data:[row]},config,api==='anthropic-messages'?{[row.id]:{api}}:{},native);
    const result=inspectedModel(catalog,{id:row.id,speech:false});
    assert.equal(result?.mapping?.api,api);
    assert.equal(result?.details?.structuredOutput,schema);
    assert.ok(result?.mapping && 'structuredOutputCaution' in result.mapping);
    assert.equal(result.mapping.structuredOutputCaution,'structured output may be omitted when tools are present');
  }
});

test('inspection omits the caution when canonical Gemini identity, tool support or the translated chat lane is not established',()=>{
  const cases:[string,Record<string,unknown>,ModelOverride?][]=[
    ['Gemini 3',{id:'gemini/gemini-3-flash',root:'gemini-3-flash'}],
    ['not Gemini 2.x',{id:'gemini/gemini-20',root:'gemini-20'}],
    ['missing root',{root:undefined}],
    ['wrong root',{root:'gemini-2.5-pro'}],
    ['noncanonical owner',{owned_by:'Gemini'}],
    ['alias prefix',{id:'google/gemini-2.5-flash'}],
    ['mirror',{id:'openrouter/google/gemini-2.5-flash',owned_by:'openrouter'}],
    ['combo',{id:'combo/gemini-2.5-flash',owned_by:'combo'}],
    ['nested ID',{id:'gemini/variant/gemini-2.5-flash',root:'variant/gemini-2.5-flash'}],
    ['alias parent',{parent:'google/gemini-2.5-flash'}],
    ['custom',{custom:true}],
    ['dynamic',{dynamic:true}],
    ['unsupported in API',{supported_in_api:false}],
    ['specialty',{type:'embedding'}],
    ['no raw tools',{capabilities:{tool_calling:false,structured_output:true}},{capabilities:{tool_calling:true}}],
    ['no mapped tools',{},{capabilities:{tool_calling:false}}],
    ['Responses-only row',{api_format:'responses',supported_endpoints:['responses']}],
    ['Responses-only endpoints with a chat override',{supported_endpoints:['responses']},{api:'openai-completions'}],
    ['malformed endpoints',{supported_endpoints:'chat'}],
    ['contradictory raw format',{api_format:'responses'},{api:'openai-completions'}],
    ['mapped Responses lane',{},{api:'openai-responses'}],
  ];
  for(const [label,fields,override] of cases){
    const row={...legacyGemini,...fields};
    const catalog=mapCatalog({data:[row]},{...config,requireTools:false},override?{[row.id]:override}:{},true);
    const mapping=inspectedModel(catalog,{id:row.id,speech:false})?.mapping;
    assert.ok(mapping,`${label} should still be mapped for inspection`);
    assert.equal('structuredOutputCaution' in mapping,false,label);
  }
});

test('inspection reports advertised Chat video input without enabling it or mistaking an override for raw metadata',()=>{
  const id='example/chat-video';
  const row={id,api_format:'chat',input_modalities:['text','image','video']};
  for(const native of [true,false]){
    const catalog=mapCatalog({data:[row]},config,{[id]:{input_modalities:['text','image']}},native);
    const mapping=inspectedModel(catalog,{id,speech:false})?.mapping;
    assert.ok(mapping && 'videoInputEvidence' in mapping);
    assert.equal(mapping.videoInputEvidence,advertisedVideoInput);
    assert.deepEqual(mapping.input,['text','image']);
    assert.equal('videoRead' in mapping,false);
  }
});

test('inspection requires an exact advertised video input modality on a mapped chat row',()=>{
  const id='example/model';
  const cases:[string,Record<string,unknown>][]=[
    ['no modality evidence',{}],
    ['text and image only',{input_modalities:['text','image']}],
    ['malformed input list',{input_modalities:'video'}],
    ['not the literal video modality',{input_modalities:['text','Video']}],
    ['output only',{output_modalities:['video']}],
    ['capability only',{capabilities:{video_input:true}}],
    ['embedding',{type:'embedding',input_modalities:['text','video']}],
  ];
  for(const [label,fields] of cases){
    const catalog=mapCatalog({data:[{id,...fields}]},config,{},true);
    const mapping=inspectedModel(catalog,{id,speech:false})?.mapping;
    assert.ok(mapping,`${label} should still be mapped for inspection`);
    assert.equal('videoInputEvidence' in mapping,false,label);
    assert.equal('videoRead' in mapping,false,label);
  }
  const rejected=mapCatalog({data:[{id,type:'other',input_modalities:['text','video']}]},config,{},true);
  const result=inspectedModel(rejected,{id,speech:false});
  assert.deepEqual(result?.reasons,['unsupported-type']);
  assert.equal(result?.mapping,undefined);
});

test('only fresh verified Responses video read supersedes the advertised input warning',()=>{
  const id='relay/one';
  const row={id,owned_by:'relay',custom:true,api_format:'responses',supported_endpoints:['responses'],context_length:8000,
    input_modalities:['text','image','audio','video'],capabilities:{tool_calling:true,video_read:true}};
  const overrides:Record<string,ModelOverride>={[id]:{api:'openai-responses',verified_audio_input:true,verified_video_read:true}};
  for(const fresh of [true,false]){
    const catalog=mapCatalog({data:[row]},{...config,multimodal:true},overrides,true,{trustedOverrides:true,multimodalHost:true,fresh});
    const mapping=inspectedModel(catalog,{id,speech:false})?.mapping;
    assert.ok(mapping);
    assert.equal(mapping.api,'openai-responses');
    assert.deepEqual(mapping.input,fresh?['text','image','audio']:['text','image']);
    if(fresh){
      assert.ok('videoRead' in mapping);
      assert.equal(mapping.videoRead,true);
      assert.equal('videoInputEvidence' in mapping,false);
    }else{
      assert.equal('videoRead' in mapping,false);
      assert.ok('videoInputEvidence' in mapping);
      assert.equal(mapping.videoInputEvidence,advertisedVideoInput);
    }
  }
});

test('fallback picker distinguishes reported structured output from missing and inapplicable metadata',async()=>{
  const catalog=mapCatalog({data:[{id:'example/yes',capabilities:{structured_output:true}},
    {id:'example/no',capabilities:{structured_output:false}},{id:'example/unknown'},
    {id:'example/embedding',type:'embedding',capabilities:{structured_output:true}}]},
  {...config,requireTools:false});
  for(const [filter,wanted,evidence] of [['yes','yes',true],['TRUE','yes',true],['no','no',false],['false','no',false],['unknown','unknown',undefined]] as const){
    let searching=false;
    const ctx={ui:{select:async(_title:string,options:string[])=>{
      if(!searching){searching=true;return 'Search models…';}
      const models=options.filter(option=>option.startsWith('omniroute/'));
      assert.deepEqual(models.map(option=>option.split(' · ')[0]),[`omniroute/example/${wanted}`]);
      assert.ok(models[0].includes(` · structured output: ${wanted} · `));
      return models[0];
    },input:async()=>`structured:${filter}`}} as unknown as ExtensionContext;
    const target=await chooseModel(ctx,catalog,undefined,()=>true);
    assert.ok(target);
    assert.equal(target.id,`example/${wanted}`);
    assert.equal(target.speech,false);
    assert.equal(inspectedModel(catalog,target)?.details?.structuredOutput,evidence);
  }
});

test('manual gateway compaction is distinct from host native compaction configuration',()=>{
  const row=catalog.metadata.get(id)!;
  const metadata=new Map(catalog.metadata).set(id,{...row,remoteCompaction:'v1' as const});
  const mapping=inspectedModel({...catalog,metadata},{id,speech:false})?.mapping;
  assert.ok(mapping && 'manualCompaction' in mapping);
  assert.equal(mapping.manualCompaction,'Manual V1 · /omniroute context compact');
  assert.equal(mapping.remoteCompaction,undefined);
});

test('Node RPC and hosts that decline a custom UI never load TUI or consult native controls',async()=>{
  const ctx={hasUI:true,mode:'rpc',ui:{custom:()=>assert.fail('RPC must not attempt a custom UI')}} as unknown as ExtensionContext;
  const pi=new Proxy({},{get:()=>assert.fail('Unavailable UI must not read OMP controls')}) as ExtensionAPI;
  const health=()=>assert.fail('Unavailable UI must not read model health');
  assert.equal(await openModelBrowser(ctx,pi,catalog,undefined,()=>true,health),false);
  const headless={...ctx,mode:'tui',ui:{custom:async()=>undefined}} as unknown as ExtensionContext;
  assert.equal(await openModelBrowser(headless,pi,catalog,undefined,()=>true,health,undefined,undefined,undefined,{
    latestInspection:()=>assert.fail('Unavailable UI must not read request diagnostics'),
  }),false);
});
