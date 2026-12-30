import type {Catalog} from './catalog.ts';
import {asRecord,GatewayError} from './gateway.ts';
import {readOperationFile} from './operation-files.ts';
import {containsCredential,containsCredentialText} from './redaction.ts';

export const generationFlags={
  '--size':'size','--duration':'duration','--aspect-ratio':'aspect_ratio',
  '--resolution':'resolution','--seed':'seed','--negative-prompt':'negative_prompt',
} as const;
type VideoField=typeof generationFlags[keyof typeof generationFlags];
export interface VideoOptions {size?:string;duration?:number;aspect_ratio?:string;resolution?:string;seed?:number;negative_prompt?:string;}
export interface FalInput {
  prompt:string;negative_prompt?:string;duration?:number|string;aspect_ratio?:string;resolution?:string;
  seed?:number;generate_audio?:boolean;sound?:boolean;fps?:number;num_frames?:number;
}
type VideoModel=NonNullable<Catalog['video']> extends Map<string,infer Row>?Row:never;
type Capabilities=Partial<Record<VideoField,true|readonly (string|number)[]>> & {durationRange?:readonly [number,number]};
const size=/^[1-9]\d{0,4}x[1-9]\d{0,4}$/;
const ratio=/^[1-9]\d{0,4}:[1-9]\d{0,4}$/;
const resolution=/^(?:[1-9]\d{1,3}p|[1-9]\d?k)$/i;
const secretPattern=/(?:\b(?:sk-[\w-]{8,}|(?:gh[pousr]|xox[baprs]|AIza)[-_\w]{12,}|eyJ[\w-]+\.[\w-]+\.[\w-]+|AKIA[A-Z\d]{16})\b|\b(?:bearer\s+\S|(?:api[ _-]?key|access[ _-]?token|authorization|password|secret|session[ _-]?token)\s*[:=]\s*\S)|-----BEGIN [A-Z ]*PRIVATE KEY-----)/i;
const unsafeText=/[\p{Cc}\p{Cf}\p{Cs}]/u;
const maxFalInput=32*1024;

export function privateVideoText(value:string,secrets:readonly (string|undefined)[]):boolean {
  return containsCredential(value,secrets) || containsCredentialText(value) || secretPattern.test(value);
}

function inputText(value:unknown):value is string {
  return typeof value==='string' && !!value.trim() && value.length<=16_384 && !unsafeText.test(value.replace(/[\n\r\t]/g,''));
}

function integer(value:unknown,min:number,max:number):value is number {
  return typeof value==='number' && Number.isSafeInteger(value) && value>=min && value<=max;
}

function safeFalText(value:unknown,secrets:readonly (string|undefined)[]):value is string {
  if(!inputText(value))return false;
  // Check common encoded forms too. These fields are text, never media references or credentials.
  let decoded=value;
  for(let pass=0;pass<3;pass++){
    const plain=decoded.normalize('NFKC').replace(/[\s\p{Cf}]/gu,'');
    if(privateVideoText(decoded,secrets) || privateVideoText(plain,secrets) ||
      /(?:\/\/|\\\\|(?:https?|ftps?|file|gopher|data|blob|s3|gs|javascript):)/i.test(plain))return false;
    const next=decoded.replace(/%([\da-f]{2})/gi,(_,hex:string)=>String.fromCharCode(Number.parseInt(hex,16)));
    if(next===decoded)return true;
    decoded=next;
  }
  return false;
}

export async function readFalInput(cwd:string,name:string,secrets:readonly (string|undefined)[]):Promise<FalInput> {
  const invalid=()=>new GatewayError('Use a safe, non-sensitive JSON input file under the working directory (up to 32 KiB): a prompt and supported scalar video controls only. No request sent.','config');
  if(!/\.json$/i.test(name) || privateVideoText(name,secrets))throw invalid();
  try {
    const raw=new TextDecoder('utf-8',{fatal:true}).decode(await readOperationFile(cwd,name,maxFalInput));
    const row=asRecord(JSON.parse(raw));
    if(!row || !safeFalText(row.prompt,secrets))throw invalid();
    // JSON.parse silently keeps the last duplicate. Reject ambiguous content instead.
    const seen=new Set<string>();
    for(const [,key,colon] of raw.matchAll(/("(?:[^"\\]|\\.)*")\s*(:)?/g)){
      if(!colon)continue;
      const field=JSON.parse(key) as string;
      if(seen.has(field))throw invalid();
      seen.add(field);
    }
    const input:FalInput={prompt:row.prompt};
    // Insert in a fixed order so recovery binds the wire body, not whitespace or property order in a file.
    for(const field of ['negative_prompt','duration','aspect_ratio','resolution','seed','generate_audio','sound','fps','num_frames'] as const){
      if(!Object.hasOwn(row,field))continue;
      seen.delete(field);
      const value=row[field];
      switch(field){
        case 'negative_prompt':if(!safeFalText(value,secrets))throw invalid();input[field]=value;break;
        case 'duration':
          if(!integer(value,1,120) && !(typeof value==='string' && /^(?:auto|(?:[1-9]\d?|1[01]\d|120)s?)$/.test(value)))throw invalid();
          input[field]=value;break;
        case 'aspect_ratio':if(typeof value!=='string' || value!=='auto' && !ratio.test(value))throw invalid();input[field]=value;break;
        case 'resolution':if(typeof value!=='string' || !resolution.test(value))throw invalid();input[field]=value;break;
        case 'seed':if(!integer(value,0,0xffffffff))throw invalid();input[field]=value;break;
        case 'generate_audio':case 'sound':if(typeof value!=='boolean')throw invalid();input[field]=value;break;
        case 'fps':case 'num_frames':if(!integer(value,1,field==='fps'?120:7_200))throw invalid();input[field]=value;break;
      }
      if(typeof value==='string' && privateVideoText(value,secrets))throw invalid();
    }
    seen.delete('prompt');
    if(seen.size || Object.keys(row).length!==Object.keys(input).length ||
      Object.values(input).some(value=>privateVideoText(String(value),secrets)))throw invalid();
    return input;
  }catch{throw invalid();}
}

export function videoCapabilities(id:string,row?:VideoModel):Capabilities {
  const advertised=row?.capabilities;
  const values=(value:unknown,pattern:RegExp)=>Array.isArray(value)?[...new Set(value.filter((item):item is string=>typeof item==='string' && pattern.test(item)))].slice(0,64):[];
  const sizes=values(row?.sizes,size),caps:Capabilities={};
  if(sizes.length)caps.size=sizes;
  if(advertised){
    const dimensions=values(advertised.supported_sizes,size);
    if(dimensions.length)caps.size=dimensions;
    const ratios=values(advertised.supported_aspect_ratios,ratio);
    if(ratios.length)caps.aspect_ratio=ratios;
    const resolutions=values(advertised.supported_resolutions,resolution);
    if(resolutions.length)caps.resolution=resolutions;
    const durations=advertised.supported_durations;
    if(Array.isArray(durations)){
      const allowed=[...new Set(durations.filter((value):value is number=>integer(value,1,120)))].slice(0,64);
      if(allowed.length)caps.duration=allowed;
    }
    const low=advertised.duration_min,high=advertised.duration_max;
    if(integer(low,1,120) && integer(high,low,120)){
      caps.duration??=true;
      caps.durationRange=[low,high];
    }
    if(advertised.supports_seed===true)caps.seed=true;
    if(advertised.supports_negative_prompt===true)caps.negative_prompt=true;
  }
  // The pinned gateway has video handlers that forward options without advertising them in media_capabilities.
  const [provider,model]=id.split('/',2);
  if(provider==='runwayml'){
    caps.aspect_ratio??=['16:9','9:16','1280:720','720:1280'];
    caps.size??=['1280x720','720x1280'];
    caps.duration??=true;
    caps.durationRange??=[2,10];
    caps.seed??=true;
  }else if(provider==='vertex' && model?.startsWith('veo-')){
    caps.aspect_ratio??=['16:9','9:16'];
    caps.duration??=model.startsWith('veo-2.')?[5,6,7,8]:[4,6,8];
    caps.negative_prompt??=true;
  }else if(provider==='comfyui' || provider==='sdwebui'){
    caps.size??=true;
    caps.negative_prompt??=true;
  }else if(provider==='adobe-firefly' || provider==='firefly'){
    caps.seed??=true;
    caps.negative_prompt??=true;
  }else if(provider==='xai' || provider==='grok-cli'){
    caps.duration??=true;
    caps.durationRange??=[1,15];
    caps.aspect_ratio??=['16:9','9:16','1:1','4:3','3:4','3:2','2:3'];
    caps.resolution??=['480p','720p'];
  }else if(provider==='fal-ai'){
    if(id==='fal-ai/veo3.1/lite'){
      caps.aspect_ratio??=['16:9','9:16'];
      caps.duration??=[4,6,8];
      caps.resolution??=['720p','1080p'];
      caps.seed??=true;
      caps.negative_prompt??=true;
    }else if(model==='google' || model==='xai'){
      caps.aspect_ratio??=['16:9','9:16'];
      caps.duration??=true;
      caps.durationRange??=model==='google'?[3,10]:[1,15];
      if(model==='xai')caps.resolution??=['480p','720p'];
    }
  }else if(provider==='gemini' && model?.startsWith('gemini-omni-')){
    // The handler interprets dimensions as orientation, not an exact output size.
    delete caps.size;
    caps.aspect_ratio??=['16:9','9:16'];
    caps.resolution??=['360p','720p','1080p','4k'];
    caps.duration??=true;
    caps.durationRange??=[3,15];
  }
  return caps;
}

export function generationOptions(tokens:Partial<Record<VideoField,string>>,caps:Capabilities):VideoOptions|undefined {
  const options:VideoOptions={};
  for(const flag of Object.keys(generationFlags) as (keyof typeof generationFlags)[]){
    const field=generationFlags[flag],value=tokens[field];
    if(value===undefined)continue;
    const allowed=caps[field];
    if(!allowed)return;
    if(field==='duration' || field==='seed'){
      if(!/^(?:0|[1-9]\d{0,9})$/.test(value))return;
      const n=Number(value);
      const [min,max]=field==='duration'?caps.durationRange??[1,120]:[0,0xffffffff];
      if(!integer(n,min,max) || allowed!==true && !allowed.includes(n))return;
      options[field]=n;
    }else{
      const valid=field==='negative_prompt'?inputText(value):(field==='size'?size:field==='aspect_ratio'?ratio:resolution).test(value);
      if(!valid || allowed!==true && !allowed.includes(value))return;
      options[field]=value;
    }
  }
  return options;
}

export function videoOptionHint(caps:Capabilities):string {
  const options:string[]=[];
  for(const flag of Object.keys(generationFlags) as (keyof typeof generationFlags)[]){
    const field=generationFlags[flag],allowed=caps[field];
    if(!allowed)continue;
    const range=field==='duration' && caps.durationRange;
    const values=allowed!==true?allowed.slice(0,6).join('|'):range?range.join('–'):field==='negative_prompt'?'"text"':field==='size'?'WxH':'number';
    options.push(`${flag} ${values}`);
  }
  return options.join(' · ');
}

export function videoChargeDetails(options:VideoOptions|FalInput,defaultDuration?:number):string {
  const {duration=defaultDuration,aspect_ratio:aspect,resolution,seed,negative_prompt:negative}=options;
  const length=duration===undefined?'provider default':duration==='auto'?'automatic':`${String(duration).replace(/s$/,'')} s`;
  let text='size' in options && options.size?`Size: ${options.size}. `:'';
  text+=`Duration: ${length}.`;
  if(aspect)text+=` Aspect ratio: ${aspect}.`;
  if(resolution)text+=` Resolution: ${resolution}.`;
  if(seed!==undefined)text+=` Seed: ${seed}.`;
  if(negative)text+=' Includes a negative prompt.';
  if('prompt' in options){
    if(options.generate_audio!==undefined)text+=` Generate audio: ${options.generate_audio?'yes':'no'}.`;
    if(options.sound!==undefined)text+=` Sound: ${options.sound?'yes':'no'}.`;
    if(options.fps!==undefined)text+=` Frames per second: ${options.fps}.`;
    if(options.num_frames!==undefined)text+=` Frames: ${options.num_frames}.`;
  }
  return text;
}
