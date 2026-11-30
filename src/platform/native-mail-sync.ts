import {Capacitor} from '@capacitor/core';
export function nativeMailSyncSupported():boolean {
  return Capacitor.getPlatform()==='android' || (typeof window!=='undefined' && '__TAURI_INTERNALS__' in window);
}
