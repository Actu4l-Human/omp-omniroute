import {AsyncLocalStorage} from 'node:async_hooks';
import type {ExtensionContext,SessionBeforeCompactEvent,SessionBeforeCompactResult} from '@oh-my-pi/pi-coding-agent';
import type {ActionHost} from './command-router.ts';
import {PROVIDER} from './catalog.ts';
import {asRecord} from './gateway.ts';
import type {runRemoteCompaction as runNative} from './compaction.ts';
import {runOperation,withWorkingMessage,type OperationHost} from './operations.ts';
import {containsCredential,credentialDigest} from './redaction.ts';
import {roleSettings} from './role-diagnostics.ts';
import {currentAuthority} from './session-access.ts';
import {sessionTag} from './telemetry.ts';

interface Ticket {
  claimed:boolean;
  run:(event:SessionBeforeCompactEvent,ctx:ExtensionContext)=>Promise<SessionBeforeCompactResult>;
}

// OMP's saved-ID collector intentionally skips ephemeral and anonymous atoms.
function hasSecretAtom(text:unknown):boolean{
  if(Array.isArray(text))return text.some(hasSecretAtom);
  const atom=asRecord(text);
  return atom?.type==='secret' || atom?.type==='paste' && hasSecretAtom(atom.content);
}

// This hook receives raw preparation, not the private host obfuscator. Do not
// bypass protected histories or read secret values to try to reproduce it.
async function privacyPolicy(ctx:ExtensionContext,profileDir?:string){
  const [{settings},{lookup},{readSkillPromptDetails,SKILL_PROMPT_MESSAGE_TYPE}]=await Promise.all([
    roleSettings(ctx,profileDir),import('@oh-my-pi/pi-coding-agent/config/registry'),import('@oh-my-pi/pi-coding-agent/session/messages'),
  ]);
  const mode=lookup('secrets.enabled');
  if(!settings || !mode || !['auto','off'].includes(String(mode.get(settings))))return;
  const revision=settings.revision;
  for(const entry of ctx.sessionManager.getBranch()){
    if(entry.type==='message' && entry.message.role==='user' && hasSecretAtom(entry.message.richText))return;
    if(entry.type==='custom_message' && entry.customType===SKILL_PROMPT_MESSAGE_TYPE){
      const details=readSkillPromptDetails(entry.details);
      if(hasSecretAtom(details?.richText) || hasSecretAtom(details?.argsRichText) || hasSecretAtom(details?.bodyRichText))return;
    }
  }
  return ()=>revision===settings.revision;
}

/** The global SDK endpoint switch bypasses the extension's transport. Keep the
 * authorization local to one explicit foreground compact, never a cached row. */
export function registerCompaction({pi,add}:ActionHost,host:OperationHost){
  const {provider}=host,scope=new AsyncLocalStorage<Ticket>();
  let armed:Ticket|undefined,hooked=false;
  // Register lazily on first armed invocation so opting into OMNIROUTE_REMOTE_COMPACTION
  // does not disable OMP's native speculative compaction before a manual remote compact runs.
  function ensureHook(){
    if(hooked)return;
    hooked=true;
    pi.on('session_before_compact',async(event,ctx)=>{
      if(!armed)return;
      if(armed!==scope.getStore() || armed.claimed || event.signal.aborted)return {cancel:true};
      armed.claimed=true;
      try{return await armed.run(event,ctx);}catch{return {cancel:true};}
    });
  }
  add('context compact',{description:'Review one native compaction of a verified Responses conversation',async handler(args,ctx){
    if(args.trim()){ctx.ui.notify('Usage: /omniroute context compact (current verified Responses model only)','warning');return;}
    await runOperation({...host,ctx},async op=>{
      const {config}=op,session=ctx.sessionManager,id=session.getSessionId(),leaf=session.getLeafId?.();
      const model=ctx.models.current(),wire=provider.wireSessionId(ctx);
      const catalog=provider.state.catalog,source=provider.sourceWitness?.(ctx);
      const attached=()=>ctx.hasUI && ctx.mode==='tui' && ctx.agent?.kind==='main' && !ctx.hasPendingMessages?.() &&
        source===provider.sourceWitness?.(ctx) &&
        ctx.sessionModes?.getState().plan.status!=='active' && session===ctx.sessionManager && session.getLeafId?.()===leaf &&
        provider.state.catalog===catalog && provider.readiness(ctx) && provider.state.config===config && model===ctx.models.current();
      const available=()=>op.current() && op.catalogCurrent() && attached();
      if(!id || !leaf || !model || model.provider!==PROVIDER || model.api!=='openai-responses' || model.baseUrl!==config.baseUrl ||
        !config.remoteCompaction || config.leases || config.bypassCache || config.bypassMemory || config.noLog || config.compression ||
        !ctx.isIdle() || !available() || !ctx.compact || armed || op.hasSecret(model.id)){
        op.notify('Remote compaction requires an idle main terminal, a fresh direct Responses model and compatible privacy and lease settings.','warning');return;
      }
      const mode=op.catalog.metadata.get(model.id)?.remoteCompaction;
      if(!mode){op.notify('No verified compact protocol for this exact model. Review its trusted remote_compaction override.','warning');return;}
      const policy=await privacyPolicy(ctx,op.profileDir).catch(()=>undefined);
      if(!policy || !policy()){
        op.notify('Cannot safely send this history through the extension. Use OMP /compact for protected sessions or unavailable host privacy settings.','warning');return;
      }
      const [{runRemoteCompaction},{convertToLlm},accounting,{applyReportedUsageCost}]=await Promise.all([import('./compaction.ts'),
        import('@oh-my-pi/pi-coding-agent/session/messages'),import('@oh-my-pi/pi-coding-agent/session/model-usage-journal').catch(()=>undefined),
        import('@oh-my-pi/pi-ai/providers/openai-shared')]);
      const allowed=()=>available() && policy() && !op.spendSignals?.keyBlocked && !op.spendSignals?.blockedModels.has(model.id);
      if(!allowed() || !ctx.isIdle() || !await op.confirm(`Approve native ${mode.toUpperCase()} compaction?`,
        `Send the current conversation history, including messages, tool output and any retained attachments, to ${model.id} via the configured gateway. This may contain private text and incur charges. The extension cannot apply OMP’s private obfuscator. Confirm only if this history is safe to share.\nOMP will save the provider’s opaque replacement history. Replay requires this exact model, gateway, key and session. No automatic retry or fallback.`))return;
      const authority=await currentAuthority(ctx,host);
      if(authority && !op.current())await op.revalidate!();
      if(!authority || !allowed() || !op.localApprovalCurrent?.() || !authority.current() ||
        credentialDigest(authority.key,config.baseUrl,'compact')!==op.hash('compact'))return;
      const restricted=host.activity?.guard(ctx,authority.key);
      if(restricted){op.notify(restricted,'warning');return;}
      // Abort the host operation too, before its 30-second extension deadline:
      // a timed-out hook without a result can otherwise start OMP's summarizer.
      const deadline=AbortSignal.any([op.signal,AbortSignal.timeout(24_000)]);
      let completed=false,attempted=false,revoked:unknown;
      let result:Awaited<ReturnType<typeof runNative>>|undefined;
      const journal=accounting?.journalCompletion?.(session,{purpose:'compaction:remote',usageOnly:true});
      const ticket:Ticket={claimed:false,async run(event,active){
        const signal=AbortSignal.any([deadline,event.signal]);
        // After the single POST, finish reading privately across an unrelated
        // auth-store update. Require fresh proof before returning any history.
        const current=()=>armed===ticket && !signal.aborted && !event.customInstructions && active.sessionManager===session &&
          active.modelRegistry===ctx.modelRegistry && active.models.current()===model &&
          (attempted?authority.bound() && attached() && policy():allowed() && authority.current());
        if(!current())return {cancel:true};
        const response=await runRemoteCompaction({mode,model,baseUrl:config.baseUrl,preparation:event.preparation,apiKey:authority.key,
          ownerTag:sessionTag(id),sessionTag:config.stickySessions && wire?sessionTag(wire):undefined,
          convertToLlm:messages=>convertToLlm(messages,model),
          signal,timeoutMs:config.timeoutMs,current,sensitive:text=>containsCredential(text,[authority.key,host.envKey,id,wire]),
          fetch:async(url,init)=>{
            if(attempted || !current())throw new Error('Compaction authorization expired');
            const check=await currentAuthority(ctx,host);
            if(!check || check.key!==authority.key || !current() || host.activity?.restriction(check.key))throw new Error('Compaction authorization expired');
            attempted=true;
            return host.fetchImpl(url,init);
          }});
        if(!current())return {cancel:true};
        try{await op.revalidate!({force:true,signal});}
        catch(error){revoked=error;return {cancel:true};}
        if(!current() || !allowed())return {cancel:true};
        result=response;
        return {compaction:response.compaction};
      }};
      try{
        ensureHook();
        armed=ticket;
        // Force the foreground path that asks extensions for a result. The
        // built-in "remote" mode instead requires ambient provider eligibility.
        await withWorkingMessage(ctx,'Remote compaction',()=>scope.run(ticket,()=>ctx.compact({mode:'soft',signal:deadline,suppressContinuation:true,
          onComplete:saved=>{completed=!!result && saved.preserveData?.openaiRemoteCompaction===result.compaction.preserveData?.openaiRemoteCompaction;}})));
      }catch{/* No raw provider/SDK error reaches the terminal. */}
      finally{armed=undefined;}
      if(revoked)throw revoked;
      if(attempted && !op.current())await op.revalidate!({signal:deadline});
      // The hook cannot append while the host is deciding which history to
      // replace. Account only the content-free native usage, on its owner.
      if(result){
        const {usageMessage,reportedUsd}=result;
        if(usageMessage){
          // Native compaction prices all components and their sum together.
          if(config.reportedCost && reportedUsd!==undefined)applyReportedUsageCost(usageMessage.usage,reportedUsd);
          journal?.(usageMessage);
        }
        if(reportedUsd!==undefined)op.recordCost?.({usage:{cost:reportedUsd}});
        if(config.inspectRequests && op.current())host.receipts?.record(op,{operation:'compaction',outcome:completed?'completed':'received',
          reportedUsd,route:{requestedModel:model.id,transport:'openai-responses'}});
      }
      if(completed)op.notify(`Native ${mode.toUpperCase()} compaction applied. No extra model turn was requested.`);
      else op.notify(attempted?'Native compaction was not confirmed. Check the history and gateway before retrying; the request may have been billed.':
        'The history could not be compacted safely or did not need compaction. No remote request was sent.','warning');
    });
  }});
}
