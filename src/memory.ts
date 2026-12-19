import {isAbsolute} from 'node:path';
import type {ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import type {ActionHost} from './command-router.ts';
import {asRecord} from './gateway.ts';
import {trustedRoot} from './login.ts';
import type {Operation,OperationCommand,OperationHost} from './operations.ts';
import {inspectMemorySettings,loadMemoryHost,memoryAmbientOptions,memoryKeyReference,memoryModelIsSafe,memoryOverlaySettings,memoryPrefixVariable} from './memory-host.ts';
import {branchRevision} from './recovery.ts';
import {embeddingRoute} from './retrieval.ts';

export {memoryKeyReference} from './memory-host.ts';
const cleanPrefix=`Remove ${memoryPrefixVariable} from the launch environment and project dotenv, then quit and relaunch OMP from a clean trusted workspace. A blank native setting does not clear an ambient query prefix.`;
const probe='OmniRoute embedding setup dimension check.';
const maxDimensions=16384;
const safeProfile=/^[a-z0-9][a-z0-9._-]{0,63}$/i;
export interface MemoryTarget {dbPath:string;scoping:'global'|'per-project'|'per-project-tagged';bank:string}
export type MemoryIndex=({state:'empty'}|{state:'indexed';groups:{model:string|null;dimensions:number;count:number}[];
 liveRows:number;widths:number[];fingerprint:string})&MemoryTarget;
export interface MemoryHost {
 readonly profileName:string;
 readonly freshDbPath:string;
 ready():boolean;
 inspect():MemoryIndex|undefined;
 publish(content:string,reindex:boolean,current:()=>boolean):string;
}

function memoryOperator(ctx:ExtensionContext){
 return ctx.hasUI===true && ctx.mode==='tui' && ctx.agent?.kind==='main' && !ctx.toolContext && ctx.isIdle?.()===true &&
  ctx.hasPendingMessages?.()===false && ctx.isProjectTrusted?.()===true && ctx.sessionModes?.getState().plan.status!=='active';
}

/** Local operator action: never enter runOperation or resolve a gateway credential. */
export function registerMemoryCheck(menu:ActionHost,host:OperationHost){
 menu.add('memory check',{description:'Check the native memory launch settings (local; no inference or writes)',
  async handler(args,ctx){
   if(!memoryOperator(ctx))return;
   const {provider,profileDir}=host,{state,inspection}=provider,{config}=state;
   if(!config.memorySetup){ctx.ui.notify('Use native /memory and /settings → Memory. The OmniRoute memory check is not enabled.','info');return;}
   if(args.trim()){ctx.ui.notify('Usage: /omniroute memory check','warning');return;}
   const {modelRegistry,sessionManager,cwd}=ctx,id=sessionManager?.getSessionId?.(),leaf=sessionManager?.getLeafId?.(),branch=branchRevision(ctx);
   const lifetime=inspection.diagnosticSignal,source=provider.sourceWitness?.(ctx);
   const current=()=>memoryOperator(ctx) && !!lifetime && !lifetime.aborted && provider.inspection===inspection &&
    inspection.diagnosticSignal===lifetime && provider.state===state && state.config===config && host.profileDir===profileDir &&
    ctx.modelRegistry===modelRegistry && ctx.sessionManager===sessionManager && ctx.cwd===cwd && !!id && leaf!==undefined &&
    sessionManager.getSessionId()===id && sessionManager.getLeafId()===leaf && sessionManager.getCwd()===cwd &&
    branchRevision(ctx)===branch && source===provider.sourceWitness?.(ctx) && provider.ownsSource(ctx);
   if(!current()){ctx.ui.notify('Memory check: the active operator scope is unavailable. Use native /memory and /settings → Memory.','warning');return;}
   const report=await inspectMemorySettings(ctx,profileDir,config.baseUrl,current);
   if(!current())return;
   ctx.ui.notify(report??'Memory check unsupported in this host or settings scope. Use native /memory and /settings → Memory.','info');
  },
 });
}

function dimensions(result:unknown):number|undefined {
 const data=asRecord(result)?.data;
 if(!Array.isArray(data) || data.length!==1)return;
 const row=asRecord(data[0]),vector=row?.embedding;
 if(row?.index!==0 || !Array.isArray(vector) || vector.length<1 || vector.length>maxDimensions)return;
 let nonzero=false;
 for(const coordinate of vector){
  if(typeof coordinate!=='number')return;
  const value=Math.fround(coordinate);
  if(!Number.isFinite(value))return;
  if(value!==0)nonzero=true;
 }
 return nonzero?vector.length:undefined;
}

function launchNotice(file:string,profile:string,cwd:string){
 const windows=process.platform==='win32';
 const quote=(value:string)=>`'${value.replaceAll("'",windows?"''":"'\\''")}'`;
 const command=`omp --profile ${quote(profile)} --cwd ${quote(cwd)} --config ${quote(file)}`;
 const launch=windows?`if ($env:${memoryKeyReference} -and -not $env:${memoryPrefixVariable}) { ${command} } else { throw 'Set the dedicated Mnemopi key and clear the ambient query prefix first' }`:
  `test -n "\${${memoryKeyReference}:-}" && test -z "\${${memoryPrefixVariable}:-}" && export ${memoryKeyReference} && ${command}`;
 return `Saved the reviewed launch overlay; no native settings or memory were changed.\n${file}\n`+
  `From a trusted shell and trusted workspace, securely export ${memoryKeyReference} with a dedicated embedding-only key for this gateway (no key on the command line or in project dotenv). `+
  `${cleanPrefix} A clean parent environment alone does not prevent OMP from loading project dotenv. `+
  `Review the saved overlay and launch with it last, without another settings override. Close other sessions using the selected store before launching. `+
  `A trusted OMNIROUTE_MEMORY_SETUP=true also enables the separate, consented setup probe. The overlay does not set this flag. Use /omniroute memory check when enabled, or native /memory and /settings → Memory.\n${launch}`;
}

export function createMemoryCommand(loadHost:(op:Operation)=>Promise<MemoryHost|'active-overlay'|undefined>):OperationCommand {
 return {name:'memory setup',description:'Review native Mnemopi embeddings or a native index migration (interactive only)',
  complete:prefix=>'reindex'.startsWith(prefix)?['reindex ']:[],
  async run(op,args){
   if(!op.config.memorySetup){op.notify('Set OMNIROUTE_MEMORY_SETUP=true in a trusted launch environment to enable memory setup.','warning');return;}
   const {ctx}=op,session=ctx.sessionManager;
   const id=session?.getSessionId?.(),cwd=ctx.cwd,profileDir=op.profileDir;
   let leaf=session?.getLeafId?.();
   const allowed=()=>!op.fromTool && !op.background && memoryOperator(ctx);
   const current=()=>allowed() && op.current() && op.catalogCurrent() && !!id && leaf!==undefined &&
    ctx.sessionManager===session && ctx.cwd===cwd && op.profileDir===profileDir && session.getSessionId()===id && session.getLeafId()===leaf &&
    session.getCwd()===cwd;
   const changed=()=>op.notify('Session, gateway catalog, native settings or memory index changed. No overlay was saved.','warning');
   if(!allowed() || !profileDir || !isAbsolute(profileDir) || !isAbsolute(cwd)){
    op.notify('Open this command as the idle operator in the main OMP terminal with an active profile.','warning');return;
   }
   if(!current()){op.notify('Refresh the live omniroute catalog for this session before reviewing memory setup.','warning');return;}
   const prefixClear=()=>!process.env[memoryPrefixVariable];
   if(!prefixClear()){op.notify(cleanPrefix,'warning');return;}
   let root:string;
   try{
    root=trustedRoot(op.config.baseUrl);
    if(op.hasSecret(root) || op.hasSecret(decodeURIComponent(root)) || op.safe(root,2048)!==root)throw new Error();
   }catch{op.notify('Memory setup needs a trusted, credential-free HTTPS or loopback API root.','warning');return;}
   const input=args.trim(),reindex=input==='reindex'||input.startsWith('reindex ');
   let model=reindex?input.slice(7).trim():input;
   const catalog=op.catalog;
   const eligible=(value:string)=>memoryModelIsSafe(value) && !op.hasSecret(value) && op.safe(value,300)===value &&
    catalog.metadata.get(value)?.kind==='embedding'?embeddingRoute(catalog,value):undefined;
   if(!model){
    const choices:string[]=[];
    for(const [candidate] of catalog.metadata){if(eligible(candidate))choices.push(candidate);if(choices.length>=200)break;}
    if(!choices.length){op.notify('No usable embedding model is present in the current omniroute catalog.','warning');return;}
    model=await op.choose('Choose an exact embedding model (or pass its exact ID)',choices)??'';
    if(!model)return;
    if(!current()){changed();return;}
   }
   const metadata=catalog.metadata.get(model);
   const matches=eligible(model);
   if(!matches || metadata?.kind!=='embedding'){
    op.notify('Use /omniroute memory setup [reindex] <exact discovered embedding ID>, without a provider selector or modifiers.','warning');return;
   }
   const host=await loadHost(op);
   if(!current()){changed();return;}
   if(host==='active-overlay'){
    op.notify('Native memory setup cannot run with an active --config or PI_CONFIG_FILES overlay. Quit and relaunch without overlays to run setup, or use /omniroute memory check to inspect the active launch.','warning');return;
   }
   if(!host || !safeProfile.test(host.profileName)){
    op.notify('Native memory setup is unsupported in this host or settings scope. Use the main profile terminal; native settings are under /settings → Memory.','warning');return;
   }
   const ready=()=>current() && prefixClear() && host.ready() && op.catalog===catalog;
   const cannotProceed=()=>{if(!prefixClear())op.notify(cleanPrefix,'warning');else changed();};
   if(!ready()){cannotProceed();return;}
   const existing=host.inspect();
   if(reindex && existing?.state!=='indexed'){
    op.notify('No reviewable existing Mnemopi store was found. Use /omniroute memory setup without reindex for an isolated new store. Nothing was changed.','warning');return;
   }
   if(reindex && existing?.state==='indexed' && existing.groups.some(row=>row.model===model)){
    op.notify('The existing index already has this model stamp. OMP cannot prove endpoint identity or force a same-ID vector rebuild; choose a different exact model or an isolated new store.','warning');return;
   }
   const dbPath=reindex?existing!.dbPath:host.freshDbPath;
   if([dbPath,cwd,host.profileName].some(value=>op.hasSecret(value) || op.safe(value,2048)!==value)){
    op.notify('The resolved profile or directory cannot be safely included in a launch overlay.','warning');return;
   }
   const target=reindex?'the current native bank only':'a new isolated profile store (existing banks are untouched)';
   const observed=existing?.state==='indexed'?`${existing.liveRows} live rows and ${existing.groups.reduce((sum,row)=>sum+row.count,0)} stored vectors, `+
    (existing.groups.some(row=>row.model!==model)?'different model stamps present':'no different model stamp observed'):
    existing?.state==='empty'?'no existing native store found':'existing index could not be safely inspected';
   const detail=existing?.state==='indexed' && existing.groups.length?
    ` Observed widths: ${[...new Set(existing.groups.map(row=>row.dimensions))].slice(0,8).join(', ')}.`:'';
   if(!await op.confirm('Send one synthetic embedding dimension check?',
    `Gateway: ${root}\nExact model: ${model}\nPlan: ${target}.\nExisting index: ${observed}.${detail}\n`+
    'Send one fixed synthetic sentence through the active OmniRoute credential. It may be billed; no memories or queries are sent by this command.'))return;
   if(!ready()){cannotProceed();return;}
   let served:string|undefined;
   const result=await op.request('embeddings',{method:'POST',body:{model,input:[probe]},maxBytes:512*1024,
    onServedModel:value=>{served=value;}},ready);
   // Accounting may append a checkpoint. The transport separately fences tree navigation.
   leaf=session.getLeafId();
   if(!ready()){cannotProceed();return;}
   const response=asRecord(result);
   if(response?.error || !matches(response?.model) || served!==undefined && !matches(served)){
    op.notify('The embedding probe did not identify the selected route. No overlay was saved. Check the gateway before repeating this paid request.','warning');return;
   }
   const width=dimensions(result),expected=metadata.raw.dimensions;
   if(!width || expected!==undefined && expected!==width){
    op.notify('The embedding probe did not return one usable vector matching the advertised dimensions. No overlay was saved; verify gateway behavior before repeating the paid probe.','warning');return;
   }
   if(reindex && existing?.state==='indexed' && existing.widths.some(value=>value!==width)){
    op.notify('The native index has a fixed vector dimension incompatible with this probe. Use an isolated new store; no in-place changes were made.','warning');return;
   }
   const overlay=JSON.stringify(memoryOverlaySettings(dbPath,reindex?existing!.bank:'default',root,model),null,2)+'\n';
   const ambient=memoryAmbientOptions.filter(([name])=>process.env[name]!==undefined);
   if(!await op.confirm(reindex?'Save launch overlay for native memory reindex?':'Save native memory launch overlay?',
    `Gateway: ${root}\nExact model: ${model}\nVerified embedding dimensions: ${width}\nStore: ${dbPath}\n`+
    `Save an opt-in profile overlay for ${target}. No profile config, project file, history or memory data is changed by saving. `+
    `This overlay addresses one isolated bank directly; use it only from the reviewed working directory. The key is an external ${memoryKeyReference} reference, never copied.\n`+
    (reindex && existing?.state==='indexed'?`When you explicitly launch OMP with this overlay, native Mnemopi opens the selected ${existing.scoping} bank and may send all live stored memory text (${existing.liveRows} rows observed) to rebuild/backfill vectors. `:
    'Only subsequent memory operations in the launched session can send stored memory text or queries. ')+
    'Native memory operations may send stored memory text and queries through OmniRoute to its upstream embedder and incur charges outside this extension’s spend controls. Native Mnemopi can retry and follows gateway redirects; use a trusted non-redirecting gateway and a restricted key. Automatic turn recall and retention are disabled; explicit tools remain available to the agent. '+
    (ambient.length?`Review these ambient settings before launch: ${ambient.map(([name,effect])=>`${name} ${effect}`).join('; ')}. `:'')+
    'A blank query prefix can inherit from the environment or project dotenv; check both before launching.'))return;
   if(!ready()){cannotProceed();return;}
   if(reindex){
    const now=host.inspect();
    if(now?.state!=='indexed' || existing?.state!=='indexed' || now.fingerprint!==existing.fingerprint || now.dbPath!==existing.dbPath){changed();return;}
   }
   if(op.hasSecret(overlay)){op.notify('The overlay would include a private identifier. Nothing was saved.','warning');return;}
   // `publish` verifies the current scope at the last moment and never starts OMP.
   let file:string;
   try{file=host.publish(overlay,reindex,ready);}
   catch{op.notify('Could not publish the reviewed overlay without replacing an existing file. Check profile permissions; verify the paid probe before repeating.','warning');return;}
   op.notify(launchNotice(file,host.profileName,cwd));
  },
 };
}

export const memoryCommand:OperationCommand=createMemoryCommand(loadMemoryHost);
