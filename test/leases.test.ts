import test from 'node:test';
import assert from 'node:assert/strict';
import type {ExtensionCommandContext} from '@oh-my-pi/pi-coding-agent';
import type {Registration} from '../src/registration.ts';
import {mapCatalog,readConfig} from '../src/catalog.ts';
import {recordCatalogAcceptance} from '../src/catalog-acceptance.ts';
import {RequestHistory} from '../src/history.ts';
import {leaseCommand,registerLeaseExit,wrapLeaseFetch} from '../src/leases.ts';
import {runOperation} from '../src/operations.ts';

const config=readConfig({OMNIROUTE_BASE_URL:'https://test.invalid/team/v1',OMNIROUTE_LEASES:'true'}),key='lease-test-credential';
const id='vendor/chat';
function fixture(){
  const catalog=mapCatalog({data:[{id,type:'chat'}]},config,{},true);
  const inspection=new RequestHistory().bind('owner-transcript','main');
  const provider={inspection,state:{config,catalog,lastSuccess:Date.now()},wireSessionId:()=>undefined,ownsSource:()=>true,ownsCatalog:()=>true} as unknown as Registration;
  const notices:string[]=[],requests:{owner:string|null;body:Record<string,unknown>}[]=[];
  let approve=true,status=200;
  const ctx={mode:'tui',hasUI:true,agent:{kind:'main'},cwd:process.cwd(),isIdle:()=>true,sessionManager:{getSessionId:()=>'owner-transcript'},
    models:{current:()=>({id,provider:'omniroute',kind:'chat',baseUrl:config.baseUrl})},modelRegistry:{getApiKeyForProvider:async()=>key},
    ui:{confirm:async()=>approve,notify:(message:string)=>notices.push(message)}} as unknown as ExtensionCommandContext;
  recordCatalogAcceptance(provider.state,catalog,ctx.modelRegistry);
  const fetchImpl:typeof fetch=async(url,init)=>{
    assert.equal(String(url),config.baseUrl+'/session-leases');
    const owner=new Headers(init?.headers).get('X-OmniRoute-Lease-Owner'),body=JSON.parse(String(init?.body));
    requests.push({owner,body});
    if(status!==200)return Response.json({error:{code:'LEASE_FENCE_STALE',message:'server-private'}},{status});
    return Response.json({state:body.action==='release'?'RELEASED':'ACTIVE',generation:17,expiresAt:new Date(Date.now()+120000).toISOString(),connection:{displayName:'private-account'}});
  };
  const run=(args:string)=>runOperation({ctx,provider,fetchImpl},op=>leaseCommand.run(op,args));
  let beforeExit:Function;
  registerLeaseExit({on:(name:string,fn:Function)=>{if(name==='session_before_shutdown')beforeExit=fn;}} as never,provider,fetchImpl);
  const sent:Headers[]=[];
  const post=(token=key,model=id,root=config.baseUrl)=>wrapLeaseFetch(async(input,init)=>{
    sent.push(new Headers(init?.headers));return Response.json({ok:true});
  },inspection.diagnosticSignal,config.baseUrl,model)(root+'/responses',{method:'POST',headers:{authorization:`Bearer ${token}`}});
  return {inspection,run,requests,notices,post,sent,exit:()=>beforeExit({},ctx),decline:()=>{approve=false;},stale:()=>{status=409;}};
}

test('exclusive session lease lifecycle never lends its fence or displays account and owner data',async()=>{
  const h=fixture();await h.run('acquire');
  assert.match(h.requests[0].owner!,/^vlo_[a-zA-Z0-9_-]{43}$/);assert.deepEqual(h.requests[0].body,{action:'acquire',model:id});
  await h.post();assert.equal(h.sent[0].get('X-OmniRoute-Lease-Owner'),h.requests[0].owner);
  assert.equal(h.sent[0].get('X-OmniRoute-Lease-Generation'),'17');
  await assert.rejects(h.post('other-credential'));await assert.rejects(h.post(key,'unrelated/model'));
  await assert.rejects(h.post(key,id,'https://wrong.invalid/v1'));
  assert.equal(h.sent.length,1);
  await h.run('status');await h.run('renew');await h.run('release');
  assert.deepEqual(h.requests.map(r=>r.body.action),['acquire','status','renew','release']);
  assert.ok(h.requests.every((r,i)=>r.owner===h.requests[0].owner && (i===0||r.body.generation===17)));
  assert.doesNotMatch(h.notices.join(' '),/private-account|vlo_|lease-test-credential/);
  await h.post();assert.equal(h.sent.at(-1)?.has('X-OmniRoute-Lease-Owner'),false);
});

test('an orderly exit releases its reservation; expiry and stale wire captures never lend a generation',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const h=fixture();await h.run('acquire');await h.exit();
  assert.deepEqual(h.requests[1].body,{action:'release',reason:'OWNER_EXIT',generation:17});
  assert.equal(h.requests[0].owner,h.requests[1].owner);
  await h.run('acquire');
  t.mock.timers.tick(120001);
  await h.post();assert.equal(h.sent[0].has('X-OmniRoute-Lease-Owner'),false);
  await h.exit();assert.equal(h.requests.length,3);
  const foreign=wrapLeaseFetch(async()=>{assert.fail('stale owner was forwarded');},h.inspection.diagnosticSignal,config.baseUrl,id);
  await assert.rejects(foreign(config.baseUrl+'/chat/completions',{method:'POST',headers:{'X-OmniRoute-Lease-Owner':h.requests[0].owner!}}),/lease/i);
});

test('a chat conflict pauses fenced dispatch until the owner checks the reservation; it cannot cause a silent unleased retry',async()=>{
  const h=fixture();await h.run('acquire');
  const dispatch=wrapLeaseFetch(async()=>new Response(null,{status:409}),h.inspection.diagnosticSignal,config.baseUrl,id);
  const init={method:'POST',headers:{Authorization:`Bearer ${key}`}};
  assert.equal((await dispatch(config.baseUrl+'/responses',init)).status,409);
  await assert.rejects(h.post(),/lease/i);
  await h.run('status');await h.post();
  assert.equal(h.sent[0].get('X-OmniRoute-Lease-Owner'),h.requests[0].owner);
});

test('lease cancellation, stale generations and cleared sessions cannot leave authorization on chat',async()=>{
  const refused=fixture();refused.decline();await refused.run('acquire');assert.deepEqual(refused.requests,[]);
  for(const mode of ['stale','reset']){
    const h=fixture();await h.run('acquire');assert.equal(h.requests.length,1);
    if(mode==='stale'){h.stale();await h.run('renew');}else h.inspection.cancelDiagnostics();
    await h.post();assert.equal(h.sent[0].has('X-OmniRoute-Lease-Generation'),false);
    assert.doesNotMatch(h.notices.join(' '),/private-account|server-private|vlo_/);
  }
});
