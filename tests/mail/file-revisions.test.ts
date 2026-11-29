import {expect,it} from 'vitest';
import {resolveFileChange,type FileRevision} from '../../src/core/file-revisions';
const file = (id:string,time:number): FileRevision => ({id,hash:id,modifiedMs:time});
it('keeps a newly created file at a previously deleted path',()=>{
  expect(resolveFileChange(file('replacement',2),{kind:'remove',base:'original'},false,false)).toBe('ignore');
});
it('preserves both divergent saves and selects the same canonical file on either device',()=>{
  const a=file('a',1), b=file('b',2);
  expect(resolveFileChange(a,{kind:'write',revision:b,base:'parent'},false,false)).toBe('keep-local-copy');
  expect(resolveFileChange(b,{kind:'write',revision:a,base:'parent'},false,false)).toBe('keep-incoming-copy');
});
it('keeps an offline edit when the path was deleted locally',()=>{
  expect(resolveFileChange(null,{kind:'write',revision:file('b',2),base:'a'},false,true)).toBe('keep-incoming-copy');
});
