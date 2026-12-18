import assert from 'node:assert/strict';
import {test} from 'node:test';
import {GatewayError} from '../src/gateway.ts';
import type {Operation,OperationReport} from '../src/operations.ts';
import {SearchMetrics,searchCommands} from '../src/web-search.ts';

const command=searchCommands(new SearchMetrics())[0];
function fixture(payload:unknown){
  const requests:unknown[]=[],reports:OperationReport[]=[];
  const op={current:()=>true,hash:()=>'',safe:(value:unknown,max:number)=>typeof value==='string'?value.slice(0,max):'',
    async request(path:string,{method}:{method:string}){requests.push({path,method});if(payload instanceof Error)throw payload;return payload;},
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
  for(const status of [401,403,404])await assert.rejects(fixture(new GatewayError('PRIVATE','http',status)).run(),
    status===404?/listing is unavailable on this gateway/:new RegExp(`key was refused .*HTTP ${status}`));
});
