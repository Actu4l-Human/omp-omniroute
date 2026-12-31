import type {ExtensionAPI,MessageRenderer} from '@oh-my-pi/pi-coding-agent';
import {node,text} from './dashboard-ui.ts';
import {OMNIROUTE_TOOL_NAME_SET,type OMNIROUTE_TOOL_NAMES} from './doctor.ts';
import {parseOmniRouteLink} from './links.ts';
import type {ToolDetails} from './native-tools.ts';
import {catalogCaveats} from './native-api.ts';
import type {OperationReport} from './operations.ts';
import {projectResultCard,type ResultCardDetails,type ResultKind,type ResultStatus} from './result-cards.ts';

function cardTitle(label:string,state?:string,tone?:string):ReturnType<typeof node> {
  return node('row',{gap:'sm',children:[text('omniroute','accent strong'),text(label,'strong',1),
    ...(state?[text(state,tone)]:[])]});
}

function formatElapsed(elapsedMs:number):string {
  return elapsedMs<1000?`${elapsedMs} ms`:`${(elapsedMs/1000).toFixed(1)} s`;
}

export function toolCard(label:string,details?:ToolDetails,expanded=false,summary?:string){
  const state=details?.state;
  const title=cardTitle(label,state,state==='Completed'?'success':state==='Not completed'?'warning':'muted');
  if(!details)return title;
  const subtitle=[formatElapsed(details.elapsedMs),details.cost,details.stage].filter(Boolean).join(' · ');
  const lines=summary?.split('\n').filter(Boolean).slice(0,expanded?20:1)??[];
  return node('col',{children:[title,text(subtitle,'muted'),...lines.map(line=>text(line,'fg'))]});
}

const compactCatalogNotes=['Cached metadata, not live availability.','Prices are estimates; refresh may reorder rows.','Expand for IDs and exact OMP selectors.'];

type CompactToolName=Exclude<(typeof OMNIROUTE_TOOL_NAMES)[number],'omniroute_models'>;

const toolDisplayNames:Readonly<Record<CompactToolName,string>>={
  omniroute_route:'Routing',
  omniroute_preflight:'Context preflight',
  omniroute_translate:'Audio translation',
  omniroute_sound:'Sound effect',
  omniroute_music:'Music generation',
  omniroute_ocr:'Document OCR',
  omniroute_upscale:'Image upscale',
  omniroute_fetch:'Web fetch',
  omniroute_map:'Site map',
  omniroute_moderate:'Moderation',
  omniroute_classify:'Classification',
  omniroute_segment:'Text segmentation',
  omniroute_image_edit:'Image edit',
  omniroute_video:'Video generation',
  omniroute_embed:'Embedding',
  omniroute_rerank:'Rerank',
  omniroute_semantic_search:'Semantic search',
  omniroute_compare_models:'Model comparison',
  omniroute_health:'Model health',
};

function isToolDetails(value:unknown):value is ToolDetails {
  if(!value || typeof value!=='object')return false;
  const row=value as Record<string,unknown>;
  return (row.state==='Running' || row.state==='Completed' || row.state==='Queued' || row.state==='Not completed') &&
    typeof row.elapsedMs==='number' && Number.isFinite(row.elapsedMs) && row.elapsedMs>=0 && typeof row.cost==='string';
}

/** The host enables, lays out and expands transcript presentation; this marker
 * remains local to the original final result and never enters saved details. */
export function registerLocalToolPresenter(pi:Pick<ExtensionAPI,'registerTranscriptPresenter'>){
  type Marker=(name:string,details:ToolDetails,report:OperationReport,id:string)=>void;
  const completed=new WeakMap<object,{id:string;label:string}>();
  pi.registerTranscriptPresenter(block=>{
    if(block.type!=='toolCall' || !OMNIROUTE_TOOL_NAME_SET.has(block.toolName) || block.isPartial)return;
    const details=block.result?.details;
    if(!details || typeof details!=='object')return;
    if(block.toolName==='omniroute_models'){
      if(block.isError)return;
      const item=completed.get(details);
      if(item?.id===block.id)return {compact:{label:item.label,rows:compactCatalogNotes}};
      return;
    }
    if(!isToolDetails(details))return;
    const toolLabel=toolDisplayNames[block.toolName as CompactToolName]??block.toolName;
    const parts=[`OmniRoute ${toolLabel}`,details.state,formatElapsed(details.elapsedMs),details.cost];
    if(details.stage)parts.push(details.stage);
    return {compact:{label:parts.join(' · ')}};
  });
  const mark:Marker=(name,details,report,id)=>{
    if(name!=='omniroute_models' || !id || details.state!=='Completed' || details.cost!=='Local only' || details.stage ||
      !/^omniroute · model catalog · [1-9]\d*–[1-9]\d*$/.test(report.title) || !report.rows.length || report.rows.length>25 ||
      report.rows.some(row=>row.details?.length) || report.notes?.length!==catalogCaveats.length ||
      !catalogCaveats.every((note,i)=>note===report.notes?.[i]))return;
    const count=report.rows.length;
    completed.set(details,{id,label:`OmniRoute model catalog · ${count} cached ${count===1?'row':'rows'} · no gateway request`});
  };
  return mark;
}
const kinds:Record<ResultKind,string>={video:'Video generation',falVideo:'Fal video',batch:'Batch',job:'Persistent job',
  imageEdit:'Image edit',ocr:'OCR',upscale:'Image upscale',music:'Music generation',sound:'Sound generation',translation:'Audio translation'};
const statuses:Record<ResultStatus,readonly [label:string,tone:string]>={completed:['Completed','success'],failed:['Failed','warning'],
  cancelled:['Cancelled','muted'],expired:['Expired','warning'],incomplete:['Incomplete','warning']};

function linkLabel(url:string):string|undefined {
  const target=parseOmniRouteLink(url);
  if(!target)return;
  if(target.kind==='receipts')return `Receipts (${url})`;
  if(target.kind==='model')return `Inspect model (${url})`;
  if(target.kind==='requests')return `Requests (${url})`;
  if(target.kind==='usage')return `Usage (${url})`;
}

export const renderResultCard:MessageRenderer<ResultCardDetails>=(message,{expanded})=>{
  const details=projectResultCard(message.details,()=>false);
  if(!details)return;
  const {kind,status,path,bytes,elapsedMs,modelId,receiptId,imageRef,links}=details;
  const rows=[cardTitle(kinds[kind],...statuses[status])];
  const subtitle=[path,bytes===undefined?undefined:`${bytes} bytes`,elapsedMs===undefined?undefined:formatElapsed(elapsedMs)]
    .filter(Boolean).join(' · ');
  if(subtitle)rows.push(text(subtitle));
  if(modelId && (expanded || !receiptId))rows.push(text(`Model: ${modelId}`));
  if(receiptId)rows.push(text(`Receipt: ${receiptId}`));
  if(imageRef)rows.push(text(`Leonardo image_ref: ${imageRef}`));
  if(links?.length){
    const labels=links.map(linkLabel).filter((item):item is string=>!!item);
    if(labels.length)rows.push(text(labels.join(' · '),'muted'));
  }
  return node('col',{children:rows});
};
