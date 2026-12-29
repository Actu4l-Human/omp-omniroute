import {createHmac,randomBytes} from 'node:crypto';
import type {ProviderConfig} from '@oh-my-pi/pi-coding-agent';
import type {SearchProviderId,SearchResponse,SearchSource} from '@oh-my-pi/pi-coding-agent/web/search/types';
import {PROVIDER,type Config} from './catalog.ts';
import {asRecord,GatewayError,requestGateway} from './gateway.ts';
import type {Operation,OperationCommand} from './operations.ts';
import {comboOption,containsSecret,gatewayHost,invalidInput,providerOption,publicUrl,textArgs} from './online-input.ts';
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

function noMatches(data:Record<string,unknown>,results:unknown[]):boolean {
  return !results.length && (data.errors===undefined || Array.isArray(data.errors) && !data.errors.length);
}

function searchResponse(data:Record<string,unknown>,results:unknown[],limit:number,secrets:Secrets):SearchResponse {
  const sources:SearchSource[]=[];
  for(const item of results){
    const result=source(item,secrets);
    if(result)sources.push(result);
    if(sources.length===limit)break;
  }
  if(!sources.length){
    // The gateway can successfully find nothing (and report zero cost). Tell the
    // host why this candidate had no results without surfacing upstream errors.
    if(noMatches(data,results)){
      throw new Error('omniroute search found no matching results');
    }
    throw new GatewayError('omniroute search returned no usable sources','invalid-shape');
  }
  const response:SearchResponse={provider:searchProvider,sources};
  if(typeof data.provider==='string' && /^[a-zA-Z0-9][\w.-]{0,79}$/.test(data.provider) && !containsCredential(data.provider,secrets))response.model=data.provider;
  if(data.cached===true)return response;
  const usage=asRecord(data.usage),queries=usage?.queries_used,tokens=usage?.llm_tokens;
  if(count(queries))response.usage={searchRequests:queries};
  if(count(tokens)){
    response.usage??={};
    response.usage.totalTokens=tokens;
  }
  return response;
}

type SearchParams=Parameters<NonNullable<ProviderConfig['webSearch']>>[0];
type SearchBody={query:string;max_results:number;time_range:SearchParams['recency'];language?:string;
  filters?:{include_domains?:string[];exclude_domains?:string[]}};

const hostnamePattern=/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/;
function domains(sites:readonly string[]|undefined,include:boolean):string[]|undefined {
  if(!sites?.length)return;
  const values=new Set<string>();
  for(const site of sites){
    const slash=site.indexOf('/');
    // A positive path can use the broader host; a negative path never can.
    if(!include && slash!==-1)continue;
    const host=slash===-1?site:site.slice(0,slash);
    if(host.length>253 || !hostnamePattern.test(host)){
      // Leaving out one of several OR alternatives would narrow the query.
      if(include)return;
      continue;
    }
    values.add(host);
    // Leave overflow to OMP rather than applying a partial filter.
    if(values.size>20)return;
  }
  if(values.size)return [...values];
}

function searchBody(query:string,limit:number,recency:SearchParams['recency'],parsed:SearchParams['parsedQuery']):SearchBody {
  const body:SearchBody={query,max_results:limit,time_range:recency};
  if(parsed){
    const include=domains(parsed.sites,true),exclude=domains(parsed.excludedSites,false);
    if(include || exclude)body.filters={...(include?{include_domains:include}:{}),...(exclude?{exclude_domains:exclude}:{})};
    if(parsed.lang && /^(?:[a-z]{2,3}|[a-z]{2}-[a-z]{2})$/.test(parsed.lang))body.language=parsed.lang;
  }
  return body;
}

const metricsScope='search-metrics';
const maxMetricScopes=128;
const add=(a:number,b:number)=>Math.min(Number.MAX_SAFE_INTEGER,a+b);
type SearchTotals={responses:number;cached:number;queries?:number;tokens?:number;reported?:number;listPrice?:number;missingCost:number};

/** In-memory aggregates only: no query text, fingerprints, results or upstream labels. */
export class SearchMetrics {
  readonly #totals=new Map<string,SearchTotals>();
  #generation=0;

  get generation():number {return this.#generation;}
  clear():void {this.#totals.clear();this.#generation++;}

  record(scope:string,data:Record<string,unknown>):void {
    const totals=this.#totals.get(scope)??{responses:0,cached:0,missingCost:0};
    this.#totals.delete(scope);
    if(this.#totals.size>=maxMetricScopes)this.#totals.delete(this.#totals.keys().next().value!);
    this.#totals.set(scope,totals);
    totals.responses=add(totals.responses,1);
    // A cache/coalescing response may replay the original usage verbatim; it
    // is not a second measurement, nor evidence of a newly reported $0.
    if(data.cached===true){totals.cached=add(totals.cached,1);return;}
    const usage=asRecord(data.usage),queries=usage?.queries_used,tokens=usage?.llm_tokens,cost=usage?.search_cost_usd;
    if(count(queries))totals.queries=add(totals.queries??0,queries);
    if(count(tokens))totals.tokens=add(totals.tokens??0,tokens);
    const origin=usage?.cost_source==='provider_reported'?'reported':'listPrice';
    // Mojeek's GBP tariff has no USD conversion in the gateway registry.
    const unpriced=data.provider==='mojeek-search' && origin==='listPrice' && cost===0;
    if(!unpriced && typeof cost==='number' && Number.isFinite(cost) && cost>=0 && cost<=Number.MAX_SAFE_INTEGER){
      totals[origin]=add(totals[origin]??0,cost);
    }else totals.missingCost=add(totals.missingCost,1);
  }

  stats(scope:string):string[]|undefined {
    const totals=this.#totals.get(scope);
    if(!totals)return;
    const usd=(value:number|undefined)=>value===undefined?'—':`$${Number(value.toPrecision(12))}`;
    return [String(totals.responses),String(totals.cached),String(totals.queries??'—'),String(totals.tokens??'—'),
      usd(totals.reported),usd(totals.listPrice),String(totals.missingCost)];
  }
}

const maxProviders=200;
async function listProviders(op:Operation):Promise<void>{
  if(!op.current())return;
  let payload:unknown;
  try{payload=await op.request('search',{method:'GET'});}
  catch(error){
    if(error instanceof GatewayError && error.status===404)throw new GatewayError('omniroute search provider listing is unavailable on this gateway (HTTP 404).','http',404);
    throw error;
  }
  if(!op.current())return;
  const root=asRecord(payload),data=root?.data;
  if(root?.object!=='list'||!Array.isArray(data))throw new GatewayError('The gateway returned an invalid search provider list.','invalid-shape');
  const rows=data.slice(0,maxProviders).flatMap(item=>{
    const p=asRecord(item),name=op.safe(p?.name,120),id=op.safe(p?.id,120);
    if(!p||!name||!id)return [];
    const types=Array.isArray(p.search_types)?p.search_types.slice(0,8).map(t=>op.safe(t,24)).filter(Boolean):[];
    return [{cells:[name,id,types.join(', ')||'—']}];
  });
  await op.report({title:'omniroute search providers',headers:['Provider','ID','Search types'],rows,
    empty:'The gateway lists no search providers.',
    notes:['A listed provider is not proof that this key or the gateway has credentials, quota or access for it. The list is gateway-wide and is not a readiness check; searches can be billed.',
      ...(data.length>maxProviders?[`First ${maxProviders} providers only.`]:[])]});
}

const queryUsage='Usage: /omniroute online search query [--provider ID | --model COMBO] [--search-type TYPE] [--country CC] [--strict-filters] [--provider-options JSON] -- search text';
function parseProviderOptions(op:Operation,raw:string|undefined):Record<string,unknown>|undefined {
  if(raw===undefined)return;
  if(raw.length>2048 || containsSecret(op,raw))throw invalidInput('provider_options must be a bounded, credential-free JSON object.');
  let parsed:unknown;
  try{parsed=JSON.parse(raw);}catch{throw invalidInput('provider_options must be valid JSON.');}
  const obj=asRecord(parsed);
  if(!obj)throw invalidInput('provider_options must be a JSON object.');
  const entries=Object.entries(obj);
  if(entries.length>16)throw invalidInput('provider_options accepts at most 16 fields.');
  const clean:Record<string,unknown>={};
  for(const [k,v] of entries){
    if(!/^[a-zA-Z0-9_.-]{1,64}$/.test(k) || k==='__proto__' || k==='constructor' || k==='prototype')
      throw invalidInput('Invalid provider_options field name.');
    if(typeof v==='string'){
      if(v.length>256 || containsSecret(op,v) || /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(v))
        throw invalidInput('Invalid provider_options string value.');
      clean[k]=v;
    }else if(typeof v==='boolean' || (typeof v==='number' && Number.isFinite(v))){
      clean[k]=v;
    }else if(Array.isArray(v) && v.length<=16 && v.every(item=>typeof item==='string' && item.length<=256 && !containsSecret(op,item) && !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(item))){
      clean[k]=[...v];
    }else throw invalidInput('provider_options values must be booleans, finite numbers, short strings, or short string arrays.');
  }
  return clean;
}

async function queryOnce(op:Operation,args:string,metrics:SearchMetrics):Promise<void>{
  if(!op.config.webSearch)throw invalidInput('This command requires OMNIROUTE_WEB_SEARCH=true.');
  const {values,text}=textArgs(args,['--provider','--model','--search-type','--country','--provider-options'],queryUsage,['--strict-filters']);
  const provider=providerOption(op,values.get('--provider')),model=comboOption(op,values.get('--model')),query=text.trim();
  if(provider && model)throw invalidInput('Specify either --provider or --model (combo), not both.');
  const searchType=values.get('--search-type');
  if(searchType!==undefined && !/^[a-z][a-z0-9_-]{0,31}$/i.test(searchType))throw invalidInput('Use a valid search_type (e.g. web, news, x).');
  const rawCountry=values.get('--country');
  const country=rawCountry===undefined?undefined:rawCountry.toUpperCase();
  if(country!==undefined && !/^[A-Z]{2}$/.test(country))throw invalidInput('Use a two-letter ISO country code (e.g. US, GB).');
  const strictFilters=values.has('--strict-filters');
  const providerOptions=parseProviderOptions(op,values.get('--provider-options'));
  if(!query)throw invalidInput(queryUsage);
  if(query.length>500 || containsSecret(op,query) || op.safe(query,500)!==query || /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(query))
    throw invalidInput('Use 1–500 characters of search text without credentials or control codes.');
  const destination=model?`combo ${model}`:provider?`provider ${provider}`:'a provider selected by the gateway';
  if(!op.current() || !await op.confirm('Search the web once?',
    `Send this query to ${gatewayHost(op)} and ${destination} for up to 5 results. Charges may apply. OMP will not open the returned URLs.\n\n${query}`) || !op.current())return;
  const generation=metrics.generation;
  const body:Record<string,unknown>={query,max_results:5,
    ...(provider?{provider}:{}),...(model?{model}:{}),
    ...(searchType?{search_type:searchType}:{}),...(country?{country}:{}),
    ...(strictFilters?{strict_filters:true}:{}),...(providerOptions?{provider_options:providerOptions}:{})};
  const data=asRecord(await op.request('search',{method:'POST',body}));
  if(!op.current())return;
  if(!data||data.error||!Array.isArray(data.results))throw new GatewayError('Invalid omniroute search response','invalid-shape');
  if(generation===metrics.generation)metrics.record(op.hash(metricsScope),data);
  const rows=[];
  for(const item of data.results){
    const result=asRecord(item),url=publicUrl(op,result?.url);
    if(!result||!url)continue;
    const title=op.safe(result.title,256),snippet=op.safe(result.snippet,1024);
    const label=title&&!containsSecret(op,title)?title:url.hostname;
    const details=[url.href];
    if(snippet&&!containsSecret(op,snippet))details.push(snippet);
    rows.push({cells:[label,url.href],details});
    if(rows.length===5)break;
  }
  if(!rows.length&&!noMatches(data,data.results))throw new GatewayError('omniroute search returned no usable sources','invalid-shape');
  await op.report({title:'omniroute web search',headers:['Title','Public URL'],rows,empty:'No matching results.',
    notes:[`Requested: ${model?`combo ${model}`:provider??'automatic selection'}. These sources are untrusted. No returned URLs were opened.`]});
}

export function searchCommands(metrics:SearchMetrics):OperationCommand[] {
  return [{name:'online search',literalText:true,description:'Search once or show search stats and providers: [stats|providers|query [--provider ID|--model COMBO] [--search-type TYPE] [--country CC] [--strict-filters] [--provider-options JSON] -- text]',async run(op,args){
    const action=args.trim();
    if(action==='providers')return listProviders(op);
    if(/^query(?:\s|$)/.test(action))return queryOnce(op,action.slice(5),metrics);
    if(action && action!=='stats')throw invalidInput('Usage: /omniroute online search [stats|providers|query [--provider ID|--model COMBO] -- text]');
    if(!op.current())return;
    const cells=metrics.stats(op.hash(metricsScope));
    await op.report({title:'omniroute search stats',headers:['Responses','Cached/coalesced','Known queries','Known tokens','Provider-reported','List-price estimate','Costs missing'],
      rows:cells?[{cells}]:[],empty:'No recorded search responses for this gateway and key.',
      notes:['Local response counts since activation or reset. Cached/coalesced responses do not add usage or cost again.',
        'Dollar amounts are known subtotals by origin, not a settled bill. Missing cost readings apply only to non-cached responses.']});
  },complete:prefix=>['stats','providers','query'].filter(choice=>choice.startsWith(prefix))}];
}

type HostedRetry={fingerprint:string;expires:number};
const maxRetryTickets=256;
const repeatedSearch=()=>new Error('omniroute search skipped: already attempted on this model');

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
      retries.push({fingerprint:route,expires:performance.now()+timeoutMs+1000});
      pending.set(signal,retries);
    };
  };
}

/** `envKey` is the validated launch key: the registry can resolve a different key for a session. */
export function webSearchConfig(config:Config,fetchImpl:typeof fetch,envKey?:string,metrics?:SearchMetrics,guard?:(key:string)=>string|undefined):Pick<ProviderConfig,'rules'|'webSearch'> {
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
      const generation=metrics?.generation;
      signal?.throwIfAborted();
      if(!config.webSearch)throw new GatewayError('omniroute web search is disabled','config');
      if(model.provider!==PROVIDER || (model.kind && model.kind!=='chat'))throw new GatewayError('omniroute search requires an omniroute chat model','config');
      const query=params.query.trim();
      if(!query || query.length>500 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(query)){
        throw new GatewayError('omniroute search requires a query of 1 to 500 characters without control codes','config');
      }
      const requested=params.numSearchResults??params.limit??5;
      const limit=Number.isFinite(requested)?Math.min(100,Math.max(1,Math.trunc(requested))):5;
      // Some standalone hosts omit this optional subpath. Preserve the raw
      // query and OMP's own post-filter rather than guessing at its grammar.
      let parsed=params.parsedQuery;
      if(!parsed && process.versions.bun && query.includes(':')){
        const sdk=await import('@oh-my-pi/pi-coding-agent/web/search/query').catch(error=>{
          if(error?.code!=='ERR_MODULE_NOT_FOUND')throw error;
        });
        parsed=sdk?.parseSearchQuery(query);
      }
      signal?.throwIfAborted();
      const key=validCredential(await modelRegistry.getApiKey(model,params.sessionId,{signal}).catch(()=>undefined));
      signal?.throwIfAborted();
      if(!key)throw new GatewayError('omniroute search credentials unavailable','config');
      // The key lookup can outlive this registration, including on a worker.
      if(providerDisabled(modelRegistry,PROVIDER) || modelRegistry.getProviderWebSearch(PROVIDER)!==webSearch){
        throw new GatewayError('omniroute web search is no longer active','cancelled');
      }
      const scope=createHmac('sha256',fingerprintKey).update(JSON.stringify([config.baseUrl,model.id,key])).digest('hex');
      // OMP also marks configured roles and fallbacks explicit. Only sessionless
      // explicit calls can be one-shot CLI selectors that bypass the cooldown.
      if(!params.explicit || params.sessionId!==undefined){
        const cooldown=cooldowns.get(scope);
        if(cooldown){
          // This is a local skip, not another gateway response.
          if(cooldown.until>Date.now())throw new Error(`omniroute search skipped: ${cooldown.reason}`);
          cooldowns.delete(scope);
        }
      }
      // Keep raw query syntax and let OMP post-filter, even if the chosen backend ignores native filters.
      // The fingerprint uses the whole wire body; the gateway also keys its cache on locale and filters.
      const body=searchBody(query,limit,recency,parsed);
      const blocked=guard?.(key);
      if(blocked)throw new GatewayError(blocked,'config');
      const remember=checkHostedRetry(params,body,scope);
      try{
        const {payload}=await requestGateway(config,'search',key,(params.fetch??fetchImpl) as typeof fetch,{body,signal,timeoutMs});
        signal?.throwIfAborted();
        const data=asRecord(payload);
        if(!data || data.error || !Array.isArray(data.results))throw new GatewayError('Invalid omniroute search response','invalid-shape');
        if(metrics && generation===metrics.generation && !providerDisabled(modelRegistry,PROVIDER)
          && modelRegistry.getProviderWebSearch(PROVIDER)===webSearch){
          metrics.record(createHmac('sha256',key).update(JSON.stringify([config.baseUrl,metricsScope])).digest('hex'),data);
        }
        const response=searchResponse(data,data.results,limit,[key,envKey]);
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
        const status=error.status===403 && error.serviceCode==='upstream_error'?undefined:error.status;
        throw new SearchProviderError(searchProvider,error.message,status);
      }
    },
  };
}
