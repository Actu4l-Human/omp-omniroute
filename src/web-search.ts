import {createHmac,randomBytes} from 'node:crypto';
import type {ProviderConfig} from '@oh-my-pi/pi-coding-agent';
import type {SearchProviderId,SearchResponse,SearchSource} from '@oh-my-pi/pi-coding-agent/web/search/types';
import {PROVIDER,type Config} from './catalog.ts';
import {asRecord,GatewayError,requestGateway} from './gateway.ts';
import {containsCredential,redactCredentials,validCredential} from './redaction.ts';
import {providerDisabled} from './registry-guard.ts';

// OMP types only list built-in engines, but its presenter also displays extension provider IDs.
const searchProvider=PROVIDER as SearchProviderId;
const cooldownMs=5*60_000;
const maxCooldowns=256;

type Secrets=readonly (string|undefined)[];
// Removing display controls can reassemble a reflected credential.
const displayControls=/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g;

function text(value:unknown,limit:number,secrets:Secrets):string|undefined {
  if(typeof value!=='string')return undefined;
  return redactCredentials(value.replace(displayControls,''),secrets).slice(0,limit).trim() || undefined;
}

// Drop unsafe links rather than changing their destination. Check escapes
// without decoding the URL returned to the caller.
function unsafeUrl(url:string,secrets:Secrets):boolean {
  if(containsCredential(url.replace(displayControls,''),secrets))return true;
  if(!url.includes('%'))return false;
  try{return containsCredential(decodeURIComponent(url).replace(displayControls,''),secrets);}
  catch{return true;}
}

function source(value:unknown,secrets:Secrets):SearchSource|undefined {
  const row=asRecord(value);
  if(!row || typeof row.url!=='string' || row.url.length>4096 || !/^https?:\/\//i.test(row.url) || /[\s\\\x00-\x1f\x7f-\x9f]/.test(row.url))return;
  // As sent, then as normalized: either can carry a key the other does not.
  if(unsafeUrl(row.url,secrets))return;
  let url:URL;
  try{url=new URL(row.url);}catch{return;}
  if(url.username || url.password || (url.href!==row.url && unsafeUrl(url.href,secrets)))return;
  const snippet=text(row.snippet,1024,secrets),publishedDate=text(row.published_at,64,secrets);
  return {url:url.href,title:text(row.title,256,secrets)??url.hostname,...(snippet?{snippet}:{}),...(publishedDate?{publishedDate}:{})};
}

function count(value:unknown):value is number {
  return typeof value==='number' && Number.isSafeInteger(value) && value>=0;
}

function searchResponse(payload:unknown,limit:number,secrets:Secrets):SearchResponse {
  const data=asRecord(payload);
  if(!data || data.error || !Array.isArray(data.results))throw new GatewayError('Invalid OmniRoute search response','invalid-shape');
  const sources:SearchSource[]=[];
  for(const item of data.results){
    const result=source(item,secrets);
    if(result)sources.push(result);
    if(sources.length===limit)break;
  }
  if(!sources.length)throw new GatewayError('OmniRoute search returned no usable sources','invalid-shape');
  const response:SearchResponse={provider:searchProvider,sources};
  if(typeof data.provider==='string' && /^[a-zA-Z0-9][\w.-]{0,79}$/.test(data.provider) && !containsCredential(data.provider,secrets))response.model=data.provider;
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
const maxRetryTickets=256;
const repeatedSearch=()=>new Error('OmniRoute search skipped: already attempted on this model');

// Stock OMP deduplicates selectors before expanding web/hosted. Its direct
// chain shares one parsedQuery; webSearchOnMain copies that record and adds
// a fetch field, but preserves the signal.
function hostedRetryGuard(fingerprintKey:Buffer,defaultTimeoutMs:number){
  const direct=new WeakMap<NonNullable<SearchParams['parsedQuery']>,Set<string>>();
  const byInvocation=new Map<string,number>();
  const pending=new WeakMap<AbortSignal,HostedRetry[]>();
  return (params:SearchParams,body:SearchBody,scope:string)=>{
    const {parsedQuery,signal,sessionId,explicit,timeoutMs=defaultTimeoutMs}=params;
    const invocationId='invocationId' in params && typeof params.invocationId==='string' ? params.invocationId : undefined;
    if(!invocationId && (!parsedQuery || params.fetch || explicit===undefined))return;
    const route=createHmac('sha256',fingerprintKey).update(JSON.stringify([invocationId,sessionId,scope,body])).digest('hex');
    if(invocationId){
      const now=performance.now();
      if((byInvocation.get(route)??0)>now)throw repeatedSearch();
      byInvocation.delete(route);
      if(byInvocation.size>=maxRetryTickets)byInvocation.delete(byInvocation.keys().next().value!);
      byInvocation.set(route,now+timeoutMs+1000);
      return;
    }
    if(parsedQuery && !Object.hasOwn(params,'fetch')){
      let attempts=direct.get(parsedQuery);
      if(!attempts)direct.set(parsedQuery,attempts=new Set());
      if(attempts.has(route))throw repeatedSearch();
      attempts.add(route);
      return;
    }
    // A stock worker has no invocation identity. A signal can span independent
    // calls; correlate only one explicit failure with an automatic fallback.
    if(!signal)return;
    if(!explicit){
      const retries=pending.get(signal);
      if(!retries)return;
      const now=performance.now();
      const index=retries.findIndex(retry=>retry.fingerprint===route && retry.expires>now);
      if(index<0)return;
      retries.splice(index,1);
      if(!retries.length)pending.delete(signal);
      throw repeatedSearch();
    }
    return ()=>{
      const retries=pending.get(signal)??[];
      if(retries.length>=maxRetryTickets)retries.shift();
      // Another engine such as web/parallel can run before web/hosted.
      retries.push({fingerprint:route,expires:performance.now()+(params.timeoutMs??0)+1000});
      pending.set(signal,retries);
    };
  };
}

/** `envKey` is the validated launch key: the registry can resolve a different key for a session. */
export function webSearchConfig(config:Config,fetchImpl:typeof fetch,envKey?:string):Pick<ProviderConfig,'rules'|'webSearch'> {
  // RPC loses SearchProviderError identity. Keep the five-minute window scoped
  // to this registration, chat model and effective credential, not its session ID.
  const cooldowns=new Map<string,{until:number;reason:string}>();
  const fingerprintKey=randomBytes(32);
  const checkHostedRetry=hostedRetryGuard(fingerprintKey,config.timeoutMs);
  return {
    // This selects OMP's API-key availability check, not its OpenAI search transport.
    ...(config.webSearch?{rules:{'web-search':'openai'}}:{}),
    // Cached models retain their grounding flag. Without a hook OMP would send them to /responses.
    webSearch:async function webSearch(params){
      const {model,modelRegistry,signal,timeoutMs,recency}=params;
      signal?.throwIfAborted();
      if(!config.webSearch)throw new GatewayError('OmniRoute web search is disabled','config');
      if(model.provider!==PROVIDER || (model.kind && model.kind!=='chat'))throw new GatewayError('OmniRoute search requires an OmniRoute chat model','config');
      const query=params.query.trim();
      if(!query || query.length>500 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(query)){
        throw new GatewayError('OmniRoute search requires a query of 1 to 500 characters without control codes','config');
      }
      const requested=params.numSearchResults??params.limit??5;
      const limit=Number.isFinite(requested)?Math.min(100,Math.max(1,Math.trunc(requested))):5;
      const key=validCredential(await modelRegistry.getApiKey(model,params.sessionId,{signal}).catch(()=>undefined));
      signal?.throwIfAborted();
      if(!key)throw new GatewayError('OmniRoute search credentials unavailable','config');
      // The key lookup can outlive this registration, including on a worker.
      if(providerDisabled(modelRegistry,PROVIDER) || modelRegistry.getProviderWebSearch(PROVIDER)!==webSearch){
        throw new GatewayError('OmniRoute web search is no longer active','cancelled');
      }
      const scope=createHmac('sha256',fingerprintKey).update(JSON.stringify([config.baseUrl,model.id,key])).digest('hex');
      // OMP also marks configured roles and fallbacks explicit. Only sessionless
      // explicit calls can be one-shot CLI selectors that bypass the cooldown.
      if(!params.explicit || params.sessionId!==undefined){
        const cooldown=cooldowns.get(scope);
        if(cooldown){
          // This is a local skip, not another gateway response.
          if(cooldown.until>Date.now())throw new Error(`OmniRoute search skipped: ${cooldown.reason}`);
          cooldowns.delete(scope);
        }
      }
      // Gateway model names would select search combos, not the chat model that chose this hook.
      const body={query,max_results:limit,time_range:recency};
      const remember=checkHostedRetry(params,body,scope);
      try{
        const {payload}=await requestGateway(config,'search',key,(params.fetch??fetchImpl) as typeof fetch,{body,signal,timeoutMs});
        signal?.throwIfAborted();
        const response=searchResponse(payload,limit,[key,envKey]);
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
        if(!(error instanceof GatewayError) || error.code!=='http'){
          remember?.();
          throw error;
        }
        if(error.policyCode || error.status===429){
          cooldowns.delete(scope);
          if(cooldowns.size>=maxCooldowns)cooldowns.delete(cooldowns.keys().next().value!);
          cooldowns.set(scope,{until:Date.now()+cooldownMs,reason:error.policyCode?`budget denied (HTTP ${error.status})`:'rate-limited (429)'});
        }else remember?.();
        // A typed 429 would trigger OMP's broader model-wide cooldown, even
        // when the gateway rejected only this credential's legacy budget.
        if(error.policyCode && error.status===429)throw error;
        // OMP uses class identity for HTTP status and auth diagnostics. Node
        // adapters use the sanitized transport error instead of loading Bun's SDK.
        if(!process.versions.bun)throw error;
        const {SearchProviderError}=await import('@oh-my-pi/pi-coding-agent/web/search/types');
        signal?.throwIfAborted();
        throw new SearchProviderError(searchProvider,error.message,error.status);
      }
    },
  };
}
