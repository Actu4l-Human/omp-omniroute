import {test,expect} from 'bun:test';
import type {ExtensionAPI,ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import {createTestTerminal} from '@oh-my-pi/pi-tui/testing/terminal';
import {readConfig} from '../src/catalog.ts';
import {RequestHistory} from '../src/history.ts';
import {createCommandRouter,type ActionPath} from '../src/command-router.ts';
import {registerControlCenter} from '../src/control-center.ts';
import {registerLocalToolPresenter} from '../src/tool-card.ts';

test('compact tool display is opt-in, limited to complete owned catalog results, and never reads arguments',()=>{
  type Presenter=Parameters<ExtensionAPI['registerTranscriptPresenter']>[0];
  let presenter:Presenter|undefined;
  const enabled={registerTranscriptPresenter(value:Presenter){presenter=value;return ()=>{presenter=undefined;};}};
  const mark=registerLocalToolPresenter(enabled)!;
  const report={title:'omniroute · model catalog · 1–1',headers:['Gateway ID'],rows:[{cells:['private-label-not-in-summary']}],notes:[
    'Discovery metadata, not a live availability guarantee. OMP selector: <OMP provider>/<Gateway ID>. Use exact IDs.',
    'Token prices are estimates. A refreshed catalog can change page order.',
  ]};
  const details=Object.freeze({state:'Completed',elapsedMs:10,cost:'Local only'} as const);
  const block={type:'toolCall',id:'first',toolName:'omniroute_models',get args():never{throw Error('display must not read arguments');},
    result:{content:[],details},isError:false,isPartial:false} as const;
  expect(presenter!(block)).toBeUndefined();
  mark('omniroute_models',details,report,block.id);
  expect(presenter!(block)).toMatchObject({compact:{label:'OmniRoute model catalog · 1 cached row · no gateway request'}});
  expect(JSON.stringify(presenter!(block))).not.toContain('private-label-not-in-summary');
  const next={type:'toolCall',id:'second',toolName:'omniroute_models',args:undefined,result:{content:[],details},isError:false,isPartial:false} as const;
  expect(presenter!(next)).toBeUndefined(); // cannot reuse a different call's result
  expect(presenter!({...next,id:block.id,result:{content:[],details:{...details}}})).toBeUndefined(); // not retained on reload
  expect(presenter!({...next,id:block.id,toolName:'other_tool'})).toBeUndefined();
  expect(presenter!({...next,id:block.id,isPartial:true})).toBeUndefined();
  expect(presenter!({...next,id:block.id,isError:true})).toBeUndefined();
  const other={...details};mark('omniroute_models',other,report,next.id);
  expect(presenter!({...next,result:{content:[],details:other}})).toEqual(presenter!(block));
  const candidates=[{...details,cost:'Reported $0.005'}, {...details,state:'Queued' as const}, {...details,cost:'Charge not reported'}];
  for(const unsafe of candidates){mark('omniroute_models',unsafe,report,next.id);expect(presenter!({...next,result:{content:[],details:unsafe}})).toBeUndefined();}
  for(const incomplete of [{...report,title:report.title+' · Next offset: 1'}, {...report,notes:[...report.notes,'Partial results']}]){
    const unmarked={...details};mark('omniroute_models',unmarked,incomplete,next.id);
    expect(presenter!({...next,result:{content:[],details:unmarked}})).toBeUndefined();
  }
  expect(registerLocalToolPresenter({})).toBeUndefined();
});

for(const choice of ['enter','escape','retired','search','rotated','invalid','draft','busy-editor','draft-rotated','focused-child','attention',
  'native-guide','native-stale-click','source-handoff','local-only-fallback','no-composer-opt-in'] as const)
 test(`Control center: ${choice} only dispatches a selected live command after closing the surface`,async()=>{
  const config=readConfig({OMNIROUTE_BASE_URL:'https://fixture.invalid',OMNIROUTE_LIVE_QUOTA_REFRESH:'true',OMNIROUTE_COMPOSER:choice==='no-composer-opt-in'?'false':'true'});
  const inspection=new RequestHistory().bind('session','main');
  const actions:string[]=[],notices:string[]=[],events=new Map<string,Function>();
  let open:Parameters<ExtensionAPI['registerCommand']>[1]['handler'],shortcut:Function|undefined,decorate:Function|undefined,occupied=true;
  const pi={on:(name:string,fn:Function)=>events.set(name,fn),registerCommand:(name:string,def:Parameters<ExtensionAPI['registerCommand']>[1])=>{
    expect(name).toBe('omniroute');open=def.handler;
  },getShortcutConflict:()=>occupied?{kind:'reserved'}:undefined} as unknown as ExtensionAPI;
  let epoch={};
  const provider={inspection,state:{config,catalog:{models:[{}]},lastSuccess:1},ownsSource:()=>true,sourceWitness:()=>epoch};
  let visible=false,searches=0;
  let draft='';
  const edits:string[]=[];
  const credentials={generation:1};
  const ctx={mode:'tui',hasUI:true,isIdle:()=>true,agent:{kind:'main'},modelRegistry:{authStorage:{credentials}},sessionManager:{},
    ui:{notify:(text:string)=>notices.push(text),supportsEditor:true,getEditorText:()=>draft,
    select:()=>{throw Error('Scoped center must never use the collaboration-mirrored picker');},
    setEditorText:(text:string)=>{expect(visible).toBe(false);edits.push(text);draft=text;},
    composer:{addKeyHandler:(handler:Function)=>{shortcut=handler;return ()=>{shortcut=undefined;};},
      addDecorator:(handler:Function)=>{decorate=handler;return ()=>{decorate=undefined;};}},
    searchSelect:async(_title:string,source:Parameters<ExtensionContext['ui']['searchSelect']>[1],opts:{signal:AbortSignal})=>{
      expect(visible).toBe(false);searches++;
      const {items}=await source.search('model browse',undefined,opts.signal);
      expect(items.map(row=>row.label)).toEqual(['Model browser']);
      expect(items[0].description).toContain('/omniroute model');
      const query=await source.search('gateway shortlist',undefined,opts.signal);
      expect(query.items[0].description).toContain('/omniroute model query · Read');
      const receipts=await source.search('quota recoveries',undefined,opts.signal);
      expect(receipts.items[0].description).toContain('/omniroute jobs recoveries · Local');
      const online=await source.search('classify text',undefined,opts.signal);
      expect(online.items[0].description).toContain('/omniroute online classify');
      expect(online.items[0].description).toMatch(/review/i);
      const usage=await source.search('usage quotas',undefined,opts.signal);
      expect(usage.items[0].label).toMatch(/^May bill/);
      expect((await source.search('online fetch',undefined,opts.signal)).items).toEqual([]);
      const widgets=await source.search('widget',undefined,opts.signal);
      expect(widgets.items.map(row=>row.description)).toEqual(['/omniroute setup widget · Session']);
      const roles=await source.search('preview model preset',undefined,opts.signal);
      expect(roles.items[0].description).toBe('/omniroute route roles preview · Local');
      const memory=await source.search('find text in this collection',undefined,opts.signal);
      expect(memory.items[0].description).toBe('/omniroute memory search local · Local');
      expect((await source.search('verify native memory setup',undefined,opts.signal)).items).toEqual([]);
      if(choice==='rotated')credentials.generation++;
      return choice==='invalid'?'usage':items[0].value;
    },
    custom:async(factory:Function)=>{
      const size=()=>({columns:choice==='attention'?53:96,rows:30});let selected:unknown;
      const overlay=await factory({size},undefined,undefined,(value:unknown)=>{selected=value;});
      const term=createTestTerminal(()=>({layer:overlay}),size());visible=true;
      try{
        term.focus(overlay);const screen=()=>{term.render();return term.screen().join('\n');};
        if(choice==='attention'){
          expect(screen()).toContain('Needs attention');
          expect(screen()).toContain('Review catalog changes');
          expect(screen()).not.toContain('1 models');
          term.press('enter');return selected;
        }
        expect(screen()).toContain('/omniroute usage');expect(screen()).not.toContain('Video generation');
        term.press('right');expect(screen()).toContain('Model browser');term.press('left');
        if(choice==='draft' || choice==='busy-editor' || choice==='draft-rotated'){
          term.press('right');
          if(choice==='busy-editor')draft='preserve work in progress';
          if(choice==='draft-rotated')credentials.generation++;
          term.press('i');return selected;
        }
        if(choice==='native-guide' || choice==='native-stale-click'){
          term.press('left');expect(screen()).toContain('Choose a model');
          term.press('i');expect(selected).toBeUndefined();
          if(choice==='native-stale-click')credentials.generation++;
          // Deliver the native action the Tern backend forwards to the overlay.
          overlay.handlers.onAction?.('open',{type:'action',key:'omniroute-center',act:'open',mods:[]});
          return selected;
        }
        if(choice==='source-handoff'){epoch={};term.press('enter');return selected;}
        if(choice==='retired')inspection.cancelDiagnostics();
        if(choice==='focused-child'){
          events.get('agent_view_changed')?.({agentId:'child'},ctx);
          expect(shortcut).toBeUndefined();expect(decorate).toBeUndefined();
        }
        term.press(choice==='enter' || choice==='retired' || choice==='focused-child'?'enter':choice==='escape'?'escape':'/');return selected;
      }finally{visible=false;term.dispose();}
    }}} as unknown as ExtensionContext;
  if(choice==='local-only-fallback'){
    Reflect.deleteProperty(ctx.ui,'custom');Reflect.deleteProperty(ctx.ui,'searchSelect');
  }
  const menu=createCommandRouter(pi);
  const paths:ActionPath[]=['usage','model','model query','jobs','online classify','setup widget','status changes','route roles','memory search'];
  for(const name of paths)menu.add(name,{description:'Inspect '+name,handler:async()=>{
    expect(visible).toBe(false);actions.push(name);
  }});
  registerControlCenter(menu,provider as unknown as Parameters<typeof registerControlCenter>[1],
    {overview:()=>({mode:undefined,fallback:undefined,requests:0,reportedUsd:undefined,estimatedUsd:undefined})},undefined,undefined,
    choice==='attention'?()=>({catalogChanged:true}):undefined);
  events.get('session_start')!({},ctx);expect(shortcut).toBeUndefined();occupied=false;
  events.get('session_start')!({},ctx);expect(shortcut).toBeFunction();
  if(choice==='no-composer-opt-in')expect(decorate).toBeUndefined();
  else{
    expect(decorate?.('/omniroute online classify private-text')).toEqual([{from:0,to:26,s:'warning strong'}]);
    expect(decorate?.('Please run /omniroute online classify')).toEqual([]);
    expect(decorate?.('/omniroute online fetch private-text')).toEqual([]);
  }
  await open!('',ctx as Parameters<typeof open>[1]);
  expect(searches).toBe(['search','rotated','invalid','no-composer-opt-in'].includes(choice)?1:0);
  if(choice==='native-guide')expect(notices.at(-1)).toContain('Native OMP · /model or /switch');
  if(choice==='native-stale-click')expect(notices).toEqual([]);
  if(choice==='local-only-fallback')expect(notices.at(-1)).toContain('/omniroute help');
  expect(actions).toEqual(choice==='enter'?['usage']:choice==='search' || choice==='no-composer-opt-in'?['model']:choice==='attention'?['status changes']:[]);
  expect(edits).toEqual(choice==='draft'?['/omniroute model ']:[]);
  if(choice==='busy-editor')expect(draft).toBe('preserve work in progress');
  if(choice==='focused-child'){
    events.get('agent_view_changed')!({},ctx);
    expect(shortcut).toBeFunction();expect(decorate).toBeFunction();
  }
  events.get('session_shutdown')!({},ctx);expect(shortcut).toBeUndefined();expect(decorate).toBeUndefined();
});
