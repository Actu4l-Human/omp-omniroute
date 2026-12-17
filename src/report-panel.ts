import {nativeRendering,signal,type JSXNode} from '@oh-my-pi/pi-tui';
import {button,detailPager,node,text} from './dashboard-ui.ts';
import type {OperationReport} from './operations.ts';

/** A read-only snapshot. Opening, sorting and navigating details never issue requests. */
export function reportPanel(report:OperationReport,size:()=>{columns:number;rows:number},close:()=>void){
  const {headers,notes=[],rows}=report;
  const single=rows.length<2,revision=signal(0);
  const empty=report.empty??'Nothing to display.';
  let collator:Intl.Collator|undefined;
  let index=0,column=0,direction=0,detail=false;
  const changed=()=>revision.update(v=>v+1);
  const page=()=>Math.max(2,Math.min(24,size().rows-10));
  const pager=detailPager(size,()=>{
    const row=rows[index];
    const fields=row?headers.map((h,i)=>`${h}: ${row.cells[i]??'—'}`):[empty];
    return [...fields,...(row?.details??[]),...notes];
  });
  function move(delta:number){
    index=Math.max(0,Math.min(index+delta,rows.length-1));
    changed();
  }
  function action(id:string):boolean {
    if(detail || single){
      if(id==='escape' || id==='enter' && detail){
        if(detail){detail=false;pager.reset();changed();}else close();
      }else if(id==='q' || id==='close')close();
      else if(!nativeRendering() && pager.scroll(id))changed();
      else return false;
      return true;
    }
    switch(id){
      case 'up':move(-1);break;
      case 'down':move(1);break;
      case 'pageUp':move(-page());break;
      case 'pageDown':move(page());break;
      case 'home':move(-Infinity);break;
      case 'end':move(Infinity);break;
      case 'left':case 'right':
        if(!headers.length)return false;
        column=(column+(id==='left'?-1:1)+headers.length)%headers.length;direction=0;changed();break;
      case 's':case 'sort':
        if(!headers.length)return false;
        direction=direction===1?-1:1;
        const {compare}=collator??=new Intl.Collator(undefined,{numeric:true,sensitivity:'base'});
        rows.sort((a,b)=>direction*compare(a.cells[column]??'',b.cells[column]??''));index=0;changed();break;
      case 'enter':case 'details':detail=true;pager.reset();changed();break;
      case 'escape':case 'q':case 'close':close();break;
      default:return false;
    }
    return true;
  }
  function render():JSXNode {
    revision();
    if(detail || single){
      if(!nativeRendering())return pager.render(single?'Summary':'Details',single?'Close':'Back');
      const row=rows[index];
      return [
        row?node('kv',{layout:'grid',items:headers.map((k,i)=>({k,v:row.cells[i]??'—'}))}):text(empty),
        ...(row?.details??[]).map(value=>node('text',{text:value,wrap:'word'})),
        ...notes.map(t=>node('text',{spans:[{t,s:'muted'}],wrap:'word'})),
        single?button('close','Close'):button('enter','Back'),
      ];
    }
    const limit=page(),start=Math.floor(index/limit)*limit,narrow=size().columns<74;
    const heading=`Sort · ${headers[column]??''}${direction===1?' ↑':direction?' ↓':''}`;
    const cols=headers.flatMap((label,i)=>narrow && i!==0 && i!==(column||headers.length-1)?[]:[{
      id:String(i),head:label,grow:i===0?2:1,priority:i===0?3:column===i?2:1,
    }]);
    const body=node('table',{role:'omp.omniroute.report',cols,rows:rows.slice(start,start+limit).map((row,j)=>{
        const selected=start+j===index;
        const cells:Record<string,{t:string;s:string}[]>={};
        for(const {id} of cols)cells[id]=[{t:(id==='0'?(selected?'› ':'  '):'')+(row.cells[Number(id)]??'—'),s:selected?'accent strong':''}];
        return {id:`r${start+j}`,cells};
      })});
    return [node('row',{justify:'between',children:[text(heading,'strong',1),text(`${index+1} / ${rows.length}`)]}),
      node('col',{gap:'none',children:body}),notes.slice(0,2).map(note=>text(note)),
      node('row',{gap:'xs',align:'center',children:[text(narrow?'↑↓ Rows · ←→ Sort by · S Sort · Enter':
        '↑↓ Rows · PgUp/Dn · ←→ Column · S Sort · Enter Details · Esc Close','muted',1),
        !narrow && button('sort','Sort'),button('up','↑',index===0),button('down','↓',index>=rows.length-1),
        button('details','Details'),!narrow&&button('close','Close')]})];
  }
  return node('overlay',{key:'omniroute-report',role:'omp.overlay.omniroute.report',head:report.title,anchor:'center',size:'lg',modal:true,
    onKey:key=>key.kind!=='release' && action(key.id),onAction:action,children:render});
}
