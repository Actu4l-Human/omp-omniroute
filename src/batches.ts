import {isModelId} from './catalog.ts';
import {canWatch,watchRemote,statusTimeoutMs} from './background.ts';
import {asRecord,GatewayError,MAX_MEDIA_BYTES} from './gateway.ts';
import type {Operation,OperationCommand} from './operations.ts';

const endpoints=['/v1/responses','/v1/chat/completions','/v1/embeddings','/v1/completions','/v1/moderations','/v1/images/generations','/v1/videos/generations'] as const;
type Endpoint=typeof endpoints[number];
const statuses=['validating','failed','in_progress','finalizing','completed','expired','cancelling','cancelled'] as const;
type Status=typeof statuses[number];
const terminal:Partial<Record<Status,true>>={completed:true,failed:true,expired:true,cancelled:true};
const fileId=/^file-[a-f0-9]{24}$/;
const batchId=/^batch_[a-f0-9]{24}$/;
const customId=/^[A-Za-z0-9_-]{1,128}$/;
const inputLimit=16*1024*1024;
const transferTimeoutMs=300_000;
const itemLimit=100_000;
const receiptLimit=100;
const command='/omniroute jobs batches';
const help=`${command} [list | submit <input.jsonl> [--endpoint /v1/…] [--window 24h] [--output-expires-after 3600–2592000] | status <id> | watch <id> | cancel <id> | result <id> <output.jsonl> [--errors]]`;

function refuse(message:string):never{throw new GatewayError(message,'config');}
const live=(op:Operation)=>op.current() && !op.signal.aborted;
const inScope=(op:Operation,menu:boolean)=>live(op) && (!menu || op.interactive);
const supported=(value:unknown):value is Endpoint=>endpoints.some(endpoint=>value===endpoint);
const safeId=(op:Operation,value:unknown,pattern:RegExp):value is string=>typeof value==='string' && pattern.test(value) && !op.hasSecret(value);

function words(input:string):string[]{
  if(input.length>2048 || /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(input))refuse(help);
  const args=input.trim(),lexer=/\s*(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\s"']+))(?=\s|$)/y;
  const parsed:string[]=[];
  for(let end=0;end<args.length;end=lexer.lastIndex){
    const match=lexer.exec(args);
    if(!match)refuse(help);
    parsed.push(match[1]??match[2]??match[3]);
  }
  return parsed;
}

function filename(op:Operation,name:string|undefined,nested=false):string{
  if(!name || !/\.jsonl$/i.test(name) || op.hasSecret(name))refuse('Choose a .jsonl file in the working directory.');
  const parts=name.split(/[/\\]/);
  if(!nested && parts.length!==1 || parts.some(part=>!part || part.startsWith('.') || part.includes(':')))
    refuse('Choose a relative .jsonl input or a plain .jsonl output filename in the working directory.');
  const base=parts.at(-1)!;
  if(op.safe(base,220)!==base)refuse('Choose a filename that can be displayed safely for approval.');
  return base;
}

function* jsonl(op:Operation,bytes:Buffer,limit:number){
  if(!bytes.length || bytes.length>limit)refuse(`Choose nonempty JSONL no larger than ${limit/(1024*1024)} MiB.`);
  let text:string;
  try{text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);}
  catch{refuse('Batch JSONL must be valid UTF-8.');}
  if(op.hasSecret(text))refuse('Batch JSONL contains a private identifier.');
  let offset=0,line=0;
  while(offset<text.length){
    const next=text.indexOf('\n',offset),end=next===-1?text.length:next;
    const raw=text.slice(offset,end).trim();
    offset=end+1;
    line++;
    if(!raw)continue;
    let record:Record<string,unknown>|undefined;
    try{
      // A JSON escape can hide a credential from a check on the original bytes.
      const parsed:unknown=raw.includes('\\')?JSON.parse(raw,(key,value:unknown)=>{
        if(op.hasSecret(key) || typeof value==='string' && op.hasSecret(value))refuse('Batch JSONL contains a private identifier.');
        return value;
      }):JSON.parse(raw);
      record=asRecord(parsed);
    }catch(error){
      if(error instanceof GatewayError)throw error;
      refuse(`Invalid JSON on line ${line}.`);
    }
    if(!record)refuse(`Expected a JSON object on line ${line}.`);
    yield {line,record};
  }
}

function allowedModel(op:Operation,endpoint:Endpoint,value:unknown):value is string{
  if(!isModelId(value) || value!==value.trim() || /[?#\\]|%(?:2e|2f|5c|23|3f|00)|(?:^|\/)\.{1,2}(?:\/|$)/i.test(value) ||
    op.hasSecret(value) || op.safe(value,512)!==value)return false;
  const catalog=op.catalog;
  switch(endpoint){
    case '/v1/moderations':return catalog.moderation?.has(value)===true;
    case '/v1/videos/generations':return catalog.video?.has(value)===true;
    case '/v1/embeddings':return catalog.metadata.get(value)?.kind==='embedding';
    case '/v1/images/generations':return catalog.metadata.get(value)?.kind==='image';
    default:return catalog.metadata.get(value)?.kind==='chat';
  }
}

function preflight(op:Operation,bytes:Buffer,requested?:Endpoint){
  let endpoint=requested,model:string|undefined;
  const ids=new Set<string>();
  for(const {line,record} of jsonl(op,bytes,inputLimit)){
    if(record.method!=='POST' || !supported(record.url) || endpoint!==undefined && record.url!==endpoint)
      refuse(`Each batch line must use POST and the same supported /v1 endpoint (line ${line}).`);
    endpoint=record.url;
    if(!safeId(op,record.custom_id,customId) || ids.has(record.custom_id))
      refuse(`Each batch line needs a safe and unique custom_id (line ${line}).`);
    ids.add(record.custom_id);
    if(ids.size>itemLimit)refuse(`A batch can contain at most ${itemLimit} requests.`);
    const body=asRecord(record.body);
    if(!body || !allowedModel(op,endpoint,body.model))
      refuse(`Expected a request body with an exact discovered model ID for the endpoint (line ${line}).`);
    if(model!==undefined && body.model!==model)refuse(`Use the same model on every batch line (line ${line}).`);
    model=body.model;
  }
  if(!model || !endpoint)refuse('Batch JSONL contains no requests.');
  return {endpoint,model,count:ids.size};
}

interface Receipt {file:string;endpoint:Endpoint;id:string|null;proof:string}
type ReceiptFields=Omit<Receipt,'proof'>;
// Bind both the remote IDs and the endpoint, not just a shared owner marker.
const proof=(op:Operation,{file,endpoint,id}:ReceiptFields)=>op.hash(JSON.stringify(['batch receipt',file,endpoint,id]));
function receipts(value:unknown):Receipt[]{
  if(!Array.isArray(value))return [];
  const valid:Receipt[]=[];
  for(const item of value.slice(0,receiptLimit)){
    const row=asRecord(item);
    if(!row || typeof row.file!=='string' || !fileId.test(row.file) || !supported(row.endpoint) ||
      row.id!==null && (typeof row.id!=='string' || !batchId.test(row.id)) || typeof row.proof!=='string' || !/^[a-f0-9]{64}$/.test(row.proof))continue;
    valid.push({file:row.file,endpoint:row.endpoint,id:row.id,proof:row.proof});
  }
  return valid;
}
async function owned(op:Operation):Promise<Receipt[]>{
  const saved=receipts(await op.store?.read('batches'));
  return live(op)?saved.filter(row=>row.proof===proof(op,row) && !op.hasSecret(row.file) && (!row.id || !op.hasSecret(row.id))):[];
}
async function requireReceipt(op:Operation,id:string,expected?:string,menu=false){
  const saved=await owned(op);
  if(!inScope(op,menu))return;
  const receipt=saved.find(row=>row.id===id);
  if(!receipt || expected!==undefined && receipt.proof!==expected || saved.some(row=>row.id===id && row.proof!==receipt.proof))
    refuse('No matching local receipt for that batch under this credential. Check Batches in the omniroute dashboard.');
  return receipt;
}
async function remember(op:Operation,fields:ReceiptFields){
  const pending=proof(op,{...fields,id:null}),bound=fields.id===null?pending:proof(op,fields);
  await op.store?.update?.('batches',previous=>!live(op)?previous:[{...fields,proof:bound},
    ...receipts(previous).filter(row=>row.proof!==pending && row.proof!==bound)].slice(0,receiptLimit));
}

function state(op:Operation,value:unknown,receipt:ReceiptFields){
  const batch=asRecord(value),status=statuses.find(status=>status===batch?.status);
  if(!batch || batch.object!=='batch' || !safeId(op,batch.id,batchId) || (receipt.id!==null && batch.id!==receipt.id) ||
    batch.input_file_id!==receipt.file || batch.endpoint!==receipt.endpoint || batch.completion_window!=='24h' || !status)
    throw new GatewayError('The gateway did not return a matching batch status.','invalid-shape');
  op.checkpoint?.('batch',proof(op,{file:receipt.file,endpoint:receipt.endpoint,id:batch.id}),status);
  const counts=asRecord(batch.request_counts);
  const count=(value:unknown)=>typeof value==='number' && Number.isSafeInteger(value) && value>=0?String(value):'—';
  const resultFile=(value:unknown)=>safeId(op,value,fileId) && value!==receipt.file?value:undefined;
  return {id:batch.id,status,counts:[count(counts?.total),count(counts?.completed),count(counts?.failed)],
    output:resultFile(batch.output_file_id),errors:resultFile(batch.error_file_id)};
}

async function submit(op:Operation,[path,...flags]:string[],menu=false){
  const active=()=>inScope(op,menu);
  const ready=()=>active() && op.catalogCurrent();
  if(!path)refuse(help);
  const name=filename(op,path,true);
  let endpoint:Endpoint|undefined,seconds:number|undefined;
  const seen=new Set<string>();
  for(let i=0;i<flags.length;i+=2){
    const [flag,value]=[flags[i],flags[i+1]];
    if(!value || seen.has(flag))refuse(help);
    seen.add(flag);
    if(flag==='--endpoint' && supported(value))endpoint=value;
    else if(flag==='--window' && value==='24h')continue;
    else if(flag==='--output-expires-after' && /^\d{4,7}$/.test(value) && Number(value)>=3600 && Number(value)<=2592000)seconds=Number(value);
    else refuse(help);
  }
  if(!op.store?.update)refuse('An initialized private omniroute profile is required to track a batch.');
  if(!op.catalogCurrent())refuse('Refresh the omniroute model catalog before submitting a batch.');
  const bytes=await op.read(path,inputLimit);
  if(!active())return;
  const input=preflight(op,bytes,endpoint);
  const expiry=seconds===undefined?'':` Output files expire ${seconds} seconds after batch creation.${seconds<86400?' They may expire before the batch finishes.':''}`;
  if(!await op.confirm('Submit an omniroute batch?',
    [`Upload the entire file ${name} (${bytes.length} bytes) to the configured gateway. Batch inputs are stored by the gateway.`,
      `Run ${input.count} request${input.count===1?'':'s'} on ${input.model} via ${input.endpoint} (24h window). Request bodies may be forwarded to upstream providers.`,
      `Model usage may incur charges; cost is not known in advance.${expiry}`].join('\n'),2) || !active())return;
  if(!op.catalogCurrent())refuse('The omniroute model catalog changed. No batch requests were sent.');
  const payload=new FormData();
  payload.set('purpose','batch');
  const buffer=bytes.buffer instanceof ArrayBuffer?new Uint8Array(bytes.buffer,bytes.byteOffset,bytes.length):Uint8Array.from(bytes);
  payload.set('file',new Blob([buffer],{type:'application/jsonl'}),name);
  const uploaded=await op.request('files',{method:'POST',body:payload,timeoutMs:transferTimeoutMs},ready).catch(error=>{
    if(error instanceof GatewayError && error.code==='config')throw error;
    return undefined;
  });
  if(!live(op))return;
  const file=asRecord(uploaded);
  if(file?.object!=='file' || file.purpose!=='batch' || file.filename!==name || file.bytes!==bytes.length || !safeId(op,file.id,fileId)){
    op.notify(`Upload of ${name} was not confirmed. No batch creation was attempted. Check Files in the omniroute dashboard before trying again; do not upload a duplicate.`, 'warning');
    return;
  }
  const pending={file:file.id,endpoint:input.endpoint,id:null};
  // Keep a durable recovery reference before the potentially billable call.
  try{await remember(op,pending);}
  catch{
    if(live(op))op.notify(`Uploaded ${op.safe(pending.file)}, but could not save its local receipt. No batch creation was attempted. Check Files in the omniroute dashboard.`, 'warning');
    return;
  }
  if(!live(op))return;
  const stillActive=active();
  if(!stillActive || !op.catalogCurrent()){
    op.notify(`Uploaded ${op.safe(pending.file)}, but ${stillActive?'the omniroute model catalog':'the interactive session'} changed. No batch creation was attempted. Check Files in the dashboard.`, 'warning');
    return;
  }
  let id:string;
  try{
    const created=await op.request('batches',{method:'POST',body:{input_file_id:pending.file,endpoint:pending.endpoint,completion_window:'24h',
      ...(seconds===undefined?{}:{output_expires_after:{anchor:'created_at',seconds}})}},ready);
    if(!live(op))return;
    id=state(op,created,pending).id;
  }catch(error){
    if(!live(op))return;
    if(error instanceof GatewayError && error.code==='config'){
      op.notify(`Uploaded ${op.safe(pending.file)}, but no batch creation request was sent. Check Files in the dashboard.`, 'warning');return;
    }
    op.notify(`Batch creation was not confirmed for uploaded file ${op.safe(pending.file)}. Check Batches in the omniroute dashboard for this input file ID. Do not resubmit until you know no batch was created.`, 'warning');
    return;
  }
  try{await remember(op,{...pending,id});}
  catch{
    if(live(op))op.notify(`Batch ${op.safe(id)} was submitted, but its local receipt could not be saved. Track it by ID in the omniroute dashboard.`, 'warning');
    return;
  }
  if(live(op))op.notify(`Batch ${op.safe(id)} submitted. Use ${command} status ${op.safe(id)} to check progress.${op.config.backgroundJobs?` Track with ${command} watch ${op.safe(id)}.`:''}`);
}

async function list(op:Operation,menu=false){
  const saved=await owned(op);
  if(!inScope(op,menu))return;
  await op.report({title:'omniroute batch receipts',headers:['Batch ID','Input file ID','Endpoint','Receipt'],
    rows:saved.map(({id,file,endpoint})=>({cells:[id??'—',file,endpoint,id?'Submitted':'File uploaded; check dashboard']})),
    empty:'No local receipts for the current credential.',
    notes:[`Only local receipts are shown. Use ${command} status <id> for live progress.`,help,`Batch endpoints: ${endpoints.join(', ')}`]});
}

async function inspect(op:Operation,action:'status'|'watch'|'cancel'|'result',[id,path,flag,...extra]:string[],selectedProof?:string){
  if(!safeId(op,id,batchId) || (action==='result'?(!path || flag!==undefined && flag!=='--errors' || extra.length>0):path!==undefined))refuse(help);
  const menu=selectedProof!==undefined,active=()=>inScope(op,menu);
  const receipt=await requireReceipt(op,id,selectedProof,menu);
  if(!receipt || !active())return;
  if(action==='result'){
    filename(op,path);
    await op.checkOutput(path);
    if(!active())return;
  }
  const stillOwned=async()=>!!await requireReceipt(op,id,receipt.proof,menu) && active();
  const resource=`batches/${id}`;
  if(action==='watch'){
    if(menu && !canWatch(op)){op.notify('Monitoring is no longer available. Use a one-time status check.','warning');return;}
    await watchRemote(op,`Batch ${receipt.proof.slice(0,12)}`,async fresh=>{
      if(!await requireReceipt(fresh,id,receipt.proof))throw new GatewayError('Lost monitor scope','cancelled');
      const batch=state(fresh,await fresh.request(resource,{timeoutMs:statusTimeoutMs,maxBytes:256*1024}),receipt);
      const [total,completed,failed]=batch.counts;
      return {status:batch.status,phase:batch.status==='completed'?'completed':terminal[batch.status]?'failed':'waiting',
        detail:`${completed} completed, ${failed} failed, ${total} total${batch.output?'; output available':''}${batch.errors?'; errors available':''}`};
    },stillOwned);
    return;
  }
  const reply=await op.request(resource,undefined,active);
  if(!active())return;
  const batch=state(op,reply,receipt);
  if(action==='status'){
    await op.report({title:'omniroute batch status',headers:['Batch ID','Status','Total','Completed','Failed','Output','Errors'],
      rows:[{cells:[id,batch.status,...batch.counts,batch.output?'Available':'—',batch.errors?'Available':'—']}]});
    return;
  }
  if(action==='cancel'){
    if(terminal[batch.status] || batch.status==='cancelling'){
      op.notify(`Batch ${op.safe(id)} is ${batch.status}; no cancellation request was sent.`);
      return;
    }
    if(!await op.confirm('Cancel an omniroute batch?',`Ask the gateway to cancel batch ${op.safe(id)}. Work already running or completed may still incur charges.`) ||
      !active() || !await stillOwned())return;
    try{
      const reply=await op.request(`${resource}/cancel`,{method:'POST'},active);
      if(live(op))op.notify(`Batch ${op.safe(id)}: ${state(op,reply,receipt).status}.`);
    }catch{
      if(live(op))op.notify(`Cancellation was not confirmed. Use ${command} status ${op.safe(id)} before trying again.`, 'warning');
    }
    return;
  }
  const errors=flag==='--errors',chosen=errors?batch.errors:batch.output;
  if(!chosen)refuse(errors?'This batch has no error file available.':`This batch has no result file available. Use status to see progress, or ${command} result <id> <output.jsonl> --errors to save an available error file.`);
  if(!await op.confirm('Save omniroute batch output?',
    `Download the ${errors?'error':'result'} file from the gateway for batch ${op.safe(id)} and save it privately as ${op.safe(path,220)}. It may contain sensitive request or response data and will not be displayed.`) ||
    !active() || !await stillOwned())return;
  const data=await op.request(`files/${chosen}/content`,{response:'bytes',maxBytes:MAX_MEDIA_BYTES,timeoutMs:transferTimeoutMs},active);
  if(!active())return;
  if(!Buffer.isBuffer(data))refuse('The gateway did not return a batch JSONL file.');
  let any=false;
  for(const {record} of jsonl(op,data,MAX_MEDIA_BYTES)){
    if(!asRecord(record.response) && !asRecord(record.error))refuse('The gateway did not return batch result JSONL.');
    any=true;
  }
  if(!any)refuse('The gateway returned an empty batch file.');
  await op.save(path,data);
  if(live(op))op.notify(`Saved batch ${errors?'errors':'results'} to ${op.safe(path,220)}.`);
  if(live(op) && !errors)op.checkpoint?.('batch',receipt.proof,'saved');
}

async function batchMenu(op:Operation){
  const saved=await owned(op);
  if(!inScope(op,true))return;
  const byId=new Map<string,Receipt|null>();
  for(const receipt of saved){
    if(!receipt.id)continue;
    const other=byId.get(receipt.id);
    if(other===undefined)byId.set(receipt.id,receipt);
    else if(other?.proof!==receipt.proof)byId.set(receipt.id,null);
  }
  const batches=new Map<string,Receipt>();
  for(const [id,receipt] of byId)if(receipt)batches.set(`${id} · ${receipt.endpoint}`,receipt);
  const choices=['Local receipts'];
  if(op.store?.update && op.catalogCurrent())choices.push('Submit a batch');
  if(batches.size)choices.push('Select a saved batch');
  const choice=await op.choose('OmniRoute batches',choices);
  if(!inScope(op,true) || !choice || !choices.includes(choice))return;
  if(choice==='Local receipts')return list(op,true);
  if(choice==='Submit a batch'){
    const path=await op.input('Relative batch input (.jsonl)');
    if(inScope(op,true) && path?.trim())await submit(op,[path],true);
    return;
  }
  const selected=await op.choose('Saved batch ID and endpoint',[...batches.keys()],'private');
  if(!inScope(op,true) || !selected)return;
  const receipt=batches.get(selected);
  if(!receipt?.id || !await requireReceipt(op,receipt.id,receipt.proof,true) || !inScope(op,true))return;
  const {id,proof}=receipt;
  const actions=['Check status',...(canWatch(op)?['Watch status']:[]),'Save results','Save errors','Cancel batch'];
  const action=await op.choose(`Actions for ${selected}`,actions,'private');
  if(!inScope(op,true) || !action || !actions.includes(action))return;
  switch(action){
    case 'Check status':return inspect(op,'status',[id],proof);
    case 'Watch status':return inspect(op,'watch',[id],proof);
    case 'Cancel batch':return inspect(op,'cancel',[id],proof);
    case 'Save results':case 'Save errors':{
      const path=await op.input(`New ${action==='Save errors'?'errors':'results'} filename (.jsonl, in the working directory)`);
      if(inScope(op,true) && path?.trim())return inspect(op,'result',action==='Save errors'?[id,path,'--errors']:[id,path],proof);
    }
  }
}

async function run(op:Operation,args:string){
  try{
    const parsed=words(args);
    if(!parsed.length && op.interactive)return await batchMenu(op);
    const [action='list',...params]=parsed;
    if(action==='list' && !params.length)await list(op);
    else if(action==='submit')await submit(op,params);
    else if(action==='status' || action==='watch' || action==='cancel' || action==='result')await inspect(op,action,params);
    else refuse(help);
  }catch(error){
    if(live(op))op.notify(error instanceof GatewayError?error.message:'The batch operation could not be completed. Check the input, output filename, and gateway permissions.','warning');
  }
}

export const batchCommands:OperationCommand[]=[{
  name:'jobs batches',description:'Submit, inspect, watch, cancel or save omniroute batches.',run,
  complete:prefix=>['list','submit','status','watch','cancel','result'].filter(action=>action.startsWith(prefix.trimStart())),
}];
