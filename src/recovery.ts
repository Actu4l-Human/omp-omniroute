import {createHmac} from 'node:crypto';
import type {ExtensionAPI,ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import type {NativeOptions} from './native-options.ts';
import type {OperationCommand} from './operations.ts';
import type {Registration} from './registration.ts';
import {asRecord} from './gateway.ts';

const type='omniroute.recovery.v1';
const actions={
  response:'/omniroute jobs · use the original response ID to reattach',
  batch:'/omniroute jobs batches list · status requires the saved receipt',
  video:'/omniroute media video poll · use the original Fal job ID',
  lease:'/omniroute route lease status · previous ownership cannot be restored',
  health:'Last model health observation only · open the model browser to recheck',
};
export type Reference=keyof typeof actions;
interface Hint {kind:Reference;tag:string;status:string;at:number}
export interface RecoveryState {
  requests:number;unpriced:number;reportedUsd?:number;estimatedUsd?:number;
  layout?:NativeOptions['widgetMode']|'off';policy?:NativeOptions['routingPolicy'];
  fallbacks:number;hints:Hint[];
}
const statuses=new Set(['queued','pending','processing','in_queue','running','in_progress','submitted','submission_unknown','validating',
  'finalizing','completed','incomplete','cancelling','cancelled','canceled','failed','expired','active','released','invalidated',
  'ok','cooling','disabled','unavailable','unknown','blocked','saved','delivering']);
export function rememberHint(state:RecoveryState,kind:Reference,digest:string,status:string){
  if(!Object.hasOwn(actions,kind) || !/^[0-9a-f]{64}$/.test(digest) || !statuses.has(status.toLowerCase()))return false;
  const tag=digest.slice(0,16),normalized=status.toLowerCase();
  const index=state.hints.findIndex(item=>item.kind===kind && item.tag===tag);
  if(index>=0){
    const previous=state.hints[index].status;
    if(previous===normalized)return false;
    // A delayed acknowledgement or older poll cannot undo a terminal resource observation.
    if((kind==='batch' || kind==='video' || kind==='response') &&
      ['saved','completed','failed','cancelled','canceled','expired','incomplete'].includes(previous) && normalized!=='saved')return false;
    state.hints.splice(index,1);
  }
  state.hints.unshift({kind,tag,status:normalized,at:Date.now()});
  if(state.hints.length>16)state.hints.pop();
  return true;
}

export function branchRevision(ctx:ExtensionContext){
  const manager=ctx.sessionManager;
  return manager && 'branchNavigationRevision' in manager?manager.branchNavigationRevision:undefined;
}

/** A checkpoint is display evidence, never a remote handle or a permission.
 * Sign the exact bytes for this session/key/root and ignore copied fork data. */
export function recoveryJournal(pi:ExtensionAPI,provider:Registration,ctx:ExtensionContext){
  const id=ctx.sessionManager?.getSessionId?.(),base=provider.state.config.baseUrl;
  if(!id || ctx.agent?.kind!=='main' || !ctx.sessionManager.getBranch || !pi.appendEntry)return;
  const {inspection}=provider,revision=branchRevision(ctx);
  const live=()=>{
    const {config}=provider.state;
    return config.sessionRecovery && config.inspectRequests && !config.noLog && config.baseUrl===base &&
      provider.inspection===inspection && !!inspection.binding && ctx.sessionManager.getSessionId()===id &&
      branchRevision(ctx)===revision && provider.ownsSource(ctx);
  };
  const sign=(key:string,body:string)=>createHmac('sha256',key).update(JSON.stringify([type,base,id,body])).digest('hex');
  let warned=false;
  return {live,
    read(key:string):RecoveryState|undefined{
      if(!live())return;
      const branch=ctx.sessionManager.getBranch();
      for(let i=branch.length-1;i>=0;i--){
        const entry=branch[i];
        if(entry.type!=='custom' || entry.customType!==type)continue;
        const data=asRecord(entry.data),body=data?.body;
        if(typeof body==='string' && body.length<=8192 && data?.proof===sign(key,body))return JSON.parse(body) as RecoveryState;
      }
    },
    save(key:string,state:RecoveryState){
      if(!live())return;
      const {requests,unpriced,reportedUsd,estimatedUsd,layout,fallbacks,hints}=state;
      const body=JSON.stringify({requests,unpriced,reportedUsd,estimatedUsd,layout,fallbacks,hints,policy:provider.state.config.routingPolicy});
      try{pi.appendEntry(type,{body,proof:sign(key,body)});}
      catch{
        if(!warned && ctx.hasUI){warned=true;ctx.ui.notify('omniroute could not save a session checkpoint. Keep remote receipts separately.','warning');}
      }
    },
  };
}

export const recoveryCommand:OperationCommand={name:'requests recovery',noArguments:true,description:'Review this branch’s last observed spend and opaque operation references without contacting the gateway',async run(op){
  const state=op.activity?.totals(op.activityScope);
  if(!state || !op.config.sessionRecovery || op.config.noLog || !op.config.inspectRequests){
    op.notify('Session recovery needs OMNIROUTE_SESSION_RECOVERY=true, inspection on, no-log off, and a main session.','warning');return;
  }
  await op.report({title:'omniroute · session recovery',headers:['Kind','Local tag','Last known state','Observed (UTC)'],
    rows:state.hints.map(({kind,tag,status,at})=>({cells:[kind,tag,status,new Date(at).toISOString()],details:[actions[kind]]})),
    empty:'No operation references recorded in this branch.',notes:[
      `Chat requests: ${state.requests} · ${state.reportedUsd===undefined?'Reported spend unknown':`$${Number(state.reportedUsd.toPrecision(8))} reported${state.unpriced?' (known subtotal)':''}`} · Unpriced attempts recorded: ${state.unpriced} · Gateway fallbacks: ${state.fallbacks}`,
      `Layout: ${state.layout??'launch default'} · routing: ${op.config.routingPolicy}${state.policy && state.policy!==op.config.routingPolicy?` · previously ${state.policy}; current launch permissions take precedence`:''}.`,
      'Historical observations only. No polling, resubmission, lease renewal, or model turn. A local tag is not a gateway ID.',
    ]});
}};
