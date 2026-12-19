import {randomUUID} from 'node:crypto';
import {holdRemoteCancellation,reconcileRemoteCancellation,remoteMonitorTarget,statusTimeoutMs,watchRemote,type MonitorStatus} from './background.ts';
import {readReportedCost} from './cost.ts';
import {asRecord,GatewayError,isRecoveryTicket,type OperationOptions} from './gateway.ts';
import {exactMetadataId,isFixedChatRow} from './model-metadata.ts';
import {isQueryModelId} from './model-query-input.ts';
import type {Operation} from './operations.ts';
import {stripTerminalText,unsafeDisplayText} from './redaction.ts';
import {sessionTag} from './telemetry.ts';
import {privateVideoText} from './video-input.ts';

const command='/omniroute jobs recovery';
const usage=`Usage: /omniroute jobs recoveries or ${command} start <model> or ${command} status|watch|result|cancel [ticket-id]`;
const liveNotice='Use quota recovery from the idle main OMP terminal outside plan mode. No request sent.';
const readNotice='The gateway can return private result text on a status read. OMP discards it unless you explicitly request the result.';
const ambiguous='Quota recovery submission was not confirmed. It may have run or queued; check the gateway before resubmitting.';
const limit=100, lifetime=24*60*60_000, maxInput=16_384,maxPreview=16_384,maxResult=1024*1024;
const digest=/^[a-f0-9]{64}$/;
const terminalDate=/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
const unsafeText=/[^\P{Cc}\n\t]|[\p{Cf}\p{Cs}\u2028\u2029]/gu;
const terminals=['completed','failed','needs_confirmation','cancelled','expired'] as const;
type State='pending'|'running'|typeof terminals[number];
type Endpoint='chat/completions'|'responses';
type Receipt={owner:string;tag:string;endpoint:Endpoint;state:State;expires:number;charged?:true};
type WireResult={payload:unknown;witness?:{status:number;completed:boolean}};
const lifecycle=['status','watch','result','cancel'] as const;

export function recoveryCompletions(prefix:string):string[] {
  if(!prefix.includes(' '))return ['recoveries','recovery'].filter(value=>value.startsWith(prefix));
  const nested=/^recovery +([^ ]*)$/.exec(prefix);
  return nested?['start',...lifecycle].filter(value=>value.startsWith(nested[1])).map(value=>`recovery ${value}`):[];
}

function recoveryState(value:unknown):State|undefined {
  return value==='pending'||value==='running'?value:terminals.find(state=>state===value);
}

function sameReceipt(known:Receipt,current:Receipt|undefined):current is Receipt {
  return current?.tag===known.tag && current.owner===known.owner && current.endpoint===known.endpoint && current.expires===known.expires;
}

function live(op:Operation):boolean {
  return op.current() && !op.signal.aborted;
}

function ready(op:Operation):boolean {
  return live(op) && op.interactive && op.ctx.sessionModes?.getState().plan.status!=='active';
}

function endpoint(op:Operation,id:string):Endpoint|undefined {
  if(!id.includes('/') || !isQueryModelId(id) || !exactMetadataId.test(id) || op.hasSecret(id))return;
  const catalog=op.catalog, metadata=catalog.metadata.get(id),raw=metadata?.raw,pricing=asRecord(raw?.pricing);
  if(metadata?.kind!=='chat' || !raw || raw.id!==id || !isFixedChatRow(id,raw) || metadata.fixedEffort ||
    metadata.pricingStatus==='variable' || pricing?.variable===true || pricing?.type==='variable' || raw.custom!=null && raw.custom!==false ||
    raw.root!=null && raw.root!==id.slice(id.indexOf('/')+1) || catalog.rejections.get(id)?.includes('duplicate'))return;
  const model=catalog.models.find(row=>row.id===id && row.kind==='chat');
  if(!model?.input.includes('text') || Array.isArray(raw.input_modalities) && !raw.input_modalities.includes('text'))return;
  const endpoints=raw.supported_endpoints;
  if(model.api==='openai-responses' && (raw.api_format===undefined || raw.api_format==='responses') &&
    (raw.api_format==='responses' || Array.isArray(endpoints) && endpoints.includes('responses')) &&
    (endpoints===undefined || Array.isArray(endpoints) && endpoints.includes('responses')))return 'responses';
  if((model.api==='openai-completions' || model.api==='omniroute-chat') &&
    (raw.api_format===undefined || raw.api_format==='chat' || raw.api_format==='chat-completions') &&
    (endpoints===undefined || Array.isArray(endpoints) && endpoints.some(value=>value==='chat'||value==='chat-completions')))return 'chat/completions';
}

function readReceipts(value:unknown):Receipt[] {
  if(!Array.isArray(value))return [];
  const now=Date.now(),records:Receipt[]=[];
  for(const item of value.slice(0,limit)){
    const row=asRecord(item);
    if(!row)continue;
    const {owner,tag,endpoint,expires}=row,state=recoveryState(row.state);
    if(typeof owner==='string' && digest.test(owner) && typeof tag==='string' && digest.test(tag) &&
      (endpoint==='chat/completions'||endpoint==='responses') && state && typeof expires==='number' &&
      Number.isSafeInteger(expires) && expires>now && expires<=now+lifetime){
      records.push({owner,tag,endpoint,state,expires,...(row.charged===true?{charged:true}:{})});
    }
  }
  return records;
}

async function receipt(op:Operation,id:string):Promise<Receipt|undefined> {
  if(!live(op) || !op.store?.update)return;
  const owner=op.hash('quota-recovery:owner'),tag=op.hash(`quota-recovery:id:${id}`);
  const matches=readReceipts(await op.store.read('recoveries')).filter(row=>row.owner===owner && row.tag===tag);
  if(live(op) && matches.length===1)return matches[0];
}

async function remember(op:Operation,record:Receipt,create:boolean,reportedUsd?:number):Promise<Receipt|undefined> {
  if(!live(op) || !op.store?.update || record.owner!==op.hash('quota-recovery:owner'))return;
  let saved:Receipt|undefined,charge=false;
  await op.store.update('recoveries',old=>{
    if(!live(op) || record.expires<=Date.now())return old;
    const previous=readReceipts(old),index=previous.findIndex(row=>row.owner===record.owner && row.tag===record.tag),existing=previous[index];
    if(create?!!existing:!sameReceipt(record,existing))return old;
    if(existing && previous.some((row,i)=>i!==index && row.owner===record.owner && row.tag===record.tag))return old;
    // A late poll cannot overwrite a terminal acknowledgement with earlier progress.
    const state=existing && (existing.state==='cancelled' || existing.state==='expired' ||
      (record.state==='pending'||record.state==='running') && terminals.some(value=>value===existing.state))?existing.state:record.state;
    charge=state==='completed' && reportedUsd!==undefined && existing?.charged!==true;
    saved={...record,state,...(charge || existing?.charged?{charged:true}:{})};
    if(existing && existing.state===state && !charge)return old;
    if(index>=0)previous.splice(index,1);
    return [saved,...previous.slice(0,limit-1)];
  });
  if(!live(op))return;
  if(charge)op.recordCost?.({usage:{cost:reportedUsd}});
  return saved;
}

function observeRecovery(op:Operation,id:string,record:Receipt,reportedUsd?:number){
  if(!live(op) || op.config.noLog || record.state==='pending' || record.state==='running' || record.state==='needs_confirmation')return;
  op.observeTerminal?.(remoteMonitorTarget(op,'quota-recovery',id),{operation:'job',
    outcome:record.state==='expired'?'failed':record.state,reportedUsd,
    route:{transport:record.endpoint==='responses'?'openai-responses':'openai-completions'}});
}

async function request(op:Operation,path:string,options:OperationOptions,ready?:()=>boolean):Promise<WireResult>{
  let witness:WireResult['witness'];
  const payload=await op.request(path,{...options,onRecoveryResponse(status,completed){witness={status,completed};}},ready);
  if(!live(op))throw new GatewayError('Quota recovery scope changed.','cancelled');
  return {payload,witness};
}

function completion(payload:unknown,endpoint:Endpoint) {
  const root=asRecord(payload);
  if(!root || root.error!=null || root.allowed===false || root.recovery!==undefined)return;
  if(endpoint==='chat/completions'){
    if(root.object!=='chat.completion' || !Array.isArray(root.choices) || root.choices.length!==1)return;
    const result=asRecord(root.choices[0]),message=asRecord(result?.message);
    if(message?.role==='assistant' && (typeof message.content==='string' || message.content===null))return root;
  }else if(root.object==='response' && (root.status==='completed'||root.status==='incomplete') && Array.isArray(root.output))return root;
}

async function showResult(op:Operation,root:Record<string,unknown>,endpoint:Endpoint){
  if(!ready(op)){
    if(live(op))op.notify('The gateway returned an answer but the private viewer is unavailable. Do not resubmit; the request may already have been billed.','warning');
    return;
  }
  let source='';
  if(endpoint==='chat/completions' && Array.isArray(root.choices)){
    const message=asRecord(asRecord(root.choices[0])?.message);
    if(typeof message?.content==='string')source=message.content;
  }else if(Array.isArray(root.output)){
    const parts:string[]=[];
    for(const value of root.output){
      const message=asRecord(value);
      if(message?.type!=='message' || message.role!=='assistant' || !Array.isArray(message.content))continue;
      for(const raw of message.content){
        const item=asRecord(raw);
        if(item?.type==='output_text' && typeof item.text==='string')parts.push(item.text);
      }
    }
    source=parts.join('\n');
  }
  const text=stripTerminalText(source).replace(unsafeText,'');
  if(!text.trim() || op.hasSecret(source) || op.hasSecret(text) || privateVideoText(text,[])){
    op.notify('No readable private recovery result is available.','warning');return;
  }
  const details:string[]=[];
  const preview=text.slice(0,maxPreview).replace(/[\uD800-\uDBFF]$/,'');
  for(let start=0;start<preview.length;){
    let end=Math.min(start+4096,preview.length);
    if(/[\uD800-\uDBFF]/.test(preview[end-1]))end--;
    details.push(preview.slice(start,end));start=end;
  }
  await op.report({title:'Quota recovery result · local only',headers:['Result'],rows:[{cells:['Untrusted model text'],details}],
    ...(text.length>maxPreview?{notes:['Preview clipped at the local display limit.']}:{})},{private:true});
}

async function start(op:Operation,model:string){
  if(op.config.noLog){op.notify('Quota recovery is unavailable with no-log enabled. No request sent.','warning');return;}
  if(typeof op.ctx.ui.custom!=='function' || !op.store?.update){
    op.notify('Quota recovery requires a private terminal viewer and receipt store. No request sent.','warning');return;
  }
  const path=op.catalogCurrent()?endpoint(op,model):undefined;
  if(!path){op.notify('Choose an exact fixed text Chat or Responses model from the current OmniRoute catalog. No request sent.','warning');return;}
  const allowed=()=>ready(op) && op.catalogCurrent() && !op.config.noLog;
  await op.store.read('recoveries');
  if(!allowed())return;
  const input=await op.input('Text for one standalone quota recovery request (not session context)');
  if(!allowed() || input===undefined)return;
  if(!input.trim() || input.length>maxInput || op.hasSecret(input) || privateVideoText(input,[]) || unsafeDisplayText.test(input.replace(/[\n\t]/g,''))){
    op.notify('Enter non-empty plain text up to 16,384 characters, without credentials or control codes. No request sent.','warning');return;
  }
  if(!await op.confirm('Send one standalone quota recovery request?',
    `Send only the ${Buffer.byteLength(input)} bytes of text you entered to ${model} via the configured gateway. `+
    'Charges may apply now or later. If quota is exhausted, the gateway may execute this request later, even after you leave OMP. '+
    'The gateway may keep the request and API key in encrypted storage for up to 24 hours. No OMP history, tools or continuation state are sent. '+
    'The extension will not retry or resubmit this request.'))return;
  if(!allowed()){
    if(live(op))op.notify('Quota recovery approval no longer matches the active session or catalog. No request sent.','warning');return;
  }
  const messages=[{role:'user',content:input}];
  const body={model,stream:false,...(path==='responses'?{input:messages}:{messages})};
  const turn=randomUUID(),session=op.sessionTag??sessionTag(randomUUID());
  let result:WireResult;
  try{result=await request(op,path,{method:'POST',body,recovery:{session,turn},maxBytes:maxResult},allowed);}
  catch(error){
    if(live(op))op.notify(error instanceof GatewayError && error.code==='config'?'Quota recovery was refused locally. No request sent.':ambiguous,'warning');
    return;
  }
  const {payload,witness}=result;
  if(witness?.status===200 && !witness.completed){
    const root=completion(payload,path);
    if(root){await showResult(op,root,path);return;}
  }
  const accepted=asRecord(payload),ticket=asRecord(accepted?.recovery),id=ticket?.id;
  const expiration=ticket?.expiresAt,expires=typeof expiration==='string' && terminalDate.test(expiration)?Date.parse(expiration):NaN;
  const now=Date.now();
  if(witness?.status!==202 || witness.completed || accepted?.error!=null || accepted?.allowed===false ||
    typeof id!=='string' || !isRecoveryTicket(`quota-recoveries/${id}`) || op.hasSecret(id) || ticket?.state!=='pending' || !Number.isSafeInteger(expires) ||
    expires<=now || new Date(expires).toISOString()!==expiration){
    op.notify(ambiguous,'warning');return;
  }
  const record:Receipt={owner:op.hash('quota-recovery:owner'),tag:op.hash(`quota-recovery:id:${id}`),endpoint:path,state:'pending',expires:Math.min(expires,now+lifetime)};
  let stored:Receipt|undefined;
  try{stored=await remember(op,record,true);}catch{/* The acknowledged gateway ticket may still run. */}
  if(!live(op))return;
  if(!ready(op)){
    op.notify('The gateway accepted a quota recovery, but its ticket could not be shown in this session. Check the gateway before resubmitting.','warning');return;
  }
  await op.report({title:'Quota recovery accepted · local only',headers:['Ticket ID','Receipt','Status'],
    rows:[{cells:[id,record.tag.slice(0,16),'pending']}],notes:[stored?
      'Keep the ticket ID before closing; the local receipt contains only its fingerprint. Use the ticket ID for recovery commands.':
      'The local receipt could not be saved. Recovery commands cannot use this ticket without a receipt. Check the gateway before resubmitting.',
    'The gateway may execute this request later. Do not resubmit.']},{private:true});
}

function invalidStatus(){return new GatewayError('The gateway did not return a matching quota recovery status.','invalid-shape');}

async function poll(op:Operation,id:string,record:Receipt,purpose:'watch'|'status'|'result'){
  const canRead=()=>record.expires>Date.now() && (purpose==='watch'?
    live(op) && op.ctx.sessionModes?.getState().plan.status!=='active':ready(op));
  if(!canRead() || !sameReceipt(record,await receipt(op,id)) || !canRead())
    throw new GatewayError('Quota recovery is no longer available in this scope.','cancelled');
  const {payload,witness}=await request(op,`quota-recoveries/${id}`,
    {method:'GET',timeoutMs:statusTimeoutMs,maxBytes:maxResult},canRead);
  if(witness?.status===200 && witness.completed){
    const root=completion(payload,record.endpoint);
    if(!root)throw invalidStatus();
    const reportedUsd=readReportedCost(root),updated=await remember(op,{...record,state:'completed'},false,reportedUsd);
    if(!updated || updated.state!=='completed')throw new GatewayError('Quota recovery state changed.','cancelled');
    observeRecovery(op,id,updated,reportedUsd);
    return {record:updated,result:purpose==='result'?root:undefined};
  }
  const root=asRecord(payload),ticket=asRecord(root?.recovery),state=recoveryState(ticket?.state);
  if(!state || state==='completed' || witness?.completed!==false || ticket?.id!==id ||
    ticket.endpoint!==undefined && ticket.endpoint!==record.endpoint || root?.error!=null || root?.allowed===false ||
    witness.status!==((state==='pending'||state==='running')?202:200))throw invalidStatus();
  const updated=await remember(op,{...record,state},false);
  if(!updated || purpose==='watch' && updated.state!==state)throw new GatewayError('Quota recovery receipt changed.','cancelled');
  if(updated.state===state)observeRecovery(op,id,updated);
  return {record:updated,result:undefined};
}

async function cancel(op:Operation,id:string,record:Receipt){
  if(!await op.confirm('Cancel this quota recovery?',
    `Ask the gateway to cancel quota recovery receipt ${record.tag.slice(0,16)}. Only pending or confirmation-required tickets can be cancelled. Earlier work may have incurred charges; cancellation is not a refund.`))return;
  const tracked=await receipt(op,id);
  if(!ready(op) || !sameReceipt(record,tracked)){
    if(live(op))op.notify('The recovery approval no longer matches an active owned receipt. No request sent.','warning');return;
  }
  const target=remoteMonitorTarget(op,'quota-recovery',id),release=holdRemoteCancellation(op,target);
  try{
    const {payload,witness}=await request(op,`quota-recoveries/${id}`,
      {method:'DELETE',timeoutMs:statusTimeoutMs,maxBytes:64*1024},()=>ready(op) && record.expires>Date.now());
    const root=asRecord(payload),ticket=asRecord(root?.recovery);
    if(witness?.status!==200 || witness.completed || ticket?.id!==id || ticket.state!=='cancelled' ||
      ticket.endpoint!==undefined && ticket.endpoint!==record.endpoint || root?.error!=null || root?.allowed===false)throw invalidStatus();
    reconcileRemoteCancellation(op,target,'cancelled');
  }finally{release();}
  let updated:Receipt|undefined;
  try{updated=await remember(op,{...record,state:'cancelled'},false);}catch{/* Do not retry an acknowledged cancellation. */}
  if(updated)observeRecovery(op,id,updated);
  if(live(op))op.notify(updated?'Quota recovery cancelled. Cancellation is not a refund.':
    'Quota recovery cancelled, but its local receipt could not be updated. Cancellation is not a refund.',updated?'info':'warning');
}

export async function runQuotaRecovery(op:Operation,args:string){
  if(!live(op))return;
  if(!ready(op)){op.notify(liveNotice,'warning');return;}
  if(args==='recoveries'){
    const records=readReceipts(await op.store?.read('recoveries')).filter(row=>row.owner===op.hash('quota-recovery:owner'));
    if(ready(op))await op.report({title:'omniroute quota recoveries',headers:['Receipt','Status','Expires (UTC)'],
      rows:records.map(row=>({cells:[row.tag.slice(0,16),row.state,new Date(row.expires).toISOString()]})),
      empty:'No active recovery receipts for this gateway and key.',notes:['This list is local and only shows the last known status. Use the original ticket ID for recovery commands.']});
    return;
  }
  const [verb,action,argument,extra]=args.split(/\s+/,4);
  if(verb!=='recovery' || extra!==undefined || unsafeDisplayText.test(args) ||
    !(action==='start' && argument || lifecycle.some(value=>value===action))){
    op.notify(usage,'warning');return;
  }
  if(action==='start'){await start(op,argument);return;}
  const id=argument??await op.input('Original quota recovery ticket ID');
  if(id===undefined || !ready(op))return;
  if(op.hasSecret(id) || !isRecoveryTicket(`quota-recoveries/${id}`)){
    op.notify(usage,'warning');return;
  }
  try{
    const tracked=await receipt(op,id);
    if(!ready(op))return;
    if(!tracked){op.notify('No tracked quota recovery receipt for this gateway, key and ticket. No request sent.','warning');return;}
    if(action==='cancel'){await cancel(op,id,tracked);return;}
    if(action==='watch'){
      op.notify(readNotice);
      await watchRemote(op,`Quota recovery ${tracked.tag.slice(0,16)}`,async(fresh):Promise<MonitorStatus>=>{
        const {record}=await poll(fresh,id,tracked,'watch');
        if(record.state==='pending'||record.state==='running')return {status:record.state,phase:'waiting'};
        if(record.state==='completed')return {status:record.state,phase:'completed',detail:'Private output was discarded. Use the explicit recovery result command with the original ticket ID.'};
        return {status:record.state,phase:record.state==='cancelled'?'cancelled':'failed',
          ...(record.state==='needs_confirmation'?{detail:'The outcome is uncertain. Check the gateway before resubmitting.'}:{})};
      },async()=>ready(op) && sameReceipt(tracked,await receipt(op,id)) && ready(op),remoteMonitorTarget(op,'quota-recovery',id));
      return;
    }
    const explicit=action==='result';
    if(explicit){
      if(typeof op.ctx.ui.custom!=='function'){
        op.notify('A private terminal viewer is required. No result requested.','warning');return;
      }
      if(!await op.confirm('Read private quota recovery text?',
        `Read the recovered result for receipt ${tracked.tag.slice(0,16)} again from the gateway. Show text only in a local viewer, never in notifications or session history.`))return;
    }
    const owned=explicit?await receipt(op,id):tracked;
    if(!ready(op) || !sameReceipt(tracked,owned))return;
    const {record,result}=await poll(op,id,owned,explicit?'result':'status');
    if(!ready(op))return;
    if(result){await showResult(op,result,record.endpoint);return;}
    await op.report({title:'omniroute quota recovery status',headers:['Receipt','Status'],rows:[{cells:[record.tag.slice(0,16),record.state]}],
      notes:[readNotice,...(record.state==='needs_confirmation'?['The outcome is uncertain. Check the gateway before resubmitting.']:[])]});
  }catch(error){
    if(!live(op) || error instanceof GatewayError && error.code==='cancelled')return;
    const status=error instanceof GatewayError?error.status:undefined;
    const message=status===401||status===403?'The gateway denied access to this quota recovery.':status===404?
      'Quota recovery is not available for this key or ticket on this gateway.':
      error instanceof GatewayError && error.code==='config' && !ready(op)?liveNotice:action==='cancel'?
      (status===409?'Only pending or confirmation-required quota recoveries can be cancelled.':
        'Quota recovery cancellation was not confirmed. Check its status before retrying.'):
      'The gateway did not return a readable status for this quota recovery.';
    op.notify(message,'warning');
  }
}
