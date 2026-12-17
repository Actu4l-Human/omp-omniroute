import type {ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import {PROVIDER,type Config} from './catalog.ts';
import type {ActionHost} from './command-router.ts';
import type {Show} from './lifecycle.ts';
import {branchRevision} from './recovery.ts';
import type {Registration} from './registration.ts';
import {updateUsageWidget} from './request-tools.ts';

const controls={
  sticky:{fields:['stickySessions'],label:'Sticky routing',hint:'Request routing affinity for this chat session.'},
  'cache-bypass':{fields:['bypassCache'],label:'Cache bypass',hint:'Request bypassing the gateway response cache.'},
  'memory-bypass':{fields:['bypassMemory'],label:'Memory bypass',hint:'Request bypassing gateway memory.'},
  'no-log':{fields:['noLog'],label:'No-log',hint:'Request no gateway logging; also suppresses extension receipts, not local inspection or the OMP transcript.'},
  private:{fields:['noLog','bypassMemory','bypassCache'],label:'Private',hint:'Enable no-log and both bypass requests together. To turn any off, choose it individually.'},
  inspect:{fields:['inspectRequests'],label:'Local inspection',hint:'Retain sanitized local request metadata. This is independent of gateway logging and the OMP transcript.'},
  alerts:{fields:['catalogAlerts'],label:'Catalog alerts',hint:'Show catalog change notifications in OMP.'},
} as const;
type Toggle=keyof typeof controls;
type Control=Toggle|'compression';
const compression={label:'Compression',hint:'Inherit sends no override; Default requests normal gateway compression; Off requests no compression.'};
const toggles=Object.keys(controls) as Toggle[];
const choices=[...toggles,'compression'] as const;
const values={on:'On',off:'Off',inherit:'Inherit',default:'Default'} as const;
type Value=keyof typeof values;
type Change={control:Control;value:Value};
const completions=[...toggles.flatMap(name=>[`${name} on`,`${name} off`]),'compression off','compression default','compression inherit','json'];
const usage='Usage: /omniroute setup controls [json] or [sticky|cache-bypass|memory-bypass|no-log|private|inspect|alerts] [on|off] or compression [inherit|default|off]';
const gatewayCaveat='Headers request gateway behavior, not guaranteed enforcement.';
const reportScope=`Chat requests sharing this OMP registry only; reload restores environment defaults. ${gatewayCaveat}`;
const cancel='Cancel';

function active(config:Config,control:Control):Value|'mixed' {
  if(control==='compression')return config.compression??'inherit';
  const {fields}=controls[control],first=config[fields[0]];
  return fields.every(field=>config[field]===first)?first?'on':'off':'mixed';
}

function changed(config:Config,{control,value}:Change):Config|undefined {
  if(active(config,control)===value)return;
  const next={...config};
  if(control==='compression')next.compression=value==='off'||value==='default'?value:undefined;
  else for(const field of controls[control].fields)next[field]=value==='on';
  return next;
}

async function choose(ctx:ExtensionContext,config:Config,signal:AbortSignal,current:()=>boolean){
  const rows=choices.map(control=>{
    const info=control==='compression'?compression:controls[control],status=active(config,control);
    return {control,info,status,label:`${info.label} · ${status==='mixed'?'Mixed':values[status]}`,description:info.hint};
  });
  const selected=await ctx.ui.select('OmniRoute request controls · this OMP registry',
    [{label:cancel},...rows.map(({label,description})=>({label,description}))],{signal});
  if(!current())return;
  const row=rows.find(({label})=>label===selected);
  if(!row)return;
  const {control,info,status}=row;
  const allowed:Value[]=control==='compression'?['inherit','default','off']:control==='private'?['on']:['on','off'];
  const answer=await ctx.ui.select(`${row.label} · choose a value`,[cancel,...allowed.map(value=>values[value])],{signal});
  if(!current())return;
  const value=allowed.find(choice=>values[choice]===answer);
  if(!value || value===status)return;
  const inspect=control==='inspect'?value==='on':config.inspectRequests;
  const details=`${row.label} → ${values[value]}. Applies across this OMP registry until reload. ${info.hint}\n`+
    `${gatewayCaveat} Local request inspection will be ${inspect?'on':'off'}. OMP transcripts are unaffected.`+
    (control!=='alerts'?' Applying this change refreshes the catalog.':'');
  if(await ctx.ui.confirm('Apply this request control change?',details,{signal,initialIndex:1})===true)return {control,value};
}

export function registerControls(add:ActionHost['add'],provider:Registration,
  lifecycle:{commandLive(ctx:ExtensionContext):()=>boolean;refresh(ctx:ExtensionContext):Promise<boolean>},show:Show){
  let controlsCommand=0,selecting=false;
  const report=(ctx:ExtensionContext,owner:Registration['state'],refreshed=true)=>{
    const {stickySessions,bypassCache,bypassMemory,noLog,inspectRequests,catalogAlerts}=owner.config;
    const interceptionReady=provider.readiness(ctx);
    show(ctx,{private:noLog && bypassMemory && bypassCache,stickySessions,bypassCache,bypassMemory,noLog,inspectRequests,catalogAlerts,interceptionReady,
      compression:owner.config.compression??'inherit',scope:reportScope,
      ...(!refreshed?{warning:'Catalog refresh was superseded. Use /omniroute status to check the current catalog.'}:
        owner.lastError?{warning:'Discovery failed; retaining the cached catalog. Check interception readiness for the selected model.'}:
        !interceptionReady?{warning:'Chat interception is not ready for this selection. Check the model and refresh while idle.'}:{}),
    });
  };
  async function apply(ctx:ExtensionContext,owner:Registration['state'],change:Change,attached?:()=>boolean){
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
      const live=attached??lifecycle.commandLive(ctx),command=controlsCommand,revision=owner.controlRevision;
      refreshed=await lifecycle.refresh(ctx);
      // A peer can supersede discovery without retiring this command's UI.
      if(!live() || command!==controlsCommand || attached && owner.config!==next)return;
      refreshed&&=revision===owner.controlRevision;
    }
    report(ctx,owner,refreshed);
  }
  async function interactive(ctx:ExtensionContext){
    if(selecting)return;
    if(ctx.agent?.kind!=='main')return show(ctx,'Open request controls in the main terminal. Use /omniroute setup controls json for a text report.','warning');
    if(!ctx.isIdle() || ctx.hasPendingMessages?.())return show(ctx,'Change request controls when the current turn is idle.','warning');
    const {modelRegistry,sessionManager,agent}=ctx,{inspection,state:owner}=provider;
    const {config,controlRevision}=owner,lifetime=inspection.diagnosticSignal,binding=inspection.binding;
    const id=sessionManager.getSessionId(),leaf=sessionManager.getLeafId?.(),branch=branchRevision(ctx);
    const generation=modelRegistry.authStorage?.credentials?.generation,live=lifecycle.commandLive(ctx);
    // Check only host credential availability, never resolve a key or refresh OAuth to open this dialog.
    const attached=()=>live() && ctx.mode==='tui' && ctx.hasUI && ctx.agent?.kind==='main' && ctx.agent.id===agent.id &&
      sessionManager===ctx.sessionManager && id===sessionManager.getSessionId() && leaf===sessionManager.getLeafId?.() && branch===branchRevision(ctx) &&
      !!binding && provider.inspection===inspection && inspection.binding===binding && provider.state===owner &&
      ctx.modelRegistry===modelRegistry && generation===modelRegistry.authStorage?.credentials?.generation &&
      provider.ownsSource(ctx) && modelRegistry.hasConcreteAuth?.(PROVIDER)===true && ctx.isIdle() && !ctx.hasPendingMessages?.();
    if(!lifetime || !attached())return show(ctx,'Request controls require a live authenticated OmniRoute provider. Use /omniroute setup controls json for a text report.','warning');
    const signal=AbortSignal.any([lifetime,AbortSignal.timeout(60000)]);
    const current=()=>!signal.aborted && attached() && owner.controlRevision===controlRevision && owner.config===config;
    let selected:Change|undefined;
    selecting=true;
    try{selected=await choose(ctx,config,signal,current);}
    finally{selecting=false;}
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
      if(parts.length!==2 || !(control==='compression'?['inherit','off','default'].includes(value):Object.hasOwn(controls,control) && ['on','off'].includes(value)))
        return show(ctx,usage,'warning');
      if(!ctx.isIdle())return show(ctx,'Change request controls when the current turn is idle.','warning');
      await apply(ctx,owner,{control:control as Control,value:value as Value});
    }});
}
