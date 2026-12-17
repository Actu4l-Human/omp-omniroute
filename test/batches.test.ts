import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import test from 'node:test';
import {batchCommands} from '../src/batches.ts';
import {mapCatalog,readConfig} from '../src/catalog.ts';
import {GatewayError} from '../src/gateway.ts';
import type {Operation,OperationReport} from '../src/operations.ts';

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
  choose?:(choices:readonly string[],step:number)=>string|undefined; input?:Operation['input']}={}){
  let current=true,interactive=!!options.choose,owner='first-credential',receipts:unknown;
  const calls:Parameters<Request>[]=[];
  const approvals:Parameters<Operation['confirm']>[]=[];
  const notices:string[]=[];
  const reports:OperationReport[]=[];
  const saves:[string,Uint8Array|string][]=[];
  const reads:string[]=[];
  const menus:(readonly string[])[]=[];
  const existing=new Set<string>();
  const op={catalog,config,ctx:{hasUI:true,mode:'tui',agent:{kind:'main'}},signal:new AbortController().signal,
    current:()=>current,get interactive(){return interactive;},
    catalogCurrent:options.catalogCurrent??(()=>true),
    async choose(_title:string,choices:readonly string[]){
      menus.push(choices);
      return options.choose?.(choices,menus.length-1);
    },
    input:options.input,
    hasSecret:(value:string)=>value.includes(secret),hash:(value:string)=>createHash('sha256').update(owner+'\0'+value).digest('hex'),
    safe:(value:unknown,max=160)=>String(value).replaceAll(secret,'[redacted]').slice(0,max),
    store:{read:async()=>receipts,update:async(name:string,change:(prev:unknown)=>unknown)=>{assert.equal(name,'batches');receipts=change(receipts);}},
    notify:(message:string)=>notices.push(message),report:async(report:OperationReport)=>{reports.push(report);},
    read:async(name:string)=>{reads.push(name);return Buffer.from(options.content??row());},
    checkOutput:async(name:string)=>{if(existing.has(name))throw new Error('Output already exists');},
    save:async(name:string,bytes:Uint8Array|string)=>{saves.push([name,bytes]);},
    confirm:async(...args:Parameters<Operation['confirm']>)=>{
      approvals.push(args);
      return typeof options.approve==='function'?options.approve(args[0]):options.approve??true;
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
  return {op,run:(args:string)=>batchCommands[0].run(op,args),calls,approvals,reports,notices,saves,reads,existing,menus,
    receipts:()=>receipts,setReceipts:(value:unknown)=>{receipts=value;},changeOwner:()=>{owner='second-credential';},
    invalidate:()=>{current=false;},leaveIdleScope:()=>{interactive=false;}};
}

function savedReceipt(op:Operation,id:string|null,inputFile=file,route=endpoint){
  return {id,file:inputFile,endpoint:route,proof:op.hash(JSON.stringify(['batch receipt',inputFile,route,id]))};
}

const selectBatch='Select a saved batch';
const submitBatch='Submit a batch';
const batchChoice=`${batch} · ${endpoint}`;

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
    {cells:[batch,file,endpoint,'Submitted']},{cells:['—',errorOutput,endpoint,'File uploaded; check dashboard']},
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

test('watch checks the owner, reports batch counts, and never retrieves output files',async()=>{
  const f=fixtures({request:async path=>path==='files'?upload:path==='batches'?state():state({status:'completed',output_file_id:output,
    request_counts:{total:4,completed:3,failed:1},metadata:{name:'private batch name'}})});
  let job:Function|undefined;
  Object.assign(f.op,{config:{...config,backgroundJobs:true},resume:async(_s:AbortSignal,work:Function)=>work(f.op),
    ctx:{startAsyncJob(_label:string,body:Function){job=body;return 'batch-monitor';}}});
  await f.run('submit test.jsonl');
  await f.run(`watch ${batch}`);assert.ok(job);
  const result=await job({signal:f.op.signal,reportProgress:async()=>{},isShutdown:()=>false});
  assert.match(result,/3 completed.*1 failed/);assert.doesNotMatch(result,/private batch name|file-/);
  job=undefined;f.changeOwner();await f.run(`watch ${batch}`);assert.equal(job,undefined);
  assert.deepEqual(f.calls.map(([path])=>path),['files','batches',`batches/${batch}`]);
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
    assert.match(notice,/Check Batches/);
    assert.match(notice,/Do not resubmit/);
    assert.doesNotMatch(notice,new RegExp(`no batch creation request was sent|${secret}`,'i'));
    await f.run('list');
    assert.deepEqual(f.reports.at(-1)?.rows,[{cells:['—',file,endpoint,'File uploaded; check dashboard']}]);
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

test('batches only lists and acts on receipts for the current effective credential',async()=>{
  const f=fixtures();
  await f.run('submit test.jsonl');
  await f.run('');
  assert.match(JSON.stringify(f.reports.at(-1)),new RegExp(batch));
  assert.deepEqual(f.menus,[]);
  for(const [id,changed] of [[foreign,false],[batch,true]] as const){
    if(changed)f.changeOwner();
    await f.run(`status ${id}`);
    await f.run(`cancel ${id}`);
    await f.run(`result ${id} output.jsonl`);
  }
  await f.run('list');
  assert.deepEqual(f.reports.at(-1)?.rows,[]);
  assert.deepEqual(f.calls.map(([path])=>path),['files','batches']);
  assert.equal(f.approvals.length,1);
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
  const f=fixtures({request:async path=>{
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
  await f.run(`result ${batch} output.jsonl`);
  assert.deepEqual(f.calls.slice(2).map(([path])=>path),[`batches/${batch}`,`files/${output}/content`]);
  assert.equal(f.calls.at(-1)?.[1]?.response,'bytes');
  assert.match(f.approvals.at(-1)![1],/output\.jsonl/);
  assert.deepEqual(f.saves,[['output.jsonl',content]]);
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

test('the result action stops when a status response names another input file',async()=>{
  const f=fixtures({request:async path=>{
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
});
