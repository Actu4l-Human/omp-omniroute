import type {ExtensionAPI} from '@oh-my-pi/pi-coding-agent';
import {skipDescriptions,type Catalog} from './catalog.ts';
import {imageEditModels} from './media-descriptors.ts';
import {modelArgument} from './model-argument.ts';
import {acceptsTextModel} from './online-tools.ts';
import {isPreflightModelId} from './preflight.ts';
import {displayModelId} from './role-diagnostics.ts';
import {generationFlags,privateVideoText,videoCapabilities} from './video-input.ts';

export interface ComposerSnapshot {
  catalog:Catalog;
  isPrivate:(value:string)=>boolean;
}

export function registerOmniRouteComposer(pi:ExtensionAPI,enabled:boolean):void {
  if(!enabled)return;
  // A registered shape is user-selectable. It does not change the active shape or own input.
  pi.registerComposerShape({id:'omniroute',label:'OmniRoute',description:'Route-accented composer with native status',
    bottomBar:'full',filled:true,sideBorders:true,paddingX:1,gutter:'› ',sideWidth:padding=>padding+1,
    row(cx){
      const lead=cx.accent('▎')+' '.repeat(cx.paddingX);
      const tail=cx.imeSafeCursorTail?'':cx.pad+' '.repeat(Math.max(0,cx.paddingX+1-cx.overflow));
      return [lead+cx.surface(cx.gutter+cx.text+tail)];
    },
  });
}

type Item={label:string;value:string;description?:string;state?:string};
type Candidate=string|Omit<Item,'label'>&{label?:string};
type Options={choices:Iterable<Candidate>;prefix?:string;head?:string};
const handled={
  model:true,'media video':true,'media edit':true,'media voices':true,
  jobs:true,'context local':true,'context count':true,'online moderate':true,
} as const;
const voices=['elevenlabs','fishaudio','pick','default','favourite','favourites','defaults','clear','remove'];
export const videoVerbs=['models','form','generate','queue','queue-recoverable','recover','poll','watch','endpoints','endpoint','cancel','drilldown','--background'] as const;
const jobActions=['start','agent','reattach','watch','status','cancel','steer','result','recover','recoveries','recovery'];
const terminalEscape=/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;
// Deliberately narrower than the raw catalog. Suggestions are literal command tokens,
// not host/file/search syntax, URLs, private handles, or rendered gateway labels.
const token=/^[a-z0-9_][a-z0-9_.@:+()-]*(?:\/[a-z0-9_][a-z0-9_.@:+()-]*)*$/i;
const opaqueId=/(?:^|\/)(?:[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}|[\da-f]{32,}|(?:acct|conn|sess|req|job|file|voice|batch|chatcmpl)[_-][a-z0-9_-]{8,})(?:\/|$)/i;

function safeModel(id:string,snapshot:ComposerSnapshot):boolean {
  return token.test(id) && !opaqueId.test(id) && displayModelId(id,[]) && !privateVideoText(id,[]) && !snapshot.isPrivate(id);
}

const count=new Intl.NumberFormat('en-US');
function* inspector(snapshot:ComposerSnapshot,prefix:string,mode:'normal'|'literal'|'health',isReserved?:(first:string)=>boolean):Iterable<Candidate> {
  const {catalog}=snapshot;
  function selector(id:string,speech=false) {
    if(!speech && id.startsWith(prefix))return safeModel(id,snapshot)?id:undefined;
    if(mode==='literal')return;
    const provider=speech?'omniroute-speech/':'omniroute/';
    if(!provider.startsWith(prefix) && !prefix.startsWith(provider))return;
    const value=provider+id;
    if(value.startsWith(prefix) && !catalog.metadata.has(value) && !catalog.rejections.has(value) &&
      !snapshot.isPrivate(value) && safeModel(id,snapshot))return value;
  }
  for(const model of catalog.models){
    const speech=model.kind==='tts' && catalog.speechTwins?.has(model.id);
    const label=selector(model.id,speech);
    if(!label)continue;
    const value=mode==='normal' && label===model.id?modelArgument(label,isReserved):label;
    const meta=catalog.metadata.get(model.id),limits=meta?.limits;
    const state=limits && (limits.contextLength || limits.maxInputTokens)?
      `${model.kind} · ${count.format(limits.contextWindow)} ${model.maxContextWindow?'standard':'ctx'}`:model.kind;
    const details=[speech?'Speech companion':model.api];
    if(model.kind==='chat'){
      if(model.maxContextWindow)details.push(`${count.format(model.maxContextWindow)} extended`);
      if(meta?.structuredOutput)details.push('structured output');
      if(model.reasoning && model.thinking?.efforts.length)details.push(`Reasoning efforts: ${model.thinking.efforts.join(', ')}`);
    }
    yield {value,label,state,description:details.join(' · ')};
  }
  for(const [id,reasons] of catalog.rejections){
    if(catalog.metadata.has(id))continue;
    const label=selector(id);
    if(label)yield {value:mode==='normal' && label===id?modelArgument(label,isReserved):label,label,state:'Skipped',
      description:reasons.map(reason=>skipDescriptions[reason]).join('; ')};
  }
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
  if(words.length===offset)return {choices:offset?['generate']:videoVerbs};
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

function* chatIds(snapshot:ComposerSnapshot,remote:boolean){
  for(const {id,kind} of snapshot.catalog.models){
    if(kind==='chat' && isPreflightModelId(id) && acceptsTextModel(id,remote) && safeModel(id,snapshot))yield id;
  }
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

function completeModel(prefix:string,snapshot?:ComposerSnapshot,isReserved?:(first:string)=>boolean):Item[]{
  const match=/^( *)(?:(--health +(?:-- +)?|-- +))?([^ ]*)$/.exec(prefix);
  if(!match)return [];
  const [,spaces,flags='',partial]=match;
  const mode=flags.trimEnd().endsWith('--')?'literal':flags?'health':'normal';
  const head=spaces+flags;
  const items:Item[]=[];
  if(mode==='normal'){
    for(const item of [
      {label:'-- <literal-id>',value:'-- ',description:'Inspect an exact gateway ID, not an action or OMP selector'},
      {label:'--health <id>',value:'--health ',description:'Explicit gateway health read · no inference'},
    ])if(item.value.startsWith(partial))items.push({...item,value:head+item.value});
  }
  if(!snapshot)return items;
  const seen=new Set<string>();
  for(const candidate of inspector(snapshot,partial,mode,isReserved)){
    if(typeof candidate==='string' || seen.has(candidate.value))continue;
    const value=head+candidate.value;
    if(snapshot.isPrivate(value))continue;
    items.push({...candidate,label:candidate.label??candidate.value,value});
    if(items.length===30)break;
    seen.add(candidate.value);
  }
  return items;
}

/** `null` delegates to an existing command; an empty list suppresses its own unsafe alternatives. */
export function completeOmniRouteArguments(command:string,prefix:string,snapshot?:ComposerSnapshot,isReserved?:(first:string)=>boolean):Item[]|null {
  if(!Object.hasOwn(handled,command))return null;
  if(prefix.length>4096 || terminalEscape.test(prefix) || privateVideoText(prefix,[]) || snapshot?.isPrivate(prefix))return [];
  if(command==='model')return completeModel(prefix,snapshot,isReserved);
  const state=argumentsAtCursor(prefix);
  if(!state)return [];
  const {words,partial,head}=state;
  const catalog=snapshot?.catalog;
  let result:Options;
  switch(command){
    case 'media video':result=video(words,partial,snapshot);break;
    case 'media edit':result=imageEdit(words,partial,snapshot);break;
    case 'media voices':result={choices:!words.length?voices:
      words.length===1 && ['pick','default','favourite'].includes(words[0])?voices.slice(0,2):[]};break;
    case 'jobs':
      if(words[0]==='recovery' && words.length===1)return null;
      result={choices:words.length?[]:jobActions};break;
    case 'context local':
      result={choices:!words.length && snapshot?chatIds(snapshot,false):[]};break;
    case 'context count':{
      const remote=words[0]==='messages'||words[0]==='gateway';
      const ids=snapshot && words.at(-1)==='--model'?[...chatIds(snapshot,remote)]:[];
      result=options(remote?words.slice(1):words,partial,{'--model':ids,'--reserve':true,'--out':true});
      if(!words.length)result={choices:['gateway','messages',...result.choices]};
      break;
    }
    case 'online moderate':
      result=options(words,partial,{'--model':catalog && snapshot?[...(catalog.moderation??[])].filter(id=>acceptsTextModel(id,true) && safeModel(id,snapshot)):[],'--out':true});break;
    default:return null;
  }
  const items:Item[]=[];
  const seen=new Set<string>();
  for(const candidate of result.choices){
    const item=typeof candidate==='string'?{value:candidate}:candidate;
    if(!item.value.startsWith(result.prefix??partial) || seen.has(item.value))continue;
    const value=head+(result.head??'')+item.value;
    if(snapshot?.isPrivate(value))continue;
    items.push({label:item.value,value,...(item.description && {description:item.description}),...(item.state && {state:item.state})});
    if(items.length===30)break;
    seen.add(item.value);
  }
  return items;
}
