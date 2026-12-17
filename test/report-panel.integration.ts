import {test,expect} from 'bun:test';
import {createTestTerminal} from '@oh-my-pi/pi-tui/testing/terminal';
import {signal} from '@oh-my-pi/pi-tui';
import {reportPanel} from '../src/report-panel.ts';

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
