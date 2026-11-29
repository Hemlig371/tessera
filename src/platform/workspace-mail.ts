import {Capacitor,registerPlugin} from '@capacitor/core';
import {invoke} from '@tauri-apps/api/core';
import {mailAccount} from '../core/mail-account';
import {openPacket, sealPacket} from '../core/mail-packet';

type Account = ReturnType<typeof mailAccount>;
type Item = {uid:number;source:string;payload:string};
type Page = {uidValidity:string;lastFetchedUid:string;messages:Item[]};
const android = registerPlugin<{
  send(args:object):Promise<void>; fetch(args:object):Promise<Page>
}>('SyncMail');

function base64(bytes:Uint8Array) {
  let raw = '';
  for (let i=0;i<bytes.length;i+=8192) raw += String.fromCharCode(...bytes.subarray(i,i+8192));
  return btoa(raw);
}
export async function sendWorkspacePacket(account:Account,key:CryptoKey,workspaceId:string,data:Uint8Array<ArrayBuffer>) {
  const wire = await sealPacket(key,data);
  const args = {...account,kind:'packet',source:workspaceId,id:crypto.randomUUID(),offset:-1,payload:base64(wire)};
  if (Capacitor.getPlatform()==='android') await android.send(args);
  else await invoke('sync_mail_send',{args});
}

export async function fetchWorkspacePage(account:Account,afterUid:number) {
  const args = {...account,afterUid,limit:16};
  return Capacitor.getPlatform()==='android' ? android.fetch(args) : invoke<Page>('sync_mail_fetch',{args});
}
export async function decryptMailItem(item:Item,key:CryptoKey) {
  return openPacket(key,Uint8Array.from(atob(item.payload),c=>c.charCodeAt(0)));
}
