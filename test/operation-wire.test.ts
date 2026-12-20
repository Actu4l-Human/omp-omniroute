import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,readdir,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {createServer} from 'node:http';
import type {ExtensionAPI,ExtensionCommandContext,ProviderConfig} from '@oh-my-pi/pi-coding-agent';
import {installOmniRoute} from '../src/install.ts';
import {startFixtureSession} from './fixture-session.ts';

const model='openai/gpt-6.2-sol',key='fixture-wire-only',rotatedKey='different-key',secret='fixture private content';
const responseId='resp_example1234567',batch='batch_000000000000000000000001';
const file='file-000000000000000000000002',result='file-000000000000000000000003';
const input=JSON.stringify({custom_id:'fixture',method:'POST',url:'/v1/responses',body:{model,input:secret}})+'\n';
const output=JSON.stringify({custom_id:'fixture',response:{status_code:200,body:{output_text:'fixture answer'}}})+'\n';

test('profile operations preserve the approved file, key, gateway prefix and recovery boundary over HTTP',{timeout:15000},async t=>{
  const cwd=await mkdtemp(join(tmpdir(),'omni-op-wire-'));
  t.after(()=>rm(cwd,{recursive:true,force:true}));
  const paths:string[]=[],bodies:unknown[]=[];
  const pending='file-000000000000000000000004',missing='batch_000000000000000000000005';
  const remote={id:missing,object:'batch',input_file_id:pending,completion_window:'24h',endpoint:'/v1/responses',status:'in_progress'};
  let dropCreation=false,searchStatus=200;
  const server=createServer(async(req,res)=>{
    const route=req.method+' '+req.url;
    paths.push(route);
    if(req.headers.authorization===`Bearer ${rotatedKey}`&&route===`GET /team/v1/batches/${batch}`){
      res.writeHead(404,{'Content-Type':'application/json'});
      res.end(JSON.stringify({error:{message:secret}}));return;
    }
    if(req.headers.authorization!==`Bearer ${key}`){res.writeHead(401);res.end();return;}
    res.setHeader('Content-Type','application/json');
    const body:Buffer[]=[];
    for await(const bytes of req)body.push(bytes);
    const bytes=Buffer.concat(body);
    const send=(value:unknown)=>res.end(JSON.stringify(value));
    if(route==='GET /team/v1/models?limit=500')return send({data:[{id:model,root:model.split('/')[1],owned_by:'openai',type:'chat',api_format:'responses'}]});
    if(route==='POST /team/v1/files'){
      const form=await new Response(bytes,{headers:{'content-type':req.headers['content-type']!}}).formData();
      const data=form.get('file') as File;
      bodies.push({purpose:form.get('purpose'),name:data.name,content:await data.text()});
      return send({object:'file',id:dropCreation?pending:file,purpose:'batch',filename:data.name,bytes:data.size});
    }
    if(bytes.length)bodies.push(JSON.parse(bytes.toString()));
    if(route==='POST /team/v1/models/query')return send({object:'list',data:[{id:'vendor/new',owned_by:'vendor',name:secret,
      type:'chat',context_length:256000,capabilities:{vision:true,tool_calling:true}}]});
    if(route==='POST /team/v1/search' || route==='GET /team/v1/search'){
      if(searchStatus!==200){
        res.statusCode=searchStatus;
        return send({error:searchStatus===401?{type:'authentication_error',code:'invalid_api_key',message:secret}:
          {type:'permission_error',code:'permission_denied',message:`Model "search" is not allowed for this API key: ${secret}`}});
      }
      return send({provider:'deepseek-search',results:[{title:'Search hit',url:'https://example.com/doc'}],usage:{queries_used:1}});
    }
    if(route==='POST /team/v1/web/fetch')return send({provider:'jina-reader',content:'',links:['https://example.com/doc','https://example.com/doc','http://localhost/bad']});
    if(route==='GET /team/v1/me/quota/codex'){res.statusCode=403;return send({message:secret});}
    if(route==='POST /team/v1/responses')return send({id:responseId,object:'response',model,background:true,status:'queued'});
    if(route===`GET /team/v1/responses/${responseId}`)return send({id:responseId,object:'response',model,status:'completed',output:[{type:'message',role:'assistant',content:[{type:'output_text',text:'job answer'}]}]});
    if(route==='POST /team/v1/batches' && dropCreation){res.destroy();return;}
    if(route==='GET /team/v1/batches?limit=20')return send({object:'list',data:[remote],total_count:1,has_more:false,first_id:missing,last_id:missing});
    if(route===`GET /team/v1/batches/${missing}`)return send(remote);
    if(route==='POST /team/v1/batches'||route===`GET /team/v1/batches/${batch}`)return send({id:batch,object:'batch',input_file_id:file,completion_window:'24h',status:'completed',endpoint:'/v1/responses',output_file_id:result});
    if(route===`GET /team/v1/files/${result}/content`){res.setHeader('Content-Type','application/jsonl');res.end(output);return;}
    res.writeHead(404);res.end();
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close();});
  const address=server.address();assert.ok(address && typeof address!=='string');
  const profile={agentDir:join(cwd,'profile'),profilesDir:join(cwd,'profiles'),name:'default',broker:false};
  const settings={OMNIROUTE_API_KEY:key,OMNIROUTE_BASE_URL:`http://127.0.0.1:${address.port}/team/v1`,OMNIROUTE_JOBS:'true',OMNIROUTE_BATCHES:'true',
    OMNIROUTE_WEB_SEARCH:'true',OMNIROUTE_ONLINE_TOOLS:'true'};
  let active=key,approve=false;
  const picks:string[]=[];
  const shared:string[]=[];
  const notices:string[]=[],confirmations:string[]=[];
  async function connect(){
    let registration:ProviderConfig|undefined;
    const commands=new Map<string,Parameters<ExtensionAPI['registerCommand']>[1]>();
    const events=new Map<string,Function>();
    const pi:Pick<ExtensionAPI,'on'|'registerCommand'|'registerProvider'>={on(name,listener){events.set(name,listener);},
      registerCommand(name,c){commands.set(name,c);},registerProvider(id,config){if(id==='omniroute')registration=config;}};
    await installOmniRoute(pi as ExtensionAPI,settings,fetch,()=>{throw new Error('Unexpected chat');},profile);
    assert.ok(registration?.fetchDynamicModels);
    const ctx={mode:'tui',cwd,hasUI:true,models:{current:()=>undefined},sessionManager:{getSessionId:()=> 'operation-owner'},agent:{kind:'main'},isIdle:()=>true,
      modelRegistry:{getApiKeyForProvider:async()=>active,getProviderWebSearch:()=>registration!.webSearch},
      ui:{input:async(label:string)=>label.includes('response ID')?responseId:secret,
        select:async(label:string,options:string[])=>{
          shared.push(label,...options);
          if(options.includes(picks[0]))return picks.shift();
        },
        searchSelect:async(_label:string,source:any,{signal}:{signal:AbortSignal})=>{
          const page=await source.search('',undefined,signal);
          const item=page.items.find((row:any)=>row.label===picks[0]);
          if(item){picks.shift();return item.value;}
        },
        notify:(msg:string)=>notices.push(msg),confirm:async(title:string,info:string,options:{initialIndex:number})=>{
        assert.equal(options.initialIndex,1);confirmations.push(`${title}: ${info}`);return approve;
      }}} as unknown as ExtensionCommandContext;
    await startFixtureSession(ctx,registration,key,events.get('session_start')!);
    t.after(()=>events.get('session_shutdown')?.({},ctx));
    return async(name:string,args:string)=>commands.get('omniroute')!.handler(`${name} ${args}`,ctx);
  }
  await writeFile(join(cwd,'work.jsonl'),input);
  const run=await connect();
  await run('jobs','start '+model);await run('jobs batches','submit work.jsonl');
  assert.equal(confirmations.length,2);assert.deepEqual(paths,['GET /team/v1/models?limit=500']);
  approve=true;await run('jobs','start '+model);await run('jobs batches','submit work.jsonl');
  assert.deepEqual(paths.slice(1),['POST /team/v1/responses','POST /team/v1/files','POST /team/v1/batches']);
  assert.partialDeepStrictEqual(bodies[0],{input:secret,model,background:true,stream:false,store:true});
  assert.deepEqual(bodies[1],{purpose:'batch',name:'work.jsonl',content:input});
  assert.deepEqual(bodies[2],{endpoint:'/v1/responses',input_file_id:file,completion_window:'24h'});
  const reopened=await connect(),beforeRotation=paths.length,beforeChecks=confirmations.length;
  active=rotatedKey;
  await reopened('jobs',`status ${responseId}`);
  assert.equal(paths.length,beforeRotation);
  await reopened('jobs batches',`status ${batch}`);
  assert.deepEqual(paths.slice(beforeRotation),[`GET /team/v1/batches/${batch}`]);
  assert.equal(confirmations.length,beforeChecks);
  assert.equal(notices.at(-1),'Batch not found for this OmniRoute credential.');
  const beforeResults=paths.length;
  active=key;await reopened('jobs',`result ${responseId} job.txt`);await reopened('jobs batches',`result ${batch} results.jsonl`);
  assert.equal(await readFile(join(cwd,'job.txt'),'utf8'),'job answer');assert.equal(await readFile(join(cwd,'results.jsonl'),'utf8'),output);
  assert.deepEqual(paths.slice(beforeResults),[`GET /team/v1/responses/${responseId}`,`GET /team/v1/batches/${batch}`,`GET /team/v1/files/${result}/content`]);
  await reopened('jobs batches',`result ${batch} results.jsonl`);assert.equal(paths.length,beforeResults+3);
  picks.push('Status','Select a saved batch',`${batch} · /v1/responses`,'Check status');
  await reopened('jobs','');await reopened('jobs batches','');
  assert.deepEqual(picks,[]);
  assert.doesNotMatch(shared.join('\n'),new RegExp(`${batch}|${file}|${responseId}`));
  assert.deepEqual(paths.slice(beforeResults+3),[`GET /team/v1/responses/${responseId}`,`GET /team/v1/batches/${batch}`]);
  await reopened('usage','pools codex');
  assert.match(notices.at(-1)!,/self:usage.*403/);assert.equal(paths.at(-1),'GET /team/v1/me/quota/codex');
  const beforeWeb=paths.length;
  await reopened('online search','query --provider deepseek-search -- compare a -- b');
  await reopened('online fetch','https://example.com --provider jina-reader --format links --out links.txt');
  assert.deepEqual(paths.slice(beforeWeb),['POST /team/v1/search','POST /team/v1/web/fetch']);
  assert.deepEqual(bodies.slice(-2),[
    {query:'compare a -- b',max_results:5,provider:'deepseek-search'},
    {url:'https://example.com/',format:'links',provider:'jina-reader',depth:0,include_metadata:true},
  ]);
  assert.equal(await readFile(join(cwd,'links.txt'),'utf8'),'https://example.com/doc\n');
  for(const [status,request,args,hint] of [
    [403,'POST','query --provider deepseek-search -- compare again',/denied.*HTTP 403.*permissions.*model or combo/i],
    [403,'GET','providers',/denied.*HTTP 403.*permissions/i],
    [401,'GET','providers',/could not authenticate.*HTTP 401.*session API key/i],
  ] as const){
    searchStatus=status;
    const before=paths.length;
    await reopened('online search',args);
    assert.deepEqual(paths.slice(before),[`${request} /team/v1/search`]);
    assert.match(notices.at(-1)!,hint);
    assert.doesNotMatch(notices.at(-1)!,/refused model access|fixture private content/i);
    if(request==='GET')assert.doesNotMatch(notices.at(-1)!,/model or combo/i);
  }
  const count=confirmations.length;
  await reopened('model','query --vision --tools --context 128k --limit 5');
  assert.equal(paths.at(-1),'POST /team/v1/models/query');
  const query=bodies.at(-1);
  assert.ok(query && typeof query==='object' && 'capabilities' in query && Array.isArray(query.capabilities));
  assert.deepEqual(new Set(query.capabilities),new Set(['vision','tool_calling']));
  assert.partialDeepStrictEqual(query,{min_context:128000,limit:5});
  assert.match(notices.at(-1)!,/vendor\/new/);
  assert.equal(confirmations.length,count);
  // Lose the creation response after upload and recover the exact durable receipt from a fresh owner.
  dropCreation=true;
  const lostAt=paths.length;
  await reopened('jobs batches','submit work.jsonl');
  assert.match(notices.at(-1)!,/creation was not confirmed.*recover.*do not resubmit/i);
  assert.deepEqual(paths.slice(lostAt),['POST /team/v1/files','POST /team/v1/batches']);
  const repaired=await connect(),reviewed=confirmations.length;
  await repaired('jobs batches',`recover ${pending} /v1/responses`);
  assert.match(notices.at(-1)!,new RegExp(missing));assert.equal(confirmations.length,reviewed);
  await repaired('jobs batches',`link ${pending} /v1/responses ${missing}`);
  assert.match(notices.at(-1)!,/linked locally/);
  assert.equal(confirmations.length,reviewed+1);
  const afterLink=await connect();
  await afterLink('jobs batches',`status ${missing}`);
  assert.deepEqual(paths.slice(lostAt+2),['GET /team/v1/models?limit=500','GET /team/v1/batches?limit=20',
    `GET /team/v1/batches/${missing}`,`GET /team/v1/batches/${missing}`,'GET /team/v1/models?limit=500',`GET /team/v1/batches/${missing}`]);
  const prefs=join(profile.agentDir,'omniroute');
  const saved=await Promise.all((await readdir(prefs)).map(path=>readFile(join(prefs,path),'utf8')));
  for(const value of [...notices,...confirmations,...saved]){
    assert.doesNotMatch(value,/fixture-wire-only|different-key|fixture private content|fixture answer|job answer/);
  }
  assert.ok(saved.every(value=>!value.includes(responseId)&&!value.includes('compare a -- b')&&!value.includes('Search hit')));
});
