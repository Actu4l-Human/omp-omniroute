import {PROVIDER,positiveInt} from './catalog.ts';
import {validDocument,type ImageFormat} from './document-formats.ts';
import {asRecord,GatewayError,SpecialtyPermissionError} from './gateway.ts';
import type {NativeAction,NativeField} from './native-api.ts';
import {comboOption,containsSecret,gatewayHost,invalidInput,providerOption,publicUrl,textArgs,textBytes} from './online-input.ts';
import type {Operation,OperationCommand,OperationReport} from './operations.ts';
import {countLocalText,preflightContext,preflightTarget,showPreflight} from './preflight.ts';
import {contextFitter} from './model-windows.ts';
import {credentialText,nonTextControls,stripDisplayControls} from './redaction.ts';

const pageBytes=1024*1024;
const maxMapLinks=1000;
const mapPreview=50;
const minChunk=100,maxChunk=10000,defaultChunk=1000,maxChunks=5000,chunkRows=50;
const modelId=/^[a-z0-9][a-z0-9_.:@/-]{0,299}$/i;
const defaultModeration='omni-moderation-latest';
const defaultClassification='jina-embeddings-v5-text-small';
// Upstream category names are data; display only the known OpenAI, Mistral, and FlexAI Llama Guard taxonomies.
const moderationCategories:Record<string,true>={
  harassment:true,'harassment/threatening':true,hate:true,'hate/threatening':true,illicit:true,'illicit/violent':true,
  'self-harm':true,'self-harm/instructions':true,'self-harm/intent':true,sexual:true,'sexual/minors':true,violence:true,'violence/graphic':true,
  hate_and_discrimination:true,violence_and_threats:true,dangerous_and_criminal_content:true,dangerous:true,criminal:true,
  selfharm:true,health:true,financial:true,law:true,pii:true,jailbreaking:true,
  S1:true,S2:true,S3:true,S4:true,S5:true,S6:true,S7:true,S8:true,S9:true,S10:true,S11:true,S12:true,S13:true,S14:true,
};

const invalidResponse=(message:string)=>new GatewayError(message,'invalid-shape');

function requireOnline(op:Operation):void {
  if(!op.config.onlineTools)throw invalidInput('This command requires OMNIROUTE_ONLINE_TOOLS=true.');
}

// Counts already require a visible preflight ID. Only remote calls need the narrower wire grammar.
export function acceptsTextModel(id:string,remote:boolean):boolean {
  return (!remote || modelId.test(id)) && !credentialText.test(id);
}

function checkModel(op:Operation,value:string,remote=true):string {
  if(!acceptsTextModel(value,remote)||op.hasSecret(value))throw invalidInput('Use a valid, credential-free model ID.');
  return value;
}

function optionRange(value:string|undefined,label:string,fallback:number,min:number,max:number):number {
  if(value===undefined)return fallback;
  const n=Number(value);
  if(!/^\d+$/.test(value)||!Number.isSafeInteger(n)||n<min||n>max)throw invalidInput(`${label} must be an integer from ${min} to ${max}.`);
  return n;
}

async function promptText(op:Operation,value:string):Promise<string|undefined> {
  return value||await op.input('Text to send (do not include credentials)')||undefined;
}

function validateText(op:Operation,text:string):void {
  if(!text.trim()||Buffer.byteLength(text)>textBytes)throw invalidInput('Provide non-empty explicit text (at most 64 KiB).');
  if(text.replace(nonTextControls,'')!==text||containsSecret(op,text))throw invalidInput('Use text without control codes or credentials.');
}

async function output(op:Operation,name:string|undefined,extension:RegExp):Promise<void> {
  if(name===undefined)return;
  if(name.length>220||!extension.test(name)||containsSecret(op,name))throw invalidInput('Use a credential-free output filename with the expected extension.');
  if(/^(?:agents|claude|gemini|system|skill)\.md$/i.test(name))throw invalidInput('Do not save upstream content as an agent instruction file.');
  await op.checkOutput(name);
}

function publication(op:Operation,name:string|undefined,description:string):string {
  return name===undefined?' No output file will be written.':` Publish ${description} to ${op.safe(name,220)} in the working directory.`;
}

function post(op:Operation,path:string,body:unknown,maxBytes=128*1024):Promise<unknown> {
  return op.request(path,{method:'POST',body,maxBytes});
}

async function show(op:Operation,report:OperationReport,name?:string,data?:string|Uint8Array):Promise<void> {
  if(!op.current())return;
  if(name!==undefined && data!==undefined){
    await op.save(name,data);
    if(!op.current())return;
    (report.notes??=[]).push(op.fromTool?'Saved the requested output file.':`Saved ${op.safe(name,220)}.`);
  }
  await op.report(report);
}

const localContext:OperationCommand={
  name:'context local',description:'Estimate context and next input price locally: [model]',async run(op,args){
    await showPreflight(op,args);
  },
};

const tokens:OperationCommand={
  name:'context count',literalText:true,description:'Count supplied text in OMP locally; gateway or messages requires confirmation',
  complete:prefix=>['gateway','messages','--model','--reserve','--out'].filter(value=>value.startsWith(prefix)),
  async run(op,args){
    const usage='Usage: /omniroute context count [gateway|messages] [--model ID] [--reserve N] [--out result.json] [-- text]';
    const trimmed=args.trimStart(),mode=/^(gateway|messages)(?=\s|$)/.exec(trimmed)?.[1];
    if(mode==='messages')requireOnline(op);
    const rest=mode?trimmed.slice(mode.length).trimStart():trimmed;
    if(rest && !rest.startsWith('--'))throw invalidInput(usage);
    const {values,text}=textArgs(rest,['--model','--reserve','--out'],usage);
    const active=op.ctx.models.current();
    const id=values.get('--model')??(active?.provider===PROVIDER?active.id:undefined)??
      (await op.input('omniroute chat model ID (from the model catalog)'))?.trim();
    if(!id)return;
    const target=preflightTarget(op,id),{exact:model,mapped}=target;
    checkModel(op,model,mode!==undefined);
    const fit=await contextFitter(op.ctx,op.profileDir);
    if(!target.current())return;
    const {host,limits,exactActive}=preflightContext(op,target,fit);
    const tokenizer=host?.tokenizer??mapped?.tokenizer;
    const current=()=>{
      if(!target.current())return false;
      if(exactActive)return true;
      const next=preflightContext(op,target,fit);
      return !!host===!!next.host && (next.host?.tokenizer??mapped?.tokenizer)===tokenizer &&
        next.limits.window===limits.window && next.limits.usableInput===limits.usableInput && next.limits.outputCap===limits.outputCap;
    };
    const ceiling=limits.usableInput??(!host && limits.verifiedContext?limits.mappedWindow:undefined);
    const total=positiveInt(target.meta.appliedOverrides?.context_length)??limits.declaredContext;
    const reserve=optionRange(values.get('--reserve'),'Output reserve',limits.outputCap??0,0,Number.MAX_SAFE_INTEGER);
    const input=mode?await promptText(op,text):text || await op.input('Text to count locally in OMP (not sent to the gateway)');
    if(input===undefined || !op.current())return;
    validateText(op,input);
    const name=values.get('--out');
    await output(op,name,/\.json$/i);
    if(!current())return;
    const notes=[`Output reserve: ${reserve} tokens. Negative headroom means the limit would be exceeded. Only the supplied text was counted.`];
    if(limits.outputCap!==undefined && reserve>limits.outputCap)notes.push('Requested reserve exceeds the configured output cap.');
    let count:number,source:string;
    if(!mode){
      const local=await countLocalText(input,tokenizer);
      if(!current())return;
      count=local.tokens;source='OMP estimate';
      notes.push(`Local tokenizer: ${local.tokenizer??'OMP default (o200k)'}. No text sent. Provider tokenization and message overhead can differ.`);
      if(name && !await op.confirm('Save the local token estimate?',`Write only the count, model and limits to ${op.safe(name,220)}. No input text or gateway request.`))return;
    }else{
      const messages=mode==='messages';
      const description=messages?'The gateway may forward this text to the model provider, which may log or charge for it.':
        'The text leaves OMP for a gateway-local estimate; it is not sent to the model provider by this endpoint.';
      if(!await op.confirm('Count input tokens?',`Send only ${Buffer.byteLength(input)} bytes of explicitly supplied text to the gateway (${gatewayHost(op)}) for ${op.safe(model,300)} (1 request). ${description} No session content or tools are included.${publication(op,name,'the token-count summary')}`)||!current())return;
      const path=messages?'messages/count_tokens':'responses/input_tokens';
      const body=messages?{model,messages:[{role:'user',content:input}]}:{model,input};
      const payload=asRecord(await op.request(path,{method:'POST',body,maxBytes:128*1024},current));
      if(!current())return;
      const value=payload?.input_tokens;
      if(typeof value!=='number'||!Number.isSafeInteger(value)||value<0||payload?.error)throw invalidResponse('The gateway returned an invalid token count.');
      count=value;
      source=!messages||payload?.source==='local'?'Gateway estimate':payload?.source==='provider'?'Provider count':'Gateway count';
    }
    if(!current())return;
    if(ceiling===undefined)notes.push('Input headroom is unknown without a verified window.');
    else if(reserve && total===undefined)notes.push('The gateway did not report a total context length for the output reserve.');
    const headroom=ceiling===undefined?null:ceiling-count;
    const afterReserve=reserve===0?headroom:ceiling===undefined || total===undefined?null:Math.min(ceiling,total-reserve)-count;
    await show(op,{title:'omniroute token preflight',headers:['Model','Source','Input tokens','Input headroom','After output reserve'],
      rows:[{cells:[op.safe(model),source,String(count),String(headroom??'—'),String(afterReserve??'—')]}],notes},name,
    name===undefined?undefined:JSON.stringify({model,source,inputTokens:count,reserve,inputHeadroom:headroom,afterReserve},null,2)+'\n');
  },
};

type FetchFormat='markdown'|'html'|'links'|'screenshot';
type FetchDepth=0|1|2;
interface FetchOptions {provider?:string;model?:string;format:FetchFormat;depth:FetchDepth;waitForSelector?:string;}

const screenshotBytes=16*pageBytes;
const screenshotPrefix=/^data:image\/(png|jpe?g|webp);base64,/i;

function supportsFetchFormat(provider:string|undefined,format:FetchFormat):boolean {
  if(format==='markdown')return true;
  switch(provider){
    case 'deepseek-search':case 'epochal-search':case 'context7':case 'parallel-search':case 'keenable-search':case 'aimlapi':case 'anysearch-search':return false;
    case 'tinyfish':case 'olostep-search':case 'olostep':return format==='html';
    default:return true;
  }
}
function unsupportedFetchFormatMessage(provider:string|undefined):string {
  if(provider==='deepseek-search')return 'DeepSeek Fetch only supports Markdown format.';
  if(provider==='epochal-search')return 'Epochal Fetch only supports Markdown format.';
  return 'The selected web-fetch provider does not support the requested format.';
}

function selectorOption(op:Operation,value:string|undefined):string|undefined {
  if(value===undefined)return;
  const trimmed=value.trim();
  if(!trimmed||trimmed.length>256||trimmed.replace(nonTextControls,'')!==trimmed||containsSecret(op,trimmed)||op.safe(trimmed,256)!==trimmed)
    throw invalidInput('Use a credential-free CSS selector of 1–256 characters without control codes.');
  return trimmed;
}

function screenshotFormat(name:string|undefined):ImageFormat|undefined {
  if(!name)return;
  const ext=name.match(/\.(png|jpe?g|webp)$/i)?.[1]?.toLowerCase();
  return ext==='jpg'?'jpeg':ext as ImageFormat|undefined;
}

function decodeScreenshotString(raw:string,expected?:ImageFormat):{bytes:Buffer;format:ImageFormat}|undefined {
  if(!raw)return;
  const prefix=screenshotPrefix.exec(raw);
  const declared=prefix?prefix[1].toLowerCase()==='jpg'?'jpeg':prefix[1].toLowerCase() as ImageFormat:undefined;
  const encoded=prefix?raw.slice(prefix[0].length):raw;
  if(!encoded.length||encoded.length%4||encoded.length>4*Math.ceil(screenshotBytes/3)||/[^A-Za-z0-9+/=]/.test(encoded))return;
  const bytes=Buffer.from(encoded,'base64');
  if(!bytes.length||bytes.length>screenshotBytes)return;
  const candidates:readonly ImageFormat[]=expected?[expected]:declared?[declared]:['png','jpeg','webp'];
  for(const format of candidates){
    if(declared && declared!==format)continue;
    if(validDocument(bytes,format))return {bytes,format};
  }
}

function decodeScreenshot(data:Record<string,unknown>,expected?:ImageFormat):{bytes:Buffer;format:ImageFormat}|undefined {
  for(const field of [data.screenshot_url,data.screenshot,data.content]){
    if(typeof field!=='string'||!field)continue;
    const decoded=decodeScreenshotString(field,expected);
    if(decoded)return decoded;
  }
}

async function webPage(op:Operation,args:string,map:boolean):Promise<void> {
  requireOnline(op);
  const usage=map?'Usage: /omniroute online map URL [--limit N] [--out links.txt]':
    'Usage: /omniroute online fetch URL [--provider <id> | --model <combo>] [--format markdown|html|links|screenshot] [--depth 0|1|2] [--wait-for-selector <css>] [--out <name>]';
  const input=args.trim();
  const split=input.search(/\s/);
  const first=(split===-1?input:input.slice(0,split));
  const {values,text}=textArgs(first.startsWith('--')?input:split===-1?'':input.slice(split),
    map?['--limit','--out']:['--provider','--model','--format','--depth','--wait-for-selector','--out'],usage);
  if(text)throw invalidInput(usage);
  let fetchOptions:FetchOptions|undefined;
  if(!map){
    const provider=providerOption(op,values.get('--provider')),model=comboOption(op,values.get('--model'));
    if(provider!==undefined && model!==undefined)throw invalidInput('Specify either --provider or --model (combo), not both.');
    const format=values.get('--format')??'markdown';
    if(format!=='markdown'&&format!=='html'&&format!=='links'&&format!=='screenshot')throw invalidInput(usage);
    if(model===undefined && !supportsFetchFormat(provider,format))throw invalidInput(unsupportedFetchFormatMessage(provider));
    const depth=optionRange(values.get('--depth'),'Fetch depth',0,0,2) as FetchDepth;
    if(model===undefined && (provider==='contextdev-search' || provider==='contextdev') && depth>0)throw invalidInput('Context.dev Fetch only supports depth 0.');
    const waitForSelector=selectorOption(op,values.get('--wait-for-selector'));
    fetchOptions={provider,model,format,depth,waitForSelector};
  }
  const target=first&&!first.startsWith('--')?first:(await op.input('Public HTTP(S) URL (no credentials)'))?.trim();
  if(!target)return;
  const limit=map?optionRange(values.get('--limit'),'Map limit',100,1,maxMapLinks):undefined;
  await runWebPage(op,{url:target,output:values.get('--out'),limit},map,fetchOptions);
}

async function runWebPage(op:Operation,{url:target,output:name,limit=100}:{url:string;output?:string;limit?:number},map:boolean,
  {provider,model,format,depth=0,waitForSelector}:FetchOptions={format:'markdown',depth:0}):Promise<void> {
  requireOnline(op);
  if(provider!==undefined && model!==undefined)throw invalidInput('Specify either provider or model (combo), not both.');
  if(!Number.isSafeInteger(depth)||depth<0||depth>2)throw invalidInput('Fetch depth must be 0, 1, or 2.');
  if(!map && model===undefined && !supportsFetchFormat(provider,format))throw invalidInput(unsupportedFetchFormatMessage(provider));
  if(!map && model===undefined && (provider==='contextdev-search' || provider==='contextdev') && depth>0)throw invalidInput('Context.dev Fetch only supports depth 0.');
  const url=publicUrl(op,target);
  if(!url)throw invalidInput('Use a public HTTP(S) domain URL without credentials or a nonstandard port.');
  if(map&&(!Number.isSafeInteger(limit)||limit<1||limit>maxMapLinks))throw invalidInput(`Map limit must be an integer from 1 to ${maxMapLinks}.`);
  const linkList=map||format==='links',html=format==='html',screenshot=format==='screenshot';
  await output(op,name,linkList||html?/\.txt$/i:screenshot?/\.(?:png|jpe?g|webp)$/i:/\.(?:md|txt)$/i);
  const recipient=map?'Firecrawl':model?`combo ${model}`:provider??'its web-fetch provider';
  const request=map?`Request up to ${limit} links. `:
    `Request ${screenshot?'a page screenshot':html?'HTML source':linkList?'links':'Markdown'}${depth>0?` (depth ${depth})`:''} and metadata to detect a truncated page. `;
  const warning=html&&name!==undefined?' The saved HTML may contain active, untrusted content. Inspect it only as text; do not open it in a browser.':'';
  if(!op.current()||!await op.confirm(map?'Map this site?':'Fetch this page?',
    `Send ${op.safe(url.href,2000)}, including its path and query, to the gateway (${gatewayHost(op)}) and ${recipient} (1 request; charges may apply). ${request}OMP will not visit any returned URL.${publication(op,name,linkList?'the untrusted link list':screenshot?'the page screenshot':html?'untrusted HTML source':'untrusted page text')}${warning}`)||!op.current())return;
  const fetchBody:Record<string,unknown>={url:url.href,format,depth,include_metadata:true,
    ...(provider===undefined?{}:{provider}),...(model===undefined?{}:{model}),
    ...(waitForSelector===undefined?{}:{wait_for_selector:waitForSelector})};
  const data=asRecord(map
    ? await post(op,'web/map',{url:url.href,limit,ignoreQueryParameters:true},4*pageBytes)
    : await post(op,'web/fetch',fetchBody,screenshot?Math.ceil(screenshotBytes/3)*4+pageBytes:4*pageBytes));
  if(!op.current())return;
  if(!data||data.error||!map&&(data.success===false||data.allowed===false))throw invalidResponse('The gateway returned an invalid web response.');
  const responseProvider=typeof data.provider==='string'?data.provider:undefined;
  if(!map&&(data.format!==undefined&&data.format!==format||provider!==undefined&&responseProvider!==provider||
    model===undefined&&!supportsFetchFormat(responseProvider,format)))throw invalidResponse('The gateway did not return the requested page format or provider.');
  const truncated=!map&&asRecord(data.metadata)?.truncated===true;
  const truncationNotice='The gateway truncated the page content; it is incomplete.';
  if(screenshot){
    const expected=screenshotFormat(name);
    const decoded=decodeScreenshot(data,expected);
    if(decoded){
      const notes=['Screenshot bytes are not displayed inline.'];
      if(truncated)notes.push(truncationNotice);
      await show(op,{title:'omniroute page screenshot',headers:['Format','Bytes'],rows:[{cells:[decoded.format,String(decoded.bytes.byteLength)]}],notes},
        name,name!==undefined?decoded.bytes:undefined);
      return;
    }
    if(expected){
      const alternate=decodeScreenshot(data);
      if(alternate)throw invalidResponse(`The gateway returned a ${alternate.format.toUpperCase()} screenshot, which does not match --out (${expected.toUpperCase()}). Choose a matching filename extension.`);
    }
    const remoteUrl=typeof data.screenshot_url==='string'?publicUrl(op,data.screenshot_url):undefined;
    if(remoteUrl){
      const notes=[op.fromTool
        ?'The gateway returned a remote screenshot URL instead of inline image bytes. OMP did not visit or download the URL and withheld it from tool output.'
        :'The gateway returned a remote screenshot URL instead of inline image bytes. OMP did not visit or download this URL.'];
      if(name!==undefined)notes.push('No inline screenshot bytes to write; no file was saved.');
      if(truncated)notes.push(truncationNotice);
      await show(op,op.fromTool
        ?{title:'omniroute page screenshot',headers:['Format','Delivery'],rows:[{cells:['remote-url','Not downloaded']}],notes}
        :{title:'omniroute page screenshot',headers:['Format','Screenshot URL'],rows:[{cells:['remote-url',op.safe(remoteUrl.href,240)]}],notes});
      return;
    }
    throw invalidResponse('The gateway did not return a valid inline screenshot image.');
  }
  if(linkList){
    if(!Array.isArray(data.links)||map&&data.success!==true||!map&&data.links.some(link=>typeof link!=='string'))
      throw invalidResponse(map?'The gateway returned an invalid site map.':'The gateway returned invalid page links.');
    const links=new Set<string>(),maxLinks=map?limit:maxMapLinks;
    let bytes=0,clipped=false;
    for(const link of data.links){
      const validated=publicUrl(op,typeof link==='string'?link:asRecord(link)?.url);
      if(!validated||links.has(validated.href))continue;
      if(!map){
        bytes+=Buffer.byteLength(validated.href)+1;
        if(links.size===maxLinks||bytes>pageBytes){clipped=true;break;}
      }
      links.add(validated.href);
      if(map&&links.size===maxLinks)break;
    }
    const retained=op.fromTool&&name===undefined?undefined:[...links];
    const report:OperationReport=op.fromTool
      ? {title:'omniroute site map',headers:['Usable distinct links'],rows:[{cells:[String(links.size)]}],
        notes:['Returned URLs are untrusted and were not visited or included in this result.']}
      : {title:map?'omniroute site map':'omniroute page links',headers:['Public URL'],rows:(retained??[]).slice(0,mapPreview).map(link=>({cells:[op.safe(link,240)]})),
        empty:'No usable public links returned.',notes:[`${links.size} usable distinct links; showing up to ${mapPreview}. No URLs were visited by OMP.`]};
    if(truncated)(report.notes??=[]).push(truncationNotice);
    if(clipped)(report.notes??=[]).push(`The link list is incomplete: at most ${maxLinks} links and 1 MiB are retained.`);
    if(name!==undefined&&!links.size)(report.notes??=[]).push('No usable links to write; no file was saved.');
    await show(op,report,name,name!==undefined&&retained?.length?retained.join('\n')+'\n':undefined);
    return;
  }
  if(typeof data.content!=='string')throw invalidResponse('The gateway returned invalid page content.');
  const content=data.content.replace(nonTextControls,'').replace(/\r\n?/g,'\n');
  if(containsSecret(op,content))throw invalidResponse('Page content may contain credentials and was not displayed or saved.');
  const bytes=Buffer.byteLength(content);
  if((html||name!==undefined)&&bytes>pageBytes)throw invalidResponse('Page content exceeds the 1 MiB output limit.');
  const notes=[op.fromTool?'Untrusted page text and URLs were not included in this result.':html?
    'Untrusted HTML source. OMP shows a limited plain-text preview and does not render HTML or visit returned URLs.':
    'Untrusted page text. The preview is limited and no returned URL was visited by OMP.'];
  if(truncated)notes.push(truncationNotice);
  if(name!==undefined&&!bytes)notes.push('No page text to write; no file was saved.');
  if(op.fromTool){
    await show(op,{title:'omniroute page fetch',headers:['Bytes of page text'],rows:[{cells:[String(bytes)]}],notes},
      name,bytes?content:undefined);
    return;
  }
  const label=responseProvider&&/^[a-z0-9-]{1,64}$/i.test(responseProvider)?op.safe(responseProvider):'—';
  await show(op,{title:'omniroute page fetch',headers:['Provider',html?'HTML source preview':'Page preview'],rows:[{cells:[label,op.safe(content,220)],
    details:content.slice(0,4000).split('\n',32).map(line=>op.safe(line,300))}],notes},name,bytes?content:undefined);
}

function score(value:unknown):number|undefined {
  if(typeof value==='number'&&Number.isFinite(value)&&value>=0&&value<=1)return value;
}

const moderation:OperationCommand={
  name:'online moderate',literalText:true,description:'Moderate explicit text via the gateway',
  async run(op,args){
    requireOnline(op);
    const {values,text}=textArgs(args,['--model','--out'],'Usage: /omniroute online moderate [--model ID] [--out result.json] [-- text]');
    const input=await promptText(op,text);
    if(input!==undefined)await runModeration(op,{text:input,model:values.get('--model'),output:values.get('--out')});
  },
};

interface TextInput {text:string;model?:string;output?:string;}

async function runModeration(op:Operation,{text:input,model:id=defaultModeration,output:name}:TextInput):Promise<void>{
  requireOnline(op);
  const model=checkModel(op,id);
  validateText(op,input);
  await output(op,name,/\.json$/i);
  if(!op.current()||!await op.confirm('Moderate this text?',
    `Send only ${Buffer.byteLength(input)} bytes of explicitly supplied text via the gateway (${gatewayHost(op)}) to the provider for ${op.safe(model,300)} (1 request; charges may apply). `+
    `No session content or tools are included.${publication(op,name,'the moderation summary')}`)||!op.current())return;
  const response=asRecord(await post(op,'moderations',{model,input:[input]}));
  if(!op.current())return;
  const result=Array.isArray(response?.results)&&response.results.length===1?asRecord(response.results[0]):undefined;
  if(!result||response?.error)throw invalidResponse('The gateway returned an invalid moderation result.');
  const categories=asRecord(result.categories),scores=asRecord(result.category_scores);
  const summary:Record<string,{flagged:boolean;score?:number}>=Object.create(null);
  const rows:OperationReport['rows']=[];
  let anyFlagged=false,hasCategories=false;
  if(categories)for(const category in categories){
    if(!Object.hasOwn(categories,category))continue;
    const flagged=categories[category];
    if(typeof flagged!=='boolean')continue;
    if(!Object.hasOwn(moderationCategories,category)||containsSecret(op,category))continue;
    hasCategories=true;
    anyFlagged||=flagged;
    const confidence=score(scores?.[category]);
    summary[category]={flagged,...(confidence===undefined?{}:{score:confidence})};
    rows.push({cells:[op.safe(category),flagged?'Yes':'No',String(confidence??'—')]});
  }
  if(typeof result.flagged!=='boolean'&&!hasCategories)throw invalidResponse('The gateway returned an invalid moderation result.');
  // Mistral returns category flags but not OpenAI's aggregate flag.
  const flagged=typeof result.flagged==='boolean'?result.flagged:anyFlagged;
  await show(op,{title:'omniroute moderation',headers:['Category','Flagged','Score'],rows,empty:'No validated category breakdown.',
    notes:[`Flagged overall: ${flagged?'Yes':'No'}. Provider scores are not policy decisions.`]},
  name,name===undefined?undefined:JSON.stringify({flagged,categories:summary},null,2)+'\n');
}

const classification:OperationCommand={
  name:'online classify',literalText:true,description:'Classify explicit text against user-supplied labels via Jina',async run(op,args){
    requireOnline(op);
    const {values,text}=textArgs(args,['--model','--labels','--out'],'Usage: /omniroute online classify --labels A,B [--model ID] [--out result.json] [-- text]');
    const labelText=values.get('--labels')??await op.input('Comma-separated labels (at least two)');
    if(labelText===undefined)return;
    if(labelText.length>2000)throw invalidInput('Use 2–20 distinct, short labels without credentials.');
    const input=await promptText(op,text);
    if(input!==undefined)await runClassification(op,{text:input,labels:labelText.split(','),model:values.get('--model'),output:values.get('--out')});
  },
};

async function runClassification(op:Operation,{text:input,labels:provided,model:id=defaultClassification,output:name}:TextInput & {labels:readonly string[]}):Promise<void>{
  requireOnline(op);
  const model=checkModel(op,id);
  validateText(op,input);
  if(provided.length<2||provided.length>20)throw invalidInput('Use 2–20 distinct, short labels without credentials.');
  const labels=provided.map(label=>label.trim());
  const eligible=new Set(labels);
  if(eligible.size!==labels.length||labels.some(label=>!label||label.length>80||
    /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(label)||containsSecret(op,label)))throw invalidInput('Use 2–20 distinct, short labels without credentials.');
  await output(op,name,/\.json$/i);
  const labelBytes=labels.reduce((total,label)=>total+Buffer.byteLength(label),0);
  if(!op.current()||!await op.confirm('Classify this text?',
    `Send only ${Buffer.byteLength(input)} bytes of explicitly supplied text and ${labels.length} supplied labels (${labelBytes} bytes) via the gateway (${gatewayHost(op)}) to Jina for ${op.safe(model,300)} (1 request; charges may apply). `+
    `No session content or tools are included.${publication(op,name,'the classification summary')}`)||!op.current())return;
  const response=asRecord(await post(op,'classify',{model,input:[input],labels}));
  if(!op.current())return;
  const result=Array.isArray(response?.data)&&response.data.length===1?asRecord(response.data[0]):undefined;
  if(!result||response?.error)throw invalidResponse('The gateway returned an invalid classification result.');
  const predictions=new Map<string,number|undefined>();
  function collect(label:unknown,confidence:unknown):void {
    if(typeof label!=='string'||!eligible.has(label))return;
    const n=score(confidence);
    if(n!==undefined||!predictions.has(label))predictions.set(label,n);
  }
  collect(result.prediction??result.label,result.score);
  if(Array.isArray(result.predictions))for(const item of result.predictions){
    const prediction=asRecord(item);
    collect(prediction?.label,prediction?.score);
  }
  if(!predictions.size)throw invalidResponse('The gateway did not return a prediction for any supplied label.');
  const ranked=[...predictions].sort((a,b)=>(b[1]??-1)-(a[1]??-1));
  await show(op,{title:'omniroute classification',headers:['Label','Score'],rows:ranked.map(([label,n])=>({cells:[op.safe(label),String(n??'—')]}))},
  name,name===undefined?undefined:JSON.stringify(ranked.map(([label,n])=>({label,score:n??null})),null,2)+'\n');
}

const segmentation:OperationCommand={
  name:'online segment',literalText:true,description:'Count tokens or split explicit text into chunks via Jina segmenter',async run(op,args){
    requireOnline(op);
    const usage='Usage: /omniroute online segment [--length 100-10000] [--out result.json] [-- text]';
    const {values,text}=textArgs(args,['--length','--out'],usage);
    const length=values.has('--length')?optionRange(values.get('--length'),'--length',defaultChunk,minChunk,maxChunk):undefined;
    const input=await promptText(op,text);
    if(input!==undefined)await runSegmentation(op,{text:input,returnChunks:length!==undefined,maxChunkLength:length,output:values.get('--out')});
  },
};

interface SegmentInput {text:string;returnChunks:boolean;maxChunkLength?:number;output?:string;}

function segmentError(error:unknown):unknown {
  if(!(error instanceof GatewayError)||error.status===undefined||error.policyCode)return error;
  if(error.status===400)return new GatewayError('omniroute segmentation was rejected (HTTP 400): the gateway refused this body, possibly its prompt-injection guard, or Jina credentials are missing. Nothing was segmented.','http',400);
  if(error.status===401)return new SpecialtyPermissionError(401,'model');
  if(error.status===403)return new GatewayError('omniroute segmentation refused (HTTP 403): check access to the Jina segmenter route (endpoint category, model allow-list or connection scope).','http',403);
  if(error.status===429)return new GatewayError('omniroute segmentation was rate limited or over budget (HTTP 429). Try again later.','http',429);
  return error;
}

async function runSegmentation(op:Operation,{text:input,returnChunks,maxChunkLength,output:name}:SegmentInput):Promise<void>{
  requireOnline(op);
  if(!returnChunks&&maxChunkLength!==undefined)throw invalidInput('max_chunk_length requires return_chunks.');
  if(maxChunkLength!==undefined&&(!Number.isSafeInteger(maxChunkLength)||maxChunkLength<minChunk||maxChunkLength>maxChunk))throw invalidInput(`Chunk length must be an integer from ${minChunk} to ${maxChunk}.`);
  validateText(op,input);
  await output(op,name,/\.json$/i);
  const length=returnChunks?(maxChunkLength??defaultChunk):undefined;
  if(!op.current()||!await op.confirm('Segment this text?',
    `Send only ${Buffer.byteLength(input)} bytes of explicitly supplied text via the gateway (${gatewayHost(op)}) to Jina's segmenter ${returnChunks?`to split it into chunks of at most ${length} characters`:'to count its tokens'} (1 request; charges may apply). `+
    `No session content or tools are included.${publication(op,name,'the segmentation result, including chunk text')}`)||!op.current())return;
  let response:Record<string,unknown>|undefined;
  try{response=asRecord(await post(op,'segment',{content:input,...(returnChunks?{return_chunks:true,max_chunk_length:length}:{})},256*1024));}
  catch(error){throw segmentError(error);}
  if(!op.current())return;
  if(!response||Object.hasOwn(response,'error'))throw invalidResponse('The gateway returned an invalid segmentation result.');
  const count=response.num_tokens;
  const tokens=typeof count==='number'&&Number.isSafeInteger(count)&&count>=0?count:undefined;
  let chunks:string[]|undefined;
  if(returnChunks){
    const raw=response.chunks;
    if(!Array.isArray(raw)||raw.length>maxChunks||!raw.every(c=>typeof c==='string'))throw invalidResponse('The gateway did not return text chunks.');
    if(raw.reduce((n,c)=>n+c.length,0)>input.length*2+1024)throw invalidResponse('The gateway returned an implausible chunk set.');
    chunks=raw;
  }
  if(tokens===undefined&&!chunks)throw invalidResponse('The gateway returned no token count or chunks.');

  // A tokenizer label is untrusted metadata, not a place to echo text.
  const label=typeof response.tokenizer==='string'?op.safe(stripDisplayControls(response.tokenizer),60).trim():'';
  const echoesLabel=(text:string)=>{
    const candidate=stripDisplayControls(text).trim();
    return !!candidate&&(candidate.includes(label)||label.includes(candidate));
  };
  const tokenizer=label&&!containsSecret(op,label)&&!echoesLabel(input)&&!chunks?.some(echoesLabel)?label:undefined;
  const rows=[...(tokens!==undefined?[{cells:['Tokens',String(tokens)]}]:[]),...(tokenizer?[{cells:['Tokenizer',tokenizer]}]:[])];
  const notes:string[]=[];
  if(chunks){
    rows.push({cells:['Chunks',String(chunks.length)]});
    for(let i=0;i<chunks.length&&i<chunkRows;i++)rows.push({cells:[`Chunk ${i+1}`,`${chunks[i].length} characters`]});
    notes.push('Chunk text is not displayed. Save it with --out.');
    if(chunks.length>chunkRows)notes.push(`First ${chunkRows} chunks shown.`);
  }
  await show(op,{title:'omniroute segmentation',headers:['Item','Value'],rows,notes},
    name,name===undefined?undefined:JSON.stringify({tokens:tokens??null,tokenizer:tokenizer??null,chunks:chunks??null},null,2)+'\n');
}

export const onlineCommands:OperationCommand[]=[
  localContext,tokens,
  {name:'online fetch',description:'Fetch public Markdown, HTML source or links through the gateway',run:(op,args)=>webPage(op,args,false)},
  {name:'online map',description:'Map a public site without visiting returned links',run:(op,args)=>webPage(op,args,true)},
  moderation,
  classification,
  segmentation,
];

const textFields={
  text:{type:'string',description:'Non-empty explicit text. Do not include credentials or session content.',max:textBytes},
  model:{type:'string',description:'Optional exact model ID.',optional:true,max:300},
  output:{type:'string',description:'Optional new .json filename for the validated summary.',optional:true,max:220},
} satisfies Record<string,NativeField>;
const webFields={
  url:{type:'string',description:'Public HTTP(S) domain URL without credentials.',max:2000},
} satisfies Record<string,NativeField>;

function optionalString(value:unknown):string|undefined {
  if(value===undefined||typeof value==='string')return value;
  throw invalidInput('Use strings for model and output options.');
}

function toolText({text,model,output}:Record<string,unknown>):TextInput {
  if(typeof text!=='string')throw invalidInput('Provide explicit text.');
  return {text,model:optionalString(model),output:optionalString(output)};
}

export const onlineActions:NativeAction[]=[
  {name:'omniroute_fetch',label:'Fetch public page',description:'Fetch a public page with the gateway. Returns a byte count, not the page; optionally saves untrusted text or screenshot.',
    access:'paid',fields:{...webFields,
      provider:{type:'string',description:'Optional web-fetch provider ID (mutually exclusive with model).',optional:true,max:64},
      model:{type:'string',description:'Optional saved web-fetch combo name (mutually exclusive with provider).',optional:true,max:128},
      format:{type:'string',enum:['markdown','html','links','screenshot'],description:'Output format (default: markdown).',optional:true},
      depth:{type:'integer',description:'Crawl depth (0, 1, or 2; default: 0).',optional:true,min:0,max:2},
      wait_for_selector:{type:'string',description:'Optional CSS selector to wait for before capture.',optional:true,max:256},
      output:{type:'string',description:'Optional new output filename (.md/.txt for Markdown, .txt for HTML or links, or .png/.jpg/.webp for screenshot).',optional:true,max:220}},
    async run(op,{url,provider,model,format,depth,wait_for_selector,output}){
      if(typeof url!=='string'||depth!==undefined&&typeof depth!=='number')throw invalidInput('Provide an explicit public HTTP(S) URL and valid fetch options.');
      const selectedFormat=(optionalString(format)??'markdown') as FetchFormat;
      if(selectedFormat!=='markdown'&&selectedFormat!=='html'&&selectedFormat!=='links'&&selectedFormat!=='screenshot')
        throw invalidInput('Use markdown, html, links, or screenshot for format.');
      await runWebPage(op,{url,output:optionalString(output)},false,{
        provider:providerOption(op,optionalString(provider)),
        model:comboOption(op,optionalString(model)),
        format:selectedFormat,
        depth:(depth??0) as FetchDepth,
        waitForSelector:selectorOption(op,optionalString(wait_for_selector)),
      });
    }},
  {name:'omniroute_map',label:'Map public site',description:'Ask the gateway for public site links. Returns a link count; optionally saves the untrusted links without visiting them.',
    access:'paid',fields:{...webFields,
      limit:{type:'integer',description:'Maximum number of links to request (default: 100).',optional:true,min:1,max:maxMapLinks},
      output:{type:'string',description:'Optional new .txt filename for the untrusted links.',optional:true,max:220}},
    async run(op,{url,limit,output}){
      if(typeof url!=='string'||limit!==undefined&&typeof limit!=='number')throw invalidInput('Provide an explicit public URL and an optional integer link limit.');
      await runWebPage(op,{url,limit,output:optionalString(output)},true);
    }},
  {name:'omniroute_moderate',label:'Moderate explicit text',description:'Send explicit text for moderation and return validated category flags and scores, without returning the input.',
    access:'paid',fields:textFields,async run(op,args){await runModeration(op,toolText(args));}},
  {name:'omniroute_classify',label:'Classify explicit text',description:'Send explicit text and candidate labels to classify it. Returns scores for supplied labels only.',
    access:'paid',fields:{...textFields,labels:{type:'strings',description:'2–20 distinct candidate labels, each at most 80 characters.',max:20}},
    async run(op,args){
      const {labels}=args;
      if(!Array.isArray(labels)||!labels.every((label:unknown)=>typeof label==='string'))throw invalidInput('Provide explicit classification labels as strings.');
      await runClassification(op,{...toolText(args),labels});
    }},
  {name:'omniroute_segment',label:'Segment explicit text',description:'Send explicit text to Jina segmenter. Returns a token count and, if requested, chunk counts and lengths, never the text.',
    access:'paid',fields:{
      text:textFields.text,
      return_chunks:{type:'boolean',description:'Also split into chunks (default false: token count only).',optional:true},
      max_chunk_length:{type:'integer',description:'Maximum characters per chunk, 100–10000 (requires return_chunks).',optional:true,min:minChunk,max:maxChunk},
      output:{...textFields.output,description:'Optional new .json filename for the result, including any chunk text.'}},
    async run(op,args){
      const {text,return_chunks,max_chunk_length,output}=args;
      if(typeof text!=='string'||return_chunks!==undefined&&typeof return_chunks!=='boolean'||max_chunk_length!==undefined&&typeof max_chunk_length!=='number')throw invalidInput('Provide explicit text and valid segmentation options.');
      await runSegmentation(op,{text,returnChunks:return_chunks===true,maxChunkLength:max_chunk_length,output:optionalString(output)});
    }},
];
