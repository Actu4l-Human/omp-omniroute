import {UiNode,nativeRendering,nativeSupports,signal,type JSX,type JSXNode} from '@oh-my-pi/pi-tui';
import {SPEND_RANGES,type SpendRange} from './spend.ts';
import {usageTabs,reportSource,usageView,type DashboardReport,type ReportSource,type UsageTab,type UsageView} from './usage-view.ts';

// Keep the extension loadable as plain .ts, with the same typed props as pi-tui JSX.
function node<K extends keyof JSX.IntrinsicElements>(kind:K,props:JSX.IntrinsicElements[K] & Record<string,unknown>) {
  return new UiNode(kind,props);
}
function text(t:string,s='muted',grow=0) {
  return node('text',{spans:[{t,s}],truncate:'end',title:t,grow});
}
function button(id:string,label:string,disabled=false) {
  const title=id==='up'?'Previous row':id==='down'?'Next row':label;
  const attrs={key:id,role:'omp.btn',title,aria:title,actions:disabled?undefined:{click:id}};
  if(nativeRendering() && !nativeSupports('button'))return node('row',{...attrs,tone:disabled?'muted':undefined,children:label});
  return node('button',{...attrs,text:label,disabled});
}
function tabs(items:readonly string[],active:string,select:(id:string)=>void) {
  return node('tabs',{key:'tabs',variant:'segmented',active,onActivate:select,onSelect:select,
    items:items.map(id=>({id,label:id[0].toUpperCase()+id.slice(1)}))});
}

function summary(stats:NonNullable<UsageView['stats']>) {
  return node('row',{role:'omp.usage.stats',gap:'md',wrap:true,children:stats.map(([label,value,tone])=>
    node('col',{key:label,role:'omp.usage.stat',grow:1,basis:0,children:[
      node('text',{role:'omp.usage.stat.label',spans:[{t:label,s:'muted'}],truncate:'end'}),
      node('text',{role:'omp.usage.stat.value',spans:[{t:value,s:`${tone??''} strong`}],truncate:'end',title:value}),
    ]}))});
}

function results(view:UsageView,tab:UsageTab,start:number,index:number,limit:number,narrow:boolean):JSXNode {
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
        !narrow && node('text',{role:'omp.usage.reset',spans:[{t:reset==='—'?'No reset known':`${reset} UTC`,s:'muted'}]}),
      ]});
    })});
  }
  // Preserve complete amounts on small terminals. Enter still exposes every column.
  const columns=narrow?(tab==='spend'||tab==='sessions'?[0,3,4]:[0,1,3]):[0,1,2,3,4];
  const cols=columns.map(i=>({id:String(i),head:view.headers[i],priority:i===0?4:i===3?3:i===2?2:1,
    grow:i===0?1:0,align:i<2?'start' as const:'end' as const}));
  return node('table',{role:'omp.usage.limits',cols,rows:rows.map((row,i)=>{
    const active=start+i===index;
    const cells:Record<string,{t:string;s:string}[]>={};
    for(const column of columns){
      const t=row.cells[column];
      const s=column===3 && row.tone?row.tone:column===0 && active?'accent strong':column===1?'muted':'';
      cells[column]=[{t:column===0?`${active?'›':' '} ${t}`:t,s}];
    }
    return {id:`r${start+i}`,cells};
  })});
}

interface DashboardOptions {
  tab:UsageTab;
  size:()=>{columns:number;rows:number};
  load:(source:ReportSource)=>Promise<DashboardReport|string|undefined>;
  signal:AbortSignal;
  close:()=>void;
}

/** A dialog owns its reads. The three quota tabs share one potentially billable snapshot. */
export function usageDashboard(options:DashboardOptions) {
  const revision=signal(0);
  const reports=new Map<ReportSource,DashboardReport|string|null>(); // null: pending, string: sanitized failure
  let tab=options.tab,range:SpendRange='30d',current=false;
  let view:UsageView|undefined,index=0,detail=false;
  const source=()=>reportSource(tab,range,current);
  const update=()=>revision.update(n=>n+1);
  const pageSize=()=>Math.min(12,Math.max(1,options.size().rows-15));
  function present(){
    const data=reports.get(source());
    view=data && typeof data!=='string'?usageView(data,tab):undefined;
    update();
  }
  function show(refresh=false){
    const key=source();
    if(refresh && reports.get(key)===null)return;
    index=0;detail=false;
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
  function select(id:string){
    const next=usageTabs.find(t=>t===id);
    const period=SPEND_RANGES.find(r=>r===id);
    if(next && next!==tab)tab=next;
    else if(tab==='spend' && period && period!==range)range=period;
    else if(tab==='sessions' && (id==='current'||id==='recent') && current!==(id==='current'))current=!current;
    else return;
    show();
  }
  function move(to:number){
    index=Math.max(0,Math.min((view?.rows.length??0)-1,to));
    update();
  }
  function action(id:string):boolean {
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
      case 'enter':if(view){detail=!detail;update();}break;
      case 'escape':if(detail){detail=false;update();break;}options.close();break;
      case 'close':case 'q':options.close();break;
      case 'r':case 'refresh':show(true);break;
      case 'c':if(tab!=='sessions')return false;select(current?'recent':'current');break;
      case '1':case '2':case '3':case '4':if(tab!=='spend')return false;select(SPEND_RANGES[Number(id)-1]);break;
      default:return false;
    }
    return true;
  }
  function render():JSXNode {
    revision();
    const {columns,rows}=options.size(),narrow=columns<72,compact=!nativeRendering() && (rows<22||columns<54);
    const data=reports.get(source());
    const limit=pageSize(),start=Math.floor(index/limit)*limit;
    const total=view?.rows.length??0,selected=view?.rows[index];
    const choices=tab==='spend'?tabs(SPEND_RANGES,range,select):tab==='sessions'?tabs(['recent','current'],current?'current':'recent',select):undefined;
    const head=node('row',{key:'head',role:'omp.usage.head',align:'center',gap:'sm',children:[
      tabs(usageTabs,tab,select),node('spacer',{grow:1}),!compact && button('refresh','Refresh',data===null),
    ]});
    const footer=node('row',{key:'actions',role:'omp.actions',align:'center',gap:'sm',children:[
      text(compact?'←→ Tabs  ↑↓ Rows  Enter Info  R  Esc':`← → Tabs   ↑ ↓ Rows   ${tab==='spend'?'1–4 Range   ':tab==='sessions'?'C Current   ':''}R Refresh   Esc ${detail?'Back':'Close'}`,'muted',1),
      !compact && total>1 && button('up','↑',index===0),!compact && total>1 && button('down','↓',index+1===total),
      !compact && !!view && button('enter',detail?'Back':'Details'),!compact && button('close','Close'),
    ]});
    let body:JSXNode;
    if(!view)body=typeof data==='string'?node('text',{spans:[{t:data,s:'warning'}],wrap:'word'}):text('Loading…');
    else if(detail){
      const {headers}=view;
      const items=selected?.cells.map((v,i)=>({k:headers[i],v}))??[];
      body=[items.length>0 && node('kv',{layout:'grid',items}),...(selected?.details??[]).map(t=>node('text',{text:t,wrap:'word'})),
        ...view.notes.map(t=>node('text',{spans:[{t,s:'muted'}],wrap:'word'}))];
    }else{
      const stats=compact && columns<70 && view.stats
        ?view.stats.slice(tab==='overview'?2:0,tab==='overview'?4:2):view.stats;
      body=[stats && (compact?text(stats.map(([label,value])=>`${label}: ${value}`).join(' · ')):summary(stats)),
        node('row',{justify:'between',children:[text(view.title,'strong',1),total>0 && text(`${index+1} / ${total}`)]}),
        results(view,tab,start,index,limit,narrow),
        ...view.notes.slice(0,2).map(t=>text(t)),
      ];
    }
    return [head,choices,node('col',{key:tab,gap:compact?'none':'xs',children:body}),footer];
  }
  show();
  return node('overlay',{key:'omniroute-usage',role:'omp.overlay.usage',head:'OmniRoute · Usage & quotas',anchor:'center',size:'lg',modal:true,
    onKey:key=>key.kind!=='release' && action(key.id),onAction:action,children:render});
}
