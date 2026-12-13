import {checkpoint} from './causal-history';
import {clearFailures,marker,saveHistory,saveSeen,splitSnapshot} from './journal-history';
import type {ApplyIntent,State} from '../core/folder-sync';
import type {MailFormat} from '../core/mail-packet';

export type MailFailure='invalidMessage'|'invalidPacket';
export type Journal=State & {rebuilt?:true|number;pendingApply?:ApplyIntent;cursor:number;validity:string|null;policy?:string;headerScan?:boolean;incomplete?:Record<string,number[]>;
  waiting?:Record<string,{format:MailFormat;path:string;size:number}>;
  obsolete?:Record<string,{path:string;device?:string}>;invalidMail?:Record<number,MailFailure>};

const maps=['settling','known','seen','sentParts','outgoing','deferredRemovals','incomplete','waiting','obsolete','invalidMail'] as const;
type MapName=typeof maps[number];
type Row={map:MapName;key:string;value:unknown}|{head:Omit<Journal,MapName>}|{intent:ApplyIntent|undefined};
type JournalMap=Record<string,unknown>;

const rows=(prefix:string)=>IDBKeyRange.bound([prefix],[prefix,[]]);
const table=(state:Journal,name:MapName)=>state[name] as JournalMap|undefined;

function replay(map:JournalMap,entry:Extract<Row,{map:MapName}>){
  if(entry.value===undefined)delete map[entry.key];
  else Object.defineProperty(map,entry.key,{value:entry.value,writable:true,enumerable:true,configurable:true});
}

function read(tx:IDBTransaction,prefix:string,ready:(state:Journal|undefined)=>void,local=false){
  const store=tx.objectStore('sync');
  const snapshot=store.get(prefix);
  // The only active maps in this lexical interval are known and outgoing.
  const range=local?IDBKeyRange.bound([prefix,'map','known'],[prefix,'map','outgoing',[]]):rows(prefix);
  const changes=store.getAll(range);
  changes.onsuccess=()=>{
    const entries=changes.result as Row[];
    const head=entries.find(row=>'head' in row);
    const state=snapshot.result as Journal|undefined;
    const merged=head&&'head' in head?{known:{},seen:{},...state,...head.head}:state??(local?{known:{},seen:{},device:'',cursor:0,validity:null}:undefined);
    for(const entry of entries){
      if('head' in entry || !merged)continue;
      if('intent' in entry){merged.pendingApply=entry.intent;continue;}
      const map=table(merged,entry.map)??((merged as Record<string,unknown>)[entry.map]={}) as JournalMap;
      replay(map,entry);
    }
    ready(merged);
  };
}

// A missing marker can mean a legacy snapshot, only committed deltas,
// or an entirely new workspace. Recheck under the writer lock on upgrade.
function openJournal(db:IDBDatabase,prefix:string,upgrade:boolean,local:boolean):Promise<Journal|undefined>{
  return new Promise((resolve,reject)=>{
    const tx=db.transaction('sync',upgrade?'readwrite':'readonly');
    const store=tx.objectStore('sync');
    const ready=store.getKey(marker(prefix));
    let state:Journal|undefined;
    ready.onsuccess=()=>{
      if(!upgrade&&ready.result===undefined)return;
      read(tx,prefix,result=>{
        state=result;
        if(ready.result!==undefined)return;
        if(!result){store.put(true,marker(prefix));return;}
        splitSnapshot(store,prefix,result,()=>{
          store.put(result,prefix);
          store.delete(rows(prefix));
          store.put(true,marker(prefix));
        });
      },local&&!upgrade);
    };
    tx.oncomplete=()=>resolve(!upgrade&&ready.result===undefined?openJournal(db,prefix,true,local):state);
    tx.onabort=()=>reject(tx.error??Error('journalAborted'));
  });
}

export function readJournal(db:IDBDatabase,prefix:string){
  return openJournal(db,prefix,false,false);
}

export async function readLocalJournal(db:IDBDatabase,prefix:string):Promise<Pick<State,'known'|'outgoing'>>{
  const state=await openJournal(db,prefix,false,true);
  return {known:state?.known??{},outgoing:state?.outgoing};
}

// Recovery reads committed deltas directly. Compact periodically to bound the
// number of rows and tombstones loaded alongside the base snapshot.
const compactionThreshold=1024;
export function compactJournal(db:IDBDatabase,prefix:string){
  return new Promise<void>((resolve,reject)=>{
    const tx=db.transaction('sync','readwrite');
    const store=tx.objectStore('sync');
    const snapshot=store.getKey(prefix);
    const changes=store.count(rows(prefix));
    changes.onsuccess=()=>{
      if(!changes.result||(snapshot.result!==undefined&&changes.result<compactionThreshold))return;
      read(tx,prefix,state=>{
        if(state){
          // Keep the durability boundary of every original receipt. Merge
          // only committed seen deltas, once per compaction, into history.
          saveSeen(store,prefix,Object.keys(state.seen));
          state.seen={};
          store.put(state,prefix);
        }
        store.delete(rows(prefix));
      });
    };
    tx.oncomplete=()=>resolve();
    tx.onabort=()=>reject(tx.error);
  });
}

export function trackJournal(db:IDBDatabase,prefix:string,initial:Journal,hasSnapshot:boolean){
  const dirty=new Map<MapName,Set<string>>();
  const mark=(name:MapName,key:string)=>{
    const keys=dirty.get(name)??new Set<string>();
    keys.add(key);
    dirty.set(name,keys);
  };
  function wrap(name:MapName,map:JournalMap){
    return new Proxy(map,{
      set(target,key,value){
        if(typeof key==='string')mark(name,key);
        return Reflect.set(target,key,value);
      },
      deleteProperty(target,key){
        if(typeof key==='string'&&Object.hasOwn(target,key))mark(name,key);
        return Reflect.deleteProperty(target,key);
      }
    });
  }
  const knownEntries=initial.known;
  for(const name of maps){
    const map=table(initial,name);
    if(map)Reflect.set(initial,name,wrap(name,map));
  }
  const state=new Proxy(initial,{
    set(target,key,value){
      const name=maps.find(name=>name===key);
      if(!name)return Reflect.set(target,key,value);
      for(const field of Object.keys(table(target,name)??{}))mark(name,field);
      for(const field of Object.keys(value??{}))mark(name,field);
      return Reflect.set(target,key,value&&wrap(name,value));
    },
    deleteProperty(target,key){
      const name=maps.find(name=>name===key);
      if(name)for(const field of Object.keys(table(target,name)??{}))mark(name,field);
      return Reflect.deleteProperty(target,key);
    }
  });
  function metadata(){
    const {device,cursor,validity,policy,headerScan}=state;
    return {device,cursor,validity,policy,headerScan,rebuilt:state.rebuilt};
  }
  let resetFailures=false;
  function resetInvalidMail(){
    resetFailures=true;
    dirty.delete('invalidMail');
    Reflect.deleteProperty(initial,'invalidMail');
  }
  let savedIntent=state.pendingApply;
  let savedHead=hasSnapshot?JSON.stringify(metadata()):undefined;
  async function save(parents?:Set<string>|null){
    const head=metadata();
    const signature=JSON.stringify(head);
    const intent=state.pendingApply;
    if(!resetFailures&&!dirty.size&&signature===savedHead&&intent===savedIntent)return;
    await new Promise<void>((resolve,reject)=>{
      const tx=db.transaction('sync','readwrite');
      const store=tx.objectStore('sync');
      tx.oncomplete=()=>resolve();
      tx.onabort=()=>reject(tx.error);
      // A synchronous request error must not commit a partial receipt.
      try{enqueue(store);}catch(error){tx.abort();reject(error);}
    });
    function enqueue(store:IDBObjectStore){
      if(parents!==undefined)checkpoint(store,prefix,parents);
      // Overwrite a single delta without rewriting the full ignore policy.
      // An explicit empty delta also clears intents in compacted snapshots.
      if(intent!==savedIntent)store.put({intent},[prefix,'intent']);
      if(signature!==savedHead)store.put({head},[prefix,'head']);
      if(resetFailures)clearFailures(store,prefix);
      for(const [map,keys] of dirty){
        for(const key of keys){
          const entries=table(state,map);
          const value=entries&&Object.hasOwn(entries,key)?entries[key]:undefined;
          if(map==='obsolete'||map==='invalidMail'){
            saveHistory(store,prefix,map,key,value);
            continue;
          }
          if(map==='known'){
            const deleted=state.known[key]?.deleted;
            saveHistory(store,prefix,map,key,deleted?value:undefined);
            if(deleted){
              store.put({map,key,value:undefined},[prefix,'map',map,key]);
              continue;
            }
          }
          store.put({map,key,value},[prefix,'map',map,key]);
        }
      }
    }
    if(parents){
      // Release tombstones hydrated for this page without emitting deletes.
      for(const path of dirty.get('known')??[]){
        if(knownEntries[path]?.deleted)delete knownEntries[path];
      }
    }
    savedIntent=intent;
    savedHead=signature;
    resetFailures=false;
    dirty.clear();
  }
  return {state,save,resetInvalidMail};
}
