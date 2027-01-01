import { constants, open } from 'node:fs/promises';
import {isAbsolute} from 'node:path';
import type {ModelPromptCache,ModelTokenizer} from '@oh-my-pi/pi-ai';
import {cacheTiers,exactMetadataId,maxCacheSeconds,modelTokenizers} from './model-metadata.ts';
import {unsafeDisplayText} from './redaction.ts';
import {isPublicModelRow,modelMigration,uniqueCatalogRows,type MigrationHint} from './selector-migrations.ts';

export const SPEECH_FORMATS = ['mp3','wav','pcm','opus','aac','flac'] as const;
export type SpeechFormat = (typeof SPEECH_FORMATS)[number];
export const SIDE_TURN_CACHE_MODES = ['always','turn-end','never'] as const;
type SideTurnCacheMode = (typeof SIDE_TURN_CACHE_MODES)[number];
const apis = {
  'openai-completions': {type:'chat'},
  'openai-responses': {type:'chat'},
  'anthropic-messages': {type:'chat'},
  'openai-embeddings': {type:'embedding'},
  'openai-images': {type:'image'},
  'openai-speech': {type:'audio',subtype:'speech'},
  'openai-transcriptions': {type:'audio',subtype:'transcription'},
  'openrouter-rerank': {type:'rerank'},
} as const;

export const SNAPCOMPACT_VARIANT=/^(?:\d+(?:x|on)\d+|cjk\d+|doc-\d+on\d+)[a-z]?-(?:bw|sent|dim|sent-dim)$/;
interface SnapcompactShapeOverride {variant:string;frameSize?:number;frame_size?:number}

export interface ModelOverride {
  name?: string;
  type?: 'chat' | 'text' | 'completion' | 'embedding' | 'image' | 'audio' | 'rerank';
  subtype?: 'speech' | 'transcription';
  api?: keyof typeof apis;
  context_length?: number;
  max_input_tokens?: number;
  max_output_tokens?: number;
  max_context_window?: number;
  context_promotion_target?: string;
  compaction_model?: string;
  remote_compaction?: 'v1' | 'v2';
  server_compaction?: boolean;
  snapcompact_shape?: SnapcompactShapeOverride;
  premium_multiplier?: number;
  encrypted_reasoning_trace?: boolean;
  signing_endpoint?: boolean;
  prefer_websockets?: boolean;
  side_turn_cache?: SideTurnCacheMode;
  omit_max_output_tokens?: boolean;
  tokenizer?: ModelTokenizer;
  prompt_cache?: ModelPromptCache;
  verified_audio_input?: boolean;
  verified_video_read?: boolean;
  verified_video_input?: boolean;
  speech_formats?: SpeechFormat[];
  image_count_budget?: number;
  capabilities?: { reasoning?: boolean; thinking?: boolean; supportsThinking?: boolean; vision?: boolean; tool_calling?: boolean; effort_tiers?: string[] };
  input_modalities?: string[];
  pricing?: {input?: number; output?: number; cached?: number; cache_creation?: number};
  pricingStatus?: 'estimated' | 'unknown' | 'variable';
}
export type ModelOverrides = Record<string, ModelOverride>;
export const EFFORT_TIERS=['none','minimal','low','medium','high','xhigh','max'] as const;
export interface OverrideDiagnostics {matched:number;unmatched:({id:string}&MigrationHint)[]}

interface OverrideEvidence {rows:readonly unknown[];absenceUsable:boolean}
export function auditOverrides(overrides:ModelOverrides,ids:Iterable<string>,evidence?:OverrideEvidence):OverrideDiagnostics {
  const available=ids instanceof Set?ids:new Set(ids);
  // Count raw exact matches even when this snapshot cannot prove absence.
  const exact=evidence?.absenceUsable?uniqueCatalogRows(evidence.rows):undefined;
  const diagnostics:OverrideDiagnostics={matched:0,unmatched:[]};
  for(const id of Object.keys(overrides)) {
    if(available.has(id)){diagnostics.matched++;continue;}
    const stripped=id.startsWith('omniroute/')?id.slice('omniroute/'.length):undefined;
    if(stripped!==undefined && available.has(stripped)){
      const row=exact?.(stripped);
      diagnostics.unmatched.push(!evidence || row && isPublicModelRow(row)?{id,suggestedId:stripped}:{id});
    }else diagnostics.unmatched.push({id,...(exact?modelMigration(stripped??id,available,exact):undefined)});
  }
  return diagnostics;
}
const MAX_BYTES=256*1024;
const forbidden=new Set(['__proto__','prototype','constructor']);
const fields:Record<keyof ModelOverride,true>={
  name:true,type:true,subtype:true,api:true,context_length:true,max_input_tokens:true,max_output_tokens:true,
  max_context_window:true,context_promotion_target:true,compaction_model:true,verified_audio_input:true,verified_video_read:true,verified_video_input:true,
  remote_compaction:true,server_compaction:true,snapcompact_shape:true,premium_multiplier:true,
  encrypted_reasoning_trace:true,signing_endpoint:true,prefer_websockets:true,side_turn_cache:true,omit_max_output_tokens:true,tokenizer:true,prompt_cache:true,
  speech_formats:true,image_count_budget:true,capabilities:true,input_modalities:true,pricing:true,pricingStatus:true,
};
class OverrideError extends Error {}
function fail():never {throw new OverrideError('Invalid model overrides in OMNIROUTE_OVERRIDES_FILE: unsupported field or value; use only supported override fields and values.');}
function record(value:unknown): Record<string,unknown> {
  if(!value || typeof value!=='object' || Array.isArray(value) || ![Object.prototype,null].includes(Object.getPrototypeOf(value))) fail();
  for(const key of Object.keys(value)) if(forbidden.has(key)) fail();
  return value as Record<string,unknown>;
}
function choices(value:unknown,allowed:readonly string[]):void {if(typeof value!=='string'||!allowed.includes(value)) fail();}
function strings(value:unknown,allowed:readonly string[],minimum=0):void {
  if(!Array.isArray(value)||value.length<minimum||value.length>allowed.length||new Set(value).size!==value.length) fail();
  for(const item of value) choices(item,allowed);
}
function validate(value:unknown):ModelOverrides {
  const all=record(value);
  for(const [id,candidate] of Object.entries(all)) {
    if(id.length>512 || !id.trim() || unsafeDisplayText.test(id)) fail();
    const row=record(candidate);
    for(const [key,v] of Object.entries(row)) {
      if(!Object.hasOwn(fields,key)) fail();
      if(key==='name'&&(typeof v!=='string'||!v.trim()||v.length>240||unsafeDisplayText.test(v))) fail();
      if(key==='type') choices(v,['chat','text','completion','embedding','image','audio','rerank']);
      if(key==='subtype') choices(v,['speech','transcription']);
      if(key==='api'&&(typeof v!=='string'||!Object.hasOwn(apis,v))) fail();
      if(key==='speech_formats') strings(v,SPEECH_FORMATS,1);
      if(key==='pricingStatus') choices(v,['estimated','unknown','variable']);
      if(['context_length','max_input_tokens','max_output_tokens','max_context_window'].includes(key)&&(typeof v!=='number'||!Number.isSafeInteger(v)||v<=0)) fail();
      if((key==='verified_audio_input'||key==='verified_video_read'||key==='verified_video_input') && typeof v!=='boolean')fail();
      if((key==='context_promotion_target'||key==='compaction_model') && (typeof v!=='string' || v.length>320 ||
        !/^omniroute\/[a-zA-Z0-9][a-zA-Z0-9_.-]*(?:\/[a-zA-Z0-9][a-zA-Z0-9_.-]*)*$/.test(v)))fail();
      if(key==='image_count_budget'&&(typeof v!=='number'||!Number.isSafeInteger(v)||v<1||v>2000)) fail();
      if(key==='tokenizer') choices(v,modelTokenizers);
      if(key==='side_turn_cache') choices(v,SIDE_TURN_CACHE_MODES);
      if(key==='remote_compaction') choices(v,['v1','v2']);
      if(key==='server_compaction' || key==='encrypted_reasoning_trace' || key==='signing_endpoint' || key==='prefer_websockets' || key==='omit_max_output_tokens'){
        if(typeof v!=='boolean') fail();
      }
      if(key==='premium_multiplier' && (typeof v!=='number' || !Number.isFinite(v) || v<=0 || v>1000)) fail();
      if(key==='snapcompact_shape'){
        const shape=record(v);
        const shapeKeys=Object.keys(shape);
        if(!shapeKeys.includes('variant') || shapeKeys.some(k=>k!=='variant' && k!=='frameSize' && k!=='frame_size')) fail();
        if(Object.hasOwn(shape,'frameSize') && Object.hasOwn(shape,'frame_size')) fail();
        if(typeof shape.variant!=='string' || !SNAPCOMPACT_VARIANT.test(shape.variant)) fail();
        const frame=shape.frameSize??shape.frame_size;
        if(frame!==undefined && (typeof frame!=='number' || !Number.isSafeInteger(frame) || frame<=0 || frame>8192)) fail();
      }
      if(key==='prompt_cache') for(const [tier,seconds] of Object.entries(record(v))) {
        choices(tier,cacheTiers);
        if(typeof seconds!=='number' || !Number.isSafeInteger(seconds) || seconds<0 || seconds>maxCacheSeconds)fail();
      }
      if(key==='input_modalities') strings(v,['text','image']);
      if(key==='capabilities') for(const [cap,c] of Object.entries(record(v))) {
        if(cap==='effort_tiers') strings(c,[...EFFORT_TIERS]);
        else if(!['reasoning','thinking','supportsThinking','vision','tool_calling'].includes(cap)||typeof c!=='boolean') fail();
      }
      if(key==='pricing') for(const [rate,n] of Object.entries(record(v))) {
        if(!['input','output','cached','cache_creation'].includes(rate)||typeof n!=='number'||!Number.isFinite(n)||n<0) fail();
      }
    }
    const api=row.api===undefined?undefined:apis[row.api as keyof typeof apis];
    const type=row.type==='text'||row.type==='completion'?'chat':row.type??api?.type;
    if(api && api.type!==type) fail();
    const subtype=api?.type==='audio'?api.subtype:row.subtype;
    if(row.subtype && row.subtype!==subtype) fail();
    if(type==='audio' ? !subtype : subtype!==undefined) fail();
    // A formats-only override can restrict an existing speech row without reclassifying it.
    if(row.speech_formats && type && subtype!=='speech') fail();
    if(row.tokenizer!==undefined || row.prompt_cache!==undefined || row.remote_compaction!==undefined ||
      row.server_compaction!==undefined || row.snapcompact_shape!==undefined || row.premium_multiplier!==undefined ||
      row.encrypted_reasoning_trace!==undefined || row.signing_endpoint!==undefined || row.prefer_websockets!==undefined ||
      row.side_turn_cache!==undefined || row.omit_max_output_tokens!==undefined || row.verified_video_input!==undefined){
      if(!exactMetadataId.test(id) || /^omniroute(?:-speech)?\//i.test(id) || type!==undefined && type!=='chat')fail();
      if((row.prompt_cache!==undefined || row.server_compaction!==undefined || row.signing_endpoint!==undefined) &&
        row.api!==undefined && row.api!=='anthropic-messages')fail();
      if((row.remote_compaction!==undefined || row.prefer_websockets!==undefined) &&
        row.api!==undefined && row.api!=='openai-responses')fail();
      if(row.verified_video_input!==undefined && row.api!==undefined && row.api!=='openai-completions')fail();
      if(row.encrypted_reasoning_trace!==undefined && row.api==='anthropic-messages')fail();
    }
  }
  return structuredClone(all) as ModelOverrides;
}
/** A missing path disables overrides; an explicitly configured unreadable file fails closed. */
export async function loadOverrides(path?:string):Promise<ModelOverrides> {
  if(path===undefined||path==='') return {};
  if(!isAbsolute(path) && process.env.OMP_UNTRUSTED_PROJECT==='1'){
    throw new OverrideError('Relative OMNIROUTE_OVERRIDES_FILE paths are refused in untrusted projects; set OMNIROUTE_OVERRIDES_FILE to an absolute trusted path or unset it.');
  }
  try {
    // A blocking POSIX open would wait for a FIFO writer before handle.stat() can reject it.
    const handle=await open(path,process.platform==='win32'?'r':constants.O_RDONLY|constants.O_NONBLOCK);
    try {
      const stat=await handle.stat();
      if(!stat.isFile()||stat.size>MAX_BYTES) throw new OverrideError('Set OMNIROUTE_OVERRIDES_FILE to a regular model overrides file of at most 256 KiB.');
      const bytes=Buffer.alloc(MAX_BYTES+1); let total=0;
      while(total<bytes.length) {
        const {bytesRead}=await handle.read(bytes,total,bytes.length-total,null);
        if(bytesRead===0) break; total+=bytesRead;
      }
      if(total>MAX_BYTES) throw new OverrideError('Model overrides file exceeds 256 KiB; reduce the file configured by OMNIROUTE_OVERRIDES_FILE.');
      let parsed:unknown;
      try {parsed=JSON.parse(bytes.subarray(0,total).toString('utf8').replace(/^\uFEFF/,''));} catch {throw new OverrideError('Model overrides file is not valid JSON; correct the JSON in OMNIROUTE_OVERRIDES_FILE.');}
      const entries=validate(parsed);
      if(!isAbsolute(path) && Object.values(entries).some(row=>row.max_context_window || row.context_promotion_target ||
        row.compaction_model || row.verified_audio_input || row.verified_video_read || row.verified_video_input!==undefined || row.remote_compaction!==undefined ||
        row.server_compaction!==undefined || row.snapcompact_shape!==undefined || row.premium_multiplier!==undefined ||
        row.encrypted_reasoning_trace!==undefined || row.signing_endpoint!==undefined || row.prefer_websockets!==undefined ||
        row.side_turn_cache!==undefined || row.omit_max_output_tokens!==undefined ||
        row.tokenizer!==undefined || row.prompt_cache!==undefined))
        throw new OverrideError('Native model metadata, context policy and verified attachment overrides require an absolute trusted OMNIROUTE_OVERRIDES_FILE path.');
      return entries;
    } finally {await handle.close();}
  } catch(error) {
    if(error instanceof OverrideError) throw error;
    if(error instanceof Error && 'code' in error && error.code==='ENOENT') throw new OverrideError('Model overrides file not found; set OMNIROUTE_OVERRIDES_FILE to an existing file (relative paths use the working directory), or unset it.');
    throw new OverrideError('Cannot read model overrides; check that OMNIROUTE_OVERRIDES_FILE names a readable regular file and that file permissions allow access, or unset it.');
  }
}
export function applyOverridesToRow(row:Record<string,unknown>,overrides:ModelOverrides):{effective:Record<string,unknown>;applied?:ModelOverride} {
  const id=row.id;
  if(typeof id!=='string'||!Object.hasOwn(overrides,id)) return {effective:row};
  // Revalidate programmatic callers too; never allow an ID, endpoint or credential override.
  const applied=validate({[id]:overrides[id]})[id];
  const effective={...row,...structuredClone(applied)} as Record<string,unknown>;
  for(const field of ['capabilities','pricing'] as const) if(applied[field]) {
    const original=row[field];
    effective[field]={...(original&&typeof original==='object'&&!Array.isArray(original)?original:{}),...applied[field]};
  }
  if(applied.api) Object.assign(effective,apis[applied.api]);
  if((applied.api||applied.type)&&effective.type!=='audio') delete effective.subtype;
  return {effective,applied};
}
