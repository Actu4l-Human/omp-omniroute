import {expect,test} from 'bun:test';
import {setImmediate} from 'node:timers/promises';
import {createTestTerminal,type TestTerminal} from '@oh-my-pi/pi-tui/testing/terminal';
import {signal,type UiNode} from '@oh-my-pi/pi-tui';
import {Reconciler} from '@oh-my-pi/pi-tui/native/reconcile';
import {bubbleEvent,pathTo} from '@oh-my-pi/pi-tui/dispatch';
import type {ExtensionAPI} from '@oh-my-pi/pi-coding-agent';
import {readConfig} from '../src/catalog.ts';
import {registerDiagnosticCommands} from '../src/commands.ts';
import {UsageInsights} from '../src/usage-insights.ts';
import {RequestHistory} from '../src/history.ts';
import type {Registration} from '../src/registration.ts';

const env={OMNIROUTE_BASE_URL:'http://127.0.0.1:20128/v1',OMNIROUTE_API_KEY:'env-secret'};
const usage='/api/usage/om-usage?format=json';
const snapshot={allowed:true,personal:{dailySpentUsd:2,dailyLimitUsd:8},providers:[
  {provider:'zai',connectionId:'private-a',quotas:{weekly:{usedPercentage:92},session:{usedPercentage:1}}},
  {provider:'zai',connectionId:'private-b',quotas:{weekly:{remainingPercentage:90}}},
  {provider:'github',connectionId:'private-c',quotas:{premium_interactions:{used:1,total:7000},ai_credits:{}}},
]};

async function display(command:string,args:string,respond:(url:URL,signal:AbortSignal)=>Response|Promise<Response>,
  exercise:(term:TestTerminal,screen:()=>string,paths:string[],resize:(width:number,height:number)=>void)=>Promise<void>,
  options:{resolveKey?:()=>Promise<string|undefined>;warning?:RegExp;live?:boolean;history?:boolean;requests?:RequestHistory;confirm?:()=>Promise<boolean>}={}){
  type Command=Parameters<ExtensionAPI['registerCommand']>[1]['handler'];
  const commands=new Map<string,Command>(),paths:string[]=[],notices:unknown[]=[];
  const pi:Pick<ExtensionAPI,'registerCommand'>={registerCommand:(name,options)=>{commands.set(name,options.handler);}};
  const fetchImpl=async(input:unknown,init:RequestInit)=>{
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer effective-secret');
    const url=new URL(String(input));paths.push(url.pathname+url.search);
    return respond(url,init.signal!);
  };
  const config=readConfig({...env,OMNIROUTE_LIVE_QUOTA_REFRESH:String(!!options.live),OMNIROUTE_USAGE_HISTORY:String(!!options.history)});
  const inspection=options.requests?.bind('test-session','main');
  const provider=inspection?{state:{config},inspection,wireSessionId:()=> 'test-session'} as unknown as Registration:undefined;
  registerDiagnosticCommands(pi as ExtensionAPI,config,fetchImpl as typeof fetch,env,(_ctx,msg)=>notices.push(msg),()=>{},undefined,provider,new UsageInsights(config));
  const size=signal({columns:108,rows:32});
  let opened=false;
  const ctx={hasUI:true,mode:'tui',sessionManager:{getSessionId:()=> 'test-session'},modelRegistry:{getApiKeyForProvider:options.resolveKey??(async()=> 'effective-secret')},ui:{
    confirm:options.confirm,
    custom:async(factory:(host:{size:typeof size},theme:undefined,keys:undefined,done:()=>void)=>Promise<UiNode>)=>{
      const {promise,resolve}=Promise.withResolvers<void>();
      const root:UiNode=await factory({size},undefined,undefined,resolve);
      const term=createTestTerminal(()=>({layer:root}),size());
      opened=true;
      try{
        term.focus(root);
        await setImmediate();
        await exercise(term,()=>{term.render();return term.screen().join('\n');},paths,(columns,rows)=>{size.set({columns,rows});term.resize(columns,rows);});
        term.press('escape');
        await promise;
      }finally{term.dispose();}
    },
  }};
  // Only the interactive command's UI, session and credential surfaces are needed.
  await commands.get('omniroute-'+command)!(args,ctx as unknown as Parameters<Command>[1]);
  if(options.warning){
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatch(options.warning);
    expect(notices[0]).not.toMatch(/secret|private/);
  }else expect(notices).toEqual([]);
  expect(opened).toBe(true);
}

test('quota views share a snapshot, keep distinct accounts and refresh only on request',async()=>{
  let calls=0;
  await display('usage','',()=>Response.json(++calls===1?snapshot:{allowed:true,providers:[{provider:'claude',quotas:{weekly:{usedPercentage:20}}}]}),async(term,screen,paths,resize)=>{
    expect(screen()).toContain('OmniRoute');
    expect(screen()).toMatch(/Z\.AI.*8% left/);
    expect(screen()).not.toContain('private-');
    resize(48,18);
    expect(screen()).toContain('Warnings: 1');
    resize(108,32);
    term.press('right');
    expect(screen()).toMatch(/Z\.AI.*10% +90% left/);
    expect(screen()).toContain('6,999');
    expect(screen()).toMatch(/Unknown/i);
    term.press('right');
    expect(screen()).toContain('Personal daily');
    expect(screen()).toContain('$6');
    expect(paths).toEqual([usage]);
    term.press('left');term.press('r');await setImmediate();
    expect(paths).toEqual([usage,usage]);
    expect(screen()).toContain('Claude');
    expect(screen()).not.toContain('Z.AI');
    resize(48,18);
    expect(screen()).toContain('80% left');
    term.press('enter');
    expect(screen()).toContain('Claude');
    term.press('escape');
  });
});

test('Tern receives safe per-window values when a native tab is selected, without refetching',async()=>{
  await display('usage','overview',()=>Response.json(snapshot),async(term,_screen,paths)=>{
    const wire=new Reconciler(term.surface,'usage',{cols:()=>108,rows:()=>32,hasFeature:()=>false},()=>{});
    try{
      const summary=JSON.stringify(wire.reconcile().ops);
      expect(summary).toContain('8% left');
      expect(summary).not.toContain('private-');
      const roots=term.surface.layer();
      const control=roots.flatMap(root=>root.children()).flatMap(row=>row.children()).find(node=>node.kind==='tabs');
      if(!control)throw new Error('No selectable tabs in the native sheet');
      bubbleEvent(pathTo(roots,control),{type:'select',key:wire.idOf(control)!,item:'accounts'});
      const details=JSON.stringify(wire.reconcile().ops);
      expect(details).toContain('6,999');
      expect(details).toContain('90% left');
      expect(details).not.toContain('private-');
      expect(paths).toEqual([usage]);
    }finally{wire.dispose();}
  });
});

test('account details retain stale and unknown states and never expose credential echoes or connection IDs',async()=>{
  await display('usage','accounts',()=>Response.json({allowed:true,providers:[
    {provider:'sample-effective-secret-env-secret',connectionId:'private-connection',stale:true,quotas:{weekly:{remainingPercentage:0}}},
    {provider:'other',quotas:{credit:{used:1}}},
  ]}),async(term,screen)=>{
    expect(screen()).toMatch(/stale/i);
    expect(screen()).toMatch(/unknown/i);
    expect(screen()).not.toMatch(/0% left|private-connection|effective-secret|env-secret|1%/);
    term.press('enter');
    expect(screen()).not.toMatch(/private-connection|effective-secret|env-secret/);
    term.press('escape');
  });
});

test('budgets shortcut does not turn a disabled live probe into a live read',async()=>{
  await display('usage','budgets',()=>Response.json(snapshot),async(_term,screen,paths)=>{
    expect(paths).toEqual([usage]);
    expect(screen()).toContain('Personal daily');
    expect(screen()).not.toContain('Z.AI');
  });
});

test('spend and sessions open independently; range changes refetch, and denied tabs do not hide permitted reports',async()=>{
  await display('spend','',url=>url.pathname==='/v1/me/usage'?Response.json({summary:{costUsd:0,listPriceUsd:4.25},byProvider:[{provider:'foo',requests:123}]}):new Response(null,{status:403}),async(term,screen,paths)=>{
    expect(paths).toEqual(['/v1/me/usage?range=30d']);
    expect(screen()).toContain('$4.25');expect(screen()).toContain('$0');
    expect(screen()).toMatch(/flat-rate/i);
    term.press('2');await setImmediate();
    expect(paths.at(-1)).toBe('/v1/me/usage?range=7d');
    term.press('right');await setImmediate();
    expect(screen()).toContain('self:usage');
    term.press('left');
    expect(screen()).toContain('foo');
    expect(paths).toHaveLength(3);
  });
});

test('spend model breakdown keeps gateway and bounded local cache observations distinct',async()=>{
  const requests=new RequestHistory();
  const current=requests.bind('test-session','main'),other=requests.bind('elsewhere','main');
  const common={requestedModel:'model-x',observedResponses:1,startedAt:'2026-12-17T08:00:00Z',finishedAt:'2026-12-17T08:00:01Z',elapsedMs:1000,outcome:'done',cost:{source:'unknown' as const}};
  current.record({...common,cacheHit:true,costSavedUsd:0.25,tokens:{cacheRead:9999}});
  current.record({...common,cacheHit:false,tokens:{cacheRead:45,cacheWrite:9}});
  current.record(common);
  other.record({...common,cacheHit:true,costSavedUsd:123});
  await display('spend','',()=>Response.json({range:'30d',summary:{costUsd:5},byProvider:[{provider:'vendor',costUsd:5}],
    byModel:[{provider:'vendor',model:'model-x',costUsd:4.25,listPriceUsd:7.99},{model:'model-y'}]}),async(term,screen)=>{
    expect(screen()).toMatch(/model-x.*\$4\.25.*\$7\.99/);
    expect(screen()).toContain('Local session cache');
    term.press('end');term.press('enter');
    expect(screen()).toMatch(/Billed.*—/);
    expect(screen()).toMatch(/semantic cache.*1 hit.*1 miss.*1 unknown/i);
    expect(screen()).toMatch(/45 read.*9 write/i);
    expect(screen()).toMatch(/reported.*\$0\.25.*not.*bill/i);
    expect(screen()).not.toMatch(/9,999|\$123/);
  },{requests});
});

test('history chart uses recorded provider snapshots and does not fetch when switching quota tabs',async()=>{
  let calls=0;
  await display('usage','history',()=>{
    const call=++calls;
    return Response.json({allowed:true,provider:{provider:'claude',connectionId:'private-account',
      fetchedAt:new Date(Date.now()-(call===1?4000:1000)).toISOString(),quotas:{weekly:{usedPercentage:call===1?15:85}}}});
  },async(term,screen,paths)=>{
    expect(screen()).toMatch(/insufficient/i);
    term.press('r');await setImmediate();
    expect(screen()).toContain('Claude');
    expect(screen()).toMatch(/2 obs/);
    term.press('enter');
    expect(screen()).toMatch(/15%.*85%/s);
    term.press('escape');term.press('left');term.press('right');
    expect(paths).toEqual([usage,usage]);
  },{history:true});
});

test('current sessions use only the scoped attribution tag and switching back preserves the recent list',async()=>{
  await display('usage','sessions',url=>{
    const tag=url.searchParams.get('clientSessionId');
    return Response.json({sessions:[{id:'one',projectName:tag?'Current project':'Recent project',clientSessionId:tag}]});
  },async(term,screen,paths)=>{
    expect(screen()).toContain('Recent project');
    term.press('c');await setImmediate();
    expect(screen()).toContain('Current project');
    expect(paths[1]).toMatch(/^\/v1\/me\/sessions\?clientSessionId=omp-[a-f0-9]{32}$/);
    term.press('c');
    expect(screen()).toContain('Recent project');
    expect(paths).toHaveLength(2);
  });
});

test('reloading cannot send a request after losing the resolved credential or changing accounts',async()=>{
  for(const denied of [false,true]){
    let first=true;
    await display('usage','accounts',()=>Response.json(snapshot),async(term,screen,paths)=>{
      expect(screen()).toContain('GitHub');
      term.press('r');await setImmediate();
      expect(paths).toEqual([usage]);
    },{
      resolveKey:async()=>{
        if(first){first=false;return 'effective-secret';}
        if(denied)throw new Error('private resolver detail');
        return 'other-secret';
      },
      warning:denied?/could not resolve/i:/credentials changed/i,
    });
  }
});

test('live quotas are shared between tabs; rounded counters are not reported exhausted',async()=>{
  await display('usage','budgets',url=>url.pathname==='/v1/me/status'
    ?Response.json({limits:[{source:'key_quota',id:'requests',metric:'requests',window:'daily',used:10,limit:10,exceeded:false}]})
    :Response.json({allowed:true}),async(term,screen,paths)=>{
      expect(screen()).toMatch(/10 \/ 10 requests.*Unknown/);
      expect(screen()).toMatch(/inference charges/);
      term.press('left');term.press('left');
      expect(paths.toSorted()).toEqual([usage,'/v1/me/status']);
    },{live:true});
});

test('an approved one-time live dashboard does not repeat the live check on tab changes or refresh',async()=>{
  let confirmations=0;
  await display('usage','live',url=>url.pathname==='/v1/me/status'?Response.json({limits:[]}):Response.json(snapshot),async(term,screen,paths)=>{
    expect(paths.toSorted()).toEqual([usage,'/v1/me/status']);
    expect(screen()).toMatch(/one-time live check.*R reads cached/i);
    term.press('t');term.press('h');
    expect(paths).toHaveLength(2);
    term.press('r');await setImmediate();
    expect(paths).toHaveLength(3);
    expect(paths.filter(path=>path==='/v1/me/status')).toHaveLength(1);
    expect(screen()).toMatch(/live refresh off/i);
  },{confirm:async()=>{confirmations++;return true;}});
  expect(confirmations).toBe(1);
});

test('a pending spend request cannot replace a newer range or a different tab',async()=>{
  const read=Promise.withResolvers<Response>();
  await display('usage','spend',url=>url.searchParams.get('range')==='30d'?read.promise:Response.json({summary:{costUsd:2.75}}),
    async(term,screen,paths)=>{
      term.press('2');await setImmediate();
      expect(screen()).toContain('$2.75');
      read.resolve(Response.json({summary:{costUsd:9.25}}));await setImmediate();
      expect(screen()).toContain('$2.75');
      expect(screen()).not.toContain('$9.25');
      term.press('3');
      expect(screen()).toContain('$9.25');
      expect(paths).toHaveLength(2);
    });
});

test('long account lists keep the selected quota accessible on small terminals',async()=>{
  const quotas=Object.fromEntries(Array.from({length:24},(_,i)=>['slot_'+i,{usedPercentage:i}]));
  await display('usage','accounts',()=>Response.json({allowed:true,providers:[{provider:'team',quotas}]}),async(term,screen,_paths,resize)=>{
    resize(52,18);
    term.press('end');
    expect(screen()).toContain('Slot 23');
    term.press('home');
    expect(screen()).toContain('Slot 0');
    term.press('pageDown');
    expect(screen()).not.toContain('Slot 0');
    term.press('pageUp');
    expect(screen()).toContain('Slot 0');
  });
});

test('session shortcut opens the recent list, and closing during refresh aborts the request',async()=>{
  let pending:AbortSignal|undefined;
  let calls=0;
  await display('sessions','',(_url,signal)=>{
    if(++calls===1)return Response.json({sessions:[{id:'session-1',projectName:'Saturn',tokens:{total:2400},costUsd:0.2}]});
    pending=signal;
    const {promise,reject}=Promise.withResolvers<Response>();
    signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
    return promise;
  },async(term,screen,paths)=>{
    expect(paths).toEqual(['/v1/me/sessions?limit=20&sort=lastSeen&order=desc']);
    expect(screen()).toContain('Saturn');expect(screen()).toContain('2,400');
    term.press('r');term.press('r');await setImmediate();
    expect(pending?.aborted).toBe(false);expect(calls).toBe(2);
  });
  expect(pending?.aborted).toBe(true);
});
