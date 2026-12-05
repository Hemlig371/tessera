import {apply,applyDeferredRemovals,collect,digest,hasLocalChanges,safePath,scan,type Packet,type State} from '../core/folder-sync';
import {parseSyncInvitation} from '../core/sync-pairing';
import {currentMailFormat,importWorkspaceKey,InvalidMailPacket,mailFormats,type MailFormat} from '../core/mail-packet';
import {partSizes,packetBytes,sendBatch} from '../core/mail-batch';
import type {MailAccount} from '../core/mail-account';
import {files} from './folder-files';
import {decryptMailItem,fetchWorkspacePage,sendWorkspacePacket,serverMailLimit,type Item,type Page} from './workspace-mail';

const encoder=new TextEncoder();
const decoder=new TextDecoder();
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const maxSize=64*1024*1024;
type MailFailure='invalidMessage'|'invalidPacket';
type Journal=State & {cursor:number;validity:string|null;policy?:string;headerScan?:boolean;incomplete?:Record<string,number[]>;
  waiting?:Record<string,{format:MailFormat;path:string;size:number}>;
  obsolete?:Record<string,{path:string;device?:string}>;invalidMail?:Record<number,MailFailure>};
async function openStore(){
  return new Promise<IDBDatabase>((ok,fail)=>{
    const request=indexedDB.open('workspace-files-v1',1);
    request.onupgradeneeded=()=>request.result.createObjectStore('sync');
    request.onsuccess=()=>ok(request.result);request.onerror=()=>fail(request.error);
  });
}
function storeValue<T>(db:IDBDatabase,key:string,action:'get'|'put'|'delete',value?:unknown):Promise<T>{
  return new Promise((ok,fail)=>{
    const tx=db.transaction('sync',action==='get'?'readonly':'readwrite');
    const store=tx.objectStore('sync');
    const req=action==='get'?store.get(key):action==='delete'?store.delete(key):store.put(value,key);
    tx.oncomplete=()=>ok(req.result);tx.onabort=()=>fail(tx.error);
  });
}
function clearMailCache(db:IDBDatabase,prefix:string):Promise<void>{
  return new Promise((ok,fail)=>{
    const tx=db.transaction('sync','readwrite');
    tx.objectStore('sync').delete(IDBKeyRange.bound(prefix,prefix+'\uffff'));
    tx.oncomplete=()=>ok();tx.onabort=()=>fail(tx.error);
  });
}
function validate(p:Packet,format:MailFormat){
  const e=p?.event;
  const size=p?.partSize??partSizes[format];
  if(!e||!uuid.test(e.id)||!uuid.test(e.device)||typeof e.path!=='string'||!['file','dir','remove','rmdir'].includes(e.op)||
    (e.base!==null&&!uuid.test(e.base))||!Number.isSafeInteger(e.time)||!Number.isSafeInteger(e.size)||e.size<0||e.size>maxSize||
    (e.supersedes!==undefined&&(e.op!=='file'||!Array.isArray(e.supersedes)||e.supersedes.some(id=>
      typeof id!=='string'||!uuid.test(id)||id===e.id||id===e.base)))||
    (e.op==='file'?!/^[0-9a-f]{64}$/.test(e.hash):e.size!==0)||
    (p.partSize!==undefined&&(format<5||p.count===1||!Number.isInteger(size)||size<1024||size>partSizes[format]))||
    ((format===2||p.count!==1)&&p.count!==Math.max(1,Math.ceil(e.size/size)))||
    !Number.isInteger(p.part)||p.part<0||p.part>=p.count||typeof p.body!=='string')throw Error('invalidPacket');
}
function workspaceSource(fingerprint:string){
  return [fingerprint.slice(0,8),fingerprint.slice(8,12),fingerprint.slice(12,16),fingerprint.slice(16,20),fingerprint.slice(20,32)].join('-');
}
function transferKey(id:string,format:MailFormat,partSize?:number){
  if(format===2)return id;
  return id+(format===3?':batch':':batch-v'+format)+(partSize===undefined?'':':'+partSize);
}
function journalKey(folder:string,account:MailAccount,fingerprint:string){
  return digest(encoder.encode(JSON.stringify([folder,account.address.toLowerCase(),fingerprint,...(account.mailboxId?[account.mailboxId]:[])])));
}
export async function checkLocalWorkspace(folder:string,account:MailAccount,invitation:string,limit:number,signal?:AbortSignal){
  const prefix=await journalKey(folder,account,await digest(parseSyncInvitation(invitation)));
  const db=await openStore();
  try{
    const state=await storeValue<Journal|undefined>(db,prefix,'get');
    return await hasLocalChanges(files,state??{known:{}},limit,signal);
  }finally{db.close();}
}
async function readMessage(item:Item,key:CryptoKey,format:MailFormat):Promise<Packet[]>{
  const decoded=JSON.parse(decoder.decode(await decryptMailItem(item,key,format)));
  const packets:Packet[]=format===2?[decoded]:decoded?.packets;
  if(!Array.isArray(packets)||!packets.length)throw Error('invalidPacket');
  for(const packet of packets)validate(packet,format);
  if(format<5&&packets.length>1&&packets.some(packet=>packet.count!==1))throw Error('invalidPacket');
  return packets;
}
function isInvalidMailPacket(error:unknown){
  return error instanceof InvalidMailPacket||error instanceof SyntaxError||
    (error instanceof DOMException&&['InvalidCharacterError','OperationError'].includes(error.name))||
    (error instanceof Error&&['invalidPacket','invalidFile'].includes(error.message));
}
export async function synchronize(folder:string,account:MailAccount,invitation:string,limit:number,mailLimit:number,full:boolean,
  progress:(s:string)=>void){
  const raw=parseSyncInvitation(invitation), key=await importWorkspaceKey(raw);
  const fingerprint=await digest(raw);
  const formats=new Map<string,MailFormat>();
  for(const format of mailFormats){
    const source=workspaceSource(format===2?fingerprint:await digest(encoder.encode('tessera-batch-v'+format+':'+fingerprint)));
    formats.set(source,format);
  }
  const batchSource=[...formats.entries()].find(([,format])=>format===currentMailFormat)![0];
  const prefix=await journalKey(folder,account,fingerprint);
  const db=await openStore();
  const mailCache=prefix+':mail-page:';
  try {
    await clearMailCache(db,mailCache);
    const state:Journal=await storeValue<Journal|undefined>(db,prefix,'get')??{device:crypto.randomUUID(),known:{},seen:{},cursor:0,validity:null};
    const incomplete=state.incomplete??={};
    const waiting=state.waiting??={};
    const obsolete=state.obsolete??={};
    const save=()=>storeValue<void>(db,prefix,'put',state);
    if(!state.headerScan){state.cursor=0;state.headerScan=true;}
    await save();
    let sent=0;
    const applied={updated:0,removed:0,conflict:0};
    const record=(outcome:Awaited<ReturnType<typeof apply>>)=>{if(outcome&&outcome!=='deferred')applied[outcome]++;};
    let sendingLimit:number|undefined;
    const {ignore:initialIgnore,skipped,rules}=await collect(files,state,limit,full,async batch=>{
      sendingLimit??=Math.min(mailLimit,(await serverMailLimit(account))??mailLimit);
      await sendBatch(key,batch,async wire=>{
        progress('Отправка пакета');
        await sendWorkspacePacket(account,batchSource,wire);
      },sendingLimit);
      sent+=batch.length;
    },save);
    const policy=JSON.stringify([rules,limit]);
    if(state.policy!==policy){state.cursor=0;state.policy=policy;await save();}
    let ignore=initialIgnore;
    let excluded=skipped;
    const invalid=new Map<number,MailFailure>();
    async function* incoming(page:Page,boundary:number,applying:boolean,cached=false){
      function reject(uid:number,reason:MailFailure){
        invalid.set(uid,reason);
        if(applying)(state.invalidMail??={})[uid]=reason;
      }
      for(const {uid,source} of page.invalidMessages??[]){
        if(uid<=boundary&&(!source||formats.has(source)))reject(uid,'invalidMessage');
      }
      for(const item of page.messages){
        if(item.uid>boundary)continue;
        const format=formats.get(item.source);
        if(format===undefined)continue;
        if(cached&&invalid.has(item.uid)){
          reject(item.uid,'invalidPacket');
          continue;
        }
        let packets:Packet[];
        try {
          packets=await readMessage(item,key,format);
          if(!cached){
            for(const packet of packets){
              const bytes=packetBytes(packet,packet.partSize??partSizes[format]);
              if(packet.count===1&&packet.event.op==='file'&&await digest(bytes)!==packet.event.hash)throw Error('invalidFile');
            }
          }
        }catch(error){
          if(!isInvalidMailPacket(error))throw error;
          reject(item.uid,'invalidPacket');
          continue;
        }
        for(const packet of packets)yield {item,packet,format};
      }
    }
    function retireParts(id:string,stagedKeys:string[]){
      for(const transfer of Object.keys(incomplete)){
        if(transfer!==id&&!transfer.startsWith(id+':'))continue;
        for(const part of incomplete[transfer]??[])stagedKeys.push(prefix+':'+transfer+':'+part);
        delete incomplete[transfer];
      }
    }
    async function receive(item:Item,packet:Packet,format:MailFormat){
      const event=packet.event;
      if(state.seen[event.id])return;
      const retired=obsolete[event.id];
      if(event.op==='file'&&retired?.path===event.path&&(!retired.device||retired.device===event.device))return;
      if(!safePath(event.path)||ignore(event.path)||event.size>limit){excluded++;return;}
      const size=packet.partSize??partSizes[format];
      let bytes=packetBytes(packet,size);
      if(packet.count>1){
        const transfer=transferKey(event.id,format,packet.partSize);
        const stage=prefix+':'+transfer+':';
        await storeValue(db,stage+packet.part,'put',item);
        const prior=incomplete[transfer];
        const arrived=Array.isArray(prior)?prior:[];
        if(!arrived.includes(packet.part))arrived.push(packet.part);
        incomplete[transfer]=arrived;
        if(arrived.length!==packet.count)return;
        bytes=new Uint8Array(event.size);
        for(let part=0;part<packet.count;part++){
          const saved=await storeValue<Item|undefined>(db,stage+part,'get');
          if(!saved)throw Error('missingStagedPart');
          const block=(await readMessage(saved,key,format)).find(candidate=>candidate.event.id===event.id&&candidate.part===part&&candidate.partSize===packet.partSize);
          if(!block||block.part!==part||block.count!==packet.count||
            JSON.stringify(block.event)!==JSON.stringify(event))throw Error('invalidParts');
          bytes.set(packetBytes(block,size),part*size);
        }
      }
      progress('Получение пакета');
      const outcome=await apply(files,state,event,bytes);
      const waitingKey=prefix+':waiting:'+event.id;
      if(outcome==='deferred'){
        if(!waiting[event.id]){
          await storeValue(db,waitingKey,'put',item);
          waiting[event.id]={format,path:event.path,size:event.size};
          await save();
        }
        return;
      }
      record(outcome);
      const wasWaiting=!!waiting[event.id];
      delete waiting[event.id];
      const stagedKeys:string[]=[];
      retireParts(event.id,stagedKeys);
      if(event.op==='file'&&(outcome==='updated'||outcome==='conflict'||state.known[event.path]?.id===event.id)){
        for(const id of event.supersedes??[]){
          if(state.seen[id]||waiting[id])continue;
          obsolete[id]={path:event.path,device:event.device};
          retireParts(id,stagedKeys);
        }
        const base=event.base;
        if(base&&!state.seen[base]&&!waiting[base]&&Object.keys(incomplete).some(transfer=>transfer===base||transfer.startsWith(base+':'))){
          obsolete[base]={path:event.path};
          retireParts(base,stagedKeys);
        }
      }
      await save();
      if(event.path!=='.tesseraignore')await applyDeferredRemovals(files,state,ignore,record,save);
      for(const stagedKey of stagedKeys)await storeValue(db,stagedKey,'delete');
      if(wasWaiting)await storeValue(db,waitingKey,'delete');
    }
    // Discover incoming rules before materializing any other files from this mailbox snapshot.
    let scanned=state.cursor;
    let cacheStart=scanned;
    let cacheAvailable=true;
    for(;;){
      progress('Проверка входящих писем');
      const page=await fetchWorkspacePage(account,scanned);
      if(state.validity!==null&&state.validity!==page.uidValidity){
        scanned=0;cacheStart=0;state.cursor=0;state.validity=page.uidValidity;
        invalid.clear();delete state.invalidMail;
        await clearMailCache(db,mailCache);await save();continue;
      }
      state.validity=page.uidValidity;
      const next=Number(page.lastFetchedUid);
      if(!Number.isSafeInteger(next)||next<scanned)throw Error('invalidCursor');
      if(next===scanned)break;
      for await(const {item,packet,format} of incoming(page,next,false)){
        if(packet.event.path==='.tesseraignore')await receive(item,packet,format);
      }
      if(cacheAvailable){
        try{await storeValue(db,mailCache+scanned,'put',page);}
        catch(error){
          if(!(error instanceof DOMException)||error.name!=='QuotaExceededError')throw error;
          cacheAvailable=false;
        }
      }
      scanned=next;
    }
    const updatedRules=await files.kind('.tesseraignore')==='file'?decoder.decode(await files.read('.tesseraignore')):'';
    if(updatedRules!==rules){
      ignore=(await scan(files,limit)).ignore;
      state.policy=JSON.stringify([updatedRules,limit]);
      state.cursor=0;
      await save();
    }
    while(state.cursor<scanned){
      const cursor=state.cursor;
      const cached=await storeValue<Page|undefined>(db,mailCache+cursor,'get');
      const page=cached??await fetchWorkspacePage(account,cursor);
      // A changed ignore policy can rewind before the cached range.
      const boundary=cursor<cacheStart?cacheStart:scanned;
      if(page.uidValidity!==state.validity)throw Error('mailboxChanged');
      for await(const {item,packet,format} of incoming(page,boundary,true,!!cached)){
        if(packet.event.path!=='.tesseraignore')await receive(item,packet,format);
      }
      const next=Number(page.lastFetchedUid);
      if(!Number.isSafeInteger(next)||next<=state.cursor)throw Error('invalidCursor');
      state.cursor=Math.min(boundary,next);await save();
      if(cached)await storeValue(db,mailCache+cursor,'delete');
    }
    await applyDeferredRemovals(files,state,ignore,record,save);
    let appliedFromQueue:boolean;
    do{
      appliedFromQueue=false;
      for(const [id,entry] of Object.entries(waiting)){
        if(ignore(entry.path)||entry.size>limit)continue;
        const saved=await storeValue<Item|undefined>(db,prefix+':waiting:'+id,'get');
        if(!saved)throw Error('missingStagedChange');
        const packet=(await readMessage(saved,key,entry.format)).find(candidate=>candidate.event.id===id);
        if(!packet)throw Error('invalidPacket');
        await receive(saved,packet,entry.format);
        if(!waiting[id])appliedFromQueue=true;
      }
    }while(appliedFromQueue&&Object.keys(waiting).length);
    const pending=new Set(Object.keys(incomplete).map(transfer=>transfer.split(':')[0]).filter(id=>id&&!waiting[id])).size;
    return {sent,...applied,skipped:excluded,pending,invalidMail:invalid.size,
      deferred:Object.values(state.deferredRemovals??{}).filter(event=>!ignore(event.path)).length,
      waiting:Object.values(waiting).filter(entry=>!ignore(entry.path)&&entry.size<=limit).length};
  }finally{
    try{await clearMailCache(db,mailCache);}finally{db.close();}
  }
}
