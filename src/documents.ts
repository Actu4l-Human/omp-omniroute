import {compileGlob} from './catalog.ts';
import {isImageFormat,validDocument,type DocumentFormat,type ImageFormat} from './document-formats.ts';
import {validMediaComboName,verifyStoredCombo} from './explorer.ts';
import {asRecord,GatewayError} from './gateway.ts';
import type {NativeAction,NativeField} from './native-api.ts';
import {perform,type Operation,type OperationCommand} from './operations.ts';

const mib=1024*1024;
const inputLimit=16*mib;
const imageLimit=32*mib;
const timeoutMs=360_000;
const ocrUsage='Usage: /omniroute media ocr <provider/model|combo/<name>> <input> <output.md|.txt> [--pages 0,2-5]\nUse /omniroute media ocr models to list supported models, or omit arguments to choose a model. Named OCR combos use combo/<name> or --combo <name>. Local PNG/JPEG, PDF, WebP and Office DOCX/PPTX/XLSX as supported by the model. --pages selects zero-based pages on Mistral PDF requests only. Saves up to 8 MiB of UTF-8 Markdown text.';
const upscaleUsage='Usage: /omniroute media upscale <provider/model> <input> <output.png|.jpg|.jpeg|.webp> [--factor N] [--creativity 0-100] [--format png|jpeg|webp] [-- <guidance prompt>]\nUse /omniroute media upscale models to list options, or omit arguments to choose a model. Local still PNG/JPEG/WebP only; saves one inline image up to 32 MiB. Firefly returns remote URLs, not inline images, and is not offered.';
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

interface Files {model:string;input:string;output:string;}
interface Selection extends Files {options:Map<string,string>;prompt?:string;}
interface OcrInput extends Files {pages?:readonly number[];combo?:string;}
interface UpscaleInput extends Files {factor?:number;creativity?:number;format?:string;prompt?:string;}
interface UpscaleModel {id:string;factors:number[];prompt:boolean;creative:boolean;required:boolean;nativeFormat:boolean;}

function parseComboTarget(op:Operation,model:string,combo?:string):string|undefined {
  const target=combo??model;
  const name=target.startsWith('combo/')?target.slice(6):combo;
  if(name!==undefined && validMediaComboName(op,name))return name;
}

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

function gatewayHost(op:Operation):string {
  return op.safe(new URL(op.config.baseUrl).host,300);
}

function fileFormat(name:string):DocumentFormat|undefined {
  const dot=name.lastIndexOf('.');
  if(dot<=name.lastIndexOf('/')+1)return;
  const suffix=name.slice(dot+1).toLowerCase();
  if(suffix==='jpg')return 'jpeg';
  if(Object.hasOwn(mime,suffix))return suffix as DocumentFormat;
}

async function chooseFiles(op:Operation,models:readonly string[],ocr:boolean):Promise<Files|undefined> {
  if(!models.length){op.notify('No supported models are available with the current omniroute settings.','warning');return;}
  const model=await op.choose(ocr?'Select an OCR model':'Select an inline upscale model',models);
  if(!model || !models.includes(model))return;
  const input=await op.input(ocr?'Input document or image (relative path)':'Input image (relative path)');
  if(input===undefined)return;
  const output=await op.input('New output filename',ocr?'extracted.md':'upscaled.png');
  if(output===undefined)return;
  return {model,input,output};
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
  return [...pages];
}

function validPages(pages:readonly unknown[]):pages is readonly number[] {
  if(!pages.length || pages.length>512)return false;
  const seen=new Set<number>();
  for(const page of pages){
    if(typeof page!=='number' || !Number.isSafeInteger(page) || page<0 || page>99999 || seen.has(page))return false;
    seen.add(page);
  }
  return true;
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

async function upscaleModels(op:Operation):Promise<UpscaleModel[]|undefined> {
  if(!op.current() || !await op.confirm('List upscale models?',
    `Send one authenticated GET to the configured gateway (${gatewayHost(op)}, /images/upscale) for model capabilities only. No file or prompt is sent; this is not an upscale request.`) || !op.current())return;
  const envelope=asRecord(await op.request('images/upscale',{maxBytes:256*1024}));
  if(!op.current())return;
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
  if(args){
    const normalized=args.startsWith('--combo ')?`combo/${args.slice('--combo '.length).trimStart()}`:args;
    const selection=op.hasSecret(raw)?undefined:parseArgs(normalized);
    if(!selection){op.notify(ocrUsage,'warning');return;}
    const {model,input,output,options,prompt}=selection;
    if(prompt!==undefined || options.size>(options.has('--pages')?1:0)){op.notify(ocrUsage,'warning');return;}
    const pages=options.has('--pages')?pageList(options.get('--pages')!):undefined;
    if(options.has('--pages') && !pages){op.notify('Use unique zero-based page indexes or ranges (up to 512 pages).','warning');return;}
    return runOcr(op,{model,input,output,pages});
  }
  const files=await chooseFiles(op,models.map(row=>row.id),true);
  if(files)await runOcr(op,files);
}

async function runOcr(op:Operation,{model,input,output,pages:requested,combo}:OcrInput):Promise<void> {
  if(!safePath(op,input,false) || !safePath(op,output,true) || !/\.(?:md|txt)$/i.test(output)){
    op.notify(ocrUsage,'warning');return;
  }
  const comboTarget=parseComboTarget(op,model,combo);
  if(combo!==undefined && model && model!==combo && model!==`combo/${combo}`){
    op.notify('Specify either an OCR model or a combo, not both.','warning');return;
  }
  if(!comboTarget && !allowedModel(op,model)){
    op.notify(ocrUsage,'warning');return;
  }
  const format=fileFormat(input);
  let owner:string|undefined,wireModel=model;
  if(comboTarget){
    if(!format || !many.includes(format)){
      op.notify('That local file format is not supported for OCR.','warning');return;
    }
    if(requested!==undefined && format!=='pdf'){
      op.notify('Only PDF OCR accepts selected pages.','warning');return;
    }
    wireModel=comboTarget;
  }else{
    const [parsedOwner,modelId,...rest]=model.split('/');
    owner=parsedOwner;
    const provider=ocrProviders.find(row=>row.id===owner);
    const vertex=owner==='vertex-deepseek-ocr' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(modelId) && modelId!=='deepseek-ocr-maas';
    if(!provider || rest.length || (!vertex && !provider.models.includes(modelId))){op.notify('Choose an exact OCR model from /omniroute media ocr models.','warning');return;}
    if(!format || !provider.formats.includes(format)){
      op.notify('That OCR model does not support the selected local file format.','warning');return;
    }
    if(requested!==undefined && (owner!=='mistral' || format!=='pdf')){
      op.notify('Only Mistral PDF OCR accepts selected pages.','warning');return;
    }
  }
  const storedCombo=comboTarget!==undefined && comboTarget.includes('/');
  if(storedCombo && !await verifyStoredCombo(op,comboTarget))return;
  const pages=requested===undefined?undefined:[...requested].sort((a,b)=>a-b);
  await op.checkOutput(output);
  const bytes=await op.read(input,inputLimit);
  if(bytes.length>inputLimit || !validDocument(bytes,format)){op.notify('The input does not match its format or is not a supported document.','warning');return;}
  const scope=pages?`${pages.length} selected pages`:'all pages';
  const targetLabel=comboTarget?`${storedCombo?'stored combo':'combo'} ${op.safe(comboTarget,128)}`:op.safe(model);
  // Mistral page selection limits extraction, not the document bytes sent.
  if(!op.current() || !await op.confirm('Run omniroute OCR?',
    `Send the complete file ${op.safe(input,512)} (${bytes.length} bytes, ${mime[format]}) via the gateway (${gatewayHost(op)}) to ${targetLabel}. `+
    `One OCR request (${scope}); provider charges may apply, including per-page charges. The cost is not quoted. `+
    `Publish only returned page text to ${op.safe(output,220)} in the working directory.${pages?` Zero-based page indexes: ${pages.join(', ')}.`:''}`) || !op.current())return;
  let deliver:(()=>Promise<void>)|undefined;
  await perform(op,'Document OCR',async()=>{
    if(!op.current())return;
    const url=`data:${mime[format]};base64,${bytes.toString('base64')}`;
    const document=isImageFormat(format)?{type:'image_url',image_url:url}:{type:'document_url',document_url:url};
    const startedAt=!op.fromTool && op.resultCard?performance.now():undefined;
    const result=await op.request('ocr',{method:'POST',timeoutMs,maxBytes:24*mib,body:{model:wireModel,document,
      ...(owner==='mistral'?{include_image_base64:false,...(pages?{pages}:{})}:pages?{pages}:{})}});
    if(!op.current())return;
    const artifact=ocrText(result,pages);
    if(!artifact){op.notify('No valid inline OCR page text was returned. Nothing was saved; the request may still incur a charge.','warning');return;}
    await op.save(output,artifact.text);
    if(!op.current())return;
    const summary=`Saved OCR text (${artifact.count} returned page${artifact.count===1?'':'s'})`;
    if(op.fromTool)await op.report({title:'omniroute OCR',headers:['Result'],rows:[{cells:[summary]}],
      notes:['The requested output file contains untrusted OCR text; text was not included in this result.']});
    else{
      const elapsedMs=startedAt===undefined?undefined:Math.round(performance.now()-startedAt);
      const bytes=elapsedMs===undefined?undefined:Buffer.byteLength(artifact.text);
      const complete=async()=>{
        if(!op.current())return;
        if(elapsedMs!==undefined && await op.resultCard?.({kind:'ocr',status:'completed',modelId:wireModel,path:`./${output}`,bytes,elapsedMs}))return;
        if(op.current())op.notify(`${summary} to ${op.safe(output,220)}. Review as untrusted text.`);
      };
      // A queued job must deliver before its worker settles; foreground delivery follows label cleanup.
      if(op.background)await complete();
      else deliver=complete;
    }
  },{working:'Document OCR'});
  await deliver?.();
}

async function upscale(op:Operation,raw:string):Promise<void> {
  const args=raw.trim();
  if(args==='help'){op.notify(`${upscaleUsage}\n${fileHelp}`);return;}
  if(args && args!=='models'){
    const selection=op.hasSecret(raw)?undefined:parseArgs(args);
    if(!selection || [...selection.options.keys()].some(key=>key!=='--factor' && key!=='--creativity' && key!=='--format')){
      op.notify(upscaleUsage,'warning');return;
    }
    const {model,input,output,prompt,options}=selection;
    const factor=options.get('--factor'),creativity=options.get('--creativity');
    if(factor!==undefined && !/^[1-9]\d?$/.test(factor) || creativity!==undefined && !/^(?:100|[1-9]?\d)$/.test(creativity)){
      op.notify('Use an integer upscale factor and whole-number creativity percentage.','warning');return;
    }
    return runUpscale(op,{model,input,output,prompt,format:options.get('--format'),
      factor:factor===undefined?undefined:Number(factor),creativity:creativity===undefined?undefined:Number(creativity)});
  }
  const models=await upscaleModels(op);
  if(!models)return;
  if(args==='models'){
    await op.report({title:'omniroute inline upscale models',headers:['Model','Factors','Creativity','Prompt','Output format'],
      rows:models.map(row=>({cells:[row.id,row.factors.map(n=>`${n}x`).join(', '),row.creative?'0–100%':'—',
        row.required?'required':row.prompt?'optional':'—',row.nativeFormat?'provider-selected':'PNG / JPEG / WebP']})),
      notes:['The gateway lists supported model IDs, not configured credentials. Firefly is omitted because its output requires fetching a remote URL.']});
    return;
  }
  const files=await chooseFiles(op,models.map(row=>row.id),false);
  if(!files)return;
  if(models.some(row=>row.id===files.model && row.required)){
    const prompt=await op.input('Required image guidance prompt');
    if(prompt===undefined)return;
    return runUpscale(op,{...files,prompt:prompt.trim()},models);
  }
  await runUpscale(op,files,models);
}

async function runUpscale(op:Operation,{model,input,output,factor:requested,creativity,format:formatOption,prompt}:UpscaleInput,
  loaded?:readonly UpscaleModel[]):Promise<void> {
  const inputFormat=fileFormat(input),format=fileFormat(output);
  if(!allowedModel(op,model) || !safePath(op,input,false) || !safePath(op,output,true) ||
    !inputFormat || !isImageFormat(inputFormat) || !format || !isImageFormat(format) || formatOption!==undefined && formatOption!==format){
    op.notify(upscaleUsage,'warning');return;
  }
  if(/^(?:adobe-firefly|firefly)\//.test(model)){
    op.notify('Firefly upscale returns a remote URL instead of an inline image. Choose a model from /omniroute media upscale models.','warning');return;
  }
  if(requested!==undefined && (!Number.isSafeInteger(requested) || requested<2 || requested>16) ||
    creativity!==undefined && (!Number.isSafeInteger(creativity) || creativity<0 || creativity>100) ||
    prompt!==undefined && (!prompt.trim() || prompt.length>4096 || /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(prompt) || op.hasSecret(prompt))){
    op.notify('Choose a valid factor, creativity percentage or guidance prompt.','warning');return;
  }
  const models=loaded??await upscaleModels(op);
  if(!models)return;
  const provider=models.find(row=>row.id===model);
  if(!provider){op.notify('Choose an exact inline-capable model from /omniroute media upscale models.','warning');return;}
  const factor=requested??provider.factors[0];
  if(!provider.factors.includes(factor) || creativity!==undefined && !provider.creative ||
    provider.required && !prompt || prompt!==undefined && !provider.prompt || formatOption!==undefined && provider.nativeFormat){
    op.notify('Choose a supported factor, creativity percentage or guidance prompt from /omniroute media upscale models.','warning');return;
  }
  await op.checkOutput(output);
  const bytes=await op.read(input,inputLimit);
  if(bytes.length>inputLimit || !validDocument(bytes,inputFormat)){op.notify('The input is not a valid still image of the selected format.','warning');return;}
  if(!op.current() || !await op.confirm('Run omniroute image upscale?',
    `Send one complete image ${op.safe(input,512)} (${bytes.length} bytes, ${mime[inputFormat]})${prompt?` and ${Buffer.byteLength(prompt)} bytes of guidance prompt`:''} via the gateway (${gatewayHost(op)}) to ${op.safe(model)} (${factor}x${creativity===undefined?'':`, ${creativity}% creativity`}). `+
    `One upscale request; provider charges may apply. The cost is not quoted. `+
    (provider.nativeFormat?`The provider chooses the output format; nothing will be saved unless it matches ${format}. `:'')+
    `Publish a valid inline ${format} image to ${op.safe(output,220)} in the working directory.`) || !op.current())return;
  let deliver:(()=>Promise<void>)|undefined;
  await perform(op,'Image upscale',async()=>{
    if(!op.current())return;
    const startedAt=!op.fromTool && op.resultCard?performance.now():undefined;
    const result=await op.request('images/upscale',{method:'POST',timeoutMs,maxBytes:4*Math.ceil(imageLimit/3)+64*1024,body:{
      model,image:`data:${mime[inputFormat]};base64,${bytes.toString('base64')}`,response_format:'b64_json',factor,
      ...(!provider.nativeFormat?{output_format:format}:{}),...(creativity!==undefined?{creativity}:{}),...(prompt?{prompt}:{}),
    }});
    if(!op.current())return;
    const image=inlineImage(result,format);
    if(!image){op.notify('No valid inline image in the selected format was returned. Nothing was saved; the request may still incur a charge.','warning');return;}
    await op.save(output,image);
    if(!op.current())return;
    if(op.fromTool)await op.report({title:'omniroute image upscale',headers:['Result','Format'],rows:[{cells:['Saved to requested output',format]}]});
    else{
      const elapsedMs=startedAt===undefined?undefined:Math.round(performance.now()-startedAt),bytes=image.byteLength;
      const complete=async()=>{
        if(!op.current())return;
        if(elapsedMs!==undefined && await op.resultCard?.({kind:'upscale',status:'completed',modelId:model,path:`./${output}`,bytes,elapsedMs}))return;
        if(op.current())op.notify(`Saved upscaled image to ${op.safe(output,220)}.`);
      };
      if(op.background)await complete();
      else deliver=complete;
    }
  },{working:'Image upscale'});
  await deliver?.();
}

export const documentCommands:OperationCommand[]=[
  {name:'media ocr',description:'Extract text from a local document or image',run:ocr},
  {name:'media upscale',description:'Upscale a local image and save an inline result',run:upscale},
];

const fileFields={
  model:{type:'string',description:'Exact OmniRoute provider/model ID.',max:160},
  input:{type:'string',description:'Local input path relative to the working directory.',max:512},
} satisfies Record<string,NativeField>;

function toolFiles(op:Operation,{model,input,output}:Record<string,unknown>):Files {
  if(!op.config.media)throw new GatewayError('This action requires OMNIROUTE_MEDIA=true.','config');
  if(typeof model!=='string' || typeof input!=='string' || typeof output!=='string')
    throw new GatewayError('Provide an exact model, a relative input path and a new output filename.','config');
  return {model,input,output};
}

export const documentActions:NativeAction[]=[
  {name:'omniroute_ocr',label:'Document OCR',description:'Extract text from a local document or still image. Returns only an artifact summary; saves untrusted OCR text to a new file.',
    access:'paid',background:true,fields:{...fileFields,
      model:{...fileFields.model,description:'Exact OmniRoute provider/model ID or combo/<name>.'},
      output:{type:'string',description:'New .md or .txt filename in the working directory.',max:220},
      pages:{type:'integers',description:'Unique zero-based pages to extract, only for Mistral PDF OCR.',optional:true,max:512}},
    async run(op,args){
      const {pages}=args;
      if(pages!==undefined && (!Array.isArray(pages) || !validPages(pages)))
        throw new GatewayError('Provide up to 512 unique zero-based page indexes.','config');
      await runOcr(op,{...toolFiles(op,args),pages});
    }},
  {name:'omniroute_upscale',label:'Image upscale',description:'Upscale a local still image with an inline-output model and save the result to a new file.',
    access:'paid',background:true,fields:{...fileFields,
      output:{type:'string',description:'New .png, .jpg, .jpeg or .webp filename in the working directory.',max:220},
      factor:{type:'integer',description:'Upscale factor supported by the selected model.',optional:true,min:2,max:16},
      creativity:{type:'integer',description:'Creativity percentage, on supported models only.',optional:true,min:0,max:100},
      format:{type:'string',description:'Optional format matching the output filename, on supported models only.',optional:true,enum:['png','jpeg','webp']},
      prompt:{type:'string',description:'Explicit guidance prompt, on supported models only.',optional:true,max:4096}},
    async run(op,args){
      const {factor,creativity,format,prompt}=args;
      if(factor!==undefined && typeof factor!=='number' || creativity!==undefined && typeof creativity!=='number' ||
        format!==undefined && typeof format!=='string' || prompt!==undefined && typeof prompt!=='string')
        throw new GatewayError('Use integer upscale options and literal format or guidance text.','config');
      await runUpscale(op,{...toolFiles(op,args),factor,creativity,format,prompt});
    }},
];
