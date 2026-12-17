import type {ExtensionAPI,ExtensionCommandContext,ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import type {Activity} from './activity.ts';
import type {Config} from './catalog.ts';
import type {Registration} from './registration.ts';
import {completeOmniRouteArguments,type ComposerSnapshot} from './composer.ts';

export interface CenterItem {group:string;name:string;label:string;detail:string;scope:string;args?:string}
function choices(config:Config){
  const items:CenterItem[]=[];
  const add=(group:string,id:string,label:string,detail:string,scope='Local',args?:string)=>items.push({group,name:`omniroute-${id}`,label,detail,scope,args});
  add('overview','usage','Usage and quotas','Allowances, upstream windows, spend and reset times',config.liveQuotaRefresh?'May bill':'Read');
  add('overview','budget','Budget','Session and daily spend against your thresholds');
  add('overview','requests','Requests','Inspect recent routes, costs, retries and time to first token');
  add('overview','timeline','Event timeline','Credential changes, fallback and recovery');
  add('overview','performance','Model performance','Compare observed latency, reliability and cache reads');
  add('overview','receipts','Operation receipts','Review results and preview verified local files');
  if(config.sessionRecovery)add('overview','recovery','Session recovery','Inspect saved charges and operation references without polling');
  add('overview','reconcile','Reconcile costs','Compare this session with gateway records','Read');
  add('overview','doctor','Diagnostics','Check credentials, tools, roles and gateway permissions',config.liveQuotaRefresh?'May bill':'Read');
  add('models','model','Model browser','Compare models, select thinking effort and tier, or set context policy');
  add('models','tokens','Context preflight','Current occupancy, compaction and estimated input price','Local','local');
  add('models','roles','Model roles','Inspect role assignments and review edits');
  add('models','subagents','Subagent policy','View allowed models and selection policy');
  add('models','cache','Cache and compression','Inspect recent cache reads and token savings');
  add('models','refresh','Refresh catalog','Read the gateway’s current model roster','Read');
  if(config.remoteCompaction)add('models','compact','Remote compaction','Review disclosure of current history to one verified Responses model','Review');
  if(config.memorySetup)add('memory','memory','Memory setup','Check a native Mnemopi embedding route and prepare a reviewed launch','Review');
  if(config.retrieval){
    add('memory','semantic-index','Index documents','Choose a private collection for this session','Review');
    add('memory','semantic-search','Search documents','Embed a query and rank the selected collection','Review');
    add('memory','semantic-reindex','Reindex documents','Review and replace the current vectors','Review');
    add('memory','semantic-forget','Forget documents','Release this session’s private collection');
  }
  if(config.imageEdit)add('create','image-edit','Image edit','Open a form for references, mask and output options','Review','form');
  if(config.video)add('create','video','Video generation','Generate a file or queue a Fal job','Review','form');
  if(config.media){
    add('create','voices','Speech voices','Select a voice or manage defaults and favourites','Read');
    add('create','ocr','Document OCR','Extract text into a new local file','Review');
    add('create','upscale','Upscale','Check available image enhancement options','Review');
    add('create','music','Music','Choose a route and create a new local recording','Review');
    add('create','sound','Sound effects','Generate and save one effect','Review');
    add('create','translate','Audio translation','Translate a local recording to English','Review');
  }
  if(config.backgroundJobs){
    add('jobs','monitors','Active monitors','Check local watches and their delivery mode');
    add('jobs','monitors','Stop watching','Stop a local monitor without cancelling remote work','Session','stop');
  }
  if(config.jobs)add('jobs','jobs','Persistent Responses','Review local receipts and remote lifecycle commands');
  if(config.batches)add('jobs','batches','Batch jobs','Inspect locally recorded submissions');
  if(config.remoteAgents && config.jobs)add('jobs','jobs','Remote agent','Start an approved assignment in Agent Hub','Review','agent');
  for(const mode of ['compact','standard','expanded','off'])add('display','widget',`Widget · ${mode}`,mode==='off'?'Hide the composer widget':'Show above the editor for this session','Session',mode);
  return items;
}

/** Keep the live host receiver; never look up a user- or third-party handler by name. */
export function commandSurface(pi:ExtensionAPI,snapshot?:()=>ComposerSnapshot|undefined){
  const handlers=new Map<string,Parameters<ExtensionAPI['registerCommand']>[1]['handler']>();
  const register:ExtensionAPI['registerCommand']=(name,command)=>{
    handlers.set(name,command.handler);
    if(!snapshot)return pi.registerCommand(name,command);
    pi.registerCommand(name,{...command,getArgumentCompletions(prefix){
      return completeOmniRouteArguments(name,prefix,snapshot())??command.getArgumentCompletions?.(prefix)??null;
    }});
  };
  return {pi:new Proxy(pi,{get(target,key){
    if(key==='registerCommand')return register;
    const member=Reflect.get(target,key,target);return typeof member==='function'?member.bind(target):member;
  }}),async invoke(name:string,args:string,ctx:ExtensionContext){
    const handler=handlers.get(name);
    if(!handler)return ctx.ui.notify('This action is unavailable in the current profile.','warning');
    // Center entries use only the base ExtensionContext surface, including when invoked by a composer key.
    await handler(args,ctx as ExtensionCommandContext);
  }};
}

export function registerControlCenter(pi:ExtensionAPI,provider:Registration,activity:Activity,
  invoke:(name:string,args:string,ctx:ExtensionContext)=>Promise<void>,waiting?:ExtensionContext){
  let showing=false,detach:(()=>void)|undefined;
  async function open(ctx:ExtensionContext){
    if(showing)return;
    if(ctx.mode!=='tui' || !ctx.hasUI || ctx.agent?.kind!=='main' || !ctx.isIdle()){
      ctx.ui.notify('Open /omniroute in the idle main terminal. For a text report, use /omniroute-status.','info');return;
    }
    const {inspection,state}=provider,signal=inspection.diagnosticSignal;
    const current=()=>signal && !signal.aborted && provider.state===state && provider.inspection===inspection && provider.ownsSource(ctx) && ctx.isIdle();
    if(!current())return;
    const items=choices(state.config),{mode}=activity.overview(inspection);
    const status=[`${state.catalog.models.length} models`,state.lastError?'Refresh failed':state.lastGood?'Cached':'Catalog',mode].filter(Boolean).join(' · ');
    let selected:CenterItem|undefined;
    showing=true;
    try{
      if(ctx.ui.custom && process.versions.bun){
        selected=await ctx.ui.custom<CenterItem|undefined>(async(ui,_theme,_keys,done)=>{
          const {centerPanel}=await import('./native-ui.ts');
          if(!current()){done(undefined);return;}
          return centerPanel(items,status,()=>ui.size(),done);
        },{signal,overlay:true});
      }else{
        const label=await ctx.ui.select('omniroute',items.map(item=>item.label),{signal});
        selected=items.find(item=>item.label===label);
      }
    }finally{showing=false;}
    if(selected && items.includes(selected) && current())await invoke(selected.name,selected.args??'',ctx);
  }
  pi.registerCommand('omniroute',{description:'Open the omniroute control center (Ctrl+Alt+O when free)',handler:(_args,ctx)=>open(ctx)});
  if(!pi.getShortcutConflict)return;
  function attach(ctx:ExtensionContext){
    detach?.();detach=undefined;
    if(ctx.mode!=='tui' || ctx.agent?.kind!=='main' || !ctx.ui.composer?.addKeyHandler || pi.getShortcutConflict('ctrl+alt+o'))return;
    detach=ctx.ui.composer.addKeyHandler(event=>{
      if(event.kind==='release' || !['ctrl+alt+o','alt+ctrl+o'].includes(event.id) || !ctx.isIdle() || !provider.ownsSource(ctx))return false;
      void open(ctx).catch(()=>ctx.ui.notify('Cannot open the control center. Use /omniroute-status.','warning'));return true;
    });
  }
  pi.on('session_start',(_event,ctx)=>attach(ctx));
  pi.on('session_switch',(_event,ctx)=>attach(ctx));
  pi.on('session_branch',(_event,ctx)=>attach(ctx));
  pi.on('session_shutdown',()=>{detach?.();detach=undefined;});
  if(waiting)attach(waiting);
}
