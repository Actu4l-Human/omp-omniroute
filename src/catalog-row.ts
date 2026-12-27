import {unsafeDisplayText} from './redaction.ts';

export type ModelKind = 'chat' | 'embedding' | 'image' | 'tts' | 'stt' | 'rerank';

export function isModelId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 512 && value.trim() !== '' && !unsafeDisplayText.test(value);
}

const endpointKinds:Record<string,ModelKind>={
  chat:'chat','chat-completions':'chat',responses:'chat',messages:'chat','anthropic-messages':'chat',
  embeddings:'embedding',rerank:'rerank',images:'image','images-generations':'image',
  'audio-speech':'tts','audio-transcriptions':'stt',
};
const nonChatFormats:Record<string,true>={
  audio:true,'audio-translations':true,'audio-generation':true,video:true,videos:true,music:true,ocr:true,decisions:true,systemone:true,
  'image-edits':true,'images-edits':true,search:true,'web-fetch':true,moderation:true,'ws:/responses':true,
};
// Live-synced OpenAI/Gemini/OpenRouter realtime, audio-only, transcribe, TTS, world-model,
// moderation, image-generation, music, and AQA rows can omit `type`, `api_format`, and
// `supported_endpoints`. Never default them to chat or let them fail `tools-required`.
const untypedImageId=/^(?:gemini|openrouter\/google)\/(?:gemini-[^/]+-image(?:$|[-.])|(?:gemini-)?nano-banana(?:$|[-.]))/i;
const untypedTtsId=/^openai\/tts-1(?:-hd)?-\d{4}$/i;
const untypedModerationId=/^openai\/(?:omni|text)-moderation(?:$|[-.])/i;
const untypedNonChatId=/^(?:(?:openrouter\/)?openai\/(?:gpt-(?:realtime|audio|live)(?:$|[-.])|.*(?:^|-)transcribe(?:$|[-.])|.*(?:^|-)tts(?:$|[-.]))|(?:gemini|openrouter\/google)\/lyria(?:$|[-.])|gemini\/(?:gemini-live(?:$|[-.])|genie-\d+(?:$|[-.])|aqa$)|(?:[^/]+\/)*llama-guard(?:$|[-.\d]))/i;

export function isUntypedModerationRow(row:Record<string,unknown>):boolean {
  if(row.type!=null || row.api_format!=null || row.custom===true || typeof row.id!=='string')return false;
  const endpoints=row.supported_endpoints;
  return (!Array.isArray(endpoints) || !endpoints.length) && untypedModerationId.test(row.id);
}

// An explicit type wins. A conversation endpoint can coexist with media;
// otherwise require one unambiguous specialty, never guess from a model name.
function endpointKind(row:Record<string,unknown>):ModelKind|undefined {
  const endpoints=row.supported_endpoints,format=row.api_format;
  if(!Array.isArray(endpoints) || !endpoints.length){
    if(typeof format==='string' && Object.hasOwn(endpointKinds,format))return endpointKinds[format];
    if(typeof format==='string' && Object.hasOwn(nonChatFormats,format))return;
    if(format==null && row.custom!==true && typeof row.id==='string'){
      if(untypedImageId.test(row.id))return 'image';
      if(untypedTtsId.test(row.id))return 'tts';
      if(untypedModerationId.test(row.id) || untypedNonChatId.test(row.id) ||
        typeof row.family==='string' && row.family.trim().toLowerCase()==='llama-guard')return;
    }
    return 'chat';
  }
  let kind:ModelKind|undefined,ambiguous=false;
  for(const endpoint of endpoints){
    const next=typeof endpoint==='string' && Object.hasOwn(endpointKinds,endpoint)?endpointKinds[endpoint]:undefined;
    if(next==='chat')return 'chat';
    if(!next || kind && kind!==next)ambiguous=true;
    kind=next;
  }
  return ambiguous?undefined:kind;
}

// Pagination uses the raw direction, even when a synced node emits a
// contradictory companion that must later be filtered from the roster.
export function catalogKind(row:Record<string,unknown>):ModelKind|undefined {
  if(row.type==null)return endpointKind(row);
  if(typeof row.type!=='string')return;
  const type=row.type.toLowerCase();
  if(type==='text' || type==='completion' || type==='chat')return 'chat';
  if(type==='embedding' || type==='image' || type==='rerank')return type;
  if(type!=='audio')return;
  if(row.subtype==null){
    const kind=endpointKind(row);
    return kind==='tts' || kind==='stt'?kind:undefined;
  }
  const subtype=typeof row.subtype==='string'?row.subtype.toLowerCase():undefined;
  return subtype==='speech'?'tts':subtype==='transcription'?'stt':undefined;
}
