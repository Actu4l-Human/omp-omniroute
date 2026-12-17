import type {ExtensionAPI,ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import {PROVIDER,type Catalog} from './catalog.ts';
import type {OperationHost} from './operations.ts';
import {branchRevision} from './recovery.ts';
import {containsCredential,validCredential} from './redaction.ts';
import {toolMode,type ToolVisibility} from './tool-visibility.ts';

/** Passive reads never start OAuth, change credential affinity or contact the gateway. */
export async function currentAuthority(ctx:ExtensionContext,host:Pick<OperationHost,'provider'>){
  const {provider}=host,{inspection,state}=provider,{modelRegistry:registry}=ctx;
  const signal=inspection.diagnosticSignal,auth=registry?.authStorage;
  if(!signal || signal.aborted || !provider.ownsSource(ctx) || auth?.credentials?.hasOAuth?.(PROVIDER) || auth?.keys?.source?.(PROVIDER)?.kind==='oauth')return;
  const wire=provider.wireSessionId(ctx),revision=branchRevision(ctx),generation=auth?.credentials?.generation;
  const options={signal:AbortSignal.any([signal,AbortSignal.timeout(Math.min(2000,state.config.timeoutMs))]),recordAffinity:false};
  const key=validCredential(await (auth?.keys?.get?auth.keys.get(PROVIDER,wire,options):registry.getApiKeyForProvider(PROVIDER,wire,options)));
  const current=()=>!signal.aborted && inspection===provider.inspection && state===provider.state && registry===ctx.modelRegistry &&
    generation===registry.authStorage?.credentials?.generation && wire===provider.wireSessionId(ctx) &&
    revision===branchRevision(ctx) && provider.ownsSource(ctx);
  if(key && !options.signal.aborted && current())return {key,current,wire};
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
  async function update(ctx:ExtensionContext,planning?:boolean){
    const revision=++sequence;
    const {config,catalog}=provider.state;
    if(!visibility && !config.sessionRecovery && !config.composer)return;
    const authority=await currentAuthority(ctx,host).catch(()=>undefined);
    if(revision!==sequence || catalog!==provider.state.catalog || config!==provider.state.config)return;
    const {key,current,wire}=authority??{};
    const {lastSuccess,lastGood,lastError,settingsUnreadable}=provider.state;
    const connected=!!key && !!current?.() && provider.ownsCatalog(key) && lastSuccess!==undefined && !lastGood && !lastError && !settingsUnreadable;
    const scope=key?activity?.scope(key):undefined,binding=provider.inspection.binding;
    const changed=scope!==lastScope || binding!==lastBinding;
    if(changed && config.sessionRecovery && activity){
      const evidence=key?activity.recover(key):undefined;
      activity.onLayout?.(evidence?.layout,ctx);
      if(evidence?.hints.length && ctx.hasUI && ctx.agent?.kind==='main'){
        ctx.ui.notify(`omniroute · ${evidence.hints.length} saved observations on this branch. Review /omniroute-recovery. No remote work restarted.`,'info');
      }
    }
    if(config.composer){
      if(!connected)view=undefined;
      else if(changed || view?.()?.catalog!==catalog){
        const valid=current!;
        view=completions(catalog,[key,host.envKey,wire,ctx.sessionManager.getSessionId()],()=>valid() && catalog===provider.state.catalog &&
          !provider.state.lastError && !provider.state.lastGood && !provider.state.settingsUnreadable);
      }
    }
    lastScope=scope;lastBinding=binding;
    if(visibility){
      const blocked=!!key && (!!activity?.restriction(key) || !!insights?.signals(key)?.keyBlocked);
      await visibility.update(toolMode(ctx,connected,blocked,planning));
    }
  }
  if(visibility){
    pi.on('mode_changed',(event,ctx)=>update(ctx,event.state.plan.status==='active'));
    pi.on('credential_disabled',async event=>{
      if(event.provider!==PROVIDER)return;
      sequence++;view=undefined;
      await visibility.update('none');
    });
  }
  return {update,snapshot:()=>view?.(),retire(){sequence++;view=undefined;lastBinding=undefined;lastScope=undefined;}};
}
