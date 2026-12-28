import {PROVIDER,positiveInt,type ModelMetadata,type OmniRouteModel} from './catalog.ts';
import {isModelId} from './catalog-row.ts';
import {GatewayError,asRecord} from './gateway.ts';
import type {Operation,OperationCommand,OperationReport} from './operations.ts';

const strategies=['priority','weighted','round-robin','context-relay','fill-first','p2c','random','least-used','cost-optimized',
  'reset-aware','reset-window','expiry-first','headroom','quota-weighted','strict-random','auto','lkgp','context-optimized',
  'cache-optimized','fusion','pipeline','jev'] as const;
const eventStrategies=[...strategies,'direct','single','combo'] as const;
const outcomes=['success','error','malformed','timeout','rate_limited','stream_interrupted','guardrail_blocked','cancelled'] as const;
const finishReasons=['stop','length','tool_calls','function_call','content_filter','end_turn','max_tokens','tool_use','stop_sequence','refusal'] as const;
const breakers=['CLOSED','DEGRADED','OPEN','HALF_OPEN'] as const;
const freeAccessReasons:Record<string,string>={
  'not-in-catalog':'Not in the free-access catalog','regime-not-free':'Access plan is not free',
  'no-hard-stop':'No guaranteed free-allowance hard stop','contradictory-noauth':'Unauthenticated route conflicts with free-access metadata',
  'exhausted':'Free allowance exhausted','state-unknown':'Free-access state unknown','no-connection':'No connection to check',
};
const unknown='Not reported';
const eventLimit=500;
const comboStepLimit=500;
// Upstream supports configurable nesting up to this ceiling; configuration is not public metadata.
const comboDepthLimit=10;
type Row=OperationReport['rows'][number];
type Chat={model:OmniRouteModel;metadata:ModelMetadata};
type ChatIndex=ReadonlyMap<string,Chat>;
type Combo={name:string;strategy:string;members:unknown[];capabilities?:Record<string,unknown>;chat:Chat};

function literal(value:unknown,choices:readonly string[]):string|undefined {
  return typeof value==='string' && choices.includes(value)?value:undefined;
}
function visibleChat(op:Operation):ChatIndex {
  const rows=new Map<string,Chat>();
  for(const model of op.catalog.models){
    const {id}=model;
    const metadata=op.catalog.metadata.get(id);
    if(model.kind!=='chat' || metadata?.kind!=='chat' || !isModelId(id) ||
      /^(?:[/.~]|(?:home|users|tmp|var)\/)|(?:^|\/)\.\.?(?:\/|$)|:\/|[\\\p{Cf}\u2028\u2029]/iu.test(id) ||
      op.hasSecret(id) || op.safe(id,512)!==id)continue;
    rows.set(id,{model,metadata});
  }
  return rows;
}
const isCurrent=(op:Operation)=>!op.signal.aborted && op.current();
const mediaComboSyntax=/^[A-Za-z0-9][A-Za-z0-9_.:-]*(?:\/[A-Za-z0-9_.:-]+)*$/;

export function validMediaComboName(op:Operation,name:string):boolean {
  return name.length<=128 && mediaComboSyntax.test(name) && !op.hasSecret(name) && op.safe(name,128)===name;
}

async function readComboRows(op:Operation):Promise<unknown[]|undefined> {
  const payload=asRecord(await op.request('combos'));
  if(!isCurrent(op))return;
  if(!Array.isArray(payload?.data))throw new GatewayError('Invalid omniroute combo list','invalid-shape');
  return payload.data;
}

function hasComboName(row:unknown):row is Record<string,unknown>&{name:string} {
  const name=asRecord(row)?.name;
  return typeof name==='string' && name.length>0;
}

export async function verifyStoredCombo(op:Operation,name:string):Promise<boolean> {
  let found=false;
  try{
    const rows=await readComboRows(op);
    if(!rows || !isCurrent(op))return false;
    for(const row of rows){
      if(!hasComboName(row))throw new GatewayError('Invalid omniroute combo row','invalid-shape');
      if(row.name===name)found=true;
    }
  }catch{
    if(isCurrent(op))op.notify(`Could not confirm a stored combo named "${name}". No media request sent.`,'warning');
    return false;
  }
  if(!found)op.notify(`No stored combo named "${name}". The gateway would read it as a provider/model ID.`,'warning');
  return found;
}

async function publish(op:Operation,report:OperationReport):Promise<void> {
  if(isCurrent(op))await op.report(report);
}

function pricing(chat:Chat):string {
  return chat.metadata.creditMetered?'credit-metered, USD unknown':chat.metadata.pricingStatus;
}
function limits(chat:Chat):string {
  const reported=chat.metadata.limits;
  if(!reported)return unknown;
  const {contextLength,maxInputTokens,maxOutputTokens}=reported;
  return `${contextLength===undefined?'context unknown':`${contextLength} context`} · ${maxInputTokens===undefined?'input unknown':`${maxInputTokens} input`} · ${maxOutputTokens===undefined?'output unknown':`${maxOutputTokens} output`}`;
}
function cacheProtection(combo:Combo):string {
  return combo.capabilities?.caching===true?'enabled':combo.capabilities?.caching===false?'disabled':'not reported';
}

const toolMismatch=1,imageMismatch=2;
const mismatchLabels=[undefined,'tool calling','image input','tool calling and image input'] as const;

function comboMembers(combo:Combo,combos:ReadonlyMap<string,Combo>,chat:ChatIndex) {
  const {capabilities,input_modalities}=combo.chat.metadata.raw;
  const advertised=asRecord(capabilities);
  const advertisesTools=advertised?.tool_calling===true;
  const advertisesImage=advertised?.vision===true || Array.isArray(input_modalities) && input_modalities.includes('image');
  let vision=true,reasoning=true,tools=true,seenModels=false,steps=0,truncated=false;
  let mismatches=0;
  const ancestors=new Set<string>();
  const rows:Row[]=[];
  const unknownProof=()=>{vision=reasoning=tools=false;};
  function walk(group:Combo,path:string,depth:number):void {
    ancestors.add(group.name);
    vision &&= group.capabilities?.multimodal===true && group.chat.model.input.includes('image');
    reasoning &&= group.capabilities?.reasoning===true && group.chat.model.reasoning===true;
    tools &&= group.chat.metadata.tools===true;
    if(!group.members.length){
      unknownProof();
      rows.push({cells:[path || '—','No public members reported','—']});
    }
    for(let i=0;i<group.members.length;i++){
      if(++steps>comboStepLimit){unknownProof();truncated=true;break;}
      const step=asRecord(group.members[i]);
      const number=path+String(i+1);
      if(step?.kind==='combo-ref'){
        const nested=typeof step.comboName==='string'?combos.get(step.comboName):undefined;
        if(!nested){
          unknownProof();
          rows.push({cells:[number,'Unresolved combo reference','—'],details:['Missing or not visible in the current chat catalog.']});
        }else if(ancestors.has(nested.name) || depth>=comboDepthLimit){
          unknownProof();
          rows.push({cells:[number,nested.name,'—'],details:[ancestors.has(nested.name)?'Circular reference':'Nesting inspection limit reached']});
        }else {
          rows.push({cells:[number,nested.name,'—'],details:[`Nested combo · strategy: ${nested.strategy}`,`Cache protection: ${cacheProtection(nested)}`]});
          walk(nested,number+'.',depth+1);
        }
      }else if(step?.kind==='model'){
        const target=typeof step.model==='string'?chat.get(step.model):undefined;
        const pin=step.accountPinned===true?'Pinned':step.accountPinned===false?'Not pinned':unknown;
        if(target && target.metadata.raw.owned_by!=='combo'){
          seenModels=true;
          // Missing evidence can prevent confirmation but cannot establish a mismatch. Use wire claims, not local overrides.
          const reported=asRecord(target.metadata.raw.capabilities);
          const deniesImage=step.supportsVision===false || reported?.vision===false;
          const deniesTools=reported?.tool_calling===false;
          const memberVision=!deniesImage && step.supportsVision===true && target.model.input.includes('image');
          vision &&= memberVision;
          reasoning &&= target.model.reasoning===true;
          tools &&= !deniesTools && target.metadata.tools===true;
          const memberMismatch=(advertisesTools && deniesTools?toolMismatch:0)|(advertisesImage && deniesImage?imageMismatch:0);
          mismatches|=memberMismatch;
          const mismatch=mismatchLabels[memberMismatch];
          const details=[`Vision: ${deniesImage?'not supported':verdict(memberVision)}`,`Limits: ${limits(target)}`,`Pricing: ${pricing(target)}`];
          if(mismatch)details.push(`Capability mismatch: member metadata explicitly denies ${mismatch} advertised by the combo catalog.`);
          rows.push({cells:[number,target.model.id,pin],details});
        }else {
          unknownProof();
          rows.push({cells:[number,'Model not visible in the chat catalog',pin]});
        }
      }else {
        unknownProof();
        rows.push({cells:[number,'Unrecognized combo member','—']});
      }
      if(truncated)break;
    }
    ancestors.delete(group.name);
  }
  walk(combo,'',0);
  if(!seenModels)unknownProof();
  return {rows,vision,reasoning,tools,truncated,mismatch:mismatchLabels[mismatches]};
}

const verdict=(confirmed:boolean)=>confirmed?'confirmed':'not confirmed';
async function inspectCombos(op:Operation,args:string):Promise<void> {
  let name=args.trim();
  const chat=visibleChat(op);
  const notFound='Combo not found in the current visible chat catalog. Run /omniroute route combos to list visible combos.';
  if(name && chat.get(name)?.metadata.raw.owned_by!=='combo'){
    if(isCurrent(op))op.notify(notFound,'warning');
    return;
  }
  const entries=await readComboRows(op);
  if(!entries || !isCurrent(op))return;
  const combos=new Map<string,Combo>();
  for(const item of entries){
    if(!hasComboName(item) || combos.has(item.name))continue;
    const visible=chat.get(item.name);
    if(visible?.metadata.raw.owned_by!=='combo')continue;
    combos.set(item.name,{name:item.name,chat:visible,strategy:literal(item.strategy,strategies)??unknown,
      members:Array.isArray(item.models)?item.models:[],capabilities:asRecord(item.capabilities)});
  }
  if(!name && op.ctx.hasUI && op.ctx.mode==='tui' && combos.size>0 && combos.size<=50){
    const all='Show all visible combos';
    const choices=new Map<string,string>();
    for(const combo of combos.values())choices.set(`Inspect ${combo.name}`,combo.name);
    const selected=await op.choose('omniroute combo explorer',[all,...choices.keys()]);
    if(selected===undefined || !isCurrent(op))return;
    if(selected!==all){
      const picked=choices.get(selected);
      if(picked===undefined)return;
      name=picked;
    }
  }
  if(!name){
    await publish(op,{title:'omniroute combos',headers:['Combo','Strategy','Listed steps','Cache protection','Pricing'],
      rows:Array.from(combos.values(),combo=>({cells:[combo.name,combo.strategy,String(combo.members.length),cacheProtection(combo),pricing(combo.chat)],
        details:[`Catalog limits: ${limits(combo.chat)}`]})),
      notes:['Run /omniroute route combos <name> to inspect members and confirmed capabilities. Only visible chat combos are shown.'],
      empty:'No combos from this endpoint are present in the current chat catalog.'});
    return;
  }
  const combo=combos.get(name);
  if(!combo){op.notify(notFound,'warning');return;}
  const {rows,vision,reasoning,tools,truncated,mismatch}=comboMembers(combo,combos,chat);
  await publish(op,{title:`omniroute combo: ${combo.name}`,headers:['Step','Member','Account pin'],rows,
    notes:[`Strategy: ${combo.strategy} · Cache protection: ${cacheProtection(combo)}`,
      ...(mismatch?[`Capability mismatch: visible members deny ${mismatch} advertised by the combo catalog. See member details.`]:[]),
      `Vision: ${verdict(vision)} · Reasoning: ${verdict(reasoning)} · Tools: ${verdict(tools)}`,
      `Catalog limits: ${limits(combo.chat)} · Pricing: ${pricing(combo.chat)}`,
      'Capabilities must agree with the chat catalog and every public member. This list does not predict the effective dispatch plan.',
      'Catalog limits are not guaranteed; cache protection is a configuration flag, not a cache hit.',
      ...(truncated?['Member listing truncated; full capability intersection cannot be confirmed.']:[])]});
}

async function inspectCandidates(op:Operation,selector:string):Promise<void> {
  // The literal path segment `auto` means the bare channel, not `auto/auto`.
  const suffix=selector==='auto'?'auto':/^auto\/(?!auto$)([A-Za-z0-9:_-]{1,128})$/.exec(selector)?.[1];
  const chat=visibleChat(op);
  const route=chat.get(selector);
  if(!suffix || route?.metadata.raw.owned_by!=='combo'){
    if(isCurrent(op))op.notify('Choose a visible auto or auto/<channel> selector from the current chat catalog.','warning');
    return;
  }
  const payload=asRecord(await op.request(`auto-combo/${suffix}/candidates`));
  if(!isCurrent(op))return;
  if(payload?.channel!==selector || !Array.isArray(payload.candidates))throw new GatewayError('Invalid omniroute auto candidate list','invalid-shape');
  // The endpoint returns account-level metadata. Group identical visible route states without retaining account IDs.
  const groups=new Map<string,{row:Row;count:number}>();
  for(const raw of payload.candidates){
    const candidate=asRecord(raw);
    if(typeof candidate?.modelStr!=='string')continue;
    const model=chat.get(candidate.modelStr);
    if(!model)continue;
    const reach=candidate.reachable===true?'Reachable':candidate.reachable===false?'Unreachable':unknown;
    const excluded=candidate.excluded===true?'Excluded':candidate.excluded===false?'Not excluded':unknown;
    const breaker=literal(candidate.breakerState,breakers)?.toLowerCase().replace('_',' ')??unknown;
    const lock=candidate.modelLocked===true?'active':candidate.modelLocked===false?'inactive':unknown;
    const cooldown=candidate.connectionCooldown===true?'active':candidate.connectionCooldown===false?'inactive':unknown;
    const reason=candidate.freeAccessExclusion;
    const policy=reason===null?'No exclusion reported':typeof reason==='string' && Object.hasOwn(freeAccessReasons,reason)?
      freeAccessReasons[reason]:unknown;
    const key=JSON.stringify([model.model.id,reach,excluded,breaker,lock,cooldown,policy]);
    const group=groups.get(key);
    if(group){group.count++;continue;}
    groups.set(key,{count:1,row:{cells:[model.model.id,'',reach,excluded],details:[
      `Cooldown: ${cooldown}`,`Circuit breaker: ${breaker}`,`Model lock: ${lock}`,
      ...(candidate.excluded===true?['Excluded for this key and channel.']:[]),`Strict zero-cost guard: ${policy}`,
      `Catalog limits: ${limits(model)}`,`Pricing: ${pricing(model)}`,
    ]}});
  }
  await publish(op,{title:`omniroute candidates: ${route.model.id}`,headers:['Model','Rows','Reachability','Key exclusion'],
    rows:Array.from(groups.values(),({row,count})=>{row.cells[1]=String(count);return row;}),
    notes:[`Channel catalog limits: ${limits(route)} · Pricing: ${pricing(route)}`,
      'Only exact visible chat selectors are shown. Identical states are grouped. Reachability is a gateway snapshot, not a prediction or a guarantee of free access.'],
    empty:'No candidates from this channel match the current visible chat catalog.'});
}

function visibleModel(row:Record<string,unknown>,chat:ChatIndex):string|undefined {
  if(typeof row.model!=='string')return;
  if(typeof row.provider==='string'){
    const qualified=chat.get(`${row.provider}/${row.model}`);
    if(qualified)return qualified.model.id;
  }
  return chat.get(row.model)?.model.id;
}

/** Ownerless gateway quality: no per-model row, no timing, no event or owner identifiers. */
function qualityRow(payload:unknown,chat:ChatIndex):Row|undefined {
  if(!Array.isArray(payload))return;
  const qualified=new Map<string,number>();
  for(let i=0,end=Math.min(eventLimit,payload.length);i<end;i++){
    const row=asRecord(payload[i]);
    if(!row || (positiveInt(row.samples)??0)<50 || typeof row.operational!=='number' || !Number.isFinite(row.operational) ||
      row.operational<0 || row.operational>1)continue;
    const model=visibleModel(row,chat);
    if(model!==undefined && !qualified.has(model))qualified.set(model,row.operational);
  }
  // Confidence can be high with one owner. Avoid exposing a recognizable pair or fine-grained values even then.
  if(qualified.size<2)return;
  const scores=Array.from(qualified.values()).sort((a,b)=>a-b);
  const mid=scores.length>>1;
  const median=scores.length%2?scores[mid]:(scores[mid-1]+scores[mid])/2;
  const band=Math.min(4,Math.floor(median*5));
  return {cells:['Gateway-wide quality','—','—',`${band*20}–${band===4?100:(band+1)*20-1}%`,'—'],
    details:['Band of the median operational score across sufficiently sampled visible models. This includes gateway-wide traffic, is not this session’s score, and does not measure answer quality.']};
}

function scopedEvents(op:Operation,events:unknown[],chat:ChatIndex) {
  const rows:Row[]=[];
  let knownOutcomes=0,successful=0;
  if(!events.length)return {rows,knownOutcomes,successful};
  const local=new Map<string,number|undefined>();
  function remember(id:unknown,fallback?:number):void {
    // The ring uses "unknown" when it has no request ID. Never normalize before comparison.
    if(typeof id!=='string' || id.length===0 || id.length>256 || id==='unknown' || id.trim()!==id || /[\p{Cc}\p{Cf}]/u.test(id) || op.hasSecret(id))return;
    if(local.get(id)===undefined)local.set(id,fallback);
  }
  for(const request of op.requests)remember(request.requestId,positiveInt(request.fallbackAttempts));
  for(const entry of op.ctx.sessionManager?.getBranch?.()??[]){
    if(entry.type==='message' && entry.message.role==='assistant' && entry.message.provider===PROVIDER)remember(entry.message.requestId);
  }
  if(!local.size)return {rows,knownOutcomes,successful};
  const ms=(value:unknown)=>typeof value==='number' && Number.isFinite(value) && value>=0 && value<=Number.MAX_SAFE_INTEGER?
    `${Math.round(value)} ms`:unknown;
  for(let i=0,end=Math.min(eventLimit,events.length);i<end;i++){
    const event=asRecord(events[i]);
    if(typeof event?.requestId!=='string' || !local.has(event.requestId))continue;
    const status=positiveInt(event.status);
    const finish=literal(event.finishReason,finishReasons);
    const fallback=local.get(event.requestId);
    const outcome=literal(event.outcome,outcomes);
    if(outcome!==undefined)knownOutcomes++;
    if(outcome==='success')successful++;
    rows.push({cells:['Session event',visibleModel(event,chat)??'Not visible',literal(event.strategy,eventStrategies)??unknown,
      outcome??unknown,ms(event.latencyMs)],details:[
      ...(status!==undefined && status>=100 && status<=599?[`HTTP ${status}`]:[]),
      ...(event.ttftMs==null?[]:[`First SSE chunk: ${ms(event.ttftMs)}`]),
      ...(finish?[`Finish: ${finish}`]:[]),
      ...(fallback===undefined?[]:[`Additional gateway attempts reported in the local response: ${fallback}`]),
    ]});
  }
  return {rows,knownOutcomes,successful};
}

async function inspectRouting(op:Operation,args:string):Promise<void> {
  const selector=args.trim();
  if(selector){await inspectCandidates(op,selector);return;}
  const payload=asRecord(await op.request('explain/routing',{query:{limit:String(eventLimit)}}));
  if(!isCurrent(op))return;
  if(!Array.isArray(payload?.events))throw new GatewayError('Invalid omniroute routing explanation','invalid-shape');
  const chat=visibleChat(op);
  const {rows,knownOutcomes,successful}=scopedEvents(op,payload.events,chat);
  const quality=qualityRow(payload.quality,chat);
  const notes=['Session events require an exact request-id match in the current session. Unmatched events are never displayed.',
    'Retries and fallback are not confirmed by the gateway event ring; only an explicit local response observation is shown.',
    'The gateway may record a different internal ID than it returns to the client; absence of a match is not evidence that routing did not occur.',
    'Use /omniroute route auto or /omniroute route auto/<channel> for a current candidate pool.'];
  if(knownOutcomes>0)notes.unshift(`Matched session events with a reported outcome: ${successful} of ${knownOutcomes} successful.`);
  if(!rows.length && quality)notes.unshift('No exact request-id matches in the current session.');
  if(quality)rows.push(quality);
  await publish(op,{title:'omniroute routing',headers:['Scope','Model','Strategy','Outcome / score','Latency'],rows,notes,
    empty:'No exact request-id matches in the current session and not enough gateway quality data for a visible-model aggregate.'});
}

export const explorerCommands:OperationCommand[]=[
  {name:'route combos',description:'Inspect visible combo strategies, members and capabilities: /omniroute route combos [name]',run:inspectCombos},
  {name:'route',description:'Inspect session routing or visible auto candidates: /omniroute route [auto|auto/<channel>]',run:inspectRouting},
];
