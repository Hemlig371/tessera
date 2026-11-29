import {expect,it} from 'vitest';
import {collect,digest,type Files,type Operation,type State} from '../../src/core/folder-sync';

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
it('excludes an oversized local file from incoming as well as outgoing changes',async()=>{
  const files:Files={list:async()=>[{path:'notes.csv',size:101,time:1,dir:false}],
    read:async()=>{throw Error('unexpected read');},write:async()=>{},remove:async()=>{},mkdir:async()=>{},rmdir:async()=>{}};
  const result=await collect(files,{device:'local',known:{},seen:{}},100,false,async()=>{throw Error('unexpected send');},async()=>{});
  expect(result.ignore('notes.csv')).toBe(true);
  expect(result.skipped).toBe(1);
});
