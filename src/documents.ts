import {compileGlob} from './catalog.ts';
import {isImageFormat,validDocument,type DocumentFormat,type ImageFormat} from './document-formats.ts';
import {asRecord} from './gateway.ts';
import type {Operation,OperationCommand} from './operations.ts';

const mib=1024*1024;
const inputLimit=16*mib;
const imageLimit=32*mib;
const timeoutMs=360_000;
const ocrUsage='Usage: /omniroute-ocr <provider/model> <input> <output.md|.txt> [--pages 0,2-5]\nUse /omniroute-ocr models to list supported models, or omit arguments to choose a model. Local PNG/JPEG, PDF, WebP and Office DOCX/PPTX/XLSX as supported by the model. --pages selects zero-based pages on Mistral PDF requests only. Saves up to 8 MiB of UTF-8 Markdown text.';
const upscaleUsage='Usage: /omniroute-upscale <provider/model> <input> <output.png|.jpg|.jpeg|.webp> [--factor N] [--creativity 0-100] [--format png|jpeg|webp] [-- <guidance prompt>]\nUse /omniroute-upscale models to list options, or omit arguments to choose a model. Local still PNG/JPEG/WebP only; saves one inline image up to 32 MiB. Firefly returns remote URLs, not inline images, and is not offered.';
const fileHelp='Input: one local file up to 16 MiB. Quote paths containing spaces. Use a new output filename in the working directory. Interactive and potentially billable; provider limits may be lower.';
const modelSyntax=/^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9][A-Za-z0-9_.:@-]*){1,3}$/;
const mime:Readonly<Record<DocumentFormat,string>>={
  png:'image/png',jpeg:'image/jpeg',webp:'image/webp',pdf:'application/pdf',
  docx:'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pptx:'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  xlsx:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};
const office=['docx','pptx','xlsx'] as const;
const common=['png','jpeg','pdf'] as const;
const many=[...common,'webp',...office] as const;
const ocrProviders:readonly {id:string;models:readonly string[];formats:readonly DocumentFormat[]}[]=[
  {id:'mistral',models:['mistral-ocr-latest','mistral-ocr-2512'],formats:many},
  {id:'azure-document-intelligence',models:['prebuilt-read'],formats:[...common,...office]},
  {id:'nutrient',models:['text','structure','understand','agentic','auto'],formats:[...common,...office]},
  {id:'unstructured',models:['balanced','best'],formats:[...common,...office]},
  {id:'llamaparse',models:['fast','cost_effective','agentic','agentic_plus'],formats:many},
  {id:'datalab',models:['lite','fast','balanced','accurate'],formats:many},
  {id:'ocr-space',models:['1','2','3'],formats:[...common,'webp']},
  {id:'vertex-deepseek-ocr',models:[],formats:['png','jpeg']},
];

interface Selection {model:string;input:string;output:string;options:Map<string,string>;prompt?:string;}
interface UpscaleModel {id:string;factors:number[];prompt:boolean;creative:boolean;required:boolean;nativeFormat:boolean;}

function allowedModel(op:Operation,id:string):boolean {
  return id.length<=160 && modelSyntax.test(id) && !op.hasSecret(id) &&
    (!op.config.include.length || op.config.include.some(pattern=>compileGlob(pattern).test(id))) &&
    !op.config.exclude.some(pattern=>compileGlob(pattern).test(id));
}

function parseArgs(args:string):Selection|undefined {
  if(args.length>8192 || /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(args))return;
  // Quoted tokens are literal, not shell fragments; the prompt after -- is verbatim.
  const tokens=/ *(?:"([^"]*)"|'([^']*)'|([^ "']+))(?= |$)/gy;
  let position=0,prompt:string|undefined;
  const fields:string[]=[];
  for(let match; (match=tokens.exec(args));){
    position=tokens.lastIndex;
    if(match[3]==='--'){
      prompt=args.slice(position).trim();
      if(!prompt || prompt.length>4096)return;
      position=args.length;
      break;
    }
    fields.push(match[1]??match[2]??match[3]);
    if(fields.length>9)return;
  }
  if(position!==args.length || fields.length<3 || fields.length%2!==1)return;
  const [model,input,output]=fields,options=new Map<string,string>();
  for(let i=3;i<fields.length;i+=2){
    const key=fields[i],value=fields[i+1];
    if(!/^--[a-z-]+$/.test(key) || options.has(key) || !value)return;
    options.set(key,value);
  }
  return {model,input,output,options,prompt};
}

function safePath(op:Operation,name:string,output:boolean):boolean {
  if(name.length>512 || op.safe(name,512)!==name)return false;
  const parts=name.split('/');
  return (!output || parts.length===1) && parts.length<=32 && parts.every(part=>part.length>0 && part.length<=220 &&
    !/^[. ]|[. ]$|[<>:"\\|?*\p{Cc}\p{Cf}]/u.test(part) && !/^(?:con|prn|aux|nul|com\d|lpt\d) *(?:\.|$)/i.test(part));
}

function fileFormat(name:string):DocumentFormat|undefined {
  const dot=name.lastIndexOf('.');
  if(dot<=name.lastIndexOf('/')+1)return;
  const suffix=name.slice(dot+1).toLowerCase();
  if(suffix==='jpg')return 'jpeg';
  if(Object.hasOwn(mime,suffix))return suffix as DocumentFormat;
}

async function chooseFiles(op:Operation,models:readonly string[],ocr:boolean,needsPrompt?:(id:string)=>boolean):Promise<Selection|undefined> {
  if(!models.length){op.notify('No supported models are available with the current omniroute settings.','warning');return;}
  const model=await op.choose(ocr?'Select an OCR model':'Select an inline upscale model',models);
  if(!model || !models.includes(model))return;
  const input=await op.input(ocr?'Input document or image (relative path)':'Input image (relative path)');
  if(input===undefined)return;
  const output=await op.input('New output filename',ocr?'extracted.md':'upscaled.png');
  if(output===undefined)return;
  const selection:Selection={model,input,output,options:new Map()};
  if(needsPrompt?.(model)){
    const prompt=await op.input('Required image guidance prompt');
    if(prompt===undefined)return;
    selection.prompt=prompt.trim();
  }
  return selection;
}

function pageList(raw:string):number[]|undefined {
  if(!raw || raw.length>1024)return;
  const pages=new Set<number>();
  for(const part of raw.split(',')){
    const entry=/^(0|[1-9]\d{0,4})(?:-(0|[1-9]\d{0,4}))?$/.exec(part);
    if(!entry)return;
    const first=Number(entry[1]),last=entry[2]===undefined?first:Number(entry[2]);
    if(last<first || last-first+1+pages.size>512)return;
    for(let page=first;page<=last;page++){
      if(pages.has(page))return;
      pages.add(page);
    }
  }
  return [...pages].sort((a,b)=>a-b);
}

function ocrText(payload:unknown,requested?:readonly number[]):{text:string;count:number}|undefined {
  const pages=asRecord(payload)?.pages;
  if(!Array.isArray(pages) || !pages.length || pages.length>2048 || requested && pages.length!==requested.length)return;
  const textByIndex=new Map<number,string>();
  let total=0;
  for(const row of pages){
    const value=asRecord(row),index=value?.index,markdown=value?.markdown;
    if(typeof index!=='number' || !Number.isSafeInteger(index) || index<0 || textByIndex.has(index) || typeof markdown!=='string' ||
      /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(markdown))return;
    total+=Buffer.byteLength(markdown)+2;
    if(total>8*mib)return;
    let end=markdown.length;
    while(end>0 && (markdown[end-1]==='\r' || markdown[end-1]==='\n'))end--;
    textByIndex.set(index,end===markdown.length?markdown:markdown.slice(0,end));
  }
  const order=requested??[...textByIndex.keys()].sort((a,b)=>a-b);
  if(order.some(index=>!textByIndex.has(index)))return;
  const text=order.map(index=>textByIndex.get(index)!).join('\n\n');
  if(/\S/.test(text))return {text:`${text}\n`,count:pages.length};
}

function inlineImage(payload:unknown,format:ImageFormat):Buffer|undefined {
  const data=asRecord(payload)?.data;
  const item=Array.isArray(data) && data.length===1?asRecord(data[0]):undefined;
  const encoded=item?.b64_json;
  if(!item || Object.hasOwn(item,'url') || typeof encoded!=='string' || !encoded.length || encoded.length%4 ||
    encoded.length>4*Math.ceil(imageLimit/3))return;
  const pad=encoded.endsWith('==')?2:encoded.endsWith('=')?1:0,end=encoded.length-pad;
  const nonBase64=/[^A-Za-z0-9+/]/.exec(encoded);
  if(encoded.length/4*3-pad>imageLimit || nonBase64 && (nonBase64.index!==end || encoded[end]!=='=') ||
    pad===2 && !'AQgw'.includes(encoded[end-1]) || pad===1 && !'AEIMQUYcgkosw048'.includes(encoded[end-1]))return;
  const bytes=Buffer.from(encoded,'base64');
  if(validDocument(bytes,format))return bytes;
}

async function upscaleModels(op:Operation):Promise<UpscaleModel[]> {
  const envelope=asRecord(await op.request('images/upscale',{maxBytes:256*1024}));
  if(envelope?.object!=='list' || !Array.isArray(envelope.data) || envelope.data.length>256){
    op.notify('The gateway did not return a valid upscale model list.','warning');return [];
  }
  const rows=new Map<string,UpscaleModel>(),seen=new Set<string>();
  for(const value of envelope.data){
    const row=asRecord(value),id=row?.id,owner=row?.owned_by;
    if(!row || typeof id!=='string' || !allowedModel(op,id) || row.object!=='model' || row.type!=='image' || row.subtype!=='upscale')continue;
    const prefix=id.slice(0,id.indexOf('/'));
    // Firefly's pinned handler only returns URLs, even when asked for b64_json.
    if(owner!=='stability-ai' && owner!=='topaz' && owner!=='syntx' || prefix!==owner && !(owner==='syntx' && prefix==='stx'))continue;
    if(seen.has(id)){rows.delete(id);continue;}
    seen.add(id);
    const factors=row.factors;
    if(!Array.isArray(factors) || !factors.length || factors.length>16 ||
      !factors.every(factor=>Number.isSafeInteger(factor) && factor>=2 && factor<=16) ||
      typeof row.supports_prompt!=='boolean' || typeof row.supports_creativity!=='boolean' || typeof row.prompt_required!=='boolean' ||
      row.prompt_required && !row.supports_prompt)continue;
    rows.set(id,{id,factors:[...new Set<number>(factors)],prompt:row.supports_prompt,creative:row.supports_creativity,
      required:row.prompt_required,nativeFormat:owner==='syntx'});
  }
  return [...rows.values()].sort((a,b)=>a.id.localeCompare(b.id));
}

async function ocr(op:Operation,raw:string):Promise<void> {
  const args=raw.trim();
  if(args==='help'){op.notify(`${ocrUsage}\n${fileHelp}`);return;}
  const models=!args || args==='models'?ocrProviders.flatMap(provider=>provider.models.map(model=>({id:`${provider.id}/${model}`,formats:provider.formats})))
    .filter(row=>allowedModel(op,row.id)):[];
  if(args==='models'){
    await op.report({title:'omniroute OCR models',headers:['Model','Local formats'],
      rows:models.map(row=>({cells:[row.id,row.formats.join(', ')]})),
      notes:['The gateway has no OCR model-list endpoint; these are supported model IDs, not proof of configured credentials. Specify a deployed vertex-deepseek-ocr model ID explicitly for PNG or JPEG.']});
    return;
  }
  const selection=args?(op.hasSecret(raw)?undefined:parseArgs(args)):await chooseFiles(op,models.map(row=>row.id),true);
  if(!selection){if(args)op.notify(ocrUsage,'warning');return;}
  const {model,input,output,options,prompt}=selection;
  if(!allowedModel(op,model) || !safePath(op,input,false) || !safePath(op,output,true) || !/\.(?:md|txt)$/i.test(output) || prompt!==undefined){
    op.notify(ocrUsage,'warning');return;
  }
  const [owner,modelId,...rest]=model.split('/');
  const provider=ocrProviders.find(row=>row.id===owner);
  const format=fileFormat(input);
  const vertex=owner==='vertex-deepseek-ocr' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(modelId) && modelId!=='deepseek-ocr-maas';
  if(!provider || rest.length || (!vertex && !provider.models.includes(modelId))){op.notify('Choose an exact OCR model from /omniroute-ocr models.','warning');return;}
  if(!format || !provider.formats.includes(format)){
    op.notify('That OCR model does not support the selected local file format.','warning');return;
  }
  const pages=options.has('--pages')?pageList(options.get('--pages')!):undefined;
  if(options.size>(options.has('--pages')?1:0) || options.has('--pages') && (!pages || owner!=='mistral' || format!=='pdf')){
    op.notify('Only Mistral PDF OCR accepts --pages: use unique zero-based indexes or ranges (up to 512 pages).','warning');return;
  }
  await op.checkOutput(output);
  const bytes=await op.read(input,inputLimit);
  if(bytes.length>inputLimit || !validDocument(bytes,format)){op.notify('The input does not match its format or is not a supported document.','warning');return;}
  const scope=pages?`${pages.length} selected pages`:'all pages';
  // Mistral page selection limits extraction, not the document bytes sent.
  if(!op.current() || !await op.confirm('Run omniroute OCR?',
    `Send the complete file ${op.safe(input,512)} (${bytes.length} bytes, ${mime[format]}) to the configured gateway for ${op.safe(model)}. `+
    `One OCR request (${scope}); provider charges may apply, including per-page charges. The cost is not quoted. Save only returned page text to ${op.safe(output,220)}.`) || !op.current())return;
  const url=`data:${mime[format]};base64,${bytes.toString('base64')}`;
  const document=isImageFormat(format)?{type:'image_url',image_url:url}:{type:'document_url',document_url:url};
  const result=await op.request('ocr',{method:'POST',timeoutMs,maxBytes:24*mib,body:{model,document,
    ...(owner==='mistral'?{include_image_base64:false,...(pages?{pages}:{})}:{})}});
  if(!op.current())return;
  const artifact=ocrText(result,pages);
  if(!artifact){op.notify('No valid inline OCR page text was returned. Nothing was saved; the request may still incur a charge.','warning');return;}
  await op.save(output,artifact.text);
  op.notify(`Saved OCR text (${artifact.count} returned page${artifact.count===1?'':'s'}) to ${op.safe(output,220)}. Review as untrusted text.`);
}

async function upscale(op:Operation,raw:string):Promise<void> {
  const args=raw.trim();
  if(args==='help'){op.notify(`${upscaleUsage}\n${fileHelp}`);return;}
  let selection=args && args!=='models' && !op.hasSecret(raw)?parseArgs(args):undefined;
  if(args && args!=='models' && (!selection || !allowedModel(op,selection.model) ||
    !safePath(op,selection.input,false) || !safePath(op,selection.output,true))){
    op.notify(upscaleUsage,'warning');return;
  }
  if(selection && /^(?:adobe-firefly|firefly)\//.test(selection.model)){
    op.notify('Firefly upscale returns a remote URL instead of an inline image. Choose a model from /omniroute-upscale models.','warning');return;
  }
  const models=await upscaleModels(op);
  if(!op.current())return;
  if(args==='models'){
    await op.report({title:'omniroute inline upscale models',headers:['Model','Factors','Creativity','Prompt','Output format'],
      rows:models.map(row=>({cells:[row.id,row.factors.map(n=>`${n}x`).join(', '),row.creative?'0–100%':'—',
        row.required?'required':row.prompt?'optional':'—',row.nativeFormat?'provider-selected':'PNG / JPEG / WebP']})),
      notes:['The gateway lists supported model IDs, not configured credentials. Firefly is omitted because its output requires fetching a remote URL.']});
    return;
  }
  if(!args)selection=await chooseFiles(op,models.map(row=>row.id),false,id=>models.some(row=>row.id===id && row.required));
  if(!selection)return;
  const {model,input,output,options,prompt}=selection;
  const provider=models.find(row=>row.id===model);
  if(!provider){op.notify('Choose an exact inline-capable model from /omniroute-upscale models.','warning');return;}
  const inputFormat=fileFormat(input),format=fileFormat(output),formatOption=options.get('--format');
  if(!safePath(op,input,false) || !safePath(op,output,true) || !inputFormat || !isImageFormat(inputFormat) || !format || !isImageFormat(format) ||
    formatOption!==undefined && (formatOption!==format || provider.nativeFormat) ||
    [...options.keys()].some(key=>key!=='--factor' && key!=='--creativity' && key!=='--format')){
    op.notify(upscaleUsage,'warning');return;
  }
  const factorOption=options.get('--factor'),creativeOption=options.get('--creativity');
  const factor=factorOption===undefined?provider.factors[0]:Number(factorOption);
  const creativity=creativeOption===undefined?undefined:Number(creativeOption);
  if(factorOption!==undefined && !/^[1-9]\d?$/.test(factorOption) || !provider.factors.includes(factor) ||
    creativeOption!==undefined && (!provider.creative || !/^(?:100|[1-9]?\d)$/.test(creativeOption)) ||
    provider.required && !prompt || prompt!==undefined && (!provider.prompt || !prompt || prompt.length>4096 ||
      /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(prompt) || op.hasSecret(prompt))){
    op.notify('Choose a supported factor, creativity percentage or guidance prompt from /omniroute-upscale models.','warning');return;
  }
  await op.checkOutput(output);
  const bytes=await op.read(input,inputLimit);
  if(bytes.length>inputLimit || !validDocument(bytes,inputFormat)){op.notify('The input is not a valid still image of the selected format.','warning');return;}
  if(!op.current() || !await op.confirm('Run omniroute image upscale?',
    `Send one complete image ${op.safe(input,512)} (${bytes.length} bytes, ${mime[inputFormat]})${prompt?' and the guidance prompt':''} to the configured gateway for ${op.safe(model)} (${factor}x). `+
    `One upscale request; provider charges may apply. The cost is not quoted. `+
    (provider.nativeFormat?`The provider chooses the output format; nothing will be saved unless it matches ${format}. `:'')+
    `Save a valid inline ${format} image to ${op.safe(output,220)}.`) || !op.current())return;
  const result=await op.request('images/upscale',{method:'POST',timeoutMs,maxBytes:4*Math.ceil(imageLimit/3)+64*1024,body:{
    model,image:`data:${mime[inputFormat]};base64,${bytes.toString('base64')}`,response_format:'b64_json',factor,
    ...(!provider.nativeFormat?{output_format:format}:{}),...(creativity!==undefined?{creativity}:{}),...(prompt?{prompt}:{}),
  }});
  if(!op.current())return;
  const image=inlineImage(result,format);
  if(!image){op.notify('No valid inline image in the selected format was returned. Nothing was saved; the request may still incur a charge.','warning');return;}
  await op.save(output,image);
  op.notify(`Saved upscaled image to ${op.safe(output,220)}.`);
}

export const documentCommands:OperationCommand[]=[
  {name:'omniroute-ocr',description:'Extract text from a local document or image',run:ocr},
  {name:'omniroute-upscale',description:'Upscale a local image and save an inline result',run:upscale},
];
