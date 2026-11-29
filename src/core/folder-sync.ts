import {resolveFileChange,type FileRevision} from './file-revisions';

export type Entry = {path:string;dir:boolean;size:number;time:number};
export type Operation = {op:'file'|'remove'|'dir'|'rmdir';id:string;device:string;path:string;base:string|null;hash:string;time:number;size:number};
type Known = FileRevision & {dir:boolean;deleted:boolean};
export type State = {device:string; known:Record<string,Known>; seen:Record<string,boolean>; outgoing?:Record<string,Operation>};
export type Files = {
  list():Promise<Entry[]>; read(path:string):Promise<Uint8Array<ArrayBuffer>>;
  write(path:string,data:Uint8Array<ArrayBuffer>,expected:string|null):Promise<void>;
  mkdir(path:string):Promise<void>; remove(path:string,expected:string):Promise<void>; rmdir(path:string):Promise<void>
};
export type Packet = {event:Operation;part:number;count:number;body:string};
export const partSize=240*1024;
export function b64(bytes:Uint8Array) {
  let text='';
  for(let i=0;i<bytes.length;i+=8192) text+=String.fromCharCode(...bytes.subarray(i,i+8192));
  return btoa(text);
}
export const un64=(s:string)=>Uint8Array.from(atob(s),c=>c.charCodeAt(0));
export async function digest(bytes:Uint8Array<ArrayBuffer>) {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),b=>b.toString(16).padStart(2,'0')).join('');
}
export function safePath(path:string) {
  return path.length>0 && path.length<4096 && path.split('/').every(p=>p && p!=='.' && p!=='..' &&
    !/[\\:\x00-\x1f]/.test(p) && !['__proto__','prototype','constructor'].includes(p));
}
export function exclusions(text:string) {
  const rules=text.split(/\r?\n/).map(s=>s.trim()).filter(s=>s && !s.startsWith('#')).map(s=>{
    const root=s.startsWith('/') || s.replace(/\/$/,'').includes('/');
    const pattern=s.replace(/^\/|\/$/g,'').split('').map(c=>c==='*'?'[^/]*':c==='?'?'[^/]':'\\^$.*+?()[]{}|'.includes(c)?'\\'+c:c).join('');
    return new RegExp((root?'^':'(?:^|/)')+pattern+'(?:/|$)');
  });
  return (path:string)=>rules.some(re=>re.test(path));
}
function known(e:Operation):Known {
  return {id:e.id,hash:e.hash,modifiedMs:e.time,deleted:['remove','rmdir'].includes(e.op),dir:e.op==='dir'||e.op==='rmdir'};
}
export function conflictPath(path:string,id:string) {
  const dot=path.lastIndexOf('.'),pos=dot>path.lastIndexOf('/')+1?dot:path.length;
  return path.slice(0,pos)+' (conflict '+id+')'+path.slice(pos);
}
export async function collect(files:Files,state:State,limit:number,full:boolean,
  send:(e:Operation,bytes:Uint8Array<ArrayBuffer>)=>Promise<void>,save:()=>Promise<void>) {
  const listing=await files.list();
  const rules=listing.some(e=>e.path==='.tesseraignore')?new TextDecoder().decode(await files.read('.tesseraignore')):'';
  const excluded=exclusions(rules);
  const oversized=new Set(listing.filter(row=>!row.dir && row.size>limit).map(row=>row.path));
  const ignore=(path:string)=>excluded(path)||oversized.has(path);
  const present=new Set(listing.map(e=>e.path));
  let skipped=listing.filter(row=>oversized.has(row.path) && !excluded(row.path)).length;
  state.outgoing??={};
  async function publish(path:string,op:Operation['op'],hash:string,time:number,bytes:Uint8Array<ArrayBuffer>) {
    const previous=state.known[path];
    const same=previous && !previous.deleted && previous.hash===hash && previous.dir===(op==='dir') && op!=='remove' && op!=='rmdir';
    if(same && !full)return;
    const pending=state.outgoing![path];
    const reuse=pending && pending.op===op && pending.hash===hash && pending.base===(previous?.id??null);
    const event:Operation=reuse?pending:{op,path,hash,time:same?previous.modifiedMs:time,size:bytes.length,device:state.device,
      id:same?previous.id:crypto.randomUUID(),base:previous?.id??null};
    state.outgoing![path]=event;await save();
    await send(event,bytes);
    delete state.outgoing![path];
    state.known[path]=known(event); state.seen[event.id]=true; await save();
  }
  for(const row of listing) {
    if(ignore(row.path))continue;
    if(!safePath(row.path)||(!row.dir && row.size>limit)){skipped++;continue;}
    const bytes=row.dir?new Uint8Array():await files.read(row.path);
    if(bytes.length>limit){skipped++;continue;}
    await publish(row.path,row.dir?'dir':'file',row.dir?'':await digest(bytes),row.time,bytes);
  }
  for(const [path,prev] of Object.entries(state.known).sort(([a],[b])=>b.length-a.length)){
    if(!prev.deleted && !ignore(path) && !present.has(path))
      await publish(path,prev.dir?'rmdir':'remove','',Date.now(),new Uint8Array());
  }
  return {ignore,skipped,rules};
}
export async function apply(files:Files,state:State,e:Operation,bytes:Uint8Array<ArrayBuffer>){
  if(!safePath(e.path))throw Error('unsupportedPath');
  if(state.seen[e.id])return;
  let conflict=false;
  const prev=state.known[e.path];
  if(e.op==='dir'){await files.mkdir(e.path);state.known[e.path]=known(e);}
  else if(e.op==='rmdir'){
    if(prev?.dir && prev.id===e.base){
      const entries=await files.list();
      if(!entries.some(x=>x.path.startsWith(e.path+'/'))){
        if(entries.some(x=>x.path===e.path))await files.rmdir(e.path);
        state.known[e.path]=known(e);
      }
    }
  }else if(e.op==='remove'){
    if(prev && !prev.deleted && prev.id===e.base){if((await files.list()).some(x=>x.path===e.path))await files.remove(e.path,prev.hash);state.known[e.path]=known(e);}
  }else{
    if(await digest(bytes)!==e.hash || bytes.length!==e.size)throw Error('invalidFile');
    const local=prev && !prev.deleted?prev:null;
    const action=resolveFileChange(local,{kind:'write',base:e.base,revision:known(e)},false,!!prev?.deleted);
    if(action==='keep-local-copy' || action==='keep-incoming-copy'){
      conflict=true;
      const displaced=action==='keep-local-copy'?local!:known(e);
      const copy=conflictPath(e.path,displaced.id);
      const content=action==='keep-local-copy'?await files.read(e.path):bytes;
      if(await digest(content)!==displaced.hash)throw Error('workspaceChanged');
      const existing=(await files.list()).find(x=>x.path===copy);
      if(!existing)await files.write(copy,content,null);
      else if(await digest(await files.read(copy))!==displaced.hash)throw Error('conflictNameOccupied');
      state.known[copy]={...displaced,dir:false,deleted:false};
    }
    if(action==='apply'||action==='keep-local-copy'){
      if(local?.hash!==e.hash){
        const present=(await files.list()).find(x=>x.path===e.path);
        const actual=present && !present.dir?await digest(await files.read(e.path)):null;
        if(actual!==e.hash)await files.write(e.path,bytes,local?.hash??null);
      }
      state.known[e.path]=known(e);
    }
  }
  state.seen[e.id]=true;
  return conflict;
}
