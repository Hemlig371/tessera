import {Capacitor,registerPlugin} from '@capacitor/core';
import {invoke} from '@tauri-apps/api/core';
import type {MailAccount} from '../core/mail-account';
import {b64,un64} from '../core/folder-sync';
import {openPacket,type MailFormat} from '../core/mail-packet';

export type Item = {uid:number;source:string;payload:string};
export type Page = {uidValidity:string;lastFetchedUid:string;messages:Item[];invalidMessages?:{uid:number;source?:string|null}[]};
const android = registerPlugin<{
  send(args:object):Promise<void>; fetch(args:object):Promise<Page>; smtpSize(args:object):Promise<{bytes?:number}>
}>('SyncMail');

export async function serverMailLimit(account:MailAccount){
  if(Capacitor.getPlatform()==='android')return (await android.smtpSize(account)).bytes;
  return invoke<number|null>('sync_mail_smtp_size',{args:account});
}

export async function sendWorkspacePacket(account:MailAccount,workspaceId:string,wire:Uint8Array<ArrayBuffer>) {
  const args = {...account,kind:'packet',source:workspaceId,id:crypto.randomUUID(),offset:-1,payload:b64(wire)};
  if (Capacitor.getPlatform()==='android') await android.send(args);
  else await invoke('sync_mail_send',{args});
}

export async function fetchWorkspacePage(account:MailAccount,afterUid:number) {
  const args = {...account,afterUid,limit:2};
  return Capacitor.getPlatform()==='android' ? android.fetch(args) : invoke<Page>('sync_mail_fetch',{args});
}
export async function decryptMailItem(item:Item,key:CryptoKey,format:MailFormat) {
  return openPacket(key,un64(item.payload),format);
}
