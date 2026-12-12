import type {ExtensionAPI,ProviderModelConfig} from '@oh-my-pi/pi-coding-agent';
import {PROVIDER,compileGlob,isModelId,positiveInt,type Config} from './catalog.ts';
import {getCatalogPages} from './catalog-pages.ts';
import {asRecord,GatewayError,safeLabel} from './gateway.ts';

async function fetchJudgeRows(config:Config,key:string|undefined,fetchImpl:typeof fetch,envKey?:string):Promise<unknown[]> {
  const {payload,headers}=await getCatalogPages(config,key,fetchImpl,'judges',envKey);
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
  for(const [format,api,baseUrl] of [
    ['systemone','typesafe',config.baseUrl.replace(/\/v1$/,'')],
    ['decisions','openai-decisions',config.baseUrl],
  ] as const){
    const stateHint=format==='systemone'?' [state: nonempty string or record; wrap arrays in {items}]':'';
    pi.registerProvider(`${PROVIDER}-${format}`,{
      api,baseUrl,apiKey:'OMNIROUTE_API_KEY',authHeader:true,
      async fetchDynamicModels(key){
        const rows=await discover(key);
        const seen=new Set<string>();
        const models:(ProviderModelConfig & {supportsTools:false})[]=[];
        for(const candidate of rows){
          const row=asRecord(candidate);
          if(!row || row.api_format!==format)continue;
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
