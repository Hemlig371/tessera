import {b64,un64,type Packet,type Transfer} from './folder-sync';
import {currentMailFormat,packetLimit,sealPacket} from './mail-packet';

export const partSizes={2:240*1024,3:1536*1024,4:2560*1024,5:2560*1024};
const batchPartSize=partSizes[currentMailFormat];
export const mailSizeLimit=5*1024*1024;
const headerAllowance=4096;
const encoder=new TextEncoder();

export function mailSize(wireBytes:number){
  const encoded=4*Math.ceil(wireBytes/3);
  return headerAllowance+encoded+2*Math.ceil(encoded/76);
}

export async function sendBatch(key:CryptoKey,batch:readonly Transfer[],
  send:(wire:Uint8Array<ArrayBuffer>)=>Promise<void>,limit=mailSizeLimit){
  async function pack(packets:readonly Packet[]){
    const data=encoder.encode(JSON.stringify({packets}));
    if(data.length>packetLimit)return;
    const wire=await sealPacket(key,data);
    if(mailSize(wire.length)<=limit)return wire;
  }
  async function sendGrouped(packets:readonly Packet[]){
    let start=0;
    while(start<packets.length){
      const all=await pack(packets.slice(start));
      if(all){await send(all);return;}
      const first=await pack(packets.slice(start,start+1));
      if(!first)throw Error('packetTooLarge');
      let wire=first,fit=start+1,oversized=packets.length;
      while(fit+1<oversized){
        const end=fit+Math.floor((oversized-fit)/2);
        const candidate=await pack(packets.slice(start,end));
        if(candidate){wire=candidate;fit=end;}
        else oversized=end;
      }
      await send(wire);
      start=fit;
    }
  }
  let queued:Packet[]=[];
  let queueBytes=16;
  async function queue(packet:Packet,metadataSize:number){
    const size=packet.body.length+metadataSize+80;
    if(queueBytes+size>packetLimit){
      await sendGrouped(queued);
      queued=[];
      queueBytes=16;
    }
    queued.push(packet);
    queueBytes+=size;
  }
  for(const {event,bytes} of batch){
    const metadataSize=encoder.encode(JSON.stringify(event)).length;
    if(4*Math.ceil(bytes.length/3)+metadataSize+96<=packetLimit){
      const whole={event,part:0,count:1,body:b64(bytes)};
      if((limit>=mailSizeLimit&&bytes.length<=batchPartSize)||await pack([whole])){
        await queue(whole,metadataSize);
        continue;
      }
    }
    // Allow for both Base64 layers when a server advertises a smaller limit.
    const room=limit-headerAllowance-2*metadataSize-1024;
    const partSize=Math.min(batchPartSize,Math.floor(room*0.54));
    if(partSize<1024)throw Error('packetTooLarge');
    const count=Math.ceil(bytes.length/partSize);
    for(let part=0;part<count;part++){
      const body=b64(bytes.subarray(part*partSize,(part+1)*partSize));
      await queue({event,part,count,body,partSize},metadataSize);
    }
  }
  await sendGrouped(queued);
}

export function packetBytes(packet:Packet,partSize:number){
  const bytes=un64(packet.body);
  const size=packet.count===1 ? packet.event.size : Math.min(partSize,packet.event.size-packet.part*partSize);
  if(bytes.length!==size)throw Error('invalidPacket');
  return bytes;
}
