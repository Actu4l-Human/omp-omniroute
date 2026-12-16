import {readFileSync} from 'node:fs';
import {isDeepStrictEqual} from 'node:util';

const sdks=['@oh-my-pi/pi-ai','@oh-my-pi/pi-coding-agent'];
const oid=/^[a-f0-9]{40}$/;
const stable=/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
interface Manifest {
  devDependencies:Record<string,string>;
  omp:{compatibility:{tested:string[]}};
}

// Runs only on the trusted default branch. Pull-request blobs are data: never
// check out the PR, evaluate its scripts or install its proposed dependencies.
export async function syncSdkMetadata(repo:string,base:string,manifest:Manifest,fetchImpl:typeof fetch,token:string){
  if(!/^[\w.-]+\/[\w.-]+$/.test(repo)||!oid.test(base))throw new Error('Invalid repository or default branch revision.');
  const api=`https://api.github.com/repos/${repo}/`;
  async function json(url:string,body?:object){
    const headers=new Headers();
    if(new URL(url).origin==='https://api.github.com')headers.set('authorization',`Bearer ${token}`);
    if(body)headers.set('content-type','application/json');
    const response=await fetchImpl(url,{headers,redirect:'error',signal:AbortSignal.timeout(15000),
      ...(body?{method:'POST',body:JSON.stringify(body)}:{})});
    if(!response.ok)throw new Error(`SDK metadata request failed (HTTP ${response.status}).`);
    try{return await response.json();}catch{throw new Error('Invalid SDK metadata response.');}
  }
  async function blob(sha:string){
    const data=await json(`${api}git/blobs/${sha}`);
    if(data.encoding!=='base64'||!Number.isSafeInteger(data.size)||data.size>1024*1024||typeof data.content!=='string')return;
    const bytes=Buffer.from(data.content,'base64');
    if(bytes.length!==data.size)return;
    try{return JSON.parse(bytes.toString('utf8'));}catch{return;}
  }
  // Complete the bounded scan before proposing commits, since a write changes
  // the update order. Keep the origin, repo and filters fixed across pages.
  const pageSize=100,maxPages=5;
  const candidates=new Map<string,{number:number;head:{ref:string;sha:string}}>();
  for(let page=1;page<=maxPages;page++){
    const prs=await json(`${api}pulls?state=open&base=main&sort=updated&direction=desc&per_page=${pageSize}&page=${page}`);
    if(!Array.isArray(prs) || prs.length>pageSize)throw new Error('Invalid SDK metadata pull request page.');
    for(const pr of prs){
      const head=pr?.head;
      if(!pr || pr.draft || pr.user?.login!=='dependabot[bot]' || pr.base?.ref!=='main' || pr.base.sha!==base ||
        head?.repo?.full_name!==repo || typeof head.ref!=='string' || !/^dependabot\/npm_and_yarn\/[\w.-]+$/.test(head.ref) ||
        typeof head.sha!=='string' || !oid.test(head.sha))continue;
      if(!candidates.has(head.sha))candidates.set(head.sha,{number:pr.number,head});
    }
    if(prs.length<pageSize)break;
    if(page===maxPages)throw new Error('SDK metadata scan incomplete: reached the pull request page limit. No proposals made.');
  }
  for(const pr of candidates.values()){
    const {head}=pr;
    const commit=await json(`${api}commits/${head.sha}`);
    if(commit.author?.login!=='dependabot[bot]' || commit.commit?.verification?.verified!==true ||
      commit.parents?.length!==1 || commit.parents[0].sha!==base || commit.files?.length!==2)continue;
    const files=new Map<string,string>();
    for(const file of commit.files)if(file.status==='modified' && oid.test(file.sha))files.set(file.filename,file.sha);
    const pkg=files.get('package.json'),lock=files.get('package-lock.json');
    if(!pkg||!lock)continue;
    const candidate=await blob(pkg);
    const version=candidate?.devDependencies?.[sdks[0]];
    if(typeof version!=='string'||!stable.test(version)||manifest.omp.compatibility.tested.includes(version))continue;
    const expected=structuredClone(manifest);
    for(const name of sdks)expected.devDependencies[name]=version;
    if(!isDeepStrictEqual(expected,candidate))continue;
    const packages=(await blob(lock))?.packages;
    if(!sdks.every(name=>packages?.['']?.devDependencies?.[name]===version && packages[`node_modules/${name}`]?.version===version))continue;
    const releases=await Promise.all(sdks.map(name=>json(`https://registry.npmjs.org/${name.replace('/','%2F')}/latest`)));
    if(!releases.every(release=>release.version===version))continue;
    expected.omp.compatibility.tested.push(version);
    const contents=Buffer.from(JSON.stringify(expected,null,2)+'\n').toString('base64');
    const result=await json('https://api.github.com/graphql',{
      query:'mutation($input: CreateCommitOnBranchInput!) { createCommitOnBranch(input: $input) { commit { oid } } }',
      variables:{input:{branch:{repositoryNameWithOwner:repo,branchName:head.ref},expectedHeadOid:head.sha,
        message:{headline:`build(deps-dev): include OMP ${version} in compatibility checks [dependabot skip]`},
        fileChanges:{additions:[{path:'package.json',contents}]}}},
    });
    if(result.errors?.length || !oid.test(result.data?.createCommitOnBranch?.commit?.oid)){
      throw new Error('SDK metadata commit failed. Check the PR head and workflow permissions.');
    }
    console.log(`Proposed OMP ${version} on PR #${pr.number}; review and full CI are still required.`);
  }
}

if(import.meta.main){
  const {GITHUB_REPOSITORY,GITHUB_SHA,GITHUB_TOKEN,GITHUB_REF,GITHUB_EVENT_NAME}=process.env;
  if(!GITHUB_REPOSITORY||!GITHUB_SHA||!GITHUB_TOKEN||GITHUB_REF!=='refs/heads/main'||
    (GITHUB_EVENT_NAME!=='schedule' && GITHUB_EVENT_NAME!=='workflow_dispatch'))throw new Error('Expected a default-branch metadata workflow.');
  await syncSdkMetadata(GITHUB_REPOSITORY,GITHUB_SHA,JSON.parse(readFileSync('package.json','utf8')),fetch,GITHUB_TOKEN);
}
