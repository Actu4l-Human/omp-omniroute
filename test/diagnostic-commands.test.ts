import test from 'node:test';
import assert from 'node:assert/strict';
import type {ExtensionAPI,ExtensionCommandContext} from '@oh-my-pi/pi-coding-agent';
import {readConfig} from '../src/catalog.ts';
import {registerDiagnosticCommands} from '../src/commands.ts';
import {buildRequestHeaders} from '../src/telemetry.ts';

const env={OMNIROUTE_BASE_URL:'http://127.0.0.1:20128/v1',OMNIROUTE_API_KEY:'fixture-environment'};
const config=readConfig(env);
const session='fixture-omp-session';
const tag=buildRequestHeaders(config,session)['X-OmniRoute-Session-Id'];
const row={id:'as_abc',clientSessionId:tag,projectName:'example',client:'omp',requestCount:3,errorCount:0,
  lastSeenAt:'2026-01-01T12:00:00.000Z',
  tokens:{input:10,output:2,cacheRead:0,cacheCreation:0,uncachedInput:10,total:12,reasoning:0},costUsd:0.25,unpricedCount:0};

function harness(serve:(url:URL)=>Response,resolve:(provider:string,id?:string)=>Promise<string|undefined>=async()=>'fixture-effective') {
  type Command=Parameters<ExtensionAPI['registerCommand']>[1];
  const commands=new Map<string,Command>();
  const pi={registerCommand:(name:string,command:Command)=>commands.set(name,command)} as unknown as ExtensionAPI;
  const requests:{url:URL;authorization:string|null}[]=[];
  const events:{data:unknown;type?:string}[]=[];
  const ctx={sessionManager:{getSessionId:()=>session},modelRegistry:{getApiKeyForProvider:resolve}} as unknown as ExtensionCommandContext;
  const owner={binding:Symbol()};
  const health=registerDiagnosticCommands(pi,config,async(input,init)=>{
    const url=new URL(String(input));
    requests.push({url,authorization:new Headers(init?.headers).get('authorization')});
    return serve(url);
  },env,(_ctx,data,type)=>events.push({data,type}),report=>events.push({data:report,type:'recorded'}),()=>owner.binding);
  const command=(name:string)=>commands.get(`omniroute-${name}`)!;
  const run=(name:string,args='')=>command(name).handler(args,ctx);
  return {command,run,requests,events,owner,health:(id:string)=>health(ctx,id)};
}

test('session filters preserve the selected page and sort; completions replace the whole OMP argument prefix',async()=>{
  const h=harness(()=>Response.json({sessions:[row],limit:4,offset:2,total:3}));
  await h.run('sessions','--sort cost --order asc --limit 4 --offset 2 --client omp --project example --from 2026-01-01T00:00:00Z --to 2026-01-02T00:00:00Z');
  const [{url}]=h.requests;
  assert.equal(url.pathname,'/v1/me/sessions');
  const params=url.searchParams;
  assert.equal(Date.parse(params.get('from')!),Date.UTC(2026,0,1));
  assert.equal(Date.parse(params.get('to')!),Date.UTC(2026,0,2));
  for(const [name,value] of Object.entries({sort:'cost',order:'asc',limit:'4',offset:'2',client:'omp',project:'example'}))assert.equal(params.get(name),value);
  assert.equal(h.events[0].type,'info');
  assert.partialDeepStrictEqual(h.events[0].data,{limit:4,offset:2,total:3,sessions:[{id:'as_abc'}]});
  const complete=(prefix:string)=>h.command('sessions').getArgumentCompletions!(prefix)?.map(item=>item.value);
  assert.deepEqual(complete('cur'),['current']);
  assert.deepEqual(complete('--sort cost --or'),['--sort cost --order']);
  assert.deepEqual(complete('--sort cost --order a'),['--sort cost --order asc']);
  assert.deepEqual(h.command('spend').getArgumentCompletions!('pr')?.map(item=>item.value),['project']);
});

test('session lists reject the whole page when the gateway ignores the requested interval',async()=>{
  for(const lastSeenAt of ['2025-12-31T23:59:59.999Z','2026-01-02T00:00:00.001Z',undefined]){
    const unrelated={...row,id:'as_unrelated',lastSeenAt};
    const h=harness(()=>Response.json({sessions:[row,unrelated],limit:20,offset:0,total:2}));
    await h.run('sessions','--from 2026-01-01T00:00:00Z --to 2026-01-02T00:00:00Z');
    assert.deepEqual(h.events.map(event=>event.type),['warning']);
    assert.match(String(h.events[0].data),/filters/i);
    assert.doesNotMatch(JSON.stringify(h.events),/as_unrelated/);
  }
});

test('current and scoped spend use the chat attribution tag, not the raw session or the key-wide spend endpoint',async()=>{
  const h=harness(()=>Response.json({sessions:[row],total:1,limit:20,offset:0}));
  await h.run('sessions','current');
  await h.run('spend','session');
  await h.run('spend','project example');
  assert.deepEqual(h.requests.map(({url,authorization})=>[url.pathname,url.searchParams.get('clientSessionId'),url.searchParams.get('project'),authorization]),[
    ['/v1/me/sessions',tag,null,'Bearer fixture-effective'],['/v1/me/sessions',tag,null,'Bearer fixture-effective'],['/v1/me/sessions',null,'example','Bearer fixture-effective'],
  ]);
  for(const request of h.requests)assert.ok(!request.url.href.includes(session));
  for(const event of h.events.slice(1))assert.partialDeepStrictEqual(event.data,{summary:{costUsd:0.25}});
  assert.deepEqual(h.events.map(event=>event.type),['info','info','info']);
});

test('project spend without a name resolves the attributed project before requesting its totals',async()=>{
  const h=harness(()=>Response.json({sessions:[row],total:1,limit:20,offset:0}));
  await h.run('spend','project');
  assert.deepEqual(h.requests.map(({url})=>[url.searchParams.get('clientSessionId'),url.searchParams.get('project')]),[
    [tag,null],[null,'example'],
  ]);
  assert.partialDeepStrictEqual(h.events[0].data,{summary:{costUsd:0.25}});
});

test('invalid diagnostic arguments are refused locally without reflecting the input',async()=>{
  const h=harness(()=>Response.json({}));
  for(const [name,args] of [['sessions','--sort private-text'],['sessions','--limit 0'],['sessions','--offset -1'],['sessions','--from not-a-date'],
    ['sessions','current --order sideways'],['sessions','as_abc --limit 5'],['spend','session private-text'],['spend','9d'],['usage','private-text'],['doctor','private-text']]){
    await h.run(name,args);
    const notice=h.events.pop()!;
    assert.equal(notice.type,'warning');
    assert.doesNotMatch(String(notice.data),/private-text/);
  }
  assert.deepEqual(h.requests,[]);
});

test('doctor records the actual completed report before notifying; model health uses the session credential and only returns projected fields',async()=>{
  const h=harness(url=>{
    if(url.pathname==='/v1/models')return Response.json({data:[{id:'m'}]});
    if(url.pathname==='/v1/models/health')return Response.json({data:[{id:'other',state:'ok'},{id:'m',state:'cooling',retry_after:20,reason:'private-text'}]});
    if(url.pathname==='/v1/me/sessions')return Response.json({sessions:[],total:0,limit:20,offset:0});
    return Response.json({summary:{requests:0}});
  },async(provider,id)=>provider==='omniroute' && id===session?'fixture-effective':undefined);
  await h.run('doctor');
  assert.equal(h.events[0].type,'recorded');
  assert.partialDeepStrictEqual(h.events[0].data,{modelCount:1});
  assert.equal(h.events[1].data,h.events[0].data);
  assert.equal(h.events[1].type,'warning');
  const observation=await h.health('m');
  assert.match(JSON.stringify(observation),/cooling/);
  assert.doesNotMatch(JSON.stringify(observation),/private-text|fixture-effective|fixture-environment/);
  assert.equal(h.requests.at(-1)!.url.pathname,'/v1/models/health');
  assert.equal(h.requests.at(-1)!.authorization,'Bearer fixture-effective');
  assert.equal(h.events.length,2);
});

test('a session switch while doctor is running cannot record or display the old report in the next session',async()=>{
  const h=harness(()=>{
    h.owner.binding=Symbol();
    return Response.json({data:[{id:'m',state:'ok'}]});
  });
  await h.run('doctor');
  assert.equal(h.requests[0].url.pathname,'/v1/models');
  assert.deepEqual(h.events,[]);
});

test('optional health fails silently, never retries with the environment key, and never relays error bodies',async()=>{
  for(const resolve of [async()=>undefined,async()=>{throw new Error('private resolver detail');},async()=>'N/A']){
    const h=harness(()=>Response.json({data:[]}),resolve);
    assert.equal(await h.health('m'),undefined);
    assert.deepEqual(h.requests,[]);
    assert.deepEqual(h.events,[]);
  }
  const h=harness(()=>new Response('private-text fixture-effective fixture-environment',{status:403}));
  assert.equal(await h.health('m'),undefined);
  assert.deepEqual(h.events,[]);
  await h.run('spend','project example');
  assert.equal(h.events[0].type,'warning');
  assert.doesNotMatch(String(h.events[0].data),/private-text|fixture-effective|fixture-environment/);
});
