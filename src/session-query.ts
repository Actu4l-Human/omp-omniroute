import type {Config} from './catalog.ts';
import {fetchSessionDetail,fetchSessions,sessionIdPattern,sessionName,type TranscriptQuery} from './sessions.ts';
import type {SpendTotals} from './spend.ts';
import {sessionTag} from './telemetry.ts';

export const SESSION_SORTS=['lastSeen','firstSeen','requests','tokens','cost'] as const;
const SESSION_USAGE=`Usage: /omniroute usage sessions [id | current] [--limit 1..100] [--offset n] [--sort ${SESSION_SORTS.join('|')}] [--order asc|desc] [--project name] [--client name] [--from ISO] [--to ISO]`;
export const MESSAGES_USAGE='Usage: /omniroute usage sessions messages <session-id|current> [--limit 1-100] [--cursor n] [--order asc|desc]';
const SPEND_USAGE='Usage: /omniroute usage spend session | project [name]';
const MAX_PAGES=10;
const unsafe=/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u;

export interface MessageArgs {target:string;query:TranscriptQuery;}

export function parseMessageArgs(args:string):MessageArgs {
  if(args.length>512||unsafe.test(args))throw new Error(MESSAGES_USAGE);
  const tokens=args.trim().split(/\s+/),target=tokens[0];
  if(!sessionIdPattern.test(target)||target==='.'||target==='..')throw new Error(MESSAGES_USAGE);
  const query:TranscriptQuery={};
  for(let i=1;i<tokens.length;i++){
    const token=tokens[i],equals=token.indexOf('=');
    const flag=equals<0?token:token.slice(0,equals);
    const value=equals<0?tokens[++i]:token.slice(equals+1);
    if(flag==='--order'&&query.order===undefined&&(value==='asc'||value==='desc'))query.order=value;
    else if(flag==='--limit'||flag==='--cursor'){
      const field=flag==='--limit'?'limit':'cursor',n=Number(value);
      if(query[field]!==undefined||value===undefined||!/^\d+$/.test(value)||!Number.isSafeInteger(n)||n<1||(field==='limit'&&n>100))throw new Error(MESSAGES_USAGE);
      query[field]=n;
    }else throw new Error(MESSAGES_USAGE);
  }
  return {target,query};
}

function currentTag(sessionId:string|undefined):string {
  if(!sessionId?.trim())throw new Error('The current OMP session ID is unavailable.');
  return sessionTag(sessionId);
}

/** Use UTC for date-only input. Times must carry an explicit zone; reject normalized impossible dates. */
function iso(value:string):string {
  if(!/^\d{4}-\d\d-\d\d(?:T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d))?$/.test(value))throw new Error(SESSION_USAGE);
  const day=value.slice(0,10),date=new Date(value);
  if(!Number.isFinite(date.getTime())||new Date(day).toISOString().slice(0,10)!==day)throw new Error(SESSION_USAGE);
  return date.toISOString();
}

export async function querySessions(config:Config,key:string,args:string,sessionId:string|undefined,fetchImpl:typeof fetch=fetch,envKey?:string) {
  if(args.length>2048||unsafe.test(args))throw new Error(SESSION_USAGE);
  const input=args.trim();
  if(!input)return fetchSessions(config,key,fetchImpl,undefined,undefined,undefined,envKey);
  const current=input==='current'||input.startsWith('current ');
  if(!current&&!input.startsWith('-'))return fetchSessionDetail(config,key,input,fetchImpl,undefined,envKey);
  const query=new URLSearchParams();
  if(current)query.set('clientSessionId',currentTag(sessionId));
  const options=current?input.slice(7).trimStart():input;
  const option=/--([A-Za-z]+)(?: +|=)(?:"([^"]+)"|'([^']+)'|([^ "']+))(?: +|$)/y;
  while(option.lastIndex<options.length){
    const match=option.exec(options);
    if(!match)throw new Error(SESSION_USAGE);
    const name=match[1],value=match[2]??match[3]??match[4];
    if(query.has(name))throw new Error(SESSION_USAGE);
    switch(name){
      case 'limit':case 'offset':
        if(!/^\d+$/.test(value)||!Number.isSafeInteger(Number(value))||(name==='limit'&&(Number(value)<1||Number(value)>100)))throw new Error(SESSION_USAGE);
        break;
      case 'sort':if(!(SESSION_SORTS as readonly string[]).includes(value))throw new Error(SESSION_USAGE);break;
      case 'order':if(value!=='asc'&&value!=='desc')throw new Error(SESSION_USAGE);break;
      case 'client':case 'project':if(!sessionName(value,name==='client'?40:120))throw new Error(SESSION_USAGE);break;
      case 'from':case 'to':query.set(name,iso(value));continue;
      default:throw new Error(SESSION_USAGE);
    }
    query.set(name,value);
  }
  const from=query.get('from'),to=query.get('to');
  if(from&&to&&from>to)throw new Error(SESSION_USAGE);
  return fetchSessions(config,key,fetchImpl,undefined,query.toString(),undefined,envKey);
}

type SessionTotals=Omit<SpendTotals,'listPriceUsd'>&{
  errorCount?:number;unpricedCount?:number;cacheRead?:number;cacheCreation?:number;uncachedInput?:number;reasoning?:number;
};

export async function scopedSpend(config:Config,key:string,args:string,sessionId:string|undefined,fetchImpl:typeof fetch=fetch,envKey?:string) {
  if(args.length>256||unsafe.test(args))throw new Error(SPEND_USAGE);
  const input=args.trim();
  if(input!=='session'&&input!=='project'&&!input.startsWith('project '))throw new Error(SPEND_USAGE);
  const scope=input==='session'?'session':'project';
  let projectName:string|undefined;
  if(input.startsWith('project ')){
    const value=input.slice(8).trim();
    const quoted=/^(?:"([^"]+)"|'([^']+)')$/.exec(value);
    if(!quoted&&(/^["']|["']$/.test(value)))throw new Error(SPEND_USAGE);
    projectName=sessionName(quoted?.[1]??quoted?.[2]??value);
    if(!projectName)throw new Error(SPEND_USAGE);
  }
  const deadline=new AbortController();
  const budget={deadline:deadline.signal,expiresAt:performance.now()+config.timeoutMs,remainingBytes:5*1024*1024};
  const timer=setTimeout(()=>deadline.abort(),config.timeoutMs);
  try {
    if(scope==='project'&&!projectName){
      const query=new URLSearchParams({clientSessionId:currentTag(sessionId),limit:'1'});
      const current=await fetchSessions(config,key,fetchImpl,undefined,query.toString(),budget,envKey,'filter');
      projectName=current.sessions[0]?.projectName;
      if(!projectName||current.incomplete||current.sessions.length!==1||current.total!==1||(current.offset??0)!==0)
        throw new Error('Cannot resolve a unique project for the current session. Use /omniroute usage spend project <name>.');
    }
    const query=new URLSearchParams({limit:'100',sort:'firstSeen',order:'asc'});
    if(projectName)query.set('project',projectName);
    else query.set('clientSessionId',currentTag(sessionId));
    const seen=new Set<string>();
    const summary:SessionTotals={};
    let offset=0,total:number|undefined,partial=false,missing=false;
    function add(field:keyof SessionTotals,value:number|undefined):void {
      if(value===undefined){missing=true;return;}
      const sum=(summary[field]??0)+value;
      if(!Number.isFinite(sum)||(field!=='costUsd'&&!Number.isSafeInteger(sum)))throw new Error('OmniRoute session totals exceed supported limits.');
      summary[field]=sum;
    }
    for(let page=0;page<MAX_PAGES;page++){
      query.set('offset',String(offset));
      const report=await fetchSessions(config,key,fetchImpl,undefined,query.toString(),budget,envKey);
      if(report.offset!==undefined&&report.offset!==offset){partial=true;break;}
      if(report.incomplete||report.total===undefined||(total!==undefined&&total!==report.total))partial=true;
      total=report.total;
      const before=seen.size;
      for(const row of report.sessions){
        if(seen.has(row.id)){partial=true;continue;}
        seen.add(row.id);
        add('requests',row.requestCount);add('errorCount',row.errorCount);
        add('costUsd',row.costUsd);add('unpricedCount',row.unpricedCount);
        // Cache reads and writes are already in input, reasoning in output.
        const tokens=row.tokens;
        add('promptTokens',tokens?.input);add('completionTokens',tokens?.output);add('totalTokens',tokens?.total);
        add('cacheRead',tokens?.cacheRead);add('cacheCreation',tokens?.cacheCreation);
        add('uncachedInput',tokens?.uncachedInput);add('reasoning',tokens?.reasoning);
      }
      offset+=report.sessions.length;
      if(seen.size===before||report.incomplete||(total!==undefined?offset>=total:report.sessions.length<(report.limit??100)))break;
    }
    if(!seen.size)throw new Error(`No attributed sessions found for this ${scope}. Spend is unavailable.`);
    const notes=['Gateway session aggregates at request-time prices, not key-wide billed or list-price totals.'];
    if(scope==='session')notes.push('Coverage is limited to requests tagged for this session, not the full transcript. Untagged requests, including those made with interception off, are excluded.');
    const incompletePages=partial||seen.size!==total;
    if(incompletePages)notes.push('Incomplete session coverage: pagination was limited, inconsistent or missing. Only distinct returned sessions are included.');
    if(missing)notes.push('Some session counters were unavailable. Only reported values are summed; missing fields do not mean zero.');
    if(summary.unpricedCount)notes.push('Unpriced requests are present; the cost is partial.');
    return {scope,projectName,sessionCount:seen.size,summary,incomplete:incompletePages||missing||!!summary.unpricedCount,notes};
  }finally{clearTimeout(timer);}
}
