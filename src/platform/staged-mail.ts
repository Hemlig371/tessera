import {digest} from '../core/folder-sync';
import type {Item} from './workspace-mail';

const encoder=new TextEncoder();

export function stagedMail(db:IDBDatabase,prefix:string){
  const namespace=prefix+':staged-mail';
  const slotKey=(slot:string)=>[namespace,'slot',slot];
  const bodyKey=(id:string)=>[namespace,'body',id];
  const countKey=(id:string)=>[namespace,'count',id];
  const slots=IDBKeyRange.bound([namespace,'slot'],[namespace,'slot',[]]);
  const ids=new WeakMap<Item,Promise<string>>();
  let last:{id:string;item:Item}|undefined;

  function transact<T>(mode:IDBTransactionMode,run:(store:IDBObjectStore,done:(value:T)=>void,tx:IDBTransaction)=>void){
    return new Promise<T>((resolve,reject)=>{
      const tx=db.transaction('sync',mode);
      let value:T;
      tx.oncomplete=()=>resolve(value);
      tx.onabort=()=>reject(tx.error??Error('stagingFailed'));
      run(tx.objectStore('sync'),result=>{value=result;},tx);
    });
  }

  function release(store:IDBObjectStore,id:string){
    if(last?.id===id)last=undefined;
    const count=store.get(countKey(id));
    count.onsuccess=()=>{
      if(count.result>1)store.put(count.result-1,countKey(id));
      else{
        store.delete(countKey(id));
        store.delete(bodyKey(id));
      }
    };
  }

  async function put(slot:string,item:Item){
    let identity=ids.get(item);
    if(!identity){
      identity=digest(encoder.encode(item.payload)).then(hash=>item.source+':'+hash);
      ids.set(item,identity);
    }
    const id=await identity;
    await transact<void>('readwrite',store=>{
      const previous=store.get(slotKey(slot));
      previous.onsuccess=()=>{
        if(previous.result===id)return;
        if(typeof previous.result==='string')release(store,previous.result);
        const count=store.get(countKey(id));
        count.onsuccess=()=>{
          if(count.result===undefined)store.put(item,bodyKey(id));
          store.put((count.result??0)+1,countKey(id));
          store.put(id,slotKey(slot));
          store.delete(slot);
        };
      };
    });
  }

  function read(slot:string){
    return transact<Item|undefined>('readonly',(store,done)=>{
      const link=store.get(slotKey(slot));
      link.onsuccess=()=>{
        const id=link.result as string|undefined;
        if(id&&last?.id===id){done(last.item);return;}
        const request=store.get(id?bodyKey(id):slot);
        request.onsuccess=()=>{
          const item=request.result as Item|undefined;
          last=id&&item?{id,item}:undefined;
          done(item);
        };
      };
    });
  }

  function remove(slot:string){
    return transact<void>('readwrite',store=>{
      const link=store.get(slotKey(slot));
      link.onsuccess=()=>{
        if(typeof link.result==='string')release(store,link.result);
        store.delete(slotKey(slot));
        store.delete(slot);
      };
    });
  }

  function linkedSlots(){
    return transact<string[]>('readonly',(store,done)=>{
      const request=store.getAllKeys(slots);
      request.onsuccess=()=>done((request.result as [string,string,string][]).map(key=>key[2]));
    });
  }

  async function prune(active:ReadonlySet<string>){
    for(const slot of await linkedSlots())if(!active.has(slot))await remove(slot);
  }

  // Materialize the legacy per-part keys only when the user explicitly
  // prepares a downgrade. Each slot can be resumed after interruption.
  async function restoreLegacy(){
    for(const slot of await linkedSlots()){
      await transact<void>('readwrite',(store,_done,tx)=>{
        const link=store.get(slotKey(slot));
        link.onsuccess=()=>{
          const id=link.result as string|undefined;
          if(!id)return;
          const body=store.get(bodyKey(id));
          body.onsuccess=()=>{
            if(!body.result){tx.abort();return;}
            store.put(body.result,slot);
            store.delete(slotKey(slot));
            release(store,id);
          };
        };
      });
    }
  }

  return {put,read,remove,prune,restoreLegacy};
}
