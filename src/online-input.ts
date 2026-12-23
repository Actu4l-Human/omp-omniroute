import {GatewayError} from './gateway.ts';
import type {Operation} from './operations.ts';

export const textBytes=64*1024;
export const nonTextControls=/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g;
export const credentialText=/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|\bauthorization\s*:\s*(?:bearer|basic)\s+\S+|\bbearer\s+[a-z0-9._~+/-]{12,}=*|\b(?:sk-[a-z0-9_-]{16,}|oma_live_[a-z0-9_-]{8,}|olx_[a-z0-9_-]{8,}|gh[pousr]_[a-z0-9]{20,}|github_pat_[a-z0-9_]{20,}|akia[a-z0-9]{16})(?![a-z0-9_])/i;
const credentialParam=/^(?:key|api[_-]?key|access[_-]?key|token|access[_-]?token|refresh[_-]?token|id[_-]?token|auth|authorization|password|passwd|secret|signature|session|session[_-]?id|sig|code|x-amz-.+|x-goog-.+)$/i;

export const invalidInput=(message:string)=>new GatewayError(message,'config');

export function containsSecret(op:Operation,value:string):boolean {
  let clean=value.replace(nonTextControls,'');
  for(let depth=0;depth<=2;depth++){
    if(op.hasSecret(clean)||credentialText.test(clean))return true;
    if(depth===2||!clean.includes('%'))break;
    // Decode escape runs independently so an unrelated literal `%` does not mask an echo.
    const decoded=clean.replace(/(?:%[\da-f]{2})+/gi,escapes=>{
      try{return decodeURIComponent(escapes);}catch{return escapes;}
    });
    if(decoded===clean)break;
    clean=decoded.replace(nonTextControls,'');
  }
  return false;
}

export function providerOption(op:Operation,value:string|undefined):string|undefined {
  if(value===undefined)return;
  if(!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(value)||containsSecret(op,value)||op.safe(value)!==value)
    throw invalidInput('Use a credential-free provider ID (lowercase letters, digits, hyphens or underscores).');
  return value;
}

export function comboOption(op:Operation,value:string|undefined):string|undefined {
  if(value===undefined)return;
  if(!/^[a-z0-9][a-z0-9_.:/-]{0,127}$/i.test(value)||value.endsWith('/')||value.split('/').some(part=>part==='.'||part==='..'||!part)||
    containsSecret(op,value)||op.safe(value,128)!==value)
    throw invalidInput('Use a valid, credential-free combo name.');
  return value;
}

// Text after `--` is taken literally, never parsed as command flags or an @file.
export function textArgs(args:string,allowed:readonly string[],usage:string,booleans:readonly string[]=[]){
  let rest=args.trimStart();
  const values=new Map<string,string>();
  if(rest.length>textBytes+4096)throw invalidInput(usage);
  while(rest.startsWith('--')){
    const delimiter=/^--(?:\r\n|\s|$)/.exec(rest);
    if(delimiter)return {values,text:rest.slice(delimiter[0].length)};
    const boolFlag=/^(--[a-z][a-z-]*)(?=\s|$)/.exec(rest);
    if(boolFlag && booleans.includes(boolFlag[1])){
      if(values.has(boolFlag[1]))throw invalidInput(usage);
      values.set(boolFlag[1],'true');
      rest=rest.slice(boolFlag[0].length).trimStart();
      continue;
    }
    const flag=/^(--[a-z][a-z-]*)\s+(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"']+))(?=\s|$)/.exec(rest);
    if(!flag||!allowed.includes(flag[1])||values.has(flag[1]))throw invalidInput(usage);
    const value=flag[2]??flag[3]??flag[4];
    if(value.startsWith('--'))throw invalidInput(usage);
    values.set(flag[1],value);
    rest=rest.slice(flag[0].length).trimStart();
  }
  if(values.size&&rest)throw invalidInput(usage);
  return {values,text:rest.trimEnd()};
}

// Client-side preflight accepts DNS names only and never resolves or visits them.
// Actual resolution and redirect policy belong to the gateway and its fetch provider.
export function publicUrl(op:Operation,value:unknown):URL|undefined {
  if(typeof value!=='string'||value.length>2000||!/^https?:\/\/[^/?#@]+(?:[/?#]|$)/i.test(value)||/[\s\\\x00-\x1f\x7f-\x9f]/.test(value))return;
  try{
    const url=new URL(value);
    const host=url.hostname.toLowerCase();
    if(url.username||url.password||url.port||host.length>253||
      !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/.test(host)||
      /(?:^|\.)(?:local|localdomain|localhost|internal|intranet|lan|home|corp|private|invalid|test|example|onion|alt|arpa)$/.test(host)||
      host==='metadata.goog')return;
    if(containsSecret(op,value)||containsSecret(op,url.href))return;
    if(url.href.includes('%')&&/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(decodeURIComponent(url.href)))return;
    for(const key of url.searchParams.keys()){
      const name=key.includes('%')?decodeURIComponent(key):key;
      if(credentialParam.test(name))return;
    }
    url.hash='';
    if(url.href.length<=2000&&op.safe(url.href,2000)===url.href)return url;
  }catch{return;}
}

export function gatewayHost(op:Operation):string {
  return op.safe(new URL(op.config.baseUrl).host,300);
}
