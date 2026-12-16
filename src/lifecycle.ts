import {isDeepStrictEqual} from 'node:util';
import type {Model} from '@oh-my-pi/pi-ai';
import type {ExtensionAPI,ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import {PROVIDER,type Catalog} from './catalog.ts';
import {diffCatalog,type CatalogDiff} from './changes.ts';
import {classifyGatewayError} from './gateway.ts';
import {judgmentProviders} from './judgments.ts';
import {refreshPrimary,refreshSpeech,type Registration} from './registration.ts';
import {providerDisabled,readDisabledProviders,refreshProvider,settingsWarning} from './registry-guard.ts';

function isChat(model:{kind?:Model['kind']}):boolean {
  return (model.kind??'chat')==='chat';
}

function sameModelMetadata(current:Model,selected:Model):boolean {
  if(current===selected)return true;
  // OMP rebuilds opaque request-time resolvers on discovery; compare their presence, not closure identity.
  if((current.resolveHeaders===undefined)!==(selected.resolveHeaders===undefined))return false;
  const {resolveHeaders:_currentResolver,...currentData}=current;
  const {resolveHeaders:_selectedResolver,...selectedData}=selected;
  return isDeepStrictEqual(currentData,selectedData);
}

const modelUpdateMessages={
  pending:'Selected-model metadata is waiting for the session to become idle.',
  deferred:'Selected-model metadata was deferred to preserve the current role and retry chain. Use the refreshed catalog on the next task or reselect the model when you intend to reset retry routing.',
  missing:'The selected OmniRoute model is absent from the latest discovered catalog. It remains selected; choose an available model or check filters and refresh.',
  incompatible:'The selected OmniRoute model has an incompatible kind for chat. The selection was not changed; choose a chat model or check the catalog and refresh.',
  alias:'OMP resolved the selected OmniRoute ID to a different model. The selection was not changed; choose an exact match or check the catalog and refresh.',
  rejected:'Selected-model metadata was not applied because OMP could not resolve model authentication. Check authentication and run /omniroute-refresh while idle.',
  failed:'Selected-model metadata could not be applied. The catalog was refreshed; retry /omniroute-refresh while idle and check OMP diagnostics if this persists.',
} as const;
// Extension setModel is an explicit default-role selection, even for the same
// ID. It also clears an active retry walk. Inspect the live branch, including
// temporary fallback entries that the host skips when resolving a role hint.
function preserveSelection(ctx:ExtensionContext):boolean {
  if(ctx.agent?.kind==='sub')return true;
  const branch=ctx.sessionManager?.getBranch?.();
  if(!branch)return false;
  for(let i=branch.length-1;i>=0;i--) {
    const entry=branch[i];
    if(entry.type==='model_change')return (entry.role??'default')!=='default' || !!entry.resolvedModelIsFallback || !!entry.fallback;
  }
  return false;
}

type ModelUpdateState=keyof typeof modelUpdateMessages;
export type Show=(ctx:ExtensionContext,data:unknown,type?:'info'|'warning'|'error',effectiveKey?:string)=>void;

const permissionChecks=['authentication','usage','self-status','sessions','self-usage'];
function permissionSummary(provider:Registration):string {
  const checks=provider.doctorChecks;
  if(!checks?.length)return 'Permissions: unknown. Run /omniroute-doctor to check authentication, allowUsageCommand and self:usage.';
  // A warning can also mean an unsupported endpoint. Do not infer scopes from it.
  const observations=permissionChecks.map(id=>`${id}: ${checks.find(check=>check.id===id)?.status??'unknown'}`);
  return `Permissions (last /omniroute-doctor): ${observations.join(', ')}. Run /omniroute-doctor for current allowUsageCommand and self:usage checks.`;
}

function hasCatalog(state:Registration['state']):boolean {
  // Even the first GET can return a reported server fallback.
  return state.lastGood || state.lastSuccess!==undefined;
}

function discoverySummary(state:Registration['state'],shadowed:boolean):string {
  const skipped=shadowed || state.settingsUnreadable;
  const {lastError,lastFailure,lastGood}=state;
  const available=hasCatalog(state);
  const success=!skipped && !lastError && available;
  const rejected=!skipped && lastFailure==='unauthorized';
  const connectivity=success || rejected?'reachable':!skipped && lastFailure==='unreachable'?'unreachable or overloaded':'unknown';
  const credentials=rejected?'rejected':success?'catalog GET succeeded; inference not tested':'unknown';
  const freshness=skipped?'unknown':!available?'unavailable':lastError?'stale':lastGood?'last-good (server fallback)':'unconfirmed';
  const retained=lastGood && !success?' The retained catalog is a server last-good fallback.':'';
  const warning=state.settingsUnreadable?` ${settingsWarning}`:shadowed?' OMP did not invoke extension discovery. Configured discovery in models.yml may be shadowing the extension; check the omniroute provider and run /omniroute-refresh.':'';
  return `Connectivity: ${connectivity}. Credentials: ${credentials}.\nCatalog freshness: ${freshness}.${retained}${warning}`;
}

export function registerLifecycle(pi:ExtensionAPI,provider:Registration,show:Show) {
  let alertBaseline:Catalog|undefined;
  let lastChanges:{at:string;changes:CatalogDiff}|undefined;
  let pending:Promise<void>|undefined;
  let pendingGeneration=0;let sessionGeneration=0;
  let pendingControlRevision=0;
  let failedJudgments:readonly string[]=[];
  let idleRebind:Promise<void>|undefined;
  let cancelIdleRebind:(()=>void)|undefined;
  let cancelInterval:(()=>void)|undefined;
  let modelUpdate:{id:string;state:ModelUpdateState}|undefined;
  let skippedAt:number|undefined;
  const discoverySkipped=()=>skippedAt===provider.state.discoveryAttempts;

  function chatRow(ctx:ExtensionContext,selected:Model):Model|'missing'|'incompatible'|'alias'|'unknown' {
    const current=ctx.modelRegistry.find(PROVIDER,selected.id);
    const discovered=provider.state.catalog.models.find(model=>model.id===selected.id);
    if(!discovered || !current)return provider.state.lastGood?'unknown':'missing';
    // OMP's find can resolve a collapsed thinking variant to the base model.
    if(current.provider!==selected.provider || current.id!==selected.id)return 'alias';
    // A refreshed ID can change role, and OMP's rebuilt row can differ from discovery.
    if(!isChat(selected) || !isChat(discovered) || !isChat(current))return 'incompatible';
    return current;
  }
  function selectionSummary(ctx:ExtensionContext):string {
    const selected=ctx.models.current();
    if(selected?.provider!==PROVIDER)return 'no OmniRoute model selected';
    if(provider.state.settingsUnreadable)return 'unknown while OMP provider settings cannot be read';
    if(providerDisabled(ctx.modelRegistry,PROVIDER))return 'unknown while the provider is disabled';
    const state=provider.state;
    if(discoverySkipped() || state.lastError || !hasCatalog(state))return 'unknown without current discovery';
    const row=chatRow(ctx,selected);
    const result=typeof row==='string'?row:'compatible with chat';
    return state.lastGood?`${result} in last-good catalog`:result;
  }

  const currentModelUpdate=(ctx:ExtensionContext)=>{
    if(!modelUpdate)return;
    const selected=ctx.models.current();
    if(selected?.provider!==PROVIDER || selected.id!==modelUpdate.id || provider.state.lastError || discoverySkipped() ||
      providerDisabled(ctx.modelRegistry,PROVIDER))modelUpdate=undefined;
    else {
      // F5 updates the registry without invoking this lifecycle's rebind.
      const row=chatRow(ctx,selected);
      if(typeof row==='string') {
        if(row==='unknown')modelUpdate=undefined;
        else modelUpdate.state=row;
      } else if(modelUpdate.state==='missing' || modelUpdate.state==='incompatible' || modelUpdate.state==='alias' ||
        sameModelMetadata(row,selected))modelUpdate=undefined;
    }
    return modelUpdate;
  };
  const hasWarning=(ctx?:ExtensionContext)=>{
    const {lastError,lastGood,catalog,settingsUnreadable,speechRefreshFailed}=provider.state;
    const update=ctx && currentModelUpdate(ctx);
    return !!lastError || lastGood || settingsUnreadable || speechRefreshFailed || discoverySkipped() ||
      failedJudgments.length>0 || catalog.diagnostics.overrides.unmatched.length>0 || (!!update && update.state!=='pending');
  };
  const summary=(ctx:ExtensionContext)=>{
    const {catalog,lastSuccess,lastError,lastFailure,lastGood}=provider.state;
    const skipped=Object.entries(catalog.diagnostics.skippedByReason).filter(([,count])=>count>0).map(([reason,count])=>`${reason}: ${count}`).join(', ');
    const fallbacks=Object.entries(catalog.diagnostics.fallbacks).filter(([,counts])=>counts.contextWindow || counts.maxTokens)
      .map(([kind,counts])=>`${kind}: ${counts.contextWindow} context, ${counts.maxTokens} output`).join('; ');
    const unmatched=catalog.diagnostics.overrides.unmatched.length;
    const update=currentModelUpdate(ctx);
    const hint=lastFailure==='unauthorized'?' The gateway rejected the API key; check OMNIROUTE_API_KEY and its permissions.':lastFailure==='unreachable'?' The gateway was unreachable or overloaded; this is usually transient.':'';
    const failure=lastError && !provider.state.settingsUnreadable?`Refresh failed: ${lastError}.${hint}${!lastGood && lastSuccess!==undefined?' Retaining last successful catalog.':''}`:'';
    return [
      discoverySummary(provider.state,discoverySkipped()),
      `${catalog.models.length} model(s), ${catalog.skipped} skipped${skipped?` (${skipped})`:''}. Last successful catalog GET without a reported fallback: ${lastSuccess!==undefined?new Date(lastSuccess).toISOString():'none in this session'}.`,
      failure,
      ...failedJudgments.map(id=>`Judgment refresh failed for ${id}. OMP may be using cached models.`),
      provider.state.speechRefreshFailed?`Speech catalog unconfirmed: ${provider.speechProvider} may have cached or missing speech rows. Retry /omniroute-refresh.`:'',
      `Chat interception: ${provider.readiness(ctx)?'ready':'not ready'}. Selected model: ${selectionSummary(ctx)}.${update?` ${modelUpdateMessages[update.state]}`:''}`,
      permissionSummary(provider),
      fallbacks?`Fallback limits (${fallbacks}). Use /omniroute-model <id> and exact-ID overrides to supply verified limits.`:'',
      unmatched?`${unmatched} override key(s) matched no gateway model. Use /omniroute-doctor for exact IDs and suggestions.`:'',
      'Catalog costs are estimates; unknown/variable costs are not free.',
    ].filter(Boolean).join('\n');
  };
  function updateStatus(ctx:ExtensionContext):void {
    // A host refresh or live setting change can bypass our lifecycle entirely.
    if(failedJudgments.length || provider.state.speechRefreshFailed) {
      const disabled=readDisabledProviders(ctx.modelRegistry);
      if(disabled) {
        failedJudgments=failedJudgments.filter(id=>!disabled.includes(id));
        if(provider.speechProvider && disabled.includes(provider.speechProvider))provider.state.speechRefreshFailed=false;
      }
    }
    const {catalog,lastError,lastFailure,lastGood}=provider.state;
    const update=currentModelUpdate(ctx);
    const unmatched=catalog.diagnostics.overrides.unmatched.length;
    const stale=lastFailure==='unauthorized'?'OmniRoute: credentials rejected':lastFailure==='unreachable'?'OmniRoute: gateway unreachable':'OmniRoute: catalog stale';
    if(!ctx.hasUI)return;
    const status=provider.state.settingsUnreadable?'OmniRoute: OMP provider settings unreadable; discovery skipped':
      lastError?stale:discoverySkipped()?'OmniRoute: extension discovery not invoked':
      `OmniRoute: ${catalog.models.length} models${lastGood?'; reachable, last-good catalog':''}${unmatched?`; ${unmatched} unmatched overrides`:''}${update?`; selected model ${update.state}`:''}`;
    const primary=failedJudgments.length?`${status}; refresh failed: ${failedJudgments.join(', ')}`:status;
    ctx.ui.setStatus('omniroute',provider.state.speechRefreshFailed?`${primary}; speech catalog unconfirmed`:primary);
  }
  function setModelUpdate(ctx:ExtensionContext,id:string,state:ModelUpdateState):void {
    const previous=modelUpdate;
    modelUpdate={id,state};
    updateStatus(ctx);
    if(state!=='pending' && (previous?.id!==id || previous.state!==state))show(ctx,modelUpdateMessages[state],'warning');
  }
  function clearIdleRebind():void {
    cancelIdleRebind?.();
    cancelIdleRebind=undefined;
  }
  // A cached custom row can first appear on a failed online pass. Rehydrate
  // from OMP's cache after removing the hook without a second gateway request.
  async function rehydrate(ctx:ExtensionContext):Promise<void> {
    const generation=sessionGeneration;
    await ctx.modelRegistry.refreshDiscoverableProviders([PROVIDER],'offline');
    if(generation===sessionGeneration)provider.syncModels(ctx);
  }
  async function rebindSelected(ctx:ExtensionContext,id:string,generation:number):Promise<void> {
    if(generation!==sessionGeneration || provider.state.lastError || discoverySkipped())return;
    if(providerDisabled(ctx.modelRegistry,PROVIDER)){updateStatus(ctx);return;}
    // Command contexts snapshot ctx.model; the query facade reads the live selection.
    const selected=ctx.models.current();
    if(selected?.provider!==PROVIDER || selected.id!==id){updateStatus(ctx);return;}
    const current=chatRow(ctx,selected);
    if(current==='unknown'){modelUpdate=undefined;updateStatus(ctx);return;}
    if(typeof current==='string'){setModelUpdate(ctx,id,current);return;}
    if(sameModelMetadata(current,selected)){modelUpdate=undefined;updateStatus(ctx);return;}
    if(!ctx.isIdle()) {
      setModelUpdate(ctx,id,'pending');
      // agent_end can precede the host becoming idle. A managed timer also covers
      // discovery completing during that unwind, without another catalog request.
      const idleTimer=ctx.setTimeout(async()=>{
        if(cancelIdleRebind!==cancel)return;
        cancelIdleRebind=undefined;
        idleRebind=rebindSelected(ctx,id,generation);
        try {await idleRebind;} finally {idleRebind=undefined;}
      },100);
      const cancel=()=>ctx.clearTimer(idleTimer);
      cancelIdleRebind=cancel;
      return;
    }
    if(preserveSelection(ctx)){setModelUpdate(ctx,id,'deferred');return;}
    let state:'rejected'|'failed'|undefined;
    try {if(!await pi.setModel(current))state='rejected';}
    catch {state='failed';}
    if(generation!==sessionGeneration)return;
    if(providerDisabled(ctx.modelRegistry,PROVIDER)){updateStatus(ctx);return;}
    const latest=ctx.models.current();
    if(latest?.provider!==PROVIDER || latest.id!==id){updateStatus(ctx);return;}
    if(state)setModelUpdate(ctx,id,state);
    else {
      modelUpdate=undefined;
      if(provider.syncModels(ctx))await rehydrate(ctx);
      if(generation===sessionGeneration)updateStatus(ctx);
    }
  }
  async function discoverCatalog(ctx:ExtensionContext,generation:number):Promise<number|undefined> {
    const owner=provider.state;
    const {discoveryAttempts,catalog,lastGood,lastSuccess,lastError,lastFailure}=owner;
    const pass=await refreshPrimary(owner,ctx.modelRegistry);
    const {accepted}=pass;
    // A superseded manager follows the winner without rebinding or projecting twice.
    if(generation!==sessionGeneration || pass.generation!==owner.discoveryGeneration)return;
    // A configured manager can shadow the extension. An advanced attempt
    // counter alone is not success: OMP's timeout doesn't cancel the callback.
    const invoked=owner.discoveryAttempts!==discoveryAttempts;
    // Live settings can change while OMP resolves credentials or awaits the GET.
    const disabledIds=readDisabledProviders(ctx.modelRegistry);
    if(!disabledIds)owner.settingsUnreadable=true;
    const disabled=!disabledIds || disabledIds.includes(PROVIDER);
    skippedAt=!disabled && !owner.settingsUnreadable && accepted && !invoked?discoveryAttempts:undefined;
    if(!disabled && accepted && invoked && owner.catalog!==catalog && !owner.lastError) {
      // Speech is a separate projection. A stale companion never invalidates the primary.
      const speech=provider.speechProvider;
      if(speech && ctx.modelRegistry.hasProvider?.(speech) && !disabledIds.includes(speech)) {
        const acceptedSpeech=await refreshSpeech(owner,ctx.modelRegistry,speech);
        if(generation!==sessionGeneration || pass.generation!==owner.discoveryGeneration)return;
        owner.speechRefreshFailed=!acceptedSpeech;
      } else owner.speechRefreshFailed=false;
      return pass.generation;
    }
    provider.invalidateDiscovery();
    if(discoverySkipped())return owner.discoveryGeneration;
    // The callback may have published just before the host rejected its result.
    owner.catalog=catalog;owner.lastGood=lastGood;owner.lastSuccess=lastSuccess;
    if(disabled || owner.settingsUnreadable) {
      owner.lastError=lastError;owner.lastFailure=lastFailure;
    } else if(!invoked || !owner.lastError) {
      owner.lastError='OMP did not accept the OmniRoute discovery result';
      owner.lastFailure=undefined;
    }
    return owner.discoveryGeneration;
  }
  // A stale caller must neither schedule a trailing pass nor notify the new session.
  async function refresh(ctx:ExtensionContext):Promise<boolean> {
    const generation=sessionGeneration;
    const owner=provider.state;
    if(pending) {
      const represented=pendingGeneration===generation && pendingControlRevision===owner.controlRevision;
      await pending;
      if(!represented && generation===sessionGeneration)return refresh(ctx);
      return generation===sessionGeneration;
    }
    pendingGeneration=generation;
    pendingControlRevision=owner.controlRevision;
    pending=(async()=>{
      try {
        if(typeof ctx.modelRegistry.refreshDiscoverableProviders!=='function')throw new Error('This extension requires OMP 19.5.1 or later');
        clearIdleRebind();
        // Once fired, the timer's setModel can still be awaiting authentication.
        // Let that write land before comparing the next roster to the selection.
        if(idleRebind)await idleRebind;
        if(generation!==sessionGeneration)return;
        const disabledIds=readDisabledProviders(ctx.modelRegistry);
        owner.settingsUnreadable=disabledIds===undefined;
        if(!disabledIds) {
          skippedAt=undefined;modelUpdate=undefined;
          updateStatus(ctx);
          return;
        }
        const disabled=disabledIds.includes(PROVIDER);
        const discovery=disabled?owner.discoveryGeneration:discoverCatalog(ctx,generation);
        if(owner.config.judgments) {
          const enabled=judgmentProviders.filter(id=>!disabledIds.includes(id));
          const [attempt,results]=await Promise.all([discovery,Promise.all(enabled.map(id=>refreshProvider(ctx.modelRegistry,id)))]);
          if(generation!==sessionGeneration || attempt!==owner.discoveryGeneration)return;
          failedJudgments=enabled.filter((_,index)=>!results[index]);
        } else if(await discovery!==owner.discoveryGeneration || generation!==sessionGeneration)return;
        if(disabled || owner.settingsUnreadable || providerDisabled(ctx.modelRegistry,PROVIDER)){updateStatus(ctx);return;}
        if(provider.syncModels(ctx))await rehydrate(ctx);
        if(generation!==sessionGeneration)return;
        const selected=ctx.models.current();
        if(!owner.lastError && selected?.provider===PROVIDER)await rebindSelected(ctx,selected.id,generation);
      } catch(error) {
        if(generation!==sessionGeneration)return;
        skippedAt=undefined;
        owner.lastError=error instanceof Error?error.message:'OmniRoute refresh failed';
        owner.lastFailure=classifyGatewayError(error);
      }
      if(generation!==sessionGeneration)return;
      if(owner.lastError || discoverySkipped()){clearIdleRebind();modelUpdate=undefined;}
      else {
        const changes=diffCatalog(alertBaseline,owner.catalog);alertBaseline=owner.catalog;
        if(changes) {
          lastChanges={at:new Date().toISOString(),changes};
          if(owner.config.catalogAlerts)show(ctx,`OmniRoute catalog changed: ${changes.added.length} added, ${changes.removed.length} removed, ${changes.changed.length} changed. Use /omniroute-changes for details.`);
        }
      }
      updateStatus(ctx);
    })();
    try {await pending;} finally {pending=undefined;}
    return generation===sessionGeneration;
  }
  function stop(next?:ExtensionContext):void {
    sessionGeneration++;clearIdleRebind();modelUpdate=undefined;
    cancelInterval?.();cancelInterval=undefined;
    provider.detach(next?.modelRegistry);
  }
  function start(ctx:ExtensionContext):boolean {
    stop(ctx);
    const previous=provider.state;
    provider.attach(ctx);
    if(previous!==provider.state){skippedAt=undefined;failedJudgments=[];alertBaseline=undefined;lastChanges=undefined;}
    const needsRefresh=provider.syncModels(ctx);
    const generation=sessionGeneration;
    const timer=ctx.setInterval(()=>{if(generation===sessionGeneration)return refresh(ctx);},provider.state.config.refreshMs);
    cancelInterval=()=>ctx.clearTimer(timer);
    return needsRefresh;
  }
  pi.on('session_start',async(_event,ctx)=>{
    start(ctx);
    // OMP may reuse a two-hour-old roster; force one scoped initial refresh.
    // Selection warnings are already emitted once by setModelUpdate.
    if(await refresh(ctx) && hasWarning())show(ctx,summary(ctx),'warning');
  });
  async function transition(_event:unknown,ctx:ExtensionContext):Promise<void> {
    if(start(ctx))await refresh(ctx);
    else updateStatus(ctx);
  }
  pi.on('session_switch',transition);
  pi.on('session_branch',transition);
  // /clear rotates the provider session without changing the transcript binding.
  pi.on('session_clear',()=>provider.resetWireSession());
  // session.compacting carries the wire ID. The earlier session_before_compact
  // veto hook carries none and subscribing to it disables background compaction.
  pi.on('session.compacting',event=>provider.compacting(event.sessionId));
  pi.on('session_compact',()=>provider.compacting());
  pi.on('auto_compaction_end',()=>provider.compacting());
  pi.on('session_shutdown',()=>stop());
  pi.on('agent_end',()=>provider.foreground(false));
  async function prepareTurn(event:{type:string},ctx:ExtensionContext):Promise<void> {
    const generation=sessionGeneration;
    // A picker can replace a cached selection, or a different registry can
    // clear the provider-wide hook without changing this session's roster.
    if(provider.syncModels(ctx,true))await rehydrate(ctx);
    if(generation!==sessionGeneration)return;
    const selected=ctx.models.current();
    provider.foreground(!selected || selected.provider===PROVIDER);
    if(event.type!=='agent_start' && selected?.provider===PROVIDER && selected.api==='omniroute-chat' && !provider.readiness(ctx)) {
      show(ctx,'This legacy OmniRoute selection cannot use the active native chat hook. Select a current chat model before retrying.','warning');
    }
  }
  pi.on('before_agent_start',prepareTurn);
  // Bare resume and manual retry can bypass before_agent_start.
  pi.on('agent_start',prepareTurn);
  pi.registerCommand('omniroute-refresh',{description:'Refresh only the OmniRoute model catalog now',handler:async(_args,ctx)=>{
    if(await refresh(ctx))show(ctx,summary(ctx),hasWarning(ctx)?'warning':'info');
  }});
  pi.registerCommand('omniroute-status',{description:'Show discovery, selected model, chat interception and last doctor checks without network requests',handler:async(_args,ctx)=>{
    updateStatus(ctx);show(ctx,summary(ctx),hasWarning(ctx)?'warning':'info');
  }});
  pi.registerCommand('omniroute-changes',{description:'Show the latest meaningful catalog change',handler:async(_args,ctx)=>{
    show(ctx,lastChanges??'No catalog changes observed after the initial successful discovery.');
  }});
  return {refresh,get changes(){return lastChanges?.changes;}};
}
