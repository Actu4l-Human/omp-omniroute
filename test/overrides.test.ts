import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadOverrides, applyOverridesToRow, auditOverrides } from '../src/overrides.ts';
async function withFile(contents:string, run:(path:string)=>Promise<void>) {
  const dir=await mkdtemp(join(tmpdir(),'omp-overrides-'));
  try { const path=join(dir,'overrides.json'); await writeFile(path,contents); await run(path); }
  finally {await rm(dir,{recursive:true,force:true});}
}
test('absent override path is empty; explicit missing file fails',async()=>{
  assert.deepEqual(Object.keys(await loadOverrides()),[]);
  await assert.rejects(loadOverrides('/nonexistent/overrides.json'));
});
test('merges exact existing rows only, preserves originals and false/zero values',async()=>{
  await withFile(JSON.stringify({'vendor/a':{name:'Local',type:'embedding',context_length:100,capabilities:{reasoning:false},pricing:{input:0},pricingStatus:'estimated'},'new':{name:'No insertion'}}),async path=>{
    const overrides=await loadOverrides(path);
    const row={id:'vendor/a',name:'Original',capabilities:{reasoning:true,tool_calling:true},pricing:{input:3,output:5}};
    const before=structuredClone(row);
    const result=applyOverridesToRow(row,overrides);
    assert.equal(result.effective.id,'vendor/a'); assert.equal(result.effective.name,'Local');
    assert.deepEqual(result.effective.capabilities,{reasoning:false,tool_calling:true});
    assert.deepEqual(result.effective.pricing,{input:0,output:5});
    assert.deepEqual(result.applied,overrides['vendor/a']); assert.deepEqual(row,before);
  });
});
test('rejects invalid fields, identifiers, nested values and prototype pollution',async()=>{
  const invalid=[{'x':{endpoint:'https://evil'}},{'x':{id:'other'}},{'x':{api:'arbitrary'}},{'x':{type:'audio'}},{'x':{context_length:0}},{'x':{max_output_tokens:1.1}},{'x':{image_count_budget:0}},{'x':{image_count_budget:2001}},{'x':{image_count_budget:1.5}},{'x':{pricing:{input:-1}}},{'x':{pricing:{input:'1'}}},{'x':{pricing:{input:Infinity}}},{'x':{capabilities:{vision:'yes'}}},{'x':{capabilities:{effort_tiers:['extreme']}}},{'x':{input_modalities:['binary']}},{'x':{pricingStatus:'free'}},{'x':{capabilities:{headers:{}}}},{'':{}},{'x':{name:'a\u009bb'}},{'a\u009bb':{}},[]];
  for(const value of invalid) await withFile(JSON.stringify(value),async path=>{await assert.rejects(loadOverrides(path),/override/i);});
  for(const contents of ['{"__proto__":{}}','{"x":{"capabilities":{"constructor":true}}}','{"x":{"pricing":{"__proto__":0}}}'])
    await withFile(contents,async path=>{await assert.rejects(loadOverrides(path),/override/i);});
});
test('invisible selectors and display overrides cannot disguise a model',async()=>{
  for(const row of [{'  ':{}},{'a\u2066b':{}},{x:{name:'name\u202Eid'}},{x:{name:'line\u2028separator'}}]){
    await withFile(JSON.stringify(row),async path=>assert.rejects(loadOverrides(path),/override/i));
  }
});
test('accepts none effort tiers and a bounded image budget',async()=>{
  await withFile('{"x":{"capabilities":{"effort_tiers":["none","low"]},"image_count_budget":90}}',async path=>{
    assert.deepEqual(await loadOverrides(path),{x:{capabilities:{effort_tiers:['none','low']},image_count_budget:90}});
  });
});
test('rejects a FIFO without waiting for a writer or exposing its path',{skip:process.platform==='win32'},async()=>{
  const dir=await mkdtemp(join(tmpdir(),'omp-overrides-'));
  try {
    const path=join(dir,'private-pipe.json');
    const options={cwd:dir,env:{HOME:dir,PATH:'/usr/bin:/bin'},timeout:3000,killSignal:'SIGKILL',encoding:'utf8'} as const;
    execFileSync('mkfifo',[path],options);
    // A blocking open can strand a filesystem worker even after a promise timeout.
    const loader=new URL('../src/overrides.ts',import.meta.url);
    const message=execFileSync(process.execPath,['--input-type=module','-e',`
      import { loadOverrides } from ${JSON.stringify(loader.href)};
      await loadOverrides(process.argv[1]).catch(error=>process.stdout.write(error.message));
    `,path],options);
    assert.match(message,/OMNIROUTE_OVERRIDES_FILE/);
    assert.match(message,/regular\b.*\bfile/i);
    assert.ok(!message.includes(dir)&&!message.includes('private-pipe.json'));
  } finally {await rm(dir,{recursive:true,force:true});}
});
test('rejects oversized files and malformed JSON',async()=>{
  for(const contents of ['{broken',' '.repeat(262145)]) await withFile(contents,async path=>{await assert.rejects(loadOverrides(path),/override/i);});
});
test('a UTF-8 byte order mark does not make overrides invalid JSON',async()=>{
  await withFile('\uFEFF{"x":{"context_length":100}}',async path=>{assert.deepEqual(await loadOverrides(path),{x:{context_length:100}});});
});
test('supported native API override sets matching type and rejects contradictions',async()=>{
  await withFile('{"x":{"api":"openai-images"}}',async path=>{const result=applyOverridesToRow({id:'x'},await loadOverrides(path)); assert.equal(result.effective.type,'image');});
  await withFile('{"x":{"api":"openai-images","type":"embedding"}}',async path=>{await assert.rejects(loadOverrides(path),/override/i);});
});
test('specialty APIs classify untyped combos and replace contradictory gateway subtypes',async()=>{
  await withFile(JSON.stringify({
    read:{api:'openai-speech',speech_formats:['wav','pcm']},
    listen:{api:'openai-transcriptions'},
    sort:{api:'openrouter-rerank'},
  }),async path=>{
    const overrides=await loadOverrides(path);
    const combo={id:'read',owned_by:'combo'};
    assert.deepEqual(applyOverridesToRow(combo,overrides).effective,{
      ...combo,api:'openai-speech',type:'audio',subtype:'speech',speech_formats:['wav','pcm'],
    });
    assert.deepEqual(applyOverridesToRow({id:'listen'},overrides).effective,{
      id:'listen',api:'openai-transcriptions',type:'audio',subtype:'transcription',
    });
    assert.deepEqual(applyOverridesToRow({id:'sort'},overrides).effective,{
      id:'sort',api:'openrouter-rerank',type:'rerank',
    });
    const original={id:'read',type:'audio',subtype:'transcription'};
    assert.equal(applyOverridesToRow(original,overrides).effective.subtype,'speech');
    assert.equal(original.subtype,'transcription');
    assert.deepEqual(applyOverridesToRow({...original,id:'sort'},overrides).effective,{
      id:'sort',api:'openrouter-rerank',type:'rerank',
    });
  });
});
test('explicit audio subtypes, compatible API pairs and legacy chat aliases are accepted',async()=>{
  await withFile(JSON.stringify({
    read:{type:'audio',subtype:'speech'},
    listen:{type:'audio',subtype:'transcription'},
    sort:{type:'rerank'},
    paired:{type:'audio',api:'openai-speech'},
    matched:{subtype:'transcription',api:'openai-transcriptions'},
    text:{type:'text',api:'openai-responses'},
    complete:{type:'completion',api:'openai-completions'},
  }),async path=>{
    const overrides=await loadOverrides(path);
    const classify=(id:string)=>{
      const {type,subtype}=applyOverridesToRow({id},overrides).effective;
      return [type,subtype];
    };
    assert.deepEqual(classify('read'),['audio','speech']);
    assert.deepEqual(classify('listen'),['audio','transcription']);
    assert.deepEqual(classify('sort'),['rerank',undefined]);
    assert.deepEqual(classify('paired'),['audio','speech']);
    assert.deepEqual(classify('matched'),['audio','transcription']);
    assert.deepEqual(classify('text'),['chat',undefined]);
    assert.deepEqual(classify('complete'),['chat',undefined]);
  });
});
test('input ceilings and speech formats replace only the exact row metadata',async()=>{
  await withFile(JSON.stringify({
    chat:{max_input_tokens:1},large:{max_input_tokens:Number.MAX_SAFE_INTEGER},
    voice:{speech_formats:['flac','mp3','opus','wav','aac','pcm']},
  }),async path=>{
    const overrides=await loadOverrides(path);
    assert.deepEqual(applyOverridesToRow({id:'chat',context_length:512,max_input_tokens:400},overrides).effective,
      {id:'chat',context_length:512,max_input_tokens:1});
    assert.equal(applyOverridesToRow({id:'large'},overrides).effective.max_input_tokens,Number.MAX_SAFE_INTEGER);
    const voice={id:'voice',type:'audio',subtype:'speech',speech_formats:['wav']};
    assert.deepEqual(applyOverridesToRow(voice,overrides).effective.speech_formats,['flac','mp3','opus','wav','aac','pcm']);
    assert.deepEqual(voice.speech_formats,['wav']);
    assert.deepEqual(applyOverridesToRow({id:'Voice'},overrides).effective,{id:'Voice'});
  });
});
test('rejects invalid input ceilings, codec lists and incompatible specialty declarations',async()=>{
  const invalid=[
    ...[0,-1,1.5,Number.MAX_SAFE_INTEGER+1,'100',null].map(max_input_tokens=>({max_input_tokens})),
    ...[[],['wav','wav'],['mp3','ogg'],['MP3'],['mp3',1],'wav',null].map(speech_formats=>({speech_formats})),
    {subtype:'speech'},{type:'audio',subtype:'music'},{type:'audio',speech_formats:['wav']},
    {type:'chat',subtype:'transcription'},{api:'openrouter-rerank',subtype:'speech'},
    {api:'openai-speech',subtype:'transcription'},{api:'openai-transcriptions',type:'audio',subtype:'speech'},
    {api:'openai-speech',type:'rerank'},{api:'openrouter-rerank',type:'audio',subtype:'speech'},
    {api:'openai-completions',type:'audio'},{api:'openai-transcriptions',speech_formats:['mp3']},
    {type:'audio',subtype:'transcription',speech_formats:['pcm']},{type:'rerank',speech_formats:['mp3']},
  ];
  for(const value of invalid) await withFile(JSON.stringify({x:value}),async path=>{
    await assert.rejects(loadOverrides(path),/unsupported field or value/i);
  });
});
test('specialty overrides cannot smuggle destinations or credentials through either loader path',async()=>{
  for(const field of ['apiKey','api_key','authorization','headers','baseUrl','endpoint','supported_endpoints','unknown']){
    const override={api:'openai-speech' as const,[field]:'private-value'};
    await withFile(JSON.stringify({x:override}),async path=>{
      await assert.rejects(loadOverrides(path),/unsupported field or value/i);
    });
    assert.throws(()=>applyOverridesToRow({id:'x'},{x:override}),/unsupported field or value/i);
  }
});
test('audits exact unique override keys and only suggests existing stripped provider IDs',()=>{
  const overrides={'vendor/a':{},'omniroute/vendor/a':{},'omniroute/vendor/b':{},'omniroute/missing':{},'Vendor/a':{}};
  const before=structuredClone(overrides);
  assert.deepEqual(auditOverrides(overrides,['vendor/a','vendor/a','vendor/b','omniroute/vendor/b']),{
    matched:2,unmatched:[{id:'omniroute/vendor/a',suggestedId:'vendor/a'},{id:'omniroute/missing'},{id:'Vendor/a'}],
  });
  assert.deepEqual(overrides,before);
  assert.deepEqual(auditOverrides({},['vendor/a']),{matched:0,unmatched:[]});
});
test('override keys for retired or stacked selectors never apply to their replacement rows',async()=>{
  const old={'cc/cc/claude-opus-4-8':{name:'Local ghost',capabilities:{reasoning:false}},
   'gh/mai-code-1.1-flash':{max_output_tokens:123},'tasw/hunyuan':{name:'Retired route'}};
  await withFile(JSON.stringify(old),async path=>{
    const overrides=await loadOverrides(path);
    const claude={id:'cc/claude-opus-4-8',owned_by:'claude',custom:true,name:'Gateway overlay',capabilities:{reasoning:true}};
    const copilot={id:'gh/mai-code-2-flash',owned_by:'github',max_output_tokens:128000};
    assert.deepEqual(applyOverridesToRow(claude,overrides),{effective:claude});
    assert.deepEqual(applyOverridesToRow(copilot,overrides),{effective:copilot});
    assert.equal(applyOverridesToRow({...claude,id:'cc/cc/claude-opus-4-8'},overrides).effective.name,'Local ghost');
  });
});
test('loader errors identify the setting and remedy without exposing paths or invalid contents',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'private-overrides-'));
  try {
    const path=join(dir,'private-file.json');
    for(const [contents,expected] of [[undefined,/not found/i],['{"private-model":',/valid JSON/i],['{"private-model":{"private-field":"private-value"}}',/unsupported field or value/i],[' '.repeat(262145),/256 KiB/]] as const){
      if(contents!==undefined)await writeFile(path,contents);
      await assert.rejects(loadOverrides(path),(error:Error)=>{
        assert.match(error.message,/OMNIROUTE_OVERRIDES_FILE/);assert.match(error.message,expected);
        for(const privateText of [dir,path,'private-model','private-field','private-value'])assert.ok(!error.message.includes(privateText));
        return true;
      });
    }
    await assert.rejects(loadOverrides(dir),(error:Error)=>{
      assert.match(error.message,/OMNIROUTE_OVERRIDES_FILE/);assert.ok(!error.message.includes(dir));return true;
    });
  } finally {await rm(dir,{recursive:true,force:true});}
});

test('validates snapcompact_shape, premium_multiplier, compat flags, prefer_websockets, side_turn_cache and omit_max_output_tokens strictly',async()=>{
  const valid={
    'cc/claude-sonnet-5-6':{snapcompact_shape:{variant:'8x8u-bw',frameSize:768},server_compaction:true,signing_endpoint:true,side_turn_cache:'turn-end' as const},
    'gh/gpt-6-luna':{premium_multiplier:0.33,encrypted_reasoning_trace:false,omit_max_output_tokens:true},
    'cx/gpt-6.2-sol':{prefer_websockets:true,snapcompact_shape:{variant:'11on16-sent-dim',frame_size:512},side_turn_cache:'always' as const,omit_max_output_tokens:false},
    'combo/work':{side_turn_cache:'never' as const},
  };
  await withFile(JSON.stringify(valid),async path=>{
    assert.deepEqual(await loadOverrides(path),valid);
  });
  const invalid=[
    {'cc/claude-sonnet-5-6':{snapcompact_shape:{variant:'bad-variant'}}},
    {'cc/claude-sonnet-5-6':{snapcompact_shape:{variant:'8x8u-bw',frameSize:0}}},
    {'cc/claude-sonnet-5-6':{snapcompact_shape:{variant:'8x8u-bw',frameSize:768,frame_size:768}}},
    {'cc/claude-sonnet-5-6':{snapcompact_shape:{variant:'8x8u-bw',extra:true}}},
    {'gh/gpt-6-luna':{premium_multiplier:0}},
    {'gh/gpt-6-luna':{premium_multiplier:-1}},
    {'gh/gpt-6-luna':{premium_multiplier:1001}},
    {'gh/gpt-6-luna':{premium_multiplier:'1'}},
    {'cc/claude-sonnet-5-6':{api:'openai-completions',server_compaction:true}},
    {'cc/claude-sonnet-5-6':{api:'openai-responses',signing_endpoint:true}},
    {'cx/gpt-6.2-sol':{api:'openai-completions',prefer_websockets:true}},
    {'cc/claude-sonnet-5-6':{api:'anthropic-messages',encrypted_reasoning_trace:true}},
    {'vendor/embed':{type:'embedding',premium_multiplier:1}},
    {'cc/claude-sonnet-5-6':{side_turn_cache:'sometimes'}},
    {'cc/claude-sonnet-5-6':{side_turn_cache:false}},
    {'cc/claude-sonnet-5-6':{omit_max_output_tokens:'true'}},
    {'cc/claude-sonnet-5-6':{omit_max_output_tokens:1}},
    {'vendor/embed':{type:'embedding',side_turn_cache:'never'}},
    {'vendor/embed':{type:'embedding',omit_max_output_tokens:true}},
    {'omniroute/vendor/chat':{side_turn_cache:'never'}},
    {'omniroute/vendor/chat':{omit_max_output_tokens:true}},
  ];
  for(const value of invalid) await withFile(JSON.stringify(value),async path=>{
    await assert.rejects(loadOverrides(path),/override/i);
  });
  // Relative path rejects trusted side_turn_cache, omit_max_output_tokens, and verified_video_input overrides.
  const dir=await mkdtemp(join(tmpdir(),'omp-overrides-rel-'));
  const prev=process.cwd();
  try {
    process.chdir(dir);
    for(const payload of [
      {'combo/work':{side_turn_cache:'never'}},
      {'vendor/proxy':{omit_max_output_tokens:true}},
      {'gemini/gemini-3.5-flash':{verified_video_input:true}},
    ]){
      await writeFile(join(dir,'rel.json'),JSON.stringify(payload));
      await assert.rejects(loadOverrides('rel.json'),/absolute trusted/i);
    }
  } finally {
    process.chdir(prev);
    await rm(dir,{recursive:true,force:true});
  }
});

test('validates verified_video_input on chat completions overrides and refuses relative paths in untrusted projects',async()=>{
  const valid={
    'gemini/gemini-3.5-flash':{verified_video_input:true},
    'zai/glm-5.3-flash':{api:'openai-completions' as const,verified_video_input:false},
  };
  await withFile(JSON.stringify(valid),async path=>{
    assert.deepEqual(await loadOverrides(path),valid);
  });
  for(const invalid of [
    {'gemini/gemini-3.5-flash':{verified_video_input:'true'}},
    {'cx/gpt-6.2-sol':{api:'openai-responses',verified_video_input:true}},
    {'cc/claude-sonnet-5-6':{api:'anthropic-messages',verified_video_input:true}},
    {'vendor/embed':{type:'embedding',verified_video_input:true}},
    {'omniroute/gemini/gemini-3.5-flash':{verified_video_input:true}},
  ]){
    await withFile(JSON.stringify(invalid),async path=>{
      await assert.rejects(loadOverrides(path),/override/i);
    });
  }

  const dir=await mkdtemp(join(tmpdir(),'omp-untrusted-overrides-'));
  const prevCwd=process.cwd();
  const prevUntrusted=process.env.OMP_UNTRUSTED_PROJECT;
  try {
    process.chdir(dir);
    const untrustedPayload={'vendor/chat':{pricingStatus:'unknown' as const}};
    const absPath=join(dir,'abs.json');
    await writeFile(join(dir,'rel.json'),JSON.stringify(untrustedPayload));
    await writeFile(absPath,JSON.stringify(untrustedPayload));
    process.env.OMP_UNTRUSTED_PROJECT='1';
    await assert.rejects(loadOverrides('rel.json'),(error:Error)=>{
      assert.match(error.message,/untrusted|absolute/i);
      assert.ok(!error.message.includes(dir));
      assert.ok(!error.message.includes('rel.json'));
      return true;
    });
    assert.deepEqual(await loadOverrides(absPath),untrustedPayload);
  } finally {
    if(prevUntrusted===undefined)delete process.env.OMP_UNTRUSTED_PROJECT;
    else process.env.OMP_UNTRUSTED_PROJECT=prevUntrusted;
    process.chdir(prevCwd);
    await rm(dir,{recursive:true,force:true});
  }
});
