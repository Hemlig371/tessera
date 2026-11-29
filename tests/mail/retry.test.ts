import {expect,it} from 'vitest';
import {apply,collect,digest,type Files,type Operation,type State} from '../../src/core/folder-sync';

it('reuses an event after an ambiguous SMTP outcome',async()=>{
  const bytes=new TextEncoder().encode('offline change');
  const files:Files={
    list:async()=>[{path:'note.md',size:bytes.length,time:10,dir:false}],
    read:async()=>bytes,write:async()=>{},remove:async()=>{},mkdir:async()=>{},rmdir:async()=>{}
  };
  const state:State={device:crypto.randomUUID(),known:{},seen:{}};
  const sent:Operation[]=[];
  const persist=async()=>{};
  await expect(collect(files,state,100,false,async e=>{sent.push(e);throw Error('connection lost');},persist)).rejects.toThrow();
  const recovered=structuredClone(state);
  await collect(files,recovered,100,false,async e=>{sent.push(e);},persist);
  expect(sent[1]).toEqual(sent[0]);
  expect(recovered.known['note.md']?.hash).toBe(await digest(bytes));
  expect(recovered.outgoing).toEqual({});
});
it('preserves all multipart metadata when a different device resends a revision',async()=>{
  const bytes=new TextEncoder().encode('received version');
  const path='note.md';
  const files:Files={
    list:async()=>[{path,size:bytes.length,time:30,dir:false}],
    read:async()=>bytes,write:async()=>{},remove:async()=>{},mkdir:async()=>{},rmdir:async()=>{}
  };
  const incoming:Operation={op:'file',id:crypto.randomUUID(),device:crypto.randomUUID(),path,
    base:null,hash:await digest(bytes),time:10,size:bytes.length};
  const state:State={device:crypto.randomUUID(),known:{},seen:{}};
  const persist=async()=>{};
  await apply(files,state,incoming,bytes);
  const sent:Operation[]=[];
  await expect(collect(files,state,100,true,async e=>{
    sent.push(e);
    throw Error('connection lost');
  },persist)).rejects.toThrow();
  await collect(files,structuredClone(state),100,false,async e=>{sent.push(e);},persist);
  expect(sent).toEqual([incoming,incoming]);
});

it('allocates a new revision when the old journal lacks the original metadata',async()=>{
  const bytes=new TextEncoder().encode('saved version');
  const path='note.md';
  const hash=await digest(bytes);
  const id=crypto.randomUUID();
  const files:Files={
    list:async()=>[{path,size:bytes.length,time:30,dir:false}],
    read:async()=>bytes,write:async()=>{},remove:async()=>{},mkdir:async()=>{},rmdir:async()=>{}
  };
  const state:State={device:crypto.randomUUID(),known:{[path]:{id,hash,modifiedMs:10,dir:false,deleted:false}},seen:{}};
  const sent:Operation[]=[];
  const send=async(e:Operation)=>{sent.push(e);};
  const persist=async()=>{};
  await collect(files,state,100,true,send,persist);
  await collect(files,state,100,true,send,persist);
  expect(sent).toHaveLength(2);
  expect(sent[0]).not.toMatchObject({id});
  expect(sent[0]).toMatchObject({base:id});
  expect(sent[1]).toEqual(sent[0]);
});

it('excludes an oversized local file from incoming as well as outgoing changes',async()=>{
  const files:Files={list:async()=>[{path:'notes.csv',size:101,time:1,dir:false}],
    read:async()=>{throw Error('unexpected read');},write:async()=>{},remove:async()=>{},mkdir:async()=>{},rmdir:async()=>{}};
  const result=await collect(files,{device:'local',known:{},seen:{}},100,false,async()=>{throw Error('unexpected send');},async()=>{});
  expect(result.ignore('notes.csv')).toBe(true);
  expect(result.skipped).toBe(1);
});
