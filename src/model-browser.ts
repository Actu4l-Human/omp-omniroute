import {createHash} from 'node:crypto';
import type {Model,ServiceTier,ServiceTierByFamily,ServiceTierFamily} from '@oh-my-pi/pi-ai';
import {signal,type JSXNode,type KeyEvent,type TextEdit} from '@oh-my-pi/pi-tui';
import {positiveInt,PROVIDER,type Catalog} from './catalog.ts';
import {button,node,text} from './dashboard-ui.ts';
import {MODEL_HEALTH_STATES} from './doctor.ts';
import {asRecord} from './gateway.ts';
import type {LocalStore} from './local-store.ts';
import {exactHostModel,hasVerifiedVideoRead,lastRoutedWindow,manualCompaction,modelAvailabilityLabel,modelDiagnostics,
  modelPolicyTarget,modelRoleEvidence,preservesWireId,structuredOutputCaution,tierObservation,videoInputEvidence,visionWireEvidence,
  type ModelAvailability,type ModelTierInspection} from './model-diagnostics.ts';
import type {RequestRecord} from './telemetry.ts';
import {browseContext,browseEffectiveInput,browseHostRows,capabilityClassLabels,capabilitySupport,mappedExtendedWindow,mappedStandardWindow,
  modelFilters,modelProviders,reasoningEvidence,type CapabilityVerdict,type ModelChoice} from './model-inspector.ts';
import {gatewayTierRoute,modelSwitchCapabilities,nativeTierToggle,sameModel,switchAdvancedOnBranch,tierPreference,tierRouteEvidence,
  type BrowserEffort,type BrowserTier,type ModelControlHost,type TierDelivery,type TierPreference} from './model-switch.ts';
import type {FitContextWindow} from './model-windows.ts';
import {redactKnownTokens} from './redaction.ts';
import {redactText} from './telemetry.ts';

interface BrowserOptions {
  choices:ModelChoice[];
  rejections:Catalog['rejections'];
  size:()=>{columns:number;rows:number};
  signal:AbortSignal;
  current:(model?:Model)=>boolean;
  registered:(includeSpecialty:boolean)=>Model[];
  availability:()=>ModelAvailability;
  coolingDown:(model:Model)=>boolean;
  fitContextWindow:FitContextWindow;
  occupancy:()=>number|null|undefined;
  requests?:()=>readonly RequestRecord[];
  idle:()=>boolean;
  select:(model:Model)=>Promise<boolean>;
  controls:ModelControlHost;
  latestInspection?:()=>ModelTierInspection|undefined;
  configure?:(id:string)=>void;
  health:(id:string,signal?:AbortSignal)=>Promise<unknown>;
  close:()=>void;
  store?:LocalStore;
}

const maxFavourites=1024;
const maxQuery=512;
const stale='Catalog or session changed. Close and reopen.';
const kinds={chat:'Chat',embedding:'Embedding',image:'Image',tts:'Speech',stt:'Transcription',rerank:'Rerank'};
const flags=['yes','no','unknown'];
const searchHint='Name, ID · e.g. structured:yes effective:256k';
const contextThresholds=['32k','64k','128k','256k','512k','1m'];
const nonRepeatingKeys={enter:true,s:true,c:true,f:true,b:true,g:true,v:true,h:true,p:true,e:true,t:true,escape:true};
const tierNames:Record<ServiceTier|BrowserTier,string>={auto:'Auto',default:'Default',flex:'Flex',scale:'Scale',
  priority:'Priority',ultrafast:'Ultrafast',clear:'Clear override'};
const familyNames:Record<ServiceTierFamily,string>={openai:'OpenAI',anthropic:'Anthropic',google:'Google',devin:'Devin'};
const deliveryNotes:Record<TierDelivery,string>={codex:'not wire evidence',unverified:'gateway support unverified',
  withheld:'withheld for GitHub Copilot','not-sent':'not sent on this mapping',overridden:'local request fields override the tier'};
const healthStates:readonly string[]=MODEL_HEALTH_STATES;
const number=new Intl.NumberFormat('en-US');
type View='list'|'filters'|'detail'|'compare'|'confirm';
type Fact=readonly [label:string,value:string];
interface SwitchReview {
  index:number;revision:number;model:Model;active:Model|undefined;leaf:string|null|undefined;
  efforts:BrowserEffort[];effort?:BrowserEffort;currentEffort?:BrowserEffort|'inherit';
  tiers:BrowserTier[];tier?:BrowserTier;currentTier?:ServiceTier;
  occupancy?:number;usableInput?:number;
}

// Terminal text has no use for escape or bidi controls. Keep the routing ID unchanged.
function safe(value:string):string {
  return redactText(value.replace(/[\p{Cf}\u2028\u2029]/gu,' ').replace(/(?:https?|file):\/\/\S+/gi,'[redacted]'));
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
  const {model}=choice;
  if(!model || choice.speech || choice.details?.kind!=='chat')return;
  return exactHostModel(models,model,false,row=>current(row) && preservesWireId(row));
}

function verdictText({class:kind,evidence}:CapabilityVerdict):string {
  return evidence?`${capabilityClassLabels[kind]} · ${evidence}`:capabilityClassLabels[kind];
}

/** Host toggle, gateway route evidence, session intent and the last observation stay separate facts. */
function tierFacts(choice:ModelChoice,model:Model|undefined,tiers:Readonly<ServiceTierByFamily>|undefined,
  inspection:ModelTierInspection|undefined):Fact[] {
  const toggle=nativeTierToggle(model,choice.details?.raw),route=tierRouteEvidence(choice);
  let host:string,verdict:string;
  if(toggle.state==='unconfirmed')host=verdict=toggle.reason==='wire-id'?'Unconfirmed · OMP can change the wire ID':
    toggle.reason==='host-policy'?'Unconfirmed · OMP tier policy unavailable':'Unconfirmed · no current selectable mapping';
  else if(toggle.state==='unsupported'){
    // OMP resolves Claude rows to the anthropic family but realizes Fast only for a first-party provider.
    const claude=toggle.family==='anthropic';
    host=claude?'Unsupported · Claude Fast is first-party Anthropic only':
      toggle.family?`Unsupported · OMP sends no ${familyNames[toggle.family]} tier here`:'Unsupported · no OMP tier family for this mapping';
    verdict=claude?'Unavailable · OMP does not send Claude Fast to this relay':'Unavailable on this OMP mapping';
  }else{
    host=`Host supported · ${familyNames[toggle.family]} family · `+[toggle.priority && '/fast Priority',toggle.flex && '/slow Flex'].filter(Boolean).join(', ');
    const offered=gatewayTierRoute(choice,model)?[toggle.priority && 'Priority',toggle.flex && 'Flex'].filter(Boolean).join(' and '):'';
    verdict=offered?`Eligible to request ${offered} · serving not confirmed`:'Not offered · gateway tier support is unverified';
  }
  const rows:Fact[]=[
    ['Fast / Flex',route==='copilot-withheld'?'Unavailable · extension withholds service_tier for GitHub Copilot':verdict],
    ['Native tier toggle',host],
    ['Gateway tier evidence',route==='copilot-withheld'?'Withheld · extension strips service_tier for GitHub Copilot':
      route==='codex'?'Codex route · forwarded; key/connection may override':
      toggle.state==='unsupported'?'Not applicable · OMP sends no tier on this mapping':'Unverified for this route'],
  ];
  const preference=tierPreference(choice,model,tiers);
  if(preference)rows.push(['Tier preference',preference.tier && preference.delivery?
    `${tierNames[preference.tier]} · ${familyNames[preference.family]} session intent; ${deliveryNotes[preference.delivery]}`:
    `No session override · ${familyNames[preference.family]} family`]);
  if(preference)rows.push(['Projected request tier',projectedTierLabel(preference)]);
  if(inspection?.requestedModel===choice.id)rows.push(['Last request tier',tierObservation(inspection)]);
  return rows;
}

function projectedTierLabel({projected,tier,delivery}:TierPreference):string {
  if(projected && tier && delivery)return `${tierNames[projected]}${projected!==tier?` · resolves from ${tierNames[tier]}`:''} · ${deliveryNotes[delivery]}`;
  return delivery==='withheld'?'None · withheld for GitHub Copilot':delivery==='overridden'?'Unverified · local tier override':
    tier?'None · omitted on this mapping':'None · no session override';
}

function facts(choice:ModelChoice,registered:Model|undefined,selected:Model|undefined,cooling:boolean,
  options:BrowserOptions,tiers:Readonly<ServiceTierByFamily>|undefined,inspection:ModelTierInspection|undefined):Fact[] {
  const {details,model,id,change}=choice;
  const availability=options.availability(),source=modelAvailabilityLabel[availability];
  if(!details || !model)return [['Status','Rejected'],['Reason',options.rejections.get(id)?.join(', ')??'Not mapped'],['Source',source]];
  const effective=selected??registered;
  const exact=effective && preservesWireId(effective)?effective:undefined;
  const {cost,limits,pricingStatus}=details;
  const standard=mappedStandardWindow(choice),extended=mappedExtendedWindow(choice);
  const rate=pricingStatus==='estimated'?`Estimated $${cost.input} in / $${cost.output} out per 1M tokens`:
    details.creditMetered?'Unknown token price · credit-metered':pricingStatus==='variable'?'Variable · depends on routed model':'Unknown';
  const rows:Fact[]=[['Pricing',rate],['Kind / API',`${kinds[details.kind]} · ${model.api}`],
    ['Standard context',standard?`${number.format(standard)} tokens · catalog mapping`:limits?`Not reported · ${number.format(limits.contextWindow)} token fallback`:'Not applicable']];
  if(limits)rows.push(['Output',`${number.format(limits.maxTokens)} max tokens${limits.maxOutputTokens?' (mapped from limits)':' (fallback; not reported)'}`]);
  if(details.kind==='chat'){
    const evidence=reasoningEvidence(id,details,model),caution=structuredOutputCaution(model,details);
    const support=capabilitySupport(model,details),video=videoInputEvidence(model,details);
    rows.push(['Tools',verdictText(support.tools)],['Structured output',verdictText(support.structuredOutput)]);
    if(caution)rows.push(['Structured output caution',caution]);
    rows.push(['Vision',verdictText(support.vision)]);
    if(support.audioInput)rows.push(['Audio input',verdictText(support.audioInput)]);
    if(support.videoRead)rows.push(['Video',verdictText(support.videoRead)]);
    if(video)rows.push(['Video input evidence',video]);
    const vision=visionWireEvidence(exact);
    rows.push(['Vision wire',vision]);
    rows.push(['Reasoning',verdictText(support.reasoning)],
      ['Efforts',evidence.fixedEffort?`Fixed ${evidence.fixedEffort}`:evidence.alwaysReasons?'Always reasons':evidence.selectableEfforts.join(', ')||'No selectable efforts'],
      ...tierFacts(choice,effective,tiers,inspection),
      ['Off',evidence.off==='none-effort'?'Can request none (serving unconfirmed)':evidence.off==='fixed-off'?'Fixed off':evidence.off==='unavailable'?'Not selectable':'Unconfirmed']);
    if(evidence.mode)rows.push(['Thinking control',evidence.mode]);
    if(evidence.advertisedEfforts?.length)rows.push(['Reported efforts',evidence.advertisedEfforts.join(', ')]);
    if(evidence.policy)rows.push(['Gateway policy',evidence.policy]);
    if(model.imageCountBudget!==undefined)rows.push(['Image budget',String(model.imageCountBudget)]);
    if(extended)rows.push(['Extended context',`${number.format(extended)} tokens · catalog mapping`]);
    const promotion=exact?modelPolicyTarget(exact.contextPromotionTarget,model.contextPromotionTarget):model.contextPromotionTarget;
    const compactor=exact?modelPolicyTarget(exact.compactionModel,model.compactionModel):model.compactionModel;
    if(promotion)rows.push(['Promote to',safe(promotion)]);
    if(compactor)rows.push(['Compact with',safe(compactor)]);
    const diagnostics=modelDiagnostics(effective);
    if(diagnostics.wireIdOverridden)rows.push(['Wire ID','OMP can change this ID · not selectable here']);
    const manual=manualCompaction(details);
    if(manual)rows.push(['Manual compaction',manual]);
    if(diagnostics.tokenizer)rows.push(['Tokenizer',diagnostics.tokenizer]);
    const lifetime=diagnostics.promptCache;
    if(lifetime)rows.push(['Prompt cache lifetime',[lifetime.shortSeconds!==undefined?`short ${number.format(lifetime.shortSeconds)}s`:undefined,
      lifetime.longSeconds!==undefined?`long ${number.format(lifetime.longSeconds)}s`:undefined].filter(Boolean).join(' · ')]);
    if(diagnostics.remoteCompaction)rows.push(['Native remote compaction',diagnostics.remoteCompaction]);
    if(diagnostics.snapcompactShape){
      const {variant,frameSize}=diagnostics.snapcompactShape;
      rows.push(['OMP Snapcompact shape',`${variant}${frameSize?` · edge ${frameSize}px`:''} · configured, not observed`]);
    }
    const multiplier=diagnostics.premiumMultiplier??model.premiumMultiplier;
    if(multiplier!==undefined)rows.push(['Premium multiplier',`${multiplier}x`]);
    const sideTurnCache=diagnostics.sideTurnCache??model.sideTurnCache;
    if(sideTurnCache!==undefined)rows.push(['Side-turn cache',sideTurnCache]);
    const omitMaxOutput=diagnostics.omitMaxOutputTokens??model.omitMaxOutputTokens;
    if(omitMaxOutput!==undefined)rows.push(['Omit max output tokens',omitMaxOutput?'Yes':'No']);
  }
  if(pricingStatus==='estimated'){
    rows.push(['Cache estimate',`$${cost.cacheRead} read / $${cost.cacheWrite} write per 1M${details.missingPriceFields.length?' · missing rates inferred':''}`]);
    const tier=cost.longContext;
    if(tier)rows.push(['Long context',`From ${tier.inputThresholdInclusive?'≥':'>'}${number.format(tier.inputThreshold)} input tokens: $${tier.input} in / $${tier.output} out per 1M`],
      ['Long-context cache',`$${tier.cacheRead} read / $${tier.cacheWrite} write per 1M`]);
  }
  rows.push(['Source',source],['OMP row',effective && !exact?'Wire ID overridden · not an exact choice':
    cooling?'Cooling down · not selectable here':registered?selected?'Active and available in OMP':'Available in OMP · session --models scope not verified':
      selected?'Active · not currently selectable':'No confirmed selectable OMP row']);
  rows.push(['Role eligibility',registered && exact && preservesWireId(registered) && !cooling?modelRoleEvidence(exact,details):'No verified role candidate here']);
  const policy=browseContext(choice,cooling?undefined:registered,selected,options.fitContextWindow);
  if(policy){
    if(policy.declaredContext!==undefined)rows.push(['Gateway context length',`${number.format(policy.declaredContext)} tokens`]);
    if(policy.declaredInput!==undefined)rows.push(['Gateway input cap',`${number.format(policy.declaredInput)} tokens`]);
    if(policy.declaredOutput!==undefined)rows.push(['Gateway output cap',`${number.format(policy.declaredOutput)} tokens`]);
    rows.push([selected && selected===exact?'OMP active window':'OMP projected window',policy.window===undefined?'Unknown':`${number.format(policy.window)} tokens`],
      ['Usable input window',policy.usableInput===undefined?'Unknown · no verified effective ceiling':`${number.format(policy.usableInput)} tokens`]);
    if(policy.outputCap!==undefined && policy.outputCap!==policy.mappedOutput)rows.push(['Effective output cap',`${number.format(policy.outputCap)} tokens`]);
    const last=options.requests && availability==='current' && details.kind==='chat' && lastRoutedWindow(options.requests(),id);
    if(last)rows.push(['Last routed window',`${number.format(last)} tokens · past observation only`]);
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
    {key:'structured',label:'Structured output',values:['',...flags]},
    {key:'vision',label:'Vision',values:['',...flags]},
    {key:'reasoning',label:'Reasoning',values:['',...flags,'fixed','always','none','minimal','low','medium','high','xhigh','max']},
    {key:'context',label:'Standard context',values:['','unknown',...contextThresholds]},
    {key:'extended',label:'Extended context',values:['',...contextThresholds]},
    {key:'effective',label:'Effective input',values:['',...contextThresholds]},
    {key:'price',label:'Pricing',values:['','known','unknown','variable']},
  ];
}

export function modelBrowser(options:BrowserOptions) {
  const revision=signal(0),{choices,size,current,signal:scope,store,controls}=options;
  const fields=filterFields(choices),values=fields.map(()=>0),favourites=new Set<string>(),hashes:string[]=[];
  const pinned:number[]=[];
  let shown=choices.map((_choice,i)=>i),listIndex=0,factPage=0,fieldIndex=0,view:View='list';
  let query='',cursor=0,editing=false,onlyFavourites=false,notice='';
  let saving=false,loading=!!store,switching=false,confirm:SwitchReview|undefined,confirmCount=0;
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
  function contextLookup() {
    if(options.availability()!=='current' || !controls.canSwitch())return;
    return browseHostRows(options.registered,controls.model(),current);
  }
  function refresh(reset=true) {
    const active=fields.flatMap(({key,values:items},i)=>values[i]?[`${key}:${items[values[i]]}`]:[]);
    const host=contextLookup();
    const filters=modelFilters(query,active,host?row=>browseEffectiveInput(row,host,options.fitContextWindow,options.coolingDown):undefined);
    const last=shown[listIndex];
    shown=[];
    if(filters)for(let i=0;i<choices.length;i++)if((!onlyFavourites || favourites.size>0 && favourites.has(hash(i))) &&
      filters.every(matches=>matches(choices[i])))shown.push(i);
    listIndex=reset?0:Math.max(0,shown.indexOf(last));
    update();
  }
  function setQuery(value:string,at:number) {
    const clean=redactKnownTokens(value.replace(/[\p{Cf}\p{Cc}\u2028\u2029]/gu,' ')
      .replace(/(?:https?|file):\/\/\S+/gi,'[redacted]')).slice(0,maxQuery);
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
  function storedFavourites(data:unknown) {
    const entries=new Set<string>();
    if(Array.isArray(data))for(const entry of data.slice(0,maxFavourites)){
      if(typeof entry==='string' && /^[a-f0-9]{64}$/.test(entry))entries.add(entry);
    }
    return entries;
  }
  async function loadFavourites(storage:LocalStore) {
    try {
      const data=await storage.read('favourites');
      if(!current())return;
      for(const entry of storedFavourites(data))favourites.add(entry);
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
      try{
        if(store.update)await store.update('favourites',data=>{
          if(!current())return data;
          const saved=storedFavourites(data);
          if(remove)saved.delete(digest);else saved.add(digest);
          if(saved.size>maxFavourites)throw new Error('Favourites are full.');
          return [...saved];
        });
        else await store.write('favourites',remove?[...favourites].filter(value=>value!==digest):[...favourites,digest]);
      }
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
    const model=exactModel(row,options.registered(false),current);
    if(!model){screen('This model is not selectable in the current OmniRoute catalog.');return;}
    if(!controls.canSwitch(model)){screen('Catalog or credentials changed. No switch made.');return;}
    const capabilities=modelSwitchCapabilities(row,model,controls),active=controls.model();
    const usableInput=browseContext(row,model,sameModel(model,active)?active:undefined,options.fitContextWindow)?.usableInput;
    confirm={index:shown[listIndex],revision:++confirmCount,model,active,leaf:controls.branch?.getLeafId(),...capabilities,
      occupancy:active?positiveInt(options.occupancy()):undefined,usableInput,
      currentEffort:controls.thinking?.get(),currentTier:controls.tiers?.get().openai};
    stopProbe();changeView('confirm');
  }
  function cycleReview(kind:'effort'|'tier') {
    if(!confirm)return;
    if(kind==='effort'){
      if(!confirm.efforts.length)return;
      const index=confirm.effort===undefined?-1:confirm.efforts.indexOf(confirm.effort);
      confirm.effort=confirm.efforts[index+1];
    }else{
      if(!confirm.tiers.length)return;
      const index=confirm.tier===undefined?-1:confirm.tiers.indexOf(confirm.tier);
      confirm.tier=confirm.tiers[index+1];
    }
    confirm.revision=++confirmCount;update();
  }
  async function confirmSwitch() {
    if(view!=='confirm' || !confirm || switching)return;
    const review=confirm,{index,active,leaf,effort,tier}=review,row=choices[index];
    confirm=undefined;changeView('detail');
    if(!current()){screen(stale);return;}
    const model=exactModel(row,options.registered(false),current);
    if(!model || !sameModel(model,review.model)){screen('This model is not selectable in the current OmniRoute catalog.');return;}
    if(!options.idle()){screen('Switch models only while the session is idle.');return;}
    if(!controls.canSwitch(model)){screen('Catalog or credentials changed. No switch made.');return;}
    const currentModel=controls.model();
    if(!sameModel(currentModel,active) || controls.branch?.getLeafId()!==leaf ||
      (effort!==undefined && controls.thinking?.get()!==review.currentEffort) || (tier!==undefined && controls.tiers?.get().openai!==review.currentTier)){
      screen('The current model, session branch or controls changed. Review the switch again.');return;
    }
    const occupancy=currentModel?positiveInt(options.occupancy()):undefined;
    const usableInput=browseContext(row,model,sameModel(model,currentModel)?currentModel:undefined,options.fitContextWindow)?.usableInput;
    if(occupancy!==review.occupancy || usableInput!==review.usableInput){
      screen('Context occupancy or effective input changed. Review the switch again.');return;
    }
    const capabilities=modelSwitchCapabilities(row,model,controls);
    if((effort!==undefined && !capabilities.efforts.includes(effort)) || (tier!==undefined && !capabilities.tiers.includes(tier))){
      screen('The requested controls are no longer selectable. Review the switch again.');return;
    }
    const hasOptions=effort!==undefined || tier!==undefined;
    const keep=hasOptions && sameModel(active,model);
    switching=true;screen(keep?'Applying session controls…':'Waiting for OMP to switch models…');
    const changed=keep?`Active: ${safe(row.selector)}.`:`Switched to ${safe(row.selector)}.`;
    let accepted=false,applied='';
    try {
      // Native setModel reassigns the default role and abandons a retry walk.
      // Adjusting only effort/tier on the active model must not do either.
      accepted=keep || await options.select(model);
      if(!current())return;
      if(!accepted){screen('OMP did not switch models. Check provider authentication or model availability.');return;}
      const selected=controls.model();
      if(!hasOptions){
        screen(!controls.canSwitch(model) || !options.idle()?'OMP accepted the switch, but session state changed before verification.':
          selected && !sameModel(selected,model)?'OMP accepted the switch, but this model is no longer selected.':changed);
        return;
      }
      const registered=exactModel(row,options.registered(false),current);
      if(!controls.branch || leaf===undefined || !controls.canSwitch(model) || !options.idle() || !sameModel(selected,model) ||
        !sameModel(registered,model) || (keep?controls.branch.getLeafId()!==leaf:!switchAdvancedOnBranch(controls.branch,leaf,row.selector)) ||
        (tier!==undefined && controls.tiers?.get().openai!==review.currentTier)){
        screen('OMP accepted the switch, but ownership or session state changed. Options were not applied.');return;
      }
      const available=modelSwitchCapabilities(row,selected,controls);
      if((effort!==undefined && !available.efforts.includes(effort)) || (tier!==undefined && !available.tiers.includes(tier))){
        screen(`${changed} Model capabilities changed; options were not applied.`);return;
      }
      const appliedLeaf=controls.branch.getLeafId();
      if(effort!==undefined && controls.thinking){
        controls.thinking.set(effort);
        if(!current())return;
        const actual=controls.thinking.get();
        if(actual!==effort){screen(`${changed} OMP kept thinking at ${safe(actual??'no concrete effort')}.${tier?' Tier not applied.':''}`);return;}
        applied=` Thinking: ${effort}.`;
      }
      if(tier!==undefined && controls.tiers){
        const nextLeaf=controls.branch.getLeafId();
        const entry=nextLeaf!==null && nextLeaf!==appliedLeaf && controls.branch.getEntry(nextLeaf);
        const sameBranch=nextLeaf===appliedLeaf || effort!==undefined && entry && entry.type==='thinking_level_change' &&
          entry.parentId===appliedLeaf && entry.thinkingLevel===effort;
        if(!sameBranch || !controls.canSwitch(model) || !options.idle() || !sameModel(controls.model(),model) ||
          controls.tiers.get().openai!==review.currentTier){
          if(current())screen(`${changed}${applied} Session state changed; tier not applied.`);
          return;
        }
        controls.tiers.set(tier);
        if(!current())return;
        if(controls.tiers.get().openai!==(tier==='clear'?undefined:tier)){
          screen(`${changed}${applied} OMP did not apply the requested tier.`);
          return;
        }
        applied+=tier==='clear'?' OpenAI tier override cleared.':` Tier preference: ${tierNames[tier]} · serving not confirmed.`;
      }
      if(current())screen(`${changed}${applied}`);
    }catch {
      if(!current())return;
      if(accepted)screen(`${changed}${applied} OMP could not verify all requested options.`);
      else if(sameModel(controls.model(),model))screen('OMP reported an error, but the proposed model is currently selected.'+
        (hasOptions?' Options were not applied.':''));
      else screen('OMP could not verify the switch. Check model selection, provider credentials or availability.');
    }finally{switching=false;if(current())update();}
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
    if(view==='confirm'){
      if(id==='e')cycleReview('effort');
      if(id==='t')cycleReview('tier');
      return true;
    }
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
        case 'p':case 'policy':{
          const row=choice();
          if(!options.configure || view!=='detail' || !row || !exactModel(row,options.registered(false),current))break;
          if(!options.idle()){screen('Edit context policy only while idle.');break;}
          stopProbe();options.configure(row.id);break;
        }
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
    const host=contextLookup();
    const tiers=host?controls.tiers?.get():undefined,inspection=host?options.latestInspection?.():undefined;
    const columns=indices.map(index=>{
      const row=choices[index],{registered,selected}=host?.(row)??{};
      return facts(row,registered,selected,!!registered && options.coolingDown(registered),options,tiers,inspection);
    });
    const labels=[...new Set(columns.flatMap(items=>items.map(([label])=>label)))];
    const comparable=columns.length>1;
    const page=narrow?Math.max(1,Math.floor(limit/(comparable?5:2))):limit;
    const pages=Math.ceil(labels.length/page);
    // A resize can change the page count. Clamp state before the next navigation.
    factPage=Math.min(factPage,pages-1);
    const start=factPage*page;
    const lines=labels.slice(start,start+page).flatMap<JSXNode>(label=>{
      const values=columns.map(items=>items.find(([name])=>name===label)?.[1]??'—');
      if(!comparable){
        const line=`${label}: ${values[0]}`;
        return [narrow?node('text',{key:label,title:line,spans:[{t:line,s:'muted'}],wrap:'word',lines:2}):text(line)];
      }
      if(narrow)return [text(label,'strong'),...values.map((value,i)=>node('text',{
        key:`${label}-${i}`,title:value,spans:[{t:`${i?'B':'A'} · ${value}`,s:'muted'}],wrap:'word',lines:2}))];
      return [node('row',{key:label,gap:'sm',children:[node('col',{basis:18,children:text(label,'strong')}),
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
    return [text('Filters · combined with search','strong'),...fields.map(({label,values:items},i)=>{
      const value=items[values[i]];
      const name=!value?'Any':contextThresholds.includes(value)?`At least ${value}`:value==='known'?'Known estimate':safe(value);
      return text(`${i===fieldIndex?'›':' '} ${label}: ${name}`,i===fieldIndex?'accent strong':'muted');
    }),text('↑↓ Field · ←→ Value · Enter Done'),
    node('row',{gap:'xs',children:[button('prev-filter','↑ Field'),button('next-filter','↓ Field'),button('clear','Reset')]}),
    node('row',{gap:'xs',children:[button('previous-value','← Value'),button('next-value','→ Value'),button('filters','Done')]})];
  }
  // OMP's overlay host sets ownsKeys on the view node, so keystrokes arrive via
  // the overlay key handler while onEdit handles any direct field edits in Tern.
  const hideSearch=()=>{revision();return view!=='list' || !current();};
  const hideInput=()=>hideSearch() || !editing;
  const search=node('col',{gap:'none',hidden:hideSearch,children:[
    node('input',{key:'query',hidden:hideInput,readonly:hideInput,text:()=>hideInput()?'':query,cursor:()=>hideInput()?0:cursor,
      prompt:'Search: ',placeholder:searchHint,sendable:false,aria:'Search models',onEdit:inputEdit}),
    ()=>!hideSearch() && !editing && node('row',{gap:'sm',children:[button('search','/ Search'),text(query?safe(query):searchHint,'muted',1)]}),
  ]});
  function listView(limit:number,narrow:boolean):JSXNode {
    const start=Math.floor(listIndex/limit)*limit,total=shown.length;
    const active=values.filter(Boolean).length,host=!narrow && total?contextLookup():undefined;
    return [
      node('row',{gap:'sm',children:[text(`${onlyFavourites?'Favourites':active?`Models · ${active} filters`:'Models'}`,'strong',1),
        text(total?`${start+1}–${Math.min(total,start+limit)} of ${total}`:'0 results')]}),
      !total && text(!choices.length?'No models yet. Use /omniroute status refresh.':onlyFavourites?'No favourites match. B shows all models.':'No matches. Change the search or filters.'),
      total>0 && node('list',{key:'results',aria:'Model results',selected:String(shown[listIndex]),
        onSelect:id=>action('row',id),onActivate:id=>action('row',id),children:shown.slice(start,start+limit).map(at=>{
          const row=choices[at],selector=safe(row.selector);
          const star=favourites.size>0 && favourites.has(hash(at)),pin=pinned.indexOf(at);
          const name=safe(row.model?.name??row.selector);
          const label=`${star?'★ ':''}${pin>=0?`${pin?'B':'A'} `:''}${name}`;
          const standard=!narrow?mappedStandardWindow(row):undefined,extended=!narrow?mappedExtendedWindow(row):undefined;
          const input=browseEffectiveInput(row,host,options.fitContextWindow,options.coolingDown);
          const detail=!narrow && row.model?[
            !name.includes(row.id) && selector,
            standard && `${number.format(standard)} standard`,extended && `${number.format(extended)} extended`,
            input && `${number.format(input)} effective input`,
            row.details?.tools===true && 'Tools',row.model.input.includes('image') && 'Vision',
            row.model.input.includes('audio') && 'Audio',hasVerifiedVideoRead(row.model) && 'Video',
            row.model.contextPromotionTarget && 'Promote',row.model.voice && 'Saved voice',
            row.model.reasoning && 'Reasoning',row.details?.pricingStatus==='estimated' && 'Estimated price',
          ].filter(Boolean).join(' · '):undefined;
          return node('item',{key:String(at),role:'omp.model.choice',aria:`Inspect ${selector}`,title:selector,label,
            detail,value:row.details?kinds[row.details.kind]:'Rejected'});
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
    else if(view==='confirm' && confirm){
      const review=confirm,row=choices[review.index],active=review.active;
      const reviewCurrent=controls.canSwitch(review.model);
      const inspection=reviewCurrent?options.latestInspection?.():undefined;
      const currentLabel=reviewCurrent && active?safe(`${active.provider}/${active.id}`):'Unconfirmed';
      const tier=review.currentTier && Object.hasOwn(tierNames,review.currentTier)?tierNames[review.currentTier]:'No override';
      // A carried-over family preference is intent for the proposed row, not a request OMP has made.
      const tiers=controls.tiers?.get();
      const preference=reviewCurrent?tierPreference(row,review.model,review.tier?{...tiers,openai:review.tier==='clear'?undefined:review.tier}:tiers):undefined;
      const inherited=review.tiers.length?undefined:preference;
      const {occupancy,usableInput}=review;
      const exceeds=occupancy!==undefined && usableInput!==undefined && occupancy>usableInput;
      const context=occupancy===undefined?undefined:`Current estimate: ${number.format(occupancy)} tokens · target effective input: `+
        (usableInput===undefined?'unknown · fit not verified':`${number.format(usableInput)} tokens · ${exceeds?'exceeds target':'fits by current estimate'}`);
      body=[text('Review OMP model switch','strong'),
        node('text',{spans:[{t:`Current: ${currentLabel}`,s:'muted'}],wrap:'char',lines:2}),
        node('text',{spans:[{t:`Proposed: ${row.selector}`,s:'accent'}],wrap:'char'}),
        reviewCurrent && context && node('text',{spans:[{t:context,s:exceeds?'warning':'muted'}],wrap:'word',lines:3}),
        reviewCurrent && exceeds && node('text',{spans:[{t:'You can still switch; OMP may compact or reject the next request.',s:'warning'}],wrap:'word',lines:2}),
        review.efforts.length>0 && text(`Thinking: ${safe(review.currentEffort??'No concrete effort')} → ${review.effort??'Let OMP choose'}`),
        review.efforts.length>0 && button(`effort-${review.revision}`,'E Change thinking effort'),
        review.tiers.length>0 && text(`Tier preference: ${tier} → ${review.tier?tierNames[review.tier]:'Unchanged'}`),
        review.tiers.length>0 && node('text',{spans:[{t:'OpenAI family · session scope · serving not guaranteed'+
          (preference?.projected==='priority' || preference?.projected==='ultrafast'?' · may cost more':''),s:'muted'}],wrap:'word',lines:2}),
        review.tiers.length>0 && button(`tier-${review.revision}`,'T Change tier'),
        !!inherited?.tier && !!inherited.delivery && node('text',{spans:[{t:`Tier preference: ${tierNames[inherited.tier]} `+
          `(${familyNames[inherited.family]}, inherited) · ${deliveryNotes[inherited.delivery]}`,s:'muted'}],wrap:'word',lines:2}),
        preference && node('text',{spans:[{t:`Projected request tier: ${projectedTierLabel(preference)}`,s:'muted'}],wrap:'word',lines:2}),
        inspection?.requestedModel===row.id && node('text',{spans:[{t:`Last request · ${tierObservation(inspection)}`,s:'muted'}],wrap:'word',lines:2}),
        text(reviewCurrent?'Enter to apply · Esc to cancel':'Catalog or credentials changed · Esc to cancel'),
        button(`confirm-${review.revision}`,'Confirm model switch',!reviewCurrent)];
    }
    else if(view==='detail' && choice())body=[details([shown[listIndex]],factLimit,narrow),
      node('row',{gap:'xs',children:[button('health','H Health',!choice()?.model || !!probe),button('favourite','F Star',!choice()?.model || saving || loading),
        button('switch',narrow?'S Switch':'S Switch model',choice()?.details?.kind!=='chat' || switching)]}),
      options.configure && choice()?.details?.kind==='chat' && button('policy','P Context policy',switching)];
    else body=listView(pageLimit(),narrow);
    return [body,notice && node('text',{spans:[{t:notice,s:switching?'muted':'accent'}],wrap:'word',lines:narrow?4:2}),
      (view==='compare' || view==='detail') && node('row',{gap:'xs',children:[button('up','↑ Facts'),button('down','↓ Facts'),button('escape','Esc Back')]}),
      (view==='confirm'||view==='filters') && button('escape',view==='confirm'?'Cancel':'Esc Back')];
  }
  if(store)void loadFavourites(store);
  return node('overlay',{key:'omniroute-model-browser',role:'omp.overlay.models',head:`${PROVIDER} · Model browser`,anchor:'center',size:'lg',modal:true,
    term:{width:'full'},
    onKey:key,onPaste:paste=>{if(!editing || view!=='list' || !current())return false;
      setQuery(query.slice(0,cursor)+paste.text.slice(0,maxQuery)+query.slice(cursor),cursor+paste.text.length);return true;},
    onAction:(act,event)=>{
      if(view==='confirm' && confirm){
        if(act==='escape' || act==='close'){action(act);return;}
        if(event.key.slice(event.key.lastIndexOf('/')+1)!==act)return;
        if(act===`confirm-${confirm.revision}`)void confirmSwitch();
        else if(act===`effort-${confirm.revision}`)action('e');
        else if(act===`tier-${confirm.revision}`)action('t');
      }else if(act!=='row')action(act);
    },children:[search,render]});
}
