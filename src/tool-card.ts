import type {ExtensionAPI,MessageRenderer} from '@oh-my-pi/pi-coding-agent';
import {node,text} from './dashboard-ui.ts';
import type {ToolDetails} from './native-tools.ts';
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

const catalogCaveats=[
  'Discovery metadata, not a live availability guarantee. OMP selector: <OMP provider>/<Gateway ID>. Use exact IDs.',
  'Token prices are estimates. A refreshed catalog can change page order.',
] as const;
const compactCatalogNotes=['Cached metadata, not live availability.','Prices are estimates; refresh may reorder rows.','Expand for IDs and exact OMP selectors.'];

/** The host enables, lays out and expands transcript presentation; this marker
 * remains local to the original final result and never enters saved details. */
export function registerLocalToolPresenter(pi:Partial<Pick<ExtensionAPI,'registerTranscriptPresenter'>>){
  type Marker=(name:string,details:ToolDetails,report:OperationReport,id:string)=>void;
  const register=pi.registerTranscriptPresenter;
  if(!register){const unavailable:Marker=()=>{};return unavailable;}
  const completed=new WeakMap<object,{id:string;label:string}>();
  register.call(pi,block=>{
    if(block.type!=='toolCall' || block.toolName!=='omniroute_models' || block.isPartial || block.isError)return;
    const details=block.result?.details;
    if(!details || typeof details!=='object')return;
    const item=completed.get(details);
    if(item?.id===block.id)return {compact:{label:item.label,rows:compactCatalogNotes}};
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

export const renderResultCard:MessageRenderer<ResultCardDetails>=(message,{expanded})=>{
  const details=projectResultCard(message.details,()=>false);
  if(!details)return;
  const {kind,status,path,bytes,elapsedMs,modelId,receiptId}=details;
  const rows=[cardTitle(kinds[kind],...statuses[status])];
  const subtitle=[path,bytes===undefined?undefined:`${bytes} bytes`,elapsedMs===undefined?undefined:formatElapsed(elapsedMs)]
    .filter(Boolean).join(' · ');
  if(subtitle)rows.push(text(subtitle));
  if(modelId && (expanded || !receiptId))rows.push(text(`Model: ${modelId}`));
  if(receiptId)rows.push(text(`Receipt: ${receiptId}`));
  return node('col',{children:rows});
};
