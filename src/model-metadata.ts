import type {ModelPromptCache,ModelTokenizer} from '@oh-my-pi/pi-ai';

// pi-catalog/src/types.ts (19.5.1 and 19.7.1). Keep the SDK import type-only:
// a metadata lookup must not load Bun's tokenizer or the OMP catalog runtime.
export const modelTokenizers=[
  'claude-v3','claude-v47','claude-v5','claude-v5-sonnet','qwen3','deepseek-v3','kimi-k2','glm5',
  'qwen2','minimax','llama4','cl100k','o200k','gemma3','gemma4','gemini4',
] as const satisfies readonly ModelTokenizer[];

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
const providerAliases:Readonly<Record<string,string>>={claude:'cc',codex:'cx',deepseek:'ds',
  'qwen-cloud':'qwc','qwen-cloud-token-plan':'qct','xiaomi-mimo':'mimo','xiaomi-mimo-token-plan':'mimotp'};
const aliasOwners=new Map(Object.entries(providerAliases).map(([owner,alias])=>[alias,owner]));
function add(prefix:string,tokenizer:ModelTokenizer,models:readonly string[],messages=false){
  const alias=providerAliases[prefix];
  for(const model of models)for(const route of alias?[prefix,alias]:[prefix]){
    const id=`${route}/${model}`;
    reviewed.set(id,tokenizer);
    if(messages)anthropicMessages.add(id);
  }
}
const claude5=['claude-opus-5','claude-opus-5-5'];
const sonnet5=['claude-sonnet-5','claude-sonnet-5-5','claude-haiku-5-5','claude-fable-5','claude-fable-5-1','claude-fable-5-2'];
for(const provider of ['anthropic','claude']){
  add(provider,'claude-v5',claude5,true);
  add(provider,'claude-v5-sonnet',sonnet5,true);
  // Both registries now use these API spellings. Keep older catalog IDs below.
  add(provider,'claude-v47',['claude-opus-4-7','claude-opus-4-8'],true);
  add(provider,'claude-v3',['claude-opus-4-6','claude-sonnet-4-6','claude-haiku-4-5-20251001'],true);
}
add('anthropic','claude-v47',['claude-opus-4.7','claude-opus-4.8'],true);
add('anthropic','claude-v3',['claude-opus-4.6','claude-opus-4.5','claude-sonnet-4.6','claude-sonnet-4.5','claude-haiku-4.5'],true);
add('claude','claude-v3',['claude-opus-4-5-20251101','claude-sonnet-4-5-20250929'],true);
add('openai','o200k',[...openAICompaction,'gpt-5.4','gpt-5.4-mini','gpt-5.4-nano']);
add('codex','o200k',['gpt-5.5','gpt-5.6-sol','gpt-5.6-luna','gpt-6-astra','gpt-6-sol','gpt-6-luna',
  'gpt-6.1-sol','gpt-6.1-terra','gpt-6.2-sol','gpt-6.2-astra']);
add('deepseek','deepseek-v3',['deepseek-v4-pro','deepseek-v4-flash','deepseek-flash']);
add('kimi','kimi-k2',['kimi-k2.6','kimi-k2.7-code','kimi-k3','kimi-k3.1-pro']);
add('glm','glm5',['glm-5','glm-5-turbo','glm-5.1','glm-5.2','glm-5.3','glm-5.3-flash']);
add('minimax','minimax',['MiniMax-M2.5','MiniMax-M2.7','MiniMax-M3','MiniMax-M3.1-Flash']);
add('qwen-cloud','qwen3',['qwen3.8-max','qwen3.7-max-2026-06-08','qwen3.7-plus','qwen3.6-plus','qwen3.6-27b',
  'qwen3.6-35b-a3b','qwen3.5-plus-2026-04-20','qwen3.5-122b-a10b','qwen3.5-397b-a17b']);
add('qwen-cloud-token-plan','qwen3',['qwen3.8-max','qwen3.7-max','qwen3.7-plus','qwen3.8-flash','qwen3.6-flash']);
add('xiaomi-mimo','qwen2',['mimo-v2.5','mimo-v2.5-pro']);
add('xiaomi-mimo-token-plan','qwen2',['mimo-v2.5','mimo-v2.5-pro','mimo-v2.6-pro','mimo-v2.6-flash']);
add('gemini','gemma3',['gemini-2.5-pro','gemini-2.5-flash','gemini-2.5-flash-lite','gemini-3-flash-preview']);
add('gemini','gemma4',['gemini-3.1-pro-preview','gemini-3.1-flash-lite']);
add('gemini','gemini4',['gemini-4-argon','gemini-4-hydrogen','gemini-4-carbon','gemini-4-neon']);

export function supportsModelMetadata(version:string|undefined):boolean{
  const match=version===undefined?undefined:/^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/.exec(version);
  return !!match && (+match[1]>19 || +match[1]===19 && (+match[2]>5 || +match[2]===5 && +match[3]>=1));
}

export function isFixedChatRow(id:string,row:Record<string,unknown>):boolean{
  if(row.type!=null && row.type!=='chat' && row.type!=='text' && row.type!=='completion')return false;
  if(row.dynamic===true || row.supported_in_api===false || typeof row.owned_by==='string' && /^(?:auto|combo)$/i.test(row.owned_by.trim()) ||
    /^(?:auto|combo|no-think|omniroute|omniroute-speech)(?:\/|$)/i.test(id))return false;
  const endpoints=row.supported_endpoints;
  return endpoints===undefined || Array.isArray(endpoints) && endpoints.some(endpoint=>endpoint==='chat' || endpoint==='responses' || endpoint==='messages');
}

function exactDirectRow(id:string,row:Record<string,unknown>,owner:string):boolean{
  if(row.owned_by!==owner || row.custom!==undefined && row.custom!==false || row.supported_in_api===false)return false;
  const separator=id.indexOf('/'),model=id.slice(separator+1);
  if(separator<0 || row.root!==undefined && row.root!==model)return false;
  if(row.parent==null)return true;
  // In dual mode the gateway documents this canonical-primary relationship.
  const alias=providerAliases[owner];
  return alias!==undefined && id.startsWith(`${owner}/`) && row.parent===`${alias}/${model}`;
}

const geminiFormats:readonly unknown[]=['chat','chat-completions','messages','anthropic-messages'];
export function isExplicitLegacyGeminiRow(id:string,row:Record<string,unknown>):boolean{
  if(!id.startsWith('gemini/') || !isFixedChatRow(id,row) || !exactDirectRow(id,row,'gemini'))return false;
  const root=id.slice('gemini/'.length),endpoints=row.supported_endpoints;
  return !root.includes('/') && row.root===root && /^gemini-[12](?:$|[-.])/i.test(root) &&
    (row.api_format===undefined || geminiFormats.includes(row.api_format)) &&
    (endpoints===undefined || Array.isArray(endpoints) && endpoints.some(item=>geminiFormats.includes(item)));
}

export function reviewedTokenizer(id:string,row:Record<string,unknown>):ModelTokenizer|undefined{
  const tokenizer=reviewed.get(id);
  if(tokenizer===undefined)return;
  const prefix=id.slice(0,id.indexOf('/'));
  if(exactDirectRow(id,row,aliasOwners.get(prefix)??prefix))return tokenizer;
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
