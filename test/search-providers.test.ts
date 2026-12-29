import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readConfig} from '../src/catalog.ts';
import {GatewayError,requestOperation} from '../src/gateway.ts';
import type {Operation,OperationReport} from '../src/operations.ts';
import {SearchMetrics,searchCommands,webSearchConfig} from '../src/web-search.ts';

const command=searchCommands(new SearchMetrics())[0];

function queryFixture(payload:unknown,approved=true){
  const calls:{path:string;body:unknown;method:string}[]=[],prompts:string[]=[],reports:OperationReport[]=[];
  const metrics=new SearchMetrics(),command=searchCommands(metrics)[0];
  let current=true;
  const op={config:{webSearch:true,baseUrl:'https://gateway.invalid/v1'},current:()=>current,
    hasSecret:(value:string)=>value.includes('private-key'),hash:()=> 'local',
    safe:(value:unknown,max=160)=>typeof value==='string'?value.slice(0,max):'',
    async confirm(_title:string,text:string){prompts.push(text);return approved;},
    async request(path:string,{method,body}:{method:string;body:unknown}){
      calls.push({path,method,body});if(payload instanceof Error)throw payload;return payload;
    },async report(report:OperationReport){reports.push(report);}} as unknown as Operation;
  return {op,calls,prompts,reports,metrics,run:(args:string)=>command.run(op,args),expire:()=>{current=false;}};
}

test('one-shot search sends literal approved text, filters unsafe sources, and never changes the next route',async()=>{
  const f=queryFixture({provider:'deepseek-search',answer:'private-answer',results:[
    {url:'https://private-key.example.com'}, {url:'http://localhost/'}, {url:'https://example.com/?token=secret'},
    {url:'https://example.com/doc',title:'Useful source',snippet:'A summary'},
    {url:'https://example.com/other',title:'private-key',snippet:'private%2Dkey'}],usage:{queries_used:1,search_cost_usd:0.01}});
  await f.run('query --provider deepseek-search -- $100 @file --provider other');
  await f.run('query -- automatic');
  assert.deepEqual(f.calls,[
    {path:'search',method:'POST',body:{provider:'deepseek-search',query:'$100 @file --provider other',max_results:5}},
    {path:'search',method:'POST',body:{query:'automatic',max_results:5}},
  ]);
  assert.match(f.prompts[0],/deepseek-search/);assert.match(f.prompts[0],/\$100 @file --provider other/);
  assert.doesNotMatch(f.prompts[1],/deepseek-search/);
  const report=JSON.stringify(f.reports[0]);
  assert.match(report,/Useful source/);assert.match(report,/https:\/\/example.com\/doc/);assert.match(report,/A summary/);
  assert.doesNotMatch(report,/private-key|private%2Dkey|private-answer|localhost|token=secret/);
  await f.run('stats');assert.deepEqual(f.reports[2].rows[0].cells,['2','0','2','—','—','$0.02','0']);
  assert.deepEqual(command.complete?.('q'),['query']);
});

test('query validation and cancellation never post, even for an apparently valid provider',async()=>{
  const f=queryFixture({results:[]},false);
  for(const args of ['query','query --','query --provider brave-search','query --unknown test -- text',
    'query --provider a --provider b -- text','query --provider https://example.com -- text','query --provider private-key -- text',
    'query -- private%2Dkey','query -- bad\u001bcode','query -- '+ 'a'.repeat(501)])await assert.rejects(f.run(args),GatewayError);
  assert.deepEqual(f.prompts,[]);
  await f.run('query --provider brave-search -- '+ 'a'.repeat(500));assert.equal(f.prompts.length,1);
  f.op.config.webSearch=false;await assert.rejects(f.run('query -- not enabled'),/disabled|OMNIROUTE_WEB_SEARCH/);
  assert.equal(f.prompts.length,1);assert.deepEqual(f.calls,[]);
});

test('one-shot search distinguishes empty, malformed and stale responses without exposing raw payloads',async()=>{
  const empty=queryFixture({results:[],usage:{queries_used:1,search_cost_usd:0}});
  await empty.run('query -- empty');assert.match(empty.reports[0].empty!,/no matching results/i);
  assert.deepEqual(empty.metrics.stats('local'),['1','0','1','—','—','$0','0']);
  for(const data of [{error:{message:'private'},results:[]},{results:'private'},{results:[{url:'javascript:private'}]},
    {results:[],errors:[{message:'private'}]}]){
    const f=queryFixture(data);
    await assert.rejects(f.run('query -- invalid'),e=>e instanceof GatewayError&&!e.message.includes('private'));
    assert.deepEqual(f.reports,[]);
  }
  const stale=queryFixture({results:[]});stale.op.request=async()=>{stale.expire();return {results:[]};};
  await stale.run('query -- outdated');assert.deepEqual(stale.reports,[]);assert.equal(stale.metrics.stats('local'),undefined);
});
test('Mojeek’s unconverted tariff is missing, not a free search or a provider-reported zero',async()=>{
  const f=queryFixture({provider:'mojeek-search',results:[],usage:{queries_used:1,search_cost_usd:0}});
  await f.run('query --provider mojeek-search -- example');
  assert.deepEqual(f.metrics.stats('local'),['1','0','1','—','—','—','1']);
  f.metrics.record('local',{provider:'mojeek-search',usage:{search_cost_usd:0,cost_source:'provider_reported'}});
  f.metrics.record('local',{provider:'mojeek-search',usage:{search_cost_usd:0.004}});
  f.metrics.record('local',{provider:'mojeek-search',cached:true,usage:{search_cost_usd:0}});
  assert.deepEqual(f.metrics.stats('local'),['4','1','1','—','$0','$0.004','1']);
});
test('search stats separate non-replayed provider charges, list-price estimates and missing costs',async()=>{
  const f=queryFixture({results:[],usage:{queries_used:1,search_cost_usd:0,cost_source:'provider_reported'}});
  await f.run('query -- no matches with metering');
  for(const data of [
    {cached:true,usage:{queries_used:5,llm_tokens:80,search_cost_usd:2,cost_source:'provider_reported'}},
    {usage:{queries_used:2,llm_tokens:10,search_cost_usd:0.002}},
    {usage:{search_cost_usd:-1}},
    {usage:{search_cost_usd:0.01,cost_source:'provider_reported'}},
  ])f.metrics.record('local',data);
  await f.run('stats');
  assert.deepEqual(f.reports.at(-1)?.rows[0]?.cells,['5','1','3','10','$0.01','$0.002','1']);
});
function fixture(payload:unknown){
  const requests:unknown[]=[],reports:OperationReport[]=[];
  const op={current:()=>true,hash:()=>'',safe:(value:unknown,max:number)=>typeof value==='string'?value.slice(0,max):'',
    async request(path:string,{method}:{method:'GET'}){
      requests.push({path,method});
      if(payload instanceof Response)return requestOperation(readConfig({OMNIROUTE_BASE_URL:'https://fixture.invalid/v1'}),
        'fixture-key',async()=>payload,path,{method});
      return payload;
    },
    async report(report:OperationReport){reports.push(report);}} as unknown as Operation;
  return {requests,reports,run:(args='providers')=>command.run(op,args)};
}

test('provider discovery reads names, IDs and search types without running a search',async()=>{
  const f=fixture({object:'list',data:[
    {id:'deepseek-search',object:'search_provider',created:1800000000,name:'DeepSeek Search',search_types:['web']},
    {id:'brave-search',object:'search_provider',created:1800000000,name:'Brave Search',search_types:['web','news']},
    {id:'x-search',object:'search_provider',created:1800000000,name:'X Search',search_types:['x']},
  ]});
  await f.run();
  assert.deepEqual(f.requests,[{path:'search',method:'GET'}]);
  assert.deepEqual(f.reports[0].rows.map(r=>r.cells),[
    ['DeepSeek Search','deepseek-search','web'],['Brave Search','brave-search','web, news'],['X Search','x-search','x'],
  ]);
  assert.match(f.reports[0].notes!.join(' '),/not proof/i);
  await f.run('stats');assert.equal(f.reports[1].title,'omniroute search stats');
  await assert.rejects(f.run('other'),/Usage: .*stats\|providers/);assert.equal(f.requests.length,1);
  assert.deepEqual(command.complete?.('p'),['providers']);assert.deepEqual(command.complete?.('s'),['stats']);
});

test('malformed or unavailable search provider lists expose only fixed errors',async()=>{
  for(const payload of [{object:'list'},{data:'x'}])await assert.rejects(fixture(payload).run(),/invalid search provider list/);
  for(const [status,hint] of [
    [401,/could not authenticate.*HTTP 401.*session API key/i],
    [403,/denied.*HTTP 403.*permissions/i],
    [404,/listing is unavailable on this gateway/],
  ] as const)await assert.rejects(fixture(new Response('PRIVATE',{status})).run(),error=>{
    assert.match(String(error),hint);
    assert.doesNotMatch(String(error),/PRIVATE|model or combo/i);
    return true;
  });
});

test('one-shot search supports named combos, search_type, country, strict_filters, and provider_options',async()=>{
  const f=queryFixture({provider:'exa-search',results:[{url:'https://example.com/a',title:'Result A',snippet:'Summary'}]});
  await f.run('query --model research-combo --search-type news --country us --strict-filters --provider-options \'{"include_text":true,"max_chars":500}\' -- latest releases');
  assert.deepEqual(f.calls,[{
    path:'search',method:'POST',body:{
      query:'latest releases',max_results:5,model:'research-combo',search_type:'news',country:'US',
      strict_filters:true,provider_options:{include_text:true,max_chars:500},
    },
  }]);
  assert.match(f.prompts[0],/combo research-combo/);
  await assert.rejects(f.run('query --provider brave-search --model research-combo -- clash'),/not both/i);
});

test('worker hostedRetryGuard uses defaultTimeoutMs when params.timeoutMs is omitted',async t=>{
  let now=1000;
  t.mock.method(performance,'now',()=>now);
  const cfg=readConfig({OMNIROUTE_BASE_URL:'https://fixture.invalid/v1',OMNIROUTE_WEB_SEARCH:'true',OMNIROUTE_TIMEOUT_MS:'10000'});
  let calls=0;
  const hook=webSearchConfig(cfg,async()=>{
    calls++;
    return new Response(null,{status:503});
  }).webSearch!;
  const signal=new AbortController().signal;
  const registry={
    getApiKey:async()=>'fixture-key',
    getProviderWebSearch:()=>hook,
  };
  const baseParams={
    model:{provider:'omniroute',id:'openai/gpt-6-luna',kind:'chat'},
    modelRegistry:registry,
    query:'test retry ticket',
    parsedQuery:{sites:[],excludedSites:[],hasConstraints:false},
    fetch:undefined,
    signal,
  };
  await assert.rejects(hook({...baseParams,explicit:true} as never));
  assert.equal(calls,1);
  // Advance 2500ms (> 1000ms old bug window, < 10000ms + 1000ms defaultTimeoutMs window)
  now+=2500;
  await assert.rejects(hook({...baseParams,explicit:false} as never),/already attempted/i);
  assert.equal(calls,1);
});
