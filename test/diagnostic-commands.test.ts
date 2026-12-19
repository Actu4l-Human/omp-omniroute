import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {setImmediate} from 'node:timers/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {ExtensionAPI,ExtensionCommandContext,ProviderConfig} from '@oh-my-pi/pi-coding-agent';
import type {Model} from '@oh-my-pi/pi-ai';
import {readConfig} from '../src/catalog.ts';
import {registerDiagnosticCommands} from '../src/commands.ts';
import {createCommandRouter} from '../src/command-router.ts';
import type {DoctorReport} from '../src/doctor.ts';
import {installOmniRoute} from '../src/install.ts';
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

function commandHost(serve:(url:URL)=>Response|Promise<Response>,resolve:(provider:string,id?:string)=>Promise<string|undefined>=async()=>effectiveKey) {
  type Command=Parameters<ExtensionAPI['registerCommand']>[1];
  const commands=new Map<string,Command>();
  const handlers=new Map<string,(event:object,ctx:ExtensionCommandContext)=>unknown>();
  let provider:ProviderConfig;
  const pi={on:(name:string,handler:(event:object,ctx:ExtensionCommandContext)=>unknown)=>handlers.set(name,handler),
    registerCommand:(name:string,command:Command)=>commands.set(name,command),
    registerProvider:(_name:string,value:ProviderConfig)=>{provider=value;}} as unknown as ExtensionAPI;
  const requests:{url:URL;method:string;authorization:string|null;signal?:AbortSignal|null}[]=[];
  const notices:{message:string;type:string}[]=[];
  const ctx={sessionManager:{getSessionId:()=>session},modelRegistry:{getApiKeyForProvider:resolve},models:{current:()=>undefined},
    setInterval:()=>1,clearTimer:()=>{},ui:{setStatus:()=>{},notify:(message:string,type:string)=>notices.push({message,type})}} as unknown as ExtensionCommandContext;
  const fetchImpl:typeof fetch=async(input,init)=>{
    const url=new URL(String(input));
    requests.push({url,method:init?.method??'GET',authorization:new Headers(init?.headers).get('authorization'),signal:init?.signal});
    return serve(url);
  };
  const command=()=>commands.get('omniroute')!;
  let attached=false;
  const emitSession=(type:string)=>{
    if(type==='session_start'||type==='session_switch')attached=true;
    return handlers.get(type)!({type},ctx);
  };
  const run=async(name:string,args='')=>{
    if(!attached && handlers.has('session_switch'))await emitSession('session_switch');
    await command().handler(args?`${name} ${args}`:name,ctx);
  };
  const install=(environment:Record<string,string|undefined>=env)=>installOmniRoute(pi,environment,fetchImpl,noInference);
  const shutdown=()=>emitSession('session_shutdown');
  const discover=(key=effectiveKey)=>provider.fetchDynamicModels!(key);
  return {pi,ctx,fetchImpl,command,run,requests,notices,install,discover,emitSession,shutdown};
}

function harness(serve:Parameters<typeof commandHost>[0],resolve?:Parameters<typeof commandHost>[1],environment:Record<string,string>=env) {
  const {pi,ctx,fetchImpl,command,run,requests}=commandHost(serve,resolve);
  const events:{data:unknown;type?:string}[]=[];
  const owner={binding:Symbol()};
  const diag=registerDiagnosticCommands(createCommandRouter(pi),readConfig(environment),fetchImpl,environment,(_ctx,data,type)=>events.push({data,type}),
    report=>events.push({data:report,type:'recorded'}),()=>owner.binding);
  return {command,run,ctx,requests,events,owner,health:(id:string)=>diag.health(ctx,id)};
}

test('superseding doctor interrupts uncooperative credential resolution without running the stale probes',{timeout:1500},async()=>{
  const started=Promise.withResolvers<void>(),late=Promise.withResolvers<string>();
  let first=true;
  const h=harness(()=>assert.fail('neither diagnostic should probe the gateway'),async()=>{
    if(first){first=false;started.resolve();return late.promise;}
    return undefined;
  });
  const stale=h.run('doctor');
  await started.promise;
  await h.run('doctor');
  await stale;
  late.resolve('stale-private-value');
  await setImmediate();
  assert.deepEqual(h.requests,[]);
  assert.equal(h.events.filter(event=>event.type==='recorded').length,1);
  assert.doesNotMatch(JSON.stringify(h.events),/stale-private-value/);
});

test('a diagnostic can adopt a stable external credential update but never replays probes or trusts a moving store',async()=>{
  for(const unstable of [false,true]){
    const credentials={generation:1};
    const h=harness(()=>Response.json({allowed:true}),async()=>{
      if(unstable || credentials.generation===1)credentials.generation++;
      return effectiveKey;
    });
    Object.assign(h.ctx.modelRegistry,{authStorage:{credentials}});
    await h.run('usage','json');
    assert.deepEqual(h.requests.map(r=>r.authorization),unstable?[]:[`Bearer ${effectiveKey}`]);
  }
});

test('a completed lookup survives an unrelated provider refresh, not a key rotation, without replaying the GET',async()=>{
  for(const command of ['usage','failed-usage','health'])for(const rotated of [false,true]){
    const credentials={generation:1};
    const h=harness(()=>{
      credentials.generation++;
      if(command==='health')return Response.json({data:[{id:'fixture-route',state:'ok'}]});
      if(command==='failed-usage')return new Response('private-upstream',{status:403});
      return Response.json({allowed:true,personal:{dailySpentUsd:2,dailyLimitUsd:5}});
    },async()=>rotated && credentials.generation>1?'replacement-key':effectiveKey);
    Object.assign(h.ctx.modelRegistry,{authStorage:{credentials}});
    if(command==='health'){
      const value=await h.health('fixture-route');
      if(rotated)assert.equal(value,undefined);else assert.match(JSON.stringify(value),/ok/);
    }else{
      await h.run('usage','json');
      if(rotated)assert.deepEqual(h.events,[]);
      else assert.match(JSON.stringify(h.events),command==='usage'?/Personal daily/:/allowUsageCommand/);
      assert.doesNotMatch(JSON.stringify(h.events),/private-upstream|fixture-effective|replacement-key/);
    }
    assert.equal(h.requests.length,1);
  }
});

test('a session, branch or credential change inside a pending key lookup cannot authorize the previous account',async()=>{
  for(const change of ['branch','session','generation','storage']){
    const key=Promise.withResolvers<string>(),started=Promise.withResolvers<void>();
    const credentials={generation:1};
    const h=harness(()=>Response.json({allowed:true}),async()=>{
      if(credentials.generation!==1)return 'replacement-key';
      started.resolve();return key.promise;
    });
    Object.assign(h.ctx.modelRegistry,{authStorage:{credentials}});
    let session='before';
    Object.assign(h.ctx.sessionManager,{branchNavigationRevision:4,getSessionId:()=>session});
    const task=h.run('usage','json');
    await started.promise;
    if(change==='branch')Object.assign(h.ctx.sessionManager,{branchNavigationRevision:5});
    if(change==='session')session='after';
    if(change==='generation')credentials.generation++;
    if(change==='storage')Object.assign(h.ctx.modelRegistry,{authStorage:{credentials:{generation:1}}});
    key.resolve('previous-key');await task;
    assert.equal(h.requests.length,0,change);
    assert.deepEqual(h.events,[],change);
  }
});

test('replacing the provider during credential resolution retires diagnostics and both model reads before dispatch',async()=>{
  for(const [command,id] of [['usage'],['usage spend'],['usage sessions'],['doctor'],['model','fixture'],['model','absent']]){
    let owning=true,reads=0;
    const h=commandHost(()=>Response.json({allowed:true}),async()=>{
      reads++;owning=false;return 'foreign-credential';
    });
    await h.install();
    const original=h.ctx.modelRegistry;
    // An injected host has no SDK source table until it binds the replacement.
    const resolve=original.getApiKeyForProvider;
    original.getApiKeyForProvider=async(...args)=>{
      const answer=await resolve(...args);
      if(!owning)Object.assign(original,{getProviderWebSearch:()=>()=>{}});
      return answer;
    };
    if(command==='model'){
      const fixture=commandHost(()=>Response.json({data:[{id:'fixture'}]}),original.getApiKeyForProvider);
      await fixture.install();await fixture.discover();
      Object.assign(fixture.ctx,{modelRegistry:original});
      const before=fixture.requests.length;await fixture.run('model',id);
      assert.equal(fixture.requests.length,before);
      assert.deepEqual(fixture.notices,[]);
    }else await h.run(command);
    assert.equal(reads,1,command);assert.equal(h.requests.length,0,command);
  }
});

test('candidate exploration never joins a new credential to the previous key’s private catalog',async()=>{
  let key='first-key';
  const h=commandHost(url=>url.pathname.endsWith('/models')?Response.json({data:[{id:'internal-route',owned_by:'combo',type:'chat'}]}):
    Response.json({object:'list',data:[{name:'internal-route',strategy:'priority',models:[]}]}),async()=>key);
  await h.install();await h.discover(key);
  key='second-key';await h.run('route combos','internal-route');
  assert.equal(h.requests.length,1);
  const alert=h.notices.at(-1)?.message??'';
  assert.match(alert,/refresh|credential/i);assert.doesNotMatch(alert,/internal-route|first-key|second-key/);
  await h.discover(key);await h.run('route combos','internal-route');
  assert.equal(h.requests.at(-1)?.url.pathname.endsWith('/combos'),true);
  assert.match(h.notices.at(-1)!.message,/internal-route/);
});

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
  await h.run('usage sessions','--sort cost --order asc --limit 4 --offset 2 --client omp --project example --from 2026-01-01T00:00:00Z --to 2026-01-02T00:00:00Z');
  const [{url}]=h.requests;
  assert.equal(url.pathname,'/v1/me/sessions');
  const params=url.searchParams;
  assert.equal(Date.parse(params.get('from')!),Date.UTC(2026,0,1));
  assert.equal(Date.parse(params.get('to')!),Date.UTC(2026,0,2));
  for(const [name,value] of Object.entries({sort:'cost',order:'asc',limit:'4',offset:'2',client:'omp',project:'example'}))assert.equal(params.get(name),value);
  assert.equal(h.events[0].type,'info');
  assert.partialDeepStrictEqual(h.events[0].data,{limit:4,offset:2,total:3,sessions:[{id:'as_abc'}]});
  const complete=(prefix:string)=>h.command().getArgumentCompletions!(`usage sessions ${prefix}`)?.map(item=>item.value);
  assert.deepEqual(complete('cur'),['usage sessions current']);
  assert.deepEqual(complete('--sort cost --or'),['usage sessions --sort cost --order']);
  assert.deepEqual(complete('--sort cost --order a'),['usage sessions --sort cost --order asc']);
  assert.deepEqual(h.command().getArgumentCompletions!('usage spend pr')?.map(item=>item.value),['usage spend project']);
});

test('session lists reject the whole page when the gateway ignores the requested interval',async()=>{
  for(const lastSeenAt of ['2025-12-31T23:59:59.999Z','2026-01-02T00:00:00.001Z',undefined]){
    const unrelated={...row,id:'as_unrelated',lastSeenAt};
    const h=harness(()=>Response.json({sessions:[row,unrelated],limit:20,offset:0,total:2}));
    await h.run('usage sessions','--from 2026-01-01T00:00:00Z --to 2026-01-02T00:00:00Z');
    assert.deepEqual(h.events.map(event=>event.type),['warning']);
    assert.match(String(h.events[0].data),/filters/i);
    assert.doesNotMatch(JSON.stringify(h.events),/as_unrelated/);
  }
});

test('key spend labels the requested range and warns separately about retention and an unsafe echo',async()=>{
  const h=commandHost(()=>Response.json({range:'private-range-echo',summary:{requests:3,costUsd:0.25},coverage:{truncatedByRetention:true}}));
  await h.install();
  await h.run('usage spend','30d');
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
  await h.run('usage sessions','current');
  await h.run('usage spend','session');
  await h.run('usage spend','project example');
  assert.deepEqual(h.requests.map(({url,authorization})=>[url.pathname,url.searchParams.get('clientSessionId'),url.searchParams.get('project'),authorization]),[
    ['/v1/me/sessions',tag,null,'Bearer fixture-effective'],['/v1/me/sessions',tag,null,'Bearer fixture-effective'],['/v1/me/sessions',null,'example','Bearer fixture-effective'],
  ]);
  for(const request of h.requests)assert.ok(!request.url.href.includes(session));
  for(const event of h.events.slice(1))assert.partialDeepStrictEqual(event.data,{summary:{costUsd:0.25}});
  assert.deepEqual(h.events.map(event=>event.type),['info','info','info']);
});

test('[R19] with interception disabled, session spend labels tagged coverage without querying untagged requests',async()=>{
  const h=harness(url=>{
    const sessions=[row,{...row,id:'as_native',clientSessionId:session,costUsd:3}].filter(s=>s.clientSessionId===url.searchParams.get('clientSessionId'));
    return Response.json({sessions,total:sessions.length,limit:100,offset:0});
  },undefined,{...env,OMNIROUTE_INSPECT_REQUESTS:'false'});
  await h.run('usage spend','session');
  assert.deepEqual(h.requests.map(({url})=>[url.pathname,url.searchParams.getAll('clientSessionId')]),[['/v1/me/sessions',[tag]]]);
  assert.ok(!h.requests[0].url.href.includes(session));
  assert.equal(h.events[0].type,'info');
  const report=h.events[0].data;
  assert.partialDeepStrictEqual(report,{scope:'session',incomplete:false,sessionCount:1,summary:{requests:3,costUsd:0.25}});
  const notes=report.notes.join(' ');
  assert.match(notes,/\b(?:tagged|attributed|attribution)\b/i);
  assert.match(notes,/transcript|interception|untagged|unattributed/i);
});

test('project spend without a name resolves the attributed project before requesting its totals',async()=>{
  const h=harness(()=>Response.json({sessions:[row],total:1,limit:20,offset:0}));
  await h.run('usage spend','project');
  assert.deepEqual(h.requests.map(({url})=>[url.searchParams.get('clientSessionId'),url.searchParams.get('project')]),[
    [tag,null],[null,'example'],
  ]);
  assert.partialDeepStrictEqual(h.events[0].data,{summary:{costUsd:0.25}});
});

test('implicit project spend never copies either credential from the attributed row into another URL',async()=>{
  for(const {key,environment} of credentialCases)for(const secret of secrets){
    const h=harness(()=>Response.json({sessions:[{...row,projectName:`team-${secret}-demo`}],total:1,limit:1,offset:0}),async()=>key,environment);
    await h.run('usage spend','project');
    assert.deepEqual(h.requests.map(({url,authorization})=>[url.pathname,url.searchParams.get('clientSessionId'),url.searchParams.get('project'),authorization]),
      [['/v1/me/sessions',tag,null,`Bearer ${effectiveKey}`]]);
    assert.deepEqual(h.events.map(n=>n.type),['warning']);
    assert.doesNotMatch(JSON.stringify(h.events),/fixture-eff|fixture-env/);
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
    await h.run('usage sessions');
    await h.run('usage sessions',row.id);
    await h.run('usage spend','7d');
    assert.deepEqual(h.requests.map(r=>r.authorization),['Bearer fixture-effective','Bearer fixture-effective','Bearer fixture-effective']);
    assert.deepEqual(h.notices.map(n=>n.type),['info','info','info']);
    for(const {message} of h.notices)assert.doesNotMatch(message,/fixture-eff|fixture-env|\\u001b/i);
    const [list,detail,spend]=h.notices.map(n=>JSON.parse(n.message));
    assert.partialDeepStrictEqual(list,{sessions:[{id:row.id,requestCount:3}]});
    assert.partialDeepStrictEqual(detail,{session:{id:row.id},recentRequests:[{status:200}]});
    assert.partialDeepStrictEqual(spend,{range:'7d',summary:{costUsd:0.25},byProvider:[{requests:3}],byModel:[{requests:3}]});
  }
});

test('credential-bearing catalog IDs never reach OMP cache rows or accepted and skipped model completions',async t=>{
  const data=[{id:'safe'},...secrets.flatMap(key=>[{id:`route/${key}-chat`},{id:`route/${key}-skipped`,type:'unsupported'}])];
  const h=commandHost(()=>Response.json({data}));
  await h.install();
  const models=await h.discover();
  assert.deepEqual(models.map(model=>model.id),['safe']);
  const choices=()=>h.command().getArgumentCompletions!('model ');
  const staticActions=['model query','model --','model --health'];
  assert.deepEqual(choices()?.map(choice=>choice.value.trim()),staticActions,'unbound discovery may offer static actions but no catalog IDs');
  const statuses:string[]=[];
  h.ctx.ui.setStatus=(_id,status)=>{if(status)statuses.push(status);};
  Object.assign(h.ctx,{hasUI:true,mode:'tui',setInterval:()=>1,clearTimer:()=>{}});
  Object.assign(h.ctx.modelRegistry,{refreshDiscoverableProviders:async()=>{await h.discover();}});
  await h.emitSession('session_start');
  t.after(()=>h.shutdown());
  assert.deepEqual(choices()?.map(choice=>choice.value.trim()),[...staticActions,'model safe']);
  for(const secret of secrets)assert.ok(!JSON.stringify([statuses,choices()]).includes(secret));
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

test('removing invisible formatting from a display name cannot reassemble a discovery credential',async()=>{
  for(const symbol of ['\u202E','\u2066','\u200B','\u2028','\u2029','\ud800']){
    const hidden=secrets.map(key=>key.replace('-',`-${symbol}`));
    const name=`Example ${hidden.join(' / ')}`;
    const h=commandHost(url=>url.pathname.endsWith('/health')?Response.json({data:[]}):Response.json({data:[
      {id:'safe',name,extra:{[hidden[0]]:'not-for-display',description:hidden[1],text:'Public\u2066detail'}},
    ]}));
    await h.install();
    const models=await h.discover();
    assert.equal(models[0].name,'Example [redacted] / [redacted] [price unknown]');
    await h.run('model','safe');
    const output=h.notices.at(-1)!.message;
    assert.doesNotMatch(output,/fixture-|not-for-display|[\p{Cf}\u2028\u2029]/u);
    assert.equal(JSON.parse(output).raw.extra.description,'[redacted]');
  }
});
test('model inspection cannot expose discovery credentials after OMP rotates its key',async()=>{
  const h=commandHost(echoedCatalog,async()=>'new-inspection-key');
  await h.install();
  await h.discover();
  await h.run('model','--health safe');
  assert.deepEqual(h.requests.map(r=>r.authorization),[`Bearer ${effectiveKey}`]);
  assert.deepEqual(h.notices.map(n=>n.type),['warning']);
  assert.match(h.notices[0].message,/credential|refresh/i);
  assert.doesNotMatch(h.notices[0].message,/fixture-eff|fixture-env|new-inspection|retained|accepted/);
});

const knownCatalog=()=>Response.json({data:[{id:'known'}]});
const modelRow=(id:string)=>Response.json({id,object:'model',owned_by:'cw'});
const missingMetadata=/No metadata for that selector in the last successful discovery/;

test('literal model IDs bypass both command parsing and provider stripping; only explicit health reads the network for local rows',async()=>{
  const h=commandHost(url=>url.pathname.endsWith('/health')?Response.json({data:[{id:'query',state:'ok'}]}):
    Response.json({data:[{id:'query'},{id:'omniroute/query'},{id:'--health'}]}));
  await h.install();await h.discover();
  for(const id of ['query','omniroute/query','--health']){
    await h.run('model',`-- ${id}`);
    const result=JSON.parse(h.notices.at(-1)!.message);
    assert.equal(result.id,id);
    assert.equal(result.selector,`omniroute/${id}`);
    assert.equal(result.health,undefined);
  }
  for(const args of ['--','--health','-- a/../b','-- ../','-- /a','-- %2f']){
    await h.run('model',args);assert.equal(h.notices.at(-1)!.type,'warning');
  }
  assert.equal(h.requests.length,1);
  await h.run('model','--health -- query');
  assert.equal(JSON.parse(h.notices.at(-1)!.message).health.state,'ok');
  assert.deepEqual(h.requests.slice(1).map(({url,method})=>[method,url.pathname]),[['GET','/v1/models/health']]);
});

test('an escaped absent query is exactly one metadata GET, never a shortlist request',async()=>{
  const h=commandHost(url=>url.pathname==='/v1/models'?knownCatalog():modelRow('query'));
  await h.install();await h.discover();
  await h.run('model','-- query');
  assert.deepEqual(h.requests.slice(1).map(({url,method})=>[method,url.pathname]),[['GET','/v1/models/query']]);
  assert.equal(JSON.parse(h.notices.at(-1)!.message).gateway,'visible');
});

test('a preset preview without an accepted session never runs a credential command or queries the gateway',async()=>{
  let resolves=0;
  const h=commandHost(()=>knownCatalog(),async()=>{resolves++;return effectiveKey;});
  await h.install();
  await h.run('route roles','preview clear');
  assert.equal(resolves,0);assert.deepEqual(h.requests,[]);
  assert.match(h.notices.at(-1)!.message,/refresh|active|unavailable/i);
});

test('a typed model missing from discovery is checked by exact ID with the effective key, without a health probe',async()=>{
  for(const input of ['cw/new-model','omniroute/cw/new-model']){
    const prefixed=input.startsWith('omniroute/');
    const h=commandHost(url=>url.pathname==='/v1/models'?knownCatalog():modelRow('cw/new-model'));
    await h.install();await h.discover(prefixed?'previous-catalog-key':effectiveKey);
    await h.run('model',input);
    assert.deepEqual(h.requests.slice(1).map(({url,method,authorization})=>[method,url.pathname+url.search,authorization]),
      [['GET','/v1/models/cw/new-model',`Bearer ${effectiveKey}`]]);
    assert.equal(h.notices.length,1);
    const [{message,type}]=h.notices;
    assert.equal(type,'warning');
    const report=JSON.parse(message);
    assert.partialDeepStrictEqual(report,{selector:'omniroute/cw/new-model',localCatalog:'absent',gateway:'visible'});
    assert.match(report.message,/did not include it/);
    assert.match(report.guidance,/\/omniroute status refresh/);
    assert.equal(/cached catalog was discovered with a different credential/.test(report.message),prefixed);
    assert.doesNotMatch(message,/previous-catalog-key|fixture-effective|fixture-environment/);
  }
});

test('an exact model lookup names the canonical case and points at the locally discovered ID',async()=>{
  const h=commandHost(url=>url.pathname==='/v1/models'?Response.json({data:[{id:'cw/new'}]}):modelRow('cw/new'));
  await h.install();await h.discover();
  await h.run('model','cw/NEW');
  assert.deepEqual(h.requests.slice(1).map(({url})=>url.pathname),['/v1/models/cw/NEW']);
  const report=JSON.parse(h.notices[0].message);
  assert.partialDeepStrictEqual(report,{gateway:'visible-other-case',canonicalId:'cw/new',guidance:'/omniroute model cw/new'});
  assert.match(report.message,/Use that exact ID/);
});

test('exact lookup distinguishes key-scoped model absence from unsupported routes and temporary failures',async t=>{
  const upstream='private-upstream-detail';
  const errorBody={error:{code:'model_not_found',type:'invalid_request_error',message:upstream}};
  const html=(status:number)=>new Response(`<html>${upstream}</html>`,{status,headers:{'content-type':'text/html'}});
  const cases:[string,()=>Response|Promise<Response>,string,RegExp][]=[
    ['recognized absence',()=>Response.json(errorBody,{status:404}),'not-visible',/model_not_found: this ID is not visible to the current API key/],
    ['404 HTML',()=>html(404),'unchecked',/no exact-model lookup route/],
    ['200 HTML',()=>html(200),'unchecked',/no exact-model lookup route/],
    ['401',()=>Response.json(errorBody,{status:401}),'unchecked',/rejected the credentials/],
    ['403',()=>Response.json(errorBody,{status:403}),'unchecked',/rejected the credentials/],
    ['503',()=>Response.json(errorBody,{status:503}),'unchecked',/unreachable/],
    ['network error',()=>{throw new Error(upstream);},'unchecked',/unreachable/],
    ['timeout',()=>new Promise<Response>(()=>{}),'unchecked',/unreachable/],
    ['non-row JSON',()=>Response.json({object:'list',id:'cw/absent',data:[upstream]}),'unchecked',/not a model row/],
  ];
  for(const [name,serve,state,notice] of cases)await t.test(name,async()=>{
    const h=commandHost(url=>url.pathname==='/v1/models'?knownCatalog():serve());
    await h.install({...env,OMNIROUTE_TIMEOUT_MS:name==='timeout'?'100':'12000'});await h.discover();
    await h.run('model','cw/absent');
    assert.deepEqual(h.requests.slice(1).map(({url})=>url.pathname),['/v1/models/cw/absent']);
    assert.equal(h.notices.length,1);
    const [{message,type}]=h.notices;
    const report=JSON.parse(message);
    assert.equal(type,'warning');
    assert.equal(report.gateway,state);
    assert.match(report.message,notice);
    assert.doesNotMatch(message,/private-upstream-detail|fixture-effective|fixture-environment/);
  });
});

test('exact lookup is skipped for unsafe IDs, speech selectors, and commands without a typed ID',async()=>{
  const h=commandHost(url=>url.pathname==='/v1/models'?knownCatalog():assert.fail(`Unexpected request: ${url.pathname}`));
  await h.install();await h.discover();
  const initial=h.requests.length;
  for(const id of ['health','a%2Fb','a b','..','a/../b','a//b','/a',`cw/${effectiveKey}`,'a'.repeat(513),'omniroute-speech/x']){
    await h.run('model',id);
    assert.equal(h.requests.length,initial,id);
    const notice=h.notices.pop()!;
    assert.equal(notice.type,'warning');
    assert.match(notice.message,missingMetadata);
    assert.doesNotMatch(notice.message,/fixture-effective/);
    if(notice.message.startsWith('{'))assert.equal(Object.hasOwn(JSON.parse(notice.message),'selector'),false);
  }
  await h.run('model');
  assert.equal(h.requests.length,initial);
  assert.match(h.notices[0].message,/Open the interactive picker with no arguments/);
});

test('an exact lookup does not replace the accepted and rejected local catalog reports',async()=>{
  const h=commandHost(url=>{
    if(url.pathname==='/v1/models')return Response.json({data:[{id:'known'},{id:'blocked/x'}]});
    assert.equal(url.pathname,'/v1/models/health');
    return Response.json({data:[]});
  });
  await h.install({...env,OMNIROUTE_EXCLUDE:'blocked/*'});await h.discover();
  await h.run('model','known');
  await h.run('model','blocked/x');
  assert.deepEqual(h.requests.slice(1),[]);
  assert.deepEqual(h.notices.map(({type})=>type),['info','warning']);
  assert.partialDeepStrictEqual(JSON.parse(h.notices[0].message),{id:'known',accepted:true});
  assert.partialDeepStrictEqual(JSON.parse(h.notices[1].message),{id:'blocked/x',accepted:false,rejections:[{reason:'exclude'}]});
});

test('a missing credential does not fall back to the environment key for exact lookup',async()=>{
  const h=commandHost(()=>knownCatalog(),async()=>undefined);
  await h.install();await h.discover();
  await h.run('model','cw/absent');
  assert.deepEqual(h.requests.map(({url})=>url.pathname),['/v1/models']);
  const report=JSON.parse(h.notices[0].message);
  assert.equal(report.gateway,'unchecked');
  assert.match(report.message,/could not resolve an OmniRoute credential/);
  assert.match(report.message,missingMetadata);
});

test('an exact lookup does not report absence if a concurrent catalog refresh published the row',async t=>{
  const id='cw/new-model';
  let listed=false;
  const timers:(()=>Promise<void>)[]=[];
  const h=commandHost(async url=>{
    if(url.pathname==='/v1/models')return listed?Response.json({data:[{id:'known'},{id}]}):knownCatalog();
    assert.equal(url.pathname,`/v1/models/${id}`);
    listed=true;
    await timers[0]();
    return modelRow(id);
  });
  Object.assign(h.ctx,{setInterval:(tick:()=>Promise<void>)=>timers.push(tick),clearTimer:()=>{}});
  Object.assign(h.ctx.modelRegistry,{refreshDiscoverableProviders:async()=>{await h.discover();}});
  await h.install({...env,OMNIROUTE_CATALOG_ALERTS:'false'});
  t.after(()=>h.shutdown());
  await h.emitSession('session_start');
  assert.equal(timers.length,1);
  h.notices.length=0;
  await h.run('model',id);
  assert.deepEqual(h.requests.map(({url})=>url.pathname),['/v1/models',`/v1/models/${id}`,'/v1/models']);
  assert.deepEqual(h.notices,[{type:'warning',message:'A refresh completed while the gateway was checked. Run /omniroute model again.'}]);
});

test('a rotated credential retires an in-flight exact model lookup without publishing its answer or replaying the GET',{timeout:1500},async t=>{
  const entered=Promise.withResolvers<void>(),reply=Promise.withResolvers<Response>();
  let key=effectiveKey;
  const credentials={generation:1};
  const h=commandHost(url=>{
    if(url.pathname==='/v1/models')return knownCatalog();
    entered.resolve();return reply.promise;
  },async()=>key);
  Object.assign(h.ctx.modelRegistry,{authStorage:{credentials}});
  await h.install();await h.discover();
  const pending=h.run('model','cw/absent');
  t.after(async()=>{reply.resolve(modelRow('cw/absent'));await pending;});
  const dispatched=await Promise.race([entered.promise.then(()=>true),pending.then(()=>false)]);
  assert.equal(dispatched,true,'lookup must begin before the credential rotates');
  key='replacement-key';credentials.generation++;
  reply.resolve(modelRow('cw/absent'));
  await pending;
  assert.deepEqual(h.requests.slice(1).map(({url,authorization})=>[url.pathname,authorization]),
    [['/v1/models/cw/absent',`Bearer ${effectiveKey}`]]);
  assert.deepEqual(h.notices,[]);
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
  for(const [name,args] of [['usage sessions','--sort private-text'],['usage sessions','--limit 0'],['usage sessions','--offset -1'],['usage sessions','--from not-a-date'],
    ['usage sessions','current --order sideways'],['usage sessions','as_abc --limit 5'],['usage spend','session private-text'],['usage spend','9d'],['usage','private-text'],['doctor','private-text']]){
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

for(const change of ['binding','wire ID'] as const){
  test(`[AUD-003] doctor does not continue a catalog after a ${change} change`,{timeout:5000},async t=>{
    const entered=Promise.withResolvers<void>(),reply=Promise.withResolvers<void>();
    const h=harness(async url=>{
      if(url.pathname!=='/v1/models'||url.searchParams.has('after'))return Response.json({data:[{id:'next'}]});
      entered.resolve();await reply.promise;
      return Response.json({data:[{id:'m'}],has_more:true,last_id:'m'});
    });
    const pending=h.run('doctor');
    t.after(async()=>{reply.resolve();await Promise.allSettled([pending]);});
    await entered.promise;
    if(change==='binding')h.owner.binding=Symbol();
    else h.ctx.sessionManager.getSessionId=()=> 'rotated-test-session';
    reply.resolve();await pending;
    assert.deepEqual(h.events,[]);
    assert.deepEqual(h.requests.map(({url})=>url.pathname+url.search),['/v1/models?limit=500']);
  });
}

test('[AUD-003] shutdown aborts pending doctor and spend requests without later probes',{timeout:5000},async t=>{
  const entered=Promise.withResolvers<void>(),reply=Promise.withResolvers<void>();
  const h=commandHost(async url=>{
    if(url.pathname!=='/v1/models'&&url.search!=='?range=7d')return new Response(null,{status:404});
    if(h.requests.length===2)entered.resolve();
    await reply.promise;
    return url.pathname==='/v1/models'?Response.json({data:[{id:'m'}]}):Response.json({range:'7d',summary:{requests:1}});
  });
  await h.install({...env,OMNIROUTE_LIVE_QUOTA_REFRESH:'true'});
  const pending=[h.run('doctor'),h.run('usage spend','7d')];
  t.after(async()=>{reply.resolve();await Promise.allSettled(pending);});
  await entered.promise;
  await h.shutdown();
  assert.deepEqual(h.requests.map(({signal})=>signal?.aborted),[true,true]);
  reply.resolve();await Promise.all(pending);
  assert.equal(h.notices.length,0);
  await h.run('status');
  assert.match(h.notices.at(-1)!.message,/permissions: unknown/i);
  assert.deepEqual(h.requests.map(({url})=>url.pathname+url.search).sort(),[
    '/v1/me/usage?range=7d','/v1/models?limit=500',
  ]);
});

for(const stage of ['credentials','catalog GET'] as const){
  test(`[AUD-003] clear without a primary wire ID retires doctor during ${stage}`,{timeout:5000},async t=>{
    const entered=Promise.withResolvers<void>(),reply=Promise.withResolvers<void>();
    const resolvedIds:(string|undefined)[]=[];
    let cleared=false;
    const h=commandHost(async url=>{
      if(url.pathname==='/v1/models'){
        if(stage==='catalog GET'){entered.resolve();await reply.promise;}
        return Response.json({data:[{id:'m'}]});
      }
      if(url.pathname==='/v1/me/usage'&&url.search==='?range=7d')return Response.json({range:'7d',summary:{requests:2}});
      return new Response(null,{status:404});
    },async(_provider,id)=>{
      resolvedIds.push(id);
      if(!cleared&&stage==='credentials'){entered.resolve();await reply.promise;}
      return effectiveKey;
    });
    Object.assign(h.ctx,{setInterval:()=>1,clearTimer:()=>{}});
    await h.install({...env,OMNIROUTE_LIVE_QUOTA_REFRESH:'true'});
    // A switch attaches the real provider without starting an online discovery pass.
    await h.emitSession('session_switch');
    const pending=h.run('doctor');
    t.after(async()=>{reply.resolve();await Promise.allSettled([pending]);await h.shutdown();});
    await entered.promise;
    assert.deepEqual(resolvedIds,[undefined]);
    const catalog=h.requests.find(({url})=>url.pathname==='/v1/models');
    await h.emitSession('session_clear');
    cleared=true;
    const abortedBeforeReply=catalog?.signal?.aborted;
    reply.resolve();await pending;
    const paths=()=>h.requests.map(({url})=>url.pathname+url.search);
    const before=stage==='catalog GET'?['/v1/models?limit=500']:[];
    assert.equal(h.notices.length,0);
    assert.deepEqual(paths(),before);
    if(stage==='catalog GET')assert.equal(abortedBeforeReply,true);
    await h.run('usage spend','7d');
    assert.deepEqual(paths(),[...before,'/v1/me/usage?range=7d']);
    assert.deepEqual(h.notices.map(({type})=>type),['info']);
    assert.partialDeepStrictEqual(JSON.parse(h.notices[0].message),{summary:{requests:2}});
  });
}

test('[AUD-003] a newer doctor with failed credentials retires the old doctor but not project spend',{timeout:5000},async t=>{
  const entered=Promise.withResolvers<void>(),reply=Promise.withResolvers<void>();
  const work:unknown[]=[];
  let noKey=false;
  const h=commandHost(async url=>{
    if(url.pathname==='/v1/models'){
      await reply.promise;
      return Response.json({data:[{id:'m'}]});
    }
    if(url.pathname==='/v1/me/sessions'&&url.searchParams.get('project')==='example'){
      const offset=Number(url.searchParams.get('offset'));
      if(!offset){entered.resolve();await reply.promise;}
      return Response.json({sessions:[{...row,id:`as_${offset}`}],total:2,limit:1,offset});
    }
    return new Response(null,{status:404});
  },async()=>{
    if(noKey)throw new Error('private resolver failure');
    return effectiveKey;
  });
  await h.install({...env,OMNIROUTE_LIVE_QUOTA_REFRESH:'true'});
  t.after(async()=>{reply.resolve();await Promise.allSettled(work);await h.shutdown();});
  await h.emitSession('session_switch');
  const previous=h.run('doctor'),spend=h.run('usage spend','project example');
  work.push(previous,spend);
  await entered.promise;
  const catalog=h.requests.find(({url})=>url.pathname==='/v1/models');
  assert.ok(catalog);
  noKey=true;
  await h.run('doctor');
  const abortedBeforeReply=catalog.signal?.aborted;
  assert.deepEqual(h.notices.map(({type})=>type),['error']);
  const failed:DoctorReport=JSON.parse(h.notices[0].message);
  assert.equal(failed.gateway.permissions.models,'not-tested');
  reply.resolve();await Promise.all(work);
  assert.deepEqual(h.notices.map(({type})=>type),['error','info']);
  assert.partialDeepStrictEqual(JSON.parse(h.notices[1].message),{sessionCount:2,summary:{costUsd:0.5}});
  await h.run('status');
  assert.match(h.notices.at(-1)!.message,/authentication: error/i);
  assert.deepEqual(h.requests.map(({url})=>[url.pathname,url.searchParams.get('offset')]),[
    ['/v1/models',null],['/v1/me/sessions','0'],['/v1/me/sessions','1'],
  ]);
  assert.equal(abortedBeforeReply,true,'the superseded catalog GET must be aborted before its response');
});

test('[AUD-003] a current doctor still starts all default optional requests in parallel',{timeout:5000},async t=>{
  const entered=Promise.withResolvers<void>(),reply=Promise.withResolvers<void>();
  const h=harness(async url=>{
    if(url.pathname==='/v1/models')return Response.json({data:[{id:'m'}]});
    entered.resolve();await reply.promise;
    return new Response(null,{status:404});
  });
  const pending=h.run('doctor');
  t.after(async()=>{reply.resolve();await Promise.allSettled([pending]);});
  await entered.promise;await setImmediate();
  assert.deepEqual(h.requests.map(({url})=>url.pathname).sort(),[
    '/api/usage/om-usage','/v1/me/sessions','/v1/me/usage','/v1/models','/v1/models/health',
  ]);
  reply.resolve();await pending;
  assert.partialDeepStrictEqual(h.events[0],{type:'recorded',data:{modelCount:1}});
});

for(const args of ['project','project example']){
  test(`[AUD-003] retired ${args==='project'?'project attribution':'project pagination'} never sends another GET`,{timeout:5000},async t=>{
    const entered=Promise.withResolvers<void>(),reply=Promise.withResolvers<void>();
    const h=harness(async url=>{
      const offset=Number(url.searchParams.get('offset'));
      if(!offset){entered.resolve();await reply.promise;}
      const lookup=url.searchParams.has('clientSessionId');
      return Response.json({sessions:[{...row,id:`as_${offset}`}],total:lookup?1:2,limit:1,offset});
    });
    const pending=h.run('usage spend',args);
    t.after(async()=>{reply.resolve();await Promise.allSettled([pending]);});
    await entered.promise;
    h.ctx.sessionManager.getSessionId=()=> 'rotated-test-session';
    reply.resolve();await pending;
    assert.deepEqual(h.events,[]);
    assert.deepEqual(h.requests.map(({url})=>[url.pathname,url.searchParams.get('clientSessionId'),url.searchParams.get('project')]),[
      ['/v1/me/sessions',args==='project'?tag:null,args==='project'?null:'example'],
    ]);
  });
}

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
  await h.run('usage spend','project example');
  assert.equal(h.events[0].type,'warning');
  assert.doesNotMatch(String(h.events[0].data),/private-text|fixture-effective|fixture-environment/);
});
