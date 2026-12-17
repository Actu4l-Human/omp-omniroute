import {realpathSync} from 'node:fs';
import {isAbsolute,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import type {ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import type {ActionHost} from './command-router.ts';
import {readGateway} from './local-store.ts';
import {trustedRoot} from './login.ts';
import type {GatewayProfile} from './profiles.ts';
import {field,locateSetupFile,mapping,parseSetupFile,profileConfigName,readSetupFile,removeGeneratedFields,
  replaceSetupFile,setupFileCurrent,SetupRefusal,type ConfigName,type SetupFile} from './setup-config.ts';

const providerId='omniroute';
const extensionEntry=fileURLToPath(new URL('../index.ts',import.meta.url));
const restart='Quit OMP and relaunch from a clean, trusted shell with one extension install. Do not use /restart.';
const repair='Use /omniroute setup migrate for a generated configuration, or review this provider in the active OMP profile manually.';
const manual='Before a manual edit, make an owner-only backup, then remove only the generated fields listed in the preview. Keep modelOverrides and other entries; leave config.yml, roles and environment settings alone.';
const knownProviderFields=['baseUrl','apiKey','headers','auth','authHeader','compat','remoteCompaction','disableStrictTools',
  'guardrailIdentifier','guardrailVersion','guardrailTrace','requestMetadata','transport','discovery','models'] as const;
const managedFields=['baseUrl','api','apiKey','authHeader','disableStrictTools','discovery'] as const;
type Registry=ExtensionContext['modelRegistry'];
type SetupState={baseUrl?:string;environment:boolean;launched:boolean;owns?:(ctx:ExtensionContext)=>boolean};
type Inspection={conflict:boolean;message:string};
type ConfigInspection=Inspection & {file?:SetupFile;root?:Record<string,unknown>;provider?:Record<string,unknown>};

function normalizedRoot(value:unknown,injectV1=false):string|undefined {
  if(typeof value!=='string')return;
  try {
    const root=trustedRoot(value);
    const path=new URL(value).pathname.replace(/\/+$/,'');
    return injectV1 || path.endsWith('/v1')?root:undefined;
  }catch{return undefined;}
}

function compareRoot(raw:unknown,approved:string|undefined,injectV1=false):string {
  const root=normalizedRoot(raw,injectV1);
  if(!root)return 'The configured gateway root is unsafe or does not resolve to the /v1 API root; check the proxy prefix.';
  if(!approved)return 'No matching gateway root has been approved for this profile.';
  if(root===approved)return '';
  if(new URL(root).origin===new URL(approved).origin)return 'The gateway proxy prefix does not match the approved API root.';
  return 'The gateway origin does not match the approved API root.';
}

function configuredDiscovery(provider:Record<string,unknown>):boolean {
  const discovery=mapping(field(provider,'discovery'));
  const type=field(discovery,'type');
  return typeof type==='string' &&
    (typeof field(provider,'api')==='string' || typeof field(provider,'type')==='string' || type==='proxy');
}

function configInspection(profile:GatewayProfile,approved?:string,explicit?:ConfigName,mode:'inspect'|'migrate'='inspect'):ConfigInspection {
  try {
    const location=locateSetupFile(profile.agentDir,explicit);
    if(!location)return {conflict:false,message:'No active model configuration file in this OMP profile.'};
    const file=readSetupFile(location,mode);
    const parsed=parseSetupFile(location.name,file.text);
    if(!setupFileCurrent(profile.agentDir,explicit,file))throw new SetupRefusal('The active model configuration changed while it was being inspected. Run /omniroute setup check again.');
    const root=mapping(parsed);
    if(!root && parsed!==undefined && parsed!==null)throw new Error();
    const provider=mapping(field(field(root,'providers'),providerId));
    const discovery=provider && configuredDiscovery(provider);
    const configRoute=provider && knownProviderFields.some(key=>key!=='discovery' && Object.hasOwn(provider,key) &&
      (key==='authHeader' || key==='auth' || (key==='models'?Array.isArray(provider[key]) && provider[key].length>0:!!provider[key])));
    if(!provider || !discovery && !configRoute)return {conflict:false,message:`No competing omniroute provider in ${location.name}.`};
    const protocol=field(provider.discovery,'type');
    const issue=compareRoot(provider.baseUrl,approved,protocol==='openai-models-list' && field(provider.discovery,'injectV1')!==false);
    const type=discovery?'configured discovery':'configured routing or credentials';
    return {conflict:true,message:[`Competing ${type} for providers.omniroute in ${location.name}.`,issue,repair].filter(Boolean).join(' '),file,root,provider};
  }catch(error){
    const problem=error instanceof SetupRefusal?error.message:
      'The active model configuration could not be safely read or parsed. Check its format, size and permissions.';
    return {conflict:true,message:`${problem} omniroute cannot rule out a competing configured provider.`};
  }
}

/** Launch guard; no registry, authentication resolution, or network access. */
export async function inspectSetup(profile:GatewayProfile,approvedBaseUrl?:string):Promise<Inspection> {
  let approved=normalizedRoot(approvedBaseUrl);
  if(!approvedBaseUrl){
    try{approved=await readGateway(profile.agentDir);}
    catch {return {conflict:true,message:'The omniroute profile gateway binding could not be read. Check the binding or use a separate OMP profile.'};}
  }
  const {conflict,message}=configInspection(profile,approved);
  return {conflict,message};
}

function hostConfig(registry:Registry,agentDir:string):{name?:ConfigName;refusal?:string} {
  const inputs=registry.mirrorInputs?.();
  if(inputs?.ignoreLocalModelConfig)return {refusal:'OMP is not using local model configuration in this session; setup will not edit profile files.'};
  const explicit=inputs?.modelsPath,path=explicit??registry.modelsConfigPath?.();
  if(!path)return {};
  const name=profileConfigName(agentDir,path);
  if(!name)return {refusal:'OMP uses a model configuration outside this profile. Setup will not read or edit that file; review it manually in OMP.'};
  // Without a constructor override, .yaml is the fall-through read path,
  // not an instruction to ignore a subsequently created primary .yml file.
  return {name:explicit || name==='models.json' || name==='models.jsonc'?name:undefined};
}

function credentialSource(registry:Registry,state:SetupState,configured:boolean,owned:boolean):string {
  const kind=registry.authStorage?.keys?.source?.(providerId)?.kind;
  switch(kind){
    case 'api_key':return 'OMP stored API key';
    case 'oauth':return 'OMP sign-in';
    case 'config':return owned && state.environment && !configured?'trusted launch environment (configured key reference)':'configured key reference';
    case 'runtime':return state.environment && state.launched?'runtime registration (trusted launch environment available)':'runtime registration';
    case 'env':return 'environment';
    default:return state.environment?'trusted launch environment (host precedence unavailable)':configured?
      'not resolved (an active model configuration may provide it)':'none reported by OMP';
  }
}

function runtimeNotices(ctx:ExtensionContext,approved:string|undefined,owned:boolean,configured:boolean):string[] {
  const registry=ctx.modelRegistry,result:string[]=[];
  if(registry.subscribeMirror){
    const {snapshot,unsubscribe}=registry.subscribeMirror(()=>{});
    try {
      const sources=new Set<string>();
      for(const change of snapshot.changes)if(change.kind==='register' && change.name===providerId && change.sourceId)sources.add(change.sourceId);
      const competing=[...sources].some(source=>{
        if(/(?:^|[/\\])(?:@cruxexperts[/\\]cruxomni-omp-client|OMP-OmniRoute-Provider)(?:[/\\]|$)/i.test(source))return true;
        if(owned || !isAbsolute(source) && !/^\.{1,2}[/\\]/.test(source))return false;
        const entry=resolve(ctx.cwd??'.',source);
        if(entry===extensionEntry)return false;
        try{return realpathSync(entry)!==realpathSync(extensionEntry);}catch{return true;}
      });
      if(sources.size>1 || competing)result.push('Competing runtime registration for omniroute detected. In /extensions (and /plugins if installed as a plugin), leave one provider source enabled; do not also load it with -e.');
    }finally{unsubscribe();}
  }
  if(!configured && registry.getDiscoverableProviders?.().includes(providerId)){
    result.push('OMP still reports configured omniroute discovery. Review the active model configuration and relaunch before using this provider.');
  }
  if(!configured && approved){
    const raw=registry.getProviderBaseUrl?.(providerId);
    if(raw){
      const issue=compareRoot(raw,approved);
      if(issue)result.push(`Effective provider: ${issue} Inspect /extensions and leave one provider source enabled.`);
    }
  }
  return result;
}

function generatedKeys(provider:Record<string,unknown>):string[] {
  const discovery=mapping(provider.discovery);
  if(provider.api!=='openai-completions' || provider.apiKey!=='OMNIROUTE_API_KEY' || provider.authHeader!==true ||
    Object.hasOwn(provider,'disableStrictTools') && provider.disableStrictTools!==true ||
    !discovery || discovery.type!=='openai-models-list' || Object.hasOwn(discovery,'injectV1') && discovery.injectV1!==false ||
    Object.keys(discovery).some(key=>key!=='type' && key!=='injectV1') ||
    Object.keys(provider).some(key=>key!=='modelOverrides' && !managedFields.some(managed=>managed===key)) ||
    Object.hasOwn(provider,'modelOverrides') && !mapping(provider.modelOverrides)){
    throw new SetupRefusal('This omniroute provider is not the supported generated shape. Review custom settings, credentials or static models manually; preserve model overrides and roles.');
  }
  return managedFields.filter(key=>Object.hasOwn(provider,key));
}

export function registerSetup({pi,add}:ActionHost,profile:GatewayProfile,state:()=>SetupState):void {
  let running:AbortController|undefined;
  const cancel=()=>{running?.abort();};
  pi.on?.('session_before_shutdown',cancel);
  pi.on?.('session_shutdown',cancel);
  pi.on?.('session_clear',cancel);
  pi.on?.('session_before_switch',cancel);
  pi.on?.('session_before_branch',cancel);
  pi.on?.('session_before_tree',cancel);
  add('setup',{
    description:'Check for conflicting configuration or review a migration: check | migrate',
    getArgumentCompletions:prefix=>['check','migrate'].filter(value=>value.startsWith(prefix)).map(value=>({value,label:value})),
    async handler(args,ctx){
      const action=args.trim()||'check';
      const notify=(message:string,warning=false)=>ctx.ui.notify(message,warning?'warning':'info');
      if(action!=='check' && action!=='migrate'){
        notify(state().launched?'See /omniroute help setup for available settings.':
          'Use /omniroute setup check or /omniroute setup migrate. Connect with /login omniroute for request controls and display settings.',true);
        return;
      }
      if(action==='migrate' && (!ctx.hasUI || ctx.mode!=='tui' || !ctx.isIdle() || running)){
        notify('Run /omniroute setup migrate in an idle interactive OMP session.',true);return;
      }
      const controller=action==='migrate'?new AbortController():undefined;
      if(controller)running=controller;
      let backup:string|undefined;
      try {
        const registry=ctx.modelRegistry,{refusal,name}=hostConfig(registry,profile.agentDir),initial={...state()};
        let bindingInvalid=false;
        const pinned=await readGateway(profile.agentDir).catch(()=>{bindingInvalid=true;return undefined;});
        const approved=pinned??normalizedRoot(initial.baseUrl);
        const ownership=initial.owns?.(ctx)??false;
        const inspected:ConfigInspection=refusal?{conflict:false,message:refusal}:configInspection(profile,approved,name,action==='migrate'?'migrate':'inspect');
        if(action==='check'){
          const warnings=runtimeNotices(ctx,approved,ownership,inspected.conflict);
          if(bindingInvalid)warnings.push('The omniroute profile gateway binding could not be read. Check the binding or use a separate OMP profile.');
          if(pinned && initial.baseUrl && pinned!==normalizedRoot(initial.baseUrl))warnings.push(`Profile binding: ${compareRoot(initial.baseUrl,pinned)}`);
          if(profile.broker && !initial.environment)warnings.push('This profile uses a shared authentication broker; use a separate local-auth profile for omniroute sign-in.');
          const lines=[inspected.message,`Credential source: ${credentialSource(registry,initial,inspected.conflict,ownership)}.`,...warnings];
          const attention=!!refusal||inspected.conflict||warnings.length>0;
          lines.push(attention?restart:initial.launched?'omniroute extension is active.':'After resolving any launch settings, connect using /login omniroute.');
          notify(lines.join('\n'),attention);return;
        }
        if(bindingInvalid)throw new SetupRefusal('The omniroute profile gateway binding could not be read. Check the binding or use a separate OMP profile.');
        const {file,root,provider}=inspected;
        if(!file || !root || !provider){notify(inspected.message,!!refusal||inspected.conflict);return;}
        const keys=generatedKeys(provider),rootUrl=normalizedRoot(provider.baseUrl);
        if(!rootUrl)throw new SetupRefusal('The configured gateway root is unsafe or missing the /v1 API suffix. No files were changed.');
        if(approved && approved!==rootUrl)throw new SetupRefusal(`${compareRoot(provider.baseUrl,approved)} Use the matching OMP profile or review the configuration manually. No files were changed.`);
        if(pinned && initial.baseUrl && pinned!==normalizedRoot(initial.baseUrl))throw new SetupRefusal('The active gateway does not match the profile binding. Use a clean launch or a separate OMP profile.');
        const fileName=file.location.name;
        const details=`Remove ${keys.join(', ')} from providers.omniroute in ${fileName}. Create a private ${fileName}.omniroute-*.bak backup. Keep model overrides, other providers, roles, settings and environment unchanged.`;
        const signal=controller!.signal;
        if(signal.aborted)return;
        let next:string;
        try{next=removeGeneratedFields(file,root,provider,keys);}
        catch(error){
          if(!(error instanceof SetupRefusal))throw error;
          notify(`${details}\n${error.message} ${manual} ${restart}`,true);return;
        }
        if(signal.aborted)return;
        if(process.platform==='win32' || process.getuid===undefined){
          // The public host APIs cannot verify private backup ACLs or preserve
          // an existing Windows file's DACL across a same-volume rename.
          notify(`${details}\nAutomatic migration cannot verify owner-only file permissions on this host. ${manual} ${restart}`,true);return;
        }
        if(!pinned){
          let expired=false;
          const input=await ctx.ui.input('Approve the gateway for this migration: enter the trusted API root including its proxy prefix',
            'https://gateway.example/v1',{secret:true,signal,timeout:60_000,onTimeout:()=>{expired=true;}});
          if(!input || expired || signal.aborted)return;
          if(normalizedRoot(input.trim(),true)!==rootUrl)throw new SetupRefusal('The entered gateway root does not match the configured origin and proxy prefix. No files were changed.');
        }
        let expired=false;
        const choice=await ctx.ui.select(`Migrate ${fileName} discovery to the omniroute extension?\n${details}`,['No — leave files unchanged','Migrate'],
          {signal,initialIndex:0,timeout:60_000,onTimeout:()=>{expired=true;},approval:true});
        if(choice!=='Migrate' || expired || signal.aborted)return;
        const saved=await readGateway(profile.agentDir),current=state(),active=hostConfig(registry,profile.agentDir);
        if(signal.aborted || !ctx.isIdle() || ctx.modelRegistry!==registry || active.refusal || active.name!==name || saved!==pinned ||
          current.baseUrl!==initial.baseUrl || current.environment!==initial.environment || current.launched!==initial.launched ||
          (current.owns?.(ctx)??false)!==ownership)throw new SetupRefusal('The OMP session or profile changed. Nothing was replaced by setup; run the check again.');
        backup=replaceSetupFile(profile.agentDir,name,file,next);
        const final=locateSetupFile(profile.agentDir,name);
        if(!final || final.path!==file.location.path)throw new Error();
        const result=readSetupFile(final);
        if(result.text!==next || !mapping(parseSetupFile(final.name,result.text)))throw new Error();
        notify(`Migrated ${fileName}. ${restart} To undo, quit OMP and restore ${fileName} from the private ${backup} backup in this profile.`);
      }catch(error){
        if(backup)notify(`Could not verify the final model configuration. Quit OMP, review it, and use the private ${backup} backup to recover if needed.`,true);
        else notify(error instanceof SetupRefusal?error.message:'Could not safely complete setup. Check the gateway binding, model configuration and profile permissions. No environment settings were changed.',true);
      }finally {if(running===controller)running=undefined;}
    },
  });
}
