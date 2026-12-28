export type ActionEffect='Local'|'Read'|'May bill'|'Review'|'Session'|'Native';

// Presentation only. Review at the actual action boundary is independent of these labels.
const effects:Readonly<Record<string,ActionEffect>>={
  'usage spend':'Read','usage sessions':'Read','usage pools':'Review','usage reconcile':'Read','route':'Read',
  'route combos':'Read','route lease':'Review','route reset':'Review','model query':'Read','status refresh':'Read','status changes':'Local',
  'setup controls':'Review','setup icon':'Review','setup widget':'Session','context local':'Local','context count':'Local',
  'context compact':'Review','route roles':'Local','route subagents':'Local','usage guard':'Local',
  'requests':'Local','requests latest':'Local','requests cache':'Local','requests timeline':'Local',
  'requests performance':'Local','requests receipts':'Local','requests recovery':'Local',
  'memory check':'Local','memory setup':'Review','memory index':'Review','memory search':'Review','memory reindex':'Review','memory forget':'Local',
  'media edit':'Review','media video':'Review','media voices':'Review','media ocr':'Review','media upscale':'Review',
  'media music':'Review','media sound':'Review','media translate':'Review',
  'online search':'Review','online fetch':'Review','online map':'Review','online classify':'Review',
  'online segment':'Review','online moderate':'Review','jobs monitors':'Local','jobs':'Review','jobs batches':'Review',
  'setup':'Local','setup profile':'Local','status':'Local',
};

export function actionEffect(path:string,liveQuota:boolean,args?:string):ActionEffect|undefined {
  if(path==='usage')return args==='live'?'May bill':args==='alias'?'Review':liveQuota?'May bill':'Read';
  if(path==='doctor')return liveQuota?'May bill':'Read';
  if(path==='model')return args?.startsWith('--health ')?'Read':'Review'; // browser offers selection and policy changes
  if((path==='memory search' && args==='local') || (path==='jobs' && args==='recoveries') || (path==='online search' && args===''))return 'Local';
  if(path==='jobs monitors' && args==='stop')return 'Session';
  if(path==='context count' && (args==='gateway' || args==='messages'))return 'Review';
  return Object.hasOwn(effects,path)?effects[path]:undefined;
}

export const effectDescription:Readonly<Record<ActionEffect,string>>={
  Local:'Local · no inference',Read:'Gateway read · no inference','May bill':'Live check · may incur a charge',
  Review:'Review required for paid or data-changing actions',Session:'Change local session state only',Native:'Native OMP instructions',
};
