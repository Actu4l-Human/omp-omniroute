const files=['package.json','package-lock.json','.release-please-manifest.json','README.md','CHANGELOG.md'] as const;
const stable=/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;

// Release Please writes these JSON files in the repository's canonical format.
// Exact serialization rejects duplicate keys and any edits outside the slots we set.
const encode=(value:unknown)=>JSON.stringify(value,null,2)+'\n';
function parse(text:string){
  try{
    const value=JSON.parse(text);
    if(value && typeof value==='object' && !Array.isArray(value) && encode(value)===text)return value;
  }catch{return;}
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
  const marker=(version:string)=>`Package version: **${version}**. ${readmeMarker}`;
  return before.split(readmeMarker).length===2 && before.includes(`\n${marker(old)}\n`) &&
    after===before.replace(marker(old),marker(next));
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
  const pkg=parse(before['package.json']),lock=parse(before['package-lock.json']);
  const manifest=parse(before['.release-please-manifest.json']);
  const old=pkg?.version,next=parse(after['package.json'])?.version;
  if(typeof old!=='string'||typeof next!=='string'||!stable.test(old)||!stable.test(next)||!increases(old,next))return;
  if(lock?.version!==old||lock.packages?.['']?.version!==old||manifest?.['.']!==old)return;
  pkg.version=lock.version=lock.packages[''].version=manifest['.']=next;
  if(encode(pkg)!==after['package.json']||encode(lock)!==after['package-lock.json']||
    encode(manifest)!==after['.release-please-manifest.json']||!readmeChanged(before['README.md'],after['README.md'],old,next)||
    !changelogChanged(before['CHANGELOG.md'],after['CHANGELOG.md'],old,next))return;
  return next;
}
