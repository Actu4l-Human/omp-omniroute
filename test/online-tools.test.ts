import assert from 'node:assert/strict';
import test from 'node:test';
import {onlineCommands} from '../src/online-tools.ts';
import type {Operation,OperationReport} from '../src/operations.ts';

const key='fixture-credential';
function fixture(payload:unknown,options:{approve?:boolean;enabled?:boolean;occupied?:boolean;stale?:boolean}={}){
  const requests:{path:string;body:unknown}[]=[],approvals:string[]=[],reports:OperationReport[]=[],files=new Map<string,string>();
  let current=true;
  const model={provider:'omniroute',id:'fixture-model',kind:'chat',contextWindow:80,maxTokens:20};
  const op={
    ctx:{model,get sessionManager(){throw new Error('Session content must not be read');}},
    catalog:{models:[model],metadata:new Map([[model.id,{limits:{contextLength:100,maxInputTokens:80,contextWindow:80,maxTokens:20}}]]),
      moderation:new Set(['mistral/mistral-moderation-latest'])},
    config:{onlineTools:options.enabled??true},
    input:async()=>undefined,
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
  const run=(command:string,args:string)=>onlineCommands.find(item=>item.name===`omniroute-${command}`)!.run(op,args);
  return {requests,approvals,reports,files,run};
}

test('Responses estimates include true context headroom and send only explicitly supplied text',async()=>{
  const f=fixture({object:'response.input_tokens',input_tokens:63},{enabled:false});
  await f.run('tokens','--reserve 40 --out tokens.json -- sample\ntext');
  assert.deepEqual(f.requests,[{path:'responses/input_tokens',body:{model:'fixture-model',input:'sample\ntext'}}]);
  assert.match(f.approvals[0],/gateway/i);
  assert.doesNotMatch(f.approvals[0],/sample/);
  assert.deepEqual(f.reports[0].rows[0].cells,['fixture-model','Gateway estimate','63','17','-3']);
  assert.deepEqual(JSON.parse(f.files.get('tokens.json')!),{model:'fixture-model',source:'Gateway estimate',inputTokens:63,
    reserve:40,inputHeadroom:17,afterReserve:-3});
});

test('Messages token counts require opt-in and disclose possible upstream forwarding',async()=>{
  const disabled=fixture({input_tokens:1},{enabled:false});
  await assert.rejects(disabled.run('tokens','messages -- sample'),/OMNIROUTE_ONLINE_TOOLS/);
  assert.deepEqual(disabled.approvals,[]);
  const denied=fixture({input_tokens:1},{approve:false});
  await denied.run('tokens','messages -- sample');
  assert.match(denied.approvals[0],/provider/i);
  assert.deepEqual(denied.requests,[]);
  const f=fixture({input_tokens:8,source:'provider'});
  await f.run('tokens','messages -- sample');
  assert.deepEqual(f.requests,[{path:'messages/count_tokens',body:{model:'fixture-model',messages:[{role:'user',content:'sample'}]}}]);
  assert.equal(f.reports[0].rows[0].cells[1],'Provider count');
});

test('unsafe or credential-bearing destinations are refused before online consent',async()=>{
  for(const url of ['http://127.1/','http://[::ffff:127.0.0.1]/','https://db.internal/',
    'https://example.com@localhost/','https://example.com:8080/','https://example.com/?%74oken=private',
    'https://example.com/fixture%2Dcredential']){
    const f=fixture({});
    await assert.rejects(f.run('fetch',url),/public|credential/i);
    assert.deepEqual(f.approvals,[]);
  }
});

test('fetch checks an output destination before consent and saves only safe page content',async()=>{
  const occupied=fixture({},{occupied:true});
  await assert.rejects(occupied.run('fetch','https://example.com/ --out page.md'),/exists/i);
  assert.deepEqual(occupied.requests,[]);assert.deepEqual(occupied.approvals,[]);
  const instructions=fixture({});
  await assert.rejects(instructions.run('fetch','https://example.com/ --out AGENTS.md'),/instruction/i);
  assert.deepEqual(instructions.approvals,[]);
  const f=fixture({provider:'firecrawl',url:'https://example.com/',content:'# Heading\nLine\u001b',links:[],
    metadata:{title:key},screenshot_url:'https://another.example.com/screenshot'});
  await f.run('fetch','https://example.com/ --out page.md');
  assert.deepEqual(f.requests,[{path:'web/fetch',body:{url:'https://example.com/',format:'markdown',depth:0}}]);
  assert.match(f.approvals[0],/path and query/i);
  assert.equal(f.files.get('page.md'),'# Heading\nLine');
  assert.doesNotMatch(JSON.stringify(f.reports),/fixture-credential|another\.example/);
});

test('an encoded credential in page text is neither displayed nor saved',async()=>{
  const f=fixture({provider:'firecrawl',content:'reflected fixture%252Dcredential',links:[]});
  await assert.rejects(f.run('fetch','https://example.com/ --out page.md'),/credential/i);
  assert.deepEqual(f.reports,[]);
  assert.equal(f.files.size,0);
});

test('map refuses returned unsafe or credential-bearing URLs and never downloads the survivors',async()=>{
  const f=fixture({success:true,links:['http://localhost/',
    {url:'https://example.com/good',title:'Good'},{url:'https://example.com/fixture%2Dcredential'},
    {url:'https://example.com/bad?token=unexpected'},'https://example.com/good']});
  await f.run('map','https://example.com --limit 10 --out map.txt');
  assert.deepEqual(f.requests,[{path:'web/map',body:{url:'https://example.com/',limit:10,ignoreQueryParameters:true}}]);
  assert.equal(f.files.get('map.txt'),'https://example.com/good\n');
});

test('classify sends a single explicit text and only reports allowed prediction labels',async()=>{
  const f=fixture({model:'jina-embeddings-v5-text-small',data:[{index:0,prediction:'billing',score:0.92,
    predictions:[{label:'billing',score:0.92},{label:key,score:0.5},{label:'support',score:0.08}],text:'private-message'}],
    usage:{total_tokens:3}});
  await f.run('classify','--labels "billing, support" -- private-message');
  assert.deepEqual(f.requests,[{path:'classify',body:{model:'jina-embeddings-v5-text-small',input:['private-message'],labels:['billing','support']}}]);
  assert.deepEqual(f.reports[0].rows.map(row=>row.cells),[['billing','0.92'],['support','0.08']]);
  assert.doesNotMatch(JSON.stringify(f.reports),/private-message|fixture-credential/);
});

test('moderation returns a validated summary instead of user input, raw provider fields or stale output',async()=>{
  const payload={model:'omni-moderation-latest',results:[{flagged:true,categories:{harassment:true,'private-message':true},
    category_scores:{harassment:0.91},text:'private-message',metadata:key}]};
  const blocked=fixture(payload);
  await assert.rejects(blocked.run('moderate',`-- ${key}`),/credential/i);
  assert.deepEqual(blocked.approvals,[]);
  const stale=fixture(payload,{stale:true});
  await stale.run('moderate','--out results.json -- private-message');
  assert.equal(stale.files.size,0);assert.deepEqual(stale.reports,[]);
  const f=fixture(payload);
  await f.run('moderate','--out results.json -- private-message');
  assert.deepEqual(f.requests,[{path:'moderations',body:{model:'omni-moderation-latest',input:['private-message']}}]);
  assert.deepEqual(JSON.parse(f.files.get('results.json')!),{flagged:true,categories:{harassment:{flagged:true,score:0.91}}});
  assert.doesNotMatch(JSON.stringify(f.reports),/private-message|fixture-credential/);
});

test('Mistral moderation derives an overall result from categories when no flag is returned',async()=>{
  const f=fixture({model:'mistral-moderation-latest',results:[{categories:{pii:false,hate_and_discrimination:true},
    category_scores:{pii:0.01,hate_and_discrimination:0.99}}]});
  await f.run('moderate','--model mistral/mistral-moderation-latest --out results.json -- explicit text');
  assert.deepEqual(JSON.parse(f.files.get('results.json')!),{flagged:true,categories:{
    pii:{flagged:false,score:0.01},hate_and_discrimination:{flagged:true,score:0.99},
  }});
});
