import {test,expect} from 'bun:test';
import type {ExtensionAPI,ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import {createTestTerminal} from '@oh-my-pi/pi-tui/testing/terminal';
import {readConfig} from '../src/catalog.ts';
import {RequestHistory} from '../src/history.ts';
import {registerControlCenter} from '../src/control-center.ts';

for(const choice of ['enter','escape','retired'])test(`Control center: ${choice} only dispatches a selected live command after closing the surface`,async()=>{
  const config=readConfig({OMNIROUTE_BASE_URL:'https://fixture.invalid'}),inspection=new RequestHistory().bind('session','main');
  const actions:string[]=[],events=new Map<string,Function>();let open:Function,shortcut:Function|undefined,occupied=true;
  const pi={on:(name:string,listener:Function)=>events.set(name,listener),getShortcutConflict:()=>occupied?{kind:'reserved'}:undefined,
    registerCommand(name:string,def:any){if(name==='omniroute')open=def.handler;}} as unknown as ExtensionAPI;
  const provider={inspection,ownsSource:()=>true,state:{config,catalog:{models:[{}]},lastSuccess:1}};
  let visible=false;
  const ctx={hasUI:true,mode:'tui',isIdle:()=>true,agent:{kind:'main'},ui:{notify:()=>{},composer:{addKeyHandler:(handler:Function)=>{shortcut=handler;return ()=>{shortcut=undefined;};}},
    custom:async(factory:Function)=>{
      const size=()=>({columns:82,rows:26});let selected:unknown;
      const overlay=await factory({size},undefined,undefined,(value:unknown)=>{selected=value;});
      const term=createTestTerminal(()=>({layer:overlay}),size());visible=true;
      try{
        term.focus(overlay);const screen=()=>{term.render();return term.screen().join('\n');};
        expect(screen()).toContain('Usage');expect(screen()).not.toContain('Video generation');
        term.press('right');expect(screen()).toContain('Model browser');term.press('left');
        if(choice==='retired')inspection.cancelDiagnostics();
        term.press(choice==='escape'?'escape':'enter');return selected;
      }finally{visible=false;term.dispose();}
    }}} as unknown as ExtensionContext;
  registerControlCenter(pi,provider as any,{overview:()=>({requests:0})} as any,async name=>{expect(visible).toBe(false);actions.push(name);});
  events.get('session_start')!({},ctx);expect(shortcut).toBeUndefined();occupied=false;
  events.get('session_start')!({},ctx);expect(shortcut).toBeFunction();
  await open!('',ctx);
  expect(actions).toEqual(choice==='enter'?['omniroute-usage']:[]);
  events.get('session_shutdown')!({},ctx);expect(shortcut).toBeUndefined();
});
