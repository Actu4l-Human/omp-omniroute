import type * as cascadeSdk from '@oh-my-pi/pi-catalog/compat/cascade';
import type {ExtensionAPI,ProviderConfig,ProviderModelConfig} from '@oh-my-pi/pi-coding-agent';
import {PROVIDER,compileGlob,positiveInt,type Config} from './catalog.ts';
import {isModelId} from './catalog-row.ts';
import {getCatalogPages} from './catalog-pages.ts';
import {asRecord,catalogAvailability,GatewayError,safeLabel} from './gateway.ts';
import {registerCompanion,sharedOwners} from './registration-owners.ts';
import {DECISIONS,decisionsSurvive,judgmentProviders,rememberJudgment} from './registry-guard.ts';

const decisionRules={
  'judgment-questions-max':400,
  'judgment-image-input':{
    'mime-types':'image/png,image/jpeg,image/webp',
    'max-count':8,
    'max-bytes':1536*1024,
    // 2 MiB decoded is under 2.67 MiB in base64 plus per-image padding and
    // framing. OmniRoute enforces 4 MiB on the full JSON, including text/questions.
    'max-total-bytes':2*1024*1024,
  },
};
const watched=sharedOwners('decisionRules',()=>new WeakMap<object,()=>void>());

// Runtime rules are shared across registries. A new judge snapshots the cap
// immediately, before asynchronous mirror notifications can repair a clear.
function watchDecisions(cascade:typeof cascadeSdk):()=>void {
  const table=cascade.setRuntimeProviderRule;
  const existing=watched.get(table);
  if(existing)return existing;
  const target={provider:DECISIONS,api:'openai-decisions',model:'',class:'',reasoning:true};
  let installed=false;
  // One repair callback per SDK rule table, shared across attachment cycles.
  function restore() {
    if(installed)return;
    // Taking a mirror snapshot can flush pending listeners. Never replace
    // another provider rule, even one that only sets wire or thinking directives.
    const {catalog,wire,thinking}=cascade.resolveCascade(target);
    if(!Object.keys(catalog).length && !Object.keys(wire).length && !Object.keys(thinking).length)table(DECISIONS,decisionRules);
  }
  watched.set(table,restore);
  cascade.onCascadeRulesChange(()=>{
    const cap=cascade.resolveCascadeCatalogAxis(target,'judgmentQuestionsMax');
    if(cap===decisionRules['judgment-questions-max']){installed=true;return;}
    if(!installed)return;
    installed=false;
    if(decisionsSurvive(restore) && cap===undefined)restore();
  });
  return restore;
}

const DREX_IDS=new Set(['nace/drex-max-v1.2','nace/drex-max-finance','nace/drex-v2.0','nace/drex-max-v1.1']);
const LUNAROUTE_VISION_IDS=new Set(['lunaroute/clef-flash','lunaroute/djev','lr/clef-flash','lr/djev']);

function nonnegative(value:unknown):number|undefined {
  if(typeof value!=='number' && (typeof value!=='string' || !/^\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(value)))return;
  const n=Number(value);
  return Number.isFinite(n) && n>=0?n:undefined;
}
function judgeRate(pricing:Record<string,unknown>,perMillion:string,perToken:string):number|undefined {
  const direct=nonnegative(pricing[perMillion]);
  if(direct!==undefined)return direct;
  const fallback=nonnegative(pricing[perToken]);
  const converted=fallback===undefined?undefined:fallback*1e6;
  return converted!==undefined && Number.isFinite(converted)?converted:undefined;
}
function judgePricing(row:Record<string,unknown>):{cost:{input:number;output:number;cacheRead:number;cacheWrite:number};tag:string} {
  const owner=typeof row.owned_by==='string'?row.owned_by.trim().toLowerCase():'';
  const creditMetered=owner==='kiro' || owner==='kr';
  const pricing=creditMetered?undefined:asRecord(row.pricing);
  const variable=owner==='combo' || pricing?.variable===true || pricing?.type==='variable';
  if(pricing && !variable){
    const input=judgeRate(pricing,'input','prompt');
    const output=judgeRate(pricing,'output','completion');
    if(input!==undefined && output!==undefined){
      const cacheRead=judgeRate(pricing,'cached','input_cache_read')??input;
      const cacheWrite=judgeRate(pricing,'cache_creation','input_cache_write')??input;
      return {cost:{input,output,cacheRead,cacheWrite},tag:''};
    }
  }
  return {
    cost:{input:0,output:0,cacheRead:0,cacheWrite:0},
    tag:variable?' [price variable]':` [price unknown]${creditMetered?' [credit-metered]':''}`,
  };
}
function isOllamaCloudModel(bare:string):boolean {
  return bare==='clef' || bare==='nimble' || bare.startsWith('clef-2:');
}
function isOllamaSystemOne(id:string,row:Record<string,unknown>):boolean {
  if(id.startsWith('ollama-local/'))return true;
  if(id.startsWith('ollama/') || id.startsWith('ollama-cloud/'))return isOllamaCloudModel(id.slice(id.indexOf('/')+1));
  return (row.owned_by==='ollama' || row.owned_by==='ollama-cloud') && isOllamaCloudModel(id);
}

// OMP's runtime batch rules apply to the entire provider, not individual judges.
function systemOneHint(id:string,row:Record<string,unknown>):string {
  if(row.custom===true || row.owned_by!==undefined && row.owned_by!==id.split('/',1)[0])return '';
  switch(id){
    case 'aisenseapi/clef':
    case 'aisenseapi/nimble':return ' [max 4 questions, 8 KiB]';
    case 'aisenseapi/tev1':return ' [max 4 questions, 3 KiB]';
    case 'eu-jev/eu-jeff-latest':
    case 'eu-jev/eu-jeff-1.0.0':return ' [retries may be billed]';
    default:return '';
  }
}

function isJudgeRow(row:Record<string,unknown>):boolean {
  if(row.api_format!=='systemone' && row.api_format!=='decisions')return false;
  return row.type===undefined || row.type==='decisions' ||
    (row.api_format==='systemone' && Array.isArray(row.supported_endpoints) && row.supported_endpoints.includes('decisions'));
}

async function fetchJudgeRows(config:Config,key:string|undefined,fetchImpl:typeof fetch,envKey:string|undefined,
  signal:AbortSignal,beforeNextPage:()=>void):Promise<unknown[]> {
  // Validate the shared catalog before filtering: a valid empty selection must clear the cached roster.
  const {payload,headers}=await getCatalogPages(config,key,fetchImpl,'judges',envKey,{usableRow:isJudgeRow,signal,beforeNextPage});
  // Returning a partial roster would evict authorized last-good rows from OMP's cache.
  if(catalogAvailability(headers)!=='unmarked'){
    throw new GatewayError('OmniRoute decision catalog is incomplete','invalid-shape');
  }
  return payload.data;
}

export async function registerJudgments(pi:ExtensionAPI,config:Config,fetchImpl:typeof fetch,envKey?:string,oauth?:ProviderConfig['oauth']):Promise<void> {
  // Node adapters have no OMP dispatcher; standalone builds may omit the subpath.
  const cascade=process.versions.bun?await import('@oh-my-pi/pi-catalog/compat/cascade').catch((error:unknown)=>{
    if((error as NodeJS.ErrnoException)?.code!=='ERR_MODULE_NOT_FOUND')throw error;
  }):undefined;
  const restore=cascade?watchDecisions(cascade):undefined;
  const include=config.include.map(compileGlob),exclude=config.exclude.map(compileGlob);
  // Both providers read the same catalog. Share only overlapping reads for the same resolved key.
  const disabledError=()=>new GatewayError('OmniRoute judgment discovery is disabled','cancelled');
  const pending=new Map<string|undefined,{rows:Promise<unknown[]>;checks:Set<()=>boolean>;controller:AbortController}>();
  function authorized(checks:Set<()=>boolean>):boolean {
    for(const blocked of checks)if(!blocked())return true;
    return false;
  }
  function discover(key:string|undefined,disabled:()=>boolean){
    const request=pending.get(key);
    if(request){
      request.checks.add(disabled);
      return request.rows;
    }
    // Only a still-enabled participant can authorize the next shared GET.
    const checks=new Set([disabled]);
    const controller=new AbortController();
    const rows=fetchJudgeRows(config,key,fetchImpl,envKey,controller.signal,()=>{
      if(!authorized(checks))throw disabledError();
    }).finally(()=>{
      if(pending.get(key)?.controller===controller)pending.delete(key);
    });
    pending.set(key,{rows,checks,controller});
    return rows;
  }

  // OMP applies base URLs provider-wide. TypeSafe appends /v1/systemone; Decisions appends /decisions.
  for(const [provider,format,api,baseUrl] of [
    [judgmentProviders[0],'systemone','typesafe',config.baseUrl.replace(/\/v1$/,'')],
    [judgmentProviders[1],'decisions','openai-decisions',config.baseUrl],
  ] as const){
    // OMP shows this name in its pickers. The full rule lives in docs/configuration.md.
    const stateHint=format==='systemone'?' [state: string or object]':'';
    let generation=0;
    const registration:ProviderConfig={
      api,baseUrl,authHeader:true,
      ...(envKey?{apiKey:'OMNIROUTE_API_KEY'}:oauth?{oauth:{...oauth,name:`${PROVIDER} · ${format==='systemone'?'System One':'Decisions'}`}}:{}),
      ...(format==='decisions'?{rules:decisionRules}:{}),
      async fetchDynamicModels(key){
        // An empty return would authoritatively evict OMP's last-good roster.
        const started=generation;
        if(disabled())throw disabledError();
        const rows=await discover(key,disabled);
        if(started!==generation || disabled())throw disabledError();
        const seen=new Set<string>();
        const models:(ProviderModelConfig & {supportsTools:false})[]=[];
        for(const candidate of rows){
          const row=asRecord(candidate);
          if(!row || row.api_format!==format || !isJudgeRow(row))continue;
          const id=row.id;
          if(!isModelId(id)||seen.has(id))continue;
          if(include.length && !include.some(pattern=>pattern.test(id)))continue;
          if(exclude.some(pattern=>pattern.test(id)))continue;
          seen.add(id);
          const context=positiveInt(row.context_length),input=positiveInt(row.max_input_tokens);
          const contextWindow=context && input?Math.min(context,input):context??input??8192;
          const drex=format==='systemone' && DREX_IDS.has(id);
          const ollama=format==='systemone' && isOllamaSystemOne(id,row);
          // OpenRouter System One rows use stencil-systemone for portable question-key remapping
          // and refusal decoding, but keep input:['text'] because OmniRoute's v1SystemOneSchema
          // rejects top-level array `state` (`image_url` parts) and strips `assets`/`images`.
          const openrouterSystemOne=format==='systemone' && id.startsWith('openrouter/') &&
            (row.owned_by===undefined || row.owned_by==='openrouter') && row.custom!==true;
          const caps=asRecord(row.capabilities);
          const advertisesVision=row.custom!==true && (Array.isArray(row.input_modalities)
            ? row.input_modalities.includes('image') && caps?.vision!==false
            : caps?.vision===true);
          const ollamaImages=ollama && advertisesVision;
          const lunarouteImages=format==='systemone' && (id.startsWith('lunaroute/') || id.startsWith('lr/')) &&
            (row.owned_by===undefined || row.owned_by==='lunaroute' || row.owned_by==='lr') && row.custom!==true &&
            caps?.vision!==false && (LUNAROUTE_VISION_IDS.has(id)
              ? row.input_modalities===undefined || Array.isArray(row.input_modalities) && row.input_modalities.includes('image')
              : advertisesVision);
          const geminiImages=format==='systemone' && (id==='gemini/gemini-decision-1' || id==='gemini/gemini-decision-2') &&
            (row.owned_by===undefined || row.owned_by==='gemini') && row.custom!==true &&
            caps?.vision!==false && (row.input_modalities===undefined ||
              Array.isArray(row.input_modalities) && row.input_modalities.includes('image'));
          const images=format==='decisions' && (id==='openai/gpt-6-luna' || id==='gpt-6-luna') &&
            (row.owned_by===undefined || row.owned_by==='openai') && row.custom!==true &&
            caps?.vision!==false && (row.input_modalities===undefined ||
              Array.isArray(row.input_modalities) && row.input_modalities.includes('image'));
          const {cost,tag}=judgePricing(row);
          const hint=format==='systemone'?systemOneHint(id,row):'';
          models.push({id,name:`${safeLabel(row.name,id)}${hint}${stateHint}${tag}`,
            api:drex?'nace-systemone':ollama?'ollama-systemone':openrouterSystemOne?'stencil-systemone':api,
            kind:'judge',
            input:images||ollamaImages||lunarouteImages||geminiImages?['text','image']:['text'],
            reasoning:false,supportsTools:false,contextWindow,maxTokens:Math.min(positiveInt(row.max_output_tokens)??2048,contextWindow),
            cost});
        }
        return models;
      },
    };
    // A surviving judge may still need the shared reader. A reattachment
    // must not revive the retired participant or join an aborted request.
    const disabled=rememberJudgment(pi,provider,registration.fetchDynamicModels!,()=>{
      generation++;
      for(const [key,read] of pending){
        if(!read.checks.delete(disabled))continue;
        try {if(authorized(read.checks))continue;}
        catch { /* Unreadable host settings cannot keep an authenticated read alive. */ }
        pending.delete(key);
        read.controller.abort();
      }
    },format==='decisions'?restore:undefined);
    registerCompanion(pi,provider,registration);
  }
}
