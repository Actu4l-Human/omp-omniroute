import assert from 'node:assert/strict';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { readConfig } from '../src/catalog.ts';
import { saveVideo, validateVideoFilename } from '../src/video-output.ts';
import { mp4, webm } from './video-fixtures.ts';

const origin='http://127.0.0.1:8888';
const config=readConfig({OMNIROUTE_BASE_URL:origin+'/proxy/v1'});
const key='fixture-key';
const media='/proxy/v1/media/none__0123456789abcdef0123456789abcdef.mp4';
const artifact='/api/v1/fal/jobs/5da65bda-d5a8-434a-a941-772c852c341d?artifact=39b027b0-01a3-4fc8-9021-f28840224f56';
const headers={'content-type':'video/mp4'};
const inline={b64_json:mp4.toString('base64'),format:'mp4'};
const offline=async()=>{throw new Error('unexpected HTTP request');};
async function directory(t:TestContext){
  const cwd=await mkdtemp(join(tmpdir(),'omp-video-'));
  t.after(()=>rm(cwd,{recursive:true,force:true}));
  return realpath(cwd);
}

test('the final video publication requires a still-valid session even after obtaining valid video bytes',async t=>{
  const cwd=await directory(t);
  await assert.rejects(saveVideo(config,key,offline,cwd,'video.mp4',inline,undefined,undefined,()=>false));
  assert.deepEqual(await readdir(cwd),[]);
});

test('video filenames reject paths, devices, hidden names and unsafe extensions before retrieval',async t=>{
  const cwd=await directory(t);
  let sent=false;
  for(const name of ['', '.mp4','.cache.webm','../out.mp4','./out.mp4','sub/out.mp4','sub\\out.mp4','/out.mp4','C:out.mp4',
    'out..mp4','CON.mp4','com1.test.webm','LPT9.mp4','nul.mp4','aux.webm','PrN.mp4','x.mp4:stream','bad\n.mp4','clip.mov','clip.mp4.exe']){
    assert.throws(()=>validateVideoFilename(name));
    await assert.rejects(saveVideo(config,key,async()=>{sent=true;return new Response(mp4,{headers});},cwd,name,{url:media}));
  }
  assert.equal(sent,false);
  assert.deepEqual(await readdir(cwd),[]);
});

test('base64 video bytes are written owner-only and existing files are never replaced',async t=>{
  const cwd=await directory(t);
  const file=join(cwd,'take-1.mp4');
  assert.equal(await saveVideo(config,key,offline,cwd,'take-1.mp4',inline),mp4.length);
  if(process.platform!=='win32')assert.equal((await lstat(file)).mode&0o777,0o600);
  const alternate=Buffer.concat([mp4,Buffer.from('0000000866726565','hex')]); // Empty free box.
  await assert.rejects(saveVideo(config,key,offline,cwd,'take-1.mp4',{b64_json:alternate.toString('base64')}),/exist|overwrite/i);
  assert.deepEqual(await readFile(file),mp4);
  assert.deepEqual(await readdir(cwd),['take-1.mp4']);
});

test('WebM saves both one-byte and empty unsigned encodings of Cluster Timestamp zero',async t=>{
  const cwd=await directory(t);
  const emptyTimestamp=Buffer.from(webm);
  // A two-byte size of zero keeps the following SimpleBlock and all seek offsets in place.
  const timestamp=webm.indexOf(Buffer.from('e78100a3','hex'));
  assert.notEqual(timestamp,-1);
  emptyTimestamp.write('e74000',timestamp,'hex');
  for(const [name,bytes] of [['zero.webm',webm],['empty.webm',emptyTimestamp]] as const){
    const size=await saveVideo(config,key,offline,cwd,name,{b64_json:bytes.toString('base64')});
    assert.equal(size,bytes.length);
    assert.deepEqual(await readFile(join(cwd,name)),bytes);
  }
});

test('padded base64 across decode chunks preserves the complete WebM byte sequence',async t=>{
  const cwd=await directory(t);
  // Append an EBML Void inside the Segment, preserving the existing seek offsets.
  const padding=Buffer.alloc(200004,0x71);
  padding[0]=0xec;
  padding.writeUIntBE(0x200000+padding.length-4,1,3);
  const bytes=Buffer.concat([webm,padding]);
  const sizeOffset=webm.indexOf(Buffer.from('18538067','hex'))+4;
  bytes.writeBigUInt64BE(webm.readBigUInt64BE(sizeOffset)+BigInt(padding.length),sizeOffset);
  const size=await saveVideo(config,key,offline,cwd,'scene.webm',{b64_json:bytes.toString('base64')});
  assert.equal(size,bytes.length);
  assert.deepEqual(await readFile(join(cwd,'scene.webm')),bytes);
});

test('failed staging cleanup warns without reporting an already published video as lost',{skip:process.platform==='win32'},async t=>{
  const cwd=await directory(t);
  const warnings:unknown[][]=[];
  const size=await saveVideo(config,key,async()=>{
    const [stage]=await readdir(cwd);
    await writeFile(join(cwd,stage,'private-marker'),'keep');
    return new Response(webm,{headers:{'content-type':'video/webm'}});
  },cwd,'published.webm',{url:'/v1/media/clip.webm'},undefined,(...args:unknown[])=>{warnings.push(args);});
  assert.equal(size,webm.length);
  assert.deepEqual(await readFile(join(cwd,'published.webm')),webm);
  assert.equal(warnings.length,1);
  assert.ok(!String(warnings).includes(cwd));
  assert.doesNotMatch(String(warnings),/private-marker|fixture-key/);
});

test('[R32] failed staging cleanup warns independently and cannot replace the original download error',{skip:process.platform==='win32'},async t=>{
  const cwd=await directory(t);
  const warnings:unknown[][]=[];
  const saving=saveVideo(config,key,async()=>{
    const [stage]=await readdir(cwd);
    await writeFile(join(cwd,stage,'private-marker'),'keep');
    return new Response('private-error',{status:503});
  },cwd,'failed.mp4',{url:media},undefined,(...args:unknown[])=>{
    warnings.push(args);
    throw new Error(`private-warning ${cwd} ${key}`);
  });
  await assert.rejects(saving,error=>{
    assert.ok(error instanceof Error && 'code' in error && 'status' in error);
    assert.equal(error.code,'http');
    assert.equal(error.status,503);
    assert.ok(!error.message.includes(cwd));
    assert.doesNotMatch(error.message,/private-|fixture-key|\.omniroute-/);
    return true;
  });
  assert.equal(warnings.length,1);
  assert.ok(!String(warnings).includes(cwd));
  assert.doesNotMatch(String(warnings),/private-marker|fixture-key|\.omniroute-/);
  await assert.rejects(lstat(join(cwd,'failed.mp4')),{code:'ENOENT'});
});

test('video output refuses both existing and dangling symlinks',{skip:process.platform==='win32'},async t=>{
  const cwd=await directory(t);
  await writeFile(join(cwd,'target'),'keep');
  for(const target of ['target','missing']){
    const name=target+'.mp4';
    await symlink(target,join(cwd,name));
    await assert.rejects(saveVideo(config,key,offline,cwd,name,inline));
    assert.ok((await lstat(join(cwd,name))).isSymbolicLink());
  }
  assert.equal(await readFile(join(cwd,'target'),'utf8'),'keep');
  await assert.rejects(lstat(join(cwd,'missing')),{code:'ENOENT'});
});

for(const replacement of ['file','symlink']){
  test(`streaming never publishes a substituted staging ${replacement}`,{skip:process.platform==='win32',timeout:3000},async t=>{
    const root=await directory(t);
    const cwd=join(root,'shared');
    await mkdir(cwd);
    await chmod(cwd,0o777); // The enclosing fixture directory remains private.
    const output=join(cwd,'clip.mp4');
    const target=join(root,'target');
    const substitute=Buffer.from(mp4);
    substitute.write('fake',8);
    await writeFile(target,substitute);

    // With no read-ahead, the next pull waits until the first chunk has been consumed.
    const paused=Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
    const body=new ReadableStream<Uint8Array>({
      start(stream){stream.enqueue(mp4.subarray(0,12));},
      pull(stream){paused.resolve(stream);},
    },{highWaterMark:0});
    const saving=saveVideo({...config,timeoutMs:2000},key,async()=>new Response(body,{headers}),cwd,'clip.mp4',{url:media})
      .catch(()=>null);
    // A shared directory may be refused before the transport is opened.
    const stream=await Promise.race([paused.promise,saving.then(()=>undefined)]);
    if(stream){
      try {
        await assert.rejects(lstat(output),{code:'ENOENT'});
        for(const entry of await readdir(cwd,{withFileTypes:true})){
          if(!entry.isFile())continue;
          const stage=join(cwd,entry.name);
          await rm(stage);
          if(replacement==='symlink')await symlink(target,stage);
          else await writeFile(stage,substitute,{flag:'wx'});
        }
      } finally {
        stream.enqueue(mp4.subarray(12));
        stream.close();
      }
    }
    const size=await saving;
    if(size===null)await assert.rejects(lstat(output),{code:'ENOENT'});
    else {
      assert.equal(size,mp4.length);
      assert.ok((await lstat(output)).isFile());
      assert.deepEqual(await readFile(output),mp4);
    }
    assert.deepEqual(await readFile(target),substitute);
  });
}

test('base64 requires one unambiguous, bounded, canonical video matching the requested format',async t=>{
  const cwd=await directory(t);
  const encoded=inline.b64_json;
  for(const item of [{},{...inline,url:media},{...inline,format:'webm'},{b64_json:''},{b64_json:encoded+' !!!!'},
    {b64_json:encoded+'AB=='},{b64_json:encoded.slice(0,-1)},{b64_json:'data:video/mp4;base64,'+encoded},
    {b64_json:webm.toString('base64')},{b64_json:Buffer.from('not a video').toString('base64')}]){
    await assert.rejects(saveVideo(config,key,offline,cwd,'take.mp4',item),{code:'invalid-shape'});
  }
  await assert.rejects(saveVideo(config,key,offline,cwd,'take.mp4',{b64_json:'A'.repeat(89478488)}),{code:'too-large'});
  assert.deepEqual(await readdir(cwd),[]);
});

test('inline and downloaded videos must contain more than a signature, complete headers or a truncated container',async t=>{
  const cwd=await directory(t);
  const image=Buffer.from(mp4);
  image.write('pict',image.indexOf('vide')); // Keep the MP4 brand but replace the video handler.
  const otherEbml=Buffer.from(webm);
  otherEbml.write('fake',otherEbml.indexOf('webm'));
  const audioOnly=Buffer.from(webm);
  audioOnly[audioOnly.indexOf(Buffer.from('838101','hex'))+2]=2; // TrackType: audio.
  const segment=webm.indexOf(Buffer.from('18538067','hex'));
  const cluster=webm.lastIndexOf(Buffer.from('1f43b675','hex'));
  for(const [description,format,bytes] of [
    ['MP4 signature','mp4',mp4.subarray(0,12)],
    ['ftyp only','mp4',mp4.subarray(0,mp4.readUInt32BE(0))],
    ['image handler','mp4',image],
    ['truncated moov','mp4',mp4.subarray(0,-1)],
    ['EBML signature','webm',webm.subarray(0,4)],
    ['EBML header only','webm',webm.subarray(0,segment)],
    ['non-WebM document','webm',otherEbml],
    ['no video track','webm',audioOnly],
    ['truncated cluster','webm',webm.subarray(0,cluster+16)],
  ] as const){
    const filename=`invalid.${format}`;
    await assert.rejects(saveVideo(config,key,offline,cwd,filename,{b64_json:bytes.toString('base64')}),{code:'invalid-shape'},description);
    assert.deepEqual(await readdir(cwd),[],description);
    const fetchImpl=async()=>new Response(bytes,{headers:{'content-type':`video/${format}`}});
    await assert.rejects(saveVideo(config,key,fetchImpl,cwd,filename,{url:`/v1/media/${filename}`}),{code:'invalid-shape'},description);
    assert.deepEqual(await readdir(cwd),[],description);
  }
});

test('only gateway media and artifact GETs receive the bearer; split signatures survive streaming',async t=>{
  const cwd=await directory(t);
  const root=readConfig({OMNIROUTE_BASE_URL:origin});
  const paths=[
    [root,artifact,artifact],
    [root,origin+'/v1/fal/jobs/job-1?artifact=file_2','/v1/fal/jobs/job-1?artifact=file_2'],
    [config,artifact,'/proxy'+artifact],
    [config,origin+artifact,'/proxy'+artifact],
    [config,origin+'/proxy'+artifact,'/proxy'+artifact],
    [config,'/v1/fal/jobs/job-1?artifact=file_2','/proxy/v1/fal/jobs/job-1?artifact=file_2'],
    [config,'/proxy/v1/fal/jobs/job-1?artifact=file_2','/proxy/v1/fal/jobs/job-1?artifact=file_2'],
    [config,origin+media,media],
    [config,'/api/v1/media/clip.mp4','/proxy/api/v1/media/clip.mp4'],
    [config,origin+'/v1/media/clip.mp4','/proxy/v1/media/clip.mp4'],
    [config,'/proxy/api/v1/media/clip.mp4','/proxy/api/v1/media/clip.mp4'],
  ] as const;
  const calls:unknown[]=[];
  for(const [i,[gateway,path]] of paths.entries()){
    const filename=`result_${i}.mp4`;
    const size=await saveVideo(gateway,key,async(url,init)=>{
      calls.push([String(url),init?.method,init?.redirect,new Headers(init?.headers).get('authorization')]);
      return new Response(new ReadableStream({start(stream){
        stream.enqueue(mp4.subarray(0,5));stream.enqueue(mp4.subarray(5));stream.close();
      }}),{headers:{'content-type':'Video/MP4; codecs="vp09"'}});
    },cwd,filename,{url:path});
    assert.equal(size,mp4.length);
    assert.deepEqual(await readFile(join(cwd,filename)),mp4);
  }
  assert.deepEqual(calls,paths.map(([,,expected])=>[origin+expected,'GET','error','Bearer fixture-key']));
  await saveVideo(config,key,async()=>new Response(webm,{headers:{'content-type':'video/webm'}}),cwd,'clip.webm',{url:'/v1/media/clip.webm',format:'webm'});
  assert.deepEqual(await readFile(join(cwd,'clip.webm')),webm);
});

test('origin, path, query and credential confusion are rejected without issuing requests',async t=>{
  const cwd=await directory(t);
  let sent=false;
  const fetchImpl=async()=>{sent=true;return new Response(mp4,{headers});};
  for(const url of ['http://127.0.0.1:8889'+media,'http://user@127.0.0.1:8888'+media,'//127.0.0.1:8888'+media,
    'file:///v1/media/clip.mp4','data:video/mp4;base64,'+inline.b64_json,'/other/v1/media/clip.mp4','/v1/models','/v1/media/',
    '/v1/media/a/b','/v1/media/../models','/admin/../v1/media/clip.mp4','/v1/media/%2e%2e','/v1/media/id%2fother',
    media+'?token=private',media+'#fragment',media+'\\..','/proxy/v1/fal/jobs/id',
    'http://127.0.0.1:8889'+artifact,'//127.0.0.1:8888'+artifact,origin+'/other'+artifact,'/proxy2'+artifact,
    '/proxy/..'+artifact,'/proxy/%2e%2e'+artifact,'/proxy\\other'+artifact,'/proxy/proxy'+artifact,
    '/api/v1/fal/jobs/id%2Fother?artifact=file','/api/v1/fal/jobs/id?artifact=','/api/v1/fal/jobs/id?artifact=..',
    artifact+'#fragment',artifact+'&token=private',artifact+'%2fother','/proxy'+artifact+'&artifact=two',
    '/proxy/v1/fal/jobs/id?result=true','/proxy/v1/fal/jobs/id?artifact=one&artifact=two','/proxy/v1/fal/jobs/id?artifact=../private']){
    await assert.rejects(saveVideo(config,key,fetchImpl,cwd,'out.mp4',{url}),e=>e.code==='invalid-shape'&&!String(e).includes('private'));
  }
  for(const invalid of ['','OMNIROUTE_API_KEY','key\r\nx-test: private']){
    await assert.rejects(saveVideo(config,invalid,fetchImpl,cwd,'out.mp4',{url:media}),{code:'config'});
  }
  await assert.rejects(saveVideo(config,key,fetchImpl,cwd,'out.mp4',{url:media},AbortSignal.abort()),{code:'cancelled'});
  assert.equal(sent,false);
  assert.deepEqual(await readdir(cwd),[]);
});

test('HTTP failures, redirects, wrong MIME, wrong signature and incomplete transfers leave no artifact or raw error',async t=>{
  const cwd=await directory(t);
  for(const response of [new Response('private',{status:403}),Response.redirect('http://127.0.0.1:8889/private'),
    new Response(mp4,{status:206,headers}),new Response(mp4),new Response(mp4,{headers:{'content-type':'video/webm'}}),
    new Response(webm,{headers}),new Response(mp4.subarray(0,4),{headers}),new Response(mp4,{headers:{...headers,'content-length':'100'}}),
    new Response(new ReadableStream({start(stream){stream.enqueue(mp4);},pull(){throw new Error('private');}}),{headers})]){
    await assert.rejects(saveVideo(config,key,async()=>response,cwd,'out.mp4',{url:media}),e=>!String(e).includes('private'));
    assert.deepEqual(await readdir(cwd),[]);
  }
  await assert.rejects(saveVideo(config,key,async()=>{throw new Error('private '+key);},cwd,'out.mp4',{url:media}),e=>e.code==='network'&&!String(e).includes(key));
});

test('the 64 MiB cap applies to both advertised and actual streamed video sizes',async t=>{
  const cwd=await directory(t);
  const limit=64*1024*1024;
  for(const response of [new Response(mp4,{headers:{...headers,'content-length':String(limit+1)}}),
    new Response(new ReadableStream({start(stream){stream.enqueue(mp4);stream.enqueue(new Uint8Array(limit));stream.close();}}),{headers})]){
    await assert.rejects(saveVideo(config,key,async()=>response,cwd,'out.mp4',{url:media}),{code:'too-large'});
    assert.deepEqual(await readdir(cwd),[]);
  }
});

test('a deadline or caller abort interrupts an uncooperative fetch or stream and removes partials',{timeout:3000},async t=>{
  const cwd=await directory(t);
  t.mock.timers.enable({apis:['setTimeout']});
  const started=Promise.withResolvers<void>();
  const stalled=saveVideo(config,key,()=>{
    started.resolve();
    return Promise.withResolvers<Response>().promise;
  },cwd,'out.mp4',{url:media});
  await started.promise;
  t.mock.timers.tick(config.timeoutMs);
  await assert.rejects(stalled,{code:'timeout'});
  for(const abort of [true,false]){
    const controller=new AbortController();
    let cancelled=false;
    const reading=Promise.withResolvers<void>();
    const request=saveVideo(config,key,async()=>new Response(new ReadableStream({
      start(stream){stream.enqueue(mp4);},
      pull(){reading.resolve();},
      cancel(){cancelled=true;return Promise.withResolvers<void>().promise;},
    },{highWaterMark:0}),{headers}),cwd,'out.mp4',{url:media},controller.signal);
    await reading.promise;
    if(abort)controller.abort();
    else t.mock.timers.tick(config.timeoutMs);
    await assert.rejects(request,{code:abort?'cancelled':'timeout'});
    assert.equal(cancelled,true);
    assert.deepEqual(await readdir(cwd),[]);
  }
});
