import {crc32} from 'node:zlib';

export type ImageFormat='png'|'jpeg'|'webp';
export type DocumentFormat=ImageFormat|'pdf'|'docx'|'pptx'|'xlsx';
export interface ImageDimensions {width:number;height:number;alpha?:boolean}
const pngMagic=Buffer.from('89504e470d0a1a0a','hex');
const pngDepths:Readonly<Record<number,readonly number[]>>={0:[1,2,4,8,16],2:[8,16],3:[1,2,4,8],4:[8,16],6:[8,16]};
const dimensions=(width:number,height:number)=>width>0 && height>0 && width<=32768 && height<=32768 && width*height<=67_108_864;

function png(bytes:Buffer):ImageDimensions|undefined {
  if(bytes.length<45 || !bytes.subarray(0,8).equals(pngMagic) || bytes.readUInt32BE(8)!==13 ||
    bytes.toString('latin1',12,16)!=='IHDR')return;
  const width=bytes.readUInt32BE(16),height=bytes.readUInt32BE(20);
  if(!dimensions(width,height) || !pngDepths[bytes[25]]?.includes(bytes[24]) || bytes[26]!==0 || bytes[27]!==0 || bytes[28]>1)return;
  let data=false,afterData=false,palette=false;
  for(let i=8,count=0;i+12<=bytes.length && count<8192;count++){
    const size=bytes.readUInt32BE(i),end=i+8+size;
    if(end+4>bytes.length || crc32(bytes.subarray(i+4,end))!==bytes.readUInt32BE(end))return;
    const kind=bytes.toString('latin1',i+4,i+8);
    switch(kind){
      case 'IHDR':if(i!==8)return;break;
      case 'PLTE':if(data || palette || size===0 || size>768 || size%3!==0)return;palette=true;break;
      case 'IDAT':if(afterData || bytes[25]===3 && !palette)return;data ||= size>0;break;
      case 'IEND':return data && size===0 && end+4===bytes.length?{width,height,alpha:bytes[25]===4 || bytes[25]===6}:undefined;
      default:if(!/^[a-z][A-Za-z][A-Z][A-Za-z]$/.test(kind) || /^(?:acTL|fcTL|fdAT)$/.test(kind))return;
    }
    if(data && kind!=='IDAT')afterData=true;
    i=end+4;
  }
}

function jpeg(bytes:Buffer):ImageDimensions|undefined {
  if(bytes.length<16 || bytes.readUInt16BE(0)!==0xffd8)return;
  let result:ImageDimensions|undefined,scan=false;
  for(let i=2;i<bytes.length;){
    if(bytes[i++]!==0xff)return;
    while(bytes[i]===0xff)i++;
    const marker=bytes[i++];
    if(marker===0xd9)return scan && i===bytes.length?result:undefined;
    if(i+2>bytes.length || marker<0xc0 || marker===0xd8 || marker>=0xd0 && marker<=0xd7)return;
    const size=bytes.readUInt16BE(i);
    if(size<2 || i+size>bytes.length)return;
    if(marker<=0xcf && marker!==0xc4 && marker!==0xc8 && marker!==0xcc){
      const width=bytes.readUInt16BE(i+5),height=bytes.readUInt16BE(i+3);
      if(result || size<11 || size!==8+3*bytes[i+7] || !dimensions(width,height))return;
      result={width,height};
    }
    if(marker!==0xda){i+=size;continue;}
    if(!result || size<8 || size!==6+2*bytes[i+2])return;
    i+=size;
    const start=i;
    for(;i+1<bytes.length;i++){
      if(bytes[i]!==0xff)continue;
      const next=bytes[i+1];
      if(next===0 || next>=0xd0 && next<=0xd7){i++;continue;}
      break;
    }
    if(i===start)return;
    scan=true;
  }
}

function webp(bytes:Buffer):ImageDimensions|undefined {
  if(bytes.length<26 || bytes.toString('latin1',0,4)!=='RIFF' || bytes.toString('latin1',8,12)!=='WEBP' || bytes.readUInt32LE(4)!==bytes.length-8)return;
  let width=0,height=0,canvasW=0,canvasH=0,i=12;
  for(let count=0;i+8<=bytes.length && count<8192;count++){
    const kind=bytes.toString('latin1',i,i+4),size=bytes.readUInt32LE(i+4),data=i+8,next=data+size+(size%2);
    if(next>bytes.length || size%2 && bytes[next-1]!==0 || kind==='ANIM' || kind==='ANMF')return;
    if(kind==='VP8X'){
      if(i!==12 || size!==10 || bytes[data]&0xc3 || bytes.readUIntBE(data+1,3)!==0)return;
      canvasW=1+bytes.readUIntLE(data+4,3);canvasH=1+bytes.readUIntLE(data+7,3);
    }else if(kind==='VP8 '){
      if(width!==0 || size<11 || bytes[data]&1 || bytes.readUIntBE(data+3,3)!==0x9d012a)return;
      width=bytes.readUInt16LE(data+6)&0x3fff;height=bytes.readUInt16LE(data+8)&0x3fff;
      if(!dimensions(width,height))return;
    }else if(kind==='VP8L'){
      if(width!==0 || size<6 || bytes[data]!==0x2f)return;
      const info=bytes.readUInt32LE(data+1);
      if(info>>>29)return;
      width=1+(info&0x3fff);height=1+((info>>>14)&0x3fff);
      if(!dimensions(width,height))return;
    }
    i=next;
  }
  if(i===bytes.length && width>0 && (canvasW===0 || canvasW===width && canvasH===height))return {width,height};
}

function pdf(bytes:Buffer):boolean {
  if(!/^%PDF-(?:1\.[0-7]|2\.0)[\r\n]/.test(bytes.toString('latin1',0,10)))return false;
  const tail=/[\r\n]startxref\s+(\d{1,8})\s+%%EOF[\x00\t\n\f\r ]*$/.exec(bytes.toString('latin1',Math.max(0,bytes.length-4096)));
  if(!tail)return false;
  const offset=Number(tail[1]);
  return offset>0 && offset<bytes.length && /^(?:xref\s|\d+\s+\d+\s+obj\b)/.test(bytes.toString('latin1',offset,offset+64));
}

const officePart={docx:'word/document.xml',pptx:'ppt/presentation.xml',xlsx:'xl/workbook.xml'} as const;
const endOfZip=Buffer.from('504b0506','hex');

// Inspect only the ZIP directory and required Office parts. Do not extract any file.
function office(bytes:Buffer,format:keyof typeof officePart):boolean {
  if(bytes.length<52 || bytes.readUInt32LE(0)!==0x04034b50)return false;
  const tailStart=Math.max(0,bytes.length-65557); // Fixed 22-byte header plus the 16-bit comment size.
  const found=bytes.subarray(tailStart).lastIndexOf(endOfZip,bytes.length-tailStart-22);
  const eocd=tailStart+found;
  if(found<0 || eocd+22+bytes.readUInt16LE(eocd+20)!==bytes.length || bytes.readUInt32LE(eocd+4)!==0)return false;
  const count=bytes.readUInt16LE(eocd+10),dir=bytes.readUInt32LE(eocd+16);
  if(count<3 || count>8192 || bytes.readUInt16LE(eocd+8)!==count || dir+bytes.readUInt32LE(eocd+12)!==eocd)return false;
  const required=new Set(['[Content_Types].xml','_rels/.rels',officePart[format]]);
  const names=new Set<string>();
  let i=dir,expanded=0;
  for(let n=0;n<count;n++){
    if(i+46>eocd || bytes.readUInt32LE(i)!==0x02014b50)return false;
    const size=bytes.readUInt16LE(i+28),nameEnd=i+46+size,next=nameEnd+bytes.readUInt16LE(i+30)+bytes.readUInt16LE(i+32);
    const local=bytes.readUInt32LE(i+42),flags=bytes.readUInt16LE(i+8),method=bytes.readUInt16LE(i+10);
    const compressed=bytes.readUInt32LE(i+20),uncompressed=bytes.readUInt32LE(i+24);
    expanded+=uncompressed;
    if(!size || size>1024 || next>eocd || local+30+size>dir || bytes.readUInt32LE(local)!==0x04034b50 ||
      flags&1 || (method!==0 && method!==8) || bytes.readUInt16LE(i+34)!==0 ||
      bytes.readUInt16LE(local+6)!==flags || bytes.readUInt16LE(local+8)!==method || bytes.readUInt16LE(local+26)!==size ||
      !bytes.subarray(i+46,nameEnd).equals(bytes.subarray(local+30,local+30+size)) ||
      local+30+size+bytes.readUInt16LE(local+28)+compressed>dir || expanded>64*1024*1024 ||
      method===0 && compressed!==uncompressed || compressed===0 && uncompressed!==0)return false;
    const name=bytes.toString('latin1',i+46,nameEnd);
    if(names.has(name) || name.startsWith('/') || /[\\:\x00]/.test(name) || name.split('/').includes('..') || required.has(name) && !uncompressed)return false;
    names.add(name);
    required.delete(name);
    i=next;
  }
  return i===eocd && required.size===0;
}

export function isImageFormat(format:DocumentFormat):format is ImageFormat {
  return format==='png' || format==='jpeg' || format==='webp';
}

/** Check bounded still-image container structure without decoding attacker-controlled pixels. */
export function parseImageFormat(bytes:Buffer,format:ImageFormat):ImageDimensions|undefined {
  if(format==='png')return png(bytes);
  if(format==='jpeg')return jpeg(bytes);
  return webp(bytes);
}

export function validDocument(bytes:Buffer,format:DocumentFormat):boolean {
  if(isImageFormat(format))return !!parseImageFormat(bytes,format);
  if(format==='pdf')return pdf(bytes);
  return office(bytes,format);
}
