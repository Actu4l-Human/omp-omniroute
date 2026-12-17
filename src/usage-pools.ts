import type {Operation,OperationCommand,OperationReport} from './operations.ts';
import {asRecord,GatewayError} from './gateway.ts';
import {nonnegative} from './cost.ts';
import {usageTimestamp} from './spend.ts';

const providerSegment=/^[a-z0-9][a-z0-9._-]{0,63}$/;
const modelPattern=/^[\w][\w.+:-]*(?:\/[\w][\w.+:-]*)*$/;
const windows={ '5h':'5 hours',hourly:'Hourly',daily:'Daily',weekly:'Weekly',monthly:'Monthly' } as const;
const units=['percent','usd','tokens','requests'] as const;
type Unit=typeof units[number];
const statuses={ok:'Current',stale:'Stale',unavailable:'Unavailable'} as const;
const reasons={store_unavailable:'Quota readings could not be read.',percent_attribution_unavailable:'Account usage could not be attributed.',
  window_not_reported:'The upstream did not report this window.',connection_lookup_failed:'Connection information could not be read.',
  not_supported:'This account does not support upstream quota readings.',fetch_failed:'The upstream quota refresh failed.',
  not_available:'No upstream quota readings available.',percent_window_ended:'This percent window has ended.',
  account_not_used_by_key:'This key has not used this account in the current window.'} as const;
type Row=OperationReport['rows'][number];
const maxRows=160,maxPools=30;
const numberFormat=new Intl.NumberFormat('en-US',{maximumFractionDigits:6});
function amount(value:unknown,unit?:Unit):string {
  const n=nonnegative(value);
  if(n===undefined)return 'Unknown';
  const text=n>0&&n<.000001?'<0.000001':numberFormat.format(n);
  return unit==='usd'?`$${text}`:unit==='percent'?`${text}%`:unit?`${text} ${unit}`:text;
}
function time(value:unknown):string|undefined {
  if(typeof value!=='number')return usageTimestamp(value);
  return Number.isSafeInteger(value)&&value>0&&value<=8.64e15?new Date(value).toISOString():undefined;
}
function unitOf(value:unknown):Unit|undefined {
  return units.find(unit=>unit===value);
}
function windowOf(value:unknown):string|undefined {
  return typeof value==='string'&&Object.hasOwn(windows,value)?windows[value as keyof typeof windows]:undefined;
}
function reading(label:string,value:Record<string,unknown>|undefined,unit:Unit):string[] {
  if(!value)return [];
  const {status,reason}=value;
  const state=typeof status==='string'&&Object.hasOwn(statuses,status)?statuses[status as keyof typeof statuses]:'Unknown';
  const why=typeof reason==='string'&&Object.hasOwn(reasons,reason)?reasons[reason as keyof typeof reasons]:undefined;
  const reset=time(value.resetAt);
  return [`${label}: ${state}${why?` · ${why}`:''}`,
    ...(value.used!==undefined?[`${label} used: ${amount(value.used,unit)}`]:[]),...(reset?[`Reset: ${reset}`]:[])];
}
function showModel(op:Operation,value:unknown):string|undefined {
  return typeof value==='string'&&value.length<=120&&modelPattern.test(value)&&!/^[a-z]:\//i.test(value)&&!op.hasSecret(value)?op.safe(value,120):undefined;
}

function poolReport(op:Operation,provider:string,payload:unknown):OperationReport {
  const root=asRecord(payload);
  if(!root||root.error||root.allowed===false||!Array.isArray(root.pools))throw new GatewayError('omniroute quota pool response was refused or invalid. Check self:usage access.','invalid-shape');
  const rows:Row[]=[],blockingRows:Row[]=[],refs=new Map<string,string>(),blocks=asRecord(root.blocks);
  let trimmed=root.pools.length>maxPools;
  const push=(row:Row)=>{
    if(rows.length<maxRows)rows.push(row);
    else trimmed=true;
  };
  const dimension=(name:string,location:string,entry:unknown,accountVisible=false)=>{
    const d=asRecord(entry),share=asRecord(d?.yourShare),window=windowOf(d?.window),unit=unitOf(d?.unit);
    if(!d||!share||!window||!unit)return;
    const state=share.status==='stale'?'stale':share.status==='unavailable'?'unavailable':undefined;
    const remaining=amount(share.remaining,unit);
    push({cells:[name,`${location}${window} · Fair share`,amount(share.fairShare,unit),state?`${remaining} · ${state}`:remaining],details:[
      `Consumed: ${amount(share.consumed,unit)}`,`Plan limit: ${amount(d.limit,unit)}`,...reading('Share',share,unit),
      ...reading('Pool',asRecord(d.total),unit),...(accountVisible?reading('Account',asRecord(d.account),unit):[]),
      ...(share.borrowAvailable!==undefined?[`Borrow available: ${amount(share.borrowAvailable,unit)}`]:[]),
      ...(share.attributed!==undefined?[`Attributed: ${amount(share.attributed,unit)}`]:[]),
      ...(share.external!==undefined?[`External: ${amount(share.external,unit)}`]:[]),
    ]});
  };
  for(const [i,candidate] of root.pools.slice(0,maxPools).entries()){
    const p=asRecord(candidate);
    if(!p)continue;
    // Pool, connection and schedule names may contain identities. Use local ordinals only.
    const name=`Pool ${i+1}`;
    if(typeof p.ref==='string' && p.ref.length<=200 && !refs.has(p.ref))refs.set(p.ref,name);
    const mode=p.borrowMode==='consent'?'Member consent':p.borrowMode==='saturation'?'Available account headroom':'Unknown';
    const policy=p.policy==='hard'?'Hard':p.policy==='soft'?'Soft':p.policy==='burst'?'Burst':'Unknown';
    const cap=asRecord(p.cap),capUnit=unitOf(cap?.unit),until=time(p.lendingUntil);
    push({cells:[name,'Policy',policy,mode],details:[`Share weight: ${amount(p.weight)}`,`Borrowing: ${mode}`,
      ...(capUnit?[`Key cap: ${amount(cap?.value,capUnit)}`]:[]),
      ...(p.borrowMode==='consent'?[`Your lending: ${p.lendingActive===true?'active':p.lendingActive===false?'inactive':'unknown'} · ${amount(p.lendingPercent,'percent')}`]:[]),
      ...(until?[`Lending until: ${until}`]:[]),
      ...(p.accountVisible===false?['No upstream account readings are visible to this key.']:[]),
    ]});
    if(Array.isArray(p.dimensions)){
      trimmed||=p.dimensions.length>20;
      for(const d of p.dimensions.slice(0,20))dimension(name,'',d);
    }
    if(Array.isArray(p.accounts))for(const [i,candidate] of p.accounts.slice(0,20).entries()){
      trimmed||=p.accounts.length>20;
      const account=asRecord(candidate),label=`Account ${i+1}`;
      if(Array.isArray(account?.dimensions)){
        trimmed||=account.dimensions.length>10;
        for(const d of account.dimensions.slice(0,10))dimension(name,`${label} · `,d,p.accountVisible===true);
      }
      const models=p.accountVisible===true?asRecord(account?.modelWindows):undefined;
      if(Array.isArray(models?.windows)){
        trimmed||=models.windows.length>50;
        for(const candidate of models.windows.slice(0,50)){
          const w=asRecord(candidate),model=showModel(op,w?.label);
          if(!w||!model)continue;
          const reset=time(w.resetAt);
          const used=amount(w.usedPercent,'percent');
          push({cells:[name,`${label} · Model window · ${model}`,`${used}${models.status==='stale'?' used · stale':' used'}`,reset??'Unknown'],
            details:[...reading('Model windows',models,'percent'),...(reset?[`Reset: ${reset}`]:[])]});
        }
      }
      if(models?.status==='unavailable')push({cells:[name,`${label} · Model windows`,'Unavailable','Unknown'],details:reading('Model windows',models,'percent')});
    }
  }
  for(const candidate of Array.isArray(blocks?.schedules)?blocks.schedules.slice(0,60):[]){
    const b=asRecord(candidate),name=typeof b?.pool==='string'?refs.get(b.pool):undefined;
    if(!b||!name||(b.state!=='open'&&b.state!=='closed'))continue;
    const seconds=nonnegative(b.retryAfterSeconds),budget=asRecord(b.budget),budgetWindow=windowOf(budget?.window),budgetUnit=unitOf(budget?.unit);
    const details:string[]=[];
    if(seconds!==undefined)details.push(`Retry after: ${numberFormat.format(seconds)} s (gateway estimate).`);
    if(Array.isArray(b.reserves))for(const candidate of b.reserves.slice(0,10)){
      const r=asRecord(candidate),window=r?.window==='any'?'Any window':windowOf(r?.window);
      if(window)details.push(`${window} reserve: ${amount(r?.percent,'percent')}`);
    }
    if(budget&&budgetWindow&&budgetUnit)details.push(`${budgetWindow} ${budgetUnit} schedule budget: ${budget.exhausted===true?'exhausted':budget.exhausted===false?'not exhausted':'Unknown'}`);
    blockingRows.push({cells:[name,'Schedule',b.state==='open'?'Open':'Closed',b.reason==='blackout'?'Blackout':b.reason==='outside-window'?'Outside allowed hours':'—'],details});
  }
  for(const candidate of Array.isArray(blocks?.modelCaps)?blocks.modelCaps.slice(0,80):[]){
    const b=asRecord(candidate),name=typeof b?.pool==='string'?refs.get(b.pool):undefined,model=showModel(op,b?.model),unit=unitOf(b?.unit);
    if(!b||!name||!model||!unit||b.window!=='hourly')continue;
    blockingRows.push({cells:[name,`Hourly model cap · ${model}`,amount(b.cap,unit),b.reached===true?'Reached':b.reached===false?'Not reached':'Unknown'],
      details:[`Consumed: ${amount(b.consumed,unit)}`]});
  }
  const generated=time(root.generatedAt),expires=time(root.expiresAt);
  const notes=[...(generated?[`Checked: ${generated}`]:[]),...(expires?[`Key expires: ${expires}`]:[]),
    'Read-only snapshot for this key. Stale or unavailable readings do not predict route availability. Lending is not changed.'];
  if(trimmed||rows.length+blockingRows.length>maxRows||(Array.isArray(blocks?.schedules)&&blocks.schedules.length>60)||
    (Array.isArray(blocks?.modelCaps)&&blocks.modelCaps.length>80))notes.push('Only a bounded portion of the pool report is shown.');
  // Keep schedules and model caps reachable even when accounts have many model windows.
  if(rows.length+blockingRows.length>maxRows){
    rows.length=maxRows-blockingRows.length;
    rows.unshift(...blockingRows);
  }else rows.push(...blockingRows);
  return {title:`omniroute quota pools · ${provider}`,headers:['Pool','Limit or policy','Share / cap','Remaining / state'],rows,notes,
    empty:'No quota pools reported for this provider and key.'};
}

export const quotaCommands:OperationCommand[]=[{name:'usage pools',description:'Read quota pools for one provider (confirmation required)',
  async run(op,args){
    const input=args.trim()||await op.input('Quota pools: provider ID or alias','e.g. codex');
    if(!input||!op.current())return;
    const provider=input.trim().toLowerCase();
    if(!providerSegment.test(provider)||op.hasSecret(input)||op.hasSecret(provider)){
      op.notify('Use /omniroute usage pools [provider] with one provider ID or alias.','warning');return;
    }
    if(!await op.confirm('Read omniroute quota pools',`Read one quota snapshot for ${provider} with the active key. The gateway reports allocation, schedules and account quotas the key may see. Refreshing a stale upstream reading can trigger billable inference. No lending changes.`,1)||!op.current())return;
    let payload:unknown;
    try{payload=await op.request(`me/quota/${provider}`,{method:'GET'});}
    catch(error){
      if(error instanceof GatewayError && error.status===403)throw new GatewayError('omniroute quota pools require the self:usage key scope (HTTP 403).','http',403);
      if(error instanceof GatewayError && error.status===404)throw new GatewayError('omniroute quota pools are unavailable; check gateway support and the QUOTA_SELF_PANEL feature flag (HTTP 404).','http',404);
      throw error;
    }
    if(op.current())await op.report(poolReport(op,provider,payload));
  },
}];
