import assert from 'node:assert/strict';
import test,{type TestContext} from 'node:test';
import {mkdtemp,readFile,readdir,rm,stat,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {readConfig} from '../src/catalog.ts';
import {localStore,pinGateway,readGateway} from '../src/local-store.ts';

async function temporary(t:TestContext) {
  const dir=await mkdtemp(join(tmpdir(),'omniroute-profile-'));
  t.after(()=>rm(dir,{force:true,recursive:true}));
  return dir;
}
const gateway='https://example.invalid/team/v1';
test('first login binds the entire canonical API root, including prefix, in only that profile',async t=>{
  const a=await temporary(t),b=await temporary(t);
  assert.equal(await readGateway(a),undefined);
  const outputs=await Promise.allSettled([pinGateway(a,gateway),pinGateway(a,'https://example.invalid/other/v1')]);
  assert.equal(outputs.filter(output=>output.status==='fulfilled').length,1);
  const pinned=await readGateway(a);
  assert.ok(pinned===gateway||pinned==='https://example.invalid/other/v1');
  await pinGateway(a,pinned);
  await assert.rejects(pinGateway(a,'https://different.invalid/team/v1'),/profile/i);
  assert.equal(await readGateway(a),pinned);
  assert.equal(await readGateway(b),undefined);
  const file=join(a,'omniroute','gateway.json');
  if(process.platform!=='win32')assert.equal((await stat(file)).mode&0o077,0);
  assert.deepEqual(JSON.parse(await readFile(file,'utf8')),{baseUrl:pinned});
  await writeFile(file,'{"baseUrl":"https://secret:login@example.invalid/v1"}');
  await assert.rejects(readGateway(a),error=>error instanceof Error&&!/secret|example.invalid/.test(error.message));
});

test('preferences are bounded, atomic across overlapping sessions and isolated by gateway and profile',async t=>{
  const a=await temporary(t),b=await temporary(t);
  const store=localStore(a,gateway);
  assert.equal(await store.read('favourites'),undefined);
  assert.deepEqual(await readdir(a),[]);
  await Promise.all(Array.from({length:8},()=>localStore(a,gateway).update('favourites',n=>Number(n??0)+1)));
  assert.equal(await store.read('favourites'),8);
  assert.equal(await localStore(a,'https://example.invalid/other/v1').read('favourites'),undefined);
  assert.equal(await localStore(b,gateway).read('favourites'),undefined);
  await assert.rejects(store.write('favourites','x'.repeat(524289)),/large|limit/i);
  assert.equal(await store.read('favourites'),8);
  assert.ok((await readdir(join(a,'omniroute'))).every(name=>!name.includes('team')));
});

test('a linked preference directory cannot redirect a gateway binding or a write',{skip:process.platform==='win32'},async t=>{
  const a=await temporary(t),outside=await temporary(t);
  await symlink(outside,join(a,'omniroute'));
  await assert.rejects(pinGateway(a,gateway),/profile|directory/i);
  await assert.rejects(localStore(a,gateway).write('aliases',{}),/profile|directory/i);
  assert.deepEqual(await readdir(outside),[]);
});

test('private usage capture, alerts and widget require explicit opt-in; thresholds are bounded',()=>{
  const raw={OMNIROUTE_BASE_URL:gateway};
  const config=readConfig(raw);
  assert.equal(config.usageHistory,false);assert.equal(config.statusWidget,false);assert.equal(config.quotaAlerts,false);
  const enabled=readConfig({...raw,OMNIROUTE_USAGE_HISTORY:'true',OMNIROUTE_STATUS_WIDGET:'true',OMNIROUTE_QUOTA_ALERTS:'true',OMNIROUTE_QUOTA_WARNING_PERCENT:'95'});
  assert.ok(enabled.usageHistory&&enabled.statusWidget&&enabled.quotaAlerts);
  assert.equal(enabled.quotaWarningPercent,95);
  for(const threshold of ['0','101','NaN','5.5'])assert.throws(()=>readConfig({...raw,OMNIROUTE_QUOTA_WARNING_PERCENT:threshold}),/OMNIROUTE_QUOTA_WARNING_PERCENT/);
});
