import {createHash,randomUUID} from 'node:crypto';
import {constants,link,lstat,mkdir,open,rename,unlink} from 'node:fs/promises';
import {join} from 'node:path';
import {readConfig} from './catalog.ts';
import {asRecord} from './gateway.ts';
import {sharedOwners} from './registration-owners.ts';

const limit=512*1024;
const pending=sharedOwners('preferences',()=>new Map<string,Promise<void>>());
type Preference='favourites'|'aliases'|'history'|'jobs'|'recoveries'|'batches'|'model-policy'|'voices';
export interface LocalStore {
  read(name:Preference):Promise<unknown>;
  write(name:Preference,value:unknown):Promise<void>;
  update?(name:Preference,change:(current:unknown)=>unknown):Promise<void>;
}

export async function privateDirectory(agentDir:string,create:boolean) {
  const dir=join(agentDir,'omniroute');
  if(create)await mkdir(dir,{mode:0o700,recursive:true});
  const stat=await lstat(dir);
  if(!stat.isDirectory() || process.platform!=='win32' && (stat.uid!==process.getuid?.() || stat.mode&0o077))
    throw new Error('OmniRoute needs a private profile directory.');
  return dir;
}
async function load(agentDir:string,name:string):Promise<unknown> {
  try {
    const file=join(await privateDirectory(agentDir,false),name);
    const before=await lstat(file);
    if(!before.isFile() || before.nlink!==1 || before.size>limit || process.platform!=='win32' && (before.uid!==process.getuid?.() || before.mode&0o077))throw new Error();
    const handle=await open(file,constants.O_RDONLY|(constants.O_NOFOLLOW??0)|(constants.O_NONBLOCK??0));
    try {
      const actual=await handle.stat();
      if(!actual.isFile() || actual.ino!==before.ino || actual.dev!==before.dev || actual.size!==before.size)throw new Error();
      const data=Buffer.alloc(before.size+1);
      let offset=0;
      while(offset<data.length){
        const {bytesRead}=await handle.read(data,offset,data.length-offset,offset);
        if(!bytesRead)break;
        offset+=bytesRead;
      }
      if(offset!==before.size)throw new Error();
      return JSON.parse(data.toString('utf8',0,offset));
    }finally{await handle.close();}
  }catch(error){
    if((error as NodeJS.ErrnoException).code==='ENOENT')return;
    throw new Error('Cannot read OmniRoute profile data. Check file size, format and ownership.');
  }
}
async function save(agentDir:string,name:string,value:unknown,exclusive=false) {
  const content=JSON.stringify(value);
  if(!content || Buffer.byteLength(content)>limit)throw new Error('OmniRoute profile data exceeds the size limit.');
  try {
    const dir=await privateDirectory(agentDir,true);
    const file=join(dir,name),temporary=join(dir,`.${randomUUID()}.tmp`);
    const handle=await open(temporary,'wx',0o600);
    try {
      try {await handle.writeFile(content);}finally{await handle.close();}
      if(exclusive)await link(temporary,file);
      else await rename(temporary,file);
    }finally{
      await unlink(temporary).catch(error=>{if(error.code!=='ENOENT')throw error;});
    }
  }catch(error){
    if(exclusive && (error as NodeJS.ErrnoException).code==='EEXIST')return;
    throw new Error('Cannot save OmniRoute profile data. Check the private profile directory and permissions.');
  }
}

/** Only the trusted API root is stored here. OMP owns all credential bytes. */
export async function readGateway(agentDir:string):Promise<string|undefined> {
  const data=await load(agentDir,'gateway.json');
  if(data===undefined)return;
  const url=asRecord(data)?.baseUrl;
  if(typeof url==='string' && url.length<=2048 && readConfig({OMNIROUTE_BASE_URL:url}).baseUrl===url)return url;
  throw new Error('Invalid OmniRoute gateway binding in this profile.');
}
export async function pinGateway(agentDir:string,baseUrl:string):Promise<void> {
  if(baseUrl.length>2048 || readConfig({OMNIROUTE_BASE_URL:baseUrl}).baseUrl!==baseUrl)throw new Error('Invalid gateway URL.');
  await save(agentDir,'gateway.json',{baseUrl},true);
  if(await readGateway(agentDir)!==baseUrl)throw new Error('This OMP profile is bound to a different OmniRoute gateway. Use a separate profile.');
}

/** The opaque prefix separates settings even for environment-only profiles. */
export function localStore(agentDir:string,baseUrl:string):Required<LocalStore> {
  const prefix=createHash('sha256').update(baseUrl).digest('hex');
  const file=(name:Preference)=>`${prefix}.${name}.json`;
  function enqueue(name:Preference,operation:()=>Promise<void>) {
    const id=join(agentDir,file(name));
    const previous=pending.get(id)??Promise.resolve();
    const result=previous.then(operation,operation).finally(()=>{if(pending.get(id)===result)pending.delete(id);});
    pending.set(id,result);
    return result;
  }
  return {
    read:async name=>{await pending.get(join(agentDir,file(name)));return load(agentDir,file(name));},
    write:(name,value)=>enqueue(name,()=>save(agentDir,file(name),value)),
    update:(name,change)=>enqueue(name,async()=>{
      const current=await load(agentDir,file(name)),next=change(current);
      if(!Object.is(current,next))await save(agentDir,file(name),next);
    }),
  };
}
