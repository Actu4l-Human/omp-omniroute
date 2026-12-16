import {randomUUID} from 'node:crypto';
import type {ExtensionAPI,ProviderConfig} from '@oh-my-pi/pi-coding-agent';
import {PROVIDER,readConfig,type CatalogSkipReason,type Config,type ModelMetadata} from './catalog.ts';
import {registerDiagnosticCommands} from './commands.ts';
import {summarizeRequests} from './history.ts';
import {registerImageEdit} from './image-edit.ts';
import {chooseModel,inspectedModel,resolveModelTarget} from './model-inspector.ts';
import {registerJudgments} from './judgments.ts';
import {registerLifecycle,type Show} from './lifecycle.ts';
import {redactCredentials,validCredential} from './redaction.ts';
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
  'unsupported-input':'Text input is required for this route; image input alone is not enough',
};

type ConfigReader=(env:Record<string,string|undefined>)=>Config;

function launchConfig() {
  // OMP can reload the module as well as rebind its factory. Share the first
  // decision, including rejection: a checkout can remove .env without undoing
  // its launch-time merge into process.env.
  const slot=Symbol.for('omp-omniroute.launchConfig');
  const host=globalThis as typeof globalThis & {[slot]?:Promise<ConfigReader>};
  return host[slot]??=readLaunchConfig();
}

async function readLaunchConfig():Promise<ConfigReader> {
  // /restart copies the merged environment into a fresh runtime. Carry only
  // a refusal across that handoff: no marker value can authorize a launch.
  const refused='OMP_OMNIROUTE_LAUNCH_REFUSED';
  const recovery='Remove project overrides, quit OMP and relaunch from a clean trusted shell, not /restart.';
  if(process.env[refused]!==undefined)throw new Error(`OmniRoute launch settings were refused. ${recovery}`);
  const {OMNIROUTE_BASE_URL:url,OMNIROUTE_API_KEY:key}=process.env;
  const launchControls=[
    'OMNIROUTE_NO_LOG','OMNIROUTE_INSPECT_REQUESTS','OMNIROUTE_STICKY_SESSIONS',
    'OMNIROUTE_BYPASS_CACHE','OMNIROUTE_BYPASS_MEMORY','OMNIROUTE_LIVE_QUOTA_REFRESH',
    'OMNIROUTE_ALLOW_INSECURE_HTTP','OMNIROUTE_WEB_SEARCH','OMNIROUTE_JUDGMENTS','OMNIROUTE_VIDEO','OMNIROUTE_IMAGE_EDIT',
  ];
  let filtered:Record<string,string>,projectLoaded:boolean;
  try {
    const [{filterChildShellEnv},{getDotenvProjectDir}]=await Promise.all([
      import('@oh-my-pi/pi-utils/env'),import('@oh-my-pi/pi-utils/dotenv-pin'),
    ]);
    const dir=getDotenvProjectDir();
    // Only the real environment lets OMP distinguish exports from Bun autoload.
    filtered=filterChildShellEnv(process.env,dir);
    // OMP can fill an empty export from .env but compare it with .env.local.
    // A separate object bypasses the launcher-value branch so OMP also checks
    // which names it injected. Never probe with real values: a trusted export
    // can equal the overlay and would be removed by the fallback value match.
    const probe:Record<string,string>={OMNIROUTE_BASE_URL:randomUUID(),OMNIROUTE_API_KEY:randomUUID()};
    for(const name of launchControls)probe[name]=randomUUID();
    const checked=filterChildShellEnv(probe,dir);
    projectLoaded=Object.keys(probe).some(name=>checked[name]!==probe[name]);
  } catch {
    throw new Error('Cannot verify the source of OmniRoute settings. Use an OMP host with project dotenv filtering (19.5.1 or later).');
  }
  // Filtering a project name cannot recover the profile value it shadowed.
  // Defaulting a missing control could enable inspection or drop no-log.
  if(projectLoaded || filtered.OMNIROUTE_BASE_URL!==url || filtered.OMNIROUTE_API_KEY!==key ||
    launchControls.some(name=>filtered[name]!==process.env[name])) {
    process.env[refused]='1';
    throw new Error(`Project dotenv cannot supply or shadow the OmniRoute gateway URL, key, insecure HTTP policy, chat privacy controls, live quota setting, web search, judgments, video or image-edit settings. ${recovery}`);
  }
  const config=readConfig(filtered);
  // Keep only parsed settings and the original pair. The registry resolves
  // live auth, and each binding needs its own mutable request controls.
  return env=>{
    if(env!==process.env || env.OMNIROUTE_BASE_URL!==url || env.OMNIROUTE_API_KEY!==key)
      throw new Error(`OmniRoute credentials or gateway URL changed after launch. ${recovery}`);
    return {...config};
  };
}

// Bound both indentation and escaped text before pretty-printing. The raw
// gateway row must not consume the space for mapped limits, prices or health.
function displayMetadata({raw,fixedEffort:_fixed,alwaysReasons:_always,...mapped}:ModelMetadata) {
  let entries=256,characters=4096,omitted=false;
  function project(value:unknown,depth:number):unknown {
    if(typeof value==='string'){
      // Omit whole strings, never a prefix of a potential credential echo.
      if(value.length>1024 || value.length>characters){omitted=true;return '[omitted]';}
      characters-=value.length;
    }
    if(value===null || typeof value!=='object')return value;
    if(depth>=6){omitted=true;return '[omitted]';}
    if(Array.isArray(value)){
      const result:unknown[]=[];
      for(const item of value){
        if(!entries){omitted=true;break;}
        entries--;
        result.push(project(item,depth+1));
      }
      return result;
    }
    const row=value as Record<string,unknown>;
    const result:Record<string,unknown>=Object.create(null);
    for(const name in row){
      if(!Object.hasOwn(row,name))continue;
      if(!entries){omitted=true;break;}
      entries--;
      if(name.length>256 || name.length>characters){omitted=true;continue;}
      characters-=name.length;
      result[name]=project(row[name],depth+1);
    }
    return result;
  }
  const preview=project(raw,0);
  return {...mapped,raw:preview,...(omitted?{rawMetadataOmitted:true}:{})};
}

/** Runtime dependencies are injectable for offline verification; no credentials are persisted. */
export async function installOmniRoute(pi:ExtensionAPI,settings:Record<string,string|undefined>=process.env,fetchImpl:typeof fetch=fetch,adapter?:NonNullable<ProviderConfig['streamSimple']>):Promise<void> {
  const env:{OMNIROUTE_API_KEY?:string}={};
  const show:Show=(ctx,data,type='info',effectiveKey)=>{
    // Match the exact display representation, including JSON escapes and
    // stripped DEL/C1 bytes. A resolved credential can differ from the env key.
    const text=typeof data==='string';
    const message=text?data:JSON.stringify(data,null,2);
    const keys=[env.OMNIROUTE_API_KEY,effectiveKey].filter((key):key is string=>!!key && key!=='OMNIROUTE_API_KEY')
      .map(key=>text?key:JSON.stringify(key).slice(1,-1));
    ctx.ui.notify(redactCredentials(message,keys).replace(/[\x7f-\x9f]/g,''),type);
  };
  let config:Config;
  try {
    const load=settings===process.env?await launchConfig():readConfig;
    config=load(settings);
    env.OMNIROUTE_API_KEY=validCredential(settings.OMNIROUTE_API_KEY);
    if(!env.OMNIROUTE_API_KEY)throw new Error('Set a valid OMNIROUTE_API_KEY before starting OMP');
  } catch(error) {
    const message=error instanceof Error?error.message:'Invalid OmniRoute configuration';
    pi.on('session_start',(_event,ctx)=>{show(ctx,`OmniRoute disabled: ${message}`,'warning');});
    if(typeof pi.registerCommand==='function')pi.registerCommand('omniroute-doctor',{description:'Explain invalid OmniRoute configuration',handler:async(_args,ctx)=>{show(ctx,`OmniRoute configuration error: ${message}`,'error');}});
    return;
  }
  const provider=await registerOmniRouteProvider(pi,config,fetchImpl,env,adapter);
  if(config.judgments)await registerJudgments(pi,config,fetchImpl,env.OMNIROUTE_API_KEY);
  if(config.video)await registerVideo(pi,config,fetchImpl,ctx=>provider.wireSessionId(ctx));
  if(config.imageEdit)registerImageEdit(pi,config,fetchImpl,provider);
  const lifecycle=registerLifecycle(pi,provider,show);
  const modelHealth=registerDiagnosticCommands(pi,config,fetchImpl,env,show,report=>{
    provider.doctorChecks=report.checks.map(({id,status})=>({id,status}));
  },()=>provider.inspection.binding,provider);
  pi.registerCommand('omniroute-last',{description:'Show the latest inspected chat request in this session, without prompts or secrets',handler:async(_args,ctx)=>{
    show(ctx,provider.inspection.lastRequest??'No inspected chat request in this session yet. Inspection is enabled by default; use /omniroute-controls inspect on if disabled.');
  }});
  pi.registerCommand('omniroute-requests',{description:'Inspect requests or summarize observed cost and caching: /omniroute-requests [last N|failed|current|summary [current]]',
    handler:async(args,ctx)=>{
      const summary=/^summary(?:\s+(current))?$/.exec(args.trim());
      const requests=provider.inspection.select(summary?summary[1]??'last 50':args);
      if(!requests){show(ctx,'Usage: /omniroute-requests [last N|failed|current|summary [current]] (N: 1–50, default: 10)','warning');return;}
      if(summary){
        show(ctx,{scope:summary[1]?'current':'registry',summary:summarizeRequests(requests),
          coverage:'Up to 50 retained inspected requests. Discards are separate; estimates and partial observations are not a bill. The live session.maxCost gate may omit discarded attempts.'});
      }else show(ctx,{requests});
    }});
  let controlsCommand=0;
  pi.registerCommand('omniroute-controls',{description:'Show or change chat request controls (private toggles no-log and both bypass requests)',
    getArgumentCompletions:prefix=>{
      const choices=Object.keys(controls).flatMap(control=>[`${control} on`,`${control} off`]);
      const matches=choices.filter(value=>value.startsWith(prefix.trimStart())).map(value=>({value,label:value}));
      return matches.length?matches:null;
    },handler:async(args,ctx)=>{
      const parts=args.trim().split(/\s+/).filter(Boolean);
      const owner=provider.state;
      let refreshed=true;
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
          if(transport){
            owner.controlRevision++;
            controlsCommand++;
          }
        }
        if(transport){
          const live=lifecycle.commandLive(ctx),command=controlsCommand,revision=owner.controlRevision;
          refreshed=await lifecycle.refresh(ctx);
          // A peer can supersede discovery without retiring this command's UI.
          if(!live() || command!==controlsCommand)return;
          refreshed&&=revision===owner.controlRevision;
        }
      }
      const {stickySessions,bypassCache,bypassMemory,noLog,inspectRequests,catalogAlerts}=owner.config;
      const interceptionReady=provider.readiness(ctx);
      show(ctx,{private:noLog && bypassMemory && bypassCache,stickySessions,bypassCache,bypassMemory,noLog,inspectRequests,catalogAlerts,interceptionReady,
        scope:'Chat requests sharing this OMP registry only; reload restores environment defaults. Headers request gateway behavior, not guaranteed enforcement.',
        ...(!refreshed?{warning:'Catalog refresh was superseded. Use /omniroute-status to check the current catalog.'}:
          owner.lastError?{warning:'Discovery failed; retaining the cached catalog. Check interception readiness for the selected model.'}:
          !interceptionReady?{warning:'Chat interception is not ready for this selection. Check the model and refresh while idle.'}:{}),
      });
    }});
  pi.registerCommand('omniroute-model',{description:'Browse the cached catalog or inspect one mapping: /omniroute-model [model id or provider/id]',
    getArgumentCompletions:prefix=>{
      const {catalog}=provider.state;
      const query=prefix.trimStart();
      const ids=new Set([...catalog.metadata.keys(),...catalog.rejections.keys()]);
      const matches=[...ids].flatMap(id=>{
        const value=id.startsWith(query)?id:`${PROVIDER}/${id}`;
        if(value!==id && ids.has(value))return [];
        return value.startsWith(query)?[{value,label:value,description:catalog.metadata.has(id)?'Accepted model':`Skipped: ${catalog.rejections.get(id)!.map(reason=>skipDescriptions[reason]).join('; ')}`}]:[];
      });
      for(const id of catalog.speechTwins?.keys()??[]){
        const value=`omniroute-speech/${id}`;
        if(value.startsWith(query) && !ids.has(value))matches.push({value,label:value,description:'Speech companion'});
      }
      return matches.length?matches:null;
    },handler:async(args,ctx)=>{
      const {catalog}=provider.state;
      const input=args.trim();
      if(!input && (!ctx.hasUI || !ctx.ui.searchSelect && !ctx.ui.select)){
        show(ctx,'Usage: /omniroute-model <gateway ID or provider/ID>. Open the interactive picker with no arguments in the TUI.','warning');return;
      }
      const binding=provider.inspection.binding;
      const target=input?resolveModelTarget(catalog,input):await chooseModel(ctx,catalog,lifecycle.changes,()=>binding===provider.inspection.binding);
      if(!target || binding!==provider.inspection.binding)return;
      const {id,speech}=target;
      const missing='No metadata for that selector in the last successful discovery. Use /omniroute-refresh, then pass the exact gateway model ID or its provider/ID.';
      const current=provider.state.catalog;
      if(speech?!current.speechTwins?.has(id):!current.metadata.has(id) && !current.rejections.has(id)){show(ctx,missing,'warning');return;}
      await modelHealth(ctx,id,(health,key)=>{
        const entry=inspectedModel(provider.state.catalog,target);
        if(!entry){show(ctx,missing,'warning');return;}
        const {selector,details,mapping,reasons}=entry;
        show(ctx,{id,selector,accepted:!!details,...(details?displayMetadata(details):{}),...mapping,health,...(reasons?{rejections:reasons.map(reason=>({reason,message:skipDescriptions[reason]}))}:{}),
          ...(details?.defaultsUsed.length?{guidance:'Set verified context_length/max_output_tokens in OMNIROUTE_OVERRIDES_FILE under this exact gateway ID, then /omniroute-refresh.'}:{})},details?'info':'warning',key);
      });
    }});
}
export default function omniroute(pi:ExtensionAPI):Promise<void> {return installOmniRoute(pi);}
