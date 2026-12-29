import assert from 'node:assert/strict';
import test from 'node:test';
import type {ExtensionAPI,ProviderConfig} from '@oh-my-pi/pi-coding-agent';
import {readConfig} from '../src/catalog.ts';
import {registerJudgments} from '../src/judgments.ts';

const luna='openai/gpt-6-luna',bare='gpt-6-luna';
const decisions=(id:string)=>({id,api_format:'decisions',type:'decisions',input_modalities:['text','image']});
const systemone=(id:string)=>({...decisions(id),api_format:'systemone'});

async function discover(data:unknown[],exclude?:string){
  const providers=new Map<string,ProviderConfig>();
  const pi={registerProvider:(name:string,registration:ProviderConfig)=>providers.set(name,registration)};
  const config=readConfig({OMNIROUTE_BASE_URL:'https://gateway.example/v1',OMNIROUTE_EXCLUDE:exclude,OMNIROUTE_JUDGMENTS:'true'});
  await registerJudgments(pi as unknown as ExtensionAPI,config,async()=>Response.json({data}));
  const key='fixture-effective';
  return {
    decisions:await providers.get('omniroute-decisions')!.fetchDynamicModels!(key),
    systemone:await providers.get('omniroute-systemone')!.fetchDynamicModels!(key),
  };
}

test('only explicitly listed OpenAI Luna Decisions IDs advertise native image input',async()=>{
  const aliases=['openai/gpt-6-luna-preview','openai/GPT-6-luna','openrouter/openai/gpt-6-luna',
    'subq/subq-snap-1.2','nace/drex-max-v1.2','other/gpt-6-luna'];
  const models=await discover([decisions(luna),decisions(bare),...aliases.map(decisions),
    systemone(luna),systemone('typesafe/jev-latest'),systemone('nace/drex-max-v1.2')]);
  assert.deepEqual(models.decisions.map(({id,input})=>[id,input]),[
    [luna,['text','image']],[bare,['text','image']],...aliases.map(id=>[id,['text']]),
  ]);
  assert.deepEqual(models.systemone.map(({id,input})=>[id,input]),[
    [luna,['text']],['typesafe/jev-latest',['text']],['nace/drex-max-v1.2',['text']],
  ]);
});

test('image support neither synthesizes an unlisted bare ID nor bypasses exclusion or wire format',async()=>{
  const data=[decisions(luna),systemone(bare),{...decisions(bare),type:'chat'}];
  assert.deepEqual((await discover(data)).decisions.map(({id})=>id),[luna]);
  assert.deepEqual((await discover(data,luna)).decisions,[]);
  for(const denied of [{custom:true},{owned_by:'other'},{capabilities:{vision:false}},{input_modalities:['text']}]){
    const result=await discover([{...decisions(luna),...denied}]);
    assert.deepEqual(result.decisions[0].input,['text']);
  }
});

test('omits apiKey fallback when neither envKey nor oauth is configured',async()=>{
  const providers=new Map<string,ProviderConfig>();
  const pi={registerProvider:(name:string,registration:ProviderConfig)=>providers.set(name,registration)};
  const config=readConfig({OMNIROUTE_BASE_URL:'https://gateway.example/v1',OMNIROUTE_JUDGMENTS:'true'});
  await registerJudgments(pi as unknown as ExtensionAPI,config,async()=>Response.json({data:[]}));
  for(const name of ['omniroute-systemone','omniroute-decisions']){
    assert.equal(providers.get(name)?.apiKey,undefined,name);
  }
  const withEnv=new Map<string,ProviderConfig>();
  await registerJudgments({registerProvider:(name:string,reg:ProviderConfig)=>withEnv.set(name,reg)} as unknown as ExtensionAPI,
    config,async()=>Response.json({data:[]}),'env-secret');
  for(const name of ['omniroute-systemone','omniroute-decisions']){
    assert.equal(withEnv.get(name)?.apiKey,'OMNIROUTE_API_KEY',name);
  }
});

test('maps Drex 2.0/1.1, Ollama Cloud, multimodal System One vision, and explicit pricing without breaking wire safety',async()=>{
  const rows=[
    {id:'nace/drex-v2.0',api_format:'systemone',type:'decisions',pricing:{input:0.15,output:0.25}},
    {id:'nace/drex-max-v1.1',api_format:'systemone',type:'decisions',pricing:{input:0,output:0}},
    {id:'ollama/clef',api_format:'systemone',type:'decisions',input_modalities:['text','image'],capabilities:{vision:true},pricing:{input:0.192,output:0}},
    {id:'ollama-cloud/clef-2:35b-a3b',api_format:'systemone',type:'decisions',capabilities:{vision:true}},
    {id:'ollama/nimble',api_format:'systemone',type:'decisions'},
    {id:'lunaroute/clef-flash',api_format:'systemone',type:'decisions',owned_by:'lunaroute'},
    {id:'lr/djev',api_format:'systemone',type:'decisions',owned_by:'lr',capabilities:{vision:true}},
    {id:'gemini/gemini-decision-1',api_format:'systemone',type:'decisions',owned_by:'gemini'},
    {id:'gemini/gemini-decision-2',api_format:'systemone',type:'decisions',owned_by:'gemini',capabilities:{vision:false}},
    {id:'typesafe/jev-latest',api_format:'systemone',type:'decisions',pricing:{input:0.042,output:0.042}},
    {id:'combo/judge-router',api_format:'systemone',type:'decisions',owned_by:'combo',pricing:{input:1,output:1}},
  ];
  const {systemone:models}=await discover(rows);
  const byId=new Map(models.map(m=>[m.id,m]));
  assert.equal(byId.get('nace/drex-v2.0')?.api,'nace-systemone');
  assert.deepEqual(byId.get('nace/drex-v2.0')?.cost,{input:0.15,output:0.25,cacheRead:0.15,cacheWrite:0.15});
  assert.doesNotMatch(byId.get('nace/drex-v2.0')!.name,/price unknown/);
  assert.equal(byId.get('nace/drex-max-v1.1')?.api,'nace-systemone');
  assert.deepEqual(byId.get('nace/drex-max-v1.1')?.cost,{input:0,output:0,cacheRead:0,cacheWrite:0});
  assert.doesNotMatch(byId.get('nace/drex-max-v1.1')!.name,/price unknown/);
  assert.equal(byId.get('ollama/clef')?.api,'ollama-systemone');
  assert.deepEqual(byId.get('ollama/clef')?.input,['text','image']);
  assert.equal(byId.get('ollama/clef')?.cost.input,0.192);
  assert.equal(byId.get('ollama-cloud/clef-2:35b-a3b')?.api,'ollama-systemone');
  assert.deepEqual(byId.get('ollama-cloud/clef-2:35b-a3b')?.input,['text','image']);
  assert.equal(byId.get('ollama/nimble')?.api,'ollama-systemone');
  assert.deepEqual(byId.get('ollama/nimble')?.input,['text']);
  assert.equal(byId.get('lunaroute/clef-flash')?.api,'typesafe');
  assert.deepEqual(byId.get('lunaroute/clef-flash')?.input,['text','image']);
  assert.deepEqual(byId.get('lr/djev')?.input,['text','image']);
  assert.equal(byId.get('gemini/gemini-decision-1')?.api,'typesafe');
  assert.deepEqual(byId.get('gemini/gemini-decision-1')?.input,['text','image']);
  assert.deepEqual(byId.get('gemini/gemini-decision-2')?.input,['text']);
  assert.deepEqual(byId.get('typesafe/jev-latest')?.cost,{input:0.042,output:0.042,cacheRead:0.042,cacheWrite:0.042});
  assert.match(byId.get('combo/judge-router')!.name,/\[price variable\]/);
});

test('System One warnings follow exact built-in selectors, not a shared wire or a lookalike',async()=>{
  const ids=['aisenseapi/clef','aisenseapi/nimble','aisenseapi/tev1','eu-jev/eu-jeff-latest','eu-jev/eu-jeff-1.0.0'];
  const {systemone:rows}=await discover(ids.map(id=>({...systemone(id),owned_by:id.split('/')[0]})));
  assert.deepEqual(rows.map(row=>row.id),ids);
  for(const row of rows){
    assert.equal(row.api,'typesafe');
    if(row.id.startsWith('eu-jev/'))assert.match(row.name,/retries may be billed/);
    else assert.match(row.name,row.id.endsWith('/tev1')?/4 questions.*3 KiB/:/4 questions.*8 KiB/);
  }
  const controls=await discover([{...systemone(ids[0]),custom:true},{...systemone(ids[3]),owned_by:'other'},
    systemone('aisenseapi/clef-preview'),systemone('eu-jev/private'),decisions(ids[2])]);
  for(const row of [...controls.systemone,...controls.decisions])assert.doesNotMatch(row.name,/retries may be billed|4 questions/);
});

test('judge names carry one short state marker instead of the full request-format rule',async()=>{
  const found=await discover([systemone('typesafe/jev-latest'),decisions(luna)]);
  assert.equal(found.systemone[0]!.name,'typesafe/jev-latest [state: string or object] [price unknown]');
  assert.doesNotMatch(found.systemone[0]!.name,/nonempty string or record|wrap arrays/);
  assert.doesNotMatch(found.decisions[0]!.name,/\[state:/);
});

test('routes openrouter/* SystemOne judges to stencil-systemone as text-only (v1SystemOneSchema rejects array state) with custom:true fallback to typesafe',async()=>{
  const rows=[
    {id:'openrouter/google/gemini-decision-1',api_format:'systemone',type:'decisions',owned_by:'openrouter',input_modalities:['text','image']},
    {id:'openrouter/typesafe/jev-vision',api_format:'systemone',type:'decisions',capabilities:{vision:true}},
    {id:'openrouter/nace/drex-max-v1.2',api_format:'systemone',type:'decisions',owned_by:'openrouter',input_modalities:['text']},
    {id:'openrouter/custom/judge',api_format:'systemone',type:'decisions',owned_by:'openrouter',custom:true,input_modalities:['text','image'],capabilities:{vision:true}},
    {id:'openrouter/foreign/judge',api_format:'systemone',type:'decisions',owned_by:'other',input_modalities:['text','image']},
    {id:'openrouter/openai/gpt-6-luna',api_format:'decisions',type:'decisions',owned_by:'openrouter',input_modalities:['text','image']},
  ];
  const discovered=await discover(rows);
  assert.deepEqual(discovered.systemone.map(m=>[m.id,m.api,m.input]),[
    ['openrouter/google/gemini-decision-1','stencil-systemone',['text']],
    ['openrouter/typesafe/jev-vision','stencil-systemone',['text']],
    ['openrouter/nace/drex-max-v1.2','stencil-systemone',['text']],
    ['openrouter/custom/judge','typesafe',['text']],
    ['openrouter/foreign/judge','typesafe',['text']],
  ]);
  assert.deepEqual(discovered.decisions.map(m=>[m.id,m.api,m.input]),[
    ['openrouter/openai/gpt-6-luna','openai-decisions',['text']],
  ]);
});
