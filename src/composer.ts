import type {ExtensionAPI} from '@oh-my-pi/pi-coding-agent';
import type {Catalog} from './catalog.ts';
import {imageEditDescriptor} from './image-edit.ts';
import {displayModelId} from './role-diagnostics.ts';
import {generationFlags,privateVideoText,videoCapabilities} from './video-input.ts';

export interface ComposerSnapshot {
  catalog:Catalog;
  isPrivate:(value:string)=>boolean;
}

export function registerOmniRouteComposer(pi:ExtensionAPI,enabled:boolean):void {
  if(!enabled)return;
  // A registered shape is user-selectable. It does not change the active shape or own input.
  pi.registerComposerShape?.({id:'omniroute',label:'OmniRoute',description:'Route-accented composer with native status',
    bottomBar:'full',filled:true,sideBorders:true,paddingX:1,gutter:'› ',sideWidth:padding=>padding+1,
    row(cx){
      const lead=cx.accent('▎')+' '.repeat(cx.paddingX);
      const tail=cx.imeSafeCursorTail?'':cx.pad+' '.repeat(Math.max(0,cx.paddingX+1-cx.overflow));
      return [lead+cx.surface(cx.gutter+cx.text+tail)];
    },
  });
}

type Item={label:string;value:string;description?:string};
type Candidate=string|{value:string;description?:string};
type Options={choices:Iterable<Candidate>;prefix?:string;head?:string};
const handled={
  'omniroute-model':true,'omniroute-video':true,'omniroute-image-edit':true,'omniroute-voices':true,
  'omniroute-jobs':true,'omniroute-tokens':true,'omniroute-moderate':true,
} as const;
const imageEditModels=imageEditDescriptor.fields.model.enum??[];
const voices=['elevenlabs','fishaudio','pick','default','favourite','favourites','defaults','clear','remove'];
const videoActions=['models','form','generate','queue','queue-recoverable','recover','poll','watch','--background'];
const jobActions=['start','agent','reattach','watch','status','cancel','steer','result','recover'];
const terminalEscape=/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;
// Deliberately narrower than the raw catalog. Suggestions are literal command tokens,
// not host/file/search syntax, URLs, private handles, or rendered gateway labels.
const token=/^[a-z0-9_][a-z0-9_.@:+()-]*(?:\/[a-z0-9_][a-z0-9_.@:+()-]*)*$/i;
const opaqueId=/(?:^|\/)(?:[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}|[\da-f]{32,}|(?:acct|conn|sess|req|job|file|voice|batch|chatcmpl)[_-][a-z0-9_-]{8,})(?:\/|$)/i;

function safeModel(id:string,snapshot:ComposerSnapshot):boolean {
  return token.test(id) && !opaqueId.test(id) && displayModelId(id,[]) && !privateVideoText(id,[]) && !snapshot.isPrivate(id);
}

function* inspector({catalog,isPrivate}:ComposerSnapshot):Iterable<Candidate> {
  const snapshot={catalog,isPrivate};
  const published=new Set(catalog.models.map(model=>model.id));
  function* ids(candidate:Candidate,id:string){
    if(!safeModel(id,snapshot))return;
    yield candidate;
    const selector=`omniroute/${id}`;
    if(!published.has(selector) && !catalog.metadata.has(selector) && !catalog.rejections.has(selector) && !isPrivate(selector))
      yield {value:selector,description:typeof candidate==='string'?undefined:candidate.description};
  }
  for(const model of catalog.models){
    const speech=model.kind==='tts' && catalog.speechTwins?.has(model.id);
    if(speech){
      const value=`omniroute-speech/${model.id}`;
      if(safeModel(model.id,snapshot) && !isPrivate(value) && !published.has(value) && !catalog.rejections.has(value))
        yield {value,description:'Speech companion'};
      continue;
    }
    const effortList=model.kind==='chat' && model.reasoning?model.thinking?.efforts?.filter(effort=>
      ['minimal','low','medium','high','xhigh','max'].includes(effort)):undefined;
    yield* ids({value:model.id,description:effortList?.length?`Reasoning efforts: ${effortList.join(', ')}`:undefined},model.id);
  }
  for(const id of catalog.rejections.keys())if(!published.has(id))yield* ids({value:id,description:'Skipped model'},id);
}

function argumentsAtCursor(prefix:string) {
  // The host supplies only text before the caret, not the line suffix. Do not
  // rewrite it (including spaces and completed quoted tokens) to set a choice.
  const parse=/ *(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^ "']+))(?= |$)/gy;
  const words:string[]=[];
  let end=0;
  for(let match;(match=parse.exec(prefix));){
    end=parse.lastIndex;
    const [,double,single,plain]=match;
    if(plain==='--')return;
    const value=double??single??plain;
    if(end===prefix.length)return plain===undefined?undefined:{words,partial:value,head:prefix.slice(0,end-value.length)};
    words.push(value);
  }
  if(/^[ ]*$/.test(prefix.slice(end)))return {words,partial:'',head:prefix};
}

function options(words:readonly string[],partial:string,choices:Readonly<Record<string,readonly (string|number)[]|true>>,
  settings:{repeated?:string;equals?:boolean}={}):Options {
  const used=new Set<string>();
  for(let i=0;i<words.length;i++){
    const [flag,equals]=words[i].split('=',2);
    if(!Object.hasOwn(choices,flag) || used.has(flag) && flag!==settings.repeated)return {choices:[]};
    used.add(flag);
    if(equals!==undefined){if(!settings.equals || !equals)return {choices:[]};continue;}
    const allowed=choices[flag];
    if(++i===words.length)return {choices:allowed===true?[]:allowed.map(String)};
    if(words[i].startsWith('--'))return {choices:[]};
  }
  const equal=partial.indexOf('=');
  if(equal>=0){
    if(!settings.equals)return {choices:[]};
    const flag=partial.slice(0,equal),allowed=Object.hasOwn(choices,flag)?choices[flag]:undefined;
    return {choices:!allowed || allowed===true || used.has(flag)?[]:allowed.map(String),prefix:partial.slice(equal+1),head:`${flag}=`};
  }
  return {choices:Object.keys(choices).filter(flag=>!used.has(flag)||flag===settings.repeated)};
}

function video(words:string[],partial:string,snapshot?:ComposerSnapshot):Options {
  const offset=words[0]==='--background'?1:0;
  if(words.length===offset)return {choices:offset?['generate']:videoActions};
  const [verb,model,output]=words.slice(offset,offset+3);
  if(verb!=='generate')return {choices:!offset && (verb==='queue' || verb==='recover') && words.length===2 ||
    !offset && verb==='queue-recoverable' && words.length===3?['--input']:[]};
  const catalog=snapshot?.catalog.video;
  if(model===undefined){
    const ids=catalog?.keys();
    return {choices:ids && snapshot?filterIds(ids,id=>safeModel(id,snapshot)):[]};
  }
  const row=catalog?.get(model);
  if(!row || !snapshot || !safeModel(model,snapshot) || !output || !/\.(?:mp4|webm)$/i.test(output))return {choices:[]};
  const caps=videoCapabilities(model,row);
  const flags:Record<string,true|readonly (string|number)[]>={};
  for(const [flag,field] of Object.entries(generationFlags))if(caps[field])flags[flag]=caps[field];
  return options(words.slice(offset+3),partial,flags,{equals:true});
}

function* filterIds(values:Iterable<string>,accept:(value:string)=>boolean) {
  for(const value of values)if(accept(value))yield value;
}

function imageEdit(words:string[],partial:string,snapshot?:ComposerSnapshot):Options {
  const offset=words[0]==='--background'?1:0;
  if(words.length===offset){
    const ids=imageEditModels.filter(id=>snapshot && safeModel(id,snapshot) &&
      snapshot.catalog.metadata.get(id)?.kind==='image' && snapshot.catalog.metadata.get(id)?.raw.owned_by==='openai' &&
      snapshot.catalog.metadata.get(id)?.raw.custom!==true);
    return {choices:offset?ids:['form','--background',...ids]};
  }
  const [id,output]=words.slice(offset,offset+2),suffix=/\.(png|jpe?g|webp)$/i.exec(output??'')?.[1].toLowerCase();
  if(!suffix || !imageEditModels.includes(id))return {choices:[]};
  const format=suffix==='jpg'?'jpeg':suffix;
  return options(words.slice(offset+2),partial,{
    '--image':true,'--mask':true,'--format':[format],'--quality':['auto','low','medium','high'],
    '--size':['auto','1024x1024','1024x1536','1536x1024'],'--background':['auto','opaque',...(format==='jpeg'?[]:['transparent'])],
    ...(format==='png'?{}:{'--compression':true as const}),
    ...(id.startsWith('openai/gpt-image-2')?{}:{'--input-fidelity':['low',...(id.endsWith('-mini')?[]:['high'])]}),
  },{repeated:'--image'});
}

/** `null` delegates to an existing command; an empty list suppresses its own unsafe alternatives. */
export function completeOmniRouteArguments(command:string,prefix:string,snapshot?:ComposerSnapshot):Item[]|null {
  if(!Object.hasOwn(handled,command))return null;
  if(prefix.length>4096 || terminalEscape.test(prefix) || privateVideoText(prefix,[]) || snapshot?.isPrivate(prefix))return [];
  const state=argumentsAtCursor(prefix);
  if(!state)return [];
  const {words,partial,head}=state;
  const catalog=snapshot?.catalog;
  let result:Options;
  switch(command){
    case 'omniroute-model':result={choices:!words.length && snapshot?inspector(snapshot):[]};break;
    case 'omniroute-video':result=video(words,partial,snapshot);break;
    case 'omniroute-image-edit':result=imageEdit(words,partial,snapshot);break;
    case 'omniroute-voices':result={choices:!words.length?voices:
      words.length===1 && ['pick','default','favourite'].includes(words[0])?voices.slice(0,2):[]};break;
    case 'omniroute-jobs':result={choices:words.length?[]:jobActions};break;
    case 'omniroute-tokens':{
      if(words[0]==='local'){
        result={choices:words.length===1 && catalog && snapshot?filterIds(catalog.models.flatMap(row=>row.kind==='chat'?[row.id]:[]),
          id=>safeModel(id,snapshot)):[]};break;
      }
      const ids=catalog?.models.flatMap(row=>row.kind==='chat' && snapshot && safeModel(row.id,snapshot)?[row.id]:[])??[];
      result=options(words[0]==='messages'?words.slice(1):words,partial,{'--model':ids,'--reserve':true,'--out':true});
      if(!words.length)result={choices:['local','messages',...result.choices]};
      break;
    }
    case 'omniroute-moderate':
      result=options(words,partial,{'--model':catalog && snapshot?[...(catalog.moderation??[])].filter(id=>safeModel(id,snapshot)):[],'--out':true});break;
    default:return null;
  }
  const items:Item[]=[];
  const seen=new Set<string>();
  for(const candidate of result.choices){
    const item=typeof candidate==='string'?{value:candidate}:candidate;
    if(!item.value.startsWith(result.prefix??partial) || seen.has(item.value))continue;
    const value=head+(result.head??'')+item.value;
    if(snapshot?.isPrivate(value))continue;
    items.push({label:item.value,value,...(item.description && {description:item.description})});
    if(items.length===30)break;
    seen.add(item.value);
  }
  return items;
}
