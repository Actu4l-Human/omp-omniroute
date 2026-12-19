import type {Config} from './catalog.ts';
import {catalogKind,isModelId} from './catalog-row.ts';
import {asRecord,GatewayError,getGatewayJson} from './gateway.ts';
import {containsCredential,redactCredentials} from './redaction.ts';

const MAX_PAGES=50;
const MAX_ROWS=10_000;
const MAX_BYTES=20*1024*1024;
// Retain the strongest warning from any page without replacing first-page metadata.
const CATALOG_WARNINGS:[string,string[]][]=[
  ['x-omniroute-catalog',['build-timeout','last-good','stale']],
  ['x-omniroute-catalog-status',['unavailable','partial']],
];

// Gateway JSON is freshly parsed and depth-bounded. Drop unsafe property names rather
// than renaming untrusted keys onto existing fields or prototype setters.
function sanitizeMetadata(value:unknown,secrets:readonly (string|undefined)[]):unknown {
  if(typeof value==='string')return redactCredentials(value,secrets);
  if(Array.isArray(value)){
    for(let i=0;i<value.length;i++)value[i]=sanitizeMetadata(value[i],secrets);
  }else{
    const record=asRecord(value);
    if(record)for(const name of Object.keys(record)){
      if(containsCredential(name,secrets))delete record[name];
      else record[name]=sanitizeMetadata(record[name],secrets);
    }
  }
  return value;
}

function audioSubtype(row:Record<string,unknown>){
  const kind=catalogKind(row);
  if(kind==='tts' || kind==='stt')return kind;
}

export function catalogAvailability(headers:Headers){
  const status=headers.get('x-omniroute-catalog-status')?.toLowerCase();
  const marker=headers.get('x-omniroute-catalog')?.toLowerCase();
  if(status==='partial' || status==='unavailable' || marker==='build-timeout')return 'incomplete';
  return marker==='last-good' || marker==='stale'?'cached':'unmarked';
}

interface PageOptions {
  usableRow?:(row:Record<string,unknown>)=>boolean;
  signal?:AbortSignal;
  beforeNextPage?:()=>void;
}

/** Read one complete snapshot or throw, so a failed continuation never replaces the cached roster. */
export async function getCatalogPages(config:Config,key?:string,fetchImpl:typeof fetch=fetch,endpoint:'models'|'judges'='models',
  envKey?:string,{usableRow,signal,beforeNextPage}:PageOptions={}):Promise<{payload:{data:unknown[]};headers:Headers}> {
  const secrets=[key,envKey];
  const query=new URLSearchParams({limit:'500'});
  const seenIds=new Map<string,{page:number;index:number;audio:string|undefined}>();
  let replay=0,totalRows=0;
  let data:unknown[]|undefined;
  let headers:Headers|undefined;
  const deadline=new AbortController();
  const budget={deadline:deadline.signal,expiresAt:performance.now()+config.timeoutMs,remainingBytes:MAX_BYTES};
  const timer=setTimeout(()=>deadline.abort(),config.timeoutMs);
  try {
    // The per-pass signal stops the continuation and cancels the in-flight reader;
    // the shared deadline and byte budget still bound this whole paged read.
    for(let page=1;page<=MAX_PAGES;page++){
      if(page>1)beforeNextPage?.();
      const response=await getGatewayJson(config,endpoint,key,fetchImpl,signal,'',query.toString(),budget);
      const root=asRecord(response.payload);
      if(root?.error || root?.allowed===false)throw new GatewayError('OmniRoute catalog request was refused or failed','invalid-shape');
      if(!root || !Array.isArray(root.data))throw new GatewayError('OmniRoute response must contain a data array','invalid-shape');
      const rows=root.data;
      const {has_more:more,last_id:cursor}=root;
      if(more!==undefined && typeof more!=='boolean')throw new GatewayError('OmniRoute response has an invalid has_more flag','invalid-shape');
      totalRows+=rows.length;
      if(totalRows>MAX_ROWS)throw new GatewayError('OmniRoute response has too many rows','too-large');

      headers??=response.headers;
      for(const [name,warnings] of CATALOG_WARNINGS){
        const raw=response.headers.get(name);
        if(!raw)continue;
        // Proxies can combine repeated headers into a comma-separated field.
        const parts=raw.toLowerCase().split(',').map(value=>value.trim());
        const warning=warnings.find(value=>parts.includes(value));
        const current=warnings.indexOf(headers.get(name)?.toLowerCase()??'');
        if(warning && (current<0 || warnings.indexOf(warning)<current)){
          headers=new Headers(headers);
          headers.set(name,warning);
        }
      }
      // OmniRoute trims `after` and restarts at the first row for an unknown ID.
      if(more){
        if(!isModelId(cursor) || cursor!==cursor.trim()
          || cursor!==asRecord(rows.at(-1))?.id || seenIds.has(cursor) || containsCredential(cursor,secrets))throw new GatewayError('OmniRoute response has an invalid or repeated cursor','invalid-shape');
        query.set('after',cursor);
      }
      // `after` resumes at the first matching ID. A page ending on the second audio
      // twin must replay exactly the intervening listings and that twin, in order.
      const start=replay;
      replay=0;
      if(data)for(let i=0;i<start;i++){
        const old=asRecord(data[data.length-start+i]),row=asRecord(rows[i]);
        if(!isModelId(old?.id) || row?.id!==old.id || row.type!==old.type || row.subtype!==old.subtype || audioSubtype(old)!==audioSubtype(row))
          throw new GatewayError('OmniRoute response has an inconsistent catalog replay','invalid-shape');
      }
      let usable=false;
      for(let i=start;i<rows.length;i++){
        const row=asRecord(rows[i]);
        if(typeof row?.id!=='string')continue;
        // Count unsafe IDs as malformed, never as routable or completable redacted IDs.
        if(containsCredential(row.id,secrets)){delete row.id;continue;}
        if(!isModelId(row.id))continue;
        const first=seenIds.get(row.id);
        if(first){
          const audio=first.audio && audioSubtype(row);
          const twin=audio && audio!==first.audio;
          if(first.page!==page && !twin)throw new GatewayError('OmniRoute response has overlapping catalog pages','invalid-shape');
          if(twin && more && i===rows.length-1)replay=i-first.index;
          first.audio=undefined;
        }else if(more)seenIds.set(row.id,{page,index:i,audio:endpoint==='models'?audioSubtype(row):undefined});
        if(!usableRow || usableRow(row))usable=true;
      }
      if((data || rows.length) && !usable)throw new GatewayError('OmniRoute response has no usable catalog rows','invalid-shape');
      sanitizeMetadata(rows,secrets);
      if(performance.now()>=budget.expiresAt)throw new GatewayError('OmniRoute request failed (timeout)','timeout');
      if(data)for(let i=start;i<rows.length;i++)data.push(rows[i]);
      else data=rows;
      if(!more)return {payload:{data},headers};
      if(totalRows===MAX_ROWS || !budget.remainingBytes)break;
    }
    throw new GatewayError('OmniRoute response exceeds catalog limits','too-large');
  }finally{clearTimeout(timer);}
}
