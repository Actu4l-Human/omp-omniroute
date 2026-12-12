import type {Config} from './catalog.ts';
import {asRecord,GatewayError,getGatewayJson} from './gateway.ts';
import {containsCredential,redactCredentials} from './redaction.ts';

const MAX_PAGES=50;
const MAX_ROWS=10_000;
const MAX_BYTES=20*1024*1024;
// Retain the strongest warning from any page without replacing first-page metadata.
const CATALOG_WARNINGS:[string,string[]][]=[
  ['x-omniroute-catalog',['build-timeout','stale','last-good']],
  ['x-omniroute-catalog-status',['partial','unavailable']],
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

/** Read one complete snapshot or throw, so a failed continuation never replaces the cached roster. */
export async function getCatalogPages(config:Config,key?:string,fetchImpl:typeof fetch=fetch,endpoint:'models'|'judges'='models',envKey?:string):Promise<{payload:{data:unknown[]};headers:Headers}> {
  const secrets=[key,envKey];
  const query=new URLSearchParams({limit:'500'});
  const seen=new Set<string>();
  let data:unknown[]|undefined;
  let headers:Headers|undefined;
  const deadline=new AbortController();
  const budget={deadline:deadline.signal,expiresAt:performance.now()+config.timeoutMs,remainingBytes:MAX_BYTES};
  const timer=setTimeout(()=>deadline.abort(),config.timeoutMs);
  try {
    for(let page=1;page<=MAX_PAGES;page++){
      const response=await getGatewayJson(config,endpoint,key,fetchImpl,undefined,'',query.toString(),budget);
      const root=asRecord(response.payload);
      if(root?.error || root?.allowed===false)throw new GatewayError('OmniRoute catalog request was refused or failed','invalid-shape');
      if(!root || !Array.isArray(root.data))throw new GatewayError('OmniRoute response must contain a data array','invalid-shape');
      const rows=root.data;
      const {has_more:more,last_id:cursor}=root;
      if(more!==undefined && typeof more!=='boolean')throw new GatewayError('OmniRoute response has an invalid has_more flag','invalid-shape');
      if((data?.length??0)+rows.length>MAX_ROWS)throw new GatewayError('OmniRoute response has too many rows','too-large');

      if(!headers)headers=response.headers;
      else for(const [name,warnings] of CATALOG_WARNINGS){
        const warning=response.headers.get(name)?.toLowerCase();
        if(warning && warnings.indexOf(warning)>warnings.indexOf(headers.get(name)?.toLowerCase()??'')){
          headers=new Headers(headers);
          headers.set(name,warning);
        }
      }
      // OmniRoute trims `after` and restarts at the first row for an unknown ID.
      if(more){
        if(typeof cursor!=='string' || !cursor || cursor.length>2048 || cursor!==cursor.trim() || /[\x00-\x1f\x7f-\x9f\ud800-\udfff]/u.test(cursor)
          || cursor!==asRecord(rows.at(-1))?.id || seen.has(cursor) || containsCredential(cursor,secrets))throw new GatewayError('OmniRoute response has an invalid or repeated cursor','invalid-shape');
        query.set('after',cursor);
      }
      const before=seen.size;
      for(const candidate of rows){
        const row=asRecord(candidate);
        if(typeof row?.id!=='string')continue;
        // Count unsafe IDs as malformed, never as routable or completable redacted IDs.
        if(containsCredential(row.id,secrets))delete row.id;
        else if((data || more) && row.id.trim())seen.add(row.id);
      }
      if((data || more) && seen.size===before)throw new GatewayError('OmniRoute response has a non-progressing page','invalid-shape');
      sanitizeMetadata(rows,secrets);
      if(performance.now()>=budget.expiresAt)throw new GatewayError('OmniRoute request failed (timeout)','timeout');
      if(data)data.push(...rows);
      else data=rows;
      if(!more)return {payload:{data},headers};
      if(data.length===MAX_ROWS || !budget.remainingBytes)break;
    }
    throw new GatewayError('OmniRoute response exceeds catalog limits','too-large');
  }finally{clearTimeout(timer);}
}
