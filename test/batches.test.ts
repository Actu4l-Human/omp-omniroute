import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import test from 'node:test';
import {batchCommands} from '../src/batches.ts';
import {mapCatalog,readConfig} from '../src/catalog.ts';
import type {Operation,OperationReport} from '../src/operations.ts';

const file='file-0123456789abcdef01234567';
const output='file-123456789abcdef012345678';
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
function fixtures(options:{content?:string; request?:Request; approve?:boolean|((title:string)=>boolean); catalogCurrent?:()=>boolean}={}){
  let current=true,owner='first-credential',receipts:unknown;
  const calls:Parameters<Request>[]=[];
  const approvals:Parameters<Operation['confirm']>[]=[];
  const notices:string[]=[];
  const reports:OperationReport[]=[];
  const saves:[string,Uint8Array|string][]=[];
  const reads:string[]=[];
  const existing=new Set<string>();
  const op={catalog,config,signal:new AbortController().signal,current:()=>current,catalogCurrent:options.catalogCurrent??(()=>true),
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
  return {op,run:(args:string)=>batchCommands[0].run(op,args),calls,approvals,reports,notices,saves,reads,existing,
    receipts:()=>receipts,changeOwner:()=>{owner='second-credential';},invalidate:()=>{current=false;}};
}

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

test('batches only lists and acts on receipts for the current effective credential',async()=>{
  const f=fixtures();
  await f.run('submit test.jsonl');
  await f.run('list');
  assert.match(JSON.stringify(f.reports.at(-1)),new RegExp(batch));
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
