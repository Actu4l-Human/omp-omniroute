import {createHash} from 'node:crypto';
import {realizesPriorityServiceTier,serviceTierFamily,type Model} from '@oh-my-pi/pi-ai/types';
import {signal,type JSXNode,type KeyEvent,type TextEdit} from '@oh-my-pi/pi-tui';
import {PROVIDER,type Catalog} from './catalog.ts';
import {button,node,text} from './dashboard-ui.ts';
import {asRecord} from './gateway.ts';
import type {LocalStore} from './local-store.ts';
import {modelFilters,modelProviders,reasoningEvidence,visionEvidence,type ModelChoice} from './model-inspector.ts';
import {redactText} from './telemetry.ts';

interface BrowserOptions {
  choices:ModelChoice[];
  rejections:Catalog['rejections'];
  size:()=>{columns:number;rows:number};
  signal:AbortSignal;
  current:(model?:Model)=>boolean;
  registered:()=>Model[];
  idle:()=>boolean;
  select:(model:Model)=>Promise<boolean>;
  health:(id:string,signal?:AbortSignal)=>Promise<unknown>;
  close:()=>void;
  store?:LocalStore;
}

const maxFavourites=1024;
const maxQuery=512;
const stale='Catalog or session changed. Close and reopen.';
const kinds={chat:'Chat',embedding:'Embedding',image:'Image',tts:'Speech',stt:'Transcription',rerank:'Rerank'};
const flags=['yes','no','unknown'];
const nonRepeatingKeys={enter:true,s:true,c:true,f:true,b:true,g:true,v:true,h:true,escape:true};
const healthStates=['ok','cooling','disabled','unavailable','unknown','blocked'];
const number=new Intl.NumberFormat('en-US');
type View='list'|'filters'|'detail'|'compare'|'confirm';
type Fact=readonly [label:string,value:string];

// Terminal text has no use for escape or bidi controls. Keep the routing ID unchanged.
function safe(value:string):string {
  return redactText(value.replace(/\p{Cf}/gu,'').replace(/(?:https?|file):\/\/\S+/gi,'[redacted]'));
}

function healthLabel(value:unknown,id:string):string {
  const data=asRecord(value);
  if(data?.id!==id || typeof data.state!=='string' || !healthStates.includes(data.state))return 'No observation available';
  const label=data.state==='ok'?'ok (no pause observed; not an availability guarantee)':data.state;
  const retry=data.retry_after;
  const timing=typeof retry==='number' && Number.isSafeInteger(retry) && retry>=0?` · retry after ${number.format(retry)}s`:'';
  return `Gateway reports ${label}${timing}`;
}

function exactModel(choice:ModelChoice,models:Model[],current:BrowserOptions['current']):Model|undefined {
  if(choice.speech || choice.details?.kind!=='chat' || !choice.model)return;
  // Never resolve a display string, role alias, or tier suffix through fuzzy matching.
  let found:Model|undefined;
  for(const model of models){
    if(model.provider!==PROVIDER || model.id!==choice.id)continue;
    if(found)return;
    found=model;
  }
  if(found && found.api===choice.model.api && (found.kind??'chat')==='chat' && current(found))return found;
}

function fastLabel(choice:ModelChoice,model:Model|undefined):string {
  if(choice.details?.kind!=='chat')return 'Not applicable';
  if(/^(?:claude\/)?(?:gh|github|ghe-copilot)\//.test(choice.id))return 'Unavailable · gateway adapter strips the tier';
  if(!model)return 'Unconfirmed · no current selectable mapping';
  if(!serviceTierFamily(model) || !realizesPriorityServiceTier('priority',model))return 'Unavailable on this OMP mapping';
  return /^(?:cx|codex)\//.test(choice.id)?'Eligible to request Priority · serving not confirmed':
    'OMP can request Priority · gateway support unconfirmed';
}

function facts(choice:ModelChoice,registered:Model|undefined,rejections:Catalog['rejections']):Fact[] {
  const {details,model,id,change}=choice;
  if(!details || !model)return [['Status','Rejected'],['Reason',rejections.get(id)?.join(', ')??'Not mapped']];
  const {cost,limits,tools,pricingStatus}=details;
  const rate=pricingStatus==='estimated'?`Estimated $${cost.input} in / $${cost.output} out per 1M tokens`:
    details.creditMetered?'Unknown token price · credit-metered':pricingStatus==='variable'?'Variable · depends on routed model':'Unknown';
  const vision=model.input.includes('image'),visionSource=visionEvidence(details);
  const rows:Fact[]=[['Pricing',rate],['Kind / API',`${kinds[details.kind]} · ${model.api}`],
    ['Context',!limits?'Not reported':`${number.format(limits.contextWindow)} tokens${limits.contextLength || limits.maxInputTokens?' (mapped from limits)':' (fallback; not reported)'}`]];
  if(limits)rows.push(['Output',`${number.format(limits.maxTokens)} max tokens${limits.maxOutputTokens?' (mapped from limits)':' (fallback; not reported)'}`]);
  if(details.kind==='chat'){
    const evidence=reasoningEvidence(id,details,model);
    rows.push(['Tools',tools===null?'Unknown':`${tools?'Yes':'No'} (${details.appliedOverrides?.capabilities?.tool_calling===undefined?'reported':'override'})`],
      ['Vision',`${vision?'Image input':'Text only'} (${visionSource==='override'?'override':visionSource==='reported'?'mapped from catalog':'vision not reported'})`],
      ['Reasoning',`${model.reasoning?'Mapped on':'Not mapped on'} · ${evidence.advertised===null?'not reported':evidence.advertised?'reported yes':'reported no'}`],
      ['Efforts',evidence.fixedEffort?`Fixed ${evidence.fixedEffort}`:evidence.alwaysReasons?'Always reasons':evidence.selectableEfforts.join(', ')||'No selectable efforts'],
      ['Fast',fastLabel(choice,registered)],
      ['Off',evidence.off==='none-effort'?'Can request none (serving unconfirmed)':evidence.off==='fixed-off'?'Fixed off':evidence.off==='unavailable'?'Not selectable':'Unconfirmed']);
    if(evidence.mode)rows.push(['Thinking control',evidence.mode]);
    if(evidence.advertisedEfforts?.length)rows.push(['Reported efforts',evidence.advertisedEfforts.join(', ')]);
    if(evidence.policy)rows.push(['Gateway policy',evidence.policy]);
    if(model.imageCountBudget!==undefined)rows.push(['Image budget',String(model.imageCountBudget)]);
  }
  if(pricingStatus==='estimated'){
    rows.push(['Cache estimate',`$${cost.cacheRead} read / $${cost.cacheWrite} write per 1M${details.missingPriceFields.length?' · missing rates inferred':''}`]);
    const tier=cost.longContext;
    if(tier)rows.push(['Long context',`From ${tier.inputThresholdInclusive?'≥':'>'}${number.format(tier.inputThreshold)} input tokens: $${tier.input} in / $${tier.output} out per 1M`]);
  }
  if(model.speechFormats?.length)rows.push(['Formats',model.speechFormats.join(', ')]);
  if(change)rows.push(['Catalog change',change==='added'?'Added':'Changed']);
  return rows;
}

function filterFields(choices:ModelChoice[]) {
  return [
    {key:'provider',label:'Provider',values:['',...modelProviders(choices)]},
    {key:'kind',label:'Kind',values:['',...Object.keys(kinds)]},
    {key:'tools',label:'Tools',values:['',...flags]},
    {key:'vision',label:'Vision',values:['',...flags]},
    {key:'reasoning',label:'Reasoning',values:['',...flags,'fixed','always','none','minimal','low','medium','high','xhigh','max']},
    {key:'context',label:'Context',values:['','unknown','32k','64k','128k','256k','1m']},
    {key:'price',label:'Pricing',values:['','known','unknown','variable']},
  ];
}

export function modelBrowser(options:BrowserOptions) {
  const revision=signal(0),{choices,size,current,signal:scope,store}=options;
  const fields=filterFields(choices),values=fields.map(()=>0),favourites=new Set<string>(),hashes:string[]=[];
  const pinned:number[]=[];
  let shown=choices.map((_choice,i)=>i),listIndex=0,factPage=0,fieldIndex=0,view:View='list';
  let query='',cursor=0,editing=false,onlyFavourites=false,notice='';
  let saving=false,loading=!!store,switching=false,confirm: {index:number;action:string}|undefined,confirmCount=0;
  let probe:AbortController|undefined,health='Not checked';
  const update=()=>revision.update(n=>n+1);
  const pageLimit=()=>Math.min(12,Math.max(1,size().rows-10));
  const choice=()=>choices[shown[listIndex]];

  function hash(index:number) {
    return hashes[index]??=createHash('sha256').update(choices[index].selector).digest('hex');
  }
  function screen(text:string) {
    notice=text;
    update();
  }
  function refresh(reset=true) {
    const active=fields.flatMap(({key,values:items},i)=>values[i]?[`${key}:${items[values[i]]}`]:[]);
    const filters=modelFilters(query,active);
    const last=shown[listIndex];
    shown=[];
    if(filters)for(let i=0;i<choices.length;i++)if((!onlyFavourites || favourites.size>0 && favourites.has(hash(i))) &&
      filters.every(matches=>matches(choices[i])))shown.push(i);
    listIndex=reset?0:Math.max(0,shown.indexOf(last));
    update();
  }
  function setQuery(value:string,at:number) {
    const clean=value.replace(/\p{Cf}/gu,'').replace(/[\x00-\x1f\x7f-\x9f]/g,' ')
      .replace(/(?:https?|file):\/\/\S+|\bBearer\s+[^\s;,]+|\bsk-[A-Za-z0-9_-]{8,}/gi,'[redacted]').slice(0,maxQuery);
    cursor=Math.max(0,Math.min(clean.length,at));
    if(query===clean){update();return;}
    query=clean;notice='';refresh();
  }
  function inputEdit(edit:TextEdit) {
    if(view!=='list' || !editing || !current() || edit.len!==query.length || !Number.isSafeInteger(edit.from) || !Number.isSafeInteger(edit.to) ||
      !Number.isSafeInteger(edit.cursor) || edit.from<0 || edit.to<edit.from || edit.to>query.length)return;
    setQuery(query.slice(0,edit.from)+edit.text.slice(0,maxQuery)+query.slice(edit.to),edit.cursor);
  }
  function stopProbe() {
    probe?.abort();probe=undefined;
    if(health==='Checking…')health='Not checked';
  }
  function changeView(next:View) {
    if(view==='detail' && next!=='confirm')stopProbe();
    view=next;editing=false;factPage=0;notice='';update();
  }
  function inspect(index:number) {
    if(index<0 || index>=shown.length)return;
    listIndex=index;health='Not checked';changeView('detail');
  }
  function cycleFilter(direction:number) {
    const {values:items}=fields[fieldIndex];
    values[fieldIndex]=(values[fieldIndex]+direction+items.length)%items.length;
    refresh();
  }
  async function loadFavourites(storage:LocalStore) {
    try {
      const data=await storage.read('favourites');
      if(!current())return;
      if(Array.isArray(data))for(const entry of data.slice(0,maxFavourites)){
        if(typeof entry==='string' && /^[a-f0-9]{64}$/.test(entry))favourites.add(entry);
      }
      refresh(false);
    }catch {if(current())screen('Could not read saved favourites.');}
    finally {loading=false;if(current())update();}
  }
  async function favourite(index:number) {
    if(loading || saving)return;
    const digest=hash(index),remove=favourites.has(digest);
    if(!remove && favourites.size>=maxFavourites){screen('Favourites are full. Remove one before adding another.');return;}
    if(store){
      saving=true;update();
      try{await store.write('favourites',remove?[...favourites].filter(value=>value!==digest):[...favourites,digest]);}
      catch{if(current())screen('Could not save favourites. No change made.');return;}
      finally{saving=false;if(current())update();}
      if(!current())return;
    }
    if(remove)favourites.delete(digest);else favourites.add(digest);
    if(onlyFavourites){
      if(remove && shown[listIndex]===index && (view==='detail'||view==='confirm')){
        stopProbe();confirm=undefined;changeView('list');
      }
      refresh(false);
    }
    screen(`${remove?'Favourite removed':'Favourite added'}${store?'':' for this browser only'}.`);
  }
  async function checkHealth() {
    const row=choice();
    if(!row?.model || probe)return;
    const request=new AbortController();
    probe=request;health='Checking…';update();
    const active=AbortSignal.any([scope,request.signal]);
    try {
      const response=await options.health(row.id,active);
      if(!active.aborted && current() && probe===request)health=healthLabel(response,row.id);
    }catch{if(!active.aborted && current() && probe===request)health='No observation available';}
    finally {if(probe===request){probe=undefined;if(current())update();}}
  }
  function switchModel() {
    const row=choice();
    if(!row || row.details?.kind!=='chat' || row.speech){screen('Only selectable chat models can be switched to.');return;}
    if(row.id.trim()!==row.id || safe(row.selector)!==row.selector || choices.some(other=>other!==row && safe(other.selector)===row.selector)){
      screen('The selector cannot be displayed unambiguously. No switch made.');return;
    }
    if(!options.idle()){screen('Switch models only while the session is idle.');return;}
    if(!exactModel(row,options.registered(),current)){screen('This model is not selectable in the current OmniRoute catalog.');return;}
    stopProbe();changeView('confirm');
    confirm={index:shown[listIndex],action:`confirm-${++confirmCount}`};
  }
  async function confirmSwitch() {
    if(view!=='confirm' || !confirm || switching)return;
    const {index}=confirm;
    confirm=undefined;changeView('detail');
    if(!current()){screen(stale);return;}
    // The authenticated list may have changed independently of this dialog's snapshot.
    const row=choices[index];
    const model=exactModel(row,options.registered(),current);
    if(!model){screen('This model is not selectable in the current OmniRoute catalog.');return;}
    if(!options.idle()){screen('Switch models only while the session is idle.');return;}
    if(!current(model)){screen(stale);return;}
    switching=true;screen('Waiting for OMP to switch models…');
    try {
      const accepted=await options.select(model);
      if(current())screen(accepted?`Switched to ${safe(row.selector)}.`:'OMP did not switch models. Check provider authentication or model availability.');
    }catch{if(current())screen('OMP could not switch models. Check provider authentication or model availability.');}
    finally{switching=false;if(current())update();}
  }
  function back() {
    if(editing){editing=false;update();}
    else if(view==='confirm'){confirm=undefined;changeView('detail');}
    else if(view!=='list')changeView('list');
    else options.close();
  }
  function action(id:string,ref=''):boolean {
    if(scope.aborted)return false;
    if(id==='close' || id==='escape' && !current()){stopProbe();options.close();return true;}
    if(id==='escape'){back();return true;}
    if(id==='tab' || id==='shift+tab'){
      if(view==='list' && current()){editing=!editing;cursor=query.length;update();}
      return true;
    }
    if(!current()){if(view==='confirm'){confirm=undefined;changeView('detail');}screen(stale);return true;}
    if(view==='confirm')return true;
    if(switching)return true;
    if(view==='filters'){
      switch(id){
        case 'filters':case 'g':case 'enter':changeView('list');break;
        case 'next-filter':case 'down':fieldIndex=(fieldIndex+1)%fields.length;update();break;
        case 'prev-filter':case 'up':fieldIndex=(fieldIndex+fields.length-1)%fields.length;update();break;
        case 'previous-value':case 'left':cycleFilter(-1);break;
        case 'next-value':case 'right':case 'space':cycleFilter(1);break;
        case 'clear':values.fill(0);refresh();break;
        default:return false;
      }
      return true;
    }
    const index=shown[listIndex];
    if(view==='detail' || view==='compare'){
      switch(id){
        case 'up':case 'pageUp':factPage=Math.max(0,factPage-1);update();break;
        case 'down':case 'pageDown':factPage++;update();break;
        case 'home':factPage=0;update();break;
        case 'enter':back();break;
        case 'f':case 'favourite':if(view==='detail' && choice()?.model)void favourite(index);break;
        case 'h':case 'health':if(view==='detail')void checkHealth();break;
        case 's':case 'switch':if(view==='detail')switchModel();break;
        default:return false;
      }
      return true;
    }
    switch(id){
      case '/':case 'search':editing=true;cursor=query.length;update();break;
      case 'g':case 'filters':fieldIndex=0;changeView('filters');break;
      case 'up':case 'down':case 'pageUp':case 'pageDown':case 'home':case 'end':{
        const delta=id==='up'?-1:id==='down'?1:id==='pageUp'?-pageLimit():id==='pageDown'?pageLimit():id==='home'?-Infinity:Infinity;
        listIndex=Math.max(0,Math.min(shown.length-1,listIndex+delta));editing=false;notice='';update();break;
      }
      case 'row':{
        const at=shown.indexOf(Number(ref));
        if(/^\d+$/.test(ref) && at>=0 && Math.floor(at/pageLimit())===Math.floor(listIndex/pageLimit()))inspect(at);
        break;
      }
      case 'enter':inspect(listIndex);break;
      case 'f':case 'favourite':if(choice()?.model)void favourite(index);break;
      case 'b':case 'favourites':onlyFavourites=!onlyFavourites;notice='';editing=false;refresh();break;
      case 'c':case 'pin':{
        if(!choice()?.model)break;
        const pin=pinned.indexOf(index);
        if(pin>=0)pinned.splice(pin,1);
        else if(pinned.length===2){screen('Two models are already pinned. Unpin one before adding another.');break;}
        else pinned.push(index);
        screen(`${pinned.length}/2 models pinned for comparison.`);break;
      }
      case 'v':case 'compare':
        if(pinned.length!==2)screen('Pin two models with C before comparing.');else changeView('compare');
        break;
      default:return false;
    }
    return true;
  }
  function key(event:KeyEvent) {
    if(event.kind==='release' || event.afterPaste || (event.kind==='repeat' && !editing && Object.hasOwn(nonRepeatingKeys,event.id)))return true;
    if(view==='confirm' && event.id==='enter'){void confirmSwitch();return true;}
    if(editing && view==='list' && current()){
      const before=query.charCodeAt(cursor-1),after=query.codePointAt(cursor);
      const left=cursor===0?0:before>=0xdc00 && before<=0xdfff && cursor>1?2:1;
      const right=after===undefined?0:after>0xffff?2:1;
      switch(event.id){
        case 'ctrl+u':setQuery('',0);return true;
        case 'backspace':setQuery(query.slice(0,cursor-left)+query.slice(cursor),cursor-left);return true;
        case 'delete':setQuery(query.slice(0,cursor)+query.slice(cursor+right),cursor);return true;
        case 'left':case 'right':case 'home':case 'end':
          setQuery(query,event.id==='left'?cursor-left:event.id==='right'?cursor+right:event.id==='home'?0:query.length);return true;
        case 'enter':editing=false;update();return true;
        default:if(event.text){setQuery(query.slice(0,cursor)+event.text+query.slice(cursor),cursor+event.text.length);return true;}
      }
    }
    return action(event.id);
  }
  function details(indices:number[],limit:number,narrow:boolean):JSXNode {
    const models=options.registered();
    const columns=indices.map(index=>{
      const row=choices[index];
      return facts(row,exactModel(row,models,current),options.rejections);
    });
    const labels=[...new Set(columns.flatMap(items=>items.map(([label])=>label)))];
    const comparable=columns.length>1;
    const page=narrow?Math.max(1,Math.floor(limit/(comparable?5:2))):limit;
    const pages=Math.ceil(labels.length/page);
    // A resize can change the page count. Clamp state before the next navigation.
    factPage=Math.min(factPage,pages-1);
    const start=factPage*page;
    const lines=labels.slice(start,start+page).flatMap(label=>{
      const values=columns.map(items=>items.find(([name])=>name===label)?.[1]??'—');
      if(!comparable){
        const line=`${label}: ${values[0]}`;
        return [narrow?node('text',{key:label,title:line,spans:[{t:line,s:'muted'}],wrap:'word',lines:2}):text(line)];
      }
      if(narrow)return [text(label,'strong'),...values.map((value,i)=>node('text',{
        key:`${label}-${i}`,title:value,spans:[{t:`${i?'B':'A'} · ${value}`,s:'muted'}],wrap:'word',lines:2}))];
      return [node('row',{key:label,gap:'sm',children:[node('col',{basis:15,children:text(label,'strong')}),
        ...values.map((value,i)=>node('col',{key:String(i),grow:1,basis:0,children:text(value)}))]})];
    });
    return [comparable && text('Comparison · pinned models','strong'),
      ...indices.map((index,i)=>{
        const selector=`${comparable?i?'B  ':'A  ':''}${safe(choices[index].selector)}`;
        return narrow?node('text',{key:`selector-${i}`,spans:[{t:selector,s:'strong'}],title:selector,wrap:'char',lines:2}):text(selector,'strong');
      }),
      !comparable && text(safe(choices[indices[0]].model?.name??'')),...lines,
      pages>1 && text(`Facts ${factPage+1}/${pages} · ↑↓ More`),
      view==='detail' && !!choice()?.model && text(`Health: ${health}`)];
  }
  function filterView():JSXNode {
    return [text('Filters · combined with search','strong'),...fields.map(({key,label,values:items},i)=>{
      const value=items[values[i]];
      const name=!value?'Any':key==='context' && value!=='unknown'?`At least ${value}`:value==='known'?'Known estimate':safe(value);
      return text(`${i===fieldIndex?'›':' '} ${label}: ${name}`,i===fieldIndex?'accent strong':'muted');
    }),text('↑↓ Field · ←→ Value · Enter Done'),
    node('row',{gap:'xs',children:[button('prev-filter','↑ Field'),button('next-filter','↓ Field'),button('clear','Reset')]}),
    node('row',{gap:'xs',children:[button('previous-value','← Value'),button('next-value','→ Value'),button('filters','Done')]})];
  }
  function listView(limit:number,narrow:boolean):JSXNode {
    const start=Math.floor(listIndex/limit)*limit,total=shown.length;
    const active=values.filter(Boolean).length;
    return [editing?node('input',{key:'query',text:query,cursor,prompt:'Search: ',placeholder:'Name, ID or filter terms',sendable:false,
      // Search keys are handled by the overlay so closing the input never orphans focus.
      aria:'Search models',onFocus:()=>{},onEdit:inputEdit}):
      node('row',{gap:'sm',children:[button('search','/ Search'),text(query?safe(query):'Name, ID or filter terms','muted',1)]}),
      node('row',{gap:'sm',children:[text(`${onlyFavourites?'Favourites':active?`Models · ${active} filters`:'Models'}`,'strong',1),
        text(total?`${start+1}–${Math.min(total,start+limit)} of ${total}`:'0 results')]}),
      !total && text(!choices.length?'No models yet. Use /omniroute-refresh.':onlyFavourites?'No favourites match. B shows all models.':'No matches. Change the search or filters.'),
      total>0 && node('list',{key:'results',aria:'Model results',selected:String(shown[listIndex]),
        onSelect:id=>action('row',id),onActivate:id=>action('row',id),children:shown.slice(start,start+limit).map(at=>{
          const row=choices[at],selector=safe(row.selector);
          const star=favourites.size>0 && favourites.has(hash(at)),pin=pinned.indexOf(at);
          const label=`${star?'★ ':''}${pin>=0?`${pin?'B':'A'} `:''}${safe(row.model?.name??row.selector)}`;
          return node('item',{key:String(at),role:'omp.model.choice',aria:`Inspect ${selector}`,title:selector,label,
            detail:!narrow && row.model?selector:undefined,value:row.details?kinds[row.details.kind]:'Rejected'});
        })}),
      text(narrow?'↑↓ Move · PgUp/Dn · Enter inspect':'↑↓ Move · PgUp/Dn Page · Enter Inspect · Tab Search'),
      node('row',{gap:'xs',children:[button('filters','G Filters'),button('favourite','F Star',!choice()?.model || saving || loading),
        button('favourites',onlyFavourites?'B Show all':'B Favourites')]}),
      node('row',{gap:'xs',children:[button('pin',`C Pin ${pinned.length}/2`,!choice()?.model),button('compare','V Compare',pinned.length!==2),
        !narrow && button('pageUp','‹ Page',start===0),!narrow && button('pageDown','Page ›',start+limit>=total),button('close','Esc Close')]})];
  }
  function render():JSXNode {
    revision();
    const {columns,rows}=size(),narrow=columns<72;
    const factLimit=Math.min(12,Math.max(2,rows-12));
    if(!current())return [node('text',{spans:[{t:stale,s:'warning'}],wrap:'word',lines:2}),button('close','Close')];
    let body:JSXNode;
    if(view==='filters')body=filterView();
    else if(view==='compare')body=details(pinned,factLimit,narrow);
    else if(view==='confirm' && confirm)body=[text('Switch the current OMP model?','strong'),
      node('text',{spans:[{t:choices[confirm.index].selector,s:'accent'}],wrap:'char'}),
      text('Enter: switch active chat model · Esc: cancel'),button(confirm.action,'Confirm model switch')];
    else if(view==='detail' && choice())body=[details([shown[listIndex]],factLimit,narrow),
      node('row',{gap:'xs',children:[button('health','H Health',!choice()?.model || !!probe),button('favourite','F Star',!choice()?.model || saving || loading),
        button('switch',narrow?'S Switch':'S Switch model',choice()?.details?.kind!=='chat' || switching)]})];
    else body=listView(pageLimit(),narrow);
    return [body,notice && node('text',{spans:[{t:notice,s:switching?'muted':'accent'}],wrap:'word',lines:2}),
      (view==='compare' || view==='detail') && node('row',{gap:'xs',children:[button('up','↑ Facts'),button('down','↓ Facts'),button('escape','Esc Back')]}),
      (view==='confirm'||view==='filters') && button('escape',view==='confirm'?'Cancel':'Esc Back')];
  }
  if(store)void loadFavourites(store);
  return node('overlay',{key:'omniroute-model-browser',role:'omp.overlay.models',head:'OmniRoute · Model browser',anchor:'center',size:'lg',modal:true,
    term:{width:'full'},
    onKey:key,onPaste:paste=>{if(!editing || view!=='list' || !current())return false;
      setQuery(query.slice(0,cursor)+paste.text.slice(0,maxQuery)+query.slice(cursor),cursor+paste.text.length);return true;},
    onAction:(act,event)=>{
      if(view==='confirm' && confirm && act===confirm.action && event.key.split('/').at(-1)===act)void confirmSwitch();
      else if(act!=='row')action(act);
    },children:render});
}
