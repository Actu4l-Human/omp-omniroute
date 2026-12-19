import {execFileSync} from 'node:child_process';
import {appendFileSync,readFileSync} from 'node:fs';
import {releaseVersion} from './release-metadata.ts';

const oid=/^[a-f0-9]{40}$/;
const metadata=['package.json','package-lock.json','.release-please-manifest.json','README.md','CHANGELOG.md'];
const releaseBranch='release-please--branches--main--components--omp-omniroute';
const common=['sdk-policy','Release integrity','Verification','Verify (ubuntu-latest, Node 26, sdk:locked)'];
const full=[...common,'Verify (ubuntu-latest, Node 24, sdk:locked)','Verify (ubuntu-latest, Node 26, sdk:latest)',
  'Verify (windows-latest, Node 26, sdk:locked)','Verify (windows-latest, Node 26, sdk:latest)',
  'Minimum supported OMP host (linux-x64)','Host binary smoke (OMP release, linux-x64)'];

type Read=(path:string)=>Promise<any>;
interface Candidate {repo:string;sha:string;base:string;tree:string;version:string;pr?:any;tag?:string;botId?:string}

// Parse NUL-delimited raw records, not a patch or a paginated changed-file list.
// Every path must be a regular, unrenamed file with unchanged mode.
export function metadataVersion(diff:string,blob:(sha:string)=>string){
  const parts=diff.split('\0');
  if(parts.length!==metadata.length*2+1 || parts.pop()!=='')return;
  const changes=new Map<string,string[]>();
  for(let i=0;i<parts.length;i+=2){
    const row=/^:100644 100644 ([a-f0-9]{40}) ([a-f0-9]{40}) M$/.exec(parts[i]);
    if(!row||!metadata.includes(parts[i+1]))return;
    changes.set(parts[i+1],row.slice(1));
  }
  if(changes.size!==metadata.length)return;
  const snapshot=(index:number)=>Object.fromEntries([...changes].map(([file,ids])=>[file,blob(ids[index])]));
  return releaseVersion(snapshot(0),snapshot(1));
}

async function mergedPR(read:Read,sha:string){
  const prs=await read(`commits/${sha}/pulls`);
  const matches=prs.filter((pr:any)=>pr.merge_commit_sha===sha && pr.merged_at && pr.base.ref==='main');
  return matches.length===1?matches[0]:undefined;
}

// A squash commit has a new SHA. Bind the actual PR test merge (not just the
// branch tip) to both original parents and to the resulting immutable tree.
async function verified(repo:string,pr:any,tree:string,requireFull:boolean,read:Read,now:number){
  if(pr?.base?.repo?.full_name!==repo || pr.head?.repo?.full_name!==repo || !oid.test(pr.head.sha))return false;
  const head=pr.head.sha;
  const {workflow_runs}=await read(`actions/workflows/ci.yml/runs?event=pull_request&head_sha=${head}&per_page=1`);
  const run=workflow_runs[0],age=now-Date.parse(run?.updated_at);
  if(!run || run.path!=='.github/workflows/ci.yml' || run.event!=='pull_request' || run.head_sha!==head ||
    run.repository?.full_name!==repo || run.head_repository?.full_name!==repo || run.head_branch!==pr.head.ref ||
    run.status!=='completed' || run.conclusion!=='success' || !Number.isSafeInteger(run.id) || !Number.isSafeInteger(run.check_suite_id) ||
    !Number.isFinite(age) || age<0 || age>14*86400000)return false;
  const [{jobs,total_count},{check_runs:checks}]=await Promise.all([
    read(`actions/runs/${run.id}/jobs?per_page=100`),read(`commits/${head}/check-runs?per_page=100`),
  ]);
  if(jobs.length!==total_count || !checks.some((c:any)=>c.name==='title' && c.app?.id===15368 && c.conclusion==='success'))return false;
  const gate=jobs.find((j:any)=>j.name==='Verification');
  const step=gate?.steps?.find((s:any)=>s.name.startsWith('Verified ') && s.conclusion==='success');
  const proof=/^Verified (full|metadata) ([a-f0-9]{40})$/.exec(step?.name);
  if(!proof || requireFull && proof[1]!=='full')return false;
  for(const name of proof[1]==='full'?full:common){
    const job=jobs.find((j:any)=>j.name===name);
    if(!job || job.head_sha!==head || job.conclusion!=='success' || !checks.some((c:any)=>c.name===name &&
      c.id===job.id && c.app?.id===15368 && c.check_suite?.id===run.check_suite_id && c.conclusion==='success'))return false;
  }
  const tested=await read(`git/commits/${proof[2]}`);
  return tested.tree.sha===tree && tested.parents.length===2 && tested.parents[0].sha===pr.base.sha && tested.parents[1].sha===head;
}

export async function canReuse(candidate:Candidate,read:Read,now=Date.now()):Promise<boolean>{
  const {repo,sha,base,tree,version,tag,botId}=candidate;
  if(!botId || !/^[1-9]\d*$/.test(botId))return false;
  const bot=(user:any)=>user?.type==='Bot' && user.login==='actu4l-automation[bot]' &&
    Number.isSafeInteger(user.id) && String(user.id)===botId;
  const pr=candidate.pr??await mergedPR(read,sha);
  if(!pr || !bot(pr.user) || pr.base?.repo?.full_name!==repo || pr.base.ref!=='main' || pr.base.sha!==base ||
    pr.head?.repo?.full_name!==repo || pr.head.ref!==releaseBranch || !oid.test(pr.head.sha))return false;
  if(candidate.pr){
    const current=await read('commits/main');
    if(current.sha!==base)return false;
  }else if(tag!==`v${version}`)return false;
  const signed=await read(`commits/${pr.head.sha}`);
  if(!bot(signed.author) || signed.commit.verification.verified!==true || signed.commit.tree.sha!==tree ||
    signed.parents.length!==1 || signed.parents[0].sha!==base)return false;
  // Never chain reduced runs: the base must have passed every full lane.
  const basePR=await mergedPR(read,base);
  if(!basePR)return false;
  const original=await read(`git/commits/${base}`);
  if(original.parents.length!==1 || original.parents[0].sha!==basePR.base.sha ||
    !await verified(repo,basePR,original.tree.sha,true,read,now))return false;
  if(candidate.pr)return true;
  return verified(repo,pr,tree,false,read,now);
}

function git(...args:string[]){
  return execFileSync('git',args,{encoding:'utf8',timeout:5000,maxBuffer:2*1024*1024});
}

async function classify(){
  const {GITHUB_REPOSITORY:repo,GITHUB_SHA:sha,GITHUB_EVENT_PATH,GITHUB_EVENT_NAME,GITHUB_TOKEN,RELEASE_TAG,RELEASE_SHA}=process.env;
  if(!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo) || !sha || !oid.test(sha) || !GITHUB_TOKEN || !GITHUB_EVENT_PATH)return false;
  const pr=GITHUB_EVENT_NAME==='pull_request'?JSON.parse(readFileSync(GITHUB_EVENT_PATH,'utf8')).pull_request:undefined;
  if(!pr && (GITHUB_EVENT_NAME!=='push' || RELEASE_SHA!==sha || !RELEASE_TAG))return false;
  const [checkout,base,tree]=git('rev-parse','HEAD','HEAD^1','HEAD^{tree}').trim().split('\n');
  if(checkout!==sha || !oid.test(base) || !oid.test(tree))return false;
  const diff=git('diff','--raw','--no-abbrev','--no-renames','-z',base,sha);
  const version=metadataVersion(diff,id=>git('cat-file','blob',id));
  if(!version)return false;
  const signal=AbortSignal.timeout(30000);
  return canReuse({repo,base,tree,sha,version,tag:RELEASE_TAG,pr,botId:process.env.AUTOMATION_APP_BOT_ID},async path=>{
    const response=await fetch(`https://api.github.com/repos/${repo}/${path}`,{
      headers:{authorization:`Bearer ${GITHUB_TOKEN}`},redirect:'error',signal,
    });
    if(!response.ok)throw new Error('Missing Actions evidence');
    return response.json();
  });
}

if(import.meta.main){
  const reduced=await classify().catch(()=>false);
  console.log(reduced?'Verified metadata-only release; packaging fresh bytes.':'Release proof unavailable or mismatched; running full CI.');
  appendFileSync(process.env.GITHUB_OUTPUT!,`mode=${reduced?'metadata':'full'}\n`);
}
