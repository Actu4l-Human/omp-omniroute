import type {ExtensionAPI,ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import type {FeatureOptions} from './catalog.ts';
import {actionEffect,effectDescription} from './action-effects.ts';
import {managementDisabledMessage} from './gateway.ts';
import {completeOmniRouteArguments,type ComposerSnapshot} from './composer.ts';

const topics={
  usage:'Quotas, budgets, spend and gateway sessions',
  model:'Browse models or inspect an exact gateway ID',
  requests:'Inspect recent requests, costs, retries and cache behavior',
  status:'Local status, catalog changes and refresh',
  doctor:'Check gateway authentication and permissions',
  route:'Routing, combos, OMP roles and subagents',
  context:'Estimate context or count input tokens',
  setup:'Connection and provider settings',
  jobs:'Manage enabled jobs and status checks',
  media:'Use configured media services',
  online:'Inspect search activity or use enabled online services',
  memory:'Manage enabled memory and retrieval features',
};
type Topic=keyof typeof topics;
export type ActionPath=Topic|`${Topic} ${string}`;
type Complete=NonNullable<Parameters<ExtensionAPI['registerCommand']>[1]['getArgumentCompletions']>;
export interface MenuAction {
  description:string;
  handler:(args:string,ctx:ExtensionContext)=>Promise<void>;
  getArgumentCompletions?:Complete;
}
export interface ActionHost {
  pi:ExtensionAPI;
  add:(path:ActionPath,action:MenuAction)=>void;
}

// Parse only the namespace and one optional action. Quoting, flags, paths and
// arbitrary text belong to the leaf handler, not to the command dispatcher.
function split(input:string):[string,string?]{
  const at=input.search(/[ \t]/);
  return at===-1?[input]:[input.slice(0,at),input.slice(at).replace(/^[ \t]+/,'')];
}
// OMP does not list every file command or prompt template via getCommands.
// Consume only our former names, never a user's unrelated /omniroute-* prompt.
const retired:Readonly<Record<string,ActionPath>>={
  setup:'setup',profile:'setup profile',icon:'setup icon',controls:'setup controls',widget:'setup widget',
  doctor:'doctor',status:'status',refresh:'status refresh',changes:'status changes',model:'model',tokens:'context count',compact:'context compact',
  usage:'usage',spend:'usage spend',sessions:'usage sessions',quota:'usage pools',reconcile:'usage reconcile',budget:'usage guard',
  requests:'requests',last:'requests latest',cache:'requests cache',performance:'requests performance',timeline:'requests timeline',
  receipts:'requests receipts',recovery:'requests recovery',routing:'route',combos:'route combos',roles:'route roles',
  subagents:'route subagents',lease:'route lease',jobs:'jobs',batches:'jobs batches',monitors:'jobs monitors',
  'image-edit':'media edit',video:'media video',voices:'media voices',translate:'media translate',music:'media music',
  sound:'media sound',ocr:'media ocr',upscale:'media upscale',search:'online search',fetch:'online fetch',map:'online map',
  classify:'online classify',moderate:'online moderate',memory:'memory setup','semantic-index':'memory index',
  'semantic-search':'memory search','semantic-reindex':'memory reindex','semantic-forget':'memory forget',
};
const unknown='Unknown or unavailable action. Use /omniroute help for the enabled actions.';
const rootHelp='Use /omniroute help <topic> for actions. Native OMP: /login omniroute, /model and /usage.';
const modelHelp='/omniroute model -- <literal-id> · Inspect the exact gateway ID\n/omniroute model --health <id> · Explicit gateway health read · no inference';

/** OMP snapshots command definitions before first login. Keep one stable
 * callback and bind the authenticated actions to this installation only. */
export function createCommandRouter(pi:ExtensionAPI){
  const actions=new Map<string,MenuAction>();
  const available=new Set<string>();
  let open:((ctx:ExtensionContext)=>Promise<void>)|undefined;
  let snapshot:(()=>ComposerSnapshot|undefined)|undefined;
  let features:(FeatureOptions & {liveQuotaRefresh?:boolean})|undefined;
  let inactive='Connect with /login omniroute.';
  const add:ActionHost['add']=(path,action)=>{
    if(actions.has(path))throw new Error(`Duplicate omniroute action: ${path}`);
    actions.set(path,action);
    available.add(split(path)[0]);
  };
  const groups=()=>Object.entries(topics).filter(([name])=>available.has(name));
  function help(ctx:ExtensionContext,topic=''){
    if(topic&&!available.has(topic)){ctx.ui.notify(open?unknown:inactive,'warning');return;}
    const rows=topic?[...actions].filter(([path])=>split(path)[0]===topic).map(([path,action])=>{
      const effect=actionEffect(path,!!features?.liveQuotaRefresh);
      return [path,effect?`${action.description} · ${effectDescription[effect]}`:action.description];
    }):groups();
    const intro=topic?`/omniroute ${topic}`:open?rootHelp:inactive;
    ctx.ui.notify([intro,...rows.map(([path,description])=>`/omniroute ${path}  ${description}`),
      ...(topic==='model' && actions.has('model')?[modelHelp]:[])].join('\n'),'info');
  }
  async function invoke(path:string,args:string,ctx:ExtensionContext){
    const action=actions.get(path);
    if(action)return action.handler(args,ctx);
    if(available.has(path)&&!args)return help(ctx,path);
    ctx.ui.notify(open?unknown:inactive,'warning');
  }
  async function run(input:string,ctx:ExtensionContext){
    const [group,tail]=split(input.trimStart());
    if(!group)return open&&ctx.hasUI&&ctx.mode==='tui'?open(ctx):help(ctx);
    if(group==='help')return help(ctx,tail?.trim());
    if(tail){
      const [sub,args]=split(tail),path=`${group} ${sub}`;
      if(group==='model' && (sub==='--' || sub==='--health'))return invoke(group,tail,ctx);
      if(actions.has(path))return invoke(path,args??'',ctx);
      if(path==='route reset' && actions.has('route')){
        ctx.ui.notify(managementDisabledMessage,'warning');return;
      }
      if(path==='memory check' || group==='memory' && !actions.has('memory search') && sub==='search' && args?.trim()==='local'){
        ctx.ui.notify('Use native /memory for status and /settings → Memory for configuration.','info');return;
      }
    }
    return invoke(group,tail??'',ctx);
  }
  function enabled(path:string,value:string){
    if(!features)return true;
    if(path==='jobs' && (value==='agent' || value==='reattach'))return features.remoteAgents;
    if(path==='jobs' && value==='recovery watch')return features.backgroundJobs;
    if((path==='jobs' || path==='jobs batches' || path==='media video') && value==='watch')return features.backgroundJobs;
    if((path==='media video' || path==='media edit') && value==='--background')return features.backgroundJobs;
    if(path==='context count' && value==='messages')return features.onlineTools;
    return true;
  }
  const complete:Complete=prefix=>{
    if(prefix.length>4096||/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(prefix))return null;
    const [group,tail]=split(prefix.trimStart());
    if(tail===undefined||group==='help'){
      const items=groups().filter(([name])=>name.startsWith(tail??group))
        .map(([name,description])=>({value:tail===undefined?name:`help ${name}`,label:name,description}));
      if(tail===undefined&&'help'.startsWith(group))items.push({value:'help',label:'help',description:'List enabled topics or explain one topic'});
      return items.length?items:null;
    }
    if(!available.has(group))return null;
    const [sub,rest]=split(tail),pair=`${group} ${sub}`;
    const nested=rest!==undefined&&actions.has(pair) && !(group==='model' && (sub==='--' || sub==='--health'));
    const path=nested?pair:group,argument=nested?rest:tail;
    const items:NonNullable<ReturnType<Complete>>=[];
    if(rest===undefined){
      for(const [name,action] of actions){
        if(name.startsWith(pair)){
          const effect=actionEffect(name,!!features?.liveQuotaRefresh);
          items.push({value:name,label:name.slice(group.length+1),description:effect?`${action.description} · ${effectDescription[effect]}`:action.description});
        }
      }
    }
    const action=actions.get(path);
    if(action){
      const scoped=features?.composer || path==='model' || path==='online moderate';
      const matches=(scoped?completeOmniRouteArguments(path,argument,snapshot?.(),
        path==='model'?first=>actions.has(`model ${first}`):undefined):null)??action.getArgumentCompletions?.(argument);
      // OMP replaces the whole argument prefix, including the group and action.
      if(matches)for(const item of matches)if(enabled(path,item.value.trim())){
        const effect=path==='model'?undefined:actionEffect(path,!!features?.liveQuotaRefresh,item.value.trim());
        const describe=effect && (effect==='May bill' || effect==='Review' || path==='memory search');
        items.push({...item,value:`${path} ${item.value}`,...(describe?{
          description:item.description?`${item.description} · ${effectDescription[effect]}`:effectDescription[effect],
        }:{})});
      }
    }
    return items.length?items:null;
  };
  pi.registerCommand('omniroute',{
    description:'Open the gateway control center · usage, models, requests, setup and help',
    getArgumentCompletions:complete,handler:run,
  });
  // An unknown slash command can otherwise become a prompt. Refuse obsolete
  // invocations locally in hosts that send input events; never replay their text.
  pi.on?.('input',(event,ctx)=>{
    const text=event.text.trimStart();
    if(/^\/omniroute[^\S ]/.test(text) || (text!==event.text && /^\/omniroute(?: |$)/.test(text))){
      ctx.ui.notify('Nothing sent. Start with /omniroute and separate the action with a space. See /omniroute help.','warning');
      return {handled:true};
    }
    const suffix=/^\/omniroute-([a-z][a-z-]*)(?=\s|$)/.exec(text)?.[1];
    if(!suffix || !Object.hasOwn(retired,suffix) || pi.getCommands?.().some(c=>c.name===`omniroute-${suffix}`))return;
    const path=/^\/omniroute-tokens\s+local(?:\s|$)/.test(text)?'context local':
      /^\/omniroute-usage\s+pools(?:\s|$)/.test(text)?'usage pools':retired[suffix];
    const messages=/^\/omniroute-tokens\s+messages(?:\s|$)/.test(text);
    // Render only extension constants. Do not transfer any original prompt,
    // path, grant, response ID or flags to a new action or the composer.
    const hint=actions.has(path) && (!messages || features?.onlineTools)
      ?`Use /omniroute ${path}${messages?' messages':''}.${path==='context count' && !messages?' Now local by default.':''} `:'';
    ctx.ui.notify(`That command was retired. Nothing sent. ${hint}See /omniroute help.`,'warning');
    return {handled:true};
  });
  // Scan at most the namespace + two short verbs. Never pass the rest of the
  // draft to a parser, snapshot, logger, hint, picker, or submit transform.
  function decorate(text:string){
    const prefix=/^\/omniroute +([a-z][a-z-]{0,23})(?= |$)(?: +([a-z][a-z-]{0,23})(?= |$))?/.exec(text.slice(0,65));
    if(!prefix || (prefix[0].length===65 && text.length>65))return [];
    const [,group,leaf]=prefix,path=`${group} ${leaf}`;
    const nested=leaf!==undefined && actions.has(path);
    const liveQuota=group==='usage' && leaf==='live';
    if(!nested && (!actions.has(group) || leaf!==undefined && group!=='model' && !liveQuota))return [];
    const effect=actionEffect(nested?path:group,!!features?.liveQuotaRefresh,liveQuota?'live':undefined);
    const tone=effect==='May bill' || effect==='Review'?'warning':'accent';
    const end=nested || liveQuota?prefix[0].length:prefix[0].indexOf(group,'/omniroute'.length)+group.length;
    return [{from:0,to:end,s:`${tone} strong`}];
  }
  return {pi,add,invoke,decorate,actions:actions as ReadonlyMap<string,MenuAction>,
    unavailable(message:string){inactive=message;},
    connect(landing:(ctx:ExtensionContext)=>Promise<void>,options:FeatureOptions & {liveQuotaRefresh?:boolean},catalog?:()=>ComposerSnapshot|undefined){
      open=landing;features=options;snapshot=catalog;
    },
  };
}
export type CommandRouter=ReturnType<typeof createCommandRouter>;
