import assert from 'node:assert/strict';
import test from 'node:test';
import type {ExtensionAPI} from '@oh-my-pi/pi-coding-agent';
import {pickOperationLabel} from '../src/operation-picker.ts';

test('pickOperationLabel uses direct select for short non-private lists and live searchSelect when available',async()=>{
  const short=['alpha','beta'];
  const direct=await pickOperationLabel({
    current:()=>true,signal:new AbortController().signal,notify:()=>{},
    ctx:{ui:{select:async(_title:string,options:string[])=>options[1]}} as never,
  },'Choose',short);
  assert.equal(direct,'beta');

  const labels=Array.from({length:20},(_,i)=>`item-${i}`);
  let calledSearch=false;
  const searched=await pickOperationLabel({
    current:()=>true,signal:new AbortController().signal,notify:()=>{},
    ctx:{ui:{
      select:()=>assert.fail('must not call ui.select when ui.searchSelect is available'),
      searchSelect:async(_title:string,source:{search:(q:string,c:string|undefined,s:AbortSignal)=>Promise<{items:{label:string;value:number}[]}>})=>{
        calledSearch=true;
        const page=await source.search('item-15',undefined,new AbortController().signal);
        assert.equal(page.items.length,1);
        return page.items[0].value;
      },
    }} as never,
  },'Choose',labels,undefined,()=>assert.fail('live search must take precedence over the injected fallback'));
  assert.equal(calledSearch,true);
  assert.equal(searched,'item-15');
});

test('pickOperationLabel uses the injected search fallback to find a choice outside the first page',async()=>{
  const labels=Array.from({length:40},(_,i)=>`item-${i}`);
  const signal=new AbortController().signal;
  const searchSelect:ExtensionAPI['pi']['searchSelect']=async(_ui,_title,source,options)=>{
    assert.equal(options?.signal,signal);
    const {items}=await source.search('item-38',undefined,signal);
    return items[0]?.value;
  };
  const chosen=await pickOperationLabel({current:()=>true,signal,notify:()=>{},
    ctx:{ui:{select:()=>assert.fail('the local page would not contain the requested choice')}} as never,
  },'Choose',labels,undefined,searchSelect);
  assert.equal(chosen,'item-38');
});

test('pickOperationLabel preserves private isolation and never falls back to mirrored select/input',async()=>{
  const notices:string[]=[];
  const result=await pickOperationLabel({
    current:()=>true,signal:new AbortController().signal,notify:(msg:string)=>{notices.push(msg);},
    input:()=>assert.fail('private picker must never call mirrored input'),
    ctx:{ui:{
      select:()=>assert.fail('private picker must never call mirrored select'),
      input:()=>assert.fail('private picker must never call mirrored ui.input'),
    }} as never,
  },'Private',['secret-a','secret-b'],'private',()=>assert.fail('private choices must not reach the injected fallback'));
  assert.equal(result,undefined);
  assert.match(notices[0]??'',/local OMP picker is required/i);
});
