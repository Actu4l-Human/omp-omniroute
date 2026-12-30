import type {ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import type {Catalog,Config,OmniRouteModel} from './catalog.ts';
import type {ModelOverride} from './overrides.ts';
import {reviewedMessagesRoute,reviewedResponsesRoute} from './model-metadata.ts';
import {asRecord} from './gateway.ts';
import type {LocalStore} from './local-store.ts';
import {containsCredential,credentialDigest} from './redaction.ts';

/** The SDK's ambient compaction fetch bypasses the chat stream hook; only a private, confirmed operation may use this. */
export function eligibleRemoteCompaction(config:Config,id:string,original:Record<string,unknown>,
  api:string,version:ModelOverride['remote_compaction']):ModelOverride['remote_compaction']{
  if(config.remoteCompaction===true && version && api==='openai-responses' && !config.noLog && !config.bypassCache &&
    !config.bypassMemory && !config.leases && config.compression===undefined && reviewedResponsesRoute(id,original))return version;
}

/** Anthropic on-demand compaction (`compact-2026-09-04`) flows through `ProviderHooks.stream`, unlike OpenAI's ambient fetch. */
export function eligibleAnthropicServerCompaction(id:string,original:Record<string,unknown>,
  api:string,enabled:ModelOverride['server_compaction']):boolean {
  if(enabled!==true || api!=='anthropic-messages' || !reviewedMessagesRoute(id,original))return false;
  const match=/^claude-(\w+)-(\d+)(?:[.-](\d{1,2})(?:-|$)|-|$)/.exec(id.slice(id.lastIndexOf('/')+1));
  if(!match)return false;
  const [,family,major,minor]=match;
  const generation=Number(major)*100+Number(minor??0);
  if(family==='opus' || family==='sonnet')return generation>=406;
  if(family==='fable' || family==='mythos')return generation>=500;
  return family==='haiku' && generation>=505;
}

export interface ModelPolicyHost {
  baseUrl:string;
  key:(signal:AbortSignal)=>Promise<string|undefined>;
  refresh:()=>Promise<boolean>;
  current?:()=>boolean;
}
type Property='contextPromotionTarget'|'compactionModel'|'maxContextWindow';
type Choice={id:string;field:Property;value:string|number};
type Entry=Choice & {proof:string};
const fields:Property[]=['contextPromotionTarget','compactionModel','maxContextWindow'];
const exact=/^[a-z0-9][a-z0-9_.-]*(?:\/[a-z0-9][a-z0-9_.-]*)*$/i;
const prefix='omniroute/';
const identity=({id,field,value}:Choice)=>JSON.stringify(['model-policy',id,field,value]);
function saved(value:unknown){
  const entries:Entry[]=[];
  if(Array.isArray(value))for(const raw of value.slice(0,256)){
    const item=asRecord(raw);
    if(!item || typeof item.id!=='string' || item.id.length>300 || !exact.test(item.id) || typeof item.proof!=='string' || !/^[a-f0-9]{64}$/.test(item.proof))continue;
    const field=fields.find(name=>name===item.field);
    if(!field || !(typeof item.value==='string' && item.value.length<=320 || typeof item.value==='number'))continue;
    entries.push({id:item.id,field,value:item.value,proof:item.proof});
  }
  return entries;
}
function validMaximum(catalog:Catalog,model:OmniRouteModel,limit:number){
  const meta=catalog.metadata.get(model.id),tiers=meta?.gatewayWindows;
  return !(!meta?.limits || !Number.isSafeInteger(limit) || limit<=model.contextWindow || limit>2147483647 ||
    !meta.limits.contextLength && !meta.limits.maxInputTokens || meta.limits.maxInputTokens && limit>meta.limits.maxInputTokens ||
    tiers?.maximum && limit>tiers.maximum || tiers?.total && limit>tiers.total);
}
function assignMaximum(catalog:Catalog,model:OmniRouteModel,limit:number){
  if(!validMaximum(catalog,model,limit))return false;
  const meta=catalog.metadata.get(model.id)!;
  model.maxContextWindow=limit;
  model.maxTokens=Math.min(meta.limits!.maxOutputTokens??2048,limit);
  return true;
}
function eligible(source:OmniRouteModel,target:OmniRouteModel,field:Property,catalog:Catalog){
  if(source.kind!=='chat' || target.kind!=='chat' || source.id===target.id || !exact.test(target.id) || target.id.startsWith(prefix) ||
    target.supportsTools===false || catalog.metadata.has(prefix+target.id))return false;
  const limits=catalog.metadata.get(target.id)?.limits;
  if(!limits?.maxInputTokens && !limits?.contextLength)return false;
  // OMP checks the destination's fitted window against the session at promotion time.
  return field==='compactionModel' || (target.maxContextWindow??target.contextWindow)>source.contextWindow &&
    source.input.every(kind=>target.input.includes(kind));
}

/** Project only native OMP policy. Never run a side prompt, mutate host settings,
 * or make a rejected or missing model into a fallback. */
export function projectModelPolicy(catalog:Catalog,choices:readonly Choice[]=[]){
  const indexed=new Map(catalog.models.filter(row=>row.kind==='chat').map(row=>[row.id,row]));
  const pending:Choice[]=[];
  for(const choice of choices){
    if(choice.field!=='maxContextWindow' || typeof choice.value!=='number')continue;
    const source=indexed.get(choice.id);
    if(source)assignMaximum(catalog,source,choice.value);
  }
  for(const row of indexed.values()){
    const override=catalog.metadata.get(row.id)?.appliedOverrides;
    if(override?.max_context_window!==undefined)assignMaximum(catalog,row,override.max_context_window);
    const limits=catalog.metadata.get(row.id)?.limits;
    if(limits)limits.maxTokens=row.maxTokens;
    if(!override)continue;
    if(override.context_promotion_target)pending.push({id:row.id,field:'contextPromotionTarget',value:override.context_promotion_target});
    if(override.compaction_model)pending.push({id:row.id,field:'compactionModel',value:override.compaction_model});
  }
  for(const item of choices)if(item.field!=='maxContextWindow')pending.push(item);
  const edges=new Map<string,string[]>();
  for(const {id,field,value} of pending){
    if(field==='maxContextWindow' || typeof value!=='string' || !value.startsWith(prefix))continue;
    const source=indexed.get(id),target=indexed.get(value.slice(prefix.length));
    if(!source || !target || !eligible(source,target,field,catalog) || source[field])continue;
    source[field]=value;
    const outgoing=edges.get(id)??[];outgoing.push(target.id);edges.set(id,outgoing);
  }
  for(const [id,next] of edges){
    const seen=new Set<string>(),stack=next.slice();
    while(stack.length){
      const node=stack.pop()!;
      if(node===id){
        const row=indexed.get(id)!;
        delete row.contextPromotionTarget;delete row.compactionModel;break;
      }
      if(seen.has(node))continue;
      seen.add(node);const children=edges.get(node);if(children)stack.push(...children);
    }
  }
}

export async function applyModelPolicy(catalog:Catalog,store:LocalStore,key:string,baseUrl:string,restrictOnly=false){
  const entries=saved(await store.read('model-policy').catch(()=>undefined)).filter(entry=>
    credentialDigest(key,baseUrl,identity(entry))===entry.proof && !containsCredential(identity(entry),[key]));
  if(!entries.length)return;
  if(restrictOnly){
    const limits=new Map<string,number>();
    for(const entry of entries)if(entry.field==='maxContextWindow' && typeof entry.value==='number')limits.set(entry.id,entry.value);
    for(const row of catalog.models){
      const cap=limits.get(row.id);
      if(row.kind!=='chat' || !cap || !row.maxContextWindow || cap>=row.maxContextWindow)continue;
      const meta=catalog.metadata.get(row.id),file=meta?.appliedOverrides?.max_context_window;
      if(!meta?.limits || file!==undefined && row.maxContextWindow===file && validMaximum(catalog,row,file))continue;
      if(assignMaximum(catalog,row,cap))meta.limits.maxTokens=row.maxTokens;
    }
    return;
  }
  for(const row of catalog.models){delete row.contextPromotionTarget;delete row.compactionModel;}
  projectModelPolicy(catalog,entries);
}

export async function editModelPolicy(ctx:ExtensionContext,id:string,catalog:Catalog,store:LocalStore,host:ModelPolicyHost,signal:AbortSignal){
  const live=()=>!signal.aborted && ctx.mode==='tui' && ctx.hasUI && ctx.agent?.kind==='main' && ctx.isIdle() && host.current?.()!==false;
  const source=catalog.models.find(row=>row.id===id && row.kind==='chat');
  if(!source || !store.update || !live())return;
  const key=await host.key(signal);
  if(!key || !live() || !exact.test(id) || containsCredential(id,[key]))return;
  const actions=['Promotion target','Compaction model','Verified extended window','Clear browser preferences'];
  const action=await ctx.ui.select(`Context policy · ${id}`,actions,{signal});
  if(!action || !live() || !actions.includes(action))return;
  const field=fields[actions.indexOf(action)];
  let value:string|number|undefined;
  if(field==='maxContextWindow'){
    const file=catalog.metadata.get(id)?.appliedOverrides?.max_context_window;
    if(file!==undefined && validMaximum(catalog,source,file)){
      ctx.ui.notify('The exact-ID file override sets this maximum. Change it there first.','warning');return;
    }
    const answer=await ctx.ui.input('Verified maximum context (tokens)',String(source.maxContextWindow??source.contextWindow),{signal});
    if(!answer || !live())return;
    if(!/^\d+$/.test(answer) || !assignMaximum(catalog,{...source},Number(answer))){ctx.ui.notify('Choose a verified larger window within the input limit.','warning');return;}
    value=Number(answer);
  }else if(field){
    const targets=catalog.models.filter(row=>eligible(source,row,field,catalog) && !containsCredential(row.id,[key])).map(row=>prefix+row.id);
    if(!targets.length){ctx.ui.notify('No compatible target in the current catalog.','info');return;}
    value=await ctx.ui.select(action,targets,{signal});
    if(!value || !targets.includes(value) || !live())return;
  }
  const change=field && value!==undefined?{id,field,value}:undefined;
  const details=`${id} · ${action}${value!==undefined?`: ${value}`:''}. OMP may send conversation history to these models and incur charges. `+
    'Only this profile, gateway and key are updated. OMP caches model metadata across keys during outages. File overrides take priority; this is not access control.';
  if(await ctx.ui.confirm('Save native context settings?',details,{initialIndex:1,timeout:60000,signal})!==true || !live() ||
    await host.key(signal)!==key || !live())return;
  const proof=(entry:Choice)=>credentialDigest(key,host.baseUrl,identity(entry));
  let applied=false;
  await store.update('model-policy',raw=>{
    if(!live())return raw;
    const entries=saved(raw).filter(row=>row.id!==id || change && row.field!==field || row.proof!==proof(row));
    if(change)entries.unshift({...change,proof:proof(change)});
    applied=true;return entries.slice(0,256);
  });
  if(!applied || !live())return;
  const refreshed=await host.refresh();
  ctx.ui.notify(refreshed?'Context preferences saved. Inspect the refreshed mapping for eligible targets.':'Preferences saved; /omniroute status refresh is still needed.',refreshed?'info':'warning');
}
