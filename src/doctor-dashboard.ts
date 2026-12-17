import {nativeRendering,signal,type JSXNode} from '@oh-my-pi/pi-tui';
import {button,detailPager,node,tabs,text} from './dashboard-ui.ts';
import type {DoctorView} from './doctor-view.ts';

type Page=DoctorView['pages'][number];
type Item=Page['rows'][number];

// Severity is spelled out; colour only repeats it. Unavailable means not offered, not failed.
const STATES:Record<Item['state'],readonly [string,string]>={ok:['OK','success'],error:['Error','error'],
  warning:['Warning','warning'],unavailable:['Unavailable','muted'],info:['Info','']};
const KEYS:Record<DoctorView['bearer'],readonly [string,string]>={confirmed:['Key confirmed','success'],
  mixed:['Key partly rejected','warning'],rejected:['Key rejected','error'],unconfirmed:['Key unconfirmed','warning']};
const HEADS:Record<Page['id'],string>={checks:'Check',catalog:'Catalog',tools:'Tool',roles:'Role'};
const UNTESTED='Inference not tested';
const CAVEAT=`${UNTESTED}: a confirmed key, a catalog, passing checks or available tools do not show that a model answers.`;
const count=(n:number,noun:string)=>`${n.toLocaleString('en-US')} ${noun}${n===1?'':'s'}`;

/** A finished doctor snapshot. Opening, switching and reading it never sends a model or network request. */
export function doctorDashboard(view:DoctorView,size:()=>{columns:number;rows:number},close:()=>void,showJson:()=>void){
  const pages=view.pages.filter(page=>page.rows.length>0),n=pages.length,revision=signal(0);
  const [bearer,bearerTone]=KEYS[view.bearer];
  const summary=[{t:bearer,s:bearerTone},{t:` · ${view.models===undefined?'model count unknown':count(view.models,'model')} · `},
    {t:count(view.errors,'error'),s:view.errors?'error':'muted'},{t:' · '},
    {t:count(view.warnings,'warning'),s:view.warnings?'warning':'muted'},{t:' · '},{t:UNTESTED,s:'warning strong'}];
  let page=pages[0],index=0,detail=false,done=false;
  const changed=()=>revision.update(v=>v+1);
  const limit=()=>Math.max(2,Math.min(20,size().rows-10));
  const pager=detailPager(size,()=>{
    const {state,value,details}=page.rows[index];
    return [`${STATES[state][0]}: ${value}`,...details,CAVEAT];
  });
  function select(id:string){
    const next=pages.find(p=>p.id===id);
    if(!next || next===page)return;
    page=next;index=0;detail=false;pager.reset();changed();
  }
  // Close and showJson each end the sheet: run exactly one of them, once.
  function finish(exit:()=>void){done=true;exit();}
  function action(id:string):boolean {
    if(done)return true;
    if(detail && !nativeRendering() && pager.scroll(id)){changed();return true;}
    const at=pages.indexOf(page);
    switch(id){
      case 'left':case 'shift+tab':select(pages[(at+n-1)%n].id);break;
      case 'right':case 'tab':select(pages[(at+1)%n].id);break;
      case 'enter':case 'details':detail=!detail;pager.reset();changed();break;
      case 'escape':if(detail){detail=false;pager.reset();changed();}else finish(close);break;
      case 'close':case 'q':finish(close);break;
      case 'j':case 'shift+j':case 'json':finish(showJson);break;
      case 'up':case 'down':case 'pageUp':case 'pageDown':case 'home':case 'end':{
        if(detail)return false;
        const step:Record<string,number>={up:-1,down:1,pageUp:-limit(),pageDown:limit(),home:-Infinity,end:Infinity};
        index=Math.max(0,Math.min(page.rows.length-1,index+step[id]));changed();break;
      }
      default:return false;
    }
    return true;
  }
  function render():JSXNode {
    revision();
    const item=page.rows[index],native=nativeRendering(),title=`${HEADS[page.id]} · ${item.label}`;
    // A fixed-height terminal pages the evidence; Tern lays out and scrolls the full sheet itself.
    if(detail && !native)return pager.render(title);
    const {columns,rows}=size(),narrow=columns<64,compact=!native && (rows<22 || columns<54);
    const total=page.rows.length,shown=limit(),start=Math.floor(index/shown)*shown;
    const [word,tone]=STATES[item.state];
    const showState=page.rows.some(row=>row.state!=='info');
    const showValue=!narrow || !showState;
    const body:JSXNode=detail?[
      text(title,'strong'),
      node('kv',{layout:'grid',items:[{k:'State',v:[{t:word,s:tone}]},{k:'Status',v:item.value}]}),
      ...item.details.map(t=>node('text',{text:t,wrap:'word'})),
      node('text',{spans:[{t:CAVEAT,s:'warning'}],wrap:'word'}),
    ]:[
      node('table',{role:'omp.omniroute.doctor',cols:[...(showState?[{id:'state',head:'State',priority:3}]:[]),
        {id:'label',head:HEADS[page.id],grow:1,priority:2},...(showValue?[{id:'value',head:'Status',grow:2,priority:1}]:[])],
        rows:page.rows.slice(start,start+shown).map((row,j)=>{
          const at=start+j===index,[label,style]=STATES[row.state];
          const marker={t:at?'› ':'  ',s:'accent'};
          return {id:`r${start+j}`,cells:{state:[marker,{t:label,s:at?`${style} strong`:style}],
            label:[...(showState?[]:[marker]),{t:row.label,s:at?'accent strong':''}],value:[{t:row.value,s:at?'':'muted'}]}};
        })}),
      !showValue && text(item.value,'',1),
    ];
    const tabKeys=n>1?narrow?'←→ ':'←→ Tabs · ':'';
    const keys=detail?'Esc Back · J JSON':narrow?`${tabKeys}↑↓ Enter Details J JSON Esc`:
      columns<110?`${tabKeys}↑↓ Rows · Enter · J · Esc`:`${tabKeys}↑↓ Rows · Enter Details · J JSON · Esc Close`;
    return [
      node('text',{role:'omp.omniroute.doctor.summary',spans:summary,wrap:'word'}),
      n>1 && tabs(pages.map(p=>p.id),page.id,select),
      node('col',{key:page.id,gap:'none',children:body}),
      node('row',{key:'actions',role:'omp.actions',align:'center',gap:'sm',children:[
        text(keys,'muted',1),!detail && total>shown && text(`${index+1}/${total}`),
        !compact && [!detail && total>1 && button('up','↑',index===0),!detail && total>1 && button('down','↓',index===total-1),
          detail?button('enter','Back'):button('details','Details'),button('json','JSON'),button('close','Close')],
      ]}),
    ];
  }
  return node('overlay',{key:'omniroute-doctor',role:'omp.overlay.omniroute.doctor',head:'omniroute · Doctor',anchor:'center',size:'lg',modal:true,
    onKey:key=>key.kind!=='release' && action(key.id),onAction:action,children:render});
}
