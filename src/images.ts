import {generateOpenAIImage,type FetchImpl,type ImageGenerationOptions,type ImageGenerationRequest,type Model} from '@oh-my-pi/pi-ai';
import {ProviderHttpError} from '@oh-my-pi/pi-ai/error';
import {readBoundedBody} from '@oh-my-pi/pi-utils';
import {PROVIDER} from './catalog.ts';
import {applyReportedCost} from './cost.ts';
import {asRecord,MAX_MEDIA_BYTES,specialtyPermissionMessage} from './gateway.ts';
import {mediaBill} from './media-billing.ts';
import {LEONARDO_IMAGE_REF_PATTERN,requiresImageEdit} from './media-descriptors.ts';
import {containsCredential,validCredential} from './redaction.ts';
import type {ImageGateway} from './session-routing.ts';

class ImagePolicyError extends Error {}
class ImageGatewayError extends ProviderHttpError {
  constructor(status:number){
    super(specialtyPermissionMessage(status,'model')??`OmniRoute image request failed (HTTP ${status})`,status);
  }
}

/** The native decoder uses the same fetch for authenticated POSTs and response-selected GETs. */
export async function generateOmniRouteImage(gateway:ImageGateway,model:Model,request:ImageGenerationRequest,options:ImageGenerationOptions){
  const {baseUrl}=gateway;
  if(model.provider!==PROVIDER || model.kind!=='image' || model.api!=='openai-images' || model.baseUrl!==baseUrl){
    throw new ImagePolicyError('OmniRoute image model does not match the configured gateway.');
  }
  const {signal}=options;
  signal?.throwIfAborted();
  const count=request.count??1;
  if(!Number.isInteger(count) || count<1 || count>10)throw new ImagePolicyError('OmniRoute image count must be an integer from 1 to 10.');
  const id=model.requestModelId??model.id;
  const extraBody=(model as Model<'openai-images'>).compat?.extraBody;
  if(extraBody && Object.hasOwn(extraBody,'model') && extraBody.model!==id)
    throw new ImagePolicyError('OmniRoute does not allow a conflicting image model override in extraBody.');
  if(extraBody && Object.hasOwn(extraBody,'mask'))
    throw new ImagePolicyError('OmniRoute does not allow a mask in extraBody. Use /omniroute media edit with a built-in OpenAI GPT Image model.');
  const editing=!!request.inputImages?.length,editOnly=requiresImageEdit(id);
  if(!editing && editOnly)throw new ImagePolicyError('This OpenRouter model requires a reference image. Use an image edit instead.');
  // OMP defaults missing input metadata to text. Only the selected owner's explicit declaration rules out edits.
  function checkEdit(){
    if(editing && gateway.imageTextOnly?.(id))throw new ImagePolicyError('This OpenRouter model accepts text only. Choose a model that accepts reference images.');
  }
  checkEdit();
  const send=options.fetch??fetch;
  let bill:number|null|undefined,refs:string[]|undefined;
  const guarded:FetchImpl=async(input,init)=>{
    signal?.throwIfAborted();
    const url=input instanceof Request?input.url:String(input);
    if(init?.method!=='POST' || (url!==`${baseUrl}/images/generations` && url!==`${baseUrl}/images/edits`)){
      throw new ImagePolicyError('OmniRoute requires inline b64_json images. Result downloads are not allowed.');
    }
    // The SDK can also catch a 404 thrown by a resolver or injected fetch before we see a response.
    if(editOnly && url===`${baseUrl}/images/generations`)throw new ImagePolicyError('An edit-only model cannot fall back to generation.');
    const auth=new Headers(init.headers).get('authorization');
    const bearerKey=auth?.startsWith('Bearer ')?auth.slice(7):undefined;
    if(!validCredential(bearerKey) || auth?.includes(',')){
      throw new ImagePolicyError('OmniRoute image credentials unavailable.');
    }
    // Auth can outlive the source, including during a refresh or edit fallback.
    if(!gateway.live())throw new ImagePolicyError('OmniRoute image source is no longer active.');
    checkEdit();
    const response=await send(url,{...init,redirect:'error',credentials:'omit'});
    const cancel=()=>{void response.body?.cancel().catch(()=>{});};
    if(signal?.aborted){cancel();signal.throwIfAborted();}
    if(response.redirected || response.type==='opaqueredirect' || response.status>=300 && response.status<400 ||
      response.url && response.url!==url){
      cancel();throw new ImagePolicyError('OmniRoute image redirect refused.');
    }
    if(!response.ok){
      cancel();
      // OMP retries ProviderHttpError(404) on /images/generations, which cannot serve edit-only IDs.
      if(editOnly && response.status===404)throw new ImagePolicyError('OmniRoute image edit failed (HTTP 404). This model cannot fall back to generation.');
      throw new ImageGatewayError(response.status);
    }
    if(Number(response.headers.get('content-length'))>MAX_MEDIA_BYTES){
      cancel();throw new ImagePolicyError('OmniRoute image response exceeds the size limit.');
    }
    const body=await readBoundedBody(response,MAX_MEDIA_BYTES,{signal});
    if(!body)throw new ImagePolicyError('Missing OmniRoute image response.');
    if(body.truncated)throw new ImagePolicyError('OmniRoute image response exceeds the size limit.');
    bill=mediaBill(response.headers);
    if(/^leonardo\//i.test(id)){
      try{
        const data=asRecord(JSON.parse(new TextDecoder().decode(body.bytes)))?.data;
        if(Array.isArray(data)){
          const credentials=[bearerKey];
          for(const item of data){
            const ref=asRecord(item)?.omniroute_image_ref;
            if(typeof ref!=='string' || !LEONARDO_IMAGE_REF_PATTERN.test(ref) || refs?.includes(ref) ||
              containsCredential(ref,credentials))continue;
            (refs??=[]).push(ref);
            if(refs.length===count)break;
          }
        }
      }catch{ /* The SDK owns response decoding and its errors. */ }
    }
    // pi-utils returns a view into its own ordinary ArrayBuffer, typed as ArrayBufferLike.
    const bytes=body.bytes as Uint8Array<ArrayBuffer>;
    return new Response(bytes);
  };
  // A credential resolver or custom fetch can ignore cancellation and settle late.
  const interrupted=signal?Promise.withResolvers<never>():undefined;
  const abort=()=>interrupted?.reject(signal?.reason);
  signal?.addEventListener('abort',abort,{once:true});
  try{
    const work=generateOpenAIImage(model,request,{...options,fetch:guarded});
    const result=await (interrupted?Promise.race([work,interrupted.promise]):work);
    // OMP resizes every returned image concurrently and saves each one.
    if(result.images.length>count)throw new ImagePolicyError('OmniRoute returned more images than requested. Check charges before retrying.');
    // OMP may have a body-only total with no component prices. Discard that
    // allocation when the header owns the price, including the unknown case.
    if(bill!==undefined)applyReportedCost(result.usage.cost,bill??0);
    if(refs?.length){
      const note=refs.map(ref=>`Leonardo image_ref: ${ref} (reuse via /omniroute media edit ${id} <output> --image-ref ${ref} -- <prompt>)`).join('\n');
      result.text=result.text?`${result.text}\n${note}`:note;
    }
    return result;
  }catch(error){
    signal?.throwIfAborted();
    if(error instanceof ImagePolicyError || error instanceof ImageGatewayError)throw error;
    if(error instanceof ProviderHttpError)throw new ImageGatewayError(error.status);
    throw new ImagePolicyError('OmniRoute image request failed. Check the gateway, credentials and image format.');
  }finally{signal?.removeEventListener('abort',abort);}
}
