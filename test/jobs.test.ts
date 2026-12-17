import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import test from 'node:test';
import {GatewayError} from '../src/gateway.ts';
import {jobCommands} from '../src/jobs.ts';
import type {Operation,OperationReport} from '../src/operations.ts';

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
  approve?:boolean|(()=>boolean); receipt?:{value?:unknown}; input?:string;
  reply?:(path:string,options:Parameters<Operation['request']>[1])=>unknown;
}={}) {
  const receipt:{value?:unknown}=options.receipt??{};
  const reports:OperationReport[]=[], messages:string[]=[], confirmations:string[]=[];
  const requests:{path:string; method:string; body:unknown}[]=[], files:[string,string][]=[];
  const verified:string[]=[];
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
    request:async(path:string,optionsIn?:Parameters<Operation['request']>[1])=>{
      requests.push({path,method:optionsIn?.method??'GET',body:optionsIn?.body});
      return options.reply?options.reply(path,optionsIn):queued;
    },
    store:{read:async()=>receipt.value,update:async(_name:string,change:(old:unknown)=>unknown)=>{
      receipt.value=JSON.parse(JSON.stringify(change(receipt.value)));
    }},
    checkOutput:async(name:string)=>{verified.push(name);},save:async(name:string,data:string)=>{files.push([name,data]);},
  } as unknown as Operation;
  return {run:(args:string)=>jobCommands[0].run(op,args),receipt,reports,messages,confirmations,requests,files,verified};
}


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

  const active=fixture({reply:path=>path.endsWith('/cancel')?{...live,status:'cancelled'}:live});
  await active.run(`recover ${appId}`);
  await active.run(`steer ${appId}`);
  await active.run(`cancel ${appId}`);
  assert.deepEqual(active.requests.filter(x=>x.method==='POST'),[
    {path:`responses/${appId}/steer`,method:'POST',body:{input:prompt}},
    {path:`responses/${appId}/cancel`,method:'POST',body:undefined},
  ]);
  assert.equal(active.confirmations.length,2);
  assert.match(active.reports.at(-1)?.rows[0]?.cells.join(' ')??'',/cancelled/);
});

test('jobs display no response payload for status and save only explicit assistant text for result',async()=>{
  const done={...queued,status:'completed',output_text:'unsafe top-level output',output:[
    {type:'reasoning',content:[{type:'output_text',text:'hidden reasoning'}]},
    {type:'message',role:'user',content:[{type:'output_text',text:'user reflection'}]},
    {type:'message',role:'assistant',content:[{type:'output_text',text:'Answer\n\x1b[31mPlain text'}]},
  ],metadata:{note:'raw meta'}};
  const f=fixture({reply:()=>done});
  await f.run(`recover ${publicId}`);
  assert.doesNotMatch(JSON.stringify(f.reports),/Answer|hidden reasoning|user reflection|raw meta|unsafe top-level/);
  await f.run(`result ${publicId}`);
  const shown=f.reports.at(-1)?.rows[0]?.details?.join('');
  assert.match(shown??'',/Answer/);
  assert.doesNotMatch(shown??'',/hidden reasoning|user reflection|raw meta|unsafe top-level|\x1b/);
  await f.run(`result ${publicId} result.txt`);
  assert.deepEqual(f.verified,['result.txt']);
  assert.equal(f.files[0]?.[0],'result.txt');
  assert.match(f.files[0]?.[1]??'',/Answer/);

  const noOutput=fixture({reply:()=>({...done,output:[]})});
  await noOutput.run(`recover ${publicId}`);
  await noOutput.run(`result ${publicId}`);
  assert.match(noOutput.messages.join(' '),/no.log|retention/i);
  const echo=fixture({reply:()=>({...done,output:[{type:'message',role:'assistant',content:[{type:'output_text',text:`Answer ${secret}`}]}]})});
  await echo.run(`recover ${publicId}`);
  await echo.run(`result ${publicId} result.txt`);
  assert.deepEqual(echo.files,[]);
  assert.doesNotMatch(JSON.stringify(echo.reports)+echo.messages.join(' '),new RegExp(secret));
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
