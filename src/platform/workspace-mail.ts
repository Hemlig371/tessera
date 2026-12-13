import {Capacitor,registerPlugin} from '@capacitor/core';
import {invoke} from '@tauri-apps/api/core';
import type {MailAccount} from '../core/mail-account';
import {b64,un64} from '../core/folder-sync';
import {openPacket,type MailFormat} from '../core/mail-packet';

export type Item = {uid:number;source:string;payload:string};
export type Page = {uidValidity:string;lastFetchedUid:string;messages:Item[];invalidMessages?:{uid:number;source?:string|null}[]};
const android = registerPlugin<{
  send(args:object):Promise<void>; fetch(args:object):Promise<Page>; smtpSize(args:object):Promise<{bytes?:number}>; close(args:object):Promise<void>
}>('SyncMail');

export async function serverMailLimit(account:MailAccount,sessionId?:string){
  if(Capacitor.getPlatform()==='android')return (await android.smtpSize({...account,sessionId})).bytes;
  return invoke<number|null>('sync_mail_smtp_size',{args:{...account,sessionId}});
}

export async function sendWorkspacePacket(account:MailAccount,workspaceId:string,wire:Uint8Array<ArrayBuffer>,sessionId?:string) {
  const args = {...account,sessionId,kind:'packet',source:workspaceId,id:crypto.randomUUID(),offset:-1,payload:b64(wire)};
  if (Capacitor.getPlatform()==='android') await android.send(args);
  else await invoke('sync_mail_send',{args});
}

export async function fetchWorkspacePage(account:MailAccount,afterUid:number,sessionId?:string,limit=16) {
  const args = {...account,sessionId,afterUid,limit};
  return Capacitor.getPlatform()==='android' ? android.fetch(args) : invoke<Page>('sync_mail_fetch',{args});
}
export async function closeMailSession(sessionId:string){
  if(Capacitor.getPlatform()==='android')await android.close({sessionId});
  else await invoke('sync_mail_close',{sessionId});
}
export async function decryptMailItem(item:Item,key:CryptoKey,format:MailFormat) {
  return openPacket(key,un64(item.payload),format);
}
