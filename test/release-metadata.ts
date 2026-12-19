const files=['package.json','package-lock.json','.release-please-manifest.json','README.md','CHANGELOG.md'] as const;
const stable=/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;

interface VersionSlot {start:number;version:string}
interface JsonObject {keys:Set<string>;kind?:'root'|'packages'|'root-package'}

function versionSlots(text:string,field:'version'|'.',lock=false):VersionSlot[]|undefined{
  if(!/^[ \t\r\n]*\{/.test(text))return;
  try{JSON.parse(text);}catch{return;}
  // JSON.parse validates syntax but silently accepts duplicate keys. Scan the
  // original tokens for decoded key uniqueness and exact version positions.
  const stack:(JsonObject|undefined)[]=[],slots:VersionSlot[]=[];
  let previous='',key:string|undefined;
  for(const match of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}\[\]:,]|[^"{}\[\]:, \t\r\n]+/g)){
    const token=match[0],object=stack.at(-1);
    if(token===':'){
      key=JSON.parse(previous) as string;
      if(!object||object.keys.has(key))return;
      object.keys.add(key);
      continue;
    }
    if(key!==undefined && (object?.kind==='root' && key===field || object?.kind==='root-package' && key==='version')){
      const version=token.slice(1,-1);
      if(previous!==`"${key}"`||token[0]!=='"'||!stable.test(version))return;
      slots.push({start:match.index!+1,version});
    }
    if(token==='{'){
      const kind=stack.length===0?'root':lock && object?.kind==='root' && key==='packages'?'packages':
        object?.kind==='packages' && key===''?'root-package':undefined;
      stack.push({keys:new Set(),kind});
    }
    else if(token==='[')stack.push(undefined);
    else if(token==='}'||token===']')stack.pop();
    previous=token;
    key=undefined;
  }
  if(slots.length===(lock?2:1))return slots;
}

function onlyVersions(before:string,after:string,slots:VersionSlot[]|undefined,old:string,next:string):boolean{
  if(!slots)return false;
  let cursor=0,expected='';
  for(const {start,version} of slots){
    if(version!==old)return false;
    expected+=before.slice(cursor,start)+next;
    cursor=start+old.length;
  }
  return after===expected+before.slice(cursor);
}

function increases(old:string,next:string):boolean{
  const prior=old.split('.'),current=next.split('.');
  for(let i=0;i<3;i++){
    const a=prior[i],b=current[i];
    if(a!==b)return a.length===b.length?b>a:b.length>a.length;
  }
  return false;
}

const readmeMarker='<!-- x-release-please-version -->';
function readmeChanged(before:string,after:string,old:string,next:string):boolean{
  const marker=before.indexOf(readmeMarker);
  if(marker<0||before.indexOf(readmeMarker,marker+readmeMarker.length)!==-1)return false;
  const line=`Package version: **${old}**. `+readmeMarker;
  const start=marker-(line.length-readmeMarker.length),end=marker+readmeMarker.length;
  return start>=0 && (start===0||before[start-1]==='\n') && (end===before.length||before[end]==='\n') &&
    before.startsWith(line,start) && onlyVersions(before,after,[{start:start+'Package version: **'.length,version:old}],old,next);
}

const changelogTitle='# Changelog\n\n';
const releaseHeading=/^## \[([0-9.]+)\]\(https:\/\/github\.com\/Actu4l-Human\/omp-omniroute\/compare\/v([0-9.]+)\.\.\.v\1\) \((\d{4}-\d\d-\d\d)\)\n/;
const sections={
  '### ⚠ BREAKING CHANGES':true,'### Features':true,'### Bug Fixes':true,
  '### Performance':true,'### Documentation':true,'### Reverts':true,
};

function changelogChanged(before:string,after:string,old:string,next:string):boolean{
  if(!before.startsWith(changelogTitle)||!after.startsWith(changelogTitle))return false;
  const history=before.slice(changelogTitle.length),previous=releaseHeading.exec(history);
  if(previous?.[1]!==old||!stable.test(previous[2])||!increases(previous[2],old)||!after.endsWith(history))return false;
  const entry=after.slice(changelogTitle.length,after.length-history.length),heading=releaseHeading.exec(entry);
  if(heading?.[1]!==next||heading[2]!==old)return false;
  const date=new Date(heading[3]);
  if(Number.isNaN(date.getTime())||date.toISOString().slice(0,10)!==heading[3])return false;
  const notes=entry.slice(heading[0].length);
  if(!notes.startsWith('\n')||!notes.endsWith('\n\n'))return false;
  // Current Release Please sections contain bullets. Refuse other block types
  // (including a second release heading); do not try to authenticate prose.
  const seen=new Set<string>();
  let needsBullet=false;
  for(const line of notes.split('\n')){
    if(!line)continue;
    if(Object.hasOwn(sections,line)){
      if(needsBullet||seen.has(line))return false;
      seen.add(line);
      needsBullet=true;
    }else{
      if(!seen.size||!/^\* \S.*$/.test(line))return false;
      needsBullet=false;
    }
  }
  return seen.size>0&&!needsBullet;
}

/** Compare untrusted file contents only; paths, modes and provenance are caller checks. */
export function releaseVersion(before:Record<string,string>,after:Record<string,string>):string|undefined{
  if(Object.keys(before).length!==files.length||Object.keys(after).length!==files.length||
    files.some(file=>!Object.hasOwn(before,file)||!Object.hasOwn(after,file)||typeof before[file]!=='string'||typeof after[file]!=='string'))return;
  const pkg=before['package.json'],updatedPkg=after['package.json'];
  const pkgSlots=versionSlots(pkg,'version'),old=pkgSlots?.[0].version,next=versionSlots(updatedPkg,'version')?.[0].version;
  if(!old||!next||!increases(old,next)||!onlyVersions(pkg,updatedPkg,pkgSlots,old,next))return;
  // Replacing only validated version digits preserves JSON syntax and key
  // uniqueness, so the lockfile and manifest need only one structural scan.
  const lock=before['package-lock.json'],manifest=before['.release-please-manifest.json'];
  if(!onlyVersions(lock,after['package-lock.json'],versionSlots(lock,'version',true),old,next)||
    !onlyVersions(manifest,after['.release-please-manifest.json'],versionSlots(manifest,'.'),old,next)||
    !readmeChanged(before['README.md'],after['README.md'],old,next)||
    !changelogChanged(before['CHANGELOG.md'],after['CHANGELOG.md'],old,next))return;
  return next;
}
