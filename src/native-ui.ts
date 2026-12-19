import {signal,type JSXNode} from '@oh-my-pi/pi-tui';
import {node,text,tabs,button} from './dashboard-ui.ts';
import type {NativeOptions} from './native-options.ts';
import {invocation,type CenterItem,type CenterResult} from './control-center.ts';

type Size=()=>{columns:number;rows:number};
export interface WidgetSnapshot {
  mode:NativeOptions['widgetMode'];connection:string;model:string;route?:string;cost?:string;latency?:string;context?:number;
  tier?:string;cache?:string;fallback?:string;meters:{name:string;used:number}[];
}
function meter(name:string,fraction:number,narrow:boolean){
  const used=Math.max(0,Math.min(1,fraction));
  const tone=used>=.95?'error':used>=.8?'warning':'accent';
  const label=`${Math.round(1000*fraction)/10}% used`;
  return node('row',{gap:'sm',align:'center',children:[text(name,'muted',1),
    !narrow && node('meter',{value:used,style:'bar',size:'md',tone,aria:`${name} · ${label}`}),text(label,tone)]});
}

export function composerWidget(view:WidgetSnapshot,size:Size){
  return node('col',{role:'omp.omniroute.widget',gap:'none',children:():JSXNode=>{
    const {columns}=size(),compact=view.mode==='compact',expanded=view.mode==='expanded';
    const healthy=view.connection.startsWith('Reachable'),narrow=columns<70;
    const header=node('row',{gap:'sm',align:'center',children:[text('omniroute','accent strong'),
      text(view.model,'strong',1),!narrow && view.latency && text(view.latency),
      compact && view.context!==undefined && text(`${Math.round(view.context*100)}% ctx`,'accent'),
      text(healthy?(view.connection.includes('cached')?'Cached':'Reachable'):view.connection,healthy?'success':'warning')]});
    if(compact)return header;
    return [header,
      (view.cost || view.latency && narrow) && text([view.cost,narrow?view.latency:undefined].filter(Boolean).join(' · ')),
      view.context!==undefined && meter('Context',view.context,narrow),
      expanded && view.route && text(`Route · ${view.route}`,''),expanded && view.tier && text(view.tier),
      expanded && view.cache && text(view.cache),expanded && view.fallback && text(view.fallback,'warning'),
      expanded && view.meters.map(item=>meter(item.name,item.used,narrow))];
  }});
}

export function centerPanel(items:CenterItem[],snapshot:string,size:Size,close:(item:CenterResult)=>void,canDraft:boolean){
  const groups=[...new Set(items.map(item=>item.group))],revision=signal(0);
  let group=0,index=0,rows=items.filter(item=>item.group===groups[0]);
  const update=()=>revision.update(n=>n+1);
  const pageSize=()=>Math.max(2,Math.min(9,Math.floor((size().rows-11)/(size().columns<72?1:2))));
  function section(n:number){
    group=(n+groups.length)%groups.length;index=0;rows=items.filter(item=>item.group===groups[group]);update();
  }
  function key(id:string){
    switch(id){
      case 'escape':case 'q':case 'close':close(undefined);break;
      case 'i':case 'insert':{
        const item=rows[index];
        if(canDraft && item.scope!=='Native')close({draft:item});
        break;
      }
      case '/':case 'search':close('search');break;
      case 'left':case 'shift+tab':section(group-1);break;
      case 'right':case 'tab':section(group+1);break;
      case 'up':case 'down':index=(index+(id==='up'?-1:1)+rows.length)%rows.length;update();break;
      case 'pageUp':index=Math.max(0,index-pageSize());update();break;
      case 'pageDown':index=Math.min(rows.length-1,index+pageSize());update();break;
      case 'home':index=0;update();break;
      case 'end':index=rows.length-1;update();break;
      case 'enter':case 'open':close(rows[index]);break;
      default:return false;
    }
    return true;
  }
  function render():JSXNode{
    revision();
    const narrow=size().columns<72,limit=pageSize();
    const start=Math.floor(index/limit)*limit,selected=rows[index];
    return [node('row',{gap:'sm',children:[text('omniroute','accent strong'),text(snapshot,'muted',1)]}),
      size().columns<92?node('row',{gap:'sm',align:'center',children:[button('left','‹'),
        text(`${groups[group]} · ${group+1}/${groups.length}`,groups[group]==='Needs attention'?'warning strong':'strong'),button('right','›')]}):
        tabs(groups,groups[group],name=>{const n=groups.indexOf(name);if(n>=0)section(n);}),
      node('list',{key:`group-${group}`,aria:'omniroute commands',selected:String(index),
        onSelect:id=>{const n=Number(id);if(rows[n]){index=n;update();}},
        onActivate:id=>{const item=rows[Number(id)];if(item)close(item);},
        children:rows.slice(start,start+limit).map((item,i)=>node('item',{key:String(start+i),label:item.label,detail:narrow?undefined:item.detail,
          title:invocation(item),aria:`${item.label} · ${item.scope}`,value:item.scope}))}),
      narrow && text(selected.detail),text(invocation(selected),'accent'),
      node('row',{gap:'xs',align:'center',children:[text(narrow?'←→ Tabs':'←→ Tabs · ↑↓ Choose · Enter Open · Esc Close','muted',1),
        button('search',narrow?'/':'/ Search'),canDraft && selected.scope!=='Native' && button('insert',narrow?'I Draft':'I Insert draft'),
        button('open',selected.scope==='Native'?'Guide':'Open'),button('close','Close')]})];
  }
  return node('overlay',{key:'omniroute-center',role:'omp.overlay.omniroute.center',head:'Control center',anchor:'center',size:'lg',modal:true,
    onKey:event=>event.kind!=='release' && key(event.id),onAction:key,children:render});
}
