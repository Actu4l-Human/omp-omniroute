import type {ExtensionAPI,ProviderConfig} from '@oh-my-pi/pi-coding-agent';
import {PROVIDER,readConfig,type CatalogSkipReason,type Config} from './catalog.ts';
import {registerDiagnosticCommands} from './commands.ts';
import {registerJudgments} from './judgments.ts';
import {registerLifecycle,type Show} from './lifecycle.ts';
import {registerOmniRouteProvider} from './registration.ts';
import {registerVideo} from './video.ts';

const controls={
  sticky:['stickySessions'],'cache-bypass':['bypassCache'],'memory-bypass':['bypassMemory'],'no-log':['noLog'],
  private:['noLog','bypassMemory','bypassCache'],inspect:['inspectRequests'],alerts:['catalogAlerts'],
} as const;
const skipDescriptions:Record<CatalogSkipReason,string>={
  invalid:'Invalid catalog row or model ID',duplicate:'Duplicate model ID',
  include:'Does not match OMNIROUTE_INCLUDE',exclude:'Matches OMNIROUTE_EXCLUDE',
  'unsupported-type':'Model type has no supported OMP transport','tools-required':'Tool calling is explicitly disabled while OMNIROUTE_REQUIRE_TOOLS is true',
  'unsupported-input':'No supported text or image input modality',
};

/** Runtime dependencies are injectable for offline verification; no credentials are persisted. */
export async function installOmniRoute(pi:ExtensionAPI,env:Record<string,string|undefined>=process.env,fetchImpl:typeof fetch=fetch,adapter?:NonNullable<ProviderConfig['streamSimple']>):Promise<void> {
  const show:Show=(ctx,data,type='info',effectiveKey)=>{
    // Match the exact display representation, including JSON escapes and
    // stripped DEL/C1 bytes. A resolved credential can differ from the env key.
    const text=typeof data==='string';
    let message=(text?data:JSON.stringify(data,null,2)).replace(/[\x7f-\x9f]/g,'');
    const keys=[env.OMNIROUTE_API_KEY,effectiveKey].filter((key):key is string=>!!key && key!=='OMNIROUTE_API_KEY')
      .map(key=>(text?key:JSON.stringify(key).slice(1,-1)).replace(/[\x7f-\x9f]/g,''))
      .sort((a,b)=>b.length-a.length);
    for(const key of keys)if(key)message=message.split(key).join('[redacted]');
    ctx.ui.notify(message,type);
  };
  let config:Config;
  try {
    config=readConfig(env);
    if(!env.OMNIROUTE_API_KEY || env.OMNIROUTE_API_KEY==='OMNIROUTE_API_KEY' || /[\r\n]/.test(env.OMNIROUTE_API_KEY))throw new Error('Set a valid OMNIROUTE_API_KEY before starting OMP');
  } catch(error) {
    const message=error instanceof Error?error.message:'Invalid OmniRoute configuration';
    pi.on('session_start',(_event,ctx)=>{show(ctx,`OmniRoute disabled: ${message}`,'warning');});
    if(typeof pi.registerCommand==='function')pi.registerCommand('omniroute-doctor',{description:'Explain invalid OmniRoute configuration',handler:async(_args,ctx)=>{show(ctx,`OmniRoute configuration error: ${message}`,'error');}});
    return;
  }
  const provider=await registerOmniRouteProvider(pi,config,fetchImpl,env,adapter);
  if(config.judgments)await registerJudgments(pi,config,fetchImpl);
  if(config.video)await registerVideo(pi,config,fetchImpl);
  const refresh=registerLifecycle(pi,provider,show);
  const modelHealth=registerDiagnosticCommands(pi,config,fetchImpl,env,show,report=>{
    provider.doctorChecks=report.checks.map(({id,status})=>({id,status}));
  },()=>provider.inspection.binding);
  pi.registerCommand('omniroute-last',{description:'Show the latest inspected chat request in this session, without prompts or secrets',handler:async(_args,ctx)=>{
    show(ctx,provider.inspection.lastRequest??'No inspected chat request in this session yet. Inspection is enabled by default; use /omniroute-controls inspect on if disabled.');
  }});
  pi.registerCommand('omniroute-requests',{description:'Show inspected requests in this registry (newest first): /omniroute-requests [last N|failed|current]',
    handler:async(args,ctx)=>{
      const requests=provider.inspection.select(args);
      if(!requests){show(ctx,'Usage: /omniroute-requests [last N|failed|current] (N: 1–50, default: 10)','warning');return;}
      show(ctx,{requests});
    }});
  pi.registerCommand('omniroute-controls',{description:'Show or change chat request controls (private toggles no-log and both bypass requests)',
    getArgumentCompletions:prefix=>{
      const choices=Object.keys(controls).flatMap(control=>[`${control} on`,`${control} off`]);
      const matches=choices.filter(value=>value.startsWith(prefix.trimStart())).map(value=>({value,label:value}));
      return matches.length?matches:null;
    },handler:async(args,ctx)=>{
      const parts=args.trim().split(/\s+/).filter(Boolean);
      const owner=provider.state;
      if(parts.length) {
        if(parts.length!==2 || !Object.hasOwn(controls,parts[0]) || !['on','off'].includes(parts[1])) {show(ctx,'Usage: /omniroute-controls [sticky|cache-bypass|memory-bypass|no-log|private|inspect|alerts] [on|off]','warning');return;}
        if(!ctx.isIdle()){show(ctx,'Change request controls when the current turn is idle.','warning');return;}
        const fields=controls[parts[0] as keyof typeof controls];
        const enabled=parts[1]==='on';
        const transport=parts[0]!=='alerts';
        if(fields.some(field=>owner.config[field]!==enabled)) {
          // Publish a single snapshot and revision, including all three private
          // flags. In-flight requests keep the settings they started with.
          const next={...owner.config};
          for(const field of fields)next[field]=enabled;
          owner.config=next;
          if(transport)owner.controlRevision++;
        }
        if(transport && !await refresh(ctx))return;
      }
      const {stickySessions,bypassCache,bypassMemory,noLog,inspectRequests,catalogAlerts}=owner.config;
      const interceptionReady=provider.readiness(ctx);
      show(ctx,{private:noLog && bypassMemory && bypassCache,stickySessions,bypassCache,bypassMemory,noLog,inspectRequests,catalogAlerts,interceptionReady,
        scope:'Chat requests sharing this OMP registry only; reload restores environment defaults. Headers request gateway behavior, not guaranteed enforcement.',
        ...(owner.lastError?{warning:'Discovery failed; retaining the cached catalog. Check interception readiness for the selected model.'}:
          !interceptionReady?{warning:'Chat interception is not ready for this selection. Check the model and refresh while idle.'}:{}),
      });
    }});
  pi.registerCommand('omniroute-model',{description:'Inspect accepted or skipped metadata: /omniroute-model <model id or provider/id>',
    getArgumentCompletions:prefix=>{
      const {catalog}=provider.state;
      const query=prefix.trimStart();
      const ids=new Set([...catalog.metadata.keys(),...catalog.rejections.keys()]);
      const matches=[...ids].flatMap(id=>{
        const value=id.startsWith(query)?id:`${PROVIDER}/${id}`;
        if(value!==id && ids.has(value))return [];
        return value.startsWith(query)?[{value,label:value,description:catalog.metadata.has(id)?'Accepted model':`Skipped: ${catalog.rejections.get(id)!.map(reason=>skipDescriptions[reason]).join('; ')}`}]:[];
      });
      return matches.length?matches:null;
    },handler:async(args,ctx)=>{
      const {catalog}=provider.state;
      const input=args.trim();
      // Exact gateway IDs win when an ID itself begins with "omniroute/".
      const id=catalog.metadata.has(input) || catalog.rejections.has(input)?input:input.startsWith(`${PROVIDER}/`)?input.slice(PROVIDER.length+1):input;
      const details=catalog.metadata.get(id);const reasons=catalog.rejections.get(id);
      if(!details && !reasons){show(ctx,'No metadata for that ID in the last successful discovery. Use /omniroute-refresh, then pass the exact gateway model ID or omniroute/<gateway ID>.','warning');return;}
      const {binding}=provider.inspection;
      const health=await modelHealth(ctx,id);
      if(binding!==provider.inspection.binding)return;
      show(ctx,{id,accepted:!!details,...details,health,...(reasons?{rejections:reasons.map(reason=>({reason,message:skipDescriptions[reason]}))}:{}),
        ...(details?.defaultsUsed.length?{guidance:'Set verified context_length/max_output_tokens in OMNIROUTE_OVERRIDES_FILE under this exact gateway ID, then /omniroute-refresh.'}:{})},details?'info':'warning');
    }});
}
export default function omniroute(pi:ExtensionAPI):Promise<void> {return installOmniRoute(pi);}
