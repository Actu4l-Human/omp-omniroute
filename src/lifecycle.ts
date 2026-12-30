import {isDeepStrictEqual} from 'node:util';
import type {Model} from '@oh-my-pi/pi-ai';
import type {ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import type {ActionHost} from './command-router.ts';
import {PROVIDER,type Catalog} from './catalog.ts';
import {catalogAccepted,recordCatalogAcceptance} from './catalog-acceptance.ts';
import {diffCatalog,type CatalogDiff} from './changes.ts';
import {classifyGatewayError,MODEL_UNAVAILABLE_MESSAGE} from './gateway.ts';
import {invalidateDiscovery,refreshPrimary,refreshSpeech,sameCatalogAuthority,type DiscoveryIntent,type Registration} from './registration.ts';
import {sharedOwners} from './registration-owners.ts';
import {judgmentProviders,providerDisabled,readDisabledProviders,refreshProvider,settingsWarning} from './registry-guard.ts';
import {updateUsageWidget} from './request-tools.ts';
import type {sessionAccess} from './session-access.ts';

// OMP authors compat fields on extension rows with maxTokens. Compare its projection.
// Node lifecycle fixtures inject a transport and cannot evaluate the Bun SDK.
const [modelPatch,modelResolver]=process.versions.bun?await Promise.all([
  import('@oh-my-pi/pi-coding-agent/config/model-patch').catch(()=>undefined),
  import('@oh-my-pi/pi-coding-agent/config/model-resolver').catch(()=>undefined),
]):[];
function installedCompat(model:Catalog['models'][number]){
  return modelPatch?.authoredPatchCompat?modelPatch.authoredPatchCompat(model):model.compat;
}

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
  cooldown:'Selected-model metadata was deferred while the OMP route is in rate-limit cooldown. A later eligible catalog refresh can apply it.',
  unverified:'Selected-model metadata was not applied because the OMP route cooldown could not be verified.',
  missing:'The selected OmniRoute model is absent from the latest discovered catalog. It remains selected; choose an available model or check filters and refresh.',
  incompatible:'The selected OmniRoute model has an incompatible kind for chat. The selection was not changed; choose a chat model or check the catalog and refresh.',
  alias:'OMP resolved the selected OmniRoute ID to a different model. The selection was not changed; choose an exact match or check the catalog and refresh.',
  rejected:'Selected-model metadata was not applied because OMP could not resolve model authentication. Check authentication and run /omniroute status refresh while idle.',
  failed:'Selected-model metadata could not be applied. The catalog was refreshed; retry /omniroute status refresh while idle and check OMP diagnostics if this persists.',
} as const;
const fallbackNotice='Selected-model metadata was not applied from the server last-good catalog. Refresh after the gateway recovers.';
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
type ModelUpdate={id:string;state:ModelUpdateState};
type QueuedRebind={update:ModelUpdate;catalog:Catalog;scopeRevision:number;revision:number;floor:number;deadline?:number};
const discoveryWaitMs=15_000;
export type Show=(ctx:ExtensionContext,data:unknown,type?:'info'|'warning'|'error',effectiveKey?:string)=>void;

const permissionChecks=['authentication','usage','self-status','sessions','self-usage'];
function permissionSummary(provider:Registration):string {
  const checks=provider.doctorChecks;
  if(!checks?.length)return 'Permissions: unknown. Run /omniroute doctor to check authentication, allowUsageCommand and self:usage.';
  // A warning can also mean an unsupported endpoint. Do not infer scopes from it.
  const observations=permissionChecks.map(id=>`${id}: ${checks.find(check=>check.id===id)?.status??'unknown'}`);
  return `Permissions (last /omniroute doctor): ${observations.join(', ')}. Run /omniroute doctor for current allowUsageCommand and self:usage checks.`;
}

function hasCatalog(state:Registration['state']):boolean {
  // Even the first GET can return a reported server fallback.
  return state.lastGood || state.lastSuccess!==undefined;
}

function discoverySummary(state:Registration['state'],shadowed:boolean,unconfirmed:boolean):string {
  const skipped=shadowed || unconfirmed || state.settingsUnreadable;
  const {lastError,lastFailure,lastGood}=state;
  const available=hasCatalog(state);
  const success=!skipped && !lastError && available;
  const rejected=!skipped && lastFailure==='unauthorized';
  const connectivity=success || rejected?'reachable':!skipped && lastFailure==='unreachable'?'unreachable or overloaded':'unknown';
  const credentials=rejected?'rejected':success?'catalog GET succeeded; inference not tested':'unknown';
  const freshness=skipped?'unknown':!available?'unavailable':lastError?'stale':lastGood?'last-good (server fallback)':'unconfirmed';
  const retained=lastGood && !success?' The retained catalog is a server last-good fallback.':'';
  const warning=state.settingsUnreadable?` ${settingsWarning}`:shadowed?' OMP did not invoke extension discovery. Configured discovery in models.yml may be shadowing the extension; check the omniroute provider and run /omniroute status refresh.':
    unconfirmed?' The current catalog has not been confirmed by OMP.':'';
  return `Connectivity: ${connectivity}. Credentials: ${credentials}.\nCatalog freshness: ${freshness}.${retained}${warning}`;
}

type Owner=Registration['state'];
type Observation={generation:number;acceptedCatalog?:Catalog;skippedAt?:number;failedJudgments?:readonly string[]};
type Observe=()=>Promise<Observation|undefined>;
type ShareObservation=(observe:Observe)=>ReturnType<Observe>;
interface PeriodicBinding {
  arm(tick:()=>Promise<void>):()=>void;
  refresh(share:ShareObservation):ReturnType<Observe>;
}
interface PeriodicGroup {members:Set<PeriodicBinding>;cancel?:()=>void}
const periodicGroups=sharedOwners('discovery-periodic',()=>new WeakMap<Owner,PeriodicGroup>());

const unknownDiscoverySource=Symbol();
function discoverySource(registry:ExtensionContext['modelRegistry']) {
  return typeof registry.getProviderWebSearch==='function'?registry.getProviderWebSearch(PROVIDER):unknownDiscoverySource;
}

function armPeriodic(owner:Owner,registry:ExtensionContext['modelRegistry'],group:PeriodicGroup):void {
  const {members}=group;
  const leader=members.values().next().value;
  group.cancel=leader?.arm(async()=>{
    if(members.values().next().value!==leader)return;
    const source=discoverySource(registry),revision=owner.controlRevision;
    const live=()=>source===discoverySource(registry) && revision===owner.controlRevision;
    let observation:ReturnType<Observe>|undefined;
    // The registry resolves one current discovery credential for the tick;
    // selection, alerts and status are applied by each participating session.
    const bindings=[...members];
    const applied=await Promise.all(bindings.map(member=>member.refresh(observe=>
      live()?(observation??=observe()):Promise.resolve(undefined))));
    const shared=await observation?.catch(()=>undefined);
    if(!live())return;
    // A represented refresh can be superseded before applying any effects.
    // If everyone was represented, use their accepted result without more I/O.
    const accepted=shared?.generation===owner.discoveryGeneration?shared:applied.find(result=>result?.generation===owner.discoveryGeneration);
    if(!accepted)return;
    await Promise.all(bindings.map((member,index)=>members.has(member) && applied[index]?.generation!==accepted.generation
      ?member.refresh(()=>Promise.resolve(live()?accepted:undefined)):undefined));
  });
}

function attachPeriodic(owner:Owner,registry:ExtensionContext['modelRegistry'],binding:PeriodicBinding):()=>void {
  let group=periodicGroups.get(owner);
  if(!group){group={members:new Set()};periodicGroups.set(owner,group);}
  const {members}=group;
  members.add(binding);
  if(members.size===1)armPeriodic(owner,registry,group);
  return ()=>{
    const leader=members.values().next().value===binding;
    members.delete(binding);
    if(leader){group.cancel?.();armPeriodic(owner,registry,group);}
  };
}

type Affected=(ctx:ExtensionContext,changes:CatalogDiff,catalog:Catalog)=>Promise<{role:string;selectors:string[]}[]|undefined>;

export function registerLifecycle({pi,add}:ActionHost,provider:Registration,show:Show,access?:ReturnType<typeof sessionAccess>,affected?:Affected) {
  let alertBaseline:{catalog:Catalog;scopeRevision:number}|undefined;
  let lastChanges:{at:string;changes:CatalogDiff}|undefined;
  let pending:{work:ReturnType<Observe>;generation:number;revision:number;source:ReturnType<typeof discoverySource>;intent:DiscoveryIntent}|undefined;
  let sessionGeneration=0;
  let activeContext:ExtensionContext|undefined;
  let failedJudgments:readonly string[]=[];
  let idleRebind:Promise<void>|undefined;
  let cancelIdleRebind:(()=>void)|undefined;
  let cancelInterval:(()=>void)|undefined;
  let modelUpdate:ModelUpdate|undefined;
  let skippedAt:number|undefined;
  let modelRejectionPainted=false;
  const discoverySkipped=()=>skippedAt===provider.state.discoveryAttempts;

  function observeChanges(ctx:ExtensionContext,accepted:Catalog|undefined,notify=false):void {
    const owner=provider.state;
    // Unknown authority hides the diff without losing a comparable baseline;
    // a real scope revision also retires rotations nobody observed in the UI.
    if(alertBaseline && (alertBaseline.scopeRevision!==owner.catalogScopeRevision ||
      provider.catalogAuthority(ctx,alertBaseline.catalog)==='different')){
      alertBaseline=undefined;lastChanges=undefined;
    }
    if(!accepted || accepted===alertBaseline?.catalog || !catalogAccepted(owner,accepted,ctx.modelRegistry) ||
      provider.catalogAuthority(ctx,accepted)!=='current')return;
    if(alertBaseline && !sameCatalogAuthority(alertBaseline.catalog,accepted)){
      alertBaseline=undefined;lastChanges=undefined;
    }
    const changes=diffCatalog(alertBaseline?.catalog,accepted);
    alertBaseline={catalog:accepted,scopeRevision:owner.catalogScopeRevision};
    if(!changes)return;
    lastChanges={at:new Date(owner.lastSuccess??Date.now()).toISOString(),changes};
    if(notify && owner.config.catalogAlerts)show(ctx,`${PROVIDER} catalog changed: ${changes.added.length} added, ${changes.removed.length} removed, ${changes.changed.length} changed. Use /omniroute status changes for details.`);
  }
  function unconfirmed(ctx:ExtensionContext):boolean {
    const owner=provider.state,registry=ctx.modelRegistry;
    // An injected adapter can expose only the synchronous discovery callback;
    // real hosts provide a receipt even when a picker bypasses this lifecycle.
    return typeof registry.getProviderWebSearch==='function' && owner.lastSuccess!==undefined && !owner.lastGood && !owner.lastError &&
      !providerDisabled(registry,PROVIDER) && !catalogAccepted(owner,owner.catalog,registry);
  }
  function currentChanges(ctx:ExtensionContext){
    observeChanges(ctx,provider.state.catalog);
    if(!discoverySkipped() && alertBaseline && provider.catalogAuthority(ctx,alertBaseline.catalog)==='current')return lastChanges;
  }
  function selectionBlock(ctx:ExtensionContext,row:Model):'cooldown'|'unverified'|undefined {
    const registry=ctx.modelRegistry;
    // Node adapter fixtures do not load the Bun SDK. A real host must supply
    // the routed formatter, including its upstream and literal-suffix rules.
    if(process.versions.bun && !modelResolver)return 'unverified';
    const selector=modelResolver?.formatModelStringWithRouting(row)??`${row.provider}/${row.id}`;
    if(registry.isSelectorSuppressed(selector))return 'cooldown';
  }

  function chatRow(ctx:ExtensionContext,selected:Model):Model|'missing'|'incompatible'|'alias'|'unknown' {
    const current=ctx.modelRegistry.find(PROVIDER,selected.id);
    const discovered=provider.state.catalog.models.find(model=>model.id===selected.id);
    if(!discovered || !current)return provider.state.lastGood?'unknown':'missing';
    // OMP's find can resolve a collapsed thinking variant to the base model.
    if(current.provider!==selected.provider || current.id!==selected.id || modelResolver &&
      modelResolver.formatModelStringWithRouting(current)!==modelResolver.formatModelStringWithRouting(selected))return 'alias';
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
    if(discoverySkipped() || unconfirmed(ctx) || state.lastError || !hasCatalog(state) || provider.catalogAuthority(ctx,state.catalog)!=='current')return 'unknown without current discovery';
    const row=chatRow(ctx,selected);
    const result=typeof row==='string'?row:'compatible with chat';
    return state.lastGood?`${result} in last-good catalog`:result;
  }

  const currentModelUpdate=(ctx:ExtensionContext)=>{
    if(!modelUpdate)return;
    const selected=ctx.models.current();
    const owner=provider.state;
    if(selected?.provider!==PROVIDER || selected.id!==modelUpdate.id || owner.lastError || owner.lastGood || discoverySkipped() ||
      provider.catalogAuthority(ctx,owner.catalog)!=='current')modelUpdate=undefined;
    else {
      // F5 updates the registry without invoking this lifecycle's rebind.
      const row=chatRow(ctx,selected);
      if(typeof row==='string') {
        if(row==='unknown')modelUpdate=undefined;
        else modelUpdate.state=row;
      } else if(modelUpdate.state==='missing' || modelUpdate.state==='incompatible' || modelUpdate.state==='alias' ||
        sameModelMetadata(row,selected) ||
        (modelUpdate.state==='cooldown' || modelUpdate.state==='unverified') && selectionBlock(ctx,row)!==modelUpdate.state)modelUpdate=undefined;
    }
    return modelUpdate;
  };
  const hasWarning=(ctx?:ExtensionContext)=>{
    const {lastError,lastGood,catalog,settingsUnreadable,speechRefreshFailed}=provider.state;
    const update=ctx && currentModelUpdate(ctx);
    return !!lastError || lastGood || settingsUnreadable || speechRefreshFailed || discoverySkipped() || (!!ctx && unconfirmed(ctx)) ||
      failedJudgments.length>0 || catalog.diagnostics.overrides.unmatched.length>0 || (!!update && update.state!=='pending') ||
      (!!ctx && provider.activity?.modelUnavailable(ctx)===true);
  };
  const summary=(ctx:ExtensionContext)=>{
    const {catalog,lastSuccess,lastError,lastFailure,lastGood}=provider.state;
    const skipped=Object.entries(catalog.diagnostics.skippedByReason).filter(([,count])=>count>0).map(([reason,count])=>`${reason}: ${count}`).join(', ');
    const fallbacks=Object.entries(catalog.diagnostics.fallbacks).filter(([,counts])=>counts.contextWindow || counts.maxTokens)
      .map(([kind,counts])=>`${kind}: ${counts.contextWindow} context, ${counts.maxTokens} output`).join('; ');
    const unmatched=catalog.diagnostics.overrides.unmatched.length;
    const update=currentModelUpdate(ctx);
    const hint=lastFailure==='unauthorized'?' The gateway rejected the API key; check /login omniroute or OMNIROUTE_API_KEY and its permissions.':lastFailure==='unreachable'?' The gateway was unreachable or overloaded; this is usually transient.':'';
    const failure=lastError && !provider.state.settingsUnreadable?`Refresh failed: ${lastError}.${hint}${!lastGood && lastSuccess!==undefined?' Retaining last successful catalog.':''}`:'';
    return [
      !provider.state.settingsUnreadable && providerDisabled(ctx.modelRegistry,PROVIDER)?
        'Provider disabled in OMP. No discovery is authorized.':discoverySummary(provider.state,discoverySkipped(),unconfirmed(ctx)),
      `${catalog.models.length} model(s), ${catalog.skipped} skipped${skipped?` (${skipped})`:''}. Last successful catalog GET without a reported fallback: ${lastSuccess!==undefined?new Date(lastSuccess).toISOString():'none in this session'}.`,
      failure,
      ...failedJudgments.map(id=>`Judgment refresh failed for ${id}. OMP may be using cached models.`),
      provider.state.speechRefreshFailed?`Speech catalog unconfirmed: ${provider.speechProvider} may have cached or missing speech rows. Retry /omniroute status refresh.`:'',
      `Chat interception: ${provider.readiness(ctx)?'ready':'not ready'}. Selected model: ${selectionSummary(ctx)}.${update?` ${modelUpdateMessages[update.state]}`:
        lastGood && ctx.models.current()?.provider===PROVIDER?` ${fallbackNotice}`:''}`,
      provider.activity?.modelUnavailable(ctx)?MODEL_UNAVAILABLE_MESSAGE:'',
      permissionSummary(provider),
      fallbacks?`Fallback limits (${fallbacks}). Use /omniroute model <id> and exact-ID overrides to supply verified limits.`:'',
      unmatched?`${unmatched} override key(s) matched no gateway model. Use /omniroute doctor for exact IDs and suggestions.`:'',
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
    if(!ctx.hasUI)return;
    const stale=lastFailure==='unauthorized'?'credentials rejected':lastFailure==='unreachable'?'gateway unreachable':'catalog stale';
    const status=provider.state.settingsUnreadable?'OMP provider settings unreadable; discovery skipped':
      lastError?stale:discoverySkipped()?'extension discovery not invoked':unconfirmed(ctx)?'catalog acceptance unconfirmed':
      `${catalog.models.length} models${lastGood?'; reachable, last-good catalog':''}${unmatched?`; ${unmatched} unmatched overrides`:''}${update?`; selected model ${update.state}`:''}`;
    const primary=`${PROVIDER}: ${status}${failedJudgments.length?`; refresh failed: ${failedJudgments.join(', ')}`:''}`;
    const rejected=provider.activity?.modelUnavailable(ctx)===true;
    ctx.ui.setStatus(PROVIDER,`${primary}${provider.state.speechRefreshFailed?'; speech catalog unconfirmed':''}${rejected?`; ${MODEL_UNAVAILABLE_MESSAGE}`:''}`);
    modelRejectionPainted=rejected;
    updateUsageWidget(provider,ctx);
  }
  function setModelUpdate(ctx:ExtensionContext,id:string,state:ModelUpdateState):ModelUpdate {
    const previous=modelUpdate;
    const update=modelUpdate={id,state};
    updateStatus(ctx);
    if(state!=='pending' && (previous?.id!==id || previous.state!==state))show(ctx,modelUpdateMessages[state],'warning');
    return update;
  }
  function clearIdleRebind():void {
    cancelIdleRebind?.();
    cancelIdleRebind=undefined;
  }
  function scheduleIdleRebind(ctx:ExtensionContext,run:()=>Promise<void>):void {
    clearIdleRebind();
    const timer=ctx.setTimeout(async()=>{
      if(cancelIdleRebind!==cancel)return;
      cancelIdleRebind=undefined;
      const work=run();
      idleRebind=work;
      try {await work;} finally {if(idleRebind===work)idleRebind=undefined;}
    },100);
    const cancel=()=>ctx.clearTimer(timer);
    cancelIdleRebind=cancel;
  }
  function selectionReceipt(ctx:ExtensionContext,id:string,revision:number,floor:number):'waiting'|'accepted'|'invalid' {
    const owner=provider.state,registry=ctx.modelRegistry;
    if(floor!==owner.discoveryFloor)return 'invalid';
    const work=owner.discoveryWork;
    const current=work?.generation===owner.discoveryGeneration && work.revision===owner.controlRevision?work:undefined;
    const scoped=typeof registry.getProviderWebSearch==='function';
    const host=registry.getProviderDiscoveryState?.(PROVIDER);
    // A peer's callback can publish before OMP accepts and installs its rows;
    // before credential resolution, there may not even be a current work yet.
    if(current?.accepted!==false && (owner.discoveryPending ||
      current?.hostResult && current.accepted===undefined ||
      current?.published && typeof registry.getProviderDiscoveryState==='function' && host===current.published.before) ||
      scoped && !current && revision!==owner.controlRevision)return 'waiting';
    if(owner.lastGood || owner.lastError || provider.catalogAuthority(ctx,owner.catalog)!=='current')return 'invalid';
    const healthy=!!host && !host.stale && host.error===undefined;
    const online=healthy && host.source==='provider' && (host.status==='ok' || host.status==='empty');
    if(!scoped)return revision===owner.controlRevision &&
      (typeof registry.getProviderDiscoveryState!=='function' || online)?'accepted':'invalid';
    if(current?.published?.catalog!==owner.catalog || current.accepted===false)return 'invalid';
    if(online)return 'accepted';
    if(!healthy || host.source!=='cache' || host.status!=='cached' ||
      !host.models.includes(id))return 'invalid';
    if(current.hostResult && current.accepted!==true)return 'invalid';
    // Another manager can re-project the published rows with a newer timestamp.
    // Match the installed row only for this selection; a cache is not discovery authority.
    const {fetchedAt}=host,{lastSuccess}=owner;
    if(host.provider!==PROVIDER || owner.lastError!==undefined || fetchedAt===undefined || lastSuccess===undefined ||
      !Number.isFinite(fetchedAt) || !(fetchedAt>=lastSuccess && fetchedAt<=Date.now()))return 'invalid';
    const discovered=owner.catalog.models.find(model=>model.id===id),row=registry.find(PROVIDER,id);
    if(!discovered || !row || row.provider!==PROVIDER || row.id!==id || !isChat(row) || !isChat(discovered) ||
      row.maxContextWindow!==discovered.maxContextWindow || !isDeepStrictEqual(installedCompat(discovered),row.compatConfig))return 'invalid';
    for(const key in discovered) {
      // OMP can normalize the display name and apply the extended context policy.
      if(key==='compat' || key==='name' || key==='contextWindow' || key==='maxContextWindow')continue;
      const field=key as keyof typeof discovered & keyof Model;
      if(!isDeepStrictEqual(discovered[field],row[field]))return 'invalid';
    }
    const {contextWindow:standard,maxContextWindow:extended}=discovered;
    const threshold=discovered.cost?.longContext?.inputThreshold;
    const expectedStandard=standard!==undefined && threshold!==undefined && threshold<standard ? threshold : standard;
    const expectedExtended=extended??(expectedStandard!==standard ? standard : undefined);
    if(row.contextWindow===expectedStandard)return 'accepted';
    if(expectedStandard===undefined || expectedExtended===undefined || row.contextWindow!==expectedExtended)return 'invalid';
    const tiers=registry.contextWindowTiers?.(row);
    return tiers && tiers.standard===expectedStandard && tiers.extended===expectedExtended?'accepted':'invalid';
  }
  function selectionTarget(ctx:ExtensionContext,selected:Model):Model|undefined {
    const row=chatRow(ctx,selected);
    if(row==='unknown' || typeof row!=='string' && sameModelMetadata(row,selected)) {
      modelUpdate=undefined;
      updateStatus(ctx);
    } else if(typeof row==='string')setModelUpdate(ctx,selected.id,row);
    else return row;
  }
  async function writeSelection(ctx:ExtensionContext,row:Model,writeLive:()=>boolean):Promise<'obsolete-success'|'obsolete-failure'|undefined> {
    if(!writeLive() || provider.state.lastGood || provider.state.lastError)return;
    const blocked=selectionBlock(ctx,row);
    if(blocked){setModelUpdate(ctx,row.id,blocked);return;}
    let state:'rejected'|'failed'|undefined;
    try {if(!await pi.setModel(row))state='rejected';}
    catch {state='failed';}
    if(!writeLive())return state?'obsolete-failure':'obsolete-success';
    if(providerDisabled(ctx.modelRegistry,PROVIDER)){updateStatus(ctx);return;}
    const latest=ctx.models.current();
    if(latest?.provider!==PROVIDER || latest.id!==row.id){updateStatus(ctx);return;}
    if(state)setModelUpdate(ctx,row.id,state);
    else {
      modelUpdate=undefined;
      provider.syncModels(ctx);
      if(writeLive())updateStatus(ctx);
    }
  }
  async function rebindSelected(ctx:ExtensionContext,id:string,live:()=>boolean,selectionLive:()=>boolean,queued?:QueuedRebind):Promise<void> {
    const bindingLive=live();
    if(!bindingLive || !selectionLive()) {
      if(queued?.update.state==='pending' && modelUpdate===queued.update) {
        modelUpdate=undefined;
        if(bindingLive)updateStatus(ctx);
      }
      return;
    }
    const owner=provider.state,registry=ctx.modelRegistry;
    if(owner.lastError || discoverySkipped() || providerDisabled(registry,PROVIDER)){updateStatus(ctx);return;}
    // Command contexts snapshot ctx.model; the query facade reads the live selection.
    const selected=ctx.models.current();
    if(selected?.provider!==PROVIDER || selected.id!==id){updateStatus(ctx);return;}
    if(owner.lastGood || queued && queued.scopeRevision!==owner.catalogScopeRevision){
      if(queued?.update===modelUpdate)modelUpdate=undefined;
      updateStatus(ctx);return;
    }
    if(queued) {
      const receipt=selectionReceipt(ctx,id,queued.revision,queued.floor);
      if(receipt!=='accepted' || !sameCatalogAuthority(queued.catalog,owner.catalog)) {
        if(modelUpdate===queued.update) {
          modelUpdate=undefined;
          updateStatus(ctx);
        }
        if(receipt==='waiting') {
          const now=performance.now();
          if(now<(queued.deadline??=now+discoveryWaitMs))scheduleIdleRebind(ctx,()=>rebindSelected(ctx,id,live,selectionLive,queued));
        }
        return;
      }
    }
    if(provider.catalogAuthority(ctx,owner.catalog)!=='current'){updateStatus(ctx);return;}
    const current=selectionTarget(ctx,selected);
    if(!current)return;
    if(!ctx.isIdle()) {
      const blocked=selectionBlock(ctx,current);
      if(blocked){setModelUpdate(ctx,id,blocked);return;}
      const next={update:setModelUpdate(ctx,id,'pending'),catalog:owner.catalog,scopeRevision:owner.catalogScopeRevision,
        revision:owner.controlRevision,floor:owner.discoveryFloor};
      // agent_end can precede the host becoming idle. A managed timer also covers
      // discovery completing during that unwind, without another catalog request.
      scheduleIdleRebind(ctx,()=>rebindSelected(ctx,id,live,selectionLive,next));
      return;
    }
    if(preserveSelection(ctx)){setModelUpdate(ctx,id,'deferred');return;}
    // Waiting for idle can outlive a picker refresh; the write cannot.
    const {catalog,catalogScopeRevision,discoveryGeneration,discoveryFloor,controlRevision}=owner;
    const active=()=>live() && selectionLive();
    const result=await writeSelection(ctx,current,()=>active() && discoveryGeneration===owner.discoveryGeneration &&
      controlRevision===owner.controlRevision && provider.catalogAuthority(ctx,catalog)==='current');
    if(!result || !queued)return;
    const retired=queued.update.state==='pending' && modelUpdate===queued.update;
    if(retired)modelUpdate=undefined;
    if(!active())return;
    if(retired)updateStatus(ctx);
    const latest=ctx.models.current();
    // An obsolete success can leave this selection on old metadata. Repair
    // it once; obsolete failures and intervening selections are not retries.
    if(result!=='obsolete-success' || discoveryFloor!==owner.discoveryFloor || catalogScopeRevision!==owner.catalogScopeRevision ||
      latest?.provider!==PROVIDER || latest.id!==id || !sameModelMetadata(current,latest))return;
    const deadline=performance.now()+discoveryWaitMs;
    const selectionEntryId=()=>{
      const branch=ctx.sessionManager?.getBranch?.();
      if(!branch)return;
      for(let i=branch.length-1;i>=0;i--) {
        const entry=branch[i];
        if(entry.type==='model_change')return entry.id;
      }
    };
    const entryId=selectionEntryId();
    const reconcile=async()=>{
      if(!active() || catalogScopeRevision!==owner.catalogScopeRevision || performance.now()>=deadline || !ctx.isIdle() || preserveSelection(ctx) ||
        selectionEntryId()!==entryId || owner.lastError || owner.lastGood || discoverySkipped() || providerDisabled(registry,PROVIDER))return;
      const selected=ctx.models.current();
      if(!selected || !sameModelMetadata(latest,selected))return;
      const receipt=selectionReceipt(ctx,id,controlRevision,discoveryFloor);
      if(receipt==='waiting')scheduleIdleRebind(ctx,reconcile);
      if(receipt!=='accepted' || !sameCatalogAuthority(catalog,owner.catalog))return;
      const row=selectionTarget(ctx,selected);
      if(!row)return;
      const {catalog:replacement,discoveryGeneration:generation,controlRevision:revision}=owner;
      await writeSelection(ctx,row,()=>active() && generation===owner.discoveryGeneration && revision===owner.controlRevision &&
        provider.catalogAuthority(ctx,replacement)==='current');
    };
    await reconcile();
  }
  async function discoverCatalog(ctx:ExtensionContext,owner:Owner,intent:DiscoveryIntent,sourceLive:()=>boolean):Promise<Observation|undefined> {
    const {discoveryAttempts,catalog,lastGood,lastSuccess,lastError,lastFailure}=owner;
    const pass=await refreshPrimary(owner,ctx.modelRegistry,intent);
    const {accepted}=pass;
    // A superseded manager follows the winner without rebinding or projecting twice.
    if(!sourceLive() || pass.generation!==owner.discoveryGeneration)return;
    if(intent.reused)return accepted?{generation:pass.generation,acceptedCatalog:owner.catalog}:undefined;
    // A configured manager can shadow the extension. An advanced attempt
    // counter alone is not success: OMP's timeout doesn't cancel the callback.
    const invoked=owner.discoveryAttempts!==discoveryAttempts;
    // Live settings can change while OMP resolves credentials or awaits the GET.
    const disabledIds=readDisabledProviders(ctx.modelRegistry);
    if(!disabledIds)owner.settingsUnreadable=true;
    const disabled=!disabledIds || disabledIds.includes(PROVIDER);
    const skipped=!disabled && !owner.settingsUnreadable && accepted && !invoked?discoveryAttempts:undefined;
    if(!disabled && accepted && invoked && owner.catalog!==catalog && !owner.lastError) {
      if(!owner.lastGood)recordCatalogAcceptance(owner,owner.catalog,ctx.modelRegistry);
      // Speech is a separate projection. A stale companion never invalidates the primary.
      const speech=provider.speechProvider;
      if(speech && ctx.modelRegistry.hasProvider?.(speech) && !disabledIds.includes(speech)) {
        const acceptedSpeech=await refreshSpeech(owner,ctx.modelRegistry,speech);
        if(!sourceLive() || pass.generation!==owner.discoveryGeneration)return;
        owner.speechRefreshFailed=!acceptedSpeech;
      } else owner.speechRefreshFailed=false;
      return {generation:pass.generation,acceptedCatalog:owner.catalog};
    }
    invalidateDiscovery(owner);
    if(skipped!==undefined)return {generation:owner.discoveryGeneration,skippedAt:skipped};
    // The callback may have published just before the host rejected its result.
    owner.catalog=catalog;owner.lastGood=lastGood;owner.lastSuccess=lastSuccess;
    if(disabled || owner.settingsUnreadable) {
      owner.lastError=lastError;owner.lastFailure=lastFailure;
    } else if(!invoked || !owner.lastError) {
      owner.lastError='OMP did not accept the OmniRoute discovery result';
      owner.lastFailure=undefined;
    }
    return {generation:owner.discoveryGeneration};
  }
  // A stale caller must neither schedule a trailing pass nor notify the new session.
  async function refresh(ctx:ExtensionContext,startup=false,share?:ShareObservation):ReturnType<Observe> {
    const generation=sessionGeneration;
    const owner=provider.state;
    const registry=ctx.modelRegistry,source=discoverySource(registry);
    const sourceLive=()=>source===discoverySource(registry);
    const live=()=>generation===sessionGeneration && sourceLive();
    const revision=owner.controlRevision;
    if(pending) {
      const current=pending;
      const represented=current.generation===generation && current.revision===revision && current.source===source;
      const activeGeneration=share && owner.discoveryPending?owner.discoveryGeneration:undefined;
      const attempts=owner.discoveryAttempts;
      const observed=await current.work;
      // Startup can reuse a settled warm roster. A tick covered by real I/O,
      // including an active GET joined by another tick, needs no trailing pass.
      const warm=current.intent.reused && !current.intent.periodic &&
        (!share || observed?.generation!==activeGeneration && attempts===owner.discoveryAttempts);
      if((!represented || !startup && warm) && live())return refresh(ctx,startup,share);
      return live() && observed?.generation===owner.discoveryGeneration?observed:undefined;
    }
    const intent:DiscoveryIntent={startup,periodic:!!share};
    const work=(async()=>{
      let observed:Observation|undefined;
      const current=()=>live() && (!observed || observed.generation===owner.discoveryGeneration);
      const signal=provider.inspection.diagnosticSignal;
      let wireId:string|undefined;
      const selectionLive=()=>{
        if(signal?.aborted)return false;
        const wire=provider.wireSessionId(ctx);
        // A first turn can assign its wire while a metadata update is queued.
        return (wireId??=wire)===wire;
      };
      try {
        const canceledUpdate=cancelIdleRebind && modelUpdate?.state==='pending'?modelUpdate:undefined;
        clearIdleRebind();
        if(canceledUpdate && modelUpdate===canceledUpdate) {
          modelUpdate=undefined;
          if(live() && revision===owner.controlRevision && selectionLive())updateStatus(ctx);
        }
        // Once fired, the timer's setModel can still be awaiting authentication.
        // Let that write land before comparing the next roster to the selection.
        if(idleRebind)await idleRebind;
        if(!live())return;
        observeChanges(ctx,owner.catalog);
        const disabledIds=readDisabledProviders(ctx.modelRegistry);
        owner.settingsUnreadable=disabledIds===undefined;
        if(!disabledIds) {
          skippedAt=undefined;modelUpdate=undefined;
          updateStatus(ctx);
          return {generation:owner.discoveryGeneration};
        }
        const disabled=disabledIds.includes(PROVIDER);
        const observe:Observe=async()=>{
          const discovery=disabled?{generation:owner.discoveryGeneration}:discoverCatalog(ctx,owner,intent,sourceLive);
          if(!owner.config.judgments)return discovery;
          const enabled=judgmentProviders.filter(id=>!disabledIds.includes(id));
          const [result,results]=await Promise.all([discovery,Promise.all(enabled.map(id=>refreshProvider(ctx.modelRegistry,id)))]);
          return result && {...result,failedJudgments:enabled.filter((_,index)=>!results[index])};
        };
        const result=await (share?share(observe):observe());
        if(!live() || !result || result.generation!==owner.discoveryGeneration)return;
        observed=result;
        if(!disabled)skippedAt=result.skippedAt;
        if(result.failedJudgments)failedJudgments=result.failedJudgments;
        if(disabled || owner.settingsUnreadable || providerDisabled(ctx.modelRegistry,PROVIDER)){
          updateStatus(ctx);return observed;
        }
        provider.syncModels(ctx);
        if(!current())return;
        const selected=ctx.models.current();
        if(result.acceptedCatalog===owner.catalog && revision===owner.controlRevision && !owner.lastError && selected?.provider===PROVIDER)
          await rebindSelected(ctx,selected.id,live,selectionLive);
      } catch(error) {
        if(!current())return;
        skippedAt=undefined;
        owner.lastError=error instanceof Error?error.message:'OmniRoute refresh failed';
        owner.lastFailure=classifyGatewayError(error);
      }
      if(!current())return;
      if(owner.lastError || discoverySkipped()){clearIdleRebind();modelUpdate=undefined;}
      observeChanges(ctx,observed?.acceptedCatalog,true);
      updateStatus(ctx);
      return observed??{generation:owner.discoveryGeneration};
    })();
    pending={work,generation,revision,source,intent};
    try {const observed=await work;return live() && observed?.generation===owner.discoveryGeneration?observed:undefined;}
    finally {
      pending=undefined;
      if(live())await access?.update(ctx);
    }
  }
  function stop(next?:ExtensionContext,shutdown?:ExtensionContext,reloading=false):void|Promise<void> {
    sessionGeneration++;clearIdleRebind();modelUpdate=undefined;activeContext=undefined;
    cancelInterval?.();cancelInterval=undefined;
    access?.retire();
    // Detach first on reload so snapshotReload() sees the live inspection binding before release().
    const result=provider.detach(next?.modelRegistry,shutdown,reloading);
    provider.activity?.release();
    return result;
  }
  function start(ctx:ExtensionContext):void {
    stop(ctx);
    const previous=provider.state;
    provider.attach(ctx);
    activeContext=ctx;
    provider.activity?.bind(ctx);
    if(previous!==provider.state){skippedAt=undefined;failedJudgments=[];alertBaseline=undefined;lastChanges=undefined;}
    provider.syncModels(ctx);
    updateUsageWidget(provider,ctx,'reset');
    const owner=provider.state;
    cancelInterval=attachPeriodic(owner,ctx.modelRegistry,{
      arm(tick){
        const timer=ctx.setInterval(tick,owner.config.refreshMs);
        return ()=>ctx.clearTimer(timer);
      },
      refresh:share=>refresh(ctx,false,share),
    });
  }
  pi.on('session_start',async(_event,ctx)=>{
    start(ctx);
    if(modelRejectionPainted)updateStatus(ctx);
    // Only an accepted recent GET with the actual discovery authority is reusable.
    if(await refresh(ctx,true) && hasWarning())show(ctx,summary(ctx),'warning');
  });
  async function transition(_event:unknown,ctx:ExtensionContext):Promise<void> {
    start(ctx);
    updateStatus(ctx);
    await access?.update(ctx);
  }
  pi.on('session_switch',transition);
  pi.on('session_branch',transition);
  pi.on('session_tree',async(_event,ctx)=>{
    // A tree selection can keep both transcript and wire IDs. Retire every
    // pending approval, monitor and selected private collection from the old leaf.
    provider.inspection.cancelDiagnostics();
    access?.retire();
    provider.activity?.navigate(ctx);
    updateUsageWidget(provider,ctx,'reset');
    if(modelRejectionPainted)updateStatus(ctx);
    await access?.update(ctx);
  });
  // /clear rotates the provider session without changing the transcript binding.
  pi.on('session_clear',(_event,ctx)=>{
    provider.resetWireSession();
    if(ctx){
      updateUsageWidget(provider,ctx,'reset');
      void access?.update(ctx);
    }
    clearIdleRebind();
    const wasPending=modelUpdate?.state==='pending';
    if(wasPending)modelUpdate=undefined;
    if(ctx && (wasPending || modelRejectionPainted))updateStatus(ctx);
  });
  // session.compacting carries the wire ID. The earlier session_before_compact
  // veto hook carries none and subscribing to it disables background compaction.
  pi.on('session.compacting',event=>provider.compacting(event.sessionId));
  pi.on('session_compact',()=>provider.compacting());
  pi.on('auto_compaction_end',()=>provider.compacting());
  pi.on('session_shutdown',(event,ctx)=>{
    const reloading=(event as {reason?:string}|undefined)?.reason==='reload';
    if(ctx)updateUsageWidget(provider,ctx,'shutdown');
    return stop(undefined,ctx,reloading);
  });
  pi.on('agent_end',async(event,ctx)=>{
    provider.foreground(false);
    if(ctx){
      if(event.willContinue!==true && (modelRejectionPainted || provider.activity?.modelUnavailable(ctx)))updateStatus(ctx);
      else updateUsageWidget(provider,ctx);
      await access?.update(ctx);
    }
  });
  async function prepareTurn(event:{type:string},ctx:ExtensionContext):Promise<void> {
    const generation=sessionGeneration;
    // A picker can replace a cached selection, or a different registry can
    // clear the provider-wide hook without changing this session's roster.
    provider.syncModels(ctx,true);
    if(generation!==sessionGeneration)return;
    if(event.type==='before_agent_start')await access?.update(ctx);
    if(generation!==sessionGeneration)return;
    const selected=ctx.models.current();
    provider.foreground(!selected || selected.provider===PROVIDER);
    updateUsageWidget(provider,ctx);
    // v6-session resume guard: sessions persisted before v7.0 may reference retired omniroute-chat.
    if(event.type!=='agent_start' && selected?.provider===PROVIDER && selected.api==='omniroute-chat') {
      show(ctx,'The legacy omniroute-chat lane was retired. Run /omniroute status refresh and select a current chat model before retrying.','warning');
    }
  }
  pi.on('before_agent_start',prepareTurn);
  // Bare resume and manual retry can bypass before_agent_start.
  pi.on('agent_start',(event,ctx)=>{
    provider.activity?.clearModelRejection();
    if(modelRejectionPainted)updateStatus(ctx);
    return prepareTurn(event,ctx);
  });
  function commandLive(ctx:ExtensionContext):()=>boolean {
    const generation=sessionGeneration;
    const registry=ctx.modelRegistry,source=discoverySource(registry);
    let wireId=provider.wireSessionId(ctx);
    const signal=provider.inspection.diagnosticSignal;
    return ()=>{
      if(signal?.aborted!==false || generation!==sessionGeneration || source!==discoverySource(registry))return false;
      const wire=provider.wireSessionId(ctx);
      return (wireId??=wire)===wire;
    };
  }
  add('status refresh',{description:'Refresh the omniroute catalog without changing other providers',handler:async(args,ctx)=>{
    if(args.trim())return show(ctx,'Usage: /omniroute status refresh','warning');
    const live=commandLive(ctx);
    const refreshed=await refresh(ctx);
    if(!live())return;
    if(refreshed)show(ctx,summary(ctx),hasWarning(ctx)?'warning':'info');
    else show(ctx,'omniroute catalog refresh was superseded. Use /omniroute status to check the current catalog.','warning');
  }});
  add('status',{description:'Show discovery, selected model, chat interception and last doctor checks offline',handler:async(args,ctx)=>{
    if(args.trim())return show(ctx,'Usage: /omniroute status [refresh|changes]','warning');
    updateStatus(ctx);show(ctx,summary(ctx),hasWarning(ctx)?'warning':'info');
  }});
  add('status changes',{description:'Show the latest meaningful catalog change',handler:async(args,ctx)=>{
    if(args.trim())return show(ctx,'Usage: /omniroute status changes','warning');
    const changes=currentChanges(ctx);
    if(!changes)return show(ctx,'No catalog changes observed for the current discovery scope.');
    const catalog=provider.state.catalog;
    if(!affected || catalog!==alertBaseline?.catalog || !catalogAccepted(provider.state,catalog,ctx.modelRegistry) ||
      provider.catalogAuthority(ctx,catalog)!=='current')return show(ctx,changes);
    const live=commandLive(ctx);
    const roles=await affected(ctx,changes.changes,catalog);
    if(live() && catalogAccepted(provider.state,catalog,ctx.modelRegistry) && changes===currentChanges(ctx))
      show(ctx,{...changes,affectedRoles:roles??'unavailable'});
  }});
  return {start,refresh:async(ctx:ExtensionContext)=>!!await refresh(ctx),commandLive,discoverySkipped,
    get changes(){return activeContext && currentChanges(activeContext)?.changes;}};
}
