import assert from 'node:assert/strict';
import test from 'node:test';
import {readConfig,mapCatalog} from '../src/catalog.ts';
import {GatewayError} from '../src/gateway.ts';
import {runModelQuery} from '../src/model-query.ts';
import {validModelQuery} from '../src/model-query-input.ts';
import type {Operation,OperationReport} from '../src/operations.ts';

const config=readConfig({OMNIROUTE_BASE_URL:'https://gateway.invalid/tenant/v1',OMNIROUTE_EXCLUDE:'local/hidden'});
const catalog=mapCatalog({data:[{id:'local/mapped'},{id:'local/hidden'}]},config);
function fixture(payload:unknown,availability:'unmarked'|'cached'|'incomplete'='unmarked'){
  const reports:OperationReport[]=[],requests:Parameters<Operation['request']>[]=[];
  const key='private-current-key';
  let active=true,roster=true;
  const op={catalog,config,signal:new AbortController().signal,current:()=>active,catalogCurrent:()=>roster,
    hasSecret:(value:string)=>value.includes(key),safe:(value:string)=>value.replaceAll(key,'[redacted]'),
    async request(...args:Parameters<Operation['request']>){requests.push(args);if(payload instanceof Error)throw payload;
      args[1]?.onCatalogAvailability?.(availability);
      return payload;},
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

test('shortlist drill-in opens the exact local target without another request or exposing server fields',async()=>{
  const local=mapCatalog({data:[{id:'query',context_length:128000},{id:'omniroute/query',context_length:64000},
    {id:'vendor/after.123/nested',context_length:32000},
    ...['speech','transcription'].map(subtype=>({id:'vendor/voice',type:'audio',subtype}))]},config);
  for(const {id,type,subtype,selector} of [
    {id:'query',selector:'omniroute/query'},
    {id:'omniroute/query',selector:'omniroute/omniroute/query'},
    {id:'vendor/after.123/nested',selector:'omniroute/vendor/after.123/nested'},
    {id:'vendor/voice',type:'audio',subtype:'speech',selector:'omniroute-speech/vendor/voice'},
    {id:'vendor/voice',type:'audio',subtype:'transcription',selector:'omniroute/vendor/voice'},
  ]){
    const h=fixture({object:'list',last_id:'PRIVATE_CURSOR',data:[{id,type,subtype,owned_by:'a',name:'PRIVATE_NAME'},
      {id:'another/missing',owned_by:'b'}]});
    const options:string[][]=[];
    Object.assign(h.op,{catalog:local,ctx:{models:{current:()=>undefined,list:()=>[]},modelRegistry:{getAvailableForProviders:()=>[]}},interactive:true,choose:async(_title:string,labels:string[],scope:string)=>{
      assert.equal(scope,'private');options.push(labels);return labels[0];
    }});
    await runModelQuery(h.op,'');
    assert.equal(h.requests.length,1);
    assert.equal(options.length,1);
    assert.match(options[0][0],new RegExp(id.replaceAll('.','\\.')));
    assert.match(options[0][1],/another\/missing.*gateway.only/i);
    const result=JSON.stringify(h.reports);
    assert.ok(result.includes(selector));
    assert.match(result,/Mapped input|Formats/i);
    assert.doesNotMatch(result,/PRIVATE_CURSOR|PRIVATE_NAME/);
  }
});

test('shortlist drill-in displays sideTurnCache and omitMaxOutputTokens from trusted overrides',async()=>{
  const local=mapCatalog({data:[{id:'combo/work',context_length:128000}]},config,
    {'combo/work':{side_turn_cache:'never',omit_max_output_tokens:true}},{trustedOverrides:true,fresh:true});
  const h=fixture({object:'list',data:[{id:'combo/work',owned_by:'combo'}]});
  Object.assign(h.op,{catalog:local,ctx:{models:{current:()=>undefined,list:()=>[]}},interactive:true,choose:async(_title:string,labels:string[])=>labels[0]});
  await runModelQuery(h.op,'');
  const rows=h.reports[0]?.rows.map(r=>r.cells)??[];
  assert.ok(rows.some(([k,v])=>k==='Side-turn cache' && v==='never'));
  assert.ok(rows.some(([k,v])=>k==='Omit max output tokens' && v==='Yes'));
});

test('shortlists preserve owner order and both known audio directions but never drill into an untyped twin',async()=>{
  const id='voice/shared';
  const catalog=mapCatalog({data:['speech','transcription'].map(subtype=>({id,type:'audio',subtype}))},config);
  const h=fixture({object:'list',data:[{id:'z/nested',owned_by:'A'},
    {id,owned_by:'B',type:'audio',subtype:'speech'},{id,owned_by:'C',type:'audio',subtype:'transcription'}]});
  Object.assign(h.op,{catalog});
  await runModelQuery(h.op,'');
  assert.deepEqual(h.reports[0].rows.map(row=>row.cells),[['z/nested','absent'],[id,'mapped'],[id,'mapped']]);
  assert.match(JSON.stringify(h.reports[0].rows[1].details),/Speech twin/);
  const ambiguous=fixture({object:'list',data:[{id}]});
  Object.assign(ambiguous.op,{catalog,interactive:true,choose:()=>assert.fail('a bare ID does not identify either half of a speech twin')});
  await runModelQuery(ambiguous.op,'');
  assert.equal(ambiguous.requests.length,1);
});

test('marked shortlist never offers local drill-in, even with a current roster',async()=>{
  for(const availability of ['cached','incomplete'] as const){
    const h=fixture({object:'list',data:[{id:'local/mapped'}]},availability);
    Object.assign(h.op,{interactive:true,choose:()=>assert.fail('degraded shortlist must not offer drill-in')});
    await runModelQuery(h.op,'');
    assert.match(JSON.stringify(h.reports),availability==='cached'?/fallback|cached/i:/incomplete|partial/i);
    assert.match(h.reports[0].empty??'',/not proof of absence/i);
  }
});

test('a local catalog retirement while reviewing the shortlist suppresses the selected detail',async()=>{
  const h=fixture({object:'list',data:[{id:'local/mapped'}]});
  Object.assign(h.op,{ctx:{},interactive:true,choose:async(_title:string,labels:string[])=>{h.stale();return labels[0];}});
  await runModelQuery(h.op,'');
  assert.equal(h.requests.length,1);
  assert.deepEqual(h.reports,[]);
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
