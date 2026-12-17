import type {ExtensionAPI,ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import {PROVIDER} from './catalog.ts';
import {summarizeRequests,type RequestInspection} from './history.ts';
import {redactCredentials,validCredential} from './redaction.ts';
import type {Registration} from './registration.ts';
import {redactText,type RequestRecord} from './telemetry.ts';
import type {UsageInsights} from './usage-insights.ts';

export async function openRequestInspector(ctx:ExtensionContext,inspection:RequestInspection):Promise<boolean> {
  if(!ctx.hasUI || typeof ctx.ui?.custom!=='function' || ctx.mode && ctx.mode!=='tui')return false;
  const signal=inspection.diagnosticSignal;
  let mounted=false;
  try {
    await ctx.ui.custom<void>(async(ui,_theme,_keys,done)=>{
      // The terminal's Bun SDK is not loadable by the plain Node extension host.
      const {requestDashboard}=await import('./request-dashboard.ts');
      if(signal?.aborted){done();return;}
      const view=requestDashboard(inspection,()=>ui.size(),done);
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

/** Render only redacted model and provider identifiers, not paths or arbitrary response text. */
export function routeLabel(value?:string):string|undefined {
  return value && /^[a-z\d][a-z\d._@:+/()\-]{0,159}$/i.test(value) &&
    !/:\/\/|(?:^|\/)\.\.(?:\/|$)|^[a-z]:\/|^(?:home|users|var|tmp)\/|omp-[\da-f]{32}/i.test(value)?value:undefined;
}
export function tierLabel(tier:RequestRecord['requestedTier']):string {
  return tier===undefined?'Not observed':tier==='not-requested'?'Not requested':tier==='other'?'Unrecognized value':tier;
}
export function reportedTier(tier:RequestRecord['servedTier']):string {
  return tier===undefined || tier==='unknown'?'Not reported':tier;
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
  const end=after?rows.indexOf(after):-1;
  const {delivered,failedFinal,discarded}=summarizeRequests(end<0?rows:rows.slice(0,end));
  const parts:string[]=[];
  const reported=delivered.reported.usd,failed=failedFinal.reported.usd,discardedUsd=discarded.reportedUsd;
  if(reported!==undefined || failed!==undefined || discardedUsd!==undefined)parts.push(`${usd((reported??0)+(failed??0)+(discardedUsd??0))} reported`);
  const estimated=delivered.estimated.usd,failedEstimate=failedFinal.estimated.usd;
  if(estimated!==undefined || failedEstimate!==undefined)parts.push(`${usd((estimated??0)+(failedEstimate??0))} estimated separately`);
  if(delivered.unknown || failedFinal.unknown || discarded.unpriced)parts.push('some costs unknown');
  if(parts.length)return `Observed session costs · ${parts.join(' · ')}`;
}

type QuotaSummary={readonly text:string;readonly expiresAt:number};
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
  warnings?:Map<string,number>;
  timer?:{stop:()=>void};
  rendered?:{
    connectivity:string;
    request:RequestRecord|undefined;
    cost:string|undefined;
    quota:QuotaSummary|undefined;
  };
}

const widgetContext=(ctx:ExtensionContext)=>ctx.hasUI && ctx.agent?.kind==='main' && (!ctx.mode || ctx.mode==='tui');
const credentialsGeneration=(ctx:ExtensionContext)=>ctx.modelRegistry.authStorage?.credentials?.generation;
const selectedOmniRoute=(ctx:ExtensionContext,baseUrl:string)=>{
  const model=ctx.models?.current();
  return model?.provider===PROVIDER && model.baseUrl===baseUrl?model.id:undefined;
};
const quotaText=(value:string,key:string)=>redactText(redactCredentials(value,[key])).replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu,' ').trim();

export function registerUsageWidget(pi:ExtensionAPI,provider:Registration,insights:UsageInsights):void {
  let enabledOverride:boolean|undefined;
  let active:ActiveView|undefined;
  let unsubscribe:(()=>void)|undefined;
  let mainVisible=true,focusRevision=0;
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
      view.warnings=undefined;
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
    if(rendered?.connectivity===status && rendered.request===request && rendered.cost===cost && rendered.quota===quota)return;
    const lines=[`OmniRoute · ${status}`];
    if(request){
      const upstream=routeLabel(request.upstreamProvider),model=routeLabel(request.servedModel)??routeLabel(request.responseModel);
      if(upstream||model)lines.push(`Latest upstream · ${[upstream,model].filter(Boolean).join(' / ')}`);
      if(request.requestedTier!==undefined || request.servedTier && request.servedTier!=='unknown'){
        lines.push(`Tier · requested ${tierLabel(request.requestedTier).toLowerCase()} · reported ${reportedTier(request.servedTier).toLowerCase()}`);
      }
    }
    if(cost)lines.push(cost);
    if(quota)lines.push(`Cached quota · ${quota.text}`);
    view.rendered={connectivity:status,request,cost,quota};
    view.ctx.ui.setWidget(WIDGET,lines,{placement:'aboveEditor'});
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
    if(!view || !mainVisible || !fresh(view))return;
    readWitnesses(view);
    if(!(enabled() && inspect() && view.selected!==undefined || warning && provider.state.config.quotaAlerts))return;
    const {ctx,diagnostic,wireId,generation}=view;
    const revision=focusRevision,sessionId=wireId??ctx.sessionManager?.getSessionId?.();
    // OmniRoute registers API-key login only. Never refresh OAuth or change
    // OMP's sticky credential selection just to display passive observations.
    const {authStorage}=ctx.modelRegistry;
    if(authStorage?.credentials?.hasOAuth?.(PROVIDER) || authStorage?.keys?.source?.(PROVIDER)?.kind==='oauth')return;
    const options={signal:diagnostic,recordAffinity:false};
    const effective=validCredential(await (authStorage?.keys?.get
      ?authStorage.keys.get(PROVIDER,sessionId,options):ctx.modelRegistry.getApiKeyForProvider(PROVIDER,sessionId,options)));
    if(!effective || key!==undefined && key!==effective || diagnostic?.aborted || revision!==focusRevision || !mainVisible || !fresh(view) ||
      generation!==credentialsGeneration(ctx) || wireId!==provider.wireSessionId(ctx))return;
    if(enabled() && inspect()){
      const cached=insights.cachedSummary(effective);
      const text=cached && quotaText(cached.text,effective);
      view.quota=cached && text && cached.expiresAt>Date.now()?{text,expiresAt:cached.expiresAt}:undefined;
      paint(view);
    }
    if(key!==undefined && warning && provider.state.config.quotaAlerts){
      const text=quotaText(warning,key),now=Date.now();
      if(!text)return;
      const warnings=view.warnings??=new Map();
      const last=warnings.get(text);
      if(last!==undefined && now-last<300_000)return;
      if(last!==undefined)warnings.delete(text);
      const oldest=warnings.keys().next().value;
      if(warnings.size>=16 && oldest!==undefined)warnings.delete(oldest);
      warnings.set(text,now);
      ctx.ui.notify(`OmniRoute quota · ${text}`,'warning');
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
  pi.registerCommand('omniroute-widget',{
    description:'Show or change the optional OmniRoute widget for this OMP session: /omniroute-widget [on|off]',
    getArgumentCompletions:prefix=>{
      const matches=['on','off'].filter(value=>value.startsWith(prefix.trim())).map(value=>({value,label:value}));
      return matches.length?matches:null;
    },
    handler:async(args,ctx)=>{
      const choice=args.trim();
      if(choice && choice!=='on' && choice!=='off'){
        ctx.ui.notify('Usage: /omniroute-widget [on|off]','warning');return;
      }
      if(!widgetContext(ctx) || !provider.ownsSource(ctx)){
        ctx.ui.notify('The OmniRoute widget is available in the active main terminal session.','info');return;
      }
      if(choice)enabledOverride=choice==='on';
      update(ctx);
      if(choice==='on')restoreCachedQuota();
      ctx.ui.notify(`OmniRoute widget ${enabled()?'on':'off'}.${!enabled()?'':!inspect()?' Request inspection is off.':' Shown above the editor when an OmniRoute model is selected.'}`,'info');
    },
  });
}
