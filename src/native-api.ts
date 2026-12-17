import type {Operation,OperationReport} from './operations.ts';

export const nativeTextLimit=8192;

export interface NativeField {
  type:'string'|'number'|'integer'|'boolean'|'strings'|'integers';
  description:string;
  optional?:boolean;
  enum?:readonly string[];
  min?:number;
  max?:number;
}
export interface NativeAction {
  name:string;
  label:string;
  description:string;
  fields:Record<string,NativeField>;
  access:'local'|'metadata'|'paid';
  background?:boolean;
  run:(op:Operation,input:Record<string,unknown>)=>Promise<void>;
}

/** Supplied only by the host tool adapter, never deserialized from model arguments. */
export interface NativeCall {
  access:NativeAction['access'];
  proposal:string;
  notify(message:string,level:'info'|'warning'|'error'):void;
  report(report:OperationReport):void;
  progress(stage:string):void;
  queued(id:string):void;
  charge(usd:number):void;
}
