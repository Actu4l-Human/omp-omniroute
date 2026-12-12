import {sessionTag,type RequestRecord} from './telemetry.ts';

const capacity=50;
type AgentKind='main'|'sub';
type HistoryEntry=Omit<RequestRecord,'rateLimits'> & {sessionTag:string;agent:AgentKind};

export interface RequestInspection {
  readonly binding:symbol|undefined;
  readonly lastRequest:RequestRecord|undefined;
  detach():void;
  record(record:RequestRecord,wireSessionId?:string):void;
  select(args:string):HistoryEntry[]|undefined;
}

// The observer has already redacted and bounded these fields. Only project its
// metadata; even allowlisted rate-limit headers belong to the session's /last.
function metadata(record:RequestRecord,agent:AgentKind,tag:string):HistoryEntry {
  const {requestedModel,servedModel,responseModel,upstreamProvider,requestId,routingDecision,gatewayVersion,
    status,observedResponses,startedAt,finishedAt,elapsedMs,ttftMs,outcome,tokens,cost,estimatedUsd,reportedUsd,
    reportedCostSource,ompTotalUsd,gatewayCostHeaderUsd,cacheHit,costSavedUsd,providerCredits,discardedAttempts,
    retries,requestedTier,servedTier}=record;
  return {agent,sessionTag:tag,requestedModel,servedModel,responseModel,upstreamProvider,requestId,routingDecision,
    gatewayVersion,status,observedResponses,startedAt,finishedAt,elapsedMs,ttftMs,outcome,tokens,cost,estimatedUsd,
    reportedUsd,reportedCostSource,ompTotalUsd,gatewayCostHeaderUsd,cacheHit,costSavedUsd,providerCredits,
    discardedAttempts,retries,requestedTier,servedTier};
}

export class RequestHistory {
  // Side requests can use a different wire session from the binding that owns them.
  readonly #entries:{owner:string;request:HistoryEntry}[]=[];

  bind(sessionId:string,agent:AgentKind):RequestInspection {
    const owner=sessionTag(sessionId);
    let binding:symbol|undefined=Symbol();
    let lastRequest:RequestRecord|undefined;
    return {
      get binding(){return binding;},
      get lastRequest(){return lastRequest;},
      detach(){binding=undefined;lastRequest=undefined;},
      record:(record:RequestRecord,wireSessionId?:string)=>{
        if(!binding)return;
        const tag=wireSessionId && wireSessionId!==sessionId?sessionTag(wireSessionId):owner;
        const request=metadata(record,agent,tag);
        lastRequest=record.rateLimits?{...request,rateLimits:record.rateLimits}:request;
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
          if(input==='failed' && request.outcome!=='error' && request.outcome!=='aborted' && (request.status??0)<400)continue;
          requests.push(request);
          if(requests.length===limit)break;
        }
        return requests;
      },
    };
  }
}
