import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {ExtensionAPI,ExtensionContext,LinkActivateEvent} from '@oh-my-pi/pi-coding-agent';
import {formatOmniRouteLink,linkClicksAvailable,OMNIROUTE_LINK_SCHEME,parseOmniRouteLink,registerOmniRouteLinks} from '../src/links.ts';
import {projectResultCard} from '../src/result-cards.ts';

test('parseOmniRouteLink allows only strictly validated read-only local inspectors',()=>{
  assert.deepEqual(parseOmniRouteLink('omniroute:requests'),{kind:'requests',view:'all'});
  assert.deepEqual(parseOmniRouteLink('omniroute:requests/latest'),{kind:'requests',view:'latest'});
  assert.deepEqual(parseOmniRouteLink('omniroute:requests/cache'),{kind:'requests',view:'cache'});
  assert.deepEqual(parseOmniRouteLink('omniroute:receipts'),{kind:'receipts'});
  assert.deepEqual(parseOmniRouteLink('omniroute:usage'),{kind:'usage'});
  assert.deepEqual(parseOmniRouteLink('omniroute:model/openai/gpt-6.2-sol'),{kind:'model',modelId:'openai/gpt-6.2-sol'});

  assert.equal(formatOmniRouteLink({kind:'receipts'}),'omniroute:receipts');
  assert.equal(formatOmniRouteLink({kind:'model',modelId:'cx/gpt-6-luna'}),'omniroute:model/cx/gpt-6-luna');
  assert.equal(formatOmniRouteLink({kind:'model',modelId:'--health foo'}),undefined);
});

test('parseOmniRouteLink rejects billable, mutating, credential-bearing, or malformed URLs',()=>{
  for(const bad of [
    '',
    'https://example.com',
    'omniroute:',
    'omniroute:/requests',
    'omniroute:usage/live',
    'omniroute:usage/pools',
    'omniroute:usage/alias',
    'omniroute:doctor',
    'omniroute:media/video',
    'omniroute:media/edit',
    'omniroute:online/search',
    'omniroute:jobs/batches',
    'omniroute:setup/controls',
    'omniroute:model/--health',
    'omniroute:model/--health%20foo',
    'omniroute:model/../etc/passwd',
    'omniroute:model/foo?bar=1',
    'omniroute:model/foo#frag',
    'omniroute:model/foo bar',
    'omniroute:model/sk-1234567890abcdef123456',
    'omniroute:model/foo\u001bbar',
    `omniroute:model/${'a'.repeat(300)}`,
  ]){
    assert.equal(parseOmniRouteLink(bad),undefined,bad);
  }
});

test('registerOmniRouteLinks registers omniroute scheme and dispatches only validated read-only targets when clicks are available',async()=>{
  const schemes:string[]=[];
  const handlers=new Map<string,(event:LinkActivateEvent,ctx:ExtensionContext)=>Promise<void>>();
  const invoked:[string,string][]=[];
  const pi={
    registerLinkScheme:(scheme:string)=>{schemes.push(scheme);},
    on:(event:string,handler:(e:LinkActivateEvent,ctx:ExtensionContext)=>Promise<void>)=>{handlers.set(event,handler);},
  } as unknown as Partial<Pick<ExtensionAPI,'registerLinkScheme'|'on'>>;
  const router={invoke:async(path:string,args:string)=>{invoked.push([path,args]);}};

  assert.equal(registerOmniRouteLinks(pi,router),true);
  assert.deepEqual(schemes,[OMNIROUTE_LINK_SCHEME]);
  const activate=handlers.get('link_activate')!;
  assert.ok(activate);

  const mkCtx=(opts:{hasUI?:boolean;mode?:string;agentKind?:string;clicks?:boolean}={})=>({
    hasUI:opts.hasUI??true,
    mode:opts.mode??'tui',
    agent:{kind:opts.agentKind??'main'},
    ui:{getLinkClicksAvailable:()=>opts.clicks??true},
  }) as unknown as ExtensionContext;

  assert.equal(linkClicksAvailable(mkCtx()),true);
  assert.equal(linkClicksAvailable(mkCtx({clicks:false})),false);
  assert.equal(linkClicksAvailable(mkCtx({mode:'rpc'})),false);

  // Blocked contexts never invoke
  await activate({type:'link_activate',scheme:'omniroute',url:'omniroute:receipts'},mkCtx({clicks:false}));
  await activate({type:'link_activate',scheme:'omniroute',url:'omniroute:receipts'},mkCtx({agentKind:'sub'}));
  await activate({type:'link_activate',scheme:'omniroute',url:'omniroute:receipts'},mkCtx({mode:'print'}));
  await activate({type:'link_activate',scheme:'other',url:'omniroute:receipts'},mkCtx());
  // Disallowed / mutating URLs never invoke
  await activate({type:'link_activate',scheme:'omniroute',url:'omniroute:usage/live'},mkCtx());
  await activate({type:'link_activate',scheme:'omniroute',url:'omniroute:model/--health cx/gpt-6-luna'},mkCtx());
  assert.deepEqual(invoked,[]);

  // Allowed read-only local inspectors invoke exact safe routes
  await activate({type:'link_activate',scheme:'omniroute',url:'omniroute:model/cx/gpt-6-luna'},mkCtx());
  await activate({type:'link_activate',scheme:'omniroute',url:'omniroute:requests/latest'},mkCtx());
  await activate({type:'link_activate',scheme:'omniroute',url:'omniroute:receipts'},mkCtx());
  await activate({type:'link_activate',scheme:'omniroute',url:'omniroute:usage'},mkCtx());
  assert.deepEqual(invoked,[
    ['model','-- cx/gpt-6-luna'],
    ['requests latest',''],
    ['requests receipts',''],
    ['usage',''],
  ]);
});

test('projectResultCard keeps only validated read-only omniroute links and strips unsafe or private links',()=>{
  const card=projectResultCard({
    kind:'ocr',status:'completed',modelId:'mistral/mistral-ocr-latest',path:'./out.md',bytes:128,elapsedMs:42,
    links:['omniroute:receipts','omniroute:usage/live','omniroute:model/secret-token','omniroute:model/mistral/mistral-ocr-latest'],
  },value=>value.includes('secret-token'));
  assert.deepEqual(card?.links,['omniroute:receipts','omniroute:model/mistral/mistral-ocr-latest']);
});
