import assert from 'node:assert/strict';
import {chmod,link,mkdir,mkdtemp,readFile,readdir,realpath,rm,stat,symlink,writeFile} from 'node:fs/promises';
import {homedir,tmpdir} from 'node:os';
import {isAbsolute,join,relative} from 'node:path';
import {afterEach,test} from 'bun:test';
import type {ExtensionAPI,ExtensionCommandContext} from '@oh-my-pi/pi-coding-agent';
import {__saveDirsForTests,getActiveProfile,getAgentDir,setProfile} from '@oh-my-pi/pi-utils';
import {pinGateway,readGateway} from '../src/local-store.ts';
import {activeProfile,registerProfileCommands} from '../src/profiles.ts';
import {inspectSetup,registerSetup} from '../src/setup.ts';

const baseUrl='https://gateway.invalid/team/v1';
const generated=`providers:
  omniroute:
    baseUrl: ${baseUrl}
    api: openai-completions
    apiKey: OMNIROUTE_API_KEY
    authHeader: true
    disableStrictTools: true
    discovery:
      type: openai-models-list
      injectV1: false
`;

const windows=process.platform==='win32';
let root:string|undefined;
afterEach(async()=>{
  if(root)await rm(root,{recursive:true,force:true});
  root=undefined;
});

async function fixture(name='models.yml') {
  root=await mkdtemp(join(await realpath(tmpdir()),'omniroute-setup-'));
  const agentDir=join(root,'agent');
  await mkdir(agentDir,{mode:0o700});
  const profile={agentDir,profilesDir:join(root,'profiles'),name:'default',broker:false};
  const file=join(agentDir,name),notices:string[]=[],dialogs:string[]=[];
  let handler:Parameters<ExtensionAPI['registerCommand']>[1]['handler']|undefined;
  const api={registerCommand(id:string,opts:Parameters<ExtensionAPI['registerCommand']>[1]){
    if(id==='setup')handler=opts.handler;
  }} as ExtensionAPI;
  const settings={launched:false,environment:false,baseUrl:undefined as string|undefined};
  registerSetup({pi:api,add:api.registerCommand},profile,()=>settings);
  const controls={input:undefined as string|undefined,select:async(_opts?:{onTimeout:()=>void})=>undefined as string|undefined,
    source:undefined as string|undefined,explicit:undefined as string|undefined,
    endpoint:undefined as string|undefined,runtime:[] as {kind:'register';name:string;sourceId:string;config:object}[]};
  const ctx={hasUI:true,mode:'tui',isIdle:()=>true,modelRegistry:{modelsConfigPath:()=>file,
    mirrorInputs:()=>({modelsPath:controls.explicit,ignoreLocalModelConfig:false}),
    getProviderBaseUrl:()=>controls.endpoint,
    authStorage:{keys:{source:()=>controls.source?{kind:controls.source}:undefined}},
    subscribeMirror:()=>({snapshot:{changes:controls.runtime},unsubscribe:()=>{}}),
  },ui:{notify:(msg:string)=>notices.push(msg),input:async(label:string)=>{dialogs.push(label);return controls.input;},
    select:async(label:string,options:string[],opts:{initialIndex:number;onTimeout:()=>void})=>{
      dialogs.push(label);assert.match(options[opts.initialIndex],/^No\b/);
      return controls.select(opts);
    },
  }} as unknown as ExtensionCommandContext;
  return {agentDir,profile,file,settings,controls,notices,dialogs,
    run:(args:string)=>handler!(args,ctx),write:(text:string)=>writeFile(file,text,{mode:0o600})};
}

test('a named gateway profile uses the native config root without changing the active profile or environment',async()=>{
  root=await mkdtemp(join(await realpath(tmpdir()),'omniroute-profile-root-'));
  const restoreDirs=__saveDirsForTests();
  const configRoot=join(root,'.custom-omp'),xdg=join(root,'xdg');
  const configDir=relative(homedir(),configRoot);
  assert.ok(!isAbsolute(configDir));
  const env={PI_CONFIG_DIR:configDir,XDG_CONFIG_HOME:xdg,XDG_DATA_HOME:xdg};
  const original=Object.keys(env).map(key=>[key,process.env[key]] as const);
  for(const [key,value] of Object.entries(env))process.env[key]=value;
  try{
    const profiles=join(configRoot,'profiles'),agentDir=join(profiles,'current','agent');
    const xdgTarget=join(xdg,'omp','profiles','work');
    await mkdir(agentDir,{recursive:true});
    await mkdir(xdgTarget,{recursive:true});
    const malformedEntry=join(profiles,'bad name','agent');
    await mkdir(malformedEntry,{recursive:true});
    await pinGateway(malformedEntry,baseUrl);
    setProfile('current');
    const profile=await activeProfile();
    assert.equal(profile.agentDir,agentDir);
    const commands=new Map<string,Parameters<ExtensionAPI['registerCommand']>[1]>();
    const pi={registerCommand:(name:string,opts:Parameters<ExtensionAPI['registerCommand']>[1])=>{commands.set(name,opts);}} as ExtensionAPI;
    registerProfileCommands({pi,add:pi.registerCommand},profile);
    let approved=false,prompts=0;
    const notices:string[]=[],ctx={hasUI:true,ui:{notify:(message:string)=>notices.push(message),
      input:async()=>{prompts++;return baseUrl;},confirm:async()=>approved}} as unknown as ExtensionCommandContext;
    const run=(args:string)=>commands.get('setup profile')!.handler(args,ctx);
    for(const name of ['default','work\t','work ','Name','com4.txt','a'.repeat(65)])await run(`add ${name}`);
    assert.equal(prompts,0);
    assert.ok(notices.every(message=>!message.includes('com4.txt')));
    await run('add work');
    assert.deepEqual((await readdir(profiles)).sort(),['bad name','current']);
    approved=true;
    await run('add work');
    assert.equal(await readGateway(join(profiles,'work','agent')),baseUrl);
    assert.deepEqual(await readdir(xdgTarget),[]);
    await run('list');
    assert.match(notices.at(-1)!,/Active OMP profile: current\nomp --profile work/);
    assert.doesNotMatch(notices.at(-1)!,/bad name/);
    assert.equal(getActiveProfile(),'current');
    assert.equal(getAgentDir(),agentDir);
    assert.equal(process.env.OMP_PROFILE,'current');
    assert.equal(process.env.PI_CODING_AGENT_DIR,agentDir);
  }finally{
    for(const [key,value] of original){if(value===undefined)delete process.env[key];else process.env[key]=value;}
    restoreDirs();
  }
});

test('inspection honors host YAML precedence and the default legacy JSON fallback, not icons or model overrides',async()=>{
  const f=await fixture();
  assert.equal((await inspectSetup(f.profile,baseUrl)).conflict,false);
  await writeFile(join(f.agentDir,'models.json'),JSON.stringify(Bun.YAML.parse(generated)));
  assert.equal((await inspectSetup(f.profile,baseUrl)).conflict,true);
  await writeFile(join(f.agentDir,'models.yaml'),`providerIcons:\n  omniroute: route\nproviders:\n  omniroute:\n    modelOverrides:\n      v/a:\n        maxTokens: 512\n  unrelated:\n    baseUrl: https://unrelated.invalid/v1\n    apiKey: EXAMPLE_API_KEY\n    api: openai-completions\n    discovery: { type: openai-models-list }\n`);
  assert.equal((await inspectSetup(f.profile,baseUrl)).conflict,false);
  await f.write(generated);
  assert.equal((await inspectSetup(f.profile,baseUrl)).conflict,true);
  const cliGenerated=generated.replace('    disableStrictTools: true\n','').replace('      injectV1: false\n','');
  await f.write(cliGenerated.replace('/team/v1','/team'));
  assert.doesNotMatch((await inspectSetup(f.profile,baseUrl)).message,/prefix/i);
  await f.write(cliGenerated);
  const mismatch=await inspectSetup(f.profile,'https://gateway.invalid/other/v1');
  assert.match(mismatch.message,/prefix/i);
  assert.doesNotMatch(mismatch.message,/gateway\.invalid|omniroute-setup-/);
});

test.skipIf(windows)('migration backs up the original and removes only generated discovery fields after consent, preserving roles and nested overrides',async()=>{
  const f=await fixture('models.yaml');
  await pinGateway(f.agentDir,baseUrl);
  const roles='modelRoles:\n  default: omniroute/v/a:high\n';
  await writeFile(join(f.agentDir,'config.yml'),roles);
  const after=`providerIcons:\n  omniroute: route\nproviders:\n  omniroute:\n    modelOverrides:\n      v/a:\n        name: A route\n        compat:\n          supportsStore: false\n  other:\n    apiKey: unrelated-private-value\n# adjacent comment\n`;
  const original=after.replace('providers:\n  omniroute:\n',generated);
  await f.write(original);
  await f.run('migrate');
  assert.equal(await readFile(f.file,'utf8'),original);
  assert.deepEqual((await readdir(f.agentDir)).sort(),['config.yml','models.yaml','omniroute']);
  assert.match(f.dialogs.join('\n'),/models\.yaml/);
  assert.match(f.dialogs.join('\n'),/discovery/);
  assert.doesNotMatch(f.dialogs.join('\n'),/unrelated-private-value|gateway\.invalid|omniroute-setup-/);
  f.controls.select=async opts=>{opts!.onTimeout();return 'Migrate';};
  await f.run('migrate');
  assert.equal(await readFile(f.file,'utf8'),original);
  f.controls.select=async()=>'Migrate';
  await f.run('migrate');
  assert.equal(await readFile(f.file,'utf8'),after);
  assert.equal(await readFile(join(f.agentDir,'config.yml'),'utf8'),roles);
  const backup=(await readdir(f.agentDir)).find(name=>name.startsWith('models.yaml.omniroute-') && name.endsWith('.bak'))!;
  assert.equal(await readFile(join(f.agentDir,backup),'utf8'),original);
  if(process.platform!=='win32')assert.equal((await stat(join(f.agentDir,backup))).mode&0o077,0);
  assert.equal((await inspectSetup(f.profile,baseUrl)).conflict,false);
  assert.match(f.notices.at(-1)!,/fresh|restart|relaunch/i);
});

test.skipIf(windows)('without a pin, migration requires a matching separately entered API root and refuses custom or secret-bearing provider configs',async()=>{
  const f=await fixture();
  f.controls.select=async()=>'Migrate';
  await f.write(generated);
  f.controls.input='https://gateway.invalid/wrong/v1';
  await f.run('migrate');
  assert.equal(await readFile(f.file,'utf8'),generated);
  f.controls.input=baseUrl;
  for(const content of [generated.replace('OMNIROUTE_API_KEY','must-not-appear-here'),
    generated.replace('    discovery:','    headers: { Authorization: must-not-appear-here }\n    discovery:'),
    generated.replace('    discovery:','    discovery: &custom'),
    generated.replace('    authHeader: true','    authHeader: true\n    authHeader: true')]){
    await f.write(content);
    await f.run('migrate');
    assert.equal(await readFile(f.file,'utf8'),content);
  }
  assert.doesNotMatch(f.notices.join('\n')+f.dialogs.join('\n'),/must-not-appear-here|gateway\.invalid/);
  assert.deepEqual(await readdir(f.agentDir),['models.yml']);
  await f.write(generated);
  await f.run('migrate');
  assert.deepEqual(Bun.YAML.parse(await readFile(f.file,'utf8')),{providers:{}});
});

test.skipIf(windows)('managed dotfiles are readable for coexistence checks but never writable migration targets',async()=>{
  const f=await fixture(),target=join(f.agentDir,'managed.yml');
  const unrelated='providers:\n  unrelated:\n    api: openai-completions\n';
  await writeFile(target,unrelated);
  await symlink('managed.yml',f.file);
  assert.equal((await inspectSetup(f.profile,baseUrl)).conflict,false);
  await writeFile(target,generated);
  assert.match((await inspectSetup(f.profile,baseUrl)).message,/competing configured discovery/i);
  await f.run('migrate');assert.equal(await readFile(target,'utf8'),generated);
  await rm(f.file);
  await f.write(unrelated);await chmod(f.file,0o664);
  assert.equal((await inspectSetup(f.profile,baseUrl)).conflict,false);
  await f.write(generated);
  assert.equal((await inspectSetup(f.profile,baseUrl)).conflict,true);
  await f.run('migrate');assert.equal(await readFile(f.file,'utf8'),generated);
  assert.deepEqual(f.dialogs,[]);
});

test.skipIf(windows)('migration refuses a hard-linked config and preserves edits made during the approval dialog',async()=>{
  const f=await fixture();
  await pinGateway(f.agentDir,baseUrl);
  await f.write(generated);
  const alias=join(f.agentDir,'other.yml');
  await link(f.file,alias);
  f.controls.select=async()=>'Migrate';
  await f.run('migrate');
  assert.equal(await readFile(alias,'utf8'),generated);
  assert.equal(f.dialogs.length,0);
  await rm(alias);
  const changed=`# edited while approval was open\n${generated}`;
  f.controls.select=async()=>{await f.write(changed);return 'Migrate';};
  await f.run('migrate');
  assert.equal(await readFile(f.file,'utf8'),changed);
  assert.deepEqual((await readdir(f.agentDir)).sort(),['models.yml','omniroute']);
  assert.match(f.notices.at(-1)!,/changed/i);
});

test('explicit JSONC is diagnosed but never edited and is not a default legacy fallback',async()=>{
  const f=await fixture('models.jsonc');
  await pinGateway(f.agentDir,baseUrl);
  const content=`// legacy host config\n${JSON.stringify(Bun.YAML.parse(generated)).replace(/}$/,',}')}`;
  await f.write(content);
  assert.equal((await inspectSetup(f.profile,baseUrl)).conflict,false);
  f.controls.explicit=f.file;
  await f.run('check');
  assert.match(f.notices.at(-1)!,/competing.*models\.jsonc/i);
  await f.run('migrate');
  assert.match(f.notices.at(-1)!,/review.*manually/i);
  assert.equal(await readFile(f.file,'utf8'),content);
  assert.deepEqual((await readdir(f.agentDir)).sort(),['models.jsonc','omniroute']);
});

test.skipIf(!windows)('Windows setup previews manual migration rather than writing an unverified backup ACL',async()=>{
  const f=await fixture();
  await pinGateway(f.agentDir,baseUrl);
  await f.write(generated);
  f.controls.select=async()=>'Migrate';
  await f.run('migrate');
  assert.deepEqual(await readdir(f.agentDir),['models.yml','omniroute']);
  assert.equal(await readFile(f.file,'utf8'),generated);
  assert.match(f.notices.at(-1)!,/owner-only.*roles/s);
  assert.doesNotMatch(f.notices.at(-1)!,/gateway\.invalid/);
});

test('a provider referencing the trusted launch key does not imply a model file supplied the key',async()=>{
  const f=await fixture();
  Object.assign(f.settings,{environment:true,launched:true,owns:()=>true});
  f.controls.source='config';
  await f.run('check');
  const note=f.notices.at(-1)!;
  assert.match(note,/Credential source: .*environment/);
  assert.doesNotMatch(note,/Credential source: model configuration/);
});

test('setup check diagnoses another runtime source and reports only the credential kind',async()=>{
  const f=await fixture();
  f.settings.baseUrl=baseUrl;
  f.controls.source='runtime';
  f.controls.endpoint='https://alternate.invalid/team/v1';
  f.controls.runtime=[{kind:'register',name:'omniroute',sourceId:'/private/node_modules/@cruxexperts/cruxomni-omp-client/index.ts',
    config:{baseUrl:f.controls.endpoint,apiKey:'must-not-appear-here'}}];
  await f.run('check');
  const message=f.notices.at(-1)!;
  assert.match(message,/competing.*runtime|runtime.*competing/i);
  assert.match(message,/credential source.*runtime/i);
  assert.match(message,/\/extensions/);
  assert.doesNotMatch(message,/must-not-appear-here|alternate\.invalid|\/private/);
});
