import type {ExtensionAPI,ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import {isModelId} from './catalog-row.ts';
import type {CommandRouter} from './command-router.ts';
import {credentialText} from './online-input.ts';
import {containsCredential} from './redaction.ts';

export const OMNIROUTE_LINK_SCHEME='omniroute';
const maxLinkLength=300;
const unsafeLinkChars=/[\s\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069?#\\]/;
const safeModelLinkId=/^[a-z0-9][a-z0-9_.@:+/-]{0,255}$/i;

export type OmniRouteLinkTarget=
  | {kind:'model';modelId:string}
  | {kind:'requests';view:'all'|'latest'|'cache'}
  | {kind:'receipts'}
  | {kind:'usage'};

/** Strictly validate an untrusted `omniroute:` URL against the read-only local inspector allowlist.
 * Never permits billable, mutating, remote-write, or arbitrary slash-command targets. */
export function parseOmniRouteLink(rawUrl:unknown):OmniRouteLinkTarget|undefined {
  if(typeof rawUrl!=='string' || !rawUrl || rawUrl.length>maxLinkLength || unsafeLinkChars.test(rawUrl))return;
  if(containsCredential(rawUrl,[]) || credentialText.test(rawUrl))return;
  const prefix=`${OMNIROUTE_LINK_SCHEME}:`;
  if(!rawUrl.toLowerCase().startsWith(prefix))return;
  const body=rawUrl.slice(prefix.length);
  if(!body || body.startsWith('/'))return;
  if(body==='requests')return {kind:'requests',view:'all'};
  if(body==='requests/latest')return {kind:'requests',view:'latest'};
  if(body==='requests/cache')return {kind:'requests',view:'cache'};
  if(body==='receipts')return {kind:'receipts'};
  if(body==='usage')return {kind:'usage'};
  if(body.startsWith('model/')){
    const modelId=body.slice('model/'.length);
    if(!modelId || modelId.startsWith('-') || modelId.endsWith('/') ||
      modelId.split('/').some(part=>!part || part==='.' || part==='..') ||
      !isModelId(modelId) || !safeModelLinkId.test(modelId))return;
    return {kind:'model',modelId};
  }
}

export function formatOmniRouteLink(target:OmniRouteLinkTarget):string|undefined {
  let candidate:string;
  switch(target.kind){
    case 'model':candidate=`${OMNIROUTE_LINK_SCHEME}:model/${target.modelId}`;break;
    case 'requests':candidate=target.view==='all'?`${OMNIROUTE_LINK_SCHEME}:requests`:`${OMNIROUTE_LINK_SCHEME}:requests/${target.view}`;break;
    case 'receipts':candidate=`${OMNIROUTE_LINK_SCHEME}:receipts`;break;
    case 'usage':candidate=`${OMNIROUTE_LINK_SCHEME}:usage`;break;
  }
  return parseOmniRouteLink(candidate)?candidate:undefined;
}

export function linkClicksAvailable(ctx:Pick<ExtensionContext,'hasUI'|'mode'|'ui'>|undefined):boolean {
  if(!ctx?.hasUI || ctx.mode!=='tui')return false;
  return typeof ctx.ui?.getLinkClicksAvailable==='function' && ctx.ui.getLinkClicksAvailable()===true;
}

/** Register the read-only `omniroute:` link scheme and `link_activate` handler. */
export function registerOmniRouteLinks(pi:Partial<Pick<ExtensionAPI,'registerLinkScheme'|'on'>>,router:Pick<CommandRouter,'invoke'>):boolean {
  if(typeof pi.registerLinkScheme!=='function' || typeof pi.on!=='function')return false;
  try{
    pi.registerLinkScheme(OMNIROUTE_LINK_SCHEME);
  }catch{
    return false;
  }
  pi.on('link_activate',async(event,ctx)=>{
    if(event.scheme!==OMNIROUTE_LINK_SCHEME)return;
    if(!ctx?.hasUI || ctx.mode!=='tui' || ctx.agent?.kind==='sub')return;
    if(typeof ctx.ui?.getLinkClicksAvailable==='function' && !ctx.ui.getLinkClicksAvailable())return;
    const target=parseOmniRouteLink(event.url);
    if(!target)return;
    switch(target.kind){
      case 'model':
        await router.invoke('model',`-- ${target.modelId}`,ctx);
        return;
      case 'requests':
        await router.invoke(target.view==='all'?'requests':`requests ${target.view}`,'',ctx);
        return;
      case 'receipts':
        await router.invoke('requests receipts','',ctx);
        return;
      case 'usage':
        await router.invoke('usage','',ctx);
        return;
    }
  });
  return true;
}
