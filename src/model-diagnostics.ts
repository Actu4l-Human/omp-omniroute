import type {Model} from '@oh-my-pi/pi-ai';
import type {ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import {isExplicitLegacyGeminiRow,modelTokenizers} from './model-metadata.ts';
import {positiveInt,PROVIDER,type ModelMetadata,type OmniRouteModel} from './catalog.ts';
import {SIDE_TURN_CACHE_MODES,SNAPCOMPACT_VARIANT} from './overrides.ts';
import type {RequestRecord,Tier} from './telemetry.ts';
import {wireVision} from './vision-wire.ts';
import {isReplayedRequest} from './context-metrics.ts';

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
  const {tokenizer,promptCache,remoteCompaction,snapcompactShape,premiumMultiplier,sideTurnCache,omitMaxOutputTokens}=model;
  const variant=snapcompactShape?.variant;
  const frameSize=positiveInt(snapcompactShape?.frameSize);
  const multiplier=typeof premiumMultiplier==='number' && Number.isFinite(premiumMultiplier) && premiumMultiplier>0?premiumMultiplier:undefined;
  const validSideTurnCache=sideTurnCache && SIDE_TURN_CACHE_MODES.includes(sideTurnCache)?sideTurnCache:undefined;
  const validOmitMaxOutputTokens=typeof omitMaxOutputTokens==='boolean'?omitMaxOutputTokens:undefined;
  const short=promptCache?.short,long=promptCache?.long;
  const shortSeconds=typeof short==='number' && Number.isFinite(short) && short>0?short:undefined;
  const longSeconds=typeof long==='number' && Number.isFinite(long) && long>0?long:undefined;
  const remote=remoteCompaction && (remoteCompaction.enabled===false?'disabled':
    remoteCompaction.v2StreamingEnabled===true?'configured streaming (V2)':
    remoteCompaction.enabled===true || remoteCompaction.endpoint?'configured endpoint':'model policy');
  return {...(!preservesWireId(model)?{wireIdOverridden:true}:{}),
    ...(tokenizer && modelTokenizers.includes(tokenizer)?{tokenizer}:{}),
    ...(variant && SNAPCOMPACT_VARIANT.test(variant)?
      {snapcompactShape:{variant,...(frameSize!==undefined?{frameSize}:{})}}:{}),
    ...(multiplier!==undefined?{premiumMultiplier:multiplier}:{}),
    ...(validSideTurnCache!==undefined?{sideTurnCache:validSideTurnCache}:{}),
    ...(validOmitMaxOutputTokens!==undefined?{omitMaxOutputTokens:validOmitMaxOutputTokens}:{}),
    ...(shortSeconds!==undefined || longSeconds!==undefined?{promptCache:{...(shortSeconds!==undefined?{shortSeconds}:{}),
      ...(longSeconds!==undefined?{longSeconds}:{})}}:{}),...(remote?{remoteCompaction:remote}:{})};
}

const STRUCTURED_OUTPUT_CAUTION='structured output may be omitted when tools are present' as const;
export function structuredOutputCaution(model:OmniRouteModel,details:ModelMetadata):typeof STRUCTURED_OUTPUT_CAUTION|undefined{
  if(details.kind!=='chat' || model.supportsTools===false || !model.api ||
    !['openai-completions','anthropic-messages'].includes(model.api) ||
    !isExplicitLegacyGeminiRow(model.id,details.raw))return;
  const caps=details.raw.capabilities;
  if(caps && typeof caps==='object' && 'tool_calling' in caps && caps.tool_calling===false)return;
  return STRUCTURED_OUTPUT_CAUTION;
}

const ADVERTISED_VIDEO_INPUT='advertises video input (Chat video_url); not mapped by omniroute' as const;
export function hasVerifiedVideoRead(model:OmniRouteModel):boolean{
  return model.api==='openai-responses' && !!model.compat && 'supportsVideoRead' in model.compat && model.compat.supportsVideoRead===true;
}
export function videoInputEvidence(model:OmniRouteModel,details:ModelMetadata):typeof ADVERTISED_VIDEO_INPUT|undefined{
  const inputs=details.raw.input_modalities;
  if(details.kind==='chat' && Array.isArray(inputs) && inputs.includes('video') && !hasVerifiedVideoRead(model) && !model.input.includes('video'))return ADVERTISED_VIDEO_INPUT;
}

export function manualCompaction(details:ModelMetadata) {
  if(details.remoteCompaction==='v1')return 'Manual V1 · /omniroute context compact';
  if(details.remoteCompaction==='v2')return 'Manual V2 · /omniroute context compact';
}

export function inspectedHostModel(model:Model|undefined,id:string,speech:boolean,api:string|undefined) {
  if(model && model.provider===(speech?'omniroute-speech':PROVIDER) && model.id===id && model.api===api)return model;
}

export type ModelAvailability='current'|'cached'|'incomplete'|'unverified';
export const modelAvailabilityLabel:Readonly<Record<ModelAvailability,string>>={
  current:'Current local discovery · no live probe',cached:'Cached local roster · freshness unverified',
  incomplete:'Incomplete local discovery · not a current roster',unverified:'Local roster · current authority or freshness unverified',
};

/** Check the provider, protocol and kind, then require a unique row before treating it as selectable. */
export function exactHostModel(models:readonly Model[],model:OmniRouteModel,speech:boolean,current:(candidate:Model)=>boolean):Model|undefined {
  const provider=speech?'omniroute-speech':PROVIDER;
  let found:Model|undefined;
  for(const candidate of models){
    if(candidate.provider!==provider || candidate.id!==model.id)continue;
    if(found)return;
    found=candidate;
  }
  if(found && found.api===model.api && (found.kind??'chat')===(model.kind??'chat') && current(found))return found;
}

export function localHostModels(ctx:ExtensionContext,includeSpecialty:boolean):Model[] {
  // ctx.models.list() normally returns chat only. Specialty views need the scoped, no-refresh registry query.
  if(includeSpecialty && ctx.modelRegistry?.getAvailableForProviders)return ctx.modelRegistry.getAvailableForProviders(hostProviders,'all');
  return ctx.models?.list?.()??[];
}
const hostProviders=new Set([PROVIDER,'omniroute-speech']);

export function modelCoolingDown(ctx:ExtensionContext,model:Model):boolean {
  // These are exact OmniRoute rows, not aggregator models with a host upstream pin.
  return ctx.modelRegistry?.isSelectorSuppressed?.(`${model.provider}/${model.id}`)===true;
}

export function visionWireEvidence(model:Model|undefined):string {
  if(!model || !preservesWireId(model))return 'Not verified · no exact native wire evidence';
  const sends=wireVision(model);
  return sends===true?'OMP can send images · gateway acceptance untested':sends===false?'OMP omits images on this route':
    'Not verified · native wire policy unavailable';
}

/** Only repeat a target already reviewed for this mapping. Local OMP overrides may name an unrelated provider or private identifier. */
export function modelPolicyTarget(effective:string|undefined,mapped:string|undefined):string|undefined {
  return effective===undefined?undefined:effective===mapped?mapped:'Different target configured in OMP';
}

export function modelRoleEvidence(model:Model,details:ModelMetadata):string {
  switch(model.kind??'chat'){
    case 'chat':return model.supportsTools===false || details.tools===false?'Native tools unavailable for chat roles':'Chat role candidate';
    case 'image':return 'Image generation candidate';
    case 'tts':return 'Speech candidate';
    case 'stt':return 'Dictation candidate';
    default:return 'Specialty model · not a standard chat role candidate';
  }
}

/** A host window is an effective policy value, not an upstream declaration or proof of usable input. */
export function contextEvidence(details:ModelMetadata,model?:Model,activeWindow?:number|null,mappedMaximum?:number) {
  const {limits,raw,appliedOverrides}=details;
  const declaredContext=positiveInt(raw?.context_length),declaredInput=positiveInt(raw?.max_input_tokens),
    declaredOutput=positiveInt(raw?.max_output_tokens);
  const mappedInput=limits?.maxInputTokens;
  const verifiedInputCap=declaredInput===undefined?mappedInput:mappedInput===undefined?declaredInput:Math.min(declaredInput,mappedInput);
  const window=positiveInt(activeWindow)??positiveInt(model?.contextWindow);
  const verifiedContext=!!(declaredContext || declaredInput || limits?.contextLength || limits?.maxInputTokens);
  const explicitStandard=positiveInt(appliedOverrides?.context_length);
  // An arbitrary host override is not fresh gateway evidence for a wider limit.
  const verifiedMaximum=positiveInt(mappedMaximum);
  // A separate input ceiling always wins. A declared standard window can be
  // exceeded only by an independently mapped, verified maximum.
  const advertisedMaximum=explicitStandard===undefined?declaredContext??limits?.contextLength:
    Math.min(explicitStandard,declaredContext??Infinity);
  const ceiling=verifiedMaximum===undefined?advertisedMaximum:Math.max(advertisedMaximum??0,verifiedMaximum);
  const usableInput=window!==undefined && verifiedContext?Math.min(window,verifiedInputCap??Infinity,ceiling??Infinity):undefined;
  const hostOutput=positiveInt(model?.maxTokens);
  const mappedOutput=limits?.maxTokens;
  const output=hostOutput??mappedOutput;
  const outputCap=output===undefined?undefined:Math.min(output,declaredOutput??Infinity,limits?.maxOutputTokens??Infinity);
  return {declaredContext,declaredInput,declaredOutput,verifiedInputCap,mappedWindow:limits?.contextWindow,mappedOutput,
    window,usableInput,outputCap,verifiedContext};
}

export function lastRoutedWindow(requests:readonly Pick<RequestRecord,'requestedModel'|'contextWindow'|'cacheHit'|'cacheStatus'|'cacheSyntheticLatency'|'idempotentReplay'>[],id:string):number|undefined {
  return requests.find(row=>row.requestedModel===id && !isReplayedRequest(row) && positiveInt(row.contextWindow)!==undefined)?.contextWindow;
}
