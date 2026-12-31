import {commandWords} from './command-args.ts';
import {asRecord,COMBO_ID_PATTERN,GatewayError,isValidRunId,managementDisabledMessage,parseResilienceResetScope,parseSessionReportTimestamp,resilienceResetPath,SESSION_REPORT_SEARCH_MAX_LENGTH,type ResilienceResetScope} from './gateway.ts';
import {canConfirmRemoteMutation,type Operation,type OperationCommand,type OperationReport} from './operations.ts';
import {containsCredentialText} from './redaction.ts';

const routeResetArgs='<provider> [--connection <id>] [--model <id>]';
const idPattern=/^[A-Za-z0-9._:-]{1,128}$/;
const comboHealthRanges=['1h','24h','7d','30d'] as const;
type ComboHealthRange=typeof comboHealthRanges[number];
const comboHealthUsage='Usage: /omniroute usage combo-health [--range 1h|24h|7d|30d] [--combo <uuid>]';
const sessionReportSorts=['lastSeen','firstSeen','requests','tokens','cost','activeTime'] as const;
const sessionReportOrders=['asc','desc'] as const;
const sessionReportOutcomes=['success','error'] as const;
const sessionReportUsage='Usage: /omniroute usage session-reports [--sort lastSeen|firstSeen|requests|tokens|cost|activeTime] [--order asc|desc] [--limit 1-100] [--offset N] [--provider <id>] [--model <id>] [--outcome success|error] [--from <iso>] [--to <iso>] [--search <text>]';
const maxRows=80;
const numbers=new Intl.NumberFormat('en-US',{maximumFractionDigits:6});

function formatValue(op:Operation,value:unknown):string {
  if(value===null || value===undefined)return '—';
  if(typeof value==='boolean')return value?'yes':'no';
  if(typeof value==='number')return Number.isFinite(value)?numbers.format(value):'—';
  if(typeof value==='string'){
    if(op.hasSecret(value))return '[redacted]';
    return op.safe(value,160) || '—';
  }
  if(Array.isArray(value))return `${value.length} item${value.length===1?'':'s'}`;
  return 'object';
}

function kvRows(op:Operation,record:Record<string,unknown>,prefix=''):OperationReport['rows'] {
  const rows:OperationReport['rows']=[];
  for(const [key,value] of Object.entries(record)){
    if(rows.length>=maxRows)break;
    if(op.hasSecret(key))continue;
    const label=prefix?`${prefix}.${op.safe(key,64)}`:op.safe(key,64);
    const nested=asRecord(value);
    if(nested && !prefix){
      for(const [subKey,subValue] of Object.entries(nested)){
        if(rows.length>=maxRows)break;
        if(op.hasSecret(subKey))continue;
        rows.push({cells:[`${label}.${op.safe(subKey,64)}`,formatValue(op,subValue)]});
      }
    }else{
      rows.push({cells:[label,formatValue(op,value)]});
    }
  }
  return rows;
}

function managementError(error:unknown,feature:string):unknown {
  if(!(error instanceof GatewayError))return error;
  if(error.status===401)return new GatewayError(`omniroute ${feature} requires authentication (HTTP 401). Check your management API key.`,error.code,401);
  if(error.status===403)return new GatewayError(`omniroute ${feature} requires a management-scoped API key (HTTP 403).`,error.code,403,error.policyCode,error.serviceCode,error.retryAfterSeconds,error.reason);
  if(error.status===404)return new GatewayError(`omniroute ${feature} endpoint is not available on this gateway (HTTP 404).`,error.code,404);
  return error;
}

function checkOptIn(op:Operation):boolean {
  if(op.config.managementApi===true)return true;
  op.notify(managementDisabledMessage,'warning');
  return false;
}

function finiteNumber(value:unknown):number|undefined {
  return typeof value==='number' && Number.isFinite(value)?value:undefined;
}

function formatUsd(value:unknown):string {
  const n=finiteNumber(value);
  return n===undefined?'—':`$${numbers.format(n)}`;
}

const summaryLabelKeys=['model','provider','name','target','comboName','id'] as const;

function summarizeObjectItem(op:Operation,rec:Record<string,unknown>,fieldLimit=4):string {
  let labelKey:string|undefined,label:string|undefined;
  for(const candidate of summaryLabelKeys){
    const raw=rec[candidate];
    if(typeof raw==='string' && raw.trim() && !op.hasSecret(candidate)){
      const formatted=formatValue(op,raw);
      if(formatted!=='—'){labelKey=candidate;label=formatted;break;}
    }
  }
  const parts:string[]=[];
  for(const [k,v] of Object.entries(rec)){
    if(parts.length>=fieldLimit)break;
    if(k===labelKey || op.hasSecret(k) || v===null || v===undefined)continue;
    if(typeof v==='object'){
      const nested=summarizeRecord(op,v,3,2);
      if(nested!=='—')parts.push(`${op.safe(k,32)}=${nested}`);
    }else{
      parts.push(`${op.safe(k,32)}=${formatValue(op,v)}`);
    }
  }
  if(label)return parts.length?`${label} (${parts.join(', ')})`:label;
  return parts.length?parts.join(', '):'—';
}

function summarizeRecord(op:Operation,value:unknown,limit=5,depth=0):string {
  if(value===null || value===undefined)return '—';
  if(typeof value!=='object')return formatValue(op,value);
  if(Array.isArray(value)){
    if(!value.length)return 'none';
    const scalars=value.map(v=>typeof v==='string' || typeof v==='number' || typeof v==='boolean'?formatValue(op,v):undefined)
      .filter((v):v is string=>v!==undefined && v!=='—');
    if(scalars.length===value.length){
      const shown=scalars.slice(0,4).join(', ');
      return scalars.length>4?`${shown} (+${scalars.length-4} more)`:shown;
    }
    if(depth<3){
      const objectItems=value.map(item=>{
        const rec=asRecord(item);
        return rec?summarizeObjectItem(op,rec,3):undefined;
      }).filter((s):s is string=>!!s && s!=='—');
      if(objectItems.length){
        const maxItems=Math.min(Math.max(limit,1),3);
        const shown=objectItems.slice(0,maxItems).join('; ');
        return objectItems.length>maxItems?`${shown} (+${objectItems.length-maxItems} more)`:shown;
      }
    }
    return `${value.length} item${value.length===1?'':'s'}`;
  }
  const rec=asRecord(value);
  if(!rec)return '—';
  const parts:string[]=[];
  for(const [k,v] of Object.entries(rec)){
    if(parts.length>=limit)break;
    if(op.hasSecret(k) || v===null || v===undefined)continue;
    if(typeof v==='object'){
      const nested=summarizeRecord(op,v,3,depth+1);
      if(nested!=='—')parts.push(`${op.safe(k,32)}=${nested}`);
    }else{
      parts.push(`${op.safe(k,32)}=${formatValue(op,v)}`);
    }
  }
  return parts.length?parts.join(', '):'—';
}

function formatTimestamp(op:Operation,value:unknown):string|undefined {
  if(typeof value==='number' && Number.isFinite(value) && value>=1_000_000_000_000 && value<=9_999_999_999_999){
    return new Date(value).toISOString();
  }
  if(value===null || value===undefined)return undefined;
  const formatted=formatValue(op,value);
  return formatted==='—'?undefined:formatted;
}

function formatRunRow(op:Operation,r:Record<string,unknown>):OperationReport['rows'][number] {
  const model=formatValue(op,r.model??r.servedModel??r.served_model??r.requestedModel??r.requested_model);
  const provider=formatValue(op,r.provider??r.upstreamProvider??r.upstream_provider);
  const input=finiteNumber(r.tokensInput??r.tokens_input??r.inputTokens??r.input_tokens??r.promptTokens??r.prompt_tokens??r.tokensIn??r.tokens_in);
  const output=finiteNumber(r.tokensOutput??r.tokens_output??r.outputTokens??r.output_tokens??r.completionTokens??r.completion_tokens??r.tokensOut??r.tokens_out);
  const cacheRead=finiteNumber(r.tokensCacheRead??r.tokens_cache_read??r.cacheReadTokens??r.cache_read_tokens);
  const cacheCreation=finiteNumber(r.tokensCacheCreation??r.tokens_cache_creation??r.cacheCreationTokens??r.cache_creation_tokens);
  const reasoning=finiteNumber(r.tokensReasoning??r.tokens_reasoning??r.reasoningTokens??r.reasoning_tokens);
  const total=finiteNumber(r.totalTokens??r.total_tokens??r.tokens);
  const tokenExtras:string[]=[];
  if(cacheRead && cacheRead>0)tokenExtras.push(`cache-r ${numbers.format(cacheRead)}`);
  if(cacheCreation && cacheCreation>0)tokenExtras.push(`cache-w ${numbers.format(cacheCreation)}`);
  if(reasoning && reasoning>0)tokenExtras.push(`rsn ${numbers.format(reasoning)}`);
  const baseTokens=input!==undefined || output!==undefined
    ?`${input!==undefined?numbers.format(input):'—'} / ${output!==undefined?numbers.format(output):'—'}`
    :total!==undefined?numbers.format(total):undefined;
  const tokens=baseTokens
    ?(tokenExtras.length?`${baseTokens} (${tokenExtras.join(', ')})`:baseTokens)
    :(tokenExtras.length?tokenExtras.join(', '):'—');
  const cost=formatUsd(r.amountUsd??r.amount_usd??r.costUsd??r.cost_usd??r.cost??r.estimatedCost??r.estimated_cost);
  const statusRaw=r.status??r.httpStatus??r.http_status??r.statusCode??r.status_code??r.outcome;
  const statusStr=statusRaw!==undefined && statusRaw!==null?formatValue(op,statusRaw):undefined;
  const latency=finiteNumber(r.latencyMs??r.latency_ms??r.durationMs??r.duration_ms??r.duration);
  const latencyStr=latency!==undefined?`${numbers.format(Math.round(latency))}ms`:undefined;
  const statusParts=[statusStr,latencyStr].filter((part):part is string=>!!part && part!=='—');
  const requestIdRaw=r.requestId??r.request_id;
  const requestIdStr=requestIdRaw!==undefined && requestIdRaw!==null?formatValue(op,requestIdRaw):undefined;
  const timestampStr=formatTimestamp(op,r.timestamp??r.createdAt??r.created_at);
  const requestParts=[requestIdStr,timestampStr].filter((part):part is string=>!!part && part!=='—');
  const statusOrRequest=(statusParts.length?statusParts:requestParts).join(' · ') || '—';
  const details=kvRows(op,r).map(({cells:[k,v]})=>`${k}: ${v}`);
  return {cells:[model,provider,tokens,cost,statusOrRequest],details};
}

export async function runUsageByRun(op:Operation,args:string):Promise<void> {
  if(!checkOptIn(op))return;
  const runId=args.trim() || op.sessionTag;
  if(!runId || !isValidRunId(runId) || op.hasSecret(runId)){
    op.notify('Usage: /omniroute usage run [run-id] (defaults to the active session tag).','warning');
    return;
  }
  let payload:unknown;
  try{payload=await op.request('api/usage/by-run',{method:'GET',query:{run_id:runId}});}
  catch(error){throw managementError(error,'usage by-run');}
  if(!op.current())return;
  const root=asRecord(payload);
  if(!root)throw new GatewayError('omniroute usage by-run returned an invalid shape','invalid-shape');
  if(Array.isArray(root.rows)){
    const rows:OperationReport['rows']=root.rows.slice(0,maxRows).flatMap(item=>{
      const r=asRecord(item);
      return r?[formatRunRow(op,r)]:[];
    });
    const notes:string[]=[`Calls returned: ${root.rows.length}${root.rows.length>maxRows?` (showing first ${maxRows})`:''}.`];
    const summaryParts:string[]=[];
    for(const [key,value] of Object.entries(root)){
      if(key==='rows' || key==='runId' || key==='run_id' || op.hasSecret(key))continue;
      summaryParts.push(`${op.safe(key,40)}=${summarizeRecord(op,value,3)}`);
    }
    if(summaryParts.length)notes.push(`Summary: ${summaryParts.slice(0,6).join(' · ')}`);
    notes.push('Management-key observability read from GET /api/usage/by-run.');
    await op.report({
      title:`omniroute · usage by run · ${op.safe(runId,64)}`,
      headers:['Model','Provider','Tokens (in/out)','Cost','Request / Status'],
      rows,
      notes,
      empty:'No usage records found for this run ID.',
    });
    return;
  }
  await op.report({
    title:`omniroute · usage by run · ${op.safe(runId,64)}`,
    headers:['Metric','Value'],
    rows:kvRows(op,root),
    notes:['Management-key observability read from GET /api/usage/by-run.'],
    empty:'No usage records found for this run ID.',
  });
}

export async function runRouteExplain(op:Operation,args:string):Promise<void> {
  if(!checkOptIn(op))return;
  const id=args.trim() || op.requests[0]?.requestId;
  if(!id || !idPattern.test(id) || op.hasSecret(id)){
    op.notify('Usage: /omniroute route explain [request-id] (defaults to the latest inspected request ID).','warning');
    return;
  }
  let payload:unknown;
  try{payload=await op.request(`api/usage/route-explain/${id}`,{method:'GET'});}
  catch(error){throw managementError(error,'route explain');}
  if(!op.current())return;
  const root=asRecord(payload);
  if(!root)throw new GatewayError('omniroute route explain returned an invalid shape','invalid-shape');
  await op.report({
    title:`omniroute · route explain · ${op.safe(id,64)}`,
    headers:['Field','Value'],
    rows:kvRows(op,root),
    notes:['Management-key observability read from GET /api/usage/route-explain/{id}.'],
    empty:'No route explanation returned for this request ID.',
  });
}

async function runRouteReset(op:Operation,args:string):Promise<void> {
  if(!checkOptIn(op))return;
  if(!canConfirmRemoteMutation(op)){
    op.notify('Resetting gateway resilience state requires an idle main OMP terminal outside plan mode. No request sent.','warning');
    return;
  }
  if(!op.scopedResilienceReset){
    op.notify('Scoped reset needs OmniRoute 3.8.58 or newer, as reported by the current catalog. Older builds ignore the scope and reset every circuit breaker and model lock.','warning');
    return;
  }
  const words=commandWords(args);
  const usage=`Usage: /omniroute route reset ${routeResetArgs}`;
  if(!words?.length || words[0].startsWith('--') || containsCredentialText(args,op.hasSecret) || words.some(word=>containsCredentialText(word,op.hasSecret))){
    op.notify(usage,'warning');return;
  }
  const scope:ResilienceResetScope={provider:words[0]};
  for(let i=1;i<words.length;i+=2){
    const flag:string=words[i],value=words[i+1];
    const field=flag==='--connection'?'connectionId':flag==='--model'?'model':undefined;
    if(!field || scope[field]!==undefined || !value || value.startsWith('--')){
      op.notify(usage,'warning');return;
    }
    scope[field]=value;
  }
  const body=parseResilienceResetScope(scope);
  if(!body){op.notify(usage,'warning');return;}
  const target=`provider ${JSON.stringify(body.provider)}${body.connectionId===undefined?'':`, connection ${JSON.stringify(body.connectionId)}`}${body.model===undefined?'':`, model ${JSON.stringify(body.model)}`}`;
  const impact=body.model===undefined?'Clear circuit-breaker and model lockout state':'Clear model lockout state without changing circuit-breaker state';
  const approved=await op.confirm('Reset OmniRoute resilience state?',`${impact} on the gateway for ${target}.`,1);
  if(!approved || !op.current())return;
  let payload:unknown;
  try{payload=await op.request(resilienceResetPath,{method:'POST',body},()=>canConfirmRemoteMutation(op) && op.scopedResilienceReset===true);}
  catch(error){throw managementError(error,'resilience reset');}
  if(!op.current())return;
  const root=asRecord(payload),rows=root?kvRows(op,root):[];
  await op.report({title:'omniroute · resilience reset',headers:['Field','Value'],rows:rows.length?rows:[{cells:['Result','Completed']}]});
}

export async function runCacheHealth(op:Operation,args:string):Promise<void> {
  if(!checkOptIn(op))return;
  if(args.trim()){op.notify('Usage: /omniroute usage cache-health','warning');return;}
  let payload:unknown;
  try{payload=await op.request('api/usage/cache-health',{method:'GET'});}
  catch(error){throw managementError(error,'cache health');}
  if(!op.current())return;
  const root=asRecord(payload);
  if(!root)throw new GatewayError('omniroute cache health returned an invalid shape','invalid-shape');
  await op.report({
    title:'omniroute · cache health',
    headers:['Metric','Value'],
    rows:kvRows(op,root),
    notes:['Management-key observability read from GET /api/usage/cache-health.'],
    empty:'No cache health metrics returned.',
  });
}

function parseComboHealthArgs(op:Operation,args:string):{range:ComboHealthRange;comboId?:string}|undefined {
  if(!args.trim())return {range:'24h'};
  const words=commandWords(args);
  if(!words)return;
  let range:ComboHealthRange|undefined,comboId:string|undefined;
  for(let i=0;i<words.length;i+=2){
    const flag=words[i],val=words[i+1];
    if(!val)return;
    if(flag==='--range'){
      if(range!==undefined || !(comboHealthRanges as readonly string[]).includes(val))return;
      range=val as ComboHealthRange;
    }else if(flag==='--combo'){
      if(comboId!==undefined || !COMBO_ID_PATTERN.test(val) || op.hasSecret(val))return;
      comboId=val;
    }else return;
  }
  return {range:range??'24h',...(comboId?{comboId}:{})};
}

function isComboHealthRecord(record:Record<string,unknown>):boolean {
  return 'comboId' in record || 'comboName' in record || 'targetHealth' in record ||
    'quotaHealth' in record || 'usageSkew' in record || 'performance' in record;
}

function isObjectArray(value:unknown):value is Record<string,unknown>[] {
  return Array.isArray(value) && value.length>0 && value.every(item=>!!asRecord(item));
}

function pushObjectArrayDetails(op:Operation,details:string[],label:string,items:readonly unknown[],maxItems=16):void {
  if(!items.length){details.push(`${label}: none`);return;}
  let shown=0;
  for(let i=0;i<items.length && shown<maxItems;i++){
    const rec=asRecord(items[i]);
    if(!rec)continue;
    details.push(`${label}[${i}]: ${summarizeObjectItem(op,rec,8)}`);
    shown++;
  }
  if(items.length>maxItems)details.push(`${label}: (+${items.length-maxItems} more)`);
}

function pushStructuredDetail(op:Operation,details:string[],key:string,value:unknown):void {
  if(Array.isArray(value)){
    if(value.length===0 || isObjectArray(value)){
      pushObjectArrayDetails(op,details,key,value);
      return;
    }
    details.push(`${key}: ${summarizeRecord(op,value,8)}`);
    return;
  }
  const rec=asRecord(value);
  if(rec){
    const objectArrayEntries:[string,unknown[]][]=[];
    const flatCopy:Record<string,unknown>={};
    for(const [subKey,subVal] of Object.entries(rec)){
      if(op.hasSecret(subKey) || subVal===undefined || subVal===null)continue;
      if(Array.isArray(subVal) && (subVal.length===0 || isObjectArray(subVal))){
        objectArrayEntries.push([subKey,subVal]);
      }else{
        flatCopy[subKey]=subVal;
      }
    }
    if(Object.keys(flatCopy).length){
      details.push(`${key}: ${summarizeRecord(op,flatCopy,8)}`);
    }else if(!objectArrayEntries.length){
      details.push(`${key}: —`);
    }
    for(const [subKey,arr] of objectArrayEntries){
      pushObjectArrayDetails(op,details,`${key}.${op.safe(subKey,48)}`,arr);
    }
    return;
  }
  details.push(`${key}: ${formatValue(op,value)}`);
}

function formatComboHealthRow(op:Operation,r:Record<string,unknown>):OperationReport['rows'][number] {
  const name=formatValue(op,r.comboName??r.name??r.combo??r.comboId??r.id);
  const strategy=formatValue(op,r.strategy);
  const directStatus=r.status??r.health??r.state;
  const healthParts:string[]=[];
  if(directStatus!==undefined && directStatus!==null)healthParts.push(formatValue(op,directStatus));
  if(r.targetHealth!==undefined && r.targetHealth!==null)healthParts.push(`targets: ${summarizeRecord(op,r.targetHealth,4)}`);
  if(r.quotaHealth!==undefined && r.quotaHealth!==null)healthParts.push(`quota: ${summarizeRecord(op,r.quotaHealth,3)}`);
  if(r.usageSkew!==undefined && r.usageSkew!==null)healthParts.push(`skew: ${summarizeRecord(op,r.usageSkew,3)}`);
  const health=healthParts.filter(p=>p && p!=='—').join(' · ') || '—';
  const perf=r.performance!==undefined && r.performance!==null
    ?summarizeRecord(op,r.performance,4)
    :r.latencyMs!==undefined?`latencyMs=${formatValue(op,r.latencyMs)}`:'—';
  const details:string[]=[];
  const structuredKeys=['comboId','comboName','strategy','models','targetHealth','quotaHealth','usageSkew','performance'] as const;
  const seen=new Set<string>();
  for(const key of structuredKeys){
    if(!(key in r) || r[key]===undefined)continue;
    seen.add(key);
    pushStructuredDetail(op,details,key,r[key]);
  }
  for(const {cells:[k,v]} of kvRows(op,r)){
    const top=k.split('.')[0];
    if(seen.has(top))continue;
    details.push(`${k}: ${v}`);
  }
  return {cells:[name,strategy,health,perf],details};
}

export async function runComboHealth(op:Operation,args:string):Promise<void> {
  if(!checkOptIn(op))return;
  const parsed=parseComboHealthArgs(op,args);
  if(!parsed){op.notify(comboHealthUsage,'warning');return;}
  const query:Record<string,string>={range:parsed.range,...(parsed.comboId?{comboId:parsed.comboId}:{})};
  let payload:unknown;
  try{payload=await op.request('api/usage/combo-health',{method:'GET',query});}
  catch(error){throw managementError(error,'combo health');}
  if(!op.current())return;
  const root=asRecord(payload);
  const list=Array.isArray(payload)?payload
    :root && Array.isArray(root.combos)?root.combos
    :root && Array.isArray(root.data)?root.data
    :root && isComboHealthRecord(root)?[root]
    :undefined;
  if(!root && !list)throw new GatewayError('omniroute combo health returned an invalid shape','invalid-shape');
  const rows:OperationReport['rows']=list
    ?list.slice(0,maxRows).flatMap(item=>{
      const r=asRecord(item);
      return r?[formatComboHealthRow(op,r)]:[];
    })
    :kvRows(op,root!);
  await op.report({
    title:parsed.comboId
      ?`omniroute · combo health · ${op.safe(parsed.comboId,64)} (${parsed.range})`
      :`omniroute · combo health (${parsed.range})`,
    headers:list?['Combo','Strategy','Health','Performance']:['Metric','Value'],
    rows,
    notes:[`Management-key observability read from GET /api/usage/combo-health (range=${parsed.range}${parsed.comboId?`, comboId=${op.safe(parsed.comboId,64)}`:''}).`],
    empty:'No combo health metrics returned.',
  });
}

export async function runCacheStats(op:Operation,args:string):Promise<void> {
  if(!checkOptIn(op))return;
  const mode=args.trim().toLowerCase();
  if(mode && mode!=='clear' && mode!=='reset'){
    op.notify('Usage: /omniroute usage cache-stats [clear]','warning');
    return;
  }
  if(mode==='clear' || mode==='reset'){
    if(!canConfirmRemoteMutation(op)){
      op.notify('Clearing gateway cache stats requires an idle main OMP terminal outside plan mode. No request sent.','warning');
      return;
    }
    const approved=await op.confirm('Clear OmniRoute cache stats?',
      'Send DELETE /api/cache/stats to clear gateway cache statistics. This affects gateway-wide cache counters.',1);
    if(!approved || !op.current())return;
    let payload:unknown;
    try{payload=await op.request('api/cache/stats',{method:'DELETE'},()=>canConfirmRemoteMutation(op));}
    catch(error){throw managementError(error,'cache stats reset');}
    if(!op.current())return;
    const root=asRecord(payload);
    await op.report({
      title:'omniroute · cache stats cleared',
      headers:['Field','Value'],
      rows:root?kvRows(op,root):[{cells:['Result','Cleared']}],
      notes:['Management-key action completed via DELETE /api/cache/stats.'],
    });
    return;
  }
  let payload:unknown;
  try{payload=await op.request('api/cache/stats',{method:'GET'});}
  catch(error){throw managementError(error,'cache stats');}
  if(!op.current())return;
  const root=asRecord(payload);
  if(!root)throw new GatewayError('omniroute cache stats returned an invalid shape','invalid-shape');
  await op.report({
    title:'omniroute · cache stats',
    headers:['Metric','Value'],
    rows:kvRows(op,root),
    notes:['Management-key observability read from GET /api/cache/stats. Use /omniroute usage cache-stats clear to reset (confirmation required).'],
    empty:'No cache stats returned.',
  });
}

export async function runSearchAnalytics(op:Operation,args:string):Promise<void> {
  if(!checkOptIn(op))return;
  if(args.trim()){op.notify('Usage: /omniroute online analytics','warning');return;}
  let payload:unknown;
  try{payload=await op.request('search/analytics',{method:'GET'});}
  catch(error){throw managementError(error,'search analytics');}
  if(!op.current())return;
  const root=asRecord(payload);
  if(!root)throw new GatewayError('omniroute search analytics returned an invalid shape','invalid-shape');
  await op.report({
    title:'omniroute · search analytics',
    headers:['Metric','Value'],
    rows:kvRows(op,root),
    notes:['Management-key observability read from GET /v1/search/analytics.'],
    empty:'No search analytics returned.',
  });
}

export async function runUsageSessions(op:Operation,args:string):Promise<void> {
  if(!checkOptIn(op))return;
  const words=commandWords(args);
  if(!words){op.notify(sessionReportUsage,'warning');return;}
  const query:Record<string,string>={};
  const seen=new Set<string>();
  const flagMap:Record<string,string>={'--sort':'sort','--order':'order','--limit':'limit','--offset':'offset',
    '--provider':'provider','--model':'model','--outcome':'outcome','--from':'from','--to':'to','--search':'search'};
  let fromTime:number|undefined,toTime:number|undefined;
  for(let i=0;i<words.length;i++){
    const flag=words[i],param=flagMap[flag];
    const value=words[++i]?.trim();
    if(!param || !value || seen.has(flag)){op.notify(sessionReportUsage,'warning');return;}
    if(op.hasSecret(value) || containsCredentialText(value,candidate=>op.hasSecret(candidate))){
      op.notify('Session report filters cannot contain credentials.','warning');return;
    }
    if(flag==='--sort' && !(sessionReportSorts as readonly string[]).includes(value)){op.notify(sessionReportUsage,'warning');return;}
    if(flag==='--order' && !(sessionReportOrders as readonly string[]).includes(value)){op.notify(sessionReportUsage,'warning');return;}
    if(flag==='--outcome' && !(sessionReportOutcomes as readonly string[]).includes(value)){op.notify(sessionReportUsage,'warning');return;}
    if(flag==='--limit' && !/^(?:[1-9]\d?|100)$/.test(value)){op.notify(sessionReportUsage,'warning');return;}
    if(flag==='--offset' && (!/^(?:0|[1-9]\d*)$/.test(value) || !Number.isSafeInteger(Number(value)))){op.notify(sessionReportUsage,'warning');return;}
    if(value.length>(flag==='--search'?SESSION_REPORT_SEARCH_MAX_LENGTH:512)){op.notify(sessionReportUsage,'warning');return;}
    if(flag==='--from' || flag==='--to'){
      const time=parseSessionReportTimestamp(value);
      if(!Number.isFinite(time)){op.notify(sessionReportUsage,'warning');return;}
      if(flag==='--from')fromTime=time;
      else toTime=time;
    }
    seen.add(flag);
    query[param]=value;
  }
  if(fromTime!==undefined && toTime!==undefined && fromTime>toTime){
    op.notify('Session report --from must not be later than --to.','warning');return;
  }
  let payload:unknown;
  try{payload=await op.request('api/reports/sessions',{method:'GET',...(Object.keys(query).length?{query}:{})});}
  catch(error){throw managementError(error,'session reports');}
  if(!op.current())return;
  const root=asRecord(payload);
  if(!root)throw new GatewayError('omniroute session reports returned an invalid shape','invalid-shape');
  const sessions=Array.isArray(root.sessions)?root.sessions:undefined;
  const total=finiteNumber(root.total);
  const rows:OperationReport['rows']=[];
  if(sessions){
    for(const entry of sessions){
      if(rows.length>=maxRows)break;
      const rec=asRecord(entry);
      if(!rec)continue;
      const tokens=asRecord(rec.tokens);
      const totalTokens=finiteNumber(tokens?.total)??(finiteNumber(tokens?.input)!==undefined && finiteNumber(tokens?.output)!==undefined
        ?finiteNumber(tokens?.input)!+finiteNumber(tokens?.output)!:undefined);
      const id=formatValue(op,rec.sessionId??rec.id);
      const mainModel=formatValue(op,rec.mainModel??rec.model);
      const requests=formatValue(op,rec.requests);
      const errors=formatValue(op,rec.errors);
      const tokText=totalTokens!==undefined?numbers.format(totalTokens):'—';
      const cost=formatUsd(rec.costUsd);
      const lastSeen=formatTimestamp(op,rec.windowLastSeenAt??rec.lastSeenAt)??'—';
      rows.push({cells:[id,mainModel,requests,errors,tokText,cost,lastSeen]});
    }
    const notes=['Management-key observability read from GET /api/reports/sessions.'];
    if(total!==undefined)notes.push(`Showing ${rows.length} of ${numbers.format(total)} matching session${total===1?'':'s'}.`);
    await op.report({
      title:'omniroute · session reports',
      headers:['Session','Main model','Requests','Errors','Tokens','Cost','Last seen'],
      rows,
      notes,
      empty:'No matching sessions returned.',
    });
    return;
  }
  await op.report({
    title:'omniroute · session reports',
    headers:['Metric','Value'],
    rows:kvRows(op,root),
    notes:['Management-key observability read from GET /api/reports/sessions.'],
    empty:'No matching sessions returned.',
  });
}

export const managementCommands:OperationCommand[]=[
  {name:'usage run',description:'Inspect per-run gateway usage attribution [run-id] (opt-in management API)',run:runUsageByRun},
  {name:'route explain',description:'Inspect gateway route explanation [request-id] (opt-in management API)',run:runRouteExplain},
  {name:'route reset',description:`Reset gateway resilience state ${routeResetArgs} (opt-in management API)`,run:runRouteReset},
  {name:'usage cache-health',description:'Inspect gateway cache health metrics (opt-in management API)',noArguments:true,run:runCacheHealth},
  {name:'usage combo-health',description:'Inspect gateway combo health metrics [--range 1h|24h|7d|30d] [--combo <id>] (opt-in management API)',
    complete:prefix=>{
      const trimmed=prefix.trimStart();
      if(/(?:^|\s)--range\s+\S*$/.test(trimmed)){
        const last=trimmed.split(/\s+/).at(-1)??'';
        const head=trimmed.slice(0,trimmed.length-last.length);
        return comboHealthRanges.filter(r=>r.startsWith(last)).map(r=>head+r);
      }
      const flags=['--range','--combo'].filter(f=>!trimmed.includes(f));
      const parts=trimmed.split(/\s+/);
      const partial=trimmed.endsWith(' ') || !trimmed?'':parts.pop()!;
      const head=trimmed.slice(0,trimmed.length-partial.length);
      return flags.filter(f=>f.startsWith(partial)).map(f=>head+f);
    },run:runComboHealth},
  {name:'usage session-reports',description:'Inspect gateway coding-agent session reports [--sort …] [--limit N] [--provider <id>] (opt-in management API)',
    complete:prefix=>{
      const trimmed=prefix.trimStart();
      const match=/(?:^|\s)--(sort|order|outcome)\s+(\S*)$/.exec(trimmed);
      if(match){
        const choices=match[1]==='sort'?sessionReportSorts:match[1]==='order'?sessionReportOrders:sessionReportOutcomes;
        const last=match[2]??'';
        const head=trimmed.slice(0,trimmed.length-last.length);
        return choices.filter(v=>v.startsWith(last)).map(v=>head+v);
      }
      const flags=['--sort','--order','--limit','--offset','--provider','--model','--outcome','--from','--to','--search'].filter(f=>!trimmed.includes(f));
      const parts=trimmed.split(/\s+/);
      const partial=trimmed.endsWith(' ') || !trimmed?'':parts.pop()!;
      const head=trimmed.slice(0,trimmed.length-partial.length);
      return flags.filter(f=>f.startsWith(partial)).map(f=>head+f);
    },run:runUsageSessions},
  {name:'usage cache-stats',description:'Inspect or clear gateway cache statistics [clear] (opt-in management API)',
    complete:prefix=>'clear'.startsWith(prefix.trimStart())?['clear']:[],run:runCacheStats},
  {name:'online analytics',description:'Inspect gateway search analytics (opt-in management API)',noArguments:true,run:runSearchAnalytics},
];
