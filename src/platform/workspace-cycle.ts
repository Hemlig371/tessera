import {rebuild,indexPage,type HistoryEntry} from './causal-history';
import {loadHistory} from './journal-history';
import {stagedMail} from './staged-mail';
import {compactJournal,readLocalJournal,readJournal,trackJournal,type MailFailure} from './workspace-journal';
import {apply,reconcile,type Restore,type ApplyIntent,type Operation,checkFileBody,type IncomingBody,applyDeferredRemovals,collect,digest,hasLocalChanges,safePath,scan,type Packet} from '../core/folder-sync';
import {parseSyncInvitation} from '../core/sync-pairing';
import {currentMailFormat,importWorkspaceKey,InvalidMailPacket,mailFormats,type MailFormat} from '../core/mail-packet';
import {partSizes,packetBytes,sendBatch} from '../core/mail-batch';
import type {MailAccount} from '../core/mail-account';
import {files} from './folder-files';
import {closeMailSession,decryptMailItem,fetchWorkspacePage,sendWorkspacePacket,serverMailLimit,type Item,type Page} from './workspace-mail';

const encoder=new TextEncoder();
const decoder=new TextDecoder();
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const maxSize=64*1024*1024;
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
    const state=await readLocalJournal(db,prefix);
    return await hasLocalChanges(files,state,limit,signal);
  }finally{db.close();}
}
type DecodedMail={packets:Packet[];rawSize:number;bytes:Map<Packet,IncomingBody>};
async function readMessage(item:Item,key:CryptoKey,format:MailFormat):Promise<DecodedMail>{
  const raw=await decryptMailItem(item,key,format);
  const decoded=JSON.parse(decoder.decode(raw));
  const packets:Packet[]=format===2?[decoded]:decoded?.packets;
  if(!Array.isArray(packets)||!packets.length)throw Error('invalidPacket');
  for(const packet of packets)validate(packet,format);
  if(format<5&&packets.length>1&&packets.some(packet=>packet.count!==1))throw Error('invalidPacket');
  return {packets,rawSize:raw.byteLength,bytes:new Map()};
}
function decodedCache(){
  const limit=64*1024*1024;
  const entries=new Map<number,{item:Item;format:MailFormat;decoded:DecodedMail;size:number}>();
  let used=0;
  function get(item:Item,format:MailFormat){
    const entry=entries.get(item.uid);
    return entry?.format===format&&entry.item.source===item.source&&entry.item.payload===item.payload?entry.decoded:undefined;
  }
  function forget(item:Item){
    const entry=entries.get(item.uid);
    if(entry?.item.payload!==item.payload)return;
    used-=entry.size;
    entries.delete(item.uid);
  }
  function canKeepBodies(item:Item,decoded:DecodedMail){
    const bodyBytes=decoded.packets.reduce((size,packet)=>size+Math.floor(packet.body.length*3/4),0);
    return !entries.has(item.uid)&&2*(decoded.rawSize+item.payload.length)+bodyBytes<=limit-used;
  }
  function put(item:Item,format:MailFormat,decoded:DecodedMail){
    let size=2*(decoded.rawSize+item.payload.length);
    for(const bytes of decoded.bytes.values())size+=bytes.byteLength;
    if(size>limit-used||entries.has(item.uid))return;
    entries.set(item.uid,{item,format,decoded,size});
    used+=size;
  }
  return {get,forget,put,canKeepBodies,clear(){entries.clear();used=0;}};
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
  const sessionId=crypto.randomUUID();
  let journalReady=false;
  try {
    await clearMailCache(db,mailCache);
    const previous=await readJournal(db,prefix);
    journalReady=true;
    const {state,save,resetInvalidMail}=trackJournal(db,prefix,previous??{rebuilt:true,device:crypto.randomUUID(),known:{},seen:{},cursor:0,validity:null},!!previous);
    state.incomplete??={};
    const incomplete=state.incomplete;
    state.waiting??={};
    const waiting=state.waiting;
    state.obsolete??={};
    const obsolete=state.obsolete;
    const staging=stagedMail(db,prefix);
    async function prepare(intent:ApplyIntent){
      state.pendingApply=intent;
      await save();
    }
    async function commit(){
      state.pendingApply=undefined;
      await save();
    }
    const pendingApply=state.pendingApply;
    if(pendingApply){
      const {event}=pendingApply;
      await loadHistory(db,prefix,state,[event]);
      if(await reconcile(files,state,pendingApply))retire(event,true);
      await commit();
    }
    async function resetGeneration(validity:string){
      state.validity=validity;
      state.cursor=0;
      state.rebuilt=0;
      resetInvalidMail();
      await save(null);
    }
    if(state.rebuilt!==true){
      progress('Проверка входящих писем');
      const changed=await rebuild(db,prefix,state,after=>fetchWorkspacePage(account,after,sessionId),async item=>{
        const format=formats.get(item.source);
        if(!format)return [];
        try{return (await readMessage(item,key,format)).packets;}
        catch(error){if(isInvalidMailPacket(error))return [];throw error;}
      },save);
      if(changed!==undefined)await resetGeneration(changed);
    }
    const unavailable=new Set<string>();
    const restore:Restore=async(t,path)=>{
      if(unavailable.has(t.id))return;
      unavailable.add(t.id);
      if(!t.mail||t.mail.validity!==state.validity)return;
      let bytes:Uint8Array<ArrayBuffer>|undefined;
      try{
        for(const [part,uid] of t.mail.uids.entries()){
          if(!uid)return;
          const page=await fetchWorkspacePage(account,uid-1,sessionId,1);
          if(page.uidValidity!==state.validity)return;
          const item=page.messages.find(m=>m.uid===uid);
          const format=item&&formats.get(item.source);
          if(!item||!format)return;
          const packet=(await readMessage(item,key,format)).packets.find(p=>p.event.id===t.id&&p.event.path===path&&p.part===part);
          if(!packet||packet.event.hash!==t.hash||packet.count!==t.mail.uids.length||packet.event.size>limit)return;
          bytes??=new Uint8Array(packet.event.size);
          const size=packet.partSize??partSizes[format];
          bytes.set(packetBytes(packet,size),part*size);
        }
      }catch(error){
        if(isInvalidMailPacket(error))return;
        throw error;
      }
      unavailable.delete(t.id);
      return bytes;
    };
    const active=new Set(Object.keys(waiting).map(id=>prefix+':waiting:'+id));
    for(const [transfer,parts] of Object.entries(incomplete))
      for(const part of parts)active.add(prefix+':'+transfer+':'+part);
    await staging.prune(active);
    if(!state.headerScan){state.cursor=0;state.headerScan=true;}
    await save();
    let sent=0;
    const applied={updated:0,removed:0,conflict:0};
    const record=(outcome:Awaited<ReturnType<typeof apply>>)=>{if(outcome&&outcome!=='deferred')applied[outcome]++;};
    state.sentParts??={};
    const sentParts=state.sentParts;
    let sendingLimit:number|undefined;
    const {ignore:initialIgnore,skipped,rules}=await collect(files,state,limit,full,async batch=>{
      sendingLimit??=Math.min(mailLimit,(await serverMailLimit(account,sessionId))??mailLimit);
      await sendBatch(key,batch,async wire=>{
        progress('Отправка пакета');
        await sendWorkspacePacket(account,batchSource,wire,sessionId);
      },sendingLimit,{
        confirmed:({id,layout,part})=>sentParts[id]?.layout===layout&&sentParts[id].parts.includes(part),
        async confirm(parts){
          for(const {id,layout,part} of parts){
            const existing=sentParts[id];
            const accepted=existing?.layout===layout?existing.parts:[];
            if(!accepted.includes(part))sentParts[id]={layout,parts:[...accepted,part]};
          }
          await save();
        }
      });
      sent+=batch.length;
    },save,paths=>loadHistory(db,prefix,state,[],paths));
    await loadHistory(db,prefix,state,Object.values(state.deferredRemovals??{}));
    const policy=JSON.stringify([rules,limit]);
    if(state.policy!==policy){state.cursor=0;state.policy=policy;await save();}
    let ignore=initialIgnore;
    let excluded=skipped;
    const invalid=new Map<number,MailFailure>();
    const decoded=decodedCache();
    async function stagedMessage(item:Item,format:MailFormat){
      const existing=decoded.get(item,format);
      if(existing)return existing;
      const parsed=await readMessage(item,key,format);
      // A single staged part cannot supply another slot in this assembly.
      if(parsed.packets.length>1)decoded.put(item,format,parsed);
      return parsed;
    }
    async function* incoming(page:Page,boundary:number,applying:boolean,cached=false,history?:HistoryEntry[]){
      function reject(uid:number,reason:MailFailure){
        invalid.set(uid,reason);
        if(applying){state.invalidMail??={};state.invalidMail[uid]=reason;}
      }
      for(const {uid,source} of page.invalidMessages??[]){
        if(uid<=boundary&&(!source||formats.has(source)))reject(uid,'invalidMessage');
      }
      const processed=new Set<Item>();
      for(const item of page.messages){
        if(item.uid>boundary)continue;
        const format=formats.get(item.source);
        if(format===undefined)continue;
        if(cached&&invalid.has(item.uid)){
          reject(item.uid,'invalidPacket');
          continue;
        }
        let parsed:DecodedMail;
        try {
          const existing=cached?decoded.get(item,format):undefined;
          parsed=existing??await readMessage(item,key,format);
          if(!cached){
            const keepBodies=decoded.canKeepBodies(item,parsed);
            for(const packet of parsed.packets){
              const bytes=packet.count===1&&packet.event.op==='file'
                ?await checkFileBody(packet.body,packet.event.size,packet.event.hash)
                :packetBytes(packet,packet.partSize??partSizes[format]);
              if(keepBodies)parsed.bytes.set(packet,bytes);
            }
            if(!applying)for(const {event,part} of parsed.packets){
              if(history){
                if(safePath(event.path))history.push({event,part,uid:item.uid});
                continue;
              }
              // A missing letter may return under a new UID after discovery.
              // Refresh only existing candidates, without replaying the file.
              const current=state.known[event.path];
              const tip=current?.others?.find(t=>t.id===event.id&&t.hash===event.hash);
              if(!current||!tip||event.op!=='file')continue;
              const uids=tip.mail?.validity===page.uidValidity?[...tip.mail.uids]:[];
              if(uids[part]===item.uid)continue;
              uids[part]=item.uid;
              tip.mail={validity:page.uidValidity,uids};
              state.known[event.path]={...current};
            }
            // Only after authentication and validation of every body. The
            // application pass would skip every operation in this message.
            if(!applying&&parsed.packets.every(packet=>state.seen[packet.event.id])){
              processed.add(item);
              continue;
            }
            decoded.put(item,format,parsed);
          }
        }catch(error){
          if(!isInvalidMailPacket(error))throw error;
          reject(item.uid,'invalidPacket');
          continue;
        }
        try{
          const events=parsed.packets.filter(p=>(p.event.path!=='.tesseraignore')===applying).map(p=>p.event);
          await loadHistory(db,prefix,state,events);
          for(const packet of parsed.packets)yield {item,packet,format,parsed};
          if(applying)await save();
        }finally{
          if(applying)decoded.forget(item);
        }
      }
      if(processed.size)page.messages=page.messages.filter(item=>!processed.has(item));
    }
    function retireParts(id:string,stagedKeys:string[]){
      for(const transfer of Object.keys(incomplete)){
        if(transfer!==id&&!transfer.startsWith(id+':'))continue;
        for(const part of incomplete[transfer]??[])stagedKeys.push(prefix+':'+transfer+':'+part);
        delete incomplete[transfer];
      }
    }
    function retire(event:Operation,accepted:boolean){
      const stagedKeys:string[]=[];
      if(waiting[event.id])stagedKeys.push(prefix+':waiting:'+event.id);
      delete waiting[event.id];
      retireParts(event.id,stagedKeys);
      if(event.op==='file'&&accepted){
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
      return stagedKeys;
    }
    async function receive(item:Item,packet:Packet,format:MailFormat,current:DecodedMail){
      const event=packet.event;
      if(state.seen[event.id])return;
      const retired=obsolete[event.id];
      if(event.op==='file'&&retired?.path===event.path&&(!retired.device||retired.device===event.device))return;
      if(!safePath(event.path)||ignore(event.path)||event.size>limit){excluded++;return;}
      const size=packet.partSize??partSizes[format];
      let bytes:IncomingBody;
      if(packet.count===1)bytes=current.bytes.get(packet)??packetBytes(packet,size);
      else{
        // incoming validates every multipart body on the discovery pass.
        // Decode uncached parts again only when copying into the final file.
        const transfer=transferKey(event.id,format,packet.partSize);
        const stage=prefix+':'+transfer+':';
        await staging.put(stage+packet.part,item);
        const prior=incomplete[transfer];
        const arrived=Array.isArray(prior)?prior:[];
        if(!arrived.includes(packet.part))arrived.push(packet.part);
        incomplete[transfer]=arrived;
        if(arrived.length!==packet.count)return;
        const signature=JSON.stringify(event);
        bytes=new Uint8Array(event.size);
        for(let part=0;part<packet.count;part++){
          const saved=part===packet.part?item:await staging.read(stage+part);
          if(!saved)throw Error('missingStagedPart');
          const parsed=saved===item?current:await stagedMessage(saved,format);
          const block=parsed.packets.find(candidate=>candidate.event.id===event.id&&candidate.part===part&&candidate.partSize===packet.partSize);
          if(!block||block.part!==part||block.count!==packet.count||
            JSON.stringify(block.event)!==signature)throw Error('invalidParts');
          const cached=parsed.bytes.get(block);
          bytes.set(cached instanceof Uint8Array?cached:packetBytes(block,size),part*size);
          if(parsed.packets.length===1)decoded.forget(saved);
        }
      }
      progress('Получение пакета');
      const outcome=await apply(files,state,event,bytes,prepare,restore);
      const waitingKey=prefix+':waiting:'+event.id;
      if(outcome==='deferred'){
        if(!waiting[event.id]){
          await staging.put(waitingKey,item);
          waiting[event.id]={format,path:event.path,size:event.size};
          await save();
        }
        return;
      }
      record(outcome);
      const stagedKeys=retire(event,outcome==='updated'||outcome==='conflict'||state.known[event.path]?.id===event.id);
      // Within a batch the next prepare commits the previous receipt in
      // the same transaction. Flush before cleanup, deferred work or exit.
      state.pendingApply=undefined;
      if(stagedKeys.length||packet.count!==1||event.path==='.tesseraignore')await save();
      if(event.path!=='.tesseraignore')await applyDeferredRemovals(files,state,ignore,record,commit,prepare,restore);
      for(const stagedKey of stagedKeys)await staging.remove(stagedKey);
    }
    const settling=Object.keys(state.settling??{});
    const pendingPaths=[...settling,...Object.values(waiting).map(entry=>entry.path)];
    if(pendingPaths.length)await loadHistory(db,prefix,state,[],pendingPaths.filter(path=>!state.known[path]));
    // Discover incoming rules before materializing any other files from this mailbox snapshot.
    let scanned=state.cursor;
    let cacheStart=scanned;
    let cacheAvailable=true;
    for(;;){
      progress('Проверка входящих писем');
      const page=await fetchWorkspacePage(account,scanned,sessionId);
      if(state.validity!==null&&state.validity!==page.uidValidity){
        scanned=0;cacheStart=0;
        invalid.clear();decoded.clear();unavailable.clear();
        await clearMailCache(db,mailCache);
        await resetGeneration(page.uidValidity);
        continue;
      }
      state.validity=page.uidValidity;
      const next=Number(page.lastFetchedUid);
      if(!Number.isSafeInteger(next)||next<scanned)throw Error('invalidCursor');
      if(next===scanned){
        if(state.rebuilt!==true){state.rebuilt=true;await save(null);}
        break;
      }
      const history=typeof state.rebuilt==='number'&&next>state.rebuilt?[] as HistoryEntry[]:undefined;
      for await(const {item,packet,format,parsed} of incoming(page,next,false,false,history)){
        if(packet.event.path==='.tesseraignore')await receive(item,packet,format,parsed);
      }
      if(history)await indexPage(db,prefix,state,history,page.uidValidity,next,save);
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
    for(const path of settling){
      const current=state.known[path];
      if(!current?.origin||state.settling?.[path]!==current.id||ignore(path))continue;
      const event:Operation={...current.origin,path,id:current.id,hash:current.hash,time:current.modifiedMs,
        op:current.deleted?'remove':'file',size:0};
      record(await apply(files,state,event,new Uint8Array(),prepare,restore,true));
      await commit();
    }
    while(state.cursor<scanned){
      const cursor=state.cursor;
      const cached=await storeValue<Page|undefined>(db,mailCache+cursor,'get');
      const page=cached??await fetchWorkspacePage(account,cursor,sessionId);
      // A changed ignore policy can rewind before the cached range.
      const boundary=cursor<cacheStart?cacheStart:scanned;
      if(page.uidValidity!==state.validity)throw Error('mailboxChanged');
      for await(const {item,packet,format,parsed} of incoming(page,boundary,true,!!cached)){
        if(packet.event.path!=='.tesseraignore')await receive(item,packet,format,parsed);
      }
      const next=Number(page.lastFetchedUid);
      if(!Number.isSafeInteger(next)||next<=state.cursor)throw Error('invalidCursor');
      state.cursor=Math.min(boundary,next);await save();
      if(cached)await storeValue(db,mailCache+cursor,'delete');
    }
    decoded.clear();
    await applyDeferredRemovals(files,state,ignore,record,commit,prepare,restore);
    let appliedFromQueue:boolean;
    do{
      appliedFromQueue=false;
      for(const [id,entry] of Object.entries(waiting)){
        if(ignore(entry.path)||entry.size>limit)continue;
        const saved=await staging.read(prefix+':waiting:'+id);
        if(!saved)throw Error('missingStagedChange');
        const parsed=await stagedMessage(saved,entry.format);
        const packet=parsed.packets.find(candidate=>candidate.event.id===id);
        if(!packet)throw Error('invalidPacket');
        await loadHistory(db,prefix,state,[packet.event]);
        await receive(saved,packet,entry.format,parsed);
        if(!waiting[id])appliedFromQueue=true;
      }
    }while(appliedFromQueue&&Object.keys(waiting).length);
    const pending=new Set(Object.keys(incomplete).map(transfer=>transfer.split(':')[0]).filter(id=>id&&!waiting[id])).size;
    return {sent,...applied,skipped:excluded,pending,invalidMail:invalid.size,
      deferred:Object.values(state.deferredRemovals??{}).filter(event=>!ignore(event.path)).length,
      waiting:Object.keys(state.settling??{}).filter(path=>!ignore(path)).length+Object.values(waiting).filter(entry=>!ignore(entry.path)&&entry.size<=limit).length};
  }finally{
    await closeMailSession(sessionId).catch(()=>undefined);
    // Committed deltas remain recoverable if optional compaction fails.
    try{if(journalReady)await compactJournal(db,prefix).catch(()=>undefined);}finally{
      try{await clearMailCache(db,mailCache);}finally{db.close();}
    }
  }
}
