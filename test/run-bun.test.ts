import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { access, copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, parse } from 'node:path';
import { fileURLToPath } from 'node:url';
import { testEnvironment } from './run-bun.ts';

const launcher=fileURLToPath(new URL('./run-bun.ts',import.meta.url));
const smoke=fileURLToPath(new URL('./cli-smoke.ts',import.meta.url));
const blocked=['DOTENV_MARKER','INHERITED_MARKER','OMNIROUTE_API_KEY','OMNIROUTE_BASE_URL','OPENAI_API_KEY',
  'NODE_AUTH_TOKEN','GITHUB_TOKEN','HTTPS_PROXY','http_proxy','BUN_OPTIONS','NODE_OPTIONS'];

async function launch(cwd:string,env:NodeJS.ProcessEnv,args:string[],entry=launcher){
  const {promise,resolve,reject}=Promise.withResolvers<{code:number|null;signal:NodeJS.Signals|null;stdout:string;stderr:string}>();
  const child=spawn(process.execPath,[entry,...args],{cwd,env,stdio:['ignore','pipe','pipe'],timeout:30000,killSignal:'SIGTERM'});
  let stdout='',stderr='';
  child.stdout.setEncoding('utf8');child.stdout.on('data',chunk=>{stdout+=chunk;});
  child.stderr.setEncoding('utf8');child.stderr.on('data',chunk=>{stderr+=chunk;});
  child.once('error',reject);child.once('close',(code,signal)=>resolve({code,signal,stdout,stderr}));
  const result=await promise;
  assert.equal(result.signal,null,result.stderr);
  return result;
}

test('A linked Bun launcher runs a relative script, preserves path arguments and propagates failure',{timeout:40000},async()=>{
  const root=await mkdtemp(join(tmpdir(),'omp-bun-linked-'));
  try{
    const env=await testEnvironment(root);
    let entry=join(root,'linked launcher.ts');
    if(process.platform==='win32'){
      const link=join(root,'linked test');
      await symlink(dirname(launcher),link,'junction');
      entry=join(link,'run-bun.ts');
    }else await symlink(launcher,entry);
    await writeFile(join(root,'input file.txt'),'fixture');
    await writeFile(join(root,'relative probe.ts'),`
      import assert from 'node:assert/strict';
      assert.deepEqual(process.argv.slice(2),['./input file.txt','../another.txt']);
      process.exit(17);
    `);
    const result=await launch(root,env,['./relative probe.ts','./input file.txt','../another.txt'],entry);
    assert.equal(result.code,17,result.stderr);
  }finally{await rm(root,{recursive:true,force:true,maxRetries:3,retryDelay:100});}
});

test('[R35] smoke aliases preserve caller-relative archives and report completed cleanup',{timeout:40000},async()=>{
  const root=await mkdtemp(join(tmpdir(),'omp-bun-alias-'));
  try{
    const env=await testEnvironment(root);
    // Stage the real launcher beside a smoke probe to observe what Bun receives after the cwd change.
    const dir=join(root,'test'),entry=join(dir,'run-bun.ts'),probe=join(dir,'cli-smoke.ts');
    await mkdir(dir);
    await copyFile(launcher,entry);
    await mkdir(join(root,'node_modules'));
    await symlink(fileURLToPath(new URL('../node_modules/bun',import.meta.url)),join(root,'node_modules','bun'),'junction');
    await symlink(dir,join(root,'linked test'),'junction');
    const aliases=['./linked test/cli-smoke.ts'];
    if(process.platform!=='win32'){
      await symlink(probe,join(root,'renamed smoke.ts'));
      aliases.push('./renamed smoke.ts');
    }
    const tarball='./fixture archive.tgz',args=['../untouched.txt','--literal-option','./fixture archive.tgz'];
    await writeFile(join(root,tarball),'caller archive');
    await writeFile(probe,`
      import assert from 'node:assert/strict';
      import { mkdtemp } from 'node:fs/promises';
      import { tmpdir } from 'node:os';
      import { isAbsolute, join } from 'node:path';
      if(process.argv[2]!==undefined){
        assert.ok(isAbsolute(process.argv[2]),process.argv[2]);
        assert.equal(await Bun.file(process.argv[2]).text(),'caller archive');
        assert.deepEqual(process.argv.slice(3),${JSON.stringify(args)});
      }
      console.log('WORKSPACE='+JSON.stringify(await mkdtemp(join(tmpdir(),'smoke-probe-'))));
    `);
    // A different program with the same basename owns even its first argument.
    await writeFile(join(root,'cli-smoke.ts'),`
      import assert from 'node:assert/strict';
      assert.deepEqual(process.argv.slice(2),${JSON.stringify([tarball,...args])});
    `);
    const ordinary=await launch(root,env,['./cli-smoke.ts',tarball,...args],entry);
    assert.equal(ordinary.code,0,ordinary.stderr);
    assert.doesNotMatch(ordinary.stdout,/^CLI smoke test passed:/m);
    for(const argv of [...aliases.map(script=>[script,tarball,...args]),[aliases[0]]]){
      const result=await launch(root,env,argv,entry);
      assert.equal(result.code,0,result.stderr);
      const workspace=/^WORKSPACE=(.+)$/m.exec(result.stdout);
      assert.ok(workspace,result.stdout);
      await assert.rejects(access(JSON.parse(workspace[1])),{code:'ENOENT'});
      assert.match(result.stdout,/^CLI smoke test passed:/m);
    }
  }finally{await rm(root,{recursive:true,force:true,maxRetries:3,retryDelay:100});}
});

test('A fresh CLI profile discovers only OmniRoute, not unrelated built-in endpoints',{timeout:40000},async()=>{
  const root=await mkdtemp(join(tmpdir(),'omp-bun-discovery-'));
  try{
    const env=await testEnvironment(root);
    const sdk=(name:string)=>JSON.stringify(import.meta.resolve('@oh-my-pi/'+name));
    const extension=fileURLToPath(new URL('../index.ts',import.meta.url));
    await writeFile(join(root,'models.ts'),`
      import assert from 'node:assert/strict';
      const baseUrl='http://127.0.0.1:20128/v1';
      process.env.OMNIROUTE_BASE_URL=baseUrl;
      process.env.OMNIROUTE_API_KEY='fixture-key';
      const targets=[];
      const originalFetch=globalThis.fetch;
      globalThis.fetch=async(input,init)=>{
        const url=new URL(input instanceof Request?input.url:input);
        const target=url.origin+url.pathname;
        targets.push(target);
        if(target!==baseUrl+'/models')throw new Error('Unexpected discovery target');
        assert.equal(new Request(input,init).headers.get('authorization'),'Bearer fixture-key');
        return Response.json({data:[{id:'fixture-chat'}]});
      };
      try{
        // Load the SDK only after installing the fetch barrier, before it can capture a transport.
        const {AuthStorage}=await import(${sdk('pi-ai')});
        const {ModelRegistry}=await import(${sdk('pi-coding-agent/config/model-registry')});
        const {runModelsListing}=await import(${sdk('pi-coding-agent/cli/models-cli')});
        const {closeModelCache}=await import(${sdk('pi-catalog/model-cache')});
        const auth=await AuthStorage.create(':memory:');
        try{
          // Match "omp models": refresh before filtering, using the SDK's default transport.
          const registry=new ModelRegistry(auth);
          try{
            await registry.refresh('online-if-uncached');
            await runModelsListing({modelRegistry:registry,cwd:process.cwd(),pattern:'omniroute',json:true,
              disableExtensionDiscovery:true,additionalExtensionPaths:[${JSON.stringify(extension)}]});
            // The SDK can swallow discovery errors, so inspect every attempted destination.
            assert.deepEqual(targets,[baseUrl+'/models']);
            assert.equal(Bun.env.PI_TEST_RUNTIME,'1');
          }finally{registry.syncExtensionSources([]);}
        }finally{try{auth.close();}finally{closeModelCache();}}
      }finally{globalThis.fetch=originalFetch;}
    `);
    const result=await launch(root,{...env,PI_TEST_RUNTIME:'0'},['./models.ts']);
    assert.equal(result.code,0,result.stderr+'\n'+result.stdout);
    assert.deepEqual(JSON.parse(result.stdout).models.map((model:{selector:string})=>model.selector),['omniroute/fixture-chat']);
    // The smoke script builds fresh environments again for its CLI and RPC children.
    assert.equal(env.PI_TEST_RUNTIME,'1');
  }finally{await rm(root,{recursive:true,force:true,maxRetries:3,retryDelay:100});}
});

test('an invalid package fails at extraction, not discovery, and never reports a successful smoke',{timeout:40000},async()=>{
  const root=await mkdtemp(join(tmpdir(),'omp-bun-bad-package-'));
  try{
    await writeFile(join(root,'broken package.tgz'),'not an npm package');
    const result=await launch(root,await testEnvironment(root),[smoke,'broken package.tgz']);
    assert.notEqual(result.code,0);
    assert.match(result.stderr,/packed extension extraction failed.*tar exit [1-9]\d*.*\d+ ms/i);
    assert.doesNotMatch(result.stdout,/CLI smoke test passed|CLI stdio specialties/);
  }finally{await rm(root,{recursive:true,force:true,maxRetries:3,retryDelay:100});}
});

test('CLI smoke rejects a bare executable even when npm shadows omp on PATH',{timeout:40000},async()=>{
  const root=await mkdtemp(join(tmpdir(),'omp-bun-shadow-test-'));
  try{
    const env=await testEnvironment(root);
    const bin=join(root,'node_modules','.bin');await mkdir(bin,{recursive:true});
    const windows=process.platform==='win32';
    const shadow=join(bin,windows?'omp.cmd':'omp');
    await writeFile(shadow,windows?'@echo off\r\ntype nul > "%~f0.ran"\r\nexit /b 42\r\n':'#!/bin/sh\n: > "$0.ran"\nexit 42\n',{mode:0o755});
    const pathKey=Object.keys(env).find(key=>key.toUpperCase()==='PATH')??'PATH';
    env[pathKey]=[bin,env[pathKey]].filter(Boolean).join(delimiter);
    env.OMNIROUTE_SMOKE_CLI='omp';
    const result=await launch(root,env,[smoke]);
    assert.equal(result.code,1,result.stderr);
    assert.match(result.stderr,/OMNIROUTE_SMOKE_CLI.*absolute/i);
    await assert.rejects(access(shadow+'.ran'),{code:'ENOENT'});
  }finally{await rm(root,{recursive:true,force:true,maxRetries:3,retryDelay:100});}
});

test('Bun launcher binds a drive-less rooted CLI path to the caller’s drive before changing cwd',
  {skip:process.platform!=='win32',timeout:40000},async()=>{
    const root=await mkdtemp(join(tmpdir(),'omp-bun-drive-'));
    try{
      const env=await testEnvironment(root);
      env.OMNIROUTE_SMOKE_CLI='\\tools\\omp.exe';
      // Inspect the raw handoff: resolving again in Bun would hide the bug on a single drive.
      await writeFile(join(root,'probe.ts'),'console.log(process.env.OMNIROUTE_SMOKE_CLI);');
      const result=await launch(root,env,['./probe.ts']);
      assert.equal(result.code,0,result.stderr);
      assert.equal(result.stdout.trim(),join(parse(root).root,'tools','omp.exe'));
    }finally{await rm(root,{recursive:true,force:true,maxRetries:3,retryDelay:100});}
  });

test('CLI smoke rejects a Windows PE shim with a matching Bun sidecar before --version',
  {skip:process.platform!=='win32',timeout:40000},async()=>{
    const root=await mkdtemp(join(tmpdir(),'omp-bun-pe-shim-'));
    try{
      const env=await testEnvironment(root);
      const header=Buffer.alloc(192);
      header.write('MZ');
      header.writeUInt32LE(128,60);
      header.write('PE\0\0',128);
      header.writeUInt16LE(0x0002,128+22); // IMAGE_FILE_EXECUTABLE_IMAGE, not a DLL
      env.OMNIROUTE_SMOKE_CLI=join(root,'omp.exe');
      await writeFile(env.OMNIROUTE_SMOKE_CLI,header);
      await writeFile(join(root,'omp.bunx'),'fixture');
      // Never hand the synthetic PE to Windows, even if the guard regresses.
      await writeFile(join(root,'shim probe.ts'),`
        import assert from 'node:assert/strict';
        const spawn=Bun.spawn;
        let attempted=false;
        Bun.spawn=()=>{attempted=true;throw new Error('Unexpected process launch');};
        try{
          // Smoke validates and launches at module evaluation, so the spawn trap must be installed first.
          await assert.rejects(import(${JSON.stringify(new URL('./cli-smoke.ts',import.meta.url).href)}),/standalone|SDK launcher|\\.bunx|Bun shim/i);
          assert.equal(attempted,false);
        }finally{Bun.spawn=spawn;}
        console.log('Rejected before launch');
      `);
      const result=await launch(root,env,['./shim probe.ts']);
      assert.equal(result.code,0,result.stderr);
      assert.match(result.stdout,/Rejected before launch/);
    }finally{await rm(root,{recursive:true,force:true,maxRetries:3,retryDelay:100});}
  });

for(const via of ['absolute path','symlink'] as const){
  test(`CLI smoke rejects the SDK launcher by ${via} before executing it`,{timeout:40000},async()=>{
    const root=await mkdtemp(join(tmpdir(),'omp-bun-sdk-launcher-'));
    try{
      const env=await testEnvironment(root);
      const sdk=join(root,'node_modules','@oh-my-pi','pi-coding-agent');
      const dist=join(sdk,'dist'),cli=join(dist,'cli.js'),marker=join(root,'sdk-cli.ran');
      await mkdir(dist,{recursive:true});
      await writeFile(join(sdk,'package.json'),JSON.stringify({name:'@oh-my-pi/pi-coding-agent',bin:{omp:'dist/cli.js'}}));
      await writeFile(cli,`#!/usr/bin/env node
require('node:fs').writeFileSync(${JSON.stringify(marker)},'ran');
process.exit(42);
`,{mode:0o755});
      env.OMNIROUTE_SMOKE_CLI=cli;
      if(via==='symlink'){
        const bin=join(root,'node_modules','.bin');
        if(process.platform==='win32'){
          // A directory junction does not require the Windows file symlink privilege.
          await symlink(dist,bin,'junction');
          env.OMNIROUTE_SMOKE_CLI=join(bin,'cli.js');
        }else{
          await mkdir(bin);
          env.OMNIROUTE_SMOKE_CLI=join(bin,'omp');
          await symlink(cli,env.OMNIROUTE_SMOKE_CLI);
        }
      }
      const result=await launch(root,env,[smoke]);
      await assert.rejects(access(marker),{code:'ENOENT'});
      assert.equal(result.code,1,result.stderr);
      assert.match(result.stderr,/standalone|native executable|SDK launcher/i);
      assert.doesNotMatch(result.stdout,/^CLI smoke test passed:/m);
    }finally{await rm(root,{recursive:true,force:true,maxRetries:3,retryDelay:100});}
  });
}

test('Importing the OMP RPC client cannot restore launch-directory dotenv settings or select a CLI',{timeout:40000},async()=>{
  const root=await mkdtemp(join(tmpdir(),'omp-bun-sdk-dotenv-'));
  try{
    const env=await testEnvironment(root);
    delete env.OMNIROUTE_SMOKE_CLI;
    await writeFile(join(root,'.env'),[
      'DOTENV_MARKER=synthetic-dotenv','OMNIROUTE_API_KEY=synthetic-dotenv-key',
      `OMNIROUTE_SMOKE_CLI='${join(root,'dotenv-cli')}'`,
    ].join('\n'));
    const rpc=import.meta.resolve('@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client');
    const probe=join(root,'sdk probe.ts');
    await writeFile(probe,`
      import assert from 'node:assert/strict';
      import { RpcClient } from ${JSON.stringify(rpc)};
      import { smokeCliPath } from ${JSON.stringify(new URL('./run-bun.ts',import.meta.url).href)};
      assert.equal(typeof RpcClient,'function');
      for(const key of ['DOTENV_MARKER','OMNIROUTE_API_KEY','OMNIROUTE_SMOKE_CLI']){
        assert.equal(Bun.env[key],undefined,key);
        assert.equal(process.env[key],undefined,key);
      }
      assert.equal(smokeCliPath(),undefined);
      console.log('RPC import isolated');
    `);
    const result=await launch(root,env,['./sdk probe.ts']);
    assert.equal(result.code,0,result.stderr);
    assert.match(result.stdout,/RPC import isolated/);
  }finally{await rm(root,{recursive:true,force:true,maxRetries:3,retryDelay:100});}
});

for(const mode of ['script','failure','test'] as const){
  test(`Bun launcher isolates startup and preserves ${mode} mode`,{timeout:40000},async()=>{
    const root=await mkdtemp(join(tmpdir(),'omp-bun-launcher-test-'));
    try{
      const env=await testEnvironment(root);
      const override=join(root,'explicit CLI');
      Object.assign(env,{INHERITED_MARKER:'synthetic-inherited',OMNIROUTE_API_KEY:'synthetic-key',
        OMNIROUTE_BASE_URL:'https://invalid.example',OPENAI_API_KEY:'synthetic-key',NODE_AUTH_TOKEN:'synthetic-token',
        GITHUB_TOKEN:'synthetic-token',HTTPS_PROXY:'https://invalid.example',http_proxy:'https://invalid.example',
        BUN_OPTIONS:'--preload=./forbidden-preload.ts',NODE_OPTIONS:'--no-warnings',
        DO_NOT_TRACK:'0',BUN_RUNTIME_TRANSPILER_CACHE_PATH:join(root,'forbidden-cache'),OMNIROUTE_SMOKE_CLI:override});
      await writeFile(join(root,'forbidden-preload.ts'),'throw new Error("Inherited BUN_OPTIONS executed");');
      await writeFile(join(root,'.env'),'DOTENV_MARKER=synthetic-dotenv\nOMNIROUTE_API_KEY=synthetic-dotenv-key\nOMNIROUTE_SMOKE_CLI=dotenv-cli\n');
      await writeFile(join(root,'.env.test'),'DOTENV_MARKER=synthetic-test-dotenv\n');
      const probe=join(root,mode==='test'?'probe.test.ts':'probe with spaces.ts');
      const args=['argument with spaces','--literal-option','unicode-é'];
      const checks=`
        import assert from 'node:assert/strict';
        import { existsSync } from 'node:fs';
        import { join } from 'node:path';
        function check(){
          assert.equal(typeof Bun.version,'string');
          for(const key of ${JSON.stringify(blocked)})assert.equal(process.env[key],undefined,key);
          assert.equal(process.env.DO_NOT_TRACK,'1');
          assert.equal(process.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH,'0');
          assert.equal(process.env.OMNIROUTE_SMOKE_CLI,${JSON.stringify(override)});
          const home=process.env.HOME;
          assert.ok(home && home!==${JSON.stringify(root)});
          assert.equal(process.env.USERPROFILE,home);
          assert.equal(process.env.PI_CODING_AGENT_DIR,join(home,'agent'));
          for(const key of ['TMPDIR','TEMP','TMP'])assert.equal(process.env[key],join(home,'tmp'));
          for(const [key,dir] of [['XDG_CACHE_HOME','cache'],['LOCALAPPDATA','cache'],['XDG_CONFIG_HOME','config'],['APPDATA','config'],['XDG_DATA_HOME','data']]){
            assert.equal(process.env[key],join(home,dir));assert.ok(existsSync(process.env[key]));
          }
          assert.equal(process.env.BUN_INSTALL_CACHE_DIR,join(home,'cache','bun'));
          console.log('ISOLATED_HOME='+JSON.stringify(home));
        }
      `;
      await writeFile(probe,checks+(mode==='test'
        ?"import { test } from 'bun:test';test('real startup isolation',check);"
        :`check();assert.deepEqual(process.argv.slice(2),${JSON.stringify(args)});process.exit(${mode==='failure'?23:0});`));
      const result=await launch(root,env,mode==='test'?['test',probe]:[probe,...args]);
      assert.equal(result.code,mode==='failure'?23:0,result.stderr+'\n'+result.stdout);
      const match=/^ISOLATED_HOME=(.+)$/m.exec(result.stdout);assert.ok(match,result.stdout);
      const isolatedHome=JSON.parse(match[1]);
      assert.equal(typeof isolatedHome,'string');
      assert.ok(isolatedHome.startsWith(join(root,'tmp','omp-omniroute-bun-')));
      await assert.rejects(access(isolatedHome),{code:'ENOENT'});
      await assert.rejects(access(join(root,'forbidden-cache')),{code:'ENOENT'});
    }finally{await rm(root,{recursive:true,force:true,maxRetries:3,retryDelay:100});}
  });
}
