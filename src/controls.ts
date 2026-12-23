import type {ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import {PROVIDER,type Config} from './catalog.ts';
import type {ActionHost} from './command-router.ts';
import {compressionEngines,parseCompressionSetting,type CompressionRequest,type CompressionSetting} from './compression.ts';
import type {Show} from './lifecycle.ts';
import {branchRevision} from './recovery.ts';
import type {Registration} from './registration.ts';
import {updateUsageWidget} from './request-tools.ts';

const controls={
  sticky:{fields:['stickySessions'],label:'Sticky routing',hint:'Request routing affinity using tagged host-generated IDs. This does not mask caller-provided keys, ensure anonymity or guarantee affinity.'},
  'cache-bypass':{fields:['bypassCache'],label:'Cache bypass',hint:'Request bypassing the gateway response cache.'},
  'memory-bypass':{fields:['bypassMemory'],label:'Memory bypass',hint:'Request bypassing gateway memory.'},
  'no-log':{fields:['noLog'],label:'No-log',hint:'Request no gateway logging; also suppresses extension receipts, not local inspection or the OMP transcript.'},
  private:{fields:['noLog','bypassMemory','bypassCache'],label:'Private',hint:'Enable no-log and both bypass requests together. This does not mask routing IDs. To turn one off, choose it individually; typed private off clears all three.'},
  inspect:{fields:['inspectRequests'],label:'Local inspection',hint:'Retain sanitized local request metadata. This is independent of gateway logging and the OMP transcript.'},
  alerts:{fields:['catalogAlerts'],label:'Catalog alerts',hint:'Show catalog change notifications in OMP.'},
  'background-priority':{fields:['backgroundPriority'],label:'Background priority',hint:'Send x-omniroute-priority: background on subagent and auxiliary chat requests.'},
} as const;
type Toggle=keyof typeof controls;
type Control=Toggle|'compression';
const compression={label:'Compression',hint:'Inherit sends no override; Default requests the gateway default; Off requests no compression; Safe requests non-lossy compression; Allow lossy permits the gateway’s lossy plan; an engine requests that specific engine.'};
const toggles=Object.keys(controls) as Toggle[];
const choices=[...toggles,'compression'] as const;
const values={on:'On',off:'Off',inherit:'Inherit',default:'Default',safe:'Safe','allow-lossy':'Allow lossy'} as const;
const compressionChoices=['inherit','default','off','safe','allow-lossy'] as const;
type ToggleValue='on'|'off';
type Change={control:Toggle;value:ToggleValue}|{control:'compression';value:CompressionSetting};
const completions=[...toggles.flatMap(name=>[`${name} on`,`${name} off`]),...compressionChoices.map(value=>`compression ${value}`),
  ...compressionEngines.map(id=>`compression engine:${id}`),'json'];
const usage='Usage: /omniroute setup controls [json] or [sticky|cache-bypass|memory-bypass|no-log|private|inspect|alerts|background-priority] [on|off] or compression [inherit|default|off|safe|allow-lossy|engine:<id>]';
const gatewayCaveat='Headers request gateway behavior, not guaranteed enforcement.';
const reportScope=`Applies to subsequent chats sharing this OMP registry. /reload and /refresh do not restore launch defaults. Change a control explicitly or quit and relaunch from a clean trusted shell. Verify with /omniroute setup controls json. ${gatewayCaveat}`;
const needsOwner='Request controls require a live authenticated OmniRoute provider. Use /omniroute setup controls json for a text report.';
const cancel='Cancel',chooseEngine='Choose engine…';
function active(config:Config,control:Control):CompressionSetting|ToggleValue|'mixed' {
  if(control==='compression')return config.compression??'inherit';
  const {fields}=controls[control],first=Boolean(config[fields[0]]);
  return fields.every(field=>Boolean(config[field])===first)?first?'on':'off':'mixed';
}

function changed(config:Config,{control,value}:Change):Config|undefined {
  if(active(config,control)===value)return;
  const next={...config};
  if(control==='compression'){
    if(value==='inherit')delete next.compression;
    else next.compression=value;
  }else for(const field of controls[control].fields)next[field]=value==='on';
  return next;
}

function valueLabel(value:CompressionSetting|ToggleValue|'mixed'):string {
  if(value==='mixed')return 'Mixed';
  return Object.hasOwn(values,value)?values[value as keyof typeof values]:value;
}

function describe(config:Config,control:Control){
  const {label,hint}=control==='compression'?compression:controls[control];
  return {label:`${label} · ${valueLabel(active(config,control))}`,description:hint};
}

async function choose(ctx:ExtensionContext,config:Config,signal:AbortSignal,current:()=>boolean):Promise<Change|undefined>{
  const rows=choices.map(control=>({control,...describe(config,control)}));
  const selected=await ctx.ui.select('OmniRoute request controls · this OMP registry',
    [{label:cancel},...rows.map(({label,description})=>({label,description}))],{signal});
  if(!current())return;
  const row=rows.find(({label})=>label===selected);
  if(!row)return;
  const {control,label}=row,title=`${label} · choose a value`;
  if(control==='compression'){
    const answer=await ctx.ui.select(title,[cancel,...compressionChoices.map(value=>values[value]),chooseEngine],{signal});
    if(!current())return;
    if(answer===chooseEngine){
      const wanted=await ctx.ui.select('Compression · choose an engine',[cancel,...compressionEngines],{signal});
      if(!current())return;
      const engine=compressionEngines.find(id=>id===wanted);
      if(engine!==undefined)return {control,value:`engine:${engine}`};
    }else{
      const value=compressionChoices.find(choice=>values[choice]===answer);
      if(value!==undefined)return {control,value};
    }
    return;
  }
  const allowed:readonly ToggleValue[]=control==='private'?['on']:['on','off'];
  const answer=await ctx.ui.select(title,[cancel,...allowed.map(value=>values[value])],{signal});
  if(!current())return;
  const value=allowed.find(choice=>values[choice]===answer);
  if(value!==undefined)return {control,value};
}

function requiresLossyConsent(value:CompressionSetting):value is Extract<CompressionRequest,'allow-lossy'|`engine:${string}`> {
  return value==='allow-lossy'||value.startsWith('engine:');
}

function reviewText(config:Config,{control,value}:Change):string {
  const {label,description}=describe(config,control),inspect=control==='inspect'?value==='on':config.inspectRequests;
  return `${label} → ${valueLabel(value)}. ${description}\n${reportScope}\n`+
    `Local request inspection will be ${inspect?'on':'off'}. OMP transcripts are unaffected.`+
    (control!=='alerts'?' Applying this change refreshes the catalog.':'')+
    (control==='compression'&&requiresLossyConsent(value)?'\nTool results and conversation history may be altered.':'');
}

export function registerControls(add:ActionHost['add'],provider:Registration,
  lifecycle:{commandLive(ctx:ExtensionContext):()=>boolean;refresh(ctx:ExtensionContext):Promise<boolean>},show:Show){
  let controlsCommand=0,selecting=false;
  function confirmedOwner(ctx:ExtensionContext){
    // Check published host availability, never resolve a secret to change or view a flag.
    return provider.inspection.diagnosticSignal?.aborted===false && provider.ownsSource(ctx) &&
      ctx.modelRegistry.hasConcreteAuth?.(PROVIDER)===true;
  }
  const report=(ctx:ExtensionContext,owner:Registration['state'],refreshed=true)=>{
    const {stickySessions,bypassCache,bypassMemory,noLog,inspectRequests,catalogAlerts}=owner.config;
    const backgroundPriority=owner.config.backgroundPriority===true;
    const codexWebsockets=owner.config.codexWebsockets===true;
    const managementApi=owner.config.managementApi===true;
    const interceptionReady=confirmedOwner(ctx) && provider.readiness(ctx);
    show(ctx,{private:noLog && bypassMemory && bypassCache,stickySessions,bypassCache,bypassMemory,noLog,inspectRequests,catalogAlerts,backgroundPriority,codexWebsockets,managementApi,interceptionReady,
      compression:owner.config.compression??'inherit',scope:reportScope,
      ...(!refreshed?{warning:'Catalog refresh was superseded. Use /omniroute status to check the current catalog.'}:
        owner.lastError?{warning:'Discovery failed; retaining the cached catalog. Check interception readiness for the selected model.'}:
        !interceptionReady?{warning:'Chat interception is not ready for this selection. Check the model and refresh while idle.'}:{}),
    });
  };
  async function apply(ctx:ExtensionContext,owner:Registration['state'],change:Change,attached?:()=>boolean){
    if(provider.state!==owner || !confirmedOwner(ctx))return show(ctx,needsOwner,'warning');
    const live=attached??lifecycle.commandLive(ctx);
    const {modelRegistry:registry,sessionManager}=ctx,auth=registry.authStorage,credentials=auth?.credentials;
    const generation=credentials?.generation,branch=branchRevision(ctx);
    const next=changed(owner.config,change),transport=change.control!=='alerts';
    if(next){
      // Publish a single snapshot and revision, including all three private flags.
      // In-flight requests keep the settings they started with.
      owner.config=next;
      if(transport){
        owner.controlRevision++;
        controlsCommand++;
      }
      updateUsageWidget(provider,ctx);
    }
    let refreshed=true;
    if(transport){
      const command=controlsCommand,revision=owner.controlRevision;
      refreshed=await lifecycle.refresh(ctx);
      // A peer can supersede discovery without retiring this command's UI.
      if(!live() || provider.state!==owner || registry!==ctx.modelRegistry || auth!==registry.authStorage || credentials!==auth?.credentials ||
        generation!==credentials?.generation || sessionManager!==ctx.sessionManager || branch!==branchRevision(ctx) ||
        !confirmedOwner(ctx) || command!==controlsCommand || attached && owner.config!==next)return;
      refreshed&&=revision===owner.controlRevision;
    }
    report(ctx,owner,refreshed);
  }
  async function interactive(ctx:ExtensionContext,explicit?:{control:'compression';value:CompressionRequest}):Promise<void>{
    if(explicit && provider.state.config.compression===explicit.value){
      if(!confirmedOwner(ctx))return show(ctx,needsOwner,'warning');
      return report(ctx,provider.state);
    }
    if(selecting)return;
    if(explicit && (ctx.mode!=='tui'||!ctx.hasUI||typeof ctx.ui.confirm!=='function'))
      return show(ctx,'Changing to a lossy compression option requires confirmation in the main terminal. To configure it without a prompt, set OMNIROUTE_COMPRESSION in your trusted launch environment.','warning');
    if(ctx.agent?.kind!=='main')return show(ctx,'Open request controls in the main terminal. Use /omniroute setup controls json for a text report.','warning');
    if(!ctx.isIdle() || ctx.hasPendingMessages?.())return show(ctx,'Change request controls when the current turn is idle.','warning');
    const {modelRegistry,sessionManager,agent}=ctx,{inspection,state:owner}=provider;
    const {config,controlRevision}=owner,lifetime=inspection.diagnosticSignal,binding=inspection.binding;
    const id=sessionManager.getSessionId(),leaf=sessionManager.getLeafId?.(),branch=branchRevision(ctx);
    const generation=modelRegistry.authStorage?.credentials?.generation,live=lifecycle.commandLive(ctx),source=provider.sourceWitness?.(ctx);
    // Check only host credential availability, never resolve a key or refresh OAuth to open this dialog.
    const attached=()=>live() && ctx.mode==='tui' && ctx.hasUI && ctx.agent?.kind==='main' && ctx.agent.id===agent.id &&
      sessionManager===ctx.sessionManager && id===sessionManager.getSessionId() && leaf===sessionManager.getLeafId?.() && branch===branchRevision(ctx) &&
      !!binding && provider.inspection===inspection && inspection.binding===binding && provider.state===owner &&
      ctx.modelRegistry===modelRegistry && generation===modelRegistry.authStorage?.credentials?.generation &&
      source===provider.sourceWitness?.(ctx) && confirmedOwner(ctx) && ctx.isIdle() && !ctx.hasPendingMessages?.();
    if(!lifetime || !attached())return show(ctx,needsOwner,'warning');
    const signal=AbortSignal.any([lifetime,AbortSignal.timeout(60000)]);
    const current=()=>!signal.aborted && attached() && owner.controlRevision===controlRevision && owner.config===config;
    let selected:Change|undefined;
    selecting=true;
    try{
      const change=explicit??await choose(ctx,config,signal,current);
      if(!change || !current() || active(config,change.control)===change.value)return;
      if(await ctx.ui.confirm('Apply this request control change?',reviewText(config,change),{signal,initialIndex:1})===true)selected=change;
    }finally{selecting=false;}
    if(selected && current())await apply(ctx,owner,selected,attached);
  }

  add('setup controls',{description:'Choose, report (json) or change request controls and privacy settings',
    getArgumentCompletions:prefix=>{
      const matches=completions.filter(value=>value.startsWith(prefix.trimStart())).map(value=>({value,label:value}));
      return matches.length?matches:null;
    },handler:async(args,ctx)=>{
      const owner=provider.state,parts=args.trim().split(/\s+/).filter(Boolean);
      if(!parts.length){
        if(ctx.mode==='tui' && ctx.hasUI && typeof ctx.ui.select==='function' && typeof ctx.ui.confirm==='function')await interactive(ctx);
        else report(ctx,owner);
        return;
      }
      const [control,value]=parts;
      if(parts.length===1 && control==='json')return report(ctx,owner);
      if(parts.length!==2)return show(ctx,usage,'warning');
      let change:Change;
      if(control==='compression'){
        const setting=parseCompressionSetting(value);
        if(setting===undefined)return show(ctx,usage,'warning');
        if(requiresLossyConsent(setting))return interactive(ctx,{control,value:setting});
        change={control,value:setting};
      }else{
        if(!Object.hasOwn(controls,control) || (value!=='on' && value!=='off'))return show(ctx,usage,'warning');
        change={control:control as Toggle,value};
      }
      if(ctx.agent?.kind==='sub')return show(ctx,needsOwner,'warning');
      if(!ctx.isIdle() || ctx.hasPendingMessages?.())return show(ctx,'Change request controls when the current turn is idle.','warning');
      await apply(ctx,owner,change);
    }});
}
