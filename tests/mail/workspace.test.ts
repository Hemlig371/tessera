import {randomBytes} from 'node:crypto';
import {expect,it} from 'vitest';
import {importWorkspaceKey,openPacket,sealPacket} from '../../src/core/mail-packet';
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
    bytes,event:{op:'file' as const,id:crypto.randomUUID(),device,path:'file-'+index,
      base:null,hash:await digest(bytes),time:1,size:bytes.length},
  })));
  const messages:Packet[][]=[];
  await sendBatch(key,batch,async wire=>{
    expect(mailSize(wire.length)).toBeLessThanOrEqual(mailSizeLimit);
    const {packets}=JSON.parse(new TextDecoder().decode(await openPacket(key,wire))) as {packets:Packet[]};
    messages.push(packets);
  });
  expect(messages.map(letter=>letter.map(({count,part})=>({count,part})))).toEqual([
    [{count:2,part:0}], [{count:2,part:1},{count:1,part:0}],
  ]);
});
