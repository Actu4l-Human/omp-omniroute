import type {ExtensionUIDialogOptions} from '@oh-my-pi/pi-coding-agent';
import type {ExtensionUISearchSource,SearchSelectHost} from '@oh-my-pi/pi-coding-agent/extensibility/extensions/search-select';
import type {Operation} from './operations.ts';

const pageSize=35;
type NativeSearchSelect=<T>(ui:SearchSelectHost,title:string,source:ExtensionUISearchSource<T>,dialogOptions?:ExtensionUIDialogOptions)=>Promise<T|undefined>;
let nativeHelper:Promise<NativeSearchSelect|undefined>|undefined;

/** Load OMP's native `searchSelect()` helper on Bun hosts without breaking plain Node unit tests. */
export function loadNativeSearchSelect():Promise<NativeSearchSelect|undefined> {
  if(!process.versions.bun)return Promise.resolve(undefined);
  return nativeHelper??=import('@oh-my-pi/pi-coding-agent/extensibility/extensions/search-select')
    .then(mod=>typeof mod.searchSelect==='function'?mod.searchSelect:undefined)
    .catch((error:unknown)=>{
      if((error as NodeJS.ErrnoException)?.code==='ERR_MODULE_NOT_FOUND')return undefined;
      throw error;
    });
}

export function searchSelectHost(
  ui:Pick<Operation['ctx']['ui'],'select'> & Partial<Pick<Operation['ctx']['ui'],'searchSelect'|'input'|'notify'|'setStatus'>>,
  inputFallback?:(title:string,placeholder?:string)=>Promise<string|undefined>,
):SearchSelectHost {
  return {
    ...(typeof ui.searchSelect==='function'?{searchSelect:ui.searchSelect.bind(ui)}:{}),
    select:(title,options,dialogOptions)=>ui.select(title,options,dialogOptions),
    input:(title,placeholder,dialogOptions)=>typeof ui.input==='function'
      ?ui.input(title,placeholder,dialogOptions)
      :inputFallback?inputFallback(title,placeholder):Promise.resolve(undefined),
    notify:(message,type)=>{ui.notify?.(message,type);},
    setStatus:(key,text)=>{ui.setStatus?.(key,text);},
  };
}

/** The labels have already been redacted. Never query the gateway as the user types. */
export async function pickOperationLabel(op:Pick<Operation,'ctx'|'current'|'signal'|'notify'> & Partial<Pick<Operation,'input'>>,
  title:string,labels:string[],scope?:'private'):Promise<string|undefined>{
  const {signal,ctx:{ui}}=op;
  if(!scope && labels.length<=12)return ui.select(title,labels,{signal});
  const source:ExtensionUISearchSource<number>={
    noun:'choices',placeholder:'Filter this list',debounceMs:0,
    async search(query:string,cursor:string|undefined,active:AbortSignal){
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
  if('searchSelect' in ui && typeof ui.searchSelect==='function'){
    const selected=await ui.searchSelect(title,source,{signal});
    return op.current() && typeof selected==='number' && Number.isSafeInteger(selected)?labels[selected]:undefined;
  }
  // Non-private hosts without live searchSelect delegate to OMP's native searchSelect() helper.
  if(!scope){
    const helper=await loadNativeSearchSelect();
    if(helper){
      const selected=await helper(searchSelectHost(ui,op.input),title,source,{signal});
      return op.current() && typeof selected==='number' && Number.isSafeInteger(selected)?labels[selected]:undefined;
    }
  }
  async function select(heading:string,rows:string[]){
    if(!scope)return ui.select(heading,rows,{signal});
    if(typeof ui.custom!=='function' || !process.versions.bun){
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

  // Private overlays (and plain Node tests without Bun SDK) paginate locally without mirrored text prompts.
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
