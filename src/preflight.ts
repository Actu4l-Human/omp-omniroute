import {PROVIDER,type ModelMetadata} from './catalog.ts';
import {cacheLifetime} from './context-metrics.ts';
import {explorerCommands} from './explorer.ts';
import {GatewayError} from './gateway.ts';
import type {NativeAction} from './native-api.ts';
import type {Operation,OperationReport} from './operations.ts';
import {inspectRole} from './subagent-routing.ts';

const categories={systemPrompt:'System prompt',systemContext:'System context',systemTools:'Tool schemas',instructionFiles:'Instructions',skills:'Skills',messages:'Messages'};
const count=(value:unknown):value is number=>typeof value==='number' && Number.isSafeInteger(value) && value>=0;
const amount=(n:number)=>Number.isFinite(n)?`$${Number(n.toPrecision(8))}`:'not available';
function modelId(op:Operation,id:string){
  return /^[a-z0-9][a-z0-9_.:@/+()-]{0,299}$/i.test(id) && !/(?:^|\/)\.\.?\/|:\/|\/\/|^(?:users|home|tmp|var)\//i.test(id) && op.safe(id,300)===id && !op.hasSecret(id);
}

function rates({pricingStatus,creditMetered,cost}:ModelMetadata,inputTokens:number){
  if(creditMetered||pricingStatus!=='estimated')return;
  const tier=cost.longContext;
  if(tier && (inputTokens>tier.inputThreshold || tier.inputThresholdInclusive && inputTokens===tier.inputThreshold))return tier;
  return cost;
}

/** All numbers here come from OMP and the current key's catalog, not a tokenizer POST. */
export async function showPreflight(op:Operation,model?:string,outputTokens?:number):Promise<void>{
  if(!op.catalogCurrent())throw new GatewayError('Refresh the live catalog before estimating costs.','config');
  const {ctx,catalog}=op,selected=ctx.models?.current?.();
  const id=model?.trim() || (selected?.provider===PROVIDER?selected.id:undefined);
  const exact=id && !catalog.metadata.has(id) && id.startsWith(`${PROVIDER}/`)?id.slice(PROVIDER.length+1):id;
  const meta=exact && catalog.metadata.get(exact);
  if(!exact || !modelId(op,exact) || !meta || meta.kind!=='chat')throw new GatewayError('Choose an exact visible omniroute chat model ID for local preflight.','config');
  const current=selected?.provider===PROVIDER && selected.id===exact;
  const usage=ctx.getContextUsage?.(),breakdown=await ctx.getContextBreakdown?.();
  if(!op.current() || !op.catalogCurrent())return;
  const sameModel=!breakdown?.model || breakdown.model.id===selected?.id && breakdown.model.provider===selected?.provider;
  const tokens=sameModel?breakdown?.usedTokens??usage?.tokens:usage?.tokens;
  if(!count(tokens))throw new GatewayError('The host has no current context estimate. No token-counting request sent.','config');
  const rows:OperationReport['rows']=[],notes:string[]=[];
  const add=(key:string,value:string|number)=>rows.push({cells:[key,String(value)]});
  add('Estimated context',tokens);
  if(current && selected?.tokenizer)add('OMP tokenizer',selected.tokenizer);
  const reading=op.activity?.calibration(exact,op.activityScope);
  if(reading){
    const {latest,factor,affinityChanged}=reading;
    if(latest.estimate!==undefined)add('Last estimate → measured prompt',`${latest.estimate} → ${latest.reported} tokens`);
    if(affinityChanged)notes.push('Serving route changed. Earlier tokenizer estimates and prompt-cache affinity may no longer apply.');
    if(factor && current){
      add('Cautious input estimate',Math.ceil(tokens*factor));
      notes.push(`Three recent prompts exceeded their local estimates. Median difference: +${Math.round((factor-1)*100)}%. OMP’s limits are unchanged.`);
    }
    const ttl=cacheLifetime(latest);
    if(ttl && !affinityChanged)add('Provider prompt cache',ttl);
    if(latest.readUsd!==undefined)add('Last cache read · estimate',amount(latest.readUsd));
    if(latest.writeUsd!==undefined)add('Last cache write · estimate',amount(latest.writeUsd));
    if(latest.netSavedUsd!==undefined)add('Net vs uncached · estimate',amount(latest.netSavedUsd));
  }
  if(breakdown && sameModel){
    for(const item of breakdown.categories)if(Object.hasOwn(categories,item.id)&&count(item.tokens))add(categories[item.id],item.tokens);
    if(count(breakdown.freeTokens))add('Active free tokens',breakdown.freeTokens);
    if(count(breakdown.thresholdTokens))add('Auto-compaction threshold',breakdown.thresholdTokens);
    if(count(breakdown.autoCompactBufferTokens))add('Compaction reserve',breakdown.autoCompactBufferTokens);
    if(count(breakdown.snapcompact?.savedTokens))add('Estimated wire savings',breakdown.snapcompact.savedTokens);
  }
  const limits=meta.limits;
  if(limits?.contextLength || limits?.maxInputTokens){
    add('Target input window',limits.contextWindow);
    if(tokens>limits.contextWindow)notes.push('Current context exceeds the target input window.');
  }else notes.push('Target input capacity is unknown; the host fallback is not a verified ceiling.');
  const last=op.requests.find(row=>row.requestedModel===exact && row.contextWindow!==undefined);
  if(last?.contextWindow && (last.contextWindowBelowRequested || limits && last.contextWindow<limits.contextWindow)){
    add('Last routed window',last.contextWindow);
    notes.push(`The last observed route reported a smaller window${tokens>last.contextWindow?' and current context exceeds it':''}. A future route may differ.`);
  }
  if(!current)notes.push('Occupancy and compaction are for the active model. Target tokenization may differ.');
  const rate=rates(meta,tokens);
  if(rate){
    add('Next input · uncached',amount(tokens*rate.input/1e6));
    if(outputTokens!==undefined){
      if(limits && outputTokens>limits.maxTokens)notes.push('Requested output exceeds the model’s configured output cap.');
      add('Input + proposed output',amount((tokens*rate.input+outputTokens*rate.output)/1e6));
    }else add('Per 1,000 output tokens',amount(rate.output/1000));
    notes.push('Catalog estimate only. Excludes retries, cache effects and uncounted new input.');
  }else add('USD projection',meta.creditMetered?'Unknown · provider credits':meta.pricingStatus);
  await op.report({title:`omniroute · local preflight · ${exact}`,headers:['Measure','Value'],rows,notes});
}

export const inspectionActions:NativeAction[]=[{
  name:'omniroute_models',label:'Model catalog',access:'local',description:'Search the active credential’s cached omniroute model IDs, input capabilities, limits and known prices. No inference.',
  fields:{query:{type:'string',description:'Case-insensitive ID substring',optional:true,max:128},
    kind:{type:'string',enum:['chat','embedding','image','tts','stt','rerank'],description:'Limit to one model kind',optional:true},
    limit:{type:'integer',min:1,max:25,optional:true,description:'Maximum rows (default 12)'},
    capability:{type:'string',enum:['tools','reasoning','image','audio'],description:'Require a confirmed capability',optional:true}},
  async run(op,{query,kind,limit,capability}){
    const search=String(query??'').toLowerCase(),rows:OperationReport['rows']=[];
    for(const model of op.catalog.models){
      if(kind && model.kind!==kind || !model.id.toLowerCase().includes(search) || !modelId(op,model.id))continue;
      const meta=model.kind==='tts' && op.catalog.speechTwins?.get(model.id) || op.catalog.metadata.get(model.id);
      if(!meta || meta.kind!==model.kind)continue;
      const capabilities:string[]=[...model.input];
      if(meta.tools===true)capabilities.push('tools');
      if(model.reasoning)capabilities.push('reasoning');
      if(capability && !capabilities.includes(String(capability)))continue;
      const price=rates(meta,0),window=meta.limits;
      rows.push({cells:[model.id,meta.kind,capabilities.join(', '),window?.contextLength||window?.maxInputTokens?String(window.contextWindow):'unknown',
        price?`${price.input} / ${price.output}`:meta.pricingStatus]});
      if(rows.length===Number(limit??12))break;
    }
    await op.report({title:'omniroute · model catalog',headers:['Gateway ID','Kind','Inputs and capabilities','Window','USD/M input / output'],rows,
      empty:'No matching public model IDs.',notes:['Discovery metadata, not a live availability guarantee. Use exact IDs.']});
  },
},{
  name:'omniroute_preflight',label:'Context preflight',access:'local',description:'Estimate active context, compaction headroom and the next request cost locally. Sends no prompt or network request.',
  fields:{model:{type:'string',optional:true,max:300,description:'Exact omniroute chat model ID; defaults to the current model'},
    outputTokens:{type:'integer',optional:true,min:0,max:10000000,description:'Expected response length in tokens'}},
  run:(op,input)=>showPreflight(op,input.model as string|undefined,input.outputTokens as number|undefined),
},{
  name:'omniroute_route',label:'Route candidates',access:'metadata',description:'Inspect a configured subagent role locally or retrieve currently eligible auto-channel candidates (one authenticated metadata read). Does not change routing.',
  fields:{role:{type:'string',optional:true,max:64,description:'Configured OMP role (exclusive with channel)'},
    channel:{type:'string',optional:true,max:133,description:'Exact visible auto or auto/<channel> gateway selector'}},
  async run(op,{role,channel}){
    if(typeof role==='string' && !channel && /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(role))return inspectRole(op,role);
    if(typeof channel==='string' && !role && /^auto(?:\/[a-zA-Z0-9:_-]{1,128})?$/.test(channel))
      return explorerCommands.find(command=>command.name==='omniroute-routing')!.run(op,channel);
    throw new GatewayError('Choose exactly one configured role or an auto channel.','config');
  },
}];
