import assert from 'node:assert/strict';
import test from 'node:test';
import type {ExtensionAPI,ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import {Activity,activityCommands,registerActivity} from '../src/activity.ts';
import {mapCatalog,readConfig} from '../src/catalog.ts';
import {RequestHistory} from '../src/history.ts';
import type {Operation,OperationReport} from '../src/operations.ts';
import type {Registration} from '../src/registration.ts';
import {createRequestObserver,sessionTag,type RequestRecord} from '../src/telemetry.ts';
import type {UsageInsights} from '../src/usage-insights.ts';

const session='fixture-session',key='account-alpha-fixture',other='account-beta-fixture',baseUrl='https://localhost/v1';
function fixture(data:readonly {id:string}[]=['slow','fast'].map(id=>({id,context_length:32000,pricing:{input:1,output:2},capabilities:{tool_calling:true}}))){
  const config=readConfig({OMNIROUTE_BASE_URL:baseUrl,OMNIROUTE_SESSION_SUMMARY:'true',OMNIROUTE_CACHE_WARMING:'economical',
    OMNIROUTE_SESSION_BUDGET_USD:'0.1',OMNIROUTE_DAILY_BUDGET_USD:'1',OMNIROUTE_BUDGET_GUARD:'block'});
  const catalog=mapCatalog({data},config);
  const inspection=new RequestHistory().bind(session,'main'),notices:string[]=[];
  let evidence:ReturnType<UsageInsights['signals']>,usage:{tokens:number|null;contextWindow:number}|undefined;
  const rows=catalog.models.map(row=>({...row,provider:'omniroute',baseUrl})),model={...rows[0]},credentials={generation:1};
  const authority={wire:session,owns:true},state={config,catalog,settingsUnreadable:false};
  const ctx={sessionManager:{getSessionId:()=>session},model,models:{current:()=>model,list:()=>rows},getContextUsage:()=>usage,
    hasUI:true,mode:'tui',agent:{kind:'main'},modelRegistry:{authStorage:{credentials},isSelectorSuppressed:()=>false},
    ui:{notify:(message:string)=>notices.push(message)}} as unknown as ExtensionContext;
  const provider={inspection,state,ownsSource:()=>authority.owns,ownsDiagnostics:()=>true,
    ownsCatalog:(value:string)=>value===key,wireSessionId:()=>authority.wire} as unknown as Registration;
  const activity=new Activity(provider,{signals:(value:string)=>value===key?evidence:undefined} as UsageInsights);
  activity.bind(ctx);
  const handlers=new Map<string,(event:unknown,ctx:ExtensionContext)=>unknown>();
  registerActivity({on:handlers.set.bind(handlers)} as unknown as ExtensionAPI,provider,activity);
  const emit=(name:string,event:Record<string,unknown>={})=>handlers.get(name)?.({type:name,...event},ctx);
  async function report(name:string,extra:Partial<Operation>={}){
    let value:OperationReport|undefined;
    const op={ctx,config,catalog,activity,activityScope:activity.scope(key),sessionTag:sessionTag(session),catalogCurrent:()=>true,
      hasSecret:()=>false,current:()=>true,report:async(report:OperationReport)=>{value=report;},...extra} as Operation;
    await activityCommands.find(row=>row.name===name)!.run(op,'');assert.ok(value);return value;
  }
  return {activity,ctx,notices,inspection,emit,report,config,model,rows,state,authority,credentials,
    setContextUsage:(tokens:number|null,contextWindow:number)=>{usage={tokens,contextWindow};},setEvidence:(value:typeof evidence)=>{evidence=value;}};
}
const sample=(extra:Partial<RequestRecord>={}):RequestRecord=>({requestedModel:'slow',elapsedMs:1000,ttftMs:200,
  tokens:{output:80,cacheRead:120},cost:{source:'unknown'},outcome:'stop',observedResponses:1,
  startedAt:'2026-01-01T00:00:00.000Z',finishedAt:'2026-01-01T00:00:01.000Z',...extra});

test('sustained same-route undercount warns against verified ceilings without changing compaction or using another key',async()=>{
  const f=fixture();
  f.setContextUsage(30000,32000);
  for(let i=0;i<3;i++)f.activity.observe(f.inspection,sample({servedModel:'slow',measurement:{estimate:20000,reported:22000}}),key,session);
  await f.emit('session_stop',{session_id:session,turn_id:'first'});
  assert.equal(f.notices.filter(n=>n.includes('/compact')).length,1);
  assert.equal(f.model.contextWindow,32000);
  // A widened models.yml window still warns against the verified 32k gateway ceiling.
  f.model.contextWindow=64000;f.setContextUsage(30000,64000);
  await f.emit('session_stop',{session_id:session,turn_id:'widened'});
  assert.equal(f.notices.filter(n=>n.includes('/compact')).length,2);
  // Post-compaction null counts and foreign gateway URLs do not trigger a warning.
  f.setContextUsage(null,64000);
  await f.emit('session_stop',{session_id:session,turn_id:'compacted'});
  assert.equal(f.notices.filter(n=>n.includes('/compact')).length,2);
  f.setContextUsage(30000,64000);f.model.baseUrl='https://other.invalid/v1';
  await f.emit('session_stop',{session_id:session,turn_id:'foreign'});
  assert.equal(f.notices.filter(n=>n.includes('/compact')).length,2);
  f.model.baseUrl=baseUrl;
  f.activity.observe(f.inspection,sample({servedModel:'slow',measurement:{estimate:20000,reported:22000}}),other,session);
  await f.emit('session_stop',{session_id:session,turn_id:'second'});
  assert.equal(f.notices.filter(n=>n.includes('/compact')).length,2);
});

test('model statistics use measured completions and compare only available, compatible alternatives',async()=>{
  const f=fixture(),i=f.inspection;
  for(let n=0;n<3;n++){
    f.activity.observe(i,sample({elapsedMs:1800+n}),key,session);
    f.activity.observe(i,sample({requestedModel:'fast',elapsedMs:400+n}),key,session);
  }
  f.activity.observe(i,sample({outcome:'aborted'}),key,session);
  f.activity.observe(i,sample({elapsedMs:99000}),other,session);
  const stats=f.activity.models(i,f.activity.scope(key)).get('slow');
  assert.equal(stats?.samples,3);assert.equal(stats.latencyMs,1801);assert.equal(stats.ttftMs,200);
  assert.match(JSON.stringify((await f.report('requests performance')).notes),/fast.*lower median latency/);
  for(const context of [{catalogCurrent:()=>false},{spendSignals:{at:Date.now(),blockedModels:new Set(['fast'])}}]){
    assert.doesNotMatch(JSON.stringify((await f.report('requests performance',context)).notes),/lower median latency/);
  }
  f.rows[1].baseUrl='https://different-source.invalid';
  assert.doesNotMatch(JSON.stringify((await f.report('requests performance')).notes),/lower median latency/);
  f.rows.pop();
  assert.doesNotMatch(JSON.stringify((await f.report('requests performance')).notes),/lower median latency/);
});

test('performance recommends verified alternatives that preserve the active window and fit current occupancy',async()=>{
  const codex={id:'codex/gpt-6.3-astra',owned_by:'codex',api_format:'responses',context_window:272000,context_length:872000,
    max_context_window:872000,max_input_tokens:872000,capabilities:{tool_calling:true}};
  const claude={id:'cc/claude-sonnet-5-6',owned_by:'claude',context_length:500000,capabilities:{tool_calling:true}};
  const shortClaude={...claude,context_length:320000},cappedCodex={...codex,max_input_tokens:350000},
    unknownCodex={id:codex.id,api_format:'responses',capabilities:{tool_calling:true}};
  for(const [source,alternative,activeWindow,projected,occupancy,expected] of [
    [claude,codex,500000,872000,359809,true],
    [claude,codex,500000,272000,359809,false],
    [codex,claude,872000,500000,359809,false], // Fits today, but would downgrade the active window.
    [codex,claude,272000,500000,359809,true],
    [codex,shortClaude,272000,320000,359809,false], // Larger than the source window, but cannot fit the session.
    [codex,shortClaude,272000,320000,300000,true],
    [claude,cappedCodex,500000,872000,359809,false],
    [claude,unknownCodex,500000,872000,359809,false],
    [unknownCodex,claude,272000,500000,359809,false],
  ] as const){
    const f=fixture([source,alternative]);
    f.setContextUsage(occupancy,activeWindow);
    f.rows[1].contextWindow=projected;
    for(let n=0;n<3;n++){
      f.activity.observe(f.inspection,sample({requestedModel:source.id,elapsedMs:1800+n}),key,session);
      f.activity.observe(f.inspection,sample({requestedModel:alternative.id,elapsedMs:400+n}),key,session);
    }
    const notes=(await f.report('requests performance')).notes!;
    assert.equal(notes.some(note=>note.startsWith(`Consider ${alternative.id}: lower median latency.`)),expected,
      `${source.id} (${activeWindow}) → ${alternative.id} (${projected}) at ${occupancy} tokens`);
  }
});

test('a reported-cost guard never turns estimates, another credential, expired windows or unknown use into billed amounts',async()=>{
  const f=fixture(),i=f.inspection;
  f.activity.observe(i,sample({cost:{source:'estimated',usd:50}}),key,session);
  f.activity.observe(i,sample({reportedUsd:50}),other,session);
  f.activity.observe(i,sample({reportedUsd:50}),undefined,session);
  assert.equal(f.activity.guard(f.ctx,key),undefined);assert.match(f.activity.guard(f.ctx,other)??'',/session budget/i);
  f.setEvidence({dailyUsd:9,dailyReset:Date.now()-1,at:Date.now(),blockedModels:new Set()});
  assert.equal(f.activity.guard(f.ctx,key),undefined);
  f.setEvidence({dailyUsd:1.01,at:Date.now(),blockedModels:new Set()});
  assert.match(f.activity.guard(f.ctx,key)??'',/daily budget/i);
  f.setEvidence(undefined);
  const row=sample({reportedUsd:.08,discardedAttempts:{count:2,reasons:{},tokens:10,reportedUsd:.03,unpriced:1}});
  f.activity.observe(i,row,key,session);f.activity.observe(i,row,key,session);
  assert.match(f.activity.guard(f.ctx,key)??'',/session budget/i);
  assert.match(JSON.stringify(await f.report('usage guard')),/0\.11/);
  f.inspection.cancelDiagnostics();assert.match(f.activity.guard(f.ctx,key)??'',/session budget/i);
});

test('unknown spend warnings are scoped and do not repeat when inspection has never recorded a charge',()=>{
  const f=fixture();
  f.config.inspectRequests=false;
  for(let i=0;i<3;i++)assert.equal(f.activity.guard(f.ctx,key),undefined);
  assert.equal(f.notices.filter(value=>value.includes('session spend')).length,1);
  assert.equal(f.notices.filter(value=>value.includes('daily spend')).length,1);
  f.activity.guard(f.ctx,other);
  assert.equal(f.notices.filter(value=>value.includes('session spend')).length,2);
});
test('event timeline excludes raw data and duplicated host outcomes; clearing the session retires the timeline',async()=>{
  const f=fixture(),secret='fixture-private-in-events';
  await f.emit('retry_fallback_applied',{from:'omniroute/slow',to:`other/${secret}`,reason:secret,role:secret});
  await f.emit('retry_fallback_succeeded',{model:`other/${secret}`,role:secret});
  f.emit('auto_retry_start',{attempt:1,maxAttempts:2,delayMs:100,errorMessage:secret});
  f.emit('auto_retry_end',{attempt:1,success:true,finalError:secret});
  f.emit('after_provider_response',{status:503,headers:{authorization:secret},requestId:secret});
  f.emit('credential_disabled',{provider:'omniroute',email:secret,disabledCause:secret});
  f.emit('tool_execution_start',{toolCallId:secret,toolName:'read',args:{path:secret}});
  f.emit('tool_execution_end',{toolCallId:secret,toolName:'read',isError:false,result:{content:secret}});
  for(const toolName of ['eval','omniroute_segment',`omniroute_segment_${secret}`]){
    f.emit('tool_execution_start',{toolCallId:secret,toolName,args:{text:secret}});
    f.emit('tool_execution_end',{toolCallId:secret,toolName,isError:false,result:{content:secret}});
  }
  f.emit('mode_changed',{previous:{},state:{goal:{status:'active',objective:secret},plan:{status:'inactive',planFilePath:secret}}});
  for(let i=0;i<2;i++)f.emit('session_stop',{session_id:session,turn_id:0,stop_hook_active:true,signal:new AbortController().signal,messages:[secret]});
  const rendered=JSON.stringify(await f.report('requests timeline'));
  assert.doesNotMatch(rendered+f.notices.join(),new RegExp(secret));
  assert.match(rendered,/503/);assert.match(rendered,/goal/);assert.match(rendered,/read.*ms/);assert.match(rendered,/retry_fallback_succeeded/);
  assert.match(rendered,/eval · completed/);
  assert.match(rendered,/omniroute_segment · completed/);
  assert.equal(f.notices.filter(text=>text.includes('Session summary')).length,1);
  f.inspection.cancelDiagnostics();assert.doesNotMatch(JSON.stringify(await f.report('requests timeline')),/credential_disabled/);
});

const rejected=(extra:Partial<RequestRecord>={})=>sample({outcome:'error',status:400,gatewayErrorCode:'model_not_supported',...extra});

test('verified model rejections produce one fixed timeline event per row without credential warnings',async()=>{
  const f=fixture(),secret='private-route-fixture';
  const row=rejected({requestedModel:secret,requestId:secret,routingDecision:secret});
  f.activity.observe(f.inspection,row,key,session);
  f.activity.observe(f.inspection,row,key,session);
  f.activity.observe(f.inspection,rejected(),undefined,'side-wire');
  f.activity.observe(f.inspection,sample({outcome:'error',status:400}),key,session);
  const report=await f.report('requests timeline');
  assert.deepEqual(report.rows.map(({cells})=>cells.slice(1)),[
    ['chat_failure','Model unavailable on this gateway route (model_not_supported)'],
    ['chat_failure','Model unavailable on this gateway route (model_not_supported)'],
  ]);
  assert.doesNotMatch(JSON.stringify(report)+f.notices.join(),/credential_disabled|credential disabled|private-route-fixture/);
});

test('only a current primary rejection can warn about the selected gateway route',()=>{
  const f=fixture(),{activity,inspection,ctx,model,config,state,authority,credentials}=f;
  const hint=()=>activity.modelUnavailable(ctx);
  const reject=(primary:boolean,wire?:string)=>activity.observe(inspection,rejected(),key,wire,undefined,primary);
  reject(false,session);reject(true);
  assert.equal(hint(),false);
  reject(true,'other-wire');
  assert.equal(hint(),false);
  reject(true,session);
  activity.observe(inspection,sample({requestedModel:'fast'}),key,session);
  assert.equal(hint(),true,'a side success cannot replace the primary rejection');
  model.id='fast';assert.equal(hint(),false);model.id='slow';
  model.baseUrl='https://elsewhere.invalid/v1';assert.equal(hint(),false);model.baseUrl=baseUrl;
  model.provider='elsewhere';assert.equal(hint(),false);model.provider='omniroute';
  assert.equal(activity.modelUnavailable({...ctx,agent:{...ctx.agent,kind:'sub'}}),false);
  config.inspectRequests=false;assert.equal(hint(),false);config.inspectRequests=true;
  authority.owns=false;assert.equal(hint(),false);authority.owns=true;
  state.settingsUnreadable=true;assert.equal(hint(),false);state.settingsUnreadable=false;
  authority.wire='after-clear';assert.equal(hint(),false);authority.wire=session;
  credentials.generation++;assert.equal(hint(),false);
  reject(true,session);assert.equal(hint(),true);
  activity.observe(inspection,sample(),key,session,undefined,true);
  assert.equal(hint(),false,'the next primary completion clears the hint');
  reject(true,session);assert.equal(hint(),true);
  activity.clearModelRejection();assert.equal(hint(),false);
  reject(true,session);assert.equal(hint(),true);
  inspection.cancelDiagnostics();assert.equal(hint(),false);
});

test('only an unambiguous live primary success can mark its own fallback receipt',async()=>{
  for(const scenario of ['success','manual','advisor','ambiguous','late','retired','rotated','other-key','non-primary'] as const){
    const f=fixture(),confirmed:number[]=[],observed:RequestRecord[]=[];
    f.activity.onChat=(row,_key,_wire,_revision)=>{
      const index=observed.push(row)-1;
      return ()=>{confirmed.push(index);return true;};
    };
    const role=scenario==='advisor'?'advisor':'default';
    f.model.id='fast';
    await f.emit('retry_fallback_applied',{from:'omniroute/slow',to:'omniroute/fast',role});
    f.emit('auto_retry_end',{attempt:1,success:false});
    f.emit('turn_start',{turnIndex:0});
    const observe=()=>f.activity.observe(f.inspection,sample({requestedModel:'fast'}),scenario==='other-key'?other:key,session,
      f.activity.capture(f.inspection,f.model as never,undefined),scenario!=='non-primary');
    observe();
    if(scenario==='ambiguous')observe();
    if(scenario==='late'){f.emit('turn_start',{turnIndex:1});observe();}
    if(scenario==='retired')f.inspection.cancelDiagnostics();
    if(scenario==='rotated')f.credentials.generation++;
    if(scenario!=='manual')for(let i=0;i<2;i++)await f.emit('retry_fallback_succeeded',{model:'omniroute/fast',role});
    assert.deepEqual(confirmed,scenario==='success'?[0]:[],scenario);
  }
});

test('wholly unpriced discards preserve the known bill but make guard and same-count reconciliation partial',async()=>{
  const f=fixture(),i=f.inspection;
  for(const [count,reportedUsd,unpriced] of [[2,undefined,undefined],[1,0,undefined],[2,.004,1]] as const){
    const row=sample({reportedUsd:.001,discardedAttempts:{count,reasons:{},tokens:15,reportedUsd,unpriced}});
    f.activity.observe(i,row,key,session);f.activity.observe(i,row,key,session);
  }
  f.activity.observe(i,sample({reportedUsd:.05,discardedAttempts:{count:3,reasons:{},tokens:15}}),other,session);
  assert.match(JSON.stringify(await f.report('usage guard')),/\$0\.007.*unpriced attempts: 3/);
  const report=await f.report('usage reconcile',{reconcileSession:async()=>({requests:3,reportedUsd:.007,unpriced:0,incomplete:false})});
  assert.deepEqual(report.rows[0].cells,['Local inspection','3','$0.007','3']);
  assert.match(report.notes!.join(' '),/Partial coverage/);
});
test('performance reports observed legacy speed and cache counters only within the active credential',async()=>{
  const {activity,inspection,report}=fixture();
  for(const [owner,output,read,evidence] of [
    [key,80,120,undefined],
    [key,160,0,undefined],
    [key,800,900,{output:{source:'estimated'},cacheRead:{source:'unknown'}}],
    [other,8000,9000,undefined],
  ] as const){
    const o=createRequestObserver('slow','unknown',0);
    o.response({status:200,headers:{}});
    o.delta('output',200);
    o.sse(JSON.stringify({usage:{completion_tokens:output,prompt_tokens_details:{cached_tokens:read},usage_evidence:evidence}}));
    activity.observe(inspection,o.finish({stopReason:'stop',usage:{output,cacheRead:read,cacheWrite:0}},1000),owner,session);
  }
  const performance=await report('requests performance');
  assert.equal(performance.rows?.[0].cells.at(-1),'150');
  assert.match(performance.headers?.at(-1)??'',/observed.*tokens\/s/i);
  assert.match(performance.rows?.[0].details?.join(' ')??'',/120 observed tokens/i);
});

test('fresh reported amounts survive estimated tokens, but replayed prices and counts do not inflate observations',()=>{
  const f=fixture(),i=f.inspection;
  f.activity.observe(i,sample({reportedUsd:.001,tokenSources:{output:'estimated',cacheRead:'unknown'}}),key,session);
  f.activity.observe(i,sample({reportedUsd:.25,idempotentReplay:true,discardedAttempts:{count:1,reasons:{},tokens:1,reportedUsd:.005}}),key,session);
  f.activity.observe(i,sample({reportedUsd:0,cacheHit:true,reportedCostSource:'cache-hit'}),key,session);
  const scope=f.activity.scope(key),stats=f.activity.models(i,scope).get('slow');
  assert.equal(stats?.samples,1);
  assert.equal(stats.cacheRead,undefined);
  assert.equal(stats.tokensPerSecond,undefined);
  assert.equal(f.activity.totals(scope)?.reportedUsd,.006);
  assert.equal(f.activity.totals(scope)?.unpriced,1);
});

test('manual reconciliation compares only the current wire and credential, never an unscoped amount',async()=>{
  const f=fixture(),i=f.inspection;
  f.activity.observe(i,sample({reportedUsd:.2}),key,session);
  f.activity.observe(i,sample({reportedUsd:.6}),key,'different-wire');
  f.activity.observe(i,sample({reportedUsd:.7}),other,session);
  f.activity.observe(i,sample({reportedUsd:.8}),undefined,session);
  const result=JSON.stringify(await f.report('usage reconcile',{reconcileSession:async()=>({requests:3,reportedUsd:.35,unpriced:1,incomplete:true})}));
  assert.match(result,/0\.2.*0\.35/);assert.match(result,/partial/i);assert.doesNotMatch(result,/0\.[678]/);
});

test('cache warming only vetoes costly or uncertain refreshes; inspection-off suppresses event capture',async()=>{
  const known={method:'prewarm',warmCost:.001,missCost:.1,spentCost:.001,continuationProbability:.5,action:'warm'};
  const f=fixture();assert.equal(f.emit('cache_warming_decision',known),undefined);
  assert.deepEqual(f.emit('cache_warming_decision',{...known,spentCost:.051}),{action:'stop'});
  f.config.inspectRequests=false;
  assert.deepEqual(f.emit('cache_warming_decision',{...known,warmCost:0}),{action:'stop'});
  f.emit('after_provider_response',{status:429,headers:{}});
  f.activity.observe(f.inspection,sample({reportedUsd:.1}),key,session);
  assert.doesNotMatch(JSON.stringify(await f.report('requests timeline')),/429/);
  assert.equal(f.activity.overview(f.inspection,f.activity.scope(key)).reportedUsd,undefined);
});
