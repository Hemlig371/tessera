import {safePath,type Operation,type Packet} from '../core/folder-sync';
import {known,type Known} from '../core/revision-tips';
import {batches,loadHistory} from './journal-history';
import type {Journal} from './workspace-journal';
import type {Page,Item} from './workspace-mail';

export type HistoryEntry={event:Operation;uid:number;part:number};

// Old receipts say "seen", not whether the parent was already encountered
// during this scan. Temporary parent keys make late and duplicate packets
// harmless across page boundaries. They never hold bodies.
const index=(prefix:string)=>prefix+':rebuild:';
export function checkpoint(store:IDBObjectStore,prefix:string,parents:Set<string>|null){
  const start=index(prefix);
  if(!parents)store.delete(IDBKeyRange.bound(start,start+'\uffff'));
  else batches((function*(){
    for(const id of parents)yield store.put(1,start+id);
  })());
}

async function consumed(db:IDBDatabase,prefix:string,ids:Set<string>){
  const result=new Set<string>();
  if(ids.size)await new Promise<void>((resolve,reject)=>{
    const tx=db.transaction('sync','readonly');
    const store=tx.objectStore('sync');
    tx.oncomplete=()=>resolve();
    tx.onabort=()=>reject(tx.error);
    batches((function*(){
      for(const id of ids){
        const request=store.getKey(index(prefix)+id);
        request.onsuccess=()=>{if(request.result!==undefined)result.add(id);};
        yield request;
      }
    })());
  });
  return result;
}

export async function rebuild(db:IDBDatabase,prefix:string,state:Journal,
  fetch:(after:number)=>Promise<Page>,read:(item:Item)=>Promise<Packet[]>,
  save:(parents?:Set<string>|null)=>Promise<void>){
  // A generation reset uses the normal discovery pass, whose end UID
  // is unknown until it reaches the last page.
  if(state.rebuilt===true||(!state.cursor&&typeof state.rebuilt==='number'))return;
  let cursor=state.rebuilt??0;
  while(cursor<state.cursor){
    const page=await fetch(cursor);
    if(page.uidValidity!==state.validity)return page.uidValidity;
    const end=Math.min(Number(page.lastFetchedUid),state.cursor);
    if(!Number.isSafeInteger(end)||end<cursor)throw Error('invalidCursor');
    if(end===cursor)break;
    const entries:HistoryEntry[]=[];
    for(const item of page.messages){
      if(item.uid>end)continue;
      for(const {event,part} of await read(item)){
        if(safePath(event.path))entries.push({event,uid:item.uid,part});
      }
    }
    await indexPage(db,prefix,state,entries,page.uidValidity,end,save);
    cursor=end;
  }
  state.rebuilt=true;
  await save(null);
}

export async function indexPage(db:IDBDatabase,prefix:string,state:Journal,
  entries:HistoryEntry[],validity:string,end:number,save:(parents:Set<string>)=>Promise<void>){
  // Page-local receipt lookups must not retain the entire UUID history.
  const scratch:Journal={...state,seen:Object.create(state.seen),known:Object.create(state.known),obsolete:{}};
  await loadHistory(db,prefix,scratch,entries.map(row=>row.event),[],true);
  const parents=new Set<string>();
  const candidates=new Set<string>();
  for(const {event:e} of entries){
    if(!scratch.seen[e.id])continue;
    if(e.base)parents.add(e.base);
    for(const id of e.supersedes??[])parents.add(id);
    if(e.id!==scratch.known[e.path]?.id)candidates.add(e.id);
  }
  for(const id of parents)candidates.delete(id);
  const removed=await consumed(db,prefix,candidates);
  const changed=new Map<string,Known>();
  for(const {event:e,uid,part} of entries){
    if(!scratch.seen[e.id])continue;
    const prev=changed.get(e.path)??scratch.known[e.path];
    if(!prev||prev.dir)continue;
    const others=(prev.others??[]).filter(t=>t.id!==e.base&&!e.supersedes?.includes(t.id));
    const next={...prev};
    if(prev.id===e.base||e.supersedes?.includes(prev.id))next.retired=true;
    if(e.base&&!scratch.seen[e.base]&&e.base!==prev.id&&!prev.missing?.includes(e.base))
      next.missing=[...prev.missing??[],e.base];
    if(e.id!==prev.id&&!parents.has(e.id)&&!removed.has(e.id)&&(e.op==='file'||e.op==='remove')){
      let t=others.find(t=>t.id===e.id);
      if(!t){t=known(e);others.push(t);}
      if(!t.deleted){
        if(t.mail?.validity!==validity)t.mail={validity,uids:[]};
        t.mail.uids[part]=uid;
      }
    }
    if(others.length)next.others=others;
    else delete next.others;
    changed.set(e.path,next);
  }
  for(const [path,value] of changed){
    const old=scratch.known[path]!;
    if(value.others||old.others||value.retired!==old.retired||value.missing!==old.missing)state.known[path]=value;
  }
  state.rebuilt=end;
  await save(parents);
}
