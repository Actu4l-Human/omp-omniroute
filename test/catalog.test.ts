import test from 'node:test';
import assert from 'node:assert/strict';
import { readConfig, mapCatalog, fetchCatalog } from '../src/catalog.ts';
import { setImmediate as nextTurn } from 'node:timers/promises';

const env = { OMNIROUTE_BASE_URL: 'https://router.example.com/v1/', OMNIROUTE_API_KEY: 'test-key' };
const config = () => readConfig(env);
const chat = (extra = {}) => ({ id: 'vendor/chat', context_length: 32000, max_output_tokens: 4096,
  capabilities: { reasoning: true, tool_calling: true, vision: true, effort_tiers: ['low', 'medium', 'high'] },
  input_modalities: ['text', 'image'], pricing: { input: 2, output: 8, cached: 0.5, cache_creation: 2.5 }, ...extra });

test('configuration normalizes the API root and keeps keys out of returned settings', () => {
  assert.equal(config().baseUrl, 'https://router.example.com/v1');
  assert.equal(readConfig({...env, OMNIROUTE_BASE_URL: 'https://router.example.com'}).baseUrl, config().baseUrl);
  assert.equal(JSON.stringify(config()).includes('test-key'), false);
  assert.throws(() => readConfig({...env, OMNIROUTE_BASE_URL: 'https://u:p@router.example/v1'}), /credentials/);
  assert.throws(() => readConfig({...env, OMNIROUTE_BASE_URL: 'http://router.example/v1'}), /HTTPS/);
  assert.throws(() => readConfig({...env, OMNIROUTE_REFRESH_MS: 'NaN'}), /REFRESH/);
  assert.equal(readConfig({...env, OMNIROUTE_BASE_URL: 'http://localhost:20128'}).baseUrl, 'http://localhost:20128/v1');
});
test('maps gateway metadata to OMP, retaining original metadata separately', () => {
  const row = chat(); const {models, metadata} = mapCatalog({ data: [row] }, config());
  assert.deepEqual(models[0], { id: 'vendor/chat', name: 'vendor/chat', api: 'omniroute-chat', kind: 'chat',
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
test('selects embedding and image transports and excludes unsupported types', () => {
  const {models} = mapCatalog({data:[chat({id:'embed',type:'embedding'}),chat({id:'image',type:'image'}),chat({id:'audio',type:'audio'})]},config());
  assert.deepEqual(models.map(x => [x.id,x.api,x.kind]), [['embed','openai-embeddings','embedding'],['image','openai-images','image']]);
  assert.equal(models[0].reasoning,false);
});
test('uses Responses only on routes advertising it or explicitly overridden',()=>{
  const rows={data:[chat({id:'cx/gpt-6.1-sol',api_format:'responses'}),
    chat({id:'codex/gpt-6.1-sol',supported_endpoints:['responses']}),
    chat({id:'gh/gpt-6.1-sol',supported_endpoints:['responses','ws:/responses']}),
    chat({id:'github/gpt-6.1-sol',supported_endpoints:['chat','responses']}),
    chat({id:'openai/gpt-6.1-sol'}),chat({id:'openrouter/openai/gpt-6.1-sol',api_format:'https://elsewhere.example/responses'}),
  ]};
  const overrides={'cx/gpt-6.1-sol':{api:'openai-completions'},'openai/gpt-6.1-sol':{api:'openai-responses'}} as const;
  assert.deepEqual(mapCatalog(rows,config(),overrides,true).models.map(({id,api})=>[id,api]),[
    ['cx/gpt-6.1-sol','openai-completions'],['codex/gpt-6.1-sol','openai-responses'],
    ['gh/gpt-6.1-sol','openai-responses'],['github/gpt-6.1-sol','openai-completions'],
    ['openai/gpt-6.1-sol','openai-responses'],['openrouter/openai/gpt-6.1-sol','openai-completions'],
  ]);
  assert.ok(mapCatalog(rows,config(),overrides).models.every(row=>row.api==='omniroute-chat'));
});
test('uses native Messages for verified Claude routes without converting lookalikes or mirrors',()=>{
  const rows={data:[chat({id:'cc/claude-opus-5-5',owned_by:'claude'}),
    chat({id:'claude/claude-haiku-4-5-20251001',owned_by:'claude'}),
    chat({id:'anthropic/claude-opus-4.5',owned_by:'anthropic'}),
    chat({id:'claude/claude-opus-5-5',owned_by:'openrouter'}),chat({id:'cc/claude-sonnet-5-5'}),
    chat({id:'claude/combo/work',owned_by:'claude'}),chat({id:'cc/claude-opus-5-5-high',owned_by:'claude'})]};
  assert.deepEqual(mapCatalog(rows,config(),{},true).models.map(({id,api,thinking})=>[id,api,thinking?.mode]),[
    ['cc/claude-opus-5-5','anthropic-messages','anthropic-adaptive'],
    ['claude/claude-haiku-4-5-20251001','anthropic-messages','budget'],
    ['anthropic/claude-opus-4.5','anthropic-messages','anthropic-budget-effort'],
    ['claude/claude-opus-5-5','openai-completions','effort'],['cc/claude-sonnet-5-5','openai-completions','effort'],
    ['claude/combo/work','openai-completions','effort'],
    ['cc/claude-opus-5-5-high','openai-completions','effort'],
  ]);
});
test('none effort tier enables real thinking-off without becoming a selectable effort', () => {
  const caps=(effort_tiers:string[])=>({reasoning:true,tool_calling:true,effort_tiers});
  const {models}=mapCatalog({data:[chat({id:'a',capabilities:caps(['none','low','high'])}),chat({id:'b',capabilities:caps(['none'])})]},config());
  assert.deepEqual(models[0].thinking?.efforts,['low','high']);
  assert.equal(models[0].compat?.reasoningDisableMode,'none-effort');
  assert.equal(models[1].thinking,undefined);
  assert.equal(models[1].compat?.supportsReasoningEffort,false);
  assert.equal('reasoningDisableMode' in models[1].compat!,false);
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
test('preserves explicit empty effort tiers and false capabilities', () => {
  const {models,metadata} = mapCatalog({data:[chat({capabilities:{reasoning:true,tool_calling:false,vision:false,effort_tiers:[]}, input_modalities:['text']})]},config());
  assert.equal(models.length,0);
  const opts = readConfig({...env,OMNIROUTE_REQUIRE_TOOLS:'false'});
  const result = mapCatalog({data:[chat({capabilities:{reasoning:true,tool_calling:false,vision:false,effort_tiers:[]},input_modalities:['text']})]},opts);
  assert.equal(result.models[0].thinking,undefined);
  assert.equal(result.models[0].compat?.supportsReasoningEffort,false);
  assert.equal(result.metadata.get('vendor/chat')?.tools,false);
  assert.equal(result.models[0].supportsTools,false);
  assert.deepEqual(result.models[0].input,['text']);
});
test('converts per-token strings only when numeric per-million fields are absent', () => {
  const {models} = mapCatalog({data:[chat({pricing:{input:0,output:4,prompt:'0.000002',completion:'0.000099',input_cache_read:'0.0000005',input_cache_write:'0.000003'}})]},config());
  assert.deepEqual(models[0].cost,{input:0,output:4,cacheRead:0.5,cacheWrite:3});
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
    called=true;assert.equal(url,'https://router.example.com/v1/models');
    assert.equal(new Headers(init?.headers).get('authorization'),'Bearer safe-key');
    assert.equal(init?.redirect,'error');assert.ok(init?.signal);
    return new Response(JSON.stringify({data:[chat()]}));
  });
  assert.ok(called);assert.equal(payload.data.length,1);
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
test('native chat identifier is retained when all adapter features are disabled',()=>{
  const opts=readConfig({...env,OMNIROUTE_INSPECT_REQUESTS:'false'});
  assert.equal(mapCatalog({data:[chat()]},opts).models[0].api,'openai-completions');
  opts.stickySessions=true;assert.equal(mapCatalog({data:[chat()]},opts).models[0].api,'omniroute-chat');
});
test('request no-log alone routes chat rows through the scoped adapter',()=>{
  const opts=readConfig({...env,OMNIROUTE_INSPECT_REQUESTS:'false',OMNIROUTE_NO_LOG:'true'});
  assert.equal(opts.noLog,true);assert.equal(mapCatalog({data:[chat()]},opts).models[0].api,'omniroute-chat');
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
