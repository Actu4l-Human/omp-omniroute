import assert from 'node:assert/strict';
import test from 'node:test';
import type {Model} from '@oh-my-pi/pi-ai';
import type {ExtensionAPI,ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import {mapCatalog,readConfig} from '../src/catalog.ts';
import {chooseModel,inspectLocalModel,inspectedModel,openModelBrowser} from '../src/model-inspector.ts';
import {declaredServiceTiers} from '../src/model-switch.ts';
import {contextEvidence,tierObservation,type ModelTierInspection} from '../src/model-diagnostics.ts';
import type {ModelOverride} from '../src/overrides.ts';

const config=readConfig({OMNIROUTE_BASE_URL:'https://example.invalid'});
const id='cx/gpt-6.2';
const catalog=mapCatalog({data:[{id,api_format:'responses',capabilities:{tool_calling:true}}]},config);
const legacyGemini={id:'gemini/gemini-2.5-flash',owned_by:'gemini',root:'gemini-2.5-flash',parent:null,
  type:'chat',api_format:'chat',supported_endpoints:['chat'],capabilities:{tool_calling:true,structured_output:true}};
const advertisedVideoInput='advertises video input (Chat video_url); not mapped by omniroute';
const registered={...catalog.models[0],id,provider:'omniroute',baseUrl:config.baseUrl,tokenizer:'o200k',
  identity:{class:'openai'},
  promptCache:{short:300,long:3600},remoteCompaction:{enabled:true,api:'openai-responses',v2StreamingEnabled:true,
    endpoint:'https://private.invalid/secret',model:'private-model'}} as Model;

test('contextEvidence clamps outputCap to the active or verified input window for single-tier models too',()=>{
  const single=mapCatalog({data:[{id:'relay/single',context_length:64000,max_output_tokens:32768}]},config);
  const details=single.metadata.get('relay/single')!;
  const narrowed={...single.models[0],provider:'omniroute',baseUrl:config.baseUrl,contextWindow:8192,maxTokens:32768} as Model;
  assert.equal(contextEvidence(details,narrowed).outputCap,8192);
  assert.equal(contextEvidence(details).outputCap,32768);
  const capped=mapCatalog({data:[{id:'relay/capped',context_length:64000,max_input_tokens:4096,max_output_tokens:8192}]},config);
  const widened={...capped.models[0],provider:'omniroute',baseUrl:config.baseUrl,contextWindow:64000,maxTokens:8192} as Model;
  assert.equal(contextEvidence(capped.metadata.get('relay/capped')!,widened).outputCap,4096);
});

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

test('the native snapcompact preference in inspection is not a new remote compaction capability',()=>{
  const target={id,speech:false};
  const model={...registered,remoteCompaction:undefined,snapcompactShape:{variant:'8x8u-bw',frameSize:768}};
  const mapping=inspectedModel(catalog,target,model)?.mapping;
  assert.match(JSON.stringify(mapping),/snapcompactShape.*8x8u-bw.*768/);
  assert.equal(mapping?.remoteCompaction,undefined);
});

test('local inspection does not project a cached, foreign or duplicate host row',()=>{
  const target={id,speech:false};
  const ctx={models:{list:()=>[registered],current:()=>undefined},modelRegistry:{isSelectorSuppressed:()=>false}} as unknown as ExtensionContext;
  const base={baseUrl:config.baseUrl,current:()=>true};
  for(const availability of ['cached','incomplete','unverified'] as const){
    const entry=inspectLocalModel(ctx,catalog,target,{...base,availability,
      latestInspection:()=>assert.fail('degraded catalog cannot confirm recent request evidence')});
    assert.match(entry?.mapping?.hostRow??'',/No confirmed/);
    assert.doesNotMatch(JSON.stringify(entry?.mapping),/configured streaming|o200k/);
  }
  ctx.models.list=()=>[{...registered,contextPromotionTarget:'foreign/private-target',compactionModel:'foreign/private-compactor'}];
  const effective=inspectLocalModel(ctx,catalog,target,{...base,availability:'current'});
  assert.match(JSON.stringify(effective?.mapping),/Different target configured in OMP/);
  assert.doesNotMatch(JSON.stringify(effective?.mapping),/foreign|private-target|private-compactor/);
  for(const rows of [[{...registered,baseUrl:'https://other.invalid'}],[registered,registered]]){
    ctx.models.list=()=>rows;
    const entry=inspectLocalModel(ctx,catalog,target,{...base,availability:'current'});
    assert.match(entry?.mapping?.hostRow??'',/No confirmed/);
    assert.doesNotMatch(JSON.stringify(entry?.mapping),/other\.invalid|o200k/);
  }
});

test('inspection cautions about tool-bearing schema requests on canonical Gemini 1.x and 2.x without rewriting schema evidence',()=>{
  const older={...legacyGemini,id:'gemini/gemini-1.5-pro',root:'gemini-1.5-pro',api_format:undefined,
    supported_endpoints:undefined,capabilities:undefined};
  const cases=[
    {row:legacyGemini,api:'openai-completions',schema:true},
    {row:older,api:'openai-completions',schema:undefined},
    {row:{...older,id:'gemini/Gemini-2',root:'Gemini-2'},api:'openai-completions',schema:undefined},
    {row:{...legacyGemini,api_format:'chat-completions',supported_endpoints:['responses','chat']},
      api:'openai-completions',schema:true},
    ...['messages','anthropic-messages'].map(format=>({
      row:{...legacyGemini,api_format:format,supported_endpoints:['messages'],capabilities:{tool_calling:true,structured_output:false}},
      api:'anthropic-messages',schema:false,
    })),
  ];
  for(const {row,api,schema} of cases){
    const catalog=mapCatalog({data:[row]},config,api==='anthropic-messages'?{[row.id]:{api}}:{});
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
    const catalog=mapCatalog({data:[row]},{...config,requireTools:false},override?{[row.id]:override}:{});
    const mapping=inspectedModel(catalog,{id:row.id,speech:false})?.mapping;
    assert.ok(mapping,`${label} should still be mapped for inspection`);
    assert.equal('structuredOutputCaution' in mapping,false,label);
  }
});

test('inspection reports advertised Chat video input without enabling it or mistaking an override for raw metadata',()=>{
  const id='example/chat-video';
  const row={id,api_format:'chat',input_modalities:['text','image','video']};
  const catalog=mapCatalog({data:[row]},config,{[id]:{input_modalities:['text','image']}});
  const mapping=inspectedModel(catalog,{id,speech:false})?.mapping;
  assert.ok(mapping && 'videoInputEvidence' in mapping);
  assert.equal(mapping.videoInputEvidence,advertisedVideoInput);
  assert.deepEqual(mapping.input,['text','image']);
  assert.equal('videoRead' in mapping,false);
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
    const catalog=mapCatalog({data:[{id,...fields}]},config);
    const mapping=inspectedModel(catalog,{id,speech:false})?.mapping;
    assert.ok(mapping,`${label} should still be mapped for inspection`);
    assert.equal('videoInputEvidence' in mapping,false,label);
    assert.equal('videoRead' in mapping,false,label);
  }
  const rejected=mapCatalog({data:[{id,type:'other',input_modalities:['text','video']}]},config);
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
    const catalog=mapCatalog({data:[row]},{...config,multimodal:true},overrides,{trustedOverrides:true,fresh});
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

test('capability support separates native mappings, gateway-only reports, unsupported and missing evidence',()=>{
  const cases:[string,Record<string,unknown>,Record<string,unknown>,ModelOverride?][]=[
    ['reported support',{id,api_format:'responses',capabilities:{tool_calling:true,vision:true,structured_output:true,reasoning:true,effort_tiers:['low','high']}},{
      tools:{class:'native-mapped',evidence:'reported by gateway'},
      structuredOutput:{class:'gateway-advertised',evidence:'reported yes · route unverified'},
      vision:{class:'native-mapped',evidence:'reported by gateway'},
      reasoning:{class:'native-mapped',evidence:'reported by gateway'}}],
    ['missing evidence',{id:'lab/plain'},{
      tools:{class:'not-reported',evidence:'OMP may still send tools; route unverified'},
      structuredOutput:{class:'not-reported'},vision:{class:'not-reported',evidence:'text only'},reasoning:{class:'not-reported'}}],
    ['reported absence',{id:'lab/none',capabilities:{tool_calling:false,vision:false,structured_output:false,reasoning:false}},{
      tools:{class:'unsupported',evidence:'reported by gateway'},structuredOutput:{class:'unsupported',evidence:'reported no'},
      vision:{class:'unsupported',evidence:'text only · reported by gateway'},reasoning:{class:'unsupported',evidence:'reported no'}}],
    ['overrides',{id:'lab/override',capabilities:{tool_calling:true,reasoning:true,effort_tiers:['high']}},{
      tools:{class:'unsupported',evidence:'override'},vision:{class:'native-mapped',evidence:'override'},
      reasoning:{class:'unsupported',evidence:'override'}},{capabilities:{tool_calling:false,vision:true,reasoning:false}}],
    ['override removes advertised images',{id:'lab/images',input_modalities:['text','image']},{
      vision:{class:'gateway-advertised',evidence:'override removes image input'}},{input_modalities:['text']}],
    ['fixed-off route',{id:'no-think/lab-model',capabilities:{reasoning:true,effort_tiers:['high']}},{
      reasoning:{class:'unsupported',evidence:'fixed off'}}],
  ];
  for(const [label,row,expected,override] of cases){
    const catalog=mapCatalog({data:[row]},{...config,requireTools:false},override?{[row.id as string]:override}:{});
    const mapping=inspectedModel(catalog,{id:row.id as string,speech:false})?.mapping;
    assert.ok(mapping && 'capabilitySupport' in mapping,label);
    for(const [name,verdict] of Object.entries(expected))
      assert.deepEqual((mapping.capabilitySupport as Record<string,unknown>)[name],verdict,`${label}: ${name}`);
    assert.equal('audioInput' in mapping.capabilitySupport,false,label);
    assert.equal('videoRead' in mapping.capabilitySupport,false,label);
  }
  const embedding=mapCatalog({data:[{id:'lab/embed',type:'embedding',capabilities:{tool_calling:true}}]},config);
  assert.equal('capabilitySupport' in (inspectedModel(embedding,{id:'lab/embed',speech:false})?.mapping??{}),false);
});

test('audio and video support require a verifiable direct Responses lane before suggesting an override',()=>{
  const relay='relay/media';
  const media={owned_by:'relay',api_format:'responses',supported_endpoints:['responses'],context_length:8000,
    input_modalities:['text','image','audio','video'],capabilities:{tool_calling:true,video_read:true}};
  const support=(rows:Record<string,unknown>[],target:string,overrides:Record<string,ModelOverride>={},fresh=true)=>{
    const catalog=mapCatalog({data:rows},{...config,multimodal:true},overrides,{trustedOverrides:true,fresh});
    const mapping=inspectedModel(catalog,{id:target,speech:false})?.mapping;
    assert.ok(mapping && 'capabilitySupport' in mapping);
    return mapping.capabilitySupport as Record<string,unknown>;
  };
  const verified={[relay]:{verified_audio_input:true,verified_video_read:true}};
  const unverified=support([{id:relay,...media}],relay);
  assert.deepEqual([unverified.audioInput,unverified.videoRead],[
    {class:'override-required',evidence:'trusted verified_audio_input; host gates apply'},
    {class:'override-required',evidence:'trusted verified_video_read and verified audio'}]);
  const stale=support([{id:relay,...media}],relay,verified,false);
  assert.deepEqual([stale.audioInput,stale.videoRead],[
    {class:'host-gated',evidence:'override set; multimodal or freshness gate unmet'},
    {class:'host-gated',evidence:'override set; multimodal, freshness or audio gate unmet'}]);
  // Without explicit tools the route cannot read video even with an override, so none is suggested.
  const toolless=support([{id:relay,...media,capabilities:{video_read:true}}],relay,{},true);
  assert.deepEqual(toolless.videoRead,{class:'gateway-advertised',evidence:'video_read also needs tools, image and audio input'});
  const active=support([{id:relay,...media}],relay,verified);
  assert.deepEqual([active.audioInput,active.videoRead],[
    {class:'native-mapped',evidence:'verified direct Responses'},
    {class:'native-mapped',evidence:'video_read with frame and audio extraction'}]);
  // Codex direct Responses is now eligible for attested audio/video; codex-app-server, Chat and translated lanes are not.
  const codexActive=support([{...media,id:'cx/gpt-media',owned_by:'codex'}],'cx/gpt-media',
    {'cx/gpt-media':{verified_audio_input:true,verified_video_read:true}});
  assert.deepEqual([codexActive.audioInput,codexActive.videoRead],[
    {class:'native-mapped',evidence:'verified direct Responses'},
    {class:'native-mapped',evidence:'video_read with frame and audio extraction'}]);
  const advertised={class:'gateway-advertised',evidence:'no OMP audio lane on this route'};
  const video={class:'gateway-advertised',evidence:'no OMP video_read lane on this route'};
  for(const [label,row] of [
    ['codex-app-server',{...media,id:'cxa/gpt-media',owned_by:'codex-app-server'}],
    ['chat lane',{...media,id:'relay/chat',api_format:'chat',supported_endpoints:['chat']}],
    ['messages lane',{...media,id:'anthropic/claude-opus-5-6',owned_by:'anthropic',api_format:'messages',supported_endpoints:['messages']}],
  ] as const){
    const result=support([row],row.id,{[row.id]:{verified_audio_input:true,verified_video_read:true}},true);
    assert.deepEqual(result.audioInput,advertised,label);
    assert.deepEqual(result.videoRead,video,label);
  }
});

test('tier observations keep requested, reported and missing evidence apart and never echo unrecognized values',()=>{
  const cases:[ModelTierInspection,string][]=[
    [{requestedModel:id,requestedTier:'priority',servedTier:'default'},'Requested: priority · Reported: default · Mismatch: not confirmed'],
    [{requestedModel:id,requestedTier:'default',servedTier:'priority'},'Requested: default · Reported: priority · Mismatch: not confirmed'],
    [{requestedModel:id,requestedTier:'priority',servedTier:'priority'},'Requested: priority · Reported: priority · not proof of service'],
    [{requestedModel:id,requestedTier:'flex',servedTier:'unknown'},'Requested: flex · Reported: not reported · not confirmed'],
    [{requestedModel:id,requestedTier:'not-requested',servedTier:'default'},'Requested: none · Reported: default'],
    [{requestedModel:id,servedTier:'unknown'},'Requested: unobserved · Reported: not reported'],
    [{requestedModel:id,requestedTier:'other',servedTier:'flex'},'Requested: unrecognized · Reported: flex'],
    [{requestedModel:id,requestedTier:'priority',servedTier:'standard'},'Requested: priority · Reported: standard · not comparable'],
    [{requestedModel:id,requestedTier:'fast',servedTier:'standard'},'Requested: fast · Reported: standard · Mismatch: not confirmed'],
    [{requestedModel:id,requestedTier:'auto',servedTier:'default'},'Requested: auto · Reported: default'],
    [{requestedModel:id,requestedTier:'sk-live-private-token',servedTier:'Bearer private-secret'} as unknown as ModelTierInspection,
      'Requested: unrecognized · Reported: not reported'],
  ];
  for(const [inspection,expected] of cases)assert.equal(tierObservation(inspection),expected);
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

test('model search without live UI can select a filtered model through the injected search fallback',async()=>{
  const ctx={mode:'rpc',ui:{select:()=>assert.fail('must use the injected search fallback')}} as unknown as ExtensionContext;
  const catalog=mapCatalog({data:[{id:'cx/alpha'},{id:'cx/target-beta'}]},{...config,requireTools:false});
  const searchSelect:ExtensionAPI['pi']['searchSelect']=async(_ui,_title,source)=>{
    const {items}=await source.search('target-beta',undefined,new AbortController().signal);
    const match=items.find(item=>item.label.startsWith('omniroute/cx/target-beta · '));
    return match?.value;
  };
  const target=await chooseModel(ctx,catalog,undefined,()=>true,{searchSelect});
  assert.equal(target?.id,'cx/target-beta');
  assert.equal(target.speech,false);
});

test('RPC model search uses only mapped and exact current context evidence',async()=>{
  const id='example/context',fallback='example/fallback';
  const catalog=mapCatalog({data:[{id,context_window:272000,max_context_window:872000,context_length:872000,max_input_tokens:872000},
    {id:fallback}]},{...config,requireTools:false});
  const host=catalog.models.map(model=>({...model,provider:'omniroute',baseUrl:config.baseUrl,contextWindow:model.id===id?64000:1000000,
    maxContextWindow:1000000} as Model));
  let models=host,availability:'current'|'cached'='current';
  const run=async(query:string,expected?:string)=>{
    const ctx={mode:'rpc',models:{list:()=>models,current:()=>undefined},modelRegistry:{isSelectorSuppressed:()=>false},
      ui:{searchSelect:async(_title:string,{search}: {
      search:(query:string,cursor:undefined,signal:AbortSignal)=>Promise<{items:{label:string;description:string;value:number}[]}>;
    })=>{
      const {items}=await search(query,undefined,new AbortController().signal);
      assert.deepEqual(items.map(item=>item.label),expected?[`omniroute/${expected}`]:[]);
      if(expected===id){
        assert.match(items[0].description,/Standard context: 272,000 tokens/);
        assert.match(items[0].description,/Extended context: 872,000 tokens/);
        assert.match(items[0].description,availability==='current'?/Effective input: 64,000 tokens/:/Effective input: Unknown/);
      }
      return items[0]?.value;
    }}} as unknown as ExtensionContext;
    assert.equal((await chooseModel(ctx,catalog,undefined,()=>true,{scope:{baseUrl:config.baseUrl,availability:()=>availability}}))?.id,expected);
  };
  await run('context:0',id);
  await run('context:272k',id);
  await run('context:273k');
  await run('extended:872k',id);
  await run('extended:873k');
  await run('effective:64k',id);
  await run('effective:64001');
  await run(`${fallback} context:unknown`,fallback);
  await run(`${fallback} context:1`);
  await run(`${fallback} effective:1`);
  models=[...host,host[0]];
  await run('effective:1');
  models=[{...host[0],baseUrl:'https://foreign.invalid'},host[1]];
  await run('effective:1');
  models=host;availability='cached';
  await run('effective:0');
  await run('extended:872k',id);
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

test('inspection reports premiumMultiplier, sideTurnCache, omitMaxOutputTokens and parses declared service_tiers',()=>{
  const target={id,speech:false};
  const model={...registered,premiumMultiplier:0.33,sideTurnCache:'turn-end',omitMaxOutputTokens:true} as Model;
  const mapping=inspectedModel(catalog,target,model)?.mapping;
  assert.equal(mapping?.premiumMultiplier,0.33);
  assert.equal(mapping?.sideTurnCache,'turn-end');
  assert.equal(mapping?.omitMaxOutputTokens,true);
  const forged={...registered,sideTurnCache:'invalid',omitMaxOutputTokens:'yes'} as unknown as Model;
  const clean=inspectedModel(catalog,target,forged)?.mapping;
  assert.equal(clean?.sideTurnCache,undefined);
  assert.equal(clean?.omitMaxOutputTokens,undefined);
  const mappedCatalog=mapCatalog({data:[{id,api_format:'responses',capabilities:{tool_calling:true}}]},config,
    {[id]:{side_turn_cache:'never',omit_max_output_tokens:false}},{trustedOverrides:true,fresh:true});
  const mappedOnly=inspectedModel(mappedCatalog,target)?.mapping;
  assert.equal(mappedOnly?.sideTurnCache,'never');
  assert.equal(mappedOnly?.omitMaxOutputTokens,false);
  assert.deepEqual(declaredServiceTiers({service_tiers:[{id:'priority',name:'Fast'}]}),new Set(['priority']));
  assert.deepEqual(declaredServiceTiers({service_tiers:['priority','flex']}),new Set(['priority','flex']));
  assert.equal(declaredServiceTiers({service_tiers:[]}),undefined);
  assert.equal(declaredServiceTiers({}),undefined);
});

test('inspection reports verified Chat Completions video input and omniroute-specific unmapped video guidance',()=>{
  const chatVideoId='gemini/gemini-3.5-flash';
  const raw={id:chatVideoId,owned_by:'gemini',root:'gemini-3.5-flash',input_modalities:['text','image','video'],capabilities:{tool_calling:true,vision:true}};
  const unmapped=mapCatalog({data:[raw]},config);
  const unmappedEntry=inspectedModel(unmapped,{id:chatVideoId,speech:false})?.mapping;
  assert.equal(unmappedEntry?.videoInputEvidence,'advertises video input (Chat video_url); not mapped by omniroute');
  assert.deepEqual(unmappedEntry?.capabilitySupport?.videoInput,{
    class:'override-required',
    evidence:'trusted verified_video_input; host gates apply',
  });
  const mapped=mapCatalog({data:[raw]},{...config,multimodal:true},{[chatVideoId]:{verified_video_input:true}},{trustedOverrides:true,fresh:true});
  const mappedEntry=inspectedModel(mapped,{id:chatVideoId,speech:false})?.mapping;
  assert.equal(mappedEntry?.videoInput,true);
  assert.equal(mappedEntry?.videoInputEvidence,undefined);
  assert.deepEqual(mappedEntry?.capabilitySupport?.videoInput,{
    class:'native-mapped',
    evidence:'verified direct Chat Completions',
  });
});
