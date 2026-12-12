import {lstat} from 'node:fs/promises';
import {join} from 'node:path';
import type {ExtensionAPI} from '@oh-my-pi/pi-coding-agent';
import {PROVIDER,isModelId,type Config} from './catalog.ts';
import {asRecord,FalSubmissionError,GatewayError,requestGateway} from './gateway.ts';
import {preflightVideoOutput,saveVideo,validateVideoFilename} from './video-output.ts';

const filenameHint='<filename.mp4|filename.webm>';
const generationMinutes=10;
const embeddedVideo=/^data:video\/(mp4|webm);base64,/i;
const jobId=/^[A-Za-z0-9_-]{1,128}$/;
const pending=['SUBMITTING','SUBMITTED','IN_QUEUE','IN_PROGRESS','PENDING','QUEUED','PROCESSING','RUNNING','CANCELLATION_REQUESTED'];
const failed=['FAILED','ERROR','CANCELLED','CANCELED','CLOSED'];
type Command=
  | {action:'generate';id:string;filename:string;prompt:string}
  | {action:'queue';id:string;prompt:string}
  | {action:'poll';id:string;filename:string};
type VideoItem=Parameters<typeof saveVideo>[5];

function parseCommand(args:string):Command|undefined {
  if(args.length>16_384 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(args))return;
  const match=/^(generate|queue|poll)\s+(\S+)\s+(.+)$/s.exec(args.trim());
  if(!match)return;
  const [,action,id,rest]=match;
  if(action==='poll')return jobId.test(id) && !/\s/.test(rest)?{action,id,filename:rest}:undefined;
  if(action==='queue'){
    if(id.length>300 || !/^[\w-]+(?:\/[\w.-]+)+$/.test(id) || id.split('/').some(part=>part==='.' || part==='..'))return;
    return {action,id,prompt:rest};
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

function uncertainSubmission(id?:string,status?:number):string {
  const http=status?` (HTTP ${status})`:'';
  return `Fal submission outcome unknown${http}${id?` (local job ID: ${id})`:''}. You may have been charged. Do not resubmit; check with the gateway operator.`;
}

function failure(error:unknown,saving:boolean,action:Command['action']):string {
  if(error instanceof GatewayError){
    if(error.code==='timeout')return 'OmniRoute video request timed out. Check gateway status before resubmitting a paid request.';
    if(error.code==='too-large')return 'The OmniRoute video response exceeded the size limit.';
    if(error.code==='http'){
      if(error.status===401 || error.status===403)return 'OmniRoute denied the video request. Check the session API key and permissions.';
      if(!saving && error.status===404 && action!=='generate')return 'Fal job or route not found. Check the job ID and whether the gateway enables native Fal.';
      return `OmniRoute video request failed (HTTP ${error.status}).`;
    }
  }
  return saving?'Could not save the video. Use a new filename matching the MP4 or WebM result, returned inline or via a supported gateway media URL.':
    'OmniRoute video request failed. Check the gateway before resubmitting a paid request.';
}

export function registerVideo(pi:ExtensionAPI,config:Config,fetchImpl:typeof fetch):void {
  const limits=`64 MiB JSON limit (under 48 MiB inline video after base64 encoding), 64 MiB download limit. Generation: ${generationMinutes} min. Fal requests and download/save each use OMNIROUTE_TIMEOUT_MS (${config.timeoutMs} ms).`;
  const usage=`Usage: /omniroute-video generate <model-id> ${filenameHint} <prompt> | queue <fal-endpoint> <prompt> | poll <job-id> ${filenameHint}. Generate and queue require confirmation in the TUI and may incur charges. ${limits}`;
  pi.registerCommand('omniroute-video',{description:usage,
    handler:async(args,ctx)=>{
      const command=parseCommand(args);
      if(!command)return ctx.ui.notify(usage,'warning');
      if(command.action!=='poll'){
        if(typeof ctx.ui?.notify!=='function')return;
        // ACP can confirm via RPC but sends notifications only to its debug log.
        if(ctx.mode!=='tui' || ctx.hasUI!==true || typeof ctx.ui.confirm!=='function'){
          return ctx.ui.notify('Video generation and queue submission require the TUI for confirmation and delivery of the receipt. No request sent.','warning');
        }
      }
      const cwd=ctx.cwd;
      const session=ctx.sessionManager.getSessionId();
      if(command.action!=='queue'){
        try {validateVideoFilename(command.filename);}
        catch {return ctx.ui.notify('Choose a plain .mp4 or .webm filename in the current directory, not a path.','warning');}
        // Reject even dangling symlinks before submission. saveVideo still publishes exclusively after the request.
        try {
          await lstat(join(cwd,command.filename));
          return ctx.ui.notify('Video output already exists. Choose a new filename.','warning');
        } catch(error){
          if(!(error instanceof Error && 'code' in error && error.code==='ENOENT')){
            return ctx.ui.notify('Could not check the video output. Check current directory permissions.','error');
          }
        }
        if(command.action==='generate'){
          try {await preflightVideoOutput(cwd);}
          catch {return ctx.ui.notify('Cannot safely save video in the current directory. Choose a private, writable directory. No request sent.','error');}
        }
        if(session!==ctx.sessionManager.getSessionId())return;
      }
      let key:string|undefined;
      try {key=await ctx.modelRegistry.getApiKeyForProvider(PROVIDER,session);}
      catch {return ctx.ui.notify('Could not resolve the OmniRoute API key for this session.','error');}
      if(session!==ctx.sessionManager.getSessionId())return;
      if(!key?.trim() || ['N/A','OMNIROUTE_API_KEY'].includes(key.trim()) || /[\r\n]/.test(key))return ctx.ui.notify('Check the OmniRoute API key for this session.','error');
      if(command.action!=='poll'){
        if(await ctx.ui.confirm('Submit a potentially billable video request?',limits)!==true)return;
        if(session!==ctx.sessionManager.getSessionId())return;
      }
      let saving=false;
      try {
        // Ordinary generation polls at the gateway; never treat its provider request_id as a native Fal job.
        const {payload}=command.action==='generate'?
          await requestGateway(config,'video',key,fetchImpl,{body:{model:command.id,prompt:command.prompt,response_format:'b64_json'},timeoutMs:generationMinutes*60_000}):
          command.action==='queue'?
            await requestGateway(config,'falSubmit',key,fetchImpl,{body:{endpoint_id:command.id,transport:'queue',input:{prompt:command.prompt}}}):
            await requestGateway(config,'falStatus',key,fetchImpl,{jobId:command.id});
        if(session!==ctx.sessionManager.getSessionId())return;
        const result=asRecord(payload);
        let item:VideoItem|undefined;
        if(command.action==='generate'){
          const first=Array.isArray(result?.data)?asRecord(result.data[0]):undefined;
          const status=typeof first?.status==='string'?first.status.toUpperCase():'';
          if(failed.includes(status))return ctx.ui.notify('Video generation failed or was cancelled.','error');
          item=videoItem(first);
          const requestId=first?.request_id;
          if(!item && (!status || pending.includes(status)) && safeReference(requestId,key,command.prompt)){
            return ctx.ui.notify(`Video pending (callback-only request_id: ${requestId}). Check with the provider; this is not a pollable Fal job.`,'warning');
          }
        } else {
          const id=result?.id;
          if(!result || typeof result.status!=='string' || !safeReference(id,key,command.action==='queue'?command.prompt:'') ||
            (command.action==='poll' && id!==command.id)){
            return ctx.ui.notify('Invalid Fal job receipt. Check the gateway before submitting again.','error');
          }
          const status=result.status.toUpperCase();
          if(failed.includes(status))return ctx.ui.notify('Fal video job failed or was cancelled.','error');
          if(status==='SUBMISSION_UNKNOWN')return ctx.ui.notify(uncertainSubmission(id),'warning');
          if(status==='SUBMITTED')return ctx.ui.notify(`Fal job ${id} was submitted, but tracking is incomplete. Do not resubmit; check with the gateway operator.`,'warning');
          if(!pending.includes(status) && status!=='COMPLETED')return ctx.ui.notify('Unrecognized Fal job status. Check the gateway.','error');
          if(command.action==='queue'){
            const state=status==='COMPLETED'?'completed':'pending';
            return ctx.ui.notify(`Fal video ${state}. Run /omniroute-video poll ${id} ${filenameHint}`,'info');
          }
          if(status!=='COMPLETED')return ctx.ui.notify('Fal video still pending. Run the same poll command again later.','info');
          item=falVideo(result);
        }
        if(!item)return ctx.ui.notify('OmniRoute returned no usable video. Check the gateway before submitting again.','error');
        saving=true;
        const bytes=await saveVideo(config,key,fetchImpl,cwd,command.filename,item);
        if(session===ctx.sessionManager.getSessionId())ctx.ui.notify(`Saved ${command.filename.includes(key)?'video':command.filename} (${bytes} bytes).`,'info');
      } catch(error){
        if(session!==ctx.sessionManager.getSessionId())return;
        if(command.action==='queue' && error instanceof FalSubmissionError){
          const id=error.jobId;
          return ctx.ui.notify(uncertainSubmission(safeReference(id,key,command.prompt)?id:undefined,error.status),'warning');
        }
        ctx.ui.notify(failure(error,saving,command.action),'error');
      }
    },
  });
}
