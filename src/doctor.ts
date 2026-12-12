import {isModelId,usesChatAdapter,type Config} from './catalog.ts';
import {getCatalogPages} from './catalog-pages.ts';
import {getGatewayJson,GatewayError,asRecord,gatewayUrl} from './gateway.ts';
import {loadOverrides,auditOverrides,type ModelOverrides,type OverrideDiagnostics} from './overrides.ts';
import {mapSessions} from './sessions.ts';
import {mapSpend} from './spend.ts';
import {redactText} from './telemetry.ts';

export interface DoctorCheck {id:string;status:'ok'|'warning'|'error';message?:string}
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

function isSelfStatus(root:Record<string,unknown>):boolean {
 const usage=asRecord(root.usage);
 if(usage && ['cost','tokens','daily','weekly'].some(field=>asRecord(usage[field])))return true;
 return Array.isArray(root.limits) && (!root.limits.length || root.limits.some(entry=>{
  const id=asRecord(entry)?.id;
  return typeof id==='string' && id.trim()!=='';
 }));
}

const endpoints={health:'health',sessions:'sessions','self-usage':'meUsage',usage:'usage','self-status':'meStatus'} as const;
type ProbeId=keyof typeof endpoints;

export async function runDoctor(config:Config,key:string|undefined,fetchImpl:typeof fetch=fetch):Promise<DoctorReport>{
 const report:DoctorReport={checks:[]};
 const catalogIds=new Set<string>();
 let endpointValid=true;
 try {
  const endpoint=new URL(gatewayUrl(config,'models'));endpoint.pathname=endpoint.pathname.slice(0,-7);
  const loopback=['localhost','127.0.0.1','[::1]'].includes(endpoint.hostname);
  const transport=endpoint.protocol==='https:'?'HTTPS':loopback?'loopback HTTP':'trusted-network HTTP (unencrypted)';
  const display=redactText(endpoint.toString(),[key??'']);
  report.checks.push({id:'endpoint',status:endpoint.protocol==='https:' || loopback?'ok':'warning',message:`Configured API endpoint: ${display} (${transport}).`});
 }catch{report.checks.push({id:'endpoint',status:'error',message:'Invalid configured API endpoint; use an HTTP(S) /v1 URL without credentials, query, or fragment. Inference was not tested.'});endpointValid=false;}
 let overrides:ModelOverrides|undefined;
 if(config.overridesFile){
  try{
   overrides=await loadOverrides(config.overridesFile);
   report.checks.push({id:'overrides-file',status:'ok',message:'OMNIROUTE_OVERRIDES_FILE is readable, bounded, and contains valid model overrides. Matching requires a successful catalog GET.'});
  }catch(error){report.checks.push({id:'overrides-file',status:'error',message:error instanceof Error?error.message:'Cannot load model overrides; check the file configured by OMNIROUTE_OVERRIDES_FILE.'});}
 }
 if(!endpointValid)return report;
 try {
  const {payload,headers}=await getCatalogPages(config,key,fetchImpl);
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
   report.version=redactText(version,[key??'']);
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
  if(key)for(const item of report.overrides.unmatched){
   item.id=item.id.replaceAll(key,'[redacted]');
   if(item.suggestedId)item.suggestedId=item.suggestedId.replaceAll(key,'[redacted]');
  }
  const unmatched=report.overrides.unmatched.length;
  report.checks.push({id:'overrides-match',status:unmatched?'warning':'ok',message:`${report.overrides.matched} override key(s) matched raw catalog IDs; ${unmatched} unmatched.${unmatched?' Correct OMNIROUTE_OVERRIDES_FILE using exact raw catalog IDs; see overrides.unmatched for IDs and suggestedId hints. Keys are not automatically rewritten.':''}`});
 }
 const attribution=usesChatAdapter(config)?'Chat requests carry X-OmniRoute-Session-Id':'Chat requests use the native transport because every wrapper feature is off, so they carry no X-OmniRoute-Session-Id';
 // Models and health share the same potentially public authentication gate.
 let validated=false,rejected=false;
 async function probe(id:ProbeId):Promise<ReportCheck>{
  const permission=id==='usage'?'allowUsageCommand permission':id==='health'?'model access':'self:usage scope';
  const warning=(message:string):ReportCheck=>({id,status:'warning',message});
  try{
   const {payload}=await getGatewayJson(config,endpoints[id],key,fetchImpl,undefined,'',id==='self-usage'?'?range=1d':undefined);
   const root=asRecord(payload);
   if(root?.allowed===false)return warning(`Optional ${id} access refused; check the key and ${permission}.`);
   if(!root || root.error)return warning(`Invalid ${id} response.`);
   let message:string;
   switch(id){
    case 'health':return summarizeHealth(root.data,catalogIds,report);
    case 'sessions':
     mapSessions(root);
     message=`Agent-session attribution endpoint available. ${attribution}; /omniroute-sessions lists attributed sessions.`;
     break;
    case 'self-usage':
     mapSpend(root,'1d');
     message='Self-service usage endpoint available. /omniroute-spend reports key-scoped usage and cost.';
     break;
    case 'usage':
     if(root.allowed!==true)return warning('Invalid usage response; expected explicit allowUsageCommand access.');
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
   if(status===403)return warning(`Optional ${id} access refused (HTTP 403); check the key's ${permission}.${id==='sessions'?` ${attribution}.`:''}`);
   if(status===404 && id==='self-usage')return {id,status:'ok',message:'Self-service usage unavailable (HTTP 404); check gateway support and the QUOTA_SELF_PANEL feature flag. /omniroute-spend is unavailable.'};
   if(status===404 && id==='sessions')return warning(`Agent-session endpoint not found (HTTP 404); check proxy routing and OmniRoute 3.8.54+ support. ${attribution}.`);
   if(id==='health' && (status===404 || status===405 || status===501))return warning('Optional model health endpoint is unsupported; the basic catalog GET succeeded.');
   return warning(`Optional ${id} check failed${status?` (HTTP ${status})`:' or returned an invalid response'}.`);
  }
 }
 const checks=await Promise.all([probe('health'),probe('sessions'),probe('self-usage'),probe('usage'),probe('self-status')]);
 const authentication=validated?'A protected endpoint validated the bearer token.':'The catalog may be public; no protected endpoint confirmed the bearer token.';
 report.checks.push({id:'authentication',status:validated && !rejected?'ok':'warning',message:authentication+(rejected?' An optional endpoint rejected the bearer (HTTP 401). Check the key; self-service endpoints can reject an environment-only key.':'')},...checks);
 return report;
}
