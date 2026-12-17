import type {ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import type {NativeAction} from './native-api.ts';
import type {Operation} from './operations.ts';
import {credentialDigest} from './redaction.ts';

export type MediaBackground=(ctx:ExtensionContext,work:(op:Operation)=>Promise<void>)=>Promise<void>;
export type MediaGuard=(ctx:ExtensionContext,key:string)=>string|undefined;
export type Descriptor=Omit<NativeAction,'run'>;
export const reviewMs=60000;

/** All labels and choices are extension constants, never gateway-provided HTML. */
function markup(descriptor:Descriptor){
  const fields=Object.entries(descriptor.fields).map(([name,field])=>{
    const label=`<label for="${name}">${field.description}</label>`,attrs=`id="${name}" name="${name}"`;
    if(field.enum)return `${label}<select ${attrs}><option value="">Choose…</option>${field.enum.map(value=>`<option value="${value}">${value}</option>`).join('')}</select>`;
    if(name==='images' || name.endsWith('prompt'))return `${label}<textarea ${attrs}></textarea>`;
    return `${label}<input type="text" ${attrs}>`;
  });
  return `<form><h2>omniroute · ${descriptor.label}</h2><p>Review the complete request separately before anything is uploaded or charged.</p>${fields.join('')}</form>`;
}

export async function mediaForm(ctx:ExtensionContext,descriptor:Descriptor,signal:AbortSignal){
  if(!ctx.ui.formDialog || !ctx.hasUI || ctx.mode!=='tui' || ctx.agent && ctx.agent.kind!=='main'){
    ctx.ui.notify('Native forms require an interactive OMP terminal. Use the command arguments instead.','warning');return;
  }
  const {cwd,modelRegistry,sessionManager}=ctx,id=sessionManager.getSessionId(),generation=modelRegistry.authStorage?.credentials?.generation;
  const live=()=>!signal.aborted && id===sessionManager.getSessionId() && ctx.cwd===cwd && (!sessionManager.getCwd || sessionManager.getCwd()===cwd) &&
    modelRegistry===ctx.modelRegistry && generation===modelRegistry.authStorage?.credentials?.generation && ctx.isIdle?.()!==false;
  if(!live())return;
  const result=await ctx.ui.formDialog(markup(descriptor),{signal,timeout:reviewMs,acceptImages:false});
  if(!result || result.timedOut || result.images?.size || !live())return;
  const values:Record<string,unknown>={};
  for(const [key,value] of Object.entries(result.data)){
    if(!Object.hasOwn(descriptor.fields,key))return;
    if(typeof value!=='string')return;
    if(!value.trim())continue;
    values[key]=key==='images'?value.split(/\r?\n/).map(part=>part.trim()).filter(Boolean):value.trim();
  }
  return values;
}
export function mediaKeyMatches(op:Operation|undefined,key:string,baseUrl:string){
  return !op || op.config.baseUrl===baseUrl && op.hash('media-approval')===credentialDigest(key,baseUrl,'media-approval');
}
export function mediaText(value:unknown):value is string{
  return typeof value==='string' && !!value.trim() && value.length<=16384 && !/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(value.replace(/[\n\r\t]/g,''));
}
