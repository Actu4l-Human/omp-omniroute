import {expect,test} from 'bun:test';
import {setImmediate} from 'node:timers/promises';
import {createTestTerminal,type TestTerminal} from '@oh-my-pi/pi-tui/testing/terminal';
import {nativeRendering,setNativeRenderingForTest,signal,type UiNode} from '@oh-my-pi/pi-tui';
import {Reconciler} from '@oh-my-pi/pi-tui/native/reconcile';
import {bubbleEvent,pathTo} from '@oh-my-pi/pi-tui/dispatch';
import type {ExtensionAPI} from '@oh-my-pi/pi-coding-agent';
import {readConfig} from '../src/catalog.ts';
import {registerDiagnosticCommands} from '../src/commands.ts';
import {UsageInsights} from '../src/usage-insights.ts';
import {RequestHistory} from '../src/history.ts';
import type {Registration} from '../src/registration.ts';
import {usageDashboard} from '../src/usage-dashboard.ts';
import {createCommandRouter} from '../src/command-router.ts';
import {createUsageProvider,fetchUsageSnapshot} from '../src/usage.ts';
import {usageView} from '../src/usage-view.ts';
import {quotaFromReports} from '@oh-my-pi/pi-coding-agent/modes/interactive/status-quota';
import {buildProviderCards} from '@oh-my-pi/pi-coding-agent/ui/overlays/panels/usage-dashboard-model';

const env={OMNIROUTE_BASE_URL:'http://127.0.0.1:20128/v1',OMNIROUTE_API_KEY:'env-secret'};
const usage='/api/usage/om-usage?format=json';

test('the native usage card renders actual uncapped spend without a quota, binding reset or status-line balance',async()=>{
  const now=Date.now(),reset=new Date(now+3600000).toISOString();
  const personal={dailyLimitUsd:null,dailySpentUsd:1.25,dailyResetAtIso:reset};
  for(const capped of [false,true]){
    const get:typeof fetch=async()=>Response.json({allowed:true,personal:{...personal,
      ...(capped?{fiveHourSpentUsd:9,fiveHourLimitUsd:8,fiveHourExceeded:true,fiveHourResetAtIso:reset}:{})}});
    const provider=createUsageProvider(readConfig(env),get);
    const report=await provider.fetchUsage({provider:'omniroute',credential:{type:'api_key',apiKey:'fixture-key'}},{fetch:get});
    const [card]=buildProviderCards([report!],now);
    const spend=card.windows.find(row=>row.label==='Personal daily spend');
    expect(spend?.amount).toBe('$1.25 used');
    expect(spend?.status).toBe('unknown');expect(spend?.fraction).toBeUndefined();expect(spend?.resetMs).toBeUndefined();
    const view=quotaFromReports([report],{provider:'omniroute'},{limitMatchesActiveAccount:()=>true},now);
    expect(view?.daily).toBeUndefined();
    expect(view?.fiveHour).toEqual(capped?{percent:100}:undefined);
  }
});

test('native status line recognizes the rolling five hours without scheduling an unblock, and a confirmed seven-day window',async()=>{
  const now=Date.now(),iso=(hours:number)=>new Date(now+hours*3600000).toISOString();
  const paths:string[]=[];
  const provider=createUsageProvider(readConfig({...env,OMNIROUTE_LIVE_QUOTA_REFRESH:'true'}),async request=>{
    const {pathname}=new URL(String(request));paths.push(pathname);
    if(pathname==='/v1/me/status')return Response.json({limits:[
      {id:'usage_limit:weekly',source:'usage_limit',metric:'usd',window:'weekly',used:3,limit:12,periodStartAt:iso(-144),resetAt:iso(24)},
    ]});
    return Response.json({allowed:true,personal:{fiveHourLimitUsd:8,fiveHourSpentUsd:4,fiveHourResetAtIso:iso(1),weeklyLimitUsd:12,weeklySpentUsd:3,weeklyResetAtIso:iso(24)}});
  });
  expect(provider.onDemandOnly).toBe(true);
  const report=await provider.fetchUsage({provider:'omniroute',credential:{type:'api_key',apiKey:'fixture-key'}},{fetch});
  const view=quotaFromReports([report],{provider:'omniroute'},{limitMatchesActiveAccount:()=>true},now);
  expect(view?.fiveHour).toEqual({percent:50});
  expect(view?.sevenDay).toEqual({percent:25,resetHours:24});
  expect(paths.includes('/v1/me/status')).toBe(true);
});
test('native footer uses the tightest eligible cap per key and class without hiding other caps from cards',async()=>{
  const now=Date.now(),iso=(hours:number)=>new Date(now+hours*3600000).toISOString();
  const limit=(id:string,window:string,duration:number,offset:number,used:number,extra:object={})=>({id,source:'token_limit',metric:'tokens',
    scope:{type:'global',value:null},window,used,limit:100,exceeded:false,periodStartAt:iso(offset-duration),resetAt:iso(offset),...extra});
  const get:typeof fetch=async(request,init)=>{
    const a=new Headers(init?.headers).get('authorization')==='Bearer fixture-a';
    if(String(request).endsWith('/me/status'))return Response.json({apiKey:{id:a?'status-a':'status-b'},generatedAt:iso(0),limits:[
      limit('daily','daily',24,2,a?95:100),limit('weekly','weekly',168,10,91),
      limit('opaque','daily',24,3,99,{periodStartAt:null}),limit('monthly','monthly',720,4,100,{exceeded:true}),
      limit('not-started','daily',24,25,98,{exceeded:true}),
      limit('expired','daily',24,-1,100,{exceeded:true}),
      limit('scoped','daily',24,1,100,{exceeded:true,scope:{type:'model',value:'test/model'}}),
      limit('budget','daily',24,1,100,{source:'budget',metric:'usd',exceeded:true}),
    ]});
    return Response.json({allowed:true,personal:{dailySpentUsd:1,dailyLimitUsd:10,dailyResetAtIso:iso(5),
      fiveHourSpentUsd:3,fiveHourLimitUsd:8,fiveHourResetAtIso:iso(1)},
      provider:{provider:'upstream',connectionId:'sample',quotas:{daily:{usedPercentage:99}}}});
  };
  const settings=readConfig({...env,OMNIROUTE_LIVE_QUOTA_REFRESH:'true',OMNIROUTE_USAGE_IDENTITY:'true'});
  const provider=createUsageProvider(settings,get);
  const reports=await Promise.all(['fixture-a','fixture-b'].map(apiKey=>provider.fetchUsage({provider:'omniroute',credential:{type:'api_key',apiKey}},{fetch:get})));
  const [a,b]=reports;
  const host={limitMatchesActiveAccount:(report:typeof a,_limit:unknown,identity:{accountId?:string})=>report?.metadata?.accountId===identity.accountId};
  const quota=(report:typeof a)=>quotaFromReports(reports,{provider:'omniroute',identity:{accountId:report?.metadata?.accountId as string}},host,now);
  expect(quota(a)?.daily).toEqual({percent:95,resetMinutes:120});
  expect(quota(b)?.daily).toEqual({percent:10,resetMinutes:300});
  expect(quota(a)?.sevenDay).toEqual({percent:91,resetHours:10});
  expect(quota(a)?.fiveHour).toEqual({percent:37.5});
  const [card]=buildProviderCards([a!],now);
  expect(card.windows.some(row=>row.label==='Personal daily' && row.fraction===.1)).toBe(true);
  expect(card.windows.some(row=>row.label.toLowerCase().includes('monthly'))).toBe(true);
  const manual=await fetchUsageSnapshot(settings,'fixture-a',get);
  expect(usageView(manual,'budgets').notes.join(' ')).toContain('Daily tokens · 5% left on this cap');
});
const snapshot={allowed:true,personal:{dailySpentUsd:2,dailyLimitUsd:8},providers:[
  {provider:'zai',connectionId:'private-a',quotas:{weekly:{usedPercentage:92},session:{usedPercentage:1}}},
  {provider:'zai',connectionId:'private-b',quotas:{weekly:{remainingPercentage:90}}},
  {provider:'github',connectionId:'private-c',quotas:{premium_interactions:{used:1,total:7000},ai_credits:{}}},
]};

async function display(command:string,args:string,respond:(url:URL,signal:AbortSignal)=>Response|Promise<Response>,
  exercise:(term:TestTerminal,screen:()=>string,paths:string[],resize:(width:number,height:number)=>void)=>Promise<void>,
  options:{resolveKey?:()=>Promise<string|undefined>;credentials?:{generation:number};onClose?:()=>void;
    warning?:RegExp;live?:boolean;history?:boolean;requests?:RequestHistory;confirm?:()=>Promise<boolean>;
    insights?:UsageInsights;select?:(title:string,choices:string[])=>Promise<string|undefined>;
    input?:(title:string,prior:string|undefined,options:{secret?:boolean})=>Promise<string|undefined>}={}){
  type Command=Parameters<ExtensionAPI['registerCommand']>[1]['handler'];
  const commands=new Map<string,Command>(),paths:string[]=[],notices:unknown[]=[];
  const pi:Pick<ExtensionAPI,'registerCommand'>={registerCommand:(name,options)=>{commands.set(name,options.handler);}};
  const fetchImpl=async(input:unknown,init:RequestInit)=>{
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer effective-secret');
    const url=new URL(String(input));paths.push(url.pathname+url.search);
    return respond(url,init.signal!);
  };
  const config=readConfig({...env,OMNIROUTE_LIVE_QUOTA_REFRESH:String(!!options.live),OMNIROUTE_USAGE_HISTORY:String(!!options.history)});
  const inspection=(options.requests??new RequestHistory()).bind('test-session','main');
  const provider={state:{config},inspection,wireSessionId:()=> 'test-session',ownsSource:()=>true} as unknown as Registration;
  registerDiagnosticCommands(createCommandRouter(pi as ExtensionAPI),config,fetchImpl as typeof fetch,env,(_ctx,msg)=>notices.push(msg),()=>{},undefined,provider,options.insights??new UsageInsights(config));
  const size=signal({columns:108,rows:32});
  let opened=false;
  const ctx={hasUI:true,mode:'tui',sessionManager:{getSessionId:()=> 'test-session'},
    modelRegistry:{authStorage:{credentials:options.credentials},getApiKeyForProvider:options.resolveKey??(async()=> 'effective-secret')},ui:{
    confirm:options.confirm,select:options.select,input:options.input,
    custom:async(factory:(host:{size:typeof size},theme:undefined,keys:undefined,done:()=>void)=>Promise<UiNode>)=>{
      const {promise,resolve}=Promise.withResolvers<void>();
      const root:UiNode=await factory({size},undefined,undefined,()=>{options.onClose?.();resolve();});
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
  await commands.get('omniroute')!(`${command} ${args}`,ctx as unknown as Parameters<Command>[1]);
  if(options.warning){
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatch(options.warning);
    expect(notices[0]).not.toMatch(/secret|private/);
  }else expect(notices).toEqual([]);
  expect(opened).toBe(true);
}

test('a focused account keeps the selected connection and restores the exact row without repeating a live quota read',async()=>{
  await display('usage','live',url=>url.pathname==='/v1/me/status'?Response.json({limits:[]}):Response.json(snapshot),
    async(term,screen,paths,resize)=>{
      expect(screen()).toContain('F Windows');
      term.press('f');
      expect(screen()).toContain('Z.AI 1');expect(screen()).toMatch(/Weekly/);expect(screen()).toMatch(/Session/);
      expect(screen()).not.toMatch(/GitHub|Z\.AI 2|private-|account:/);
      term.press('escape');
      expect(screen()).toMatch(/highest usage/i);
      term.press('right');term.press('down');term.press('down');
      expect(screen()).toMatch(/› Z\.AI 2/);
      term.press('f');resize(52,18);
      expect(screen()).toContain('Z.AI 2');expect(screen()).toContain('90% left');
      expect(screen()).not.toMatch(/GitHub|Z\.AI 1|private-|account:/);
      term.press('enter');expect(screen()).toContain('Weekly');
      term.press('escape');term.press('f');resize(108,32);
      expect(screen()).toMatch(/› Z\.AI 2/);
      expect(screen()).toContain('GitHub');
      expect(paths.toSorted()).toEqual([usage,'/v1/me/status']);
    },{confirm:async()=>true});
});

test('alias editing targets the highlighted account after the overlay closes, without another quota read',async()=>{
  const credentials={generation:1},key='effective-secret',config=readConfig(env);
  const report=await fetchUsageSnapshot(config,key,async()=>Response.json(snapshot));
  const accounts=[...new Set(report.limits.map(row=>row.scope.accountId).filter(Boolean))];
  const insights=new UsageInsights(config);
  for(const step of ['set','rotate','decline-clear','clear']){
    const clear=step.endsWith('clear');
    let open=true,active=key,lookups=0,selected='',secret=false,clears=0;
    await display('usage','accounts',()=>{lookups++;return Response.json(snapshot);},
      async(term,screen)=>{
        term.press('down');term.press('down');
        expect(screen()).toMatch(/› Z\.AI 2/);expect(screen()).toMatch(/N Alias/);
        term.press('f');term.press('n');
      },{
        credentials,insights,onClose:()=>{open=false;},resolveKey:async()=>active,
        select:async(title,choices)=>{
          expect(open).toBe(false);selected=title;
          return choices.find(name=>name===(clear?'Clear alias':'Set alias'));
        },
        input:async(_title,_prior,options)=>{
          secret=options.secret===true;
          if(step==='rotate')active='different-key';
          return step==='set'?'Office':'Forbidden';
        },
        confirm:async()=>{clears++;return step==='clear';},
        warning:step==='rotate'?/credentials changed/i:step==='set'?/alias saved/i:step==='clear'?/alias cleared/i:undefined,
      });
    expect(lookups).toBe(1);
    expect(selected).toContain('Z.AI 2');
    expect(selected).not.toMatch(/private-|account:|effective-secret/);
    expect(secret).toBe(!clear);expect(clears).toBe(clear?1:0);
    const aliases=await insights.aliases(key,report);
    expect([...aliases]).toEqual(step==='clear'?[]:[[accounts[1],'Office']]);
    expect((await insights.aliases('different-key',report)).size).toBe(0);
  }
});

test('snapshot-only anonymous accounts cannot be named even if the dialog host is capable',async()=>{
  let editors=0;
  await display('usage','accounts',()=>Response.json({allowed:true,provider:{provider:'codex',quotas:{weekly:{usedPercentage:32}}}}),
    async(term,screen,paths)=>{
      expect(screen()).not.toMatch(/N Alias/);
      term.press('n');term.press('f');term.press('n');
      expect(screen()).toContain('68% left');
      expect(paths).toEqual([usage]);term.press('escape');
    },{select:async()=>{editors++;return 'Set alias';},input:async()=>{editors++;return 'No';}});
  expect(editors).toBe(0);
});


test('quota views share a snapshot, keep distinct accounts and refresh only on request',async()=>{
  let calls=0;
  await display('usage','',()=>Response.json(++calls===1?snapshot:{allowed:true,providers:[{provider:'claude',quotas:{weekly:{usedPercentage:20}}}]}),async(term,screen,paths,resize)=>{
    expect(screen()).toContain('omniroute');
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
  await display('usage','overview',()=>Response.json(snapshot),async(term,screen,paths,resize)=>{
    let cols=108,rows=32;
    const wire=new Reconciler(term.surface,'usage',{cols:()=>cols,rows:()=>rows,hasFeature:()=>false},()=>{});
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
      cols=48;rows=18;resize(cols,rows);
      const narrow=JSON.stringify(wire.reconcile().ops);
      expect(narrow).not.toContain('private-');
      expect(screen()).toContain('90% left');
      expect(paths).toEqual([usage]);
    }finally{wire.dispose();}
  });
});

test('native usage details retain full spend evidence in one sheet rather than terminal pages',async()=>{
  const previous=nativeRendering();
  setNativeRenderingForTest(true);
  try{
    await display('usage spend','',()=>Response.json({range:'30d',summary:{requests:1,costUsd:0},
      byProvider:[{provider:'route-one',requests:1,costUsd:0},{provider:'private@example.test',costUsd:2}]}),async(term,_screen,paths)=>{
      term.press('enter');
      const wire=new Reconciler(term.surface,'usage',{cols:()=>48,rows:()=>18,hasFeature:()=>false},()=>{});
      try{
        const content=JSON.stringify(wire.reconcile().ops);
        expect(content).toContain('Provider · route-one');
        expect(content.match(/Provider breakdown is partial/g)).toHaveLength(1);
        expect(content).toContain('Provider and model rows overlap');
        expect(content).not.toMatch(/private@example|fixture-key/);
      }finally{wire.dispose();}
      term.press('escape');
      expect(paths).toEqual(['/v1/me/usage?range=30d']);
    });
  }finally{setNativeRenderingForTest(previous);}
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

for(const tab of ['overview','sessions'] as const)test(`resizing ${tab} keeps the pool and refresh actions readable without starting a request`,async()=>{
  const sources:string[]=[],size=signal({columns:108,rows:28});
  const root=usageDashboard({tab,size,signal:new AbortController().signal,close:()=>{},openPools:()=>{throw new Error('unexpected pool read');},
    load:async source=>{
      sources.push(source);
      return {report:source==='sessions'?sessionPage(0):{provider:'omniroute',fetchedAt:Date.now(),limits:[]},context:{}};
    }});
  const term=createTestTerminal(()=>({layer:root}),size());
  try{
    term.focus(root);await setImmediate();
    for(const columns of [108,104,96,88,78,76,63,54,108]){
      size.set({columns,rows:28});term.resize(columns,28);term.render();
      const screen=term.screen().join('\n');
      const header=term.screen().find(line=>line.includes('Overview') || line.includes('Tab:'));
      expect(header).toContain('Pools');
      expect(header).toContain(tab==='sessions'?'Latest':'Refresh');
      expect(header).not.toContain('…');
      expect(screen).toContain('[ Close ]');
      if(columns===108)expect(header).toContain('Resets');
    }
    expect(sources).toEqual([tab==='sessions'?'sessions':'usage']);
  }finally{term.dispose();}
});

test('Pools is a separate action and opening the dashboard never loads a pool report',async()=>{
  let opened=0;
  const sources:string[]=[];
  const size={columns:108,rows:32};
  const root=usageDashboard({tab:'overview',size:()=>size,signal:new AbortController().signal,close:()=>{},
    openPools:()=>{opened++;},load:async source=>{sources.push(source);return {report:{provider:'omniroute',fetchedAt:Date.now(),limits:[]},context:{}};}});
  const term=createTestTerminal(()=>({layer:root}),size);
  try{
    term.focus(root);await setImmediate();term.render();
    expect(term.screen().join('\n')).toContain('Pools');
    expect(sources).toEqual(['usage']);expect(opened).toBe(0);
    term.press('p');
    expect(opened).toBe(1);expect(sources).toEqual(['usage']);
  }finally{term.dispose();}
});

test('budgets shortcut does not turn a disabled live probe into a live read',async()=>{
  await display('usage','budgets',()=>Response.json(snapshot),async(_term,screen,paths)=>{
    expect(paths).toEqual([usage]);
    expect(screen()).toContain('Personal daily');
    expect(screen()).not.toContain('Z.AI');
  });
});

test('spend and sessions open independently; range changes refetch, and denied tabs do not hide permitted reports',async()=>{
  await display('usage spend','',url=>url.pathname==='/v1/me/usage'?Response.json({summary:{costUsd:0,listPriceUsd:4.25},byProvider:[{provider:'foo',requests:123}]}):new Response(null,{status:403}),async(term,screen,paths)=>{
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
  await display('usage spend','',()=>Response.json({range:'30d',summary:{costUsd:5},byProvider:[{provider:'vendor',costUsd:5}],
    byModel:[{provider:'vendor',model:'model-x',costUsd:4.25,listPriceUsd:7.99},{model:'model-y'}]}),async(term,screen)=>{
    expect(screen()).toMatch(/model-x.*\$4\.25.*\$7\.99/);
    expect(screen()).toContain('Local session cache');
    term.press('end');term.press('enter');
    expect(screen()).toMatch(/Billed.*—/);
    expect(screen()).toMatch(/semantic cache.*1 hit.*1 miss.*1 unknown/i);
    expect(screen()).toMatch(/45 read.*9 write/i);
    expect(screen()).toMatch(/reported.*\$0\.25.*not.*bill/i);
    expect(screen()).not.toMatch(/9,999|\$123/);
    term.press('escape');
  },{requests});
});

test('daily and per-model views use the selected range without refetching or filling missing UTC dates',async()=>{
  await display('usage spend','',url=>Response.json({range:url.searchParams.get('range'),summary:{requests:3,successfulRequests:2,successRatePct:66.67},
    byModel:[{model:'first-route',requests:3}],daily:[{date:'2026-12-15',requests:1,totalTokens:60,costUsd:0,listPriceUsd:0.5},
      {date:'2026-12-17',requests:2,totalTokens:80,costUsd:1.5,listPriceUsd:2}],
    dailyByModel:[{date:'2026-12-17',model:'first-route',totalTokens:72,costUsd:1.5,listPriceUsd:2}]}),async(term,screen,paths)=>{
    term.press('d');
    expect(screen()).toMatch(/2026-12-15.*60.*\$0/);
    expect(screen()).not.toContain('2026-12-16');
    expect(screen()).not.toMatch(/Daily series is partial/);
    term.press('g');
    expect(screen()).toMatch(/Daily.*UTC.*Billed/);
    term.press('m');
    expect(screen()).toMatch(/2026-12-17.*first-route.*72/);
    expect(paths).toEqual(['/v1/me/usage?range=30d']);
    term.press('1');await setImmediate();
    expect(paths.at(-1)).toBe('/v1/me/usage?range=1d');
  });
});

test('spend details disclose capped provider and partial daily series without refetching',async()=>{
  const byProvider=Array.from({length:21},(_,i)=>({provider:`provider-${i+1}`,requests:1,costUsd:i===19?0:1}));
  await display('usage spend','',()=>Response.json({range:'30d',summary:{requests:22,costUsd:22},
    byProvider:[...byProvider,{provider:'private@example.test',requests:1,costUsd:2}],
    daily:[{date:'2026-12-17',requests:1,costUsd:0},{date:'invalid',requests:1,costUsd:2}],
    dailyByModel:[{date:'2026-12-17',model:'route',costUsd:0},{date:'2026-12-17',model:'private@example.test',costUsd:2}],
  }),async(term,screen,paths)=>{
    expect(screen()).toMatch(/Provider breakdown.*partial/i);
    expect(screen()).toContain('$22');
    expect(screen()).not.toMatch(/private@example/);
    term.press('end');
    expect(screen()).toMatch(/Provider · provider-20.*\$0/);
    expect(screen()).not.toContain('provider-21');
    term.press('enter');
    expect(screen()).toContain('Provider · provider-20');
    expect(screen()).toMatch(/Billed.*\$0/);
    expect(screen().match(/Provider breakdown is partial/gi)).toHaveLength(1);
    term.press('escape');
    term.press('d');
    expect(screen()).toMatch(/Daily series.*partial/i);
    expect(screen()).not.toMatch(/Provider breakdown.*partial/i);
    term.press('m');term.press('f');
    expect(screen()).toMatch(/Daily model series.*partial.*do not sum/i);
    term.press('enter');
    expect(screen()).toMatch(/2026-12-17 · route/);
    expect(screen().match(/Daily model series is partial/gi)).toHaveLength(1);
    expect(paths).toEqual(['/v1/me/usage?range=30d']);
    term.press('escape');
  });
});

test('short terminals scroll the entire spend disclosure without changing the selected provider or refetching',async()=>{
  const byProvider=Array.from({length:21},(_,i)=>({provider:`sample-${i+1}`,requests:1,costUsd:i}));
  await display('usage spend','',()=>Response.json({range:'30d',summary:{requests:21,costUsd:210},byProvider}),async(term,screen,paths,resize)=>{
    resize(56,21);
    term.press('end');term.press('enter');
    expect(screen()).toContain('Provider · sample-20');
    expect(screen()).toContain('Provider breakdown is partial');
    expect(screen()).toContain('Scroll');
    term.press('pageDown');
    expect(screen()).not.toContain('Provider · sample-20');
    resize(45,17);term.press('end');
    expect(screen()).toContain('Provider and model rows overlap');
    expect(screen()).toContain('Esc Back');
    term.press('home');
    expect(screen()).toContain('Provider · sample-20');
    term.press('escape');
    expect(screen()).toContain('20 / 20');
    expect(paths).toEqual(['/v1/me/usage?range=30d']);
  });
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
    return Response.json({sessions:[{id:'one',projectName:tag?'Current project':'Recent project',clientSessionId:tag,
      tokens:{total:120,input:90,output:30,cacheRead:40,cacheCreation:12,reasoning:8,uncachedInput:38}}]});
  },async(term,screen,paths)=>{
    expect(screen()).toContain('Recent project');
    term.press('c');await setImmediate();
    expect(screen()).toContain('Current project');
    expect(paths[1]).toMatch(/^\/v1\/me\/sessions\?clientSessionId=omp-[a-f0-9]{32}$/);
    term.press('enter');
    expect(screen()).toMatch(/40 read.*12 write/i);
    expect(screen()).toMatch(/38 uncached.*8 reasoning/i);
    term.press('escape');
    term.press('c');
    expect(screen()).toContain('Recent project');
    expect(paths).toHaveLength(2);
  });
});

const sessionList='/v1/me/sessions';
function sessionPage(offset:number){
  return {total:4,limit:2,offset,sessions:[1,2].map(n=>({id:`session:${n+offset}`,projectName:`Project ${n+offset}`,
    requestCount:n,tokens:{total:(n+offset)*100},costUsd:n/10}))};
}

test('only explicit reads page gateway sessions or load recent activity, and Back preserves the exact selection',async()=>{
  await display('usage sessions','',url=>{
    if(url.pathname===sessionList)return Response.json(sessionPage(Number(url.searchParams.get('offset'))));
    return Response.json({session:{id:'session:4',projectName:'Project 4'},recentRequests:[
      {model:'vendor/first',provider:'vendor',success:true,status:200,latencyMs:82,ttftMs:17,connectionId:'private-connection'},
      {model:'vendor/second',success:false,status:429,latencyMs:0,ttftMs:0,prompt:'private-prompt',tokens:{input:90,cacheRead:40,cacheCreation:12,reasoning:8}},
    ]});
  },async(term,screen,paths,resize)=>{
    expect(screen()).toContain('Project 1');
    term.press('b');term.press('down');term.press('enter');
    expect(screen()).toContain('session:2');
    term.press('escape');
    expect(paths).toHaveLength(1);
    term.press('n');term.press('n');await setImmediate();
    expect(paths).toHaveLength(2);
    expect(Object.fromEntries(new URL(paths[1],env.OMNIROUTE_BASE_URL).searchParams)).toEqual({
      limit:'2',sort:'lastSeen',order:'desc',offset:'2',
    });
    expect(screen()).toContain('Project 3');
    term.press('n');term.press('down');term.press('a');term.press('a');await setImmediate();
    expect(paths).toHaveLength(3);
    expect(paths[2]).toBe(sessionList+'/session%3A4');
    expect(screen()).toContain('vendor/first');
    expect(screen()).toMatch(/vendor\/second.*429/);
    expect(screen()).not.toMatch(/private-|effective-secret/);
    resize(50,19);
    expect(screen()).toContain('vendor/first');
    expect(screen()).toContain('Esc Back');
    term.press('down');term.press('enter');
    expect(screen()).toContain('vendor/second');
    term.press('end');
    expect(screen()).not.toMatch(/private-|effective-secret/);
    term.press('escape');term.press('escape');
    expect(screen()).toMatch(/› Project 4/);
    expect(paths).toHaveLength(3);
    term.press('b');await setImmediate();
    expect(new URL(paths[3],env.OMNIROUTE_BASE_URL).searchParams.get('offset')).toBe('0');
    expect(screen()).toContain('Project 1');
    expect(paths).toHaveLength(4);
  });
});

test('a moving session list or failed lookup keeps the previously verified page',async()=>{
  let reads=0;
  await display('usage sessions','',url=>{
    reads++;
    if(reads===1)return Response.json(sessionPage(0));
    if(reads===2)return Response.json({...sessionPage(2),sessions:[{id:'session:2',projectName:'Do not merge'},{id:'session:3'}]});
    if(url.pathname!==sessionList)return new Response('private gateway error',{status:404});
    return Response.json(sessionPage(0)); // An older server ignores the requested offset.
  },async(term,screen,paths)=>{
    for(const action of ['n','a','n']){
      term.press(action);await setImmediate();
      expect(screen()).toContain('Project 1');
      expect(screen()).not.toMatch(/Do not merge|private gateway error/);
      expect(screen()).toMatch(action==='a'?/not found/i:/changed|offset|page|match/i);
    }
    expect(paths).toHaveLength(4);
  });
});

test('current activity never uses a client tag as a path or accepts another wire session',async()=>{
  await display('usage sessions','',url=>{
    const tag=url.searchParams.get('clientSessionId');
    if(url.pathname===sessionList)return Response.json({sessions:[{id:'key:one',clientSessionId:tag,projectName:tag?'Exact session':'Recent'}]});
    return Response.json({session:{id:'key:one',clientSessionId:'other-wire'},recentRequests:[{model:'wrong-model'}]});
  },async(term,screen,paths)=>{
    term.press('c');await setImmediate();
    term.press('a');await setImmediate();
    expect(paths[2]).toBe(sessionList+'/key%3Aone');
    expect(screen()).toContain('Exact session');
    expect(screen()).toMatch(/match|filter|scope/i);
    expect(screen()).not.toMatch(/wrong-model|other-wire|test-session/);
  });
});

test('leaving a session activity read aborts just that read and discards a late response',async()=>{
  for(const cancel of ['escape','right']){
    const later=Promise.withResolvers<Response>();
    let pending:AbortSignal|undefined;
    await display('usage sessions','',(url,signal)=>{
      if(url.pathname===sessionList)return Response.json(sessionPage(0));
      if(url.pathname.startsWith(sessionList+'/')){pending=signal;return later.promise;}
      return Response.json(snapshot);
    },async(term,screen,paths)=>{
      term.press('a');await setImmediate();
      expect(pending?.aborted).toBe(false);
      term.press(cancel);
      expect(pending?.aborted).toBe(true);
      later.resolve(Response.json({session:{id:'session:1'},recentRequests:[{model:'too-late'}]}));
      await setImmediate();
      if(cancel==='right')term.press('left');
      expect(screen()).toContain('Project 1');
      expect(screen()).not.toContain('too-late');
      expect(paths.filter(path=>path.startsWith(sessionList))).toHaveLength(2);
    });
  }
});

test('new session requests cannot reuse a key after a change of account',async()=>{
  for(const action of ['n','a']){
    let first=true;
    await display('usage sessions','',()=>Response.json(sessionPage(0)),async(term,_screen,paths)=>{
      term.press(action);await setImmediate();
      expect(paths).toHaveLength(1);
    },{resolveKey:async()=>{
      if(first){first=false;return 'effective-secret';}
      return 'other-credential';
    },warning:/credentials changed/i});
  }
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

test('a credential update during a pending read either completes the same account or closes the old dialog without retrying',async()=>{
  for(const rotated of [false,true]){
    const credentials={generation:1};let closed=false;
    await display('usage','accounts',()=>{
      credentials.generation++;
      return Response.json(snapshot);
    },async(_term,screen,paths)=>{
      expect(paths).toEqual([usage]);
      expect(closed).toBe(rotated);
      if(rotated)expect(screen()).not.toContain('GitHub');
      else expect(screen()).toContain('GitHub');
    },{credentials,onClose:()=>{closed=true;},warning:rotated?/credentials changed/i:undefined,
      resolveKey:async()=>rotated && credentials.generation>1?'replacement-key':'effective-secret'});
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

test('dashboard details recheck private guard freshness without another usage read',async()=>{
  const config=readConfig(env),key='fixture-key',now=Date.now();
  let reads=0,active=true;
  const insights=new UsageInsights(config);
  const first=await fetchUsageSnapshot(config,key,async()=>Response.json({allowed:true,personal:{dailySpentUsd:0,dailyLimitUsd:null,
    dailyWindowStartIso:new Date(now-3600_000).toISOString(),dailyResetAtIso:new Date(now+3600_000).toISOString()}}));
  insights.observe(key,first);
  const size=()=>({columns:108,rows:34});
  const root=usageDashboard({tab:'budgets',size,signal:new AbortController().signal,close:()=>{},load:async()=>{
    reads++;
    return {report:first,context:{dailyEvidence:()=>active?insights.signals(key):undefined}};
  }});
  const term=createTestTerminal(()=>({layer:root}),size());
  try{
    term.focus(root);await setImmediate();
    term.render();expect(term.screen().join('\n')).toContain('No configured cap');
    term.press('enter');term.render();expect(term.screen().join('\n')).toContain('Stored personal daily window');
    term.press('escape');active=false;
    term.press('enter');term.render();
    expect(term.screen().join('\n')).toMatch(/Daily guard evidence unavailable/);
    expect(term.screen().join('\n')).not.toContain('Stored personal daily window');
    expect(reads).toBe(1);
  }finally{term.dispose();}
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
  await display('usage sessions','',(_url,signal)=>{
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
