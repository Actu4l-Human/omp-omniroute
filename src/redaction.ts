import {createHmac} from 'node:crypto';
import {stripVTControlCharacters} from 'node:util';

export function credentialDigest(key:string,baseUrl:string,value:string){
  return createHmac('sha256',key).update(JSON.stringify([baseUrl,value])).digest('hex');
}

type Secrets=readonly (string|undefined)[];

// Match the representation used by terminal labels. Removing formatting
// controls must never turn a previously unmatched echo into a visible secret.
export const unsafeDisplayText=/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u;
const hiddenCharacters=new RegExp(unsafeDisplayText,'gu');
export const stripDisplayControls=(value:string)=>value.replace(hiddenCharacters,'');

/** Strip ANSI/OSC sequences and C0/C1/bidi controls but keep \n and \t. For multi-line display only. */
export const stripTerminalText=(value:string)=>stripVTControlCharacters(value).replace(/\r\n/g,'\n')
  .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069\u2028\u2029]/g,'');

export const nonTextControls=/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g;
export const credentialText=/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|\bauthorization\s*:\s*(?:bearer|basic)\s+\S+|\bbearer\s+(?:(?=[a-z0-9._~+/-]*[\d._~+/-])[a-z0-9._~+/-]{8,}|[a-z0-9._~+/-]{16,})=*|\b(?:sk-[a-z0-9_-]{8,}|oma_live_[a-z0-9_-]{8,}|olx_[a-z0-9_-]{8,}|gh[pousr]_[a-z0-9_]{8,}|github_pat_[a-z0-9_]{8,}|xox[abprs]-[a-z0-9-]{8,}|aiza[a-z0-9_-]{20,})(?![a-z0-9_])|\b(?:akia|asia)[a-z0-9]{16}(?![a-z0-9_-])|\beyJ[a-z0-9_-]{8,}\.(?:eyJ[a-z0-9_-]{8,}(?:\.[a-z0-9_-]*)?|[a-z0-9_-]{8,}\.[a-z0-9_-]{8,})|\b(?:api[_ -]?key|access[_ -]?token|refresh[_ -]?token|auth[_ -]?token|session[_ -]?token|acl[_ -]?token["']?|client[_ -]?secret|secret|password|passwd)\s*[:=]\s*["']?[^\s"'&;#]+/i;

/** Detect recognized credential patterns (and optional caller-known secrets) across up to 2 `%XX` URL-decode passes. */
export function containsCredentialText(value:string,hasSecret?:(candidate:string)=>boolean):boolean {
  let clean=value.replace(nonTextControls,'');
  for(let depth=0;depth<=2;depth++){
    if(hasSecret?.(clean)||credentialText.test(clean))return true;
    if(depth===2||!clean.includes('%'))break;
    // Decode escape runs independently so an unrelated literal `%` does not mask an echo.
    const decoded=clean.replace(/(?:%[\da-f]{2})+/gi,escapes=>{
      try{return decodeURIComponent(escapes);}catch{return escapes;}
    });
    if(decoded===clean)break;
    clean=decoded.replace(nonTextControls,'');
  }
  return false;
}

/** Validate before trimming so even a trailing CR/LF cannot become a usable bearer. */
export function validCredential(key:string|undefined):string|undefined {
  // Opaque legacy bearer bytes can include C1. Reject ASCII controls and
  // non-wire formatting, but remove C1 only from comparisons and display.
  if(!key || /[\x00-\x1f\x7f\p{Cf}\p{Cs}\u2028\u2029]/u.test(key))return;
  const value=key.trim();
  if(!value || value==='N/A' || value==='OMNIROUTE_API_KEY')return;
  return value;
}

// The gateway trims bearer padding. The remaining token also matches the raw
// echo without consuming adjacent whitespace in labels or cached metadata.
function credentialToken(secret:string):string {
  const token=stripDisplayControls(secret);
  return token.trim()||token;
}

/** Compare the same control-free representation used by gateway labels, without changing routing values. */
export function containsCredential(value:string,secrets:Secrets):boolean {
  if(!secrets.length)return false;
  const text=stripDisplayControls(value);
  for(const secret of secrets){
    if(!secret)continue;
    const token=credentialToken(secret);
    if(token?text.includes(token):value.includes(secret))return true;
  }
  return false;
}

/** Redact before clipping. Preserve unrelated raw metadata, including its original whitespace. */
export function redactCredentials(value:string,secrets:Secrets):string {
  if(!containsCredential(value,secrets))return value;
  const tokens=secrets.map(secret=>secret && credentialToken(secret)).filter((token):token is string=>!!token)
    .sort((a,b)=>b.length-a.length);
  const mask=tokens.some(token=>'[redacted]'.includes(token))?'*':'[redacted]';
  let text=stripDisplayControls(value);
  for(const token of tokens)text=text.replaceAll(token,mask);
  return tokens.some(token=>text.includes(token))?'':text;
}

/** Scrub recognizable token prefixes, Authorization headers, and acl-token values even without caller secrets. */
export function redactKnownTokens(value:string):string {
  return value
    .replace(/Bearer\s+[^\s;,]+/gi,'Bearer [redacted]')
    .replace(/\bAuthorization\s*:\s*Basic\s+[^\s"';,&]+/gi,'Authorization: Basic [redacted]')
    .replace(/(["']?\bacl[_ -]?token["']?\s*[:=]\s*["']?)[^\s"';,&]+/gi,'$1[redacted]')
    .replace(/\b(?:sk-|oma_live_|olx_)[A-Za-z0-9_-]{8,}/g,'[redacted]');
}
