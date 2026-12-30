import test from 'node:test';
import assert from 'node:assert/strict';
import {execSync,spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {mkdir,mkdtemp,readFile,rm,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {parse} from 'yaml';
import {testEnvironment} from './run-bun.ts';

// Execute only the Node checks, never the release, credential or publication steps.
function program(workflow:string,job:string,id:string):string {
  const file=new URL(`../.github/workflows/${workflow}.yml`,import.meta.url);
  const steps=parse(readFileSync(file,'utf8')).jobs[job].steps;
  const step=steps.find((entry:{id?:string})=>entry.id===id);
  const body=step?.run?.match(/<<'NODE'\n([\s\S]*?)\nNODE/)?.[1]??step?.run?.match(/node --input-type=module -e '\n([\s\S]*?)\n'/)?.[1];
  assert.ok(body,`Missing ${workflow}/${job}/${id} check`);
  return body;
}
const pack=program('ci','verify','pack');
const filename='actu4l-human-omp-omniroute-2.0.0.tgz';
const bytes=Buffer.from('canonical tarball bytes');
const sha256=createHash('sha256').update(bytes).digest('hex');
const metadata=JSON.stringify({'@actu4l-human/omp-omniroute':{
  name:'@actu4l-human/omp-omniroute',version:'2.0.0',filename,
  files:['package.json','index.ts','README.md','CHANGELOG.md','LICENSE','.env.example','overrides.example.json',
    'src/extension.ts','src/install.ts','src/optional.ts'].map(path=>({path})),
}});

async function run(body:string,env:Record<string,string>,files:Record<string,string|Buffer>,linked=false,manifest?:object,lock?:object){
  const root=await mkdtemp(join(tmpdir(),'omp-artifact-'));
  try{
    const dist=join(root,'dist'),output=join(root,'outputs');
    await mkdir(dist);
    if(body===pack){
      await mkdir(join(root,'src'));
      for(const file of ['extension.ts','install.ts','optional.ts'])await writeFile(join(root,'src',file),'export {};');
    }
    if(manifest)await writeFile(join(root,'package.json'),JSON.stringify(manifest));
    if(lock)await writeFile(join(root,'package-lock.json'),JSON.stringify(lock));
    for(const [name,data] of Object.entries(files))await writeFile(join(dist,name),data);
    if(linked){
      await writeFile(join(root,'other.tgz'),bytes);
      await symlink(join(root,'other.tgz'),join(dist,filename));
    }
    await writeFile(output,'');
    const result=spawnSync(process.execPath,['--input-type=module'],{
      cwd:root,input:body,encoding:'utf8',timeout:5000,
      env:{...await testEnvironment(root),GITHUB_OUTPUT:output,...env},
    });
    assert.ifError(result.error);
    assert.equal(result.signal,null,result.stderr);
    const lines=(await readFile(output,'utf8')).trim().split('\n').filter(Boolean);
    return {code:result.status,stderr:result.stderr,outputs:Object.fromEntries(lines.map(line=>line.split('=')))};
  }finally{await rm(root,{recursive:true,force:true,maxRetries:3,retryDelay:100});}
}

test('the isolated title check accepts breaking releases and rejects invalid edits',async()=>{
  const title=program('pr-title','title','conventional');
  for(const PR_TITLE of ['chore(main): release 5.0.0','feat!: update compatibility','ci: reuse verification']){
    assert.equal((await run(title,{PR_TITLE},{})).code,0,PR_TITLE);
  }
  assert.notEqual((await run(title,{PR_TITLE:'not a conventional title'},{})).code,0);
});

test('the required verification gate accepts only the completed strategy and rejects missing or cancelled work',async()=>{
  const gate=program('ci','verification','gate');
  const full={'sdk-policy':'success',verify:'success',integrity:'success',compatibility:'success','host-binary':'success','minimum-host':'success'};
  const reduced={...full,compatibility:'skipped','host-binary':'skipped','minimum-host':'skipped'};
  async function accepted(mode:string,results:Record<string,string>){
    const needs=Object.fromEntries(Object.entries(results).map(([name,result])=>[name,{result}]));
    return (await run(gate,{MODE:mode,RESULTS:JSON.stringify(needs)},{})).code===0;
  }
  assert.equal(await accepted('full',full),true);
  assert.equal(await accepted('metadata',reduced),true);
  assert.equal(await accepted('',full),false);
  assert.equal(await accepted('full',reduced),false);
  assert.equal(await accepted('metadata',{}),false);
  for(const job of Object.keys(full)){
    assert.equal(await accepted('full',{...full,[job]:'skipped'}),false,job);
    assert.equal(await accepted('metadata',{...reduced,[job]:'cancelled'}),false,job);
    assert.equal(await accepted('full',{...full,[job]:'failure'}),false,job);
  }
});

test('only the canonical pack emits the SHA-256 of the package before smoke',async()=>{
  for(const canonical of [true,false]){
    const result=await run(pack,{CANONICAL:String(canonical)},{'pack.json':metadata,[filename]:bytes});
    assert.equal(result.code,0,result.stderr);
    assert.deepEqual(result.outputs,canonical?{filename,sha256}:{filename});
  }
  const incomplete=await run(pack,{CANONICAL:'true'},{'pack.json':metadata.replace('src/optional.ts','src/wrong.ts'),[filename]:bytes});
  assert.notEqual(incomplete.code,0);assert.match(incomplete.stderr,/Missing package file: src\/optional\.ts/);
  assert.deepEqual(incomplete.outputs,{});
  const missing=await run(pack,{CANONICAL:'true'},{'pack.json':metadata});
  assert.notEqual(missing.code,0);
  assert.deepEqual(missing.outputs,{});
});

for(const [workflow,job] of [['ci','host-binary'],['ci','minimum-host'],['ci','integrity'],['release','publish']]){
  const check=program(workflow,job,'integrity');
  const expected={EXPECTED_FILENAME:filename,EXPECTED_SHA256:sha256};
  const valid={[filename]:bytes};
  test(`${job} selects only the original packed file`,async()=>{
    const result=await run(check,expected,valid);
    assert.equal(result.code,0,result.stderr);
    assert.deepEqual(result.outputs,{tarball:`dist/${filename}`});
  });
  for(const [reason,env,files] of [
    ['missing',expected,{}],['extra file',expected,{...valid,'other.tgz':bytes}],
    ['renamed',expected,{'other.tgz':bytes}],['different bytes',expected,{[filename]:'changed'}],
    ['missing digest',{EXPECTED_FILENAME:filename},valid],['missing name',{EXPECTED_SHA256:sha256},valid],
    ['archive digest format',{...expected,EXPECTED_SHA256:`sha256:${sha256}`},valid],
  ] as const){
    test(`${job} refuses a package with ${reason}`,async()=>{
      const result=await run(check,env,files);
      assert.notEqual(result.code,0);
      assert.deepEqual(result.outputs,{});
    });
  }
  test(`${job} refuses a symlink even when the bytes match`,{skip:process.platform==='win32'},async()=>{
    const result=await run(check,expected,{},true);
    assert.notEqual(result.code,0);
    assert.deepEqual(result.outputs,{});
  });
}

test('sdk-policy accepts matching exact SDK pins at or above the minimum host and rejects drift or older pins',async()=>{
  const check=program('ci','sdk-policy','sdk-pins');
  const ai='@oh-my-pi/pi-ai',agent='@oh-my-pi/pi-coding-agent';
  const fixture=(opts:{
    host?:string;tested?:string[];aiPin?:string;agentPin?:string;
    lockRootAi?:string;lockRootAgent?:string;lockModAi?:string;lockModAgent?:string;
  })=>{
    const aiPin=opts.aiPin??'19.8.10',agentPin=opts.agentPin??aiPin;
    return {
      manifest:{
        devDependencies:{[ai]:aiPin,[agent]:agentPin},
        omp:{compatibility:{host:opts.host??'>=19.8.10',tested:opts.tested??['19.8.10']}},
      },
      lock:{
        packages:{
          '':{devDependencies:{[ai]:opts.lockRootAi??aiPin,[agent]:opts.lockRootAgent??agentPin}},
          [`node_modules/${ai}`]:{version:opts.lockModAi??aiPin},
          [`node_modules/${agent}`]:{version:opts.lockModAgent??agentPin},
        },
      },
    };
  };
  for(const [label,opts] of [
    ['pinned equals floor',{host:'>=19.8.10',tested:['19.8.10'],aiPin:'19.8.10'}],
    ['pinned above floor (patch)',{host:'>=19.8.10',tested:['19.8.10','19.8.11'],aiPin:'19.8.11'}],
    ['pinned above floor (minor 10 > 8)',{host:'>=19.8.10',tested:['19.8.10','19.10.0'],aiPin:'19.10.0'}],
    ['pinned above floor (major)',{host:'>=19.8.10',tested:['19.8.10','20.0.0'],aiPin:'20.0.0'}],
  ] as const){
    const {manifest,lock}=fixture(opts);
    const result=await run(check,{},{},false,manifest,lock);
    assert.equal(result.code,0,`${label}: ${result.stderr}`);
  }
  for(const [label,opts] of [
    ['pinned below floor',{host:'>=19.8.10',tested:['19.8.9','19.8.10'],aiPin:'19.8.9'}],
    ['pi-ai and pi-coding-agent mismatch',{host:'>=19.8.10',tested:['19.8.10','19.8.11'],aiPin:'19.8.11',agentPin:'19.8.10'}],
    ['lockfile root drift',{host:'>=19.8.10',tested:['19.8.10','19.8.11'],aiPin:'19.8.11',lockRootAi:'19.8.10'}],
    ['lockfile node_modules drift',{host:'>=19.8.10',tested:['19.8.10','19.8.11'],aiPin:'19.8.11',lockModAgent:'19.8.10'}],
    ['caret range pin',{host:'>=19.8.10',tested:['19.8.10','^19.8.10'],aiPin:'^19.8.10'}],
    ['prerelease pin',{host:'>=19.8.10',tested:['19.8.10','19.8.11-canary.1'],aiPin:'19.8.11-canary.1'}],
    ['leading zero pin',{host:'>=19.8.10',tested:['19.8.10','19.08.10'],aiPin:'19.08.10'}],
    ['pinned missing from tested',{host:'>=19.8.10',tested:['19.8.10'],aiPin:'19.8.11'}],
    ['floor missing from tested',{host:'>=19.8.10',tested:['19.8.11'],aiPin:'19.8.11'}],
    ['invalid host range',{host:'^19.8.10',tested:['19.8.10'],aiPin:'19.8.10'}],
  ] as const){
    const {manifest,lock}=fixture(opts);
    const result=await run(check,{},{},false,manifest,lock);
    assert.notEqual(result.code,0,`expected failure for ${label}`);
  }
});

test('minimum-host selects the declared tested floor, not the newest pin or a range',async()=>{
  const resolve=program('ci','minimum-host','floor');
  for(const [host,tested,expected] of [
    ['>=19.5.1',['19.5.1','19.6.0'],'19.5.1'],
    ['>=20.0.1',['20.0.1','20.1.0'],'20.0.1'],
    ['>=19.5.1',['19.6.0'],undefined],
    ['>=19.5.1 || >=20',['19.5.1'],undefined],
    ['>=19.5.1-beta',['19.5.1-beta'],undefined],
  ] as const){
    const result=await run(resolve,{},{},false,{omp:{compatibility:{host,tested}}});
    assert.equal(result.code===0,!!expected,host);
    assert.deepEqual(result.outputs,expected?{version:expected}:{});
  }
});

test('publication requires both versions from the successful dry run',async t=>{
  const check=program('release','publish','npm-version');
  // Windows npm.cmd can select a per-user install. Give both jobs fresh profiles.
  const dryRun=await mkdtemp(join(tmpdir(),'omp-dry-run-'));
  t.after(()=>rm(dryRun,{recursive:true,force:true,maxRetries:3,retryDelay:100}));
  const node=process.versions.node,npm=execSync('npm --version',{
    cwd:dryRun,env:await testEnvironment(dryRun),encoding:'utf8',timeout:5000,
  }).trim();
  const matched=await run(check,{EXPECTED_NODE:node,EXPECTED_NPM:npm},{});
  assert.equal(matched.code,0,matched.stderr);
  for(const env of [{EXPECTED_NODE:node},{EXPECTED_NPM:npm},{EXPECTED_NODE:node,EXPECTED_NPM:'0.0.0'},
    {EXPECTED_NODE:'0.0.0',EXPECTED_NPM:npm}]){
    const result=await run(check,env,{});
    assert.notEqual(result.code,0);
  }
});
