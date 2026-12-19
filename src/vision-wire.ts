import type {Model} from '@oh-my-pi/pi-ai';

// Node adapters do not load OMP's Bun runtime. Some compiled hosts may not
// expose this subpath; missing policy is not evidence that images are sent.
const native=process.versions.bun?await import('@oh-my-pi/pi-ai/providers/vision-guard').catch(()=>undefined):undefined;

/** Effective native serialization policy, not proof of gateway acceptance. */
export function wireVision(model:Model):boolean|undefined {
 if((model.kind??'chat')!=='chat')return;
 switch(model.api){
  case 'openai-completions':case 'openai-responses':case 'anthropic-messages':
   return native?.sendsImageInputOnWire?.(model);
  // The legacy cache adapter rewrites its descriptor before delegation.
  default:return undefined;
 }
}

export function visionEvidence(advertised:boolean|undefined,wire:boolean|undefined):string {
 const declaration=advertised===undefined?'gateway image support unknown':advertised?'gateway advertises images':'gateway does not advertise images';
 return `${declaration}; ${wire===undefined?'OMP image wire not verified':wire?'OMP would send images; gateway acceptance untested':'OMP omits images'}`;
}
