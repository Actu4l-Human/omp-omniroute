import {UiNode,nativeRendering,nativeSupports,type JSX} from '@oh-my-pi/pi-tui';

// Keep the extension loadable as plain .ts, with the same typed props as pi-tui JSX.
export function node<K extends keyof JSX.IntrinsicElements>(kind:K,props:JSX.IntrinsicElements[K] & Record<string,unknown>) {
  return new UiNode(kind,props);
}
export function text(t:string,s='muted',grow=0) {
  return node('text',{spans:[{t,s}],truncate:'end',title:t,grow});
}
export function button(id:string,label:string,disabled=false) {
  const title=id==='up'?'Previous row':id==='down'?'Next row':label;
  const attrs={key:id,role:'omp.btn',title,aria:title,actions:disabled?undefined:{click:id}};
  if(nativeRendering() && !nativeSupports('button'))return node('row',{...attrs,tone:disabled?'muted':undefined,children:label});
  return node('button',{...attrs,text:label,disabled});
}
export function tabs(items:readonly string[],active:string,select:(id:string)=>void) {
  return node('tabs',{key:'tabs',variant:'segmented',active,onActivate:select,onSelect:select,
    items:items.map(id=>({id,label:id[0].toUpperCase()+id.slice(1)}))});
}
