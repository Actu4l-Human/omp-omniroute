import {signal,type JSXNode} from '@oh-my-pi/pi-tui';
import {button,node,text} from './dashboard-ui.ts';
import type {OperationReport} from './operations.ts';

// Loaded only in the Bun TUI. Use its native display-cell and grapheme wrapping.
declare const Bun:{wrapAnsi:(text:string,columns:number,options:{hard:boolean;trim:boolean})=>string};

/** A read-only snapshot. Opening, sorting and navigating details never issue requests. */
export function reportPanel(report:OperationReport,size:()=>{columns:number;rows:number},close:()=>void){
  const {headers,notes=[],rows}=report;
  const revision=signal(0),collator=new Intl.Collator(undefined,{numeric:true,sensitivity:'base'});
  let index=0,column=0,direction=0,detail=false,offset=0;
  let detailLines:string[]=[],width=0;
  const changed=()=>revision.update(v=>v+1);
  const page=()=>Math.max(2,Math.min(24,size().rows-10));
  function detailText(){
    const measure=Math.max(14,Math.min(98,size().columns-10));
    if(width!==measure){
      width=measure;
      const row=rows[index];
      const fields=row?headers.map((h,i)=>`${h}: ${row.cells[i]??'—'}`):[];
      detailLines=Bun.wrapAnsi([...fields,...(row?.details??[]),...notes].join('\n'),width,{hard:true,trim:false}).split('\n');
    }
    return detailLines;
  }
  function move(delta:number){
    if(detail)offset=Math.max(0,Math.min(offset+delta,detailText().length-page()));
    else index=Math.max(0,Math.min(index+delta,rows.length-1));
    changed();
  }
  function action(id:string):boolean {
    switch(id){
      case 'up':move(-1);break;
      case 'down':move(1);break;
      case 'pageUp':move(-page());break;
      case 'pageDown':move(page());break;
      case 'home':move(-Infinity);break;
      case 'end':move(Infinity);break;
      case 'left':case 'right':
        if(detail || !headers.length)return false;
        column=(column+(id==='left'?-1:1)+headers.length)%headers.length;direction=0;changed();break;
      case 's':case 'sort':
        if(detail || !headers.length)return false;
        direction=direction===1?-1:1;
        rows.sort((a,b)=>direction*collator.compare(a.cells[column]??'',b.cells[column]??''));index=0;changed();break;
      case 'enter':case 'details':
        if(rows.length || notes.length){detail=!detail;offset=0;width=0;changed();}break;
      case 'escape':if(detail){detail=false;changed();}else close();break;
      case 'q':case 'close':close();break;
      default:return false;
    }
    return true;
  }
  function render():JSXNode {
    revision();
    const limit=page(),start=Math.floor(index/limit)*limit,narrow=size().columns<74;
    const line=detail?detailText():[];
    const from=Math.max(0,Math.min(offset,line.length-limit));
    const heading=detail?'Details':`Sort · ${headers[column]??''}${direction===1?' ↑':direction?' ↓':''}`;
    const cols=headers.flatMap((label,i)=>narrow && i!==0 && i!==(column||headers.length-1)?[]:[{
      id:String(i),head:label,grow:i===0?2:1,priority:i===0?3:column===i?2:1,
    }]);
    const body=detail?line.slice(from,from+limit).map(value=>text(value,'',1)):
      !rows.length?text(report.empty??'Nothing to display.'):
      node('table',{role:'omp.omniroute.report',cols,rows:rows.slice(start,start+limit).map((row,j)=>{
        const selected=start+j===index;
        const cells:Record<string,{t:string;s:string}[]>={};
        for(const {id} of cols)cells[id]=[{t:(id==='0'?(selected?'› ':'  '):'')+(row.cells[Number(id)]??'—'),s:selected?'accent strong':''}];
        return {id:`r${start+j}`,cells};
      })});
    const first=detail?from===0:index===0,last=detail?from+limit>=line.length:index>=rows.length-1;
    return [node('row',{justify:'between',children:[text(heading,'strong',1),text(detail?`${from+1}–${Math.min(from+limit,line.length)} / ${line.length}`:`${rows.length?index+1:0} / ${rows.length}`)]}),
      node('col',{gap:'none',children:body}),!detail && notes.slice(0,2).map(note=>text(note)),
      node('row',{gap:'xs',align:'center',children:[text(detail?'↑↓ Scroll · PgUp/Dn · Esc Back':narrow?'↑↓ Rows · ←→ Sort by · S Sort · Enter':
        '↑↓ Rows · PgUp/Dn · ←→ Column · S Sort · Enter Details · Esc Close','muted',1),
        !narrow && !detail && button('sort','Sort'),button('up','↑',first),button('down','↓',last),
        button('details',detail?'Back':'Details',!rows.length&&!notes.length),!narrow&&button('close','Close')]})];
  }
  return node('overlay',{key:'omniroute-report',role:'omp.overlay.omniroute.report',head:report.title,anchor:'center',size:'lg',modal:true,
    onKey:key=>key.kind!=='release' && action(key.id),onAction:action,children:render});
}
