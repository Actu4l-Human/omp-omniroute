import assert from 'node:assert/strict';
import {test,type TestContext} from 'node:test';
import {mkdir,mkdtemp,readFile,rm,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {ExtensionCommandContext} from '@oh-my-pi/pi-coding-agent';
import {readConfig,mapCatalog} from '../src/catalog.ts';
import {requestOperation,GatewayError} from '../src/gateway.ts';
import {RequestHistory} from '../src/history.ts';
import {Activity} from '../src/activity.ts';
import {createReceipts} from '../src/receipts.ts';
import {readOperationFile,saveOperationFile} from '../src/operation-files.ts';
import {runOperation,type Operation} from '../src/operations.ts';
import type {Registration} from '../src/registration.ts';

const config=readConfig({OMNIROUTE_BASE_URL:'https://example.invalid/team/v1'}),key='synthetic-operation-key';
async function temp(t:TestContext){const root=await mkdtemp(join(tmpdir(),'omp-local-ops-'));t.after(()=>rm(root,{recursive:true,force:true}));return root;}
function fixture(response?:(path:string)=>Response){
  const inspection=new RequestHistory().bind('test-session','main');
  const notices:string[]=[],calls:string[]=[];
  let active=true,credential=key,session='test-session',answer=true;
  const ctx={mode:'tui',hasUI:true,cwd:process.cwd(),isIdle:()=>true,sessionManager:{getSessionId:()=>session},
    ui:{notify:(text:string)=>notices.push(text),confirm:async(_title:string,message:string,options:{initialIndex:number})=>{
      assert.equal(options.initialIndex,1);assert.ok(!message.includes(key));return answer;
    }},modelRegistry:{getApiKeyForProvider:async()=>credential}} as unknown as ExtensionCommandContext;
  const credentials={generation:1};
  Object.assign(ctx.modelRegistry,{authStorage:{credentials}});
  const provider={inspection,ownsSource:()=>active,ownsCatalog:()=>true,wireSessionId:()=>undefined,state:{config,catalog:mapCatalog({data:[]},config)}} as unknown as Registration;
  const run=(action:(op:Operation)=>Promise<void>)=>runOperation({ctx,provider,fetchImpl:async(url,init)=>{
    assert.equal(init?.redirect,'error');assert.equal(new Headers(init?.headers).get('authorization'),`Bearer ${key}`);
    calls.push(String(url));return response?.(new URL(String(url)).pathname)??Response.json({success:true});
  }},action);
  return {ctx,provider,credentials,notices,calls,run,retire:()=>{active=false;},rotate:()=>{credential='different-key';},branch:()=>{session='other-session';},decline:()=>{answer=false;}};
}

test('resumed job work proves the original session and credential and never inherits an upload approval',async()=>{
  for(const change of ['none','credential','session','source','clear','cancel']){
    const h=fixture(),controller=new AbortController();
    let resume:Operation['resume'];
    await h.run(async op=>{assert.ok(await op.confirm('Send?','Send once'));resume=op.resume;});
    if(change==='credential')h.rotate();
    if(change==='session')h.branch();
    if(change==='source')h.retire();
    if(change==='clear')h.provider.inspection.cancelDiagnostics();
    if(change==='cancel')controller.abort();
    const result=await resume!(controller.signal,async op=>{
      await assert.rejects(op.request('responses',{method:'POST',body:{}}));
      return op.request('responses/resp_example1234567');
    });
    assert.deepEqual(result,change==='none'?{success:true}:undefined,change);
    assert.equal(h.calls.length,change==='none'?1:0);
  }
});

test('an Agent Hub started before the first chat can follow its newly assigned wire only under the original credential and binding',async()=>{
  for(const scenario of ['first-wire','changed-key','retired','new-branch']){
    const h=fixture();
    Object.assign(h.ctx,{agent:{kind:'main'}});
    h.provider.state.config={...config,jobs:true,remoteAgents:true};h.provider.state.lastSuccess=1;
    let resume:Operation['resumeTurn'];
    await h.run(async op=>{resume=op.resumeTurn;});
    assert.ok(resume);
    h.provider.wireSessionId=()=> 'primary-assigned';
    if(scenario==='changed-key')h.rotate();
    if(scenario==='retired')h.provider.inspection.cancelDiagnostics();
    if(scenario==='new-branch')h.branch();
    await resume(new AbortController().signal,async op=>{
      if(await op.confirm('Start a new remote turn?','One approved message'))await op.request('responses',{method:'POST'});
    });
    assert.equal(h.calls.length,scenario==='first-wire'?1:0);
  }
});
test('a follow-up is one new approved response, not a general monitor POST permit; moving in the tree cancels a delayed approval',async()=>{
  for(const transition of ['ok','tree','deny','key','plan']){
    const h=fixture();
    let revision=1;
    Object.defineProperty(h.ctx.sessionManager,'branchNavigationRevision',{get:()=>revision});
    Object.assign(h.ctx,{agent:{kind:'main'}});
    h.provider.state.config={...config,jobs:true,remoteAgents:true};
    h.provider.state.lastSuccess=1;
    let resume:Operation['resumeTurn'];
    await h.run(async op=>{resume=op.resumeTurn;});
    assert.ok(resume);
    const result=await resume(new AbortController().signal,async op=>{
      await assert.rejects(op.request('responses',{method:'POST'}));
      if(transition==='deny')h.decline();
      if(!await op.confirm('Approve new assignment?','One submission'))return;
      await assert.rejects(op.request('images/upscale',{method:'POST'}));
      if(transition==='tree')revision++;
      if(transition==='key')h.rotate();
      if(transition==='plan')Object.assign(h.ctx,{sessionModes:{getState:()=>({plan:{status:'active'}})}});
      if(transition!=='ok'){await assert.rejects(op.request('responses',{method:'POST'}));return;}
      const reply=await op.request('responses',{method:'POST'});
      await assert.rejects(op.request('responses',{method:'POST'}));
      await assert.rejects(op.request('batches/batch_private'));
      return reply;
    });
    assert.deepEqual(result,transition==='ok'?{success:true}:undefined);
    assert.equal(h.calls.length,transition==='ok'?1:0);
  }
});

test('specialty and comparison operations retain the gateway prefix and send fixed privacy requests to the configured origin only',async()=>{
  for(const path of ['embeddings','rerank','chat/completions']){
    const sent:Request[]=[];
    const dispatch=async(input:RequestInfo|URL,init?:RequestInit)=>{sent.push(new Request(input,init));return Response.json({ok:true});};
    await requestOperation(config,key,dispatch,path,{method:'POST',body:{model:'test'}});
    assert.equal(sent[0].url,'https://example.invalid/team/v1/'+path);
    for(const control of ['no-log','no-memory','no-cache'])assert.equal(sent[0].headers.get('x-omniroute-'+control),'true');
    assert.equal(sent[0].redirect,'error');
    await assert.rejects(requestOperation(config,key,dispatch,path),{code:'config'});
    assert.equal(sent.length,1);
  }
});
test('handing an approved operation to OMP preserves output ownership, limits progress and releases on cancellation',async t=>{
  const cwd=await temp(t);
  for(const transition of ['complete','cancel','rotate','clear','refuse']){
    const h=fixture(),controller=new AbortController(),progress:string[]=[],path=transition+'.txt';
    let body:((job:any)=>Promise<string>)|undefined,requests=0,skipped=0;
    Object.assign(h.ctx,{cwd,startAsyncJob:(_label:string,job:typeof body)=>{
      if(transition==='refuse')throw new Error('job cap');
      body=job;return 'local-job';
    }});
    h.provider.state.config={...config,backgroundJobs:true};
    const host={provider:h.provider,ctx:h.ctx,fetchImpl:async()=>{requests++;return Response.json({});}};
    await runOperation(host,async op=>{
      await op.checkOutput(path);
      assert.equal(await op.confirm('Continue?','Process a document'),true);
      await op.perform!('Document OCR',async()=>{
        await op.request('ocr',{method:'POST',body:{}});
        await op.save(path,'private OCR result');
        op.notify('Document saved.');
      },()=>{skipped++;});
    },{background:true});
    assert.equal(requests,0);
    if(transition!=='refuse'){
      assert.ok(body);
      let reserved=false;
      await h.run(async op=>{await op.checkOutput(path);reserved=true;});
      assert.equal(reserved,false);
      if(transition==='cancel')controller.abort();
      if(transition==='rotate')h.rotate();
      if(transition==='clear')h.provider.inspection.cancelDiagnostics();
      const result=body({jobId:'local-job',signal:controller.signal,isShutdown:()=>false,reportProgress:async(s:string)=>{progress.push(s);}});
      if(transition==='complete'){
        assert.doesNotMatch(await result,/private OCR result|synthetic-operation-key|test-session/);
        assert.equal(requests,1);assert.equal(await readFile(join(cwd,path),'utf8'),'private OCR result');
        assert.ok(progress.length);assert.equal(skipped,0);continue;
      }
      await assert.rejects(result);assert.equal(skipped,1);
    }
    assert.equal(requests,0);await assert.rejects(readFile(join(cwd,path)),{code:'ENOENT'});
    let released=false;
    const other=fixture();Object.assign(other.ctx,{cwd});
    await other.run(async op=>{await op.checkOutput(path);released=true;});assert.ok(released);
  }
});

test('accepted background work outlives the foreground turn and cannot report completion without a receipt',async()=>{
  for(const receipt of [true,false]){
    const h=fixture(),turn=new AbortController(),job=new AbortController();
    const posted=Promise.withResolvers<void>(),finish=Promise.withResolvers<void>();
    let result:Promise<string>|undefined,count=0;
    Object.assign(h.ctx,{startAsyncJob:(_name:string,start:Function)=>{
      result=start({signal:job.signal,reportProgress:async()=>{}});return 'native-job';
    }});
    h.provider.state.config={...config,backgroundJobs:true};
    await runOperation({provider:h.provider,ctx:h.ctx,fetchImpl:async()=>{count++;return Response.json({});}},async op=>{
      await op.confirm('Submit?','Approved work');
      await op.perform!('Video',async()=>{
        posted.resolve();await finish.promise;
        if(!receipt)return;
        await op.request('music/generations',{method:'POST',body:{model:'vendor/music'}});
        op.notify('File saved.');
      });
    },{signal:turn.signal,background:true});
    await posted.promise;turn.abort();finish.resolve();assert.ok(result);
    if(receipt){assert.match(await result,/completed/);assert.equal(count,1);}
    else{await assert.rejects(result,/did not confirm completion/);assert.equal(count,0);}
  }
});

test('an unrelated credential revision does not lose a paid result, but an actual key change does',async()=>{
  for(const rotate of [true,false]){
    const h=fixture();
    await h.run(async op=>{
      h.credentials.generation++;
      if(rotate)h.rotate();
      await op.revalidate!();
      if(op.current())op.notify('Owned result.');
    });
    assert.equal(h.notices.includes('Owned result.'),!rotate);
  }
});

test('Fal monitoring can only request bounded status, never attested results or server-selected targets',async()=>{
  const id='c0b78935-1f55-4cee-b3a0-7cf6ae07b321',h=fixture();
  await h.run(async op=>{
    await op.request(`fal/jobs/${id}`,{query:{result:'false'}});
    for(const options of [{},{query:{result:'true'}},{query:{result:'false',extra:'id'}}]){
      await assert.rejects(op.request(`fal/jobs/${id}`,options),{code:'config'});
    }
  });
  assert.deepEqual(h.calls,[`https://example.invalid/team/v1/fal/jobs/${id}?result=false`]);
});

test('an approval authorizes a single bounded request, never a retry or an unrelated gateway path',async()=>{
  const h=fixture();let result:unknown;
  await h.run(async op=>{
    assert.ok(await op.confirm('Submit?',`Charge scope ${key}`));
    result=await op.request('responses',{method:'POST',body:{model:'model'}});
    await op.request('responses',{method:'POST',body:{model:'model'}});
  });
  assert.deepEqual(result,{success:true});assert.deepEqual(h.calls,['https://example.invalid/team/v1/responses']);
  assert.match(h.notices.join(' '),/approval|confirmation/i);
  for(const target of ['https://wrong.invalid/me/usage','../other','me/quota/%2e%2e','files/abc/content?raw=true','/v1/voices','combos#suffix','session-leases','management/proxies']){
    await assert.rejects(requestOperation(config,key,async()=>{throw new Error('must never fetch');},target),{code:'config'});
  }
});

test('no post or live quota probe survives lost consent, credential, session or owner',async()=>{
  for(const before of ['cancel','rpc','rotate','retire','branch','move']){
    const h=fixture();if(before==='cancel')h.decline();if(before==='rpc')Object.assign(h.ctx,{mode:'rpc'});
    await h.run(async op=>{
      if(!await op.confirm('Check quotas?','May be billable'))return;
      if(before==='rotate')h.rotate();if(before==='retire')h.retire();if(before==='branch')h.branch();
      if(before==='move')Object.assign(h.ctx.sessionManager,{getCwd:()=>join(h.ctx.cwd,'moved')});
      await op.request('me/quota/claude');
    });
    assert.deepEqual(h.calls,[],before);
  }
});

test('each approved comparison and notification-only embedding probe has its own receipt without disclosing the input',async()=>{
  const {ctx,provider,notices}=fixture();
  const receipts=createReceipts({on(){}} as never),activity=new Activity(provider,{} as never);
  provider.state.config={...config,retrieval:true};provider.state.lastSuccess=1;
  let sent=0;
  const host={ctx,provider,activity,receipts,fetchImpl:async()=>Response.json({usage:{cost:++sent/100}})};
  await runOperation(host,async op=>{
    for(const model of ['test/first','test/second']){
      assert.ok(await op.confirm('Compare?',model));
      await op.request('chat/completions',{method:'POST',body:{model,prompt:'sensitive sample'}});
    }
    await op.report({title:'comparison',headers:[],rows:[]});
  });
  await runOperation(host,async op=>{
    assert.ok(await op.confirm('Probe?','Check size'));
    await op.request('embeddings',{method:'POST',body:{model:'test/embed'}});
    op.notify('Probe finished');
  });
  Object.assign(ctx,{hasUI:false});
  await runOperation(host,op=>receipts.command.run(op,''));
  const report=JSON.parse(notices.at(-1)!);
  assert.deepEqual(report.rows.map((row:{cells:string[]})=>row.cells[2]),['Reported $0.03','Reported $0.02','Reported $0.01']);
  assert.doesNotMatch(JSON.stringify(report),/sensitive sample|synthetic-operation-key/);
});
test('a paid reply survives unrelated credential-store changes but is withheld after an actual key switch',async()=>{
  for(const changed of [false,true]){
    const h=fixture(()=>{
      h.credentials.generation++;if(changed)h.rotate();
      return Response.json({id:'private-result'});
    });
    await h.run(async op=>{
      if(!await op.confirm('Start?','Billable'))return;
      const answer=await op.request('responses',{method:'POST'}) as {id:string};
      op.notify(answer.id);
    });
    assert.equal(h.calls.length,1);
    assert.equal(h.notices.includes('private-result'),!changed);
    if(changed)assert.match(h.notices.join(' '),/credited|charged|owner|credential/i);
  }
});

test('the cost ledger accepts a revalidated reply after unrelated credentials change but never attributes it to a rotated key',async()=>{
  for(const rotate of [false,true]){
    const h=fixture(),activity=new Activity(h.provider,{} as never);
    await runOperation({provider:h.provider,ctx:h.ctx,activity,fetchImpl:async()=>{
      h.credentials.generation++;if(rotate)h.rotate();
      return Response.json({usage:{cost:.012}});
    }},async op=>{
      assert.equal(await op.confirm('Convert?','One request'),true);
      await op.request('ocr',{method:'POST'});
    });
    assert.equal(activity.totals(activity.scope(key))?.reportedUsd,rotate?undefined:.012);
    assert.equal(activity.totals(activity.scope('different-key'))?.reportedUsd,undefined);
  }
});
test('a slow decision and upload do not strand a batch, but approval cannot fund another request or file',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1_000});
  for(const second of ['batches','responses','different file']){
    const h=fixture(path=>{
      if(path.endsWith('/files'))t.mock.timers.tick(95_000);
      return Response.json({id:'approved-file'});
    });
    Object.assign(h.ctx.ui,{confirm:async()=>{t.mock.timers.tick(55_000);return true;}});
    await h.run(async op=>{
      if(!await op.confirm('Upload and submit?','Two calls',2))return;
      t.mock.timers.tick(7_000);
      await op.request('files',{method:'POST',body:new FormData()});
      await op.request(second==='responses'?second:'batches',{method:'POST',body:{input_file_id:second==='different file'?'other':'approved-file'}});
    });
    assert.deepEqual(h.calls.map(url=>new URL(url).pathname),second==='batches'?['/team/v1/files','/team/v1/batches']:['/team/v1/files']);
  }
});

test('operation labels are cleaned before clipping and exceptions never print the credential',async()=>{
  const h=fixture();await h.run(async op=>{
    op.notify('ok\u001b[0m '+op.safe(`cost: ${key}`,12));throw new Error(`unsafe response ${key}`);
  });
  assert.ok(h.notices.join('').includes('ok'));assert.doesNotMatch(h.notices.join(''),/synthe|\u001b/);
});

test('multipart and binary payloads preserve bytes, timeouts and trusted headers, and never reflect a server error body',async()=>{
  const body=new FormData();body.set('file',new Blob(['abcd']),'sample.wav');
  const response=await requestOperation(config,key,async(url,init)=>{
    assert.equal(String(url),'https://example.invalid/team/v1/audio/translations');assert.equal(init?.body,body);
    assert.equal(new Headers(init?.headers).has('content-type'),false);
    return new Response(Uint8Array.of(0,128,255),{headers:{'content-type':'audio/mpeg'}});
  },'audio/translations',{method:'POST',body,response:'auto'});
  assert.deepEqual(response,Buffer.from([0,128,255]));
  await assert.rejects(requestOperation(config,key,async()=>new Response('abcd'),'voices',{response:'text',maxBytes:3}),{code:'too-large'});
  for(const [code,safe] of [['persistent_not_offered','persistent_not_offered'],['reflected-private-code',undefined]]){
    await assert.rejects(requestOperation(config,key,async()=>Response.json({error:{code,message:key}},{status:400}),'responses',{method:'POST',body:{}}),e=>
      e instanceof GatewayError && e.serviceCode===safe && !String(e).includes(key) && !JSON.stringify(e).includes('reflected-private'));
  }
});

test('a competing submission or a file created during approval prevents a charge, with no clobber',async t=>{
  const cwd=await temp(t),a=fixture(),b=fixture();
  Object.assign(a.ctx,{cwd});Object.assign(b.ctx,{cwd});
  let entered=false;
  const send=async(op:Operation)=>{
    if(await op.confirm('Submit?','Creates result.txt'))await op.request('ocr',{method:'POST',body:{input:'document'}});
  };
  await a.run(async op=>{
    await op.checkOutput('result.txt');entered=true;
    await b.run(async other=>{await other.checkOutput('result.txt');await send(other);});
    await writeFile(join(cwd,'result.txt'),'mine');await send(op);
  });
  assert.equal(entered,true);
  assert.equal(await readFile(join(cwd,'result.txt'),'utf8'),'mine');
  assert.deepEqual(a.calls,[]);assert.deepEqual(b.calls,[]);
  assert.match(b.notices.join(' '),/reserved|progress/);
  await rm(join(cwd,'result.txt'));
  await b.run(async other=>{await other.checkOutput('result.txt');await send(other);});
  assert.deepEqual(b.calls,[config.baseUrl+'/ocr']);
});

test('operation files reject traversal, oversized input, links, secrets and racing publication',async t=>{
  const cwd=await temp(t);await mkdir(join(cwd,'in'));await writeFile(join(cwd,'in','input.txt'),'valid');
  assert.equal((await readOperationFile(cwd,'in/input.txt',5)).toString(),'valid');
  await writeFile(join(cwd,'.env'),'private');
  for(const name of ['.env','in/../.env',join(cwd,'in','input.txt'),'in/input.txt'])await assert.rejects(readOperationFile(cwd,name,4));
  if(process.platform!=='win32'){
    await symlink('in',join(cwd,'link'));await assert.rejects(readOperationFile(cwd,'link/input.txt'));
    await symlink('in/input.txt',join(cwd,'other.txt'));await assert.rejects(saveOperationFile(cwd,'other.txt','no'));
  }
  const written=await Promise.allSettled(['abc','def'].map(bytes=>saveOperationFile(cwd,'out.txt',bytes)));
  assert.equal(written.filter(r=>r.status==='fulfilled').length,1);
  assert.match(await readFile(join(cwd,'out.txt'),'utf8'),/^(abc|def)$/);
  await assert.rejects(saveOperationFile(cwd,'../out.txt','no'));
  await assert.rejects(saveOperationFile(cwd,'no.js','code'));
  await assert.rejects(saveOperationFile(cwd,'AGENTS.md','untrusted remote output'));
  await assert.rejects(saveOperationFile(cwd,'stale.txt','wrong',()=>false));
  await assert.rejects(readFile(join(cwd,'stale.txt')),{code:'ENOENT'});
  assert.equal(await readFile(join(cwd,'in','input.txt'),'utf8'),'valid');
});
