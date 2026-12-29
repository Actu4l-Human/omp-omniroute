import type {ExtensionAPI} from '@oh-my-pi/pi-coding-agent';
import type {Settings} from '@oh-my-pi/pi-coding-agent/config/settings';
import {mapCatalog,PROVIDER,usesChatControls,type Config} from './catalog.ts';
import {isModelId} from './catalog-row.ts';
import {getCatalogPages} from './catalog-pages.ts';
import {nonnegative} from './cost.ts';
import {getGatewayJson,GatewayError,asRecord,gatewayUrl,probeCodexWebsocket,probeModels} from './gateway.ts';
import {loadOverrides,auditOverrides,type ModelOverrides,type OverrideDiagnostics} from './overrides.ts';
import {redactCredentials,stripDisplayControls,validCredential} from './redaction.ts';
import {mapSessions} from './sessions.ts';
import {mapSpend} from './spend.ts';
import {redactText} from './telemetry.ts';
import {SELF_STATUS_SKIPPED} from './usage.ts';
import {wireVision} from './vision-wire.ts';
import {describeRoles,displayModelId,roleSettings,type RoleCatalog,type RoleContext,type RoleDiagnostics} from './role-diagnostics.ts';

export interface DoctorCheck {id:string;status:'ok'|'warning'|'error'|'unavailable';message?:string}
type ReportCheck=DoctorCheck & {message:string};
interface DoctorOverrides extends OverrideDiagnostics {
 omittedUnmatched?:number;
}
export interface DoctorReport {
 native?:Awaited<ReturnType<typeof nativeDiagnostics>>;
 checks:ReportCheck[];version?:string;modelCount?:number;overrides?:DoctorOverrides;roles?:RoleDiagnostics;gateway:GatewayEvidence;
 health?:{total:number;states:Record<string,number>;coverage:{catalog:number;matched:number;unobserved:number;healthOnly:number}};
 share?:true;
}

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

export function isLegacyUsage(root:Record<string,unknown>):boolean {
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
type Evidence='not-tested'|'observed'|'denied'|'rejected'|'not-found'|'unknown';
interface GatewayEvidence {
 inference:'not-tested';deploymentVersion?:string;catalog?:CatalogEvidence;
 bearer:'unconfirmed'|'confirmed'|'rejected'|'mixed';permissions:Record<ProbeId|'models',Evidence>;
}
const transports={chat:'chat-completions','chat-completions':'chat-completions',responses:'responses','ws:/responses':'responses-websocket',
 messages:'messages','anthropic-messages':'messages',embeddings:'embeddings',rerank:'rerank',images:'images-generations',
 'images-generations':'images-generations','image-edits':'image-edits','images-edits':'image-edits',
 'audio-speech':'audio-speech','audio-transcriptions':'audio-transcriptions','audio-translations':'audio-translations',
 'audio-generation':'audio-generation',audio:'audio',search:'search','web-fetch':'web-fetch',video:'videos',videos:'videos',music:'music',ocr:'ocr',
 decisions:'decisions',systemone:'systemone'} as const;
type Transport=(typeof transports)[keyof typeof transports];
type Counts={yes:number;no:number;unknown:number};
interface CatalogEvidence {
 rows:number;uniqueIds:number;unusableRows:number;schema?:string;
 completeness:'complete'|'partial'|'unavailable'|'unconfirmed';freshness:'last-good'|'stale'|'build-timeout'|'unconfirmed';
 declaredTransports:Partial<Record<Transport,number>>;undeclaredRows:number;inferredChatRows:number;
 declarations:{tools:Counts;vision:Counts;reasoning:Counts;structuredOutput:Counts};
}
function summarizeCatalog(rows:unknown[],ids:Set<string>,headers:Headers,secrets:readonly (string|undefined)[]):CatalogEvidence {
 const freshness=headers.get('x-omniroute-catalog')?.trim().toLowerCase();
 const completeness=headers.get('x-omniroute-catalog-status')?.trim().toLowerCase();
 const schema=headers.get('x-model-catalog-version');
 const counts=()=>({yes:0,no:0,unknown:0});
 const catalog:CatalogEvidence={rows:rows.length,uniqueIds:ids.size,unusableRows:0,undeclaredRows:0,inferredChatRows:0,
  freshness:freshness==='stale'||freshness==='last-good'||freshness==='build-timeout'?freshness:'unconfirmed',
  completeness:completeness==='complete'||completeness==='partial'||completeness==='unavailable'?completeness:'unconfirmed',
  declaredTransports:{},declarations:{tools:counts(),vision:counts(),reasoning:counts(),structuredOutput:counts()}};
 // Gateway schema identifiers are static or suffixed with the metadata sync's ISO time.
 if(schema && /^model-metadata-v\d{1,4}:(?:static|\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z)$/.test(schema) && displayModelId(schema,secrets))catalog.schema=schema;
 const transportIds=new Map<Transport,Set<string>>();
 for(const item of rows){
  const row=asRecord(item);
  if(!row || !isModelId(row.id)){catalog.unusableRows++;continue;}
  const id=row.id;
  let declared=false;
  function observe(value:unknown){
   if(typeof value!=='string' || !Object.hasOwn(transports,value))return;
   const name=transports[value as keyof typeof transports];
   let seen=transportIds.get(name);
   if(!seen)transportIds.set(name,seen=new Set());
   seen.add(id);declared=true;
  }
  observe(row.api_format);
  if(Array.isArray(row.supported_endpoints))for(const endpoint of row.supported_endpoints)observe(endpoint);
  if(!declared){
   catalog.undeclaredRows++;
   // Modern catalogs omit the default chat endpoint; bare legacy rows stay unknown.
   if(row.type==='chat' && row.api_format===undefined && row.supported_endpoints===undefined)catalog.inferredChatRows++;
  }
  const caps=asRecord(row.capabilities);
  const {tools,vision,reasoning,structuredOutput}=catalog.declarations;
  const thinking=typeof caps?.reasoning==='boolean'?caps.reasoning:typeof caps?.thinking==='boolean'?caps.thinking:caps?.supportsThinking;
  tools[caps?.tool_calling===true?'yes':caps?.tool_calling===false?'no':'unknown']++;
  vision[caps?.vision===true?'yes':caps?.vision===false?'no':'unknown']++;
  reasoning[thinking===true?'yes':thinking===false?'no':'unknown']++;
  structuredOutput[caps?.structured_output===true?'yes':caps?.structured_output===false?'no':'unknown']++;
 }
 for(const [transport,seen] of transportIds)catalog.declaredTransports[transport]=seen.size;
 return catalog;
}

type Runtime=RoleContext & {tools?:Pick<ExtensionAPI,'getActiveTools'|'getAllTools'>};
export const OMNIROUTE_TOOL_NAMES=[
  'omniroute_models','omniroute_route','omniroute_preflight',
  'omniroute_translate','omniroute_sound','omniroute_music',
  'omniroute_ocr','omniroute_upscale',
  'omniroute_fetch','omniroute_map','omniroute_moderate','omniroute_classify','omniroute_segment',
  'omniroute_image_edit','omniroute_video',
  'omniroute_embed','omniroute_rerank','omniroute_semantic_search','omniroute_compare_models','omniroute_health',
] as const;
export const OMNIROUTE_TOOL_NAME_SET:ReadonlySet<string>=new Set(OMNIROUTE_TOOL_NAMES);

interface LivenessReport {
  ok:boolean;
  status?:number;
  version?:string;
  check:ReportCheck;
}

/** Lightweight HEAD /v1/models liveness check without triggering a full catalog build. */
export async function runLivenessProbe(config:Config,key:string|undefined,fetchImpl:typeof fetch=fetch,envKey?:string):Promise<LivenessReport> {
  const secrets=[key,envKey];
  try{
    new URL(gatewayUrl(config,'models'));
  }catch{
    return {ok:false,check:{id:'liveness',status:'error',message:'Invalid configured API endpoint; use an HTTP(S) /v1 URL without credentials, query, or fragment.'}};
  }
  const validKey=validCredential(key);
  if(!validKey){
    return {ok:false,check:{id:'liveness',status:'error',message:'Liveness probe skipped; no valid API key.'}};
  }
  try{
    const {status,headers}=await probeModels(config,validKey,fetchImpl);
    const rawVersion=headers.get('x-omniroute-version');
    const version=rawVersion && rawVersion.length<80 && /^v?\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(rawVersion) &&
      displayModelId(rawVersion,secrets)?rawVersion:undefined;
    return {ok:true,status,version,check:{id:'liveness',status:'ok',
      message:`Gateway liveness HEAD /v1/models succeeded (HTTP ${status})${version?`; deployment version ${version}`:''}. Catalog and inference were not tested.`}};
  }catch(error){
    const failure=error instanceof GatewayError?error:undefined;
    if(failure?.status===403){
      const allowlist=failure.serviceCode==='permission_denied' || failure.serviceCode==='blocked_by_key_policy'
        ?`Gateway denied liveness probe (HTTP 403 ${failure.serviceCode}); check the key's connection allowlist, endpoint permissions, or quota scope.`
        :'Gateway denied liveness probe (HTTP 403); check API key permissions, connection allowlist, or quota scope.';
      return {ok:false,status:403,check:{id:'liveness',status:'error',message:allowlist}};
    }
    if(failure?.status===401){
      return {ok:false,status:401,check:{id:'liveness',status:'error',message:'Gateway rejected credentials on HEAD /v1/models (HTTP 401); check the session API key.'}};
    }
    return {ok:false,status:failure?.status,check:{id:'liveness',status:'error',
      message:`${failure?.message??'Gateway liveness probe failed'}. Catalog and inference were not tested.`}};
  }
}

type ToolSettingGate={get(settings:Settings):boolean};
type ToolSettingsModule=Partial<Record<'cfgSpeechgenEnabled'|'cfgGenerateImageEnabled'|'cfgMediaEnabled',ToolSettingGate>>;

async function nativeDiagnostics({ctx,tools}:Runtime,config:Config,report:DoctorReport,catalog?:RoleCatalog){
 const {settings}=await roleSettings(ctx);
 const gates:ToolSettingsModule|undefined=settings && process.versions.bun
   ?await import('@oh-my-pi/pi-coding-agent/tools/settings').catch(()=>undefined) as ToolSettingsModule|undefined:undefined;
 const registered=tools?.getAllTools?.().map(tool=>tool.name),active=tools?.getActiveTools?.();
 const models=catalog && mapCatalog(catalog.payload,config,catalog.overrides).models;
 const current=ctx.models.current();
 const selected=current?.provider===PROVIDER && current.baseUrl===config.baseUrl?current:undefined;
 const audio=!!selected?.input?.includes('audio');
 const video=!!selected?.compat && 'supportsVideoRead' in selected.compat && selected.compat.supportsVideoRead===true;
 const feature=(name:string,setting:string,enabled:boolean|undefined,kind:string,role:string)=>{
   const assignment=report.roles?.assignments.find(row=>row.role===role);
   const discovered=models?.filter(row=>row.kind===kind).length;
   return {setting,enabled,discovered,role,assigned:assignment?!!assignment.selectors.length:false,
     resolved:assignment?.resolved?.provider===PROVIDER || assignment?.resolved?.provider==='omniroute-speech',
     registered:registered?.includes(name),active:active?.includes(name),
     guidance:enabled===false?`Enable ${setting} in OMP to use ${name}.`:discovered===0?'No matching model in this catalog.':
       registered && !registered.includes(name)?'Not registered for this host/session.':
       active && !active.includes(name)?'Not active in this session; check the selected tool set.':undefined};
 };
 const speechGate=gates?.cfgSpeechgenEnabled??gates?.cfgMediaEnabled;
 const speechSetting=gates?.cfgSpeechgenEnabled?'speechgen.enabled':gates?.cfgMediaEnabled?'media.enabled':'speechgen.enabled';
 const imageGate=gates?.cfgGenerateImageEnabled??gates?.cfgMediaEnabled;
 const imageSetting=gates?.cfgGenerateImageEnabled?'generate_image.enabled':gates?.cfgMediaEnabled?'media.enabled':'generate_image.enabled';
 return {credentials:report.gateway.bearer,usageScope:config.usageScope,
   tools:{
     tts:feature('tts',speechSetting,settings && speechGate?.get(settings),'tts','speech'),
     generate_image:feature('generate_image',imageSetting,settings && imageGate?.get(settings),'image','image'),
     video_read:{registered:registered?.includes('video_read'),active:active?.includes('video_read'),supported:video},
   },
   agentTools:{mode:config.nativeTools,registered:registered?.filter(name=>OMNIROUTE_TOOL_NAME_SET.has(name)),active:active?.filter(name=>OMNIROUTE_TOOL_NAME_SET.has(name))},
   attachments:{audio,videoRead:video,declaredImages:selected?.input?.includes('image'),images:selected?wireVision(selected):undefined,
     guidance:!selected?'Select an omniroute chat model to inspect attachment capabilities.':
       !config.multimodal?'Audio and video inputs require OMNIROUTE_MULTIMODAL and a verified Responses route.':
       !audio || !video?'Check the exact model’s Responses endpoint, advertised inputs and verified overrides. Video also needs image and audio inputs, tool support and video_read.':
       'Configured for native media. This check does not upload or test playback.'},
 };
}

function scrubDoctorReport(report:DoctorReport,endpoint:URL|null,secrets:readonly (string|undefined)[]){
 let pattern:RegExp|undefined;
 if(endpoint){
  const {origin,host,hostname,port}=endpoint,path=endpoint.pathname.replace(/\/+$/,'');
  const prefix=path.endsWith('/v1')?path.slice(0,-3):'';
  const bareHost=hostname.startsWith('[')?hostname.slice(1,-1):hostname;
  const literal=(value:string)=>value.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  const longest=(values:string[])=>[...new Set(values)].filter(Boolean).sort((a,b)=>b.length-a.length).map(literal);
  // The public /v1 path is not private, and a short hostname must not match inside an ordinary word.
  const fragments=[...longest(path==='/v1'?[origin]:[origin+path,origin]),
   ...longest([host,hostname,bareHost]).map(value=>`(?<![A-Za-z0-9.-])${value}(?![A-Za-z0-9-])`),
   ...longest(path==='/v1'?[]:[path,prefix]).map(value=>`${value}(?![A-Za-z0-9_-])`)];
  if(port)fragments.push(`(?<!\\d)${port}(?!\\d)`);
  pattern=new RegExp(fragments.join('|'),'gi');
 }
 function scrub(value:string){
  const text=redactCredentials(stripDisplayControls(value),secrets);
  return pattern?text.replace(pattern,'[hidden]'):text;
 }
 function scrubModel(model:{id:string;suggestedId?:string;vision?:string}){
  model.id=scrub(model.id);
  if(model.suggestedId)model.suggestedId=scrub(model.suggestedId);
  if(model.vision)model.vision=scrub(model.vision);
 }
 const {gateway,roles,native}=report;
 for(const check of report.checks)check.message=scrub(check.message);
 if(report.version)report.version=scrub(report.version);
 if(gateway.deploymentVersion)gateway.deploymentVersion=scrub(gateway.deploymentVersion);
 if(gateway.catalog?.schema)gateway.catalog.schema=scrub(gateway.catalog.schema);
 if(report.overrides)for(const row of report.overrides.unmatched)scrubModel(row);
 if(roles){
  if(roles.current)scrubModel(roles.current);
  if(roles.preset?.name)roles.preset.name=scrub(roles.preset.name);
  for(const assignment of roles.assignments){
   assignment.role=scrub(assignment.role);
   if(assignment.resolved)scrubModel(assignment.resolved);
   if(assignment.resolvedVision)assignment.resolvedVision=scrub(assignment.resolvedVision);
   for(const selector of assignment.selectors)scrubModel(selector);
   if(assignment.presetSelectors)for(const selector of assignment.presetSelectors)scrubModel(selector);
  }
 }
 if(native){
  for(const item of [native.tools.tts,native.tools.generate_image,native.attachments]){
   if(item.guidance)item.guidance=scrub(item.guidance);
  }
 }
}

export async function runDoctor(config:Config,key:string|undefined,fetchImpl:typeof fetch=fetch,ready=true,envKey?:string,roleContext?:Runtime,mode?:'share'):Promise<DoctorReport>{
 const permissions:GatewayEvidence['permissions']={models:'not-tested',health:'not-tested',sessions:'not-tested',
  'self-usage':'not-tested',usage:'not-tested','self-status':'not-tested'};
 const report:DoctorReport={checks:[],gateway:{inference:'not-tested',bearer:'unconfirmed',permissions}};
 const secrets=[key,envKey];
 const catalogIds=new Set<string>();
 let roleCatalog:RoleCatalog|undefined;
 let endpointEvidence:{url:URL;check:ReportCheck;transport:string}|undefined;
 async function finish(){
  if(roleContext){
   try{
    const roles=await describeRoles(roleContext,config,secrets,roleCatalog);
    report.roles=roles;
    const issues=!!roles.current?.issues.length || roles.preset?.state==='missing' ||
     roles.assignments.some(row=>row.selectors.some(selector=>selector.issues.length) || row.presetOverride==='shadowed');
    report.checks.push({id:'roles',status:issues?'warning':roles.settings==='unavailable'?'unavailable':'ok',message:
     (roles.settings==='unavailable'?'Effective OMP role settings are unavailable in this host. ':'')+
     'OmniRoute selections only. Catalog absence means not visible to this key, not proven global removal. A resolved model is a local candidate, not proof of inference. No selections were changed.'});
   }catch{
    report.checks.push({id:'roles',status:'unavailable',message:'Could not read current OMP role diagnostics.'});
   }
   try{
    report.native=await nativeDiagnostics(roleContext,config,report,roleCatalog);
    report.checks.push({id:'native-tools',status:report.native.agentTools.active?'ok':'unavailable',
     message:'See native for configured gates, discovered model counts and active tools. A local registration is not proof of inference access.'});
   }catch{
    report.checks.push({id:'native-tools',status:'unavailable',message:'This OMP session could not report native tool availability.'});
   }
  }
  if(mode==='share'){
   scrubDoctorReport(report,endpointEvidence?.url??URL.parse(config.baseUrl),secrets);
   if(endpointEvidence)endpointEvidence.check.message=`Configured API endpoint: hidden (${endpointEvidence.transport}).`;
   report.share=true;
  }
  return report;
 }
 let endpointValid=true;
 try {
  const endpoint=new URL(gatewayUrl(config,'models'));endpoint.pathname=endpoint.pathname.slice(0,-7);
  const loopback=['localhost','127.0.0.1','[::1]'].includes(endpoint.hostname);
  const transport=endpoint.protocol==='https:'?'HTTPS':loopback?'loopback HTTP':'trusted-network HTTP (unencrypted)';
  const display=redactText(redactCredentials(endpoint.toString(),secrets));
  const check:ReportCheck={id:'endpoint',status:endpoint.protocol==='https:' || loopback?'ok':'warning',message:`Configured API endpoint: ${display} (${transport}).`};
  report.checks.push(check);
  if(mode==='share')endpointEvidence={url:endpoint,check,transport};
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
  return finish();
 }
 if(!endpointValid)return finish();
 permissions.models='unknown';
 try {
  const {payload,headers}=await getCatalogPages(config,key,fetchImpl,'models',envKey);
  for(const row of payload.data){const id=asRecord(row)?.id;if(isModelId(id))catalogIds.add(id);}
  if(payload.data.length && !catalogIds.size)throw new GatewayError('OmniRoute catalog has no usable model IDs','invalid-shape');
  report.modelCount=payload.data.length;
  const catalog=report.gateway.catalog=summarizeCatalog(payload.data,catalogIds,headers,secrets);
  const {freshness,completeness,unusableRows:malformed}=catalog;
  const uncertain=freshness!=='unconfirmed'||completeness==='partial'||completeness==='unavailable';
  if(roleContext || overrides)roleCatalog={payload,ids:catalogIds,overrides,absenceUsable:!uncertain && !malformed};
  permissions.models='observed';
  report.checks.push({id:'models',status:malformed || uncertain?'warning':'ok',message:`Catalog GET succeeded with a bearer token sent (${report.modelCount} models${malformed?`; ${malformed} row(s) lack a usable model ID and are skipped by discovery`:''}).${freshness!=='unconfirmed'?` Gateway served a ${freshness} catalog; data may be out of date.`:''}${completeness==='partial'||completeness==='unavailable'?` Gateway marked the catalog ${completeness}.`:''} Inference was not tested.`});
  const version=headers.get('x-omniroute-version');
  if(version===null)report.checks.push({id:'version',status:'ok',message:'Catalog does not advertise a deployment version; inference was not tested.'});
  else if(version && version.length<80 && /^v?\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(version) && displayModelId(version,secrets)){
   report.version=version;
   report.gateway.deploymentVersion=report.version;
   report.checks.push({id:'version',status:'ok',message:`Deployment reports version ${report.version}.`});
  }else report.checks.push({id:'version',status:'warning',message:'Deployment version header is unrecognized.'});
 }catch(error){
  const failure=error instanceof GatewayError?error:undefined;
  const denied=failure?.status===401 || failure?.status===403;
  if(failure?.status===401){permissions.models='rejected';report.gateway.bearer='rejected';}
  else if(failure?.status===403)permissions.models='denied';
  else if(failure?.status===404)permissions.models='not-found';
  report.checks.push({id:'models',status:'error',message:`${failure?.message??'Catalog check failed'}. Inference was not tested.`});
  const authMessage=failure?.status===403
    ?(failure.serviceCode==='permission_denied' || failure.serviceCode==='blocked_by_key_policy'
      ?`Catalog access denied (HTTP 403 ${failure.serviceCode}); check the key's connection allowlist, endpoint permissions, or quota scope.`
      :'Catalog access denied (HTTP 403); check your API key permissions, connection allowlist, or quota scope.')
    :denied?`Catalog access denied (HTTP ${failure.status}); check your API key and permissions.`:'Credentials could not be validated.';
  report.checks.push({id:'authentication',status:denied || failure?.code==='config'?'error':'warning',message:authMessage});
  return finish();
 }
 if(overrides && roleCatalog){
  const audit=auditOverrides(overrides,catalogIds,{rows:roleCatalog.payload.data,absenceUsable:roleCatalog.absenceUsable});
  const unmatched:DoctorOverrides['unmatched']=[];
  for(const {id,suggestedId,reason} of audit.unmatched){
   if(unmatched.length===24)break;
   if(!displayModelId(id,secrets))continue;
   unmatched.push({id,...(displayModelId(suggestedId,secrets)?{suggestedId}:{}),...(reason?{reason}:{})});
  }
  const total=audit.unmatched.length;
  report.overrides={matched:audit.matched,unmatched,...(total>unmatched.length?{omittedUnmatched:total-unmatched.length}:{})};
  report.checks.push({id:'overrides-match',status:total?'warning':'ok',message:`${audit.matched} override key(s) matched raw catalog IDs; ${total} unmatched.${total?' Check OMNIROUTE_OVERRIDES_FILE for exact raw catalog IDs; see overrides.unmatched for IDs and suggestedId hints. Keys are not automatically rewritten.':''}`});
 }
 const attribution=!usesChatControls(config)?'All chat uses native provider hooks; request headers are off because every wrapper feature is off, so requests carry no X-OmniRoute-Session-Id.'
  :ready?'Chat requests carry X-OmniRoute-Session-Id when a session can be identified.'
  :'Chat interception is not ready; session attribution cannot be confirmed.';
 // Models and health share the same potentially public authentication gate.
 let validated=false,rejected=false;
 async function probe(id:ProbeId):Promise<ReportCheck>{
  if(id==='self-status' && config.liveQuotaRefresh!==true)return {id,status:'unavailable',message:SELF_STATUS_SKIPPED};
  const blocked=id==='self-status' && key && roleContext?.provider?.activity?.restriction(key);
  if(blocked)return {id,status:'unavailable',message:blocked};
  permissions[id]='unknown';
  const permission=id==='usage'?'allowUsageCommand permission':id==='health'?'model access':'self:usage scope';
  const warning=(message:string):ReportCheck=>({id,status:'warning',message:id==='sessions'?`${message} ${attribution}`:message});
  try{
   const {payload}=await getGatewayJson(config,endpoints[id],key,fetchImpl,undefined,'',id==='self-usage'?'?range=1d':undefined);
   const root=asRecord(payload);
   if(root?.allowed===false){permissions[id]='denied';return warning(`Optional ${id} access refused; check the key and ${permission}.`);}
   if(!root || root.error)return warning(`Invalid ${id} response.`);
   let message:string;
   switch(id){
    case 'health':{
     const health=summarizeHealth(root.data,catalogIds,report);
     permissions.health='observed';
     return health;
    }
    case 'sessions':{
     const page=mapSessions(root,undefined,secrets);
     // Display can tolerate omitted pagination; authentication needs the entire first page.
     if(page.incomplete || page.total===undefined || page.limit===undefined || page.offset!==0
       || page.sessions.length!==Math.min(page.total,page.limit))return warning('Invalid sessions response.');
     message=`Agent-session endpoint available (self:usage). ${attribution} /omniroute usage sessions lists attributed sessions.`;
     break;
    }
    case 'self-usage':
     if(root.range!==undefined && root.range!=='1d')return warning('Invalid self-usage range.');
     mapSpend(root,'1d',secrets);
     message='Self-service usage endpoint available (self:usage). /omniroute usage spend reports key-scoped usage and cost by range.';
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
   permissions[id]='observed';
   return {id,status:'ok',message};
  }catch(error){
   const status=error instanceof GatewayError?error.status:undefined;
   if(status===401){
    rejected=true;
    permissions[id]='rejected';
    return warning(`Optional ${id} request rejected (HTTP 401).`);
   }
   if(status===403){
    permissions[id]='denied';
    const detail=error instanceof GatewayError && (error.serviceCode==='permission_denied' || error.serviceCode==='blocked_by_key_policy')
      ?`Optional ${id} access refused (HTTP 403 ${error.serviceCode}); check the key's ${permission}, connection allowlist, or quota scope.`
      :`Optional ${id} access refused (HTTP 403); check the key's ${permission}, connection allowlist, or quota scope.`;
    return warning(detail);
   }
   if(status===404)permissions[id]='not-found';
   if(status===404 && id==='self-usage')return {id,status:'unavailable',message:'Range-based spend unavailable (HTTP 404); check gateway support and the QUOTA_SELF_PANEL feature flag. Session and project spend use /me/sessions independently.'};
   if(status===404 && id==='sessions')return warning('Agent-session endpoint not found (HTTP 404); check proxy routing and OmniRoute 3.8.54+ support.');
   if(id==='health' && (status===404 || status===405 || status===501))return warning('Optional model health endpoint is unsupported; the basic catalog GET succeeded.');
   return warning(`Optional ${id} check failed${status?` (HTTP ${status})`:' or returned an invalid response'}.`);
  }
 }
 const checks=await Promise.all([probe('health'),probe('sessions'),probe('self-usage'),probe('usage'),probe('self-status')]);
 if(config.codexWebsockets===true){
  try{
   const ws=await probeCodexWebsocket(config,key,fetchImpl);
   const body=asRecord(ws.payload);
   const supported=body?.ok===true || body?.ready===true || body?.supported===true || body?.websocket===true || (!body?.error && body?.allowed!==false);
   checks.push({id:'codex-ws',status:supported?'ok':'warning',
    message:supported?'Codex Responses WebSocket handshake (/v1/ws?handshake=1) succeeded.':'Codex Responses WebSocket handshake did not confirm readiness.'});
  }catch(error){
   const failure=error instanceof GatewayError?error:undefined;
   const hint=failure?.status===403?`Gateway denied /v1/ws?handshake=1 (HTTP 403${failure.serviceCode?` ${failure.serviceCode}`:''}); check connection allowlist or key permissions.`:
    failure?.status===404?'Codex Responses WebSocket endpoint (/v1/ws?handshake=1) is unavailable on this gateway (HTTP 404).':
    `Codex Responses WebSocket handshake failed${failure?.status?` (HTTP ${failure.status})`:''}.`;
   checks.push({id:'codex-ws',status:'warning',message:hint});
  }
 }
 const authentication=validated?'A protected endpoint validated the bearer token.':'The catalog may be public; no protected endpoint confirmed the bearer token.';
 report.gateway.bearer=validated?(rejected?'mixed':'confirmed'):rejected?'rejected':'unconfirmed';
 report.checks.push({id:'authentication',status:validated && !rejected?'ok':'warning',message:authentication+(rejected?' An optional endpoint rejected the bearer (HTTP 401). Check the key; self-service endpoints can reject an environment-only key.':'')},...checks);
 return finish();
}
