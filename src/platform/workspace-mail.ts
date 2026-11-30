import {Capacitor,registerPlugin} from '@capacitor/core';
import {invoke} from '@tauri-apps/api/core';
import {mailAccount} from '../core/mail-account';
import {b64,un64} from '../core/folder-sync';
import {openPacket,type MailFormat} from '../core/mail-packet';

type Account = ReturnType<typeof mailAccount>;
export type Item = {uid:number;source:string;payload:string};
export type Page = {uidValidity:string;lastFetchedUid:string;messages:Item[]};
const android = registerPlugin<{
  send(args:object):Promise<void>; fetch(args:object):Promise<Page>
}>('SyncMail');

export async function sendWorkspacePacket(account:Account,workspaceId:string,wire:Uint8Array<ArrayBuffer>) {
  const args = {...account,kind:'packet',source:workspaceId,id:crypto.randomUUID(),offset:-1,payload:b64(wire)};
  if (Capacitor.getPlatform()==='android') await android.send(args);
  else await invoke('sync_mail_send',{args});
}

export async function fetchWorkspacePage(account:Account,afterUid:number) {
  const args = {...account,afterUid,limit:2};
  return Capacitor.getPlatform()==='android' ? android.fetch(args) : invoke<Page>('sync_mail_fetch',{args});
}
export async function decryptMailItem(item:Item,key:CryptoKey,format:MailFormat) {
  return openPacket(key,un64(item.payload),format);
}
