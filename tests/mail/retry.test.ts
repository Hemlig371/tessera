import {expect,it} from 'vitest';
import {apply,checkFileBody,collect,digest,type Files,type Operation,type State,type Transfer} from '../../src/core/folder-sync';

it('reuses an event after an ambiguous SMTP outcome',async()=>{
  const bytes=new TextEncoder().encode('offline change');
  const files:Files={
    list:async()=>['note.md','second.md'].map(path=>({path,size:bytes.length,time:10,dir:false})),
    kind:async()=>null,read:async()=>bytes,write:async()=>{},remove:async()=>{},mkdir:async()=>{},rmdir:async()=>{}
  };
  const state:State={device:crypto.randomUUID(),known:{},seen:{}};
  const sent:Operation[]=[];
  const persist=async()=>{};
  await expect(collect(files,state,100,false,async batch=>{
    sent.push(...batch.map(({event})=>event));
    throw Error('connection lost');
  },persist)).rejects.toThrow();
  expect(Object.keys(state.known)).toEqual([]);
  expect(Object.keys(state.outgoing??{})).toEqual(['note.md','second.md']);
  const recovered=structuredClone(state);
  await collect(files,recovered,100,false,async batch=>{sent.push(...batch.map(({event})=>event));},persist);
  expect(sent.slice(2)).toEqual(sent.slice(0,2));
  expect(recovered.known['note.md']?.hash).toBe(await digest(bytes));
  expect(recovered.outgoing).toEqual({});
});
it('preserves all multipart metadata when a different device resends a revision',async()=>{
  const bytes=new TextEncoder().encode('received version');
  const path='note.md';
  const files:Files={
    list:async()=>[{path,size:bytes.length,time:30,dir:false}],
    kind:async()=>null,read:async()=>bytes,write:async()=>{},remove:async()=>{},mkdir:async()=>{},rmdir:async()=>{}
  };
  const incoming:Operation={op:'file',id:crypto.randomUUID(),device:crypto.randomUUID(),path,
    base:null,hash:await digest(bytes),time:10,size:bytes.length};
  const state:State={device:crypto.randomUUID(),known:{},seen:{}};
  const persist=async()=>{};
  await apply(files,state,incoming,bytes);
  const sent:Operation[]=[];
  await expect(collect(files,state,100,true,async batch=>{
    sent.push(...batch.map(({event})=>event));
    throw Error('connection lost');
  },persist)).rejects.toThrow();
  await collect(files,structuredClone(state),100,false,async batch=>{sent.push(...batch.map(({event})=>event));},persist);
  expect(sent).toEqual([incoming,incoming]);
});

it('allocates a new revision when the old journal lacks the original metadata',async()=>{
  const bytes=new TextEncoder().encode('saved version');
  const path='note.md';
  const hash=await digest(bytes);
  const id=crypto.randomUUID();
  const files:Files={
    list:async()=>[{path,size:bytes.length,time:30,dir:false}],
    kind:async()=>null,read:async()=>bytes,write:async()=>{},remove:async()=>{},mkdir:async()=>{},rmdir:async()=>{}
  };
  const state:State={device:crypto.randomUUID(),known:{[path]:{id,hash,modifiedMs:10,dir:false,deleted:false}},seen:{}};
  const sent:Operation[]=[];
  const send=async(batch:readonly Transfer[])=>{sent.push(...batch.map(({event})=>event));};
  const persist=async()=>{};
  await collect(files,state,100,true,send,persist);
  await collect(files,state,100,true,send,persist);
  expect(sent).toHaveLength(2);
  expect(sent[0]).not.toMatchObject({id});
  expect(sent[0]).toMatchObject({base:id});
  expect(sent[1]).toEqual(sent[0]);
});

it('cancels an interrupted edit even when the file was reverted byte for byte',async()=>{
  const original=new TextEncoder().encode('original');
  const edited=new TextEncoder().encode('edited during interrupted sync');
  const path='note.md';
  let contents=original;
  const files:Files={
    list:async()=>[{path,size:contents.length,time:30,dir:false}],
    kind:async()=>null,read:async()=>contents,write:async()=>{},remove:async()=>{},mkdir:async()=>{},rmdir:async()=>{}
  };
  const state:State={device:crypto.randomUUID(),known:{},seen:{}};
  const sent:Operation[]=[];
  const save=async()=>{};
  const send=async(batch:readonly Transfer[])=>{sent.push(...batch.map(({event})=>event));};
  await collect(files,state,100,false,send,save);
  contents=edited;
  await expect(collect(files,state,100,false,async()=>{throw Error('SMTP interrupted');},save)).rejects.toThrow();
  const abandoned=state.outgoing?.[path]?.id;
  expect(abandoned).toBeTruthy();
  contents=original;
  await collect(files,state,100,false,send,save);
  await collect(files,state,100,true,send,save);
  expect(sent).toHaveLength(3);
  expect(sent[1]).toMatchObject({base:sent[0]?.id,hash:await digest(original),supersedes:[abandoned]});
  expect(sent[1]?.id).not.toBe(sent[0]?.id);
  expect(sent[2]).toEqual(sent[1]);
});

it('excludes an oversized local file from incoming as well as outgoing changes',async()=>{
  const files:Files={list:async()=>[{path:'notes.csv',size:101,time:1,dir:false}],
    kind:async()=>null,read:async()=>{throw Error('unexpected read');},write:async()=>{},remove:async()=>{},mkdir:async()=>{},rmdir:async()=>{}};
  const result=await collect(files,{device:'local',known:{},seen:{}},100,false,async()=>{throw Error('unexpected send');},async()=>{});
  expect(result.ignore('notes.csv')).toBe(true);
  expect(result.skipped).toBe(1);
});

it('binds a one-use body to the verified digest',async()=>{
  const hash=await digest(new Uint8Array([97]));
  const event:Operation={id:'a',device:'sender',op:'file',path:'a',hash,size:1,time:0,base:null};
  const state=():State=>({device:'receiver',known:{},seen:{}});
  const files:Files={kind:async()=>null,write:async(_path,bytes)=>{bytes.fill(0);},
    list:async()=>[],read:async()=>new Uint8Array(),mkdir:async()=>{},remove:async()=>{},rmdir:async()=>{}};
  await expect(checkFileBody('Yg==',1,hash)).rejects.toThrow('invalidFile');
  const body=await checkFileBody('YQ==',1,hash);
  await expect(apply(files,state(),event,body)).resolves.toBe('updated');
  await expect(apply(files,state(),event,body)).rejects.toThrow('invalidFile');
  const other=await checkFileBody('YQ==',1,hash);
  await expect(apply(files,state(),{...event,hash:'0'.repeat(64)},other)).rejects.toThrow('invalidFile');
});

it('checks existing content by native hash and keeps the write precondition',async()=>{
  const bytes=new TextEncoder().encode('after');
  const hash=await digest(bytes);
  const prior=await digest(new TextEncoder().encode('before'));
  const base=crypto.randomUUID();
  const event:Operation={id:crypto.randomUUID(),device:crypto.randomUUID(),path:'file',op:'file',base,hash,size:bytes.length,time:2};
  const state:State={device:crypto.randomUUID(),known:{file:{id:base,dir:false,deleted:false,modifiedMs:1,hash:prior}},seen:{}};
  const writes:(string|null)[]=[];
  const files:Files={
    list:async()=>[],kind:async()=>'file',read:async()=>{throw Error('unexpected read');},
    hashes:async()=>[null],write:async(_path,_data,expected)=>{writes.push(expected);},
    remove:async()=>{},mkdir:async()=>{},rmdir:async()=>{}
  };
  await expect(apply(files,state,event,bytes)).rejects.toThrow('workspaceUnavailable');
  expect(writes).toEqual([]);
  expect(state.seen[event.id]).toBeUndefined();
  files.hashes=async paths=>{expect(paths).toEqual(['file']);return [prior];};
  expect(await apply(files,state,event,bytes)).toBe('updated');
  expect(writes).toEqual([prior]);
});
