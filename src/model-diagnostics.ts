import type {Model} from '@oh-my-pi/pi-ai';
import {modelTokenizers} from './model-metadata.ts';
import {PROVIDER,type ModelMetadata} from './catalog.ts';
import type {RequestRecord} from './telemetry.ts';

export type ModelTierInspection=Pick<RequestRecord,'requestedModel'|'requestedTier'|'servedTier'>;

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

export function manualCompaction(details:ModelMetadata) {
  if(details.remoteCompaction==='v1')return 'Manual V1 · /omniroute context compact';
  if(details.remoteCompaction==='v2')return 'Manual V2 · /omniroute context compact';
}

export function inspectedHostModel(model:Model|undefined,id:string,speech:boolean,api:string|undefined) {
  if(model && model.provider===(speech?'omniroute-speech':PROVIDER) && model.id===id && model.api===api)return model;
}
