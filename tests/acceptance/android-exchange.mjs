import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {address,password,invitation,fixture,startMailbox,stop,waitFor} from './isolated-mailbox.mjs';

assert.equal(process.env.GITHUB_ACTIONS,'true');
const [, , inbound,outbound]=process.argv;
assert.ok(inbound&&outbound);
const dir=await mkdtemp(join(tmpdir(),'tessera-android-exchange-'));
const adb=(...args)=>execFileSync('adb',args,{encoding:'utf8',timeout:30000}).trim();
const id='app.tessera.personal';
const folder='/sdcard/Documents/TesseraAcceptance';
const dumpPath='/sdcard/tessera-acceptance.xml';
const shell=(...args)=>adb('shell',...args);
const nodes=()=>{shell('uiautomator','dump',dumpPath);return shell('cat',dumpPath).match(/<node\s[^>]+>/g)??[];};
const attribute=(node,name)=>new RegExp('(?:^| )'+name+'="([^"]*)"').exec(node)?.[1]??'';
const label=(node,text)=>[attribute(node,'text'),attribute(node,'content-desc')].includes(text);
const tap=node=>{
  const points=attribute(node,'bounds').match(/\d+/g).map(Number);
  shell('input','tap',String(Math.floor((points[0]+points[2])/2)),String(Math.floor((points[1]+points[3])/2)));
};
async function find(predicate,message){
  let node;
  await waitFor(()=>node=nodes().find(predicate),message,12);
  return node;
}
const clickText=async text=>tap(await find(node=>label(node,text)&&attribute(node,'enabled')==='true','Cannot find '+text));
async function input(index,value){
  const node=(await findInputs())[index];
  tap(node);
  // Public fixture values are restricted to the characters Android's input command supports.
  assert.match(value,/^[A-Za-z0-9+/=@.:-]+$/);
  shell('input','text',value);
  shell('input','keyevent','4');
}
async function findInputs(){
  let inputs;
  await waitFor(()=>{
    inputs=nodes().filter(node=>attribute(node,'class')==='android.widget.EditText');
    return inputs.length>=3;
  },'Tessera connection fields did not appear',12);
  return inputs;
}

let mailbox;
try{
  mailbox=await startMailbox(dir);
  await mailbox.importMessages(inbound);
  const previous=new Set(mailbox.uids());

  const hash=execFileSync('openssl',['x509','-in',mailbox.cert,'-subject_hash_old','-noout'],{encoding:'utf8'}).trim();
  assert.match(hash,/^[a-f0-9]{8}$/);
  const remoteCert='/system/etc/security/cacerts/'+hash+'.0';
  adb('push',mailbox.cert,remoteCert);
  shell('chmod','644',remoteCert);
  shell('restorecon',remoteCert);
  const hosts=join(dir,'hosts');
  await writeFile(hosts,shell('cat','/system/etc/hosts')+'\n127.0.0.1 smtp.mail.ru imap.mail.ru\n');
  adb('push',hosts,'/system/etc/hosts');
  shell('chmod','644','/system/etc/hosts');
  shell('restorecon','/system/etc/hosts');
  adb('reverse','tcp:465','tcp:3465');
  adb('reverse','tcp:993','tcp:3993');
  shell('svc','wifi','disable');
  shell('svc','data','disable');

  shell('mkdir','-p',folder);
  shell('am','start','-W',id+'/.MainActivity');
  await clickText('Выбрать папку');
  await waitFor(()=>/mResumedActivity.*documentsui|topResumedActivity.*documentsui/i.test(
    shell('dumpsys','activity','activities')),'Tessera did not open the Android folder picker');
  const documentLabel=node=>label(node,'Documents');
  const testFolder=node=>label(node,'TesseraAcceptance');
  const drawer=node=>/^(Show roots|Open navigation drawer)$/i.test(attribute(node,'content-desc'));
  const first=await find(node=>testFolder(node)||documentLabel(node)||drawer(node),
    'System folder picker did not show a directory or navigation');
  if(!testFolder(first)){
    if(drawer(first)&&!nodes().some(documentLabel)){
      tap(first);
      const model=shell('getprop','ro.product.model');
      tap(await find(node=>[model,'Internal storage'].some(name=>label(node,name)),'Internal storage unavailable'));
    }
    tap(await find(documentLabel,'Documents folder unavailable'));
  }
  await clickText('TesseraAcceptance');
  tap(await find(node=>attribute(node,'resource-id').endsWith(':id/action_menu_select')||
    ['Use this folder','USE THIS FOLDER'].some(text=>label(node,text)),'Folder selection button unavailable'));
  tap(await find(node=>attribute(node,'resource-id')==='android:id/button1'||label(node,'Allow'),'Folder permission confirmation unavailable'));

  await input(0,address);
  await input(1,password);
  await input(2,invitation);
  await clickText('Синхронизировать');
  const received=join(dir,'desktop.bin');
  await waitFor(async()=>{
    if(shell('if test -f '+folder+'/fixture.bin; then echo ready; fi')!=='ready')return false;
    adb('pull',folder+'/fixture.bin',received);
    return (await readFile(received)).equals(fixture(1));
  },'Android did not restore the exact file sent by desktop',140);
  console.log('Signed Android APK restored the exact file sent by desktop.');

  await find(node=>/^Почта приняла:.*Обновлено: 1/.test((attribute(node,'text')+' '+attribute(node,'content-desc')).trim()),
    'Android did not report the restored file');
  const local=join(dir,'android.bin');
  await writeFile(local,fixture(2));
  adb('push',local,folder+'/android.bin');
  shell('pm','grant',id,'android.permission.POST_NOTIFICATIONS');
  shell('input','keyevent','KEYCODE_HOME');
  shell('cmd','statusbar','expand-settings');
  shell('cmd','statusbar','add-tile',id+'/.WorkspaceSyncTile');
  await delay(2000);
  shell('cmd','statusbar','click-tile',id+'/.WorkspaceSyncTile');
  const newUids=()=>mailbox.uids().filter(uid=>!previous.has(uid));
  const notifications=()=>shell('dumpsys','notification','--noredact');
  const stopped=()=>!shell('dumpsys','activity','services',id).includes('SyncForegroundService');
  await waitFor(()=>{
    const report=notifications();
    for(const failure of ['Обмен не завершён','Сначала настройте рабочую папку','Почта приняла: 0','Синхронизация уже идёт']){
      if(report.includes(failure))throw Error('Android tile reported: '+failure);
    }
    return report.includes('Почта приняла: 1')&&stopped();
  },'Android tile did not report success and stop',100);
  assert.ok(newUids().length,'Android tile did not deliver mail');
  await mailbox.exportMessages(outbound,newUids());
  console.log('Signed Android APK sent a file via the tile, reported success and stopped its service.');
}finally{
  for(const port of ['tcp:465','tcp:993']){
    try{adb('reverse','--remove',port);}catch{/* Emulator job can also end before routing is ready. */}
  }
  await stop(mailbox?.server);
  await rm(dir,{recursive:true,force:true});
}
