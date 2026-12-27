import {isReplayedRequest} from './context-metrics.ts';
import {sessionTag,suppliedTokenValue,type RequestRecord} from './telemetry.ts';

function isFailed(record:RequestRecord):boolean {
  return record.outcome==='error'||record.outcome==='aborted'||(record.status??0)>=400;
}

type CostBreakdown={reported:{count:number;usd?:number};estimated:{count:number;usd?:number};unknown:number};
const addCounts=(target:Record<string,number>,source:Record<string,number|undefined>)=>{
  for(const [name,count] of Object.entries(source))if(count!==undefined)target[name]=(target[name]??0)+count;
};

/** Also handles older groups that omitted `unpriced` when no amount was known. */
export function unpricedDiscards(group:RequestRecord['discardedAttempts']):number {
  return group===undefined?0:group.reportedUsd===undefined?group.count:group.unpriced??0;
}

/** Roll up only caller-selected local records; never treat retry notifications, estimates, or savings as extra charges. */
export function summarizeRequests(rows:readonly RequestRecord[]) {
  const cache:{hits:number;misses:number;bypassed:number;ineligible:number;unknown:number;readTokens:number;readObservations:number;
    writeTokens:number;writeObservations:number;estimatedReadTokens?:number;estimatedReadObservations?:number;
    estimatedWriteTokens?:number;estimatedWriteObservations?:number;
    savedUsd?:number;savingsObservations:number;savedTokens?:number;syntheticLatency?:number;promptCompactions?:number;oneHourWriteObservations?:number}=
    {hits:0,misses:0,bypassed:0,ineligible:0,unknown:0,readTokens:0,readObservations:0,writeTokens:0,writeObservations:0,savingsObservations:0};
  const providerLatches:Record<string,number>={};
  const retries={count:0,requests:0,delayMs:0,reasons:{} as Record<string,number>};
  const delivered:CostBreakdown={reported:{count:0},estimated:{count:0},unknown:0};
  const failedFinal:CostBreakdown={reported:{count:0},estimated:{count:0},unknown:0};
  const discarded:{count:number;reasons:Record<string,number>;tokens:number;reportedCount:number;reportedUsd?:number;unpriced:number}=
    {count:0,reasons:{},tokens:0,reportedCount:0,unpriced:0};
  let failedRequests=0,failedAttempts=0;
  let droppedFields:{responses:number;count:number;omitted:number}|undefined;
  for(const row of rows){
    const failed=isFailed(row);
    if(failed)failedRequests++;
    failedAttempts+=row.failedAttempts??0;
    const final=failed?failedFinal:delivered;
    const {source,usd}=row.cost;
    const semanticHit=row.cacheStatus==='hit'||row.cacheHit===true;
    if(source==='unknown'||usd===undefined||row.idempotentReplay||semanticHit&&row.reportedCostSource!=='cache-hit')final.unknown++;
    else {
      const bucket=final[source];
      bucket.count++;
      bucket.usd=(bucket.usd??0)+usd;
    }
    if(semanticHit){
      cache.hits++;
      if(row.cacheSavedTokens!==undefined)cache.savedTokens=(cache.savedTokens??0)+row.cacheSavedTokens;
      if(row.cacheSyntheticLatency)cache.syntheticLatency=(cache.syntheticLatency??0)+1;
    }else if(row.cacheStatus==='bypass')cache.bypassed++;
    else if(row.cacheStatus==='ineligible')cache.ineligible++;
    else if(row.cacheStatus==='miss'||row.cacheHit===false)cache.misses++;
    else cache.unknown++;
    // Semantic cache hits replay prior token counters; do not count them as
    // fresh upstream prompt-cache reads/writes. Unknown gateway status can
    // still have observed prompt-cache counters on the final attempt.
    if(!isReplayedRequest(row)){
      if(row.promptCompacted)cache.promptCompactions=(cache.promptCompactions??0)+1;
      if(row.cacheWrite1hTokens)cache.oneHourWriteObservations=(cache.oneHourWriteObservations??0)+1;
      const cacheRead=suppliedTokenValue(row,'cacheRead'),cacheWrite=suppliedTokenValue(row,'cacheWrite');
      const readSource=row.tokenSources?.cacheRead,writeSource=row.tokenSources?.cacheWrite;
      if(cacheRead!==undefined&&readSource!=='unknown'){
        if(readSource==='estimated'){
          cache.estimatedReadObservations=(cache.estimatedReadObservations??0)+1;
          cache.estimatedReadTokens=(cache.estimatedReadTokens??0)+cacheRead;
        }else{cache.readObservations++;cache.readTokens+=cacheRead;}
      }
      if(cacheWrite!==undefined&&writeSource!=='unknown'){
        if(writeSource==='estimated'){
          cache.estimatedWriteObservations=(cache.estimatedWriteObservations??0)+1;
          cache.estimatedWriteTokens=(cache.estimatedWriteTokens??0)+cacheWrite;
        }else{cache.writeObservations++;cache.writeTokens+=cacheWrite;}
      }
    }
    if(row.costSavedUsd!==undefined){
      cache.savingsObservations++;
      cache.savedUsd=(cache.savedUsd??0)+row.costSavedUsd;
    }
    if(row.providerLatches)addCounts(providerLatches,row.providerLatches);
    if(row.droppedFields){
      droppedFields??={responses:0,count:0,omitted:0};
      droppedFields.responses++;
      droppedFields.count+=row.droppedFields.names.length+row.droppedFields.omitted;
      droppedFields.omitted+=row.droppedFields.omitted;
    }
    if(row.retries){
      retries.requests++;
      retries.count+=row.retries.count;
      retries.delayMs+=row.retries.delayMs;
      addCounts(retries.reasons,row.retries.reasons);
    }
    if(row.discardedAttempts){
      const {count,reasons,tokens,reportedUsd}=row.discardedAttempts;
      const unpriced=unpricedDiscards(row.discardedAttempts);
      discarded.count+=count;
      discarded.tokens+=tokens;
      discarded.unpriced+=unpriced;
      discarded.reportedCount+=count-unpriced;
      if(reportedUsd!==undefined)discarded.reportedUsd=(discarded.reportedUsd??0)+reportedUsd;
      addCounts(discarded.reasons,reasons);
    }
  }
  return {requests:rows.length,failedRequests,failedAttempts,cache,providerLatches,retries,delivered,failedFinal,discarded,
    ...(droppedFields?{droppedFields}:{})};
}

const capacity=50;
type AgentKind='main'|'sub';
type HistoryEntry=Omit<RequestRecord,'rateLimits'> & {sessionTag:string;agent:AgentKind};

export interface RequestInspection {
  readonly binding:symbol|undefined;
  readonly diagnosticSignal:AbortSignal|undefined;
  readonly lastRequest:RequestRecord|undefined;
  cancelDiagnostics():void;
  detach(reloading?:boolean):void;
  record(record:RequestRecord,wireSessionId?:string):void;
  select(args:string):HistoryEntry[]|undefined;
}

// The observer has already redacted and bounded these fields. Project typed
// Codex quota evidence, not the raw rate-limit header map reserved for /last.
function metadata(record:RequestRecord,agent:AgentKind,tag:string):HistoryEntry {
  const {requestedModel,servedModel,responseModel,upstreamProvider,providerSource,hostFallback,tokenSources,idempotentReplay,headersDeferredByKeepalive,
    requestId,routingDecision,gatewayVersion,tokensPerSecond,selectedConnectionPlan,gatewayProgress,comboTrace,modalityBridge,videoDrilldown,
    status,observedResponses,fallbackAttempts,startedAt,finishedAt,elapsedMs,ttftMs,outcome,inStreamFailure,streamErrorCode,gatewayErrorCode,tokens,suppliedTokens,cost,estimatedUsd,reportedUsd,
    reportedCostSource,ompTotalUsd,gatewayCostHeaderUsd,cacheHit,costSavedUsd,providerCredits,discardedAttempts,
    retries,failedAttempts,providerLatches,requestedTier,servedTier,requestedReasoning,preparedReasoning,reasoningSummaryObserved,
    accountFallbacks,accountFallbackReasons,codexQuota,sameAccountRetries,routingWaitMs,emergencyFallback,contextWindow,contextWindowBelowRequested,
    gatewayLatencyMs,requestedCompression,compression,cacheStatus,cacheSimilarity,cacheSavedTokens,cacheSyntheticLatency,droppedFields,droppedUpstreamHeaders}=record;
  return {agent,sessionTag:tag,requestedModel,servedModel,responseModel,upstreamProvider,requestId,routingDecision,
    ...(providerSource?{providerSource}:{}),...(tokenSources?{tokenSources}:{}),...(idempotentReplay?{idempotentReplay}:{}),
    ...(headersDeferredByKeepalive?{headersDeferredByKeepalive}:{}),
    ...(tokensPerSecond!==undefined?{tokensPerSecond}:{}),...(selectedConnectionPlan?{selectedConnectionPlan}:{}),
    ...(gatewayProgress?{gatewayProgress}:{}),...(comboTrace?{comboTrace}:{}),
    ...(modalityBridge?{modalityBridge}:{}),...(videoDrilldown?{videoDrilldown}:{}),
    ...(suppliedTokens!==undefined?{suppliedTokens}:{}),
    ...(hostFallback?{hostFallback}:{}),...(record.measurement?{measurement:record.measurement}:{}),
    gatewayVersion,status,observedResponses,startedAt,finishedAt,elapsedMs,ttftMs,outcome,tokens,cost,estimatedUsd,
    ...(fallbackAttempts!==undefined?{fallbackAttempts}:{}),
    ...(inStreamFailure?{inStreamFailure}:{}),
    ...(streamErrorCode?{streamErrorCode}:{}),
    ...(gatewayErrorCode?{gatewayErrorCode}:{}),
    ...(droppedFields?{droppedFields}:{}),
    ...(droppedUpstreamHeaders!==undefined?{droppedUpstreamHeaders}:{}),
    ...(codexQuota?{codexQuota}:{}),
    ...(record.effortRemap?{effortRemap:record.effortRemap}:{}),
    ...(record.promptCompacted?{promptCompacted:true}:{}),
    ...(record.cacheWrite1hTokens?{cacheWrite1hTokens:record.cacheWrite1hTokens}:{}),
    ...(record.gatewayTokenHeaders?{gatewayTokenHeaders:record.gatewayTokenHeaders}:{}),
    reportedUsd,reportedCostSource,ompTotalUsd,gatewayCostHeaderUsd,cacheHit,costSavedUsd,providerCredits,
    discardedAttempts,retries,failedAttempts,providerLatches,requestedTier,servedTier,requestedReasoning,preparedReasoning,reasoningSummaryObserved,
    accountFallbacks,accountFallbackReasons,sameAccountRetries,routingWaitMs,emergencyFallback,contextWindow,contextWindowBelowRequested,
    ...(requestedCompression!==undefined?{requestedCompression}:{}),
    gatewayLatencyMs,compression,cacheStatus,cacheSimilarity,cacheSavedTokens,cacheSyntheticLatency};
}

export interface HistorySnapshot {
  entries:{owner:string;request:HistoryEntry}[];
  latest?:[string,RequestRecord][];
}

export class RequestHistory {
  // Side requests can use a different wire session from the binding that owns them.
  readonly #entries:{owner:string;request:HistoryEntry}[]=[];
  readonly #activeLatest=new Map<symbol,{key:string;request:RequestRecord}>();
  readonly #restoredLatest=new Map<string,RequestRecord>();

  snapshot():HistorySnapshot {
    const latest=new Map<string,RequestRecord>();
    for(const [key,request] of this.#restoredLatest)latest.set(key,structuredClone(request));
    for(const {key,request} of this.#activeLatest.values())latest.set(key,structuredClone(request));
    return {entries:structuredClone(this.#entries),latest:[...latest]};
  }
  restore(snapshot:HistorySnapshot|readonly {owner:string;request:HistoryEntry}[]):void {
    if(this.#entries.length || this.#activeLatest.size || this.#restoredLatest.size)return;
    const legacy=Array.isArray(snapshot);
    const entries=legacy?(snapshot as readonly {owner:string;request:HistoryEntry}[]):(snapshot as HistorySnapshot).entries;
    for(const entry of entries.slice(0,capacity))this.#entries.push(structuredClone(entry));
    if(legacy){
      for(const {owner,request} of entries){
        const key=`${owner}\0${request.agent}`;
        if(!this.#restoredLatest.has(key))this.#restoredLatest.set(key,structuredClone(request));
      }
      return;
    }
    const latest=(snapshot as HistorySnapshot).latest;
    if(Array.isArray(latest)){
      for(const [key,request] of latest.slice(-capacity)){
        if(typeof key==='string' && request && typeof request==='object')this.#restoredLatest.set(key,structuredClone(request));
      }
    }
  }

  bind(sessionId:string,agent:AgentKind):RequestInspection {
    const owner=sessionTag(sessionId);
    const key=`${owner}\0${agent}`;
    let binding:symbol|undefined=Symbol();
    let diagnostics:AbortController|undefined;
    let lastRequest:RequestRecord|undefined=this.#restoredLatest.get(key);
    if(lastRequest){
      this.#restoredLatest.delete(key);
      this.#activeLatest.set(binding,{key,request:lastRequest});
    }
    function cancelDiagnostics():void {
      const pending=diagnostics;
      diagnostics=undefined;
      pending?.abort();
    }
    return {
      get binding(){return binding;},
      get diagnosticSignal(){return binding?(diagnostics??=new AbortController()).signal:undefined;},
      get lastRequest(){return lastRequest;},
      cancelDiagnostics,
      detach:(reloading=false)=>{
        if(binding){
          if(reloading && lastRequest){
            this.#restoredLatest.delete(key);
            if(this.#restoredLatest.size>=capacity){
              const oldest=this.#restoredLatest.keys().next().value;
              if(oldest!==undefined)this.#restoredLatest.delete(oldest);
            }
            this.#restoredLatest.set(key,structuredClone(lastRequest));
          }
          this.#activeLatest.delete(binding);
        }
        binding=undefined;lastRequest=undefined;
        cancelDiagnostics();
      },
      record:(record:RequestRecord,wireSessionId?:string)=>{
        if(!binding)return;
        const tag=wireSessionId && wireSessionId!==sessionId?sessionTag(wireSessionId):owner;
        const request=metadata(record,agent,tag);
        lastRequest=record.rateLimits?{...request,rateLimits:record.rateLimits}:request;
        this.#activeLatest.set(binding,{key,request:lastRequest});
        if(this.#entries.length===capacity)this.#entries.pop();
        this.#entries.unshift({owner,request});
      },
      select:(args:string):HistoryEntry[]|undefined=>{
        const input=args.trim();
        const count=input.match(/^last\s+([1-9]\d?)$/);
        const filter=input==='current'||input==='failed';
        if(input && !filter && !count)return undefined;
        const limit=count?Number(count[1]):filter?capacity:10;
        if(limit>capacity)return undefined;
        const requests:HistoryEntry[]=[];
        if(!binding)return requests;
        for(const entry of this.#entries) {
          const {request}=entry;
          if(input==='current' && entry.owner!==owner)continue;
          if(input==='failed' && !isFailed(request))continue;
          requests.push(request);
          if(requests.length===limit)break;
        }
        return requests;
      },
    };
  }
}
