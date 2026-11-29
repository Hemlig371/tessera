import {execFileSync} from 'node:child_process';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';

const adb=(...args)=>execFileSync('adb',args,{encoding:'utf8'});
const id='app.tessera.personal';
const tile=id+'/.WorkspaceSyncTile';
adb('shell','pm','grant',id,'android.permission.POST_NOTIFICATIONS');
adb('shell','cmd','statusbar','expand-settings');
adb('shell','cmd','statusbar','add-tile',tile);
await delay(1500);
adb('shell','cmd','statusbar','click-tile',tile);

let reported=false, stopped=false;
for(let attempt=0;attempt<60&&!(reported&&stopped);attempt++){
  await delay(500);
  reported=adb('shell','dumpsys','notification','--noredact').includes('Сначала настройте рабочую папку');
  if(reported)stopped=!adb('shell','dumpsys','activity','services',id).includes('SyncForegroundService');
}
assert.ok(reported,'Packaged Quick Settings tile should report missing setup');
assert.ok(stopped,'One-shot service should terminate after reporting its result');
