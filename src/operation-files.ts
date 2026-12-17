import {constants,link,lstat,mkdtemp,open,realpath,rmdir,unlink} from 'node:fs/promises';
import {isAbsolute,join,resolve} from 'node:path';
import {GatewayError,MAX_MEDIA_BYTES} from './gateway.ts';
import {preflightVideoOutput,stagingParent} from './video-output.ts';
import {sharedOwners} from './registration-owners.ts';

const failure=(message:string)=>new GatewayError(message,'config');
const reserved=/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i;
function safePart(value:string){
  return !!value && value.length<=220 && !/^[. ]|[. ]$|[<>:"/\\|?*\p{Cc}\p{Cf}]/u.test(value) && !reserved.test(value);
}
const privateFile=/(?:^|[._-])(?:env|credentials?|secrets?|id_rsa|id_ed25519|passwords?|api[_-]?keys?|auth|tokens?)(?:[._-]|$)|\.(?:pem|key|pfx|p12|db|sqlite|kdbx)$/i;
const outputFormat=/\.(?:txt|md|jsonl?|csv|ndjson|png|jpe?g|webp|mp3|wav|pcm|flac|opus|ogg|m4a|aac|mp4|webm)$/i;

/** One explicit, ordinary working-directory file. No search, tilde expansion or URL handling. */
export async function readOperationFile(cwd:string,name:string,maxBytes=16*1024*1024):Promise<Buffer>{
  const parts=name.split(/[/\\]/);
  if(!cwd || !isAbsolute(cwd) || parts.length>32 || !parts.every(safePart) || parts.some(p=>privateFile.test(p)) ||
    !Number.isSafeInteger(maxBytes) || maxBytes<1 || maxBytes>MAX_MEDIA_BYTES)throw failure('Choose a non-sensitive relative input file inside the working directory.');
  try {
    const root=await realpath(cwd);
    let file=root;
    for(const part of parts.slice(0,-1)){
      file=join(file,part);
      if(!(await lstat(file)).isDirectory())throw failure('Linked input directories are not supported.');
    }
    file=join(file,parts.at(-1)!);
    const before=await lstat(file);
    if(!before.isFile() || before.nlink!==1 || before.size<1 || before.size>maxBytes || await realpath(file)!==file)
      throw failure(`Use a non-empty, unlinked regular file of at most ${maxBytes} bytes.`);
    const handle=await open(file,constants.O_RDONLY|(constants.O_NOFOLLOW??0)|(constants.O_NONBLOCK??0));
    try {
      const check=async()=>{
        const stat=await handle.stat();
        if(!stat.isFile() || stat.nlink!==1 || stat.dev!==before.dev || stat.ino!==before.ino || stat.size!==before.size ||
          stat.ctimeMs!==before.ctimeMs || stat.mtimeMs!==before.mtimeMs || await realpath(file)!==file)throw failure('Input changed while reading.');
      };
      await check();
      const buffer=Buffer.allocUnsafe(before.size);
      let next=0;
      while(next<buffer.length){
        const {bytesRead}=await handle.read(buffer,next,buffer.length-next,next);
        if(!bytesRead)throw failure('Input changed while reading.');
        next+=bytesRead;
      }
      await check();
      return buffer;
    } finally {await handle.close();}
  }catch(error){
    if(error instanceof GatewayError)throw error;
    throw failure('Cannot open the selected input file. Check its path and permissions.');
  }
}

async function checkOperationOutput(cwd:string,name:string){
  if(!cwd || !isAbsolute(cwd) || !safePart(name) || privateFile.test(name) || !outputFormat.test(name) ||
    /^(?:agents|claude|gemini|system|skill)\.md$/i.test(name))
    throw failure('Use a new plain media or data filename without directories in the working directory.');
  try {
    const directory=await realpath(cwd),stat=await lstat(directory);
    if(!stat.isDirectory() || process.platform!=='win32' && stat.mode&0o022 && !(stat.mode&0o1000))throw failure('Choose a private working directory.');
    const file=resolve(directory,name);
    const present=await lstat(file).catch(error=>{if(error.code!=='ENOENT')throw error;});
    if(present)throw failure('The output already exists. Choose a new filename.');
    return {file,directory,stat};
  }catch(error){
    if(error instanceof GatewayError)throw error;
    throw failure('Cannot verify the output directory.');
  }
}

const reservedOutputs=sharedOwners('operation-outputs',()=>new Set<string>());
export async function reserveOperationOutput(cwd:string,name:string){
  const target=await checkOperationOutput(cwd,name);
  const slot=process.platform==='linux'?target.file:target.file.normalize().toLowerCase();
  if(reservedOutputs.has(slot))throw failure('An operation is already in progress for this output. Choose another filename.');
  reservedOutputs.add(slot);
  const release=()=>{reservedOutputs.delete(slot);};
  const verify=async()=>{
    const now=await checkOperationOutput(cwd,name);
    if(now.directory!==target.directory || now.stat.dev!==target.stat.dev || now.stat.ino!==target.stat.ino)
      throw failure('The selected output directory changed.');
    return target;
  };
  try {
    await preflightVideoOutput(cwd,target.directory);
    return {verify,release};
  }catch{
    release();
    throw failure('Choose a private, writable output directory with hard-link support.');
  }
}

/** Publish an entire artifact at once. A racing creator wins; never replace their file. */
export async function saveOperationFile(cwd:string,name:string,data:string|Uint8Array,current:()=>boolean=()=>true,
  reservation?:Awaited<ReturnType<typeof reserveOperationOutput>>){
  if(!data.length || Buffer.byteLength(data)>MAX_MEDIA_BYTES)throw failure('Output is empty or exceeds 64 MiB.');
  const {file,directory,stat}=await (reservation?reservation.verify():checkOperationOutput(cwd,name));
  const stage=await stagingParent(directory,'save').then(parent=>mkdtemp(join(parent,'.omniroute-output-')))
    .catch(()=>{throw failure('Cannot create a private staging directory.');});
  const tmp=join(stage,'result');
  try {
    const handle=await open(tmp,'wx',0o600);
    try {await handle.writeFile(data);}finally{await handle.close();}
    const after=await lstat(directory);
    if(!after.isDirectory() || after.ino!==stat.ino || after.dev!==stat.dev || await realpath(cwd)!==directory || !current())
      throw failure('Session or output directory changed. Nothing published.');
    await link(tmp,file);
  }catch(error){
    if(error instanceof GatewayError)throw error;
    throw failure('Could not publish the output without overwriting a file. Do not repeat a paid submission.');
  }finally{
    await unlink(tmp).catch(()=>{});
    await rmdir(stage).catch(()=>{});
  }
}
