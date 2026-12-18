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
    effort:Thinking;openai:ServiceTier|undefined;rejectEffort:boolean;leaf:Leaf;beforeSelect?:()=>Promise<void>;
    afterSelect?:()=>void;afterEffort?:()=>void};
  switched:Model[]; healthIds:string[]; changes:string[];
}
interface Options {
  store?:LocalStore; extra?:Record<string,unknown>[]; health?:(id:string,signal?:AbortSignal)=>Promise<unknown>;
  inspection?:ModelTierInspection;
}
async function display(exercise:(h:Harness)=>Promise<void>,{store,extra=[],health,inspection}:Options={}) {
  const catalog=mapCatalog({data:[...rows,...extra]},config,{},true);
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
  },getServiceTiers:()=>({openai:state.openai}),setServiceTier:(family:string,value:ServiceTier|undefined)=>{
    changes.push(`${family}:${value}`);state.openai=value;advance('service_tier_change');
  }} as ExtensionAPI;
  const ctx={hasUI:true,mode:'tui',sessionManager:{getSessionId:()=>state.session,getLeafId:()=>state.leaf.id,getEntry:(id:string)=>entries.get(id)},modelRegistry:{},
    models:{list:()=>state.models,current:()=>state.selected},isIdle:()=>state.idle,ui:{
      notify:(message:string)=>{notices.push(message);},
      custom:async(factory:(host:{size:typeof size},theme:undefined,keys:undefined,done:()=>void)=>Promise<UiNode>)=>{
        const {promise,resolve}=Promise.withResolvers<void>();
        const root=await factory({size},undefined,undefined,resolve);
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
    term.press('enter');expect(screen()).toMatch(/Structured.*unknown/i);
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
    expect(details).toContain('Structured output: Reported yes · route unverified');
    expect(details).toContain('Structured output caution: structured output may be omitted when tools are present');
    term.press('escape');query(term,atlas);term.press('enter');
    expect(screen()).toContain('Structured output: Reported yes · route unverified');
    expect(screen()).not.toContain('Structured output caution');
    expect(switched).toEqual([]);expect(healthIds).toEqual([]);expect(changes).toEqual([]);
  },{extra:[{id,owned_by:'gemini',root:'gemini-2.5-flash',parent:null,api_format:'chat',supported_endpoints:['chat'],
    capabilities:{tool_calling:true,structured_output:true}}]});
});

test('advertised Chat video input is a read-only fact in details and comparison',async()=>{
  const advertised='lab/advertises-video',plain='lab/ordinary-chat';
  const label='advertises video input (Chat video_url); not sendable from OMP';
  const common={name:'Example chat',api_format:'chat',input_modalities:['text','image']};
  await display(async({term,screen,resize,switched,healthIds,changes})=>{
    resize(180,32);
    const facts=()=>{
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
    };
    query(term,advertised);term.press('enter');
    const advertisedDetails=facts();
    expect(advertisedDetails).toContain(`omniroute/${advertised}`);
    expect(advertisedDetails).toContain(`Video input evidence: ${label}`);
    expect(advertisedDetails).not.toContain('Native video_read');
    term.press('escape');term.press('c');
    query(term,plain);term.press('enter');
    const plainDetails=facts();
    expect(plainDetails).toContain(`omniroute/${plain}`);
    expect(plainDetails).not.toContain('Video input evidence');
    term.press('escape');term.press('c');term.press('v');
    const comparison=facts();
    expect(comparison).toContain('Comparison · pinned models');
    expect(comparison).toContain(`omniroute/${advertised}`);
    expect(comparison).toContain(`omniroute/${plain}`);
    expect(comparison.split(label)).toHaveLength(2);
    expect(switched).toEqual([]);expect(healthIds).toEqual([]);expect(changes).toEqual([]);
  },{extra:[{...common,id:advertised,input_modalities:['text','image','video']},{...common,id:plain}]});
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
