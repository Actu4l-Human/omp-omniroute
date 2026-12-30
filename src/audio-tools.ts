import {asRecord} from './gateway.ts';
import {validMediaComboName,verifyStoredCombo} from './explorer.ts';
import {audioMime,decodeInlineAudio,hasAudioFormat,maxInlineAudioBytes,type AudioFormat} from './audio-formats.ts';
import {perform,type Operation,type OperationCommand,type OperationReport} from './operations.ts';
import type {NativeAction} from './native-api.ts';
import {defaultVoiceVendors,fishAudioVoiceCrud,savedVoices,selectVoice,voiceVendors} from './voices.ts';

const mib=1024*1024;
const uploadLimit=16*mib;
const generationTimeout=300_000;
const translationModels=['openai/whisper-1','groq/whisper-large-v3'] as const;
const soundModels=['eleven_text_to_sound_v2','eleven_text_to_sound_v3'] as const;
const mp3Output='mp3_44100_128';
const voiceId=/^[A-Za-z0-9_-]{1,128}$/;
const voicePageSize=50;
const translateUsage='Usage: /omniroute media translate [openai/whisper-1|groq/whisper-large-v3|combo/<name>|--combo <name>]';
const voiceUsage='Usage: /omniroute media voices [pick|default|favourite] [elevenlabs|fishaudio [page]] | fishaudio <get|create|update|delete> ... | favourites|defaults|clear|remove';
const soundUsage='Usage: /omniroute media sound [eleven_text_to_sound_v2|eleven_text_to_sound_v3|combo/<name>|--combo <name>]';
const elevenLabsUsage='Usage: /omniroute media elevenlabs tts <voiceId> <output.mp3> [--model <id>] -- <text> | stt <input-audio> <output.txt> [--model <id>] | music <plan|detailed|stream|detailed/stream> <output.json|.mp3> -- <prompt>';

// Each route below returns inline audio with these fields; URL-only models and
// models needing an input audio reference are intentionally not offered. ComfyUI
// is not listed: the gateway labels SaveAudio's FLAC result as WAV.
const musicOutputs={
  'elevenlabs/music_v1':'mp3','elevenlabs/music_v2':'mp3','elevenlabs/music_v2_5':'mp3',
  'vertex/lyria-002':'wav',
  'gemini/lyria-3-pro-preview':'mp3','gemini/lyria-3-clip-preview':'mp3','gemini/lyria-3.5':'mp3',
  'minimax/music-3.0':'mp3','minimax/music-2.6':'mp3',
  'minimax/music-3.0-free':'mp3','minimax/music-2.6-free':'mp3',
  'udio/udio-default':'mp3',
  'syntx/suno/chirp-v4':'mp3','syntx/suno/chirp-v3-5':'mp3','syntx/suno-music/suno':'mp3',
  'stx/suno/chirp-v4':'mp3','stx/suno/chirp-v3-5':'mp3','stx/suno-music/suno':'mp3',
} as const satisfies Record<string,AudioFormat>;
type MusicModel=keyof typeof musicOutputs;
const musicModels=Object.keys(musicOutputs) as MusicModel[];
function musicModel(value:unknown):value is MusicModel {
  return typeof value==='string' && Object.hasOwn(musicOutputs,value);
}
function parseComboArg(op:Operation,args:string):string|undefined {
  let name:string|undefined;
  if(args.startsWith('combo/'))name=args.slice('combo/'.length);
  else if(args.startsWith('--combo '))name=args.slice('--combo '.length).trim();
  if(name!==undefined && validMediaComboName(op,name))return name;
}
function complete(values:readonly string[]){
  return (prefix:string)=>values.filter(value=>value.startsWith(prefix));
}
function warning(op:Operation,message:string):void{op.notify(message,'warning');}
function stopped(op:Operation):boolean{return op.signal.aborted || !op.current();}

async function chooseModel<T extends string>(op:Operation,args:string,models:readonly T[],label:string,usage:string):Promise<T|undefined>{
  const selected=args || await op.choose(label,models);
  if(selected===undefined)return;
  const model=models.find(candidate=>candidate===selected);
  if(model && !op.hasSecret(model))return model;
  warning(op,usage);
}

async function outputFile(op:Operation,label:string,extension:string,filename?:string):Promise<string|undefined>{
  const name=filename??await op.input(`New .${extension} filename in the working directory`,`${label}.${extension}`);
  if(name===undefined)return;
  if(!name.toLowerCase().endsWith(`.${extension}`)){
    warning(op,`Choose a new .${extension} filename.`);return;
  }
  await op.checkOutput(name);
  return name;
}

async function publish(op:Operation,name:string,data:string|Buffer,label:string,kind:'translation'|'music'|'sound',
  modelId:string,startedAt:number|undefined):Promise<void>{
  if(stopped(op))return;
  await op.save(name,data);
  if(stopped(op))return;
  const elapsedMs=startedAt===undefined?undefined:Math.round(performance.now()-startedAt);
  const bytes=elapsedMs===undefined?undefined:typeof data==='string'?Buffer.byteLength(data):data.byteLength;
  await deliverAudio(op,name,label,kind,modelId,bytes,elapsedMs);
}

async function deliverAudio(op:Operation,name:string,label:string,kind:'translation'|'music'|'sound',modelId:string,
  bytes:number|undefined,elapsedMs:number|undefined):Promise<void>{
  if(stopped(op))return;
  if(elapsedMs!==undefined && await op.resultCard?.({kind,status:'completed',modelId,path:`./${name}`,bytes,elapsedMs}))return;
  if(!stopped(op))op.notify(`${label} saved to ${op.safe(name,220)}.`);
}

function inputFormat(name:string):AudioFormat|undefined{
  const ext=name.slice(name.lastIndexOf('.')+1).toLowerCase();
  if(!name.includes('.'))return;
  if(ext==='oga')return 'ogg';
  if(Object.hasOwn(audioMime,ext))return ext as AudioFormat;
}

async function translate(op:Operation,args:string,input?:string,output?:string):Promise<void>{
  const combo=args?parseComboArg(op,args):undefined;
  const model=combo??await chooseModel(op,args,translationModels,'Translate audio to English with which model?',translateUsage);
  if(!model)return;
  const storedCombo=combo!==undefined && model.includes('/');
  if(storedCombo && !await verifyStoredCombo(op,model))return;
  const name=input??await op.input('Relative audio filename (.mp3, .wav, .flac, .ogg, .oga or .opus; up to 16 MiB)');
  if(name===undefined)return;
  const format=inputFormat(name);
  if(!format){warning(op,'Choose a supported audio file: .mp3, .wav, .flac, .ogg, .oga or .opus.');return;}
  const bytes=await op.read(name,uploadLimit);
  if(!hasAudioFormat(bytes,format)){
    warning(op,'The input audio does not match the filename format. No upload was sent.');return;
  }
  const target=await outputFile(op,'translation','txt',output);
  if(!target || stopped(op))return;
  const ext=format==='opus'?'ogg':format;
  if(!await op.confirm('Translate one audio file to English?',
    `${storedCombo?'Stored combo':'Model'}: ${model}. Upload one ${ext.toUpperCase()} audio file (${bytes.length} bytes) to omniroute and the model provider. `+
    `The local filename is not sent. Save English text to ${op.safe(target,220)}. Gateway or provider charges may apply.`) || stopped(op))return;
  await perform(op,'Audio translation',()=>sendTranslation(op,model,bytes,ext,target));
}

async function sendTranslation(op:Operation,model:string,bytes:Buffer,ext:AudioFormat,target:string){
  const form=new FormData();
  const source=bytes.buffer instanceof ArrayBuffer
    ?new Uint8Array(bytes.buffer,bytes.byteOffset,bytes.byteLength):new Uint8Array(bytes);
  form.append('file',new Blob([source],{type:audioMime[ext]}),`audio.${ext}`);
  form.append('model',model);
  form.append('response_format','json');
  const startedAt=!op.fromTool && op.resultCard?performance.now():undefined;
  const reply=await op.request('audio/translations',{method:'POST',body:form,response:'json',timeoutMs:generationTimeout});
  if(stopped(op))return;
  const text=asRecord(reply)?.text;
  if(typeof text!=='string' || !text.trim() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(text)){
    warning(op,'No valid English translation text was returned. Nothing was saved; the request may have been charged.');return;
  }
  await publish(op,target,text,'English translation','translation',model,startedAt);
}

async function voices(op:Operation,args:string):Promise<void>{
  const menu=!args && op.interactive;
  if(menu){
    const actions=new Map([
      ['Browse voices',''],
      [op.ctx.ui.supportsEditor?'Insert voice ID into composer':'Choose a voice ID for speech','pick'],
    ]);
    if(op.store?.update){
      actions.set('View favourites','favourites');
      actions.set('Save a favourite…','favourite');
      actions.set('Remove a favourite…','remove');
      actions.set('View speech defaults','defaults');
      if(defaultVoiceVendors(op).length)actions.set('Set a speech default…','default');
      actions.set('Clear a speech default…','clear');
    }
    const choice=await op.choose('Speech voices · no synthesis',[...actions.keys()]);
    if(!choice || !op.interactive || !actions.has(choice))return;
    args=actions.get(choice)!;
  }
  if(args==='favourites'||args==='defaults'||args==='clear'||args==='remove')return savedVoices(op,args);
  const fishCrud=/^fishaudio\s+(get|create|update|delete)(?:\s+([\s\S]*))?$/.exec(args);
  if(fishCrud)return fishAudioVoiceCrud(op,fishCrud[1],fishCrud[2]??'');
  const action=/^(pick|default|favourite)(?:\s|$)/.exec(args)?.[1];
  const [arg,pageArg,extra]=(action?args.slice(action.length).trim():args).split(/\s+/,3);
  const vendors=action==='default'?defaultVoiceVendors(op):voiceVendors;
  if(!vendors.length || action==='default' && arg && !vendors.some(vendor=>vendor===arg)){
    warning(op,'Speech defaults need a matching speech model in the current catalog and a private profile. No voices requested.');return;
  }
  const provider=arg || await op.choose('List voices from which provider?',vendors);
  if(!provider || menu && !op.interactive)return;
  if((provider!=='elevenlabs' && provider!=='fishaudio') || extra || pageArg && (provider!=='fishaudio' || !/^[1-9]\d{0,5}$/.test(pageArg))){
    warning(op,voiceUsage);return;
  }
  if(stopped(op) || action==='default' && (!op.catalogCurrent() || !vendors.includes(provider)))return;
  const fish=provider==='fishaudio',page=pageArg || '1';
  const result=asRecord(await (fish
    ?op.request('providers/fishaudio/voices',{query:{page_number:page,page_size:String(voicePageSize)}})
    :op.request('voices')));
  if(stopped(op))return;
  const entries=result?.[fish?'items':'voices'];
  if(!Array.isArray(entries)){
    warning(op,'The gateway did not return a supported voice listing.');return;
  }
  const rows:OperationReport['rows']=[],ids=new Set<string>();
  const max=fish?voicePageSize:500;
  for(const entry of entries){
    const row=asRecord(entry);
    if(!row || fish && row.type!=='tts')continue;
    const id=row[fish?'_id':'voice_id'];
    if(typeof id!=='string' || !voiceId.test(id) || ids.has(id) || op.hasSecret(id) || op.safe(id,128)!==id)continue;
    const value=row[fish?'title':'name'];
    const name=typeof value==='string' && !op.hasSecret(value)?op.safe(value,100).trim():'';
    if(rows.length===max)break;
    rows.push({cells:[name || 'Unnamed voice',id]});ids.add(id);
  }
  const notes:string[]=[];
  if(fish){
    const currentPage=Number(page),total=result?.total;
    const more=result?.has_more===true || (result?.has_more==null && result?.window_limited!==true &&
      result?.total_is_exact!==false && typeof total==='number' && Number.isSafeInteger(total) && total>currentPage*voicePageSize);
    if(more && currentPage<999999)notes.push(`Next page: /omniroute media voices fishaudio ${currentPage+1}`);
    else if(result?.window_limited===true)notes.push('Fish Audio limits how far this listing can be paged.');
  }else if(entries.length>max){
    notes.push(`Showing up to ${max} voices.`);
  }
  if(action && rows.length){
    const editor=action==='pick' && op.ctx.mode==='tui' && op.ctx.ui.supportsEditor;
    const choices=rows.map(({cells:[name,id]})=>`${name} · ${id}`);
    const selected=await op.choose(editor?'Insert a voice_id into the composer (no speech request)':'Choose a voice_id for media.speech.speak',choices,'private');
    if(!selected || stopped(op) || menu && !op.interactive)return;
    const id=rows[choices.indexOf(selected)].cells[1];
    if(action!=='pick')return selectVoice(op,provider,id,action==='favourite');
    const field=`"voice_id": "${id}"`;
    if(editor)op.ctx.ui.pasteToEditor(field);
    else op.notify(`Use ${field} with the matching ${provider} speech model. No speech request was sent.`);
    return;
  }
  await op.report({title:fish?`omniroute · Fish Audio voices · page ${page}`:'omniroute · ElevenLabs voices',
    headers:['Voice','Voice ID'],rows,notes,empty:'No voices to display.'});
}

async function musicSelection(op:Operation,args:string):Promise<{model:string;combo:boolean;format:AudioFormat}|undefined>{
  if(args){
    const combo=parseComboArg(op,args);
    if(combo)return {model:combo,combo:true,format:'mp3'};
    if(musicModel(args) && !op.hasSecret(args))return {model:args,combo:false,format:musicOutputs[args]};
    warning(op,'Choose a supported inline music model (or combo/<name>). Run /omniroute media music without arguments to see available models.');return;
  }
  const entries=asRecord(await op.request('music/generations'))?.data;
  if(stopped(op))return;
  const active=new Set<MusicModel>();
  if(Array.isArray(entries))for(const entry of entries){
    const row=asRecord(entry);
    if(row?.type==='music' && musicModel(row.id) && !op.hasSecret(row.id))active.add(row.id);
  }
  if(!active.size){warning(op,'No supported inline music models are available in the gateway catalog.');return;}
  const choice=await op.choose('Generate music with which model?',musicModels.filter(model=>active.has(model)));
  if(musicModel(choice) && active.has(choice))return {model:choice,combo:false,format:musicOutputs[choice]};
}

async function generationPrompt(op:Operation,label:string,max:number,provided?:string):Promise<string|undefined>{
  const value=provided??await op.input(label);
  if(value===undefined)return;
  const prompt=value.trim();
  if(!prompt || prompt.length>max || op.hasSecret(prompt)){
    warning(op,`Enter a description of 1–${max} characters without private identifiers.`);return;
  }
  return prompt;
}

async function music(op:Operation,args:string,description?:string,output?:string):Promise<void>{
  const picked=await musicSelection(op,args);
  if(!picked)return;
  const {model,combo,format}=picked;
  const storedCombo=combo && model.includes('/');
  if(storedCombo && !await verifyStoredCombo(op,model))return;
  const minimax=!combo && model.startsWith('minimax/');
  const prompt=await generationPrompt(op,minimax?'Describe the instrumental music to generate':'Describe the music to generate',minimax?2000:4100,description);
  if(!prompt)return;
  const target=await outputFile(op,'music',format,output);
  if(!target || stopped(op))return;
  if(!await op.confirm('Generate one piece of music?',
    `${storedCombo?'Stored combo':combo?'Combo':'Model'}: ${model}. Send one ${minimax?'instrumental music':'music'} prompt (${prompt.length} characters) to omniroute and the model provider. `+
    `Save the first ${format.toUpperCase()} result to ${op.safe(target,220)}. Gateway or provider charges may apply.`) || stopped(op))return;
  let saved:{bytes:number;elapsedMs?:number}|undefined;
  await perform(op,'Music generation',async()=>{
    const result=await generateMusic(op,model,format,combo,prompt,target);
    if(!result)return;
    if(op.background || op.fromTool)await deliverAudio(op,target,'Music','music',model,result.bytes,result.elapsedMs);
    else saved=result;
  },{working:'Music generation'});
  if(saved)await deliverAudio(op,target,'Music','music',model,saved.bytes,saved.elapsedMs);
}

async function generateMusic(op:Operation,model:string,format:AudioFormat,combo:boolean,prompt:string,target:string){
  const minimax=!combo && model.startsWith('minimax/');
  const body:Record<string,unknown>={model,prompt};
  if(minimax)Object.assign(body,{is_instrumental:true,output_format:'hex',audio_setting:{format}});
  else if(!combo && model.startsWith('elevenlabs/'))body.output_format=mp3Output;
  else if(!combo && (model.startsWith('syntx/') || model.startsWith('stx/')))body.response_format='b64_json';
  const startedAt=!op.fromTool && op.resultCard?performance.now():undefined;
  const reply=asRecord(await op.request('music/generations',{method:'POST',body,response:'json',timeoutMs:generationTimeout,
    maxBytes:Math.ceil(maxInlineAudioBytes/3)*4+mib}));
  if(stopped(op))return;
  const first=asRecord(Array.isArray(reply?.data)?reply.data[0]:undefined);
  const audio=first?.format===format && decodeInlineAudio(first.b64_json,format);
  if(!audio){
    warning(op,'No matching inline music audio was returned. Links are not downloaded; the request may have been charged.');return;
  }
  await op.save(target,audio);
  if(stopped(op))return;
  return {bytes:audio.byteLength,elapsedMs:startedAt===undefined?undefined:Math.round(performance.now()-startedAt)};
}

async function sound(op:Operation,args:string,description?:string,output?:string):Promise<void>{
  const combo=args?parseComboArg(op,args):undefined;
  const model=combo??await chooseModel(op,args,soundModels,'Generate a sound effect with which ElevenLabs model?',soundUsage);
  if(!model)return;
  const storedCombo=combo!==undefined && model.includes('/');
  if(storedCombo && !await verifyStoredCombo(op,model))return;
  const text=await generationPrompt(op,'Describe the sound effect to generate',2000,description);
  if(!text)return;
  const target=await outputFile(op,'sound','mp3',output);
  if(!target || stopped(op))return;
  const modelId=combo?model:`elevenlabs/${model}`;
  if(!await op.confirm('Generate one sound effect?',
    `${storedCombo?'Stored combo':combo?'Combo':'Model'}: ${modelId}. Send one sound prompt (${text.length} characters) to omniroute and ${combo?'the combo provider':'ElevenLabs'}. `+
    `Save MP3 audio to ${op.safe(target,220)}. Gateway or provider charges may apply.`) || stopped(op))return;
  await perform(op,'Sound generation',async()=>{
    const startedAt=!op.fromTool && op.resultCard?performance.now():undefined;
    const body={text,model_id:model};
    const audio=await op.request('sound-generation',{method:'POST',body,query:{output_format:mp3Output},
      response:'bytes',timeoutMs:generationTimeout,maxBytes:8*mib});
    if(stopped(op))return;
    if(!Buffer.isBuffer(audio) || !hasAudioFormat(audio,'mp3')){
      warning(op,'No valid MP3 audio was returned. Nothing was saved; the request may have been charged.');return;
    }
    await publish(op,target,audio,'Sound effect','sound',modelId,startedAt);
  });
}

const elevenMusicVariants=['plan','detailed','stream','detailed/stream'] as const;
type ElevenMusicVariant=typeof elevenMusicVariants[number];
const defaultElevenSttModel='scribe_v1';
const maxMultipartParts=16;
const maxMultipartPreambleBytes=4*1024;
const maxMultipartHeaderBytes=8*1024;
const maxMultipartJsonBytes=2*mib;
const multipartBoundaryLine=/^--([0-9A-Za-z'()+_,\-./:=? ]{1,128}?)[ \t]*$/;

function validMultipartPreambleLine(raw:Buffer,start:number,end:number):boolean {
  for(let i=start;i<end;i++){
    const b=raw[i];
    if(b!==0x09 && (b<0x20 || b>0x7e))return false;
  }
  return true;
}

/** Parse an ElevenLabs `multipart/mixed` response into its binary MP3 audio and optional JSON metadata parts. */
export function parseMultipartMixed(raw:Buffer):{audio?:Buffer;metadata?:Record<string,unknown>;invalidMetadata?:boolean}|undefined {
  if(raw.length<6)return;
  let boundary:string|undefined;
  let pos=-1;
  let lineStart=0;
  const scanLimit=Math.min(raw.length,maxMultipartPreambleBytes);
  while(lineStart<scanLimit){
    const lf=raw.indexOf(0x0a,lineStart);
    if(lf<0 || lf-lineStart>140+maxMultipartPreambleBytes)return;
    const lineEnd=lf>lineStart && raw[lf-1]===0x0d?lf-1:lf;
    const lineLen=lineEnd-lineStart;
    if(lineLen>=3 && lineLen<=140 && raw[lineStart]===0x2d && raw[lineStart+1]===0x2d){
      const opening=raw.subarray(lineStart,lineEnd).toString('latin1');
      const match=multipartBoundaryLine.exec(opening);
      const candidate=match?.[1].trimEnd();
      if(candidate && !candidate.endsWith('--') &&
        raw.indexOf(Buffer.from(`--${candidate}--`,'latin1'),lf+1)>=0){
        boundary=candidate;
        pos=lf+1;
        break;
      }
    }
    if(!validMultipartPreambleLine(raw,lineStart,lineEnd))return;
    lineStart=lf+1;
  }
  if(!boundary || pos<0)return;
  const delimiter=Buffer.from(`--${boundary}`,'latin1');
  let audio:Buffer|undefined,fallbackAudio:Buffer|undefined,metadata:Record<string,unknown>|undefined,invalidMetadata=false;
  let closed=false;
  for(let partCount=0;partCount<maxMultipartParts && pos<raw.length;partCount++){
    let headerEnd=-1,bodyStart=-1;
    if(raw[pos]===0x0d && raw[pos+1]===0x0a){headerEnd=pos;bodyStart=pos+2;}
    else if(raw[pos]===0x0a){headerEnd=pos;bodyStart=pos+1;}
    else{
      const headerLimit=Math.min(raw.length,pos+maxMultipartHeaderBytes);
      const slice=raw.subarray(pos,headerLimit);
      const crlfcrlf=slice.indexOf('\r\n\r\n');
      const lflf=slice.indexOf('\n\n');
      if(crlfcrlf>=0 && (lflf<0 || crlfcrlf<lflf)){headerEnd=pos+crlfcrlf;bodyStart=headerEnd+4;}
      else if(lflf>=0){headerEnd=pos+lflf;bodyStart=headerEnd+2;}
      else return;
    }
    let contentType='';
    if(headerEnd>pos){
      for(const line of raw.subarray(pos,headerEnd).toString('latin1').split(/\r?\n/)){
        const colon=line.indexOf(':');
        if(colon>0 && line.slice(0,colon).trim().toLowerCase()==='content-type'){
          contentType=line.slice(colon+1).split(';',1)[0].trim().toLowerCase();
        }
      }
    }
    let searchFrom=bodyStart,partEnd=-1,nextPos=-1;
    while(searchFrom<raw.length){
      const idx=raw.indexOf(delimiter,searchFrom);
      if(idx<0)return;
      let candidateEnd=-1;
      if(idx===bodyStart)candidateEnd=idx;
      else if(idx>=bodyStart+2 && raw[idx-2]===0x0d && raw[idx-1]===0x0a)candidateEnd=idx-2;
      else if(idx>=bodyStart+1 && raw[idx-1]===0x0a)candidateEnd=idx-1;
      if(candidateEnd>=0){
        const after=idx+delimiter.length;
        if(after+1<raw.length && raw[after]===0x2d && raw[after+1]===0x2d){
          partEnd=candidateEnd;closed=true;break;
        }
        let tail=after;
        while(tail<raw.length && (raw[tail]===0x20 || raw[tail]===0x09))tail++;
        if(tail+1<raw.length && raw[tail]===0x0d && raw[tail+1]===0x0a){
          partEnd=candidateEnd;nextPos=tail+2;break;
        }
        if(tail<raw.length && raw[tail]===0x0a){
          partEnd=candidateEnd;nextPos=tail+1;break;
        }
      }
      searchFrom=idx+1;
    }
    if(partEnd<bodyStart)return;
    const body=raw.subarray(bodyStart,partEnd);
    if(contentType==='application/json' || contentType.endsWith('+json')){
      if(body.length>maxMultipartJsonBytes){invalidMetadata=true;}
      else{
        try{
          const parsed=asRecord(JSON.parse(body.toString('utf8')));
          if(parsed)metadata=parsed;
          else invalidMetadata=true;
        }catch{invalidMetadata=true;}
      }
    }else if(contentType.startsWith('audio/') || contentType==='application/octet-stream'){
      if(!audio && hasAudioFormat(body,'mp3'))audio=Buffer.from(body);
    }else if(!fallbackAudio && hasAudioFormat(body,'mp3')){
      fallbackAudio=Buffer.from(body);
    }
    if(closed)break;
    pos=nextPos;
  }
  if(!closed)return;
  return {audio:audio??fallbackAudio,metadata,invalidMetadata};
}

async function elevenLabs(op:Operation,args:string):Promise<void>{
  const trimmed=args.trim();
  const match=/^(tts|stt|music)(?:\s+([\s\S]+))?$/.exec(trimmed);
  if(!match || !match[2]){warning(op,elevenLabsUsage);return;}
  const [,sub,rest]=match;
  if(sub==='tts'){
    const delim=rest.indexOf(' -- ');
    if(delim<0){warning(op,elevenLabsUsage);return;}
    const head=rest.slice(0,delim).trim().split(/\s+/);
    const text=rest.slice(delim+4).trim();
    const id=head[0],out=head[1];
    let modelId:string|undefined;
    if(head.length===4 && head[2]==='--model')modelId=head[3];
    else if(head.length!==2){warning(op,elevenLabsUsage);return;}
    if(!id || !voiceId.test(id) || op.hasSecret(id) || !text || text.length>5000 || op.hasSecret(text) || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(text)){
      warning(op,elevenLabsUsage);return;
    }
    if(modelId && (!/^[A-Za-z0-9_.-]{1,128}$/.test(modelId) || op.hasSecret(modelId))){warning(op,elevenLabsUsage);return;}
    const target=await outputFile(op,'speech','mp3',out);
    if(!target || stopped(op))return;
    if(!await op.confirm('Synthesize speech via native ElevenLabs route?',
      `Voice: ${id}${modelId?` · model: ${modelId}`:''}. Send ${text.length} characters to POST /v1/text-to-speech/${id} and save MP3 to ${op.safe(target,220)}. Charges may apply.`) || stopped(op))return;
    await perform(op,'Speech synthesis',async()=>{
      const audio=await op.request(`text-to-speech/${id}`,{method:'POST',body:{text,...(modelId?{model_id:modelId}:{})},
        query:{output_format:mp3Output},response:'bytes',timeoutMs:generationTimeout,maxBytes:maxInlineAudioBytes});
      if(stopped(op))return;
      if(!Buffer.isBuffer(audio) || !hasAudioFormat(audio,'mp3')){
        warning(op,'No valid MP3 audio was returned from ElevenLabs TTS. Nothing was saved; the request may have been charged.');return;
      }
      await op.save(target,audio);
      if(!stopped(op))op.notify(`ElevenLabs speech saved to ${op.safe(target,220)}.`);
    });
    return;
  }
  if(sub==='stt'){
    const tokens=rest.trim().split(/\s+/);
    const inputPath=tokens[0],out=tokens[1];
    let modelId:string|undefined;
    if(tokens.length===4 && tokens[2]==='--model')modelId=tokens[3];
    else if(tokens.length!==2){warning(op,elevenLabsUsage);return;}
    if(modelId && (!/^[A-Za-z0-9_.-]{1,128}$/.test(modelId) || op.hasSecret(modelId))){warning(op,elevenLabsUsage);return;}
    const effectiveModel=modelId??defaultElevenSttModel;
    const format=inputFormat(inputPath);
    if(!format){warning(op,'Choose a supported audio file: .mp3, .wav, .flac, .ogg, .oga or .opus.');return;}
    const bytes=await op.read(inputPath,uploadLimit);
    if(!hasAudioFormat(bytes,format)){warning(op,'The input audio does not match the filename format. No upload was sent.');return;}
    const target=await outputFile(op,'transcript','txt',out);
    if(!target || stopped(op))return;
    const ext=format==='opus'?'ogg':format;
    if(!await op.confirm('Transcribe audio via native ElevenLabs STT?',
      `Upload one ${ext.toUpperCase()} file (${bytes.length} bytes) using ${effectiveModel} to POST /v1/speech-to-text and save transcript to ${op.safe(target,220)}. Charges may apply.`) || stopped(op))return;
    await perform(op,'Audio transcription',async()=>{
      const form=new FormData();
      const source=bytes.buffer instanceof ArrayBuffer?new Uint8Array(bytes.buffer,bytes.byteOffset,bytes.byteLength):new Uint8Array(bytes);
      form.append('file',new Blob([source],{type:audioMime[ext]}),`audio.${ext}`);
      form.append('model_id',effectiveModel);
      const reply=asRecord(await op.request('speech-to-text',{method:'POST',body:form,response:'json',timeoutMs:generationTimeout}));
      if(stopped(op))return;
      const text=reply?.text;
      if(typeof text!=='string' || !text.trim() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(text)){
        warning(op,'No valid transcript text was returned. Nothing was saved; the request may have been charged.');return;
      }
      await op.save(target,text);
      if(!stopped(op))op.notify(`ElevenLabs transcript saved to ${op.safe(target,220)}.`);
    });
    return;
  }
  const delim=rest.indexOf(' -- ');
  if(delim<0){warning(op,elevenLabsUsage);return;}
  const head=rest.slice(0,delim).trim().split(/\s+/);
  const prompt=rest.slice(delim+4).trim();
  const variant=head[0] as ElevenMusicVariant,out=head[1];
  if(head.length!==2 || !elevenMusicVariants.includes(variant) || !prompt || prompt.length>4100 || op.hasSecret(prompt)){
    warning(op,elevenLabsUsage);return;
  }
  const isPlan=variant==='plan';
  const isDetailed=variant==='detailed' || variant==='detailed/stream';
  const target=await outputFile(op,'music',isPlan?'json':'mp3',out);
  if(!target || stopped(op))return;
  if(!await op.confirm(`Run ElevenLabs music (${variant})?`,
    `Send music prompt (${prompt.length} characters) to POST /v1/music/${variant} and save ${isPlan?'plan JSON':'MP3 audio'} to ${op.safe(target,220)}. Charges may apply.`) || stopped(op))return;
  await perform(op,'Music generation',async()=>{
    const startedAt=!op.fromTool && op.resultCard?performance.now():undefined;
    if(isPlan){
      const reply=await op.request('music/plan',{method:'POST',body:{prompt},response:'json',timeoutMs:generationTimeout,maxBytes:2*mib});
      if(stopped(op))return;
      const record=asRecord(reply);
      if(!record || 'error' in record || record.allowed===false){warning(op,'No valid music plan was returned.');return;}
      await op.save(target,JSON.stringify(record,null,2)+'\n');
      if(!stopped(op))op.notify(`ElevenLabs music plan saved to ${op.safe(target,220)}.`);
      return;
    }
    const raw=await op.request(`music/${variant}`,{method:'POST',body:{prompt},query:{output_format:mp3Output},
      response:'bytes',timeoutMs:generationTimeout,maxBytes:maxInlineAudioBytes});
    if(stopped(op))return;
    let audio:Buffer|undefined;
    let sections:number|undefined;
    if(Buffer.isBuffer(raw)){
      if(isDetailed){
        const parsed=parseMultipartMixed(raw);
        if(parsed){
          if(parsed.invalidMetadata || (parsed.metadata && ('error' in parsed.metadata || parsed.metadata.allowed===false))){
            warning(op,'The gateway returned invalid ElevenLabs detailed music metadata. Nothing was saved; the request may have been charged.');return;
          }
          audio=parsed.audio;
          const plan=asRecord(parsed.metadata?.composition_plan);
          if(Array.isArray(plan?.sections))sections=plan.sections.length;
        }else if(hasAudioFormat(raw,'mp3')){
          audio=raw;
        }
      }else if(hasAudioFormat(raw,'mp3')){
        audio=raw;
      }
    }
    if(!audio || !hasAudioFormat(audio,'mp3')){
      warning(op,'No valid MP3 audio was returned. Nothing was saved; the request may have been charged.');return;
    }
    const label=sections!==undefined?`Music (${sections} section${sections===1?'':'s'})`:'Music';
    await publish(op,target,audio,label,'music',`elevenlabs/music/${variant}`,startedAt);
  },{working:'Music generation'});
}

export const audioCommands:OperationCommand[]=[
  {name:'media translate',description:'Translate a local audio file to English text via omniroute.',run:(op,args)=>translate(op,args.trim()),complete:complete([...translationModels,'--combo '])},
  {name:'media voices',description:'Browse, pick, manage Fish Audio clones, or save a default/favourite ElevenLabs or Fish Audio voice.',run:(op,args)=>voices(op,args.trim()),complete:complete(['elevenlabs','fishaudio','fishaudio get','fishaudio create','fishaudio update','fishaudio delete','pick elevenlabs','pick fishaudio','default','favourite','favourites','defaults','clear','remove'])},
  {name:'media music',description:'Generate and save inline music via omniroute.',run:(op,args)=>music(op,args.trim()),complete:complete([...musicModels,'--combo '])},
  {name:'media sound',description:'Generate and save an ElevenLabs sound effect via omniroute.',run:(op,args)=>sound(op,args.trim()),complete:complete([...soundModels,'--combo '])},
  {name:'media elevenlabs',description:'Use native ElevenLabs TTS, STT, and music routes via omniroute.',run:(op,args)=>elevenLabs(op,args.trim()),complete:complete(['tts','stt','music plan','music detailed','music stream','music detailed/stream'])},
];

export const audioActions:NativeAction[]=[
  {name:'omniroute_translate',label:'Audio translation',access:'paid',background:true,description:'Upload one explicit local audio recording for translation to English. Save text privately without returning it.',
    fields:{model:{type:'string',max:160,description:'Exact translation model (openai/whisper-1, groq/whisper-large-v3) or combo/<name>'},
      input:{type:'string',max:512,description:'Workspace-relative audio file, up to 16 MiB'},
      output:{type:'string',max:220,description:'New .txt filename in the working directory'}},
    run:(op,p)=>translate(op,String(p.model),String(p.input),String(p.output))},
  {name:'omniroute_music',label:'Music',access:'paid',background:true,description:'Generate one piece of music and save returned audio, without following any URL.',
    fields:{model:{type:'string',max:160,description:'Exact inline audio model or combo/<name>'},
      prompt:{type:'string',max:4100,description:'Description (instrumental, up to 2000 characters for MiniMax)'},
      output:{type:'string',max:220,description:'New .wav for Vertex Lyria or .mp3 for other models'}},
    run:(op,p)=>music(op,String(p.model),String(p.prompt),String(p.output))},
  {name:'omniroute_sound',label:'Sound effect',access:'paid',background:true,description:'Generate one ElevenLabs sound effect and save a new MP3.',
    fields:{model:{type:'string',max:160,description:'Sound model (eleven_text_to_sound_v2, eleven_text_to_sound_v3) or combo/<name>'},
      prompt:{type:'string',max:2000,description:'Sound description'},
      output:{type:'string',max:220,description:'New .mp3 filename in the working directory'}},
    run:(op,p)=>sound(op,String(p.model),String(p.prompt),String(p.output))},
];
