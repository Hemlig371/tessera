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
  expect(persisted.known[conflictPath(path,'old')]?.id).toBe('old');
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
  expect(persisted.known[conflictPath(path,'next')]?.id).toBe('next');
});
