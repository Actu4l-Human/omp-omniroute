import type {ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import {readReportedCost} from './cost.ts';
import {credentialDigest,type Operation,type OperationHost} from './operations.ts';
import {branchRevision} from './recovery.ts';
import {containsCredential} from './redaction.ts';
import {receiptArtifact} from './receipts.ts';

export type MediaObserver=ReturnType<typeof observeMedia>;
export type MediaDelivery=NonNullable<ReturnType<MediaObserver>>;

/** The publication, not a URL or a path supplied by the gateway, attests the
 * receipt. Polling an existing video must not charge its generation again. */
export function observeMedia(host:OperationHost){
  const {provider,activity,receipts}=host;
  return (ctx:ExtensionContext,key:string,op?:Operation)=>{
    const {inspection,state}=provider,{config}=state,lifetime=inspection.diagnosticSignal;
    if(!lifetime || !activity || !receipts || !config.inspectRequests)return;
    const {cwd,modelRegistry}=ctx,revision=modelRegistry.authStorage?.credentials?.generation;
    const session=ctx.sessionManager.getSessionId(),wire=provider.wireSessionId(ctx),branch=branchRevision(ctx);
    const current=()=>!lifetime.aborted && config===provider.state.config && inspection===provider.inspection &&
      ctx.cwd===cwd && branch===branchRevision(ctx) && session===ctx.sessionManager.getSessionId() && wire===provider.wireSessionId(ctx) &&
      modelRegistry===ctx.modelRegistry && revision===modelRegistry.authStorage?.credentials?.generation && provider.ownsSource(ctx);
    const isPrivate=(value:string)=>containsCredential(value,[key,host.envKey,session,wire]);
    let reportedUsd:number|undefined;
    return {
      charge(payload:unknown){
        if(!current())return;
        reportedUsd=readReportedCost(payload);
        if(reportedUsd===undefined)return;
        if(op)op.recordCost?.(payload);else activity.operationCost(inspection,key,reportedUsd);
      },
      status(id:string,status:string){
        if(!current() || config.noLog || isPrivate(id))return;
        activity.checkpoint(key,'video',credentialDigest(key,config.baseUrl,'video:id:'+id),status);
      },
      saved(operation:'image'|'video',name:string,data:Uint8Array|{size:number;digest:string}){
        if(!current() || config.noLog || isPrivate(name))return;
        const artifact=receiptArtifact(name,data);
        if(artifact)receipts.recordScoped({lifetime,authority:activity.scope(key),current,isPrivate,revision},
          {operation,artifact,reportedUsd});
      },
    };
  };
}
