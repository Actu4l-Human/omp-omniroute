import type {Config} from './catalog.ts';
import {nonnegative} from './cost.ts';
import {getGatewayJson,GatewayError,asRecord,safeLabel} from './gateway.ts';
import {containsCredential,redactCredentials,stripTerminalText} from './redaction.ts';

/** OmniRoute GET /v1/me/sessions (key-scoped, requires the self:usage scope). */
interface SessionTokens {input?:number;output?:number;cacheRead?:number;cacheCreation?:number;uncachedInput?:number;reasoning?:number;}
export interface AgentSessionSummary {
  id:string; client?:string; projectName?:string; lastModel?:string;
  firstSeenAt?:string; lastSeenAt?:string; requestCount?:number; errorCount?:number;
  tokens?:SessionTokens&{total?:number}; costUsd?:number; unpricedCount?:number;
}
export interface AgentSessionsReport {total?:number;limit?:number;offset?:number;sessions:AgentSessionSummary[];incomplete?:boolean;}
export interface AgentSessionRequest {
  timestamp?:string; provider?:string; model?:string; status?:number|string; success?:boolean;
  tokens?:SessionTokens; latencyMs?:number; ttftMs?:number;
}
export interface AgentSessionDetail {session:AgentSessionSummary; recentRequests:AgentSessionRequest[];}
export type SessionRead={offset:number;limit:number}|{id:string};
export interface TranscriptTurn {
  id:number;at?:string;provider?:string;model?:string;ok:boolean;tools:string[];truncated:boolean;user?:string;assistant?:string;
}
export interface TranscriptPage {capturing:boolean;turns:TranscriptTurn[];nextCursor?:number;omitted:number;}
export interface TranscriptQuery {limit?:number;cursor?:number;order?:'asc'|'desc';}
export const TRANSCRIPT_FIELD_CHARS=4000,TRANSCRIPT_PAGE_BYTES=256*1024;
const count=(v:unknown)=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0?v:undefined;
export const sessionIdPattern=/^[\w.:-]{1,256}$/;
const sessionTagPattern=/^omp-[a-f0-9]{32}$/;
const invalidShape=()=>new Error('OmniRoute sessions response has an invalid shape');
type Secrets=readonly (string|undefined)[];
type ProjectUse='display'|'filter';

/** Never truncate or normalize a name that may later be used as an exact-match filter. */
export function sessionName(value:unknown,max=120):string|undefined {
  if(typeof value!=='string'||!value||value.length>max||value!==value.trim()||value==='.'||value==='..'
    || /[\/\\\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]|(?:^|\s)--/u.test(value))return undefined;
  return value;
}
function reportName(value:unknown,max:number,secrets:Secrets,use:ProjectUse='display'):string|undefined {
  const name=sessionName(value,max);
  if(!name)return undefined;
  // A display replacement is never a valid substitute for an exact project filter.
  if(use==='filter')return containsCredential(name,secrets)?undefined:name;
  return redactCredentials(name,secrets);
}
export function reportLabel(value:unknown,max=120,secrets:Secrets=[]):string|undefined {
  if(typeof value!=='string')return undefined;
  const name=safeLabel(redactCredentials(value,secrets),'').slice(0,max);
  return name&&!/(?:^|\s)(?:\/|[A-Za-z]:\/|~\/|\.\.?\/)|\\/.test(name)?name:undefined;
}
function counter(value:unknown):number|undefined {
  if(value===null||value===undefined)return undefined;
  const result=count(value);
  if(result===undefined)throw invalidShape();
  return result;
}
function tokenCounts(t:Record<string,unknown>):SessionTokens {
  return {input:counter(t.input),output:counter(t.output),cacheRead:counter(t.cacheRead),cacheCreation:counter(t.cacheCreation),
    uncachedInput:counter(t.uncachedInput),reasoning:counter(t.reasoning)};
}

function sessionEnvelope(payload:unknown) {
  const root=asRecord(payload);
  if(root?.allowed===false||root?.error)throw new Error('OmniRoute sessions request was refused or failed; check the key and self:usage scope');
  return root;
}

export function mapSessions(payload:unknown,filters?:URLSearchParams,secrets:Secrets=[],projectUse:ProjectUse='display'):AgentSessionsReport {
  const root=sessionEnvelope(payload);
  if(!root || !Array.isArray(root.sessions) || root.sessions.length>100)throw invalidShape();
  const total=count(root.total),limit=count(root.limit),offset=count(root.offset);
  if(total!==root.total || limit!==root.limit || offset!==root.offset || (limit!==undefined&&(limit<1||limit>100)))throw invalidShape();
  const tag=filters?.get('clientSessionId'),project=filters?.get('project'),client=filters?.get('client');
  const from=filters?.get('from'),to=filters?.get('to');
  const start=from?Date.parse(from):-Infinity,end=to?Date.parse(to):Infinity;
  const sessions:AgentSessionSummary[]=[];
  for(const candidate of root.sessions) {
    const s=asRecord(candidate);
    if(!s || typeof s.id!=='string' || !sessionIdPattern.test(s.id) || s.id==='.' || s.id==='..' || containsCredential(s.id,secrets))continue;
    // Older servers silently ignore unknown parameters. Check raw values before the display projection.
    const seen=from||to?Date.parse(typeof s.lastSeenAt==='string'?s.lastSeenAt:''):undefined;
    if((tag&&s.clientSessionId!==tag)||(project&&s.projectName!==project)||(client&&s.client!==client)
      || (seen!==undefined&&!(seen>=start&&seen<=end)))
      throw new Error('OmniRoute session results do not match the requested filters. Check gateway support for session filters.');
    const t=asRecord(s.tokens),costUsd=nonnegative(s.costUsd);
    if((s.tokens!=null&&!t)||(s.costUsd!=null&&costUsd===undefined))throw invalidShape();
    sessions.push({
      id:s.id,client:reportName(s.client,40,secrets),projectName:reportName(s.projectName,120,secrets,projectUse),lastModel:reportLabel(s.lastModel,120,secrets),
      firstSeenAt:reportLabel(s.firstSeenAt,40,secrets),lastSeenAt:reportLabel(s.lastSeenAt,40,secrets),
      requestCount:counter(s.requestCount),errorCount:counter(s.errorCount),
      ...(t?{tokens:{...tokenCounts(t),total:counter(t.total)}}:{}),
      costUsd,unpricedCount:counter(s.unpricedCount),
    });
  }
  if(root.sessions.length&&!sessions.length)throw invalidShape();
  return {total,limit,offset,sessions,...(sessions.length!==root.sessions.length?{incomplete:true}:{})};
}

type SessionBudget=Parameters<typeof getGatewayJson>[7];
async function sessionPayload(config:Config,key:string|undefined,fetchImpl:typeof fetch,signal:AbortSignal|undefined,suffix:string,query?:string,budget?:SessionBudget,endpoint:'sessions'|'sessionMessages'='sessions'):Promise<unknown> {
  try {return (await getGatewayJson(config,endpoint,key,fetchImpl,signal,suffix,query,budget)).payload;}
  catch(error){
    if(error instanceof GatewayError && error.status===403)throw new Error('OmniRoute sessions require the self:usage key scope (HTTP 403); ask your gateway administrator to enable it if desired');
    if(error instanceof GatewayError && error.status===401)throw new Error('OmniRoute sessions authentication failed (HTTP 401); check your API key');
    if(error instanceof GatewayError && error.status===404)throw new Error(
      endpoint==='sessionMessages'?'OmniRoute session not found for this API key, or the gateway does not offer session transcripts (HTTP 404)':
      suffix?'OmniRoute session not found for this API key (HTTP 404)':'OmniRoute sessions endpoint not found (HTTP 404); it requires OmniRoute 3.8.54 or later');
    throw error;
  }
}
export async function fetchSessions(config:Config,key:string|undefined,fetchImpl:typeof fetch=fetch,signal?:AbortSignal,query='?limit=20&sort=lastSeen&order=desc',budget?:SessionBudget,envKey?:string,projectUse:ProjectUse='display'):Promise<AgentSessionsReport> {
  const filters=new URLSearchParams(query),secrets=[key,envKey];
  for(const [name,value] of filters){
    if((name==='project'||name==='client')&&containsCredential(value,secrets))throw new Error('Invalid OmniRoute session filter');
  }
  return mapSessions(await sessionPayload(config,key,fetchImpl,signal,'',query,budget),filters,secrets,projectUse);
}
export async function fetchSessionDetail(config:Config,key:string|undefined,id:string,fetchImpl:typeof fetch=fetch,
  signal?:AbortSignal,envKey?:string,clientTag?:string):Promise<AgentSessionDetail> {
  const secrets=[key,envKey];
  if(!sessionIdPattern.test(id)||containsCredential(id,secrets))throw new Error('Invalid session id');
  const root=sessionEnvelope(await sessionPayload(config,key,fetchImpl,signal,'/'+encodeURIComponent(id)));
  const raw=asRecord(root?.session);
  if(!root || raw?.id!==id || (root.recentRequests!==undefined&&!Array.isArray(root.recentRequests)))
    throw new Error('OmniRoute session detail response has an invalid shape');
  // The detail endpoint is key-scoped, not client-tag-scoped. Verify Current locally.
  if(clientTag!==undefined&&raw.clientSessionId!==clientTag)
    throw new Error('OmniRoute session detail does not match the requested filters');
  const mapped=mapSessions({sessions:[raw]},undefined,secrets);
  return {session:mapped.sessions[0],recentRequests:mapRecentRequests(root.recentRequests,secrets)};
}

/** Project a private viewer page; no raw rows or account identifiers leave this mapper. */
export function mapTranscript(payload:unknown,id:string,query:TranscriptQuery,secrets:Secrets):TranscriptPage {
  const root=sessionEnvelope(payload);
  if(!root || root.sessionId!==id || typeof root.capturing!=='boolean' || !Array.isArray(root.messages) || root.messages.length>(query.limit??50))
    throw invalidShape();
  const ascending=query.order!=='desc',turns:TranscriptTurn[]=[];
  let previous=query.cursor,bytes=0,clipped=false;
  const text=(v:string|null)=>v===null?undefined:
    redactCredentials(stripTerminalText(v.slice(0,TRANSCRIPT_FIELD_CHARS)),secrets).replace(/^\n+|\s+$/g,'')||undefined;
  for(const candidate of root.messages){
    const row=asRecord(candidate),turnId=count(row?.id);
    if(!row || turnId===undefined || turnId<1 || (previous!==undefined&&(ascending?turnId<=previous:turnId>=previous)) ||
      (row.sessionId!==undefined&&row.sessionId!==id) || (row.user!==null&&typeof row.user!=='string') ||
      (row.assistant!==null&&typeof row.assistant!=='string') || !Array.isArray(row.tools))throw invalidShape();
    previous=turnId;
    // Validate the remaining cursor chain even when no more text fits on screen.
    if(clipped)continue;
    const user=text(row.user),assistant=text(row.assistant);
    bytes+=Buffer.byteLength(user??'')+Buffer.byteLength(assistant??'');
    if(bytes>TRANSCRIPT_PAGE_BYTES){clipped=true;continue;}
    const tools:string[]=[];
    for(let i=0;i<Math.min(row.tools.length,20);i++){
      const label=reportLabel(row.tools[i],60,secrets);
      if(label)tools.push(label);
    }
    turns.push({id:turnId,at:reportLabel(row.timestamp,40,secrets),provider:reportLabel(row.provider,120,secrets),
      model:reportLabel(row.model,120,secrets),ok:row.success===true,tools,truncated:row.truncated===true,user,assistant});
  }
  let nextCursor:number|undefined;
  if(root.nextCursor!==null&&root.nextCursor!==undefined){
    nextCursor=count(root.nextCursor);
    if(nextCursor===undefined || !root.messages.length || nextCursor!==previous)throw invalidShape();
  }
  const omitted=root.messages.length-turns.length;
  if(omitted)nextCursor=turns.at(-1)?.id;
  return {capturing:root.capturing,turns,nextCursor,omitted};
}

export async function fetchSessionMessages(config:Config,key:string,id:string,query:TranscriptQuery,fetchImpl:typeof fetch=fetch,
  signal?:AbortSignal,envKey?:string):Promise<TranscriptPage> {
  const secrets=[key,envKey];
  if(!sessionIdPattern.test(id)||id==='.'||id==='..'||containsCredential(id,secrets))throw new Error('Invalid session id');
  const {limit,cursor,order}=query,params=new URLSearchParams();
  if(limit!==undefined)params.set('limit',String(limit));
  if(cursor!==undefined)params.set('cursor',String(cursor));
  if(order!==undefined)params.set('order',order);
  const payload=await sessionPayload(config,key,fetchImpl,signal,'/'+encodeURIComponent(id),params.toString(),undefined,'sessionMessages');
  return mapTranscript(payload,id,query,secrets);
}

/** Advance only from a complete, nonempty page whose rows and metadata agree. */
export function sessionPage(report:AgentSessionsReport,step:-1|1):{offset:number;limit:number}|undefined {
  const {sessions,incomplete}=report;
  const offset=count(report.offset),limit=count(report.limit),total=count(report.total);
  if(incomplete||!sessions.length||offset===undefined||limit===undefined||limit<1||limit>100||total===undefined||offset>=total)return;
  const end=offset+limit,next=offset+step*limit;
  if(!Number.isSafeInteger(end)||sessions.length!==Math.min(limit,total-offset)
    ||next<0||next>=total||!Number.isSafeInteger(next+limit))return;
  const ids=new Set<string>();
  for(const row of sessions){
    if(ids.has(row.id))return;
    ids.add(row.id);
  }
  return {offset:next,limit};
}

/** One explicitly requested page or detail; never retry or broaden a failed scope. */
export async function browseSessions(config:Config,key:string,read:SessionRead,fetchImpl:typeof fetch,signal:AbortSignal,envKey?:string,clientTag?:string):Promise<AgentSessionsReport|AgentSessionDetail> {
  const secrets=[key,envKey];
  if(clientTag!==undefined&&(!sessionTagPattern.test(clientTag)||containsCredential(clientTag,secrets)))
    throw new Error('Invalid OmniRoute session filter');
  if('id' in read)return fetchSessionDetail(config,key,read.id,fetchImpl,signal,envKey,clientTag);
  const {offset,limit}=read;
  if(count(offset)===undefined||count(limit)===undefined||limit<1||limit>100||!Number.isSafeInteger(offset+limit))
    throw new Error('Invalid OmniRoute session page');
  const query=new URLSearchParams({limit:String(limit),sort:'lastSeen',order:'desc',offset:String(offset)});
  if(clientTag!==undefined)query.set('clientSessionId',clientTag);
  const report=await fetchSessions(config,key,fetchImpl,signal,query.toString(),undefined,envKey);
  if(clientTag!==undefined&&report.incomplete)
    throw new Error('OmniRoute session results could not be verified against the requested filters');
  if(report.offset!==offset||report.limit!==limit)
    throw new Error('OmniRoute session response does not match the requested page');
  return report;
}
/** Bounded projection of the gateway's recent-request rows; connection IDs and request bodies stay private. */
function mapRecentRequests(rows:unknown,secrets:Secrets):AgentSessionRequest[] {
  if(!Array.isArray(rows))return [];
  const out:AgentSessionRequest[]=[];
  for(const candidate of rows){
    if(out.length===50)break;
    const r=asRecord(candidate);if(!r)continue;
    const t=asRecord(r.tokens);
    out.push({
      timestamp:reportLabel(r.timestamp,40,secrets),provider:reportLabel(r.provider,120,secrets),model:reportLabel(r.model,120,secrets),
      status:typeof r.status==='string'&&/^[\w.-]{1,32}$/.test(r.status)&&!containsCredential(r.status,secrets)?r.status:count(r.status),
      success:typeof r.success==='boolean'?r.success:undefined,
      ...(t?{tokens:tokenCounts(t)}:{}),latencyMs:nonnegative(r.latencyMs),ttftMs:nonnegative(r.ttftMs),
    });
  }
  return out;
}
