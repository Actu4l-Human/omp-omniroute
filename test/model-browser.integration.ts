import {expect,test} from 'bun:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setImmediate} from 'node:timers/promises';
import {AuthStorage} from '@oh-my-pi/pi-ai';
import {closeModelCache} from '@oh-my-pi/pi-catalog/model-cache';
import {ModelRegistry} from '@oh-my-pi/pi-coding-agent/config/model-registry';
import {Settings} from '@oh-my-pi/pi-coding-agent/config/settings';
import {cfgExtendedContext} from '@oh-my-pi/pi-coding-agent/session/context-settings';
import {ExtensionUiController} from '@oh-my-pi/pi-coding-agent/modes/controllers/extension-ui-controller';
import {isFreeModel,pickerPrice} from '@oh-my-pi/pi-coding-agent/modes/view-model/overlays/model-browser';
import {Overlays} from '@oh-my-pi/pi-coding-agent/ui/shell/overlays';
import {signal,UiNode} from '@oh-my-pi/pi-tui';
import {startProcessDriver} from '@oh-my-pi/pi-tui/testing/process-driver';
import {encodeTspJson} from '@oh-my-pi/pi-tui/native/apc';
import {NativeBackend} from '@oh-my-pi/pi-tui/native/backend';
import {assumedHello,TspConnection} from '@oh-my-pi/pi-tui/native/connection';
import {createTestTerminal,type TestTerminal} from '@oh-my-pi/pi-tui/testing/terminal';
import {Reconciler} from '@oh-my-pi/pi-tui/native/reconcile';
import {bubbleEvent,keypathOf,pathTo} from '@oh-my-pi/pi-tui/dispatch';
import type {Effort,Model,ServiceTier} from '@oh-my-pi/pi-ai';
import type {ExtensionAPI,ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import {mapCatalog,readConfig,type Catalog} from '../src/catalog.ts';
import {openModelBrowser} from '../src/model-inspector.ts';
import {pickOperationLabel} from '../src/operation-picker.ts';
import type {ModelTierInspection} from '../src/model-diagnostics.ts';
import type {LocalStore} from '../src/local-store.ts';

const config=readConfig({OMNIROUTE_BASE_URL:'http://127.0.0.1:20128',OMNIROUTE_REQUIRE_TOOLS:'false'});
const atlas='cx/gpt-6.2',luna='cc/claude-sonnet-5-5';
const row=(id:string,name:string)=>({id,name});
const rows=[
  {...row(atlas,'Atlas'),api_format:'responses',context_length:256000,max_output_tokens:8192,pricing:{input:2,output:8},
    capabilities:{tool_calling:true,vision:true,reasoning:true,structured_output:true,effort_tiers:['low','high','none','private-tier']},private:'private-metadata'},
  {...row(luna,'Luna'),owned_by:'claude',context_length:96000,capabilities:{tool_calling:true,vision:false,reasoning:true,structured_output:false,effort_tiers:['high']}},
  row('gh/gpt-6.2','Relay'),
  {...row('lab/embed','Embedding'),type:'embedding',capabilities:{structured_output:true}},
  ...['speech','transcription'].map(subtype=>({...row('lab/voice','Voice'),type:'audio',subtype})),
  {...row('lab/rejected','Rejected'),type:'other'},
];
const session='test-session';
type Thinking=Effort|'off'|undefined;
type Leaf={type:string;id:string;parentId:string|null;model?:string;thinkingLevel?:Thinking};
interface Harness {
  catalog:Catalog;
  term:TestTerminal; screen:()=>string; resize:(columns:number,rows:number)=>void; root:UiNode;
  state:{live:boolean;credential:boolean;idle:boolean;session:string;models:Model[];accept:boolean;selected:Model|undefined;occupancy?:number;
    effort:Thinking;openai:ServiceTier|undefined;anthropic?:ServiceTier;rejectEffort:boolean;leaf:Leaf;beforeSelect?:()=>Promise<void>;
    afterSelect?:()=>void;afterEffort?:()=>void};
  switched:Model[]; healthIds:string[]; changes:string[];
}
interface Options {
  store?:LocalStore; extra?:Record<string,unknown>[]; health?:(id:string,signal?:AbortSignal)=>Promise<unknown>;
  inspection?:ModelTierInspection;
  registry?:ModelRegistry;
}
async function display(exercise:(h:Harness)=>Promise<void>,{store,extra=[],health,inspection,registry}:Options={}) {
  const catalog=mapCatalog({data:[...rows,...extra]},config);
  const models=catalog.models.filter(model=>model.kind==='chat').map(model=>registry?.find('omniroute',model.id)??
    ({...model,provider:'omniroute',baseUrl:config.baseUrl,identity:{class:model.id.startsWith('cc/')?'anthropic':'openai'}} as Model));
  const start={id:'start',type:'message',parentId:null},entries=new Map<string,Leaf>([[start.id,start]]);
  const state:Harness['state']={live:true,credential:true,idle:true,session,models,accept:true,selected:models.find(model=>model.id===luna),
    effort:'low',openai:'default',rejectEffort:false,leaf:start};
  const size=signal({columns:108,rows:32}),switched:Model[]=[],healthIds:string[]=[],notices:string[]=[],changes:string[]=[];
  const advance=(type:string,fields:Partial<Leaf>={})=>{
    state.leaf={...fields,type,parentId:state.leaf.id,id:`entry-${entries.size}`};entries.set(state.leaf.id,state.leaf);
  };
  let failure:unknown;
  const pi={setModel:async(model:Model)=>{
    switched.push(model);await state.beforeSelect?.();
    if(!state.accept)return false;
    state.selected=model;advance('model_change',{model:`omniroute/${model.id}`});state.afterSelect?.();return true;
  },getThinkingLevel:()=>state.effort,setThinkingLevel:(value:Thinking)=>{
    changes.push(`effort:${value}`);if(!state.rejectEffort){state.effort=value;advance('thinking_level_change',{thinkingLevel:value});state.afterEffort?.();}
  },getServiceTiers:()=>({openai:state.openai,...(state.anthropic?{anthropic:state.anthropic}:{})}),setServiceTier:(family:string,value:ServiceTier|undefined)=>{
    changes.push(`${family}:${value}`);state.openai=value;advance('service_tier_change');
  }} as ExtensionAPI;
  const ctx={hasUI:true,mode:'tui',sessionManager:{getSessionId:()=>state.session,getLeafId:()=>state.leaf.id,getEntry:(id:string)=>entries.get(id)},
    modelRegistry:{isSelectorSuppressed:()=>false,getAvailableForProviders:()=>state.models,
      mirrorInputs:registry?.mirrorInputs.bind(registry),fitContextWindow:registry?.fitContextWindow.bind(registry)},
    models:{list:()=>state.models,current:()=>state.selected},isIdle:()=>state.idle,
    getContextUsage:()=>state.occupancy===undefined?undefined:{tokens:state.occupancy,contextWindow:state.selected?.contextWindow},ui:{
      notify:(message:string)=>{notices.push(message);},
      custom:async(factory:(host:{size:typeof size},theme:undefined,keys:undefined,done:()=>void)=>Promise<UiNode>)=>{
        const {promise,resolve}=Promise.withResolvers<void>();
        const root=await factory({size},undefined,undefined,resolve).catch(error=>{failure=error;throw error;});
        const term=createTestTerminal(()=>({layer:root}),size());
        try{
          term.focus(root);
          await setImmediate();
          await exercise({term,root,catalog,state,switched,healthIds,changes,screen:()=>{term.render();return term.screen().join('\n');},
            resize:(columns,rows)=>{size.set({columns,rows});term.resize(columns,rows);}});
          for(let i=0;i<3;i++)term.press('escape');
          await promise;
        }catch(error){failure=error;}
        finally{term.dispose();}
      },
    }} as unknown as ExtensionContext;
  const handled=await openModelBrowser(ctx,pi,catalog,undefined,model=>state.live && (!model || model.baseUrl===config.baseUrl),async(id,signal)=>{
    healthIds.push(id);return health?.(id,signal);
  },store,undefined,undefined,{canSwitch:()=>state.credential,latestInspection:()=>inspection});
  if(failure)throw failure;
  expect(notices).toEqual([]);
  expect(handled).toBe(true);
}

const longModel={id:'cx/gpt-6.3-context-fixture',name:'Long context fixture',owned_by:'codex',api_format:'responses',
  context_window:272000,max_context_window:872000,context_length:872000,max_input_tokens:872000};

async function contextDisplay(exercise:(h:Harness,settings:Settings)=>Promise<void>,extra:Record<string,unknown>[]=[]){
  const root=await mkdtemp(join(tmpdir(),'omniroute-browser-context-')),auth=await AuthStorage.create(':memory:');
  const settings=Settings.isolated();
  const registry=new ModelRegistry(auth,join(root,'models.yml'),{ignoreLocalModelConfig:true,cacheDbPath:join(root,'models.db'),settings,
    fetch:async()=>{throw new Error('Unexpected registry network');}});
  cfgExtendedContext.override(settings,false);
  const data=[longModel,...extra];
  try{
    registry.registerProvider('omniroute',{baseUrl:config.baseUrl,apiKey:'fixture-browser-key',api:'openai-completions',
      fetchDynamicModels:async()=>mapCatalog({data},config).models},root);
    await registry.refreshRuntimeProviders('online');
    await display(h=>exercise(h,settings),{registry,extra:data});
  }finally{registry.clearSourceRegistrations(root);auth.close();closeModelCache();await rm(root,{recursive:true,force:true});}
}

function query(term:TestTerminal,value:string) {
  term.press('/');term.press('ctrl+u');term.paste(value);term.press('escape');
}

/** Collect every fact page of the open detail or comparison, proving each page advance. */
function allFacts(term:TestTerminal,screen:()=>string):string {
  let page=screen(),all=page;
  let position=page.match(/Facts (\d+)\/(\d+)/);
  while(position && Number(position[1])<Number(position[2])){
    term.press('pageDown');
    page=screen();all+='\n'+page;
    const next=page.match(/Facts (\d+)\/(\d+)/);
    expect(next?.[1]).not.toBe(position[1]);
    position=next;
  }
  return all;
}

test('live search combines mapped capability, context and pricing filters without leaking metadata',async()=>{
  await display(async({term,screen,healthIds,switched,resize})=>{
    expect(screen()).toContain('Atlas');
    term.press('/');term.type('Atlas');
    expect(screen()).toContain('Atlas');
    expect(screen()).not.toContain('Luna');
    term.press('ctrl+u');term.paste('https://private.invalid/v1');
    expect(screen()).not.toContain('private.invalid');
    term.press('escape');
    query(term,'provider:cx kind:chat tools:yes vision:yes reasoning:high context:128k price:known');
    expect(screen()).toContain('Atlas');
    expect(screen()).not.toContain('Luna');
    term.press('enter');
    expect(screen()).toMatch(/Fast.*eligible/i);
    expect(screen()).toMatch(/Estimated.*\$2.*\$8/i);
    expect(screen()).not.toContain('private-');
    expect(healthIds).toEqual([]);
    expect(switched).toEqual([]);
    term.press('escape');
    query(term,'kind:chat tools:unknown vision:unknown reasoning:unknown context:unknown price:unknown');
    expect(screen()).toContain('Relay');
    expect(screen()).not.toContain('Atlas');
    query(term,'kind:embedding context:unknown price:unknown');
    expect(screen()).toContain('Embedding');
    resize(48,18);
    expect(screen()).toContain('Embedding');
  });
});

test('guided filters can be composed and reset without changing the search',async()=>{
  await display(async({term,screen})=>{
    query(term,'lab/');
    term.press('g');term.press('down');term.press('right');term.press('right');term.press('enter');
    expect(screen()).toContain('Embedding');
    expect(screen()).not.toContain('Voice');
    term.press('g');term.press('down');term.press('left');term.press('left');term.press('enter');
    expect(screen()).toContain('Voice');
    expect(screen()).not.toContain('Atlas');
  });
});

test('keyboard filters and details distinguish structured output declarations from unknowns',async()=>{
  await display(async({term,screen,resize,switched,healthIds})=>{
    const focusStructured=()=>{
      term.press('g');
      for(let i=0;i<8 && !/›\s+Structured output/.test(screen());i++)term.press('down');
      expect(screen()).toMatch(/›\s+Structured output:/);
    };
    expect(screen()).toContain('structured:yes');
    resize(48,18);focusStructured();
    term.press('right');term.press('enter');
    expect(screen()).toContain('Atlas');
    expect(screen()).not.toMatch(/Luna|Relay|Embedding/);
    resize(108,32);term.press('enter');
    expect(screen()).toMatch(/Structured.*reported yes/i);
    term.press('escape');
    focusStructured();term.press('right');term.press('enter');
    expect(screen()).toContain('Luna');
    expect(screen()).not.toMatch(/Atlas|Relay|Embedding/);
    term.press('enter');expect(screen()).toMatch(/Structured.*reported no/i);term.press('escape');
    query(term,'structured:unknown'); // A typed filter combines with the guided filter.
    expect(screen()).toContain('0 results');
    focusStructured();term.press('right');term.press('enter');
    expect(screen()).toContain('Relay');
    expect(screen()).not.toMatch(/Atlas|Luna|Embedding/);
    term.press('enter');expect(screen()).toContain('Structured output: Not reported');
    expect(switched).toEqual([]);expect(healthIds).toEqual([]);
  });
});

test('context filters separate mapped tiers from verified active or projected input and exclude fallbacks',async()=>{
  const capped={...longModel,id:'cx/gpt-6.3-capped-fixture',name:'Input capped fixture',max_input_tokens:400000};
  await contextDisplay(async({term,screen,state,resize,switched,healthIds},settings)=>{
    resize(180,36);
    term.press('g');
    for(const label of ['Standard context','Extended context','Effective input'])expect(screen()).toContain(`${label}: Any`);
    term.press('escape');
    query(term,'context:>=272k');
    expect(screen()).toContain(longModel.name);
    query(term,'context:273k');
    expect(screen()).toContain('0 results');
    query(term,'extended:872k');
    expect(screen()).toContain(longModel.name);
    expect(screen()).not.toContain(capped.name);
    query(term,'effective:273k');
    expect(screen()).toContain('0 results');
    cfgExtendedContext.override(settings,true);
    query(term,'effective:401k');
    expect(screen()).toContain(longModel.name);
    expect(screen()).not.toContain(capped.name);
    query(term,'effective:400k');
    expect(screen()).toContain(capped.name);
    query(term,`${longModel.id} effective:800k`);term.press('enter');
    const facts=allFacts(term,screen);
    expect(facts).toContain('Standard context: 272,000 tokens');
    expect(facts).toContain('Extended context: 872,000 tokens');
    expect(facts).toContain('OMP projected window: 872,000 tokens');
    expect(facts).toContain('Usable input window: 872,000 tokens');
    term.press('escape');
    // An already-selected row is real session state, not a candidate to be refit.
    state.selected=state.models.find(model=>model.id===longModel.id);
    query(term,`${longModel.id} effective:800k`);
    expect(screen()).toContain('0 results');
    query(term,`${longModel.id} effective:272k`);
    expect(screen()).toContain(longModel.name);
    state.selected=state.models.find(model=>model.id===luna);
    state.models=state.models.map(model=>model.id==='gh/gpt-6.2'?{...model,contextWindow:1000000,maxContextWindow:1000000}:model);
    query(term,'gh/gpt-6.2 context:unknown');
    expect(screen()).toContain('Relay');
    for(const filter of ['context:1','extended:1','effective:1']){
      query(term,`gh/gpt-6.2 ${filter}`);
      expect(screen()).toContain('0 results');
    }
    state.credential=false;
    query(term,`${longModel.id} effective:1`);
    expect(screen()).toContain('0 results');
    query(term,`${longModel.id} extended:872k`);
    expect(screen()).toContain(longModel.name);
    expect(healthIds).toEqual([]);expect(switched).toEqual([]);
  },[capped]);
});

test('long-context cache rates remain distinct from ordinary cache prices',async()=>{
  const id='relay/tiered-price';
  await display(async({term,screen,resize})=>{
    resize(180,40);query(term,id);term.press('enter');
    const facts=allFacts(term,screen);
    expect(facts).toContain('Cache estimate: $0.5 read / $2 write');
    expect(facts).toContain('Long-context cache: $1 read / $4 write');
  },{extra:[{id,pricing:{input:2,output:5,cached:0.5,cache_creation:2,
    long_context:{threshold:80000,input:4,output:10,cached:1,cache_creation:4}}}]});
});

test('Gemini details add a conditional schema caution without changing the structured-output fact or making requests',async()=>{
  const id='gemini/gemini-2.5-flash';
  await display(async({term,screen,resize,switched,healthIds,changes})=>{
    resize(124,32);
    query(term,id);term.press('enter');
    const details=screen();
    expect(details).toContain(`omniroute/${id}`);
    expect(details).toContain('Structured output: Gateway advertised only · reported yes · route unverified');
    expect(details).toContain('Structured output caution: structured output may be omitted when tools are present');
    term.press('escape');query(term,atlas);term.press('enter');
    expect(screen()).toContain('Structured output: Gateway advertised only · reported yes · route unverified');
    expect(screen()).not.toContain('Structured output caution');
    expect(switched).toEqual([]);expect(healthIds).toEqual([]);expect(changes).toEqual([]);
  },{extra:[{id,owned_by:'gemini',root:'gemini-2.5-flash',parent:null,api_format:'chat',supported_endpoints:['chat'],
    capabilities:{tool_calling:true,structured_output:true}}]});
});

test('advertised Chat video input is a read-only fact in details and comparison',async()=>{
  const advertised='lab/advertises-video',plain='lab/ordinary-chat';
  const label='advertises video input (Chat video_url); not mapped by omniroute';
  const common={name:'Example chat',api_format:'chat',input_modalities:['text','image']};
  await display(async({term,screen,resize,switched,healthIds,changes})=>{
    resize(180,32);
    query(term,advertised);term.press('enter');
    const advertisedDetails=allFacts(term,screen);
    expect(advertisedDetails).toContain(`omniroute/${advertised}`);
    expect(advertisedDetails).toContain(`Video input evidence: ${label}`);
    expect(advertisedDetails).not.toContain('Native video_read');
    term.press('escape');term.press('c');
    query(term,plain);term.press('enter');
    const plainDetails=allFacts(term,screen);
    expect(plainDetails).toContain(`omniroute/${plain}`);
    expect(plainDetails).not.toContain('Video input evidence');
    term.press('escape');term.press('c');term.press('v');
    const comparison=allFacts(term,screen);
    expect(comparison).toContain('Comparison · pinned models');
    expect(comparison).toContain(`omniroute/${advertised}`);
    expect(comparison).toContain(`omniroute/${plain}`);
    expect(comparison.split(label)).toHaveLength(2);
    expect(switched).toEqual([]);expect(healthIds).toEqual([]);expect(changes).toEqual([]);
  },{extra:[{...common,id:advertised,input_modalities:['text','image','video']},{...common,id:plain}]});
});

test('details classify capability support without implying unverified availability',async()=>{
  const relay='lab/media-relay',chat='lab/chat-audio';
  await display(async({term,screen,resize,switched,healthIds,changes})=>{
    resize(180,40);
    query(term,'lab/');
    const list=screen();
    expect(list).toMatch(/Media relay[^\n]*Tools · Vision/);
    expect(list).not.toMatch(/Media relay[^\n]*Audio|Media relay[^\n]*Video/);
    query(term,relay);term.press('enter');
    const media=allFacts(term,screen);
    expect(media).toContain('Tools: Native mapped · reported by gateway');
    expect(media).toContain('Vision: Native mapped · reported by gateway');
    expect(media).toContain('Structured output: Not reported');
    expect(media).toContain('Audio input: Override required · trusted verified_audio_input; host gates apply');
    expect(media).toContain('Video: Override required · trusted verified_video_read and verified audio');
    term.press('escape');query(term,chat);term.press('enter');
    const translated=allFacts(term,screen);
    expect(translated).toContain('Audio input: Gateway advertised only · no OMP audio lane on this route');
    expect(translated).toContain('Vision: Unsupported · text only · reported by gateway');
    expect(translated).toContain('Tools: Not reported · OMP may still send tools; route unverified');
    expect(translated).not.toContain('Override required');
    term.press('escape');query(term,atlas);term.press('enter');
    const reported=allFacts(term,screen);
    expect(reported).toContain('Structured output: Gateway advertised only · reported yes · route unverified');
    expect(reported).toContain('Reasoning: Native mapped · reported by gateway');
    expect(reported).not.toMatch(/Audio input|Video:/);
    term.press('escape');query(term,luna);term.press('enter');
    expect(allFacts(term,screen)).toContain('Vision: Unsupported · text only · reported by gateway');
    expect(switched).toEqual([]);expect(healthIds).toEqual([]);expect(changes).toEqual([]);
  },{extra:[{id:relay,name:'Media relay',owned_by:'lab',api_format:'responses',supported_endpoints:['responses'],
    input_modalities:['text','image','audio'],capabilities:{tool_calling:true,video_read:true}},
  {id:chat,name:'Chat audio',api_format:'chat',input_modalities:['text','audio']}]});
});

test('details separate the native tier toggle, gateway evidence, session intent and a reported mismatch',async()=>{
  await display(async({term,screen,resize,state,switched,healthIds,changes})=>{
    resize(180,40);
    term.press('enter');
    const codex=allFacts(term,screen);
    expect(codex).toContain(`omniroute/${atlas}`);
    expect(codex).toContain('Fast / Flex: Eligible to request Priority and Flex · serving not confirmed');
    expect(codex).toContain('Native tier toggle: Host supported · OpenAI family · /fast Priority, /slow Flex');
    expect(codex).toContain('Gateway tier evidence: Codex route · forwarded; key/connection may override');
    expect(codex).toContain('Tier preference: Default · OpenAI session intent; not wire evidence');
    expect(codex).toContain('Last request tier: Requested: priority · Reported: default · Mismatch: not confirmed');
    expect(codex).not.toMatch(/Priority (?:served|confirmed)|private-/);
    term.press('escape');state.anthropic='priority';
    query(term,luna);term.press('enter');
    const claude=allFacts(term,screen);
    expect(claude).toContain('Fast / Flex: Unavailable · OMP does not send Claude Fast to this relay');
    expect(claude).toContain('Native tier toggle: Unsupported · Claude Fast is first-party Anthropic only');
    expect(claude).toContain('Gateway tier evidence: Not applicable · OMP sends no tier on this mapping');
    expect(claude).toContain('Tier preference: Priority · Anthropic session intent; not sent on this mapping');
    expect(claude).not.toContain('Last request tier');
    expect(switched).toEqual([]);expect(healthIds).toEqual([]);expect(changes).toEqual([]);
  },{inspection:{requestedModel:atlas,requestedTier:'priority',servedTier:'default'}});
});

test('the local browser distinguishes effective Vision from mapped Vision and predicts the tier without a request',async()=>{
  await display(async({term,screen,state,resize,switched,healthIds,changes})=>{
    resize(180,40);state.openai='ultrafast';
    const atlasModel=state.models.find(model=>model.id===atlas)!;
    state.models=state.models.map(model=>model===atlasModel?{...model,api:'openai-responses',contextWindow:64000}:model);
    term.press('enter');
    const facts=allFacts(term,screen);
    expect(facts).toMatch(/Vision wire: OMP can send images.*acceptance untested/i);
    expect(facts).toContain('OMP projected window: 64,000 tokens');
    expect(facts).toMatch(/Projected request tier: Priority/);
    expect(facts).toContain('Last request tier: Requested: priority · Reported: default · Mismatch: not confirmed');
    state.credential=false;term.press('home');
    expect(allFacts(term,screen)).not.toContain('Projected request tier: Priority');
    expect(switched).toEqual([]);expect(healthIds).toEqual([]);expect(changes).toEqual([]);
  },{inspection:{requestedModel:atlas,requestedTier:'priority',servedTier:'default'}});
});

test('an unverified OpenAI relay distinguishes no session override from a projected but unverified request',async()=>{
  const relay='another/gpt-6.2';
  await display(async({term,screen,state,resize,changes,switched,healthIds})=>{
    resize(180,40);state.openai=undefined;
    query(term,relay);term.press('enter');
    const clear=allFacts(term,screen);
    expect(clear).toContain('Projected request tier: None · no session override');
    state.openai='ultrafast';term.press('home');
    const projected=allFacts(term,screen);
    expect(projected).toContain('Projected request tier: Priority · resolves from Ultrafast · gateway support unverified');
    expect(projected).not.toContain('Eligible to request');
    expect(changes).toEqual([]);expect(switched).toEqual([]);expect(healthIds).toEqual([]);
  },{extra:[{id:relay,owned_by:'vendor'}]});
});

test('comparison keeps mapped Vision visible when the exact native guard omits images',async()=>{
  const mirror='vendor/deepseek-v4-flash';
  await display(async({term,screen,state,resize,switched,healthIds})=>{
    resize(180,40);
    state.models=state.models.map(model=>model.id===mirror && model.api==='openai-completions'?
      {...model,compat:{...model.compat,stripImageInput:true}}:model);
    query(term,mirror);term.press('enter');
    const mirrorFacts=allFacts(term,screen);
    expect(mirrorFacts).toContain('Vision: Native mapped');
    expect(mirrorFacts).toContain('Vision wire: OMP omits images on this route');
    term.press('escape');term.press('c');
    query(term,atlas);term.press('c');term.press('v');
    const comparison=allFacts(term,screen);
    expect(comparison).toMatch(/Vision wire\s+OMP omits images.*OMP can send images/);
    expect(switched).toEqual([]);expect(healthIds).toEqual([]);
  },{extra:[{id:mirror,owned_by:'vendor',input_modalities:['text','image'],capabilities:{vision:true}}]});
});

test('a Copilot relay shows inherited tier intent as withheld rather than as a wire request',async()=>{
  await display(async({term,screen,resize,state,switched,changes})=>{
    state.openai='priority';resize(180,40);
    query(term,'gh/gpt');term.press('enter');
    const relay=allFacts(term,screen);
    expect(relay).toContain('Fast / Flex: Unavailable · extension withholds service_tier for GitHub Copilot');
    expect(relay).toContain('Native tier toggle: Host supported · OpenAI family · /fast Priority, /slow Flex');
    expect(relay).toContain('Gateway tier evidence: Withheld · extension strips service_tier for GitHub Copilot');
    expect(relay).toContain('Tier preference: Priority · OpenAI session intent; withheld for GitHub Copilot');
    expect(relay).toContain('Projected request tier: None · withheld for GitHub Copilot');
    expect(relay).not.toContain('Last request tier');
    term.press('s');
    expect(screen()).toContain('Tier preference: Priority (OpenAI, inherited) · withheld for GitHub Copilot');
    expect(screen()).not.toMatch(/Change tier|Requested:/);
    expect(switched).toEqual([]);expect(changes).toEqual([]);
  },{inspection:{requestedModel:atlas,requestedTier:'priority',servedTier:'default'}});
});

test('a narrow terminal keeps capability and tier verdicts readable without leaking unrecognized wire values',async()=>{
  await display(async({term,screen,resize})=>{
    resize(48,18);term.press('enter');
    const narrow=allFacts(term,screen);
    expect(narrow).toContain('Tools: Native mapped');
    expect(narrow).toContain('Native tier toggle');
    // Two-line wrapping may split a fact; the closed literal still appears and the forged values never do.
    expect(narrow).toContain('unrecognized');
    expect(narrow).toMatch(/Gateway tier evidence: Codex route/);
    expect(narrow).not.toMatch(/sk-live|private|…/);
  },{inspection:{requestedModel:atlas,requestedTier:'sk-live-private-token',servedTier:'Bearer private'} as unknown as ModelTierInspection});
  await display(async({term,screen,resize,state})=>{
    state.openai='priority';state.anthropic='priority';resize(48,18);
    for(const target of [atlas,luna,'gh/gpt-6.2']){
      query(term,target);term.press('enter');
      const narrow=allFacts(term,screen);
      expect(narrow).toContain(`omniroute/${target}`);
      // Every tier verdict fits the two-line narrow fact without an ellipsis.
      expect(narrow).not.toContain('…');
      if(target===atlas)expect(narrow).toContain('Mismatch: not confirmed');
      term.press('escape');
    }
  },{inspection:{requestedModel:atlas,requestedTier:'priority',servedTier:'default'}});
});

test('comparison requires two explicit pins and keeps both exact selectors visible',async()=>{
  await display(async({term,screen,resize,state,switched})=>{
    term.press('c');term.press('v');
    expect(screen()).toMatch(/two models/i);
    term.press('down');term.press('c');term.press('v');
    expect(screen()).toMatch(/Comparison/i);
    expect(screen()).toContain(`omniroute/${atlas}`);
    expect(screen()).toContain(`omniroute/${luna}`);
    expect(screen()).toMatch(/Estimated.*Unknown/i);
    resize(48,18);
    expect(screen()).toContain(`omniroute/${atlas}`);
    expect(screen()).toContain(`omniroute/${luna}`);
    state.live=false;term.press('down');
    expect(screen()).toMatch(/reopen/i);
    expect(screen()).not.toContain(`omniroute/${atlas}`);
    expect(switched).toEqual([]);
  });
});

test('favourites persist as hashes and only match mapped canonical selectors across opens',async()=>{
  let value:unknown=['omniroute/cc/claude-sonnet-5-5','arbitrary-private-data'];
  const store:LocalStore={read:async()=>value,write:async(_name,next)=>{value=next;}};
  await display(async({term,screen})=>{
    term.press('f');await setImmediate();
    expect(screen()).toContain('Favourite');
    expect(JSON.stringify(value)).toMatch(/^\["[0-9a-f]{64}"\]$/);
  },{store});
  await display(async({term,screen})=>{
    term.press('b');
    expect(screen()).toContain('Atlas');
    expect(screen()).not.toContain('Luna');
    expect(screen()).not.toContain('private-data');
    term.press('f');await setImmediate();
    expect(screen()).toMatch(/No favou?rites/i);
    expect(value).toEqual([]);
  },{store});
});

test('explicit native switch rejects stale ownership, stale registry rows, busy sessions and specialties',async()=>{
  await display(async({term,screen,state,switched})=>{
    term.press('enter');
    expect(switched).toEqual([]);
    term.press('s');state.idle=false;term.press('enter');
    expect(screen()).toMatch(/idle/i);
    state.idle=true;term.press('s');
    state.models=state.models.map(model=>model.id===atlas?{...model,baseUrl:'https://private.invalid/v1'}:model);
    term.press('enter');
    expect(screen()).toMatch(/not selectable/i);
    expect(screen()).not.toContain('private.invalid');
    term.press('escape');query(term,'kind:tts');term.press('enter');term.press('s');
    expect(screen()).toMatch(/only.*chat/i);
    expect(switched).toEqual([]);
  });
  await display(async({term,screen,state,switched})=>{
    term.press('enter');term.press('s');state.models=[...state.models,state.models[0]];term.press('enter');
    expect(screen()).toMatch(/not selectable/i);
    expect(switched).toEqual([]);
  });
  await display(async({term,screen,state,switched})=>{
    term.press('enter');term.press('s');state.session='different-session';term.press('enter');
    expect(screen()).toMatch(/reopen/i);
    expect(switched).toEqual([]);
  });
  await display(async({term,screen,state,switched})=>{
    term.press('enter');term.press('s');state.live=false;term.press('enter');
    expect(screen()).toMatch(/reopen/i);
    expect(switched).toEqual([]);
  });
});

test('a wire alias introduced during review cannot change the selected model or any session controls',async()=>{
  await display(async({term,screen,state,switched,changes})=>{
    term.press('enter');term.press('s');term.press('e');
    state.models=state.models.map(model=>model.id===atlas?{...model,requestModelId:'not-approved/private-id'}:model);
    term.press('enter');await setImmediate();
    expect(screen()).toMatch(/not selectable|wire ID/i);
    expect(screen()).not.toContain('private-id');
    expect(switched).toEqual([]);expect(changes).toEqual([]);
  });
});

test('native switch calls OMP only on a target-bound confirmation and reports OMP decline',async()=>{
  await display(async({term,screen,state,switched,root})=>{
    state.accept=false;
    term.press('enter');term.press('s');
    expect(switched).toEqual([]);
    expect(screen()).toContain(`omniroute/${atlas}`);
    // A generic native action addressed to the sheet is not a confirmation.
    bubbleEvent([root],{type:'action',key:'',act:'enter',mods:[]});
    expect(switched).toEqual([]);
    term.press('enter',{kind:'repeat'});
    expect(switched).toEqual([]);
    term.press('enter');await setImmediate();
    expect(switched.map(model=>model.id)).toEqual([atlas]);
    expect(screen()).toMatch(/did not switch/i);
    state.accept=true;term.press('s');
    const control=root.children().find(node=>node.props().aria==='Confirm model switch')!;
    const path=pathTo(term.surface.layer(),control);
    const key=keypathOf(path),act=control.key()!;
    bubbleEvent([root],{type:'action',key:'',act,mods:[]});
    expect(switched.map(model=>model.id)).toEqual([atlas]);
    bubbleEvent(path,{type:'action',key,act,mods:[]});await setImmediate();
    expect(switched.map(model=>model.id)).toEqual([atlas,atlas]);
    expect(screen()).toMatch(/switched to/i);
  });
});

test('long Claude sessions can explicitly switch to Codex after a standard-window warning or an extended-window review',async()=>{
  for(const extended of [false,true])await contextDisplay(async({term,screen,state,resize,switched,healthIds,changes},settings)=>{
    resize(180,40);
    state.occupancy=497051;
    if(state.selected)state.selected={...state.selected,contextWindow:1000000};
    query(term,longModel.id);term.press('enter');term.press('s');
    expect(screen()).toContain(`Current: omniroute/${luna}`);
    expect(screen()).toMatch(/497,051[\s\S]*272,000[\s\S]*exceeds/);
    expect(switched).toEqual([]);
    if(extended){
      cfgExtendedContext.override(settings,true);term.press('enter');
      expect(screen()).toMatch(/context.*changed.*review.*again/i);
      expect(switched).toEqual([]);
      term.press('s');
      expect(screen()).toMatch(/497,051[\s\S]*872,000[\s\S]*fits/);
      state.occupancy=498000;term.press('enter');
      expect(screen()).toMatch(/context.*changed.*review.*again/i);
      expect(switched).toEqual([]);
      term.press('s');
      expect(screen()).toMatch(/498,000[\s\S]*872,000[\s\S]*fits/);
    }
    term.press('enter');await setImmediate();
    expect(switched).toHaveLength(1);
    expect(switched[0]).toBe(state.models.find(model=>model.id===longModel.id));
    expect(screen()).toContain(`Switched to omniroute/${longModel.id}.`);
    expect(healthIds).toEqual([]);expect(changes).toEqual([]);
  });
});

test('switch review exposes current and proposed choices and applies only eligible options after confirmation',async()=>{
  await display(async({term,screen,state,root,switched,changes})=>{
    term.press('enter');term.press('s');
    expect(screen()).toContain(`Current: omniroute/${luna}`);
    expect(screen()).toContain(`Proposed: omniroute/${atlas}`);
    expect(screen()).toMatch(/openai.*session/i);
    expect(screen()).toMatch(/Requested: priority.*Reported: default/i);
    expect(screen()).toContain('Mismatch: not confirmed');
    expect(screen()).toContain('Tier preference: Default → Unchanged');
    term.press('e');term.press('e');
    expect(screen()).toMatch(/Thinking.*low.*high/i);
    expect(screen()).not.toMatch(/private-tier/);
    const tier=root.children().find(node=>String(node.props().aria).includes('Change tier'))!;
    const path=pathTo(term.surface.layer(),tier);
    bubbleEvent(path,{type:'action',key:keypathOf(path),act:tier.key()!,mods:[]});
    expect(screen()).toMatch(/Tier.*default.*priority/i);
    expect(changes).toEqual([]);expect(switched).toEqual([]);
    term.press('enter');await setImmediate();
    expect(state.selected?.id).toBe(atlas);
    expect(changes).toEqual(['effort:high','openai:priority']);
    expect(screen()).toMatch(/Switched.*Thinking.*high/i);
    expect(screen()).toMatch(/tier.*priority.*not confirmed/i);
  },{inspection:{requestedModel:atlas,requestedTier:'priority',servedTier:'default'}});
});

test('review never offers a tier for a Copilot relay or replays an older Tern confirmation',async()=>{
  await display(async({term,screen,root,switched,changes})=>{
    term.press('enter');term.press('s');
    const old=root.children().find(node=>node.props().aria==='Confirm model switch')!.key()!;
    term.press('t');
    const current=root.children().find(node=>node.props().aria==='Confirm model switch')!;
    bubbleEvent(pathTo(term.surface.layer(),current),{type:'action',key:old,act:old,mods:[]});
    expect(switched).toEqual([]);
    term.press('escape');term.press('escape');query(term,'gh/gpt');term.press('enter');term.press('s');
    expect(screen()).not.toMatch(/Change tier|Requested: priority|Reported: default/i);
    term.press('t');term.press('enter');await setImmediate();
    expect(switched.map(model=>model.id)).toEqual(['gh/gpt-6.2']);
    expect(changes).toEqual([]);
  },{inspection:{requestedModel:atlas,requestedTier:'priority',servedTier:'default'}});
});

test('effort and tier on the active model do not reselect it or reset a role or fallback chain',async()=>{
  await display(async({term,screen,state,switched,changes})=>{
    state.selected=state.models.find(model=>model.id===atlas);
    term.press('enter');term.press('s');term.press('e');term.press('e');term.press('t');term.press('enter');await setImmediate();
    expect(switched).toEqual([]);
    expect(changes).toEqual(['effort:high','openai:priority']);
    expect(screen()).toMatch(/Thinking.*high.*Tier preference.*Priority/i);
  });
});
test('a change of credential, branch, idle state or active model suppresses uncommitted options',async()=>{
  for(const mutate of [(state:Harness['state'])=>{state.credential=false;},state=>{state.idle=false;},
    state=>{state.leaf={id:'branch-elsewhere',type:'message',parentId:null};}]){
    await display(async({term,screen,state,changes})=>{
      const release=Promise.withResolvers<void>();
      state.beforeSelect=()=>release.promise;
      term.press('enter');term.press('s');term.press('e');term.press('t');term.press('enter');
      mutate(state);release.resolve();await setImmediate();
      expect(changes).toEqual([]);
      expect(screen()).toMatch(/accepted.*not applied/is);
    });
  }
  await display(async({term,screen,state,switched})=>{
    term.press('enter');term.press('s');term.press('e');
    state.selected=state.models.find(model=>model.id==='gh/gpt-6.2');
    term.press('enter');await setImmediate();
    expect(switched).toEqual([]);
    expect(screen()).toMatch(/current model.*changed/i);
  });
  await display(async({term,screen,state,changes})=>{
    state.afterSelect=()=>{state.selected=state.models.find(model=>model.id==='gh/gpt-6.2');};
    term.press('enter');term.press('s');term.press('e');term.press('t');term.press('enter');await setImmediate();
    expect(changes).toEqual([]);
    expect(screen()).toMatch(/accepted.*not applied/is);
  });
});

test('an OMP effort clamp is reported as partial and does not apply a tier',async()=>{
  await display(async({term,screen,state,changes})=>{
    state.rejectEffort=true;
    term.press('enter');term.press('s');term.press('e');term.press('e');term.press('t');term.press('enter');await setImmediate();
    expect(state.selected?.id).toBe(atlas);
    expect(changes).toEqual(['effort:high']);
    expect(screen()).toMatch(/switched.*OMP kept.*low.*tier.*not applied/is);
  });
});

test('a branch handoff during the native effort update leaves the tier unchanged',async()=>{
  await display(async({term,screen,state,changes})=>{
    state.afterEffort=()=>{state.leaf={id:'new-leaf',type:'message',parentId:null};};
    term.press('enter');term.press('s');term.press('e');term.press('e');term.press('t');term.press('enter');await setImmediate();
    expect(state.effort).toBe('high');
    expect(changes).toEqual(['effort:high']);
    expect(screen()).toMatch(/thinking.*high.*tier not applied/is);
  });
});

test('a rejected native promise reports an already landed switch without applying optional controls',async()=>{
  await display(async({term,screen,state,changes})=>{
    state.afterSelect=()=>{throw new Error('Bearer fixture-private-key');};
    term.press('enter');term.press('s');term.press('e');term.press('t');term.press('enter');await setImmediate();
    expect(state.selected?.id).toBe(atlas);
    expect(changes).toEqual([]);
    expect(screen()).toMatch(/currently selected.*options were not applied/is);
    expect(screen()).not.toContain('fixture-private-key');
  });
});

test('clearing the native override does not request a default tier',async()=>{
  await display(async({term,screen,state,changes})=>{
    state.openai='priority';
    term.press('enter');term.press('s');term.press('t');term.press('t');
    expect(screen()).toMatch(/Tier.*Priority.*Flex/i);
    term.press('t');term.press('enter');await setImmediate();
    expect(state.openai).toBeUndefined();
    expect(changes).toEqual(['openai:undefined']);
    expect(screen()).toMatch(/tier override cleared/i);
  });
});

test('health is demand-only, allowlisted and cancelled when leaving an inspection',async()=>{
  const pending=Promise.withResolvers<unknown>();
  let requestSignal:AbortSignal|undefined;
  await display(async({term,screen,healthIds})=>{
    term.press('enter');expect(healthIds).toEqual([]);
    term.press('h');term.press('h');
    expect(healthIds).toEqual([atlas]);
    term.press('escape');
    expect(requestSignal?.aborted).toBe(true);
    pending.resolve({id:atlas,state:'private-health-payload'});await setImmediate();
    expect(screen()).not.toMatch(/private-health|loading health/i);
    term.press('down');term.press('enter');term.press('h');await setImmediate();
    expect(screen()).toMatch(/Health.*cooling/i);
    expect(screen()).toMatch(/Fast.*unavailable/i);
    expect(screen()).not.toContain('private');
    expect(healthIds).toEqual([atlas,luna]);
  },{health:(id,active)=>{if(id===atlas){requestSignal=active;return pending.promise;}
    return Promise.resolve({id,state:'cooling',retry_after:30,account:'private-health-payload'});}});
});

test('Tern row actions select without switching, and a forged row action is ignored',async()=>{
  await display(async({term,root,switched})=>{
    const wire=new Reconciler(term.surface,'models',{cols:()=>108,rows:()=>32,hasFeature:()=>false},()=>{});
    try{
      const walk=(node:UiNode):UiNode[]=>[node,...node.children().flatMap(walk)];
      wire.reconcile();
      const results=walk(root).find(node=>node.props().aria==='Model results')!;
      const pick=(item:string)=>bubbleEvent(pathTo(term.surface.layer(),results),{type:'select',key:wire.idOf(results)!,item});
      pick('999999');
      expect(walk(root)).toContain(results);
      pick('1');
      const details=JSON.stringify(wire.reconcile().ops);
      expect(details).toContain(`omniroute/${luna}`);
      expect(details).not.toContain('private-metadata');
      expect(switched).toEqual([]);
    }finally{wire.dispose();}
  });
});

test('paging on a small terminal reaches late rows without fetching or switching',async()=>{
  const extra=Array.from({length:45},(_,i)=>row(`lab/extra-${i}`,`Extra ${i}`));
  await display(async({term,screen,resize,healthIds})=>{
    resize(48,18);query(term,'lab/extra');
    expect(screen()).toContain('Extra 0');
    expect(screen()).not.toContain('Extra 44');
    term.press('end');
    expect(screen()).toContain('Extra 44');
    term.press('enter');expect(screen()).toContain('omniroute/lab/extra-44');
    expect(healthIds).toEqual([]);
  },{extra});
});

test('custom UI support is detected without starting discovery, health or storage work',async()=>{
  const catalog=mapCatalog({data:rows},config);
  // A host with custom() may still return without mounting the factory.
  const ctx={hasUI:true,sessionManager:{getSessionId:()=>session},ui:{custom:async()=>undefined}} as unknown as ExtensionContext;
  const store={read:()=>{throw new Error('unexpected storage read');},write:()=>{throw new Error('unexpected storage write');}};
  expect(await openModelBrowser(ctx,{} as ExtensionAPI,catalog,undefined,()=>true,()=>{throw new Error('unexpected health');},store)).toBe(false);
});

test('declared gateway service_tiers restricts native tier toggle and switch review choices',async()=>{
  const astra='cx/gpt-6.3-astra';
  await display(async({term,screen,resize,switched,changes})=>{
    resize(180,40);
    query(term,astra);term.press('enter');
    const details=allFacts(term,screen);
    expect(details).toContain('Native tier toggle: Host supported · OpenAI family · /fast Priority');
    expect(details).not.toContain('/slow Flex');
    expect(details).toContain('Fast / Flex: Eligible to request Priority · serving not confirmed');
    term.press('s');
    term.press('t');
    expect(screen()).toMatch(/Tier preference: Default → Priority/);
    term.press('t');
    expect(screen()).toMatch(/Tier preference: Default → Clear override/);
    expect(switched).toEqual([]);expect(changes).toEqual([]);
  },{extra:[{id:astra,name:'Astra',owned_by:'codex',api_format:'responses',supported_endpoints:['responses'],
    context_window:272000,max_context_window:872000,context_length:872000,max_input_tokens:272000,max_output_tokens:128000,
    service_tiers:[{id:'priority',name:'Fast'}],capabilities:{tool_calling:true,reasoning:true,effort_tiers:['low','high']}}]});
});

test('details display sideTurnCache and omitMaxOutputTokens from host model diagnostics',async()=>{
  await display(async({term,screen,state,resize})=>{
    resize(180,40);
    state.models=state.models.map(model=>model.id===atlas?{...model,sideTurnCache:'never',omitMaxOutputTokens:true}:model);
    term.press('enter');
    const details=allFacts(term,screen);
    expect(details).toContain('Side-turn cache: never');
    expect(details).toContain('Omit max output tokens: Yes');
  });
});

test('mixed registry prices stay distinct in the OmniRoute browser even when native badges treat placeholders as free',async()=>{
  await display(async({term,screen,state,catalog})=>{
    const root=await mkdtemp(join(tmpdir(),'omniroute-mixed-prices-')),auth=await AuthStorage.create(':memory:');
    const registry=new ModelRegistry(auth,join(root,'models.yml'),{ignoreLocalModelConfig:true,cacheDbPath:join(root,'models.db'),settings:Settings.isolated(),
      fetch:async()=>{throw new Error('Unexpected registry network');}});
    try{
      registry.registerProvider('omniroute',{baseUrl:config.baseUrl,apiKey:'fixture-pricing-key',api:'openai-completions',fetchDynamicModels:async()=>catalog.models},root);
      await registry.refreshRuntimeProviders('online');
      state.models=[atlas,'lab/zero','lab/routed','gh/gpt-6.2'].map(id=>registry.find('omniroute',id)!);
      for(const [id,price,detail] of [[atlas,'$2·8','Estimated $2 in / $8 out'],['lab/zero','free','Estimated $0 in / $0 out'],
        ['lab/routed','varies','Variable · depends on routed model'],['gh/gpt-6.2','unknown','Unknown']] as const){
        const model=registry.find('omniroute',id)!;
        const badge=pickerPrice(model);
        if((price==='unknown' || price==='varies') && (badge==='free' || isFreeModel(model))){
          // Older registries lose per-row status. The visible name must still correct the native badge.
          expect(model.name).toContain(price==='unknown'?'[price unknown]':'[price variable]');
        }else{
          expect(badge).toBe(price);
          expect(isFreeModel(model)).toBe(price==='free');
        }
        query(term,id);term.press('enter');
        const facts=screen();
        expect(facts).toContain(`omniroute/${id}`);
        expect(facts).toContain(`Pricing: ${detail}`);
        term.press('escape');
      }
    }finally{registry.clearSourceRegistrations(root);auth.close();closeModelCache();await rm(root,{recursive:true,force:true});}
  },{extra:[{id:'lab/zero',pricing:{input:0,output:0}},{id:'lab/routed',pricing:{variable:true}}]});
});

async function nativeDialogs(){
  const size=()=>({columns:108,rows:32}),composer=new UiNode('input',{text:'draft',cursor:5});
  const overlays=new Overlays({focused:()=>term.surface.focused(),focus:node=>term.surface.focus(node),fallback:()=>composer});
  const term:TestTerminal=createTestTerminal(()=>({dock:composer,layer:overlays.nodes}),size());
  term.focus(composer);
  const requests:unknown[]=[];
  let ui:ExtensionContext['ui'];
  const controller=new ExtensionUiController({
    shell:{size,native:()=>true,overlays,focused:term.surface.focused},
    session:{onBeforeSessionSwitchHooks:()=>()=>{}},syncComposerShape:()=>{},syncExtensionLinks:()=>{},closeLinkBrowser:()=>{},
    setToolUIContext:(context:ExtensionContext['ui'])=>{ui=context;},showEditorAreaDialog:overlays.show.bind(overlays),
    collabHost:{requestGuestUi:async(request:unknown)=>{requests.push(request);return {kind:'answered',value:'Public B'};}},
  } as unknown as ConstructorParameters<typeof ExtensionUiController>[0]);
  await controller.initHooksAndCustomTools();
  const mounted=Promise.withResolvers<void>(),custom=ui!.custom;
  ui!.custom=(factory,opts)=>custom(factory,{...opts,onHandle:()=>mounted.resolve()});
  return {term,overlays,composer,ui:ui!,requests,mounted:mounted.promise};
}

for(const search of [true,false])test(`private choices stay local ${search?'with':'without'} native search on a collab host`,async()=>{
  const {term,overlays,ui,requests,mounted}=await nativeDialogs();
  const signal=AbortSignal.timeout(2500),op={signal,current:()=>!signal.aborted,notify:()=>{},ctx:{ui} as ExtensionContext};
  try{
    if(!search)Reflect.deleteProperty(ui,'searchSelect');
    expect(await pickOperationLabel(op,'Public',['Public A','Public B'])).toBe('Public B');
    expect(requests).toMatchObject([{kind:'select',title:'Public',options:['Public A','Public B']}]);
    requests.length=0;
    const picked=pickOperationLabel(op,'Private account',['Local Alpha','Local Beta'],'private');
    if(!search)await Promise.race([mounted,picked]);
    await setImmediate();term.render();
    expect(term.screen().join('\n')).toContain('Local Beta');
    if(search){term.type('Beta');await setImmediate();term.render();expect(term.screen().join('\n')).not.toContain('Local Alpha');}
    else term.press('down');
    term.press('enter');
    expect(await picked).toBe('Local Beta');
    expect(requests).toEqual([]);
  }finally{overlays.closeAll();term.dispose();}
});

test('Tern pointer focus, edits and keyboard search stay inside the modal until the browser closes',async()=>{
  const {term,overlays,composer,ui,mounted}=await nativeDialogs();
  const {driver,feed}=await startProcessDriver();
  const connection=new TspConnection(driver,{...assumedHello(driver),credits:32});
  const focusIds:(string|null)[]=[];
  const wire=new NativeBackend({surface:term.surface,onFrame:frame=>{
    for(const op of frame.ops)if(op[0]==='focus')focusIds.push(op[1]);
  }});
  const abort=new AbortController();
  const ctx={mode:'tui',hasUI:true,ui,models:{current:()=>undefined,list:()=>[]}} as unknown as ExtensionContext;
  const browser=openModelBrowser(ctx,{} as ExtensionAPI,mapCatalog({data:rows},config),undefined,()=>true,async()=>{},undefined,abort.signal);
  const screen=()=>{term.render();return term.screen().join('\n');};
  const press=(id:string,text?:string)=>{wire.dispatch({type:'key',key:{id,kind:'press',raw:text??'',text}});wire.flush();};
  const event=(id:string,fields:Record<string,unknown>)=>{feed(encodeTspJson('e',{sf:wire.id,id,...fields}));wire.flush();};
  try{
    await Promise.race([mounted,browser]);
    const root=overlays.top()!.node;
    const walk=(node:UiNode):UiNode[]=>[node,...node.children().flatMap(walk)];
    wire.start(connection);
    press('/','/');
    const input=walk(root).find(node=>node.kind==='input' && node.key()==='query')!;
    const id=wire.idOf(input)!,outside=wire.idOf(composer)!;
    expect(id).toBeDefined();expect(outside).toBeDefined();
    expect(focusIds).not.toContain(id);
    for(const ch of 'Atlas')press(ch.toLowerCase(),ch);
    expect(screen()).toContain('Atlas');expect(screen()).not.toContain('Luna');
    event(id,{ev:'focus'});
    expect(term.surface.focused()).toBe(input);
    expect(focusIds.at(-1)).toBe(id);
    event(id,{ev:'edit',from:0,to:5,len:5,text:'Lna',cursor:1});
    press('u','u');
    expect(input.props()).toMatchObject({text:'Luna',cursor:2});
    expect(screen()).toContain('Luna');expect(screen()).not.toContain('Atlas');
    press('left');expect(input.props().cursor).toBe(1);
    event(outside,{ev:'focus'});
    expect(term.surface.focused()).toBe(input);
    event(id,{ev:'edit',from:0,to:4,len:4,text:'https://private.invalid/v1',cursor:26});
    expect(screen()).not.toContain('private.invalid');
    press('escape');expect(screen()).not.toContain('Search:');
    event(outside,{ev:'focus'});
    press('tab');expect(screen()).toContain('Search:');press('ctrl+u');
    for(const ch of 'Relay')press(ch.toLowerCase(),ch);
    expect(screen()).toContain('Relay');expect(screen()).not.toContain('Atlas');
    press('tab');expect(screen()).not.toContain('Search:');
    press('escape');
    expect(overlays.open()).toBe(false);
    expect(await browser).toBe(true);
    expect(term.surface.focused()).toBe(composer);
    expect(composer.props().text).toBe('draft');
  }finally{
    abort.abort();wire.dispose();connection.close();await driver.stop();overlays.closeAll();term.dispose();
  }
});
