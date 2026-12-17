import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {isAbsolute,join,relative} from 'node:path';
import {loadOverrides} from '../src/overrides.ts';
import {mapCatalog,readConfig,supportsMultimodalHost} from '../src/catalog.ts';
import {applyModelPolicy,editModelPolicy} from '../src/model-policy.ts';
import type {LocalStore} from '../src/local-store.ts';

const config=readConfig({OMNIROUTE_BASE_URL:'https://example.invalid',OMNIROUTE_MULTIMODAL:'true'});
const model={id:'relay/one',owned_by:'relay',custom:true,api_format:'responses',supported_endpoints:['responses'],context_length:8000,
  input_modalities:['text','image','audio'],capabilities:{tool_calling:true,video_read:true}};
const payload={data:[model,{id:'relay/two',context_length:64000,input_modalities:['text','image']},{id:'other',type:'image'}]};
const trusted={trustedOverrides:true,multimodalHost:true,fresh:true};

const responses = {id:'openai/gpt-5.5',owned_by:'openai',api_format:'responses',supported_endpoints:['responses'],
  context_length:128000,pricing:{input:1,output:3}};
const remoteTrusted = {...trusted,hostVersion:'19.7.1'};
const remoteSettings = {...config,remoteCompaction:true};

test('remote compaction records the exact attested protocol without enabling ambient compaction',()=>{
  for(const version of ['v1','v2'] as const){
    const result=mapCatalog({data:[responses]},remoteSettings,{[responses.id]:{remote_compaction:version}},true,remoteTrusted);
    assert.equal(result.metadata.get(responses.id)?.remoteCompaction,version);
    assert.equal(Object.hasOwn(result.models[0],'remoteCompaction'),false);
  }
  const staticRow={...responses,id:'openai/gpt-6.2-sol',api_format:undefined,supported_endpoints:undefined};
  const catalog=mapCatalog({data:[staticRow]},remoteSettings,{[staticRow.id]:{api:'openai-responses',remote_compaction:'v1'}},true,
    {...remoteTrusted,hostVersion:'19.5.1'});
  assert.equal(catalog.metadata.get(staticRow.id)?.remoteCompaction,'v1');
});

test('remote compaction never upgrades gateway hints, ambiguous or stale rows, or bypasses privacy controls',()=>{
  const optIn = {remote_compaction:'v1' as const};
  const map=(row:Record<string,unknown>=responses,settings=remoteSettings,proof=remoteTrusted,native=true,override:object=optIn)=>
    mapCatalog({data:[row]},settings,{[row.id as string]:override},native,proof).metadata.get(row.id as string)!;
  for(const row of [
    {...responses,id:'openai/gpt-5.5-latest'}, {...responses,id:'openai/gpt-5.5/high'}, {...responses,id:'cx/gpt-5.5',owned_by:'codex'},
    {...responses,id:'relay/gpt-5.5',owned_by:'relay'}, {...responses,owned_by:'combo'}, {...responses,custom:true},
    {...responses,root:'gpt-5.6-sol'}, {...responses,pricing:undefined}, {...responses,type:'image'}, {...responses,dynamic:true},
    {...responses,pricing:{input:1,output:3,variable:true}}, {...responses,supported_endpoints:['chat']},
    {...responses,api_format:undefined,supported_endpoints:undefined},
  ]) assert.equal(map(row,remoteSettings,remoteTrusted,true,row.type==='image'?optIn:{...optIn,api:'openai-responses'}).remoteCompaction,undefined,row.id);
  assert.throws(()=>map(responses,remoteSettings,remoteTrusted,true,{...optIn,api:'openai-completions'}),/override/i);
  for(const payload of [{data:[responses,{...responses,owned_by:'combo'}]},{data:[responses],lastGood:true}]){
    const result=mapCatalog(payload,remoteSettings,{[responses.id]:optIn},true,remoteTrusted);
    assert.equal(result.metadata.get(responses.id)?.remoteCompaction,undefined);
  }
  assert.equal(map({...responses,remote_compaction:'v1',remoteCompaction:{enabled:true}},remoteSettings,remoteTrusted,true,{}).remoteCompaction,undefined);
  assert.equal(map(responses,remoteSettings,remoteTrusted,false).remoteCompaction,undefined);
  for(const settings of [{remoteCompaction:false},{leases:true},{noLog:true},{bypassMemory:true},{bypassCache:true},{compression:'off' as const},
    {compression:'default' as const},{variablePrice:['openai/*']}])
    assert.equal(map(responses,{...remoteSettings,...settings}).remoteCompaction,undefined);
  for(const proof of [{fresh:false},{trustedOverrides:false},{hostVersion:undefined},{hostVersion:'19.5.0'},{hostVersion:'20.0.0-dev'}])
    assert.equal(map(responses,remoteSettings,{...remoteTrusted,...proof} as typeof remoteTrusted).remoteCompaction,undefined);
});

test('trusted model metadata accepts only an absolute override path, including an explicit zero TTL',async()=>{
  const base=tmpdir();
  // Windows' working directory and OS temp directory can be on different volumes.
  const root=await mkdtemp(join(isAbsolute(relative(process.cwd(),base))?process.cwd():base,'omp-native-model-policy-'));
  const file=join(root,'overrides.json');
  try{
    for(const row of [{prompt_cache:{short:0}},{tokenizer:'o200k'},{remote_compaction:'v2'}]){
      const input={['owner/exact-id']:row};
      await writeFile(file,JSON.stringify(input));
      assert.deepEqual(await loadOverrides(file),input);
      await assert.rejects(loadOverrides(relative(process.cwd(),file)),/absolute trusted.*OVERRIDES_FILE/);
    }
  }finally{await rm(root,{recursive:true,force:true});}
});
test('multimodal eligibility is an intersection of explicit proof, host, fresh catalog metadata and exact native transport',()=>{
  const verified={api:'openai-responses' as const,verified_audio_input:true,verified_video_read:true};
  assert.equal(supportsMultimodalHost('19.5.1'),false);assert.equal(supportsMultimodalHost('19.7.0'),true);
  const map=(proof=trusted,row=model,fields:object=verified,enabled=true)=>mapCatalog({data:[row]},{...config,multimodal:enabled},{[row.id]:fields},true,proof).models[0];
  assert.ok(map().input.includes('audio'));assert.equal(map().compat?.supportsVideoRead,true);
  for(const item of [map({...trusted,fresh:false}),map({...trusted,trustedOverrides:false}),map({...trusted,multimodalHost:false}),
    map(trusted,model,{}),map(trusted,model,verified,false),map(trusted,{...model,owned_by:'combo'}),map(trusted,{...model,api_format:'chat',supported_endpoints:['chat']})]){
    assert.ok(!item.input.includes('audio'));assert.notEqual(item.compat?.supportsVideoRead,true);
  }
  assert.notEqual(map(trusted,{...model,id:'cx/gpt',owned_by:'codex'}).compat?.supportsVideoRead,true);
});

test('policy targets require exact existing chat IDs and reject cycles, unverified ceilings, stale or relative authority',()=>{
  const project=(fields:object,proof=trusted)=>mapCatalog(payload,config,{[model.id]:fields},true,proof).models[0];
  for(const id of ['another/relay/two','omniroute/relay/*','omniroute/relay/two:high','omniroute/../path'])
    assert.throws(()=>project({context_promotion_target:id}),/override/i);
  for(const id of ['omniroute/other','omniroute/relay/one','omniroute/missing'])assert.equal(project({context_promotion_target:id}).contextPromotionTarget,undefined);
  const target={context_promotion_target:'omniroute/relay/two'};
  assert.equal(project(target).contextPromotionTarget,'omniroute/relay/two');
  assert.equal(project(target,{...trusted,trustedOverrides:false}).contextPromotionTarget,undefined);
  assert.equal(project(target,{...trusted,fresh:false}).contextPromotionTarget,undefined);
  assert.equal(project({max_context_window:9000,max_input_tokens:8000}).maxContextWindow,undefined);
  const cycles=mapCatalog(payload,config,{[model.id]:{compaction_model:'omniroute/relay/two'},'relay/two':{compaction_model:'omniroute/relay/one'}},true,trusted);
  assert.ok(cycles.models.every(row=>!row.compactionModel));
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
