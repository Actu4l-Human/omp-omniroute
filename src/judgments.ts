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
    const stateHint=format==='systemone'?' [state: nonempty string or record; wrap arrays in {items}]':'';
    let generation=0;
    const registration:ProviderConfig={
      api,baseUrl,authHeader:true,
      ...(envKey || !oauth?{apiKey:'OMNIROUTE_API_KEY'}:{oauth:{...oauth,name:`${PROVIDER} · ${format==='systemone'?'System One':'Decisions'}`}}),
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
          const drex=format==='systemone' && (id==='nace/drex-max-v1.2' || id==='nace/drex-max-finance');
          const ollama=format==='systemone' && id.startsWith('ollama-local/');
          const ollamaImages=ollama && row.custom!==true && (Array.isArray(row.input_modalities)
            ? row.input_modalities.includes('image') && asRecord(row.capabilities)?.vision!==false
            : asRecord(row.capabilities)?.vision===true);
          const images=format==='decisions' && (id==='openai/gpt-6-luna' || id==='gpt-6-luna') &&
            (row.owned_by===undefined || row.owned_by==='openai') && row.custom!==true &&
            asRecord(row.capabilities)?.vision!==false && (row.input_modalities===undefined ||
              Array.isArray(row.input_modalities) && row.input_modalities.includes('image'));
          // Neither credits nor a same-ID chat rate is a judgment tariff. OMP requires numeric placeholders.
          models.push({id,name:`${safeLabel(row.name,id)}${stateHint} [price unknown]`,api:drex?'nace-systemone':ollama?'ollama-systemone':api,kind:'judge',input:images||ollamaImages?['text','image']:['text'],
            reasoning:false,supportsTools:false,contextWindow,maxTokens:Math.min(positiveInt(row.max_output_tokens)??2048,contextWindow),
            cost:{input:0,output:0,cacheRead:0,cacheWrite:0}});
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
