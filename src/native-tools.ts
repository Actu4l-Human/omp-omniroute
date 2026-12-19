import type {ExtensionAPI} from '@oh-my-pi/pi-coding-agent';
import type {FeatureOptions} from './catalog.ts';
import {nativeTextLimit,type NativeAction,type NativeCall,type NativeField} from './native-api.ts';
import {runOperation,type OperationHost,type OperationReport} from './operations.ts';
import {inspectionActions} from './preflight.ts';
import {imageEditDescriptor,videoDescriptor} from './media-descriptors.ts';
import {ToolVisibility} from './tool-visibility.ts';

export interface ToolDetails {
  state:'Running'|'Completed'|'Queued'|'Not completed';
  elapsedMs:number;
  cost:string;
  stage?:string;
}
type Descriptor=Omit<NativeAction,'run'>;
type Schema=ReturnType<ExtensionAPI['zod']['unknown']>;
interface ToolBinding {
  visibility?:ToolVisibility;
  connect(host:OperationHost,media:readonly NativeAction[]):void;
}

function parameters(z:ExtensionAPI['zod'],action:Descriptor,background:boolean){
  const fields:Record<string,NativeField>=background && action.background?{...action.fields,
    background:{type:'boolean',optional:true,description:'Request a native background job after one-time approval; local cancellation may not stop the remote charge.'}}:action.fields;
  const shape:Record<string,Schema>={};
  for(const [name,field] of Object.entries(fields)){
    const choices=field.enum;
    let value:Schema=choices?.length?z.enum([choices[0],...choices.slice(1)]):
      field.type==='strings'?z.array(z.string().min(1).max(1024)):field.type==='integers'?z.array(z.number().int()):
      field.type==='boolean'?z.boolean():field.type==='integer'?z.number().int():field.type==='number'?z.number():z.string();
    if(!choices && field.type!=='boolean'){
      if(field.min!==undefined)value=value.min(field.min);
      else if(field.type==='string')value=value.min(1);
      if(field.max!==undefined)value=value.max(field.max);
      else if(field.type==='string')value=value.max(16384);
      else if(field.type==='strings'||field.type==='integers')value=value.max(256);
    }
    value=value.describe(field.description);
    shape[name]=field.optional?value.optional():value;
  }
  return z.object(shape).strict();
}

function responseText(report:OperationReport){
  const {headers,rows,notes=[],empty}=report;
  const lines=[report.title,headers.join(' · ')];
  for(const row of rows.slice(0,25))lines.push(row.cells.join(' · '),...(row.details??[]).slice(0,3));
  if(rows.length>25)lines.push('First 25 results only.');
  if(!rows.length && empty)lines.push(empty);
  return [...lines,...notes.slice(0,8)].join('\n').slice(0,nativeTextLimit);
}

/** Register descriptors before OMP snapshots discovery, even on first login.
 * Binding later installs only this extension instance's live command services. */
export async function registerNativeTools(pi:ExtensionAPI,flags:FeatureOptions,services:readonly NativeAction[]):Promise<ToolBinding|undefined>{
  if(flags.nativeTools==='off')return;
  const approved=flags.nativeTools==='approved';
  const actions=new Map([...inspectionActions,...(approved?services:[])].map(action=>[action.name,action]));
  const descriptors:Descriptor[]=[...actions.values()];
  if(approved && flags.imageEdit)descriptors.push(imageEditDescriptor);
  if(approved && flags.video)descriptors.push(videoDescriptor);
  const rendering=process.versions.bun?await import('./tool-card.ts'):undefined;
  const card=rendering?.toolCard,remember=rendering?.registerLocalToolPresenter(pi);
  let host:OperationHost|undefined;
  for(const descriptor of descriptors){
    const {name,label,description,access}=descriptor;
    const schema=parameters(pi.zod,descriptor,flags.backgroundJobs);
    const paid=access==='paid';
    pi.registerTool<typeof schema,ToolDetails>({name,label:`omniroute · ${label}`,loadMode:'discoverable',approval:paid?'write':'read',
      description:description+(paid?' Requires one-time operator consent in the main TUI. Never include credentials or session history.':''),
      parameters:schema,strict:false,
      ...(card?{renderCall:()=>undefined,renderResult:(result,options)=>{
        const first=result.content[0];
        return card(label,result.details,options.expanded,options.isPartial?undefined:first?.type==='text'?first.text:undefined);
      }}:{}),
      async execute(_id,params,signal,update,ctx){
        const start=performance.now();
        let charge:number|undefined;
        let callAccess=access;
        const result=(state:ToolDetails['state'],message:string,stage?:string)=>({
          content:[{type:'text' as const,text:message}],isError:state==='Not completed',
          details:{state,elapsedMs:Math.max(0,Math.round(performance.now()-start)),cost:paid?
            charge===undefined?'Charge not reported':`Reported $${Number(charge.toPrecision(8))}`:callAccess==='local'?'Local only':'Metadata only',stage},
        });
        const action=actions.get(name);
        if(!action || !host)return result('Not completed','Sign in using /login omniroute before invoking this tool.');
        if(signal?.aborted)return result('Not completed','Operation cancelled.');
        let message='',failed=false,queued=false,submitted=false;
        let localReport:OperationReport|undefined;
        const invalid='Invalid omniroute arguments. Supply only the documented fields and no credentials.';
        try{
          const checked=schema.safeParse(params);
          if(!checked.success || Object.keys(params).some(key=>!Object.hasOwn(checked.data,key)))return result('Not completed',invalid);
          const values=checked.data as Record<string,unknown>;
          const proposal=JSON.stringify(values,null,2);
          if(proposal.length>30720 || /[\p{Cf}\u2028\u2029]/u.test(proposal))return result('Not completed',invalid);
          // A later mutation of the model's args must not change an approved operation.
          const input=JSON.parse(proposal) as Record<string,unknown>;
          const background=input.background===true;
          delete input.background;
          if(name==='omniroute_models' && input.source==='gateway')callAccess='metadata';
          const tool:NativeCall={access:callAccess,proposal,
            notify(text,level){
              localReport=undefined;
              if(level!=='info'){failed=true;message=text.slice(0,1024);}
              else if(!failed)message=text.slice(0,2048);
            },
            report(report){
              if(failed)return;
              message=responseText(report);
              if(callAccess==='local' && message.length<nativeTextLimit)localReport=report;
            },
            submitted(){submitted=true;},
            charge(usd){charge=(charge??0)+usd;},
            progress(stage){
              try{update?.(result('Running',stage,stage));}catch{/* A renderer cannot interrupt an approved request. */}
            },
            queued(id){queued=true;message=`Started proc://${id}. Do not resubmit. Cancelling local work may not cancel the remote operation.`;},
          };
          tool.progress('Checking access');
          await runOperation({...host,ctx},op=>action.run(op,input),{tool,signal,background});
        }catch{return result('Not completed','The operation could not be confirmed. Check its status before any retry.');}
        if(signal?.aborted && !queued)return result('Not completed',submitted?
          'Interrupted after submission. Remote work may continue; do not resubmit without checking.':
          paid?'Interrupted. No billable request sent.':'Operation cancelled.');
        const final=result(failed || !message?'Not completed':queued?'Queued':'Completed',message||'No completion receipt. Check before trying again.');
        if(localReport && !paid && callAccess==='local' && final.details.state==='Completed')remember?.(name,final.details,localReport,_id);
        return final;
      },
    });
  }
  return {
    visibility:typeof pi.getActiveTools==='function' && typeof pi.setActiveTools==='function'?new ToolVisibility(pi,descriptors):undefined,
    connect(active,media){host=active;for(const action of media)actions.set(action.name,action);},
  };
}
