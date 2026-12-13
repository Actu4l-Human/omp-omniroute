import {isModelId,usesChatAdapter,type Config} from './catalog.ts';
import {getCatalogPages} from './catalog-pages.ts';
import {nonnegative} from './cost.ts';
import {getGatewayJson,GatewayError,asRecord,gatewayUrl} from './gateway.ts';
import {loadOverrides,auditOverrides,type ModelOverrides,type OverrideDiagnostics} from './overrides.ts';
import {redactCredentials,validCredential} from './redaction.ts';
import {mapSessions} from './sessions.ts';
import {mapSpend} from './spend.ts';
import {redactText} from './telemetry.ts';
import {SELF_STATUS_SKIPPED} from './usage.ts';

export interface DoctorCheck {id:string;status:'ok'|'warning'|'error'|'unavailable';message?:string}
type ReportCheck=DoctorCheck & {message:string};
export interface DoctorReport {checks:ReportCheck[];version?:string;modelCount?:number;overrides?:OverrideDiagnostics;health?:{total:number;states:Record<string,number>;coverage:{catalog:number;matched:number;unobserved:number;healthOnly:number}}}

const healthStates:Record<string,true>={ok:true,cooling:true,disabled:true,unavailable:true,unknown:true,blocked:true};
function healthState(value:unknown):string|undefined {
 if(typeof value!=='string' || !value.trim())return;
 return Object.hasOwn(healthStates,value)?value:'unknown';
}
interface ModelHealth {
 id:string;state:string;retry_after?:number;none_honored?:boolean|null;
 none_sample_size?:number;none_window_hours?:number;observed_at?:string;
}

export async function fetchModelHealth(config:Config,key:string,id:string,fetchImpl:typeof fetch=fetch):Promise<ModelHealth|undefined>{
 if(!isModelId(id) || id.includes(key))return;
 try{
  const root=asRecord((await getGatewayJson(config,'health',key,fetchImpl)).payload);
  if(!Array.isArray(root?.data) || root.error || root.allowed===false)return;
  for(const candidate of root.data){
   const row=asRecord(candidate);
   if(row?.id!==id)continue;
   const state=healthState(row.state);
   if(!state)continue;
   const health:ModelHealth={id,state};
   for(const field of ['retry_after','none_sample_size','none_window_hours'] as const){
    const value=row[field];
    if(typeof value==='number' && Number.isSafeInteger(value) && value>=0)health[field]=value;
   }
   if(typeof row.none_honored==='boolean' || row.none_honored===null)health.none_honored=row.none_honored;
   const observed=row.observed_at;
   if(typeof observed==='string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.test(observed) && Number.isFinite(Date.parse(observed)))health.observed_at=observed;
   return health;
  }
 }catch(error){if(!(error instanceof GatewayError))throw error;}
}

function summarizeHealth(rows:unknown,catalogIds:Set<string>,report:DoctorReport):ReportCheck {
 if(!Array.isArray(rows))throw new GatewayError('Invalid health response','invalid-shape');
 const states:Record<string,number>={},healthIds=new Set<string>();
 for(const candidate of rows){
  const row=asRecord(candidate);
  const state=healthState(row?.state);
  if(!row || !isModelId(row.id) || !state)throw new GatewayError('Invalid health observation','invalid-shape');
  healthIds.add(row.id);
  states[state]=(states[state]??0)+1;
 }
 let matched=0;for(const id of healthIds)if(catalogIds.has(id))matched++;
 const coverage={catalog:catalogIds.size,matched,unobserved:catalogIds.size-matched,healthOnly:healthIds.size-matched};
 report.health={total:rows.length,states,coverage};
 return {id:'health',status:healthIds.size===0 || Object.keys(states).some(s=>s!=='ok')?'warning':'ok',message:`${healthIds.size===0?'No health observations received.':'Read-only model health received.'} Coverage (unique exact IDs): ${matched}/${coverage.catalog} catalog IDs matched, ${coverage.unobserved} unobserved, ${coverage.healthOnly} health-only. Unobserved catalog IDs are not evidence of unhealthy models. "ok" means no pause observed by this instance, not guaranteed upstream availability; connection-level pauses may be absent.`};
}

// Accept partial gateway reports, but not an empty object or a malformed counter.
function hasMeasurements(value:unknown,fields:readonly string[],found=false):boolean {
 const row=asRecord(value);
 if(!row)return false;
 for(const field of fields){
  const amount=row[field];
  if(amount===undefined || (amount===null && (field==='limitUsd' || field.endsWith('LimitUsd'))))continue;
  if(nonnegative(amount)===undefined || (!field.endsWith('Usd') && !Number.isSafeInteger(amount)))return false;
  found=true;
 }
 return found;
}

function isLimit(entry:unknown):boolean {
 const row=asRecord(entry);
 if(typeof row?.id!=='string' || !row.id.trim() || nonnegative(row.used)===undefined || nonnegative(row.limit)===undefined)return false;
 if(row.metric==='usd')return true;
 if((row.metric!=='tokens' && row.metric!=='requests') || !Number.isSafeInteger(row.limit))return false;
 if(Number.isInteger(row.used))return Number.isSafeInteger(row.used);
 // Sliding RPM and TPM include a weighted share of the previous minute.
 return row.source==='key_quota' && row.window==='minute' && row.id===(row.metric==='tokens'?'key_quota:tpm':'key_quota:rpm');
}

function isSelfStatus(root:Record<string,unknown>):boolean {
 if(root.limits!==undefined && (!Array.isArray(root.limits) || !root.limits.every(isLimit)))return false;
 if(root.usage===undefined)return Array.isArray(root.limits) && root.limits.length>0;
 const usage=asRecord(root.usage);
 if(!usage)return false;
 if(usage.cost!==undefined && !hasMeasurements(usage.cost,['usedUsd','limitUsd','listPriceUsd','unpricedRequests']))return false;
 if(usage.tokens!==undefined && !hasMeasurements(usage.tokens,['inputTokens','outputTokens','cacheReadTokens','cacheCreationTokens','reasoningTokens','totalTokens']))return false;
 for(const window of [usage.daily,usage.weekly]){
  if(window===undefined)continue;
  const tokens=asRecord(window)?.tokens;
  if(tokens!==undefined && !hasMeasurements(tokens,['input','output','cacheRead','cacheCreation','reasoning','total']))return false;
  if(!hasMeasurements(window,['costUsd','listPriceUsd','requests','unpricedRequests'],tokens!==undefined))return false;
 }
 return usage.cost!==undefined || usage.tokens!==undefined || usage.daily!==undefined || usage.weekly!==undefined;
}

function isSnapshot(value:unknown):boolean {
 const row=asRecord(value),quotas=asRecord(row?.quotas);
 if(typeof row?.provider!=='string' || !row.provider.trim() || !quotas)return false;
 for(const name in quotas){
  const quota=asRecord(quotas[name]);
  if(quota && ['used','total','remaining','usedPercentage','remainingPercentage'].some(field=>nonnegative(quota[field])!==undefined))return true;
 }
 return false;
}

function isLegacyUsage(root:Record<string,unknown>):boolean {
 if(root.allowed!==true)return false;
 if(root.personal!=null && !hasMeasurements(root.personal,['dailySpentUsd','dailyLimitUsd','weeklySpentUsd','weeklyLimitUsd','fiveHourSpentUsd','fiveHourLimitUsd']))return false;
 if(root.provider!=null && !isSnapshot(root.provider))return false;
 if(root.providers!==undefined && (!Array.isArray(root.providers) || !root.providers.every(isSnapshot)))return false;
 // Keys without personal limits or shared-account access still get a complete empty envelope.
 return root.personal!=null || root.provider!=null || (Array.isArray(root.providers) &&
  (root.providers.length>0 || (root.personal===null && root.provider===null)));
}

const endpoints={health:'health',sessions:'sessions','self-usage':'meUsage',usage:'usage','self-status':'meStatus'} as const;
type ProbeId=keyof typeof endpoints;

export async function runDoctor(config:Config,key:string|undefined,fetchImpl:typeof fetch=fetch,ready=true,envKey?:string):Promise<DoctorReport>{
 const report:DoctorReport={checks:[]};
 const secrets=[key,envKey];
 const catalogIds=new Set<string>();
 let endpointValid=true;
 try {
  const endpoint=new URL(gatewayUrl(config,'models'));endpoint.pathname=endpoint.pathname.slice(0,-7);
  const loopback=['localhost','127.0.0.1','[::1]'].includes(endpoint.hostname);
  const transport=endpoint.protocol==='https:'?'HTTPS':loopback?'loopback HTTP':'trusted-network HTTP (unencrypted)';
  const display=redactText(redactCredentials(endpoint.toString(),secrets));
  report.checks.push({id:'endpoint',status:endpoint.protocol==='https:' || loopback?'ok':'warning',message:`Configured API endpoint: ${display} (${transport}).`});
 }catch{report.checks.push({id:'endpoint',status:'error',message:'Invalid configured API endpoint; use an HTTP(S) /v1 URL without credentials, query, or fragment. Inference was not tested.'});endpointValid=false;}
 let overrides:ModelOverrides|undefined;
 if(config.overridesFile){
  try{
   overrides=await loadOverrides(config.overridesFile);
   report.checks.push({id:'overrides-file',status:'ok',message:'OMNIROUTE_OVERRIDES_FILE is readable, bounded, and contains valid model overrides. Matching requires a successful catalog GET.'});
  }catch(error){report.checks.push({id:'overrides-file',status:'error',message:error instanceof Error?error.message:'Cannot load model overrides; check the file configured by OMNIROUTE_OVERRIDES_FILE.'});}
 }
 key=validCredential(key);
 if(!key){
  report.checks.push({id:'models',status:'error',message:'Catalog check skipped; no valid API key. Inference was not tested.'});
  report.checks.push({id:'authentication',status:'error',message:'OMP could not resolve a valid OmniRoute API key for this session. Check provider authentication.'});
  return report;
 }
 if(!endpointValid)return report;
 try {
  const {payload,headers}=await getCatalogPages(config,key,fetchImpl,'models',envKey);
  let malformed=0;
  for(const row of payload.data){const id=asRecord(row)?.id;if(isModelId(id))catalogIds.add(id);else malformed++;}
  if(payload.data.length && !catalogIds.size)throw new GatewayError('OmniRoute catalog has no usable model IDs','invalid-shape');
  report.modelCount=payload.data.length;
  const freshness=headers.get('X-OmniRoute-Catalog')?.trim().toLowerCase();
  const stale=freshness==='stale' || freshness==='last-good';
  report.checks.push({id:'models',status:malformed || stale?'warning':'ok',message:`Catalog GET succeeded with a bearer token sent (${report.modelCount} models${malformed?`; ${malformed} row(s) lack a usable model ID and are skipped by discovery`:''}).${stale?` Gateway served a ${freshness} catalog; data may be out of date.`:''} Inference was not tested.`});
  const version=headers.get('x-omniroute-version');
  if(version===null)report.checks.push({id:'version',status:'ok',message:'Catalog does not advertise a deployment version; inference was not tested.'});
  else if(version && /^v?\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(version) && version.length<80){
   report.version=redactText(redactCredentials(version,secrets));
   report.checks.push({id:'version',status:'ok',message:`Deployment reports version ${report.version}.`});
  }else report.checks.push({id:'version',status:'warning',message:'Deployment version header is unrecognized.'});
 }catch(error){
  const failure=error instanceof GatewayError?error:undefined;
  const denied=failure?.status===401 || failure?.status===403;
  report.checks.push({id:'models',status:'error',message:`${failure?.message??'Catalog check failed'}. Inference was not tested.`});
  report.checks.push({id:'authentication',status:denied || failure?.code==='config'?'error':'warning',message:denied?`Catalog access denied (HTTP ${failure.status}); check your API key and permissions.`:'Credentials could not be validated.'});
  return report;
 }
 if(overrides){
  report.overrides=auditOverrides(overrides,catalogIds);
  for(const item of report.overrides.unmatched){
   item.id=redactCredentials(item.id,secrets);
   if(item.suggestedId)item.suggestedId=redactCredentials(item.suggestedId,secrets);
  }
  const unmatched=report.overrides.unmatched.length;
  report.checks.push({id:'overrides-match',status:unmatched?'warning':'ok',message:`${report.overrides.matched} override key(s) matched raw catalog IDs; ${unmatched} unmatched.${unmatched?' Correct OMNIROUTE_OVERRIDES_FILE using exact raw catalog IDs; see overrides.unmatched for IDs and suggestedId hints. Keys are not automatically rewritten.':''}`});
 }
 const attribution=!usesChatAdapter(config)?'Chat requests use the native transport because every wrapper feature is off, so they carry no X-OmniRoute-Session-Id.'
  :ready?'Chat requests carry X-OmniRoute-Session-Id when a session can be identified.'
  :'Chat interception is not ready; session attribution cannot be confirmed.';
 // Models and health share the same potentially public authentication gate.
 let validated=false,rejected=false;
 async function probe(id:ProbeId):Promise<ReportCheck>{
  if(id==='self-status' && config.liveQuotaRefresh!==true)return {id,status:'unavailable',message:SELF_STATUS_SKIPPED};
  const permission=id==='usage'?'allowUsageCommand permission':id==='health'?'model access':'self:usage scope';
  const warning=(message:string):ReportCheck=>({id,status:'warning',message:id==='sessions'?`${message} ${attribution}`:message});
  try{
   const {payload}=await getGatewayJson(config,endpoints[id],key,fetchImpl,undefined,'',id==='self-usage'?'?range=1d':undefined);
   const root=asRecord(payload);
   if(root?.allowed===false)return warning(`Optional ${id} access refused; check the key and ${permission}.`);
   if(!root || root.error)return warning(`Invalid ${id} response.`);
   let message:string;
   switch(id){
    case 'health':return summarizeHealth(root.data,catalogIds,report);
    case 'sessions':{
     const page=mapSessions(root,undefined,secrets);
     // Display can tolerate omitted pagination; authentication needs the entire first page.
     if(page.incomplete || page.total===undefined || page.limit===undefined || page.offset!==0
       || page.sessions.length!==Math.min(page.total,page.limit))return warning('Invalid sessions response.');
     message=`Agent-session endpoint available (self:usage). ${attribution} /omniroute-sessions lists attributed sessions.`;
     break;
    }
    case 'self-usage':
     if(root.range!==undefined && root.range!=='1d')return warning('Invalid self-usage range.');
     mapSpend(root,'1d',secrets);
     message='Self-service usage endpoint available (self:usage). /omniroute-spend reports key-scoped usage and cost by range.';
     break;
    case 'usage':
     if(!isLegacyUsage(root))return warning('Invalid usage response; expected allowUsageCommand access and quota data.');
     message='Legacy usage endpoint available (allowUsageCommand).';
     break;
    case 'self-status':
     if(!isSelfStatus(root))return warning('Invalid self-status response; expected usage or limits.');
     message='Self-service status endpoint available (self:usage).';
     break;
   }
   validated=true;
   return {id,status:'ok',message};
  }catch(error){
   const status=error instanceof GatewayError?error.status:undefined;
   if(status===401){
    rejected=true;
    return warning(`Optional ${id} request rejected (HTTP 401).`);
   }
   if(status===403)return warning(`Optional ${id} access refused (HTTP 403); check the key's ${permission}.`);
   if(status===404 && id==='self-usage')return {id,status:'unavailable',message:'Range-based spend unavailable (HTTP 404); check gateway support and the QUOTA_SELF_PANEL feature flag. Session and project spend use /me/sessions independently.'};
   if(status===404 && id==='sessions')return warning('Agent-session endpoint not found (HTTP 404); check proxy routing and OmniRoute 3.8.54+ support.');
   if(id==='health' && (status===404 || status===405 || status===501))return warning('Optional model health endpoint is unsupported; the basic catalog GET succeeded.');
   return warning(`Optional ${id} check failed${status?` (HTTP ${status})`:' or returned an invalid response'}.`);
  }
 }
 const checks=await Promise.all([probe('health'),probe('sessions'),probe('self-usage'),probe('usage'),probe('self-status')]);
 const authentication=validated?'A protected endpoint validated the bearer token.':'The catalog may be public; no protected endpoint confirmed the bearer token.';
 report.checks.push({id:'authentication',status:validated && !rejected?'ok':'warning',message:authentication+(rejected?' An optional endpoint rejected the bearer (HTTP 401). Check the key; self-service endpoints can reject an environment-only key.':'')},...checks);
 return report;
}
