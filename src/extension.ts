import {randomUUID} from 'node:crypto';
import {nativeLaunchControls} from './native-options.ts';
import type {Model} from '@oh-my-pi/pi-ai';
import type {ExtensionAPI,ExtensionContext,ProviderConfig} from '@oh-my-pi/pi-coding-agent';
import {PROVIDER,readConfig,readFeatureOptions,type CatalogSkipReason,type Config,type ModelMetadata} from './catalog.ts';
import {commandFeatures,onboardingMenu,type CommandFeatures} from './command-menu.ts';
import {registerDiagnosticCommands} from './commands.ts';
import {summarizeRequests} from './history.ts';
import {registerImageEdit} from './image-edit.ts';
import {localStore,readGateway} from './local-store.ts';
import {isLaunchCredential,omniRouteLogin,type ProfileLogin} from './login.ts';
import {registerLeaseExit} from './leases.ts';
import {registerOperations,runOperation,type Operation,type OperationHost} from './operations.ts';
import {sessionAccess} from './session-access.ts';
import {registerOmniRouteComposer} from './composer.ts';
import {registerCompaction} from './compact-command.ts';
import {observeMedia} from './media-receipts.ts';
import {Activity,registerActivity} from './activity.ts';
import {registerMonitors,watchFal} from './background.ts';
import {commandSurface,registerControlCenter} from './control-center.ts';
import type {NativeAction} from './native-api.ts';
import {registerNativeTools} from './native-tools.ts';
import {registerSubagentRouting} from './subagent-routing.ts';
import {inspectSetup,registerSetup} from './setup.ts';
import {chooseModel,inspectedModel,openModelBrowser,resolveModelTarget} from './model-inspector.ts';
import {activeProfile,registerProfileCommands,type GatewayProfile} from './profiles.ts';
import {openRequestInspector,registerUsageWidget,updateUsageWidget} from './request-tools.ts';
import {UsageInsights} from './usage-insights.ts';
import {registerJudgments} from './judgments.ts';
import {registerLifecycle,type Show} from './lifecycle.ts';
import {containsCredential,redactCredentials,validCredential} from './redaction.ts';
import {registerOmniRouteProvider,type Registration} from './registration.ts';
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

type ConfigReader=((env:Record<string,string|undefined>,profileUrl?:string)=>Config) & {features?:FeatureOptions};
type FeatureOptions=ReturnType<typeof readFeatureOptions>;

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
    ...nativeLaunchControls,'OMNIROUTE_OVERRIDES_FILE','OMNIROUTE_MNEMOPI_API_KEY',
    'OMNIROUTE_NO_LOG','OMNIROUTE_INSPECT_REQUESTS','OMNIROUTE_STICKY_SESSIONS',
    'OMNIROUTE_BYPASS_CACHE','OMNIROUTE_BYPASS_MEMORY','OMNIROUTE_LIVE_QUOTA_REFRESH',
    'OMNIROUTE_ALLOW_INSECURE_HTTP','OMNIROUTE_WEB_SEARCH','OMNIROUTE_JUDGMENTS','OMNIROUTE_VIDEO','OMNIROUTE_IMAGE_EDIT',
    'OMNIROUTE_USAGE_HISTORY','OMNIROUTE_QUOTA_ALERTS','OMNIROUTE_QUOTA_WARNING_PERCENT','OMNIROUTE_STATUS_WIDGET',
    'OMNIROUTE_COMPRESSION','OMNIROUTE_MEDIA','OMNIROUTE_ONLINE_TOOLS','OMNIROUTE_JOBS','OMNIROUTE_BATCHES','OMNIROUTE_LEASES',
    'PI_CODING_AGENT_DIR','PI_CONFIG_DIR','OMP_PROFILE','PI_PROFILE','OMP_AUTH_BROKER_URL','XDG_DATA_HOME','XDG_CACHE_HOME','XDG_STATE_HOME',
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
    throw new Error(`Project dotenv cannot supply or shadow protected omniroute gateway, credential, privacy, quota, compression, media, job, lease or other opt-in settings, the OMP profile, directories or auth broker. ${recovery}`);
  }
  // A new profile may not have a URL until /login. Capture only the trusted
  // controls now; never consult fresh project variables during sign-in.
  const flags=Object.fromEntries([...launchControls,'OMNIROUTE_REFRESH_MS','OMNIROUTE_TIMEOUT_MS','OMNIROUTE_INCLUDE',
    'OMNIROUTE_EXCLUDE','OMNIROUTE_REQUIRE_TOOLS','OMNIROUTE_REPORTED_COST','OMNIROUTE_CATALOG_ALERTS',
    'OMNIROUTE_VARIABLE_PRICE','OMNIROUTE_IMAGE_COUNT_BUDGET']
    .filter(name=>name.startsWith('OMNIROUTE_') && name!=='OMNIROUTE_MNEMOPI_API_KEY').map(name=>[name,filtered[name]]));
  const reader:ConfigReader=(env,profileUrl)=>{
    if(env!==process.env || env.OMNIROUTE_BASE_URL!==url || env.OMNIROUTE_API_KEY!==key)
      throw new Error(`OmniRoute credentials or gateway URL changed after launch. ${recovery}`);
    return readConfig({...flags,OMNIROUTE_BASE_URL:url||profileUrl});
  };
  reader.features=readFeatureOptions(flags);
  return reader;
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
export async function installOmniRoute(pi:ExtensionAPI,settings:Record<string,string|undefined>=process.env,fetchImpl:typeof fetch=fetch,
  adapter?:NonNullable<ProviderConfig['streamSimple']>,profile?:GatewayProfile):Promise<void> {
  pi.setLabel?.(PROVIDER);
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
  let configured:Config|undefined,pinned:string|undefined,load:ConfigReader,active:Registration|undefined;
  let flags:ReturnType<typeof readFeatureOptions>;
  async function checkGateway(url?:string){
    if(!profile)return;
    const setup=await inspectSetup(profile,url);
    if(setup.conflict)throw new Error(`${setup.message} Use /omniroute-setup check.`);
  }
  try {
    load=settings===process.env?await launchConfig():(input,url)=>readConfig({...input,OMNIROUTE_BASE_URL:input.OMNIROUTE_BASE_URL||url});
    if(settings===process.env)profile=await activeProfile();
    env.OMNIROUTE_API_KEY=validCredential(settings.OMNIROUTE_API_KEY);
    if(isLaunchCredential(env.OMNIROUTE_API_KEY)){
      const note='The gateway launcher owns omniroute for this session. Temporary credentials cannot be saved. Open OMP directly for /login omniroute.';
      for(const name of ['omniroute-doctor','omniroute-setup'])
        pi.registerCommand(name,{description:'Explain launcher-managed authentication',handler:async(_args,ctx)=>show(ctx,note)});
      pi.on('session_start',(_event,ctx)=>show(ctx,note));
      return;
    }
    if(profile){
      registerSetup(pi,profile,()=>({baseUrl:active?.state.config.baseUrl??configured?.baseUrl??pinned,
        environment:!!env.OMNIROUTE_API_KEY,launched:!!active,owns:active?.ownsSource}));
      registerProfileCommands(pi,profile);
    }
    if(settings.OMNIROUTE_API_KEY && !env.OMNIROUTE_API_KEY)throw new Error('Set a valid OMNIROUTE_API_KEY before starting OMP');
    if(profile)pinned=await readGateway(profile.agentDir);
    if(pinned || settings.OMNIROUTE_BASE_URL)configured=load(settings,pinned);
    await checkGateway(configured?.baseUrl);
    if(env.OMNIROUTE_API_KEY && !settings.OMNIROUTE_BASE_URL)throw new Error('Set OMNIROUTE_BASE_URL together with OMNIROUTE_API_KEY, or remove both before /login. Check /omniroute-setup for generated configuration.');
    if(pinned && configured?.baseUrl!==pinned)throw new Error('This profile is bound to another omniroute gateway. Use a separate OMP profile.');
    if(pinned && profile?.broker && !env.OMNIROUTE_API_KEY)throw new Error('omniroute gateway profiles require a local credential store, not a shared auth broker.');
    flags=configured??load.features??readFeatureOptions(settings);
  } catch(error) {
    const message=error instanceof Error?error.message:'Invalid OmniRoute configuration';
    pi.on('session_start',(_event,ctx)=>{show(ctx,`${PROVIDER} disabled: ${message}`,'warning');});
    if(typeof pi.registerCommand==='function')pi.registerCommand('omniroute-doctor',{description:'Explain invalid omniroute configuration',handler:async(_args,ctx)=>{show(ctx,`${PROVIDER} configuration error: ${message}`,'error');}});
    return;
  }
  const features=await commandFeatures(pi,flags);
  features.tools=await registerNativeTools(pi,flags,features.actions);
  registerOmniRouteComposer(pi,flags.composer);
  let waiting:ExtensionContext|undefined;
  const oauth=omniRouteLogin({profile,configured,environmentKey:()=>env.OMNIROUTE_API_KEY,fetchImpl,checkGateway,resolve:url=>load(settings,url),
    activate:async config=>{
      if(!active){
        active=await installConfigured(pi,config,fetchImpl,env,show,adapter,profile,login,features,waiting);
        waiting=undefined;
      }else if(login?.preferEnvironment){
        // Now that the endpoint is bound, a saved login can outrank the env fallback.
        pi.registerProvider(PROVIDER,{oauth,apiKey:'OMNIROUTE_API_KEY'});
        login.preferEnvironment=false;
      }
    }});
  const login:ProfileLogin|undefined=profile?{oauth,preferEnvironment:profile.broker || !!env.OMNIROUTE_API_KEY && !pinned}:undefined;
  if(!configured || !pinned && !env.OMNIROUTE_API_KEY){
    // Offer the interactive menu, but no discovery against an unbound endpoint.
    pi.registerProvider(PROVIDER,{oauth});
    pi.on('session_start',async(_event,ctx)=>{
      if(!active){waiting=ctx;await features.tools?.visibility?.update('none');}
    });
    pi.on('session_shutdown',()=>{waiting=undefined;});
    pi=onboardingMenu(pi,flags,features.commands);
    return;
  }
  active=await installConfigured(pi,configured,fetchImpl,env,show,adapter,profile,login,features);
}

async function installConfigured(pi:ExtensionAPI,config:Config,fetchImpl:typeof fetch,env:Record<string,string|undefined>,
  show:Show,adapter:ProviderConfig['streamSimple'],profile:GatewayProfile|undefined,login:ProfileLogin|undefined,features:CommandFeatures,waiting?:ExtensionContext) {
  const store=profile?localStore(profile.agentDir,config.baseUrl):undefined;
  const insights=new UsageInsights(config,store);
  const surface=commandSurface(pi,config.composer?()=>access.snapshot():undefined);
  pi=surface.pi;
  const provider=await registerOmniRouteProvider(pi,config,fetchImpl,env,adapter,login,insights,features.search,store);
  const activity=provider.activity=new Activity(provider,insights,pi);
  activity.onChat=(row,key,wire,revision,ompFallback)=>{
    const lifetime=provider.inspection.diagnosticSignal;
    if(!lifetime || lifetime.aborted || provider.state.config.noLog)return;
    features.receipts.recordChat({lifetime,authority:activity.scope(key),revision,current:()=>!lifetime.aborted,
      isPrivate:value=>containsCredential(value,[key,wire,env.OMNIROUTE_API_KEY])},row,ompFallback);
  };
  registerActivity(pi,provider,activity);
  registerSubagentRouting(pi,provider,insights,activity);
  const host:OperationHost={provider,fetchImpl,envKey:env.OMNIROUTE_API_KEY,store,profileDir:profile?.agentDir,activity,insights,
    receipts:features.receipts,monitors:config.backgroundJobs?registerMonitors(pi,provider):undefined,
    retrievalStore:config.retrieval?new (await import('./retrieval.ts')).RetrievalStore():undefined};
  const access=sessionAccess(pi,host,features.tools?.visibility);
  const publication=observeMedia(host);
  if(config.remoteCompaction)registerCompaction(pi,host);
  const invoke=registerOperations(pi,host,features.commands);
  const media:NativeAction[]=[];
  const guard=(ctx:ExtensionContext,key:string)=>activity.guard(ctx,key);
  const background=(ctx:ExtensionContext,work:(op:Operation)=>Promise<void>)=>runOperation({...host,ctx},work,{background:true});
  const pools=features.commands.find(command=>command.name==='omniroute-quota')!;
  if(config.leases)registerLeaseExit(pi,provider,fetchImpl);
  if(config.judgments)await registerJudgments(pi,config,fetchImpl,env.OMNIROUTE_API_KEY,login?.preferEnvironment?undefined:login?.oauth);
  if(config.video)media.push(registerVideo(pi,config,fetchImpl,ctx=>provider.wireSessionId(ctx),()=>{
    const state=provider.state;
    return state.lastSuccess!==undefined && !state.lastError && !state.lastGood && !state.settingsUnreadable?state.catalog:undefined;
  },ctx=>provider.ownsSource(ctx),key=>provider.ownsCatalog(key),guard,
    (ctx,id)=>runOperation({...host,ctx},op=>watchFal(op,id)),background,publication));
  if(config.imageEdit)media.push(registerImageEdit(pi,config,fetchImpl,provider,guard,background,publication));
  const lifecycle=registerLifecycle(pi,provider,show,access);
  host.refresh=lifecycle.refresh;
  features.tools?.connect(host,media);
  registerUsageWidget(pi,provider,insights,activity);
  registerControlCenter(pi,provider,activity,surface.invoke,waiting);
  if(waiting){lifecycle.start(waiting);await access.update(waiting);}
  const modelHealth=registerDiagnosticCommands(pi,config,fetchImpl,env,show,report=>{
    provider.doctorChecks=report.checks.map(({id,status})=>({id,status}));
  },()=>provider.inspection.binding,provider,insights,(ctx,args)=>invoke(pools,args,ctx));
  pi.registerCommand('omniroute-cache',{description:'Inspect retained cache, compression and provider changes without polling',handler:async(_args,ctx)=>{
    const inspection=provider.inspection;
    if(!await openRequestInspector(ctx,inspection,'cache')){
      const {cache,providerLatches}=summarizeRequests(inspection.select('current')??[]);
      show(ctx,{cache,providerLatches,scope:'Current conversation within the last 50 registry requests. Savings are not billed cost.'});
    }
  }});
  pi.registerCommand('omniroute-last',{description:'Show the latest inspected chat request in this session, without prompts or secrets',handler:async(_args,ctx)=>{
    show(ctx,provider.inspection.lastRequest??'No inspected chat request in this session yet. Inspection is enabled by default; use /omniroute-controls inspect on if disabled.');
  }});
  pi.registerCommand('omniroute-requests',{description:'Inspect requests or summarize observed cost and caching: /omniroute-requests [json|last N|failed|current|summary [current]]',
    handler:async(args,ctx)=>{
      const input=args.trim();
      if(!input && ctx.hasUI && typeof ctx.ui.custom==='function' && await openRequestInspector(ctx,provider.inspection))return;
      const summary=/^summary(?:\s+(current))?$/.exec(input);
      const requests=provider.inspection.select(summary?summary[1]??'last 50':input==='json'?'':input);
      if(!requests){show(ctx,'Usage: /omniroute-requests [json|last N|failed|current|summary [current]] (N: 1–50, default: 10)','warning');return;}
      if(summary){
        show(ctx,{scope:summary[1]?'current':'registry',summary:summarizeRequests(requests),
          coverage:'Up to 50 retained inspected requests. Discards are separate; estimates and partial observations are not a bill. The live session.maxCost gate may omit discarded attempts.'});
      }else show(ctx,{requests});
    }});
  let controlsCommand=0;
  pi.registerCommand('omniroute-controls',{description:'Show or change chat request controls (private toggles no-log and both bypass requests)',
    getArgumentCompletions:prefix=>{
      const choices=Object.keys(controls).flatMap(control=>[`${control} on`,`${control} off`]);
      choices.push('compression off','compression default','compression inherit');
      const matches=choices.filter(value=>value.startsWith(prefix.trimStart())).map(value=>({value,label:value}));
      return matches.length?matches:null;
    },handler:async(args,ctx)=>{
      const parts=args.trim().split(/\s+/).filter(Boolean);
      const owner=provider.state;
      let refreshed=true;
      if(parts.length) {
        const [control,value]=parts;
        const compression=control==='compression';
        if(parts.length!==2 || !(compression?['inherit','off','default'].includes(value):Object.hasOwn(controls,control) && ['on','off'].includes(value))){
          show(ctx,'Usage: /omniroute-controls [sticky|cache-bypass|memory-bypass|no-log|private|inspect|alerts] [on|off] or compression [inherit|default|off]','warning');return;
        }
        if(!ctx.isIdle()){show(ctx,'Change request controls when the current turn is idle.','warning');return;}
        const fields=compression?[]:controls[control as keyof typeof controls];
        const enabled=value==='on';
        const transport=control!=='alerts';
        const mode=value==='off'||value==='default'?value:undefined;
        if(compression?owner.config.compression!==mode:fields.some(field=>owner.config[field]!==enabled)) {
          // Publish a single snapshot and revision, including all three private
          // flags. In-flight requests keep the settings they started with.
          const next={...owner.config};
          if(compression)next.compression=mode;
          else for(const field of fields)next[field]=enabled;
          owner.config=next;
          updateUsageWidget(provider,ctx);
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
        compression:owner.config.compression??'inherit',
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
      const binding=provider.inspection.binding;
      if(!input && ctx.hasUI && typeof ctx.ui.custom==='function'){
        const live=lifecycle.commandLive(ctx);
        const current=(model?:Model)=>live() && binding===provider.inspection.binding && provider.state.catalog===catalog &&
          provider.ownsSource(ctx) && (!model || model.baseUrl===config.baseUrl);
        const registry=ctx.modelRegistry,wire=provider.wireSessionId(ctx),revision=registry.authStorage?.credentials?.generation;
        const owned=()=>current() && ctx.modelRegistry===registry && provider.wireSessionId(ctx)===wire &&
          revision===registry.authStorage?.credentials?.generation && !provider.state.lastGood && !provider.state.lastError &&
          !provider.state.settingsUnreadable && provider.state.lastSuccess!==undefined;
        const handled=await openModelBrowser(ctx,pi,catalog,lifecycle.changes,current,
          (id,signal)=>modelHealth(ctx,id,undefined,signal),store,provider.inspection.diagnosticSignal,{
            baseUrl:config.baseUrl,current:owned,refresh:()=>lifecycle.refresh(ctx),
            async key(signal){
              if(!owned())return;
              const deadline=AbortSignal.any([signal,AbortSignal.timeout(config.timeoutMs)]);
              const key=validCredential(await registry.getApiKeyForProvider(PROVIDER,wire,{signal:deadline,recordAffinity:false}));
              if(key && !deadline.aborted && owned() && provider.ownsCatalog(key))return key;
            },
          },{latestInspection:()=>provider.inspection.lastRequest,canSwitch:model=>owned() && current(model)});
        if(handled || !live()){
          if(live())updateUsageWidget(provider,ctx);
          return;
        }
      }
      if(!input && (!ctx.hasUI || !ctx.ui.searchSelect && !ctx.ui.select)){
        show(ctx,'Usage: /omniroute-model <gateway ID or provider/ID>. Open the interactive picker with no arguments in the TUI.','warning');return;
      }
      const target=input?resolveModelTarget(catalog,input):await chooseModel(ctx,catalog,lifecycle.changes,()=>binding===provider.inspection.binding);
      if(!target || binding!==provider.inspection.binding)return;
      const {id,speech}=target;
      const missing='No metadata for that selector in the last successful discovery. Use /omniroute-refresh, then pass the exact gateway model ID or its provider/ID.';
      const current=provider.state.catalog;
      if(speech?!current.speechTwins?.has(id):!current.metadata.has(id) && !current.rejections.has(id)){show(ctx,missing,'warning');return;}
      await modelHealth(ctx,id,(health,key)=>{
        const selected=ctx.models?.current?.();
        const entry=inspectedModel(provider.state.catalog,target,key && provider.ownsCatalog(key) &&
          selected?.provider===PROVIDER && selected.id===id && selected.baseUrl===config.baseUrl?selected:undefined);
        if(!entry){show(ctx,missing,'warning');return;}
        const {selector,details,mapping,reasons}=entry;
        show(ctx,{id,selector,accepted:!!details,...(details?displayMetadata(details):{}),...mapping,health,...(reasons?{rejections:reasons.map(reason=>({reason,message:skipDescriptions[reason]}))}:{}),
          ...(details?.defaultsUsed.length?{guidance:'Set verified context_length/max_output_tokens in OMNIROUTE_OVERRIDES_FILE under this exact gateway ID, then /omniroute-refresh.'}:{})},details?'info':'warning',key);
      });
    }});
  return provider;
}
export default function omniroute(pi:ExtensionAPI):Promise<void> {return installOmniRoute(pi);}
