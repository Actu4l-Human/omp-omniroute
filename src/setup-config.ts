import {randomUUID} from 'node:crypto';
import {closeSync,constants,fstatSync,fsyncSync,lstatSync,openSync,readSync,renameSync,unlinkSync,writeFileSync,type BigIntStats} from 'node:fs';
import {basename,dirname,join,resolve} from 'node:path';
import {isDeepStrictEqual} from 'node:util';

const limit=512*1024;
const configNames=['models.yml','models.yaml','models.json','models.jsonc'] as const;
export type ConfigName=typeof configNames[number];
type Mapping=Record<string,unknown>;
const stat=(path:string)=>lstatSync(path,{bigint:true,throwIfNoEntry:false});
const uid=process.getuid?.();

export function mapping(value:unknown):Mapping|undefined {
  if(value && typeof value==='object' && [Object.prototype,null].includes(Object.getPrototypeOf(value)))return value as Mapping;
}
export function field(value:unknown,key:string):unknown {
  const row=mapping(value);
  return row && Object.hasOwn(row,key)?row[key]:undefined;
}

export class SetupRefusal extends Error {}
const unsafeFile=()=>new SetupRefusal('Use a regular, owner-controlled model configuration file within the active OMP profile (no links).');
const changed=()=>new SetupRefusal('Model configuration changed during setup. Nothing was replaced by setup; run the check again.');
const unsafeFormat=()=>new SetupRefusal('This YAML layout cannot be edited safely. Review and remove the competing provider fields manually.');

export interface ConfigLocation {name:ConfigName;path:string;stat:BigIntStats}
export interface SetupFile {location:ConfigLocation;text:string;stable:()=>boolean}

export function profileConfigName(agentDir:string,path:string):ConfigName|undefined {
  const name=basename(path);
  if(configNames.some(candidate=>candidate===name) && resolve(path)===resolve(agentDir,name))return name as ConfigName;
}

// OMP prefers .yml, then .yaml. Only in their absence can ModelRegistry
// populate .yml from models.json. .jsonc is read only with an explicit path.
export function locateSetupFile(agentDir:string,explicit?:ConfigName):ConfigLocation|undefined {
  const names=explicit==='models.yaml'?['models.yaml','models.json'] as const:
    explicit && explicit!=='models.yml'?[explicit]:configNames.slice(0,3);
  for(const name of names){
    const path=resolve(agentDir,name),info=stat(path);
    if(info)return {name,path,stat:info};
  }
}

function sameFile(a:BigIntStats,b:BigIntStats|undefined) {
  return sameEntry(a,b) && b.nlink===1n && a.size===b.size &&
    (a.mtimeNs??a.mtimeMs)===(b.mtimeNs??b.mtimeMs) && (a.ctimeNs??a.ctimeMs)===(b.ctimeNs??b.ctimeMs);
}
function sameEntry(a:BigIntStats,b:BigIntStats|undefined):b is BigIntStats {
  return !!b && a.dev===b.dev && a.ino===b.ino && a.uid===b.uid && a.mode===b.mode;
}
function directories(path:string) {
  const entries:{path:string;info:BigIntStats}[]=[];
  const parent=dirname(path);
  for(let dir=parent,previous=path;dir!==previous;previous=dir,dir=dirname(dir)){
    const info=stat(dir);
    if(!info?.isDirectory() || uid!==undefined && (info.uid!==BigInt(uid) && info.uid!==0n ||
      (info.mode&0o022n)!==0n && (dir===parent || (info.mode&0o1000n)===0n)))throw unsafeFile();
    entries.push({path:dir,info});
  }
  return ()=>entries.every(entry=>sameEntry(entry.info,stat(entry.path)));
}

export function setupFileCurrent(agentDir:string,explicit:ConfigName|undefined,file:SetupFile):boolean {
  const current=locateSetupFile(agentDir,explicit);
  return !!current && current.path===file.location.path && sameFile(file.location.stat,current.stat) && file.stable();
}

export function readSetupFile(location:ConfigLocation):SetupFile {
  const {path,stat:before}=location;
  if(!before.isFile() || before.nlink!==1n || before.size>BigInt(limit) ||
    uid!==undefined && (before.uid!==BigInt(uid) || (before.mode&0o022n)!==0n))throw unsafeFile();
  const stable=directories(path);
  const fd=openSync(path,constants.O_RDONLY|(constants.O_NOFOLLOW??0)|(constants.O_NONBLOCK??0));
  try {
    if(!stable() || !sameFile(before,fstatSync(fd,{bigint:true})))throw changed();
    const bytes=Buffer.allocUnsafe(Number(before.size)+1);
    let offset=0;
    while(offset<bytes.length){
      const n=readSync(fd,bytes,offset,bytes.length-offset,offset);
      if(!n)break;
      offset+=n;
    }
    if(offset!==bytes.length-1 || !sameFile(before,fstatSync(fd,{bigint:true})) || !sameFile(before,stat(path)) || !stable())throw changed();
    return {location,stable,text:new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes.subarray(0,offset))};
  } finally {closeSync(fd);}
}

type BunParsers={YAML:{parse:(text:string)=>unknown};JSONC?:{parse:(text:string)=>unknown}};
export async function parseSetupFile(name:ConfigName,text:string):Promise<unknown> {
  const bun=(globalThis as typeof globalThis & {Bun?:BunParsers}).Bun;
  if(name==='models.json' || name==='models.jsonc'){
    if(bun?.JSONC)return bun.JSONC.parse(text);
    // Node fixtures mirror OMP's support for comments and trailing commas.
    const token=/"(?:\\[\s\S]|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g;
    return JSON.parse(text.replace(token,value=>value.startsWith('/')?' ':value)
      .replace(/"(?:\\[\s\S]|[^"\\])*"|,(?=\s*[}\]])/g,value=>value===','?'':value));
  }
  if(bun)return bun.YAML.parse(text);
  // Node-only dev dependency; the standalone Bun host has no local yaml module.
  const {parse}=await import('yaml');
  return parse(text,{logLevel:'error'});
}

// Limit writes to a single block mapping whose generated fields can be cut
// by line, then verify the complete parsed result. Bun exposes no YAML CST.
interface Line {raw:string;indent:number;content:boolean}
function header(line:Line,key:string):boolean {
  return line.raw.replace(/\r?\n$/,'').slice(line.indent).replace(/\s+#.*$/,'').trimEnd()===`${key}:`;
}
function endOf(lines:Line[],start:number,end:number) {
  let i=start+1;
  while(i<end && (!lines[i].content || lines[i].indent>lines[start].indent))i++;
  return i;
}
function firstContent(lines:Line[],start:number,end:number):number {
  let i=start;
  while(i<end && !lines[i].content)i++;
  return i;
}
function children(lines:Line[],start:number,end:number) {
  const first=firstContent(lines,start+1,end),result:number[]=[];
  for(let i=first;i<end;i=endOf(lines,i,end)){
    if(lines[i].indent!==lines[first].indent)throw unsafeFormat();
    result.push(i);
  }
  return result;
}

export async function removeGeneratedFields(file:SetupFile,root:Mapping,provider:Mapping,remove:readonly string[]):Promise<string> {
  const {text,location:{name}}=file;
  if(name==='models.json' || name==='models.jsonc')throw new SetupRefusal('This active legacy JSON/JSONC file is read-only in setup. Review it manually, or let OMP load it into YAML before migrating.');
  // Decline document directives, aliases, anchors and tags rather than
  // changing the lifetime or meaning of an indirect or externally tagged value.
  if(/^[\t ]*%|(?:^|[\s[{,:])[&*!][^\s]/mu.test(text))throw unsafeFormat();
  const lines:Line[]=(text.match(/[^\n]*\n|[^\n]+$/g)??[]).map(raw=>({raw,indent:/^ */.exec(raw)![0].length,content:!/^\s*(?:#|$)/.test(raw)}));
  const roots=lines.flatMap((line,i)=>line.indent===0 && header(line,'providers')?[i]:[]);
  if(roots.length!==1)throw unsafeFormat();
  const providersLine=roots[0],providersEnd=endOf(lines,providersLine,lines.length);
  const entries=children(lines,providersLine,providersEnd);
  const targets=entries.filter(i=>header(lines[i],'omniroute'));
  if(targets.length!==1)throw unsafeFormat();
  const target=targets[0],targetEnd=endOf(lines,target,providersEnd),erasures=new Set<number>();
  const drop=(start:number,end:number)=>{for(let i=start;i<end;i++)if(lines[i].content)erasures.add(i);};
  const kept=Object.keys(provider).filter(key=>!remove.includes(key));
  const keys=children(lines,target,targetEnd),seen=new Set<string>();
  for(const i of keys){
    const key=/^\s*([a-zA-Z][a-zA-Z0-9]*):(?:\s|$)/.exec(lines[i].raw)?.[1];
    if(!key || !Object.hasOwn(provider,key) || seen.has(key))throw unsafeFormat();
    seen.add(key);
    const end=endOf(lines,i,targetEnd);
    if(key==='discovery'){
      if(!header(lines[i],key))throw unsafeFormat();
      const names=new Set<string>();
      const fields=children(lines,i,end);
      for(const j of fields){
        const child=/^\s*(type|injectV1):[ \t]+(?:openai-models-list|true|false)[ \t]*(?:#.*?)?\r?\n?$/.exec(lines[j].raw)?.[1];
        const childEnd=endOf(lines,j,end);
        if(!child || names.has(child) || firstContent(lines,j+1,childEnd)<childEnd)throw unsafeFormat();
        names.add(child);
      }
      if(names.size!==Object.keys(mapping(provider.discovery)!).length)throw unsafeFormat();
    }else if(remove.includes(key) && firstContent(lines,i+1,end)<end)throw unsafeFormat();
    if(remove.includes(key))drop(i,end);
  }
  if(seen.size!==Object.keys(provider).length)throw unsafeFormat();
  if(!kept.length)erasures.add(target);
  if(!kept.length && entries.length===1)lines[providersLine].raw=lines[providersLine].raw.replace('providers:','providers: {}');
  const next=lines.map(({raw},i)=>erasures.has(i)?'':raw).join('');
  const providers=mapping(root.providers)!;
  const edited=Object.setPrototypeOf({...providers},Object.getPrototypeOf(providers));
  if(kept.length)edited.omniroute=Object.setPrototypeOf(Object.fromEntries(kept.map(key=>[key,provider[key]])),Object.getPrototypeOf(provider));
  else delete edited.omniroute;
  const expected=Object.setPrototypeOf({...root,providers:edited},Object.getPrototypeOf(root));
  if(!isDeepStrictEqual(await parseSetupFile(name,next),expected))throw unsafeFormat();
  return next;
}

function writePrivate(path:string,text:string,track:(entry:BigIntStats)=>void) {
  const fd=openSync(path,'wx',0o600);
  try {
    track(fstatSync(fd,{bigint:true}));
    writeFileSync(fd,text,'utf8');
    fsyncSync(fd);
    return fstatSync(fd,{bigint:true});
  }finally{closeSync(fd);}
}

export function replaceSetupFile(agentDir:string,explicit:ConfigName|undefined,original:SetupFile,next:string):string {
  const {name,path}=original.location;
  const stable=original.stable;
  const validate=()=>{
    if(!setupFileCurrent(agentDir,explicit,original) || readSetupFile(original.location).text!==original.text)throw changed();
  };
  validate();
  const id=randomUUID(),backup=`${name}.omniroute-${id}.bak`,temporary=join(agentDir,`.omniroute-${id}.tmp`);
  // The backup is never overwritten, and both writes are in the same directory
  // as the verified config. Keep the final check and rename in one sync turn.
  const backupPath=join(agentDir,backup);
  let tempStat:BigIntStats|undefined,backupStat:BigIntStats|undefined,installed=false;
  try {
    tempStat=writePrivate(temporary,next,entry=>{tempStat=entry;});
    validate();
    backupStat=writePrivate(backupPath,original.text,entry=>{backupStat=entry;});
    const parent=openSync(dirname(path),constants.O_RDONLY|(constants.O_DIRECTORY??0)|(constants.O_NOFOLLOW??0));
    try{fsyncSync(parent);}finally{closeSync(parent);}
    validate();
    if(!sameFile(tempStat,stat(temporary)) || !sameFile(backupStat,stat(backupPath)))throw changed();
    renameSync(temporary,path);
    installed=true;
  }finally{
    if(!installed && stable()){
      if(tempStat && sameEntry(tempStat,stat(temporary)))unlinkSync(temporary);
      if(backupStat && sameEntry(backupStat,stat(backupPath)))unlinkSync(backupPath);
    }
  }
  return backup;
}
