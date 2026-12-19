import type {ExtensionContext,ProviderConfig} from '@oh-my-pi/pi-coding-agent';

/** Model the host's publication order: the callback returns rows, then the registry installs them. */
export async function startFixtureSession(ctx:ExtensionContext,provider:ProviderConfig,key:string,start:Function){
  let receipt:object|undefined;
  Object.assign(ctx,{setInterval:()=>1,clearTimer:()=>{}});
  Object.assign(ctx.ui,{setStatus:()=>{}});
  Object.assign(ctx.modelRegistry,{
    getProviderWebSearch:()=>provider.webSearch,
    getProviderDiscoveryState:()=>receipt,
    async refreshDiscoverableProviders(){
      const rows=await provider.fetchDynamicModels!(key);
      receipt={provider:'omniroute',source:'provider',status:rows.length?'ok':'empty',fetchedAt:Date.now(),models:rows.map(row=>row.id)};
    },
  });
  await start({type:'session_start'},ctx);
}
