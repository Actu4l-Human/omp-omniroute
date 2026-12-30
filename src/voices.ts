import {audioMime,hasAudioFormat,type AudioFormat} from './audio-formats.ts';
import type {Catalog} from './catalog.ts';
import {commandWords} from './command-args.ts';
import {asRecord,GatewayError} from './gateway.ts';
import type {LocalStore} from './local-store.ts';
import {canConfirmRemoteMutation,type Operation} from './operations.ts';
import {containsCredential,credentialDigest} from './redaction.ts';

type Preference={model:string;voice:string;vendor:string;proof:string};
const limit=256;
const keyOf=({vendor,model,voice}:Omit<Preference,'proof'>)=>JSON.stringify(['voice',vendor,model,voice]);
function records(value:unknown){
  const entries:Preference[]=[];
  if(Array.isArray(value))for(const item of value.slice(0,limit)){
    const row=asRecord(item);
    if(!row || typeof row.model!=='string' || row.model.length>300 || typeof row.voice!=='string' ||
      !/^[a-z0-9_-]{1,128}$/i.test(row.voice) || typeof row.proof!=='string' || !/^[a-f0-9]{64}$/.test(row.proof) ||
      row.vendor!=='elevenlabs' && row.vendor!=='fishaudio')continue;
    entries.push({model:row.model,vendor:row.vendor,voice:row.voice,proof:row.proof});
  }
  return entries;
}
function matches(catalog:Catalog,id:string,vendor:string){
  const meta=catalog.speechTwins?.get(id)??catalog.metadata.get(id);
  if(!meta || meta.kind!=='tts' || !/^[a-z0-9_-]+\/[a-z0-9_.-]+$/i.test(id))return false;
  const owner=meta.raw.owned_by,prefix=id.split('/')[0];
  return (!owner || owner===vendor) && (prefix===vendor || owner===vendor &&
    (vendor==='elevenlabs' && prefix==='el' || vendor==='fishaudio' && prefix==='fish'));
}
export const voiceVendors=['elevenlabs','fishaudio'] as const;
export function defaultVoiceVendors(op:Operation){
  if(!op.store?.update || !op.catalogCurrent())return [];
  const {catalog}=op;
  return voiceVendors.filter(vendor=>catalog.models.some(row=>row.kind==='tts' && matches(catalog,row.id,vendor) && !op.hasSecret(row.id)));
}

export async function applyVoiceDefaults(catalog:Catalog,store:LocalStore,key:string,baseUrl:string){
  if(!catalog.models.some(row=>row.kind==='tts'))return;
  const saved=records(await store.read('voices').catch(()=>undefined));
  if(!saved.length)return;
  const voices=new Map<string,string>();
  for(const row of saved){
    if(!row.model || voices.has(row.model) || !matches(catalog,row.model,row.vendor) || containsCredential(row.voice,[key]) ||
      row.proof!==credentialDigest(key,baseUrl,keyOf(row)))continue;
    voices.set(row.model,row.voice);
  }
  for(const model of catalog.models){
    const voice=model.kind==='tts' && voices.get(model.id);
    if(voice)model.voice=voice;
  }
}

export async function savedVoices(op:Operation,action:'favourites'|'defaults'|'clear'|'remove'){
  if(!op.store?.update)throw new GatewayError('Voice preferences require a private OMP profile.','config');
  const defaults=action==='defaults'||action==='clear';
  const owned=records(await op.store.read('voices')).filter(row=>!!row.model===defaults && row.proof===op.hash(keyOf(row)) && !op.hasSecret(row.voice));
  if(!op.current())return;
  if(action==='favourites'||action==='defaults'){
    await op.report({title:`omniroute · voice ${action}`,headers:['Provider','Model','Voice ID'],rows:owned.map(row=>({cells:[row.vendor,row.model||'—',row.voice]})),
      empty:`No saved voice ${action} for this credential.`,notes:[defaults?'Clear a model preference with /omniroute media voices clear.':'Use voice_id in media.speech.speak or remove a favourite with /omniroute media voices remove.']});return;
  }
  if(!owned.length){op.notify('No matching voice preferences.');return;}
  const labels=owned.map(row=>`${row.model||row.vendor} · ${row.voice}`);
  const label=await op.choose(defaults?'Clear the saved speech default':'Remove a favourite voice',labels,'private');
  const selected=label && owned[labels.indexOf(label)];
  if(!selected || !await op.confirm('Remove this local voice preference?',label) || !op.current())return;
  await op.store.update('voices',old=>op.current()?records(old).filter(row=>row.proof!==selected.proof):old);
  if(defaults && op.current())await op.refresh?.();
  if(op.current())op.notify('Voice preference removed. Cached models can retain old defaults until the next successful discovery.');
}

export async function selectVoice(op:Operation,vendor:string,voice:string,favourite:boolean){
  if(!op.store?.update)throw new GatewayError('Voice preferences require a private OMP profile.','config');
  if(!/^[a-z0-9_-]{1,128}$/i.test(voice) || /^(?:sk-|oma_live_|olx_)/i.test(voice) || op.hasSecret(voice))return;
  let model='';
  if(!favourite){
    if(!op.catalogCurrent())throw new GatewayError('Refresh the live catalog before choosing a voice default.','config');
    const rows=op.catalog.models.filter(m=>m.kind==='tts' && matches(op.catalog,m.id,vendor) && !op.hasSecret(m.id)).map(m=>m.id);
    if(!rows.length){op.notify(`No matching ${vendor} speech models in this catalog.`,'warning');return;}
    const selected=await op.choose('Choose the exact speech model',rows);
    if(!selected || !rows.includes(selected))return;
    model=selected;
  }
  const scope=favourite?'This ID is a local favourite only. No speech request is sent.':
    `Use as the native speech default on ${model}. Use a public voice ID only: all keys in this OMP profile can see or use cached model defaults during outages or after a key change. Explicit voices take precedence.`;
  if(!await op.confirm(favourite?'Save favourite voice ID?':'Allow this shared voice default?',`${vendor} · ${voice}\n${scope}`))return;
  const entry={vendor,model,voice},proof=op.hash(keyOf(entry));
  let saved=false;
  await op.store.update('voices',old=>{
    if(!op.current() || model && !op.catalogCurrent())return old;
    saved=true;
    const other=records(old).filter(row=>row.proof!==proof && (!model || row.model!==model || row.proof!==op.hash(keyOf(row))));
    return [{...entry,proof},...other.slice(0,limit-1)];
  });
  if(!saved || !op.current())return;
  if(favourite){op.notify('Favourite voice saved. Use /omniroute media voices favourites.');return;}
  const refreshed=await op.refresh?.();
  if(op.current())op.notify(refreshed?'Voice preference saved and catalog refreshed.':'Voice preference saved. Run /omniroute status refresh to update the native speech model.',refreshed?'info':'warning');
}

const fishVoiceId=/^[A-Za-z0-9_-]{1,128}$/;
const fishTrainMode=/^[a-z][a-z0-9_-]{0,31}$/;
const fishAudioLimit=16*1024*1024;
const fishCrudUsage='Usage: /omniroute media voices fishaudio get <voiceId> | create <title> --audio <file> [--description <text>] [--visibility private|public] [--train-mode <mode>] | update <voiceId> [--title <text>] [--description <text>] [--visibility private|public] | delete <voiceId>';

function confirmedEmptyOrRecord(value:unknown):boolean {
  if(value===undefined || value===null || value==='')return true;
  const record=asRecord(value);
  return !!record && !('error' in record) && record.allowed!==false;
}

function audioFileFormat(name:string):AudioFormat|undefined {
  if(!name.includes('.'))return;
  const ext=name.slice(name.lastIndexOf('.')+1).toLowerCase();
  if(ext==='oga')return 'ogg';
  if(Object.hasOwn(audioMime,ext))return ext as AudioFormat;
}

function safeFishField(op:Operation,value:string,max:number):string|undefined {
  const trimmed=value.trim();
  if(!trimmed || trimmed.length>max || /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(trimmed) || op.hasSecret(trimmed))return;
  return trimmed;
}

/** Handle Fish Audio voice clone CRUD (`get`, `create`, `update`, `delete`). */
export async function fishAudioVoiceCrud(op:Operation,subcommand:string,rest:string):Promise<void> {
  const words=commandWords(rest);
  if(!words){op.notify(fishCrudUsage,'warning');return;}
  if(subcommand==='get'){
    const id=words[0];
    if(words.length!==1 || !id || !fishVoiceId.test(id) || op.hasSecret(id)){op.notify(fishCrudUsage,'warning');return;}
    const result=asRecord(await op.request(`providers/fishaudio/voices/${id}`,{method:'GET',maxBytes:256*1024}));
    if(op.signal.aborted || !op.current())return;
    if(!result || 'error' in result || result.allowed===false){op.notify('The gateway did not return a valid Fish Audio voice.','warning');return;}
    const returnedId=typeof result._id==='string'?result._id:typeof result.id==='string'?result.id:id;
    const title=typeof result.title==='string' && !op.hasSecret(result.title)?op.safe(result.title,120):'—';
    const visibility=typeof result.visibility==='string'?op.safe(result.visibility,32):'—';
    const state=typeof result.state==='string'?op.safe(result.state,32):'—';
    const description=typeof result.description==='string' && !op.hasSecret(result.description)?op.safe(result.description,300):undefined;
    await op.report({title:'omniroute · Fish Audio voice',headers:['Voice ID','Title','Visibility','State'],
      rows:[{cells:[op.safe(returnedId,128),title,visibility,state],...(description?{details:[description]}:{})}]});
    return;
  }
  if(subcommand==='create'){
    if(!words.length){op.notify(fishCrudUsage,'warning');return;}
    const title=safeFishField(op,words[0],120);
    if(!title){op.notify('Provide a valid, credential-free voice title (1–120 characters).','warning');return;}
    let audioPath:string|undefined,description:string|undefined,visibility='private',trainMode:string|undefined;
    for(let i=1;i<words.length;i+=2){
      const flag=words[i],val=words[i+1];
      if(!val){op.notify(fishCrudUsage,'warning');return;}
      if(flag==='--audio' && audioPath===undefined)audioPath=val;
      else if(flag==='--description' && description===undefined){
        const clean=safeFishField(op,val,500);
        if(!clean){op.notify('Provide a valid, credential-free description (1–500 characters).','warning');return;}
        description=clean;
      }else if(flag==='--visibility' && (val==='private' || val==='public'))visibility=val;
      else if(flag==='--train-mode' && trainMode===undefined && fishTrainMode.test(val) && !op.hasSecret(val))trainMode=val;
      else{op.notify(fishCrudUsage,'warning');return;}
    }
    const effectiveTrainMode=trainMode??'fast';
    if(!audioPath){op.notify(fishCrudUsage,'warning');return;}
    const format=audioFileFormat(audioPath);
    if(!format){op.notify('Choose a supported sample audio file (.mp3, .wav, .flac, .ogg, .oga, .opus).','warning');return;}
    const bytes=await op.read(audioPath,fishAudioLimit);
    if(!hasAudioFormat(bytes,format)){op.notify('The sample audio file does not match its filename format. No upload sent.','warning');return;}
    if(!await op.confirm('Create a Fish Audio cloned voice?',
      `Upload local audio sample (${bytes.length} bytes, ${format.toUpperCase()}) to OmniRoute / Fish Audio to create voice "${op.safe(title,120)}" (visibility: ${visibility}, train_mode: ${effectiveTrainMode}). Charges may apply.`) ||
      op.signal.aborted || !op.current())return;
    const form=new FormData();
    const ext=format==='opus'?'ogg':format;
    const source=bytes.buffer instanceof ArrayBuffer?new Uint8Array(bytes.buffer,bytes.byteOffset,bytes.byteLength):new Uint8Array(bytes);
    form.append('voices',new Blob([source],{type:audioMime[ext]}),`sample.${ext}`);
    form.append('title',title);
    form.append('type','tts');
    form.append('train_mode',effectiveTrainMode);
    form.append('visibility',visibility);
    if(description)form.append('description',description);
    const created=asRecord(await op.request('providers/fishaudio/voices',{method:'POST',body:form,response:'json',maxBytes:256*1024}));
    if(op.signal.aborted || !op.current())return;
    const createdId=typeof created?._id==='string'?created._id:typeof created?.id==='string'?created.id:undefined;
    if(!created || 'error' in created || created.allowed===false || !createdId || !fishVoiceId.test(createdId) || op.hasSecret(createdId)){
      op.notify('Fish Audio voice creation was not confirmed. Check /omniroute media voices fishaudio before retrying.','warning');return;
    }
    await op.report({title:'omniroute · Fish Audio voice created',headers:['Voice ID','Title','Visibility'],
      rows:[{cells:[createdId,op.safe(title,120),visibility]}]});
    return;
  }
  if(subcommand==='update'){
    const id=words[0];
    if(!id || !fishVoiceId.test(id) || op.hasSecret(id) || words.length<3){op.notify(fishCrudUsage,'warning');return;}
    const body:Record<string,string>={};
    for(let i=1;i<words.length;i+=2){
      const flag=words[i],val=words[i+1];
      if(!val){op.notify(fishCrudUsage,'warning');return;}
      if(flag==='--title' && body.title===undefined){
        const clean=safeFishField(op,val,120);
        if(!clean){op.notify('Provide a valid, credential-free title (1–120 characters).','warning');return;}
        body.title=clean;
      }else if(flag==='--description' && body.description===undefined){
        const clean=safeFishField(op,val,500);
        if(!clean){op.notify('Provide a valid, credential-free description (1–500 characters).','warning');return;}
        body.description=clean;
      }else if(flag==='--visibility' && body.visibility===undefined && (val==='private' || val==='public')){
        body.visibility=val;
      }else{op.notify(fishCrudUsage,'warning');return;}
    }
    if(!Object.keys(body).length){op.notify(fishCrudUsage,'warning');return;}
    if(!await op.confirm('Update Fish Audio voice metadata?',
      `Update Fish Audio voice ${id} fields: ${Object.keys(body).join(', ')}.`) || op.signal.aborted || !op.current())return;
    const updated=await op.request(`providers/fishaudio/voices/${id}`,{method:'PATCH',body,maxBytes:256*1024});
    if(op.signal.aborted || !op.current())return;
    if(!confirmedEmptyOrRecord(updated)){op.notify('Fish Audio voice update was not confirmed.','warning');return;}
    op.notify(`Fish Audio voice ${id} updated.`,'info');
    return;
  }
  if(subcommand==='delete'){
    const id=words[0];
    if(words.length!==1 || !id || !fishVoiceId.test(id) || op.hasSecret(id)){op.notify(fishCrudUsage,'warning');return;}
    const ready=()=>canConfirmRemoteMutation(op);
    if(!ready()){op.notify('Delete Fish Audio voices from the idle main OMP terminal outside plan mode. No request sent.','warning');return;}
    const approved=await op.confirm('Delete Fish Audio voice?',
      `Permanently delete Fish Audio voice ${id} from OmniRoute / Fish Audio. This cannot be undone.`);
    if(!ready() || approved!==true)return;
    const deleted=await op.request(`providers/fishaudio/voices/${id}`,{method:'DELETE',maxBytes:64*1024},ready);
    if(op.signal.aborted || !op.current())return;
    if(!confirmedEmptyOrRecord(deleted)){op.notify('Fish Audio voice deletion was not confirmed.','warning');return;}
    op.notify(`Fish Audio voice ${id} deleted.`,'info');
    return;
  }
  op.notify(fishCrudUsage,'warning');
}
