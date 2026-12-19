import assert from 'node:assert/strict';
import test from 'node:test';
import {releaseVersion} from './release-metadata.ts';

const repo='https://github.com/Actu4l-Human/omp-omniroute';
const changelogTitle='# Changelog\n\n';
const heading=(from:string,to:string,date='2026-12-19')=>`## [${to}](${repo}/compare/v${from}...v${to}) (${date})\n`;
const history=heading('4.4.0','4.4.1')+'\n\n### Documentation\n\n* align OmniRoute guidance\n\n'+
  heading('4.3.1','4.4.0','2026-12-18')+'\n\n### Features\n\n* protect scoped Chat\n';
const notes='\n\n### ⚠ BREAKING CHANGES\n\n* PI_PROXY is now a protected launch setting.\n\n### Features\n\n'+
  `* support OMP 19.8.3 ([#48](${repo}/issues/48)) ([36f6eee](${repo}/commit/36f6eee10ec6db6b3f741a05aac23f4e8e71de64))\n\n`;

function metadata(version:string,entries:string):Record<string,string>{
  return {
    'package.json':`{\n  "name": "@actu4l-human/omp-omniroute",\n  "version": "${version}",\n  "scripts": {"test": "node --test"},\n  "devDependencies": {"bun": "1.4.4"}\n}\n`,
    'package-lock.json':`{\n  "name": "@actu4l-human/omp-omniroute",\n  "version": "${version}",\n  "lockfileVersion": 3,\n  "requires": true,\n  "packages": {\n    "": {\n      "name": "@actu4l-human/omp-omniroute",\n      "version": "${version}",\n      "devDependencies": {"bun": "1.4.4"}\n    },\n    "node_modules/bun": {"version": "4.4.1", "integrity": "sha512-unchanged"}\n  }\n}\n`,
    '.release-please-manifest.json':`{\n  ".": "${version}"\n}\n`,
    'README.md':`# OmniRoute\n\nPackage version: **${version}**. <!-- x-release-please-version -->\n\n**Upgrading from 4.4.1 or earlier?** Read the migration guide.\n`,
    'CHANGELOG.md':changelogTitle+entries,
  };
}

function release(from='4.4.1',to='5.0.0'){
  const previous=history.replace(heading('4.4.0','4.4.1'),heading('4.4.0',from));
  return [metadata(from,previous),metadata(to,heading(from,to)+notes+previous)] as const;
}

test('accepts the generated 4.4.1 to 5.0.0 metadata bump',()=>{
  assert.equal(releaseVersion(...release()),'5.0.0');
});

test('accepts a patch release with multiple notes in one generated section',()=>{
  const before=metadata('4.4.1',history);
  const after=metadata('4.4.2',heading('4.4.1','4.4.2')+
    '\n\n### Bug Fixes\n\n* fix first regression\n* fix second regression\n\n'+history);
  assert.equal(releaseVersion(before,after),'4.4.2');
});

test('orders stable versions by numeric component without rounding',()=>{
  assert.equal(releaseVersion(...release('4.9.9','4.10.0')),'4.10.0');
  assert.equal(releaseVersion(...release('4.4.9007199254740992','4.4.9007199254740993')),'4.4.9007199254740993');
  for(const version of ['4.4.1','4.4.0','4.3.99','3.99.99','v5.0.0','05.0.0','5.00.0','5.0.00','5.0','5.0.0-rc.1','5.0.0+build']){
    assert.equal(releaseVersion(...release('4.4.1',version)),undefined,version);
  }
  assert.equal(releaseVersion(...release('04.4.1','5.0.0')),undefined);
});

test('only the generated version slots may change',()=>{
  const [before,after]=release();
  const cases:[string,string,string][]=[
    ['package script','package.json',after['package.json'].replace('node --test','node other.ts')],
    ['package formatting','package.json',after['package.json'].replace('  "name"','    "name"')],
    ['lock dependency version','package-lock.json',after['package-lock.json'].replace('"version": "4.4.1"','"version": "5.0.0"')],
    ['lock integrity','package-lock.json',after['package-lock.json'].replace('sha512-unchanged','sha512-replaced')],
    ['lock root package version disagreement','package-lock.json',after['package-lock.json'].replace('      "version": "5.0.0"','      "version": "4.4.1"')],
    ['lock root version disagreement','package-lock.json',after['package-lock.json'].replace('  "version": "5.0.0"','  "version": "5.0.1"')],
    ['manifest version disagreement','.release-please-manifest.json',after['.release-please-manifest.json'].replace('5.0.0','5.0.1')],
    ['manifest extra entry','.release-please-manifest.json','{".":"5.0.0","extension":"5.0.0"}\n'],
    ['README prose','README.md',after['README.md'].replace('Upgrading from 4.4.1','Upgrading from 5.0.0')],
    ['README label disagreement','README.md',after['README.md'].replace('5.0.0','5.0.1')],
    ['README duplicate marker','README.md',after['README.md']+'<!-- x-release-please-version -->\n'],
    ['README unannotated','README.md',after['README.md'].replace(' <!-- x-release-please-version -->','')],
  ];
  for(const [label,file,text] of cases){
    assert.notEqual(text,after[file],label);
    assert.equal(releaseVersion(before,{...after,[file]:text}),undefined,label);
  }
  for(const file of Object.keys(after)){
    const missing={...after};
    delete missing[file];
    assert.equal(releaseVersion(before,missing),undefined,file);
  }
});

test('rejects malformed JSON and same-valued duplicate keys in either snapshot',()=>{
  const [before,after]=release();
  const both=(file:string,alter:(text:string)=>string)=>releaseVersion(
    {...before,[file]:alter(before[file])},{...after,[file]:alter(after[file])},
  );
  assert.equal(releaseVersion(before,{...after,'package.json':after['package.json']+'{}'}),undefined);
  assert.equal(both('package.json',text=>text.replace('  "version":','  "version": "4.4.1",\n  "version":')),undefined);
  assert.equal(both('package.json',text=>text.replace('"test": "node --test"','"test": "node --test", "te\\u0073t": "node --test"')),undefined);
  assert.equal(both('package.json',text=>text.replace('"version":','"ver\\u0073ion":')),undefined);
  assert.equal(both('package-lock.json',text=>text.replace('"packages": {','"packages": {},\n  "packages": {')),undefined);
  assert.equal(both('package-lock.json',text=>text.replace('    "": {','    "": {},\n    "": {')),undefined);
  assert.equal(both('package-lock.json',text=>text.replace('      "version":','      "version": "4.4.1",\n      "version":')),undefined);
  assert.equal(both('.release-please-manifest.json',text=>text.replace('  ".":','  "\\u002e": "4.4.1",\n  ".":')),undefined);
  assert.equal(both('package.json',text=>text.replace(/"(4\.4\.1|5\.0\.0)"/,(_,version:string)=>`"\\u003${version[0]}${version.slice(1)}"`)),undefined);
});

test('requires a new generated changelog entry without editing the existing history',()=>{
  const [before,after]=release();
  const changelog=after['CHANGELOG.md'];
  for(const [label,text] of [
    ['wrong start tag',changelog.replace('/v4.4.1...v5.0.0','/v4.4.0...v5.0.0')],
    ['wrong end tag',changelog.replace('/v4.4.1...v5.0.0','/v4.4.1...v5.0.1')],
    ['wrong heading version',changelog.replace('[5.0.0]','[5.0.1]')],
    ['wrong compare repository',changelog.replace('/Actu4l-Human/omp-omniroute/','/other/omp-omniroute/')],
    ['impossible date',changelog.replace('2026-12-19','2026-02-30')],
    ['empty notes',changelog.replace(notes,'\n')],
    ['another release entry',changelog.replace(notes,notes+heading('3.0.0','3.1.0')+notes)],
    ['unexpected markdown block',changelog.replace(notes,notes+'<!-- Altered release content -->\n\n')],
    ['duplicate section',changelog.replace(notes,notes+'### Features\n\n* second Features section\n\n')],
    ['rewritten old notes',changelog.replace('align OmniRoute guidance','rewritten old notes')],
    ['changed title',changelog.replace('# Changelog','# Release notes')],
    ['appended trailing text',changelog+'\ntrailing text\n'],
  ]){
    assert.equal(releaseVersion(before,{...after,'CHANGELOG.md':text}),undefined,label);
  }
  const inconsistent=(text:string)=>text.replace('## [4.4.1]','## [4.4.2]');
  assert.equal(releaseVersion({...before,'CHANGELOG.md':inconsistent(before['CHANGELOG.md'])},
    {...after,'CHANGELOG.md':inconsistent(changelog)}),undefined);
});
