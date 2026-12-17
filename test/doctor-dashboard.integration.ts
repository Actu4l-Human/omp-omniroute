import {test,expect} from 'bun:test';
import {createTestTerminal} from '@oh-my-pi/pi-tui/testing/terminal';
import {nativeRendering,setNativeRenderingForTest,signal,type UiNode} from '@oh-my-pi/pi-tui';
import {Reconciler} from '@oh-my-pi/pi-tui/native/reconcile';
import {bubbleEvent,pathTo} from '@oh-my-pi/pi-tui/dispatch';
import {doctorDashboard} from '../src/doctor-dashboard.ts';

type View=Parameters<typeof doctorDashboard>[0];
const evidence='evidence '.repeat(60)+'end-of-detail';
const small=()=>({columns:48,rows:18});

function fixture(bearer:View['bearer']='confirmed'):View {
  const checks:View['pages'][number]['rows']=[
    {label:'Authentication',value:'Catalog access denied (HTTP 401)',state:'error',details:['Check the key.']},
    {label:'Self usage',value:'Range spend unavailable (HTTP 404)',state:'unavailable',details:['Gateway feature is off.']},
    {label:'Endpoint',value:'Plain HTTP endpoint',state:'warning',details:[]},
    ...Array.from({length:10},(_,i)=>({label:`probe-${i}`,value:'reachable',state:'ok' as const,details:[]})),
    {label:'last-check',value:'Recorded',state:'info',details:[evidence]},
  ];
  return {bearer,models:312,errors:1,warnings:1,pages:[
    {id:'checks',rows:checks},
    {id:'catalog',rows:[{label:'Chat models',value:'300 listed',state:'ok',details:[]}]},
    {id:'roles',rows:[{label:'smol',value:'Not in catalog',state:'warning',details:['role-evidence']}]},
  ]};
}

function open(view:View,size:()=>{columns:number;rows:number}){
  const calls:string[]=[];
  const sheet=doctorDashboard(view,size,()=>calls.push('close'),()=>calls.push('json'));
  const term=createTestTerminal(()=>({layer:sheet}),size());
  term.focus(sheet);
  const screen=()=>{term.render();return term.screen();};
  // Box borders and wrapping are layout, not content.
  const flat=()=>screen().join(' ').replace(/[\u2500-\u257f]/g,' ').replace(/\s+/g,' ');
  return {term,calls,screen,flat,row:(label:string)=>screen().find(line=>line.includes(label))??''};
}

function find(roots:readonly UiNode[],match:(node:UiNode)=>boolean):UiNode|undefined {
  for(const node of roots){
    if(match(node))return node;
    const hit=find(node.children(),match);
    if(hit)return hit;
  }
}

test('a 48×18 terminal keeps failures distinct from unavailable checks, never claims inference, and reaches the last detail',()=>{
  const {term,calls,flat,row}=open(fixture(),small);
  try{
    for(const fact of ['Key confirmed','312 models','1 error','1 warning','Inference not tested','Catalog access denied (HTTP 401)'])
      expect(flat()).toContain(fact);
    expect(row('Authentication')).toContain('Error');
    expect(row('Self usage')).toContain('Unavailable');
    expect(row('Self usage')).not.toContain('Error');
    expect(flat()).toContain('Roles');expect(flat()).not.toContain('Tools');
    expect(flat()).not.toContain('last-check');

    term.press('down');term.press('enter');
    expect(flat()).toContain('Unavailable: Range spend unavailable (HTTP 404)');
    expect(flat()).not.toContain('Error');
    for(const key of ['escape','right','left','tab','shift+tab','pageDown','pageUp','home','enter','escape'])term.press(key);
    expect(calls).toEqual([]);

    term.press('end');
    expect(flat()).toContain('last-check');expect(flat()).toContain('14/14');
    term.press('enter');
    expect(flat()).not.toContain('end-of-detail');
    term.press('end');
    expect(flat()).toContain('end-of-detail');
    expect(flat()).toContain('Inference not tested');
    term.press('escape');
    expect(calls).toEqual([]);expect(flat()).toContain('last-check');
    term.press('escape');
    expect(calls).toEqual(['close']);
  }finally{term.dispose();}
});

test('J and each close key end the sheet exactly once and never run the other exit',()=>{
  const cases:[string[],string][]=[[['shift+j'],'json'],[['enter','j'],'json'],[['escape'],'close'],[['right','q'],'close']];
  for(const [keys,exit] of cases){
    const {term,calls}=open(fixture(),small);
    try{
      for(const key of [...keys,'shift+j','j','escape','q','enter','escape'])term.press(key);
      expect(calls).toEqual([exit]);
    }finally{term.dispose();}
  }
});

test('the sheet reflows from a wide status table to the narrow layout without losing severity words',()=>{
  const size=signal({columns:100,rows:32});
  const {term,flat,row}=open(fixture(),size);
  try{
    expect(row('Self usage')).toContain('Range spend unavailable');
    size.set(small());term.resize(48,18);
    expect(row('Self usage')).toContain('Unavailable');
    expect(row('Self usage')).not.toContain('Range spend');
    expect(flat()).toContain('Inference not tested');
  }finally{term.dispose();}
});

test('Tern gets full details, native tabs without missing pages, and clicks that each do one thing',()=>{
  const previous=nativeRendering();setNativeRenderingForTest(true);
  try{
    const {term,calls}=open(fixture('mixed'),small);
    const wire=new Reconciler(term.surface,'doctor',{cols:()=>48,rows:()=>18,hasFeature:()=>false},()=>{});
    try{
      const sheet=JSON.stringify(wire.reconcile().ops);
      for(const fact of ['Key partly rejected','Inference not tested','"Error"','"Unavailable"','Checks','Roles'])expect(sheet).toContain(fact);
      expect(sheet).not.toMatch(/Tools|"tools"/);
      expect(sheet).not.toContain('end-of-detail');

      term.press('end');term.press('enter');
      const detail=JSON.stringify(wire.reconcile().ops);
      expect(detail).toContain(evidence);
      expect(detail).toContain('Inference not tested:');
      term.press('escape');wire.reconcile();
      expect(calls).toEqual([]);

      const strip=find(term.surface.layer(),node=>node.kind==='tabs')!;
      bubbleEvent(pathTo(term.surface.layer(),strip),{type:'select',key:wire.idOf(strip)!,item:'roles'});
      expect(JSON.stringify(wire.reconcile().ops)).toContain('Not in catalog');
      const click=(act:string)=>{
        const control=find(term.surface.layer(),node=>node.kind==='button' && node.key()===act)!;
        bubbleEvent(pathTo(term.surface.layer(),control),{type:'action',key:wire.idOf(control)!,act,mods:[]});
      };
      click('json');click('close');
      expect(calls).toEqual(['json']);
    }finally{wire.dispose();term.dispose();}
  }finally{setNativeRenderingForTest(previous);}
});
