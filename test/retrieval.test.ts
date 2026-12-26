import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import test from 'node:test';
import {mapCatalog,readConfig} from '../src/catalog.ts';
import {asRecord,GatewayError,requestOperation,type OperationOptions} from '../src/gateway.ts';
import type {Operation,OperationReport} from '../src/operations.ts';
import {retrievalActions,retrievalCommands,RetrievalStore} from '../src/retrieval.ts';

const model='fixture/embedding',ranker='fixture/rerank',alt='fixture/alternate',responsesOnly='fixture/responses-only';
const chats=['fixture/alpha','fixture/beta','fixture/gamma'];
const key='fixture-private-credential',docs=['How to bake sourdough','Export a quarterly invoice','Back up PostgreSQL'];
const config={...readConfig({OMNIROUTE_BASE_URL:'https://fixture.invalid/tenant/v1',OMNIROUTE_REQUIRE_TOOLS:'false'}),retrieval:true};
const catalog=mapCatalog({data:[
  {id:model,type:'embedding',supported_endpoints:['embeddings']},{id:alt,type:'embedding'},
  {id:ranker,type:'rerank',supported_endpoints:['rerank']},
  ...chats.map(id=>({id,type:'chat',input_modalities:['text'],supported_endpoints:['chat'],owned_by:'fixture'})),
  {id:responsesOnly,type:'chat',supported_endpoints:['responses']},
  {id:'combo/dynamic',type:'chat',supported_endpoints:['chat'],owned_by:'combo'},
]},config);
const embeddings=(...vectors:number[][])=>({object:'list',model,data:vectors.map((embedding,index)=>({object:'embedding',index,embedding})).reverse(),usage:{prompt_tokens:5,total_tokens:5}});
const chat=(id:string,content:string,finish_reason='stop')=>({object:'chat.completion',model:id,choices:[{index:0,message:{role:'assistant',content},finish_reason}],usage:{prompt_tokens:3,completion_tokens:3,total_tokens:6}});

type Transport=(path:string,options:OperationOptions)=>unknown;
function fixture(transport:Transport,settings:{store?:RetrievalStore;owner?:AbortController;enable?:boolean;tag?:string;branch?:number;file?:Buffer}={}){
  const store=settings.store??new RetrievalStore(),owner=settings.owner??new AbortController(),invocation=new AbortController();
  const approvals:{title:string;details:string}[]=[],reports:OperationReport[]=[],calls:{path:string;options:OperationOptions}[]=[],notices:string[]=[];
  const reads:{name:string;maxBytes?:number}[]=[];
  const prompts:string[]=[],selections:string[]=[],decisions:(boolean|(()=>boolean))[]=[];
  let credential=key,current=true,approved=false,liveCatalog=true;
  const sessionManager={branchNavigationRevision:settings.branch??0,getSessionId:()=>settings.tag??'fixture-session'};
  const credentials={generation:0};
  const op={
    ctx:{sessionManager,modelRegistry:{authStorage:{credentials}}},config:{...config,retrieval:settings.enable??true},catalog,
    sessionTag:settings.tag??'fixture-session-tag',retrieval:{store,lifetime:owner.signal},
    signal:AbortSignal.any([owner.signal,invocation.signal]),current:()=>current,
    catalogCurrent:()=>liveCatalog,hash:(value:string)=>createHash('sha256').update(credential+value).digest('hex'),
    hasSecret:(value:string)=>value.includes(key),
    confirm:async(title:string,details:string)=>{
      approvals.push({title,details});const answer=decisions.shift()??true;
      return approved=typeof answer==='function'?answer():answer;
    },
    input:async()=>prompts.shift(),choose:async()=>selections.shift(),
    read:async(name:string,maxBytes?:number)=>{reads.push({name,maxBytes});return settings.file??Buffer.alloc(0);},
    request:async(path:string,options:OperationOptions={})=>{
      if(options.method==='POST'){assert.ok(approved,'a billable request requires its own preceding approval');approved=false;}
      calls.push({path,options});return transport(path,options);
    },
    report:async(report:OperationReport)=>{reports.push(report);},
    notify:(text:string)=>{notices.push(text);},
  } as unknown as Operation;
  const run=(name:string,args='')=>retrievalCommands.find(entry=>entry.name===`memory ${name}`)!.run(op,args);
  const call=(name:string,input:Record<string,unknown>)=>retrievalActions.find(entry=>entry.name===`omniroute_${name}`)!.run({...op,fromTool:true,
    confirm:(title,description,requests)=>op.confirm(title,`${description}\nExact agent proposal (data only):\n${JSON.stringify(input,null,2)}`,requests),
  },input);
  const select=(collection=docs)=>{prompts.push(model,JSON.stringify(collection));};
  return {approvals,reports,calls,notices,reads,prompts,selections,decisions,run,call,select,op,store,owner,invocation,
    stale:()=>{current=false;},expireCatalog:()=>{liveCatalog=false;},
    rotate:()=>{credential='rotated-fixture-key';credentials.generation++;},
    branch:()=>{sessionManager.branchNavigationRevision++;},
  };
}

test('rejected inline document text points to a usable grouped command and never reaches the gateway',async()=>{
  const f=fixture(()=>assert.fail('a command argument is not approved input'));
  for(const name of ['index','reindex','search','forget']){
    await assert.rejects(f.run(name,'sensitive document'),error=>error instanceof GatewayError &&
      error.message.includes(`/omniroute memory ${name} `) && !error.message.includes('sensitive document'));
  }
  assert.deepEqual(f.calls,[]);
  assert.deepEqual(f.approvals,[]);
});
test('never sends retrieval data when disabled, denied, stale or not an exact catalog capability',async()=>{
  const disabled=fixture(()=>assert.fail('disabled request'),{enable:false});
  await assert.rejects(disabled.call('embed',{model,text:'hello'}),/disabled/i);
  const f=fixture(()=>assert.fail('unapproved request'));
  await assert.rejects(f.call('embed',{model:'embedding',text:'hello'}),/exact/i);
  await assert.rejects(f.call('rerank',{model,query:'hello',documents:docs}),/rerank/i);
  await assert.rejects(f.call('compare_models',{models:[chats[0],responsesOnly],prompt:'hello'}),/chat/i);
  await assert.rejects(f.call('compare_models',{models:[chats[0],'combo/dynamic'],prompt:'hello'}),/exact/i);
  assert.equal(f.approvals.length,0);
  f.decisions.push(false);
  await f.call('embed',{model,text:'hello'});
  f.expireCatalog();
  await assert.rejects(f.call('embed',{model,text:'hello'}),/catalog/i);
  assert.equal(f.approvals.length,1);
  assert.equal(f.calls.length,0);
});

test('embedding sends only the approved text and returns the actual finite coordinates',async()=>{
  const f=fixture(()=>embeddings([0.75,-0.5,1]));
  await f.call('embed',{model,text:'plain text'});
  assert.equal(f.calls[0]?.path,'embeddings');
  assert.deepEqual(f.calls[0]?.options.body,{model,input:['plain text'],encoding_format:'float'});
  assert.match(JSON.stringify(f.reports[0]),/0\.75,-0\.5,1/);
  assert.doesNotMatch(JSON.stringify(f.reports),/plain text|fixture-private-credential/);
});

test('semantic lookup uses cosine similarity over the approved document order and sends only the query',async()=>{
  const f=fixture((_path,options)=>{
    const input=asRecord(options.body)?.input;
    assert.ok(Array.isArray(input));
    return input.length===1?embeddings([20,0]):embeddings([100,200],[0.5,0],[0,-3]);
  });
  f.select();await f.run('index');
  await f.call('semantic_search',{query:'find billing',top_k:2});
  assert.deepEqual(f.calls.map(call=>asRecord(call.options.body)?.input),[docs,['find billing']]);
  assert.deepEqual(f.reports.at(-1)?.rows.map(row=>row.cells[0]),['Document 2','Document 1']);
  assert.match(JSON.stringify(f.reports.at(-1)),/untrusted/i);
  assert.match(JSON.stringify(f.reports.at(-1)),/quarterly invoice/);
  assert.doesNotMatch(JSON.stringify(f.reports[0]),/sourdough|PostgreSQL/);
  f.prompts.push('find billing');await f.run('search');
  assert.equal(f.reports.at(-1)?.rows[0].cells[0],'Document 2');
});

test('local collection search matches full literal documents with duplicate text and does not send the filter',async()=>{
  const f=fixture(()=>embeddings([0,1],[1,0],[1,1]));
  const doc='x'.repeat(720)+' NeedLe[123] exact';
  f.select([doc,'needle123',doc]);await f.run('index');
  f.reports.length=0;
  f.expireCatalog();
  let signal:AbortSignal|undefined;
  Object.assign(f.op,{interactive:true,safe:(s:string,max=160)=>s.slice(0,max)});
  Object.assign(f.op.ctx,{agent:{kind:'main'},mode:'tui',hasUI:true,ui:{
    custom(){},select:()=>assert.fail('private choices must not be mirrored'),
    async searchSelect(_title:string,source:any,options:any){
      signal=options.signal;
      const filter=async(query:string)=>(await source.search(query,undefined,new AbortController().signal)).items;
      assert.deepEqual((await filter('')).map((row:any)=>row.value),[0,1,2]);
      assert.deepEqual(await filter('missing'),[]);
      const matches=await filter('needle[123]');
      assert.deepEqual(matches.map((row:any)=>row.value),[0,2]);
      assert.notEqual(matches[0].label,matches[1].label);
      return matches[1].value;
    },
  }});
  let shown=false;
  f.op.report=async(report,options)=>{
    assert.equal(options?.private,true);assert.equal(options?.local,true);
    assert.equal(options?.signal?.aborted,false);
    assert.match(JSON.stringify(report),/Document 3/);assert.match(JSON.stringify(report),/NeedLe\[123\]/);
    assert.doesNotMatch(JSON.stringify(report),/needle123/);
    shown=true;
  };
  await f.run('search','local');
  assert.equal(shown,true);
  assert.equal(f.calls.length,1);assert.equal(f.approvals.length,1);assert.deepEqual(f.notices,[]);
  await f.run('forget');assert.ok(signal?.aborted);
});

test('local collection view is retired on expiry and never degrades to a remote query',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const f=fixture(()=>embeddings([1,0],[0,1],[1,1]));
  f.select();await f.run('index');
  f.reports.length=0;
  Object.assign(f.op,{interactive:true});
  Object.assign(f.op.ctx,{agent:{kind:'main'},mode:'tui',hasUI:true,ui:{
    custom(){},async searchSelect(_title:string,_source:unknown,options:any){
      t.mock.timers.tick(30*60_000);
      assert.ok(options.signal.aborted);
      return 0;
    },
  }});
  await f.run('search','local');
  assert.deepEqual(f.reports,[]);
  assert.equal(f.calls.length,1);
  await assert.rejects(f.run('search','local'),/no approved/i);
  assert.equal(f.approvals.length,1);
});

test('private collection filtering is not exposed over RPC, agent tools, or a terminal without a local picker',async()=>{
  for(const mode of ['rpc','tool','sub','missing']){
    const f=fixture(()=>embeddings([1,0],[0,1],[1,1]));
    f.select();await f.run('index');f.reports.length=0;
    Object.assign(f.op,{interactive:mode==='missing',fromTool:mode==='tool'});
    Object.assign(f.op.ctx,{mode:mode==='rpc'?'rpc':'tui',agent:{kind:mode==='sub'?'sub':'main'},hasUI:true,
      ui:{select:()=>assert.fail('private labels mirrored'),input:()=>assert.fail('query sent')}});
    await assert.rejects(f.run('search','local'),/local|main terminal/i);
    assert.deepEqual(f.reports,[]);assert.equal(f.calls.length,1);
  }
});

test('a collection can be selected before the first chat and stays available when OMP assigns its first wire ID',async()=>{
  const h=fixture(()=>h.calls.length===1?embeddings([0,1],[1,0],[1,1]):embeddings([1,0]));
  Object.assign(h.op,{sessionTag:undefined});
  h.select();await h.run('index');
  Object.assign(h.op,{sessionTag:'new-wire'});
  await h.call('semantic_search',{query:'billing'});
  assert.equal(h.reports.at(-1)?.rows[0].cells[0],'Document 2');
});
test('mismatched dimensions and incomplete embedding batches cannot produce a ranking or replace the last good index',async()=>{
  let phase=0;
  const f=fixture(()=>[embeddings([0,1],[1,0],[1,1]),embeddings([1,0,0]),embeddings([0,1],[1,0]),embeddings([1,0])][phase]);
  f.select();await f.run('index');
  phase=1;await assert.rejects(f.call('semantic_search',{query:'billing'}),/dimension/i);
  phase=2;f.selections.push('Re-embed current documents');
  await assert.rejects(f.run('reindex'),/incomplete|invalid/i);
  assert.equal(f.reports.length,1);
  phase=3;await f.call('semantic_search',{query:'billing'});
  assert.equal(f.reports.at(-1)?.rows[0].cells[0],'Document 2');
  f.decisions.push(false);await f.run('forget');
  await f.call('semantic_search',{query:'billing'});
  await f.run('forget');
  await assert.rejects(f.call('semantic_search',{query:'billing'}),/approved.*index/i);
});

test('index never crosses branch changes, key rotations, session tags or owner lifetimes',async()=>{
  for(const transition of ['branch','key','session','owner'] as const){
    const f=fixture(()=>embeddings([0,1],[1,0],[1,1]));
    f.select();await f.run('index');
    const other=transition==='session'?fixture(()=>assert.fail('cross-session request'),{store:f.store,owner:f.owner,tag:'other-tag'}):f;
    if(transition==='branch')f.branch();
    if(transition==='key')f.rotate();
    if(transition==='owner')f.owner.abort();
    await assert.rejects(other.call('semantic_search',{query:'billing'}),/approved.*index|changed/i);
    assert.equal(f.calls.length,1);
  }
});

test('credential-bearing inputs are blocked before review and late gateway responses are discarded',async()=>{
  const f=fixture(()=>assert.fail('secret request'));
  f.select([`Authorization: Bearer ${key}`]);
  await assert.rejects(f.run('index'),/credential/i);
  await assert.rejects(f.call('compare_models',{models:chats.slice(0,2),prompt:'-----BEGIN PRIVATE KEY-----'}),/credential/i);
  await assert.rejects(f.call('rerank',{model:ranker,documents:docs,query:'Bearer fake-token-for-this-test'}),/credential/i);
  await assert.rejects(f.call('embed',{model,text:'a document at /home/operator/private.txt'}),/path/i);
  assert.equal(f.approvals.length,0);
  const late=fixture(()=>{late.invocation.abort();return embeddings([0.25,1]);});
  await assert.rejects(late.call('embed',{model,text:'question'}),/changed|cancel/i);
  assert.equal(late.reports.length,0);
  const rotated=fixture(()=>embeddings([1,1]));
  rotated.decisions.push(()=>{rotated.stale();return true;});
  await assert.rejects(rotated.call('embed',{model,text:'question'}),/changed|cancel/i);
  assert.equal(rotated.calls.length,0);
});

test('rerank requires a complete set of distinct indices and never copies provider-supplied documents',async()=>{
  const rows=[{index:1,relevance_score:0.89,document:{text:key}},{index:2,relevance_score:0.04},{index:0,relevance_score:0.1}];
  const f=fixture((_path,{onServedModel})=>{
    onServedModel?.('rerank');
    return {results:rows,meta:{secret:key}};
  });
  await f.call('rerank',{model:ranker,query:'billing',documents:docs,top_k:2});
  assert.equal(f.calls[0]?.path,'rerank');
  assert.deepEqual(f.calls[0]?.options.body,{model:ranker,query:'billing',documents:docs,top_n:3,return_documents:false});
  assert.deepEqual(f.reports[0]?.rows.map(row=>row.cells[0]),['Document 2','Document 1']);
  assert.doesNotMatch(JSON.stringify(f.reports),/fixture-private-credential|sourdough|invoice|PostgreSQL/);
  for(const malformed of [rows.slice(0,2),[rows[0],rows[0],rows[2]],[...rows.slice(1),{index:1,relevance_score:Infinity}]]){
    const h=fixture(()=>({results:malformed}));
    await assert.rejects(h.call('rerank',{model:ranker,query:'billing',documents:docs}),/incomplete|invalid/i);
    assert.equal(h.reports.length,0);
  }
});

test('comparison shares the same disclosed prompt once per exact model and isolates failures without ranking',async()=>{
  const prompt='Write a short greeting';
  const f=fixture((_path,{body})=>{
    const id=asRecord(body)?.model;
    assert.ok(typeof id==='string');
    if(id===chats[1])throw new GatewayError(`upstream echoed ${key}`,'http',500);
    return chat(id,id===chats[0]?'Hello!':`Bearer ${key}`);
  });
  await f.call('compare_models',{models:chats,prompt});
  assert.deepEqual(f.calls.map(call=>call.path),['chat/completions','chat/completions','chat/completions']);
  assert.deepEqual(f.calls.map(call=>call.options.body),chats.map(id=>({model:id,messages:[{role:'user',content:prompt}],stream:false,max_completion_tokens:512})));
  assert.equal(f.approvals.length,3);
  for(const [i,approval] of f.approvals.entries()){
    assert.ok(approval.details.includes(chats[i]));assert.ok(approval.details.includes(prompt));
  }
  const report=JSON.stringify(f.reports);
  assert.match(report,/Hello!/);assert.match(report,/failed|unavailable/i);assert.match(report,/withheld/i);
  assert.doesNotMatch(report,/upstream echoed|fixture-private-credential|Write a short greeting/);
});

test('comparison reports a proven route rejection and continues to the next approved model',async()=>{
  const sent:string[]=[];
  const transport=(async (_input,init)=>{
    const {model:id}=JSON.parse(String(init?.body));
    sent.push(id);
    if(id===chats[0])return Response.json({error:{code:'model_not_supported',message:'PRIVATE upstream diagnostic'}},{status:400});
    return Response.json(chat(id,'Hello!'),{headers:{'x-omniroute-model':id}});
  }) as typeof fetch;
  const f=fixture((path,options)=>requestOperation(config,key,transport,path,options));
  await f.call('compare_models',{models:chats.slice(0,2),prompt:'hello'});
  assert.deepEqual(sent,chats.slice(0,2));
  assert.equal(f.approvals.length,2);
  assert.deepEqual(f.reports[0]?.rows,[
    {cells:[chats[0],'Model unavailable on this gateway route (model_not_supported)']},
    {cells:[chats[1],'Reply · gateway route matched'],details:['Hello!']},
  ]);
  assert.doesNotMatch(JSON.stringify(f.reports),/PRIVATE upstream diagnostic/);
});

test('comparison dispatch stops on a refusal or an ownership change, never retries a submitted model',async()=>{
  const f=fixture(()=>chat(chats[0],'ok'));
  f.decisions.push(true,false);
  await f.call('compare_models',{models:chats,prompt:'hello'});
  assert.equal(f.calls.length,1);
  const h=fixture(()=>{h.branch();return chat(chats[0],'must not publish');});
  await assert.rejects(h.call('compare_models',{models:chats,prompt:'hello'}),/changed|cancel/i);
  assert.equal(h.calls.length,1);
  assert.equal(h.reports.length,0);
});

test('an index revoked during query review prevents dispatch, and stale catalog metadata cannot block local forget',async()=>{
  const f=fixture(()=>embeddings([0,1],[1,0],[1,1]));
  f.select();await f.run('index');
  const sameOwnerDifferentKey=fixture(()=>assert.fail('wrong-key query'),{owner:f.owner,store:f.store});
  sameOwnerDifferentKey.rotate();
  let revocation:Promise<void>|undefined;
  f.decisions.push(()=>{
    revocation=assert.rejects(sameOwnerDifferentKey.call('semantic_search',{query:'billing'}),/approved.*index/i);
    return true;
  });
  await assert.rejects(f.call('semantic_search',{query:'billing'}),/changed|expired/i);
  assert.ok(revocation);await revocation;
  assert.equal(f.calls.length,1);
  f.select();await f.run('index');
  f.expireCatalog();
  await f.run('forget');
  assert.match(f.notices.at(-1)??'',/forgot/i);
  assert.equal(f.calls.length,2);
});

test('comparison never attributes a fallback or unsafe served identity to a requested model',async()=>{
  const f=fixture((_path,{body,onServedModel})=>{
    const id=asRecord(body)?.model;
    assert.ok(typeof id==='string');
    onServedModel?.(id===chats[0]?chats[1]:id===chats[1]?'':id);
    return chat(id.slice(id.indexOf('/')+1),id===chats[2]?'Verified route reply':'Unattributable reply');
  });
  await f.call('compare_models',{models:chats,prompt:'hello'});
  assert.equal(f.calls.length,3);
  assert.equal(f.reports[0]?.rows.filter(row=>row.cells[1].includes('withheld')).length,2);
  assert.match(JSON.stringify(f.reports),/gateway route matched/);
  assert.match(JSON.stringify(f.reports),/Verified route reply/);
  assert.doesNotMatch(JSON.stringify(f.reports),/Unattributable reply/);
});

test('a bare model header can show a compatible reply without claiming its provider was verified',async()=>{
  const f=fixture((_path,{body,onServedModel})=>{
    const id=asRecord(body)?.model;
    assert.ok(typeof id==='string');
    const bare=id.slice(id.indexOf('/')+1);
    onServedModel?.(bare);
    return chat(bare,'A reply from an unverified route.');
  });
  await f.call('compare_models',{models:chats.slice(0,2),prompt:'hello'});
  assert.match(JSON.stringify(f.reports),/A reply from an unverified route/);
  for(const row of f.reports[0]?.rows??[])assert.match(row.cells[1],/served identity unverified/);
});

test('health fetches only key-scoped metadata for an exact ID and projects allowlisted observations',async()=>{
  const f=fixture(()=>({data:[{id:chats[1],state:'ok',details:key},
    {id:chats[0],state:'cooling',retry_after:12,observed_at:'2026-12-17T00:00:00.000Z',error:key}]}));
  await f.call('health',{model:chats[0]});
  assert.equal(f.approvals.length,0);
  assert.equal(f.calls[0]?.path,'models/health');
  assert.equal(f.calls[0]?.options.method,'GET');
  assert.deepEqual(f.calls[0]?.options.query,{ids:chats[0]});
  assert.match(JSON.stringify(f.reports),/cooling/);
  assert.doesNotMatch(JSON.stringify(f.reports),/fixture\/beta|fixture-private-credential/);
  await assert.rejects(f.call('health',{model:'unknown'}),/exact/i);
  assert.equal(f.calls.length,1);
});

test('memory multimodal lists models and creates multimodal embeddings with consent',async()=>{
  const list=fixture(()=>({data:[{id:'jina-ai/jina-clip-v2',input_modalities:['text','image']}]}));
  await list.run('multimodal','models');
  assert.equal(list.calls[0]?.path,'multimodal-embeddings');
  assert.equal(list.calls[0]?.options.method,'GET');
  assert.deepEqual(list.reports[0]?.rows[0]?.cells,['jina-ai/jina-clip-v2','text, image']);

  const embed=fixture(()=>({data:[{index:0,embedding:[0.25,0.75]}]}));
  await embed.run('multimodal','embed jina-ai/jina-clip-v2 -- sample caption');
  assert.equal(embed.approvals.length,1);
  assert.equal(embed.calls[0]?.path,'multimodal-embeddings');
  assert.equal(embed.calls[0]?.options.method,'POST');
  assert.deepEqual(embed.calls[0]?.options.body,{
    model:'jina-ai/jina-clip-v2',
    input:[{type:'text',text:'sample caption'}],
    encoding_format:'float',
  });
  assert.deepEqual(embed.reports[0]?.rows[0]?.cells,['jina-ai/jina-clip-v2','1','2']);
});

test('memory multimodal sends canonical base64 image input and enforces 8 MiB per-inline-item cap',async()=>{
  const pngB64='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGM4EZDHAAAE8QGHteX2zwAAAABJRU5ErkJggg==';
  const pngBytes=Buffer.from(pngB64,'base64');
  const f=fixture(()=>({data:[{index:0,embedding:[0.1,0.9]}]}),{file:pngBytes});
  await f.run('multimodal','embed jina-ai/jina-clip-v2 --image sample.png -- sample caption');
  assert.deepEqual(f.reads,[{name:'sample.png',maxBytes:8*1024*1024}]);
  assert.equal(f.approvals.length,1);
  assert.deepEqual(f.calls[0]?.options.body,{
    model:'jina-ai/jina-clip-v2',
    input:[
      {type:'text',text:'sample caption'},
      {type:'image',source:{type:'base64',data:pngB64,media_type:'image/png'}},
    ],
    encoding_format:'float',
  });

  const oversized=fixture(()=>assert.fail('oversized multimodal image must not dispatch'),{file:Buffer.alloc(8*1024*1024+1)});
  await assert.rejects(oversized.run('multimodal','embed jina-ai/jina-clip-v2 --image big.png'),/8 MiB/i);
  assert.deepEqual(oversized.approvals,[]);
  assert.deepEqual(oversized.calls,[]);
});

test('retrieval blocks URL-encoded and multi-vendor secrets before approval without false-positiving normal queries',async()=>{
  const blockedInputs=[
    'leak %73%6b-1234567890abcdef1234',
    'double %2573%256b-1234567890abcdef1234',
    'query with api_key%3Dsecret123 inline',
    'temp key ASIA1234567890ABCDEF',
    'encoded %41%53%49%411234567890ABCDEF',
    'slack xoxp-1234567890-abcdef12345',
    'google AIzaSyA1234567890abcdef_GHIJKLMN1234567',
    'jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
  ];
  const denied=fixture(()=>assert.fail('credential-bearing retrieval input must not dispatch'));
  for(const sample of blockedInputs){
    await assert.rejects(denied.call('embed',{model,text:sample}),/credential/i,sample);
    await assert.rejects(denied.call('rerank',{model:ranker,query:sample,documents:docs}),/credential/i,sample);
    await assert.rejects(denied.run('multimodal',`embed jina-ai/jina-clip-v2 -- ${sample}`),/credential/i,sample);
  }
  await assert.rejects(denied.run('multimodal','embed jina-ai/%73%6b-1234567890abcdef -- hello'),/credential/i);
  assert.equal(denied.approvals.length,0);
  assert.equal(denied.calls.length,0);

  // Normal search/embedding prose with security terminology and percentages succeeds cleanly.
  const normal='API key rotation guide for Asia-Pacific services with 99.9% availability, password reset UX, and bearer token overview';
  const ok=fixture(()=>embeddings([0.6,0.8]));
  await ok.call('embed',{model,text:normal});
  assert.equal(ok.approvals.length,1);
  assert.equal(ok.calls.length,1);
});
