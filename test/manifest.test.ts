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
test('the native-first release does not advertise legacy hosts as supported',()=>{
  const {host,tested}=manifest.omp.compatibility;
  const floor=host.slice(2);
  for(const previous of ['19.5.1','19.8.3','19.8.4','19.8.9','19.8.10','19.8.16'])assert.equal(atLeast(previous,floor),false);
  assert.ok(tested.includes(floor),'The minimum host must be covered by the packed CLI smoke');
  assert.ok(atLeast('19.9.0',floor),'A routine SDK pin update must not raise the support floor');
});
test('both OMP SDK development pins match and are a tested host version',()=>{
  const ai=manifest.devDependencies['@oh-my-pi/pi-ai'],agent=manifest.devDependencies['@oh-my-pi/pi-coding-agent'];
  assert.equal(ai,agent);assert.match(ai,/^\d+\.\d+\.\d+$/);
  assert.ok(manifest.omp.compatibility.tested.includes(ai),`add ${ai} to omp.compatibility.tested`);
});
