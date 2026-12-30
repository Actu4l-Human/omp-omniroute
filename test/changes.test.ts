import test from 'node:test';
import assert from 'node:assert/strict';
import { diffCatalog } from '../src/changes.ts';
import { mapCatalog, readConfig } from '../src/catalog.ts';
import {projectModelPolicy} from '../src/model-policy.ts';
const config=readConfig({OMNIROUTE_BASE_URL:'https://router.example'});
const row=(id:string, extra={})=>({id,name:id,pricing:{input:1,output:2},...extra});
const catalog=(rows:unknown[])=>mapCatalog({data:rows},config);
test('suppresses initial and unchanged catalogs including arbitrary raw changes',()=>{
  const a=catalog([row('a')]);
  assert.equal(diffCatalog(undefined,a),undefined);
  assert.equal(diffCatalog(a,catalog([row('a',{irrelevant:123})])),undefined);
});
test('reports added removed and categorized changes by stable model ID',()=>{
  const before=catalog([row('a'),row('removed')]);
  const after=catalog([row('a',{type:'embedding',context_length:99,capabilities:{vision:true},pricing:{input:4,output:8}}),row('added')]);
  assert.deepEqual(diffCatalog(before,after),{added:[{id:'added',name:'added'}],removed:[{id:'removed',name:'removed'}],changed:[{id:'a',name:'a',categories:['rates','capabilities','limits','transport']}]});
});
test('distinguishes unknown zero placeholders from explicitly zero prices',()=>{
  const a=catalog([row('a',{pricing:{}})]);
  const b=catalog([row('a',{pricing:{input:0,output:0,cached:0,cache_creation:0}})]);
  assert.deepEqual(diffCatalog(a,b)?.changed[0]?.categories,['rates']);
});
test('tier rates, threshold, boundary and tier removal are rate changes',()=>{
  const priced=(long_context?:object)=>catalog([row('a',{pricing:{input:1,output:2,long_context}})]);
  const tier={threshold:1000,input:3};
  const before=priced(tier);
  for(const change of [{input:4},{output:5},{cached:1},{cache_creation:6},{threshold:999},{inclusive:true}]){
    assert.deepEqual(diffCatalog(before,priced({...tier,...change}))?.changed[0]?.categories,['rates']);
  }
  assert.deepEqual(diffCatalog(before,priced())?.changed[0]?.categories,['rates']);
  assert.equal(diffCatalog(before,priced({...tier,inclusive:false,output:2})),undefined);
});
test('cache price changes distinguish identical effective rates from newly confirmed flat prices',()=>{
  const priced=(flat:object,tier:object)=>catalog([row('a',{pricing:{
    input:2,output:8,...flat,long_context:{threshold:200000,input:4,...tier},
  }})]);
  const inferred=priced({},{});
  assert.equal(diffCatalog(inferred,priced({},{cached:4,cache_creation:4})),undefined);
  assert.deepEqual(diffCatalog(inferred,priced({},{cached:0}))?.changed[0]?.categories,['rates']);
  assert.deepEqual(diffCatalog(inferred,priced({cached:2,cache_creation:2},{cached:4,cache_creation:4}))?.changed[0]?.categories,['rates']);
});
test('credit metering is distinct from unknown pricing but ignores changes to unusable token rates',()=>{
  const unknown=catalog([row('a',{pricing:{}})]);
  const credit=catalog([row('a',{owned_by:'kr',pricing:{}})]);
  assert.deepEqual(diffCatalog(unknown,credit)?.changed[0]?.categories,['rates']);
  const before=catalog([row('a',{owned_by:'kiro'})]);
  const after=catalog([row('a',{owned_by:'kiro',pricing:{input:4,output:8,long_context:{threshold:10,input:6}}})]);
  assert.equal(diffCatalog(before,after),undefined);
});
test('a structured-output declaration can disappear or be explicitly disabled without changing tool support',()=>{
  const variants=[true,false,undefined,'yes'].map(structured_output=>catalog([row('m',{capabilities:{structured_output,tool_calling:true}})]));
  assert.deepEqual(diffCatalog(variants[0],variants[1])?.changed[0]?.categories,['capabilities']);
  assert.deepEqual(diffCatalog(variants[1],variants[2])?.changed[0]?.categories,['capabilities']);
  assert.equal(diffCatalog(variants[2],variants[3]),undefined);
});
test('changing an always-on thinking policy is a capability change even when tiers do not change',()=>{
  const variants=[false,true].map(always_reasons=>catalog([row('m',{capabilities:{always_reasons,effort_tiers:['medium']}})]));
  assert.deepEqual(diffCatalog(variants[0],variants[1])?.changed[0]?.categories,['capabilities']);
});
test('ignores ordering of semantic sets and reports meaningful capability changes',()=>{
  const a=catalog([row('a',{capabilities:{reasoning:true,effort_tiers:['low','high']}})]);
  const b=structuredClone(a);
  const {thinking}=b.models[0];
  assert.ok(thinking);
  thinking.efforts=[...thinking.efforts].reverse();
  assert.equal(diffCatalog(a,b),undefined);
  b.metadata.get('a')!.tools=false;
  assert.deepEqual(diffCatalog(a,b)?.changed[0]?.categories,['capabilities']);
});
test('a none effort tier appearing or disappearing is a capability change',()=>{
  const caps=(tiers:string[])=>({capabilities:{reasoning:true,effort_tiers:tiers}});
  const diff=diffCatalog(catalog([row('a',caps(['low','high']))]),catalog([row('a',caps(['none','low','high']))]));
  assert.deepEqual(diff?.changed[0]?.categories,['capabilities']);
});
test('changes to independent token ceilings are visible even when OMP limits stay clamped',()=>{
  const limits={context_length:64000,max_input_tokens:8000,max_output_tokens:16000};
  const before=catalog([row('a',limits)]);
  for(const change of [{context_length:128000},{max_output_tokens:32000},{max_input_tokens:6000}]) {
    const after=catalog([row('a',{...limits,...change})]);
    assert.deepEqual(diffCatalog(before,after)?.changed[0]?.categories,['limits']);
  }
  const totalBound=(max_input_tokens:number)=>catalog([row('a',{context_length:4096,max_input_tokens})]);
  assert.deepEqual(diffCatalog(totalBound(8192),totalBound(16384))?.changed[0]?.categories,['limits']);
});
test('gateway tier changes include linked aliases, but local maximum preferences do not change discovery',()=>{
  const source=row('cx/example',{owned_by:'codex',root:'example',context_window:8000,context_length:64000,max_input_tokens:64000});
  const child=row('codex/example',{owned_by:'codex',root:'example',parent:source.id,context_length:64000,max_input_tokens:64000});
  const snapshot=(maximum:number,local?:number)=>mapCatalog({data:[{...source,max_context_window:maximum},child]},config,
    local?{[source.id]:{max_context_window:local}}:{},{fresh:true,trustedOverrides:true});
  const a=snapshot(64000),b=snapshot(64000,16000);
  assert.equal(diffCatalog(a,b),undefined);
  assert.deepEqual(diffCatalog(b,snapshot(32000,16000))?.changed.map(({id,categories})=>[id,categories]),[
    [source.id,['limits']],[child.id,['limits']],
  ]);
});
test('a local standard override cannot conceal a reduced gateway total from tier change reports',()=>{
  const snapshot=(total:number)=>mapCatalog({data:[row('tiered',{context_window:272000,max_context_window:872000,
    context_length:total,max_input_tokens:872000})]},config,{tiered:{context_length:272000}});
  const before=snapshot(872000),after=snapshot(500000);
  assert.equal(after.models[0].maxContextWindow,500000);
  assert.deepEqual(diffCatalog(before,after)?.changed,[{id:'tiered',name:'tiered',categories:['limits']}]);
});
test('[R28] only effective image-count budget changes appear as limits',()=>{
  const data=[row('vision',{capabilities:{vision:true}}),row('text')];
  const before=mapCatalog({data},{...config,imageCountBudget:20});
  const overridden=mapCatalog({data},{...config,imageCountBudget:20},{vision:{image_count_budget:8}});
  assert.deepEqual(diffCatalog(before,overridden)?.changed.map(({id,categories})=>[id,categories]),[['vision',['limits']]]);
  assert.deepEqual(diffCatalog(before,catalog(data))?.changed.map(({id,categories})=>[id,categories]),[['vision',['limits']]]);
  assert.equal(diffCatalog(overridden,mapCatalog({data},{...config,imageCountBudget:8})),undefined);
});
test('a speech-format restriction is a capability change independent of order',()=>{
  const speech=(speech_formats:string[])=>catalog([row('a',{type:'audio',subtype:'speech',speech_formats})]);
  const before=speech(['pcm','wav']);
  assert.equal(diffCatalog(before,speech(['wav','pcm'])),undefined);
  assert.deepEqual(diffCatalog(before,speech(['wav']))?.changed[0]?.categories,['capabilities']);
});
test('[R28] audio twin additions, removals and changes identify the kind and selector even with identical names',()=>{
  const id='vendor/duplex';
  for(const [voice,transcript] of [['Duplex','Duplex'],['Voice','Transcript']]){
    const speech=row(id,{name:voice,type:'audio',subtype:'speech',speech_formats:['wav']});
    const transcription=row(id,{name:transcript,type:'audio',subtype:'transcription',pricing:{input:3,output:4,cached:0}});
    const tts={id,name:voice,kind:'tts',selector:'omniroute-speech/vendor/duplex'};
    const stt={id,name:transcript,kind:'stt',selector:'omniroute/vendor/duplex'};
    const both=catalog([speech,transcription]);
    assert.equal(diffCatalog(both,catalog([transcription,speech])),undefined);
    assert.deepEqual(diffCatalog(catalog([transcription]),both),{added:[tts],removed:[],changed:[]});
    assert.deepEqual(diffCatalog(both,catalog([speech])),{added:[],removed:[stt],changed:[]});
    assert.deepEqual(diffCatalog(both,catalog([transcription])),{added:[],removed:[tts],changed:[]});
    const next=catalog([transcription,{...speech,speech_formats:['pcm']}]);
    assert.deepEqual(diffCatalog(both,next),{added:[],removed:[],changed:[{...tts,categories:['capabilities']}]});
    const solo=catalog([{...speech,speech_formats:['pcm']}]);
    assert.deepEqual(diffCatalog(both,solo),{added:[],removed:[stt],changed:[{...tts,selector:'omniroute/vendor/duplex',categories:['capabilities']}]});
    assert.deepEqual(diffCatalog(solo,both),{added:[stt],removed:[],changed:[{...tts,categories:['capabilities']}]});
    const repriced=catalog([speech,{...transcription,pricing:{input:5,output:4,cached:0}}]);
    assert.deepEqual(diffCatalog(both,repriced),{added:[],removed:[],changed:[{...stt,categories:['rates']}]});
  }
});
test('local transport controls do not read as catalog changes',()=>{
  const rows=[row('a')];
  assert.equal(diffCatalog(mapCatalog({data:rows},config),mapCatalog({data:rows},{...config,inspectRequests:false})),undefined);
});
test('reports a switch to Responses without reporting wrapper-only configuration changes',()=>{
  const before=mapCatalog({data:[row('a')]},config);
  const after=mapCatalog({data:[row('a',{api_format:'responses'})]},config);
  assert.deepEqual(diffCatalog(before,after)?.changed,[{id:'a',name:'a',categories:['transport']}]);
});
const videoId='relay/one';
const videoEvidence={trustedOverrides:true,fresh:true};
const videoRow={...row(videoId),owned_by:'relay',custom:true,api_format:'responses',supported_endpoints:['responses'],
  context_length:8000,input_modalities:['text','image','audio']};
const attestation={api:'openai-responses' as const,verified_audio_input:true,verified_video_read:true};
const video=(video_read:boolean,fields=attestation,evidence=videoEvidence,lastGood=false)=>mapCatalog({data:[{
  ...videoRow,capabilities:{tool_calling:true,video_read},
}],lastGood},{...config,multimodal:true},{[videoId]:fields},lastGood?{...evidence,fresh:false}:evidence);

test('verified video-read appearance and loss are capability changes independent of audio input',()=>{
  const enabled=video(true),disabled=video(false);
  assert.deepEqual(enabled.models[0].input,disabled.models[0].input);
  assert.equal(enabled.models[0].compat?.supportsVideoRead,true);
  assert.notEqual(disabled.models[0].compat?.supportsVideoRead,true);
  for(const [before,after] of [[disabled,enabled],[enabled,disabled]]){
    assert.deepEqual(diffCatalog(before,after)?.changed,[{id:videoId,name:videoId,categories:['capabilities']}]);
  }
});

test('local video attestation and expanded context preference are not gateway changes',()=>{
  assert.equal(diffCatalog(video(true),video(true,{...attestation,verified_video_read:false})),undefined);
  assert.equal(diffCatalog(video(true),video(true,{...attestation,verified_audio_input:false})),undefined);
  const preferred=video(true);
  projectModelPolicy(preferred,[{id:videoId,field:'maxContextWindow',value:16000}]);
  assert.equal(preferred.models[0].maxContextWindow,16000);
  assert.equal(diffCatalog(video(true),preferred),undefined);
  for(const evidence of [{...videoEvidence,trustedOverrides:false},{...videoEvidence,fresh:false}]){
    assert.equal(diffCatalog(video(false,attestation,evidence),video(true,attestation,evidence)),undefined);
  }
  assert.equal(diffCatalog(video(false,attestation,videoEvidence,true),video(true,attestation,videoEvidence,true)),undefined);
});

test('a vision-only gateway overlay retains discovered Responses unless an explicit wire or API selection differs',()=>{
  const base=row('relay/vision',{owned_by:'relay',api_format:'responses',supported_endpoints:['chat','responses'],
    context_length:16000,max_output_tokens:2048,capabilities:{tool_calling:true,vision:false},input_modalities:['text']});
  const overlays={custom:true,capabilities:{tool_calling:true,vision:true},input_modalities:['text','image']};
  const map=(entry:object,api?:'openai-completions')=>mapCatalog({data:[entry]},config,api?{[base.id]:{api}}:{});
  const before=map(base),after=map({...base,...overlays});
  assert.equal(after.models[0].api,'openai-responses');
  assert.deepEqual(after.models[0].input,['text','image']);
  assert.deepEqual(diffCatalog(before,after)?.changed,[{id:base.id,name:base.id,categories:['capabilities']}]);
  const legacy=map({...base,...overlays,api_format:'chat',supported_endpoints:['chat']});
  assert.deepEqual(diffCatalog(before,legacy)?.changed,[{id:base.id,name:base.id,categories:['capabilities','transport']}]);
  const disabled=map({...base,custom:true});
  assert.deepEqual(disabled.models[0].input,['text']);
  assert.equal(disabled.models[0].api,'openai-responses');
  assert.equal(diffCatalog(before,disabled),undefined);
  assert.equal(map({...base,...overlays},'openai-completions').models[0].api,'openai-completions');
});

test('verified Chat Completions video input tracks gateway modality changes without treating local attestation toggles as diffs',()=>{
  const chatVideoId='gemini/gemini-3.5-flash';
  const make=(hasVideo:boolean,verified=true,evidence=videoEvidence)=>mapCatalog({data:[row(chatVideoId,{
    owned_by:'gemini',root:'gemini-3.5-flash',capabilities:{tool_calling:true,vision:true},
    input_modalities:hasVideo?['text','image','video']:['text','image'],
  })]},{...config,multimodal:true},{[chatVideoId]:{verified_video_input:verified}},evidence);
  const withVideo=make(true),withoutVideo=make(false);
  assert.deepEqual(withVideo.models[0].input,['text','image','video']);
  assert.deepEqual(withoutVideo.models[0].input,['text','image']);
  assert.deepEqual(diffCatalog(withoutVideo,withVideo)?.changed,[{id:chatVideoId,name:chatVideoId,categories:['capabilities']}]);
  assert.deepEqual(diffCatalog(withVideo,withoutVideo)?.changed,[{id:chatVideoId,name:chatVideoId,categories:['capabilities']}]);
  // Local attestation toggle alone is not a gateway diff.
  assert.equal(diffCatalog(withVideo,make(true,false)),undefined);
});
