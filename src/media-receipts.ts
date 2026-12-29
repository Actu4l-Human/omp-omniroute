import type {ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import {readReportedCost} from './cost.ts';
import {headerUsd} from './media-billing.ts';
import type {Operation,OperationHost} from './operations.ts';
import {branchRevision} from './recovery.ts';
import {containsCredential,credentialDigest} from './redaction.ts';
import {receiptArtifact,type ReceiptArtifact} from './receipts.ts';
import type {GatewayHints} from './telemetry.ts';

export type MediaObserver=ReturnType<typeof observeMedia>;
export type MediaDelivery=NonNullable<ReturnType<MediaObserver>>;

/** Only publication attests a local artifact. A reply can still carry cost
 * evidence when delivery fails. Polling must not charge generation again. */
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
    let reportedUsd:number|undefined,hints:GatewayHints|undefined;
    const record=(operation:'image'|'video',artifact?:ReceiptArtifact)=>{
      receipts.recordScoped({lifetime,authority:activity.scope(key),current,isPrivate,revision},
        {operation,artifact,reportedUsd,hints,outcome:artifact?'completed':'received'});
    };
    return {
      charge(payload:unknown,videoHeaders?:Headers){
        if(!current())return;
        reportedUsd=readReportedCost(payload);
        if(reportedUsd!==undefined){
          if(op)op.recordCost?.(payload);else activity.operationCost(inspection,key,reportedUsd);
        }else if(videoHeaders && !config.noLog && videoHeaders.get('x-omniroute-cost-status')!=='unknown'){
          // Video uses computed route pricing. A zero header can mean unpriced.
          const gatewayCostHeaderUsd=headerUsd(videoHeaders.get('x-omniroute-response-cost'));
          if(gatewayCostHeaderUsd!==undefined)hints={gatewayCostHeaderUsd};
        }
      },
      undelivered(){
        if(!config.noLog && current() && (reportedUsd!==undefined || hints))record('video');
      },
      status(id:string,status:string){
        if(!current() || config.noLog || isPrivate(id))return;
        activity.checkpoint(key,'video',credentialDigest(key,config.baseUrl,'video:id:'+id),status);
      },
      saved(operation:'image'|'video',name:string,data:Uint8Array|{size:number;digest:string}){
        if(!current() || config.noLog || isPrivate(name))return;
        const artifact=receiptArtifact(name,data);
        if(artifact)record(operation,artifact);
      },
    };
  };
}
