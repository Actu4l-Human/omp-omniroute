import {generateOpenAIImage,type FetchImpl,type ImageGenerationOptions,type ImageGenerationRequest,type Model} from '@oh-my-pi/pi-ai';
import {ProviderHttpError} from '@oh-my-pi/pi-ai/error';
import {readBoundedBody} from '@oh-my-pi/pi-utils';
import {PROVIDER} from './catalog.ts';
import {MAX_MEDIA_BYTES} from './gateway.ts';
import {validCredential} from './redaction.ts';
import type {ImageGateway} from './session-routing.ts';

class ImagePolicyError extends Error {}

/** The native decoder uses the same fetch for authenticated POSTs and response-selected GETs. */
export async function generateOmniRouteImage(gateway:ImageGateway,model:Model,request:ImageGenerationRequest,options:ImageGenerationOptions){
  const {baseUrl}=gateway;
  if(model.provider!==PROVIDER || model.kind!=='image' || model.api!=='openai-images' || model.baseUrl!==baseUrl){
    throw new ImagePolicyError('OmniRoute image model does not match the configured gateway.');
  }
  const {signal}=options;
  signal?.throwIfAborted();
  const send=options.fetch??fetch;
  const guarded:FetchImpl=async(input,init)=>{
    signal?.throwIfAborted();
    const url=input instanceof Request?input.url:String(input);
    if(init?.method!=='POST' || (url!==`${baseUrl}/images/generations` && url!==`${baseUrl}/images/edits`)){
      throw new ImagePolicyError('OmniRoute requires inline b64_json images. Result downloads are not allowed.');
    }
    const auth=new Headers(init.headers).get('authorization');
    if(!auth?.startsWith('Bearer ') || !validCredential(auth.slice(7)) || auth.includes(',')){
      throw new ImagePolicyError('OmniRoute image credentials unavailable.');
    }
    // Auth can outlive the source, including during a refresh or edit fallback.
    if(!gateway.live())throw new ImagePolicyError('OmniRoute image source is no longer active.');
    const response=await send(url,{...init,redirect:'error',credentials:'omit'});
    const cancel=()=>{void response.body?.cancel().catch(()=>{});};
    if(signal?.aborted){cancel();signal.throwIfAborted();}
    if(response.redirected || response.type==='opaqueredirect' || response.status>=300 && response.status<400 ||
      response.url && response.url!==url){
      cancel();throw new ImagePolicyError('OmniRoute image redirect refused.');
    }
    if(!response.ok){
      // Preserve native credential refresh and the edit client's 404 fallback, not upstream error text.
      cancel();throw new ProviderHttpError(`OmniRoute image request failed (HTTP ${response.status})`,response.status);
    }
    if(Number(response.headers.get('content-length'))>MAX_MEDIA_BYTES){
      cancel();throw new ImagePolicyError('OmniRoute image response exceeds the size limit.');
    }
    const body=await readBoundedBody(response,MAX_MEDIA_BYTES,{signal});
    if(!body)throw new ImagePolicyError('Missing OmniRoute image response.');
    if(body.truncated)throw new ImagePolicyError('OmniRoute image response exceeds the size limit.');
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
    return await (interrupted?Promise.race([work,interrupted.promise]):work);
  }catch(error){
    signal?.throwIfAborted();
    if(error instanceof ImagePolicyError)throw error;
    if(error instanceof ProviderHttpError)throw new ProviderHttpError(`OmniRoute image request failed (HTTP ${error.status})`,error.status);
    throw new ImagePolicyError('OmniRoute image request failed. Check the gateway, credentials and image format.');
  }finally{signal?.removeEventListener('abort',abort);}
}
