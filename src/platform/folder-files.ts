import {Capacitor,registerPlugin} from '@capacitor/core';
import {invoke} from '@tauri-apps/api/core';
import {b64,un64,type Entry,type Files} from '../core/folder-sync';
const mobile=Capacitor.getPlatform()==='android';
const native=registerPlugin<{
  io(args:object):Promise<{value:unknown}>;current():Promise<{path?:string}>; choose():Promise<{path?:string}>; finish():Promise<void>
}>('WorkspaceFolder');
async function io<T>(op:string,path='',data:string|null=null,expected:string|null=null):Promise<T>{
  const args={op,path,data,expected};
  return mobile?(await native.io(args)).value as T:invoke<T>('workspace_io',args);
}
export const currentFolder=async()=>mobile?(await native.current()).path:await io<string>('current');
export const chooseFolder=async()=>mobile?(await native.choose()).path:await invoke<string|null>('workspace_choose');
export const finishWorkspace=()=>mobile?native.finish():invoke<void>('workspace_finish');
export async function withWorkspaceLock<T>(action:()=>Promise<T>){
  if(!navigator.locks)return action();
  return navigator.locks.request('tessera-sync',{ifAvailable:true},lock=>{
    if(!lock)throw Error('syncInProgress');
    return action();
  });
}
export const files:Files={recoverParent:mobile?undefined:path=>io<void>('recoverParent',path),
  list:(excluded,parent)=>io<Entry[]>('list',parent,excluded?.length?JSON.stringify(excluded):null),read:async path=>un64(await io<string>('read',path)),
  hashes:async(paths,limit)=>paths.length===1&&paths[0]!.startsWith('.tessera-trash/')
    ?[await io<string>('conflictHash',paths[0])]:io<(string|null)[]>('hashes','',JSON.stringify({paths,limit})),
  kind:async path=>(await io<'file'|'dir'|null>('kind',path))??null,
  write:(path,data,expected)=>io('write',path,b64(data),expected),mkdir:path=>io('mkdir',path),rmdir:path=>io('rmdir',path),remove:(path,expected,copied)=>io(copied?'removeCopied':'remove',path,null,expected)};
