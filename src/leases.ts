import {randomBytes} from 'node:crypto';
import type {SimpleStreamOptions} from '@oh-my-pi/pi-ai';
import type {ExtensionAPI} from '@oh-my-pi/pi-coding-agent';
import {PROVIDER} from './catalog.ts';
import {asRecord,GatewayError,requestOperation} from './gateway.ts';
import type {OperationCommand} from './operations.ts';
import {credentialDigest} from './redaction.ts';
import {operatorKey} from './registry-guard.ts';
import type {Registration} from './registration.ts';
import {sharedOwners} from './registration-owners.ts';

type ChatFetch=NonNullable<SimpleStreamOptions['fetch']>;
interface Lease {owner:string;generation:number;expires:number;hash:string;model:string;conflict?:boolean;}
// diagnosticSignal is unique to the actual session binding. A switch, /clear,
// wire reset or detach aborts it; a transcript ID alone never grants a lease.
const leases=sharedOwners('exclusive-leases',()=>new WeakMap<AbortSignal,Lease>());
const reloadLeases=sharedOwners('exclusive-leases-reload',()=>new WeakMap<object,{hold:Lease;baseUrl:string;at:number}>());
const reloadLeaseTtlMs=30_000;
function forget(signal:AbortSignal){leases.delete(signal);}
function active(signal:AbortSignal){
  const hold=leases.get(signal);
  if(!hold || !signal.aborted && hold.expires>Date.now())return hold;
  forget(signal);
}

/** Restore an exclusive lease parked across an OMP 19.8.15 extension hot-reload (`reason: 'reload'`). */
export function restoreReloadLease(manager:object|undefined,signal:AbortSignal|undefined,baseUrl:string,enabled:boolean):void {
  if(!manager || !signal || signal.aborted)return;
  const saved=reloadLeases.get(manager);
  if(!saved)return;
  reloadLeases.delete(manager);
  if(enabled && Date.now()-saved.at<reloadLeaseTtlMs && saved.hold.expires>Date.now() && saved.baseUrl===baseUrl){
    leases.set(signal,saved.hold);
  }
}

/** Only inject a fence after OMP has chosen the actual bearer for this POST. */
export function wrapLeaseFetch(base:ChatFetch,signal:AbortSignal|undefined,baseUrl:string,model:string):ChatFetch {
  const hold=signal && active(signal);
  const wrapped:ChatFetch=async(input,init)=>{
    const request=input instanceof Request?input:undefined;
    const url=request?.url??String(input);
    const headers=new Headers(init?.headers??request?.headers);
    if(headers.has('X-OmniRoute-Lease-Owner') || headers.has('X-OmniRoute-Lease-Generation'))
      throw new GatewayError('omniroute lease headers must come from the active reservation.','config');
    if(!hold || !signal)return base(input,init);
    if(hold.conflict)throw new GatewayError('Check /omniroute route lease status before retrying this lease.','cancelled');
    const bearer=/^Bearer\s+(.+)$/i.exec(headers.get('authorization')??'')?.[1];
    if(active(signal)!==hold || (init?.method??request?.method)?.toUpperCase()!=='POST' || hold.model!==model ||
      !['/chat/completions','/responses','/messages'].some(path=>url===baseUrl+path) ||
      !bearer || hold.hash!==credentialDigest(bearer,baseUrl,'lease')){
      throw new GatewayError('omniroute lease does not match this request. Release or acquire a new lease.','cancelled');
    }
    headers.set('X-OmniRoute-Lease-Owner',hold.owner);
    headers.set('X-OmniRoute-Lease-Generation',String(hold.generation));
    const response=await base(input,{...init,headers});
    if(response.status===409)hold.conflict=true;
    return response;
  };
  if(base.preconnect)wrapped.preconnect=base.preconnect;
  return wrapped;
}

const actions=['acquire','status','renew','release'];
export const leaseCommand:OperationCommand={
  name:'route lease',description:'Reserve an exclusive upstream connection: /omniroute route lease acquire | status | renew | release',
  complete:prefix=>actions.filter(value=>value.startsWith(prefix)),
  async run(op,args){
    const action=args.trim()||'status',signal=op.signal;
    if(!actions.includes(action)){op.notify('Usage: /omniroute route lease acquire | status | renew | release','warning');return;}
    const hold=active(signal),hash=op.hash('lease');
    if(hold && hold.hash!==hash){forget(signal);op.notify('The key changed. The previous lease cannot be reused; it will expire at the gateway.','warning');return;}
    if(!hold && action!=='acquire'){op.notify('No active exclusive lease in this session. Select an omniroute model and use /omniroute route lease acquire.');return;}
    if(hold && action==='acquire'){op.notify('An exclusive lease is already active. Release it before acquiring another.','warning');return;}
    const selected=()=>{
      const row=op.ctx.models.current();
      return row?.provider===PROVIDER && row.baseUrl===op.config.baseUrl && (row.kind??'chat')==='chat' &&
        op.catalog.metadata.get(row.id)?.kind==='chat' && op.catalogCurrent()?row.id:undefined;
    };
    const model=hold?.model??selected();
    if(!model){op.notify('Select a current omniroute chat model and refresh its catalog before acquisition.','warning');return;}
    const scope=action==='acquire'?'Reserve one eligible connection for this session and model. Quota preflight may incur charges. Requires lease:exclusive. No automatic renewals. Closing OMP requests release; abandoned leases expire at the gateway.':
      action==='renew'?'Extend the exclusive reservation.':action==='release'?'Return the reserved connection to the gateway.':'Check the current reservation without renewing it.';
    if(!await op.confirm(`omniroute · ${action} exclusive lease?`,`${op.safe(model)}\n${scope}`))return;
    if(active(signal)!==hold || !hold && selected()!==model){op.notify('The model or lease changed. No request sent.','warning');return;}
    const owner=hold?.owner??'vlo_'+randomBytes(32).toString('base64url');
    const body=hold?{action,generation:hold.generation,...(action==='release'?{reason:'CLIENT_CANCELLED'}:{})}:{action,model};
    let result;
    try {result=asRecord(await op.lease(owner,body));}
    catch(error){
      if(!(error instanceof GatewayError))throw error;
      switch(error.serviceCode){
        case 'LEASE_FENCE_STALE':
          forget(signal);op.notify('This lease generation is stale. Select the desired model and acquire a new lease.','warning');return;
        case 'LEASE_SCOPE_REQUIRED':case 'LEASE_KEY_CONFIGURATION_INVALID':
          op.notify('This key needs lease:exclusive and an explicit set of allowed connections at the gateway.','warning');return;
        case 'LEASE_CAPACITY_UNAVAILABLE':case 'LEASE_NO_ELIGIBLE_CONNECTION':case 'LEASE_ELIGIBILITY_UNAVAILABLE':
          op.notify('No eligible connection is available for this reservation. No retry was attempted.','warning');return;
      }
      if(error.status===undefined){
        if(hold)hold.conflict=true;
        op.notify(hold?'Lease action not confirmed. Check /omniroute route lease status before retrying.':
          'Lease acquisition not confirmed. A reservation may still exist until gateway expiry. No retry was made.','warning');
        return;
      }
      throw error;
    }
    if(!op.current() || active(signal)!==hold)return;
    const generation=result?.generation,expires=typeof result?.expiresAt==='string'?Date.parse(result.expiresAt):NaN;
    if(!result || typeof generation!=='number' || !Number.isSafeInteger(generation) || generation<=0 || hold && hold.generation!==generation){
      forget(signal);op.notify('Unconfirmed lease generation; no fence retained. Check the gateway before retrying.','warning');return;
    }
    if(typeof result.state==='string')op.checkpoint?.('lease',op.hash(`lease:${owner}`),result.state);
    if(result.state!=='ACTIVE' || !(expires>Date.now())){
      forget(signal);
      if(result.state==='RELEASED' || result.state==='EXPIRED' || result.state==='INVALIDATED')op.notify(`Exclusive lease ${result.state.toLowerCase()}.`);
      else op.notify('The gateway did not confirm an active lease. No fence retained.','warning');
      return;
    }
    leases.set(signal,{owner,generation,model,hash,expires});
    op.notify(`Exclusive lease · ${op.safe(model)} · expires ${new Date(expires).toISOString()}. Use /omniroute route lease renew or release.`);
  },
};

/** Release while still attached. Once ownership is lost, server expiry is safer than a stale POST. */
export function registerLeaseExit(pi:ExtensionAPI,provider:Registration,fetchImpl:typeof fetch){
  pi.on('session_shutdown',(event,ctx)=>{
    if((event as {reason?:string}|undefined)?.reason!=='reload' || !ctx?.sessionManager)return;
    const signal=provider.inspection.diagnosticSignal,hold=signal && active(signal);
    if(!signal || !hold || !provider.ownsSource(ctx))return;
    reloadLeases.set(ctx.sessionManager,{hold:{...hold},baseUrl:provider.state.config.baseUrl,at:Date.now()});
    forget(signal);
  });
  pi.on('session_start',(_event,ctx)=>{
    if(ctx?.sessionManager && provider.ownsSource(ctx)){
      restoreReloadLease(ctx.sessionManager,provider.inspection.diagnosticSignal,provider.state.config.baseUrl,provider.state.config.leases);
    }
  });
  pi.on('session_clear',(_event,ctx)=>{if(ctx?.sessionManager)reloadLeases.delete(ctx.sessionManager);});
  pi.on('session_switch',(_event,ctx)=>{if(ctx?.sessionManager)reloadLeases.delete(ctx.sessionManager);});
  pi.on('session_before_shutdown',async(_event,ctx)=>{
    const signal=provider.inspection.diagnosticSignal,hold=signal && active(signal);
    if(!signal || !hold || !provider.ownsSource(ctx))return;
    const deadline=AbortSignal.any([signal,AbortSignal.timeout(1500)]);
    const {config}=provider.state;
    try {
      const wire=provider.wireSessionId(ctx);
      const key=await operatorKey(ctx.modelRegistry,wire,deadline);
      if(!key || !provider.ownsSource(ctx) || active(signal)!==hold || wire!==provider.wireSessionId(ctx) ||
          hold.hash!==credentialDigest(key,config.baseUrl,'lease'))return;
      await requestOperation(config,key,fetchImpl,'session-leases',{method:'POST',timeoutMs:1500,
        body:{action:'release',reason:'OWNER_EXIT',generation:hold.generation}},deadline,hold.owner);
      forget(signal);
    }catch{ /* No resubmission on exit. The reservation carries a gateway TTL. */ }
  });
}
