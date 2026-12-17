import {expect,test} from 'bun:test';
import {setImmediate} from 'node:timers/promises';
import {signal,type UiNode} from '@oh-my-pi/pi-tui';
import {createTestTerminal,type TestTerminal} from '@oh-my-pi/pi-tui/testing/terminal';
import {Reconciler} from '@oh-my-pi/pi-tui/native/reconcile';
import {bubbleEvent,keypathOf,pathTo} from '@oh-my-pi/pi-tui/dispatch';
import type {Model} from '@oh-my-pi/pi-ai';
import type {ExtensionAPI,ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import {mapCatalog,readConfig} from '../src/catalog.ts';
import {openModelBrowser} from '../src/model-inspector.ts';
import type {LocalStore} from '../src/local-store.ts';

const config=readConfig({OMNIROUTE_BASE_URL:'http://127.0.0.1:20128',OMNIROUTE_REQUIRE_TOOLS:'false'});
const atlas='cx/gpt-6.2',luna='cc/claude-sonnet-5-5';
const row=(id:string,name:string)=>({id,name});
const rows=[
  {...row(atlas,'Atlas'),api_format:'responses',context_length:256000,max_output_tokens:8192,pricing:{input:2,output:8},
    capabilities:{tool_calling:true,vision:true,reasoning:true,effort_tiers:['low','high','none','private-tier']},private:'private-metadata'},
  {...row(luna,'Luna'),owned_by:'claude',context_length:96000,capabilities:{tool_calling:true,vision:false,reasoning:true,effort_tiers:['high']}},
  row('gh/gpt-6.2','Relay'),
  {...row('lab/embed','Embedding'),type:'embedding'},
  ...['speech','transcription'].map(subtype=>({...row('lab/voice','Voice'),type:'audio',subtype})),
  {...row('lab/rejected','Rejected'),type:'other'},
];
const session='test-session';
interface Harness {
  term:TestTerminal; screen:()=>string; resize:(columns:number,rows:number)=>void; root:UiNode;
  state:{live:boolean;idle:boolean;session:string;models:Model[];accept:boolean};
  switched:Model[]; healthIds:string[];
}
interface Options {
  store?:LocalStore; extra?:typeof rows; health?:(id:string,signal?:AbortSignal)=>Promise<unknown>;
}
async function display(exercise:(h:Harness)=>Promise<void>,{store,extra=[],health}:Options={}) {
  const catalog=mapCatalog({data:[...rows,...extra]},config,{},true);
  const models=catalog.models.filter(model=>model.kind==='chat').map(model=>({...model,provider:'omniroute',baseUrl:config.baseUrl,
    identity:{class:model.id.startsWith('cc/')?'anthropic':'openai'}} as Model));
  const state={live:true,idle:true,session,models,accept:true};
  const size=signal({columns:108,rows:32}),switched:Model[]=[],healthIds:string[]=[],notices:string[]=[];
  let failure:unknown;
  const pi={setModel:async(model:Model)=>{switched.push(model);return state.accept;}} as ExtensionAPI;
  const ctx={hasUI:true,mode:'tui',sessionManager:{getSessionId:()=>state.session},modelRegistry:{},
    models:{list:()=>state.models},isIdle:()=>state.idle,ui:{
      notify:(message:string)=>{notices.push(message);},
      custom:async(factory:(host:{size:typeof size},theme:undefined,keys:undefined,done:()=>void)=>Promise<UiNode>)=>{
        const {promise,resolve}=Promise.withResolvers<void>();
        const root=await factory({size},undefined,undefined,resolve);
        const term=createTestTerminal(()=>({layer:root}),size());
        try{
          term.focus(root);
          await setImmediate();
          await exercise({term,root,state,switched,healthIds,screen:()=>{term.render();return term.screen().join('\n');},
            resize:(columns,rows)=>{size.set({columns,rows});term.resize(columns,rows);}});
          for(let i=0;i<3;i++)term.press('escape');
          await promise;
        }catch(error){failure=error;}
        finally{term.dispose();}
      },
    }} as unknown as ExtensionContext;
  const handled=await openModelBrowser(ctx,pi,catalog,undefined,model=>state.live && (!model || model.baseUrl===config.baseUrl),async(id,signal)=>{
    healthIds.push(id);return health?.(id,signal);
  },store);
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
