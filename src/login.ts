import type {ProviderConfig} from '@oh-my-pi/pi-coding-agent';
import {PROVIDER,readConfig,type Config} from './catalog.ts';
import {isModelId} from './catalog-row.ts';
import {isLegacyUsage} from './doctor.ts';
import {asRecord,GatewayError,getGatewayJson} from './gateway.ts';
import {pinGateway,readGateway} from './local-store.ts';
import type {GatewayProfile} from './profiles.ts';
import {containsCredential,validCredential} from './redaction.ts';
import {mapSessions} from './sessions.ts';

export type OmniRouteLogin=NonNullable<ProviderConfig['oauth']>;
export interface ProfileLogin {
  oauth:OmniRouteLogin;
  preferEnvironment:boolean;
}

/** The gateway launcher owns its injected provider and ephemeral credentials. */
export function isLaunchCredential(key:string|undefined):boolean {
  return !!key && (key==='omniroute-no-auth' || /^olx_[a-z2-7]{26}_[a-z2-7]{52}$/.test(key));
}

// OMP resolves stored API keys as config values. Never let a pasted key become
// a shell command or the name of a variable holding another credential.
function loginKey(input:string) {
  const key=validCredential(input);
  if(isLaunchCredential(key))throw new Error('Temporary launch credentials cannot be saved. Use a dedicated inference key.');
  if(!key || key.length>4096 || /[^!-~]/.test(key) || key.startsWith('!') || Object.hasOwn(process.env,key))
    throw new Error('Enter a valid literal OmniRoute API key, not a command or environment variable.');
  return key;
}

export function trustedRoot(input:string) {
  if(input.length>2048 || /[\p{Cc}\p{Cf}\s\\?#]/u.test(input) || !/^https?:\/\//i.test(input))throw new Error('Use a trusted HTTPS gateway URL without credentials, query or fragment.');
  return readConfig({OMNIROUTE_BASE_URL:input}).baseUrl;
}

/** A catalog may be public. Optional reporting permissions are not inference requirements. */
async function verifyKey(config:Config,key:string,fetchImpl:typeof fetch,signal?:AbortSignal) {
  for(const endpoint of ['models','sessions','usage'] as const){
    signal?.throwIfAborted();
    try {
      const {payload}=await getGatewayJson(config,endpoint,key,fetchImpl,signal,'',endpoint==='usage'?undefined:'?limit=1');
      const data=asRecord(payload);
      if(!data || data.error || data.allowed===false){
        if(endpoint==='models')throw new Error('OmniRoute refused the catalog request.');
        continue;
      }
      if(endpoint==='models'){
        if(!Array.isArray(data.data) || !data.data.some(row=>isModelId(asRecord(row)?.id)))throw new Error('No usable models were returned by this gateway.');
      }else if(endpoint==='sessions'){
        const page=mapSessions(data);
        if(!page.incomplete && page.offset===0 && page.total!==undefined && page.limit!==undefined && page.sessions.length===Math.min(page.total,page.limit))return true;
      }else if(isLegacyUsage(data))return true;
    }catch(error){
      signal?.throwIfAborted();
      // /me/sessions rejects valid deployment keys with no reporting identity.
      // Only the independent key gate can distinguish that from a bad bearer.
      if(endpoint!=='sessions' && error instanceof GatewayError && error.status===401)
        throw new Error('omniroute rejected this API key (HTTP 401). Use a dedicated inference key.');
      if(endpoint==='models'){
        if(error instanceof GatewayError && error.status===403)throw new Error('OmniRoute denied catalog access (HTTP 403).');
        throw new Error('Cannot read a valid OmniRoute catalog. Check the gateway address, TLS and permissions.');
      }
    }
  }
  return false;
}

interface LoginOptions {
  profile?:GatewayProfile;
  configured?:Config;
  environmentKey:()=>string|undefined;
  resolve:(url:string)=>Config;
  checkGateway?:(url:string)=>Promise<void>;
  activate:(config:Config)=>Promise<void>;
  fetchImpl:typeof fetch;
}

export function omniRouteLogin({profile,configured,environmentKey,resolve,activate,checkGateway,fetchImpl}:LoginOptions):OmniRouteLogin {
  let busy=false;
  return {name:PROVIDER,async login({signal,onPrompt,onProgress,onBrowserSession}){
    signal?.throwIfAborted();
    if(busy)throw new Error('An OmniRoute sign-in is already in progress.');
    if(!profile)throw new Error('Sign in through OMP with a trusted local profile.');
    if(profile.broker)throw new Error('A shared auth broker cannot isolate OmniRoute gateways. Use a local OMP profile or a trusted environment pair.');
    // OMP's /login and setup dialogs honour secret:true. Setup supplies the
    // dialog's abort signal but no browser handoff. The unmasked readline CLI
    // supplies neither and can only import an existing pair.
    const masked=!!(onBrowserSession || signal);
    const fallback=environmentKey();
    if(!masked && !fallback)throw new Error('Open /login omniroute in interactive OMP for masked key entry.');
    busy=true;
    try {
      const saved=await readGateway(profile.agentDir);
      const baseUrl=trustedRoot(configured?.baseUrl??saved??(await onPrompt({message:'omniroute HTTPS gateway URL (include any proxy prefix)',placeholder:'https://gateway.example/v1'})).trim());
      if(saved && saved!==baseUrl)throw new Error('This gateway does not match the profile. Use a different OMP profile.');
      const config=resolve(baseUrl);
      if(config.baseUrl!==baseUrl)throw new Error('The configured gateway changed. Relaunch OMP.');
      await checkGateway?.(baseUrl);
      signal?.throwIfAborted();
      let decoded:string;
      try{decoded=decodeURIComponent(baseUrl);}catch{throw new Error('Invalid gateway URL encoding.');}
      if(containsCredential(decoded,[fallback]))throw new Error('The gateway URL must not contain an API key.');
      const choice=await onPrompt({message:`Connect to ${baseUrl} in profile ${profile.name}? ${fallback?'Type import to save the configured key. ':''}${masked?'Type yes to enter a new key. ':''}Anything else cancels.`});
      signal?.throwIfAborted();
      const action=choice.trim().toLowerCase();
      const candidate=action==='import' && fallback?fallback:action==='yes' && masked?
        await onPrompt({message:'omniroute API key (use a dedicated inference key, not a management credential)',secret:true}):undefined;
      if(candidate===undefined)throw new Error('OmniRoute login cancelled.');
      const key=loginKey(candidate);
      if(containsCredential(decoded,[key]))throw new Error('The gateway URL must not contain an API key.');
      signal?.throwIfAborted();
      await checkGateway?.(baseUrl);
      signal?.throwIfAborted();
      onProgress?.('Checking catalog access and key permissions without inference…');
      const verified=await verifyKey(config,key,fetchImpl,signal);
      signal?.throwIfAborted();
      if(!verified){
        const consent=await onPrompt({message:'The catalog may be public. No protected report confirmed this key. A gateway deployment key can lack a reporting identity; prefer a scoped inference key. Type save to store this unverified key or cancel.'});
        if(consent.trim().toLowerCase()!=='save')throw new Error('Key not verified. Login cancelled.');
      }
      signal?.throwIfAborted();
      if(resolve(baseUrl).baseUrl!==baseUrl)throw new Error('Gateway changed during login. Relaunch OMP.');
      await checkGateway?.(baseUrl);
      signal?.throwIfAborted();
      await pinGateway(profile.agentDir,baseUrl);
      signal?.throwIfAborted();
      await activate(config);
      signal?.throwIfAborted();
      return key;
    }finally{busy=false;}
  }};
}
