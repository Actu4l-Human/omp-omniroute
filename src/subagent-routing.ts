import type {ExtensionAPI,ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import type {Activity} from './activity.ts';
import {PROVIDER,type Catalog,type Config} from './catalog.ts';
import {catalogAccepted} from './catalog-acceptance.ts';
import type {Operation,OperationCommand} from './operations.ts';
import {currentAuthority} from './session-access.ts';
import {contextEvidence,exactHostModel,preservesWireId} from './model-diagnostics.ts';
import {contextFitter,type FitContextWindow} from './model-windows.ts';
import type {Registration} from './registration.ts';
import {describeRoles,displayModelId,roleModelEligible,roleSettings} from './role-diagnostics.ts';
import type {UsageInsights} from './usage-insights.ts';

interface Selection {
  role:string;
  patterns:string[];
  ctx:ExtensionContext;
  config:Config;
  catalog:Catalog;
  allowed:(id:string)=>boolean;
  fit?:FitContextWindow;
  signals:ReturnType<UsageInsights['signals']>;
  stats:ReturnType<Activity['models']>;
}
type Candidate={id:string;selector:string;rate?:number;latency?:number;window?:number;subscription:boolean};
const rationale={manual:'OMP selection unchanged',balanced:'role order, then approved alternatives',
  economy:'estimated USD per million input + output token pair',performance:'median completion time with at least three samples',
  'quota-aware':'exclude confirmed exhausted routes', 'context-aware':'verified capacity for the estimated parent context',
  'subscription-first':'operator-confirmed subscription models first',strict:'exact approved role models with verified capabilities only'};

const manualEffort='On OMP 19.8.16+, manual changes can exceed both the parent cap and task.maxEffort and survive revival.';
export const subagentEffortCaveat=`With task.capEffortAtParent on, OMP caps subagent effort at the parent’s effective level when known for automatic and agent-initiated choices. Parent off starts children at off, a higher model floor can win, and explicit ^model:level tags are exempt. ${manualEffort}`;
const subagentEffortUncapped=`Parent effort capping (task.capEffortAtParent) is disabled. Automatic and agent-initiated choices still respect applicable task limits. ${manualEffort}`;
const roleWindowCaveat='This previews a role using session settings, not a named child agent. Agent settings can change the window at spawn.';

async function readCapEffortAtParent(op:Operation):Promise<boolean|undefined> {
  if(!process.versions.bun)return undefined;
  try{
    const [{settings},{lookup}]=await Promise.all([
      roleSettings(op.ctx,op.profileDir),
      import('@oh-my-pi/pi-coding-agent/config/registry'),
    ]);
    const handle=settings && lookup('task.capEffortAtParent');
    if(!handle || !settings)return undefined;
    const value=handle.get(settings);
    return typeof value==='boolean'?value:undefined;
  }catch{return undefined;}
}

async function effortNotes(op:Operation):Promise<string[]>{
  const cap=await readCapEffortAtParent(op);
  const caveat=cap===false?subagentEffortUncapped:subagentEffortCaveat;
  if(!op.interactive || op.fromTool || op.ctx.agent?.kind!=='main')return [caveat];
  const level=op.getThinkingLevel?.();
  const known=level && /^(?:off|minimal|low|medium|high|xhigh|max|persistent)$/.test(level);
  return [caveat,`Current parent effort: ${known?level:'unavailable'} (not a prediction of child execution).`];
}

const thinkingSuffixes=['inherit','off','minimal','low','medium','high','xhigh','max','persistent'] as const;

export function isThinkingSuffix(value:string):boolean {
  if(value==='auto' || thinkingSuffixes.includes(value as (typeof thinkingSuffixes)[number]))return true;
  if(value.length<2)return false;
  let matches=0;
  for(const level of thinkingSuffixes)if(level.startsWith(value))matches++;
  return matches===1;
}

function rank({role,patterns,ctx,config,catalog,signals,stats,allowed,fit}:Selection){
  const {routingPolicy:policy}=config,strict=policy==='strict';
  const permitted=config.routingModels[role];
  if(!patterns.length)return;
  const registry=ctx.modelRegistry,available=registry.getAvailable('chat');
  const hosts=new Map<string,(typeof available)[number]|undefined>();
  for(const model of available)if(model.provider===PROVIDER)hosts.set(model.id,hosts.has(model.id)?undefined:model);
  // An unrecognized selector is outside this policy, not an exhausted pool.
  // Keep distinct effort fallbacks for the same model in the host's order.
  const found=new Map<string,string>(),named=new Set<string>();
  for(const pattern of patterns){
    if(!pattern.startsWith(`${PROVIDER}/`))return;
    const [id,...suffixes]=pattern.slice(PROVIDER.length+1).split(':');
    if(!permitted.includes(id) || suffixes.length>2)return;
    let literal=id,effort=false,speed=false;
    for(const suffix of suffixes){
      literal+=':'+suffix;
      if(catalog.metadata.has(literal) || catalog.rejections.has(literal) || hosts.has(literal))return;
      if(!effort && isThinkingSuffix(suffix))effort=true;
      else if(!speed && /^(?:fast|slow|std|ultrafast)$/.test(suffix))speed=true;
      else return;
    }
    found.set(pattern,id);named.add(id);
  }
  const candidates:Candidate[]=[];
  if(signals?.keyBlocked)return {candidates};
  if(!strict)for(const id of permitted)if(!named.has(id))found.set(`${PROVIDER}/${id}`,id);
  const pool=new Set(found.values()),mappedRows=new Map<string,Catalog['models'][number]>();
  for(const row of catalog.models)if(row.kind==='chat' && pool.has(row.id))mappedRows.set(row.id,row);
  const required=policy==='context-aware'?ctx.getContextUsage()?.tokens:undefined;
  let tooSmall=0;
  for(const [selector,id] of found){
    if(!allowed(id) || signals?.blockedModels.has(id))continue;
    const details=catalog.metadata.get(id),mapped=mappedRows.get(id),current=hosts.get(id);
    if(details?.kind!=='chat' || !mapped || registry.isSelectorSuppressed(`${PROVIDER}/${id}`))continue;
    if(!current || current.api!==mapped.api || (current.kind??'chat')!=='chat' || current.baseUrl!==config.baseUrl ||
      !preservesWireId(current) || !roleModelEligible(role,current,undefined,details))continue;
    // OMP can fuzzy-match an absent base onto an unrelated route. Only
    // consult its suffix parser after the literal base has proved eligible.
    if(selector.includes(':')){
      const target=ctx.models.resolve(selector);
      if(target && (target.provider!==PROVIDER || target.id!==id))return;
      if(!target || target.baseUrl!==config.baseUrl || target.api!==current.api || !preservesWireId(target) || !roleModelEligible(role,target,undefined,details))continue;
    }
    const window=fit?contextEvidence(details,fit(current),undefined,mapped.maxContextWindow).usableInput:undefined;
    if(strict && (!window || details.tools!==true || details.pricingStatus!=='estimated'))continue;
    if(required!==undefined){
      if(!window)continue;
      if(window<required){tooSmall++;continue;}
    }
    const measured=stats.get(id);
    const rate=details.pricingStatus==='estimated' && !details.creditMetered?details.cost.input+details.cost.output:undefined;
    const latency=measured && (measured.completed??measured.samples)>=3 && measured.failureRate<.5?measured.latencyMs:undefined;
    candidates.push({id,selector,window,rate,latency,subscription:config.subscriptionModels.includes(id)});
  }
  if(strict && candidates.length!==found.size)return {candidates:[]};
  if(policy==='economy')candidates.sort((a,b)=>(a.rate??Infinity)-(b.rate??Infinity));
  if(policy==='performance')candidates.sort((a,b)=>(a.latency??Infinity)-(b.latency??Infinity));
  if(policy==='subscription-first')candidates.sort((a,b)=>Number(b.subscription)-Number(a.subscription));
  if(policy==='context-aware' && required===undefined)candidates.sort((a,b)=>(b.window??0)-(a.window??0));
  return {candidates,noFit:tooSmall>0 && tooSmall===found.size};
}

const noFit='No approved model fits the estimated parent context. A fresh child can still run. Compact before sharing this history or select a larger window.';

export function registerSubagentRouting(pi:ExtensionAPI,provider:Registration,insights:UsageInsights,activity:Activity){
  pi.on('before_subagent_spawn',async(event,ctx)=>{
    const {state,inspection}=provider,{config,catalog}=state,role=event.modelRole;
    const policy=config.routingPolicy;
    // OMP omits modelRole for explicit choices; never rewrite those, including
    // explicit non-omniroute selectors or a user's unexpanded patterns.
    if(!role || policy==='manual' || !Object.hasOwn(config.routingModels,role))return;
    const refusal=policy==='strict'?{block:true,reason:'omniroute strict routing: no verified, approved destination for this role. Check /omniroute route subagents.'}:undefined;
    const fresh=()=>config===state.config && catalogAccepted(state,catalog,ctx.modelRegistry);
    try{
      if(!fresh())return refusal;
      const authority=await currentAuthority(ctx,{provider});
      if(!authority?.current() || !fresh() || !provider.ownsCatalog(authority.key))return refusal;
      const fit=policy==='context-aware' || policy==='strict'?await contextFitter(ctx,undefined,event.agent):undefined;
      if(fit && (!authority.current() || !fresh() || !provider.ownsCatalog(authority.key)))return refusal;
      const {key,wire}=authority,signals=insights.signals(key),pool=config.routingModels[role];
      const ranked=rank({role,patterns:event.patterns,ctx,config,catalog,fit,allowed:id=>displayModelId(id,[key,wire]),
        signals,stats:activity.models(inspection,activity.scope(key))});
      if(!ranked)return refusal;
      const {candidates}=ranked;
      // OMP's spawn hook does not say whether the child gets the parent's messages.
      if(ranked.noFit){
        if(ctx.hasUI)ctx.ui.notify(noFit,'warning');
        return {model:event.patterns,note:noFit};
      }
      if(policy==='quota-aware' && (signals?.keyBlocked || pool.every(id=>signals?.blockedModels.has(id))))
        return {block:true,reason:'omniroute: confirmed exhaustion for the permitted role destinations. Check /omniroute usage.'};
      if(!candidates.length)return refusal;
      return {model:candidates.map(row=>row.selector),note:`omniroute ${policy}: ${rationale[policy]}. Selected ${candidates[0].id} first.`};
    }catch{return refusal;}
  });
}

async function inspectNativeRole(op:Operation,role:string){
  // Resolve only this role with the same scoped settings, bounded alias
  // expansion, and OMP eligibility filters as the local role inspector.
  const {ctx,config}=op,host=await roleSettings(ctx,op.profileDir);
  if(!op.catalogCurrent())return;
  const {catalog}=op;
  const result=await describeRoles({ctx},config,[],undefined,{host,catalog,catalogCurrent:true,hasSecret:op.hasSecret,onlyRole:role});
  if(!op.catalogCurrent())return;
  const [fit,notes]=await Promise.all([contextFitter(ctx,op.profileDir),effortNotes(op)]);
  if(!op.catalogCurrent())return;
  const assignment=result.assignments[0],target=assignment?.resolved;
  const resolved=target?.provider===PROVIDER && target.kind==='chat' && ctx.models.resolve(`${PROVIDER}/${target.id}`);
  // A cached model-matcher result identifies the preference, not the current
  // limits or wire route. Check the authenticated listing independently.
  const mapped=target && catalog.models.find(row=>row.id===target.id && row.kind==='chat');
  const model=resolved && mapped && exactHostModel(ctx.models.list(),mapped,false,row=>row.baseUrl===config.baseUrl && preservesWireId(row));
  const details=model && catalog.metadata.get(model.id);
  if(!assignment || !resolved || !mapped || !model || resolved.provider!==PROVIDER || resolved.id!==model.id || resolved.api!==model.api ||
    resolved.baseUrl!==config.baseUrl || !preservesWireId(resolved) ||
    !details || details.kind!=='chat' || !roleModelEligible(role,model,undefined,details) ||
    ctx.modelRegistry.isSelectorSuppressed(`${PROVIDER}/${model.id}`) || op.safe(model.id,300)!==model.id ||
    !/^[a-z0-9][a-z0-9_.:@/+()-]{0,299}$/i.test(model.id)){
    op.notify('No verified omniroute chat target for this role. Check /omniroute route roles validate.','warning');return;
  }
  const efforts:string[]=[];
  let pinned=false;
  for(const item of assignment.selectors){
    if(item.provider!==PROVIDER || item.id!==model.id || item.scope)continue;
    pinned||=item.effort!==undefined;
    efforts.push(item.effort??'inherit');
  }
  const window=contextEvidence(details,fit(model),undefined,mapped.maxContextWindow).usableInput;
  await op.report({title:`omniroute · OMP native role · ${role}`,headers:['OMP selector','Projected input window','Price status','Configured effort'],
    rows:[{cells:[`${PROVIDER}/${model.id}`,String(window??'unknown'),details.pricingStatus,pinned?efforts.join(' → '):'—']}],
    notes:['OMP resolves this role locally. No automatic pool is configured for it. Explicit choices, runtime overrides and retries can change the actual selection.',roleWindowCaveat,
      ...(pinned?['Configured efforts apply to the listed selector only; this is not the full retry order.']:[]),
      ...notes]});
}

export async function inspectRole(op:Operation,input:string){
  const {config,ctx}=op,policy=config.routingPolicy,role=input.replace(/^@/,'');
  if(!/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(role) || Object.hasOwn(Object.prototype,role) || !op.catalogCurrent() || op.hasSecret(role)){
    op.notify('Choose a valid role from a current catalog. Check /omniroute route roles validate.','warning');return;
  }
  if(!Object.hasOwn(config.routingModels,role))return inspectNativeRole(op,role);
  const [fit,notes]=await Promise.all([contextFitter(ctx,op.profileDir),effortNotes(op)]);
  if(!op.catalogCurrent())return;
  const ranked=rank({role,patterns:config.routingModels[role].map(id=>`${PROVIDER}/${id}`),ctx,config,catalog:op.catalog,fit,
    signals:op.spendSignals,allowed:id=>!op.hasSecret(id),stats:op.activity!.currentModels(op.activityScope)});
  const candidates=ranked?.candidates??[];
  await op.report({title:`omniroute · ${role} · ${policy}`,headers:['Permitted model','Input + output USD/M','Latency ms','Projected input window','Subscription'],
    rows:candidates.map(row=>({cells:[row.id,String(row.rate??'unknown'),String(row.latency??'unknown'),String(row.window??'unknown'),row.subscription?'confirmed':'unknown']})),
    notes:[rationale[policy]+'. Preview uses configured pool order; live role defaults and explicit selectors take precedence.',roleWindowCaveat,
      ...notes,'Prices are estimates. Observed eligibility is not proof of remaining allowance.'],empty:ranked?.noFit?noFit:'No eligible routes in this pool.'});
}
export const routingCommands:OperationCommand[]=[{
  name:'route subagents',description:'Review native subagent selection policy and permitted roles [role]',async run(op,role){
    if(role)return inspectRole(op,role);
    const {routingPolicy:policy,routingModels}=op.config;
    const notes=await effortNotes(op);
    await op.report({title:`omniroute · subagents · ${policy}`,headers:['Role','Permitted candidates'],
      rows:Object.entries(routingModels).filter(([name])=>!op.hasSecret(name)).map(([name,ids])=>({cells:[name,String(ids.length)]})),
      notes:[rationale[policy]+'. The extension does not reroute explicit selectors. Inspect a pool with /omniroute route subagents <role>.',...notes],
      empty:'OMP controls assignments. Use /omniroute route subagents @task to inspect a native preference.'});
  },
}];
