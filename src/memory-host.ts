import {createHash,randomUUID} from 'node:crypto';
import {closeSync,fsyncSync,linkSync,lstatSync,mkdirSync,openSync,realpathSync,unlinkSync,writeFileSync,type BigIntStats} from 'node:fs';
import {basename,dirname,isAbsolute,join,normalize,relative,resolve,sep} from 'node:path';
import type {Operation} from './operations.ts';
import type {MemoryHost,MemoryIndex,MemoryTarget} from './memory.ts';

const directoryMode=0o700,fileMode=0o600;
const uid=process.platform==='win32'?undefined:process.getuid?.();
const maxDbBytes=128n*1024n*1024n;
const maxRows=20000;
const safePath=(path:string)=>isAbsolute(path) && !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(path);
// Keep Bun-only imports off the startup path for both OMP's module resolver and Node adapters.
const sqliteModule='bun:sqlite';
declare const Bun:{hash(text:string):bigint};
interface MemoryDatabase {
 run(sql:string):unknown;
 query(sql:string):{all():unknown[]};
 close():void;
}
type ReadonlyDatabase=new(path:string,options:{readonly:true;create:false;strict:true})=>MemoryDatabase;
function within(root:string,path:string){
 const child=relative(root,path);
 return !!child && child!=='..' && !child.startsWith(`..${sep}`) && !isAbsolute(child);
}
function entry(path:string){return lstatSync(path,{bigint:true,throwIfNoEntry:false});}
function own(stat:BigIntStats){return uid===undefined || stat.uid===BigInt(uid) && (stat.mode&0o022n)===0n;}

/** Verify every existing component below the authorized root, without following any link. */
function pathEntries(anchor:string,path:string){
 if(!within(anchor,path))throw new Error('Unsafe memory path');
 const root=entry(anchor);
 if(!root?.isDirectory() || !own(root) || realpathSync(anchor)!==anchor)throw new Error('Unsafe memory root');
 let current=anchor,stat:BigIntStats|undefined;
 const children=relative(anchor,path).split(sep);
 for(let i=0;i<children.length;i++){
  current=join(current,children[i]);stat=entry(current);
  if(!stat)return;
  if(!own(stat) || stat.isSymbolicLink() || i<children.length-1 && !stat.isDirectory())throw new Error('Unsafe memory path');
 }
 return stat;
}

function bankTarget(base:string,cwd:string,scope:MemoryTarget['scoping'],bank:string,hash:(text:string)=>bigint):MemoryTarget {
 // Matches OMP's current primary bank; the overlay pins the resulting DB directly so
 // legacy/tagged/shared recall banks are not opened or disclosed by this flow.
 const limit=(name:string)=>{
  if(name.length<=64)return name;
  const suffix=hash(name).toString(36);
  return `${name.slice(0,Math.max(1,63-suffix.length)).replace(/-+$/,'')||'bank'}-${suffix}`;
 };
 const sanitize=(name:string)=>limit(name.trim().replace(/[^a-zA-Z0-9_-]+/g,'-').replace(/^-+|-+$/g,''));
 const shared=sanitize(bank),project=resolve(cwd);
 const segment=limit(`${sanitize(basename(project))||'default'}-${hash(project).toString(36)}`);
 const name=limit(shared?`${shared}-${segment}`:segment);
 return {dbPath:scope==='global'||name===(shared||'default')?base:join(dirname(base),'banks',name,'mnemopi.db'),scoping:scope,
  bank:scope==='global'?shared||'default':name};
}

/** Opens only an existing owned Mnemopi store in SQLite read-only mode. No memory text or vectors leave SQLite. */
function readIndex(Database:ReadonlyDatabase,anchor:string,target:MemoryTarget):MemoryIndex|undefined {
 try {
  const describe=()=>['','-wal','-shm','-journal'].map(suffix=>{
   const stat=pathEntries(anchor,target.dbPath+suffix);
   if(!stat)return null;
   if(!stat.isFile() || stat.nlink!==1n || stat.size>maxDbBytes)throw new Error('Unreviewable memory index');
   // A read-only SQLite connection can create empty WAL/SHM lock sidecars even after
   // the last writer closed. They carry no index data until a writer commits frames.
   return suffix==='-wal' && stat.size===0n?null:`${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  });
  const before=describe();
  if(!before[0])return before.some(Boolean)?undefined:{...target,state:'empty'};
  const db=new Database(target.dbPath,{readonly:true,create:false,strict:true});
  try {
   db.run('PRAGMA busy_timeout=0');
   db.run('PRAGMA trusted_schema=OFF');
   db.run('BEGIN');
   const catalog=db.query("SELECT name,sql FROM sqlite_schema WHERE type='table' AND name IN ('memory_embeddings','working_memory','episodic_memory','vec_episodes')").all() as {name:string;sql:string|null}[];
   if(['memory_embeddings','working_memory','episodic_memory'].some(name=>!catalog.some(row=>row.name===name&&/^CREATE TABLE\b/i.test(row.sql??''))))return;
   const index=catalog.find(row=>row.name==='vec_episodes');
   const widths=index?[...index.sql?.matchAll(/\bembedding\s+(?:float(?:32)?|int8|bit)\s*\[\s*(\d+)\s*\]/gi)??[]].map(match=>Number(match[1])):[];
   if(index && (!widths.length || widths.some(width=>!Number.isSafeInteger(width)||width<=0)))return;
   const [{count:liveRows}]=db.query(`SELECT COUNT(*) AS count FROM (
    SELECT 1 FROM working_memory WHERE superseded_by IS NULL
    UNION ALL SELECT 1 FROM episodic_memory WHERE superseded_by IS NULL LIMIT ${maxRows+1}
   )`).all() as {count:number}[];
   if(liveRows>maxRows)return;
   const summary=db.query(`SELECT stamp AS model, CASE WHEN length(embedding_json)<=524288 AND json_valid(embedding_json) THEN
    CASE WHEN json_type(embedding_json)='array' THEN json_array_length(embedding_json) END
    END AS dimensions, COUNT(*) AS count
    FROM (SELECT CASE WHEN typeof(model)='text' AND length(model)<=512 THEN model WHEN model IS NOT NULL THEN 0 END AS stamp,
    embedding_json FROM memory_embeddings LIMIT ${maxRows+1})
    GROUP BY stamp, dimensions LIMIT 129`).all() as {model:string|null;dimensions:number;count:number}[];
   const count=summary.reduce((sum,row)=>sum+row.count,0);
   if(summary.length>128 || count>maxRows || summary.some(row=>!(row.model===null || typeof row.model==='string') ||
    !Number.isSafeInteger(row.dimensions) || row.dimensions<1 || row.dimensions>16384))return;
   db.run('COMMIT');
   const after=describe();
   if(before[0]!==after[0] || before[1]!==after[1] || before[3]!==after[3])return;
   const fingerprint=createHash('sha256').update(JSON.stringify([after[0],after[1],after[3],liveRows,summary,widths])).digest('hex');
   return {...target,state:'indexed',groups:summary,liveRows,widths,fingerprint};
  }finally{db.close();}
 }catch{return;}
}

function publishOverlay(anchor:string,dir:string,runId:string,content:string,reindex:boolean,current:()=>boolean){
 if(!current() || Buffer.byteLength(content)>16*1024)throw new Error('Stale memory overlay');
 const present=pathEntries(anchor,dir);
 if(!present)mkdirSync(dir,{mode:directoryMode});
 const owned=pathEntries(anchor,dir);
 if(!owned?.isDirectory() || uid!==undefined && (owned.mode&0o077n)!==0n)throw new Error('Unsafe memory overlay directory');
 const dest=join(dir,`mnemopi-${reindex?'reindex':'setup'}-${runId}.yaml`),temp=join(dir,`.mnemopi-${runId}.tmp`);
 const fd=openSync(temp,'wx',fileMode);
 try {
  try{writeFileSync(fd,content);fsyncSync(fd);}finally{closeSync(fd);}
  const now=pathEntries(anchor,dir);
  if(!current() || now?.ino!==owned.ino || now.dev!==owned.dev)throw new Error('Stale memory overlay');
  linkSync(temp,dest);
  return dest;
 }finally{
  // Do not resolve an attacker-controlled replacement of the staging directory.
  const now=entry(dir);
  if(now?.isDirectory() && now.ino===owned.ino && now.dev===owned.dev && realpathSync(dir)===dir)unlinkSync(temp);
 }
}

export async function loadMemoryHost(op:Operation):Promise<MemoryHost|undefined>{
 if(!process.versions.bun || !op.profileDir)return;
 const {ctx}=op;
 try {
  const [{findScopedSettings},{lookup},{getAgentDir,getActiveProfile,getMemoriesDir},sqlite]=await Promise.all([
   import('@oh-my-pi/pi-coding-agent/config/settings'),import('@oh-my-pi/pi-coding-agent/config/registry'),
   import('@oh-my-pi/pi-utils'),import(sqliteModule) as Promise<{Database:ReadonlyDatabase}>,
  ]);
  const profile=normalize(op.profileDir),cwd=normalize(ctx.cwd),profileName=getActiveProfile()??'default';
  const dir=join(profile,'omniroute'),project=realpathSync(cwd);
  if(!op.current() || !safePath(profile) || !safePath(cwd) || getAgentDir()!==profile || realpathSync(profile)!==profile ||
   !entry(profile)?.isDirectory() || project===dir || within(project,dir) || within(dir,project))return;
  const settings=findScopedSettings(cwd,profile);
  if(!settings || settings.getAgentDir()!==profile || settings.getCwd()!==cwd ||
   settings!==ctx.modelRegistry?.mirrorInputs?.().settings || settings.isMirror!==false || settings.overlayParent?.() ||
   typeof settings.getConfigFiles!=='function' || settings.getConfigFiles().length!==0)return;
  const handles=new Map(['memory.backend','mnemopi.dbPath','mnemopi.scoping','mnemopi.bank','mnemopi.embeddingApiUrl','mnemopi.embeddingApiKey',
   'mnemopi.embeddingModel','mnemopi.noEmbeddings','mnemopi.embeddingInputType','mnemopi.embeddingQueryPrefix','mnemopi.autoRecall','mnemopi.autoRetain',
   'mnemopi.llmMode','mnemopi.polyphonicRecall','mnemopi.enhancedRecall','mnemopi.proactiveLinking','mnemopi.recallRelevance','mnemopi.debug'].map(key=>[key,lookup(key)]));
  if([...handles.values()].some(handle=>!handle))return;
  const revision=settings.revision,linkedProfile=entry(profile);
  if(!Number.isSafeInteger(revision) || !linkedProfile || !own(linkedProfile))return;
  const ready=()=>{
   const current=entry(profile);
   return op.current() && findScopedSettings(cwd,profile)===settings && settings.revision===revision &&
    getAgentDir()===profile && (getActiveProfile()??'default')===profileName &&
    current?.isDirectory()===true && current.dev===linkedProfile.dev && current.ino===linkedProfile.ino && own(current) && realpathSync(profile)===profile;
  };
  // Do not clone/read settings files or resolve the existing embedding credential. Only these three
  // effective nonsecret settings are needed to locate the currently selected primary bank.
  const scopeHandle=handles.get('mnemopi.scoping')!,bankHandle=handles.get('mnemopi.bank')!,dbHandle=handles.get('mnemopi.dbPath')!;
  const observed=[scopeHandle,bankHandle,dbHandle];
  const privateScope=observed.every(handle=>['global','default'].includes(handle.provenance(settings)));
  const configured=privateScope?dbHandle.get(settings):undefined;
  const scope=privateScope?scopeHandle.get(settings):undefined,bank=privateScope?bankHandle.get(settings):undefined;
  const native=normalize(getMemoriesDir(profile)),base=typeof configured==='string'&&configured?configured:join(native,'mnemopi','mnemopi.db');
  // A custom DB is inspected only within the profile or its OMP-resolved XDG memories root.
  const anchor=within(profile,base)?profile:within(native,base)?native:undefined;
  const memoryTarget=privateScope && anchor && safePath(base) && normalize(base)===base &&
   (scope==='global'||scope==='per-project'||scope==='per-project-tagged')&&(bank===undefined||typeof bank==='string')?
   bankTarget(base,cwd,scope,bank??'',Bun.hash):undefined;
  const runId=randomUUID(),freshDbPath=join(dir,`mnemopi-${runId}`,'mnemopi.db');
  return {profileName,freshDbPath,ready,
   inspect:()=>{
    if(!ready() || !memoryTarget || !anchor || anchor===native && !entry(native))return;
    return readIndex(sqlite.Database,anchor,memoryTarget);
   },
   publish(content,reindex,current){
    return publishOverlay(profile,dir,runId,content,reindex,()=>current() && (reindex || !pathEntries(profile,freshDbPath)));
   },
  };
 }catch{return;}
}
