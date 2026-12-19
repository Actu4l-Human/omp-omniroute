import {lstat,mkdir,readdir,realpath,symlink,unlink,rmdir} from 'node:fs/promises';
import {basename,dirname,join,relative,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import type {ActionHost} from './command-router.ts';
import {asRecord} from './gateway.ts';
import {pinGateway,readGateway} from './local-store.ts';
import {trustedRoot} from './login.ts';
import {registerIconCommand} from './provider-icon.ts';

export interface GatewayProfile {
  agentDir:string;
  profilesDir:string;
  /** Resolve an exact, non-default name without changing the current profile. */
  resolveProfileRoot?:(name:string)=>string|undefined;
  pluginsDir?:string;
  name:string;
  broker:boolean;
}

const extensionRoot=fileURLToPath(new URL('../',import.meta.url));
const marketplace='actu4l-human';
const marketplaceSource='Actu4l-Human/omp-marketplace';
const marketplacePlugin=`omniroute@${marketplace}`;
const cachePrefix=`${marketplace}___omniroute___`;

/** Use OMP's actual directory resolver, including named profile and launcher overrides. */
export async function activeProfile():Promise<GatewayProfile> {
  // OMP supplies the Bun-only SDK; unit fixtures inject a disposable profile instead.
  const {getAgentDir,getActiveProfile,getPluginsDir,getProfileRootDir,normalizeProfileName}=await import('@oh-my-pi/pi-utils');
  const {Settings}=await import('@oh-my-pi/pi-coding-agent');
  const agentDir=getAgentDir();
  let settings=await Settings.current;
  if(!settings || settings.getAgentDir()!==agentDir)settings=await Settings.loadReadOnly({agentDir});
  const raw=asRecord(settings.getPersistedGlobalSettings());
  const broker=!!(process.env.OMP_AUTH_BROKER_URL || raw?.['auth.broker.url'] || asRecord(asRecord(raw?.auth)?.broker)?.url);
  return {agentDir,profilesDir:join(getProfileRootDir(undefined),'profiles'),pluginsDir:getPluginsDir(),name:getActiveProfile()??'default',broker,
    resolveProfileRoot(name){
      // Never redirect a directory entry to a trimmed name or the default profile.
      try{if(normalizeProfileName(name)===name)return getProfileRootDir(name);}catch{}
    },
  };
}

async function marketplaceInstall(source:string,pluginsDir:string) {
  // OMP may remove any direct child of its versioned plugin cache during an upgrade.
  const name=basename(source);
  const cache=await realpath(join(pluginsDir,'cache','plugins')).catch(()=>undefined);
  if(!cache || relative(cache,source)!==name)return;
  return name.startsWith(cachePrefix)?'official':'other';
}

async function createProfile(profilesDir:string,target:string,url:string,source?:string) {
  if(source && !(await lstat(join(source,'index.ts'))).isFile())throw new Error('Extension entry is unavailable');
  await mkdir(profilesDir,{recursive:true,mode:0o700});
  if(!(await lstat(profilesDir)).isDirectory())throw new Error('Invalid profiles directory');
  const agent=join(target,'agent'),extensions=join(agent,'extensions');
  // Reserve a new scope exclusively. Never modify an existing OMP profile, even if empty.
  await mkdir(target,{mode:0o700});
  try {
    await mkdir(agent,{mode:0o700});
    if(source)await mkdir(extensions,{mode:0o700});
    await pinGateway(agent,url);
    if(source)await symlink(source,join(extensions,'omniroute'),process.platform==='win32'?'junction':'dir');
  }catch(error){
    await unlink(join(agent,'omniroute','gateway.json')).catch(()=>{});
    for(const dir of [extensions,join(agent,'omniroute'),agent,target])await rmdir(dir).catch(()=>{});
    throw error;
  }
}

export function registerProfileCommands(menu:ActionHost,profile:GatewayProfile) {
  registerIconCommand(menu,profile.agentDir);
  const destination=(name:string)=>{
    const root=profile.resolveProfileRoot?.(name);
    if(root && basename(root)===name && relative(profile.profilesDir,dirname(root))==='')return root;
  };
  menu.add('setup profile',{
    description:'List profiles or add an isolated gateway: [list|add <name>]',
    getArgumentCompletions:prefix=>['list','add '].filter(value=>value.startsWith(prefix)).map(value=>({value,label:value.trim()})),
    async handler(args,ctx){
      const input=args.trim();
      if(!input || input==='list'){
        const lines=[`Active OMP profile: ${profile.name}`];
        try {
          const entries=await readdir(profile.profilesDir,{withFileTypes:true}).catch(error=>{if(error.code!=='ENOENT')throw error;return [];});
          for(const entry of entries){
            if(!entry.isDirectory())continue;
            const root=destination(entry.name);
            if(!root)continue;
            const dir=join(root,'agent');
            if(resolve(dir)===resolve(profile.agentDir))continue;
            const agent=await lstat(dir).catch(()=>undefined);
            if(agent?.isDirectory() && await readGateway(dir).catch(()=>undefined))lines.push(`omp --profile ${entry.name}`);
          }
          lines.push('Add a gateway with /omniroute setup profile add <name>. Open a fresh process to switch.');
          ctx.ui.notify(lines.join('\n'),'info');
        }catch{ctx.ui.notify('Could not list omniroute profiles. Check directory permissions.','warning');}
        return;
      }
      const name=/^add +([^ ]+)$/.exec(args.trimStart())?.[1];
      const target=name && destination(name);
      if(!name || !target || !ctx.hasUI || !ctx.ui.input || !ctx.ui.confirm){
        ctx.ui.notify('Usage: /omniroute setup profile [list|add <name>]. Use a new lowercase OMP profile name.','warning');return;
      }
      const address=await ctx.ui.input('omniroute HTTPS gateway URL (include any proxy prefix)');
      if(!address)return;
      let url:string;
      try{url=trustedRoot(address.trim());}catch{ctx.ui.notify('Enter an HTTPS API root without credentials, a query or a fragment.','warning');return;}
      const source=await realpath(extensionRoot).catch(()=>undefined);
      const managed=source && profile.pluginsDir && await marketplaceInstall(source,profile.pluginsDir);
      const description=managed
        ?`Create ${name} for ${url} without linking the marketplace cache? Install OmniRoute separately in the new profile after creation. No credentials or settings are copied.`
        :`Create ${name} for ${url} and link this extension? No credentials or settings are copied.`;
      if(!await ctx.ui.confirm('Create omniroute profile?',description,{initialIndex:1}))return;
      try {
        if(!source)throw new Error('Extension source is unavailable');
        await createProfile(profile.profilesDir,target,url,managed?undefined:source);
        const launch=`omp --profile ${name}`;
        const install=managed==='official'
          ?`${launch} plugin marketplace add ${marketplaceSource}\n${launch} plugin install ${marketplacePlugin}\n`
          :managed?'Install OmniRoute from your trusted marketplace in this new profile first.\n':'';
        ctx.ui.notify(`In a clean shell without exported omniroute credentials or gateway overrides, run:\n${install}${launch}\nThen run /login omniroute in the new profile.`,'info');
      }catch(error){
        ctx.ui.notify((error as NodeJS.ErrnoException).code==='EEXIST'?'That OMP profile already exists. Choose a new name.'
          :managed?'Cannot create the omniroute profile. Check directory permissions.'
          :'Cannot create the omniroute profile. Check permissions and extension link support.','warning');
      }
    },
  });
}
