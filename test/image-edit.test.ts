import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {linkSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,realpathSync,renameSync,rmSync,symlinkSync,truncateSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {crc32} from 'node:zlib';
import type {ExtensionAPI,ExtensionCommandContext} from '@oh-my-pi/pi-coding-agent';
import {readConfig} from '../src/catalog.ts';
import {recordCatalogAcceptance} from '../src/catalog-acceptance.ts';
import {readReportedCost} from '../src/cost.ts';
import {maxReferenceImages,registerImageEdit} from '../src/image-edit.ts';
import {imageEditDescriptor,isSupportedImageEditCatalogRow,isSupportedImageEditModelId} from '../src/media-descriptors.ts';
import {runOperation,type Operation} from '../src/operations.ts';
import {RequestHistory} from '../src/history.ts';
import {credentialDigest} from '../src/redaction.ts';
import {projectResultCard,type ResultCardDetails,type ResultCardEmitter} from '../src/result-cards.ts';
import type {Registration} from '../src/registration.ts';

const root='http://127.0.0.1:7890/proxy';
const key='fixture-live-image-key';
const model='openai/gpt-image-1.5';
const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGM4EZDHAAAE8QGHteX2zwAAAABJRU5ErkJggg==';
const webp='UklGRjYAAABXRUJQVlA4ICoAAABwAQCdASoBAAEAAUAmJaACdAFAAAD+3FFB8XL/+oM//1Bn/+oM/TwAAAA=';
const jpeg='/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/9oACAEBAAA/ACv/2Q==';
const wrongMask='iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAAEUlEQVR4nGM8EZDHwMDAwAAACxYBiPJF1uoAAAAASUVORK5CYII=';
const available={id:model,provider:'omniroute',kind:'image',api:'openai-images',baseUrl:`${root}/v1`};
const prompt='keep the fixture color, then crop';
const command=`${model} result.png --image input.png -- ${prompt}`;
const result=()=>Response.json({data:[{b64_json:png}]});

function harness(t:TestContext,serve:(init?:RequestInit)=>Response|Promise<Response>=result,
  options:{cards?:'off'|'on';noLog?:boolean;beforeCard?:()=>void;background?:boolean;charges?:number[]}={}) {
  const cwd=mkdtempSync(join(realpathSync(tmpdir()),'omp-image-edit-'));
  t.after(()=>rmSync(cwd,{recursive:true,force:true}));
  const file=(name:string)=>join(cwd,name);
  const put=(name:string,bytes=png)=>writeFileSync(file(name),Buffer.from(bytes,'base64'),{mode:0o600});
  put('input.png');
  type Command=Parameters<ExtensionAPI['registerCommand']>[1];
  const commands=new Map<string,Command>();
  const events=new Map<string,()=>void>();
  const pi={registerCommand:(name:string,value:Command)=>commands.set(name,value),on:(name:string,fn:()=>void)=>events.set(name,fn)};
  const marks:string[]=[];
  const inspection=new RequestHistory().bind('fixture-session','main');
  const settings={row:{...available},session:'fixture-session',wire:'fixture-wire',binding:inspection.binding,
    owns:true,disabled:false,stale:false,discovery:'ok',listed:true,lastSuccess:1 as number|undefined,
    lastGood:false,lastError:undefined as string|undefined,
    catalogOwner:'openai',catalogRaw:{} as Record<string,unknown>,cwd,confirm:async()=>true,key:async():Promise<string|undefined>=>key};
  const confirms:{title:string;detail:string;initial?:number}[]=[];
  const notices:string[]=[];
  const progress:unknown[][]=[];
  const calls:{url:string;method?:string;redirect?:string;key:string|null;body:unknown}[]=[];
  const ctx={mode:'tui',hasUI:true,cwd,isIdle:()=>true,modelRegistry:{
    getApiKeyForProvider:()=>settings.key(),
    find:(provider:string,id:string)=>provider==='omniroute' && id===settings.row.id && !settings.disabled?settings.row:undefined,
    getProviderDiscoveryState:()=>({provider:'omniroute',optional:false,source:settings.discovery==='cached'?'cache':'provider',
      fetchedAt:1,status:settings.discovery,stale:settings.stale,models:settings.listed?[settings.row.id]:[]}),
    getApiKey:(row:typeof available,id:string)=>{
      assert.equal(row,settings.row);assert.equal(id,settings.wire);
      marks.push('key');return settings.key();
    },
  },sessionManager:{getCwd:()=>settings.cwd,getSessionId:()=>settings.session},ui:{
    notify:(message:string)=>notices.push(message),confirm:(title:string,detail:string,options?:{initialIndex?:number})=>{
      marks.push('confirm');confirms.push({title,detail,initial:options?.initialIndex});return settings.confirm();
    },
    setWorkingMessage:(...args:unknown[])=>progress.push(['working',...args]),
    setStatus:(...args:unknown[])=>progress.push(['status',...args]),
  }} as unknown as ExtensionCommandContext;
  const config=readConfig({OMNIROUTE_BASE_URL:root,OMNIROUTE_RESULT_CARDS:options.cards,OMNIROUTE_NO_LOG:options.noLog?'true':undefined,
    OMNIROUTE_BACKGROUND_JOBS:options.background?'true':undefined});
  const cards:ResultCardDetails[]=[];
  const state={config,catalog:{get metadata(){return new Map([[settings.row.id,{kind:'image',raw:{owned_by:settings.catalogOwner,...settings.catalogRaw}}]]);}},
    get lastSuccess(){return settings.lastSuccess;},get lastGood(){return settings.lastGood;},get lastError(){return settings.lastError;}};
  const provider={ownsSource:(context:ExtensionCommandContext)=>settings.owns && context.modelRegistry===ctx.modelRegistry,
    ownsCatalog:()=>true,get inspection(){return options.background?inspection:{binding:settings.binding};},
    wireSessionId:()=>settings.wire,state,
  } as unknown as Registration;
  recordCatalogAcceptance(provider.state,provider.state.catalog,ctx.modelRegistry);
  const fetchImpl:typeof fetch=async(input,init)=>{
    const headers=new Headers(init?.headers);
    marks.push('post');calls.push({url:String(input),method:init?.method,redirect:init?.redirect,key:headers.get('authorization'),body:JSON.parse(String(init?.body))});
    return serve(init);
  };
  const resultCards:ResultCardEmitter=async(_ctx,details,current,isPrivate)=>{
    options.beforeCard?.();
    if(!current())return false;
    const card=projectResultCard(details,isPrivate);
    if(!card)return false;
    cards.push(card);
    return details.path===card.path;
  };
  const action=registerImageEdit({pi:pi as unknown as ExtensionAPI,add:pi.registerCommand},config,fetchImpl,provider,undefined,
    options.background?(ctx,work)=>runOperation({ctx,provider,fetchImpl,resultCards},work,{background:true}):undefined,
    options.charges?()=>({charge(payload){
      const usd=readReportedCost(payload);
      if(usd!==undefined)options.charges!.push(usd);
    },status(){},saved(){}}):undefined,resultCards);
  const run=(args=command)=>commands.get('media edit')!.handler(args,ctx);
  return {cwd,file,put,notices,progress,cards,ctx,calls,run,settings,confirms,marks,events,action,config,state,files:()=>readdirSync(cwd).sort()};
}

const editInput={model,output:'result.png',images:['input.png'],prompt};

function pricedEdit(costStatus?:string,cost?:string,usage?:Record<string,number>):Response {
  const headers=new Headers();
  if(costStatus!==undefined)headers.set('X-OmniRoute-Cost-Status',costStatus);
  if(cost!==undefined)headers.set('X-OmniRoute-Response-Cost',cost);
  return Response.json({created:123,data:[{b64_json:png}],usage},{headers});
}

test('image edit reports authentication or route permissions without showing rejection details or resubmitting',async t=>{
  const privateDetail=`${prompt} / ${key}`;
  for(const [status,error,hint] of [
    [401,{type:'authentication_error',code:'invalid_api_key',message:privateDetail},/could not authenticate.*HTTP 401.*session API key/i],
    [403,{type:'permission_error',code:'permission_denied',message:`Model "${model}" is not allowed for this API key: ${privateDetail}`},
      /denied this operation.*HTTP 403.*permissions.*model or combo/i],
    [403,{type:'permission_error',code:'blocked_by_key_policy',reason:'connection_allowlist',message:privateDetail},
      /blocked_by_key_policy: connection_allowlist, HTTP 403/],
  ] as const){
    const h=harness(t,()=>Response.json({error},{status}));
    await h.run();
    assert.deepEqual(h.calls.map(({url,method})=>[url,method]),[[`${root}/v1/images/edits`,'POST']]);
    assert.equal(h.confirms.length,1);
    assert.match(h.notices.at(-1)!,hint);
    assert.match(h.notices.at(-1)!,/do not resubmit/i);
    assert.ok(!h.notices.join(' ').includes(prompt) && !h.notices.join(' ').includes(key));
    assert.deepEqual(h.files(),['input.png']);
  }
});

test('image edit records the gateway bill once and leaves an explicitly unpriced edit unknown',async t=>{
  for(const [label,costStatus,cost,usage,expected] of [
    ['known header','known','0.0312500000',undefined,[0.03125]],
    ['known zero','known','0.0000000000',{cost:0.2},[0]],
    ['known bill supersedes provider usage','known','0.1',{cost_in_usd_ticks:200_000_000,cost:0.05},[0.1]],
    ['unknown bill with a stale cost','unknown','0.0000000000',{cost:0.2},[]],
    ['unqualified zero',undefined,'0.0000000000',undefined,[]],
    ['invalid header','known','0.25, 0.5',undefined,[]],
    ['old gateway usage',undefined,undefined,{cost_in_usd_ticks:200_000_000,cost:0.05},[0.02]],
  ] as const)await t.test(label,async t=>{
    const charges:number[]=[];
    const h=harness(t,()=>pricedEdit(costStatus,cost,usage),{charges});
    await h.run();
    assert.equal(h.calls.length,1);
    assert.equal(readFileSync(h.file('result.png')).toString('base64'),png);
    assert.deepEqual(charges,expected);
  });
});

for(const outcome of ['save','HTTP failure','abort'] as const)test(`foreground image edit clears its working label on ${outcome}`,async t=>{
  const dispatched=Promise.withResolvers<AbortSignal>(),reply=Promise.withResolvers<Response>();
  const h=harness(t,init=>{assert.ok(init?.signal);h.progress.push(['POST']);dispatched.resolve(init.signal);return reply.promise;});
  h.settings.confirm=async()=>{h.progress.push(['confirm']);return true;};
  h.ctx.ui.notify=message=>{h.progress.push(['notify']);h.notices.push(message);};
  const work=h.run();
  const pending=[['confirm'],['working','OmniRoute: Image edit …'],['status','omniroute-foreground','OmniRoute: Image edit …'],['POST']];
  try{
    const signal=await Promise.race([dispatched.promise,work.then(()=>assert.fail('Image edit ended before dispatch'))]);
    assert.deepEqual(h.progress,pending);
    assert.equal(h.files().includes('result.png'),false);
    if(outcome==='abort'){
      h.events.get('session_shutdown')!();
      assert.equal(signal.aborted,true);
      await work;
    }
  }finally{
    reply.resolve(outcome==='HTTP failure'?Response.json({}, {status:503}):result());
    await work;
  }
  assert.deepEqual(h.progress,[...pending,['working'],['status','omniroute-foreground',undefined],['notify']]);
  assert.equal(h.calls.length,1);
  if(outcome==='save'){
    assert.deepEqual(h.files(),['input.png','result.png']);
    assert.equal(readFileSync(h.file('result.png')).toString('base64'),png);
    assert.match(h.notices[0],/Image saved to result\.png/);
  }else{
    assert.deepEqual(h.files(),['input.png']);
    assert.match(h.notices[0],outcome==='HTTP failure'?/HTTP 503/:/may have been charged/i);
  }
});

test('image edit cards follow local publication, replacing the save notice without exposing remote IDs',async t=>{
  const h=harness(t,()=>Response.json({data:[{b64_json:png,id:'short-id',request_id:'private-id'}]}),{
    cards:'on',beforeCard:()=>{
      assert.equal(readFileSync(h.file('result.png')).toString('base64'),png);
      h.progress.push(['card']);
    },
  });
  await h.run();
  assert.deepEqual(h.cards.map(({elapsedMs,...card})=>{
    assert.ok(typeof elapsedMs==='number' && Number.isSafeInteger(elapsedMs) && elapsedMs>=0);
    return card;
  }),[{kind:'imageEdit',status:'completed',modelId:model,path:'./result.png',bytes:Buffer.from(png,'base64').length}]);
  assert.deepEqual(h.progress,[['working','OmniRoute: Image edit …'],['status','omniroute-foreground','OmniRoute: Image edit …'],
    ['working'],['status','omniroute-foreground',undefined],['card']]);
  assert.deepEqual(h.notices,[]);

  const privateName=harness(t,()=>Response.json({data:[{b64_json:png,request_id:'short-id'}]}),{cards:'on'});
  await privateName.run(command.replace('result.png','short-id.png'));
  assert.equal(readFileSync(privateName.file('short-id.png')).toString('base64'),png);
  assert.deepEqual(privateName.cards.map(({elapsedMs:_elapsedMs,...card})=>card),[{kind:'imageEdit',status:'completed',modelId:model}]);
  assert.deepEqual(privateName.notices,['Image saved to short-id.png.']);
});

test('native image edit keeps its job completion when a result card replaces the save notice',async t=>{
  const h=harness(t,result,{cards:'on',background:true});
  let outcome:Promise<string>|undefined;
  const controller=new AbortController();
  Object.assign(h.ctx,{startAsyncJob:(_name:string,start:Function)=>{
    outcome=start({signal:controller.signal,reportProgress:async()=>{}});
    return 'native-image-card-job';
  }});
  await h.run(`--background ${command}`);
  assert.ok(outcome);
  assert.match(await outcome,/completed\.$/);
  assert.equal(h.calls.length,1);
  assert.deepEqual(h.progress,[]);
  assert.equal(readFileSync(h.file('result.png')).toString('base64'),png);
  assert.deepEqual(h.cards.map(({elapsedMs:_elapsedMs,...card})=>card),[{kind:'imageEdit',status:'completed',modelId:model,
    path:'./result.png',bytes:Buffer.from(png,'base64').length}]);
  assert.doesNotMatch(JSON.stringify(h.notices),/Image saved/);
});

test('a refused background edit names the local job limit and releases its output before any upload',async t=>{
  const h=harness(t,result,{background:true});
  Object.assign(h.ctx,{startAsyncJob(){throw new Error('private job names');}});
  await h.run(`--background ${command}`);
  assert.equal(h.calls.length,0);
  assert.match(h.notices.at(-1)!,/could not admit.*not submitted.*\/jobs/i);
  assert.doesNotMatch(h.notices.join(' '),/private job names|charged|verify image inputs/i);
  assert.deepEqual(h.files(),['input.png']);
  await h.run(command);
  assert.equal(h.calls.length,1);assert.deepEqual(h.files(),['input.png','result.png']);
});

test('a saved background image keeps its completion when an unrelated credential revision interrupts the card',async t=>{
  const credentials={generation:1};
  const h=harness(t,result,{cards:'on',background:true,beforeCard:()=>{credentials.generation++;}});
  Object.assign(h.ctx.modelRegistry,{authStorage:{credentials}});
  let outcome:Promise<string>|undefined;
  Object.assign(h.ctx,{startAsyncJob:(_name:string,start:Function)=>{
    outcome=start({signal:new AbortController().signal,reportProgress:async()=>{}});
    return 'local-image-job';
  }});
  await h.run(`--background ${command}`);
  assert.ok(outcome);
  assert.match(await outcome,/completed\.$/);
  assert.equal(h.calls.length,1);
  assert.equal(readFileSync(h.file('result.png')).toString('base64'),png);
  assert.deepEqual(h.cards,[]);
  assert.ok(h.notices.includes('Image saved to result.png.'));
});

test('a saved image still reports its location when its model disappears during card delivery',async t=>{
  const h=harness(t,result,{cards:'on',beforeCard:()=>{h.settings.disabled=true;}});
  await h.run();
  assert.deepEqual(h.cards,[]);
  assert.deepEqual(h.notices,['Image saved to result.png.']);
});

test('no-log and changes to the edit credential or branch prevent transcript delivery',async t=>{
  for(const stop of ['no-log','rotation','branch'] as const)await t.test(stop,async t=>{
    let effectiveKey=key;
    const h=harness(t,()=>{
      if(stop==='rotation')effectiveKey='different-key';
      return result();
    },{cards:'on',noLog:stop==='no-log',beforeCard:()=>{
      if(stop==='branch')Object.assign(h.ctx.sessionManager,{branchNavigationRevision:2});
    }});
    Object.assign(h.ctx.sessionManager,{branchNavigationRevision:1});
    h.settings.key=async()=>effectiveKey;
    await h.run();
    assert.equal(readFileSync(h.file('result.png')).toString('base64'),png);
    assert.deepEqual(h.cards,[]);
    if(stop==='branch')assert.deepEqual(h.notices,[]);
  });
});
test('image form rejects timed-out defaults, then asks separately before sending the chosen references',async t=>{
  const h=harness(t);
  const data={...editInput,images:'input.png'};
  Object.assign(h.ctx.ui,{formDialog:async()=>({data,timedOut:true})});
  await h.run('form');assert.deepEqual(h.calls,[]);assert.deepEqual(h.confirms,[]);
  assert.deepEqual(h.progress,[]);
  Object.assign(h.ctx.ui,{formDialog:async()=>({data})});
  await h.run('form');assert.equal(h.confirms.length,1);assert.equal(h.calls.length,1);
  assert.deepEqual(h.progress,[['working','OmniRoute: Image edit …'],['status','omniroute-foreground','OmniRoute: Image edit …'],
    ['working'],['status','omniroute-foreground',undefined]]);
  assert.equal(readFileSync(h.file('result.png')).toString('base64'),png);
});

test('an agent-proposed image edit needs independent local read and paid upload approval even during an active turn',async t=>{
  for(const state of ['success','cancel','abort','queued-cancel']){
    const h=harness(t,result,{cards:'on'});rmSync(h.file('input.png'));h.ctx.isIdle=()=>false;
    const controller=new AbortController();
    let approvals=0,skipped:(()=>void)|undefined;
    const op={ctx:h.ctx,config:h.config,signal:controller.signal,fromTool:true,background:state==='queued-cancel',
      current:()=>!controller.signal.aborted,hash:(value:string)=>credentialDigest(key,h.config.baseUrl,value),
      resultCard:async(details:ResultCardDetails)=>{h.cards.push(details);return true;},
      notify:(text:string)=>h.notices.push(text),confirm:async(_title:string,details:string)=>{
        assert.match(details,/input\.png/);
        if(++approvals===1){h.put('input.png');return true;}
        if(state==='abort')controller.abort();
        return state!=='cancel';
      },perform:async(_label:string,work:()=>Promise<void>,onSkipped:()=>void)=>{
        if(state==='queued-cancel')skipped=onSkipped;
        else await work();
      }} as unknown as Operation;
    await h.action.run(op,editInput);assert.equal(approvals,2);
    assert.equal(h.calls.length,state==='success'?1:0);
    if(state==='success')assert.equal(readFileSync(h.file('result.png')).toString('base64'),png);
    assert.deepEqual(h.progress,[]);
    assert.deepEqual(h.cards,[]);
    if(state==='queued-cancel'){assert.ok(skipped);skipped();h.ctx.isIdle=()=>true;await h.run();assert.equal(h.calls.length,1);}
  }
});

test('a global credential generation change revalidates the exact image key before publishing a paid result',async t=>{
  for(const rotated of [false,true]){
    const credentials={generation:1};
    const h=harness(t,()=>{credentials.generation++;return result();});
    Object.assign(h.ctx.modelRegistry,{authStorage:{credentials}});
    h.settings.key=async()=>rotated && credentials.generation>1?'replacement':key;
    await h.run();
    assert.equal(h.calls.length,1);
    assert.equal(h.files().includes('result.png'),!rotated);
    if(rotated)assert.match(h.notices.at(-1)!,/charged/);
  }
});

test('submits exact model, ordered inline references, PNG mask and edit options only after explicit consent and fresh auth',async t=>{
  const h=harness(t,()=>Response.json({data:[{b64_json:webp}]}));
  mkdirSync(h.file('refs'),{mode:0o700});
  h.put('refs/second image.webp',webp);
  h.put('third.jpg',jpeg);
  h.put('mask.png');
  await h.run(`${model} final.webp --image input.png --image "refs/second image.webp" --image third.jpg --mask mask.png --format webp --compression 0 --quality high --background transparent --size 1536x1024 --input-fidelity high -- ${prompt}`);
  assert.deepEqual(h.marks,['key','confirm','key','post']);
  assert.deepEqual(h.calls,[{url:`${root}/v1/images/edits`,method:'POST',redirect:'error',key:`Bearer ${key}`,body:{
    model,prompt,n:1,images:[{image_url:`data:image/png;base64,${png}`},{image_url:`data:image/webp;base64,${webp}`},{image_url:`data:image/jpeg;base64,${jpeg}`}],
    mask:`data:image/png;base64,${png}`,output_format:'webp',output_compression:0,quality:'high',background:'transparent',size:'1536x1024',input_fidelity:'high',
  }}]);
  assert.match(h.confirms[0].detail,/openai\/gpt-image-1\.5[\s\S]*input\.png[\s\S]*refs\/second image\.webp[\s\S]*mask\.png[\s\S]*final\.webp[\s\S]*charg/i);
  assert.equal(h.confirms[0].initial,1);
  assert.equal(readFileSync(h.file('final.webp')).toString('base64'),webp);
  assert.deepEqual(h.files(),['final.webp','input.png','mask.png','refs','third.jpg']);
});

test('allows 16 references in their original order and supports a GPT Image 2 custom resolution',async t=>{
  const h=harness(t);
  const id='openai/gpt-image-2';
  h.settings.row.id=id;
  await h.run(`${id} result.png --image input.png --input-fidelity high -- ${prompt}`);
  assert.deepEqual(h.confirms,[]);
  const args=Array.from({length:16},(_,i)=>{
    const name=`ref-${i}.png`;
    h.put(name,i===15?wrongMask:png);
    return `--image ${name}`;
  }).join(' ');
  await h.run(`${id} result.png ${args} --size 1536x864 -- ${prompt}`);
  assert.equal(h.calls.length,1);
  assert.deepEqual(h.calls[0].body,{model:id,prompt,n:1,output_format:'png',size:'1536x864',images:[
    ...Array.from({length:15},()=>({image_url:`data:image/png;base64,${png}`})),{image_url:`data:image/png;base64,${wrongMask}`},
  ]});
  assert.equal(readFileSync(h.file('result.png')).toString('base64'),png);
});

test('help, non-TUI and declined consent never upload',async t=>{
  const h=harness(t,result,{cards:'on'});
  await h.run('--help');
  assert.match(h.notices.at(-1)!,/--image.*-- <prompt>/s);
  assert.match(h.notices.at(-1)!,/--mask.*only.*built-in OpenAI/i);
  assert.match(imageEditDescriptor.fields.mask.description,/only.*built-in OpenAI/i);
  for(const mode of ['rpc','acp','print'] as const){h.ctx.mode=mode;await h.run();}
  assert.deepEqual(h.marks,[]);
  h.ctx.mode='tui';
  h.settings.confirm=async()=>{h.progress.push(['confirm']);return false;};
  await h.run();
  assert.deepEqual(h.marks,['key','confirm']);
  assert.deepEqual(h.progress,[['confirm']]);
  assert.deepEqual(h.calls,[]);
  assert.deepEqual(h.files(),['input.png']);
  assert.deepEqual(h.cards,[]);
});

test('refuses wrong routes, unavailable models, stale ownership and incompatible edit options before consent',async t=>{
  const h=harness(t);
  await h.run(command.replace(model,'codex/gpt-image-1.5'));
  await h.run(command.replace(model,'gpt-image-1.5'));
  await h.run(command.replace(model,'openai/gpt-image-2'));
  await h.run(command.replace('result.png','result.jpg').replace('-- ', '--background transparent -- '));
  await h.run(command.replace('-- ','--compression 90 -- '));
  await h.run(command.replace('-- ',`${'--image input.png '.repeat(16)}-- `));
  h.settings.row.kind='chat';await h.run();h.settings.row.kind='image';
  h.settings.stale=true;await h.run();h.settings.stale=false;
  h.settings.catalogOwner='codex';await h.run();h.settings.catalogOwner='openai';
  h.settings.owns=false;await h.run();
  assert.deepEqual(h.marks,[]);
  assert.deepEqual(h.files(),['input.png']);
});

test('a fresh SDK cache projection needs independent successful discovery and exact image membership',async t=>{
  const h=harness(t);
  h.settings.discovery='cached';
  h.settings.lastSuccess=undefined;await h.run();
  h.settings.lastSuccess=1;h.settings.stale=true;await h.run();
  h.settings.stale=false;h.settings.listed=false;await h.run();
  assert.deepEqual(h.marks,[]);
  h.settings.listed=true;await h.run();
  assert.deepEqual(h.marks,['key','confirm','key','post']);
  assert.equal(readFileSync(h.file('result.png')).toString('base64'),png);
});

test('rejects unsafe or invalid local input and an occupied destination before authorizing upload',async t=>{
  const h=harness(t);
  writeFileSync(h.file('malformed.png'),Buffer.from(png,'base64').subarray(0,20));
  h.put('wrong.png',webp);
  h.put('motion.jpg',Buffer.concat([Buffer.from(jpeg,'base64'),Buffer.from('trailing-media')]).toString('base64'));
  await h.run(command.replace('input.png','motion.jpg'));
  assert.match(h.notices.at(-1)!,/single still|trailing/i);
  h.put('oversized.png');truncateSync(h.file('oversized.png'),21*1024*1024);
  mkdirSync(h.file('directory.png'));
  h.put('original.png');linkSync(h.file('original.png'),h.file('hardlink.png'));
  const inputs=['../input.png',h.file('input.png'),'https://invalid.example/input.png','input.png:alternate.png','malformed.png','directory.png','wrong.png','oversized.png','hardlink.png'];
  if(process.platform!=='win32'){
    symlinkSync('input.png',h.file('linked.png'));
    symlinkSync(h.cwd,h.file('linked-dir'));
    inputs.push('linked.png','linked-dir/input.png');
  }
  for(const input of inputs)await h.run(command.replace('input.png',`"${input}"`));
  await h.run(command.replace('-- ','--mask wrong.png -- '));
  h.put('wrong-size.png',wrongMask);
  await h.run(command.replace('-- ','--mask wrong-size.png -- '));
  if(process.platform!=='win32')symlinkSync('missing-target',h.file('result.png'));
  else writeFileSync(h.file('result.png'),'keep');
  await h.run();
  assert.deepEqual(h.marks,[]);
});

test('consent is invalidated when the source, model, session, cwd, credential, input or destination changes',async t=>{
  for(const mutation of ['owner','row','disable','stale','session','binding','cwd','wire','credential','input','output','shutdown','switch','branch','clear'] as const){
    await t.test(mutation,async t=>{
      const h=harness(t);
      h.settings.confirm=async()=>{
        switch(mutation){
          case 'owner':h.settings.owns=false;break;
          case 'row':h.settings.row={...h.settings.row};break;
          case 'disable':h.settings.disabled=true;break;
          case 'stale':h.settings.stale=true;break;
          case 'session':h.settings.session='next-session';break;
          case 'binding':h.settings.binding=Symbol();break;
          case 'cwd':h.settings.cwd=h.file('other-workspace');break;
          case 'wire':h.settings.wire='next-wire';break;
          case 'credential':h.settings.key=async()=> 'different-key';break;
          case 'input':renameSync(h.file('input.png'),h.file('previous.png'));h.put('input.png');break;
          case 'output':writeFileSync(h.file('result.png'),'already here');break;
          case 'shutdown':h.events.get('session_shutdown')!();break;
          case 'switch':h.events.get('session_before_switch')!();break;
          case 'branch':h.events.get('session_before_branch')!();break;
          case 'clear':h.events.get('session_clear')!();break;
        }
        return true;
      };
      await h.run();
      assert.deepEqual(h.calls,[]);
      if(mutation==='output')assert.equal(readFileSync(h.file('result.png'),'utf8'),'already here');
      else assert.ok(!h.files().includes('result.png'));
      assert.ok(!h.files().some(name=>name.startsWith('.omniroute-')));
    });
  }
});

test('lifecycle change during refreshed auth or a posted request cannot authorize publication',async t=>{
  const release=Promise.withResolvers<Response>();
  const posted=Promise.withResolvers<AbortSignal>();
  const h=harness(t,init=>{posted.resolve(init!.signal!);return release.promise;});
  let lookups=0;
  h.settings.key=async()=>{if(++lookups===2)h.settings.owns=false;return key;};
  await h.run();
  assert.deepEqual(h.calls,[]);
  h.settings.owns=true;
  const work=h.run();
  const signal=await Promise.race([posted.promise,work.then(()=>assert.fail('Edit ended before dispatch'))]);
  h.events.get('session_shutdown')!();
  release.resolve(result());
  await work;
  assert.equal(signal.aborted,true);
  assert.deepEqual(h.files(),['input.png']);
  assert.match(h.notices.at(-1)!,/may have been charged.*do not resubmit/i);
});

test('an unresolved post-consent credential lookup is released by session cancellation',async t=>{
  const h=harness(t);
  const pending=Promise.withResolvers<string>();
  const lookup=Promise.withResolvers<void>();
  h.settings.confirm=async()=>{
    h.settings.key=()=>{lookup.resolve();return pending.promise;};
    return true;
  };
  const work=h.run();
  await Promise.race([lookup.promise,work.then(()=>assert.fail('Edit ended before credential refresh'))]);
  h.events.get('session_before_shutdown')!();
  await work;
  pending.resolve(key);
  assert.deepEqual(h.calls,[]);
  assert.deepEqual(h.files(),['input.png']);
});

test('rejects a competing command and never replaces a destination created after submission',async t=>{
  const release=Promise.withResolvers<Response>();
  const posted=Promise.withResolvers<void>();
  const h=harness(t,()=>{posted.resolve();return release.promise;},{cards:'on'});
  const work=h.run();
  await Promise.race([posted.promise,work.then(()=>assert.fail('Edit ended before dispatch'))]);
  await h.run(command.replace('result.png','second.png'));
  writeFileSync(h.file('result.png'),'another writer');
  release.resolve(result());
  await work;
  assert.equal(h.calls.length,1);
  assert.equal(readFileSync(h.file('result.png'),'utf8'),'another writer');
  assert.deepEqual(h.files(),['input.png','result.png']);
  assert.deepEqual(h.cards,[]);
  assert.match(h.notices.at(-1)!,/may have been charged.*do not resubmit/i);
});

type PostedEditChange=(h:ReturnType<typeof harness>)=>void;

async function finishPostedEdit(t:TestContext,change:PostedEditChange){
  const posted=Promise.withResolvers<void>();
  const response=Promise.withResolvers<Response>();
  const h=harness(t,()=>{posted.resolve();return response.promise;});
  const deadline=setTimeout(()=>h.events.get('session_shutdown')!(),2000);
  const work=h.run();
  try{
    await Promise.race([posted.promise,work.then(()=>assert.fail(h.notices.at(-1)??'Edit ended before POST'))]);
    change(h);
  }finally{
    response.resolve(result());
    try{await work;}finally{clearTimeout(deadline);}
  }
  assert.deepEqual(h.calls.map(call=>call.method),['POST']);
  return h;
}

const renewals:Record<string,PostedEditChange>={
  'an equivalent model row replacing the original':h=>{h.settings.row={...h.settings.row};},
  'a refresh failure':h=>{h.settings.lastError='fixture refresh failure';},
  'a last-good catalog':h=>{h.settings.lastGood=true;},
};
for(const [reason,renew] of Object.entries(renewals)){
  test(`[AUD-002] saves one paid result despite ${reason}`,{timeout:5000},async t=>{
    const h=await finishPostedEdit(t,renew);
    assert.deepEqual(h.files(),['input.png','result.png']);
    assert.equal(readFileSync(h.file('result.png')).toString('base64'),png);
    assert.equal(h.notices.length,1);
    assert.match(h.notices[0],/image saved.*result\.png/i);
  });
}

test('[AUD-002] refuses delivery after a real change to the approved route, source or session',{timeout:5000},async t=>{
  const changes:Record<string,PostedEditChange>={
    'model ID':h=>{h.settings.row.id='openai/gpt-image-2';},
    'model API':h=>{h.settings.row.api='openai-completions';},
    'model endpoint':h=>{h.settings.row.baseUrl=`${root}/different/v1`;},
    'catalog owner':h=>{h.settings.catalogOwner='codex';},
    'source owner':h=>{h.settings.owns=false;},
    'source binding':h=>{h.settings.binding=Symbol();},
    'session':h=>{h.settings.session='next-session';},
    'wire session':h=>{h.settings.wire='next-wire';},
    'model removed by disablement':h=>{h.settings.disabled=true;},
  };
  for(const [reason,change] of Object.entries(changes)){
    await t.test(reason,async t=>{
      const h=await finishPostedEdit(t,change);
      assert.deepEqual(h.files(),['input.png']);
      assert.match(h.notices.at(-1)!,/may have been charged.*do not resubmit/i);
    });
  }
});

test('[AUD-002] preserves a destination created during a paid edit despite catalog turnover',{timeout:5000},async t=>{
  const h=await finishPostedEdit(t,h=>{
    h.settings.row={...h.settings.row};
    writeFileSync(h.file('result.png'),'another writer',{flag:'wx',mode:0o600});
  });
  assert.deepEqual(h.files(),['input.png','result.png']);
  assert.equal(readFileSync(h.file('result.png'),'utf8'),'another writer');
  assert.match(h.notices.at(-1)!,/output already exists.*may have been charged.*do not resubmit/i);
});

test('invalid, remote, wrong-format or ambiguous results and gateway errors never download, save, retry or leak the response',async t=>{
  for(const response of [
    ()=>Response.json({data:[{url:'https://invalid.example/private-image-url'}]}),
    ()=>Response.json({data:[{b64_json:png,url:'https://invalid.example/private-image-url'}]}),
    ()=>Response.json({data:[{b64_json:png},{b64_json:png}]}),
    ()=>Response.json({data:[{b64_json:webp}]}),
    ()=>Response.json({data:[{b64_json:png.replace('ggg==','ggh==')}]}),
    ()=>Response.json({data:[{b64_json:Buffer.from(png,'base64').subarray(0,20).toString('base64')}]}),
    ()=>Response.json({error:prompt,key,url:'https://invalid.example/private-error'},{status:500}),
    ()=>{throw new Error(`${key} ${prompt} https://invalid.example/private-error`);},
  ])await t.test(async t=>{
    const h=harness(t,response,{cards:'on'});
    await h.run();
    assert.equal(h.calls.length,1);
    assert.deepEqual(h.files(),['input.png']);
    assert.deepEqual(h.cards,[]);
    assert.match(h.notices.at(-1)!,/may have been charged.*do not resubmit/i);
    assert.doesNotMatch(h.notices.join(' '),/https:|fixture-live-image-key|keep the fixture color|private-error/);
  });
});

test('foreground image edit reads live provider.state.config.noLog instead of launch config',async t=>{
  const h=harness(t,result,{cards:'on',noLog:true});
  assert.equal(h.config.noLog,true);
  // Simulate /omniroute setup controls no-log off replacing provider.state.config immutably
  h.state.config=readConfig({OMNIROUTE_BASE_URL:root,OMNIROUTE_RESULT_CARDS:'on',OMNIROUTE_NO_LOG:'false'});
  await h.run();
  assert.equal(h.calls.length,1);
  assert.equal(h.cards.length,1);
  assert.equal(h.cards[0].kind,'imageEdit');
  assert.equal(h.cards[0].path,'./result.png');
});

test('text-only OpenRouter edits refuse a missing reference before local access or upload approval',async t=>{
  const h=harness(t),id='openrouter/vendor/render';
  h.settings.row.id=id;
  h.settings.catalogOwner='openrouter';
  h.settings.catalogRaw={input_modalities:['text'],supported_endpoints:['image-edits']};
  await h.run(`${id} result.png --image missing.png -- ${prompt}`);
  assert.match(h.notices.at(-1)!,/text.only.*No request sent/i);
  const op={ctx:h.ctx,config:h.config,signal:new AbortController().signal,fromTool:true,current:()=>true,
    notify:(msg:string)=>h.notices.push(msg),confirm:h.ctx.ui.confirm} as unknown as Operation;
  await h.action.run(op,{...editInput,model:id});
  assert.equal(h.notices.length,2);
  assert.match(h.notices.at(-1)!,/text.only.*No request sent/i);
  assert.deepEqual(h.marks,[]);
  assert.deepEqual(h.calls,[]);
  h.settings.catalogRaw={input_modalities:['text','image']};
  await h.run(`${id} result.png --image input.png -- ${prompt}`);
  assert.deepEqual(h.calls.map(call=>call.url),[`${root}/v1/images/edits`]);
});

test('multi-provider image edit supports OpenRouter, Codex, Antigravity, Fal, Leonardo, Adobe Firefly, Syntx, Muse Code and excludes built-in gemini/* unless supported_endpoints declares edits',async t=>{
  for(const [editId,owner] of [
    ['openrouter/krea/k3-edit','openrouter'],
    ['codex/gpt-image-1.5','codex'],
    ['agy/gemini-2.5-flash-image','antigravity'],
    ['fal/flux-pro-edit','fal'],
    ['leonardo/phoenix-edit','leonardo'],
    ['adobe-firefly/firefly-image-3','adobe-firefly'],
    ['firefly/firefly-image-3','adobe-firefly'],
    ['syntx/syntx-edit-v1','syntx'],
    ['stx/syntx-edit-v1','syntx'],
    ['muse-code/muse-edit-1','muse-code'],
  ] as const){
    const h=harness(t);
    h.settings.row.id=editId;
    h.settings.catalogOwner=owner;
    await h.run(`${editId} result.png --image input.png -- ${prompt}`);
    assert.equal(h.calls.length,1,editId);
    assert.equal((h.calls[0].body as {model:string}).model,editId);
    assert.equal(readFileSync(h.file('result.png')).toString('base64'),png);
  }
  // Built-in AI Studio gemini/* and google/* rows without explicit supported_endpoints are rejected.
  for(const [id,owner] of [['gemini/gemini-2.5-flash-image','gemini'],['google/gemini-2.5-flash-image','google']] as const){
    assert.equal(isSupportedImageEditCatalogRow(id,{owned_by:owner}),false,id);
    const h=harness(t);
    h.settings.row.id=id;
    h.settings.catalogOwner=owner;
    await h.run(`${id} result.png --image input.png -- ${prompt}`);
    assert.equal(h.calls.length,0,`${id} must not dispatch without explicit edit endpoint`);
  }
  // Rows explicitly declaring image-edits or images-edits in supported_endpoints remain eligible.
  for(const endpoint of ['image-edits','images-edits'] as const){
    assert.equal(isSupportedImageEditCatalogRow('gemini/gemini-2.5-flash-image',{owned_by:'gemini',supported_endpoints:[endpoint]}),true,endpoint);
    const h=harness(t);
    h.settings.row.id='gemini/gemini-2.5-flash-image';
    h.settings.catalogOwner='gemini';
    h.settings.catalogRaw={supported_endpoints:[endpoint]};
    await h.run(`gemini/gemini-2.5-flash-image result.png --image input.png -- ${prompt}`);
    assert.equal(h.calls.length,1,endpoint);
  }
  assert.equal(isSupportedImageEditCatalogRow('agy/gemini-2.5-flash-image',{owned_by:'antigravity'}),true);
  assert.equal(isSupportedImageEditCatalogRow('agy/gemini-2.5-flash-image',{owned_by:'openai'}),false);
  assert.equal(isSupportedImageEditCatalogRow('firefly/image-3',{owned_by:'adobe-firefly'}),true);
  assert.equal(isSupportedImageEditCatalogRow('firefly/image-3',{owned_by:'openai'}),false);
  assert.equal(isSupportedImageEditCatalogRow('stx/edit-1',{owned_by:'syntx'}),true);
  assert.equal(isSupportedImageEditCatalogRow('stx/edit-1',{owned_by:'openai'}),false);
  assert.equal(isSupportedImageEditCatalogRow('muse-code/edit-1',{owned_by:'muse-code'}),true);
  assert.equal(isSupportedImageEditCatalogRow('muse-code/edit-1',{owned_by:'openai'}),false);
});

test('only verified built-in OpenAI edits can read or upload a mask',async t=>{
  for(const [id,owner] of [
    ['codex/gpt-image-1.5','codex'],['cx/gpt-image-1.5','codex'],
    ['codex/gpt-6.1-sol','codex'],['cx/gpt-6.1-sol','codex'],
    ['codex/gpt-6.1-sol-image','codex'],['cx/gpt-6.1-sol-image','codex'],
    ['openrouter/krea/k3-edit','openrouter'],['openrouter/openai/gpt-image-2','openrouter'],
    ['antigravity/gemini-2.5-flash-image','antigravity'],['ag/gemini-2.5-flash-image','antigravity'],
    ['agy/gemini-2.5-flash-image','antigravity'],['agnes/agnes-image-2.5-flash','agnes'],
    ['my-node/gpt-image-2','openai'],
  ] as const){
    const h=harness(t);
    h.settings.row.id=id;
    h.settings.catalogOwner=owner;
    h.settings.catalogRaw={supported_endpoints:['image-edits'],custom:id.startsWith('my-node/')};
    await h.run(`${id} result.png --image missing.png --mask missing-mask.png -- ${prompt}`);
    assert.match(h.notices.at(-1)!,/--mask.*built-in OpenAI.*No request sent/i,id);
    const op={ctx:h.ctx,config:h.config,signal:new AbortController().signal,fromTool:true,current:()=>true,
      notify:(msg:string)=>h.notices.push(msg),confirm:h.ctx.ui.confirm} as unknown as Operation;
    h.put('mask.png');
    await h.action.run(op,{...editInput,model:id,mask:'mask.png'});
    assert.equal(h.notices.length,2,id);
    assert.match(h.notices.at(-1)!,/--mask.*built-in OpenAI.*No request sent/i,id);
    assert.deepEqual(h.marks,[],id);
    assert.deepEqual(h.calls,[],id);
  }
});

test('a built-in OpenAI mask requires a matching non-custom owner through upload',async t=>{
  const h=harness(t);
  h.put('mask.png');
  const masked=command.replace('-- ','--mask mask.png -- ');
  h.settings.catalogRaw={custom:true,supported_endpoints:['image-edits']};
  await h.run(masked);
  h.settings.catalogRaw={};h.settings.catalogOwner='codex';
  await h.run(masked);
  assert.deepEqual(h.marks,[]);
  h.settings.catalogOwner='openai';
  h.settings.confirm=async()=>{h.settings.catalogRaw={custom:true};return true;};
  await h.run(masked);
  assert.equal(h.confirms.length,1);
  assert.deepEqual(h.calls,[]);
});

test('image edit preflight enforces PNG-only for all codex/* models and provider reference-image caps',async t=>{
  // All codex/* and cx/* image models (including gpt-image-*, gpt-6.1-sol, gpt-5.6-*) reject jpeg/webp and output_compression, accept png.
  for(const codexId of ['codex/gpt-image-1.5','cx/gpt-image-1.5','codex/gpt-6.1-sol','cx/gpt-6.1-sol',
    'codex/gpt-6.1-sol-image','cx/gpt-6.1-sol-image','codex/gpt-5.6-terra','cx/gpt-5.6-luna']){
    const h=harness(t);
    h.settings.row.id=codexId;
    h.settings.catalogOwner='codex';
    for(const badArgs of [
      `${codexId} result.jpg --image input.png -- ${prompt}`,
      `${codexId} result.jpeg --image input.png --format jpeg -- ${prompt}`,
      `${codexId} result.webp --image input.png --format webp --compression 80 -- ${prompt}`,
      `${codexId} result.png --image input.png --compression 80 -- ${prompt}`,
    ]){
      await h.run(badArgs);
    }
    assert.deepEqual(h.marks,[],`expected preflight rejection for ${codexId}`);
    assert.deepEqual(h.calls,[],`expected no POST for ${codexId}`);
    assert.ok(h.notices.some(n=>/codex.*PNG/i.test(n)),codexId);

    // Native structured tool path also rejects non-png for codex/* models.
    const opNotices:string[]=[];
    const op={ctx:h.ctx,config:h.config,signal:new AbortController().signal,fromTool:true,
      current:()=>true,notify:(msg:string)=>opNotices.push(msg),confirm:async()=>true} as unknown as Operation;
    await h.action.run(op,{model:codexId,output:'result.webp',images:['input.png'],prompt,format:'webp',compression:75});
    assert.equal(h.calls.length,0);
    assert.match(opNotices.at(-1)!,/codex.*PNG.*No request sent/i);

    // Valid PNG succeeds and omits output_compression.
    await h.run(`${codexId} result.png --image input.png -- ${prompt}`);
    assert.equal(h.calls.length,1,codexId);
    const body=h.calls[0].body as Record<string,unknown>;
    assert.equal(body.output_format,'png');
    assert.equal(Object.hasOwn(body,'output_compression'),false);
  }

  // Provider-specific reference-image caps: antigravity/ag/agy <= 14, adobe-firefly/firefly <= 4,
  // openrouter/leonardo <= 1, direct lunaroute/lr <= 1.
  for(const [modelId,owner,maxRefs,pattern] of [
    ['antigravity/gemini-2.5-flash-image','antigravity',14,/at most 14 reference images.*No request sent/i],
    ['ag/gemini-2.5-flash-image','antigravity',14,/at most 14 reference images.*No request sent/i],
    ['agy/gemini-2.5-flash-image','antigravity',14,/at most 14 reference images.*No request sent/i],
    ['adobe-firefly/firefly-image-3','adobe-firefly',4,/at most 4 reference images.*No request sent/i],
    ['firefly/firefly-image-3','adobe-firefly',4,/at most 4 reference images.*No request sent/i],
    ['openrouter/krea/k3-edit','openrouter',1,/at most 1 reference image.*No request sent/i],
    ['leonardo/phoenix-edit','leonardo',1,/at most 1 reference image.*No request sent/i],
    ['lunaroute/gpt-image-edit','lunaroute',1,/at most 1 reference image.*single-model route.*No request sent/i],
    ['lr/gpt-image-edit','lunaroute',1,/at most 1 reference image.*single-model route.*No request sent/i],
  ] as const){
    const h=harness(t);
    h.settings.row.id=modelId;
    h.settings.catalogOwner=owner;
    for(let i=1;i<=maxRefs+1;i++)h.put(`ref-${i}.png`);
    const overNames=Array.from({length:maxRefs+1},(_,i)=>`ref-${i+1}.png`);
    const overFlags=overNames.map(n=>`--image ${n}`).join(' ');
    await h.run(`${modelId} result.png ${overFlags} -- ${prompt}`);
    assert.deepEqual(h.marks,[],`expected ${maxRefs+1}-image preflight rejection for ${modelId}`);
    assert.deepEqual(h.calls,[]);
    assert.match(h.notices.at(-1)!,pattern);

    // Native structured tool path also enforces the exact provider cap.
    const opNotices:string[]=[];
    const op={ctx:h.ctx,config:h.config,signal:new AbortController().signal,fromTool:true,
      current:()=>true,notify:(msg:string)=>opNotices.push(msg),confirm:async()=>true} as unknown as Operation;
    await h.action.run(op,{model:modelId,output:'result.png',images:overNames,prompt});
    assert.equal(h.calls.length,0);
    assert.match(opNotices.at(-1)!,pattern);

    // Exact cap succeeds.
    const okFlags=Array.from({length:maxRefs},(_,i)=>`--image ref-${i+1}.png`).join(' ');
    await h.run(`${modelId} result.png ${okFlags} -- ${prompt}`);
    assert.equal(h.calls.length,1,modelId);
    assert.equal(((h.calls[0].body as {images:unknown[]}).images).length,maxRefs);
  }
});

function paddedValidPng(targetBytes:number):Buffer {
  const base=Buffer.from(png,'base64');
  // Insert a valid ancillary tEXt chunk (overhead = 12 bytes: 4 len + 4 type + 4 crc) right before the 12-byte IEND chunk.
  const iendOffset=base.length-12;
  const payloadLen=targetBytes-base.length-12;
  assert.ok(payloadLen>=0,'targetBytes must cover base PNG + 12-byte ancillary chunk frame');
  const chunk=Buffer.alloc(12+payloadLen);
  chunk.writeUInt32BE(payloadLen,0);
  chunk.write('tEXt',4,'latin1');
  chunk.writeUInt32BE(crc32(chunk.subarray(4,8+payloadLen)),8+payloadLen);
  return Buffer.concat([base.subarray(0,iendOffset),chunk,base.subarray(iendOffset)]);
}

test('OmniRoute 3.8.57 image edit enforces syntx/muse-code/custom 1-image caps, Fal FLUX.2 10-image cap, and Codex 20 MiB total reference cap',async t=>{
  assert.equal(maxReferenceImages('gpt-image-1.5'),16);
  assert.equal(maxReferenceImages('combo/image-edit'),16);
  assert.equal(maxReferenceImages('auto/image-edit'),16);
  assert.equal(maxReferenceImages('fal/flux-pro-edit'),16);
  assert.equal(maxReferenceImages('fal-ai/flux-2-pro'),10);
  assert.equal(maxReferenceImages('fal/fal-ai/flux-2-flex'),10);
  assert.equal(maxReferenceImages('fal-ai/flux-2-max'),10);
  assert.equal(maxReferenceImages('syntx/syntx-edit-v1'),1);
  assert.equal(maxReferenceImages('stx/syntx-edit-v1'),1);
  assert.equal(maxReferenceImages('muse-code/muse-edit-1'),1);
  assert.equal(maxReferenceImages('my-node/flux'),1);

  for(const [modelId,owner,raw,maxRefs] of [
    ['syntx/syntx-edit-v1','syntx',{},1],
    ['stx/syntx-edit-v1','syntx',{},1],
    ['muse-code/muse-edit-1','muse-code',{},1],
    ['my-node/flux','my-node',{custom:true,supported_endpoints:['image-edits']},1],
    ['fal-ai/flux-2-pro','fal-ai',{},10],
  ] as const){
    const h=harness(t);
    h.settings.row.id=modelId;
    h.settings.catalogOwner=owner;
    h.settings.catalogRaw=raw;
    for(let i=1;i<=maxRefs+1;i++)h.put(`ref-${i}.png`);

    const overNames=Array.from({length:maxRefs+1},(_,i)=>`ref-${i+1}.png`);
    await h.run(`${modelId} result.png ${overNames.map(n=>`--image ${n}`).join(' ')} -- ${prompt}`);
    assert.deepEqual(h.marks,[],`expected ${maxRefs+1} refs rejected for ${modelId}`);
    assert.deepEqual(h.calls,[]);
    assert.match(h.notices.at(-1)!,new RegExp(`at most ${maxRefs} reference images?.*No request sent`,'i'));

    const okFlags=Array.from({length:maxRefs},(_,i)=>`--image ref-${i+1}.png`).join(' ');
    await h.run(`${modelId} result.png ${okFlags} -- ${prompt}`);
    assert.equal(h.calls.length,1,modelId);
    assert.equal(((h.calls[0].body as {images:unknown[]}).images).length,maxRefs);
  }

  // Codex 20 MiB aggregate decoded reference image cap vs 32 MiB for non-Codex models.
  const tenMib=10*1024*1024;
  const exactHalf=paddedValidPng(tenMib);
  const halfPlusOne=paddedValidPng(tenMib+1);
  assert.equal(exactHalf.byteLength,tenMib);
  assert.equal(halfPlusOne.byteLength,tenMib+1);

  // codex/gpt-image-1.5 rejects 20 MiB + 1 byte before consent, accepts exact 20 MiB.
  {
    const h=harness(t);
    h.settings.row.id='codex/gpt-image-1.5';
    h.settings.catalogOwner='codex';
    writeFileSync(h.file('a.png'),exactHalf,{mode:0o600});
    writeFileSync(h.file('b-over.png'),halfPlusOne,{mode:0o600});
    writeFileSync(h.file('b-exact.png'),exactHalf,{mode:0o600});

    await h.run(`codex/gpt-image-1.5 result.png --image a.png --image b-over.png -- ${prompt}`);
    assert.deepEqual(h.marks,[],'codex/gpt-image-1.5 must reject > 20 MiB total reference images before consent');
    assert.deepEqual(h.calls,[]);

    await h.run(`codex/gpt-image-1.5 result.png --image a.png --image b-exact.png -- ${prompt}`);
    assert.equal(h.calls.length,1,'codex/gpt-image-1.5 must accept exact 20 MiB total reference images');
    assert.equal(((h.calls[0].body as {images:unknown[]}).images).length,2);
  }

  // openai/gpt-image-1.5 still accepts 20 MiB + 1 byte under its 32 MiB aggregate cap.
  {
    const h=harness(t);
    writeFileSync(h.file('a.png'),exactHalf,{mode:0o600});
    writeFileSync(h.file('b-over.png'),halfPlusOne,{mode:0o600});
    await h.run(`openai/gpt-image-1.5 result.png --image a.png --image b-over.png -- ${prompt}`);
    assert.equal(h.calls.length,1,'openai/gpt-image-1.5 keeps 32 MiB aggregate cap');
  }
});

test('Agnes native image edit admits agnes/agnes-image-2.5-flash with 1-2 references and no mask, rejects generation-only 2.0/2.1, and descriptor uses active example',async t=>{
  assert.match(imageEditDescriptor.fields.model.description,/openai\/gpt-image-2\.6-sunburst/);
  assert.doesNotMatch(imageEditDescriptor.fields.model.description,/openai\/gpt-image-1\.5/);

  assert.equal(isSupportedImageEditModelId('agnes/agnes-image-2.5-flash'),true);
  assert.equal(isSupportedImageEditModelId('agnes/agnes-image-2.0-flash'),false);
  assert.equal(isSupportedImageEditModelId('agnes/agnes-image-2.1-flash'),false);
  assert.equal(isSupportedImageEditCatalogRow('agnes/agnes-image-2.5-flash',{owned_by:'agnes',type:'image'}),true);
  assert.equal(isSupportedImageEditCatalogRow('agnes/agnes-image-2.0-flash',{owned_by:'agnes',type:'image'}),false);
  assert.equal(isSupportedImageEditCatalogRow('agnes/agnes-image-2.1-flash',{owned_by:'agnes',type:'image'}),false);
  assert.equal(isSupportedImageEditCatalogRow('agnes/agnes-image-2.0-flash',{owned_by:'agnes',type:'image',supported_endpoints:['image-edits']}),true);
  assert.equal(maxReferenceImages('agnes/agnes-image-2.5-flash'),2);

  const h=harness(t);
  h.settings.row.id='agnes/agnes-image-2.5-flash';
  h.settings.catalogOwner='agnes';
  h.put('ref-2.png');
  h.put('ref-3.png');

  // Rejects 3 references (> 2) before consent or upload
  await h.run(`agnes/agnes-image-2.5-flash result.png --image input.png --image ref-2.png --image ref-3.png -- ${prompt}`);
  assert.deepEqual(h.marks,[]);
  assert.deepEqual(h.calls,[]);
  assert.match(h.notices.at(-1)!,/Agnes.*at most 2 reference images/i);

  // Accepts 2 reference images without mask
  await h.run(`agnes/agnes-image-2.5-flash result.png --image input.png --image ref-2.png -- ${prompt}`);
  assert.equal(h.calls.length,1);
  assert.equal(((h.calls[0].body as {images:unknown[]}).images).length,2);
  assert.equal(readFileSync(h.file('result.png')).toString('base64'),png);
});

test('Leonardo image_ref edits work without local uploads, surface omniroute_image_ref, and enforce model/exclusivity boundaries',async t=>{
  const ref='leonardo:eyJhbGciOiJkaXIiLCJlbmMiOiJBMjU2R0NNIn0..abc.def.ghi';
  const nextRef='leonardo:eyJhbGciOiJkaXIiLCJlbmMiOiJBMjU2R0NNIn0..xyz.123.456';
  const h=harness(t,()=>Response.json({data:[{b64_json:png,omniroute_image_ref:nextRef}]}));
  h.settings.row.id='leonardo/lucid-origin';
  h.settings.catalogOwner='leonardo';

  // Positive: Leonardo accepts --image-ref without local files and reports returned omniroute_image_ref.
  await h.run(`leonardo/lucid-origin result.png --image-ref ${ref} -- ${prompt}`);
  assert.equal(h.calls.length,1);
  assert.deepEqual(h.calls[0].body,{model:'leonardo/lucid-origin',prompt,n:1,image_ref:ref,output_format:'png'});
  assert.equal(readFileSync(h.file('result.png')).toString('base64'),png);
  assert.match(h.notices.at(-1)!,new RegExp(nextRef.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')));

  // Negative: rejects --image-ref combined with --image or on a non-Leonardo model.
  await h.run(`leonardo/lucid-origin conflict.png --image input.png --image-ref ${ref} -- ${prompt}`);
  assert.equal(h.calls.length,1);
  h.settings.row.id='openai/gpt-image-1.5';
  h.settings.catalogOwner='openai';
  await h.run(`openai/gpt-image-1.5 wrong-provider.png --image-ref ${ref} -- ${prompt}`);
  assert.equal(h.calls.length,1);
  assert.match(h.notices.at(-1)!,/Leonardo image models/i);
});

test('Leonardo image edit result cards retain the returned reference in place of a save notice',async t=>{
  const nextRef='leonardo:fixture-Edit._2';
  const h=harness(t,()=>Response.json({data:[{b64_json:png,omniroute_image_ref:nextRef}]}),{cards:'on'});
  h.settings.row.id='leonardo/lucid-origin';
  h.settings.catalogOwner='leonardo';
  await h.run(`leonardo/lucid-origin result.png --image-ref leonardo:fixture-Edit._1 -- ${prompt}`);
  assert.equal(readFileSync(h.file('result.png')).toString('base64'),png);
  assert.deepEqual(h.cards.map(({imageRef})=>imageRef),[nextRef]);
  assert.deepEqual(h.notices,[]);
});

test('result card projection drops malformed or private Leonardo references and omits them on other kinds',()=>{
  const isPrivate=(value:string)=>value.includes('fixture-private');
  for(const [kind,imageRef] of [
    ['imageEdit','not-a-leonardo-reference'],['imageEdit','leonardo:invalid reference'],
    ['imageEdit','leonardo:contains-fixture-private'],['video','leonardo:public-reference'],
  ] as const){
    assert.deepEqual(projectResultCard({kind,status:'completed',imageRef},isPrivate),{kind,status:'completed'});
  }
});

test('image edit shares document-formats WebP VP8X reserved-bit validation',async t=>{
  // Build a minimal WebP with VP8X reserved bit 0x80 set; both validDocument and media edit must refuse it.
  const vp8l=Buffer.from([0x56,0x50,0x38,0x4c,0x06,0x00,0x00,0x00,0x2f,0x00,0x00,0x00,0x00,0x00]);
  const vp8x=Buffer.from([0x56,0x50,0x38,0x58,0x0a,0x00,0x00,0x00,0x80,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00]);
  const body=Buffer.concat([Buffer.from('WEBP','latin1'),vp8x,vp8l]);
  const riff=Buffer.alloc(8);
  riff.write('RIFF',0,'latin1');
  riff.writeUInt32LE(body.byteLength,4);
  const badWebp=Buffer.concat([riff,body]);

  const h=harness(t);
  writeFileSync(h.file('bad.webp'),badWebp,{mode:0o600});
  await h.run(`openai/gpt-image-1.5 out.webp --image bad.webp -- ${prompt}`);
  assert.deepEqual(h.calls,[]);
  assert.match(h.notices.at(-1)!,/single still PNG, JPEG or WebP/i);
});

test('MiniMax H3 image edit routes accept minimax/minimax-cn owners with up to 16 refs while rejecting wrong owners and masks',async t=>{
  assert.equal(isSupportedImageEditCatalogRow('minimax/MiniMax-H3-Image',{owned_by:'minimax',type:'image',input_modalities:['text','image']}),true);
  assert.equal(isSupportedImageEditCatalogRow('minimax-cn/MiniMax-H3-Image-Highspeed',{owned_by:'minimax-cn',type:'image',input_modalities:['text','image']}),true);
  assert.equal(isSupportedImageEditCatalogRow('minimax/MiniMax-H3-Image',{owned_by:'openrouter',type:'image',input_modalities:['text','image']}),false);
  assert.equal(maxReferenceImages('minimax/MiniMax-H3-Image'),16);
  assert.equal(maxReferenceImages('minimax-cn/MiniMax-H3-Image-Highspeed'),16);

  const h=harness(t,()=>Response.json({data:[{b64_json:png}]}));
  h.settings.row.id='minimax/MiniMax-H3-Image';
  h.settings.catalogOwner='minimax';
  writeFileSync(h.file('ref.png'),Buffer.from(png,'base64'),{mode:0o600});
  writeFileSync(h.file('mask.png'),Buffer.from(png,'base64'),{mode:0o600});
  await h.run(`minimax/MiniMax-H3-Image masked.png --image ref.png --mask mask.png -- ${prompt}`);
  assert.deepEqual(h.calls,[]);
  assert.match(h.notices.at(-1)!,/built-in OpenAI GPT Image/i);

  await h.run(`minimax/MiniMax-H3-Image out.png --image ref.png -- ${prompt}`);
  assert.equal(h.calls.length,1);
  assert.equal(readFileSync(h.file('out.png')).toString('base64'),png);
});
