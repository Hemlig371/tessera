import {expect,it} from 'vitest';
import {resolveFileChange} from '../../src/core/file-revisions';

const file=(id:string,modifiedMs:number,deleted=false)=>({id,modifiedMs,hash:deleted?'':id,dir:false,deleted});

it('applies direct successors despite clock rollback',()=>{
  expect(resolveFileChange(file('b',2),file('a',1),true)).toBe('apply');
});

it('uses the entire UUID for concurrent edits and deletions at equal time',()=>{
  const a=file('abcdef12-3456-4000-8000-000000000001',1);
  const b=file('abcdef12-3456-4000-8000-000000000002',1);
  expect(resolveFileChange(a,b,false)).toBe('keep-local-copy');
  expect(resolveFileChange(b,a,false)).toBe('keep-incoming-copy');
  expect(resolveFileChange(a,file(b.id,1,true),false)).toBe('keep-local-copy');
  expect(resolveFileChange(b,file(a.id,1,true),false)).toBe('ignore');
  expect(resolveFileChange(a,{...b,hash:a.hash},false)).toBe('apply');
});
