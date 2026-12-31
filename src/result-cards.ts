import type {ExtensionAPI,ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import {asRecord} from './gateway.ts';
import {formatOmniRouteLink,linkClicksAvailable,parseOmniRouteLink} from './links.ts';
import {LEONARDO_IMAGE_REF_PATTERN} from './media-descriptors.ts';
import {isReceiptDisplayFilename,receiptDisplayModel} from './receipts.ts';

const resultCardType='omniroute-result';
const resultKinds=['video','falVideo','batch','job','imageEdit','ocr','upscale','music','sound','translation'] as const;
const resultStatuses=['completed','failed','cancelled','expired','incomplete'] as const;
export type ResultKind=typeof resultKinds[number];
export type ResultStatus=typeof resultStatuses[number];
export interface ResultCardDetails {
  kind:ResultKind;
  status:ResultStatus;
  modelId?:string;
  receiptId?:string;
  path?:string;
  imageRef?:string;
  bytes?:number;
  elapsedMs?:number;
  links?:readonly string[];
}
/** True when the card can replace the notice, including any supplied save location. */
export type ResultCardEmitter=(ctx:ExtensionContext,details:ResultCardDetails,current:()=>boolean,
  isPrivate:(value:string)=>boolean)=>Promise<boolean>;

/** Project the same bounded display fields for emission and transcript replay. */
export function projectResultCard(value:unknown,isPrivate:(value:string)=>boolean):ResultCardDetails|undefined {
  const record=asRecord(value);
  if(!record)return;
  const {kind:rawKind,status:rawStatus,modelId,receiptId,path,imageRef,bytes,elapsedMs,links}=record;
  const kind=resultKinds.find(choice=>choice===rawKind),status=resultStatuses.find(choice=>choice===rawStatus);
  if(!kind || !status)return;
  const details:ResultCardDetails={kind,status};
  const model=receiptDisplayModel(modelId,isPrivate);
  if(model!==undefined)details.modelId=model;
  if(typeof receiptId==='string' && /^(?:[a-f0-9]{12}|[a-f0-9]{16})$/.test(receiptId) && !isPrivate(receiptId))
    details.receiptId=receiptId;
  if(typeof path==='string' && path.startsWith('./') && isReceiptDisplayFilename(path.slice(2),isPrivate) && !isPrivate(path)){
    details.path=path;
    if(typeof bytes==='number' && Number.isSafeInteger(bytes) && bytes>=1 && bytes<=64*1024*1024)details.bytes=bytes;
  }
  if(kind==='imageEdit' && typeof imageRef==='string' && LEONARDO_IMAGE_REF_PATTERN.test(imageRef) && !isPrivate(imageRef))
    details.imageRef=imageRef;
  if(typeof elapsedMs==='number' && Number.isSafeInteger(elapsedMs) && elapsedMs>=0)details.elapsedMs=elapsedMs;
  if(Array.isArray(links)){
    const safeLinks:string[]=[];
    for(const item of links.slice(0,16)){
      if(typeof item==='string' && parseOmniRouteLink(item) && !isPrivate(item) && !safeLinks.includes(item)){
        safeLinks.push(item);
        if(safeLinks.length===3)break;
      }
    }
    if(safeLinks.length)details.links=safeLinks;
  }
  return details;
}

export async function registerResultCards(pi:ExtensionAPI):Promise<ResultCardEmitter|undefined> {
  if(!process.versions.bun)return;
  try{
    // The renderer imports pi-tui, which is not loadable by the Node adapter.
    const {renderResultCard}=await import('./tool-card.ts');
    pi.registerMessageRenderer(resultCardType,renderResultCard);
  }catch{return;}
  return async(ctx,input,current,isPrivate)=>{
    if(!ctx.hasUI || ctx.mode!=='tui' || (ctx.agent && ctx.agent.kind!=='main') || !current())return false;
    const candidateLinks=input.links??(linkClicksAvailable(ctx)?[
      formatOmniRouteLink({kind:'receipts'}),
      ...(input.modelId?[formatOmniRouteLink({kind:'model',modelId:input.modelId})]:[]),
    ].filter((link):link is string=>!!link):undefined);
    const details=projectResultCard(candidateLinks?.length?{...input,links:candidateLinks}:input,isPrivate);
    if(!details)return false;
    try{
      const manager=ctx.sessionManager;
      // A first result can precede the assistant turn that normally materializes the file.
      if(manager.getSessionFile?.()){
        if(typeof manager.ensureOnDisk!=='function')return false;
        await manager.ensureOnDisk();
      }
      if(!current())return false;
      pi.sendMessage<ResultCardDetails>({customType:resultCardType,content:'OmniRoute operation result.',
        display:true,excludeFromContext:true,details},{triggerTurn:false});
      return input.path===undefined || details.path===input.path;
    }catch{return false;}
  };
}
