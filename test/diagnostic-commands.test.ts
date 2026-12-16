import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {ExtensionAPI,ExtensionCommandContext,ProviderConfig} from '@oh-my-pi/pi-coding-agent';
import type {Model} from '@oh-my-pi/pi-ai';
import {readConfig} from '../src/catalog.ts';
import {registerDiagnosticCommands} from '../src/commands.ts';
import type {DoctorReport} from '../src/doctor.ts';
import {installOmniRoute} from '../src/extension.ts';
import {registerOmniRouteProvider} from '../src/registration.ts';
import {buildRequestHeaders} from '../src/telemetry.ts';

const env={OMNIROUTE_BASE_URL:'http://127.0.0.1:20128/v1',OMNIROUTE_API_KEY:'fixture-environment'};
const config=readConfig(env);
const effectiveKey='fixture-effective';
const secrets=[effectiveKey,env.OMNIROUTE_API_KEY];
const paddedKey=`  ${effectiveKey}  `;
const paddedEnv={...env,OMNIROUTE_API_KEY:`  ${env.OMNIROUTE_API_KEY}  `};
const credentialCases=[{key:effectiveKey,environment:env},{key:paddedKey,environment:paddedEnv}];
const noInference=()=>{throw new Error('Unexpected inference in diagnostics');};
const session='fixture-omp-session';
const tag=buildRequestHeaders(config,session)['X-OmniRoute-Session-Id'];
const row={id:'as_abc',clientSessionId:tag,projectName:'example',client:'omp',requestCount:3,errorCount:0,
  lastSeenAt:'2026-01-01T12:00:00.000Z',
  tokens:{input:10,output:2,cacheRead:0,cacheCreation:0,uncachedInput:10,total:12,reasoning:0},costUsd:0.25,unpricedCount:0};

function commandHost(serve:(url:URL)=>Response,resolve:(provider:string,id?:string)=>Promise<string|undefined>=async()=>effectiveKey) {
  type Command=Parameters<ExtensionAPI['registerCommand']>[1];
  const commands=new Map<string,Command>();
  let provider:ProviderConfig;
  const pi={on:()=>{},registerCommand:(name:string,command:Command)=>commands.set(name,command),
    registerProvider:(_name:string,value:ProviderConfig)=>{provider=value;}} as unknown as ExtensionAPI;
  const requests:{url:URL;authorization:string|null}[]=[];
  const notices:{message:string;type:string}[]=[];
  const ctx={sessionManager:{getSessionId:()=>session},modelRegistry:{getApiKeyForProvider:resolve},models:{current:()=>undefined},
    ui:{notify:(message:string,type:string)=>notices.push({message,type})}} as unknown as ExtensionCommandContext;
  const fetchImpl:typeof fetch=async(input,init)=>{
    const url=new URL(String(input));
    requests.push({url,authorization:new Headers(init?.headers).get('authorization')});
    return serve(url);
  };
  const command=(name:string)=>commands.get(`omniroute-${name}`)!;
  const run=(name:string,args='')=>command(name).handler(args,ctx);
  const install=(environment:Record<string,string|undefined>=env)=>installOmniRoute(pi,environment,fetchImpl,noInference);
  const discover=(key=effectiveKey)=>provider.fetchDynamicModels!(key);
  return {pi,ctx,fetchImpl,command,run,requests,notices,install,discover};
}

function harness(...args:Parameters<typeof commandHost>) {
  const {pi,ctx,fetchImpl,command,run,requests}=commandHost(...args);
  const events:{data:unknown;type?:string}[]=[];
  const owner={binding:Symbol()};
  const health=registerDiagnosticCommands(pi,config,fetchImpl,env,(_ctx,data,type)=>events.push({data,type}),
    report=>events.push({data:report,type:'recorded'}),()=>owner.binding);
  return {command,run,requests,events,owner,health:(id:string)=>health(ctx,id)};
}

test('[H7] manual usage and doctor keep stored data and report unknown self-status by default',async()=>{
  const h=commandHost(url=>{
    if(url.pathname==='/v1/models')return Response.json({data:[{id:'m'}]});
    if(url.pathname==='/api/usage/om-usage')return Response.json({allowed:true,personal:{dailySpentUsd:2,dailyLimitUsd:8}});
    if(url.pathname==='/v1/me/status')return Response.json({usage:{tokens:{inputTokens:77}}});
    return new Response(null,{status:404});
  });
  await h.install();
  await h.run('usage');
  assert.deepEqual(h.requests.map(({url})=>url.pathname+url.search),['/api/usage/om-usage?format=json']);
  assert.partialDeepStrictEqual(JSON.parse(h.notices[0].message),{limits:[{amount:{used:2,remaining:6}}]});
  await h.run('doctor');
  await h.run('status');
  assert.ok(!h.requests.some(({url})=>url.pathname==='/v1/me/status'));
  const summary=h.notices.at(-1)!.message;
  assert.match(summary,/authentication: ok/);
  assert.match(summary,/self-status: (?:unavailable|unknown)/);
});

test('doctor diagnoses local OmniRoute assignments without exposing other role candidates or requesting inference',async()=>{
  const audio={id:'audio/twin',type:'audio'};
  const h=commandHost(url=>url.pathname==='/v1/models'?Response.json({data:[
    {id:'case/Exact:high',capabilities:{tool_calling:false}},
    {id:'case/Exact',capabilities:{reasoning:true,effort_tiers:['low']}},
    {...audio,subtype:'speech'},{...audio,subtype:'transcription'},
    {id:'media/img',type:'image'},{id:'blocked/excluded'},
  ]}):new Response(null,{status:404}));
  const roles={default:'omniroute/case/Exact:high',slow:'omniroute/case/Exact:xhigh',speech:'omniroute-speech/audio/twin',
    advisor:'omniroute/cw/claude-fable-5,other/private-fallback',hidden:'other/private-model',task:'omniroute/media/img',
    tiny:'omniroute/blocked/excluded',widget:'omniroute/case/exact',plan:`omniroute/echo-${effectiveKey}`,commit:'claude-web/claude-opus-5'};
  const cached=[{provider:'omniroute',id:'cw/claude-fable-5',kind:'chat'}];
  h.ctx.models.current=()=>cached[0] as Model;
  Object.assign(h.ctx.modelRegistry,{mirrorInputs:()=>({settings:{getModelRoles:()=>roles}}),
    getProviderModels:(provider:string)=>cached.filter(model=>model.provider===provider)});
  await h.install({...env,OMNIROUTE_REQUIRE_TOOLS:'false',OMNIROUTE_EXCLUDE:'blocked/*'});
  await h.run('doctor');
  const notice=h.notices.at(-1)!;
  const report:DoctorReport=JSON.parse(notice.message);
  const selections=Object.fromEntries(report.roles!.assignments.map(assignment=>[assignment.role,assignment.selectors[0]]));
  assert.partialDeepStrictEqual(report.roles?.current,{id:'cw/claude-fable-5',issues:['retired-claude-web','cached-not-listed']});
  assert.partialDeepStrictEqual(selections,{
    default:{id:'case/Exact:high',issues:['tools-unsupported']},slow:{id:'case/Exact',effort:'xhigh',issues:['effort-unsupported']},
    speech:{id:'audio/twin',kind:'tts',issues:['audio-companion-missing']},
    advisor:{id:'cw/claude-fable-5',issues:['retired-claude-web','cached-not-listed']},
    task:{id:'media/img',kind:'image',issues:['incompatible-kind']},tiny:{id:'blocked/excluded',issues:['discovery-rejected'],rejections:['exclude']},
    widget:{id:'case/exact',issues:['not-in-catalog']},commit:{id:'claude-web/claude-opus-5',issues:['retired-claude-web','not-in-catalog']},
  });
  assert.equal(notice.type,'warning');
  assert.doesNotMatch(notice.message,/private-fallback|private-model|fixture-effective|fixture-environment/);
  assert.deepEqual(h.requests.map(({url})=>url.pathname),['/v1/models','/v1/models/health','/v1/me/sessions','/v1/me/usage','/api/usage/om-usage']);
});

test('cached-only role diagnostics do not claim removal when the gateway has no trustworthy roster',async()=>{
  const h=commandHost(()=>{throw new Error('Unexpected request without credentials');},async()=>undefined);
  Object.assign(h.ctx.modelRegistry,{mirrorInputs:()=>({settings:{getModelRoles:()=>({default:'omniroute/old'})}}),
    getProviderModels:()=>[{provider:'omniroute',id:'old',kind:'chat'}]});
  await h.install();
  await h.run('doctor');
  const report:DoctorReport=JSON.parse(h.notices.at(-1)!.message);
  assert.partialDeepStrictEqual(report.roles?.assignments[0].selectors[0],{id:'old',issues:['catalog-absence-unconfirmed']});
  assert.equal(report.gateway.permissions.models,'not-tested');
  assert.equal(h.requests.length,0);
});

test('a stale or partial catalog cannot confirm exact omissions',async()=>{
  for(const headers of [{'X-OmniRoute-Catalog':'last-good'},{'X-OmniRoute-Catalog-Status':'partial'}] as Record<string,string>[]){
    const h=commandHost(url=>url.pathname==='/v1/models'?Response.json({data:[{id:'other'}]},{headers}):new Response(null,{status:404}));
    Object.assign(h.ctx.modelRegistry,{mirrorInputs:()=>({settings:{getModelRoles:()=>({slow:'omniroute/stale'})}}),
      getProviderModels:()=>[{provider:'omniroute',id:'stale',kind:'chat'}]});
    await h.install();
    await h.run('doctor');
    const report:DoctorReport=JSON.parse(h.notices.at(-1)!.message);
    assert.deepEqual(report.roles?.assignments[0].selectors[0].issues,['catalog-absence-unconfirmed']);
  }
});

for(const live of [false,true]){
  test(`[H7] manual usage ${live?'accepts opted-in self-only data':'does not request self-status after legacy denial'}`,async()=>{
    const h=commandHost(url=>{
      if(url.pathname==='/v1/me/status')return Response.json({usage:{tokens:{inputTokens:77}}});
      return new Response(null,{status:403});
    });
    await h.install(live?{...env,OMNIROUTE_LIVE_QUOTA_REFRESH:'true'}:env);
    await h.run('usage');
    const expected=['/api/usage/om-usage?format=json'];
    if(live)expected.push('/v1/me/status');
    assert.deepEqual(h.requests.map(({url})=>url.pathname+url.search).sort(),expected);
    assert.ok(h.requests.every(request=>request.authorization===`Bearer ${effectiveKey}`));
    assert.equal(h.notices[0].type,live?'info':'warning');
    assert.match(h.notices[0].message,live?/input: 77/:/allowUsageCommand/);
  });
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

test('key spend labels the requested range and warns separately about retention and an unsafe echo',async()=>{
  const h=commandHost(()=>Response.json({range:'private-range-echo',summary:{requests:3,costUsd:0.25},coverage:{truncatedByRetention:true}}));
  await h.install();
  await h.run('spend','30d');
  assert.deepEqual(h.requests.map(({url})=>url.search),['?range=30d']);
  const report=JSON.parse(h.notices[0].message);
  assert.equal(report.range,'30d');
  assert.deepEqual(report.summary,{requests:3,costUsd:0.25});
  assert.match(report.notes.join(' '),/retention/i);
  assert.match(report.notes.join(' '),/different period/i);
  assert.doesNotMatch(h.notices[0].message,/private-range-echo/);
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

test('[R19] with interception disabled, session spend labels tagged coverage without querying untagged requests',async()=>{
  const h=commandHost(url=>{
    const sessions=[row,{...row,id:'as_native',clientSessionId:session,costUsd:3}].filter(s=>s.clientSessionId===url.searchParams.get('clientSessionId'));
    return Response.json({sessions,total:sessions.length,limit:100,offset:0});
  });
  await h.install({...env,OMNIROUTE_INSPECT_REQUESTS:'false'});
  await h.run('spend','session');
  assert.deepEqual(h.requests.map(({url})=>[url.pathname,url.searchParams.getAll('clientSessionId')]),[['/v1/me/sessions',[tag]]]);
  assert.ok(!h.requests[0].url.href.includes(session));
  assert.equal(h.notices[0].type,'info');
  const report=JSON.parse(h.notices[0].message);
  assert.partialDeepStrictEqual(report,{scope:'session',incomplete:false,sessionCount:1,summary:{requests:3,costUsd:0.25}});
  const notes=report.notes.join(' ');
  assert.match(notes,/\b(?:tagged|attributed|attribution)\b/i);
  assert.match(notes,/transcript|interception|untagged|unattributed/i);
});

test('project spend without a name resolves the attributed project before requesting its totals',async()=>{
  const h=harness(()=>Response.json({sessions:[row],total:1,limit:20,offset:0}));
  await h.run('spend','project');
  assert.deepEqual(h.requests.map(({url})=>[url.searchParams.get('clientSessionId'),url.searchParams.get('project')]),[
    [tag,null],[null,'example'],
  ]);
  assert.partialDeepStrictEqual(h.events[0].data,{summary:{costUsd:0.25}});
});

test('implicit project spend never copies either credential from the attributed row into another URL',async()=>{
  for(const {key,environment} of credentialCases)for(const secret of secrets){
    const h=commandHost(()=>Response.json({sessions:[{...row,projectName:`team-${secret}-demo`}],total:1,limit:1,offset:0}),async()=>key);
    await h.install(environment);
    await h.run('spend','project');
    assert.deepEqual(h.requests.map(({url,authorization})=>[url.pathname,url.searchParams.get('clientSessionId'),url.searchParams.get('project'),authorization]),
      [['/v1/me/sessions',tag,null,`Bearer ${effectiveKey}`]]);
    assert.deepEqual(h.notices.map(n=>n.type),['warning']);
    assert.doesNotMatch(h.notices[0].message,/fixture-eff|fixture-env/);
  }
});

test('session list, detail and key spend redact both credentials before clipping normalized labels',async()=>{
  for(const {key,environment} of credentialCases)for(const secret of secrets){
    // Leave only twelve characters of the credential inside the display limit.
    const short='t'.repeat(28)+secret.replace('-','-\x1b');
    const long='m'.repeat(108)+secret.replace('-','-\u009b');
    const summary={...row,lastSeenAt:short,lastModel:long};
    const h=commandHost(url=>{
      switch(url.pathname){
        case '/v1/me/sessions':return Response.json({sessions:[summary],total:1,limit:20,offset:0});
        case '/v1/me/sessions/as_abc':return Response.json({session:summary,recentRequests:[{timestamp:short,model:long,status:200}]});
        case '/v1/me/usage':return Response.json({generatedAt:short,summary:{requests:3,costUsd:0.25},
          byProvider:[{provider:long,requests:3}],byModel:[{model:long,lastUsed:short,requests:3}]});
        default:return new Response('',{status:404});
      }
    },async()=>key);
    await h.install(environment);
    await h.run('sessions');
    await h.run('sessions',row.id);
    await h.run('spend','7d');
    assert.deepEqual(h.requests.map(r=>r.authorization),['Bearer fixture-effective','Bearer fixture-effective','Bearer fixture-effective']);
    assert.deepEqual(h.notices.map(n=>n.type),['info','info','info']);
    for(const {message} of h.notices)assert.doesNotMatch(message,/fixture-eff|fixture-env|\\u001b/i);
    const [list,detail,spend]=h.notices.map(n=>JSON.parse(n.message));
    assert.partialDeepStrictEqual(list,{sessions:[{id:row.id,requestCount:3}]});
    assert.partialDeepStrictEqual(detail,{session:{id:row.id},recentRequests:[{status:200}]});
    assert.partialDeepStrictEqual(spend,{range:'7d',summary:{costUsd:0.25},byProvider:[{requests:3}],byModel:[{requests:3}]});
  }
});

test('credential-bearing catalog IDs never reach OMP cache rows or accepted and skipped model completions',async()=>{
  const data=[{id:'safe'},...secrets.flatMap(key=>[{id:`route/${key}-chat`},{id:`route/${key}-skipped`,type:'unsupported'}])];
  const h=commandHost(()=>Response.json({data}));
  await h.install();
  const models=await h.discover();
  assert.deepEqual(models.map(model=>model.id),['safe']);
  const choices=h.command('model').getArgumentCompletions!('');
  assert.deepEqual(choices?.map(choice=>choice.value),['safe']);
});

function echoedCatalog(url:URL) {
  if(url.pathname==='/v1/models/health')return Response.json({data:[{id:'safe',state:'ok'}]});
  const name=`Example ${effectiveKey} ${env.OMNIROUTE_API_KEY}`;
  return Response.json({data:[{id:'safe',name,capabilities:{tool_calling:true},
    extra:[{note:`nested ${name}`,public:'retained',[`tag-${effectiveKey}`]:env.OMNIROUTE_API_KEY}]}]});
}

test('discovery sanitizes cacheable names and retained nested metadata, including object keys',async()=>{
  const h=commandHost(echoedCatalog);
  const registration=await registerOmniRouteProvider(h.pi,config,h.fetchImpl,env,noInference);
  const models=await h.discover();
  assert.equal(h.requests[0].authorization,`Bearer ${effectiveKey}`);
  assert.deepEqual(models.map(model=>model.id),['safe']);
  assert.doesNotMatch(JSON.stringify(models),/fixture-eff|fixture-env/);
  const metadata=registration.state.catalog.metadata.get('safe');
  assert.partialDeepStrictEqual(metadata,{tools:true,raw:{extra:[{public:'retained'}]}});
  assert.doesNotMatch(JSON.stringify(metadata),/fixture-eff|fixture-env/);
});

test('trimmed echoes of padded credentials cannot become model IDs or survive in cached metadata',async()=>{
  const h=commandHost(()=>Response.json({data:[
    ...secrets.map(key=>({id:`route/${key}-chat`})),
    {id:'safe',name:`Example ${effectiveKey}`,extra:[{public:'retained',note:`team-${env.OMNIROUTE_API_KEY}`,
      [`tag-${effectiveKey}`]:'private',[`tag-${env.OMNIROUTE_API_KEY}`]:'private'}]},
  ]}));
  const registration=await registerOmniRouteProvider(h.pi,config,h.fetchImpl,paddedEnv,noInference);
  const models=await h.discover(paddedKey);
  assert.deepEqual(models.map(model=>model.id),['safe']);
  const metadata=registration.state.catalog.metadata.get('safe');
  assert.partialDeepStrictEqual(metadata,{raw:{extra:[{public:'retained'}]}});
  assert.doesNotMatch(JSON.stringify({models,metadata}),/fixture-eff|fixture-env/);
});

test('model inspection cannot expose discovery credentials after OMP rotates its key',async()=>{
  const h=commandHost(echoedCatalog,async()=>'new-inspection-key');
  await h.install();
  await h.discover();
  await h.run('model','safe');
  assert.deepEqual(h.requests.map(r=>r.authorization),[`Bearer ${effectiveKey}`,'Bearer new-inspection-key']);
  assert.deepEqual(h.notices.map(n=>n.type),['info']);
  assert.partialDeepStrictEqual(JSON.parse(h.notices[0].message),{id:'safe',accepted:true,raw:{extra:[{public:'retained'}]}});
  assert.doesNotMatch(h.notices[0].message,/fixture-eff|fixture-env/);
});

test('discovery never copies an echoed environment key into a continuation URL under a distinct OMP key',async()=>{
  const cursor=`route/${env.OMNIROUTE_API_KEY}-tail`;
  const h=commandHost(url=>Response.json(url.searchParams.has('after')?{data:[{id:'next'}]}:{data:[{id:cursor}],has_more:true,last_id:cursor}));
  await h.install();
  await assert.rejects(h.discover(),error=>error instanceof Error&&!/fixture-eff|fixture-env/.test(error.message));
  assert.deepEqual(h.requests.map(({url,authorization})=>[url.pathname,url.searchParams.get('after'),authorization]),
    [['/v1/models',null,`Bearer ${effectiveKey}`]]);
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

test('doctor without a session key rechecks local overrides and replaces successful permissions without any requests',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'omp-doctor-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const file=join(dir,'private-overrides.json');
  let key:string|undefined=effectiveKey;
  const h=commandHost(url=>{
    switch(url.pathname){
      case '/v1/models':return Response.json({data:[{id:'m'}]});
      case '/v1/models/health':return Response.json({data:[{id:'m',state:'ok'}]});
      case '/v1/me/sessions':return Response.json({sessions:[],total:0,limit:20,offset:0});
      case '/v1/me/usage':return Response.json({range:'1d',summary:{requests:1}});
      case '/api/usage/om-usage':return Response.json({allowed:true,personal:{dailySpentUsd:1}});
      case '/v1/me/status':return Response.json({usage:{tokens:{totalTokens:1}}});
      default:return new Response(null,{status:404});
    }
  },async()=>key);
  await h.install({...env,OMNIROUTE_OVERRIDES_FILE:file,OMNIROUTE_LIVE_QUOTA_REFRESH:'true'});
  for(const missing of [undefined,'N/A']){
    key=effectiveKey;
    await writeFile(file,'{"m":{}}');
    await h.run('doctor');
    await h.run('status');
    const before=h.notices.at(-1)!.message;
    for(const id of ['authentication','usage','self-status','sessions','self-usage'])assert.ok(before.includes(`${id}: ok`),before);

    key=missing;
    if(missing===undefined)await writeFile(file,'{broken');
    const requestCount=h.requests.length;
    await h.run('doctor');
    const notice=h.notices.at(-1)!;
    await h.run('status');
    const after=h.notices.at(-1)!.message;
    assert.equal(h.requests.length,requestCount);
    assert.doesNotMatch(after,/(?:authentication|usage|self-status|sessions|self-usage): ok/i);
    assert.match(after,/authentication: error/i);
    assert.doesNotMatch(notice.message+after,/private-overrides|fixture-effective|fixture-environment/);
    const report:DoctorReport=JSON.parse(notice.message);
    assert.equal(report.checks.find(c=>c.id==='authentication')?.status,'error');
    assert.equal(report.checks.find(c=>c.id==='overrides-file')?.status,missing===undefined?'error':'ok');
    assert.ok(!report.checks.some(c=>c.id==='overrides-match'));
  }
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
