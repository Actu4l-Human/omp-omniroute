import {commandWords} from './command-args.ts';
import {asRecord,GatewayError} from './gateway.ts';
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
  try{
    payload=await op.request('models/query',{method:'POST',body,maxBytes:2*1024*1024},native?currentCatalog:undefined);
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
  let clipped=false;
  for(const row of data){
    const id=asRecord(row)?.id;
    if(!isQueryModelId(id) || op.hasSecret(id) || op.safe(id,300)!==id || seen.has(id))continue;
    const mapped=catalog?.metadata.has(id)===true;
    if(native){
      // A gateway row never grants OMP visibility or supplies tool-visible metadata.
      if(!mapped)continue;
      if(rows.length===25){clipped=true;break;}
      rows.push({cells:[id]});
    }else{
      const local=!catalog?'unverified':mapped?'mapped':catalog.rejections.has(id)?'skipped':'absent';
      rows.push({cells:[id,local]});
    }
    seen.add(id);
  }
  await op.report({title:'omniroute · gateway model shortlist',headers:native?['Gateway ID']:['Gateway ID','Local catalog'],rows,
    empty:native?'No currently mapped models matched the gateway shortlist.':'No displayable models matched for the active gateway credential.',
    notes:['Matches are scoped to the active gateway credential. This does not change the OMP catalog.',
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
