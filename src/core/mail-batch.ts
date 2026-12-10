import {b64,un64,type Packet,type Transfer} from './folder-sync';
import {currentMailFormat,packetLimit,preparePacket,encryptPacket,wireOverhead} from './mail-packet';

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
  // Find the exact body budget after MIME wrapping and the fixed encrypted envelope.
  let low=0,high=packetLimit+1;
  while(low+1<high){
    const mid=Math.floor((low+high)/2);
    if(mailSize(mid+wireOverhead)<=limit)low=mid;
    else high=mid;
  }
  const maxBody=mailSize(low+wireOverhead)<=limit?low:-1;
  async function pack(packets:readonly Packet[]){
    const data=encoder.encode(JSON.stringify({packets}));
    if(data.length<=packetLimit)return preparePacket(data,maxBody);
  }
  async function sendGrouped(packets:readonly Packet[]){
    let start=0;
    while(start<packets.length){
      const all=await pack(packets.slice(start));
      if(all){await send(await encryptPacket(key,all));return;}
      if(start+1===packets.length)throw Error('packetTooLarge');
      const first=packets[start]!;
      const firstData=encoder.encode(JSON.stringify({packets:[first]}));
      if(firstData.length>packetLimit)throw Error('packetTooLarge');
      let payload=firstData.length<=maxBody?undefined:await preparePacket(firstData,maxBody);
      if(firstData.length>maxBody&&!payload)throw Error('packetTooLarge');
      let fit=start+1,oversized=packets.length;
      while(fit+1<oversized){
        const end=fit+Math.floor((oversized-fit)/2);
        const candidate=await pack(packets.slice(start,end));
        if(candidate){payload=candidate;fit=end;}
        else oversized=end;
      }
      payload??=await preparePacket(firstData,maxBody);
      if(!payload)throw Error('packetTooLarge');
      await send(await encryptPacket(key,payload));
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
