import assert from 'node:assert/strict';
import {test,type TestContext} from 'node:test';
import {existsSync} from 'node:fs';
import {mkdir,mkdtemp,readFile,rm,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {ExtensionCommandContext} from '@oh-my-pi/pi-coding-agent';
import {readConfig,mapCatalog} from '../src/catalog.ts';
import {recordCatalogAcceptance} from '../src/catalog-acceptance.ts';
import {requestOperation,GatewayError,type OperationOptions} from '../src/gateway.ts';
import {RequestHistory} from '../src/history.ts';
import {Activity} from '../src/activity.ts';
import {UsageInsights} from '../src/usage-insights.ts';
import {createReceipts} from '../src/receipts.ts';
import {documentActions,documentCommands} from '../src/documents.ts';
import {searchCommands,SearchMetrics} from '../src/web-search.ts';
import {readOperationFile,saveOperationFile} from '../src/operation-files.ts';
import {perform,runOperation,withWorkingMessage,type Operation,type OperationReport} from '../src/operations.ts';
import type {Registration} from '../src/registration.ts';

const config=readConfig({OMNIROUTE_BASE_URL:'https://example.invalid/team/v1'}),key='synthetic-operation-key';
async function temp(t:TestContext){const root=await mkdtemp(join(tmpdir(),'omp-local-ops-'));t.after(()=>rm(root,{recursive:true,force:true}));return root;}
function fixture(response?:(path:string)=>Response){
  const inspection=new RequestHistory().bind('test-session','main');
  const notices:string[]=[],calls:string[]=[];
  let active=true,credential=key,session='test-session',answer=true;
  const ctx={mode:'tui',hasUI:true,cwd:process.cwd(),isIdle:()=>true,models:{current:()=>undefined},sessionManager:{getSessionId:()=>session},
    ui:{notify:(text:string)=>notices.push(text),confirm:async(_title:string,message:string,options:{initialIndex:number})=>{
      assert.equal(options.initialIndex,1);assert.ok(!message.includes(key));return answer;
    }},modelRegistry:{getApiKeyForProvider:async()=>credential}} as unknown as ExtensionCommandContext;
  const credentials={generation:1};
  Object.assign(ctx.modelRegistry,{authStorage:{credentials}});
  const provider={inspection,ownsSource:()=>active,ownsCatalog:()=>true,wireSessionId:()=>undefined,state:{config,catalog:mapCatalog({data:[]},config)}} as unknown as Registration;
  recordCatalogAcceptance(provider.state,provider.state.catalog,ctx.modelRegistry);
  const run=(action:(op:Operation)=>Promise<void>)=>runOperation({ctx,provider,fetchImpl:async(url,init)=>{
    assert.equal(init?.redirect,'error');assert.equal(new Headers(init?.headers).get('authorization'),`Bearer ${key}`);
    calls.push(String(url));return response?.(new URL(String(url)).pathname)??Response.json({success:true});
  }},action);
  return {ctx,provider,credentials,notices,calls,run,retire:()=>{active=false;},rotate:()=>{credential='different-key';},branch:()=>{session='other-session';},decline:()=>{answer=false;}};
}

const ticketId='396c2880-50d9-4a25-a386-c24f04632b63';
const ticketPath=`quota-recoveries/${ticketId}`;
const recovery={session:`omp-${'a'.repeat(32)}`,turn:ticketId};
const messages=[{role:'user',content:'fixture prompt'}];
const recoverable={model:'vendor/chat',messages,stream:false};

test('recovery uses only the pinned API root, opaque opt-in headers and a single standalone turn',async()=>{
  const sent:{url:string;headers:Headers;body:unknown;method:string}[]=[];
  const statuses:[number,boolean][]=[];
  const onRecoveryResponse=(status:number,done:boolean)=>statuses.push([status,done]);
  const request=async(path:string,options:OperationOptions)=>requestOperation(config,key,async(url,init)=>{
    assert.equal(init?.redirect,'error');
    sent.push({url:String(url),method:init!.method!,body:init?.body?JSON.parse(String(init.body)):undefined,headers:new Headers(init?.headers)});
    return init?.method==='POST'?Response.json({recovery:{id:ticketId,state:'pending',poll:'https://untrusted.invalid'}},{status:202}):
      Response.json({choices:[]},{headers:{'X-OmniRoute-Recovery-State':'completed'}});
  },path,options);
  for(const [path,body] of [['chat/completions',recoverable],['responses',{model:'vendor/chat',stream:false,input:messages}]] as const){
    await request(path,{method:'POST',body,recovery,onRecoveryResponse});
    const call=sent.at(-1)!;
    assert.equal(call.url,`${config.baseUrl}/${path}`);assert.deepEqual(call.body,body);
    assert.equal(call.headers.get('x-omniroute-quota-recovery'),'auto');
    assert.equal(call.headers.get('x-omniroute-session'),recovery.session);
    assert.equal(call.headers.get('x-omniroute-recovery-turn'),recovery.turn);
    assert.equal(call.headers.get('authorization'),`Bearer ${key}`);
    assert.equal(call.headers.has('x-omniroute-no-log'),false);
  }
  await request(ticketPath,{onRecoveryResponse});
  assert.deepEqual(statuses,[[202,false],[202,false],[200,true]]);
  assert.equal(sent[2].headers.has('x-omniroute-quota-recovery'),false);
  for(const body of [{...recoverable,stream:true},{...recoverable,tools:[]},{...recoverable,messages:[...messages,...messages]},
    {...recoverable,previous_response_id:'other'},{...recoverable,messages:[{role:'tool',content:'private'}]},
    {...recoverable,messages:[{...messages[0],tool_calls:[]}]}, {...recoverable,model:'../invalid'}]){
    await assert.rejects(request('chat/completions',{method:'POST',body,recovery}),GatewayError);
  }
  const submit={method:'POST',recovery,body:recoverable} as const;
  for(const [path,options] of [ ['responses',submit],['embeddings',submit],['chat/completions',{...submit,query:{}}],
    ['chat/completions',{...submit,recovery:{...recovery,turn:'\ninvalid'}}],['chat/completions',{...submit,recovery:{...recovery,session:'raw-id'}}],
    ['quota-recoveries',{method:'DELETE'}],[ticketPath,{method:'POST'}],[ticketPath,{query:{result:'true'}}],
    [ticketPath+'/result',{}],[ticketPath,{recovery}],['quota-recoveries/not-a-uuid',{method:'DELETE'}],
    ['models/query',{method:'POST',body:{limit:0}}],['models/query',{method:'POST',body:{prompt:'private'}}],
    ['models/query',{method:'POST',body:{limit:2},query:{q:'private'}}]] as const){
    await assert.rejects(request(path,options),GatewayError);
  }
  assert.equal(sent.length,3);
});

test('recovery needs fresh one-use approval, jobs and a live non-planning terminal; a private report never falls back to notify',async()=>{
  for(const mode of ['ok','disabled','no-log','plan','lost-catalog','no-consent']){
    const h=fixture();let plan=false;
    Object.assign(h.ctx,{sessionModes:{getState:()=>({plan:{status:plan?'active':'inactive'}})}});
    h.provider.state.config={...config,jobs:mode!=='disabled',noLog:mode==='no-log'};
    h.provider.state.lastSuccess=1;
    await h.run(async op=>{
      await op.report({title:'Private result',headers:[],rows:[],notes:['never deliver this output']},{private:true});
      const submit=()=>op.request('chat/completions',{method:'POST',body:recoverable,recovery});
      if(mode!=='no-consent')assert.ok(await op.confirm('Submit?','One standalone call'));
      plan=mode==='plan';
      if(mode==='lost-catalog')h.provider.state.lastGood=true;
      if(mode==='ok'){
        await submit();await assert.rejects(submit());
        assert.ok(await op.confirm('Cancel?','One pending ticket'));
        await op.request(ticketPath,{method:'DELETE'});
        await assert.rejects(op.request(ticketPath,{method:'DELETE'}));
      }else await assert.rejects(submit(),{code:'config'});
    });
    assert.doesNotMatch(h.notices.join(' '),/never deliver/);
    assert.match(h.notices.join(' '),/Private viewer unavailable/);
    assert.equal(h.calls.length,mode==='ok'?2:0,mode);
  }
});

test('a quota ticket acknowledgement is not a bill, but a direct result counts once for both APIs',async()=>{
  for(const path of ['chat/completions','responses']){
    const h=fixture();
    const settings={...config,jobs:true};
    Object.assign(h.provider.state,{config:settings,lastSuccess:1});
    const activity=new Activity(h.provider,new UsageInsights(settings));
    const statuses:number[]=[];
    const host={ctx:h.ctx,provider:h.provider,activity,fetchImpl:async()=>statuses.length===0?
      Response.json({recovery:{id:ticketId,state:'pending'},usage:{cost:5}},{status:202}):
      Response.json({model:recoverable.model,usage:{cost:0.01}})};
    for(const expected of [undefined,0.01]){
      await runOperation(host,async op=>{
        await op.confirm('Approve?','One isolated turn');
        const body=path==='responses'?{model:recoverable.model,input:messages,stream:false}:recoverable;
        await op.request(path,{method:'POST',body,recovery,onRecoveryResponse:status=>statuses.push(status)});
      });
      assert.equal(activity.totals(activity.scope(key))?.reportedUsd,expected);
    }
    assert.deepEqual(statuses,[202,200]);
  }
});

test('model shortlists need no paid grant, and cannot trigger a charge or authorize a paid request',async()=>{
  const h=fixture();
  h.provider.state.lastSuccess=1;
  const activity=new Activity(h.provider,new UsageInsights(config));
  const requests:string[]=[];
  await runOperation({provider:h.provider,ctx:h.ctx,activity,fetchImpl:async(url,init)=>{
    requests.push(String(url));assert.equal(init?.method,'POST');
    assert.deepEqual(JSON.parse(String(init.body)),{limit:3});
    return Response.json({object:'list',data:[],usage:{cost:100}});
  }},async op=>{
    await op.request('models/query',{method:'POST',body:{limit:3}});
    await assert.rejects(op.request('responses',{method:'POST',body:{}}));
    assert.equal(activity.totals(op.activityScope)?.reportedUsd,undefined);
  });
  assert.deepEqual(requests,[`${config.baseUrl}/models/query`]);
  assert.deepEqual(h.notices,[]);
});
const ocrCommand=documentCommands.find(({name})=>name==='media ocr')!.run;
const ocrTool=documentActions.find(({name})=>name==='omniroute_ocr')!.run;
const ocrModel='mistral/mistral-ocr-2512';
const ocrSource='UklGRjYAAABXRUJQVlA4ICoAAABwAQCdASoBAAEAAUAmJaACdAFAAAD+3FFB8XL/+oM//1Bn/+oM/TwAAAA=';
const ocrReply=()=>Response.json({model:'mistral-ocr-2512',pages:[{index:0,markdown:'# Extracted'}]});
const paintLabel=(label:string)=>[['working',label],['status','omniroute-foreground',label]];
const clearLabel=[['working'],['status','omniroute-foreground',undefined]];

function watchWorkingUi(ctx:ExtensionCommandContext,options:{omitted?:'working'|'status';broken?:'working'|'status';output?:string}={}){
  const calls:unknown[][]=[],receivers:boolean[]=[],published:boolean[]=[];
  const {omitted,broken,output}=options;
  const record=(receiver:unknown,slot:'working'|'status',args:unknown[])=>{
    calls.push([slot,...args]);receivers.push(receiver===ctx.ui);
    if(output)published.push(existsSync(output));
    if(slot===broken)throw new Error('UI setter unavailable');
  };
  Object.assign(ctx.ui,{
    ...(omitted==='working'?{}:{setWorkingMessage(this:unknown,...args:[]|[string|undefined]){record(this,'working',args);}}),
    ...(omitted==='status'?{}:{setStatus(this:unknown,...args:[string,string|undefined]){record(this,'status',args);}}),
  });
  return {calls,receivers,published};
}

for(const outcome of ['saved','chosen inputs','HTTP 503','aborted','session switched','branch switched','declined',
  'missing working setter','missing footer setter','throwing working setter','throwing footer setter'] as const){
  test(`foreground OCR scopes its working label to approved dispatch and save: ${outcome}`,{timeout:2000},async t=>{
    const h=fixture(),cwd=await temp(t),controller=new AbortController(),output=join(cwd,'extract.md');
    Object.assign(h.ctx,{cwd});
    h.provider.state.config={...config,media:true};
    await writeFile(join(cwd,'scan.webp'),Buffer.from(ocrSource,'base64'));
    const omitted=outcome==='missing working setter'?'working':outcome==='missing footer setter'?'status':undefined;
    const broken=outcome==='throwing working setter'?'working':outcome==='throwing footer setter'?'status':undefined;
    const ui=watchWorkingUi(h.ctx,{omitted,broken,output});
    const expectedSet=paintLabel('OmniRoute: Document OCR …').filter(([slot])=>slot!==omitted);
    const expectedReset=clearLabel.filter(([slot])=>slot!==omitted);
    const expected=[...expectedSet,...expectedReset];
    const approvals:unknown[][][]=[],notices:{text:string;level:string;paints:unknown[][]}[]=[];
    const selected:unknown[][][]=[],inputs=['scan.webp','extract.md'];
    Object.assign(h.ctx.ui,{
      select:async(_title:string,options:string[])=>{selected.push(ui.calls.slice());return options.find(id=>id===ocrModel);},
      input:async()=>{selected.push(ui.calls.slice());return inputs.shift();},
      confirm:async()=>{approvals.push(ui.calls.slice());return outcome!=='declined';},
      notify:(text:string,level:string)=>{notices.push({text,level,paints:ui.calls.slice()});},
    });
    const started=Promise.withResolvers<void>(),release=Promise.withResolvers<Response|undefined>();
    const requests:{url:string;method?:string;paints:unknown[][];signal?:AbortSignal|null}[]=[];
    const running=runOperation({ctx:h.ctx,provider:h.provider,fetchImpl:async(url,init)=>{
      requests.push({url:String(url),method:init?.method,paints:ui.calls.slice(),signal:init?.signal});
      started.resolve();return await release.promise??ocrReply();
    }},op=>ocrCommand(op,outcome==='chosen inputs'?'':`${ocrModel} scan.webp extract.md`),{signal:controller.signal});
    try{
      await Promise.race([started.promise,running]);
      assert.deepEqual(selected,outcome==='chosen inputs'?[[],[],[]]:[]);
      assert.deepEqual(approvals,[[]],JSON.stringify(notices));
      if(outcome==='declined'){
        assert.deepEqual(requests,[]);assert.deepEqual(ui.calls,[]);assert.deepEqual(notices,[]);
        await assert.rejects(readFile(output),{code:'ENOENT'});
        return;
      }
      assert.equal(requests.length,1,JSON.stringify(notices));
      const [request]=requests;
      assert.equal(request.url,'https://example.invalid/team/v1/ocr');assert.equal(request.method,'POST');
      assert.deepEqual(request.paints,expectedSet);
      assert.deepEqual(ui.calls,expectedSet);assert.deepEqual(notices,[]);
      await assert.rejects(readFile(output),{code:'ENOENT'});
      const stale=outcome==='aborted'||outcome==='session switched'||outcome==='branch switched';
      if(outcome==='session switched')h.branch();
      if(outcome==='branch switched')Object.assign(h.ctx.sessionManager,{branchNavigationRevision:2});
      if(outcome==='aborted')controller.abort();
      else release.resolve(outcome==='HTTP 503'?Response.json({error:{message:'private upstream diagnostic'}},{status:503}):undefined);
      await running;
      release.resolve(undefined);
      assert.equal(requests.length,1);assert.deepEqual(ui.calls,expected);
      assert.deepEqual(ui.receivers,expected.map(()=>true));
      const saved=!stale && outcome!=='HTTP 503';
      assert.deepEqual(ui.published,[...expectedSet.map(()=>false),...expectedReset.map(()=>saved)]);
      if(stale){
        if(outcome==='aborted')assert.equal(request.signal?.aborted,true);
        assert.deepEqual(notices,[]);
        await assert.rejects(readFile(output),{code:'ENOENT'});
      }else if(outcome==='HTTP 503'){
        assert.deepEqual(notices,[{text:'OmniRoute request failed (HTTP 503)',level:'warning',paints:expected}]);
        await assert.rejects(readFile(output),{code:'ENOENT'});
      }else{
        assert.deepEqual(notices,[{text:'Saved OCR text (1 returned page) to extract.md. Review as untrusted text.',level:'info',paints:expected}]);
        assert.equal(await readFile(output,'utf8'),'# Extracted\n');
      }
    }finally{
      controller.abort();release.resolve(undefined);await running;
    }
  });
}

for(const mode of ['background','tool','headless'] as const){
  test(`OCR leaves the foreground label alone for ${mode} work`,async t=>{
    const h=fixture(),cwd=await temp(t),ui=watchWorkingUi(h.ctx);
    type Job=Parameters<NonNullable<ExtensionCommandContext['startAsyncJob']>>[1];
    let job:Job|undefined;
    const reports:OperationReport[]=[];
    Object.assign(h.ctx,{cwd,agent:{kind:'main'},toolContext:{hasUI:true},startAsyncJob:(_label:string,work:Job)=>{job=work;return 'local-job';}});
    Object.assign(h.provider.state,{lastSuccess:Date.now(),config:{...config,media:true,nativeTools:'approved',backgroundJobs:true}});
    if(mode==='headless')Object.assign(h.ctx,{hasUI:false,mode:'print'});
    await writeFile(join(cwd,'scan.webp'),Buffer.from(ocrSource,'base64'));
    let requests=0;
    const tool=mode==='tool'?{access:'paid' as const,proposal:'Read scan.webp and publish extract.md',notify:()=>{},
      report:(report:OperationReport)=>reports.push(report),progress:()=>{},queued:()=>{},charge:()=>{}}:undefined;
    await runOperation({ctx:h.ctx,provider:h.provider,fetchImpl:async()=>{requests++;return ocrReply();}},op=>tool
      ?ocrTool(op,{model:ocrModel,input:'scan.webp',output:'extract.md'})
      :ocrCommand(op,`${ocrModel} scan.webp extract.md`),{background:mode==='background',tool});
    if(mode==='background'){
      assert.equal(requests,0);assert.ok(job);
      assert.match(await job({jobId:'local-job',signal:AbortSignal.timeout(2000),isShutdown:()=>false,
        reportProgress:async()=>{}} as Parameters<Job>[0]),/Document OCR completed/);
    }
    assert.deepEqual(ui.calls,[]);
    if(mode==='headless'){
      assert.equal(requests,0);assert.match(h.notices.join('\n'),/main interactive OMP terminal/);
      await assert.rejects(readFile(join(cwd,'extract.md')),{code:'ENOENT'});
    }else{
      assert.equal(requests,1);
      assert.equal(await readFile(join(cwd,'extract.md'),'utf8'),'# Extracted\n');
      if(mode==='tool')assert.match(reports[0]?.title??'',/OCR/);
    }
  });
}

for(const order of ['older first','newer first','session switched','branch switched','branch changes while held'] as const){
  test(`overlapping working labels restore only a live owner: ${order}`,async()=>{
    const h=fixture(),ui=watchWorkingUi(h.ctx);
    const older=Promise.withResolvers<number>(),newer=Promise.withResolvers<number>();
    const first=paintLabel('OmniRoute: Document OCR …'),second=paintLabel('OmniRoute: Remote compaction …');
    Object.assign(h.ctx,{isIdle:()=>false});
    Object.assign(h.ctx.sessionManager,{branchNavigationRevision:1});
    const a=withWorkingMessage(h.ctx,'Document OCR',()=>older.promise);
    if(order==='session switched')h.branch();
    if(order==='branch switched')Object.assign(h.ctx.sessionManager,{branchNavigationRevision:2});
    const b=withWorkingMessage(h.ctx,'Remote compaction',()=>newer.promise);
    if(order==='branch changes while held')Object.assign(h.ctx.sessionManager,{branchNavigationRevision:2});
    try{
      assert.deepEqual(ui.calls,[...first,...second]);
      if(order==='older first'){
        older.resolve(1);assert.equal(await a,1);assert.deepEqual(ui.calls,[...first,...second]);
        newer.resolve(2);assert.equal(await b,2);assert.deepEqual(ui.calls,[...first,...second,...clearLabel]);
      }else{
        newer.resolve(2);assert.equal(await b,2);
        const restore=order==='newer first'?first:clearLabel;
        assert.deepEqual(ui.calls,[...first,...second,...restore]);
        older.resolve(1);assert.equal(await a,1);
        assert.deepEqual(ui.calls,[...first,...second,...restore,...(order==='newer first'?clearLabel:[])]);
      }
    }finally{
      older.resolve(1);newer.resolve(2);await Promise.all([a,b]);
    }
  });
}

test('working-label cleanup preserves the original error even when both UI slots throw',async()=>{
  const h=fixture(),events:string[]=[];
  Object.assign(h.ctx.ui,{
    setWorkingMessage(...args:[]|[string]){events.push(args.length?'working set':'working reset');throw new Error('working slot closed');},
    setStatus(_key:string,value?:string){events.push(value?'footer set':'footer reset');throw new Error('footer closed');},
  });
  const error=new Error('compaction rejected');
  await assert.rejects(withWorkingMessage(h.ctx,'Remote compaction',()=>{events.push('dispatch');throw error;}),
    actual=>actual===error);
  assert.deepEqual(events,['working set','footer set','dispatch','working reset','footer reset']);
});

for(const unavailable of ['abort','stale branch','print mode','no UI','subagent'] as const){
  test(`perform delegates without painting when the foreground label is unavailable: ${unavailable}`,async()=>{
    const h=fixture(),ui=watchWorkingUi(h.ctx),controller=new AbortController();
    Object.assign(h.ctx,unavailable==='print mode'?{mode:'print'}:unavailable==='no UI'?{hasUI:false}:
      unavailable==='subagent'?{agent:{kind:'sub'}}:{});
    let handled=false;
    await runOperation({ctx:h.ctx,provider:h.provider,fetchImpl:async()=>assert.fail('unexpected request')},async op=>{
      if(unavailable==='abort')controller.abort();
      if(unavailable==='stale branch')Object.assign(h.ctx.sessionManager,{branchNavigationRevision:2});
      await perform(op,'Document OCR',async()=>{handled=true;},{working:'Document OCR'});
    },{signal:controller.signal});
    assert.equal(handled,true);assert.deepEqual(ui.calls,[]);
  });
}

test('cancelling an operation during a stalled key lookup releases it without an approval or dispatch',{timeout:1500},async()=>{
  const h=fixture(),gate=Promise.withResolvers<string>(),started=Promise.withResolvers<void>(),controller=new AbortController();
  h.ctx.modelRegistry.getApiKeyForProvider=async()=>{started.resolve();return gate.promise;};
  let invoked=false;
  const task=runOperation({ctx:h.ctx,provider:h.provider,fetchImpl:async()=>assert.fail('unexpected request')},
    async()=>{invoked=true;},{signal:controller.signal});
  await started.promise;controller.abort();await task;
  gate.resolve(key);
  assert.equal(invoked,false);assert.deepEqual(h.notices,[]);
});

test('the native picker searches complete local lists, keeps stable IDs across pages and never calls the gateway',async()=>{
  const f=fixture(),labels=Array.from({length:135},(_,index)=>`${index%2?'vendor':'other'}/model-${index}`);
  let selected:string|undefined;
  Object.assign(f.ctx,{agent:{kind:'main'}});
  Object.assign(f.ctx.ui,{input:async()=>undefined,select:async()=>assert.fail('unexpected fallback'),
    searchSelect:async(_title:string,source:any,{signal}:{signal:AbortSignal})=>{
      const found:string[]=[];
      let cursor:string|undefined,index:number|undefined;
      do{
        const page=await source.search('VENdor/MODEL-',cursor,signal);
        assert.ok(page.items.length<=40);
        for(const row of page.items){
          if(row.label==='vendor/model-131')index=row.value;
          found.push(row.label);
        }
        cursor=page.next;
      }while(cursor);
      assert.deepEqual(found,labels.filter(s=>s.startsWith('vendor/')));
      const stop=new AbortController();stop.abort();
      assert.deepEqual((await source.search('',undefined,stop.signal)).items,[]);
      return index;
    }});
  await f.run(async op=>{
    assert.equal(op.interactive,true);
    selected=await op.choose('Models',labels);
    f.provider.state.config={...config,noLog:true};
    assert.equal(op.interactive,false);
  });
  assert.deepEqual(f.notices,[]);
  assert.equal(selected,'vendor/model-131');
  assert.deepEqual(f.calls,[]);
});

test('private IDs never appear in a guest-mirrored selector, even when the list is short',async()=>{
  const f=fixture(),id='batch_234567890123456789012345',mirrored:unknown[]=[];
  Object.assign(f.ctx.ui,{select:async(...args:unknown[])=>{mirrored.push(args);return id;}});
  let picked:string|undefined;
  await f.run(async op=>{picked=await op.choose('Saved batches',[id],'private');});
  assert.equal(picked,undefined);
  assert.doesNotMatch(JSON.stringify(f.notices),new RegExp(id));
  Object.assign(f.ctx.ui,{searchSelect:async(_title:string,source:any,{signal}:{signal:AbortSignal})=>{
    const page=await source.search('batch',undefined,signal);
    return page.items.find((item:any)=>item.label===id)?.value;
  }});
  await f.run(async op=>{picked=await op.choose('Saved batches',[id],'private');});
  assert.equal(picked,id);assert.deepEqual(mirrored,[]);
});

test('an interrupted, ambiguous or redacted search choice never becomes a model selection',async()=>{
  for(const kind of ['branch','generation','redacted','duplicate','negative','cancel']){
    const f=fixture(),labels=Array.from({length:40},(_,i)=>`model-${i}`);
    if(kind==='redacted')labels[0]=key;
    if(kind==='duplicate')labels[1]=labels[0];
    let selected:string|undefined,visible:string|undefined;
    Object.assign(f.ctx.ui,{searchSelect:async(_title:string,source:any,{signal}:{signal:AbortSignal})=>{
      const page=await source.search('',undefined,signal);
      if(kind==='branch')f.branch();
      if(kind==='generation')f.credentials.generation++;
      if(kind==='branch'||kind==='generation')assert.deepEqual((await source.search('',undefined,signal)).items,[]);
      visible=JSON.stringify(page);
      return kind==='cancel'?undefined:kind==='negative'?-1:page.items[0].value;
    }});
    await f.run(async op=>{selected=await op.choose('Choose',labels);});
    assert.ok(visible,kind);assert.doesNotMatch(visible,new RegExp(key));
    assert.equal(selected,undefined,kind);
    assert.deepEqual(f.calls,[]);
    assert.doesNotMatch(f.notices.join(''),new RegExp(key));
  }
});

test('older hosts page and filter long lists without confusing option labels for controls',async()=>{
  const f=fixture(),labels=Array.from({length:80},(_,index)=>`choice-${index}`);
  labels[78]='Next page';
  let dialog=0;
  Object.assign(f.ctx.ui,{input:async()=> 'next page',select:async(_title:string,rows:string[])=>{
    assert.ok(rows.length<45);
    if(++dialog===1)return rows.find(row=>row==='Next page');
    if(dialog===2)return rows.find(row=>row.startsWith('Filter'));
    return rows.find(row=>row.endsWith('Next page')&&row!=='Next page');
  }});
  let selected:string|undefined;
  await f.run(async op=>{selected=await op.choose('Actions',labels);});
  assert.equal(selected,'Next page');
  assert.equal(dialog,3);assert.deepEqual(f.calls,[]);
});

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
test('a key change after cancelling or deleting does not imply the mutation was never sent',async()=>{
  for(const [path,method] of [['responses/resp_example/cancel','POST'],['files/file-000000000000000000000001','DELETE']] as const){
    const h=fixture(()=>{
      h.rotate();h.credentials.generation++;
      return Response.json({error:'private reply'});
    });
    await h.run(async op=>{
      assert.equal(await op.confirm('Change remote state?','One change.'),true);
      await op.request(path,{method});
    });
    assert.equal(h.calls.length,1);
    assert.match(h.notices.join(' '),/change request was sent.*check the gateway/i);
    assert.doesNotMatch(h.notices.join(' '),/not submitted|no request sent|private reply/i);
  }
});

for(const replacement of ['new callback','original callback restored'])test(`one-time grants expire after source replacement: ${replacement}`,async()=>{
  const h=fixture(),original=async()=>undefined;
  let epoch={};
  Object.assign(h.ctx.modelRegistry,{getProviderWebSearch:()=>original});
  if(replacement==='original callback restored')h.provider.sourceWitness=()=>epoch;
  await h.run(async op=>{
    assert.ok(await op.confirm('Submit?','One request.'));
    if(replacement==='new callback')Object.assign(h.ctx.modelRegistry,{getProviderWebSearch:()=>async()=>undefined});
    else epoch={};
    await op.request('ocr',{method:'POST',body:{}});
  });
  assert.deepEqual(h.calls,[]);
  assert.match(h.notices.join(' '),/new interactive confirmation|no request sent/i);
});

test('background outcomes distinguish local refusal, uncertain send and a failed save after a reply',async t=>{
  for(const stage of ['admission','budget','validation','lost','reply-too-large','publication']){
    const h=fixture(),cwd=await temp(t);
    let runner:((job:any)=>Promise<string>)|undefined,requests=0,blocked=false;
    Object.assign(h.ctx,{cwd,startAsyncJob:(_label:string,callback:typeof runner,options?:{intent?:string})=>{
      if(stage==='admission')throw new Error('private job roster');
      assert.match(options?.intent??'',/local|remote/i);
      runner=callback;return 'job-1';
    }});
    h.provider.state.config={...config,backgroundJobs:true};
    const activity=new Activity(h.provider,new UsageInsights(h.provider.state.config));
    activity.guard=()=>blocked?'Budget reached.':undefined;
    await runOperation({ctx:h.ctx,provider:h.provider,activity,fetchImpl:async()=>{
      requests++;
      if(stage==='lost')throw new Error('private upstream body');
      return Response.json({usage:{cost:0.2}});
    }},async op=>{
      await op.checkOutput('saved.txt');
      assert.ok(await op.confirm('Approve?','One call only.'));
      await perform(op,'Document OCR',async()=>{
        await op.request('ocr',{method:'POST',body:{data:stage==='validation'?1n:'private prompt'},...(stage==='reply-too-large'?{maxBytes:1}:{})});
        await op.save('saved.txt',key);
      });
    },{background:true});
    if(stage==='admission'){
      assert.match(h.notices.join(' '),/not submitted|no (?:billable )?request (?:was )?sent/i);
      assert.doesNotMatch(h.notices.join(' '),/roster|may continue/);
    }else{
      assert.ok(runner);
      blocked=stage==='budget';
      const task={signal:new AbortController().signal,reportProgress:async()=>{}};
      await assert.rejects(runner(task),(error:Error)=>{
        assert.doesNotMatch(error.message,/private|synthetic-operation-key|saved\.txt/);
        if(stage==='publication')assert.match(error.message,/reply received|result received/i);
        else if(stage==='lost'||stage==='reply-too-large')assert.match(error.message,/may continue|unconfirmed|unknown/i);
        else assert.match(error.message,/not submitted|no (?:billable )?request (?:was )?sent/i);
        return true;
      });
    }
    assert.equal(requests,['lost','reply-too-large','publication'].includes(stage)?1:0,stage);
    assert.equal(existsSync(join(cwd,'saved.txt')),false);
  }
});

test('a local private report never falls back to mirrored output or a warning of possible gateway work',async()=>{
  const h=fixture();
  Object.assign(h.ctx.ui,{input:async()=>'',select:async()=>''});
  await h.run(op=>op.report({title:'private text',headers:[],rows:[{cells:['hidden passage']}]},
    {private:true,local:true,signal:new AbortController().signal}));
  assert.match(h.notices.join(' '),/viewer unavailable/i);
  assert.doesNotMatch(h.notices.join(' '),/private text|hidden passage|gateway|accepted|retrying/i);
  assert.deepEqual(h.calls,[]);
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
      await perform(op,'Document OCR',async()=>{
        await op.request('ocr',{method:'POST',body:{}});
        await op.save(path,'private OCR result');
        op.notify('Document saved.');
      },{working:'Document OCR',onSkipped:()=>{skipped++;}});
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

test('command result cards can acknowledge a job without a duplicate notice; tools and no-log cannot publish cards',async t=>{
  const cwd=await temp(t);
  for(const mode of ['command','tool','no-log','aborted','missing'] as const){
    const h=fixture(),controller=new AbortController(),sent:unknown[]=[],path=mode+'.txt';
    let start:((task:any)=>Promise<string>)|undefined;
    Object.assign(h.ctx,{cwd,agent:{kind:'main'},toolContext:{hasUI:true},
      startAsyncJob:(_name:string,work:typeof start)=>{start=work;return 'local-job';}});
    Object.assign(h.provider.state,{lastSuccess:Date.now(),config:{...config,nativeTools:'approved',inspectRequests:false,
      backgroundJobs:true,resultCards:'on',noLog:mode==='no-log'}});
    const tool=mode==='tool'?{access:'paid' as const,proposal:'explicit',notify:()=>{},report:()=>{},progress:()=>{},queued:()=>{},charge:()=>{}}:undefined;
    await runOperation({ctx:h.ctx,provider:h.provider,envKey:'env-key',fetchImpl:async()=>Response.json({}),
      resultCards:async(_ctx,details,current,isPrivate)=>{
        assert.ok(current());
        for(const secret of [key,'test-session','env-key','resp_short'])assert.ok(isPrivate(`output-${secret}.txt`));
        assert.equal(isPrivate('safe.txt'),false);sent.push(details);return true;
      }},async op=>{
      await op.confirm('Approve?','Work');
      await op.perform!('Operation',async()=>{
        if(mode==='missing')return;
        await op.request('ocr',{method:'POST',body:{}});
        if(mode==='tool'||mode==='no-log')await op.save(path,'Approved output');
        if(!await op.resultCard?.({kind:'ocr',status:'completed'},['resp_short']))op.notify('Legacy completion.');
      });
    },{background:true,tool});
    assert.ok(start);
    if(mode==='aborted')controller.abort();
    const job=start({signal:controller.signal,reportProgress:async()=>{}});
    if(mode==='missing'||mode==='aborted')await assert.rejects(job,/not submitted|no (?:billable )?request (?:was )?sent/i);
    else assert.equal(await job,'omniroute · Operation completed.');
    assert.deepEqual(sent,mode==='command'?[{kind:'ocr',status:'completed'}]:[]);
    assert.equal(h.notices.includes('Legacy completion.'),mode==='tool'||mode==='no-log');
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
    else{await assert.rejects(result,/not submitted|no (?:billable )?request (?:was )?sent/i);assert.equal(count,0);}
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

test('a local refusal at the dispatch boundary is not reported as an uncertain submission',async()=>{
  const h=fixture();
  await h.run(async op=>{
    if(await op.confirm('Review job','One submission'))await op.request('responses',{method:'POST'},()=>false);
  });
  assert.deepEqual(h.calls,[]);
  assert.match(h.notices.join(' '),/before dispatch.*no (?:gateway )?request was sent/i);
  assert.doesNotMatch(h.notices.join(' '),/outcome|repeating any paid/i);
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

const falJob='12345678-1234-4abc-8def-1234567890ab';
const batch='batch_0123456789abcdef01234567';
const file='file-0123456789abcdef01234567';
const pool='qpr_0123456789abcdef0123456789abcdef';

test('search POST needs its own confirmation, uses the mounted key and refuses rotation during review',async()=>{
  const command=searchCommands(new SearchMetrics())[0];
  for(const rotate of [false,true]){
    const f=fixture(()=>Response.json({results:[{url:'https://example.com/',title:'Result'}]}));
    f.provider.state.config={...config,webSearch:true};
    if(rotate)f.ctx.ui.confirm=async()=>{f.rotate();return true;};
    await f.run(async op=>{
      await assert.rejects(op.request('search',{method:'POST',body:{query:'unapproved'}}),/confirmation/);
      await command.run(op,'query --provider brave-search -- hello');
      await assert.rejects(op.request('search',{method:'POST',body:{query:'replayed'}}),/confirmation/);
    });
    assert.deepEqual(f.calls,rotate?[]:['https://example.invalid/team/v1/search']);
  }
});

test('metadata reads and exact item deletes stay on the mounted gateway with no request body',async()=>{
  const cases:readonly [string,OperationOptions,string][]=[
    ['fal/models',{},'fal/models'],
    ['fal/models',{query:{q:'wind & rain',category:'image-to-video',limit:'2',cursor:'Mg=='}},'fal/models?q=wind+%26+rain&category=image-to-video&limit=2&cursor=Mg%3D%3D'],
    ['fal/models',{query:{endpoint_id:'fal-ai/example/video'}},'fal/models?endpoint_id=fal-ai%2Fexample%2Fvideo'],
    ['batches',{},'batches'],
    ['files',{},'files'],
    ['batches',{query:{limit:'2',after:batch}},`batches?limit=2&after=${batch}`],
    ['files',{query:{limit:'2',after:file,purpose:'batch_output'}},`files?limit=2&after=${file}&purpose=batch_output`],
    ['search',{method:'GET'},'search'],
    ['models/cw/new-model',{method:'GET'},'models/cw/new-model'],
    ['models/health',{query:{ids:'x'}},'models/health?ids=x'],
    [`fal/jobs/${falJob}`,{method:'DELETE'},`fal/jobs/${falJob}`],
    [`batches/${batch}`,{method:'DELETE'},`batches/${batch}`],
    [`files/${file}`,{method:'DELETE'},`files/${file}`],
  ];
  const sent:Request[]=[];
  for(const [path,options] of cases){
    await requestOperation(config,key,async(url,init)=>{sent.push(new Request(url,init));return Response.json({});},path,options);
  }
  assert.deepEqual(sent.map(r=>[r.url,r.method,r.headers.get('authorization'),r.redirect,r.body]),
    cases.map(([,options,path])=>[`https://example.invalid/team/v1/${path}`,options.method??'GET',`Bearer ${key}`,'error',null]));
});

test('transport rejects unsupported metadata queries, methods and paths before fetch',async()=>{
  const cases:readonly [string,OperationOptions][]=[
    ...['refresh','connection_id','expand','status','q[]'].map((name):[string,OperationOptions]=>['fal/models',{query:{[name]:'x'}}]),
    ['fal/models',{query:{endpoint_id:'fal-ai/example',q:'x'}}],
    ['fal/models',{query:{limit:''}}],
    ['fal/models',{query:{limit:2} as unknown as Record<string,string>}],
    ['fal/models?endpoint_id=x',{}],
    ['fal/models',{method:'POST'}],
    ['fal/models',{method:'DELETE'}],
    ['files',{query:{order:'asc'}}],
    ['files',{query:{unknown:'x'}}],
    ['batches',{query:{purpose:'batch'}}],
    ['batches',{query:{limit:''}}],
    [`batches/${batch}`,{query:{}}],
    [`files/${file}`,{query:{purpose:'batch'}}],
    [`files/${file}/content`,{query:{limit:'2'}}],
    ['search',{query:{}}],
    ['search',{query:{q:'x'}}],
    ['search',{method:'POST'}],
    ['search',{method:'POST',query:{provider:'other'},body:{query:'one'}}],
    ...['search/../x','search?x=1','searches','models','models/','models/health','models//x','models/../combos',
      'models/a b','models/a%2Fb','models/.x','models/x/.','models/x?y=1'].map((path):[string,OperationOptions]=>[path,{}]),
    ['models/cw/new-model',{query:{}}],
    ['models/cw/new-model',{query:{ids:'x'}}],
    ['segment',{}],
    ['segment/x',{method:'POST',body:{content:'x'}}],
    ['segments',{method:'POST',body:{content:'x'}}],
  ];
  let sent=0;
  for(const [path,options] of cases){
    await assert.rejects(requestOperation(config,key,async()=>{sent++;return Response.json({});},path,options),
      {code:'config'},`${options.method??'GET'} ${path} ${JSON.stringify(options.query)}`);
  }
  assert.equal(sent,0);
});

test('transport refuses arbitrary batch deletion, malformed item IDs and query or body on DELETE',async()=>{
  const cases:readonly [string,OperationOptions][]=[
    ['batches/delete-all',{method:'DELETE'}],
    ['batches/delete-completed',{method:'DELETE',query:{}}],
    ['batches/delete-completed',{method:'DELETE',body:{}}],
    ['files/arbitrary',{method:'DELETE'}],
    [`batches/${batch}/cancel`,{method:'DELETE'}],
    [`files/${file}/content`,{method:'DELETE'}],
    ['fal/jobs/12345678-1234-1abc-8def-1234567890ab',{method:'DELETE'}],
    ['fal/jobs/12345678-1234-4ABC-8DEF-1234567890AB',{method:'DELETE'}],
    [`fal/jobs/${falJob}/result`,{method:'DELETE'}],
    [`fal/jobs/${falJob}`,{method:'POST'}],
    [`fal/jobs/${falJob}`,{method:'DELETE',query:{result:'false'}}],
    [`fal/jobs/${falJob}`,{method:'DELETE',query:{}}],
    [`batches/${batch}`,{method:'DELETE',query:{}}],
    [`files/${file}`,{method:'DELETE',query:{after:file}}],
    [`fal/jobs/${falJob}`,{method:'DELETE',body:{reason:'test'}}],
    [`batches/${batch}`,{method:'DELETE',body:{}}],
    [`files/${file}`,{method:'DELETE',body:{}}],
  ];
  let sent=0;
  for(const [path,options] of cases){
    await assert.rejects(requestOperation(config,key,async()=>{sent++;return Response.json({});},path,options),
      {code:'config'},`${path} ${JSON.stringify(options)}`);
  }
  assert.equal(sent,0);
});

test('Jina segmentation and quota lending send JSON to their exact mounted routes',async()=>{
  const sent:Request[]=[];
  const dispatch:typeof fetch=async(url,init)=>{sent.push(new Request(url,init));return Response.json({});};
  await requestOperation(config,key,dispatch,'segment',{method:'POST',body:{content:'x'}});
  await requestOperation(config,key,dispatch,'me/quota/codex',{method:'PATCH',body:{pool,lendingPercent:5}});
  assert.deepEqual(await Promise.all(sent.map(async r=>[r.method,r.url,r.headers.get('authorization'),r.headers.get('content-type'),await r.json()])),[
    ['POST','https://example.invalid/team/v1/segment',`Bearer ${key}`,'application/json',{content:'x'}],
    ['PATCH','https://example.invalid/team/v1/me/quota/codex',`Bearer ${key}`,'application/json',{pool,lendingPercent:5}],
  ]);
});

test('quota transport rejects PATCH outside lending and refuses malformed consent before fetch',async()=>{
  const body={pool,lendingPercent:5};
  const path='me/quota/codex';
  const cases:readonly [string,OperationOptions][]=[
    ...['combos','me/quota/../x','me/quota/Codex','files'].map((target):[string,OperationOptions]=>[target,{method:'PATCH',body}]),
    [path,{method:'GET',body}],
    [path,{method:'POST',body}],
    [path,{method:'PATCH',query:{},body}],
    [path,{method:'PATCH',query:{pool},body}],
    [path,{method:'PATCH'}],
    ...[{...body,extra:true},{pool},{lendingPercent:5},{...body,pool:'x'},
      ...[101,-1,1.5,'5'].map(lendingPercent=>({...body,lendingPercent})),
      {...body,lendingPercent:0,lendingUntil:4070908800000},
      ...[5,1.5,8_640_000_000_000_001].map(lendingUntil=>({...body,lendingUntil})),
    ].map((invalid):[string,OperationOptions]=>[path,{method:'PATCH',body:invalid}]),
  ];
  let sent=0;
  for(const [target,options] of cases){
    await assert.rejects(requestOperation(config,key,async()=>{sent++;return Response.json({});},target,options),
      {code:'config'},`${target} ${JSON.stringify(options)}`);
  }
  assert.equal(sent,0);
});

test('PATCH rate-limit failures expose only bounded integer Retry-After seconds',async()=>{
  const cases=[['42',42],['abc',undefined],['0',undefined],['999999',undefined],['86401',undefined]] as const;
  for(const [header,seconds] of cases){
    await assert.rejects(requestOperation(config,key,async()=>Response.json({},{status:429,headers:{'retry-after':header}}),
      'me/quota/codex',{method:'PATCH',body:{pool,lendingPercent:5}}),
      error=>error instanceof GatewayError && error.code==='http' && error.status===429 && error.retryAfterSeconds===seconds,
      `Retry-After: ${header}`);
  }
});

for(const [name,path,options] of [
  ['Fal cancellation',`fal/jobs/${falJob}`,{method:'DELETE'}],
  ['quota lending','me/quota/codex',{method:'PATCH',body:{pool,lendingPercent:0}}],
] as const){
  test(`${name} cannot dispatch without a fresh one-use approval`,async()=>{
    const h=fixture();
    await h.run(async op=>{await op.request(path,options);});
    assert.deepEqual(h.calls,[]);
    assert.match(h.notices.pop()??'',/new interactive confirmation/i);
    let first:unknown;
    await h.run(async op=>{
      if(!await op.confirm('Review change?','Apply one remote change.'))return;
      first=await op.request(path,options);
      await op.request(path,options);
    });
    assert.deepEqual(first,{success:true});
    assert.deepEqual(h.calls,[`https://example.invalid/team/v1/${path}`]);
    assert.match(h.notices.pop()??'',/new interactive confirmation/i);
  });
}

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
test('scoped operation receipts separate gateway hints, body charges and explicit zeroes, and never retain arbitrary headers',async()=>{
  const {ctx,provider,notices}=fixture();
  const receipts=createReceipts({on(){}} as never),activity=new Activity(provider,{} as never);
  provider.state.config={...config,retrieval:true,onlineTools:true};provider.state.lastSuccess=1;
  const responses=[
    Response.json({usage:{cost:.04}},{headers:{'X-OmniRoute-Response-Cost':'0.10','X-OmniRoute-Tokens-In':'100','x-private-note':'unrelated-secret'}}),
    Response.json({ok:true},{headers:{'X-OmniRoute-Response-Cost':'0','X-OmniRoute-Tokens-Out':'0','X-OmniRoute-Model':'file:///private'}}),
    Response.json({ok:true},{headers:{'X-OmniRoute-Tokens-In':'1e3','X-OmniRoute-Tokens-Out':'-1','X-OmniRoute-Response-Cost':'0.9 USD'}}),
    new Response(Buffer.from([1,2,3]),{headers:{'content-type':'audio/wav','X-OmniRoute-Response-Cost':'0.25'}}),
  ];
  const host={ctx,provider,activity,receipts,fetchImpl:async()=>responses.shift()!};
  await runOperation(host,async op=>{
    for(const path of ['embeddings','classify','web/map','music/generations']){
      if(await op.confirm('Review','One synthetic request'))
        await op.request(path,{method:'POST',response:'auto',body:{model:'test/route',input:'private-text',url:'private-url'}});
    }
  });
  assert.equal(responses.length,0);
  assert.equal(activity.totals(activity.scope(key))?.reportedUsd,.04);
  Object.assign(ctx,{hasUI:false});
  await runOperation(host,op=>receipts.command.run(op,''));
  const report=JSON.parse(notices.at(-1)!);
  assert.deepEqual(report.rows.map((row:OperationReport['rows'][number])=>row.cells.slice(0,3)),[
    ['Music','Reply received','Unknown'],['Site map','Reply received','Unknown'],
    ['Classification','Reply received','Unknown'],['Embedding','Reply received','Reported $0.04'],
  ]);
  const [music,map,classify,embed]=report.rows.map((row:OperationReport['rows'][number])=>row.details?.join(' '));
  assert.match(music,/cost hint.*\$0\.25/i);assert.doesNotMatch(map,/hint/i);
  assert.match(classify,/cost hint.*unpriced.*output hint: 0/i);
  assert.match(embed,/cost hint.*\$0\.1.*input hint: 100/i);
  assert.doesNotMatch(JSON.stringify(report),/private-|unrelated-secret|fixture-bearer|file:|0\.9 USD/);
});

const musicBillingHeaders=(status?:string,amount?:string):Record<string,string>=>({
  ...(status===undefined?{}:{'X-OmniRoute-Cost-Status':status}),
  ...(amount===undefined?{}:{'X-OmniRoute-Response-Cost':amount}),
});

test('music bills only confirmed header prices, preserves legacy usage, and never turns unknown billing into zero',async()=>{
  const cases=[
    {status:'known',amount:'0.125',cost:.5,ticks:2_500_000_000,ledger:.125,receipt:'Reported $0.125'},
    {status:'known',amount:'0.25',ledger:.25,receipt:'Reported $0.25'},
    {status:'known',amount:'0',cost:.5,ledger:0,receipt:'Reported $0'},
    {status:'unknown',amount:'0.25',cost:.5,receipt:'Unknown'},
    {status:'unknown',amount:'0',cost:0,receipt:'Unknown'},
    {status:'unknown',cost:.5,receipt:'Unknown'},
    {cost:.5,amount:'0.125',ledger:.5,receipt:'Reported $0.5',hint:/cost hint.*\$0\.125/i},
    {amount:'0',receipt:'Unknown',hint:/cost hint.*zero can mean unpriced/i},
    {status:'KNOWN',amount:'0.125',cost:.5,ledger:.5,receipt:'Reported $0.5',hint:/cost hint.*\$0\.125/i},
    {status:'known, unknown',amount:'0',receipt:'Unknown',hint:/cost hint.*zero can mean unpriced/i},
    {status:'known',amount:'0.125 USD',cost:.5,ledger:.5,receipt:'Reported $0.5'},
    {status:'known',amount:'0.125, 0.25',cost:.5,ledger:.5,receipt:'Reported $0.5'},
    {status:'known',cost:.5,ledger:.5,receipt:'Reported $0.5'},
  ];
  for(const {status,amount,cost,ticks,ledger,receipt,hint} of cases){
    const {ctx,provider,notices}=fixture(),receipts=createReceipts({on(){}} as never),activity=new Activity(provider,{} as never);
    const reply={data:[{format:'wav',b64_json:'inline-audio-fixture'}],usage:{cost,cost_in_usd_ticks:ticks}};
    let posts=0;
    const host={ctx,provider,activity,receipts,fetchImpl:async(url:RequestInfo|URL,init?:RequestInit)=>{
      assert.equal(String(url),'https://example.invalid/team/v1/music/generations');assert.equal(init?.method,'POST');
      posts++;
      return Response.json(reply,{headers:{...musicBillingHeaders(status,amount),'X-OmniRoute-Tokens-Out':'4'}});
    }};
    let result:unknown;
    await runOperation(host,async op=>{
      if(await op.confirm('Generate?','Generate one piece of music'))
        result=await op.request('music/generations',{method:'POST',body:{model:'vertex/lyria-002'}});
    });
    assert.equal(posts,1);
    assert.deepEqual(result,JSON.parse(JSON.stringify(reply)));
    assert.equal(activity.totals(activity.scope(key))?.reportedUsd,ledger,`${status}: ${amount}`);
    Object.assign(ctx,{hasUI:false});
    await runOperation(host,op=>receipts.command.run(op,''));
    const {rows}=JSON.parse(notices.at(-1)!) as OperationReport;
    assert.deepEqual(rows.map(row=>row.cells),[['Music','Reply received',receipt]]);
    const details=rows[0].details?.join(' ')??'';
    assert.match(details,/Output hint: 4 tokens/i);
    if(hint)assert.match(details,hint);
    else assert.doesNotMatch(details,/cost hint/i);
    assert.doesNotMatch(details,/inline-audio-fixture|0\.125 USD/);
  }
});

test('explicit music cost headers do not reclassify native sound or the legacy music route',async()=>{
  for(const [path,status,body,expected] of [
    ['sound-generation','known',new Uint8Array([1,2,3]),undefined],
    ['music','unknown',{usage:{cost:.5}},.5],
  ] as const){
    const {ctx,provider,notices}=fixture(),receipts=createReceipts({on(){}} as never),activity=new Activity(provider,{} as never);
    const host={ctx,provider,receipts,activity,fetchImpl:async()=>{
      const headers=musicBillingHeaders(status,'0.125');
      return body instanceof Uint8Array?new Response(body,{headers}):Response.json(body,{headers});
    }};
    await runOperation(host,async op=>{
      if(await op.confirm('Generate?','Generate one file'))await op.request(path,{method:'POST',response:body instanceof Uint8Array?'bytes':'json'});
    });
    assert.equal(activity.totals(activity.scope(key))?.reportedUsd,expected);
    Object.assign(ctx,{hasUI:false});
    await runOperation(host,op=>receipts.command.run(op,''));
    const {rows}=JSON.parse(notices.at(-1)!) as OperationReport;
    assert.equal(rows[0]?.cells[2],expected===undefined?'Unknown':'Reported $0.5');
    assert.match(rows[0]?.details?.join(' ')??'',/cost hint.*\$0\.125/i);
  }
});

test('receipt evidence is not retained when inspection is disabled or the local no-log policy is set',async()=>{
  for(const changed of [{inspectRequests:false},{noLog:true}]){
    const {ctx,provider,notices}=fixture();
    const receipts=createReceipts({on(){}} as never),activity=new Activity(provider,{} as never);
    provider.state.config={...config,...changed};
    const host={ctx,provider,activity,receipts,fetchImpl:async()=>Response.json({ok:true},{headers:{'X-OmniRoute-Response-Cost':'0.45'}})};
    await runOperation(host,async op=>{
      if(await op.confirm('Review','One request'))await op.request('moderations',{method:'POST'});
    });
    Object.assign(ctx,{hasUI:false});
    await runOperation(host,op=>receipts.command.run(op,''));
    assert.deepEqual(JSON.parse(notices.at(-1)!).rows,[]);
  }
});

test('no-log hides music receipts without dropping confirmed charges, and explicit unknown is still unbilled',async()=>{
  for(const [status,expected] of [['known',.125],['unknown',undefined]] as const){
    const {ctx,provider,notices}=fixture(),receipts=createReceipts({on(){}} as never),activity=new Activity(provider,{} as never);
    provider.state.config={...config,noLog:true};
    const host={ctx,provider,activity,receipts,fetchImpl:async()=>Response.json({usage:{cost:.5}},
      {headers:musicBillingHeaders(status,'0.125')})};
    await runOperation(host,async op=>{
      if(await op.confirm('Generate?','Generate one piece of music'))await op.request('music/generations',{method:'POST'});
    });
    assert.equal(activity.totals(activity.scope(key))?.reportedUsd,expected);
    Object.assign(ctx,{hasUI:false});
    await runOperation(host,op=>receipts.command.run(op,''));
    assert.deepEqual(JSON.parse(notices.at(-1)!).rows,[]);
  }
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
  for(const path of ['ocr','music/generations'])for(const rotate of [false,true]){
    const h=fixture(),activity=new Activity(h.provider,{} as never);
    const music=path==='music/generations';
    await runOperation({provider:h.provider,ctx:h.ctx,activity,fetchImpl:async()=>{
      h.credentials.generation++;if(rotate)h.rotate();
      return Response.json({usage:{cost:.012}},{headers:music?musicBillingHeaders('known','0.125'):undefined});
    }},async op=>{
      assert.equal(await op.confirm('Convert?','One request'),true);
      await op.request(path,{method:'POST'});
    });
    assert.equal(activity.totals(activity.scope(key))?.reportedUsd,rotate?undefined:(music ? .125 : .012));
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
