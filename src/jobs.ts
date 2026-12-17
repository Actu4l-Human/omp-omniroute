import {stripVTControlCharacters} from 'node:util';
import type {Catalog} from './catalog.ts';
import {asRecord,GatewayError} from './gateway.ts';
import type {Operation,OperationCommand,OperationReport} from './operations.ts';

const actions=['start','status','cancel','steer','result','recover'] as const;
const usage='/omniroute-jobs [start [provider/model] | status <id> | cancel <id> | steer <id> | result <id> [file.txt] | recover <id>]';
const states=['queued','in_progress','completed','incomplete','failed','cancelled'] as const;
type Status=typeof states[number];
type Transport='openai-responses'|'codex-app-server';
type Receipt={owner:string;tag:string;transport:Transport;status:Status;at:number};
const receiptLimit=100;
const receiptLifetime=26*60*60*1000;
const digest=/^[0-9a-f]{64}$/;
const maxInput=32*1024;
const maxPreview=16_384;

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
  const steerable=live && status==='in_progress' && typeof metadata?.turn_id==='string' && metadata.turn_id.length>0;
  const transport:Transport=appId?'codex-app-server':'openai-responses';
  return {id,status,transport,live,steerable,response};
}

function receipts(value:unknown) {
  if(!Array.isArray(value))return [];
  const now=Date.now(), cutoff=now-receiptLifetime, records:Receipt[]=[];
  for(const item of value.slice(0,receiptLimit)){
    const record=asRecord(item);
    if(!record)continue;
    const {owner,tag,transport,status,at}=record;
    if(typeof owner==='string' && digest.test(owner) && typeof tag==='string' && digest.test(tag) &&
      (transport==='openai-responses' || transport==='codex-app-server') &&
      states.some(s=>s===status) && typeof at==='number' && Number.isSafeInteger(at) && at>cutoff && at<=now)
      records.push({owner,tag,transport,status:status as Status,at});
  }
  return records;
}

async function remember(op:Operation,record:Receipt) {
  if(!op.current())return;
  try {
    await op.store?.update?.('jobs',old=>{
      if(!op.current())return old;
      const previous=receipts(old);
      const index=previous.findIndex(x=>x.owner===record.owner && x.tag===record.tag);
      if(index>=0){
        const saved=previous[index];
        if(saved.status===record.status ||
          (record.status==='queued' || record.status==='in_progress') &&
          saved.status!=='queued' && saved.status!=='in_progress')return old;
        previous.splice(index,1);
      }
      return [record,...previous.slice(0,receiptLimit-1)];
    });
  }catch{
    if(op.current())op.notify('Could not update the local job receipt. Keep the response ID and use recover <id> after fixing profile storage.','warning');
  }
}

function reportRow(record:Receipt):OperationReport['rows'][number] {
  return {cells:[record.tag.slice(0,16),record.transport,record.status,new Date(record.at).toISOString()]};
}

async function reportJobs(op:Operation,records:readonly Receipt[],notes:string[]=[]) {
  if(!op.current())return;
  await op.report({title:'omniroute jobs',headers:['Receipt','Transport','Status','Receipt time (UTC)'],
    rows:records.map(reportRow),notes,empty:'No recent receipts for this gateway and key. Use start or recover <id>.'});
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
  persistent_stale_discovery:'The gateway has no fresh app-server capability discovery. Refresh the connection on the gateway.',
  persistent_access_revoked:'The app-server account is logged out or its access was revoked.',
  persistent_version_mismatch:'Persistent app-server jobs require the official Codex CLI 0.178.0 or newer.',
  persistent_not_offered:'The selected model or account does not offer Persistent mode.',
  persistent_unsupported_transport:'The gateway route does not support Persistent Responses; use a direct eligible route.',
  persistent_steering_unsupported:'Steering requires a live, connected app-server turn with an active turn ID.',
  connection_unavailable:'The original gateway connection is unavailable; the job cannot move to another account.',
};

async function requestJob(op:Operation,path:string,options:Parameters<Operation['request']>[1],action:string) {
  let status:number|undefined,code:unknown;
  try {
    const value=await op.request(path,options);
    const payload=asRecord(value);
    // Opt-in gateway JSON keepalive can wrap a late rejection in HTTP 200.
    const wrapped=payload?.object!=='response' && asRecord(payload?.error);
    if(!wrapped)return {value};
    code=wrapped.code;
  }catch(error){
    if(!op.current())return;
    if(!(error instanceof GatewayError))throw error;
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

async function start(op:Operation,model?:string) {
  if(op.config.noLog){op.notify('Starting Persistent jobs is unavailable with local no-log enabled; the gateway must retain lifecycle state.','warning');return;}
  if(!op.catalogCurrent()){op.notify('Model discovery is stale or unavailable. Refresh the omniroute catalog before starting a job.','warning');return;}
  if(!op.store?.update){op.notify('A private profile receipt store is required to start a job.','warning');return;}
  // Detect a broken receipt store before authorizing a potentially billable submission.
  await op.store.read('jobs');
  if(!op.current())return;
  if(!model){
    const choices=[...op.catalog.metadata.keys()].filter(id=>modelTransport(op.catalog,id) && !op.hasSecret(id));
    if(!choices.length){op.notify('No direct OpenAI Responses or Codex app-server models are available in the catalog.','warning');return;}
    model=await op.choose('Choose a direct model for the Persistent job',choices);
    if(!model || !op.current())return;
  }
  const transport=modelTransport(op.catalog,model);
  if(!transport || op.hasSecret(model)){
    op.notify('Choose a direct OpenAI Responses or Codex app-server model from the catalog. Ordinary Codex OAuth, combos and effort aliases are unsupported.','warning');
    return;
  }
  const input=await readInput(op,'Prompt for the background job');
  if(input===undefined)return;
  const description=transport==='openai-responses'
    ? 'Public OpenAI Responses Persistent mode is experimental, uses a 24h reasoning deadline and a provider clock tool, and requires provider response storage.'
    : 'The gateway must verify an authenticated Codex app-server (CLI ≥ 0.178.0) that currently offers Persistent effort for this model. Remote tools and sandboxing are controlled by the gateway operator.';
  if(!op.catalogCurrent()){
    if(op.current())op.notify('Model discovery changed or became stale before dispatch. No job was submitted.','warning');
    return;
  }
  if(!await op.confirm('Start one Persistent job',`Model: ${op.safe(model,260)}. This may incur charges after you leave OMP. Only the prompt you entered is uploaded; no OMP history or tools are sent. ${description} Gateway key policy or retention may prevent result retrieval.`))return;
  if(!op.catalogCurrent()){
    if(op.current())op.notify('Model discovery changed or became stale before dispatch. No job was submitted.','warning');
    return;
  }
  const reply=await requestJob(op,'responses',{method:'POST',...(transport==='codex-app-server'?{timeoutMs:60_000}:{}),
    body:{model,input,stream:false,background:true,
    ...(transport==='openai-responses' ? {store:true,reasoning:{experimental:{persistent:{deadline:'24h'}}},tools:[{type:'clock'}]}
      : {reasoning:{effort:'persistent'}}),
  }},'start');
  if(!op.current() || !reply)return;
  const job=parseSnapshot(op,reply.value);
  if(!job || job.transport!==transport || job.response.background===false || input.includes(job.id) ||
    input.trim().length>=8 && job.id.includes(input.trim())){
    op.notify('The gateway did not return a valid job receipt for the requested transport. It may have accepted the job; no retry was made.','warning');
    return;
  }
  const record:Receipt={owner:op.hash('jobs:owner'),tag:op.hash(`jobs:id:${job.id}`),transport,status:job.status,at:Date.now()};
  await remember(op,record);
  if(!op.current())return;
  op.notify(`Save response ID ${op.safe(job.id,128)} for later jobs commands. Local receipt ${op.safe(record.tag.slice(0,16))} does not store that ID.`);
  await reportJobs(op,[record],['Gateway acknowledged the job. This does not guarantee completion or result retention.']);
}

function assistantText(response:Record<string,unknown>) {
  const parts:string[]=[];
  if(Array.isArray(response.output))for(const item of response.output){
    const message=asRecord(item);
    if(message?.type!=='message' || message.role!=='assistant' || !Array.isArray(message.content))continue;
    for(const raw of message.content){
      const content=asRecord(raw);
      if(content?.type==='output_text' && typeof content.text==='string')parts.push(content.text);
    }
  }
  return stripVTControlCharacters(parts.join('\n')).replace(/\r\n/g,'\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g,'');
}

async function result(op:Operation,record:Receipt,response:Record<string,unknown>,file?:string) {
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
  if(file){
    await op.save(file,text);
    if(op.current())op.notify(`Saved job text to ${op.safe(file)}.`);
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
  await op.report({title:'omniroute job result',headers:['Receipt','Transport','Status','Receipt time (UTC)'],rows:[row],notes});
}

async function runJob(op:Operation,args:string) {
  const [action,id,file,extra]=args.trim().split(/\s+/,4);
  if(action==='start' && !file){await start(op,id);return;}
  if(action && (action==='start' || !actions.some(a=>a===action) || !validId(op,id) || extra ||
    file && (action!=='result' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}\.txt$/.test(file) || op.hasSecret(file)))){
    op.notify(usage,'warning');return;
  }
  if(!op.store){op.notify('The private job receipt store is unavailable.','warning');return;}
  const owner=op.hash('jobs:owner');
  const records=receipts(await op.store.read('jobs')).filter(record=>record.owner===owner);
  if(!op.current())return;
  if(!action){
    await reportJobs(op,records,[usage,'Listed receipts show last known status. Use the original response ID for lifecycle commands.']);
    return;
  }
  const tag=op.hash(`jobs:id:${id}`), known=records.find(record=>record.tag===tag);
  if(action!=='recover' && !known){
    op.notify('No current local receipt for that ID, gateway and key. Use recover <id> to check ownership with the gateway, without resubmitting.','warning');return;
  }
  if(action==='steer' && (known?.transport!=='codex-app-server' || op.config.noLog)){
    op.notify(op.config.noLog?'Steering is unavailable with local no-log enabled.':'HTTP steering is only supported by a live Codex app-server Persistent turn.','warning');return;
  }
  if(file){await op.checkOutput(file);if(!op.current())return;}
  const path=`responses/${id}`;
  const reply=await requestJob(op,path,undefined,action==='cancel' || action==='steer'?'status':action);
  if(!op.current() || !reply)return;
  const job=parseSnapshot(op,reply.value,id);
  if(!job || known && job.transport!==known.transport){op.notify('The gateway returned an invalid or unexpected job snapshot.','warning');return;}
  let record:Receipt={owner,tag,status:job.status,transport:job.transport,at:known?.at??Date.now()};
  const notes:string[]=[];
  if(job.transport==='codex-app-server' && !job.live)notes.push('The gateway returned stored app-server metadata, not a live turn snapshot.');
  if(action==='steer' && !job.steerable){
    op.notify('Steering requires a live in-progress app-server turn; this turn is disconnected, finished, or not ready.','warning');
  }else if((action==='cancel' || action==='steer') && (job.status==='queued' || job.status==='in_progress')){
    const input=action==='steer'?await readInput(op,'New instruction for the running job'):undefined;
    if(action==='steer' && input===undefined || !op.current())return;
    const hint=action==='steer'?'Only the new instruction is sent to the current turn. This may change the result and incur further charges.'
      : `Already incurred charges are not refunded.${job.transport==='codex-app-server' && !job.live?' The gateway may only mark stored metadata as cancelled; an upstream interrupt cannot be confirmed.':''}`;
    const remoteModel=job.response.model;
    const model=typeof remoteModel==='string' && /^[a-zA-Z0-9][a-zA-Z0-9_./-]{0,259}$/.test(remoteModel)
      ? op.safe(remoteModel,260):'not reported';
    if(!await op.confirm(`${action==='steer'?'Steer':'Cancel'} one Persistent job`,
      `Response: ${op.safe(job.id,128)} (${record.transport}). Model: ${model}. ${hint}`) || !op.current())return;
    const changed=await requestJob(op,`${path}/${action}`,{method:'POST',...(input!==undefined?{body:{input}}:{})},action);
    if(!op.current() || !changed)return;
    const updated=parseSnapshot(op,changed.value,id,action==='cancel');
    if(!updated || updated.transport!==record.transport){op.notify('The gateway returned an invalid action response. No retry was made; check status.','warning');return;}
    record={...record,status:updated.status};
  }else if(action==='cancel')notes.push('This job is already terminal; no cancellation was sent.');
  await remember(op,record);
  if(!op.current())return;
  if(action==='recover'){
    notes.push('Recovered via a read-only lookup. Keep the original response ID; the receipt stores only an opaque digest.');
  }
  if(action==='result')await result(op,record,job.response,file);
  else await reportJobs(op,[record],notes);
}

export const jobCommands:OperationCommand[]=[{
  name:'omniroute-jobs',description:'Start, inspect, or recover a Persistent Responses job',run:runJob,
  complete:prefix=>actions.filter(action=>action.startsWith(prefix)),
}];
