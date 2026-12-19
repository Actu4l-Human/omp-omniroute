import {createHash} from 'node:crypto';
import type {ExtensionAPI,ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import {nonnegative} from './cost.ts';
import {validDocument} from './document-formats.ts';
import {readOperationFile} from './operation-files.ts';
import type {Operation,OperationCommand,OperationReport} from './operations.ts';
import {unsafeDisplayText} from './redaction.ts';
import {displayModelId} from './role-diagnostics.ts';
import {explainRequest,measurement,ompFallbackBadge,usd} from './request-tools.ts';
import type {GatewayHints,RequestRecord} from './telemetry.ts';
import {privateVideoText} from './video-input.ts';

const operations={chat:'Chat',image:'Image',video:'Video',speech:'Speech',transcription:'Transcription',ocr:'OCR',
  upscale:'Upscale',translation:'Translation',music:'Music',sound:'Sound',search:'Search',job:'Job',batch:'Batch',
  embedding:'Embedding',rerank:'Rerank',moderation:'Moderation',benchmark:'Benchmark',compaction:'Compaction',
  webFetch:'Web fetch',siteMap:'Site map',classification:'Classification',tokenCount:'Token count',operation:'Operation'} as const;
const outcomes={completed:'Completed',failed:'Failed',cancelled:'Cancelled',pending:'Pending',received:'Reply received'} as const;
const transports={
  'openai-completions':'Chat Completions','openai-responses':'OpenAI Responses','anthropic-messages':'Anthropic Messages',
  'openai-images':'OpenAI Images','openai-speech':'OpenAI Speech','openai-transcriptions':'OpenAI Transcriptions',
  fal:'Fal','codex-app-server':'Codex app-server',
} as const;
const artifactTypes={png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',webp:'image/webp',mp4:'video/mp4',webm:'video/webm',txt:'text/plain'} as const;
const attested=Symbol('published artifact');
const ownedFilename=/^[a-z0-9_][a-z0-9_. -]{0,191}\.(png|jpe?g|webp|mp4|webm|txt|md|jsonl|mp3|wav)$/i;
const suspiciousName=/(?:^|[ ._-])(?:env|auth|credentials?|secrets?|id_rsa|id_ed25519|passwords?|api[_-]?keys?|tokens?)(?:[ ._-]|$)|^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])\./i;
const opaqueId=/(?:^|[./ ])(?:[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}|[\da-f]{32,}|(?:acct|conn|sess|req|job|file|voice|batch|chatcmpl)[_-][a-z0-9_-]{8,})(?:[./ ]|$)/i;
const responseId=/(?:^|[./ _-])resp[_-][a-z0-9_-]+/i;
const maxArtifact=64*1024*1024;
const maxStill=8*1024*1024;
const maxText=768;
const capacity=20;

export interface ReceiptArtifact {
  readonly [attested]:true;
  readonly name:string;
  readonly mime:(typeof artifactTypes)[keyof typeof artifactTypes];
  readonly size:number;
  readonly digest:string;
}
export interface ReceiptInput {
  operation:keyof typeof operations;
  outcome?:keyof typeof outcomes;
  reportedUsd?:number;
  incrementalHit?:true;
  hints?:GatewayHints;
  route?:{
    transport?:keyof typeof transports;
    requestedModel?:string;
    servedModel?:string;
    gatewayFallbacks?:number;
    accountFallbacks?:number;
    sameAccountRetries?:number;
    ompFallback?:boolean;
  };
  artifact?:ReceiptArtifact;
}
export interface ReceiptScope {
  lifetime:AbortSignal;
  authority:string;
  revision?:number;
  /** Authority, owner, session, and branch are still the ones that performed the operation. */
  current:()=>boolean;
  /** Tests known credential/authority values without providing those values to the controller. */
  isPrivate:(value:string)=>boolean;
}
type ScopedOperation=Operation & {readonly receiptLifetime?:AbortSignal};
type RecordRow={cells:string[];details:string[];artifact?:ReceiptArtifact};
type Bucket={authority:string;revision?:number;rows:RecordRow[];terminal?:Set<string>};
type LocalResult={content:string;still?:Buffer;text?:string};

function displayFilenameExtension(name:string):string|undefined {
  const extension=ownedFilename.exec(name)?.[1].toLowerCase();
  if(!extension || name.includes('..') || unsafeDisplayText.test(name) || suspiciousName.test(name) ||
    opaqueId.test(name) || privateVideoText(name,[]))return;
  return extension;
}

export function isReceiptDisplayFilename(value:unknown,isPrivate:(value:string)=>boolean):value is string {
  return typeof value==='string' && !!displayFilenameExtension(value) && !responseId.test(value) && !isPrivate(value);
}

/** Attest exact bytes (or the trusted writer's streaming hash) at successful publication. */
export function receiptArtifact(name:string,data:string|Uint8Array|{size:number;digest:string}):ReceiptArtifact|undefined {
  const extension=displayFilenameExtension(name);
  if(!extension || !Object.hasOwn(artifactTypes,extension))return;
  const streamed=typeof data!=='string' && !(data instanceof Uint8Array);
  const size=streamed?data.size:Buffer.byteLength(data);
  if(!Number.isSafeInteger(size) || size<1 || size>maxArtifact)return;
  const digest=streamed?data.digest:createHash('sha256').update(data).digest('hex');
  if(typeof digest!=='string' || !/^[a-f0-9]{64}$/.test(digest))return;
  const mime=artifactTypes[extension as keyof typeof artifactTypes];
  return Object.freeze({[attested]:true as const,name,mime,size,digest});
}

export function receiptDisplayModel(value:unknown,isPrivate:(value:string)=>boolean):string|undefined {
  if(!displayModelId(value,[]) || value.length>160 || !/^[a-z0-9_][a-z0-9_.@:+()/-]*$/i.test(value) ||
    opaqueId.test(value) || responseId.test(value) || privateVideoText(value,[]) || isPrivate(value))return;
  return value;
}

function projection(input:ReceiptInput,isPrivate:ReceiptScope['isPrivate']):RecordRow|undefined {
  if(!Object.hasOwn(operations,input.operation))return;
  const outcome=input.outcome??'completed';
  if(!Object.hasOwn(outcomes,outcome))return;
  const details:string[]=[];
  const cost=nonnegative(input.reportedUsd);
  const hint=nonnegative(input.hints?.gatewayCostHeaderUsd),tokens=input.hints?.gatewayTokenHeaders;
  if(input.incrementalHit)details.push('Semantic cache hit: zero incremental cost. Replayed usage is not a new charge.');
  else if(hint!==undefined && hint!==cost)details.push(`Gateway cost hint: $${Number(hint.toPrecision(10))} · ${hint===0?'zero can mean unpriced':'not a confirmed charge'}.`);
  if(tokens){
    for(const [name,value] of [['input',tokens.input],['output',tokens.output]] as const){
      if(value!==undefined && Number.isSafeInteger(value) && value>=0)details.push(`Gateway ${name} hint: ${value} tokens.`);
    }
  }
  const artifact=input.artifact?.[attested]===true && !isPrivate(input.artifact.name)?input.artifact:undefined;
  const route=input.route;
  if(route){
    if(route.transport && Object.hasOwn(transports,route.transport))details.push(`Transport: ${transports[route.transport]}`);
    if(route.requestedModel!==undefined)details.push(`Requested model: ${receiptDisplayModel(route.requestedModel,isPrivate)??'unknown'}`);
    if(route.servedModel!==undefined || route.requestedModel!==undefined)
      details.push(`Reported serving model: ${receiptDisplayModel(route.servedModel,isPrivate)??'unknown'}`);
    for(const [name,value] of [['Gateway fallback attempts',route.gatewayFallbacks],['Gateway account changes',route.accountFallbacks],
      ['Same-account retries',route.sameAccountRetries]] as const){
      if(value!==undefined && Number.isSafeInteger(value) && value>=0)details.push(`${name}: ${value}`);
    }
    if(route.ompFallback===true)details.push('OMP fallback: observed (separate from gateway retries)');
  }
  if(artifact)details.push(`Local artifact: ${artifact.mime} · ${artifact.size} bytes`);
  const amount=input.incrementalHit?'Cache hit · $0':cost===undefined?'Unknown':`Reported $${Number(cost.toPrecision(10))}`;
  return {cells:[operations[input.operation],outcomes[outcome],amount],details,artifact};
}

const textControl=/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;
function plainText(bytes:Buffer,isPrivate:ReceiptScope['isPrivate']):string|undefined {
  if(bytes.length>maxText)return;
  let value:string;
  try{value=new TextDecoder('utf-8',{fatal:true}).decode(bytes).replace(/\r\n/g,'\n');}catch{return;}
  if(!value.trim() || value.split('\n').length>12 || textControl.test(value.replace(/\n/g,'')) || isPrivate(value) ||
    privateVideoText(value,[]) || opaqueId.test(value) ||
    /(?:^|\n)\s*[/!$@^\\]|[@^][^\s]|[<>]|\$\$|\b\w+:\/\/|(?:^|\s)(?:file|data|javascript|ssh|ftp|local|out|proc|agent):|\b(?:github_pat_|gh[pousr]_)[\w-]{8,}/i.test(value))return;
  return value;
}

async function inspectArtifact(op:ScopedOperation,artifact:ReceiptArtifact,live:()=>boolean):Promise<LocalResult|undefined> {
  if(!live() || op.hasSecret(artifact.name))return;
  const {mime,size}=artifact;
  if(mime==='text/plain' && size>maxText)return;
  let bytes:Buffer;
  try{bytes=await readOperationFile(op.ctx.cwd,artifact.name,size);}catch{return;}
  if(!live() || bytes.length!==size || createHash('sha256').update(bytes).digest('hex')!==artifact.digest)return;
  if(mime==='text/plain'){
    const text=plainText(bytes,op.hasSecret);
    return text===undefined?undefined:{content:'Verified plain text',text};
  }
  if(mime==='video/mp4' || mime==='video/webm'){
    const valid=mime==='video/mp4'?bytes.length>=12 && bytes.toString('ascii',4,8)==='ftyp':
      bytes.length>=4 && bytes.readUInt32BE(0)===0x1a45dfa3;
    return valid?{content:`Verified ${mime} · ${size} bytes`}:undefined;
  }
  const format=mime==='image/png'?'png':mime==='image/jpeg'?'jpeg':'webp';
  if(!validDocument(bytes,format))return;
  return {content:`Verified ${mime} · ${size} bytes`,still:size<=maxStill?bytes:undefined};
}

async function showPreview(ctx:ExtensionContext,signal:AbortSignal,live:()=>boolean,result:LocalResult,
  row:RecordRow,artifact:ReceiptArtifact,canInsert:boolean):Promise<boolean|undefined> {
  if(!process.versions.bun || typeof ctx.ui.custom!=='function')return;
  // The SDK renderer and image decoder are Bun-only; receipt metadata also runs on Node.
  let release:(()=>void)|undefined;
  try {
    const {node,text,button}=await import('./dashboard-ui.ts');
    let picture:ReturnType<typeof node<'image'>>|undefined;
    if(result.still && live())try {
      const [{getBlob,registerBlob,releaseBlob},{readImageHeaderDimensions,squareImagePng}]=await Promise.all([
        import('@oh-my-pi/pi-tui/native/blobs'),import('@oh-my-pi/pi-coding-agent/utils/image-resize'),
      ]);
      const size=readImageHeaderDimensions(result.still);
      if(live() && size?.mimeType===artifact.mime && size.width*size.height<=16_777_216){
        const side=Math.min(512,Math.max(size.width,size.height));
        // Re-encode pixels; never send source EXIF, comments, or arbitrary file paths to Tern.
        const thumbnail=await squareImagePng(result.still,side);
        if(!live())return false;
        const digest=createHash('sha256').update(thumbnail).digest('hex');
        if(!getBlob(digest))release=()=>releaseBlob(digest);
        const blob=registerBlob(thumbnail,'image/png');
        picture=node('image',{blob,alt:'Image preview unavailable in this terminal',w:side,h:side,max:{w:'56ch',h:'14lines'}});
      }
    }catch{/* A host without a decoder still shows the verified local result. */}
    if(!live())return false;
    return await ctx.ui.custom<boolean>((_ui,_theme,_keys,done)=>{
      if(!live()){done(false);return node('col',{children:[]});}
      const action=(id:string)=>{
        if(id==='close'){done(false);return true;}
        if(id==='insert' && canInsert && live()){done(true);return true;}
        return false;
      };
      return node('overlay',{key:'omniroute-artifact',head:'OmniRoute artifact preview',modal:true,anchor:'center',size:'md',
        onKey:key=>key.kind!=='release' && (['escape','q'].includes(key.id)?action('close'):key.id==='i' && action('insert')),
        onAction:action,
        children:[text(row.cells.join(' · '),'strong'),...row.details.slice(0,6).map(line=>text(line)),
          text(`${result.content} · ./${artifact.name}`),picture,
          result.text?.split('\n').map(line=>text(line,'mono')),
          node('row',{gap:'xs',children:[button('close','Close (Esc)'),canInsert&&button('insert','Review insertion (I)')]}),
        ],
      });
    },{overlay:true,signal});
  }catch{return live()?undefined:false;}
  finally {release?.();}
}

function report(rows:readonly RecordRow[],notes:string[]=[]):OperationReport {
  return {title:'OmniRoute · local receipts',headers:['Operation','Result','Cost'],
    rows:rows.map(row=>({cells:row.cells,details:row.details})),empty:'No receipts for this session and credential.',
    notes:['Local only. Unknown cost or fallback details do not mean zero.',...notes]};
}

export function createReceipts(pi:Pick<ExtensionAPI,'on'>) {
  let scopes=new WeakMap<AbortSignal,Bucket>();
  let active:AbortController|undefined,focused=true;
  const close=()=>active?.abort();
  const reset=()=>{close();scopes=new WeakMap();};
  pi.on('agent_view_changed',event=>{focused=event.agentId===undefined;close();});
  pi.on('session_start',()=>{focused=true;reset();});
  pi.on('session_before_switch',close);
  pi.on('session_before_branch',close);
  pi.on('session_before_tree',close);
  pi.on('session_switch',reset);
  pi.on('session_branch',reset);
  pi.on('session_tree',reset);
  pi.on('session_clear',reset);
  pi.on('session_before_shutdown',reset);
  pi.on('session_shutdown',reset);

  function insert(scope:ReceiptScope,input:ReceiptInput,target?:string){
    const {lifetime,authority,revision,current,isPrivate}=scope;
    if(!authority || lifetime.aborted || !current())return;
    const row=projection(input,isPrivate);
    if(!row)return;
    let bucket=scopes.get(lifetime);
    if(!bucket || bucket.authority!==authority || bucket.revision!==revision){
      bucket={authority,revision,rows:[]};scopes.set(lifetime,bucket);
    }
    if(target){
      bucket.terminal??=new Set();
      if(bucket.terminal.has(target))return;
      bucket.terminal.add(target);
      if(bucket.terminal.size>capacity)bucket.terminal.delete(bucket.terminal.values().next().value!);
    }
    bucket.rows.unshift(row);
    if(bucket.rows.length>capacity)bucket.rows.pop();
    return {row,bucket};
  }
  function recordScoped(scope:ReceiptScope,input:ReceiptInput):void {insert(scope,input);}
  function operationScope(op:ScopedOperation):ReceiptScope|undefined {
    const {receiptLifetime:lifetime,activityScope:authority}=op;
    if(lifetime && authority)return {lifetime,authority,revision:op.ctx.modelRegistry?.authStorage?.credentials?.generation,
      current:op.current,isPrivate:op.hasSecret};
  }
  function record(op:ScopedOperation,input:ReceiptInput):void {
    const scope=operationScope(op);
    if(scope)insert(scope,input);
  }
  function terminal(op:Operation,target:string,input:ReceiptInput):void {
    if(!/^[a-f0-9]{64}$/.test(target) || input.outcome!=='completed' && input.outcome!=='failed' && input.outcome!=='cancelled')return;
    const scope=operationScope(op);
    if(!scope || op.config.noLog || !op.config.inspectRequests)return;
    const entry=insert(scope,{operation:input.operation,outcome:input.outcome,reportedUsd:input.reportedUsd},target);
    entry?.row.details.push('Remote status observation only. This check did not add another charge.');
  }
  function recordChat(scope:ReceiptScope,row:RequestRecord):(()=>boolean)|undefined {
    const {lifetime,current,isPrivate}=scope;
    if(lifetime.aborted || !current())return;
    const evidence=explainRequest(row,value=>receiptDisplayModel(value,isPrivate));
    const outcome=row.outcome==='aborted'?'cancelled':row.outcome==='error'||(row.status??0)>=400?'failed':'completed';
    const item=insert(scope,{operation:'chat',outcome,reportedUsd:evidence.final,incrementalHit:evidence.incrementalHit?true:undefined,
      hints:{gatewayCostHeaderUsd:evidence.replay && row.gatewayCostHeaderUsd!==0?undefined:row.gatewayCostHeaderUsd,
        gatewayTokenHeaders:row.gatewayTokenHeaders},
      route:{gatewayFallbacks:row.fallbackAttempts,accountFallbacks:row.accountFallbacks,sameAccountRetries:row.sameAccountRetries},
    });
    if(!item)return;
    const {row:record,bucket}=item;
    const route=evidence.route.map(([key,value])=>`${key}: ${value}`);
    const tokens=evidence.tokens.map(({field,source,value})=>{
      const count=value===undefined?'':measurement(value);
      const status=source==='unmarked'?'observed (unmarked)':source;
      return field==='input'||field==='output'?value===undefined?`${field} unknown`:`${count} ${field} ${status}`:
        `${field==='cacheRead'?'cache read':'writes'} ${value===undefined?'unknown':`${count} ${status}`}`;
    });
    const {failed,final,other,subtotal,missing}=evidence;
    const charge=[`${failed?'Final attempt':'Reply'} ${final===undefined?'USD unknown':usd(final)}`];
    if(row.discardedAttempts){
      charge.push(`Other observed attempts ${other===undefined?'USD unknown':usd(other)}`);
      if(subtotal!==undefined)charge.push(`${missing?'Known subtotal':'Observed'} ${usd(subtotal)}`);
      if(missing)charge.push(`${missing} ${missing===1?'amount':'amounts'} missing`);
    }
    record.details.unshift('Why do these differ?',`Requested model: ${evidence.requested??'unknown'}`,...route,
      `${evidence.replay?'Replayed counters':'Tokens'}: ${tokens.join(' · ')}`,charge.join(' · '));
    if(row.retries?.count)record.details.push(`Provider retry notices: ${measurement(row.retries.count)}`);
    if(row.discardedAttempts)record.details.push(`Discarded attempts: ${measurement(row.discardedAttempts.count)}`);
    if(row.providerCredits!==undefined && !evidence.replay)record.details.push(`Provider credits: ${measurement(row.providerCredits)} (not USD)`);
    if(outcome!=='completed' || !row.hostFallback)return;
    return ()=>{
      if(lifetime.aborted || !current() || scopes.get(lifetime)!==bucket || !bucket.rows.includes(record))return false;
      if(!record.details.includes(ompFallbackBadge))record.details.push(ompFallbackBadge);
      return true;
    };
  }

  const command:OperationCommand={name:'requests receipts',description:'Review local operation receipts and preview verified artifacts',
    async run(op:ScopedOperation,args){
      if(args.trim()){op.notify('Usage: /omniroute requests receipts','warning');return;}
      const {ctx,receiptLifetime:lifetime,activityScope:authority}=op;
      if(op.fromTool || op.background || !op.current() || op.signal.aborted || lifetime?.aborted)return;
      const revision=ctx.modelRegistry?.authStorage?.credentials?.generation;
      const bucket=lifetime?scopes.get(lifetime):undefined;
      const rows=bucket?.authority===authority && bucket?.revision===revision?bucket?.rows.slice()??[]:[];
      if(ctx.agent && ctx.agent.kind!=='main')return;
      if(!rows.length || !ctx.hasUI || ctx.mode!=='tui'){
        await op.report(report(rows));return;
      }
      if(!focused || !ctx.isIdle() || active)return;
      if(typeof ctx.ui.confirm!=='function' || typeof ctx.ui.searchSelect!=='function' && typeof ctx.ui.select!=='function'){
        await op.report(report(rows));return;
      }
      const controller=new AbortController(),signal=AbortSignal.any([controller.signal,op.signal,lifetime!]);
      active=controller;
      const live=()=>!signal.aborted && focused && ctx.isIdle() && op.current() && scopes.get(lifetime!)===bucket &&
        ctx.modelRegistry?.authStorage?.credentials?.generation===revision;
      try {
        const items=rows.map((row,index)=>({label:`${index+1}. ${row.cells.join(' · ')}${row.artifact?' · artifact':''}`,value:index}));
        // The dynamic selector is local to the TUI. The plain selector can mirror to
        // collaboration guests, so its fallback only shows opaque list ordinals.
        const picked=ctx.ui.searchSelect?await ctx.ui.searchSelect('OmniRoute local receipts',{
          noun:'local receipts',debounceMs:0,
          async search(query,_cursor,querySignal){
            return {items:live() && !querySignal.aborted?items.filter(item=>item.label.toLowerCase().includes(query.toLowerCase())):[]};
          },
        },{signal}):undefined;
        let index=picked;
        if(!ctx.ui.searchSelect){
          const labels=items.map(item=>`Receipt ${item.value+1}`);
          const selected=await ctx.ui.select('OmniRoute local receipts',labels,{signal});
          index=selected===undefined?undefined:labels.indexOf(selected);
        }
        if(!live() || index===undefined || !Number.isInteger(index))return;
        const row=rows[index];
        if(!row)return;
        const artifact=row.artifact;
        if(!artifact){await op.report(report([row]));return;}
        // Live search is host-local. If we used the ordinal selector instead,
        // its answer may come from a collab guest; don't disclose file bytes on that answer alone.
        if(!ctx.ui.searchSelect && process.versions.bun && !await ctx.ui.confirm('Open the local artifact preview?',
          'Shows the verified artifact in this terminal only. Nothing is sent to OmniRoute.',{signal}))return;
        if(!live())return;
        const preview=await inspectArtifact(op,artifact,live);
        if(!live())return;
        if(!preview){await op.report(report([row],['Preview unavailable: file changed, exceeds the safe preview limit, or is not safe to display.']));return;}
        const label=`./${artifact.name}`;
        const canInsert=!!ctx.ui.supportsEditor && typeof ctx.ui.getEditorText==='function' &&
          typeof ctx.ui.pasteToEditor==='function' && ctx.ui.getEditorText()==='';
        const review=await showPreview(ctx,signal,live,preview,row,artifact,canInsert);
        if(!live() || review===false)return;
        if(review===undefined)await op.report(report([row],[`${preview.content} · ${label}`,
          ...(preview.text?[preview.text]:['Local file reference only. No media player or remote link is opened.'])]));
        if(!canInsert || !live() || ctx.ui.getEditorText()!=='')return;
        const text=preview.text===undefined?`Local ${artifact.mime.startsWith('video/')?'video':'image'} artifact: \`${label}\``:
          `Generated artifact text (review before sending):\n${preview.text}`;
        const accepted=await ctx.ui.confirm('Insert into the empty composer draft?',
          `${label}\n${preview.text===undefined?'Inserts a text reference, not an attachment. ':'Inserts the previewed text. '}Nothing is sent. Review before sending.`,{signal});
        if(accepted!==true || !live() || ctx.ui.getEditorText()!=='')return;
        const checked=await inspectArtifact(op,artifact,live);
        if(checked && live() && ctx.ui.getEditorText()==='')ctx.ui.pasteToEditor(text);
      }catch(error){if(!signal.aborted)throw error;}
      finally {if(active===controller)active=undefined;}
    },};
  function published(op:Operation,name:string,data:string|Uint8Array,receipt?:ReceiptInput){
    const artifact=receiptArtifact(name,data);
    if(artifact || receipt)record(op,{operation:'operation',...receipt,outcome:'completed',artifact});
  }
  return {command,record,recordScoped,recordChat,terminal,published};
}
