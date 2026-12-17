import type {ExtensionAPI,ExtensionContext,ExtensionCommandContext} from '@oh-my-pi/pi-coding-agent';
import {PROVIDER,type Config} from './catalog.ts';
import {fetchModelHealth,runDoctor,type DoctorReport} from './doctor.ts';
import {summarizeRequests} from './history.ts';
import {providerDisabled} from './registry-guard.ts';
import {redactCredentials,validCredential} from './redaction.ts';
import type {Registration} from './registration.ts';
import {querySessions,scopedSpend} from './session-query.ts';
import {credentialDigest} from './operations.ts';
import {fetchSessions} from './sessions.ts';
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
  resolveKey:()=>Promise<string|undefined>;
}
const sessionFlags=['--sort','--limit','--offset','--order','--from','--to','--project','--client'];
const sessionSorts=['lastSeen','firstSeen','requests','tokens','cost'];
const spendChoices=[...SPEND_RANGES,'session','project'];
const spendUsage=`/omniroute-spend [${SPEND_RANGES.join('|')}|session|project [name]]`;
const quotaWarning='With OMNIROUTE_LIVE_QUOTA_REFRESH=true, the gateway may run billable inference.';
const usageChoices=[...usageTabs,'json','live','alias'] as const;
const consentMs=60_000;
const usageHelp=`/omniroute-usage [${usageChoices.join('|')}|pools [provider]]`;

function completions(prefix:string,choices:readonly string[],head='') {
  const matches=choices.filter(choice=>choice.startsWith(prefix)).map(choice=>({value:head+choice,label:choice}));
  return matches.length?matches:null;
}
function sessionCompletions(prefix:string) {
  const input=prefix.trimStart();
  const args=input.split(/\s+/),partial=args.pop()!;
  if(!args.length)return completions(partial,['current',...sessionFlags]);
  if(args[0]!=='current' && !args[0].startsWith('--'))return null;
  // OMP replaces the entire argument prefix, not just the token under the cursor.
  const head=input.slice(0,input.length-partial.length);
  const previous=args.at(-1)!;
  if(previous==='--sort')return completions(partial,sessionSorts,head);
  if(previous==='--order')return completions(partial,['asc','desc'],head);
  if(previous.startsWith('--'))return null;
  return completions(partial,sessionFlags.filter(flag=>!args.includes(flag)),head);
}

async function credentials(ctx:ExtensionContext,sessionId:string|undefined) {
  try {
    return validCredential(await ctx.modelRegistry.getApiKeyForProvider(PROVIDER,sessionId));
  } catch {return undefined;}
}

export function registerDiagnosticCommands(
  pi:ExtensionAPI,config:Config,fetchImpl:typeof fetch,env:Record<string,string|undefined>,
  show:(ctx:ExtensionContext,data:unknown,type?:NoticeType,effectiveKey?:string)=>void,
  onDoctor:(report:DoctorReport)=>void,binding?:()=>unknown,provider?:Registration,insights?:UsageInsights,
  openPools?:(ctx:ExtensionCommandContext,args:string)=>Promise<void>,
):(ctx:ExtensionContext,id:string,display?:(health:unknown,key?:string)=>void,attempt?:AbortSignal)=>Promise<unknown> {
  const settings=()=>provider?.state.config??config;
  // Capture the cancellation scope before credentials; a wire reset may leave the ID undefined.
  function session(ctx:ExtensionContext):DiagnosticOwner {
    const inspection=provider?.inspection;
    const signal=inspection?.diagnosticSignal;
    const owner=binding?.();
    const wireId=()=>provider?provider.wireSessionId(ctx):ctx.sessionManager?.getSessionId?.();
    const sessionId=wireId(),registry=ctx.modelRegistry,baseUrl=settings().baseUrl;
    const revision=()=>registry?.authStorage?.credentials?.generation;
    let generation=revision();
    const bound=()=>(!inspection || signal?.aborted===false) && owner===binding?.() && sessionId===wireId() &&
      registry===ctx.modelRegistry && settings().baseUrl===baseUrl && (!provider || (provider.ownsDiagnostics?.(ctx)??provider.ownsSource(ctx)));
    const resolveKey=async()=>{
      if(!bound())return;
      const key=await credentials(ctx,sessionId);
      if(!bound())return;
      generation=revision();
      return key;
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
  function reportRequest(source:ReportSource) {
    return (key:string,id:string|undefined,requestFetch:typeof fetch,signal?:AbortSignal):Promise<DashboardReport>=>{
      const config=settings(),envKey=env.OMNIROUTE_API_KEY;
      if(source==='usage')return quotaReport(config,key,requestFetch,signal);
      if(source==='sessions')return fetchSessions(config,key,requestFetch,signal,undefined,undefined,envKey);
      if(source==='current'){
        if(!id?.trim())throw new Error('The current OMP session ID is unavailable.');
        const query=new URLSearchParams({clientSessionId:sessionTag(id)}).toString();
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
  async function dashboard(ctx:ExtensionCommandContext,tab:UsageTab,key:string,owner:DiagnosticOwner,liveReport?:UsageReport) {
    // RPC can advertise a UI but return without invoking the factory. Don't
    // start a second (possibly billable) read when falling back to JSON.
    let mounted=false,first=true,pools=false;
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
          const active=await owner.resolveKey();
          if(current() && active===key)return true;
          if(current())show(ctx,active?'omniroute credentials changed. Reopen the dashboard.':'OMP could not resolve the omniroute credential. Reopen the dashboard.','warning');
          done();
          return false;
        };
        return usageDashboard({tab,size:()=>ui.size(),signal,close:done,
          openPools:openPools?()=>{pools=true;done();}:undefined,load:async source=>{
          // Never mix cached reports for one credential with a different key.
          const check=!first || !current();
          first=false;
          if(check && !await sameAccount())return;
          try {
            const oneShot=source==='usage'?liveReport:undefined;
            if(oneShot)liveReport=undefined;
            const report=oneShot??await reportRequest(source)(key,owner.sessionId,requestFetch,signal);
            if(!current() && !await sameAccount())return;
            const context:UsageViewContext={};
            if('limits' in report){
              if(oneShot)context.liveRefreshNote=settings().liveQuotaRefresh===true
                ?'One-time live check. R uses configured live refresh (may incur charges).'
                :'One-time live check. R reads cached quotas only.';
              if(insights){
                [context.aliases,context.history]=await Promise.all([insights.aliases(key,report,env.OMNIROUTE_API_KEY),insights.history(key,report)]);
              }
            }else if(!('sessions' in report))context.localRequests=summarizeRequests(provider?.inspection.select('current')??[]);
            if(current())return {report,context};
          }catch(error){
            if(current())return lookupError(error,key);
          }
          done();
        }});
      },{overlay:true,signal});
    }finally{dialog.abort();}
    // Wait until the previous modal has closed before asking for a new approval.
    if(pools && owner.current())await openPools?.(ctx,'');
    return mounted || !owner.current();
  }
  async function lookup(ctx:ExtensionCommandContext,request:(key:string,sessionId:string|undefined,requestFetch:typeof fetch)=>Promise<unknown>,requiresSession=false,tab?:UsageTab):Promise<void> {
    const owner=session(ctx);
    const {sessionId,current,signal}=owner;
    if(!current()){show(ctx,'omniroute is no longer the active provider source. Check /omniroute-setup.','warning');return;}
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
    let report:unknown;
    try {
      if(tab && ctx.hasUI && typeof ctx.ui.custom==='function' && await dashboard(ctx,tab,key,owner))return;
      report=await request(key,sessionId,guardedFetch(current,signal));
      if((tab==='history' || tab==='resets') && report && typeof report==='object' && 'limits' in report){
        const snapshot=report as UsageReport;
        const history=tab==='history'?await insights?.history(key,snapshot):undefined;
        report={...snapshot,view:usageView(snapshot,tab,{history})};
      }
    }catch(error) {
      if(!current())return;
      show(ctx,lookupError(error,key),'warning',key);
      return;
    }
    if(current())show(ctx,report,'info',key);
  }

  function trusted(ctx:ExtensionContext,owner:DiagnosticOwner,baseUrl:string):boolean {
    return owner.current() && settings().baseUrl===baseUrl && !providerDisabled(ctx.modelRegistry,PROVIDER) &&
      (!provider || provider.ownsSource(ctx));
  }
  let liveAttempt:AbortController|undefined;
  async function liveUsage(ctx:ExtensionCommandContext){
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
    const current=()=>!signal.aborted && transcript===ctx.sessionManager.getSessionId() && trusted(ctx,owner,baseUrl);
    try {
      const key=await owner.resolveKey();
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
      const active=await owner.resolveKey();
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
        const verified=await owner.resolveKey();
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
  async function editAlias(ctx:ExtensionContext){
    if(!insights || ctx.mode!=='tui' || !ctx.hasUI || typeof ctx.ui?.select!=='function' || typeof ctx.ui.input!=='function'){
      show(ctx,'Local account aliases require an interactive OMP session.','warning');
      return;
    }
    const owner=session(ctx),config=settings(),baseUrl=config.baseUrl;
    const current=()=>trusted(ctx,owner,baseUrl);
    const key=await owner.resolveKey();
    if(!current())return;
    if(!key){show(ctx,'OMP could not resolve omniroute credentials for this session.','warning');return;}
    const options={signal:owner.signal,timeout:consentMs};
    try {
      // An alias operation never needs an upstream quota refresh.
      const report=await quotaReport(config,key,guardedFetch(current,owner.signal),owner.signal,'stored');
      const aliases=await insights.aliases(key,report,env.OMNIROUTE_API_KEY);
      if(!current())return;
      const labels=[...accountDisplays(report).values()].filter(account=>account.aliasable).map((account,index)=>({
        label:`${index+1}. ${account.display}`,id:account.id,
      }));
      if(!labels.length){show(ctx,'No identifiable cached upstream account is available to name.','info');return;}
      const label=await ctx.ui.select('Choose an account to name locally',labels.map(account=>account.label),options);
      const target=labels.find(account=>account.label===label);
      if(!target || !current())return;
      const operation=await ctx.ui.select('Change the private alias for this account',['Set alias','Clear alias'],options);
      if(!current() || (operation!=='Set alias' && operation!=='Clear alias'))return;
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

  pi.registerCommand('omniroute-usage',{description:`Open usage and quotas: ${usageHelp}. 'live' requires one-time billing confirmation. ${quotaWarning}`,
    getArgumentCompletions:prefix=>completions(prefix.trimStart(),[...usageChoices,'pools']),
    handler:async(args,ctx)=>{
      const input=args.trim()||'overview';
      if(openPools && /^pools(?:\s|$)/.test(input))return openPools(ctx,input.slice(5).trim());
      const choice=usageChoices.find(item=>item===input);
      if(!choice){show(ctx,`Usage: ${usageHelp}`,'warning');return;}
      if(choice==='json')return lookup(ctx,reportRequest('usage'));
      if(choice==='live')return liveUsage(ctx);
      if(choice==='alias')return editAlias(ctx);
      await lookup(ctx,reportRequest(reportSource(choice)),false,choice);
    },
  });
  pi.registerCommand('omniroute-sessions',{description:`Inspect by id or list key-scoped sessions: /omniroute-sessions [id | [current] [--sort ${sessionSorts.join('|')}] [--limit 1-100] [--offset N] [--order asc|desc] [--from ISO] [--to ISO] [--project name] [--client name]]`,
    getArgumentCompletions:sessionCompletions,
    handler:(args,ctx)=>args.trim()
      ?lookup(ctx,(key,id,requestFetch)=>querySessions(settings(),key,args,id,requestFetch,env.OMNIROUTE_API_KEY),/^current(?:\s|$)/.test(args.trimStart()))
      :lookup(ctx,reportRequest('sessions'),false,'sessions'),
  });
  pi.registerCommand('omniroute-spend',{description:`Show key, session or project usage and cost: ${spendUsage}`,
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
  pi.registerCommand('omniroute-doctor',{description:`Check OMP roles, local overrides, catalog evidence, version, health and permissions. ${quotaWarning}`,
    handler:async(args,ctx)=>{
      if(args.trim()){show(ctx,'Usage: /omniroute-doctor','warning');return;}
      // A newer local credential failure must supersede even an in-flight successful probe.
      const previous=activeDoctor;
      const attempt=activeDoctor=new AbortController();
      previous?.abort();
      const {resolveKey,current:ownsSession,signal}=session(ctx);
      const current=()=>!attempt.signal.aborted && ownsSession();
      try {
        if(!current()){show(ctx,'omniroute is no longer the active provider source. Check /omniroute-setup.','warning');return;}
        const key=await resolveKey();
        if(!current())return;
        const ready=key && provider?!!ctx.models && provider.readiness(ctx):undefined;
        const requestFetch=guardedFetch(current,signal,attempt.signal);
        const report=await runDoctor(settings(),key,requestFetch,ready,env.OMNIROUTE_API_KEY,{ctx,provider,tools:pi});
        if(!current())return;
        try {onDoctor(report);}
        catch {show(ctx,'Unable to record the OmniRoute diagnostic report.','warning',key);return;}
        const type=report.checks.some(c=>c.status==='error')?'error':report.checks.some(c=>c.status==='warning')?'warning':'info';
        show(ctx,report,type,key);
      } finally {
        if(activeDoctor===attempt)activeDoctor=undefined;
      }
    },
  });
  return async(ctx,id,display,attempt)=>{
    const {resolveKey,current:owns,signal}=session(ctx);
    const current=()=>owns() && !attempt?.aborted;
    if(!current())return;
    const key=await resolveKey();
    if(!current())return;
    let health;
    if(key){
      try {health=await fetchModelHealth(settings(),key,id,guardedFetch(current,signal,attempt));}
      catch { /* Health is optional; the local catalog is still useful. */ }
      if(!current())return;
    }
    if(key && provider?.state.config.sessionRecovery && provider.ownsCatalog(key) && health && typeof health==='object' &&
      'state' in health && typeof health.state==='string'){
      provider.activity?.checkpoint(key,'health',credentialDigest(key,settings().baseUrl,`health:${id}`),health.state);
    }
    display?.(health,key);
    return health;
  };
}
