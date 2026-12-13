import {createHash} from 'node:crypto';
import type {ProviderConfig} from '@oh-my-pi/pi-coding-agent';
import type {SearchProviderId,SearchResponse,SearchSource} from '@oh-my-pi/pi-coding-agent/web/search/types';
import {PROVIDER,type Config} from './catalog.ts';
import {asRecord,GatewayError,requestGateway} from './gateway.ts';

// OMP types only list built-in engines, but its presenter also displays extension provider IDs.
const searchProvider=PROVIDER as SearchProviderId;
const cooldownMs=5*60_000;
const maxCooldowns=256;

function text(value:unknown,limit:number):string|undefined {
  if(typeof value!=='string')return undefined;
  return value.slice(0,limit).replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g,'').trim() || undefined;
}

function source(value:unknown):SearchSource|undefined {
  const row=asRecord(value);
  if(!row || typeof row.url!=='string' || row.url.length>4096 || !/^https?:\/\//i.test(row.url) || /[\s\\\x00-\x1f\x7f-\x9f]/.test(row.url))return;
  let url:URL;
  try{url=new URL(row.url);}catch{return;}
  if(url.username || url.password)return;
  const snippet=text(row.snippet,1024),publishedDate=text(row.published_at,64);
  return {url:url.href,title:text(row.title,256)??url.hostname,...(snippet?{snippet}:{}),...(publishedDate?{publishedDate}:{})};
}

function count(value:unknown):value is number {
  return typeof value==='number' && Number.isSafeInteger(value) && value>=0;
}

function searchResponse(payload:unknown,limit:number):SearchResponse {
  const data=asRecord(payload);
  if(!data || data.error || !Array.isArray(data.results))throw new GatewayError('Invalid OmniRoute search response','invalid-shape');
  const sources:SearchSource[]=[];
  for(const item of data.results){
    const result=source(item);
    if(result)sources.push(result);
    if(sources.length===limit)break;
  }
  if(!sources.length)throw new GatewayError('OmniRoute search returned no usable sources','invalid-shape');
  const response:SearchResponse={provider:searchProvider,sources};
  if(typeof data.provider==='string' && /^[a-zA-Z0-9][\w.-]{0,79}$/.test(data.provider))response.model=data.provider;
  const usage=asRecord(data.usage),queries=usage?.queries_used,tokens=usage?.llm_tokens;
  if(count(queries))response.usage={searchRequests:queries};
  if(count(tokens)){
    response.usage??={};
    response.usage.totalTokens=tokens;
  }
  return response;
}

type SearchParams=Parameters<NonNullable<ProviderConfig['webSearch']>>[0];
type SearchBody={query:string;max_results:number;time_range:SearchParams['recency']};
type HostedRetry={fingerprint:string;expires:number};

// OMP deduplicates selectors before expanding web/hosted. Its direct chain shares
// one parsedQuery. webSearchOnMain copies that record and always adds a fetch
// field, but preserves the signal. No tool-call ID crosses the provider boundary.
function hostedRetryGuard(){
  const direct=new WeakMap<NonNullable<SearchParams['parsedQuery']>,Set<string>>();
  const pending=new WeakMap<AbortSignal,HostedRetry[]>();
  return (params:SearchParams,body:SearchBody)=>{
    const {parsedQuery,signal,sessionId,model,explicit}=params;
    if(!parsedQuery || params.fetch || explicit===undefined)return;
    if(!Object.hasOwn(params,'fetch')){
      // The query is fixed for this invocation. Model and session select the
      // credential; neither thinking nor explicitness changes the POST.
      const route=JSON.stringify([sessionId,model.id,body.max_results,body.time_range]);
      const attempts=direct.get(parsedQuery);
      if(attempts?.has(route))throw new Error('OmniRoute search skipped: already attempted on this model');
      return ()=>{
        if(attempts)attempts.add(route);
        else direct.set(parsedQuery,new Set([route]));
      };
    }
    // RPC can share a signal across identical independent calls. Only correlate
    // an explicit failure with an automatic fallback, never another explicit call.
    if(!signal || (!explicit && !pending.has(signal)))return;
    const fingerprint=createHash('sha256').update(JSON.stringify([sessionId,model.id,body])).digest('hex');
    if(!explicit){
      const retries=pending.get(signal)!;
      const index=retries.findIndex(retry=>retry.fingerprint===fingerprint && retry.expires>performance.now());
      if(index<0)return;
      retries.splice(index,1);
      if(!retries.length)pending.delete(signal);
      throw new Error('OmniRoute search skipped: already attempted on this model');
    }
    // Keep one ticket per failed attempt, never the query, response or key.
    return ()=>{
      const retries=pending.get(signal)??[];
      if(retries.length>=256)retries.shift();
      // The default web/parallel candidate can run before web/hosted.
      const expires=performance.now()+(params.timeoutMs??0)+1000;
      retries.push({fingerprint,expires});
      pending.set(signal,retries);
    };
  };
}

export function webSearchConfig(config:Config,fetchImpl:typeof fetch):Pick<ProviderConfig,'rules'|'webSearch'> {
  // Mirrored calls run here, but RPC loses SearchProviderError identity in the worker.
  // Mirror OMP's five-minute window within this registration, never across gateways.
  const rateLimitedUntil=new Map<string,number>();
  const checkHostedRetry=hostedRetryGuard();
  return {
    // This selects OMP's API-key availability check, not its OpenAI search transport.
    ...(config.webSearch?{rules:{'web-search':'openai'}}:{}),
    // Cached models retain their grounding flag. Without a hook OMP would send them to /responses.
    async webSearch(params){
      const {model,signal,timeoutMs,recency}=params;
      signal?.throwIfAborted();
      if(!config.webSearch)throw new GatewayError('OmniRoute web search is disabled','config');
      if(model.provider!==PROVIDER || (model.kind && model.kind!=='chat'))throw new GatewayError('OmniRoute search requires an OmniRoute chat model','config');
      const query=params.query.trim();
      if(!query || query.length>500 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(query)){
        throw new GatewayError('OmniRoute search requires a query of 1 to 500 characters without control codes','config');
      }
      // OMP also marks configured roles and fallbacks explicit. Only sessionless
      // explicit calls can be one-shot CLI selectors that bypass the cooldown.
      if(!params.explicit || params.sessionId!==undefined){
        const until=rateLimitedUntil.get(model.id);
        if(until!==undefined){
          // A local skip is not another HTTP 429: don't restart OMP's cooldown.
          if(until>Date.now())throw new Error('OmniRoute search skipped: rate-limited (429)');
          rateLimitedUntil.delete(model.id);
        }
      }
      const requested=params.numSearchResults??params.limit??5;
      const limit=Number.isFinite(requested)?Math.min(100,Math.max(1,Math.trunc(requested))):5;
      // A retained hosted model can outlive provider enablement, including on a worker.
      const key=await params.modelRegistry.getApiKey(model,params.sessionId,{signal}).catch(()=>undefined);
      signal?.throwIfAborted();
      if(!key)throw new GatewayError('OmniRoute search credentials unavailable','config');
      // Gateway model names would select search combos, not the chat model that chose this hook.
      const body={query,max_results:limit,time_range:recency};
      const remember=checkHostedRetry(params,body);
      try{
        const {payload}=await requestGateway(config,'search',key,(params.fetch??fetchImpl) as typeof fetch,{body,signal,timeoutMs});
        signal?.throwIfAborted();
        const response=searchResponse(payload,limit);
        // The host retries a valid response if its scope filter removes every source.
        if(remember && params.parsedQuery?.hasConstraints){
          // Load OMP's Bun-only SDK inside the hook, not at Node adapter startup.
          const {applyQueryConstraints}=await import('@oh-my-pi/pi-coding-agent/web/search/query');
          signal?.throwIfAborted();
          if(!applyQueryConstraints(response.sources,params.parsedQuery).sources.length)remember();
        }
        return response;
      }catch(error){
        signal?.throwIfAborted();
        if(!(error instanceof GatewayError) || error.status!==429)remember?.();
        if(!(error instanceof GatewayError) || error.code!=='http')throw error;
        if(error.status===429){
          rateLimitedUntil.delete(model.id);
          if(rateLimitedUntil.size>=maxCooldowns)rateLimitedUntil.delete(rateLimitedUntil.keys().next().value!);
          rateLimitedUntil.set(model.id,Date.now()+cooldownMs);
        }
        // OMP checks class identity for cooldowns; its Bun module cannot load at Node adapter startup.
        const {SearchProviderError}=await import('@oh-my-pi/pi-coding-agent/web/search/types');
        signal?.throwIfAborted();
        throw new SearchProviderError(searchProvider,error.message,error.status);
      }
    },
  };
}
