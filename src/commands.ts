import type {ExtensionAPI,ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import {PROVIDER,type Config} from './catalog.ts';
import {fetchModelHealth,runDoctor,type DoctorReport} from './doctor.ts';
import {redactCredentials,validCredential} from './redaction.ts';
import type {Registration} from './registration.ts';
import {querySessions,scopedSpend} from './session-query.ts';
import {fetchSessions} from './sessions.ts';
import {fetchSpend,SPEND_RANGES} from './spend.ts';
import {redactText,sessionTag} from './telemetry.ts';
import {fetchUsageSnapshot} from './usage.ts';
import {reportSource,usageTabs,type DashboardReport,type ReportSource,type UsageTab} from './usage-view.ts';

type NoticeType='info'|'warning'|'error';
interface DiagnosticOwner {
  sessionId:string|undefined;
  signal:AbortSignal|undefined;
  current:()=>boolean;
}
const sessionFlags=['--sort','--limit','--offset','--order','--from','--to','--project','--client'];
const sessionSorts=['lastSeen','firstSeen','requests','tokens','cost'];
const spendChoices=[...SPEND_RANGES,'session','project'];
const spendUsage=`/omniroute-spend [${SPEND_RANGES.join('|')}|session|project [name]]`;
const quotaWarning='With OMNIROUTE_LIVE_QUOTA_REFRESH=true, the gateway may run billable inference.';
const usageChoices=[...usageTabs,'json'] as const;
const usageHelp=`/omniroute-usage [${usageChoices.join('|')}]`;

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
  onDoctor:(report:DoctorReport)=>void,binding?:()=>unknown,provider?:Registration,
):(ctx:ExtensionContext,id:string,display?:(health:unknown,key?:string)=>void)=>Promise<unknown> {
  const settings=()=>provider?.state.config??config;
  // Capture the cancellation scope before credentials; a wire reset may leave the ID undefined.
  function session(ctx:ExtensionContext):DiagnosticOwner {
    const inspection=provider?.inspection;
    const signal=inspection?.diagnosticSignal;
    const owner=binding?.();
    const wireId=()=>provider?provider.wireSessionId(ctx):ctx.sessionManager?.getSessionId?.();
    const sessionId=wireId();
    return {sessionId,signal,current:()=>(!inspection||signal?.aborted===false) && owner===binding?.() && sessionId===wireId()};
  }
  function guardedFetch(current:()=>boolean,owner?:AbortSignal,attempt?:AbortSignal):typeof fetch {
    const signal=owner&&attempt?AbortSignal.any([owner,attempt]):owner??attempt;
    return async(input,init)=>{
      if(!current())throw new Error('OmniRoute request cancelled');
      if(!signal)return fetchImpl(input,init);
      return fetchImpl(input,{...init,signal:init?.signal?AbortSignal.any([signal,init.signal]):signal});
    };
  }
  function reportRequest(source:ReportSource) {
    return (key:string,id:string|undefined,requestFetch:typeof fetch,signal?:AbortSignal):Promise<DashboardReport>=>{
      const config=settings(),envKey=env.OMNIROUTE_API_KEY;
      if(source==='usage')return fetchUsageSnapshot(config,key,requestFetch,signal,envKey);
      if(source==='sessions')return fetchSessions(config,key,requestFetch,signal,undefined,undefined,envKey);
      if(source==='current'){
        if(!id?.trim())throw new Error('The current OMP session ID is unavailable.');
        const query=new URLSearchParams({clientSessionId:sessionTag(id)}).toString();
        return fetchSessions(config,key,requestFetch,signal,query,undefined,envKey);
      }
      return fetchSpend(config,key,source,requestFetch,signal,envKey);
    };
  }
  function lookupError(error:unknown,key:string) {
    return error instanceof Error?redactText(redactCredentials(error.message,[key,env.OMNIROUTE_API_KEY])):'OmniRoute lookup failed';
  }
  async function dashboard(ctx:ExtensionContext,tab:UsageTab,key:string,owner:DiagnosticOwner) {
    // RPC can advertise a UI but return without invoking the factory. Don't
    // start a second (possibly billable) read when falling back to JSON.
    let mounted=false,first=true;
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
        return usageDashboard({tab,size:()=>ui.size(),signal,close:done,load:async source=>{
          // Never mix cached reports for one credential with a different key.
          const active=first?key:await credentials(ctx,owner.sessionId);
          first=false;
          if(!current() || active!==key){
            if(current())show(ctx,active?'OmniRoute credentials changed. Reopen the dashboard.':'OMP could not resolve the OmniRoute credential. Reopen the dashboard.','warning');
            done();
            return;
          }
          try {
            const data=await reportRequest(source)(key,owner.sessionId,requestFetch,signal);
            if(current())return data;
          }catch(error){
            if(current())return lookupError(error,key);
          }
          done();
        }});
      },{overlay:true,signal});
    }finally{dialog.abort();}
    return mounted || !owner.current();
  }
  async function lookup(ctx:ExtensionContext,request:(key:string,sessionId:string|undefined,requestFetch:typeof fetch)=>Promise<unknown>,requiresSession=false,tab?:UsageTab):Promise<void> {
    const owner=session(ctx);
    const {sessionId,current,signal}=owner;
    if(requiresSession && !sessionId?.trim()){
      show(ctx,'The current OMP session ID is unavailable.','warning');
      return;
    }
    const key=await credentials(ctx,sessionId);
    if(!current())return;
    if(!key){
      show(ctx,'OMP could not resolve a valid OmniRoute API key for this session. Check provider authentication.','warning');
      return;
    }
    let report:unknown;
    try {
      if(tab && ctx.hasUI && typeof ctx.ui.custom==='function' && await dashboard(ctx,tab,key,owner))return;
      report=await request(key,sessionId,guardedFetch(current,signal));
    }catch(error) {
      if(!current())return;
      show(ctx,lookupError(error,key),'warning',key);
      return;
    }
    if(current())show(ctx,report,'info',key);
  }

  pi.registerCommand('omniroute-usage',{description:`Open usage and quotas: ${usageHelp}. ${quotaWarning}`,
    getArgumentCompletions:prefix=>completions(prefix.trimStart(),usageChoices),
    handler:async(args,ctx)=>{
      const input=args.trim()||'overview';
      const choice=usageChoices.find(item=>item===input);
      if(!choice){show(ctx,`Usage: ${usageHelp}`,'warning');return;}
      if(choice==='json')return lookup(ctx,reportRequest('usage'));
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
      const {sessionId,current:ownsSession,signal}=session(ctx);
      const current=()=>!attempt.signal.aborted && ownsSession();
      try {
        const key=await credentials(ctx,sessionId);
        if(!current())return;
        const ready=key && provider?!!ctx.models && provider.readiness(ctx):undefined;
        const requestFetch=guardedFetch(current,signal,attempt.signal);
        const report=await runDoctor(settings(),key,requestFetch,ready,env.OMNIROUTE_API_KEY,{ctx,provider});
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
  return async(ctx,id,display)=>{
    const {sessionId,current,signal}=session(ctx);
    const key=await credentials(ctx,sessionId);
    if(!current())return;
    let health;
    if(key){
      try {health=await fetchModelHealth(settings(),key,id,guardedFetch(current,signal));}
      catch { /* Health is optional; the local catalog is still useful. */ }
      if(!current())return;
    }
    display?.(health,key);
    return health;
  };
}
