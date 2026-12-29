import type {ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import type {ActionHost} from './command-router.ts';
import {PROVIDER,type Config} from './catalog.ts';
import {fetchModelPresence,type ModelPresence} from './model-lookup.ts';
import {fetchModelHealth,runDoctor,runLivenessProbe,type DoctorReport} from './doctor.ts';
import {summarizeRequests} from './history.ts';
import {providerDisabled,stableOperatorKey} from './registry-guard.ts';
import {branchRevision} from './recovery.ts';
import {containsCredential,credentialDigest,redactCredentials} from './redaction.ts';
import type {Registration} from './registration.ts';
import {MESSAGES_USAGE,parseMessageArgs,querySessions,scopedSpend,type MessageArgs} from './session-query.ts';
import {browseSessions,fetchSessionMessages,fetchSessions,type AgentSessionsReport} from './sessions.ts';
import {fetchSpend,SPEND_RANGES} from './spend.ts';
import {redactText,sessionTag} from './telemetry.ts';
import {fetchUsageSnapshot} from './usage.ts';
import type {UsageReport} from '@oh-my-pi/pi-ai';
import type {UsageInsights} from './usage-insights.ts';
import {accountDisplays,reportSource,usageTabs,usageView,type DashboardReport,type ReportSource,type UsageTab,type UsageViewContext} from './usage-view.ts';

type NoticeType='info'|'warning'|'error';
interface DiagnosticOwner {
  sessionId:string|undefined;
  signal:AbortSignal|undefined;
  current:()=>boolean;
  resolveKey:(attempt?:AbortSignal)=>Promise<string|undefined>;
}
const sessionFlags=['--sort','--limit','--offset','--order','--from','--to','--project','--client'];
const sessionSorts=['lastSeen','firstSeen','requests','tokens','cost'];
const transcriptFlags=['--limit','--cursor','--order'];
const transcriptRefusal='Session transcripts are shown only in the interactive OMP terminal. No request sent.';
const spendChoices=[...SPEND_RANGES,'session','project'];
const spendUsage=`/omniroute usage spend [${SPEND_RANGES.join('|')}|session|project [name]]`;
const quotaWarning='With OMNIROUTE_LIVE_QUOTA_REFRESH=true, the gateway may run billable inference.';
const usageChoices=[...usageTabs.filter(tab=>tab!=='sessions'&&tab!=='spend'),'json','live','alias'] as const;
const consentMs=60_000;
const usageHelp=`/omniroute usage [${usageChoices.join('|')}|spend|sessions|pools [provider]]`;

function completions(prefix:string,choices:readonly string[],head='') {
  const matches=choices.filter(choice=>choice.startsWith(prefix)).map(choice=>({value:head+choice,label:choice}));
  return matches.length?matches:null;
}
function sessionCompletions(prefix:string) {
  const input=prefix.trimStart();
  const args=input.split(/\s+/),partial=args.pop()!;
  if(!args.length)return completions(partial,['current','messages',...sessionFlags]);
  // OMP replaces the entire argument prefix, not just the token under the cursor.
  const head=input.slice(0,input.length-partial.length);
  const previous=args.at(-1)!;
  if(args[0]==='messages'){
    if(args.length===1)return completions(partial,['current'],head);
    if(previous==='--order')return completions(partial,['asc','desc'],head);
    if(previous.startsWith('--')&&!previous.includes('='))return null;
    const used=args.slice(2).map(arg=>arg.split('=',1)[0]);
    return completions(partial,transcriptFlags.filter(flag=>!used.includes(flag)),head);
  }
  if(args[0]!=='current' && !args[0].startsWith('--'))return null;
  if(previous==='--sort')return completions(partial,sessionSorts,head);
  if(previous==='--order')return completions(partial,['asc','desc'],head);
  if(previous.startsWith('--'))return null;
  return completions(partial,sessionFlags.filter(flag=>!args.includes(flag)),head);
}

export function registerDiagnosticCommands(
  {pi,add}:ActionHost,config:Config,fetchImpl:typeof fetch,env:Record<string,string|undefined>,
  show:(ctx:ExtensionContext,data:unknown,type?:NoticeType,effectiveKey?:string)=>void,
  onDoctor:(report:DoctorReport)=>void,binding?:()=>unknown,provider?:Registration,insights?:UsageInsights,
  openPools?:(ctx:ExtensionContext,args:string)=>Promise<void>,
):{
  local:(ctx:ExtensionContext)=>DiagnosticOwner;
  health:(ctx:ExtensionContext,id:string,display?:(health:unknown,key?:string)=>void,attempt?:AbortSignal)=>Promise<unknown>;
  lookup:(ctx:ExtensionContext,id:string,display:(presence:ModelPresence,key?:string)=>void,attempt?:AbortSignal)=>Promise<void>;
} {
  const settings=()=>provider?.state.config??config;
  // Capture the cancellation scope before credentials; a wire reset may leave the ID undefined.
  function session(ctx:ExtensionContext):DiagnosticOwner {
    const inspection=provider?.inspection;
    const signal=inspection?.diagnosticSignal;
    const owner=binding?.(),source=provider?.sourceWitness?.(ctx);
    const wireId=()=>provider?provider.wireSessionId(ctx):ctx.sessionManager?.getSessionId?.();
    const sessionId=wireId(),registry=ctx.modelRegistry,baseUrl=settings().baseUrl;
    const manager=ctx.sessionManager,transcript=manager?.getSessionId?.(),branch=branchRevision(ctx);
    const auth=registry?.authStorage,store=auth?.credentials;
    const revision=()=>store?.generation;
    let generation=revision();
    const bound=()=>(!inspection || signal?.aborted===false) && owner===binding?.() && sessionId===wireId() &&
      manager===ctx.sessionManager && transcript===manager?.getSessionId?.() && branch===branchRevision(ctx) &&
      registry===ctx.modelRegistry && registry?.authStorage===auth && auth?.credentials===store &&
      settings().baseUrl===baseUrl && source===provider?.sourceWitness?.(ctx) &&
      (!provider || (provider.ownsDiagnostics?.(ctx)??provider.ownsSource(ctx)));
    const resolveKey=async(attempt?:AbortSignal)=>{
      if(!bound())return;
      const signals=[AbortSignal.timeout(settings().timeoutMs)];
      if(signal)signals.push(signal);
      if(attempt)signals.push(attempt);
      const verified=await stableOperatorKey(registry,sessionId,AbortSignal.any(signals),bound);
      if(!verified || !bound() || verified.generation!==revision())return;
      generation=verified.generation;
      return verified.key;
    };
    return {sessionId,signal,resolveKey,current:()=>bound() && generation===revision()};
  }
  function guardedFetch(current:()=>boolean,owner?:AbortSignal,attempt?:AbortSignal):typeof fetch {
    const signal=owner&&attempt?AbortSignal.any([owner,attempt]):owner??attempt;
    return async(input,init)=>{
      if(!current())throw new Error('OmniRoute request cancelled');
      if(!signal)return fetchImpl(input,init);
      return fetchImpl(input,{...init,signal:init?.signal?AbortSignal.any([signal,init.signal]):signal});
    };
  }
  async function quotaReport(config:Config,key:string,requestFetch:typeof fetch,signal?:AbortSignal,mode?:'live'|'stored'){
    const blocked=(mode==='live' || mode===undefined && config.liveQuotaRefresh) && provider?.activity?.restriction(key);
    if(blocked && mode==='live')throw new Error(blocked);
    const report=await fetchUsageSnapshot(config,key,requestFetch,signal,env.OMNIROUTE_API_KEY,blocked?'stored':mode);
    if(blocked)(report.notes??=[]).push(blocked);
    insights?.observe(key,report);
    return report;
  }
  function sessionFilter(source:ReportSource,id?:string){
    if(source!=='current')return;
    if(!id?.trim())throw new Error('The current OMP session ID is unavailable.');
    return sessionTag(id);
  }
  function reportRequest(source:ReportSource) {
    return (key:string,id:string|undefined,requestFetch:typeof fetch,signal?:AbortSignal):Promise<DashboardReport>=>{
      const config=settings(),envKey=env.OMNIROUTE_API_KEY;
      if(source==='usage')return quotaReport(config,key,requestFetch,signal);
      if(source==='sessions' || source==='current'){
        const tag=sessionFilter(source,id);
        const query=tag?new URLSearchParams({clientSessionId:tag}).toString():undefined;
        return fetchSessions(config,key,requestFetch,signal,query,undefined,envKey);
      }
      return fetchSpend(config,key,source,requestFetch,signal,envKey).then(report=>{
        if(!signal?.aborted)insights?.observeSpend(key,report);
        return report;
      });
    };
  }
  function lookupError(error:unknown,key:string) {
    return error instanceof Error?redactText(redactCredentials(error.message,[key,env.OMNIROUTE_API_KEY])):'OmniRoute lookup failed';
  }
  async function dashboard(ctx:ExtensionContext,tab:UsageTab,key:string,owner:DiagnosticOwner,liveReport?:UsageReport) {
    // RPC can advertise a UI but return without invoking the factory. Don't
    // start a second (possibly billable) read when falling back to JSON.
    let mounted=false,first=true,pools=false;
    let alias:{report:UsageReport;id:string}|undefined;
    const dialog=new AbortController();
    const signal=owner.signal?AbortSignal.any([owner.signal,dialog.signal]):dialog.signal;
    const current=()=>!signal.aborted && owner.current();
    const requestFetch=guardedFetch(current,signal);
    try {
      await ctx.ui.custom<void>(async(ui,_theme,_keys,done)=>{
        mounted=true;
        // pi-tui is supplied by OMP's Bun host, not available to plain Node consumers.
        const {usageDashboard}=await import('./usage-dashboard.ts');
        if(!current()){done();return;}
        const sameAccount=async()=>{
          if(signal.aborted)return false;
          const active=await owner.resolveKey(signal);
          if(current() && active===key)return true;
          if(current())show(ctx,active?'omniroute credentials changed. Reopen the dashboard.':'OMP could not resolve the omniroute credential. Reopen the dashboard.','warning');
          done();
          return false;
        };
        return usageDashboard({tab,size:()=>ui.size(),signal,close:done,
          nameAccount:canNameAccount(ctx)?(report,id)=>{if(current())alias={report,id};done();}:undefined,
          openPools:openPools?()=>{pools=true;done();}:undefined,load:async(source,selection)=>{
          // Never mix cached reports for one credential with a different key.
          const check=!first || !current();
          first=false;
          if(check && !await sameAccount() || selection?.signal.aborted)return;
          try {
            const oneShot=source==='usage'?liveReport:undefined;
            if(oneShot)liveReport=undefined;
            const report=selection?await browseSessions(settings(),key,selection.read,requestFetch,
              AbortSignal.any([signal,selection.signal]),env.OMNIROUTE_API_KEY,sessionFilter(source,owner.sessionId)):
              oneShot??await reportRequest(source)(key,owner.sessionId,requestFetch,signal);
            if(selection?.signal.aborted || !current() && !await sameAccount())return;
            const context:UsageViewContext={dailyEvidence:()=>current()?insights?.signals(key):undefined};
            if('limits' in report){
              if(oneShot)context.liveRefreshNote=settings().liveQuotaRefresh===true
                ?'One-time live check. R uses configured live refresh (may incur charges).'
                :'One-time live check. R reads cached quotas only.';
              if(insights){
                [context.aliases,context.history]=await Promise.all([insights.aliases(key,report,env.OMNIROUTE_API_KEY),insights.history(key,report)]);
              }
            }else if('summary' in report)context.localRequests=summarizeRequests(provider?.inspection.select('current')??[]);
            if(selection?.signal.aborted || !current() && !await sameAccount())return;
            if(current())return {report,context};
          }catch(error){
            if(selection?.signal.aborted || !current() && !await sameAccount())return;
            if(current())return lookupError(error,key);
          }
          done();
        }});
      },{overlay:true,signal});
    }finally{dialog.abort();}
    // Wait until the previous modal has closed before asking for a new approval.
    if(pools && owner.current())await openPools?.(ctx,'');
    else if(alias && owner.current())await editAlias(ctx,{...alias,owner,key});
    return mounted || !owner.current();
  }
  async function lookup(ctx:ExtensionContext,request:(key:string,sessionId:string|undefined,requestFetch:typeof fetch)=>Promise<unknown>,requiresSession=false,tab?:UsageTab):Promise<void> {
    const owner=session(ctx);
    const {sessionId,current,signal}=owner;
    if(!current()){show(ctx,'omniroute is no longer the active provider source. Check /omniroute setup.','warning');return;}
    if(requiresSession && !sessionId?.trim()){
      show(ctx,'The current OMP session ID is unavailable.','warning');
      return;
    }
    const key=await owner.resolveKey();
    if(!current())return;
    if(!key){
      show(ctx,'OMP could not resolve a valid OmniRoute API key for this session. Check provider authentication.','warning');
      return;
    }
    let report:unknown,level:NoticeType='info';
    try {
      if(tab && ctx.hasUI && typeof ctx.ui.custom==='function' && await dashboard(ctx,tab,key,owner))return;
      report=await request(key,sessionId,guardedFetch(current,signal));
      if((tab==='history' || tab==='resets' || tab==='overview' || tab==='budgets') && report && typeof report==='object' && 'limits' in report){
        const snapshot=report as UsageReport;
        const history=tab==='history'?await insights?.history(key,snapshot):undefined;
        report={...snapshot,view:usageView(snapshot,tab,{history,dailyEvidence:()=>current()?insights?.signals(key):undefined})};
      }
    }catch(error) {
      report=lookupError(error,key);level='warning';
    }
    if(!current() && await owner.resolveKey()!==key)return;
    if(current())show(ctx,report,level,key);
  }

  function trusted(ctx:ExtensionContext,owner:DiagnosticOwner,baseUrl:string):boolean {
    return owner.current() && settings().baseUrl===baseUrl && !providerDisabled(ctx.modelRegistry,PROVIDER) &&
      (!provider || provider.ownsSource(ctx));
  }
  let liveAttempt:AbortController|undefined;
  async function liveUsage(ctx:ExtensionContext){
    if(ctx.mode!=='tui' || !ctx.hasUI || typeof ctx.ui?.confirm!=='function'){
      show(ctx,'One-time live usage requires interactive TUI billing confirmation. No request sent.','warning');
      return;
    }
    const owner=session(ctx),config=settings(),baseUrl=config.baseUrl;
    // A user may open the panel before the first chat. The transcript proves
    // dialog continuity only; it must never become a wire credential selector.
    const transcript=ctx.sessionManager?.getSessionId?.();
    if(!transcript?.trim() || !trusted(ctx,owner,baseUrl)){
      show(ctx,'Active OmniRoute session could not be verified. No request sent.','warning');
      return;
    }
    liveAttempt?.abort();
    const attempt=liveAttempt=new AbortController();
    const signal=owner.signal?AbortSignal.any([owner.signal,attempt.signal]):attempt.signal;
    const source=ctx.modelRegistry.getProviderWebSearch?.(PROVIDER);
    const current=()=>!signal.aborted && transcript===ctx.sessionManager.getSessionId() && trusted(ctx,owner,baseUrl) &&
      source===ctx.modelRegistry.getProviderWebSearch?.(PROVIDER);
    try {
      const key=await owner.resolveKey(signal);
      if(!current())return;
      if(!key){show(ctx,'OMP could not verify omniroute credentials. No request sent.','warning');return;}
      const deadline=Date.now()+consentMs;
      let approved:boolean;
      try {
        approved=await ctx.ui.confirm('Run one live omniroute quota check?',
          'The configured omniroute gateway may run billable inference for one or more upstream accounts. This approves one live check only.'+
            (owner.sessionId?'':' No chat session is bound yet; this will use the provider-wide credential.'),
          {signal,timeout:consentMs,initialIndex:1});
      }catch{
        if(current())show(ctx,'Billing confirmation unavailable. No request sent.','warning');
        return;
      }
      if(signal.aborted || transcript!==ctx.sessionManager.getSessionId())return;
      if(approved!==true){show(ctx,'Live quota check cancelled. No request sent.','info');return;}
      const active=await owner.resolveKey(signal);
      if(!current())return;
      if(active!==key || Date.now()>=deadline){
        show(ctx,'Approval no longer matches the active OmniRoute session or has timed out. No request sent.','warning');
        return;
      }
      let report:UsageReport;
      try {
        report=await quotaReport(config,key,guardedFetch(current,signal),signal,'live');
      }catch(error){
        if(current())show(ctx,lookupError(error,key),'warning',key);
        return;
      }
      // An unrelated provider may have refreshed while this billable read
      // was in flight. Recheck the actual credential; never replay the GET.
      if(!current()){
        if(signal.aborted || transcript!==ctx.sessionManager.getSessionId())return;
        const verified=await owner.resolveKey(signal);
        if(!current())return;
        if(verified!==key){
          show(ctx,'omniroute credentials changed during the live check. Results were withheld. This check may still incur charges.','warning');
          return;
        }
      }
      if(typeof ctx.ui.custom==='function'){
        try {if(await dashboard(ctx,'overview',key,{...owner,current,signal},report))return;}
        catch { /* Use the completed snapshot; never retry a possibly billable status GET. */ }
      }
      if(current())show(ctx,report,'info',key);
    }finally{
      if(liveAttempt===attempt)liveAttempt=undefined;
    }
  }
  let transcriptAttempt:AbortController|undefined;
  async function sessionMessages(ctx:ExtensionContext,args:string):Promise<void> {
    let parsed:MessageArgs;
    try{parsed=parseMessageArgs(args);}
    catch{show(ctx,MESSAGES_USAGE,'warning');return;}
    if(ctx.mode!=='tui'||!ctx.hasUI||ctx.agent?.kind==='sub'||typeof ctx.ui?.confirm!=='function'||typeof ctx.ui.custom!=='function'||!process.versions.bun){
      show(ctx,transcriptRefusal,'warning');return;
    }
    const owner=session(ctx),config=settings(),baseUrl=config.baseUrl;
    const transcript=ctx.sessionManager?.getSessionId?.();
    if(!transcript?.trim()||!trusted(ctx,owner,baseUrl)){
      show(ctx,'Active OmniRoute session could not be verified. No request sent.','warning');return;
    }
    transcriptAttempt?.abort();
    const attempt=transcriptAttempt=new AbortController();
    const signal=owner.signal?AbortSignal.any([owner.signal,attempt.signal]):attempt.signal;
    const current=()=>!signal.aborted && transcript===ctx.sessionManager.getSessionId() && trusted(ctx,owner,baseUrl);
    const {target,query}=parsed;
    try{
      const key=await owner.resolveKey(signal);
      if(!current())return;
      if(!key){show(ctx,'OMP could not verify omniroute credentials. No request sent.','warning');return;}
      const envKey=env.OMNIROUTE_API_KEY,secrets=[key,envKey];
      let id=target;
      if(target==='current'){
        if(!owner.sessionId?.trim()){show(ctx,'The current OMP session ID is unavailable.','warning');return;}
        const params=new URLSearchParams({clientSessionId:sessionTag(owner.sessionId),limit:'1'});
        let list:AgentSessionsReport;
        try{list=await fetchSessions(config,key,guardedFetch(current,signal),signal,params.toString(),undefined,envKey);}
        catch(error){if(current())show(ctx,lookupError(error,key),'warning',key);return;}
        if(!current())return;
        if(list.sessions.length!==1||list.total!==1||(list.offset??0)!==0||list.incomplete){
          show(ctx,'Cannot resolve a unique gateway session for the current OMP session. Use /omniroute usage sessions to find its ID. No transcript requested.','warning');return;
        }
        id=list.sessions[0].id;
      }
      if(containsCredential(id,secrets)){show(ctx,'Invalid session id. No request sent.','warning');return;}
      const host=new URL(baseUrl).host;
      const subject=target==='current'?'the current OMP session':`gateway session ${id}`;
      const title=redactCredentials('Show conversation text from the gateway?',secrets);
      const description=redactCredentials(
        `Fetch up to ${query.limit??50} stored turns (prompt and reply text) of ${subject} from ${host} and show them in a viewer on this terminal only. Paging in the viewer fetches more of the same session until you close it. The text is not saved, shared with collaboration guests, sent to the model, or written to receipts, notifications or session history. It may contain sensitive content, and gateway-side redaction is optional and can be incomplete. This approval expires in 60 seconds.`,
        secrets);
      const deadline=Date.now()+consentMs;
      let approved:boolean;
      try{
        approved=await ctx.ui.confirm(title,description,{signal,timeout:consentMs,initialIndex:1});
      }catch{
        if(current())show(ctx,'Confirmation unavailable. No request sent.','warning');
        return;
      }
      if(signal.aborted||transcript!==ctx.sessionManager.getSessionId())return;
      if(approved!==true){if(current())show(ctx,'Transcript request cancelled. No request sent.','info');return;}
      const active=await owner.resolveKey(signal);
      if(!current())return;
      if(active!==key||Date.now()>=deadline){
        show(ctx,'Approval no longer matches the active OmniRoute session or has timed out. No request sent.','warning');return;
      }
      const viewer=new AbortController(),lifetime=AbortSignal.any([signal,viewer.signal]);
      const unopened='The transcript viewer could not be opened. Nothing was requested or saved.';
      function requireCurrent(page:AbortSignal):void {
        page.throwIfAborted();
        if(!current()){
          viewer.abort();
          throw new Error('OmniRoute session changed. Transcript closed.');
        }
      }
      async function verifyPage(page:AbortSignal):Promise<void> {
        page.throwIfAborted();
        const again=await owner.resolveKey(page);
        requireCurrent(page);
        if(again!==key){
          const warning='omniroute credentials changed. Transcript closed.';
          viewer.abort();
          show(ctx,warning,'warning');
          throw new Error(warning);
        }
      }
      const load=async(cursor:number|undefined,page:AbortSignal)=>{
        const reading=AbortSignal.any([lifetime,page]);
        await verifyPage(reading);
        requireCurrent(reading);
        try{
          return await fetchSessionMessages(config,key,id,{...query,cursor},guardedFetch(current,reading),reading,envKey);
        }finally{
          // Transport may settle after the host closes the modal or auth changes.
          await verifyPage(reading);
          requireCurrent(reading);
        }
      };
      let mounted=false;
      try{
        await ctx.ui.custom<void>(async(ui,_theme,_keys,done)=>{
          if(lifetime.aborted||!current()){done();return;}
          // The viewer imports pi-tui, which is supplied only by the Bun host.
          const {transcriptPanel}=await import('./transcript-panel.ts');
          if(lifetime.aborted||!current()){done();return;}
          const panel=transcriptPanel({title:'Session transcript · local only',order:query.order??'asc',cursor:query.cursor,
            size:()=>ui.size(),load,signal:lifetime,close:done});
          mounted=true;
          return panel;
        },{overlay:true,signal:lifetime});
        if(!mounted&&!lifetime.aborted&&current())show(ctx,unopened,'warning');
      }catch{
        if(!lifetime.aborted&&current())show(ctx,mounted?'The transcript viewer closed unexpectedly.':unopened,'warning');
      }finally{viewer.abort();}
    }finally{
      attempt.abort();
      if(transcriptAttempt===attempt)transcriptAttempt=undefined;
    }
  }

  function canNameAccount(ctx:ExtensionContext){
    return !!insights && ctx.mode==='tui' && ctx.agent?.kind!=='sub' && ctx.hasUI &&
      typeof ctx.ui?.select==='function' && typeof ctx.ui.input==='function';
  }
  async function editAlias(ctx:ExtensionContext,selection?:{report:UsageReport;id:string;key:string;owner:DiagnosticOwner}){
    if(!insights || !canNameAccount(ctx)){
      show(ctx,'Local account aliases require an interactive OMP session.','warning');
      return;
    }
    const owner=selection?.owner??session(ctx),config=settings(),baseUrl=config.baseUrl;
    const current=()=>canNameAccount(ctx) && trusted(ctx,owner,baseUrl);
    const key=await owner.resolveKey();
    if(!current())return;
    if(!key){show(ctx,'OMP could not resolve omniroute credentials for this session.','warning');return;}
    if(selection && selection.key!==key){show(ctx,'omniroute credentials changed. Alias not saved.','warning');return;}
    const options={signal:owner.signal,timeout:consentMs};
    try {
      // A dashboard action is bound to the exact snapshot the operator saw.
      const report=selection?.report??await quotaReport(config,key,guardedFetch(current,owner.signal),owner.signal,'stored');
      const aliases=await insights.aliases(key,report,env.OMNIROUTE_API_KEY);
      if(!current())return;
      const accounts=accountDisplays(report);
      let target=selection?accounts.get(selection.id):undefined;
      if(!selection){
        const labels=[...accounts.values()].filter(account=>account.aliasable).map((account,index)=>({
          label:`${index+1}. ${account.display}`,account,
        }));
        if(!labels.length){show(ctx,'No identifiable cached upstream account is available to name.','info');return;}
        const label=await ctx.ui.select('Choose an account to name locally',labels.map(row=>row.label),options);
        target=labels.find(row=>row.label===label)?.account;
      }
      if(!target?.aliasable || !current())return;
      const choices=aliases.has(target.id) && typeof ctx.ui.confirm==='function'?['Set alias','Clear alias']:['Set alias'];
      const operation=await ctx.ui.select(`Private alias for ${target.display}`,choices,options);
      if(!current() || !operation || !choices.includes(operation))return;
      // A plain selection can be answered by a writable collab guest. Setting
      // a name needs local text input; clearing it also needs a local decision.
      if(operation==='Clear alias' && (!await ctx.ui.confirm('Clear private account alias?',
        `Remove the local name for ${target.display}. No gateway settings will change.`,{...options,initialIndex:1}) || !current()))return;
      const name=operation==='Clear alias'?'':await ctx.ui.input('Private account alias (letters, numbers, spaces or hyphens; no secrets)',
        aliases.get(target.id),{...options,secret:true});
      if(name===undefined || (operation==='Set alias' && !name.trim()) || !current())return;
      const active=await owner.resolveKey();
      if(!current())return;
      if(active!==key){show(ctx,'omniroute credentials changed. Alias not saved.','warning');return;}
      const saved=await insights.setAlias(key,report,target.id,name,env.OMNIROUTE_API_KEY,current);
      if(current())show(ctx,saved?(name?'Private account alias saved.':'Private account alias cleared.'):
        'Alias rejected or could not be saved. Use up to 32 letters, numbers, spaces or hyphens, without a credential or account ID.',saved?'info':'warning');
    }catch{
      if(current())show(ctx,'Could not load or change the private account alias.','warning');
    }
  }

  add('usage',{description:`Open usage and quotas: ${usageHelp}. 'live' requires one-time billing confirmation. ${quotaWarning}`,
    getArgumentCompletions:prefix=>completions(prefix.trimStart(),usageChoices),
    handler:async(args,ctx)=>{
      const input=args.trim()||'overview';
      const choice=usageChoices.find(item=>item===input);
      if(!choice){show(ctx,`Usage: ${usageHelp}`,'warning');return;}
      if(choice==='json')return lookup(ctx,reportRequest('usage'));
      if(choice==='live')return liveUsage(ctx);
      if(choice==='alias')return editAlias(ctx);
      await lookup(ctx,reportRequest(reportSource(choice)),false,choice);
    },
  });
  add('usage sessions',{description:`Inspect by id or list sessions: [id | [current] [--sort ${sessionSorts.join('|')}] [--limit 1-100] [--offset N] [--order asc|desc] [--from ISO] [--to ISO] [--project name] [--client name] | messages <id|current> [--limit 1-100] [--cursor n] [--order asc|desc]]`,
    getArgumentCompletions:sessionCompletions,
    handler:(args,ctx)=>{
      const input=args.trimStart();
      if(/^messages(?:\s|$)/.test(input))return sessionMessages(ctx,input.slice(8));
      return input?lookup(ctx,(key,id,requestFetch)=>querySessions(settings(),key,args,id,requestFetch,env.OMNIROUTE_API_KEY),/^current(?:\s|$)/.test(input))
        :lookup(ctx,reportRequest('sessions'),false,'sessions');
    },
  });
  add('usage spend',{description:`Show key, session or project usage and cost: ${spendUsage}`,
    getArgumentCompletions:prefix=>completions(prefix.trimStart(),spendChoices),
    handler:async(args,ctx)=>{
      const input=args.trim();
      if(!input)return lookup(ctx,reportRequest('30d'),false,'spend');
      const range=SPEND_RANGES.find(value=>value===input);
      if(range)return lookup(ctx,reportRequest(range));
      if(!/^(session|project)(?:\s|$)/.test(input)){show(ctx,`Usage: ${spendUsage}`,'warning');return;}
      await lookup(ctx,(key,id,requestFetch)=>scopedSpend(settings(),key,args,id,requestFetch,env.OMNIROUTE_API_KEY),input==='session'||input==='project');
    },
  });
  let activeDoctor:AbortController|undefined;
  const doctorModes=['probe','share'] as const,doctorOptions=`[${doctorModes.join('|')}]`;
  add('doctor',{description:`${doctorOptions} Check OMP roles, local overrides, catalog evidence, version, health and permissions. Use 'probe' for fast HEAD /v1/models liveness or 'share' to hide the gateway endpoint. ${quotaWarning}`,
    getArgumentCompletions:prefix=>completions(prefix.trimStart(),doctorModes),
    handler:async(args,ctx)=>{
      const trimmed=args.trim();
      if(trimmed && !doctorModes.some(mode=>mode===trimmed)){show(ctx,`Usage: /omniroute doctor ${doctorOptions}`,'warning');return;}
      // A newer local credential failure must supersede even an in-flight successful probe.
      const previous=activeDoctor;
      const attempt=activeDoctor=new AbortController();
      previous?.abort();
      const {resolveKey,current:ownsSession,signal}=session(ctx);
      const current=()=>!attempt.signal.aborted && ownsSession();
      try {
        if(!current()){show(ctx,'omniroute is no longer the active provider source. Check /omniroute setup.','warning');return;}
        const key=await resolveKey(attempt.signal);
        if(!current())return;
        const requestFetch=guardedFetch(current,signal,attempt.signal);
        if(trimmed==='probe'){
          const liveness=await runLivenessProbe(settings(),key,requestFetch,env.OMNIROUTE_API_KEY);
          if(!current())return;
          show(ctx,liveness,liveness.ok?'info':'error',key);
          return;
        }
        const ready=key && provider?provider.readiness(ctx):undefined;
        const report=await runDoctor(settings(),key,requestFetch,ready,env.OMNIROUTE_API_KEY,{ctx,provider,tools:pi},trimmed==='share'?'share':undefined);
        if(!current() && (!key || await resolveKey(attempt.signal)!==key))return;
        if(!current())return;
        try {onDoctor(report);}
        catch {show(ctx,'Unable to record the OmniRoute diagnostic report.','warning',key);return;}
        if(ctx.mode==='tui' && ctx.hasUI && ctx.agent?.kind!=='sub' && typeof ctx.ui.custom==='function' && process.versions.bun){
          let mounted=false;
          const lifetime=signal?AbortSignal.any([attempt.signal,signal]):attempt.signal;
          try{
            const json=await ctx.ui.custom<boolean>(async(ui,_theme,_keys,done)=>{
              const [{doctorDashboard},{doctorView}]=await Promise.all([import('./doctor-dashboard.ts'),import('./doctor-view.ts')]);
              if(!current()){done(false);return;}
              const view=doctorView(report,[key,env.OMNIROUTE_API_KEY]);
              const sheet=doctorDashboard(view,()=>ui.size(),()=>done(false),()=>done(true));
              mounted=true;
              return sheet;
            },{overlay:true,signal:lifetime});
            if(mounted && !json)return;
          }catch{
            // A client without this UI still receives the completed report.
            // Never repeat the probes: the self-status GET can incur charges.
            if(mounted){
              if(current())show(ctx,'The omniroute diagnostics panel closed unexpectedly.','warning');
              return;
            }
          }
        }
        if(!current())return;
        const type=report.checks.some(c=>c.status==='error')?'error':report.checks.some(c=>c.status==='warning')?'warning':'info';
        // The shared report is redacted by field. Redacting serialized JSON also rewrites keys and status enums.
        if(report.share)ctx.ui.notify(JSON.stringify(report,null,2),type);
        else show(ctx,report,type,key);
      } finally {
        if(activeDoctor===attempt)activeDoctor=undefined;
      }
    },
  });
  async function modelHealth(ctx:ExtensionContext,id:string,display?:(health:unknown,key?:string)=>void,attempt?:AbortSignal){
    const {resolveKey,current:owns,signal}=session(ctx);
    const current=()=>owns() && !attempt?.aborted;
    if(!current())return;
    const key=await resolveKey(attempt);
    if(!current())return;
    let health;
    if(provider && (!key || !provider.ownsCatalog(key))){
      show(ctx,'Refresh the catalog for the current credential before inspecting model health.','warning');
      return;
    }
    if(key){
      try {health=await fetchModelHealth(settings(),key,id,guardedFetch(current,signal,attempt));}
      catch { /* Health is optional; the local catalog is still useful. */ }
      if(!current() && await resolveKey(attempt)!==key)return;
      if(!current())return;
    }
    if(key && provider?.state.config.sessionRecovery && provider.ownsCatalog(key) && health && typeof health==='object' &&
      'state' in health && typeof health.state==='string'){
      provider.activity?.checkpoint(key,'health',credentialDigest(key,settings().baseUrl,`health:${id}`),health.state);
    }
    display?.(health,key);
    return health;
  }
  async function modelLookup(ctx:ExtensionContext,id:string,display:(presence:ModelPresence,key?:string)=>void,attempt?:AbortSignal){
    const {resolveKey,current:owns,signal}=session(ctx);
    const current=()=>owns() && !attempt?.aborted;
    if(!current())return;
    const key=await resolveKey(attempt);
    if(!current())return;
    const presence:ModelPresence=key?await fetchModelPresence(settings(),key,id,guardedFetch(current,signal,attempt),env.OMNIROUTE_API_KEY):
      {state:'unchecked',reason:'no-credential'};
    if(key && presence.state!=='unchecked' && await resolveKey(attempt)!==key)return;
    if(current())display(presence,key);
  }
  return {health:modelHealth,lookup:modelLookup,local:session};
}
