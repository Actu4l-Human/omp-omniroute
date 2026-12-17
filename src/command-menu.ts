import type {ExtensionAPI} from '@oh-my-pi/pi-coding-agent';
import type {FeatureOptions} from './catalog.ts';
import type {OperationCommand} from './operations.ts';
import {activityCommands} from './activity.ts';
import {monitorCommand} from './background.ts';
import {recoveryCommand} from './recovery.ts';
import {createReceipts} from './receipts.ts';
import type {NativeAction} from './native-api.ts';
import {routingCommands} from './subagent-routing.ts';
import type {registerNativeTools} from './native-tools.ts';
import {explorerCommands} from './explorer.ts';
import {roleCommands} from './roles.ts';
import {quotaCommands} from './usage-pools.ts';
import {onlineActions,onlineCommands} from './online-tools.ts';
import {leaseCommand} from './leases.ts';
import {SearchMetrics,searchCommands} from './web-search.ts';

export interface CommandFeatures {
  commands:OperationCommand[];
  actions:NativeAction[];
  search?:SearchMetrics;
  tools?:Awaited<ReturnType<typeof registerNativeTools>>;
  receipts:ReturnType<typeof createReceipts>;
}

export async function commandFeatures(pi:ExtensionAPI,flags:FeatureOptions):Promise<CommandFeatures>{
  const receipts=createReceipts(pi);
  const actions=flags.onlineTools?[...onlineActions]:[];
  const commands=[...roleCommands,...explorerCommands,...quotaCommands,...activityCommands,...routingCommands,
    ...onlineCommands.filter(command=>flags.onlineTools || command.name==='omniroute-tokens')];
  const search=flags.webSearch?new SearchMetrics():undefined;
  if(search)commands.push(...searchCommands(search));
  if(flags.leases)commands.push(leaseCommand);
  commands.push(receipts.command);
  if(flags.backgroundJobs)commands.push(monitorCommand);
  if(flags.sessionRecovery)commands.push(recoveryCommand);
  if(flags.memorySetup)commands.push((await import('./memory.ts')).memoryCommand);
  if(flags.retrieval){
    const {retrievalActions,retrievalCommands}=await import('./retrieval.ts');
    commands.push(...retrievalCommands);actions.push(...retrievalActions);
  }
  if(flags.jobs)commands.push(...(await import('./jobs.ts')).jobCommands);
  if(flags.batches)commands.push(...(await import('./batches.ts')).batchCommands);
  if(flags.media){
    const [audio,documents]=await Promise.all([import('./audio-tools.ts'),import('./documents.ts')]);
    commands.push(...audio.audioCommands,...documents.documentCommands);
    actions.push(...audio.audioActions,...documents.documentActions);
  }
  return {commands,search,actions,receipts};
}

// OMP snapshots completions before the first sign-in. Keep those exact callbacks
// registered; after login they dispatch to the installed command implementations.
export function onboardingMenu(pi:ExtensionAPI,flags:FeatureOptions,commands:OperationCommand[]):ExtensionAPI {
  type Definition=Parameters<ExtensionAPI['registerCommand']>[1];
  const slots=new Map<string,Definition|undefined>();
  function add(name:string,description:string){
    slots.set(name,undefined);
    pi.registerCommand(name,{description,
      getArgumentCompletions:(...args)=>slots.get(name)?.getArgumentCompletions?.(...args)??null,
      handler:async(args,ctx)=>{
        const command=slots.get(name);
        if(command)return command.handler(args,ctx);
        ctx.ui.notify('omniroute is not connected. Use /login omniroute to connect or /omniroute-setup to check this profile.','info');
      },
    });
  }
  const core:Record<string,string>={
    doctor:'Check omniroute credentials, catalog, permissions and role assignments',
    usage:'View usage, spend, sessions, resets, history and shared pools',
    sessions:'Inspect key-scoped gateway sessions',spend:'View costs by key, project, model or session',
    status:'Show local discovery and provider status',changes:'Review catalog changes',refresh:'Refresh the omniroute model catalog',
    controls:'Show or change omniroute request controls',widget:'Manage the optional status widget',
    requests:'Inspect recent requests, retries and costs',last:'Inspect the latest request in this session',
    cache:'View cache, compression and provider changes',model:'Browse, compare or select omniroute models',
  };
  add('omniroute','Open the omniroute control center');
  if(flags.remoteCompaction)core.compact='Review and compact the current eligible Responses history';
  if(flags.video)core.video='Generate video or manage Fal jobs with confirmation';
  if(flags.imageEdit)core['image-edit']='Edit local images with confirmation';
  for(const [suffix,description] of Object.entries(core))add(`omniroute-${suffix}`,description);
  for(const {name,description} of commands)add(name,description);
  const register:ExtensionAPI['registerCommand']=(name,definition)=>{
    if(slots.has(name))slots.set(name,definition);
    else pi.registerCommand(name,definition);
  };
  // The loader binds provider registration after startup. Read methods from
  // the live API, retaining its private receiver, not a pre-login snapshot.
  return new Proxy(pi,{get(target,key){
    if(key==='registerCommand')return register;
    const member=Reflect.get(target,key,target);
    return typeof member==='function'?member.bind(target):member;
  }});
}
