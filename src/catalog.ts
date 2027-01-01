import type { ProviderConfigInput } from '@oh-my-pi/pi-coding-agent/config/model-registry';
import type { Effort, Model, ModelCost } from '@oh-my-pi/pi-ai';
import {applyOverridesToRow,auditOverrides,SPEECH_FORMATS,type SpeechFormat,type ModelOverrides,type ModelOverride,type OverrideDiagnostics} from './overrides.ts';
import {catalogAvailability,GatewayError} from './gateway.ts';
import {getCatalogPages} from './catalog-pages.ts';
import {catalogKind,isModelId,isUntypedModerationRow,type ModelKind} from './catalog-row.ts';
import {parseCompressionSetting,type CompressionRequest} from './compression.ts';
import {readNativeOptions,type NativeOptions} from './native-options.ts';
import {eligibleAnthropicServerCompaction,eligibleRemoteCompaction,projectModelPolicy} from './model-policy.ts';
import {canonicalProviderOwner,isFixedChatRow,isReviewedBareCodexRow,reviewedMessagesRoute,reviewedTokenizer} from './model-metadata.ts';
import {stripDisplayControls} from './redaction.ts';

export const PROVIDER = 'omniroute';
export interface FeatureOptions extends NativeOptions {
  webSearch:boolean;
  video:boolean;
  imageEdit:boolean;
  onlineTools:boolean;
  media:boolean;
  jobs:boolean;
  batches:boolean;
  leases:boolean;
  managementApi?:boolean;
}
export interface Config extends FeatureOptions {
  baseUrl: string;
  refreshMs: number;
  timeoutMs: number;
  include: string[];
  exclude: string[];
  hideRouters: boolean;
  variablePrice: string[];
  requireTools: boolean;
  reportedCost: boolean;
  liveQuotaRefresh: boolean;
  usageHistory: boolean;
  quotaAlerts: boolean;
  quotaWarningPercent: number;
  statusWidget: boolean;
  judgments: boolean;
  compression?:CompressionRequest;
  inspectRequests: boolean;
  catalogAlerts: boolean;
  stickySessions: boolean;
  bypassCache: boolean;
  bypassMemory: boolean;
  noLog: boolean;
  codexWebsockets?: boolean;
  backgroundPriority?: boolean;
  overridesFile?: string;
  imageCountBudget?: number;
}
export interface ModelMetadata {
  kind: ModelKind;
  raw: Record<string, unknown>;
  appliedOverrides?: ModelOverride;
  tools: boolean | null;
  structuredOutput?: boolean;
  fixedEffort?: string;
  alwaysReasons?: boolean;
  remoteCompaction?: ModelOverride['remote_compaction'];
  pricingStatus: 'estimated' | 'unknown' | 'variable';
  creditMetered?: true;
  cost: ModelCost;
  missingPriceFields: string[];
  defaultsUsed: string[];
  /** Gateway tiers before file or browser policy, including a matching parent alias. */
  gatewayWindows?: {standard?:number;maximum?:number;total?:number};
  limits?: {
    contextLength?: number;
    maxInputTokens?: number;
    maxOutputTokens?: number;
    contextWindow: number;
    maxTokens: number;
  };
}
type ProviderInputModel = NonNullable<ProviderConfigInput['models']>[number];
// The runtime accepts the full cost card and these capabilities beyond the public extension type.
export type OmniRouteModel = Omit<ProviderInputModel, 'cost'> & Pick<Model, 'tokenizer'> & {
  cost: ModelCost;
  imageCountBudget?: number;
  speechFormats?: SpeechFormat[];
  voice?: string;
};
const API_BY_KIND = {embedding: 'openai-embeddings', image: 'openai-images', tts: 'openai-speech', stt: 'openai-transcriptions', rerank: 'openrouter-rerank'} as const;
export type CatalogSkipReason = 'invalid' | 'duplicate' | 'include' | 'exclude' | 'unsupported-type' | 'tools-required' | 'unsupported-input';
export const skipDescriptions:Record<CatalogSkipReason,string>={
  invalid:'Invalid catalog row or model ID',duplicate:'Duplicate model ID',
  include:'Does not match OMNIROUTE_INCLUDE',exclude:'Matches OMNIROUTE_EXCLUDE',
  'unsupported-type':'Model type has no supported OMP transport','tools-required':'Tool calling is unavailable while OMNIROUTE_REQUIRE_TOOLS is true',
  'unsupported-input':'Text input is required for this route; image input alone is not enough',
};
export interface Catalog {
  models: OmniRouteModel[];
  metadata: Map<string, ModelMetadata>;
  scopedResilienceReset?:true;
  /** For shared audio IDs, metadata holds transcription and this map holds speech. */
  speechTwins?: Map<string, ModelMetadata>;
  /** Intentional command-only catalogs, not OMP inference kinds. */
  video?:Map<string,{sizes:string[];capabilities?:Record<string,unknown>}>;
  moderation?:Set<string>;
  skipped: number;
  rejections: Map<string, CatalogSkipReason[]>;
  diagnostics: {
    skippedByReason: Record<CatalogSkipReason, number>;
    fallbacks: Record<'chat' | 'embedding' | 'image', {contextWindow: number; maxTokens: number}>;
    overrides: OverrideDiagnostics;
  };
}
export const EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const list = (s?: string) => (s ?? '').split(',').map(x => x.trim()).filter(Boolean);
function booleanSetting(name: string, value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value === '') return fallback;
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new Error(`${name} must be true or false`);
}
function interval(name: string, value: string | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || value === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} must be an integer from ${min} to ${max}`);
  return n;
}
export function readFeatureOptions(env:Record<string,string|undefined>):FeatureOptions {
  const enabled=(name:string)=>booleanSetting(name,env[name],false);
  return {
    ...readNativeOptions(env),
    webSearch:enabled('OMNIROUTE_WEB_SEARCH'),video:enabled('OMNIROUTE_VIDEO'),imageEdit:enabled('OMNIROUTE_IMAGE_EDIT'),
    onlineTools:enabled('OMNIROUTE_ONLINE_TOOLS'),media:enabled('OMNIROUTE_MEDIA'),jobs:enabled('OMNIROUTE_JOBS'),
    batches:enabled('OMNIROUTE_BATCHES'),leases:enabled('OMNIROUTE_LEASES'),managementApi:enabled('OMNIROUTE_MANAGEMENT_API'),
  };
}
/** Non-protected catalog settings read by `readConfig` alongside `launchControls`. */
export const CATALOG_CONFIG_SETTINGS = [
  'OMNIROUTE_REFRESH_MS', 'OMNIROUTE_TIMEOUT_MS', 'OMNIROUTE_INCLUDE', 'OMNIROUTE_EXCLUDE',
  'OMNIROUTE_HIDE_ROUTERS', 'OMNIROUTE_REQUIRE_TOOLS', 'OMNIROUTE_REPORTED_COST',
  'OMNIROUTE_CATALOG_ALERTS', 'OMNIROUTE_VARIABLE_PRICE', 'OMNIROUTE_IMAGE_COUNT_BUDGET',
] as const;

export function readConfig(env: Record<string, string | undefined>): Config {
  if (!env.OMNIROUTE_BASE_URL) throw new Error('Set OMNIROUTE_BASE_URL to your OmniRoute public API root');
  let url: URL;
  try { url = new URL(env.OMNIROUTE_BASE_URL); } catch { throw new Error('OMNIROUTE_BASE_URL must be a valid URL'); }
  if (url.username || url.password || url.search || url.hash) throw new Error('OMNIROUTE_BASE_URL must not contain credentials, a query, or a fragment');
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  const allowHttp = booleanSetting('OMNIROUTE_ALLOW_INSECURE_HTTP', env.OMNIROUTE_ALLOW_INSECURE_HTTP, false);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && (loopback || allowHttp))) throw new Error('Use HTTPS, or explicitly allow insecure HTTP for your trusted network');
  let path = url.pathname.replace(/\/+$/, '');
  if (!path.endsWith('/v1')) path += '/v1';
  url.pathname = path;
  const compression=parseCompressionSetting(env.OMNIROUTE_COMPRESSION?.trim()||'inherit');
  if(compression===undefined)
    throw new Error('OMNIROUTE_COMPRESSION must be inherit, default, off, safe, allow-lossy or engine:<id> with a recognized engine ID');
  return {
    baseUrl: url.toString().replace(/\/$/, ''),
    ...readFeatureOptions(env),
    ...(compression!=='inherit'?{compression}:{}),
    refreshMs: interval('OMNIROUTE_REFRESH_MS', env.OMNIROUTE_REFRESH_MS, 300000, 30000, 86400000),
    timeoutMs: interval('OMNIROUTE_TIMEOUT_MS', env.OMNIROUTE_TIMEOUT_MS, 12000, 100, 14000),
    include: list(env.OMNIROUTE_INCLUDE), exclude: list(env.OMNIROUTE_EXCLUDE),
    hideRouters: booleanSetting('OMNIROUTE_HIDE_ROUTERS', env.OMNIROUTE_HIDE_ROUTERS, false),
    variablePrice: ['auto/*', 'combo/*', ...list(env.OMNIROUTE_VARIABLE_PRICE)],
    requireTools: booleanSetting('OMNIROUTE_REQUIRE_TOOLS', env.OMNIROUTE_REQUIRE_TOOLS, true),
    reportedCost: booleanSetting('OMNIROUTE_REPORTED_COST', env.OMNIROUTE_REPORTED_COST, false),
    liveQuotaRefresh: booleanSetting('OMNIROUTE_LIVE_QUOTA_REFRESH', env.OMNIROUTE_LIVE_QUOTA_REFRESH, false),
    usageHistory: booleanSetting('OMNIROUTE_USAGE_HISTORY', env.OMNIROUTE_USAGE_HISTORY, false),
    quotaAlerts: booleanSetting('OMNIROUTE_QUOTA_ALERTS', env.OMNIROUTE_QUOTA_ALERTS, false),
    quotaWarningPercent: interval('OMNIROUTE_QUOTA_WARNING_PERCENT', env.OMNIROUTE_QUOTA_WARNING_PERCENT, 80, 1, 100),
    statusWidget: booleanSetting('OMNIROUTE_STATUS_WIDGET', env.OMNIROUTE_STATUS_WIDGET, false),
    judgments: booleanSetting('OMNIROUTE_JUDGMENTS', env.OMNIROUTE_JUDGMENTS, false),
    inspectRequests: booleanSetting('OMNIROUTE_INSPECT_REQUESTS', env.OMNIROUTE_INSPECT_REQUESTS, true),
    catalogAlerts: booleanSetting('OMNIROUTE_CATALOG_ALERTS', env.OMNIROUTE_CATALOG_ALERTS, true),
    stickySessions: booleanSetting('OMNIROUTE_STICKY_SESSIONS', env.OMNIROUTE_STICKY_SESSIONS, false),
    bypassCache: booleanSetting('OMNIROUTE_BYPASS_CACHE', env.OMNIROUTE_BYPASS_CACHE, false),
    bypassMemory: booleanSetting('OMNIROUTE_BYPASS_MEMORY', env.OMNIROUTE_BYPASS_MEMORY, false),
    noLog: booleanSetting('OMNIROUTE_NO_LOG', env.OMNIROUTE_NO_LOG, false),
    codexWebsockets: booleanSetting('OMNIROUTE_CODEX_WEBSOCKETS', env.OMNIROUTE_CODEX_WEBSOCKETS, false),
    backgroundPriority: booleanSetting('OMNIROUTE_BACKGROUND_PRIORITY', env.OMNIROUTE_BACKGROUND_PRIORITY, false),
    ...(env.OMNIROUTE_OVERRIDES_FILE?{overridesFile:env.OMNIROUTE_OVERRIDES_FILE}:{}),
    ...(env.OMNIROUTE_IMAGE_COUNT_BUDGET?{imageCountBudget:interval('OMNIROUTE_IMAGE_COUNT_BUDGET',env.OMNIROUTE_IMAGE_COUNT_BUDGET,0,1,2000)}:{}),
  };
}
export function usesChatControls(config:Pick<Config,'reportedCost'|'inspectRequests'|'stickySessions'|'bypassCache'|'bypassMemory'|'noLog'|'compression'> & {leases?:boolean;backgroundPriority?:boolean}):boolean {
  return config.reportedCost || config.inspectRequests || config.stickySessions || config.bypassCache || config.bypassMemory || config.noLog ||
    !!config.compression || config.leases===true || config.backgroundPriority===true;
}
export function compileGlob(glob: string): RegExp {
  const pattern = glob.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  return new RegExp(`^${pattern}$`);
}
export function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}
function nonnegative(value: unknown): number | undefined {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(value))) return undefined;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}
export function price(pricing: Record<string, unknown>, perMillion: string, perToken: string): number | undefined {
  const direct = nonnegative(pricing[perMillion]);
  if (direct !== undefined) return direct;
  const fallback = nonnegative(pricing[perToken]);
  const converted = fallback === undefined ? undefined : fallback * 1e6;
  return converted !== undefined && Number.isFinite(converted) ? converted : undefined;
}
function applyLongContext(cost: ModelCost, value: unknown, flatRead: number | undefined, flatWrite: number | undefined): void {
  const tier = record(value);
  if (!tier) return;
  const {threshold, inclusive = false} = tier;
  if (typeof threshold !== 'number' || !Number.isFinite(threshold) || threshold <= 0 || typeof inclusive !== 'boolean') return;
  // OMP replaces the full rate card at the boundary; OmniRoute only replaces specified legs.
  const input = tier.input === undefined ? cost.input : nonnegative(tier.input);
  const output = tier.output === undefined ? cost.output : nonnegative(tier.output);
  // Only an explicit flat cache rate carries over; otherwise use the tier's input price.
  const cacheRead = tier.cached === undefined ? flatRead ?? input : nonnegative(tier.cached);
  const cacheWrite = tier.cache_creation === undefined ? flatWrite ?? input : nonnegative(tier.cache_creation);
  if (input === undefined || output === undefined || cacheRead === undefined || cacheWrite === undefined) return;
  cost.longContext = {inputThreshold:threshold, inputThresholdInclusive:inclusive, input, output, cacheRead, cacheWrite};
}
// Exact MP3-only routes from OmniRoute's audio registry, including the Qwen routing alias.
const mp3OnlySpeech: Record<string,true> = {
  'gtts/default':true, 'hcnsec/stepaudio-2.5-tts':true, 'hyperbolic/melo-tts':true,
  'minimax/speech-2.8-hd':true, 'minimax/speech-2.8-turbo':true,
  'minimax-cn/speech-2.8-hd':true, 'minimax-cn/speech-2.8-turbo':true,
  'uc/jade':true,
  'qwen-cloud-token-plan/qwen-audio-3.0-tts-plus':true, 'qct/qwen-audio-3.0-tts-plus':true,
  'deapi/Kokoro':true, 'deapi/Chatterbox':true,
  'deapi/Qwen3_TTS_12Hz_1_7B_CustomVoice':true, 'deapi/Qwen3_TTS_12Hz_1_7B_VoiceDesign':true,
};
const wavOnlySpeech: Record<string,true> = {
  'flexai/Kokoro-82M':true,
  'coqui/tts_models/en/ljspeech/tacotron2-DDC':true,
  'nvidia/fastpitch':true,
  'nvidia/tacotron2':true,
  'tortoise/tortoise-v2':true,
};
const mp3WavSpeech: Record<string,true> = {
  'cartesia/sonic-2':true, 'cartesia/sonic-3':true,
  'xiaomi-mimo/mimo-v2.5-tts':true, 'xiaomi-mimo/mimo-v2.5-tts-voicedesign':true, 'xiaomi-mimo/mimo-v2.5-tts-voiceclone':true,
  'mimo/mimo-v2.5-tts':true, 'mimo/mimo-v2.5-tts-voicedesign':true, 'mimo/mimo-v2.5-tts-voiceclone':true,
};
const inworldSpeech: Record<string,true> = {
  'inworld/inworld-tts-2':true, 'inworld/inworld-tts-1.5-mini':true,
};
function fixedSpeechFormats(id:string,row:Record<string,unknown>):SpeechFormat[]|undefined {
  // Polly accepts WAV but responds with headerless PCM.
  if(/^aws-polly\/(?:standard|neural|long-form|generative)$/.test(id))return ['mp3','pcm','opus'];
  if(id==='azure-speech/neural')return ['mp3','wav','pcm','opus'];
  if(Object.hasOwn(inworldSpeech,id))return ['mp3','wav','opus','pcm'];
  if(Object.hasOwn(mp3WavSpeech,id))return ['mp3','wav'];
  if(Object.hasOwn(wavOnlySpeech,id))return ['wav'];
  if(id==='ollama-local/phonon'||/^(?:google|vertex)\/gemini-(?:2\.5-(?:flash|pro)-preview-tts|3\.1-flash-tts-preview|3\.8-flash(?:-lite)?-tts)$/.test(id))return ['wav','pcm'];
  if(Object.hasOwn(mp3OnlySpeech,id))return ['mp3'];
  // Registered models use the same fixed-codec handlers as the built-in speech routes.
  const owner=row.owned_by;
  if(typeof owner!=='string' || !id.startsWith(`${owner}/`) || id.length<=owner.length+1)return;
  switch(owner){
    case 'speechify':return ['mp3','wav','aac','pcm'];
    case 'lemonfox':return ['mp3','opus','aac','flac','pcm','wav'];
    case 'unreal-speech':return ['mp3','pcm'];
    case 'rime':return ['mp3','wav','opus','pcm'];
    case 'typecast':return ['mp3','wav'];
    case 'camb-ai':return ['mp3','wav','flac','aac','pcm'];
    case 'smallest-ai':return ['mp3','wav','pcm'];
    case 'google-cloud-tts':return ['mp3','opus','wav','pcm'];
  }
  if(row.custom!==true)return;
  if(owner==='minimax'||owner==='minimax-cn'||owner==='hyperbolic'||owner==='hcnsec')return ['mp3'];
  if(owner==='nvidia')return ['wav'];
  if(owner==='google'||owner==='vertex')return ['wav','pcm'];
}
function speechFormats(id:string,row:Record<string,unknown>,override:ModelOverride|undefined):SpeechFormat[]|undefined {
  const ttsAi=/^tts-ai\/(?:kokoro|piper|vits|melotts)$/.test(id) && row.custom!==true && row.dynamic!==true && row.parent==null &&
    (row.owned_by===undefined || row.owned_by==='tts-ai') && (row.root===undefined || row.root===id.slice('tts-ai/'.length));
  const fixed:SpeechFormat[]|undefined=ttsAi?['mp3','wav','flac']:fixedSpeechFormats(id,row);
  if(!fixed && override?.speech_formats)return override.speech_formats;
  const formats=row.speech_formats;
  const supported=Array.isArray(formats) && (ttsAi || !override?.speech_formats)
    ? (fixed??SPEECH_FORMATS).filter(format=>formats.includes(format)) : undefined;
  const available=supported?.length?supported:fixed;
  if(!available || !override?.speech_formats)return available;
  const narrowed=override.speech_formats.filter(format=>available.includes(format));
  return narrowed.length?narrowed:available;
}
const literalTierProviders: Record<string,true> = {
  cursor:true, cu:true, 'cursor-api':true, cua:true,
  'devin-cli':true, 'devin-cli-agentic':true, 'devin-desktop':true, dv:true, dva:true,
};
const antigravityProviders: Record<string,true> = {antigravity:true, ag:true, agy:true};
// Outside direct Claude lanes the gateway only translates known Claude effort bases.
const claudeEffortBases: Record<string,true> = {
  'opus-4-5':true, 'opus-4-6':true, 'opus-4-7':true, 'opus-4-8':true, 'opus-5':true, 'opus-5-5':true, 'opus-5-6':true,
  'sonnet-4-5':true, 'sonnet-4-6':true, 'sonnet-5':true, 'sonnet-5-5':true, 'sonnet-5-6':true,
  'haiku-4-5':true, 'haiku-5-5':true, 'fable-5':true, 'fable-5-1':true, 'fable-5-2':true,
};
function fixedClaudeEffort(id:string,owner:string,directClaude:boolean):boolean {
  if(owner==='combo'||id.startsWith('no-think/')||!/-(?:low|medium|high|xhigh|max)$/i.test(id))return false;
  const slash=id.indexOf('/');
  const prefix=slash<0?'':id.slice(0,slash).toLowerCase();
  if(Object.hasOwn(literalTierProviders,owner)||Object.hasOwn(literalTierProviders,prefix))return false;
  if(directClaude)return true;
  const bare=id.slice(id.lastIndexOf('/')+1);
  // Only these Antigravity Claude tiers bypass the gateway's generic suffix translation.
  if((Object.hasOwn(antigravityProviders,owner)||Object.hasOwn(antigravityProviders,prefix))&&
    /^claude-(?:opus|sonnet|haiku)-(?:[5-9]|\d{2,})-\d+-(?:high|medium|low)$/i.test(bare))return false;
  const base=bare.slice(0,bare.lastIndexOf('-'));
  // modelSpecs matches canonical IDs by prefix (e.g. opus-5-thinking), but not dotted or Bedrock aliases.
  if(/^claude-(?:opus-4-[5-8]|opus-5|sonnet-4-[56]|sonnet-5|haiku-4-5-20251001|haiku-5-5|fable-5)/i.test(base))return true;
  const match=/^(?:(?:(?:eu|us|global)\.)?anthropic\.)?claude-(\w+-\d+(?:[.-]\d{1,2})?)(?:-\d{8}|-fast)?$/i.exec(base);
  return !!match && Object.hasOwn(claudeEffortBases,match[1].toLowerCase().replace('.','-'));
}
// These lanes fold the suffix before the Chat-to-Claude translator sees it.
function pinnedClaudeEffort(id:string,original:Record<string,unknown>,directClaude:boolean):string|undefined {
  if(directClaude)return id.slice(id.lastIndexOf('-')+1).toLowerCase();
  if(original.owned_by!=='tabitoken'||original.custom===true)return;
  const match=/^tabitoken\/claude-opus-5-(low|medium|high|xhigh|max)$/.exec(id);
  if(!match)return;
  const tiers=record(original.capabilities)?.effort_tiers;
  if(Array.isArray(tiers)&&tiers.includes(match[1]))return match[1];
}
// Generated aliases inherit the base's tiers. Only Go lists both spellings of V4.1 Flash.
function fixedDeepSeekEffort(id:string,owner:string,original:Record<string,unknown>):boolean {
  if(original.custom===true)return false;
  const match=/^(ds|deepseek|opencode-go|opencode-zen)\/deepseek-(v4-pro|v4-flash|v4-flash-vision-exp|flash|v4\.1-flash)-(none|low|high|max)$/.exec(id);
  if(!match)return false;
  const [,prefix,base,effort]=match;
  if((base==='v4-flash-vision-exp'||base==='v4.1-flash') && prefix!=='opencode-go')return false;
  if(base==='flash' && prefix==='opencode-zen')return false;
  if(prefix==='ds'||prefix==='deepseek'){
    if(owner!=='deepseek' && owner!=='ds')return false;
  }else if(owner!==prefix)return false;
  const tiers=record(original.capabilities)?.effort_tiers;
  return Array.isArray(tiers) && tiers.includes(effort);
}
// OMP's V4.0 vision exemption is scoped to its own DeepSeek provider. Only
// lift the strip on a gateway-confirmed official Flash row or generated tier.
function officialFlashVision(id:string,owner:string,original:Record<string,unknown>,fixedEffort:boolean):boolean {
  if((owner!=='deepseek' && owner!=='ds') || original.custom===true)return false;
  const base=fixedEffort?id.slice(0,id.lastIndexOf('-')):id;
  if(base!=='ds/deepseek-v4-flash' && base!=='deepseek/deepseek-v4-flash')return false;
  const vision=record(original.capabilities)?.vision;
  return Array.isArray(original.input_modalities)?vision!==false && original.input_modalities.includes('image'):vision===true;
}
function chatApi(row:Record<string,unknown>,override:ModelOverride|undefined,directClaude:boolean,fixedEffort:boolean) {
  // Native Messages bypasses the translation that turns a fixed suffix into reasoning_effort.
  if(fixedEffort)return 'openai-completions';
  if(override?.api==='openai-completions'||override?.api==='openai-responses'||override?.api==='anthropic-messages')return override.api;
  if(directClaude)return 'anthropic-messages';
  const endpoints=row.supported_endpoints;
  if(row.api_format==='responses'||Array.isArray(endpoints)&&endpoints.includes('responses')&&!endpoints.includes('chat'))return 'openai-responses';
  return 'openai-completions';
}
function claudeThinkingMode(id:string) {
  const match=/^claude-(\w+)-(\d+)(?:[.-](\d{1,2})(?:-|$)|-|$)/.exec(id.slice(id.lastIndexOf('/')+1));
  if(!match)return 'budget';
  const [,family,major,minor]=match;
  const generation=Number(major)*100+Number(minor??0);
  if(generation>=(family==='haiku'?505:406))return 'anthropic-adaptive';
  return family==='opus'&&generation>=405?'anthropic-budget-effort':'budget';
}
/** Route eligibility only. Enabling media still requires trusted, fresh operator evidence. */
export function directMediaRoute(id:string,api:string|undefined,raw:Record<string,unknown>):boolean {
  if(api!=='openai-responses' || raw.api_format!=='responses' || !Array.isArray(raw.supported_endpoints) ||
    !raw.supported_endpoints.includes('responses'))return false;
  const owner=typeof raw.owned_by==='string'?raw.owned_by.trim().toLowerCase():'';
  return !!owner && !['combo','codex-app-server','cxa'].includes(owner) &&
    !/^(?:auto|combo|no-think|cxa|codex-app-server)(?:\/|$)/.test(id);
}

/** Direct Chat Completions video_url route eligibility; requires trusted verified_video_input evidence. */
export function directChatVideoRoute(id:string,api:string|undefined,raw:Record<string,unknown>):boolean {
  if(api!=='openai-completions' || raw.custom===true || !isFixedChatRow(id,raw))return false;
  if(raw.api_format!=null && raw.api_format!=='chat' && raw.api_format!=='chat-completions')return false;
  const owner=canonicalProviderOwner(raw.owned_by);
  return !!owner && !['combo','auto','openrouter','codex-app-server','cxa'].includes(owner) &&
    !/^(?:auto|combo|no-think|openrouter|cxa|codex-app-server)(?:\/|$)/i.test(id);
}

const ROUTER_MODELS:Readonly<Record<string,true>>={
  'openrouter/typesafe/jev-router':true,
  'openrouter/nvidia/switchyard':true,
  'pixelrouter/auto-image':true,
  'pixelrouter/auto-video':true,
  'adapta-web/adapta-one':true,
};
const ROUTER_SEGMENTS=new Set([
  'auto','auto-cost','auto-balance','auto-intelligence','kilo-auto','free','pareto-code','bodybuilder',
]);
function isRouterCatalogEntry(id:string):boolean {
  if(id==='auto' || id.startsWith('auto/') || id.startsWith('openrouter/openrouter/auto-') || Object.hasOwn(ROUTER_MODELS,id))return true;
  const segments=id.split('/').slice(1);
  return segments.some(segment=>ROUTER_SEGMENTS.has(segment) || segment.startsWith('auto:'));
}
function isRouterModel(id:string,row:Record<string,unknown>):boolean {
  return row.owned_by==='combo' || id.startsWith('auto/') || id.startsWith('combo/') ||
    id==='openrouter/openrouter/auto' || id.startsWith('openrouter/openrouter/auto-') || Object.hasOwn(ROUTER_MODELS,id);
}
function lacksCallerTools(id:string,row:Record<string,unknown>):boolean {
  if(row.parent!=null)return false;
  if(row.owned_by==='iask')return id==='iask/question' && row.custom!==true && row.dynamic!==true &&
    (row.root===undefined || row.root==='question');
  // Coze has no static roster. The model segment is the configured bot ID.
  return row.owned_by==='coze-cn' && /^coze-cn\/[^/\s]+$/.test(id) &&
    (row.root===undefined || row.root===id.slice('coze-cn/'.length));
}
function isSubqChatModel(id:string,owner:string,original:Record<string,unknown>):boolean {
  if(original.custom===true)return false;
  return owner==='subq' || owner==='subquadratic' || /^(?:subq|subquadratic|openrouter\/subquadratic)\//i.test(id);
}
// Mistral 5 nano/flash control temperature via reasoning_effort and reject explicit temperature values (OMP PR #23711).
function isMistral5TopPOnly(id:string,owner:string,original:Record<string,unknown>):boolean {
  if(original.custom===true)return false;
  if(owner!=='' && owner!=='mistral')return false;
  return /^mistral\/mistral-5-(?:0-)?(?:nano|flash)$/i.test(id);
}
function isDirectCodexRow(id:string,owner:string,original:Record<string,unknown>):boolean {
  if(original.custom===true)return false;
  if(/^(?:cx|codex)\/[^/]+$/.test(id))return owner==='' || owner==='codex' || owner==='cx';
  return isReviewedBareCodexRow(id,original);
}
function isCodexResponsesRoute(id:string,owner:string,api:string,original:Record<string,unknown>):boolean {
  return api==='openai-responses' && isDirectCodexRow(id,owner,original);
}
function positiveFinite(value:unknown):number|undefined {
  return typeof value==='number' && Number.isFinite(value) && value>0 ? value : undefined;
}
const canonicalOwner=canonicalProviderOwner;
function compatibleSiblingIdentity(child:Record<string,unknown>,sibling:Record<string,unknown>):boolean {
  const childOwner=canonicalOwner(child.owned_by),siblingOwner=canonicalOwner(sibling.owned_by);
  if(childOwner && siblingOwner && childOwner!==siblingOwner)return false;
  if(typeof child.root==='string' && typeof sibling.root==='string' && child.root!==sibling.root)return false;
  return true;
}
function compatibleParent(child:Record<string,unknown>,parent:Record<string,unknown>):boolean {
  if(child.custom===true || parent.custom===true)return false;
  return compatibleSiblingIdentity(child,parent);
}
function isNonChatType(value:unknown):boolean {
  if(typeof value!=='string')return false;
  const type=value.trim().toLowerCase();
  return type!=='' && type!=='chat' && type!=='text' && type!=='completion';
}
function windowSize(value:unknown) {
  const size=positiveInt(value);
  return size && size<=2147483647 ? size : undefined;
}
// OmniRoute can attach synced tiers only to the alias. The canonical row
// must still establish its own capacity before sharing that pair.
function windowSource(row:Record<string,unknown>,rawById:ReadonlyMap<string,Record<string,unknown>|null>) {
  if(row.context_window!==undefined || row.max_context_window!==undefined || typeof row.parent!=='string' ||
    !isModelId(row.root) || !canonicalOwner(row.owned_by) || !(positiveInt(row.context_length) || positiveInt(row.max_input_tokens)))return row;
  let parentId:unknown=row.parent;
  for(let depth=0;depth<4 && typeof parentId==='string';depth++){
    const parent=rawById.get(parentId);
    if(!parent || parent.root!==row.root || !canonicalOwner(parent.owned_by) || !compatibleParent(row,parent) || catalogKind(parent)!=='chat')break;
    if(parent.context_window!==undefined || parent.max_context_window!==undefined){
      const standard=windowSize(parent.context_window),maximum=windowSize(parent.max_context_window);
      if(standard && maximum && maximum>standard)return parent;
      break;
    }
    parentId=parent.parent;
  }
  return row;
}
function hasTransport(row:Record<string,unknown>):boolean {
  return row.api_format!==undefined || Array.isArray(row.supported_endpoints) && row.supported_endpoints.length>0;
}
function rowEffortTiers(row:Record<string,unknown>):unknown[]|undefined {
  const caps=record(row.capabilities);
  if(Array.isArray(caps?.effort_tiers))return caps.effort_tiers;
  if(Array.isArray(row.effort_tiers))return row.effort_tiers;
}
function rowDeclaresReasoning(row:Record<string,unknown>):boolean {
  const caps=record(row.capabilities);
  if(!caps)return false;
  return [caps.reasoning,caps.thinking,caps.supportsThinking].find(x=>typeof x==='boolean')===true;
}
function inheritRowMetadata(id:string,original:Record<string,unknown>,rawById:ReadonlyMap<string,Record<string,unknown>|null>):Record<string,unknown> {
  if(original.custom===true)return original;
  let type=original.type,subtype=original.subtype;
  let apiFormat=original.api_format,endpoints=original.supported_endpoints;
  let inheritedEffortTiers:unknown[]|undefined;
  let needType=type==null,needTransport=!hasTransport(original);
  let needEffortTiers=!id.startsWith('no-think/') && rowDeclaresReasoning(original) && rowEffortTiers(original)===undefined;
  if(!needType && !needTransport && !needEffortTiers)return original;
  const visited=new Set<string>([id]);
  let current:Record<string,unknown>=original;
  for(let depth=0;depth<4 && (needType || needTransport || needEffortTiers);depth++){
    const parentId=current.parent;
    if(typeof parentId!=='string' || !isModelId(parentId) || visited.has(parentId))break;
    visited.add(parentId);
    const parentRow=rawById.get(parentId);
    if(!parentRow || !compatibleParent(current,parentRow))break;
    if(needType && parentRow.type!=null){
      type=parentRow.type;
      if(subtype==null && parentRow.subtype!=null)subtype=parentRow.subtype;
      needType=false;
    }
    if(needTransport && hasTransport(parentRow)){
      apiFormat=parentRow.api_format;
      endpoints=parentRow.supported_endpoints;
      needTransport=false;
    }
    if(needEffortTiers){
      const parentTiers=rowEffortTiers(parentRow);
      if(parentTiers!==undefined){
        inheritedEffortTiers=parentTiers;
        needEffortTiers=false;
      }
    }
    current=parentRow;
  }
  if(needType && typeof original.owned_by==='string'){
    const owner=original.owned_by.trim();
    const slash=id.indexOf('/');
    const bare=typeof original.root==='string' && original.root.trim()?original.root.trim():slash>=0?id.slice(slash+1):'';
    const siblingId=owner && bare?`${owner}/${bare}`:'';
    if(siblingId && siblingId!==id && !visited.has(siblingId)){
      const sibling=rawById.get(siblingId);
      // Canonical non-chat specialty siblings (e.g. synced `jina-ai/*` embeddings with `custom: true`)
      // classify untyped alias rows out of `chat`, without ever relaxing `custom: true` guards for chat transport.
      const allowType=!!sibling && sibling.type!=null && (
        compatibleParent(original,sibling) ||
        isNonChatType(sibling.type) && compatibleSiblingIdentity(original,sibling)
      );
      if(allowType && sibling){
        type=sibling.type;
        if(subtype==null && sibling.subtype!=null)subtype=sibling.subtype;
        needType=false;
        if(needTransport && sibling.custom!==true && hasTransport(sibling)){
          apiFormat=sibling.api_format;
          endpoints=sibling.supported_endpoints;
          needTransport=false;
        }
      }
    }
  }
  if(type===original.type && subtype===original.subtype && apiFormat===original.api_format &&
    endpoints===original.supported_endpoints && inheritedEffortTiers===undefined)return original;
  const originalCaps=record(original.capabilities);
  return {
    ...original,
    ...(type!==undefined?{type}:{}),
    ...(subtype!==undefined?{subtype}:{}),
    ...(apiFormat!==undefined?{api_format:apiFormat}:{}),
    ...(endpoints!==undefined?{supported_endpoints:endpoints}:{}),
    ...(inheritedEffortTiers!==undefined?{capabilities:{...(originalCaps??{}),effort_tiers:inheritedEffortTiers}}:{}),
  };
}

interface CatalogEvidence {
  trustedOverrides:boolean;
  fresh:boolean;
  codexStandard?:(slug:string)=>number|null|undefined;
}

export function mapCatalog(payload: unknown, config: Config, overrides:ModelOverrides = {}, evidence?:CatalogEvidence): Catalog {
  const envelope = record(payload);
  if (!envelope || !Array.isArray(envelope.data)) throw new Error('OmniRoute models response must contain a data array');
  const include=config.include.map(compileGlob), exclude=config.exclude.map(compileGlob), variablePrice=config.variablePrice.map(compileGlob);
  const models: OmniRouteModel[] = [];
  const metadata = new Map<string, ModelMetadata>();
  let video:Catalog['video'],moderation:Catalog['moderation'];
  let speechTwins: Map<string, ModelMetadata> | undefined;
  const rejections = new Map<string, CatalogSkipReason[]>();
  const freshMetadata=evidence?.fresh===true && envelope.lastGood!==true;
  const trustedMetadata=freshMetadata && evidence?.trustedOverrides===true;
  const rawIds=new Set<string>();
  const rawById=new Map<string,Record<string,unknown>|null>();
  let ambiguousIds:Set<string>|undefined;
  for(const candidate of envelope.data){
    const raw=record(candidate);
    const id=raw?.id;
    if(!raw || !isModelId(id))continue;
    if(rawById.has(id)){
      rawById.set(id,null);
      if(freshMetadata)(ambiguousIds??=new Set()).add(id);
    }else rawById.set(id,raw);
    rawIds.add(id);
  }
  const diagnostics: Catalog['diagnostics'] = {
    skippedByReason: {invalid:0,duplicate:0,include:0,exclude:0,'unsupported-type':0,'tools-required':0,'unsupported-input':0},
    overrides: auditOverrides(overrides,rawIds),
    fallbacks: {
      chat: {contextWindow:0,maxTokens:0},
      embedding: {contextWindow:0,maxTokens:0},
      image: {contextWindow:0,maxTokens:0},
    },
  };
  let skipped = 0;
  const reject = (reason: CatalogSkipReason, id?: string) => {
    skipped++;
    diagnostics.skippedByReason[reason]++;
    if (id !== undefined) {
      const reasons = rejections.get(id);
      if (!reasons) rejections.set(id, [reason]);
      else if (!reasons.includes(reason)) reasons.push(reason);
    }
  };
  for (const candidate of envelope.data) {
    const original = record(candidate);
    const id = original?.id;
    if (!original || !isModelId(id)) { reject('invalid'); continue; }
    if (include.length > 0 && !include.some(pattern => pattern.test(id))) { reject('include', id); continue; }
    if (exclude.some(pattern => pattern.test(id)) || config.hideRouters && isRouterCatalogEntry(id)) { reject('exclude', id); continue; }
    const inherited = inheritRowMetadata(id, original, rawById);
    const {effective:row,applied}=applyOverridesToRow(inherited,overrides);
    const type=typeof row.type==='string'?row.type.toLowerCase():undefined;
    if(type==='video' && (config.video || config.batches)){
      const sizes=Array.isArray(row.supported_sizes)?row.supported_sizes.filter((s):s is string=>typeof s==='string' && /^[\w.:-]{1,48}$/.test(s)).slice(0,64):[];
      const capabilities=record(row.media_capabilities);
      (video??=new Map()).set(id,{sizes,...(capabilities?{capabilities}:{})});
    }
    if((type==='moderation' || isUntypedModerationRow(row)) && (config.onlineTools || config.batches))(moderation??=new Set()).add(id);
    const kind=catalogKind(row);
    if((kind==='tts' || kind==='stt') && !applied?.api && !applied?.subtype){
      const endpoints=row.supported_endpoints;
      const speech=Array.isArray(endpoints)?endpoints.includes('audio-speech'):row.api_format==='audio-speech';
      const transcription=Array.isArray(endpoints)?endpoints.includes('audio-transcriptions'):row.api_format==='audio-transcriptions';
      if((kind==='tts'?transcription && !speech:speech && !transcription) && !(Array.isArray(endpoints) && endpoints.includes('audio'))){
        reject('unsupported-type',id); continue;
      }
    }
    const existing = metadata.get(id);
    if (existing && (speechTwins?.has(id) ||
      !(existing.kind === 'tts' && kind === 'stt' || existing.kind === 'stt' && kind === 'tts'))) {
      reject('duplicate', id); continue;
    }
    if (!kind) { reject('unsupported-type', id); continue; }
    const specialty = kind === 'tts' || kind === 'stt' || kind === 'rerank';
    const caps = record(row.capabilities) ?? {};
    const tools = kind==='chat' && lacksCallerTools(id,original) ? false : typeof caps.tool_calling === 'boolean' ? caps.tool_calling : null;
    if (kind === 'chat' && config.requireTools && tools === false) { reject('tools-required', id); continue; }
    const owner = typeof row.owned_by === 'string' ? row.owned_by.trim().toLowerCase() : '';
    const directClaude=kind==='chat' && ((row.owned_by==='claude' && /^(?:cc|claude)\/claude-[^/]+$/.test(id)) ||
      (row.owned_by==='anthropic' && /^anthropic\/claude-[^/]+$/.test(id)));
    const fixedEffort=kind==='chat' && ((!directClaude || original.custom!==true) && fixedClaudeEffort(id,owner,directClaude) ||
      fixedDeepSeekEffort(id,owner,original));
    const pinnedEffort=fixedEffort?pinnedClaudeEffort(id,original,directClaude):undefined;
    const api=kind==='chat'?chatApi(row,applied,directClaude,fixedEffort):API_BY_KIND[kind];
    const tiers = Array.isArray(caps.effort_tiers) ? caps.effort_tiers : Array.isArray(row.effort_tiers) ? row.effort_tiers : [];
    const efforts = EFFORTS.filter(e => tiers.includes(e)) as Effort[];
    const acceptsNone = tiers.includes('none');
    const overrideCaps=applied?.capabilities;
    const explicitReasoning = [overrideCaps?.reasoning,overrideCaps?.thinking,overrideCaps?.supportsThinking,caps.reasoning, caps.thinking, caps.supportsThinking].find(x => typeof x === 'boolean');
    // Unlike OpenAI compat, native Messages infers efforts from reasoning:true alone.
    const reasoning = kind === 'chat' && !id.startsWith('no-think/') && (api!=='anthropic-messages'||efforts.length>0) &&
      (explicitReasoning === true || (explicitReasoning === undefined && efforts.length > 0));
    const dialsEffort = reasoning && !fixedEffort && efforts.length > 0;
    const effortMap: Partial<Record<Effort, string>> = {};
    if (dialsEffort) for (const effort of efforts) effortMap[effort] = effort;
    const modalities = Array.isArray(row.input_modalities) ? row.input_modalities : undefined;
    const input:OmniRouteModel['input'] = specialty ? ['text'] : modalities ? ['text','image'].filter(x => modalities.includes(x)) as ('text'|'image')[] : caps.vision === true ? ['text','image'] : ['text'];
    if (!specialty && !applied?.input_modalities && overrideCaps?.vision!==undefined) {
      if (overrideCaps.vision && !input.includes('image'))input.push('image');
      if (!overrideCaps.vision && input.includes('image'))input.splice(input.indexOf('image'),1);
    }
    // OMP sends a text prompt even for edits. Image-only enhancement is a different operation.
    if (input.length === 0 || (kind==='image' && !input.includes('text'))) { reject('unsupported-input', id); continue; }
    // Responses passthrough must be attested for this deployment, transport
    // and exact ID. An override cannot manufacture gateway capability evidence.
    const directMedia=trustedMetadata && config.multimodal && directMediaRoute(id,api,original);
    if(directMedia && applied?.verified_audio_input && Array.isArray(original.input_modalities) && original.input_modalities.includes('audio'))input.push('audio');
    const directChatVideo=trustedMetadata && config.multimodal && directChatVideoRoute(id,api,original);
    if(directChatVideo && applied?.verified_video_input && Array.isArray(original.input_modalities) && original.input_modalities.includes('video'))input.push('video');
    const videoRead=directMedia && applied?.verified_video_read && record(original.capabilities)?.video_read===true &&
      tools===true && input.includes('image') && input.includes('audio');
    const creditMetered = owner === 'kiro' || owner === 'kr';
    // Credit charges are reported per request. Even a populated token card is not a tariff.
    const pricing: Record<string, unknown> = creditMetered ? {} : record(row.pricing) ?? {};
    const rates = {
      input: price(pricing, 'input', 'prompt'), output: price(pricing, 'output', 'completion'),
      cacheRead: price(pricing, 'cached', 'input_cache_read'), cacheWrite: price(pricing, 'cache_creation', 'input_cache_write'),
    };
    const missingPriceFields = Object.entries(rates).filter(([,value]) => value === undefined).map(([key]) => key);
    const routerModel = isRouterModel(id, row);
    const variable = routerModel || pricing.variable === true || pricing.type === 'variable' || variablePrice.some(pattern => pattern.test(id));
    const pricingStatus = creditMetered || applied?.pricingStatus==='unknown' ? 'unknown' : applied?.pricingStatus==='variable' ? 'variable' :
      variable && applied?.pricingStatus!=='estimated' ? 'variable' : rates.input===undefined || rates.output===undefined ? 'unknown' : 'estimated';
    // Unknown and variable prices use numeric placeholders, not a claim that the route is free.
    const cost: ModelCost = pricingStatus === 'estimated'
      ? {input:rates.input ?? 0, output:rates.output ?? 0, cacheRead:rates.cacheRead ?? rates.input ?? 0, cacheWrite:rates.cacheWrite ?? rates.input ?? 0}
      : {input:0, output:0, cacheRead:0, cacheWrite:0};
    if (pricingStatus === 'estimated') applyLongContext(cost, pricing.long_context, rates.cacheRead, rates.cacheWrite);
    const defaultsUsed: string[] = [];
    // Token limits do not apply to speech, transcription or rerank rows: use placeholders without reporting fallbacks.
    const tracked = kind === 'chat' || kind === 'embedding' || kind === 'image' ? kind : undefined;
    const windows = kind === 'chat' ? windowSource(original,rawById) : undefined;
    const gatewayStandard = windowSize(windows?.context_window);
    const gatewayMaximum = windowSize(windows?.max_context_window);
    const declaredInput = positiveInt(original.max_input_tokens);
    const contextLength = positiveInt(row.context_length) ?? (windows === original ? gatewayStandard : undefined);
    const configuredInput = positiveInt(row.max_input_tokens);
    const maxInputTokens = declaredInput && configuredInput ? Math.min(declaredInput,configuredInput) : configuredInput;
    const maxOutputTokens = positiveInt(row.max_output_tokens);
    const capacity = contextLength && maxInputTokens ? Math.min(contextLength,maxInputTokens) : contextLength ?? maxInputTokens ?? 8192;
    // Some Codex rows expose just the approved capacity. A bundled standard
    // can split that capacity, but never grant a larger upstream window.
    const nativeStandard = evidence?.codexStandard && declaredInput && windows?.context_window === undefined &&
      !variable && rawById.get(id)===original && isDirectCodexRow(id,owner,original) &&
      isFixedChatRow(id,original) && reviewedTokenizer(id,original)
      ? windowSize(evidence.codexStandard(id.slice(id.indexOf('/')+1))) : undefined;
    const standard = gatewayStandard ?? nativeStandard;
    const total = gatewayStandard ? positiveInt(original.context_length) : undefined;
    const tierCap = gatewayMaximum && standard && gatewayMaximum>=standard ? gatewayMaximum : undefined;
    const ceiling = Math.min(total ?? Infinity,maxInputTokens ?? Infinity,tierCap ?? Infinity);
    const base = applied?.context_length ?? standard ?? capacity;
    // Last-good rows cannot grant file-only capabilities, but must respect a valid lower file ceiling.
    const fileCap = kind==='chat' && envelope.lastGood===true && evidence?.trustedOverrides ? applied?.max_context_window : undefined;
    const contextWindow = Math.min(base,capacity,ceiling);
    const maximum = gatewayMaximum ?? (nativeStandard ? capacity : undefined);
    const extended = maximum && Math.min(maximum,ceiling,fileCap && fileCap>contextWindow && fileCap<=ceiling ? fileCap : Infinity);
    const maxContextWindow = (contextLength || maxInputTokens) && extended && extended > contextWindow ? extended : undefined;
    const maxTokens = Math.min(maxOutputTokens ?? 2048,maxContextWindow ?? contextWindow);
    if (tracked && !contextLength && !maxInputTokens) {
      defaultsUsed.push('context_length=8192'); diagnostics.fallbacks[tracked].contextWindow++;
    }
    if (tracked && !maxOutputTokens) {
      defaultsUsed.push('max_output_tokens=2048'); diagnostics.fallbacks[tracked].maxTokens++;
    }
    // Read the budget from the reviewed override, never from an unreviewed gateway field of the same name.
    const imageCountBudget = kind === 'chat' && input.includes('image') ? applied?.image_count_budget ?? config.imageCountBudget : undefined;
    const cleanedName = typeof row.name === 'string' ? stripDisplayControls(row.name.slice(0,240)) : '';
    const rawName = cleanedName.trim() ? cleanedName : id;
    const name = pricingStatus === 'estimated' ? rawName : `${rawName} [price ${pricingStatus}]${creditMetered ? ' [credit-metered]' : ''}`;
    const formats=kind==='tts'?speechFormats(id,original,applied):undefined;
    const fixedIdentity=freshMetadata && kind==='chat' && !ambiguousIds?.has(id) && !variable && isFixedChatRow(id,original);
    const fixedChat=fixedIdentity && pricingStatus==='estimated';
    const tokenizer=fixedIdentity && (pricingStatus==='estimated' || pricingStatus==='unknown')
      ?(trustedMetadata?applied?.tokenizer:undefined)??reviewedTokenizer(id,original):undefined;
    const trustedNative=fixedChat && trustedMetadata;
    const promptCache=trustedNative && applied?.prompt_cache!==undefined && !config.bypassCache && api==='anthropic-messages' &&
      reviewedMessagesRoute(id,original)?applied.prompt_cache:undefined;
    const remoteCompaction=trustedNative?eligibleRemoteCompaction(config,id,original,api,applied?.remote_compaction):undefined;
    const serverCompaction=trustedNative && eligibleAnthropicServerCompaction(id,original,api,applied?.server_compaction);
    const signingEndpoint=kind==='chat' && api==='anthropic-messages' && (
      (reviewedMessagesRoute(id,original) && applied?.signing_endpoint!==false) ||
      (trustedMetadata && applied?.signing_endpoint===true)
    );
    const encryptedReasoningTrace=kind==='chat' && api!=='anthropic-messages' && (
      (isSubqChatModel(id,owner,original) && applied?.encrypted_reasoning_trace!==false) ||
      (trustedMetadata && applied?.encrypted_reasoning_trace===true)
    );
    const snapcompactOverride=trustedMetadata && kind==='chat'?applied?.snapcompact_shape:undefined;
    const snapcompactFrame=snapcompactOverride?snapcompactOverride.frameSize??snapcompactOverride.frame_size:undefined;
    const snapcompactShape=snapcompactOverride?{variant:snapcompactOverride.variant,...(snapcompactFrame!==undefined?{frameSize:snapcompactFrame}:{})}:undefined;
    const sideTurnCache=trustedMetadata && kind==='chat'?applied?.side_turn_cache:undefined;
    const omitMaxOutputTokens=trustedMetadata && kind==='chat'?applied?.omit_max_output_tokens:undefined;
    const rawMultiplier=positiveFinite(original.premium_multiplier)??positiveFinite(record(original.pricing)?.premium_multiplier);
    const premiumMultiplier=kind==='chat'?(trustedMetadata?applied?.premium_multiplier:undefined)??rawMultiplier:undefined;
    const preferWebsockets=api==='openai-responses'
      ? (trustedMetadata && applied?.prefer_websockets!==undefined
          ? applied.prefer_websockets
          : config.codexWebsockets===true && applied?.prefer_websockets!==false && isCodexResponsesRoute(id,owner,api,original))
      : undefined;
    const anthropicCompat=kind==='chat' && api==='anthropic-messages' && (signingEndpoint || serverCompaction)
      ? {...(signingEndpoint?{signingEndpoint:true}:{}),...(serverCompaction?{supportsServerCompaction:true}:{})}
      : undefined;
    models.push({
      id, name, api, kind,
      reasoning,
      ...(kind === 'chat' && tools !== null ? {supportsTools:tools} : {}),
      ...(dialsEffort ? {thinking: {mode:api==='anthropic-messages'?claudeThinkingMode(id):'effort' as const, efforts}} : {}),
      input, contextWindow, ...(maxContextWindow !== undefined ? {maxContextWindow} : {}), maxTokens,
      ...(imageCountBudget !== undefined ? {imageCountBudget} : {}),
      ...(formats ? {speechFormats:formats} : {}),
      ...(tokenizer!==undefined?{tokenizer}:{}),
      ...(promptCache!==undefined?{promptCache}:{}),
      ...(serverCompaction?{remoteCompaction:{api:'anthropic-messages' as const,enabled:true}}:{}),
      ...(snapcompactShape?{snapcompactShape}:{}),
      ...(premiumMultiplier!==undefined?{premiumMultiplier}:{}),
      ...(sideTurnCache!==undefined?{sideTurnCache}:{}),
      ...(omitMaxOutputTokens!==undefined?{omitMaxOutputTokens}:{}),
      cost,
      ...(anthropicCompat ? {compat: anthropicCompat} : {}),
      ...(kind === 'chat' && api!=='anthropic-messages' ? {compat: {supportsReasoningEffort: dialsEffort,
        ...(fixedEffort ? {supportsReasoningParams:false,omitReasoningEffort:true,reasoningDisableMode:'omit' as const} : {}),
        ...(pinnedEffort ? {extraBody:{reasoning_effort:pinnedEffort}} : {}),
        ...(input.includes('image') && officialFlashVision(id,owner,original,fixedEffort) ? {stripImageInput:false} : {}),
        ...(api==='openai-completions' && isMistral5TopPOnly(id,owner,original) ? {samplingParameters:['top_p'] as const} : {}),
        ...(routerModel ? {modelRouter:true} : {}),
        ...(encryptedReasoningTrace ? {encryptedReasoningTrace:true} : {}),
        ...(dialsEffort ? {omitReasoningEffort: false, reasoningEffortMap: effortMap,
          ...(acceptsNone ? {reasoningDisableMode: 'none-effort' as const} : {})} : {}),
        trustExplicitThinkingOnly:true,...(api==='openai-responses'?{statefulResponses:false,...(videoRead?{supportsVideoRead:true}:{})}:{thinkingFormat:'openai' as const,supportsUsageInStreaming:true})}} : {}),
      ...(preferWebsockets!==undefined?{preferWebsockets}:{}),
    });
    const locked=kind!=='chat'?undefined:id.startsWith('no-think/')?'none':fixedEffort?id.slice(id.lastIndexOf('-')+1).toLowerCase():undefined;
    const always=kind==='chat'?[caps.always_reasons,caps.alwaysReasons,row.always_reasons,row.alwaysReasons].find(flag=>typeof flag==='boolean'):undefined;
    const details: ModelMetadata = {kind,raw:structuredClone(original),...(applied?{appliedOverrides:applied}:{}),tools,pricingStatus,
      ...(kind==='chat' && typeof caps.structured_output==='boolean'?{structuredOutput:caps.structured_output}:{}),
      ...(remoteCompaction?{remoteCompaction}:{}),
      ...(locked?{fixedEffort:locked}:{}),...(typeof always==='boolean'?{alwaysReasons:always}:{}),
      ...(gatewayStandard || gatewayMaximum ? {gatewayWindows:{standard:gatewayStandard,maximum:gatewayMaximum,total}} : {}),
      ...(tracked?{limits:{contextLength,maxInputTokens,maxOutputTokens,contextWindow,maxTokens}}:{}),
      ...(creditMetered?{creditMetered:true}:{}),cost,missingPriceFields,defaultsUsed};
    if (existing) {
      speechTwins ??= new Map();
      speechTwins.set(id, kind === 'tts' ? details : existing);
    }
    if (!existing || kind === 'stt') metadata.set(id, details);
  }
  const catalog={models,metadata,...(speechTwins?{speechTwins}:{}),...(video?{video}:{}),...(moderation?{moderation}:{}),skipped,rejections,diagnostics};
  if(trustedMetadata && diagnostics.overrides.matched)projectModelPolicy(catalog);
  return catalog;
}
export async function fetchCatalog(config: Config, key?: string, fetchImpl: typeof fetch = fetch, envKey?: string,
  signal?:AbortSignal,beforeNextPage?:()=>void): Promise<{data: unknown[];lastGood?:true;scopedResilienceReset?:true}> {
  try {
    const {payload,headers}=await getCatalogPages(config,key,fetchImpl,'models',envKey,{signal,beforeNextPage});
    if(payload.data.length && !payload.data.some(row=>isModelId(record(row)?.id)))throw new GatewayError('OmniRoute models response has no usable model IDs','invalid-shape');
    const state=catalogAvailability(headers);
    if(state==='incomplete')throw new GatewayError('OmniRoute models catalog is incomplete','invalid-shape');
    if(state==='cached')return {data:payload.data,lastGood:true};
    if(config.managementApi===true){
      const version=headers.get('x-omniroute-version');
      // Both the global and scoped handlers shipped under 3.8.57 development builds.
      const match=version && version.length<80 && /^v?(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})(?:\+[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*)?$/.exec(version);
      if(match){
        const [,major,minor,patch]=match;
        if(+major>3 || major==='3' && (+minor>8 || minor==='8' && +patch>=58))return {...payload,scopedResilienceReset:true};
      }
    }
    return payload;
  } catch(error) {
    if(error instanceof GatewayError)throw new GatewayError(error.message.replace(/^OmniRoute (?!models )/,'OmniRoute models '),error.code,error.status);
    throw error;
  }
}
