import type {ExtensionAPI} from '@oh-my-pi/pi-coding-agent';

const minimum='19.9.0';
const release=/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:\+[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*)?$/;
const upgrade=`OmniRoute requires OMP ${minimum} or newer. Upgrade OMP and relaunch, or use only a compatible earlier extension.`;
declare const Bun:{semver:{satisfies(version:string,range:string):boolean}};

export default async function omniroute(pi:ExtensionAPI):Promise<void> {
  // OMP injects its own SDK. Package metadata and the user's PATH do not prove the running host version.
  let version:unknown;
  try{version=pi.pi?.VERSION;}catch{/* An unavailable host SDK cannot establish compatibility. */}
  if(typeof version!=='string'||!release.test(version)||typeof Bun==='undefined'||!Bun.semver.satisfies(version,`>=${minimum}`)){
    // An unknown slash command can become a prompt. Consume arguments without echoing them.
    pi.registerCommand('omniroute',{description:upgrade,handler:async(_args,ctx)=>ctx.ui.notify(upgrade,'warning')});
    pi.on('session_start',(_event,ctx)=>{if(ctx.hasUI)ctx.ui.notify(upgrade,'warning');});
    return;
  }
  // The runtime evaluates host-only SDK subpaths and initializes shared ownership state on import.
  const {installOmniRoute}=await import('./install.ts');
  await installOmniRoute(pi);
}
