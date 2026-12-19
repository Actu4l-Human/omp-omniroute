import test from 'node:test';
import assert from 'node:assert/strict';
import type {ExtensionAPI,ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import {Activity} from '../src/activity.ts';
import {readConfig} from '../src/catalog.ts';
import {RequestHistory} from '../src/history.ts';
import type {Registration} from '../src/registration.ts';
import type {UsageInsights} from '../src/usage-insights.ts';
import {credentialDigest} from '../src/redaction.ts';
import type {RequestRecord} from '../src/telemetry.ts';

const endpoint='https://example.invalid/prefix/v1',key='fixture-memory-owner',id='private-session-01';
const tag=credentialDigest(key,endpoint,'jobs:id:resp_private123');
type Entry={type:string;customType:string;data:unknown};
function open(branch:Entry[],session=id,baseUrl=endpoint){
  const config=readConfig({OMNIROUTE_BASE_URL:baseUrl,OMNIROUTE_SESSION_RECOVERY:'true',OMNIROUTE_BUDGET_GUARD:'block',OMNIROUTE_SESSION_BUDGET_USD:'0.03'});
  let n=0;
  const ctx={sessionManager:{getSessionId:()=>session,getBranch:()=>branch,get branchNavigationRevision(){return n;}},agent:{kind:'main'},
    hasUI:true,mode:'tui',ui:{notify(){}}} as unknown as ExtensionContext;
  const pi={appendEntry(customType:string,data:unknown){branch.push(structuredClone({type:'custom',customType,data}));}} as unknown as ExtensionAPI;
  const inspection=new RequestHistory().bind(session,'main');
  const provider={state:{config},inspection,ownsSource:()=>true} as unknown as Registration;
  const activity=new Activity(provider,{} as UsageInsights,pi);
  activity.bind(ctx);
  return {activity,ctx,config,inspection,change(){n++;}};
}

test('delayed cancellation acknowledgements and stale polls never regress an observed terminal batch or saved output',()=>{
  const branch:Entry[]=[],a=open(branch);
  a.activity.checkpoint(key,'batch',tag,'completed');
  a.activity.checkpoint(key,'batch',tag,'cancelling');
  assert.equal(open(branch).activity.recover(key)?.hints[0].status,'completed');
  a.activity.checkpoint(key,'batch',tag,'saved');
  a.activity.checkpoint(key,'batch',tag,'in_progress');
  assert.equal(open(branch).activity.recover(key)?.hints[0].status,'saved');
});

test('resume restores observed spend once and identifies unresolved jobs without storing their remote ID or a wire credential',()=>{
  const branch:Entry[]=[],a=open(branch);
  a.activity.operationCost(a.inspection,key,.03);
  a.activity.checkpoint(key,'response',tag,'in_progress');
  a.activity.saveLayout(key,'expanded');
  const b=open(branch);
  assert.match(b.activity.guard(b.ctx,key)??'',/budget reached/);
  assert.match(b.activity.guard(b.ctx,key)??'',/budget reached/);
  assert.equal(b.activity.totals(b.activity.scope(key))?.reportedUsd,.03);
  const recovered=b.activity.recover(key);
  assert.equal(recovered?.layout,'expanded');
  assert.equal(recovered?.hints[0].status,'in_progress');
  assert.doesNotMatch(JSON.stringify(branch),/resp_private123|private-session-01|fixture-memory-owner|example\.invalid/);
  b.activity.operationCost(b.inspection,key,.02);
  assert.equal(open(branch).activity.recover(key)?.reportedUsd,.05);
  assert.equal(open(branch,'fork').activity.recover(key)?.reportedUsd,undefined);
  assert.equal(open(branch,id,'https://other.invalid/v1').activity.recover(key)?.reportedUsd,undefined);
  assert.equal(open(branch).activity.recover('second-credential')?.reportedUsd,undefined);
  assert.equal(open([]).activity.recover(key)?.reportedUsd,undefined);
  const tampered=[{...branch.at(-1)!,data:{...branch.at(-1)!.data as object,body:'{"reportedUsd":9000}'}}];
  assert.equal(open(tampered).activity.recover(key)?.reportedUsd,undefined);
});

test('checkpoints coalesce repeated statuses, ignore foreign data and refuse writes after tree navigation, retirement, or privacy changes',()=>{
  const branch:Entry[]=[],a=open(branch);
  a.activity.checkpoint(key,'response',tag,'queued');
  a.activity.checkpoint(key,'response',tag,'queued');
  a.activity.checkpoint(key,'response',tag,'malicious raw reply');
  a.activity.checkpoint(key,'response','resp_raw','failed');
  assert.equal(branch.length,1);
  for(const status of ['in_progress','completed'])a.activity.checkpoint(key,'response',tag,status);
  const current=open(branch).activity.recover(key)!;
  assert.deepEqual(current.hints.map(x=>x.status),['completed']);
  const before=branch.length;
  a.change();a.activity.operationCost(a.inspection,key,2);
  for(const controls of [{noLog:true},{inspectRequests:false},{sessionRecovery:false}]){
    const b=open(branch);Object.assign(b.config,controls);b.activity.checkpoint(key,'batch',tag,'failed');
    assert.equal(b.activity.recover(key),undefined);
  }
  const c=open(branch);c.inspection.detach();c.activity.saveLayout(key,'standard');
  assert.equal(branch.length,before);
});

test('new checkpoints restore the known subtotal and count all missing attempt prices without restoring wire totals',()=>{
  const branch:Entry[]=[],a=open(branch);
  const row={requestedModel:'fixture',cost:{source:'reported',usd:.001},reportedUsd:.001,outcome:'stop',elapsedMs:3,
    discardedAttempts:{count:2,reasons:{},tokens:8}} as RequestRecord;
  a.activity.observe(a.inspection,row,key,id);
  const b=open(branch),restored=b.activity.recover(key);
  assert.deepEqual([restored?.requests,restored?.reportedUsd,restored?.unpriced],[1,.001,2]);
  assert.equal(restored?.wires.size,0);
});
