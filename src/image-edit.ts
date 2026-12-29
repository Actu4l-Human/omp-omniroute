/// <reference lib="es2024.promise" />
import {randomUUID} from 'node:crypto';
import {accessSync,constants,linkSync,lstatSync,mkdtempSync,realpathSync,rmdirSync,unlinkSync,type BigIntStats} from 'node:fs';
import {open} from 'node:fs/promises';
import {homedir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {crc32} from 'node:zlib';
import type {Model} from '@oh-my-pi/pi-ai';
import type {ExtensionContext,ModelRegistry} from '@oh-my-pi/pi-coding-agent';
import type {ActionHost} from './command-router.ts';
import {mediaForm,mediaKeyMatches,mediaText,reviewMs,type MediaBackground,type MediaGuard} from './media-form.ts';
import {imageChoices,imageEditDescriptor,imageEditModels,imageEditProviderOwners,isSupportedImageEditCatalogRow,isSupportedImageEditModelId,isTextOnlyOpenRouterImage} from './media-descriptors.ts';
import type {NativeAction} from './native-api.ts';
import type {MediaObserver} from './media-receipts.ts';
import {perform,withWorkingMessage,type Operation} from './operations.ts';
import {PROVIDER,type Config} from './catalog.ts';
import {asRecord,GatewayError,requestGateway,specialtyPermissionMessage} from './gateway.ts';
import {mediaBill} from './media-billing.ts';
import {containsCredential,validCredential} from './redaction.ts';
import {branchRevision} from './recovery.ts';
import type {ResultCardDetails,ResultCardEmitter} from './result-cards.ts';
import type {Registration} from './registration.ts';
import {sharedOwners} from './registration-owners.ts';
import {providerDisabled} from './registry-guard.ts';
import {catalogAccepted} from './catalog-acceptance.ts';

const mib=1024*1024;
const requestTimeoutMs=5*60_000;
const usage='Usage: /omniroute media edit <provider/image-model-id> <output.png|.jpg|.jpeg|.webp> --image <file> [--image <file> …] [--mask <file.png>] [--format png|jpeg|webp] [--quality auto|low|medium|high] [--compression 0-100] [--size auto|WIDTHxHEIGHT] [--background auto|opaque|transparent] [--input-fidelity low|high] -- <prompt>';
const help=`${usage}\nTUI only; billable. Paths are relative to the working directory: use / for subdirectories, quote paths with spaces and put the output in the directory itself. Up to 16 still PNG/JPEG/WebP files (20 MiB each; max 14 for antigravity/ag/agy, max 10 for fal/fal-ai flux-2-flex|max|pro, max 4 for adobe-firefly/firefly, max 2 for agnes/agnes-image-2.5-flash, max 1 for openrouter, leonardo, syntx/stx, muse-code, custom providers, and direct lunaroute/lr); a PNG mask (4 MiB) needs alpha, must match the first PNG, and is unsupported on codex/gpt-6.1-sol, antigravity/ag/agy, and agnes/*. Limits: 32 MiB total input (20 MiB reference images for codex/* and cx/*), 32 MiB output, 16 megapixels per image, five minutes for the request. Compression needs JPEG/WebP, transparency needs PNG/WebP, codex/* and cx/* require PNG output (no output_compression), and GPT Image 2-series does not accept input fidelity. Only inline results are saved; no overwrites or automatic retries.`;
const active=sharedOwners('image-edit',()=>({registries:new WeakSet<object>(),outputs:new Set<string>()}));
class EditRefusal extends Error {}
type Format='png'|'jpeg'|'webp';
type Command={id:string;output:string;paths:string[];mask?:string;prompt:string;format:Format;options:Record<string,string|number>};
const extensions:Readonly<Record<string,Format>>={png:'png',jpg:'jpeg',jpeg:'jpeg',webp:'webp'};
const portable=/^[A-Za-z0-9_ -][A-Za-z0-9_. -]*$/;
const reserved=/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9]) *(?:\.|$)/i;
const pngMagic=Buffer.from([137,80,78,71,13,10,26,10]);
const pngDepths:Readonly<Record<number,readonly number[]>>={0:[1,2,4,8,16],2:[8,16],3:[1,2,4,8],4:[8,16],6:[8,16]};

function pathFormat(path:string,output=false):Format|undefined {
  if(path.length>512)return;
  const parts=path.split('/');
  if(output && parts.length!==1 || parts.some(part=>part.length>255 || !portable.test(part) || part.trim()!==part || part.endsWith('.') || reserved.test(part)))return;
  const suffix=parts.at(-1)!.match(/\.(png|jpe?g|webp)$/i)?.[1];
  if(suffix)return extensions[suffix.toLowerCase()];
}

function validSize(size:string,advanced:boolean):boolean {
  if(['auto','1024x1024','1024x1536','1536x1024'].includes(size))return true;
  const match=advanced && /^([1-9]\d{0,3})x([1-9]\d{0,3})$/.exec(size);
  if(!match)return false;
  const [width,height]=[Number(match[1]),Number(match[2])];
  const edge=Math.max(width,height),short=Math.min(width,height);
  return edge<=3840 && edge<=short*3 && width%16===0 && height%16===0 && width*height>=655_360 && width*height<=8_294_400;
}

function parseCommand(args:string):Command|undefined {
  if(args.length>16_384)return;
  const words:string[]=[];
  const lexer=/\s*(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\s"']+))(?=\s|$)/y;
  let prompt='';
  for(let token;(token=lexer.exec(args));){
    if(token[3]==='--'){
      prompt=args.slice(lexer.lastIndex).trim();
      break;
    }
    words.push(token[1]??token[2]??token[3]);
  }
  return imageOptions(words,prompt);
}

function structuredEdit(input:Record<string,unknown>){
  const {model,output,images,prompt}=input;
  if(typeof model!=='string' || typeof output!=='string' || !Array.isArray(images) || images.length>16 || !mediaText(prompt))return;
  const words=[model,output];
  for(const name of images){
    if(typeof name!=='string')return;
    words.push('--image',name);
  }
  for(const [key,flag] of Object.entries({mask:'--mask',format:'--format',compression:'--compression',size:'--size',
    background_mode:'--background',quality:'--quality',input_fidelity:'--input-fidelity'})){
    const value=input[key];
    if(value!==undefined)words.push(flag,String(value));
  }
  return imageOptions(words,prompt);
}

const isCodexImage=(id:string)=>/^(?:codex|cx)\//i.test(id);
const isCodexSolImage=(id:string)=>/^(?:codex|cx)\/gpt-6\.1-sol$/i.test(id);
const isAntigravityImage=(id:string)=>/^(?:antigravity|ag|agy)\//i.test(id);
const isLegacyFalFlux2EditImage=(id:string)=>/^(?:fal|fal-ai)\/(?:fal-ai\/)?flux-2-(?:flex|max|pro)$/i.test(id);
const isAdobeFireflyImage=(id:string)=>/^(?:adobe-firefly|firefly)\//i.test(id);
const isAgnesImage=(id:string)=>/^agnes\//i.test(id);
const isOpenRouterOrLeonardoImage=(id:string)=>/^(?:openrouter|leonardo)\//i.test(id);
const isLunaRouteImage=(id:string)=>/^(?:lunaroute|lr)\//i.test(id);
const isSyntxOrMuseCodeImage=(id:string)=>/^(?:syntx|stx|muse-code)\//i.test(id);

export function maxReferenceImages(id:string):number {
  const slash=id.indexOf('/');
  if(slash<0)return 16;
  const prefix=id.slice(0,slash).toLowerCase();
  if(prefix==='combo' || prefix==='auto')return 16;
  if(isAntigravityImage(id))return 14;
  if(isLegacyFalFlux2EditImage(id))return 10;
  if(isAdobeFireflyImage(id))return 4;
  if(isAgnesImage(id))return 2;
  if(isOpenRouterOrLeonardoImage(id) || isLunaRouteImage(id) || isSyntxOrMuseCodeImage(id) || !Object.hasOwn(imageEditProviderOwners,prefix))return 1;
  return 16;
}

function providerEditConstraintError(command:Command):string|undefined {
  if(isCodexImage(command.id) && (command.format!=='png' || command.options.output_compression!==undefined)){
    return 'Codex (codex/*, cx/*) image edit models only support PNG output (output_format: png; output_compression is unsupported).';
  }
  if(command.mask && isCodexSolImage(command.id)){
    return 'codex/gpt-6.1-sol (cx/gpt-6.1-sol) image edits do not support --mask.';
  }
  if(command.mask && isAntigravityImage(command.id)){
    return 'Antigravity (antigravity/*, ag/*, agy/*) image edits do not support --mask.';
  }
  if(command.mask && isAgnesImage(command.id)){
    return 'Agnes (agnes/*) image edits do not support --mask.';
  }
  const maxRefs=maxReferenceImages(command.id);
  if(command.paths.length>maxRefs){
    if(isAntigravityImage(command.id))return 'Antigravity image edit models accept at most 14 reference images.';
    if(isLegacyFalFlux2EditImage(command.id))return 'Fal FLUX.2 (flux-2-flex, flux-2-max, flux-2-pro) image edit models accept at most 10 reference images.';
    if(isAdobeFireflyImage(command.id))return 'Adobe Firefly image edit models accept at most 4 reference images.';
    if(isAgnesImage(command.id))return 'Agnes image edit models accept at most 2 reference images.';
    if(isOpenRouterOrLeonardoImage(command.id))return 'OpenRouter and Leonardo image edit models accept at most 1 reference image.';
    if(isLunaRouteImage(command.id))return "Direct LunaRoute image edit models accept at most 1 reference image (OmniRoute's single-model route enforces 1 reference image).";
    if(isSyntxOrMuseCodeImage(command.id))return 'Syntx and Muse Code image edit models accept at most 1 reference image.';
    return `This image edit model accepts at most ${maxRefs} reference image${maxRefs===1?'':'s'}.`;
  }
}

function imageOptions(words:string[],prompt:string):Command|undefined{
  const [id,output]=words;
  if(!id || !output || !prompt || !isSupportedImageEditModelId(id))return;
  const format=pathFormat(output,true);
  if(!format)return;
  const openaiModel=imageEditModels.includes(id);
  const paths:string[]=[],options:Command['options']={};
  const seen=new Set<string>();
  let mask:string|undefined;
  for(let i=2;i<words.length;i+=2){
    const flag=words[i],value=words[i+1];
    if(!value || !flag.startsWith('--') || flag!=='--image' && seen.has(flag))return;
    seen.add(flag);
    switch(flag){
      case '--image':if(paths.length>=16 || !pathFormat(value))return; paths.push(value);break;
      case '--mask':if(pathFormat(value)!=='png')return; mask=value;break;
      case '--format':if(value!==format)return;break;
      case '--compression':if(format==='png' || !/^(?:100|[1-9]?\d)$/.test(value))return; options.output_compression=Number(value);break;
      case '--size':if(!validSize(value,!openaiModel || id.startsWith('openai/gpt-image-2')))return; options.size=value;break;
      case '--background':if(value==='transparent' && format==='jpeg')return;
        // falls through: enum validation is shared with the other text flags
      case '--quality':
      case '--input-fidelity': {
        const name=flag.slice(2);
        if(!imageChoices[name].includes(value) || name==='input-fidelity' && (
          !openaiModel || id.startsWith('openai/gpt-image-2') || value==='high' && id.endsWith('-mini')))return;
        options[name.replace('-','_')]=value;
        break;
      }
      default:return;
    }
  }
  if(paths.length)return {id,output,paths,mask,prompt,format,options};
}

interface Dimensions {width:number;height:number;alpha?:boolean}
function pngDimensions(bytes:Buffer):Dimensions|undefined {
  if(bytes.length<45 || !bytes.subarray(0,8).equals(pngMagic) || bytes.readUInt32BE(8)!==13 || bytes.toString('ascii',12,16)!=='IHDR')return;
  const width=bytes.readUInt32BE(16),height=bytes.readUInt32BE(20);
  if(!pngDepths[bytes[25]]?.includes(bytes[24]) || bytes[26] || bytes[27] || bytes[28]>1)return;
  let data=false,afterData=false,palette=false;
  for(let i=8,chunks=0;i+12<=bytes.length && chunks<8192;chunks++){
    const size=bytes.readUInt32BE(i),end=i+8+size;
    if(end+4>bytes.length || crc32(bytes.subarray(i+4,end))!==bytes.readUInt32BE(end))return;
    const kind=bytes.toString('latin1',i+4,i+8);
    switch(kind){
      case 'IHDR':if(i!==8)return;break;
      case 'PLTE':if(data || palette || !size || size>768 || size%3)return;palette=true;break;
      case 'IDAT':if(afterData || bytes[25]===3 && !palette)return;data ||= size>0;break;
      case 'IEND':return data && size===0 && end+4===bytes.length?{width,height,alpha:bytes[25]===4 || bytes[25]===6}:undefined;
      default:if(!/^[a-z][A-Za-z][A-Z][A-Za-z]$/.test(kind) || kind==='acTL' || kind==='fcTL' || kind==='fdAT')return;
    }
    if(data && kind!=='IDAT')afterData=true;
    i=end+4;
  }
}

function jpegDimensions(bytes:Buffer):Dimensions|undefined {
  if(bytes.length<16 || bytes.readUInt16BE(0)!==0xffd8)return;
  let result:Dimensions|undefined,scanned=false;
  for(let i=2;i<bytes.length;){
    if(bytes[i++]!==0xff)return;
    while(bytes[i]===0xff)i++;
    const kind=bytes[i++];
    if(kind===0xd9)return scanned && i===bytes.length?result:undefined;
    if(i+2>bytes.length)return;
    const size=bytes.readUInt16BE(i);
    if(size<2 || i+size>bytes.length)return;
    if(kind>=0xc0 && kind<=0xcf && kind!==0xc4 && kind!==0xc8 && kind!==0xcc){
      if(size<11 || result)return;
      result={width:bytes.readUInt16BE(i+5),height:bytes.readUInt16BE(i+3)};
    }
    i+=size;
    if(kind===0xda){
      if(!result || size<8)return;
      const start=i;
      for(;i+1<bytes.length;i++){
        if(bytes[i]!==0xff)continue;
        const next=bytes[i+1];
        if(next===0 || next>=0xd0 && next<=0xd7){i++;continue;}
        break;
      }
      if(i===start)return;
      scanned=true;
    }
  }
}

function webpDimensions(bytes:Buffer):Dimensions|undefined {
  if(bytes.length<26 || bytes.toString('latin1',0,4)!=='RIFF' || bytes.toString('latin1',8,12)!=='WEBP' || bytes.readUInt32LE(4)!==bytes.length-8)return;
  let result:Dimensions|undefined,canvas:Dimensions|undefined,i=12;
  while(i+8<=bytes.length){
    const kind=bytes.toString('latin1',i,i+4),size=bytes.readUInt32LE(i+4),data=i+8,next=data+size+(size%2);
    if(next>bytes.length || size%2 && bytes[next-1]!==0 || kind==='ANIM' || kind==='ANMF')return;
    if(kind==='VP8X'){
      if(i!==12 || size!==10 || bytes[data]&2)return;
      canvas={width:1+bytes.readUIntLE(data+4,3),height:1+bytes.readUIntLE(data+7,3)};
    }else if(kind==='VP8 '){
      if(result || size<11 || bytes[data]&1 || bytes.readUIntBE(data+3,3)!==0x9d012a)return;
      result={width:bytes.readUInt16LE(data+6)&0x3fff,height:bytes.readUInt16LE(data+8)&0x3fff};
    }else if(kind==='VP8L'){
      if(result || size<6 || bytes[data]!==0x2f)return;
      const info=bytes.readUInt32LE(data+1);
      if(info>>>29)return;
      result={width:1+(info&0x3fff),height:1+((info>>>14)&0x3fff)};
    }
    i=next;
  }
  if(i===bytes.length && result && (!canvas || result.width===canvas.width && result.height===canvas.height))return result;
}

// Check bounded container structure without decoding attacker-controlled pixels.
function imageDimensions(bytes:Buffer,format:Format):Dimensions|undefined {
  const info=format==='png'?pngDimensions(bytes):format==='jpeg'?jpegDimensions(bytes):webpDimensions(bytes);
  if(info && info.width>0 && info.height>0 && info.width*info.height<=16_777_216)return info;
}

function decodeResult(payload:unknown,format:Format):Buffer {
  const data=asRecord(payload)?.data;
  const item=Array.isArray(data) && data.length===1?asRecord(data[0]):undefined;
  const encoded=item?.b64_json;
  const invalid='The gateway did not return exactly one valid inline image in the requested format.';
  if(!item || Object.hasOwn(item,'url') || typeof encoded!=='string' || !encoded.length || encoded.length%4 || encoded.length>4*Math.ceil(32*mib/3))throw new EditRefusal(invalid);
  const pad=encoded.endsWith('==')?2:encoded.endsWith('=')?1:0;
  const end=encoded.length-pad,invalidChar=/[^A-Za-z0-9+/]/.exec(encoded);
  if(encoded.length/4*3-pad>32*mib || invalidChar && invalidChar.index!==end ||
    pad===2 && !'AQgw'.includes(encoded[end-1]) || pad===1 && !'AEIMQUYcgkosw048'.includes(encoded[end-1]))throw new EditRefusal(invalid);
  const bytes=Buffer.from(encoded,'base64');
  if(!imageDimensions(bytes,format))throw new EditRefusal(invalid);
  return bytes;
}

const stats={bigint:true} as const;
interface Entry {path:string;stat:BigIntStats}
interface Workspace extends Entry {parents:Entry[]}
const uid=process.geteuid?.();
function sameEntry(a:BigIntStats,b:BigIntStats|undefined):boolean {
  return !!b && a.dev===b.dev && a.ino===b.ino && a.mode===b.mode;
}
function sameInput(a:BigIntStats,b:BigIntStats|undefined):boolean {
  return !!b && sameEntry(a,b) && b.nlink===1n && a.size===b.size &&
    (a.mtimeNs??a.mtimeMs)===(b.mtimeNs??b.mtimeMs) && (a.ctimeNs??a.ctimeMs)===(b.ctimeNs??b.ctimeMs);
}
function entryExists({path,stat}:Entry):boolean {return sameEntry(stat,lstatSync(path,{bigint:true,throwIfNoEntry:false}));}

// Reject writable ancestors that could let someone replace a child with a
// symlink between checks. A sticky directory protects an owned child, not
// arbitrary names within it, so the workspace and nested input dirs are stricter.
function trustedDirectory(path:string,allowSticky:boolean):Entry {
  const stat=lstatSync(path,stats);
  if(!stat.isDirectory() || process.platform!=='win32' && (uid===undefined || stat.uid!==BigInt(uid) && stat.uid!==0n ||
    (stat.mode&0o022n)!==0n && !(allowSticky && (stat.mode&0o1000n)!==0n)))throw new EditRefusal('Use a trusted working directory and ordinary local image files.');
  return {path,stat};
}
function workspace(cwd:string):Workspace {
  const path=realpathSync(cwd);
  if(resolve(cwd)!==path)throw new EditRefusal('Open the canonical working directory, not a symlink.');
  const parents:Entry[]=[];
  for(let parent=dirname(path),previous=path;parent!==previous;previous=parent,parent=dirname(parent))parents.push(trustedDirectory(parent,true));
  return {...trustedDirectory(path,false),parents};
}
function unchanged(root:Workspace):boolean {return root.parents.every(entryExists) && entryExists(root);}

interface LocalImage {reference:{image_url:string};entry:Entry;parents:Entry[];info:Dimensions}
async function readImage(root:Workspace,name:string,limit:number):Promise<LocalImage> {
  const format=pathFormat(name)!;
  const parts=name.split('/'),parents:Entry[]=[];
  let directory=root.path;
  for(const part of parts.slice(0,-1)){
    directory=join(directory,part);
    parents.push(trustedDirectory(directory,false));
  }
  const path=join(directory,parts.at(-1)!);
  const stat=lstatSync(path,stats);
  if(!stat.isFile() || stat.nlink!==1n || stat.size<=0n || stat.size>BigInt(limit) || realpathSync(path)!==path ||
    process.platform!=='win32' && (uid===undefined || stat.uid!==BigInt(uid) && stat.uid!==0n || (stat.mode&0o022n)!==0n)){
    throw new EditRefusal('An input must be a regular local image within the size limits (no symlinks or hard links).');
  }
  const file=await open(path,constants.O_RDONLY|(constants.O_NOFOLLOW??0)|(constants.O_NONBLOCK??0));
  let bytes:Buffer;
  try {
    if(!sameInput(stat,await file.stat(stats)) || !unchanged(root) || !parents.every(entryExists))throw new EditRefusal('An input changed before it could be read.');
    bytes=Buffer.allocUnsafe(Number(stat.size));
    let read=0;
    while(read<bytes.length){
      const {bytesRead}=await file.read(bytes,read,bytes.length-read,read);
      if(!bytesRead)break;
      read+=bytesRead;
    }
    if(read!==bytes.length || !sameInput(stat,await file.stat(stats)))throw new EditRefusal('An input changed while being read.');
  } finally {await file.close();}
  const info=imageDimensions(bytes,format);
  if(!info)throw new EditRefusal('Use a single still PNG, JPEG or WebP of at most 16 megapixels with a matching extension. Export motion or multi-picture photos without trailing media.');
  return {reference:{image_url:`data:image/${format};base64,${bytes.toString('base64')}`},entry:{path,stat},parents,info};
}

function checkFiles(root:Workspace,target:string,images?:LocalImage[]):void {
  if(!unchanged(root))throw new EditRefusal('The working directory changed.');
  if(lstatSync(target,{throwIfNoEntry:false}))throw new EditRefusal('The image output already exists; choose a new filename.');
  for(const {entry,parents} of images??[]){
    if(!parents.every(entryExists) || !sameInput(entry.stat,lstatSync(entry.path,{bigint:true,throwIfNoEntry:false})))throw new EditRefusal('An input changed after it was read.');
  }
}

// Windows mode bits cannot establish workspace ACL ownership. Keep generated
// bytes and probe cleanup in profile staging on the same volume. The exclusive
// final link still validates destination ACLs and refuses an occupied path.
function stagingWorkspace(root:Workspace):Workspace {
  if(process.platform!=='win32')return root;
  const profile=workspace(realpathSync(homedir()));
  if(profile.stat.dev!==root.stat.dev)throw new EditRefusal('Safe image output on Windows requires a working directory on the profile volume.');
  return profile;
}

async function preflight(root:Workspace,staging:Workspace,stage:Entry):Promise<void> {
  accessSync(root.path,constants.W_OK|constants.X_OK);
  const source=join(stage.path,'probe');
  const target=process.platform==='win32'?join(stage.path,'probe-link'):join(root.path,`.omniroute-${randomUUID()}`);
  const file=await open(source,'wx',0o600);
  let stat:BigIntStats|undefined;
  try {
    stat=await file.stat(stats);
    if(!unchanged(root) || !unchanged(staging) || !entryExists(stage) || !entryExists({path:source,stat}))throw new EditRefusal('Could not verify safe image output in the working directory.');
    linkSync(source,target);
    if(!entryExists({path:target,stat}))throw new EditRefusal('Could not verify safe image output in the working directory.');
    unlinkSync(target);
  } finally {
    await file.close();
    if(stat && unchanged(staging) && entryExists(stage) && entryExists({path:source,stat}))unlinkSync(source);
  }
}

async function editCredential(registry:ModelRegistry,row:Model,session:string|undefined,timeoutMs:number,signal:AbortSignal):Promise<string|undefined> {
  const deadline=AbortSignal.any([signal,AbortSignal.timeout(timeoutMs)]);
  if(deadline.aborted)return;
  const {promise:interrupted,resolve}=Promise.withResolvers<undefined>();
  const abort=()=>resolve(undefined);
  deadline.addEventListener('abort',abort,{once:true});
  try {
    const key=await Promise.race([registry.getApiKey(row,session,{signal:deadline}),interrupted]);
    if(!deadline.aborted)return validCredential(key);
  } finally {deadline.removeEventListener('abort',abort);}
}

export function registerImageEdit({pi,add}:ActionHost,config:Config,fetchImpl:typeof fetch,provider:Registration,
  spendGuard?:MediaGuard,background?:MediaBackground,observe?:MediaObserver,resultCards?:ResultCardEmitter):NativeAction {
  let running:AbortController|undefined;
  const invalidate=()=>{running?.abort();};
  pi.on('session_before_shutdown',invalidate);
  pi.on('session_shutdown',invalidate);
  pi.on('session_clear',invalidate);
  pi.on('session_before_switch',invalidate);
  pi.on('session_before_branch',invalidate);
  pi.on('session_before_tree',invalidate);
  add('media edit',{description:'Edit local images: form | [--background] <model> <output> --image <file> -- <prompt> (TUI only)',
    handler:async(args,ctx)=>{
      if(typeof ctx.ui?.notify!=='function')return;
      const deferred=/^--background\s+/.test(args.trim());
      const input=deferred?args.trim().replace(/^--background\s+/,''):args.trim();
      if(!input || input==='--help' || input==='help')return ctx.ui.notify(help,'info');
      let command:Command|undefined;
      if(input==='form'){
        if(running)return ctx.ui.notify('An image edit is already in progress.','warning');
        running=new AbortController();
        try{
          const values=await mediaForm(ctx,imageEditDescriptor,running.signal);
          if(!values)return;
          command=structuredEdit(values);
        }finally{running=undefined;}
      }else command=parseCommand(args.trimStart().slice(deferred?'--background'.length:0).trimStart());
      if(!command)return ctx.ui.notify(`Invalid image edit arguments. No request sent.\n${help}`,'warning');
      const constraint=providerEditConstraintError(command);
      if(constraint)return ctx.ui.notify(`${constraint} No request sent.`,'warning');
      if(deferred){
        if(!background)return ctx.ui.notify('Background jobs are unavailable.','warning');
        const request=command;
        return background(ctx,op=>run(ctx,request,op));
      }
      await run(ctx,command);
    },
  });
  return {...imageEditDescriptor,async run(op,input){
    const command=structuredEdit(input);
    if(!command){op.notify('Invalid image model, path, mask or format options. No request sent.','warning');return;}
    const constraint=providerEditConstraintError(command);
    if(constraint){op.notify(`${constraint} No request sent.`,'warning');return;}
    await run(op.ctx,command,op);
  }};

  async function run(ctx:ExtensionContext,command:Command,op?:Operation){
      const notify=op?op.notify:ctx.ui.notify.bind(ctx.ui);
      if(ctx.mode!=='tui' || ctx.hasUI!==true || ctx.agent && ctx.agent.kind!=='main' || !op && typeof ctx.ui.confirm!=='function')
        return notify('Image editing requires interactive confirmation in the TUI. No request sent.','warning');
      const registry=ctx.modelRegistry;
      if(running || active.registries.has(registry))return notify('An image edit is already in progress. No request sent.','warning');
      const controller=new AbortController();
      let signal=op?AbortSignal.any([op.signal,controller.signal]):controller.signal,adopted=false;
      running=controller;
      active.registries.add(registry);
      let outputReservation:string|undefined,staging:Workspace|undefined,stage:Entry|undefined,temp:Entry|undefined,submitted=false,saved=false;
      try {
        const {id,output,paths,mask,prompt,format,options}=command;
        const cwd=ctx.cwd,session=ctx.sessionManager.getSessionId(),wire=provider.wireSessionId(ctx),binding=provider.inspection.binding;
        const witness=()=>provider.sourceWitness?provider.sourceWitness(ctx):registry.getProviderWebSearch?.(PROVIDER);
        const baseUrl=provider.state.config.baseUrl,source=witness();
        const cardConfig=op?.config??provider.state.config;
        const canCard=!op?.fromTool && cardConfig.resultCards==='on' && !cardConfig.noLog && !!(op?op.resultCard:resultCards);
        const cardBranch=canCard?branchRevision(ctx):undefined;
        let expectedOwner:unknown=undefined;
        let ownerCaptured=false;
        const matchingRow=(requireFresh:boolean)=>{
          if(signal.aborted || op && !op.current() || !session || !binding || ctx.mode!=='tui' || ctx.hasUI!==true || provider.state.config.baseUrl!==baseUrl || ctx.modelRegistry!==registry ||
            ctx.cwd!==cwd || ctx.sessionManager.getCwd()!==cwd || ctx.sessionManager.getSessionId()!==session ||
            provider.inspection.binding!==binding || provider.wireSessionId(ctx)!==wire || !provider.ownsSource(ctx) || providerDisabled(registry,PROVIDER))return;
          const state=provider.state;
          const metadata=state.catalog.metadata.get(id);
          const endpoints=Array.isArray(metadata?.raw?.supported_endpoints)?metadata.raw.supported_endpoints:undefined;
          const declaresEdit=endpoints?.some(e=>e==='image-edits' || e==='images-edits')===true;
          if(!metadata || (metadata.kind!=='image' && !declaresEdit) || !isSupportedImageEditCatalogRow(id,metadata.raw))return;
          if(ownerCaptured && metadata.raw.owned_by!==expectedOwner)return;
          if(requireFresh){
            if(source!==witness() || !catalogAccepted(state,state.catalog,registry))return;
            // OMP's cache can supply rows, but only a separately confirmed
            // catalog can authorize an upload.
            const discovery=registry.getProviderDiscoveryState?.(PROVIDER);
            if(!discovery || (discovery.status!=='ok' && discovery.status!=='cached') ||
              discovery.stale || discovery.error!==undefined || !discovery.models.includes(id))return;
          }
          const row=registry.find(PROVIDER,id);
          if(row?.id===id && row.provider===PROVIDER && (row.kind==='image' || declaresEdit) &&
            (row.api==='openai-images' || row.api==='openrouter-images' || declaresEdit) && row.baseUrl===baseUrl)return row;
        };
        const row=matchingRow(true);
        const stale='The live OmniRoute model, session, working directory or authorization changed. Check /omniroute status refresh and use an exact gateway image edit model ID.';
        const raw=provider.state.catalog.metadata.get(id)?.raw;
        if(!row){
          if(isTextOnlyOpenRouterImage(id,raw?.input_modalities))throw new EditRefusal('This OpenRouter model accepts text only. Choose a model that accepts reference images.');
          throw new EditRefusal(stale);
        }
        expectedOwner=raw?.owned_by;
        ownerCaptured=true;
        const current=()=>{if(matchingRow(true)!==row)throw new EditRefusal(stale);};
        // After POST, local publication still requires the same authority, not the same catalog snapshot.
        const deliverable=()=>{if(!matchingRow(false))throw new EditRefusal(stale);};
        const root=workspace(cwd),target=join(root.path,output);
        const reservedPath=process.platform==='win32' || process.platform==='darwin'?target.toLowerCase():target;
        if(active.outputs.has(reservedPath))throw new EditRefusal('Another command reserved this image output.');
        outputReservation=reservedPath;
        active.outputs.add(reservedPath);
        if(op?.fromTool){
          if(!await op.confirm('Read local reference images?',`Inspect these relative paths in the current working directory: ${JSON.stringify(mask?[...paths,mask]:paths)}. This does not authorize uploading them.`))return;
          current();
        }
        const inputs:LocalImage[]=[];
        checkFiles(root,target);
        let remaining=32*mib,remainingRefs=(isCodexImage(id)?20:32)*mib;
        for(const name of paths){
          const input=await readImage(root,name,Math.min(20*mib,remainingRefs,remaining));
          current();
          const size=Number(input.entry.stat.size);
          remaining-=size;
          remainingRefs-=size;
          inputs.push(input);
        }
        const maskInput=mask?await readImage(root,mask,Math.min(4*mib,remaining)):undefined;
        if(maskInput){
          if(pathFormat(paths[0])!=='png' || !maskInput.info.alpha || maskInput.info.width!==inputs[0].info.width || maskInput.info.height!==inputs[0].info.height){
            throw new EditRefusal('Use a PNG mask with an alpha channel and the same dimensions as the first PNG reference.');
          }
        }
        current();
        const checked=maskInput?[...inputs,maskInput]:inputs;
        checkFiles(root,target,checked);
        const stagingRoot=staging=stagingWorkspace(root);
        const workStage=stage=trustedDirectory(mkdtempSync(join(stagingRoot.path,'.omniroute-image-edit-')),false);
        const checkStage=()=>{
          if(!unchanged(stagingRoot) || !entryExists(workStage))throw new EditRefusal('The image staging directory changed.');
        };
        await preflight(root,stagingRoot,workStage);
        current();
        const key=await editCredential(registry,row,wire,config.timeoutMs,signal);
        current();
        if(!key || !provider.ownsCatalog(key) || !mediaKeyMatches(op,key,baseUrl))throw new EditRefusal('Could not resolve a matching live OmniRoute API key for this image model.');
        if([id,prompt,output,...paths,...(mask?[mask]:[])].some(value=>containsCredential(value,[key])))throw new EditRefusal('Remove the API credential from the command arguments.');
        checkFiles(root,target,checked);
        const detail=['The gateway and its provider receive the references, mask and prompt; the gateway may log the prompt.',`Model: ${id}`,'Upload local references:',...paths.map(name=>`  ${name}`),
          `Mask: ${mask??'(none)'}`,`Save to: ${output} (current working directory)`,'You may be charged even if no image is saved.'].join('\n');
        // The native inline card has room for multiline details; older hosts
        // can ignore the presentation hint without changing the action.
        const title='Upload images for a potentially billable edit?',expires=Date.now()+reviewMs;
        const dialog={initialIndex:1,inline:true,signal,timeout:reviewMs};
        const approved=op?await op.confirm(title,detail):await ctx.ui.confirm(title,detail,dialog);
        if(approved!==true)return;
        const send=async()=>{
        current();
        const confirmed=await editCredential(registry,row,wire,config.timeoutMs,signal);
        current();
        if(confirmed!==key || !provider.ownsCatalog(key))throw new EditRefusal('The live OmniRoute API key changed after confirmation.');
        if(Date.now()>=expires || !op?.fromTool && !op?.background && ctx.isIdle?.()===false)throw new EditRefusal('The confirmation expired or the session became busy.');
        const blocked=spendGuard?.(ctx,key);
        if(blocked)throw new EditRefusal(blocked);
        const publication=observe?.(ctx,key,op);
        const body={model:id,prompt,n:1,images:inputs.map(input=>input.reference),...(maskInput?{mask:maskInput.reference.image_url}:{}),output_format:format,...options};
        let generation=registry.authStorage?.credentials?.generation;
        const verifyDelivery=async()=>{
          const revision=registry.authStorage?.credentials?.generation;
          if(revision!==generation){
            const liveKey=await editCredential(registry,row,wire,config.timeoutMs,signal);
            await op?.revalidate?.();
            if(liveKey!==key || revision!==registry.authStorage?.credentials?.generation)throw new EditRefusal(stale);
            generation=revision;
          }
        };
        const publishEdit=async()=>{
          const startedAt=canCard?performance.now():undefined;
          const {payload,headers}=await requestGateway(config,'imageEdit',key,(url,init)=>{
            current();
            checkFiles(root,target,checked);
            checkStage();
            op?.markSubmission?.('sent');
            submitted=true;
            return fetchImpl(url,init);
          },{body,timeoutMs:requestTimeoutMs,signal});
          op?.markSubmission?.('received');
          if(registry.authStorage?.credentials?.generation!==generation)await verifyDelivery();
          deliverable();
          if(publication || op?.recordCost){
            // The gateway header reports the bill for this edit, not the upstream usage alone.
            const bill=mediaBill(headers);
            if(bill!==null){
              const charge=bill===undefined?payload:{usage:{cost:bill}};
              if(publication)publication.charge(charge);else op?.recordCost?.(charge);
            }
          }
          const bytes=decodeResult(payload,format);
          op?.markSubmission?.('saving');
          checkFiles(root,target);
          checkStage();
          const path=join(workStage.path,'output');
          const file=await open(path,'wx',0o600);
          try {
            temp={path,stat:await file.stat(stats)};
            await file.writeFile(bytes);
          } finally {await file.close();}
          if(registry.authStorage?.credentials?.generation!==generation)await verifyDelivery();
          deliverable();
          checkFiles(root,target);
          checkStage();
          if(!entryExists(temp))throw new EditRefusal('The image staging file changed.');
          linkSync(path,target); // no yield after revalidation; never overwrite, including dangling symlinks
          saved=true;
          op?.markSubmission?.('saved');
          publication?.saved('image',output,bytes);
          if(startedAt!==undefined)return {payload,headers,bytes:bytes.byteLength,elapsedMs:Math.max(0,Math.round(performance.now()-startedAt))};
        };
        const cardData=await (!op?withWorkingMessage(ctx,'Image edit',publishEdit):publishEdit());
        if(cardData){
          const {payload,headers,bytes,elapsedMs}=cardData;
          const cardCurrent=()=>!signal.aborted && (!ctx.agent || ctx.agent.kind==='main') &&
            branchRevision(ctx)===cardBranch && registry.authStorage?.credentials?.generation===generation && !!matchingRow(false);
          let delivered=false;
          try{
            const liveRow=matchingRow(false);
            if(liveRow && cardCurrent() && await editCredential(registry,liveRow,wire,config.timeoutMs,signal)===key && cardCurrent()){
              const details:ResultCardDetails={kind:'imageEdit',status:'completed',modelId:id,path:`./${output}`,bytes,elapsedMs};
              const result=asRecord(payload),item=Array.isArray(result?.data)?asRecord(result.data[0]):undefined;
              const privateValues=[headers.get('x-omniroute-request-id'),headers.get('x-request-id'),result?.id,result?.request_id,
                result?.response_id,result?.connection_id,result?.provider_id,result?.account_id,item?.id,item?.request_id,item?.response_id]
                .filter((value):value is string=>typeof value==='string' && !!value);
              delivered=op?await op.resultCard?.(details,privateValues)===true:
                await resultCards?.(ctx,details,cardCurrent,value=>containsCredential(value,[key,session,wire]) ||
                  privateValues.some(id=>value.includes(id)))===true;
            }
          }catch{ /* Card delivery must not turn a published file into a failed edit. */ }
          if(delivered)return;
          // The file is already linked. A lost model row can invalidate the card,
          // not the save. Rebind an unchanged job key before op.notify checks it.
          if(op && !op.current())await op.revalidate?.();
          if(!op && (signal.aborted || branchRevision(ctx)!==cardBranch || ctx.sessionManager.getSessionId()!==session ||
            provider.inspection.binding!==binding || provider.wireSessionId(ctx)!==wire || !provider.ownsSource(ctx)))return;
        }
        notify(`Image saved to ${output}.`,'info');
        };
        if(!op?.background)return await send();
        await perform(op,'Image edit',async()=>{
          signal=AbortSignal.any([op.signal,controller.signal]);
          try{await send();}catch(error){failure(error);}finally{release();}
        },{onSkipped:release});
        adopted=true;
      }catch(error){failure(error);}finally{if(!adopted)release();}
      function failure(error:unknown){
        if(saved)throw new Error('Image saved, but the receipt could not be displayed. Do not resubmit.');
        if(!submitted && op?.background && error instanceof GatewayError && error.code==='config')return notify(error.message,'warning');
        const message=error instanceof EditRefusal?error.message:submitted?
          error instanceof GatewayError && error.status!==undefined?specialtyPermissionMessage(error.status,'model')??`OmniRoute rejected the image edit (HTTP ${error.status}).`:
          error instanceof GatewayError && error.code==='timeout'?'Timed out waiting for the image edit.':'Could not complete or save the image edit.':
          'Could not verify image inputs, destination or authorization.';
        const notice=submitted?`${message} You may have been charged. Do not resubmit; check with the gateway operator.`:`${message} No request sent.`;
        try {notify(notice,submitted?'error':'warning');} catch {throw new Error(notice);}
      }
      function release(){
        if(running!==controller)return;
        if(outputReservation)active.outputs.delete(outputReservation);
        active.registries.delete(registry);
        running=undefined;
        try {
          if(staging && stage && unchanged(staging) && entryExists(stage)){
            if(temp && entryExists(temp))unlinkSync(temp.path);
            rmdirSync(stage.path);
          }
        } catch {try {ctx.ui.notify('Could not remove private image staging files.','warning');} catch { /* Preserve the request outcome. */ }}
      }
  }
}
