import type {ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import type {Activity} from './activity.ts';
import type {Registration} from './registration.ts';
import type {ActionPath,CommandRouter} from './command-router.ts';
import type {ComposerSnapshot} from './composer.ts';
import {branchRevision} from './recovery.ts';

export interface CenterItem {group:string;name:ActionPath;label:string;detail:string;scope:string;args?:string}
export type CenterResult=CenterItem|'search'|{draft:CenterItem}|undefined;
export function invocation(item:CenterItem){return `/omniroute ${item.name}${item.args?' '+item.args:''}`;}

function choices(menu:CommandRouter,provider:Registration){
  const {config}=provider.state;
  const items:CenterItem[]=[];
  function add(group:string,name:ActionPath,label:string,detail:string,scope='Local',args?:string){
    if(menu.actions.has(name))items.push({group,name,label,detail,scope,args});
  }
  const usage=config.liveQuotaRefresh?'May bill':'Read';
  add('overview','usage','Usage and quotas','Allowances, upstream windows, spend and reset times',usage);
  add('overview','usage spend','Spend','Billed costs, list prices and daily trends','Read');
  add('overview','usage sessions','Gateway sessions','Inspect recent activity by key or session','Read');
  add('overview','usage guard','Budget','Session and daily spend against your thresholds');
  add('overview','usage pools','Quota pools','Review a provider quota lookup that may trigger inference','Review');
  add('overview','usage','Reset times','Inspect reported windows, limits and upcoming resets',usage,'resets');
  if(config.usageHistory)add('overview','usage','Quota history','Compare locally recorded quota observations',usage,'history');
  add('overview','usage reconcile','Reconcile costs','Compare this session with gateway records','Read');
  add('overview','doctor','Diagnostics','Check credentials, tools, roles and gateway permissions',usage);
  add('models','model','Model browser','Compare models, select thinking effort and tier, or set context policy');
  add('models','model query','Gateway shortlist','Read the first matching gateway rows without changing the catalog','Read');
  add('models','context local','Context preflight','Current occupancy, compaction and estimated input price');
  add('models','context count','Count tokens','Use the OMP tokenizer on text you supply, without uploading it');
  add('models','route roles','Model roles','Inspect role assignments and review edits');
  add('models','route subagents','Subagent policy','View allowed models and selection policy');
  add('models','route combos','Combos','Review routing strategies and candidate models','Read');
  add('models','route','Routing','Find recent gateway events matching this session','Read');
  add('models','status refresh','Refresh catalog','Read the gateway’s current model roster','Read');
  add('models','status changes','Catalog changes','Compare accepted discoveries and changed capabilities');
  add('models','route lease','Exclusive lease','Check the active reservation without renewing it','Review','status');
  add('models','context compact','Remote compaction','Review disclosure of current history to one verified Responses model','Review');
  add('activity','requests','Requests','Inspect recent routes, costs, retries and time to first token');
  add('activity','requests latest','Latest request','See the last inspected request in this conversation');
  add('activity','requests cache','Cache and compression','Inspect recent cache reads and token savings');
  add('activity','requests timeline','Event timeline','Credential changes, fallback and recovery');
  add('activity','requests performance','Model performance','Compare observed latency, reliability and cache reads');
  add('activity','requests receipts','Operation receipts','Review results and preview verified local files');
  add('activity','requests recovery','Session recovery','Inspect saved charges and operation references without polling');
  add('memory','memory setup','Memory setup','Check a native Mnemopi embedding route and prepare a reviewed launch','Review');
  add('memory','memory index','Index documents','Choose a private collection for this session','Review');
  add('memory','memory search','Search documents','Embed a query and rank the selected collection','Review');
  add('memory','memory reindex','Reindex documents','Review and replace the current vectors','Review');
  add('memory','memory forget','Forget documents','Release this session’s private collection');
  add('create','media edit','Image edit','Open a form for references, mask and output options','Review','form');
  add('create','media video','Video generation','Generate a file or queue a Fal job','Review','form');
  add('create','media voices','Speech voices','Browse without synthesis, insert a voice ID or review preferences','Review');
  add('create','media ocr','Document OCR','Extract text into a new local file','Review');
  add('create','media upscale','Upscale','Check available image enhancement options','Review');
  add('create','media music','Music','Choose a route and create a new local recording','Review');
  add('create','media sound','Sound effects','Generate and save one effect','Review');
  add('create','media translate','Audio translation','Translate a local recording to English','Review');
  add('online','online search','Search activity','Review local statistics for native and one-shot searches');
  add('online','online fetch','Fetch a page','Review fetching one public URL through the gateway','Review');
  add('online','online map','Map a site','Review a public site map without following returned links','Review');
  add('online','online classify','Classify text','Review labels and text to send for classification','Review');
  add('online','online segment','Segment text','Review text to send for token counting or chunking','Review');
  add('online','online moderate','Moderate text','Review text to send for category checks','Review');
  add('jobs','jobs monitors','Active monitors','Check local watches and their delivery mode');
  add('jobs','jobs monitors','Stop watching','Stop a local monitor without cancelling remote work','Session','stop');
  add('jobs','jobs','Persistent Responses',config.remoteAgents?'Receipts, remote job actions and Agent Hub':'Receipts and reviewed background Responses jobs','Review');
  add('jobs','jobs','Quota recoveries','Inspect local receipts for standalone recovery requests','Local','recoveries');
  add('jobs','jobs batches','Batch jobs','Review local receipts, submit work or save batch files','Review');
  add('setup','setup','Connection','Check for a competing gateway configuration');
  add('setup','status','Provider status','Inspect discovery, model and last diagnostic results');
  add('setup','setup controls','Request controls','Review changes to cache, inspection and privacy settings','Review');
  add('setup','setup icon','Provider icon','Review the omniroute mark for this Tern profile','Review','set');
  add('setup','setup profile','Gateway profiles','List the available gateway profiles');
  add('setup','setup widget','Composer widget','Choose the display layout or hide the widget for this session','Session');
  return items;
}

async function pickAction(ctx:ExtensionContext,items:CenterItem[],signal:AbortSignal){
  if('searchSelect' in ctx.ui && typeof ctx.ui.searchSelect==='function'){
    const result=await ctx.ui.searchSelect('omniroute actions',{
      noun:'actions',placeholder:'Search by action or command',debounceMs:0,
      async search(query:string,_cursor:string|undefined,active:AbortSignal){
        if(signal.aborted||active.aborted)return {items:[]};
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
  const labels=items.map(item=>`${item.label} · ${item.scope}`);
  const label=await ctx.ui.select('omniroute actions',labels,{signal});
  return label?items[labels.indexOf(label)]:undefined;
}

export function registerControlCenter(menu:CommandRouter,provider:Registration,activity:Activity,
  snapshot?:()=>ComposerSnapshot|undefined,waiting?:ExtensionContext){
  const {pi}=menu;
  let showing=false,detach:(()=>void)|undefined;
  async function open(ctx:ExtensionContext){
    if(showing)return;
    if(ctx.mode!=='tui' || !ctx.hasUI || ctx.agent?.kind!=='main' || !ctx.isIdle()){
      ctx.ui.notify('Open /omniroute in the idle main terminal. For a text report, use /omniroute status.','info');return;
    }
    const {inspection,state}=provider,signal=inspection.diagnosticSignal;
    const registry=ctx.modelRegistry,generation=registry?.authStorage?.credentials?.generation,revision=branchRevision(ctx);
    const current=()=>signal && !signal.aborted && provider.state===state && provider.inspection===inspection &&
      registry===ctx.modelRegistry && generation===registry?.authStorage?.credentials?.generation && revision===branchRevision(ctx) &&
      provider.ownsSource(ctx) && ctx.isIdle();
    if(!signal || !current())return;
    const items=choices(menu,provider),{mode}=activity.overview(inspection);
    const status=[`${state.catalog.models.length} models`,state.lastError?'Refresh failed':state.lastGood?'Cached':'Catalog',mode].filter(Boolean).join(' · ');
    const canDraft=()=>!!ctx.ui.supportsEditor && typeof ctx.ui.setEditorText==='function' &&
      typeof ctx.ui.getEditorText==='function' && ctx.ui.getEditorText()==='';
    let selected:CenterResult;
    showing=true;
    try{
      if(ctx.ui.custom && process.versions.bun){
        selected=await ctx.ui.custom<CenterResult>(async(ui,_theme,_keys,done)=>{
          const {centerPanel}=await import('./native-ui.ts');
          if(!current()){done(undefined);return;}
          return centerPanel(items,status,()=>ui.size(),done,canDraft());
        },{signal,overlay:true});
      }else selected='search';
      // Open a native picker only after releasing the overlay's focus.
      if(selected==='search' && current())selected=await pickAction(ctx,items,signal);
    }finally{showing=false;}
    if(!selected || selected==='search' || !current())return;
    if('draft' in selected){
      if(!items.includes(selected.draft))return;
      if(canDraft())ctx.ui.setEditorText(`${invocation(selected.draft)} `);
      else ctx.ui.notify('The composer is no longer empty. Your draft was left unchanged.','info');
      return;
    }
    if(items.includes(selected))await menu.invoke(selected.name,selected.args??'',ctx);
  }
  menu.connect(open,provider.state.config,snapshot);
  // Registration-time shortcuts can override another extension. Only take the
  // composer key after OMP can check both remaps and extension conflicts.
  if(!pi.getShortcutConflict)return;
  function attach(ctx:ExtensionContext){
    detach?.();detach=undefined;
    if(ctx.mode!=='tui' || ctx.agent?.kind!=='main' || !ctx.ui.composer?.addKeyHandler || pi.getShortcutConflict('ctrl+alt+o'))return;
    detach=ctx.ui.composer.addKeyHandler(event=>{
      if(event.kind==='release' || event.id!=='ctrl+alt+o' || !ctx.isIdle() || !provider.ownsSource(ctx))return false;
      void open(ctx).catch(()=>ctx.ui.notify('Cannot open the control center. Use /omniroute status.','warning'));return true;
    });
  }
  pi.on('session_start',(_event,ctx)=>attach(ctx));
  pi.on('session_switch',(_event,ctx)=>attach(ctx));
  pi.on('session_branch',(_event,ctx)=>attach(ctx));
  pi.on('session_shutdown',()=>{detach?.();detach=undefined;});
  if(waiting)attach(waiting);
}
