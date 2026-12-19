import type {Model} from '@oh-my-pi/pi-ai';
import {isExplicitLegacyGeminiRow,modelTokenizers} from './model-metadata.ts';
import {PROVIDER,type ModelMetadata,type OmniRouteModel} from './catalog.ts';
import type {RequestRecord,Tier} from './telemetry.ts';

export type ModelTierInspection=Pick<RequestRecord,'requestedModel'|'requestedTier'|'servedTier'>;

// Typed against telemetry's closed Tier union so a new literal must be classified here too.
const tierProtocols:Readonly<Record<Tier,'openai'|'claude'>>={auto:'openai',default:'openai',flex:'openai',scale:'openai',
  priority:'openai',ultrafast:'openai',fast:'claude',standard:'claude'};

/** Requested is the observed wire field; reported is the response's own field. Neither proves service, and only allowlisted literals are shown. */
export function tierObservation({requestedTier,servedTier}:ModelTierInspection):string {
  const sent=requestedTier!==undefined && Object.hasOwn(tierProtocols,requestedTier)?requestedTier as Tier:undefined;
  const reported=servedTier!==undefined && Object.hasOwn(tierProtocols,servedTier)?servedTier as Tier:undefined;
  const parts=[`Requested: ${sent??(requestedTier===undefined?'unobserved':requestedTier==='not-requested'?'none':'unrecognized')}`,
    `Reported: ${reported??'not reported'}`];
  // `auto` asks the gateway to choose, so any reported tier is consistent with it.
  if(sent && sent!=='auto')parts.push(!reported?'not confirmed':tierProtocols[sent]!==tierProtocols[reported]?
    'not comparable':sent===reported?'not proof of service':'Mismatch: not confirmed');
  return parts.join(' · ');
}

/** A displayed registry ID is not proof of what OMP will serialize. A role
 * can also inherit its effort, so every selectable backing ID must agree. */
export function preservesWireId(model:Model):boolean {
  if((model.requestModelId??model.id)!==model.id)return false;
  const routes=model.thinking?.effortRouting;
  if(routes && Object.values(routes).some(id=>id!==undefined && id!==model.id))return false;
  const compat=model.compat;
  if(compat && 'wireModelIdMode' in compat && (compat.wireModelIdMode??'raw')!=='raw')return false;
  const extra=compat && 'extraBody' in compat?compat.extraBody:undefined;
  return !extra || !Object.hasOwn(extra,'model') || extra.model===model.id;
}

/** Diagnostics describe the OMP mapping, not gateway behavior. Never expose endpoint overrides or alternate model IDs. */
export function modelDiagnostics(model:Model|undefined) {
  if(!model)return {};
  const {tokenizer,promptCache,remoteCompaction}=model;
  const short=promptCache?.short,long=promptCache?.long;
  const shortSeconds=typeof short==='number' && Number.isFinite(short) && short>0?short:undefined;
  const longSeconds=typeof long==='number' && Number.isFinite(long) && long>0?long:undefined;
  const remote=remoteCompaction && (remoteCompaction.enabled===false?'disabled':
    remoteCompaction.v2StreamingEnabled===true?'configured streaming (V2)':
    remoteCompaction.enabled===true || remoteCompaction.endpoint?'configured endpoint':'model policy');
  return {...(!preservesWireId(model)?{wireIdOverridden:true}:{}),
    ...(tokenizer && modelTokenizers.includes(tokenizer)?{tokenizer}:{}),
    ...(shortSeconds!==undefined || longSeconds!==undefined?{promptCache:{...(shortSeconds!==undefined?{shortSeconds}:{}),
      ...(longSeconds!==undefined?{longSeconds}:{})}}:{}),...(remote?{remoteCompaction:remote}:{})};
}

export const STRUCTURED_OUTPUT_CAUTION='structured output may be omitted when tools are present' as const;
export function structuredOutputCaution(model:OmniRouteModel,details:ModelMetadata):typeof STRUCTURED_OUTPUT_CAUTION|undefined{
  if(details.kind!=='chat' || model.supportsTools===false || !model.api ||
    !['omniroute-chat','openai-completions','anthropic-messages'].includes(model.api) ||
    !isExplicitLegacyGeminiRow(model.id,details.raw))return;
  const caps=details.raw.capabilities;
  if(caps && typeof caps==='object' && 'tool_calling' in caps && caps.tool_calling===false)return;
  return STRUCTURED_OUTPUT_CAUTION;
}

export const ADVERTISED_VIDEO_INPUT='advertises video input (Chat video_url); not sendable from OMP' as const;
export function hasVerifiedVideoRead(model:OmniRouteModel):boolean{
  return model.api==='openai-responses' && !!model.compat && 'supportsVideoRead' in model.compat && model.compat.supportsVideoRead===true;
}
export function videoInputEvidence(model:OmniRouteModel,details:ModelMetadata):typeof ADVERTISED_VIDEO_INPUT|undefined{
  const inputs=details.raw.input_modalities;
  if(details.kind==='chat' && Array.isArray(inputs) && inputs.includes('video') && !hasVerifiedVideoRead(model))return ADVERTISED_VIDEO_INPUT;
}

export function manualCompaction(details:ModelMetadata) {
  if(details.remoteCompaction==='v1')return 'Manual V1 · /omniroute context compact';
  if(details.remoteCompaction==='v2')return 'Manual V2 · /omniroute context compact';
}

export function inspectedHostModel(model:Model|undefined,id:string,speech:boolean,api:string|undefined) {
  if(model && model.provider===(speech?'omniroute-speech':PROVIDER) && model.id===id && model.api===api)return model;
}
