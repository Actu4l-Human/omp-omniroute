import type {Model} from '@oh-my-pi/pi-ai';
import {PROVIDER,type ModelMetadata,type OmniRouteModel} from './catalog.ts';
import {modelTokenizers} from './model-metadata.ts';
import {cacheLifetime} from './context-metrics.ts';
import {explorerCommands} from './explorer.ts';
import {GatewayError} from './gateway.ts';
import {contextEvidence,exactHostModel,inspectedHostModel,lastRoutedWindow,localHostModels,modelCoolingDown,preservesWireId} from './model-diagnostics.ts';
import {sameModel} from './model-switch.ts';
import {contextFitter,type FitContextWindow} from './model-windows.ts';
import {browseEffectiveInput,browseHostRows} from './model-inspector.ts';
import {runGatewayModelTool} from './model-query.ts';
import {modelQueryCapabilities,modelQueryKinds,modelQueryMaxLimit} from './model-query-input.ts';
import {catalogCaveats,nativeTextLimit,type NativeAction} from './native-api.ts';
import type {Operation,OperationReport} from './operations.ts';
import {inspectRole} from './subagent-routing.ts';

const categories={systemPrompt:'System prompt',systemContext:'System context',systemTools:'Tool schemas',instructionFiles:'Instructions',skills:'Skills',messages:'Messages'};
const cachedKinds=['chat','embedding','image','tts','stt','rerank'] as const;
const catalogToolKinds=[...new Set([...cachedKinds,...modelQueryKinds])];
const count=(value:unknown):value is number=>typeof value==='number' && Number.isSafeInteger(value) && value>=0;
const amount=(n:number)=>Number.isFinite(n)?`$${Number(n.toPrecision(8))}`:'not available';
export function isPreflightModelId(id:string){
  return /^[a-z0-9][a-z0-9_.:@/+()-]{0,299}$/i.test(id) && !/(?:^|\/)\.\.?\/|:\/|\/\/|^(?:users|home|tmp|var)\//i.test(id);
}
function modelId(op:Operation,id:string){
  return isPreflightModelId(id) && op.safe(id,300)===id && !op.hasSecret(id);
}

function rates({pricingStatus,creditMetered,cost}:ModelMetadata,inputTokens:number){
  if(creditMetered||pricingStatus!=='estimated')return;
  const tier=cost.longContext;
  if(tier && (inputTokens>tier.inputThreshold || tier.inputThresholdInclusive && inputTokens===tier.inputThreshold))return tier;
  return cost;
}

interface PreflightTarget {
  exact:string;
  meta:ModelMetadata;
  selected:Model|undefined;
  mapped:OmniRouteModel|undefined;
  current:()=>boolean;
}

export function preflightTarget(op:Operation,model?:string):PreflightTarget{
  if(!op.catalogCurrent())throw new GatewayError('Refresh the live catalog before estimating costs.','config');
  const {ctx,catalog}=op,selected=ctx.models.current();
  const id=model?.trim() || (selected?.provider===PROVIDER?selected.id:undefined);
  const exact=id?.startsWith(`${PROVIDER}/`) && !catalog.metadata.has(id) && !catalog.rejections.has(id)?id.slice(PROVIDER.length+1):id;
  const meta=exact && catalog.metadata.get(exact);
  if(!exact || !modelId(op,exact) || !meta || meta.kind!=='chat')throw new GatewayError('Choose an exact visible omniroute chat model ID for preflight.','config');
  const mapped=catalog.models.find(row=>row.id===exact && row.kind==='chat');
  const {contextWindow,maxTokens,tokenizer}=selected??{};
  const current=()=>{
    if(!op.current() || !op.catalogCurrent() || op.catalog!==catalog)return false;
    const live=ctx.models.current();
    return sameModel(live,selected) && live?.contextWindow===contextWindow && live?.maxTokens===maxTokens && live?.tokenizer===tokenizer;
  };
  return {exact,meta,selected,mapped,current};
}

export function preflightContext(op:Operation,{exact,meta,selected,mapped}:PreflightTarget,fit:FitContextWindow,activeWindow?:number|null){
  const sameSource=(row:Model)=>row.baseUrl===op.config.baseUrl && preservesWireId(row);
  const active=inspectedHostModel(selected,exact,false,mapped?.api);
  const exactActive=active && (active.kind??'chat')==='chat' && sameSource(active)?active:undefined;
  const projected=!exactActive && mapped?exactHostModel(localHostModels(op.ctx,false),mapped,false,
    row=>sameSource(row) && !modelCoolingDown(op.ctx,row)):undefined;
  const host=exactActive??(projected && fit(projected));
  const limits=contextEvidence(meta,host,exactActive?activeWindow:undefined,mapped?.maxContextWindow);
  return {exactActive,host,limits};
}

/** A one-shot counter keeps OMP's short-fragment cache out of subsequent requests. */
export async function countLocalText(input:string,encoding:unknown){
  const tokenizer=modelTokenizers.find(name=>name===encoding);
  const unavailable=()=>new GatewayError('OMP’s local tokenizer is unavailable. Text was not sent.','config');
  if(!process.versions.bun)throw unavailable();
  try{
    const {Tokenizer}=await import('@oh-my-pi/pi-agent-core');
    const counter=new Tokenizer(tokenizer?{tokenizer}:undefined);
    return {tokens:counter.countTokens(input,'strict'),tokenizer};
  }catch{
    // A missing/unsupported host encoder must never fall through to a network count.
    throw unavailable();
  }
}

/** All numbers here come from OMP and the current key's catalog, not a tokenizer POST. */
export async function showPreflight(op:Operation,model?:string,outputTokens?:number):Promise<void>{
  const {ctx}=op,target=preflightTarget(op,model),{exact,meta,selected}=target;
  const fit=await contextFitter(ctx,op.profileDir);
  if(!target.current())return;
  const usage=ctx.getContextUsage(),breakdown=await ctx.getContextBreakdown();
  if(!target.current() || breakdown?.model && !sameModel(breakdown.model,selected))return;
  const tokens=breakdown?.usedTokens??usage?.tokens;
  if(!count(tokens))throw new GatewayError('The host has no current context estimate. No token-counting request sent.','config');
  const rows:OperationReport['rows']=[],notes:string[]=[];
  const add=(key:string,value:string|number)=>rows.push({cells:[key,String(value)]});
  add('Estimated context',tokens);
  const activeWindow=breakdown?.model && breakdown.contextWindow>0?breakdown.contextWindow:usage?.contextWindow;
  const {exactActive,limits}=preflightContext(op,target,fit,activeWindow);
  if(exactActive?.tokenizer)add('OMP tokenizer',exactActive.tokenizer);
  const reading=op.activity?.calibration(exact,op.activityScope);
  const cautious=exactActive && reading?.factor?Math.ceil(tokens*reading.factor):undefined;
  if(reading){
    const {latest,factor,affinityChanged}=reading;
    if(latest.estimate!==undefined)add('Last estimate → measured prompt',`${latest.estimate} → ${latest.reported} tokens`);
    if(affinityChanged)notes.push('Serving route changed. Earlier tokenizer estimates and prompt-cache affinity may no longer apply.');
    if(factor && cautious!==undefined){
      add('Cautious input estimate',cautious);
      notes.push(`Three recent prompts exceeded their local estimates. Median difference: +${Math.round((factor-1)*100)}%. OMP’s limits are unchanged.`);
    }
    const ttl=cacheLifetime(latest);
    if(ttl && !affinityChanged)add('Provider prompt cache',ttl);
    if(latest.readUsd!==undefined)add('Last cache read · estimate',amount(latest.readUsd));
    if(latest.writeUsd!==undefined)add('Last cache write · OMP estimate',amount(latest.writeUsd));
    if(latest.flatWriteUsd!==undefined){
      add('Same writes · flat estimate',amount(latest.flatWriteUsd));
      notes.push('OMP estimates 1h writes at 2× input. The gateway may use a flat or custom rate; neither estimate is a charge.');
    }
    if(latest.netSavedUsd!==undefined)add('Net vs uncached · estimate',amount(latest.netSavedUsd));
  }
  if(breakdown){
    for(const item of breakdown.categories)if(Object.hasOwn(categories,item.id)&&count(item.tokens))add(categories[item.id],item.tokens);
    if(count(breakdown.freeTokens))add('Active free tokens',breakdown.freeTokens);
    if(count(breakdown.thresholdTokens))add('Auto-compaction threshold',breakdown.thresholdTokens);
    if(cautious!==undefined && count(breakdown.thresholdTokens) && tokens<breakdown.thresholdTokens && cautious>=breakdown.thresholdTokens)
      notes.push('The cautious estimate reaches the auto-compaction threshold before the local count. Consider /compact before continuing.');
    if(count(breakdown.autoCompactBufferTokens))add('Compaction reserve',breakdown.autoCompactBufferTokens);
    if(count(breakdown.snapcompact?.savedTokens))add('Estimated local compaction savings',breakdown.snapcompact.savedTokens);
  }
  if(limits.declaredContext!==undefined)add('Gateway declared context length',limits.declaredContext);
  if(limits.declaredInput!==undefined)add('Gateway declared input cap',limits.declaredInput);
  if(limits.declaredOutput!==undefined)add('Gateway declared output cap',limits.declaredOutput);
  if(limits.mappedWindow!==undefined)add('Mapped input window',limits.verifiedContext?limits.mappedWindow:`${limits.mappedWindow} · fallback; not verified`);
  if(limits.window!==undefined)add(exactActive?'OMP active window':'OMP projected window',limits.window);
  if(limits.usableInput!==undefined){
    add('Usable input window',limits.usableInput);
    if(tokens>limits.usableInput)notes.push('Estimated context exceeds the usable input window.');
    else if(cautious!==undefined && cautious>=limits.usableInput)notes.push('The cautious estimate reaches the usable input window. Compact or select a larger model.');
    if(limits.window!==undefined && limits.window>limits.usableInput)notes.push('OMP’s configured window exceeds the verified input ceiling. Review your models.yml override.');
  }else notes.push('Effective input capacity is unknown. A mapped or host fallback is not a verified ceiling.');
  if(limits.outputCap!==undefined)add('Configured output cap',limits.outputCap);
  const last=lastRoutedWindow(op.requests,exact);
  if(last!==undefined){
    add('Last routed window',last);
    notes.push(`The last observed route reported a ${last}-token window${tokens>last?' that estimated context exceeds':''}. A future route may differ.`);
    if(outputTokens!==undefined && tokens<=last && outputTokens>last-tokens)
      notes.push(`The proposed output would exceed the last routed window (${last-tokens} tokens left). A combo may trim output to fit its serving model.`);
  }
  if(!exactActive)notes.push('Occupancy and compaction are for the active model. Target tokenization may differ.');
  if(outputTokens!==undefined && limits.outputCap!==undefined && outputTokens>limits.outputCap)
    notes.push('Requested output exceeds the model’s configured output cap.');
  const rate=rates(meta,tokens);
  if(rate){
    add('Next input · uncached',amount(tokens*rate.input/1e6));
    if(outputTokens!==undefined){
      add('Input + proposed output',amount((tokens*rate.input+outputTokens*rate.output)/1e6));
    }else add('Per 1,000 output tokens',amount(rate.output/1000));
    if(cautious!==undefined){
      const adjusted=rates(meta,cautious);
      if(adjusted && adjusted!==rate){
        notes.push('The cautious estimate crosses into long-context pricing for the entire request.');
        add('Cautious input · uncached',amount(cautious*adjusted.input/1e6));
        if(outputTokens!==undefined)add('Cautious input + proposed output',amount((cautious*adjusted.input+outputTokens*adjusted.output)/1e6));
        else add('Cautious per 1,000 output tokens',amount(adjusted.output/1000));
      }
    }
    notes.push('Catalog estimate only. Excludes retries, cache effects and uncounted new input.');
  }else add('USD projection',meta.creditMetered?'Unknown · provider credits':meta.pricingStatus);
  await op.report({title:`omniroute · local preflight · ${exact}`,headers:['Measure','Value'],rows,notes});
}

export const inspectionActions:NativeAction[]=[{
  name:'omniroute_models',label:'Model catalog',access:'local',description:'Search the current credential’s cached catalog (default, no network; page with offset), or explicitly query gateway discovery with source:"gateway" (one metadata request, mapped IDs only). No inference.',
  fields:{source:{type:'string',enum:['cached','gateway'],optional:true,description:'Use the local cached catalog, or explicitly request a gateway shortlist.'},
    query:{type:'string',description:'Cached only: case-insensitive ID substring',optional:true,max:128},
    kind:{type:'string',enum:catalogToolKinds,description:`Cached kinds: ${cachedKinds.join(', ')}. Gateway kinds: ${modelQueryKinds.join(', ')}.`,optional:true},
    limit:{type:'integer',min:1,max:modelQueryMaxLimit,optional:true,description:'Cached: 1–25 (default 12). Gateway shortlist: 1–100 (default 20); shows at most 25 locally mapped IDs.'},
    offset:{type:'integer',min:0,max:10000,optional:true,description:'Cached only: skip matching rows (default 0). Use the next offset from the previous page.'},
    contextMode:{type:'string',enum:['standard','extended','effective'],optional:true,description:'Cached only: mapped standard window (default), distinct extended tier, or usable input under current OMP settings.'},
    minContext:{type:'integer',min:1,optional:true,description:'Require at least this many input tokens. Cached uses contextMode; gateway uses advertised context length.'},
    minOutput:{type:'integer',min:1,optional:true,description:'Cached only: require at least this many mapped output tokens, excluding fallback-only limits.'},
    maxOutput:{type:'integer',min:1,optional:true,description:'Gateway only: require an advertised maximum output capacity of at least this many tokens.'},
    pricing:{type:'string',enum:['estimated','unknown','variable'],optional:true,description:'Cached only: filter by pricing evidence. Estimated is not a final charge.'},
    capability:{type:'string',enum:['tools','reasoning','image','audio','structured'],optional:true,
      description:'Cached only: require a mapped capability. Structured means declared output support, not verified strict schemas, strict tools or route support.'},
    capabilities:{type:'strings',min:1,max:modelQueryCapabilities.length,optional:true,
      description:`Gateway only: require every named capability: ${modelQueryCapabilities.join(', ')}.`}},
  async run(op,input){
    if(input.source==='gateway')return runGatewayModelTool(op,input);
    const {query,kind,limit,offset,minContext,minOutput,pricing,capability,contextMode='standard'}=input;
    if(Object.hasOwn(input,'capabilities') || Object.hasOwn(input,'maxOutput') || typeof limit==='number' && limit>25 ||
      kind!==undefined && !cachedKinds.some(candidate=>candidate===kind))
      throw new GatewayError('That filter is not available with the cached catalog source.','config');
    const {catalog,ctx}=op,search=String(query??'').toLowerCase(),rows:OperationReport['rows']=[];
    const fit=contextMode==='effective'?await contextFitter(ctx,op.profileDir):undefined;
    if(fit && (!op.current() || !op.catalogCurrent() || op.catalog!==catalog))return;
    const lookup=fit?browseHostRows(specialty=>localHostModels(ctx,specialty),ctx.models.current(),row=>row.baseUrl===op.config.baseUrl):undefined;
    const coolingDown=(row:Model)=>modelCoolingDown(ctx,row);
    const start=Number(offset??0),size=Number(limit??12);
    // Reserve room for the fixed title, headings and notes. Never cut a long
    // ID mid-row or skip matches that did not fit the tool's response budget.
    let skip=start,room=nativeTextLimit-512,more=false;
    for(const model of catalog.models){
      if(kind && model.kind!==kind || search && !model.id.toLowerCase().includes(search))continue;
      const twin=model.kind==='tts'?catalog.speechTwins?.get(model.id):undefined;
      const meta=twin??catalog.metadata.get(model.id);
      if(!meta || meta.kind!==model.kind || pricing && meta.pricingStatus!==pricing)continue;
      const limits=meta.limits;
      const window=fit?browseEffectiveInput({id:model.id,selector:`${twin?'omniroute-speech':PROVIDER}/${model.id}`,
        speech:!!twin,model,details:meta},lookup,fit,coolingDown):
        contextMode==='extended'?model.maxContextWindow:limits?.contextLength || limits?.maxInputTokens?limits.contextWindow:undefined;
      const output=limits?.maxOutputTokens?limits.maxTokens:undefined;
      if(typeof minContext==='number' && (!window || window<minContext) ||
        typeof minOutput==='number' && (!output || output<minOutput))continue;
      const capabilities:string[]=[...model.input];
      if(meta.tools===true)capabilities.push('tools');
      if(model.reasoning)capabilities.push('reasoning');
      if(meta.kind==='chat' && meta.structuredOutput===true)capabilities.push('structured');
      if(capability && !capabilities.includes(String(capability)) || !modelId(op,model.id))continue;
      if(skip){skip--;continue;}
      if(rows.length===size){more=true;break;}
      const price=rates(meta,0);
      const rate=price?`${price.input} / ${price.output}${meta.cost.longContext?' (tiered)':''}`:meta.creditMetered?'unknown (credits)':meta.pricingStatus;
      const cells=[model.id,meta.kind,capabilities.join(', '),String(window??'unknown'),rate,String(output??'unknown'),twin?'omniroute-speech':PROVIDER];
      for(const cell of cells)room-=cell.length+3;
      if(room<0){more=true;break;}
      rows.push({cells});
    }
    const page=rows.length?` · ${start+1}–${start+rows.length}${more?` · Next offset: ${start+rows.length}`:''}`:'';
    await op.report({title:`omniroute · model catalog${page}`,
      headers:['Gateway ID','Kind','Inputs and capabilities',contextMode==='extended'?'Extended input window':
        contextMode==='effective'?'Effective input window':'Standard input window','USD/M input / output','Output cap','OMP provider'],rows,
      empty:start?'No more matching public model IDs.':'No matching public model IDs.',
      notes:[...catalogCaveats]});
  },
},{
  name:'omniroute_preflight',label:'Context preflight',access:'local',description:'Estimate active context, compaction headroom and the next request cost locally. Sends no prompt or network request.',
  fields:{model:{type:'string',optional:true,max:300,description:'Exact omniroute chat model ID; defaults to the current model'},
    outputTokens:{type:'integer',optional:true,min:0,max:10000000,description:'Expected response length in tokens'}},
  run:(op,input)=>showPreflight(op,input.model as string|undefined,input.outputTokens as number|undefined),
},{
  name:'omniroute_route',label:'Route candidates',access:'metadata',description:'Inspect a configured subagent role locally or retrieve currently eligible auto-channel candidates (one authenticated metadata read). Does not change routing.',
  fields:{role:{type:'string',optional:true,max:65,description:'Local OMP role such as task or @task. Shows the configured pool, otherwise its verified native omniroute chat preference. Exclusive with channel.'},
    channel:{type:'string',optional:true,max:133,description:'Exact visible auto or auto/<channel> gateway selector'}},
  async run(op,{role,channel}){
    if(typeof role==='string' && !channel)return inspectRole(op,role);
    if(typeof channel==='string' && !role && /^auto(?:\/[a-zA-Z0-9:_-]{1,128})?$/.test(channel))
      return explorerCommands.find(command=>command.name==='route')!.run(op,channel);
    throw new GatewayError('Choose exactly one configured role or an auto channel.','config');
  },
}];
