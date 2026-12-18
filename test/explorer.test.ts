import assert from 'node:assert/strict';
import test from 'node:test';
import {mapCatalog,readConfig,PROVIDER} from '../src/catalog.ts';
import {explorerCommands} from '../src/explorer.ts';
import type {Operation,OperationReport} from '../src/operations.ts';

const config=readConfig({OMNIROUTE_BASE_URL:'https://router.example/v1',OMNIROUTE_EXCLUDE:'v/hidden',OMNIROUTE_REQUIRE_TOOLS:'false'});
const route=(id:string,owned_by='v',supports=true)=>({id,owned_by,context_length:32000,max_input_tokens:24000,max_output_tokens:4096,
  capabilities:{tool_calling:supports,vision:supports,reasoning:supports},pricing:{input:2,output:6}});
const catalog=mapCatalog({data:[route('Main [chat]','combo'),route('Nested','combo'),route('auto/coding:free','combo'),route('auto','combo'),
  route('v/chat'),route('v/plain','v',false),route('v/hidden','v',false),route('v/key-echo','v',false),{...route('v/embed'),type:'embedding'},
  {id:'v/unknown',owned_by:'v',context_length:16000,input_modalities:['text']}]},config);

function fixture(responses:Record<string,unknown>,overrides:Partial<Operation>={}) {
  const reads:{path:string;options?:Parameters<Operation['request']>[1]}[]=[];
  const reports:OperationReport[]=[];
  const notices:string[]=[];
  const op={ctx:{hasUI:false},config,catalog,signal:new AbortController().signal,current:()=>true,requests:[],
    hasSecret:(value:string)=>value.includes('key-echo'),safe:(value:unknown)=>String(value),
    notify:(message:string)=>{notices.push(message);},report:async(report:OperationReport)=>{reports.push(report);},
    request:async(path:string,options?:Parameters<Operation['request']>[1])=>{
      reads.push({path,options});
      assert.ok(Object.hasOwn(responses,path),`Unexpected endpoint: ${path}`);
      assert.ok(!options?.method || options.method==='GET');
      return responses[path];
    },...overrides} as unknown as Operation;
  return {reads,reports,notices,run:(name:string,args='')=>{
    const command=explorerCommands.find(item=>item.name===name);
    assert.ok(command);
    return command.run(op,args);
  }};
}

const capabilities={multimodal:true,reasoning:true,caching:true};
const combo=(name:string,models:unknown[],strategy='priority')=>({name,strategy,models,capabilities,description:'private-combo-description'});
const member=(model:string,accountPinned=false,supportsVision:boolean|null=true)=>({kind:'model',model,accountPinned,supportsVision,
  connectionId:'private-pin-id',label:'private-step-label'});
const ref=(comboName:string)=>({kind:'combo-ref',comboName});

test('combo details stop capability proof at dangling, cyclic, hidden and weak members',async()=>{
  const {reports,run}=fixture({combos:{object:'list',data:[
    combo('Main [chat]',[ref('Nested'),ref('private-dangling'),member('v/chat',true)],'round-robin'),
    combo('Nested',[ref('Main [chat]'),member('v/plain',false,false),member('v/hidden'),member('v/key-echo')]),
    combo('private-hidden-combo',[member('v/chat')]),
  ]}});
  await run('route combos','Main [chat]');
  assert.equal(reports.length,1);
  const result=JSON.stringify(reports[0]);
  assert.match(result,/round-robin/);
  assert.match(result,/Nested/);
  assert.match(result,/circular reference/i);
  assert.match(result,/unresolved combo reference/i);
  assert.match(result,/v\/plain/);
  assert.ok(reports[0].rows.some(row=>row.cells[1]==='v/chat' && row.cells[2]==='Pinned'));
  assert.match(result,/Vision: not confirmed/);
  assert.match(result,/Reasoning: not confirmed/);
  assert.match(result,/Tools: not confirmed/);
  assert.match(result,/Cache protection: enabled/);
  assert.match(result,/24000 input/);
  assert.match(result,/4096 output/);
  assert.match(result,/Pricing: variable/);
  assert.ok(reports[0].notes?.some(note=>/capability mismatch.*tool calling.*image input/i.test(note)));
  assert.match(reports[0].rows.find(row=>row.cells[1]==='v/plain')?.details?.join('\n')??'',/capability mismatch.*tool calling.*image input/i);
  assert.doesNotMatch(result,/private-|v\/hidden|key-echo/);
});

test('a fully visible nested combo can confirm the capability intersection',async()=>{
  const {reports,run}=fixture({combos:{object:'list',data:[
    combo('Main [chat]',[ref('Nested')]),combo('Nested',[member('v/chat')]),
  ]}});
  await run('route combos','Main [chat]');
  assert.match(JSON.stringify(reports[0]),/Vision: confirmed · Reasoning: confirmed · Tools: confirmed/);
  assert.doesNotMatch(JSON.stringify(reports[0]),/capability mismatch/i);
});

test('missing, filtered or unknown capability evidence is not a combo capability mismatch',async()=>{
  const {reports,run}=fixture({combos:{data:[combo('Main [chat]',[
    ref('private-missing'),member('v/unknown',false,null),member('v/hidden',false,false),member('v/key-echo',false,false),member('v/embed',false,false),
  ])]}});
  await run('route combos','Main [chat]');
  const result=JSON.stringify(reports[0]);
  assert.match(result,/Vision: not confirmed.*Tools: not confirmed/);
  assert.doesNotMatch(result,/capability mismatch|private-missing|v\/hidden|v\/key-echo|v\/embed/i);
});

test('combo mismatch diagnostics distinguish image-only denial from tool-only denial',async()=>{
  const comboId='Main [chat]';
  const local=mapCatalog({data:[
    {...route(comboId,'combo'),capabilities:{tool_calling:true},input_modalities:['text','image']},
    {...route('v/no-vision'),capabilities:{tool_calling:true,vision:false}},
    {...route('v/no-tools'),capabilities:{tool_calling:false},input_modalities:['text']},
    route('v/chat'),
  ]},config,{'v/no-vision':{capabilities:{vision:true}},'v/no-tools':{capabilities:{tool_calling:true}}});
  const {reports,run}=fixture({combos:{data:[{...combo(comboId,[member('v/no-vision'),member('v/no-tools',false,null),member('v/chat',false,false)]),
    capabilities:{multimodal:false}}]}},{catalog:local});
  await run('route combos',comboId);
  const [noVision,noTools,stepDenial]=reports[0].rows.map(row=>row.details?.find(line=>/capability mismatch/i.test(line))??'');
  assert.match(noVision,/image input/);
  assert.doesNotMatch(noVision,/tool calling/);
  assert.match(noTools,/tool calling/);
  assert.doesNotMatch(noTools,/image input/);
  assert.match(stepDenial,/image input/);
  assert.doesNotMatch(stepDenial,/tool calling/);
});

test('local capability overrides do not stand in for a combo catalog advertisement',async()=>{
  const comboId='Main [chat]';
  const local=mapCatalog({data:[{id:comboId,owned_by:'combo'},route('v/plain','v',false)]},config,{
    [comboId]:{capabilities:{tool_calling:true,vision:true}},
  });
  const {reports,run}=fixture({combos:{data:[combo(comboId,[member('v/plain',false,false)])]}},{catalog:local});
  await run('route combos',comboId);
  assert.doesNotMatch(JSON.stringify(reports[0]),/capability mismatch/i);
});

test('interactive combo browsing can inspect a visible combo without publishing private listing labels',async()=>{
  const {reports,run}=fixture({combos:{data:[
    combo('Main [chat]',[member('v/chat')]),combo('private-hidden-combo',[member('v/chat')]),
  ]}}, {ctx:{hasUI:true,mode:'tui'} as Operation['ctx'],choose:async(_title,choices)=>{
    assert.doesNotMatch(choices.join('\n'),/private-/);
    return choices.find(choice=>choice.includes('Main [chat]'));
  }});
  await run('route combos');
  assert.equal(reports[0].title,'omniroute combo: Main [chat]');
  assert.ok(reports[0].rows.some(row=>row.cells[1]==='v/chat'));
});

function candidate(modelStr:string,fields:Record<string,unknown>={}) {
  return {provider:'private-provider',model:modelStr,modelStr,reachable:true,excluded:false,breakerState:'CLOSED',
    modelLocked:false,connectionCooldown:false,freeAccessExclusion:null,connectionId:'private-candidate-id',...fields};
}

test('candidate view requires exact current chat selectors and explains reported blocking and exclusion',async()=>{
  const path='auto-combo/coding:free/candidates';
  const {reports,reads,run}=fixture({[path]:{channel:'auto/coding:free',candidates:[
    candidate('v/chat',{reachable:false,excluded:true,breakerState:'OPEN',modelLocked:true,connectionCooldown:true,freeAccessExclusion:'state-unknown'}),
    candidate('v/chat',{connectionId:'private-second-candidate'}),candidate('v/chat',{connectionId:'private-third-candidate'}),
    candidate('chat'),candidate('v/hidden'),candidate('v/embed'),candidate('v/key-echo'),
    candidate('v/Chat',{model:'v/chat'}),
  ]}});
  await run('route','auto/coding:free');
  assert.deepEqual(reads.map(row=>row.path),[path]);
  assert.deepEqual(reports[0].rows.map(row=>row.cells.slice(0,4)),[
    ['v/chat','1','Unreachable','Excluded'],['v/chat','2','Reachable','Not excluded'],
  ]);
  const result=JSON.stringify(reports[0]);
  assert.match(result,/Cooldown: active/);
  assert.match(result,/Circuit breaker: open/);
  assert.match(result,/Model lock: active/);
  assert.match(result,/Free-access state unknown/);
  assert.doesNotMatch(result,/private-|v\/hidden|v\/embed|v\/Chat|key-echo/);
});

test('candidate limits omit OMP fallback values and distinguish input from total context',async()=>{
  const {reports,run}=fixture({'auto-combo/auto/candidates':{channel:'auto',candidates:[candidate('v/unknown')]}});
  await run('route','auto');
  const detail=reports[0].rows[0].details?.join('\n')??'';
  assert.match(detail,/16000 context · input unknown · output unknown/);
  assert.match(detail,/Pricing: unknown/);
  assert.doesNotMatch(detail,/2048/);
});

test('routing never sends a query for a hidden or malformed channel',async()=>{
  const {reads,notices,run}=fixture({});
  await run('route','auto/not-visible');
  await run('route','auto/../../explain/routing');
  assert.deepEqual(reads,[]);
  assert.equal(notices.length,2);
});

const requestRecord=(requestId:string)=>({requestId,requestedModel:'Main [chat]',observedResponses:1,startedAt:'2026-10-01T00:00:00.000Z',
  finishedAt:'2026-10-01T00:00:00.001Z',elapsedMs:1,outcome:'stop',cost:{source:'unknown' as const}});
const event=(requestId:string,fields:Record<string,unknown>={})=>({requestId,provider:'v',model:'chat',strategy:'priority',
  latencyMs:15,ttftMs:10,itlMs:null,inputTokens:3,outputTokens:7,cost:null,retries:0,fallbackUsed:false,outcome:'success',status:200,
  finishReason:'stop',connectionId:'private-event-id',apiKeyId:'private-api-key-id',ts:1750000000000,...fields});
const quality=(model:string,samples:number,operational:number)=>({provider:'v',model,samples,operational,semantic:null,
  confidence:1,recencyMs:100,lastTs:1750000000000,successEwma:0.8,latencyEwmaMs:123,ttftEwmaMs:100,anomalies:3,rateLimited:4});

test('routing event rows require local request IDs and gateway quality stays aggregate',async()=>{
  const branch=[{type:'message',message:{role:'assistant',provider:PROVIDER,requestId:'branch-own',responseId:'response-id-only'}},
    {type:'message',message:{role:'assistant',provider:'other',requestId:'other-provider-id'}}];
  const {reports,run}=fixture({'explain/routing':{object:'routing_explain',events:[
    event('session-own',{latencyMs:151}),event('branch-own',{latencyMs:152,strategy:'private-strategy',finishReason:'private-finish',model:'private-model'}),
    event('session-OWN',{latencyMs:901}),event('other-provider-id',{latencyMs:902}),event('response-id-only',{latencyMs:903}),
    event('unrelated-owner',{latencyMs:904,model:'private-unrelated'}),
  ],quality:[quality('private-rare',1,0.99),quality('chat',64,0.8),quality('plain',81,0.6),quality('private-quality-pair',70,0.75)]}},
  {ctx:{hasUI:false,sessionManager:{getBranch:()=>branch}} as unknown as Operation['ctx'],requests:[requestRecord('session-own')]});
  await run('route');
  const result=JSON.stringify(reports[0]);
  assert.match(result,/151 ms/);
  assert.match(result,/152 ms/);
  assert.match(result,/v\/chat/);
  assert.match(result,/2 of 2 successful/);
  assert.match(result,/60–79%/);
  assert.match(result,/retries and fallback are not confirmed/i);
  assert.doesNotMatch(result,/901 ms|902 ms|903 ms|904 ms|session-own|branch-own|private-|1750000000000|0 retries|fallback: none/i);
});

test('a mismatched event alone cannot publish per-event details or a small aggregate',async()=>{
  const {reports,run}=fixture({'explain/routing':{events:[event('other-id',{latencyMs:901}),event('unknown',{latencyMs:902})],
    quality:[quality('chat',49,0.8)]}}, {requests:[requestRecord('unknown')]});
  await run('route');
  assert.deepEqual(reports[0].rows,[]);
  assert.match(reports[0].empty??'',/no exact request-id matches/i);
  assert.doesNotMatch(JSON.stringify(reports[0]),/901 ms|902 ms|other-id|v\/chat/);
});

test('only a separate local fallback observation establishes extra gateway attempts',async()=>{
  const {reports,run}=fixture({'explain/routing':{events:[
    event('recorded',{retries:0,fallbackUsed:false}),event('not-recorded',{retries:7,fallbackUsed:true}),
  ]}}, {requests:[{...requestRecord('recorded'),fallbackAttempts:2},requestRecord('not-recorded')]});
  await run('route');
  const rows=reports[0].rows.filter(row=>row.cells[0]==='Session event');
  assert.match(JSON.stringify(rows[0]),/Additional gateway attempts reported in the local response: 2/);
  assert.doesNotMatch(JSON.stringify(rows[1]),/additional gateway attempts|fallback used|7 retries/i);
});

test('a catalog or credential switch during a gateway read suppresses the stale report',async()=>{
  let current=true;
  const {reports,run}=fixture({}, {current:()=>current,request:async()=>{
    current=false;
    return {data:[combo('Main [chat]',[member('v/chat')])]};
  }});
  await run('route combos','Main [chat]');
  assert.deepEqual(reports,[]);
});
