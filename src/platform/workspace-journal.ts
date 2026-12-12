import type {State} from '../core/folder-sync';
import type {MailFormat} from '../core/mail-packet';

export type MailFailure='invalidMessage'|'invalidPacket';
export type Journal=State & {cursor:number;validity:string|null;policy?:string;headerScan?:boolean;incomplete?:Record<string,number[]>;
  waiting?:Record<string,{format:MailFormat;path:string;size:number}>;
  obsolete?:Record<string,{path:string;device?:string}>;invalidMail?:Record<number,MailFailure>};

const maps=['known','seen','sentParts','outgoing','deferredRemovals','incomplete','waiting','obsolete','invalidMail'] as const;
type MapName=typeof maps[number];
type Row={map:MapName;key:string;value:unknown}|{head:Omit<Journal,MapName>};
type JournalMap=Record<string,unknown>;

const rows=(prefix:string)=>IDBKeyRange.bound([prefix],[prefix,[]]);
const table=(state:Journal,name:MapName)=>state[name] as JournalMap|undefined;

function replay(map:JournalMap,entry:Extract<Row,{map:MapName}>){
  if(entry.value===undefined)delete map[entry.key];
  else Object.defineProperty(map,entry.key,{value:entry.value,writable:true,enumerable:true,configurable:true});
}

// The legacy snapshot is indivisible. Keep only the two local maps and
// replay their deltas in the same transaction, including before first compaction.
export function readLocalJournal(db:IDBDatabase,prefix:string){
  return new Promise<Pick<State,'known'|'outgoing'>>((resolve,reject)=>{
    const tx=db.transaction('sync','readonly');
    const store=tx.objectStore('sync');
    const local:Required<Pick<State,'known'|'outgoing'>>={known:{},outgoing:{}};
    const snapshot=store.get(prefix);
    snapshot.onsuccess=()=>{
      const state=snapshot.result as Journal|undefined;
      if(state){
        local.known=state.known;
        local.outgoing=state.outgoing??{};
      }
    };
    for(const name of ['known','outgoing'] as const){
      const key=[prefix,'map',name];
      const changes=store.getAll(IDBKeyRange.bound(key,[...key,[]]));
      changes.onsuccess=()=>{
        for(const row of changes.result as Row[])if('map' in row&&row.map===name)replay(local[name],row);
      };
    }
    tx.oncomplete=()=>resolve(local);
    tx.onabort=()=>reject(tx.error);
  });
}

function read(tx:IDBTransaction,prefix:string,ready:(state:Journal|undefined)=>void){
  const store=tx.objectStore('sync');
  const snapshot=store.get(prefix);
  const changes=store.getAll(rows(prefix));
  changes.onsuccess=()=>{
    const entries=changes.result as Row[];
    const head=entries.find(row=>'head' in row);
    const state=snapshot.result as Journal|undefined;
    const merged=head&&'head' in head?{known:{},seen:{},...state,...head.head}:state;
    for(const entry of entries){
      if('head' in entry || !merged)continue;
      const map=table(merged,entry.map)??((merged as Record<string,unknown>)[entry.map]={}) as JournalMap;
      replay(map,entry);
    }
    ready(merged);
  };
}

export function readJournal(db:IDBDatabase,prefix:string){
  return new Promise<Journal|undefined>((resolve,reject)=>{
    const tx=db.transaction('sync','readonly');
    let state:Journal|undefined;
    read(tx,prefix,result=>{state=result;});
    tx.oncomplete=()=>resolve(state);
    tx.onabort=()=>reject(tx.error);
  });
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
        if(state)store.put(state,prefix);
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
    return {device,cursor,validity,policy,headerScan};
  }
  let savedHead=hasSnapshot?JSON.stringify(metadata()):undefined;
  async function save(){
    const head=metadata();
    const signature=JSON.stringify(head);
    if(!dirty.size&&signature===savedHead)return;
    await new Promise<void>((resolve,reject)=>{
      const tx=db.transaction('sync','readwrite');
      const store=tx.objectStore('sync');
      tx.oncomplete=()=>resolve();
      tx.onabort=()=>reject(tx.error);
      if(signature!==savedHead)store.put({head},[prefix,'head']);
      for(const [map,keys] of dirty){
        for(const key of keys){
          const entries=table(state,map);
          const value=entries&&Object.hasOwn(entries,key)?entries[key]:undefined;
          store.put({map,key,value},[prefix,'map',map,key]);
        }
      }
    });
    savedHead=signature;
    dirty.clear();
  }
  return {state,save};
}
