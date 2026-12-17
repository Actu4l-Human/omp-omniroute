import type {ExtensionAPI,ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import type {NativeAction} from './native-api.ts';

type Mode='all'|'read'|'none';
export function toolMode(ctx:ExtensionContext,connected:boolean,blocked:boolean,planning=ctx.sessionModes?.getState().plan.status==='active'):Mode{
  if(!connected || ctx.models?.current?.()?.supportsTools===false)return 'none';
  return blocked || !ctx.hasUI || ctx.mode!=='tui' || ctx.agent?.kind!=='main' || planning?'read':'all';
}

/** OMP supplies the full enabled set, including discoverable commands. Never
 * build a replacement from the registry: that would undo --tools exclusions. */
export class ToolVisibility {
  readonly #api:ExtensionAPI;
  readonly #owned:Map<string,NativeAction['access']>;
  readonly #hidden=new Set<string>();
  #pending=Promise.resolve();
  #revision=0;
  constructor(api:ExtensionAPI,actions:readonly Pick<NativeAction,'name'|'access'>[]){
    this.#api=api;
    this.#owned=new Map(actions.map(({name,access})=>[name,access]));
  }
  update(mode:Mode){
    const revision=++this.#revision;
    return this.#pending=this.#pending.then(async()=>{
      if(revision!==this.#revision)return;
      const enabled=this.#api.getActiveTools();
      // OMP can restore its own saved tool list on leaving plan mode. Once
      // restored externally a subsequent removal belongs to the user.
      for(const name of enabled)this.#hidden.delete(name);
      const visible=(name:string)=>mode==='all'||mode==='read'&&this.#owned.get(name)!=='paid';
      const remove=enabled.filter(name=>this.#owned.has(name)&&!visible(name));
      const add=[...this.#hidden].filter(visible);
      if(!remove.length && !add.length)return;
      const next=enabled.filter(name=>!this.#owned.has(name)||visible(name));
      await this.#api.setActiveTools(next.concat(add));
      for(const name of remove)this.#hidden.add(name);
      for(const name of add)this.#hidden.delete(name);
    }).catch(()=>{
      // A constrained host can refuse list changes. No permission is conferred
      // by visibility: the operation validates the live session again at use.
    });
  }
}
