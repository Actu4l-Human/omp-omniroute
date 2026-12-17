import {UiNode,nativeRendering,nativeSupports,signal,type JSX} from '@oh-my-pi/pi-tui';

// Keep the extension loadable as plain .ts, with the same typed props as pi-tui JSX.
export function node<K extends keyof JSX.IntrinsicElements>(kind:K,props:JSX.IntrinsicElements[K] & Record<string,unknown>) {
  return new UiNode(kind,props);
}
export function text(t:string,s='muted',grow=0) {
  return node('text',{spans:[{t,s}],truncate:'end',title:t,grow});
}
export function button(id:string,label:string,disabled=false,title=id==='up'?'Previous row':id==='down'?'Next row':label) {
  const attrs={key:id,role:'omp.btn',title,aria:title,actions:disabled?undefined:{click:id}};
  if(nativeRendering() && !nativeSupports('button'))return node('row',{...attrs,tone:disabled?'muted':undefined,children:label});
  return node('button',{...attrs,text:label,disabled});
}
export function tabs(items:readonly string[],active:string,select:(id:string)=>void) {
  return node('tabs',{key:'tabs',variant:'segmented',active,onActivate:select,onSelect:select,
    items:items.map(id=>({id,label:id[0].toUpperCase()+id.slice(1)}))});
}

/** Local fallback for hosts without searchSelect. A regular ui.select can
 * mirror its title, choices and answer to writable collaboration guests. */
export function privateList(title:string,labels:readonly string[],size:()=>{rows:number},done:(value:string|undefined)=>void){
  const active=signal(0),page=()=>Math.max(1,Math.min(14,size().rows-9));
  function move(index:number){active.set(Math.max(0,Math.min(index,labels.length-1)));}
  function action(id:string){
    switch(id){
      case 'up':move(active()-1);break;
      case 'down':move(active()+1);break;
      case 'pageUp':move(active()-page());break;
      case 'pageDown':move(active()+page());break;
      case 'home':move(0);break;
      case 'end':move(labels.length-1);break;
      case 'enter':done(labels[active()]);break;
      case 'escape':case 'close':done(undefined);break;
      default:return false;
    }
    return true;
  }
  return node('overlay',{key:'omniroute-private-choice',head:title,anchor:'center',size:'lg',modal:true,
    onKey:event=>event.kind!=='release' && action(event.id),onAction:action,children:()=>{
      const index=active(),limit=page(),start=Math.floor(index/limit)*limit;
      return [
        node('list',{aria:title,selected:String(index),
          onSelect:id=>{if(labels[Number(id)] && String(Number(id))===id)move(Number(id));},
          onActivate:id=>{if(labels[Number(id)] && String(Number(id))===id)done(labels[Number(id)]);},
          children:labels.slice(start,start+limit).map((label,i)=>node('item',{key:String(start+i),label,title:label,aria:label}))}),
        node('row',{gap:'xs',align:'center',children:[text(`${index+1}/${labels.length} · ↑↓ · Esc Cancel`,'muted',1),
          button('enter','Select'),button('close','Cancel')]}),
      ];
    }});
}

// These panels run in the Bun host. Wrap by display cells, not JS string length.
declare const Bun:{wrapAnsi:(text:string,columns:number,options:{hard:boolean;trim:boolean})=>string};

/** Scroll one immutable selection, including the notes below it. */
export function detailPager(size:()=>{columns:number;rows:number},read:()=>string[]){
  let offset=0,width=0,lines:string[]=[];
  function layout(){
    const {columns,rows}=size(),measure=Math.max(8,Math.min(98,columns-10));
    if(width!==measure){
      width=measure;
      lines=Bun.wrapAnsi(read().join('\n'),width,{hard:true,trim:false}).split('\n');
    }
    const limit=Math.max(1,Math.min(24,rows-9));
    offset=Math.min(offset,Math.max(0,lines.length-limit));
    return limit;
  }
  return {
    reset(){offset=width=0;lines=[];},
    scroll(key:string){
      const page=layout();
      let delta:number;
      switch(key){
        case 'up':delta=-1;break;
        case 'down':delta=1;break;
        case 'pageUp':delta=-page;break;
        case 'pageDown':delta=page;break;
        case 'home':delta=-Infinity;break;
        case 'end':delta=Infinity;break;
        default:return false;
      }
      offset=Math.max(0,Math.min(offset+delta,lines.length-page));
      return true;
    },
    render(title:string,exit:'Back'|'Close'='Back'){
      const limit=layout(),end=Math.min(offset+limit,lines.length),scroll=lines.length>limit;
      const keys=scroll?(size().columns<64?'↑↓ Scroll · ':'↑↓ Scroll · PgUp/Dn · Home/End · '):'';
      return [
        node('row',{justify:'between',children:[text(title,'strong',1),scroll && text(`${offset+1}–${end} / ${lines.length}`)]}),
        node('col',{gap:'none',children:lines.slice(offset,end).map(line=>text(line,'',1))}),
        node('row',{gap:'xs',align:'center',children:[
          text(`${keys}Esc ${exit}`,'muted',1),
          scroll && button('up','↑',offset===0,'Scroll up'),scroll && button('down','↓',end>=lines.length,'Scroll down'),
          button(exit==='Close'?'close':'enter',exit),
        ]}),
      ];
    },
  };
}
