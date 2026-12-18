import {nonnegative} from './cost.ts';

export function headerUsd(value:unknown):number|undefined {
  if(typeof value!=='string'||value.length>64||!/^\d+(?:\.\d+)?$/.test(value))return undefined;
  const usd=Number(value);
  // A positive decimal that underflowed is not an explicit zero-cost cache hit.
  return usd===0&&/[1-9]/.test(value)?undefined:nonnegative(usd);
}

/** Only for images and music/generations. Null withholds pricing; undefined keeps legacy body accounting. */
export function mediaBill(headers:Headers):number|null|undefined {
  const status=headers.get('x-omniroute-cost-status');
  if(status==='unknown')return null;
  if(status==='known')return headerUsd(headers.get('x-omniroute-response-cost'));
}
