import {randomUUID} from 'node:crypto';
import {launchControls} from './native-options.ts';
import type {Model} from '@oh-my-pi/pi-ai';
import type {ExtensionAPI,ExtensionContext,ProviderConfig} from '@oh-my-pi/pi-coding-agent';
import {CATALOG_CONFIG_SETTINGS,PROVIDER,readConfig,readFeatureOptions,skipDescriptions,type Config,type FeatureOptions,type ModelMetadata} from './catalog.ts';
import {commandFeatures,type CommandFeatures} from './command-menu.ts';
import {createCommandRouter,type CommandRouter} from './command-router.ts';
import {registerDiagnosticCommands} from './commands.ts';
import {summarizeRequests} from './history.ts';
import {localStore,readGateway} from './local-store.ts';
import {isLaunchCredential,omniRouteLogin,type ProfileLogin} from './login.ts';
import {registerLeaseExit} from './leases.ts';
import {readNativeSearchSelect} from './operation-picker.ts';
import {registerOperations,runOperation,type Operation,type OperationHost} from './operations.ts';
import {sessionAccess} from './session-access.ts';
import {operatorKey} from './registry-guard.ts';
import {registerOmniRouteComposer} from './composer.ts';
import {observeMedia} from './media-receipts.ts';
import {Activity,registerActivity} from './activity.ts';
import {registerMonitors} from './background.ts';
import {registerControlCenter} from './control-center.ts';
import {registerControls} from './controls.ts';
import type {NativeAction} from './native-api.ts';
import {registerResultCards,type ResultCardEmitter} from './result-cards.ts';
import {registerOmniRouteLinks} from './links.ts';
import {registerNativeTools} from './native-tools.ts';
import {registerSubagentRouting} from './subagent-routing.ts';
import {inspectSetup,registerSetup} from './setup.ts';
import {absentReport} from './model-lookup.ts';
import {chooseModel,inspectLocalModel,openModelBrowser,resolveModelTarget} from './model-inspector.ts';
import type {ModelAvailability} from './model-diagnostics.ts';
import {contextFitter} from './model-windows.ts';
import {isModelId} from './catalog-row.ts';
import {catalogAccepted} from './catalog-acceptance.ts';
import {activeProfile,registerProfileCommands,type GatewayProfile} from './profiles.ts';
import {explainRequest,openRequestInspector,registerUsageWidget,updateUsageWidget} from './request-tools.ts';
import {routeLabel} from './telemetry.ts';
import {UsageInsights} from './usage-insights.ts';
import {affectedCatalogRoles} from './role-diagnostics.ts';
import {registerLifecycle,type Show} from './lifecycle.ts';
import {containsCredential,redactCredentials,validCredential} from './redaction.ts';
import {registerOmniRouteProvider,type Registration} from './registration.ts';

type ConfigReader=((env:Record<string,string|undefined>,profileUrl?:string)=>Config) & {features?:FeatureOptions};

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
  let filtered:Record<string,string>,blocked:string[];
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
    // Report only names from the fixed allowlist, never dotenv values or proxy URLs.
    blocked=Object.keys(probe).filter(name=>{
      const original=name==='OMNIROUTE_BASE_URL'?url:name==='OMNIROUTE_API_KEY'?key:process.env[name];
      return checked[name]!==probe[name] || filtered[name]!==original;
    });
  } catch {
    throw new Error('Cannot verify the source of OmniRoute settings. Check OMP project dotenv filtering and relaunch from a trusted shell.');
  }
  // Filtering a project name cannot recover the profile value it shadowed.
  // Defaulting a missing control could enable inspection or drop no-log.
  if(blocked.length) {
    process.env[refused]='1';
    throw new Error(`Project dotenv cannot supply or shadow protected settings: ${blocked.join(', ')}. ${recovery}`);
  }
  // A new profile may not have a URL until /login. Capture only the trusted
  // controls now; never consult fresh project variables during sign-in.
  const flags=Object.fromEntries([...launchControls,...CATALOG_CONFIG_SETTINGS]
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
  const menu=createCommandRouter(pi);
  const env:{OMNIROUTE_API_KEY?:string}={};
  const show:Show=(ctx,data,type='info',effectiveKey)=>{
    // Match the exact display representation, including JSON escapes.
    // A resolved credential can differ from the environment key.
    const text=typeof data==='string';
    const message=text?data:JSON.stringify(data,null,2);
    const keys=[env.OMNIROUTE_API_KEY,effectiveKey].filter((key):key is string=>!!key && key!=='OMNIROUTE_API_KEY')
      .map(key=>text?key:JSON.stringify(key).slice(1,-1));
    ctx.ui.notify(redactCredentials(message,keys).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\p{Cf}\p{Cs}\u2028\u2029]/gu,''),type);
  };
  let configured:Config|undefined,pinned:string|undefined,load:ConfigReader,active:Registration|undefined;
  let flags:ReturnType<typeof readFeatureOptions>;
  async function checkGateway(url?:string){
    if(!profile)return;
    const setup=await inspectSetup(profile,url);
    if(setup.conflict)throw new Error(`${setup.message} Use /omniroute setup check.`);
  }
  try {
    load=settings===process.env?await launchConfig():(input,url)=>readConfig({...input,OMNIROUTE_BASE_URL:input.OMNIROUTE_BASE_URL||url});
    if(settings===process.env){
      profile=await activeProfile();
      // Extension discovery receives only the key, not OMP's provider-aware
      // transport. Apply the same proxy selection to our own gateway calls.
      if(process.versions.bun && (settings.PI_PROXY_OMNIROUTE || settings.PI_PROXY)){
        const {wrapFetchForProxy}=await import('@oh-my-pi/pi-ai/utils/proxy');
        fetchImpl=wrapFetchForProxy(fetchImpl,PROVIDER);
      }
    }
    env.OMNIROUTE_API_KEY=validCredential(settings.OMNIROUTE_API_KEY);
    if(isLaunchCredential(env.OMNIROUTE_API_KEY)){
      const note='The gateway launcher owns omniroute for this session. Temporary credentials cannot be saved. Open OMP directly for /login omniroute.';
      menu.unavailable(note);
      for(const name of ['doctor','setup'] as const)
        menu.add(name,{description:'Explain launcher-managed authentication',handler:async(_args,ctx)=>show(ctx,note)});
      pi.on('session_start',(_event,ctx)=>show(ctx,note));
      return;
    }
    if(profile){
      registerSetup(menu,profile,()=>({baseUrl:active?.state.config.baseUrl??configured?.baseUrl??pinned,
        environment:!!env.OMNIROUTE_API_KEY,launched:!!active,owns:active?.ownsSource}));
      registerProfileCommands(menu,profile);
    }
    if(settings.OMNIROUTE_API_KEY && !env.OMNIROUTE_API_KEY)throw new Error('Set a valid OMNIROUTE_API_KEY before starting OMP');
    if(profile)pinned=await readGateway(profile.agentDir);
    if(pinned || settings.OMNIROUTE_BASE_URL)configured=load(settings,pinned);
    await checkGateway(configured?.baseUrl);
    if(env.OMNIROUTE_API_KEY && !settings.OMNIROUTE_BASE_URL)throw new Error('Set OMNIROUTE_BASE_URL together with OMNIROUTE_API_KEY, or remove both before /login. Check /omniroute setup for generated configuration.');
    if(pinned && configured?.baseUrl!==pinned)throw new Error('This profile is bound to another omniroute gateway. Use a separate OMP profile.');
    if(pinned && profile?.broker && !env.OMNIROUTE_API_KEY)throw new Error('omniroute gateway profiles require a local credential store, not a shared auth broker.');
    flags=configured??load.features??readFeatureOptions(settings);
  } catch(error) {
    const message=error instanceof Error?error.message:'Invalid OmniRoute configuration';
    menu.unavailable('omniroute is disabled. Use /omniroute doctor to inspect the configuration.');
    pi.on('session_start',(_event,ctx)=>{show(ctx,`${PROVIDER} disabled: ${message}`,'warning');});
    menu.add('doctor',{description:'Explain invalid omniroute configuration',handler:async(_args,ctx)=>{show(ctx,`${PROVIDER} configuration error: ${message}`,'error');}});
    return;
  }
  const resultCards=await registerResultCards(pi);
  const features=await commandFeatures(pi,flags);
  features.tools=await registerNativeTools(pi,flags,features.actions);
  registerOmniRouteComposer(pi,flags.composer);
  let waiting:ExtensionContext|undefined;
  const oauth=omniRouteLogin({profile,configured,environmentKey:()=>env.OMNIROUTE_API_KEY,fetchImpl,checkGateway,resolve:url=>load(settings,url),
    activate:async config=>{
      if(!active){
        active=await installConfigured(menu,config,fetchImpl,env,show,adapter,profile,login,features,resultCards,waiting);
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
    return;
  }
  active=await installConfigured(menu,configured,fetchImpl,env,show,adapter,profile,login,features,resultCards);
}

async function installConfigured(menu:CommandRouter,config:Config,fetchImpl:typeof fetch,env:Record<string,string|undefined>,
  show:Show,adapter:ProviderConfig['streamSimple'],profile:GatewayProfile|undefined,login:ProfileLogin|undefined,features:CommandFeatures,resultCards:ResultCardEmitter|undefined,waiting?:ExtensionContext) {
  const store=profile?localStore(profile.agentDir,config.baseUrl):undefined;
  const insights=new UsageInsights(config,store);
  const {pi,add}=menu;
  const provider=await registerOmniRouteProvider(pi,config,fetchImpl,env,adapter,login,insights,features.search,store);
  const activity=provider.activity=new Activity(provider,insights,pi);
  activity.onChat=(row,key,wire,revision)=>{
    const lifetime=provider.inspection.diagnosticSignal,settings=provider.state.config;
    if(!lifetime || lifetime.aborted || settings.noLog || !settings.inspectRequests)return;
    return features.receipts.recordChat({lifetime,authority:activity.scope(key),revision,
      current:()=>!lifetime.aborted && provider.inspection.diagnosticSignal===lifetime && provider.state.config===settings,
      isPrivate:value=>containsCredential(value,[key,wire,env.OMNIROUTE_API_KEY])},row);
  };
  registerActivity(pi,provider,activity);
  registerSubagentRouting(pi,provider,insights,activity);
  const host:OperationHost={provider,fetchImpl,resultCards,envKey:env.OMNIROUTE_API_KEY,store,profileDir:profile?.agentDir,activity,insights,
    getServiceTiers:pi.getServiceTiers,getThinkingLevel:pi.getThinkingLevel,searchSelect:readNativeSearchSelect(pi),
    receipts:features.receipts,monitors:config.backgroundJobs || config.jobs && config.remoteAgents?registerMonitors(pi,provider):undefined,
    retrievalStore:config.retrieval?new (await import('./retrieval.ts')).RetrievalStore(pi):undefined};
  const access=sessionAccess(pi,host,features.tools?.visibility);
  const publication=observeMedia(host);
  const mediaCards:ResultCardEmitter|undefined=resultCards && config.resultCards==='on'?async(ctx,details,current,isPrivate)=>{
    const settings=provider.state.config;
    if(settings.noLog)return false;
    return resultCards(ctx,details,()=>current() && provider.state.config===settings && provider.ownsSource(ctx),
      value=>isPrivate(value) || containsCredential(value,[env.OMNIROUTE_API_KEY]));
  }:undefined;
  // Feature implementations are loaded only for an opted-in, configured provider.
  // OMP's pre-login tool snapshot uses the independent descriptors.
  if(config.remoteCompaction)(await import('./compact-command.ts')).registerCompaction(menu,host);
  if(config.memorySetup)(await import('./memory.ts')).registerMemoryCheck(menu,host);
  registerOperations(menu,host,features.commands);
  const media:NativeAction[]=[];
  const guard=(ctx:ExtensionContext,key:string)=>activity.guard(ctx,key);
  const background=(ctx:ExtensionContext,work:(op:Operation)=>Promise<void>)=>runOperation({...host,ctx},work,{background:true});
  if(config.leases)registerLeaseExit(pi,provider,fetchImpl);
  if(config.judgments)await (await import('./judgments.ts')).registerJudgments(pi,config,fetchImpl,env.OMNIROUTE_API_KEY,login?.preferEnvironment?undefined:login?.oauth);
  if(config.video)media.push((await import('./video.ts')).registerVideo(menu,config,fetchImpl,ctx=>provider.wireSessionId(ctx),ctx=>{
    const state=provider.state;
    return catalogAccepted(state,state.catalog,ctx.modelRegistry)?state.catalog:undefined;
  },ctx=>provider.ownsSource(ctx)?provider.sourceWitness?.(ctx):undefined,key=>provider.ownsCatalog(key),guard,
    (ctx,work)=>runOperation({...host,ctx},work),background,publication,mediaCards,()=>provider.state.config));
  if(config.imageEdit)media.push((await import('./image-edit.ts')).registerImageEdit(menu,config,fetchImpl,provider,guard,background,publication,mediaCards));
  const lifecycle=registerLifecycle(menu,provider,show,access,(ctx,diff,catalog)=>affectedCatalogRoles(ctx,host.profileDir,diff,catalog));
  host.refresh=lifecycle.refresh;
  features.tools?.connect(host,media);
  registerUsageWidget(menu,provider,insights,activity);
  registerOmniRouteLinks(pi,menu);
  let doctorScope:number|undefined;
  const {health:modelHealth,lookup:modelLookup,local:modelOwner}=registerDiagnosticCommands(menu,config,fetchImpl,env,show,report=>{
    doctorScope=provider.state.catalogScopeRevision;
    provider.doctorChecks=report.checks.map(({id,status})=>({id,status}));
  },()=>provider.inspection.binding,provider,insights,(ctx,args)=>menu.invoke('usage pools',args,ctx));
  add('requests cache',{description:'Inspect retained cache, compression and provider changes without polling',handler:async(args,ctx)=>{
    if(args.trim())return show(ctx,'Usage: /omniroute requests cache','warning');
    const inspection=provider.inspection;
    if(!await openRequestInspector(ctx,inspection,'cache')){
      const {cache,providerLatches}=summarizeRequests(inspection.select('current')??[]);
      show(ctx,{cache,providerLatches,scope:'Current conversation within the last 50 registry requests. Savings are not billed cost.'});
    }
  }});
  add('requests latest',{description:'Show the latest inspected request in this session, without prompts or secrets',handler:async(args,ctx)=>{
    if(args.trim())return show(ctx,'Usage: /omniroute requests latest','warning');
    const row=provider.inspection.lastRequest;
    show(ctx,row?{...row,explanation:explainRequest(row,routeLabel)}:
      'No inspected chat request in this session yet. Inspection is enabled by default; use /omniroute setup controls inspect on if disabled.');
  }});
  add('requests',{description:'Inspect requests or summarize observed cost and caching: [json|last N|failed|current|summary [current]]',
    getArgumentCompletions:prefix=>['json','last ','failed','current','summary','summary current']
      .filter(value=>value.startsWith(prefix)).map(value=>({value,label:value.trim()})),
    handler:async(args,ctx)=>{
      const input=args.trim();
      if(!input && ctx.hasUI && typeof ctx.ui.custom==='function' && await openRequestInspector(ctx,provider.inspection))return;
      const summary=/^summary(?:\s+(current))?$/.exec(input);
      const requests=provider.inspection.select(summary?summary[1]??'last 50':input==='json'?'':input);
      if(!requests){show(ctx,'Usage: /omniroute requests [json|last N|failed|current|summary [current]] (N: 1–50, default: 10)','warning');return;}
      if(summary){
        show(ctx,{scope:summary[1]?'current':'registry',summary:summarizeRequests(requests),
          coverage:'Up to 50 retained inspected requests. Discards are separate; estimates and partial observations are not a bill. The live session.maxCost gate may omit discarded attempts.'});
      }else show(ctx,{requests});
    }});
  registerControls(add,provider,lifecycle,show);
  add('model',{description:'Inspect a cached mapping: [selector | -- literal-id]. Add --health for a gateway health check.',
    handler:async(args,ctx)=>{
      const {catalog}=provider.state;
      const raw=args.trim(),healthRequested=/^--health(?:\s|$)/.test(raw);
      const argument=healthRequested?raw.slice('--health'.length).trimStart():raw;
      const literal=/^--(?:\s|$)/.test(argument);
      const input=literal?argument.slice(2).trimStart():argument;
      const missing='No metadata for that selector in the last successful discovery. Use /omniroute status refresh, then pass the exact gateway model ID or its provider/ID.';
      if(raw && !input){show(ctx,'Usage: /omniroute model [--health] [--] <exact ID>','warning');return;}
      if(input && !isModelId(input)){show(ctx,missing,'warning');return;}
      const binding=provider.inspection.binding,registry=ctx.modelRegistry;
      const owner=modelOwner(ctx);
      let verifiedKey:string|undefined;
      const authority=()=>provider.catalogAuthority(ctx,catalog);
      const matches=()=>owner.current() && provider.state.catalog===catalog &&
        (verifiedKey?provider.ownsCatalog(verifiedKey):authority()==='current');
      const availability=():ModelAvailability=>!matches()?'unverified':provider.state.lastGood?'cached':
        provider.state.lastError?'incomplete':authority()==='current' && catalogAccepted(provider.state,catalog,registry)?'current':'unverified';
      const prove=async()=>{
        // Unbound discovery has no host receipt. A matching live key permits a display, not selection.
        if(authority()==='unknown')verifiedKey=await owner.resolveKey();
        if(matches())return true;
        if(owner.current())show(ctx,'Refresh the catalog for the current credential before inspecting this mapping.','warning');
        return false;
      };
      if(!input && (!ctx.hasUI || !ctx.ui.searchSelect && !ctx.ui.select && !ctx.ui.custom)){
        show(ctx,'Usage: /omniroute model <gateway ID or provider/ID>. Open the interactive picker with no arguments in the TUI.','warning');return;
      }
      if(!input && (!catalog.metadata.size && !catalog.rejections.size || !await prove())){
        if(!catalog.metadata.size && !catalog.rejections.size)show(ctx,'No catalog to browse yet. Use /omniroute status refresh.','warning');
        return;
      }
      const requests=()=>provider.inspection.select('current')??[];
      const latestInspection=()=>provider.inspection.lastRequest;
      if(!input && ctx.hasUI && typeof ctx.ui.custom==='function'){
        const live=lifecycle.commandLive(ctx);
        const current=(model?:Model)=>live() && matches() && provider.ownsSource(ctx) && (!model || model.baseUrl===config.baseUrl);
        const wire=provider.wireSessionId(ctx);
        const owned=()=>current() && availability()==='current';
        const handled=await openModelBrowser(ctx,pi,catalog,lifecycle.changes,current,
          (id,signal)=>modelHealth(ctx,id,undefined,signal),store,provider.inspection.diagnosticSignal,{
            baseUrl:config.baseUrl,current:owned,refresh:()=>lifecycle.refresh(ctx),
            async key(signal){
              if(!owned())return;
              const deadline=AbortSignal.any([signal,AbortSignal.timeout(config.timeoutMs)]);
              const key=await operatorKey(registry,wire,deadline);
              if(key && owned() && provider.ownsCatalog(key))return key;
            },
          },{latestInspection,availability,requests,profileDir:profile?.agentDir,canSwitch:model=>owned() && current(model)});
        if(handled || !live()){
          if(live())updateUsageWidget(provider,ctx);
          return;
        }
      }
      const target=literal?{id:input,speech:false}:input?resolveModelTarget(catalog,input):
        await chooseModel(ctx,catalog,lifecycle.changes,matches,{scope:{baseUrl:config.baseUrl,availability,profileDir:profile?.agentDir},searchSelect:host.searchSelect});
      if(!target || binding!==provider.inspection.binding || !owner.current() || !input && !matches())return;
      const {id,speech}=target;
      const current=provider.state.catalog;
      if(speech?!current.speechTwins?.has(id):!current.metadata.has(id) && !current.rejections.has(id)){
        if(speech || !input){show(ctx,missing,'warning');return;}
        await modelLookup(ctx,id,(presence,key)=>{
          if(binding!==provider.inspection.binding)return;
          const latest=provider.state.catalog;
          if(latest!==current && (latest.metadata.has(id)||latest.rejections.has(id))){
            show(ctx,'A refresh completed while the gateway was checked. Run /omniroute model again.','warning',key);return;
          }
          show(ctx,absentReport(id,presence,current,!!key && provider.ownsCatalog(key),missing),'warning',key);
        });
        return;
      }
      if(!healthRequested && input && !await prove())return;
      const fitContextWindow=await contextFitter(ctx,profile?.agentDir);
      if(!owner.current())return;
      if(provider.state.catalog!==catalog){show(ctx,'A refresh completed while the catalog was inspected. Run /omniroute model again.','warning',verifiedKey);return;}
      const display=(health?:unknown,key?:string)=>{
        if(key)verifiedKey=key;
        if(!owner.current())return;
        if(!matches()){show(ctx,missing,'warning');return;}
        const entry=inspectLocalModel(ctx,catalog,target,{baseUrl:config.baseUrl,current:matches,availability:availability(),
          latestInspection,getServiceTiers:pi.getServiceTiers,requests:requests(),fitContextWindow});
        if(!entry || !matches()){show(ctx,missing,'warning');return;}
        const {selector,details,mapping,reasons}=entry;
        show(ctx,{id,selector,accepted:!!details,...(details?displayMetadata(details):{}),...mapping,health,...(reasons?{rejections:reasons.map(reason=>({reason,message:skipDescriptions[reason]}))}:{}),
          ...(details?.defaultsUsed.length?{guidance:'Set verified context_length/max_output_tokens in OMNIROUTE_OVERRIDES_FILE under this exact gateway ID, then /omniroute status refresh.'}:{})},details?'info':'warning',verifiedKey);
      };
      if(healthRequested)await modelHealth(ctx,id,display);
      else display();
    }});
  registerControlCenter(menu,provider,activity,access.snapshot,waiting,ctx=>{
    const setupConflict=lifecycle.discoverySkipped();
    if(provider.catalogAuthority(ctx,provider.state.catalog)!=='current')return {setupConflict};
    return {setupConflict,catalogChanged:!!lifecycle.changes,...access.attention(),
      roleNeedsReview:doctorScope===provider.state.catalogScopeRevision &&
        provider.doctorChecks?.some(check=>check.id==='roles' && (check.status==='warning' || check.status==='error'))};
  });
  if(waiting){lifecycle.start(waiting);await access.update(waiting);}
  return provider;
}
