import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,readFile,readdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import {Activity} from '../src/activity.ts';
import {RequestHistory} from '../src/history.ts';
import {createReceipts} from '../src/receipts.ts';
import type {Registration} from '../src/registration.ts';
import {audioActions,audioCommands,parseMultipartMixed} from '../src/audio-tools.ts';
import {asRecord} from '../src/gateway.ts';
import {credentialDigest} from '../src/redaction.ts';
import {mapCatalog,readConfig} from '../src/catalog.ts';
import {recordCatalogAcceptance} from '../src/catalog-acceptance.ts';
import {applyVoiceDefaults} from '../src/voices.ts';
import {runOperation,type Operation,type OperationReport} from '../src/operations.ts';
import type {ResultCardDetails} from '../src/result-cards.ts';

// A 44100 Hz MPEG-1 Layer III frame, 128 kb/s, without padding.
const mp3=Buffer.alloc(417);
mp3.set([0xff,0xfb,0x90,0x64]);
const wav=Buffer.from('524946462600000057415645666d74201000000001000100401f0000803e00000200100064617461020000000000','hex');
// First Ogg page with an OpusHead identification packet; sufficient for container sniffing.
const opusHeader=Buffer.from('4f6767530002000000000000000001000000000000000000000001134f707573486561640101380180bb0000000000','hex');
const inline=(audio:Buffer,format:string)=>({created:123,data:[{format,b64_json:audio.toString('base64')}]});

function fixture(response:unknown,options:{inputs?:string[];file?:Buffer;approved?:boolean;occupied?:boolean;changed?:boolean}={}){
  const calls:{path:string;options:Parameters<Operation['request']>[1]}[]=[];
  const saves:{name:string;data:string|Uint8Array}[]=[];
  const reports:OperationReport[]=[],notices:string[]=[],confirmations:string[]=[],events:string[]=[];
  const inputs=[...(options.inputs??[])];
  let current=true;
  const signal=new AbortController().signal;
  const op={
    signal,current:()=>current,ctx:{mode:'print',hasUI:false},hasSecret:(x:string)=>x.includes('private-token-fixture'),
    safe:(x:unknown,max=160)=>typeof x==='string'?x.replace(/private-token-fixture/g,'[redacted]').replace(/[\x00-\x1f]/g,' ').slice(0,max):'',
    input:async()=>inputs.shift(),
    choose:async(_label:string,choices:readonly string[])=>choices[0],
    notify:(text:string)=>{notices.push(text);},
    report:async(report:OperationReport)=>{reports.push(report);},
    read:async(name:string)=>{events.push(`read:${name}`);return options.file??wav;},
    checkOutput:async(name:string)=>{events.push(`check:${name}`);if(options.occupied)throw new Error('occupied');},
    confirm:async(title:string,description:string,requests?:number)=>{
      events.push('confirm');assert.equal(requests??1,1);confirmations.push(`${title}: ${description}`);return options.approved??true;
    },
    request:async(path:string,optionsForRequest:Parameters<Operation['request']>[1])=>{
      events.push('request');calls.push({path,options:optionsForRequest});if(options.changed)current=false;
      return typeof response==='function'?response(path,optionsForRequest):response;
    },
    save:async(name:string,data:string|Uint8Array)=>{events.push('save');saves.push({name,data});},
  } as unknown as Operation;
  return {op,calls,saves,reports,notices,confirmations,events};
}

function withWorkingUI({op,events}:{op:Operation;events:string[]}){
  Object.assign(op,{ctx:{mode:'tui',hasUI:true,sessionManager:{getSessionId:()=>'audio-session'},ui:{
    setWorkingMessage:(value?:string)=>events.push(`working:${value??'clear'}`),
    setStatus:(key:string,value?:string)=>events.push(`status:${key}:${value??'clear'}`),
  }}});
}

function captureCards(f:{op:Operation;saves:readonly {name:string}[]},delivered=true,onDelivery?:()=>void){
  const cards:ResultCardDetails[]=[];
  f.op.resultCard=async details=>{
    assert.ok(f.saves.some(({name})=>`./${name}`===details.path),'the artifact must be saved before card delivery');
    onDelivery?.();
    cards.push(details);
    return delivered;
  };
  return cards;
}

function assertSavedCard(cards:ResultCardDetails[],expected:ResultCardDetails){
  assert.equal(cards.length,1);
  const {elapsedMs,...card}=cards[0];
  assert.ok(typeof elapsedMs==='number' && Number.isSafeInteger(elapsedMs) && elapsedMs>=0);
  assert.deepEqual(card,expected);
}

function run(name:string,op:Operation,args=''){
  const command=audioCommands.find(command=>command.name===`media ${name}`);
  assert.ok(command);
  return command.run(op,args);
}

test('native sound, translation and music require specific consent, share validated inputs, and deliver only a file receipt',async()=>{
  for(const [verb,model,params,reply,path] of [
    ['sound','eleven_text_to_sound_v3',{prompt:'private thunder',output:'storm.mp3'},mp3,'sound-generation'],
    ['music','vertex/lyria-002',{prompt:'private symphony',output:'piece.wav'},{data:[{b64_json:wav.toString('base64'),format:'wav'}]},'music/generations'],
    ['translate','openai/whisper-1',{input:'clip.wav',output:'reply.txt'},{text:'private response'},'audio/translations'],
  ] as const){
    const action=audioActions.find(a=>a.name===`omniroute_${verb}`)!;
    for(const approved of [true,false]){
      const h=fixture(reply,{approved});
      withWorkingUI(h);
      let deferred:(()=>Promise<void>)|undefined;
      Object.assign(h.op,{config:{media:true},fromTool:true,resultCard:async()=>assert.fail('audio tools must not send transcript cards'),
        perform:async(_name:string,work:()=>Promise<void>)=>{deferred=work;}});
      await action.run(h.op,{model,...params});
      assert.equal(h.calls.length,0);assert.equal(h.confirmations.length,1);
      assert.equal(!!deferred,approved);
      if(approved){
        await deferred!();assert.deepEqual(h.calls.map(row=>row.path),[path]);
        assert.equal(h.saves[0].name,params.output);
        assert.equal(h.notices.length,1);
        assert.doesNotMatch(h.notices.join(' '),/private/);
      }
      assert.ok(!h.events.some(event=>/^(working|status):/.test(event)));
    }
  }
});

test('saved speech preferences are scoped to the listing, model, credential and gateway; favorites never become defaults',async()=>{
  const f=fixture({voices:[{voice_id:'v_01',name:'Narrator',preview_url:'private link'}]});
  const config=readConfig({OMNIROUTE_BASE_URL:'https://fixture.invalid/v1',OMNIROUTE_MEDIA:'true'});
  const id='elevenlabs/example',key='voice-fixture-key';
  const catalog=()=>mapCatalog({data:[{id,type:'audio',subtype:'transcription'},{id,type:'audio',subtype:'speech',owned_by:'elevenlabs'},
    {id:'fishaudio/another',type:'audio',subtype:'speech',owned_by:'fishaudio'}]},config);
  let stored:unknown;
  const store={read:async()=>stored,write:async()=>{},update:async(_name:string,change:(value:unknown)=>unknown)=>{stored=change(stored);}};
  Object.assign(f.op,{config,catalog:catalog(),catalogCurrent:()=>true,store,hash:(value:string)=>credentialDigest(key,config.baseUrl,value),refresh:async()=>true});
  const defaults=async(auth=key,url=config.baseUrl)=>{const rows=catalog();await applyVoiceDefaults(rows,store,auth,url);return rows.models.filter(m=>m.voice);};
  await run('voices',f.op,'favourite elevenlabs');assert.equal((await defaults()).length,0);
  await run('voices',f.op,'favourites');assert.match(JSON.stringify(f.reports),/v_01/);
  await run('voices',f.op,'default elevenlabs');
  assert.deepEqual((await defaults()).map(m=>[m.id,m.kind,m.voice]),[[id,'tts','v_01']]);
  assert.equal((await defaults('other-key')).length,0);assert.equal((await defaults(key,'https://other.invalid/v1')).length,0);
  assert.doesNotMatch(JSON.stringify(stored),/private link|Narrator|voice-fixture-key/);
  await run('voices',f.op,'clear');assert.equal((await defaults()).length,0);
  assert.equal(f.calls.every(row=>row.path==='voices'),true);
});

test('the native voice menu keeps preferences local and separates selection from speech generation',async()=>{
  const f=fixture({voices:[{voice_id:'reader',name:'Narrator'}]});
  const pasted:string[]=[],seen:string[][]=[];
  const queue=[/favourites/i,/insert/i,/elevenlabs/,/reader/,/no such choice/];
  Object.assign(f.op,{interactive:true,ctx:{mode:'tui',hasUI:true,ui:{supportsEditor:true,pasteToEditor:(text:string)=>pasted.push(text)}},
    store:{read:async()=>[],update:async()=>assert.fail('no preference change approved')},
    hash:(value:string)=>value,catalogCurrent:()=>false,choose:async(_title:string,options:string[])=>{
      seen.push(options);const expected=queue.shift()!;return options.find(option=>expected.test(option));
    }});
  await run('voices',f.op);
  assert.match(f.reports[0].title,/favourites/);assert.deepEqual(f.calls,[]);
  assert.ok(!seen[0].some(row=>/set.*default/i.test(row)));
  await run('voices',f.op);
  await run('voices',f.op);
  assert.deepEqual(pasted,['"voice_id": "reader"']);
  assert.deepEqual(f.calls.map(c=>c.path),['voices']);
  assert.deepEqual(f.confirmations,[]);
});

test('voice defaults offer only verified speech vendors, with no voice lookup for unsupported or stale targets',async()=>{
  const config=readConfig({OMNIROUTE_BASE_URL:'https://voice.invalid/v1',OMNIROUTE_MEDIA:'true'});
  const f=fixture({items:[{_id:'fish_voice',title:'Reader',type:'tts'}]},{approved:false});
  const catalog=mapCatalog({data:[{id:'el/not-speech',type:'audio',subtype:'transcription',owned_by:'elevenlabs'},
    {id:'fish/sample',type:'audio',subtype:'speech',owned_by:'fishaudio'}]},config);
  let fresh=true;
  const choices:string[][]=[];
  Object.assign(f.op,{config,catalog,interactive:true,catalogCurrent:()=>fresh,ctx:{mode:'tui',hasUI:true,ui:{}},
    store:{update:async()=>assert.fail('no consent')},choose:async(_title:string,rows:string[])=>{
      choices.push(rows);return choices.length===1?rows.find(label=>/set.*default/i.test(label)):rows[0];
    }});
  await run('voices',f.op);
  assert.deepEqual(choices[1],['fishaudio']);
  assert.deepEqual(f.calls.map(c=>c.path),['providers/fishaudio/voices']);
  assert.match(f.confirmations[0],/fish\/sample/);
  await run('voices',f.op,'default elevenlabs');
  fresh=false;
  await run('voices',f.op,'default fishaudio');
  assert.equal(f.calls.length,1);
  assert.match(f.notices.join(' '),/speech|catalog/);
});

test('dismissing voice actions or losing interactive authority before choosing a provider makes no request',async()=>{
  for(const rotated of [false,true]){
    const f=fixture({voices:[]});
    Object.assign(f.op,{interactive:true,ctx:{mode:'tui',hasUI:true,ui:{supportsEditor:false}},choose:async(_title:string,options:string[])=>{
      if(!rotated)return;
      Object.assign(f.op,{interactive:false});
      return options[0];
    }});
    await run('voices',f.op);
    assert.deepEqual(f.calls,[]);assert.deepEqual(f.reports,[]);
  }
});

test('translation uploads only a validated multipart audio file and privately saves English text',async()=>{
  const f=fixture({text:'Good morning.\nCafé on the corner.',language:'es',extra:'unrelated gateway data'},
    {inputs:['recordings/My audio.wav','english.txt']});
  withWorkingUI(f);
  const cards=captureCards(f);
  await run('translate',f.op,'groq/whisper-large-v3');
  assert.deepEqual(f.events,['read:recordings/My audio.wav','check:english.txt','confirm','request','save']);
  assert.equal(f.calls[0]?.path,'audio/translations');
  const options=f.calls[0]?.options;
  assert.equal(options?.method,'POST');
  assert.equal(options?.response,'json');
  const body=options?.body;
  assert.ok(body instanceof FormData);
  assert.equal(body.get('model'),'groq/whisper-large-v3');
  assert.equal(body.get('response_format'),'json');
  assert.equal(body.has('language'),false);
  const file=body.get('file');
  assert.ok(file instanceof File);
  assert.equal(file.name,'audio.wav');
  assert.equal(file.type,'audio/wav');
  assert.deepEqual(Buffer.from(await file.arrayBuffer()),wav);
  assert.match(f.confirmations[0],/groq\/whisper-large-v3/);
  assert.match(f.confirmations[0],/\b46 bytes\b/);
  assert.match(f.confirmations[0],/charg/i);
  assert.deepEqual(f.saves,[{name:'english.txt',data:'Good morning.\nCafé on the corner.'}]);
  assertSavedCard(cards,{kind:'translation',status:'completed',modelId:'groq/whisper-large-v3',path:'./english.txt',
    bytes:Buffer.byteLength('Good morning.\nCafé on the corner.')});
  assert.deepEqual(f.notices,[]);
  assert.doesNotMatch(JSON.stringify([f.reports,f.confirmations]),/Good morning|unrelated gateway data|recordings/);
});

test('translation rejects an audio extension that does not match the bytes before requesting approval',async()=>{
  const f=fixture({text:'unused'},{inputs:['note.wav','english.txt'],file:mp3});
  await run('translate',f.op,'openai/whisper-1');
  assert.deepEqual(f.events,['read:note.wav']);
  assert.match(f.notices.join(' '),/format|match/i);
});

test('translation sends .opus bytes as Ogg for Whisper-compatible endpoints',async()=>{
  const f=fixture({text:'Hello'},{inputs:['recording.opus','translation.txt'],file:opusHeader});
  await run('translate',f.op,'openai/whisper-1');
  const body=f.calls[0]?.options?.body;
  assert.ok(body instanceof FormData);
  const file=body.get('file');
  assert.ok(file instanceof File);
  assert.equal(file.name,'audio.ogg');
  assert.equal(file.type,'audio/ogg');
  assert.deepEqual(Buffer.from(await file.arrayBuffer()),opusHeader);
});

test('translation refuses a transcript containing terminal control sequences without showing the reply',async()=>{
  const f=fixture({text:'\x1b]private-reply\x07'},{inputs:['recording.wav','english.txt']});
  await run('translate',f.op,'openai/whisper-1');
  assert.deepEqual(f.events,['read:recording.wav','check:english.txt','confirm','request']);
  assert.match(f.notices.join(' '),/translation/);
  assert.doesNotMatch(f.notices.join(' '),/private-reply/);
});

test('voice commands use read-only provider routes and expose only approved voice fields',async()=>{
  const eleven=fixture({voices:[{voice_id:'ev_123',name:'Narrator',preview_url:'https://example.org/private',
    category:'premade',samples:[{file_name:'private-audio.wav'}]},{voice_id:'private-token-fixture',name:'Do not show'}]});
  await run('voices',eleven.op,'elevenlabs');
  assert.equal(eleven.calls[0].path,'voices');
  assert.equal(eleven.calls[0].options?.method??'GET','GET');
  assert.deepEqual(eleven.reports[0].rows.map(row=>row.cells),[['Narrator','ev_123']]);
  assert.doesNotMatch(JSON.stringify(eleven.reports),/private|Do not show|https:/);
  const fish=fixture({total:101,items:[{_id:'fish_456',type:'tts',title:'Reader',
    cover_image:'https://example.org/private',author:{nickname:'Not a voice field'}},{_id:'music',type:'svc',title:'Not a TTS voice'}]});
  await run('voices',fish.op,'fishaudio 2');
  assert.equal(fish.calls[0].path,'providers/fishaudio/voices');
  assert.equal(fish.calls[0].options?.method??'GET','GET');
  assert.deepEqual(fish.calls[0].options?.query,{page_number:'2',page_size:'50'});
  assert.deepEqual(fish.reports[0].rows.map(row=>row.cells),[['Reader','fish_456']]);
  assert.match(fish.reports[0].notes?.join(' ')??'',/omniroute media voices fishaudio 3\b/);
  assert.doesNotMatch(JSON.stringify(fish.reports),/private|nickname|https:/);
  assert.deepEqual([...eleven.events,...fish.events],['request','request']);
});

test('voice selection pastes only the chosen voice ID, never a preview, vendor instructions or a paid speech call',async()=>{
  const f=fixture({voices:[{voice_id:'other',name:'A'},{voice_id:'voice_2',name:'Untrusted text',preview_url:'https://bad.invalid/'}]});
  const inserted:string[]=[];
  Object.assign(f.op,{ctx:{hasUI:true,mode:'tui',ui:{supportsEditor:true,pasteToEditor:(text:string)=>inserted.push(text)}},
    choose:async(_label:string,options:string[])=>options.find(o=>o.includes('voice_2'))});
  await run('voices',f.op,'pick elevenlabs');
  assert.deepEqual(inserted,['\"voice_id\": \"voice_2\"']);
  assert.deepEqual(f.calls.map(c=>c.path),['voices']);assert.deepEqual(f.saves,[]);
});

test('unsafe voice arguments and URL-only music routes cannot issue any requests',async()=>{
  const f=fixture(null);
  await run('voices',f.op,'fishaudio 1e2');
  await run('voices',f.op,'fishaudio clone');
  await run('music',f.op,'kie/suno-v4.0');
  assert.deepEqual(f.events,[]);
  assert.match(f.notices.join(' '),/voices/);
  assert.match(f.notices.join(' '),/inline music/i);
});

test('music asks MiniMax for inline MP3 instead of the default URL',async()=>{
  const f=fixture(inline(mp3,'mp3'),{inputs:['A small chamber quartet','song.mp3']});
  withWorkingUI(f);
  const notify=f.op.notify;
  f.op.notify=(...args)=>{f.events.push('notice');notify(...args);};
  await run('music',f.op,'minimax/music-3.0');
  assert.deepEqual(f.events,['check:song.mp3','confirm','working:OmniRoute: Music generation …',
    'status:omniroute-foreground:OmniRoute: Music generation …','request','save','working:clear','status:omniroute-foreground:clear','notice']);
  assert.deepEqual(f.notices,['Music saved to song.mp3.']);
  assert.equal(f.calls[0].path,'music/generations');
  assert.equal(f.calls[0].options?.method,'POST');
  assert.equal(f.calls[0].options?.response,'json');
  assert.deepEqual(f.calls[0].options?.body,{model:'minimax/music-3.0',prompt:'A small chamber quartet',
    is_instrumental:true,output_format:'hex',audio_setting:{format:'mp3'}});
  assert.deepEqual(f.saves,[{name:'song.mp3',data:mp3}]);
  assert.match(f.confirmations[0],/minimax\/music-3\.0/);
  assert.match(f.confirmations[0],/prompt/i);
  assert.match(f.confirmations[0],/instrumental/i);
  assert.match(f.confirmations[0],/charg/i);
  assert.doesNotMatch(JSON.stringify([f.confirmations,f.reports,f.notices]),/A small chamber quartet/);
});

test('interactive music discovers only active inline-capable models without a POST until approved',async()=>{
  const f=fixture((_path:string,options:Parameters<Operation['request']>[1])=>options?.method==='POST'?inline(mp3,'mp3'):{object:'list',data:[
    {id:'kie/suno-v4.0',owned_by:'kie',type:'music'},
    {id:'elevenlabs/music_v1',owned_by:'elevenlabs',type:'music'},
  ]},{inputs:['An acoustic trio','song.mp3']});
  withWorkingUI(f);
  await run('music',f.op);
  assert.deepEqual(f.events,['request','check:song.mp3','confirm','working:OmniRoute: Music generation …',
    'status:omniroute-foreground:OmniRoute: Music generation …','request','save','working:clear','status:omniroute-foreground:clear']);
  assert.equal(f.calls[0].path,'music/generations');
  assert.equal(f.calls[0].options?.method??'GET','GET');
  assert.deepEqual(f.calls[1].options?.body,{model:'elevenlabs/music_v1',prompt:'An acoustic trio',output_format:'mp3_44100_128'});
});

test('declined music generation does not display progress or send an inference request',async()=>{
  const f=fixture(()=>assert.fail('declined music must not submit'),{inputs:['A gentle piano','piece.wav'],approved:false});
  withWorkingUI(f);
  await run('music',f.op,'vertex/lyria-002');
  assert.deepEqual(f.events,['check:piece.wav','confirm']);
});

test('background music delivers its saved result inside the worker without painting foreground progress',async()=>{
  const f=fixture(inline(wav,'wav'),{inputs:['A gentle piano','piece.wav']});
  withWorkingUI(f);
  let work:(()=>Promise<void>)|undefined;
  Object.assign(f.op,{background:true,perform:async(_label:string,run:()=>Promise<void>)=>{work=run;}});
  captureCards(f,true,()=>f.events.push('card'));
  await run('music',f.op,'vertex/lyria-002');
  assert.deepEqual(f.events,['check:piece.wav','confirm']);
  assert.ok(work);
  await work();
  assert.deepEqual(f.events,['check:piece.wav','confirm','request','save','card']);
  assert.deepEqual(f.notices,[]);
});

test('music saves Vertex WAV only when reported and actual formats match',async()=>{
  const params={inputs:['A gentle piano','piece.wav']};
  const f=fixture(inline(wav,'wav'),params);
  withWorkingUI(f);
  const cards=captureCards(f,true,()=>f.events.push('card'));
  await run('music',f.op,'vertex/lyria-002');
  assert.deepEqual(f.events,['check:piece.wav','confirm','working:OmniRoute: Music generation …',
    'status:omniroute-foreground:OmniRoute: Music generation …','request','save','working:clear','status:omniroute-foreground:clear','card']);
  assert.deepEqual(f.calls[0].options?.body,{model:'vertex/lyria-002',prompt:'A gentle piano'});
  assert.deepEqual(f.saves,[{name:'piece.wav',data:wav}]);
  assertSavedCard(cards,{kind:'music',status:'completed',modelId:'vertex/lyria-002',path:'./piece.wav',bytes:wav.length});
  assert.deepEqual(f.notices,[]);
  for(const payload of [inline(mp3,'wav'),inline(wav,'mp3'),{created:123,data:[{format:'wav',url:'https://example.org/secret'}]},
    {created:123,data:[{format:'wav',b64_json:`${wav.toString('base64')}\n`}]}]){
    const invalid=fixture(payload,params);
    const invalidCards=captureCards(invalid);
    await run('music',invalid.op,'vertex/lyria-002');
    assert.deepEqual(invalid.events,['check:piece.wav','confirm','request']);
    assert.deepEqual(invalidCards,[]);
    assert.match(invalid.notices.join(' '),/inline|audio/i);
    assert.doesNotMatch(invalid.notices.join(' '),/example\.org|secret/);
  }
});

test('approved music saves inline audio while billing the same confirmed charge to its tool and ledger without relying on receipts',async t=>{
  const cwd=await mkdtemp(join(tmpdir(),'omp-music-bill-'));t.after(()=>rm(cwd,{recursive:true,force:true}));
  const key='music-fixture-key',action=audioActions.find(({name})=>name==='omniroute_music')!;
  for(const [scenario,inspectRequests,status,amount,charges,reported] of [
    ['visible',true,'known','0.125',[.125],.125],
    ['no-receipt-host',true,'known','0.25',[.25],.25],
    ['inspection-off',false,'known','0',[0],undefined],
    ['unknown',true,'unknown','0',[],undefined],
  ] as const){
    const inspection=new RequestHistory().bind('music-session','main'),notices:string[]=[],bills:number[]=[];
    const output=`${scenario}.wav`,config=readConfig({OMNIROUTE_BASE_URL:'https://fixture.invalid/v1',OMNIROUTE_MEDIA:'true',OMNIROUTE_AGENT_TOOLS:'approved'});
    const ctx={mode:'tui',hasUI:true,cwd,isIdle:()=>true,agent:{kind:'main'},toolContext:{hasUI:true},models:{current:()=>undefined},
      sessionManager:{getSessionId:()=> 'music-session'},ui:{confirm:async()=>true,notify:(text:string)=>notices.push(text)},
      modelRegistry:{getApiKeyForProvider:async()=>key}} as unknown as ExtensionContext;
    const provider={inspection,ownsSource:()=>true,ownsCatalog:()=>true,wireSessionId:()=>undefined,
      state:{config:{...config,inspectRequests},catalog:mapCatalog({data:[]},config),lastSuccess:1}} as unknown as Registration;
    recordCatalogAcceptance(provider.state,provider.state.catalog,ctx.modelRegistry);
    const activity=new Activity(provider,{} as never);
    const receipts=scenario==='no-receipt-host'?undefined:createReceipts({on(){}} as never);
    let requests=0;
    const host={ctx,provider,activity,receipts,fetchImpl:async(url:RequestInfo|URL,init?:RequestInit)=>{
      requests++;
      assert.equal(String(url),'https://fixture.invalid/v1/music/generations');assert.equal(init?.method,'POST');
      return Response.json({...inline(wav,'wav'),usage:{cost:.5}},{headers:{'X-OmniRoute-Cost-Status':status,'X-OmniRoute-Response-Cost':amount}});
    }};
    await runOperation(host,op=>action.run(op,{model:'vertex/lyria-002',prompt:'A gentle piano',output}),{tool:{
      access:'paid',proposal:'Generate a piece of music',notify:text=>notices.push(text),report:()=>{},progress:()=>{},queued:()=>{},charge:usd=>bills.push(usd),
    }});
    assert.equal(requests,1,notices.join(' '));
    assert.deepEqual(await readFile(join(cwd,output)),wav);
    assert.deepEqual(bills,charges);
    assert.equal(activity.totals(activity.scope(key))?.reportedUsd,reported);
    assert.deepEqual(notices,[`Music saved to ${output}.`]);
    if(receipts){
      Object.assign(ctx,{hasUI:false});
      await runOperation(host,op=>receipts.command.run(op,''));
      const {rows}=JSON.parse(notices.at(-1)!) as OperationReport;
      assert.deepEqual(rows.map(row=>row.cells),inspectRequests?[['Music','Completed',reported===undefined?'Unknown':'Reported $0.125']]:[]);
    }
  }
});

test('a confirmed sound request stops at the gateway permission denial without saving or repeating',async t=>{
  const cwd=await mkdtemp(join(tmpdir(),'omp-sound-denied-'));t.after(()=>rm(cwd,{recursive:true,force:true}));
  const key='sound-fixture-key',prompt='private foley description',notices:string[]=[];
  const config=readConfig({OMNIROUTE_BASE_URL:'https://fixture.invalid/v1',OMNIROUTE_MEDIA:'true',OMNIROUTE_AGENT_TOOLS:'approved',
    OMNIROUTE_BACKGROUND_JOBS:'true'});
  let confirms=0,requests=0;
  let outcome:Promise<string>|undefined;
  const ctx={mode:'tui',hasUI:true,cwd,isIdle:()=>true,agent:{kind:'main'},toolContext:{hasUI:true},models:{current:()=>undefined},
    startAsyncJob:(_name:string,start:(task:{signal:AbortSignal;reportProgress:()=>Promise<void>})=>Promise<string>)=>{
      outcome=start({signal:new AbortController().signal,reportProgress:async()=>{}});
      return 'fixture-sound-job';
    },
    sessionManager:{getSessionId:()=> 'sound-session'},ui:{confirm:async()=>{confirms++;return true;},notify:(text:string)=>notices.push(text)},
    modelRegistry:{getApiKeyForProvider:async()=>key}} as unknown as ExtensionContext;
  const provider={inspection:new RequestHistory().bind('sound-session','main'),ownsSource:()=>true,ownsCatalog:()=>true,wireSessionId:()=>undefined,
    state:{config,catalog:mapCatalog({data:[]},config),lastSuccess:1}} as unknown as Registration;
  recordCatalogAcceptance(provider.state,provider.state.catalog,ctx.modelRegistry);
  const fetchImpl:typeof fetch=async(url,init)=>{
    requests++;
    assert.equal(String(url),'https://fixture.invalid/v1/sound-generation?output_format=mp3_44100_128');assert.equal(init?.method,'POST');
    return Response.json({error:{type:'permission_error',code:'permission_denied',message:`Model is not allowed for ${key}: ${prompt}`}},
      {status:403});
  };
  const action=audioActions.find(({name})=>name==='omniroute_sound')!;
  for(const background of [false,true]){
    const before=requests;
    notices.length=0;
    await runOperation({ctx,provider,fetchImpl},op=>action.run(op,{model:'eleven_text_to_sound_v3',prompt,output:'effect.mp3'}),{background,tool:{
      access:'paid',proposal:'Generate a sound',notify:text=>notices.push(text),report:()=>{},progress:()=>{},queued:()=>{},charge:()=>assert.fail('Unexpected charge'),
    }});
    if(background){
      assert.ok(outcome);
      await assert.rejects(outcome,/check the gateway before retrying/i);
    }
    assert.equal(requests-before,1);
    assert.match(notices.join(' '),/denied.*HTTP 403.*permissions.*model or combo/i);
    assert.doesNotMatch(notices.join(' '),/sound-fixture-key|private foley description|authenticate/i);
    assert.deepEqual(await readdir(cwd),[]);
  }
  assert.equal(confirms,2);
});

test('sound submits native text and model_id with output_format in the query',async()=>{
  const f=fixture(mp3,{inputs:['A short foley effect','effect.mp3']});
  withWorkingUI(f);
  const cards=captureCards(f,false);
  await run('sound',f.op);
  assert.deepEqual(f.events,['check:effect.mp3','confirm','request','save']);
  assert.equal(f.calls[0].path,'sound-generation');
  assert.equal(f.calls[0].options?.method,'POST');
  assert.equal(f.calls[0].options?.response,'bytes');
  assert.deepEqual(f.calls[0].options?.query,{output_format:'mp3_44100_128'});
  assert.deepEqual(f.calls[0].options?.body,{text:'A short foley effect',model_id:'eleven_text_to_sound_v2'});
  assert.deepEqual(f.saves,[{name:'effect.mp3',data:mp3}]);
  assertSavedCard(cards,{kind:'sound',status:'completed',modelId:'elevenlabs/eleven_text_to_sound_v2',path:'./effect.mp3',bytes:mp3.length});
  assert.deepEqual(f.notices,['Sound effect saved to effect.mp3.']);
  assert.doesNotMatch(JSON.stringify([f.confirmations,f.reports,f.notices]),/A short foley effect/);
});

test('sound does not pay for occupied outputs or declined approval and never publishes stale or non-audio results',async()=>{
  const inputs=['Glass breaking in the distance','effect.mp3'];
  const occupied=fixture(mp3,{inputs,occupied:true});
  await assert.rejects(run('sound',occupied.op),/occupied/);
  assert.deepEqual(occupied.events,['check:effect.mp3']);
  const declined=fixture(mp3,{inputs,approved:false});
  const declinedCards=captureCards(declined);
  await run('sound',declined.op);
  assert.deepEqual(declined.events,['check:effect.mp3','confirm']);
  assert.deepEqual(declinedCards,[]);
  const stale=fixture(mp3,{inputs,changed:true});
  const staleCards=captureCards(stale);
  await run('sound',stale.op);
  assert.deepEqual(stale.events,['check:effect.mp3','confirm','request']);
  assert.deepEqual(staleCards,[]);
  const raced=fixture(mp3,{inputs});
  raced.op.save=async()=>{throw new Error('The output already exists.');};
  const racedCards=captureCards(raced);
  await assert.rejects(run('sound',raced.op),/output already exists/);
  assert.deepEqual(raced.events,['check:effect.mp3','confirm','request']);
  assert.deepEqual(racedCards,[]);
  assert.deepEqual(raced.notices,[]);
  for(const payload of [Buffer.from('{"url":"https://example.org/private-reply"}'),Buffer.from('49443304000000000000','hex')]){
    const notAudio=fixture(payload,{inputs});
    await run('sound',notAudio.op);
    assert.deepEqual(notAudio.events,['check:effect.mp3','confirm','request']);
    assert.match(notAudio.notices.join(' '),/audio/i);
    assert.doesNotMatch(notAudio.notices.join(' '),/example\.org|private-reply/);
  }
});

test('music supports minimax/music-3.0-free, minimax/music-2.6-free, and named combos across music/sound/translate',async()=>{
  for(const model of ['minimax/music-3.0-free','minimax/music-2.6-free'] as const){
    const f=fixture(inline(mp3,'mp3'),{inputs:['Calm ambient loop','free.mp3']});
    await run('music',f.op,model);
    assert.deepEqual(f.calls[0].options?.body,{model,prompt:'Calm ambient loop',is_instrumental:true,output_format:'hex',audio_setting:{format:'mp3'}});
    assert.deepEqual(f.saves,[{name:'free.mp3',data:mp3}]);
  }
  const musicCombo=fixture(inline(mp3,'mp3'),{inputs:['Combo beat','combo.mp3']});
  await run('music',musicCombo.op,'--combo my-music-combo');
  assert.deepEqual(musicCombo.calls[0].options?.body,{model:'my-music-combo',prompt:'Combo beat'});

  const soundCombo=fixture(mp3,{inputs:['Door click','click.mp3']});
  await run('sound',soundCombo.op,'combo/my-sound-combo');
  assert.deepEqual(soundCombo.calls[0].options?.body,{text:'Door click',model_id:'my-sound-combo'});

  const trCombo=fixture({text:'Translated via combo'},{inputs:['clip.wav','tr.txt']});
  await run('translate',trCombo.op,'--combo my-translate-combo');
  assert.deepEqual(trCombo.calls.map(({path})=>path),['audio/translations']);
  const body=trCombo.calls[0].options?.body;
  assert.ok(body instanceof FormData);
  assert.equal(body.get('model'),'my-translate-combo');
});

for(const [scenario,list,refusal] of [
  ['stored',()=>({data:[{name:'openai/whisper-1'}]}),undefined],
  ['missing',()=>({data:[{name:'OpenAI/whisper-1'}]}),/no stored combo.*openai\/whisper-1.*provider\/model ID/i],
  ['unreadable',()=>{throw new Error('private upstream detail');},/could not confirm.*stored combo.*openai\/whisper-1/i],
  ['malformed',()=>({data:[{name:'openai/whisper-1'},{name:123}]}),/could not confirm.*stored combo.*openai\/whisper-1/i],
] as const)test(`translation handles a ${scenario} slashed combo before upload`,async()=>{
  const f=fixture((path:string)=>path==='combos'?list():{text:'Translated via stored combo'},
    {inputs:['clip.wav','tr.txt']});
  await run('translate',f.op,'--combo openai/whisper-1');
  if(refusal){
    assert.match(f.notices.join(' '),refusal);
    assert.doesNotMatch(f.notices.join(' '),/private upstream detail/);
    assert.deepEqual(f.calls.map(({path})=>path),['combos']);
    assert.deepEqual(f.confirmations,[]);
    assert.deepEqual(f.saves,[]);
  }else{
    assert.match(f.confirmations.join(' '),/stored combo:? openai\/whisper-1/i);
    assert.equal(f.events[0],'request');
    assert.deepEqual(f.calls.map(({path})=>path),['combos','audio/translations']);
    const body=f.calls[1].options?.body;
    assert.ok(body instanceof FormData);
    assert.equal(body.get('model'),'openai/whisper-1');
    assert.deepEqual(f.saves,[{name:'tr.txt',data:'Translated via stored combo'}]);
  }
});

for(const name of ['a//b','/a','a/',`a/${'b'.repeat(127)}`])test(`translation rejects malformed combo ${name}`,async()=>{
  const f=fixture({text:'Not sent'},{inputs:['clip.wav','tr.txt']});
  await run('translate',f.op,`combo/${name}`);
  assert.match(f.notices.join(' '),/usage:/i);
  assert.deepEqual(f.calls,[]);
  assert.deepEqual(f.confirmations,[]);
});

test('native audio model fields resolve slash combos before paying and put names only in request bodies',async()=>{
  const cases=[
    {verb:'translate',route:'audio/translations',field:'model',params:{input:'clip.wav',output:'tr.txt'},response:{text:'English'}},
    {verb:'music',route:'music/generations',field:'model',params:{prompt:'Soft ambience',output:'combo.mp3'},response:inline(mp3,'mp3')},
    {verb:'sound',route:'sound-generation',field:'model_id',params:{prompt:'Door click',output:'click.mp3'},response:mp3},
  ];
  for(const {verb,route,field,params,response} of cases){
    const name=`studio/${verb}`;
    const f=fixture((path:string)=>path==='combos'?{data:[{name}]}:response);
    await audioActions.find(action=>action.name===`omniroute_${verb}`)!.run(f.op,{...params,model:`combo/${name}`});
    assert.match(f.confirmations.join(' '),new RegExp(`stored combo:? ${name}`,'i'));
    assert.deepEqual(f.calls.map(({path})=>path),['combos',route]);
    const body=f.calls[1].options?.body;
    assert.equal(body instanceof FormData?body.get(field):asRecord(body)?.[field],name);
    assert.equal(f.saves[0]?.name,params.output);
  }
});

test('Fish Audio voice CRUD sends train_mode and handles 204 No Content cleanly',async()=>{
  const getVoice=fixture({_id:'fish_99',title:'Studio Voice',visibility:'private',state:'trained'});
  await run('voices',getVoice.op,'fishaudio get fish_99');
  assert.equal(getVoice.calls[0].path,'providers/fishaudio/voices/fish_99');
  assert.equal(getVoice.reports[0].rows[0].cells[0],'fish_99');

  const createVoice=fixture({_id:'fish_new'},{file:wav});
  await run('voices',createVoice.op,'fishaudio create "My Clone" --audio sample.wav --visibility private');
  assert.equal(createVoice.calls[0].path,'providers/fishaudio/voices');
  assert.equal(createVoice.calls[0].options?.method,'POST');
  assert.equal((createVoice.calls[0].options?.body as FormData).get('train_mode'),'fast');
  assert.equal(createVoice.reports[0].rows[0].cells[0],'fish_new');

  const createCustomMode=fixture({_id:'fish_custom'},{file:wav});
  await run('voices',createCustomMode.op,'fishaudio create "Custom Clone" --audio sample.wav --train-mode full');
  assert.equal((createCustomMode.calls[0].options?.body as FormData).get('train_mode'),'full');

  // HTTP 204 No Content may return {} or undefined from gateway.ts
  for(const emptyReply of [{},undefined,'']){
    const updateVoice=fixture(emptyReply);
    await run('voices',updateVoice.op,'fishaudio update fish_99 --title "Renamed"');
    assert.equal(updateVoice.calls[0].path,'providers/fishaudio/voices/fish_99');
    assert.equal(updateVoice.calls[0].options?.method,'PATCH');
    assert.match(updateVoice.notices.at(-1)??'',/updated/i);

    const delVoice=fixture(emptyReply);
    Object.assign(delVoice.op,{ctx:{mode:'tui',hasUI:true,agent:{kind:'main'},isIdle:()=>true,ui:{confirm:async()=>true}}});
    await run('voices',delVoice.op,'fishaudio delete fish_99');
    assert.equal(delVoice.calls[0].path,'providers/fishaudio/voices/fish_99');
    assert.equal(delVoice.calls[0].options?.method,'DELETE');
    assert.match(delVoice.notices.at(-1)??'',/deleted/i);
  }

  // Error envelopes on PATCH/DELETE are still rejected
  const errUpdate=fixture({error:'failed'});
  await run('voices',errUpdate.op,'fishaudio update fish_99 --title "Renamed"');
  assert.match(errUpdate.notices.at(-1)??'',/not confirmed/i);
});

test('native ElevenLabs routes use accurate labels, default STT model_id, query output_format, and multipart/mixed music parsing',async()=>{
  const performLabels:string[]=[];
  const elTts=fixture(mp3);
  elTts.op.perform=async(label,work)=>{performLabels.push(label);await work();};
  await run('elevenlabs',elTts.op,'tts voice_abc out.mp3 -- Hello world');
  assert.equal(elTts.calls[0].path,'text-to-speech/voice_abc');
  assert.deepEqual(elTts.saves,[{name:'out.mp3',data:mp3}]);

  const elStt=fixture({text:'Spoken words'},{file:wav});
  elStt.op.perform=async(label,work)=>{performLabels.push(label);await work();};
  await run('elevenlabs',elStt.op,'stt clip.wav out.txt');
  assert.equal(elStt.calls[0].path,'speech-to-text');
  assert.equal((elStt.calls[0].options?.body as FormData).get('model_id'),'scribe_v1');
  assert.deepEqual(elStt.saves,[{name:'out.txt',data:'Spoken words'}]);
  assert.deepEqual(performLabels,['Speech synthesis','Audio transcription']);

  const elSttCustom=fixture({text:'Custom model words'},{file:wav});
  await run('elevenlabs',elSttCustom.op,'stt clip.wav out2.txt --model scribe_v2');
  assert.equal((elSttCustom.calls[0].options?.body as FormData).get('model_id'),'scribe_v2');

  const elPlan=fixture({sections:[{name:'Intro'}]});
  await run('elevenlabs',elPlan.op,'music plan plan.json -- Upbeat synth');
  assert.equal(elPlan.calls[0].path,'music/plan');
  assert.match(String(elPlan.saves[0].data),/Intro/);

  // music stream passes output_format in query, not JSON body
  const elStream=fixture(mp3);
  await run('elevenlabs',elStream.op,'music stream stream.mp3 -- Ambient pad');
  assert.equal(elStream.calls[0].path,'music/stream');
  assert.deepEqual(elStream.calls[0].options?.body,{prompt:'Ambient pad'});
  assert.deepEqual(elStream.calls[0].options?.query,{output_format:'mp3_44100_128'});
  assert.deepEqual(elStream.saves,[{name:'stream.mp3',data:mp3}]);

  // music detailed and detailed/stream parse multipart/mixed and save only the binary MP3 part
  const boundary='eleven_boundary_42';
  const multipartBody=Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Type: application/json\r\n\r\n${JSON.stringify({composition_plan:{sections:[{name:'Intro'},{name:'Chorus'}]}})}\r\n`),
    Buffer.from(`--${boundary}\r\nContent-Type: audio/mpeg\r\n\r\n`),
    mp3,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  for(const variant of ['detailed','detailed/stream'] as const){
    const f=fixture(multipartBody);
    await run('elevenlabs',f.op,`music ${variant} track.mp3 -- Cinematic strings`);
    assert.equal(f.calls[0].path,`music/${variant}`);
    assert.deepEqual(f.calls[0].options?.body,{prompt:'Cinematic strings'});
    assert.deepEqual(f.calls[0].options?.query,{output_format:'mp3_44100_128'});
    assert.equal(f.saves.length,1);
    assert.equal(f.saves[0].name,'track.mp3');
    assert.deepEqual(f.saves[0].data,mp3);
    assert.match(f.notices.at(-1)??'',/2 sections/);
  }

  // Malformed multipart metadata or missing audio does not save anything
  const badMeta=Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Type: application/json\r\n\r\n{"error":"upstream"}\r\n`),
    Buffer.from(`--${boundary}\r\nContent-Type: audio/mpeg\r\n\r\n`),
    mp3,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const rejected=fixture(badMeta);
  await run('elevenlabs',rejected.op,'music detailed bad.mp3 -- Prompt');
  assert.equal(rejected.saves.length,0);
  assert.match(rejected.notices.at(-1)??'',/invalid.*metadata/i);

  // Direct multipart parser checks (LF endings, RFC 2046 preambles/CRLF, raw MP3 rejection & unclosed boundary rejection)
  const lfBody=Buffer.concat([
    Buffer.from('--b1\nContent-Type: audio/mpeg\n\n'),
    mp3,
    Buffer.from('\n--b1\nContent-Type: application/json; charset=utf-8\n\n{"ok":true}\n--b1--'),
  ]);
  const parsed=parseMultipartMixed(lfBody);
  assert.ok(parsed);
  assert.deepEqual(parsed.audio,mp3);
  assert.deepEqual(parsed.metadata,{ok:true});
  assert.equal(parseMultipartMixed(Buffer.from('--b1\r\nContent-Type: audio/mpeg\r\n\r\nnot-closed')),undefined);

  // RFC 2046 leading CRLF, LF, text preamble, and decorative `-- note` preamble lines are tolerated.
  for(const preamble of [
    '\r\n',
    '\n',
    '\r\n\r\n',
    'This is a multi-part message in MIME format.\r\n',
    'This is a multi-part message in MIME format.\r\n-- decorative line\r\n\r\n',
  ]){
    const withPreamble=Buffer.concat([Buffer.from(preamble),multipartBody]);
    const p=parseMultipartMixed(withPreamble);
    assert.ok(p,JSON.stringify(preamble));
    assert.deepEqual(p.audio,mp3,JSON.stringify(preamble));
    assert.deepEqual(p.metadata,{composition_plan:{sections:[{name:'Intro'},{name:'Chorus'}]}},JSON.stringify(preamble));
  }

  // End-to-end detailed & detailed/stream with leading CRLF preamble never discards charged MP3 responses.
  const crlfPrefixed=Buffer.concat([Buffer.from('\r\n'),multipartBody]);
  for(const variant of ['detailed','detailed/stream'] as const){
    const f=fixture(crlfPrefixed);
    await run('elevenlabs',f.op,`music ${variant} preamble.mp3 -- Cinematic strings`);
    assert.equal(f.saves.length,1,variant);
    assert.deepEqual(f.saves[0].data,mp3,variant);
    assert.match(f.notices.at(-1)??'',/2 sections/);
  }

  // Binary/non-ASCII preamble and raw MP3 buffers return undefined so raw MP3 fallback stays intact.
  assert.equal(parseMultipartMixed(mp3),undefined);
  assert.equal(parseMultipartMixed(Buffer.concat([Buffer.from([0x00,0x01]),Buffer.from('\r\n'),multipartBody])),undefined);
  assert.equal(parseMultipartMixed(Buffer.concat([Buffer.from('x'.repeat(5000)+'\r\n'),multipartBody])),undefined);
});
