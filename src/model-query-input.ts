import {containsCredentialText} from './redaction.ts';

export const modelQueryCapabilities=['attachment','reasoning','structured_output','temperature','thinking','tool_calling','vision'] as const;
export const modelQueryKinds=['chat','audio','embedding','image','moderation','music','rerank','video'] as const;
export const modelQueryDefaultLimit=20,modelQueryMaxLimit=100;

interface ModelQueryBody {
  capabilities?:typeof modelQueryCapabilities[number][];
  min_context?:number;
  max_output?:number;
  kind?:typeof modelQueryKinds[number];
  q?:string;
  owned_by?:string;
  exclude?:string[];
  limit?:number;
}

const secretText=/\b(?:sk-|oma_live_|olx_|github_pat_|gh[pousr]_|xox[baprs]-|AIza)[\w-]{8,}|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\bbearer\s+\S+|\beyJ[\w-]+\.[\w-]+\.[\w-]+|\b(?:secret|password|authorization|token|(?:access|session|acl)[ _-]?token|api[ _-]?key)\s*:\s*\S+/i;
const hasQuerySecret=(value:string)=>secretText.test(value) || containsCredentialText(value);
const modelId=/^[a-z0-9][a-z0-9_.:@+()-]*(?:\/[a-z0-9][a-z0-9_.:@+()-]*)*$/i;
export function isQueryModelId(value:unknown):value is string{
  return typeof value==='string' && value.length<=300 && modelId.test(value) && !value.includes(':/') &&
    !/^(?:users|home|tmp|var)\//i.test(value) && !hasQuerySecret(value);
}

function list(value:unknown,max:number,item:(entry:unknown)=>boolean):boolean{
  if(!Array.isArray(value) || Object.getPrototypeOf(value)!==Array.prototype || value.length>max ||
    Reflect.ownKeys(value).length!==value.length+1)return false;
  const seen=new Set<unknown>();
  for(let i=0;i<value.length;i++){
    const entry=Object.getOwnPropertyDescriptor(value,i);
    if(!entry || !('value' in entry) || !item(entry.value) || seen.has(entry.value))return false;
    seen.add(entry.value);
  }
  return true;
}

/** Strict canonical subset of the gateway schema, shared with the dispatch allowlist. */
export function validModelQuery(body:unknown):body is ModelQueryBody{
  if(!body || typeof body!=='object')return false;
  const prototype=Object.getPrototypeOf(body);
  if(prototype!==Object.prototype && prototype!==null)return false;
  for(const key of Reflect.ownKeys(body)){
    const field=Object.getOwnPropertyDescriptor(body,key)!;
    if(!field.enumerable || !('value' in field))return false;
    const value:unknown=field.value;
    switch(key){
      case 'capabilities':
        if(!list(value,modelQueryCapabilities.length,entry=>modelQueryCapabilities.some(capability=>capability===entry)))return false;
        break;
      case 'kind':if(!modelQueryKinds.some(kind=>kind===value))return false;break;
      case 'min_context':case 'max_output':case 'limit':
        if(typeof value!=='number' || !Number.isSafeInteger(value) || value<0 || key==='limit' && (value<1 || value>modelQueryMaxLimit))return false;
        break;
      case 'q':
        if(typeof value!=='string' || !/^[a-z0-9][a-z0-9 ._:@+()/-]{0,199}$/i.test(value) ||
          value!==value.trim() || value.includes(':/') || hasQuerySecret(value))return false;
        break;
      case 'owned_by':
        if(typeof value!=='string' || !/^[a-z0-9][a-z0-9_.-]{0,127}$/i.test(value) || hasQuerySecret(value))return false;
        break;
      case 'exclude':if(!list(value,modelQueryMaxLimit,isQueryModelId))return false;break;
      default:return false;
    }
  }
  return true;
}
