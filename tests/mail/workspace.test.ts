import {expect,it} from 'vitest';
import {importWorkspaceKey,openPacket,sealPacket} from '../../src/core/mail-packet';
import {mailAccount} from '../../src/core/mail-account';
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
