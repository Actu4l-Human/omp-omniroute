import {createHmac,randomUUID,timingSafeEqual} from 'node:crypto';
import {lstatSync} from 'node:fs';
import {lstat,realpath} from 'node:fs/promises';
import {join} from 'node:path';
import type {ExtensionAPI,ExtensionContext,ProviderConfig} from '@oh-my-pi/pi-coding-agent';
import {PROVIDER,isModelId,type Config} from './catalog.ts';
import {asRecord,FalSubmissionError,GatewayError,localFalId,requestGateway} from './gateway.ts';
import {validCredential} from './redaction.ts';
import {sharedOwners} from './registration-owners.ts';
import {providerDisabled} from './registry-guard.ts';
import {preflightVideoOutput,saveVideo,UnsupportedVideoUrl,validateVideoFilename} from './video-output.ts';

// Independent OMP registrations can submit concurrently, even across an extension reload.
const outputs=sharedOwners('video-output',()=>new Set<string>());

const filenameHint='<filename.mp4|filename.webm>';
const generationMinutes=10;
const maxCommandLength=16_384;
const recoveryPrefixLength='recover vr:'.length+36+1; // UUID and separator before the original prompt
const embeddedVideo=/^data:video\/(mp4|webm);base64,/i;
const jobId=/^[A-Za-z0-9_-]{1,128}$/;
const pending=['SUBMITTING','SUBMITTED','IN_QUEUE','IN_PROGRESS','PENDING','QUEUED','PROCESSING','RUNNING','CANCELLATION_REQUESTED'];
const failed=['FAILED','ERROR','CANCELLED','CANCELED','CLOSED'];
type QueueCommand={action:'queue';id:string;prompt:string;connection?:string};
type Command=
  | {action:'generate';id:string;filename:string;prompt:string}
  | QueueCommand
  | {action:'poll';id:string;filename:string};
interface LostReceipt {
  source:WeakRef<NonNullable<ProviderConfig['webSearch']>>;
  endpoint:string;
  connection:string;
  idempotencyKey:string;
  binding:Buffer;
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
type Notice=[message:string,type:'info'|'warning'|'error',outcome?:'recovery-budget-denied'];

function parseCommand(args:string):Command|{action:'recover';id:string;prompt:string}|undefined {
  // A recovery handle can be longer than the original connection and endpoint.
  if(args.length>maxCommandLength+recoveryPrefixLength || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(args))return;
  const match=/^(generate|queue|queue-recoverable|recover|poll)\s+(\S+)\s+(.+)$/s.exec(args.trim());
  if(!match)return;
  const [,action,id,rest]=match;
  if(action==='recover')return /^vr:[0-9a-f-]{36}$/.test(id)?{action,id,prompt:rest}:undefined;
  if(args.length>maxCommandLength)return;
  if(action==='poll')return jobId.test(id) && !/\s/.test(rest)?{action,id,filename:rest}:undefined;
  if(action==='queue' || action==='queue-recoverable'){
    const pinned=action==='queue-recoverable'?/^(\S+)\s+(.+)$/s.exec(rest):undefined;
    if(action==='queue-recoverable' && (!pinned || !/^[\w-]{1,100}$/.test(id)))return;
    const endpoint=pinned?.[1]??id;
    if(endpoint.length>300 || !/^[\w-]+(?:\/[\w.-]+)+$/.test(endpoint) || endpoint.split('/').some(part=>part==='.' || part==='..'))return;
    return {action:'queue',id:endpoint,prompt:pinned?.[2]??rest,connection:pinned?id:undefined};
  }
  const output=/^(\S+)\s+(.+)$/s.exec(rest);
  if(!output || !isModelId(id) || !/^[\w-][\w.@:+-]*(?:\/[\w-][\w.@:+-]*)*$/.test(id))return;
  return {action:'generate',id,filename:output[1],prompt:output[2]};
}

function videoItem(value:unknown):VideoItem|undefined {
  const item=asRecord(value);
  if(!item || (item.b64_json===undefined && item.url===undefined))return;
  const {b64_json,url,format}=item;
  if((b64_json!==undefined && url!==undefined) || (format!==undefined && typeof format!=='string')){
    throw new GatewayError('Invalid OmniRoute video source','invalid-shape');
  }
  if(typeof b64_json==='string' && b64_json)return {b64_json,format};
  if(typeof url!=='string' || !url)throw new GatewayError('Missing OmniRoute video source','invalid-shape');
  const match=embeddedVideo.exec(url);
  if(!match)return {url,format};
  const mimeFormat=match[1].toLowerCase();
  if(format!==undefined && format!==mimeFormat)throw new GatewayError('Inconsistent OmniRoute video format','invalid-shape');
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
    if(error.code==='timeout')return saving?'OmniRoute video download or save timed out.':'OmniRoute video request timed out.';
    if(error.code==='too-large')return 'The OmniRoute video response exceeded the size limit.';
    if(error.code==='http'){
      if(error.policyCode)return `${error.message}.`;
      if(error.status===401 || error.status===403)return 'OmniRoute denied the video request. Check the session API key and permissions.';
      if(!saving && error.status===404 && action!=='generate')return 'Fal job or route not found. Check the job ID and whether the gateway enables native Fal.';
      return `OmniRoute video request failed (HTTP ${error.status}).`;
    }
  }
  if(!saving)return 'OmniRoute video request failed.';
  return action==='poll'?'Could not save the video. Repeat the poll with a new filename matching the MP4 or WebM result.':
    'Could not save the generated video.';
}

// This callback is installed even with search disabled. Its identity, unlike
// the provider name or key, changes on a same-gateway replacement.
function videoSource(ctx:ExtensionContext) {
  try {return ctx.modelRegistry.getProviderWebSearch(PROVIDER);}
  catch {return undefined;}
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

async function runVideo(command:Command,config:Config,key:string,fetchImpl:typeof fetch,directory:string,current:()=>boolean,
  submission?:Submission):Promise<Notice|undefined> {
  let saving=false,cleanupWarning=false,dispatched=false;
  let reference:string|undefined;
  try {
    // Ordinary generation polls at the gateway; its provider request_id is not a native Fal job.
    const {payload,falRequestId}=command.action==='generate'?
      await requestGateway(config,'video',key,(input,init)=>{
        // Only the transport boundary is past all local preflight checks.
        dispatched=true;
        return fetchImpl(input,init);
      },{body:{model:command.id,prompt:command.prompt,response_format:'b64_json'},timeoutMs:generationMinutes*60_000}):
      command.action==='queue'?
        await requestGateway(config,'falSubmit',key,fetchImpl,{idempotencyKey:submission?.idempotencyKey,
          body:{endpoint_id:command.id,connection_id:command.connection,transport:'queue',input:{prompt:command.prompt}}}):
        await requestGateway(config,'falStatus',key,fetchImpl,{jobId:command.id});
    const result=asRecord(payload);
    let item:VideoItem|undefined;
    if(command.action==='generate'){
      const first=Array.isArray(result?.data)?asRecord(result.data[0]):undefined;
      const status=typeof first?.status==='string'?first.status.toUpperCase():'';
      if(failed.includes(status))return ['Video generation failed or was cancelled.','error'];
      saving=true;
      item=videoItem(first);
      const requestId=first?.request_id;
      if(safeReference(requestId,key,command.prompt))reference=requestId;
      if(!item && (!status || pending.includes(status)) && reference){
        return [`Video pending (callback-only request_id: ${reference}). Check with the provider; this is not a pollable Fal job.`,'warning'];
      }
    } else {
      const status=typeof result?.status==='string'?result.status.toUpperCase():'';
      let id:string;
      if(command.action==='queue'){
        const requestId=localFalId(falRequestId,key,command.prompt);
        const candidate=localFalId(result?.id,key,command.prompt);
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
      if(failed.includes(status))return ['Fal video job failed or was cancelled.','error'];
      if(status==='SUBMISSION_UNKNOWN')return uncertainSubmission({receipt:id});
      if(status==='SUBMITTED')return [`Fal job ${id} was submitted, but tracking is incomplete. Do not resubmit; check with the gateway operator.`,'warning'];
      if(!pending.includes(status) && status!=='COMPLETED'){
        return command.action==='queue'?uncertainSubmission({receipt:id}):['Unrecognized Fal job status. Check the gateway.','error'];
      }
      if(command.action==='queue'){
        const state=status==='COMPLETED'?'completed':'pending';
        return [`Fal video ${state}. Run /omniroute-video poll ${id} ${filenameHint}`,'info'];
      }
      if(status!=='COMPLETED')return ['Fal video still pending. Run the same poll command again later.','info'];
      if(result)item=falVideo(result);
      saving=true;
    }
    if(!item){
      const reason='OmniRoute returned no usable video.';
      return [command.action==='generate'?failedDelivery(reason,reference):`${reason} Check the Fal job with the gateway operator.`,'error'];
    }
    const bytes=await saveVideo(config,key,fetchImpl,directory,command.filename,item,undefined,()=>{cleanupWarning=true;});
    const saved=`Saved ${command.filename.includes(key)?'video':command.filename} (${bytes} bytes).`;
    return cleanupWarning?[`${saved} Temporary file cleanup was incomplete. Do not resubmit.`,'warning']:[saved,'info'];
  } catch(error){
    if(command.action==='queue' && error instanceof FalSubmissionError){
      return uncertainSubmission({requestId:localFalId(error.requestId,key,command.prompt),status:error.status},submission);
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
    if((dispatched && !refused) || error instanceof UnsupportedVideoUrl)message=failedDelivery(message,reference);
    return [cleanupWarning?`${message} Temporary file cleanup was incomplete.`:message,'error'];
  }
}

export function registerVideo(pi:ExtensionAPI,config:Config,fetchImpl:typeof fetch,
  wireSessionId:(ctx:ExtensionContext)=>string|undefined=ctx=>ctx.sessionManager.getSessionId()):void {
  const limits=`Providers may return external URLs that cannot be downloaded even if you are charged. 64 MiB JSON limit (under 48 MiB inline video after base64 encoding), 64 MiB download limit. Generation: ${generationMinutes} min. Fal requests and download/save each use OMNIROUTE_TIMEOUT_MS (${config.timeoutMs} ms).`;
  const usage=`Usage: /omniroute-video generate <model-id> ${filenameHint} <prompt> | queue <fal-endpoint> <prompt> | poll <job-id> ${filenameHint} | queue-recoverable <connection-id> <fal-endpoint> <prompt> | recover <recovery-reference> <prompt>. All except poll require confirmation in the TUI and may incur charges. Recovery can submit a new paid job. ${limits}`;
  const receipts=new Map<string,LostReceipt>();
  const unavailable='Recovery reference unavailable, expired or not valid for this request. No request sent. Check with the gateway operator.';
  const unverified='Could not verify the OmniRoute provider and key. No request sent.';
  let outstanding=0,transition=0;
  function invalidate(){
    // OMP can spend time tearing down the old session before either ID changes.
    transition++;
    receipts.clear();
  }
  function guard(){
    if(outstanding>0)return {cancel:true};
    invalidate();
  }
  pi.on('session_shutdown',invalidate);
  pi.on('session_before_switch',guard);
  pi.on('session_before_branch',guard);
  pi.registerCommand('omniroute-video',{description:usage,
    handler:async(args,ctx)=>{
      const parsed=parseCommand(args);
      if(!parsed)return ctx.ui.notify(usage,'warning');
      const paid=parsed.action!=='poll';
      if(paid){
        if(typeof ctx.ui?.notify!=='function')return;
        // ACP can confirm via RPC but sends notifications only to its debug log.
        if(ctx.mode!=='tui' || ctx.hasUI!==true || typeof ctx.ui.confirm!=='function'){
          return ctx.ui.notify('Video generation and queue submission require the TUI for confirmation and delivery of the receipt. No request sent.','warning');
        }
      }
      let command:Command;
      let recovery:{handle:string;ticket:LostReceipt}|undefined;
      if(parsed.action==='recover'){
        const ticket=receipts.get(parsed.id);
        if(!ticket || ticket.busy || Date.now()>=ticket.expires)return ctx.ui.notify(unavailable,'warning');
        recovery={handle:parsed.id,ticket};
        command={action:'queue',id:ticket.endpoint,connection:ticket.connection,prompt:parsed.prompt};
      }else command=parsed;
      const cwd=ctx.cwd,baseUrl=config.baseUrl;
      const started=transition;
      const session=ctx.sessionManager.getSessionId();
      // A resolver returning undefined means provider-wide auth, never a transcript pin.
      const wireId=wireSessionId(ctx);
      const source=paid?videoSource(ctx):undefined;
      if(paid && (!source || recovery && recovery.ticket.source.deref()!==source)){
        return ctx.ui.notify(recovery?unavailable:unverified,'warning');
      }
      // OMP snapshots ctx.cwd when creating the command context; /move updates the session manager.
      const current=()=>started===transition && config.baseUrl===baseUrl && session===ctx.sessionManager.getSessionId() && wireId===wireSessionId(ctx) && cwd===ctx.cwd &&
        (typeof ctx.sessionManager.getCwd!=='function' || cwd===ctx.sessionManager.getCwd());
      const canContinue=()=>{
        if(!current())return false;
        if(!paid || videoSource(ctx)===source)return true;
        ctx.ui.notify(recovery?unavailable:unverified,'warning');
        return false;
      };
      let directory=cwd,reservation:string|undefined,approved=false;
      if(command.action!=='queue'){
        try {validateVideoFilename(command.filename);}
        catch {return ctx.ui.notify('Choose a plain .mp4 or .webm filename in the current directory, not a path.','warning');}
        try {directory=await realpath(cwd);}
        catch {
          if(current())ctx.ui.notify('Could not check the video output directory. No request sent.','error');
          return;
        }
        if(!current())return;
        const path=join(directory,command.filename);
        reservation=process.platform==='win32' || process.platform==='darwin'?path.toLowerCase():path;
        if(outputs.has(reservation))return ctx.ui.notify('Video output is already reserved by another command. No request sent.','warning');
        outputs.add(reservation);
      }
      if(recovery)recovery.ticket.busy=true;
      try {
        if(command.action!=='queue' && (!await readyForOutput(ctx,command,directory,current) || !canContinue()))return;
        let key:string|undefined;
        try {key=validCredential(await ctx.modelRegistry.getApiKeyForProvider(PROVIDER,wireId));}
        catch {
          if(current())ctx.ui.notify('Could not resolve the OmniRoute API key for this session.','error');
          return;
        }
        if(!canContinue())return;
        if(!key)return ctx.ui.notify('Check the OmniRoute API key for this session.','error');
        if(command.action==='poll' && !safeReference(command.id,key,''))return ctx.ui.notify('Invalid Fal job ID.','error');
        let submission:Submission|undefined;
        if(command.action==='queue' && command.connection){
          const {id:endpoint,connection,prompt}=command;
          const idempotencyKey=recovery?.ticket.idempotencyKey??`omp-${randomUUID()}`;
          // Bind this action, not all identical prompts. Never retain a prompt, session ID or credential.
          const binding=createHmac('sha256',key).update(JSON.stringify([idempotencyKey,baseUrl,session,wireId,cwd,connection,endpoint,prompt])).digest();
          if(!source || !session || connection.includes(key) || endpoint.includes(key) ||
            recovery && !timingSafeEqual(binding,recovery.ticket.binding))return ctx.ui.notify(unavailable,'warning');
          submission=recovery?{idempotencyKey,recovery:{previousId:recovery.ticket.requestId}}:{idempotencyKey,offer(requestId){
            const handle=`vr:${randomUUID()}`;
            if(receipts.size>=16)receipts.delete(receipts.keys().next().value!);
            receipts.set(handle,{source:new WeakRef(source),endpoint,connection,idempotencyKey,binding,requestId,expires:Date.now()+600_000,busy:false});
            return ` After checking with the operator, you have 10 minutes to use /omniroute-video recover ${handle} <same-prompt>. This may submit and charge again.`;
          }};
        }
        if(paid){
          const warning=recovery?'This is not a lookup. The gateway may submit a new job and charge again if the key is ignored or the reservation expired. ':
            submission?'Confirm the operator supports queue Idempotency-Key and the specified Fal connection. Recovery may charge again. ':'';
          if(await ctx.ui.confirm(recovery?'Attempt potentially billable queue recovery?':'Submit a potentially billable video request?',warning+limits)!==true || !canContinue())return;
          approved=true;
          outstanding++;
          if(command.action==='generate' && (!await readyForOutput(ctx,command,directory,current) || !canContinue()))return;

          // Consent binds the original key. Check live settings after the last await.
          let confirmed:string|undefined;
          try {confirmed=validCredential(await ctx.modelRegistry.getApiKeyForProvider(PROVIDER,wireId));}
          catch { /* A failed recheck cannot authorize a paid request. */ }
          if(!canContinue())return;
          if(confirmed!==key || providerDisabled(ctx.modelRegistry,PROVIDER))return ctx.ui.notify(recovery?unavailable:unverified,'warning');
          if(command.action==='generate'){
            // The key lookup can outlast the destination check. Do not yield
            // again before dispatch, and do not follow a dangling symlink.
            let occupied:boolean|undefined;
            try {
              if(lstatSync(directory).isDirectory())occupied=!!lstatSync(join(directory,command.filename),{throwIfNoEntry:false});
            } catch { /* A missing parent or failed lookup does not establish a free destination. */ }
            if(occupied===undefined)return ctx.ui.notify('Could not check the video output. No request sent.','error');
            if(occupied)return ctx.ui.notify('Video output already exists. No request sent.','warning');
          }
          if(recovery){
            if(Date.now()>=recovery.ticket.expires || receipts.get(recovery.handle)!==recovery.ticket)return ctx.ui.notify(unavailable,'warning');
            // A lookup miss can submit a new job. Consume before dispatch, even if the response is lost.
            receipts.delete(recovery.handle);
          }
        }
        const notice=await runVideo(command,config,key,fetchImpl,directory,current,submission);
        if(notice && (paid || current())){
          let [message,type,outcome]=notice;
          if(recovery && outcome!=='recovery-budget-denied'){
            message=`Recovery may have submitted a new paid job. ${message}`;
            if(type==='info')type='warning';
          }
          // If the TUI cannot display the receipt, let OMP report the same
          // sanitized message, never a raw UI error or a generic retry hint.
          try {ctx.ui.notify(message,type);}
          catch {throw new Error(message);}
        }
      } finally {
        if(recovery)recovery.ticket.busy=false;
        if(approved)outstanding--;
        if(reservation)outputs.delete(reservation);
      }
    },
  });
}
