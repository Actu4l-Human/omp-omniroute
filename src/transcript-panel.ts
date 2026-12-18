import {signal,type UiNode} from '@oh-my-pi/pi-tui';
import {button,detailPager,node,text} from './dashboard-ui.ts';
import {stripDisplayControls} from './redaction.ts';
import type {TranscriptPage} from './sessions.ts';

export interface TranscriptPanelOptions {
  title:string;order:'asc'|'desc';cursor?:number;
  size:()=>{columns:number;rows:number};
  load:(cursor:number|undefined,signal:AbortSignal)=>Promise<TranscriptPage>;
  signal:AbortSignal;close:()=>void;
}

const MAX_PAGES=10;

/** Transcript pages and wrapped display lines belong only to this overlay. */
export function transcriptPanel(o:TranscriptPanelOptions):UiNode {
  const ac=new AbortController(),{signal:lifetime}=ac,revision=signal(0),pages:TranscriptPage[]=[];
  let index=0,loading=false,started=false,limitReached=false,error:string|undefined;
  const pager=detailPager(o.size,lines);

  function refresh(){pager.reset();revision.update(n=>n+1);}
  function abort(){ac.abort();pages.length=0;error=undefined;loading=false;refresh();}
  function finish(){
    if(lifetime.aborted)return;
    o.signal.removeEventListener('abort',abort);
    abort();
    o.close();
  }
  if(o.signal.aborted)ac.abort();
  else o.signal.addEventListener('abort',abort,{once:true});

  function lines():string[] {
    if(lifetime.aborted)return [];
    if(loading||(!pages.length&&!error))return ['Loading conversation text…'];
    if(error)return [error];
    const page=pages[index];
    if(!page)return [];
    const out:string[]=[];
    function addText(value:string|undefined){
      if(!value){out.push('  (no captured text)');return;}
      for(const line of value.split('\n'))out.push(`  ${line}`);
    }
    if(limitReached)out.push(`Page limit reached. Run the command again with --cursor ${page.nextCursor} to continue.`);
    if(!page.capturing)out.push('Capture of conversation text is disabled on the gateway (AGENT_SESSION_MESSAGES_ENABLED is off); only turns captured earlier can appear.');
    if(!page.turns.length)out.push(page.capturing?'No captured turns for this session yet.':'Capture is disabled on the gateway; no turns are available.');
    if(page.omitted>0)out.push(`${page.omitted} more turns on this page are not shown (display limit). Press N to continue after the last shown turn.`);
    for(const turn of page.turns){
      const model=[turn.provider,turn.model].filter(Boolean).join('/')||'model unknown';
      out.push(`#${turn.id} · ${turn.at??'time unknown'} · ${model} · ${turn.ok?'completed':'failed'}${turn.truncated?' · clipped by the gateway':''}`);
      out.push('You:');addText(turn.user);
      out.push('Assistant:');addText(turn.assistant);
      if(turn.tools.length)out.push(`Tools: ${turn.tools.join(', ')}`);
      out.push('');
    }
    return out;
  }

  async function load(cursor:number|undefined){
    if(lifetime.aborted||loading)return;
    error=undefined;loading=true;refresh();
    try{
      const page=await o.load(cursor,lifetime);
      if(!lifetime.aborted){index=pages.length;pages.push(page);}
    }catch(cause){
      // The transcript transport and command supply fixed messages, not gateway prose.
      if(!lifetime.aborted)error=(cause instanceof Error?stripDisplayControls(cause.message):'')||'Could not load this page.';
    }finally{
      if(!lifetime.aborted){loading=false;refresh();}
    }
  }

  function action(id:string):boolean {
    if(lifetime.aborted)return false;
    switch(id){
      case 'escape':case 'q':case 'close':finish();return true;
      case 'n':case 'right':case 'next':{
        const next=pages[index]?.nextCursor;
        if(loading||next===undefined)return true;
        if(index+1<pages.length){index++;error=undefined;refresh();}
        else if(pages.length>=MAX_PAGES){
          if(!limitReached){limitReached=true;refresh();}
        }else void load(next);
        return true;
      }
      case 'b':case 'left':case 'back':
        if(!loading && pages.length){
          if(error){error=undefined;refresh();}
          else if(index>0){index--;limitReached=false;refresh();}
        }
        return true;
      default:
        if(!pager.scroll(id))return false;
        revision.update(n=>n+1);return true;
    }
  }

  function render(){
    revision();
    if(lifetime.aborted)return [];
    if(!started){
      // Children resolve only when mounted. Start after this render, not when the factory is evaluated.
      started=true;queueMicrotask(()=>void load(o.cursor));
    }
    const [heading,body]=pager.render(o.order==='asc'?'Oldest first':'Newest first','Close');
    const page=pages[index];
    return [heading,body,
      node('row',{gap:'xs',align:'center',children:[
        text(`Page ${index+1} · ${page?.turns.length??0} turns · ↑↓ Scroll · N Next · B Back · Esc Close`,'muted',1),
        button('back','Back',loading||!page||(!error&&index===0)),
        button('next','Next',loading||page?.nextCursor===undefined),button('close','Close'),
      ]}),
    ];
  }
  return node('overlay',{key:'omniroute-transcript',role:'omp.overlay.omniroute.transcript',head:o.title,anchor:'center',size:'lg',modal:true,
    onKey:e=>e.kind!=='release'&&action(e.id),onAction:action,children:render});
}
