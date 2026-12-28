import {expect,test} from 'bun:test';
import {setImmediate} from 'node:timers/promises';
import {signal,type UiNode} from '@oh-my-pi/pi-tui';
import {createTestTerminal,type TestTerminal} from '@oh-my-pi/pi-tui/testing/terminal';
import {Reconciler} from '@oh-my-pi/pi-tui/native/reconcile';
import {bubbleEvent,keypathOf,pathTo} from '@oh-my-pi/pi-tui/dispatch';
import type {Effort,Model,ServiceTier} from '@oh-my-pi/pi-ai';
import type {ExtensionAPI,ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import {mapCatalog,readConfig} from '../src/catalog.ts';
import {openModelBrowser} from '../src/model-inspector.ts';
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
  term:TestTerminal; screen:()=>string; resize:(columns:number,rows:number)=>void; root:UiNode;
  state:{live:boolean;credential:boolean;idle:boolean;session:string;models:Model[];accept:boolean;selected:Model|undefined;
    effort:Thinking;openai:ServiceTier|undefined;anthropic?:ServiceTier;rejectEffort:boolean;leaf:Leaf;beforeSelect?:()=>Promise<void>;
    afterSelect?:()=>void;afterEffort?:()=>void};
  switched:Model[]; healthIds:string[]; changes:string[];
}
interface Options {
  store?:LocalStore; extra?:Record<string,unknown>[]; health?:(id:string,signal?:AbortSignal)=>Promise<unknown>;
  inspection?:ModelTierInspection;
}
async function display(exercise:(h:Harness)=>Promise<void>,{store,extra=[],health,inspection}:Options={}) {
  const catalog=mapCatalog({data:[...rows,...extra]},config);
  const models=catalog.models.filter(model=>model.kind==='chat').map(model=>({...model,provider:'omniroute',baseUrl:config.baseUrl,
    identity:{class:model.id.startsWith('cc/')?'anthropic':'openai'}} as Model));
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
  const ctx={hasUI:true,mode:'tui',sessionManager:{getSessionId:()=>state.session,getLeafId:()=>state.leaf.id,getEntry:(id:string)=>entries.get(id)},modelRegistry:{isSelectorSuppressed:()=>false,getAvailableForProviders:()=>state.models},
    models:{list:()=>state.models,current:()=>state.selected},isIdle:()=>state.idle,ui:{
      notify:(message:string)=>{notices.push(message);},
      custom:async(factory:(host:{size:typeof size},theme:undefined,keys:undefined,done:()=>void)=>Promise<UiNode>)=>{
        const {promise,resolve}=Promise.withResolvers<void>();
        const root=await factory({size},undefined,undefined,resolve).catch(error=>{failure=error;throw error;});
        const term=createTestTerminal(()=>({layer:root}),size());
        try{
          term.focus(root);
          await setImmediate();
          await exercise({term,root,state,switched,healthIds,changes,screen:()=>{term.render();return term.screen().join('\n');},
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

test('Tern filter input works via overlay onKey, Tab toggle, and clicked onEdit when ctx.ui.custom marks root ownsKeys=true',async()=>{
  await display(async({term,root,screen})=>{
    const supportsOwnsKeys='ownsKeys' in root;
    (root as UiNode & {ownsKeys?:boolean}).ownsKeys=true;
    const wire=new Reconciler(term.surface,'models',{cols:()=>108,rows:()=>32,hasFeature:()=>false},()=>{});
    try{
      const walk=(node:UiNode):UiNode[]=>[node,...node.children().flatMap(walk)];
      wire.reconcile();
      term.press('/');
      const opened=wire.reconcile();
      const input=walk(root).find(node=>node.kind==='input' && node.key()==='query');
      expect(input).toBeDefined();
      const inputId=wire.idOf(input!)!;
      expect(inputId).toBeDefined();
      if(supportsOwnsKeys){
        // OMP 19.8.14 sets ownsKeys=true on ctx.ui.custom roots so Tern does not steal keys from overlay.onKey.
        expect(opened.ops).not.toContainEqual(['focus',inputId]);
      }else{
        expect(opened.ops).toContainEqual(['focus',inputId]);
      }
      term.type('Atlas');
      expect(screen()).toContain('Atlas');
      expect(screen()).not.toContain('Luna');
      // Simulate clicking the <input key="query"> in Tern: focusing the current field emits focus and routes edits through onEdit.
      const activeInput=walk(root).find(node=>node.kind==='input' && node.key()==='query')!;
      expect(activeInput).toBeDefined();
      term.focus(activeInput);
      const focused=wire.reconcile();
      if(supportsOwnsKeys)expect(focused.ops).toContainEqual(['focus',inputId]);
      bubbleEvent(pathTo(term.surface.layer(),activeInput),{type:'edit',key:inputId,from:0,to:5,len:5,text:'Luna',cursor:4});
      expect(screen()).toContain('Luna');
      expect(screen()).not.toContain('Atlas');
      // Redaction still runs on direct Tern onEdit pastes.
      const updatedInput=walk(root).find(node=>node.kind==='input' && node.key()==='query')!;
      bubbleEvent(pathTo(term.surface.layer(),updatedInput),{type:'edit',key:inputId,from:0,to:4,len:4,text:'https://private.invalid/v1',cursor:26});
      expect(screen()).not.toContain('private.invalid');
      // Escape closes editing and restores key handling to the overlay root cleanly.
      term.focus(root);
      term.press('escape');
      expect(walk(root).some(node=>node.kind==='input')).toBe(false);
      // Tab opens and closes search cleanly under ownsKeys=true.
      term.press('tab');
      expect(walk(root).some(node=>node.kind==='input' && node.key()==='query')).toBe(true);
      term.press('ctrl+u');
      term.type('Relay');
      expect(screen()).toContain('Relay');
      expect(screen()).not.toContain('Atlas');
      term.press('tab');
      expect(walk(root).some(node=>node.kind==='input')).toBe(false);
    }finally{wire.dispose();}
  });
});
