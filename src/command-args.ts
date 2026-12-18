import {unsafeDisplayText} from './redaction.ts';

/** Whole quoted words only; no escaping, interpolation or shell expansion. */
export function commandWords(input:string):string[]|undefined{
  if(input.length>2048 || unsafeDisplayText.test(input))return;
  const args=input.trim(),lexer=/\s*(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\s"']+))(?=\s|$)/y;
  const parsed:string[]=[];
  for(let end=0;end<args.length;end=lexer.lastIndex){
    const match=lexer.exec(args);
    if(!match)return;
    parsed.push(match[1]??match[2]??match[3]);
  }
  return parsed;
}
