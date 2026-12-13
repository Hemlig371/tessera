import type {Operation} from '../core/folder-sync';
import type {Journal} from './workspace-journal';

// Separate namespace: compacting [prefix, ...] must never remove history.
const space=(prefix:string)=>prefix+':history';
export const marker=(prefix:string)=>[space(prefix),'v1'];
const bucket=(id:string)=>id.slice(-3);
type Section='seen'|'known'|'obsolete'|'invalidMail';
const key=(prefix:string,section:Section,id:string)=>[space(prefix),section,id];

// Keep a single transaction alive without queuing a whole migration or
// retaining thousands of simultaneous request results.
export function batches(requests:Generator<IDBRequest>,done:()=>void=()=>{}){
  function next(){
    for(let i=1;i<=128;i++){
      const request=requests.next();
      if(request.done){done();return;}
      if(i===128)request.value.addEventListener('success',next);
    }
  }
  next();
}

export function splitSnapshot(store:IDBObjectStore,prefix:string,state:Journal,done:()=>void){
  batches(migrate(),done);
  function* migrate():Generator<IDBRequest>{
    // Group references, not copies of the old map. The original snapshot,
    // deltas, new records and marker change in one atomic commit.
    const groups=new Map<string,string[]>();
    for(const id in state.seen){
      if(!Object.hasOwn(state.seen,id)||!state.seen[id])continue;
      const suffix=bucket(id);
      const ids=groups.get(suffix);
      if(ids)ids.push(id);
      else groups.set(suffix,[id]);
    }
    state.seen={};
    for(const [suffix,ids] of groups){
      yield store.put(ids,key(prefix,'seen',suffix));
      groups.delete(suffix);
    }
    for(const path in state.known){
      if(!state.known[path]?.deleted)continue;
      yield store.put(state.known[path],key(prefix,'known',path));
      delete state.known[path];
    }
    for(const section of ['obsolete','invalidMail'] as const){
      const map=state[section];
      if(!map)continue;
      for(const id in map)yield store.put(Reflect.get(map,id),key(prefix,section,id));
      delete state[section];
    }
  }
}

function hasRecords(store:IDBObjectStore,prefix:string,section:Section,ready:(exists:boolean)=>void){
  const base=[space(prefix),section];
  const request=store.getKey(IDBKeyRange.bound(base,[...base,[]]));
  request.onsuccess=()=>ready(request.result!==undefined);
}

export function saveSeen(store:IDBObjectStore,prefix:string,changed:string[]){
  const groups=new Map<string,Set<string>>();
  for(const id of changed){
    const suffix=bucket(id);
    const ids=groups.get(suffix)??new Set<string>();
    ids.add(id);
    groups.set(suffix,ids);
  }
  if(!groups.size)return;
  hasRecords(store,prefix,'seen',exists=>batches(merge(exists)));
  function* merge(exists:boolean):Generator<IDBRequest>{
    for(const [suffix,ids] of groups){
      const address=key(prefix,'seen',suffix);
      if(!exists){
        yield store.put([...ids],address);
        continue;
      }
      const request=store.get(address);
      request.onsuccess=()=>{
        const saved:string[]=request.result??[];
        for(const id of saved)ids.delete(id);
        if(ids.size)store.put(saved.concat([...ids]),address);
      };
      yield request;
    }
  }
}

export function saveHistory(store:IDBObjectStore,prefix:string,section:Exclude<Section,'seen'>,id:string,value:unknown){
  const address=key(prefix,section,id);
  if(value===undefined)store.delete(address);
  else store.put(value,address);
}

export function clearFailures(store:IDBObjectStore,prefix:string){
  const start=[space(prefix),'invalidMail'];
  store.delete(IDBKeyRange.bound(start,[...start,[]]));
}

// Hydration bypasses the Proxy's mutation tracker. Only exact matches for
// requested IDs enter the in-memory state, never entire buckets.
export async function loadHistory(db:IDBDatabase,prefix:string,state:Journal,
  events:readonly Operation[],paths:readonly string[]=[],metadataOnly=false){
  const missing=new Set(paths);
  const groups=new Map<string,Set<string>>();
  const obsolete=new Set<string>();
  function need(id:string){
    if(state.seen[id])return;
    const suffix=bucket(id);
    const ids=groups.get(suffix)??new Set<string>();
    ids.add(id);
    groups.set(suffix,ids);
  }
  for(const event of events){
    need(event.id);
    if(event.base)need(event.base);
    for(const id of event.supersedes??[])need(id);
    if(!state.known[event.path])missing.add(event.path);
    if(!metadataOnly&&event.op==='file'&&!state.obsolete?.[event.id]&&!state.seen[event.id])obsolete.add(event.id);
  }
  if(!missing.size&&!groups.size&&!obsolete.size)return;
  await new Promise<void>((resolve,reject)=>{
    const tx=db.transaction('sync','readonly');
    const store=tx.objectStore('sync');
    tx.oncomplete=()=>resolve();
    tx.onabort=()=>reject(tx.error);
    function hydrate(map:object,id:string,value:unknown){
      Object.defineProperty(map,id,{value,writable:true,configurable:true,enumerable:true});
    }
    // On a fresh workspace, one range probe replaces thousands of misses.
    function lookup(section:Section,count:number,requests:Generator<IDBRequest>){
      if(count<16)batches(requests);
      else hasRecords(store,prefix,section,exists=>{if(exists)batches(requests);});
    }
    lookup('seen',groups.size,seenRows());
    lookup('known',missing.size,records('known',missing));
    lookup('obsolete',obsolete.size,records('obsolete',obsolete));
    function* seenRows():Generator<IDBRequest>{
      for(const [suffix,ids] of groups){
        const request=store.get(key(prefix,'seen',suffix));
        request.onsuccess=()=>{
          for(const id of request.result??[])if(ids.has(id))hydrate(state.seen,id,true);
        };
        yield request;
      }
    }
    function* records(section:'known'|'obsolete',ids:Set<string>):Generator<IDBRequest>{
      for(const id of ids){
        const request=store.get(key(prefix,section,id));
        request.onsuccess=()=>{
          if(request.result!==undefined)hydrate(state[section]!,id,request.result);
        };
        yield request;
      }
    }
  });
}
