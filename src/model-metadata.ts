import type {ModelPromptCache,ModelTokenizer} from '@oh-my-pi/pi-ai';

// Keep the SDK import type-only:
// a metadata lookup must not load Bun's tokenizer or the OMP catalog runtime.
export const modelTokenizers=[
  'claude-v3','claude-v47','claude-v5','claude-v5-sonnet','qwen3','deepseek-v3','kimi-k2','glm5',
  'qwen2','minimax','llama4','cl100k','o200k','gemma3','gemma4','gemini4',
] as const satisfies readonly ModelTokenizer[];

type MissingModelTokenizer=Exclude<ModelTokenizer,(typeof modelTokenizers)[number]>;
const _exhaustiveModelTokenizers:MissingModelTokenizer extends never?true:never=true;
void _exhaustiveModelTokenizers;

export const exactMetadataId=/^[a-z0-9][a-z0-9_.-]*(?:\/[a-z0-9][a-z0-9_.-]*)*$/i;
export const cacheTiers=['short','long'] as const satisfies readonly (keyof ModelPromptCache)[];
// Values are in seconds and OMP converts them to millisecond timer delays.
export const maxCacheSeconds=2_147_483;

// OmniRoute 0e65fbe: exact OpenAI registry IDs with targetFormat=openai-responses.
// This is upstream route evidence for attested compaction, not a client API override.
const openAIResponses=[
  'gpt-5.4-pro','gpt-5.5-pro','gpt-5.6','gpt-5.6-sol','gpt-5.6-terra','gpt-5.6-luna',
  'gpt-6-astra','gpt-6-sol','gpt-6-luna','gpt-6.1-sol','gpt-6.1-terra','gpt-6.2-sol','gpt-6.2-astra','gpt-6.3-astra',
];
const openAICompaction=new Set([...openAIResponses,'gpt-5.5']);

// Reviewed OmniRoute registry selectors matched to OMP's model-tokenizer.ts
// and compat/rules/runtime/behavior.kdl. Never apply the SDK's lenient
// classifier to a gateway suffix, mirror, decorated ID, or operator alias.
const reviewed=new Map<string,ModelTokenizer>();
const anthropicMessages=new Set<string>();
const providerAliases:Readonly<Record<string,string>>={claude:'cc',codex:'cx',deepseek:'ds',github:'gh',
  'qwen-cloud':'qwc','qwen-cloud-token-plan':'qct','xiaomi-mimo':'mimo','xiaomi-mimo-token-plan':'mimotp'};
const aliasOwners=new Map(Object.entries(providerAliases).map(([owner,alias])=>[alias,owner]));
export function canonicalProviderOwner(value:unknown):string {
  if(typeof value!=='string')return '';
  const trimmed=value.trim().toLowerCase();
  return aliasOwners.get(trimmed)??trimmed;
}
function add(prefix:string,tokenizer:ModelTokenizer,models:readonly string[],messages=false){
  const alias=providerAliases[prefix];
  for(const model of models)for(const route of alias?[prefix,alias]:[prefix]){
    const id=`${route}/${model}`;
    reviewed.set(id,tokenizer);
    if(messages)anthropicMessages.add(id);
  }
}
const claude5=['claude-opus-5','claude-opus-5-5','claude-opus-5-6'];
const sonnet5=['claude-sonnet-5','claude-sonnet-5-5','claude-sonnet-5-6','claude-haiku-5-5','claude-fable-5','claude-fable-5-1','claude-fable-5-2','claude-mythos-5','claude-mythos-5-1','claude-mythos-5-2'];
for(const provider of ['anthropic','claude']){
  add(provider,'claude-v5',claude5,true);
  add(provider,'claude-v5-sonnet',sonnet5,true);
  // Both registries now use these API spellings. Keep older catalog IDs below.
  add(provider,'claude-v47',['claude-opus-4-7','claude-opus-4-8'],true);
  add(provider,'claude-v3',['claude-opus-4-6','claude-sonnet-4-6','claude-haiku-4-5-20251001','claude-opus-4-5-20251101','claude-sonnet-4-5-20250929'],true);
}
add('anthropic','claude-v47',['claude-opus-4.7','claude-opus-4.8'],true);
add('anthropic','claude-v3',['claude-opus-4.6','claude-opus-4.5','claude-sonnet-4.6','claude-sonnet-4.5','claude-haiku-4.5'],true);
const openAIO200k=[...openAICompaction,'gpt-5.5-mini','gpt-5.5-nano','gpt-5.4','gpt-5.4-mini','gpt-5.4-nano','gpt-5.3-codex','gpt-5.3-codex-spark',
  'gpt-5.6-cyber','gpt-5.6-sol-pro','gpt-5.6-terra-pro','gpt-5.6-luna-pro',
  'gpt-6-astra-healthcare','gpt-6-luna-healthcare','gpt-6.1-sol-healthcare','gpt-6.1-terra-healthcare',
  'gpt-6.2-astra-healthcare','gpt-6.2-sol-healthcare','gpt-6.3-astra-healthcare',
  'chat-latest','gpt-chat-latest','gpt-5-chat-latest','gpt-5.1-chat-latest','gpt-5.2-chat-latest','gpt-5.3-chat-latest','gpt-5.4-chat-latest','gpt-5.5-chat-latest','chatgpt-4o-latest',
  'gpt-5-search-api','gpt-4o-search-preview','gpt-4o-mini-search-preview','codex-mini-latest',
  'gpt-5.2','gpt-5.2-codex','gpt-5.2-pro','gpt-5.1','gpt-5.1-codex','gpt-5.1-codex-mini','gpt-5.1-codex-max',
  'gpt-5','gpt-5-mini','gpt-5-nano','gpt-5-codex','gpt-5-pro',
  'gpt-4.1','gpt-4.1-mini','gpt-4.1-nano','gpt-4o','gpt-4o-mini','o1','o1-pro','o3','o3-mini','o3-pro','o3-deep-research','o4-mini','o4-mini-deep-research'];
const openAIO200kSet=new Set(openAIO200k);
const openAIDatedSnapshot=/-\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/;
const codexModels=['gpt-5.5','gpt-5.4','gpt-5.4-mini','gpt-5.3-codex','gpt-5.3-codex-spark','gpt-5.2-codex','gpt-5.1-codex',
  'gpt-5.6-sol','gpt-5.6-terra','gpt-5.6-luna','gpt-6-astra','gpt-6-sol','gpt-6-luna',
  'gpt-6.1-sol','gpt-6.1-terra','gpt-6.2-sol','gpt-6.2-astra','gpt-6.3-astra','codex-auto-review','gpt-reserve'];
const codexBareSet=new Set(codexModels);
add('openai','o200k',openAIO200k);
add('codex','o200k',codexModels);
add('github','o200k',openAIO200k);
add('github','claude-v5',[...claude5,'claude-opus-5.5','claude-opus-5.6']);
add('github','claude-v5-sonnet',[...sonnet5,'claude-sonnet-5.5','claude-sonnet-5.6','claude-haiku-5.5','claude-haiku-5.6','claude-fable-5.1','claude-fable-5.2','claude-mythos-5.1','claude-mythos-5.2']);
add('github','claude-v47',['claude-opus-4-7','claude-opus-4-8','claude-opus-4.7','claude-opus-4.8']);
add('github','claude-v3',['claude-opus-4-6','claude-opus-4.6','claude-opus-4.5','claude-sonnet-4-6','claude-sonnet-4.6',
  'claude-sonnet-4.5','claude-sonnet-4','claude-haiku-4.5','claude-haiku-4-5-20251001']);
add('github','gemma3',['gemini-2.5-pro','gemini-2.5-flash','gemini-3-flash-preview','gemini-3-pro-preview']);
add('github','gemma4',['gemini-3.1-pro-preview','gemini-3.5-flash','gemini-3.7-flash','gemini-3.8-flash']);
add('github','gemini4',['gemini-4-argon','gemini-4-hydrogen','gemini-4-carbon','gemini-4-neon','gemini-4-helium','gemini-helium']);
add('github','kimi-k2',['kimi-k3','kimi-k3.1-pro']);
add('deepseek','deepseek-v3',['deepseek-v4-pro','deepseek-v4-flash','deepseek-v4.1-flash','deepseek-flash']);
add('kimi','kimi-k2',['kimi-k2.6','kimi-k2.7-code','kimi-k2.7-code-highspeed','kimi-k3','kimi-k3.1-pro','kimi-k3.1-pro-highspeed','kimi-k3.2-flash']);
const glmModels=['glm-4-32b-0414-128k','glm-4.5','glm-4.5-air','glm-4.5-airx','glm-4.5-flash','glm-4.5v',
  'glm-4.6','glm-4.6v','glm-4.6v-flash','glm-4.7','glm-4.7-flash','glm-4.7-flashx',
  'glm-5','glm-5-turbo','glm-5v-turbo','glm-5.1','glm-5.2','glm-5.3','glm-5.3-flash','glm-5.3-flashx','glm-5.3-flashx-legal','glm-5.4'];
add('glm','glm5',glmModels);
add('zai','glm5',glmModels);
add('minimax','minimax',['MiniMax-M2.5','MiniMax-M2.5-highspeed','MiniMax-M2.7','MiniMax-M2.7-highspeed','MiniMax-M3','MiniMax-M3.1-Flash']);
add('qwen-cloud','qwen3',['qwen3.8-max','qwen3.7-max-2026-06-08','qwen3.7-plus','qwen3.6-plus','qwen3.6-27b',
  'qwen3.6-35b-a3b','qwen3.5-plus-2026-04-20','qwen3.5-122b-a10b','qwen3.5-397b-a17b']);
add('qwen-cloud-token-plan','qwen3',['qwen3.8-max','qwen3.7-max','qwen3.7-plus','qwen3.8-flash','qwen3.6-flash']);
for(const provider of ['qwen-cloud','qwen-cloud-token-plan']){
  add(provider,'glm5',['glm-5.2','glm-5.3','glm-5.3-flash']);
  add(provider,'deepseek-v3',['deepseek-v4','deepseek-v4-pro','deepseek-v4-flash','deepseek-v4.1-flash']);
  add(provider,'kimi-k2',['kimi-k2.7-code']);
}
add('xiaomi-mimo','qwen2',['mimo-v2.5','mimo-v2.5-pro']);
add('xiaomi-mimo-token-plan','qwen2',['mimo-v2.5','mimo-v2.5-pro','mimo-v2.6-pro','mimo-v2.6-flash']);
add('gemini','gemma3',['gemini-2.0-flash','gemini-2.0-flash-lite','gemini-2.0-flash-001','gemini-2.0-flash-lite-001',
  'gemini-2.5-pro','gemini-2.5-flash','gemini-2.5-flash-lite','gemini-2.5-computer-use-preview-10-2025',
  'gemini-2.5-pro-preview-05-06','gemini-2.5-pro-preview-06-05','gemini-2.5-pro-exp-03-25',
  'gemini-2.5-flash-preview-04-17','gemini-2.5-flash-preview-05-20','gemini-2.5-flash-preview-09-2025',
  'gemini-2.5-flash-lite-preview-06-17','gemini-2.5-flash-lite-preview-09-2025',
  'gemini-3-flash-preview','gemini-3-pro-preview','gemini-flash-latest','gemini-flash-lite-latest','gemini-pro-latest']);
add('gemini','gemma4',['gemini-3.1-pro-preview','gemini-3.1-pro-preview-customtools','gemini-3.1-flash-lite','gemini-3.1-flash-lite-preview',
  'gemini-3.5-flash','gemini-3.5-flash-lite','gemini-3.6-flash','gemini-3.7-flash','gemini-3.8-flash',
  'gemini-robotics-er-1.6-preview','gemini-robotics-er-2-preview',
  'deep-research-preview-04-2026','deep-research-max-preview-04-2026',
  'gemma-4-e4b','gemma-4-e4b-it','gemma-4-26b-a4b-it','gemma-4-31b-it']);
add('gemini','gemini4',['gemini-4-argon','gemini-4-hydrogen','gemini-4-carbon','gemini-4-neon','gemini-4-helium','gemini-helium']);

export function isFixedChatRow(id:string,row:Record<string,unknown>):boolean{
  if(row.type!=null && row.type!=='chat' && row.type!=='text' && row.type!=='completion')return false;
  if(row.dynamic===true || row.supported_in_api===false || typeof row.owned_by==='string' && /^(?:auto|combo)$/i.test(row.owned_by.trim()) ||
    /^(?:auto|combo|no-think|omniroute|omniroute-speech)(?:\/|$)/i.test(id))return false;
  const endpoints=row.supported_endpoints;
  return endpoints===undefined || Array.isArray(endpoints) && endpoints.some(endpoint=>endpoint==='chat' || endpoint==='responses' || endpoint==='messages');
}

function exactDirectRow(id:string,row:Record<string,unknown>,owner:string):boolean{
  const alias=providerAliases[owner];
  const ownerMatches=row.owned_by===owner || (alias!==undefined && row.owned_by===alias);
  if(!ownerMatches || row.custom!==undefined && row.custom!==false || row.supported_in_api===false)return false;
  const separator=id.indexOf('/'),model=id.slice(separator+1);
  if(separator<0 || row.root!==undefined && row.root!==model)return false;
  if(row.parent==null)return true;
  // In dual mode the gateway documents this canonical-primary relationship.
  return alias!==undefined && (
    id.startsWith(`${owner}/`) && row.parent===`${alias}/${model}` ||
    id.startsWith(`${alias}/`) && row.parent===`${owner}/${model}`
  );
}

function exactBareCodexRow(id:string,row:Record<string,unknown>):boolean{
  if(id.includes('/') || (row.owned_by!=='codex' && row.owned_by!=='cx'))return false;
  if(row.custom!==undefined && row.custom!==false || row.supported_in_api===false)return false;
  if(row.root!==undefined && row.root!==id)return false;
  return row.parent==null || row.parent===`codex/${id}` || row.parent===`cx/${id}`;
}

export function isReviewedBareCodexRow(id:string,row:Record<string,unknown>):boolean{
  return !id.includes('/') && codexBareSet.has(id) && exactBareCodexRow(id,row);
}

const geminiGemma4Prefix=/^(?:gemini-omni|deep-research)-[a-z0-9][a-z0-9.-]*$/;
const geminiNonTextSuffix=/-(?:image|tts|live)(?:$|[-.])/i;

const geminiFormats:readonly unknown[]=['chat','chat-completions','messages','anthropic-messages'];
export function isExplicitLegacyGeminiRow(id:string,row:Record<string,unknown>):boolean{
  if(!id.startsWith('gemini/') || !isFixedChatRow(id,row) || !exactDirectRow(id,row,'gemini'))return false;
  const root=id.slice('gemini/'.length),endpoints=row.supported_endpoints;
  return !root.includes('/') && row.root===root && /^gemini-[12](?:$|[-.])/i.test(root) &&
    (row.api_format===undefined || geminiFormats.includes(row.api_format)) &&
    (endpoints===undefined || Array.isArray(endpoints) && endpoints.some(item=>geminiFormats.includes(item)));
}

export function reviewedTokenizer(id:string,row:Record<string,unknown>):ModelTokenizer|undefined{
  const slash=id.indexOf('/');
  if(slash<0)return isReviewedBareCodexRow(id,row)?'o200k':undefined;
  const prefix=id.slice(0,slash),owner=aliasOwners.get(prefix)??prefix;
  const tokenizer=reviewed.get(id);
  if(tokenizer!==undefined)return exactDirectRow(id,row,owner)?tokenizer:undefined;
  const model=id.slice(slash+1);
  if(prefix==='openai' && openAIDatedSnapshot.test(model) && openAIO200kSet.has(model.replace(openAIDatedSnapshot,'')) &&
    exactDirectRow(id,row,'openai'))return 'o200k';
  if(prefix==='gemini' && geminiGemma4Prefix.test(model) && !geminiNonTextSuffix.test(model) &&
    exactDirectRow(id,row,'gemini'))return 'gemma4';
}

export function reviewedMessagesRoute(id:string,row:Record<string,unknown>):boolean{
  if(!anthropicMessages.has(id) || !exactDirectRow(id,row,id.startsWith('anthropic/')?'anthropic':'claude'))return false;
  const {api_format:format,supported_endpoints:endpoints}=row;
  return (format===undefined || format==='messages' || format==='anthropic-messages') &&
    (endpoints===undefined || Array.isArray(endpoints) && endpoints.includes('messages'));
}

export function reviewedResponsesRoute(id:string,row:Record<string,unknown>):boolean{
  if(!id.startsWith('openai/') || !exactDirectRow(id,row,'openai'))return false;
  const nativeId=id.slice('openai/'.length);
  if(!openAICompaction.has(nativeId))return false;
  const {api_format:format,supported_endpoints:endpoints}=row;
  // Contradictory raw protocol metadata always wins over an operator API override.
  if(format!==undefined && format!=='responses' || endpoints!==undefined && (!Array.isArray(endpoints) || !endpoints.includes('responses')))return false;
  return format==='responses' || endpoints!==undefined || openAIResponses.includes(nativeId);
}
