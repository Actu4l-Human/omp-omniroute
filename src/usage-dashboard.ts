import {nativeRendering,signal,type JSXNode} from '@oh-my-pi/pi-tui';
import type {UsageReport} from '@oh-my-pi/pi-ai';
import {aliasAccountId} from './usage.ts';
import {button,detailPager,node,tabs,text} from './dashboard-ui.ts';
import {sessionPage,type AgentSessionsReport,type SessionRead} from './sessions.ts';
import {SPEND_RANGES,type SpendRange} from './spend.ts';
import {usageTabs,reportSource,spendMetrics,usageView,type DashboardContent,type ReportSource,type SpendDisplay,type SpendMetric,type UsageTab,type UsageView} from './usage-view.ts';
const spendModes={breakdown:'Breakdown',daily:'Daily','daily-model':'Daily by model'} as const;

function summary(stats:NonNullable<UsageView['stats']>) {
  return node('row',{role:'omp.usage.stats',gap:'md',wrap:true,children:stats.map(([label,value,tone])=>
    node('col',{key:label,role:'omp.usage.stat',grow:1,basis:0,children:[
      node('text',{role:'omp.usage.stat.label',spans:[{t:label,s:'muted'}],truncate:'end'}),
      node('text',{role:'omp.usage.stat.value',spans:[{t:value,s:`${tone??''} strong`}],truncate:'end',title:value}),
    ]}))});
}

function results(view:UsageView,tab:UsageTab,start:number,index:number,limit:number,narrow:boolean,activity:boolean):JSXNode {
  if(!view.rows.length)return text(view.empty);
  const rows=view.rows.slice(start,start+limit);
  if(tab==='overview'){
    const leftWidth=Math.max(...rows.map(row=>row.cells[3].length));
    return node('col',{gap:rows.length>5?'none':'xs',children:rows.map(({cells:[name,window,,left,reset],fraction,tone},i)=>{
      const active=start+i===index,label=`${name} · ${window}`;
      return node('row',{key:`q${i}`,gap:'md',role:'omp.usage.window',align:'center',children:[
        node('text',{role:'omp.usage.label',spans:[{t:active?'› ':'  ',s:'accent'},{t:label,s:active?'strong':''}],
          title:label,truncate:'end',grow:1,basis:0,shrink:1}),
        !narrow && node('meter',{value:fraction??null,style:'bar',size:'md',tone,aria:`${label} · ${left}`}),
        node('text',{role:'omp.usage.pct',spans:[{t:nativeRendering()?left:left.padStart(leftWidth),s:tone}]}),
        !narrow && node('text',{role:'omp.usage.reset',spans:[{t:reset==='—'?'No reset known':/^\d/.test(reset)?`${reset} UTC`:reset,s:'muted'}]}),
      ]});
    })});
  }
  // Preserve complete amounts on small terminals. Enter still exposes every column.
  const columns=narrow?(activity?[0,2,3]:view.barColumn!==undefined?[0,2,view.barColumn===4?4:3]:
    tab==='history'||tab==='resets'||tab==='spend'||tab==='sessions'?[0,3,4]:[0,1,3]):[0,1,2,3,4];
  const cols=columns.map(i=>({id:String(i),head:view.headers[i],priority:i===0?4:i===view.barColumn?3:i===3?3:i===4 && tab==='resets'?2:i===2?2:1,
    grow:i===0?1:0,align:i<2?'start' as const:'end' as const}));
  return node('table',{role:'omp.usage.limits',cols,rows:rows.map((row,i)=>{
    const active=start+i===index;
    const cells:Record<string,{t:string;s:string}[]>={};
    for(const column of columns){
      const t=row.cells[column];
      const s=column===3 && row.tone?row.tone:column===0 && active?'accent strong':column===1?'muted':'';
      cells[column]=[{t:column===0?`${active?'›':' '} ${t}`:t,s}];
      if(column===view.barColumn && row.fraction!==undefined){
        const length=row.fraction===0?0:Math.max(1,Math.round(row.fraction*9));
        cells[column].push({t:` ${'█'.repeat(length)}${' '.repeat(9-length)}`,s:'accent'});
      }
    }
    return {id:`r${start+i}`,cells};
  })});
}

interface DashboardOptions {
  tab:UsageTab;
  size:()=>{columns:number;rows:number};
  load:(source:ReportSource,selection?:{read:SessionRead;signal:AbortSignal})=>Promise<DashboardContent|string|undefined>;
  signal:AbortSignal;
  close:()=>void;
  openPools?:()=>void;
  nameAccount?:(report:UsageReport,id:string)=>void;
}

// Offset paging is not a stable cursor. Do not present overlapping, partial
// or non-returnable responses as the next page of the user's selection.
function adjacent(before:AgentSessionsReport,after:AgentSessionsReport){
  if(before.total!==after.total || before.offset===undefined || after.offset===undefined)return false;
  const back=sessionPage(after,after.offset>before.offset?-1:1);
  if(!back || back.offset!==before.offset)return false;
  const ids=new Set(before.sessions.map(row=>row.id));
  return !after.sessions.some(row=>ids.has(row.id));
}

/** A dialog owns its reads. All quota tabs share one potentially billable snapshot. */
export function usageDashboard(options:DashboardOptions) {
  const revision=signal(0);
  const reports=new Map<ReportSource,DashboardContent|string|null>(); // null: pending, string: sanitized failure
  let tab=options.tab,range:SpendRange='30d',current=false;
  let spendDisplay:SpendDisplay='breakdown',spendMetric:SpendMetric='totalTokens',spendModel:string|undefined;
  let view:UsageView|undefined,index=0,detail=false;
  let pending:AbortController|undefined,notice:string|undefined,returnIndex:number|undefined;
  let focus:{id:string;from:'overview'|'accounts';index:number}|undefined;
  const source=()=>reportSource(tab,range,current);
  const update=()=>revision.update(n=>n+1);
  const pageSize=()=>Math.min(12,Math.max(1,options.size().rows-(tab==='sessions' && notice?18:tab==='spend'?16:15)));
  const pager=detailPager(options.size,()=>{
    const {headers,rows,warning,section,notes,empty}=view!,row=rows[index];
    const fields=row?headers.map((label,i)=>`${label}: ${row.cells[i]}`):[empty];
    return [...(warning?[warning]:[]),...fields,...(row?.details??[]),
      ...(section?[section.title,...section.lines]:[]),...notes];
  });
  function present(){
    pager.reset();
    const data=reports.get(source());
    view=data && typeof data!=='string'?usageView(data.report,tab,tab==='spend'?{...data.context,spendDisplay,spendMetric,spendModel}:
      focus?{...data.context,focusAccount:focus.id}:data.context):undefined;
    index=Math.min(index,Math.max(0,(view?.rows.length??1)-1));
    update();
  }
  function cancelRead(){
    pending?.abort();pending=undefined;notice=undefined;
  }
  function show(refresh=false){
    const key=source();
    if(refresh && reports.get(key)===null)return;
    cancelRead();returnIndex=undefined;focus=undefined;index=0;detail=false;
    if(refresh || !reports.has(key)){
      reports.set(key,null);
      void options.load(key).then(data=>{
        if(options.signal.aborted || data===undefined)return;
        reports.set(key,data);
        if(key===source())present();
      });
    }
    present();
  }
  function selectedAccount(){
    if(detail || tab!=='overview' && tab!=='accounts')return;
    const data=reports.get('usage'),position=view?.rows[index]?.limitIndex;
    if(!data || typeof data==='string' || !('limits' in data.report) || position===undefined)return;
    const id=data.report.limits[position]?.scope.accountId;
    if(id)return {report:data.report,id,position};
  }
  function accountAction(action:string){
    if(tab!=='overview' && tab!=='accounts')return false;
    const account=selectedAccount();
    if(!account)return false;
    if(action==='f' || action==='account-windows'){
      focus=focus?undefined:{id:account.id,from:tab,index};
      tab='accounts';present();
      move(view?.rows.findIndex(row=>row.limitIndex===account.position)??0);
      return true;
    }
    if((action==='n' || action==='account-name') && options.nameAccount && aliasAccountId(account.id)){
      options.nameAccount(account.report,account.id);
      return true;
    }
    return false;
  }
  function sessionList(){
    if(tab!=='sessions' || returnIndex!==undefined)return;
    const data=reports.get(source());
    if(data && typeof data!=='string' && 'sessions' in data.report)return data.report;
  }
  function browse(list:AgentSessionsReport,read:SessionRead){
    const key=source(),controller=pending=new AbortController();
    notice=undefined;update();
    // Keep one summary page per scope and only the open activity view. Moving
    // through a loaded page and returning from a row never trigger a GET.
    void options.load(key,{read,signal:controller.signal}).then(data=>{
      if(controller.signal.aborted || options.signal.aborted)return;
      pending=undefined;
      if(!data || typeof data==='string'){notice=data;update();return;}
      const {report}=data;
      if('recentRequests' in report){
        returnIndex=index;index=0;
        view=usageView(report,'sessions');update();return;
      }
      if(!('sessions' in report) || !adjacent(list,report)){
        notice='The session list changed or the page is incomplete. Press R to reload the latest sessions.';
        update();return;
      }
      reports.set(key,data);index=0;present();
    });
  }
  function sessionAction(id:string){
    if(id==='session-back' && returnIndex!==undefined){
      index=returnIndex;returnIndex=undefined;detail=false;present();return true;
    }
    const list=sessionList();
    if(!list || detail)return false;
    if(id==='a' || id==='session-activity'){
      const selected=list.sessions[index];
      if(selected)browse(list,{id:selected.id});
      return true;
    }
    const direction=id==='n'||id==='older'?1:id==='b'||id==='newer'?-1:0;
    if(!direction)return false;
    const target=sessionPage(list,direction);
    if(target)browse(list,target);
    return true;
  }
  function select(id:string){
    const next=usageTabs.find(t=>t===id);
    const period=SPEND_RANGES.find(r=>r===id);
    if(next && next!==tab)tab=next;
    else if(tab==='spend' && period && period!==range){range=period;spendModel=undefined;}
    else if(tab==='sessions' && (id==='current'||id==='recent') && current!==(id==='current'))current=!current;
    else return;
    show();
  }
  function move(to:number){
    index=Math.max(0,Math.min((view?.rows.length??0)-1,to));
    update();
  }
  function action(id:string):boolean {
    if(options.signal.aborted)return false;
    if(pending){
      if(id==='escape' || id==='cancel-read'){cancelRead();update();return true;}
      if(!['left','right','tab','shift+tab','c','close','q'].includes(id))return true;
    }
    if(detail && !nativeRendering() && pager.scroll(id)){update();return true;}
    if(tab==='sessions' && sessionAction(id))return true;
    if((id==='f' || id==='account-windows' || id==='n' || id==='account-name') && accountAction(id))return true;
    const at=usageTabs.indexOf(tab),length=usageTabs.length;
    switch(id){
      case 'left':case 'shift+tab':select(usageTabs[(at+length-1)%length]);break;
      case 'right':case 'tab':select(usageTabs[(at+1)%length]);break;
      case 'up':move(index-1);break;
      case 'down':move(index+1);break;
      case 'pageUp':move(index-pageSize());break;
      case 'pageDown':move(index+pageSize());break;
      case 'home':move(0);break;
      case 'end':move(Infinity);break;
      case 'enter':if(view){
        detail=!detail;
        // Re-evaluate scoped quota/guard freshness on opening details, without
        // another request or a timer. Session drill-in owns its loaded view.
        if(tab==='sessions'){pager.reset();update();}else present();
      }break;
      case 'escape':
        if(detail){detail=false;pager.reset();update();}
        else if(returnIndex!==undefined)sessionAction('session-back');
        else if(focus){tab=focus.from;index=focus.index;focus=undefined;present();}
        else options.close();
        break;
      case 'close':case 'q':options.close();break;
      case 'r':case 'refresh':show(true);break;
      case 'p':case 'pools':if(!options.openPools)return false;options.openPools();break;
      case 'b':case 'breakdown':case 'd':case 'daily':case 'm':case 'daily-model':{
        if(tab!=='spend')return false;
        const display=id==='b'||id==='breakdown'?'breakdown':id==='d'||id==='daily'?'daily':'daily-model';
        if(display===spendDisplay)break;
        spendDisplay=display;spendModel=undefined;index=0;detail=false;present();break;
      }
      case 'g':case 'chart-metric':
        if(tab!=='spend'||spendDisplay==='breakdown')return false;
        spendMetric=spendMetrics[(spendMetrics.indexOf(spendMetric)+1)%spendMetrics.length];present();break;
      case 'f':case 'model-filter':{
        if(tab!=='spend' || spendDisplay!=='daily-model')return false;
        const model=view?.rows[index]?.model;
        if(!model && !spendModel)break;
        spendModel=spendModel?undefined:model;index=0;detail=false;present();break;
      }
      case 'h':select('history');break;
      case 't':select('resets');break;
      case 'c':if(tab!=='sessions')return false;select(current?'recent':'current');break;
      case '1':case '2':case '3':case '4':if(tab!=='spend')return false;select(SPEND_RANGES[Number(id)-1]);break;
      default:return false;
    }
    return true;
  }
  function sessionControls(narrow:boolean):JSXNode {
    const list=sessionList();
    const older=list && sessionPage(list,1),newer=list && sessionPage(list,-1);
    return node('row',{gap:'xs',wrap:true,children:[
      tabs(['recent','current'],current?'current':'recent',select),
      pending?button('cancel-read','Esc Cancel'):returnIndex!==undefined?button('session-back','Back to sessions'):
        !detail && list && [
          newer && button('newer',narrow?'B ‹':'B Newer'),older && button('older',narrow?'N ›':'N Older'),
          list.sessions.length>0 && button('session-activity',narrow?'A Load':'A Load requests'),
        ],
    ]});
  }
  function render():JSXNode {
    revision();
    // Tern lays out the native grid. A fixed-height terminal needs an explicit
    // scroll target; otherwise the last notes and even the footer are clipped.
    if(detail && view && !nativeRendering())return pager.render(`${view.title} · Details`);
    const {columns,rows}=options.size(),native=nativeRendering(),narrow=columns<72,compact=!native && (rows<22||columns<54);
    // The seven segmented tabs need more space than the data grid. Leave
    // room for both right-hand actions without hiding any table columns.
    const singleTab=narrow || !native && columns<(options.openPools?104:94);
    const rowButtons=!compact && (native || columns>=78);
    const data=reports.get(source());
    const limit=pageSize(),start=Math.floor(index/limit)*limit;
    const total=view?.rows.length??0,selected=view?.rows[index];
    const account=selectedAccount();
    const choices=tab==='spend'?node('col',{key:'spend-options',children:[tabs(SPEND_RANGES,range,select),
      node('row',{gap:'sm',wrap:true,children:[...Object.entries(spendModes).map(([id,label])=>button(id,`${id===spendDisplay?'› ':''}${label}`,id===spendDisplay)),
        spendDisplay!=='breakdown' && button('chart-metric','Metric (G)'),
        spendDisplay==='daily-model' && button('model-filter',spendModel?'All models (F)':'Filter model (F)',!spendModel&&!selected?.model)]}),
    ]}):tab==='sessions'?sessionControls(narrow):account?node('row',{gap:'xs',align:'center',children:[
      button('account-windows',focus?'F All accounts':'F Windows'),
      options.nameAccount && aliasAccountId(account.id) && button('account-name','N Alias'),
      focus && compact && text('Esc Back','muted',1),
    ]}):undefined;
    const at=usageTabs.indexOf(tab);
    const head=node('row',{key:'head',role:'omp.usage.head',align:'center',gap:'sm',children:[
      singleTab?[button('left','‹'),text(`Tab: ${tab[0].toUpperCase()+tab.slice(1)}${columns<60?'':` (${at+1}/${usageTabs.length})`}`,'strong',1),
        button('right','›')]:[tabs(usageTabs,tab,select),node('spacer',{grow:1})],
      options.openPools && !pending && button('pools','Pools'),
      !compact && button('refresh',tab==='sessions'?'Latest':'Refresh',data===null || !!pending),
    ]});
    const exit=detail || focus || returnIndex!==undefined?'Back':'Close';
    const sessionToggle=`C ${current?'Recent':'Current'}`;
    const shortcuts=tab==='sessions'
      ?narrow?`${sessionToggle}  R  Esc ${exit}`:`↑↓ Rows  ${sessionToggle}  R Latest  Esc ${exit}`
      :narrow?`←→  ↑↓  Enter  R  Esc ${exit}`
      :compact || !native && columns<120?'←→ Tabs ↑↓ Rows Enter Info R Esc':
        `←→ Tabs  ↑↓ Rows  ${tab==='spend'?'1–4 Range  B/D/M View  ':'H History  T Resets  '}${options.openPools?'P Pools  ':''}R Refresh  Esc ${exit}`;
    const footer=node('row',{key:'actions',role:'omp.actions',align:'center',gap:'sm',children:[
      text(shortcuts,'muted',1),
      rowButtons && total>1 && button('up','↑',index===0),rowButtons && total>1 && button('down','↓',index+1===total),
      !compact && !!view && button('enter',detail?'Back':'Details'),!compact && button('close','Close'),
    ]});
    let body:JSXNode;
    const warning=view?.warning && node('text',{spans:[{t:view.warning,s:'warning'}],wrap:'word'});
    if(pending)return [head,choices,text('Loading session data…')];
    if(!view)body=typeof data==='string'?node('text',{spans:[{t:data,s:'warning'}],wrap:'word'}):text('Loading…');
    else if(detail){
      const {headers,section}=view;
      const items=selected?.cells.map((v,i)=>({k:headers[i],v}))??[];
      body=[warning,items.length>0 && node('kv',{layout:'grid',items}),...(selected?.details??[]).map(t=>node('text',{text:t,wrap:'word'})),
        section && text(section.title,'strong'),...(section?.lines??[]).map(t=>node('text',{text:t,wrap:'word'})),
        ...view.notes.map(t=>node('text',{spans:[{t,s:'muted'}],wrap:'word'}))];
    }else{
      const stats=compact && columns<70 && view.stats
        ?view.stats.slice(tab==='overview'?2:0,tab==='overview'?4:2):view.stats;
      body=[stats && (compact?text(stats.map(([label,value])=>`${label}: ${value}`).join(' · ')):summary(stats)),
        node('row',{justify:'between',children:[text(view.title,'strong',1),total>0 && text(`${index+1} / ${total}`)]}),
        notice && node('text',{spans:[{t:notice,s:'warning'}],wrap:'word',lines:2}),
        warning,results(view,tab,start,index,limit,narrow,returnIndex!==undefined),
        ...view.notes.slice(0,warning?1:2).map(t=>text(t)),
        view.section && text(`${view.section.title} · Enter for details`),
      ];
    }
    return [head,choices,node('col',{key:tab,gap:compact?'none':'xs',children:body}),footer];
  }
  show();
  return node('overlay',{key:'omniroute-usage',role:'omp.overlay.usage',head:'omniroute · Usage & quotas',anchor:'center',size:'lg',term:{width:'full'},modal:true,
    onKey:key=>key.kind!=='release' && action(key.id),onAction:action,children:render});
}
