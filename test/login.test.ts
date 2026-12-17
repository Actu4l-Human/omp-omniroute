import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {ExtensionAPI,ProviderConfig} from '@oh-my-pi/pi-coding-agent';
import {installOmniRoute} from '../src/extension.ts';
import {readGateway} from '../src/local-store.ts';
import type {GatewayProfile} from '../src/profiles.ts';

const gateway='https://example.invalid/prefix/v1';
const fixtureKey='fixture-login-credential';
async function home(t:TestContext):Promise<GatewayProfile>{
  const root=await mkdtemp(join(tmpdir(),'omni-login-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  return {agentDir:join(root,'agent'),profilesDir:join(root,'profiles'),name:'default',broker:false};
}
async function harness(profile:GatewayProfile,options:Record<string,string>={},reply?:(url:URL)=>Response){
  const calls:string[]=[],configs:ProviderConfig[]=[],notices:string[]=[];
  const commands=new Map<string,Parameters<ExtensionAPI['registerCommand']>[1]>();
  let label='';
  const pi:Pick<ExtensionAPI,'on'|'setLabel'|'registerProvider'|'registerCommand'>={on(){},setLabel(name){label=name;},registerProvider(id,config){if(id==='omniroute')configs.push(config);},registerCommand(id,command){commands.set(id,command);}};
  const get=async(url:Parameters<typeof fetch>[0],init?:RequestInit)=>{
    const parsed=new URL(String(url));calls.push(parsed.pathname);
    assert.equal(parsed.origin,'https://example.invalid');assert.equal(init?.method,'GET');assert.equal(init?.redirect,'error');
    assert.equal(new Headers(init?.headers).get('authorization'),`Bearer ${fixtureKey}`);
    if(reply)return reply(parsed);
    if(parsed.pathname.endsWith('/models'))return Response.json({data:[{id:'model'}]});
    if(parsed.pathname.endsWith('/sessions'))return Response.json({sessions:[],offset:0,limit:1,total:0});
    return new Response(null,{status:403});
  };
  await installOmniRoute(pi as ExtensionAPI,options,get as typeof fetch,()=>{throw new Error('no inference');},profile);
  const auth=configs.find(c=>c.oauth)?.oauth;
  const login=async(answers:string[],signal?:AbortSignal,masked=true)=>{
    assert.ok(auth);
    return auth.login({onAuth:()=>assert.fail('No browser handoff'),signal,
      ...(masked?{onBrowserSession:async()=>{throw new Error('No browser');}}:{}),
      onPrompt:async prompt=>{
        assert.ok(!prompt.message.includes(fixtureKey));
        const answer=answers.shift();assert.ok(answer!==undefined,prompt.message);
        if(answer===fixtureKey)assert.equal(prompt.secret,true);
        return answer;
      },onProgress:message=>notices.push(message)});
  };
  return {calls,configs,commands,notices,auth,login,label};
}

test('a clean profile offers native login without sending a key, verifies a protected endpoint and binds just the prefix',async t=>{
  const profile=await home(t),h=await harness(profile);
  assert.equal(h.auth?.name,'omniroute');assert.equal(h.label,'omniroute');assert.equal(h.calls.length,0);
  assert.equal(await h.login(['https://example.invalid/prefix/','yes',fixtureKey]),fixtureKey);
  assert.deepEqual(h.calls,['/prefix/v1/models','/prefix/v1/me/sessions']);
  assert.equal(await readGateway(profile.agentDir),gateway);
  const registration=h.configs.findLast(c=>c.fetchDynamicModels);
  assert.ok(registration?.usage);assert.equal(registration?.apiKey,undefined);
  assert.equal(registration?.baseUrl,gateway);
  assert.doesNotMatch(JSON.stringify([h.configs,h.notices]),/fixture-login-credential/);
  assert.doesNotMatch(await readFile(join(profile.agentDir,'omniroute','gateway.json'),'utf8'),/fixture-login-credential/);
  const next=await harness(profile);
  assert.equal(next.configs.find(c=>c.fetchDynamicModels)?.baseUrl,gateway);
  assert.equal(next.calls.length,0);
  for(const root of ['https://other.invalid/prefix/v1','https://example.invalid/different/v1']){
    const changed=await harness(profile,{OMNIROUTE_BASE_URL:root,OMNIROUTE_API_KEY:'different'});
    assert.ok(!changed.configs.some(c=>c.fetchDynamicModels));assert.deepEqual(changed.calls,[]);
    const prompts:string[]=[];
    await changed.commands.get('omniroute')!.handler('setup profile list',{ui:{notify:(message:string)=>prompts.push(message)}} as never);
    assert.match(prompts[0],/\/omniroute setup profile add/);
    assert.deepEqual(changed.calls,[]);
  }
});

test('the first-run setup dialog uses a masked key prompt without a browser handoff',async t=>{
  const profile=await home(t),h=await harness(profile);
  assert.equal(await h.login([gateway,'yes',fixtureKey],new AbortController().signal,false),fixtureKey);
  assert.equal(await readGateway(profile.agentDir),gateway);
});

test('catalog access alone never verifies the key; denied and malformed credentials are not stored',async t=>{
  const profile=await home(t),settings={OMNIROUTE_BASE_URL:gateway};
  for(const invalid of ['!private-command','OMNIROUTE_API_KEY','PATH','N/A','foo\r\n','   ']){
    const h=await harness(profile,settings);
    await assert.rejects(h.login(['yes',invalid]),/API key/);
    assert.equal(h.calls.length,0);
  }
  const invalid=await harness(profile,settings,()=>new Response('sensitive body',{status:401}));
  await assert.rejects(invalid.login(['yes',fixtureKey]),error=>error instanceof Error && /401/.test(error.message) && !/sensitive|fixture-login/.test(error.message));
  const unauthorized=await harness(profile,settings,url=>url.pathname.endsWith('/models')?Response.json({data:[{id:'visible'}]}):
    new Response(null,{status:401}));
  await assert.rejects(unauthorized.login(['yes',fixtureKey,'save']),/401/);
  assert.equal(await readGateway(profile.agentDir),undefined);
  const restricted=await harness(profile,settings,url=>url.pathname.endsWith('/models')?Response.json({data:[{id:'visible'}]}):new Response(null,{status:403}));
  await assert.rejects(restricted.login(['yes',fixtureKey,'no']),/not verified|cancel/i);
  assert.equal(await readGateway(profile.agentDir),undefined);
  assert.ok(!restricted.calls.some(p=>p.endsWith('/status')));
  assert.equal(await restricted.login(['yes',fixtureKey,'save']),fixtureKey);
});

test('a sessions refusal cannot overrule verified independent usage or silently approve an unverified key',async t=>{
  for(const code of [200,403,404]){
    const profile=await home(t);
    const h=await harness(profile,{OMNIROUTE_BASE_URL:gateway},url=>{
      if(url.pathname.endsWith('/models'))return Response.json({data:[{id:'visible'}]});
      if(url.pathname.endsWith('/sessions'))return new Response(null,{status:401});
      return code===200?Response.json({allowed:true,personal:{dailyLimitUsd:10,dailySpentUsd:3}}):new Response(null,{status:code});
    });
    if(code!==200){
      await assert.rejects(h.login(['yes',fixtureKey,'cancel']),/not verified/i);
      assert.equal(await readGateway(profile.agentDir),undefined);
    }
    assert.equal(await h.login(code===200?['yes',fixtureKey]:['yes',fixtureKey,'save']),fixtureKey);
    assert.deepEqual(h.calls.slice(-3),['/prefix/v1/models','/prefix/v1/me/sessions','/prefix/api/usage/om-usage']);
  }
});

for(const token of [`olx_${'a'.repeat(26)}_${'b'.repeat(52)}`,'omniroute-no-auth'])
test(`a launcher ${token.startsWith('olx_')?'token':'no-auth sentinel'} cannot become a permanent credential or compete for the provider`,async t=>{
  for(const url of [undefined,gateway]){
    const profile=await home(t);
    const h=await harness(profile,{OMNIROUTE_API_KEY:token,...(url?{OMNIROUTE_BASE_URL:url}:{})});
    assert.equal(h.configs.length,0);
    assert.equal(h.calls.length,0);
    const messages:string[]=[];
    await h.commands.get('omniroute')!.handler('doctor',{ui:{notify:(text:string)=>messages.push(text)}} as never);
    assert.match(messages.join(' '),/launch/i);
    assert.ok(!messages.join(' ').includes(token));
    assert.equal(await readGateway(profile.agentDir),undefined);
  }
  const profile=await home(t),h=await harness(profile);
  await assert.rejects(h.login([gateway,'yes',token]),/temporary|launch/i);
  assert.deepEqual(h.calls,[]);
  assert.equal(await readGateway(profile.agentDir),undefined);
});

test('commands visible before first login become usable without rebuilding the original menu',async t=>{
  const h=await harness(await home(t));
  const notices:string[]=[];
  const ctx={ui:{notify:(message:string)=>notices.push(message)}} as never;
  const before=h.commands.get('omniroute')!;
  await before.handler('setup controls',ctx);assert.match(notices.pop()!,/login omniroute/);
  assert.equal(h.calls.length,0);
  await h.login([gateway,'yes',fixtureKey]);
  await before.handler('setup controls',ctx);
  assert.equal(JSON.parse(notices.pop()!).inspectRequests,true);
  assert.ok(before.getArgumentCompletions!('setup controls compression')?.some(option=>option.value==='setup controls compression off'));
});

test('login declines insecure and redirected credentials, aborts and unmasked prompts before contacting a gateway',async t=>{
  const profile=await home(t),h=await harness(profile);
  for(const invalid of ['http://untrusted.invalid','https://user:pw@example.invalid','https://example.invalid?key=private','https://example.invalid/#fragment']){
    await assert.rejects(h.login([invalid]),error=>error instanceof Error&&!/private|#fragment|user:pw|example\.invalid/.test(error.message));
  }
  await assert.rejects(h.login([gateway,'no']),/cancel/i);
  await assert.rejects(h.login(['https://example.invalid/fixture%2Dlogin-credential/v1','yes',fixtureKey]),/URL|gateway/i);
  await assert.rejects(h.login([],AbortSignal.abort()),/abort/i);
  await assert.rejects(h.login([],undefined,false),/interactive|masked/i);
  assert.equal(h.calls.length,0);assert.equal(await readGateway(profile.agentDir),undefined);
});

test('environment authentication remains available; importing it is explicit, and unrelated brokers are not enrolled',async t=>{
  const profile=await home(t),env={OMNIROUTE_BASE_URL:gateway,OMNIROUTE_API_KEY:fixtureKey};
  const h=await harness(profile,env);
  assert.equal(h.configs.find(c=>c.fetchDynamicModels)?.apiKey,'OMNIROUTE_API_KEY');
  assert.equal(h.auth?.name,'omniroute');assert.equal(await h.login(['import'],undefined,false),fixtureKey);
  const broker=await harness({...await home(t),broker:true},env);
  await assert.rejects(broker.login([]),/broker/i);
  assert.equal(broker.calls.length,0);
});
