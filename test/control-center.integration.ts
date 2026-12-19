import {test,expect} from 'bun:test';
import type {ExtensionAPI,ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import {createTestTerminal} from '@oh-my-pi/pi-tui/testing/terminal';
import {readConfig} from '../src/catalog.ts';
import {RequestHistory} from '../src/history.ts';
import {createCommandRouter,type ActionPath} from '../src/command-router.ts';
import {registerControlCenter} from '../src/control-center.ts';

for(const choice of ['enter','escape','retired','search','rotated','invalid','draft','busy-editor','draft-rotated'] as const)
 test(`Control center: ${choice} only dispatches a selected live command after closing the surface`,async()=>{
  const config=readConfig({OMNIROUTE_BASE_URL:'https://fixture.invalid',OMNIROUTE_LIVE_QUOTA_REFRESH:'true'}),inspection=new RequestHistory().bind('session','main');
  const actions:string[]=[],events=new Map<string,Function>();let open:Function,shortcut:Function|undefined,occupied=true;
  const pi={on:(name:string,fn:Function)=>events.set(name,fn),registerCommand:(name:string,def:any)=>{
    expect(name).toBe('omniroute');open=def.handler;
  },getShortcutConflict:()=>occupied?{kind:'reserved'}:undefined} as unknown as ExtensionAPI;
  const provider={inspection,state:{config,catalog:{models:[{}]},lastSuccess:1},ownsSource:()=>true};
  let visible=false,searches=0;
  let draft='';
  const edits:string[]=[];
  const credentials={generation:1};
  const ctx={mode:'tui',hasUI:true,isIdle:()=>true,agent:{kind:'main'},modelRegistry:{authStorage:{credentials}},sessionManager:{},
    ui:{notify:()=>{},supportsEditor:true,getEditorText:()=>draft,
    setEditorText:(text:string)=>{expect(visible).toBe(false);edits.push(text);draft=text;},
    composer:{addKeyHandler:(handler:Function)=>{shortcut=handler;return ()=>{shortcut=undefined;};}},
    searchSelect:async(_title:string,source:any,opts:{signal:AbortSignal})=>{
      expect(visible).toBe(false);searches++;
      const {items}=await source.search('model browse',undefined,opts.signal);
      expect(items.map((row:any)=>row.label)).toEqual(['Model browser']);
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
      expect(widgets.items.map((row:any)=>row.description)).toEqual(['/omniroute setup widget · Session']);
      if(choice==='rotated')credentials.generation++;
      return choice==='invalid'?'usage':items[0].value;
    },
    custom:async(factory:Function)=>{
      const size=()=>({columns:96,rows:30});let selected:unknown;
      const overlay=await factory({size},undefined,undefined,(value:unknown)=>{selected=value;});
      const term=createTestTerminal(()=>({layer:overlay}),size());visible=true;
      try{
        term.focus(overlay);const screen=()=>{term.render();return term.screen().join('\n');};
        expect(screen()).toContain('/omniroute usage');expect(screen()).not.toContain('Video generation');
        term.press('right');expect(screen()).toContain('Model browser');term.press('left');
        if(choice==='draft' || choice==='busy-editor' || choice==='draft-rotated'){
          term.press('right');
          if(choice==='busy-editor')draft='preserve work in progress';
          if(choice==='draft-rotated')credentials.generation++;
          term.press('i');return selected;
        }
        if(choice==='retired')inspection.cancelDiagnostics();
        term.press(choice==='enter' || choice==='retired'?'enter':choice==='escape'?'escape':'/');return selected;
      }finally{visible=false;term.dispose();}
    }}} as unknown as ExtensionContext;
  const menu=createCommandRouter(pi);
  for(const name of ['usage','model','model query','jobs','online classify','setup widget'] as ActionPath[])menu.add(name,{description:'Inspect '+name,handler:async()=>{
    expect(visible).toBe(false);actions.push(name);
  }});
  registerControlCenter(menu,provider as any,{overview:()=>({requests:0})} as any);
  events.get('session_start')!({},ctx);expect(shortcut).toBeUndefined();occupied=false;
  events.get('session_start')!({},ctx);expect(shortcut).toBeFunction();
  await open!('',ctx);
  expect(searches).toBe(['search','rotated','invalid'].includes(choice)?1:0);
  expect(actions).toEqual(choice==='enter'?['usage']:choice==='search'?['model']:[]);
  expect(edits).toEqual(choice==='draft'?['/omniroute model ']:[]);
  if(choice==='busy-editor')expect(draft).toBe('preserve work in progress');
  events.get('session_shutdown')!({},ctx);expect(shortcut).toBeUndefined();
});
