import { spawn } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { constants, tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export async function testEnvironment(root:string,source:NodeJS.ProcessEnv=process.env):Promise<Record<string,string>>{
  const env:Record<string,string>={};
  for(const [key,value] of Object.entries(source)){
    if(value!==undefined&&/^(PATH|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT)$/i.test(key))env[key]=value;
  }
  const temp=join(root,'tmp'),cache=join(root,'cache'),config=join(root,'config'),data=join(root,'data');
  await Promise.all([temp,cache,config,data,join(root,'agent')].map(path=>mkdir(path,{recursive:true})));
  return {...env,HOME:root,USERPROFILE:root,PI_CODING_AGENT_DIR:join(root,'agent'),
    TMPDIR:temp,TEMP:temp,TMP:temp,XDG_CACHE_HOME:cache,XDG_CONFIG_HOME:config,XDG_DATA_HOME:data,
    LOCALAPPDATA:cache,APPDATA:config,BUN_INSTALL_CACHE_DIR:join(cache,'bun'),
    // Isolate OMP's built-in registry transport in the test runtime.
    PI_TEST_RUNTIME:'1',NODE_ENV:'test',
    // Bun builds can inline NODE_ENV. Pin the Codex client version to disable the separate npm version refresh.
    PI_AI_CODEX_CLIENT_VERSION:'0.172.0',
    DO_NOT_TRACK:'1',BUN_RUNTIME_TRANSPILER_CACHE_PATH:'0',CI:'1',NO_COLOR:'1',TERM:'dumb'};
}

// npm prepends node_modules/.bin to PATH, where `omp` can be the package CLI.
export function smokeCliPath():string|undefined{
  const path=process.env.OMNIROUTE_SMOKE_CLI;
  if(path===undefined)return undefined;
  if(!isAbsolute(path))throw new Error('OMNIROUTE_SMOKE_CLI must be an absolute executable path');
  // Bind a Windows rooted path to the caller's drive before Bun changes cwd.
  return resolve(path);
}

export const cliSmokeSuccess='CLI smoke test passed: automatic/explicit loading, chat, native Responses/Messages read-tool round trips, controls, reported cost, cached fallback, both judge providers, web search, video and image-edit commands.';

function bunInvocation(){
  const args=process.argv.slice(2);
  let smoke=false;
  if(args[0]==='test'){
    for(let i=1;i<args.length;i++){
      const arg=args[i];
      if(arg==='--')break;
      if(arg==='-t'||arg==='--test-name-pattern'){i++;continue;}
      if(!arg.startsWith('-')&&existsSync(arg))args[i]=resolve(arg);
    }
    args.splice(1,0,'--no-env-file');
  }else{
    if(args[0]&&!args[0].startsWith('-')){
      args[0]=resolve(args[0]);
      // Follow links only for identification. Leave other scripts' arguments and missing-script errors to Bun.
      const entry=new URL('./cli-smoke.ts',import.meta.url);
      smoke=existsSync(args[0])&&existsSync(entry)&&realpathSync.native(args[0])===realpathSync.native(entry);
      if(smoke&&args[1])args[1]=resolve(args[1]);
    }
    args.unshift('--no-env-file');
  }
  return {args,smoke};
}

async function main(){
  const {args,smoke}=bunInvocation();
  const root=await mkdtemp(resolve(tmpdir(),'omp-omniroute-bun-'));
  try{
    const env=await testEnvironment(root);
    // All of Bun's temp directories are inside root; only this process removes the tree.
    if(smoke)env.OMNIROUTE_SMOKE_LAUNCHED='1';
    const externalCli=smokeCliPath();
    if(externalCli!==undefined)env.OMNIROUTE_SMOKE_CLI=externalCli;
    // Bun's npm installer uses bin/bun.exe on every supported platform, including POSIX.
    const bun=fileURLToPath(new URL('../node_modules/bun/bin/bun.exe',import.meta.url));
    const {promise,resolve:complete,reject}=Promise.withResolvers<number>();
    // OMP reads cwd/.env independently of Bun and passes Bun.env on to RPC children.
    const child=spawn(bun,args,{cwd:root,env,stdio:'inherit',timeout:600000,killSignal:'SIGKILL'});
    let interrupted=0,childError:Error|undefined;
    const interrupt=()=>{interrupted=130;child.kill('SIGKILL');};
    const terminate=()=>{interrupted=143;child.kill('SIGKILL');};
    process.once('SIGINT',interrupt);process.once('SIGTERM',terminate);
    child.on('error',error=>{childError??=error;});
    child.once('close',(code,signal)=>{
      process.off('SIGINT',interrupt);process.off('SIGTERM',terminate);
      if(childError)reject(childError);
      else complete(interrupted || (code ?? (signal?128+constants.signals[signal]:1)));
    });
    process.exitCode=await promise;
  }finally{await rm(root,{recursive:true,force:true,maxRetries:3,retryDelay:100});}
  if(smoke&&process.exitCode===0&&!args.some(arg=>arg.startsWith('--expect-unsupported=')))console.log(cliSmokeSuccess);
}

if(import.meta.main)await main();
