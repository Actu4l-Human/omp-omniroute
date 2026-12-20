import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import type {ExtensionAPI,ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import type {Operation,OperationReport} from '../src/operations.ts';
import type {RequestRecord} from '../src/telemetry.ts';
import {createReceipts,receiptArtifact} from '../src/receipts.ts';

function fixture(cwd:string){
  const events=new Map<string,(...args:unknown[])=>void>();
  const pi={on:(name:string,fn:(...args:unknown[])=>void)=>events.set(name,fn)} as unknown as ExtensionAPI;
  const receipts=createReceipts(pi), lifetime=new AbortController(), owner='authority-a';
  const reports:OperationReport[]=[],pasted:string[]=[];
  let draft='',live=true,approve=async()=>true;
  const ctx={cwd,hasUI:true,mode:'tui',isIdle:()=>true,ui:{supportsEditor:true,getEditorText:()=>draft,
    pasteToEditor:(value:string)=>pasted.push(value),select:async(_title:string,choices:string[])=>choices[0],
    confirm:()=>approve()}} as unknown as ExtensionContext;
  const op={ctx,receiptLifetime:lifetime.signal,activityScope:owner,signal:lifetime.signal,current:()=>live,
    hasSecret:(value:string)=>value.includes('private-owner'),
    report:async(report:OperationReport)=>reports.push(report),notify:()=>{}} as unknown as Operation & {receiptLifetime:AbortSignal};
  const scope={authority:owner,lifetime:lifetime.signal,current:op.current,isPrivate:op.hasSecret};
  return {receipts,lifetime,events,op,scope,reports,pasted,changeDraft:(value:string)=>{draft=value;},
    approve:(fn:()=>Promise<boolean>)=>{approve=fn;},retire:()=>{live=false;}};
}

test('only reported costs and safe bounded route facts survive into scoped receipts',async()=>{
  const h=fixture(tmpdir());
  h.receipts.recordChat(h.scope,{requestedModel:'cx/gpt',servedModel:'cx/private-owner',responseModel:'https://host/secret',
    cost:{source:'estimated',usd:1234},fallbackAttempts:2,accountFallbacks:1,outcome:'stop',requestId:'raw-private-request'} as RequestRecord);
  h.receipts.record(h.op,{operation:'video',reportedUsd:0,route:{transport:'fal',ompFallback:true}});
  await h.receipts.command.run({...h.op,ctx:{...h.op.ctx,hasUI:false}},'');
  const rows=JSON.stringify(h.reports);
  assert.match(rows,/unknown/i);assert.match(rows,/reported.*\$0/i);assert.match(rows,/Gateway fallback attempts: 2/);
  assert.match(rows,/OMP fallback/);assert.match(rows,/cx\/gpt/);
  assert.doesNotMatch(rows,/1234|private-owner|https|raw-private-request/);
  h.reports.length=0;
  await h.receipts.command.run({...h.op,activityScope:'authority-b',ctx:{...h.op.ctx,hasUI:false}},'');
  const otherController=fixture(tmpdir());
  await otherController.receipts.command.run({...h.op,ctx:{...h.op.ctx,hasUI:false}},'');
  assert.deepEqual(h.reports.map(report=>report.rows),[[],[]]);
  const rotated={...h.op,ctx:{...h.op.ctx,hasUI:false,modelRegistry:{authStorage:{credentials:{generation:2}}} as unknown as ExtensionContext['modelRegistry']}};
  await h.receipts.command.run(rotated,'');
  assert.deepEqual(h.reports.at(-1)?.rows,[]);
  h.lifetime.abort();h.reports.length=0;
  await h.receipts.command.run({...h.op,ctx:{...h.op.ctx,hasUI:false}},'');
  assert.ok(!JSON.stringify(h.reports).includes('cx/gpt'));
});

test('chat receipt explains body echoes, route provenance, token confidence and known subtotals without treating replay as a charge',async()=>{
  const h=fixture(tmpdir());
  const base={requestedModel:'combo',responseModel:'combo',upstreamProvider:'body-label',providerSource:'response',outcome:'stop',promptCompacted:true,
    reportedUsd:.001,cost:{source:'reported',usd:.001},tokens:{input:12,output:10,cacheRead:0,cacheWrite:99},
    tokenSources:{input:'reported',output:'estimated',cacheRead:'reported',cacheWrite:'unknown'},
    discardedAttempts:{count:2,reasons:{},tokens:8,reportedUsd:.004,unpriced:1}} as const;
  h.receipts.recordChat(h.scope,{...base,idempotentReplay:true} as RequestRecord);
  h.receipts.recordChat(h.scope,base as RequestRecord);
  await h.receipts.command.run({...h.op,ctx:{...h.op.ctx,hasUI:false}},'');
  const [live,replay]=h.reports[0].rows;
  const detail=live.details!.join(' ');
  assert.match(detail,/Gateway did not report a route.*repeated the requested alias/i);
  assert.match(detail,/Prompt compacted:.*trimmed or omitted/i);
  assert.match(replay.details!.join(' '),/Replayed prompt compaction:/i);
  assert.match(detail,/response provider.*body-label/i);
  assert.doesNotMatch(detail,/Reported serving model: combo|99/);
  assert.match(detail,/12 input reported.*10 output estimated.*cache read 0 reported.*writes unknown/i);
  assert.match(detail,/reply \$0\.001.*other observed attempts \$0\.004.*known subtotal \$0\.005.*1 amount missing/i);
  assert.match(replay.cells[2],/unknown/i);
  assert.match(replay.details!.join(' '),/idempotent replay.*not.*new/i);
  assert.doesNotMatch(replay.details!.join(' '),/\$0\.001|reply \$0\b/);
});

test('only the exact retained receipt may receive a late fallback badge',async()=>{
  const h=fixture(tmpdir()),base={requestedModel:'fixture',outcome:'stop',cost:{source:'unknown'}} as RequestRecord;
  const a=h.receipts.recordChat(h.scope,{...base,reportedUsd:.001,hostFallback:{}});
  const b=h.receipts.recordChat(h.scope,{...base,reportedUsd:.002,hostFallback:{}});
  assert.equal(a?.(),true);
  await h.receipts.command.run({...h.op,ctx:{...h.op.ctx,hasUI:false}},'');
  const [second,first]=h.reports[0].rows;
  assert.doesNotMatch(second.details!.join(' '),/host-confirmed/i);
  assert.match(first.details!.join(' '),/host-confirmed/i);
  h.retire();assert.equal(b?.(),false);
  assert.doesNotMatch(second.details!.join(' '),/host-confirmed/i);
});

test('aborted attempts keep observed charges and failed delivery without receiving a fallback badge',async()=>{
  const h=fixture(tmpdir());
  const confirm=h.receipts.recordChat(h.scope,{requestedModel:'fixture',outcome:'aborted',cost:{source:'unknown'},providerCredits:2,
    discardedAttempts:{count:1,tokens:10,reasons:{},reportedUsd:.005}} as RequestRecord);
  assert.equal(confirm,undefined);
  await h.receipts.command.run({...h.op,ctx:{...h.op.ctx,hasUI:false}},'');
  const [receipt]=h.reports[0].rows;
  assert.deepEqual(receipt.cells,['Chat','Cancelled','Unknown']);
  assert.match(receipt.details!.join(' '),/Final attempt USD unknown.*known subtotal \$0\.005.*1 amount missing.*2 \(not USD\)/i);
});

test('only verified semantic cache hits show zero incremental cost, not replayed charges or savings',async()=>{
  const h=fixture(tmpdir());
  const base={requestedModel:'openai/example',outcome:'stop',gatewayCostHeaderUsd:0,cost:{source:'unknown'}} as RequestRecord;
  h.receipts.recordChat(h.scope,base);
  h.receipts.recordChat(h.scope,{...base,cacheHit:true});
  h.receipts.recordChat(h.scope,{...base,cacheHit:true,reportedUsd:0,reportedCostSource:'cache-hit',
    servedModel:'vendor/fixture',upstreamProvider:'vendor',providerSource:'header',
    discardedAttempts:{count:1,reasons:{},tokens:4,reportedUsd:.001},
    cost:{source:'reported',usd:0},estimatedUsd:13,costSavedUsd:42,gatewayTokenHeaders:{input:28,output:2}});
  await h.receipts.command.run({...h.op,ctx:{...h.op.ctx,hasUI:false}},'');
  const rows=h.reports[0].rows;
  assert.deepEqual(rows.map(row=>row.cells[2]),['Cache hit · $0','Unknown','Unknown']);
  assert.match(rows[0].details!.join(' '),/not a new upstream call.*Cached gateway model.*vendor\/fixture.*Cached gateway provider.*vendor/i);
  assert.match(rows[0].details!.join(' '),/Reply \$0.*other observed attempts \$0\.001.*observed \$0\.001.*incremental.*replay/i);
  assert.match(rows[0].details!.join(' '),/input hint: 28.*output hint: 2/i);
  assert.match(rows[1].details!.join(' '),/cost hint.*unpriced/i);
  assert.doesNotMatch(JSON.stringify(rows),/13|42/);
});

test('approved inert text insertion fails closed on cancel, focus changes, draft edits and changed bytes',async()=>{
  const cwd=await mkdtemp(join(tmpdir(),'omniroute-receipt-'));
  try {
    const file=join(cwd,'result.txt'),original='A generated opening paragraph.';
    await writeFile(file,original);
    const h=fixture(cwd);
    h.receipts.record(h.op,{operation:'ocr',artifact:receiptArtifact('result.txt',original)});
    h.approve(async()=>false);
    await h.receipts.command.run(h.op,'');
    h.approve(async()=>{h.events.get('agent_view_changed')?.({agentId:'child'});h.events.get('agent_view_changed')?.({});return true;});
    await h.receipts.command.run(h.op,'');
    h.approve(async()=>{h.changeDraft('new draft');return true;});
    await h.receipts.command.run(h.op,'');
    h.changeDraft('');
    h.approve(async()=>{await writeFile(file,'replacement');return true;});
    await h.receipts.command.run(h.op,'');
    assert.deepEqual(h.pasted,[]);
    await writeFile(file,original);
    h.approve(async()=>true);
    await h.receipts.command.run(h.op,'');
    assert.deepEqual(h.pasted,[`Generated artifact text (review before sending):\n${original}`]);
  } finally {await rm(cwd,{force:true,recursive:true});}
});

test('secret-like or active text is never previewed or inserted',async()=>{
  const cwd=await mkdtemp(join(tmpdir(),'omniroute-private-receipt-'));
  try {
    const h=fixture(cwd);
    for(const text of ['! echo terminal escape','A note with @/etc/passwd','Private owner private-owner','https://example.invalid/payload','\u202ehidden']){
      await writeFile(join(cwd,'result.txt'),text);
      h.receipts.record(h.op,{operation:'ocr',artifact:receiptArtifact('result.txt',text)});
      await h.receipts.command.run(h.op,'');
    }
    assert.deepEqual(h.pasted,[]);
    assert.doesNotMatch(JSON.stringify(h.reports),/hidden|invalid\/payload|private-owner|passwd|terminal escape/);
    assert.equal(receiptArtifact('../secret.txt','text'),undefined);
  } finally {await rm(cwd,{force:true,recursive:true});}
});
