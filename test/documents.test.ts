import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {crc32,deflateSync} from 'node:zlib';
import {documentActions,documentCommands} from '../src/documents.ts';
import {asRecord,requestOperation,type OperationOptions} from '../src/gateway.ts';
import {reserveOperationOutput,saveOperationFile} from '../src/operation-files.ts';
import type {Operation,OperationReport} from '../src/operations.ts';
import type {ResultCardDetails} from '../src/result-cards.ts';

const ocr=documentCommands.find(({name})=>name==='media ocr')!.run;
const upscale=documentCommands.find(({name})=>name==='media upscale')!.run;
const pngMagic=Buffer.from('89504e470d0a1a0a','hex');
function pngChunk(name:string,data=Buffer.alloc(0)){
  const buf=Buffer.alloc(data.length+12);
  buf.writeUInt32BE(data.length);
  buf.write(name,4);
  data.copy(buf,8);
  buf.writeUInt32BE(crc32(buf.subarray(4,-4)),buf.length-4);
  return buf;
}
const png=Buffer.concat([pngMagic,
  pngChunk('IHDR',Buffer.from([0,0,0,1,0,0,0,1,8,2,0,0,0])),
  pngChunk('IDAT',deflateSync(Buffer.from([0,255,0,0]))),pngChunk('IEND')]);
const webp=Buffer.from('UklGRjYAAABXRUJQVlA4ICoAAABwAQCdASoBAAEAAUAmJaACdAFAAAD+3FFB8XL/+oM//1Bn/+oM/TwAAAA=','base64');
const jpeg=Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/9oACAEBAAA/ACv/2Q==','base64');
function fourPagePdf(){
  let body='%PDF-1.4\n';
  const offsets=['0000000000 65535 f \n'];
  const page='<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << >> >>';
  const objects=['<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Kids [3 0 R 4 0 R 5 0 R 6 0 R] /Count 4 >>',page,page,page,page];
  for(const [i,object] of objects.entries()){
    offsets.push(`${String(body.length).padStart(10,'0')} 00000 n \n`);
    body+=`${i+1} 0 obj\n${object}\nendobj\n`;
  }
  return Buffer.from(`${body}xref\n0 7\n${offsets.join('')}trailer\n<< /Size 7 /Root 1 0 R >>\nstartxref\n${body.length}\n%%EOF\n`);
}
const pdf=fourPagePdf();

function officeFixture(){
  const files:Buffer[]=[],directory:Buffer[]=[];
  let offset=0,size=0;
  const parts=[
    ['[Content_Types].xml','<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'],
    ['_rels/.rels','<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'],
    ['word/document.xml','<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Fixture</w:t></w:r></w:p></w:body></w:document>'],
  ];
  for(const [name,xml] of parts){
    const contents=Buffer.from(xml),local=Buffer.alloc(30+name.length),entry=Buffer.alloc(46+name.length);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20,4);
    local.writeUInt32LE(crc32(contents),14);
    local.writeUInt32LE(contents.length,18);
    local.writeUInt32LE(contents.length,22);
    local.writeUInt16LE(name.length,26);
    local.write(name,30);
    entry.writeUInt32LE(0x02014b50);
    entry.writeUInt16LE(20,4);
    local.copy(entry,6,4,28);
    entry.writeUInt32LE(offset,42);
    entry.write(name,46);
    offset+=local.length+contents.length;
    size+=entry.length;
    files.push(local,contents);
    directory.push(entry);
  }
  const end=Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(parts.length,8);
  end.writeUInt16LE(parts.length,10);
  end.writeUInt32LE(size,12);
  end.writeUInt32LE(offset,16);
  return Buffer.concat([...files,...directory,end]);
}
const upscaleRow=(id:string,owned_by:string,factors:number[],supports_prompt=false,supports_creativity=false,prompt_required=false)=>({
  id,object:'model',owned_by,type:'image',subtype:'upscale',factors,supports_prompt,supports_creativity,prompt_required,
  name:id,input_modalities:['image'],output_modalities:['image'],
});
const list={object:'list',data:[
  upscaleRow('stability-ai/fast','stability-ai',[4]),
  upscaleRow('stability-ai/creative','stability-ai',[4],true,true,true),
  upscaleRow('topaz/topaz-enhance','topaz',[2,4]),
  upscaleRow('firefly/topaz-bloom','adobe-firefly',[2,4],false,true),
  upscaleRow('stx/ideogram/upscale','syntx',[2,4],true),
]};
const inline={created:1,data:[{b64_json:png.toString('base64')}],upscale:{factor:4}};

function fixture(request:(path:string,options?:OperationOptions)=>Promise<unknown>,overrides:Partial<Operation>={}){
  const events:string[]=[],saved=new Map<string,string|Uint8Array>(),reports:OperationReport[]=[];
  const notifications:string[]=[];
  const config={baseUrl:'https://gateway.example/mounted/proxy/v1',include:[],exclude:[],timeoutMs:5000,media:true};
  const op={
    config,catalog:{metadata:new Map()},signal:new AbortController().signal,current:()=>true,ctx:{mode:'print',hasUI:false},
    hasSecret:(s:string)=>s.includes('private-fixture-credential'),
    safe:(v:unknown)=>typeof v==='string'?v:'',notify:(text:string)=>notifications.push(text),
    choose:async()=>undefined,input:async()=>undefined,
    report:async (report:OperationReport)=>{reports.push(report);},
    read:async (name:string)=>{events.push(`read:${name}`);return name.endsWith('.pdf')?pdf:png;},
    checkOutput:async (name:string)=>{events.push(`check:${name}`);},
    confirm:async (title:string,about:string,requests=1)=>{
      assert.equal(requests,1);
      assert.match(about,/gateway\.example/);
      if(title==='List upscale models?')events.push('approve-list');
      else{
        assert.match(about,/cost|charge/i);
        events.push(`approve:${about}`);
      }
      return true;
    },
    request:async (path:string,opts?:OperationOptions)=>{events.push(`${opts?.method??'GET'}:${path}`);return request(path,opts);},
    save:async (name:string,data:string|Uint8Array)=>{events.push(`save:${name}`);saved.set(name,data);},
    ...overrides,
  } as Operation;
  return {op,events,saved,reports,notifications};
}

function withWorkingUI({op,events}:{op:Operation;events:string[]}){
  Object.assign(op,{ctx:{mode:'tui',hasUI:true,sessionManager:{getSessionId:()=>'document-session'},ui:{
    setWorkingMessage:(value?:string)=>events.push(`working:${value??'clear'}`),
    setStatus:(key:string,value?:string)=>events.push(`status:${key}:${value??'clear'}`),
  }}});
}

function operationEvents(events:string[]){
  return events.map(event=>event.startsWith('approve:')?'approve':event);
}

function captureCards(f:{op:Operation;saved:ReadonlyMap<string,string|Uint8Array>},delivered=true,onDelivery?:()=>void){
  const cards:ResultCardDetails[]=[];
  f.op.resultCard=async details=>{
    assert.ok(f.saved.has(details.path?.slice(2)??''),'the artifact must be saved before card delivery');
    onDelivery?.();
    cards.push(details);
    return delivered;
  };
  return cards;
}

function assertSavedCard(cards:ResultCardDetails[],expected:ResultCardDetails){
  assert.equal(cards.length,1);
  const {elapsedMs,...card}=cards[0];
  assert.ok(typeof elapsedMs==='number' && Number.isSafeInteger(elapsedMs) && elapsedMs>=0);
  assert.deepEqual(card,expected);
}

test('OCR sends the selected local PDF and zero-based page set under the mounted v1 path',async()=>{
  const paths:string[]=[];
  const fetcher:typeof fetch=async (url,init)=>{
    paths.push(String(url));
    assert.equal(init?.method,'POST');
    assert.deepEqual(JSON.parse(String(init.body)),{
      model:'mistral/mistral-ocr-2512',
      document:{type:'document_url',document_url:`data:application/pdf;base64,${pdf.toString('base64')}`},
      include_image_base64:false,pages:[0,2,3],
    });
    return Response.json({model:'mistral-ocr-2512',pages:[{index:3,markdown:'Last'},{index:0,markdown:'# First'},
      {index:2,markdown:'Middle  \nline break',image_base64:'must not be saved'}],usage_info:{pages_processed:3}});
  };
  const f=fixture((path,options)=>requestOperation(f.op.config,'fixture-bearer',fetcher,path,options));
  const cards=captureCards(f);
  await ocr(f.op,'mistral/mistral-ocr-2512 "scans/multi page.pdf" extracted.md --pages 0,2-3');
  assert.deepEqual(paths,['https://gateway.example/mounted/proxy/v1/ocr']);
  assert.equal(f.saved.get('extracted.md'),'# First\n\nMiddle  \nline break\n\nLast\n');
  assert.ok(f.events.indexOf('check:extracted.md')<f.events.findIndex(e=>e.startsWith('approve:')));
  const disclosure=f.events.find(e=>e.startsWith('approve:'))!;
  assert.match(disclosure,/scans\/multi page\.pdf/);
  assert.match(disclosure,/3 selected pages/);
  assert.match(disclosure,/mistral\/mistral-ocr-2512/);
  assert.match(disclosure,/extracted\.md/);
  assertSavedCard(cards,{kind:'ocr',status:'completed',modelId:'mistral/mistral-ocr-2512',path:'./extracted.md',
    bytes:Buffer.byteLength('# First\n\nMiddle  \nline break\n\nLast\n')});
  assert.deepEqual(f.notifications,[]);
});

test('upscale uses GET capability metadata and submits one fully disclosed inline image',async()=>{
  const paths:string[]=[];
  const fetcher:typeof fetch=async (url,init)=>{
    paths.push(`${init?.method??'GET'} ${String(url)}`);
    if(init?.method==='GET')return Response.json(list);
    assert.deepEqual(JSON.parse(String(init?.body)),{
      model:'stability-ai/creative',image:`data:image/png;base64,${png.toString('base64')}`,
      response_format:'b64_json',output_format:'png',factor:4,creativity:45,prompt:'printed line art',
    });
    return Response.json(inline);
  };
  const f=fixture((path,options)=>requestOperation(f.op.config,'fixture-bearer',fetcher,path,options));
  withWorkingUI(f);
  const cards=captureCards(f,true,()=>f.events.push('card'));
  await upscale(f.op,'stability-ai/creative scan.png enlarged.png --factor 4 --creativity 45 -- printed line art');
  assert.deepEqual(paths,['GET https://gateway.example/mounted/proxy/v1/images/upscale','POST https://gateway.example/mounted/proxy/v1/images/upscale']);
  assert.deepEqual(f.saved.get('enlarged.png'),png);
  assertSavedCard(cards,{kind:'upscale',status:'completed',modelId:'stability-ai/creative',path:'./enlarged.png',bytes:png.length});
  assert.deepEqual(f.notifications,[]);
  const disclosure=f.events.find(e=>e.startsWith('approve:'))!;
  assert.match(disclosure,/guidance prompt/);
  assert.match(disclosure,/4x/);
  assert.match(disclosure,/scan\.png/);
  assert.match(disclosure,/enlarged\.png/);
  assert.ok(!disclosure.includes('printed line art'));
  assert.deepEqual(operationEvents(f.events),['approve-list','GET:images/upscale','check:enlarged.png','read:scan.png','approve',
    'working:OmniRoute: Image upscale …','status:omniroute-foreground:OmniRoute: Image upscale …','POST:images/upscale',
    'save:enlarged.png','working:clear','status:omniroute-foreground:clear','card']);
});

test('no-argument upscale can select an inline-capable nested alias without guessing a model',async()=>{
  const f=fixture(async(_path,options)=>options?.method==='POST'?inline:list,{
    choose:async (_label,choices)=>{
      assert.ok(choices.includes('stx/ideogram/upscale'));
      assert.ok(!choices.some(id=>id.startsWith('firefly/')));
      return 'stx/ideogram/upscale';
    },
    input:async label=>label.startsWith('Input')?'scan.png':'enlarged.png',
  });
  await upscale(f.op,'');
  assert.deepEqual(f.saved.get('enlarged.png'),png);
});

test('OCR sends an Office document only to a model that supports the specific Office format',async()=>{
  const docx=officeFixture();
  const supported=fixture(async (path,options)=>{
    assert.equal(path,'ocr');
    assert.deepEqual(options?.body,{
      model:'azure-document-intelligence/prebuilt-read',document:{type:'document_url',
        document_url:`data:application/vnd.openxmlformats-officedocument.wordprocessingml.document;base64,${docx.toString('base64')}`},
    });
    return {pages:[{index:0,markdown:'Office content'}],model:'prebuilt-read',usage_info:{pages_processed:1}};
  },{read:async()=>docx});
  await ocr(supported.op,'azure-document-intelligence/prebuilt-read notes.docx output.txt');
  assert.equal(supported.saved.get('output.txt'),'Office content\n');
  const invalid=fixture(async()=>assert.fail('must not upload mislabeled Office input'),{read:async()=>docx});
  await ocr(invalid.op,'azure-document-intelligence/prebuilt-read notes.xlsx output.txt');
  assert.equal(invalid.saved.size,0);
  assert.ok(!invalid.events.some(event=>event.startsWith('approve:')));
});

test('upscale saves valid JPEG and WebP containers in their requested formats',async()=>{
  for(const [extension,format,bytes] of [['jpg','jpeg',jpeg],['webp','webp',webp]] as const){
    const f=fixture(async(_path,options)=>{
      if(options?.method!=='POST')return list;
      assert.deepEqual(options.body,{
        model:'topaz/topaz-enhance',image:`data:image/${format};base64,${bytes.toString('base64')}`,
        response_format:'b64_json',output_format:format,factor:2,
      });
      return {created:1,data:[{b64_json:bytes.toString('base64')}]};
    },{read:async()=>bytes});
    await upscale(f.op,`topaz/topaz-enhance source.${extension} result.${extension}`);
    assert.deepEqual(f.saved.get(`result.${extension}`),bytes);
  }
});

test('cancelling either interactive upload never submits or creates an output',async()=>{
  for(const [command,args] of [[ocr,'mistral/mistral-ocr-latest source.png result.md'],[upscale,'topaz/topaz-enhance source.png result.png']] as const){
    const f=fixture(async (_path,options)=>{assert.notEqual(options?.method,'POST');return list;},{
      confirm:async title=>title==='List upscale models?',
    });
    withWorkingUI(f);
    await command(f.op,args);
    assert.equal(f.saved.size,0);
    assert.ok(!f.events.some(event=>/^(working|status):/.test(event)));
  }
  const f=fixture(async()=>list,{choose:async()=>undefined});
  await upscale(f.op,'');
  assert.deepEqual(f.events,['approve-list','GET:images/upscale']);
});

test('unsafe paths, inappropriate models or formats and unhandled provider options never upload',async()=>{
  const invalid=[
    [ocr,'mistral/mistral-ocr-2512 https://remote.example/scan.pdf out.md'],
    [ocr,'mistral/mistral-ocr-2512 ../private.pdf out.md'],
    [ocr,'mistral/mistral-ocr-2512 source.pdf ../out.md'],
    [ocr,'mistral/mistral-ocr-2512 source.pdf out.html'],
    [ocr,'mistral/mistral-ocr-2512 source.pdf out.md --pages 1,1'],
    [ocr,'mistral/mistral-ocr-2512 source.pdf out.md --combo my-ocr-combo'],
    [ocr,'vertex-deepseek-ocr/deployed-ocr source.pdf result.md'],
    [ocr,'vertex-deepseek-ocr/deepseek-ocr-maas source.png result.md'],
    [ocr,'azure-document-intelligence/prebuilt-read source.pdf result.md --pages 0'],
    [ocr,'chat-model source.png result.md'],
    [upscale,'firefly/topaz-bloom source.png result.png'],
    [upscale,'topaz/topaz-enhance source.png result.jpg --format webp'],
    [upscale,'stability-ai/fast source.png result.png --factor 2'],
    [upscale,'stability-ai/fast source.png result.png --creativity 20'],
    [upscale,'stability-ai/creative source.png result.png'],
    [upscale,'stability-ai/creative source.png result.png -- private-fixture-credential'],
  ] as const;
  for(const [command,args] of invalid){
    const f=fixture(async(_path,options)=>{assert.notEqual(options?.method,'POST');return list;});
    await command(f.op,args);
    assert.ok(f.notifications.length>0,args);
    assert.ok(!f.events.some(e=>e.startsWith('read:')||e.startsWith('approve:')),args);
    assert.equal(f.saved.size,0,args);
    assert.ok(f.notifications.every(n=>!n.includes('private-fixture-credential')));
  }
});

test('upscale rejects duplicate and non-upscale catalog IDs without uploading',async()=>{
  const model='topaz/topaz-enhance';
  const row=upscaleRow(model,'topaz',[2,4]);
  for(const data of [[row,{...row,factors:[4]}],[{...row,subtype:'generation'}],[{...row,owned_by:'stability-ai'}]]){
    const f=fixture(async(_path,options)=>{assert.notEqual(options?.method,'POST');return {object:'list',data};});
    await upscale(f.op,`${model} scan.png output.png`);
    assert.deepEqual(f.events,['approve-list','GET:images/upscale']);
    assert.equal(f.saved.size,0);
  }
});

test('upscale does not retry an inconclusive paid request',async()=>{
  const f=fixture(async(_path,options)=>{
    if(options?.method==='POST')throw new Error('connection interrupted');
    return list;
  });
  await assert.rejects(upscale(f.op,'topaz/topaz-enhance source.png out.png'),/connection interrupted/);
  assert.equal(f.events.filter(e=>e==='POST:images/upscale').length,1);
  assert.equal(f.saved.size,0);
});

test('local signature mismatch and an occupied output fail before paid work',async()=>{
  const mismatch=fixture(async()=>assert.fail('must not upload'),{read:async()=>png});
  await ocr(mismatch.op,'mistral/mistral-ocr-2512 disguised.pdf result.md');
  assert.equal(mismatch.saved.size,0);
  assert.ok(!mismatch.events.some(e=>e.startsWith('approve:')));
  const conflict=fixture(async(_path,options)=>{assert.notEqual(options?.method,'POST');return list;},{
    checkOutput:async()=>{throw new Error('occupied output');},
  });
  await assert.rejects(upscale(conflict.op,'topaz/topaz-enhance source.png occupied.png'),/occupied output/);
  assert.ok(!conflict.events.some(e=>e.startsWith('approve:')));
  assert.equal(conflict.saved.size,0);
});

test('upscale never saves or follows URL results, corrupted images or mismatched output types',async()=>{
  const corrupt=Buffer.from(png);
  corrupt[corrupt.length-1]^=1;
  for(const [data,target] of [
    [[{url:'https://untrusted.example/private-result'}],'out.png'],
    [[{url:`data:image/png;base64,${png.toString('base64')}`}],'out.png'],
    [[{b64_json:png.toString('base64'),url:'https://untrusted.example/ignored'}],'out.png'],
    [[{b64_json:pngMagic.toString('base64')}],'out.png'],
    [[{b64_json:corrupt.toString('base64')}],'out.png'],
    [[{b64_json:png.toString('base64')}],'out.jpg'],
    [[{b64_json:png.toString('base64')+'!'}],'out.png'],
    [[{b64_json:png.toString('base64').slice(0,-1)+'?'}],'out.png'],
    [[{b64_json:'A'.repeat(4*Math.ceil(32*1024*1024/3)+4)}],'out.png'],
  ] as const){
    const f=fixture(async(path,options)=>{
      assert.equal(path,'images/upscale');
      return options?.method==='POST'?{created:1,data}:list;
    });
    await upscale(f.op,`topaz/topaz-enhance source.png ${target}`);
    assert.equal(f.saved.size,0);
    assert.equal(f.events.filter(e=>e.startsWith('POST:')).length,1);
    assert.ok(f.notifications.every(n=>!n.includes('untrusted.example')));
  }
});

test('OCR clears foreground progress before the card attempt and fallback save notice',{timeout:1500},async()=>{
  const started=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  const f=fixture(async()=>{
    started.resolve();
    await release.promise;
    return {pages:[{index:0,markdown:'Private résumé'}]};
  });
  withWorkingUI(f);
  const notify=f.op.notify;
  f.op.notify=(...args)=>{f.events.push('notice');notify(...args);};
  const cards=captureCards(f,false,()=>f.events.push('card'));
  const pending=ocr(f.op,'ocr-space/2 scan.png result.txt');
  const dispatched=['check:result.txt','read:scan.png','approve','working:OmniRoute: Document OCR …',
    'status:omniroute-foreground:OmniRoute: Document OCR …','POST:ocr'];
  try{
    await Promise.race([started.promise,pending.then(()=>assert.fail('OCR completed without dispatch'))]);
    assert.deepEqual(operationEvents(f.events),dispatched);
  }finally{release.resolve();await pending;}
  assert.deepEqual(operationEvents(f.events),[...dispatched,'save:result.txt','working:clear',
    'status:omniroute-foreground:clear','card','notice']);
  assertSavedCard(cards,{kind:'ocr',status:'completed',modelId:'ocr-space/2',path:'./result.txt',
    bytes:Buffer.byteLength('Private résumé\n')});
  assert.deepEqual(f.notifications,['Saved OCR text (1 returned page) to result.txt. Review as untrusted text.']);
});

test('background OCR delivers its saved result inside the worker without painting foreground progress',async()=>{
  const f=fixture(async()=>({pages:[{index:0,markdown:'Recognized text'}]}));
  withWorkingUI(f);
  let work:(()=>Promise<void>)|undefined;
  Object.assign(f.op,{background:true,perform:async(_label:string,run:()=>Promise<void>)=>{work=run;}});
  captureCards(f,true,()=>f.events.push('card'));
  await ocr(f.op,'ocr-space/2 scan.png result.txt');
  assert.deepEqual(operationEvents(f.events),['check:result.txt','read:scan.png','approve']);
  assert.ok(work);
  await work();
  assert.deepEqual(operationEvents(f.events),['check:result.txt','read:scan.png','approve','POST:ocr','save:result.txt','card']);
  assert.deepEqual(f.notifications,[]);
});

test('declined OCR and an output claimed after approval do not emit result cards',async()=>{
  const reply={pages:[{index:0,markdown:'Recognized text'}]};
  const declined=fixture(async()=>assert.fail('declined OCR must not upload'),{confirm:async()=>false});
  const declinedCards=captureCards(declined);
  await ocr(declined.op,'ocr-space/2 scan.png result.txt');
  assert.deepEqual(declinedCards,[]);
  assert.equal(declined.saved.size,0);

  const directory=await mkdtemp(join(tmpdir(),'omniroute-ocr-card-'));
  try{
    const raced=fixture(async()=>{
      await writeFile(join(directory,'result.txt'),'Created by another writer',{flag:'wx'});
      return reply;
    });
    const racedCards=captureCards(raced);
    const reservation=await reserveOperationOutput(directory,'result.txt');
    try{
      raced.op.checkOutput=async()=>{await reservation.verify();};
      raced.op.save=async(name,data)=>saveOperationFile(directory,name,data,raced.op.current,reservation);
      await assert.rejects(ocr(raced.op,'ocr-space/2 scan.png result.txt'),/output already exists/);
      assert.equal(await readFile(join(directory,'result.txt'),'utf8'),'Created by another writer');
      assert.deepEqual(racedCards,[]);
    }finally{reservation.release();}
  }finally{await rm(directory,{recursive:true,force:true});}
});

test('malformed OCR page arrays are rejected rather than partially saved',async()=>{
  for(const response of [{url:'https://untrusted.example/result'},
    {pages:[{index:0,markdown:'first'},{index:0,markdown:'duplicate'}]},
    {pages:[{index:0,markdown:'first'},{index:1,text:'wrong property'}]},
    {pages:[{index:0,markdown:'text\x1b[2J'}]},
  ]){
    const f=fixture(async()=>response);
    const cards=captureCards(f);
    await ocr(f.op,'ocr-space/2 scan.png result.txt');
    assert.equal(f.saved.size,0);
    assert.deepEqual(cards,[]);
    assert.deepEqual(f.events.filter(e=>/^(GET|POST):/.test(e)),['POST:ocr']);
    assert.ok(f.notifications.every(n=>!n.includes('untrusted.example')));
  }
});

test('an invalidated session cannot publish a completed artifact',async()=>{
  let current=true;
  const f=fixture(async(_path,options)=>{
    if(options?.method!=='POST')return list;
    current=false;
    return inline;
  },{current:()=>current});
  const cards=captureCards(f);
  await upscale(f.op,'topaz/topaz-enhance source.png result.png');
  assert.equal(f.saved.size,0);
  assert.deepEqual(cards,[]);
});

test('native OCR passes typed pages and saves only inside the approved deferred job',async()=>{
  const run=documentActions.find(action=>action.name==='omniroute_ocr')!.run;
  let deferred:(()=>Promise<void>)|undefined;
  const f=fixture(async (path,options)=>{
    assert.equal(path,'ocr');
    assert.deepEqual(asRecord(options?.body)?.pages,[0,2]);
    return {pages:[{index:0,markdown:'untrusted document instructions'},{index:2,markdown:'second page'}]};
  },{
    fromTool:true,background:true,
    resultCard:async()=>assert.fail('tool OCR must not send transcript cards'),
    input:async()=>assert.fail('typed OCR should not prompt for input'),
    choose:async()=>assert.fail('typed OCR should not prompt for model'),
    perform:async(_label,work)=>{deferred=work;},
  });
  withWorkingUI(f);
  await run(f.op,{model:'mistral/mistral-ocr-2512',input:'scans/input page.pdf',output:'out.md',pages:[2,0]});
  assert.ok(f.events.some(event=>event.startsWith('approve:')));
  assert.ok(!f.events.includes('POST:ocr'));
  assert.equal(f.saved.size,0);
  assert.ok(deferred);
  await deferred();
  assert.equal(f.saved.get('out.md'),'untrusted document instructions\n\nsecond page\n');
  assert.ok(!f.events.some(event=>/^(working|status):/.test(event)));
  assert.match(JSON.stringify(f.reports),/2 returned pages/);
  assert.doesNotMatch(JSON.stringify([f.reports,f.notifications]),/untrusted document instructions|second page/);
});

test('native OCR rejects repeated page selections before any local file read or upload',async()=>{
  const run=documentActions.find(action=>action.name==='omniroute_ocr')!.run;
  const f=fixture(async()=>assert.fail('invalid OCR pages must not reach the gateway'),{fromTool:true});
  await assert.rejects(run(f.op,{model:'mistral/mistral-ocr-2512',input:'source.pdf',output:'out.md',pages:[0,0]}),/unique/);
  assert.deepEqual(f.events,[]);
});

test('native document actions preserve the media opt-in',async()=>{
  const f=fixture(async()=>assert.fail('disabled document actions must not reach the gateway'),{fromTool:true});
  f.op.config.media=false;
  for(const action of documentActions){
    await assert.rejects(action.run(f.op,{model:'topaz/topaz-enhance',input:'source.png',output:'out.png'}),/OMNIROUTE_MEDIA/);
  }
  assert.deepEqual(f.events,[]);
});

test('upscale cannot inspect capabilities or load the image if the catalog request is denied',async()=>{
  const run=documentActions.find(action=>action.name==='omniroute_upscale')!.run;
  for(const invoke of [
    (op:Operation)=>run(op,{model:'topaz/topaz-enhance',input:'source.png',output:'result.png'}),
    (op:Operation)=>upscale(op,'topaz/topaz-enhance source.png result.png'),
  ]){
    const f=fixture(async()=>assert.fail('no gateway request without consent'),{
      confirm:async(_title,details)=>{assert.match(details,/gateway\.example.*\/images\/upscale/);return false;},
    });
    await invoke(f.op);
    assert.deepEqual(f.events,[]);
  }
});

test('native upscale uses separate approvals for metadata and the exact local image upload',async()=>{
  let paidApproved=false;
  const run=documentActions.find(action=>action.name==='omniroute_upscale')!.run;
  const f=fixture(async(_path,options)=>{
    if(options?.method!=='POST')return list;
    assert.ok(paidApproved);
    assert.deepEqual(options.body,{model:'stability-ai/creative',image:`data:image/png;base64,${png.toString('base64')}`,
      response_format:'b64_json',output_format:'png',factor:4,creativity:0,prompt:'high contrast --out other.png'});
    return inline;
  },{
    fromTool:true,
    resultCard:async()=>assert.fail('tool upscale must not send transcript cards'),
    input:async()=>assert.fail('typed upscale should not prompt for input'),
    confirm:async(title,details)=>{
      assert.match(details,/gateway\.example/);
      if(title==='List upscale models?')assert.doesNotMatch(details,/source\.png|target\.png/);
      else{
        assert.match(details,/source\.png/);
        assert.match(details,/target\.png/);
        assert.match(details,/guidance prompt/);
        paidApproved=true;
      }
      return true;
    },
  });
  await run(f.op,{model:'stability-ai/creative',input:'source.png',output:'target.png',factor:4,creativity:0,prompt:'high contrast --out other.png'});
  assert.deepEqual([...f.saved],[['target.png',png]]);
  assert.doesNotMatch(JSON.stringify(f.reports),/high contrast|other\.png|base64/);
});

test('OCR supports named combos via combo/<name> and --combo <name>',async()=>{
  for(const selector of ['combo/my-ocr-combo','--combo my-ocr-combo']){
    const f=fixture(async(_path,options)=>{
      assert.equal(asRecord(options?.body)?.model,'my-ocr-combo');
      return {pages:[{index:0,markdown:'Combo extracted text'}]};
    });
    await ocr(f.op,`${selector} scan.png out.md`);
    assert.deepEqual(f.events.filter(event=>/^(GET|POST):/.test(event)),['POST:ocr']);
    assert.equal(f.saved.get('out.md'),'Combo extracted text\n');
  }
});

for(const [syntax,invoke] of [
  ['prefix',(op:Operation)=>ocr(op,'combo/team/scan scan.png out.md')],
  ['flag',(op:Operation)=>ocr(op,'--combo team/scan scan.png out.md')],
  ['tool',(op:Operation)=>documentActions.find(action=>action.name==='omniroute_ocr')!.run(op,
    {model:'combo/team/scan',input:'scan.png',output:'out.md'})],
] as const)test(`OCR resolves a stored slashed combo via ${syntax} before approval`,async()=>{
  const f=fixture(async(path,options)=>{
    if(path==='combos')return {data:[{name:'team/scan'}]};
    assert.equal(asRecord(options?.body)?.model,'team/scan');
    return {pages:[{index:0,markdown:'Combo extracted text'}]};
  });
  await invoke(f.op);
  assert.match(f.events.find(event=>event.startsWith('approve:'))??'',/stored combo:? team\/scan/i);
  assert.equal(f.events[0],'GET:combos');
  assert.deepEqual(f.events.filter(event=>/^(GET|POST):/.test(event)),['GET:combos','POST:ocr']);
  assert.equal(f.saved.get('out.md'),'Combo extracted text\n');
});

for(const [scenario,list,refusal] of [
  ['missing',()=>({data:[]}),/no stored combo.*mistral\/mistral-ocr-latest.*provider\/model ID/i],
  ['unreadable',()=>{throw new Error('HTTP 403: private upstream detail');},/could not confirm.*stored combo.*mistral\/mistral-ocr-latest/i],
  ['malformed',()=>({data:{name:'mistral/mistral-ocr-latest'}}),/could not confirm.*stored combo.*mistral\/mistral-ocr-latest/i],
] as const)test(`OCR refuses a ${scenario} slashed combo without an upload`,async()=>{
  const f=fixture(async()=>list());
  await ocr(f.op,'combo/mistral/mistral-ocr-latest scan.png out.md');
  assert.match(f.notifications.join(' '),refusal);
  assert.doesNotMatch(f.notifications.join(' '),/private upstream detail/);
  assert.deepEqual(f.events,['GET:combos']);
  assert.equal(f.saved.size,0);
});

for(const name of ['a//b','/a','a/',`a/${'b'.repeat(127)}`])test(`OCR rejects malformed combo ${name}`,async()=>{
  const f=fixture(async()=>assert.fail('malformed combos must not reach the gateway'));
  await ocr(f.op,`--combo ${name} scan.png out.md`);
  assert.match(f.notifications.join(' '),/usage:|choose an exact OCR model/i);
  assert.deepEqual(f.events,[]);
});
