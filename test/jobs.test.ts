import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import type {ExtensionAsyncJobRunContext,ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import {MonitorManager} from '../src/background.ts';
import test from 'node:test';
import {asRecord,GatewayError} from '../src/gateway.ts';
import {jobCommands} from '../src/jobs.ts';
import type {Operation,OperationReport} from '../src/operations.ts';
import type {Registration} from '../src/registration.ts';
import {projectResultCard,type ResultCardDetails} from '../src/result-cards.ts';

const publicModel='openai/gpt-6.2-sol';
const appModel='cxa/gpt-6.2-sol';
const publicId='resp_abcDEF0123456789';
const appId='resp_codex_0123456789abcdef01234567';
const prompt='A private prompt for the background job';
const secret='sk-example-credential-only';
const live={id:appId,object:'response',status:'in_progress',model:appModel,usage:null,output:[],
  metadata:{persistent_mode:true,transport:'codex-app-server',turn_id:'turn_active'}};
const queued={id:publicId,object:'response',status:'queued',model:publicModel,output:[]};

function fixture(options:{
  key?:string; origin?:string; noLog?:boolean; catalogCurrent?:()=>boolean; current?:()=>boolean;
  interactive?:()=>boolean;
  approve?:boolean|(()=>boolean); receipt?:{value?:unknown}; input?:string; cards?:boolean;
  reply?:(path:string,options:Parameters<Operation['request']>[1])=>unknown;
}={}) {
  const receipt:{value?:unknown}=options.receipt??{};
  const reports:OperationReport[]=[], messages:string[]=[], confirmations:string[]=[];
  const requests:{path:string; method:string; body:unknown}[]=[], files:[string,string][]=[];
  const verified:string[]=[], costs:unknown[]=[];
  const cards:ResultCardDetails[]=[],cardDenials:(readonly string[])[]=[];
  const metadata=new Map([
    [publicModel,{kind:'chat',raw:{id:publicModel,root:'gpt-6.2-sol',owned_by:'openai'}}],
    [appModel,{kind:'chat',raw:{id:appModel,root:'gpt-6.2-sol',owned_by:'codex-app-server'}}],
    ['cxa/gpt-6.2-sol-high',{kind:'chat',raw:{id:'cxa/gpt-6.2-sol-high',root:'gpt-6.2-sol',owned_by:'codex-app-server'}}],
    ['cx/gpt-6.2-sol',{kind:'chat',raw:{id:'cx/gpt-6.2-sol',root:'gpt-6.2-sol',owned_by:'codex'}}],
    ['openai/combo',{kind:'chat',raw:{id:'openai/combo',root:'combo',owned_by:'combo'}}],
  ]);
  const op={
    catalog:{metadata},config:{noLog:options.noLog??false},signal:new AbortController().signal,
    current:options.current??(()=>true),catalogCurrent:options.catalogCurrent??(()=>true),
    get interactive(){return options.interactive?.()??false;},
    hash:(value:string)=>createHmac('sha256',`${options.origin??'one'}/${options.key??'test'}`).update(value).digest('hex'),
    hasSecret:(value:string)=>value.includes(secret),
    safe:(value:unknown,max=160)=>String(value).replaceAll(secret,'[redacted]').replace(/[\x00-\x1f\x7f-\x9f]/g,'').slice(0,max),
    input:async()=>options.input??prompt,
    choose:async(_label:string,choices:readonly string[])=>choices[0],
    confirm:async(title:string,description:string)=>{
      confirmations.push(`${title} ${description}`);
      return typeof options.approve==='function'?options.approve():options.approve??true;
    },
    notify:(message:string)=>{messages.push(message);},report:async(report:OperationReport)=>{reports.push(report);},
    recordCost:(value:unknown)=>{costs.push(value);},
    request:async(path:string,optionsIn?:Parameters<Operation['request']>[1])=>{
      requests.push({path,method:optionsIn?.method??'GET',body:optionsIn?.body});
      return options.reply?options.reply(path,optionsIn):queued;
    },
    store:{read:async()=>receipt.value,update:async(_name:string,change:(old:unknown)=>unknown)=>{
      receipt.value=JSON.parse(JSON.stringify(change(receipt.value)));
    }},
    checkOutput:async(name:string)=>{verified.push(name);},save:async(name:string,data:string)=>{files.push([name,data]);},
  } as unknown as Operation;
  if(options.cards)op.resultCard=async(details,privateValues=[])=>{
    cards.push(details);cardDenials.push(privateValues);return true;
  };
  return {op,run:(args:string)=>jobCommands[0].run(op,args),receipt,reports,messages,confirmations,requests,files,verified,costs,cards,cardDenials};
}


function hub(f:ReturnType<typeof fixture>){
  let run:Function,agent:any;
  const progress:string[]=[],transcript:unknown[]=[],controller=new AbortController();
  const resume=async(signal:AbortSignal,work:Function)=>{
    const current=()=>!signal.aborted && f.op.current();
    if(!current())return;
    const result=await work({...f.op,signal,current});
    if(current())return result;
  };
  Object.assign(f.op,{config:{...f.op.config,backgroundJobs:true,jobs:true,remoteAgents:true},ctx:{mode:'tui',hasUI:true,agent:{kind:'main'},
    startAsyncJob(_label:string,body:Function){run=body;return 'watch-1';},
    async startAgent(spec:unknown,body:Function){run=body;agent=spec;return {id:'agent-1',jobId:'turn-1'};}},
    resume,resumeTurn:resume});
  const turn={id:'agent-1',jobId:'turn-1',signal:controller.signal,append:(message:unknown)=>transcript.push(message),
    setActivity:(text:string)=>progress.push(text),isShutdown:()=>false,reportProgress:async(text:string)=>progress.push(text)};
  return {get agent(){return agent;},progress,transcript,turn,stop:()=>controller.abort(),execute:()=>run(turn),
    follow:(message:unknown)=>agent.onFollowUp(message,turn)};
}
const output=[{type:'reasoning',content:[{type:'output_text',text:'private reasoning'}]},
  {type:'message',role:'assistant',content:[{type:'output_text',text:'A remote answer.'},{type:'image',url:'https://example.invalid/private'}]}];
const operator={from:'user',text:'Review the final outline.',operator:true};
const completed={...live,status:'completed',output,usage:{input_tokens:11,input_tokens_details:{cached_tokens:3},output_tokens:8,
  total_tokens:19,cost_in_usd_ticks:250_000_000,cost:99}};
const nextId='resp_codex_abcdef0123456789fedcba98';
const drain=()=>{const {promise,resolve}=Promise.withResolvers<void>();setImmediate(resolve);return promise;};

test('Agent Hub appends verified text and reported usage only when shared; reattach does not bill or account twice',async()=>{
  const f=fixture({cards:true,reply:path=>path==='responses'?live:completed}),h=hub(f);
  await f.run(`agent ${appModel} --share`);
  assert.deepEqual(f.cards,[],'Hub handoff does not publish a submission card');
  await h.execute();
  assert.equal(f.cards.length,1);
  assert.partialDeepStrictEqual(f.cards[0],{kind:'job',status:'completed',modelId:appModel,receiptId:f.op.hash(`jobs:id:${appId}`).slice(0,16)});
  assert.ok(Number.isSafeInteger(f.cards[0].elapsedMs) && f.cards[0].elapsedMs!>=0);
  assert.deepEqual(f.cardDenials,[[appId]]);
  assert.doesNotMatch(JSON.stringify(f.cards),/A remote answer|private reasoning|resp_codex_/);
  assert.equal(h.transcript.length,1);
  assert.partialDeepStrictEqual(h.transcript[0],{role:'assistant',content:[{type:'text',text:'A remote answer.'}],
    usage:{input:8,cacheRead:3,output:8,totalTokens:19,cost:{total:0.025}}});
  assert.doesNotMatch(JSON.stringify(h.transcript),/private reasoning|example\.invalid|turn_active|resp_codex_|A private prompt/);
  assert.doesNotMatch(h.progress.join(' '),/A remote answer/);
  const reopened=fixture({cards:true,receipt:f.receipt,reply:()=>completed}),again=hub(reopened);
  await reopened.run(`reattach ${appId} --share`);
  assert.doesNotMatch(await again.execute(),/A remote answer/);
  assert.deepEqual(again.transcript,[]);
  assert.equal(reopened.cards.length,1);
  assert.partialDeepStrictEqual(reopened.cards[0],{kind:'job',status:'completed',modelId:appModel,receiptId:f.cards[0].receiptId});
  assert.equal(f.costs.length,1);assert.deepEqual(reopened.costs,[]);
  assert.ok(reopened.requests.length>0 && reopened.requests.every(row=>row.method==='GET'));
  const other=fixture({key:'other',receipt:f.receipt,reply:()=>completed});hub(other);
  await other.run(`reattach ${appId} --share`);assert.deepEqual(other.requests,[]);
});

test('Agent Hub does not append unshared output or relay an assistant block containing assignment or job identifiers',async()=>{
  const unshared=fixture({reply:path=>path==='responses'?live:completed}),hidden=hub(unshared);
  await unshared.run(`agent ${appModel}`);await hidden.execute();assert.deepEqual(hidden.transcript,[]);
  const f=fixture({reply:path=>path==='responses'?live:{...completed,output:[{type:'message',role:'assistant',
    content:[{type:'output_text',text:`Echo: ${prompt} (${appId})` }]}]}}),h=hub(f);
  await f.run(`agent ${appModel} --share`);const final=await h.execute();
  assert.doesNotMatch(JSON.stringify([final,h.transcript]),/A private prompt|resp_codex_/);
  assert.partialDeepStrictEqual(h.transcript[0],{role:'assistant',content:[],usage:{totalTokens:19,cost:{total:0.025}}});
});

test('opt-in Agent Hub makes one independent follow-up from fresh approved operator input',async()=>{
  const f=fixture({cards:true,reply:(path,options)=>path==='responses'?asRecord(options?.body)?.input===prompt?live:{...live,id:nextId}
    :path.endsWith(nextId)?{...completed,id:nextId}:completed}),h=hub(f);
  await f.run(`agent ${appModel} --follow-up --share`);await h.execute();
  for(const message of [{...operator,broadcast:true},{...operator,from:'agent'},{...operator,operator:undefined}])
    await assert.rejects(h.follow(message),/operator/i);
  f.op.confirm=async()=>false;await assert.rejects(h.follow(operator),/approv/i);
  const sends=()=>f.requests.filter(row=>row.method==='POST');
  assert.equal(sends().length,1);
  let approvals=0;
  f.op.confirm=async(title,text)=>{approvals++;assert.match(title,/independent/i);assert.ok(text.includes(operator.text));assert.match(text,/without.*context/i);return true;};
  assert.match(await h.follow(operator),/completed/);
  assert.equal(approvals,1);assert.equal(sends().length,2);
  assert.deepEqual(sends()[1],{method:'POST',path:'responses',body:{model:appModel,input:operator.text,stream:false,background:true,reasoning:{effort:'persistent'}}});
  assert.equal(h.transcript.length,2);assert.equal(f.costs.length,2);
  assert.equal(f.cards.length,1,'Hub follow-up does not add another command result card');
  assert.doesNotMatch(JSON.stringify([h.agent,h.transcript,f.receipt.value]),new RegExp([prompt,operator.text,appId,nextId].join('|')));
});

test('Agent Hub never sends after approval loses scope, is stopped, or adopts no-log',async()=>{
  for(const invalidation of ['rotation','stop','no-log']){
    let current=true;
    const f=fixture({current:()=>current,reply:path=>path==='responses'?live:completed}),h=hub(f);
    await f.run(`agent ${appModel} --follow-up`);await h.execute();
    f.op.confirm=async()=>{
      if(invalidation==='rotation')current=false;
      else if(invalidation==='stop')h.stop();
      else f.op.config.noLog=true;
      return true;
    };
    await assert.rejects(h.follow(operator),/session|scope|approv|stop|changed|unavailable/i);
    assert.equal(f.requests.filter(row=>row.method==='POST').length,1);
  }
});

test('a confirmed terminal failure in Agent Hub is not an invitation to reattach or a fresh submission',async()=>{
  for(const status of ['failed','incomplete','cancelled']){
    const f=fixture({reply:path=>path==='responses'?live:{...live,status}}),h=hub(f);
    await f.run(`agent ${appModel} --follow-up`);
    await assert.rejects(h.execute(),(error:Error)=>{
      assert.match(error.message,new RegExp(status));
      assert.doesNotMatch(error.message,/reattach|unconfirmed|do not resubmit|lost scope/i);
      return true;
    });
    await assert.rejects(h.follow(operator),new RegExp(status));
    assert.deepEqual(f.requests.map(row=>row.method),['POST','GET']);
  }
});

test('a timed-out Hub offers reattach to the original job rather than asking for a new assignment',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const f=fixture({reply:()=>live}),h=hub(f);
  await f.run(`agent ${appModel} --follow-up`);
  const done=assert.rejects(h.execute(),/deadline.*reattach.*original response ID/i);
  await drain();
  t.mock.timers.tick(30*60_000);await done;
  await assert.rejects(h.follow(operator),/reattach.*original response ID/i);
  assert.deepEqual(f.requests.map(r=>r.method),['POST','GET']);
  assert.match(JSON.stringify(f.receipt.value),/in_progress/);
});

test('Hub status reads honor the gateway wait without resubmitting',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  let reads=0;
  const f=fixture({reply:path=>{
    if(path==='responses')return live;
    if(++reads===1)throw new GatewayError('private','http',429,undefined,undefined,20);
    return completed;
  }}),h=hub(f);
  await f.run(`agent ${appModel}`);const done=h.execute();
  await drain();t.mock.timers.tick(19_999);await drain();assert.equal(reads,1);
  t.mock.timers.tick(1);assert.match(await done,/completed/);
  assert.deepEqual(f.requests.map(row=>row.method),['POST','GET','GET']);
});

test('Agent Hub does not replay an ambiguous follow-up dispatch',async()=>{
  let count=0;
  const f=fixture({reply:path=>{
    if(path!=='responses')return completed;
    if(++count===1)return live;
    throw new GatewayError('signature should never be logged','unreachable');
  }}),h=hub(f);
  await f.run(`agent ${appModel} --follow-up`);await h.execute();
  await assert.rejects(h.follow(operator),/not retried|outcome/i);
  await assert.rejects(h.follow(operator),/inspect|check|unknown/i);
  assert.equal(count,2);
});

test('a refused spend guard does not send and a later attempt must obtain a new approval',async()=>{
  let blocked=true,sends=0;
  const f=fixture({reply:path=>path==='responses'?(++sends===1?live:{...live,id:nextId})
    :path.endsWith(nextId)?{...completed,id:nextId}:completed}),h=hub(f);
  await f.run(`agent ${appModel} --follow-up`);await h.execute();
  const request=f.op.request;
  f.op.request=async(path,options)=>{
    if(blocked && path==='responses' && options?.method==='POST')throw new GatewayError('Budget reached','config');
    return request(path,options);
  };
  await assert.rejects(h.follow(operator),/spend guard/i);assert.equal(sends,1);
  blocked=false;
  await h.follow(operator);assert.equal(sends,2);assert.equal(f.confirmations.length,3);
});

test('reattach verifies ownership but does not start or disclose before fresh consent',async()=>{
  const started=fixture({reply:()=>live});await started.run(`start ${appModel}`);
  const denied=fixture({receipt:started.receipt,approve:false,reply:()=>completed}),h=hub(denied);
  await denied.run(`reattach ${appId} --share`);
  assert.equal(h.agent,undefined);assert.deepEqual(h.transcript,[]);
  assert.doesNotMatch(JSON.stringify([denied.messages,denied.confirmations]),/A remote answer|private reasoning/);
  assert.deepEqual(denied.requests.map(row=>[row.method,row.path]),[['GET',`responses/${appId}`]]);
});

test('reattaching without the original input discloses accounting only, not unseen echoes',async()=>{
  const started=fixture({reply:()=>live});await started.run(`start ${appModel}`);
  const f=fixture({receipt:started.receipt,reply:()=>({...completed,
    output:[{type:'message',role:'assistant',content:[{type:'output_text',text:`Original request: ${prompt}`}]}]})}),h=hub(f);
  await f.run(`reattach ${appId} --share`);
  const final=await h.execute();
  assert.doesNotMatch(final,/A private prompt|Original request/);
  assert.equal(h.transcript.length,1);
  assert.partialDeepStrictEqual(h.transcript[0],{role:'assistant',content:[],usage:{totalTokens:19,cost:{total:0.025}}});
  assert.ok(f.requests.every(row=>row.method==='GET'));
});

test('Agent Hub discards a terminal read that loses the owner or switches to no-log',async()=>{
  for(const change of ['key','no-log']){
    let current=true;
    const f=fixture({current:()=>current,reply:path=>{
      if(path==='responses')return live;
      if(change==='key')current=false;
      else f.op.config.noLog=true;
      return completed;
    }}),h=hub(f);
    await f.run(`agent ${appModel} --share`);
    await assert.rejects(h.execute(),/session|scope|matching/i);
    assert.deepEqual(h.transcript,[]);assert.deepEqual(f.costs,[]);
    assert.doesNotMatch(h.progress.join(' '),/A remote answer/);
  }
});

test('Agent Hub rechecks ownership after completion progress before publishing text or a card',async()=>{
  for(const invalidation of ['scope','receipt']){
    let current=true;
    const f=fixture({cards:true,current:()=>current,reply:path=>path==='responses'?live:completed}),h=hub(f);
    h.turn.setActivity=text=>{
      if(text.endsWith(': completed')){
        if(invalidation==='scope')current=false;
        else f.receipt.value=undefined;
      }
      return h.progress.push(text);
    };
    await f.run(`agent ${appModel} --share`);
    await assert.rejects(h.execute(),/session|scope|withheld/i);
    assert.deepEqual([h.transcript,f.cards],[[],[]],invalidation);
  }
});

test('remote Agent Hub requires opt-in and consent to deliver bounded assistant text, never reasoning, raw assignment or tools',async()=>{
  const absent=fixture();await absent.run(`agent ${appModel}`);assert.deepEqual(absent.requests,[]);
  for(const share of [true,false]){
    const f=fixture({reply:path=>path==='responses'?live:{...live,status:'completed',output}});
    const h=hub(f);await f.run(`agent ${appModel}${share?' --share':''}`);
    assert.match(f.messages.join(' '),/agent-1.*turn-1/);
    assert.doesNotMatch(JSON.stringify(h.agent),/A private prompt/);
    const final=await h.execute();
    assert.match(final,/completed/);assert.equal(final.includes('A remote answer.'),share);
    if(share)assert.match(final,/untrusted/i);
    assert.doesNotMatch([final,...h.progress].join(' '),/private reasoning|example.invalid|A private prompt/);
    assert.deepEqual(f.requests.map(x=>[x.path,x.method]),[['responses','POST'],[`responses/${appId}`,'GET']]);
  }
});

test('Responses watch only reads owned status; local cancellation never sends a remote cancellation',async()=>{
  const f=fixture({reply:path=>path==='responses'?queued:{...queued,status:'completed',output}}),h=hub(f);
  await f.run(`watch ${publicId}`);assert.deepEqual(f.requests,[]);
  await f.run(`start ${publicModel}`);await f.run(`watch ${publicId}`);
  const done=await h.execute();assert.match(done,/completed/);assert.doesNotMatch(done,/remote answer/);
  const other=fixture({key:'other',receipt:f.receipt});hub(other);await other.run(`watch ${publicId}`);assert.deepEqual(other.requests,[]);
  const busy=fixture(),monitor=hub(busy);await busy.run(`start ${publicModel}`);await busy.run(`watch ${publicId}`);
  const stopped=monitor.execute();monitor.stop();await assert.rejects(stopped,/local|cancel/i);
  assert.ok(busy.requests.every(request=>!request.path.endsWith('cancel')));
});

test('local Agent Hub stop does not cancel; remote cancellation needs its own approval',async()=>{
  const f=fixture({reply:path=>path.endsWith('/cancel')?{...live,status:'cancelled'}:live}),h=hub(f);
  await f.run(`agent ${appModel}`);
  const waiting=h.execute();h.stop();await assert.rejects(waiting,/local|cancel/i);
  const cancels=()=>f.requests.filter(row=>row.path.endsWith('/cancel'));
  assert.deepEqual(cancels(),[]);
  f.op.confirm=async()=>false;await f.run(`cancel ${appId}`);assert.deepEqual(cancels(),[]);
  f.op.confirm=async()=>true;await f.run(`cancel ${appId}`);
  assert.deepEqual(cancels(),[{method:'POST',path:`responses/${appId}/cancel`,body:undefined}]);
});

test('Agent Hub steering rejects broadcasts and peers and checks the same live Codex turn after each decision',async()=>{
  let turnId='first';
  const ready=Promise.withResolvers<void>();
  const f=fixture({reply:()=>({...live,metadata:{...live.metadata,turn_id:turnId}})}),h=hub(f);
  await f.run(`agent ${appModel}`);const result=h.execute();
  const operator={from:'user',text:'Narrow to one page.',operator:true};
  for(const blocked of [{...operator,broadcast:true},{from:'peer',text:operator.text}])await assert.rejects(h.agent.onMessage(blocked));
  f.op.confirm=async()=>{turnId='next';return true;};
  await assert.rejects(h.agent.onMessage(operator),/turn|changed/i);assert.ok(f.requests.every(request=>!request.path.endsWith('/steer')));
  f.op.confirm=async()=>false;await assert.rejects(h.agent.onMessage(operator),/declin|approv/i);
  f.op.confirm=async(_title,description)=>{assert.ok(description.includes(operator.text));ready.resolve();return true;};
  await h.agent.onMessage(operator);await ready.promise;
  assert.deepEqual(f.requests.filter(x=>x.path.endsWith('/steer')),[{method:'POST',path:`responses/${appId}/steer`,body:{input:operator.text}}]);
  h.stop();await assert.rejects(result,/local|cancel/i);
});

test('quota recovery completion stays separate from Persistent job recovery and never completes a ticket',()=>{
  const {complete}=jobCommands[0];
  assert.deepEqual(complete?.('rec'),['recover','recoveries','recovery']);
  assert.deepEqual(complete?.('recovery st'),['recovery start','recovery status']);
  assert.deepEqual(complete?.('recovery cancel '),[]);
});

test('jobs submit confirmed Responses payloads with only the requested input and route-specific persistent fields',async()=>{
  const publicJob=fixture();
  await publicJob.run(`start ${publicModel}`);
  assert.deepEqual(publicJob.requests,[{path:'responses',method:'POST',body:{model:publicModel,input:prompt,stream:false,background:true,
    store:true,reasoning:{experimental:{persistent:{deadline:'24h'}}},tools:[{type:'clock'}]}}]);
  assert.match(publicJob.confirmations.join(' '),/charge/i);
  assert.match(publicJob.confirmations.join(' '),/only.*prompt/i);
  assert.match(publicJob.messages.join(' '),new RegExp(publicId));
  assert.doesNotMatch(JSON.stringify(publicJob.receipt.value),new RegExp(`${publicId}|${prompt}|${publicModel}|${secret}`));
  assert.match(publicJob.reports.at(-1)?.rows[0]?.cells.join(' ')??'',/queued/);

  const appJob=fixture({reply:()=>live});
  await appJob.run(`start ${appModel}`);
  assert.deepEqual(appJob.requests,[{path:'responses',method:'POST',body:{model:appModel,input:prompt,stream:false,background:true,
    reasoning:{effort:'persistent'}}}]);
});

test('jobs do not dispatch using ordinary Codex OAuth, combos, fixed-effort aliases, stale discovery or denied consent',async()=>{
  for(const model of ['cx/gpt-6.2-sol','openai/combo','cxa/gpt-6.2-sol-high','gpt-6.2-sol','openai/gpt-6.2-sol:high']){
    const f=fixture();
    await f.run(`start ${model}`);
    assert.deepEqual(f.requests,[]);
    assert.deepEqual(f.confirmations,[]);
  }
  const stale=fixture({catalogCurrent:()=>false});
  await stale.run(`start ${appModel}`);
  assert.deepEqual(stale.requests,[]);
  assert.match(stale.messages.join(' '),/stale|refresh/i);
  const noLog=fixture({noLog:true});
  await noLog.run(`start ${publicModel}`);
  assert.deepEqual(noLog.requests,[]);
  assert.match(noLog.messages.join(' '),/no.log/i);
  const denied=fixture({approve:false});
  await denied.run(`start ${publicModel}`);
  assert.deepEqual(denied.requests,[]);
});

test('jobs withhold dispatch when the catalog becomes stale during approval',async()=>{
  let fresh=true;
  const f=fixture({catalogCurrent:()=>fresh,approve:()=>{fresh=false;return true;}});
  await f.run(`start ${appModel}`);
  assert.deepEqual(f.requests,[]);
  assert.match(f.messages.join(' '),/stale/);
});

test('a local budget refusal is reported by the operation host, not as a possibly charged remote submission',async()=>{
  const denial=new GatewayError('Session budget reached. New paid action refused.','config');
  const f=fixture({reply:()=>{throw denial;}});
  await assert.rejects(f.run(`start ${publicModel}`),error=>error===denial);
  assert.doesNotMatch(f.messages.join(' '),/charged|incurred charges|unknown outcome/i);
});
test('jobs never replay a possibly billable start and explain gateway capability rejection without leaking errors',async()=>{
  const rejected=Object.assign(new GatewayError(secret,'http',503),{serviceCode:'persistent_stale_discovery'});
  const f=fixture({reply:()=>{throw rejected;}});
  await f.run(`start ${appModel}`);
  assert.equal(f.requests.length,1);
  assert.match(f.messages.join(' '),/stale/i);
  assert.doesNotMatch(f.messages.join(' '),new RegExp(secret));
  const late=fixture({reply:()=>({error:{code:'persistent_access_revoked',message:secret}})});
  await late.run(`start ${appModel}`);
  assert.equal(late.requests.length,1);
  assert.match(late.messages.join(' '),/access was revoked/i);
  assert.doesNotMatch(late.messages.join(' '),new RegExp(secret));
  const timeout=fixture({reply:()=>{throw new GatewayError(secret,'timeout');}});
  await timeout.run(`start ${publicModel}`);
  assert.equal(timeout.requests.length,1);
  assert.match(timeout.messages.join(' '),/no retry|not retried/i);
});

test('jobs do not publish or persist receipts after the active key or origin changes',async()=>{
  let current=true;
  const f=fixture({current:()=>current,reply:()=>{current=false;return queued;}});
  await f.run(`start ${publicModel}`);
  assert.equal(f.receipt.value,undefined);
  assert.deepEqual(f.reports,[]);
  assert.doesNotMatch(f.messages.join(' '),new RegExp(publicId));
});

test('jobs list opaque receipts and allow read-only recovery under the original key and origin after restart',async()=>{
  const started=fixture();
  await started.run(`start ${publicModel}`);
  const restarted=fixture({receipt:started.receipt,catalogCurrent:()=>false});
  await restarted.run('');
  assert.deepEqual(restarted.requests,[]);
  assert.doesNotMatch(JSON.stringify(restarted.reports),new RegExp(publicId));
  await restarted.run(`status ${publicId}`);
  assert.deepEqual(restarted.requests,[{path:`responses/${publicId}`,method:'GET',body:undefined}]);
  assert.match(restarted.reports.at(-1)?.rows[0]?.cells.join(' ')??'',/queued/);

  for(const changed of [{key:'other-key'},{origin:'other-gateway'}]){
    const other=fixture({receipt:started.receipt,...changed});
    await other.run('');
    assert.deepEqual(other.reports[0]?.rows,[]);
    await other.run(`cancel ${publicId}`);
    assert.deepEqual(other.requests,[]);
  }
  const recovered=fixture();
  await recovered.run(`recover ${publicId}`);
  await recovered.run(`status ${publicId}`);
  assert.deepEqual(recovered.requests.map(x=>[x.path,x.method]),[[`responses/${publicId}`,'GET'],[`responses/${publicId}`,'GET']]);
});

function selectJobAction(op:Operation,label:string){
  op.choose=async(_title,choices)=>{
    assert.ok(choices.includes(label),`Expected ${label} in ${choices.join(', ')}`);
    return label;
  };
}

test('blank jobs uses local receipts first in the dialog and lists directly without an interactive terminal',async()=>{
  const f=fixture({interactive:()=>true});
  await f.run(`recover ${publicId}`);
  f.requests.length=0;
  f.op.choose=async(_title,choices)=>{
    assert.equal(choices[0],'Local receipts');
    return choices[0];
  };
  await f.run('  ');
  const direct=fixture({receipt:f.receipt});
  direct.op.choose=async()=>assert.fail('Non-interactive jobs must not open a picker');
  await direct.run('');
  assert.deepEqual(f.reports.at(-1),direct.reports[0]);
  assert.match(direct.reports[0]?.rows[0]?.cells.join(' ')??'',/queued/);
  assert.doesNotMatch(JSON.stringify([f.reports,f.receipt]),new RegExp(publicId));
  assert.deepEqual([...f.requests,...direct.requests],[]);
});

test('jobs dialog does not fall back to listing or requesting when dismissed or given an unoffered action',async()=>{
  for(const choice of [undefined,'','Remote database']){
    const f=fixture({interactive:()=>true});
    f.op.choose=async()=>choice;
    f.op.input=async()=>assert.fail('No valid action was selected');
    await f.run('');
    assert.deepEqual([...f.reports,...f.requests],[]);
  }
});

test('jobs dialog hides actions that require logging, current models, or unavailable OMP capabilities',async()=>{
  const owned=fixture({reply:()=>live});
  await owned.run(`recover ${appId}`);
  for(const reason of ['no-log','stale catalog','no job manager']){
    const f=fixture({receipt:owned.receipt,interactive:()=>true,noLog:reason==='no-log',catalogCurrent:()=>reason!=='stale catalog'});
    hub(f);
    f.op.config.backgroundJobs=reason==='no job manager';
    f.op.config.remoteAgents=reason!=='stale catalog';
    if(reason==='no job manager')Object.assign(f.op.ctx,{startAsyncJob:undefined,startAgent:undefined});
    f.op.choose=async(_title,choices)=>{
      assert.ok(choices.includes('Status'));
      assert.ok(choices.includes('Recover'));
      assert.doesNotMatch(choices.join('\n'),/watch|agent hub/i);
      assert.equal(choices.includes('Start Persistent job'),reason==='no job manager');
      if(reason==='no-log')assert.doesNotMatch(choices.join('\n'),/steer/i);
      return undefined;
    };
    await f.run('');
    assert.deepEqual(f.requests,[]);
  }
});

test('jobs dialog rejects a digest, path, or pasted flags before any lookup',async()=>{
  const f=fixture({interactive:()=>true});
  selectJobAction(f.op,'Recover');
  for(const id of ['../models','resp_abc%2fmore',`${publicId} --share`,`${publicId}\n`,`${publicId}\nrecover`,
    f.op.hash(`jobs:id:${publicId}`),f.op.hash(`jobs:id:${publicId}`).slice(0,16)]){
    f.op.input=async()=>id;
    await f.run('');
  }
  assert.deepEqual(f.requests,[]);
  assert.equal(f.receipt.value,undefined);
});

test('jobs dialog looks up a validated ID only with a current owned receipt',async()=>{
  const owned=fixture({interactive:()=>true});
  await owned.run(`recover ${publicId}`);
  owned.requests.length=0;
  selectJobAction(owned.op,'Status');
  owned.op.input=async()=>publicId;
  await owned.run('');
  assert.deepEqual(owned.requests,[{path:`responses/${publicId}`,method:'GET',body:undefined}]);
  assert.match(owned.reports.at(-1)?.rows[0]?.cells.join(' ')??'',/queued/);
  owned.op.input=async()=>appId;
  await owned.run('');
  assert.equal(owned.requests.length,1);
  assert.doesNotMatch(JSON.stringify([owned.reports,owned.receipt]),new RegExp(publicId));
});

test('a catalog refresh or busy terminal after dispatch cannot hide the uncertain outcome of a paid job',async()=>{
  for(const menu of [false,true]){
    let fresh=true,idle=true;
    const f=fixture({interactive:()=>menu && idle,catalogCurrent:()=>fresh,reply:path=>{
      assert.equal(path,'responses');fresh=false;idle=false;
      throw new GatewayError('private gateway response','timeout');
    }});
    if(menu)f.op.choose=async(_title,choices)=>choices.find(choice=>choice==='Start Persistent job' || choice===publicModel);
    await f.run(menu?'':`start ${publicModel}`);
    assert.deepEqual(f.requests.map(row=>row.method),['POST']);
    assert.match(f.messages.at(-1)??'',/not retried.*unknown outcome.*charges/i);
    assert.doesNotMatch(f.messages.join(' '),/private gateway response|private prompt/i);
    assert.equal(f.receipt.value,undefined);
  }
});

test('an in-flight cancel or steer still reports a failed POST if the terminal becomes busy',async()=>{
  for(const action of ['Cancel job','Steer job']){
    let idle=true;
    const f=fixture({interactive:()=>idle,reply:(path,options)=>{
      if(options?.method!=='POST')return live;
      idle=false;throw new GatewayError('private reply','http',503);
    }});
    await f.run(`recover ${appId}`);
    selectJobAction(f.op,action);
    f.op.input=async label=>label.includes('response ID')?appId:prompt;
    await f.run('');
    assert.equal(f.requests.filter(row=>row.method==='POST').length,1);
    assert.match(f.messages.at(-1)??'',/not retried.*check the job/i);
    assert.doesNotMatch(f.messages.join(' '),/private reply/);
  }
});

test('jobs dialog cancellation and submission do not POST when approval is declined',async()=>{
  const f=fixture({interactive:()=>true,approve:false,input:publicId});
  await f.run(`recover ${publicId}`);
  f.requests.length=0;
  selectJobAction(f.op,'Cancel job');
  await f.run('');
  f.op.choose=async(_title,choices)=>choices.find(choice=>choice==='Start Persistent job' || choice===publicModel);
  f.op.input=async()=>prompt;
  await f.run('');
  assert.deepEqual(f.requests,[{path:`responses/${publicId}`,method:'GET',body:undefined}]);
  assert.match(f.confirmations[0]??'',/cancel.+Persistent job/i);
  assert.match(f.confirmations[1]??'',/start.+Persistent job/i);
});

test('jobs dialog exports only to an approved new text file',async()=>{
  let approved=false;
  const f=fixture({interactive:()=>true,approve:()=>approved,reply:()=>({...completed,id:publicId,model:publicModel,metadata:{}})});
  await f.run(`recover ${publicId}`);
  f.requests.length=0;
  selectJobAction(f.op,'Save result…');
  const filename='answer.txt';
  f.op.input=async label=>/response ID/.test(label)?publicId:filename;
  await f.run('');
  assert.deepEqual([...f.requests,...f.verified,...f.files],[]);
  approved=true;
  await f.run('');
  assert.match(f.confirmations.at(-1)??'',/answer\.txt/);
  assert.deepEqual(f.verified,[filename]);
  assert.deepEqual(f.files,[[filename,'A remote answer.']]);
  assert.deepEqual(f.requests,[{path:`responses/${publicId}`,method:'GET',body:undefined}]);
});

test('jobs dialog starts and reattaches Agent Hub jobs without sharing or enabling follow-ups',async()=>{
  const f=fixture({interactive:()=>true,reply:path=>path==='responses'?live:completed}),h=hub(f);
  f.op.choose=async(_title,choices)=>choices.find(choice=>choice==='Start Agent Hub job' || choice===appModel);
  await f.run('');
  await h.execute();
  assert.equal(h.agent.onFollowUp,undefined);
  assert.deepEqual(h.transcript,[]);
  assert.equal(f.requests.filter(request=>request.method==='POST').length,1);
  const reopened=fixture({interactive:()=>true,receipt:f.receipt,reply:()=>completed,input:appId}),again=hub(reopened);
  selectJobAction(reopened.op,'Reattach in Agent Hub');
  await reopened.run('');
  await again.execute();
  assert.equal(again.agent.onFollowUp,undefined);
  assert.deepEqual(again.transcript,[]);
  assert.ok(reopened.requests.every(request=>request.method==='GET'));
});

test('jobs dialog watch does not create a local monitor after the owned receipt disappears during consent',async()=>{
  const f=fixture({interactive:()=>true,input:publicId});
  await f.run(`recover ${publicId}`);
  f.requests.length=0;
  hub(f);
  f.op.config.monitorMode='native';
  let starts=0;
  f.op.ctx.startAsyncJob=()=>{starts++;return 'watch-1';};
  f.op.confirm=async()=>{f.receipt.value=undefined;return true;};
  selectJobAction(f.op,'Watch');
  await f.run('');
  assert.equal(f.receipt.value,undefined);
  assert.equal(starts,0);
  assert.deepEqual(f.requests,[]);
});

test('jobs dialog stops when the session ceases to be interactive during a choice or ID input',async()=>{
  for(const stage of ['choice','input']){
    let interactive=true;
    const f=fixture({interactive:()=>interactive});
    f.op.choose=async()=>{
      if(stage==='choice')interactive=false;
      return 'Recover';
    };
    f.op.input=async()=>{
      assert.equal(stage,'input','Do not open another dialog after the session changed');
      interactive=false;
      return publicId;
    };
    await f.run('');
    assert.deepEqual([...f.reports,...f.requests],[]);
  }
});

test('jobs dialog will not start background work after the terminal becomes non-interactive during approval',async()=>{
  let interactive=true;
  const f=fixture({interactive:()=>interactive,approve:()=>{interactive=false;return true;}});
  f.op.choose=async(_title,choices)=>choices.find(choice=>choice==='Start Persistent job' || choice===publicModel);
  await f.run('');
  assert.match(f.confirmations[0]??'',/start.+Persistent job/i);
  assert.deepEqual(f.requests,[]);
});

test('jobs reject unsafe response IDs and never attach mismatched or credential-echoing receipts',async()=>{
  const f=fixture({reply:()=>({...queued,id:'resp_different_valid_id'})});
  for(const id of ['../models','resp_abc%2fmore',`resp_${secret}`,'input_tokens'])await f.run(`recover ${id}`);
  assert.deepEqual(f.requests,[]);
  await f.run(`recover ${publicId}`);
  assert.equal(f.receipt.value,undefined);
  assert.match(f.messages.join(' '),/invalid|different|unexpected/i);
});

test('jobs steer only live app-server turns and cancel an owned live response with separate consent',async()=>{
  const publicJob=fixture();
  await publicJob.run(`recover ${publicId}`);
  await publicJob.run(`steer ${publicId}`);
  assert.ok(publicJob.requests.every(x=>x.method==='GET'));
  assert.deepEqual(publicJob.confirmations,[]);
  const {usage:_,...stored}=live;
  const disconnected=fixture({reply:()=>stored});
  await disconnected.run(`recover ${appId}`);
  await disconnected.run(`steer ${appId}`);
  assert.ok(disconnected.requests.every(x=>x.method==='GET'));
  assert.match(disconnected.messages.join(' '),/live|disconnect/i);
  const notReady=fixture({reply:()=>({...live,metadata:{...live.metadata,turn_id:''}})});
  await notReady.run(`recover ${appId}`);
  await notReady.run(`steer ${appId}`);
  assert.ok(notReady.requests.every(x=>x.method==='GET'));
  assert.deepEqual(notReady.confirmations,[]);

  const active=fixture({cards:true,reply:path=>path.endsWith('/cancel')?{...live,status:'canceled'}:
    path.endsWith('/steer')?completed:live});
  await active.run(`recover ${appId}`);
  await active.run(`steer ${appId}`);
  await active.run(`cancel ${appId}`);
  assert.deepEqual(active.requests.filter(x=>x.method==='POST'),[
    {path:`responses/${appId}/steer`,method:'POST',body:{input:prompt}},
    {path:`responses/${appId}/cancel`,method:'POST',body:undefined},
  ]);
  assert.equal(active.confirmations.length,2);
  assert.equal(active.messages.filter(message=>/gateway reported cancelled/i.test(message)).length,1);
  assert.match(JSON.stringify(active.receipt.value),/cancelled/);
  const receiptId=active.op.hash(`jobs:id:${appId}`).slice(0,16);
  assert.deepEqual(active.cards,[{kind:'job',status:'completed',receiptId}]);
});

test('confirmed Persistent cancellation stops only its owned watch and withholds a late completion and charge',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for(const mode of ['silent','native'] as const){
    const late=Promise.withResolvers<unknown>(),controller=new AbortController();
    let pendingFirst=true;
    const f=fixture({cards:true,reply:(path,options)=>{
      if(path.endsWith('/cancel'))return {...live,status:'cancelled'};
      if(path.endsWith(publicId))return queued;
      if(options?.timeoutMs && pendingFirst){pendingFirst=false;return late.promise;}
      return live;
    }});
    const nativeStops:string[]=[],signals:AbortSignal[]=[],settled:string[]=[],evidence:unknown[]=[];
    const ctx={mode:'tui',hasUI:true,agent:{kind:'main',id:'main'},cwd:'.',sessionManager:{getSessionId:()=> 'fixture-session'},
      modelRegistry:{},setTimeout,clearTimer:clearTimeout,ui:{setStatus(){},notify:(text:string)=>f.messages.push(text)},
      startAsyncJob(_label:string,run:(job:ExtensionAsyncJobRunContext)=>Promise<string>){
        const jobId=`watch-${signals.length+1}`,job=new AbortController();
        signals.push(job.signal);
        void run({jobId,signal:job.signal,isShutdown:()=>false,reportProgress:async()=>{}}).then(
          result=>settled.push(result),(error:Error)=>settled.push(error.message));
        return jobId;
      },cancelAsyncJob(id:string){nativeStops.push(id);return true;},
    } as unknown as ExtensionContext;
    const config={...f.op.config,backgroundJobs:true,monitorMode:mode};
    const provider={inspection:{binding:Symbol(),diagnosticSignal:controller.signal},state:{config},wireSessionId:()=> 'wire',
      ownsSource:()=>!controller.signal.aborted} as unknown as Registration;
    const requestSignals:AbortSignal[]=[];
    Object.assign(f.op,{ctx,config,signal:controller.signal,monitors:new MonitorManager(provider),
      observeTerminal:(_target:string,receipt:unknown)=>evidence.push(receipt),
      resume:(signal:AbortSignal,work:(fresh:Operation)=>Promise<unknown>)=>work({...f.op,signal,current:()=>!signal.aborted,
        request:(...args:Parameters<Operation['request']>)=>{requestSignals.push(signal);return f.op.request(...args);}}),
    });
    await f.run(`recover ${appId}`);await f.run(`recover ${publicId}`);
    await f.run(`watch ${appId}`);await drain();await f.run(`watch ${publicId}`);await drain();
    await f.run(`cancel ${appId}`);
    assert.deepEqual(requestSignals.map(signal=>signal.aborted),[true,false]);
    assert.deepEqual(nativeStops,mode==='native'?['watch-1']:[]);
    late.resolve(completed);await drain();
    assert.equal(f.messages.filter(message=>/gateway reported cancelled/i.test(message)).length,1);
    assert.doesNotMatch(settled.join(' '),/51caac|A remote answer|no remote cancellation/i);
    assert.deepEqual([f.costs,f.cards],[[],[]]);
    assert.partialDeepStrictEqual(evidence,[{operation:'job',outcome:'cancelled',route:{transport:'codex-app-server'}}]);
    assert.equal(f.requests.filter(row=>row.method==='POST').length,1);
    controller.abort();await drain();
  }
});

test('completion during cancellation review is reported and accounted only once without a cancel POST',async()=>{
  let finished=false;
  const f=fixture({reply:()=>finished?{...queued,status:'completed',usage:{cost:0.25}}:queued});
  await f.run(`start ${publicModel}`);
  f.op.confirm=async()=>{finished=true;return true;};
  await f.run(`cancel ${publicId}`);
  assert.match(f.reports.at(-1)?.rows[0]?.cells.join(' ')??'',/completed/);
  assert.match(f.reports.at(-1)?.notes?.join(' ')??'',/no cancellation was sent/i);
  await f.run(`status ${publicId}`);
  assert.deepEqual(f.costs,[{usage:{cost:0.25}}]);
  assert.deepEqual(f.requests.filter(r=>r.method==='POST').map(r=>r.path),['responses']);
});

test('a cancellation reply arriving after authority loss cannot alter the original receipt or produce a notice',async()=>{
  let current=true;
  const f=fixture({current:()=>current,reply:path=>{
    if(path.endsWith('/cancel')){current=false;return {...live,status:'cancelled'};}
    return live;
  }});
  const evidence:unknown[]=[];
  Object.assign(f.op,{observeTerminal:(_target:string,receipt:unknown)=>evidence.push(receipt)});
  await f.run(`start ${appModel}`);
  await f.run(`cancel ${appId}`);
  assert.equal(f.requests.filter(r=>r.path.endsWith('/cancel')).length,1);
  assert.match(JSON.stringify(f.receipt.value),/in_progress/);
  assert.deepEqual([f.costs,evidence],[[],[]]);
  assert.doesNotMatch(f.messages.join(' '),/gateway reported cancelled/i);
});

test('remote cancel does not apply consent to a different app-server turn',async()=>{
  let turnId='first';
  const f=fixture({reply:()=>({...live,metadata:{...live.metadata,turn_id:turnId}})});
  await f.run(`recover ${appId}`);
  f.op.confirm=async()=>{turnId='different';return true;};
  await f.run(`cancel ${appId}`);
  assert.ok(f.requests.every(row=>row.method==='GET'));
});

test('jobs display no response payload for status and save only explicit assistant text for result',async()=>{
  const done={...queued,status:'completed',output_text:'unsafe top-level output',output:[
    {type:'reasoning',content:[{type:'output_text',text:'hidden reasoning'}]},
    {type:'message',role:'user',content:[{type:'output_text',text:'user reflection'}]},
    {type:'message',role:'assistant',content:[{type:'output_text',text:'Answer\n\x1b[31mPlain text'}]},
  ],metadata:{note:'raw meta'}};
  let reply=done;
  const f=fixture({cards:true,reply:()=>reply});
  const receiptId=f.op.hash(`jobs:id:${publicId}`).slice(0,16);
  await f.run(`recover ${publicId}`);
  assert.doesNotMatch(JSON.stringify(f.reports),/Answer|hidden reasoning|user reflection|raw meta|unsafe top-level/);
  assert.deepEqual(f.cards,[{kind:'job',status:'completed',receiptId}]);
  await f.run(`result ${publicId}`);
  assert.deepEqual(f.cards,[{kind:'job',status:'completed',receiptId},{kind:'job',status:'completed',receiptId}]);
  const shown=f.reports.at(-1)?.rows[0]?.details?.join('');
  assert.match(shown??'',/Answer/);
  assert.doesNotMatch(shown??'',/hidden reasoning|user reflection|raw meta|unsafe top-level|\x1b/);
  await f.run(`result ${publicId} result.txt`);
  assert.deepEqual(f.verified,['result.txt']);
  assert.equal(f.files[0]?.[0],'result.txt');
  assert.match(f.files[0]?.[1]??'',/Answer/);
  assert.equal(f.cards.length,3);
  assert.partialDeepStrictEqual(f.cards[2],{kind:'job',status:'completed',receiptId,path:'./result.txt',bytes:17});
  assert.ok(Number.isSafeInteger(f.cards[2].elapsedMs) && f.cards[2].elapsedMs!>=0);
  assert.doesNotMatch(f.messages.join(' '),/Saved job text/);
  assert.doesNotMatch(JSON.stringify(f.cards),/Answer|Plain text|raw meta|resp_/);
  assert.deepEqual(f.cardDenials,[[publicId],[publicId],[publicId]]);
  reply={...done,status:'incomplete'};
  await f.run(`result ${publicId} incomplete.txt`);
  assert.partialDeepStrictEqual(f.cards[3],{kind:'job',status:'incomplete',receiptId,path:'./incomplete.txt',bytes:17});
  f.op.resultCard=async()=>false;
  await f.run(`result ${publicId} fallback.txt`);
  assert.deepEqual(f.files.at(-1),['fallback.txt','Answer\nPlain text']);
  assert.ok(f.messages.includes('Saved job text to fallback.txt.'));

  const noOutput=fixture({cards:true,reply:()=>({...done,output:[]})});
  await noOutput.run(`recover ${publicId}`);
  await noOutput.run(`result ${publicId}`);
  assert.equal(noOutput.cards.length,1,'only the recovery, not the missing result, produced a card');
  assert.match(noOutput.messages.join(' '),/no.log|retention/i);
  const echo=fixture({cards:true,reply:()=>({...done,output:[{type:'message',role:'assistant',content:[{type:'output_text',text:`Answer ${secret}`}]}]})});
  await echo.run(`recover ${publicId}`);
  await echo.run(`result ${publicId} result.txt`);
  assert.deepEqual(echo.files,[]);
  assert.equal(echo.cards.length,1,'only the recovery, not the withheld result, produced a card');
  assert.doesNotMatch(JSON.stringify(echo.reports)+echo.messages.join(' '),new RegExp(secret));
});

test('a short raw response ID in a saved filename is not persisted in the card',async()=>{
  const id='abc123',file=`result-${id}.txt`;
  const f=fixture({reply:()=>({...queued,id,status:'completed',output:[
    {type:'message',role:'assistant',content:[{type:'output_text',text:'Answer'}]},
  ]})});
  await f.run(`recover ${id}`);
  const emitted:ResultCardDetails[]=[];
  f.op.resultCard=async(details,privateValues)=>{
    const safe=projectResultCard(details,value=>privateValues?.some(part=>value.includes(part))===true);
    if(!safe)return false;
    emitted.push(safe);
    return true;
  };
  await f.run(`result ${id} ${file}`);
  assert.deepEqual(f.files,[[file,'Answer']]);
  assert.equal(emitted.length,1);
  assert.equal(emitted[0].path,undefined);
  assert.equal(emitted[0].bytes,undefined);
  assert.doesNotMatch(JSON.stringify(emitted),/abc123|Answer/);
});

test('terminal Persistent start, status and watch emit only metadata and preserve their existing deliveries',async()=>{
  const f=fixture({cards:true,reply:()=>({...queued,status:'failed',model:'private-response-model'})}),h=hub(f);
  f.op.config.monitorMode='native';
  const receiptId=f.op.hash(`jobs:id:${publicId}`).slice(0,16);
  await f.run(`start ${publicModel}`);
  assert.deepEqual(f.cards,[{kind:'job',status:'failed',modelId:publicModel,receiptId}]);
  assert.ok(f.messages.some(message=>message.includes(`Save response ID ${publicId}`)));
  await f.run(`status ${publicId}`);
  assert.deepEqual(f.cards[1],{kind:'job',status:'failed',receiptId});
  assert.ok(f.reports.at(-1)?.rows[0]?.cells.includes('failed'));
  await f.run(`watch ${publicId}`);
  await assert.rejects(h.execute(),/failed/);
  assert.equal(f.cards.length,3);
  assert.partialDeepStrictEqual(f.cards[2],{kind:'job',status:'failed',receiptId});
  assert.ok(Number.isSafeInteger(f.cards[2].elapsedMs));
  assert.doesNotMatch(JSON.stringify(f.cards),/private-response-model|resp_/);
  assert.deepEqual(f.requests.map(({path,method})=>[path,method]),[
    ['responses','POST'],[`responses/${publicId}`,'GET'],[`responses/${publicId}`,'GET'],
  ]);
});

test('jobs limit the result preview without clipping an explicit text export',async()=>{
  const text='a'.repeat(20_000)+'tail';
  const f=fixture({reply:()=>({...queued,status:'completed',output:[
    {type:'message',role:'assistant',content:[{type:'output_text',text}]},
  ]})});
  await f.run(`recover ${publicId}`);
  await f.run(`result ${publicId}`);
  const preview=f.reports.at(-1);
  assert.equal(preview?.rows[0]?.details?.join('').length,16_384);
  assert.match(preview?.notes?.join(' ')??'',/clipped/);
  await f.run(`result ${publicId} full.txt`);
  assert.deepEqual(f.files,[['full.txt',text]]);
});
