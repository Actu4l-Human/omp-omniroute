import type {ExtensionAPI,ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import {PROVIDER,type Config} from './catalog.ts';
import {fetchModelHealth,runDoctor,type DoctorReport} from './doctor.ts';
import {querySessions,scopedSpend} from './session-query.ts';
import {fetchSpend,SPEND_RANGES} from './spend.ts';
import {redactText} from './telemetry.ts';
import {fetchUsageSnapshot} from './usage.ts';

type NoticeType='info'|'warning'|'error';
const sessionFlags=['--sort','--limit','--offset','--order','--from','--to','--project','--client'];
const sessionSorts=['lastSeen','firstSeen','requests','tokens','cost'];
const spendChoices=[...SPEND_RANGES,'session','project'];
const spendUsage=`/omniroute-spend [${SPEND_RANGES.join('|')}|session|project [name]]`;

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

// Resolve the credential and attribution for the same session, even if OMP switches during authentication.
async function credentials(ctx:ExtensionContext) {
  try {
    const sessionId=ctx.sessionManager?.getSessionId?.();
    const key=await ctx.modelRegistry.getApiKeyForProvider(PROVIDER,sessionId);
    const value=key?.trim();
    if(!key || !value || value==='N/A' || value==='OMNIROUTE_API_KEY' || /[\r\n]/.test(key))return undefined;
    return {key,sessionId};
  } catch {return undefined;}
}

export function registerDiagnosticCommands(
  pi:ExtensionAPI,config:Config,fetchImpl:typeof fetch,env:Record<string,string|undefined>,
  show:(ctx:ExtensionContext,data:unknown,type?:NoticeType,effectiveKey?:string)=>void,
  onDoctor:(report:DoctorReport)=>void,binding?:()=>unknown,
):(ctx:ExtensionContext,id:string)=>Promise<unknown> {
  async function lookup<T>(ctx:ExtensionContext,request:(key:string,sessionId?:string)=>Promise<T>,onReport?:(report:T)=>NoticeType):Promise<void> {
    const owner=binding?.();
    const auth=await credentials(ctx);
    if(owner!==binding?.())return;
    if(!auth){
      show(ctx,'OMP could not resolve a valid OmniRoute API key for this session. Check provider authentication.','warning');
      return;
    }
    const {key,sessionId}=auth;
    let report:T;
    try {report=await request(key,sessionId);}
    catch(error) {
      if(owner!==binding?.())return;
      const message=error instanceof Error?redactText(error.message,[key,env.OMNIROUTE_API_KEY??'']):'OmniRoute lookup failed';
      show(ctx,message,'warning',key);
      return;
    }
    if(owner!==binding?.())return;
    let type:NoticeType;
    try {type=onReport?.(report)??'info';}
    catch {show(ctx,'Unable to record the OmniRoute diagnostic report.','warning',key);return;}
    show(ctx,report,type,key);
  }

  pi.registerCommand('omniroute-usage',{description:'Read key-scoped gateway usage and quota data',
    handler:async(args,ctx)=>{
      if(args.trim()){show(ctx,'Usage: /omniroute-usage','warning');return;}
      await lookup(ctx,key=>fetchUsageSnapshot(config,key,fetchImpl));
    },
  });
  pi.registerCommand('omniroute-sessions',{description:`Inspect by id or list key-scoped sessions: /omniroute-sessions [id | [current] [--sort ${sessionSorts.join('|')}] [--limit 1-100] [--offset N] [--order asc|desc] [--from ISO] [--to ISO] [--project name] [--client name]]`,
    getArgumentCompletions:sessionCompletions,
    handler:(args,ctx)=>lookup(ctx,(key,id)=>querySessions(config,key,args,id,fetchImpl)),
  });
  pi.registerCommand('omniroute-spend',{description:`Show key, session or project usage and cost: ${spendUsage}`,
    getArgumentCompletions:prefix=>completions(prefix.trimStart(),spendChoices),
    handler:async(args,ctx)=>{
      const input=args.trim()||'30d';
      const range=SPEND_RANGES.find(value=>value===input);
      if(range)return lookup(ctx,key=>fetchSpend(config,key,range,fetchImpl));
      if(!/^(session|project)(?:\s|$)/.test(input)){show(ctx,`Usage: ${spendUsage}`,'warning');return;}
      await lookup(ctx,(key,id)=>scopedSpend(config,key,args,id,fetchImpl));
    },
  });
  pi.registerCommand('omniroute-doctor',{description:'Validate local overrides and read-only authenticated catalog, version and health checks',
    handler:async(args,ctx)=>{
      if(args.trim()){show(ctx,'Usage: /omniroute-doctor','warning');return;}
      await lookup(ctx,key=>runDoctor(config,key,fetchImpl),report=>{
        onDoctor(report);
        return report.checks.some(c=>c.status==='error')?'error':report.checks.some(c=>c.status==='warning')?'warning':'info';
      });
    },
  });
  return async(ctx,id)=>{
    const auth=await credentials(ctx);
    if(!auth)return undefined;
    try {return await fetchModelHealth(config,auth.key,id,fetchImpl);}
    catch {return undefined;}
  };
}
