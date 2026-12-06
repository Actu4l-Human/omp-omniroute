import type { ProviderModelConfig } from '@oh-my-pi/pi-coding-agent';
import type { Effort } from '@oh-my-pi/pi-ai';
import {applyOverridesToRow,auditOverrides,type ModelOverrides,type ModelOverride,type OverrideDiagnostics} from './overrides.ts';
import {getGatewayJson,GatewayError} from './gateway.ts';

export const PROVIDER = 'omniroute';
export interface Config {
  baseUrl: string;
  refreshMs: number;
  timeoutMs: number;
  include: string[];
  exclude: string[];
  variablePrice: string[];
  requireTools: boolean;
  reportedCost: boolean;
  inspectRequests: boolean;
  catalogAlerts: boolean;
  stickySessions: boolean;
  bypassCache: boolean;
  bypassMemory: boolean;
  noLog: boolean;
  overridesFile?: string;
  imageCountBudget?: number;
}
export interface ModelMetadata {
  raw: Record<string, unknown>;
  appliedOverrides?: ModelOverride;
  tools: boolean | null;
  pricingStatus: 'estimated' | 'unknown' | 'variable';
  missingPriceFields: string[];
  defaultsUsed: string[];
}
// The current OMP runtime accepts supportsTools and imageCountBudget; its public extension type omits them.
export type OmniRouteModel = ProviderModelConfig & {supportsTools?: boolean; imageCountBudget?: number};
type ModelKind = 'chat' | 'embedding' | 'image' | 'tts' | 'stt' | 'rerank';
const API_BY_KIND = {embedding: 'openai-embeddings', image: 'openai-images', tts: 'openai-speech', stt: 'openai-transcriptions', rerank: 'openrouter-rerank'} as const;
export type CatalogSkipReason = 'invalid' | 'duplicate' | 'include' | 'exclude' | 'unsupported-type' | 'tools-required' | 'unsupported-input';
export interface Catalog {
  models: OmniRouteModel[];
  metadata: Map<string, ModelMetadata>;
  skipped: number;
  rejections: Map<string, CatalogSkipReason[]>;
  diagnostics: {
    skippedByReason: Record<CatalogSkipReason, number>;
    fallbacks: Record<'chat' | 'embedding' | 'image', {contextWindow: number; maxTokens: number}>;
    overrides: OverrideDiagnostics;
  };
}
const EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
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
  return {
    baseUrl: url.toString().replace(/\/$/, ''),
    refreshMs: interval('OMNIROUTE_REFRESH_MS', env.OMNIROUTE_REFRESH_MS, 300000, 30000, 86400000),
    timeoutMs: interval('OMNIROUTE_TIMEOUT_MS', env.OMNIROUTE_TIMEOUT_MS, 12000, 100, 14000),
    include: list(env.OMNIROUTE_INCLUDE), exclude: list(env.OMNIROUTE_EXCLUDE),
    variablePrice: ['auto/*', 'combo/*', ...list(env.OMNIROUTE_VARIABLE_PRICE)],
    requireTools: booleanSetting('OMNIROUTE_REQUIRE_TOOLS', env.OMNIROUTE_REQUIRE_TOOLS, true),
    reportedCost: booleanSetting('OMNIROUTE_REPORTED_COST', env.OMNIROUTE_REPORTED_COST, false),
    inspectRequests: booleanSetting('OMNIROUTE_INSPECT_REQUESTS', env.OMNIROUTE_INSPECT_REQUESTS, true),
    catalogAlerts: booleanSetting('OMNIROUTE_CATALOG_ALERTS', env.OMNIROUTE_CATALOG_ALERTS, true),
    stickySessions: booleanSetting('OMNIROUTE_STICKY_SESSIONS', env.OMNIROUTE_STICKY_SESSIONS, false),
    bypassCache: booleanSetting('OMNIROUTE_BYPASS_CACHE', env.OMNIROUTE_BYPASS_CACHE, false),
    bypassMemory: booleanSetting('OMNIROUTE_BYPASS_MEMORY', env.OMNIROUTE_BYPASS_MEMORY, false),
    noLog: booleanSetting('OMNIROUTE_NO_LOG', env.OMNIROUTE_NO_LOG, false),
    ...(env.OMNIROUTE_OVERRIDES_FILE?{overridesFile:env.OMNIROUTE_OVERRIDES_FILE}:{}),
    ...(env.OMNIROUTE_IMAGE_COUNT_BUDGET?{imageCountBudget:interval('OMNIROUTE_IMAGE_COUNT_BUDGET',env.OMNIROUTE_IMAGE_COUNT_BUDGET,0,1,2000)}:{}),
  };
}
export function usesChatAdapter(config:Pick<Config,'reportedCost'|'inspectRequests'|'stickySessions'|'bypassCache'|'bypassMemory'|'noLog'>):boolean {
  return config.reportedCost || config.inspectRequests || config.stickySessions || config.bypassCache || config.bypassMemory || config.noLog;
}
function compileGlob(glob: string): RegExp {
  const pattern = glob.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  return new RegExp(`^${pattern}$`);
}
function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}
function nonnegative(value: unknown): number | undefined {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(value))) return undefined;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}
function price(pricing: Record<string, unknown>, perMillion: string, perToken: string): number | undefined {
  const direct = nonnegative(pricing[perMillion]);
  if (direct !== undefined) return direct;
  const fallback = nonnegative(pricing[perToken]);
  const converted = fallback === undefined ? undefined : fallback * 1e6;
  return converted !== undefined && Number.isFinite(converted) ? converted : undefined;
}
function chatApi(id:string,row:Record<string,unknown>,override:ModelOverride|undefined,config:Config,nativeChat:boolean) {
  if(!nativeChat)return usesChatAdapter(config)?'omniroute-chat':'openai-completions';
  if(override?.api==='openai-completions'||override?.api==='openai-responses'||override?.api==='anthropic-messages')return override.api;
  // The gateway applies a Claude effort suffix only when translating from another protocol.
  if(!/-(?:low|medium|high|xhigh|max)$/.test(id)&&((row.owned_by==='claude'&&/^(?:cc|claude)\/claude-[^/]+$/.test(id))||
    (row.owned_by==='anthropic'&&/^anthropic\/claude-[^/]+$/.test(id))))return 'anthropic-messages';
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
export function mapCatalog(payload: unknown, config: Config, overrides:ModelOverrides = {}, nativeChat = false): Catalog {
  const envelope = record(payload);
  if (!envelope || !Array.isArray(envelope.data)) throw new Error('OmniRoute models response must contain a data array');
  const include=config.include.map(compileGlob), exclude=config.exclude.map(compileGlob), variablePrice=config.variablePrice.map(compileGlob);
  const models: OmniRouteModel[] = [];
  const metadata = new Map<string, ModelMetadata>();
  const rejections = new Map<string, CatalogSkipReason[]>();
  const rawIds=new Set<string>();
  for(const candidate of envelope.data){const id=record(candidate)?.id;if(typeof id==='string')rawIds.add(id);}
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
    const {effective:row,applied}=original?applyOverridesToRow(original,overrides):{effective:undefined,applied:undefined};
    if (!row || typeof id !== 'string' || !id || id.length > 512 || /[\x00-\x1f\x7f-\x9f]/.test(id)) { reject('invalid'); continue; }
    if (metadata.has(id)) { reject('duplicate', id); continue; }
    if (include.length > 0 && !include.some(pattern => pattern.test(id))) { reject('include', id); continue; }
    if (exclude.some(pattern => pattern.test(id))) { reject('exclude', id); continue; }
    const type = typeof row.type === 'string' ? row.type.toLowerCase() : 'chat';
    const subtype = typeof row.subtype === 'string' ? row.subtype.toLowerCase() : undefined;
    const kind: ModelKind | undefined = type === 'embedding' ? 'embedding' : type === 'image' ? 'image' : type === 'rerank' ? 'rerank'
      : type === 'audio' ? (subtype === 'speech' ? 'tts' : subtype === 'transcription' ? 'stt' : undefined)
      : type === 'chat' || type === 'text' || type === 'completion' ? 'chat' : undefined;
    if (!kind) { reject('unsupported-type', id); continue; }
    const specialty = kind === 'tts' || kind === 'stt' || kind === 'rerank';
    const caps = record(row.capabilities) ?? {};
    const tools = typeof caps.tool_calling === 'boolean' ? caps.tool_calling : null;
    if (kind === 'chat' && config.requireTools && tools === false) { reject('tools-required', id); continue; }
    const tiers = Array.isArray(caps.effort_tiers) ? caps.effort_tiers : Array.isArray(row.effort_tiers) ? row.effort_tiers : [];
    const efforts = EFFORTS.filter(e => tiers.includes(e)) as Effort[];
    const acceptsNone = tiers.includes('none');
    const overrideCaps=applied?.capabilities;
    const explicitReasoning = [overrideCaps?.reasoning,overrideCaps?.thinking,overrideCaps?.supportsThinking,caps.reasoning, caps.thinking, caps.supportsThinking].find(x => typeof x === 'boolean');
    const reasoning = kind === 'chat' && (explicitReasoning === true || (explicitReasoning === undefined && efforts.length > 0));
    const dialsEffort = reasoning && efforts.length > 0;
    const effortMap: Partial<Record<Effort, string>> = {};
    if (dialsEffort) for (const effort of efforts) effortMap[effort] = effort;
    const modalities = Array.isArray(row.input_modalities) ? row.input_modalities : undefined;
    const input: ('text'|'image')[] = specialty ? ['text'] : modalities ? ['text','image'].filter(x => modalities.includes(x)) as ('text'|'image')[] : caps.vision === true ? ['text','image'] : ['text'];
    if (!specialty && !applied?.input_modalities && overrideCaps?.vision!==undefined) {
      if (overrideCaps.vision && !input.includes('image'))input.push('image');
      if (!overrideCaps.vision && input.includes('image'))input.splice(input.indexOf('image'),1);
    }
    // An audio-only input model cannot be driven by these OMP runners.
    if (input.length === 0) { reject('unsupported-input', id); continue; }
    const pricing = record(row.pricing) ?? {};
    const rates = {
      input: price(pricing, 'input', 'prompt'), output: price(pricing, 'output', 'completion'),
      cacheRead: price(pricing, 'cached', 'input_cache_read'), cacheWrite: price(pricing, 'cache_creation', 'input_cache_write'),
    };
    const missingPriceFields = Object.entries(rates).filter(([,value]) => value === undefined).map(([key]) => key);
    const variable = row.owned_by === 'combo' || pricing.variable === true || pricing.type === 'variable' || variablePrice.some(pattern => pattern.test(id));
    const pricingStatus = applied?.pricingStatus==='unknown' ? 'unknown' : applied?.pricingStatus==='variable' ? 'variable' :
      variable && applied?.pricingStatus!=='estimated' ? 'variable' : rates.input===undefined || rates.output===undefined ? 'unknown' : 'estimated';
    const unpriced=pricingStatus!=='estimated';
    const defaultsUsed: string[] = [];
    // Token limits do not apply to speech, transcription or rerank rows: use placeholders without reporting fallbacks.
    const tracked = kind === 'chat' || kind === 'embedding' || kind === 'image' ? kind : undefined;
    let contextWindow = positiveInt(row.context_length);
    if (contextWindow === undefined) {
      contextWindow = 8192;
      if (tracked) { defaultsUsed.push('context_length=8192'); diagnostics.fallbacks[tracked].contextWindow++; }
    }
    let outputLimit = positiveInt(row.max_output_tokens);
    if (outputLimit === undefined) {
      outputLimit = 2048;
      if (tracked) { defaultsUsed.push('max_output_tokens=2048'); diagnostics.fallbacks[tracked].maxTokens++; }
    }
    const maxTokens = Math.min(outputLimit, contextWindow);
    // Read the budget from the reviewed override, never from an unreviewed gateway field of the same name.
    const imageCountBudget = kind === 'chat' && input.includes('image') ? applied?.image_count_budget ?? config.imageCountBudget : undefined;
    const cleanedName = typeof row.name === 'string' ? row.name.replace(/[\x00-\x1f\x7f-\x9f]/g,'').slice(0,240) : '';
    const rawName = cleanedName.trim() ? cleanedName : id;
    const name = pricingStatus === 'estimated' ? rawName : `${rawName} [price ${pricingStatus}]`;
    const api=kind==='chat'?chatApi(id,row,applied,config,nativeChat):API_BY_KIND[kind];
    models.push({
      id, name, api, kind,
      reasoning,
      ...(kind === 'chat' && tools !== null ? {supportsTools:tools} : {}),
      ...(dialsEffort ? {thinking: {mode:api==='anthropic-messages'?claudeThinkingMode(id):'effort' as const, efforts}} : {}),
      input, contextWindow, maxTokens,
      ...(imageCountBudget !== undefined ? {imageCountBudget} : {}),
      // OMP requires numeric costs. Zero for unknown fields is a schema placeholder,
      // NEVER an assertion that the route is free. Variable routes are all placeholders.
      cost: { input: unpriced ? 0 : rates.input ?? 0, output: unpriced ? 0 : rates.output ?? 0,
        cacheRead: unpriced ? 0 : rates.cacheRead ?? 0, cacheWrite: unpriced ? 0 : rates.cacheWrite ?? 0 },
      ...(kind === 'chat' && api!=='anthropic-messages' ? {compat: {supportsReasoningEffort: dialsEffort,
        ...(dialsEffort ? {omitReasoningEffort: false, reasoningEffortMap: effortMap,
          ...(acceptsNone ? {reasoningDisableMode: 'none-effort' as const} : {})} : {}),
        trustExplicitThinkingOnly:true,...(api==='openai-responses'?{statefulResponses:false}:{thinkingFormat:'openai' as const,supportsUsageInStreaming:true})}} : {}),
      ...(api==='openai-responses'?{preferWebsockets:false}:{}),
    });
    metadata.set(id, {raw:structuredClone(original!),...(applied?{appliedOverrides:applied}:{}),tools,pricingStatus,missingPriceFields,defaultsUsed});
  }
  return {models, metadata, skipped, rejections, diagnostics};
}
export async function fetchCatalog(config: Config, key?: string, fetchImpl: typeof fetch = fetch): Promise<{data: unknown[]}> {
  let payload:unknown;
  try {
    ({payload}=await getGatewayJson(config,'models',key,fetchImpl));
  } catch(error) {
    if(error instanceof GatewayError)throw new GatewayError(error.message.replace(/^OmniRoute /,'OmniRoute models '),error.code,error.status);
    throw error;
  }
  const envelope=record(payload);
  if (!envelope || !Array.isArray(envelope.data)) throw new GatewayError('OmniRoute models response must contain a data array','invalid-shape');
  return envelope as {data:unknown[]};
}
