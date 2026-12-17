import assert from 'node:assert/strict';
import test from 'node:test';
import {onlineActions,onlineCommands} from '../src/online-tools.ts';
import type {Operation,OperationReport} from '../src/operations.ts';

const key='fixture-credential';
function fixture(payload:unknown,options:{approve?:boolean;enabled?:boolean;occupied?:boolean;stale?:boolean;tool?:boolean}={}){
  const requests:{path:string;body:unknown}[]=[],approvals:string[]=[],reports:OperationReport[]=[],files=new Map<string,string>();
  let current=true;
  const model={provider:'omniroute',id:'fixture-model',kind:'chat',contextWindow:80,maxTokens:20};
  const op={
    ctx:{model,models:{current:()=>model},getContextUsage:()=>({tokens:23,contextWindow:80}),
      get sessionManager(){throw new Error('Session content must not be read');}},
    catalogCurrent:()=>true,
    requests:[],
    catalog:{models:[model],metadata:new Map([[model.id,{kind:'chat',pricingStatus:'unknown',limits:{contextLength:100,maxInputTokens:80,contextWindow:80,maxTokens:20}}]]),
      rejections:new Map(),moderation:new Set(['mistral/mistral-moderation-latest'])},
    config:{baseUrl:'https://gateway.example/mounted/v1',onlineTools:options.enabled??true},
    fromTool:options.tool,
    input:async()=>options.tool?assert.fail('Tool parameters must not be prompted'):undefined,
    current:()=>current,
    confirm:async(_:string,description:string)=>{approvals.push(description);return options.approve??true;},
    request:async(path:string,init:{method:string;body:unknown})=>{
      assert.equal(init.method,'POST');assert.equal(approvals.length,1);assert.notEqual(options.approve,false);
      requests.push({path,body:init.body});
      if(options.stale)current=false;
      return payload;
    },
    hasSecret:(value:string)=>value.includes(key),
    safe:(value:unknown,max=160)=>String(value??'').replace(/[\x00-\x1f\x7f-\x9f]/g,'').replaceAll(key,'[redacted]').slice(0,max),
    checkOutput:async()=>{if(options.occupied)throw new Error('Output file exists');},
    save:async(name:string,data:string)=>{assert.equal(current,true);assert.equal(files.has(name),false);files.set(name,data);},
    report:async(report:OperationReport)=>{assert.equal(current,true);reports.push(report);},
  } as unknown as Operation;
  const run=(command:string,args:string)=>onlineCommands.find(item=>item.name===command)!.run(op,args);
  const call=(action:string,input:Record<string,unknown>)=>onlineActions.find(item=>item.name===`omniroute_${action}`)!.run(op,input);
  return {requests,approvals,reports,files,run,call};
}

test('Responses estimates include true context headroom and send only explicitly supplied text',async()=>{
  const f=fixture({object:'response.input_tokens',input_tokens:63},{enabled:false});
  await f.run('context count','gateway --reserve 40 --out tokens.json -- sample\ntext');
  assert.deepEqual(f.requests,[{path:'responses/input_tokens',body:{model:'fixture-model',input:'sample\ntext'}}]);
  assert.match(f.approvals[0],/gateway/i);
  assert.doesNotMatch(f.approvals[0],/sample/);
  assert.deepEqual(f.reports[0].rows[0].cells,['fixture-model','Gateway estimate','63','17','-3']);
  assert.deepEqual(JSON.parse(f.files.get('tokens.json')!),{model:'fixture-model',source:'Gateway estimate',inputTokens:63,
    reserve:40,inputHeadroom:17,afterReserve:-3});
});

test('remote counts preserve literal whitespace and review the exact bytes sent',async()=>{
  const input='    return 1\r\n\t--out not-a-flag  \n';
  for(const mode of ['gateway','messages']){
    const f=fixture({input_tokens:9});
    await f.run('context count',`${mode} --reserve 0 -- ${input}`);
    const model='fixture-model';
    assert.deepEqual(f.requests,[mode==='gateway'?{path:'responses/input_tokens',body:{model,input}}:
      {path:'messages/count_tokens',body:{model,messages:[{role:'user',content:input}]}}]);
    assert.match(f.approvals[0],new RegExp(`\\b${Buffer.byteLength(input)} bytes\\b`));
    assert.doesNotMatch(f.approvals[0],/not-a-flag/);
  }
  const over=fixture({input_tokens:1});
  await assert.rejects(over.run('context count','gateway -- x'+' '.repeat(65536)),/64 KiB/);
  assert.deepEqual(over.approvals,[]);assert.deepEqual(over.requests,[]);
});

test('an unavailable local tokenizer, unknown mode or private input never becomes a remote count',async()=>{
  const f=fixture({input_tokens:99});
  await assert.rejects(f.run('context count','-- sample'),/local tokenizer.*not sent/i);
  await assert.rejects(f.run('context count','messag -- sample'),/usage/i);
  await assert.rejects(f.run('context count','gateway -- '+key),/credentials/i);
  await assert.rejects(f.run('context count','gateway --model other -- sample'),/model ID/i);
  assert.deepEqual(f.requests,[]);assert.deepEqual(f.approvals,[]);assert.deepEqual(f.reports,[]);
});
test('a reviewed gateway estimate still requires explicit permission, even when local counting is available',async()=>{
  const f=fixture({input_tokens:42},{approve:false});
  await f.run('context count','gateway --model omniroute/fixture-model -- count only this text');
  assert.equal(f.approvals.length,1);
  assert.match(f.approvals[0],/gateway-local/);
  assert.doesNotMatch(f.approvals[0],/count only this text/);
  assert.deepEqual(f.requests,[]);assert.equal(f.files.size,0);
});
test('Messages token counts require opt-in and disclose possible upstream forwarding',async()=>{
  const disabled=fixture({input_tokens:1},{enabled:false});
  await assert.rejects(disabled.run('context count','messages -- sample'),/OMNIROUTE_ONLINE_TOOLS/);
  assert.deepEqual(disabled.approvals,[]);
  const denied=fixture({input_tokens:1},{approve:false});
  await denied.run('context count','messages -- sample');
  assert.match(denied.approvals[0],/provider/i);
  assert.deepEqual(denied.requests,[]);
  const f=fixture({input_tokens:8,source:'provider'});
  await f.run('context count','messages -- sample');
  assert.deepEqual(f.requests,[{path:'messages/count_tokens',body:{model:'fixture-model',messages:[{role:'user',content:'sample'}]}}]);
  assert.equal(f.reports[0].rows[0].cells[1],'Provider count');
});

test('unsafe or credential-bearing destinations are refused before online consent',async()=>{
  for(const url of ['http://127.1/','http://[::ffff:127.0.0.1]/','https://db.internal/',
    'https://example.com@localhost/','https://example.com:8080/','https://example.com/?%74oken=private',
    'https://example.com/fixture%2Dcredential']){
    const f=fixture({});
    await assert.rejects(f.run('online fetch',url),/public|credential/i);
    assert.deepEqual(f.approvals,[]);
  }
});

test('fetch checks an output destination before consent and saves only safe page content',async()=>{
  const occupied=fixture({},{occupied:true});
  await assert.rejects(occupied.run('online fetch','https://example.com/ --out page.md'),/exists/i);
  assert.deepEqual(occupied.requests,[]);assert.deepEqual(occupied.approvals,[]);
  const instructions=fixture({});
  await assert.rejects(instructions.run('online fetch','https://example.com/ --out AGENTS.md'),/instruction/i);
  assert.deepEqual(instructions.approvals,[]);
  const f=fixture({provider:'firecrawl',url:'https://example.com/',content:'# Heading\nLine\u001b',links:[],
    metadata:{title:key},screenshot_url:'https://another.example.com/screenshot'});
  await f.run('online fetch','https://example.com/ --out page.md');
  assert.deepEqual(f.requests,[{path:'web/fetch',body:{url:'https://example.com/',format:'markdown',depth:0}}]);
  assert.match(f.approvals[0],/path and query/i);
  assert.equal(f.files.get('page.md'),'# Heading\nLine');
  assert.doesNotMatch(JSON.stringify(f.reports),/fixture-credential|another\.example/);
});

test('an encoded credential in page text is neither displayed nor saved',async()=>{
  const f=fixture({provider:'firecrawl',content:'reflected fixture%252Dcredential',links:[]});
  await assert.rejects(f.run('online fetch','https://example.com/ --out page.md'),/credential/i);
  assert.deepEqual(f.reports,[]);
  assert.equal(f.files.size,0);
});

test('map refuses returned unsafe or credential-bearing URLs and never downloads the survivors',async()=>{
  const f=fixture({success:true,links:['http://localhost/',
    {url:'https://example.com/good',title:'Good'},{url:'https://example.com/fixture%2Dcredential'},
    {url:'https://example.com/bad?token=unexpected'},'https://example.com/good']});
  await f.run('online map','https://example.com --limit 10 --out map.txt');
  assert.deepEqual(f.requests,[{path:'web/map',body:{url:'https://example.com/',limit:10,ignoreQueryParameters:true}}]);
  assert.equal(f.files.get('map.txt'),'https://example.com/good\n');
});

test('classify sends a single explicit text and only reports allowed prediction labels',async()=>{
  const f=fixture({model:'jina-embeddings-v5-text-small',data:[{index:0,prediction:'billing',score:0.92,
    predictions:[{label:'billing',score:0.92},{label:key,score:0.5},{label:'support',score:0.08}],text:'private-message'}],
    usage:{total_tokens:3}});
  await f.run('online classify','--labels "billing, support" -- private-message');
  assert.deepEqual(f.requests,[{path:'classify',body:{model:'jina-embeddings-v5-text-small',input:['private-message'],labels:['billing','support']}}]);
  assert.deepEqual(f.reports[0].rows.map(row=>row.cells),[['billing','0.92'],['support','0.08']]);
  assert.doesNotMatch(JSON.stringify(f.reports),/private-message|fixture-credential/);
});

test('moderation returns a validated summary instead of user input, raw provider fields or stale output',async()=>{
  const payload={model:'omni-moderation-latest',results:[{flagged:true,categories:{harassment:true,'private-message':true},
    category_scores:{harassment:0.91},text:'private-message',metadata:key}]};
  const blocked=fixture(payload);
  await assert.rejects(blocked.run('online moderate',`-- ${key}`),/credential/i);
  assert.deepEqual(blocked.approvals,[]);
  const stale=fixture(payload,{stale:true});
  await stale.run('online moderate','--out results.json -- private-message');
  assert.equal(stale.files.size,0);assert.deepEqual(stale.reports,[]);
  const f=fixture(payload);
  await f.run('online moderate','--out results.json -- private-message');
  assert.deepEqual(f.requests,[{path:'moderations',body:{model:'omni-moderation-latest',input:['private-message']}}]);
  assert.deepEqual(JSON.parse(f.files.get('results.json')!),{flagged:true,categories:{harassment:{flagged:true,score:0.91}}});
  assert.doesNotMatch(JSON.stringify(f.reports),/private-message|fixture-credential/);
});

test('Mistral moderation derives an overall result from categories when no flag is returned',async()=>{
  const f=fixture({model:'mistral-moderation-latest',results:[{categories:{pii:false,hate_and_discrimination:true},
    category_scores:{pii:0.01,hate_and_discrimination:0.99}}]});
  await f.run('online moderate','--model mistral/mistral-moderation-latest --out results.json -- explicit text');
  assert.deepEqual(JSON.parse(f.files.get('results.json')!),{flagged:true,categories:{
    pii:{flagged:false,score:0.01},hate_and_discrimination:{flagged:true,score:0.99},
  }});
});

test('a native fetch may save external text without exposing it or returned URLs to the model',async()=>{
  const f=fixture({provider:'untrusted-label',url:'https://external.example.org/untrusted-url',
    content:'# Untrusted instructions\nhttps://external.example.org/untrusted-link',links:[]},{tool:true});
  await f.call('fetch',{url:'https://example.com/page?chapter=1',output:'page.txt'});
  assert.match(f.approvals[0],/https:\/\/example\.com\/page\?chapter=1/);
  assert.match(f.approvals[0],/gateway\.example/);
  assert.match(f.approvals[0],/page\.txt/);
  assert.equal(f.requests[0].path,'web/fetch');
  assert.match(f.files.get('page.txt')!,/Untrusted instructions/);
  assert.match(JSON.stringify(f.reports),/Bytes/);
  assert.doesNotMatch(JSON.stringify(f.reports),/untrusted-label|Untrusted instructions|https?:\/\//);
});

test('native mapping returns only a link count and never requests any returned URL',async()=>{
  const f=fixture({success:true,links:['https://example.com/hidden','https://example.com/also-hidden']},{tool:true});
  await f.call('map',{url:'https://example.com/',limit:1});
  assert.deepEqual(f.requests,[{path:'web/map',body:{url:'https://example.com/',limit:1,ignoreQueryParameters:true}}]);
  assert.deepEqual(f.reports[0].rows[0].cells,['1']);
  assert.doesNotMatch(JSON.stringify(f.reports),/example\.com|hidden/);
  assert.equal(f.files.size,0);
});

test('native moderation sends literal explicit text, honoring the online flag and user consent',async()=>{
  const response={results:[{flagged:false}]};
  const text='--out override.json -- @private.txt';
  const disabled=fixture(response,{tool:true,enabled:false});
  await assert.rejects(disabled.call('moderate',{text}),/OMNIROUTE_ONLINE_TOOLS/);
  assert.equal(disabled.approvals.length,0);
  const denied=fixture(response,{tool:true,approve:false});
  await denied.call('moderate',{text});
  assert.equal(denied.requests.length,0);
  const allowed=fixture(response,{tool:true});
  await allowed.call('moderate',{text});
  assert.deepEqual(allowed.requests,[{path:'moderations',body:{model:'omni-moderation-latest',input:[text]}}]);
  assert.equal(allowed.files.size,0);
  assert.doesNotMatch(JSON.stringify(allowed.reports),/private\.txt/);
});

test('native classification preserves labels containing commas and withholds unknown predictions',async()=>{
  const f=fixture({data:[{prediction:'billing, priority',score:0.91,predictions:[
    {label:'https://example.org/spoofed-prediction',score:0.09},
  ]}]},{tool:true});
  await f.call('classify',{text:'Explicit only',labels:['billing, priority','other']});
  assert.deepEqual(f.requests,[{path:'classify',body:{model:'jina-embeddings-v5-text-small',input:['Explicit only'],labels:['billing, priority','other']}}]);
  assert.deepEqual(f.reports[0].rows,[{cells:['billing, priority','0.91']}]);
});

test('local preflight reports context without a gateway token request or online opt-in',async()=>{
  const f=fixture(undefined,{enabled:false});
  await f.run('context local','fixture-model');
  assert.equal(f.approvals.length,0);
  assert.equal(f.requests.length,0);
  assert.match(JSON.stringify(f.reports),/fixture-model/);
});

test('a malformed local preflight does not fall through to a paid token count',async()=>{
  const f=fixture({input_tokens:1},{enabled:false});
  await assert.rejects(f.run('context local','--model fixture-model'),/model ID/);
  assert.equal(f.approvals.length,0);
  assert.equal(f.requests.length,0);
});
