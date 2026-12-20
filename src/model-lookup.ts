import type {Catalog,Config} from './catalog.ts';
import {isModelId} from './catalog-row.ts';
import {modelArgument} from './model-argument.ts';
import {asRecord,classifyGatewayError,GatewayError,requestOperation} from './gateway.ts';
import {isPublicModelRow} from './selector-migrations.ts';
import {containsCredential} from './redaction.ts';

export type ModelPresence=
  | {state:'visible';id:string;exact:boolean}
  | {state:'not-visible'}
  | {state:'unchecked';reason:'unsafe-id'|'no-credential'}
  | {state:'unavailable';reason:'unauthorized'|'unreachable'|'unsupported'|'invalid'};

// Match the GET models/<id> transport allowlist, including the reserved health route.
const modelPath=/^(?!health$)[A-Za-z0-9][A-Za-z0-9._:@+()-]{0,199}(?:\/[A-Za-z0-9][A-Za-z0-9._:@+()-]{0,199}){0,5}$/;
export function lookupId(id:string,secrets:readonly (string|undefined)[]):boolean {
  return isModelId(id) && modelPath.test(id) && !containsCredential(id,secrets);
}

export async function fetchModelPresence(config:Config,key:string,id:string,fetchImpl:typeof fetch,envKey?:string,signal?:AbortSignal):Promise<ModelPresence> {
  const secrets=[key,envKey];
  if(!lookupId(id,secrets))return {state:'unchecked',reason:'unsafe-id'};
  try{
    const row=asRecord(await requestOperation(config,key,fetchImpl,`models/${id}`,{method:'GET',maxBytes:256*1024},signal));
    const returned=row?.id;
    // The lookup resolves only exact IDs or their case variants, not aliases.
    if(!row || !isPublicModelRow(row) || typeof returned!=='string' || !lookupId(returned,secrets) ||
     returned.toLowerCase()!==id.toLowerCase())return {state:'unavailable',reason:'invalid'};
    return {state:'visible',id:returned,exact:returned===id};
  }catch(error){
    if(!(error instanceof GatewayError) || error.code==='cancelled')throw error;
    if(error.status===404)return error.serviceCode==='model_not_found'?{state:'not-visible'}:{state:'unavailable',reason:'unsupported'};
    if(error.code==='invalid-json' || error.code==='invalid-shape')return {state:'unavailable',reason:'unsupported'};
    const category=classifyGatewayError(error);
    return {state:'unavailable',reason:category==='unauthorized'||category==='unreachable'?category:'invalid'};
  }
}

const unavailableReasons={
  unauthorized:'the gateway rejected the credentials',
  unreachable:'the gateway was unreachable, timed out or reported a temporary error',
  unsupported:'this gateway has no exact-model lookup route (older OmniRoute)',
  invalid:'the answer was not a model row',
} as const;
const refreshGuidance='Run /omniroute status refresh, then /omniroute model <id>. If it is still missing, the gateway may resolve IDs that its /v1/models listing hides, and the extension maps only listed rows.';

export function absentReport(id:string,presence:ModelPresence,catalog:Catalog,ownsCatalog:boolean,missing:string):Record<string,unknown> {
  if(presence.state==='unchecked' && presence.reason==='unsafe-id')return {
    localCatalog:'absent',gateway:'unchecked',
    message:`This ID contains characters the extension does not send in a gateway URL, so the gateway was not asked. ${missing}`,
  };
  const local={selector:`omniroute/${id}`,localCatalog:'absent'};
  switch(presence.state){
    case 'visible': {
      const stale=ownsCatalog?'':' The cached catalog was discovered with a different credential; refresh it.';
      if(presence.exact)return {
        ...local,gateway:'visible',
        message:'The gateway returned this model for your key, but the last successful discovery did not include it and it is not in the skipped list, so OMNIROUTE_INCLUDE, OMNIROUTE_EXCLUDE and the type or tool filters did not remove it.'+stale,
        guidance:refreshGuidance,
      };
      const canonicalId=presence.id;
      return {
        ...local,gateway:'visible-other-case',canonicalId,
        message:`The gateway matches IDs case-insensitively and resolved this ID to "${canonicalId}". Use that exact ID.${stale}`,
        guidance:ownsCatalog && (catalog.metadata.has(canonicalId)||catalog.rejections.has(canonicalId))?`/omniroute model ${modelArgument(canonicalId)}`:refreshGuidance,
      };
    }
    case 'not-visible':return {
      ...local,gateway:'not-visible',
      message:'The gateway answered model_not_found: this ID is not visible to the current API key. Check the spelling (run /omniroute model with no arguments to browse), or ask the gateway operator whether the key may use it.',
    };
    case 'unchecked':return {
      ...local,gateway:'unchecked',message:`OMP could not resolve an OmniRoute credential, so the gateway was not asked. ${missing}`,
    };
    case 'unavailable':return {
      ...local,gateway:'unchecked',message:`The gateway could not be asked (${unavailableReasons[presence.reason]}). ${missing}`,
    };
  }
}
