import {readFile,writeFile,lstat} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import type {ActionHost} from './command-router.ts';
import {PROVIDER} from './catalog.ts';
import {privateDirectory} from './local-store.ts';

// Original 64px route mark. Tern accepts PNG; the source-only package ships no binary assets.
const logo='iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAMAAACdt4HsAAAAwFBMVEUmXF8AEWVUnJKNtLIuhXoxjYAHKzsILTtSeH1YfIIAf3+Zwr0ILDpU4rwAAADU/fIKMD1Y68IMKTgGKjsPNkJQ17Ti/v4URU0BHS5a8MYAVVXF6+QnS1VIxqgILDo8qJMbWFoodm+kysYmZ2UILDoILTtwl5gILToBOjx6oqE1l4dEanBBtZut1s+649oAAFUAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAADNbLKDAAAAMHRSTlP/Bv////8hef//Av/+/wD//v8SKv///////wP////R//////9Or/+TBv///////wOGSHQhAAAD8klEQVR42p1XiXqjIBDGNGm7u6igKJrEIzUxaY72/d9uB0REIrnma2tq+H+GmWEOFGhZij9edEcOcqmnUciAH7b7ssR3pCz320jtNiII4j0mBD8gsGoXg64mwW9wADh+WAjeR0oJ1KkflQw/JayMOwYk94+f2b6XrWSQGkT4JYmDv5JgGZXkJYIy8gTBMtiz1zRgOwAjDwzwqO2ljA+xRIdgT1y+siUTYnxFdsEvcliwW8JA5AfO1qg5/Zm132//vi4/60EFFGynFWD1vCoSkLOgaEMhqRT40BuNfQDB9QngBT8mNKeU+j4t5LvvNBxk1RPAGVAw4UNeAdrvhFbyOJnJ8DN48oC88mr7hd+jfT+hR2UPg+EyLI9QZOP5LPcNyTe9zVtN8GU40iIAfEITpXxOwYYUac1WCp++OQkA36ufJ9Wm5oxxpr4hX6EmyIhLA9i/2z2Zc8syX9oG6bebYKbwFcvMUBzhw7R1EBC8yOX56WYcyBq/WrfwTGcuDbiyXpMRPI2X3kw/XQQV7fZ344lkOOFpAk6N0HPhcdamzSQBwUcZQQnDt/AiJtF0HBDpwnyekdv4kYFNglqeIOH4Hn6UkzQBwfN8ZAH1sPFW9TIJpA/6u0NwhkU2ur3/+AiFIKC1omPtZRVeLhae15tFdWaTBKy7BrzDn1ZD6A54WEPz3OcOAu1EwJsJzNC/kHf9LgFm8s7InzA8ZWx8TCcBVV4kmbgy4YyzP136INdr7hjxIu8shO2nmYNFurBj1SSQbqTCjUwkLy42Jj/wSZcRjOSSwhEHCx1I0gTdNiaBuWRKA0S1fheZNeAIp/ERCjrK0xZB54Z8k7GuinyKaDCMSHDTJTw+HYkqlqlQYd0VoB/5QJaZz65QVtcxP4LfZ0MKbnsFMnnbIOG5rjPGZ6pSIjB0QZSGrVaw7hJm4bxMvQq+XwMDeoMDrN6QWbKuFbDT+lGmdeo3og9h6zXD+nLXCn/GNzTApFCF5WimD/E770oetTLmdWnra3KxMRVtClWxodSSmxpoM1CaHBtRWBlHi4L2FdcqGYLg3UriyFflXTQpSQFtku5WKN1cZbYIWhyLoS6GBoNSOjQrNEHZVWb0rposuEqVgTK4IBXaeNlk2W0e/FvPbApKi2ai9ZRt3mSj2VRJrz48cv/cuBp2tAx2kymfb46zBMyZJEW14ZOdL3R5gQcE7mabcRDmaJzFy21wcLf7hNxou3sTLtXA8dq8gKN+5Ilfw8uhCcmhbfsa/jCMffGzYxNReDV4wuC4e27yg9n1YI6+v0Gw3WH2GAfD5VZPz3p2Bor3j90D/ih3H/Ew8hvD96+Ypj3vPb4p72r+17D/khrs8UMXv4cAAAAASUVORK5CYII=';

async function exportIcon(agentDir:string) {
  const file=join(await privateDirectory(agentDir,true),'omniroute.png');
  const image=Buffer.from(logo,'base64');
  try {await writeFile(file,image,{flag:'wx',mode:0o600});}
  catch(error){
    if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;
    const info=await lstat(file);
    if(!info.isFile() || info.nlink!==1 || info.size!==image.length || !(await readFile(file)).equals(image))
      throw new Error('An unrelated image already occupies the icon path.');
  }
  return file;
}

export function registerIconCommand({add}:ActionHost,agentDir:string) {
  add('setup icon',{
    description:'Set, export or reset the omniroute icon in the active Tern profile',
    getArgumentCompletions:prefix=>['set','export','reset'].filter(value=>value.startsWith(prefix)).map(value=>({value,label:value})),
    handler:async(args,ctx)=>{
      const action=args.trim()||'set';
      if(!['set','reset','export'].includes(action) || !ctx.hasUI || !ctx.ui.confirm){
        ctx.ui.notify('Usage: /omniroute setup icon [set|reset|export] in interactive OMP.','warning');return;
      }
      const reset=action==='reset';
      const prompt=action==='export'?'Save a copy of the 64px icon in this profile without changing settings?':
        `${reset?'Remove the current provider icon':'Replace the current provider icon with the omniroute mark'} in this profile’s models.yml?`;
      if(!await ctx.ui.confirm(`${PROVIDER} · Provider icon`,prompt,{initialIndex:1}))return;
      try {
        const file=reset?undefined:await exportIcon(agentDir);
        const choose=`In Tern, open /model, select omniroute, then F7 → Set icon${file?` and choose ${file}`:' and reset the icon'}.`;
        if(action==='export'){ctx.ui.notify(choose,'info');return;}
        const configPath=ctx.modelRegistry.modelsConfigPath();
        if(!configPath || resolve(configPath)!==resolve(agentDir,'models.yml')){ctx.ui.notify(choose,'warning');return;}
        // Standalone OMP builds may expose the picker without its configuration subpath.
        const icons=await import('@oh-my-pi/pi-coding-agent/config/provider-icons').catch(()=>undefined);
        if(!icons?.saveProviderIcon){ctx.ui.notify(choose,'info');return;}
        for(const path of [configPath,join(agentDir,'provider-icons')]){
          const stat=await lstat(path).catch(error=>{if(error.code!=='ENOENT')throw error;});
          if(stat?.isSymbolicLink())throw new Error('Refusing a linked icon target');
        }
        await icons.saveProviderIcon(configPath,PROVIDER,file?{kind:'image',path:file}:{kind:'default'});
        ctx.ui.notify(`${PROVIDER} provider icon ${reset?'reset':'saved'}.`,'info');
      }catch{ctx.ui.notify('Could not update the omniroute icon. Check profile permissions or use /model → F7.','warning');}
    },
  });
}
