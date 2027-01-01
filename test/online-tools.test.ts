import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {GatewayError} from '../src/gateway.ts';
import {mapCatalog,readConfig} from '../src/catalog.ts';
import type {Model} from '@oh-my-pi/pi-ai';
import {onlineActions,onlineCommands} from '../src/online-tools.ts';
import {inspectionActions} from '../src/preflight.ts';
import {reserveOperationOutput,saveOperationFile} from '../src/operation-files.ts';
import type {Operation,OperationReport} from '../src/operations.ts';
import {containsCredentialText} from '../src/redaction.ts';

const key='fixture-credential';
function fixture(payload:unknown,options:{approve?:boolean;enabled?:boolean;occupied?:boolean;stale?:boolean;tool?:boolean}={}){
  const requests:{path:string;body:unknown}[]=[],approvals:string[]=[],reports:OperationReport[]=[],files=new Map<string,string>();
  let current=true;
  const model={provider:'omniroute',id:'fixture-model',kind:'chat',api:'openai-completions',baseUrl:'https://gateway.example/mounted/v1',contextWindow:80,maxTokens:20};
  const op={
    ctx:{model,models:{current:()=>model,list:()=>[]},getContextUsage:()=>({tokens:23,contextWindow:80}),getContextBreakdown:async()=>undefined,
      get sessionManager(){throw new Error('Session content must not be read');}},
    catalogCurrent:()=>true,
    requests:[],
    catalog:{models:[model],metadata:new Map([[model.id,{kind:'chat',pricingStatus:'unknown',raw:{context_length:100,max_input_tokens:80},
      limits:{contextLength:100,maxInputTokens:80,contextWindow:80,maxTokens:20}}]]),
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
      if(payload instanceof GatewayError)throw payload;
      return payload;
    },
    hasSecret:(value:string)=>value.includes(key),
    safe:(value:unknown,max=160)=>String(value??'').replace(/[\x00-\x1f\x7f-\x9f]/g,'').replaceAll(key,'[redacted]').slice(0,max),
    checkOutput:async()=>{if(options.occupied)throw new Error('Output file exists');},
    save:async(name:string,data:string)=>{assert.equal(current,true);assert.equal(files.has(name),false);files.set(name,data);},
    report:async(report:OperationReport)=>{assert.equal(current,true);reports.push(report);},
  } as unknown as Operation;
  const run=(command:string,args:string)=>onlineCommands.find(item=>item.name===command)!.run(op,args);
  const call=(action:string,input:Record<string,unknown>)=>(onlineActions.find(item=>item.name===`omniroute_${action}`)??
    inspectionActions.find(item=>item.name===`omniroute_${action}`))!.run(op,input);
  return {requests,approvals,reports,files,run,call,op};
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

test('counting uses the fitted input cap, never subtracts output from an input-only limit, and hides unknowns',async()=>{
  const tiers={context_window:128000,max_context_window:256000,context_length:256000,max_input_tokens:256000,max_output_tokens:12000};
  for(const [mode,window,fields,headroom,after] of [
    ['gateway',64000,tiers,63977,63977],['messages',256000,tiers,255977,250977],
    ['gateway',256000,{...tiers,max_input_tokens:60000},59977,59977],
    ['gateway',20000,{context_window:100000},19977,null],['messages',20000,{max_input_tokens:80000},19977,null],
    ['gateway',20000,{},null,null],
  ] as const){
    const h=fixture({input_tokens:23}),id='fixture-model';
    const catalog=mapCatalog({data:[{id,...fields}]},readConfig({OMNIROUTE_BASE_URL:h.op.config.baseUrl}));
    const selected={...catalog.models[0],provider:'omniroute',baseUrl:h.op.config.baseUrl,contextWindow:window,maxTokens:5000};
    Object.assign(h.op,{catalog});
    Object.assign(h.op.ctx.models,{current:()=>selected});
    await h.run('context count',`${mode} --out count.json -- supplied text`);
    const report=JSON.parse(h.files.get('count.json')!);
    assert.equal(report.inputHeadroom,headroom);
    assert.equal(report.afterReserve,after);
    assert.doesNotMatch(h.files.get('count.json')!,/supplied text/);
  }
});

test('counting honors an exact-ID context_length override for output reserve without treating context_window as total',async()=>{
  for(const [fields,overrides,window,headroom,after] of [
    [{max_input_tokens:80000},{context_length:100000},80000,79977,79977],
    [{context_length:256000,max_input_tokens:256000},{context_length:64000},64000,63977,58977],
    [{context_window:100000},{},100000,99977,null],
  ] as const){
    const h=fixture({input_tokens:23}),id='fixture-model';
    const catalog=mapCatalog({data:[{id,...fields}]},readConfig({OMNIROUTE_BASE_URL:h.op.config.baseUrl}),
      Object.keys(overrides).length?{[id]:overrides}:undefined,{trustedOverrides:true,fresh:true});
    const selected={...catalog.models[0],provider:'omniroute',baseUrl:h.op.config.baseUrl,contextWindow:window,maxTokens:5000};
    Object.assign(h.op,{catalog});
    Object.assign(h.op.ctx.models,{current:()=>selected});
    await h.run('context count','gateway --out count.json -- supplied text');
    const report=JSON.parse(h.files.get('count.json')!);
    assert.equal(report.inputHeadroom,headroom);
    assert.equal(report.afterReserve,after);
  }
});

test('a model switch during token-count approval cancels the upload',async()=>{
  const h=fixture({input_tokens:23}),approve=h.op.confirm;
  h.op.confirm=async(...args)=>{
    const approved=await approve(...args);
    Object.assign(h.op.ctx.models,{current:()=>undefined});
    return approved;
  };
  await h.run('context count','gateway --reserve 0 -- supplied text');
  assert.equal(h.approvals.length,1);
  assert.deepEqual(h.requests,[]);assert.deepEqual(h.reports,[]);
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
  if(process.versions.bun){
    await f.run('context count','-- sample');
    assert.equal(f.reports.length,1);
    assert.equal(f.reports[0].rows[0].cells[1],'OMP estimate');
    f.reports.length=0;
  }else{
    await assert.rejects(f.run('context count','-- sample'),/local tokenizer.*not sent/i);
  }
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
  assert.deepEqual(f.requests,[{path:'web/fetch',body:{url:'https://example.com/',format:'markdown',depth:0,include_metadata:true}}]);
  assert.match(f.approvals[0],/path and query/i);
  assert.equal(f.files.get('page.md'),'# Heading\nLine');
  assert.doesNotMatch(JSON.stringify(f.reports),/fixture-credential|another\.example|gateway truncated/i);
});

test('fetch discloses automatic routing or the selected provider and requests one page',async()=>{
  for(const [flags,provider] of [
    ['',undefined],
    ['--provider deepseek-search --format markdown','deepseek-search'],
    ['--format markdown --provider jina-reader','jina-reader'],
  ] as const){
    const routed=provider??'firecrawl';
    const f=fixture({provider:routed,content:'# Article',links:[],metadata:{title:'unused-title'}});
    await f.run('online fetch',`https://example.com/page?chapter=1#local ${flags}`);
    assert.deepEqual(f.requests,[{path:'web/fetch',body:{url:'https://example.com/page?chapter=1',
      format:'markdown',depth:0,include_metadata:true,...(provider?{provider}:{})}}]);
    assert.match(f.approvals[0],provider?new RegExp(provider):/automatic|gateway chooses|its web-fetch provider/i);
    assert.match(f.approvals[0],/markdown/i);
    assert.match(f.approvals[0],/https:\/\/example\.com\/page\?chapter=1/);
    assert.deepEqual(f.reports[0].rows[0].cells,[routed,'# Article']);
    assert.doesNotMatch(JSON.stringify(f.reports),/unused-title/);
    assert.equal(f.files.size,0);
  }
});

test('HTML fetch rejects .html before dispatch and publishes untrusted source as .txt',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'omniroute-html-fetch-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const html='<article>Article text\r\nLine</article>';
  const f=fixture({provider:'firecrawl',content:html+'\u0007\u202e',links:[],metadata:{title:'unused-title'}});
  f.op.checkOutput=async name=>{
    const reservation=await reserveOperationOutput(directory,name);
    t.after(reservation.release);
    f.op.save=(name,data)=>saveOperationFile(directory,name,data,f.op.current,reservation);
  };
  await assert.rejects(f.run('online fetch','https://example.com/ --format html --out page.html'),
    {message:'Use a credential-free output filename with the expected extension.'});
  assert.deepEqual(f.approvals,[]);
  assert.deepEqual(f.requests,[]);
  await f.run('online fetch','https://example.com/ --format html --out page.txt');
  assert.deepEqual(f.requests,[{path:'web/fetch',body:{url:'https://example.com/',format:'html',depth:0,include_metadata:true}}]);
  assert.match(f.approvals[0],/html/i);
  assert.match(f.approvals[0],/untrusted|unsafe|active/i);
  assert.ok(f.approvals[0].includes('page.txt'));
  assert.equal(await readFile(join(directory,'page.txt'),'utf8'),'<article>Article text\nLine</article>');
  const report=JSON.stringify(f.reports);
  assert.match(report,/Article text/);
  assert.doesNotMatch(report,/\\u0007|\u202e|unused-title/);
  assert.match(f.reports[0].notes!.join(' '),/untrusted HTML|active content|do not .*render/i);
});

test('other fetch output extensions reach approval with the real publisher policy',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'omniroute-fetch-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  for(const [format,name] of [
    ['markdown','page.md'],['markdown','page.txt'],['links','links.txt'],
    ['screenshot','shot.png'],['screenshot','shot.jpg'],['screenshot','shot.jpeg'],['screenshot','shot.webp'],
  ]){
    const f=fixture({},{approve:false});
    f.op.checkOutput=async name=>{
      const reservation=await reserveOperationOutput(directory,name);
      reservation.release();
    };
    await f.run('online fetch',`https://example.com/ --format ${format} --out ${name}`);
    assert.ok(f.approvals[0]?.includes(name),`${format} ${name}`);
    assert.deepEqual(f.requests,[]);
  }
});

test('links fetch publishes only distinct validated public URLs without visiting them',async()=>{
  const f=fixture({provider:'firecrawl',content:'ignored-page-content',links:[
    'https://example.com/one#anchor','http://localhost/','javascript:void(0)',
    'https://example.com/fixture%2Dcredential','https://example.com/hidden?token=private',
    'https://example.com/one','https://www.example.org/two',
  ],metadata:{title:'unused-title'}});
  await f.run('online fetch','https://example.com/ --format links --out links.txt');
  assert.deepEqual(f.requests,[{path:'web/fetch',body:{url:'https://example.com/',format:'links',depth:0,include_metadata:true}}]);
  assert.match(f.approvals[0],/links/i);
  assert.equal(f.files.get('links.txt'),'https://example.com/one\nhttps://www.example.org/two\n');
  const report=JSON.stringify(f.reports);
  assert.match(report,/example\.com\/one/);
  assert.match(report,/example\.org\/two/);
  assert.doesNotMatch(report,/anchor|localhost|javascript:|fixture%2Dcredential|token=private|ignored-page-content|unused-title/);
});

test('links fetch does not create a file when no returned links are usable',async()=>{
  const f=fixture({provider:'firecrawl',content:'',links:['http://localhost/'],metadata:null});
  await f.run('online fetch','https://example.com/ --format links --out links.txt');
  assert.equal(f.requests.length,1);
  assert.equal(f.files.size,0);
  assert.match(JSON.stringify(f.reports),/no usable|0 usable/i);
});

test('invalid fetch options are refused before approval or dispatch',async()=>{
  for(const [flags,reason] of [
    ['--format pdf',/format|usage/i],
    ['--provider path/provider',/provider|usage/i],
    ['--provider '+key,/provider|credential/i],
    ['--provider "has spaces"',/provider|usage/i],
    ['--provider '+'a'.repeat(129),/provider|usage/i],
    ['--provider firecrawl --provider jina-reader',/usage|duplicate/i],
    ['--format markdown --format links',/usage|duplicate/i],
    ['--out a.md --out b.md',/usage|duplicate/i],
    ['--provider deepseek-search --format html',/deepseek|markdown/i],
    ['--provider deepseek-search --format links',/deepseek|markdown/i],
    ['--format html --out page.md',/extension|filename/i],
    ['--format links --out links.html',/extension|filename/i],
  ] as const){
    const f=fixture({provider:'firecrawl',content:'Article',links:[],metadata:{}});
    await assert.rejects(f.run('online fetch',`https://example.com/ ${flags}`),reason,flags);
    assert.deepEqual(f.approvals,[],flags);
    assert.deepEqual(f.requests,[],flags);
    assert.equal(f.files.size,0,flags);
  }
});

test('fetch withholds malformed responses and credential-bearing HTML from preview and export',async()=>{
  for(const [flags,payload,reason] of [
    ['--format html --out page.txt',{provider:'firecrawl',content:42,links:[],metadata:{}},/invalid|content/i],
    ['--format html --out page.txt',{provider:'firecrawl',format:'markdown',content:'# Article',links:[],metadata:{}},/format|html|invalid/i],
    ['--format html --out page.txt',{provider:'deepseek-search',content:'# Article',links:[],metadata:{}},/format|html|invalid/i],
    ['--format html --out page.txt',{provider:'firecrawl',content:'<p>fixture%252Dcredential</p>',links:[],metadata:{}},/credential/i],
    ['--format links --out links.txt',{provider:'firecrawl',content:'',links:'https://example.com/one',metadata:{}},/invalid|links/i],
    ['--format links --out links.txt',{error:{message:'private-error'},links:['https://example.com/one']},/invalid|response/i],
  ] as const){
    const f=fixture(payload);
    await assert.rejects(f.run('online fetch',`https://example.com/ ${flags}`),(error:unknown)=>{
      assert.ok(error instanceof Error);
      assert.match(error.message,reason);
      assert.doesNotMatch(error.message,/fixture(?:-|%252D)credential|private-error/);
      return true;
    });
    assert.equal(f.requests.length,1);
    assert.deepEqual(f.reports,[]);
    assert.equal(f.files.size,0);
  }
});

test('denied fetch neither requests nor publishes the reviewed export',async()=>{
  const f=fixture({provider:'firecrawl',content:'<p>Article</p>',links:[],metadata:{}},{approve:false});
  await f.run('online fetch','https://example.com/ --provider firecrawl --format html --out page.txt');
  assert.equal(f.approvals.length,1);
  assert.deepEqual(f.requests,[]);
  assert.deepEqual(f.reports,[]);
  assert.equal(f.files.size,0);
});

test('gateway-clipped HTML is identified as incomplete and its preview stays bounded',async()=>{
  const content='<article>Article '+'x'.repeat(5000)+' hidden-tail</article>';
  const f=fixture({provider:'firecrawl',content,links:[],metadata:{truncated:true,title:'unused-title'}});
  await f.run('online fetch','https://example.com/ --format html --out page.txt');
  assert.equal(f.files.get('page.txt'),content);
  assert.match(f.reports[0].notes!.join(' '),/gateway truncated.*incomplete/i);
  assert.doesNotMatch(JSON.stringify(f.reports),/hidden-tail|unused-title/);
});
test('gateway-clipped Markdown is marked incomplete in command and native tool reports',async()=>{
  const content='x'.repeat(100_000);
  for(const tool of [false,true]){
    const f=fixture({provider:'deepseek-search',url:'https://external.example.org/hidden',content,links:[],
      metadata:{title:'private-title',description:null,truncated:true},screenshot_url:null},{tool});
    if(tool)await f.call('fetch',{url:'https://example.com/',output:'page.md'});
    else await f.run('online fetch','https://example.com/ --out page.md');
    assert.deepEqual(f.requests,[{path:'web/fetch',body:{url:'https://example.com/',format:'markdown',depth:0,include_metadata:true}}]);
    assert.equal(f.files.get('page.md'),content);
    assert.match(f.reports[0].notes!.join(' '),/gateway truncated the page content/i);
    assert.doesNotMatch(JSON.stringify(f.reports),/private-title|external\.example\.org/);
  }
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

test('segmentation sends only the reviewed explicit text and shows chunk lengths, not text',async()=>{
  const f=fixture({num_tokens:3,tokenizer:'cl100k_base',chunks:['private','text']});
  await f.run('online segment','--length 500 -- private text');
  assert.deepEqual(f.requests,[{path:'segment',body:{content:'private text',return_chunks:true,max_chunk_length:500}}]);
  assert.equal(f.approvals.length,1);
  assert.match(f.approvals[0],/12 bytes.*gateway\.example.*500 characters/);
  assert.doesNotMatch(f.approvals[0],/private text/);
  assert.deepEqual(f.reports[0].rows.map(row=>row.cells),[
    ['Tokens','3'],['Tokenizer','cl100k_base'],['Chunks','2'],['Chunk 1','7 characters'],['Chunk 2','4 characters'],
  ]);
  assert.doesNotMatch(JSON.stringify(f.reports),/private/);
  assert.equal(f.files.size,0);
});

test('segmentation without a length requests only a token count',async()=>{
  const f=fixture({num_tokens:2});
  await f.run('online segment','-- hello');
  assert.deepEqual(f.requests,[{path:'segment',body:{content:'hello'}}]);
  assert.deepEqual(f.reports[0].rows.map(row=>row.cells),[['Tokens','2']]);
});

test('segmentation exports only projected JSON and sanitizes the tokenizer before saving',async()=>{
  const f=fixture({num_tokens:3,tokenizer:`cl\u0007_${key}`,chunks:['private','text'],tokens:['raw-token'],usage:{owner:'raw-owner'}});
  await f.run('online segment','--length 500 --out segments.json -- private text');
  const exported=f.files.get('segments.json')!;
  assert.equal(exported.endsWith('\n'),true);
  assert.deepEqual(JSON.parse(exported),{tokens:3,tokenizer:'cl_[redacted]',chunks:['private','text']});
  assert.match(f.approvals[0],/chunk text.*segments\.json/);
  assert.doesNotMatch(JSON.stringify(f.reports),/private|raw-token|raw-owner|fixture-credential/);
  const count=fixture({num_tokens:0,chunks:['unexpected-chunk'],tokenizer:{label:'raw-owner'}});
  await count.run('online segment','--out tokens.json -- hello');
  assert.deepEqual(JSON.parse(count.files.get('tokens.json')!),{tokens:0,tokenizer:null,chunks:null});
});

test('segmentation never exposes source or chunk text through an echoed tokenizer label',async()=>{
  for(const tokenizer of ['private-source','private-chunk']){
    const f=fixture({num_tokens:1,tokenizer,chunks:['private-chunk']});
    await f.run('online segment','--length 500 --out segments.json -- private-source');
    assert.doesNotMatch(JSON.stringify(f.reports),/private-source|private-chunk/);
    assert.deepEqual(JSON.parse(f.files.get('segments.json')!),{tokens:1,tokenizer:null,chunks:['private-chunk']});
  }
});

test('segmentation can report and export bounded chunks without a token count',async()=>{
  const chunks=Array.from({length:51},()=> 'x');
  const f=fixture({chunks});
  await f.run('online segment',`--length 100 --out chunks.json -- ${'x'.repeat(51)}`);
  assert.deepEqual(f.reports[0].rows[0].cells,['Chunks','51']);
  assert.deepEqual(f.reports[0].rows.at(-1)?.cells,['Chunk 50','1 characters']);
  assert.ok(f.reports[0].notes?.includes('First 50 chunks shown.'));
  assert.deepEqual(JSON.parse(f.files.get('chunks.json')!),{tokens:null,tokenizer:null,chunks});
});

test('segmentation rejects invalid lengths, unsafe inputs and unusable output paths before approval',async()=>{
  const f=fixture({});
  const cases:[string,RegExp][]=[
    ...['50','10001','x','500.5'].map(value=>[`--length ${value} -- hello`,/integer from 100 to 10000/] as [string,RegExp]),
    [`-- ${key}`,/credentials/],['-- hello\u0007',/control codes/],['-- \t',/non-empty/],
    [`-- ${'é'.repeat(32769)}`,/64 KiB/],['--out result.txt -- hello',/expected extension/],
  ];
  for(const [args,error] of cases)await assert.rejects(f.run('online segment',args),error,JSON.stringify(args.slice(0,40)));
  assert.deepEqual(f.approvals,[]);assert.deepEqual(f.requests,[]);
  const occupied=fixture({},{occupied:true});
  await assert.rejects(occupied.run('online segment','--out result.json -- hello'),/exists/);
  assert.deepEqual(occupied.approvals,[]);assert.deepEqual(occupied.requests,[]);
});

test('segmentation never submits after approval is declined or publishes a stale result',async()=>{
  const denied=fixture({num_tokens:2},{approve:false});
  await denied.run('online segment','--out result.json -- hello');
  assert.equal(denied.approvals.length,1);assert.deepEqual(denied.requests,[]);
  assert.deepEqual(denied.reports,[]);assert.equal(denied.files.size,0);
  const stale=fixture({num_tokens:2},{stale:true});
  await stale.run('online segment','--out result.json -- hello');
  assert.equal(stale.requests.length,1);assert.deepEqual(stale.reports,[]);assert.equal(stale.files.size,0);
});

test('segmentation rejects malformed or implausible results without a report or file',async()=>{
  const cases:[unknown,string,RegExp][]=[
    [{error:'private upstream',num_tokens:1},'',/invalid segmentation result/],
    [{},'',/no token count or chunks/],
    [{num_tokens:'3'},'',/no token count or chunks/],
    [{num_tokens:1,chunks:'x'},'--length 500',/did not return text chunks/],
    [{chunks:[42]},'--length 500',/did not return text chunks/],
    [{chunks:Array.from({length:5001},()=> '')},'--length 500',/did not return text chunks/],
    [{chunks:['x'.repeat(1100)]},'--length 500',/implausible chunk set/],
  ];
  for(const [payload,flags,message] of cases){
    const f=fixture(payload);
    await assert.rejects(f.run('online segment',`--out result.json ${flags} -- hello`),message);
    assert.equal(f.requests.length,1);assert.deepEqual(f.reports,[]);assert.equal(f.files.size,0);
  }
});

test('segmentation maps gateway refusals without exposing provider text or retrying',async()=>{
  const upstream='private upstream';
  const budget=new GatewayError('OmniRoute budget exhausted','http',429,'budget_exceeded');
  const unavailable=new GatewayError('OmniRoute request failed (HTTP 503)','http',503);
  const timeout=new GatewayError('OmniRoute request timed out','timeout');
  const cases:[GatewayError,RegExp][]=[
    [new GatewayError(upstream,'http',400),/prompt-injection guard/],
    [new GatewayError(upstream,'http',401),/HTTP 401.*session API key/],
    [new GatewayError(upstream,'http',403),/HTTP 403.*Jina segmenter route/],
    [new GatewayError(upstream,'http',429),/rate limited or over budget/],
    [budget,/OmniRoute budget exhausted/], [unavailable,/HTTP 503/], [timeout,/timed out/],
  ];
  for(const [error,message] of cases){
    const f=fixture(error);
    await assert.rejects(f.run('online segment','-- hello'),(err:Error)=>{
      assert.match(err.message,message);
      assert.doesNotMatch(err.message,/private upstream/);
      return true;
    });
    assert.equal(f.requests.length,1);assert.deepEqual(f.reports,[]);
  }
});

test('native segmentation requires online opt-in and rejects a chunk length without chunking',async()=>{
  const off=fixture({num_tokens:3},{tool:true,enabled:false});
  await assert.rejects(off.run('online segment','-- hello'),/OMNIROUTE_ONLINE_TOOLS/);
  await assert.rejects(off.call('segment',{text:'hello'}),/OMNIROUTE_ONLINE_TOOLS/);
  assert.deepEqual(off.approvals,[]);assert.deepEqual(off.requests,[]);
  const invalid=fixture({chunks:[]},{tool:true});
  await assert.rejects(invalid.call('segment',{text:'x',max_chunk_length:300}),/max_chunk_length requires return_chunks/);
  assert.deepEqual(invalid.approvals,[]);assert.deepEqual(invalid.requests,[]);
  const f=fixture({chunks:['Explicit','only']},{tool:true});
  await f.call('segment',{text:'Explicit only',return_chunks:true,max_chunk_length:300});
  assert.deepEqual(f.requests,[{path:'segment',body:{content:'Explicit only',return_chunks:true,max_chunk_length:300}}]);
  assert.doesNotMatch(JSON.stringify(f.reports),/Explicit only|"Explicit"|"only"/);
  const defaultLength=fixture({chunks:['hello']},{tool:true});
  await defaultLength.call('segment',{text:'hello',return_chunks:true});
  assert.deepEqual(defaultLength.requests,[{path:'segment',body:{content:'hello',return_chunks:true,max_chunk_length:1000}}]);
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

function capacityFixture(window:number,ceiling?:number,verifiedMaximum?:number){
  const h=fixture(undefined,{enabled:false});
  const config=readConfig({OMNIROUTE_BASE_URL:'https://gateway.example/mounted/v1'});
  const id='fixture/active',other='fixture/alternate';
  const catalog=mapCatalog({data:[{id,context_length:128000,max_input_tokens:ceiling,max_output_tokens:12000,
    pricing:{input:1,output:2,long_context:{threshold:80000,inclusive:true,input:4,output:8}}},
    {id:other,context_length:96000,max_output_tokens:10000}]},config,
    verifiedMaximum?{[id]:{max_context_window:verifiedMaximum}}:{},{fresh:true,trustedOverrides:true});
  const models=catalog.models.map(model=>({...model,provider:'omniroute',baseUrl:config.baseUrl,contextWindow:model.id===id?window:96000} as Model));
  let selected=models[0];
  const breakdown=()=>({model:selected,usedTokens:80000,contextWindow:window,categories:[],freeTokens:0,
    autoCompactBufferTokens:4000,thresholdTokens:window-4000,snapcompact:{savedTokens:150}});
  const ctx={models:{list:()=>models,current:()=>selected},getContextUsage:()=>({tokens:80000,contextWindow:window}),
    getContextBreakdown:async()=>breakdown(),modelRegistry:{isSelectorSuppressed:()=>false}};
  Object.assign(h.op,{ctx,config,catalog,requests:[{requestedModel:id,contextWindow:72000}]});
  return {...h,id,other,ctx,switchModel(){selected=models[1];},breakdown};
}

test('local preflight distinguishes standard, extended, verified and observed windows from the pricing breakpoint',async()=>{
  for(const {window,ceiling,maximum,usable,overflow} of [
    {window:64000,ceiling:undefined,usable:'64000',overflow:true},
    {window:128000,ceiling:undefined,usable:'128000',overflow:false},
    {window:256000,ceiling:undefined,maximum:256000,usable:'256000',overflow:false},
    {window:256000,ceiling:undefined,usable:'128000',overflow:false},
    {window:128000,ceiling:60000,usable:'60000',overflow:true},
  ]){
    const h=capacityFixture(window,ceiling,maximum);
    await h.call('preflight',{outputTokens:12001});
    const report=h.reports[0];
    const facts=Object.fromEntries(report.rows.map(row=>row.cells));
    assert.equal(facts['OMP active window'],String(window));
    assert.equal(facts['Usable input window'],usable);
    assert.equal(facts['Gateway declared context length'],'128000');
    assert.equal(facts['Last routed window'],'72000');
    assert.equal(facts['Next input · uncached'],'$0.32');
    assert.match(JSON.stringify(report),/output cap/);
    assert.match(JSON.stringify(report),/Estimated local compaction savings/);
    assert.equal(report.notes?.some(note=>note.includes('exceeds the usable input window')),overflow);
    assert.deepEqual(h.approvals,[]);assert.deepEqual(h.requests,[]);
  }
});

test('cautious estimates warn at compaction, input and pricing boundaries without changing ordinary estimates',async()=>{
  const h=capacityFixture(81000);
  Object.assign(h.op,{activity:{calibration:()=>({latest:{estimate:75000,reported:81000},factor:1.08})}});
  h.ctx.getContextBreakdown=async()=>({...h.breakdown(),usedTokens:75000});
  await h.call('preflight',{outputTokens:1000});
  const report=h.reports[0],facts=Object.fromEntries(report.rows.map(row=>row.cells));
  assert.equal(facts['Cautious input estimate'],'81000');
  assert.equal(facts['Input + proposed output'],'$0.077');
  assert.equal(facts['Cautious input + proposed output'],'$0.332');
  assert.match(report.notes!.join(' '),/long-context pricing/i);
  assert.match(report.notes!.join(' '),/compaction threshold/i);
  assert.match(report.notes!.join(' '),/usable input window/i);
  await h.run('context local',h.other);
  assert.doesNotMatch(JSON.stringify(h.reports[1]),/Cautious input/);
});

test('a projected destination tier change during review cancels the remote count before upload',async()=>{
  const h=fixture({input_tokens:23});
  const id='relay/other',config=readConfig({OMNIROUTE_BASE_URL:h.op.config.baseUrl});
  const catalog=mapCatalog({data:[{id,context_window:8000,max_context_window:64000,context_length:64000}]},config);
  const target={...catalog.models[0],provider:'omniroute',baseUrl:config.baseUrl};
  Object.assign(h.op,{catalog,confirm:async()=>{target.contextWindow=64000;return true;}});
  Object.assign(h.op.ctx,{modelRegistry:{isSelectorSuppressed:()=>false}});
  Object.assign(h.op.ctx.models,{list:()=>[target]});
  await h.run('context count',`gateway --model ${id} -- test`);
  assert.deepEqual(h.requests,[]);assert.deepEqual(h.reports,[]);
});

test('preflight warns when the proposed output no longer fits the last real combo route, not a replay or the next route',async()=>{
  const h=capacityFixture(128000);
  const config=h.op.config;
  const combo=mapCatalog({data:[{id:h.id,owned_by:'combo',context_length:128000,max_input_tokens:100000,max_output_tokens:12000}]},config,{});
  Object.assign(h.op,{catalog:combo,requests:[
    {requestedModel:h.id,contextWindow:128000,idempotentReplay:true},
    {requestedModel:h.id,contextWindow:64000,cacheSyntheticLatency:true},
    {requestedModel:h.id,contextWindow:85000},
  ]});
  for(const outputTokens of [5000,5001]){
    await h.call('preflight',{outputTokens});
    const report=h.reports.at(-1)!;
    const facts=Object.fromEntries(report.rows.map(row=>row.cells));
    assert.equal(facts['Last routed window'],'85000');
    assert.equal(facts['Usable input window'],'100000');
    assert.equal(facts['USD projection'],'variable');
    assert.equal(report.notes!.some(note=>/output.*last routed window/i.test(note)),outputTokens>5000);
  }
  assert.deepEqual(h.requests,[]);assert.deepEqual(h.approvals,[]);
});

test('cached model filters distinguish standard, extended and effective input from prices, output and routed history',async()=>{
  const h=capacityFixture(32000),{config}=h.op;
  const data=[{id:h.id,context_window:64000,max_context_window:128000,context_length:128000,max_input_tokens:128000,max_output_tokens:12000,
    pricing:{input:1,output:2,long_context:{threshold:80000,inclusive:true,input:4,output:8}}},
    {id:'auto/fixture',owned_by:'auto',context_window:64000,max_context_window:256000,context_length:256000,max_input_tokens:96000},
    {id:'fixture/unknown'}];
  Object.assign(h.op,{catalog:mapCatalog({data},config),requests:[{requestedModel:'auto/fixture',contextWindow:500000}]});
  const cells=async(input:Record<string,unknown>)=>{
    await h.call('models',{kind:'chat',...input});
    return h.reports.at(-1)!.rows.map(({cells})=>[cells[0],cells[3]]);
  };
  assert.deepEqual(await cells({minContext:1}),[[h.id,'64000'],['auto/fixture','64000']]);
  assert.deepEqual(await cells({contextMode:'extended',minContext:96000}),[[h.id,'128000'],['auto/fixture','96000']]);
  assert.deepEqual(h.reports.at(-1)!.rows[0].cells.slice(4,6),['1 / 2 (tiered)','12000']);
  assert.deepEqual(await cells({contextMode:'effective',minContext:32000}),[[h.id,'32000']]);
  assert.deepEqual(await cells({contextMode:'effective',minContext:32001}),[]);
  assert.deepEqual(await cells({query:'auto/',contextMode:'effective'}),[['auto/fixture','unknown']]);
  await assert.rejects(h.call('models',{source:'gateway',contextMode:'standard'}),/not available.*gateway catalog/);
  Object.assign(h.op,{catalogCurrent:()=>false});
  await assert.rejects(h.call('models',{kind:'chat',contextMode:'effective'}),/catalog changed while reading models/i);
  const before=h.reports.length;
  Object.assign(h.op,{current:()=>false});
  await h.call('models',{kind:'chat',contextMode:'effective'});
  assert.equal(h.reports.length,before);
  assert.deepEqual(h.requests,[]);assert.deepEqual(h.approvals,[]);
});

test('preflight marks an inactive exact model as a projection and drops a result after the active model changes',async()=>{
  const h=capacityFixture(64000);
  await h.run('context local',h.other);
  const rows=Object.fromEntries(h.reports[0].rows.map(row=>row.cells));
  assert.equal(rows['OMP projected window'],'96000');
  assert.equal(rows['OMP active window'],undefined);
  assert.match(JSON.stringify(h.reports),/tokenization may differ/);
  const stale=capacityFixture(64000);
  stale.ctx.getContextBreakdown=async()=>{
    const old=stale.breakdown();stale.switchModel();return old;
  };
  await stale.run('context local',stale.id);
  assert.deepEqual(stale.reports,[]);
  assert.deepEqual(stale.requests,[]);
});
test('preflight does not treat an OMP fallback or a replayed route limit as verified capacity',async()=>{
  const h=capacityFixture(64000);
  const original=h.op.catalog.metadata.get(h.id)!;
  h.op.catalog.metadata.set(h.id,{...original,raw:{id:h.id},limits:{contextWindow:8192,maxTokens:2048}});
  Object.assign(h.op,{requests:[{requestedModel:h.id,contextWindow:8000,cacheHit:true}]});
  await h.run('context local',h.id);
  const facts=Object.fromEntries(h.reports[0].rows.map(row=>row.cells));
  assert.equal(facts['OMP active window'],'64000');
  assert.match(facts['Mapped input window'],/fallback; not verified/);
  assert.equal(facts['Usable input window'],undefined);
  assert.equal(facts['Last routed window'],undefined);
  assert.match(JSON.stringify(h.reports),/Effective input capacity is unknown/);
  assert.deepEqual(h.requests,[]);
});

test('a malformed local preflight does not fall through to a paid token count',async()=>{
  const f=fixture({input_tokens:1},{enabled:false});
  await assert.rejects(f.run('context local','--model fixture-model'),/model ID/);
  assert.equal(f.approvals.length,0);
  assert.equal(f.requests.length,0);
});

test('moderation accepts FlexAI Llama Guard S1-S14 categories with optional/derived flagged',async()=>{
  const f=fixture({results:[{categories:{S1:false,S2:true,S14:false},category_scores:{S1:0.01,S2:0.95,S14:0.02}}]});
  await f.run('online moderate','--model flexai/Llama-Guard-4-12B --out mod.json -- check text');
  assert.deepEqual(f.requests,[{path:'moderations',body:{model:'flexai/Llama-Guard-4-12B',input:['check text']}}]);
  const saved=JSON.parse(f.files.get('mod.json')!);
  assert.equal(saved.flagged,true);
  assert.equal(saved.categories.S2.flagged,true);
  assert.equal(saved.categories.S14.flagged,false);
  assert.match(f.reports[0].notes?.join(' ')??'',/Flagged overall: Yes/);
});

test('web fetch supports named combos, depth, wait_for_selector, and screenshot format',async()=>{
  const pngB64='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGM4EZDHAAAE8QGHteX2zwAAAABJRU5ErkJggg==';
  const f=fixture({provider:'firecrawl',format:'screenshot',screenshot:`data:image/png;base64,${pngB64}`});
  await f.run('online fetch','https://example.com/page --model my-fetch-combo --format screenshot --depth 1 --wait-for-selector ".article" --out cap.png');
  assert.deepEqual(f.requests,[{path:'web/fetch',body:{
    url:'https://example.com/page',format:'screenshot',depth:1,include_metadata:true,
    model:'my-fetch-combo',wait_for_selector:'.article',
  }}]);
  assert.ok(Buffer.isBuffer(f.files.get('cap.png')));
  assert.equal(f.reports[0].title,'omniroute page screenshot');
  assert.doesNotMatch(JSON.stringify(f.reports),new RegExp(pngB64.slice(0,16)));

  const conflict=fixture({});
  await assert.rejects(conflict.run('online fetch','https://example.com/ --provider firecrawl --model my-combo'),/not both/i);
  await assert.rejects(conflict.call('fetch',{url:'https://example.com/',provider:'firecrawl',model:'my-combo'}),/not both/i);
});

test('web fetch screenshot decodes data URI in screenshot_url and handles remote screenshot_url safely',async()=>{
  const pngB64='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGM4EZDHAAAE8QGHteX2zwAAAABJRU5ErkJggg==';
  // Nimble / OmniRoute returns data URI in screenshot_url with empty content
  const dataUri=fixture({provider:'nimble-fetch',format:'screenshot',content:'',screenshot_url:`data:image/png;base64,${pngB64}`});
  await dataUri.run('online fetch','https://example.com/ --format screenshot --out nimble.png');
  assert.ok(Buffer.isBuffer(dataUri.files.get('nimble.png')));
  assert.equal(dataUri.reports[0].rows[0].cells[0],'png');

  // Remote public HTTPS screenshot_url is surfaced in CLI without fetching or writing a file
  const remoteCli=fixture({provider:'firecrawl',format:'screenshot',content:'',screenshot_url:'https://cdn.example.com/shots/1.png'});
  await remoteCli.run('online fetch','https://example.com/ --format screenshot --out shot.png');
  assert.equal(remoteCli.files.size,0);
  assert.deepEqual(remoteCli.reports[0].rows[0].cells,['remote-url','https://cdn.example.com/shots/1.png']);
  assert.match(remoteCli.reports[0].notes?.join(' ')??'',/did not visit or download.*no file was saved/i);

  // Remote screenshot_url is withheld from native tool output
  const remoteTool=fixture({provider:'firecrawl',format:'screenshot',content:'',screenshot_url:'https://cdn.example.com/shots/1.png'},{tool:true});
  await remoteTool.call('fetch',{url:'https://example.com/',format:'screenshot'});
  assert.deepEqual(remoteTool.reports[0].rows[0].cells,['remote-url','Not downloaded']);
  assert.doesNotMatch(JSON.stringify(remoteTool.reports),/cdn\.example\.com/);

  // Valid inline image whose format differs from --out reports the actual format mismatch
  const mismatch=fixture({provider:'firecrawl',format:'screenshot',screenshot:`data:image/png;base64,${pngB64}`});
  await assert.rejects(mismatch.run('online fetch','https://example.com/ --format screenshot --out shot.jpg'),/returned a PNG screenshot.*does not match --out \(JPEG\)/i);
  assert.equal(mismatch.files.size,0);

  // Unsafe/private screenshot_url is rejected
  const unsafe=fixture({provider:'firecrawl',format:'screenshot',content:'',screenshot_url:'http://127.0.0.1/internal.png'});
  await assert.rejects(unsafe.run('online fetch','https://example.com/ --format screenshot'),/valid inline screenshot/i);
});

test('shared credential detector catches URL-encoded and multi-vendor secrets without false-positiving normal inputs',async()=>{
  const encodedSecrets=[
    '%73%6b-1234567890abcdef1234',
    '%2573%256b-1234567890abcdef1234',
    'api_key%3Dsecret123',
    'access_token%3Atok_987654321',
    'ASIA1234567890ABCDEF',
    '%41%53%49%411234567890ABCDEF',
    'xoxb-1234567890-abcdef12345',
    'AIzaSyA1234567890abcdef_GHIJKLMN1234567',
    'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
  ];
  for(const secret of encodedSecrets){
    assert.equal(containsCredentialText(secret),true,secret);
    const urlFixture=fixture({provider:'firecrawl',content:'# Clean',links:[]});
    await assert.rejects(urlFixture.run('online fetch',`https://example.com/${secret}`),/public|credential/i,secret);
    assert.deepEqual(urlFixture.approvals,[],secret);
    const textFixture=fixture({num_tokens:2});
    await assert.rejects(textFixture.run('online segment',`-- check ${secret}`),/credential/i,secret);
    assert.deepEqual(textFixture.approvals,[],secret);
  }

  // Normal URLs and prose discussing authentication concepts or percentages pass cleanly.
  const benignUrls=[
    'https://example.com/docs/api-key-rotation?region=asia-pacific&coverage=100%25',
    'https://example.com/blog/bearer-token-overview',
  ];
  for(const url of benignUrls){
    assert.equal(containsCredentialText(url),false,url);
    const f=fixture({provider:'firecrawl',content:'# Guide',links:[]});
    await f.run('online fetch',url);
    assert.equal(f.requests.length,1,url);
  }
  const benignText='How to rotate API keys, reset a forgotten password, and review bearer token authentication in Asia-Pacific deployments (99.9% uptime).';
  assert.equal(containsCredentialText(benignText),false);
  const seg=fixture({num_tokens:24});
  await seg.run('online segment',`-- ${benignText}`);
  assert.equal(seg.requests.length,1);

  // OmniRoute PR #24189 acl-token / acl_token / aclToken & query param redaction
  for(const aclSecret of [
    'acl-token: opaque_acl_987654321',
    'acl_token=opaque_acl_987654321',
    '"aclToken": "opaque_acl_987654321"',
    '%61%63%6c%2d%74%6f%6b%65%6e%3a%20opaque_acl_987654321',
  ]){
    assert.equal(containsCredentialText(aclSecret),true,aclSecret);
  }
  for(const aclUrl of [
    'https://example.com/feed?acl-token=abc123',
    'https://example.com/feed?acl_token=abc123',
    'https://example.com/feed?aclToken=abc123',
  ]){
    const f=fixture({provider:'firecrawl',content:'# Blocked',links:[]});
    await assert.rejects(f.run('online fetch',aclUrl),/public|credential/i,aclUrl);
    assert.deepEqual(f.approvals,[],aclUrl);
  }
  assert.equal(containsCredentialText('Configure ACL token rotation policies in production'),false);
});

test('epochal-search fetch enforces Markdown-only before confirmation while allowing default markdown and combo html',async()=>{
  for(const format of ['html','links','screenshot'] as const){
    const cli=fixture({provider:'epochal-search',format,content:''});
    await assert.rejects(cli.run('online fetch',`https://example.com/ --provider epochal-search --format ${format}`),/Epochal Fetch only supports Markdown/i);
    assert.deepEqual(cli.approvals,[]);assert.deepEqual(cli.requests,[]);

    const tool=fixture({provider:'epochal-search',format,content:''},{tool:true});
    await assert.rejects(tool.call('fetch',{url:'https://example.com/',provider:'epochal-search',format}),/Epochal Fetch only supports Markdown/i);
    assert.deepEqual(tool.approvals,[]);assert.deepEqual(tool.requests,[]);
  }
  const md=fixture({provider:'epochal-search',format:'markdown',content:'# Epochal page',metadata:{truncated:false}});
  await md.run('online fetch','https://example.com/ --provider epochal-search');
  assert.deepEqual(md.requests,[{path:'web/fetch',body:{url:'https://example.com/',format:'markdown',depth:0,include_metadata:true,provider:'epochal-search'}}]);

  const combo=fixture({provider:'firecrawl',format:'html',content:'<h1>ok</h1>'});
  await combo.run('online fetch','https://example.com/ --model fetch-combo --format html');
  assert.deepEqual(combo.requests,[{path:'web/fetch',body:{url:'https://example.com/',format:'html',depth:0,include_metadata:true,model:'fetch-combo'}}]);
});

test('contextdev-search fetch rejects depth > 0 before confirmation while allowing depth 0 across all formats',async()=>{
  for(const provider of ['contextdev-search','contextdev'] as const){
    const cli=fixture({provider,format:'markdown',content:''});
    await assert.rejects(cli.run('online fetch',`https://example.com/ --provider ${provider} --depth 1`),/Context\.dev Fetch only supports depth 0/i);
    assert.deepEqual(cli.approvals,[]);assert.deepEqual(cli.requests,[]);

    const tool=fixture({provider,format:'markdown',content:''},{tool:true});
    await assert.rejects(tool.call('fetch',{url:'https://example.com/',provider,depth:2}),/Context\.dev Fetch only supports depth 0/i);
    assert.deepEqual(tool.approvals,[]);assert.deepEqual(tool.requests,[]);
  }
  const ok=fixture({provider:'contextdev-search',format:'html',content:'<h1>ok</h1>'});
  await ok.run('online fetch','https://example.com/ --provider contextdev-search --format html --depth 0');
  assert.deepEqual(ok.requests,[{path:'web/fetch',body:{url:'https://example.com/',format:'html',depth:0,include_metadata:true,provider:'contextdev-search'}}]);
});

test('olostep-search fetch allows markdown and html while rejecting links and screenshot before confirmation',async()=>{
  for(const provider of ['olostep-search','olostep'] as const){
    for(const format of ['links','screenshot'] as const){
      const cli=fixture({provider,format,content:''});
      await assert.rejects(cli.run('online fetch',`https://example.com/ --provider ${provider} --format ${format}`),/does not support the requested format/i);
      assert.deepEqual(cli.approvals,[]);assert.deepEqual(cli.requests,[]);

      const tool=fixture({provider,format,content:''},{tool:true});
      await assert.rejects(tool.call('fetch',{url:'https://example.com/',provider,format}),/does not support the requested format/i);
      assert.deepEqual(tool.approvals,[]);assert.deepEqual(tool.requests,[]);
    }
    const html=fixture({provider,format:'html',content:'<h1>ok</h1>'});
    await html.run('online fetch',`https://example.com/ --provider ${provider} --format html`);
    assert.deepEqual(html.requests,[{path:'web/fetch',body:{url:'https://example.com/',format:'html',depth:0,include_metadata:true,provider}}]);
  }
});
