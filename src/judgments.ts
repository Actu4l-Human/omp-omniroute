import type {ExtensionAPI,ProviderModelConfig} from '@oh-my-pi/pi-coding-agent';
import {PROVIDER,compileGlob,isModelId,positiveInt,type Config} from './catalog.ts';
import {getCatalogPages} from './catalog-pages.ts';
import {asRecord,GatewayError,safeLabel} from './gateway.ts';

export const judgmentProviders=[`${PROVIDER}-systemone`,`${PROVIDER}-decisions`] as const;

function isJudgeRow(row:Record<string,unknown>):boolean {
  if(row.api_format!=='systemone' && row.api_format!=='decisions')return false;
  return row.type===undefined || row.type==='decisions' ||
    (row.api_format==='systemone' && Array.isArray(row.supported_endpoints) && row.supported_endpoints.includes('decisions'));
}

async function fetchJudgeRows(config:Config,key:string|undefined,fetchImpl:typeof fetch,envKey?:string):Promise<unknown[]> {
  // Validate the shared catalog before filtering: a valid empty selection must clear the cached roster.
  const {payload,headers}=await getCatalogPages(config,key,fetchImpl,'judges',envKey,isJudgeRow);
  const status=headers.get('X-OmniRoute-Catalog-Status')?.trim().toLowerCase();
  const marker=headers.get('X-OmniRoute-Catalog')?.trim().toLowerCase();
  // Returning a partial roster would evict authorized last-good rows from OMP's cache.
  if(status==='partial'||status==='unavailable'||marker==='last-good'||marker==='stale'||marker==='build-timeout'){
    throw new GatewayError('OmniRoute decision catalog is incomplete','invalid-shape');
  }
  return payload.data;
}

export function registerJudgments(pi:ExtensionAPI,config:Config,fetchImpl:typeof fetch,envKey?:string):void {
  const include=config.include.map(compileGlob),exclude=config.exclude.map(compileGlob);
  // Both providers read the same catalog. Share only overlapping reads for the same resolved key.
  const pending=new Map<string|undefined,Promise<unknown[]>>();
  function discover(key:string|undefined){
    let request=pending.get(key);
    if(!request){
      request=fetchJudgeRows(config,key,fetchImpl,envKey).finally(()=>pending.delete(key));
      pending.set(key,request);
    }
    return request;
  }

  // OMP applies base URLs provider-wide. TypeSafe appends /v1/systemone; Decisions appends /decisions.
  for(const [provider,format,api,baseUrl] of [
    [judgmentProviders[0],'systemone','typesafe',config.baseUrl.replace(/\/v1$/,'')],
    [judgmentProviders[1],'decisions','openai-decisions',config.baseUrl],
  ] as const){
    const stateHint=format==='systemone'?' [state: nonempty string or record; wrap arrays in {items}]':'';
    pi.registerProvider(provider,{
      api,baseUrl,apiKey:'OMNIROUTE_API_KEY',authHeader:true,
      ...(format==='decisions'?{rules:{'judgment-questions-max':400}}:{}),
      async fetchDynamicModels(key){
        const rows=await discover(key);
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
          // Neither credits nor a same-ID chat rate is a judgment tariff. OMP requires numeric placeholders.
          models.push({id,name:`${safeLabel(row.name,id)}${stateHint} [price unknown]`,api,kind:'judge',input:['text'],
            reasoning:false,supportsTools:false,contextWindow,maxTokens:Math.min(positiveInt(row.max_output_tokens)??2048,contextWindow),
            cost:{input:0,output:0,cacheRead:0,cacheWrite:0}});
        }
        return models;
      },
    });
  }
}
