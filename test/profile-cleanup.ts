import assert from 'node:assert/strict';
import {readdir,readlink,realpath,rm} from 'node:fs/promises';
import {join,sep} from 'node:path';

// Linux permits unlinking open SQLite files, so a successful rm alone would not
// catch the leaked handles that prevent the Windows fixture from being removed.
async function assertFixtureHandlesReleased(dir:string){
  const proc='/proc/self/fd';
  const fds=await readdir(proc).catch(error=>{if(error.code!=='ENOENT')throw error;return [];});
  const prefix=(await realpath(dir))+sep;
  const paths=await Promise.all(fds.map(fd=>readlink(join(proc,fd)).catch(error=>{if(error.code!=='ENOENT')throw error;return '';})));
  const openPaths=[...new Set(paths.filter(path=>path.startsWith(prefix)).map(path=>path.slice(prefix.length)))].sort();
  assert.deepEqual(openPaths,[],'Fixture must release open files before removing its profile');
}

export async function removeFixtureProfile(dir:string){
  try{if(process.platform==='linux')await assertFixtureHandlesReleased(dir);}
  finally{await rm(dir,{recursive:true,force:true,maxRetries:3,retryDelay:100});}
}
