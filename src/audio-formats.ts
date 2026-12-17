const mib=1024*1024;
export const maxInlineAudioBytes=24*mib;
export const audioMime={mp3:'audio/mpeg',wav:'audio/wav',flac:'audio/flac',ogg:'audio/ogg',opus:'audio/opus'} as const;
export type AudioFormat=keyof typeof audioMime;

function at(bytes:Buffer,offset:number,marker:string):boolean {
  if(offset+marker.length>bytes.length)return false;
  for(let i=0;i<marker.length;i++)if(bytes[offset+i]!==marker.charCodeAt(i))return false;
  return true;
}

function isMp3(bytes:Buffer):boolean {
  let frame=0;
  if(at(bytes,0,'ID3')){
    if(bytes.length<10 || bytes[3]<2 || bytes[3]>4 || bytes[4]===0xff ||
      ((bytes[6]|bytes[7]|bytes[8]|bytes[9])&0x80)!==0)return false;
    const tagSize=bytes[6]*0x200000+bytes[7]*0x4000+bytes[8]*0x80+bytes[9];
    frame=10+tagSize+(bytes[3]===4 && (bytes[5]&0x10)?10:0);
  }
  if(frame+4>bytes.length || bytes[frame]!==0xff || (bytes[frame+1]&0xe6)!==0xe2)return false;
  const version=(bytes[frame+1]>>3)&3;
  const rate=(bytes[frame+2]>>4)&15,frequency=(bytes[frame+2]>>2)&3;
  if(version===1 || !rate || rate===15 || frequency===3)return false;
  const kbps=(version===3?mpeg1Rates:mpeg2Rates)[rate-1];
  const hz=sampleRates[frequency]/(version===3?1:version===2?2:4);
  const size=Math.floor((version===3?144_000:72_000)*kbps/hz)+((bytes[frame+2]>>1)&1);
  return frame+size<=bytes.length;
}
const mpeg1Rates=[32,40,48,56,64,80,96,112,128,160,192,224,256,320];
const mpeg2Rates=[8,16,24,32,40,48,56,64,80,96,112,128,144,160];
const sampleRates=[44_100,48_000,32_000];

function isWav(bytes:Buffer):boolean {
  if(!at(bytes,0,'RIFF') || !at(bytes,8,'WAVE'))return false;
  const end=bytes.readUInt32LE(4)+8;
  if(end>bytes.length)return false;
  let format=false;
  for(let start=12,chunks=0;start+8<=end && chunks<4096;chunks++){
    const size=bytes.readUInt32LE(start+4),next=start+8+size+(size&1);
    if(next>end)return false;
    if(at(bytes,start,'fmt ')){
      format=size>=16 && bytes.readUInt16LE(start+8)>0 && bytes.readUInt16LE(start+10)>0 &&
        bytes.readUInt32LE(start+12)>0 && bytes.readUInt16LE(start+20)>0;
    }else if(at(bytes,start,'data'))return format && size>0;
    start=next;
  }
  return false;
}

function isFlac(bytes:Buffer):boolean {
  if(bytes.length<44 || !at(bytes,0,'fLaC') || (bytes[4]&0x7f)!==0 || bytes.readUIntBE(5,3)!==34)return false;
  for(let start=4,blocks=0;start+4<=bytes.length && blocks<4096;blocks++){
    const end=start+4+bytes.readUIntBE(start+1,3);
    if(end+2>bytes.length)return false;
    if(bytes[start]&0x80)return bytes[end]===0xff && (bytes[end+1]&0xfe)===0xf8;
    start=end;
  }
  return false;
}

function isOgg(bytes:Buffer,opusOnly:boolean):boolean {
  if(bytes.length<28 || !at(bytes,0,'OggS') || bytes[4]!==0 || (bytes[5]&3)!==2)return false;
  const start=27+bytes[26];
  if(!bytes[26] || start>=bytes.length)return false;
  let pageSize=0,packetSize=-1;
  for(let i=27;i<start;i++){
    pageSize+=bytes[i];
    if(packetSize<0 && bytes[i]<255)packetSize=pageSize;
  }
  if(start+pageSize>bytes.length || packetSize<=0)return false;
  if(packetSize>=19 && at(bytes,start,'OpusHead'))return true;
  return !opusOnly && (packetSize>=30 && at(bytes,start,'\x01vorbis') || packetSize>=13 && at(bytes,start,'\x7fFLAC'));
}

export function hasAudioFormat(bytes:Buffer,format:AudioFormat):boolean {
  switch(format){
    case 'mp3':return isMp3(bytes);
    case 'wav':return isWav(bytes);
    case 'flac':return isFlac(bytes);
    case 'ogg':case 'opus':return isOgg(bytes,format==='opus');
  }
}

const alphabet='ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
export function decodeInlineAudio(encoded:unknown,format:AudioFormat):Buffer|undefined {
  if(typeof encoded!=='string' || !encoded.length || encoded.length%4 ||
    encoded.length>Math.ceil(maxInlineAudioBytes/3)*4)return;
  const padding=encoded.endsWith('==')?2:encoded.endsWith('=')?1:0;
  const body=padding?encoded.slice(0,-padding):encoded;
  // Node's decoder otherwise accepts whitespace, URL-safe symbols and noncanonical pad bits.
  if(/[^A-Za-z0-9+/]/.test(body) || (padding && (alphabet.indexOf(body.at(-1)!)&(padding===2?15:3))))return;
  const bytes=Buffer.from(encoded,'base64');
  if(hasAudioFormat(bytes,format))return bytes;
}
