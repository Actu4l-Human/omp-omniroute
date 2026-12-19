import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import test from 'node:test';
import type {ExtensionAsyncJobRunContext} from '@oh-my-pi/pi-coding-agent';
import {MonitorManager} from '../src/background.ts';
import {mapCatalog,readConfig} from '../src/catalog.ts';
import {GatewayError} from '../src/gateway.ts';
import {jobCommands} from '../src/jobs.ts';
import type {Operation,OperationReport} from '../src/operations.ts';
import type {Registration} from '../src/registration.ts';

const model='vendor/chat-model',responses='vendor/responses-model';
const id='01234567-89ab-4cde-8fab-0123456789ab',otherId='01234567-89ab-4cde-8fab-0123456789ac';
const secret='fixture-effective-key',prompt='A standalone private prompt.';
const expiresAt=new Date(Date.now()+60*60_000).toISOString();
const pending={recovery:{id,state:'pending',expiresAt,poll:'https://private.invalid/untrusted'}};
const drain=()=>{const {promise,resolve}=Promise.withResolvers<void>();setImmediate(resolve);return promise;};
const completion={object:'chat.completion',choices:[{index:0,finish_reason:'stop',message:{role:'assistant',content:'Private \u001b[31manswer\u001b[0m\nSecond line.',reasoning_content:'Hidden reasoning'}}],usage:{cost:0.125}};
const row=(id:string,api_format:string)=>({id,root:id.split('/')[1],owned_by:'vendor',api_format,input_modalities:['text'],pricing:{input:1,output:2}});

type RequestOptions=NonNullable<Parameters<Operation['request']>[1]>;
function fixture({key=secret,base='https://example.test/v1',receipts={},noLog=false,sessionTag,rows=[row(model,'chat'),row(responses,'responses')]}:{
  key?:string;base?:string;receipts?:{value?:unknown};noLog?:boolean;sessionTag?:string;rows?:Record<string,unknown>[];
}={}){
  let current=true,interactive=true,plan=false,fresh=true;
  let confirm=()=>true,readInput=()=>prompt;
  const config=readConfig({OMNIROUTE_BASE_URL:base,OMNIROUTE_JOBS:'true'});
  const controller=new AbortController();
  const catalog=mapCatalog({data:rows},config,{},true);
  const requests:{path:string;options:RequestOptions}[]=[],notices:string[]=[],approvals:string[]=[],costs:unknown[]=[];
  const reports:{data:OperationReport;options:unknown}[]=[];
  let reads=0,beforeDispatch=()=>{};
  let reply=(_path:string,options:RequestOptions)=>{options.onRecoveryResponse?.(202,false);return pending as unknown;};
  const stopped:string[]=[],progress:string[]=[];
  type JobRunner=Parameters<NonNullable<Operation['ctx']['startAsyncJob']>>[1];
  const jobs=new Map<string,JobRunner>();
  const terminal={ui:{custom(){}},sessionModes:{getState:()=>({plan:{status:plan?'active':'inactive'}})}};
  const op={ctx:terminal,config:{...config,noLog},catalog,signal:controller.signal,
    current:()=>current,catalogCurrent:()=>fresh,get interactive(){return interactive;},sessionTag,
    hash:(value:string)=>createHmac('sha256',key).update(JSON.stringify([base,value])).digest('hex'),
    hasSecret:(value:string)=>value.includes(key),safe:(value:unknown)=>String(value).replaceAll(key,'[redacted]'),
    input:async()=>{reads++;return readInput();},confirm:async(title:string,text:string)=>{approvals.push(`${title} ${text}`);return confirm();},
    notify:(message:string)=>notices.push(message),
    report:async(data:OperationReport,options:unknown)=>{reports.push({data,options});},recordCost:(data:unknown)=>costs.push(data),
    request:async(path:string,options:RequestOptions,ready?:()=>boolean)=>{
      beforeDispatch();
      if(ready && !ready())throw new GatewayError('Unsent','config');
      requests.push({path,options});return reply(path,options);
    },
    store:{read:async(name:string)=>{assert.equal(name,'recoveries');return receipts.value;},
      update:async(name:string,change:(old:unknown)=>unknown)=>{
        assert.equal(name,'recoveries');receipts.value=JSON.parse(JSON.stringify(change(receipts.value)));
      }},
    resultCard:async()=>{assert.fail('Recovery must not send a transcript card');},
  } as unknown as Operation;
  const run=(args:string)=>jobCommands[0].run(op,args);
  return {op,run,receipts,requests,notices,approvals,reports,costs,stopped,progress,get reads(){return reads;},
    setPlan:()=>{plan=true;},setHeadless:()=>{interactive=false;},retire:()=>{current=false;},stale:()=>{fresh=false;},
    confirm:(fn:()=>boolean)=>{confirm=fn;},input:(fn:()=>string)=>{readInput=fn;},response:(fn:typeof reply)=>{reply=fn;},
    beforeDispatch:(fn:()=>void)=>{beforeDispatch=fn;},
    complete:()=>{reply=(_path,options)=>{options.onRecoveryResponse?.(200,true);return completion;};},
    watch(){
      Object.assign(op.ctx,{mode:'tui',hasUI:true,agent:{kind:'main',id:'main'},cwd:'/fixture',
        sessionManager:{getSessionId:()=> 'fixture-session'},modelRegistry:{},
        startAsyncJob(_label:string,work:JobRunner){
          const nativeId=`job-${jobs.size+1}`;jobs.set(nativeId,work);return nativeId;
        },cancelAsyncJob(nativeId:string){stopped.push(nativeId);return true;}});
      Object.assign(op.config,{backgroundJobs:true});
      const provider={inspection:{binding:Symbol(),diagnosticSignal:controller.signal},state:{config:op.config},
        wireSessionId:()=> 'fixture-session',ownsSource:()=>current} as unknown as Registration;
      Object.assign(op,{resume:(signal:AbortSignal,work:(fresh:Operation)=>Promise<unknown>)=>work({...op,signal}),
        monitors:new MonitorManager(provider)});
      return {run:(nativeId:string)=>{
        const work=jobs.get(nativeId);assert.ok(work,'expected an approved status monitor');
        const job={jobId:nativeId,signal:controller.signal,async reportProgress(message:string){progress.push(message);}};
        return work(job as ExtensionAsyncJobRunContext);
      }};
    },
  };
}

test('standalone recovery sends only private input and shows an accepted ticket only in the private viewer',async()=>{
  const tag='omp-0123456789abcdef0123456789abcdef',f=fixture({sessionTag:tag});
  await f.run(`recovery start ${model}`);
  assert.equal(f.reads,1);
  assert.equal(f.requests.length,1);
  const {path,options}=f.requests[0];
  assert.equal(path,'chat/completions');assert.equal(options.method,'POST');
  assert.deepEqual(options.body,{model,stream:false,messages:[{role:'user',content:prompt}]});
  assert.equal(options.recovery?.session,tag);
  assert.match(options.recovery?.turn??'',/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  assert.match(f.approvals[0],/may execute (?:this request )?later/i);
  assert.match(f.approvals[0],/encrypted.*24 hours/i);
  assert.match(f.approvals[0],/charges|billable/i);
  assert.doesNotMatch(JSON.stringify([f.approvals,f.receipts,f.notices]),/standalone private prompt|01234567-89ab|private\.invalid/);
  assert.deepEqual(f.reports[0]?.options,{private:true});
  assert.match(JSON.stringify(f.reports[0]?.data),new RegExp(id));
  await f.run('recoveries');
  assert.match(JSON.stringify(f.reports.at(-1)?.data),/pending/);
  assert.doesNotMatch(JSON.stringify(f.reports.at(-1)?.data),new RegExp(id));
});

test('Responses uses one user message and a fresh pre-chat attribution tag',async()=>{
  const f=fixture();await f.run(`recovery start ${responses}`);
  assert.equal(f.requests[0]?.path,'responses');
  assert.deepEqual(f.requests[0].options.body,{model:responses,stream:false,input:[{role:'user',content:prompt}]});
  assert.match(f.requests[0].options.recovery?.session??'',/^omp-[a-f0-9]{32}$/);
});

test('refusals and scope or plan changes send no prompts and do not retry a lost POST',async()=>{
  const headless=fixture();headless.setHeadless();await headless.run(`recovery start ${model}`);
  const noLog=fixture({noLog:true});await noLog.run(`recovery start ${model}`);
  const planning=fixture();planning.setPlan();await planning.run(`recovery start ${model}`);
  const extra=fixture();await extra.run(`recovery start ${model} should-not-leak`);
  const stale=fixture();stale.stale();await stale.run(`recovery start ${model}`);
  for(const f of [headless,noLog,planning,extra,stale])assert.equal(f.reads,0);
  const expired=fixture();expired.confirm(()=>{expired.stale();return true;});await expired.run(`recovery start ${model}`);
  const switched=fixture();switched.confirm(()=>{switched.retire();return true;});await switched.run(`recovery start ${model}`);
  const nowPlanning=fixture();nowPlanning.confirm(()=>{nowPlanning.setPlan();return true;});await nowPlanning.run(`recovery start ${model}`);
  const declined=fixture();declined.confirm(()=>false);await declined.run(`recovery start ${model}`);
  const oversized=fixture();oversized.input(()=>'x'.repeat(16_385));await oversized.run(`recovery start ${model}`);
  const credentials=fixture();credentials.input(()=>`private ${secret}`);await credentials.run(`recovery start ${model}`);
  for(const f of [headless,noLog,planning,extra,stale,expired,switched,nowPlanning,declined,oversized,credentials])assert.deepEqual(f.requests,[]);
  assert.doesNotMatch(extra.notices.join(' '),/should-not-leak/);
  const lost=fixture();lost.response(()=>{throw new GatewayError('private upstream error','unreachable');});
  await lost.run(`recovery start ${model}`);
  assert.equal(lost.requests.length,1);
  assert.match(lost.notices.join(' '),/before (retrying|resubmitting)|do not resubmit/i);
  assert.doesNotMatch(lost.notices.join(' '),/private upstream error/);
});

test('recovery rejects dynamic, duplicate, non-text and native Messages rows before accepting input',async()=>{
  for(const rows of [
    [{...row(model,'chat'),dynamic:true}],
    [row(model,'chat'),row(model,'chat')],
    [{...row(model,'chat'),input_modalities:['image']}],
    [{...row(model,'chat'),supported_endpoints:['messages']}],
    [{...row(model,'chat'),custom:true}],
    [{...row(model,'chat'),root:'different-root'}],
    [{...row(model,'chat'),owned_by:'combo'}],
  ]){
    const f=fixture({rows});await f.run(`recovery start ${model}`);assert.equal(f.reads,0,JSON.stringify(rows));
    assert.deepEqual(f.requests,[]);
  }
});

test('only tracked IDs are polled and completed output is disclosed only after explicit private result approval',async()=>{
  const f=fixture();await f.run(`recovery start ${model}`);f.reports.length=0;f.complete();
  for(const stranger of [fixture({key:'other-key',receipts:f.receipts}),fixture({base:'https://other.test/v1',receipts:f.receipts}),fixture()]){
    for(const action of ['status','watch','result','cancel'])await stranger.run(`recovery ${action} ${id}`);
    assert.deepEqual(stranger.requests,[]);assert.deepEqual(stranger.approvals,[]);
  }
  await f.run(`recovery status ${otherId}`);
  await f.run(`recovery status ${id}`);
  assert.equal(f.requests.length,2);
  assert.match(JSON.stringify(f.reports),/completed/);
  assert.doesNotMatch(JSON.stringify([f.reports,f.notices,f.receipts]),/Private.*answer|Second line|Hidden reasoning/);
  f.confirm(()=>false);await f.run(`recovery result ${id}`);assert.equal(f.requests.length,2);
  f.confirm(()=>true);await f.run(`recovery result ${id}`);await f.run(`recovery result ${id}`);
  assert.ok(f.requests.slice(1).every(request=>request.path===`quota-recoveries/${id}` && request.options.method==='GET'));
  assert.equal(f.costs.length,1);assert.doesNotMatch(JSON.stringify(f.costs),/Private.*answer/);
  assert.deepEqual(f.reports.at(-1)?.options,{private:true});
  assert.match(JSON.stringify(f.reports.at(-1)?.data),/Private answer\\nSecond line/);
  assert.doesNotMatch(JSON.stringify(f.reports.at(-1)?.data),/Hidden reasoning|\\u001b/);
});

test('operators can enter the ticket in a private dialog instead of command history',async()=>{
  const f=fixture();await f.run(`recovery start ${model}`);f.complete();f.reports.length=0;
  f.input(()=>id);
  await f.run('recovery result');
  assert.equal(f.requests.at(-1)?.path,`quota-recoveries/${id}`);
  assert.equal(f.reports[0]?.options?.private,true);
  assert.doesNotMatch(JSON.stringify([f.notices,f.approvals,f.receipts]),new RegExp(id));
  f.input(()=>{f.setPlan();return id;});
  await f.run('recovery cancel');
  assert.equal(f.requests.length,2);
});

test('unproven completion cannot be billed, and existing direct results have no recovery receipt',async()=>{
  const planned=fixture();await planned.run(`recovery start ${model}`);planned.reports.length=0;
  planned.response((_path,options)=>{options.onRecoveryResponse?.(200,false);return completion;});
  await planned.run(`recovery result ${id}`);
  assert.deepEqual(planned.costs,[]);assert.doesNotMatch(JSON.stringify(planned.reports),/Private.*answer/);
  planned.response((_path,options)=>{options.onRecoveryResponse?.(200,true);return {object:'list',usage:{cost:500}};});
  await planned.run(`recovery status ${id}`);assert.deepEqual(planned.costs,[]);
  const direct=fixture();direct.response((_path,options)=>{options.onRecoveryResponse?.(200,false);return completion;});
  await direct.run(`recovery start ${model}`);
  assert.equal(direct.receipts.value,undefined);assert.deepEqual(direct.costs,[]);
  assert.deepEqual(direct.reports[0]?.options,{private:true});
  assert.match(JSON.stringify(direct.reports[0]?.data),/Private answer/);
});

test('Responses recovery renders bounded assistant text without reasoning or credential echoes',async()=>{
  const f=fixture();await f.run(`recovery start ${responses}`);
  const result=(text:string)=>({object:'response',status:'completed',output:[
    {type:'reasoning',content:[{type:'output_text',text:'Hidden reasoning'}]},
    {type:'message',role:'assistant',content:[{type:'output_text',text}]},
    {type:'message',role:'user',content:[{type:'output_text',text:'Hidden user echo'}]},
  ]});
  f.response((_path,options)=>{options.onRecoveryResponse?.(200,true);return result(`Assistant result ${'a'.repeat(16_384)} outside preview`);});
  await f.run(`recovery result ${id}`);
  assert.match(JSON.stringify(f.reports.at(-1)?.data),/Assistant result/);
  assert.doesNotMatch(JSON.stringify(f.reports.at(-1)?.data),/Hidden reasoning|Hidden user echo|outside preview/);
  const count=f.reports.length;
  f.response((_path,options)=>{options.onRecoveryResponse?.(200,true);return result(`Blind echo: ${secret}`);});
  await f.run(`recovery result ${id}`);
  assert.equal(f.reports.length,count);
  assert.doesNotMatch(JSON.stringify([f.notices,f.receipts]),new RegExp(secret));
});

test('an immediate answer withheld after plan mode starts warns about the possible charge without disclosing text',async()=>{
  const f=fixture();
  f.response((_path,options)=>{options.onRecoveryResponse?.(200,false);f.setPlan();return completion;});
  await f.run(`recovery start ${model}`);
  assert.equal(f.requests.length,1);
  assert.deepEqual(f.reports,[]);
  assert.match(f.notices.join(' '),/do not resubmit/i);
  assert.doesNotMatch(f.notices.join(' '),/answer.*Second line|Hidden reasoning/);
});

test('a surrogate pair at the private preview limit is clipped without stalling or splitting a character',async()=>{
  const f=fixture();
  const prefix='a'.repeat(4095)+'𐐀'+'b'.repeat(16383-4097);
  f.response((_path,options)=>{
    options.onRecoveryResponse?.(200,false);
    return {object:'chat.completion',choices:[{message:{role:'assistant',content:prefix+'𐐀end'}}]};
  });
  await f.run(`recovery start ${model}`);
  const result=f.reports[0].data.rows[0].details!;
  assert.equal(result.join(''),prefix);
  assert.ok(result.every(part=>part.isWellFormed() && part.length<=4096));
  assert.match(f.reports[0].data.notes![0],/clipped/);
});

test('malformed acceptance cannot establish a recovery receipt',async()=>{
  for(const [status,payload] of [
    [200,pending],
    [202,{recovery:{id:{toString(){assert.fail('Parsed objects must not be turned into request paths');}},state:'pending',expiresAt}}],
    [202,{recovery:{id:id.toUpperCase(),state:'pending',expiresAt}}],
    [202,{recovery:{id,state:'pending',expiresAt:'2099-02-30T00:00:00.000Z'}}],
  ] as const){
    const f=fixture();
    f.response((_path,options)=>{options.onRecoveryResponse?.(status,false);return payload;});
    await f.run(`recovery start ${model}`);
    await f.run(`recovery status ${id}`);
    assert.equal(f.requests.length,1);assert.equal(f.receipts.value,undefined);assert.deepEqual(f.reports,[]);
  }
});

test('losing the receipt or entering plan mode during consent prevents private GET and DELETE',async()=>{
  for(const [action,change] of [['result','receipt'],['cancel','receipt'],['result','plan'],['cancel','plan']] as const){
    const f=fixture();await f.run(`recovery start ${model}`);
    f.confirm(()=>{if(change==='receipt')f.receipts.value=undefined;else f.setPlan();return true;});
    await f.run(`recovery ${action} ${id}`);
    assert.equal(f.requests.length,1);assert.equal(f.reports.length,1);
  }
});

test('a foreground read is not dispatched if the terminal becomes busy during request admission',async()=>{
  const f=fixture();await f.run(`recovery start ${model}`);
  f.beforeDispatch(f.setHeadless);
  await f.run(`recovery status ${id}`);
  assert.equal(f.requests.length,1);
});

test('multiple completed reads account one charge for a tracked recovery',async()=>{
  const f=fixture();await f.run(`recovery start ${model}`);f.complete();
  await Promise.all([f.run(`recovery status ${id}`),f.run(`recovery status ${id}`)]);
  assert.equal(f.requests.length,3);
  assert.deepEqual(f.costs,[{usage:{cost:0.125}}]);
});

test('a stale completed read cannot publish or charge another session',async()=>{
  const f=fixture();await f.run(`recovery start ${model}`);
  f.response((_path,options)=>{options.onRecoveryResponse?.(200,true);f.retire();return completion;});
  await f.run(`recovery result ${id}`);
  assert.equal(f.reports.length,1);assert.deepEqual(f.costs,[]);
  assert.match(JSON.stringify(f.receipts),/pending/);
});

test('watch observes a completed recovery without releasing private result text',async()=>{
  const f=fixture();await f.run(`recovery start ${model}`);const watcher=f.watch();
  await f.run(`recovery watch ${id}`);f.complete();
  const outcome=await watcher.run('job-1');
  assert.doesNotMatch(JSON.stringify([outcome,f.progress,f.notices]),/Private.*answer|Hidden reasoning|01234567-89ab/);
  assert.match(outcome,/completed.*Private output was discarded/);
  assert.equal(f.requests[1]?.options.method,'GET');assert.equal(f.costs.length,1);
});

test('quota recovery watch honors Retry-After without resending private input',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const f=fixture();await f.run(`recovery start ${model}`);const watcher=f.watch();
  await f.run(`recovery watch ${id}`);
  f.response(()=>{throw new GatewayError('private','http',429,undefined,undefined,20);});
  const done=watcher.run('job-1');
  await drain();f.complete();t.mock.timers.tick(19_999);await drain();assert.equal(f.requests.length,2);
  t.mock.timers.tick(1);assert.match(await done,/completed/);
  assert.deepEqual(f.requests.map(({options})=>options.method),['POST','GET','GET']);
  assert.equal(f.costs.length,1);
});

test('cancellation stops only the exact monitor after matching acknowledgement',async()=>{
  const f=fixture();await f.run(`recovery start ${model}`);
  f.response((_path,options)=>{options.onRecoveryResponse?.(202,false);return {recovery:{...pending.recovery,id:otherId}};});
  await f.run(`recovery start ${model}`);f.watch();
  await f.run(`recovery watch ${id}`);await f.run(`recovery watch ${otherId}`);
  f.confirm(()=>false);await f.run(`recovery cancel ${id}`);assert.equal(f.requests.length,2);
  f.confirm(()=>true);
  f.response((_path,options)=>{options.onRecoveryResponse?.(200,false);return {recovery:{id:otherId,state:'cancelled'}};});
  await f.run(`recovery cancel ${id}`);assert.deepEqual(f.stopped,[]);
  f.response((_path,options)=>{options.onRecoveryResponse?.(200,false);return {recovery:{id,state:'cancelled'}};});
  await f.run(`recovery cancel ${id}`);
  assert.deepEqual(f.requests.slice(2).map(({path,options})=>[path,options.method,options.body]),[
    [`quota-recoveries/${id}`,'DELETE',undefined],[`quota-recoveries/${id}`,'DELETE',undefined],
  ]);
  assert.deepEqual(f.stopped,['job-1']);
  assert.doesNotMatch(JSON.stringify(f.notices),new RegExp(id));
});

test('an early cancelled status does not deliver before the explicit delete is acknowledged',async()=>{
  const f=fixture(),reply=Promise.withResolvers<unknown>(),started=Promise.withResolvers<void>();
  await f.run(`recovery start ${model}`);const watcher=f.watch();
  await f.run(`recovery watch ${id}`);
  const terminal={recovery:{id,state:'cancelled'}};
  f.response((_path,options)=>{
    options.onRecoveryResponse?.(200,false);
    if(options.method==='DELETE'){started.resolve();return reply.promise;}
    return terminal;
  });
  const cancel=f.run(`recovery cancel ${id}`);await started.promise;
  const done=assert.rejects(watcher.run('job-1'),/stopped locally.*confirmed remote cancellation/i);
  await drain();assert.deepEqual(f.progress,[]);
  reply.resolve(terminal);await cancel;await done;
  assert.equal(f.notices.filter(notice=>/Quota recovery cancelled/i.test(notice)).length,1);
  assert.deepEqual(f.stopped,['job-1']);
});

test('cancelled quota recovery withholds charge and terminal delivery from an in-flight completion',async()=>{
  const f=fixture(),late=Promise.withResolvers<unknown>(),evidence:unknown[]=[];
  Object.assign(f.op,{observeTerminal:(_target:string,receipt:unknown)=>evidence.push(receipt)});
  await f.run(`recovery start ${model}`);const watcher=f.watch();
  await f.run(`recovery watch ${id}`);
  f.response((_path,options)=>{
    if(options.method==='DELETE'){
      options.onRecoveryResponse?.(200,false);return {recovery:{id,state:'cancelled'}};
    }
    options.onRecoveryResponse?.(200,true);return late.promise;
  });
  const done=assert.rejects(watcher.run('job-1'),/stopped locally.*confirmed remote cancellation/i);
  await drain();await f.run(`recovery cancel ${id}`);
  late.resolve(completion);await done;
  assert.equal(f.notices.filter(notice=>/Quota recovery cancelled/i.test(notice)).length,1);
  assert.deepEqual(f.costs,[]);
  assert.partialDeepStrictEqual(evidence,[{operation:'job',outcome:'cancelled',route:{transport:'openai-completions'}}]);
  assert.match(JSON.stringify(f.receipts),/cancelled/);
  assert.doesNotMatch(JSON.stringify([evidence,f.notices,f.progress]),/01234567-89ab|Hidden reasoning|private.*answer/i);
});
