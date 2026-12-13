import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';

export function installCounters(){
  window.syncPerformance={};
  function count(name,bytes=0,ms=0){
    const metric=window.syncPerformance[name]??={calls:0,bytes:0,ms:0};
    metric.calls++;
    metric.bytes+=bytes;
    metric.ms+=ms;
  }
  for(const name of ['encrypt','decrypt','digest']){
    const original=window.SubtleCrypto.prototype[name];
    window.SubtleCrypto.prototype[name]=async function(...args){
      const started=globalThis.performance.now();
      try{return await original.apply(this,args);}
      finally{count(name,args.at(-1).byteLength,globalThis.performance.now()-started);}
    };
  }
  for(const name of ['CompressionStream','DecompressionStream']){
    window[name]=new Proxy(window[name],{
      construct(target,args){
        count(name);
        return new target(...args);
      }
    });
  }
  const transaction=window.IDBDatabase.prototype.transaction;
  window.IDBDatabase.prototype.transaction=function(...args){
    count(args[1]==='readwrite'?'idbWrite':'idbRead');
    return transaction.apply(this,args);
  };
}

function binaryFixture(size,label){
  const data=Buffer.alloc(size);
  const blocks=Math.ceil(size/65536);
  for(let block=0;block<blocks;block++){
    const offset=block*65536;
    const length=Math.min(65536,size-offset);
    createHash('shake256',{outputLength:length}).update(label+':'+block).digest().copy(data,offset);
  }
  return data;
}

async function seedHistory(page){
  await page.evaluate(async()=>{
    const db=await new Promise((resolve,reject)=>{
      const req=window.indexedDB.open('workspace-files-v1',1);
      req.onsuccess=()=>resolve(req.result);
      req.onerror=()=>reject(req.error);
    });
    try{
      await new Promise((resolve,reject)=>{
        const tx=db.transaction('sync','readwrite');
        const cursor=tx.objectStore('sync').openCursor();
        cursor.onsuccess=()=>{
          const row=cursor.result;
          if(!row||typeof row.key!=='string'||row.key.includes(':')){tx.abort();return;}
          const groups=new Map();
          for(let index=0;index<50000;index++){
            const id='00000000-0000-4000-8000-'+index.toString(16).padStart(12,'0');
            const suffix=id.slice(-3);
            if(!groups.has(suffix))groups.set(suffix,[]);
            groups.get(suffix).push(id);
          }
          for(const [suffix,ids] of groups)tx.objectStore('sync').put(ids,[row.key+':history','seen',suffix]);
        };
        tx.oncomplete=resolve;
        tx.onabort=()=>reject(tx.error??Error('Missing journal'));
      });
    }finally{db.close();}
  });
}

export async function runSyncPerformance({device,syncStatus,messages,interruptAfter}){
  async function measure(name,d,expected){
    await d.page.evaluate(()=>{window.syncPerformance={};});
    const before=messages.length;
    d.startMetrics();
    const started=globalThis.performance.now();
    const result=await syncStatus(d,120000);
    const totalMs=globalThis.performance.now()-started;
    const native=d.finishMetrics();
    const browser=await d.page.evaluate(()=>window.syncPerformance);
    assert.match(result,expected);
    const sample={name,totalMs,acceptedLetters:messages.length-before,...native,browser};
    console.log(JSON.stringify(sample));
    return sample;
  }
  for(let run=1;run<=3;run++){
    messages.length=0;
    interruptAfter(Infinity);
    const sender=await device('performance-sender-'+run);
    const receiver=await device('performance-receiver-'+run);
    await sender.page.getByRole('button',{name:'Создать ключ'}).click();
    const key=await sender.page.getByLabel('Ключ пространства').inputValue();
    await receiver.page.getByLabel('Ключ пространства').fill(key);
    const aged=await device('performance-aged-'+run);
    await aged.page.getByLabel('Ключ пространства').fill(key);
    for(const d of [receiver,aged])assert.match(await syncStatus(d),/Почта приняла: 0/);
    await seedHistory(aged.page);
    const text='Tessera synthetic text fixture\n'.repeat(16);
    for(let i=0;i<1000;i++)await writeFile(join(sender.dir,'note-'+i+'.txt'),text);
    const out=await measure(run+'/text/send',sender,/Почта приняла: 1000/);
    assert.equal(out.acceptedLetters,1);
    const receivers=run===2?[[aged,'text/aged'],[receiver,'text/receive']]:[[receiver,'text/receive'],[aged,'text/aged']];
    for(const [d,label] of receivers){
      await measure(run+'/'+label,d,/Обновлено: 1000/);
      assert.equal(await readFile(join(d.dir,'note-999.txt'),'utf8'),text);
    }
    await aged.page.context().close();
    assert.equal(await readFile(join(receiver.dir,'note-999.txt'),'utf8'),text);
    for(let i=1;i<=2;i++){
      const idle=await measure(run+'/idle/'+i,receiver,/Почта приняла: 0 · Обновлено: 0/);
      assert.equal(idle.calls.read??0,0);
      assert.equal(idle.calls.hashes,Math.ceil(1000/32));
      assert.equal(idle.calls.sync_mail_fetch,1);
      assert.equal(idle.acceptedLetters,0);
    }
    const group=Array.from({length:5},(_,i)=>binaryFixture(2*1024*1024,'group-'+i));
    for(const [i,data] of group.entries())await writeFile(join(sender.dir,'binary-'+i),data);
    const groupOut=await measure(run+'/binary/send',sender,/Почта приняла: 5/);
    assert.ok(groupOut.acceptedLetters>2);
    const groupIn=await measure(run+'/binary/receive',receiver,/Обновлено: 5/);
    assert.equal(groupIn.calls.sync_mail_fetch,2);
    for(const [i,data] of group.entries())assert.deepEqual(await readFile(join(receiver.dir,'binary-'+i)),data);
    const binary=binaryFixture(8*1024*1024,'multipart');
    await writeFile(join(sender.dir,'multipart.bin'),binary);
    interruptAfter(1);
    const partial=await measure(run+'/multipart/partial',sender,/Обмен не завершён/);
    assert.equal(partial.acceptedLetters,1);
    await measure(run+'/multipart/incomplete',receiver,/Не все части получены: 1/);
    interruptAfter(Infinity);
    const retry=await measure(run+'/multipart/retry',sender,/Почта приняла: 1/);
    assert.equal(retry.acceptedLetters,2);
    await measure(run+'/multipart/receive',receiver,/Обновлено: 1/);
    assert.deepEqual(await readFile(join(receiver.dir,'multipart.bin')),binary);
    await sender.page.context().close();
    await receiver.page.context().close();
  }
}
