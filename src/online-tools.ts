import {PROVIDER,positiveInt,type Catalog} from './catalog.ts';
import {asRecord,GatewayError} from './gateway.ts';
import type {Operation,OperationCommand,OperationReport} from './operations.ts';

const textBytes=64*1024;
const pageBytes=1024*1024;
const maxMapLinks=1000;
const mapPreview=50;
const nonTextControls=/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g;
const credentialText=/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|\bauthorization\s*:\s*(?:bearer|basic)\s+\S+|\bbearer\s+[a-z0-9._~+/-]{12,}=*|\b(?:sk-[a-z0-9_-]{16,}|oma_live_[a-z0-9_-]{8,}|olx_[a-z0-9_-]{8,}|gh[pousr]_[a-z0-9]{20,}|github_pat_[a-z0-9_]{20,}|akia[a-z0-9]{16})(?![a-z0-9_])/i;
const credentialParam=/^(?:key|api[_-]?key|access[_-]?key|token|access[_-]?token|refresh[_-]?token|id[_-]?token|auth|authorization|password|passwd|secret|signature|session|session[_-]?id|sig|code|x-amz-.+|x-goog-.+)$/i;
const modelId=/^[a-z0-9][a-z0-9_.:@/-]{0,299}$/i;
const defaultModeration='omni-moderation-latest';
const defaultClassification='jina-embeddings-v5-text-small';
// Upstream category names are data; display only the known OpenAI and Mistral taxonomies.
const moderationCategories:Record<string,true>={
  harassment:true,'harassment/threatening':true,hate:true,'hate/threatening':true,illicit:true,'illicit/violent':true,
  'self-harm':true,'self-harm/instructions':true,'self-harm/intent':true,sexual:true,'sexual/minors':true,violence:true,'violence/graphic':true,
  hate_and_discrimination:true,violence_and_threats:true,dangerous_and_criminal_content:true,dangerous:true,criminal:true,
  selfharm:true,health:true,financial:true,law:true,pii:true,jailbreaking:true,
};

function containsSecret(op:Operation,value:string):boolean {
  let clean=value.replace(nonTextControls,'');
  for(let depth=0;depth<=2;depth++){
    if(op.hasSecret(clean)||credentialText.test(clean))return true;
    if(depth===2||!clean.includes('%'))break;
    // Decode escape runs independently so an unrelated literal `%` does not mask an echo.
    const decoded=clean.replace(/(?:%[\da-f]{2})+/gi,escapes=>{
      try{return decodeURIComponent(escapes);}catch{return escapes;}
    });
    if(decoded===clean)break;
    clean=decoded.replace(nonTextControls,'');
  }
  return false;
}

const invalidInput=(message:string)=>new GatewayError(message,'config');
const invalidResponse=(message:string)=>new GatewayError(message,'invalid-shape');

function requireOnline(op:Operation):void {
  if(!op.config.onlineTools)throw invalidInput('This command requires OMNIROUTE_ONLINE_TOOLS=true.');
}

function checkModel(op:Operation,value:string):string {
  if(!modelId.test(value)||containsSecret(op,value))throw invalidInput('Use a valid, credential-free model ID.');
  return value;
}

function optionRange(value:string|undefined,label:string,fallback:number,min:number,max:number):number {
  if(value===undefined)return fallback;
  const n=Number(value);
  if(!/^\d+$/.test(value)||!Number.isSafeInteger(n)||n<min||n>max)throw invalidInput(`${label} must be an integer from ${min} to ${max}.`);
  return n;
}

// Text after `--` is taken literally, never parsed as command flags or an @file.
function textArgs(args:string,allowed:readonly string[],usage:string){
  let rest=args.trim();
  const values=new Map<string,string>();
  if(rest.length>textBytes+4096)throw invalidInput(usage);
  while(rest.startsWith('--')){
    if(/^--(?:\s|$)/.test(rest))return {values,text:rest.slice(2).trim()};
    const flag=/^(--[a-z]+)\s+(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"']+))(?=\s|$)/.exec(rest);
    if(!flag||!allowed.includes(flag[1])||values.has(flag[1]))throw invalidInput(usage);
    const value=flag[2]??flag[3]??flag[4];
    if(value.startsWith('--'))throw invalidInput(usage);
    values.set(flag[1],value);
    rest=rest.slice(flag[0].length).trimStart();
  }
  if(values.size&&rest)throw invalidInput(usage);
  return {values,text:rest};
}

async function explicitText(op:Operation,value:string):Promise<string|undefined> {
  const text=value||(await op.input('Text to send (do not include credentials)'))?.trim();
  if(!text)return;
  if(Buffer.byteLength(text)>textBytes)throw invalidInput('Provide at most 64 KiB of text.');
  if(text.replace(nonTextControls,'')!==text||containsSecret(op,text))throw invalidInput('Use text without control codes or credentials.');
  return text;
}

async function output(op:Operation,name:string|undefined,extension:RegExp):Promise<void> {
  if(name===undefined)return;
  if(!extension.test(name)||containsSecret(op,name))throw invalidInput('Use a credential-free output filename with the expected extension.');
  if(/^(?:agents|claude|gemini|system|skill)\.md$/i.test(name))throw invalidInput('Do not save upstream content as an agent instruction file.');
  await op.checkOutput(name);
}

// Client-side preflight accepts DNS names only and never resolves or visits them.
// Actual resolution and redirect policy belong to the gateway and its fetch provider.
function publicUrl(op:Operation,value:unknown):URL|undefined {
  if(typeof value!=='string'||value.length>2000||!/^https?:\/\/[^/?#@]+(?:[/?#]|$)/i.test(value)||/[\s\\\x00-\x1f\x7f-\x9f]/.test(value))return;
  try{
    const url=new URL(value);
    const host=url.hostname.toLowerCase();
    if(url.username||url.password||url.port||host.length>253||
      !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/.test(host)||
      /(?:^|\.)(?:local|localdomain|localhost|internal|intranet|lan|home|corp|private|invalid|test|example|onion|alt|arpa)$/.test(host)||
      host==='metadata.goog')return;
    if(containsSecret(op,value)||containsSecret(op,url.href))return;
    if(url.href.includes('%')&&/[\x00-\x1f\x7f-\x9f]/.test(decodeURIComponent(url.href)))return;
    for(const key of url.searchParams.keys()){
      const name=key.includes('%')?decodeURIComponent(key):key;
      if(credentialParam.test(name))return;
    }
    url.hash='';
    if(url.href.length<=2000)return url;
  }catch{return;}
}

function post(op:Operation,path:string,body:unknown,maxBytes=128*1024):Promise<unknown> {
  return op.request(path,{method:'POST',body,maxBytes});
}

async function show(op:Operation,report:OperationReport,name?:string,data?:string):Promise<void> {
  if(!op.current())return;
  if(name!==undefined && data!==undefined){
    await op.save(name,data);
    if(!op.current())return;
    (report.notes??=[]).push(`Saved ${op.safe(name)}.`);
  }
  await op.report(report);
}

const tokens:OperationCommand={
  name:'omniroute-tokens',description:'Estimate explicit text tokens and context headroom',async run(op,args){
    const usage='Usage: /omniroute-tokens [messages] [--model ID] [--reserve N] [--out result.json] [-- text]';
    const messages=/^messages(?:\s|$)/.test(args.trim());
    if(messages)requireOnline(op);
    const parsed=textArgs(messages?args.trim().slice('messages'.length):args,['--model','--reserve','--out'],usage);
    const active=op.ctx.model;
    const activeChat=active?.provider===PROVIDER&&(!active.kind||active.kind==='chat')?active:undefined;
    const id=parsed.values.get('--model')??activeChat?.id??(await op.input('omniroute chat model ID (from the model catalog)'))?.trim();
    if(!id)return;
    const model=checkModel(op,id);
    const entry=op.catalog.models.find(row=>row.id===model&&(!row.kind||row.kind==='chat'));
    const limits=op.catalog.metadata.get(model)?.limits;
    const live=activeChat?.id===model?activeChat:undefined;
    if(!entry&&!live)throw invalidInput('Select an available omniroute chat model.');
    const ceiling=limits?.contextWindow??positiveInt(live?.contextWindow)??positiveInt(entry?.contextWindow);
    // If the catalog only knows the input limit, it does not know the total context window.
    const context=limits?.contextLength??(limits?.maxInputTokens===undefined?ceiling:undefined);
    const reserve=optionRange(parsed.values.get('--reserve'),'Output reserve',limits?.maxTokens??live?.maxTokens??entry?.maxTokens??0,0,Number.MAX_SAFE_INTEGER);
    const input=await explicitText(op,parsed.text);
    if(!input)return;
    const name=parsed.values.get('--out');
    await output(op,name,/\.json$/i);
    if(!op.current())return;
    const description=messages?'The gateway may forward this text to the model provider, which may log or charge for it.':
      'The text leaves OMP for a gateway-local estimate; it is not sent to the model provider by this endpoint.';
    if(!await op.confirm('Count input tokens?',`Send only ${Buffer.byteLength(input)} bytes of explicitly supplied text to the configured gateway for ${op.safe(model)} (1 request). ${description} No session content or tools are included.`))return;
    const payload=asRecord(messages
      ? await post(op,'messages/count_tokens',{model,messages:[{role:'user',content:input}]})
      : await post(op,'responses/input_tokens',{model,input}));
    if(!op.current())return;
    const count=payload?.input_tokens;
    if(typeof count!=='number'||!Number.isSafeInteger(count)||count<0||payload?.error)throw invalidResponse('The gateway returned an invalid token count.');
    const notes=[`Output reserve: ${reserve} tokens. Negative headroom means the limit would be exceeded. Only the supplied text was counted.`];
    if(!limits?.contextLength && !limits?.maxInputTokens && ceiling!==undefined)notes.push('Headroom uses the configured model window; the upstream limit was not advertised.');
    const headroom=ceiling===undefined?null:ceiling-count;
    const afterReserve=context===undefined?null:Math.min(ceiling??context,context-reserve)-count;
    const source=!messages||payload?.source==='local'?'Gateway estimate':payload?.source==='provider'?'Provider count':'Gateway count';
    await show(op,{title:'omniroute token preflight',headers:['Model','Source','Input tokens','Input headroom','After output reserve'],
      rows:[{cells:[op.safe(model),source,String(count),String(headroom??'—'),String(afterReserve??'—')]}],notes},name,
    name===undefined?undefined:JSON.stringify({model,source,inputTokens:count,reserve,inputHeadroom:headroom,afterReserve},null,2)+'\n');
  },
};

async function webPage(op:Operation,args:string,map:boolean):Promise<void> {
  requireOnline(op);
  const usage=map?'Usage: /omniroute-map URL [--limit N] [--out links.txt]':'Usage: /omniroute-fetch URL [--out page.md]';
  const input=args.trim();
  const split=input.search(/\s/);
  const first=(split===-1?input:input.slice(0,split));
  const {values,text}=textArgs(first.startsWith('--')?input:split===-1?'':input.slice(split),map?['--limit','--out']:['--out'],usage);
  if(text)throw invalidInput(usage);
  const target=first&&!first.startsWith('--')?first:(await op.input('Public HTTP(S) URL (no credentials)'))?.trim();
  if(!target)return;
  const url=publicUrl(op,target);
  if(!url)throw invalidInput('Use a public HTTP(S) domain URL without credentials or a nonstandard port.');
  const limit=map?optionRange(values.get('--limit'),'Map limit',100,1,maxMapLinks):0;
  const name=values.get('--out');
  await output(op,name,map?/\.txt$/i:/\.(?:md|txt)$/i);
  if(!op.current()||!await op.confirm(map?'Map this site?':'Fetch this page?',
    `Send the supplied URL on ${op.safe(url.hostname)}, including its path and query, to the configured gateway and ${map?'Firecrawl':'its web-fetch provider'} (1 request; charges may apply). ${map?`Request up to ${limit} links. `:''}Returned URLs will not be visited.`))return;
  const data=asRecord(map
    ? await post(op,'web/map',{url:url.href,limit,ignoreQueryParameters:true},4*pageBytes)
    : await post(op,'web/fetch',{url:url.href,format:'markdown',depth:0},4*pageBytes));
  if(!op.current())return;
  if(!data||data.error)throw invalidResponse('The gateway returned an invalid web response.');
  if(map){
    if(data.success!==true||!Array.isArray(data.links))throw invalidResponse('The gateway returned an invalid site map.');
    const links=new Set<string>();
    for(const link of data.links){
      const validated=publicUrl(op,typeof link==='string'?link:asRecord(link)?.url);
      if(validated)links.add(validated.href);
      if(links.size===limit)break;
    }
    const retained=[...links];
    await show(op,{title:'omniroute site map',headers:['Public URL'],rows:retained.slice(0,mapPreview).map(link=>({cells:[op.safe(link,240)]})),
      empty:'No usable public links returned.',notes:[`${links.size} usable distinct links; showing up to ${mapPreview}. No URLs were visited by OMP.`]},
    name,name===undefined?undefined:retained.length?retained.join('\n')+'\n':'');
  }else{
    if(typeof data.content!=='string')throw invalidResponse('The gateway returned invalid page content.');
    const content=data.content.replace(nonTextControls,'').replace(/\r\n?/g,'\n');
    if(containsSecret(op,content))throw invalidResponse('Page content may contain credentials and was not displayed or saved.');
    if(name!==undefined&&Buffer.byteLength(content)>pageBytes)throw invalidResponse('Page content exceeds the 1 MiB output limit.');
    const provider=typeof data.provider==='string'&&/^[a-z0-9-]{1,64}$/i.test(data.provider)?op.safe(data.provider):'—';
    await show(op,{title:'omniroute page fetch',headers:['Provider','Page preview'],rows:[{cells:[provider,op.safe(content,220)],
      details:content.slice(0,4000).split('\n',32).map(line=>op.safe(line,300))}],
      notes:['Untrusted page text. The preview is limited and no returned URL was visited by OMP.']},name,content);
  }
}

function score(value:unknown):number|undefined {
  if(typeof value==='number'&&Number.isFinite(value)&&value>=0&&value<=1)return value;
}

const moderation:OperationCommand={
  name:'omniroute-moderate',description:'Moderate explicit text via the gateway',
  complete(prefix,catalog:Catalog){
    const match=/^--model (\S*)$/.exec(prefix);
    if(!match)return [];
    return [...(catalog.moderation??[])].filter(id=>modelId.test(id)&&id.startsWith(match[1])).slice(0,30).map(id=>`--model ${id}`);
  },
  async run(op,args){
    requireOnline(op);
    const {values,text}=textArgs(args,['--model','--out'],'Usage: /omniroute-moderate [--model ID] [--out result.json] [-- text]');
    const model=checkModel(op,values.get('--model')??defaultModeration);
    const name=values.get('--out');
    const input=await explicitText(op,text);
    if(!input)return;
    await output(op,name,/\.json$/i);
    if(!op.current()||!await op.confirm('Moderate this text?',`Send only ${Buffer.byteLength(input)} bytes of explicitly supplied text via the configured gateway to the provider for ${op.safe(model)} (1 request; charges may apply). No session content or tools are included.`))return;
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
  },
};

const classification:OperationCommand={
  name:'omniroute-classify',description:'Classify explicit text against user-supplied labels via Jina',async run(op,args){
    requireOnline(op);
    const {values,text}=textArgs(args,['--model','--labels','--out'],'Usage: /omniroute-classify --labels A,B [--model ID] [--out result.json] [-- text]');
    const model=checkModel(op,values.get('--model')??defaultClassification);
    const labelText=values.get('--labels')??await op.input('Comma-separated labels (at least two)');
    if(labelText===undefined)return;
    if(labelText.length>2000)throw invalidInput('Use 2–20 distinct, short labels without credentials.');
    const labels=labelText.split(',').map(label=>label.trim());
    const eligible=new Set(labels);
    if(labels.length<2||labels.length>20||eligible.size!==labels.length||labels.some(label=>!label||label.length>80||
      /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(label)||containsSecret(op,label)))throw invalidInput('Use 2–20 distinct, short labels without credentials.');
    const name=values.get('--out');
    const input=await explicitText(op,text);
    if(!input)return;
    await output(op,name,/\.json$/i);
    if(!op.current()||!await op.confirm('Classify this text?',`Send only ${Buffer.byteLength(input)} bytes of explicitly supplied text and ${labels.length} labels via the configured gateway to Jina for ${op.safe(model)} (1 request; charges may apply). No session content or tools are included.`))return;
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
  },
};

export const onlineCommands:OperationCommand[]=[
  tokens,
  {name:'omniroute-fetch',description:'Fetch a public page through the gateway',run:(op,args)=>webPage(op,args,false)},
  {name:'omniroute-map',description:'Map a public site without visiting returned links',run:(op,args)=>webPage(op,args,true)},
  moderation,
  classification,
];
