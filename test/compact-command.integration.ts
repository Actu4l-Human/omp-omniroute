import assert from 'node:assert/strict';
import {join} from 'node:path';
import {test} from 'bun:test';
import type {ExtensionAPI,ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import {Settings,withActiveSettings} from '@oh-my-pi/pi-coding-agent/config/settings';
import {SKILL_PROMPT_MESSAGE_TYPE} from '@oh-my-pi/pi-coding-agent/session/messages';
import {buildModel} from '@oh-my-pi/pi-catalog/build';
import {mapCatalog,readConfig} from '../src/catalog.ts';
import {recordCatalogAcceptance} from '../src/catalog-acceptance.ts';
import {registerCompaction} from '../src/compact-command.ts';
import {RequestHistory} from '../src/history.ts';
import type {Registration} from '../src/registration.ts';

function fixture(change:string,protocol?:'v1'|'v2'){
  const key='compact-consent-fixture-key',config=readConfig({OMNIROUTE_BASE_URL:'https://mock.invalid/team',OMNIROUTE_REMOTE_COMPACTION:'true',
    ...(change==='reported-cost'?{OMNIROUTE_REPORTED_COST:'true'}:{})});
  const raw={id:'openai/gpt-5.5',owned_by:'openai',api_format:'responses',supported_endpoints:['responses'],context_length:128000,pricing:{input:1,output:3}};
  const mode=protocol??(change==='v2'?'v2':'v1');
  const credentials={generation:1};
  let epoch={};
  const catalog=mapCatalog({data:[raw]},config,{[raw.id]:{remote_compaction:mode}},{trustedOverrides:true,fresh:true});
  const selected=buildModel({...catalog.models[0],provider:'omniroute',baseUrl:config.baseUrl});
  const settings=Settings.isolated({'secrets.enabled':change==='scanner'?'on':'auto'});
  // OMP expands Windows 8.3 paths in its project scope, unlike process.cwd().
  const cwd=change==='other-project'?join(settings.getCwd(),'other-project'):settings.getCwd();
  let action:Function,hook:Function,authorized=key,leaf='last-turn',calls=0,compactions=0,approvals=0;
  const notices:string[]=[],results:unknown[]=[],journal:unknown[]=[],progress:unknown[][]=[];
  const hostAbort=change==='host-abort'?new AbortController():undefined;
  const protectedText=['unused fixture',{type:'paste',n:1,content:[{type:'secret',id:'local-only-reference',ephemeral:change==='temporary'}]}];
  const branch=change==='temporary'||change==='user-secret'?[{type:'message',message:{role:'user',richText:protectedText}}]:
    ['richText','bodyRichText','argsRichText'].includes(change)?
      [{type:'custom_message',customType:SKILL_PROMPT_MESSAGE_TYPE,details:{[change]:protectedText}}]:[];
  const pi={registerCommand(name:string,d:any){if(name==='context compact')action=d.handler;},on(name:string,fn:Function){if(name==='session_before_compact')hook=fn;}} as unknown as ExtensionAPI;
  const ctx={mode:'tui',hasUI:true,agent:{kind:change==='agent'?'sub':'main'},cwd,isIdle:()=>true,hasPendingMessages:()=>false,
    models:{current:()=>selected,list:()=>[selected]},sessionManager:{getCwd:()=>cwd,getSessionId:()=> 'fixture-main',getLeafId:()=>leaf,getBranch:()=>branch,
      appendModelUsage:(usage:unknown)=>journal.push(usage)},
    modelRegistry:{authStorage:{credentials},getApiKeyForProvider:async()=>authorized,mirrorInputs:()=>({settings}),getAvailable:()=>[selected],find:()=>selected},
    ui:{notify(value:string){progress.push(['notify']);notices.push(value);},
      setWorkingMessage(...args:[message?:string]){progress.push(['working',...args]);},
      setStatus(name:string,value:string|undefined){progress.push(['status',name,value]);},
      confirm:async(_title:string,body:string)=>{
      progress.push(['confirm']);
      approvals++;assert.ok(body.includes(raw.id));assert.match(body,/history/i);assert.ok(!body.includes(key));
      if(change==='rotate')authorized='not-approved';
      if(change==='branch')leaf='other-leaf';
      return change!=='deny';
    }},
    async compact(opts:{signal:AbortSignal;suppressContinuation:boolean;onComplete:Function}){
      progress.push(['compact']);
      compactions++;assert.equal(opts.suppressContinuation,true);
      if(change==='in-hook')leaf='moved';
      if(change==='restored-source')epoch={};
      const event={type:'session_before_compact',signal:hostAbort?AbortSignal.any([opts.signal,hostAbort.signal]):opts.signal,branchEntries:[],preparation:{
        firstKeptEntryId:'last-turn',lastSummarizedEntryId:'old',messagesToSummarize:[{role:'user',content:'Keep my note.',timestamp:1}],
        turnPrefixMessages:[],recentMessages:[{role:'user',content:'Recent turn.',timestamp:2}],recentEntryIds:['last-turn'],
        isSplitTurn:false,tokensBefore:120,fileOps:{read:new Set(),written:new Set(),edited:new Set()},
        settings:{enabled:true,keepRecentTokens:8}}};
      try{
        const result=await hook(event,ctx);results.push(result);
        event.signal.throwIfAborted();
        if(change==='host-reject')throw new Error('private host failure');
        if(result?.compaction){
          opts.onComplete(result.compaction);
          results.push(await hook(event,ctx));
        }
      }finally{progress.push(['compact settled']);}
    }} as unknown as ExtensionContext;
  const provider={state:{config,catalog,lastSuccess:1,lastGood:change==='stale'},ownsSource:()=>true,ownsCatalog:(v:string)=>v===key,
    sourceWitness:()=>epoch,
    wireSessionId:()=> 'fixture-wire',readiness:()=>true,inspection:new RequestHistory().bind('fixture-main','main')} as unknown as Registration;
  recordCatalogAcceptance(provider.state,catalog,ctx.modelRegistry);
  if(change==='private')config.noLog=true;
  if(change==='incompatible')selected.api='openai-completions';
  const paths:string[]=[];
  registerCompaction({pi,add:pi.registerCommand},{provider,fetchImpl:async(url,init)=>{
    progress.push(['post']);
    calls++;paths.push(new URL(String(url)).pathname);
    assert.equal(init?.method,'POST');
    assert.equal(new Headers(init?.headers).get('authorization'),'Bearer '+key);
    if(hostAbort){
      await Promise.resolve();
      hostAbort.abort();
      init?.signal?.throwIfAborted();
    }
    if(change==='peer' || change==='after-rotate')credentials.generation++;
    if(change==='after-rotate' || change==='override')authorized='rotated-fixture-key';
    if(change==='after-branch')leaf='later-entry';
    if(change==='oversized')return new Response('private oversized error',{headers:{'content-length':'5242881',
      'content-type':mode==='v1'?'application/json':'text/event-stream'}});
    const item={type:'compaction',id:'cmp_fixture',encrypted_content:'opaque-replacement'};
    const response={id:'resp_confirmation',output:[item],usage:{input_tokens:8,output_tokens:2,total_tokens:10,
      ...(change==='reported-cost'?{cost_in_usd_ticks:1,cost:0.01}:{})}};
    if(mode==='v1')return Response.json({...response,object:'response.compaction',created_at:1});
    const events=[{type:'response.output_item.done',output_index:0,item},{type:'response.completed',response:{...response,status:'completed'}}];
    return new Response(events.map(event=>`data: ${JSON.stringify(event)}\n\n`).join(''),{headers:{'content-type':'text/event-stream'}});
  }});
  return {async run(){
    const ordinary={type:'session_before_compact',signal:new AbortController().signal};
    // Hook stays unregistered until a manual remote compact is armed so native speculative compaction stays active.
    assert.equal(hook,undefined);
    assert.deepEqual(progress,[]);
    await withActiveSettings(settings,()=>action('',ctx));
    const after=progress.length;
    const dispatched=protocol || change==='v1' || change==='v2';
    if(dispatched || change==='in-hook' || change==='restored-source' || hook){
      assert.ok(hook);
      assert.equal(await hook(ordinary,ctx),undefined);
    }
    assert.equal(progress.length,after);
    if(dispatched)assert.deepEqual(paths,[mode==='v1'?'/team/v1/responses/compact':'/team/v1/responses']);
    else assert.equal(calls,0);
    assert.doesNotMatch(notices.join(''),/compact-consent-fixture-key|fixture-wire|opaque-replacement|private host failure/);
    return {compactions,results,approvals,notices,journal,progress};
  }};
}

function assertForegroundProgress(progress:unknown[][],dispatched=true){
  assert.deepEqual(progress,[['confirm'],['working','OmniRoute: Remote compaction …'],
    ['status','omniroute-foreground','OmniRoute: Remote compaction …'],['compact'],...(dispatched?[['post']]:[]),
    ['compact settled'],['working'],['status','omniroute-foreground',undefined],['notify']]);
}

for(const mode of ['v1','v2'])test(`an approved ${mode} command displays progress only while its one-use native compaction runs`,async()=>{
  const result=await fixture(mode).run();
  assert.equal(result.approvals,1);assert.equal(result.compactions,1);
  assert.match(JSON.stringify(result.results[0]),/opaque-replacement/);
  assert.deepEqual(result.results[1],{cancel:true});
  assert.match(result.notices.join(''),/compaction applied/);
  assert.equal(result.journal.length,1);
  assert.match(JSON.stringify(result.journal),/compaction:remote.*totalTokens":10/);
  assert.doesNotMatch(JSON.stringify(result.journal),/completion"|opaque-replacement|Keep my note|compact-consent-fixture-key/);
  assertForegroundProgress(result.progress);
});

for(const mode of ['v1','v2'] as const)test(`approved ${mode} compaction journals one exact tick instead of its estimate`,async()=>{
  const {journal}=await fixture('reported-cost',mode).run();
  assert.equal(journal.length,1);
  const entry=journal[0] as {usage:{cost:{input:number;output:number;cacheRead:number;cacheWrite:number;total:number}}};
  const {input,output,cacheRead,cacheWrite,total}=entry.usage.cost;
  assert.equal(total,1e-10);
  assert.equal(input+output+cacheRead+cacheWrite,total);
  assert.ok(input>output&&output>0);
});
for(const mode of ['v1','v2'] as const)for(const change of ['host-reject','host-abort','oversized'])test(`an approved ${mode} command clears progress on ${change} without replay or a success notice`,async()=>{
  const result=await fixture(change,mode).run();
  assert.equal(result.compactions,1);
  assertForegroundProgress(result.progress);
  assert.deepEqual(result.notices,['Native compaction was not confirmed. Check the history and gateway before retrying; the request may have been billed.']);
  if(change==='host-reject'){
    assert.match(JSON.stringify(result.results[0]),/opaque-replacement/);
    assert.equal(result.journal.length,1);
  }else{
    assert.deepEqual(result.results,[{cancel:true}]);
    assert.deepEqual(result.journal,[]);
  }
});

for(const mode of ['v1','v2'] as const)test(`paid ${mode} replies survive unrelated credential activity but cannot replace history after a key or branch switch`,async()=>{
  for(const change of ['peer','after-rotate','override','after-branch']){
    const result=await fixture(change,mode).run();
    assert.equal(result.approvals,1);
    if(change==='peer'){
      assert.match(JSON.stringify(result.results[0]),/opaque-replacement/);
      assert.match(result.notices.join(''),/compaction applied/);
      assert.equal(result.journal.length,1);
    }else{
      assert.deepEqual(result.results,[{cancel:true}]);
      assert.deepEqual(result.journal,[]);
      assert.doesNotMatch(result.notices.join(' '),/applied|rotated-fixture-key/);
      if(change!=='after-branch')assert.match(result.notices.join(' '),/credential|check.*gateway/i);
    }
  }
});

test('remote compaction refuses nested user and saved skill secret atoms before approval or disclosure',async()=>{
  for(const origin of ['temporary','user-secret','richText','bodyRichText','argsRichText']){
    const result=await fixture(origin).run();
    assert.equal(result.approvals,0,origin);
    assert.equal(result.compactions,0,origin);
    assert.match(result.notices.join(' '),/Cannot safely send this history/);
    assert.doesNotMatch(result.notices.join(' '),/local-only-reference/);
  }
});

test('opaque compaction never claims an ordinary compact and cannot use revoked consent or a private/stale route',async()=>{
  for(const change of ['agent','deny','branch','rotate','private','stale','scanner','other-project','incompatible','in-hook','restored-source']){
    const result=await fixture(change).run(),started=change==='in-hook'||change==='restored-source';
    assert.equal(result.compactions,started?1:0,`${change}: ${result.notices}`);
    if(started){
      assert.deepEqual(result.results,[{cancel:true}]);
      assertForegroundProgress(result.progress,false);
    }else assert.equal(result.progress.some(([kind])=>kind==='working'||kind==='status'),false,change);
    if(['agent','private','stale','scanner','other-project','incompatible'].includes(change))assert.equal(result.approvals,0,change);
  }
});
