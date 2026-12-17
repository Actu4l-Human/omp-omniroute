import {test,expect} from 'bun:test';
import {createTestTerminal} from '@oh-my-pi/pi-tui/testing/terminal';
import {nativeRendering,setNativeRenderingForTest,signal} from '@oh-my-pi/pi-tui';
import {Reconciler} from '@oh-my-pi/pi-tui/native/reconcile';
import {reportPanel} from '../src/report-panel.ts';
import {pickOperationLabel} from '../src/operation-picker.ts';
import type {Operation} from '../src/operations.ts';

test('older hosts keep private batch labels on the local overlay and accept only a confirmed live selection',async()=>{
  for(const scenario of ['select','cancel','stale']){
    const labels=['batch_first','batch_second'];
    let active=true,mirrored=false;
    const ui={select:async()=>{mirrored=true;return labels[0];},custom:async(factory:Function)=>{
      let picked:string|undefined;
      const size=()=>({columns:48,rows:18});
      const root=await factory({size},undefined,undefined,(value:string|undefined)=>{picked=value;});
      const term=createTestTerminal(()=>({layer:root}),size());
      try{
        term.focus(root);term.render();
        expect(term.screen().join('\n')).toContain(labels[0]);
        term.press('down');
        if(scenario==='stale')active=false;
        term.press(scenario==='cancel'?'escape':'enter');
        return picked;
      }finally{term.dispose();}
    }};
    const op={ctx:{mode:'tui',hasUI:true,ui},signal:new AbortController().signal,current:()=>active} as unknown as Operation;
    const chosen=await pickOperationLabel(op,'Saved batches',labels,'private');
    expect(chosen).toBe(scenario==='select'?labels[1]:undefined);expect(mirrored).toBe(false);
  }
});

test('empty and single-result reports show usable evidence immediately instead of an empty sort control',()=>{
  for(const rows of [[],[{cells:['one','3'],details:['only the supplied text']}]]){
    const size=()=>({columns:48,rows:18});let closed=false;
    const view=reportPanel({title:'Result',headers:['Model','Tokens'],rows,empty:'No local receipts.',
      notes:['review '.repeat(120),'end of notice']},size,()=>{closed=true;});
    const term=createTestTerminal(()=>({layer:view}),size());
    try{
      term.focus(view);
      const screen=()=>{term.render();return term.screen().join('\n');};
      expect(screen()).toContain(rows.length?'Tokens: 3':'No local receipts.');
      expect(screen()).not.toMatch(/Sort|0 \/ 0/);
      term.press('end');expect(screen()).toContain('end of notice');
      term.press('escape');expect(closed).toBe(true);
    }finally{term.dispose();}
  }
});

test('native single-result sheets keep the last field and all notes, even for a very small terminal',()=>{
  const previous=nativeRendering();setNativeRenderingForTest(true);
  try{
    const size=()=>({columns:42,rows:15});
    const view=reportPanel({title:'Receipt',headers:['Model','Available'],rows:[{cells:['vendor/test','0 remaining']}],
      notes:['first','second','last caveat']},size,()=>{});
    const term=createTestTerminal(()=>({layer:view}),size());
    const wire=new Reconciler(term.surface,'result',{cols:()=>42,rows:()=>15,hasFeature:()=>false},()=>{});
    try{
      const pane=JSON.stringify(wire.reconcile().ops);
      expect(pane).toContain('Available');expect(pane).toContain('0 remaining');
      expect(pane).toContain('last caveat');expect(pane).not.toContain('Sort');
    }finally{wire.dispose();term.dispose();}
  }finally{setNativeRenderingForTest(previous);}
});

test('operation reports page, sort and expose long fields even when terminal columns disappear',()=>{
  const size=signal({columns:100,rows:32});let closed=false;
  const view=reportPanel({title:'Route observations',headers:['Model','State','Tokens'],notes:['Recent only'],
    rows:Array.from({length:28},(_,i)=>({cells:[`model-${i}`,'reachable',String(i)],details:['evidence '.repeat(70)+'end-of-detail']}))},size,()=>{closed=true;});
  const term=createTestTerminal(()=>({layer:view}),size());
  try{
    term.focus(view);
    const screen=()=>{term.render();return term.screen().join('\n');};
    expect(screen()).toContain('model-0');expect(screen()).not.toContain('model-27');
    term.press('s');term.press('s');expect(screen()).toContain('model-27');
    term.press('home');size.set({columns:45,rows:18});term.resize(45,18);
    term.press('enter');expect(screen()).toContain('Tokens');term.press('end');expect(screen()).toContain('end-of-detail');
    term.press('escape');expect(closed).toBe(false);term.press('escape');expect(closed).toBe(true);
  }finally{term.dispose();}
});
