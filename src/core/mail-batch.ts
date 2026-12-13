import {b64,un64,type Packet,type Transfer} from './folder-sync';
import {currentMailFormat,packetLimit,prepareSegments,encryptPacket,wireOverhead} from './mail-packet';

export const partSizes={2:240*1024,3:1536*1024,4:2560*1024,5:2560*1024};
const batchPartSize=partSizes[currentMailFormat];
export const mailSizeLimit=5*1024*1024;
const headerAllowance=4096;
const encoder=new TextEncoder();

// Only the Base64 alphabet goes between the quotes. Keep arbitrary event
// strings JSON-escaped and avoid building another body-sized JSON string.
function serialize(metadata:string,part:number,count:number,body:string,partSize?:number){
  const head=encoder.encode(`{"event":${metadata},"part":${part},"count":${count},"body":"`);
  const tail=partSize===undefined?'"}':`","partSize":${partSize}}`;
  const bytes=new Uint8Array(head.length+body.length+tail.length);
  bytes.set(head);
  encoder.encodeInto(body,bytes.subarray(head.length));
  encoder.encodeInto(tail,bytes.subarray(head.length+body.length));
  return bytes;
}

export function mailSize(wireBytes:number){
  const encoded=4*Math.ceil(wireBytes/3);
  return headerAllowance+encoded+2*Math.ceil(encoded/76);
}

export type OutgoingPart={id:string;layout:string;part:number};
type MailReceipts={
  confirmed:(part:OutgoingPart)=>boolean;
  confirm:(parts:readonly OutgoingPart[])=>Promise<void>;
};

export async function sendBatch(key:CryptoKey,batch:readonly Transfer[],
  send:(wire:Uint8Array<ArrayBuffer>)=>Promise<void>,limit=mailSizeLimit,receipts?:MailReceipts){
  // Find the exact body budget after MIME wrapping and the fixed encrypted envelope.
  let low=0,high=packetLimit+1;
  while(low+1<high){
    const mid=Math.floor((low+high)/2);
    if(mailSize(mid+wireOverhead)<=limit)low=mid;
    else high=mid;
  }
  const maxBody=mailSize(low+wireOverhead)<=limit?low:-1;
  const prefix=encoder.encode('{"packets":[');
  const comma=encoder.encode(',');
  const suffix=encoder.encode(']}');
  const overhead=prefix.length+suffix.length-1;
  type Serialized={content:ReturnType<typeof serialize>;receipt:OutgoingPart;prepared?:Uint8Array<ArrayBuffer>};
  const layout=(event:string,count:number,partSize:number)=>JSON.stringify([currentMailFormat,event,count,partSize]);
  async function pack(packets:readonly Serialized[],start:number,end:number,length:number){
    if(length>packetLimit)return;
    const one=end===start+1?packets[start]:undefined;
    if(one?.prepared)return one.prepared;
    // Share immutable packet bytes across size probes. Only the raw fallback
    // needs a contiguous copy of this candidate.
    const segments=[prefix];
    for(let i=start;i<end;i++){
      if(i!==start)segments.push(comma);
      segments.push(packets[i]!.content);
    }
    segments.push(suffix);
    return prepareSegments(segments,maxBody);
  }
  const empty=new Uint8Array();
  let estimate:number|undefined;
  async function sendGrouped(packets:readonly Serialized[]){
    const offsets=[0];
    for(const packet of packets)offsets.push(offsets.at(-1)!+packet.content.length+1);
    let start=0;
    while(start<packets.length){
      const size=(end:number)=>overhead+offsets[end]!-offsets[start]!;
      const probe=(end:number)=>pack(packets,start,end,size(end));
      let fit=start;
      let fail:number;
      let guess=packets.length;
      let payload:Awaited<ReturnType<typeof probe>>;
      if(estimate!==undefined){
        let near=start+1,far=packets.length+1;
        while(near+1<far){
          const mid=Math.floor((near+far)/2);
          if(size(mid)<=estimate)near=mid;
          else far=mid;
        }
        guess=near;
      }
      // Grow from the previous successful byte count. Only the initial probe
      // starts at the end of the queue, where highly compressible batches fit.
      for(;;){
        const candidate=await probe(guess);
        if(!candidate){fail=guess;break;}
        payload=candidate;
        fit=guess;
        if(fit===packets.length){fail=fit+1;break;}
        guess=Math.min(packets.length,fit+Math.max(1,fit-start));
      }
      while(fit+1<fail){
        const end=Math.floor((fit+fail)/2);
        const candidate=await probe(end);
        if(candidate){fit=end;payload=candidate;}
        else fail=end;
      }
      if(!payload)throw Error('packetTooLarge');
      estimate=size(fit);
      // Probes never revisit the selected range. Release the bodies before encryption.
      for(let i=start;i<fit;i++){
        packets[i]!.content=empty;
        delete packets[i]!.prepared;
      }
      const wire=await encryptPacket(key,payload);
      payload=undefined;
      await send(wire);
      if(receipts)await receipts.confirm(packets.slice(start,fit).map(packet=>packet.receipt));
      start=fit;
    }
  }
  let queued:Serialized[]=[];
  let queueBytes=overhead;
  let preparedBytes=0;
  async function queue(packet:Serialized){
    const size=packet.content.length+1;
    if(queueBytes+size>packetLimit){
      await sendGrouped(queued);
      queued=[];
      queueBytes=overhead;
      preparedBytes=0;
    }
    const reserved=packet.prepared?.byteLength??0;
    if(preparedBytes+reserved>mailSizeLimit)delete packet.prepared;
    else preparedBytes+=reserved;
    queued.push(packet);
    queueBytes+=size;
  }
  for(const {event,bytes} of batch){
    const metadata=JSON.stringify(event);
    const metadataSize=encoder.encode(metadata).length;
    const complete={id:event.id,layout:layout(metadata,1,0),part:0};
    if(receipts?.confirmed(complete))continue;
    if(4*Math.ceil(bytes.length/3)+metadataSize+96<=packetLimit){
      const item:Serialized={content:serialize(metadata,0,1,b64(bytes)),receipt:complete};
      if(!(limit>=mailSizeLimit&&bytes.length<=batchPartSize)){
        item.prepared=await pack([item],0,1,overhead+item.content.length+1);
      }
      if((limit>=mailSizeLimit&&bytes.length<=batchPartSize)||item.prepared){
        await queue(item);
        continue;
      }
    }
    // Allow for both Base64 layers when a server advertises a smaller limit.
    const room=limit-headerAllowance-2*metadataSize-1024;
    const partSize=Math.min(batchPartSize,Math.floor(room*0.54));
    if(partSize<1024)throw Error('packetTooLarge');
    const count=Math.ceil(bytes.length/partSize);
    const shape=layout(metadata,count,partSize);
    for(let part=0;part<count;part++){
      const receipt={id:event.id,layout:shape,part};
      if(receipts?.confirmed(receipt))continue;
      const body=b64(bytes.subarray(part*partSize,(part+1)*partSize));
      await queue({content:serialize(metadata,part,count,body,partSize),receipt});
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
