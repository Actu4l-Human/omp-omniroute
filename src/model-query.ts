import {skipDescriptions,type Catalog} from './catalog.ts';
import {catalogKind} from './catalog-row.ts';
import {commandWords} from './command-args.ts';
import {asRecord,GatewayError,type CatalogAvailability} from './gateway.ts';
import {inspectLocalModel} from './model-inspector.ts';
import {contextFitter} from './model-windows.ts';
import {isQueryModelId,modelQueryDefaultLimit,validModelQuery} from './model-query-input.ts';
import type {Operation,OperationReport} from './operations.ts';

const usage='Usage: /omniroute model query [--vision] [--tools] [--context <tokens|Nk>] [--capability <name[,name]>] '+
  '[--min-context <tokens|Nk>] [--max-output <tokens|Nk>] [--kind <kind>] [--q <terms>] [--owned-by <provider>] [--exclude <id[,id]>] [--limit <1-100>]';
const flags=Object.freeze({
  '--context':'min_context','--min-context':'min_context','--min_context':'min_context',
  '--max-output':'max_output','--max_output':'max_output','--kind':'kind','--q':'q',
  '--owned-by':'owned_by','--owned_by':'owned_by','--exclude':'exclude','--limit':'limit',
} as const);

function modelQueryArgs(args:string):unknown{
  const words=commandWords(args);
  if(!words)return;
  const body:Record<string,unknown>={},capabilities:string[]=[];
  for(let i=0;i<words.length;i++){
    const flag=words[i];
    if(flag==='--vision' || flag==='--tools'){
      capabilities.push(flag==='--vision'?'vision':'tool_calling');
      continue;
    }
    if(!Object.hasOwn(flags,flag) && flag!=='--capability')return;
    const value=words[++i];
    if(!value || value.startsWith('--'))return;
    if(flag==='--capability'){
      capabilities.push(...value.split(','));
      continue;
    }
    const field=flags[flag as keyof typeof flags];
    if(Object.hasOwn(body,field))return;
    if(field==='min_context'||field==='max_output'||field==='limit'){
      const number=/^(0|[1-9]\d*)(k)?$/i.exec(value);
      if(!number || field==='limit' && number[2])return;
      body[field]=Number(number[1])*(number[2]?1000:1);
    }else body[field]=field==='exclude'?value.split(','):value;
  }
  if(capabilities.length)body.capabilities=capabilities;
  return body;
}

const refreshNotice='Refresh the live catalog for the active credential before querying gateway models with this tool.';

interface ShortlistRow {id:string;local:'mapped'|'skipped'|'absent'|'unverified';speech:boolean;mappable:boolean}
const localLabels:Record<ShortlistRow['local'],string>={mapped:'mapped locally',skipped:'skipped by local policy',absent:'gateway only',unverified:'local mapping unverified'};

function localMatch(row:Record<string,unknown>,id:string,catalog:Catalog|undefined):ShortlistRow {
  const kind=catalogKind(row);
  const speech=kind==='tts' && !!catalog?.speechTwins?.has(id);
  const primary=catalog?.metadata.get(id),details=speech?catalog?.speechTwins?.get(id):primary;
  const mapped=!!details && (kind===details.kind || row.type===undefined && row.api_format===undefined && row.supported_endpoints===undefined);
  // A bare twin ID is not evidence for either specialty direction. Keep it in the report but don't choose for the operator.
  const ambiguous=!!catalog?.speechTwins?.has(id) && kind!=='tts' && kind!=='stt';
  return {id,speech,mappable:mapped && !ambiguous,local:!catalog?'unverified':mapped?'mapped':catalog.rejections.has(id)?'skipped':'absent'};
}

function observedShortlistNote(availability:CatalogAvailability|undefined):string {
  if(availability==='incomplete')return 'Gateway marked this shortlist incomplete or partial. Local drill-in is unavailable.';
  if(availability==='cached')return 'Gateway marked this shortlist cached or fallback. Local drill-in is unavailable.';
  return availability==='unmarked'?'Gateway supplied no fallback marker; this is not proof of freshness or completeness.':
    'Gateway shortlist freshness was not verified. Local drill-in is unavailable.';
}

async function drillIn(op:Operation,catalog:Catalog,selected:ShortlistRow):Promise<void>{
  const current=()=>!op.signal.aborted && op.current() && op.catalogCurrent() && op.catalog===catalog;
  if(!current() || !op.interactive || !selected.mappable)return;
  const fitContextWindow=await contextFitter(op.ctx,op.profileDir);
  if(!current())return;
  const requests=op.requests;
  const entry=inspectLocalModel(op.ctx,catalog,selected,{baseUrl:op.config.baseUrl,current,availability:'current',fitContextWindow,
    latestInspection:()=>requests?.[0],getServiceTiers:op.getServiceTiers,requests});
  if(!entry?.details || !current())return;
  const {mapping,selector,details}=entry;
  const rows:OperationReport['rows']=[{cells:['Exact selector',selector]},{cells:['Kind',details.kind]}];
  const add=(label:string,value:string|number|undefined)=>{if(value!==undefined)rows.push({cells:[label,String(value)]});};
  if(mapping && 'input' in mapping){
    add('Source',mapping.source);
    add('OMP row',mapping.hostRow);
    add('Mapped input',mapping.input.join(', '));
    add('API',mapping.api);
    add('Pricing',details.pricingStatus==='estimated'?`Estimated $${details.cost.input} input / $${details.cost.output} output per 1M tokens`:
      details.creditMetered?'Unknown · provider credits':details.pricingStatus==='variable'?'Variable · depends on routed model':'Unknown');
    add('Vision wire',mapping.visionWire);
    add('Role eligibility',mapping.roleEligibility);
    add('Formats',mapping.speechFormats?.join(', '));
    add('Mapped promotion target',mapping.contextPromotionTarget);
    add('Mapped compactor',mapping.compactionModel);
    if('effectivePromotionTarget' in mapping && mapping.effectivePromotionTarget!==mapping.contextPromotionTarget)
      add('OMP promotion target',mapping.effectivePromotionTarget??'Not configured');
    if('effectiveCompactionModel' in mapping && mapping.effectiveCompactionModel!==mapping.compactionModel)
      add('OMP compactor',mapping.effectiveCompactionModel??'Not configured');
    if(mapping.snapcompactShape){
      const {variant,frameSize}=mapping.snapcompactShape;
      add('OMP Snapcompact shape',`${variant}${frameSize?` · edge ${frameSize}px`:''} · configured, not observed`);
    }
    if(mapping.premiumMultiplier!==undefined)add('Premium multiplier',`${mapping.premiumMultiplier}x`);
    if(mapping.sideTurnCache!==undefined)add('Side-turn cache',mapping.sideTurnCache);
    if(mapping.omitMaxOutputTokens!==undefined)add('Omit max output tokens',mapping.omitMaxOutputTokens?'Yes':'No');
    const limits=mapping.effectiveContext;
    if(limits){
      add('Gateway declared context length',limits.declaredContext);
      add('Gateway declared input cap',limits.declaredInput);
      add('Gateway declared output cap',limits.declaredOutput);
      add('Mapped input window',limits.verifiedContext?limits.mappedWindow:`${limits.mappedWindow} · fallback; not verified`);
      add('Mapped extended window',mapping.maxContextWindow);
      add('Configured output cap',limits.outputCap);
      add(limits.source==='active'?'OMP active window':limits.source==='projection'?'OMP projected window':'OMP window',limits.window??'Unknown');
      add('Usable input window',limits.usableInput??'Unknown');
      add('Last routed window',limits.lastRouted);
    }
    if(details.kind==='chat'){
      const preference=mapping.tierPreference;
      const toggle=mapping.nativeTierToggle;
      if(toggle)add('Native tier toggle',toggle.state==='supported'?
        [toggle.priority?'Priority':undefined,toggle.flex?'Flex':undefined].filter(Boolean).join(' · '):
        toggle.state==='unsupported'?'Unsupported on this exact mapping':'Unconfirmed');
      add('Gateway tier evidence',mapping.gatewayTierEvidence==='codex'?'Codex route · key or connection may override':
        mapping.gatewayTierEvidence==='copilot-withheld'?'GitHub Copilot · extension withholds session tier':'Not verified for this route');
      add('Tier preference',preference?`${preference.family} · ${preference.tier??'no session override'}`:'Unverified');
      add('Projected request tier',preference?.projected??(preference?.delivery==='withheld'?'None · withheld for GitHub Copilot':
        preference?.delivery==='overridden'?'Unverified · local request fields override the tier':preference?'None':'Unverified'));
      add('Last request tier',mapping.lastRequestTier);
    }
  }
  await op.report({title:'omniroute · local model details',headers:['Measure','Value'],rows,
    notes:['Opened from the gateway shortlist using the current exact local mapping. No extra lookup or model switch.']});
}

async function query(op:Operation,body:unknown,native:boolean):Promise<void>{
  if(!op.current() || op.signal.aborted)return;
  if(!validModelQuery(body))throw new GatewayError(native?'Invalid gateway model filters. Supply only documented structured filters.':usage,'config');
  for(const value of Object.values(body)){
    if(typeof value==='string' && op.hasSecret(value) || Array.isArray(value) && value.some(entry=>op.hasSecret(entry)) ||
      typeof value==='number' && op.hasSecret(String(value)))
      throw new GatewayError('Model filters must not contain private identifiers. Nothing sent.','config');
  }
  const currentCatalog=()=>op.catalogCurrent();
  if(native && !currentCatalog())throw new GatewayError(refreshNotice,'config');
  let payload:unknown;
  let availability:CatalogAvailability|undefined;
  try{
    payload=await op.request('models/query',{method:'POST',body,maxBytes:2*1024*1024,
      onCatalogAvailability:value=>{availability=value;}},native?currentCatalog:undefined);
  }catch(error){
    if(!op.current() || op.signal.aborted)return;
    if(error instanceof GatewayError){
      if(error.code==='cancelled')throw error;
      if(native && !currentCatalog())throw new GatewayError(refreshNotice,'config');
      if(error.status===404 || error.status===405 || error.status===501)
        throw new GatewayError('Gateway model discovery is unavailable on this gateway.','http',error.status);
      throw error;
    }
    throw new GatewayError('Gateway model discovery failed. Check the gateway connection.','network');
  }
  if(!op.current() || op.signal.aborted)return;
  await op.revalidate?.({force:true});
  if(!op.current() || op.signal.aborted)return;
  const catalog=currentCatalog()?op.catalog:undefined;
  if(native && !catalog)throw new GatewayError(refreshNotice,'config');
  const root=asRecord(payload),data=root?.data;
  const invalid=()=>new GatewayError('The gateway returned an invalid model query result.','invalid-shape');
  if(root?.object!=='list' || root.error!==undefined || root.allowed===false || !Array.isArray(data) ||
    data.length>(body.limit??modelQueryDefaultLimit))throw invalid();
  const rows:OperationReport['rows']=[],seen=new Set<string>();
  const choices:ShortlistRow[]|undefined=!native && op.interactive && availability==='unmarked' && catalog?[]:undefined;
  let clipped=false;
  for(const value of data){
    const row=asRecord(value),id=row?.id;
    if(!row || !isQueryModelId(id) || op.hasSecret(id) || op.safe(id,300)!==id)continue;
    const match=localMatch(row,id,catalog),identity=!native && match.speech?`/${id}`:id;
    if(seen.has(identity))continue;
    if(native){
      // A gateway row never grants OMP visibility or supplies tool-visible metadata.
      if(match.local!=='mapped')continue;
      if(rows.length===25){clipped=true;break;}
      rows.push({cells:[id]});
    }else{
      const reasons=match.local==='skipped'?catalog?.rejections.get(id):undefined;
      let notes:string[]|undefined;
      if(reasons?.length)notes=reasons.map(reason=>skipDescriptions[reason]);
      else if(match.speech)notes=['Speech twin · distinct from the same-ID transcription row.'];
      else if(match.local==='mapped' && !match.mappable)notes=['Audio direction is ambiguous. No exact local detail can be selected.'];
      rows.push({cells:[id,match.local],...(notes?{details:notes}:{})});
      choices?.push(match);
    }
    seen.add(identity);
  }
  if(catalog && choices?.some(choice=>choice.mappable)){
    const labels=choices.map(({id,speech,local,mappable},index)=>`${index+1}. ${id}${speech?' [speech]':''} · `+
      (local==='mapped' && !mappable?'audio direction unverified':localLabels[local]));
    const choice=await op.choose('Gateway shortlist · choose a row to inspect local details',labels,'private');
    if(!op.current() || op.signal.aborted || !op.catalogCurrent() || op.catalog!==catalog)return;
    if(choice===undefined)return;
    const selected=choices[labels.indexOf(choice)];
    if(!selected)return;
    if(selected.mappable){await drillIn(op,catalog,selected);return;}
    op.notify('No exact local mapping can be inspected for this shortlist row. No extra request was sent.','info');
  }
  await op.report({title:'omniroute · gateway model shortlist',headers:native?['Gateway ID']:['Gateway ID','Local catalog'],rows,
    empty:native?'No currently mapped models matched the gateway shortlist. This is not proof of absence.':
      'No displayable matches in this shortlist. This is not proof of absence.',
    notes:['Matches are scoped to the active gateway credential. This does not change the OMP catalog.',observedShortlistNote(availability),
      ...(native?['Only currently mapped models are shown.']:!catalog?['Local mapping not verified for the active credential.']:[]),
      ...(clipped?['Additional mapped results did not fit. Use a narrower gateway query.']:[])]});
}

export async function runModelQuery(op:Operation,args:string):Promise<void>{
  await query(op,modelQueryArgs(args),false);
}

export async function runGatewayModelTool(op:Operation,input:Record<string,unknown>):Promise<void>{
  if(input.source!=='gateway')throw new GatewayError('Choose the explicit gateway source.','config');
  const body:Record<string,unknown>={};
  for(const [field,value] of Object.entries(input)){
    switch(field){
      case 'source':break;
      case 'kind':case 'capabilities':case 'limit':body[field]=value;break;
      case 'minContext':body.min_context=value;break;
      case 'maxOutput':body.max_output=value;break;
      default:throw new GatewayError('That filter is not available with the gateway catalog source.','config');
    }
  }
  await query(op,body,true);
}
