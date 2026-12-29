import {commandWords} from './command-args.ts';
import {isModelId} from './catalog-row.ts';
import {awaitRemoteCancellation,canWatch,holdRemoteCancellation,reconcileRemoteCancellation,remoteMonitorTarget,statusTimeoutMs,watchRemote} from './background.ts';
import {readReportedCost} from './cost.ts';
import {asRecord,GatewayError,MAX_MEDIA_BYTES} from './gateway.ts';
import {requiresImageEdit} from './media-descriptors.ts';
import {canConfirmRemoteMutation,type Operation,type OperationCommand,type OperationReport} from './operations.ts';
import {unsafeDisplayText} from './redaction.ts';
import type {ResultCardDetails} from './result-cards.ts';

const endpoints=['/v1/responses','/v1/chat/completions','/v1/embeddings','/v1/completions','/v1/moderations','/v1/images/generations','/v1/videos/generations'] as const;
type Endpoint=typeof endpoints[number];
const statuses=['validating','failed','in_progress','finalizing','completed','expired','cancelling','cancelled'] as const;
type Status=typeof statuses[number];
const terminal=(status:Status)=>status==='completed' || status==='failed' || status==='expired' || status==='cancelled';
const fileId=/^file-[a-f0-9]{24}$/;
const batchId=/^batch_[a-f0-9]{24}$/;
const customId=/^[A-Za-z0-9_-]{1,128}$/;
const inputLimit=16*1024*1024;
const transferTimeoutMs=300_000;
const itemLimit=100_000;
const receiptLimit=100;
const command='/omniroute jobs batches';
const help=`${command} [list | submit <input.jsonl> [--endpoint /v1/…] [--window 24h] [--output-expires-after 3600–2592000] | status <id> | watch <id> | cancel <id> | result <id> <output.jsonl> [--errors] | remote [--limit <n>] [--after <id>] | files [--limit <n>] [--after <id>] [--purpose <p>] | delete <batch-id> | delete-file <file-id> | delete-completed | recover <file-id> <endpoint> [--limit <n>] [--after <batch-id>] | link <file-id> <endpoint> <batch-id>]`;

function refuse(message:string):never{throw new GatewayError(message,'config');}
const live=(op:Operation)=>op.current() && !op.signal.aborted;
const inScope=(op:Operation,menu:boolean)=>live(op) && (!menu || op.interactive);
const supported=(value:unknown):value is Endpoint=>endpoints.some(endpoint=>value===endpoint);
const safeId=(op:Operation,value:unknown,pattern:RegExp):value is string=>typeof value==='string' && pattern.test(value) && !op.hasSecret(value);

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
    if(endpoint==='/v1/images/generations' && requiresImageEdit(body.model))
      refuse(`This model requires an image edit with a reference image, not batch generation (line ${line}).`);
    if(model!==undefined && body.model!==model)refuse(`Use the same model on every batch line (line ${line}).`);
    model=body.model;
  }
  if(!model || !endpoint)refuse('Batch JSONL contains no requests.');
  return {endpoint,model,count:ids.size};
}

interface Receipt {file:string;endpoint:Endpoint;id:string|null;proof:string}
type ReceiptFields=Omit<Receipt,'proof'>;
type BatchInput=Pick<ReceiptFields,'file'|'endpoint'>;
// Bind both the remote IDs and the endpoint, not just a shared owner marker.
const proof=(op:Operation,{file,endpoint,id}:ReceiptFields)=>op.hash(JSON.stringify(['batch receipt',file,endpoint,id]));
function parseReceipt(value:unknown):Receipt|undefined{
  const row=asRecord(value);
  if(!row || typeof row.file!=='string' || !fileId.test(row.file) || !supported(row.endpoint) ||
    row.id!==null && (typeof row.id!=='string' || !batchId.test(row.id)) || typeof row.proof!=='string' || !/^[a-f0-9]{64}$/.test(row.proof))return;
  return {file:row.file,endpoint:row.endpoint,id:row.id,proof:row.proof};
}
function receipts(value:unknown):Receipt[]{
  if(!Array.isArray(value))return [];
  const valid:Receipt[]=[];
  for(let i=0;i<Math.min(value.length,receiptLimit);i++){
    const row=parseReceipt(value[i]);
    if(row)valid.push(row);
  }
  return valid;
}
const ownsReceipt=(op:Operation,row:Receipt)=>row.proof===proof(op,row) && !op.hasSecret(row.file) && (!row.id || !op.hasSecret(row.id));
async function owned(op:Operation):Promise<Receipt[]>{
  const saved=receipts(await op.store?.read('batches'));
  return live(op)?saved.filter(row=>ownsReceipt(op,row)):[];
}
async function resolveReceipt(op:Operation,id:string,expected?:string,menu=false,allowMissing=false):Promise<Receipt|undefined>{
  const saved=await owned(op);
  if(!inScope(op,menu))return;
  const receipt=saved.find(row=>row.id===id);
  if(!receipt && allowMissing && !menu && expected===undefined)return;
  if(!receipt || expected!==undefined && receipt.proof!==expected || saved.some(row=>row.id===id && row.proof!==receipt.proof))
    refuse('No matching local receipt for that batch under this credential. Check Batches in the omniroute dashboard.');
  return receipt;
}
async function remember(op:Operation,fields:ReceiptFields){
  const pending=proof(op,{...fields,id:null}),bound=fields.id===null?pending:proof(op,fields);
  await op.store?.update?.('batches',previous=>!live(op)?previous:[{...fields,proof:bound},
    ...receipts(previous).filter(row=>row.proof!==pending && row.proof!==bound)].slice(0,receiptLimit));
  return bound;
}

type Inventory='batches'|'files';

async function forgetReceipt(op:Operation,kind:Inventory,id:string):Promise<void>{
  await op.store?.update?.('batches',previous=>{
    if(!live(op) || !Array.isArray(previous))return previous;
    let remaining:unknown[]|undefined;
    const limit=Math.min(previous.length,receiptLimit);
    for(let i=0;i<limit;i++){
      const row=parseReceipt(previous[i]);
      if(row && (kind==='batches'?row.id:row.file)===id && ownsReceipt(op,row))remaining??=previous.slice(0,i);
      else remaining?.push(previous[i]);
    }
    if(!remaining)return previous;
    for(let i=limit;i<previous.length;i++)remaining.push(previous[i]);
    return remaining;
  });
}

interface BatchState extends BatchInput {
  id:string;
  status:Status;
  counts:[string,string,string];
  output:string|undefined;
  errors:string|undefined;
  reportedUsd?:number;
}
const nonnegativeInteger=(value:unknown):value is number=>typeof value==='number' && Number.isSafeInteger(value) && value>=0;
const count=(value:unknown)=>nonnegativeInteger(value)?String(value):'—';
function state(op:Operation,value:unknown,expectedId:string|null,binding?:BatchInput):BatchState{
  const batch=asRecord(value),status=statuses.find(status=>status===batch?.status);
  if(!batch || batch.object!=='batch' || 'error' in batch || batch.allowed===false ||
    !safeId(op,batch.id,batchId) || expectedId!==null && batch.id!==expectedId || !safeId(op,batch.input_file_id,fileId) ||
    !supported(batch.endpoint) || binding && (batch.input_file_id!==binding.file || batch.endpoint!==binding.endpoint) ||
    batch.completion_window!=='24h' || !status)
    throw new GatewayError('The gateway did not return a matching batch status.','invalid-shape');
  const {id,input_file_id:file,endpoint}=batch;
  const counts=asRecord(batch.request_counts);
  const resultFile=(value:unknown)=>safeId(op,value,fileId) && value!==file?value:undefined;
  return {id,file,endpoint,status,counts:[count(counts?.total),count(counts?.completed),count(counts?.failed)],
    output:resultFile(batch.output_file_id),errors:resultFile(batch.error_file_id),reportedUsd:terminal(status)?readReportedCost(batch):undefined};
}

function observeBatch(op:Operation,batch:BatchState){
  if(op.config.noLog)return;
  const {id,status,reportedUsd}=batch;
  op.checkpoint?.('batch',proof(op,batch),status);
  if(terminal(status))op.observeTerminal?.(remoteMonitorTarget(op,'batch',id),{
    operation:'batch',outcome:status==='completed' || status==='cancelled'?status:'failed',...(reportedUsd===undefined?{}:{reportedUsd}),
  });
}

function batchCard(status:Status,receiptProof?:string):ResultCardDetails|undefined{
  return terminal(status)?{kind:'batch',status,...(receiptProof?{receiptId:receiptProof.slice(0,12)}:{})}:undefined;
}

function emitBatchCard(op:Operation,batch:BatchState,card:ResultCardDetails):Promise<boolean>|undefined{
  if(!op.resultCard || !live(op))return;
  const privateValues=[batch.id,batch.file];
  if(batch.output)privateValues.push(batch.output);
  if(batch.errors)privateValues.push(batch.errors);
  return op.resultCard(card,privateValues);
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
    if(error instanceof GatewayError && (error.code==='cancelled' || error.code==='config'))throw error;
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
  let batch:BatchState;
  try{
    const created=await op.request('batches',{method:'POST',body:{input_file_id:pending.file,endpoint:pending.endpoint,completion_window:'24h',
      ...(seconds===undefined?{}:{output_expires_after:{anchor:'created_at',seconds}})}},ready);
    if(!live(op))return;
    batch=state(op,created,null,pending);
  }catch(error){
    if(error instanceof GatewayError && error.code==='cancelled')throw error;
    if(!live(op))return;
    if(error instanceof GatewayError && error.code==='config'){
      op.notify(`Uploaded ${op.safe(pending.file)}, but no batch creation request was sent. Check Files in the dashboard.`, 'warning');return;
    }
    op.notify(`Batch creation was not confirmed for uploaded file ${op.safe(pending.file)}. Use ${command} recover ${op.safe(pending.file)} ${pending.endpoint}, or check Batches in the omniroute dashboard. Do not resubmit until you know no batch was created.`, 'warning');
    return;
  }
  observeBatch(op,batch);
  const {id}=batch;
  let boundProof:string;
  try{boundProof=await remember(op,{...pending,id});}
  catch{
    if(live(op))op.notify(`Batch ${op.safe(id)} was submitted, but its local receipt could not be saved. Track it by ID in the omniroute dashboard.`, 'warning');
    return;
  }
  if(live(op))op.notify(`Batch ${op.safe(id)} submitted. Use ${command} status ${op.safe(id)} to check progress.${op.config.backgroundJobs?` Track with ${command} watch ${op.safe(id)}.`:''}`);
  if(op.resultCard){
    const card=batchCard(batch.status,boundProof);
    if(card)await emitBatchCard(op,batch,{...card,modelId:input.model});
  }
}

async function list(op:Operation,menu=false){
  const saved=await owned(op);
  if(!inScope(op,menu))return;
  await op.report({title:'omniroute batch receipts',headers:['Batch ID','Input file ID','Endpoint','Receipt'],
    rows:saved.map(({id,file,endpoint})=>({cells:[id??'—',file,endpoint,id?'Submitted':'File uploaded; creation unconfirmed']})),
    empty:'No local receipts for the current credential.',
    notes:[`Only local receipts are shown. Use ${command} status <id> for live progress or recover <file-id> <endpoint> to look for a pending batch.`,help,`Batch endpoints: ${endpoints.join(', ')}`]});
}

const inventoryPurpose=/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const invalidInventory='The gateway returned an invalid or oversized inventory page.';
function inventoryQuery(op:Operation,kind:Inventory,args:readonly string[]):Record<string,string>{
  let limit='20',after:string|undefined,purpose:string|undefined;
  const seen=new Set<string>();
  for(let i=0;i<args.length;i+=2){
    const flag=args[i],value=args[i+1];
    if(!value || seen.has(flag))refuse(help);
    seen.add(flag);
    if(flag==='--limit' && /^[1-9]\d{0,2}$/.test(value) && Number(value)<=100)limit=value;
    else if(flag==='--after' && safeId(op,value,kind==='batches'?batchId:fileId))after=value;
    else if(flag==='--purpose' && kind==='files' && safeId(op,value,inventoryPurpose))purpose=value;
    else refuse(help);
  }
  return {limit,...(after===undefined?{}:{after}),...(purpose===undefined?{}:{purpose})};
}

const invalidPage=()=>new GatewayError(invalidInventory,'invalid-shape');
function inventoryPage(op:Operation,kind:Inventory,value:unknown,limit:number){
  const page=asRecord(value);
  if(!page || page.object!=='list' || 'error' in page || page.allowed===false || !Array.isArray(page.data) ||
    page.data.length>limit || typeof page.has_more!=='boolean' || page.has_more && !page.data.length || !nonnegativeInteger(page.total_count))throw invalidPage();
  const batches=kind==='batches',pattern=batches?batchId:fileId;
  const seen=new Set<string>();
  for(const item of page.data){
    const row=asRecord(item);
    if(!row || row.object!==(batches?'batch':'file') || !safeId(op,row.id,pattern) || seen.has(row.id))throw invalidPage();
    seen.add(row.id);
  }
  const rows=page.data as (Record<string,unknown>&{id:string})[];
  const last=rows.at(-1)?.id??null;
  if(page.first_id!==(rows[0]?.id??null) || page.last_id!==last)throw invalidPage();
  return {rows,last,hasMore:page.has_more,total:page.total_count};
}

function inventoryReport(op:Operation,kind:Inventory,value:unknown,limit:number,tracked?:ReadonlySet<string>):OperationReport{
  const {rows,last,hasMore,total}=inventoryPage(op,kind,value,limit),batches=kind==='batches';
  return {title:`omniroute remote ${kind}`,headers:batches?['Batch ID','Status','Endpoint','Receipt']:['File ID','Filename','Purpose','Bytes'],
    rows:rows.map(row=>{
      if(batches){
        const status=statuses.find(status=>status===row.status);
        if(!status || !supported(row.endpoint))throw invalidPage();
        return {cells:[row.id,status,row.endpoint,tracked?.has(row.id)?'tracked':'untracked']};
      }
      const {filename:name,purpose}=row;
      const displayName=typeof name==='string' && name.length<=120 && !!name.trim() && !/[\\/]/.test(name) &&
        !unsafeDisplayText.test(name) && !op.hasSecret(name) && op.safe(name,120)===name?name:'—';
      const displayPurpose=safeId(op,purpose,inventoryPurpose) && op.safe(purpose,64)===purpose?purpose:'—';
      return {cells:[row.id,displayName,displayPurpose,count(row.bytes)]};
    }),
    empty:batches?'No remote batches for the current credential.':'No remote files for the current credential and filters.',
    notes:[hasMore?`Next page: use --after ${last} with the same filters and limit.`:'No more results.',`Total matching: ${total}.`]};
}

function inventoryFailure(error:unknown):string{
  if(error instanceof GatewayError){
    switch(error.status){
      case 400:case 422:return 'The gateway rejected the inventory filters.';
      case 401:case 403:return 'Remote inventory is not authorized for this OmniRoute credential.';
      case 404:return 'Remote inventory is unavailable on this gateway.';
      case 429:return 'Remote inventory is rate limited. Try again later.';
      case 408:case 504:return 'Remote inventory timed out.';
    }
    switch(error.code){
      case 'timeout':return 'Remote inventory timed out.';
      case 'too-large':case 'too-deep':case 'invalid-json':case 'invalid-shape':return invalidInventory;
      case 'config':return 'Remote inventory could not be requested. Check the OmniRoute configuration.';
    }
  }
  return 'Remote inventory could not be read. Check the gateway.';
}

async function listRemote(op:Operation,kind:Inventory,args:readonly string[]):Promise<void>{
  const query=inventoryQuery(op,kind,args);
  let report:OperationReport;
  try{
    const payload=await op.request(kind,{method:'GET',query,maxBytes:2*1024*1024});
    if(!live(op))return;
    let tracked:Set<string>|undefined;
    if(kind==='batches'){
      const saved=await owned(op);
      if(!live(op))return;
      tracked=new Set<string>();
      for(const row of saved)if(row.id!==null)tracked.add(row.id);
    }
    report=inventoryReport(op,kind,payload,Number(query.limit),tracked);
  }catch(error){
    if(error instanceof GatewayError && error.code==='cancelled')throw error;
    if(live(op))op.notify(inventoryFailure(error),'warning');
    return;
  }
  await op.report(report);
}

function pendingIndex(op:Operation,value:unknown,binding:BatchInput,expected:string,id?:string):number{
  if(!Array.isArray(value))return -1;
  let found=-1;
  for(let i=0;i<Math.min(value.length,receiptLimit);i++){
    const row=parseReceipt(value[i]);
    if(!row || !ownsReceipt(op,row))continue;
    if(row.id!==null && row.id===id)return -1;
    if(row.file!==binding.file || row.endpoint!==binding.endpoint)continue;
    if(row.id!==null || row.proof!==expected || found>=0)return -1;
    found=i;
  }
  return found;
}

const noPending='No unique, unlinked local upload receipt matches this file and endpoint under the current credential.';
const linkBlocked='Link pending batch receipts from the idle main OMP terminal outside plan mode. No receipt changed.';
const statusBounds={timeoutMs:statusTimeoutMs,maxBytes:256*1024};

async function recover(op:Operation,action:'recover'|'link',[file,endpoint,...args]:string[],menu=false){
  if(!safeId(op,file,fileId) || !supported(endpoint))refuse(help);
  const linking=action==='link',id=linking?args[0]:undefined;
  if(linking && (args.length!==1 || !safeId(op,id,batchId)))refuse(help);
  if(op.fromTool || op.background || op.ctx.agent?.kind==='sub')return;
  const query=linking?undefined:inventoryQuery(op,'batches',args);
  const store=op.store,binding={file,endpoint},expected=proof(op,{...binding,id:null});
  const active=()=>inScope(op,menu) && (!linking || canConfirmRemoteMutation(op));
  const pending=async()=>pendingIndex(op,await store?.read('batches'),binding,expected,id)>=0;
  if(!active() || linking && (!store?.update || !op.localApprovalCurrent)){
    if(linking && live(op))op.notify(linkBlocked,'warning');
    return;
  }
  const present=await pending();
  if(!active())return;
  if(!present)refuse(noPending);
  if(id!==undefined && store?.update && op.localApprovalCurrent){
    await linkReceipt(op,store.update.bind(store),id,binding,expected,active,pending);
    return;
  }
  if(!query)return;
  let report:OperationReport;
  try{
    const reply=await op.request('batches',{method:'GET',query,timeoutMs:statusTimeoutMs,maxBytes:2*1024*1024},active);
    if(!active())return;
    const {rows,last,hasMore,total}=inventoryPage(op,'batches',reply,Number(query.limit));
    if(total<rows.length || hasMore && total===rows.length || !hasMore && query.after===undefined && total!==rows.length)throw invalidPage();
    const candidates:OperationReport['rows']=[];
    for(const row of rows){
      const status=statuses.find(status=>status===row.status);
      if(row.id===query.after || 'error' in row || row.allowed===false || !safeId(op,row.input_file_id,fileId) ||
        !supported(row.endpoint) || !status)throw invalidPage();
      if(row.input_file_id===file && row.endpoint===endpoint)candidates.push({cells:[row.id,status]});
    }
    report={title:'OmniRoute · pending batch matches',headers:['Exact Batch ID','Status'],rows:candidates,
      empty:'No exact match on this page. This does not prove that creation failed.',notes:[
        ...(hasMore?[`More results: use --after ${last} with the same file, endpoint and limit.`]:[]),
        'One page does not establish uniqueness or absence. No batch was linked or submitted.',
        ...(candidates.length?[`${candidates.length>1?'Multiple matches on this page. Select an exact batch ID you recognize. ':''}Review a match with ${command} link ${file} ${endpoint} <batch-id>.`]:[]),
      ]};
  }catch(error){
    if(error instanceof GatewayError && error.code==='cancelled')throw error;
    if(active())op.notify(inventoryFailure(error),'warning');
    return;
  }
  const stillPending=await pending();
  if(!active())return;
  if(!stillPending)refuse(noPending);
  await op.report(report);
}

async function linkReceipt(op:Operation,update:NonNullable<NonNullable<Operation['store']>['update']>,id:string,binding:BatchInput,
  expected:string,active:()=>boolean,pending:()=>Promise<boolean>){
  const resource=`batches/${id}`;
  const approved=()=>active() && op.localApprovalCurrent?.()===true;
  const detail=async(ready:()=>boolean)=>{
    try{
      const reply=await op.request(resource,statusBounds,ready);
      if(ready())return state(op,reply,id,binding);
    }catch(error){
      if(error instanceof GatewayError && error.code==='cancelled')throw error;
      if(active())op.notify(error instanceof GatewayError && error.status===404?'Batch not found for this OmniRoute credential. The pending receipt was not changed.':
        error instanceof GatewayError && error.code==='invalid-shape'?'Batch detail no longer matches the selected file, endpoint and ID, or could not be validated. The pending receipt was not changed.':
          'Batch details could not be confirmed. The pending receipt was not changed.','warning');
    }
  };
  const reviewed=await detail(active);
  if(!reviewed || !active())return;
  if(!await op.confirm('Link an existing OmniRoute batch?',
    `Link upload ${binding.file} (${binding.endpoint}) to exact batch ${id} (${reviewed.status}). This changes only the local receipt; nothing is uploaded, submitted or downloaded. Only link a batch you recognize.`) || !active())return;
  const present=await pending();
  if(!active())return;
  if(!present)refuse(noPending);
  const expired='Batch link approval expired or the interactive scope changed. No receipt changed.';
  if(!approved())refuse(expired);
  const confirmed=await detail(approved);
  if(!active())return;
  if(!approved())refuse(expired);
  if(!confirmed)return;
  if(confirmed.status!==reviewed.status)refuse('The batch status changed during review. Review the current batch again. No receipt changed.');
  await op.revalidate?.({force:true});
  if(!active())return;
  let linked=false;
  const fields={...binding,id};
  try{
    await update('batches',previous=>{
      if(!approved() || !Array.isArray(previous))return previous;
      const index=pendingIndex(op,previous,binding,expected,id);
      if(index<0)return previous;
      const next=previous.slice();
      next[index]={...fields,proof:proof(op,fields)};
      linked=true;
      return next;
    });
  }catch{
    if(active())op.notify('The gateway batch matched, but the local link could not be saved. Check the local receipts; do not resubmit.','warning');
    return;
  }
  if(!active())return;
  if(!linked)refuse(approved()?noPending:expired);
  observeBatch(op,confirmed);
  op.notify(`Batch ${id} linked locally. Use ${command} status ${id} to check progress.`);
}

const deleteBlocked='Delete remote batches or files from the idle main OMP terminal outside plan mode. No request sent.';
async function deleteRemote(op:Operation,kind:Inventory,args:readonly string[]):Promise<void>{
  const batches=kind==='batches',id=args[0];
  if(args.length!==1 || !safeId(op,id,batches?batchId:fileId))refuse(help);
  const ready=()=>canConfirmRemoteMutation(op);
  const warn=(message:string)=>{if(live(op))op.notify(message,'warning');};
  if(!ready())return warn(deleteBlocked);
  const label=batches?'Batch':'File',inventory=`${command} ${batches?'remote':'files'}`;
  const unconfirmed=`${label} deletion was not confirmed. Check with ${inventory} before trying again.`;
  let reply:Record<string,unknown>|undefined;
  try{
    const approved=await op.confirm(batches?'Delete an OmniRoute batch?':'Delete an OmniRoute file?',batches?
      `Permanently delete terminal batch ${id} from OmniRoute. The gateway may also delete its input, output and error files if no other batch references them.`:
      `Permanently delete file ${id} from OmniRoute. Batches using it may lose access to their input or results.`);
    if(!ready())return warn(deleteBlocked);
    if(approved!==true)return warn('Deletion not sent.');
    reply=asRecord(await op.request(`${kind}/${id}`,{method:'DELETE',timeoutMs:statusTimeoutMs,maxBytes:64*1024},ready));
  }catch(error){
    if(error instanceof GatewayError){
      if(error.code==='cancelled')throw error;
      if(error.code==='config')return warn(deleteBlocked);
      switch(error.status){
        case 401:case 403:return warn(`${label} deletion is not authorized for this OmniRoute credential.`);
        case 404:return warn(`${label} not found for this OmniRoute credential.`);
        case 409:if(batches)return warn('Only terminal batches can be deleted. No batch was deleted.');break;
        case 429:return warn(`${label} deletion was rate limited. Check with ${inventory} before trying again.`);
      }
    }
    return warn(unconfirmed);
  }
  if(!live(op))return;
  if(!reply || reply.id!==id || reply.object!==(batches?'batch':'file') || reply.deleted!==true || 'error' in reply || reply.allowed===false)
    return warn(unconfirmed);
  try{await forgetReceipt(op,kind,id);}
  catch(error){
    if(error instanceof GatewayError && error.code==='cancelled')throw error;
    return warn(`${label} ${id} deleted, but its local receipt could not be removed.`);
  }
  if(live(op))op.notify(`${label} ${id} deleted.`,'info');
}

async function deleteCompleted(op:Operation,args:readonly string[]):Promise<void>{
  if(args.length)refuse(help);
  const ready=()=>canConfirmRemoteMutation(op);
  const warn=(message:string)=>{if(live(op))op.notify(message,'warning');};
  if(!ready())return warn(deleteBlocked);
  const unconfirmed='Completed batch sweep was not confirmed. Check with /omniroute jobs batches remote before trying again.';
  let reply:Record<string,unknown>|undefined;
  try{
    const approved=await op.confirm('Delete all completed OmniRoute batches?',
      'Permanently delete completed batches and unreferenced files belonging to this OmniRoute API key. Active or pending batches are not affected.');
    if(!ready())return warn(deleteBlocked);
    if(approved!==true)return warn('Completed batch sweep not sent.');
    reply=asRecord(await op.request('batches/delete-completed',{method:'DELETE',timeoutMs:statusTimeoutMs,maxBytes:64*1024},ready));
  }catch(error){
    if(error instanceof GatewayError){
      if(error.code==='cancelled')throw error;
      if(error.code==='config')return warn(deleteBlocked);
      switch(error.status){
        case 401:case 403:return warn('Completed batch sweep is not authorized for this OmniRoute credential.');
        case 404:return warn('Completed batch sweep is unavailable on this gateway (HTTP 404).');
        case 429:return warn('Completed batch sweep was rate limited. Try again later.');
      }
    }
    return warn(unconfirmed);
  }
  if(!live(op))return;
  if(!reply || 'error' in reply || reply.allowed===false || typeof reply.deleted!=='boolean' ||
    !nonnegativeInteger(reply.deletedBatches) || !nonnegativeInteger(reply.deletedFiles) ||
    reply.hasMore!==undefined && typeof reply.hasMore!=='boolean')return warn(unconfirmed);
  await op.report({title:'omniroute · completed batch sweep',headers:['Deleted','Batches removed','Files removed','More remaining'],
    rows:[{cells:[reply.deleted?'Yes':'No',String(reply.deletedBatches),String(reply.deletedFiles),reply.hasMore===true?'Yes':'No']}],
    notes:[...(reply.hasMore===true?['Run /omniroute jobs batches delete-completed again to sweep remaining completed batches.']:[]),
      'Key-scoped sweep only. Local receipts remain until inspected or removed.']});
}

async function inspect(op:Operation,action:'status'|'watch'|'cancel'|'result',[id,path,flag,...extra]:string[],selectedProof?:string){
  if(!safeId(op,id,batchId) || (action==='result'?(!path || flag!==undefined && flag!=='--errors' || extra.length>0):path!==undefined))refuse(help);
  const menu=selectedProof!==undefined,active=()=>inScope(op,menu);
  const receipt=await resolveReceipt(op,id,selectedProof,menu,!menu);
  if(!active())return;
  if(action==='result'){
    filename(op,path);
    await op.checkOutput(path);
    if(!active())return;
  }
  const stillOwned=receipt?async()=>!!await resolveReceipt(op,id,receipt.proof,menu) && active():undefined;
  const resource=`batches/${id}`,target=remoteMonitorTarget(op,'batch',id);
  if(action==='watch'){
    if(menu && !canWatch(op)){op.notify('Monitoring is no longer available. Use a one-time status check.','warning');return;}
    let binding:BatchInput|undefined=receipt;
    await watchRemote(op,`Batch ${(receipt?.proof??target).slice(0,12)}`,async fresh=>{
      if(receipt && !await resolveReceipt(fresh,id,receipt.proof))throw new GatewayError('Lost monitor scope','cancelled');
      const reply=await fresh.request(resource,statusBounds);
      if(!live(fresh))throw new GatewayError('Lost monitor scope','cancelled');
      const batch=state(fresh,reply,id,binding);
      // An untracked watch binds subsequent polls to the first authorized item snapshot.
      binding??={file:batch.file,endpoint:batch.endpoint};
      const phase=batch.status==='completed' || batch.status==='cancelled'?batch.status:terminal(batch.status)?'failed':'waiting';
      // A cancelled GET can finish before the cancellation POST settles; the command owns any confirmed acknowledgement.
      if(phase==='cancelled'){
        const pending=awaitRemoteCancellation(fresh,target);
        if(pending)await pending;
        if(!live(fresh))throw new GatewayError('Lost monitor scope','cancelled');
      }
      // A waiting poll may predate the operator's confirmed cancellation; do not replace its checkpoint.
      if(phase!=='waiting')observeBatch(fresh,batch);
      const [total,completed,failed]=batch.counts;
      return {status:batch.status,phase,
        detail:`${completed} completed, ${failed} failed, ${total} total${batch.output?'; output available':''}${batch.errors?'; errors available':''}`,
        resultCard:fresh.resultCard?batchCard(batch.status,receipt?.proof):undefined};
    },stillOwned,target);
    return;
  }
  let reply:unknown;
  try{reply=await op.request(resource,undefined,active);}
  catch(error){
    if(!(error instanceof GatewayError) || error.code!=='http' || error.status!==404)throw error;
    if(active())op.notify('Batch not found for this OmniRoute credential.','warning');
    return;
  }
  if(!active())return;
  const batch=state(op,reply,id,receipt);
  observeBatch(op,batch);
  const card=action!=='cancel' && op.resultCard?batchCard(batch.status,receipt?.proof):undefined;
  if(action==='status'){
    if(card)await emitBatchCard(op,batch,card);
    if(!active())return;
    await op.report({title:'omniroute batch status',headers:['Batch ID','Status','Total','Completed','Failed','Output','Errors'],
      rows:[{cells:[id,batch.status,...batch.counts,batch.output?'Available':'—',batch.errors?'Available':'—']}]});
    return;
  }
  if(action==='cancel'){
    if(terminal(batch.status) || batch.status==='cancelling'){
      op.notify(`Batch ${op.safe(id)} is ${batch.status}; no cancellation request was sent.`);
      return;
    }
    if(!await op.confirm('Cancel an omniroute batch?',`Ask the gateway to cancel batch ${op.safe(id)}. Work already running or completed may still incur charges.`) ||
      !active() || stillOwned && !await stillOwned())return;
    const release=holdRemoteCancellation(op,target);
    const check=`Use ${command} status ${op.safe(id)} before trying again.`;
    try{
      const reply=await op.request(`${resource}/cancel`,{method:'POST',...statusBounds},active);
      if(!live(op))return;
      const cancelled=state(op,reply,id,batch),{status}=cancelled;
      if(status==='cancelled' || status==='cancelling'){
        reconcileRemoteCancellation(op,target,status);
        observeBatch(op,cancelled);
        op.notify(status==='cancelled'?`Batch ${op.safe(id)}: cancelled. Cancellation is not a refund.`:
          `Batch ${op.safe(id)}: cancelling. The gateway has not confirmed cancellation yet.`);
      }else if(terminal(status)){
        observeBatch(op,cancelled);
        op.notify(`Batch ${op.safe(id)} had already reached ${status}; it was not cancelled.`);
      }else op.notify(`Cancellation was not confirmed. ${check}`,'warning');
    }catch(error){
      if(error instanceof GatewayError && error.code==='cancelled')throw error;
      if(live(op)){
        const message=error instanceof GatewayError && error.code==='config'?'No cancellation request was sent.':
          error instanceof GatewayError && error.code==='http' && [400,401,403,404,409,422].includes(error.status??0)?
            'The gateway rejected the batch cancellation.':'Cancellation was not confirmed.';
        op.notify(`${message} ${check}`,'warning');
      }
    }finally{release();}
    return;
  }
  const errors=flag==='--errors',chosen=errors?batch.errors:batch.output;
  if(!chosen)refuse(errors?'This batch has no error file available.':`This batch has no result file available. Use status to see progress, or ${command} result <id> <output.jsonl> --errors to save an available error file.`);
  if(!await op.confirm('Save omniroute batch output?',
    `Download the ${errors?'error':'result'} file from the gateway for batch ${op.safe(id)} and save it privately as ${op.safe(path,220)}. It may contain sensitive request or response data and will not be displayed.`) ||
    !active() || stillOwned && !await stillOwned())return;
  const startedAt=card?performance.now():undefined;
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
  if(!live(op))return;
  if(!errors && !op.config.noLog)op.checkpoint?.('batch',proof(op,batch),'saved');
  const delivered=card && startedAt!==undefined && await emitBatchCard(op,batch,{...card,path:`./${path}`,bytes:data.byteLength,
    elapsedMs:Math.round(performance.now()-startedAt)});
  if(!delivered && live(op))op.notify(`Saved batch ${errors?'errors':'results'} to ${op.safe(path,220)}.`);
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
  const pendingUploads=new Map<string,Receipt>();
  for(const row of saved)if(row.id===null)pendingUploads.set(`${row.file} · ${row.endpoint}`,row);
  const choices=['Local receipts'];
  if(op.store?.update && op.catalogCurrent())choices.push('Submit a batch');
  if(batches.size)choices.push('Select a saved batch');
  if(pendingUploads.size)choices.push('Recover a pending upload');
  const choice=await op.choose('OmniRoute batches',choices);
  if(!inScope(op,true) || !choice || !choices.includes(choice))return;
  if(choice==='Local receipts')return list(op,true);
  if(choice==='Submit a batch'){
    const path=await op.input('Relative batch input (.jsonl)');
    if(inScope(op,true) && path?.trim())await submit(op,[path],true);
    return;
  }
  if(choice==='Recover a pending upload'){
    const selected=await op.choose('Pending upload · batch creation unconfirmed',[...pendingUploads.keys()],'private');
    const receipt=selected===undefined?undefined:pendingUploads.get(selected);
    if(!receipt || !inScope(op,true))return;
    const scan='Scan a gateway page',link='Review an exact batch ID';
    const action=await op.choose('Pending batch recovery',op.store?.update?[scan,link]:[scan],'private');
    if(!inScope(op,true))return;
    const {file,endpoint}=receipt;
    if(action===scan)return recover(op,'recover',[file,endpoint],true);
    if(action===link && op.store?.update){
      const id=await op.input('Exact OmniRoute batch ID');
      if(inScope(op,true) && id)return recover(op,'link',[file,endpoint,id.trim()],true);
    }
    return;
  }
  const selected=await op.choose('Saved batch ID and endpoint',[...batches.keys()],'private');
  if(!inScope(op,true) || !selected)return;
  const receipt=batches.get(selected);
  if(!receipt?.id || !await resolveReceipt(op,receipt.id,receipt.proof,true) || !inScope(op,true))return;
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
    const parsed=commandWords(args)??refuse(help);
    if(!parsed.length && op.interactive)return await batchMenu(op);
    const [action='list',...params]=parsed;
    if(action==='list' && !params.length)await list(op);
    else if(action==='submit')await submit(op,params);
    else if(action==='status' || action==='watch' || action==='cancel' || action==='result')await inspect(op,action,params);
    else if(action==='remote' || action==='files')await listRemote(op,action==='remote'?'batches':'files',params);
    else if(action==='recover' || action==='link')await recover(op,action,params);
    else if(action==='delete' || action==='delete-file')await deleteRemote(op,action==='delete'?'batches':'files',params);
    else if(action==='delete-completed')await deleteCompleted(op,params);
    else refuse(help);
  }catch(error){
    if(error instanceof GatewayError && error.code==='cancelled')throw error;
    if(live(op))op.notify(error instanceof GatewayError?error.message:'The batch operation could not be completed. Check the input, output filename, and gateway permissions.','warning');
  }
}

export const batchCommands:OperationCommand[]=[{
  name:'jobs batches',description:'Submit, inspect, recover, watch, cancel, list or delete OmniRoute batches and files.',run,
  complete:prefix=>['list','submit','status','watch','cancel','result','remote','files','delete','delete-file','delete-completed','recover','link'].filter(action=>action.startsWith(prefix.trimStart())),
}];
