import assert from 'node:assert/strict';
import {test} from 'node:test';
import {GatewayError,type GatewayErrorCode} from '../src/gateway.ts';
import type {Operation,OperationReport} from '../src/operations.ts';
import {quotaCommands} from '../src/usage-pools.ts';

const fixture={provider:'codex',generatedAt:'2026-12-17T08:00:00Z',expiresAt:'2026-12-31T00:00:00Z',
  pools:[{ref:'private-pool-reference',name:'private-pool-label',borrowMode:'consent',policy:'soft',weight:5,lendingPercent:12,lendingActive:true,accountVisible:true,
    dimensions:[{window:'daily',unit:'requests',limit:50,yourShare:{fairShare:10,remaining:4,consumed:6,borrowAvailable:3,status:'ok'}}],
    accounts:[{slot:1,label:'private-account-label',dimensions:[],modelWindows:{status:'ok',windows:[{label:'gpt-5',usedPercent:20,resetAt:null}]}}]}],
  blocks:{schedules:[{pool:'private-pool-reference',state:'closed',reason:'blackout',label:'private-schedule',retryAfterSeconds:60,reserves:[],budget:null}],
    modelCaps:[{pool:'private-pool-reference',model:'gpt-5',unit:'requests',window:'hourly',cap:20,consumed:null,reached:null}]}};

const ref='qpr_0123456789abcdef0123456789abcdef';
const restrictedRef='qpr_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const lendingUntil=4070908800000;
const deadline='2099-01-01T00:00:00Z';
const lend=`lend codex ${ref}`;
const withdraw=`withdraw codex ${ref}`;
const lendUsage='Usage: /omniroute usage pools lend <provider> <pool-reference> <percent 1-100> [--until <ISO-8601 date-time with zone>]';
const withdrawUsage='Usage: /omniroute usage pools withdraw <provider> <pool-reference>';
const gateWarning='Change quota lending from the idle main OMP terminal outside plan mode. No request sent.';
const command=quotaCommands[0];
const pool=(overrides:Record<string,unknown>={})=>({...fixture.pools[0],ref,...overrides});

function operation(approve:boolean,{active=()=>true,mode='tui',plan=()=>false,onConfirm,beforeDispatch,respond=()=>fixture}: {
  active?:()=>boolean;mode?:'tui'|'print';plan?:()=>boolean;onConfirm?:()=>void;beforeDispatch?:()=>void;respond?:()=>unknown;
}={}){
  const events:string[]=[],reports:OperationReport[]=[],requests:Array<{method:string;body:unknown}>=[];
  const approvals:Array<{title:string;description:string;count:number|undefined}>=[],notices:Array<{message:string;level:unknown}>=[];
  const op={ctx:{hasUI:true,mode,agent:{kind:'main'},isIdle:()=>true,ui:{confirm:()=>{throw new Error('Use Operation.confirm');}},
      sessionModes:{getState:()=>({plan:{status:plan()?'active':'inactive'}})}},
    config:{baseUrl:'https://gateway.example.test/team/v1'},signal:new AbortController().signal,
    current:active,hasSecret:(value:string)=>value.includes('test-secret')||value.includes(restrictedRef),safe:(value:unknown)=>String(value),
    notify:(message:string,level:unknown)=>{notices.push({message,level});},input:async()=> 'codex',
    confirm:async(title:string,description:string,count?:number)=>{
      events.push('confirm');approvals.push({title,description,count});onConfirm?.();return approve;
    },request:async(path:string,options?:{method?:string;body?:unknown},ready?:()=>boolean)=>{
      beforeDispatch?.();
      if(ready && !ready())throw new GatewayError('The operation changed before dispatch. No gateway request was sent for this step.','config');
      const method=options?.method??'GET';
      events.push(`${method} ${path}`);requests.push({method,body:options?.body});return respond();
    },report:async(report:OperationReport)=>{reports.push(report);},
  } as unknown as Operation;
  return {op,events,reports,requests,approvals,notices};
}

test('quota pools require consent and read exactly one provider',async()=>{
  const denied=operation(false);
  await command.run(denied.op,'codex');
  assert.deepEqual(denied.events,['confirm']);
  const approved=operation(true);
  await command.run(approved.op,'');
  assert.deepEqual(approved.events,['confirm','GET me/quota/codex']);
  assert.equal(approved.approvals[0]?.count,1);
  assert.match(approved.approvals[0]?.description??'',/codex.*key.*billable inference/i);
  let checks=0;
  const changed=operation(true,{active:()=>++checks===1});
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
  await command.run(op,'codex');
  const text=JSON.stringify(reports[0]);
  assert.match(text,/fair share/i);assert.match(text,/4 requests/);assert.match(text,/borrow.*3 requests/i);
  assert.match(text,/blackout/i);assert.match(text,/60 s/);
  assert.match(text,/hourly.*gpt-5/i);assert.match(text,/20 requests/);assert.match(text,/Unknown/);
  assert.match(text,/model window.*gpt-5/i);assert.match(text,/20%/);
  assert.match(text,/2026-12-31/);
  assert.doesNotMatch(text,/private-/);
});

test('read-only quota reports show well-formed references for consent pools only',async()=>{
  const saturationRef='qpr_cccccccccccccccccccccccccccccccc';
  const h=operation(true,{respond:()=>({...fixture,pools:[pool(),pool({ref:saturationRef,borrowMode:'saturation'}),fixture.pools[0]]})});
  await command.run(h.op,'codex');
  assert.deepEqual(h.events,['confirm','GET me/quota/codex']);
  const report=h.reports[0];
  const references=report.rows.filter(row=>row.cells[1]==='Policy').flatMap(row=>row.details??[]).filter(line=>line.startsWith('Reference:'));
  assert.deepEqual(references,[`Reference: ${ref}`]);
  assert.match(report.notes?.join('\n')??'',/Read-only snapshot.*Lending is not changed/);
  assert.match(report.notes?.join('\n')??'',/Consent pools show a Reference.*\/omniroute usage pools lend.*withdraw/);
  assert.doesNotMatch(JSON.stringify(report),new RegExp(`${saturationRef}|private-`));
});

test('lending records only the confirmed percentage and deadline and verifies the echoed pool',async()=>{
  const h=operation(true,{respond:()=>({...fixture,pools:[pool({lendingPercent:25,lendingUntil})]})});
  await command.run(h.op,`${lend} 25 --until ${deadline}`);
  assert.deepEqual(h.events,['confirm','PATCH me/quota/codex']);
  assert.deepEqual(h.requests,[{method:'PATCH',body:{pool:ref,lendingPercent:25,lendingUntil:4070908800000}}]);
  assert.equal(h.approvals[0]?.title,'Change omniroute quota lending?');
  assert.equal(h.approvals[0]?.count,1);
  for(const detail of [/gateway\.example\.test/,/codex/,/qpr_0123/,/25%/,/2099-01-01T00:00:00\.000Z/,/saved and audited/,/billable inference/]){
    assert.match(h.approvals[0]?.description??'',detail);
  }
  const report=h.reports[0];
  assert.equal(report.title,'omniroute quota pools · codex · lending updated');
  assert.equal(report.notes?.[0],'Lending confirmed by the gateway for Pool 1: 25% until 2099-01-01T00:00:00.000Z.');
  assert.ok(report.notes?.includes('Snapshot returned with your lending change.'));
  assert.doesNotMatch(report.notes?.join('\n')??'',/Read-only snapshot/);
  assert.deepEqual(h.notices,[]);
});

test('indefinite consent and withdrawal omit the deadline rather than inventing one',async()=>{
  const indefinite=operation(true,{respond:()=>({...fixture,pools:[pool({lendingPercent:10})]})});
  await command.run(indefinite.op,`${lend} 10`);
  assert.deepEqual(indefinite.events,['confirm','PATCH me/quota/codex']);
  assert.deepEqual(indefinite.requests,[{method:'PATCH',body:{pool:ref,lendingPercent:10}}]);
  assert.match(indefinite.approvals[0]?.description??'',/no end time \(it stays until you withdraw it\)/);
  assert.equal(indefinite.reports[0]?.notes?.[0],'Lending confirmed by the gateway for Pool 1: 10%.');

  const withdrawn=operation(true,{respond:()=>({...fixture,pools:[pool({borrowMode:'saturation',lendingPercent:0,lendingUntil:null})]})});
  await command.run(withdrawn.op,withdraw);
  assert.deepEqual(withdrawn.events,['confirm','PATCH me/quota/codex']);
  assert.deepEqual(withdrawn.requests,[{method:'PATCH',body:{pool:ref,lendingPercent:0}}]);
  assert.equal(withdrawn.approvals[0]?.title,'Withdraw omniroute quota lending?');
  assert.equal(withdrawn.approvals[0]?.count,1);
  assert.match(withdrawn.approvals[0]?.description??'',/Withdraw.*0%.*billable inference/);
  assert.equal(withdrawn.reports[0]?.notes?.[0],'Lending withdrawn for Pool 1 (0%).');
});

test('invalid lending targets, percentages and deadline syntax never reach confirmation or dispatch',async()=>{
  const badLend=[
    ...['0','101','abc','12.5'].map(percent=>`${lend} ${percent}`),
    `lend codex Pool 1 25`,`lend codex ${ref.toUpperCase()} 25`,`lend codex qpr_0123 25`,
    `lend Codex/x ${ref} 25`,`lend test-secret ${ref} 25`,`lend codex test-secret 25`,`lend codex ${restrictedRef} 25`,
    ...['2099-01-01','2099-01-01T00:00:00','2099-02-30T00:00:00Z'].map(value=>`${lend} 25 --until ${value}`),
    `${lend} 25 --until ${deadline} --until ${deadline}`,`${lend} 25 extra`,`${lend} 25 --until`,lend,
  ];
  const cases=[...badLend.map(input=>[input,lendUsage]),[`${withdraw} --until ${deadline}`,withdrawUsage],
    [`${lend} 25 --until 2000-01-01T00:00:00Z`,'The lending deadline must be a future time. No request sent.']];
  for(const [input,message] of cases){
    const h=operation(true);
    await command.run(h.op,input);
    assert.deepEqual(h.events,[],input);
    assert.deepEqual(h.notices,[{message,level:'warning'}],input);
    assert.deepEqual(h.reports,[],input);
  }
});

test('a deadline that passes while awaiting consent prevents dispatch',async t=>{
  t.mock.timers.enable({apis:['Date'],now:lendingUntil-1});
  const h=operation(true,{onConfirm:()=>t.mock.timers.tick(1)});
  await command.run(h.op,`${lend} 25 --until=${deadline}`);
  assert.deepEqual(h.events,['confirm']);
  assert.deepEqual(h.notices,[{message:'The lending deadline passed while waiting for confirmation. No request sent.',level:'warning'}]);
  assert.deepEqual(h.reports,[]);
});

test('declined consent or a changed credential never sends a lending mutation',async()=>{
  const declined=operation(false);
  await command.run(declined.op,withdraw);
  assert.deepEqual(declined.events,['confirm']);
  assert.deepEqual(declined.reports,[]);

  let current=true;
  const changed=operation(true,{active:()=>current,onConfirm:()=>{current=false;}});
  await command.run(changed.op,`${lend} 25`);
  assert.deepEqual(changed.events,['confirm']);
  assert.deepEqual(changed.reports,[]);

  current=true;
  const settled=operation(true,{active:()=>current,respond:()=>{current=false;return fixture;}});
  await command.run(settled.op,withdraw);
  assert.deepEqual(settled.events,['confirm','PATCH me/quota/codex']);
  assert.deepEqual(settled.reports,[]);
  assert.deepEqual(settled.notices,[]);
});

test('quota mutations require a TUI outside plan mode at approval and dispatch',async()=>{
  const nonTui=operation(true,{mode:'print'});
  await command.run(nonTui.op,withdraw);
  assert.deepEqual(nonTui.events,[]);
  assert.deepEqual(nonTui.notices,[{message:gateWarning,level:'warning'}]);

  const activePlan=operation(true,{plan:()=>true});
  await command.run(activePlan.op,`${lend} 25`);
  assert.deepEqual(activePlan.events,[]);
  assert.deepEqual(activePlan.notices,[{message:gateWarning,level:'warning'}]);

  for(const transition of ['onConfirm','beforeDispatch'] as const){
    let planning=false;
    const h=operation(true,{plan:()=>planning,[transition]:()=>{planning=true;}});
    await command.run(h.op,withdraw);
    assert.deepEqual(h.events,['confirm'],transition);
    assert.deepEqual(h.notices,[{message:gateWarning,level:'warning'}],transition);
    assert.deepEqual(h.reports,[],transition);
  }
});

test('a mismatched or missing pool echo does not claim the lending change was verified',async()=>{
  for(const [pools,note] of [
    [[pool({lendingPercent:5})],'The gateway answered, but the pool does not show the requested lending (shows 5%). Check it with /omniroute usage pools codex.'],
    [[pool({lendingPercent:25,lendingUntil:lendingUntil+1000})],'The gateway answered, but the pool does not show the requested lending (shows 25%). Check it with /omniroute usage pools codex.'],
    [[pool({ref:'qpr_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',lendingPercent:25,lendingUntil})],'The gateway did not return that pool. Check it with /omniroute usage pools codex.'],
  ] as const){
    const h=operation(true,{respond:()=>({...fixture,pools})});
    await command.run(h.op,`${lend} 25 --until ${deadline}`);
    assert.deepEqual(h.events,['confirm','PATCH me/quota/codex']);
    assert.equal(h.reports[0]?.notes?.[0],note);
    assert.doesNotMatch(h.reports[0]?.notes?.join('\n')??'',/Lending confirmed/);
  }
});

test('gateway refusals and uncertain lending outcomes are mapped without private text or replay',async()=>{
  const privateText='private-gateway-detail';
  const uncertain=(code:GatewayErrorCode):[GatewayError,string]=>[new GatewayError(privateText,code),
    `omniroute lending change outcome unknown (${code}). Read /omniroute usage pools codex to check before retrying.`];
  const cases:Array<[GatewayError,string,string?]>=[
    [new GatewayError(privateText,'http',401),'omniroute lending change refused (HTTP 401): the gateway did not accept this key.'],
    [new GatewayError(privateText,'http',403),'omniroute lending change refused (HTTP 403): this key lacks the self:usage scope, or the pool is not in consent mode (lending is not enabled for it).'],
    [new GatewayError(privateText,'http',403),'omniroute lending withdrawal refused (HTTP 403): this key lacks the self:usage scope.',withdraw],
    [new GatewayError(privateText,'http',404),'omniroute lending change refused (HTTP 404): this gateway has no quota self-service (QUOTA_SELF_PANEL), or that pool reference is not one of your pools for this provider. Read the pools again with /omniroute usage pools codex and copy the Reference.'],
    [new GatewayError(privateText,'http',400),'omniroute lending change rejected (HTTP 400): check the percentage (0-100), the pool reference and that the deadline is a future time; the gateway clock may differ from this machine.'],
    [new GatewayError(privateText,'http',429,undefined,undefined,42),'Too many lending changes for this key (HTTP 429; the gateway allows 20 per minute). Try again in 42 s.'],
    [new GatewayError(privateText,'http',429),'Too many lending changes for this key (HTTP 429; the gateway allows 20 per minute). Try again in a minute.'],
    [new GatewayError(privateText,'http',500),'omniroute lending change failed on the gateway (HTTP 500). The change may or may not have been applied; read /omniroute usage pools codex before retrying.'],
    ...(['timeout','network','too-large','invalid-json','too-deep'] as const).map(uncertain),
  ];
  for(const [error,message,input=`${lend} 25`] of cases){
    const h=operation(true,{respond:()=>{throw error;}});
    await assert.rejects(command.run(h.op,input),{message});
    assert.deepEqual(h.events,['confirm','PATCH me/quota/codex'],message);
    assert.deepEqual(h.reports,[],message);
  }
});

test('configuration and cancellation failures retain their existing operation handling',async()=>{
  for(const error of [new GatewayError('Approval expired. No request sent.','config'),new GatewayError('Credential changed. Reopen the command.','cancelled')]){
    const h=operation(true,{beforeDispatch:()=>{throw error;}});
    await assert.rejects(command.run(h.op,withdraw),actual=>actual===error);
    assert.deepEqual(h.events,['confirm']);
    assert.deepEqual(h.reports,[]);
  }
});

test('quota lending completion suggests verbs, not providers or pool references after a verb',()=>{
  assert.deepEqual(command.complete?.('l'),['lend']);
  assert.deepEqual(command.complete?.('w'),['withdraw']);
  assert.deepEqual(command.complete?.('lend codex '),[]);
});

test('quota pools display availableModels and anonymized peer members safely',async()=>{
  const h=operation(true,{respond:()=>({
    ...fixture,
    availableModels:['cx/gpt-6.2-sol','cx/test-secret-model'],
    pools:[pool({
      availableModels:['cx/gpt-6-luna'],
      members:[{slot:1,consumed:12.5,isYou:true},{slot:2,consumed:40,isYou:false},{slot:'test-secret',consumed:5,isYou:false}],
      dimensions:[{window:'daily',unit:'usd',limit:100,yourShare:{fairShare:50,remaining:37.5,consumed:12.5,status:'ok'},
        members:[{slot:'#1',consumed:12.5,isYou:true},{slot:'#2',consumed:20,isYou:false}]}],
    })],
  })});
  await command.run(h.op,'codex');
  assert.equal(h.reports.length,1);
  const serialized=JSON.stringify(h.reports[0]);
  assert.match(serialized,/cx\/gpt-6\.2-sol/);
  assert.match(serialized,/cx\/gpt-6-luna/);
  assert.match(serialized,/Peer #1 \(you\): \$12\.5/);
  assert.match(serialized,/Peer #2: \$20/);
  assert.doesNotMatch(serialized,/test-secret/);
});
