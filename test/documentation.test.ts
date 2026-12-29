import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {parseEnv} from 'node:util';
import {CATALOG_CONFIG_SETTINGS,readConfig} from '../src/catalog.ts';
import {OMNIROUTE_TOOL_NAMES} from '../src/doctor.ts';
import {launchControls} from '../src/native-options.ts';
import {inspectionActions} from '../src/preflight.ts';
import {onlineActions} from '../src/online-tools.ts';
import {retrievalActions} from '../src/retrieval.ts';
import {audioActions} from '../src/audio-tools.ts';
import {documentActions} from '../src/documents.ts';
import {imageEditDescriptor,videoDescriptor} from '../src/media-descriptors.ts';

const read=(file:string)=>readFileSync(new URL(`../${file}`,import.meta.url),'utf8');
const guide=read('docs/configuration.md').replaceAll('\r\n','\n');
const example=read('.env.example');
const keys=(text:string)=>text.match(/\bOMNIROUTE_[A-Z_]+\b/g)??[];

test('release notes, package, lockfile and annotated README identify the same version',()=>{
  const {version}=JSON.parse(read('package.json'));
  const lock=JSON.parse(read('package-lock.json'));
  assert.equal(lock.version,version,'lockfile version');
  assert.equal(lock.packages[''].version,version,'lockfile root package');
  assert.equal(JSON.parse(read('.release-please-manifest.json'))['.'],version,'Release Please manifest');
  assert.equal(read('README.md').match(/\*\*([\d.]+)\*\*.*<!-- x-release-please-version -->/)?.[1],version,'README release marker');
  assert.equal(read('CHANGELOG.md').match(/^## \[([\d.]+)\]/m)?.[1],version,'latest changelog entry');
});

test('the environment reference and example cover the parser and reproduce its defaults',()=>{
  const names=new Set(['OMNIROUTE_API_KEY']); // Login is resolved separately from readConfig.
  const sample=parseEnv(example);
  const base={OMNIROUTE_BASE_URL:sample.OMNIROUTE_BASE_URL};
  const defaults=readConfig(new Proxy(base,{get(target,key){
    if(typeof key==='string')names.add(key);
    return Reflect.get(target,key);
  }}));
  // Settings have a default and a description; the tool inventory has no default column.
  const rows=guide.matchAll(/^\| *(`?OMNIROUTE_[^|\n]+)\|([^|\n]+)\|.+\|/gm);
  const documented=new Map<string,string>();
  for(const [,fields,value] of rows){
    for(const name of keys(fields)){
      assert.ok(!documented.has(name),`Duplicate option ${name}`);
      documented.set(name,value.replaceAll('`','').trim());
    }
  }
  assert.deepEqual(new Set(documented.keys()),names,'configuration reference keys');
  const assignments=[...example.matchAll(/^(?:#\s*)?(OMNIROUTE_[A-Z_]+)=/gm)].map(match=>match[1]);
  assert.deepEqual(assignments.sort(),[...names].sort(),'.env.example keys (including commented examples)');
  assert.ok(!sample.OMNIROUTE_API_KEY,'the example must not provide credentials');
  assert.deepEqual(readConfig(sample),defaults,'.env.example must keep runtime defaults');
  for(const [name,value] of documented){
    if(name==='OMNIROUTE_BASE_URL'||name==='OMNIROUTE_API_KEY')continue;
    const fallback=name==='OMNIROUTE_INCLUDE'?'all':name.endsWith('_BUDGET_USD')||name==='OMNIROUTE_IMAGE_COUNT_BUDGET'?'unset':'none';
    assert.equal(value,sample[name]||fallback,`Default for ${name}`);
  }
});

test('the project dotenv warning identifies every protected setting',()=>{
  const list=guide.match(/<!-- protected-settings -->(.*?)<!-- \/protected-settings -->/s);
  assert.ok(list,'Missing protected-settings markers in the configuration guide');
  const names=list[1].match(/\b(?:OMNIROUTE|PI|OMP|XDG)_[A-Z_]+\b/g);
  assert.deepEqual(new Set(names),new Set(['OMNIROUTE_BASE_URL','OMNIROUTE_API_KEY',...launchControls]));
});

test('the configuration guide and doctor tool set match the native tool descriptors',()=>{
  const actions=[...inspectionActions,...audioActions,...documentActions,...onlineActions,...retrievalActions,
    imageEditDescriptor,videoDescriptor];
  const expected=new Set(actions.map(action=>action.name));
  const names=guide.match(/\bomniroute_[a-z0-9_]+\b/g);
  assert.deepEqual(new Set(names),expected);
  assert.deepEqual(new Set(OMNIROUTE_TOOL_NAMES),expected);
  assert.equal(OMNIROUTE_TOOL_NAMES.length,expected.size);
});

test('install launch capture covers every OMNIROUTE setting read by readConfig',()=>{
  const accessed=new Set<string>();
  readConfig(new Proxy({OMNIROUTE_BASE_URL:'https://example.test/v1'},{get(target,key){
    if(typeof key==='string' && key.startsWith('OMNIROUTE_') && key!=='OMNIROUTE_BASE_URL' && key!=='OMNIROUTE_API_KEY')accessed.add(key);
    return Reflect.get(target,key);
  }}));
  const captured=new Set<string>([...launchControls,...CATALOG_CONFIG_SETTINGS]);
  for(const name of accessed){
    assert.ok(captured.has(name),`${name} is read by readConfig but missing from launchControls and CATALOG_CONFIG_SETTINGS`);
  }
});
