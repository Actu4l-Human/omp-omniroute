import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readConfig,mapCatalog} from '../src/catalog.ts';
import {readNativeOptions} from '../src/native-options.ts';
import {showPreflight} from '../src/preflight.ts';
import type {Operation,OperationReport} from '../src/operations.ts';

const base={OMNIROUTE_BASE_URL:'https://fixture.invalid'};
test('new disclosure and persistence settings require exact trusted values; silent monitoring alone cannot authorize work',()=>{
  const config=readConfig({...base,OMNIROUTE_MONITOR_MODE:'silent'});
  assert.equal(config.monitorMode,'silent');
  for(const value of [undefined,'','off','on'])assert.equal(readConfig({...base,OMNIROUTE_RESULT_CARDS:value}).resultCards,value||'off');
  for(const value of ['true','ON','private-input'])assert.throws(()=>readConfig({...base,OMNIROUTE_RESULT_CARDS:value}),
    {message:'OMNIROUTE_RESULT_CARDS must be one of off, on'});
  assert.equal(config.backgroundJobs,false);
  for(const [name,field] of [['SESSION_RECOVERY','sessionRecovery'],['RETRIEVAL','retrieval'],['MEMORY_SETUP','memorySetup'],
    ['REMOTE_COMPACTION','remoteCompaction'],['COMPOSER','composer']] as const){
    assert.equal(config[field],false);
    assert.equal(readConfig({...base,[`OMNIROUTE_${name}`]:'true'})[field],true);
    assert.throws(()=>readConfig({...base,[`OMNIROUTE_${name}`]:'yes'}),new RegExp(`OMNIROUTE_${name}`));
  }
  assert.throws(()=>readConfig({...base,OMNIROUTE_MONITOR_MODE:'resume'}),/OMNIROUTE_MONITOR_MODE/);
});
test('trusted automation scopes require exact role and model identifiers and reject credentials without echoing values',()=>{
  const input={OMNIROUTE_AGENT_TOOLS:'approved',OMNIROUTE_ROUTING_POLICY:'subscription-first',
    OMNIROUTE_ROUTING_MODELS:'{"reviewer":["cc/sonnet","zai/small"]}',OMNIROUTE_SUBSCRIPTION_MODELS:'cc/sonnet',
    OMNIROUTE_SESSION_BUDGET_USD:'0.125',OMNIROUTE_DAILY_BUDGET_USD:'5.2',OMNIROUTE_BUDGET_GUARD:'block'};
  const config=readConfig({...base,...input});
  assert.deepEqual(config.routingModels.reviewer,['cc/sonnet','zai/small']);assert.equal(config.sessionBudgetUsd,.125);
  assert.equal(config.nativeTools,'approved');assert.equal(config.media,false);assert.equal(config.remoteAgents,false);
  for(const [name,value] of [
    ['OMNIROUTE_ROUTING_MODELS','{"__proto__":["a/b"]}'],['OMNIROUTE_ROUTING_MODELS','{"task":["//example.invalid"]}'],
    ['OMNIROUTE_ROUTING_MODELS','{"task":["omniroute/cc/sonnet"]}'],['OMNIROUTE_ROUTING_MODELS','{"task":["cx/*"]}'],
    ['OMNIROUTE_ROUTING_MODELS','{"task":["a/../b"]}'],['OMNIROUTE_ROUTING_POLICY','automatic'],['OMNIROUTE_SUBSCRIPTION_MODELS','*'],
    ['OMNIROUTE_ROUTING_MODELS','unparsed-DO_NOT_LOG'],['OMNIROUTE_DAILY_BUDGET_USD','Infinity'],['OMNIROUTE_SESSION_BUDGET_USD','-1'],
    ['OMNIROUTE_SESSION_BUDGET_USD','0'],['OMNIROUTE_AGENT_TOOLS','yes'],['OMNIROUTE_USAGE_SCOPE','*'],['OMNIROUTE_BACKGROUND_JOBS','1'],
  ])assert.throws(()=>readNativeOptions({...input,[name]:value}),error=>String(error).includes(name)&&!String(error).includes('DO_NOT_LOG'),name);
});

async function preflight(options:{model?:string;tokens?:number;inclusive?:boolean;inspect?:boolean;contaminated?:boolean}={}){
  const {model='vendor/large',tokens=1024,inclusive=true,inspect=true}=options;
  const config=readConfig({...base,OMNIROUTE_INSPECT_REQUESTS:String(inspect)});
  const catalog=mapCatalog({data:[{id:'vendor/large',context_length:4096,max_output_tokens:256,pricing:{input:1,output:3,
    long_context:{threshold:1024,inclusive,input:4,output:6}}},{id:'auto/metered',pricing:{input:1,output:2}},{id:'vendor/unknown'}]},config);
  const selected={id:'vendor/large',provider:'omniroute',baseUrl:config.baseUrl};
  const reports:OperationReport[]=[];
  const op={config,catalog,ctx:{models:{current:()=>selected,list:()=>[]},getContextUsage:()=>({tokens,contextWindow:4096}),
    getContextBreakdown:async()=>({model:selected,usedTokens:tokens,contextWindow:4096,autoCompactBufferTokens:128,freeTokens:4096-tokens-128,
      thresholdTokens:3968,categories:[{id:'messages',label:'SENSITIVE_LABEL',tokens:800},{id:'systemTools',label:'tools',tokens:224}]})},
    current:()=>true,catalogCurrent:()=>true,hasSecret:()=>false,safe:(text:string)=>text,requests:inspect?[{requestedModel:'vendor/large',contextWindow:900,contextWindowBelowRequested:true,requestId:'DO_NOT_LOG'}]:[],
    report:async(report:OperationReport)=>{reports.push(report);},notify:(message:string)=>{throw new Error(message);}} as unknown as Operation;
  await showPreflight(op,model);return JSON.stringify(reports);
}

test('local preflight uses actual occupancy, compaction buffer, pricing breakpoint and observed narrower routing, without text or ids',async()=>{
  const report=await preflight();
  assert.match(report,/0\.004096/);assert.match(report,/128/);assert.match(report,/3968/);assert.match(report,/900/);
  assert.match(report,/smaller|narrower|exceed/i);assert.doesNotMatch(report,/DO_NOT_LOG|SENSITIVE_LABEL/);
  const flat=await preflight({inclusive:false,inspect:false});assert.match(flat,/0\.001024/);assert.doesNotMatch(flat,/900/);
  for(const model of ['auto/metered','vendor/unknown']){
    const estimate=await preflight({model});assert.match(estimate,/unknown|variable/i);assert.doesNotMatch(estimate,/\$0(?:\.0+)?\b|900/);
  }
});
