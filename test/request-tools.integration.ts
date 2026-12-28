import {expect,test} from 'bun:test';
import {setImmediate} from 'node:timers/promises';
import type {ExtensionAPI,ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import {bubbleEvent,pathTo} from '@oh-my-pi/pi-tui/dispatch';
import {Reconciler} from '@oh-my-pi/pi-tui/native/reconcile';
import {createTestTerminal,type TestTerminal} from '@oh-my-pi/pi-tui/testing/terminal';
import {signal,type Signal,type UiNode} from '@oh-my-pi/pi-tui';
import {readConfig} from '../src/catalog.ts';
import {RequestHistory,type RequestInspection} from '../src/history.ts';
import type {Registration} from '../src/registration.ts';
import {createReceipts} from '../src/receipts.ts';
import type {Operation,OperationReport} from '../src/operations.ts';
import type {Activity} from '../src/activity.ts';
import {explainRequest,openRequestInspector,registerUsageWidget,updateUsageWidget} from '../src/request-tools.ts';
import {createRequestObserver,routeLabel} from '../src/telemetry.ts';
import type {UsageInsights} from '../src/usage-insights.ts';

function observed(requested:string,failed=false) {
  const observer=createRequestObserver(requested,'estimated',0,['private-id','fixture-private-key']);
  observer.payload({service_tier:'priority',messages:[{content:'private-prompt'}]});
  if(!failed){
    observer.retry({status:429,delayMs:100});
    observer.discarded({usage:{totalTokens:5}},'provider-error');
  }
  observer.response({status:failed?503:200,headers:failed?{'x-omniroute-model':'omp-0123456789abcdef0123456789abcdef'}:{
    'x-omniroute-model':'gateway-model','x-omniroute-provider':'gateway-provider','x-omniroute-fallback-attempts':'2',
    'x-omniroute-request-id':'private-id','x-omniroute-cost-saved':'0.08','set-cookie':'private-cookie',
    'anthropic-ratelimit-requests-limit':'private-header',
  }});
  if(!failed){
    observer.sse(JSON.stringify({model:'response-model',service_tier:'default',choices:[{delta:{tool_calls:[{function:{arguments:'private-tool-args'}}]}}],
      usage:{prompt_tokens:132,completion_tokens:45,prompt_tokens_details:{cached_tokens:19,cache_creation_tokens:2},
        cost:0.013,completion_tokens_details:{reasoning_tokens:23}}}));
    observer.delta('text',120);
  }
  return observer.finish(failed?{stopReason:'error'}:{stopReason:'stop',usage:{input:111,output:45,cacheRead:19,cacheWrite:2,totalTokens:177}},250,failed?null:0.02);
}

async function display(inspection:RequestInspection,exercise:(term:TestTerminal,screen:()=>string,size:Signal<{columns:number;rows:number}>)=>void,initial?:'cache'){
  const size=signal({columns:112,rows:34});
  let failure:unknown;
  const ctx={hasUI:true,mode:'tui',getContextUsage:()=>undefined,ui:{custom:async(factory:(host:{size:typeof size},theme:undefined,keys:undefined,done:()=>void)=>Promise<UiNode>)=>{
    const {promise,resolve}=Promise.withResolvers<void>();
    const root=await factory({size},undefined,undefined,resolve);
    const term=createTestTerminal(()=>({layer:root}),size());
    try{
      term.focus(root);
      exercise(term,()=>{term.render();return term.screen().join('\n');},size);
      term.press('q');
      await promise;
    }catch(error){failure=error;}
    finally{term.dispose();}
  }}} as unknown as ExtensionContext;
  const opened=await openRequestInspector(ctx,inspection,initial);
  if(failure)throw failure;
  expect(opened).toBe(true);
}

test('local inspector scopes history, distinguishes evidence, and never serializes private metadata to Tern',async()=>{
  const history=new RequestHistory();
  const active=history.bind('private-session','main');
  const other=history.bind('private-other','sub');
  active.record(observed('requested-model'));
  other.record(observed('failed-model',true));
  await display(active,(term,screen,size)=>{
    expect(screen()).toContain('failed-model');
    expect(screen()).toContain('requested-model');
    term.press('down');term.press('enter');
    expect(screen()).toContain('gateway-model');
    expect(screen()).not.toContain('failed-model');
    term.press('escape');term.press('right');
    expect(screen()).not.toContain('failed-model');
    term.press('enter');
    let detail=screen();
    for(const value of ['requested-model','gateway-model','gateway-provider','response-model','250 ms','120 ms','111','45','23','19','$0.013','$0.02','$0.08','priority','default']){
      expect(detail).toContain(value);
    }
    expect(detail).toMatch(/Fallback attempts\s+2/i);
    term.press('end');
    expect(screen()).toMatch(/Discarded attempts\s+1/i);
    expect(screen()).toMatch(/Retries\s+1/i);
    term.press('home');
    const wire=new Reconciler(term.surface,'requests',{cols:()=>112,rows:()=>34,hasFeature:()=>false},()=>{});
    try{
      const patches=JSON.stringify(wire.reconcile().ops);
      expect(patches).toContain('gateway-model');
      expect(patches).not.toMatch(/private-|omp-[0-9a-f]{32}/);
      term.press('escape');
      wire.reconcile();
      const roots=term.surface.layer();
      const scopes=roots.flatMap(root=>root.children()).flatMap(row=>row.children()).find(node=>node.kind==='tabs');
      if(!scopes)throw new Error('No scope tabs');
      bubbleEvent(pathTo(roots,scopes),{type:'select',key:wire.idOf(scopes)!,item:'failed'});
      expect(screen()).not.toContain('requested-model');
      term.press('enter');
      detail=screen();
      expect(detail).toContain('503');
      expect(detail).not.toMatch(/0\.013|Fallback attempts\s+2|omp-[0-9a-f]{32}/);
    }finally{wire.dispose();}
    term.press('escape');term.press('left');term.press('s');
    expect(screen()).toContain('$0.013');
    expect(screen()).toContain('$0.08');
    size.set({columns:48,rows:18});term.resize(48,18);
    expect(screen()).toContain('Summary');
    term.press('escape');term.press('enter');
    expect(screen()).toContain('Requested');
    term.press('end');
    expect(screen()).toMatch(/Retries|Discarded|Back/);
  });
});

test('the inspector keeps a verified model rejection separate from the HTTP outcome',async()=>{
  const active=new RequestHistory().bind('model-rejection','main');
  const o=createRequestObserver('example/chat','unknown',0);
  o.payload({});
  o.response({status:200,headers:{'content-type':'text/event-stream'}});
  o.sse('{"error":{"code":"model_not_supported","status":400,"message":"private-gateway-message"}}');
  active.record(o.finish({stopReason:'error',errorStatus:400,errorMessage:'private-host-message'},10));
  await display(active,(term,screen,size)=>{
    size.set({columns:156,rows:34});term.resize(156,34);term.press('enter');
    const detail=screen();
    expect(detail).toContain('Error · in-stream (HTTP 200) · model_not_supported');
    expect(detail).toMatch(/Failure[^\n]*Model unavailable on this gateway route \(model_not_supported\)/);
    expect(detail).not.toContain('private-');
  });
});
test('the inspector distinguishes in-stream errors from HTTP errors in retained history, details and compact rows',async()=>{
  const active=new RequestHistory().bind('stream-fixture','main');
  const outcomes=[
    ['stream-unknown',undefined,'{"error":"private-error"}','Error · in-stream'],
    ['stream-201',201,'{"error":{"code":"private-service-code"}}','Error · in-stream (HTTP 201)'],
    ['stream-200',200,'{"error":{"code":"bad_request","message":"private-error","status":400,"retry_after":5}}','Error · in-stream (HTTP 200) · bad_request'],
  ] as const;
  active.record(observed('ordinary-success'));
  active.record(observed('ordinary-http-error',true));
  for(const [model,status,frame] of outcomes){
    const o=createRequestObserver(model,'unknown',0);
    o.payload({});
    if(status!==undefined)o.response({status,headers:{'content-type':'text/event-stream'}});
    o.sse(frame);
    active.record(o.finish({stopReason:'error',errorStatus:400,errorMessage:'private-host-error'},10));
  }
  const failed=active.select('failed')!;
  expect(failed.map(row=>row.requestedModel)).toEqual(['stream-200','stream-201','stream-unknown','ordinary-http-error']);
  expect(failed[0]).toMatchObject({status:200,inStreamFailure:true,streamErrorCode:'bad_request',failedAttempts:1});
  expect(failed[1]).not.toHaveProperty('streamErrorCode');
  expect(failed[2].status).toBeUndefined();
  expect(failed[3]).not.toHaveProperty('inStreamFailure');
  expect(JSON.stringify(failed)).not.toMatch(/private-|retry_after/);

  await display(active,(term,screen,size)=>{
    size.set({columns:156,rows:34});term.resize(156,34);
    term.press('left'); // Recent → Failed
    const wide=screen();
    expect(wide).not.toMatch(/ordinary-success|private-/);
    expect(wide).toMatch(/ordinary-http-error[^\n]*Error · HTTP 503/);
    expect(wide).toMatch(/stream-200[^\n]*Error · in-stream \(HTTP 200\) · bad_request/);
    expect(wide).toMatch(/stream-201[^\n]*Error · in-stream \(HTTP 201\)\s+·\s+10 ms/);
    expect(wide).toMatch(/stream-unknown[^\n]*Error · in-stream\s+·\s+10 ms/);
    for(const [index,[, , ,label]] of [...outcomes].reverse().entries()){
      if(index)term.press('down');
      term.press('enter');
      const outcome=screen().split('\n').find(line=>line.includes('Outcome'));
      expect(outcome?.match(/Error · in-stream(?: \(HTTP \d+\)(?: · [a-z_]+)?)?/)?.[0]).toBe(label);
      term.press('escape');
    }
    size.set({columns:68,rows:18});term.resize(68,18);
    const narrow=screen();
    expect(narrow).toMatch(/stream-200[^\n]*Error · in-stream/);
    const httpRow=narrow.split('\n').find(line=>line.includes('ordinary-http-error'));
    expect(httpRow).toContain('Error');
    expect(httpRow).not.toContain('in-stream');
    expect(narrow).not.toMatch(/HTTP 200|bad_request|private-/);
  });
});

test('the narrow explanation separates response labels, estimated tokens, and unpriced attempts',async()=>{
  const binding=new RequestHistory().bind('fixture-explanation','main');
  const body=createRequestObserver('combo','unknown',0);
  body.payload({});
  body.response({status:200,headers:{'content-type':'text/event-stream'}});
  body.discarded({usage:{totalTokens:10}},'provider-error');
  body.sse(JSON.stringify({model:'combo',provider:'body-label',usage:{prompt_tokens:12,completion_tokens:10,cost:.001,
    estimated:true}}));
  binding.record(body.finish({stopReason:'stop',usage:{input:12,output:10,totalTokens:22}},8,0));
  await display(binding,(term,screen,size)=>{
    size.set({columns:66,rows:20});term.resize(66,20);
    term.press('w');
    expect(screen()).toContain('Why do these differ?');
    expect(screen()).toMatch(/Response provider.*body-label/i);
    expect(screen()).toMatch(/Input tokens.*12.*estimated/i);
    expect(screen()).not.toMatch(/Upstream provider/);
    term.press('end');
    expect(screen()).toMatch(/Known subtotal.*\$0\.001/i);
    expect(screen()).toMatch(/Amounts missing.*1/i);
  });
});

test('the request explanation and widget distinguish missing cache values from a later explicit legacy zero',async()=>{
  const h=widget();
  const o=createRequestObserver('requested-model','unknown',0);
  o.response({status:200,headers:{}});
  o.sse('{"usage":{"prompt_tokens":12,"completion_tokens":5,"usage_evidence":{"input":{"source":"reported"},"output":{"source":"reported"}}}}');
  const native={stopReason:'stop',usage:{input:12,output:5,cacheRead:0,cacheWrite:0,totalTokens:17}};
  h.inspection.record(o.finish(native,10));
  await h.command('expanded');
  try{
    expect(h.visible).not.toContain('Cache read · 0');
    await display(h.inspection,(term,screen)=>{
      term.press('w');
      expect(screen()).toMatch(/Input tokens[^\n]*12 · reported/);
      expect(screen()).toMatch(/Output tokens[^\n]*5 · reported/);
      expect(screen()).toMatch(/Cache read tokens[^\n]*Unknown/);
      expect(screen()).toMatch(/Cache write tokens[^\n]*Unknown/);
      term.press('s');term.press('end');
      expect(screen()).toMatch(/Cache read tokens[^\n]*1 unknown/);
      expect(screen()).toMatch(/Cache write tokens[^\n]*1 unknown/);
    });
    o.sse('{"usage":{"prompt_tokens_details":{"cached_tokens":0}}}');
    h.inspection.record(o.finish(native,20));
    h.tick();
    expect(h.visible).toContain('Cache read · 0 observed tokens');
  }finally{
    updateUsageWidget(h.provider,h.ctx,'shutdown');
  }
});

test('scoped chat receipts retain certified USD while an absent cache field remains unknown',async()=>{
  const receipts=createReceipts({on:()=>{}} as unknown as ExtensionAPI);
  const lifetime=new AbortController().signal,scope={authority:'fixture-receipts',lifetime,current:()=>true,isPrivate:()=>false};
  const o=createRequestObserver('requested-model','unknown',0);
  o.response({status:200,headers:{}});
  o.sse('{"usage":{"prompt_tokens":12,"completion_tokens":5,"prompt_tokens_details":{"cached_tokens":0},"usage_evidence":{"input":{"source":"reported"},"output":{"source":"estimated"}},"cost":0.013}}');
  receipts.recordChat(scope,o.finish({stopReason:'stop',usage:{input:12,output:5,cacheRead:0,cacheWrite:0}},10));
  let report:OperationReport|undefined;
  const op={ctx:{hasUI:false},signal:lifetime,receiptLifetime:lifetime,activityScope:scope.authority,current:scope.current,hasSecret:scope.isPrivate,
    report:async(value:OperationReport)=>{report=value;}} as Operation & {receiptLifetime:AbortSignal};
  await receipts.command.run(op,'');
  const [row]=report!.rows;
  expect(row.cells[2]).toBe('Reported $0.013');
  expect(row.details?.join(' ')).toMatch(/12 input reported.*5 output estimated.*cache read 0 observed \(unmarked\).*writes unknown/i);
});

test('the explanation labels retained cache routes without implying a fresh upstream call or losing discarded charges',async()=>{
  const binding=new RequestHistory().bind('fixture-replay-explanation','main');
  const o=createRequestObserver('combo','unknown',0);
  o.payload({});
  o.response({status:200,headers:{'content-type':'text/event-stream'}});
  o.sse(JSON.stringify({usage:{cost:.004}}));
  o.discarded({usage:{totalTokens:3}},'provider-error');
  o.response({status:200,headers:{'content-type':'text/event-stream','x-omniroute-cache':'HIT','x-omniroute-response-cost':'0',
    'x-omniroute-model':'gateway-model','x-omniroute-provider':'gateway-provider','x-omniroute-cache-latency':'synthetic'}});
  binding.record(o.finish({stopReason:'stop'},8,0));
  await display(binding,(term,screen)=>{
    term.press('w');
    const why=screen();
    expect(why).toMatch(/Replay.*Gateway cache hit; not a new upstream call/i);
    expect(why).toMatch(/Cached gateway model.*gateway-model/i);
    expect(why).toMatch(/Cached gateway provider.*gateway-provider/i);
    expect(why).toMatch(/Reply.*\$0.*incremental cache cost/i);
    expect(why).toMatch(/Other observed attempts.*\$0\.004/i);
  });
});

test('the inspector identifies header-only counters as hints without presenting a price as final',async()=>{
  const active=new RequestHistory().bind('fixture','main');
  const observer=createRequestObserver('example/chat','unknown',0);
  observer.response({status:200,headers:{'x-omniroute-tokens-in':'89','x-omniroute-tokens-out':'13','x-omniroute-response-cost':'0.001'}});
  active.record(observer.finish({stopReason:'stop'},10));
  await display(active,(term,screen)=>{
    term.press('enter');
    expect(screen()).toMatch(/Gateway input hint\s+89/i);
    expect(screen()).toMatch(/Gateway output hint\s+13/i);
    expect(screen()).toMatch(/Final cost\s+Unknown/i);
    expect(screen()).not.toMatch(/Gateway-reported USD/);
  });
});

test('the private inspector labels retained Codex quota as upstream-account evidence',async()=>{
  const active=new RequestHistory().bind('quota-fixture','main');
  const o=createRequestObserver('example/chat','unknown',0,['private-key']);
  o.payload({});
  o.failedResponse(429);
  o.failedRouting(new Headers({
    'x-codex-active-limit':'codex_other','x-codex-other-limit-name':'GPT-5-Codex-Spark',
    'x-codex-rate-limit-reached-type':'workspace_member_usage_limit_reached',
    'x-codex-primary-used-percent':'12.5','x-codex-other-primary-used-percent':'100',
    'x-codex-other-secondary-used-percent':'85, private-key','x-codex-promo-message':'private-promo',
    'x-codex-account-id':'private-account-id','x-codex-turn-state':'private-turn-state',
  }));
  active.record(o.finish({stopReason:'error'},10));
  const expected={scope:'upstream-account',activeLimit:'codex_other',reachedType:'workspace_member_usage_limit_reached',
    codex:{primaryUsedPercent:12.5},other:{name:'GPT-5-Codex-Spark',primaryUsedPercent:100}};
  expect(active.lastRequest?.codexQuota).toEqual(expected);
  const retained=active.select('failed');
  expect(retained?.[0]?.codexQuota).toEqual(expected);
  expect(JSON.stringify(retained)).not.toMatch(/private-|x-codex-/);
  await display(active,(term,screen,size)=>{
    size.set({columns:156,rows:34});term.resize(156,34);term.press('r');
    const route=screen();
    expect(route).toMatch(/Outcome[^\n]*Error · HTTP 429/);
    expect(route).toMatch(/Codex quota[^\n]*Upstream account · not the OmniRoute key/);
    expect(route).toMatch(/Active limit[^\n]*Additional Codex limit/);
    expect(route).toMatch(/Additional limit name[^\n]*GPT-5-Codex-Spark/);
    expect(route).toMatch(/Limit reached[^\n]*Workspace member usage limit reached/);
    expect(route).toMatch(/Codex primary window[^\n]*12\.5% used/);
    expect(route).toMatch(/Additional primary window[^\n]*100% used/);
    expect(route).not.toMatch(/private-|x-codex-|Additional secondary window/);
    term.press('s');
    expect(screen()).not.toMatch(/GPT-5-Codex-Spark|12\.5% used|Limit reached/);
  });
});

test('cache entry opens current-session evidence and keyboard navigation reaches route and reasoning receipts',async()=>{
  const registry=new RequestHistory();
  const active=registry.bind('fixture','main');
  const o=createRequestObserver('fixture-combo','estimated',0,[],true,128000);
  o.payload({temperature:0,reasoning:{summary:'concise'}});
  o.latch({name:'cache-control'});
  o.compressionRequest('safe');
  o.response({status:200,headers:{'x-omniroute-cache':'HIT','x-omniroute-cache-latency':'synthetic',
    'x-omniroute-cache-similarity':'0.9810','x-omniroute-savings-tokens':'200','x-omniroute-response-cost':'0',
    'x-omniroute-compression':'stacked; source=active-profile; tokens=700->500; rules: private-rule',
    'x-omniroute-context-window':'32768','x-omniroute-emergency-fallback':'from=p/requested; to=q/served',
    'x-omniroute-account-fallback-reasons':'capacity,private-id','x-omniroute-account-fallbacks':'1'}});
  o.sse('{"type":"response.reasoning_summary_text.delta","delta":"private-summary"}');
  active.record(o.finish({stopReason:'length'},40));
  registry.bind('another','sub').record(observed('other-model'));
  await display(active,(term,screen,size)=>{
    size.set({columns:156,rows:34});term.resize(156,34);
    const initial=screen();
    expect(initial).toMatch(/omniroute[\s\S]*Cache[\s\S]*Current session/);
    expect(initial).toMatch(/Hit[\s\S]*0\.981[\s\S]*200[\s\S]*Synthetic/i);
    expect(initial).not.toMatch(/other-model|private-/);
    term.press('end');
    const cache=screen();
    expect(cache).toMatch(/Compression requested\s+safe/);
    expect(cache).toMatch(/Compression applied \(gateway report\)\s+stacked · active-profile/);
    expect(cache).toMatch(/Compression token change\s+700 → 500 \(-200\)/);
    expect(cache).not.toMatch(/other-model|private-/);
    term.press('r');
    expect(screen()).toMatch(/Cached · Account fallbacks[\s\S]*capacity[\s\S]*Cached · Emergency fallback.*p\/requested.*q\/served/);
    expect(screen()).toMatch(/32,768[\s\S]*smaller/i);
    term.press('g');
    expect(screen()).toMatch(/concise[\s\S]*Summary observed[\s\S]*cache-control/i);
    expect(screen()).not.toMatch(/private-/);
    term.press('s');
    expect(screen()).toMatch(/Summary[\s\S]*1 hits/);
  },'cache');
});

test('cache inspection separates gateway trimming, tiered estimates and the actual zero-cost reply',async()=>{
  const current=new RequestHistory().bind('cache-disclosure','main');
  const o=createRequestObserver('combo','estimated',0);
  o.response({status:200,headers:{'X-OmniRoute-Prompt-Compacted':'true','X-OmniRoute-Compression':'off; source=off'}});
  current.record(o.finish({stopReason:'stop'},20));
  await display(current,(term,screen)=>{
    expect(screen()).toMatch(/Prompt compacted.*trimmed or omitted/i);
    expect(screen()).toMatch(/Compression applied.*off/);
    term.press('s');
    expect(screen()).toMatch(/Compacted prompts\s+1/);
  },'cache');
  o.response({status:200,headers:{}});
  o.sse('{"usage":{"cache_creation_input_tokens":100,"cost":0}}');
  const row=o.finish({stopReason:'stop',usage:{cacheWrite:100,cttl:{ephemeral1h:60,ephemeral5m:40}}},40,.003);
  current.record({...row,measurement:{writeUsd:.00068,flatWriteUsd:.0005}});
  await display(current,(term,screen)=>{
    const panel=screen();
    expect(panel).not.toMatch(/Prompt compacted/i);
    expect(panel).toMatch(/1h writes.*60/);
    expect(panel).toMatch(/OMP.*write estimate.*\$0\.00068/i);
    expect(panel).toMatch(/flat.*write estimate.*\$0\.0005/i);
    expect(panel).toMatch(/gateway.*rate.*unknown/i);
    term.press('escape');term.press('enter');
    expect(screen()).toMatch(/Gateway-reported USD\s+\$0\b/);
  },'cache');
});

test('cache panel distinguishes an absent request witness, inheritance, and unrecognized headers',async()=>{
  for(const [wire,echo,requested,applied] of [
    [undefined,'off; source=off','Not observed','off · off'],
    [null,undefined,'inherit · no override','Not reported'],
    ['private-gateway-profile',undefined,'Unrecognized header','Not reported'],
    ['off','off; source=request-header','off','off · request-header'],
  ] as const){
    const inspection=new RequestHistory().bind('fixture','main');
    const o=createRequestObserver('fixture-model','estimated',0,[]);
    o.payload({});
    if(wire!==undefined)o.compressionRequest(wire);
    o.response({status:200,headers:echo?{'x-omniroute-compression':echo}:{}});
    inspection.record(o.finish({stopReason:'stop'},40));
    await display(inspection,(term,screen,size)=>{
      size.set({columns:156,rows:34});term.resize(156,34);
      const cache=screen();
      expect(cache).toMatch(new RegExp(`Compression requested\\s+${requested}`));
      expect(cache).toMatch(new RegExp(`Compression applied \\(gateway report\\)\\s+${applied}`));
      expect(cache).not.toContain('private-gateway-profile');
    },'cache');
  }
});

test('reasoning details distinguish the wire effort from the gateway’s translated Claude effort',async()=>{
  const current=new RequestHistory().bind('effort-session','main');
  const observer=createRequestObserver('fixture-combo',undefined,0);
  observer.payload({reasoning_effort:'max'});
  observer.response({status:200,headers:{'X-OmniRoute-Effort-Applied':'requested=max; effective=high'}});
  current.record(observer.finish({stopReason:'stop'},10));
  await display(current,(term,screen)=>{
    term.press('right');term.press('g');
    expect(screen()).toMatch(/Requested reasoning\s+max[\s\S]*Gateway effort remap\s+max → high/);
  });
});
test('terminal route and reasoning panels show final gateway field evidence, scoped to the selected requests',async()=>{
  const registry=new RequestHistory();
  const current=registry.bind('fixture-session','main');
  const observer=createRequestObserver('fixture-combo',undefined,0,['seed']);
  observer.payload({service_tier:'priority',reasoning:{effort:'high'}});
  observer.response({status:200,headers:{'X-OmniRoute-Dropped-Fields':'messages.*.name, private.field, reasoning_effort, seed, service_tier'}});
  current.record(observer.finish({stopReason:'stop'},10));
  registry.bind('fixture-other','sub').record(observed('other-model',true));
  await display(current,(term,screen)=>{
    term.press('right');term.press('r');
    expect(screen()).toMatch(/Gateway dropped fields[\s\S]*upstream names[\s\S]*messages\.\*\.name[\s\S]*reasoning_effort[\s\S]*service_tier/i);
    expect(screen()).toMatch(/2 names withheld/i);
    expect(screen()).not.toMatch(/private\.field|\bseed\b/);
    term.press('g');
    expect(screen()).toMatch(/Requested tier\s+priority[\s\S]*Reported tier\s+Not reported/i);
    expect(screen()).toMatch(/Gateway dropped options[\s\S]*reasoning_effort[\s\S]*service_tier/);
    expect(screen()).not.toContain('messages.*.name');
    term.press('s');
    expect(screen()).toMatch(/Dropped fields\s+5 fields · 1 response/);
    term.press('right');term.press('s');
    expect(screen()).not.toMatch(/Dropped fields|0 fields/i);
  });
});

test('headless and unsupported custom UI retain text fallback',async()=>{
  const inspection=new RequestHistory().bind('fixture','main');
  expect(await openRequestInspector({hasUI:false} as ExtensionContext,inspection)).toBe(false);
  expect(await openRequestInspector({hasUI:true,ui:{custom:async()=>{}}} as unknown as ExtensionContext,inspection)).toBe(false);
});

test('native composer modes scale to narrow terminals and never include request-only fields',async()=>{
  const {composerWidget}=await import('../src/native-ui.ts');
  for(const mode of ['compact','standard','expanded'] as const){
    const size=signal({columns:110,rows:14});
    const view=composerWidget({mode,connection:'Reachable',model:'vendor/speaker',route:'vendor / served',
      cost:'$0.012 reported',latency:'141 ms',context:.42,cache:'Cache read · 30 tokens',fallback:'One fallback',
      meters:[{name:'Personal daily',used:.25},{name:'Claude · raw',used:.6}]},size);
    const term=createTestTerminal(()=>({layer:view}),size());
    try{
      const screen=()=>{term.render();return term.screen().join('\n');};
      expect(screen()).toContain('omniroute');expect(screen()).toContain('vendor/speaker');
      if(mode==='compact')expect(screen().trim().split('\n').length).toBe(1);
      else{expect(screen()).toContain('42%');expect(screen()).toContain('$0.012');}
      if(mode==='expanded'){expect(screen()).toContain('Personal daily');expect(screen()).toContain('Claude');expect(screen()).toContain('30 tokens');}
      size.set({columns:48,rows:14});term.resize(48,14);expect(screen()).toContain('omniroute');
    }finally{term.dispose();}
  }
});

type Prompt={title:string;labels:string[];dialog?:{signal?:AbortSignal;initialIndex?:number};resolve:(label?:string)=>void};
function widget(options:{enabled?:boolean;alerts?:boolean;activity?:Activity}={}){
  const session='private-session',mainConfig=readConfig({OMNIROUTE_BASE_URL:'http://127.0.0.1:20128/v1',
    OMNIROUTE_STATUS_WIDGET:String(!!options.enabled),OMNIROUTE_QUOTA_ALERTS:String(!!options.alerts)});
  const history=new RequestHistory();
  let inspection=history.bind(session,'main'),active=true,model={provider:'omniroute',id:'requested-model',baseUrl:mainConfig.baseUrl};
  let effective='fixture-effective-key',wire:string|undefined='wire-session',generation=1,apiReads=0;
  let nowUntil=Date.now()+60_000;
  let resolveKey:((value:string)=>void)|undefined;
  let hold=false,idle=true;
  const prompts:Prompt[]=[];
  const input={mode:'tui',hasUI:true,agent:{kind:'main'},models:{current:()=>model},getContextUsage:()=>undefined,isIdle:()=>idle,
    sessionManager:{getSessionId:()=>session},modelRegistry:{authStorage:{credentials:{get generation(){return generation;}}},
      getApiKeyForProvider:async(_provider:string,id:string)=>{
        expect(id).toBe(wire);apiReads++;
        if(!hold)return effective;
        const {promise,resolve}=Promise.withResolvers<string>();
        resolveKey=resolve;
        return promise;
      }},
    ui:{setWidget:(_id:string,content:readonly string[]|undefined,options?:{placement:string})=>{
      if(content)expect(options?.placement).toBe('aboveEditor');
      visible=content?.join('\n')??'';
    },notify:(message:string,type:string)=>notices.push({type,message}),
    select:(title:string,items:{label:string}[],dialog?:Prompt['dialog'])=>{
      const {promise,resolve}=Promise.withResolvers<string|undefined>();
      prompts.push({title,labels:items.map(item=>item.label),dialog,resolve});
      return promise;
    }},
    setInterval:(tick:()=>void)=>{ticks.add(tick);return tick;},clearTimer:(tick:()=>void)=>{ticks.delete(tick);}};
  const ctx=input as unknown as ExtensionContext;
  const state={config:mainConfig,lastSuccess:1,lastGood:true};
  const provider={state,get inspection(){return inspection;},ownsSource:(context:ExtensionContext)=>active && context.modelRegistry===ctx.modelRegistry,
    wireSessionId:()=>wire} as unknown as Registration;
  type Observe=Parameters<UsageInsights['subscribe']>[0];
  const observers=new Set<Observe>(),notices:{type:string;message:string}[]=[],ticks=new Set<()=>void>();
  let visible='',quota:string|undefined;
  const insights={subscribe:(observer:Observe)=>{observers.add(observer);return ()=>observers.delete(observer);},
    hasCachedSummary:()=>!!quota && nowUntil>Date.now(),
    cachedSummary:(key:string)=>key===effective && quota?{text:quota,expiresAt:nowUntil}:undefined} as unknown as UsageInsights;
  let command:Parameters<ExtensionAPI['registerCommand']>[1]['handler'];
  let changeView:(event:{agentId?:string},ctx:ExtensionContext)=>void;
  registerUsageWidget({
    add:(_name,options)=>{command=options.handler;},
    pi:{on:(_event:string,handler:typeof changeView)=>{changeView=handler;}} as unknown as ExtensionAPI,
  },provider,insights,options.activity);
  function observe(key:string,summary:string,warning?:string){quota=summary;for(const observer of observers)observer(key,summary,warning);}
  return {ctx,provider,state,notices,ticks,observe,prompts,get visible(){return visible;},get inspection(){return inspection;},get apiReads(){return apiReads;},
    busy:(value:boolean)=>{idle=!value;},
    select:(p:string,id:string,baseUrl=mainConfig.baseUrl)=>{model={provider:p,id,baseUrl};},
    showAgent:(agentId?:string)=>changeView({agentId},ctx),
    expire:()=>{nowUntil=Date.now()-1;},
    block:()=>{hold=true;},resolve:(key:string)=>{hold=false;resolveKey!(key);},
    rotate:()=>{generation++;effective='fixture-new-key';}, deactivate:()=>{active=false;},
    beforePrimary:()=>{wire=undefined;},
    switchSession:()=>{inspection.detach();inspection=history.bind('private-next','main');wire='different-wire';updateUsageWidget(provider,ctx,'reset');},
    command:(args:string)=>command(args,ctx as Parameters<typeof command>[1]),tick:()=>{for(const tick of ticks)tick();}};
}

test('opt-in above-editor widget updates and clears on model, session, credential, and inspection transitions',async()=>{
  const h=widget();
  h.inspection.record(observed('requested-model'));
  updateUsageWidget(h.provider,h.ctx,'reset');
  expect(h.visible).toBe('');expect(h.ticks.size).toBe(0);
  await h.command('on');
  expect(h.visible).toMatch(/OmniRoute.*reachable/i);
  // No new requests were observed after enabling; the same active selection is safe to display.
  expect(h.visible).toMatch(/Gateway reported.*gateway-provider.*gateway-model/);
  expect(h.visible).toContain('Retained session costs · last 50 registry requests');
  h.select('omniroute','requested-model','https://different.example/v1');h.tick();expect(h.visible).toBe('');
  h.select('omniroute','requested-model');h.tick();expect(h.visible).not.toContain('gateway-model');
  h.inspection.record(observed('requested-model'));h.tick();
  expect(h.visible).toMatch(/priority.*default/);
  expect(h.visible).toMatch(/retained.*\$0\.026/i);
  h.observe('fixture-effective-key','Claude 12% left');await setImmediate();
  expect(h.visible).toMatch(/cached.*12%/i);
  h.rotate();h.tick();expect(h.visible).not.toMatch(/12%|gateway-model|\$0\.026/);
  h.select('another-provider','other');h.tick();expect(h.visible).toBe('');
  h.select('omniroute','different-model');h.tick();expect(h.visible).not.toContain('gateway-model');
  h.switchSession();expect(h.visible).not.toContain('$0.013');
  h.inspection.record(observed('different-model'));
  updateUsageWidget(h.provider,h.ctx);
  expect(h.visible).toContain('gateway-model');
  h.state.config.inspectRequests=false;
  updateUsageWidget(h.provider,h.ctx);
  expect(h.visible).toBe('');
  h.state.config.inspectRequests=true;
  updateUsageWidget(h.provider,h.ctx);
  expect(h.visible).not.toContain('gateway-model');
  await h.command('off');expect(h.visible).toBe('');expect(h.ticks.size).toBe(0);
  expect(h.apiReads).toBe(1);
  updateUsageWidget(h.provider,h.ctx,'shutdown');
});

test('before a primary dispatch the quota widget never borrows a transcript-pinned key',async()=>{
  const h=widget({enabled:true});
  h.beforePrimary();
  updateUsageWidget(h.provider,h.ctx,'reset');
  h.observe('fixture-effective-key','Claude 33% left');await setImmediate();
  expect(h.visible).toContain('33% left');
  expect(h.apiReads).toBe(1);
  updateUsageWidget(h.provider,h.ctx,'shutdown');
});
test('explicitly enabling the widget reuses only the matching unexpired quota snapshot',async()=>{
  const h=widget();
  updateUsageWidget(h.provider,h.ctx,'reset');
  h.observe('fixture-effective-key','Claude 8% left');
  expect(h.apiReads).toBe(0);
  await h.command('on');await setImmediate();
  expect(h.visible).toContain('Cached quota · Claude 8% left');
  h.expire();h.observe('fixture-effective-key','Claude 8% left');await setImmediate();
  expect(h.visible).not.toContain('Cached quota');
  h.showAgent('child');expect(h.visible).toBe('');expect(h.ticks.size).toBe(0);
  h.showAgent();expect(h.visible).toContain('omniroute');
  updateUsageWidget(h.provider,h.ctx,'shutdown');
  expect(h.visible).toBe('');expect(h.ticks.size).toBe(0);
});

test('alerts survive focus changes without painting the main quota in a child view',async()=>{
  const h=widget({alerts:true,enabled:true});
  updateUsageWidget(h.provider,h.ctx,'reset');
  h.block();h.observe('fixture-effective-key','Claude 10% left','Quota crossing');
  h.showAgent('child');h.resolve('fixture-effective-key');await setImmediate();
  expect(h.visible).toBe('');
  expect(h.notices).toHaveLength(1);
  h.observe('wrong-key','','Quota crossing');await setImmediate();
  expect(h.notices).toHaveLength(1);
  h.observe('fixture-effective-key','Codex 8% left','Quota crossing');await setImmediate();
  expect(h.visible).toBe('');expect(h.notices).toHaveLength(2);
  h.showAgent();await setImmediate();
  expect(h.visible).toContain('Codex 8% left');
  expect(h.notices).toHaveLength(2);
  updateUsageWidget(h.provider,h.ctx,'shutdown');
});

test('quota alerts work with the widget off and drop mismatched and retired observations',async()=>{
  const h=widget({alerts:true});
  updateUsageWidget(h.provider,h.ctx,'reset');
  h.observe('wrong-key','','Exceeded Claude weekly');await setImmediate();
  expect(h.notices).toEqual([]);
  h.observe('fixture-effective-key','Claude 1% left','Exceeded Claude weekly');await setImmediate();
  h.observe('fixture-effective-key','Claude 0% left');await setImmediate();
  expect(h.notices).toEqual([{type:'warning',message:expect.stringContaining('Exceeded Claude weekly')}]);
  h.block();h.observe('fixture-effective-key','','Exceeded Z.AI daily');
  h.switchSession();h.resolve('fixture-effective-key');await setImmediate();
  expect(h.notices).toHaveLength(1);
  h.showAgent('child');h.observe('fixture-effective-key','','Exceeded Gemini daily');await setImmediate();
  expect(h.notices).toHaveLength(2);
  h.showAgent();h.deactivate();h.observe('fixture-effective-key','','Exceeded Gemini daily');await setImmediate();
  expect(h.notices).toHaveLength(2);
  expect(h.visible).toBe('');expect(h.ticks.size).toBe(0);
  updateUsageWidget(h.provider,h.ctx,'shutdown');
});

function recovered(){
  const saves:[string,string|undefined][]=[];
  const activity={overview:()=>({}),saveLayout:(key:string,layout:string)=>{saves.push([key,layout]);}} as unknown as Activity;
  return {activity,saves};
}

test('bare widget action chooses one layout with OMP select and persists only an intentional change',async()=>{
  const {activity,saves}=recovered();
  const h=widget({activity});
  h.state.config.sessionRecovery=true;
  h.inspection.record(observed('requested-model'));
  updateUsageWidget(h.provider,h.ctx,'reset');
  let pending=h.command('');
  const [first]=h.prompts;
  expect(first.labels).toEqual(['Off · current','Compact','Standard','Expanded']);
  expect(first.dialog?.initialIndex).toBe(0);
  expect(first.dialog?.signal).toBe(h.inspection.diagnosticSignal);
  first.resolve(undefined);await pending;
  pending=h.command('');h.prompts[1].resolve('Unlisted');await pending;
  pending=h.command('');h.prompts[2].resolve('Off · current');await pending;
  // Showing, cancelling, malformed and identical choices change nothing and never resolve a key.
  expect(h.visible).toBe('');expect(h.notices).toEqual([]);expect(h.apiReads).toBe(0);expect(saves).toEqual([]);
  pending=h.command('');h.prompts[3].resolve('Compact');await pending;
  expect(h.visible).toContain('omniroute');expect(h.visible.split('\n')).toHaveLength(1);
  expect(saves).toEqual([['fixture-effective-key','compact']]);
  expect(h.notices).toEqual([{type:'info',message:expect.stringContaining('widget on')}]);
  pending=h.command('');
  expect(h.prompts[4].labels).toEqual(['Off','Compact · current','Standard','Expanded']);
  expect(h.prompts[4].dialog?.initialIndex).toBe(1);
  h.prompts[4].resolve('Expanded');await pending;
  expect(h.visible).toContain('Cache read · 19 observed tokens');
  expect(saves.at(-1)).toEqual(['fixture-effective-key','expanded']);
  // Busy: no chooser, the existing status fallback only.
  h.busy(true);await h.command('');
  expect(h.prompts).toHaveLength(5);expect(saves).toHaveLength(2);
  expect(h.notices.at(-1)?.message).toContain('widget on');
  h.busy(false);
  await h.command('off');expect(h.visible).toBe('');expect(saves.at(-1)).toEqual(['fixture-effective-key','off']);
  updateUsageWidget(h.provider,h.ctx,'shutdown');
});

test('delayed widget choices are dropped after focus, concurrent, navigation or session changes',async()=>{
  const {activity,saves}=recovered();
  const h=widget({activity});
  h.state.config.sessionRecovery=true;
  updateUsageWidget(h.provider,h.ctx,'reset');
  let pending=h.command('');h.showAgent('child');h.prompts[0].resolve('Compact');await pending;
  await h.command('');expect(h.prompts).toHaveLength(1);
  h.showAgent();expect(h.visible).toBe('');expect(saves).toEqual([]);
  pending=h.command('');await h.command('');expect(h.prompts).toHaveLength(2);
  await h.command('standard');h.prompts[1].resolve('Expanded');await pending;
  expect(saves).toEqual([['fixture-effective-key','standard']]);
  pending=h.command('');activity.onLayout!('compact',h.ctx);h.prompts[2].resolve('Expanded');await pending;
  expect(h.visible.split('\n')).toHaveLength(1);expect(saves).toHaveLength(1);
  const notices=h.notices.length;
  pending=h.command('');h.switchSession();h.prompts[3].resolve('Off');await pending;
  expect(h.visible).toContain('omniroute');expect(h.notices).toHaveLength(notices);
  // A persistence read that outlives its session neither saves nor notifies the next one.
  h.block();pending=h.command('expanded');
  expect(h.notices).toHaveLength(notices+1);
  h.switchSession();h.resolve('fixture-effective-key');await pending;
  expect(h.notices).toHaveLength(notices+1);expect(saves).toHaveLength(1);
  updateUsageWidget(h.provider,h.ctx,'shutdown');
});

test('dropped upstream headers and echoed compression modes surface in explainRequest, lastRequest, and dashboard views',async()=>{
  const current=new RequestHistory().bind('dropped-headers-session','main');
  const obs=createRequestObserver('combo/hdrs','estimated',0);
  obs.payload({});
  obs.compressionRequest('engine:rtk');
  obs.response({status:200,headers:{
    'x-omniroute-model':'cx/gpt-6.1-sol',
    'x-omniroute-dropped-upstream-headers':'3',
    'x-omniroute-compression':'engine:rtk; source=request-header',
  }});
  current.record(obs.finish({stopReason:'stop'},25));

  const latest=current.lastRequest!;
  expect(latest.droppedUpstreamHeaders).toBe(3);
  expect(latest.compression).toEqual({mode:'engine:rtk',source:'request-header'});
  const explained=explainRequest(latest,routeLabel);
  expect(explained.route).toContainEqual([
    'Dropped upstream headers',
    'Gateway omitted 3 upstream response headers exceeding its forwarding budget.',
  ]);

  // Singular wording & replay label.
  const singular=createRequestObserver('combo/hdrs','estimated',0);
  singular.response({status:200,headers:{
    'x-omniroute-cache':'HIT','x-omniroute-response-cost':'0',
    'x-omniroute-dropped-upstream-headers':'1',
  }});
  const replayed=explainRequest(singular.finish({stopReason:'stop'},10),routeLabel);
  expect(replayed.route).toContainEqual([
    'Replayed dropped upstream headers',
    'Gateway omitted 1 upstream response header exceeding its forwarding budget.',
  ]);

  await display(current,(term,screen,size)=>{
    size.set({columns:156,rows:34});term.resize(156,34);
    term.press('enter');
    expect(screen()).toMatch(/Dropped upstream headers[^\n]*Gateway omitted 3 upstream response headers/);
    term.press('r');
    expect(screen()).toMatch(/Dropped upstream headers[^\n]*Gateway omitted 3 upstream response headers/);
    term.press('c');
    expect(screen()).toMatch(/Compression applied \(gateway report\)\s+engine:rtk · request-header/);
    term.press('s');
    expect(screen()).toMatch(/Dropped upstream headers\s+3 · 1 responses/);
  });
});
