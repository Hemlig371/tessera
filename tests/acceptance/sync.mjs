// Run the compiled app in isolated browser profiles with real directories.
// Adapters replace OS dialogs, keychains and mail delivery.
import {tlsMail} from './tls-mail.mjs';
import {chromium} from 'playwright';
import {mkdtemp,mkdir,writeFile,readFile,readdir,stat,rm,unlink,rmdir,utimes} from 'node:fs/promises';
import {createHash,randomBytes} from 'node:crypto';
import {join,dirname} from 'node:path';
import {tmpdir} from 'node:os';
import {createServer} from 'node:http';
import assert from 'node:assert/strict';
import {installCounters,runSyncPerformance} from './sync-performance.mjs';

const performanceMode=process.argv.includes('--performance');

const temp=await mkdtemp(join(tmpdir(),'tessera-sync-'));
const server=createServer(async(req,res)=>{
  try{
    const url=new URL(req.url,'http://localhost');
    const data=await readFile(join('dist',url.pathname==='/'?'index.html':url.pathname));
    res.setHeader('Content-Type',url.pathname.endsWith('.js')?'application/javascript':url.pathname.endsWith('.css')?'text/css':'text/html');
    res.end(data);
  }catch{res.statusCode=404;res.end();}
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH||undefined,args:['--no-sandbox']});
const tls=!performanceMode&&process.env.TESSERA_TEST_CA?tlsMail(temp,process.env.TESSERA_TEST_CA):null;
const messages=[];
let uidValidity='1';
let cutoff=Infinity;
let sendFailure;
let failFetchAfter=Infinity;
let advertisedSize=null;
let failAfter=Infinity;
let interrupted;
async function device(name,oneShot){
  const dir=join(temp,name);await mkdir(dir);
  const ctx=await browser.newContext();const page=await ctx.newPage();const secrets=new Map();
  const reports=[];
  const fetches=[];
  const smtpProfiles=[];
  let metrics;
  let started;
  if(oneShot){
    secrets.set('mail-credentials',JSON.stringify({address:'test@mail.ru',password:'local-test-only'}));
    secrets.set('group-key',oneShot);
    await writeFile(join(dir,'one-shot.txt'),'one shot');
  }
  await page.exposeFunction('nativeInvoke',async(cmd,arg)=>{
    if(metrics){
      const label=cmd==='workspace_io'?arg.op:cmd;
      metrics.calls[label]=(metrics.calls[label]??0)+1;
      if(cmd==='sync_mail_send'){
        metrics.firstSendMs??=globalThis.performance.now()-started;
        metrics.offeredPayloadChars+=arg.args.payload.length;
      }
    }
    if(cmd==='workspace_launch_mode')return !!oneShot;
    if(cmd==='workspace_report_sync'){reports.push(arg.message);return;}
    if(cmd==='workspace_choose')return dir;
    if(cmd==='sync_secret_load')return secrets.get(arg.name)||null;
    if(cmd==='sync_secret_store'){secrets.set(arg.name,arg.value);return;}
    if(cmd==='sync_mail_close')return;
    if(cmd==='sync_mail_smtp_size'){
      const {smtpHost,smtpPort,smtpSecurity,user}=arg.args;
      smtpProfiles.push({smtpHost,smtpPort,smtpSecurity,user});
      return advertisedSize;
    }
    if(cmd==='sync_mail_send'){
      const message={uid:messages.length+1,source:arg.args.source,payload:arg.args.payload};
      if(advertisedSize)assert.ok(message.payload.length+2*Math.ceil(message.payload.length/76)+4096<=advertisedSize);
      if(sendFailure)throw Error(sendFailure);
      if(failAfter--===0){interrupted=message;throw Error('simulated SMTP interruption');}
      if(tls)await tls.send(arg.args);
      messages.push(message);
      return;
    }
    if(cmd==='sync_mail_fetch'){
      fetches.push(arg.args.afterUid);
      if(tls)return tls.fetch(arg.args.afterUid,cutoff);
      if(arg.args.afterUid>=failFetchAfter)throw Error('mailTimeout');
      let budget=22*1024*1024;
      const batch=messages.filter(m=>m.uid>arg.args.afterUid&&m.uid<=cutoff).slice(0,arg.args.limit);
      const overflow=batch.findIndex(message=>{
        const length=message.payload?.length??0;
        budget-=length+2*Math.ceil(length/76)+4096;
        return budget<0;
      });
      if(overflow>=0)batch.length=overflow;
      if(failFetchAfter!==Infinity){
        const boundary=batch.findIndex(message=>message.uid>failFetchAfter);
        if(boundary>=0)batch.length=boundary;
      }
      return {uidValidity,lastFetchedUid:String(batch.at(-1)?.uid??arg.args.afterUid),
        messages:batch.filter(m=>!m.invalid),
        invalidMessages:batch.filter(m=>m.invalid).map(({uid,source})=>({uid,source}))};
    }
    assert.equal(cmd,'workspace_io');
    const path=join(dir,arg.path);
    switch(arg.op){
    case 'recoverParent': return;
    case 'current': return dir;
    case 'kind': {
      try{return (await stat(path)).isDirectory()?'dir':'file';}
      catch(error){if(error.code==='ENOENT')return null;throw error;}
    }
    case 'list': {
      const rows=[];
      const excluded=JSON.parse(arg.data??'[]').map(pattern=>new RegExp(pattern,'u'));
      async function walk(prefix){
        for(const name of await readdir(join(dir,prefix))){
          if(name==='.tessera-trash')continue;
          const p=prefix+name;
          if(excluded.some(pattern=>pattern.test(p)))continue;
          const info=await stat(join(dir,p));
          rows.push({path:p,dir:info.isDirectory(),size:info.size,time:Math.round(info.mtimeMs)});
          if(!arg.path&&info.isDirectory())await walk(p+'/');
        }
      }
      await walk(arg.path?arg.path+'/':'');
      return rows;
    }
    case 'conflictHash': return createHash('sha256').update(await readFile(path)).digest('hex');
    case 'hashes': {
      const {paths,limit}=JSON.parse(arg.data);
      const hashes=[];
      for(const path of paths){
        const bytes=await readFile(join(dir,path));
        if(metrics)metrics.hashBytes=(metrics.hashBytes??0)+bytes.length;
        hashes.push(bytes.length>limit?null:createHash('sha256').update(bytes).digest('hex'));
      }
      return hashes;
    }
    case 'read': {
      const data=await readFile(path);
      if(metrics)metrics.readBytes+=data.length;
      return data.toString('base64');
    }
    case 'rmdir': await rmdir(path);return;
    case 'mkdir': await mkdir(path,{recursive:true}); return;
    case 'write':
    case 'removeCopied':
    case 'remove':{
      const old=await readFile(path).catch(()=>null);
      assert.equal(old?createHash('sha256').update(old).digest('hex'):null,arg.expected);
      if(arg.op!=='write')await unlink(path);
      else{await mkdir(dirname(path),{recursive:true});await writeFile(path,Buffer.from(arg.data,'base64'));}
      return;
    }}
    throw Error('Unknown operation');
  });
  await page.addInitScript(()=>window.__TAURI_INTERNALS__={invoke:(cmd,args)=>window.nativeInvoke(cmd,args)});
  if(performanceMode||process.argv.includes('--upgrade'))await page.addInitScript(installCounters);
  await page.goto('http://127.0.0.1:'+server.address().port);
  if(!oneShot){
    await page.getByLabel('Почтовый адрес').fill('test@mail.ru');
    await page.getByLabel('Пароль приложения').fill('local-test-only');
  }
  return {dir,page,reports,fetches,smtpProfiles,
    startMetrics(){
      metrics={calls:{},firstSendMs:null,readBytes:0,offeredPayloadChars:0};
      started=globalThis.performance.now();
    },
    finishMetrics(){const result=metrics;metrics=undefined;return result;}
  };
}
async function syncStatus(d,timeout){
  await d.page.getByRole('button',{name:'Синхронизировать',exact:true}).click();
  await d.page.waitForFunction(()=>!document.querySelector('fieldset').disabled,null,{timeout});
  return d.page.getByRole('status').innerText();
}
async function sync(d,timeout){
  const status=await syncStatus(d,timeout);
  assert.match(status,/Почта приняла:/);
  return status;
}
async function journalSnapshot(page){
  return page.evaluate(async()=>{
    const db=await new Promise((resolve,reject)=>{
      const request=window.indexedDB.open('workspace-files-v1',1);
      request.onsuccess=()=>resolve(request.result);
      request.onerror=()=>reject(request.error);
    });
    try{
      return await new Promise((resolve,reject)=>{
        const tx=db.transaction('sync','readonly');
        const store=tx.objectStore('sync');
        const keys=store.getAllKeys();
        const values=store.getAll();
        tx.oncomplete=()=>{
          const index=keys.result.findIndex(key=>typeof key==='string'&&!key.includes(':'));
          const prefix=keys.result[index];
          const snapshot=values.result[index];
          const deltas=keys.result.flatMap((key,i)=>Array.isArray(key)&&key[0]===prefix?[values.result[i]]:[]);
          const known={...snapshot?.known};
          for(const row of deltas){
            if(row.map!=='known')continue;
            if(row.value===undefined)delete known[row.key];
            else known[row.key]=row.value;
          }
          const staged=keys.result.filter(key=>Array.isArray(key)&&key[0].endsWith(':staged-mail'));
          const history=keys.result.flatMap((key,i)=>Array.isArray(key)&&key[0]===prefix+':history'?[[...key,values.result[i]]]:[]);
          const temporaryParents=keys.result.filter(k=>typeof k==='string'&&k.startsWith(prefix+':rebuild:')).length;
          resolve({snapshot,known,history,temporaryParents,deltas:deltas.length,mapDeltas:deltas.filter(row=>'map' in row).length,
            stagedBodies:staged.filter(key=>key[1]==='body').length,
            stagedSlots:staged.filter(key=>key[1]==='slot').length});
        };
        tx.onabort=()=>reject(tx.error);
      });
    }finally{db.close();}
  });
}

async function journalReplay(){
  const sender=await device('replay-sender'),offline=await device('replay-offline');
  await sender.page.getByRole('button',{name:'Создать ключ'}).click();
  await offline.page.getByLabel('Ключ пространства').fill(await sender.page.getByLabel('Ключ пространства').inputValue());
  const name='recreated.txt',path=join(sender.dir,name);
  const start=messages.length;
  await writeFile(path,'original');
  await sync(sender);
  const original=(await journalSnapshot(sender.page)).known[name].id;
  await unlink(path);
  await sync(sender);
  const deleted=(await journalSnapshot(sender.page)).history.find(([,section,id])=>section==='known'&&id===name)[3];
  assert.equal(deleted.origin.base,original);

  // The offline peer missed the base. Deliver the deletion first, then
  // restart with the removal still pending before delivering its base.
  const [first,removal]=messages.splice(start);
  const deliver=mail=>messages.push({...mail,uid:messages.length+1});
  deliver(removal);
  assert.match(await sync(offline),/Отложено удалений: 1/);
  assert.equal((await journalSnapshot(offline.page)).snapshot.deferredRemovals[deleted.id].base,original);
  await offline.page.reload();
  deliver(first);
  assert.match(await sync(offline),/Удалено: 1 · Конфликтов: 0$/);
  assert.deepEqual(await readdir(offline.dir),[]);
  assert.ok((await journalSnapshot(offline.page)).history.some(([,section,key,value])=>
    section==='known'&&key===name&&value.id===deleted.id));

  // Keep the unacknowledged encrypted version for late delivery. Replacing
  // it must persist supersedes on the sender and obsolete on the peer.
  await sender.page.reload();
  await writeFile(path,'abandoned');
  failAfter=0;
  try{assert.match(await syncStatus(sender),/Обмен не завершён/);}
  finally{failAfter=Infinity;}
  const late=interrupted;
  assert.ok(late);
  await sender.page.reload();
  await writeFile(path,'current');
  assert.match(await sync(sender),/Почта приняла: 1/);
  const current=(await journalSnapshot(sender.page)).known[name];
  assert.equal(current.origin.base,deleted.id);
  const [abandoned]=current.origin.supersedes;
  await offline.page.reload();
  // Cross the normal compaction threshold so replay cannot use recent
  // seen deltas instead of the persistent index.
  await offline.page.evaluate(async()=>{
    const db=await new Promise(resolve=>{
      const req=window.indexedDB.open('workspace-files-v1');
      req.onsuccess=()=>resolve(req.result);
    });
    const tx=db.transaction('sync','readwrite');
    const store=tx.objectStore('sync');
    const prefix=store.getKey(window.IDBKeyRange.lowerBound(''));
    prefix.onsuccess=()=>{
      for(let i=0;i<1024;i++){
        const key=crypto.randomUUID();
        store.put({map:'seen',key,value:true},[prefix.result,'map','seen',key]);
      }
    };
    await new Promise((resolve,reject)=>{tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error);});
    db.close();
  });
  assert.match(await sync(offline),/Обновлено: 1 · Удалено: 0 · Конфликтов: 0$/);
  const before=await journalSnapshot(offline.page);
  assert.equal(before.deltas,0);
  assert.deepEqual(before.snapshot.deferredRemovals,{});
  assert.equal(before.known[name].id,current.id);
  const seen=new Set(before.history.filter(([,section])=>section==='seen').flatMap(row=>row[3]));
  for(const id of [original,deleted.id,current.id])assert.ok(seen.has(id));
  assert.ok(!seen.has(abandoned));
  assert.ok(before.history.some(([,section,id,value])=>section==='obsolete'&&id===abandoned&&value.path===name));
  assert.ok(!before.history.some(([,section,id])=>section==='known'&&id===name));

  deliver(removal);
  deliver(first);
  deliver(late);
  const count=messages.length;
  const previousValidity=uidValidity;
  try{
    uidValidity='2';
    for(const reset of [true,false]){
      await offline.page.reload();
      offline.fetches.length=0;
      offline.startMetrics();
      assert.match(await sync(offline),/Почта приняла: 0 · Обновлено: 0 · Удалено: 0 · Конфликтов: 0$/);
      const {calls}=offline.finishMetrics();
      assert.deepEqual(offline.fetches,reset?[before.snapshot.cursor,0,count]:[count]);
      for(const op of ['write','remove','sync_mail_send'])assert.equal(calls[op]??0,0);
      assert.equal(messages.length,count);
      assert.deepEqual(await readdir(offline.dir),[name]);
      assert.equal(await readFile(join(offline.dir,name),'utf8'),'current');
      const after=await journalSnapshot(offline.page);
      assert.equal(after.mapDeltas,0);
      assert.deepEqual(after.known,before.known);
      assert.deepEqual(after.history,before.history);
    }
  }finally{uidValidity=previousValidity;}
  for(const d of [sender,offline])await d.page.context().close();
}

async function journalMigration(){
  const d=await device('legacy-journal');
  const {page,dir}=d;
  await page.getByRole('button',{name:'Создать ключ'}).click();
  const paths=['seen.txt','obsolete.txt','fresh.txt'];
  for(const path of paths)await writeFile(join(dir,path),path);
  await sync(d);
  const letters=messages.length;
  const {snapshot}=await journalSnapshot(page);
  for(const path of paths)await unlink(join(dir,path));
  const [seen,obsolete,fresh]=paths.map(path=>snapshot.known[path]);
  const tombstone={...seen,id:crypto.randomUUID(),deleted:true};
  // Rewind onto real authenticated mail. The third ID shares a bucket
  // with an unrelated processed operation and must still be applied.
  snapshot.cursor=0;
  snapshot.known={[paths[0]]:tombstone};
  snapshot.obsolete={[obsolete.id]:{path:paths[1],device:snapshot.device}};
  const collision=(fresh.id[0]==='0'?'1':'0')+fresh.id.slice(1);
  snapshot.seen={[collision]:true};
  for(let i=0;i<400;i++)snapshot.seen[crypto.randomUUID()]=true;
  await page.evaluate(async({snapshot,id})=>{
    const db=await new Promise(resolve=>{
      const req=window.indexedDB.open('workspace-files-v1');
      req.onsuccess=()=>resolve(req.result);
    });
    await new Promise((resolve,reject)=>{
      const tx=db.transaction('sync','readwrite');
      const store=tx.objectStore('sync');
      const first=store.getKey(window.IDBKeyRange.lowerBound(''));
      first.onsuccess=()=>{
        const prefix=first.result;
        store.clear();
        store.put(snapshot,prefix);
        store.put({map:'seen',key:id,value:true},[prefix,'map','seen',id]);
        store.put({map:'invalidMail',key:'42',value:'invalidPacket'},[prefix,'map','invalidMail','42']);
      };
      tx.oncomplete=resolve;
      tx.onabort=()=>reject(tx.error);
    });
    db.close();
    const put=window.IDBObjectStore.prototype.put;
    window.IDBObjectStore.prototype.put=function(value,key){
      const req=put.call(this,value,key);
      if(Array.isArray(key)&&key[1]==='v1'){
        window.IDBObjectStore.prototype.put=put;
        this.transaction.abort();
      }
      return req;
    };
  },{snapshot,id:seen.id});
  assert.match(await syncStatus(d),/Обмен не завершён/);
  const failed=await journalSnapshot(page);
  assert.deepEqual(failed.snapshot,snapshot);
  assert.equal(failed.deltas,2);
  assert.equal(failed.history.length,0);
  assert.equal(messages.length,letters);
  assert.match(await sync(d),/Почта приняла: 0 · Обновлено: 1/);
  assert.deepEqual(await readdir(dir),['fresh.txt']);
  const migrated=await journalSnapshot(page);
  assert.deepEqual(migrated.snapshot.seen,{});
  assert.deepEqual(migrated.snapshot.known,{});
  assert.ok(migrated.history.some(([,section,id,value])=>section==='invalidMail'&&id==='42'&&value==='invalidPacket'));
  assert.ok(migrated.history.some(([,section,,ids])=>section==='seen'&&ids.includes(seen.id)));
  await page.reload();
  await writeFile(join(dir,'seen.txt'),'recreated');
  assert.match(await sync(d),/Почта приняла: 1/);
  const recreated=await journalSnapshot(page);
  assert.equal(recreated.known['seen.txt'].origin.base,tombstone.id);
  assert.ok(!recreated.history.some(([,section,id])=>section==='known'&&id==='seen.txt'));
  assert.equal(messages.length,letters+1);
  await page.context().close();
}

async function journalReceipts(){
  const d=await device('legacy-receipts');
  await d.page.getByRole('button',{name:'Создать ключ'}).click();
  await writeFile(join(d.dir,'multipart.bin'),randomBytes(4400000));
  const before=messages.length;
  failAfter=1;
  try{assert.match(await syncStatus(d),/Обмен не завершён/);}
  finally{failAfter=Infinity;}
  assert.equal(messages.length,before+1);
  // A crash before the first compaction leaves only a header and deltas.
  const {snapshot}=await journalSnapshot(d.page);
  assert.equal(Object.keys(snapshot.sentParts).length,1);
  await d.page.evaluate(async snapshot=>{
    const db=await new Promise(resolve=>{
      const req=window.indexedDB.open('workspace-files-v1');
      req.onsuccess=()=>resolve(req.result);
    });
    await new Promise((resolve,reject)=>{
      const tx=db.transaction('sync','readwrite');
      const store=tx.objectStore('sync');
      const first=store.getKey(window.IDBKeyRange.lowerBound(''));
      first.onsuccess=()=>{
        const prefix=first.result;
        store.clear();
        const {device,cursor,validity,headerScan}=snapshot;
        store.put({head:{device,cursor,validity,headerScan}},[prefix,'head']);
        for(const map of ['outgoing','sentParts']){
          for(const [key,value] of Object.entries(snapshot[map])){
            store.put({map,key,value},[prefix,'map',map,key]);
          }
        }
      };
      tx.oncomplete=resolve;
      tx.onabort=()=>reject(tx.error);
    });
    db.close();
  },snapshot);
  // The retry reads its own authenticated parts. Neither should be copied
  // into the temporary mailbox page for a second pass.
  await d.page.evaluate(()=>{
    window.savedPageUids=[];
    const put=window.IDBObjectStore.prototype.put;
    window.IDBObjectStore.prototype.put=function(value,key){
      if(typeof key==='string'&&key.includes(':mail-page:'))window.savedPageUids.push(value.messages.map(item=>item.uid));
      return put.apply(this,arguments);
    };
  });
  assert.match(await sync(d),/Почта приняла: 1/);
  const pages=await d.page.evaluate(()=>window.savedPageUids);
  assert.ok(pages.length>0);
  assert.ok(pages.flat().every(uid=>uid<=before));
  assert.equal(messages.length,before+2);
  assert.match(await sync(d),/Почта приняла: 0/);
  assert.equal(messages.length,before+2);
  await d.page.context().close();
}

// Interrupt the bridge after a real mutation, before its caller can save.
// A second failure can abort the receipt during startup reconciliation.
async function interruptApply(d,number=1){
  const {page}=d;
  await page.evaluate(n=>{
    const invoke=window.__TAURI_INTERNALS__.invoke;
    window.__TAURI_INTERNALS__.invoke=async(cmd,args)=>{
      const result=await invoke(cmd,args);
      if(cmd==='workspace_io'&&['write','remove','mkdir','rmdir'].includes(args.op)&&!--n){
        window.interruptedPath=args.path;
        await new Promise(()=>{});
      }
      return result;
    };
  },number);
  await page.getByRole('button',{name:'Синхронизировать',exact:true}).click();
  const path=await (await page.waitForFunction(()=>window.interruptedPath)).jsonValue();
  await page.reload();
  await page.getByRole('heading',{name:'Рабочая папка'}).waitFor();
  return path;
}

async function applyRecovery(){
  messages.length=0;
  const a=await device('apply-a'),b=await device('apply-b'),c=await device('apply-offline');
  await a.page.getByRole('button',{name:'Создать ключ'}).click();
  const key=await a.page.getByLabel('Ключ пространства').inputValue();
  for(const d of [b,c])await d.page.getByLabel('Ключ пространства').fill(key);
  const put=async(name,value)=>{await writeFile(join(a.dir,name),value);await sync(a);};
  async function converge(){
    const count=messages.length;
    for(const d of [b,c,a,b])await sync(d);
    assert.equal(messages.length,count);
    const expected=(await journalSnapshot(a.page)).known;
    for(const d of [b,c]){
      const {known,history}=await journalSnapshot(d.page);
      assert.deepEqual(known,expected);
      const working=async dir=>(await readdir(dir)).filter(name=>name!=='.tessera-trash');
      assert.deepEqual(await working(d.dir),await working(a.dir));
      for(const path of await working(a.dir))assert.deepEqual(await readFile(join(d.dir,path)),await readFile(join(a.dir,path)));
      const deleted=rows=>rows.filter(([,map])=>map==='known').map(([, ,k,v])=>[k,v.id]).sort();
      assert.deepEqual(deleted(history),deleted((await journalSnapshot(a.page)).history));
    }
  }
  for(const path of ['one','two','three'])await writeFile(join(a.dir,path),'v1');
  await sync(a);
  const interrupted=await interruptApply(b,2);
  await unlink(join(a.dir,interrupted));
  await sync(a);
  await b.page.evaluate(()=>{
    const put=window.IDBObjectStore.prototype.put;
    window.IDBObjectStore.prototype.put=function(value,...args){
      const request=put.call(this,value,...args);
      if(value?.map==='known'){
        window.IDBObjectStore.prototype.put=put;
        window.abortedReceipt=value.key;
        this.transaction.abort();
      }
      return request;
    };
  });
  assert.match(await syncStatus(b),/Обмен не завершён/);
  assert.equal(await b.page.evaluate(()=>window.abortedReceipt),interrupted);
  await b.page.reload();
  await converge();

  await put('late','base');
  await converge();
  await put('late','v1');
  await put('late','v2');
  await interruptApply(b);
  await converge();
  assert.equal(await readFile(join(b.dir,'late'),'utf8'),'v2');

  await unlink(join(a.dir,'late'));
  await sync(a);
  await interruptApply(b);
  await put('late','recreated');
  await converge();

  await put('edited','original');
  await interruptApply(b);
  await writeFile(join(b.dir,'edited'),'user');
  const later=new Date(Date.now()+2000);
  await utimes(join(b.dir,'edited'),later,later);
  await sync(b);
  await sync(a);
  await converge();
  assert.equal(await readFile(join(a.dir,'edited'),'utf8'),'user');
  for(const d of [a,b,c])await d.page.context().close();
}

async function journalRecovery(){
  const deviceWithJournal=await device('journal-recovery');
  const {page,dir}=deviceWithJournal;
  await page.getByRole('button',{name:'Создать ключ'}).click();
  await writeFile(join(dir,'old.txt'),'old');
  await sync(deviceWithJournal);
  const old=await journalSnapshot(page);
  assert.ok(old.snapshot.known['old.txt']);
  assert.equal(old.deltas,0);

  await writeFile(join(dir,'delta.txt'),'delta');
  await sync(deviceWithJournal);
  const delta=await journalSnapshot(page);
  assert.deepEqual(delta.snapshot,old.snapshot);
  assert.ok(delta.known['delta.txt']);
  assert.ok(delta.deltas>0);
  await page.reload();
  const afterReload=messages.length;
  assert.match(await sync(deviceWithJournal),/Почта приняла: 0/);
  assert.equal(messages.length,afterReload);

  await page.evaluate(async()=>{
    const db=await new Promise((resolve,reject)=>{
      const request=window.indexedDB.open('workspace-files-v1',1);
      request.onsuccess=()=>resolve(request.result);
      request.onerror=()=>reject(request.error);
    });
    try{
      await new Promise((resolve,reject)=>{
        const tx=db.transaction('sync','readwrite');
        const store=tx.objectStore('sync');
        const keys=store.getAllKeys();
        keys.onsuccess=()=>{
          const prefix=keys.result.find(key=>typeof key==='string'&&!key.includes(':'));
          store.put('invalidPacket',[prefix+':history','invalidMail','42']);
          for(let index=0;index<1024;index++){
            const key='obsolete-'+index;
            store.put({map:'outgoing',key},[prefix,'map','outgoing',key]);
          }
        };
        tx.oncomplete=resolve;
        tx.onabort=()=>reject(tx.error);
      });
    }finally{db.close();}
    const put=window.IDBObjectStore.prototype.put;
    window.IDBObjectStore.prototype.put=function(value,key){
      const request=put.call(this,value,key);
      if(typeof key==='string'&&!key.includes(':')&&value?.known){
        window.IDBObjectStore.prototype.put=put;
        this.transaction.abort();
      }
      return request;
    };
  });
  const letters=messages.length;
  await writeFile(join(dir,'new.txt'),'new');
  assert.match(await sync(deviceWithJournal),/Почта приняла: 1/);
  const interrupted=await journalSnapshot(page);
  assert.deepEqual(interrupted.snapshot,old.snapshot);
  assert.ok(interrupted.deltas>0);
  assert.equal(messages.length,letters+1);

  assert.match(await sync(deviceWithJournal),/Почта приняла: 0/);
  const recovered=await journalSnapshot(page);
  assert.equal(recovered.deltas,0);
  assert.ok(recovered.history.some(([,section,id,value])=>section==='invalidMail'&&id==='42'&&value==='invalidPacket'));
  assert.ok(recovered.snapshot.known['new.txt']);
  assert.equal(recovered.snapshot.device,old.snapshot.device);
  assert.equal(messages.length,letters+1);
  await page.context().close();
}

async function runRegression(){
  const left=await device('pc'),right=await device('phone');
  await left.page.getByRole('button',{name:'Создать ключ'}).click();
  const key=await left.page.getByLabel('Ключ пространства').inputValue();
  await right.page.getByLabel('Ключ пространства').fill(key);
  const data=randomBytes(4400000);
  await writeFile(join(left.dir,'note.md'),'private acceptance note');
  await writeFile(join(left.dir,'budget.csv'),'name,amount\na,7');
  await mkdir(join(left.dir,'empty'));
  await writeFile(join(left.dir,'.tesseraignore'),'*.tmp');
  await writeFile(join(left.dir,'skip.tmp'),'ignored');
  await writeFile(join(left.dir,'.tessera-recovery-fixture'),'local recovery only');
  await mkdir(join(left.dir,'.tessera-trash'),{recursive:true});
  await writeFile(join(left.dir,'.tessera-trash','private.txt'),'local trash only');
  await sync(left);
  assert.equal(messages.length,1);
  const wire=JSON.stringify(messages);
  for(const secret of ['private acceptance note','note.md','budget.csv',key])assert.ok(!wire.includes(secret));
  const nearLimit=randomBytes(3720000);
  await writeFile(join(left.dir,'near-limit.dat'),nearLimit);
  await sync(left);
  assert.equal(messages.length,2);
  assert.ok(messages[1].payload.length>4*1024*1024);
  await writeFile(join(left.dir,'binary.dat'),data);
  await sync(left);
  assert.equal(messages.length,4);
  for(const {payload} of messages){
    const mimeSize=4096+payload.length+2*Math.ceil(payload.length/76);
    assert.ok(mimeSize<=5*1024*1024);
  }
  const firstPart=messages[2];
  const delivery=tls?tls.fetch(0,Infinity).messages:messages;
  const firstDelivered=delivery.find(message=>message.payload===firstPart.payload);
  assert.ok(firstDelivered);
  cutoff=firstDelivered.uid;
  assert.match(await sync(right),/Не все части получены: 1/);
  assert.ok(!(await readdir(right.dir)).includes('binary.dat'));
  cutoff=Infinity;
  assert.doesNotMatch(await sync(right),/Не все части получены/);
  assert.deepEqual(await readFile(join(right.dir,'binary.dat')),data);
  assert.deepEqual(await readFile(join(right.dir,'near-limit.dat')),nearLimit);
  assert.equal(await readFile(join(right.dir,'budget.csv'),'utf8'),'name,amount\na,7');
  assert.ok((await stat(join(right.dir,'empty'))).isDirectory());
  assert.ok(!(await readdir(right.dir)).includes('skip.tmp'));
  assert.ok(!(await readdir(right.dir)).includes('.tessera-recovery-fixture'));
  assert.ok(!(await readdir(right.dir)).includes('.tessera-trash'));
  const beforeCheck=messages.length;
  await right.page.reload();
  await right.page.getByText('Локальных изменений нет',{exact:true}).waitFor();
  await writeFile(join(right.dir,'note.md'),'from phone');
  await right.page.reload();
  await right.page.getByText('Есть локальные изменения',{exact:true}).waitFor();
  assert.equal(messages.length,beforeCheck);
  await sync(right);
  assert.match(await sync(left),/Обновлено: 1 · Удалено: 0 · Конфликтов: 0/);
  assert.equal(await readFile(join(left.dir,'note.md'),'utf8'),'from phone');
  await writeFile(join(left.dir,'note.md'),'pc offline');await writeFile(join(right.dir,'note.md'),'phone offline');
  await sync(left);await sync(right);
  assert.match(await sync(left),/Конфликтов: 1/);
  for(const d of [left,right]){
    const notes=(await readdir(d.dir)).filter(p=>p.endsWith('.md'));
    assert.deepEqual(notes,['note.md']);
    const copies=(await readdir(join(d.dir,'.tessera-trash'))).filter(p=>/^note \(conflict [a-f0-9]{12}\)\.md$/.test(p));
    assert.equal(copies.length,1);
    notes.push(join('.tessera-trash',copies[0]));
    assert.deepEqual((await Promise.all(notes.map(p=>readFile(join(d.dir,p),'utf8')))).sort(),['pc offline','phone offline']);
  }
  await rmdir(join(right.dir,'empty'));await unlink(join(right.dir,'budget.csv'));await sync(right);
  assert.match(await sync(left),/Удалено: 1 · Конфликтов: 0/);
  assert.ok(!(await readdir(left.dir)).includes('budget.csv'));
  assert.ok(!(await readdir(left.dir)).includes('empty'));

  const changing=join(left.dir,'changing');
  await writeFile(changing,'first file');
  await sync(left);await sync(right);
  await unlink(changing);
  await mkdir(changing);
  await writeFile(join(changing,'child.txt'),'nested file');
  await sync(left);await sync(right);
  assert.equal(await readFile(join(right.dir,'changing','child.txt'),'utf8'),'nested file');
  await rm(changing,{recursive:true});
  await writeFile(changing,'second file');
  await sync(left);await sync(right);
  assert.equal(await readFile(join(right.dir,'changing'),'utf8'),'second file');

  if(!tls){
    await writeFile(join(left.dir,'quota.txt'),'must retry');
    sendFailure='smtpAuthenticationFailed';
    assert.match(await syncStatus(left),/отклонил вход для отправки \(SMTP\)/);
    sendFailure='mailboxFull';
    assert.match(await syncStatus(left),/Почтовый ящик переполнен/);
    sendFailure=undefined;
    await sync(left);await sync(right);
    assert.equal(await readFile(join(right.dir,'quota.txt'),'utf8'),'must retry');

    for(const smtpFailed of [true,false]){
      const name=smtpFailed?'interrupted.dat':'part-missing.dat';
      await writeFile(join(left.dir,name),data);
      let late;
      if(smtpFailed){
        failAfter=1;
        assert.match(await syncStatus(left),/Обмен не завершён/);
        late=interrupted;
        failAfter=Infinity;
      }else{
        await sync(left);
        late=messages.at(-1);
        messages[messages.length-1]={...late,source:'unrelated source'};
      }
      assert.ok(late);
      assert.match(await sync(right),/Не все части получены: 1/);
      await writeFile(join(left.dir,name),'replacement after interruption');
      await sync(left);
      assert.doesNotMatch(await sync(right),/Не все части получены/);
      assert.equal(await readFile(join(right.dir,name),'utf8'),'replacement after interruption');
      await right.page.reload();
      messages.push({...late,uid:messages.length+1});
      assert.match(await sync(right),/Обновлено: 0 · Удалено: 0 · Конфликтов: 0$/);
      assert.equal(await readFile(join(right.dir,name),'utf8'),'replacement after interruption');
    }
    await writeFile(join(left.dir,'private-history.local'),'history before the rule');
    await sync(left);
    await writeFile(join(left.dir,'.tesseraignore'),'*.tmp\n*.local');
    await sync(left);
    await sync(right);
    assert.ok(!(await readdir(right.dir)).includes('private-history.local'));
    assert.equal(await readFile(join(right.dir,'.tesseraignore'),'utf8'),'*.tmp\n*.local');

    const reordered=join(left.dir,'reordered.txt');
    const first=messages.length;
    await writeFile(reordered,'obsolete bytes');
    await sync(left);
    await unlink(reordered);
    await sync(left);
    const [initial,removal]=messages.slice(first);
    assert.equal(messages.length,first+2);
    messages[first]={...removal,uid:initial.uid};
    messages[first+1]={...initial,uid:removal.uid};
    cutoff=initial.uid;
    assert.match(await sync(right),/Отложено удалений: 1/);
    assert.ok(!(await readdir(right.dir)).includes('reordered.txt'));
    cutoff=Infinity;
    const outcome=await sync(right);
    assert.match(outcome,/Удалено: 1/);
    assert.doesNotMatch(outcome,/Отложено удалений/);
    assert.ok(!(await readdir(right.dir)).includes('reordered.txt'));
    await writeFile(reordered,'recreated bytes');
    await sync(left);await sync(right);
    assert.equal(await readFile(join(right.dir,'reordered.txt'),'utf8'),'recreated bytes');

    const raw=Buffer.from(key.split(':').at(-1),'base64');
    const fingerprint=createHash('sha256').update(raw).digest('hex');
    const legacyKey=await crypto.subtle.importKey('raw',raw,'AES-GCM',false,['encrypt']);
    async function inject(path,{format=2,op='file',base=null,data=Buffer.from('original format')}={}){
      const hash=format===2?fingerprint:createHash('sha256').update('tessera-batch-v3:'+fingerprint).digest('hex');
      const source=hash.slice(0,32).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/,'$1-$2-$3-$4-$5');
      const event={op,id:crypto.randomUUID(),device:crypto.randomUUID(),path,base,
        hash:op==='file'?createHash('sha256').update(data).digest('hex'):'',time:Date.now(),size:data.length};
      const header=Buffer.from('TESSERA'+format),iv=randomBytes(12);
      const packet={event,part:0,count:1,body:data.toString('base64')};
      const body=Buffer.concat([Buffer.of(0),Buffer.from(JSON.stringify(format===2?packet:{packets:[packet]}))]);
      const ciphertext=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:header},legacyKey,body);
      const payload=Buffer.concat([header,iv,Buffer.from(ciphertext)]).toString('base64');
      messages.push({uid:messages.length+1,source,payload});
      return event.id;
    }
    for(const format of [2,3])await inject('legacy-'+format+'.txt',{format});
    await sync(right);
    for(const format of [2,3])assert.equal(await readFile(join(right.dir,'legacy-'+format+'.txt'),'utf8'),'original format');
    const sharedData=Buffer.alloc(1025,65);
    const sharedHash=createHash('sha256').update('tessera-batch-v5:'+fingerprint).digest('hex');
    const sharedSource=sharedHash.slice(0,32).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/,'$1-$2-$3-$4-$5');
    const sharedDevice=crypto.randomUUID();
    const sharedEvents=['shared-a.dat','shared-b.dat'].map(path=>({
      op:'file',id:crypto.randomUUID(),device:sharedDevice,path,base:null,time:1,
      size:sharedData.length,hash:createHash('sha256').update(sharedData).digest('hex')
    }));
    async function injectShared(part){
      const header=Buffer.from('TESSERA5'),iv=randomBytes(12);
      const packets=sharedEvents.map(event=>({event,part,count:2,partSize:1024,
        body:sharedData.subarray(part*1024,(part+1)*1024).toString('base64')}));
      const payload=Buffer.concat([Buffer.of(0),Buffer.from(JSON.stringify({packets}))]);
      const sealed=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:header},legacyKey,payload);
      messages.push({uid:messages.length+1,source:sharedSource,payload:Buffer.concat([header,iv,Buffer.from(sealed)]).toString('base64')});
    }
    await injectShared(0);
    assert.match(await sync(right),/Не все части получены: 2/);
    const staged=await journalSnapshot(right.page);
    assert.equal(staged.stagedBodies,1);
    assert.equal(staged.stagedSlots,2);
    await right.page.reload();
    assert.equal((await journalSnapshot(right.page)).stagedSlots,2);
    await injectShared(1);
    assert.match(await sync(right),/Обновлено: 2/);
    for(const event of sharedEvents)assert.deepEqual(await readFile(join(right.dir,event.path)),sharedData);
    assert.equal((await journalSnapshot(right.page)).stagedBodies,0);

    const directory=await inject('waiting',{op:'dir',data:Buffer.alloc(0)});
    const oldChild=await inject('waiting/child.txt',{data:Buffer.from('must stay until removal')});
    await sync(right);
    await inject('waiting',{base:directory,data:Buffer.from('replacement file')});
    await inject('unrelated.txt',{data:Buffer.from('unrelated event')});
    assert.match(await sync(right),/Отложено изменений: 1/);
    assert.equal(await readFile(join(right.dir,'waiting','child.txt'),'utf8'),'must stay until removal');
    assert.equal(await readFile(join(right.dir,'unrelated.txt'),'utf8'),'unrelated event');
    await right.page.reload();
    await inject('waiting/child.txt',{op:'remove',base:oldChild,data:Buffer.alloc(0)});
    assert.doesNotMatch(await sync(right),/Отложено изменений/);
    assert.equal(await readFile(join(right.dir,'waiting'),'utf8'),'replacement file');

    const bulk=await device('bulk');
    const bulkReceiver=await device('bulk-receiver');
    await bulk.page.getByRole('button',{name:'Создать ключ'}).click();
    await bulkReceiver.page.getByLabel('Ключ пространства').fill(await bulk.page.getByLabel('Ключ пространства').inputValue());
    const text=Buffer.alloc(1024,65);
    for(let n=0;n<1000;n++)await writeFile(join(bulk.dir,'note-'+n+'.txt'),text);
    const beforeBulk=messages.length;
    assert.match(await sync(bulk),/Почта приняла: 1000/);
    assert.equal(messages.length-beforeBulk,1);
    assert.match(await sync(bulkReceiver,120000),/Обновлено: 1000/);
    assert.equal(bulkReceiver.fetches.length,new Set(bulkReceiver.fetches).size,'Each incoming page is fetched once');
    const received=await readdir(bulkReceiver.dir);
    assert.equal(received.length,1000);
    for(const name of received)assert.deepEqual(await readFile(join(bulkReceiver.dir,name)),text);
    messages.push({...messages.at(-1),uid:messages.length+1});
    assert.match(await sync(bulkReceiver),/Обновлено: 0/);

    const custom=await device('custom-transport');
    const customReceiver=await device('custom-receiver');
    await custom.page.getByLabel('Провайдер').selectOption('other');
    await custom.page.getByLabel('Имя пользователя').fill('fixture-user');
    await custom.page.getByLabel('Сервер SMTP').fill('smtp.example.test');
    await custom.page.getByLabel('Защита SMTP').selectOption('starttls');
    assert.equal(await custom.page.getByLabel('Порт SMTP').inputValue(),'587');
    await custom.page.getByLabel('Сервер IMAP').fill('imap.example.test');
    await custom.page.getByLabel('Лимит письма, МиБ').selectOption('20');
    await custom.page.getByRole('button',{name:'Создать ключ'}).click();
    await customReceiver.page.getByLabel('Ключ пространства').fill(await custom.page.getByLabel('Ключ пространства').inputValue());
    const manualData=randomBytes(6_700_000);
    await writeFile(join(custom.dir,'manual.bin'),manualData);
    const beforeCustom=messages.length;
    assert.match(await sync(custom),/Почта приняла: 1/);
    assert.equal(messages.length-beforeCustom,1);
    assert.deepEqual(custom.smtpProfiles.at(-1),{smtpHost:'smtp.example.test',smtpPort:587,smtpSecurity:'starttls',user:'fixture-user'});
    assert.ok(messages.at(-1).payload.length>5*1024*1024);
    assert.match(await sync(customReceiver),/Обновлено: 1/);
    assert.deepEqual(await readFile(join(customReceiver.dir,'manual.bin')),manualData);
    await custom.page.reload();
    await custom.page.getByRole('button',{name:'Подключение'}).click();
    assert.equal(await custom.page.getByLabel('Провайдер').inputValue(),'other');
    assert.equal(await custom.page.getByLabel('Лимит письма, МиБ').inputValue(),'20');
    advertisedSize=2*1024*1024;
    const beforeLimited=messages.length;
    await writeFile(join(custom.dir,'limited.bin'),manualData.subarray(0,3_000_000));
    assert.match(await sync(custom),/Почта приняла: 1/);
    assert.ok(messages.length-beforeLimited>=2);
    advertisedSize=null;
    assert.match(await sync(customReceiver),/Обновлено: 1/);
    assert.deepEqual(await readFile(join(customReceiver.dir,'limited.bin')),manualData.subarray(0,3_000_000));

    const compact=await device('compact-snapshot');
    const compactReceiver=await device('compact-receiver');
    await compact.page.getByRole('button',{name:'Создать ключ'}).click();
    await compactReceiver.page.getByLabel('Ключ пространства').fill(await compact.page.getByLabel('Ключ пространства').inputValue());
    const files=[Buffer.alloc(3_090_000,65),Buffer.alloc(3_100_000,66),Buffer.alloc(600_000,67)];
    for(const [index,data] of files.entries())await writeFile(join(compact.dir,'compact-'+index+'.txt'),data);
    const previous=messages.length;
    assert.match(await sync(compact),/Почта приняла: 3/);
    assert.equal(messages.length-previous,1,'A compressible 6.79 MB folder fits into one letter');
    assert.match(await sync(compactReceiver),/Обновлено: 3/);
    for(const [index,data] of files.entries())assert.deepEqual(await readFile(join(compactReceiver.dir,'compact-'+index+'.txt')),data);

    const quiet=await device('quiet','tessera-workspace:1:'+randomBytes(32).toString('base64'));
    await quiet.page.getByText(/Почта приняла: 1/).waitFor();
    await quiet.page.waitForFunction(()=>!document.querySelector('fieldset').disabled);
    assert.deepEqual(quiet.reports,['Почта приняла: 1 · Обновлено: 0 · Удалено: 0 · Конфликтов: 0']);
  }
  if(!tls){
    const sender=await device('damaged-mail-sender'),receiver=await device('damaged-mail-receiver');
    await sender.page.getByRole('button',{name:'Создать ключ'}).click();
    await receiver.page.getByLabel('Ключ пространства').fill(await sender.page.getByLabel('Ключ пространства').inputValue());
    await writeFile(join(sender.dir,'before.txt'),'before');
    await sync(sender);
    await sync(receiver);
    const baseline=messages.at(-1);
    const damaged=Buffer.from(baseline.payload,'base64');
    damaged[damaged.length-1]^=1;
    messages.push({uid:baseline.uid+1,source:baseline.source,payload:damaged.toString('base64')});
    messages.push({uid:baseline.uid+2,source:baseline.source,invalid:true});
    await writeFile(join(sender.dir,'after.txt'),'after');
    await sync(sender);

    failFetchAfter=baseline.uid+2;
    assert.match(await syncStatus(receiver),/Почтовый сервер не ответил вовремя/);
    assert.ok(!(await readdir(receiver.dir)).includes('after.txt'));
    failFetchAfter=Infinity;
    receiver.fetches.length=0;
    assert.match(await sync(receiver),/Повреждённых писем пропущено: 2/);
    assert.equal(receiver.fetches[0],baseline.uid);
    assert.equal(await readFile(join(receiver.dir,'after.txt'),'utf8'),'after');
    assert.doesNotMatch(await sync(receiver),/Повреждённых писем пропущено/);
  }
  if(!tls){
    const sameMetadata=await device('content-hash');
    await sameMetadata.page.getByRole('button',{name:'Создать ключ'}).click();
    const path=join(sameMetadata.dir,'same.txt');
    const fixedTimestamp=new Date('2025-01-01T00:00:00Z');
    await writeFile(path,'aaa');
    await utimes(path,fixedTimestamp,fixedTimestamp);
    assert.match(await sync(sameMetadata),/Почта приняла: 1/);
    await writeFile(path,'bbb');
    await utimes(path,fixedTimestamp,fixedTimestamp);
    assert.match(await sync(sameMetadata),/Почта приняла: 1/);
    const snapshot=await journalSnapshot(sameMetadata.page);
    assert.equal(snapshot.known['same.txt'].hash,createHash('sha256').update('bbb').digest('hex'));
    await sameMetadata.page.context().close();
  }
  if(!tls){
    messages.length=0;
    await journalReplay();
    await journalMigration();
    await journalReceipts();
    await journalRecovery();
    await applyRecovery();
  }
  console.log('UI sync regression scenarios passed.');
}
async function upgrade(){
  const reset=process.argv.includes('--change-validity');
  const legacy=process.env.TESSERA_LEGACY_DIST;
  assert.ok(legacy,'Set TESSERA_LEGACY_DIST to a built 1.3.0 dist directory');
  async function old(name){
    const d=await device(name);
    await d.page.route('**/*',route=>{
      const path=new URL(route.request().url()).pathname;
      return route.fulfill({path:join(legacy,path==='/'?'index.html':path)});
    });
    await d.page.reload();
    await d.page.getByLabel('Почтовый адрес').fill('test@mail.ru');
    await d.page.getByLabel('Пароль приложения').fill('local-test-only');
    return d;
  }
  const a=await old('legacy'),b=await old('upgraded');
  await a.page.getByRole('button',{name:'Создать ключ'}).click();
  const key=await a.page.getByLabel('Ключ пространства').inputValue();
  await b.page.getByLabel('Ключ пространства').fill(key);
  for(let i=0;i<18;i++){
    await writeFile(join(a.dir,'note'),String(i));
    await sync(a);
  }
  await sync(b);
  const edit=async(d,value,time)=>{
    await writeFile(join(d.dir,'note'),value);
    await utimes(join(d.dir,'note'),time,time);
    await sync(d);
  };
  await edit(a,'branch',800);
  await edit(b,'winner',1000);
  const conflict=(await readdir(b.dir)).find(p=>p.includes('(conflict '));
  assert.ok(conflict);
  const before=await journalSnapshot(b.page);
  const count=messages.length;
  await b.page.unrouteAll();
  await b.page.reload();
  await b.page.getByRole('heading',{name:'Рабочая папка'}).waitFor();
  b.fetches.length=0;
  failFetchAfter=16;
  b.startMetrics();
  await b.page.evaluate(()=>{window.syncPerformance={};});
  const counters=()=>b.page.evaluate(()=>window.syncPerformance);
  const start=globalThis.performance.now();
  assert.match(await syncStatus(b),/Почтовый сервер не ответил вовремя/);
  const partial=globalThis.performance.now()-start;
  assert.deepEqual(b.fetches,[0,16]);
  const first=await counters();
  const partialIndex=(await journalSnapshot(b.page)).temporaryParents;
  assert.ok(partialIndex>0);
  failFetchAfter=Infinity;
  if(reset){
    uidValidity='2';
    const branch=messages[18];
    messages[18]={...messages[19],uid:19};
    messages[19]={...branch,uid:20};
  }
  await b.page.reload();
  await b.page.getByRole('heading',{name:'Рабочая папка'}).waitFor();
  await b.page.evaluate(()=>{window.syncPerformance={};});
  const resume=globalThis.performance.now();
  await sync(b);
  const elapsed=partial+globalThis.performance.now()-resume;
  assert.deepEqual(b.fetches,reset?[0,16,16,0,16,count]:[0,16,16,count]);
  const metrics=b.finishMetrics();
  const second=await counters();
  assert.equal(first.decrypt.calls+second.decrypt.calls,reset?16+count:count);
  for(const name of ['write','remove','mkdir','rmdir','sync_mail_send'])assert.equal(metrics.calls[name]??0,0);
  assert.equal(messages.length,count);
  const after=await journalSnapshot(b.page);
  assert.equal(after.temporaryParents,0);
  assert.equal(after.known.note.id,before.known.note.id);
  const extraBytes=Buffer.byteLength(JSON.stringify(after.known))-Buffer.byteLength(JSON.stringify(before.known));
  assert.equal(await readFile(join(b.dir,conflict),'utf8'),'branch');
  b.fetches.length=0;
  await b.page.evaluate(()=>{window.syncPerformance={};});
  const idle=globalThis.performance.now();
  await sync(b);
  console.log(JSON.stringify({letters:count,partialIndex,extraBytes,elapsed,idle:globalThis.performance.now()-idle,metrics,first,second,quiet:await counters(),
    payloadChars:messages.reduce((n,m)=>n+m.payload.length,0)}));
  assert.deepEqual(b.fetches,[count]);
  // A user can edit a legacy copy. Fetch only the exact authenticated
  // revision and never overwrite that user's changes.
  await writeFile(join(b.dir,conflict),'private');
  b.fetches.length=0;
  const offset=reset?19:18;
  assert.deepEqual(after.known.note.others[0].mail,{validity:uidValidity,uids:[offset+1]});
  const saved=messages[offset];
  messages[offset]={...saved,invalid:true};
  await writeFile(join(b.dir,'note'),'backwards');
  await utimes(join(b.dir,'note'),500,500);
  assert.match(await sync(b),/Отложено изменений: 1/);
  assert.equal(await readFile(join(b.dir,'note'),'utf8'),'backwards');
  assert.equal(b.fetches.filter(uid=>uid===offset).length,1);
  if(reset){
    // A damaged historical letter must not block other paths. A valid
    // redelivery can repair its pointer even after rebuilding has finished.
    messages[offset]={...saved,payload:'AAAA'};
    const prior=messages.length;
    await writeFile(join(b.dir,'independent.txt'),'independent');
    assert.match(await sync(b),/Отложено изменений: 1/);
    assert.equal(await readFile(join(b.dir,'note'),'utf8'),'backwards');
    assert.equal(messages.length,prior+1);
    messages.push({...saved,uid:messages.length+1});
  }else messages[offset]=saved;
  const sent=messages.length;
  await b.page.reload();
  await sync(b);
  assert.equal(messages.length,sent);
  assert.equal(await readFile(join(b.dir,'note'),'utf8'),'branch');
  assert.equal(await readFile(join(b.dir,conflict),'utf8'),'private');
  await writeFile(join(b.dir,'new.txt'),'new client');
  await sync(b);
  await sync(a);
  assert.equal(await readFile(join(a.dir,'new.txt'),'utf8'),'new client');
  if(reset)assert.equal(await readFile(join(a.dir,'independent.txt'),'utf8'),'independent');
  await writeFile(join(a.dir,'old.txt'),'old client');
  await sync(a);
  await sync(b);
  assert.equal(await readFile(join(b.dir,'old.txt'),'utf8'),'old client');
}

try{
  if(process.argv.includes('--upgrade')){
    await upgrade();
    console.log('Mixed-version upgrade passed.');
  }else if(process.argv.includes('--apply-recovery')){
    await applyRecovery();
    console.log('Incoming apply recovery passed.');
  }else if(process.argv.includes('--journal-replay')){
    await journalReplay();
    console.log('Journal replay passed.');
  }else if(process.argv.includes('--journal')){
    await journalReplay();
    await journalMigration();
    await journalReceipts();
    await journalRecovery();
    console.log('Journal migration and recovery passed.');
  }else if(performanceMode){
    await runSyncPerformance({
      device,syncStatus,messages,
      interruptAfter(accepted){failAfter=accepted;},
    });
  }else await runRegression();
}finally{await browser.close();server.close();await rm(temp,{recursive:true,force:true});}
