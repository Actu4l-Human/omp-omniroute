import type { FileHandle } from 'node:fs/promises';
import { GatewayError } from './gateway.ts';

export const invalidVideo=()=>new GatewayError('Invalid OmniRoute video or output format','invalid-shape');

function valid(condition:unknown):asserts condition {
  if(!condition)throw invalidVideo();
}

type Span={start:number;end:number};
type Read=(position:number,length:number,end:number)=>Promise<Buffer>;

// Read only headers and bounded tables from the private staging handle. Cache nearby
// fields, skip media by offset, and cap both metadata and work on hostile input.
function boundedReader(file:FileHandle,size:number,check:()=>void):Read {
  let page=Buffer.alloc(0),base=0,budget=16*1024*1024,requests=262144;
  return async(position,length,end)=>{
    valid(--requests>=0&&position>=0&&length>=0&&length<=1024*1024&&position+length<=end&&end<=size);
    if(position<base||position+length>base+page.length){
      base=position;
      const count=Math.min(size-base,Math.max(512,length));
      budget-=count;
      valid(budget>=0);
      page=Buffer.allocUnsafe(count);
      for(let offset=0;offset<count;){
        check();
        const {bytesRead}=await file.read(page,offset,count-offset,base+offset);
        check();
        valid(bytesRead>0);
        offset+=bytesRead;
      }
    }
    return page.subarray(position-base,position-base+length);
  };
}

// ISO BMFF. All offsets are absolute, with start pointing past the box header.
type Box=Span&{type:string;offset:number};
async function boxes(read:Read,parent:Span):Promise<Box[]> {
  const result:Box[]=[];
  for(let at=parent.start;at<parent.end;){
    valid(result.length<4096);
    const header=await read(at,8,parent.end);
    const size=header.readUInt32BE(),type=header.toString('latin1',4);
    const start=at+(size===1?16:8);
    const length=size===1?Number((await read(at+8,8,parent.end)).readBigUInt64BE()):size;
    const end=size===0?parent.end:at+length;
    valid((size!==0||parent.start===0)&&end>=start&&end<=parent.end);
    result.push({type,start,end,offset:at});
    at=end;
  }
  return result;
}

function one(list:Box[],type:string,alternate?:string):Box {
  const matches=list.filter(box=>box.type===type||box.type===alternate);
  valid(matches.length===1);
  return matches[0];
}

async function headerField(read:Read,box:Box,minimum:number):Promise<number> {
  // Creation and modification times are 64-bit in version 1. The next field
  // is the track ID in tkhd and the time scale in mvhd and mdhd.
  const header=await read(box.start,minimum,box.end);
  valid(header[0]<=1&&box.end-box.start>=minimum+12*header[0]);
  const value=header.readUInt32BE(12+8*header[0]);
  valid(value>0);
  return value;
}

async function table(read:Read,box:Box,stride:number):Promise<Buffer> {
  const data=await read(box.start,box.end-box.start,box.end);
  valid(data.length>=8&&data.readUInt32BE(4)*stride===data.length-8);
  return data.subarray(8);
}

function mediaContains(media:Box[],offset:number,size:number):boolean {
  // mdat boxes are disjoint and already in file order.
  let lo=0,hi=media.length;
  while(lo<hi){
    const mid=(lo+hi)>>>1;
    if(media[mid].end<=offset)lo=mid+1;
    else hi=mid;
  }
  return size>0&&lo<media.length&&offset>=media[lo].start&&offset+size<=media[lo].end;
}

async function sampleTable(read:Read,list:Box[],media:Box[],descriptions:number):Promise<boolean> {
  const sizes=one(list,'stsz','stz2');
  const data=await read(sizes.start,sizes.end-sizes.start,sizes.end);
  valid(data.length>=12);
  const fixed=sizes.type==='stsz'?data.readUInt32BE(4):0;
  const bits=sizes.type==='stsz'?32:data[7];
  const count=data.readUInt32BE(8);
  valid([4,8,16,32].includes(bits)&&count<=65536&&data.length===12+(fixed?0:Math.ceil(count*bits/8)));
  const timing=await table(read,one(list,'stts'),8);
  let timed=0;
  for(let i=0;i<timing.length;i+=8)timed+=timing.readUInt32BE(i);
  valid(timed===count);
  const offsets=one(list,'stco','co64'),stride=offsets.type==='stco'?4:8;
  const chunks=await table(read,offsets,stride);
  const mapping=await table(read,one(list,'stsc'),12);
  const chunkCount=chunks.length/stride;
  if(!count){
    valid(!chunkCount&&!mapping.length);
    return false;
  }
  // stsc maps runs of chunks to sample counts and sample descriptions. Merely
  // finding a nonempty mdat would also accept a track pointing at no media.
  let sample=0;
  for(let i=0;i<mapping.length;i+=12){
    const first=mapping.readUInt32BE(i),perChunk=mapping.readUInt32BE(i+4),index=mapping.readUInt32BE(i+8);
    const next=i+12<mapping.length?mapping.readUInt32BE(i+12):chunkCount+1;
    valid((i!==0||first===1)&&first<next&&next<=chunkCount+1&&perChunk>0&&index>0&&index<=descriptions);
    for(let chunk=first-1;chunk<next-1;chunk++){
      const offset=stride===4?chunks.readUInt32BE(chunk*4):Number(chunks.readBigUInt64BE(chunk*8));
      const end=sample+perChunk;
      valid(end<=count);
      let size=0;
      for(;sample<end;sample++){
        const bytes=fixed||(bits===4?(data[12+(sample>>1)]>>(sample%2?0:4))&15:data.readUIntBE(12+sample*bits/8,bits/8));
        valid(bytes>0);
        size+=bytes;
      }
      valid(mediaContains(media,offset,size));
    }
  }
  valid(sample===count);
  return true;
}

// Fragmented MP4 moves the sample sizes and offsets from stbl into track runs.
async function fragmentSamples(read:Read,top:Box[],movie:Box[],media:Box[],tracks:Map<number,number>):Promise<boolean> {
  const defaults=new Map<number,{index:number;size:number}>();
  for(const entry of await boxes(read,one(movie,'mvex'))){
    if(entry.type!=='trex')continue;
    const b=await read(entry.start,24,entry.end);
    defaults.set(b.readUInt32BE(4),{index:b.readUInt32BE(8),size:b.readUInt32BE(16)});
  }
  let found=false;
  for(const moof of top){
    if(moof.type!=='moof')continue;
    const start=moof.offset;
    let previousEnd=start;
    for(const track of await boxes(read,moof)){
      if(track.type!=='traf')continue;
      const list=await boxes(read,track),header=one(list,'tfhd');
      const b=await read(header.start,header.end-header.start,header.end);
      valid(b.length>=8);
      const flags=b.readUIntBE(1,3),id=b.readUInt32BE(4),fallback=defaults.get(id);
      const p=8+(flags&1?8:0),q=p+(flags&2?4:0)+(flags&8?4:0);
      valid(fallback&&b.length===q+(flags&16?4:0)+(flags&32?4:0));
      const base=flags&1?Number(b.readBigUInt64BE(8)):flags&0x20000?start:previousEnd;
      const index=flags&2?b.readUInt32BE(p):fallback.index;
      const size=flags&16?b.readUInt32BE(q):fallback.size;
      const descriptions=tracks.get(id);
      if(descriptions)valid(index>0&&index<=descriptions);
      let offset=base;
      for(const run of list){
        if(run.type!=='trun')continue;
        const data=await read(run.start,run.end-run.start,run.end);
        valid(data.length>=8);
        const mask=data.readUIntBE(1,3),count=data.readUInt32BE(4);
        const first=8+(mask&1?4:0)+(mask&4?4:0);
        const stride=(mask&256?4:0)+(mask&512?4:0)+(mask&1024?4:0)+(mask&2048?4:0);
        valid(count<=65536&&data.length===first+count*stride);
        if(mask&1)offset=base+data.readInt32BE(8);
        if(!count)continue;
        let bytes=0;
        if(mask&512){
          for(let i=0;i<count;i++){
            const length=data.readUInt32BE(first+i*stride+(mask&256?4:0));
            valid(length>0);
            bytes+=length;
          }
        } else bytes=count*size;
        valid(mediaContains(media,offset,bytes));
        if(descriptions)found=true;
        offset+=bytes;
      }
      previousEnd=offset;
    }
  }
  return found;
}

async function mp4(read:Read,file:Span):Promise<void> {
  const top=await boxes(read,file),brand=one(top,'ftyp');
  valid(brand===top[0]&&brand.end-brand.start>=8&&(brand.end-brand.start)%4===0);
  const media=top.filter(box=>box.type==='mdat');
  const movie=await boxes(read,one(top,'moov'));
  await headerField(read,one(movie,'mvhd'),100);
  const tracks=new Map<number,number>();
  let found=false;
  for(const track of movie){
    if(track.type!=='trak')continue;
    const parts=await boxes(read,track),mdia=await boxes(read,one(parts,'mdia'));
    const handler=one(mdia,'hdlr');
    if((await read(handler.start,24,handler.end)).toString('latin1',8,12)!=='vide')continue;
    const id=await headerField(read,one(parts,'tkhd'),84);
    await headerField(read,one(mdia,'mdhd'),24);
    const minf=await boxes(read,one(mdia,'minf'));
    const vmhd=one(minf,'vmhd');
    valid(vmhd.end-vmhd.start>=12&&!tracks.has(id));
    const list=await boxes(read,one(minf,'stbl')),stsd=one(list,'stsd');
    const count=(await read(stsd.start,8,stsd.end)).readUInt32BE(4);
    const entries=await boxes(read,{start:stsd.start+8,end:stsd.end});
    valid(count>0&&entries.length===count);
    for(const entry of entries){
      const visual=await read(entry.start,78,entry.end);
      valid(visual.readUInt16BE(6)>0&&visual.readUInt16BE(24)>0&&visual.readUInt16BE(26)>0);
      await boxes(read,{start:entry.start+78,end:entry.end});
    }
    tracks.set(id,count);
    if(await sampleTable(read,list,media,count))found=true;
  }
  valid(tracks.size>0);
  if(top.some(box=>box.type==='moof')&&await fragmentSamples(read,top,movie,media,tracks))found=true;
  valid(found);
}

// EBML IDs retain their leading marker; sizes and block track numbers do not.
type Element=Span&{id:number;unknown:boolean};
function vint(bytes:Buffer,at:number,id=false){
  const width=Math.clz32(bytes[at])-23;
  valid(width<=(id?4:8)&&at+width<=bytes.length);
  const mask=255>>width;
  let value=id?bytes[at]:bytes[at]&mask,unknown=value===mask;
  for(let i=1;i<width;i++){
    value=value*256+bytes[at+i];
    unknown=unknown&&bytes[at+i]===255;
  }
  valid(unknown||Number.isSafeInteger(value));
  return {value,width,unknown};
}

const segmentId=0x18538067,clusterId=0x1f43b675;
const levelOne=new Set([0x114d9b74,0x1549a966,0x1654ae6b,clusterId,0x1c53bb6b,0x1941a469,0x1043a770,0x1254c367]);
async function element(read:Read,at:number,limit:number):Promise<Element> {
  const header=await read(at,Math.min(12,limit-at),limit);
  const {value:id,width}=vint(header,0,true),size=vint(header,width);
  valid(!size.unknown||id===segmentId||id===clusterId);
  const start=at+width+size.width,end=size.unknown?limit:start+size.value;
  valid(end<=limit);
  return {id,start,end,unknown:size.unknown};
}

async function* children(read:Read,parent:Span):AsyncGenerator<Element> {
  for(let at=parent.start;at<parent.end;){
    const child=await element(read,at,parent.end);
    valid(!child.unknown);
    yield child;
    at=child.end;
  }
}

async function text(read:Read,field:Span):Promise<string> {
  valid(field.end-field.start<=64);
  return (await read(field.start,field.end-field.start,field.end)).toString('latin1').replace(/\0+$/,'');
}

async function unsigned(read:Read,field:Span,minimum=1):Promise<number> {
  const length=field.end-field.start;
  valid(length<=8);
  // An empty EBML unsigned integer encodes zero.
  let value=0;
  if(length){
    for(const byte of await read(field.start,length,field.end))value=value*256+byte;
  }
  valid(value>=minimum&&Number.isSafeInteger(value));
  return value;
}

async function webmTracks(read:Read,tracks:Span):Promise<Set<number>> {
  const video=new Set<number>(),seen=new Set<number>();
  for await(const entry of children(read,tracks)){
    if(entry.id!==0xae)continue;
    let id=0,type=0,codec='',width=0,height=0,uid=false;
    for await(const field of children(read,entry)){
      if(field.id===0xd7){valid(!id);id=await unsigned(read,field);}
      if(field.id===0x83){valid(!type);type=await unsigned(read,field);}
      if(field.id===0x86){valid(!codec);codec=await text(read,field);}
      if(field.id===0x73c5){
        // TrackUID may use the entire unsigned 64-bit range. It is not the
        // track number referenced by blocks, so never round it to a JS number.
        const length=field.end-field.start;
        valid(!uid&&length<=8);
        uid=(await read(field.start,length,field.end)).some(byte=>byte!==0);
      }
      if(field.id===0xe0){
        for await(const dimension of children(read,field)){
          if(dimension.id===0xb0)width=await unsigned(read,dimension);
          if(dimension.id===0xba)height=await unsigned(read,dimension);
        }
      }
    }
    valid(id>0&&uid&&type>0&&codec&&!seen.has(id)&&seen.size<4096);
    seen.add(id);
    if(type===1){
      valid(width&&height&&['V_VP8','V_VP9','V_AV1'].includes(codec));
      video.add(id);
    }
  }
  valid(video.size);
  return video;
}

async function blockTrack(read:Read,block:Span):Promise<number> {
  const length=block.end-block.start;
  const header=await read(block.start,Math.min(11,length),block.end);
  const {width,value}=vint(header,0);
  // Track VINT, signed timestamp, flags, then one or more nonempty frames.
  let pos=width+3;
  valid(value>0&&pos<length);
  const lacing=header[pos-1]&6;
  if(lacing){
    const lace=await read(block.start,Math.min(4096,length),block.end);
    const count=lace[pos++]+1;
    valid(count>1&&length-pos>=count);
    if(lacing===4)valid((length-pos)%count===0);
    else {
      let size=0,total=0;
      for(let i=0;i<count-1;i++){
        if(lacing===2){
          size=0;
          do {valid(pos<lace.length);size+=lace[pos++];}while(lace[pos-1]===255);
        } else {
          const n=vint(lace,pos);
          pos+=n.width;
          size=i===0?n.value:size+n.value-(2**(7*n.width-1)-1);
        }
        valid(size>0&&size<length);
        total+=size;
      }
      valid(total<length-pos);
    }
  }
  return value;
}

async function webm(read:Read,file:Span):Promise<void> {
  const header=await element(read,0,file.end);
  valid(header.id===0x1a45dfa3);
  let docType='';
  for await(const field of children(read,header)){
    if(field.id===0x4282){valid(!docType);docType=await text(read,field);}
  }
  valid(docType==='webm');
  const segment=await element(read,header.end,file.end);
  valid(segment.id===segmentId&&segment.end===file.end);
  let video:Set<number>|undefined,info=false,found=false;
  for(let at=segment.start;at<segment.end;){
    const item=await element(read,at,segment.end);
    at=item.end;
    valid(item.id!==segmentId);
    if(item.id===0x1549a966){
      valid(!info&&item.end>item.start);
      info=true;
      for await(const field of children(read,item)){
        if(field.id===0x2ad7b1)await unsigned(read,field);
      }
    }
    if(item.id===0x1654ae6b){
      valid(!video);
      video=await webmTracks(read,item);
    }
    if(item.id!==clusterId)continue;
    valid(video);
    let timestamp=false;
    for(let pos=item.start;pos<item.end;){
      const child=await element(read,pos,item.end);
      // A live, unknown-length cluster ends at the next Segment child.
      if(item.unknown&&levelOne.has(child.id)){at=pos;break;}
      valid(!child.unknown&&!levelOne.has(child.id));
      if(child.id===0xe7){await unsigned(read,child,0);timestamp=true;}
      if(child.id===0xa3&&video.has(await blockTrack(read,child)))found=true;
      if(child.id===0xa0){
        for await(const block of children(read,child)){
          if(block.id===0xa1&&video.has(await blockTrack(read,block)))found=true;
        }
      }
      pos=child.end;
    }
    valid(timestamp);
  }
  valid(info&&found);
}

export async function validateVideoContainer(file:FileHandle,size:number,format:string,check:()=>void):Promise<void> {
  const read=boundedReader(file,size,check);
  await (format==='mp4'?mp4:webm)(read,{start:0,end:size});
}
