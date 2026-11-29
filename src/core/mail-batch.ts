import {b64,un64,type Packet,type Transfer} from './folder-sync';
import {currentMailFormat,packetLimit,sealPacket} from './mail-packet';

export const partSizes={2:240*1024,3:1536*1024,4:2560*1024};
const batchPartSize=partSizes[currentMailFormat];
export const mailSizeLimit=5*1024*1024;
const headerAllowance=4096;
const encoder=new TextEncoder();

export function mailSize(wireBytes:number){
  const encoded=4*Math.ceil(wireBytes/3);
  return headerAllowance+encoded+2*Math.ceil(encoded/76);
}

export async function sendBatch(key:CryptoKey,batch:readonly Transfer[],
  send:(wire:Uint8Array<ArrayBuffer>)=>Promise<void>){
  async function pack(packets:readonly Packet[]){
    const data=encoder.encode(JSON.stringify({packets}));
    if(data.length>packetLimit)return;
    const wire=await sealPacket(key,data);
    if(mailSize(wire.length)<=mailSizeLimit)return wire;
  }
  async function sendGrouped(packets:readonly Packet[]):Promise<void>{
    if(!packets.length)return;
    const wire=await pack(packets);
    if(wire){await send(wire);return;}
    if(packets.length===1)throw Error('packetTooLarge');
    const midpoint=Math.floor(packets.length/2);
    await sendGrouped(packets.slice(0,midpoint));
    await sendGrouped(packets.slice(midpoint));
  }
  let whole:Packet[]=[];
  for(const {event,bytes} of batch){
    if(bytes.length<=batchPartSize){
      whole.push({event,part:0,count:1,body:b64(bytes)});
      continue;
    }
    await sendGrouped(whole);
    whole=[];
    if(4*Math.ceil(bytes.length/3)<packetLimit){
      const wire=await pack([{event,part:0,count:1,body:b64(bytes)}]);
      if(wire){await send(wire);continue;}
    }
    const count=Math.ceil(bytes.length/batchPartSize);
    for(let part=0;part<count;part++){
      const body=b64(bytes.subarray(part*batchPartSize,(part+1)*batchPartSize));
      await sendGrouped([{event,part,count,body}]);
    }
  }
  await sendGrouped(whole);
}

export function packetBytes(packet:Packet,partSize:number){
  const bytes=un64(packet.body);
  const size=packet.count===1 ? packet.event.size : Math.min(partSize,packet.event.size-packet.part*partSize);
  if(bytes.length!==size)throw Error('invalidPacket');
  return bytes;
}
