import assert from 'node:assert/strict';
import test from 'node:test';
import {readConfig,mapCatalog} from '../src/catalog.ts';
import {GatewayError} from '../src/gateway.ts';
import {runModelQuery} from '../src/model-query.ts';
import {validModelQuery} from '../src/model-query-input.ts';
import type {Operation,OperationReport} from '../src/operations.ts';

const config=readConfig({OMNIROUTE_BASE_URL:'https://gateway.invalid/tenant/v1',OMNIROUTE_EXCLUDE:'local/hidden'});
const catalog=mapCatalog({data:[{id:'local/mapped'},{id:'local/hidden'}]},config);
function fixture(payload:unknown){
  const reports:OperationReport[]=[],requests:Parameters<Operation['request']>[]=[];
  const key='private-current-key';
  let active=true,roster=true;
  const op={catalog,config,signal:new AbortController().signal,current:()=>active,catalogCurrent:()=>roster,
    hasSecret:(value:string)=>value.includes(key),safe:(value:string)=>value.replaceAll(key,'[redacted]'),
    async request(...args:Parameters<Operation['request']>){requests.push(args);if(payload instanceof Error)throw payload;return payload;},
    async report(report:OperationReport){reports.push(report);},
  } as unknown as Operation;
  return {op,reports,requests,close(){active=false;},stale(){roster=false;}};
}

test('explicit model query makes one bounded POST and reports safe matches without mapping them',async()=>{
  const h=fixture({object:'list',data:[{id:'local/mapped',name:'PRIVATE_UPSTREAM'},{id:'local/hidden'},
    {id:'local/absent'},{id:'local/absent'},{id:'example/private-current-key'},{id:'example/sk-credential-shaped'},
    {id:'private\\path'},{id:'local/\u001b[31m'}]});
  await runModelQuery(h.op,'--vision --tools --context 128k --capability reasoning,thinking --max-output 4k --kind chat --q "model family" --owned-by provider-a --exclude provider-a/x,provider-a/y --limit 10');
  assert.equal(h.requests.length,1);
  const [path,options]=h.requests[0];
  assert.equal(path,'models/query');
  assert.equal(options?.method,'POST');
  assert.deepEqual(options?.body,{capabilities:['vision','tool_calling','reasoning','thinking'],min_context:128000,max_output:4000,
    kind:'chat',q:'model family',owned_by:'provider-a',exclude:['provider-a/x','provider-a/y'],limit:10});
  assert.equal(options?.query,undefined);
  assert.deepEqual(h.reports[0].rows.map(row=>row.cells),[['local/mapped','mapped'],['local/hidden','skipped'],['local/absent','absent']]);
  assert.doesNotMatch(JSON.stringify(h.reports),/PRIVATE_UPSTREAM|private-current-key|credential-shaped|private\\\\path/);
  assert.deepEqual([...catalog.metadata.keys()],['local/mapped']);
});

test('model query refuses invalid, unsafe and private filters without dispatching',async()=>{
  for(const args of ['--unknown','--kind tts','--capability tools','--capability vision,','--context 0.5k','--context 128k --min_context 12',
    '--limit 0','--limit 101','--limit 1.5','--q','--q ""','--q "model\nfamily"','--exclude /home/path',
    '--q private-current-key','--owned-by sk-credential-shaped','--exclude local/private-current-key','--q "Bearer credential"',
    '--q "api_key:private-value"','--q "authorization:private-value"','--owned-by AKIA0123456789ABCDEF']){
    const h=fixture({object:'list',data:[]});
    await assert.rejects(runModelQuery(h.op,args),(error:unknown)=>error instanceof GatewayError && error.code==='config' && !error.message.includes('private-current-key'));
    assert.deepEqual(h.requests,[],args);
  }
});

test('model query projects no local classification from stale catalogs and suppresses a retired request',async()=>{
  const response={object:'list',data:[{id:'local/mapped'}]};
  const stale=fixture(response);
  const request=stale.op.request;
  stale.op.request=async(...args)=>{stale.stale();return request(...args);};
  await runModelQuery(stale.op,'');
  assert.deepEqual(stale.reports[0].rows.map(row=>row.cells),[['local/mapped','unverified']]);
  const retired=fixture(response);
  const dispatch=retired.op.request;
  retired.op.request=async(...args)=>{retired.close();return dispatch(...args);};
  await runModelQuery(retired.op,'');
  assert.deepEqual(retired.reports,[]);
});

test('model query rejects malformed or over-limit replies without exposing gateway text',async()=>{
  for(const payload of [{data:[]},{object:'list',error:'PRIVATE_FAILURE',data:[]},{object:'list',data:[{id:'local/a'},{id:'local/b'}]}]){
    const h=fixture(payload);
    await assert.rejects(runModelQuery(h.op,'--limit 1'),(error:unknown)=>error instanceof GatewayError && error.code==='invalid-shape' && !error.message.includes('PRIVATE_FAILURE'));
    assert.deepEqual(h.reports,[]);
  }
  const unsupported=fixture(new GatewayError('PRIVATE_FAILURE','http',404));
  await assert.rejects(runModelQuery(unsupported.op,''),/discovery is unavailable/);
  assert.equal(unsupported.requests.length,1);
});

test('the transport validator accepts only canonical bounded filter bodies',async()=>{
  assert.equal(validModelQuery({capabilities:['vision','tool_calling'],kind:'audio',min_context:0,max_output:4096,
    q:'example model',owned_by:'provider-a',exclude:['local/id'],limit:100}),true);
  for(const body of [null,[],{model:'private'},{capability:'vision'},{capabilities:'vision'},{capabilities:[null]},
    {capabilities:['vision','unknown']},{kind:'tts'},{q:'bad\tinput'},{q:'a'.repeat(201)},{limit:0},{limit:101},
    {min_context:'128000'},{min_context:NaN},{min_context:Number.MAX_SAFE_INTEGER+1},{max_output:-1},
    {limit:undefined},{owned_by:'literal/path'},{owned_by:'provider\n'},{exclude:['local/id\n']},
    {exclude:['a/../x']},{exclude:['x'.repeat(301)]},
    {exclude:Array(101).fill('x')},{exclude:new Array(1)},Object.create({q:'hidden'}),{toJSON(){return {prompt:'private'};}}]){
    assert.equal(validModelQuery(body),false,String(body));
  }
});
