import type {ExtensionAPI,ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import {PROVIDER,type Catalog} from './catalog.ts';
import {catalogAccepted} from './catalog-acceptance.ts';
import type {OperationHost} from './operations.ts';
import {branchRevision} from './recovery.ts';
import {containsCredential} from './redaction.ts';
import {stableOperatorKey} from './registry-guard.ts';
import {toolMode,type ToolVisibility} from './tool-visibility.ts';

/** Passive reads never start OAuth, change credential affinity or contact the gateway. */
export async function currentAuthority(ctx:ExtensionContext,{provider}:Pick<OperationHost,'provider'>){
  const {inspection,state}=provider,{modelRegistry:registry,sessionManager}=ctx;
  const signal=inspection.diagnosticSignal,auth=registry?.authStorage,credentials=auth?.credentials;
  if(!signal || signal.aborted || !provider.ownsSource(ctx) || credentials?.hasOAuth?.(PROVIDER))return;
  const source=auth?.keys?.source?.(PROVIDER)?.kind;
  const wire=provider.wireSessionId(ctx),revision=branchRevision(ctx),sessionId=sessionManager?.getSessionId?.();
  const bound=()=>!signal.aborted && inspection===provider.inspection && state===provider.state && registry===ctx.modelRegistry &&
    auth===registry.authStorage && credentials===auth?.credentials && sessionManager===ctx.sessionManager &&
    sessionId===sessionManager?.getSessionId?.() && !credentials?.hasOAuth?.(PROVIDER) &&
    source===auth?.keys?.source?.(PROVIDER)?.kind && wire===provider.wireSessionId(ctx) && revision===branchRevision(ctx) && provider.ownsSource(ctx);
  const deadline=AbortSignal.any([signal,AbortSignal.timeout(Math.min(2000,state.config.timeoutMs))]);
  const verified=await stableOperatorKey(registry,wire,deadline,bound);
  if(!verified?.key)return;
  const {key,generation}=verified;
  const current=()=>generation===credentials?.generation && bound();
  if(current())return {key,current,bound,wire};
}

/** Only allowlisted, public selector strings cross into synchronous completion.
 * Store neither a key nor a closure over an authorization result. */
function completions(catalog:Catalog,secrets:(string|undefined)[],current:()=>boolean){
  const rejected=new Set<string>();
  for(const rows of [catalog.metadata,catalog.rejections,catalog.video,catalog.moderation]){
    if(rows)for(const id of rows.keys())if(containsCredential(id,secrets))rejected.add(id);
  }
  return ()=>current()?{catalog,isPrivate:(text:string)=>rejected.has(text) || text.split(' ').some(word=>rejected.has(word))}:undefined;
}

/** Re-evaluate at OMP activity boundaries, never by auth or quota polling. */
export function sessionAccess(pi:ExtensionAPI,host:OperationHost,visibility?:ToolVisibility){
  const {provider,activity,insights}=host;
  let view:ReturnType<typeof completions>|undefined;
  let lastScope:string|undefined,lastBinding:symbol|undefined,sequence=0;
  let dailyReview:(()=>boolean)|undefined;
  async function update(ctx:ExtensionContext,planning?:boolean){
    const revision=++sequence;
    const {config,catalog}=provider.state;
    // Both an extension fallback and a models.yml override report "config".
    // Hide the previous snapshot while checking the actual key at this boundary.
    const previous=view;
    view=undefined;
    if(!visibility && !config.sessionRecovery && (!ctx.hasUI || ctx.agent?.kind==='sub' ||
      provider.state.lastSuccess===undefined || provider.state.lastGood || provider.state.lastError || provider.state.settingsUnreadable))return;
    const authority=await currentAuthority(ctx,host).catch(()=>undefined);
    if(revision!==sequence || catalog!==provider.state.catalog || config!==provider.state.config)return;
    const {key,current,wire}=authority??{};
    const connected=!!key && !!current?.() && provider.ownsCatalog(key) && catalogAccepted(provider.state,catalog,ctx.modelRegistry);
    const scope=key?activity?.scope(key):undefined,binding=provider.inspection.binding;
    const changed=scope!==lastScope || binding!==lastBinding;
    if(changed && config.sessionRecovery && activity){
      const evidence=key?activity.recover(key):undefined;
      activity.onLayout?.(evidence?.layout,ctx);
      if(evidence?.hints.length && ctx.hasUI && ctx.agent?.kind==='main'){
        ctx.ui.notify(`omniroute · ${evidence.hints.length} saved observations on this branch. Review /omniroute requests recovery. No remote work restarted.`,'info');
      }
    }
    if(connected && ctx.hasUI && ctx.agent?.kind!=='sub'){
      const valid=current!;
      dailyReview=config.dailyBudgetUsd?insights?.dailyReview(key,config.dailyBudgetUsd):undefined;
      view=!changed && previous?.()?.catalog===catalog?previous:
        completions(catalog,[key,host.envKey,wire,ctx.sessionManager.getSessionId()],()=>valid() &&
          catalogAccepted(provider.state,catalog,ctx.modelRegistry));
    }
    lastScope=scope;lastBinding=binding;
    if(visibility){
      const blocked=!!key && (!!activity?.restriction(key) || !!insights?.signals(key)?.keyBlocked);
      await visibility.update(toolMode(ctx,connected,blocked,planning));
    }
  }
  if(visibility)pi.on('mode_changed',(event,ctx)=>update(ctx,event.state.plan.status==='active'));
  pi.on('credential_disabled',async event=>{
    if(event.provider!==PROVIDER)return;
    sequence++;view=undefined;
    await visibility?.update('none');
  });
  function attention(){
    if(!view?.())return;
    const ledger=activity?.totals(lastScope),limit=provider.state.config.sessionBudgetUsd;
    return {
      budgetNeedsReview:!!dailyReview?.() || !!limit && (ledger?.reportedUsd===undefined || ledger.reportedUsd>=limit),
      uncertainWork:ledger?.hints.some(hint=>['submission_unknown','unknown','cancelling','incomplete'].includes(hint.status)),
    };
  }
  return {update,snapshot:()=>view?.(),attention,retire(){sequence++;view=undefined;dailyReview=undefined;lastBinding=undefined;lastScope=undefined;}};
}
