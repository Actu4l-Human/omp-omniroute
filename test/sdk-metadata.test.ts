import test from 'node:test';
import assert from 'node:assert/strict';
import {syncSdkMetadata} from './sdk-metadata.ts';

const repo='example/provider',base='a'.repeat(40),head='b'.repeat(40);
const ai='@oh-my-pi/pi-ai',agent='@oh-my-pi/pi-coding-agent';
const pins=(version:string)=>({[ai]:version,[agent]:version,bun:'1.4.4'});
const manifest={name:'provider',devDependencies:pins('19.6.0'),omp:{compatibility:{host:'>=19.5.1',tested:['19.5.1','19.6.0']}}};
const template={
    pr:{number:123,draft:false,user:{login:'dependabot[bot]'},head:{repo:{full_name:repo},ref:'dependabot/npm_and_yarn/omp-sdk-abcd',sha:head},base:{ref:'main',sha:base}},
    commit:{author:{login:'dependabot[bot]'},parents:[{sha:base}],commit:{verification:{verified:true}},
      files:[{filename:'package.json',status:'modified',sha:'c'.repeat(40)},{filename:'package-lock.json',status:'modified',sha:'d'.repeat(40)}]},
    candidate:{...structuredClone(manifest),devDependencies:pins('19.7.0')},
    lock:{packages:{'':{devDependencies:pins('19.7.0')},[`node_modules/${ai}`]:{version:'19.7.0'},[`node_modules/${agent}`]:{version:'19.7.0'}}},
    latest:'19.7.0',
};
async function exercise(data:typeof template,conflict=false){
  const writes:Record<string,any>[]=[];
  const fetchImpl=async(input:string|URL|Request,init?:RequestInit)=>{
    const request=new Request(input,init),url=new URL(request.url);
    assert.equal(request.redirect,'error');
    if(url.hostname==='registry.npmjs.org'){
      assert.equal(request.headers.has('authorization'),false);
      return Response.json({version:data.latest});
    }
    assert.equal(url.hostname,'api.github.com');
    assert.equal(request.headers.get('authorization'),'Bearer fixture-automation');
    if(request.method==='POST'){
      assert.equal(url.pathname,'/graphql');
      writes.push((await request.json()).variables.input);
      return Response.json(conflict?{errors:[{message:'sensitive upstream error'}]}:{data:{createCommitOnBranch:{commit:{oid:'e'.repeat(40)}}}});
    }
    const prefix=`/repos/${repo}/`;
    if(url.pathname===prefix+'pulls')return Response.json([data.pr]);
    if(url.pathname===prefix+'commits/'+head)return Response.json(data.commit);
    const index=data.commit.files.findIndex(f=>url.pathname===prefix+'git/blobs/'+f.sha);
    assert.ok(index>=0,`unexpected manifest lookup ${url.pathname}`);
    const content=Buffer.from(JSON.stringify(index===0?data.candidate:data.lock));
    return Response.json({encoding:'base64',size:content.length,content:content.toString('base64')});
  };
  await syncSdkMetadata(repo,base,manifest,fetchImpl as typeof fetch,'fixture-automation');
  return writes;
}
test('a signed same-repository grouped SDK bump proposes only tested-host metadata at the reviewed head',async()=>{
  const data=structuredClone(template);
  const writes=await exercise(data);
  assert.equal(writes.length,1);
  const [input]=writes;
  assert.deepEqual(input.branch,{repositoryNameWithOwner:repo,branchName:data.pr.head.ref});
  assert.equal(input.expectedHeadOid,head);
  assert.deepEqual(input.fileChanges.additions.map((file:any)=>file.path),['package.json']);
  const result=JSON.parse(Buffer.from(input.fileChanges.additions[0].contents,'base64').toString());
  data.candidate.omp.compatibility.tested.push('19.7.0');
  assert.deepEqual(result,data.candidate);
});
test('SDK automation skips forks, human changes, unverified heads, unrelated files, drift and split releases',async()=>{
  const scenarios:((data:typeof template)=>void)[]=[
    d=>d.pr.user.login='someone',d=>d.pr.head.repo.full_name='elsewhere/provider',d=>d.pr.head.ref='main',
    d=>d.pr.draft=true,d=>d.pr.base.ref='other',d=>d.pr.base.sha='f'.repeat(40),
    d=>d.commit.author.login='another-bot',d=>d.commit.commit.verification.verified=false,
    d=>d.commit.parents[0].sha='f'.repeat(40),d=>d.commit.files.push({...d.commit.files[0],filename:'other.ts'}),
    d=>d.candidate.devDependencies.bun='9.0.0',d=>d.candidate.devDependencies[agent]='19.6.0',
    d=>d.candidate.omp.compatibility.tested.push('19.7.0'),d=>d.lock.packages[`node_modules/${ai}`].version='19.6.0',
    d=>d.lock.packages[''].devDependencies[agent]='19.6.0',d=>d.latest='19.7.1',
  ];
  for(const change of scenarios){const data=structuredClone(template);change(data);assert.deepEqual(await exercise(data),[]);}
});
test('a head race fails without force pushing or exposing GitHub error content',async()=>{
  await assert.rejects(exercise(structuredClone(template),true),{message:'SDK metadata commit failed. Check the PR head and workflow permissions.'});
});
