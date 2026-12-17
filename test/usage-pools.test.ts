import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Operation,OperationReport} from '../src/operations.ts';
import {quotaCommands} from '../src/usage-pools.ts';

const fixture={provider:'codex',generatedAt:'2026-12-17T08:00:00Z',expiresAt:'2026-12-31T00:00:00Z',
  pools:[{ref:'private-pool-reference',name:'private-pool-label',borrowMode:'consent',policy:'soft',weight:5,lendingPercent:12,lendingActive:true,accountVisible:true,
    dimensions:[{window:'daily',unit:'requests',limit:50,yourShare:{fairShare:10,remaining:4,consumed:6,borrowAvailable:3,status:'ok'}}],
    accounts:[{slot:1,label:'private-account-label',dimensions:[],modelWindows:{status:'ok',windows:[{label:'gpt-5',usedPercent:20,resetAt:null}]}}]}],
  blocks:{schedules:[{pool:'private-pool-reference',state:'closed',reason:'blackout',label:'private-schedule',retryAfterSeconds:60,reserves:[],budget:null}],
    modelCaps:[{pool:'private-pool-reference',model:'gpt-5',unit:'requests',window:'hourly',cap:20,consumed:null,reached:null}]}};

function operation(approve:boolean,active=()=>true){
  const events:string[]=[],reports:OperationReport[]=[];
  const op={current:active,hasSecret:(value:string)=>value.includes('test-secret'),safe:(value:unknown)=>String(value),
    notify:()=>{},input:async()=> 'codex',confirm:async(_title:string,description:string,count:number)=>{
      assert.match(description,/codex.*key/i);assert.match(description,/billable inference/i);assert.equal(count,1);events.push('confirm');return approve;
    },request:async(path:string,options?:{method?:string})=>{
      events.push(`${options?.method??'GET'} ${path}`);return fixture;
    },report:async(report:OperationReport)=>{reports.push(report);},
  } as unknown as Operation;
  return {op,events,reports};
}

test('quota pools require consent and read exactly one provider',async()=>{
  const command=quotaCommands[0];
  const denied=operation(false);
  await command.run(denied.op,'codex');
  assert.deepEqual(denied.events,['confirm']);
  const approved=operation(true);
  await command.run(approved.op,'');
  assert.deepEqual(approved.events,['confirm','GET me/quota/codex']);
  let checks=0;
  const changed=operation(true,()=>++checks===1);
  await command.run(changed.op,'codex');
  assert.deepEqual(changed.events,['confirm']);
  for(const input of ['codex/anthropic','../codex','codex%2f','codex anthropic','test-secret']){
    const invalid=operation(true);
    await command.run(invalid.op,input);
    assert.deepEqual(invalid.events,[]);
  }
});

test('pool report shows fair share and model limits without exposing administrative labels or ids',async()=>{
  const {op,reports}=operation(true);
  await quotaCommands[0].run(op,'codex');
  const text=JSON.stringify(reports[0]);
  assert.match(text,/fair share/i);assert.match(text,/4 requests/);assert.match(text,/borrow.*3 requests/i);
  assert.match(text,/blackout/i);assert.match(text,/60 s/);
  assert.match(text,/hourly.*gpt-5/i);assert.match(text,/20 requests/);assert.match(text,/Unknown/);
  assert.match(text,/model window.*gpt-5/i);assert.match(text,/20%/);
  assert.match(text,/2026-12-31/);
  assert.doesNotMatch(text,/private-/);
});
