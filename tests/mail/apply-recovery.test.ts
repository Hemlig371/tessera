import {expect,it} from 'vitest';
import {apply,applyDeferredRemovals,collect,conflictPath,digest,reconcile,
  type ApplyIntent,type Files,type Operation,type State} from '../../src/core/folder-sync';

const bytes=new TextEncoder().encode('original');
const path='entry';
async function fixture(dir=false){
  const hash=await digest(bytes);
  const old={id:'old',dir,hash:dir?'':hash,modifiedMs:1,deleted:false};
  const state:State={known:{[path]:old},device:'local',seen:{old:true}};
  const event:Operation={id:'next',device:'remote',base:'old',path,time:2,op:'file',size:bytes.length,hash};
  const disk=new Map<string,'dir'|Uint8Array<ArrayBuffer>>([[path,dir?'dir':bytes]]);
  const files:Files={
    kind:async p=>!disk.has(p)?null:disk.get(p)==='dir'?'dir':'file',
    list:async()=>[],
    read:async p=>{
      const value=disk.get(p);
      if(!value||value==='dir')throw Error('missing');
      return value;
    },
    write:async(p,data)=>{disk.set(p,data);},
    mkdir:async p=>{disk.set(p,'dir');},
    remove:async p=>{disk.delete(p);},
    rmdir:async p=>{disk.delete(p);}
  };
  return {state,files,event,disk};
}

it.each([true,false])('does not publish the gap during type replacement (directory first %s)',async dir=>{
  const {state,files,event,disk}=await fixture(dir);
  if(!dir)Object.assign(event,{op:'dir',hash:'',size:0});
  let intent:ApplyIntent;
  const fail=async()=>{throw Error('interrupted');};
  await expect(apply({...files,mkdir:fail,write:fail},state,event,bytes,async i=>{intent=i;})).rejects.toThrow('interrupted');
  expect(disk.size).toBe(0);
  expect(await reconcile(files,state,intent!)).toBe(false);
  const restarted=structuredClone(state);
  await collect(files,restarted,100,false,fail,async()=>{});
  await apply(files,restarted,event,bytes);
  expect(restarted.known[path]).toMatchObject({id:event.id,dir:!dir,origin:{base:'old'}});
  expect(disk.get(path)).toEqual(dir?bytes:'dir');
});

it('records the displaced revision before replacing the main file',async()=>{
  const {state,files,event}=await fixture();
  const data=new TextEncoder().encode('incoming');
  Object.assign(event,{base:null,hash:await digest(data),size:data.length});
  const persisted=structuredClone(state);
  const intents:ApplyIntent[]=[];
  await expect(apply({...files,write:async(p,b,h)=>{
    await files.write(p,b,h);
    throw Error('after copy');
  }},state,event,data,async i=>{intents.push(i);})).rejects.toThrow('after copy');
  expect(intents).toHaveLength(1);
  expect(await reconcile(files,persisted,intents[0]!)).toBe(false);
  expect(intents[0]?.copy?.id).toBe('old');
  expect(persisted.seen.next).toBeUndefined();
  await apply(files,persisted,event,data);
  expect(persisted.known[path]?.id).toBe('next');
  expect(await files.read(conflictPath(path,'old'))).toEqual(bytes);
});

it('requires a committed intent before deferred removal and recovers its original UUID',async()=>{
  const {state,files,event,disk}=await fixture(true);
  state.deferredRemovals={next:{...event,op:'rmdir',size:0,hash:''}};
  const fail=async()=>{throw Error('aborted');};
  const run=(prepare:(i:ApplyIntent)=>Promise<void>)=>applyDeferredRemovals(files,state,()=>false,()=>{},fail,prepare);
  await expect(run(fail)).rejects.toThrow('aborted');
  expect(disk.get(path)).toBe('dir');
  const persisted=structuredClone(state);
  let intent:ApplyIntent;
  await expect(run(async i=>{intent=i;})).rejects.toThrow('aborted');
  expect(await reconcile(files,persisted,intent!)).toBe(true);
  expect(persisted.known[path]).toMatchObject({id:'next',deleted:true,origin:{base:'old'}});
  expect(persisted.seen.next).toBe(true);
  expect(persisted.deferredRemovals).toEqual({});
});

it('reconciles an incoming conflict copy without replacing the winning revision',async()=>{
  const {state,files,event}=await fixture();
  const data=new TextEncoder().encode('older');
  Object.assign(event,{base:null,hash:await digest(data),size:data.length,time:0});
  const persisted=structuredClone(state);
  let intent:ApplyIntent;
  await apply(files,state,event,data,async i=>{intent=i;});
  expect(await reconcile(files,persisted,intent!)).toBe(true);
  expect(persisted).toEqual(state);
  expect(persisted.known[path]?.id).toBe('old');
  expect(await files.read(conflictPath(path,'next'))).toEqual(data);
  expect(Object.keys(persisted.known)).toEqual([path]);
});

it.each([0,2,3])('orders concurrent remove and edit in either delivery order at time %i',async time=>{
  const data=new TextEncoder().encode('edit');
  for(const reversed of [false,true]){
    const {state,files,event,disk}=await fixture();
    const edit={...event,id:'a',size:data.length,hash:await digest(data)};
    const remove:Operation={...event,id:'b',op:'remove',time,size:0,hash:''};
    const events=reversed?[remove,edit]:[edit,remove];
    for(const e of [...events,...events])await apply(files,state,e,data);
    expect(state.known[path]?.id).toBe(time<2?'a':'b');
    expect(disk.get(path)).toEqual(time<2?data:undefined);
    expect(disk.get(conflictPath(path,'a'))).toEqual(time<2?undefined:data);
    expect(disk.size).toBe(1);
  }
});

it('extends a colliding UUID prefix and limits the UTF-8 component',async()=>{
  const {state,files,event,disk}=await fixture();
  const id='a84f29c1-07bd-4aba-b123-123456789abc';
  expect(conflictPath('folder/document.pdf',id)).toBe('.tessera-trash/document (conflict a84f29c107bd).pdf');
  const long=conflictPath('文'.repeat(85)+'.pdf',id);
  expect(new TextEncoder().encode(long.split('/')[1]).length).toBeLessThanOrEqual(255);
  const data=new TextEncoder().encode('older');
  Object.assign(event,{id,base:null,hash:await digest(data),size:data.length,time:0});
  disk.set(conflictPath(path,id),bytes);
  await apply(files,state,event,data);
  expect(disk.get(conflictPath(path,id,16))).toEqual(data);
  expect(disk.get(conflictPath(path,id))).toEqual(bytes);
});

it('leaves the working revision intact on failed trash write',async()=>{
  const {state,files,event,disk}=await fixture();
  const data=new TextEncoder().encode('incoming');
  Object.assign(event,{base:null,hash:await digest(data),size:data.length});
  await expect(apply({...files,write:async()=>{throw Error('ENOSPC');}},state,event,data)).rejects.toThrow('ENOSPC');
  expect(disk.get(path)).toEqual(bytes);
  expect(state.seen.next).toBeUndefined();
});

it('restores a pending deletion before consulting the journal',async()=>{
  const {state,event,files,disk}=await fixture();
  disk.delete(path);
  const remove:Operation={...event,op:'remove',hash:'',size:0};
  files.recoverParent=async p=>{disk.set(p,bytes);};
  expect(await reconcile(files,state,{event:remove})).toBe(false);
  expect(state.seen.next).toBeUndefined();
});

it('recognizes a legacy 1.3.0 intent without moving the old copy',async()=>{
  const {state,event,files,disk}=await fixture();
  const copy={id:'legacy',hash:event.hash,modifiedMs:0};
  const legacy='entry (conflict legacy)';
  disk.set(legacy,bytes);
  expect(await reconcile(files,state,{event,copy,copyOnly:true})).toBe(true);
  expect(state.known[legacy]?.id).toBe(copy.id);
  expect(disk.get(legacy)).toEqual(bytes);
});

it('selects the same winner for three sibling revisions in every order',async()=>{
  for(const order of ['abc','acb','bac','bca','cab','cba']){
    const {state,event,files,disk}=await fixture();
    for(const id of order){
      const data=new TextEncoder().encode(id);
      await apply(files,state,{...event,id,device:id,hash:await digest(data),size:data.length},data);
    }
    expect(state.known[path]?.id).toBe('c');
    expect(disk.size).toBe(3);
  }
});

function* permutations(ids:string):Generator<string>{
  if(!ids){yield '';return;}
  for(const id of ids)for(const rest of permutations(ids.replace(id,'')))yield id+rest;
}

it('converges through gaps, non-monotonic timestamps, deletion and repeated crash recovery',async()=>{
  for(const order of permutations('abcde')){
    const {files,event,disk,state}=await fixture();
    const operations:Record<string,[string,number]>={a:['old',10],b:['a',5],c:['old',8],d:['b',4],e:['d',7]};
    for(const id of order){
      const [base,time]=operations[id]!;
      const body=new TextEncoder().encode(id==='e'?'':id);
      const change:Operation={...event,id,device:id,time,base,op:id==='e'?'remove':'file',
        hash:body.length?await digest(body):'',size:body.length};
      const snapshot=structuredClone(state);
      let intent:ApplyIntent|undefined;
      await apply(files,state,change,body,async i=>{intent=structuredClone(i);});
      if(intent){
        for(let retry=0;retry<2;retry++){
          const restored=structuredClone(snapshot);
          expect(await reconcile(files,restored,intent),order).toBe(true);
          expect(restored.known[path],order).toEqual(state.known[path]);
        }
      }
      await apply(files,state,change,body);
      await applyDeferredRemovals(files,state,()=>false,()=>{},async()=>{});
    }
    expect(state.known[path]?.id,order).toBe('c');
    expect(state.known[path]?.missing,order).toBeUndefined();
    expect(state.known[path]?.others?.map(t=>t.id),order).toEqual(['e']);
    expect(disk.get(path),order).toEqual(new TextEncoder().encode('c'));
  }
});

it('does not replace a working file when the promoted version is unavailable',async()=>{
  const {files,event,disk,state}=await fixture();
  const data=new TextEncoder().encode('alternative');
  const sibling={...event,base:null,time:0,size:data.length,hash:await digest(data)};
  await apply(files,state,sibling,data);
  disk.delete(conflictPath(path,sibling.id));
  const child={...event,id:'backwards',time:-1};
  expect(await apply(files,state,child,bytes)).toBe('deferred');
  expect(disk.get(path)).toEqual(bytes);
  expect(state.seen[child.id]).toBeUndefined();
  await apply(files,state,child,bytes,undefined,async()=>data);
  expect(disk.get(path)).toEqual(data);
});

it('preserves a concurrent file when the other device created a directory',async()=>{
  const {state,event,files,disk}=await fixture();
  const dir:Operation={...event,op:'dir',base:null,hash:'',size:0};
  await apply(files,state,dir,new Uint8Array());
  expect(disk.get(path)).toBe('dir');
  expect(disk.get(conflictPath(path,'old'))).toEqual(bytes);
  expect(state.known[path]?.dir).toBe(true);
});

it('does not replace a nonempty directory even with a newer descendant',async()=>{
  const {state,event,files,disk}=await fixture(true);
  files.list=async()=>[{path:path+'/child',dir:false,size:1,time:1}];
  expect(await apply(files,state,event,bytes)).toBe('deferred');
  expect(disk.get(path)).toBe('dir');
  expect(state.seen[event.id]).toBeUndefined();
});

it('uses supersedes to remove an abandoned tip even after clocks move backwards',async()=>{
  const {state,event,files,disk}=await fixture();
  const pending={...event,id:'abandoned',time:99};
  await apply(files,state,pending,bytes);
  const data=new TextEncoder().encode('finished');
  await apply(files,state,{...event,supersedes:[pending.id],time:0,size:data.length,hash:await digest(data)},data);
  expect(state.known[path]?.id).toBe(event.id);
  expect(disk.size).toBe(1);
});

it('keeps a shared file available when two initially identical branches diverge',async()=>{
  const {state,event,files,disk}=await fixture();
  await apply(files,state,{...event,base:null},bytes);
  expect(disk.size).toBe(1);
  const data=new TextEncoder().encode('change');
  await apply(files,state,{...event,id:'child',base:event.id,time:4,size:data.length,hash:await digest(data)},data);
  await apply(files,state,{...event,id:'later',base:'child',time:0,size:data.length,hash:await digest(data)},data);
  expect(disk.get(path)).toEqual(bytes);
  expect(state.known[path]?.id).toBe('old');
});

it('promotes a future sibling after local deletion and eviction of old receipts',async()=>{
  const {state,event,files,disk}=await fixture();
  state.known[path]!.modifiedMs=Number.MAX_SAFE_INTEGER;
  const data=new TextEncoder().encode('future');
  await apply(files,state,{...event,base:null,time:Number.MAX_SAFE_INTEGER-1,
    size:data.length,hash:await digest(data)},data);
  disk.delete(path);
  const sent:Operation[]=[];
  await collect(files,state,100,false,async batch=>{sent.push(...batch.map(t=>t.event));},async()=>{});
  const local=sent[0]!;
  expect(state.settling?.[path]).toBe(local.id);
  const restart=structuredClone(state);
  restart.seen={};
  await apply(files,restart,local,new Uint8Array(),undefined,undefined,true);
  expect(restart.known[path]?.id).toBe(event.id);
  expect(restart.known[path]?.missing).toBeUndefined();
  expect(restart.settling).toEqual({});
  expect(disk.get(path)).toEqual(data);
});

it.each([1,2,3])('recovers all conflict paths after interruption at write %i',async stop=>{
  const {files,event,state,disk}=await fixture();
  const winner=new TextEncoder().encode('winner');
  const incoming=new TextEncoder().encode('other branch');
  const source=conflictPath(path,'winner');
  disk.set(source,winner);
  // A migrated tip may outrank the working file without having been installed.
  state.known[path]!.others=[{id:'winner',source,modifiedMs:9,hash:await digest(winner),dir:false,deleted:false}];
  const change={...event,base:null,size:incoming.length,hash:await digest(incoming)};
  const durable=structuredClone(state);
  let intent:ApplyIntent|undefined;
  let writes=0;
  const adapter:Files={...files,write:async(p,b,h)=>{
    expect(intent?.copies?.map(c=>c.path)).toEqual([conflictPath(path,'old'),conflictPath(path,'next')]);
    await files.write(p,b,h);
    if(++writes===stop)throw Error('interrupted');
  }};
  await expect(apply(adapter,state,change,incoming,async i=>{intent=structuredClone(i);})).rejects.toThrow('interrupted');
  const streamed:Files={...files,
    hashes:async names=>Promise.all(names.map(async name=>digest(await files.read(name)))),
    read:async()=>{throw Error('unexpected full read during reconciliation');}};
  expect(await reconcile(streamed,durable,intent!)).toBe(stop===3);
  expect(!!durable.seen.next).toBe(stop===3);
  await apply(files,durable,change,incoming);
  expect(disk.get(path)).toEqual(winner);
  expect(disk.get(conflictPath(path,'old'))).toEqual(bytes);
  expect(disk.get(conflictPath(path,'next'))).toEqual(incoming);
  expect(disk.size).toBe(4);
  expect(durable.known[path]?.others?.every(t=>!!t.source)).toBe(true);
});
