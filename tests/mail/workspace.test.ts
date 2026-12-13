import {randomBytes} from 'node:crypto';
import {gzipSync,gunzipSync} from 'node:zlib';
import {expect,it,vi} from 'vitest';
import {importWorkspaceKey,openPacket,preparePacket,prepareSegments,sealPacket} from '../../src/core/mail-packet';
import {mailAccount} from '../../src/core/mail-account';
import {mailSize,mailSizeLimit,packetBytes,sendBatch} from '../../src/core/mail-batch';
import {digest,type Operation,type Packet} from '../../src/core/folder-sync';
it.each(['mail.ru','yandex.ru','gmail.com'])('uses the same mailbox at %s',domain=>{
  const address='owner@'+domain;
  expect(mailAccount(address,'app-pass')).toMatchObject({address,user:address,imapPort:993,smtpPort:465});
});
it('compresses, authenticates and decrypts a file payload',async()=>{
  const key=await importWorkspaceKey(crypto.getRandomValues(new Uint8Array(32)));
  const bytes=new TextEncoder().encode('private note '.repeat(1000));
  const wire=await sealPacket(key,bytes);
  expect(wire.length).toBeLessThan(bytes.length);
  expect(await openPacket(key,wire)).toEqual(bytes);
  wire[wire.length-1]=wire[wire.length-1]!^1;
  await expect(openPacket(key,wire)).rejects.toThrow();
});

it('keeps a compressible file larger than a fragment together and below the MIME limit',async()=>{
  const key=await importWorkspaceKey(crypto.getRandomValues(new Uint8Array(32)));
  const bytes=new Uint8Array(2_600_000).fill(65);
  const event:Operation={op:'file',id:crypto.randomUUID(),device:crypto.randomUUID(),path:'large.txt',
    base:null,hash:await digest(bytes),time:1,size:bytes.length};
  const messages:Uint8Array<ArrayBuffer>[]=[];
  await sendBatch(key,[{event,bytes}],async wire=>{messages.push(wire);});
  expect(messages).toHaveLength(1);
  const wire=messages[0]!;
  expect(mailSize(wire.length)).toBeLessThanOrEqual(mailSizeLimit);
  const {packets}=JSON.parse(new TextDecoder().decode(await openPacket(key,wire))) as {packets:Packet[]};
  expect(packets).toHaveLength(1);
  const packet=packets[0]!;
  expect(packet).toMatchObject({event,part:0,count:1});
  expect(await digest(packetBytes(packet,bytes.length))).toBe(event.hash);
});

it('uses the space in the last fragment letter for the next file',async()=>{
  const key=await importWorkspaceKey(crypto.getRandomValues(new Uint8Array(32)));
  const device=crypto.randomUUID();
  const files=[Uint8Array.from(randomBytes(4_400_000)),new TextEncoder().encode('small file')];
  const batch=await Promise.all(files.map(async (bytes,index)=>({
    bytes,event:{op:'file' as const,id:crypto.randomUUID(),device,path:'файл-🧩-"'+index,
      base:null,hash:await digest(bytes),time:1,size:bytes.length},
  })));
  const messages:Packet[][]=[];
  await sendBatch(key,batch,async wire=>{
    expect(mailSize(wire.length)).toBeLessThanOrEqual(mailSizeLimit);
    const text=new TextDecoder().decode(await openPacket(key,wire));
    const {packets}=JSON.parse(text) as {packets:Packet[]};
    const expected=packets.map(({part,count,partSize,event})=>{
      const file=batch.find(file=>file.event.id===event.id)!;
      const size=partSize??file.bytes.length;
      const body=Buffer.from(file.bytes.subarray(part*size,(part+1)*size)).toString('base64');
      return {event:file.event,part,count,body,partSize};
    });
    expect(text).toBe(JSON.stringify({packets:expected}));
    messages.push(packets);
  });
  expect(messages.map(letter=>letter.map(({count,part})=>({count,part})))).toEqual([
    [{count:2,part:0}], [{count:2,part:1},{count:1,part:0}],
  ]);
});

it('keeps the existing encrypted envelope and raw and gzip payloads',async()=>{
  const key=await importWorkspaceKey(crypto.getRandomValues(new Uint8Array(32)));
  for(const [bytes,flag] of [[Uint8Array.of(42),0],[new Uint8Array(16384).fill(42),1]] as const){
    const wire=await sealPacket(key,bytes);
    const magic=wire.slice(0,8);
    expect(new TextDecoder().decode(magic)).toBe('TESSERA5');
    const payload=new Uint8Array(await crypto.subtle.decrypt({
      name:'AES-GCM',iv:wire.slice(8,20),additionalData:magic,tagLength:128
    },key,wire.slice(20)));
    expect(payload[0]).toBe(flag);
    const restored=flag?gunzipSync(payload.subarray(1)):payload.subarray(1);
    expect(Uint8Array.from(restored)).toEqual(bytes);
  }
});

it.each([2,3,4,5] as const)('opens legacy format %i envelopes',async format=>{
  const key=await importWorkspaceKey(crypto.getRandomValues(new Uint8Array(32)));
  const bytes=new TextEncoder().encode('old reader fixture');
  const magic=new TextEncoder().encode('TESSERA'+format);
  const iv=crypto.getRandomValues(new Uint8Array(12));
  const compressed=gzipSync(bytes);
  const payload=Uint8Array.of(1,...compressed);
  const ciphertext=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:magic},key,payload);
  const wire=Uint8Array.of(...magic,...iv,...new Uint8Array(ciphertext));
  expect(await openPacket(key,wire,format)).toEqual(bytes);
});

it('stops feeding gzip once the MIME body budget is exceeded',async()=>{
  const compression=globalThis.CompressionStream;
  let inputBytes=0;
  vi.stubGlobal('CompressionStream',new Proxy(compression,{construct(target,args){
    const stream=Reflect.construct(target,args) as CompressionStream;
    const writer=stream.writable.getWriter();
    return {
      readable:stream.readable,
      writable:new WritableStream<Uint8Array<ArrayBuffer>>({
        write(chunk){inputBytes+=chunk.length;return writer.write(chunk);},
        close(){return writer.close();},
        abort(reason){return writer.abort(reason);}
      })
    };
  }}));
  try{
    const input=Uint8Array.from(randomBytes(1024*1024));
    expect(await preparePacket(input,64*1024)).toBeUndefined();
    expect(inputBytes).toBeGreaterThan(64*1024);
    expect(inputBytes).toBeLessThan(input.length/2);
  }finally{vi.unstubAllGlobals();}
});

it('preserves selected payloads across failed larger probes and subsequent groups',async()=>{
  const key=await importWorkspaceKey(crypto.getRandomValues(new Uint8Array(32)));
  const bytes=Uint8Array.from(randomBytes(360_000));
  const event:Operation={op:'file',id:crypto.randomUUID(),device:crypto.randomUUID(),path:'parts.bin',
    base:null,hash:await digest(bytes),time:1,size:bytes.length};
  const limit=96*1024;
  const messages:Uint8Array<ArrayBuffer>[]=[];
  await sendBatch(key,[{event,bytes}],async wire=>{messages.push(wire);},limit);
  const restored=new Uint8Array(bytes.length);
  let next=0;
  expect(messages.length).toBeGreaterThan(2);
  for(const wire of messages){
    expect(mailSize(wire.length)).toBeLessThanOrEqual(limit);
    const {packets}=JSON.parse(new TextDecoder().decode(await openPacket(key,wire))) as {packets:Packet[]};
    for(const packet of packets){
      expect(packet.event).toEqual(event);
      expect(packet.part).toBe(next++);
      const size=packet.partSize!;
      restored.set(packetBytes(packet,size),packet.part*size);
    }
  }
  expect(await digest(restored)).toBe(event.hash);
});

it('preserves raw fallback, gzip and size checks across segment boundaries',async()=>{
  for(const input of [Uint8Array.of(42,0,9),new Uint8Array(180_000).fill(23)]){
    const segments=[input.subarray(0,1),new Uint8Array(),input.subarray(1)];
    const expected=await preparePacket(input);
    expect(await prepareSegments(segments,input.length)).toEqual(expected);
    expect(await prepareSegments(segments,expected!.length-2)).toBeUndefined();
  }
});
