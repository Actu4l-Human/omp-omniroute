import type {Model} from '@oh-my-pi/pi-ai';
import {modelTokenizers} from './model-metadata.ts';
import {PROVIDER,type ModelMetadata} from './catalog.ts';
import type {RequestRecord} from './telemetry.ts';

export type ModelTierInspection=Pick<RequestRecord,'requestedModel'|'requestedTier'|'servedTier'>;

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
  return {...(tokenizer && modelTokenizers.includes(tokenizer)?{tokenizer}:{}),
    ...(shortSeconds!==undefined || longSeconds!==undefined?{promptCache:{...(shortSeconds!==undefined?{shortSeconds}:{}),
      ...(longSeconds!==undefined?{longSeconds}:{})}}:{}),...(remote?{remoteCompaction:remote}:{})};
}

export function manualCompaction(details:ModelMetadata) {
  if(details.remoteCompaction==='v1')return 'Manual V1 · /omniroute-compact';
  if(details.remoteCompaction==='v2')return 'Manual V2 · /omniroute-compact';
}

export function inspectedHostModel(model:Model|undefined,id:string,speech:boolean,api:string|undefined) {
  if(model && model.provider===(speech?'omniroute-speech':PROVIDER) && model.id===id && model.api===api)return model;
}
