import type {ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import {PROVIDER,type Catalog,type ModelMetadata,type OmniRouteModel} from './catalog.ts';
import type {CatalogDiff} from './changes.ts';
import {asRecord} from './gateway.ts';

const speechPrefix='omniroute-speech/';
const primaryPrefix=`${PROVIDER}/`;
const pageSize=40;
const hint='Search by name or ID, or combine filters: provider:cc kind:chat vision:yes tools:yes reasoning:high context:128k price:known';

interface Target {id:string;speech:boolean}
interface Choice extends Target {
  selector:string;
  model?:OmniRouteModel;
  details?:ModelMetadata;
  change?:'added'|'changed';
}

/** A literal gateway ID wins over a copied provider selector. The picker passes the pair directly. */
export function resolveModelTarget(catalog:Catalog,input:string):Target {
  if(catalog.metadata.has(input)||catalog.rejections.has(input))return {id:input,speech:false};
  if(input.startsWith(speechPrefix))return {id:input.slice(speechPrefix.length),speech:true};
  return {id:input.startsWith(primaryPrefix)?input.slice(primaryPrefix.length):input,speech:false};
}

export function inspectedModel(catalog:Catalog,{id,speech}:Target) {
  const details=speech?catalog.speechTwins?.get(id):catalog.metadata.get(id);
  const reasons=speech?undefined:catalog.rejections.get(id);
  if(!details && !reasons)return;
  const model=details && catalog.models.find(row=>row.id===id && row.kind===details.kind);
  const selector=(speech?speechPrefix:primaryPrefix)+id;
  if(!model || !details)return {selector,reasons};
  const {api,input,speechFormats,imageCountBudget}=model;
  const mapping={api,input,speechFormats,imageCountBudget};
  if(details.kind!=='chat')return {selector,details,reasons,mapping};
  const {raw,fixedEffort,alwaysReasons}=details;
  const caps=asRecord(raw.capabilities);
  const tiers=Array.isArray(caps?.effort_tiers)?caps.effort_tiers:raw.effort_tiers;
  const advertisedEfforts=Array.isArray(tiers)?['none','minimal','low','medium','high','xhigh','max'].filter(t=>tiers.includes(t)):undefined;
  const advertised=[caps?.reasoning,caps?.thinking,caps?.supportsThinking].find(value=>typeof value==='boolean');
  const off=fixedEffort==='none'?'fixed-off':fixedEffort||alwaysReasons?'unavailable':
    model.compat && 'reasoningDisableMode' in model.compat && model.compat.reasoningDisableMode==='none-effort'?'none-effort':'unconfirmed';
  const policy=/(?:^|\/)minimax-m3\.1-flash$/i.test(id)?
    'MINIMAX_M31_FORCE_ADAPTIVE_THINKING can force adaptive thinking and a low effort floor. Gateway setting unknown.':
    /^(?:cw|claude-web)\/claude-(?:sonnet|haiku)-5-5$/.test(id)?
      'Claude Web 5.5 uses automatic thinking on the reviewed gateway. Live policy unconfirmed.':undefined;
  return {selector,details,reasons,mapping:{...mapping,reasoning:{advertised:advertised??null,advertisedEfforts,
    selectableEfforts:model.thinking?.efforts??[],mode:model.thinking?.mode,fixedEffort,alwaysReasons,off,policy}}};
}

function filter(term:string):(choice:Choice)=>boolean {
  const colon=term.indexOf(':'),value=term.slice(colon+1);
  const yes=value==='yes'||value==='true',no=value==='no'||value==='false';
  switch(colon>0 && value?term.slice(0,colon):''){
    case 'provider':return ({id,details})=>id.split('/',1)[0].toLowerCase()===value ||
      typeof details?.raw.owned_by==='string' && details.raw.owned_by.toLowerCase()===value;
    case 'family':return ({id,details})=>id.toLowerCase().includes(value) ||
      typeof details?.raw.family==='string' && details.raw.family.toLowerCase().includes(value);
    case 'kind':return ({details})=>details?.kind===(value==='speech'?'tts':value==='transcription'?'stt':value);
    case 'status':return ({details})=>value===(details?'accepted':'rejected');
    case 'change':return ({change})=>value==='any'?!!change:change===value;
    case 'tools':return ({details})=>!!details && (yes?details.tools===true:no?details.tools===false:value==='unknown' && details.tools===null);
    case 'vision':return ({model})=>!!model && (yes||no) && model.input.includes('image')===yes;
    case 'reasoning':return ({model,details})=>details?.kind==='chat' && (yes||no?model?.reasoning===yes:
      value==='fixed'?!!details.fixedEffort:value==='always'?details.alwaysReasons===true:
        value==='none'?details.fixedEffort==='none':!!model?.thinking?.efforts.some(e=>e===value));
    case 'price':return ({details})=>details?.pricingStatus===(value==='known'?'estimated':value);
    case 'context':{
      const match=/^(?:>=)?(\d+)([km]?)$/.exec(value);
      const minimum=match?Number(match[1])*(match[2]==='m'?1e6:match[2]==='k'?1e3:1):NaN;
      return ({details})=>!!details?.limits && details.limits.contextWindow>=minimum;
    }
    default:return ({selector,model})=>selector.toLowerCase().includes(term)||!!model?.name.toLowerCase().includes(term);
  }
}

/** Search one immutable discovery snapshot. Cursors are local offsets, never gateway inputs. */
export async function chooseModel(ctx:ExtensionContext,catalog:Catalog,diff:CatalogDiff|undefined,current:()=>boolean):Promise<Target|undefined> {
  const {ui}=ctx;
  const changes=new Map<string,'added'|'changed'>();
  if(diff)for(const category of ['added','changed'] as const){
    for(const item of diff[category])changes.set(item.selector??primaryPrefix+item.id,category);
  }
  const choices:Choice[]=catalog.models.map(model=>{
    const {id}=model;
    const speech=model.kind==='tts' && !!catalog.speechTwins?.has(id);
    const selector=(speech?speechPrefix:primaryPrefix)+id;
    return {id,speech,selector,model,details:speech?catalog.speechTwins!.get(id):catalog.metadata.get(id),change:changes.get(selector)};
  });
  for(const id of catalog.rejections.keys())if(!catalog.metadata.has(id))choices.push({id,speech:false,selector:primaryPrefix+id});
  if(!choices.length){ui.notify('No OmniRoute models to inspect. Use /omniroute-refresh first.','warning');return;}
  const page=(query:string,cursor?:string)=>{
    const terms=query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const items:{label:string;description:string;value:number}[]=[];
    if(query.length>512 || terms.length>32)return {items};
    const filters=terms.map(filter);
    for(let i=Number(cursor??0);i<choices.length;i++){
      const choice=choices[i];
      if(!filters.every(matches=>matches(choice)))continue;
      if(items.length===pageSize)return {items,next:String(i)};
      const {id,selector,model,details,change}=choice;
      const description=model && details?[details.kind,model.api,details.limits?`${details.limits.contextWindow} ctx`:undefined,
        details.tools===true?'tools':details.tools===false?'no tools':undefined,model.input.includes('image')?'vision':undefined,
        `price ${details.pricingStatus}`,change].filter(Boolean).join(' · '):`Rejected: ${catalog.rejections.get(id)?.join(', ')}`;
      items.push({label:selector,description,value:i});
    }
    return {items};
  };
  const title='Inspect OmniRoute model';
  if(ui.searchSelect){
    const index=await ui.searchSelect<number>(title,{
      noun:'models',placeholder:hint,
      async search(query,cursor,signal){signal.throwIfAborted();return current()?page(query,cursor):{items:[]};},
    });
    return index===undefined || !current()?undefined:choices[index];
  }
  // 19.5.1 and non-interactive clients with dialogs have select/input but no live selector.
  let query='';
  const cursors:(string|undefined)[]=[undefined];
  while(current()){
    const {items,next}=page(query,cursors.at(-1));
    const labels=items.map(item=>`${item.label} · ${item.description}`);
    const options=[...labels];
    if(next)options.push('Next page');
    if(cursors.length>1)options.push('Previous page');
    options.push('Search models…');
    const answer=await ui.select(items.length?`${title} · page ${cursors.length}`:'No matches — change the filters',options);
    if(answer===undefined || !current())return;
    if(answer==='Search models…'){
      const input=await ui.input(hint);
      if(input===undefined)continue;
      query=input;cursors.length=1;
    }else if(next && answer==='Next page')cursors.push(next);
    else if(cursors.length>1 && answer==='Previous page')cursors.pop();
    else {
      const item=items[labels.indexOf(answer)];
      return item?choices[item.value]:undefined;
    }
  }
}
