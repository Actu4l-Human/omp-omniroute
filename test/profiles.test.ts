import test from 'node:test';
import assert from 'node:assert/strict';
import {cp,mkdtemp,mkdir,stat,readFile,readdir,realpath,rm,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import type {ExtensionAPI} from '@oh-my-pi/pi-coding-agent';
import {readGateway} from '../src/local-store.ts';
import {registerProfileCommands,type GatewayProfile} from '../src/profiles.ts';

function profileCommands(profile:GatewayProfile,register=registerProfileCommands) {
  const commands=new Map<string,Parameters<ExtensionAPI['registerCommand']>[1]>();
  const pi:Pick<ExtensionAPI,'registerCommand'>={registerCommand(id,options){commands.set(id,options);}};
  const names=['home','work','team','linked','lookalike','nested','a'.repeat(64)];
  register({pi:pi as ExtensionAPI,add:pi.registerCommand},{...profile,
    resolveProfileRoot:profile.resolveProfileRoot??(name=>names.includes(name)?join(profile.profilesDir,name):undefined),
  });
  let consent=false,prompts=0,address='https://work.invalid/team';
  const output:string[]=[],confirmations:string[]=[];
  const ctx={hasUI:true,ui:{
    notify:(msg:string)=>output.push(msg),
    input:async()=>{prompts++;return address;},
    confirm:async(_title:string,description:string)=>{confirmations.push(description);return consent;},
  }};
  const run=async(args:string,id='setup profile')=>{
    const handler=commands.get(id)!.handler;
    await handler(args,ctx as unknown as Parameters<typeof handler>[1]);
  };
  return {run,output,confirmations,approve:()=>{consent=true;},setAddress:(value:string)=>{address=value;},get prompts(){return prompts;}};
}

test('profile creation needs consent and creates a new native launch scope without copying authentication',async t=>{
  const root=await mkdtemp(join(tmpdir(),'omni-profiles-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const profilesDir=join(root,'profiles'),agentDir=join(root,'agent');
  const fixture=profileCommands({agentDir,profilesDir,name:'default',broker:false});
  const {run,output}=fixture;
  for(const name of ['..','../owned','/outside','default','Name With Spaces','CON','con.txt','work.','work\t','work ','a/b','a'.repeat(65)])await run(`add ${name}`);
  assert.equal(fixture.prompts,0);
  await run('add work');assert.deepEqual(await readdir(root),[]);
  fixture.approve();
  await run('add work');
  const work=join(profilesDir,'work','agent');
  assert.equal(await readGateway(work),'https://work.invalid/team/v1');
  assert.equal(await realpath(join(work,'extensions','omniroute')),await realpath(resolve(import.meta.dirname,'..')));
  assert.deepEqual((await readdir(work)).sort(),['extensions','omniroute']);
  assert.match(output.at(-1)!,/omp --profile work/);
  fixture.setAddress('https://other.invalid');
  await run('add work');assert.match(output.at(-1)!,/already exists/i);
  assert.equal(await readGateway(work),'https://work.invalid/team/v1');
  fixture.setAddress('https://work.invalid/team');
  const freshMax='a'.repeat(64);
  await run(`add ${freshMax}`);
  assert.equal(await readGateway(join(profilesDir,freshMax,'agent')),'https://work.invalid/team/v1');
  await run('list');assert.match(output.at(-1)!,/work/);
  assert.ok(!output.some(s=>s.includes('work.invalid')));
  const elsewhere=await mkdtemp(join(tmpdir(),'unrelated-'));t.after(()=>rm(elsewhere,{recursive:true,force:true}));
  await symlink(elsewhere,join(profilesDir,'linked'),process.platform==='win32'?'junction':'dir');
  await run('add linked');assert.deepEqual(await readdir(elsewhere),[]);
  await mkdir(agentDir,{recursive:true});
  await run('export','setup icon');
  const iconFile=join(agentDir,'omniroute','omniroute.png');
  const png=await readFile(iconFile);
  assert.equal(png.readUInt32BE(0),0x89504e47);assert.equal(png.readUInt32BE(16),64);assert.equal(png.readUInt32BE(20),64);
  if(process.platform!=='win32')assert.equal((await stat(iconFile)).mode&0o077,0);
  assert.deepEqual(await readdir(agentDir),['omniroute']);
});

test('profile setup refuses a resolved directory outside the nominated profiles root',async t=>{
  const root=await mkdtemp(join(tmpdir(),'omni-escaped-profile-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const profilesDir=join(root,'profiles'),agentDir=join(root,'agent');
  const fixture=profileCommands({agentDir,profilesDir,name:'default',broker:false,
    resolveProfileRoot:name=>join(root,name)});
  fixture.approve();
  await fixture.run('add work');
  assert.equal(fixture.prompts,0);
  assert.deepEqual(await readdir(root),[]);
});

async function relocatedCommands(source:string,profile:GatewayProfile){
  const repo=resolve(import.meta.dirname,'..');
  await mkdir(source,{recursive:true});
  await Promise.all(['src','index.ts','package.json'].map(name=>cp(join(repo,name),join(source,name),{recursive:true})));
  // Load the real command from a disposable install to exercise import.meta.url.
  const {registerProfileCommands:register}=await import(pathToFileURL(join(source,'src','profiles.ts')).href);
  return profileCommands(profile,register);
}

test('a marketplace profile pins only the gateway and gives native install commands',async t=>{
  const root=await mkdtemp(join(tmpdir(),'omni-marketplace-profile-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const profilesDir=join(root,'profiles'),current=join(profilesDir,'home'),agentDir=join(current,'agent'),pluginsDir=join(current,'plugins');
  const source=join(pluginsDir,'cache','plugins','actu4l-human___omniroute___4.2.0');
  const fixture=await relocatedCommands(source,{agentDir,profilesDir,pluginsDir,name:'home',broker:false});
  await mkdir(agentDir);
  const original=new Map([
    [join(agentDir,'auth.db'),'credential fixture'],
    [join(agentDir,'config.yml'),'settings fixture'],
    [join(current,'.env'),'OMNIROUTE_API_KEY=fixture-only'],
    [join(pluginsDir,'installed_plugins.json'),JSON.stringify({version:2,plugins:{'omniroute@actu4l-human':[
      {scope:'user',installPath:source,version:'4.2.0',installedAt:'2026-12-18T00:00:00.000Z',lastUpdated:'2026-12-18T00:00:00.000Z'},
    ]}})],
    [join(current,'marketplaces.json'),JSON.stringify({version:1,marketplaces:[{name:'actu4l-human',sourceUri:'Actu4l-Human/omp-marketplace'}]})],
  ]);
  for(const [path,value] of original)await writeFile(path,value);
  await fixture.run('add work');
  assert.match(fixture.confirmations[0],/install.*separately/i);
  assert.match(fixture.confirmations[0],/no credentials or settings are copied/i);
  assert.deepEqual(await readdir(profilesDir),['home']);
  fixture.approve();
  await fixture.run('add work');
  const target=join(profilesDir,'work'),work=join(target,'agent');
  assert.equal(await readGateway(work),'https://work.invalid/team/v1');
  assert.deepEqual(await readdir(target),['agent']);
  assert.deepEqual(await readdir(work),['omniroute']);
  assert.deepEqual(await readdir(join(work,'omniroute')),['gateway.json']);
  assert.match(fixture.output.at(-1)!,/omp --profile work plugin marketplace add Actu4l-Human\/omp-marketplace\nomp --profile work plugin install omniroute@actu4l-human\nomp --profile work\n.*\/login omniroute/);
  for(const [path,value] of original)assert.equal(await readFile(path,'utf8'),value);
});

test('other catalogs never leave a cache link or recommend a different publisher',async t=>{
  const root=await mkdtemp(join(tmpdir(),'omni-other-catalog-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const profilesDir=join(root,'profiles'),agentDir=join(root,'agent'),pluginsDir=join(root,'plugins');
  const source=join(pluginsDir,'cache','plugins','another___gateway___4.2.0');
  const fixture=await relocatedCommands(source,{agentDir,profilesDir,pluginsDir,name:'default',broker:false});
  fixture.approve();
  await fixture.run('add team');
  const target=join(profilesDir,'team','agent');
  assert.deepEqual(await readdir(target),['omniroute']);
  assert.equal(await readGateway(target),'https://work.invalid/team/v1');
  assert.match(fixture.output.at(-1)!,/your trusted marketplace/);
  assert.doesNotMatch(fixture.output.at(-1)!,/actu4l-human|another___/i);
});

test('a similar directory outside the cache or a nested checkout still uses the manual link',async t=>{
  const root=await mkdtemp(join(tmpdir(),'omni-manual-profile-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const profilesDir=join(root,'profiles'),agentDir=join(root,'agent'),pluginsDir=join(root,'plugins');
  for(const [name,source] of [
    ['lookalike',join(root,'checkout','plugins','cache','plugins','actu4l-human___omniroute___4.2.0')],
    ['nested',join(pluginsDir,'cache','plugins','actu4l-human___omniroute___4.2.0','checkout')],
  ]){
    const fixture=await relocatedCommands(source,{agentDir,profilesDir,pluginsDir,name:'default',broker:false});
    fixture.approve();
    await fixture.run(`add ${name}`);
    assert.equal(await realpath(join(profilesDir,name,'agent','extensions','omniroute')),await realpath(source));
    assert.match(fixture.confirmations[0],/link this extension/);
    assert.doesNotMatch(fixture.output.at(-1)!,/plugin (?:marketplace add|install)/);
  }
});
