import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import test from 'node:test';
import {setImmediate} from 'node:timers/promises';
import {batchCommands} from '../src/batches.ts';
import {MonitorManager} from '../src/background.ts';
import type {Registration} from '../src/registration.ts';
import {mapCatalog,readConfig} from '../src/catalog.ts';
import {GatewayError} from '../src/gateway.ts';
import type {Operation,OperationReport} from '../src/operations.ts';
import type {ResultCardDetails} from '../src/result-cards.ts';

const file='file-0123456789abcdef01234567';
const output='file-123456789abcdef012345678';
const errorOutput='file-23456789abcdef0123456789';
const batch='batch_0123456789abcdef01234567';
const foreign='batch_123456789abcdef012345678';
const model='vendor/chat';
const endpoint='/v1/chat/completions';
const secret='fixture-key-never-show';
const config=readConfig({OMNIROUTE_BASE_URL:'https://router.example.com/v1',OMNIROUTE_BATCHES:'true'});
const catalog=mapCatalog({data:[{id:model,type:'chat'},{id:'vendor/embedding',type:'embedding'},
  {id:'openai/omni-moderation-latest',type:'moderation'},{id:'vendor/video',type:'video'}]},config);
const row=(extra:Record<string,unknown>={})=>JSON.stringify({custom_id:'request-1',method:'POST',url:endpoint,body:{model,messages:[{role:'user',content:'private prompt text'}]},...extra});
const state=(overrides:Record<string,unknown>={})=>({object:'batch',id:batch,endpoint,input_file_id:file,status:'validating',completion_window:'24h',output_file_id:null,error_file_id:null,request_counts:{total:0,completed:0,failed:0},...overrides});
const upload={object:'file',id:file,purpose:'batch',filename:'test.jsonl',bytes:Buffer.byteLength(row())};

type Request=Operation['request'];
function fixtures(options:{content?:string; request?:Request; approve?:boolean|((title:string)=>boolean); catalogCurrent?:()=>boolean;
  choose?:(choices:readonly string[],step:number)=>string|undefined; input?:Operation['input']; keyEcho?:string;
  beforeUpdate?:()=>void|Promise<void>; cards?:boolean}={}){
  let current=true,interactive=!!options.choose,idle=true,plan=false,owner='first-credential',receipts:unknown;
  let receiptReads=0,receiptWrites=0;
  const controller=new AbortController();
  const calls:Parameters<Request>[]=[];
  const approvals:Parameters<Operation['confirm']>[]=[];
  const notices:string[]=[];
  const noticeLevels:Parameters<Operation['notify']>[1][]=[];
  const reports:OperationReport[]=[];
  const cards:ResultCardDetails[]=[],cardDenials:(readonly string[])[]=[];
  const saves:[string,Uint8Array|string][]=[];
  const reads:string[]=[],outputChecks:string[]=[];
  const checkpoints:Parameters<NonNullable<Operation['checkpoint']>>[]=[];
  const terminalEvidence=new Map<string,Parameters<NonNullable<Operation['observeTerminal']>>[1]>(),charges:unknown[]=[];
  let approvedUntil=0;
  const menus:(readonly string[])[]=[];
  const existing=new Set<string>();
  const op={catalog,config,ctx:{hasUI:true,mode:'tui',agent:{kind:'main'},ui:{confirm:async()=>true},
    isIdle:()=>idle,sessionModes:{getState:()=>({plan:{status:plan?'active':'inactive'}})}},signal:controller.signal,
    current:()=>current,get interactive(){return interactive;},
    catalogCurrent:options.catalogCurrent??(()=>true),
    async choose(_title:string,choices:readonly string[]){
      menus.push(choices);
      return options.choose?.(choices,menus.length-1);
    },
    input:options.input,
    hasSecret:(value:string)=>value.includes(secret)||!!options.keyEcho&&value.includes(options.keyEcho),
    hash:(value:string)=>createHash('sha256').update(owner+'\0'+value).digest('hex'),
    safe:(value:unknown,max=160)=>String(value).replaceAll(secret,'[redacted]').slice(0,max),
    store:{read:async()=>{receiptReads++;return receipts;},update:async(name:string,change:(prev:unknown)=>unknown)=>{
      assert.equal(name,'batches');await options.beforeUpdate?.();
      const next=change(receipts);
      if(next!==receipts){receiptWrites++;receipts=next;}
    }},
    notify:(message:string,level:Parameters<Operation['notify']>[1]='info')=>{notices.push(message);noticeLevels.push(level);},
    report:async(report:OperationReport)=>{reports.push(report);},
    read:async(name:string)=>{reads.push(name);return Buffer.from(options.content??row());},
    checkOutput:async(name:string)=>{outputChecks.push(name);if(existing.has(name))throw new Error('Output already exists');},
    checkpoint:(...parts:Parameters<NonNullable<Operation['checkpoint']>>)=>checkpoints.push(parts),
    observeTerminal:(target:string,evidence:Parameters<NonNullable<Operation['observeTerminal']>>[1])=>{
      if(!terminalEvidence.has(target))terminalEvidence.set(target,evidence);
    },
    recordCost:(payload:unknown)=>{charges.push(payload);},
    localApprovalCurrent:()=>Date.now()<approvedUntil,
    revalidate:async()=>{},
    save:async(name:string,bytes:Uint8Array|string)=>{saves.push([name,bytes]);},
    confirm:async(...args:Parameters<Operation['confirm']>)=>{
      approvals.push(args);
      const yes=typeof options.approve==='function'?options.approve(args[0]):options.approve??true;
      approvedUntil=yes?Date.now()+60_000:0;
      return yes;
    },
    request:async(...args:Parameters<Request>)=>{
      calls.push(args);
      if(options.request)return options.request(...args);
      switch(args[0]){
        case 'files': {
          const form=args[1]?.body;
          assert.ok(form instanceof FormData);
          const part=form.get('file');
          assert.ok(part && typeof part!=='string');
          return {...upload,filename:part.name,bytes:part.size};
        }
        case 'batches': case `batches/${batch}`: return state();
        default: assert.fail(`Unexpected request ${args[0]}`);
      }
    },
  } as unknown as Operation;
  if(options.cards)op.resultCard=async(details,privateValues=[])=>{
    cards.push(details);cardDenials.push(privateValues);return true;
  };
  return {op,run:(args:string)=>batchCommands[0].run(op,args),calls,approvals,reports,notices,noticeLevels,saves,reads,outputChecks,checkpoints,existing,menus,cards,cardDenials,
    receipts:()=>receipts,setReceipts:(value:unknown)=>{receipts=value;},get receiptReads(){return receiptReads;},get receiptWrites(){return receiptWrites;},
    terminalEvidence,charges,expireApproval:()=>{approvedUntil=0;},
    changeOwner:()=>{owner='second-credential';},invalidate:()=>{current=false;},abort:()=>controller.abort(),
    leaveIdleScope:()=>{interactive=false;},setBusy:()=>{idle=false;},activatePlan:()=>{plan=true;}};
}

function savedReceipt(op:Operation,id:string|null,inputFile=file,route=endpoint){
  return {id,file:inputFile,endpoint:route,proof:op.hash(JSON.stringify(['batch receipt',inputFile,route,id]))};
}

const selectBatch='Select a saved batch';
const submitBatch='Submit a batch';
const batchChoice=`${batch} · ${endpoint}`;

function inventoryPage<T extends {id:string}>(data:T[],fields:Record<string,unknown>={}){
  return {object:'list',data,first_id:data[0]?.id??null,last_id:data.at(-1)?.id??null,has_more:false,total_count:data.length,...fields};
}

function nativeWatch(op:Operation){
  type Run=(job:{jobId:string;signal:AbortSignal;isShutdown:()=>boolean;reportProgress:(text:string)=>Promise<void>})=>Promise<string>;
  let job:Run|undefined;
  const labels:string[]=[],progress:string[]=[];
  Object.assign(op,{config:{...config,backgroundJobs:true,monitorMode:'native'},
    resume:async(signal:AbortSignal,work:(fresh:Operation)=>Promise<unknown>)=>
      !signal.aborted && op.current()?work({...op,signal}):undefined,
    ctx:{...op.ctx,startAsyncJob(label:string,run:Run){labels.push(label);job=run;return 'batch-monitor';}}});
  return {labels,progress,start:()=>{
    assert.ok(job,'the approved watch should schedule an OMP monitor');
    return job({jobId:'batch-monitor',signal:op.signal,isShutdown:()=>false,reportProgress:async text=>{progress.push(text);}});
  }};
}

const requestMethods=(f:{calls:readonly Parameters<Request>[]})=>f.calls.map(([path,options])=>[path,options?.method??'GET']);
const recover=`recover ${file} ${endpoint}`;
const link=`link ${file} ${endpoint} ${batch}`;
const linkedGet=`batches/${batch}`;

function managedWatches(f:ReturnType<typeof fixtures>,mode:'silent'|'native'){
  type Job=Parameters<NonNullable<Operation['ctx']['startAsyncJob']>>[1];
  const context={sessionManager:{getSessionId:()=> 'test-session'},modelRegistry:{},cwd:'/workspace',
    agent:{kind:'main',id:'operator'},setTimeout,clearTimer:clearTimeout};
  const inspection={binding:Symbol(),diagnosticSignal:f.op.signal};
  const manager=new MonitorManager({inspection,state:{config},wireSessionId:()=>undefined,ownsSource:()=>true} as unknown as Registration);
  const started:string[]=[],stopped:string[]=[],delivery:string[]=[],jobs:Promise<unknown>[]=[];
  function attach(fixture:ReturnType<typeof fixtures>){
    const {op,notices}=fixture;
    Object.assign(op,{monitors:manager,config:{...config,backgroundJobs:true,monitorMode:mode},
      resume:async(signal:AbortSignal,work:(fresh:Operation)=>Promise<unknown>)=>
        !signal.aborted && op.current()?work({...op,signal}):undefined});
    const running=new Map<string,AbortController>();
    Object.assign(op.ctx,context,{ui:{...op.ctx.ui,setStatus:()=>{},notify:(text:string)=>notices.push(text)},
      startAsyncJob(_label:string,run:Job){
        const id=`watch-${started.length+1}`,controller=new AbortController();running.set(id,controller);started.push(id);
        jobs.push(Promise.resolve().then(()=>run({jobId:id,signal:controller.signal,reportProgress:async()=>{},
          isShutdown:()=>false} as Parameters<Job>[0])).then(result=>{if(!controller.signal.aborted)delivery.push(result);},
          (error:unknown)=>{if(!controller.signal.aborted)delivery.push(String(error));}));
        return id;
      },
      cancelAsyncJob(id:string){stopped.push(id);running.get(id)?.abort();return true;},
    });
  }
  attach(f);
  return {attach,started,stopped,delivery,jobs,rows(fixture=f){
    const {op}=fixture,scope=manager.capture(op.ctx,op.signal,op.hash('status-monitors'));
    assert.ok(scope);
    return manager.rows(scope).map(row=>row.cells);
  },close:()=>{manager.invalidate();}};
}

test('an uncertain create can be linked after review without uploading or submitting again',async()=>{
  let created=false;
  const f=fixtures({request:async(path,args)=>{
    if(path==='files')return upload;
    if(path==='batches' && args?.method==='POST'){created=true;throw new GatewayError(secret,'network');}
    if(path==='batches')return inventoryPage([state({status:'completed',metadata:{name:'private prompt text'}})]);
    if(path===linkedGet)return state({status:'completed',usage:{cost_in_usd_ticks:20_000_000,cost:99}});
    assert.fail(`Unexpected request ${path}`);
  },approve:title=>{
    if(title.startsWith('Link')){
      assert.ok(created);
      assert.deepEqual(f.receipts(),[savedReceipt(f.op,null)]);
      assert.equal(f.calls.filter(([path])=>path===linkedGet).length,1);
    }
    return true;
  }});
  await f.run('submit test.jsonl');
  await f.run(`${recover} --limit 2`);
  assert.deepEqual(f.receipts(),[savedReceipt(f.op,null)]);
  assert.deepEqual(f.reports.flatMap(report=>report.rows.map(row=>row.cells)),[[batch,'completed']]);
  assert.match(f.reports[0].notes!.join('\n'),/page.*unique|uniqueness/i);
  await f.run(link);
  assert.deepEqual(f.receipts(),[savedReceipt(f.op,batch)]);
  const review=f.approvals.at(-1)![1];
  for(const exact of [batch,file,endpoint,'completed'])assert.ok(review.includes(exact));
  assert.match(review,/local/i);
  assert.doesNotMatch(JSON.stringify([f.reports,f.notices,f.approvals,f.receipts()]),/private prompt text|fixture-key/);
  await f.run(`status ${batch}`);
  assert.deepEqual(requestMethods(f),[['files','POST'],['batches','POST'],['batches','GET'],[linkedGet,'GET'],[linkedGet,'GET'],[linkedGet,'GET']]);
  assert.deepEqual(f.calls[2][1]?.query,{limit:'2'});
  assert.deepEqual([...f.terminalEvidence.values()],[{operation:'batch',outcome:'completed',reportedUsd:0.002}]);
  assert.deepEqual(f.charges,[]);
});

 test('no-log recovery can link an expired batch without adding terminal history or spending',async()=>{
   const f=fixtures({request:async()=>state({status:'expired',usage:{cost:0.25},metadata:{name:'private prompt text'}})});
   Object.assign(f.op,{config:{...config,noLog:true}});
   f.setReceipts([savedReceipt(f.op,null)]);
   await f.run(link);
   assert.deepEqual(f.receipts(),[savedReceipt(f.op,batch)]);
   assert.deepEqual(requestMethods(f),[[linkedGet,'GET'],[linkedGet,'GET']]);
   assert.deepEqual([f.terminalEvidence.size,f.charges.length,f.checkpoints.length],[0,0,0]);
 });
 
test('explicit recovery scans only the requested page for exact matches and never silently links',async()=>{
  const cursor='batch_333333333333333333333333';
  for(const [scenario,page,expected] of [
    ['ambiguous',inventoryPage([state(),state({id:foreign,status:'failed'})]),[batch,foreign]],
    ['incomplete',inventoryPage([state()],{has_more:true,total_count:5}),[batch]],
    ['no match',inventoryPage([state({endpoint:'/v1/embeddings'}),state({id:foreign,input_file_id:output})]),[]],
    ['bad later row',inventoryPage([state(),state({id:foreign,input_file_id:undefined})]),[]],
    ['repeated cursor',inventoryPage([state({id:cursor})]),[]],
    ['missing rows',inventoryPage([state()],{total_count:2}),[]],
  ] as const){
    const f=fixtures({catalogCurrent:()=>false,request:async()=>page});
    const original=[savedReceipt(f.op,null)];f.setReceipts(original);
    Object.assign(f.op.ctx,{mode:'print',hasUI:false});
    const continuation=scenario!=='missing rows';
    await f.run(`${recover} --limit 3${continuation?` --after ${cursor}`:''}`);
    assert.deepEqual(requestMethods(f),[['batches','GET']],scenario);
    assert.deepEqual(f.calls[0][1]?.query,continuation?{limit:'3',after:cursor}:{limit:'3'},scenario);
    assert.deepEqual(f.reports.flatMap(report=>report.rows.map(row=>row.cells[0])),expected,scenario);
    assert.deepEqual([f.approvals,f.checkpoints,f.receiptWrites],[[],[],0],scenario);
    assert.equal(f.receipts(),original,scenario);
    const presented=JSON.stringify([f.reports,f.notices]);
    assert.match(presented,scenario==='ambiguous'?/Multiple.*exact batch ID/i:scenario==='incomplete'?/--after.*not.*uniqu/i:
      scenario==='no match'?/does not prove.*creation/i:/invalid|incomplete/i,scenario);
  }
});

test('recovery refuses non-owned, ambiguous local and unsafe selections before any gateway read',async()=>{
  const other=fixtures();other.changeOwner();
  for(const [verb,condition] of [[recover,'other key'],[link,'other endpoint'],[link,'duplicate pending'],[link,'already linked'],
    [`recover ${file} ${endpoint} --limit 101`,'too large'],[link,'no approval surface'],[recover,'tool'],[link,'plan']] as const){
    const f=fixtures();
    const mine=savedReceipt(f.op,null);
    f.setReceipts(condition==='other key'?[savedReceipt(other.op,null)]:condition==='other endpoint'?[savedReceipt(f.op,null,file,'/v1/embeddings')]:
      condition==='duplicate pending'?[mine,mine]:condition==='already linked'?[mine,savedReceipt(f.op,foreign)]:[mine]);
    if(condition==='no approval surface')Object.assign(f.op.ctx,{mode:'rpc'});
    if(condition==='plan')f.activatePlan();
    if(condition==='tool')Object.assign(f.op,{fromTool:true});
    await f.run(verb);
    assert.deepEqual([f.calls,f.approvals,f.reports,f.receiptWrites],[[],[],[],0],condition);
    assert.doesNotMatch(f.notices.join(' '),new RegExp(`${file}|${batch}`),condition);
  }
});

test('link requires current one-time consent and a matching detailed reread and receipt at commit',async()=>{
  for(const scenario of ['declined','removed at review','wrong initial ID','wrong file','wrong endpoint','state changed','missing','timeout',
    'malformed','key changed','credential removed','forced revalidation','expired in queue','replaced in queue','write failed','reuse'] as const){
    let detailReads=0;
    const f=fixtures({request:async path=>{
      assert.equal(path,linkedGet);
      if(++detailReads===1)return state({id:scenario==='wrong initial ID'?foreign:batch});
      if(scenario==='wrong file')return state({input_file_id:output});
      if(scenario==='wrong endpoint')return state({endpoint:'/v1/embeddings'});
      if(scenario==='state changed')return state({status:'completed'});
      if(scenario==='missing')throw new GatewayError(secret,'http',404);
      if(scenario==='timeout')throw new GatewayError(secret,'timeout');
      if(scenario==='malformed')return state({completion_window:null});
      if(scenario==='key changed')f.changeOwner();
      if(scenario==='credential removed')f.invalidate();
      return state();
    },approve:()=>{
      if(scenario==='removed at review')f.setReceipts([]);
      return scenario!=='declined';
    },beforeUpdate:()=>{
      if(scenario==='expired in queue')f.expireApproval();
      if(scenario==='replaced in queue')f.setReceipts([savedReceipt(f.op,foreign)]);
      if(scenario==='write failed')throw new Error(secret);
    }});
    f.setReceipts(scenario==='reuse'?[savedReceipt(f.op,null),savedReceipt(f.op,batch,output)]:[savedReceipt(f.op,null)]);
    if(scenario==='forced revalidation')f.op.revalidate=async options=>{
      if(options?.force)f.invalidate();
    };
    await f.run(link);
    const count=scenario==='reuse'?0:['declined','removed at review','wrong initial ID'].includes(scenario)?1:2;
    assert.deepEqual(requestMethods(f),Array.from({length:count},()=>[linkedGet,'GET']),scenario);
    assert.equal(f.receiptWrites,0,scenario);
    assert.deepEqual(f.checkpoints,[],scenario);
    assert.equal(f.terminalEvidence.size,0,scenario);
    assert.doesNotMatch(JSON.stringify(f.notices),/fixture-key|Batch .* linked/,scenario);
    if(scenario==='missing')assert.match(f.notices.join(' '),/not found/i);
    if(scenario==='timeout')assert.match(f.notices.join(' '),/not be confirmed|timed out/i);
    if(scenario==='write failed')assert.match(f.notices.join(' '),/could not be saved/i);
    if(scenario==='expired in queue')assert.match(f.notices.join(' '),/approval expired/i);
    if(scenario==='replaced in queue')assert.deepEqual(f.receipts(),[savedReceipt(f.op,foreign)]);
  }
});

test('the pending-upload menu performs no I/O until the operator explicitly requests a gateway page',async()=>{
  for(const name of [undefined,'Scan a gateway page']){
    const f=fixtures({choose:(choices,step)=>{
      assert.deepEqual(f.calls,[]);
      return step===0?'Recover a pending upload':step===1?choices[0]:name;
    },request:async()=>inventoryPage([])});
    f.setReceipts([savedReceipt(f.op,null)]);
    await f.run('');
    assert.deepEqual(requestMethods(f),name?[['batches','GET']]:[]);
    assert.equal(f.receiptWrites,0);
    assert.deepEqual(f.approvals,[]);
  }
});

test('acknowledged batch cancellation preserves only the exact watch intent without regressing its status',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for(const mode of ['silent','native'] as const){
    const poll=Promise.withResolvers<unknown>();
    let reply='in_progress',first=true;
    const f=fixtures({cards:true,request:async path=>{
      if(path===`${linkedGet}/cancel`)return state({status:'cancelling'});
      if(path===`batches/${foreign}`)return state({id:foreign,status:'in_progress'});
      if(first){first=false;return poll.promise;}
      return state({status:reply});
    }});
    const sameIdOtherKey=fixtures({request:async()=>state({status:'in_progress'})});sameIdOtherKey.changeOwner();
    const watches=managedWatches(f,mode);watches.attach(sameIdOtherKey);
    try{
      await f.run(`watch ${batch}`);
      await f.run(`watch ${foreign}`);
      await sameIdOtherKey.run(`watch ${batch}`);
      await setImmediate();
      await f.run(`cancel ${batch}`);
      assert.equal(watches.rows().length,2);
      assert.match(watches.rows()[0].at(-1)!,/Cancelling/);
      assert.match(watches.rows()[1].at(-1)!,/in_progress/);
      poll.resolve(state({status:'in_progress'}));await setImmediate();
      assert.match(watches.rows()[0].at(-1)!,/Cancelling/);
      assert.deepEqual(f.checkpoints.map(parts=>parts[2]),['in_progress','cancelling']);
      reply='cancelled';t.mock.timers.tick(1000);await setImmediate();
      assert.equal(watches.rows().length,1);
      assert.equal(watches.rows(sameIdOtherKey).length,1);
      assert.deepEqual(watches.stopped,mode==='native'?[watches.started[0]]:[]);
      assert.deepEqual(watches.delivery,[]);
      assert.equal(f.notices.filter(notice=>/cancelled.*not a refund/i.test(notice)).length,1);
      assert.deepEqual(f.cards,[]);
      assert.deepEqual([...f.terminalEvidence.values()],[{operation:'batch',outcome:'cancelled'}]);
      assert.deepEqual(f.calls.filter(([,options])=>options?.method==='POST').map(([path])=>path),[`${linkedGet}/cancel`]);
      assert.doesNotMatch(watches.delivery.join(' '),new RegExp(`${batch}|${file}|${foreign}`));
    }finally{watches.close();await Promise.all(watches.jobs);}
  }
});

test('a cancelled poll racing a cancel POST cannot create a second delivery, but a lost POST remains uncertain',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for(const outcome of ['confirmed','pending ack','lost','already complete'] as const){
    const poll=Promise.withResolvers<unknown>(),ack=Promise.withResolvers<unknown>();
    let first=true;
    const f=fixtures({cards:true,request:async path=>{
      if(path===`${linkedGet}/cancel`)return ack.promise;
      if(first){first=false;return poll.promise;}
      return state({status:'in_progress'});
    }});
    const watches=managedWatches(f,'native');
    try{
      await f.run(`watch ${batch}`);await setImmediate();
      const cancel=f.run(`cancel ${batch}`);await setImmediate();
      const final=state({status:outcome==='already complete'?'completed':'cancelled'});
      poll.resolve(final);await setImmediate();
      assert.equal(watches.delivery.length,outcome==='already complete'?1:0,outcome);
      if(outcome==='lost')ack.reject(new GatewayError(secret,'timeout'));
      else ack.resolve(outcome==='pending ack'?state({status:'cancelling'}):final);
      await cancel;await setImmediate();
      const operatorCancelled=outcome==='confirmed' || outcome==='pending ack';
      assert.equal(watches.delivery.length,operatorCancelled?0:1,outcome);
      assert.deepEqual(watches.stopped,operatorCancelled?[watches.started[0]]:[],outcome);
      assert.equal(f.cards.length,operatorCancelled?0:1,outcome);
      assert.equal(f.terminalEvidence.size,1,outcome);
      assert.equal(f.checkpoints.at(-1)?.[2],outcome==='already complete'?'completed':'cancelled',outcome);
      assert.doesNotMatch(JSON.stringify([watches.delivery,f.notices]),/No remote cancellation was sent|fixture-key/i,outcome);
      assert.match(f.notices.at(-1)!,outcome==='lost'?/not confirmed/:outcome==='already complete'?/completed.*not cancel/i:/cancelled/i);
    }finally{watches.close();await Promise.all(watches.jobs);}
  }
});

test('refused, malformed or stale cancellation replies do not alter an active batch watch',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for(const outcome of ['refused','malformed','old scope'] as const){
    const f=fixtures({request:async path=>{
      if(path===linkedGet)return state({status:'in_progress'});
      assert.equal(path,`${linkedGet}/cancel`);
      if(outcome==='refused')throw new GatewayError(secret,'http',403);
      if(outcome==='old scope')f.invalidate();
      return state({status:'cancelled',input_file_id:outcome==='malformed'?output:file});
    }});
    const watches=managedWatches(f,'native');
    try{
      await f.run(`watch ${batch}`);await setImmediate();
      await f.run(`cancel ${batch}`);
      assert.match(watches.rows()[0].at(-1)!,/in_progress/);
      assert.deepEqual(watches.stopped,[]);
      assert.equal(f.terminalEvidence.size,0);
      assert.deepEqual(requestMethods(f),[[linkedGet,'GET'],[linkedGet,'GET'],[`${linkedGet}/cancel`,'POST']]);
      const notice=f.notices.at(-1)!;
      assert.match(notice,outcome==='refused'?/rejected/:outcome==='malformed'?/not confirmed/:/Watching/);
      assert.doesNotMatch(notice,/fixture-key/);
    }finally{watches.close();await Promise.all(watches.jobs);}
  }
});

const deleteGate='Delete remote batches or files from the idle main OMP terminal outside plan mode. No request sent.';

test('remote batch inventory lists exact IDs with credential-scoped tracking and a validated cursor',async()=>{
  const reply=inventoryPage([state({status:'completed',metadata:{name:'private batch name'}}),
    state({id:foreign,status:'in_progress',endpoint:'/v1/embeddings',errors:{message:'private batch error'}})],{has_more:true,total_count:6});
  const f=fixtures({request:async()=>reply,catalogCurrent:()=>false});
  Object.assign(f.op.ctx,{mode:'print',hasUI:false});
  const other=fixtures();other.changeOwner();
  const original=[savedReceipt(f.op,batch),savedReceipt(other.op,foreign)];
  f.setReceipts(original);
  await f.run(`remote --after ${batch} --limit 2`);
  assert.deepEqual(requestMethods(f),[['batches','GET']]);
  assert.deepEqual(Object.entries(f.calls[0][1]?.query??{}),[['limit','2'],['after',batch]]);
  assert.deepEqual(f.reports,[{title:'omniroute remote batches',headers:['Batch ID','Status','Endpoint','Receipt'],
    rows:[{cells:[batch,'completed',endpoint,'tracked']},{cells:[foreign,'in_progress','/v1/embeddings','untracked']}],
    empty:'No remote batches for the current credential.',notes:[`Next page: use --after ${foreign} with the same filters and limit.`,'Total matching: 6.']}]);
  assert.deepEqual([f.approvals,f.checkpoints],[[],[]]);
  assert.equal(f.receipts(),original);
  assert.equal(f.receiptWrites,0);
});

test('file inventory reads no local receipts or contents and projects safe filenames, purposes, and byte counts',async()=>{
  const f=fixtures({request:async()=>inventoryPage([
    {object:'file',id:file,filename:'result example.jsonl',purpose:'batch_output',bytes:123,url:'https://private.invalid/result'},
    {object:'file',id:output,filename:'../private/result.jsonl',purpose:secret,bytes:-1,metadata:{name:'private file metadata'}},
    {object:'file',id:errorOutput,filename:`${secret}.jsonl`,purpose:'batch\u001b',bytes:0},
  ])});
  await f.run('files --purpose batch_output --limit 3');
  assert.deepEqual(requestMethods(f),[['files','GET']]);
  assert.deepEqual(Object.entries(f.calls[0][1]?.query??{}),[['limit','3'],['purpose','batch_output']]);
  assert.deepEqual(f.reports,[{title:'omniroute remote files',headers:['File ID','Filename','Purpose','Bytes'],
    rows:[{cells:[file,'result example.jsonl','batch_output','123']},{cells:[output,'—','—','—']},{cells:[errorOutput,'—','—','0']}],
    empty:'No remote files for the current credential and filters.',notes:['No more results.','Total matching: 3.']}]);
  assert.equal(f.receiptReads,0);
  assert.equal(f.receiptWrites,0);
  assert.deepEqual([f.approvals,f.saves,f.notices],[[],[],[]]);
});

test('empty remote inventory uses the default page size and accepts null cursors',async()=>{
  for(const [command,resource,empty] of [
    ['remote','batches','No remote batches for the current credential.'],
    ['files','files','No remote files for the current credential and filters.'],
  ]){
    const f=fixtures({request:async()=>inventoryPage([])});
    await f.run(command);
    assert.deepEqual(requestMethods(f),[[resource,'GET']]);
    assert.deepEqual(f.calls[0][1]?.query,{limit:'20'});
    assert.equal(f.reports.length,1);
    assert.deepEqual(f.reports[0].rows,[]);
    assert.equal(f.reports[0].empty,empty);
    assert.deepEqual(f.reports[0].notes,['No more results.','Total matching: 0.']);
  }
});

test('invalid inventory arguments and typed credential echoes never dispatch',async()=>{
  for(const command of [
    'remote --after invalid',`remote --after ${file}`,`files --after ${batch}`,
    'remote --limit 101','files --limit 0','files --limit 01','files --limit=2','remote --limit 2 --limit 3',
    'files --order asc','remote --purpose batch_output','remote extra','files --purpose','files --purpose ""',
    `files --purpose ${secret}`,`remote --after ${foreign}`,
  ]){
    const f=fixtures({keyEcho:foreign});
    await f.run(command);
    assert.deepEqual([f.calls,f.approvals,f.reports],[[],[],[]],command);
    assert.equal(f.receiptWrites,0,command);
    assert.deepEqual(f.noticeLevels,['warning'],command);
    assert.match(f.notices[0],/remote \[--limit.*files \[--limit/,command);
    assert.doesNotMatch(f.notices[0],new RegExp(`${secret}|${foreign}`));
  }
});

test('malformed inventory pages never publish actionable rows, even after a valid first row',async()=>{
  const page=inventoryPage([state()]);
  for(const [reason,reply] of Object.entries({
    'wrong envelope':{...page,object:'batch'},'too many rows':inventoryPage([state(),state({id:foreign})]),
    'invalid count':{...page,total_count:1.5},'missing has_more':{...page,has_more:undefined},
    'empty continuation':inventoryPage([],{has_more:true}),'bogus first cursor':{...page,first_id:foreign},
    'bogus last cursor':{...page,last_id:foreign},'duplicate IDs':inventoryPage([state(),state()]),
    'bad row object':inventoryPage([state(),state({id:foreign,object:'file'})]),
    'invalid ID':inventoryPage([state(),state({id:'batch_arbitrary'})]),
    'credential as ID':inventoryPage([state(),state({id:foreign})]),
    'unsupported endpoint':inventoryPage([state({endpoint:'/v1/segment'})]),'unknown status':inventoryPage([state({status:'bogus'})]),
    'wrapped error':{...page,error:{message:'private inventory error'}},'denial':{...page,allowed:false},
  })){
    const f=fixtures({keyEcho:reason==='credential as ID'?foreign:undefined,request:async()=>reply});
    const original=[savedReceipt(f.op,batch)];f.setReceipts(original);
    await f.run(`remote --limit ${reason==='too many rows'?1:2}`);
    assert.deepEqual(requestMethods(f),[['batches','GET']],reason);
    assert.deepEqual([f.reports,f.approvals,f.checkpoints],[[],[],[]],reason);
    assert.deepEqual(f.notices,['The gateway returned an invalid or oversized inventory page.'],reason);
    assert.deepEqual(f.noticeLevels,['warning'],reason);
    assert.equal(f.receipts(),original,reason);
    assert.equal(f.receiptWrites,0,reason);
  }
});

test('inventory shows fixed transport failures and withholds a page from stale or aborted scope',async()=>{
  for(const [code,status,expected] of [
    ['http',400,'The gateway rejected the inventory filters.'],['http',422,'The gateway rejected the inventory filters.'],
    ['http',401,'Remote inventory is not authorized for this OmniRoute credential.'],['http',403,'Remote inventory is not authorized for this OmniRoute credential.'],
    ['http',404,'Remote inventory is unavailable on this gateway.'],['http',429,'Remote inventory is rate limited. Try again later.'],
    ['http',504,'Remote inventory timed out.'],['timeout',undefined,'Remote inventory timed out.'],
    ['too-large',undefined,'The gateway returned an invalid or oversized inventory page.'],
    ['invalid-json',undefined,'The gateway returned an invalid or oversized inventory page.'],
    ['config',undefined,'Remote inventory could not be requested. Check the OmniRoute configuration.'],
    ['http',503,'Remote inventory could not be read. Check the gateway.'],['network',undefined,'Remote inventory could not be read. Check the gateway.'],
  ] as const){
    const f=fixtures({request:async()=>{throw new GatewayError('private inventory error',code,status);}});
    await f.run('files');
    assert.deepEqual(requestMethods(f),[['files','GET']]);
    assert.deepEqual(f.notices,[expected]);
    assert.deepEqual(f.reports,[]);
  }
  for(const end of ['invalidate','abort'] as const){
    const f=fixtures({request:async()=>{f[end]();return inventoryPage([state()]);}});
    await f.run('remote');
    assert.deepEqual(requestMethods(f),[['batches','GET']]);
    assert.deepEqual([f.reports,f.notices,f.checkpoints],[[],[],[]]);
    assert.equal(f.receiptWrites,0);
  }
  const f=fixtures({request:async()=>inventoryPage([state()])});
  const original=[savedReceipt(f.op,batch)];f.setReceipts(original);
  Object.assign(f.op.store!,{read:async()=>{f.changeOwner();f.invalidate();return original;}});
  await f.run('remote');
  assert.deepEqual([f.reports,f.notices,f.checkpoints],[[],[],[]]);
  assert.equal(f.receipts(),original);
});

test('confirmed cleanup deletes only the selected object and removes matching owned receipts in the tracked window',async()=>{
  for(const [verb,resource,id,object,title,description] of [
    ['delete','batches',batch,'batch','Delete an OmniRoute batch?',
      `Permanently delete terminal batch ${batch} from OmniRoute. The gateway may also delete its input, output and error files if no other batch references them.`],
    ['delete-file','files',file,'file','Delete an OmniRoute file?',
      `Permanently delete file ${file} from OmniRoute. Batches using it may lose access to their input or results.`],
  ] as const){
    const other=fixtures();other.changeOwner();
    const f=fixtures({request:async(_path,_options,ready)=>{
      assert.equal(f.approvals.length,1);
      assert.equal(ready?.(),true);
      return {id,object,deleted:true};
    }});
    const bound=savedReceipt(f.op,batch),pending=savedReceipt(f.op,null),unrelated=savedReceipt(f.op,foreign,output);
    const sameFile=savedReceipt(f.op,foreign),foreignOwner=savedReceipt(other.op,batch),badProof={...bound,proof:'0'.repeat(64)};
    const keep=[unrelated,foreignOwner,badProof,...Array.from({length:94},()=>({unrelated:true}))];
    const outside=savedReceipt(f.op,batch);
    f.setReceipts([bound,pending,sameFile,...keep,outside]);
    await f.run(`${verb} ${id}`);
    assert.deepEqual(f.approvals.map(([approvalTitle,body])=>[approvalTitle,body]),[[title,description]]);
    assert.deepEqual(requestMethods(f),[[`${resource}/${id}`,'DELETE']]);
    assert.equal(f.calls[0][1]?.query,undefined);
    assert.equal(f.calls[0][1]?.body,undefined);
    assert.deepEqual(f.receipts(),[...(object==='batch'?[pending,sameFile]:[]),...keep,outside]);
    assert.equal(f.receiptWrites,1);
    assert.deepEqual(f.notices,[`${object==='batch'?'Batch':'File'} ${id} deleted.`]);
    assert.deepEqual(f.noticeLevels,['info']);
  }
});

test('a delete confirmed by the gateway succeeds without a matching local receipt or store',async()=>{
  for(const hasStore of [true,false]){
    const f=fixtures({request:async()=>({id:batch,object:'batch',deleted:true})});
    const original=hasStore?[savedReceipt(f.op,foreign)]:undefined;
    if(!hasStore)Object.assign(f.op,{store:undefined});
    f.setReceipts(original);
    await f.run(`delete ${batch}`);
    assert.deepEqual(requestMethods(f),[[`batches/${batch}`,'DELETE']]);
    assert.equal(f.receipts(),original);
    assert.equal(f.receiptWrites,0);
    assert.deepEqual(f.notices,[`Batch ${batch} deleted.`]);
  }
});

test('remote deletion rejects bulk, wrong-type, trailing, and private action IDs without approval',async()=>{
  for(const command of ['delete delete-completed',`delete ${file}`,`delete-file ${batch}`,`delete ${batch} extra`,`delete ${foreign}`]){
    const f=fixtures({keyEcho:foreign});
    await f.run(command);
    assert.deepEqual([f.approvals,f.calls],[[],[]],command);
    assert.deepEqual(f.noticeLevels,['warning'],command);
    assert.match(f.notices[0],/delete <batch-id>.*delete-file <file-id>/,command);
    assert.ok(!f.notices[0].includes(foreign),command);
  }
});

test('remote delete eligibility is checked before prompting and again before sending',async()=>{
  type Setup=(f:{op:Operation;setBusy:()=>void;activatePlan:()=>void})=>void;
  const ineligible:[string,Setup][]=[
    ['busy',f=>f.setBusy()],['plan',f=>f.activatePlan()],['headless',f=>Object.assign(f.op.ctx,{mode:'print',hasUI:false})],
    ['non-terminal UI',f=>Object.assign(f.op.ctx,{mode:'rpc'})],['subagent',f=>Object.assign(f.op.ctx,{agent:{kind:'sub'}})],
    ['missing confirmation UI',f=>Object.assign(f.op.ctx.ui,{confirm:undefined})],
    ['tool',f=>Object.assign(f.op,{fromTool:true})],['background',f=>Object.assign(f.op,{background:true})],
  ];
  for(const [reason,setup] of ineligible){
    const f=fixtures();setup(f);
    await f.run(`delete ${batch}`);
    assert.deepEqual([f.approvals,f.calls],[[],[]],reason);
    assert.deepEqual(f.notices,[deleteGate],reason);
    assert.deepEqual(f.noticeLevels,['warning'],reason);
  }
  for(const outcome of ['declined','plan','stale','aborted'] as const){
    const f=fixtures({approve:()=>{
      if(outcome==='plan')f.activatePlan();
      if(outcome==='stale')f.invalidate();
      if(outcome==='aborted')f.abort();
      return outcome!=='declined';
    }});
    const original=[savedReceipt(f.op,batch)];f.setReceipts(original);
    await f.run(`delete ${batch}`);
    assert.equal(f.approvals.length,1,outcome);
    assert.deepEqual(f.calls,[],outcome);
    assert.deepEqual(f.notices,outcome==='declined'?['Deletion not sent.']:outcome==='plan'?[deleteGate]:[],outcome);
    assert.equal(f.receipts(),original,outcome);
    assert.equal(f.receiptWrites,0,outcome);
  }
  const f=fixtures({request:async(_path,_options,ready)=>{
    f.activatePlan();
    assert.equal(ready?.(),false);
    throw new GatewayError('The operation changed before dispatch. No gateway request was sent for this step.','config');
  }});
  await f.run(`delete-file ${file}`);
  assert.deepEqual(f.notices,[deleteGate]);
  assert.equal(f.receiptWrites,0);
});

test('unconfirmed deletion reports the next safe action without replaying or removing receipts',async()=>{
  const ack={id:batch,object:'batch',deleted:true};
  const unconfirmed='Batch deletion was not confirmed. Check with /omniroute jobs batches remote before trying again.';
  for(const [reply,expected] of [
    [new GatewayError(secret,'http',409),'Only terminal batches can be deleted. No batch was deleted.'],
    [new GatewayError(secret,'http',404),'Batch not found for this OmniRoute credential.'],
    [new GatewayError(secret,'http',403),'Batch deletion is not authorized for this OmniRoute credential.'],
    [new GatewayError(secret,'http',429),'Batch deletion was rate limited. Check with /omniroute jobs batches remote before trying again.'],
    [new GatewayError(secret,'network'),unconfirmed],[new GatewayError(secret,'too-large'),unconfirmed],
    [{...ack,id:foreign},unconfirmed],[{...ack,object:'file'},unconfirmed],[{...ack,deleted:false},unconfirmed],
    [{...ack,deleted:undefined},unconfirmed],[{...ack,error:{message:secret}},unconfirmed],[{...ack,allowed:false},unconfirmed],
  ] as const){
    const f=fixtures({request:async()=>{if(reply instanceof Error)throw reply;return reply;}});
    const original=[savedReceipt(f.op,batch)];f.setReceipts(original);
    await f.run(`delete ${batch}`);
    assert.deepEqual(requestMethods(f),[[`batches/${batch}`,'DELETE']]);
    assert.equal(f.receipts(),original);
    assert.equal(f.receiptWrites,0);
    assert.deepEqual(f.notices,[expected]);
    assert.deepEqual(f.noticeLevels,['warning']);
  }
  const f=fixtures({request:async()=>{throw new GatewayError(secret,'network');}});
  await f.run(`delete-file ${file}`);
  assert.deepEqual(requestMethods(f),[[`files/${file}`,'DELETE']]);
  assert.deepEqual(f.notices,['File deletion was not confirmed. Check with /omniroute jobs batches files before trying again.']);
});

test('remote deletion distinguishes local cleanup failure from a lost or superseded acknowledgement',async()=>{
  const ack={id:batch,object:'batch',deleted:true};
  for(const outcome of ['cleanup failure','scope lost after dispatch','scope lost during cleanup','plan after dispatch'] as const){
    const f=fixtures({request:async()=>{
      if(outcome==='scope lost after dispatch')f.invalidate();
      if(outcome==='plan after dispatch')f.activatePlan();
      return ack;
    },beforeUpdate:()=>{
      if(outcome==='cleanup failure')throw new Error(secret);
      if(outcome==='scope lost during cleanup'){f.changeOwner();f.invalidate();}
    }});
    const nextOwner=fixtures();nextOwner.changeOwner();
    const original=[savedReceipt(f.op,batch),savedReceipt(nextOwner.op,batch)];f.setReceipts(original);
    await f.run(`delete ${batch}`);
    assert.deepEqual(requestMethods(f),[[`batches/${batch}`,'DELETE']],outcome);
    if(outcome==='plan after dispatch'){
      assert.deepEqual(f.receipts(),[original[1]]);
      assert.deepEqual(f.notices,[`Batch ${batch} deleted.`]);
    }else{
      assert.equal(f.receipts(),original,outcome);
      assert.equal(f.receiptWrites,0,outcome);
      assert.deepEqual(f.notices,outcome==='cleanup failure'?[`Batch ${batch} deleted, but its local receipt could not be removed.`]:[],outcome);
      assert.deepEqual(f.noticeLevels,outcome==='cleanup failure'?['warning']:[],outcome);
    }
  }
});

test('batch dialogs list pending receipts locally but can select only exact owned batch IDs and endpoints',async()=>{
  const another='batch_23456789abcdef0123456789',embedding='/v1/embeddings';
  const otherUser=fixtures();otherUser.changeOwner();
  const f=fixtures({choose:(choices,step)=>{
    assert.deepEqual(f.calls,[],'opening or navigating the menus must not send a request');
    if(step===0){assert.equal(choices[0],'Local receipts');return selectBatch;}
    if(step===1){
      assert.deepEqual(choices,[batchChoice,`${another} · ${embedding}`]);
      return choices[1];
    }
    assert.ok(!choices.includes('Watch status'));
    return 'Check status';
  },request:async path=>{
    assert.equal(path,`batches/${another}`);
    return state({id:another,input_file_id:output,endpoint:embedding});
  }});
  const foreignReceipt=savedReceipt(otherUser.op,foreign);
  f.setReceipts([savedReceipt(f.op,batch),savedReceipt(f.op,null,errorOutput),savedReceipt(f.op,another,output,embedding),foreignReceipt]);
  await f.run('list');
  assert.deepEqual(f.menus,[]);
  assert.deepEqual(f.reports.at(-1)?.rows,[
    {cells:[batch,file,endpoint,'Submitted']},{cells:['—',errorOutput,endpoint,'File uploaded; creation unconfirmed']},
    {cells:[another,output,embedding,'Submitted']},
  ]);
  await f.run('  ');
  assert.deepEqual(f.calls.map(([path])=>path),[`batches/${another}`]);
  assert.deepEqual(f.approvals,[]);
  assert.equal(f.reports.at(-1)?.rows?.[0]?.cells[0],another);
  assert.doesNotMatch(JSON.stringify(f.menus),new RegExp(`${foreign}|${file}|${output}|${errorOutput}|${foreignReceipt.proof}`));
});

test('pending-only or conflicting receipts cannot offer a saved batch picker',async()=>{
  const f=fixtures({choose:choices=>{
    assert.ok(!choices.includes(selectBatch));
    return 'Local receipts';
  }});
  f.setReceipts([savedReceipt(f.op,null),savedReceipt(f.op,batch),savedReceipt(f.op,batch,output)]);
  await f.run('');
  assert.equal(f.menus.length,1);
  assert.deepEqual(f.calls,[]);
  assert.equal(f.reports.at(-1)?.rows?.[0]?.cells[0],'—');
});

test('submit treats a filename like data and keeps private input directories out of review and the upload',async()=>{
  const input='review folder/--window 48h.jsonl';
  for(const approve of [false,true]){
    const f=fixtures({approve,choose:()=>submitBatch,input:async()=>input});
    await f.run('');
    assert.deepEqual(f.reads,[input]);
    assert.equal(f.approvals[0]?.[2],2);
    assert.match(f.approvals[0][1],/--window 48h\.jsonl/);
    assert.doesNotMatch(f.approvals[0][1],/review folder/);
    if(approve){
      const form=f.calls[0][1]?.body as FormData;
      assert.equal((form.get('file') as File).name,'--window 48h.jsonl');
    }
    assert.match(f.approvals[0][1],/\/v1\/chat\/completions/);
    assert.doesNotMatch(f.approvals[0][1],/private prompt text/);
    assert.deepEqual(f.calls.map(([path])=>path),approve?['files','batches']:[]);
  }
  const f=fixtures({choose:()=>submitBatch,input:async()=>`${secret}/test.jsonl`});
  await f.run('');
  assert.deepEqual([f.reads,f.approvals,f.calls],[[],[],[]]);
  assert.ok(!JSON.stringify(f.notices).includes(secret));
});

test('empty, invalid, or stale batch dialogs do not fall through or contact the gateway',async()=>{
  for(const stop of ['action','batch','batch action','unavailable action','filename','stale input','stale action','typed empty'] as const){
    const f=fixtures({choose:(_choices,step)=>{
      if(stop==='action' && step===0 || stop==='batch action' && step===2)return undefined;
      if(stop==='batch' && step===1)return `${foreign} · ${endpoint}`;
      if(stop==='unavailable action' && step===2)return 'Watch status';
      if(stop==='stale action' && step===2)f.leaveIdleScope();
      if(stop==='filename' || stop==='stale input')return submitBatch;
      return [selectBatch,batchChoice,'Cancel batch'][step];
    },input:async()=>{
      if(stop==='stale input'){f.invalidate();return 'test.jsonl';}
      return '  ';
    }});
    f.setReceipts([savedReceipt(f.op,batch)]);
    await f.run(stop==='typed empty'?'""':'');
    assert.deepEqual(f.calls,[],stop);
    assert.deepEqual(f.reads,[],stop);
    assert.deepEqual(f.reports,[],stop);
    assert.deepEqual(f.approvals,[],stop);
    if(stop==='typed empty')assert.deepEqual(f.menus,[]);
  }
});

test('a saved batch must still bind the selected receipt after the batch or destination dialog',async()=>{
  for(const stage of ['batch','destination'] as const)for(const change of ['removed','replaced','foreign'] as const){
    function changeReceipt(){
      if(change==='removed')f.setReceipts([]);
      if(change==='replaced')f.setReceipts([savedReceipt(f.op,batch,output)]);
      if(change==='foreign')f.changeOwner();
    }
    const f=fixtures({choose:(_choices,step)=>{
      if(step===1 && stage==='batch')changeReceipt();
      return [selectBatch,batchChoice,'Save results'][step];
    },input:async()=>{changeReceipt();return 'destination.jsonl';}});
    f.setReceipts([savedReceipt(f.op,batch)]);
    await f.run('');
    assert.deepEqual(f.calls,[],`${stage}: ${change}`);
    assert.deepEqual(f.approvals,[],`${stage}: ${change}`);
    assert.match(f.notices.at(-1)!,/receipt/i);
  }
});

test('result and error menus preserve destination names and fetch only the selected approved file',async()=>{
  for(const action of ['Save results','Save errors'] as const){
    const errors=action==='Save errors',chosen=errors?errorOutput:output,path=errors?'sensitive errors.jsonl':'results export.jsonl';
    const content=Buffer.from(errors?'{"error":{"message":"private error"}}\n':'{"response":{"body":"private result"}}\n');
    const f=fixtures({choose:(_choices,step)=>[selectBatch,batchChoice,action][step],input:async()=>path,
      request:async resource=>{
        if(resource===`batches/${batch}`)return state({status:'completed',output_file_id:output,error_file_id:errorOutput});
        assert.equal(resource,`files/${chosen}/content`);
        return content;
      }});
    f.setReceipts([savedReceipt(f.op,batch)]);
    await f.run('');
    assert.deepEqual(f.calls.map(([resource])=>resource),[`batches/${batch}`,`files/${chosen}/content`]);
    assert.deepEqual(f.saves,[[path,content]]);
    assert.ok(f.approvals[0]?.[1].includes(path));
    assert.match(f.approvals[0][1],errors?/error file/:/result file/);
    assert.doesNotMatch(JSON.stringify([f.menus,f.notices,f.approvals,f.reports]),/private error|private result/);
  }
});

test('a batch save will not fetch status for an invalid or existing destination',async()=>{
  for(const path of ['nested/output.jsonl','existing output.jsonl',`${secret}.jsonl`]){
    const f=fixtures({choose:(_choices,step)=>[selectBatch,batchChoice,'Save results'][step],input:async()=>path});
    f.existing.add('existing output.jsonl');
    f.setReceipts([savedReceipt(f.op,batch)]);
    await f.run('');
    assert.deepEqual([f.calls,f.approvals,f.saves],[[],[],[]]);
    assert.ok(!JSON.stringify(f.notices).includes(secret));
  }
});

test('decline, scope loss, or receipt removal at batch confirmation stops downloads and cancellation',async()=>{
  for(const action of ['Save errors','Cancel batch'] as const)for(const outcome of ['decline','stale','removed'] as const){
    const f=fixtures({choose:(_choices,step)=>[selectBatch,batchChoice,action][step],input:async()=>'batch errors.jsonl',
      request:async path=>{
        assert.equal(path,`batches/${batch}`);
        return state({status:'in_progress',error_file_id:errorOutput});
      },approve:()=>{
        if(outcome==='stale')f.leaveIdleScope();
        if(outcome==='removed')f.setReceipts([]);
        return outcome!=='decline';
      }});
    f.setReceipts([savedReceipt(f.op,batch)]);
    await f.run('');
    assert.deepEqual(f.calls.map(([path])=>path),[`batches/${batch}`]);
    assert.equal(f.approvals.length,1);
    assert.deepEqual(f.saves,[]);
  }
});

test('watch menus only start an approved monitor while the selected receipt still exists',async()=>{
  for(const outcome of ['approved','decline','removed'] as const){
    const f=fixtures({choose:(choices,step)=>{
      assert.deepEqual(f.calls,[]);
      assert.equal(deliver,undefined);
      if(step===2)assert.ok(choices.includes('Watch status'));
      return [selectBatch,batchChoice,'Watch status'][step];
    },approve:()=>{
      if(outcome==='removed')f.setReceipts([]);
      return outcome!=='decline';
    }});
    let deliver:((job:{signal:AbortSignal;reportProgress:()=>Promise<void>})=>Promise<string>)|undefined;
    Object.assign(f.op,{config:{...config,backgroundJobs:true,monitorMode:'native'},resume:async(_s:AbortSignal,work:Function)=>work(f.op),
      ctx:{hasUI:true,mode:'tui',agent:{kind:'main'},startAsyncJob(_label:string,body:typeof deliver){deliver=body;return 'batch-monitor';}}});
    f.setReceipts([savedReceipt(f.op,batch)]);
    await f.run('');
    assert.equal(f.approvals.length,1);
    assert.match(f.approvals[0][1],/paid model turn/);
    assert.deepEqual(f.calls,[]);
    if(outcome==='approved'){
      assert.ok(deliver);
      f.setReceipts([]);
      await assert.rejects(deliver({signal:f.op.signal,reportProgress:async()=>{}}),/matching|changed/i);
      assert.deepEqual(f.calls,[]);
    }else assert.equal(deliver,undefined,outcome);
  }
});

test('tracked watch reports batch counts without displaying or retrieving output files',async()=>{
  const f=fixtures({cards:true,request:async()=>state({status:'completed',output_file_id:output,
    request_counts:{total:4,completed:3,failed:1},metadata:{name:'private batch name'}})});
  const watch=nativeWatch(f.op);
  f.setReceipts([savedReceipt(f.op,batch)]);
  await f.run(`watch ${batch}`);
  const result=await watch.start();
  assert.match(result,/3 completed.*1 failed/);
  assert.doesNotMatch(result,/private batch name|file-/);
  assert.deepEqual(requestMethods(f),[[`batches/${batch}`,'GET']]);
  assert.equal(f.cards.length,1);
  assert.partialDeepStrictEqual(f.cards[0],{kind:'batch',status:'completed',receiptId:savedReceipt(f.op,batch).proof.slice(0,12)});
  assert.doesNotMatch(JSON.stringify(f.cards),/private batch name|file-|batch_|counts/);
});

test('an untracked watch is approved before its first scoped status read and binds subsequent polls',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for(const change of ['none','file','endpoint'] as const){
    const f=fixtures({cards:true,request:async()=>f.calls.length===1?state({id:foreign,status:'in_progress'}):state({id:foreign,status:'completed',
      input_file_id:change==='file'?errorOutput:file,endpoint:change==='endpoint'?'/v1/embeddings':endpoint,output_file_id:output,
      metadata:{name:'private batch name'}})});
    const watch=nativeWatch(f.op);
    await f.run(`watch ${foreign}`);
    assert.equal(f.approvals.length,1,change);
    assert.deepEqual(f.calls,[],change);
    assert.equal(watch.labels.length,1);
    assert.ok(watch.labels[0].endsWith(`Batch ${f.op.hash('batch:id:'+foreign).slice(0,12)}`),change);
    const result=watch.start();
    const outcome=change==='none'?result.then(value=>assert.match(value,/completed.*output available/)):
      assert.rejects(result,/no matching, readable remote status; check ownership and retention/);
    let finished=false;
    const settled=outcome.finally(()=>{finished=true;});
    void settled.catch(()=>{});
    try{
      await setImmediate();
      assert.deepEqual(requestMethods(f),[[`batches/${foreign}`,'GET']],change);
      assert.match(watch.progress[0],/in_progress/);
      assert.equal(f.cards.length,0,change);
      t.mock.timers.tick(1000);
      await setImmediate();
      assert.ok(finished,'a terminal or invalid poll must settle the native monitor');
      await settled;
      assert.deepEqual(requestMethods(f),[[`batches/${foreign}`,'GET'],[`batches/${foreign}`,'GET']],change);
      assert.doesNotMatch(JSON.stringify([watch.progress,f.notices]),new RegExp(`${foreign}|file-|private batch name`));
      assert.deepEqual(f.checkpoints.map(parts=>parts[2]),change==='none'?['completed']:[]);
      if(change==='none'){
        assert.equal(f.cards.length,1);
        assert.partialDeepStrictEqual(f.cards[0],{kind:'batch',status:'completed'});
        assert.equal(f.cards[0].receiptId,undefined);
        assert.ok(Number.isSafeInteger(f.cards[0].elapsedMs));
      }else assert.deepEqual(f.cards,[],change);
      assert.equal(f.receipts(),undefined);
      assert.equal(f.receiptWrites,0);
    }finally{f.abort();await settled.catch(()=>{});}
  }
});

test('batch preflight rejects unsupported routes, mismatched models, duplicate IDs and invalid windows before approval',async()=>{
  for(const [args,content] of [
    ['submit test.jsonl --window 48h',row()],
    ['submit test.jsonl --endpoint /v1/batches',row()],
    ['submit test.jsonl --output-expires-after 3599',row()],
    ['submit ../test.jsonl',row()],
    ['submit test.jsonl',row({url:'https://other.example/v1/chat/completions'})],
    ['submit test.jsonl',row({method:'DELETE'})],
    ['submit test.jsonl',row({body:{model:'not-discovered'}})],
    ['submit test.jsonl',row({body:{model:'vendor/embedding'}})],
    ['submit test.jsonl',`${row()}\n${row()}`],
    ['submit test.jsonl',row({body:{model,input:secret}}).replace(secret,'fixture-key-never-\\u0073how')],
  ]){
    const f=fixtures({content});
    await f.run(args);
    assert.deepEqual(f.calls,[],args);
    assert.deepEqual(f.approvals,[],args);
    assert.ok(f.notices.length,args);
    assert.doesNotMatch(f.notices.join(' '),/private prompt text|fixture-key-never-show/);
  }
});

test('image batches refuse edit-only OpenRouter selectors before approval and upload, not similar generation IDs',async()=>{
  const url='/v1/images/generations';
  const submit=async(id:string)=>{
    const content=row({url,body:{model:id,prompt:'a square'}});
    const f=fixtures({content,request:async path=>path==='files'?{...upload,bytes:Buffer.byteLength(content)}:state({endpoint:url})});
    Object.assign(f.op,{catalog:mapCatalog({data:[{id,type:'image',owned_by:'openrouter',input_modalities:['text']}]},config)});
    await f.run('submit test.jsonl');
    return f;
  };
  for(const id of ['openrouter/krea/k3-edit','openrouter/recraft/remove-background','openrouter/recraft/recraft-v4-styles',
    'openrouter/recraft/recraft-v4-styles-pro','openrouter/recraft/recraft-v4-styles-vector','openrouter/recraft/recraft-v4-styles-pro-vector']){
    const f=await submit(id);
    assert.deepEqual(f.approvals,[],id);
    assert.deepEqual(f.calls,[],id);
    assert.match(f.notices.at(-1)!,/reference image.*line 1/i);
  }
  const allowed=await submit('openrouter/recraft/recraft-v4-styles-preview');
  assert.deepEqual(requestMethods(allowed),[['files','POST'],['batches','POST']]);
  assert.deepEqual(allowed.calls[1][1]?.body,{input_file_id:file,endpoint:url,completion_window:'24h'});
  assert.deepEqual(allowed.receipts(),[savedReceipt(allowed.op,batch,file,url)]);
});

test('batch upload and creation share an explicit two-request approval and a private receipt',async()=>{
  const f=fixtures();
  await f.run('submit "subdir/approved input.jsonl" --endpoint /v1/chat/completions --window 24h --output-expires-after 7200');
  assert.deepEqual(f.reads,['subdir/approved input.jsonl']);
  assert.equal(f.approvals.length,1);
  assert.equal(f.approvals[0][2],2);
  const consent=f.approvals[0][1];
  assert.match(consent,/vendor\/chat/);
  assert.match(consent,/1 request/);
  assert.match(consent,/approved input\.jsonl/);
  assert.match(consent,/charge/i);
  assert.match(consent,/entire file/i);
  assert.doesNotMatch(consent,/subdir|private prompt text/);
  assert.deepEqual(f.calls.map(([path,options])=>[path,options?.method]),[['files','POST'],['batches','POST']]);
  const data=f.calls[0][1]?.body;
  assert.ok(data instanceof FormData);
  assert.equal(data.get('purpose'),'batch');
  const uploaded=data.get('file');
  assert.ok(uploaded && typeof uploaded!=='string');
  assert.equal(uploaded.name,'approved input.jsonl');
  assert.equal(await uploaded.text(),row());
  assert.deepEqual(f.calls[1][1]?.body,{input_file_id:file,endpoint,completion_window:'24h',output_expires_after:{anchor:'created_at',seconds:7200}});
  const persisted=JSON.stringify(f.receipts());
  assert.match(persisted,new RegExp(batch));
  assert.match(persisted,new RegExp(file));
  assert.doesNotMatch(persisted,/private prompt text|approved input|subdir|first-credential|vendor\/chat/);
});

test('a response arriving after the operation changes does not create or publish a receipt',async()=>{
  const f=fixtures({request:async path=>{
    assert.equal(path,'files');
    f.invalidate();
    return upload;
  }});
  await f.run('submit test.jsonl');
  assert.deepEqual(f.calls.map(([path])=>path),['files']);
  assert.equal(f.receipts(),undefined);
  assert.deepEqual(f.notices,[]);
});

test('a different file in the upload receipt cannot be submitted',async()=>{
  for(const reply of [{...upload,filename:'different.jsonl'},{...upload,bytes:1}]){
    const f=fixtures({request:async path=>{assert.equal(path,'files');return reply;}});
    await f.run('submit test.jsonl');
    assert.deepEqual(f.calls.map(([path])=>path),['files']);
    assert.match(f.notices.at(-1)!,/No batch creation was attempted/);
    assert.equal(f.receipts(),undefined);
  }
});

test('batches alone allow discovered moderation and video models on their exact pinned routes',async()=>{
  for(const [url,id] of [['/v1/moderations','openai/omni-moderation-latest'],['/v1/videos/generations','vendor/video']]){
    const content=row({url,body:{model:id,...(url.endsWith('/moderations')?{input:'check'}:{prompt:'landscape'})}});
    const f=fixtures({content,request:async path=>path==='files'?{...upload,bytes:Buffer.byteLength(content)}:state({endpoint:url})});
    await f.run('submit test.jsonl');
    assert.deepEqual(f.calls.at(-1)?.[1]?.body,{input_file_id:file,endpoint:url,completion_window:'24h'});
  }
});

test('declined approval or stale discovery after approval never transmits the file',async()=>{
  for(const f of [fixtures({approve:false}),fixtures({catalogCurrent:(()=>{let call=0;return ()=>++call===1;})()})]){
    await f.run('submit test.jsonl');
    assert.equal(f.approvals.length,1);
    assert.deepEqual(f.calls,[]);
  }
});

test('uncertain upload never submits a batch, and uncertain creation keeps only an uploaded file receipt',async()=>{
  for(const phase of ['files','batches']){
    const f=fixtures({request:async path=>{if(path===phase)throw new Error(secret);return upload;}});
    await f.run('submit test.jsonl');
    assert.deepEqual(f.calls.map(([path])=>path),phase==='files'?['files']:['files','batches']);
    assert.match(f.notices.join(' '),/dashboard/i);
    assert.match(f.notices.join(' '),/do not/i);
    assert.doesNotMatch(f.notices.join(' '),new RegExp(secret));
    if(phase==='files')assert.equal(f.receipts(),undefined);
    else assert.match(JSON.stringify(f.receipts()),new RegExp(file));
  }
});

test('a malformed successful batch creation is unconfirmed and keeps the uploaded file receipt without replay',async()=>{
  const missingWindow:Record<string,unknown>=state();
  delete missingWindow.completion_window;
  for(const created of [state({status:secret}),missingWindow])for(const menu of [false,true]){
    const f=fixtures({choose:menu?()=>submitBatch:undefined,input:async()=>'test.jsonl',request:async path=>{
      if(path==='files')return upload;
      assert.equal(path,'batches');
      return created;
    }});
    await f.run(menu?'':'submit test.jsonl');
    assert.deepEqual(f.calls.map(([path,options])=>[path,options?.method]),[['files','POST'],['batches','POST']]);
    const notice=f.notices.join(' ');
    assert.match(notice,/Batch creation was not confirmed/);
    assert.match(notice,new RegExp(file));
    assert.match(notice,/recover .*\/v1.*check Batches/i);
    assert.match(notice,/Do not resubmit/);
    assert.doesNotMatch(notice,new RegExp(`no batch creation request was sent|${secret}`,'i'));
    await f.run('list');
    assert.deepEqual(f.reports.at(-1)?.rows,[{cells:['—',file,endpoint,'File uploaded; creation unconfirmed']}]);
  }
});

test('a refused batch dispatch reports no creation request was sent after upload',async()=>{
  for(const menu of [false,true]){
    let catalogCurrent=true;
    const sent:string[]=[];
    const f=fixtures({choose:menu?()=>submitBatch:undefined,input:async()=>'test.jsonl',catalogCurrent:()=>catalogCurrent,
      request:async(path,_options,ready)=>{
        if(path==='batches'){
          if(menu)f.leaveIdleScope();else catalogCurrent=false;
          if(ready && !ready())throw new GatewayError('The operation changed before dispatch.','config');
        }
        sent.push(path);
        return path==='files'?upload:state();
      }});
    await f.run(menu?'':'submit test.jsonl');
    assert.deepEqual(f.calls.map(([path])=>path),['files','batches']);
    assert.deepEqual(sent,['files']);
    assert.match(f.notices.at(-1)!,/no batch creation request was sent\. Check Files/);
  }
});

test('local receipts stay credential-scoped and untracked typed IDs rely on gateway ownership',async()=>{
  const f=fixtures({request:async()=>{throw new GatewayError('private ownership error','http',404);}});
  f.setReceipts([savedReceipt(f.op,batch)]);
  await f.run('');
  assert.equal(f.reports.at(-1)?.rows[0].cells[0],batch);
  assert.deepEqual(f.menus,[]);
  const expected:string[][]=[];
  for(const [id,changed] of [[foreign,false],[batch,true]] as const){
    if(changed)f.changeOwner();
    for(const action of [`status ${id}`,`cancel ${id}`,`result ${id} output.jsonl`]){
      await f.run(action);
      expected.push([`batches/${id}`,'GET']);
      assert.deepEqual(requestMethods(f),expected,action);
      assert.equal(f.notices.at(-1),'Batch not found for this OmniRoute credential.',action);
      assert.equal(f.noticeLevels.at(-1),'warning',action);
    }
  }
  await f.run('list');
  assert.deepEqual(f.reports.at(-1)?.rows,[]);
  assert.deepEqual([f.approvals,f.saves,f.checkpoints],[[],[],[]]);
  assert.equal(f.receiptWrites,0);
});

test('typed lifecycle actions cannot bypass conflicting owned proofs',async()=>{
  const f=fixtures();
  f.setReceipts([savedReceipt(f.op,batch),savedReceipt(f.op,batch,output)]);
  for(const action of [`status ${batch}`,`watch ${batch}`,`cancel ${batch}`,`result ${batch} output.jsonl`]){
    await f.run(action);
    assert.match(f.notices.at(-1)!,/No matching local receipt/,action);
  }
  assert.deepEqual([f.calls,f.approvals,f.saves,f.reports],[[],[],[],[]]);
});

test('a gateway-owned untracked batch can report status and save its validated output without creating a receipt',async()=>{
  const content=Buffer.from('{"id":"batch_req_01","custom_id":"request-1","response":{"status_code":200,"body":{"text":"private result"}},"error":null}\n');
  const f=fixtures({cards:true,request:async path=>{
    if(path===`batches/${foreign}`)return state({id:foreign,status:'completed',output_file_id:output,error_file_id:errorOutput,
      request_counts:{total:4,completed:3,failed:1}});
    assert.equal(path,`files/${output}/content`);
    assert.equal(f.approvals.length,1);
    assert.deepEqual(f.saves,[]);
    return content;
  }});
  await f.run(`status ${foreign}`);
  assert.deepEqual(f.reports.at(-1)?.rows,[{cells:[foreign,'completed','4','3','1','Available','Available']}]);
  assert.deepEqual(f.approvals,[]);
  f.existing.add('exists.jsonl');
  await f.run(`result ${foreign} exists.jsonl`);
  assert.deepEqual(requestMethods(f),[[`batches/${foreign}`,'GET']]);
  await f.run(`result ${foreign} "result export.jsonl"`);
  assert.deepEqual(f.outputChecks,['exists.jsonl','result export.jsonl']);
  assert.deepEqual(requestMethods(f),[[`batches/${foreign}`,'GET'],[`batches/${foreign}`,'GET'],[`files/${output}/content`,'GET']]);
  assert.equal(f.calls[2][1]?.response,'bytes');
  assert.deepEqual(f.saves,[['result export.jsonl',content]]);
  assert.equal(f.cards.length,2);
  assert.deepEqual(f.cards[0],{kind:'batch',status:'completed'});
  assert.partialDeepStrictEqual(f.cards[1],{kind:'batch',status:'completed',path:'./result export.jsonl',bytes:content.byteLength});
  assert.equal(f.cards[1].receiptId,undefined);
  assert.deepEqual(f.cardDenials,[[foreign,file,output,errorOutput],[foreign,file,output,errorOutput]]);
  assert.deepEqual(f.checkpoints.at(-1),['batch',savedReceipt(f.op,foreign).proof,'saved']);
  assert.equal(f.receipts(),undefined);
  assert.equal(f.receiptWrites,0);
  assert.doesNotMatch(JSON.stringify([f.reports,f.notices,f.approvals]),/private result/);
});

test('an untracked result never requests a file from a mismatched, unbound, or denied item response',async()=>{
  for(const invalid of [
    {id:batch},{input_file_id:'not-a-file-id'},{endpoint:'/v1/search'},{completion_window:'48h'},
    {error:{message:secret}},{allowed:false},
  ]){
    const f=fixtures({request:async()=>state({id:foreign,status:'completed',output_file_id:output,...invalid})});
    await f.run(`result ${foreign} result.jsonl`);
    assert.deepEqual(requestMethods(f),[[`batches/${foreign}`,'GET']]);
    assert.deepEqual([f.approvals,f.saves,f.checkpoints],[[],[],[]]);
    assert.deepEqual(f.notices,['The gateway did not return a matching batch status.']);
  }
  for(const [mode,command,attachment] of [
    ['result',`result ${foreign} result.jsonl`,{output_file_id:file}],
    ['error',`result ${foreign} result.jsonl --errors`,{error_file_id:file}],
  ] as const){
    const f=fixtures({request:async()=>state({id:foreign,status:'completed',...attachment})});
    await f.run(command);
    assert.deepEqual(requestMethods(f),[[`batches/${foreign}`,'GET']]);
    assert.deepEqual([f.approvals,f.saves],[[],[]]);
    assert.match(f.notices.at(-1)!,new RegExp(`no ${mode} file available`));
  }
});

test('untracked cancellation sends one approved POST and requires a matching batch, file, and endpoint acknowledgement',async()=>{
  for(const [reason,change] of [
    ['matching',{}],['pending',{status:'cancelling'}],['wrong ID',{id:batch}],['wrong file',{input_file_id:output}],['wrong endpoint',{endpoint:'/v1/embeddings'}],
    ['lost reply',undefined],
  ] as const){
    const f=fixtures({cards:true,request:async path=>{
      if(path===`batches/${foreign}`){assert.deepEqual(f.approvals,[]);return state({id:foreign,status:'in_progress'});}
      assert.equal(path,`batches/${foreign}/cancel`);
      assert.equal(f.approvals.length,1);
      if(!change)throw new GatewayError(secret,'network');
      return state({id:foreign,status:'cancelled',...change});
    }});
    await f.run(`cancel ${foreign}`);
    assert.deepEqual(requestMethods(f),[[`batches/${foreign}`,'GET'],[`batches/${foreign}/cancel`,'POST']],reason);
    const expected=reason==='matching'?`Batch ${foreign}: cancelled. Cancellation is not a refund.`:
      reason==='pending'?`Batch ${foreign}: cancelling. The gateway has not confirmed cancellation yet.`:
      `Cancellation was not confirmed. Use /omniroute jobs batches status ${foreign} before trying again.`;
    assert.deepEqual(f.notices,[expected],reason);
    assert.deepEqual(f.cards,[],reason);
    assert.deepEqual(f.checkpoints.map(parts=>parts[2]),reason==='matching'?['in_progress','cancelled']:
      reason==='pending'?['in_progress','cancelling']:['in_progress'],reason);
    assert.equal(f.receipts(),undefined,reason);
    assert.equal(f.receiptWrites,0,reason);
  }
});

test('untracked cancellation stops at the item GET for a terminal or already cancelling batch',async()=>{
  for(const status of ['completed','expired','cancelled','failed','cancelling']){
    const f=fixtures({cards:true,request:async()=>state({id:foreign,status})});
    await f.run(`cancel ${foreign}`);
    assert.deepEqual(f.cards,[]);
    assert.deepEqual(requestMethods(f),[[`batches/${foreign}`,'GET']]);
    assert.deepEqual(f.approvals,[]);
    assert.deepEqual(f.notices,[`Batch ${foreign} is ${status}; no cancellation request was sent.`]);
  }
});

test('decline, scope loss, or loss of an originally tracked proof prevents a typed second request',async()=>{
  for(const action of ['result','cancel'] as const)for(const outcome of ['declined','stale','receipt removed'] as const){
    const f=fixtures({request:async()=>state({id:foreign,status:'in_progress',output_file_id:output}),approve:()=>{
      if(outcome==='stale')f.invalidate();
      if(outcome==='receipt removed')f.setReceipts([]);
      return outcome!=='declined';
    }});
    if(outcome==='receipt removed')f.setReceipts([savedReceipt(f.op,foreign)]);
    await f.run(`${action} ${foreign}${action==='result'?' result.jsonl':''}`);
    assert.equal(f.approvals.length,1,outcome);
    assert.deepEqual(requestMethods(f),[[`batches/${foreign}`,'GET']],outcome);
    assert.deepEqual(f.saves,[],outcome);
    assert.equal(f.receiptWrites,0,outcome);
  }
});

test('an untracked watch never reads before consent and stops on gateway ownership refusal',async()=>{
  for(const approve of [false,true]){
    const f=fixtures({approve,request:async()=>{throw new GatewayError(secret,'http',404);}});
    const watch=nativeWatch(f.op);
    await f.run(`watch ${foreign}`);
    assert.equal(f.approvals.length,1);
    assert.deepEqual(f.calls,[]);
    if(!approve){assert.deepEqual(watch.labels,[]);continue;}
    await assert.rejects(watch.start(),{message:/no matching, readable remote status; check ownership and retention/});
    assert.deepEqual(requestMethods(f),[[`batches/${foreign}`,'GET']]);
    assert.deepEqual([watch.progress,f.checkpoints],[[],[]]);
    assert.equal(f.receiptWrites,0);
  }
});

test('status reads once and reports request counts without arbitrary gateway metadata',async()=>{
  const f=fixtures({request:async path=>{
    if(path==='files')return upload;
    if(path==='batches')return state();
    assert.equal(path,`batches/${batch}`);
    return state({status:'in_progress',request_counts:{total:4,completed:2,failed:1},
      errors:{data:[{message:'private upstream error'}]},metadata:{name:'private batch metadata'}});
  }});
  await f.run('submit test.jsonl');
  await f.run(`status ${batch}`);
  assert.deepEqual(f.calls.map(([path,options])=>[path,options?.method??'GET']),[['files','POST'],['batches','POST'],[`batches/${batch}`,'GET']]);
  assert.deepEqual(f.reports.at(-1)?.rows,[{cells:[batch,'in_progress','4','2','1','—','—']}]);
  assert.doesNotMatch(JSON.stringify([f.reports,f.notices,f.receipts()]),/private upstream error|private batch metadata/);
});

test('result preflights the output and downloads only the receipt batch’s chosen file after approval',async()=>{
  const content=Buffer.from('{"id":"batch_req_01","custom_id":"request-1","response":{"status_code":200,"body":{"text":"private result"}},"error":null}\n');
  const f=fixtures({cards:true,request:async path=>{
    switch(path){
      case 'files':return upload;
      case 'batches':return state();
      case `batches/${batch}`:return state({status:'completed',output_file_id:output});
      case `files/${output}/content`:return content;
      default:assert.fail(`Unexpected request ${path}`);
    }
  }});
  await f.run('submit test.jsonl');
  f.existing.add('exists.jsonl');
  await f.run(`result ${batch} exists.jsonl`);
  assert.equal(f.calls.length,2);
  await f.run(`result ${batch} "results export.jsonl"`);
  assert.deepEqual(f.calls.slice(2).map(([path])=>path),[`batches/${batch}`,`files/${output}/content`]);
  assert.equal(f.calls.at(-1)?.[1]?.response,'bytes');
  assert.match(f.approvals.at(-1)![1],/results export\.jsonl/);
  assert.deepEqual(f.saves,[['results export.jsonl',content]]);
  assert.equal(f.cards.length,1);
  assert.partialDeepStrictEqual(f.cards[0],{kind:'batch',status:'completed',receiptId:savedReceipt(f.op,batch).proof.slice(0,12),
    path:'./results export.jsonl',bytes:content.byteLength});
  assert.ok(Number.isSafeInteger(f.cards[0].elapsedMs) && f.cards[0].elapsedMs!>=0);
  assert.deepEqual(f.cardDenials,[[batch,file,output]]);
  assert.doesNotMatch(JSON.stringify(f.cards),/private result|file-|batch_|counts/);
  assert.doesNotMatch(f.notices.join(' '),/Saved batch results/);
  assert.doesNotMatch(JSON.stringify([f.reports,f.notices,f.approvals,f.receipts()]),/private result/);
});

test('declining error output does not disclose it or create a local file',async()=>{
  const f=fixtures({approve:title=>title.startsWith('Submit'),request:async path=>{
    switch(path){
      case 'files':return upload;
      case 'batches':return state();
      case `batches/${batch}`:return state({status:'completed',error_file_id:output});
      default:assert.fail(`Unexpected request ${path}`);
    }
  }});
  await f.run('submit test.jsonl');
  await f.run(`result ${batch} errors.jsonl --errors`);
  assert.match(f.approvals.at(-1)![1],/error file/);
  assert.deepEqual(f.calls.map(([path])=>path),['files','batches',`batches/${batch}`]);
  assert.deepEqual(f.saves,[]);
});

test('cancel is an explicit POST and a lost acknowledgement instructs a status check, without replay',async()=>{
  const f=fixtures({request:async path=>{
    switch(path){
      case 'files':return upload;
      case 'batches':return state();
      case `batches/${batch}`:return state({status:'in_progress'});
      case `batches/${batch}/cancel`:throw new Error(secret);
      default:assert.fail(`Unexpected request ${path}`);
    }
  }});
  await f.run('submit test.jsonl');
  await f.run(`cancel ${batch}`);
  assert.deepEqual(f.calls.slice(2).map(([path,options])=>[path,options?.method??'GET']),[[`batches/${batch}`,'GET'],[`batches/${batch}/cancel`,'POST']]);
  assert.match(f.approvals.at(-1)![1],/charge/i);
  assert.match(f.notices.at(-1)!,/status/);
});

test('terminal batch submission and status add cards without replacing tracking instructions or status reports',async()=>{
  const f=fixtures({cards:true,request:async path=>path==='files'?upload:state({status:path==='batches'?'completed':'expired'})});
  const receiptId=savedReceipt(f.op,batch).proof.slice(0,12);
  await f.run('submit test.jsonl');
  assert.deepEqual(f.cards,[{kind:'batch',status:'completed',modelId:model,receiptId}]);
  assert.ok(f.notices.some(message=>message.startsWith(`Batch ${batch} submitted.`)));
  await f.run(`status ${batch}`);
  assert.deepEqual(f.cards[1],{kind:'batch',status:'expired',receiptId});
  assert.deepEqual(f.reports[0].rows[0].cells.slice(0,2),[batch,'expired']);
});

test('failed batch publication has no card; a nonterminal output keeps the legacy save notice',async()=>{
  const content=Buffer.from('{"id":"batch_req_01","custom_id":"request-1","response":{"status_code":200,"body":{}}}\n');
  for(const status of ['completed','in_progress']){
    const f=fixtures({cards:true,request:async path=>path===`batches/${batch}`?state({status,output_file_id:output}):content});
    f.setReceipts([savedReceipt(f.op,batch)]);
    if(status==='completed')f.op.save=async()=>{throw new Error('Publication failed');};
    await f.run(`result ${batch} result.jsonl`);
    if(status==='completed'){
      assert.deepEqual(f.saves,[]);
      assert.equal(f.noticeLevels.at(-1),'warning');
      assert.match(f.notices.at(-1)??'',/batch operation could not be completed/);
    }else{
      assert.deepEqual(f.saves,[['result.jsonl',content]]);
      assert.ok(f.notices.includes('Saved batch results to result.jsonl.'));
    }
    assert.deepEqual(f.cards,[]);
  }
});

test('the result action stops when a status response names another input file',async()=>{
  const f=fixtures({cards:true,request:async path=>{
    switch(path){
      case 'files':return upload;
      case 'batches':return state();
      case `batches/${batch}`:return state({input_file_id:output,status:'completed',output_file_id:file});
      default:assert.fail(`Unexpected request ${path}`);
    }
  }});
  await f.run('submit test.jsonl');
  await f.run(`result ${batch} output.jsonl`);
  assert.equal(f.approvals.length,1);
  assert.equal(f.calls.length,3);
  assert.deepEqual(f.saves,[]);
  assert.deepEqual(f.cards,[]);
});

test('delete-completed sweeps key-scoped completed batches after idle TUI confirmation',async()=>{
  const f=fixtures({request:async(path,opts)=>{
    assert.equal(path,'batches/delete-completed');
    assert.equal(opts?.method,'DELETE');
    return {deleted:true,deletedBatches:3,deletedFiles:5,hasMore:true};
  }});
  await f.run('delete-completed');
  assert.equal(f.approvals.length,1);
  assert.equal(f.calls.length,1);
  assert.equal(f.reports.length,1);
  assert.deepEqual(f.reports[0].rows[0].cells,['Yes','3','5','Yes']);
  assert.match(f.reports[0].notes?.join(' ')??'',/delete-completed again/);
});
