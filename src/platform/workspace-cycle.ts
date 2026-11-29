import {apply,b64,collect,digest,partSize,safePath,un64,type Packet,type State} from '../core/folder-sync';
import {parseSyncInvitation} from '../core/sync-pairing';
import {importWorkspaceKey} from '../core/mail-packet';
import {mailAccount} from '../core/mail-account';
import {files} from './folder-files';
import {decryptMailItem,fetchWorkspacePage,sendWorkspacePacket} from './workspace-mail';

const encoder=new TextEncoder();
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const maxSize=64*1024*1024;
type Journal=State & {cursor:number;validity:string|null};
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
function validate(p:Packet){
  const e=p.event;
  if(!e||!uuid.test(e.id)||!uuid.test(e.device)||!safePath(e.path)||!['file','dir','remove'].includes(e.op)||
    (e.base!==null&&!uuid.test(e.base))||!Number.isSafeInteger(e.time)||!Number.isSafeInteger(e.size)||e.size<0||e.size>maxSize||
    (e.op==='file'?!/^[0-9a-f]{64}$/.test(e.hash):e.size!==0)||p.count!==Math.max(1,Math.ceil(e.size/partSize))||
    !Number.isInteger(p.part)||p.part<0||p.part>=p.count||typeof p.body!=='string'||
    un64(p.body).length!==Math.min(partSize,e.size-p.part*partSize))throw Error('invalidPacket');
}
export async function synchronize(folder:string,address:string,password:string,invitation:string,limit:number,full:boolean,
  progress:(s:string)=>void){
  const raw=parseSyncInvitation(invitation), key=await importWorkspaceKey(raw), account=mailAccount(address,password);
  const prefix=await digest(encoder.encode(JSON.stringify([folder,address,await digest(raw)])));
  const db=await openStore();
  try {
    const state=await storeValue<Journal|undefined>(db,prefix,'get')??{device:crypto.randomUUID(),known:{},seen:{},cursor:0,validity:null};
    const save=()=>storeValue<void>(db,prefix,'put',state);
    await save();
    let sent=0,received=0;
    const {ignore,skipped}=await collect(files,state,limit,full,async(event,bytes)=>{
      const count=Math.max(1,Math.ceil(bytes.length/partSize));
      for(let part=0;part<count;part++){
        progress('Отправка · '+event.path+' · '+(part+1)+'/'+count);
        const body=b64(bytes.subarray(part*partSize,(part+1)*partSize));
        await sendWorkspacePacket(account,key,encoder.encode(JSON.stringify({event,part,count,body} satisfies Packet)));
      }
      sent++;
    },save);
    let excluded=skipped;
    for(;;){
      progress('Проверка входящих писем');
      const page=await fetchWorkspacePage(account,state.cursor);
      if(state.validity!==null && state.validity!==page.uidValidity){state.cursor=0;state.validity=page.uidValidity;await save();continue;}
      state.validity=page.uidValidity;
      for(const item of page.messages){
        const p:Packet=JSON.parse(new TextDecoder().decode(await decryptMailItem(item,key)));
        validate(p);
        const e=p.event;
        if(state.seen[e.id])continue;
        if(ignore(e.path)||e.size>limit){excluded++;continue;}
        const stage=prefix+':'+e.id+':';
        await storeValue(db,stage+p.part,'put',p);
        const parts:Packet[]=[];
        for(let n=0;n<p.count;n++){
          const block=await storeValue<Packet|undefined>(db,stage+n,'get');
          if(!block)break;
          if(JSON.stringify(block.event)!==JSON.stringify(e))throw Error('invalidParts');
          parts.push(block);
        }
        if(parts.length!==p.count)continue;
        const bytes=new Uint8Array(e.size);
        for(const block of parts)bytes.set(un64(block.body),block.part*partSize);
        progress('Получение · '+e.path);
        await apply(files,state,e,bytes);await save();
        for(let n=0;n<p.count;n++)await storeValue(db,stage+n,'delete');
        received++;
      }
      const next=Number(page.lastFetchedUid);
      if(!Number.isSafeInteger(next)||next<state.cursor)throw Error('invalidCursor');
      if(next===state.cursor)break;
      state.cursor=next;await save();
    }
    return {sent,received,skipped:excluded};
  }finally{db.close();}
}
