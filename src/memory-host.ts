import {createHash,randomUUID} from 'node:crypto';
import {closeSync,constants,fstatSync,fsyncSync,linkSync,lstatSync,mkdirSync,openSync,readSync,realpathSync,unlinkSync,writeFileSync,type BigIntStats} from 'node:fs';
import {basename,dirname,isAbsolute,join,normalize,relative,resolve,sep} from 'node:path';
import type {ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import {asRecord} from './gateway.ts';
import {trustedRoot} from './login.ts';
import type {Operation} from './operations.ts';
import type {MemoryHost,MemoryIndex,MemoryTarget} from './memory.ts';

export const memoryKeyReference='OMNIROUTE_MNEMOPI_API_KEY';
export const memoryPrefixVariable='MNEMOPI_EMBEDDING_QUERY_PREFIX';
export const memoryAmbientOptions=[
 ['MNEMOPI_EMBEDDING_MAX_INPUT_CHARS','can change how much text is embedded'],
 ['MNEMOPI_EMBEDDING_BATCH_SIZE','can change embedding request batch size'],
 ['MNEMOPI_DENSE_MIN_COSINE','can change the minimum similarity for dense recall'],
] as const;
const directoryMode=0o700,fileMode=0o600,overlayLimit=16*1024;
const overlayName=/^mnemopi-(setup|reindex)-([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.yaml$/;
const safeId=/^[a-z0-9][a-z0-9_.-]*(?:\/[a-z0-9][a-z0-9_.-]*)*$/i;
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

export function memoryModelIsSafe(id:unknown):id is string {
 return typeof id==='string' && id.length<=300 && safeId.test(id) && !/^omniroute(?:-speech)?\//i.test(id) && !/\b(?:sk-|oma_live_|olx_)[\w-]{8,}/i.test(id);
}

const overlayDefaults={scoping:'global',noEmbeddings:false,embeddingApiKey:memoryKeyReference,embeddingQueryPrefix:'',embeddingInputType:false,
 autoRecall:false,autoRetain:false,llmMode:'none',polyphonicRecall:false,enhancedRecall:false,proactiveLinking:false,recallRelevance:'off',debug:false} as const;
interface MemoryOverlay {
 memory:{backend:'mnemopi'};
 mnemopi:typeof overlayDefaults & {dbPath:string;bank:string;embeddingApiUrl:string;embeddingModel:string};
}

export function memoryOverlaySettings(dbPath:string,bank:string,root:string,model:string):MemoryOverlay {
 return {memory:{backend:'mnemopi'},mnemopi:{dbPath,bank,embeddingModel:model,embeddingApiUrl:root,...overlayDefaults}};
}

async function memoryScope(ctx:ExtensionContext,profileDir:string|undefined,current:()=>boolean){
 if(!process.versions.bun || !profileDir)return;
 // These OMP SDK subpaths load Bun-native modules and are unavailable to the Node adapter.
 const [{findScopedSettings},{lookup},{getAgentDir,getActiveProfile,getMemoriesDir}]=await Promise.all([
  import('@oh-my-pi/pi-coding-agent/config/settings'),import('@oh-my-pi/pi-coding-agent/config/registry'),import('@oh-my-pi/pi-utils'),
 ]);
 const profile=normalize(profileDir),cwd=normalize(ctx.cwd),profileName=getActiveProfile()??'default';
 const dir=join(profile,'omniroute');
 if(!current() || !safePath(profile) || !safePath(cwd) || getAgentDir()!==profile || realpathSync(profile)!==profile)return;
 const project=realpathSync(cwd),linkedProfile=entry(profile);
 if(!linkedProfile?.isDirectory() || !own(linkedProfile) || project===dir || within(project,dir) || within(dir,project))return;
 const registry=ctx.modelRegistry,settings=findScopedSettings(cwd,profile);
 if(!settings || settings.getAgentDir()!==profile || settings.getCwd()!==cwd || settings!==registry?.mirrorInputs?.().settings ||
  settings.isMirror!==false || typeof settings.overlayParent!=='function' || settings.overlayParent() || typeof settings.getConfigFiles!=='function')return;
 const revision=settings.revision;
 if(!Number.isSafeInteger(revision))return;
 const ready=()=>{
  const now=entry(profile);
  return current() && findScopedSettings(cwd,profile)===settings && registry.mirrorInputs?.().settings===settings && settings.revision===revision &&
   getAgentDir()===profile && (getActiveProfile()??'default')===profileName &&
   now?.isDirectory()===true && now.dev===linkedProfile.dev && now.ino===linkedProfile.ino && own(now) && realpathSync(profile)===profile;
 };
 return {profile,cwd,profileName,dir,settings,lookup,ready,getMemoriesDir};
}

function readPrivateOverlay(profile:string,dir:string,path:string){
 const directory=pathEntries(profile,dir),before=pathEntries(profile,path);
 if(!directory?.isDirectory() || !before?.isFile() || before.nlink!==1n || before.size>overlayLimit ||
  (directory.mode&0o077n)!==0n || (before.mode&0o077n)!==0n)return;
 const matches=(now:BigIntStats|undefined)=>now?.dev===before.dev && now.ino===before.ino && now.uid===before.uid &&
  now.mode===before.mode && now.nlink===before.nlink && now.size===before.size && now.mtimeNs===before.mtimeNs && now.ctimeNs===before.ctimeNs;
 const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
 try {
  if(!matches(fstatSync(fd,{bigint:true})))return;
  const bytes=Buffer.allocUnsafe(Number(before.size)+1);
  let offset=0;
  while(offset<bytes.length){
   const n=readSync(fd,bytes,offset,bytes.length-offset,offset);
   if(!n)break;
   offset+=n;
  }
  const afterDir=pathEntries(profile,dir);
  if(offset!==bytes.length-1 || !matches(fstatSync(fd,{bigint:true})) || !matches(pathEntries(profile,path)) ||
   afterDir?.dev!==directory.dev || afterDir.ino!==directory.ino || afterDir.mode!==directory.mode)return;
  // Our overlays are a bounded JSON mapping, also valid YAML. Do not process arbitrary YAML directives.
  return asRecord(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,offset))));
 }finally{closeSync(fd);}
}

const checkFields=[['Embedding API root','embeddingApiUrl'],['Embedding model','embeddingModel'],['Dedicated credential reference','embeddingApiKey'],
 ['Bank scope','scoping'],['Retain/recall bank','bank'],['Database binding','dbPath'],['Automatic recall','autoRecall'],['Automatic retention','autoRetain'],
 ['Memory LLM mode','llmMode'],['Embeddings disabled','noEmbeddings'],['Embedding input type','embeddingInputType'],['Polyphonic recall','polyphonicRecall'],
 ['Enhanced recall','enhancedRecall'],['Proactive linking','proactiveLinking'],['Recall relevance','recallRelevance'],['Memory debug','debug']] as const;

/** Inspect local overlay/provenance checks alongside read-only native ctx.memory.status() (safe on OMP >=19.8.10). */
export async function inspectMemorySettings(ctx:ExtensionContext,profileDir:string|undefined,apiRoot:string,current:()=>boolean):Promise<string|undefined>{
 try {
  const scope=await memoryScope(ctx,profileDir,current);
  if(!scope?.ready())return;
  const {profile,dir,settings,lookup,getMemoriesDir}=scope;
  function reading(id:string){
   const handle=lookup(id);
   if(!handle)return;
   const source=handle.provenance(settings),raw=settings.rawValue(handle);
   // Avoid calling Setting.get on a malformed raw value; the SDK would log the raw value.
   if(source!=='env' && raw!==undefined && !handle.accepts(raw))return {source,value:undefined};
   return {source,value:handle.get(settings)};
  }
  const backend=reading('memory.backend'),prefix=reading('mnemopi.embeddingQueryPrefix');
  if(!backend || !prefix)return;
  const lines=['Native memory check · local configuration evidence & read-only status'];
  const files=settings.getConfigFiles(),candidates=files.filter(file=>dirname(file)===dir && overlayName.test(basename(file)));
  const candidate=candidates[0];
  const pattern=candidate && overlayName.exec(basename(candidate));
  let expected:MemoryOverlay|undefined;
  if(uid===undefined)lines.push('Overlay: private ownership unverified on this platform.');
  else if(!pattern || candidates.length!==1)lines.push(candidates.length>1?'Overlay: multiple candidates; provenance unverified.':
   files.length?'Overlay: active settings files do not include the expected local launch file.':'Overlay: no settings overlay is active.');
  else {
   let shape:Record<string,unknown>|undefined;
   try{shape=readPrivateOverlay(profile,dir,candidate);}catch{/* A moved, unsafe or unreadable file is not evidence. */}
   const mnemopi=asRecord(shape?.mnemopi),memory=asRecord(shape?.memory);
   const db=mnemopi?.dbPath,bank=mnemopi?.bank,model=mnemopi?.embeddingModel,root=mnemopi?.embeddingApiUrl;
   let canonical=false;
   if(typeof root==='string')try{canonical=trustedRoot(root)===root;}catch{/* Not a credential-free canonical root. */}
   if(typeof db==='string' && safePath(db) && normalize(db)===db && typeof bank==='string' && /^[a-z0-9_-]{1,64}$/i.test(bank) &&
    memoryModelIsSafe(model) && typeof root==='string' && canonical &&
    (pattern[1]==='setup'?bank==='default' && db===join(dir,`mnemopi-${pattern[2]}`,'mnemopi.db'):
     within(profile,db) || within(normalize(getMemoriesDir(profile)),db))){
    const shapeExpected=memoryOverlaySettings(db,bank,root,model);
    if(shape && Object.keys(shape).length===2 && memory && Object.keys(memory).length===1 && memory.backend==='mnemopi' && mnemopi &&
     Object.keys(mnemopi).length===Object.keys(shapeExpected.mnemopi).length &&
     Object.entries(shapeExpected.mnemopi).every(([key,value])=>Object.hasOwn(mnemopi,key) && mnemopi[key]===value))expected=shapeExpected;
   }
   if(!expected)lines.push('Overlay: file shape or private ownership could not be verified.');
   else if(files.at(-1)!==candidate)lines.push('Overlay: expected file shape, but it is not last; later settings can override it.');
   else lines.push('Overlay: active profile file matches the expected launch shape and is last.');
  }
  if(backend.value==='mnemopi'){
   if(typeof ctx.memory?.status==='function'){
    let live:Awaited<ReturnType<NonNullable<ExtensionContext['memory']>['status']>>|undefined;
    try{live=await ctx.memory.status();}catch{/* Read-only probe failure must not block local checks. */}
    if(!scope.ready())return;
    if(live){
     lines.push(`Native backend: Mnemopi (${backend.source}); active: ${live.active?'yes':'no'}, writable: ${live.writable?'yes':'no'}, searchable: ${live.searchable?'yes':'no'}.`);
     const counts=[
      typeof live.workingCount==='number' && Number.isSafeInteger(live.workingCount)?`working ${live.workingCount}`:undefined,
      typeof live.episodicCount==='number' && Number.isSafeInteger(live.episodicCount)?`episodic ${live.episodicCount}`:undefined,
      typeof live.tripleCount==='number' && Number.isSafeInteger(live.tripleCount)?`triples ${live.tripleCount}`:undefined,
     ].filter(Boolean);
     if(counts.length)lines.push(`Native memory counts: ${counts.join(', ')}.`);
     const retainConfigured=typeof live.retainBank==='string' && live.retainBank.trim().length>0;
     const recallCount=Array.isArray(live.recallBanks)?live.recallBanks.filter(b=>typeof b==='string' && b.trim().length>0).length:0;
     if(retainConfigured || recallCount>0)lines.push(`Native memory banks: retain=${retainConfigured?'configured':'none'}, recall=${recallCount}.`);
    }else{
     lines.push(`Native backend: Mnemopi (${backend.source}); live read-only status unavailable.`);
    }
   }else{
    lines.push(`Native backend: Mnemopi (${backend.source}); native memory interface unavailable. Open /memory for status.`);
   }
  }else lines.push(backend.value===undefined?'Native backend: unverified; status skipped.':'Native backend: not Mnemopi; status skipped.');
  if(expected){
   for(const [label,key] of checkFields){
    const read=reading(`mnemopi.${key}`);
    if(!read){lines.push(`${label}: unsupported.`);continue;}
    if(read.value===undefined){lines.push(`${label}: unset or unverified (${read.source}).`);continue;}
    const same=read.value===expected.mnemopi[key];
    const result=!same?'changed':key==='embeddingApiUrl' && read.value!==apiRoot?'changed from the configured OmniRoute root':
     read.source==='overlay'?'matches':'same value outside the overlay';
    lines.push(`${label}: ${result} (${read.source}).`);
   }
  }else lines.push('Embedding and bank settings: comparison unavailable without the expected private launch file.');
  const inherited=process.env[memoryPrefixVariable]!==undefined;
  lines.push(prefix.value===undefined||prefix.value===''?
   (inherited?`Query prefix: inherited from ${memoryPrefixVariable} (present; can prepend text to recall queries).`:
    'Query prefix: no ambient prefix detected.'): `Query prefix: a nonblank native setting is in effect (${prefix.source}); ambient variable ${inherited?'present':'absent'}.`);
  for(const [name,effect] of memoryAmbientOptions)lines.push(`${name}: ${process.env[name]===undefined?'absent':`present; ${effect}`}.`);
  // Like OMP, require exact casing on Windows. Do not invoke a key resolver.
  const keyPresent=!!process.env[memoryKeyReference] && (process.platform!=='win32' || Object.keys(process.env).includes(memoryKeyReference));
  lines.push(keyPresent?'Dedicated credential: present; value not checked.':
   'Dedicated credential: missing or empty. With the expected reference configured, Mnemopi can use the literal reference instead of a key; that reference does not fall back to another account.');
  lines.push('This check does not prove prior review, enrollment, live embedding connectivity, key validity, or vector dimensions. Use /settings → Memory to review native settings.');
  if(scope.ready())return lines.join('\n');
 }catch{return;}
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
 if(!current() || Buffer.byteLength(content)>overlayLimit)throw new Error('Stale memory overlay');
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

export async function loadMemoryHost(op:Operation):Promise<MemoryHost|'active-overlay'|undefined>{
 try {
  const host=await memoryScope(op.ctx,op.profileDir,op.current);
  if(!host?.ready())return;
  const {profile,cwd,profileName,dir,settings,lookup,ready,getMemoriesDir}=host;
  if(settings.getConfigFiles().length)return 'active-overlay';
  const sqlite=await import(sqliteModule) as {Database:ReadonlyDatabase};
  if(!ready())return;
  const scopeHandle=lookup('mnemopi.scoping'),bankHandle=lookup('mnemopi.bank'),dbHandle=lookup('mnemopi.dbPath');
  if(!scopeHandle || !bankHandle || !dbHandle || !lookup('memory.backend') || !lookup('mnemopi.embeddingQueryPrefix') ||
   checkFields.some(([,key])=>!lookup(`mnemopi.${key}`)))return;
  // Do not clone/read settings files or resolve the existing embedding credential. Only these three
  // effective nonsecret settings are needed to locate the currently selected primary bank.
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
