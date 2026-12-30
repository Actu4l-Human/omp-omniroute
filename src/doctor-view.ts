import type {DoctorCheck,DoctorReport} from './doctor.ts';
import {redactCredentials,stripDisplayControls} from './redaction.ts';
import {roleDetails} from './roles.ts';
import {moonshotSuccessor,type MigrationReason} from './selector-migrations.ts';

interface DoctorItem {
  label:string;
  value:string;
  state:DoctorCheck['status']|'info';
  details:string[];
}
interface DoctorPage {id:'checks'|'catalog'|'tools'|'roles';rows:DoctorItem[]}
export interface DoctorView {
  bearer:DoctorReport['gateway']['bearer'];
  models?:number;
  errors:number;
  warnings:number;
  pages:DoctorPage[];
}

const migrationLabels:Record<MigrationReason,string>={
  'legacy-stacked-alias':'Legacy stacked alias',
  'retired-claude-web':'Claude Web route retired',
  'retired-copilot-mai-code-1.1-flash':'Copilot MAI Code 1.1 Flash retired',
  'retired-tencent-aistudio-web':'Tencent AI Studio Web retired',
  'retired-tinycms-web':'TinyCMS Web route retired',
  'retired-felo-web':'Felo Web route retired',
  'retired-gemini-cli':'Gemini CLI route retired',
  'retired-qwen-web':'Qwen Web route retired',
  'retired-logfare':'Logfare route retired',
  'retired-cgpt-web':'ChatGPT Web route retired',
  'retired-microsoft-designer-web':'Microsoft Designer Web route retired',
  'retired-megabrain':'MegaBrain route retired',
  'retired-renderhour':'RenderHour route retired',
  'retired-clarifai':'Clarifai route retired',
  'retired-lambda-ai':'Lambda AI route retired',
  'retired-galadriel':'Galadriel route retired',
  'retired-crof':'Crof route retired',
  'retired-playht':'PlayHT route retired',
  'retired-gitlawb-gmi':'GitLawb GMI route retired',
};

const checkNames:Record<string,string>={
  endpoint:'Gateway URL',liveness:'Gateway liveness',models:'Model discovery',authentication:'Bearer key',version:'Deployment version',
  'overrides-file':'Overrides file','overrides-match':'Override matches',health:'Model health',sessions:'Session history',
  'self-usage':'Spend reports',usage:'Stored quota','self-status':'Live quota','codex-ws':'Codex WebSockets',roles:'OMP roles','native-tools':'Tool inventory',
};
const severity={error:0,warning:1,unavailable:2,ok:3};
const labels={error:'Failed',warning:'Review',unavailable:'Unavailable',ok:'Passed'};
const permissions={observed:'Observed',denied:'Denied',rejected:'Rejected','not-found':'Not found',unknown:'Unknown','not-tested':'Not tested'};
const yesNo=(value?:boolean)=>value===undefined?'unknown':value?'yes':'no';
const count=(value?:number)=>value===undefined?'unknown':String(value);
const toolNames=(names?:string[])=>names===undefined?'unknown':names.join(', ')||'none';

/** Only display values cross the UI boundary. The original evidence is still
 * available to the JSON handler; it is neither mutated nor passed to Tern. */
export function doctorView(report:DoctorReport,secrets:readonly (string|undefined)[]):DoctorView {
  const {gateway,checks,native,roles,overrides,health}=report,{catalog,bearer}=gateway;
  const pages:DoctorPage[]=[];
  const clean=(value:string)=>stripDisplayControls(redactCredentials(value,secrets));
  const page=(id:DoctorPage['id'])=>{
    const rows:DoctorItem[]=[];
    pages.push({id,rows});
    return (label:string,value:string,state:DoctorItem['state']='info',details:string[]=[])=>{
      rows.push({label:clean(label),value:clean(value),state,details:details.map(clean)});
    };
  };
  const check=page('checks');
  let errors=0,warnings=0;
  for(const {id,status,message} of [...checks].sort((a,b)=>severity[a.status]-severity[b.status])){
    if(status==='error')errors++;
    if(status==='warning')warnings++;
    const permission=Object.hasOwn(gateway.permissions,id)?gateway.permissions[id as keyof typeof gateway.permissions]:undefined;
    let value=permission?permissions[permission]:labels[status];
    if(id==='authentication')value=bearer;
    if(id==='version' && status==='ok')value=gateway.deploymentVersion??'Not advertised';
    if(id==='models' && catalog)value=`${catalog.rows} rows`;
    if(id==='health' && health)value=`${health.coverage.matched}/${health.coverage.catalog} IDs matched`;
    if(id==='roles' && roles)value=`${roles.assignments.length} assignments`;
    if(id==='native-tools' && native)value=`${count(native.agentTools.active?.length)} active extension tools`;
    check(id==='endpoint' && report.share?'Gateway URL (hidden)':checkNames[id]??'Other check',value,status,[message,
      ...(permission && value!==permissions[permission]?[`Gateway access: ${permissions[permission]}.`]:[])]);
  }
  if(catalog || health || overrides){
    const item=page('catalog');
    if(catalog){
      item('Catalog rows',`${catalog.rows} · ${catalog.uniqueIds} unique IDs`,catalog.unusableRows?'warning':'info',[
        `${catalog.unusableRows} unusable rows. Counts describe the gateway catalog before local filters.`,
        `Completeness: ${catalog.completeness}. Freshness: ${catalog.freshness}.`,
        `Metadata schema: ${catalog.schema??'not reported'}. This is not the deployment version.`,
      ]);
      const declared=Object.entries(catalog.declaredTransports);
      item('Declared transports',`${declared.length} kinds`,'info',[
        ...declared.map(([name,total])=>`${name}: ${total} unique IDs`),
        `${catalog.undeclaredRows} rows without a recognized declaration; ${catalog.inferredChatRows} inferred chat rows.`,
        'A model can support several transports. Counts overlap.',
      ]);
      for(const [key,label] of [['tools','Tools'],['vision','Vision'],['reasoning','Reasoning'],['structuredOutput','Structured output']] as const){
        const {yes,no,unknown}=catalog.declarations[key];
        item(label,`${yes} yes · ${no} no · ${unknown} unknown`,'info',['Gateway declarations only. Missing evidence is not a negative capability.']);
      }
    }
    if(health){
      const {matched,catalog:total,unobserved,healthOnly}=health.coverage;
      item('Health coverage',`${matched} / ${total} IDs`,'info',[
        `${unobserved} unobserved · ${healthOnly} health-only. Missing observations do not prove a model is unhealthy.`,
        `${health.total} observations. An OK reading is not a guarantee of service.`,
        ...Object.entries(health.states).map(([state,total])=>`${state}: ${total}`),
      ]);
    }
    if(overrides){
      const unmatched=overrides.unmatched.length+(overrides.omittedUnmatched??0);
      item('Overrides',`${overrides.matched} matched · ${unmatched} unmatched`,unmatched?'warning':'info',[
        ...overrides.unmatched.map(row=>{
          const kimi=row.suggestedId && moonshotSuccessor(row.id.replace(/^omniroute\//,''))===row.suggestedId;
          return `${row.id}${row.reason?' · '+migrationLabels[row.reason]:''}`+
            (row.suggestedId?` · ${kimi?'Suggested Kimi API ID':'Suggested'}: ${row.suggestedId}`:'');
        }),
        ...(overrides.omittedUnmatched?[`${overrides.omittedUnmatched} additional IDs omitted.`]:[]),
        'Use exact gateway IDs. Suggestions have not been applied.',
      ]);
    }
  }
  if(native){
    const item=page('tools'),{tools,agentTools,attachments}=native;
    for(const [id,label] of [['tts','Speech'],['generate_image','Image generation']] as const){
      const tool=tools[id];
      const state=tool.enabled===false?'Disabled':tool.registered===false?'Not registered':tool.active===true?'Active':tool.active===false?'Inactive':'Unknown';
      item(label,state,'info',[
        `${tool.setting}: ${yesNo(tool.enabled)}. Matching models: ${count(tool.discovered)}.`,
        `${tool.tool??'eval'} · registered: ${yesNo(tool.registered)} · active: ${yesNo(tool.active)}.`,
        `Role ${tool.role} · assigned: ${yesNo(tool.assigned)} · resolved to omniroute: ${yesNo(tool.resolved)}.`,
        ...(tool.guidance?[tool.guidance]:[]),
      ]);
    }
    item('Video reader',`Active: ${yesNo(tools.video_read.active)}`,'info',[
      `video_read · registered: ${yesNo(tools.video_read.registered)} · selected route supports it: ${yesNo(tools.video_read.supported)}.`,
    ]);
    item('Attachment inputs',`Images on wire: ${yesNo(attachments.images)} · audio: ${yesNo(attachments.audio)}`,'info',[
      attachments.declaredImages && attachments.images===false?'Images are declared but OMP omits them on this route.':
        `Images declared: ${yesNo(attachments.declaredImages)}. Gateway acceptance was not tested.`,
      `Video reading: ${yesNo(attachments.videoRead)}.`,attachments.guidance,
    ]);
    item('Agent tools',`${agentTools.mode} · ${count(agentTools.active?.length)} active`,'info',[
      `Registered: ${toolNames(agentTools.registered)}.`,
      `Active: ${toolNames(agentTools.active)}.`,
      'Registration and activation are separate from permission to run an operation.',
    ]);
    item('Usage scope',native.usageScope);
  }
  if(roles){
    const item=page('roles'),{current,preset}=roles;
    item('Settings',roles.settings,roles.settings==='unavailable'?'unavailable':'info',[
      `Local catalog: ${roles.localCatalog}. A configured selector does not prove access.`,
      ...(preset?[`Preset: ${preset.name??'unnamed'} · ${preset.state} · ${preset.source??'source unknown'}.`]:[]),
      ...(roles.omittedRoles || roles.omittedRoleInputs?['Additional roles were omitted.']:[]),
      'Use /omniroute route roles to compare candidates or review edits.',
    ]);
    if(current)item('Selected model',`${current.provider}/${current.id}`,current.issues.length?'warning':'info',current.issues);
    for(const row of roles.assignments){
      const attention=row.presetOverride==='shadowed' || row.selectors.some(selector=>selector.issues.length);
      item(row.role,row.resolved?`${row.resolved.provider}/${row.resolved.id}`:row.resolution==='other-provider'?'Another provider':'Not resolved',
        attention?'warning':'info',[`Source: ${row.source??'unknown'}.${row.presetOverride?` Preset edit: ${row.presetOverride}.`:''}`,...roleDetails(row)]);
    }
  }
  return {bearer,errors,warnings,models:report.modelCount,pages};
}
