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
