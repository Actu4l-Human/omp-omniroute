import test from 'node:test';
import assert from 'node:assert/strict';
import type {ExtensionAPI,ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import {ToolVisibility,toolMode} from '../src/tool-visibility.ts';

const names=['read','user_tool','omniroute_models','omniroute_ocr','omniroute_unrelated'];
function fixture(){
  let active=names.slice(),changes=0;
  const api={getActiveTools:()=>active.slice(),setActiveTools:async(next:string[])=>{active=next;changes++;}} as ExtensionAPI;
  const tools=new ToolVisibility(api,[{name:'omniroute_ocr',access:'paid'},{name:'omniroute_disabled',access:'paid'},{name:'omniroute_models',access:'local'}]);
  return {tools,get active(){return active;},changes:()=>changes};
}
test('temporary ineligibility never auto-enables an omitted tool or replaces another extension’s choices',async()=>{
  const f=fixture();
  await f.tools.update('read');await f.tools.update('read');
  assert.deepEqual(f.active,['read','user_tool','omniroute_models','omniroute_unrelated']);
  assert.equal(f.changes(),1);
  f.active.splice(f.active.indexOf('user_tool'),1,'later_user_tool');
  await f.tools.update('all');
  assert.deepEqual(f.active,['read','later_user_tool','omniroute_models','omniroute_unrelated','omniroute_ocr']);
  f.active.splice(f.active.indexOf('omniroute_ocr'),1);
  await f.tools.update('none');
  assert.deepEqual(f.active,['read','later_user_tool','omniroute_unrelated']);
  await f.tools.update('all');
  assert.equal(f.active.includes('omniroute_ocr'),false);
  assert.equal(f.active.includes('omniroute_disabled'),false);
  assert.equal(f.active.includes('omniroute_models'),true);
});

test('visibility is read-only outside the main non-planning TUI or at a spent limit and absent without authority or tools',()=>{
  const ctx={agent:{kind:'main'},mode:'tui',hasUI:true,models:{current:()=>({supportsTools:true})}} as unknown as ExtensionContext;
  assert.equal(toolMode(ctx,true,false),'all');
  assert.equal(toolMode(ctx,false,false),'none');
  assert.equal(toolMode(ctx,true,true),'read');
  for(const change of [{hasUI:false},{agent:{kind:'sub'}},{mode:'rpc'},{mode:'print'},{sessionModes:{getState:()=>({plan:{status:'active'}})}}]){
    assert.equal(toolMode({...ctx,...change} as ExtensionContext,true,false),'read');
  }
  assert.equal(toolMode({...ctx,models:{current:()=>({supportsTools:false})}} as ExtensionContext,true,false),'none');
});

test('once OMP restores its pre-plan list a later manual tool exclusion stays excluded',async()=>{
  const h=fixture();
  await h.tools.update('read');
  h.active.push('omniroute_ocr');
  await h.tools.update('all');
  h.active.splice(h.active.indexOf('omniroute_ocr'),1);
  await h.tools.update('all');
  assert.deepEqual(h.active,['read','user_tool','omniroute_models','omniroute_unrelated']);
});
test('a refused host update never creates a right to restore an absent tool',async()=>{
  let active=['read','omniroute_ocr'];
  const api={getActiveTools:()=>active.slice(),async setActiveTools(){active=['read'];throw new Error('host rejected changes');}} as unknown as ExtensionAPI;
  const tools=new ToolVisibility(api,[{name:'omniroute_ocr',access:'paid'}]);
  await tools.update('read');
  api.setActiveTools=async next=>{active=next;};
  await tools.update('all');assert.deepEqual(active,['read']);
});
