import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {isAbsolute,join,relative} from 'node:path';
import {loadOverrides} from '../src/overrides.ts';
import {mapCatalog,readConfig} from '../src/catalog.ts';
import {applyModelPolicy,editModelPolicy} from '../src/model-policy.ts';
import type {LocalStore} from '../src/local-store.ts';
import type {ExtensionContext} from '@oh-my-pi/pi-coding-agent';

const config=readConfig({OMNIROUTE_BASE_URL:'https://example.invalid',OMNIROUTE_MULTIMODAL:'true'});
const model={id:'relay/one',owned_by:'relay',custom:true,api_format:'responses',supported_endpoints:['responses'],context_length:8000,
  input_modalities:['text','image','audio'],capabilities:{tool_calling:true,video_read:true}};
const payload={data:[model,{id:'relay/two',context_length:64000,input_modalities:['text','image']},{id:'other',type:'image'}]};
const trusted={trustedOverrides:true,fresh:true};

const responses = {id:'openai/gpt-5.5',owned_by:'openai',api_format:'responses',supported_endpoints:['responses'],
  context_length:128000,pricing:{input:1,output:3}};
const remoteSettings = {...config,remoteCompaction:true};

test('remote compaction records the exact attested protocol without enabling ambient compaction',()=>{
  for(const version of ['v1','v2'] as const){
    const result=mapCatalog({data:[responses]},remoteSettings,{[responses.id]:{remote_compaction:version}},trusted);
    assert.equal(result.metadata.get(responses.id)?.remoteCompaction,version);
    assert.equal(Object.hasOwn(result.models[0],'remoteCompaction'),false);
  }
  const staticRow={...responses,id:'openai/gpt-6.2-sol',api_format:undefined,supported_endpoints:undefined};
  const catalog=mapCatalog({data:[staticRow]},remoteSettings,{[staticRow.id]:{api:'openai-responses',remote_compaction:'v1'}},trusted);
  assert.equal(catalog.metadata.get(staticRow.id)?.remoteCompaction,'v1');
});

test('remote compaction never upgrades gateway hints, ambiguous or stale rows, or bypasses privacy controls',()=>{
  const optIn = {remote_compaction:'v1' as const};
  const map=(row:Record<string,unknown>=responses,settings=remoteSettings,proof=trusted,override:object=optIn)=>
    mapCatalog({data:[row]},settings,{[row.id as string]:override},proof).metadata.get(row.id as string)!;
  for(const row of [
    {...responses,id:'openai/gpt-5.5-latest'}, {...responses,id:'openai/gpt-5.5/high'}, {...responses,id:'cx/gpt-5.5',owned_by:'codex'},
    {...responses,id:'relay/gpt-5.5',owned_by:'relay'}, {...responses,owned_by:'combo'}, {...responses,custom:true},
    {...responses,root:'gpt-5.6-sol'}, {...responses,pricing:undefined}, {...responses,type:'image'}, {...responses,dynamic:true},
    {...responses,pricing:{input:1,output:3,variable:true}}, {...responses,supported_endpoints:['chat']},
    {...responses,api_format:undefined,supported_endpoints:undefined},
  ]) assert.equal(map(row,remoteSettings,trusted,row.type==='image'?optIn:{...optIn,api:'openai-responses'}).remoteCompaction,undefined,row.id);
  assert.throws(()=>map(responses,remoteSettings,trusted,{...optIn,api:'openai-completions'}),/override/i);
  for(const payload of [{data:[responses,{...responses,owned_by:'combo'}]},{data:[responses],lastGood:true}]){
    const result=mapCatalog(payload,remoteSettings,{[responses.id]:optIn},trusted);
    assert.equal(result.metadata.get(responses.id)?.remoteCompaction,undefined);
  }
  assert.equal(map({...responses,remote_compaction:'v1',remoteCompaction:{enabled:true}},remoteSettings,trusted,{}).remoteCompaction,undefined);
  for(const settings of [{remoteCompaction:false},{leases:true},{noLog:true},{bypassMemory:true},{bypassCache:true},{compression:'off' as const},
    {compression:'default' as const},{variablePrice:['openai/*']}])
    assert.equal(map(responses,{...remoteSettings,...settings}).remoteCompaction,undefined);
  for(const proof of [{fresh:false},{trustedOverrides:false}])
    assert.equal(map(responses,remoteSettings,{...trusted,...proof}).remoteCompaction,undefined);
});

test('trusted model metadata accepts only an absolute override path, including an explicit zero TTL',async()=>{
  const base=tmpdir();
  // Windows' working directory and OS temp directory can be on different volumes.
  const root=await mkdtemp(join(isAbsolute(relative(process.cwd(),base))?process.cwd():base,'omp-native-model-policy-'));
  const file=join(root,'overrides.json');
  try{
    for(const row of [{prompt_cache:{short:0}},{tokenizer:'o200k'},{remote_compaction:'v2'},
      {server_compaction:true},{snapcompact_shape:{variant:'8x8u-bw',frameSize:768}},{premium_multiplier:0.5},
      {encrypted_reasoning_trace:true},{signing_endpoint:true},{prefer_websockets:true}]){
      const input={['owner/exact-id']:row};
      await writeFile(file,JSON.stringify(input));
      assert.deepEqual(await loadOverrides(file),input);
      await assert.rejects(loadOverrides(relative(process.cwd(),file)),/absolute trusted.*OVERRIDES_FILE/);
    }
  }finally{await rm(root,{recursive:true,force:true});}
});
test('multimodal eligibility requires explicit proof, fresh catalog metadata and exact native transport',()=>{
  const verified={api:'openai-responses' as const,verified_audio_input:true,verified_video_read:true};
  const opts=(enabled=true)=>({...config,multimodal:enabled});
  const map=(proof=trusted,row=model,fields:object=verified,enabled=true)=>
    mapCatalog({data:[row]},opts(enabled),{[row.id]:fields},proof).models[0];
  assert.deepEqual(map().input,['text','image','audio']);
  assert.equal(map().compat?.supportsVideoRead,true);
  const cached=mapCatalog({data:[model],lastGood:true},opts(),{[model.id]:verified},trusted).models[0];
  for(const item of [map({...trusted,fresh:false}),map({...trusted,trustedOverrides:false}),cached,
    map(trusted,model,{}),map(trusted,model,verified,false),
    map(trusted,{...model,owned_by:'combo'}),map(trusted,{...model,api_format:'chat',supported_endpoints:['chat']})]){
    assert.deepEqual(item.input,['text','image']);
    assert.notEqual(item.compat?.supportsVideoRead,true);
  }
  assert.deepEqual(map(trusted,{...model,id:'cx/gpt',owned_by:'codex'}).input,['text','image','audio']);
  assert.notEqual(map(trusted,{...model,id:'cxa/gpt',owned_by:'codex-app-server'}).compat?.supportsVideoRead,true);
});

test('policy targets require exact existing chat IDs and reject cycles, unverified ceilings, stale or relative authority',()=>{
  const project=(fields:object,proof=trusted)=>mapCatalog(payload,config,{[model.id]:fields},proof).models[0];
  for(const id of ['another/relay/two','omniroute/relay/*','omniroute/relay/two:high','omniroute/../path'])
    assert.throws(()=>project({context_promotion_target:id}),/override/i);
  for(const id of ['omniroute/other','omniroute/relay/one','omniroute/missing'])assert.equal(project({context_promotion_target:id}).contextPromotionTarget,undefined);
  const target={context_promotion_target:'omniroute/relay/two'};
  assert.equal(project(target).contextPromotionTarget,'omniroute/relay/two');
  assert.equal(project(target,{...trusted,trustedOverrides:false}).contextPromotionTarget,undefined);
  assert.equal(project(target,{...trusted,fresh:false}).contextPromotionTarget,undefined);
  assert.equal(mapCatalog({...payload,lastGood:true},config,{[model.id]:target},trusted).models[0].contextPromotionTarget,undefined);
  assert.equal(project({max_context_window:9000,max_input_tokens:8000}).maxContextWindow,undefined);
  const cycles=mapCatalog(payload,config,{[model.id]:{compaction_model:'omniroute/relay/two'},'relay/two':{compaction_model:'omniroute/relay/one'}},trusted);
  assert.ok(cycles.models.every(row=>!row.compactionModel));
});

test('saved windows override discovery, yield to a trusted file and cannot bypass a reduced gateway ceiling',async()=>{
  const row={...model,context_window:8000,context_length:64000,max_context_window:64000,max_input_tokens:64000};
  let stored:unknown,answer='32000',refreshes=0;
  const store:LocalStore={read:async()=>stored,write:async()=>{},update:async(_name,fn)=>{stored=fn(stored);}};
  const ctx={mode:'tui',hasUI:true,isIdle:()=>true,agent:{kind:'main'},ui:{select:async()=> 'Verified extended window',
    input:async()=>answer,confirm:async()=>true,notify:()=>{}}};
  const read=async(changes:object={},overrides:object={})=>{
    const catalog=mapCatalog({data:[{...row,...changes}]},config,{[model.id]:overrides},trusted);
    await applyModelPolicy(catalog,store,'selected-key',config.baseUrl);
    return catalog;
  };
  // Only the interactive settings surface is needed for this offline picker.
  const picker=ctx as unknown as ExtensionContext;
  const edit=async()=>editModelPolicy(picker,model.id,await read(),store,{baseUrl:config.baseUrl,key:async()=>'selected-key',
    refresh:async()=>{refreshes++;return true;}},new AbortController().signal);
  await edit();
  assert.equal((await read()).models[0].maxContextWindow,32000);
  assert.equal((await read({},{max_context_window:48000})).models[0].maxContextWindow,48000);
  assert.equal((await read({context_length:0})).models[0].maxContextWindow,32000);
  assert.equal((await read({context_length:0},{max_context_window:48000})).models[0].maxContextWindow,48000);
  assert.equal((await read({max_input_tokens:24000})).models[0].maxContextWindow,24000);
  assert.equal((await read({max_context_window:16000})).models[0].maxContextWindow,16000);
  assert.equal((await read({max_input_tokens:8000})).models[0].maxContextWindow,undefined);
  for(const [activeKey,maximum,fileMax,expected] of [
    ['selected-key',64000,undefined,32000],
    ['different-key',64000,undefined,64000],
    ['selected-key',16000,undefined,16000],
    ['selected-key',64000,90000,32000],
    ['selected-key',64000,4000,32000],
    ['selected-key',64000,48000,48000],
  ] as const){
    const overrides=fileMax===undefined?{}:{[model.id]:{max_context_window:fileMax}};
    const stale=mapCatalog({data:[{...row,max_context_window:maximum}],lastGood:true},config,overrides,{trustedOverrides:true,fresh:false});
    await applyModelPolicy(stale,store,activeKey,config.baseUrl,true);
    assert.equal(stale.models[0].contextWindow,8000);
    assert.equal(stale.models[0].maxContextWindow,expected);
    assert.equal(stale.models[0].contextPromotionTarget,undefined);
  }
  const raisedStandard=mapCatalog({data:[{...row,context_window:40000,max_context_window:64000}],lastGood:true},config);
  await applyModelPolicy(raisedStandard,store,'selected-key',config.baseUrl,true);
  assert.equal(raisedStandard.models[0].contextWindow,40000);
  assert.equal(raisedStandard.models[0].maxContextWindow,64000);
  answer='70000';await edit();
  assert.equal(refreshes,1);
  assert.equal((await read()).models[0].maxContextWindow,32000);
});

test('a compatible promotion can require the destination extended tier, with actual fit left to OMP',()=>{
  const source={id:'claude/source',context_length:500000};
  const target={id:'codex/target',context_window:272000,max_context_window:872000,context_length:872000,max_input_tokens:872000};
  const selector=`omniroute/${target.id}`;
  const promote=(cap:number)=>mapCatalog({data:[source,{...target,max_input_tokens:cap}]},config,
    {[source.id]:{context_promotion_target:selector}},trusted).models[0].contextPromotionTarget;
  assert.equal(promote(872000),selector);
  assert.equal(promote(400000),undefined);
});

test('browser preferences bind the exact gateway and credential, revalidate before write and refresh only after approval',async()=>{
  let stored:unknown,active='selected-key',refreshes=0,approved=false;
  const store:LocalStore={read:async()=>stored,write:async()=>{},update:async(_name,fn)=>{stored=fn(stored);}};
  const read=async()=>{const catalog=mapCatalog(payload,config);await applyModelPolicy(catalog,store,'selected-key',config.baseUrl);return catalog.models[0];};
  const ctx={mode:'tui',hasUI:true,isIdle:()=>true,agent:{kind:'main'},ui:{select:async(_title:string,items:string[])=>items[0],confirm:async()=>approved,notify:()=>{}}};
  const run=()=>editModelPolicy(ctx as any,model.id,mapCatalog(payload,config),store,{baseUrl:config.baseUrl,key:async()=>active,refresh:async()=>{refreshes++;return true;}},new AbortController().signal);
  await run();assert.equal(stored,undefined);approved=true;await run();assert.equal(refreshes,1);
  assert.equal((await read()).contextPromotionTarget,'omniroute/relay/two');
  const old=stored;ctx.ui.confirm=async()=>{active='other-key';return true;};await run();assert.equal(stored,old);
  const other=mapCatalog(payload,config);await applyModelPolicy(other,store,active,config.baseUrl);assert.equal(other.models[0].contextPromotionTarget,undefined);
});
