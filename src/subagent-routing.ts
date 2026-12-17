import type {ExtensionAPI,ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import type {Activity} from './activity.ts';
import {PROVIDER,type Catalog,type Config} from './catalog.ts';
import type {Operation,OperationCommand} from './operations.ts';
import {validCredential} from './redaction.ts';
import type {Registration} from './registration.ts';
import {displayModelId,roleModelEligible} from './role-diagnostics.ts';
import type {UsageInsights} from './usage-insights.ts';

interface Selection {
  role:string;
  patterns:string[];
  ctx:ExtensionContext;
  config:Config;
  catalog:Catalog;
  allowed:(id:string)=>boolean;
  signals:ReturnType<UsageInsights['signals']>;
  stats:ReturnType<Activity['models']>;
}
type Candidate={id:string;selector:string;rate?:number;latency?:number;window?:number;subscription:boolean};
const rationale={manual:'OMP selection unchanged',balanced:'role order, then approved alternatives',
  economy:'estimated USD per million input + output token pair',performance:'median completion time with at least three samples',
  'quota-aware':'exclude confirmed exhausted routes', 'context-aware':'verified capacity for the estimated parent context',
  'subscription-first':'operator-confirmed subscription models first',strict:'exact approved role models with verified capabilities only'};

function rank({role,patterns,ctx,config,catalog,signals,stats,allowed}:Selection){
  const {routingPolicy:policy}=config,strict=policy==='strict';
  const permitted=config.routingModels[role];
  const found=new Map<string,string>();
  for(const pattern of patterns){
    const match=/^omniroute\/([^:*?\s]+)((?::(?:none|off|minimal|low|medium|high|xhigh|max|auto|fast|slow|std|ultrafast))*)$/.exec(pattern);
    if(!match || !permitted.includes(match[1]) || catalog.metadata.has(match[1]+match[2]) && !!match[2])return [];
    if(!found.has(match[1]))found.set(match[1],pattern);
  }
  if(!found.size || signals?.keyBlocked)return [];
  if(!strict)for(const id of permitted)if(!found.has(id))found.set(id,`${PROVIDER}/${id}`);
  const registry=ctx.modelRegistry;
  const available=registry.getAvailable('chat');
  const candidates:Candidate[]=[];
  const required=policy==='context-aware'?ctx.getContextUsage?.()?.tokens:undefined;
  for(const [id,selector] of found){
    if(!allowed(id) || signals?.blockedModels.has(id))continue;
    const details=catalog.metadata.get(id),current=available.find(model=>model.provider===PROVIDER && model.id===id && model.baseUrl===config.baseUrl);
    if(details?.kind!=='chat' || !current || !roleModelEligible(role,current,undefined,details) || registry.isSelectorSuppressed?.(`${PROVIDER}/${id}`))continue;
    const limits=details.limits;
    const window=current.contextWindow && (limits?.contextLength || limits?.maxInputTokens)?Math.min(limits.contextWindow,current.contextWindow):undefined;
    if(strict && (!window || details.tools!==true || details.pricingStatus!=='estimated'))continue;
    if(required!==undefined && (!window || window<required))continue;
    const measured=stats.get(id);
    const rate=details.pricingStatus==='estimated' && !details.creditMetered?details.cost.input+details.cost.output:undefined;
    const latency=measured && (measured.completed??measured.samples)>=3 && measured.failureRate<.5?measured.latencyMs:undefined;
    candidates.push({id,selector,window,rate,latency,subscription:config.subscriptionModels.includes(id)});
  }
  if(strict && candidates.length!==found.size)return [];
  if(policy==='economy')candidates.sort((a,b)=>(a.rate??Infinity)-(b.rate??Infinity));
  if(policy==='performance')candidates.sort((a,b)=>(a.latency??Infinity)-(b.latency??Infinity));
  if(policy==='subscription-first')candidates.sort((a,b)=>Number(b.subscription)-Number(a.subscription));
  if(policy==='context-aware' && required===undefined)candidates.sort((a,b)=>(b.window??0)-(a.window??0));
  return candidates;
}

export function registerSubagentRouting(pi:ExtensionAPI,provider:Registration,insights:UsageInsights,activity:Activity){
  pi.on('before_subagent_spawn',async(event,ctx)=>{
    const {state,inspection}=provider,{config,catalog}=state,role=event.modelRole;
    const policy=config.routingPolicy;
    // OMP omits modelRole for explicit choices; never rewrite those, including
    // explicit non-omniroute selectors or a user's unexpanded patterns.
    if(!role || policy==='manual' || !Object.hasOwn(config.routingModels,role))return;
    const refusal=policy==='strict'?{block:true,reason:'omniroute strict routing: no verified, approved destination for this role. Check /omniroute-subagents.'}:undefined;
    const signal=inspection.diagnosticSignal,registry=ctx.modelRegistry,wire=provider.wireSessionId(ctx);
    const revision=registry.authStorage?.credentials?.generation;
    const valid=()=>signal?.aborted===false && state===provider.state && inspection===provider.inspection && config===state.config &&
      state.catalog===catalog && state.lastSuccess!==undefined && !state.lastGood && !state.lastError && !state.settingsUnreadable &&
      registry===ctx.modelRegistry && revision===registry.authStorage?.credentials?.generation && provider.ownsSource(ctx) && wire===provider.wireSessionId(ctx);
    try{
      if(!valid() || registry.authStorage?.credentials?.hasOAuth?.(PROVIDER) || registry.authStorage?.keys?.source?.(PROVIDER)?.kind==='oauth')return refusal;
      const deadline=AbortSignal.any([signal!,AbortSignal.timeout(Math.min(2000,config.timeoutMs))]);
      const key=validCredential(await registry.getApiKeyForProvider(PROVIDER,wire,{signal:deadline,recordAffinity:false}));
      if(!key || deadline.aborted || !valid() || !provider.ownsCatalog(key))return refusal;
      const signals=insights.signals(key),pool=config.routingModels[role];
      const routed=event.patterns.length && event.patterns.every(pattern=>pattern.startsWith(`${PROVIDER}/`) &&
        pool.includes(pattern.slice(PROVIDER.length+1).split(':')[0]));
      if(policy==='quota-aware' && routed && (signals?.keyBlocked || pool.every(id=>signals?.blockedModels.has(id))))
        return {block:true,reason:'omniroute: confirmed exhaustion for the permitted role destinations. Check /omniroute-usage.'};
      const candidates=rank({role,patterns:event.patterns,ctx,config,catalog,allowed:id=>displayModelId(id,[key,wire]),
        signals,stats:activity.models(inspection,activity.scope(key))});
      if(!candidates.length)return refusal;
      return {model:candidates.map(row=>row.selector),note:`omniroute ${policy}: ${rationale[policy]}. Selected ${candidates[0].id} first.`};
    }catch{return refusal;}
  });
}

export async function inspectRole(op:Operation,role:string){
  const {config,ctx}=op,policy=config.routingPolicy;
  if(!Object.hasOwn(config.routingModels,role) || !op.catalogCurrent() || op.hasSecret(role)){
    op.notify('No verified pool for this role. Check OMNIROUTE_ROUTING_MODELS and refresh.','warning');return;
  }
  const candidates=rank({role,patterns:config.routingModels[role].map(id=>`${PROVIDER}/${id}`),ctx,config,catalog:op.catalog,
    signals:op.spendSignals,allowed:id=>!op.hasSecret(id),stats:op.activity!.currentModels(op.activityScope)});
  await op.report({title:`omniroute · ${role} · ${policy}`,headers:['Permitted model','Input + output USD/M','Latency ms','Window','Subscription'],
    rows:candidates.map(row=>({cells:[row.id,String(row.rate??'unknown'),String(row.latency??'unknown'),String(row.window??'unknown'),row.subscription?'confirmed':'unknown']})),
    notes:[rationale[policy]+'. Preview uses configured pool order; live role defaults and explicit selectors take precedence.',
      'Prices are estimates. Observed eligibility is not proof of remaining allowance.'],empty:'No eligible routes in this pool.'});
}
export const routingCommands:OperationCommand[]=[{
  name:'omniroute-subagents',description:'Review native subagent selection policy and permitted roles [role]',async run(op,role){
    if(role)return inspectRole(op,role);
    const {routingPolicy:policy,routingModels}=op.config;
    await op.report({title:`omniroute · subagents · ${policy}`,headers:['Role','Permitted candidates'],
      rows:Object.entries(routingModels).filter(([name])=>!op.hasSecret(name)).map(([name,ids])=>({cells:[name,String(ids.length)]})),
      notes:[rationale[policy]+'. Explicit selectors never change. Inspect a pool with /omniroute-subagents <role>.'],
      empty:'OMP controls all assignments. Automatic routing requires an explicit role pool.'});
  },
}];
