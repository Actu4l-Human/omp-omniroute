import type {ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import type {ActionHost} from './command-router.ts';
import {PROVIDER} from './catalog.ts';
import {summarizeRequests,unpricedDiscards,type RequestInspection} from './history.ts';
import {redactCredentials} from './redaction.ts';
import {operatorKey} from './registry-guard.ts';
import type {Registration} from './registration.ts';
import {redactText,routeLabel,suppliedTokenValue,type RequestRecord} from './telemetry.ts';
import type {UsageInsights} from './usage-insights.ts';
import {incrementalCacheHit,reportedReplyUsd,type Activity} from './activity.ts';
import type {WidgetSnapshot} from './native-ui.ts';
import {cacheLifetime,isReplayedRequest,tokenBuckets,type TokenBucket} from './context-metrics.ts';
import {currentAuthority} from './session-access.ts';
import {branchRevision} from './recovery.ts';

export async function openRequestInspector(ctx:ExtensionContext,inspection:RequestInspection,initial?:'cache'):Promise<boolean> {
  if(!ctx.hasUI || typeof ctx.ui?.custom!=='function' || ctx.mode && ctx.mode!=='tui')return false;
  const signal=inspection.diagnosticSignal;
  let mounted=false;
  try {
    await ctx.ui.custom<void>(async(ui,_theme,_keys,done)=>{
      // The terminal's Bun SDK is not loadable by the plain Node extension host.
      const {requestDashboard}=await import('./request-dashboard.ts');
      if(signal?.aborted){done();return;}
      const view=requestDashboard(inspection,()=>ui.size(),done,initial);
      mounted=true;
      return view;
    },{overlay:true,signal});
  }catch{
    return signal?.aborted===true;
  }
  // In particular RPC's custom() can return without mounting anything.
  return mounted || signal?.aborted===true;
}

const numbers=new Intl.NumberFormat('en-US',{maximumFractionDigits:6});
export function measurement(value:number):string {
  return value>0 && value<.000001?'<0.000001':numbers.format(value);
}
export const usd=(value:number):string=>`$${measurement(value)}`;

export function tierLabel(tier:RequestRecord['requestedTier']):string {
  return tier===undefined?'Not observed':tier==='not-requested'?'Not requested':tier==='other'?'Unrecognized value':tier;
}
export function reportedTier(tier:RequestRecord['servedTier']):string {
  return tier===undefined || tier==='unknown'?'Not reported':tier;
}

export const tokenLabels={input:'Input tokens',output:'Output tokens',cacheRead:'Cache read tokens',cacheWrite:'Cache write tokens'};
export const ompFallbackBadge='OMP fallback: host-confirmed (separate from gateway retries)';
interface TokenEvidence {source:'reported'|'estimated'|'unknown'|'unmarked';value?:number}
export function tokenEvidence(row:RequestRecord,field:TokenBucket):TokenEvidence {
  const source=row.tokenSources?.[field]??'unmarked',value=suppliedTokenValue(row,field);
  return source==='unknown'||value===undefined?{source:'unknown'}:{source,value};
}

/** One bounded projection of one attempt group. Labels are filtered again at the receipt boundary. */
export function explainRequest(row:RequestRecord,label:(value:unknown)=>string|undefined){
  const replay=isReplayedRequest(row),requested=label(row.requestedModel),gatewayModel=label(row.servedModel),bodyModel=label(row.responseModel);
  const provider=label(row.upstreamProvider),gatewayProvider=row.providerSource==='header'?provider:undefined;
  const bodyProvider=row.providerSource==='response'?provider:undefined;
  const route:[string,string][]=[];
  if(replay)route.push(['Replay',row.idempotentReplay?'Idempotent replay; not evidence of a new charge or upstream call.':
    'Gateway cache hit; not a new upstream call.']);
  if(gatewayModel)route.push([replay?'Cached gateway model':'Gateway model',gatewayModel]);
  if(gatewayProvider)route.push([replay?'Cached gateway provider':'Gateway provider',gatewayProvider]);
  if(bodyModel)route.push([replay?'Replayed response model':'Response model',bodyModel]);
  if(bodyProvider)route.push([replay?'Replayed response provider':'Response provider',bodyProvider]);
  if(!gatewayModel && !gatewayProvider && !replay){
    if(row.headersDeferredByKeepalive){
      route.push(['Route evidence',bodyModel && bodyModel===requested
        ?'Gateway flushed an early SSE keepalive before upstream responded (X-OmniRoute-* headers deferred); response repeated the requested alias.'
        :'Gateway flushed an early SSE keepalive before upstream responded (X-OmniRoute-* headers deferred).']);
    }else{
      route.push(['Route evidence',bodyModel && bodyModel===requested?
        'Gateway did not report a route; response repeated the requested alias.':'Gateway did not report a route.']);
    }
  }
  if(row.promptCompacted)route.push([replay?'Replayed prompt compaction':'Prompt compacted','Gateway trimmed or omitted messages.']);
  if(row.droppedUpstreamHeaders!==undefined){
    const count=row.droppedUpstreamHeaders;
    route.push([replay?'Replayed dropped upstream headers':'Dropped upstream headers',
      `Gateway omitted ${measurement(count)} upstream response ${count===1?'header':'headers'} exceeding its forwarding budget.`]);
  }
  const tokens=tokenBuckets.map(field=>({field,label:tokenLabels[field],...tokenEvidence(row,field)}));
  const final=reportedReplyUsd(row),other=row.discardedAttempts?.reportedUsd;
  const missing=Number(final===undefined)+unpricedDiscards(row.discardedAttempts);
  const subtotal=final===undefined && other===undefined?undefined:(final??0)+(other??0);
  const failed=row.outcome==='aborted'||row.outcome==='error'||(row.status??0)>=400;
  return {replay,requested,route,tokens,final,failed,other,subtotal,missing,incrementalHit:incrementalCacheHit(row)};
}

const WIDGET='omniroute-usage';
type Transition='reset'|'shutdown';
type RefreshWidget=(ctx:ExtensionContext,transition?:Transition)=>void;
const widgets=new WeakMap<Registration,RefreshWidget>();

/** Called after the existing lifecycle handlers publish their state changes. */
export function updateUsageWidget(provider:Registration,ctx:ExtensionContext,transition?:Transition):void {
  widgets.get(provider)?.(ctx,transition);
}

function connectivity(state:Registration['state']):string {
  if(state.settingsUnreadable)return 'Provider settings unavailable';
  if(state.lastFailure==='unauthorized')return 'Credentials rejected';
  if(state.lastFailure==='unreachable')return 'Gateway unreachable';
  if(state.lastError)return 'Catalog refresh failed';
  if(state.lastGood)return 'Reachable · gateway returned a cached catalog';
  if(state.lastSuccess!==undefined)return 'Reachable · last catalog check';
  return 'No catalog check yet';
}

function observedCost(inspection:RequestInspection,after:RequestRecord|undefined):string|undefined {
  const rows=inspection.select('current');
  if(!rows?.length)return;
  // History returns the same retained row objects in reverse completion order.
  const end=after?rows.findIndex(row=>row===after):-1;
  const {delivered,failedFinal,discarded}=summarizeRequests(end<0?rows:rows.slice(0,end));
  const parts:string[]=[];
  const reported=delivered.reported.usd,failed=failedFinal.reported.usd,discardedUsd=discarded.reportedUsd;
  if(reported!==undefined || failed!==undefined || discardedUsd!==undefined)parts.push(`${usd((reported??0)+(failed??0)+(discardedUsd??0))} reported`);
  const estimated=delivered.estimated.usd,failedEstimate=failedFinal.estimated.usd;
  if(estimated!==undefined || failedEstimate!==undefined)parts.push(`${usd((estimated??0)+(failedEstimate??0))} estimated separately`);
  if(delivered.unknown || failedFinal.unknown || discarded.unpriced)parts.push('some costs unknown');
  if(parts.length)return `Retained session costs · last 50 registry requests · ${parts.join(' · ')}`;
}

type QuotaSummary={readonly text:string;readonly expiresAt:number;meters?:WidgetSnapshot['meters']};
interface ActiveView {
  ctx:ExtensionContext;
  inspection:RequestInspection;
  binding:symbol;
  diagnostic:AbortSignal|undefined;
  wireId:string|undefined;
  generation:number|undefined;
  selected:string|undefined;
  seenLatest?:RequestRecord;
  beforeLatest?:RequestRecord;
  beforeCosts?:RequestRecord;
  lastCostRecord?:RequestRecord;
  costLine?:string;
  quota?:QuotaSummary;
  timer?:{stop:()=>void};
  rendered?:{
    connectivity:string;
    request:RequestRecord|undefined;
    lifetime?:string;
    cost:string|undefined;
    quota:QuotaSummary|undefined;
    model:string;
    context?:number;
    mode:WidgetSnapshot['mode'];
    fallback?:string;
  };
}

const widgetContext=(ctx:ExtensionContext)=>ctx.hasUI && ctx.agent?.kind==='main' && (!ctx.mode || ctx.mode==='tui');
const credentialsGeneration=(ctx:ExtensionContext)=>ctx.modelRegistry.authStorage?.credentials?.generation;
const selectedOmniRoute=(ctx:ExtensionContext,baseUrl:string)=>{
  const model=ctx.models?.current();
  return model?.provider===PROVIDER && model.baseUrl===baseUrl?model.id:undefined;
};
const quotaText=(value:string,key:string)=>redactText(redactCredentials(value,[key])).trim();
const layouts=[
  {value:'off',name:'Off',description:'Hide the widget for this session'},
  {value:'compact',name:'Compact',description:'One line with connection and selected model'},
  {value:'standard',name:'Standard',description:'Adds available costs, timing and context'},
  {value:'expanded',name:'Expanded',description:'Adds route, tier, cache, fallback and available quota details'},
] as const;

export function registerUsageWidget({pi,add}:ActionHost,provider:Registration,insights:UsageInsights,activity?:Activity):void {
  let mode=provider.state.config.widgetMode;
  let widget:typeof import('./native-ui.ts').composerWidget|undefined,loading=false;
  let enabledOverride:boolean|undefined;
  let active:ActiveView|undefined;
  let unsubscribe:(()=>void)|undefined;
  let mainVisible=true,focusRevision=0,layoutRevision=0,choosing=false;
  if(activity)activity.onLayout=(layout,ctx)=>{
    enabledOverride=layout===undefined?undefined:layout!=='off';
    mode=layout && layout!=='off'?layout:provider.state.config.widgetMode;
    layoutRevision++;
    if(ctx)update(ctx);
  };
  const enabled=()=>enabledOverride??provider.state.config.statusWidget;
  const inspect=()=>provider.state.config.inspectRequests;

  function clear(view:ActiveView):void {
    if(!view.rendered)return;
    view.rendered=undefined;
    view.ctx.ui.setWidget(WIDGET,undefined);
  }
  function retire():void {
    if(!active)return;
    active.timer?.stop();
    clear(active);
    active=undefined;
  }
  function fresh(view:ActiveView):boolean {
    return active===view && view.inspection.binding===view.binding && provider.inspection===view.inspection && provider.ownsSource(view.ctx);
  }
  function readWitnesses(view:ActiveView):void {
    const {ctx,inspection}=view;
    const selected=selectedOmniRoute(ctx,provider.state.config.baseUrl),generation=credentialsGeneration(ctx);
    const wireId=provider.wireSessionId(ctx),diagnostic=inspection.diagnosticSignal;
    if(selected!==view.selected){
      view.beforeLatest=view.seenLatest;
      view.selected=selected;view.quota=undefined;
    }
    view.seenLatest=inspection.lastRequest;
    const reset=generation!==view.generation || diagnostic!==view.diagnostic;
    if(reset){
      view.beforeLatest=inspection.lastRequest;
      view.beforeCosts=inspection.select('current')?.[0];
      view.lastCostRecord=undefined;view.costLine=undefined;
    }
    if(reset || wireId!==view.wireId)view.quota=undefined;
    view.generation=generation;view.diagnostic=diagnostic;view.wireId=wireId;
    if(view.quota && Date.now()>=view.quota.expiresAt)view.quota=undefined;
  }
  function paint(view:ActiveView):void {
    if(!fresh(view)){if(active===view)retire();return;}
    readWitnesses(view);
    if(!mainVisible || !enabled() || !inspect() || view.selected===undefined){
      if(!inspect()){
        view.beforeLatest=view.inspection.lastRequest;
        view.beforeCosts=view.inspection.select('current')?.[0];
        view.lastCostRecord=undefined;view.costLine=undefined;view.quota=undefined;
      }
      clear(view);return;
    }
    const last=view.inspection.lastRequest;
    if(view.lastCostRecord!==last){
      view.lastCostRecord=last;
      view.costLine=observedCost(view.inspection,view.beforeCosts);
    }
    const status=connectivity(provider.state);
    const request=last && last!==view.beforeLatest && last.requestedModel===view.selected?last:undefined;
    const {costLine:cost,quota,rendered}=view;
    const usage=view.ctx.getContextUsage?.();
    const context=usage && usage.contextWindow>0?usage.tokens/usage.contextWindow:undefined;
    const fallback=activity?.overview(view.inspection).fallback;
    const lifetime=mode==='expanded'?cacheLifetime(request?.measurement):undefined;
    if(rendered?.connectivity===status && rendered.request===request && rendered.lifetime===lifetime && rendered.cost===cost && rendered.quota===quota &&
      rendered.context===context && rendered.model===view.selected && rendered.mode===mode && rendered.fallback===fallback)return;
    const modelName=routeLabel(view.selected)??'Current model';
    const lines=[`omniroute · ${status} · ${modelName}`];
    const data:WidgetSnapshot={mode,model:modelName,connection:status,cost:cost?.replace('Retained session costs · last 50 registry requests · ','Recent · '),
      context,meters:quota?.meters??[],fallback};
    if(request){
      const replay=isReplayedRequest(request),model=routeLabel(request.servedModel);
      const upstream=request.providerSource==='header'?routeLabel(request.upstreamProvider):undefined;
      const gateway=[upstream,model].filter(Boolean).join(' / ');
      const body=routeLabel(request.responseModel);
      if(replay)data.route=request.idempotentReplay?'Idempotent replay':'Cached reply';
      else if(gateway)data.route=`Gateway reported · ${gateway}`;
      else if(request.headersDeferredByKeepalive)data.route=body?`SSE keepalive flush · ${body}`:'SSE keepalive flush · route headers deferred';
      else if(body)data.route=`Response label only · ${body}`;
      if(data.route)lines.push(data.route);
      data.latency=`${measurement(request.elapsedMs)} ms${request.ttftMs===undefined?'':` · TTFT ${measurement(request.ttftMs)} ms`}`;
      if(!replay){
        const cacheRead=tokenEvidence(request,'cacheRead');
        if(cacheRead.value!==undefined)data.cache=`Cache read · ${measurement(cacheRead.value)} ${cacheRead.source==='unmarked'?'observed':cacheRead.source} tokens`;
      }
      if(replay)data.cache=request.idempotentReplay?'Idempotent replay':'Gateway response cache hit';
      else if(lifetime)data.cache=[data.cache,lifetime].filter(Boolean).join(' · ');
      if(request.fallbackAttempts!==undefined)data.fallback=`Gateway fallbacks: ${request.fallbackAttempts}${fallback?` · OMP: ${fallback}`:''}`;
      if(request.requestedTier!==undefined || request.servedTier && request.servedTier!=='unknown'){
        const requested=request.requestedTier==='not-requested'?'not requested':`requested ${tierLabel(request.requestedTier).toLowerCase()}`;
        const served=request.servedTier && request.servedTier!=='unknown'?`reported ${reportedTier(request.servedTier).toLowerCase()}`:'not reported';
        data.tier=`Tier · ${requested} · ${served}`;
        lines.push(data.tier);
      }
    }
    if(cost)lines.push(cost);
    if(data.latency)lines.push(data.latency);
    if(context!==undefined)lines.push(`Context · ${Math.round(100*context)}% used`);
    if(quota?.text)lines.push(`Cached quota · ${quota.text}`);
    if(mode==='expanded'){
      if(data.cache)lines.push(data.cache);
      if(data.fallback)lines.push(data.fallback);
    }
    view.rendered={connectivity:status,request,lifetime,cost,quota,model:view.selected,context,mode,fallback};
    if(!widget && !loading && process.versions.bun && view.ctx.ui.composer){
      loading=true;
      void import('./native-ui.ts').then(module=>{
        widget=module.composerWidget;
        if(active){active.rendered=undefined;paint(active);}
      }).catch(()=>{/* Retain the line widget on hosts without a native renderer. */});
    }
    const render=widget;
    view.ctx.ui.setWidget(WIDGET,render?ui=>render(data,()=>ui.size()):mode==='compact'?[lines[0]]:lines,{placement:'aboveEditor'});
  }
  function schedule(view:ActiveView):void {
    if(!mainVisible || !enabled() || !inspect()){
      view.timer?.stop();view.timer=undefined;
    }else if(!view.timer && typeof view.ctx.setInterval==='function'){
      // OMP's model_changed is not an extension event. Watch only local
      // state while enabled so native model picks and cached quota expiry
      // update Tern and the terminal without authentication or gateway work.
      const ctx=view.ctx;
      const timer=ctx.setInterval(()=>paint(view),500);
      view.timer={stop:()=>ctx.clearTimer(timer)};
    }
  }
  async function observe(key?:string,warning?:string):Promise<void> {
    const view=active;
    if(!view || !fresh(view))return;
    readWitnesses(view);
    if(!(mainVisible && enabled() && inspect() && view.selected!==undefined || warning && provider.state.config.quotaAlerts))return;
    const {ctx,diagnostic,wireId,generation}=view;
    // Until a primary dispatch, unscoped diagnostics use provider-wide auth.
    // An old transcript ID must never substitute for the current wire identity.
    const revision=focusRevision,sessionId=wireId;
    // OmniRoute registers API-key login only. Never refresh OAuth or change
    // OMP's sticky credential selection just to display passive observations.
    if(!diagnostic || ctx.modelRegistry.authStorage?.credentials?.hasOAuth?.(PROVIDER))return;
    const deadline=AbortSignal.any([diagnostic,AbortSignal.timeout(Math.min(2000,provider.state.config.timeoutMs))]);
    const effective=await operatorKey(ctx.modelRegistry,sessionId,deadline);
    if(!effective || key!==undefined && key!==effective || diagnostic?.aborted || !fresh(view) ||
      generation!==credentialsGeneration(ctx) || wireId!==provider.wireSessionId(ctx))return;
    // Focus controls the main composer's visibility, not quota notifications.
    if(mainVisible && revision===focusRevision && enabled() && inspect()){
      const cached=insights.cachedSummary(effective);
      const text=cached && quotaText(cached.text,effective);
      const signals=insights.signals?.(effective);
      const meters=(cached?.meters??[]).map(item=>({name:quotaText(item.name,effective),used:item.used}));
      if(signals?.dailyUsd!==undefined && signals.dailyLimit && signals.dailyLimit>0)
        meters.unshift({name:'Personal daily',used:signals.dailyUsd/signals.dailyLimit});
      const expiresAt=Math.min(cached?.expiresAt??Infinity,signals?.dailyReset??Infinity,signals?signals.at+300000:Infinity);
      view.quota=(text || meters.length) && expiresAt>Date.now()?{text:text??'',expiresAt,meters}:undefined;
      paint(view);
    }
    if(key!==undefined && warning && provider.state.config.quotaAlerts){
      const text=quotaText(warning,key);
      if(text)ctx.ui.notify(`omniroute quota · ${text}`,'warning');
    }
  }
  function update(ctx:ExtensionContext,transition?:Transition):void {
    if(transition==='shutdown'){
      retire();unsubscribe?.();unsubscribe=undefined;mainVisible=true;
      return;
    }
    if(!widgetContext(ctx))return;
    const inspection=provider.inspection,binding=inspection.binding;
    if(!binding || !provider.ownsSource(ctx)){retire();return;}
    if(transition==='reset' || active?.binding!==binding){
      const same=active?.binding===binding;
      retire();
      mainVisible=true;
      active={ctx,inspection,binding,diagnostic:inspection.diagnosticSignal,wireId:provider.wireSessionId(ctx),
        generation:credentialsGeneration(ctx),selected:selectedOmniRoute(ctx,provider.state.config.baseUrl),seenLatest:inspection.lastRequest,
        ...(same?{beforeLatest:inspection.lastRequest,beforeCosts:inspection.select('current')?.[0]}:{})};
    }
    const view=active;
    if(!view)return;
    view.ctx=ctx;
    if(enabled() || provider.state.config.quotaAlerts){
      unsubscribe??=insights.subscribe((key,_summary,warning)=>{void observe(key,warning).catch(()=>{});});
    }else if(unsubscribe){unsubscribe();unsubscribe=undefined;}
    schedule(view);
    paint(view);
  }
  function restoreCachedQuota():void {
    if(enabled() && inspect() && insights.hasCachedSummary())void observe().catch(()=>{});
  }
  async function apply(ctx:ExtensionContext,choice:string):Promise<void> {
    if(choice==='compact' || choice==='standard' || choice==='expanded')mode=choice;
    if(choice){enabledOverride=choice!=='off';layoutRevision++;}
    update(ctx);
    if(choice && enabled())restoreCachedQuota();
    // Report before awaiting persistence so the notice cannot reach a later session.
    ctx.ui.notify(`omniroute widget ${enabled()?'on':'off'}.${!enabled()?'':!inspect()?' Request inspection is off.':' Shown above the editor when an omniroute model is selected.'}`,'info');
    if(choice && activity && provider.state.config.sessionRecovery){
      const layout=enabled()?mode:'off',revision=layoutRevision;
      const authority=await currentAuthority(ctx,{provider}).catch(()=>undefined);
      if(authority?.current() && revision===layoutRevision)activity.saveLayout(authority.key,layout);
    }
  }
  async function choose(ctx:ExtensionContext,signal:AbortSignal):Promise<void> {
    const {inspection,state}=provider,{config}=state,binding=inspection.binding,session=ctx.sessionManager.getSessionId();
    const generation=credentialsGeneration(ctx),wire=provider.wireSessionId(ctx),branch=branchRevision(ctx);
    const revision=layoutRevision,focus=focusRevision,before=enabled()?mode:'off';
    // Passive: checks only local state, never resolves a key or contacts the gateway.
    const current=()=>!signal.aborted && provider.state===state && state.config===config && provider.inspection===inspection &&
      inspection.binding===binding && session===ctx.sessionManager.getSessionId() && generation===credentialsGeneration(ctx) &&
      wire===provider.wireSessionId(ctx) && branch===branchRevision(ctx) && revision===layoutRevision && focus===focusRevision &&
      mainVisible && widgetContext(ctx) && provider.ownsSource(ctx) && ctx.isIdle();
    if(choosing || !binding || !current())return;
    const options=layouts.map(({value,name,description})=>({label:value===before?`${name} · current`:name,description}));
    let selected:string|undefined;
    choosing=true;
    try{
      selected=await ctx.ui.select('omniroute widget · this session',options,{signal,timeout:60000,initialIndex:layouts.findIndex(({value})=>value===before)});
    }finally{choosing=false;}
    const value=layouts[options.findIndex(({label})=>label===selected)]?.value;
    if(value && value!==before && current())await apply(ctx,value);
  }
  widgets.set(provider,update);
  // This is not a session lifecycle hook; it fires on the main session when
  // the interactive editor changes between the main and child views.
  pi.on?.('agent_view_changed',(event,ctx)=>{
    if(!widgetContext(ctx))return;
    focusRevision++;
    mainVisible=event.agentId===undefined;
    if(!mainVisible && active)active.quota=undefined;
    update(ctx);
    if(mainVisible)restoreCachedQuota();
  });
  add('setup widget',{
    description:'Choose or change the session widget: [on|off|compact|standard|expanded]',
    getArgumentCompletions:prefix=>{
      const matches=['on','off','compact','standard','expanded'].filter(value=>value.startsWith(prefix.trim())).map(value=>({value,label:value}));
      return matches.length?matches:null;
    },
    handler:async(args,ctx)=>{
      const choice=args.trim();
      const layout=choice==='compact' || choice==='standard' || choice==='expanded';
      if(choice && !layout && choice!=='on' && choice!=='off'){
        ctx.ui.notify('Usage: /omniroute setup widget [on|off|compact|standard|expanded]','warning');return;
      }
      if(!widgetContext(ctx) || !provider.ownsSource(ctx)){
        ctx.ui.notify('The omniroute widget is available in the active main terminal session.','info');return;
      }
      const signal=provider.inspection.diagnosticSignal;
      if(!choice && signal && mainVisible && typeof ctx.ui.select==='function' && ctx.isIdle())return choose(ctx,signal);
      await apply(ctx,choice);
    },
  });
}
