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

it('uses supersedes to replace an abandoned send even after clocks move backwards',async()=>{
  const {state,event,files,disk}=await fixture();
  const pending={...event,id:'abandoned',time:99};
  await apply(files,state,pending,bytes);
  const data=new TextEncoder().encode('finished');
  await apply(files,state,{...event,supersedes:[pending.id],time:0,size:data.length,hash:await digest(data)},data);
  expect(state.known[path]?.id).toBe(event.id);
  expect(disk.size).toBe(1);
});

it('does not reopen a conflict after the user removes its copy',async()=>{
  const {state,event,files,disk}=await fixture();
  const data=new TextEncoder().encode('different');
  const other={...event,base:null,time:0,size:data.length,hash:await digest(data)};
  await apply(files,state,other,data);
  expect(disk.delete(conflictPath(path,other.id))).toBe(true);
  await apply(files,state,other,data);
  await apply(files,state,{...other,id:'child',base:'old'},data);
  expect(disk.size).toBe(1);
  expect(disk.get(path)).toEqual(data);
});

it('commits covered receipts only after verifying the final write',async()=>{
  const {state,event,files}=await fixture();
  const saved=structuredClone(state);
  const data=new TextEncoder().encode('final');
  const last={...event,base:'mid',time:0,size:data.length,hash:await digest(data)};
  let intent!:ApplyIntent;
  await apply(files,state,last,data,async value=>{
    intent=value;
    await reconcile(files,saved,value);
    expect(saved.seen.mid).toBeUndefined();
  },['mid']);
  await reconcile(files,saved,intent);
  expect(saved.seen).toMatchObject({mid:true,next:true});
  expect(saved.known[path]?.id).toBe(last.id);
});
