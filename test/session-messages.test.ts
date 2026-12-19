import test from 'node:test';
import assert from 'node:assert/strict';
import {envKey,key,transcriptFixture as fixture} from './fixture-transcript.ts';
import {parseMessageArgs} from '../src/session-query.ts';
import {mapTranscript} from '../src/sessions.ts';

const usage='Usage: /omniroute usage sessions messages <session-id|current> [--limit 1-100] [--cursor n] [--order asc|desc]';
const refusal='Session transcripts are shown only in the interactive OMP terminal. No request sent.';
const invalid=['','current extra','current --limit 0','current --limit 101','current --limit 1.5',
  'current --cursor 0','current --cursor -1','current --cursor x','current --cursor 9007199254740992',
  'current --order up','current --limit 2 --limit=3','current --limit','current --limit=',
  '..','.','a/b','as_\u001babc','\tas_abc','as_abc'+' '.repeat(512)];

test('stored tool details cannot turn into transcript labels',()=>{
  const payload={sessionId:'as_abc',capturing:true,nextCursor:null,messages:[{
    id:1,sessionId:'as_abc',user:'Question',assistant:'Reply',success:true,truncated:false,
    tools:['read',{id:'call_private',type:'function',function:{name:'private-param-tool',
      arguments:JSON.stringify({nested:{text:'private argument'}})}},
    `/tmp/private-file`, 'x'.repeat(80),...Array.from({length:16},(_,i)=>`tool_${i}`),'past-limit'],
  }]};
  const page=mapTranscript(payload,'as_abc',{},[key,envKey]);
  assert.deepEqual(page.turns.map(turn=>turn.tools),[['read','x'.repeat(60),...Array.from({length:16},(_,i)=>`tool_${i}`)]]);
  assert.doesNotMatch(JSON.stringify(page),/call_private|private-param-tool|private argument|private-file|past-limit/);
});

test('transcript arguments accept bounded limits, safe cursors and both option separators',()=>{
  assert.deepEqual(parseMessageArgs('current'),{target:'current',query:{}});
  assert.deepEqual(parseMessageArgs('as_abc --limit 100 --cursor 9 --order desc'),{target:'as_abc',query:{limit:100,cursor:9,order:'desc'}});
  assert.deepEqual(parseMessageArgs('current --limit=5 --order=asc'),{target:'current',query:{limit:5,order:'asc'}});
  for(const args of invalid)assert.throws(()=>parseMessageArgs(args),{message:usage},JSON.stringify(args));
});

test('invalid transcript commands warn without resolving auth or making the old metadata request',async()=>{
  const f=fixture();
  for(const args of invalid){
    await f.run(args);
    assert.deepEqual(f.notices.splice(0),[{data:usage,type:'warning'}],JSON.stringify(args));
  }
  assert.deepEqual(f.lookups,[]);
  assert.deepEqual(f.confirmations,[]);
  assert.deepEqual(f.requests,[]);
});

test('transcripts refuse nonterminal, subagent and unsupported UI before resolving auth',async()=>{
  const f=fixture();
  const variants:object[]=[{mode:'print'},{mode:'rpc'},{mode:'json'},{hasUI:false},{agent:{kind:'sub'}},
    {ui:{confirm:f.ctx.ui.confirm}},{ui:{custom:f.ctx.ui.custom}}];
  if(!process.versions.bun)variants.push({});
  for(const variant of variants){
    await f.run('as_abc',variant);
    assert.deepEqual(f.notices.splice(0),[{data:refusal,type:'warning'}]);
  }
  assert.deepEqual(f.lookups,[]);
  assert.deepEqual(f.confirmations,[]);
  assert.deepEqual(f.requests,[]);
});

test('transcript completion stays in the sessions leaf and offers only relevant values',()=>{
  const f=fixture();
  for(const [prefix,expected] of [
    ['m','messages'],['messages cur','messages current'],
    ['messages current --o','messages current --order'],['messages current --order a','messages current --order asc'],
    ['messages as_abc --limit=5 --o','messages as_abc --limit=5 --order'],
  ])assert.deepEqual(f.complete('usage sessions '+prefix),['usage sessions '+expected]);
  assert.deepEqual(f.complete('usage sessions messages current --limit 5 --'),[
    'usage sessions messages current --limit 5 --cursor','usage sessions messages current --limit 5 --order',
  ]);
  assert.deepEqual(f.lookups,[]);
  assert.deepEqual(f.requests,[]);
});
