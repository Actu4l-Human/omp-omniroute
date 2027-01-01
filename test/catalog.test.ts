import test from 'node:test';
import assert from 'node:assert/strict';
import { readConfig, mapCatalog, fetchCatalog, usesChatControls, type OmniRouteModel } from '../src/catalog.ts';
import {isModelId} from '../src/catalog-row.ts';
import {isReviewedBareCodexRow} from '../src/model-metadata.ts';
import { setImmediate as nextTurn } from 'node:timers/promises';

const env = { OMNIROUTE_BASE_URL: 'https://router.example.com/v1/', OMNIROUTE_API_KEY: 'test-key' };
const config = () => readConfig(env);
function openAICompat({compat,id}:OmniRouteModel) {
  assert.ok(compat && 'supportsReasoningEffort' in compat,id);
  return compat;
}
const chat = (extra = {}) => ({ id: 'vendor/chat', context_length: 32000, max_output_tokens: 4096,
  capabilities: { reasoning: true, tool_calling: true, vision: true, effort_tiers: ['low', 'medium', 'high'] },
  input_modalities: ['text', 'image'], pricing: { input: 2, output: 8, cached: 0.5, cache_creation: 2.5 }, ...extra });

const modelEvidence = {trustedOverrides:true,fresh:true};

test('reviewed OpenAI GPT-6.3 Astra and GPT-5.6 alias keep exact tokenizer and Responses evidence',()=>{
  const astra=chat({id:'openai/gpt-6.3-astra',owned_by:'openai',root:'gpt-6.3-astra',parent:null,
    context_length:1050000,max_input_tokens:922000,max_output_tokens:128000,
    capabilities:{tool_calling:true,reasoning:true,effort_tiers:['low','medium','high','xhigh','max']}});
  const alias={...astra,id:'openai/gpt-5.6',root:'gpt-5.6'};
  const settings={...config(),remoteCompaction:true};
  const route={api:'openai-responses',remote_compaction:'v2'} as const;
  const {models,metadata}=mapCatalog({data:[astra,alias]},settings,{[alias.id]:route},modelEvidence);
  assert.deepEqual(models.map(row=>[row.id,row.api,row.tokenizer]),[
    ['openai/gpt-6.3-astra','openai-completions','o200k'],['openai/gpt-5.6','openai-responses','o200k'],
  ]);
  assert.equal(models[0].contextWindow,922000);
  assert.equal(models[0].maxTokens,128000);
  assert.deepEqual(models[0].thinking,{mode:'effort',efforts:['low','medium','high','xhigh','max']});
  assert.equal(metadata.get(astra.id)?.remoteCompaction,undefined);
  assert.equal(metadata.get(alias.id)?.remoteCompaction,'v2');
  assert.equal(mapCatalog({data:[astra]},settings,{[astra.id]:route},modelEvidence).metadata.get(astra.id)?.remoteCompaction,'v2');
  for(const row of [
    {...astra,id:'openai/gpt-6.4-sol',root:'gpt-6.4-sol',api_format:'responses'},
    {...astra,id:'openrouter/openai/gpt-6.3-astra',owned_by:'openrouter',root:'openai/gpt-6.3-astra'},
    {...astra,root:'gpt-6.2-astra'},
  ]){
    const catalog=mapCatalog({data:[row]},settings,{[row.id]:route},modelEvidence);
    assert.equal(catalog.models[0].tokenizer,undefined,row.id);
    assert.equal(catalog.metadata.get(row.id)?.remoteCompaction,undefined,row.id);
  }
  const contradictory={...astra,supported_endpoints:['chat']};
  assert.equal(mapCatalog({data:[contradictory]},settings,{[astra.id]:route},modelEvidence).metadata.get(astra.id)?.remoteCompaction,undefined);
  const later={...astra,id:'openai/gpt-6.4-sol',root:'gpt-6.4-sol',api_format:'responses'};
  assert.equal(mapCatalog({data:[later]},settings,{},modelEvidence).models[0].api,'openai-responses');
});

test('GitHub Copilot Luna and MAI Code 2 keep declared Responses and limits without inventing reasoning efforts',()=>{
  const rows=['gpt-6-luna','mai-code-2-flash'].map(root=>({id:`gh/${root}`,owned_by:'github',root,parent:null,
    type:'chat',api_format:'responses',supported_endpoints:['responses'],context_length:1050000,max_input_tokens:922000,
    max_output_tokens:128000,capabilities:{tool_calling:true,vision:true,reasoning:true},input_modalities:['text','image']}));
  const catalog=mapCatalog({data:rows},config(),{},modelEvidence);
  assert.deepEqual(catalog.models.map(model=>[model.id,model.api,model.contextWindow,model.maxTokens,model.reasoning,
    model.thinking,model.supportsTools,model.input]),[
    ['gh/gpt-6-luna','openai-responses',922000,128000,true,undefined,true,['text','image']],
    ['gh/mai-code-2-flash','openai-responses',922000,128000,true,undefined,true,['text','image']],
  ]);
  assert.deepEqual(catalog.metadata.get('gh/mai-code-2-flash')?.limits,{
    contextLength:1050000,maxInputTokens:922000,maxOutputTokens:128000,contextWindow:922000,maxTokens:128000,
  });
  const legacy=rows.map(({api_format,supported_endpoints,...row})=>row);
  assert.deepEqual(mapCatalog({data:legacy},config(),{},modelEvidence).models.map(model=>model.api),
    ['openai-completions','openai-completions']);
});

test('a custom gateway overlay cannot attest reviewed native policy or inherit a legacy override',()=>{
  const overlay=chat({id:'cc/claude-opus-4-8',owned_by:'claude',root:'claude-opus-4-8',parent:null,custom:true,
    name:'Merged gateway overlay',api_format:'messages',supported_endpoints:['messages']});
  const catalog=mapCatalog({data:[overlay]},config(),{'cc/cc/claude-opus-4-8':{name:'Not applied'},
    [overlay.id]:{prompt_cache:{short:300}}},modelEvidence);
  assert.deepEqual(catalog.models.map(({id,api,name,tokenizer,promptCache,reasoning})=>[id,api,name,tokenizer,promptCache,reasoning]),[
    ['cc/claude-opus-4-8','anthropic-messages','Merged gateway overlay',undefined,undefined,true],
  ]);
  assert.equal(catalog.metadata.get(overlay.id)?.raw.custom,true);
  assert.deepEqual(catalog.diagnostics.overrides,{matched:1,unmatched:[{id:'cc/cc/claude-opus-4-8'}]});
});

test('renamed Claude catalog rows retain native cache and tokenizer metadata',()=>{
  const rows=[
    chat({id:'anthropic/claude-opus-4-7',owned_by:'anthropic',root:'claude-opus-4-7',parent:null}),
    chat({id:'anthropic/claude-opus-4-8',owned_by:'anthropic',root:'claude-opus-4-8',parent:null}),
    chat({id:'anthropic/claude-opus-4-6',owned_by:'anthropic',root:'claude-opus-4-6',parent:null}),
    chat({id:'anthropic/claude-sonnet-4-6',owned_by:'anthropic',root:'claude-sonnet-4-6',parent:null}),
    chat({id:'anthropic/claude-haiku-4-5-20251001',owned_by:'anthropic',root:'claude-haiku-4-5-20251001',parent:null}),
    chat({id:'claude/claude-opus-4-8',owned_by:'claude',root:'claude-opus-4-8',parent:'cc/claude-opus-4-8'}),
    chat({id:'anthropic/claude-opus-4.7',owned_by:'anthropic',root:'claude-opus-4.7',parent:null}),
    chat({id:'openrouter/anthropic/claude-opus-4-7',owned_by:'openrouter',root:'anthropic/claude-opus-4-7',parent:null}),
  ];
  const overrides=Object.fromEntries(rows.map(({id})=>[id,{prompt_cache:{short:300}}]));
  const {models}=mapCatalog({data:rows},config(),overrides,modelEvidence);
  assert.deepEqual(models.map(({api,tokenizer,promptCache})=>[api,tokenizer,promptCache?.short]),[
    ['anthropic-messages','claude-v47',300],['anthropic-messages','claude-v47',300],
    ['anthropic-messages','claude-v3',300],['anthropic-messages','claude-v3',300],
    ['anthropic-messages','claude-v3',300],['anthropic-messages','claude-v47',300],
    ['anthropic-messages','claude-v47',300],['openai-completions',undefined,undefined],
  ]);
});

test('projects tokenizer only from exact reviewed chat identities or a trusted exact override',()=>{
  const data = [
    chat({id:'cx/gpt-6.1-sol',owned_by:'codex',tokenizer:'cl100k'}),
    chat({id:'anthropic/claude-opus-4.7',owned_by:'anthropic'}),
    chat({id:'anthropic/claude-opus-5-6',owned_by:'anthropic'}),
    chat({id:'cc/claude-sonnet-5-5',owned_by:'claude'}),
    chat({id:'cc/claude-sonnet-5-6',owned_by:'claude'}),
    chat({id:'gemini/gemini-3.1-pro-preview',owned_by:'gemini'}),
    chat({id:'ds/deepseek-v4-flash',owned_by:'deepseek'}),
    chat({id:'kimi/kimi-k2.7-code',owned_by:'kimi'}),
    chat({id:'glm/glm-5.3',owned_by:'glm'}),
    chat({id:'minimax/MiniMax-M3.1-Flash',owned_by:'minimax'}),
    chat({id:'qwen-cloud/qwen3.8-max',owned_by:'qwen-cloud',parent:'qwc/qwen3.8-max'}),
    chat({id:'mimotp/mimo-v2.6-flash',owned_by:'xiaomi-mimo-token-plan'}),
    chat({id:'minimax/minimax-m3.1-flash',owned_by:'minimax'}),
    chat({id:'cx/gpt-6.1-sol-high',owned_by:'codex'}),
    chat({id:'openrouter/cx/gpt-6.1-sol',owned_by:'openrouter'}),
    chat({id:'gemini/gemini-4-neon',owned_by:'gemini',type:'image'}),
    chat({id:'openai/gpt-6.2-sol',owned_by:'relay'}),
    chat({id:'openai/gpt-5.5',owned_by:'openai',root:'some-other-model'}),
    chat({id:'anthropic/claude-opus-5-5',owned_by:'anthropic',custom:true}),
    chat({id:'relay/local-chat',owned_by:'relay',custom:true}),
    chat({id:'relay/not-chat',owned_by:'relay',type:'embedding'}),
    chat({id:'relay/combo-owner',owned_by:'Combo'}),
    chat({id:'relay/model-with-untrusted-hint',owned_by:'relay',tokenizer:'cl100k'}),
    chat({id:'combo/gpt-6.1-sol',owned_by:'combo'}),
  ];
  const overrides={'relay/local-chat':{tokenizer:'cl100k' as const},'relay/not-chat':{tokenizer:'cl100k' as const},
    'relay/combo-owner':{tokenizer:'o200k' as const},'combo/gpt-6.1-sol':{tokenizer:'o200k' as const}};
  assert.deepEqual(mapCatalog({data},config(),overrides,modelEvidence).models.filter(row=>row.tokenizer).map(row=>[row.id,row.tokenizer]),[
    ['cx/gpt-6.1-sol','o200k'],['anthropic/claude-opus-4.7','claude-v47'],['anthropic/claude-opus-5-6','claude-v5'],
    ['cc/claude-sonnet-5-5','claude-v5-sonnet'],['cc/claude-sonnet-5-6','claude-v5-sonnet'],
    ['gemini/gemini-3.1-pro-preview','gemma4'],['ds/deepseek-v4-flash','deepseek-v3'],['kimi/kimi-k2.7-code','kimi-k2'],
    ['glm/glm-5.3','glm5'],['minimax/MiniMax-M3.1-Flash','minimax'],['qwen-cloud/qwen3.8-max','qwen3'],
    ['mimotp/mimo-v2.6-flash','qwen2'],['relay/local-chat','cl100k'],
  ]);
  for (const proof of [{...modelEvidence,trustedOverrides:false},{...modelEvidence,fresh:false},undefined])
    assert.equal(mapCatalog({data},config(),overrides,proof).models.find(row=>row.id==='relay/local-chat')?.tokenizer,undefined);
  assert.equal(mapCatalog({data,lastGood:true},config(),overrides,modelEvidence).models[0].tokenizer,undefined);
  assert.equal(mapCatalog({data},config(),overrides,{...modelEvidence,trustedOverrides:false}).models[0].tokenizer,'o200k');
});

test('prompt-cache lifetime requires exact trusted native Messages proof and retains explicit zero without defaults',()=>{
  const row=chat({id:'anthropic/claude-opus-5-5',owned_by:'anthropic',prompt_cache:{short:1200,long:7200}});
  const project=(original=row,settings=config(),proof=modelEvidence,override:object={prompt_cache:{short:0,long:3600}})=>
    mapCatalog({data:[original]},settings,{[original.id]:override},proof).models[0].promptCache;
  assert.deepEqual(project(),{short:0,long:3600});
  assert.deepEqual(project(row,config(),modelEvidence,{prompt_cache:{short:300}}),{short:300});
  assert.deepEqual(project(row,config(),modelEvidence,{prompt_cache:{}}),{});
  assert.equal(project(row,config(),modelEvidence,{}),undefined);
  assert.equal(project(row,{...config(),bypassCache:true}),undefined);
  assert.equal(project(row,{...config(),variablePrice:['anthropic/*']},modelEvidence,{prompt_cache:{short:300},pricingStatus:'estimated'}),undefined);
  assert.equal(project(row,config(),{...modelEvidence,trustedOverrides:false}),undefined);
  assert.equal(project(row,config(),{...modelEvidence,fresh:false}),undefined);
  for(const invalid of [{...row,id:'anthropic/claude-opus-5-5-new'},{...row,owned_by:'combo'},
    {...row,custom:true},{...row,type:'image'},{...row,pricing:undefined}])assert.equal(project(invalid),undefined);
});

test('model metadata overrides reject malformed or nonexact values',()=>{
  const row = chat();
  for (const override of [{tokenizer:'O200K'},{tokenizer:'cl100k_base'},{tokenizer:null},{prompt_cache:[]},{prompt_cache:null},
    {prompt_cache:{medium:300}},{prompt_cache:{short:-1}},{prompt_cache:{long:Infinity}},{prompt_cache:{long:3600.5}},
    {prompt_cache:{short:'300'}},{prompt_cache:{short:2147484}},{remote_compaction:true},
    {remote_compaction:{enabled:true,endpoint:'https://other.invalid/v1/responses'}},{type:'image',tokenizer:'o200k'},
    {api:'anthropic-messages',remote_compaction:'v1'}]){
    assert.throws(()=>mapCatalog({data:[row]},config(),{[row.id]:override as never},modelEvidence),/override/i);
  }
  const fuzzy = chat({id:'relay/chat:high'});
  assert.throws(()=>mapCatalog({data:[fuzzy]},config(),{[fuzzy.id]:{tokenizer:'o200k'}},modelEvidence),/override/i);
});

test('configuration normalizes the API root and keeps keys out of returned settings', () => {
  assert.equal(config().baseUrl, 'https://router.example.com/v1');
  assert.equal(readConfig({...env, OMNIROUTE_BASE_URL: 'https://router.example.com'}).baseUrl, config().baseUrl);
  assert.equal(JSON.stringify(config()).includes('test-key'), false);
  assert.throws(() => readConfig({...env, OMNIROUTE_BASE_URL: 'https://u:p@router.example/v1'}), /credentials/);
  assert.throws(() => readConfig({...env, OMNIROUTE_BASE_URL: 'http://router.example/v1'}), /HTTPS/);
  assert.throws(() => readConfig({...env, OMNIROUTE_REFRESH_MS: 'NaN'}), /REFRESH/);
  assert.equal(readConfig({...env, OMNIROUTE_BASE_URL: 'http://localhost:20128'}).baseUrl, 'http://localhost:20128/v1');
});
test('judgments, web search and video require independent opt-ins', () => {
  const settings = (flags: Record<string, string>) => {
    const { judgments, webSearch, video } = readConfig({ OMNIROUTE_BASE_URL: 'http://localhost:20128', ...flags });
    return { judgments, webSearch, video };
  };
  assert.deepEqual(settings({}), { judgments: false, webSearch: false, video: false });
  assert.deepEqual(settings({ OMNIROUTE_JUDGMENTS: 'true' }), { judgments: true, webSearch: false, video: false });
  assert.deepEqual(settings({ OMNIROUTE_WEB_SEARCH: 'true' }), { judgments: false, webSearch: true, video: false });
  assert.deepEqual(settings({ OMNIROUTE_VIDEO: 'true' }), { judgments: false, webSearch: false, video: true });
});

test('only authorized specialty rows become command candidates; they cannot become chat models',()=>{
  const data=[{id:'fal/private',type:'video'},{id:'fal/movie',type:'video',supported_sizes:['1280x720','bad\\nrow',2],media_capabilities:{duration:{max:12}}},
    {id:'oai/safe',type:'moderation'},{id:'oai/private',type:'moderation'}];
  const roster=mapCatalog({data},readConfig({...env,OMNIROUTE_EXCLUDE:'*/private',OMNIROUTE_VIDEO:'true',OMNIROUTE_BATCHES:'true'}));
  assert.deepEqual(roster.models,[]);
  assert.deepEqual([...roster.video!.keys()],['fal/movie']);
  assert.deepEqual(roster.video!.get('fal/movie'),{sizes:['1280x720'],capabilities:{duration:{max:12}}});
  assert.deepEqual([...roster.moderation!],['oai/safe']);
  const disabled=mapCatalog({data},config());
  assert.equal(disabled.video,undefined);assert.equal(disabled.moderation,undefined);
});

test('the Azure speech handler cannot be widened to an unsupported codec; Vercel keeps its nested gateway ID',()=>{
  const data=[{id:'azure-speech/neural',type:'audio',subtype:'speech'},{id:'vag/spacexai/grok-tts',type:'audio',subtype:'speech',speech_formats:['mp3']}];
  const result=mapCatalog({data},config());
  assert.deepEqual(result.models.map(m=>[m.id,m.speechFormats]),[['azure-speech/neural',['mp3','wav','pcm','opus']],['vag/spacexai/grok-tts',['mp3']]]);
  assert.deepEqual(mapCatalog({data},config(),{'azure-speech/neural':{speech_formats:['aac','pcm']}}).models[0].speechFormats,['pcm']);
});

test('advanced image uploads are independent of native image generation and the video opt-in',()=>{
  assert.equal(readConfig({...env,OMNIROUTE_VIDEO:'true'}).imageEdit,false);
  assert.equal(readConfig({...env,OMNIROUTE_IMAGE_EDIT:'true'}).imageEdit,true);
});
test('configuration rejects invalid tool opt-ins before activation', () => {
  for (const name of ['OMNIROUTE_JUDGMENTS','OMNIROUTE_WEB_SEARCH','OMNIROUTE_VIDEO','OMNIROUTE_IMAGE_EDIT','OMNIROUTE_MEDIA',
    'OMNIROUTE_ONLINE_TOOLS','OMNIROUTE_JOBS','OMNIROUTE_BATCHES','OMNIROUTE_LEASES']) {
    assert.throws(() => readConfig({ OMNIROUTE_BASE_URL: 'http://localhost:20128', [name]: 'yes' }), new RegExp(name));
  }
});

test('compression configuration omits inheritance and emits only canonical directives',()=>{
  for(const value of [undefined,'',' \t ',' Inherit ']){
    const settings=value===undefined?env:{...env,OMNIROUTE_COMPRESSION:value};
    assert.equal(Object.hasOwn(readConfig(settings),'compression'),false,value);
  }
  for(const [value,want] of [[' SAFE ','safe'],[' EnGiNe: RTK ','engine:rtk'],['allow-lossy','allow-lossy']]){
    assert.equal(readConfig({...env,OMNIROUTE_COMPRESSION:value}).compression,want,value);
  }
  for(const value of ['yes','engine:','engine:unknown','profile:night','engine:rtk,off','engine:r\r\ntk','engine:rtk\u200b']){
    assert.throws(()=>readConfig({...env,OMNIROUTE_COMPRESSION:value}),{
      message:'OMNIROUTE_COMPRESSION must be inherit, default, off, safe, allow-lossy or engine:<id> with a recognized engine ID',
    },value);
  }
});

test('maps gateway metadata to OMP, retaining original metadata separately', () => {
  const row = chat(); const {models, metadata} = mapCatalog({ data: [row] }, config());
  assert.deepEqual(models[0], { id: 'vendor/chat', name: 'vendor/chat', api: 'openai-completions', kind: 'chat',
    reasoning: true, supportsTools: true, thinking: {mode: 'effort', efforts: ['low','medium','high']}, input: ['text','image'],
    contextWindow: 32000, maxTokens: 4096, cost: {input:2,output:8,cacheRead:0.5,cacheWrite:2.5},
    compat: {supportsReasoningEffort:true,thinkingFormat:'openai',omitReasoningEffort:false,reasoningEffortMap:{low:'low',medium:'medium',high:'high'},trustExplicitThinkingOnly:true,supportsUsageInStreaming:true} });
  assert.deepEqual(metadata.get(row.id)?.raw, row);
  assert.equal(metadata.get(row.id)?.tools, true);
  assert.equal(metadata.get(row.id)?.pricingStatus, 'estimated');
});
test('sanitizes display names before falling back to the unchanged gateway ID',()=>{
  const rows=[
    chat({id:'priced',name:'\u0000\u001b\u007f'}),
    chat({id:'whitespace',name:' \u0000 '}),
    chat({id:'unknown',name:'\u0000',pricing:undefined}),
    chat({id:'named',name:'Readable\u0000 name'}),
    chat({id:'bounded',name:'x'.repeat(250)}),
  ];
  const result=mapCatalog({data:rows},config());
  assert.deepEqual(result.models.map(({id,name})=>[id,name]),[
    ['priced','priced'],['whitespace','whitespace'],['unknown','unknown [price unknown]'],
    ['named','Readable name'],['bounded','x'.repeat(240)],
  ]);
});
test('C1 control characters are removed from names and reject IDs',()=>{
  const result=mapCatalog({data:[chat({id:'c1',name:'Read\u009bable'}),chat({id:'bad\u009bid'})]},config());
  assert.deepEqual(result.models.map(({id,name})=>[id,name]),[['c1','Readable']]);
  assert.equal(result.diagnostics.skippedByReason.invalid,1);
});
test('unsafe Unicode cannot rename or disguise a native selector, including a split display surrogate',()=>{
  const id='供应商/𠮷-model';
  const rows=[chat({id,name:'Clear\u202E\u2066\u2028\u200B text'}),chat({id:'edge',name:'x'.repeat(239)+'𠮷'})];
  const bad=['a\u202Eb','a\u2066b','a\u200Bb','a\u2028b','a\u2029b','a\ud800b','a\udfffb'];
  const {models,diagnostics}=mapCatalog({data:[...rows,...bad.map(id=>chat({id}))]},config());
  assert.deepEqual(models.map(m=>[m.id,m.name]),[[id,'Clear text'],['edge','x'.repeat(239)]]);
  assert.equal(diagnostics.skippedByReason.invalid,bad.length);
});
test('only nonblank bounded control-free IDs can identify models, without rewriting them',()=>{
  const ids=[' ', '\u00a0', 'x\u007f', 'x\u009f', 'x\n', 'x'.repeat(513), 42, null, 'x'.repeat(512), 'a/b c'];
  assert.deepEqual(ids.filter(isModelId),['x'.repeat(512),'a/b c']);
  const {models}=mapCatalog({data:ids.map(id=>({id}))},config());
  assert.deepEqual(models.map(m=>m.id),['x'.repeat(512),'a/b c']);
});
test('only unambiguous image-generation endpoints imply images; prompt-based edits remain usable',()=>{
  const result=mapCatalog({data:[
    {id:'generate',supported_endpoints:['images-generations'],capabilities:{tool_calling:false}},
    {id:'mixed',supported_endpoints:['images-generations','chat']},
    {id:'dual',supported_endpoints:['responses','images-generations']},
    {id:'explicit',type:'chat',supported_endpoints:['images-generations']},
    {id:'topaz/topaz-enhance',type:'image',input_modalities:['image']},
    {id:'openrouter/recraft/remove-background',owned_by:'openrouter',type:'image',input_modalities:['image'],output_modalities:['image']},
    {id:'openrouter/krea/k3-edit',type:'image',input_modalities:['image','text']},
  ]},config());
  assert.deepEqual(result.models.map(m=>[m.id,m.api,m.input]),[
    ['generate','openai-images',['text']],['mixed','openai-completions',['text']],
    ['dual','openai-responses',['text']],['explicit','openai-completions',['text']],
    ['openrouter/krea/k3-edit','openai-images',['text','image']],
  ]);
  assert.deepEqual([...result.rejections],[
    ['topaz/topaz-enhance',['unsupported-input']],['openrouter/recraft/remove-background',['unsupported-input']],
  ]);
});
test('legacy specialty-only endpoints use native transports without guessing from the ID or widening ambiguous routes',()=>{
  const input=[
    {id:'vendor/search',supported_endpoints:['embeddings'],capabilities:{tool_calling:false}},
    {id:'vendor/score',supported_endpoints:['rerank','rerank']},
    {id:'vendor/speak',supported_endpoints:['audio-speech']},
    {id:'vendor/hear',type:'audio',supported_endpoints:['audio-transcriptions']},
    {id:'vendor/by-format',api_format:'embeddings'},
    {id:'vendor/conversation',supported_endpoints:['embeddings','chat']},
    {id:'vendor/responses',supported_endpoints:['responses','rerank']},
    {id:'vendor/ordinary-embed'},
    {id:'vendor/decision',api_format:'systemone'},
    {id:'vendor/edit-only',supported_endpoints:['images-edits']},
    {id:'vendor/ambiguous',supported_endpoints:['rerank','embeddings']},
    {id:'vendor/dual-audio',supported_endpoints:['audio-speech','audio-transcriptions']},
    {id:'vendor/audio',supported_endpoints:['audio']},
    {id:'vendor/video',supported_endpoints:['videos']},
    {id:'vendor/wrong-type',type:[]},
  ];
  const result=mapCatalog({data:input},config());
  assert.deepEqual(result.models.map(m=>[m.id,m.api]),[
    ['vendor/search','openai-embeddings'],['vendor/score','openrouter-rerank'],['vendor/speak','openai-speech'],
    ['vendor/hear','openai-transcriptions'],['vendor/by-format','openai-embeddings'],
    ['vendor/conversation','openai-completions'],['vendor/responses','openai-responses'],['vendor/ordinary-embed','openai-completions'],
  ]);
  assert.deepEqual([...result.rejections],input.slice(8).map(({id})=>[id,['unsupported-type']]));
  const override=mapCatalog({data:input},config(),{'vendor/ambiguous':{api:'openrouter-rerank'}});
  assert.equal(override.metadata.get('vendor/ambiguous')?.kind,'rerank');
});
test('unified OpenRouter decisions rows stay out of regular models while native Decisions chat selectors remain chat',()=>{
  const data=[
    {id:'openrouter/typesafe/jev-1.13',object:'model',owned_by:'openrouter',root:'typesafe/jev-1.13',
      parent:null,type:'decisions',input_modalities:['text'],output_modalities:['decisions']},
    {id:'typesafe/jev-1.13',type:'decisions',api_format:'systemone',supported_endpoints:['decisions']},
    {id:'openai/gpt-6-luna',object:'model',owned_by:'openai',root:'gpt-6-luna',parent:null},
  ];
  for(const judgments of [false,true]){
    const catalog=mapCatalog({data},{...config(),judgments});
    assert.deepEqual(catalog.models.map(({id,kind})=>[id,kind]),[['openai/gpt-6-luna','chat']]);
    assert.deepEqual([...catalog.rejections],[['openrouter/typesafe/jev-1.13',['unsupported-type']],['typesafe/jev-1.13',['unsupported-type']]]);
  }
});
test('structured-output declarations retain true, false and unreported separately from tool support',()=>{
  const data=[
    {id:'structured',capabilities:{structured_output:true}},
    {id:'tools',capabilities:{structured_output:false,tool_calling:true}},
    {id:'absent'},{id:'wrong',capabilities:{structured_output:'true'}},
    {id:'media',type:'image',capabilities:{structured_output:true}},
  ];
  const result=mapCatalog({data},config());
  assert.deepEqual([...result.metadata.values()].map(m=>[m.structuredOutput,m.tools]),[
    [true,null],[false,true],[undefined,null],[undefined,null],[undefined,null],
  ]);
  assert.equal(result.models[0].supportsTools,undefined);
});
test('selects embedding and image transports and excludes unsupported types', () => {
  const {models} = mapCatalog({data:[chat({id:'embed',type:'embedding'}),chat({id:'image',type:'image'}),chat({id:'audio',type:'audio'})]},config());
  assert.deepEqual(models.map(x => [x.id,x.api,x.kind]), [['embed','openai-embeddings','embedding'],['image','openai-images','image']]);
  assert.equal(models[0].reasoning,false);
});
test('AssetFeed vendor IDs and Kimi Code routes are mapped by the returned protocol, not by provider branding',()=>{
  const rows=[
    {id:'assetfeed/assetfeed-embed-v1.3',type:'embedding',dimensions:768},
    {id:'assetfeed/assetfeed-rerank-v1',type:'rerank'},
    chat({id:'kimi-code/kimi-k2.7-code',api_format:'responses'}),
    chat({id:'kimi/kimi-k2.7-code',supported_endpoints:['chat','responses']}),
  ];
  assert.deepEqual(mapCatalog({data:rows},config()).models.map(x=>[x.id,x.api]),[
    ['assetfeed/assetfeed-embed-v1.3','openai-embeddings'],['assetfeed/assetfeed-rerank-v1','openrouter-rerank'],
    ['kimi-code/kimi-k2.7-code','openai-responses'],['kimi/kimi-k2.7-code','openai-completions'],
  ]);
});

test('uses Responses only on routes advertising it or explicitly overridden',()=>{
  const rows={data:[chat({id:'cx/gpt-6.1-sol',api_format:'responses'}),
    chat({id:'codex/gpt-6.1-sol',supported_endpoints:['responses']}),
    chat({id:'gh/gpt-6.1-sol',supported_endpoints:['responses','ws:/responses']}),
    chat({id:'github/gpt-6.1-sol',supported_endpoints:['chat','responses']}),
    chat({id:'openai/gpt-6.1-sol'}),chat({id:'openrouter/openai/gpt-6.1-sol',api_format:'https://elsewhere.example/responses'}),
  ]};
  const overrides={'cx/gpt-6.1-sol':{api:'openai-completions'},'openai/gpt-6.1-sol':{api:'openai-responses'}} as const;
  assert.deepEqual(mapCatalog(rows,config(),overrides).models.map(({id,api})=>[id,api]),[
    ['cx/gpt-6.1-sol','openai-completions'],['codex/gpt-6.1-sol','openai-responses'],
    ['gh/gpt-6.1-sol','openai-responses'],['github/gpt-6.1-sol','openai-completions'],
    ['openai/gpt-6.1-sol','openai-responses'],['openrouter/openai/gpt-6.1-sol','openai-completions'],
  ]);
});
test('a vision-only gateway overlay keeps the advertised Responses transport without granting attested media',()=>{
  const row=chat({id:'relay/vision',owned_by:'relay',api_format:'responses',supported_endpoints:['chat','responses'],input_modalities:['text']});
  const overlay={...row,custom:true,input_modalities:['text','image'],capabilities:{...row.capabilities,vision:true,video_read:true}};
  const legacy={...overlay,api_format:'chat',supported_endpoints:['chat']};
  const disabled={...overlay,input_modalities:['text'],capabilities:{...overlay.capabilities,vision:false}};
  const mapping=(row:typeof overlay)=>mapCatalog({data:[row]},{...config(),multimodal:true},{},modelEvidence).models[0];
  assert.deepEqual([mapping(overlay),mapping(legacy),mapping(disabled)].map(({api,input,compat})=>[api,input,compat?.supportsVideoRead]),[
    ['openai-responses',['text','image'],undefined],['openai-completions',['text','image'],undefined],['openai-responses',['text'],undefined],
  ]);
});
test('uses native Messages for verified Claude routes without converting lookalikes or mirrors',()=>{
  const rows={data:[chat({id:'cc/claude-opus-5-5',owned_by:'claude'}),
    chat({id:'anthropic/claude-opus-5-6',owned_by:'anthropic'}),
    chat({id:'cc/claude-sonnet-5-6',owned_by:'claude'}),
    chat({id:'claude/claude-haiku-4-5-20251001',owned_by:'claude'}),
    chat({id:'anthropic/claude-opus-4.5',owned_by:'anthropic'}),
    chat({id:'claude/claude-opus-5-5',owned_by:'openrouter'}),chat({id:'cc/claude-sonnet-5-5'}),
    chat({id:'claude/combo/work',owned_by:'claude'}),chat({id:'cc/claude-opus-5-5-high',owned_by:'claude'})]};
  assert.deepEqual(mapCatalog(rows,config()).models.map(({id,api,thinking})=>[id,api,thinking?.mode]),[
    ['cc/claude-opus-5-5','anthropic-messages','anthropic-adaptive'],
    ['anthropic/claude-opus-5-6','anthropic-messages','anthropic-adaptive'],
    ['cc/claude-sonnet-5-6','anthropic-messages','anthropic-adaptive'],
    ['claude/claude-haiku-4-5-20251001','anthropic-messages','budget'],
    ['anthropic/claude-opus-4.5','anthropic-messages','anthropic-budget-effort'],
    ['claude/claude-opus-5-5','openai-completions','effort'],['cc/claude-sonnet-5-5','openai-completions','effort'],
    ['claude/combo/work','openai-completions','effort'],
    ['cc/claude-opus-5-5-high','openai-completions',undefined],
  ]);
});
test('fixed Claude aliases use gateway effort translation without a competing dial',()=>{
  const rows={data:[
    chat({id:'cc/claude-opus-5-5-high',owned_by:'claude',api_format:'responses'}),
    chat({id:'bedrock/us.anthropic.claude-opus-5-6-xhigh',owned_by:'bedrock'}),
    chat({id:'openrouter/anthropic/claude-sonnet-5.6-high',owned_by:'openrouter'}),
    chat({id:'anthropic/claude-sonnet-4.6-medium',owned_by:'anthropic'}),
    chat({id:'kr/claude-opus-5-max',owned_by:'kiro'}),
    chat({id:'openrouter/anthropic/claude-fable-5-xhigh',owned_by:'openrouter'}),
    chat({id:'tabitoken/claude-opus-5-thinking-high',owned_by:'tabitoken'}),
  ]};
  const {models}=mapCatalog(rows,config(),{'cc/claude-opus-5-5-high':{api:'anthropic-messages'}});
  assert.deepEqual(models.map(m=>m.id),rows.data.map(r=>r.id));
  for(const model of models) {
    assert.equal(model.api,'openai-completions');
    assert.equal(model.thinking,undefined);
    const compat=openAICompat(model);
    assert.equal(compat.supportsReasoningEffort,false);
    assert.equal(compat.reasoningDisableMode,'omit');
    assert.equal(compat.omitReasoningEffort,true);
  }
});
test('generated DeepSeek V4 selectors keep their fixed effort even with the base tiers advertised',()=>{
  const capabilities={reasoning:true,effort_tiers:['none','low','high','max']};
  for(const [prefix,owned_by] of [['ds','deepseek'],['deepseek','deepseek'],['opencode-go','opencode-go']]){
    const base=`${prefix}/deepseek-v4-flash`;
    const ids=[base,`${base}-none`,`${prefix}/deepseek-v4-pro-max`];
    const data=ids.map(id=>chat({id,owned_by,capabilities}));
    const {models}=mapCatalog({data},config());
    assert.deepEqual(models.map(m=>m.id),ids);
    assert.deepEqual(models[0].thinking?.efforts,['low','high','max']);
    assert.equal(openAICompat(models[0]).reasoningDisableMode,'none-effort');
    for(const model of models.slice(1)){
      assert.equal(model.thinking,undefined,model.id);
      const compat=openAICompat(model);
      assert.equal(compat.supportsReasoningEffort,false,model.id);
      assert.equal(compat.supportsReasoningParams,false,model.id);
      assert.equal(compat.omitReasoningEffort,true,model.id);
      assert.equal(compat.reasoningDisableMode,'omit',model.id);
    }
  }
});
test('DeepSeek 4.1 generated selectors suppress competing effort only on verified native and Go routes',()=>{
  for(const [base,owned_by] of [
    ['ds/deepseek-flash','deepseek'],['deepseek/deepseek-flash','deepseek'],
    ['opencode-go/deepseek-flash','opencode-go'],['opencode-go/deepseek-v4.1-flash','opencode-go'],
  ]){
    const efforts=['low','high','max'];
    const tiers=owned_by==='deepseek'?['none',...efforts]:efforts;
    const ids=[base,...tiers.map(tier=>`${base}-${tier}`)];
    const data=ids.map(id=>chat({id,owned_by,capabilities:{reasoning:true,effort_tiers:tiers}}));
    const {models}=mapCatalog({data},config());
    assert.deepEqual(models.map(m=>m.id),ids);
    assert.deepEqual(models[0].thinking?.efforts,efforts,base);
    for(const model of models.slice(1)){
      assert.equal(model.thinking,undefined,model.id);
      const compat=openAICompat(model);
      assert.equal(compat.supportsReasoningEffort,false,model.id);
      assert.equal(compat.supportsReasoningParams,false,model.id);
      assert.equal(compat.omitReasoningEffort,true,model.id);
      assert.equal(compat.reasoningDisableMode,'omit',model.id);
    }
  }
});
test('DeepSeek 4.1 literal, custom, foreign and unadvertised tier IDs keep their effort controls',()=>{
  const capabilities={reasoning:true,effort_tiers:['low','high','max']};
  const data=[
    {id:'ds/deepseek-flash-high',owned_by:'deepseek',custom:true},
    {id:'ds/deepseek-flash-low',owned_by:'combo'},
    {id:'ds/deepseek-v4.1-flash-high',owned_by:'deepseek'},
    {id:'opencode-go/deepseek-v4.1-flash-none',owned_by:'opencode-go'},
    {id:'opencode-go/deepseek-flash-max',owned_by:'deepseek'},
    {id:'opencode-zen/deepseek-flash-high',owned_by:'opencode-zen'},
    {id:'cu/deepseek-v4.1-flash-high',owned_by:'cursor'},
  ].map(row=>chat({...row,capabilities}));
  const {models}=mapCatalog({data},config());
  assert.deepEqual(models.map(m=>m.id),data.map(row=>row.id));
  for(const model of models)assert.deepEqual(model.thinking?.efforts,['low','high','max'],model.id);
});
test('literal and unrelated DeepSeek-like suffixes retain the advertised reasoning dial',()=>{
  const capabilities={reasoning:true,effort_tiers:['none','low','high','max']};
  const data=[
    ['dva/deepseek-v4-flash-none','devin-cli-agentic'],['cu/deepseek-v4-pro-max','cursor'],
    ['vendor/deepseek-v4-flash-none','vendor'],['ds/deepseek-v4-pro-max','combo'],
    ['ds/not-deepseek-v4-pro-max','deepseek'],
  ].map(([id,owned_by])=>chat({id,owned_by,capabilities}));
  const {models}=mapCatalog({data},config());
  assert.deepEqual(models.map(m=>m.id),data.map(row=>row.id));
  for(const model of models)assert.deepEqual(model.thinking?.efforts,['low','high','max'],model.id);
});
test('literal upstream tier IDs and unrelated suffixes retain explicit capabilities',()=>{
  const rows={data:[
    chat({id:'cu/claude-opus-5-5-high',owned_by:'cursor'}),
    chat({id:'cu/claude-opus-5-thinking-high',owned_by:'cursor'}),
    chat({id:'cursor-api/claude-opus-5-5-low'}),
    chat({id:'dva/claude-opus-5-low',owned_by:'devin-cli-agentic'}),
    chat({id:'ag/claude-opus-5-5-low',owned_by:'antigravity'}),
    chat({id:'agy/claude-sonnet-5-5-medium',owned_by:'antigravity'}),
    chat({id:'antigravity/claude-opus-5-6-high',owned_by:'antigravity'}),
    chat({id:'other/claude-opus-5-5-high',owned_by:'devin-desktop'}),
    chat({id:'vendor/chat-high'}),chat({id:'vendor/claude-lookalike-high'}),
  ]};
  const {models}=mapCatalog(rows,config());
  assert.deepEqual(models.map(m=>m.id),rows.data.map(r=>r.id));
  for(const model of models)assert.deepEqual(model.thinking?.efforts,['low','medium','high']);
});
test('Antigravity Claude xhigh keeps the selector without offering a competing effort dial',()=>{
  const rows=[
    chat({id:'ag/claude-opus-5-5-xhigh',owned_by:'antigravity'}),
    chat({id:'antigravity/claude-sonnet-5-6-xhigh',owned_by:'antigravity'}),
    chat({id:'agy/claude-haiku-5-5-xhigh',owned_by:'agy'}),
  ];
  const {models}=mapCatalog({data:rows},config());
  assert.deepEqual(models.map(model=>model.id),rows.map(row=>row.id));
  for(const model of models){
    assert.equal(model.thinking,undefined,model.id);
    assert.equal(openAICompat(model).omitReasoningEffort,true,model.id);
  }
});
test('no-think aliases and native Claude rows without selectable tiers cannot trigger OMP inference',()=>{
  const {models}=mapCatalog({data:[
    chat({id:'no-think/cc/claude-opus-5-5',owned_by:'claude'}),
    chat({id:'cc/claude-opus-5-5',owned_by:'claude',effort_tiers:['high'],capabilities:{reasoning:true,effort_tiers:[]}}),
    chat({id:'anthropic/claude-sonnet-4.6',owned_by:'anthropic',capabilities:{reasoning:true}}),
  ]},config());
  assert.deepEqual(models.map(m=>[m.api,m.reasoning,m.thinking]),[
    ['openai-completions',false,undefined],['anthropic-messages',false,undefined],['anthropic-messages',false,undefined],
  ]);
  assert.equal(openAICompat(models[0]).supportsReasoningEffort,false);
});
test('none effort tier enables real thinking-off without becoming a selectable effort', () => {
  const caps=(effort_tiers:string[])=>({reasoning:true,tool_calling:true,effort_tiers});
  const {models}=mapCatalog({data:[chat({id:'a',capabilities:caps(['none','low','high'])}),chat({id:'b',capabilities:caps(['none'])})]},config());
  assert.deepEqual(models[0].thinking?.efforts,['low','high']);
  assert.equal(openAICompat(models[0]).reasoningDisableMode,'none-effort');
  assert.equal(models[1].thinking,undefined);
  const compat=openAICompat(models[1]);
  assert.equal(compat.supportsReasoningEffort,false);
  assert.equal('reasoningDisableMode' in compat,false);
});
test('image count budget applies only to vision chat rows, override before environment', () => {
  const rows={data:[chat({id:'vision'}),chat({id:'text',input_modalities:['text'],capabilities:{reasoning:true,tool_calling:true,vision:false}}),chat({id:'img',type:'image'})]};
  const budgeted=readConfig({...env,OMNIROUTE_IMAGE_COUNT_BUDGET:'40'});
  const {models}=mapCatalog(rows,budgeted);
  assert.equal(models[0].imageCountBudget,40);
  assert.equal('imageCountBudget' in models[1],false);
  assert.equal('imageCountBudget' in models[2],false);
  assert.equal(mapCatalog(rows,budgeted,{vision:{image_count_budget:90}}).models[0].imageCountBudget,90);
  assert.equal('imageCountBudget' in mapCatalog(rows,config()).models[0],false);
  assert.equal('imageCountBudget' in mapCatalog({data:[chat({id:'vision',image_count_budget:7})]},config()).models[0],false);
  for(const bad of ['0','2001','1.5','abc']) assert.throws(()=>readConfig({...env,OMNIROUTE_IMAGE_COUNT_BUDGET:bad}),/IMAGE_COUNT_BUDGET/);
});
test('registers speech, transcription and rerank rows; ambiguous audio stays rejected', () => {
  const result=mapCatalog({data:[{id:'tts',type:'audio',subtype:'speech'},{id:'stt',type:'audio',subtype:'transcription',input_modalities:['audio']},{id:'rr',type:'rerank'},{id:'both',type:'audio'}]},config());
  assert.deepEqual(result.models.map(x=>[x.id,x.api,x.kind]),[['tts','openai-speech','tts'],['stt','openai-transcriptions','stt'],['rr','openrouter-rerank','rerank']]);
  assert.deepEqual([...result.rejections],[['both',['unsupported-type']]]);
  assert.deepEqual(result.diagnostics.fallbacks,{chat:{contextWindow:0,maxTokens:0},embedding:{contextWindow:0,maxTokens:0},image:{contextWindow:0,maxTokens:0}});
  for(const model of result.models){assert.deepEqual(model.input,['text']);assert.deepEqual(result.metadata.get(model.id)?.defaultsUsed,[]);}
});
const syncedAudio={id:'asr-node/whisper',object:'model',created:1,owned_by:'asr-node',permission:[],
  root:'whisper',parent:null,type:'audio',supported_endpoints:['audio-transcriptions']};
const syncedTranscript={...syncedAudio,subtype:'transcription'};
const syncedSpeech={...syncedAudio,subtype:'speech'};
test('[PR19] synced transcription-only nodes keep both raw cursor rows but publish only STT in either order',async()=>{
  const {id}=syncedAudio;
  const next={id:'vendor/next',type:'embedding'};
  const local=readConfig({...env,OMNIROUTE_BASE_URL:'http://127.0.0.1:20128/v1'});
  for(const pair of [[syncedTranscript,syncedSpeech],[syncedSpeech,syncedTranscript]]){
    // The gateway resumes after the first matching ID, replaying the second subtype.
    const payload=await fetchCatalog(local,env.OMNIROUTE_API_KEY,async url=>Response.json(
      new URL(String(url)).searchParams.get('after')===id
        ?{data:[pair[1],next],has_more:false,last_id:next.id}
        :{data:pair,has_more:true,last_id:id}));
    assert.deepEqual(payload.data,[...pair,next]);
    const result=mapCatalog(payload,local);
    assert.deepEqual(result.models.map(m=>[m.id,m.kind,m.api]),[
      [id,'stt','openai-transcriptions'],[next.id,'embedding','openai-embeddings'],
    ]);
    assert.deepEqual(result.metadata.get(id)?.raw,syncedTranscript);
    assert.ok(!result.speechTwins?.has(id));
    assert.equal(result.skipped,1);
  }
});
test('[PR19] only explicit speech route overrides can bypass a transcription-only endpoint',()=>{
  const {id}=syncedAudio;
  const data=[syncedTranscript,syncedSpeech];
  const narrowed=mapCatalog({data},config(),{[id]:{speech_formats:['wav']}});
  assert.deepEqual(narrowed.models.map(m=>[m.kind,m.api]),[['stt','openai-transcriptions']]);
  for(const route of [{api:'openai-speech'},{type:'audio',subtype:'speech'}] as const){
    const result=mapCatalog({data},config(),{[id]:route});
    assert.deepEqual(result.models.map(m=>[m.id,m.kind,m.api]),[[id,'tts','openai-speech']]);
  }
});
test('speech-only nodes cannot publish phantom transcription without an explicit route override',()=>{
  const id='speaker/voice';
  const data=['transcription','speech'].map(subtype=>({id,type:'audio',subtype,supported_endpoints:['audio-speech']}));
  for(const pair of [data,data.toReversed()]){
    const {models,speechTwins}=mapCatalog({data:pair},config());
    assert.deepEqual(models.map(m=>[m.id,m.kind]),[[id,'tts']]);
    assert.equal(speechTwins,undefined);
  }
  const result=mapCatalog({data},config(),{[id]:{api:'openai-transcriptions'}});
  assert.deepEqual(result.models.map(m=>[m.id,m.kind]),[[id,'stt']]);
});
test('[PR19] explicit speech, duplex and legacy audio endpoints retain genuine speech twins',()=>{
  for(const supported_endpoints of [['audio-speech'],['audio-transcriptions','audio-speech'],['audio']]){
    const speech={...syncedSpeech,supported_endpoints};
    for(const data of [[syncedTranscript,speech],[speech,syncedTranscript]]){
      const result=mapCatalog({data},config());
      assert.deepEqual(result.models.map(m=>m.kind).sort(),['stt','tts']);
      assert.deepEqual(result.speechTwins?.get(speech.id)?.raw,speech);
      assert.deepEqual(result.metadata.get(speech.id)?.raw,syncedTranscript);
    }
  }
});
test('only complementary audio listings may share a gateway ID, without changing provider or wire ID',()=>{
  const id='vendor/duplex';
  const speech={id,type:'audio',subtype:'speech',provider:'openai',speech_formats:['wav'],pricing:{input:2,output:3}};
  const transcription={id,type:'audio',subtype:'transcription',provider:'google',pricing:{input:4,output:5}};
  for(const pair of [[speech,transcription],[transcription,speech]]){
    const result=mapCatalog({data:[...pair,...pair,chat({id}),{id,type:'image'}]},config());
    assert.deepEqual(result.models.map(m=>[m.id,m.kind,m.api,m.cost.input,m.speechFormats]).sort(),[
      [id,'stt','openai-transcriptions',4,undefined],[id,'tts','openai-speech',2,['wav']],
    ]);
    for(const model of result.models)assert.ok(!('provider' in model)||model.provider==='omniroute');
    assert.equal(result.skipped,4);
    assert.equal(result.diagnostics.skippedByReason.duplicate,4);
    assert.deepEqual(result.rejections.get(id),['duplicate']);
  }
  const chatFirst=mapCatalog({data:[chat({id}),speech,transcription]},config());
  assert.deepEqual(chatFirst.models.map(m=>[m.id,m.kind]),[[id,'chat']]);
  assert.equal(chatFirst.diagnostics.skippedByReason.duplicate,2);
});
test('[R22] Polly engines expose MP3, PCM and Opus, never a WAV container; only uc/jade is fixed to MP3',()=>{
  const speech={type:'audio',subtype:'speech',speech_formats:['wav','aac','flac']};
  const polly=['standard','neural','long-form','generative'].map(engine=>`aws-polly/${engine}`);
  const data=[
    ...polly.map(id=>({...speech,id,owned_by:'aws-polly'})),
    {...speech,id:'uc/jade',owned_by:'uc'},
    {...speech,id:'uc/jade-preview',owned_by:'uc'},
    {...speech,id:'aws-polly/neural-preview',owned_by:'aws-polly'},
    {...speech,id:'other/jade',owned_by:'other'},
    {...speech,id:'other/neural',owned_by:'other'},
  ];
  const formats=new Map(mapCatalog({data},config()).models.map(m=>[m.id,m.speechFormats]));
  for(const id of polly)assert.deepEqual(formats.get(id)?.toSorted(),['mp3','opus','pcm'],id);
  assert.deepEqual(formats.get('uc/jade'),['mp3']);
  for(const id of ['uc/jade-preview','aws-polly/neural-preview','other/jade','other/neural']){
    assert.deepEqual(formats.get(id),speech.speech_formats,id);
  }
});
test('[R22] registered Google and Vertex speech use WAV or PCM even outside the built-in Gemini list',()=>{
  const custom={type:'audio',subtype:'speech',custom:true,root:'studio-voice',api_format:'audio-speech',
    supported_endpoints:['audio-speech'],speech_formats:['mp3']};
  const data=[
    {...custom,id:'google/studio-voice',owned_by:'google'},
    {...custom,id:'vertex/studio-voice',owned_by:'vertex'},
    {...custom,id:'google/foreign',owned_by:'other',root:'foreign'},
    {...custom,id:'other/studio-voice',owned_by:'vertex'},
    {...custom,id:'vertex/unregistered',owned_by:'vertex',root:'unregistered',custom:false},
  ];
  assert.deepEqual(mapCatalog({data},config()).models.map(m=>[m.id,m.speechFormats]),[
    ['google/studio-voice',['wav','pcm']],['vertex/studio-voice',['wav','pcm']],
    ['google/foreign',['mp3']],['other/studio-voice',['mp3']],['vertex/unregistered',['mp3']],
  ]);
});
test('[R22] reviewed overrides can narrow speech codecs but cannot enable a mislabeled container',()=>{
  const speech={type:'audio',subtype:'speech'};
  const custom={...speech,custom:true,root:'studio',api_format:'audio-speech',supported_endpoints:['audio-speech']};
  const data=[
    {...speech,id:'aws-polly/neural',owned_by:'aws-polly'},
    {...speech,id:'uc/jade',owned_by:'uc'},
    {...custom,id:'google/studio',owned_by:'google'},
    {...custom,id:'vertex/studio',owned_by:'vertex'},
    {...speech,id:'google/gemini-2.5-flash-preview-tts',owned_by:'google'},
  ];
  const {models}=mapCatalog({data},config(),{
    'aws-polly/neural':{speech_formats:['wav','pcm','flac']},
    'uc/jade':{speech_formats:['wav']},
    'google/studio':{speech_formats:['mp3','wav']},
    'vertex/studio':{speech_formats:['mp3','pcm']},
    'google/gemini-2.5-flash-preview-tts':{speech_formats:['mp3','wav']},
  });
  assert.deepEqual(models.map(m=>[m.id,m.speechFormats]),[
    ['aws-polly/neural',['pcm']],['uc/jade',['mp3']],['google/studio',['wav']],['vertex/studio',['pcm']],
    ['google/gemini-2.5-flash-preview-tts',['wav']],
  ]);
});
test('Gemini and Vertex speech allow narrowing to WAV or PCM while MiniMax stays MP3-only',()=>{
  const speech={type:'audio',subtype:'speech'} as const;
  const gemini=['gemini-2.5-flash-preview-tts','gemini-2.5-pro-preview-tts','gemini-3.1-flash-tts-preview',
    'gemini-3.8-flash-tts','gemini-3.8-flash-lite-tts'];
  const ids=['google','vertex'].flatMap(provider=>gemini.map(model=>`${provider}/${model}`));
  const minimax='minimax/speech-2.8-hd';
  const data=[...ids,minimax,'other/gemini-2.5-flash-preview-tts','other/speech-2.8-hd','google/custom','minimax/custom']
    .map(id=>({id,...speech}));
  assert.deepEqual(mapCatalog({data},config()).models.map(m=>m.speechFormats),[
    ...ids.map(()=>['wav','pcm']),['mp3'],undefined,undefined,undefined,undefined,
  ]);
  const overrides={
    'google/gemini-2.5-flash-preview-tts':{...speech,speech_formats:['pcm']},
    'vertex/gemini-3.8-flash-tts':{...speech,speech_formats:['wav']},
    [minimax]:{...speech,speech_formats:['flac']},
  } satisfies Parameters<typeof mapCatalog>[2];
  const reviewed=mapCatalog({data},config(),overrides);
  for(const [id,override] of Object.entries(overrides)){
    assert.deepEqual(reviewed.models.find(m=>m.id===id)?.speechFormats,id===minimax?['mp3']:override.speech_formats,id);
  }
});
test('Hyperbolic Melo and registered MiniMax speech stay MP3-only despite incompatible overrides',()=>{
  const speech={type:'audio',subtype:'speech',speech_formats:['wav','mp3']};
  const custom={...speech,custom:true,api_format:'audio-speech',supported_endpoints:['audio-speech']};
  const hyperbolic='hyperbolic/melo-tts',minimax='minimax/speech-studio';
  const data=[
    {...speech,id:hyperbolic,owned_by:'hyperbolic'},
    {...custom,id:'hyperbolic/studio',owned_by:'hyperbolic'},
    {...custom,id:minimax,owned_by:'minimax'},
    {...speech,id:'minimax/unregistered',owned_by:'minimax',speech_formats:['wav']},
    {...speech,id:'other/melo-tts',owned_by:'other',speech_formats:['wav']},
    {...custom,id:'minimax/foreign',owned_by:'other',speech_formats:['wav']},
    {...custom,id:'other/speech-studio',owned_by:'minimax',speech_formats:['pcm']},
    {...custom,id:'minimax/asr',owned_by:'minimax',subtype:'transcription',api_format:'audio-transcriptions',supported_endpoints:['audio-transcriptions']},
    {...custom,id:'minimax/phantom-asr',owned_by:'minimax',subtype:'transcription'},
  ];
  const result=mapCatalog({data},config());
  assert.deepEqual(result.rejections.get('minimax/phantom-asr'),['unsupported-type']);
  assert.deepEqual(result.models.map(m=>[m.id,m.speechFormats]),[
    [hyperbolic,['mp3']],['hyperbolic/studio',['mp3']],[minimax,['mp3']],
    ['minimax/unregistered',['wav']],['other/melo-tts',['wav']],
    ['minimax/foreign',['wav']],['other/speech-studio',['pcm']],['minimax/asr',undefined],
  ]);
  const reviewed=mapCatalog({data},config(),{
    [hyperbolic]:{speech_formats:['flac']},[minimax]:{speech_formats:['pcm','wav']},
  });
  assert.deepEqual(reviewed.models.find(m=>m.id===hyperbolic)?.speechFormats,['mp3']);
  assert.deepEqual(reviewed.models.find(m=>m.id===minimax)?.speechFormats,['mp3']);
});
test('voice adapters advertise only codecs supported by both the gateway and OMP',()=>{
  const cases=[
    ['speechify/simba-3.0',['mp3','wav','aac','pcm']],
    ['lemonfox/lemonfox-tts',['mp3','opus','aac','flac','pcm','wav']],
    ['unreal-speech/unreal-speech-v8',['mp3','pcm']],
    ['rime/coda',['mp3','wav','opus','pcm']],
    ['typecast/ssfm-v31',['mp3','wav']],
    ['camb-ai/mars-8.1-pro',['mp3','wav','flac','aac','pcm']],
    ['smallest-ai/lightning_v3.1_pro',['mp3','wav','pcm']],
    ['google-cloud-tts/cloud-text-to-speech',['mp3','opus','wav','pcm']],
  ] as const;
  const data=cases.map(([id])=>({id,owned_by:id.split('/')[0],type:'audio',subtype:'speech'}));
  const {models}=mapCatalog({data},config());
  assert.deepEqual(models.map(m=>[m.id,m.speechFormats]),cases);
  const narrowed=mapCatalog({data:[{...data[0],speech_formats:['wav','flac']},data[2],
    {...data[4],id:'other/ssfm-v31'}]},config(),{[data[2].id]:{speech_formats:['wav','pcm']}});
  assert.deepEqual(narrowed.models.map(m=>m.speechFormats),[['wav'],['pcm'],undefined]);
});

test('only the four built-in TTS.ai selectors constrain native codecs and honor narrower declarations',()=>{
  const speech={type:'audio',subtype:'speech',owned_by:'tts-ai'};
  const data=['kokoro','piper','vits','melotts'].map(root=>({...speech,id:`tts-ai/${root}`,root}));
  assert.deepEqual(mapCatalog({data},config()).models.map(m=>[m.id,m.speechFormats]),[
    ['tts-ai/kokoro',['mp3','wav','flac']],['tts-ai/piper',['mp3','wav','flac']],
    ['tts-ai/vits',['mp3','wav','flac']],['tts-ai/melotts',['mp3','wav','flac']],
  ]);
  const narrowed=mapCatalog({data:[
    {...data[0],speech_formats:['ogg','wav','pcm']},data[1],
    {...data[2],speech_formats:['flac']},data[3],
  ]},config(),{
    'tts-ai/piper':{speech_formats:['aac','mp3']},
    'tts-ai/vits':{speech_formats:['mp3','flac']},
    'tts-ai/melotts':{speech_formats:['opus','pcm']},
  });
  assert.deepEqual(narrowed.models.map(m=>m.speechFormats),[['wav'],['mp3'],['flac'],['mp3','wav','flac']]);
  const other=mapCatalog({data:[
    {...data[0],custom:true,speech_formats:['opus']},{...data[1],owned_by:'other',speech_formats:['pcm']},
    {...speech,id:'tts-ai/kokoro-preview'},{...speech,id:'other/vits',owned_by:'other'},
    {...data[2],dynamic:true,speech_formats:['wav']},
  ]},config(),{'tts-ai/vits':{speech_formats:['aac']}});
  assert.deepEqual(other.models.map(m=>m.speechFormats),[['opus'],['pcm'],undefined,undefined,['aac']]);
});
test('speech formats are model-specific and Phonon cannot return FLAC',()=>{
  const speech={type:'audio',subtype:'speech'} as const;
  const rows={data:[
    {id:'ollama-local/phonon',...speech},{id:'gtts/default',...speech},
    {id:'qwen-cloud-token-plan/qwen-audio-3.0-tts-plus',...speech},
    {id:'other/qwen-audio-3.0-tts-plus',...speech,speech_formats:['wav']},
    {id:'other/phonon',...speech},{id:'custom',...speech,speech_formats:['wav','unsupported','pcm','wav']},
    {id:'stt',type:'audio',subtype:'transcription',speech_formats:['wav']},
  ]};
  assert.deepEqual(mapCatalog(rows,config()).models.map(m=>[m.id,m.speechFormats]),[
    ['ollama-local/phonon',['wav','pcm']],['gtts/default',['mp3']],
    ['qwen-cloud-token-plan/qwen-audio-3.0-tts-plus',['mp3']],['other/qwen-audio-3.0-tts-plus',['wav']],
    ['other/phonon',undefined],
    ['custom',['wav','pcm']],['stt',undefined],
  ]);
  const {models}=mapCatalog(rows,config(),{'ollama-local/phonon':{...speech,speech_formats:['flac']}});
  assert.deepEqual(models[0].speechFormats,['wav','pcm']);
});
test('preserves explicit empty effort tiers and false capabilities', () => {
  const {models,metadata} = mapCatalog({data:[chat({capabilities:{reasoning:true,tool_calling:false,vision:false,effort_tiers:[]}, input_modalities:['text']})]},config());
  assert.equal(models.length,0);
  const opts = readConfig({...env,OMNIROUTE_REQUIRE_TOOLS:'false'});
  const result = mapCatalog({data:[chat({capabilities:{reasoning:true,tool_calling:false,vision:false,effort_tiers:[]},input_modalities:['text']})]},opts);
  assert.equal(result.models[0].thinking,undefined);
  assert.equal(openAICompat(result.models[0]).supportsReasoningEffort,false);
  assert.equal(result.metadata.get('vendor/chat')?.tools,false);
  assert.equal(result.models[0].supportsTools,false);
  assert.deepEqual(result.models[0].input,['text']);
});
test('direct iAsk Question and Coze bots cannot offer caller-side tools but remain text chats when tools are optional',()=>{
  const question={id:'iask/question',owned_by:'iask',root:'question',type:'chat',input_modalities:['text'],capabilities:{tool_calling:true}};
  const bot={id:'coze-cn/123456789',owned_by:'coze-cn',root:'123456789',type:'chat',input_modalities:['text'],custom:true,dynamic:true};
  const data=[question,bot,{...bot,id:'coze-cn/987654321',root:'987654321',custom:false,capabilities:{tool_calling:true}}];
  const required=mapCatalog({data},config(),{[question.id]:{capabilities:{tool_calling:true}}});
  assert.deepEqual(required.models,[]);
  assert.deepEqual([...required.rejections],data.map(({id})=>[id,['tools-required']]));
  const optional=mapCatalog({data},{...config(),requireTools:false});
  assert.deepEqual(optional.models.map(m=>[m.id,m.api,m.input,m.supportsTools,optional.metadata.get(m.id)?.tools]),
    data.map(({id})=>[id,'openai-completions',['text'],false,false]));
  assert.deepEqual(optional.metadata.get(question.id)?.raw,question);
});
test('Mistral Vibe capability denials apply to ACP catalog rows, not similarly named HTTP rows',()=>{
  const root='mistral-large-4';
  const alias=`mvibe/${root}`, canonical=`mistral-vibe/${root}`, httpId=`mistral/${root}`;
  const acp=chat({id:alias,owned_by:'mistral-vibe',root,parent:null,
    capabilities:{vision:false,tool_calling:false},input_modalities:['text']});
  const http=chat({id:httpId,owned_by:'mistral',root,parent:null,
    capabilities:{vision:true,tool_calling:true},input_modalities:['text','image']});
  const data=[acp,{...acp,id:canonical,parent:alias},http];
  const defaults=mapCatalog({data},config());
  assert.deepEqual(defaults.models.map(({id})=>id),[httpId]);
  assert.deepEqual(defaults.rejections.get(alias),['tools-required']);
  assert.deepEqual(defaults.rejections.get(canonical),['tools-required']);
  const relaxed=mapCatalog({data},readConfig({...env,OMNIROUTE_REQUIRE_TOOLS:'false'}));
  assert.deepEqual(relaxed.models.map(({id,input,supportsTools})=>[id,input,supportsTools]),[
    [alias,['text'],false],[canonical,['text'],false],[httpId,['text','image'],true],
  ]);
  const vibeHttp=mapCatalog({data:data.slice(0,2).map(row=>({
    ...row,capabilities:http.capabilities,input_modalities:http.input_modalities,
  }))},config());
  assert.deepEqual(vibeHttp.models.map(({id,input,supportsTools})=>[id,input,supportsTools]),[
    [alias,['text','image'],true],[canonical,['text','image'],true],
  ]);
});
test('other chat routes keep advertised or unknown tools despite similar iAsk and Coze names',()=>{
  for(const row of [
    {id:'iask/other',owned_by:'iask'}, {id:'iask/question',owned_by:'other'},
    {id:'iask/question',owned_by:'iask',root:'other'}, {id:'iask/question',owned_by:'iask',custom:true},
    {id:'iask/question',owned_by:'iask',parent:'other/question'}, {id:'relay/iask/question',owned_by:'relay'},
    {id:'coze-cn/123',owned_by:'combo'}, {id:'coze-cn/123',owned_by:'coze-cn',root:'456'},
    {id:'coze-cn/relay/123',owned_by:'coze-cn'}, {id:'mirror/coze-cn/123',owned_by:'coze-cn'},
  ]){
    const result=mapCatalog({data:[chat(row)]},config());
    assert.equal(result.models[0]?.supportsTools,true,row.id);
  }
  const unknown=mapCatalog({data:[{id:'iask/question'},{id:'coze-cn/123'}]},config());
  assert.deepEqual(unknown.models.map(m=>[m.id,m.supportsTools]),[['iask/question',undefined],['coze-cn/123',undefined]]);
});
test('converts per-token strings only when numeric per-million fields are absent', () => {
  const {models} = mapCatalog({data:[chat({pricing:{input:0,output:4,prompt:'0.000002',completion:'0.000099',input_cache_read:'0.0000005',input_cache_write:'0.000003'}})]},config());
  assert.deepEqual(models[0].cost,{input:0,output:4,cacheRead:0.5,cacheWrite:3});
});
test('missing cache prices follow the effective input rate on each side of the long-context threshold',()=>{
  const row=chat({pricing:{input:2,output:8,long_context:{threshold:200000,input:4}}});
  for(const input of [2,3]){
    const overrides=input===2?undefined:{'vendor/chat':{pricing:{input:3}}};
    const {models,metadata}=mapCatalog({data:[row]},config(),overrides);
    const expected={input,output:8,cacheRead:input,cacheWrite:input,longContext:{
      inputThreshold:200000,inputThresholdInclusive:false,input:4,output:8,cacheRead:4,cacheWrite:4,
    }};
    assert.deepEqual(models[0].cost,expected);
    const details=metadata.get(row.id)!;
    assert.deepEqual(details.cost,expected);
    assert.deepEqual(details.missingPriceFields,['cacheRead','cacheWrite']);
    assert.deepEqual(details.raw,row);
  }
});
test('explicit tier cache rates beat flat rates and explicit zero is never a missing price',()=>{
  const pricing={input:2,output:8,long_context:{threshold:200000,input:4}};
  const data=[
    chat({id:'read',pricing:{...pricing,cached:0}}),
    chat({id:'write',pricing:{...pricing,cache_creation:0}}),
    chat({id:'tier',pricing:{...pricing,cached:1,cache_creation:3,long_context:{...pricing.long_context,cached:0,cache_creation:0}}}),
    chat({id:'override',pricing:{...pricing,long_context:{...pricing.long_context,cache_creation:5}}}),
  ];
  const {models,metadata}=mapCatalog({data},config(),{override:{pricing:{cached:0,cache_creation:0}}});
  assert.deepEqual(models.map(({id,cost})=>[id,cost.cacheRead,cost.cacheWrite,cost.longContext?.cacheRead,
    cost.longContext?.cacheWrite,metadata.get(id)?.missingPriceFields]),[
    ['read',0,2,0,4,['cacheWrite']],['write',2,0,4,0,['cacheRead']],
    ['tier',1,3,0,0,[]],['override',0,0,0,5,[]],
  ]);
});
test('maps an inclusive long-context tier and inherits omitted rates after flat overrides',()=>{
  const row=chat({pricing:{...chat().pricing,long_context:{threshold:20000,inclusive:true,input:4,cached:0}}});
  const {models,metadata}=mapCatalog({data:[row]},config(),{'vendor/chat':{pricing:{output:7}}});
  const expected={input:2,output:7,cacheRead:0.5,cacheWrite:2.5,longContext:{
    inputThreshold:20000,inputThresholdInclusive:true,input:4,output:7,cacheRead:0,cacheWrite:2.5,
  }};
  assert.deepEqual(models[0].cost,expected);
  assert.deepEqual(metadata.get(row.id)?.cost,expected);
  assert.deepEqual(metadata.get(row.id)?.raw,row);
});
test('exclusive long-context pricing keeps the exact threshold and inherits converted per-token rates',()=>{
  for(const inclusive of [undefined,false]){
    const pricing={prompt:'0.000002',completion:'0.000008',input_cache_read:'0.0000005',
      long_context:{threshold:10000,inclusive,output:12,cache_creation:3}};
    const {models,metadata}=mapCatalog({data:[chat({pricing})]},config());
    assert.deepEqual(models[0].cost.longContext,{
      inputThreshold:10000,inputThresholdInclusive:false,input:2,output:12,cacheRead:0.5,cacheWrite:3,
    });
    assert.deepEqual(metadata.get('vendor/chat')?.missingPriceFields,['cacheWrite']);
  }
});
test('malformed long-context tiers leave the valid flat price intact',()=>{
  const badThresholds=[undefined,null,'10000',true,0,-1,NaN,Infinity];
  const tiers=[...badThresholds.map(threshold=>({threshold,input:4})),{threshold:1,inclusive:'true',input:4},
    {threshold:1,input:4,cached:-1},{threshold:1,input:Infinity},null,[]];
  for(const long_context of tiers){
    const {models}=mapCatalog({data:[chat({pricing:{...chat().pricing,long_context}})]},config());
    assert.deepEqual(models[0].cost,{input:2,output:8,cacheRead:0.5,cacheWrite:2.5});
  }
});
test('a tier cannot turn unknown or variable pricing into an estimate',()=>{
  const pricing={...chat().pricing,long_context:{threshold:10000,input:4,output:12}};
  const {models,metadata}=mapCatalog({data:[
    chat({id:'unknown',pricing:{long_context:pricing.long_context}}),chat({id:'auto/route',pricing}),
    chat({id:'local',pricing}),
  ]},config(),{local:{pricingStatus:'unknown'}});
  assert.deepEqual(models.map(m=>metadata.get(m.id)?.pricingStatus),['unknown','variable','unknown']);
  for(const model of models)assert.deepEqual(model.cost,{input:0,output:0,cacheRead:0,cacheWrite:0});
});
test('credit-metered owners never acquire token estimates, even from overrides or long-context rates',()=>{
  const pricing={...chat().pricing,long_context:{threshold:10000,input:4,output:12}};
  const rows=[chat({id:'primary',owned_by:'kiro',pricing}),chat({id:'alias',owned_by:'kr',pricing}),
    chat({id:'normalized',owned_by:' KiRo ',pricing:undefined})];
  const {models,metadata}=mapCatalog({data:rows},config(),{alias:{pricingStatus:'estimated',pricing:{input:5,output:10}}});
  for(const row of rows){
    const model=models.find(m=>m.id===row.id)!;
    assert.match(model.name,/price unknown.*credit-metered/);
    assert.deepEqual(model.cost,{input:0,output:0,cacheRead:0,cacheWrite:0});
    const details=metadata.get(row.id)!;
    assert.equal(details.pricingStatus,'unknown');
    assert.equal(details.creditMetered,true);
    assert.deepEqual(details.cost,model.cost);
    assert.deepEqual(details.raw,row);
  }
});
test('a kiro-like ID alone does not relabel an explicitly free token-priced row',()=>{
  const row=chat({id:'kiro/free',owned_by:'other',pricing:{input:0,output:0,cached:0,cache_creation:0}});
  const {models,metadata}=mapCatalog({data:[row]},config());
  assert.equal(models[0].name,'kiro/free');
  assert.equal(metadata.get(row.id)?.pricingStatus,'estimated');
  assert.ok(!metadata.get(row.id)?.creditMetered);
});
test('labels unknown and variable prices without claiming zero is free', () => {
  const result = mapCatalog({data:[chat({id:'unknown',pricing:undefined}),chat({id:'auto/fast',owned_by:'combo'}),chat({id:'free',pricing:{input:0,output:0,cached:0,cache_creation:0}})]},config());
  assert.match(result.models[0].name,/price unknown/);
  assert.match(result.models[1].name,/price variable/);
  assert.equal(result.metadata.get('auto/fast')?.pricingStatus,'variable');
  assert.deepEqual(result.models[1].cost,{input:0,output:0,cacheRead:0,cacheWrite:0});
  assert.equal(result.models[2].name,'free');
});
test('applies comma-separated glob include/exclude filters without changing IDs', () => {
  const opts=readConfig({...env,OMNIROUTE_INCLUDE:'vendor/*,auto/*',OMNIROUTE_EXCLUDE:'*/blocked'});
  const {models}=mapCatalog({data:[chat(),chat({id:'vendor/blocked'}),chat({id:'other/x'})]},opts);
  assert.deepEqual(models.map(x=>x.id),['vendor/chat']);
});
test('discovery accepts a genuinely empty catalog and accounts for every locally filtered row',async()=>{
  const opts=readConfig({OMNIROUTE_BASE_URL:'http://127.0.0.1:20128',OMNIROUTE_EXCLUDE:'vendor/hidden'});
  const discover=async(data:unknown[])=>mapCatalog(await fetchCatalog(opts,'fixture-key',
    async()=>Response.json({object:'list',data,has_more:false})),opts);
  const empty=await discover([]);
  assert.deepEqual(empty.models,[]);
  assert.equal(empty.skipped,0);
  assert.equal(empty.metadata.size,0);
  const filtered=await discover([chat({id:'vendor/hidden'}),chat({id:'vendor/no-tools',capabilities:{tool_calling:false}})]);
  assert.deepEqual(filtered.models,[]);
  assert.equal(filtered.metadata.size,0);
  assert.deepEqual([...filtered.rejections],[['vendor/hidden',['exclude']],['vendor/no-tools',['tools-required']]]);
});
test('rejects malformed catalog envelopes, skips malformed and duplicate rows', () => {
  assert.throws(()=>mapCatalog({items:[]},config()),/data array/);
  const malformed = [null, {}, chat({id:42}), chat({id:''}), chat({id:'bad\nname'}), chat({id:'x'.repeat(513)})];
  const result=mapCatalog({data:[...malformed,chat(),chat({type:'audio'}),chat({id:'limits',context_length:-1,max_output_tokens:NaN})]},config());
  assert.deepEqual(result.models.map(x=>x.id),['vendor/chat','limits']);
  assert.equal(result.models[1].contextWindow,8192);
  assert.equal(result.models[1].maxTokens,2048);
  assert.equal(result.skipped,7);
  assert.deepEqual(result.diagnostics.skippedByReason,{
    invalid:6,duplicate:1,include:0,exclude:0,'unsupported-type':0,'tools-required':0,'unsupported-input':0,
  });
  assert.deepEqual([...result.rejections],[['vendor/chat',['duplicate']]]);
  assert.deepEqual(result.diagnostics.fallbacks,{
    chat:{contextWindow:1,maxTokens:1},embedding:{contextWindow:0,maxTokens:0},image:{contextWindow:0,maxTokens:0},
  });
});
test('attributes each skipped row to its first rejection without retaining rejected metadata',()=>{
  const opts=readConfig({...env,OMNIROUTE_INCLUDE:'vendor/*',OMNIROUTE_EXCLUDE:'*/blocked'});
  const result=mapCatalog({data:[
    chat(),
    chat({id:'other/blocked',type:'audio'}),
    chat({id:'vendor/blocked',type:'audio'}),
    {id:'vendor/audio',type:'audio',capabilities:{tool_calling:false}},
    chat({id:'vendor/no-tools',capabilities:{tool_calling:false},input_modalities:['audio']}),
    chat({id:'vendor/no-input',input_modalities:[]}),
    chat({id:'vendor/audio-input',input_modalities:['audio'],private_payload:'not retained'}),
  ]},opts);
  assert.deepEqual(result.models.map(x=>x.id),['vendor/chat']);
  assert.deepEqual([...result.metadata.keys()],['vendor/chat']);
  assert.equal(result.skipped,6);
  assert.deepEqual(result.diagnostics.skippedByReason,{
    invalid:0,duplicate:0,include:1,exclude:1,'unsupported-type':1,'tools-required':1,'unsupported-input':2,
  });
  assert.equal(Object.values(result.diagnostics.skippedByReason).reduce((sum,count)=>sum+count,0),result.skipped);
  assert.deepEqual([...result.rejections],[
    ['other/blocked',['include']],['vendor/blocked',['exclude']],['vendor/audio',['unsupported-type']],
    ['vendor/no-tools',['tools-required']],['vendor/no-input',['unsupported-input']],['vendor/audio-input',['unsupported-input']],
  ]);
  assert.deepEqual(result.diagnostics.fallbacks,{
    chat:{contextWindow:0,maxTokens:0},embedding:{contextWindow:0,maxTokens:0},image:{contextWindow:0,maxTokens:0},
  });
});
test('keeps unique reasons per ID without treating previously rejected rows as accepted duplicates',()=>{
  const id='vendor/retried';
  const accepted=chat({id});
  const result=mapCatalog({data:[
    chat({id,type:'audio'}),
    chat({id,capabilities:{tool_calling:false}}),
    chat({id,capabilities:{tool_calling:false},input_modalities:[]}),
    accepted,
    chat({id,type:'image',pricing:{input:99,output:99}}),
  ]},config());
  assert.deepEqual(result.models.map(x=>[x.id,x.kind,x.cost.input]),[[id,'chat',2]]);
  assert.deepEqual(result.metadata.get(id)?.raw,accepted);
  assert.deepEqual([...result.rejections],[[id,['unsupported-type','tools-required','duplicate']]]);
  assert.equal(result.skipped,4);
  assert.deepEqual(result.diagnostics.skippedByReason,{
    invalid:0,duplicate:1,include:0,exclude:0,'unsupported-type':1,'tools-required':2,'unsupported-input':0,
  });
});
test('input and total ceilings bound context, preserving independent limits for inspection',()=>{
  const result=mapCatalog({data:[
    chat({id:'bounded',context_length:32000,max_input_tokens:10000,max_output_tokens:16000}),
    chat({id:'shorter-total',context_length:8000,max_input_tokens:12000}),
    {id:'input-only',type:'embedding',max_input_tokens:24000,max_output_tokens:1},
    chat({id:'override',max_input_tokens:9000}),
    chat({id:'malformed',max_input_tokens:1.5}),
  ]},config(),{override:{max_input_tokens:12000}});
  assert.deepEqual(result.models.map(m=>[m.id,m.contextWindow,m.maxTokens]),[
    ['bounded',10000,10000],['shorter-total',8000,4096],['input-only',24000,1],
    ['override',9000,4096],['malformed',32000,4096],
  ]);
  assert.deepEqual(result.metadata.get('bounded')?.limits,{
    contextLength:32000,maxInputTokens:10000,maxOutputTokens:16000,contextWindow:10000,maxTokens:10000,
  });
  assert.equal(result.metadata.get('override')?.appliedOverrides?.max_input_tokens,12000);
  assert.equal(result.metadata.get('override')?.limits?.maxInputTokens,9000);
  assert.equal(result.metadata.get('override')?.raw.max_input_tokens,9000);
  assert.equal(result.metadata.get('malformed')?.limits?.maxInputTokens,undefined);
  assert.deepEqual(result.metadata.get('input-only')?.defaultsUsed,[]);
  assert.equal(result.diagnostics.fallbacks.embedding.contextWindow,0);
});
test('counts actual default limits by mapped kind, not explicit values or clamping',()=>{
  const result=mapCatalog({data:[
    {id:'chat-default'},
    chat({id:'chat-explicit',context_length:8192,max_output_tokens:2048}),
    chat({id:'chat-clamped',context_length:64,max_output_tokens:2048}),
    {id:'embed-context',type:'embedding',context_length:0,max_output_tokens:512},
    {id:'embed-output',type:'embedding',context_length:128,max_output_tokens:NaN},
    {id:'image-output',type:'image',context_length:4096},
    {id:'image-context',type:'image',max_output_tokens:1},
    {id:'override-explicit',type:'image'},
  ]},config(),{'override-explicit':{context_length:8192,max_output_tokens:2048}});
  assert.deepEqual(result.diagnostics.fallbacks,{
    chat:{contextWindow:1,maxTokens:1},embedding:{contextWindow:1,maxTokens:1},image:{contextWindow:1,maxTokens:1},
  });
  assert.equal(result.skipped,0);
  assert.equal(result.rejections.size,0);
  assert.deepEqual(result.models.map(x=>[x.id,x.contextWindow,x.maxTokens]),[
    ['chat-default',8192,2048],['chat-explicit',8192,2048],['chat-clamped',64,64],
    ['embed-context',8192,512],['embed-output',128,128],['image-output',4096,2048],
    ['image-context',8192,1],['override-explicit',8192,2048],
  ]);
  assert.deepEqual(result.metadata.get('chat-default')?.defaultsUsed,['context_length=8192','max_output_tokens=2048']);
  assert.deepEqual(result.metadata.get('embed-context')?.defaultsUsed,['context_length=8192']);
  assert.deepEqual(result.metadata.get('embed-output')?.defaultsUsed,['max_output_tokens=2048']);
  assert.deepEqual(result.metadata.get('image-output')?.defaultsUsed,['max_output_tokens=2048']);
  assert.deepEqual(result.metadata.get('image-context')?.defaultsUsed,['context_length=8192']);
  for(const id of ['chat-explicit','chat-clamped','override-explicit'])assert.deepEqual(result.metadata.get(id)?.defaultsUsed,[]);
});
test('authenticated discovery forbids redirects and bounds request time',async()=>{
  let called=false;
  const payload=await fetchCatalog(config(),'safe-key',async(url,init)=>{
    called=true;assert.equal(url,'https://router.example.com/v1/models?limit=500');
    assert.equal(new Headers(init?.headers).get('authorization'),'Bearer safe-key');
    assert.equal(init?.redirect,'error');assert.ok(init?.signal);
    return new Response(JSON.stringify({data:[chat()]}));
  });
  assert.ok(called);assert.equal(payload.data.length,1);
});
test('only a last-good or stale catalog response header signals cached discovery',async()=>{
  const local=readConfig({OMNIROUTE_BASE_URL:'http://127.0.0.1:20128'});
  for(const state of ['last-good','stale','fresh']) {
    const data=[{id:'m'}];
    const result=await fetchCatalog(local,'fixture',async()=>Response.json({data,lastGood:true},{
      headers:{'X-OmniRoute-Catalog':state},
    }));
    assert.deepEqual(result,state==='fresh'?{data}:{data,lastGood:true});
  }
});
test('missing key, HTTP errors, malformed JSON and oversized data fail without credential leakage',async()=>{
  await assert.rejects(()=>fetchCatalog(config(),undefined),/API_KEY/);
  await assert.rejects(()=>fetchCatalog(config(),'secret',async()=>new Response('secret',{status:401})),/^GatewayError: OmniRoute models request failed \(HTTP 401\)/);
  await assert.rejects(()=>fetchCatalog(config(),'secret',async()=>new Response('{')),/valid JSON/);
  await assert.rejects(()=>fetchCatalog(config(),'secret',async()=>new Response('{}',{headers:{'content-length':'99999999'}})),/too large/);
});
test('applies validated overrides before filtering and preserves original gateway metadata',()=>{
  const row=chat({capabilities:{reasoning:true,thinking:true,tool_calling:false,vision:true,effort_tiers:['high']}});
  const result=mapCatalog({data:[row]},config(),{'vendor/chat':{context_length:64000,max_output_tokens:2000,capabilities:{thinking:false,tool_calling:true,vision:false}}});
  assert.equal(result.models.length,1);assert.equal(result.models[0].reasoning,false);assert.equal(result.models[0].supportsTools,true);
  assert.deepEqual(result.models[0].input,['text']);assert.equal(result.models[0].contextWindow,64000);
  assert.deepEqual(result.metadata.get('vendor/chat')?.raw,row);
  assert.equal(result.metadata.get('vendor/chat')?.appliedOverrides?.capabilities?.thinking,false);
});
test('explicit override pricing interpretation wins while missing rates never become known',()=>{
  const result=mapCatalog({data:[chat({id:'auto/test'}),chat({id:'unknown',pricing:undefined})]},config(),{
    'auto/test':{pricingStatus:'estimated',pricing:{input:1,output:2}},unknown:{pricingStatus:'estimated'},
  });
  assert.equal(result.metadata.get('auto/test')?.pricingStatus,'estimated');assert.equal(result.models[0].cost.input,1);
  assert.equal(result.metadata.get('unknown')?.pricingStatus,'unknown');
});
test('native chat identifier is retained regardless of adapter controls',()=>{
  const opts=readConfig({...env,OMNIROUTE_INSPECT_REQUESTS:'false'});
  assert.equal(mapCatalog({data:[chat()]},opts).models[0].api,'openai-completions');
  opts.stickySessions=true;assert.equal(mapCatalog({data:[chat()]},opts).models[0].api,'openai-completions');
});
test('request no-log retains native chat transport',()=>{
  const opts=readConfig({...env,OMNIROUTE_INSPECT_REQUESTS:'false',OMNIROUTE_NO_LOG:'true'});
  assert.equal(opts.noLog,true);assert.equal(mapCatalog({data:[chat()]},opts).models[0].api,'openai-completions');
});
test('reviewed tokenizers cover updated OMP 19.8.10 and OmniRoute 3.8.56 models',()=>{
  const rows=[
    chat({id:'codex/gpt-6.3-astra',owned_by:'codex',root:'gpt-6.3-astra'}),
    chat({id:'cx/gpt-6.3-astra',owned_by:'codex',root:'gpt-6.3-astra'}),
    chat({id:'kimi/kimi-k3.2-flash',owned_by:'kimi',root:'kimi-k3.2-flash'}),
    chat({id:'deepseek/deepseek-v4.1-flash',owned_by:'deepseek',root:'deepseek-v4.1-flash'}),
    chat({id:'gemini/gemini-3.5-flash',owned_by:'gemini',root:'gemini-3.5-flash'}),
  ];
  const mapped=mapCatalog({data:rows},config(),{},{trustedOverrides:true,fresh:true}).models;
  assert.deepEqual(mapped.map(m=>[m.id,m.tokenizer]),[
    ['codex/gpt-6.3-astra','o200k'],
    ['cx/gpt-6.3-astra','o200k'],
    ['kimi/kimi-k3.2-flash','kimi-k2'],
    ['deepseek/deepseek-v4.1-flash','deepseek-v3'],
    ['gemini/gemini-3.5-flash','gemma4'],
  ]);
});
test('override diagnostics audit raw IDs even when mapping filters reject every model',()=>{
  const rows=[{id:'vendor/a'},{id:'vendor/a'},{id:'omniroute/vendor/b'},{id:'vendor/b'},{id:'vendor/no-tools',capabilities:{tool_calling:false}}];
  const overrides={'vendor/a':{name:'Filtered'},'omniroute/vendor/a':{name:'Do not apply'},'omniroute/vendor/b':{},'vendor/no-tools':{},missing:{}};
  const expected={matched:3,unmatched:[{id:'omniroute/vendor/a',suggestedId:'vendor/a'},{id:'missing'}]};
  const filtered=mapCatalog({data:rows},{...config(),exclude:['*']},overrides);
  assert.equal(filtered.models.length,0);assert.deepEqual(filtered.diagnostics.overrides,expected);
  const mapped=mapCatalog({data:rows},config(),overrides);
  assert.deepEqual(mapped.diagnostics.overrides,expected);
  assert.equal(mapped.models.find(row=>row.id==='vendor/a')?.name,'Filtered [price unknown]');
  assert.equal(mapped.models.some(row=>row.id==='omniroute/vendor/a'),false);
  assert.deepEqual(mapCatalog({data:rows},config()).diagnostics.overrides,{matched:0,unmatched:[]});
});
test('catalog failures retain their original errors when body or reader cancellation rejects',async()=>{
  const max=5*1024*1024;
  for(const kind of ['http','length','chunks'] as const){
    let cancelled=0;
    const body=new ReadableStream<Uint8Array>({
      start(controller){controller.enqueue(new Uint8Array(kind==='chunks'?max+1:1));},
      cancel(){cancelled++;return Promise.reject(new Error('private cleanup failure'));},
    });
    const response=new Response(body,kind==='http'?{status:401}:kind==='length'?{headers:{'content-length':String(max+1)}}:{});
    const message=kind==='http'?'OmniRoute models request failed (HTTP 401)':'OmniRoute models response is too large';
    await assert.rejects(fetchCatalog(config(),'private-key',async()=>response),{message});
    assert.equal(cancelled,1);
  }
});
test('catalog rejection does not wait for nonsettling cleanup',async()=>{
  for(const kind of ['http','length','chunks'] as const){
    const body=new ReadableStream<Uint8Array>({
      start(controller){controller.enqueue(new Uint8Array(kind==='chunks'?5*1024*1024+1:1));},
      cancel(){return Promise.withResolvers<void>().promise;},
    });
    const response=new Response(body,kind==='http'?{status:503}:kind==='length'?{headers:{'content-length':'99999999'}}:{});
    let failure:unknown;
    void fetchCatalog(config(),'private-key',async()=>response).catch(error=>{failure=error;});
    // All fixture reads settle immediately; drain their microtasks without awaiting cleanup.
    await nextTurn();
    assert.ok(failure instanceof Error);
    assert.equal(failure.message,kind==='http'?'OmniRoute models request failed (HTTP 503)':'OmniRoute models response is too large');
  }
});
test('catalog deadline settles even when fetch or body ignores cancellation',{timeout:1000},async(t)=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for(const phase of ['fetch','body'] as const){
    let signal:AbortSignal|undefined;
    let cancelled=false;
    const body=new ReadableStream<Uint8Array>({cancel(){cancelled=true;return new Promise(()=>{});}});
    const fetchImpl:typeof fetch=async(_url,init)=>{
      signal=init?.signal ?? undefined;
      return phase==='fetch'?new Promise(()=>{}):new Response(body);
    };
    const pending=fetchCatalog({...config(),timeoutMs:10},'fixture-key',fetchImpl);
    const rejected=assert.rejects(pending,/timeout/);
    await nextTurn();
    t.mock.timers.tick(10);
    await rejected;
    assert.equal(signal?.aborted,true);
    if(phase==='body')assert.equal(cancelled,true);
  }
});

test('codex aliases inherit Responses transport along cycle-guarded parent chains without breaking overrides or chat-only rows',()=>{
  const data=[
    chat({id:'cx/gpt-6.2-sol',owned_by:'codex',root:'gpt-6.2-sol',api_format:'responses',supported_endpoints:['responses']}),
    chat({id:'codex/gpt-6.2-sol',owned_by:'codex',root:'gpt-6.2-sol',parent:'cx/gpt-6.2-sol'}),
    chat({id:'gpt-6.2-sol',owned_by:'codex',root:'gpt-6.2-sol',parent:'codex/gpt-6.2-sol'}),
    chat({id:'codex/explicit-chat',owned_by:'codex',root:'gpt-6.2-sol',parent:'cx/gpt-6.2-sol',api_format:'chat'}),
    chat({id:'codex/cycle-a',owned_by:'codex',parent:'codex/cycle-b'}),
    chat({id:'codex/cycle-b',owned_by:'codex',parent:'codex/cycle-a'}),
    chat({id:'foreign/gpt-6.2-sol',owned_by:'openrouter',root:'gpt-6.2-sol',parent:'cx/gpt-6.2-sol'}),
    chat({id:'codex/custom-child',owned_by:'codex',root:'gpt-6.2-sol',parent:'cx/gpt-6.2-sol',custom:true}),
  ];
  const {models}=mapCatalog({data},config(),{'gpt-6.2-sol':{api:'openai-completions'}});
  assert.deepEqual(models.map(m=>[m.id,m.api]),[
    ['cx/gpt-6.2-sol','openai-responses'],
    ['codex/gpt-6.2-sol','openai-responses'],
    ['gpt-6.2-sol','openai-completions'],
    ['codex/explicit-chat','openai-completions'],
    ['codex/cycle-a','openai-completions'],
    ['codex/cycle-b','openai-completions'],
    ['foreign/gpt-6.2-sol','openai-completions'],
    ['codex/custom-child','openai-completions'],
  ]);
});

test('a larger gateway input ceiling preserves the standard chat window and bounds the extended one',()=>{
  const tiers={context_window:272000,max_context_window:872000,context_length:872000,max_output_tokens:128000};
  const {models,metadata}=mapCatalog({data:[
    chat({...tiers,id:'codex/gpt-6.3-astra',max_input_tokens:872000}),
    chat({...tiers,id:'partial',max_input_tokens:500000}),
    chat({...tiers,id:'standard-only',max_input_tokens:272000}),
    chat({...tiers,id:'restricted',max_input_tokens:64000}),
    chat({...tiers,id:'short-total',context_length:64000}),
    chat({id:'smaller',context_length:64000,max_context_window:32000}),
    chat({id:'invalid',context_window:-1,max_context_window:2147483648}),
    {id:'embedding',type:'embedding',...tiers,max_input_tokens:872000},
  ]},config());
  assert.deepEqual(models.map(m=>[m.id,m.contextWindow,m.maxContextWindow]),[
    ['codex/gpt-6.3-astra',272000,872000],['partial',272000,500000],['standard-only',272000,undefined],
    ['restricted',64000,undefined],['short-total',64000,undefined],['smaller',64000,undefined],
    ['invalid',32000,undefined],['embedding',872000,undefined],
  ]);
  assert.equal(models[3].maxTokens,64000);
  assert.deepEqual(metadata.get('codex/gpt-6.3-astra')?.limits,{
    contextLength:872000,maxInputTokens:872000,maxOutputTokens:128000,contextWindow:272000,maxTokens:128000,
  });
});

test('explicit window overrides take precedence over discovered tiers without lifting a gateway input cap',()=>{
  const row=chat({context_window:8000,max_context_window:32000,max_input_tokens:24000});
  const project=(override:object)=>mapCatalog({data:[row]},config(),{[row.id]:override},modelEvidence).models[0];
  const pinned=project({context_length:12000,max_context_window:20000});
  assert.equal(pinned.contextWindow,12000);
  assert.equal(pinned.maxContextWindow,20000);
  assert.equal(project({max_input_tokens:16000}).maxContextWindow,16000);
  assert.equal(project({max_input_tokens:32000}).maxContextWindow,24000);
});

test('only a matching chat parent supplies missing window tiers, within the child limits',()=>{
  const parent=chat({id:'cx/example',owned_by:'codex',root:'example',context_window:8000,max_context_window:32000});
  const child=chat({id:'codex/example',owned_by:'codex',root:'example',parent:parent.id,max_input_tokens:16000});
  const {models}=mapCatalog({data:[child,parent,{...child,id:'custom',custom:true},
    {...child,id:'different',root:'other'},{...child,id:'foreign',owned_by:'other'},
    {...child,id:'own',context_window:4000,max_context_window:12000},
    {...child,id:'input-only',context_length:undefined},
    {...child,id:'unknown',context_length:undefined,max_input_tokens:undefined},
    {...child,id:'override'}]},config(),{override:{context_length:6000}});
  assert.deepEqual(models.map(m=>[m.id,m.contextWindow,m.maxContextWindow]),[
    ['codex/example',8000,16000],['cx/example',8000,32000],['custom',16000,undefined],
    ['different',16000,undefined],['foreign',16000,undefined],['own',4000,12000],
    ['input-only',8000,16000],['unknown',8192,undefined],['override',6000,16000],
  ]);
});

test('a bare or effort alias can follow an explicit parent chain but cannot invent a tier from its name',()=>{
  const root='gpt-6.3-astra';
  const base={owned_by:'codex',root,context_length:872000,max_input_tokens:872000};
  const parent={...base,id:`cx/${root}`,context_window:272000,max_context_window:872000};
  const canonical={...base,id:`codex/${root}`,parent:parent.id};
  const bare={...base,id:root,parent:canonical.id};
  const variant={...base,id:`codex/${root}-high`,parent:canonical.id,max_input_tokens:500000};
  const {models}=mapCatalog({data:[bare,canonical,parent,variant,{...variant,id:'codex/custom',custom:true},
    {...variant,id:`codex/${root}-max`,parent:null},{...variant,id:'cx/unrelated',root:'other'}]},config());
  assert.deepEqual(models.map(m=>[m.contextWindow,m.maxContextWindow]),[
    [272000,872000],[272000,872000],[272000,872000],[272000,500000],
    [500000,undefined],[500000,undefined],[500000,undefined],
  ]);
});

test('a declared extended output allowance survives a small standard window and respects saved limits',()=>{
  const row=chat({id:'relay/tiers',context_window:8192,context_length:128000,max_input_tokens:128000,
    max_context_window:128000,max_output_tokens:32768});
  const mapped=mapCatalog({data:[row]},config());
  assert.equal(mapped.models[0].maxTokens,32768);
  const limited=mapCatalog({data:[row]},config(),{[row.id]:{max_context_window:16000}},modelEvidence);
  assert.equal(limited.models[0].maxTokens,16000);
  assert.equal(limited.metadata.get(row.id)?.limits?.maxTokens,16000);
});

test('bundled Codex standards can split but never expand an exact gateway capacity',()=>{
  const base={owned_by:'codex',api_format:'responses',context_length:872000,max_input_tokens:872000};
  const mapped=mapCatalog({data:[
    {...base,id:'codex/gpt-6.2-astra'}, {...base,id:'cx/gpt-6.2-sol',max_input_tokens:500000},
    {...base,id:'cx/gpt-6.1-sol',max_input_tokens:640000}, {...base,id:'cx/gpt-6.1-terra',context_window:600000,max_context_window:700000},
    {...base,id:'cx/gpt-6-astra',custom:true}, {...base,id:'codex/gpt-6.3-astra',root:'other'},
    {...base,id:'codex/gpt-5.6-sol',owned_by:'combo'}, {...base,id:'cx/unknown'},
    {...base,id:'cx/gpt-6.2-astra',context_length:undefined,max_input_tokens:undefined},
  ]},config(),{}, {...modelEvidence,codexStandard:id=>id.endsWith('astra')?272000:500000});
  assert.deepEqual(mapped.models.map(m=>[m.contextWindow,m.maxContextWindow]),[
    [272000,872000],[500000,undefined],[500000,640000],[600000,700000],
    [872000,undefined],[872000,undefined],[872000,undefined],[872000,undefined],[8192,undefined],
  ]);
  const exact={...base,id:'codex/gpt-6.2-astra'};
  const cached=mapCatalog({lastGood:true,data:[exact]},config(),{},{...modelEvidence,fresh:false,codexStandard:()=>272000});
  assert.equal(cached.models[0].contextWindow,272000);
  assert.equal(cached.models[0].maxContextWindow,872000);
  const duplicate=mapCatalog({data:[exact,exact]},config(),{},{...modelEvidence,codexStandard:()=>272000});
  assert.equal(duplicate.models[0].contextWindow,872000);
  assert.equal(duplicate.models[0].maxContextWindow,undefined);
  const completions=mapCatalog({data:[
    {id:'codex/gpt-6.2-astra',owned_by:'codex',context_length:872000,max_input_tokens:872000},
    {id:'codex/gpt-6.2-sol',owned_by:'codex',context_length:872000,max_input_tokens:872000},
  ]},config(),{},{...modelEvidence,codexStandard:id=>id.endsWith('astra')?272000:500000});
  assert.deepEqual(completions.models.map(m=>[m.api,m.contextWindow,m.maxContextWindow,m.supportsFast]),[
    ['openai-completions',272000,872000,undefined],
    ['openai-completions',500000,872000,undefined],
  ]);
});

test('a maximum alone cannot establish a default window, and a smaller input limit remains authoritative',()=>{
  const {models}=mapCatalog({data:[{id:'unknown',max_context_window:500000},
    {id:'capped',context_window:8000,context_length:16000,max_context_window:64000,max_input_tokens:12000}]},
    config(),{capped:{context_length:50000,max_input_tokens:50000,max_context_window:51000}},modelEvidence);
  assert.deepEqual(models.map(m=>[m.contextWindow,m.maxContextWindow]),[[8192,undefined],[12000,undefined]]);
});

test('untyped non-chat rows inherit canonical sibling type or skip cleanly instead of mapping as chat',()=>{
  const data=[
    {id:'jina-ai/jina-clip-v2',owned_by:'jina-ai',type:'embedding',custom:true},
    {id:'jina/jina-clip-v2',owned_by:'jina-ai',parent:null,capabilities:{tool_calling:true,reasoning:true}},
    {id:'jina-ai/jina-colbert-v2',owned_by:'jina-ai',type:'embedding',custom:true},
    {id:'jina/jina-colbert-v2',owned_by:'jina-ai',parent:null},
    {id:'vendor-canon/chat-x',owned_by:'vendor-canon',type:'chat',custom:true,api_format:'responses',supported_endpoints:['responses']},
    {id:'vendor-alias/chat-x',owned_by:'vendor-canon',parent:null},
    {id:'openai/gpt-realtime-2025-08-28',owned_by:'openai'},
    {id:'openai/gpt-audio-mini',owned_by:'openai'},
    {id:'openai/gpt-live-transcribe',owned_by:'openai'},
    {id:'openai/gpt-transcribe',owned_by:'openai'},
    {id:'openai/gpt-4o-mini-tts-2025-12-15',owned_by:'openai'},
    {id:'openai/gpt-4o-transcribe-diarize',owned_by:'openai'},
    {id:'gemini/gemini-live-2.5-flash',owned_by:'gemini'},
    {id:'gemini/aqa',owned_by:'gemini'},
    {id:'openai/gpt-4o',owned_by:'openai'},
  ];
  const result=mapCatalog({data},config());
  assert.deepEqual(result.models.map(m=>[m.id,m.kind,m.api]),[
    ['jina-ai/jina-clip-v2','embedding','openai-embeddings'],['jina/jina-clip-v2','embedding','openai-embeddings'],
    ['jina-ai/jina-colbert-v2','embedding','openai-embeddings'],['jina/jina-colbert-v2','embedding','openai-embeddings'],
    ['vendor-canon/chat-x','chat','openai-responses'],['vendor-alias/chat-x','chat','openai-completions'],
    ['openai/gpt-4o','chat','openai-completions'],
  ]);
  for(const skipped of ['openai/gpt-realtime-2025-08-28','openai/gpt-audio-mini','openai/gpt-live-transcribe',
    'openai/gpt-transcribe','openai/gpt-4o-mini-tts-2025-12-15','openai/gpt-4o-transcribe-diarize',
    'gemini/gemini-live-2.5-flash','gemini/aqa']){
    assert.deepEqual(result.rejections.get(skipped),['unsupported-type'],skipped);
  }
  const overridden=mapCatalog({data:[{id:'openai/gpt-4o-mini-tts-2025-12-15',owned_by:'openai'}]},config(),{
    'openai/gpt-4o-mini-tts-2025-12-15':{api:'openai-speech'},
  });
  assert.deepEqual(overridden.models.map(m=>[m.id,m.kind,m.api]),[['openai/gpt-4o-mini-tts-2025-12-15','tts','openai-speech']]);
});

test('fixedSpeechFormats enforces restricted codecs across OmniRoute 3.8.56 speech providers',()=>{
  const speech={type:'audio',subtype:'speech'};
  const data=[
    {...speech,id:'flexai/Kokoro-82M',owned_by:'flexai'},
    {...speech,id:'inworld/inworld-tts-2',owned_by:'inworld'},
    {...speech,id:'inworld/inworld-tts-1.5-mini',owned_by:'inworld'},
    {...speech,id:'xiaomi-mimo/mimo-v2.5-tts',owned_by:'xiaomi-mimo'},
    {...speech,id:'xiaomi-mimo/mimo-v2.5-tts-voicedesign',owned_by:'xiaomi-mimo'},
    {...speech,id:'xiaomi-mimo/mimo-v2.5-tts-voiceclone',owned_by:'xiaomi-mimo'},
    {...speech,id:'minimax-cn/speech-2.8-hd',owned_by:'minimax-cn'},
    {...speech,id:'minimax-cn/speech-2.8-turbo',owned_by:'minimax-cn'},
    {...speech,id:'minimax-cn/custom-voice',owned_by:'minimax-cn',custom:true},
    {...speech,id:'coqui/tts_models/en/ljspeech/tacotron2-DDC',owned_by:'coqui'},
    {...speech,id:'cartesia/sonic-2',owned_by:'cartesia'},
    {...speech,id:'cartesia/sonic-3',owned_by:'cartesia'},
  ];
  assert.deepEqual(mapCatalog({data},config()).models.map(m=>[m.id,m.speechFormats]),[
    ['flexai/Kokoro-82M',['wav']],
    ['inworld/inworld-tts-2',['mp3','wav','opus','pcm']],
    ['inworld/inworld-tts-1.5-mini',['mp3','wav','opus','pcm']],
    ['xiaomi-mimo/mimo-v2.5-tts',['mp3','wav']],
    ['xiaomi-mimo/mimo-v2.5-tts-voicedesign',['mp3','wav']],
    ['xiaomi-mimo/mimo-v2.5-tts-voiceclone',['mp3','wav']],
    ['minimax-cn/speech-2.8-hd',['mp3']],
    ['minimax-cn/speech-2.8-turbo',['mp3']],
    ['minimax-cn/custom-voice',['mp3']],
    ['coqui/tts_models/en/ljspeech/tacotron2-DDC',['wav']],
    ['cartesia/sonic-2',['mp3','wav']],
    ['cartesia/sonic-3',['mp3','wav']],
  ]);
});

test('marks router models with native compat.modelRouter and variable pricing',()=>{
  const routers=['auto/best','combo/work','openrouter/openrouter/auto-code','openrouter/openrouter/auto-beta',
    'openrouter/typesafe/jev-router','openrouter/nvidia/switchyard'];
  const {models,metadata}=mapCatalog({data:routers.map(id=>chat({id,pricing:undefined}))},config());
  for(const model of models){
    assert.equal(openAICompat(model).modelRouter,true,model.id);
    assert.equal(metadata.get(model.id)?.pricingStatus,'variable',model.id);
    assert.match(model.name,/\[price variable\]/,model.id);
  }
});

test('supports snapcompactShape, premiumMultiplier, encryptedReasoningTrace, signingEndpoint, serverCompaction and opt-in Codex websockets',()=>{
  const claude=chat({id:'cc/claude-sonnet-5-6',owned_by:'claude',root:'claude-sonnet-5-6',api_format:'messages',supported_endpoints:['messages']});
  const haikuOld=chat({id:'cc/claude-haiku-4-5-20251001',owned_by:'claude',root:'claude-haiku-4-5-20251001',api_format:'messages',supported_endpoints:['messages']});
  const zai=chat({id:'zai/glm-5.3-flash',owned_by:'zai',root:'glm-5.3-flash'});
  const subq=chat({id:'subq/subq-snap-1.3',owned_by:'subq',root:'subq-snap-1.3'});
  const copilot=chat({id:'gh/gpt-6-luna',owned_by:'github',root:'gpt-6-luna',premium_multiplier:0.33});
  const codex=chat({id:'cx/gpt-6.2-sol',owned_by:'codex',root:'gpt-6.2-sol',api_format:'responses',supported_endpoints:['responses']});
  const otherResp=chat({id:'relay/resp',owned_by:'relay',api_format:'responses',supported_endpoints:['responses']});
  const overrides={
    [claude.id]:{server_compaction:true,snapcompact_shape:{variant:'8x8u-bw',frameSize:768}},
    [haikuOld.id]:{server_compaction:true},
    [zai.id]:{api:'anthropic-messages' as const,server_compaction:true},
    [copilot.id]:{premium_multiplier:1.5},
  };
  const wsConfig=readConfig({...env,OMNIROUTE_CODEX_WEBSOCKETS:'true',OMNIROUTE_MANAGEMENT_API:'true',OMNIROUTE_BACKGROUND_PRIORITY:'true'});
  assert.equal(wsConfig.codexWebsockets,true);
  assert.equal(wsConfig.managementApi,true);
  assert.equal(wsConfig.backgroundPriority,true);
  assert.equal(usesChatControls({...config(),inspectRequests:false,backgroundPriority:true}),true);
  assert.equal(usesChatControls({...config(),inspectRequests:false,backgroundPriority:false}),false);

  const {models}=mapCatalog({data:[claude,haikuOld,zai,subq,copilot,codex,otherResp]},wsConfig,overrides,modelEvidence);
  const byId=new Map(models.map(m=>[m.id,m]));
  assert.deepEqual(byId.get(claude.id)?.compat,{signingEndpoint:true,supportsServerCompaction:true});
  assert.deepEqual(byId.get(claude.id)?.remoteCompaction,{api:'anthropic-messages',enabled:true});
  for(const row of [haikuOld,zai,codex])assert.equal(byId.get(row.id)?.remoteCompaction,undefined);
  for(const evidence of [{fresh:false,trustedOverrides:true},{fresh:true,trustedOverrides:false}]){
    assert.equal(mapCatalog({data:[claude]},wsConfig,overrides,evidence).models[0].remoteCompaction,undefined);
  }
  assert.deepEqual(byId.get(claude.id)?.snapcompactShape,{variant:'8x8u-bw',frameSize:768});
  assert.deepEqual(byId.get(haikuOld.id)?.compat,{signingEndpoint:true});
  assert.equal(byId.get(zai.id)?.compat,undefined);
  assert.equal(openAICompat(byId.get(subq.id)!).encryptedReasoningTrace,true);
  assert.equal(byId.get(copilot.id)?.premiumMultiplier,1.5);
  assert.equal(byId.get(codex.id)?.preferWebsockets,true);
  assert.equal(byId.get(otherResp.id)?.preferWebsockets,false);

  const defaults=mapCatalog({data:[copilot,codex]},config());
  assert.equal(defaults.models[0].premiumMultiplier,0.33);
  assert.equal(defaults.models[1].preferWebsockets,false);
});

test('GLM and Z.AI share tokenizer assignments but not owner, transport or effort evidence',()=>{
  const root='glm-5.4';
  for(const [owner,other] of [['zai','glm'],['glm','zai']]){
    const base=chat({id:`${owner}/${root}`,owned_by:owner,root,type:'chat',api_format:'responses',
      capabilities:{reasoning:true,effort_tiers:['low','high','max'],tool_calling:true}});
    const child=chat({id:`${other}/${root}`,owned_by:other,root,parent:base.id,capabilities:{reasoning:true,tool_calling:true}});
    const {models}=mapCatalog({data:[base,child]},config(),{},modelEvidence);
    assert.deepEqual(models.map(m=>[m.id,m.api,m.tokenizer,m.thinking?.efforts]),[
      [base.id,'openai-responses','glm5',['low','high','max']],[child.id,'openai-completions',undefined,undefined],
    ]);
    const mismatch=mapCatalog({data:[{...base,owned_by:other}]},config(),{},modelEvidence);
    assert.equal(mismatch.models[0].tokenizer,undefined);
  }
});
test('reviewed tokenizers include zai/glm, anthropic 4-5, codex 5.6-terra, gemini 3.7/3.8 & gemma-4, highspeed, qwen-cloud cross-hosted, openai and gh',()=>{
  const rows=[
    chat({id:'zai/glm-5.3-flash',owned_by:'zai',root:'glm-5.3-flash'}),
    chat({id:'zai/glm-5.4',owned_by:'zai',root:'glm-5.4'}),
    chat({id:'glm/glm-5.3-flashx',owned_by:'glm',root:'glm-5.3-flashx'}),
    chat({id:'anthropic/claude-opus-4-5-20251101',owned_by:'anthropic',root:'claude-opus-4-5-20251101'}),
    chat({id:'codex/gpt-5.6-terra',owned_by:'codex',root:'gpt-5.6-terra',parent:'cx/gpt-5.6-terra'}),
    chat({id:'cx/gpt-5.6-terra',owned_by:'codex',root:'gpt-5.6-terra'}),
    chat({id:'gemini/gemini-3.7-flash',owned_by:'gemini',root:'gemini-3.7-flash'}),
    chat({id:'gemini/gemini-3.8-flash',owned_by:'gemini',root:'gemini-3.8-flash'}),
    chat({id:'gemini/gemma-4-31b-it',owned_by:'gemini',root:'gemma-4-31b-it'}),
    chat({id:'kimi/kimi-k2.7-code-highspeed',owned_by:'kimi',root:'kimi-k2.7-code-highspeed'}),
    chat({id:'minimax/MiniMax-M2.7-highspeed',owned_by:'minimax',root:'MiniMax-M2.7-highspeed'}),
    chat({id:'qct/glm-5.2',owned_by:'qwen-cloud-token-plan',root:'glm-5.2'}),
    chat({id:'qwc/deepseek-v4-flash',owned_by:'qwen-cloud',root:'deepseek-v4-flash'}),
    chat({id:'openai/gpt-5.3-codex',owned_by:'openai',root:'gpt-5.3-codex'}),
    chat({id:'gh/gpt-6-luna',owned_by:'github',root:'gpt-6-luna'}),
  ];
  const {models}=mapCatalog({data:rows},config(),{},modelEvidence);
  assert.deepEqual(models.map(m=>[m.id,m.tokenizer]),[
    ['zai/glm-5.3-flash','glm5'],['zai/glm-5.4','glm5'],['glm/glm-5.3-flashx','glm5'],
    ['anthropic/claude-opus-4-5-20251101','claude-v3'],
    ['codex/gpt-5.6-terra','o200k'],['cx/gpt-5.6-terra','o200k'],
    ['gemini/gemini-3.7-flash','gemma4'],['gemini/gemini-3.8-flash','gemma4'],['gemini/gemma-4-31b-it','gemma4'],
    ['kimi/kimi-k2.7-code-highspeed','kimi-k2'],['minimax/MiniMax-M2.7-highspeed','minimax'],
    ['qct/glm-5.2','glm5'],['qwc/deepseek-v4-flash','deepseek-v3'],
    ['openai/gpt-5.3-codex','o200k'],['gh/gpt-6-luna','o200k'],
  ]);
});

test('forwards sideTurnCache and omitMaxOutputTokens from trusted fresh overrides onto chat models including combos and unpriced routes',()=>{
  const rows=[
    chat({id:'combo/work',owned_by:'combo',pricing:undefined}),
    chat({id:'ollama/proxy',owned_by:'ollama',pricing:undefined}),
    chat({id:'cc/claude-sonnet-5-6',owned_by:'claude'}),
  ];
  const overrides={
    'combo/work':{side_turn_cache:'never' as const},
    'ollama/proxy':{side_turn_cache:'turn-end' as const,omit_max_output_tokens:true},
    'cc/claude-sonnet-5-6':{side_turn_cache:'always' as const,omit_max_output_tokens:false},
  };
  const trusted=mapCatalog({data:rows},config(),overrides,modelEvidence).models;
  assert.deepEqual(trusted.map(m=>[m.id,m.sideTurnCache,m.omitMaxOutputTokens]),[
    ['combo/work','never',undefined],
    ['ollama/proxy','turn-end',true],
    ['cc/claude-sonnet-5-6','always',false],
  ]);
  for(const proof of [{trustedOverrides:false,fresh:true},{trustedOverrides:true,fresh:false},undefined]){
    const gated=mapCatalog({data:rows},config(),overrides,proof).models;
    for(const model of gated){
      assert.equal(model.sideTurnCache,undefined);
      assert.equal(model.omitMaxOutputTokens,undefined);
    }
  }
});

test('live tokenizer polish covers github dotted Claude 5.x, unknown-priced direct models, codex bare aliases, zai GLM-4.x, openai snapshots/healthcare and gemini variants',()=>{
  const rows=[
    chat({id:'gh/claude-opus-5.5',owned_by:'github',root:'claude-opus-5.5'}),
    chat({id:'github/claude-opus-5.6',owned_by:'github',root:'claude-opus-5.6'}),
    chat({id:'gh/claude-sonnet-5.5',owned_by:'github',root:'claude-sonnet-5.5'}),
    chat({id:'github/claude-sonnet-5.6',owned_by:'github',root:'claude-sonnet-5.6'}),
    chat({id:'gh/claude-haiku-5.5',owned_by:'github',root:'claude-haiku-5.5'}),
    chat({id:'gh/claude-haiku-5.6',owned_by:'github',root:'claude-haiku-5.6'}),
    chat({id:'gh/claude-fable-5.1',owned_by:'github',root:'claude-fable-5.1'}),
    chat({id:'github/claude-fable-5.2',owned_by:'github',root:'claude-fable-5.2'}),
    chat({id:'gh/gemini-helium',owned_by:'github',root:'gemini-helium'}),
    chat({id:'github/kimi-k3.1-pro',owned_by:'github',root:'kimi-k3.1-pro'}),
    // Unpriced (pricingStatus === 'unknown') direct row must still receive reviewedTokenizer.
    chat({id:'gemini/gemini-4-helium',owned_by:'gemini',root:'gemini-4-helium',pricing:undefined}),
    chat({id:'gemini/gemini-flash-latest',owned_by:'gemini',root:'gemini-flash-latest'}),
    chat({id:'gemini/gemini-flash-lite-latest',owned_by:'gemini',root:'gemini-flash-lite-latest'}),
    chat({id:'gemini/gemini-pro-latest',owned_by:'gemini',root:'gemini-pro-latest'}),
    chat({id:'gemini/gemini-2.5-computer-use-preview-10-2025',owned_by:'gemini',root:'gemini-2.5-computer-use-preview-10-2025'}),
    chat({id:'gemini/gemini-omni-flash-preview',owned_by:'gemini',root:'gemini-omni-flash-preview'}),
    chat({id:'gemini/deep-research-preview-04-2026',owned_by:'gemini',root:'deep-research-preview-04-2026'}),
    chat({id:'gemini/gemini-robotics-er-2-preview',owned_by:'gemini',root:'gemini-robotics-er-2-preview'}),
    // Codex bare aliases + codex-auto-review + gpt-reserve
    chat({id:'gpt-6.2-sol',owned_by:'codex',root:'gpt-6.2-sol',parent:'codex/gpt-6.2-sol'}),
    chat({id:'gpt-6.2-astra',owned_by:'codex',root:'gpt-6.2-astra',parent:'cx/gpt-6.2-astra'}),
    chat({id:'gpt-6-astra',owned_by:'codex',root:'gpt-6-astra',parent:null}),
    chat({id:'gpt-6.1-sol',owned_by:'cx',root:'gpt-6.1-sol',parent:null}),
    chat({id:'gpt-5.6-luna',owned_by:'codex',root:'gpt-5.6-luna',parent:'codex/gpt-5.6-luna'}),
    chat({id:'codex-auto-review',owned_by:'codex',root:'codex-auto-review',parent:'cx/codex-auto-review'}),
    chat({id:'cx/codex-auto-review',owned_by:'codex',root:'codex-auto-review'}),
    chat({id:'codex/gpt-reserve',owned_by:'codex',root:'gpt-reserve',parent:'cx/gpt-reserve'}),
    // Z.AI GLM-5.3 legal + GLM-4.x
    chat({id:'zai/glm-5.3-flashx-legal',owned_by:'zai',root:'glm-5.3-flashx-legal'}),
    chat({id:'zai/glm-4.7',owned_by:'zai',root:'glm-4.7'}),
    chat({id:'zai/glm-4.6',owned_by:'zai',root:'glm-4.6'}),
    chat({id:'zai/glm-4.5-air',owned_by:'zai',root:'glm-4.5-air'}),
    // OpenAI healthcare + dated snapshots + chat-latest + search-api
    chat({id:'openai/gpt-6.3-astra-healthcare',owned_by:'openai',root:'gpt-6.3-astra-healthcare'}),
    chat({id:'openai/gpt-5.5-2026-04-23',owned_by:'openai',root:'gpt-5.5-2026-04-23'}),
    chat({id:'openai/gpt-5.4-mini-2026-03-17',owned_by:'openai',root:'gpt-5.4-mini-2026-03-17'}),
    chat({id:'openai/gpt-5.2-2025-12-11',owned_by:'openai',root:'gpt-5.2-2025-12-11'}),
    chat({id:'openai/gpt-5.1-2025-11-13',owned_by:'openai',root:'gpt-5.1-2025-11-13'}),
    chat({id:'openai/gpt-4.1-2025-04-14',owned_by:'openai',root:'gpt-4.1-2025-04-14'}),
    chat({id:'openai/gpt-4o-2024-11-20',owned_by:'openai',root:'gpt-4o-2024-11-20'}),
    chat({id:'openai/gpt-5-chat-latest',owned_by:'openai',root:'gpt-5-chat-latest'}),
    chat({id:'openai/gpt-5-search-api-2025-10-14',owned_by:'openai',root:'gpt-5-search-api-2025-10-14'}),
    // Negative cases: variable pricing, wrong owner, custom bare codex, non-date suffix
    chat({id:'auto/gpt-6.2-sol',owned_by:'combo',pricing:undefined}),
    chat({id:'gpt-6.2-sol',owned_by:'openrouter',root:'gpt-6.2-sol',custom:true}),
    chat({id:'openai/gpt-5.5-custom',owned_by:'openai',root:'gpt-5.5-custom'}),
  ];
  const mapped=mapCatalog({data:rows},config(),{},modelEvidence);
  const byId=new Map(mapped.models.map(m=>[m.id,m.tokenizer]));
  assert.equal(byId.get('gh/claude-opus-5.5'),'claude-v5');
  assert.equal(byId.get('github/claude-opus-5.6'),'claude-v5');
  assert.equal(byId.get('gh/claude-sonnet-5.5'),'claude-v5-sonnet');
  assert.equal(byId.get('github/claude-sonnet-5.6'),'claude-v5-sonnet');
  assert.equal(byId.get('gh/claude-haiku-5.5'),'claude-v5-sonnet');
  assert.equal(byId.get('gh/claude-haiku-5.6'),'claude-v5-sonnet');
  assert.equal(byId.get('gh/claude-fable-5.1'),'claude-v5-sonnet');
  assert.equal(byId.get('github/claude-fable-5.2'),'claude-v5-sonnet');
  assert.equal(byId.get('gh/gemini-helium'),'gemini4');
  assert.equal(byId.get('github/kimi-k3.1-pro'),'kimi-k2');
  assert.equal(byId.get('gemini/gemini-4-helium'),'gemini4');
  assert.equal(mapped.metadata.get('gemini/gemini-4-helium')?.pricingStatus,'unknown');
  assert.equal(byId.get('gemini/gemini-flash-latest'),'gemma3');
  assert.equal(byId.get('gemini/gemini-flash-lite-latest'),'gemma3');
  assert.equal(byId.get('gemini/gemini-pro-latest'),'gemma3');
  assert.equal(byId.get('gemini/gemini-2.5-computer-use-preview-10-2025'),'gemma3');
  assert.equal(byId.get('gemini/gemini-omni-flash-preview'),'gemma4');
  assert.equal(byId.get('gemini/deep-research-preview-04-2026'),'gemma4');
  assert.equal(byId.get('gemini/gemini-robotics-er-2-preview'),'gemma4');
  assert.equal(byId.get('gpt-6.2-sol'),undefined); // duplicate ID in input -> ambiguous -> skipped tokenizer
  assert.equal(byId.get('gpt-6.2-astra'),'o200k');
  assert.equal(byId.get('gpt-6-astra'),'o200k');
  assert.equal(byId.get('gpt-6.1-sol'),'o200k');
  assert.equal(byId.get('gpt-5.6-luna'),'o200k');
  assert.equal(byId.get('codex-auto-review'),'o200k');
  assert.equal(byId.get('cx/codex-auto-review'),'o200k');
  assert.equal(byId.get('codex/gpt-reserve'),'o200k');
  assert.equal(byId.get('zai/glm-5.3-flashx-legal'),'glm5');
  assert.equal(byId.get('zai/glm-4.7'),'glm5');
  assert.equal(byId.get('zai/glm-4.6'),'glm5');
  assert.equal(byId.get('zai/glm-4.5-air'),'glm5');
  assert.equal(byId.get('openai/gpt-6.3-astra-healthcare'),'o200k');
  assert.equal(byId.get('openai/gpt-5.5-2026-04-23'),'o200k');
  assert.equal(byId.get('openai/gpt-5.4-mini-2026-03-17'),'o200k');
  assert.equal(byId.get('openai/gpt-5.2-2025-12-11'),'o200k');
  assert.equal(byId.get('openai/gpt-5.1-2025-11-13'),'o200k');
  assert.equal(byId.get('openai/gpt-4.1-2025-04-14'),'o200k');
  assert.equal(byId.get('openai/gpt-4o-2024-11-20'),'o200k');
  assert.equal(byId.get('openai/gpt-5-chat-latest'),'o200k');
  assert.equal(byId.get('openai/gpt-5-search-api-2025-10-14'),'o200k');
  assert.equal(byId.get('auto/gpt-6.2-sol'),undefined);
  assert.equal(byId.get('openai/gpt-5.5-custom'),undefined);
  // Unique bare codex row works cleanly when not shadowed by a duplicate.
  const singleBare=mapCatalog({data:[chat({id:'gpt-6.2-sol',owned_by:'codex',root:'gpt-6.2-sol',parent:'codex/gpt-6.2-sol'})]},config(),{},modelEvidence);
  assert.equal(singleBare.models[0].tokenizer,'o200k');
});

test('untyped specialty rows classify into image, tts, moderation, or unsupported-type instead of leaking into chat or tools-required',()=>{
  const data=[
    {id:'gemini/gemini-2.5-flash-image',owned_by:'gemini',output_modalities:['text','image'],capabilities:{tool_calling:false}},
    {id:'gemini/gemini-3-pro-image',owned_by:'gemini',output_modalities:['text','image'],capabilities:{tool_calling:false}},
    {id:'gemini/gemini-3.1-flash-image',owned_by:'gemini',output_modalities:['text','image'],capabilities:{tool_calling:false}},
    {id:'gemini/gemini-3.1-flash-lite-image',owned_by:'gemini',output_modalities:['text','image'],capabilities:{tool_calling:false}},
    {id:'gemini/gemini-nano-banana-2.1',owned_by:'gemini',output_modalities:['text','image'],capabilities:{tool_calling:false}},
    {id:'gemini/nano-banana-pro-preview',owned_by:'gemini',capabilities:{tool_calling:true}},
    {id:'gemini/gemini-nano-banana-3',owned_by:'gemini',capabilities:{tool_calling:true}},
    {id:'gemini/genie-4',owned_by:'gemini',capabilities:{tool_calling:true}},
    {id:'openrouter/openai/gpt-audio',owned_by:'openrouter',capabilities:{tool_calling:true}},
    {id:'openrouter/openai/gpt-audio-mini',owned_by:'openrouter',capabilities:{tool_calling:true}},
    {id:'openai/tts-1-1106',owned_by:'openai',capabilities:{tool_calling:false}},
    {id:'openai/tts-1-hd-1106',owned_by:'openai',capabilities:{tool_calling:false}},
    {id:'openai/omni-moderation-2024-09-26',owned_by:'openai',capabilities:{tool_calling:false}},
  ];
  const result=mapCatalog({data},{...config(),onlineTools:true});
  assert.deepEqual(result.models.map(m=>[m.id,m.kind,m.api]),[
    ['gemini/gemini-2.5-flash-image','image','openai-images'],
    ['gemini/gemini-3-pro-image','image','openai-images'],
    ['gemini/gemini-3.1-flash-image','image','openai-images'],
    ['gemini/gemini-3.1-flash-lite-image','image','openai-images'],
    ['gemini/gemini-nano-banana-2.1','image','openai-images'],
    ['gemini/nano-banana-pro-preview','image','openai-images'],
    ['gemini/gemini-nano-banana-3','image','openai-images'],
    ['openai/tts-1-1106','tts','openai-speech'],
    ['openai/tts-1-hd-1106','tts','openai-speech'],
  ]);
  for(const skipped of ['gemini/genie-4','openrouter/openai/gpt-audio','openrouter/openai/gpt-audio-mini','openai/omni-moderation-2024-09-26']){
    assert.deepEqual(result.rejections.get(skipped),['unsupported-type'],skipped);
  }
  assert.equal(result.diagnostics.skippedByReason['tools-required'],0);
  assert.deepEqual([...result.moderation!],['openai/omni-moderation-2024-09-26']);
});

test('Claude Mythos 5.1/5.2 receive claude-v5-sonnet tokenizer, signingEndpoint, cache/compaction eligibility, and guard reasoning without effort_tiers',()=>{
  const liveCaps={tool_calling:true,reasoning:true,file_input:true};
  const rows=[
    {id:'cc/claude-mythos-5-1',owned_by:'claude',root:'claude-mythos-5-1',parent:null,context_length:1000000,max_output_tokens:128000,
      capabilities:liveCaps,pricing:{input:10,output:50,cached:0.25,cache_creation:12.5}},
    {id:'claude/claude-mythos-5-1',owned_by:'claude',root:'claude-mythos-5-1',parent:'cc/claude-mythos-5-1',context_length:1000000,max_output_tokens:128000,
      capabilities:liveCaps,pricing:{input:10,output:50,cached:0.25,cache_creation:12.5}},
    {id:'cc/claude-mythos-5-2',owned_by:'claude',root:'claude-mythos-5-2',parent:null,context_length:1000000,max_output_tokens:128000,
      capabilities:liveCaps,pricing:{input:8,output:40,cached:0.2,cache_creation:10}},
    {id:'claude/claude-mythos-5-2',owned_by:'claude',root:'claude-mythos-5-2',parent:'cc/claude-mythos-5-2',context_length:1000000,max_output_tokens:128000,
      capabilities:liveCaps,pricing:{input:8,output:40,cached:0.2,cache_creation:10}},
    chat({id:'anthropic/claude-mythos-5-1',owned_by:'anthropic',root:'claude-mythos-5-1',parent:null}),
    chat({id:'anthropic/claude-mythos-5-2',owned_by:'anthropic',root:'claude-mythos-5-2',parent:null}),
    chat({id:'openrouter/anthropic/claude-mythos-5-1',owned_by:'openrouter',root:'anthropic/claude-mythos-5-1',parent:null}),
  ];
  const overrides=Object.fromEntries(rows.map(({id})=>[id,{prompt_cache:{short:300},server_compaction:true}]));
  const {models}=mapCatalog({data:rows},config(),overrides,modelEvidence);
  const byId=new Map(models.map(m=>[m.id,m]));
  for(const id of ['cc/claude-mythos-5-1','claude/claude-mythos-5-1','cc/claude-mythos-5-2','claude/claude-mythos-5-2']){
    const model=byId.get(id)!;
    assert.equal(model.api,'anthropic-messages',id);
    assert.equal(model.tokenizer,'claude-v5-sonnet',id);
    assert.equal(model.reasoning,false,id);
    assert.equal(model.thinking,undefined,id);
    assert.deepEqual(model.promptCache,{short:300},id);
    assert.deepEqual(model.compat,{signingEndpoint:true,supportsServerCompaction:true},id);
  }
  for(const id of ['anthropic/claude-mythos-5-1','anthropic/claude-mythos-5-2']){
    const model=byId.get(id)!;
    assert.equal(model.api,'anthropic-messages',id);
    assert.equal(model.tokenizer,'claude-v5-sonnet',id);
    assert.equal(model.reasoning,true,id);
    assert.deepEqual(model.thinking,{mode:'anthropic-adaptive',efforts:['low','medium','high']},id);
    assert.deepEqual(model.compat,{signingEndpoint:true,supportsServerCompaction:true},id);
  }
  const mirror=byId.get('openrouter/anthropic/claude-mythos-5-1')!;
  assert.equal(mirror.api,'openai-completions');
  assert.equal(mirror.tokenizer,undefined);
  assert.equal(mirror.promptCache,undefined);
  assert.equal('signingEndpoint' in (mirror.compat??{}),false);
});

test('openai/chat-latest and unsuffixed Codex base models receive o200k while unreviewed GitHub models keep undefined tokenizer',()=>{
  const rows=[
    chat({id:'openai/chat-latest',owned_by:'openai',root:'chat-latest',parent:null}),
    chat({id:'codex/gpt-5.4',owned_by:'codex',root:'gpt-5.4',parent:'cx/gpt-5.4'}),
    chat({id:'cx/gpt-5.4',owned_by:'codex',root:'gpt-5.4',parent:null}),
    chat({id:'gpt-5.4',owned_by:'codex',root:'gpt-5.4',parent:'codex/gpt-5.4'}),
    chat({id:'codex/gpt-5.4-mini',owned_by:'codex',root:'gpt-5.4-mini',parent:null}),
    chat({id:'cx/gpt-5.3-codex-spark',owned_by:'codex',root:'gpt-5.3-codex-spark',parent:null}),
    chat({id:'codex/gpt-5.2-codex',owned_by:'codex',root:'gpt-5.2-codex',parent:null}),
    chat({id:'cx/gpt-5.1-codex',owned_by:'codex',root:'gpt-5.1-codex',parent:null}),
    chat({id:'gpt-5.1-codex',owned_by:'cx',root:'gpt-5.1-codex',parent:null}),
    chat({id:'gh/claude-mythos-5.1',owned_by:'github',root:'claude-mythos-5.1',parent:null}),
    chat({id:'github/claude-mythos-5.2',owned_by:'github',root:'claude-mythos-5.2',parent:null}),
    chat({id:'gh/grok-4.7',owned_by:'github',root:'grok-4.7',parent:null,api_format:'responses',supported_endpoints:['responses']}),
    chat({id:'gh/mai-code-2',owned_by:'github',root:'mai-code-2',parent:null,api_format:'responses',supported_endpoints:['responses']}),
    chat({id:'github/mai-code-2-flash',owned_by:'github',root:'mai-code-2-flash',parent:null,api_format:'responses',supported_endpoints:['responses']}),
  ];
  const byId=new Map(mapCatalog({data:rows},config(),{},modelEvidence).models.map(m=>[m.id,m.tokenizer]));
  for(const id of ['openai/chat-latest','codex/gpt-5.4','cx/gpt-5.4','gpt-5.4','codex/gpt-5.4-mini',
    'cx/gpt-5.3-codex-spark','codex/gpt-5.2-codex','cx/gpt-5.1-codex','gpt-5.1-codex']){
    assert.equal(byId.get(id),'o200k',id);
  }
  assert.equal(byId.get('gh/claude-mythos-5.1'),'claude-v5-sonnet');
  assert.equal(byId.get('github/claude-mythos-5.2'),'claude-v5-sonnet');
  for(const id of ['gh/grok-4.7','gh/mai-code-2','github/mai-code-2-flash']){
    assert.equal(byId.get(id),undefined,id);
  }
});

test('untyped OpenRouter Google Lyria and Gemini image rows never leak into chat even when OMNIROUTE_REQUIRE_TOOLS=false',()=>{
  const data=[
    {id:'openrouter/google/lyria-4',owned_by:'openrouter',root:'google/lyria-4',capabilities:{tool_calling:false}},
    {id:'openrouter/google/lyria-3-pro-preview',owned_by:'openrouter',root:'google/lyria-3-pro-preview',capabilities:{tool_calling:false}},
    {id:'openrouter/google/lyria-3-clip-preview',owned_by:'openrouter',root:'google/lyria-3-clip-preview',capabilities:{tool_calling:false}},
    {id:'openrouter/google/gemini-2.5-flash-image',owned_by:'openrouter',root:'google/gemini-2.5-flash-image',output_modalities:['text','image'],capabilities:{tool_calling:false}},
    {id:'openrouter/google/gemini-2.5-flash-image-preview',owned_by:'openrouter',root:'google/gemini-2.5-flash-image-preview',output_modalities:['text','image'],capabilities:{tool_calling:false}},
    {id:'openrouter/google/gemini-3.1-flash-image',owned_by:'openrouter',root:'google/gemini-3.1-flash-image',output_modalities:['text','image'],capabilities:{tool_calling:false}},
    {id:'openrouter/google/gemini-3.1-flash-lite-image',owned_by:'openrouter',root:'google/gemini-3.1-flash-lite-image',output_modalities:['text','image'],capabilities:{tool_calling:false}},
    {id:'openrouter/google/gemini-nano-banana-3',owned_by:'openrouter',root:'google/gemini-nano-banana-3',capabilities:{tool_calling:false}},
    chat({id:'openrouter/google/gemini-2.5-flash',owned_by:'openrouter',root:'google/gemini-2.5-flash'}),
    chat({id:'openrouter/google/gemini-3.1-pro-preview',owned_by:'openrouter',root:'google/gemini-3.1-pro-preview'}),
  ];
  for(const requireTools of [true,false]){
    const result=mapCatalog({data},{...config(),requireTools});
    assert.deepEqual(result.models.map(m=>[m.id,m.kind,m.api]),[
      ['openrouter/google/gemini-2.5-flash-image','image','openai-images'],
      ['openrouter/google/gemini-2.5-flash-image-preview','image','openai-images'],
      ['openrouter/google/gemini-3.1-flash-image','image','openai-images'],
      ['openrouter/google/gemini-3.1-flash-lite-image','image','openai-images'],
      ['openrouter/google/gemini-nano-banana-3','image','openai-images'],
      ['openrouter/google/gemini-2.5-flash','chat','openai-completions'],
      ['openrouter/google/gemini-3.1-pro-preview','chat','openai-completions'],
    ]);
    for(const music of ['openrouter/google/lyria-4','openrouter/google/lyria-3-pro-preview','openrouter/google/lyria-3-clip-preview']){
      assert.deepEqual(result.rejections.get(music),['unsupported-type'],`${music} (requireTools=${requireTools})`);
    }
    assert.equal(result.diagnostics.skippedByReason['tools-required'],0);
  }
  const overridden=mapCatalog({data:[{id:'openrouter/google/gemini-2.5-flash-image',owned_by:'openrouter'}]},config(),{
    'openrouter/google/gemini-2.5-flash-image':{type:'chat'},
  });
  assert.deepEqual(overridden.models.map(m=>[m.id,m.kind,m.api]),[['openrouter/google/gemini-2.5-flash-image','chat','openai-completions']]);
});

test('direct Mistral 5 nano and flash chat rows restrict samplingParameters to top_p without affecting other routes',()=>{
  const data=[
    chat({id:'mistral/mistral-5-nano',owned_by:'mistral'}),
    chat({id:'mistral/mistral-5-flash',owned_by:'mistral'}),
    chat({id:'mistral/mistral-5-0-nano',owned_by:'mistral'}),
    chat({id:'mistral/mistral-5-0-flash',owned_by:'mistral'}),
    chat({id:'mistral/mistral-5-nano',owned_by:'mistral',custom:true}),
    chat({id:'mistral/mistral-5-flash',owned_by:'combo'}),
    chat({id:'openrouter/mistral/mistral-5-nano',owned_by:'openrouter'}),
    chat({id:'mistral/mistral-large-4',owned_by:'mistral'}),
  ];
  const {models}=mapCatalog({data},config());
  assert.deepEqual(models.slice(0,4).map(m=>[m.id,openAICompat(m).samplingParameters]),[
    ['mistral/mistral-5-nano',['top_p']],
    ['mistral/mistral-5-flash',['top_p']],
    ['mistral/mistral-5-0-nano',['top_p']],
    ['mistral/mistral-5-0-flash',['top_p']],
  ]);
  for(const model of models.slice(4)){
    assert.equal('samplingParameters' in openAICompat(model),false,model.id);
  }
});

test('reasoning chat aliases inherit missing effort_tiers along validated same-catalog parent chains',()=>{
  const data=[
    {id:'cx/codex-auto-review',owned_by:'codex',root:'codex-auto-review',parent:null,
      api_format:'responses',supported_endpoints:['responses'],context_length:200000,max_output_tokens:64000,
      capabilities:{tool_calling:true,reasoning:true,effort_tiers:['low','medium','high','xhigh']}},
    {id:'codex/codex-auto-review',owned_by:'codex',root:'codex-auto-review',parent:'cx/codex-auto-review',
      context_length:200000,max_output_tokens:64000,capabilities:{tool_calling:true,reasoning:true}},
    {id:'codex-auto-review',owned_by:'codex',root:'codex-auto-review',parent:'codex/codex-auto-review',
      context_length:200000,max_output_tokens:64000,capabilities:{tool_calling:true,reasoning:true}},
    // Guard: non-reasoning child must not inherit effort_tiers.
    {id:'codex/no-reasoning-child',owned_by:'codex',root:'codex-auto-review',parent:'cx/codex-auto-review',
      capabilities:{tool_calling:true,reasoning:false}},
    {id:'codex/unmarked-reasoning-child',owned_by:'codex',root:'codex-auto-review',parent:'cx/codex-auto-review',
      capabilities:{tool_calling:true}},
    // Guard: explicit empty effort_tiers must not be overwritten by parent.
    {id:'codex/empty-tiers-child',owned_by:'codex',root:'codex-auto-review',parent:'cx/codex-auto-review',
      capabilities:{tool_calling:true,reasoning:true,effort_tiers:[]}},
    // Guard: no-think prefix never inherits.
    {id:'no-think/codex-auto-review',owned_by:'codex',root:'codex-auto-review',parent:'cx/codex-auto-review',
      capabilities:{tool_calling:true,reasoning:true}},
    // Guard: incompatible owner or mismatched root must not inherit.
    {id:'foreign/codex-auto-review',owned_by:'openrouter',root:'codex-auto-review',parent:'cx/codex-auto-review',
      capabilities:{tool_calling:true,reasoning:true}},
    {id:'codex/different-root',owned_by:'codex',root:'other-model',parent:'cx/codex-auto-review',
      capabilities:{tool_calling:true,reasoning:true}},
    // Guard: custom child or custom parent must not inherit.
    {id:'codex/custom-child',owned_by:'codex',root:'codex-auto-review',parent:'cx/codex-auto-review',custom:true,
      capabilities:{tool_calling:true,reasoning:true}},
    {id:'cx/custom-parent',owned_by:'codex',root:'custom-parent',custom:true,
      capabilities:{tool_calling:true,reasoning:true,effort_tiers:['low','high']}},
    {id:'codex/of-custom-parent',owned_by:'codex',root:'custom-parent',parent:'cx/custom-parent',
      capabilities:{tool_calling:true,reasoning:true}},
    // Guard: cycles terminate cleanly.
    {id:'codex/effort-cycle-a',owned_by:'codex',root:'cycle',parent:'codex/effort-cycle-b',
      capabilities:{tool_calling:true,reasoning:true}},
    {id:'codex/effort-cycle-b',owned_by:'codex',root:'cycle',parent:'codex/effort-cycle-a',
      capabilities:{tool_calling:true,reasoning:true}},
    // Guard: ambiguous/duplicate parent ID cannot be inherited.
    {id:'cx/dup-parent',owned_by:'codex',root:'dup-parent',
      capabilities:{tool_calling:true,reasoning:true,effort_tiers:['low','high']}},
    {id:'cx/dup-parent',owned_by:'codex',root:'dup-parent',
      capabilities:{tool_calling:true,reasoning:true,effort_tiers:['low','high']}},
    {id:'codex/of-dup-parent',owned_by:'codex',root:'dup-parent',parent:'cx/dup-parent',
      capabilities:{tool_calling:true,reasoning:true}},
  ];
  const {models,metadata}=mapCatalog({data},config());
  const byId=new Map(models.map(m=>[m.id,m]));
  for(const id of ['cx/codex-auto-review','codex/codex-auto-review','codex-auto-review']){
    const model=byId.get(id)!;
    assert.equal(model.api,'openai-responses',id);
    assert.equal(model.reasoning,true,id);
    assert.deepEqual(model.thinking,{mode:'effort',efforts:['low','medium','high','xhigh']},id);
    assert.equal(openAICompat(model).supportsReasoningEffort,true,id);
  }
  // Original raw metadata stays unmutated.
  assert.equal((metadata.get('codex/codex-auto-review')?.raw.capabilities as Record<string,unknown>)?.effort_tiers,undefined);
  // All guarded rows must not inherit effort_tiers.
  for(const id of [
    'codex/no-reasoning-child','codex/unmarked-reasoning-child','codex/empty-tiers-child',
    'no-think/codex-auto-review','foreign/codex-auto-review','codex/different-root',
    'codex/custom-child','codex/of-custom-parent','codex/effort-cycle-a','codex/effort-cycle-b',
    'codex/of-dup-parent',
  ]){
    const model=byId.get(id)!;
    assert.equal(model.thinking,undefined,id);
    assert.equal(openAICompat(model).supportsReasoningEffort,false,id);
  }
  // Explicit user override still takes precedence over inherited parent tiers.
  const overridden=mapCatalog({data:data.slice(0,3)},config(),{
    'codex/codex-auto-review':{capabilities:{effort_tiers:['low','high']}},
  });
  assert.deepEqual(overridden.models.find(m=>m.id==='codex/codex-auto-review')?.thinking,{mode:'effort',efforts:['low','high']});
});

test('fixedSpeechFormats enforces WAV-only codecs for nvidia/fastpitch, nvidia/tacotron2, tortoise/tortoise-v2, and custom nvidia speech rows',()=>{
  const speech={type:'audio',subtype:'speech',speech_formats:['mp3','wav']};
  const custom={type:'audio',subtype:'speech',custom:true,api_format:'audio-speech',supported_endpoints:['audio-speech'],speech_formats:['mp3']};
  const data=[
    {...speech,id:'nvidia/fastpitch',owned_by:'nvidia'},
    {...speech,id:'nvidia/tacotron2',owned_by:'nvidia'},
    {...speech,id:'tortoise/tortoise-v2',owned_by:'tortoise'},
    {...custom,id:'nvidia/custom-riva-voice',owned_by:'nvidia',root:'custom-riva-voice'},
    {...custom,id:'nvidia/foreign-owner',owned_by:'other',root:'foreign-owner'},
    {...custom,id:'other/nvidia-owned',owned_by:'nvidia',root:'nvidia-owned'},
    {...speech,id:'nvidia/unregistered',owned_by:'nvidia',custom:false,speech_formats:['mp3']},
  ];
  assert.deepEqual(mapCatalog({data},config()).models.map(m=>[m.id,m.speechFormats]),[
    ['nvidia/fastpitch',['wav']],
    ['nvidia/tacotron2',['wav']],
    ['tortoise/tortoise-v2',['wav']],
    ['nvidia/custom-riva-voice',['wav']],
    ['nvidia/foreign-owner',['mp3']],
    ['other/nvidia-owned',['mp3']],
    ['nvidia/unregistered',['mp3']],
  ]);
  const overridden=mapCatalog({data:[data[0],data[2],data[3]]},config(),{
    'nvidia/fastpitch':{speech_formats:['mp3']},
    'tortoise/tortoise-v2':{speech_formats:['mp3','wav']},
    'nvidia/custom-riva-voice':{speech_formats:['opus']},
  });
  assert.deepEqual(overridden.models.map(m=>[m.id,m.speechFormats]),[
    ['nvidia/fastpitch',['wav']],
    ['tortoise/tortoise-v2',['wav']],
    ['nvidia/custom-riva-voice',['wav']],
  ]);
});

test('bare Codex Responses rows get preferWebsockets parity under codexWebsockets while bare combos and openai-owned bare rows do not',()=>{
  assert.equal(isReviewedBareCodexRow('gpt-6.2-sol',{owned_by:'codex',root:'gpt-6.2-sol',parent:'codex/gpt-6.2-sol'}),true);
  assert.equal(isReviewedBareCodexRow('codex-auto-review',{owned_by:'cx',root:'codex-auto-review',parent:null}),true);
  assert.equal(isReviewedBareCodexRow('cx/gpt-6.2-sol',{owned_by:'codex',root:'gpt-6.2-sol'}),false);
  assert.equal(isReviewedBareCodexRow('gpt-6.2-sol',{owned_by:'openai',root:'gpt-6.2-sol'}),false);
  assert.equal(isReviewedBareCodexRow('gpt-6.2-sol',{owned_by:'combo'}),false);
  assert.equal(isReviewedBareCodexRow('gpt-6.2-sol',{owned_by:'codex',custom:true}),false);

  const codexChain=[
    chat({id:'cx/gpt-6.2-sol',owned_by:'codex',root:'gpt-6.2-sol',parent:null,api_format:'responses',supported_endpoints:['responses']}),
    chat({id:'codex/gpt-6.2-sol',owned_by:'codex',root:'gpt-6.2-sol',parent:'cx/gpt-6.2-sol'}),
    chat({id:'gpt-6.2-sol',owned_by:'codex',root:'gpt-6.2-sol',parent:'codex/gpt-6.2-sol'}),
    chat({id:'cx/codex-auto-review',owned_by:'codex',root:'codex-auto-review',parent:null,api_format:'responses',supported_endpoints:['responses']}),
    chat({id:'codex-auto-review',owned_by:'codex',root:'codex-auto-review',parent:'cx/codex-auto-review'}),
  ];
  const wsConfig=readConfig({...env,OMNIROUTE_CODEX_WEBSOCKETS:'true'});
  const enabled=new Map(mapCatalog({data:codexChain},wsConfig,{},modelEvidence).models.map(m=>[m.id,m]));
  for(const id of ['cx/gpt-6.2-sol','codex/gpt-6.2-sol','gpt-6.2-sol','cx/codex-auto-review','codex-auto-review']){
    assert.equal(enabled.get(id)?.api,'openai-responses',id);
    assert.equal(enabled.get(id)?.preferWebsockets,true,id);
  }
  const disabled=new Map(mapCatalog({data:codexChain},config(),{},modelEvidence).models.map(m=>[m.id,m]));
  for(const id of ['cx/gpt-6.2-sol','codex/gpt-6.2-sol','gpt-6.2-sol','cx/codex-auto-review','codex-auto-review']){
    assert.equal(disabled.get(id)?.preferWebsockets,false,id);
  }

  for(const nonCodexBare of [
    chat({id:'gpt-6.2-sol',owned_by:'combo',api_format:'responses',supported_endpoints:['responses']}),
    chat({id:'gpt-6.2-sol',owned_by:'openai',root:'gpt-6.2-sol',api_format:'responses',supported_endpoints:['responses']}),
    chat({id:'gpt-6.2-sol',owned_by:'codex',root:'gpt-6.2-sol',custom:true,api_format:'responses',supported_endpoints:['responses']}),
    chat({id:'unreviewed-bare',owned_by:'codex',root:'unreviewed-bare',api_format:'responses',supported_endpoints:['responses']}),
  ]){
    const [mapped]=mapCatalog({data:[nonCodexBare]},wsConfig,{},modelEvidence).models;
    assert.equal(mapped.api,'openai-responses');
    assert.equal(mapped.preferWebsockets,false,`${nonCodexBare.id} (${String(nonCodexBare.owned_by)}, custom=${String(nonCodexBare.custom)})`);
  }
});

test('verified_video_input maps video onto direct Chat Completions routes only under fresh trusted multimodal evidence',()=>{
  const directRow=chat({
    id:'gemini/gemini-3.5-flash',owned_by:'gemini',root:'gemini-3.5-flash',
    input_modalities:['text','image','video'],capabilities:{tool_calling:true,vision:true},
  });
  const textLessVideoRow=chat({
    id:'zai/glm-5.3-flash',owned_by:'zai',root:'glm-5.3-flash',
    input_modalities:['text','video'],capabilities:{tool_calling:true},
  });
  // Default (no override or multimodal off): video is withheld.
  assert.deepEqual(mapCatalog({data:[directRow]},{...config(),multimodal:true},{},modelEvidence).models[0].input,['text','image']);
  assert.deepEqual(mapCatalog({data:[directRow]},config(),{'gemini/gemini-3.5-flash':{verified_video_input:true}},modelEvidence).models[0].input,['text','image']);
  // Trusted + fresh + multimodal + direct Chat Completions + advertised video -> mapped!
  const enabled=mapCatalog({data:[directRow,textLessVideoRow]},{...config(),multimodal:true},{
    'gemini/gemini-3.5-flash':{verified_video_input:true},
    'zai/glm-5.3-flash':{verified_video_input:true},
  },modelEvidence);
  assert.deepEqual(enabled.models.map(m=>[m.id,m.input]),[
    ['gemini/gemini-3.5-flash',['text','image','video']],
    ['zai/glm-5.3-flash',['text','video']],
  ]);
  // Guarded routes never map video even when verified_video_input is set.
  const ineligible=[
    chat({id:'openrouter/google/gemini-3.5-flash',owned_by:'openrouter',input_modalities:['text','image','video']}),
    chat({id:'combo/video-team',owned_by:'combo',input_modalities:['text','image','video']}),
    chat({id:'auto/coding',owned_by:'combo',input_modalities:['text','image','video']}),
    chat({id:'no-think/gemini-3.5-flash',owned_by:'gemini',input_modalities:['text','image','video']}),
    chat({id:'gemini/custom-video',owned_by:'gemini',custom:true,input_modalities:['text','image','video']}),
    chat({id:'gemini/no-video-advertised',owned_by:'gemini',input_modalities:['text','image']}),
    chat({id:'gemini/unowned-video',owned_by:'',input_modalities:['text','image','video']}),
  ];
  const overrides=Object.fromEntries(ineligible.map(r=>[r.id,{verified_video_input:true}]));
  for(const model of mapCatalog({data:ineligible},{...config(),multimodal:true},overrides,modelEvidence).models){
    assert.equal(model.input.includes('video'),false,model.id);
  }
  // Stale / untrusted evidence withholds video.
  assert.equal(mapCatalog({data:[directRow],lastGood:true},{...config(),multimodal:true},
    {'gemini/gemini-3.5-flash':{verified_video_input:true}},modelEvidence).models[0].input.includes('video'),false);
  assert.equal(mapCatalog({data:[directRow]},{...config(),multimodal:true},
    {'gemini/gemini-3.5-flash':{verified_video_input:true}},{trustedOverrides:false,fresh:true}).models[0].input.includes('video'),false);
});

test('OMNIROUTE_HIDE_ROUTERS skips router and auto-strategy entries while preserving direct models and user combos',()=>{
  assert.equal(config().hideRouters,false);
  assert.equal(readConfig({...env,OMNIROUTE_HIDE_ROUTERS:'true'}).hideRouters,true);
  assert.throws(()=>readConfig({...env,OMNIROUTE_HIDE_ROUTERS:'sometimes'}),/OMNIROUTE_HIDE_ROUTERS must be true or false/);
  const routers=[
    'auto','auto/coding','auto/fast','openrouter/auto','openrouter/openrouter/auto',
    'openrouter/openrouter/auto-code','openrouter/openrouter/auto-beta',
    'openrouter/openrouter/pareto-code','openrouter/openrouter/bodybuilder',
    'kilo/auto','kilo/kilo-auto','cursor/auto-cost','cursor/auto-balance','cursor/auto-intelligence',
    'openrouter/free','vendor/auto:fast','openrouter/typesafe/jev-router','openrouter/nvidia/switchyard',
  ];
  const kept=[
    chat({id:'combo/work',owned_by:'combo'}),
    chat({id:'local/auto-coder',owned_by:'local',custom:true}),
    chat({id:'codex/codex-auto-review',owned_by:'codex',root:'codex-auto-review',api_format:'responses',supported_endpoints:['responses']}),
    chat({id:'openrouter/~z-ai/glm-latest:free',owned_by:'openrouter'}),
    chat({id:'openai/gpt-5.6',owned_by:'openai',root:'gpt-5.6'}),
  ];
  const data=[...routers.map(id=>chat({id,owned_by:'openrouter'})),...kept];
  const hidden=mapCatalog({data},{...config(),hideRouters:true});
  assert.deepEqual(hidden.models.map(m=>m.id),kept.map(m=>m.id));
  for(const id of routers)assert.deepEqual(hidden.rejections.get(id),['exclude'],id);
});

test('untyped llama-guard safety classifiers are skipped as unsupported-type even when OMNIROUTE_REQUIRE_TOOLS=false',()=>{
  const data=[
    {id:'openrouter/meta-llama/llama-guard-4-12b',owned_by:'openrouter',family:'llama-guard',capabilities:{tool_calling:false}},
    {id:'meta-llama/llama-guard-3-8b',owned_by:'together',capabilities:{tool_calling:false}},
    chat({id:'openrouter/meta-llama/llama-4-maverick',owned_by:'openrouter',capabilities:{tool_calling:false}}),
  ];
  for(const requireTools of [true,false]){
    const mapped=mapCatalog({data},{...config(),requireTools,onlineTools:true});
    assert.equal(mapped.models.some(m=>m.id.includes('llama-guard')),false,`requireTools=${requireTools}`);
    assert.deepEqual(mapped.rejections.get('openrouter/meta-llama/llama-guard-4-12b'),['unsupported-type']);
    assert.deepEqual(mapped.rejections.get('meta-llama/llama-guard-3-8b'),['unsupported-type']);
    assert.equal(mapped.moderation,undefined);
  }
});

test('custom hcnsec speech rows enforce MP3-only codecs and short provider aliases retain their tokenizers',()=>{
  const customHcnsec={
    id:'hcnsec/custom-stepaudio',owned_by:'hcnsec',custom:true,type:'audio',subtype:'speech',
    api_format:'audio-speech',supported_endpoints:['audio-speech'],speech_formats:['mp3','wav'],
  };
  assert.deepEqual(mapCatalog({data:[customHcnsec]},config()).models[0].speechFormats,['mp3']);

  const shortOwnedRows=[
    chat({id:'deepseek/deepseek-v4-pro',owned_by:'ds',root:'deepseek-v4-pro',parent:'ds/deepseek-v4-pro'}),
    chat({id:'claude/claude-sonnet-5-6',owned_by:'cc',root:'claude-sonnet-5-6',parent:'cc/claude-sonnet-5-6'}),
    chat({id:'qwen-cloud/qwen3.8-max',owned_by:'qwc',root:'qwen3.8-max',parent:'qwc/qwen3.8-max'}),
    chat({id:'qwen-cloud-token-plan/qwen3.8-flash',owned_by:'qct',root:'qwen3.8-flash',parent:'qct/qwen3.8-flash'}),
    chat({id:'xiaomi-mimo/mimo-v2.6-pro',owned_by:'mimo',root:'mimo-v2.6-pro',parent:'mimo/mimo-v2.6-pro'}),
    chat({id:'xiaomi-mimo-token-plan/mimo-v2.6-flash',owned_by:'mimotp',root:'mimo-v2.6-flash',parent:'mimotp/mimo-v2.6-flash'}),
  ];
  const byId=new Map(mapCatalog({data:shortOwnedRows},config(),{},modelEvidence).models.map(m=>[m.id,m.tokenizer]));
  assert.equal(byId.get('deepseek/deepseek-v4-pro'),'deepseek-v3');
  assert.equal(byId.get('claude/claude-sonnet-5-6'),'claude-v5-sonnet');
  assert.equal(byId.get('qwen-cloud/qwen3.8-max'),'qwen3');
  assert.equal(byId.get('qwen-cloud-token-plan/qwen3.8-flash'),'qwen3');
  assert.equal(byId.get('xiaomi-mimo/mimo-v2.6-pro'),'qwen2');
  assert.equal(byId.get('xiaomi-mimo-token-plan/mimo-v2.6-flash'),'qwen2');
  const untrustedMimo=mapCatalog({data:[
    chat({id:'xiaomi-mimo/mimo-v2.6-pro',owned_by:'mimo',custom:true}),
    chat({id:'xiaomi-mimo/mimo-v2.6-flash',owned_by:'other'}),
  ]},config(),{},modelEvidence).models;
  assert.deepEqual(untrustedMimo.map(m=>m.tokenizer),[undefined,undefined]);
});

test('hideRouters filters pixelrouter/auto-image, pixelrouter/auto-video, and adapta-web/adapta-one while keeping concrete models',()=>{
  const data=[
    {id:'pixelrouter/auto-image',owned_by:'pixelrouter',type:'image',api_format:'images'},
    {id:'pixelrouter/auto-video',owned_by:'pixelrouter',type:'video',api_format:'videos'},
    {id:'pixelrouter/bytedance/seedream-5-5',owned_by:'pixelrouter',type:'image',api_format:'images'},
    chat({id:'adapta-web/adapta-one',owned_by:'adapta-web'}),
    chat({id:'adapta-web/adapta-gpt-6-luna',owned_by:'adapta-web'}),
  ];
  const hidden=mapCatalog({data},{...config(),hideRouters:true,includeImages:true});
  assert.deepEqual(hidden.models.map(m=>m.id),['pixelrouter/bytedance/seedream-5-5','adapta-web/adapta-gpt-6-luna']);
  assert.deepEqual(hidden.rejections.get('pixelrouter/auto-image'),['exclude']);
  assert.deepEqual(hidden.rejections.get('pixelrouter/auto-video'),['exclude']);
  assert.deepEqual(hidden.rejections.get('adapta-web/adapta-one'),['exclude']);
});
