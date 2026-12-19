import type {ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import type {Activity} from './activity.ts';
import {actionEffect,type ActionEffect} from './action-effects.ts';
import type {Registration} from './registration.ts';
import type {ActionPath,CommandRouter} from './command-router.ts';
import type {ComposerSnapshot} from './composer.ts';
import {branchRevision} from './recovery.ts';

interface GatewayItem {group:string;name:ActionPath;label:string;detail:string;scope:Exclude<ActionEffect,'Native'>;args?:string}
interface NativeItem {group:string;label:string;detail:string;scope:'Native';destination:string}
export type CenterItem=GatewayItem|NativeItem;
export type CenterResult=CenterItem|'search'|{draft:GatewayItem}|undefined;
export interface LocalAttention {
  setupConflict?:boolean;catalogChanged?:boolean;roleNeedsReview?:boolean;uncertainWork?:boolean;budgetNeedsReview?:boolean;
}
export function invocation(item:CenterItem){return item.scope==='Native'?item.destination:`/omniroute ${item.name}${item.args?' '+item.args:''}`;}

function choices(menu:CommandRouter,provider:Registration,attention:LocalAttention={}){
  const {config}=provider.state;
  const items:CenterItem[]=[];
  function add(group:string,name:ActionPath,label:string,detail:string,args=''){
    if(!menu.actions.has(name))return;
    const effect=actionEffect(name,config.liveQuotaRefresh,args);
    items.push({group,name,label,detail,scope:effect && effect!=='Native'?effect:'Local',args});
  }
  const pinned='Needs attention';
  if(attention.setupConflict || provider.state.settingsUnreadable) {
    add(pinned,'setup','Check setup conflict','Review the active gateway binding and provider configuration','check');
  }
  if(attention.catalogChanged)add(pinned,'status changes','Review catalog changes','Compare the latest accepted discoveries for this credential');
  if(attention.roleNeedsReview)add(pinned,'route roles','Review model roles','Inspect the current configured choices; no settings are changed','validate');
  if(attention.budgetNeedsReview ?? (config.sessionBudgetUsd || config.dailyBudgetUsd)){
    add(pinned,'usage guard','Check budget evidence','Review observed spend, freshness and missing evidence for this session');
  }
  if(attention.uncertainWork)add(pinned,config.sessionRecovery?'requests recovery':'requests receipts','Check uncertain work','Review the recorded outcome before submitting anything again');
  add('overview','usage','Usage and quotas','Allowances, upstream windows, spend and reset times');
  add('overview','usage spend','Spend','Billed costs, list prices and daily trends');
  add('overview','usage sessions','Gateway sessions','Inspect recent activity by key or session');
  add('overview','usage guard','Budget','Session and daily spend against your thresholds');
  add('overview','usage pools','Quota pools','Review a provider quota lookup that may trigger inference');
  add('overview','usage','Reset times','Inspect reported windows, limits and upcoming resets','resets');
  if(config.usageHistory)add('overview','usage','Quota history','Compare locally recorded quota observations','history');
  add('overview','usage reconcile','Reconcile costs','Compare this session with gateway records');
  add('overview','doctor','Diagnostics','Check credentials, tools, roles and gateway permissions');
  add('models','model','Model browser','Compare models, select thinking effort and tier, or set context policy');
  add('models','model query','Gateway shortlist','Read the first matching gateway rows without changing the catalog');
  add('models','context local','Context preflight','Current occupancy, compaction and estimated input price');
  add('models','context count','Count tokens','Use the OMP tokenizer on text you supply, without uploading it');
  add('models','route roles','Validate model roles','Inspect role assignments without changing settings','validate');
  add('models','route roles','Preview a model preset','Preview the effect of switching or clearing a preset without applying it','preview');
  add('models','route roles','Compare model roles','Review alternatives without editing any assignments','compare');
  add('models','route subagents','Subagent policy','View allowed models and selection policy');
  add('models','route combos','Combos','Review routing strategies and candidate models');
  add('models','route','Routing','Find recent gateway events matching this session');
  add('models','status refresh','Refresh catalog','Read the gateway’s current model roster');
  add('models','status changes','Catalog changes','Compare accepted discoveries and changed capabilities');
  add('models','route lease','Exclusive lease','Check the active reservation without renewing it','status');
  add('models','context compact','Remote compaction','Review disclosure of current history to one verified Responses model');
  add('activity','requests','Requests','Inspect recent routes, costs, retries and time to first token');
  add('activity','requests latest','Latest request','See the last inspected request in this conversation');
  add('activity','requests cache','Cache and compression','Inspect recent cache reads and token savings');
  add('activity','requests timeline','Event timeline','Credential changes, fallback and recovery');
  add('activity','requests performance','Model performance','Compare observed latency, reliability and cache reads');
  add('activity','requests receipts','Operation receipts','Review results and preview verified local files');
  add('activity','requests recovery','Session recovery','Inspect saved charges and operation references without polling');
  add('memory','memory check','Verify native memory setup','Inspect the current memory setup without searching or writing');
  add('memory','memory setup','Memory setup','Check a native Mnemopi embedding route and prepare a reviewed launch');
  add('memory','memory index','Index documents','Choose a private collection for this session');
  add('memory','memory search','Find text in this collection','Literal search in previously approved documents · no inference','local');
  add('memory','memory search','Semantic document search','Review one embedding query to rank the selected collection');
  add('memory','memory reindex','Reindex documents','Review and replace the current vectors');
  add('memory','memory forget','Forget documents','Release this session’s private collection');
  add('create','media edit','Image edit','Open a form for references, mask and output options','form');
  add('create','media video','Video generation','Generate a file or queue a Fal job','form');
  add('create','media voices','Speech voices','Browse without synthesis, insert a voice ID or review preferences');
  add('create','media ocr','Document OCR','Extract text into a new local file');
  add('create','media upscale','Upscale','Check available image enhancement options');
  add('create','media music','Music','Choose a route and create a new local recording');
  add('create','media sound','Sound effects','Generate and save one effect');
  add('create','media translate','Audio translation','Translate a local recording to English');
  add('online','online search','Search activity','Review local statistics for native and one-shot searches');
  add('online','online fetch','Fetch a page','Review fetching one public URL through the gateway');
  add('online','online map','Map a site','Review a public site map without following returned links');
  add('online','online classify','Classify text','Review labels and text to send for classification');
  add('online','online segment','Segment text','Review text to send for token counting or chunking');
  add('online','online moderate','Moderate text','Review text to send for category checks');
  add('jobs','jobs monitors','Active monitors','Check local watches and their delivery mode');
  add('jobs','jobs monitors','Stop watching','Stop a local monitor without cancelling remote work','stop');
  add('jobs','jobs','Persistent Responses',config.remoteAgents?'Receipts, remote job actions and Agent Hub':'Receipts and reviewed background Responses jobs');
  add('jobs','jobs','Quota recoveries','Inspect local receipts for standalone recovery requests','recoveries');
  add('jobs','jobs batches','Batch jobs','Review local receipts, submit work or save batch files');
  add('setup','setup','Connection','Check for a competing gateway configuration');
  add('setup','status','Provider status','Inspect discovery, model and last diagnostic results');
  add('setup','setup controls','Request controls','Review changes to cache, inspection and privacy settings');
  add('setup','setup icon','Provider icon','Review the omniroute mark for this Tern profile','set');
  add('setup','setup profile','Gateway profiles','List the available gateway profiles');
  add('setup','setup widget','Composer widget','Choose the display layout or hide the widget for this session');
  items.push(
    {group:'Native OMP',label:'Choose a model',destination:'/model or /switch',detail:'Use /model to select a model, or /switch for this session only.',scope:'Native'},
    {group:'Native OMP',label:'Change OMP model roles',destination:'/model → Roles',detail:'Change assignments in native Roles. Changing the default may also switch the active model.',scope:'Native'},
    {group:'Native OMP',label:'Manage presets',destination:'/modelpreset',detail:'Use native presets to save or switch role assignments.',scope:'Native'},
    {group:'Native OMP',label:'Check native usage and jobs',destination:'/usage and /jobs',detail:'Use host usage reports and manage local jobs; stopping a local job does not cancel remote work.',scope:'Native'},
    {group:'Native OMP',label:'Open native memory',destination:'/memory and /settings → Memory',detail:'Use OMP for the active native memory bank. Temporary document search is separate.',scope:'Native'},
  );
  return items;
}

async function pickAction(ctx:ExtensionContext,items:CenterItem[],signal:AbortSignal,current:()=>boolean){
  if(typeof ctx.ui.searchSelect==='function'){
    const result=await ctx.ui.searchSelect('omniroute actions',{
      noun:'actions',placeholder:'Search by action or command',debounceMs:0,
      async search(query:string,_cursor:string|undefined,active:AbortSignal){
        if(active.aborted || !current())return {items:[]};
        const words=query.trim().toLowerCase().split(/\s+/);
        return {items:items.flatMap((item,index)=>{
          const description=`${invocation(item)} · ${item.scope}`;
          const match=`${item.label} ${item.detail} ${description}`.toLowerCase();
          const label=item.scope==='May bill'?`May bill · ${item.label}`:item.label;
          return words.every(word=>match.includes(word))?[{value:index,label,description}]:[];
        })};
      },
    },{signal});
    return typeof result==='number'&&Number.isInteger(result)?items[result]:undefined;
  }
  // OMP's ordinary select can be mirrored to a collaboration guest. Only
  // the native local search or custom overlay can show this scoped index.
  ctx.ui.notify('Local action picker unavailable. Use /omniroute help or /omniroute status.','info');
}

export function registerControlCenter(menu:CommandRouter,provider:Registration,activity:Pick<Activity,'overview'>,
  snapshot?:()=>ComposerSnapshot|undefined,waiting?:ExtensionContext,localAttention?:(ctx:ExtensionContext)=>LocalAttention){
  const {pi}=menu;
  let focused=true,showing:AbortController|undefined,detach:(()=>void)|undefined,undecorate:(()=>void)|undefined;
  async function open(ctx:ExtensionContext){
    if(showing)return;
    if(!focused || ctx.mode!=='tui' || !ctx.hasUI || ctx.agent?.kind!=='main' || !ctx.isIdle()){
      ctx.ui.notify('Open /omniroute in the idle main terminal. For a text report, use /omniroute status.','info');return;
    }
    const {inspection,state}=provider,lifetime=inspection.diagnosticSignal;
    if(!lifetime || lifetime.aborted || !provider.ownsSource(ctx)){
      ctx.ui.notify('Live gateway ownership is unavailable. Use /omniroute setup check or /omniroute status.','info');return;
    }
    const controller=new AbortController(),signal=AbortSignal.any([controller.signal,lifetime]);
    const {modelRegistry:registry,sessionManager,agent}=ctx,auth=registry.authStorage,credentials=auth?.credentials;
    const generation=credentials?.generation,revision=branchRevision(ctx),config=state.config,source=provider.sourceWitness?.(ctx);
    const current=()=>focused && !signal.aborted && provider.state===state && provider.inspection===inspection && config===state.config &&
      source===provider.sourceWitness?.(ctx) &&
      registry===ctx.modelRegistry && auth===registry.authStorage && credentials===auth?.credentials && generation===credentials?.generation &&
      sessionManager===ctx.sessionManager && revision===branchRevision(ctx) && agent.id===ctx.agent?.id && ctx.agent?.kind==='main' &&
      provider.ownsSource(ctx) && ctx.isIdle() && !ctx.hasPendingMessages?.();
    if(!current())return;
    const items=choices(menu,provider,localAttention?.(ctx)),{mode}=activity.overview(inspection);
    const status=mode?`Gateway work · ${mode}`:'Gateway work';
    const canDraft=()=>!!ctx.ui.supportsEditor && typeof ctx.ui.setEditorText==='function' &&
      typeof ctx.ui.getEditorText==='function' && ctx.ui.getEditorText()==='';
    let selected:CenterResult;
    showing=controller;
    try{
      if(ctx.ui.custom && process.versions.bun){
        selected=await ctx.ui.custom<CenterResult>(async(ui,_theme,_keys,done)=>{
          const {centerPanel}=await import('./native-ui.ts');
          if(!current()){done(undefined);return;}
          return centerPanel(items,status,()=>ui.size(),done,canDraft());
        },{signal,overlay:true});
      }else selected='search';
      // Open a native picker only after releasing the overlay's focus.
      if(selected==='search' && current())selected=await pickAction(ctx,items,signal,current);
    }finally{showing=undefined;}
    if(!selected || selected==='search' || !current())return;
    if('draft' in selected){
      if(!items.includes(selected.draft) || !menu.actions.has(selected.draft.name))return;
      if(canDraft())ctx.ui.setEditorText(`${invocation(selected.draft)} `);
      else ctx.ui.notify('The composer is no longer empty. Your draft was left unchanged.','info');
      return;
    }
    if(!items.includes(selected))return;
    if(selected.scope==='Native')ctx.ui.notify(`Native OMP · ${selected.destination}. ${selected.detail}`,'info');
    else if(menu.actions.has(selected.name))await menu.invoke(selected.name,selected.args??'',ctx);
  }
  menu.connect(open,provider.state.config,snapshot);
  function dispose(){
    showing?.abort();detach?.();detach=undefined;undecorate?.();undecorate=undefined;
  }
  function attach(ctx:ExtensionContext){
    dispose();
    const composer=ctx.ui.composer;
    if(!focused || ctx.mode!=='tui' || !ctx.hasUI || ctx.agent?.kind!=='main' || !composer)return;
    // Check both remaps and extension conflicts; never claim a global binding.
    if(composer.addKeyHandler && pi.getShortcutConflict && !pi.getShortcutConflict('ctrl+alt+o')){
      detach=composer.addKeyHandler(event=>{
        if(!focused || event.kind!=='press' || event.id!=='ctrl+alt+o' || !ctx.isIdle() || !provider.ownsSource(ctx))return false;
        void open(ctx).catch(()=>ctx.ui.notify('Cannot open the control center. Use /omniroute status.','warning'));return true;
      });
    }
    if(provider.state.config.composer)undecorate=composer.addDecorator?.(text=>
      focused && provider.ownsSource(ctx)?menu.decorate(text):[]);
  }
  pi.on('agent_view_changed',({agentId},ctx)=>{focused=agentId===undefined;attach(ctx);});
  const close=()=>{showing?.abort();};
  pi.on('session_before_branch',close);
  pi.on('session_before_switch',close);
  pi.on('session_before_tree',close);
  // Clients without shortcut negotiation or enabled decorators have no composer bindings to maintain.
  if(!pi.getShortcutConflict && !provider.state.config.composer)return;
  pi.on('session_start',(_event,ctx)=>{focused=true;attach(ctx);});
  pi.on('session_switch',(_event,ctx)=>attach(ctx));
  pi.on('session_branch',(_event,ctx)=>attach(ctx));
  pi.on('session_tree',(_event,ctx)=>attach(ctx));
  pi.on('session_shutdown',dispose);
  if(waiting)attach(waiting);
}
