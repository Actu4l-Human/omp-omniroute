import {test,expect} from 'bun:test';
import {createTestTerminal} from '@oh-my-pi/pi-tui/testing/terminal';
import {nativeRendering,setNativeRenderingForTest,signal} from '@oh-my-pi/pi-tui';
import {Reconciler} from '@oh-my-pi/pi-tui/native/reconcile';
import {reportPanel} from '../src/report-panel.ts';
import {pickOperationLabel} from '../src/operation-picker.ts';
import {runOperation,type Operation} from '../src/operations.ts';
import {jobCommands} from '../src/jobs.ts';
import {mapCatalog,readConfig} from '../src/catalog.ts';
import {recordCatalogAcceptance} from '../src/catalog-acceptance.ts';
import {RequestHistory} from '../src/history.ts';
import {Activity} from '../src/activity.ts';
import {UsageInsights} from '../src/usage-insights.ts';
import type {Registration} from '../src/registration.ts';
import type {ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import type {LocalStore} from '../src/local-store.ts';

test('recovered text stays in the private terminal sheet, never in OMP job output, notices or stored receipts',async()=>{
  const model='openai/gpt-6.2-sol',ticket='f44439b5-a1fa-4197-a3e7-b15bed60d911';
  const submitted='standalone private input',answer='recovered private answer',key='fixture-parent-credential';
  const config=readConfig({OMNIROUTE_BASE_URL:'https://gateway.invalid/prefix/v1',OMNIROUTE_JOBS:'true',OMNIROUTE_BACKGROUND_JOBS:'true'});
  const catalog=mapCatalog({data:[{id:model,owned_by:'openai',root:'gpt-6.2-sol',type:'chat',api_format:'responses'}]},config,{},true);
  const inspection=new RequestHistory().bind('fixture-operator','main');
  const provider={state:{config,catalog,lastSuccess:1},inspection,ownsSource:()=>true,ownsCatalog:()=>true,
    wireSessionId:()=>undefined} as unknown as Registration;
  const activity=new Activity(provider,new UsageInsights(config));
  let rows:unknown,credential=key,job:((job:{signal:AbortSignal;reportProgress:(message:string)=>Promise<void>})=>Promise<string>)|undefined;
  const store:LocalStore={read:async()=>rows,write:async(_,value)=>{rows=value;},update:async(_,change)=>{rows=change(rows);}};
  const screens:string[]=[],notices:string[]=[],calls:string[]=[];
  const ctx={mode:'tui',hasUI:true,cwd:process.cwd(),agent:{kind:'main'},isIdle:()=>true,sessionManager:{getSessionId:()=> 'fixture-operator'},
    modelRegistry:{getApiKeyForProvider:async()=>credential},startAsyncJob:(label:string,run:typeof job)=>{notices.push(label);job=run;return 'check-1';},
    ui:{notify:(message:string)=>notices.push(message),input:async()=>submitted,select:async()=>undefined,confirm:async()=>true,
      custom:async(factory:Function)=>{
        const size=()=>({columns:100,rows:32});
        const root=await factory({size},undefined,undefined,()=>{});
        const term=createTestTerminal(()=>({layer:root}),size());
        try{term.focus(root);term.render();screens.push(term.screen().join('\n'));term.press('escape');}finally{term.dispose();}
      }}} as unknown as ExtensionContext;
  recordCatalogAcceptance(provider.state,catalog,ctx.modelRegistry);
  const dispatch=async(args:string)=>runOperation({provider,ctx,store,activity,fetchImpl:async(url,init)=>{
    const request=new Request(url,init),headers=request.headers;
    calls.push(`${request.method} ${request.url}`);
    expect(headers.get('authorization')).toBe(`Bearer ${key}`);
    if(request.method==='POST'){
      expect(await request.json()).toEqual({model,stream:false,input:[{role:'user',content:submitted}]});
      expect(headers.get('x-omniroute-quota-recovery')).toBe('auto');
      return Response.json({recovery:{id:ticket,state:'pending',poll:'https://other.invalid/ignore',expiresAt:new Date(Date.now()+86_400_000).toISOString()}},{status:202});
    }
    return Response.json({object:'response',id:'resp_1234567890abcdef',status:'completed',model,usage:{cost:0.017},
      output:[{type:'message',role:'assistant',content:[{type:'output_text',text:answer}]}]},
      {headers:{'X-OmniRoute-Recovery-State':'completed'}});
  }},op=>jobCommands[0].run(op,`recovery ${args}`));
  await dispatch(`start ${model}`);
  expect(screens.join('\n')).toContain(ticket);
  await dispatch(`watch ${ticket}`);
  expect(job).toBeFunction();
  notices.push(await job!({signal:AbortSignal.timeout(2500),reportProgress:async text=>{notices.push(text);}}));
  expect(screens.join('\n')).not.toContain(answer);
  credential='rotated-credential';
  await dispatch(`result ${ticket}`);
  expect(screens.join('\n')).not.toContain(answer);
  credential=key;
  await dispatch(`result ${ticket}`);
  expect(screens.at(-1)).toContain(answer);
  expect(calls).toEqual([`POST ${config.baseUrl}/responses`,...Array(2).fill(`GET ${config.baseUrl}/quota-recoveries/${ticket}`)]);
  expect(activity.totals(activity.scope(key))?.reportedUsd).toBe(0.017);
  const shared=JSON.stringify({notices,rows});
  for(const value of [submitted,answer,ticket,key])expect(shared).not.toContain(value);
});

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
