// The router's public model actions reserve their first word. Provider-shaped
// gateway IDs also need an explicit literal marker: the same text can be an
// OMP selector for a different row.
export const modelQueryPath='model query' as const;
const reservedModelArguments={ [modelQueryPath.slice('model '.length)]:true };
const providerSelector=/^omniroute(?:-speech)?\//;

export function modelArgument(id:string,isReserved?:(first:string)=>boolean):string {
  if(id.startsWith('-') || providerSelector.test(id))return `-- ${id}`;
  const separator=id.search(/[ \t]/),first=separator<0?id:id.slice(0,separator);
  return (isReserved?isReserved(first):Object.hasOwn(reservedModelArguments,first))?`-- ${id}`:id;
}
