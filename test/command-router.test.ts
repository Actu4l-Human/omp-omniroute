import assert from 'node:assert/strict';
import test from 'node:test';
import type {ExtensionAPI,ExtensionCommandContext} from '@oh-my-pi/pi-coding-agent';
import {installOmniRoute} from '../src/install.ts';
import {createCommandRouter} from '../src/command-router.ts';
import {mapCatalog,readConfig} from '../src/catalog.ts';

const endpoint='http://127.0.0.1:8080/prefix/v1';
const environment={OMNIROUTE_BASE_URL:endpoint,OMNIROUTE_API_KEY:'fixture-catalog-only'};
test('accepting a literal model completion cannot dispatch a query shortlist',async()=>{
  let root!:Command;
  const seen:string[]=[];
  const menu=createCommandRouter({registerCommand(_id:string,command:Command){root=command;}} as ExtensionAPI);
  menu.add('model',{description:'Inspect a model',handler:async(args)=>{seen.push(args);}});
  menu.add('model query',{description:'Query the gateway',handler:async(args)=>{seen.push(`POST ${args}`);}});
  const config=readConfig(environment),catalog=mapCatalog({data:[{id:'query'},{id:'omniroute/query'}]},config);
  menu.connect(async()=>{},config,()=>({catalog,isPrivate:()=>false}));
  for(const literal of ['query','omniroute/query']){
    const choices=root.getArgumentCompletions?.(`model ${literal.slice(0,-1)}`);
    const model=choices?.find(item=>item.label===literal && item.state==='chat');
    assert.equal(model?.value,`model -- ${literal}`);
    await root.handler(model.value,{} as ExtensionCommandContext);
  }
  await root.handler('model query --limit 3',{} as ExtensionCommandContext);
  assert.deepEqual(seen,['-- query','-- omniroute/query','POST --limit 3']);
  const helpers=root.getArgumentCompletions?.('model --')?.map(item=>item.value.trim());
  assert.deepEqual(helpers,['model --','model --health']);
});

test('explicit live quota completion warns about charges even when live refresh is disabled',()=>{
  let root!:Command;
  const menu=createCommandRouter({registerCommand(_id:string,command:Command){root=command;}} as ExtensionAPI);
  menu.add('usage',{description:'Read quota',handler:async()=>{},getArgumentCompletions:()=>[{label:'live',value:'live'}]});
  assert.match(root.getArgumentCompletions?.('usage li')?.[0]?.description??'',/may incur a charge/i);
  assert.deepEqual(menu.decorate('/omniroute usage live'),[{from:0,to:21,s:'warning strong'}]);
});

const optional=Object.fromEntries(['BACKGROUND_JOBS','REMOTE_AGENTS','SESSION_RECOVERY','RETRIEVAL','MEMORY_SETUP',
  'REMOTE_COMPACTION','COMPOSER','WEB_SEARCH','JUDGMENTS','VIDEO','IMAGE_EDIT','MEDIA','ONLINE_TOOLS','JOBS','BATCHES','LEASES']
  .map(name=>[`OMNIROUTE_${name}`,'true']));

type Command=Parameters<ExtensionAPI['registerCommand']>[1];
async function session(env:Record<string,string>){
  const commands=new Map<string,Command>(),inputs:Function[]=[];
  const starters:((event:unknown,ctx:ExtensionCommandContext)=>unknown)[]=[];
  let search:Parameters<ExtensionAPI['registerProvider']>[1]['webSearch'];
  const notes:string[]=[],requests:string[]=[],foreign:string[]=[];
  let credentials=0;
  const pi={on:(event:string,cb:(event:unknown,ctx:ExtensionCommandContext)=>unknown)=>{
    if(event==='input')inputs.push(cb);
    if(event==='session_start')starters.push(cb);
  },registerProvider:(name:string,config:Parameters<ExtensionAPI['registerProvider']>[1])=>{if(name==='omniroute')search=config.webSearch;},
    registerComposerShape:()=>{},
    registerCommand:(id:string,command:Command)=>{assert.ok(!commands.has(id));commands.set(id,command);},
    getCommands:()=>foreign.map(name=>({name,source:'extension'})),
  } as unknown as ExtensionAPI;
  const fetchImpl=async(input:Parameters<typeof fetch>[0])=>{
    requests.push(String(input));
    return Response.json({sessions:[],total:0,offset:0,limit:10});
  };
  await installOmniRoute(pi,env,fetchImpl as typeof fetch,()=>assert.fail('Menu navigation is local'));
  const ctx={mode:'print',hasUI:false,ui:{notify:(message:string)=>notes.push(message)},isIdle:()=>true,
    models:{current:()=>undefined},setInterval:()=>0,clearTimer:()=>{},
    sessionManager:{getSessionId:()=> 'menu-session'},modelRegistry:{getProviderWebSearch:()=>search,
      getApiKeyForProvider:async()=>{credentials++;return 'resolved-fixture';}},
  } as unknown as ExtensionCommandContext;
  const root=commands.get('omniroute')!;
  return {commands,notes,requests,foreign,get credentials(){return credentials;},
    async attach(){for(const start of starters)await start({},ctx);requests.length=0;notes.length=0;credentials=0;},
    async input(event:{source:string;text:string}){
      for(const handler of inputs){
        const result=await handler({type:'input',...event},ctx);
        if(result?.handled)return result;
      }
    },
    complete:(prefix:string)=>root.getArgumentCompletions!(prefix)??[],
    async run(args:string){notes.length=0;await root.handler(args,ctx);return notes.join('\n');},
  };
}

test('one namespaced slash entry exposes only enabled workflows and inert, local help',async()=>{
  for(const env of [{},environment,{...environment,...optional}]){
    const h=await session(env);
    assert.deepEqual([...h.commands.keys()],['omniroute']);
    const topics=h.complete('');
    assert.ok(topics.some(item=>item.value==='help'));
    assert.ok(topics.every(item=>item.description&&!item.inlineAction));
    const values=(prefix:string)=>h.complete(prefix).map(item=>item.value.trim());
    const enabled=Object.hasOwn(env,'OMNIROUTE_MEDIA');
    assert.equal(values('').includes('media'),enabled);
    assert.equal(values('media ').includes('media ocr'),enabled);
    assert.equal(values('memory ').includes('memory index'),enabled);
    assert.equal(values('memory ').includes('memory check'),enabled);
    assert.equal(values('memory search lo').includes('memory search local'),enabled);
    if(enabled)assert.match(h.complete('memory search lo').find(item=>item.value==='memory search local')?.description??'',/no inference/i);
    assert.equal(values('requests ').includes('requests recovery'),enabled);
    const text=await h.run('');
    if(env===environment)assert.match(text,/\/omniroute usage/);
    else if(!enabled)assert.match(text,/\/login omniroute/);
    const help=await h.run('help media');
    assert.equal(help.includes('/omniroute media ocr'),enabled);
    if(!enabled){
      const memory=await h.run('memory check');
      assert.match(memory,/\/memory.*\/settings/);
      assert.doesNotMatch(memory,/\/omniroute memory check/);
      assert.match(await h.run('memory search local'),/\/memory.*\/settings/);
    }
    assert.deepEqual(h.requests,[]);assert.equal(h.credentials,0);
  }
});

test('menu guidance reflects launcher and invalid setup states rather than offering an unavailable login',async()=>{
  for(const {env,expected} of [
    {env:{...environment,OMNIROUTE_API_KEY:'omniroute-no-auth'},expected:/launcher.*temporary credentials/i},
    {env:{OMNIROUTE_API_KEY:'private-fixture-marker'},expected:/disabled.*\/omniroute doctor/i},
  ]){
    const h=await session(env);
    for(const args of ['','help','usage','help usage']){
      const text=await h.run(args);
      assert.match(text,expected);
      assert.doesNotMatch(text,/^Connect with \/login|private-fixture-marker/);
    }
    assert.equal(h.credentials,0);assert.deepEqual(h.requests,[]);
  }
});
test('whole-prefix argument completion preserves nested filters and dispatches through the right session',async()=>{
  const h=await session(environment);
  const values=(prefix:string)=>h.complete(prefix).map(choice=>choice.value);
  assert.ok(values('usage se').some(value=>value.trim()==='usage sessions'));
  assert.deepEqual(values('usage sessions --sort cost --or'),['usage sessions --sort cost --order']);
  assert.deepEqual(values('usage spend 3'),['usage spend 30d']);
  assert.ok(values('model qu').includes('model query'));
  assert.match(await h.run('help model'),/model --health <id>.*no inference/i);
  assert.match(await h.run('help model'),/model -- <literal-id>/i);
  assert.ok(values('setup controls compression o').includes('setup controls compression off'));
  assert.equal(h.credentials,0);assert.deepEqual(h.requests,[]);
  await h.attach();
  await h.run('  usage   sessions  --limit 10 --sort cost --order asc');
  assert.equal(h.credentials,1);assert.equal(h.requests.length,1);
  const url=new URL(h.requests[0]);assert.equal(url.pathname,'/prefix/v1/me/sessions');
  assert.equal(url.searchParams.get('sort'),'cost');assert.equal(url.searchParams.get('order'),'asc');
});

test('leaf suggestions do not advertise unavailable background, remote-agent or message-count actions',async()=>{
  for(const enhanced of ['false','true']){
    const h=await session({...environment,OMNIROUTE_COMPOSER:enhanced,OMNIROUTE_JOBS:'true',OMNIROUTE_BATCHES:'true',OMNIROUTE_VIDEO:'true'});
    const values=(prefix:string)=>h.complete(prefix).map(item=>item.value.trim());
    assert.ok(values('jobs ').includes('jobs start'));
    assert.ok(values('jobs rec').includes('jobs recoveries'));
    assert.ok(values('jobs recovery sta').includes('jobs recovery status'));
    assert.ok(!values('jobs recovery ').includes('jobs recovery watch'));
    assert.ok(values('context count g').includes('context count gateway'));
    for(const topic of ['jobs ','jobs batches ','media video ','context count ']){
      assert.ok(!values(topic).some(value=>/ (?:--background|agent|reattach|watch|messages)$/.test(value)),topic);
    }
  }
  const retrievalOnly=await session({...environment,OMNIROUTE_RETRIEVAL:'true'});
  assert.ok(retrievalOnly.complete('memory search lo').some(item=>item.value==='memory search local'));
  assert.ok(!retrievalOnly.complete('memory ').some(item=>item.value==='memory check'));
  const setupOnly=await session({...environment,OMNIROUTE_MEMORY_SETUP:'true'});
  assert.ok(setupOnly.complete('memory ').some(item=>item.value==='memory check'));
  assert.deepEqual(setupOnly.complete('memory search lo'),[]);
  assert.deepEqual(setupOnly.requests,[]);
  assert.deepEqual(retrievalOnly.requests,[]);
  const enabled=await session({...environment,...optional});
  for(const value of ['jobs watch','jobs recovery watch','jobs agent','jobs reattach','jobs batches watch','media video --background','context count messages']){
    assert.ok(enabled.complete(value).some(item=>item.value.trim()===value),value);
  }
});
test('Fal discovery completion suggests only the verbs, and only when video is enabled',async()=>{
  for(const composer of ['false','true'])for(const video of ['false','true']){
    const h=await session({...environment,OMNIROUTE_COMPOSER:composer,OMNIROUTE_VIDEO:video});
    const values=(prefix:string)=>h.complete(prefix).map(item=>item.value.trim());
    assert.deepEqual(values('media video end'),video==='true'?['media video endpoints','media video endpoint']:[]);
    for(const prefix of ['media video endpoints --l','media video endpoint bytedance/','media video --background end'])
      assert.deepEqual(values(prefix),[]);
    assert.deepEqual(h.requests,[]);
    assert.equal(h.credentials,0);
  }
});
test('Fal cancellation and video drilldown complete with video enabled independently of background jobs',async()=>{
  for(const composer of ['false','true'])for(const video of ['false','true']){
    const h=await session({...environment,OMNIROUTE_COMPOSER:composer,OMNIROUTE_VIDEO:video,OMNIROUTE_BACKGROUND_JOBS:'false'});
    const values=(prefix:string)=>h.complete(prefix).map(item=>item.value.trim());
    assert.deepEqual(values('media video can'),video==='true'?['media video cancel']:[]);
    assert.deepEqual(values('media video cancel 5da'),[]);
    assert.deepEqual(values('media video dri'),video==='true'?['media video drilldown']:[]);
    assert.deepEqual(values('media video drilldown '),[]);
    assert.deepEqual(h.requests,[]);
    assert.equal(h.credentials,0);
  }
});
test('remote batch and file verbs complete only with batches enabled, independently of background jobs',async()=>{
  for(const composer of ['false','true'])for(const batches of ['false','true'])for(const background of ['false','true']){
    const h=await session({...environment,OMNIROUTE_COMPOSER:composer,OMNIROUTE_BATCHES:batches,OMNIROUTE_BACKGROUND_JOBS:background});
    for(const [prefix,expected] of [
      ['jobs batches rem',['jobs batches remote']],
      ['jobs batches f',['jobs batches files']],
      ['jobs batches d',['jobs batches delete','jobs batches delete-file','jobs batches delete-completed']],
    ] as const){
      assert.deepEqual(h.complete(prefix).map(item=>item.value.trim()),batches==='true'?expected:[],prefix);
    }
    assert.deepEqual(h.requests,[]);
    assert.equal(h.credentials,0);
  }
});
test('unknown, unavailable and malformed commands never dispatch a nearby operation or reflect untrusted input',async()=>{
  const h=await session({...environment,OMNIROUTE_LIVE_QUOTA_REFRESH:'true'});
  for(const text of ['usage-live private-marker','media video private-marker','usage live private-marker',
    'status refresh private-marker','status ref private-marker','help private-marker','constructor private-marker',
    '__proto__ private-marker','context compact private-marker','usage\nlive private-marker',
    'requests performance private-marker','requests timeline private-marker','usage reconcile private-marker','usage guard private-marker']){
    const output=await h.run(text);
    assert.match(output,/\/omniroute/);assert.doesNotMatch(output,/private-marker/);
  }
  assert.deepEqual(h.requests,[]);assert.equal(h.credentials,0);
});

test('management-key commands mount only when OMNIROUTE_MANAGEMENT_API=true',async()=>{
  const off=await session({...environment});
  assert.equal(off.complete('usage run').length,0);
  assert.equal(off.complete('route explain').length,0);
  assert.equal(off.complete('route reset').length,0);
  assert.equal(off.complete('online analytics').length,0);
  assert.match(await off.run('route reset codex'),/management API is disabled/);
  assert.deepEqual(off.requests,[]);

  const on=await session({...environment,OMNIROUTE_MANAGEMENT_API:'true'});
  assert.ok(on.complete('usage run').some(item=>item.value==='usage run'));
  assert.ok(on.complete('usage cache-health').some(item=>item.value==='usage cache-health'));
  assert.ok(on.complete('usage combo-health').some(item=>item.value==='usage combo-health'));
  assert.ok(on.complete('usage session-reports').some(item=>item.value==='usage session-reports'));
  assert.ok(on.complete('usage cache-stats').some(item=>item.value==='usage cache-stats'));
  assert.ok(on.complete('route explain').some(item=>item.value==='route explain'));
  assert.ok(on.complete('route reset').some(item=>item.value==='route reset'));
  assert.ok(on.complete('online analytics').some(item=>item.value==='online analytics'));
});

test('migration hints point to enabled equivalents without copying old arguments or executing the new action',async()=>{
  const h=await session({...environment,...optional});
  for(const [old,replacement] of [['last','requests latest'],['refresh','status refresh'],['tokens local','context local'],
    ['tokens messages','context count messages'],['tokens','context count'],['quota','usage pools'],['usage pools','usage pools'],
    ['image-edit','media edit'],['semantic-forget','memory forget'],['video generate','media video']]){
    assert.deepEqual(await h.input({source:'interactive',text:`/omniroute-${old} private-text-789`}),{handled:true},old);
    const note=h.notes.at(-1)!;
    assert.ok(note.includes(`/omniroute ${replacement}`),note);
    assert.match(note,/Nothing sent/);assert.doesNotMatch(note,/private-text-789|generate/);
  }
  assert.deepEqual(h.requests,[]);assert.equal(h.credentials,0);
  const off=await session(environment);
  for(const old of ['video','semantic-forget','tokens messages']){
    assert.deepEqual(await off.input({source:'rpc',text:`/omniroute-${old} secret-789`}),{handled:true},old);
    const note=off.notes.at(-1)!;
    assert.match(note,/\/omniroute help/);
    assert.doesNotMatch(note,/media video|memory forget|count messages|secret-789/);
  }
  assert.equal(off.credentials,0);assert.deepEqual(off.requests,[]);
});

test('old command input is consumed locally, not rerouted or sent as a prompt, without shadowing other owners',async()=>{
  const h=await session(environment);
  for(const source of ['interactive','rpc']){
    assert.deepEqual(await h.input({source,text:'/omniroute-video generate private-marker'}),{handled:true});
    assert.deepEqual(await h.input({source,text:'/omniroute\tmedia video private-marker'}),{handled:true});
    assert.deepEqual(await h.input({source,text:'/omniroute\nusage private-marker'}),{handled:true});
    assert.match(h.notes.at(-1)!,/\/omniroute help/);assert.doesNotMatch(h.notes.at(-1)!,/private-marker/);
  }
  // Prompt templates and file commands need not be present in getCommands().
  h.foreign.push('omniroute-model');
  for(const text of ['/omniroute-other something','/omniroute-review','/omniroute-model something','/omniroute-constructor',
    '/usage','/login omniroute','/omniroute usage','Please explain /omniroute-model'])
    assert.equal(await h.input({source:'interactive',text}),undefined);
  assert.deepEqual(h.requests,[]);assert.equal(h.credentials,0);
});

test('management-key observability commands mount only when OMNIROUTE_MANAGEMENT_API=true',async()=>{
  const off=await session({...environment});
  assert.equal(off.complete('usage run').length,0);
  assert.equal(off.complete('route explain').length,0);
  assert.equal(off.complete('online analytics').length,0);

  const on=await session({...environment,OMNIROUTE_MANAGEMENT_API:'true'});
  assert.ok(on.complete('usage run').some(item=>item.value==='usage run'));
  assert.ok(on.complete('usage cache-health').some(item=>item.value==='usage cache-health'));
  assert.ok(on.complete('usage combo-health').some(item=>item.value==='usage combo-health'));
  assert.ok(on.complete('usage session-reports').some(item=>item.value==='usage session-reports'));
  assert.ok(on.complete('usage cache-stats').some(item=>item.value==='usage cache-stats'));
  assert.ok(on.complete('route explain').some(item=>item.value==='route explain'));
  assert.ok(on.complete('online analytics').some(item=>item.value==='online analytics'));
});
