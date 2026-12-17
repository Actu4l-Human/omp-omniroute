import {node,text} from './dashboard-ui.ts';
import type {ToolDetails} from './native-tools.ts';

export function toolCard(label:string,details?:ToolDetails,expanded=false,summary?:string){
  const state=details?.state;
  const title=node('row',{gap:'sm',children:[text('omniroute','accent strong'),text(label,'strong',1),
    ...(state?[text(state,state==='Completed'?'success':state==='Not completed'?'warning':'muted')]:[])]});
  if(!details)return title;
  const duration=details.elapsedMs<1000?`${details.elapsedMs} ms`:`${(details.elapsedMs/1000).toFixed(1)} s`;
  const subtitle=[duration,details.cost,details.stage].filter(Boolean).join(' · ');
  const lines=summary?.split('\n').filter(Boolean).slice(0,expanded?20:1)??[];
  return node('col',{children:[title,text(subtitle,'muted'),...lines.map(line=>text(line,'fg'))]});
}
