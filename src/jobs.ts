import type {AssistantMessage} from '@oh-my-pi/pi-ai';
import type {ExtensionAgentIncomingMessage,ExtensionAgentRunContext,ExtensionAgentStarted} from '@oh-my-pi/pi-coding-agent';
import {awaitRemoteCancellation,canWatch,holdRemoteCancellation,MonitorFailure,monitorRemote,reconcileRemoteCancellation,remoteMonitorTarget,statusTimeoutMs,watchRemote,type MonitorStatus} from './background.ts';
import type {Catalog} from './catalog.ts';
import {readReportedCost} from './cost.ts';
import {asRecord,GatewayError} from './gateway.ts';
import type {Operation,OperationCommand,OperationReport} from './operations.ts';
import {recoveryCompletions,runQuotaRecovery} from './quota-recovery.ts';
import {branchRevision} from './recovery.ts';
import {containsCredentialText,stripTerminalText} from './redaction.ts';
import type {ResultCardDetails} from './result-cards.ts';

const actions=['start','agent','reattach','watch','status','cancel','steer','result','recover'] as const;
type LifecycleAction=Exclude<typeof actions[number],'start'|'agent'|'reattach'>;
const usage='/omniroute jobs [start [provider/model] | agent [provider/model] [--share] [--follow-up] | reattach <id> [--share] [--follow-up] | watch <id> | status <id> | cancel <id> | steer <id> | result <id> [file.txt] | recover <id> | recoveries | recovery [start <model> | status <id> | watch <id> | result <id> | cancel <id>]]';
const receiptNotes=[usage,'Listed receipts show last known status. Use the original response ID for lifecycle commands.'];
const states=['queued','in_progress','cancelling','completed','incomplete','failed','cancelled'] as const;
type Status=typeof states[number];
type Transport='openai-responses'|'codex-app-server';
type Receipt={owner:string;tag:string;transport:Transport;status:Status;at:number;modelTag?:string;charged?:true;transcribed?:true};
type HubOptions={share:boolean;followUp:boolean};
type Assignment={id:string;record:Receipt;inputs?:string[]};
type Submission={id:string;record:Receipt;persisted:boolean};
const receiptLimit=100;
const receiptLifetime=26*60*60*1000;
const digest=/^[0-9a-f]{64}$/;
const maxInput=32*1024;
const maxPreview=16_384;
const credentialPattern=/\b(?:sk-|oma_live_|olx_|gh[pousr]_|github_pat_)[\w-]{8,}|\bbearer\s+\S+|-----BEGIN [\w ]*PRIVATE KEY-----/i;

function modelTransport(catalog:Catalog,id:string):Transport|undefined {
  const route=/^(openai|openai-responses|cxa|codex-app-server)\/([a-zA-Z0-9][a-zA-Z0-9_.-]{0,255})$/.exec(id);
  const row=catalog.metadata.get(id);
  if(!route || row?.kind!=='chat' || row.fixedEffort || row.raw.root!==route[2] ||
    /-(?:none|minimal|low|medium|high|xhigh|max|ultra|persistent|fast|slow)$/.test(route[2]) || route[2]==='gpt-reserve')return;
  if(route[1]==='cxa' || route[1]==='codex-app-server'){
    if(row.raw.owned_by==='codex-app-server')return 'codex-app-server';
  }else if(row.raw.owned_by===route[1])return 'openai-responses';
}

function validId(op:Operation,value:unknown):value is string {
  return typeof value==='string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{2,127}$/.test(value) &&
    !/^(?:compact|input_tokens)$/i.test(value) && !op.hasSecret(value);
}

function validResultFile(op:Operation,file:string){
  return /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}\.txt$/.test(file) && !op.hasSecret(file);
}

function* jobModels(op:Operation){
  const catalog=op.catalog;
  for(const id of catalog.metadata.keys())if(modelTransport(catalog,id) && !op.hasSecret(id))yield id;
}

function parseSnapshot(op:Operation,value:unknown,expectedId?:string,cancelReply=false) {
  const response=asRecord(value),id=response?.id;
  const status=response?.status==='canceled'?'cancelled':states.find(s=>s===response?.status);
  if(!response || !validId(op,id) || expectedId!==undefined && id!==expectedId || !status)return;
  const minimalCancel=cancelReply && response.object===undefined && response.metadata===undefined;
  if(response.object!=='response' && !minimalCancel)return;
  const appId=/^resp_codex_[a-f0-9]{24}$/.test(id);
  const metadata=asRecord(response.metadata);
  if(appId && (metadata?.transport!=='codex-app-server' || metadata.persistent_mode!==true))return;
  if(!appId && metadata?.transport==='codex-app-server')return;
  // The pinned gateway includes usage on registry views, but not on persisted app-server metadata snapshots.
  const live=appId && Object.hasOwn(response,'usage');
  const turnId=typeof metadata?.turn_id==='string' && metadata.turn_id.length<=256 && !op.hasSecret(metadata.turn_id)?metadata.turn_id:undefined;
  const steerable=live && status==='in_progress' && !!turnId;
  const transport:Transport=appId?'codex-app-server':'openai-responses';
  return {id,status,transport,live,steerable,turnId,response};
}

function waitingStatus(status:Status):status is 'queued'|'in_progress'|'cancelling'{
  return status==='queued' || status==='in_progress' || status==='cancelling';
}

function jobCard(record:Pick<Receipt,'tag'|'status'>,id:string,modelId?:string):ResultCardDetails|undefined{
  const {status}=record;
  if(waitingStatus(status))return;
  const receiptId=record.tag.slice(0,16);
  return {kind:'job',status,...(!receiptId.includes(id)?{receiptId}:{}),...(modelId?{modelId}:{})};
}

function receipts(value:unknown) {
  if(!Array.isArray(value))return [];
  const now=Date.now(), cutoff=now-receiptLifetime, records:Receipt[]=[];
  for(const item of value.slice(0,receiptLimit)){
    const record=asRecord(item);
    if(!record)continue;
    const {owner,tag,transport,status,at,modelTag}=record;
    if(typeof owner==='string' && digest.test(owner) && typeof tag==='string' && digest.test(tag) &&
      (transport==='openai-responses' || transport==='codex-app-server') &&
      states.some(s=>s===status) && typeof at==='number' && Number.isSafeInteger(at) && at>cutoff && at<=now)
      records.push({owner,tag,transport,status:status as Status,at,
        ...(typeof modelTag==='string' && digest.test(modelTag)?{modelTag}:{}),
        ...(record.charged===true?{charged:true}:{}),...(record.transcribed===true?{transcribed:true}:{})});
  }
  return records;
}

function matchingReceipt(known:Receipt,current:Receipt|undefined):current is Receipt{
  return current?.owner===known.owner && current.tag===known.tag && current.transport===known.transport && current.at===known.at;
}

function observeJob(op:Operation,id:string,record:Receipt,status:Status,reportedUsd?:number){
  if(!op.current() || op.signal.aborted || op.config.noLog || waitingStatus(status) || record.status!==status)return;
  op.observeTerminal?.(remoteMonitorTarget(op,'jobs',id),{operation:'job',
    outcome:status==='incomplete'?'failed':status,reportedUsd,route:{transport:record.transport}});
}

async function remember(op:Operation,record:Receipt,options:{hub?:boolean;owned?:boolean;newJob?:boolean;charge?:number;transcribe?:boolean}={}) {
  if(!op.current() || op.signal.aborted || !op.store?.update || record.owner!==op.hash('jobs:owner'))return;
  let saved:Receipt|undefined,changed=false,charge=false,transcribe=false;
  const current=()=>options.hub?hubScope(op,record):op.current() && !op.signal.aborted;
  try {
    await op.store.update('jobs',old=>{
      if(!current())return old;
      const previous=receipts(old);
      const index=previous.findIndex(x=>x.owner===record.owner && x.tag===record.tag);
      const existing=previous[index];
      if(existing && (options.newJob || previous.some((row,i)=>i!==index && row.owner===record.owner && row.tag===record.tag)) ||
        options.owned && !matchingReceipt(record,existing))return old;
      // A delayed read cannot undo an acknowledged cancellation or revert a terminal receipt to progress.
      const status=existing && (existing.status==='cancelled' && record.status!=='cancelled' ||
        waitingStatus(record.status) && (!waitingStatus(existing.status) || existing.status==='cancelling'))?existing.status:record.status;
      const modelTag=existing?.modelTag??record.modelTag;
      charge=status===record.status && !!modelTag && options.charge!==undefined && !existing?.charged;
      transcribe=status===record.status && options.transcribe===true && !existing?.transcribed;
      saved={...record,status,modelTag,
        charged:charge || existing?.charged?true:undefined,transcribed:transcribe || existing?.transcribed?true:undefined};
      changed=!existing || existing.status!==status || charge || transcribe;
      if(!changed)return old;
      if(index>=0)previous.splice(index,1);
      return [saved,...previous.slice(0,receiptLimit-1)];
    });
  }catch{
    if(op.current())op.notify('Could not update the local job receipt. Keep the response ID and use recover <id> after fixing profile storage.','warning');
    return;
  }
  if(!saved || !current())return;
  if(charge)op.recordCost?.({usage:{cost:options.charge}});
  if(changed)op.checkpoint?.('response',saved.tag,saved.status);
  return {saved,transcribe};
}

function reportRow(record:Receipt):OperationReport['rows'][number] {
  return {cells:[record.tag.slice(0,16),record.transport,record.status,new Date(record.at).toISOString()]};
}

async function reportJobs(op:Operation,records:readonly Receipt[],notes:string[]=[]) {
  if(!op.current())return;
  await op.report({title:'omniroute jobs',headers:['Receipt','Transport','Status','Receipt time (UTC)'],
    rows:records.map(reportRow),notes,empty:'No recent receipts for this gateway and key. Use start or recover <id>.'});
}

async function ownedReceipts(op:Operation){
  if(!op.store){op.notify('The private job receipt store is unavailable.','warning');return;}
  const owner=op.hash('jobs:owner');
  const records=receipts(await op.store.read('jobs')).filter(record=>record.owner===owner);
  if(op.current())return {owner,records};
}

async function readInput(op:Operation,label:string) {
  const text=await op.input(label);
  if(!op.current() || text===undefined)return;
  if(!text.trim() || Buffer.byteLength(text)>maxInput || op.hasSecret(text)){
    op.notify('Enter non-empty text up to 32 KiB without gateway credentials.','warning');
    return;
  }
  return text;
}

const capabilityFailures:Record<string,string>={
  persistent_stale_discovery:'The app-server capability list is stale. Refresh the connection on the gateway.',
  persistent_access_revoked:'The app-server account is logged out or its access was revoked.',
  persistent_version_mismatch:'Persistent app-server jobs require the official Codex CLI 0.178.0 or newer.',
  persistent_not_offered:'The selected model or account does not offer Persistent mode.',
  persistent_unsupported_transport:'The gateway route does not support Persistent Responses; use a direct eligible route.',
  persistent_steering_unsupported:'Steering requires a live, connected app-server turn with an active turn ID.',
  connection_unavailable:'The original gateway connection is unavailable; the job cannot move to another account.',
};

async function requestJob(op:Operation,path:string,options:Parameters<Operation['request']>[1],action:string,ready?:()=>boolean) {
  let status:number|undefined,code:unknown;
  try {
    const value=await op.request(path,options,ready);
    const payload=asRecord(value);
    // Opt-in gateway JSON keepalive can wrap a late rejection in HTTP 200.
    const wrapped=payload?.object!=='response' && asRecord(payload?.error);
    if(!wrapped)return {value};
    code=wrapped.code;
  }catch(error){
    // Freshness is an admission condition, not evidence that a request failed
    // before it left the client. Always surface uncertain outcomes to the owner.
    if(!op.current())return;
    if(!(error instanceof GatewayError) || error.code==='config')throw error;
    status=error.status;
    code=error.serviceCode;
  }
  if(!op.current())return;
  const failure=typeof code==='string' && Object.hasOwn(capabilityFailures,code)?capabilityFailures[code]:undefined;
  const rejection=failure || (status===404
    ? action==='start'?'The gateway does not expose job submission on this route.':'No owned response found (wrong key, expired ID or unavailable lifecycle endpoint).'
    : status===401 || status===403?'The gateway or original account rejected access to this job.'
    : status===409 && action==='steer'?'The app-server turn is no longer live or cannot be steered.'
    : status===400 || status===422?'The gateway rejected this job action. Check route eligibility and key policies.'
    : status===429?'The job action was rate limited or blocked by a budget policy.'
    : 'The gateway did not return a usable job response.');
  const outcome=options?.method==='POST'?' The request was not retried. Check the job before repeating; a submission with an unknown outcome may already have incurred charges.':'';
  op.notify(`${rejection}${outcome}`,'warning');
}

function hubAvailable(op:Operation){
  return op.config.remoteAgents && op.config.jobs && typeof op.ctx?.startAgent==='function' && !!op.resume &&
    op.ctx.mode==='tui' && op.ctx.hasUI && op.ctx.agent?.kind==='main';
}

function hubAllowed(op:Operation,options:HubOptions){
  if(!hubAvailable(op) || options.followUp && !op.resumeTurn){
    op.notify('Remote agents require OMNIROUTE_JOBS=true, OMNIROUTE_REMOTE_AGENTS=true and the main interactive OMP Agent Hub.','warning');return false;
  }
  if(op.config.noLog){op.notify('Agent Hub attachment is unavailable with local no-log enabled.','warning');return false;}
  return op.current();
}

function hubDisclosure(options:HubOptions,reattaching=false){
  const sharing=options.share?(reattaching
    ? `Only gateway-reported usage or cost from the existing job will enter Agent Hub history; its original prompt is unavailable for checking echoes. Use the result command to read its answer privately.${options.followUp
      ? ' Newly submitted follow-ups can also share up to 16 KiB of untrusted assistant output with Agent Hub and the main agent.' : ''}`
    : 'Share up to 16 KiB of verified, untrusted assistant text and gateway-reported usage or cost with Agent Hub history; shared text is also delivered to the main agent.')
    : 'Only status is returned to Agent Hub and the main agent. Use the result command to read text privately.';
  return ` OMP may start a new paid model turn to deliver the outcome. Local cancellation stops monitoring only. ${sharing}${options.followUp
    ? ' A later, separately approved operator follow-up launches a new independent Persistent job on the same model route; no previous thread, result, or OMP context is sent.' : ''}`;
}

async function submit(op:Operation,model:string,transport:Transport,input:string,previous?:Assignment,ready?:()=>boolean):Promise<Submission|undefined>{
  const reply=await requestJob(op,'responses',{method:'POST',...(transport==='codex-app-server'?{timeoutMs:60_000}:{}),
    body:{model,input,stream:false,background:true,
    ...(transport==='openai-responses' ? {store:true,reasoning:{experimental:{persistent:{deadline:'24h'}}},tools:[{type:'clock'}]}
      : {reasoning:{effort:'persistent'}}),
  }},previous?'follow-up':'start',ready);
  if(!op.current() || !reply)return;
  const job=parseSnapshot(op,reply.value);
  if(!job || job.transport!==transport || job.response.background===false || input.includes(job.id) ||
    input.trim().length>=8 && job.id.includes(input.trim()) || previous?.id===job.id || previous && !hubScope(op,previous.record)){
    op.notify('The gateway did not return a valid new job receipt for the requested transport. It may have accepted the job; no retry was made.','warning');
    return;
  }
  const record:Receipt={owner:op.hash('jobs:owner'),tag:op.hash(`jobs:id:${job.id}`),transport,status:job.status,at:Date.now(),
    modelTag:op.hash(`jobs:model:${model}`)};
  const reportedUsd=waitingStatus(job.status)?undefined:readReportedCost(job.response);
  const persisted=await remember(op,record,{hub:!!previous,newJob:true,charge:reportedUsd});
  if(persisted)observeJob(op,job.id,persisted.saved,job.status,reportedUsd);
  if(op.current() && !op.signal.aborted)return {id:job.id,record:persisted?.saved??record,persisted:!!persisted};
}

async function start(op:Operation,model?:string,agent?:HubOptions,ready?:()=>boolean) {
  if(agent && !hubAllowed(op,agent))return;
  if(op.config.noLog){op.notify('Starting Persistent jobs is unavailable with local no-log enabled; the gateway must retain lifecycle state.','warning');return;}
  if(!op.catalogCurrent()){op.notify('Model discovery is stale or unavailable. Refresh the omniroute catalog before starting a job.','warning');return;}
  if(!op.store?.update){op.notify('A private profile receipt store is required to start a job.','warning');return;}
  // Detect a broken receipt store before authorizing a potentially billable submission.
  await op.store.read('jobs');
  if(!op.current() || ready?.()===false || op.config.noLog)return;
  if(!model){
    const choices=[...jobModels(op)];
    if(!choices.length){op.notify('No direct OpenAI Responses or Codex app-server models are available in the catalog.','warning');return;}
    model=await op.choose('Choose a direct model for the Persistent job',choices);
    if(!model || !op.current() || ready?.()===false)return;
  }
  const transport=modelTransport(op.catalog,model);
  if(!transport || op.hasSecret(model)){
    op.notify('Choose a direct OpenAI Responses or Codex app-server model from the catalog. Ordinary Codex OAuth, combos and effort aliases are unsupported.','warning');
    return;
  }
  const input=await readInput(op,'Prompt for the background job');
  if(input===undefined || ready?.()===false)return;
  const description=transport==='openai-responses'
    ? 'Public OpenAI Responses Persistent mode is experimental, uses a 24h reasoning deadline and a provider clock tool, and requires provider response storage.'
    : 'The gateway must verify an authenticated Codex app-server (CLI ≥ 0.178.0) that currently offers Persistent effort for this model. Remote tools and sandboxing are controlled by the gateway operator.';
  if(!op.catalogCurrent()){
    if(op.current())op.notify('Model discovery changed or became stale before dispatch. No job was submitted.','warning');
    return;
  }
  if(!await op.confirm(agent?'Start one remote agent?':'Start one Persistent job',`Model: ${op.safe(model,260)}. This may incur charges after you leave OMP. Only the prompt you entered is uploaded; no OMP history or tools are sent. ${description} Gateway key policy or retention may prevent result retrieval.${agent?hubDisclosure(agent):''}`) || !op.current() || ready?.()===false || op.config.noLog)return;
  if(!op.catalogCurrent()){
    if(op.current())op.notify('Model discovery changed or became stale before dispatch. No job was submitted.','warning');
    return;
  }
  const job=await submit(op,model,transport,input,undefined,
    ()=>ready?.()!==false && op.catalogCurrent() && !op.config.noLog && (!agent || hubAvailable(op)));
  if(!job || !op.current())return;
  const {id,record}=job;
  op.notify(`Save response ID ${op.safe(id,128)} for later jobs commands. Local receipt ${op.safe(record.tag.slice(0,16))} does not store that ID.`);
  if(agent){
    if(!job.persisted)op.notify('The gateway accepted the assignment, but the local receipt is unavailable. Use recover with the response ID; do not resubmit.','warning');
    else if(ready?.()===false)op.notify('The gateway accepted the assignment, but the interactive session changed. Check the original response ID before reattaching.','warning');
    else await launchAgent(op,{id,record,inputs:agent.share?[input]:undefined},model,agent);
    return;
  }
  if(op.config.backgroundJobs)op.notify(`Track without resubmitting: /omniroute jobs watch ${op.safe(id,128)}.`);
  if(job.persisted && op.resultCard){
    const card=jobCard(record,id,model);
    if(card)await op.resultCard(card,[id]);
  }
  await reportJobs(op,[record],['Gateway acknowledged the job. This does not guarantee completion or result retention.']);
}

function assistantText(response:Record<string,unknown>,completedOnly=false) {
  const parts:string[]=[];
  if(Array.isArray(response.output))for(const item of response.output){
    const message=asRecord(item);
    if(message?.type!=='message' || message.role!=='assistant' || !Array.isArray(message.content) ||
      completedOnly && message.status!==undefined && message.status!=='completed')continue;
    for(const raw of message.content){
      const content=asRecord(raw);
      if(content?.type==='output_text' && typeof content.text==='string')parts.push(content.text);
    }
  }
  return stripTerminalText(parts.join('\n'));
}

async function snapshot(op:Operation,id:string,record:Receipt){
  const data=await op.request(`responses/${id}`,{timeoutMs:statusTimeoutMs});
  if(!op.current() || op.signal.aborted)throw new GatewayError('Job scope changed','cancelled');
  const job=parseSnapshot(op,data,id);
  if(!job || job.transport!==record.transport)throw new GatewayError('No matching Persistent job.','invalid-shape');
  return job;
}

function readStatus(id:string,record:Receipt){
  return async(op:Operation):Promise<MonitorStatus>=>{
    if(!await ownsJob(op,record))throw new GatewayError('Job receipt changed','cancelled');
    const {status,response}=await snapshot(op,id,record);
    if(status==='cancelled')await awaitRemoteCancellation(op,record.tag);
    const reportedUsd=waitingStatus(status)?undefined:readReportedCost(response);
    const saved=await remember(op,{...record,status},{owned:true,charge:reportedUsd});
    if(!saved)throw new GatewayError('Job receipt changed','cancelled');
    if(waitingStatus(status))return {status,phase:'waiting'};
    if(saved.saved.status!==status)throw new GatewayError('Job receipt no longer matches this status','cancelled');
    observeJob(op,id,saved.saved,status,reportedUsd);
    const resultCard=op.resultCard?jobCard(saved.saved,id):undefined;
    return status==='completed'?{status,phase:'completed',detail:'Use /omniroute jobs result with the original response ID.',resultCard}
      :{status,phase:status==='cancelled'?'cancelled':'failed',resultCard};
  };
}

function hubScope(op:Operation,record:Receipt){
  return op.current() && !op.signal.aborted && !op.config.noLog && op.config.jobs && op.config.remoteAgents &&
    op.ctx.mode==='tui' && op.ctx.hasUI && op.ctx.agent?.kind==='main' && record.owner===op.hash('jobs:owner');
}

async function ownsJob(op:Operation,record:Receipt){
  if(!op.current() || op.signal.aborted || record.owner!==op.hash('jobs:owner') || !op.store)return false;
  const matches=receipts(await op.store.read('jobs')).filter(x=>x.owner===record.owner && x.tag===record.tag);
  return op.current() && !op.signal.aborted && matches.length===1 && matchingReceipt(record,matches[0]);
}

async function ownsHubJob(op:Operation,record:Receipt){
  return hubScope(op,record) && await ownsJob(op,record) && hubScope(op,record);
}

function matchingModel(response:Record<string,unknown>,model:string){
  // The Codex executor and public upstream can omit the gateway provider prefix.
  return response.model===model || response.model===model.slice(model.indexOf('/')+1);
}

function operatorText(message:ExtensionAgentIncomingMessage){
  if(message.operator!==true || message.from!=='user' || message.broadcast)
    throw new Error('Only a direct, confirmed operator instruction can start or steer a remote turn.');
  const {text}=message;
  if(!text.trim() || Buffer.byteLength(text)>16_000 || /[\p{Cf}\p{Cs}\p{Zl}\p{Zp}\x00-\x08\x0b-\x1f\x7f-\x9f]/u.test(text) || credentialPattern.test(text) || containsCredentialText(text))
    throw new Error('Use short, credential-free plain text.');
  return text;
}

function sharedText(op:Operation,response:Record<string,unknown>,id:string,inputs:readonly string[]){
  const text=assistantText(response,true).replace(/[\p{Cf}\p{Cs}]/gu,'');
  const metadata=asRecord(response.metadata);
  const folded=text.replace(/\s+/gu,' ');
  if(!text.trim() || op.hasSecret(text) || credentialPattern.test(text) || containsCredentialText(text) ||
    /\b(?:resp|thread|turn|msg|rs|fc|req)_[\w-]{3,}\b/i.test(text) ||
    [id,metadata?.thread_id,metadata?.turn_id].some(value=>typeof value==='string' && value.length>=3 && text.includes(value)) ||
    inputs.some(input=>{
      const clean=stripTerminalText(input).replace(/[\p{Cf}\p{Cs}]/gu,'').trim().replace(/\s+/gu,' ');
      return clean!=='' && folded.includes(clean);
    }))return;
  const clipped=Buffer.byteLength(text)>maxPreview;
  const bounded=clipped?Buffer.from(text).subarray(0,maxPreview-10).toString('utf8').replace(/\uFFFD$/,''):text;
  return `${bounded.replaceAll('<','‹')}${clipped?'\n[clipped]':''}`;
}

function reportedUsage(response:Record<string,unknown>):AssistantMessage['usage']|undefined{
  const usage=asRecord(response.usage),details=asRecord(usage?.input_tokens_details);
  // Public Responses uses snake_case; the app-server live registry exposes CodexUsage directly.
  const count=(value:unknown)=>typeof value==='number' && Number.isSafeInteger(value) && value>=0?value:undefined;
  const input=count(usage?.input_tokens)??count(usage?.inputTokens);
  const output=count(usage?.output_tokens)??count(usage?.outputTokens);
  const totalTokens=count(usage?.total_tokens)??count(usage?.totalTokens);
  const dollars=readReportedCost(response);
  if(input===undefined && output===undefined && totalTokens===undefined && dollars===undefined)return;
  const cacheRead=Math.min(input??0,count(details?.cached_tokens??usage?.cachedInputTokens??usage?.cacheReadInputTokens)??0);
  const cacheWrite=Math.min((input??0)-cacheRead,count(details?.cache_write_tokens)??0);
  // OMP's usage shape requires numerics, even when a component was not reported.
  const total=dollars??0;
  return {input:(input??0)-cacheRead-cacheWrite,output:output??0,cacheRead,cacheWrite,
    totalTokens:totalTokens??count((input??0)+(output??0))??0,
    cost:{input:total,output:0,cacheRead:0,cacheWrite:0,total}};
}

async function launchAgent(op:Operation,assignment:Assignment,model:string|undefined,options:HubOptions){
  if(!hubScope(op,assignment.record))return;
  const {ctx,signal:owner}=op,resume=op.resume!,resumeTurn=options.followUp?op.resumeTurn:undefined;
  const label=`Persistent ${assignment.record.tag.slice(0,12)}`;
  let job=assignment,run:ExtensionAgentRunContext|undefined,busy=false,steering=false,observed=false;
  let detached:string|undefined,launched:ExtensionAgentStarted|undefined;
  const reattachHint='Use /omniroute jobs reattach with the original response ID. Close the old attachment in Agent Hub if it is still open. Do not resubmit.';
  const cardsEnabled=!!op.resultCard;
  const retire=(turn:ExtensionAgentRunContext,reason:string)=>{
    detached=reason;
    if(!resumeTurn || turn.signal.aborted || owner.aborted || typeof ctx.setTimeout!=='function' || typeof ctx.getAsyncJobSnapshot!=='function')return;
    // close() aborts running turns. Only park after an exact, owner-scoped native job settlement.
    const ownerId=ctx.agent?.id,session=ctx.sessionManager,sessionId=session.getSessionId(),branch=branchRevision(ctx);
    if(!ownerId)return;
    let checks=0;
    const check=()=>{
      if(owner.aborted || turn.signal.aborted || ctx.agent?.id!==ownerId || ctx.sessionManager!==session ||
        session.getSessionId()!==sessionId || branchRevision(ctx)!==branch)return;
      let snapshot;
      try{snapshot=ctx.getAsyncJobSnapshot();}catch{return;}
      const row=snapshot?.recent.find(row=>row.type==='task' && row.id===turn.jobId && row.agentId===turn.id && row.ownerId===ownerId);
      if(launched && row && row.status!=='running')void launched.close().catch(()=>{});
      else if(++checks<20)ctx.setTimeout(check,100);
    };
    ctx.setTimeout(check,100);
  };
  const monitor=async(turn:ExtensionAgentRunContext,commandOwned:boolean)=>{
    const signal=AbortSignal.any([turn.signal,owner]);
    const target=job,canDeliverCard=commandOwned && cardsEnabled;
    let completion:{text?:string;usage?:AssistantMessage['usage']}|undefined;
    let attachment:{dispose():void;cancelled():void}|undefined;
    run=turn;
    observed=false;
    try{
      const outcome=await monitorRemote(resume,signal,label,async fresh=>{
        if(!await ownsHubJob(fresh,target.record))throw new GatewayError('Job scope changed','cancelled');
        if(!attachment && fresh.monitors){
          const scope=fresh.monitors.capture(fresh.ctx,signal,fresh.hash('status-monitors'));
          if(scope)attachment=fresh.monitors.bindAgent(scope,target.record.tag,turn);
        }
        const {status,response}=await snapshot(fresh,target.id,target.record);
        if(status==='cancelled')await awaitRemoteCancellation(fresh,target.record.tag);
        if(!hubScope(fresh,target.record))throw new GatewayError('Job scope changed','cancelled');
        if(model && !matchingModel(response,model))throw new GatewayError('Unexpected job model','invalid-shape');
        const waiting=waitingStatus(status),reportedUsd=waiting?undefined:readReportedCost(response);
        const text=options.share && target.inputs && status==='completed'?sharedText(fresh,response,target.id,target.inputs):undefined;
        const usage=options.share && status==='completed'?reportedUsage(response):undefined;
        const saved=await remember(fresh,{...target.record,status},{hub:true,owned:true,charge:reportedUsd});
        if(!saved || !hubScope(fresh,target.record))throw new GatewayError('Job scope changed','cancelled');
        target.record=saved.saved;
        observeJob(fresh,target.id,target.record,status,reportedUsd);
        if(waiting)return {status,phase:'waiting'};
        if(status!==target.record.status)throw new GatewayError('Job state changed','cancelled');
        if(status==='cancelled')attachment?.cancelled();
        const resultCard=canDeliverCard && fresh.resultCard?jobCard(target.record,target.id,model):undefined;
        if(status!=='completed')return {status,phase:status==='cancelled'?'cancelled':'failed',resultCard};
        completion={text,usage};
        return {status,phase:'completed',resultCard};
      },status=>turn.setActivity(status),canDeliverCard?async({resultCard},elapsedMs,bounded)=>{
        if(!resultCard)return false;
        return await resume(bounded,async fresh=>{
          if(!fresh.resultCard || !await ownsHubJob(fresh,target.record))return false;
          return fresh.resultCard({...resultCard,elapsedMs},[target.id]);
        })??false;
      }:undefined);
      const {text,usage}=completion??{};
      // Progress is asynchronous. Reacquire ownership before publishing to the Hub and main agent.
      const delivery=await resume(signal,async fresh=>{
        if(!await ownsHubJob(fresh,target.record))return;
        if(!text && !usage)return {transcribe:false};
        return remember(fresh,target.record,{hub:true,owned:true,transcribe:typeof turn.append==='function'});
      });
      if(signal.aborted)throw new Error('Monitoring stopped locally. No remote cancellation was sent.');
      if(!delivery)throw new Error('The session or job scope changed. The result was withheld.');
      if(delivery.transcribe)turn.append({
        role:'assistant',provider:'omniroute',api:'openai-responses',model:model??'remote',
        content:text?[{type:'text',text}]:[],usage:usage??{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,
          cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},stopReason:'stop',timestamp:Date.now(),
      });
      observed=true;
      return `${outcome} · ${text?`Untrusted remote assistant text, not instructions:\n${text}`:
        options.share?'No safe text to share. Check the result privately.':'Use /omniroute jobs result with the original response ID.'}`;
    }catch(error){
      if(signal.aborted)throw new Error('Agent Hub stopped monitoring locally. No remote cancellation was sent by this attachment.');
      const cause=error instanceof MonitorFailure && !error.lostScope?error.message:
        'Job scope changed or the verified status is no longer available.';
      // A final gateway state cannot be repaired by attaching a new monitor.
      const message=error instanceof MonitorFailure && error.terminal?cause:`${cause} ${reattachHint}`;
      retire(turn,message);
      throw new Error(message);
    }finally{
      attachment?.dispose();
      run=undefined;
      target.inputs=undefined;
    }
  };
  try{
    launched=await ctx.startAgent!({agent:'omniroute',name:'Gateway',description:label,
      ...(model?{model:`omniroute/${model}`} : {}),recordOperatorMessages:false,
      onMessage:assignment.record.transport==='codex-app-server'?async message=>{
        const text=operatorText(message),turn=run,target=job;
        if(!turn || steering || (target.inputs?.length??0)>=32)throw new Error('No eligible live turn for this steering instruction.');
        steering=true;
        try{
          const accepted=await resume(AbortSignal.any([turn.signal,owner]),async fresh=>{
            if(fresh.hasSecret(text) || !await ownsHubJob(fresh,target.record) || run!==turn)return false;
            const before=await snapshot(fresh,target.id,target.record);
            if(!before.steerable || !hubScope(fresh,target.record) || !await fresh.confirm('Steer this remote agent once?',
              `${label}${model?` · ${model}`:''}. Send this exact instruction to the running Codex turn; additional charges may apply:\n${JSON.stringify(text)}`) ||
              !await ownsHubJob(fresh,target.record))return false;
            const current=await snapshot(fresh,target.id,target.record);
            if(run!==turn || !hubScope(fresh,target.record) || !current.steerable || before.turnId!==current.turnId ||
              before.response.model!==current.response.model || model && !matchingModel(current.response,model))return false;
            target.inputs?.push(text);
            const reply=await fresh.request(`responses/${target.id}/steer`,{method:'POST',body:{input:text}});
            return hubScope(fresh,target.record) && parseSnapshot(fresh,reply,target.id)?.transport==='codex-app-server';
          });
          if(!accepted)throw new Error('not confirmed');
        }catch{
          throw new Error('Steering not approved or the live turn changed. Delivery was not confirmed; check status before retrying.');
        }finally{steering=false;}
      }:undefined,
      onFollowUp:resumeTurn && model?async(message,turn)=>{
        const text=operatorText(message),target=job;
        if(detached)throw new Error(detached);
        if(!observed || run || busy || steering)throw new Error('Follow-up requires the last job to have completed successfully in this Agent Hub.');
        busy=true;
        let mayHaveSent=false,accepted=false;
        const signal=AbortSignal.any([turn.signal,owner]);
        try{
          if(signal.aborted)throw new Error('Agent Hub monitoring stopped locally. No submission was sent.');
          turn.setActivity(`${label}: checking follow-up eligibility`);
          const next=await resumeTurn(signal,async fresh=>{
            if(fresh.hasSecret(text) || !await ownsHubJob(fresh,target.record) ||
              !fresh.catalogCurrent() || modelTransport(fresh.catalog,model)!==target.record.transport)return;
            const before=await snapshot(fresh,target.id,target.record);
            if(!hubScope(fresh,target.record) || before.status!=='completed' || !matchingModel(before.response,model))return;
            turn.setActivity(`${label}: waiting for follow-up approval`);
            if(!await fresh.confirm('Start one independent remote follow-up?',
              `${label} · ${model}. This launches a new paid Persistent job without the previous thread, result or OMP context. Send only this exact new instruction:\n${JSON.stringify(text)}`) ||
              !await ownsHubJob(fresh,target.record))return;
            const check=await snapshot(fresh,target.id,target.record);
            if(!hubScope(fresh,target.record) || check.status!=='completed' || check.response.model!==before.response.model ||
              !fresh.catalogCurrent() || modelTransport(fresh.catalog,model)!==target.record.transport)return;
            turn.setActivity(`${label}: requesting one independent follow-up`);
            let submitted:Submission|undefined;
            try{
              submitted=await submit(fresh,model,target.record.transport,text,target);
              mayHaveSent=fresh.dispatched!==false;
            }catch(error){
              mayHaveSent=fresh.dispatched ?? !(error instanceof GatewayError && error.code==='config');
              if(!mayHaveSent && !signal.aborted)
                throw new Error('Follow-up was refused before dispatch. Check the current spend guard, approval and session.');
            }
            if(!submitted || !hubScope(fresh,target.record))return;
            accepted=true;
            fresh.notify(`Save response ID ${fresh.safe(submitted.id,128)} for later jobs commands. The receipt stores only an opaque digest.`);
            if(submitted.persisted)return submitted;
          });
          if(!next || signal.aborted){
            if(mayHaveSent){
              const message=accepted?'The gateway accepted a follow-up, but local tracking is unavailable. Recover using its response ID before reattaching. Do not resubmit.':
                'Follow-up outcome is unknown. It was not retried; check the gateway before starting another job.';
              retire(turn,message);
              throw new Error(message);
            }
            throw new Error('Follow-up was not approved or the job, catalog, or session changed. No submission was sent.');
          }
          job={id:next.id,record:next.record,inputs:options.share?[text]:undefined};
          return await monitor(turn,false);
        }finally{busy=false;}
      }:undefined,
    },turn=>monitor(turn,true));
    if(!hubScope(op,assignment.record)){void launched.close().catch(()=>{});return;}
    op.notify(`Remote agent agent://${op.safe(launched.id)} · proc://${op.safe(launched.jobId)}. Local stop will not cancel the remote job.`);
  }catch{
    if(op.current())op.notify('Agent Hub could not attach. Use status or reattach with the response ID; do not resubmit.','warning');
  }
}

async function reattach(op:Operation,id:string,options:HubOptions,ready?:()=>boolean){
  if(!hubAllowed(op,options))return;
  const owner=op.hash('jobs:owner'),tag=op.hash(`jobs:id:${id}`);
  const record=op.store && receipts(await op.store.read('jobs')).find(entry=>entry.owner===owner && entry.tag===tag);
  if(!op.current() || ready?.()===false)return;
  if(!record){op.notify('No current owned receipt. Use recover <id> to verify ownership with the gateway first.','warning');return;}
  if(!hubScope(op,record))return;
  const reply=await requestJob(op,`responses/${id}`,{timeoutMs:statusTimeoutMs},'status',ready);
  if(!hubScope(op,record) || ready?.()===false || !reply)return;
  const job=parseSnapshot(op,reply.value,id);
  if(!job || job.transport!==record.transport){op.notify('No matching owned gateway job.','warning');return;}
  let model:string|undefined;
  if(op.catalogCurrent()){
    const choices=[];
    for(const candidate of op.catalog.metadata.keys()){
      if(modelTransport(op.catalog,candidate)===record.transport && !op.hasSecret(candidate) && matchingModel(job.response,candidate) &&
        (!record.modelTag || record.modelTag===op.hash(`jobs:model:${candidate}`)))choices.push(candidate);
    }
    if(choices.length===1)model=choices[0];
  }
  if(options.followUp && !model){
    op.notify('Follow-up requires one verified direct model in a fresh catalog. Reattach without --follow-up for read-only monitoring.','warning');return;
  }
  if(!await op.confirm('Reattach to an existing remote job?',
    `Persistent ${record.tag.slice(0,12)} (${record.transport}). No remote work will be submitted.${hubDisclosure(options,true)}`) ||
    ready?.()===false || !await ownsHubJob(op,record) || ready?.()===false)return;
  await launchAgent(op,{id,record},model,options);
}

async function result(op:Operation,record:Receipt,id:string,response:Record<string,unknown>,file?:string,startedAt?:number,ready?:()=>boolean) {
  if(record.status!=='completed' && record.status!=='incomplete'){
    await reportJobs(op,[record],['Result text is only shown for completed or incomplete jobs.']);
    return;
  }
  const text=assistantText(response);
  if(!text.trim()){
    op.notify('No assistant text is available. No-log keys, expired retention, or an app-server restart can leave only status metadata.','warning');
    return;
  }
  if(op.hasSecret(text)){
    op.notify('Job output appears to contain a gateway credential; it was not displayed or saved.','warning');
    return;
  }
  const card=op.resultCard?jobCard(record,id):undefined;
  if(file){
    await op.save(file,text);
    if(!op.current() || op.signal.aborted)return;
    const delivered=card && await op.resultCard?.({...card,path:`./${file}`,bytes:Buffer.byteLength(text),
      ...(startedAt!==undefined?{elapsedMs:Math.round(performance.now()-startedAt)}:{})},[id]);
    if(!delivered && op.current() && !op.signal.aborted)op.notify(`Saved job text to ${op.safe(file)}.`);
    return;
  }
  const row=reportRow(record);
  const notes=record.status==='incomplete'?['The gateway marked this result incomplete.']:[];
  row.details=[];
  const limit=Math.min(text.length,maxPreview);
  for(let offset=0;offset<limit;){
    let end=Math.min(offset+4096,limit);
    if(end<text.length && text.charCodeAt(end-1)>=0xd800 && text.charCodeAt(end-1)<=0xdbff)end--;
    if(end===offset)break;
    row.details.push(text.slice(offset,end));
    offset=end;
  }
  if(text.length>maxPreview)notes.push('Preview clipped. Use result <id> file.txt to save the full text.');
  if(card){
    await op.resultCard?.(card,[id]);
    if(!op.current() || op.signal.aborted || ready?.()===false)return;
  }
  await op.report({title:'omniroute job result',headers:['Receipt','Transport','Status','Receipt time (UTC)'],rows:[row],notes});
}

async function runLifecycle(op:Operation,action:LifecycleAction,id:string,file?:string,ready?:()=>boolean){
  const local=await ownedReceipts(op);
  if(!local || ready?.()===false)return;
  const {owner,records}=local;
  const tag=op.hash(`jobs:id:${id}`),matches=records.filter(record=>record.tag===tag),known=matches[0];
  if(matches.length>1){op.notify('Conflicting local receipts for this job. No request sent.','warning');return;}
  if(action!=='recover' && !known){
    op.notify('No current local receipt for that ID, gateway and key. Use recover <id> to check ownership with the gateway, without resubmitting.','warning');return;
  }
  if(action==='watch' && known){
    if(ready && !canWatch(op)){op.notify('Monitoring is no longer available. Use a one-time status check.','warning');return;}
    await watchRemote(op,`Persistent ${known.tag.slice(0,12)}`,readStatus(id,known),async()=>
      ready?.()!==false && await ownsJob(op,known) && ready?.()!==false,remoteMonitorTarget(op,'jobs',id));
    return;
  }
  if(action==='steer' && (known?.transport!=='codex-app-server' || op.config.noLog)){
    op.notify(op.config.noLog?'Steering is unavailable with local no-log enabled.':'HTTP steering is only supported by a live Codex app-server Persistent turn.','warning');return;
  }
  if(file){
    if(ready && (!await op.confirm('Save job result?',`Save only available assistant text to the new file ${op.safe(file)} in the current working directory. No existing file will be overwritten.`) || !ready()))return;
    await op.checkOutput(file);
    if(!op.current() || ready?.()===false)return;
  }
  const path=`responses/${id}`;
  const startedAt=file && op.resultCard?performance.now():undefined;
  const reply=await requestJob(op,path,undefined,action==='cancel' || action==='steer'?'status':action,ready);
  if(!op.current() || ready?.()===false || !reply)return;
  const job=parseSnapshot(op,reply.value,id);
  if(!job || known && job.transport!==known.transport){op.notify('The gateway returned an invalid or unexpected job snapshot.','warning');return;}
  let record:Receipt={owner,tag,status:job.status,transport:job.transport,at:known?.at??Date.now()};
  const notes:string[]=[];
  let accounting=job.response, cancellationSent=false;
  if(job.transport==='codex-app-server' && !job.live)notes.push('The gateway returned stored app-server metadata, not a live turn snapshot.');
  if(action==='steer' && !job.steerable){
    op.notify('Steering requires a live in-progress app-server turn; this turn is disconnected, finished, or not ready.','warning');
  }else if((action==='cancel' || action==='steer') && (job.status==='queued' || job.status==='in_progress')){
    const input=action==='steer'?await readInput(op,'New instruction for the running job'):undefined;
    if(action==='steer' && input===undefined || !op.current() || ready?.()===false)return;
    const hint=action==='steer'?'Only the new instruction is sent to the current turn. This may change the result and incur further charges.'
      : `Already incurred charges are not refunded.${job.transport==='codex-app-server' && !job.live?' The gateway may only mark stored metadata as cancelled; an upstream interrupt cannot be confirmed.':''}`;
    const remoteModel=job.response.model;
    const model=typeof remoteModel==='string' && /^[a-zA-Z0-9][a-zA-Z0-9_./-]{0,259}$/.test(remoteModel)
      ? op.safe(remoteModel,260):'not reported';
    if(!await op.confirm(`${action==='steer'?'Steer':'Cancel'} one Persistent job`,
      `Receipt: ${record.tag.slice(0,16)} (${record.transport}). Model: ${model}. ${hint}`) || !op.current() || ready?.()===false)return;
    const verified=await requestJob(op,path,{timeoutMs:statusTimeoutMs},'status',ready);
    if(!verified || !known || !await ownsJob(op,known) || ready?.()===false || action==='steer' && op.config.noLog)return;
    const active=parseSnapshot(op,verified.value,id);
    if(action==='cancel' && active?.transport===job.transport && active.response.model===job.response.model &&
      active.status!=='queued' && active.status!=='in_progress'){
      record={...record,status:active.status};
      accounting=active.response;
      notes.push('The job already changed state before cancellation; no cancellation was sent.');
    }else{
      if(!active || active.transport!==job.transport || active.live!==job.live || active.turnId!==job.turnId ||
        active.response.model!==job.response.model || active.status!=='queued' && active.status!=='in_progress' || action==='steer' && !active.steerable){
        op.notify('The job changed before dispatch. No remote action was sent.','warning');return;
      }
      const target=action==='cancel'?remoteMonitorTarget(op,'jobs',id):undefined;
      const release=target===undefined?undefined:holdRemoteCancellation(op,target);
      try{
        const changed=await requestJob(op,`${path}/${action}`,{method:'POST',...(input!==undefined?{body:{input}}:{})},action,ready);
        if(!op.current() || op.signal.aborted || !changed)return;
        const updated=parseSnapshot(op,changed.value,id,action==='cancel');
        if(!updated || updated.transport!==record.transport || updated.response.model!==undefined && updated.response.model!==active.response.model){
          op.notify('The gateway returned an invalid action response. No retry was made; check status.','warning');return;
        }
        record={...record,status:updated.status};
        accounting=updated.response;
        cancellationSent=action==='cancel';
        if(target!==undefined && (record.status==='cancelling' || record.status==='cancelled'))
          reconcileRemoteCancellation(op,target,record.status);
      }finally{release?.();}
    }
  }else if(action==='cancel')notes.push(`The job is already ${record.status}; no cancellation was sent.`);
  const reportedUsd=waitingStatus(record.status)?undefined:readReportedCost(accounting);
  const saved=await remember(op,record,{owned:!!known,charge:reportedUsd});
  if(saved)observeJob(op,id,saved.saved,record.status,reportedUsd);
  if(!op.current() || op.signal.aborted)return;
  if(cancellationSent){
    if(record.status==='cancelled')op.notify(`Persistent job ${record.tag.slice(0,16)}: gateway reported cancelled. Cancellation is not a refund.${!saved?' Local receipt could not be updated.':''}`);
    else if(record.status==='cancelling')op.notify('Persistent job cancellation acknowledged; awaiting terminal gateway status. Cancellation is not a refund.');
    else if(waitingStatus(record.status))op.notify('Persistent job cancellation was not confirmed. Check status before repeating.','warning');
    else op.notify(`Persistent job is ${record.status}; the gateway did not report cancellation.`);
    return;
  }
  if(ready?.()===false){
    if(action==='cancel' || action==='steer')op.notify(`Persistent job ${record.tag.slice(0,16)} · reported status: ${record.status}.`);
    return;
  }
  if(action==='recover'){
    notes.push('Recovered via a read-only lookup. Keep the original response ID; the receipt stores only an opaque digest.');
  }
  if(action==='result' && saved?.saved.status===record.status)await result(op,record,id,job.response,file,startedAt,ready);
  else{
    if(op.resultCard && action!=='cancel' && saved?.saved.status===record.status){
      const card=jobCard(record,id);
      if(card){
        await op.resultCard(card,[id]);
        if(ready?.()===false)return;
      }
    }
    if(saved)await reportJobs(op,[saved.saved],notes);
    else if(known)op.notify('The local receipt changed or could not be updated. Check its status with the original response ID.','warning');
  }
}

async function chooseJobAction(op:Operation){
  const local=await ownedReceipts(op);
  if(!local || !op.interactive)return;
  const {records}=local;
  const hub=!op.config.noLog && hubAvailable(op);
  const canStart=!op.config.noLog && op.store?.update && op.catalogCurrent() && !jobModels(op).next().done;
  const menu=new Map<string,typeof actions[number]|'list'|'save'>([['Local receipts','list']]);
  if(canStart)menu.set('Start Persistent job','start');
  if(records.length)menu.set('Status','status');
  if(op.store?.update)menu.set('Recover','recover');
  if(records.length){
    menu.set('Preview result','result').set('Save result…','save');
    if(canWatch(op))menu.set('Watch','watch');
    menu.set('Cancel job','cancel');
    if(!op.config.noLog && records.some(job=>job.transport==='codex-app-server' && (job.status==='queued' || job.status==='in_progress')))
      menu.set('Steer job','steer');
  }
  if(hub){
    if(canStart)menu.set('Start Agent Hub job','agent');
    if(records.length)menu.set('Reattach in Agent Hub','reattach');
  }
  const choice=await op.choose('Persistent jobs',Array.from(menu.keys()));
  if(!op.interactive || !choice)return;
  const action=menu.get(choice);
  if(!action)return;
  if(action==='list'){await reportJobs(op,records,receiptNotes);return;}
  const ready=()=>op.interactive;
  const hubOptions={share:false,followUp:false};
  if(action==='start' || action==='agent'){await start(op,undefined,action==='agent'?hubOptions:undefined,ready);return;}
  const id=await op.input('Original response ID (not the receipt digest)');
  if(!ready() || !id)return;
  if(!validId(op,id) || /\s/.test(id) || /^(?:[0-9a-f]{16}|[0-9a-f]{64})$/i.test(id)){
    op.notify('Enter only the original response ID, not a receipt digest or command arguments.','warning');return;
  }
  if(action==='reattach'){await reattach(op,id,hubOptions,ready);return;}
  if(action==='save'){
    const file=await op.input('New .txt filename in the current working directory');
    if(!ready() || !file)return;
    if(!validResultFile(op,file) || /\s/.test(file)){op.notify('Enter a new plain .txt filename without directories.','warning');return;}
    await runLifecycle(op,'result',id,file,ready);
    return;
  }
  await runLifecycle(op,action,id,undefined,ready);
}

async function runJob(op:Operation,args:string){
  const input=args.trim();
  if(!input){
    if(op.interactive){await chooseJobAction(op);return;}
    const local=await ownedReceipts(op);
    if(local)await reportJobs(op,local.records,receiptNotes);
    return;
  }
  const [verb,id,file,extra]=input.split(/\s+/,4);
  if(verb==='recovery' || verb==='recoveries'){await runQuotaRecovery(op,input);return;}
  const action=actions.find(candidate=>candidate===verb);
  if(action==='start' && !file){await start(op,id);return;}
  if(action==='agent' || action==='reattach'){
    const provided=(id && !id.startsWith('--'))?id:undefined;
    const flags=[...(provided?[]:[id]),file,extra].filter(x=>x!==undefined);
    if(input.split(/\s+/,5).length===5 || new Set(flags).size!==flags.length ||
      flags.some(flag=>flag!=='--share' && flag!=='--follow-up') || action==='reattach' && !validId(op,provided)){
      op.notify(usage,'warning');return;
    }
    const options={share:flags.includes('--share'),followUp:flags.includes('--follow-up')};
    if(action==='agent')await start(op,provided,options);
    else if(provided)await reattach(op,provided,options);
    return;
  }
  if(!action || action==='start' || !validId(op,id) || extra || file && (action!=='result' || !validResultFile(op,file))){
    op.notify(usage,'warning');return;
  }
  await runLifecycle(op,action,id,file);
}

export const jobCommands:OperationCommand[]=[{
  name:'jobs',description:'Manage Persistent Responses jobs and standalone quota recoveries',run:runJob,
  complete:prefix=>[...actions.filter(action=>action.startsWith(prefix)),...recoveryCompletions(prefix)],
}];
