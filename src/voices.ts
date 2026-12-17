import type {Catalog} from './catalog.ts';
import {asRecord,GatewayError} from './gateway.ts';
import type {LocalStore} from './local-store.ts';
import type {Operation} from './operations.ts';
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
      empty:`No saved voice ${action} for this credential.`,notes:[defaults?'Clear a model preference with /omniroute media voices clear.':'Use voice_id in tts or remove a favourite with /omniroute media voices remove.']});return;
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
    `Use as the native tts default on ${model}. Use a public voice ID only: all keys in this OMP profile can see or use cached model defaults during outages or after a key change. Explicit voices take precedence.`;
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
