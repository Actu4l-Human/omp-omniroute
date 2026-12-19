import type {Operation} from './operations.ts';

const pageSize=35;

/** The labels have already been redacted. Never query the gateway as the user types. */
export async function pickOperationLabel(op:Pick<Operation,'ctx'|'current'|'signal'|'notify'> & Partial<Pick<Operation,'input'>>,
  title:string,labels:string[],scope?:'private'):Promise<string|undefined>{
  const {signal,ctx:{ui}}=op;
  if(!scope && labels.length<=12)return ui.select(title,labels,{signal});
  if('searchSelect' in ui && typeof ui.searchSelect==='function'){
    const selected=await ui.searchSelect(title,{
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
    },{signal});
    return op.current() && typeof selected==='number' && Number.isSafeInteger(selected)?labels[selected]:undefined;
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

  // Prefix data rows so even a gateway label identical to a control is unambiguous.
  const filter='Filter this list…',next='Next page',back='Previous page';
  let offset=0,matches=labels;
  while(op.current()){
    const page=matches.slice(offset,offset+pageSize).map((label,index)=>`${offset+index+1}. ${label}`);
    // Basic OMP selectors also filter *their current page* as the user
    // types. Keep full-list search visible before the first data row.
    // Never fall through to a potentially mirrored text prompt for a private selector.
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
