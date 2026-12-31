import test from 'node:test';
import assert from 'node:assert/strict';
import {execSync,spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFileSync,readdirSync} from 'node:fs';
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

// Minimal GitHub Actions expression evaluator covering the workflow runs-on grammar.
function evalGhaExpression(template:string,ctx:Record<string,unknown>):unknown {
  const match=template.match(/^\$\{\{\s*([\s\S]+?)\s*\}\}$/);
  if(!match)return template;
  const src=match[1];
  type Tok={kind:'id'|'str'|'op'|'punc';val:string};
  const tokens:Tok[]=[];
  for(let i=0;i<src.length;){
    if(/\s/.test(src[i])){i++;continue;}
    if(src[i]==="'"){
      let s='';i++;
      while(i<src.length){
        if(src[i]==="'"&&src[i+1]==="'"){s+="'";i+=2;continue;}
        if(src[i]==="'"){i++;break;}
        s+=src[i++];
      }
      tokens.push({kind:'str',val:s});continue;
    }
    const two=src.slice(i,i+2);
    if(['&&','||','==','!='].includes(two)){tokens.push({kind:'op',val:two});i+=2;continue;}
    if('(),.'.includes(src[i])){tokens.push({kind:'punc',val:src[i++]});continue;}
    const id=src.slice(i).match(/^[A-Za-z_][A-Za-z0-9_-]*/)?.[0];
    assert.ok(id,`Unexpected token in expression at: ${src.slice(i,i+24)}`);
    tokens.push({kind:'id',val:id});i+=id.length;
  }
  let pos=0;
  const peek=()=>tokens[pos];
  const take=(val?:string)=>{const t=tokens[pos++];if(val!==undefined)assert.equal(t?.val,val,`Expected ${val}, got ${t?.val}`);return t;};
  const truthy=(v:unknown)=>Boolean(v);
  const eq=(a:unknown,b:unknown)=>typeof a==='string'&&typeof b==='string'?a.toLowerCase()===b.toLowerCase():a===b;
  type Eval=()=>unknown;
  const parseOr=():Eval=>{
    let left=parseAnd();
    while(peek()?.val==='||'){take('||');const right=parseAnd();const l=left;left=()=>{const v=l();return truthy(v)?v:right();};}
    return left;
  };
  const parseAnd=():Eval=>{
    let left=parseEq();
    while(peek()?.val==='&&'){take('&&');const right=parseEq();const l=left;left=()=>{const v=l();return truthy(v)?right():v;};}
    return left;
  };
  const parseEq=():Eval=>{
    let left=parsePrimary();
    while(peek()?.val==='=='||peek()?.val==='!='){
      const op=take().val;const right=parsePrimary();const l=left;
      left=()=>op==='=='?eq(l(),right()):!eq(l(),right());
    }
    return left;
  };
  const parsePrimary=():Eval=>{
    const t=peek();assert.ok(t,'Unexpected end of expression');
    if(t.val==='('){take('(');const inner=parseOr();take(')');return inner;}
    if(t.kind==='str'){take();return ()=>t.val;}
    if(t.kind==='id'){
      const name=take().val;
      if(peek()?.val==='('){
        take('(');
        const argFns:Eval[]=[];
        if(peek()?.val!==')'){argFns.push(parseOr());while(peek()?.val===','){take(',');argFns.push(parseOr());}}
        take(')');
        return ()=>{
          const args=argFns.map(fn=>fn());
          if(name==='fromJSON')return JSON.parse(String(args[0]));
          if(name==='startsWith')return String(args[0]??'').toLowerCase().startsWith(String(args[1]??'').toLowerCase());
          if(name==='endsWith')return String(args[0]??'').toLowerCase().endsWith(String(args[1]??'').toLowerCase());
          if(name==='contains'){
            const [hay,needle]=args;
            if(Array.isArray(hay))return hay.some(item=>eq(item,needle));
            return String(hay??'').toLowerCase().includes(String(needle??'').toLowerCase());
          }
          if(name==='format'){
            return String(args[0]).replace(/\{(\d+)\}/g,(_,idx)=>String(args[Number(idx)+1]??''));
          }
          throw new Error(`Unsupported function: ${name}`);
        };
      }
      const path=[name];
      while(peek()?.val==='.'){take('.');path.push(take().val);}
      return ()=>{
        let cur:unknown=ctx[path[0]];
        for(let i=1;i<path.length;i++)cur=cur&&typeof cur==='object'?(cur as Record<string,unknown>)[path[i]]:undefined;
        return cur;
      };
    }
    throw new Error(`Unexpected token: ${t.val}`);
  };
  const evalRoot=parseOr();
  assert.equal(pos,tokens.length,`Trailing tokens in expression: ${tokens.slice(pos).map(t=>t.val).join(' ')}`);
  return evalRoot();
}

test('workflow runs-on policies support local or hosted runners with trust boundaries and cancelled verification fallback',()=>{
  const dir=new URL('../.github/workflows/',import.meta.url);
  const workflows=readdirSync(dir).filter(f=>f.endsWith('.yml')).sort();
  assert.ok(workflows.includes('ci.yml'));
  const allowlist=JSON.stringify(['actu4l-human','dependabot[bot]']);
  const okNeeds=Object.fromEntries(['sdk-policy','verify','compatibility','host-binary','minimum-host','integrity']
    .map(name=>[name,{result:'success'}]));
  const baseCtx=(overrides:{
    actors?:string;actor?:string;triggering?:string;event?:string;ref?:string;
    prRepo?:string;prAuthor?:string;os?:string;needs?:Record<string,{result:string}>;
  }={})=>({
    vars:{LOCAL_RUNNER_ACTORS:overrides.actors===undefined?allowlist:overrides.actors},
    matrix:{os:overrides.os??'ubuntu-latest'},
    needs:overrides.needs??okNeeds,
    github:{
      actor:overrides.actor??'Actu4l-Human',
      triggering_actor:overrides.triggering??overrides.actor??'Actu4l-Human',
      event_name:overrides.event??'pull_request',
      ref:overrides.ref??'refs/heads/main',
      repository:'Actu4l-Human/omp-omniroute',
      run_id:'12345',
      run_attempt:'2',
      event:{
        pull_request:{
          head:{repo:{full_name:overrides.prRepo??'Actu4l-Human/omp-omniroute'}},
          user:{login:overrides.prAuthor??'Actu4l-Human'},
        },
      },
    },
  });

  for(const file of workflows){
    const doc=parse(readFileSync(new URL(file,dir),'utf8'));
    for(const [jobName,job] of Object.entries<Record<string,unknown>>(doc.jobs)){
      if(typeof job['runs-on']!=='string')continue;
      const expr=job['runs-on'];
      assert.ok(!expr.includes('RUNNER_MODE'),`${file}/${jobName} must not require extra RUNNER_MODE variable`);
      const osList=expr.includes('matrix.os')?['ubuntu-latest','windows-latest']:['ubuntu-latest'];
      for(const os of osList){
        const localLabel=`local-${os}-12345-2`;
        // Active LOCAL_RUNNER_ACTORS routes trusted PRs and main pushes to local runners.
        assert.equal(evalGhaExpression(expr,baseCtx({os})),localLabel,`${file}/${jobName} local PR`);
        assert.equal(evalGhaExpression(expr,baseCtx({os,event:'push'})),localLabel,`${file}/${jobName} local push`);
        // Cleared or unset LOCAL_RUNNER_ACTORS routes every job to GitHub-hosted runners.
        assert.equal(evalGhaExpression(expr,baseCtx({os,actors:'[]'})),os,`${file}/${jobName} restored PR`);
        assert.equal(evalGhaExpression(expr,baseCtx({os,actors:''})),os,`${file}/${jobName} unset variable PR`);
        // Untrusted actors (tested independently), fork PRs, non-main pushes and scheduled runs stay on GitHub-hosted runners.
        assert.equal(evalGhaExpression(expr,baseCtx({os,prRepo:'someone/omp-omniroute'})),os,`${file}/${jobName} fork PR`);
        assert.equal(evalGhaExpression(expr,baseCtx({os,actor:'outsider',triggering:'Actu4l-Human'})),os,`${file}/${jobName} untrusted actor only`);
        assert.equal(evalGhaExpression(expr,baseCtx({os,actor:'Actu4l-Human',triggering:'outsider'})),os,`${file}/${jobName} untrusted triggering_actor only`);
        assert.equal(evalGhaExpression(expr,baseCtx({os,prAuthor:'outsider'})),os,`${file}/${jobName} untrusted PR author`);
        assert.equal(evalGhaExpression(expr,baseCtx({os,event:'push',ref:'refs/heads/feat'})),os,`${file}/${jobName} non-main push`);
        assert.equal(evalGhaExpression(expr,baseCtx({os,event:'schedule'})),os,`${file}/${jobName} schedule`);
      }
    }
  }

  // Verification runs locally on normal and failed local-mode runs, runs hosted when LOCAL_RUNNER_ACTORS is cleared,
  // and falls back to ubuntu-latest if any upstream job was cancelled.
  const ciDoc=parse(readFileSync(new URL('ci.yml',dir),'utf8'));
  const verificationExpr=ciDoc.jobs.verification['runs-on'] as string;
  assert.equal(ciDoc.jobs.verification.if,'always()');
  const failedNeeds={...okNeeds,verify:{result:'failure'}};
  assert.equal(evalGhaExpression(verificationExpr,baseCtx({needs:failedNeeds})),'local-ubuntu-latest-12345-2');
  assert.equal(evalGhaExpression(verificationExpr,baseCtx({actors:'[]',needs:failedNeeds})),'ubuntu-latest');
  // Malformed LOCAL_RUNNER_ACTORS falls back to hosted without throwing, and fork/cancelled runs skip fromJSON entirely.
  assert.equal(evalGhaExpression(verificationExpr,baseCtx({actors:'alice,bob'})),'ubuntu-latest');
  assert.equal(evalGhaExpression(verificationExpr,baseCtx({actors:'[broken',prRepo:'someone/omp-omniroute'})),'ubuntu-latest');
  assert.equal(evalGhaExpression(verificationExpr,baseCtx({actors:'[broken',needs:{...okNeeds,verify:{result:'cancelled'}}})),'ubuntu-latest');
  for(const job of Object.keys(okNeeds)){
    const cancelledNeeds={...okNeeds,[job]:{result:'cancelled'}};
    assert.equal(
      evalGhaExpression(verificationExpr,baseCtx({needs:cancelledNeeds})),
      'ubuntu-latest',
      `verification must fall back to ubuntu-latest when ${job} is cancelled`,
    );
  }
});
