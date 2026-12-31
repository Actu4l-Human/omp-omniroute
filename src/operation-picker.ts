import type {ExtensionAPI,ExtensionUISearchSource} from '@oh-my-pi/pi-coding-agent';
import type {searchSelect as hostSearchSelect} from '@oh-my-pi/pi-coding-agent/extensibility/extensions/search-select';
import type {Operation} from './operations.ts';

export type NativeSearchSelect=typeof hostSearchSelect;
const pageSize=35;

/** Read OMP's injected root `pi.pi.searchSelect` helper without importing a private runtime subpath. */
export function readNativeSearchSelect(pi:Partial<Pick<ExtensionAPI,'pi'>>):NativeSearchSelect|undefined {
  const api=pi.pi as {searchSelect?:unknown}|undefined;
  return typeof api?.searchSelect==='function'?api.searchSelect as NativeSearchSelect:undefined;
}

/** The labels have already been redacted. Never query the gateway as the user types. */
export async function pickOperationLabel(op:Pick<Operation,'ctx'|'current'|'signal'|'notify'> & Partial<Pick<Operation,'input'>>,
  title:string,labels:string[],scope?:'private',searchSelect?:NativeSearchSelect):Promise<string|undefined>{
  const {signal,ctx:{ui}}=op;
  if(!scope && labels.length<=12)return ui.select(title,labels,{signal});
  // OMP's fallback uses ordinary select/input dialogs, so private labels must never reach it.
  const fallback=scope==='private'?undefined:searchSelect;
  if(ui.searchSelect || fallback){
    const source:ExtensionUISearchSource<number>={
      noun:'choices',placeholder:'Filter this list',debounceMs:0,
      async search(query,cursor,active){
        const offset=Number(cursor??0);
        if(!op.current() || active.aborted || !Number.isSafeInteger(offset) || offset<0)return {items:[]};
        const filter=query.trim().toLowerCase(),items:{label:string;value:number}[]=[];
        for(let index=offset;index<labels.length;index++){
          const label=labels[index];
          if(filter && !label.toLowerCase().includes(filter))continue;
          if(items.length===pageSize)return {items,next:String(index)};
          items.push({label,value:index});
        }
        return {items};
      },
    };
    const selected=ui.searchSelect?await ui.searchSelect(title,source,{signal}):await fallback?.(ui,title,source,{signal});
    return op.current() && typeof selected==='number' && Number.isSafeInteger(selected)?labels[selected]:undefined;
  }
  async function select(heading:string,rows:string[]){
    if(!scope)return ui.select(heading,rows,{signal});
    if(!process.versions.bun){
      op.notify('A local OMP picker is required for this private selection.','warning');return;
    }
    const choice=await ui.custom<string|undefined>(async(host,_theme,_keys,done)=>{
      const {privateList}=await import('./dashboard-ui.ts');
      if(!op.current()){done(undefined);return;}
      return privateList(heading,rows,()=>host.size(),done);
    },{overlay:true,signal});
    if(op.current())return choice;
  }
  if(labels.length<=pageSize)return select(title,labels);

  // Private overlays paginate without mirrored text prompts; hosts without a helper page locally too.
  const filter='Filter this list…',next='Next page',back='Previous page';
  let offset=0,matches=labels;
  while(op.current()){
    const page=matches.slice(offset,offset+pageSize).map((label,index)=>`${offset+index+1}. ${label}`);
    const actions=scope || !op.input?page:[filter,...page];
    if(offset+pageSize<matches.length)actions.push(next);
    if(offset)actions.push(back);
    const choice=await select(`${title} · ${matches.length} found`,actions);
    if(choice===undefined || !op.current() || !actions.includes(choice))return;
    if(choice===next)offset+=pageSize;
    else if(choice===back)offset-=pageSize;
    else if(choice===filter && op.input){
      const input=await op.input('Filter this list (empty resets)');
      if(input===undefined)return;
      const query=input.trim().toLowerCase();
      matches=query?labels.filter(label=>label.toLowerCase().includes(query)):labels;
      offset=0;
    }else return matches[offset+page.indexOf(choice)];
  }
}
