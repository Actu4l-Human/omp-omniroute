const policies=['manual','balanced','economy','performance','quota-aware','context-aware','subscription-first','strict'] as const;
export interface NativeOptions {
  resultCards:'off'|'on';
  nativeTools:'off'|'read'|'approved';
  backgroundJobs:boolean;
  monitorMode:'native'|'silent'|'ask';
  sessionRecovery:boolean;
  remoteAgents:boolean;
  composer:boolean;
  remoteCompaction:boolean;
  retrieval:boolean;
  memorySetup:boolean;
  routingPolicy:typeof policies[number];
  routingModels:Readonly<Record<string,readonly string[]>>;
  subscriptionModels:readonly string[];
  widgetMode:'compact'|'standard'|'expanded';
  usageScope:'all'|'request';
  usageIdentity:boolean;
  usageShares:boolean;
  multimodal:boolean;
  sessionBudgetUsd?:number;
  dailyBudgetUsd?:number;
  budgetGuard:'warn'|'block';
  cacheWarming:'inherit'|'economical'|'off';
  sessionSummary:boolean;
}

const nativeLaunchControls=[
  'OMNIROUTE_RESULT_CARDS','OMNIROUTE_AGENT_TOOLS','OMNIROUTE_BACKGROUND_JOBS','OMNIROUTE_REMOTE_AGENTS',
  'OMNIROUTE_ROUTING_POLICY','OMNIROUTE_ROUTING_MODELS','OMNIROUTE_SUBSCRIPTION_MODELS',
  'OMNIROUTE_WIDGET_MODE','OMNIROUTE_USAGE_SCOPE','OMNIROUTE_USAGE_IDENTITY','OMNIROUTE_USAGE_SHARES',
  'OMNIROUTE_MULTIMODAL','OMNIROUTE_SESSION_BUDGET_USD','OMNIROUTE_DAILY_BUDGET_USD','OMNIROUTE_BUDGET_GUARD',
  'OMNIROUTE_CACHE_WARMING','OMNIROUTE_SESSION_SUMMARY','OMNIROUTE_MONITOR_MODE','OMNIROUTE_SESSION_RECOVERY',
  'OMNIROUTE_COMPOSER','OMNIROUTE_REMOTE_COMPACTION','OMNIROUTE_RETRIEVAL','OMNIROUTE_MEMORY_SETUP',
] as const;

// The gateway URL and key are checked separately against the original launch pair.
export const launchControls=Object.freeze([
  ...nativeLaunchControls,'OMNIROUTE_OVERRIDES_FILE','OMNIROUTE_MNEMOPI_API_KEY',
  'OMNIROUTE_NO_LOG','OMNIROUTE_INSPECT_REQUESTS','OMNIROUTE_STICKY_SESSIONS',
  'OMNIROUTE_BYPASS_CACHE','OMNIROUTE_BYPASS_MEMORY','OMNIROUTE_LIVE_QUOTA_REFRESH',
  'OMNIROUTE_ALLOW_INSECURE_HTTP','OMNIROUTE_WEB_SEARCH','OMNIROUTE_JUDGMENTS','OMNIROUTE_VIDEO','OMNIROUTE_IMAGE_EDIT',
  'OMNIROUTE_USAGE_HISTORY','OMNIROUTE_QUOTA_ALERTS','OMNIROUTE_QUOTA_WARNING_PERCENT','OMNIROUTE_STATUS_WIDGET',
  'OMNIROUTE_COMPRESSION','OMNIROUTE_MEDIA','OMNIROUTE_ONLINE_TOOLS','OMNIROUTE_JOBS','OMNIROUTE_BATCHES','OMNIROUTE_LEASES',
  'OMNIROUTE_CODEX_WEBSOCKETS','OMNIROUTE_MANAGEMENT_API','OMNIROUTE_BACKGROUND_PRIORITY',
  'PI_PROXY','PI_PROXY_OMNIROUTE',
  'PI_CODING_AGENT_DIR','PI_CONFIG_DIR','OMP_PROFILE','PI_PROFILE','OMP_AUTH_BROKER_URL','XDG_DATA_HOME','XDG_CACHE_HOME','XDG_STATE_HOME',
]);

type Control=typeof nativeLaunchControls[number];
// The host interprets colons, suffixes and wildcards as selectors. An automation
// permission must be an exact gateway ID, not a pattern or a list of providers.
function permittedIds(name:Control,value:unknown):string[]{
  if(!Array.isArray(value)||!value.length||value.length>64||value.some(id=>typeof id!=='string'||id.length>300||
    !/^[a-z0-9][a-z0-9_.-]*(?:\/[a-z0-9][a-z0-9_.-]*)*$/i.test(id)||/^omniroute(?:-speech)?\//i.test(id))||new Set(value).size!==value.length)
    throw new Error(`${name} requires unique exact gateway model IDs without provider selectors, modifiers or wildcards`);
  return value;
}
function routingModels(raw:string|undefined):NativeOptions['routingModels']{
  const output:Record<string,string[]>=Object.create(null);
  if(!raw)return output;
  const name='OMNIROUTE_ROUTING_MODELS';
  const error=new Error(`${name} must be a JSON object mapping role names to arrays of exact model IDs`);
  if(raw.length>32768)throw error;
  let input:unknown;
  try{input=JSON.parse(raw);}catch{throw error;}
  if(!input || typeof input!=='object' || Array.isArray(input) || Object.keys(input).length>64)throw error;
  for(const [role,ids] of Object.entries(input)){
    if(!/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(role)||Object.hasOwn(Object.prototype,role))throw error;
    output[role]=permittedIds(name,ids);
  }
  return output;
}

export function readNativeOptions(env:Record<string,string|undefined>):NativeOptions {
  function choice<const T extends readonly string[]>(name:Control,values:T):T[number]{
    const value=env[name]||values[0];
    if(!values.includes(value))throw new Error(`${name} must be one of ${values.join(', ')}`);
    return value;
  }
  const enabled=(name:Control)=>choice(name,['false','true'])==='true';
  function budget(name:Control){
    const raw=env[name];if(!raw)return;
    const value=Number(raw);
    if(!/^\d+(?:\.\d+)?$/.test(raw)||!Number.isFinite(value)||value<=0)throw new Error(`${name} must be a positive USD amount`);
    return value;
  }
  const subscriptions=env.OMNIROUTE_SUBSCRIPTION_MODELS;
  return {
    resultCards:choice('OMNIROUTE_RESULT_CARDS',['off','on']),
    nativeTools:choice('OMNIROUTE_AGENT_TOOLS',['off','read','approved']),backgroundJobs:enabled('OMNIROUTE_BACKGROUND_JOBS'),
    remoteAgents:enabled('OMNIROUTE_REMOTE_AGENTS'),routingPolicy:choice('OMNIROUTE_ROUTING_POLICY',policies),
    routingModels:routingModels(env.OMNIROUTE_ROUTING_MODELS),
    subscriptionModels:subscriptions?permittedIds('OMNIROUTE_SUBSCRIPTION_MODELS',subscriptions.split(',').map(id=>id.trim())):[],
    widgetMode:choice('OMNIROUTE_WIDGET_MODE',['standard','compact','expanded']),usageScope:choice('OMNIROUTE_USAGE_SCOPE',['all','request']),
    usageIdentity:enabled('OMNIROUTE_USAGE_IDENTITY'),usageShares:enabled('OMNIROUTE_USAGE_SHARES'),multimodal:enabled('OMNIROUTE_MULTIMODAL'),
    sessionBudgetUsd:budget('OMNIROUTE_SESSION_BUDGET_USD'),dailyBudgetUsd:budget('OMNIROUTE_DAILY_BUDGET_USD'),
    budgetGuard:choice('OMNIROUTE_BUDGET_GUARD',['warn','block']),cacheWarming:choice('OMNIROUTE_CACHE_WARMING',['inherit','economical','off']),
    sessionSummary:enabled('OMNIROUTE_SESSION_SUMMARY'),sessionRecovery:enabled('OMNIROUTE_SESSION_RECOVERY'),
    monitorMode:choice('OMNIROUTE_MONITOR_MODE',['native','silent','ask']),composer:enabled('OMNIROUTE_COMPOSER'),
    remoteCompaction:enabled('OMNIROUTE_REMOTE_COMPACTION'),retrieval:enabled('OMNIROUTE_RETRIEVAL'),memorySetup:enabled('OMNIROUTE_MEMORY_SETUP'),
  };
}
