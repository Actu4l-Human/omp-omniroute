import assert from 'node:assert/strict';
import test, {type TestContext} from 'node:test';
import type {ExtensionAPI,ProviderConfig} from '@oh-my-pi/pi-coding-agent';
import {installOmniRoute} from '../src/install.ts';

async function install(t:TestContext,rows:unknown[],key='fixture-key',hasUI=false) {
  const handlers=new Map<string,Function>();
  const commands=new Map<string,Parameters<ExtensionAPI['registerCommand']>[1]>();
  const notices:string[]=[];
  let provider:ProviderConfig|undefined;
  let registry:any[]=[];
  const pi={
    on:(event:string,handler:Function)=>handlers.set(event,handler),
    registerCommand:(name:string,command:Parameters<ExtensionAPI['registerCommand']>[1])=>commands.set(name,command),
    registerProvider:(_name:string,config:ProviderConfig)=>{provider=config;},
  };
  const ctx:any={
    ui:{notify:(message:string)=>notices.push(message),setStatus:(_id:string,status?:string)=>{if(status)notices.push(status);}},hasUI,isIdle:()=>true,
    models:{current:()=>registry[0],list:()=>[]},sessionManager:{getSessionId:()=>'fixture-session'},
    setInterval:(callback:Function)=>handlers.set('interval',callback),clearTimer:()=>handlers.delete('interval'),
    modelRegistry:{
      getApiKeyForProvider:async()=>key,
      refreshDiscoverableProviders:async()=>{
        const models=await provider!.fetchDynamicModels!(key);
        registry=models.map(model=>({...model,provider:'omniroute'}));
      },
      find:(name:string,id:string)=>registry.find(model=>model.provider===name && model.id===id),
    },
  };
  const env={OMNIROUTE_BASE_URL:'http://127.0.0.1:20128/v1',OMNIROUTE_API_KEY:key};
  await installOmniRoute(pi as unknown as ExtensionAPI,env,async url=>{
    const path=new URL(String(url)).pathname;
    if(path==='/v1/models/health')return Response.json({data:[{id:'vendor/chat',state:'ok'}]});
    if(path==='/v1/models')return Response.json({data:rows});
    throw new Error(`Unexpected fixture request: ${path}`);
  },()=>{throw new Error('Unexpected chat request');});
  t.after(async()=>{await handlers.get('session_shutdown')?.({},ctx);});
  await handlers.get('session_start')!({},ctx);
  const command=commands.get('omniroute');
  return {provider,notices,command,async inspect(id:string){
    await command!.handler(`model --health ${id}`,ctx);
    return notices.at(-1)!;
  }};
}

for(const [label,key] of [['whitespace','  \t '],['no-auth sentinel','N/A'],['padded placeholder','  OMNIROUTE_API_KEY  ']]) {
  test(`startup refuses a ${label} API key`,async t=>{
    const h=await install(t,[],key);
    assert.equal(h.provider,undefined);
    assert.match(h.notices.at(-1)!,/disabled/i);
  });
}

test('image-only models explain the text requirement in completions and inspection',async t=>{
  const id='vendor/enhance';
  const h=await install(t,[{id:'vendor/chat'},{id,type:'image',input_modalities:['image'],output_modalities:['image']}],undefined,true);
  const requiresText=/\btext\b.*\b(?:required|needed|mandatory)\b|\b(?:requires?|needs?|must)\b.*\btext\b/i;
  const completion=h.command!.getArgumentCompletions!('model vendor/en')?.find(item=>item.value===`model ${id}`);
  assert.match(completion?.description??'',requiresText);
  const report=JSON.parse(await h.inspect(id));
  assert.equal(report.accepted,false);
  assert.equal(report.rejections[0].reason,'unsupported-input');
  assert.match(report.rejections[0].message,requiresText);
});

for(const shape of ['deep','wide']) {
  test(`/omniroute model bounds ${shape} raw metadata before pretty printing and preserves mapped fields`,async t=>{
    let extra:unknown;
    if(shape==='deep') {
      // Within the gateway depth limit; indentation alone amplifies the compact leaf array.
      extra=Array(2048).fill(0);
      for(let depth=0;depth<48;depth++)extra={child:extra};
    } else {
      extra=Object.fromEntries(Array.from({length:4096},(_,i)=>[`field${i}`,'vendor metadata']));
    }
    const h=await install(t,[{id:'vendor/chat',extra,context_length:32768,max_input_tokens:16384,max_output_tokens:4096,
      capabilities:{tool_calling:true},pricing:{input:2,output:8}}]);
    // Clipping the notification after formatting still allocates the entire expanded document.
    const stringify=t.mock.method(JSON,'stringify');
    const message=await h.inspect('vendor/chat');
    for(const call of stringify.mock.calls) {
      if(call.arguments[2])assert.ok(call.result!.length<=64*1024,'oversized intermediate pretty JSON');
    }
    assert.ok(message.length<=64*1024);
    assert.match(message,/omitted|truncated|omission/i);
    const report=JSON.parse(message);
    assert.equal(report.id,'vendor/chat');
    assert.equal(report.accepted,true);
    assert.equal(report.tools,true);
    assert.equal(report.limits.contextWindow,16384);
    assert.equal(report.limits.maxTokens,4096);
    assert.equal(report.cost.input,2);
    assert.equal(report.cost.output,8);
    assert.equal(report.health.state,'ok');
  });
}
