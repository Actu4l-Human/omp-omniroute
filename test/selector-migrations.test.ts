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
  ];
  const empty=new Set<string>(),exact=uniqueCatalogRows([]);
  for(const [id,reason] of cases){
    assert.equal(retiredSelectorReason(id),reason,id);
    assert.deepEqual(modelMigration(id,empty,exact),{reason},id);
  }
  assert.equal(retiredSelectorReason('openai/gpt-6-luna'),undefined);
  assert.equal(retiredSelectorReason('tcw/bad model'),undefined);
});

test('suppresses retired-provider hint when either canonical or alias route is still listed',()=>{
  const exact=uniqueCatalogRows([{id:'tinycms-web/model-a'}]);
  assert.equal(modelMigration('tcw/model-a',new Set(['tinycms-web/model-a']),exact),undefined);
  assert.equal(modelMigration('mb/model',new Set(['megabrain/model']),uniqueCatalogRows([])),undefined);
  assert.equal(modelMigration('qwen-web/qwen3-max',new Set(['qw/qwen3-max']),uniqueCatalogRows([])),undefined);
  assert.equal(modelMigration('msdesigner/dalle',new Set(['microsoft-designer-web/dalle']),uniqueCatalogRows([])),undefined);
});
