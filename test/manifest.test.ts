import {test} from 'node:test';import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const manifest=JSON.parse(readFileSync(new URL('../package.json',import.meta.url),'utf8')) as {
  omp:{extensions:string[];compatibility:{host:string;tested:string[]}};devDependencies:Record<string,string>;
};
const parse=(version:string)=>version.split('.').map(Number);
const atLeast=(version:string,floor:string)=>{
  const [a,b]=[parse(version),parse(floor)];
  for(let i=0;i<3;i++)if(a[i]!==b[i])return a[i]>b[i];
  return true;
};
test('the extension manifest keeps a single entry point and a consistent host compatibility declaration',()=>{
  assert.deepEqual(manifest.omp.extensions,['./index.ts']);
  const {host,tested}=manifest.omp.compatibility;
  assert.match(host,/^>=\d+\.\d+\.\d+$/);
  const floor=host.slice(2);
  assert.ok(tested.length>0);
  for(const version of tested){assert.match(version,/^\d+\.\d+\.\d+$/);assert.ok(atLeast(version,floor),`${version} is below the host floor ${floor}`);}
});
test('[R33] the advertised range starts at a verified host with project dotenv pinning',()=>{
  const {host,tested}=manifest.omp.compatibility;
  const supports=(version:string)=>atLeast(version,host.slice(2));
  assert.equal(supports('18.18.1'),false,'The old floor cannot supply the launch trust check');
  assert.equal(supports('19.5.0'),false,'Do not promise an unverified earlier host');
  assert.equal(supports('19.5.1'),true);
  assert.ok(tested.includes('19.5.1'),'The minimum host must be covered by the packed CLI smoke');
});
test('[R34] historical native transport checks do not advertise sessionless warm-cache support',()=>{
  const {tested}=manifest.omp.compatibility;
  assert.deepEqual(tested.filter(version=>!atLeast(version,'19.5.1')),[],
    'Earlier native hooks alone do not establish ownership of a cached CLI model');
});
test('both OMP SDK development pins match and are a tested host version',()=>{
  const ai=manifest.devDependencies['@oh-my-pi/pi-ai'],agent=manifest.devDependencies['@oh-my-pi/pi-coding-agent'];
  assert.equal(ai,agent);assert.match(ai,/^\d+\.\d+\.\d+$/);
  assert.ok(manifest.omp.compatibility.tested.includes(ai),`add ${ai} to omp.compatibility.tested`);
});
