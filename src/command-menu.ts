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
import {modelQueryPath} from './model-argument.ts';
import {quotaCommands} from './usage-pools.ts';
import {onlineActions,onlineCommands} from './online-tools.ts';
import {leaseCommand} from './leases.ts';
import {SearchMetrics,searchCommands} from './web-search.ts';
import {runModelQuery} from './model-query.ts';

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
    ...onlineCommands.filter(command=>flags.onlineTools || command.name.startsWith('context '))];
  commands.push({name:modelQueryPath,description:'Request a filtered gateway shortlist without replacing the local catalog',run:runModelQuery});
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
  if(flags.managementApi)commands.push(...(await import('./management.ts')).managementCommands);
  if(flags.media){
    const [audio,documents]=await Promise.all([import('./audio-tools.ts'),import('./documents.ts')]);
    commands.push(...audio.audioCommands,...documents.documentCommands);
    actions.push(...audio.audioActions,...documents.documentActions);
  }
  return {commands,search,actions,receipts};
}
