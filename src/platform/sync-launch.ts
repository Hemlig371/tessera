import {Capacitor,registerPlugin} from '@capacitor/core';
import {invoke} from '@tauri-apps/api/core';
import {listen} from '@tauri-apps/api/event';

const desktop=Capacitor.getPlatform()!=='android';
const android=registerPlugin<{quiet():Promise<{enabled:boolean}>; report(args:{message:string}):Promise<void>}>('SyncLaunch');

export const quietLaunch=async()=>desktop?invoke<boolean>('workspace_quiet_launch'):(await android.quiet()).enabled;
export const reportSync=(message:string)=>desktop?invoke<void>('workspace_report_sync',{message}):android.report({message});
export const hideQuietWindow=()=>desktop?invoke<void>('workspace_hide_quiet_window'):Promise.resolve();
export const listenForSync=(callback:()=>void)=>desktop?listen('workspace-sync-requested',callback):Promise.resolve(undefined);
