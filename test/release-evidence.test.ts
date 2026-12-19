import assert from 'node:assert/strict';
import {test} from 'node:test';
import {canReuse,metadataVersion} from './release-evidence.ts';

const repo='owner/extension',repository={full_name:repo},now=Date.UTC(2026,11,19),date=new Date(now-60000).toISOString();
const bot={login:'actu4l-automation[bot]',id:371004662,type:'Bot'},branch='release-please--branches--main--components--omp-omniroute';
const [base,head,merge,tree,previous,feature,featureMerge,baseTree,release]='abcdef123'.split('').map(char=>char.repeat(40));
const pr={number:45,head:{repo:repository,sha:head,ref:branch},base:{repo:repository,sha:base,ref:'main'},user:bot};
const botId=String(bot.id);
const candidate={repo,base,tree,sha:merge,version:'5.1.0',pr,botId};
const publication={repo,base,tree,sha:release,version:'5.1.0',tag:'v5.1.0',botId};
const commit=(tree:string,...parents:string[])=>({tree:{sha:tree},parents:parents.map(sha=>({sha}))});
const fullJobs=['Verify (ubuntu-latest, Node 24, sdk:locked)','Verify (ubuntu-latest, Node 26, sdk:latest)',
  'Verify (windows-latest, Node 26, sdk:locked)','Verify (windows-latest, Node 26, sdk:latest)',
  'Minimum supported OMP host (linux-x64)','Host binary smoke (OMP release, linux-x64)'];

function fixture(){
  const featurePr={...pr,number:44,head:{...pr.head,ref:'feat/updates',sha:feature},base:{...pr.base,sha:previous},
    user:{login:'user',id:123},merged_at:date,merge_commit_sha:base};
  const responses:Record<string,any>={
    'commits/main':{sha:base},
    [`commits/${head}`]:{author:bot,commit:{verification:{verified:true},tree:{sha:tree}},parents:[{sha:base}]},
    [`git/commits/${merge}`]:commit(tree,base,head),
    [`git/commits/${featureMerge}`]:commit(baseTree,previous,feature),
    [`git/commits/${base}`]:commit(baseTree,previous),
    [`commits/${base}/pulls`]:[featurePr],
    [`commits/${release}/pulls`]:[{...pr,merged_at:date,merge_commit_sha:release}],
  };
  for(const [index,{head:{sha,ref}}] of [featurePr,pr].entries()){
    const id=index+1;
    const run={head_sha:sha,head_branch:ref,id,check_suite_id:id,head_repository:repository,repository,
      path:'.github/workflows/ci.yml',event:'pull_request',status:'completed',conclusion:'success',updated_at:date};
    responses[`actions/workflows/ci.yml/runs?event=pull_request&head_sha=${sha}&per_page=1`]={workflow_runs:[run]};
    const names=['sdk-policy','Release integrity','Verification','Verify (ubuntu-latest, Node 26, sdk:locked)',...(index?[]:fullJobs)];
    responses[`actions/runs/${id}/jobs?per_page=100`]={total_count:names.length,jobs:names.map((name,i)=>({
      id:10*id+i,name,head_sha:sha,conclusion:'success',steps:name==='Verification'?[{
        name:`Verified ${index?'metadata':'full'} ${index?merge:featureMerge}`,conclusion:'success',
      }]:[],
    }))};
    responses[`commits/${sha}/check-runs?per_page=100`]={check_runs:[...names,'title'].map((name,i)=>({
      name,id:10*id+i,app:{id:15368},conclusion:'success',check_suite:{id:name==='title'?100:id},
    }))};
  }
  return {responses,read:async(path:string)=>{
    if(!(path in responses))throw new Error(`Unexpected URL ${path}`);
    return responses[path];
  }};
}

test('release PR requires a tested base; publication additionally requires matching PR merge-tree evidence',async()=>{
  const f=fixture();
  assert.equal(await canReuse(candidate,f.read,now),true);
  assert.equal(await canReuse(publication,f.read,now),true);
  f.responses[`git/commits/${merge}`].tree.sha=baseTree;
  assert.equal(await canReuse(publication,f.read,now),false);
});

test('both the release PR and signed head must belong to the configured App, never the shared Actions bot',async()=>{
  for(const identity of [{...bot,type:'User'},{...bot,id:42},{...bot,login:'lookalike[bot]'},
    {type:'Bot',login:'github-actions[bot]',id:41898282}]){
    const f=fixture();
    assert.equal(await canReuse({...candidate,pr:{...pr,user:identity}},f.read,now),false);
    f.responses[`commits/${head}`].author=identity;
    assert.equal(await canReuse(candidate,f.read,now),false);
    assert.equal(await canReuse(publication,f.read,now),false);
  }
  for(const wrong of [undefined,'',`0${botId}`,`${botId} `,'41898282']){
    assert.equal(await canReuse({...candidate,botId:wrong},fixture().read,now),false);
    assert.equal(await canReuse({...publication,botId:wrong},fixture().read,now),false);
  }
});

test('only signed, same-repository release bot changes qualify',async()=>{
  for(const altered of [{user:{login:bot.login,id:34}},{head:{...pr.head,ref:'release-fake'}},
    {head:{...pr.head,repo:{full_name:'other/repo'}}},{base:{...pr.base,sha:previous}},{base:{...pr.base,ref:'dev'}}]){
    assert.equal(await canReuse({...candidate,pr:{...pr,...altered}},fixture().read,now),false);
  }
  const f=fixture();
  f.responses['commits/main'].sha=previous;
  assert.equal(await canReuse(candidate,f.read,now),false);
  f.responses[`commits/${head}`].commit.verification.verified=false;
  assert.equal(await canReuse(publication,f.read,now),false);
  assert.equal(await canReuse({...publication,tag:'v5.0.0'},fixture().read,now),false);
});

test('never replace the full matrix with incomplete, stale, unrelated or unsuccessful evidence',async()=>{
  const featureRuns=`actions/workflows/ci.yml/runs?event=pull_request&head_sha=${feature}&per_page=1`;
  for(const patch of [{status:'in_progress'},{conclusion:'failure'},{head_sha:head},{head_repository:{full_name:'fork/repo'}},
    {path:'.github/workflows/not-ci.yml'},{event:'workflow_dispatch'},{updated_at:new Date(now-15*86400000).toISOString()}]){
    const f=fixture();Object.assign(f.responses[featureRuns].workflow_runs[0],patch);
    assert.equal(await canReuse(candidate,f.read,now),false,JSON.stringify(patch));
  }
  for(const change of [
    (r:any)=>{r[`commits/${base}/pulls`]=[];},
    (r:any)=>{r[`git/commits/${featureMerge}`].parents.reverse();},
    (r:any)=>{r[`git/commits/${featureMerge}`].tree.sha=tree;},
    (r:any)=>{r['actions/runs/1/jobs?per_page=100'].jobs[2].steps[0].name=`Verified metadata ${featureMerge}`;},
    (r:any)=>{r['actions/runs/1/jobs?per_page=100'].jobs.pop();},
    (r:any)=>{r['actions/runs/1/jobs?per_page=100'].jobs[4].conclusion='skipped';},
    (r:any)=>{r[`commits/${feature}/check-runs?per_page=100`].check_runs[2].app.id=1;},
    (r:any)=>{r[`commits/${feature}/check-runs?per_page=100`].check_runs[2].check_suite.id=20;},
    (r:any)=>{r[`commits/${feature}/check-runs?per_page=100`].check_runs.at(-1).conclusion='failure';},
  ]){
    const f=fixture();change(f.responses);
    assert.equal(await canReuse(candidate,f.read,now),false,String(change));
    assert.equal(await canReuse(publication,f.read,now),false,String(change));
  }
});

test('runtime changes and metadata file mode or path changes disqualify a candidate before reading any blob',()=>{
  const record=`:100644 100644 ${head} ${tree} M\0`;
  const normal=['package.json','package-lock.json','.release-please-manifest.json','README.md','CHANGELOG.md']
    .map(file=>`${record}${file}\0`).join('');
  for(const diff of [normal+record+'src/extension.ts\0',normal.replace('100644','100755'),normal.replace('100644','120000'),
    normal.replace('package.json','README.md'),normal.replace('CHANGELOG.md','src/extension.ts'),normal.replace(' M\0',' R100\0'),normal.slice(0,-1)]){
    assert.equal(metadataVersion(diff,()=>assert.fail('unexpected blob read')),undefined);
  }
});
