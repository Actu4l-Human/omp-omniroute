import assert from 'node:assert/strict';
import test from 'node:test';
import {modelMigration,retiredSelectorReason,uniqueCatalogRows,type MigrationReason} from '../src/selector-migrations.ts';

test('classifies retired OmniRoute providers and aliases',()=>{
  const cases:[string,MigrationReason][]=[
    ['cw/claude-opus-5','retired-claude-web'],
    ['claude-web/claude-opus-5','retired-claude-web'],
    ['gh/mai-code-1.1-flash','retired-copilot-mai-code-1.1-flash'],
    ['github/mai-code-1.1-flash','retired-copilot-mai-code-1.1-flash'],
    ['tasw/hunyuan','retired-tencent-aistudio-web'],
    ['tencent-aistudio-web/hunyuan','retired-tencent-aistudio-web'],
    ['tcw/model-a','retired-tinycms-web'],
    ['tinycms-web/model-a','retired-tinycms-web'],
    ['felo/search-pro','retired-felo-web'],
    ['felo-web/search-pro','retired-felo-web'],
    ['gemini-cli/gemini-2.5-pro','retired-gemini-cli'],
    ['qw/qwen3-max','retired-qwen-web'],
    ['qwen-web/qwen3-max','retired-qwen-web'],
    ['logfare/default','retired-logfare'],
    ['cgpt-web/gpt-5','retired-cgpt-web'],
    ['msdesigner/dalle','retired-microsoft-designer-web'],
    ['microsoft-designer-web/dalle','retired-microsoft-designer-web'],
    ['mb/model','retired-megabrain'],
    ['megabrain/vendor/model','retired-megabrain'],
    ['renderhour/model','retired-renderhour'],
    ['clarifai/vendor/models/chat','retired-clarifai'],
    ['lambda-ai/vendor/chat','retired-lambda-ai'],
    ['lambda/vendor/chat','retired-lambda-ai'],
    ['galadriel/chat','retired-galadriel'],
    ['crof/chat','retired-crof'],
    ['playht/voice','retired-playht'],
    ['gitlawb-gmi/chat','retired-gitlawb-gmi'],
    ['glb-gmi/chat','retired-gitlawb-gmi'],
  ];
  const empty=new Set<string>(),exact=uniqueCatalogRows([]);
  for(const [id,reason] of cases){
    assert.equal(retiredSelectorReason(id),reason,id);
    assert.deepEqual(modelMigration(id,empty,exact),{reason},id);
    assert.equal(modelMigration(id,new Set([id]),exact),undefined,id);
  }
  assert.equal(retiredSelectorReason('openai/gpt-6-luna'),undefined);
  assert.equal(retiredSelectorReason('tcw/bad model'),undefined);
});

test('retirements do not claim surviving providers, embedded namespaces or malformed IDs',()=>{
  const empty=new Set<string>(),exact=uniqueCatalogRows([]);
  for(const id of ['gitlawb/chat','glb/chat','gmi-serving/chat','freebuff/crof/chat','lambda-labs/chat',
    'other/clarifai/chat','Crof/chat','crof/','lambda','glb-gmi//chat']){
    assert.equal(modelMigration(id,empty,exact),undefined,id);
  }
});

test('suppresses retired-provider hint when either canonical or alias route is still listed',()=>{
  const exact=uniqueCatalogRows([{id:'tinycms-web/model-a'}]);
  assert.equal(modelMigration('tcw/model-a',new Set(['tinycms-web/model-a']),exact),undefined);
  assert.equal(modelMigration('mb/model',new Set(['megabrain/model']),uniqueCatalogRows([])),undefined);
  assert.equal(modelMigration('qwen-web/qwen3-max',new Set(['qw/qwen3-max']),uniqueCatalogRows([])),undefined);
  assert.equal(modelMigration('msdesigner/dalle',new Set(['microsoft-designer-web/dalle']),uniqueCatalogRows([])),undefined);
  for(const [canonical,alias] of [['lambda-ai','lambda'],['gitlawb-gmi','glb-gmi']]){
    const id=`${canonical}/vendor/chat`,sibling=`${alias}/vendor/chat`;
    assert.equal(modelMigration(id,new Set([sibling]),uniqueCatalogRows([{id:sibling}])),undefined,id);
    assert.equal(modelMigration(sibling,new Set([id]),uniqueCatalogRows([{id}])),undefined,sibling);
  }
});
