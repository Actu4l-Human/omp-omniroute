import {expect,test} from 'bun:test';
import {createHash} from 'node:crypto';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {ExtensionAPI,ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import type {UiNode} from '@oh-my-pi/pi-tui';
import {getBlob} from '@oh-my-pi/pi-tui/native/blobs';
import {createTestTerminal} from '@oh-my-pi/pi-tui/testing/terminal';
import type {Operation} from '../src/operations.ts';
import {createReceipts,receiptArtifact} from '../src/receipts.ts';

// One structurally valid MP4 signature is sufficient here to exercise the
// receipt's view. Video container validation already belongs to saveVideo.
const mp4=Buffer.from('00000018667479706d703432','hex');
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGM4EZDHAAAE8QGHteX2zwAAAABJRU5ErkJggg==','base64');

for(const {name,media,mime,operation} of [
  {name:'clip.mp4',media:mp4,mime:'video/mp4',operation:'video'},
  {name:'still.png',media:png,mime:'image/png',operation:'image'},
] as const)test(`${operation} preview closes without asking, and review adds only an inert draft reference`,async()=>{
  const cwd=await mkdtemp(join(tmpdir(),'omniroute-native-receipts-'));
  try {
    await writeFile(join(cwd,name),media);
    const life=new AbortController(),receipts=createReceipts({on:()=>{}} as Pick<ExtensionAPI,'on'>);
    let key='escape',confirmations=0;
    const pasted:string[]=[];
    const size=()=>({columns:84,rows:25});
    const ctx={cwd,hasUI:true,mode:'tui',isIdle:()=>true,ui:{supportsEditor:true,getEditorText:()=>'',
      searchSelect:async()=>0,confirm:async()=>{confirmations++;return true;},pasteToEditor:(text:string)=>pasted.push(text),
      custom:async(factory:(host:{size:typeof size},theme:undefined,keys:undefined,done:(value:boolean)=>void)=>UiNode)=>{
        let result:boolean|undefined;
        const overlay=factory({size},undefined,undefined,value=>{result=value;});
        const terminal=createTestTerminal(()=>({layer:overlay}),size());
        try {
          terminal.focus(overlay);terminal.render();
          const screen=terminal.screen().join('\n');
          expect(screen).toContain(`Verified ${mime}`);
          expect(screen).toContain(`./${name}`);
          expect(screen).not.toContain(cwd);
          if(operation==='image'){
            const image=overlay.children().find(child=>child.kind==='image')?.props();
            const blob=image && 'blob' in image?image.blob:undefined;
            expect(typeof blob).toBe('string');
            expect(getBlob(String(blob))?.mime).toBe('image/png');
          }
          terminal.press(key);
          return result;
        } finally {terminal.dispose();}
      },
    }} as unknown as ExtensionContext;
    const op={ctx,signal:life.signal,receiptLifetime:life.signal,activityScope:'fixture-owner',current:()=>true,
      hasSecret:()=>false,report:async()=>{throw new Error('Expected native preview');},notify:()=>{},
    } as unknown as Operation & {receiptLifetime:AbortSignal};
    const artifact=receiptArtifact(name,{size:media.length,digest:createHash('sha256').update(media).digest('hex')});
    expect(artifact).toBeDefined();
    receipts.record(op,{operation,artifact});
    await receipts.command.run(op,'');
    expect(confirmations).toBe(0);
    key='i';
    await receipts.command.run(op,'');
    expect(confirmations).toBe(1);
    expect(pasted).toEqual([`Local ${operation} artifact: \`./${name}\``]);
  } finally {await rm(cwd,{force:true,recursive:true});}
});
