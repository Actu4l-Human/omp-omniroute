import {createHmac} from 'node:crypto';

export function credentialDigest(key:string,baseUrl:string,value:string){
  return createHmac('sha256',key).update(JSON.stringify([baseUrl,value])).digest('hex');
}

type Secrets=readonly (string|undefined)[];

// Match the representation used by terminal labels. Removing formatting
// controls must never turn a previously unmatched echo into a visible secret.
export const unsafeDisplayText=/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u;
const hiddenCharacters=new RegExp(unsafeDisplayText,'gu');
export const stripDisplayControls=(value:string)=>value.replace(hiddenCharacters,'');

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
