import type {Descriptor} from './media-form.ts';

// Only these built-in OpenAI edit routes are verified to forward masks.
export const imageEditModels:readonly string[]=[
  'openai/gpt-image-2','openai/gpt-image-1.5','openai/gpt-image-1-mini',
  'openai/gpt-image-2.6-flare','openai/gpt-image-2.6-sunburst',
];
const editOnlyImageModels:Readonly<Record<string,true>>={
  'openrouter/krea/k3-edit':true,
  'openrouter/recraft/remove-background':true,
  'openrouter/recraft/recraft-v4-styles':true,
  'openrouter/recraft/recraft-v4-styles-pro':true,
  'openrouter/recraft/recraft-v4-styles-vector':true,
  'openrouter/recraft/recraft-v4-styles-pro-vector':true,
};

export function requiresImageEdit(id:string):boolean {
  return Object.hasOwn(editOnlyImageModels,id);
}

export function isTextOnlyOpenRouterImage(id:string,modalities:unknown):boolean {
  return /^openrouter\//i.test(id) && Array.isArray(modalities) && modalities.includes('text') && !modalities.includes('image');
}

export const imageEditProviderOwners:Readonly<Record<string,readonly string[]>>={
  openai:['openai'],
  codex:['codex'],cx:['codex'],
  antigravity:['antigravity'],ag:['antigravity'],agy:['antigravity'],
  openrouter:['openrouter'],
  lunaroute:['lunaroute'],lr:['lunaroute'],
  fal:['fal','fal-ai'],
  'fal-ai':['fal','fal-ai'],
  leonardo:['leonardo'],
  'adobe-firefly':['adobe-firefly'],firefly:['adobe-firefly'],
  agnes:['agnes'],
  minimax:['minimax'],
  'minimax-cn':['minimax-cn'],
  syntx:['syntx'],stx:['syntx'],
  'muse-code':['muse-code'],
};
const editModelSyntax=/^[a-z0-9][a-z0-9_-]{0,63}(?:\/[a-z0-9][a-z0-9_.:@-]{0,127}){1,3}$/i;

export function isSupportedImageEditModelId(id:string):boolean {
  if(id.length>300 || !editModelSyntax.test(id))return false;
  if(imageEditModels.includes(id))return true;
  const prefix=id.slice(0,id.indexOf('/')).toLowerCase();
  if(prefix==='openai')return false;
  if(prefix==='agnes')return id.toLowerCase()==='agnes/agnes-image-2.5-flash';
  return Object.hasOwn(imageEditProviderOwners,prefix) || id.includes('/');
}

export function isSupportedImageEditCatalogRow(id:string,raw:Record<string,unknown>):boolean {
  if(!editModelSyntax.test(id) || isTextOnlyOpenRouterImage(id,raw.input_modalities))return false;
  const prefix=id.slice(0,id.indexOf('/')).toLowerCase();
  const owner=typeof raw.owned_by==='string'?raw.owned_by.trim().toLowerCase():undefined;
  const endpoints=Array.isArray(raw.supported_endpoints)?raw.supported_endpoints:undefined;
  const declaresEdit=endpoints?.some(e=>e==='image-edits' || e==='images-edits')===true;
  if(imageEditModels.includes(id))return owner==='openai' && raw.custom!==true;
  if(prefix==='openai')return raw.custom===true && (declaresEdit || raw.type==='image');
  if(raw.custom===true)return declaresEdit || raw.type==='image' || raw.type===undefined;
  const expectedOwners=imageEditProviderOwners[prefix];
  if(!expectedOwners)return declaresEdit;
  if(owner!==undefined && !expectedOwners.includes(owner))return false;
  if(prefix==='agnes')return id.toLowerCase()==='agnes/agnes-image-2.5-flash' || declaresEdit;
  return true;
}

export const LEONARDO_IMAGE_REF_PATTERN=/^leonardo:[A-Za-z0-9._-]{1,759}$/;
export const imageChoices:Readonly<Record<string,readonly string[]>>={quality:['auto','low','medium','high'],background:['auto','opaque','transparent'],'input-fidelity':['low','high']};
export const imageEditDescriptor:Descriptor={name:'omniroute_image_edit',label:'Image edit',access:'paid',background:true,
  description:'Edit local images with a gateway-supported image edit model (OpenAI GPT Image, Codex, Antigravity, Agnes agnes/agnes-image-2.5-flash, MiniMax H3, OpenRouter e.g. openrouter/krea/k3-edit, LunaRoute, Fal, Leonardo, Adobe Firefly, Syntx, Muse Code, or custom OpenAI-compat nodes). Only built-in OpenAI GPT Image models support PNG masks. Saves one new file; local read and upload require separate approval.',
  fields:{
    model:{type:'string',description:'Exact gateway image edit model ID (e.g. openai/gpt-image-2.6-sunburst, openrouter/krea/k3-edit)',max:300},
    output:{type:'string',description:'New PNG, JPEG or WebP filename',max:255},
    images:{type:'strings',description:'Reference images in order (1–16 workspace paths, one per line); omit when using image_ref',min:1,max:16,optional:true},
    image_ref:{type:'string',description:'Leonardo opaque image reference (leonardo:…) to reuse without uploading local files; mutually exclusive with images and mask',max:768,optional:true},
    mask:{type:'string',description:'PNG alpha mask for the first reference, only for built-in OpenAI GPT Image models',max:512,optional:true},
    prompt:{type:'string',description:'Edit instructions',max:16384},
    format:{type:'string',enum:['png','jpeg','webp'],description:'Format matching the output filename',optional:true},
    compression:{type:'integer',description:'JPEG or WebP compression (0–100)',min:0,max:100,optional:true},
    quality:{type:'string',description:'Output quality',enum:imageChoices.quality,optional:true},
    size:{type:'string',description:'Size (auto or WIDTHxHEIGHT)',max:9,optional:true},
    background_mode:{type:'string',description:'Image background',enum:imageChoices.background,optional:true},
    input_fidelity:{type:'string',description:'Reference fidelity, when supported',enum:imageChoices['input-fidelity'],optional:true},
  }};

export const videoCommandLimit=16_384;
export const videoDescriptor:Descriptor={name:'omniroute_video',label:'Video generation',access:'paid',background:true,
  description:'Generate a video with a discovered model or queue an explicit Fal endpoint. Generation saves a new file. Queue returns a job receipt and never follows returned URLs.',
  fields:{
    action:{type:'string',enum:['generate','queue'],description:'Action: generate a video or queue a Fal job'},
    model:{type:'string',description:'Generate: exact video model ID',max:300,optional:true},
    output:{type:'string',description:'Generate: new .mp4 or .webm filename',max:255,optional:true},
    endpoint:{type:'string',description:'Queue: exact Fal endpoint ID',max:300,optional:true},
    input_file:{type:'string',description:'Queue: local input JSON instead of a prompt',max:512,optional:true},
    prompt:{type:'string',description:'Video prompt (required unless using a JSON file)',max:videoCommandLimit,optional:true},
    size:{type:'string',description:'Generate: WIDTHxHEIGHT if supported',max:11,optional:true},
    duration:{type:'integer',description:'Generate: duration in seconds',min:1,max:120,optional:true},
    aspect_ratio:{type:'string',description:'Generate: aspect ratio',max:11,optional:true},
    resolution:{type:'string',description:'Generate: resolution',max:8,optional:true},
    seed:{type:'integer',description:'Generate: seed',min:0,max:0xffffffff,optional:true},
    negative_prompt:{type:'string',description:'Generate: negative prompt',max:videoCommandLimit,optional:true},
  }};
