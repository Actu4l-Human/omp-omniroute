import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {ExtensionAPI} from '@oh-my-pi/pi-coding-agent';
import {mapCatalog,readConfig,type Catalog,type OmniRouteModel} from '../src/catalog.ts';
import {completeOmniRouteArguments,registerOmniRouteComposer,type ComposerSnapshot} from '../src/composer.ts';

test('reserved and provider-shaped literal suggestions remain distinct from gateway actions',()=>{
  const data=['query','omniroute/query','cx/query','omniroute-speech/query'].map(id=>({id}));
  const literal={...snapshot,catalog:mapCatalog({data},readConfig({OMNIROUTE_BASE_URL:'https://fixture.invalid/v1'}))};
  const suggested=(input:string)=>complete('model',input,literal)?.map(item=>item.value);
  assert.deepEqual(suggested('qu'),['-- query']);
  assert.deepEqual(suggested('omniroute/q'),['-- omniroute/query']);
  assert.deepEqual(suggested('-- cx/q'),['-- cx/query']);
  assert.deepEqual(suggested('-- omniroute-speech/q'),['-- omniroute-speech/query']);
  assert.deepEqual(suggested('--health cx/q'),['--health cx/query']);
  assert.deepEqual(suggested('--health -- omniroute/q'),['--health -- omniroute/query']);
  assert.deepEqual(suggested('--health cx/query private-prefix'),[]);
  assert.deepEqual(suggested('-- cx/query private-prefix'),[]);
});

const model=(id:string,kind:OmniRouteModel['kind'],extra:Partial<OmniRouteModel>={}):OmniRouteModel=>(
  {id,kind,api:'openai-completions',input:['text'],reasoning:false,...extra} as OmniRouteModel);
const chat=model('CX/GPT-V2','chat',{reasoning:true,thinking:{mode:'effort',efforts:['low','high'] as NonNullable<OmniRouteModel['thinking']>['efforts']}});
const snapshot:ComposerSnapshot={catalog:{
  models:[chat,model('CX/GPT-V2-shadow','embedding'),model('CX/private-owner','chat'),model('CX/sk-example-secret','chat')],
  metadata:new Map(),rejections:new Map(),
  video:new Map([['openai/sora-2',{sizes:['720x1280']}],['openai/private-owner',{sizes:[]}]]),
} as unknown as Catalog,isPrivate:value=>value.includes('private-owner')};
const complete=(command:string,input:string,snap=snapshot)=>completeOmniRouteArguments(command,input,snap);
const values=(command:string,input:string)=>complete(command,input)?.map(item=>item.value);

test('the optional native shape changes no input, key binding or active shape',()=>{
  let shape:Parameters<ExtensionAPI['registerComposerShape']>[0]|undefined;
  const pi={registerComposerShape:(row:typeof shape)=>{shape=row;}} as ExtensionAPI;
  registerOmniRouteComposer(pi,false);
  assert.equal(shape,undefined);
  registerOmniRouteComposer(pi,true);
  assert.equal(shape!.id,'omniroute');
  const row=shape!.row({text:'typed draft',pad:'  ',gutter:'› ',paddingX:1,overflow:0,accent:(value:string)=>value,
    surface:(value:string)=>value} as Parameters<NonNullable<typeof shape>['row']>[0]);
  assert.match(Array.isArray(row)?row[0]:row.rows[row.textRow],/› typed draft/);
});

test('model completions are exact and private or stale values never appear',()=>{
  assert.deepEqual(values('model','omniroute/CX/priv'),[]);
  assert.deepEqual(values('model','CX/sk-'),[]);
  const matches=complete('model','CX/GPT-V2')!;
  assert.equal(matches[0].value,'CX/GPT-V2');
  assert.match(matches[0].description??'',/low, high/);
  assert.deepEqual(completeOmniRouteArguments('model','CX/'),[]);
  assert.deepEqual(values('context local','  CX/G'),['  CX/GPT-V2']);
  assert.deepEqual(values('context count','gateway --model CX/G'),['gateway --model CX/GPT-V2']);
  assert.deepEqual(values('context count','-- never-complete --m'),[]);
});

test('model suggestions distinguish the standard and extended windows without selecting a tier',()=>{
  const data=[{id:'vendor/tiers',context_window:8000,context_length:64000,max_context_window:64000,max_input_tokens:32000}];
  const catalog=mapCatalog({data},readConfig({OMNIROUTE_BASE_URL:'https://fixture.invalid/v1'}));
  const [suggestion]=complete('model','vendor/tiers',{...snapshot,catalog})!;
  assert.match(suggestion.state??'',/8,?000 standard/);
  assert.match(suggestion.description??'',/32,?000 extended/);
});

test('model suggestions respect local preflight, remote count and moderation ID rules',()=>{
  const longest='v/'.concat('x'.repeat(298));
  const ids=['vendor/chat','vendor/chat+v2','vendor/chat(fast)',longest,longest+'x','_invalid','home/model','CX/private-owner'];
  const snap={...snapshot,catalog:{...snapshot.catalog,models:ids.map(id=>model(id,'chat')),
    moderation:new Set(['vendor/mod','vendor/mod+v2','_invalid',longest+'x','CX/private-owner'])}};
  const labels=(command:string,prefix:string)=>complete(command,prefix,snap)?.map(item=>item.label);
  const local=['vendor/chat','vendor/chat+v2','vendor/chat(fast)',longest];
  assert.deepEqual(labels('context local',''),local);
  assert.deepEqual(labels('context count','--reserve 10 --model '),local);
  for(const mode of ['gateway','messages']){
    assert.deepEqual(labels('context count',`${mode} --model `),['vendor/chat',longest]);
  }
  assert.deepEqual(labels('online moderate','--model '),['vendor/mod']);
  assert.deepEqual(labels('model','vendor/chat+'),['vendor/chat+v2']);
});

test('completion only changes the active structured argument, never prompt text or paths',()=>{
  assert.deepEqual(values('media video','generate openai/s'),['generate openai/sora-2']);
  assert.deepEqual(values('media video','generate openai/sora-2 x.mp4 --size='),['generate openai/sora-2 x.mp4 --size=720x1280']);
  assert.deepEqual(values('media video','generate openai/sora-2 x.mp4 -- tell me --s'),[]);
  assert.deepEqual(values('media video','poll 1234'),[]);
  assert.deepEqual(values('media edit','openai/gpt-image-2 "my output.png" --i'),['openai/gpt-image-2 "my output.png" --image']);
  assert.deepEqual(values('media edit','openai/gpt-image-2 output.png --image ./'),[]);
  assert.deepEqual(values('media voices','pick fi'),['pick fishaudio']);
  assert.deepEqual(values('media voices','pick elevenlabs 123'),[]);
  assert.equal(complete('status','CX/'),null);
});
