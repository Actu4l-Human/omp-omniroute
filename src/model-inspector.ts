import type {Model} from '@oh-my-pi/pi-ai';
import type {ExtensionAPI,ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import {directChatVideoRoute,directMediaRoute,positiveInt,PROVIDER,type Catalog,type ModelMetadata,type OmniRouteModel} from './catalog.ts';
import type {CatalogDiff} from './changes.ts';
import {asRecord} from './gateway.ts';
import type {LocalStore} from './local-store.ts';
import {contextEvidence,exactHostModel,hasVerifiedVideoRead,inspectedHostModel,lastRoutedWindow,localHostModels,manualCompaction,
  modelAvailabilityLabel,modelCoolingDown,modelDiagnostics,modelPolicyTarget,modelRoleEvidence,preservesWireId,structuredOutputCaution,
  tierObservation,videoInputEvidence,visionWireEvidence,type ModelAvailability,type ModelTierInspection} from './model-diagnostics.ts';
import {editModelPolicy,type ModelPolicyHost} from './model-policy.ts';
import {nativeTierToggle,tierPreference,tierRouteEvidence,type ModelControlHost} from './model-switch.ts';
import {contextFitter,type FitContextWindow} from './model-windows.ts';
import {loadNativeSearchSelect,searchSelectHost} from './operation-picker.ts';
import {branchRevision} from './recovery.ts';
import type {RequestRecord} from './telemetry.ts';

const speechPrefix='omniroute-speech/';
const primaryPrefix=`${PROVIDER}/`;
const pageSize=40;
const hint='Search by name or ID, or combine filters: structured:yes kind:chat provider:cc vision:yes tools:yes reasoning:high context:128k extended:512k effective:256k price:known';
const tokens=new Intl.NumberFormat('en-US');
const kindIcons:Record<ModelMetadata['kind'],string>={chat:'model',embedding:'package',image:'camera',tts:'mic',stt:'mic',rerank:'list'};

interface Target {id:string;speech:boolean}
export interface ModelChoice extends Target {
  selector:string;
  model?:OmniRouteModel;
  details?:ModelMetadata;
  change?:'added'|'changed';
}

/** A literal gateway ID wins over a copied provider selector. The picker passes the pair directly. */
export function resolveModelTarget(catalog:Catalog,input:string):Target {
  if(catalog.metadata.has(input)||catalog.rejections.has(input))return {id:input,speech:false};
  if(input.startsWith(speechPrefix))return {id:input.slice(speechPrefix.length),speech:true};
  return {id:input.startsWith(primaryPrefix)?input.slice(primaryPrefix.length):input,speech:false};
}

function modelChoice(catalog:Catalog,{id,speech}:Target):ModelChoice {
  const details=speech?catalog.speechTwins?.get(id):catalog.metadata.get(id);
  const model=details && catalog.models.find(row=>row.id===id && row.kind===details.kind);
  return {id,speech,selector:(speech?speechPrefix:primaryPrefix)+id,details,model};
}

export function inspectedModel(catalog:Catalog,target:Target,registered?:Model) {
  return inspectionEntry(catalog,modelChoice(catalog,target),registered);
}

function inspectionEntry(catalog:Catalog,{id,speech,selector,details,model}:ModelChoice,registered?:Model) {
  const reasons=speech?undefined:catalog.rejections.get(id);
  if(!model || !details)return reasons?{selector,reasons}:undefined;
  const {api,input,speechFormats,imageCountBudget,maxContextWindow,contextPromotionTarget,compactionModel,premiumMultiplier,sideTurnCache,omitMaxOutputTokens}=model;
  const video=videoInputEvidence(model,details);
  const mapping={api,input,speechFormats,imageCountBudget,maxContextWindow,contextPromotionTarget,compactionModel,
    ...(premiumMultiplier!==undefined?{premiumMultiplier}:{}),
    ...(sideTurnCache!==undefined?{sideTurnCache}:{}),
    ...(omitMaxOutputTokens!==undefined?{omitMaxOutputTokens}:{}),
    ...modelDiagnostics(inspectedHostModel(registered,id,speech,api)),
    ...(input.includes('audio')?{audioInput:true}:{}),
    ...(input.includes('video')?{videoInput:true}:{}),
    ...(hasVerifiedVideoRead(model)?{videoRead:true}:video?{videoInputEvidence:video}:{})};
  if(details.kind!=='chat')return {selector,details,reasons,mapping};
  const manual=manualCompaction(details),caution=structuredOutputCaution(model,details);
  return {selector,details,reasons,mapping:{...mapping,...(caution?{structuredOutputCaution:caution}:{}),reasoning:reasoningEvidence(id,details,model),
    capabilitySupport:capabilitySupport(model,details),...(manual?{manualCompaction:manual}:{})}};
}

interface LocalInspectionOptions {
  baseUrl:string;
  current:()=>boolean;
  availability?:ModelAvailability;
  latestInspection?:()=>ModelTierInspection|undefined;
  getServiceTiers?:ExtensionAPI['getServiceTiers'];
  requests?:readonly RequestRecord[];
  fitContextWindow?:FitContextWindow;
}

/** This projection consults only the passed discovery snapshot and read-only native session APIs. */
export function inspectLocalModel(ctx:ExtensionContext,catalog:Catalog,target:Target,options:LocalInspectionOptions) {
  if(!options.current())return;
  const choice=modelChoice(catalog,target),{id,speech,model,details}=choice;
  const availability=options.availability??'unverified';
  const source=modelAvailabilityLabel[availability];
  if(!model || !details){
    const entry=inspectionEntry(catalog,choice);
    if(entry)return {...entry,mapping:{source,hostRow:'Skipped by local catalog policy'}};
    return;
  }
  const active=availability==='current'?ctx.models.current():undefined;
  const match=(candidate:Model)=>candidate.baseUrl===options.baseUrl;
  const selected=inspectedHostModel(active,id,speech,model.api);
  const available=availability==='current'?exactHostModel(localHostModels(ctx,details.kind!=='chat'),model,speech,match):undefined;
  const activeExact=selected && match(selected) && (selected.kind??'chat')===(model.kind??'chat')?selected:undefined;
  const effective=activeExact??available;
  const exact=effective && preservesWireId(effective)?effective:undefined;
  const cooling=available && modelCoolingDown(ctx,available);
  const vision=details.kind==='chat'?visionWireEvidence(exact):undefined;
  const observed=availability==='current' && !speech && details.kind==='chat'?options.latestInspection?.():undefined;
  const preference=exact && details.kind==='chat'?tierPreference(choice,exact,options.getServiceTiers?.()):undefined;
  const contextModel=exact===activeExact?exact:exact && !cooling?(options.fitContextWindow?.(exact)??exact):undefined;
  const context=details.limits?contextEvidence(details,contextModel,undefined,model.maxContextWindow):undefined;
  const entry=inspectionEntry(catalog,choice,effective)!;
  if(!options.current())return;
  return {...entry,mapping:{...entry.mapping,source,
    hostRow:effective && !exact?'Wire ID overridden · not an exact choice':cooling?'Cooling down · not selectable here':
      available?activeExact?'Active and available in OMP':'Available in OMP · session --models scope not verified':
      activeExact?'Active · not currently selectable':'No confirmed selectable OMP row',
    effectiveContext:context && {...context,source:contextModel?(activeExact?'active':'projection'):'unknown',
      lastRouted:availability==='current' && details.kind==='chat' && options.requests?lastRoutedWindow(options.requests,id):undefined},
    ...(vision?{visionWire:vision}:{}),
    ...(exact?{effectivePromotionTarget:modelPolicyTarget(exact.contextPromotionTarget,model.contextPromotionTarget),
      effectiveCompactionModel:modelPolicyTarget(exact.compactionModel,model.compactionModel)}:{}),
    roleEligibility:available && exact && preservesWireId(available) && !cooling?modelRoleEvidence(exact,details):'Not verified for a selectable exact route',
    ...(details.kind==='chat'?{nativeTierToggle:nativeTierToggle(exact,details.raw),gatewayTierEvidence:tierRouteEvidence(choice)}:{}),
    ...(preference?{tierPreference:preference}:{}),...(observed?.requestedModel===id?{lastRequestTier:tierObservation(observed)}:{})}};
}

/** `host-gated`: OMP has a lane for this route, but only after deployment, freshness and trust checks pass. */
type CapabilityClass='native-mapped'|'gateway-advertised'|'host-gated'|'override-required'|'unsupported'|'not-reported';
export const capabilityClassLabels:Readonly<Record<CapabilityClass,string>>={'native-mapped':'Native mapped',
  'gateway-advertised':'Gateway advertised only','host-gated':'Host supported if verified','override-required':'Override required',
  unsupported:'Unsupported','not-reported':'Not reported'};
export interface CapabilityVerdict {class:CapabilityClass;evidence?:string}
interface CapabilitySupport {
  tools:CapabilityVerdict;structuredOutput:CapabilityVerdict;vision:CapabilityVerdict;reasoning:CapabilityVerdict;
  audioInput?:CapabilityVerdict;videoInput?:CapabilityVerdict;videoRead?:CapabilityVerdict;
}

/** What OMP receives on this mapping, kept apart from what the gateway reports. Never inferred from model names or vendor flags. */
export function capabilitySupport(model:OmniRouteModel,details:ModelMetadata):CapabilitySupport {
  const {raw,appliedOverrides:applied,tools,structuredOutput}=details;
  const caps=asRecord(raw.capabilities),modalities=Array.isArray(raw.input_modalities)?raw.input_modalities:undefined;
  const visionSource=visionEvidence(details),overrideReasoning=reportedReasoning(applied?.capabilities),gatewayReasoning=reportedReasoning(caps);
  const direct=directMediaRoute(model.id,model.api,raw);
  const support:CapabilitySupport={
    tools:tools===null?{class:'not-reported',evidence:'OMP may still send tools; route unverified'}:
      {class:tools?'native-mapped':'unsupported',evidence:applied?.capabilities?.tool_calling===undefined?'reported by gateway':'override'},
    // OMP has no structured-output model capability; the extension never maps the report.
    structuredOutput:structuredOutput===undefined?{class:'not-reported'}:
      structuredOutput?{class:'gateway-advertised',evidence:'reported yes · route unverified'}:{class:'unsupported',evidence:'reported no'},
    vision:model.input.includes('image')?{class:'native-mapped',evidence:visionSource==='override'?'override':'reported by gateway'}:
      visionSource==='override'?((modalities?modalities.includes('image'):caps?.vision===true)?
        {class:'gateway-advertised',evidence:'override removes image input'}:{class:'unsupported',evidence:'text only · override'}):
      visionSource==='reported'?{class:'unsupported',evidence:'text only · reported by gateway'}:{class:'not-reported',evidence:'text only'},
    reasoning:model.reasoning?{class:'native-mapped',evidence:overrideReasoning!==null?'override':gatewayReasoning!==null?'reported by gateway':'effort tiers reported'}:
      details.fixedEffort==='none'?{class:'unsupported',evidence:'fixed off'}:
      overrideReasoning===false?{class:'unsupported',evidence:'override'}:
      details.fixedEffort || details.alwaysReasons?{class:'gateway-advertised',evidence:'gateway applies reasoning · not adjustable in OMP'}:
      gatewayReasoning===true?{class:'gateway-advertised',evidence:'reported yes · no OMP effort mapping'}:
      gatewayReasoning===false?{class:'unsupported',evidence:'reported no'}:{class:'not-reported'},
  };
  if(model.input.includes('audio'))support.audioInput={class:'native-mapped',evidence:'verified direct Responses'};
  else if(modalities?.includes('audio'))support.audioInput=!direct?{class:'gateway-advertised',evidence:'no OMP audio lane on this route'}:
    applied?.verified_audio_input?{class:'host-gated',evidence:'override set; multimodal or freshness gate unmet'}:
    {class:'override-required',evidence:'trusted verified_audio_input; host gates apply'};
  if(model.input.includes('video'))support.videoInput={class:'native-mapped',evidence:'verified direct Chat Completions'};
  else if(modalities?.includes('video') && !hasVerifiedVideoRead(model)){
    const directVideo=directChatVideoRoute(model.id,model.api,raw);
    support.videoInput=!directVideo?{class:'gateway-advertised',evidence:'no verified direct Chat Completions video lane on this route'}:
      applied?.verified_video_input?{class:'host-gated',evidence:'override set; multimodal or freshness gate unmet'}:
      {class:'override-required',evidence:'trusted verified_video_input; host gates apply'};
  }
  if(hasVerifiedVideoRead(model))support.videoRead={class:'native-mapped',evidence:'video_read with frame and audio extraction'};
  else if(caps?.video_read===true){
    // video_read also needs explicit tools, image input and an advertised audio input on the same route.
    const eligible=direct && tools===true && model.input.includes('image') && !!modalities?.includes('audio');
    support.videoRead=!direct?{class:'gateway-advertised',evidence:'no OMP video_read lane on this route'}:
      !eligible?{class:'gateway-advertised',evidence:'video_read also needs tools, image and audio input'}:
      applied?.verified_video_read?{class:'host-gated',evidence:'override set; multimodal, freshness or audio gate unmet'}:
      {class:'override-required',evidence:'trusted verified_video_read and verified audio'};
  }
  return support;
}

function reportedReasoning(caps:Record<string,unknown>|undefined): boolean|null {
  for(const key of ['reasoning','thinking','supportsThinking']){
    const value=caps?.[key];
    if(typeof value==='boolean')return value;
  }
  return null;
}

function visionEvidence({raw,appliedOverrides}:ModelMetadata):'override'|'reported'|'unknown' {
  if(appliedOverrides?.input_modalities || typeof appliedOverrides?.capabilities?.vision==='boolean')return 'override';
  return Array.isArray(raw.input_modalities) || typeof asRecord(raw.capabilities)?.vision==='boolean'?'reported':'unknown';
}

export function reasoningEvidence(id:string,{raw,fixedEffort,alwaysReasons}:ModelMetadata,model:OmniRouteModel) {
  const caps=asRecord(raw.capabilities);
  const tiers=Array.isArray(caps?.effort_tiers)?caps.effort_tiers:raw.effort_tiers;
  const advertisedEfforts=Array.isArray(tiers)?['none','minimal','low','medium','high','xhigh','max'].filter(t=>tiers.includes(t)):undefined;
  const off=fixedEffort==='none'?'fixed-off':fixedEffort||alwaysReasons?'unavailable':
    model.compat && 'reasoningDisableMode' in model.compat && model.compat.reasoningDisableMode==='none-effort'?'none-effort':'unconfirmed';
  const policy=/(?:^|\/)minimax-m3\.1-flash$/i.test(id)?
    'MINIMAX_M31_FORCE_ADAPTIVE_THINKING can force adaptive thinking and a low effort floor. Gateway setting unknown.':
    /^(?:cw|claude-web)\/claude-(?:sonnet|haiku)-5-5$/.test(id)?
      'Claude Web 5.5 uses automatic thinking on the reviewed gateway. Live policy unconfirmed.':undefined;
  return {advertised:reportedReasoning(caps),advertisedEfforts,selectableEfforts:model.thinking?.efforts??[],
    mode:model.thinking?.mode,fixedEffort,alwaysReasons,off,policy};
}

export function mappedStandardWindow({details}:ModelChoice):number|undefined {
  const limits=details?.limits;
  return limits && (limits.contextLength || limits.maxInputTokens)?positiveInt(limits.contextWindow):undefined;
}

export function mappedExtendedWindow(choice:ModelChoice):number|undefined {
  const standard=mappedStandardWindow(choice),maximum=positiveInt(choice.model?.maxContextWindow);
  return maximum!==undefined && standard!==undefined && maximum>standard?maximum:undefined;
}

interface BrowseHostMatch {registered?:Model;selected?:Model}
export type BrowseHostRows=(choice:ModelChoice)=>BrowseHostMatch;

/** Each host roster is indexed at most once per search/render. A duplicate selector is not an exact candidate. */
export function browseHostRows(registered:(includeSpecialty:boolean)=>Model[],active:Model|undefined,current:(model:Model)=>boolean):BrowseHostRows {
  function index(includeSpecialty:boolean) {
    const rows=new Map<string,Model|undefined>();
    for(const row of registered(includeSpecialty)){
      if(row.provider!==PROVIDER && row.provider!=='omniroute-speech')continue;
      const key=`${row.provider}/${row.id}`;
      rows.set(key,rows.has(key)?undefined:row);
    }
    return rows;
  }
  let chats:Map<string,Model|undefined>|undefined,specialties:typeof chats;
  return ({selector,id,model,speech,details}:ModelChoice)=>{
    if(!model)return {};
    const matches=(row:Model|undefined):row is Model=>!!row && row.api===model.api && (row.kind??'chat')===(model.kind??'chat') && current(row);
    const rows=details?.kind==='chat'?(chats??=index(false)):(specialties??=index(true));
    const row=rows.get(selector),selected=inspectedHostModel(active,id,speech,model.api);
    return {registered:matches(row)?row:undefined,selected:matches(selected)?selected:undefined};
  };
}

export function browseContext(choice:ModelChoice,registered:Model|undefined,selected:Model|undefined,fit:FitContextWindow) {
  if(!choice.details?.limits)return;
  const host=selected??registered;
  const exact=host && preservesWireId(host)?host:undefined;
  return contextEvidence(choice.details,exact && exact!==selected?fit(exact):exact,undefined,choice.model?.maxContextWindow);
}

export function browseEffectiveInput(choice:ModelChoice,lookup:BrowseHostRows|undefined,fit:FitContextWindow,
  coolingDown:(model:Model)=>boolean):number|undefined {
  if(!lookup || !mappedStandardWindow(choice))return;
  const {registered,selected}=lookup(choice);
  return browseContext(choice,registered && !coolingDown(registered)?registered:undefined,selected,fit)?.usableInput;
}

function filter(term:string,effective?:((choice:ModelChoice)=>number|undefined)):(choice:ModelChoice)=>boolean {
  const colon=term.indexOf(':'),value=term.slice(colon+1);
  const yes=value==='yes'||value==='true',no=value==='no'||value==='false';
  switch(colon>0 && value?term.slice(0,colon):''){
    case 'provider':return ({id,details})=>id.split('/',1)[0].toLowerCase()===value ||
      typeof details?.raw.owned_by==='string' && details.raw.owned_by.toLowerCase()===value;
    case 'family':return ({id,details})=>id.toLowerCase().includes(value) ||
      typeof details?.raw.family==='string' && details.raw.family.toLowerCase().includes(value);
    case 'kind':return ({details})=>details?.kind===(value==='speech'?'tts':value==='transcription'?'stt':value);
    case 'status':return ({details})=>value===(details?'accepted':'rejected');
    case 'change':return ({change})=>value==='any'?!!change:change===value;
    case 'tools':return ({details})=>!!details && (yes?details.tools===true:no?details.tools===false:value==='unknown' && details.tools===null);
    case 'structured':return ({details})=>details?.kind==='chat' &&
      (yes?details.structuredOutput===true:no?details.structuredOutput===false:value==='unknown' && details.structuredOutput===undefined);
    case 'vision':return ({model,details})=>!!model && (value==='unknown'?details?.kind==='chat' && !model.input.includes('image') &&
      visionEvidence(details)==='unknown':(yes||no) && model.input.includes('image')===yes);
    case 'reasoning':return ({model,details})=>details?.kind==='chat' && (yes||no?model?.reasoning===yes:
      value==='unknown'?!model?.reasoning && !details.fixedEffort && details.alwaysReasons!==true &&
        reportedReasoning(asRecord(details.raw.capabilities))===null && reportedReasoning(details.appliedOverrides?.capabilities)===null:
      value==='fixed'?!!details.fixedEffort:value==='always'?details.alwaysReasons===true:
        value==='none'?details.fixedEffort==='none':!!model?.thinking?.efforts.some(e=>e===value));
    case 'price':return ({details})=>details?.pricingStatus===(value==='known'?'estimated':value);
    case 'context':case 'extended':case 'effective':{
      const key=term.slice(0,colon);
      if(key==='context' && value==='unknown')return choice=>!!choice.details && mappedStandardWindow(choice)===undefined;
      const match=/^(?:>=)?(\d+)([km]?)$/.exec(value);
      const minimum=match?Number(match[1])*(match[2]==='m'?1e6:match[2]==='k'?1e3:1):NaN;
      if(!Number.isSafeInteger(minimum))return ()=>false;
      const window=key==='context'?mappedStandardWindow:key==='extended'?mappedExtendedWindow:effective;
      return choice=>{
        const capacity=window?.(choice);
        return capacity!==undefined && capacity>=minimum;
      };
    }
    default:return ({selector,model})=>selector.toLowerCase().includes(term)||!!model?.name.toLowerCase().includes(term);
  }
}

function modelChoices(catalog:Catalog,diff:CatalogDiff|undefined):ModelChoice[] {
  const changes=new Map<string,'added'|'changed'>();
  if(diff)for(const category of ['added','changed'] as const){
    for(const item of diff[category])changes.set(item.selector??primaryPrefix+item.id,category);
  }
  const choices:ModelChoice[]=catalog.models.map(model=>{
    const {id}=model;
    const speech=model.kind==='tts' && !!catalog.speechTwins?.has(id);
    const selector=(speech?speechPrefix:primaryPrefix)+id;
    return {id,speech,selector,model,details:speech?catalog.speechTwins!.get(id):catalog.metadata.get(id),change:changes.get(selector)};
  });
  for(const id of catalog.rejections.keys())if(!catalog.metadata.has(id))choices.push({id,speech:false,selector:primaryPrefix+id});
  return choices;
}

export function modelProviders(choices:readonly ModelChoice[]):string[] {
  const providers=new Set<string>();
  for(const {id,details} of choices){
    const slash=id.indexOf('/');
    const prefix=slash>0?id.slice(0,slash).toLowerCase():undefined;
    const owner=typeof details?.raw.owned_by==='string'?details.raw.owned_by.toLowerCase():undefined;
    for(const value of [prefix,owner])if(value && /^[a-z0-9][a-z0-9_.-]{0,63}$/.test(value))providers.add(value);
  }
  return Array.from(providers).sort();
}

export function modelFilters(query:string,additional:readonly string[]=[],effective?:(choice:ModelChoice)=>number|undefined):((choice:ModelChoice)=>boolean)[]|undefined {
  if(query.length>512)return;
  const terms=query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if(terms.length>32)return;
  return terms.concat(additional).map(term=>filter(term,effective));
}

interface ModelSearchScope {
  baseUrl:string;
  availability:()=>ModelAvailability;
  profileDir?:string;
}

/** Search one immutable discovery snapshot. Cursors are local offsets, never gateway inputs. */
export async function chooseModel(ctx:ExtensionContext,catalog:Catalog,diff:CatalogDiff|undefined,current:()=>boolean,scope?:ModelSearchScope):Promise<Target|undefined> {
  const {ui}=ctx;
  const choices=modelChoices(catalog,diff);
  if(!choices.length){ui.notify('No omniroute models to inspect. Use /omniroute status refresh first.','warning');return;}
  if(!current())return;
  const fit=scope?.availability()==='current'?await contextFitter(ctx,scope.profileDir):undefined;
  if(!current())return;
  const page=(query:string,cursor?:string)=>{
    const items:{label:string;description:string;icon:string;value:number}[]=[];
    const lookup=fit && scope?.availability()==='current'?browseHostRows(includeSpecialty=>localHostModels(ctx,includeSpecialty),
      ctx.models.current(),model=>model.baseUrl===scope.baseUrl):undefined;
    const coolingDown=(model:Model)=>modelCoolingDown(ctx,model);
    let last:ModelChoice|undefined,usable:number|undefined;
    const effective=fit && lookup?(choice:ModelChoice)=>{
      if(choice!==last){last=choice;usable=browseEffectiveInput(choice,lookup,fit,coolingDown);}
      return usable;
    }:undefined;
    const filters=modelFilters(query,undefined,effective);
    if(!filters)return {items};
    for(let i=Number(cursor??0);i<choices.length;i++){
      const choice=choices[i];
      if(!filters.every(matches=>matches(choice)))continue;
      if(items.length===pageSize)return {items,next:String(i)};
      const {id,selector,model,details,change}=choice;
      const standard=mappedStandardWindow(choice),extended=mappedExtendedWindow(choice),usable=effective?.(choice);
      const description=model && details?[details.kind,model.api,details.limits?`Standard context: ${standard?`${tokens.format(standard)} tokens`:'Unknown'}`:undefined,
        extended?`Extended context: ${tokens.format(extended)} tokens`:undefined,
        details.limits?`Effective input: ${usable?`${tokens.format(usable)} tokens`:'Unknown'}`:undefined,
        details.tools===true?'tools':details.tools===false?'no tools':undefined,model.input.includes('image')?'vision':undefined,
        details.kind==='chat'?`structured output: ${details.structuredOutput===undefined?'unknown':details.structuredOutput?'yes':'no'}`:undefined,
        `price ${details.pricingStatus}`,change].filter(Boolean).join(' · '):`Rejected: ${catalog.rejections.get(id)?.join(', ')}`;
      items.push({label:selector,description,icon:details?(kindIcons[details.kind]??'model'):'warning',value:i});
    }
    return {items};
  };
  const title='Inspect omniroute model';
  // OMP's search selector currently ignores item icons; the native select sheet renders them.
  // Node adapters and clients without structured selections use plain labels.
  const structured=ctx.mode==='tui' && !!process.versions.bun && typeof ui.searchSelect==='function';
  const search=async()=>{
    const index=await ui.searchSelect?.<number>(title,{
      noun:'models',placeholder:hint,
      async search(query,cursor,signal){signal.throwIfAborted();return current()?page(query,cursor):{items:[]};},
    });
    return index===undefined || !current()?undefined:choices[index];
  };
  if(ui.searchSelect && !structured)return search();
  // On non-TUI Bun hosts without ui.searchSelect, delegate to OMP's native searchSelect() helper.
  if(!structured){
    const helper=await loadNativeSearchSelect();
    if(helper){
      const index=await helper<number>(searchSelectHost(ui),title,{
        noun:'models',placeholder:hint,
        async search(query,cursor,signal){
          signal.throwIfAborted();
          if(!current())return {items:[]};
          const result=page(query,cursor);
          return {
            items:result.items.map(item=>({...item,label:`${item.label} · ${item.description}`})),
            ...(result.next!==undefined?{next:result.next}:{}),
          };
        },
      });
      return index===undefined || !current()?undefined:choices[index];
    }
  }
  // TUI icon select sheets (and plain Node tests without Bun SDK) paginate with select/input.
  let query='';
  const cursors:(string|undefined)[]=[undefined];
  while(current()){
    const {items,next}=page(query,cursors.at(-1));
    const labels=items.map(item=>structured?item.label:`${item.label} · ${item.description}`);
    const options=structured?items.map(({label,description,icon})=>({label,description,icon})):labels;
    const actions:string[]=[];
    if(next)actions.push('Next page');
    if(cursors.length>1)actions.push('Previous page');
    actions.push('Search models…');
    const answer=await ui.select(items.length?`${title} · page ${cursors.length}`:'No matches — change the filters',[...options,...actions]);
    if(answer===undefined || !current())return;
    if(answer==='Search models…'){
      if(structured){
        const result=await search();
        if(result || !current())return result;
        continue;
      }
      const input=await ui.input(hint);
      if(input===undefined)continue;
      query=input;cursors.length=1;
    }else if(next && answer==='Next page')cursors.push(next);
    else if(cursors.length>1 && answer==='Previous page')cursors.pop();
    else {
      const item=items[labels.indexOf(answer)];
      return item?choices[item.value]:undefined;
    }
  }
}

interface ModelBrowserOptions {
  /** Return only the current owner's latest observation; it is displayed only against its exact requested ID. */
  latestInspection?:()=>ModelTierInspection|undefined;
  /** Recheck credential generation, discovery authority and ownership before each native change. */
  canSwitch?:(model?:Model)=>boolean;
  /** Effective scoped discovery evidence; cached details must not authorize a switch. */
  availability?:()=>ModelAvailability;
  requests?:()=>readonly RequestRecord[];
  profileDir?:string;
}

/** RPC can expose custom UI yet decline to mount its factory. Do not load pi-tui in that case. */
export async function openModelBrowser(ctx:ExtensionContext,pi:ExtensionAPI,catalog:Catalog,diff:CatalogDiff|undefined,
  current:(model?:Model)=>boolean,health:(id:string,signal?:AbortSignal)=>Promise<unknown>,store?:LocalStore,signal?:AbortSignal,policy?:ModelPolicyHost,
  options?:ModelBrowserOptions):Promise<boolean> {
  if(!ctx.hasUI || ctx.mode && ctx.mode!=='tui')return false;
  if(signal?.aborted || !current())return true;
  const manager=ctx.sessionManager,owner=manager?.getSessionId?.(),registry=ctx.modelRegistry;
  const credentialGeneration=registry?.authStorage?.credentials?.generation;
  const branch=branchRevision(ctx);
  const dialog=new AbortController();
  const active=signal?AbortSignal.any([signal,dialog.signal]):dialog.signal;
  const live=(model?:Model)=>!active.aborted && ctx.modelRegistry===registry && ctx.sessionManager===manager && owner===manager?.getSessionId?.() &&
    branch===branchRevision(ctx) && registry?.authStorage?.credentials?.generation===credentialGeneration && current(model);
  const available=()=>options?.availability?.()??(options?.canSwitch?.()!==false?'current':'unverified');
  const canSwitch=(model?:Model)=>live(model) && available()==='current' && options?.canSwitch?.(model)!==false &&
    (!model || !modelCoolingDown(ctx,model));
  let mounted=false,policyId:string|undefined;
  try {
    await ctx.ui.custom<void>(async(ui,_theme,_keys,done)=>{
      // pi-tui is supplied by OMP's Bun host; plain Node and RPC must never load it.
      const [{modelBrowser},fitContextWindow]=await Promise.all([import('./model-browser.ts'),contextFitter(ctx,options?.profileDir)]);
      mounted=true;
      if(!live()){done();return;}
      const controls:ModelControlHost={canSwitch,model:()=>ctx.models.current(),
        branch:typeof manager?.getLeafId==='function' && typeof manager.getEntry==='function'?manager:undefined,
        thinking:typeof pi.getThinkingLevel==='function' && typeof pi.setThinkingLevel==='function'?
          {get:()=>pi.getThinkingLevel(),set:value=>pi.setThinkingLevel(value)}:undefined,
        tiers:typeof pi.getServiceTiers==='function' && typeof pi.setServiceTier==='function'?
          {get:()=>pi.getServiceTiers(),set:value=>pi.setServiceTier('openai',value==='clear'?undefined:value)}:undefined};
      return modelBrowser({choices:modelChoices(catalog,diff),rejections:catalog.rejections,size:()=>ui.size(),signal:active,current:live,store,health,
        controls,latestInspection:options?.latestInspection,availability:available,fitContextWindow,
        occupancy:()=>ctx.getContextUsage?.()?.tokens,
        coolingDown:model=>modelCoolingDown(ctx,model),requests:options?.requests,
        registered:includeSpecialty=>localHostModels(ctx,includeSpecialty),idle:()=>!!owner && !!registry && ctx.isIdle?.()===true && !ctx.hasPendingMessages?.(),
        configure:store?.update && policy?id=>{policyId=id;done();}:undefined,
        select:model=>pi.setModel(model),close:done});
    },{overlay:true,signal:active});
    if(policyId && policy && store && live())await editModelPolicy(ctx,policyId,catalog,store,policy,active);
  }catch {
    if(!active.aborted && live())ctx.ui.notify('Could not open the omniroute model browser.','warning');
  }finally{dialog.abort();}
  return mounted || !!signal?.aborted || !current();
}
