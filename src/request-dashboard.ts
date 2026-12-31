import {signal,type JSXNode} from '@oh-my-pi/pi-tui';
import {cacheLifetime,isReplayedRequest,tokenBuckets} from './context-metrics.ts';
import {button,node,tabs,text} from './dashboard-ui.ts';
import {MODEL_UNAVAILABLE_MESSAGE} from './gateway.ts';
import {summarizeRequests,unpricedDiscards,type RequestInspection} from './history.ts';
import {explainRequest,measurement,reportedTier,tierLabel,tokenEvidence,tokenLabels,usd} from './request-tools.ts';
import {codexActiveLimitLabels,codexReachedTypeLabels,routeLabel,type RequestRecord} from './telemetry.ts';

const scopes=['recent','current','failed'] as const;
type Scope=typeof scopes[number];
type Details=[label:string,value:string][];
const detailPanels=['detail','why','route','reasoning','cache'] as const;
type DetailPanel=typeof detailPanels[number];
type Panel='list'|'summary'|DetailPanel;
const cacheLabels={hit:'Hit · token counters may be replayed',miss:'Miss · eligible request; lookup not confirmed',bypass:'Bypassed',ineligible:'Ineligible',unknown:'Lookup not confirmed'};
const duration=(ms:number)=>`${measurement(ms)} ms`;
const time=(when:string)=>when.length===24?when.slice(11,19):'—';
const failed=(row:RequestRecord)=>row.outcome==='error'||row.outcome==='aborted'||(row.status??0)>=400;
const streamFailureLabel='Error · in-stream';
function outcome(row:RequestRecord):string {
  if(row.inStreamFailure)return `${streamFailureLabel}${row.status===undefined?'':` (HTTP ${row.status})`}${row.streamErrorCode?` · ${row.streamErrorCode}`:''}`;
  return `${row.outcome==='stop'?'Done':row.outcome==='toolUse'?'Tool use':row.outcome==='length'?'Length limit':
    row.outcome==='aborted'?'Aborted':row.outcome==='error'?'Error':'Unknown'}${row.status===undefined?'':` · HTTP ${row.status}`}`;
}

function requestDetails(row:RequestRecord):Details {
  const items:Details=[];
  const add=(key:string,value?:string)=>{if(value!==undefined)items.push([key,value]);};
  const amount=(key:string,value?:number)=>{if(value!==undefined)items.push([key,usd(value)]);};
  const tally=(key:string,value?:number)=>{if(value!==undefined)items.push([key,measurement(value)]);};
  add('Requested model',routeLabel(row.requestedModel)??'Unavailable');
  add('Requested provider','omniroute');
  const evidence=explainRequest(row,routeLabel);
  items.push(...evidence.route);
  add('Outcome',outcome(row));
  if(row.gatewayErrorCode==='model_not_supported')add('Failure',MODEL_UNAVAILABLE_MESSAGE);
  add('Completed (UTC)',time(row.finishedAt));
  add('Elapsed',duration(row.elapsedMs));
  add('TTFT',row.ttftMs===undefined?'Not observed':duration(row.ttftMs));
  if(row.tokensPerSecond!==undefined)add('Gateway throughput',`${measurement(row.tokensPerSecond)} tok/s`);
  add('Connection plan',row.selectedConnectionPlan);
  add('Gateway progress',row.gatewayProgress);
  add('Modality bridge',row.modalityBridge);
  add('Video drilldown handle',row.videoDrilldown);
  add('Requested tier',tierLabel(row.requestedTier));
  add('Reported tier',reportedTier(row.servedTier));
  for(const token of evidence.tokens)if(token.value!==undefined || row.tokenSources?.[token.field]!==undefined)
    add(token.label,token.value===undefined?'Unknown':`${measurement(token.value)} · ${token.source==='unmarked'?'unmarked':token.source}`);
  const {reasoning,total}=row.tokens??{};
  tally('Reasoning tokens',reasoning);tally('Total tokens',total);
  tally('Gateway input hint',row.gatewayTokenHeaders?.input);
  tally('Gateway output hint',row.gatewayTokenHeaders?.output);
  if(row.cacheStatus!==undefined)add('Gateway cache',cacheLabels[row.cacheStatus]);
  const reported=evidence.final;
  amount(evidence.incrementalHit?'Incremental cache cost USD':'Gateway-reported USD',reported);
  if(!evidence.replay){
    amount('Catalog estimate USD',row.estimatedUsd??(row.cost.source==='estimated'?row.cost.usd:undefined));
    if(row.gatewayCostHeaderUsd!==reported)amount('Gateway cost hint USD',row.gatewayCostHeaderUsd);
  }else if(reported===undefined)amount('Replayed amount · not a new charge',row.reportedUsd);
  if(reported===undefined && (row.cost.source==='unknown'||evidence.replay))add('Final cost','Unknown');
  if(!evidence.replay)tally('Provider credits (not USD)',row.providerCredits);
  amount('Reported savings USD',row.costSavedUsd);
  tally('Fallback attempts',row.fallbackAttempts);
  tally('Failed attempts',row.failedAttempts);
  if(row.retries){
    const {count,delayMs,reasons}=row.retries;
    add('Retries',`${measurement(count)} · ${duration(delayMs)} scheduled wait`);
    add('Retry reasons',attemptReasons(reasons));
  }
  if(row.discardedAttempts){
    const {count,tokens,reportedUsd,reasons}=row.discardedAttempts;
    const unpriced=unpricedDiscards(row.discardedAttempts);
    add('Discarded attempts',`${measurement(count)} · ${measurement(tokens)} tokens`);
    add('Discard reasons',attemptReasons(reasons));
    amount('Discarded reported USD',reportedUsd);
    if(unpriced)tally('Discards with unknown cost',unpriced);
  }
  return items;
}

function whyDetails(row:RequestRecord):Details {
  const evidence=explainRequest(row,routeLabel);
  const {final,failed,other,subtotal,missing,replay}=evidence;
  const items:Details=[['Requested model',evidence.requested??'Unavailable'],...evidence.route,
    ['Tier sent / reported',`${tierLabel(row.requestedTier)} / ${reportedTier(row.servedTier)}`]];
  if(row.hostFallback?.confirmed)items.push(['OMP fallback','Host-confirmed success']);
  if(row.retries)items.push(['Provider retry notices',measurement(row.retries.count)]);
  if(row.accountFallbacks!==undefined)items.push(['Gateway account changes',measurement(row.accountFallbacks)]);
  if(row.fallbackAttempts!==undefined)items.push(['Gateway fallback attempts',measurement(row.fallbackAttempts)]);
  if(row.discardedAttempts)items.push(['Discarded attempts',measurement(row.discardedAttempts.count)]);
  for(const {label,source,value} of evidence.tokens)items.push([label,value===undefined?'Unknown':
    `${measurement(value)} · ${source==='unmarked'?'unmarked':source}${replay?' · replayed':''}`]);
  items.push([failed?'Final attempt':'Reply',final===undefined?'USD unknown':`${usd(final)}${evidence.incrementalHit?' · incremental cache cost':''}`]);
  if(row.discardedAttempts){
    items.push(['Other observed attempts',other===undefined?'USD unknown':usd(other)]);
    if(subtotal!==undefined)items.push([missing?'Known subtotal':'Observed USD',usd(subtotal)]);
    if(missing)items.push(['Amounts missing',measurement(missing)]);
  }
  return items;
}

function addCodexQuota(items:Details,quota:NonNullable<RequestRecord['codexQuota']>):void {
  const {activeLimit,reachedType,codex,other}=quota;
  items.push(['Codex quota','Upstream account · not the OmniRoute key']);
  if(activeLimit)items.push(['Active limit',codexActiveLimitLabels[activeLimit]]);
  if(other?.name)items.push(['Additional limit name',other.name]);
  if(reachedType)items.push(['Limit reached',codexReachedTypeLabels[reachedType]]);
  if(codex?.primaryUsedPercent!==undefined)items.push(['Codex primary window',`${measurement(codex.primaryUsedPercent)}% used`]);
  if(codex?.secondaryUsedPercent!==undefined)items.push(['Codex secondary window',`${measurement(codex.secondaryUsedPercent)}% used`]);
  if(other?.primaryUsedPercent!==undefined)items.push(['Additional primary window',`${measurement(other.primaryUsedPercent)}% used`]);
  if(other?.secondaryUsedPercent!==undefined)items.push(['Additional secondary window',`${measurement(other.secondaryUsedPercent)}% used`]);
}

function routeDetails(row:RequestRecord):Details {
  const evidence=explainRequest(row,routeLabel);
  const items:Details=[['Requested model',evidence.requested??'Unavailable'],['Outcome',outcome(row)],...evidence.route];
  const prefix=evidence.replay?'Cached · ':'';
  if(row.fallbackAttempts!==undefined)items.push([prefix+'Route fallback attempts',measurement(row.fallbackAttempts)]);
  if(row.accountFallbacks!==undefined)items.push([prefix+'Account fallbacks',measurement(row.accountFallbacks)]);
  if(row.accountFallbackReasons){
    const reasons=Object.entries(row.accountFallbackReasons).map(([reason,count])=>{
      const label=reason.startsWith('http_')?`HTTP ${reason.slice(5)}`:reason.replaceAll('_',' ');
      return `${label} ×${measurement(count)}`;
    });
    if(reasons.length)items.push([prefix+'Account fallback reasons',reasons.join(' · ')]);
  }
  if(row.sameAccountRetries!==undefined)items.push([prefix+'Same-account retries',measurement(row.sameAccountRetries)]);
  if(row.routingWaitMs!==undefined && !evidence.replay)items.push(['Gateway routing wait',duration(row.routingWaitMs)]);
  if(row.emergencyFallback)items.push([prefix+'Emergency fallback',`${row.emergencyFallback.from} → ${row.emergencyFallback.to}`]);
  if(row.contextWindow!==undefined)items.push([evidence.replay?'Cached context window':'Reported context window',`${measurement(row.contextWindow)} tokens${row.contextWindowBelowRequested?' · smaller than requested model':''}`]);
  if(row.contextRemaining!==undefined&&!evidence.replay)items.push(['Reported context remaining',`${measurement(row.contextRemaining)} tokens`]);
  if(row.gatewayLatencyMs!==undefined&&!evidence.replay)items.push(['Gateway latency',duration(row.gatewayLatencyMs)]);
  if(row.tokensPerSecond!==undefined&&!evidence.replay)items.push(['Gateway throughput',`${measurement(row.tokensPerSecond)} tok/s`]);
  if(row.selectedConnectionPlan)items.push([prefix+'Selected connection plan',row.selectedConnectionPlan]);
  if(row.gatewayProgress)items.push([prefix+'Gateway progress',row.gatewayProgress]);
  if(row.comboTrace)items.push([prefix+'Combo trace',row.comboTrace]);
  if(row.modalityBridge)items.push([prefix+'Modality bridge',row.modalityBridge]);
  if(row.videoDrilldown)items.push([prefix+'Video drilldown handle',row.videoDrilldown]);
  if(row.routingDecision?.startsWith('strategy='))items.push([evidence.replay?'Cached gateway decision':'Gateway decision',row.routingDecision]);
  if(row.codexQuota && !evidence.replay)addCodexQuota(items,row.codexQuota);
  if(row.droppedFields){
    const {names,omitted}=row.droppedFields;
    items.push(['Gateway dropped fields','Translated upstream names']);
    for(const name of names)items.push(['Dropped field',name]);
    if(omitted)items.push(['Display filter',`${measurement(omitted)} ${omitted===1?'name':'names'} withheld`]);
  }
  return items;
}

function reasoningDetails(row:RequestRecord):Details {
  const {mode,effort,summary}=row.requestedReasoning??row.preparedReasoning??{};
  const items:Details=[['Requested tier',tierLabel(row.requestedTier)],['Reported tier',reportedTier(row.servedTier)],
    [row.preparedReasoning?'Prepared reasoning (wire unobserved)':'Requested reasoning',
      [mode,effort,summary?`${summary} summary`:undefined].filter(Boolean).join(' · ')||'Not observed'],
    ['Reasoning summary',row.reasoningSummaryObserved?'Summary observed':'Not observed']];
  if(row.effortRemap)items.push(['Gateway effort remap',`${row.effortRemap.requested} → ${row.effortRemap.effective}`]);
  if(row.tokens?.reasoning!==undefined)items.push(['Reasoning tokens',measurement(row.tokens.reasoning)]);
  const dropped=row.droppedFields?.names.filter(name=>/^(?:reasoning(?:_(?:effort|budget|content))?|thinking|think|messages\.\*\.reasoning_content|service_tier|speed)$/.test(name));
  if(dropped?.length){
    items.push(['Gateway dropped options','Translated upstream names']);
    for(const name of dropped)items.push(['Dropped option',name]);
  }
  if(row.providerLatches)for(const [latch,count] of Object.entries(row.providerLatches)){
    items.push(['Provider latch',`${latch} ×${measurement(count)}`]);
  }
  return items;
}

function cacheDetails(row:RequestRecord):Details {
  const items:Details=[['Requested model',routeLabel(row.requestedModel)??'Unavailable'],
    ['Gateway response cache',cacheLabels[row.cacheStatus??'unknown']]];
  if(row.cacheSimilarity!==undefined)items.push(['Semantic similarity',measurement(row.cacheSimilarity)]);
  if(row.cacheSavedTokens!==undefined)items.push(['Reported tokens saved',measurement(row.cacheSavedTokens)]);
  if(row.cacheSyntheticLatency)items.push(['Cache latency','Synthetic · no upstream latency measured']);
  if(row.costSavedUsd!==undefined)items.push(['Reported savings USD',usd(row.costSavedUsd)]);
  const evidence=row.measurement,lifetime=cacheLifetime(evidence);
  if(lifetime)items.push(['Provider prompt cache',lifetime]);
  if(evidence?.readUsd!==undefined)items.push(['Estimated read cost',usd(evidence.readUsd)]);
  const replay=isReplayedRequest(row);
  if(row.cacheWrite1hTokens){
    const source=row.tokenSources?.cacheWrite??'unmarked';
    items.push([replay?'Replayed 1h writes':'1h writes',`${measurement(row.cacheWrite1hTokens)} ${source} tokens · included in writes`]);
    if(!replay)items.push(['1h pricing','OMP uses 2× input · gateway rate unknown']);
  }
  if(evidence?.writeUsd!==undefined)items.push([row.cacheWrite1hTokens?'OMP write estimate':'Estimated write cost',usd(evidence.writeUsd)]);
  if(evidence?.flatWriteUsd!==undefined)items.push(['Flat write estimate',usd(evidence.flatWriteUsd)]);
  if(evidence?.netSavedUsd!==undefined)items.push(['Estimated net savings vs uncached',usd(evidence.netSavedUsd)]);
  if(evidence?.estimate!==undefined && evidence.reported!==undefined)items.push(['Prompt estimate → measured',`${measurement(evidence.estimate)} → ${measurement(evidence.reported)} tokens`]);
  if(!replay && (row.accountFallbacks || row.fallbackAttempts))items.push(['Cache affinity','Upstream routing changed; earlier expiry may not apply']);
  for(const [field,label] of [['cacheRead','read'],['cacheWrite','write']] as const){
    const {source,value}=tokenEvidence(row,field);
    if(value!==undefined || row.tokenSources?.[field]!==undefined)items.push([`Provider prompt cache · ${label}`,value===undefined?'Unknown':
      `${measurement(value)} ${source==='unmarked'?'unmarked':source} tokens${replay?' · replayed':''}`]);
  }
  if(row.promptCompacted)items.push([replay?'Replayed prompt compaction':'Prompt compacted','Gateway trimmed or omitted messages.']);
  const {requestedCompression,compression}=row;
  if(requestedCompression!==undefined||compression){
    const requested=requestedCompression==='inherit'?'inherit · no override':requestedCompression==='other'?'Unrecognized header':requestedCompression??'Not observed';
    items.push(['Compression requested',requested],
      ['Compression reported',compression?`${compression.mode} · ${compression.source}`:'Not reported']);
    if(compression){
      const {beforeTokens,afterTokens}=compression;
      if(beforeTokens!==undefined&&afterTokens!==undefined)items.push(['Compression token change',`${measurement(beforeTokens)} → ${measurement(afterTokens)} (${measurement(afterTokens-beforeTokens)})`]);
    }
  }
  return items;
}

const detailView={detail:requestDetails,why:whyDetails,route:routeDetails,reasoning:reasoningDetails,cache:cacheDetails};

function attemptReasons(reasons:Record<string,number>):string|undefined {
  // Names are generated by the observer; keep this presentation allowlist so
  // a future telemetry field cannot become an accidental error-text channel.
  const known:Record<string,string>={
    'empty-completion':'empty completion','provider-error':'provider error',network:'network',timeout:'timeout',other:'other',
    'rate-limit':'rate limit',overload:'overload',
  };
  const parts=Object.entries(reasons).map(([key,n])=>[/^http-[45]\d{2}$/.test(key)?`HTTP ${key.slice(5)}`:Object.hasOwn(known,key)?known[key]:'other',n] as const);
  if(parts.length)return parts.map(([label,value])=>`${label} ×${measurement(value)}`).join(' · ');
}

function requestSummary(rows:readonly RequestRecord[]):Details {
  const {requests,failedRequests,failedAttempts,delivered,failedFinal,discarded,retries,cache,providerLatches,droppedFields}=summarizeRequests(rows);
  const items:Details=[['Retained requests',`${requests} · ${failedRequests} failed / aborted`]];
  function cost(label:string,group:typeof delivered):void {
    if(group.reported.usd!==undefined)items.push([`${label} · reported`,`${usd(group.reported.usd)} · ${group.reported.count} observed`]);
    if(group.estimated.usd!==undefined)items.push([`${label} · estimated only`,`${usd(group.estimated.usd)} · ${group.estimated.count} observed`]);
    if(group.unknown)items.push([`${label} · unknown cost`,measurement(group.unknown)]);
  }
  cost('Delivered',delivered);cost('Failed final',failedFinal);
  if(cache.savedUsd!==undefined)items.push(['Reported savings',`${usd(cache.savedUsd)} · ${cache.savingsObservations} observed`]);
  if(requests)items.push(['Gateway cache',`${cache.hits} hits · ${cache.misses} eligible misses · ${cache.bypassed} bypassed · ${cache.ineligible} ineligible · ${cache.unknown} unknown`]);
  if(cache.savedTokens!==undefined)items.push(['Reported tokens saved',measurement(cache.savedTokens)]);
  if(cache.syntheticLatency)items.push(['Synthetic cache latency',`${measurement(cache.syntheticLatency)} responses`]);
  if(cache.promptCompactions)items.push(['Compacted prompts',measurement(cache.promptCompactions)]);
  if(cache.oneHourWriteObservations)items.push(['Requests with 1h writes',measurement(cache.oneHourWriteObservations)]);
  if(failedAttempts)items.push(['Failed attempts',measurement(failedAttempts)]);
  if(retries.count)items.push(['Retries',`${retries.count} · ${duration(retries.delayMs)} scheduled wait`]);
  if(droppedFields){
    const {count,responses}=droppedFields;
    items.push(['Dropped fields',`${measurement(count)} ${count===1?'field':'fields'} · ${measurement(responses)} ${responses===1?'response':'responses'}`]);
  }
  if(discarded.count)items.push(['Discarded attempts',`${discarded.count} · ${measurement(discarded.tokens)} tokens`]);
  if(discarded.reportedUsd!==undefined)items.push(['Discarded · reported',usd(discarded.reportedUsd)]);
  if(discarded.unpriced)items.push(['Discarded · unknown cost',measurement(discarded.unpriced)]);
  for(const [field,label] of [['fallbackAttempts','Reported fallback attempts'],['accountFallbacks','Account fallbacks'],
    ['sameAccountRetries','Same-account retries'],['routingWaitMs','Gateway routing wait'],
    ['droppedUpstreamHeaders','Dropped upstream headers']] as const){
    let total=0,count=0;
    for(const row of rows){const value=row[field];if(value!==undefined){total+=value;count++;}}
    if(count)items.push([label,`${field==='routingWaitMs'?duration(total):measurement(total)} · ${count} responses`]);
  }
  if(Object.keys(providerLatches).length)items.push(['Provider latches',Object.entries(providerLatches).map(([name,count])=>`${name} ×${measurement(count)}`).join(' · ')]);
  for(const field of tokenBuckets){
    const totals={reported:0,estimated:0,unmarked:0},counts={reported:0,estimated:0,unmarked:0,unknown:0};
    for(const row of rows){
      if(isReplayedRequest(row))continue;
      const {source,value}=tokenEvidence(row,field);
      counts[source]++;
      if(source!=='unknown' && value!==undefined)totals[source]+=value;
    }
    const fields=[];
    for(const source of ['reported','estimated','unmarked'] as const){
      if(counts[source])fields.push(`${measurement(totals[source])} ${source}`);
    }
    if(counts.unknown)fields.push(`${counts.unknown} unknown`);
    if(fields.length)items.push([tokenLabels[field],fields.join(' · ')]);
  }
  return items;
}

function records(rows:readonly RequestRecord[],start:number,limit:number,index:number,choose:(id:string,open:boolean)=>void,narrow:boolean):JSXNode {
  return node('list',{key:'requests',role:'omp.omniroute.requests.rows',selected:`row-${index}`,max:{lines:limit},
    actions:{click:'select',dblclick:'activate'},onSelect:id=>choose(id,false),onActivate:id=>choose(id,true),
    children:rows.slice(start,start+limit).map((row,i)=>{
      const model=routeLabel(row.requestedModel)??'Unavailable model';
      const route=isReplayedRequest(row)?row.idempotentReplay?'Idempotent replay':'Cached reply':
        routeLabel(row.servedModel)??(row.providerSource==='header'?routeLabel(row.upstreamProvider):undefined);
      const status=narrow?(row.inStreamFailure?streamFailureLabel:outcome(row).split(' · ')[0]):
        `${time(row.finishedAt)}  ·  ${outcome(row)}  ·  ${duration(row.elapsedMs)}`;
      return node('item',{key:`row-${start+i}`,label:[{t:model,s:start+i===index?'strong':''},
        ...(!narrow&&route?[{t:`  →  ${route}`,s:'muted'}]:[])],value:[{t:status,s:failed(row)?'warning':'muted'}]});
    })});
}

/** Render a bounded snapshot of a retained history view. Navigation never fetches gateway data. */
export function requestDashboard(inspection:RequestInspection,size:()=>{columns:number;rows:number},close:()=>void,initial?:'cache') {
  const revision=signal(0);
  let scope:Scope=initial?'current':'recent',panel:Panel=initial??'list',index=0,offset=0;
  let rows:readonly RequestRecord[]=inspection.select(initial?'current':'last 50')??[];
  const last=inspection.lastRequest;
  const first=rows[0]??last;
  let details:Details=initial&&first?detailView[initial](first):[];
  const repaint=()=>revision.update(n=>n+1);
  const limit=()=>Math.max(2,Math.min(32,size().rows-(panel==='list'?9:10)));
  function select(id:string):void {
    const next=scopes.find(candidate=>candidate===id);
    if(!next || scope===next)return;
    scope=next;index=0;
    rows=inspection.select(scope==='recent'?'last 50':scope)??[];
    if(panel==='summary')details=requestSummary(rows);
    else panel='list';
    offset=0;repaint();
  }
  function show(next:Panel):void {
    panel=next;offset=0;
    const row=rows[index]??(scope==='current'?last:undefined);
    details=next==='list'?[]:next==='summary'?requestSummary(rows):row?detailView[next](row):[];
    repaint();
  }
  function choose(id:string,open:boolean):void {
    const match=/^row-(\d{1,2})$/.exec(id);
    if(!match || panel!=='list')return;
    const candidate=Number(match[1]);
    if(!rows[candidate])return;
    index=candidate;
    if(open)show('detail');else repaint();
  }
  function move(delta:number):void {
    if(panel==='list')index=Math.max(0,Math.min(index+delta,rows.length-1));
    else offset=Math.max(0,Math.min(offset+delta,details.length-limit()));
    repaint();
  }
  function action(id:string):boolean {
    const at=scopes.indexOf(scope);
    switch(id){
      case 'left':case 'shift+tab':select(scopes[(at+scopes.length-1)%scopes.length]);break;
      case 'right':case 'tab':select(scopes[(at+1)%scopes.length]);break;
      case 'up':move(-1);break;
      case 'down':move(1);break;
      case 'pageUp':move(-limit());break;
      case 'pageDown':move(limit());break;
      case 'home':move(-Infinity);break;
      case 'end':move(Infinity);break;
      case 'enter':if(panel!=='list')show('list');else if(rows[index])show('detail');break;
      case 's':case 'summary':show(panel==='summary'?'list':'summary');break;
      case 'w':case 'why':show('why');break;
      case 'r':case 'route':show('route');break;
      case 'g':case 'reasoning':show('reasoning');break;
      case 'c':case 'cache':show('cache');break;
      case 'detail':show('detail');break;
      case 'escape':if(panel==='list')close();else show('list');break;
      case 'q':case 'close':close();break;
      default:return false;
    }
    return true;
  }
  function render():JSXNode {
    revision();
    const {columns,rows:height}=size(),narrow=columns<72,compact=height<23||columns<60;
    const pageSize=limit(),start=Math.floor(index/pageSize)*pageSize;
    const top=node('row',{key:'scope',gap:'sm',align:'center',children:[tabs(scopes,scope,select),node('spacer',{grow:1}),
      !compact&&button('summary',panel==='summary'?'Requests':'Summary')]});
    const shownScope=scope==='recent'?'Registry · recent':scope==='current'?'Current session':'Registry · failed';
    const title=panel==='list'?shownScope:panel==='detail'?'Request detail':panel==='why'?'Why do these differ?':`${panel[0].toUpperCase()+panel.slice(1)} · ${shownScope}`;
    const from=Math.min(offset,Math.max(0,details.length-pageSize));
    const progress=panel==='list'?(rows.length?`${index+1} / ${rows.length}`:'0 requests'):
      details.length>pageSize?`${from+1}–${Math.min(from+pageSize,details.length)} / ${details.length}`:'';
    const body=panel==='list'&&rows.length?records(rows,start,pageSize,index,choose,narrow):
      panel!=='summary'&&!details.length?text(scope==='failed'?'No failed requests retained.':'No inspected requests retained.'):
      node('table',{key:panel,role:`omp.omniroute.requests.${panel}`,cols:[
        {id:'label',head:'Field',grow:1},{id:'value',head:'Observation',grow:2}],
        rows:details.slice(from,from+pageSize).map(([k,v],i)=>({id:`field-${from+i}`,cells:{label:[{t:k,s:'muted'}],value:v}}))});
    const foot=node('row',{key:'keys',gap:'sm',align:'center',children:[
      text(compact?'←→ Scope  ↑↓ Move  ↵ Open  S  Esc':`←→ Scope   ↑↓ Move   PgUp/PgDn Page   S Summary   Esc ${panel==='list'?'Close':'Back'}`,'muted',1),
      !compact&&button('up','↑',panel==='list'?index===0:from===0),
      !compact&&button('down','↓',panel==='list'?index+1>=rows.length:from+pageSize>=details.length),
      !compact&&button('enter',panel==='list'?'Details':'Back',panel==='list'&&!rows.length),!compact&&button('close','Close')]});
    return [top,node('row',{key:'title',justify:'between',children:[text(title,'strong',1),text(progress)]}),
      panel!=='list'&&panel!=='summary'&&!compact&&node('row',{key:'subviews',children:tabs(detailPanels,panel,action)}),body,
      panel==='summary'&&!compact&&text('Retained observations only · Estimates and savings are not charges.'),
      text('W Why   R Route   G Reasoning   C Cache'),foot];
  }
  return node('overlay',{key:'omniroute-requests',role:'omp.overlay.omniroute.requests',head:'omniroute · Requests',anchor:'center',size:'lg',modal:true,
    onKey:key=>key.kind!=='release' && action(key.id),onAction:action,children:render});
}
