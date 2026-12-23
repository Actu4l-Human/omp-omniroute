import {asRecord,GatewayError} from './gateway.ts';
import {canConfirmRemoteMutation,type Operation,type OperationCommand,type OperationReport} from './operations.ts';

const disabledMessage='OmniRoute management observability is disabled. Set OMNIROUTE_MANAGEMENT_API=true to opt in.';
const idPattern=/^[A-Za-z0-9._:-]{1,128}$/;
const runIdPattern=/^[A-Za-z0-9._:-]{1,160}$/;
const maxRows=80;
const numbers=new Intl.NumberFormat('en-US',{maximumFractionDigits:6});

function formatValue(op:Operation,value:unknown):string {
  if(value===null || value===undefined)return '—';
  if(typeof value==='boolean')return value?'yes':'no';
  if(typeof value==='number')return Number.isFinite(value)?numbers.format(value):'—';
  if(typeof value==='string'){
    if(op.hasSecret(value))return '[redacted]';
    return op.safe(value,160) || '—';
  }
  if(Array.isArray(value))return `${value.length} item${value.length===1?'':'s'}`;
  return 'object';
}

function kvRows(op:Operation,record:Record<string,unknown>,prefix=''):OperationReport['rows'] {
  const rows:OperationReport['rows']=[];
  for(const [key,value] of Object.entries(record)){
    if(rows.length>=maxRows)break;
    if(op.hasSecret(key))continue;
    const label=prefix?`${prefix}.${op.safe(key,64)}`:op.safe(key,64);
    const nested=asRecord(value);
    if(nested && !prefix){
      for(const [subKey,subValue] of Object.entries(nested)){
        if(rows.length>=maxRows)break;
        if(op.hasSecret(subKey))continue;
        rows.push({cells:[`${label}.${op.safe(subKey,64)}`,formatValue(op,subValue)]});
      }
    }else{
      rows.push({cells:[label,formatValue(op,value)]});
    }
  }
  return rows;
}

function managementError(error:unknown,feature:string):unknown {
  if(!(error instanceof GatewayError))return error;
  if(error.status===401)return new GatewayError(`omniroute ${feature} requires authentication (HTTP 401). Check your management API key.`,error.code,401);
  if(error.status===403)return new GatewayError(`omniroute ${feature} requires a management-scoped API key (HTTP 403).`,error.code,403,error.policyCode,error.serviceCode,error.retryAfterSeconds,error.reason);
  if(error.status===404)return new GatewayError(`omniroute ${feature} endpoint is not available on this gateway (HTTP 404).`,error.code,404);
  return error;
}

function checkOptIn(op:Operation):boolean {
  if(op.config.managementApi===true)return true;
  op.notify(disabledMessage,'warning');
  return false;
}

export async function runUsageByRun(op:Operation,args:string):Promise<void> {
  if(!checkOptIn(op))return;
  const runId=args.trim() || op.sessionTag;
  if(!runId || !runIdPattern.test(runId) || op.hasSecret(runId)){
    op.notify('Usage: /omniroute usage run [run-id] (defaults to the active session tag).','warning');
    return;
  }
  let payload:unknown;
  try{payload=await op.request('api/usage/by-run',{method:'GET',query:{run_id:runId}});}
  catch(error){throw managementError(error,'usage by-run');}
  if(!op.current())return;
  const root=asRecord(payload);
  if(!root)throw new GatewayError('omniroute usage by-run returned an invalid shape','invalid-shape');
  await op.report({
    title:`omniroute · usage by run · ${op.safe(runId,64)}`,
    headers:['Metric','Value'],
    rows:kvRows(op,root),
    notes:['Management-key observability read from GET /api/usage/by-run.'],
    empty:'No usage records found for this run ID.',
  });
}

export async function runRouteExplain(op:Operation,args:string):Promise<void> {
  if(!checkOptIn(op))return;
  const id=args.trim() || op.requests[0]?.requestId;
  if(!id || !idPattern.test(id) || op.hasSecret(id)){
    op.notify('Usage: /omniroute route explain [request-id] (defaults to the latest inspected request ID).','warning');
    return;
  }
  let payload:unknown;
  try{payload=await op.request(`api/usage/route-explain/${id}`,{method:'GET'});}
  catch(error){throw managementError(error,'route explain');}
  if(!op.current())return;
  const root=asRecord(payload);
  if(!root)throw new GatewayError('omniroute route explain returned an invalid shape','invalid-shape');
  await op.report({
    title:`omniroute · route explain · ${op.safe(id,64)}`,
    headers:['Field','Value'],
    rows:kvRows(op,root),
    notes:['Management-key observability read from GET /api/usage/route-explain/{id}.'],
    empty:'No route explanation returned for this request ID.',
  });
}

export async function runCacheHealth(op:Operation,args:string):Promise<void> {
  if(!checkOptIn(op))return;
  if(args.trim()){op.notify('Usage: /omniroute usage cache-health','warning');return;}
  let payload:unknown;
  try{payload=await op.request('api/usage/cache-health',{method:'GET'});}
  catch(error){throw managementError(error,'cache health');}
  if(!op.current())return;
  const root=asRecord(payload);
  if(!root)throw new GatewayError('omniroute cache health returned an invalid shape','invalid-shape');
  await op.report({
    title:'omniroute · cache health',
    headers:['Metric','Value'],
    rows:kvRows(op,root),
    notes:['Management-key observability read from GET /api/usage/cache-health.'],
    empty:'No cache health metrics returned.',
  });
}

export async function runComboHealth(op:Operation,args:string):Promise<void> {
  if(!checkOptIn(op))return;
  if(args.trim()){op.notify('Usage: /omniroute usage combo-health','warning');return;}
  let payload:unknown;
  try{payload=await op.request('api/usage/combo-health',{method:'GET'});}
  catch(error){throw managementError(error,'combo health');}
  if(!op.current())return;
  const root=asRecord(payload);
  if(!root)throw new GatewayError('omniroute combo health returned an invalid shape','invalid-shape');
  const combos=Array.isArray(root.combos)?root.combos:Array.isArray(root.data)?root.data:undefined;
  const rows:OperationReport['rows']=combos
    ?combos.slice(0,maxRows).flatMap(item=>{
      const r=asRecord(item);
      if(!r)return [];
      const name=formatValue(op,r.name??r.combo??r.id);
      const status=formatValue(op,r.status??r.health??r.state);
      const details=kvRows(op,r).map(({cells:[k,v]})=>`${k}: ${v}`);
      return [{cells:[name,status],details}];
    })
    :kvRows(op,root);
  await op.report({
    title:'omniroute · combo health',
    headers:combos?['Combo','Status']:['Metric','Value'],
    rows,
    notes:['Management-key observability read from GET /api/usage/combo-health.'],
    empty:'No combo health metrics returned.',
  });
}

export async function runCacheStats(op:Operation,args:string):Promise<void> {
  if(!checkOptIn(op))return;
  const mode=args.trim().toLowerCase();
  if(mode && mode!=='clear' && mode!=='reset'){
    op.notify('Usage: /omniroute usage cache-stats [clear]','warning');
    return;
  }
  if(mode==='clear' || mode==='reset'){
    if(!canConfirmRemoteMutation(op)){
      op.notify('Clearing gateway cache stats requires an idle main OMP terminal outside plan mode. No request sent.','warning');
      return;
    }
    const approved=await op.confirm('Clear OmniRoute cache stats?',
      'Send DELETE /api/cache/stats to clear gateway cache statistics. This affects gateway-wide cache counters.',1);
    if(!approved || !op.current())return;
    let payload:unknown;
    try{payload=await op.request('api/cache/stats',{method:'DELETE'},()=>canConfirmRemoteMutation(op));}
    catch(error){throw managementError(error,'cache stats reset');}
    if(!op.current())return;
    const root=asRecord(payload);
    await op.report({
      title:'omniroute · cache stats cleared',
      headers:['Field','Value'],
      rows:root?kvRows(op,root):[{cells:['Result','Cleared']}],
      notes:['Management-key action completed via DELETE /api/cache/stats.'],
    });
    return;
  }
  let payload:unknown;
  try{payload=await op.request('api/cache/stats',{method:'GET'});}
  catch(error){throw managementError(error,'cache stats');}
  if(!op.current())return;
  const root=asRecord(payload);
  if(!root)throw new GatewayError('omniroute cache stats returned an invalid shape','invalid-shape');
  await op.report({
    title:'omniroute · cache stats',
    headers:['Metric','Value'],
    rows:kvRows(op,root),
    notes:['Management-key observability read from GET /api/cache/stats. Use /omniroute usage cache-stats clear to reset (confirmation required).'],
    empty:'No cache stats returned.',
  });
}

export async function runSearchAnalytics(op:Operation,args:string):Promise<void> {
  if(!checkOptIn(op))return;
  if(args.trim()){op.notify('Usage: /omniroute online analytics','warning');return;}
  let payload:unknown;
  try{payload=await op.request('search/analytics',{method:'GET'});}
  catch(error){throw managementError(error,'search analytics');}
  if(!op.current())return;
  const root=asRecord(payload);
  if(!root)throw new GatewayError('omniroute search analytics returned an invalid shape','invalid-shape');
  await op.report({
    title:'omniroute · search analytics',
    headers:['Metric','Value'],
    rows:kvRows(op,root),
    notes:['Management-key observability read from GET /v1/search/analytics.'],
    empty:'No search analytics returned.',
  });
}

export const managementCommands:OperationCommand[]=[
  {name:'usage run',description:'Inspect per-run gateway usage attribution [run-id] (opt-in management API)',run:runUsageByRun},
  {name:'route explain',description:'Inspect gateway route explanation [request-id] (opt-in management API)',run:runRouteExplain},
  {name:'usage cache-health',description:'Inspect gateway cache health metrics (opt-in management API)',noArguments:true,run:runCacheHealth},
  {name:'usage combo-health',description:'Inspect gateway combo health metrics (opt-in management API)',noArguments:true,run:runComboHealth},
  {name:'usage cache-stats',description:'Inspect or clear gateway cache statistics [clear] (opt-in management API)',
    complete:prefix=>'clear'.startsWith(prefix.trimStart())?['clear']:[],run:runCacheStats},
  {name:'online analytics',description:'Inspect gateway search analytics (opt-in management API)',noArguments:true,run:runSearchAnalytics},
];
