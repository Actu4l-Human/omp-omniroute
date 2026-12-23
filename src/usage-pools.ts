import {canConfirmRemoteMutation,type Operation,type OperationCommand,type OperationReport} from './operations.ts';
import {asRecord,GatewayError} from './gateway.ts';
import {nonnegative} from './cost.ts';
import {usageTimestamp} from './spend.ts';

const providerSegment=/^[a-z0-9][a-z0-9._-]{0,63}$/;
const poolRef=/^qpr_[0-9a-f]{32}$/;
const untilPattern=/^(\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d)(:[0-5]\d(?:\.\d{1,3})?)?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
const lendUsage='Usage: /omniroute usage pools lend <provider> <pool-reference> <percent 1-100> [--until <ISO-8601 date-time with zone>]';
const withdrawUsage='Usage: /omniroute usage pools withdraw <provider> <pool-reference>';
const mutationRefusal='Change quota lending from the idle main OMP terminal outside plan mode. No request sent.';
const expiredDeadline='The lending deadline passed while waiting for confirmation. No request sent.';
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
interface LendingChange {ref:string;percent:number;until?:number;}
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
function showAvailableModels(op:Operation,list:unknown):string[] {
  if(!Array.isArray(list))return [];
  const models:string[]=[];
  for(const item of list.slice(0,40)){
    const id=showModel(op,item);
    if(id && !models.includes(id))models.push(id);
  }
  return models;
}
function showPeerMembers(op:Operation,list:unknown,unit?:Unit):string[] {
  if(!Array.isArray(list))return [];
  const lines:string[]=[];
  for(const candidate of list.slice(0,30)){
    const m=asRecord(candidate);
    if(!m)continue;
    const rawSlot=m.slot;
    const slot=typeof rawSlot==='number' && Number.isSafeInteger(rawSlot) && rawSlot>=0 && rawSlot<=10_000
      ?`#${rawSlot}`
      :typeof rawSlot==='string' && /^[a-z0-9#_-]{1,32}$/i.test(rawSlot.trim()) && !op.hasSecret(rawSlot)
        ?op.safe(rawSlot.trim(),32)
        :undefined;
    if(!slot)continue;
    const consumed=amount(m.consumed,unit);
    const you=m.isYou===true?' (you)':'';
    lines.push(`Peer ${slot}${you}: ${consumed}`);
  }
  return lines;
}

function lendingNote(pools:readonly unknown[],provider:string,change:LendingChange):string {
  const index=pools.findIndex(pool=>asRecord(pool)?.ref===change.ref);
  const pool=asRecord(pools[index]),read=`Check it with /omniroute usage pools ${provider}.`;
  if(!pool)return `The gateway did not return that pool. ${read}`;
  const {lendingPercent:percent,lendingUntil:until}=pool;
  if(percent===change.percent && (change.until===undefined || typeof until==='number' && Math.floor(until)===change.until)){
    return percent===0?`Lending withdrawn for Pool ${index+1} (0%).`:
      `Lending confirmed by the gateway for Pool ${index+1}: ${percent}%${change.until===undefined?'':` until ${new Date(change.until).toISOString()}`}.`;
  }
  const shown=typeof percent==='number'&&Number.isInteger(percent)&&percent>=0&&percent<=100?`${percent}%`:'an unknown percentage';
  return `The gateway answered, but the pool does not show the requested lending (shows ${shown}). ${read}`;
}

function poolReport(op:Operation,provider:string,payload:unknown,change?:LendingChange):OperationReport {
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
    const peers=showPeerMembers(op,d.members,unit);
    push({cells:[name,`${location}${window} · Fair share`,amount(share.fairShare,unit),state?`${remaining} · ${state}`:remaining],details:[
      `Consumed: ${amount(share.consumed,unit)}`,`Plan limit: ${amount(d.limit,unit)}`,...reading('Share',share,unit),
      ...reading('Pool',asRecord(d.total),unit),...(accountVisible?reading('Account',asRecord(d.account),unit):[]),
      ...(share.borrowAvailable!==undefined?[`Borrow available: ${amount(share.borrowAvailable,unit)}`]:[]),
      ...(share.attributed!==undefined?[`Attributed: ${amount(share.attributed,unit)}`]:[]),
      ...(share.external!==undefined?[`External: ${amount(share.external,unit)}`]:[]),
      ...peers,
    ]});
  };
  for(const [i,candidate] of root.pools.slice(0,maxPools).entries()){
    const p=asRecord(candidate);
    if(!p)continue;
    // Administrative labels can contain identities; only the key-scoped consent reference is actionable.
    const name=`Pool ${i+1}`;
    if(typeof p.ref==='string' && p.ref.length<=200 && !refs.has(p.ref))refs.set(p.ref,name);
    const consent=p.borrowMode==='consent';
    const reference=consent&&typeof p.ref==='string'&&poolRef.test(p.ref)&&!op.hasSecret(p.ref)?p.ref:undefined;
    const mode=consent?'Member consent':p.borrowMode==='saturation'?'Available account headroom':'Unknown';
    const policy=p.policy==='hard'?'Hard':p.policy==='soft'?'Soft':p.policy==='burst'?'Burst':'Unknown';
    const cap=asRecord(p.cap),capUnit=unitOf(cap?.unit),until=time(p.lendingUntil);
    const poolModels=showAvailableModels(op,p.availableModels);
    const poolPeers=showPeerMembers(op,p.members,capUnit);
    push({cells:[name,'Policy',policy,mode],details:[`Share weight: ${amount(p.weight)}`,`Borrowing: ${mode}`,
      ...(capUnit?[`Key cap: ${amount(cap?.value,capUnit)}`]:[]),
      ...(consent?[`Your lending: ${p.lendingActive===true?'active':p.lendingActive===false?'inactive':'unknown'} · ${amount(p.lendingPercent,'percent')}`]:[]),
      ...(reference?[`Reference: ${reference}`]:[]),
      ...(until?[`Lending until: ${until}`]:[]),
      ...(poolModels.length?[`Available models (${poolModels.length}): ${poolModels.join(', ')}`]:[]),
      ...poolPeers,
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
  const topModels=showAvailableModels(op,root.availableModels);
  const topPeers=showPeerMembers(op,root.members);
  const generated=time(root.generatedAt),expires=time(root.expiresAt);
  const notes=[...(change?[lendingNote(root.pools,provider,change)]:[]),
    ...(topModels.length?[`Available models (${topModels.length}${Array.isArray(root.availableModels) && root.availableModels.length>topModels.length?` of ${root.availableModels.length}`:''}): ${topModels.join(', ')}`]:[]),
    ...(topPeers.length?[`Anonymized pool peers: ${topPeers.join(' · ')}`]:[]),
    ...(generated?[`Checked: ${generated}`]:[]),...(expires?[`Key expires: ${expires}`]:[]),
    change?'Snapshot returned with your lending change.':
      'Read-only snapshot for this key. Stale or unavailable readings do not predict route availability. Lending is not changed.'];
  if(trimmed||rows.length+blockingRows.length>maxRows||(Array.isArray(blocks?.schedules)&&blocks.schedules.length>60)||
    (Array.isArray(blocks?.modelCaps)&&blocks.modelCaps.length>80))notes.push('Only a bounded portion of the pool report is shown.');
  // Keep schedules and model caps reachable even when accounts have many model windows.
  if(rows.length+blockingRows.length>maxRows){
    rows.length=maxRows-blockingRows.length;
    rows.unshift(...blockingRows);
  }else rows.push(...blockingRows);
  if(rows.some(row=>row.details?.some(detail=>detail.startsWith('Reference: '))))
    notes.push('Consent pools show a Reference. Change your own lending with /omniroute usage pools lend <provider> <reference> <percent> [--until <ISO date-time>] or withdraw <provider> <reference>.');
  return {title:`omniroute quota pools · ${provider}${change?' · lending updated':''}`,headers:['Pool','Limit or policy','Share / cap','Remaining / state'],rows,notes,
    empty:'No quota pools reported for this provider and key.'};
}

function lendingError(error:unknown,withdraw:boolean,provider:string):unknown {
  if(!(error instanceof GatewayError))return error;
  const {status,code,retryAfterSeconds}=error;
  const read=`/omniroute usage pools ${provider}`;
  let message:string;
  switch(status){
    case 401: message='omniroute lending change refused (HTTP 401): the gateway did not accept this key.';break;
    case 403: message=withdraw?'omniroute lending withdrawal refused (HTTP 403): this key lacks the self:usage scope.':
      'omniroute lending change refused (HTTP 403): this key lacks the self:usage scope, or the pool is not in consent mode (lending is not enabled for it).';break;
    case 404: message=`omniroute lending change refused (HTTP 404): this gateway has no quota self-service (QUOTA_SELF_PANEL), or that pool reference is not one of your pools for this provider. Read the pools again with ${read} and copy the Reference.`;break;
    case 400: message='omniroute lending change rejected (HTTP 400): check the percentage (0-100), the pool reference and that the deadline is a future time; the gateway clock may differ from this machine.';break;
    case 429: message=`Too many lending changes for this key (HTTP 429; the gateway allows 20 per minute). ${retryAfterSeconds?`Try again in ${retryAfterSeconds} s.`:'Try again in a minute.'}`;break;
    default:
      if(status!==undefined&&status>=500)message=`omniroute lending change failed on the gateway (HTTP ${status}). The change may or may not have been applied; read ${read} before retrying.`;
      else if(code==='timeout'||code==='network'||code==='too-large'||code==='invalid-json'||code==='too-deep')
        message=`omniroute lending change outcome unknown (${code}). Read ${read} to check before retrying.`;
      else return error;
  }
  return new GatewayError(message,code,status,error.policyCode,error.serviceCode,retryAfterSeconds);
}

async function lend(op:Operation,args:string,withdraw:boolean):Promise<void> {
  const usage=withdraw?withdrawUsage:lendUsage;
  const [provider,pool,percentText,flag,value,extra]=args.split(/\s+/,6);
  if(!provider||!pool||!providerSegment.test(provider)||!poolRef.test(pool)||op.hasSecret(provider)||op.hasSecret(pool)||
    (withdraw?percentText!==undefined:!percentText||!/^(?:[1-9]\d?|100)$/.test(percentText))){op.notify(usage,'warning');return;}
  let until:number|undefined,iso:string|undefined;
  if(flag!==undefined){
    const deadline=flag==='--until'&&extra===undefined?value:
      value===undefined&&flag.startsWith('--until=')?flag.slice('--until='.length):undefined;
    if(!deadline||op.hasSecret(deadline)){op.notify(usage,'warning');return;}
    const parts=untilPattern.exec(deadline);
    iso=parts?usageTimestamp(`${parts[1]}${parts[2]??':00'}${parts[3]}`):undefined;
    if(!iso||op.hasSecret(iso)){op.notify(usage,'warning');return;}
    until=Date.parse(iso);
    if(until<=Date.now()){op.notify('The lending deadline must be a future time. No request sent.','warning');return;}
    if(until<100_000_000_000||until>8_640_000_000_000_000){op.notify(usage,'warning');return;}
  }
  const live=()=>op.current()&&!op.signal.aborted;
  const eligible=()=>canConfirmRemoteMutation(op);
  if(!eligible()){if(live())op.notify(mutationRefusal,'warning');return;}
  const percent=withdraw?0:Number(percentText),host=op.safe(new URL(op.config.baseUrl).host,300);
  const refresh='This is saved and audited on the gateway. The gateway answers with a fresh quota snapshot, and refreshing a stale upstream reading can trigger billable inference.';
  const title=withdraw?'Withdraw omniroute quota lending?':'Change omniroute quota lending?';
  const description=withdraw?`Withdraw your lending consent (set it to 0%) in pool ${pool} (provider ${provider}) on ${host}. ${refresh}`:
    `Record your consent on ${host} to lend ${percent}% in pool ${pool} (provider ${provider}), ${iso?`until ${iso}`:'with no end time (it stays until you withdraw it)'}. Other keys in this pool may then borrow against your share. ${refresh}`;
  let approved:boolean;
  try{approved=await op.confirm(title,description,1);}
  catch(error){
    if(error instanceof GatewayError&&error.code==='config'&&live()&&!eligible()){op.notify(mutationRefusal,'warning');return;}
    throw error;
  }
  if(!live())return;
  if(!eligible()){op.notify(mutationRefusal,'warning');return;}
  if(approved!==true)return;
  const expired=()=>until!==undefined&&until<=Date.now();
  if(expired()){op.notify(expiredDeadline,'warning');return;}
  const body={pool,lendingPercent:percent,...(until===undefined?{}:{lendingUntil:until})};
  let payload:unknown;
  try{payload=await op.request(`me/quota/${provider}`,{method:'PATCH',body},()=>eligible()&&!expired());}
  catch(error){
    if(error instanceof GatewayError&&error.code==='config'&&live()){
      if(!eligible()){op.notify(mutationRefusal,'warning');return;}
      if(expired()){op.notify(expiredDeadline,'warning');return;}
    }
    throw lendingError(error,withdraw,provider);
  }
  if(live())await op.report(poolReport(op,provider,payload,{ref:pool,percent,until}));
}

export const quotaCommands:OperationCommand[]=[{name:'usage pools',description:'Read quota pools (confirmation required) or record lending consent: [provider | lend <provider> <pool> <percent> [--until ISO] | withdraw <provider> <pool>]',
  complete:prefix=>/\s/.test(prefix.trimStart())?[]:['lend','withdraw'].filter(choice=>choice.startsWith(prefix.trimStart())),
  async run(op,args){
    const command=args.trim(),first=command.split(/\s+/,1)[0];
    if(first==='lend'||first==='withdraw')return lend(op,command.slice(first.length).trimStart(),first==='withdraw');
    const input=command||await op.input('Quota pools: provider ID or alias','e.g. codex');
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
