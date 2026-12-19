import type {Descriptor} from './media-form.ts';

// Only exact built-in edit routes: a bare name can resolve to a combo or an unrelated provider.
export const imageEditModels:readonly string[]=[
  'openai/gpt-image-2','openai/gpt-image-1.5','openai/gpt-image-1-mini',
  'openai/gpt-image-2.6-flare','openai/gpt-image-2.6-sunburst',
];
export const imageChoices:Readonly<Record<string,readonly string[]>>={quality:['auto','low','medium','high'],background:['auto','opaque','transparent'],'input-fidelity':['low','high']};
export const imageEditDescriptor:Descriptor={name:'omniroute_image_edit',label:'Image edit',access:'paid',background:true,
  description:'Edit local images with a supported OpenAI GPT Image model and an optional PNG mask. Saves one new file; local read and upload require separate approval.',
  fields:{
    model:{type:'string',description:'Exact OpenAI image model',enum:imageEditModels},
    output:{type:'string',description:'New PNG, JPEG or WebP filename',max:255},
    images:{type:'strings',description:'Reference images in order (1–16 workspace paths, one per line)',min:1,max:16},
    mask:{type:'string',description:'Optional PNG alpha mask for the first reference',max:512,optional:true},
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
