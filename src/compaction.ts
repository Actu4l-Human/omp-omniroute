/// <reference lib="es2024.string" />
import {createHmac,timingSafeEqual} from 'node:crypto';
import {readReportedCost} from './cost.ts';
import type {AssistantMessage,Context,Model,SimpleStreamOptions} from '@oh-my-pi/pi-ai';
import type {CompactionPreparation,CompactionResult,SummaryOptions} from '@oh-my-pi/pi-agent-core/compaction';

type FetchImpl=NonNullable<SimpleStreamOptions['fetch']>;
export interface RemoteCompactionInput {
  mode:'v1'|'v2';
  model:Model;
  baseUrl:string;
  preparation:CompactionPreparation;
  apiKey:string;
  signal:AbortSignal;
  fetch:FetchImpl;
  current:()=>boolean;
  sensitive:(text:string)=>boolean;
  bypassCache?:boolean;
  sessionTag?:string;
  promptCacheKey?:string;
  /** Durable, pseudonymous transcript owner; distinct from the transient wire session tag. */
  ownerTag?:string;
  convertToLlm?:SummaryOptions['convertToLlm'];
  remoteSystemPrompt?:SummaryOptions['remoteSystemPrompt'];
  timeoutMs?:number;
}

type Row=Record<string,unknown>;
const MAX_BYTES=5*1024*1024;
const sealField='omnirouteCompactionScope';
const tagPattern=/^omp-[a-f0-9]{32}$/;
const sealPattern=/^[a-f0-9]{64}$/;
const row=(value:unknown):value is Row=>!!value && typeof value==='object' && !Array.isArray(value);
const nativeItem=(value:unknown):value is Row & {type:'compaction'|'compaction_summary'}=>row(value)&&
  (value.type==='compaction'||value.type==='compaction_summary');
const opaqueItem=(value:unknown):value is Row & {type:'compaction'|'compaction_summary'}=>nativeItem(value)&&
  (typeof value.encrypted_content==='string'&&!!value.encrypted_content||
   value.type==='compaction_summary'&&typeof value.summary==='string'&&!!value.summary);

function canonical(value:unknown,depth=0):string {
  if(depth>64)throw new Error('Invalid remote compaction history.');
  if(Array.isArray(value))return '['+value.map(item=>canonical(item,depth+1)).join(',')+']';
  if(row(value))return '{'+Object.keys(value).sort().filter(key=>value[key]!==undefined)
    .map(key=>JSON.stringify(key)+':'+canonical(value[key],depth+1)).join(',')+'}';
  return JSON.stringify(value)??'null';
}
function replaySeal(model:Model,key:string,items:unknown[],ownerTag?:string):string {
  return createHmac('sha256',key).update('omp-omniroute/remote-compaction/v1\0')
    .update(JSON.stringify([model.baseUrl,model.id,ownerTag??null])).update(canonical(items)).digest('hex');
}
function lastCompactionItem(items:unknown[]):number {
  for(let i=items.length-1;i>=0;i--)if(nativeItem(items[i]))return i;
  return -1;
}
// Match OMP 19.9.1's repairSplitRetainedText so 19.9.0 truncation never seals lone surrogates.
function normalizeRetainedUserText(items:Row[]):Row[] {
  let changed=false;
  const next=items.map(item=>{
    if(item.role!=='user'||!Array.isArray(item.content))return item;
    let contentChanged=false;
    const content=item.content.map(part=>{
      if(!row(part)||typeof part.text!=='string')return part;
      const clean=part.text.toWellFormed();
      if(clean===part.text)return part;
      contentChanged=true;
      return {...part,text:clean};
    });
    if(!contentChanged)return item;
    changed=true;
    return {...item,content};
  });
  return changed?next:items;
}
function directResponses(model:Model):model is Model<'openai-responses'> {
  return model.api==='openai-responses' && (model.requestModelId??model.id)===model.id &&
    ((model as Model<'openai-responses'>).compat?.wireModelIdMode??'raw')==='raw';
}
function unseal(model:Model,key:unknown,items:unknown[],ownerTag?:string):Row[] {
  const failure=()=>new Error('OmniRoute remote compaction history does not belong to this model, credential, or session.');
  if(typeof key!=='string'||!key||!directResponses(model)||!items.every(row))throw failure();
  const index=lastCompactionItem(items),item=items[index];
  if(!opaqueItem(item))throw failure();
  const {[sealField]:seal,...wireItem}=item;
  if(typeof seal!=='string'||!sealPattern.test(seal))throw failure();
  const raw=items.slice();
  raw[index]=wireItem;
  if(raw.some(value=>Object.hasOwn(value,sealField)) ||
    !timingSafeEqual(Buffer.from(seal,'hex'),Buffer.from(replaySeal(model,key,raw,ownerTag),'hex')))throw failure();
  return raw;
}

/** The host reconstructs provider-native history before serializing it to Responses. */
export function guardRemoteCompactionReplay(model:Model,context:Context,apiKey:unknown,ownerTag?:string):Context {
  if(model.provider!=='omniroute')return context;
  let messages:Context['messages']|undefined;
  for(const [index,message] of context.messages.entries()){
    const payload='providerPayload' in message?message.providerPayload:undefined;
    if(payload?.type!=='openaiResponsesHistory'||payload.provider!=='omniroute'||
      !payload.items.some(item=>nativeItem(item)||row(item)&&Object.hasOwn(item,sealField)))continue;
    const items=unseal(model,apiKey,payload.items,ownerTag);
    messages??=context.messages.slice();
    messages[index]={...message,providerPayload:{...payload,items}} as Context['messages'][number];
  }
  return messages?{...context,messages}:context;
}

/** Invoke the host's native compaction pipeline, permitting only the one approved POST. */
export async function runRemoteCompaction(input:RemoteCompactionInput):Promise<{compaction:CompactionResult;usageMessage?:AssistantMessage;reportedUsd?:number}> {
  const {mode,model,baseUrl,ownerTag,sessionTag,promptCacheKey}=input;
  const key=input.apiKey;
  const url=URL.parse(baseUrl);
  if(!url || url.username || url.password || url.search || url.hash || !['http:','https:'].includes(url.protocol) ||
    !url.pathname.endsWith('/v1') || url.href!==baseUrl || model.baseUrl!==baseUrl || model.provider!=='omniroute' ||
    (model.kind??'chat')!=='chat' || !directResponses(model) || (mode!=='v1'&&mode!=='v2') ||
    !key || /[\s,\x00-\x1f\x7f]/.test(key) || key==='N/A' || key==='OMNIROUTE_API_KEY' ||
    [ownerTag,sessionTag,promptCacheKey].some(tag=>tag!==undefined&&!tagPattern.test(tag))) {
    throw new Error('OmniRoute remote compaction requires a trusted direct Responses model and active credential.');
  }
  const configured=input.timeoutMs??30_000;
  const timeout=AbortSignal.timeout(Number.isSafeInteger(configured)?Math.max(1,Math.min(configured,120_000)):30_000);
  const deadline=AbortSignal.any([input.signal,timeout]);
  let dispatched=false,accepted=false;
  let reportedUsd:number|undefined;
  const cancelled=()=>new Error(dispatched
    ?'OmniRoute remote compaction was cancelled or timed out after dispatch. The request may have been billed; nothing was applied.'
    :'OmniRoute remote compaction was cancelled before dispatch.');
  const active=()=>{if(deadline.aborted||!input.current())throw cancelled();};
  const failure=()=>new Error(dispatched
    ?'OmniRoute remote compaction did not produce safe native history. The request may have been billed; nothing was applied.'
    :'OmniRoute remote compaction was refused before dispatch.');
  const sensitive=()=>new Error('OmniRoute remote compaction refused credential-bearing or unapproved history.');
  active();
  try {
    // The guard above also loads in Node; only an OMP wire operation needs Bun SDK code.
    const sdk=await import('@oh-my-pi/pi-agent-core/compaction');
    const {detectPastedSecrets}=await import('@oh-my-pi/pi-coding-agent/secrets/detect');
    const {readSseEvents,untilAborted}=await import('@oh-my-pi/pi-utils');
    active();
    const checkContent=(value:unknown,depth=0,opaque=false):void=>{
      if(depth>64)throw failure();
      if(typeof value==='string'){
        if(value.includes(key)||input.sensitive(value)||/\$\$(?:[A-Z0-9]+_)?[A-Z0-9]{4,}(?::[ULCM])?\$\$|-----BEGIN [A-Z ]*PRIVATE KEY-----|\bBearer\s+\S+/i.test(value)||
          detectPastedSecrets(value).some(match=>!opaque||match.kind!=='high-entropy'))throw sensitive();
      }else if(Array.isArray(value)){
        for(const item of value)checkContent(item,depth+1);
      }else if(row(value)){
        for(const name of Object.keys(value)){
          if(['__proto__','constructor','prototype',sealField].includes(name))throw failure();
          checkContent(name,depth+1);
          const candidate=value[name];
          const generatedId=(name==='id'||name==='item_id'||name==='call_id')&&typeof candidate==='string'&&
            /^(?:(?:[a-z]{1,8}_)?[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}|(?:resp|msg|cmp|fc|call|rs)_[\w-]{1,128})$/i.test(candidate);
          checkContent(candidate,depth+1,generatedId||name==='encrypted_content'&&(nativeItem(value)||value.type==='reasoning'));
        }
      }
    };
    let preparation=input.preparation;
    const prior=preparation.previousPreserveData;
    const priorNative=prior?.openaiRemoteCompaction;
    if(priorNative!==undefined){
      if(!row(priorNative)||priorNative.provider!==model.provider||!Array.isArray(priorNative.replacementHistory))throw failure();
      const replacementHistory=unseal(model,key,priorNative.replacementHistory,ownerTag);
      const item=replacementHistory[lastCompactionItem(replacementHistory)];
      preparation={...preparation,previousPreserveData:{...prior,openaiRemoteCompaction:{...priorNative,replacementHistory,compactionItem:item}}};
    }
    if(model.resolveHeaders){
      // Retained rows still have to pass the extension's native registration/source guard.
      // Configured/resolved headers may contain credentials; none are forwarded.
      await untilAborted(deadline,()=>model.resolveHeaders!(deadline));
      active();
    }
    const wireModel:Model<'openai-responses'>={...model,headers:undefined,resolveHeaders:undefined,
      requestModelId:undefined,preferWebsockets:false,remoteCompaction:mode==='v1'?{enabled:true,v2StreamingEnabled:false}:{v2StreamingEnabled:true}};
    if(mode==='v1'?!sdk.shouldUseOpenAiRemoteCompaction(wireModel):
      !sdk.shouldUseCompactionV2Streaming(wireModel)||sdk.shouldUseOpenAiRemoteCompaction(wireModel))throw failure();
    const endpoint=`${baseUrl}/responses${mode==='v1'?'/compact':''}`;
    const safeFetch:FetchImpl=async(request,init)=>{
      active();
      if(dispatched||request!==endpoint||init?.method!=='POST'||typeof init.body!=='string'||
        Buffer.byteLength(init.body)>MAX_BYTES)throw failure();
      const payload:unknown=JSON.parse(init.body);
      if(!row(payload)||payload.model!==model.id||!Array.isArray(payload.input))throw failure();
      const triggers=payload.input.filter(item=>row(item)&&item.type==='compaction_trigger');
      if(mode==='v1'?triggers.length!==0:
        triggers.length!==1||payload.input.at(-1)!==triggers[0]||payload.stream!==true||payload.store!==false)throw failure();
      // Pin the only prompt-cache identity allowed to leave the host. With bypass on,
      // omit it entirely rather than transmitting the host's fallback session ID.
      delete payload.prompt_cache_key;
      if(!input.bypassCache && promptCacheKey)payload.prompt_cache_key=promptCacheKey;
      checkContent(payload);
      const headers=new Headers({Authorization:`Bearer ${key}`,'Content-Type':'application/json',
        Accept:mode==='v1'?'application/json':'text/event-stream','X-OmniRoute-No-Log':'true','X-OmniRoute-No-Memory':'true'});
      if(input.bypassCache)headers.set('X-OmniRoute-No-Cache','true');
      if(sessionTag){headers.set('X-OmniRoute-Session-Id',sessionTag);headers.set('X-Session-Id',sessionTag);}
      const signal=init.signal?AbortSignal.any([deadline,init.signal]):deadline;
      active();
      dispatched=true;
      try {
        const pending=input.fetch(endpoint,{method:'POST',headers,body:JSON.stringify(payload),signal,redirect:'error',credentials:'omit'});
        const response=await untilAborted(signal,pending.then(response=>{
          if(signal.aborted)void response.body?.cancel().catch(()=>{});
          return response;
        }));
        const discard=()=>{void response.body?.cancel().catch(()=>{});};
        if(signal.aborted||!input.current()){discard();throw failure();}
        const mime=(response.headers.get('content-type')??'').split(';',1)[0]?.trim().toLowerCase();
        if(response.status!==200||response.redirected||response.url&&response.url!==endpoint||
          mime!==(mode==='v1'?'application/json':'text/event-stream')||
          Number(response.headers.get('content-length'))>MAX_BYTES||!response.body){discard();throw failure();}
        const reader=response.body.getReader();
        const decoder=new TextDecoder('utf-8',{fatal:true});
        const chunks:string[]=[];
        let size=0;
        try {
          for(;;){
            const {value,done}=await untilAborted(signal,reader.read());
            active();
            if(done)break;
            size+=value.byteLength;
            if(size>MAX_BYTES)throw failure();
            chunks.push(decoder.decode(value,{stream:true}));
          }
          chunks.push(decoder.decode());
        } catch(error){
          void reader.cancel().catch(()=>{});
          throw error;
        }finally{reader.releaseLock();}
        const text=chunks.join('');
        if(mode==='v1'){
          const body:unknown=JSON.parse(text);
          if(!row(body)||!Array.isArray(body.output)||!body.output.some(opaqueItem))throw failure();
          checkContent(body);
          reportedUsd=readReportedCost(body);
        }else{
          let items=0,completed=false;
          for await(const frame of readSseEvents(new Response(text).body!,signal)){
            if(!frame.data||frame.data==='[DONE]')continue;
            const event:unknown=JSON.parse(frame.data);
            if(!row(event))throw failure();
            const type=event.type??frame.event;
            if(type==='error'||type==='response.failed'||type==='response.incomplete')throw failure();
            if(type==='response.output_item.done'){
              // As in OMP's V2 collector, ancillary output (e.g. reasoning)
              // is not a compaction boundary and must never be replayed as one.
              if(completed || !row(event.item))throw failure();
              if(event.item.type==='compaction' && (!opaqueItem(event.item) || ++items!==1))throw failure();
            }else if(type==='response.completed'||type==='response.done'){
              if(completed||items!==1||!row(event.response)||event.response.status&&event.response.status!=='completed')throw failure();
              reportedUsd=readReportedCost(event.response);
              completed=true;
            }
            checkContent(event);
          }
          if(!completed)throw failure();
        }
        active();
        accepted=true;
        return new Response(text,{headers:{'Content-Type':mime}});
      }catch{
        // The SDK's native transports may log the upstream error body and retry
        // transient failures. Never give either native lane that untrusted error.
        throw failure();
      }
    };
    let usageMessage:AssistantMessage|undefined;
    const compaction=await untilAborted(deadline,()=>sdk.compact({...preparation,settings:{...preparation.settings,
      remoteEndpoint:undefined,remoteEnabled:true,remoteStreamingV2Enabled:mode==='v2'}},wireModel,key,undefined,deadline,{
      fetch:safeFetch,convertToLlm:input.convertToLlm,remoteSystemPrompt:input.remoteSystemPrompt,sessionId:sessionTag,
      remotePromptCacheKey:input.bypassCache?undefined:promptCacheKey,oneshotRetry:false,
      completeImpl:async()=>{throw failure();},onRemoteUsage:message=>{usageMessage=message;},
    }));
    active();
    const native=compaction.preserveData?.openaiRemoteCompaction;
    if(!accepted||!row(native)||native.provider!==model.provider||!Array.isArray(native.replacementHistory)||
      !native.replacementHistory.every(row)||(mode==='v2'&&native.version!=='v2'))throw failure();
    const items:Row[]=normalizeRetainedUserText(native.replacementHistory);
    const index=lastCompactionItem(items);
    if(!opaqueItem(items[index]))throw failure();
    checkContent(items);
    const seal=replaySeal(model,key,items,ownerTag);
    const replacementHistory=items.slice();
    replacementHistory[index]={...items[index],[sealField]:seal};
    const preserveData={...compaction.preserveData,openaiRemoteCompaction:{...native,replacementHistory}};
    return {compaction:{...compaction,preserveData},usageMessage,reportedUsd};
  }catch{
    if(deadline.aborted||!input.current())throw cancelled();
    throw failure();
  }
}
