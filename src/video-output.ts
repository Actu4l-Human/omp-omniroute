import { createHash, randomUUID, type Hash } from 'node:crypto';
import { access, constants, link, lstat, mkdtemp, open, realpath, rmdir, unlink, type FileHandle } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, parse, resolve } from 'node:path';
import type { Config } from './catalog.ts';
import { GatewayError } from './gateway.ts';
import { invalidVideo as invalid, validateVideoContainer } from './video-container.ts';

const MAX_BYTES=64*1024*1024;
const tooLarge=()=>new GatewayError('OmniRoute video exceeds 64 MiB','too-large');
const cancelled=()=>new GatewayError('OmniRoute video download cancelled','cancelled');
const timeout=()=>new GatewayError('OmniRoute video download failed (timeout)','timeout');

export function validateVideoFilename(filename:string):void {
  if(typeof filename!=='string'||filename.length>255||!/^[a-z0-9_][a-z0-9_.-]*\.(mp4|webm)$/i.test(filename)||
    filename.includes('..')||/^(con|prn|aux|nul|com\d|lpt\d)\./i.test(filename)){
    throw new GatewayError('Use a non-hidden .mp4 or .webm filename without directories or reserved names','config');
  }
}

function isVideoRoute(route:string,format:string):boolean {
  const media=/^\/(?:api\/)?v1\/media\/[a-zA-Z0-9_-]{1,200}(?:\.(mp4|webm))?$/.exec(route);
  if(media){
    if(media[1]&&media[1]!==format)throw invalid();
    return true;
  }
  return /^\/(?:api\/)?v1\/fal\/jobs\/[a-zA-Z0-9_-]{1,200}\?artifact=[a-zA-Z0-9_-]{1,200}$/.test(route);
}

export class UnsupportedVideoUrl extends GatewayError {
  constructor(){super('Unsupported OmniRoute video URL','invalid-shape');}
}

function videoUrl(config:Config,value:string,format:string):string {
  if(typeof value!=='string')throw invalid();
  if(value.length>4096)throw new UnsupportedVideoUrl();
  const base=new URL(config.baseUrl);
  if(!['https:','http:'].includes(base.protocol)||base.username||base.password||base.search||base.hash||!base.pathname.endsWith('/v1')){
    throw new GatewayError('Invalid OmniRoute base URL','config');
  }
  // Match the original spelling, before a URL parser could collapse traversal or backslashes.
  const path=value.startsWith(base.origin+'/')?value.slice(base.origin.length):value;
  const prefix=base.pathname.slice(0,-3);
  // The gateway can emit root-relative routes even when mounted behind a proxy.
  if(prefix&&path.startsWith(prefix+'/')&&isVideoRoute(path.slice(prefix.length),format))return base.origin+path;
  if(!isVideoRoute(path,format))throw new UnsupportedVideoUrl();
  return base.origin+prefix+path;
}

function* decodeVideo(encoded:string):Generator<Uint8Array> {
  if(typeof encoded!=='string'||!encoded||encoded.length%4)throw invalid();
  if(encoded.length>Math.ceil(MAX_BYTES/3)*4)throw tooLarge();
  const padding=encoded.endsWith('==')?2:encoded.endsWith('=')?1:0;
  if(encoded.length/4*3-padding>MAX_BYTES)throw tooLarge();
  // Buffer.from is deliberately permissive, including about nonzero trailing pad bits.
  if(!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded))throw invalid();
  const tail=encoded.slice(-4);
  if(padding&&Buffer.from(tail,'base64').toString('base64')!==tail)throw invalid();
  const step=256*1024;
  for(let i=0;i<encoded.length;i+=step)yield Buffer.from(encoded.slice(i,i+step),'base64');
}

async function* downloadVideo(url:string,format:string,key:string,fetchImpl:typeof fetch,expiresAt:number,signal?:AbortSignal):AsyncGenerator<Uint8Array> {
  if(!key||key==='OMNIROUTE_API_KEY'||/[\r\n]/.test(key))throw new GatewayError('Set a valid OMNIROUTE_API_KEY','config');
  if(signal?.aborted)throw cancelled();
  if(performance.now()>=expiresAt)throw timeout();
  const controller=new AbortController();
  let reader:ReadableStreamDefaultReader<Uint8Array>|undefined;
  const cancelReader=()=>{void reader?.cancel().catch(()=>{});};
  const abort=()=>controller.abort();
  const interrupted=new Promise<never>((_,reject)=>controller.signal.addEventListener('abort',()=>{
    cancelReader();reject(signal?.aborted?cancelled():timeout());
  },{once:true}));
  signal?.addEventListener('abort',abort,{once:true});
  const timer=setTimeout(abort,expiresAt-performance.now());
  try {
    const request=fetchImpl(url,{method:'GET',headers:{Authorization:`Bearer ${key}`,Accept:`video/${format}`},redirect:'error',credentials:'omit',signal:controller.signal});
    const response=await Promise.race([request.then(result=>{
      if(controller.signal.aborted)void result.body?.cancel().catch(()=>{});
      return result;
    }),interrupted]);
    reader=response.body?.getReader();
    if(response.status!==200)throw new GatewayError(`OmniRoute video download failed (HTTP ${response.status})`,'http',response.status);
    const mime=response.headers.get('content-type')?.split(';',1)[0].trim().toLowerCase();
    if(!reader||response.redirected||(response.url&&response.url!==url)||mime!==`video/${format}`)throw invalid();
    const length=response.headers.get('content-length');
    if(length!==null&&Number(length)>MAX_BYTES)throw tooLarge();
    let received=0;
    for(;;){
      const {value,done}=await reader.read();
      if(signal?.aborted)throw cancelled();
      if(controller.signal.aborted||performance.now()>=expiresAt)throw timeout();
      if(done)break;
      received+=value.byteLength;
      if(received>MAX_BYTES)throw tooLarge();
      yield value;
    }
    if(length!==null&&!response.headers.has('content-encoding')&&Number(length)!==received)throw invalid();
  } catch(error){
    if(signal?.aborted)throw cancelled();
    if(controller.signal.aborted)throw timeout();
    if(error instanceof GatewayError)throw error;
    throw new GatewayError('OmniRoute video download failed (network or redirect)','network');
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort',abort);
    if(!controller.signal.aborted)cancelReader();
    reader?.releaseLock();
  }
}

async function writeVideo(file:FileHandle,chunks:Iterable<Uint8Array>|AsyncIterable<Uint8Array>,format:string,expiresAt:number,signal?:AbortSignal,hash?:Hash):Promise<number> {
  const check=()=>{
    if(signal?.aborted)throw cancelled();
    if(performance.now()>=expiresAt)throw timeout();
  };
  const signature=Buffer.alloc(format==='mp4'?12:4);
  let total=0;
  for await(const chunk of chunks){
    check();
    if(total<signature.length){
      signature.set(chunk.subarray(0,signature.length-total),total);
      if(total+chunk.length>=signature.length){
        const match=format==='webm'?signature.readUInt32BE(0)===0x1a45dfa3:signature.toString('latin1',4,8)==='ftyp';
        if(!match)throw invalid();
      }
    }
    await file.writeFile(chunk);
    hash?.update(chunk);
    total+=chunk.byteLength;
  }
  check();
  if(total<signature.length)throw invalid();
  await validateVideoContainer(file,total,format,check);
  return total;
}

// Check canonical paths from the root down: even a private directory can be
// renamed and replaced through a writable ancestor. Sticky parents protect owned entries.
async function inspectDirectory(path:string,uid:number):Promise<{dev:number;protected:boolean}> {
  const parent=dirname(path);
  if(parent!==path&&!(await inspectDirectory(parent,uid)).protected)throw new Error('Unsafe video directory ancestor');
  const info=await lstat(path);
  if(!info.isDirectory()||(info.uid!==uid&&info.uid!==0))throw new Error('Untrusted video directory');
  return {dev:info.dev,protected:!(info.mode&0o022)||!!(info.mode&0o1000)};
}

export async function stagingParent(directory:string,operation:'probe'|'save'):Promise<string> {
  if(resolve(directory)!==directory)throw new Error('Expected a canonical video directory');
  // Windows mode bits do not describe ACLs. Inherit the user profile's ACL, not the workspace's.
  if(process.platform==='win32'){
    const profile=await realpath(homedir());
    const output=await lstat(directory);
    const staging=await lstat(profile);
    if(!output.isDirectory()||!staging.isDirectory()||staging.dev!==output.dev||
      parse(profile).root.toLowerCase()!==parse(directory).root.toLowerCase()||await realpath(directory)!==directory){
      throw new Error('No safe video staging directory');
    }
    return profile;
  }
  const uid=process.geteuid?.();
  if(uid===undefined)throw new Error('Cannot establish video directory ownership');
  const output=await inspectDirectory(directory,uid);
  if(output.protected)return directory;
  // A nonsticky writer can replace the probe between an identity check and unlink.
  // Publication itself only adds an exclusive link and never removes it.
  if(operation==='probe')throw new Error('Cannot safely remove a probe in a shared directory');
  const temp=await realpath(tmpdir());
  const staging=await inspectDirectory(temp,uid);
  if(!staging.protected||staging.dev!==output.dev)throw new Error('No safe video staging directory');
  return temp;
}

// Advisory only: saveVideo rechecks the reserved directory after generation.
export async function preflightVideoOutput(cwd:string,directory:string):Promise<void> {
  try {
    if(cwd!==directory && await realpath(cwd)!==directory)throw new Error('Video directory changed');
    const parent=await stagingParent(directory,'probe');
    await access(directory,constants.W_OK|constants.X_OK);
    const stage=await mkdtemp(join(parent,'.omniroute-'));
    const source=join(stage,'probe');
    // POSIX must cross into the protected output directory even when device IDs match.
    // Windows workspace ACLs are unknown, so only unlink inside private profile staging.
    const target=process.platform==='win32'?join(stage,'probe-link'):join(directory,`.omniroute-${randomUUID()}`);
    try {
      const file=await open(source,'wx',0o600);
      try {
        const probe=await file.stat({bigint:true});
        const removeProbe=async(path:string)=>{
          const entry=await lstat(path,{bigint:true});
          if(!entry.isFile()||entry.dev!==probe.dev||entry.ino!==probe.ino)throw new Error('Video probe replaced');
          await unlink(path);
        };
        try {
          await link(source,target);
          await removeProbe(target);
        } finally {await removeProbe(source);}
      } finally {await file.close();}
    } finally {await rmdir(stage);}
  } catch {
    throw new Error('Could not verify safe video output in the working directory');
  }
}

// Use the reserved canonical path. Resolving it again could follow a replacement symlink.
export async function saveVideo(config:Config,key:string,fetchImpl:typeof fetch,directory:string,filename:string,
  item:{url?:string;b64_json?:string;format?:string},signal?:AbortSignal,onCleanupWarning?:()=>void,current?:()=>boolean,
  onPublished?:(proof:{size:number;digest:string})=>void):Promise<number> {
  validateVideoFilename(filename);
  const format=filename.slice(filename.lastIndexOf('.')+1).toLowerCase();
  if(!item||(item.url===undefined)===(item.b64_json===undefined))throw invalid();
  if(signal?.aborted)throw cancelled();
  const expiresAt=performance.now()+config.timeoutMs;
  const chunks=item.url===undefined?decodeVideo(item.b64_json!):downloadVideo(videoUrl(config,item.url,format),format,key,fetchImpl,expiresAt,signal);
  if(item.format!==undefined&&item.format!==format)throw invalid();
  try {
    const stage=await mkdtemp(join(await stagingParent(directory,'save'),'.omniroute-'));
    const temp=join(stage,'video.tmp');
    let created=false,failed=false;
    try {
      const file=await open(temp,'wx+',0o600);
      created=true;
      let total:number;
      const hash=onPublished?createHash('sha256'):undefined;
      try {total=await writeVideo(file,chunks,format,expiresAt,signal,hash);}
      finally {await file.close().catch(()=>{failed=true;});}
      if(failed)throw new Error('Could not close video');
      if(signal?.aborted || current && !current())throw cancelled();
      if(performance.now()>=expiresAt)throw timeout();
      // A hard link, unlike rename, cannot overwrite an existing file or symlink.
      await link(temp,join(directory,filename));
      if(onPublished && hash){
        try{onPublished({size:total,digest:hash.digest('hex')});}catch{/* An observer cannot undo publication. */}
      }
      return total;
    } finally {
      // Cleanup must not replace either the committed receipt or the original error.
      if(created)await unlink(temp).catch(()=>{failed=true;});
      await rmdir(stage).catch(()=>{failed=true;});
      if(failed){
        try {await onCleanupWarning?.();} catch { /* Preserve the save outcome. */ }
      }
    }
  } catch(error){
    if(error instanceof GatewayError)throw error;
    if(error instanceof Error&&'code' in error&&error.code==='EEXIST')throw new Error('Video output already exists; refusing to overwrite it');
    throw new Error('Could not save video in the working directory');
  }
}
