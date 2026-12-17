import test from 'node:test';
import assert from 'node:assert/strict';
import type {ExtensionAPI,ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import {mapCatalog,readConfig} from '../src/catalog.ts';
import {RequestHistory} from '../src/history.ts';
import type {Registration} from '../src/registration.ts';
import {ToolVisibility} from '../src/tool-visibility.ts';
import {sessionAccess} from '../src/session-access.ts';
import {completeOmniRouteArguments} from '../src/composer.ts';

const key='sensitive-fixture-identity';
function setup(){
  let active=['read','omniroute_models','omniroute_ocr','unrelated'],credential=key,blocked=false;
  const events=new Map<string,Function>(),config=readConfig({OMNIROUTE_BASE_URL:'https://loopback.invalid',OMNIROUTE_COMPOSER:'true'});
  const catalog=mapCatalog({data:[{id:`unsafe/${key}`},{id:'provider/eligible',capabilities:{tool_calling:true}}]},config);
  const provider={state:{catalog,config,lastSuccess:10},inspection:new RequestHistory().bind('session-1','main'),
    ownsSource:()=>true,wireSessionId:()=> 'wire-1',ownsCatalog:(v:string)=>v===key} as unknown as Registration;
  const pi={getActiveTools:()=>active,setActiveTools:async(names:string[])=>{active=names;},on:(name:string,fn:Function)=>events.set(name,fn)} as unknown as ExtensionAPI;
  const credentials={generation:1};
  let source='config';
  const ctx={hasUI:true,mode:'tui',agent:{kind:'main'},models:{current:()=>({provider:'omniroute',id:'provider/eligible',supportsTools:true})},
    sessionManager:{getSessionId:()=> 'session-1'},modelRegistry:{authStorage:{credentials,keys:{source:()=>({kind:source})}},getApiKeyForProvider:async(_provider:string,_id:string,o:{recordAffinity:boolean})=>{
      assert.equal(o.recordAffinity,false);return credential;}}} as unknown as ExtensionContext;
  const service=sessionAccess(pi,{provider,fetchImpl:async()=>assert.fail('no network permitted'),
    insights:{signals:()=>blocked?{keyBlocked:true}:undefined} as never},new ToolVisibility(pi,[{name:'omniroute_ocr',access:'paid'},{name:'omniroute_models',access:'local'}]));
  const suggestions=(value:string)=>completeOmniRouteArguments('model',value,service.snapshot())?.map(row=>row.value);
  return {credentials,service,ctx,get active(){return active;},mode:(status:string)=>events.get('mode_changed')!({state:{plan:{status}}},ctx),
    limit:(value:boolean)=>{blocked=value;},rotate(){credential='rotated';credentials.generation++;},
    override(){source='runtime';credential='other-key';},suggestions};
}
test('a peer auth update during selection needs a stable same-key read to keep completions and tools',async()=>{
  for(const change of ['unrelated','other-key','moving']){
    const h=setup();
    let reads=0;
    h.ctx.modelRegistry.getApiKeyForProvider=async()=>{
      if(!reads++ || change==='moving')h.credentials.generation++;
      return change==='other-key' && reads>1?'different-fixture':key;
    };
    await h.service.update(h.ctx);
    const authorized=change==='unrelated';
    assert.deepEqual(h.suggestions('prov'),authorized?['provider/eligible']:[]);
    assert.equal(h.active.includes('omniroute_models'),authorized);
    assert.equal(reads,2);
  }
});

test('a runtime API-key override expires suggestions even without a stored credential generation change',async()=>{
  const h=setup();
  await h.service.update(h.ctx);
  assert.deepEqual(h.suggestions('prov'),['provider/eligible']);
  h.override();
  assert.deepEqual(h.suggestions('prov'),[]);
  await h.service.update(h.ctx);
  assert.deepEqual(h.active,['read','unrelated']);
});
test('live completions and tool availability expire with their credential; plan and spend switches never change unrelated tools',async()=>{
  const h=setup();await h.service.update(h.ctx);
  assert.deepEqual(h.suggestions('prov'),['provider/eligible']);
  assert.deepEqual(h.suggestions('omniroute/prov'),['omniroute/provider/eligible']);
  assert.ok(!h.suggestions('')?.some(x=>x.includes(key)));
  await h.mode('active');assert.deepEqual(h.active,['read','omniroute_models','unrelated']);
  await h.mode('inactive');assert.ok(h.active.includes('omniroute_ocr'));
  h.limit(true);await h.service.update(h.ctx);assert.ok(!h.active.includes('omniroute_ocr'));
  h.limit(false);await h.service.update(h.ctx);assert.ok(h.active.includes('omniroute_ocr'));
  h.rotate();assert.deepEqual(h.suggestions('prov'),[]);
  await h.service.update(h.ctx);assert.deepEqual(h.active,['read','unrelated']);
});
