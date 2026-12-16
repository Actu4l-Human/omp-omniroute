import type {ExtensionAPI,ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import {PROVIDER,type Config} from './catalog.ts';
import {fetchModelHealth,runDoctor,type DoctorReport} from './doctor.ts';
import {redactCredentials,validCredential} from './redaction.ts';
import type {Registration} from './registration.ts';
import {querySessions,scopedSpend} from './session-query.ts';
import {fetchSpend,SPEND_RANGES} from './spend.ts';
import {redactText} from './telemetry.ts';
import {fetchUsageSnapshot} from './usage.ts';

type NoticeType='info'|'warning'|'error';
const sessionFlags=['--sort','--limit','--offset','--order','--from','--to','--project','--client'];
const sessionSorts=['lastSeen','firstSeen','requests','tokens','cost'];
const spendChoices=[...SPEND_RANGES,'session','project'];
const spendUsage=`/omniroute-spend [${SPEND_RANGES.join('|')}|session|project [name]]`;
const quotaWarning='With OMNIROUTE_LIVE_QUOTA_REFRESH=true, the gateway may run billable inference.';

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
  function session(ctx:ExtensionContext) {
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
  async function lookup(ctx:ExtensionContext,request:(key:string,sessionId:string|undefined,requestFetch:typeof fetch)=>Promise<unknown>,requiresSession=false):Promise<void> {
    const {sessionId,current,signal}=session(ctx);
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
    try {report=await request(key,sessionId,guardedFetch(current,signal));}
    catch(error) {
      if(!current())return;
      const message=error instanceof Error?redactText(redactCredentials(error.message,[key,env.OMNIROUTE_API_KEY])):'OmniRoute lookup failed';
      show(ctx,message,'warning',key);
      return;
    }
    if(current())show(ctx,report,'info',key);
  }

  pi.registerCommand('omniroute-usage',{description:`Show key-scoped usage and quotas. ${quotaWarning}`,
    handler:async(args,ctx)=>{
      if(args.trim()){show(ctx,'Usage: /omniroute-usage','warning');return;}
      await lookup(ctx,(key,_id,requestFetch)=>fetchUsageSnapshot(settings(),key,requestFetch,undefined,env.OMNIROUTE_API_KEY));
    },
  });
  pi.registerCommand('omniroute-sessions',{description:`Inspect by id or list key-scoped sessions: /omniroute-sessions [id | [current] [--sort ${sessionSorts.join('|')}] [--limit 1-100] [--offset N] [--order asc|desc] [--from ISO] [--to ISO] [--project name] [--client name]]`,
    getArgumentCompletions:sessionCompletions,
    handler:(args,ctx)=>lookup(ctx,(key,id,requestFetch)=>querySessions(settings(),key,args,id,requestFetch,env.OMNIROUTE_API_KEY),/^current(?:\s|$)/.test(args.trimStart())),
  });
  pi.registerCommand('omniroute-spend',{description:`Show key, session or project usage and cost: ${spendUsage}`,
    getArgumentCompletions:prefix=>completions(prefix.trimStart(),spendChoices),
    handler:async(args,ctx)=>{
      const input=args.trim()||'30d';
      const range=SPEND_RANGES.find(value=>value===input);
      if(range)return lookup(ctx,(key,_id,requestFetch)=>fetchSpend(settings(),key,range,requestFetch,undefined,env.OMNIROUTE_API_KEY));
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
