export const compressionEngines=[
  'session-dedup','ccr','lite','rtk','codex-responses','headroom','relevance','caveman',
  'aggressive','llmlingua','lean-ctx','ultra','omniglyph',
] as const;
type CompressionEngine=typeof compressionEngines[number];
export type CompressionRequest='off'|'default'|'safe'|'allow-lossy'|`engine:${CompressionEngine}`;
export type CompressionSetting='inherit'|CompressionRequest;

export function parseCompressionSetting(value:string):CompressionSetting|undefined {
  const setting=value.trim(),isEngine=/^engine:/i.test(setting);
  const token=isEngine?setting.slice('engine:'.length).trim():setting;
  if(/[^\x20-\x7e]/.test(token))return;
  const lower=token.toLowerCase();
  if(isEngine){
    const engine=compressionEngines.find(candidate=>candidate===lower);
    if(engine!==undefined)return `engine:${engine}`;
  }else if(lower==='inherit'||lower==='default'||lower==='off'||lower==='safe'||lower==='allow-lossy')return lower;
}
