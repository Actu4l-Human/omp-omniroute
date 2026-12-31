import {createHmac,randomUUID,timingSafeEqual} from 'node:crypto';
import {lstatSync} from 'node:fs';
import {lstat,realpath} from 'node:fs/promises';
import {join} from 'node:path';
import type {ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import {holdRemoteCancellation,reconcileRemoteCancellation,remoteMonitorTarget,statusTimeoutMs,watchFal} from './background.ts';
import {commandWords} from './command-args.ts';
import type {ActionHost} from './command-router.ts';
import {videoVerbs} from './composer.ts';
import {PROVIDER,type Catalog,type Config} from './catalog.ts';
import {isModelId} from './catalog-row.ts';
import {asRecord,FalSubmissionError,GatewayError,isFalJobId,localFalId,MAX_DRILLDOWN_JSON_BYTES,requestGateway,specialtyPermissionMessage} from './gateway.ts';
import {DRILLDOWN_HANDLE_PATTERN} from './telemetry.ts';
import {containsCredential,credentialDigest,redactCredentials} from './redaction.ts';
import {branchRevision} from './recovery.ts';
import type {ResultCardDetails,ResultCardEmitter,ResultStatus} from './result-cards.ts';
import {sharedOwners} from './registration-owners.ts';
import {operatorKey,providerDisabled} from './registry-guard.ts';
import {preflightVideoOutput,saveVideo,UnsupportedVideoUrl,validateVideoFilename} from './video-output.ts';
import {generationFlags,generationOptions,privateVideoText,readFalInput,videoCapabilities,videoChargeDetails,videoOptionHint,
  type FalInput,type VideoOptions} from './video-input.ts';
import {mediaForm,mediaKeyMatches,mediaText,type MediaBackground,type MediaGuard} from './media-form.ts';
import {videoCommandLimit as maxCommandLength,videoDescriptor} from './media-descriptors.ts';
import type {NativeAction} from './native-api.ts';
import type {MediaDelivery,MediaObserver} from './media-receipts.ts';
import {canConfirmRemoteMutation,perform,withWorkingMessage,type Operation,type OperationReport} from './operations.ts';

// Independent OMP registrations can submit concurrently, even across an extension reload.
const outputs=sharedOwners('video-output',()=>new Set<string>());

const filenameHint='<filename.mp4|filename.webm>';
const generationMinutes=10;
const cheaperInferenceVideo=/^(?:cheaperinference|cinf)\//;
const geminiOmniVideo=/^gemini\/gemini-omni-/;
const recoveryPrefixLength='recover vr:'.length+36+1; // UUID and separator before the original prompt
const embeddedVideo=/^data:video\/(mp4|webm);base64,/i;
const jobId=/^[A-Za-z0-9_-]{1,128}$/;
const pending=['SUBMITTING','SUBMITTED','IN_QUEUE','IN_PROGRESS','PENDING','QUEUED','PROCESSING','RUNNING','CANCELLATION_REQUESTED'];
const failed=['FAILED','ERROR','CANCELLED','CANCELED','CLOSED'];
const falDiscoveryUsage={
  endpoints:'endpoints [--category <c>] [--limit <n>] [--cursor <c>] [query...]',
  endpoint:'endpoint <endpoint_id>',
} as const;
const drilldownUsage='Usage: /omniroute media video drilldown <handle> [--variant preview|standard|detail] [--start N] [--end N] [--limit 1-8] [--page N] | drilldown delete <handle>';
const drilldownVariants=['preview','standard','detail'] as const;
type DrilldownVariant=typeof drilldownVariants[number];
type DrilldownCommand=
  | {action:'get';handle:string;variant?:DrilldownVariant;start?:number;end?:number;limit?:number;page?:number}
  | {action:'delete';handle:string};

function validDrilldownHandle(value:unknown):value is string {
  return typeof value==='string' && DRILLDOWN_HANDLE_PATTERN.test(value);
}

function parseDrilldown(args:string):DrilldownCommand|undefined {
  const words=commandWords(args);
  if(!words || words[0]!=='drilldown' || words.length<2)return;
  if(words[1]==='delete'){
    return words.length===3 && validDrilldownHandle(words[2])?{action:'delete',handle:words[2]}:undefined;
  }
  const handle=words[1];
  if(!validDrilldownHandle(handle))return;
  let variant:DrilldownVariant|undefined,start:number|undefined,end:number|undefined,limit:number|undefined,page:number|undefined;
  for(let i=2;i<words.length;i+=2){
    const flag=words[i],value=words[i+1];
    if(!value)return;
    switch(flag){
      case '--variant':
      case '--tier':
        if(variant!==undefined || !drilldownVariants.includes(value as DrilldownVariant))return;
        variant=value as DrilldownVariant;break;
      case '--start':
        if(start!==undefined || !/^\d+(?:\.\d+)?$/.test(value))return;
        start=Number(value);break;
      case '--end':
        if(end!==undefined || !/^\d+(?:\.\d+)?$/.test(value))return;
        end=Number(value);break;
      case '--limit':
        if(limit!==undefined || !/^[1-8]$/.test(value))return;
        limit=Number(value);break;
      case '--page':
        if(page!==undefined || !/^(?:0|[1-9]\d{0,5})$/.test(value))return;
        page=Number(value);break;
      default:return;
    }
  }
  if(start!==undefined && end!==undefined && end<=start)return;
  return {action:'get',handle,variant,start,end,limit,page};
}

async function runDrilldown(op:Operation,command:DrilldownCommand):Promise<void> {
  if(op.hasSecret(command.handle) || privateVideoText(command.handle,[])){
    op.notify('Remove private identifiers or secrets from the video drill-down handle. No request sent.','warning');return;
  }
  if(command.action==='delete'){
    const ready=()=>canConfirmRemoteMutation(op);
    if(!ready()){op.notify('Delete video drill-down handles from the idle main OMP terminal outside plan mode. No request sent.','warning');return;}
    const approved=await op.confirm('Delete video bridge drill-down handle?',
      `Release cached video drill-down frames for handle ${op.safe(command.handle,256)} on the configured gateway.`);
    if(!ready() || approved!==true)return;
    try{
      const reply=asRecord(await op.request('video-bridge/drilldown',{method:'DELETE',query:{handle:command.handle},timeoutMs:statusTimeoutMs,maxBytes:64*1024},ready));
      if(!op.current() || op.signal.aborted)return;
      if(!reply || 'error' in reply || reply.allowed===false){op.notify('Video drill-down cleanup was not confirmed.','warning');return;}
      if(reply.removed===0 || reply.deleted===false){op.notify('Video drill-down handle not found or already expired.','warning');return;}
      if(reply.removed!==undefined && (typeof reply.removed!=='number' || !Number.isSafeInteger(reply.removed) || reply.removed<0)){
        op.notify('Video drill-down cleanup was not confirmed.','warning');return;
      }
      op.notify('Video drill-down handle deleted.','info');
    }catch(error){
      if(error instanceof GatewayError && error.code==='cancelled')throw error;
      if(op.current() && !op.signal.aborted){
        const msg=error instanceof GatewayError && error.status===404?'Video drill-down handle not found or already expired.':
          error instanceof GatewayError && (error.status===401 || error.status===403)?'Video drill-down cleanup is not authorized for this key.':
          'Video drill-down cleanup failed.';
        op.notify(msg,'warning');
      }
    }
    return;
  }
  const query:Record<string,string>={handle:command.handle,
    ...(command.variant?{variant:command.variant}:{}),...(command.start!==undefined?{start:String(command.start)}:{}),
    ...(command.end!==undefined?{end:String(command.end)}:{}),...(command.limit!==undefined?{limit:String(command.limit)}:{}),
    ...(command.page!==undefined?{page:String(command.page)}:{})};
  try{
    const root=asRecord(await op.request('video-bridge/drilldown',{method:'GET',query,maxBytes:MAX_DRILLDOWN_JSON_BYTES}));
    if(!op.current() || op.signal.aborted)return;
    if(!root || 'error' in root || root.allowed===false){op.notify('The gateway returned an invalid video drill-down response.','warning');return;}
    const frames=Array.isArray(root.frames)?root.frames:Array.isArray(root.data)?root.data:[];
    const rows:OperationReport['rows']=frames.slice(0,32).map((item,i)=>{
      const frame=asRecord(item);
      const ts=typeof frame?.timestampSeconds==='number' && Number.isFinite(frame.timestampSeconds)?`${frame.timestampSeconds}s`:
        typeof frame?.timestamp==='number' && Number.isFinite(frame.timestamp)?`${frame.timestamp}s`:
        typeof frame?.time==='number' && Number.isFinite(frame.time)?`${frame.time}s`:
        typeof frame?.index==='number' && Number.isSafeInteger(frame.index)?`#${frame.index}`:`#${i+1}`;
      const detail=typeof frame?.caption==='string'?op.safe(frame.caption,160):
        typeof frame?.mime_type==='string'?op.safe(frame.mime_type,64):
        typeof frame?.width==='number' && typeof frame?.height==='number'?`${frame.width}×${frame.height}`:'frame';
      return {cells:[ts,detail]};
    });
    const effectiveVariant=typeof root.variant==='string' && (drilldownVariants as readonly string[]).includes(root.variant)
      ?root.variant:command.variant;
    const effectivePage=typeof root.page==='number' && Number.isSafeInteger(root.page) && root.page>=0
      ?root.page:command.page;
    const durationSeconds=typeof root.durationSeconds==='number' && Number.isFinite(root.durationSeconds) && root.durationSeconds>=0
      ?root.durationSeconds:undefined;
    const hasMore=root.hasMore===true || root.has_more===true;
    const metaParts:string[]=[`Handle: ${op.safe(command.handle,120)}`];
    if(effectiveVariant)metaParts.push(`variant: ${effectiveVariant}`);
    if(effectivePage!==undefined)metaParts.push(`page: ${effectivePage}`);
    if(durationSeconds!==undefined)metaParts.push(`duration: ${durationSeconds}s`);
    metaParts.push(`hasMore: ${hasMore?'yes':'no'}`);
    const notes:string[]=[metaParts.join(' · ')];
    if(hasMore)notes.push(`More frames available; pass --page ${(effectivePage??0)+1}.`);
    notes.push('Frame image bytes are not displayed inline. Delete when finished with /omniroute media video drilldown delete <handle>.');
    await op.report({title:'omniroute · video bridge drill-down',headers:['Frame','Details'],rows,empty:'No frames returned for this drill-down window.',notes});
  }catch(error){
    if(error instanceof GatewayError && error.code==='cancelled')throw error;
    if(op.current() && !op.signal.aborted){
      const msg=error instanceof GatewayError && error.status===404?'Video drill-down handle not found, expired, or unsupported on this gateway.':
        error instanceof GatewayError && (error.status===401 || error.status===403)?'Video drill-down inspection is not authorized for this key.':
        'Video drill-down inspection failed.';
      op.notify(msg,'warning');
    }
  }
}
const falCategory=/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const falCursor=/^[A-Za-z0-9._~+/-]+={0,2}$/;
const falFieldName=/^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;
const falTransports=['direct','queue','stream','realtime','http-websocket'] as const;
const falFieldTypes:readonly string[]=['null','boolean','object','array','number','integer','string'];
const refund='Cancellation is not a refund.';
const cancelUsage='Usage: /omniroute media video cancel <job>. Use the gateway Fal queue job ID.';
const cancelBlocked='Cancel Fal jobs from the idle main OMP terminal outside plan mode. No request sent.';
async function cancelFal(op:Operation,id:string):Promise<void>{
  const ready=()=>canConfirmRemoteMutation(op);
  const warn=(text:string)=>{if(op.current() && !op.signal.aborted)op.notify(text+' '+refund,'warning');};
  if(op.hasSecret(id) || privateVideoText(id,[]))return warn(cancelUsage);
  if(!ready())return warn(cancelBlocked);
  const unknown='Fal cancellation was not confirmed. Check job status before trying again.';
  try{
    const approved=await op.confirm('Cancel a Fal video job?',
      `Ask OmniRoute to cancel Fal job ${id}. Work may already have run or incurred charges. ${refund}`);
    if(!ready())return warn(cancelBlocked);
    if(approved!==true)return warn('Fal cancellation not sent.');
    const target=remoteMonitorTarget(op,'video',id),release=holdRemoteCancellation(op,target);
    try{
      const reply=asRecord(await op.request(`fal/jobs/${id}`,{method:'DELETE',timeoutMs:statusTimeoutMs,maxBytes:64*1024},ready));
      if(!op.current() || op.signal.aborted)return;
      if(!reply || reply.id!==id || 'error' in reply || reply.allowed===false)return warn(unknown);
      switch(reply.status){
        case 'CANCELLED':
          reconcileRemoteCancellation(op,target,'cancelled');
          op.checkpoint?.('video',target,'cancelled');
          op.notify('Fal job cancelled. '+refund,'info');return;
        case 'CANCELLATION_REQUESTED':
          reconcileRemoteCancellation(op,target,'cancelling');
          op.checkpoint?.('video',target,'cancelling');
          return warn('Fal cancellation requested, but not confirmed.');
        case 'CLOSED':return warn('The Fal connection closed; queue cancellation was not confirmed.');
        default:return warn(unknown);
      }
    }finally{release();}
  }catch(error){
    if(error instanceof GatewayError){
      if(error.code==='cancelled')throw error;
      if(error.code==='config')return warn(cancelBlocked);
      switch(error.status){
        case 409:return warn('Remote cancellation is not available for this Fal job.');
        case 404:return warn('Fal job not found or Fal cancellation is unavailable on this gateway.');
        case 401:case 403:return warn('Fal cancellation is not authorized. Check the OmniRoute key and Fal connection.');
        case 429:return warn('Fal cancellation was rate limited. Check job status before trying again.');
      }
    }
    return warn(unknown);
  }
}

const invalidFalDiscovery='The gateway returned an invalid or oversized Fal discovery response.';
type FalDiscovery=
  | {action:'endpoints';q?:string;category?:string;limit:number;cursor?:string}
  | {action:'endpoint';id:string};
type SourceInput={prompt:string}|{file:string};
type OptionTokens=Partial<Record<typeof generationFlags[keyof typeof generationFlags],string>>;
type QueueCommand={action:'queue';id:string;connection?:string;input:FalInput;fromFile:boolean};
type Generation={action:'generate';id:string;filename:string;prompt:string;options?:VideoOptions};
type Command=Generation|QueueCommand|{action:'poll';id:string;filename:string};
type Parsed=Exclude<Command,QueueCommand|Generation>|
  (Generation & {tokens?:OptionTokens})|{action:'queue';id:string;connection?:string;source:SourceInput}|
  {action:'recover';id:string;source:SourceInput}|{action:'models'};
interface LostReceipt {
  source:WeakRef<object>;
  endpoint:string;
  connection:string;
  idempotencyKey:string;
  binding:Buffer;
  fromFile:boolean;
  expires:number;
  requestId?:string;
  busy:boolean;
}
interface Submission {
  idempotencyKey:string;
  recovery?:{previousId?:string};
  offer?:(requestId?:string)=>string;
}
type VideoItem=Parameters<typeof saveVideo>[5];
type Notice=[message:string,type:'info'|'warning'|'error',outcome?:'recovery-budget-denied',card?:ResultCardDetails];
interface CardClock {startedAt:number;privateValues:string[]}

function videoModelId(value:unknown):value is string {
  return isModelId(value) && /^[\w-][\w.@:+-]*(?:\/[\w-][\w.@:+-]*)*$/.test(value);
}


function validEndpoint(id:unknown):id is string{
  return typeof id==='string' && id.length<=300 && /^[\w-]+(?:\/[\w.-]+)+$/.test(id) && !id.split('/').some(part=>part==='.' || part==='..');
}

function validFalCursor(value:unknown):value is string{
  return typeof value==='string' && value.length<=512 && falCursor.test(value);
}

function parseFalDiscovery(args:string):FalDiscovery|undefined{
  const words=commandWords(args);
  if(!words)return;
  const action=words[0];
  if(action==='endpoint')return words.length===2 && validEndpoint(words[1])?{action,id:words[1]}:undefined;
  if(action!=='endpoints')return;
  let category:string|undefined,cursor:string|undefined,limit:number|undefined,options=true;
  const query:string[]=[];
  for(let i=1;i<words.length;i++){
    const word=words[i];
    if(!word)return;
    if(options && word==='--'){options=false;continue;}
    if(!options || !word.startsWith('--')){query.push(word);continue;}
    if(query.length)return;
    const value=words[++i];
    if(!value)return;
    switch(word){
      case '--category':
        if(category!==undefined || !falCategory.test(value))return;
        category=value;break;
      case '--limit':
        if(limit!==undefined || !/^[1-9]\d?$/.test(value) || Number(value)>50)return;
        limit=Number(value);break;
      case '--cursor':
        if(cursor!==undefined || !validFalCursor(value))return;
        cursor=value;break;
      default:return;
    }
  }
  const q=query.length?query.join(' ').trim():undefined;
  if(q!==undefined && (!q || q.length>256))return;
  return {action,q,category,limit:limit??20,cursor};
}

function privateFalValue(op:Operation,value:string):boolean{
  return privateVideoText(value,[]) || op.hasSecret(value);
}

function safeFalValue(op:Operation,value:string,max:number):boolean{
  return !privateFalValue(op,value) && op.safe(value,max)===value;
}

function falMetadataCells(op:Operation,metadata:Record<string,unknown>|undefined):[string,string]{
  const category=metadata?.category,kind=metadata?.kind;
  return [typeof category==='string' && falCategory.test(category) && safeFalValue(op,category,64)?category:'—',
    (kind==='inference' || kind==='training') && safeFalValue(op,kind,9)?kind:'—'];
}

function falFieldType(schema:unknown):string{
  const type=asRecord(schema)?.type;
  if(typeof type==='string' && falFieldTypes.includes(type))return type;
  if(Array.isArray(type) && type.length && type.every(item=>typeof item==='string' && falFieldTypes.includes(item)))
    return falFieldTypes.filter(item=>type.includes(item)).join(' | ');
  return 'unknown';
}

function appendFalFields(op:Operation,details:string[],transport:string,inputs:Record<string,unknown>):void{
  const heading=details.length;
  details.push(`Input fields (${transport}):`);
  for(const name in inputs){
    if(!Object.hasOwn(inputs,name) || !falFieldName.test(name) || !safeFalValue(op,name,64))continue;
    if(details.length-heading>20){details[heading]=`Input fields (${transport}; first 20 shown):`;return;}
    details.push(`${name}: ${falFieldType(inputs[name])}`);
  }
  if(details.length===heading+1)details[heading]+=' none listed';
}

function falDiscoveryReport(op:Operation,command:FalDiscovery,payload:unknown):OperationReport{
  const root=asRecord(payload);
  const invalid=()=>new GatewayError(invalidFalDiscovery,'invalid-shape');
  if(!root || Object.hasOwn(root,'error') || root.allowed===false)throw invalid();
  if(command.action==='endpoints'){
    const {models,has_more:hasMore,next_cursor:cursor}=root;
    if(!Array.isArray(models) || models.length>command.limit || typeof hasMore!=='boolean' || hasMore && typeof cursor!=='string')throw invalid();
    const rows:OperationReport['rows']=[],seen=new Set<string>();
    for(const item of models){
      const model=asRecord(item);
      if(!model)continue;
      const id=model.endpoint_id;
      if(!validEndpoint(id) || seen.has(id) || !safeFalValue(op,id,300))continue;
      seen.add(id);
      rows.push({cells:[id,...falMetadataCells(op,asRecord(model.metadata))]});
    }
    if(models.length && !rows.length)throw invalid();
    const report:OperationReport={title:'Fal endpoints',headers:['Endpoint ID','Category','Kind'],rows,empty:'No matching Fal endpoints.'};
    if(hasMore)report.notes=[validFalCursor(cursor) && safeFalValue(op,cursor,512)
      ?`Next page: use --cursor ${cursor} with the same filters and limit.`
      :'More endpoints are available, but the gateway cursor cannot be displayed safely.'];
    return report;
  }
  const capabilities=asRecord(root.capabilities),inputs=asRecord(capabilities?.inputs),transports=asRecord(capabilities?.transports);
  if(root.endpoint_id!==command.id || !safeFalValue(op,command.id,300) || !capabilities || !inputs || !transports ||
    capabilities.verification!=='schema-validated' || falTransports.some(transport=>typeof transports[transport]!=='boolean'))throw invalid();
  const details:string[]=[];
  appendFalFields(op,details,'direct',inputs);
  const transportInputs=asRecord(capabilities.transport_inputs);
  for(const transport of ['stream','realtime'] as const){
    const fields=asRecord(asRecord(transportInputs?.[transport])?.inputs);
    if(transports[transport] && fields)appendFalFields(op,details,transport,fields);
  }
  return {title:'Fal endpoint',headers:['Endpoint ID','Category','Kind','Transports','Verification'],rows:[{
    cells:[command.id,...falMetadataCells(op,capabilities),falTransports.filter(transport=>transports[transport]).join(', ')||'—','schema-validated'],details,
  }]};
}

function falDiscoveryFailure(command:FalDiscovery,error:unknown):string|undefined{
  if(error instanceof GatewayError){
    if(error.code==='cancelled')return;
    if(error.code==='timeout' || error.status===408 || error.status===504)return 'Fal discovery timed out.';
    switch(error.status){
      case 400:case 422:return 'Fal discovery rejected the query or endpoint definition.';
      case 401:case 403:return 'Fal discovery is not authorized. Check the OmniRoute key and Fal connection.';
      case 404:return command.action==='endpoints'?'Fal endpoint discovery is unavailable on this gateway.':
        'Fal endpoint not found, or Fal endpoint discovery is unavailable.';
      case 429:return 'Fal discovery is rate limited. Try again later.';
    }
    switch(error.code){
      case 'too-large':case 'too-deep':case 'invalid-json':case 'invalid-shape':return invalidFalDiscovery;
      case 'config':return 'Fal discovery could not be sent. Check the OmniRoute configuration.';
    }
  }
  return 'Fal discovery failed. Check the gateway and Fal connection.';
}

async function discoverFal(op:Operation,command:FalDiscovery):Promise<void>{
  const detail=command.action==='endpoint';
  const query:Record<string,string>=detail?{endpoint_id:command.id}:{
    ...(command.q!==undefined?{q:command.q}:{}),...(command.category!==undefined?{category:command.category}:{}),
    limit:String(command.limit),...(command.cursor!==undefined?{cursor:command.cursor}:{}),
  };
  if(!op.current() || op.signal.aborted)return;
  if(Object.values(query).some(value=>privateFalValue(op,value))){
    op.notify('Remove private identifiers or secrets from the Fal discovery arguments. No request sent.','warning');return;
  }
  let report:OperationReport;
  try{
    const payload=await op.request('fal/models',{query,maxBytes:(detail?2:1)*1024*1024});
    if(!op.current() || op.signal.aborted)return;
    report=falDiscoveryReport(op,command,payload);
  }catch(error){
    if(op.current() && !op.signal.aborted){
      const message=falDiscoveryFailure(command,error);
      if(message)op.notify(message,'warning');
    }
    return;
  }
  await op.report(report);
}
function structuredVideo(input:Record<string,unknown>):Parsed|undefined{
  const {action,model,output,endpoint,prompt,input_file:file}=input;
  const fields=Object.values(generationFlags);
  if(action==='queue'){
    if(!validEndpoint(endpoint) || model!==undefined || output!==undefined || fields.some(key=>input[key]!==undefined))return;
    if(file!==undefined){
      if(prompt!==undefined || typeof file!=='string' || file.length>512 || !/\.json$/i.test(file) || /[\p{Cc}\p{Cf}]/u.test(file))return;
      return {action,id:endpoint,source:{file}};
    }
    if(mediaText(prompt))return {action,id:endpoint,source:{prompt}};
    return;
  }
  if(action!=='generate' || !videoModelId(model) || typeof output!=='string' || !mediaText(prompt) || endpoint!==undefined || file!==undefined)return;
  const tokens:OptionTokens={};
  let length=prompt.length+model.length+output.length;
  for(const key of fields){
    const value=input[key];if(value===undefined)continue;
    if(typeof value!=='string' && !(typeof value==='number' && (key==='duration'||key==='seed')))return;
    const text=String(value);length+=text.length;tokens[key]=text;
  }
  if(length<=maxCommandLength)return {action,id:model,filename:output,prompt,...(Object.keys(tokens).length?{tokens}:{})};
}

function parseSource(rest:string):SourceInput|undefined {
  if(/^--(?:\s|$)/.test(rest)){
    const prompt=rest.slice(2).trimStart();
    return prompt?{prompt}:undefined;
  }
  if(!/^--input(?:\s|=|$)/.test(rest))return {prompt:rest};
  const value=/^--input\s+(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"']+))$/.exec(rest);
  if(value)return {file:value[1]??value[2]??value[3]};
}

function parseGeneration(id:string,filename:string,rest:string):Parsed|undefined {
  const tokens:OptionTokens={};
  while(rest.startsWith('--')){
    if(/^--(?:\s|$)/.test(rest)){rest=rest.slice(2).trimStart();break;}
    const flag=/^(--[\w-]+)(?:\s+|=)/.exec(rest);
    if(!flag || !Object.hasOwn(generationFlags,flag[1]))return;
    const field=generationFlags[flag[1] as keyof typeof generationFlags];
    if(tokens[field]!==undefined)return;
    const value=/^(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"']+))(?=\s|$)/.exec(rest.slice(flag[0].length));
    if(!value || value[3]?.startsWith('--'))return;
    tokens[field]=value[1]??value[2]??value[3];
    rest=rest.slice(flag[0].length+value[0].length).trimStart();
  }
  if(rest)return {action:'generate',id,filename,prompt:rest,...(Object.keys(tokens).length?{tokens}:{})};
}

function parseCommand(args:string):Parsed|undefined {
  // A recovery handle can be longer than the original connection and endpoint.
  if(args.length>maxCommandLength+recoveryPrefixLength || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(args))return;
  const line=args.trim();
  if(!line || line==='models')return {action:'models'};
  const match=/^(generate|queue|queue-recoverable|recover|poll)\s+(\S+)\s+(.+)$/s.exec(line);
  if(!match)return;
  const [,action,id,rest]=match;
  if(action==='recover'){
    const source=parseSource(rest);
    return /^vr:[0-9a-f-]{36}$/.test(id) && source?{action,id,source}:undefined;
  }
  if(args.length>maxCommandLength)return;
  if(action==='poll')return jobId.test(id) && !/\s/.test(rest)?{action,id,filename:rest}:undefined;
  if(action==='queue' || action==='queue-recoverable'){
    const pinned=action==='queue-recoverable'?/^(\S+)\s+(.+)$/s.exec(rest):undefined;
    if(action==='queue-recoverable' && (!pinned || !/^[\w-]{1,100}$/.test(id)))return;
    const endpoint=pinned?.[1]??id;
    if(!validEndpoint(endpoint))return;
    const source=parseSource(pinned?.[2]??rest);
    if(source)return {action:'queue',id:endpoint,source,connection:pinned?id:undefined};
    return;
  }
  const output=/^(\S+)\s+(.+)$/s.exec(rest);
  if(output && videoModelId(id))return parseGeneration(id,output[1],output[2]);
}

function completeVideo(prefix:string) {
  const input=prefix.trimStart();
  if(input.length>maxCommandLength || /[\p{Cc}\p{Cf}]/u.test(input) || privateVideoText(input,[]))return null;
  const args=input.split(/\s+/),partial=args.pop()!;
  const head=input.slice(0,input.length-partial.length);
  let choices:readonly string[];
  if(!args.length)choices=videoVerbs;
  else if((args[0]==='queue' || args[0]==='recover') && args.length===2 || args[0]==='queue-recoverable' && args.length===3)choices=['--input'];
  else if(args[0]==='generate' && args.length>=3 && !args.slice(3).includes('--')){
    const remaining=head.replace(/^generate\s+\S+\s+\S+\s+/, '');
    if(!/^(?:(?:--[\w-]+)(?:\s+|=)(?:"[^"\r\n]+"|'[^'\r\n]+'|[^\s"']+)\s+)*$/.test(remaining))return null;
    choices=Object.keys(generationFlags).filter(flag=>!args.some(token=>token===flag || token.startsWith(`${flag}=`)));
  }else return null;
  const matches=choices.filter(choice=>choice.startsWith(partial)).map(choice=>({label:choice,value:head+choice}));
  return matches.length?matches:null;
}

function videoItem(value:unknown):VideoItem|undefined {
  const item=asRecord(value);
  if(!item || (item.b64_json===undefined && item.url===undefined))return;
  const {b64_json,url,format}=item;
  if((b64_json!==undefined && url!==undefined) || (format!==undefined && typeof format!=='string')){
    throw new GatewayError('Invalid omniroute video source','invalid-shape');
  }
  if(typeof b64_json==='string' && b64_json)return {b64_json,format};
  if(typeof url!=='string' || !url)throw new GatewayError('Missing omniroute video source','invalid-shape');
  const match=embeddedVideo.exec(url);
  if(!match)return {url,format};
  const mimeFormat=match[1].toLowerCase();
  if(format!==undefined && format!==mimeFormat)throw new GatewayError('Inconsistent omniroute video format','invalid-shape');
  return {b64_json:url.slice(match[0].length),format:mimeFormat};
}

// Fal retains the provider-native output and indexes all URLs, including previews and unrelated files.
function falVideo(result:Record<string,unknown>):VideoItem|undefined {
  const output=asRecord(result.output);
  const video=output?.video ?? output?.video_url ?? (Array.isArray(output?.videos)?output.videos[0]:undefined);
  const direct=videoItem(typeof video==='string'?{url:video}:video);
  if(direct)return direct;
  if(!Array.isArray(result.artifacts))return;
  for(const value of result.artifacts){
    const artifact=asRecord(value);
    if(!artifact)continue;
    if(artifact.content_type==='video/mp4' || artifact.content_type==='video/webm' ||
      artifact.format==='mp4' || artifact.format==='webm' ||
      (typeof artifact.path==='string' && /\.videos?(?:\[\d+\])?$/.test(artifact.path)) ||
      (typeof artifact.url==='string' && (embeddedVideo.test(artifact.url) || /\.(mp4|webm)(?:[?#]|$)/i.test(artifact.url)))){
      const item=videoItem(artifact);
      if(item)return item;
    }
  }
}

function safeReference(value:unknown,key:string,prompt:string):value is string {
  return typeof value==='string' && jobId.test(value) && !value.includes(key.trim()) && !key.includes(value) && !/^sk-/i.test(value) &&
    !prompt.includes(value) && !(prompt.length>=8 && value.includes(prompt));
}

function safeFalReference(value:unknown,key:string,input:string,secrets:readonly (string|undefined)[]):string|undefined {
  const id=localFalId(value,key,input);
  if(id && !privateVideoText(id,secrets))return id;
}

function uncertainSubmission({receipt,requestId,status}:{receipt?:string;requestId?:string;status?:number},submission?:Submission):Notice {
  const http=status?` (HTTP ${status})`:'';
  const body=receipt?` (receipt ID: ${receipt})`:'';
  const header=requestId && requestId!==receipt?` (request reference: ${requestId})`:'';
  let message=`Fal submission outcome unknown${http}${body}${header}. You may have been charged. Do not resubmit; check with the gateway operator.`;
  const previous=submission?.recovery?.previousId;
  if(previous && previous!==requestId && previous!==receipt)message+=` Original request reference: ${previous}.`;
  if(!receipt && submission?.offer)message+=submission.offer(requestId);
  return [message,'warning'];
}

function failedDelivery(reason:string,reference?:string):string {
  const id=reference?` (request_id: ${reference})`:'';
  return `${reason} You may have been charged. Do not resubmit; contact the gateway operator or provider${id}.`;
}

function failure(error:unknown,saving:boolean,action:Command['action']):string {
  if(error instanceof UnsupportedVideoUrl)return 'Unsupported video URL. External results cannot be downloaded.';
  if(error instanceof GatewayError){
    if(error.code==='timeout')return saving?'omniroute video download or save timed out.':'omniroute video request timed out.';
    if(error.code==='too-large')return 'The omniroute video response exceeded the size limit.';
    if(error.code==='http'){
      if(error.policyCode)return `${error.message.replace(/^OmniRoute\b/,'omniroute')}.`;
      const hint=error.status===undefined?undefined:specialtyPermissionMessage(error.status,
        saving || action==='poll'?'operation':'model',undefined,error.serviceCode,error.reason);
      if(hint)return hint;
      if(!saving && action==='generate' && error.status===499)
        return 'The wait for video generation was interrupted (HTTP 499); the provider job may still be running.';
      if(!saving && error.status===404 && action!=='generate')return 'Fal job or route not found. Check the job ID and whether the gateway enables native Fal.';
      return `omniroute video request failed (HTTP ${error.status}).`;
    }
  }
  if(!saving)return 'omniroute video request failed.';
  return action==='poll'?'Could not save the video. Repeat the poll with a new filename matching the MP4 or WebM result.':
    'Could not save the generated video.';
}

async function readyForOutput(ctx:ExtensionContext,command:Exclude<Command,{action:'queue'}>,directory:string,current:()=>boolean):Promise<boolean> {
  if(command.action==='generate'){
    try {await preflightVideoOutput(ctx.cwd,directory);}
    catch {
      if(current())ctx.ui.notify('Cannot safely save video in the current directory. Choose a private, writable directory supporting hard links. No request sent.','error');
      return false;
    }
    if(!current())return false;
  }
  // Check the destination last, including dangling symlinks. Publication remains exclusive.
  try {
    await lstat(join(directory,command.filename));
  } catch(error){
    if(error instanceof Error && 'code' in error && error.code==='ENOENT')return true;
    if(current())ctx.ui.notify('Could not check the video output. Check current directory permissions.','error');
    return false;
  }
  if(current())ctx.ui.notify('Video output already exists. Choose a new filename.','warning');
  return false;
}

async function runVideo(command:Command,config:Config,key:string,fetchImpl:typeof fetch,downloadFetch:typeof fetch,
  directory:string,current:()=>boolean,secrets:readonly (string|undefined)[],submission?:Submission,signal?:AbortSignal,
  publication?:MediaDelivery,clock?:CardClock,markSubmission?:Operation['markSubmission']):Promise<Notice|undefined> {
  let saving=false,cleanupWarning=false,dispatched=false;
  let reference:string|undefined;
  const falInput=command.action==='queue'?(command.fromFile?JSON.stringify(command.input):command.input.prompt):'';
  const card=(status:ResultStatus,id?:string,bytes?:number):ResultCardDetails|undefined=>{
    if(!clock)return;
    return {kind:command.action==='generate'?'video':'falVideo',status,
      ...(command.action==='poll'?{}:{modelId:command.id}),
      ...(id?{receiptId:credentialDigest(key,config.baseUrl,id).slice(0,12)}:{}),
      ...(bytes!==undefined && command.action!=='queue'?{path:`./${command.filename}`,bytes}:{}),
      elapsedMs:Math.max(0,Math.round(performance.now()-clock.startedAt))};
  };
  try {
    // Ordinary generation polls at the gateway; its provider request_id is not a native Fal job.
    const {payload,falRequestId,headers}=command.action==='generate'?
      await requestGateway(config,'video',key,(input,init)=>{
        // Only the transport boundary is past all local preflight checks.
        dispatched=true;
        return fetchImpl(input,init);
      },{body:{model:command.id,prompt:command.prompt,response_format:'b64_json',...command.options},timeoutMs:generationMinutes*60_000,signal}):
      command.action==='queue'?
        await requestGateway(config,'falSubmit',key,fetchImpl,{idempotencyKey:submission?.idempotencyKey,signal,
          body:{endpoint_id:command.id,connection_id:command.connection,transport:'queue',input:command.input}}):
        await requestGateway(config,'falStatus',key,fetchImpl,{jobId:command.id,signal});
    if(command.action!=='poll')markSubmission?.('received');
    const result=asRecord(payload);
    const first=command.action==='generate' && Array.isArray(result?.data)?asRecord(result.data[0]):undefined;
    const generationStatus=typeof first?.status==='string'?first.status.toUpperCase():'';
    if(clock){
      for(const value of [headers.get('x-omniroute-request-id'),headers.get('x-request-id'),falRequestId,
        result?.id,result?.request_id,result?.response_id,result?.connection_id,result?.account_id,result?.provider_id,
        first?.id,first?.request_id,first?.response_id,submission?.idempotencyKey,submission?.idempotencyKey.slice(4),
        submission?.recovery?.previousId,command.action==='queue'?command.connection:undefined]){
        if(typeof value==='string' && value)clock.privateValues.push(value);
      }
    }
    if(command.action!=='poll' && !submission?.recovery)publication?.charge(payload,command.action==='generate'?headers:undefined);
    let item:VideoItem|undefined;
    if(command.action==='generate'){
      if(failed.includes(generationStatus))return ['Video generation failed or was cancelled.','error',undefined,
        result?.allowed===false || result?.error?undefined:card(generationStatus==='CANCELLED'||generationStatus==='CANCELED'?'cancelled':'failed')];
      saving=true;
      item=videoItem(first);
      const requestId=first?.request_id;
      if(safeReference(requestId,key,command.prompt) && !privateVideoText(requestId,secrets) &&
        !command.options?.negative_prompt?.includes(requestId))reference=requestId;
      if(!item && (!generationStatus || pending.includes(generationStatus)) && reference){
        return [`Video pending (callback-only request_id: ${reference}). Check with the provider; this is not a pollable Fal job.`,'warning'];
      }
    } else {
      const status=typeof result?.status==='string'?result.status.toUpperCase():'';
      let id:string;
      if(command.action==='queue'){
        const requestId=safeFalReference(falRequestId,key,falInput,secrets);
        const candidate=safeFalReference(result?.id,key,falInput,secrets);
        const receipt=candidate===command.connection || candidate===submission?.idempotencyKey.slice(4)?undefined:candidate;
        if(result?.allowed===false || failed.includes(status) && !receipt)return uncertainSubmission({receipt,requestId});
        const previous=submission?.recovery?.previousId;
        if(!receipt || (requestId && requestId!==receipt) || (previous && previous!==receipt) || result?.error){
          return uncertainSubmission({receipt,requestId},submission);
        }
        id=receipt;
      } else {
        if(!current())return;
        if(result?.id!==command.id)return ['Invalid Fal job receipt. Check the gateway before submitting again.','error'];
        id=command.id;
      }
      if(pending.includes(status) || failed.includes(status) || status==='COMPLETED')publication?.status(id,status);
      if(failed.includes(status))return ['Fal video job failed or was cancelled.','error',undefined,
        result?.allowed===false?undefined:card(status==='CANCELLED'||status==='CANCELED'?'cancelled':'failed',id)];
      if(status==='SUBMISSION_UNKNOWN')return uncertainSubmission({receipt:id});
      if(status==='SUBMITTED')return [`Fal job ${id} was submitted, but tracking is incomplete. Do not resubmit; check with the gateway operator.`,'warning'];
      if(!pending.includes(status) && status!=='COMPLETED'){
        return command.action==='queue'?uncertainSubmission({receipt:id}):['Unrecognized Fal job status. Check the gateway.','error'];
      }
      if(command.action==='queue'){
        const state=status==='COMPLETED'?'completed':'pending';
        return [`Fal video ${state}. Run /omniroute media video poll ${id} ${filenameHint}`,'info',undefined,
          status==='COMPLETED'?card('completed',id):undefined];
      }
      if(status!=='COMPLETED')return ['Fal video still pending. Run the same poll command again later.','info'];
      if(result)item=falVideo(result);
      saving=true;
    }
    if(!current())return command.action==='generate'?[failedDelivery('Video delivery was cancelled because the session or provider changed.'),'warning']:undefined;
    if(!item){
      if(command.action==='generate')publication?.undelivered();
      const reason='omniroute returned no usable video.';
      return [command.action==='generate'?failedDelivery(reason,reference):`${reason} Check the Fal job with the gateway operator.`,'error'];
    }
    if(command.action==='generate')markSubmission?.('saving');
    const bytes=await saveVideo(config,key,downloadFetch,directory,command.filename,item,signal,()=>{cleanupWarning=true;},current,
      publication?proof=>publication.saved('video',command.filename,proof):undefined);
    if(command.action==='generate')markSubmission?.('saved');
    if(command.action==='poll')publication?.status(command.id,'saved');
    const saved=`Saved ${command.filename.includes(key)?'video':command.filename} (${bytes} bytes).`;
    const completed=result?.allowed===false || result?.error || (generationStatus && generationStatus!=='COMPLETED')?undefined:
      card('completed',command.action==='poll'?command.id:undefined,bytes);
    return cleanupWarning?[`${saved} Temporary file cleanup was incomplete. Do not resubmit.`,'warning',undefined,completed]:
      [saved,'info',undefined,completed];
  } catch(error){
    if(command.action==='queue' && error instanceof FalSubmissionError){
      return uncertainSubmission({requestId:safeFalReference(error.requestId,key,falInput,secrets),status:error.status},submission);
    }
    let message=failure(error,saving,command.action);
    // A download refusal is not a generation refusal. A proxy error or a
    // malformed success can also follow a charge, even without a receipt.
    const refused=!saving && error instanceof GatewayError && error.code==='http' &&
      error.status!==undefined && [401,403,404,422,429].includes(error.status);
    if(command.action==='queue'){
      // Native Fal's recognized budget rejections precede dispatch, but
      // do not establish the outcome of an earlier request.
      const budgetDenied=error instanceof GatewayError && !!error.policyCode;
      if(budgetDenied)message+=` Fal ${submission?.recovery?'recovery':'submission'} was blocked before dispatch.`;
      if(submission?.recovery && (budgetDenied || refused)){
        const previous=submission.recovery.previousId;
        return [`${message} The original Fal submission outcome is still unknown. You may have been charged. Do not resubmit; check with the gateway operator.${previous?` Original request reference: ${previous}.`:''}`,
          'warning',budgetDenied?'recovery-budget-denied':undefined];
      }
    }
    if(command.action==='generate' && dispatched && !refused){
      const status=error instanceof GatewayError?error.status:undefined;
      if(saving)publication?.undelivered();
      else if(status!==499 && (cheaperInferenceVideo.test(command.id) || status!==400 && geminiOmniVideo.test(command.id)))
        message+=' The generation outcome is unknown. The provider may still be running after the local wait ends.';
    }
    if((dispatched && !refused) || error instanceof UnsupportedVideoUrl)message=failedDelivery(message,reference);
    return [cleanupWarning?`${message} Temporary file cleanup was incomplete.`:message,'error'];
  }
}

export function registerVideo({pi,add}:ActionHost,config:Config,fetchImpl:typeof fetch,
  wireSessionId:(ctx:ExtensionContext)=>string|undefined,catalog:((ctx:ExtensionContext)=>Catalog|undefined)|undefined,
  sourceWitness:(ctx:ExtensionContext)=>object|undefined,ownsCatalog?:(key:string)=>boolean,
  spendGuard?:MediaGuard,foreground?:(ctx:ExtensionContext,work:(op:Operation)=>Promise<void>)=>Promise<void>,
  background?:MediaBackground,observe?:MediaObserver,resultCards?:ResultCardEmitter,
  liveConfig?:()=>Config):NativeAction {
  const activeConfig=()=>liveConfig?.()??config;
  const limits=`Providers may return external URLs that cannot be downloaded even if you are charged. 64 MiB JSON limit (under 48 MiB inline video after base64 encoding), 64 MiB download limit. Generation: ${generationMinutes} min. Fal requests and download/save each use OMNIROUTE_TIMEOUT_MS (${config.timeoutMs} ms).`;
  const usage=`Usage: /omniroute media video models | generate <model-id> ${filenameHint} [options] <prompt> | queue <fal-endpoint> <prompt|--input file.json> | poll <job-id> ${filenameHint} | queue-recoverable <connection-id> <fal-endpoint> <prompt|--input file.json> | recover <recovery-reference> <same input> | watch <job> | cancel <job> | drilldown <handle> [options] | drilldown delete <handle> | ${falDiscoveryUsage.endpoints} | ${falDiscoveryUsage.endpoint}. Paid actions require TUI confirmation. Recovery may submit a new paid job. ${limits}`;
  const foregroundOnly='Use --background with generate or queue in a host with native jobs.';
  const receipts=new Map<string,LostReceipt>();
  let form:AbortController|undefined;
  const unavailable='Recovery reference unavailable, expired or not valid for this request. No request sent. Check with the gateway operator.';
  const unverified='Could not verify the omniroute provider and key. No request sent.';
  const staleCatalog='The current video model catalog is unavailable for this credential. Refresh omniroute and try again. No request sent.';
  let outstanding=0,transition=0;
  function invalidate(){
    // OMP can spend time tearing down the old session before either ID changes.
    transition++;
    receipts.clear();
    form?.abort();
  }
  function guard(){
    if(outstanding>0)return {cancel:true};
    invalidate();
  }
  pi.on('session_before_shutdown',invalidate);
  pi.on('session_shutdown',invalidate);
  pi.on('session_clear',invalidate);
  pi.on('session_before_switch',guard);
  pi.on('session_before_branch',guard);
  pi.on('session_before_tree',guard);
  add('media video',{description:'Browse Fal endpoints, generate video, or manage Fal queue jobs',getArgumentCompletions:completeVideo,
    handler:async(args,ctx)=>{
      if(typeof ctx.ui?.notify!=='function')return;
      const target=/^watch\s+(\S+)$/.exec(args.trim())?.[1];
      if(isFalJobId(target) && foreground && (!ctx.agent || ctx.agent.kind==='main'))return foreground(ctx,op=>watchFal(op,target));
      const deferred=/^--background\s+/.test(args.trim());
      const input=deferred?args.trim().replace(/^--background\s+/,''):args;
      if(/^cancel(?:\s|$)/.test(input.trimStart())){
        if(deferred)return ctx.ui.notify(foregroundOnly+' '+refund,'warning');
        const tokens=commandWords(input),id=tokens?.[1];
        if(tokens?.length!==2 || !isFalJobId(id))return ctx.ui.notify(cancelUsage+' '+refund,'warning');
        if(!foreground)return ctx.ui.notify('Fal commands require an active OmniRoute session. No request sent. '+refund,'warning');
        return foreground(ctx,op=>cancelFal(op,id));
      }
      if(/^drilldown(?:\s|$)/.test(input.trimStart())){
        if(deferred)return ctx.ui.notify(foregroundOnly,'warning');
        const parsedDrilldown=parseDrilldown(input);
        if(!parsedDrilldown)return ctx.ui.notify(drilldownUsage,'warning');
        if(!foreground)return ctx.ui.notify('Video bridge drill-down requires an active OmniRoute session. No request sent.','warning');
        if(ctx.agent && ctx.agent.kind!=='main')return ctx.ui.notify('Video commands require the main OMP session. No request sent.','warning');
        return foreground(ctx,op=>runDrilldown(op,parsedDrilldown));
      }
      const discovery=/^(endpoints|endpoint)(?=\s|$)/.exec(input.trimStart())?.[1];
      if(discovery==='endpoints' || discovery==='endpoint'){
        if(deferred)return ctx.ui.notify(foregroundOnly,'warning');
        const selected=parseFalDiscovery(input);
        if(!selected)return ctx.ui.notify(`Usage: /omniroute media video ${falDiscoveryUsage[discovery]}`,'warning');
        if(!foreground)return ctx.ui.notify('Fal commands require an active OmniRoute session. No request sent.','warning');
        if(ctx.agent && ctx.agent.kind!=='main')return ctx.ui.notify('Video commands require the main OMP session. No request sent.','warning');
        return foreground(ctx,op=>discoverFal(op,selected));
      }
      let parsed:Parsed|undefined;
      if(input.trim()==='form'){
        if(form)return ctx.ui.notify('A video form is already open.','warning');
        form=new AbortController();
        try{
          const data=await mediaForm(ctx,videoDescriptor,form.signal);
          if(!data)return;
          parsed=structuredVideo(data);
        }finally{form=undefined;}
      }else parsed=parseCommand(input);
      if(!parsed)return ctx.ui.notify(usage,'warning');
      if(deferred){
        if(!background || parsed.action!=='generate' && parsed.action!=='queue')return ctx.ui.notify(foregroundOnly,'warning');
        const selected=parsed;
        return background(ctx,op=>run(ctx,selected,op));
      }
      return run(ctx,parsed);
    },
  });
  return {...videoDescriptor,async run(op,input){
    const parsed=structuredVideo(input);
    if(!parsed){op.notify('Choose a valid generation model and filename, or an explicit Fal endpoint and one input.','warning');return;}
    await run(op.ctx,parsed,op);
  }};
  async function run(ctx:ExtensionContext,parsed:Parsed,op?:Operation){
      const paid=parsed.action!=='poll';
      const notify=op?op.notify:ctx.ui.notify.bind(ctx.ui);
      if(ctx.agent && ctx.agent.kind!=='main')return ctx.ui.notify('Video commands require the main OMP session. No request sent.','warning');
      if(parsed.action==='models' && !catalog)return ctx.ui.notify(usage,'info');
      if(paid){
        // ACP can confirm via RPC but sends notifications only to its debug log.
        if(ctx.mode!=='tui' || ctx.hasUI!==true || !op && typeof ctx.ui.confirm!=='function'){
          return ctx.ui.notify('Open the main TUI to browse or submit video requests. Paid requests require confirmation and a visible receipt. No request sent.','warning');
        }
      }
      const currentConfig=activeConfig();
      const cwd=ctx.cwd,baseUrl=currentConfig.baseUrl,registry=ctx.modelRegistry;
      const started=transition,session=ctx.sessionManager.getSessionId();
      const cardConfig=op?.config??currentConfig;
      const canCard=!op?.fromTool && cardConfig.resultCards==='on' && !cardConfig.noLog && !!(op?op.resultCard:resultCards) &&
        !!session && ctx.hasUI===true && ctx.mode==='tui';
      const cardBranch=canCard?branchRevision(ctx):undefined;
      const generation=registry.authStorage?.credentials?.generation;
      // A resolver returning undefined means provider-wide auth, never a transcript pin.
      const wireId=wireSessionId(ctx),source=sourceWitness(ctx);
      const candidate=parsed.action==='recover'?receipts.get(parsed.id):undefined;
      if(parsed.action==='recover' && (!candidate || candidate.busy || Date.now()>=candidate.expires ||
        candidate.source.deref()!==source || candidate.fromFile!==('file' in parsed.source)))return ctx.ui.notify(unavailable,'warning');
      const recovery=parsed.action==='recover' && candidate?{handle:parsed.id,ticket:candidate}:undefined;
      // OMP snapshots ctx.cwd when creating the command context; /move updates the session manager.
      const current=()=>started===transition && (!op || !op.signal.aborted && op.current()) && activeConfig().baseUrl===baseUrl && registry===ctx.modelRegistry &&
        session===ctx.sessionManager.getSessionId() && wireId===wireSessionId(ctx) && cwd===ctx.cwd &&
        (typeof ctx.sessionManager.getCwd!=='function' || cwd===ctx.sessionManager.getCwd());
      const authorized=()=>current() && (!ctx.agent || ctx.agent.kind==='main') &&
        (!paid || ctx.mode==='tui' && ctx.hasUI===true) && !!source && sourceWitness(ctx)===source &&
        generation===registry.authStorage?.credentials?.generation && !providerDisabled(registry,PROVIDER);
      const canContinue=()=>{
        if(!current())return false;
        if(authorized())return true;
        ctx.ui.notify(recovery?unavailable:unverified,'warning');
        return false;
      };
      if(!canContinue())return;
      if(paid && !op?.fromTool && ctx.isIdle?.()===false)return notify('Wait for an idle session before opening video controls. No request sent.','warning');
      const resolveKey=()=>{
        const timeout=AbortSignal.timeout(currentConfig.timeoutMs);
        return operatorKey(registry,wireId,op?AbortSignal.any([timeout,op.signal]):timeout);
      };
      const key=await resolveKey();
      if(!canContinue())return;
      if(!key || !mediaKeyMatches(op,key,baseUrl))return notify('Check the omniroute API key for this session.','error');
      const secrets=[key,session,wireId];
      let modelCatalog:Catalog|undefined;
      const catalogCurrent=()=>!modelCatalog || ownsCatalog?.(key)!==false && catalog?.(ctx)===modelCatalog;
      let selected:Generation & {tokens?:OptionTokens}|undefined;
      if(parsed.action==='models' || parsed.action==='generate' && (op || parsed.tokens && catalog)){
        if(ownsCatalog?.(key)===false || !(modelCatalog=catalog?.(ctx)))return ctx.ui.notify(staleCatalog,'warning');
        if(parsed.action==='models'){
          if(typeof ctx.ui.select!=='function' || typeof ctx.ui.input!=='function')return ctx.ui.notify(usage,'info');
          const options=[];
          for(const [id,row] of modelCatalog.video??[]){
            if(!videoModelId(id) || privateVideoText(id,secrets))continue;
            const hint=videoOptionHint(videoCapabilities(id,row));
            options.push({label:id,description:hint && !privateVideoText(hint,secrets)?hint:undefined});
          }
          if(!options.length)return ctx.ui.notify('No video models are available in the current omniroute catalog.','info');
          const id=await ctx.ui.select('omniroute video models',options);
          if(!id || !canContinue())return;
          const picked=options.find(option=>option.label===id);
          if(!picked)return;
          if(!catalogCurrent())return ctx.ui.notify(staleCatalog,'warning');
          const filename=(await ctx.ui.input('Save video in the current directory','clip.mp4'))?.trim();
          if(!filename || !canContinue())return;
          try {validateVideoFilename(filename);}
          catch {return ctx.ui.notify('Choose a plain .mp4 or .webm filename in the current directory, not a path.','warning');}
          const sameKey=await resolveKey()===key;
          if(!canContinue())return;
          if(!sameKey || !catalogCurrent())return ctx.ui.notify(staleCatalog,'warning');
          const hint=picked.description;
          const input=await ctx.ui.input('Video prompt (optional flags before the prompt)',hint?`${hint} · -- <prompt>`:undefined);
          if(!input || !canContinue())return;
          if(!catalogCurrent())return ctx.ui.notify(staleCatalog,'warning');
          const choice=parseCommand(`generate ${id} ${filename} ${input}`);
          if(!choice || choice.action!=='generate')return ctx.ui.notify(usage,'warning');
          selected=choice;
        }
      }
      let command:Command,inputFile:string|undefined;
      const generate=selected??(parsed.action==='generate'?parsed:undefined);
      if(generate){
        const row=modelCatalog?.video?.get(generate.id);
        if(modelCatalog && !row)return ctx.ui.notify('Video model is not listed in the current catalog. No request sent.','warning');
        const options=generate.tokens?generationOptions(generate.tokens,videoCapabilities(generate.id,row)):undefined;
        if(generate.tokens && !options)return ctx.ui.notify('Unsupported video option or value for this model. Use /omniroute media video models to check supported options. No request sent.','warning');
        command={action:'generate',id:generate.id,filename:generate.filename,prompt:generate.prompt,options};
      }else if(parsed.action==='poll'){
        if(!safeReference(parsed.id,key,'') || [parsed.id,parsed.filename].some(value=>privateVideoText(value,secrets)))return ctx.ui.notify('Invalid Fal job ID or output filename.','error');
        command=parsed;
      }else if(parsed.action==='queue' || parsed.action==='recover'){
        const id=recovery?.ticket.endpoint??parsed.id;
        const connection=recovery?.ticket.connection??(parsed.action==='queue'?parsed.connection:undefined);
        if(privateVideoText(id,secrets) || connection && privateVideoText(connection,secrets))return ctx.ui.notify(recovery?unavailable:unverified,'warning');
        // Acquire the recovery claim before reading a potentially slow file, then release on refusal.
        if('file' in parsed.source)inputFile=parsed.source.file;
        const fromFile=inputFile!==undefined;
        const input={prompt:'prompt' in parsed.source?parsed.source.prompt:''};
        command={action:'queue',id,connection,input,fromFile};
      }else return;
      if((command.action==='generate' && [command.id,command.filename,command.prompt,...Object.values(command.options??{}).map(String)].some(value=>privateVideoText(value,secrets))) ||
        (command.action==='queue' && !inputFile && privateVideoText(command.input.prompt,secrets))){
        return ctx.ui.notify('Remove private identifiers or secrets from the video arguments. No request sent.','warning');
      }
      let directory=cwd,reservation:string|undefined,approved=false,adopted=false;
      function release(){
        if(recovery)recovery.ticket.busy=false;
        if(approved){outstanding--;approved=false;}
        if(reservation){outputs.delete(reservation);reservation=undefined;}
      }
      if(recovery){
        if(recovery.ticket.busy || receipts.get(recovery.handle)!==recovery.ticket)return ctx.ui.notify(unavailable,'warning');
        recovery.ticket.busy=true;
      }
      try {
        if(command.action!=='queue'){
          try {validateVideoFilename(command.filename);}
          catch {return ctx.ui.notify('Choose a plain .mp4 or .webm filename in the current directory, not a path.','warning');}
          try {directory=await realpath(cwd);}
          catch {
            if(authorized())ctx.ui.notify('Could not check the video output directory. No request sent.','error');
            return;
          }
          if(!canContinue())return;
          const path=join(directory,command.filename);
          const slot=process.platform==='win32' || process.platform==='darwin'?path.toLowerCase():path;
          if(outputs.has(slot))return ctx.ui.notify('Video output is already reserved by another command. No request sent.','warning');
          outputs.add(slot);
          reservation=slot;
          if(!await readyForOutput(ctx,command,directory,authorized) || !canContinue())return;
        }
        let serializedInput:string|undefined,submission:Submission|undefined;
        if(command.action==='queue'){
          if(inputFile){
            if(op?.fromTool && !await op.confirm('Read local Fal input?',`Validate the relative JSON file ${JSON.stringify(inputFile)} locally. This does not authorize sending it.`))return;
            if(!canContinue())return;
            try {command.input=await readFalInput(cwd,inputFile,secrets);}
            catch(error){
              if(canContinue())ctx.ui.notify(error instanceof GatewayError && error.code==='config'?error.message:
                'Cannot read the selected JSON input. No request sent.','warning');
              return;
            }
            if(!canContinue())return;
            serializedInput=JSON.stringify(command.input);
          }
          const {id:endpoint,connection,fromFile}=command;
          if(connection){
            const idempotencyKey=recovery?.ticket.idempotencyKey??`omp-${randomUUID()}`;
            // Bind the canonical wire input plus destination and scope. Retain no input, path or credential.
            const binding=createHmac('sha256',key).update(JSON.stringify([idempotencyKey,baseUrl,session,wireId,cwd,connection,endpoint,fromFile,serializedInput??command.input.prompt])).digest();
            if(!source || !session || recovery && !timingSafeEqual(binding,recovery.ticket.binding))return ctx.ui.notify(unavailable,'warning');
            submission=recovery?{idempotencyKey,recovery:{previousId:recovery.ticket.requestId}}:{idempotencyKey,offer(requestId){
              if(!authorized())return '';
              const handle=`vr:${randomUUID()}`;
              if(receipts.size>=16)receipts.delete(receipts.keys().next().value!);
              receipts.set(handle,{source:new WeakRef(source),endpoint,connection,idempotencyKey,binding,fromFile,requestId,expires:Date.now()+600_000,busy:false});
              return ` After checking with the operator, you have 10 minutes to use /omniroute media video recover ${handle} ${fromFile?'--input <same-input.json>':'<same-prompt>'}. This may submit and charge again.`;
            }};
          }
        }
        let expires=0;
        if(command.action!=='poll'){
          if(modelCatalog){
            const sameKey=await resolveKey()===key;
            if(!canContinue())return;
            if(!sameKey || !catalogCurrent())return ctx.ui.notify(staleCatalog,'warning');
          }
          const warning=recovery?'This is not a lookup. The gateway may submit a new job and charge again if the key is ignored or the reservation expired. ':
            submission?'Confirm the operator supports queue Idempotency-Key and the specified Fal connection. Recovery may charge again. ':'';
          const longWait=command.action==='generate' && cheaperInferenceVideo.test(command.id);
          const geminiOmni=command.action==='generate' && geminiOmniVideo.test(command.id);
          const delivery=longWait?
            `The built-in gateway route allows at least 800 s, but this client stops waiting after ${generationMinutes} min. Generation and billing can continue. The gateway prefers a URL over inline video. `:
            geminiOmni?
              'The built-in gateway route runs a background Gemini Omni job (default gateway wait 360 s, up to 600 s) with inline MP4 delivery. Generation and billing can continue after a timeout or disconnect. ':
            command.action==='generate' && /^(?:minimax-cn|pixelrouter|imagineart)\//.test(command.id)?
              'The built-in gateway route returns an MP4 download URL, not inline video. An external URL leaves you without a local file even if charged. ':'';
          const target=command.action==='generate'?`Model: ${command.id}. ${delivery}Save in the current directory if delivery succeeds. `:
            `Fal endpoint: ${command.id}. ${command.connection?`Connection: ${command.connection}. `:''}`;
          const fields=command.action==='generate'?command.options??{}:command.input;
          const scope=inputFile?'One request sends the validated text and options from the selected local JSON file to the gateway and Fal.':'One request sends your prompt and selected options to the gateway and its provider.';
          const details=redactCredentials(`${target}${videoChargeDetails(fields,longWait || geminiOmni?5:undefined)} ${scope} Charges depend on the model and settings.`,secrets);
          const confirmationMs=60_000;expires=Date.now()+confirmationMs;
          const title=recovery?'Attempt potentially billable queue recovery?':'Submit a potentially billable video request?';
          const scopeDetail=op?.fromTool && inputFile?`\n${JSON.stringify(inputFile)}: ${serializedInput}`:'';
          const detail=`${warning}${details}${scopeDetail}\n${limits}`;
          const answer=op?await op.confirm(title,detail):await ctx.ui.confirm(title,detail,{initialIndex:1,timeout:confirmationMs});
          if(answer!==true || !canContinue())return;
          approved=true;outstanding++;
        }
        const dispatch=async()=>{
        if(command.action!=='poll'){
          if(command.action==='generate' && (!await readyForOutput(ctx,command,directory,authorized) || !canContinue()))return;
          if(inputFile){
            let unchanged=false;
            try {unchanged=JSON.stringify(await readFalInput(cwd,inputFile,secrets))===serializedInput;}catch{ /* Invalid or unreadable replacement. */ }
            if(!canContinue())return;
            if(!unchanged)return notify('Fal input changed after it was reviewed. No request sent.','warning');
          }
          // Consent binds the original key. Check live settings after the last await.
          const confirmed=await resolveKey();
          if(!canContinue())return;
          if(confirmed!==key)return notify(recovery?unavailable:unverified,'warning');
          if(!catalogCurrent())return notify(staleCatalog,'warning');
          if(Date.now()>=expires || !op?.fromTool && !op?.background && ctx.isIdle?.()===false)return notify('Video confirmation expired or the session became busy. No request sent.','warning');
          const blocked=spendGuard?.(ctx,key);
          if(blocked)return notify(blocked,'warning');
          if(command.action==='generate'){
            // The key lookup can outlast the destination check. Do not yield
            // again before dispatch, and do not follow a dangling symlink.
            let occupied:boolean|undefined;
            try {
              if(lstatSync(directory).isDirectory())occupied=!!lstatSync(join(directory,command.filename),{throwIfNoEntry:false});
            } catch { /* A missing parent or failed lookup does not establish a free destination. */ }
            if(occupied===undefined)return notify('Could not check the video output. No request sent.','error');
            if(occupied)return notify('Video output already exists. No request sent.','warning');
          }
          if(recovery){
            if(Date.now()>=recovery.ticket.expires || receipts.get(recovery.handle)!==recovery.ticket)return ctx.ui.notify(unavailable,'warning');
            // A lookup miss can submit a new job. Consume before dispatch, even if the response is lost.
            receipts.delete(recovery.handle);
          }
        }
        const cancelled=()=>new GatewayError('omniroute video request cancelled','cancelled');
        const guardedFetch:typeof fetch=(input,init)=>{
          if(!authorized() || !catalogCurrent())throw cancelled();
          if(command.action!=='poll')op?.markSubmission?.('sent');
          return fetchImpl(input,init);
        };
        const downloadFetch:typeof fetch=async(input,init)=>{
          if(!authorized() || await resolveKey()!==key || !authorized() || init?.signal?.aborted)throw cancelled();
          return fetchImpl(input,init);
        };
        if(!canContinue())return;
        const publication=observe?.(ctx,key,op);
        const cardCurrent=()=>authorized() && ctx.hasUI===true && ctx.mode==='tui' && branchRevision(ctx)===cardBranch;
        const clock:CardClock|undefined=canCard && cardCurrent()?{startedAt:performance.now(),privateValues:[]}:undefined;
        const execute=()=>runVideo(command,currentConfig,key,guardedFetch,downloadFetch,directory,authorized,secrets,submission,op?.signal,publication,clock,op?.markSubmission);
        const notice=await (!op && command.action==='generate'?withWorkingMessage(ctx,'Video generation',execute):execute());
        if(paid && op?.dispatched===false)return notify('Video submission no longer authorized. No request sent.','warning');
        if(notice && (paid || authorized())){
          let [message,type,outcome]=notice;
          const card=notice[3];
          if(card && clock && cardCurrent()){
            let delivered=false;
            try{
              if(await resolveKey()===key && cardCurrent()){
                const privateValues=clock.privateValues;
                if(recovery)privateValues.push(recovery.handle);
                delivered=op?await op.resultCard?.(card,privateValues)===true:
                  await resultCards?.(ctx,card,cardCurrent,value=>containsCredential(value,secrets) || privateValues.some(id=>value.includes(id)))===true;
              }
            }catch{ /* Card delivery must not change a paid operation's outcome. */ }
            if(!current() || branchRevision(ctx)!==cardBranch)return;
            if(delivered && authorized() && type==='info' && command.action!=='queue')return;
          }
          if(!authorized()){
            if(!current())return;
            message=failedDelivery('The video request was interrupted by a provider or credential change.');
            type='warning';
          }
          if(recovery && outcome!=='recovery-budget-denied'){
            message=`Recovery may have submitted a new paid job. ${message}`;
            if(type==='info')type='warning';
          }
          // If the TUI cannot display the receipt, let OMP report the same
          // sanitized message, never a raw UI error or a generic retry hint.
          try {notify(message,type);}
          catch {throw new Error(message);}
        }else if(op?.background)notify('Video delivery could not be confirmed. Check the gateway before retrying.','warning');
        };
        if(!op?.background)return await dispatch();
        await perform(op,command.action==='queue'?'Fal queue submission':'Video generation',async()=>{
          try{await dispatch();}finally{release();}
        },{onSkipped:release});
        adopted=true;
      }finally{if(!adopted)release();}
  }
}
