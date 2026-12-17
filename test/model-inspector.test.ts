import assert from 'node:assert/strict';
import test from 'node:test';
import type {Model} from '@oh-my-pi/pi-ai';
import type {ExtensionAPI,ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import {mapCatalog,readConfig} from '../src/catalog.ts';
import {chooseModel,inspectedModel,openModelBrowser} from '../src/model-inspector.ts';

const config=readConfig({OMNIROUTE_BASE_URL:'https://example.invalid'});
const id='cx/gpt-6.2';
const catalog=mapCatalog({data:[{id,api_format:'responses',capabilities:{tool_calling:true}}]},config,{},true);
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
