import assert from 'node:assert/strict';
import {test} from 'bun:test';
import type {ExtensionAPI,ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import {Settings,withActiveSettings} from '@oh-my-pi/pi-coding-agent/config/settings';
import {buildModel} from '@oh-my-pi/pi-catalog/build';
import {VERSION} from '@oh-my-pi/pi-utils';
import {mapCatalog,readConfig} from '../src/catalog.ts';
import {registerCompaction} from '../src/compact-command.ts';
import {RequestHistory} from '../src/history.ts';
import type {Registration} from '../src/registration.ts';

function fixture(change:string,protocol?:'v1'|'v2'){
  const key='compact-consent-fixture-key',config=readConfig({OMNIROUTE_BASE_URL:'https://mock.invalid/team',OMNIROUTE_REMOTE_COMPACTION:'true'});
  const raw={id:'openai/gpt-5.5',owned_by:'openai',api_format:'responses',supported_endpoints:['responses'],context_length:128000,pricing:{input:1,output:3}};
  const mode=protocol??(change==='v2'?'v2':'v1');
  const credentials={generation:1};
  const catalog=mapCatalog({data:[raw]},config,{[raw.id]:{remote_compaction:mode}},true,{trustedOverrides:true,fresh:true,multimodalHost:true,hostVersion:VERSION});
  const selected=buildModel({...catalog.models[0],provider:'omniroute',baseUrl:config.baseUrl});
  const settings=Settings.isolated({'secrets.enabled':change==='scanner'?'on':'auto'});
  let action:Function,hook:Function,authorized=key,leaf='last-turn',calls=0,compactions=0,approvals=0;
  const notices:string[]=[],results:unknown[]=[],journal:unknown[]=[];
  const pi={registerCommand(name:string,d:any){if(name==='context compact')action=d.handler;},on(name:string,fn:Function){if(name==='session_before_compact')hook=fn;}} as unknown as ExtensionAPI;
  const ctx={mode:'tui',hasUI:true,agent:{kind:change==='agent'?'sub':'main'},cwd:process.cwd(),isIdle:()=>true,hasPendingMessages:()=>false,
    models:{current:()=>selected,list:()=>[selected]},sessionManager:{getCwd:()=>process.cwd(),getSessionId:()=> 'fixture-main',getLeafId:()=>leaf,getBranch:()=>[],
      appendModelUsage:(usage:unknown)=>journal.push(usage)},
    modelRegistry:{authStorage:{credentials},getApiKeyForProvider:async()=>authorized,mirrorInputs:()=>({settings}),getAvailable:()=>[selected],find:()=>selected},
    ui:{notify:(value:string)=>notices.push(value),confirm:async(_title:string,body:string)=>{
      approvals++;assert.ok(body.includes(raw.id));assert.match(body,/history/i);assert.ok(!body.includes(key));
      if(change==='rotate')authorized='not-approved';
      if(change==='branch')leaf='other-leaf';
      return change!=='deny';
    }},
    async compact(opts:{signal:AbortSignal;suppressContinuation:boolean;onComplete:Function}){
      compactions++;assert.equal(opts.suppressContinuation,true);
      if(change==='in-hook')leaf='moved';
      const event={type:'session_before_compact',signal:opts.signal,branchEntries:[],preparation:{
        firstKeptEntryId:'last-turn',lastSummarizedEntryId:'old',messagesToSummarize:[{role:'user',content:'Keep my note.',timestamp:1}],
        turnPrefixMessages:[],recentMessages:[{role:'user',content:'Recent turn.',timestamp:2}],recentEntryIds:['last-turn'],
        isSplitTurn:false,tokensBefore:120,fileOps:{read:new Set(),written:new Set(),edited:new Set()},
        settings:{enabled:true,keepRecentTokens:8}}};
      const result=await hook(event,ctx);results.push(result);
      if(result?.compaction){
        opts.onComplete(result.compaction);
        results.push(await hook(event,ctx));
      }
    }} as unknown as ExtensionContext;
  const provider={state:{config,catalog,lastSuccess:1,lastGood:change==='stale'},ownsSource:()=>true,ownsCatalog:(v:string)=>v===key,
    wireSessionId:()=> 'fixture-wire',readiness:()=>true,inspection:new RequestHistory().bind('fixture-main','main')} as unknown as Registration;
  if(change==='private')config.noLog=true;
  if(change==='incompatible')selected.api='openai-completions';
  const paths:string[]=[];
  registerCompaction({pi,add:pi.registerCommand},{provider,fetchImpl:async(url,init)=>{
    calls++;paths.push(new URL(String(url)).pathname);
    assert.equal(new Headers(init?.headers).get('authorization'),'Bearer '+key);
    if(change==='peer' || change==='after-rotate')credentials.generation++;
    if(change==='after-rotate' || change==='override')authorized='rotated-fixture-key';
    if(change==='after-branch')leaf='later-entry';
    const item={type:'compaction',id:'cmp_fixture',encrypted_content:'opaque-replacement'};
    const response={id:'resp_confirmation',output:[item],usage:{input_tokens:8,output_tokens:2,total_tokens:10}};
    if(mode==='v1')return Response.json({...response,object:'response.compaction',created_at:1});
    const events=[{type:'response.output_item.done',output_index:0,item},{type:'response.completed',response:{...response,status:'completed'}}];
    return new Response(events.map(event=>`data: ${JSON.stringify(event)}\n\n`).join(''),{headers:{'content-type':'text/event-stream'}});
  }});
  return {async run(){
    const ordinary=await hook({type:'session_before_compact',signal:new AbortController().signal},ctx);
    assert.equal(ordinary,undefined);
    await withActiveSettings(settings,()=>action('',ctx));
    if(protocol || change==='v1' || change==='v2')assert.deepEqual(paths,[mode==='v1'?'/team/v1/responses/compact':'/team/v1/responses']);
    else assert.equal(calls,0);
    assert.doesNotMatch(notices.join(''),/compact-consent-fixture-key|fixture-wire|opaque-replacement/);
    return {compactions,results,approvals,notices,journal};
  }};
}

for(const mode of ['v1','v2'])test(`an approved ${mode} command yields one provider-native boundary and consumes its permission`,async()=>{
  const result=await fixture(mode).run();
  assert.equal(result.approvals,1);assert.equal(result.compactions,1);
  assert.match(JSON.stringify(result.results[0]),/opaque-replacement/);
  assert.deepEqual(result.results[1],{cancel:true});
  assert.match(result.notices.join(''),/compaction applied/);
  assert.equal(result.journal.length,1);
  assert.match(JSON.stringify(result.journal),/compaction:remote.*totalTokens":10/);
  assert.doesNotMatch(JSON.stringify(result.journal),/completion"|opaque-replacement|Keep my note|compact-consent-fixture-key/);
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

test('opaque compaction never claims an ordinary compact and cannot use revoked consent or a private/stale route',async()=>{
  for(const change of ['agent','deny','branch','rotate','private','stale','scanner','incompatible','in-hook']){
    const result=await fixture(change).run();
    assert.equal(result.compactions,change==='in-hook'?1:0,`${change}: ${result.notices}`);
    if(change==='in-hook')assert.deepEqual(result.results,[{cancel:true}]);
    if(['agent','private','stale','scanner','incompatible'].includes(change))assert.equal(result.approvals,0,change);
  }
});
