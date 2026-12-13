type Secrets=readonly (string|undefined)[];

/** Validate before trimming so even a trailing CR/LF cannot become a usable bearer. */
export function validCredential(key:string|undefined):string|undefined {
  if(!key || /[\x00-\x1f\x7f]/.test(key))return;
  const value=key.trim();
  if(!value || value==='N/A' || value==='OMNIROUTE_API_KEY')return;
  return value;
}

const normalize=(value:string)=>value.replace(/[\x00-\x1f\x7f-\x9f]/g,'');
// The gateway trims bearer padding. The remaining token also matches the raw
// echo without consuming adjacent whitespace in labels or cached metadata.
function credentialToken(secret:string):string {
  const token=normalize(secret);
  return token.trim()||token;
}

/** Compare the same control-free representation used by gateway labels, without changing routing values. */
export function containsCredential(value:string,secrets:Secrets):boolean {
  const text=normalize(value);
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
  let text=normalize(value);
  for(const token of tokens)text=text.replaceAll(token,mask);
  return tokens.some(token=>text.includes(token))?'':text;
}
