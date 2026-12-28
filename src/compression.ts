export const compressionEngines=[
  'session-dedup','ccr','lite','rtk','codex-responses','headroom','relevance','caveman',
  'aggressive','llmlingua','lean-ctx','ultra','omniglyph',
] as const;
export const compressionRequests=['default','off','safe','allow-lossy'] as const;
type CompressionEngine=typeof compressionEngines[number];
export type CompressionRequest=typeof compressionRequests[number]|`engine:${CompressionEngine}`;
export type CompressionSetting='inherit'|CompressionRequest;

export function parseCompressionSetting(value:string):CompressionSetting|undefined {
  const setting=value.trim(),isEngine=/^engine:/i.test(setting);
  const token=isEngine?setting.slice('engine:'.length).trim():setting;
  if(/[^\x20-\x7e]/.test(token))return;
  const lower=token.toLowerCase();
  if(isEngine){
    const engine=compressionEngines.find(candidate=>candidate===lower);
    if(engine!==undefined)return `engine:${engine}`;
  }else{
    if(lower==='inherit')return lower;
    return compressionRequests.find(candidate=>candidate===lower);
  }
}
