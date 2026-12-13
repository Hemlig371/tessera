import type {FileRevision} from './file-revisions';
import {advance,known,newer,published,type Known,type Tip} from './revision-tips';

export type Entry = {path:string;dir:boolean;size:number;time:number};
export type Operation = {op:'file'|'remove'|'dir'|'rmdir';id:string;device:string;path:string;base:string|null;hash:string;time:number;size:number;supersedes?:string[]};
export type State = {
  device:string; known:Record<string,Known>; seen:Record<string,boolean>;
  settling?:Record<string,string>;
  sentParts?:Record<string,{layout:string;parts:number[]}>;
  outgoing?:Record<string,Operation>; deferredRemovals?:Record<string,Operation>;
};
export type Files = {
  recoverParent?(path:string):Promise<void>;
  list(excluded?:readonly string[],parent?:string):Promise<Entry[]>; read(path:string):Promise<Uint8Array<ArrayBuffer>>;
  hashes?(paths:readonly string[],limit:number):Promise<(string|null)[]>;
  kind(path:string):Promise<'file'|'dir'|null>;
  write(path:string,data:Uint8Array<ArrayBuffer>,expected:string|null):Promise<void>;
  mkdir(path:string):Promise<void>; remove(path:string,expected:string,alreadyCopied?:boolean):Promise<void>; rmdir(path:string):Promise<void>
};
export type Packet = {event:Operation;part:number;count:number;body:string;partSize?:number};
export type Transfer = {event:Operation;bytes:Uint8Array<ArrayBuffer>};
const batchBudget=22*1024*1024;
export function b64(bytes:Uint8Array) {
  const native=(bytes as Uint8Array & {toBase64?:()=>string});
  if(typeof native.toBase64==='function')return native.toBase64();
  let text='';
  for(let i=0;i<bytes.length;i+=8192) text+=String.fromCharCode(...bytes.subarray(i,i+8192));
  return btoa(text);
}
export function un64(s:string){
  const native=Uint8Array as typeof Uint8Array & {fromBase64?:(s:string)=>Uint8Array<ArrayBuffer>};
  if(typeof native.fromBase64==='function'){
    try{return native.fromBase64(s);}
    catch(error){
      // Preserve atob's InvalidCharacterError and legacy acceptance rules.
      if(!(error instanceof SyntaxError))throw error;
    }
  }
  const text=atob(s);
  const bytes=new Uint8Array(text.length);
  for(let i=0;i<text.length;i++)bytes[i]=text.charCodeAt(i);
  return bytes;
}
export async function digest(bytes:Uint8Array<ArrayBuffer>) {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),b=>b.toString(16).padStart(2,'0')).join('');
}
export function safePath(path:string) {
  return path.length>0 && path.length<4096 && path.split('/').every(p=>p && p!=='.' && p!=='..' &&
  // eslint-disable-next-line no-control-regex -- Control characters are forbidden in portable filenames.
    !/[\\:<>"|?*\x00-\x1f\x7f-\x9f]/.test(p) && !/[. ]$/.test(p) &&
    !/^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9¹²³])$/i.test(p.split('.')[0]?.trimEnd()??'') &&
    !['__proto__','prototype','constructor'].includes(p));
}
function exclusionPatterns(text:string) {
  return text.split(/\r?\n/).map(s=>s.trim()).filter(s=>s && !s.startsWith('#')).map(s=>{
    const root=s.startsWith('/') || s.replace(/\/$/,'').includes('/');
    const pattern=s.replace(/^\/|\/$/g,'').split('').map(c=>c==='*'?'[^/]*':c==='?'?'[^/]':'\\^$.*+?()[]{}|'.includes(c)?'\\'+c:c).join('');
    return (root?'^':'(?:^|/)')+pattern+'(?:/|$)';
  });
}
export function exclusions(text:string) {
  const rules=exclusionPatterns(text).map(pattern=>new RegExp(pattern,'u'));
  return (path:string)=>rules.some(re=>re.test(path));
}
function legacyConflictPath(path:string,id:string) {
  const dot=path.lastIndexOf('.'),pos=dot>path.lastIndexOf('/')+1?dot:path.length;
  return path.slice(0,pos)+' (conflict '+id+')'+path.slice(pos);
}
export function conflictPath(path:string,id:string,length=12){
  const name=path.slice(path.lastIndexOf('/')+1);
  const dot=name.lastIndexOf('.');
  const suffix=' (conflict '+id.replaceAll('-','').slice(0,length)+')';
  const encoder=new TextEncoder();
  const ext=dot>0 && encoder.encode(name.slice(dot)).length<=255-suffix.length-4?name.slice(dot):'';
  let stem='',remaining=255-suffix.length-encoder.encode(ext).length;
  for(const char of name.slice(0,name.length-ext.length)){
    remaining-=encoder.encode(char).length;
    if(remaining<0)break;
    stem+=char;
  }
  return '.tessera-trash/'+stem+suffix+ext;
}
export async function scan(files:Files,limit:number){
  const rules=await files.kind('.tesseraignore')==='file'?new TextDecoder().decode(await files.read('.tesseraignore')):'';
  const listing=await files.list(exclusionPatterns(rules));
  const excluded=exclusions(rules);
  const oversized=new Set(listing.filter(row=>!row.dir && row.size>limit).map(row=>row.path));
  const ignore=(path:string)=>excluded(path)||oversized.has(path)||path.split('/').some(name=>
    /^\.tessera-(?:trash$|recovery-|stage-|[0-9a-f-]{36}\.(?:tmp|bak)$)/i.test(name));
  const present=new Set(listing.map(e=>e.path));
  const skipped=listing.filter(row=>oversized.has(row.path) && !excluded(row.path)).length;
  return {listing,rules,ignore,present,skipped};
}
async function* fileChecks(files:Files,listing:readonly Entry[],limit:number,shouldHash:(row:Entry)=>boolean,signal?:AbortSignal){
  for(let offset=0;offset<listing.length;offset+=32){
    signal?.throwIfAborted();
    const rows=listing.slice(offset,offset+32);
    const candidates=files.hashes?rows.filter(shouldHash):[];
    const hashes=candidates.length?await files.hashes!(candidates.map(row=>row.path),limit):[];
    if(hashes.length!==candidates.length||hashes.some(hash=>hash!==null&&!/^[0-9a-f]{64}$/.test(hash)))throw Error('workspaceUnavailable');
    const results=new Map(candidates.map((row,index)=>[row,hashes[index]!]));
    for(const row of rows){
      signal?.throwIfAborted();
      yield {row,hash:results.get(row)};
    }
  }
}

export async function hasLocalChanges(files:Files,state:Pick<State,'known'|'outgoing'>,limit:number,signal?:AbortSignal){
  const {listing,ignore,present}=await scan(files,limit);
  for(const [path,revision] of Object.entries(state.known)){
    if(!revision.deleted&&!ignore(path)&&!present.has(path))return true;
  }
  const candidates:Entry[]=[];
  for(const row of listing){
    signal?.throwIfAborted();
    if(ignore(row.path)||!safePath(row.path))continue;
    const revision=state.known[row.path];
    if(!revision||revision.deleted||revision.dir!==row.dir||state.outgoing?.[row.path])return true;
    if(!row.dir)candidates.push(row);
  }
  for await(const {row,hash} of fileChecks(files,candidates,limit,()=>true,signal)){
    const revision=state.known[row.path]!;
    if(hash===null)continue;
    if(hash!==undefined){
      if(hash!==revision.hash)return true;
      continue;
    }
    const bytes=await files.read(row.path);
    if(bytes.length<=limit&&await digest(bytes)!==revision.hash)return true;
  }
  return false;
}
export async function collect(files:Files,state:State,limit:number,full:boolean,
  send:(batch:readonly Transfer[])=>Promise<void>,save:()=>Promise<void>,loadDeleted?:(paths:string[])=>Promise<void>) {
  const {listing,rules,ignore,present,skipped:oversized}=await scan(files,limit);
  // An absent active path may be a recreation. Restore its exact base
  // before publish chooses the operation ID and conflict ancestry.
  if(loadDeleted)await loadDeleted(listing.filter(row=>!state.known[row.path]&&!ignore(row.path)&&safePath(row.path)).map(row=>row.path));
  let skipped=oversized;
  state.outgoing??={};
  const outgoing=state.outgoing;
  const batch:Transfer[]=[];
  const encoder=new TextEncoder();
  let batchBytes=0;
  async function flush(){
    if(!batch.length)return;
    await save();
    await send(batch);
    for(const {event} of batch){
      delete outgoing[event.path];
      if(state.sentParts)delete state.sentParts[event.id];
      const current=published(state.known[event.path],event);
      state.known[event.path]=current;
      if(current.others?.some(t=>newer(t,current))){
        state.settling??={};
        state.settling[event.path]=current.id;
      }else if(state.settling?.[event.path])delete state.settling[event.path];
      state.seen[event.id]=true;
    }
    batch.length=0;
    batchBytes=0;
    await save();
  }
  async function publish(path:string,op:Operation['op'],hash:string,time:number,bytes:Uint8Array<ArrayBuffer>) {
    const previous=state.known[path];
    const same=previous && !previous.deleted && previous.hash===hash && previous.dir===(op==='dir') && op!=='remove' && op!=='rmdir';
    const base=previous?.id??null;
    const pending=outgoing[path];
    const abandoned=op==='file'&&pending?.op==='file'&&pending.id!==base&&pending.device===state.device&&pending.hash!==hash
      ? pending : undefined;
    const origin=same&&!abandoned?previous.origin:undefined;
    const replay=origin && pending && pending.id===base && pending.base===origin.base && pending.device===origin.device;
    const retry=pending && pending.op===op && pending.hash===hash && (replay || (pending.id!==base && pending.base===base));
    if(same && !full && !retry && !abandoned)return;
    // Multipart assembly requires the same metadata in every message with this ID.
    const event:Operation=retry?pending:{op,path,hash,time:same&&!abandoned?previous.modifiedMs:time,size:bytes.length,
      id:origin&&base?base:crypto.randomUUID(),base:origin?origin.base:base,device:origin?origin.device:state.device};
    if(!retry&&op==='file'){
      if(origin?.supersedes)event.supersedes=origin.supersedes;
      else if(abandoned){
        event.supersedes=[...(abandoned.supersedes??[]),abandoned.id].filter(id=>id!==base);
      }
    }
    const size=bytes.length+encoder.encode(JSON.stringify(event)).length;
    if(batchBytes+size>batchBudget)await flush();
    if(pending&&pending.id!==event.id&&state.sentParts)delete state.sentParts[pending.id];
    outgoing[path]=event;
    batch.push({event,bytes});
    batchBytes+=size;
    if(batchBytes>=batchBudget)await flush();
  }
  // Remove absent descendants before publishing a file that replaces their directory.
  const removed=Object.entries(state.known)
    .filter(([path,prev])=>!prev.deleted&&!prev.replacing&&!present.has(path)&&!ignore(path))
    .sort(([a],[b])=>b.length-a.length);
  for(const [path,prev] of removed)
    await publish(path,prev.dir?'rmdir':'remove','',Date.now(),new Uint8Array());
  const shouldHash=(row:Entry)=>!full&&!row.dir&&!ignore(row.path)&&safePath(row.path)&&
    !!state.known[row.path]&&!state.known[row.path]!.deleted&&!state.known[row.path]!.dir&&!outgoing[row.path];
  for await(const {row,hash} of fileChecks(files,listing,limit,shouldHash)){
    if(ignore(row.path))continue;
    if(!safePath(row.path)||(!row.dir && row.size>limit)){skipped++;continue;}
    if(hash===null){skipped++;continue;}
    if(hash!==undefined&&hash===state.known[row.path]?.hash)continue;
    const bytes=row.dir?new Uint8Array():await files.read(row.path);
    if(bytes.length>limit){skipped++;continue;}
    await publish(row.path,row.dir?'dir':'file',row.dir?'':await digest(bytes),row.time,bytes);
  }
  await flush();
  return {ignore,skipped,rules};
}
// Own the decoded array until apply consumes it. No caller can mutate the
// checked bytes, and a Files adapter cannot reuse a check after a write.
type CheckedFile={readonly kind:'checked';readonly byteLength:number};
const checkedFiles=new WeakMap<IncomingBody,{bytes:Uint8Array<ArrayBuffer>;hash:string}>();
export async function checkFileBody(body:string,size:number,hash:string){
  const bytes=un64(body);
  if(bytes.length!==size)throw Error('invalidPacket');
  if(await digest(bytes)!==hash)throw Error('invalidFile');
  const token:CheckedFile={kind:'checked',byteLength:size};
  checkedFiles.set(token,{bytes,hash});
  return token;
}
export type IncomingBody=Uint8Array<ArrayBuffer>|CheckedFile;

// Verification needs the digest only. Keep the read fallback for adapters
// without the native streaming scan and fail closed on malformed replies.
async function existingHash(files:Files,path:string){
  if(!files.hashes)return digest(await files.read(path));
  const result=await files.hashes([path],64*1024*1024);
  const hash=result[0];
  if(result.length!==1||typeof hash!=='string'||!/^[0-9a-f]{64}$/.test(hash))throw Error('workspaceUnavailable');
  return hash;
}

// Persist the complete copy plan before touching the first destination.
// Only metadata from the verified operation crosses the durability boundary.
export type ApplyIntent={event:Operation;copy?:FileRevision;copyPath?:string;copies?:{revision:FileRevision;path:string}[];copyOnly?:boolean;next?:Known};
type Prepare=(intent:ApplyIntent)=>Promise<void>;

function finish(state:State,event:Operation){
  state.seen[event.id]=true;
  const pending=state.settling?.[event.path];
  if(pending&&(pending===event.id||pending!==state.known[event.path]?.id))delete state.settling![event.path];
  if(state.deferredRemovals)delete state.deferredRemovals[event.id];
}

// Never write to disk during recovery. Reconcile observable effects, leaving
// unfinished work for normal authenticated replay at the unadvanced cursor.
export async function reconcile(files:Files,state:State,{event:e,copy,copyOnly,copyPath,copies,next}:ApplyIntent){
  await files.recoverParent?.(e.path);
  const planned=copies??(copy?[{path:copyPath??legacyConflictPath(e.path,copy.id),revision:copy}]:[]);
  for(const {path,revision} of planned){
    const matches=await files.kind(path)==='file'&&await existingHash(files,path)===revision.hash;
    if(!matches){
      if(copyOnly)return false;
      const old=state.known[e.path];
      const current=await files.kind(e.path);
      if(old&&!old.deleted?current!=='file'||await existingHash(files,e.path)!==old.hash:current!==null)
        throw Error('missingStagedChange');
      return false;
    }
    if(!copies&&!copyPath)state.known[path]={...revision,dir:false,deleted:false};
  }
  if(copyOnly&&planned.length){
    if(next)state.known[e.path]=next;
    finish(state,e);
    return true;
  }
  const prev=state.known[e.path];
  const kind=await files.kind(e.path);
  if(next){
    if(next.deleted?kind!==null:kind!=='file'||await existingHash(files,e.path)!==next.hash)return false;
    state.known[e.path]=next;
    finish(state,e);
    return true;
  }
  if(e.op==='file'||e.op==='dir'){
    if(!kind&&prev&&!prev.deleted&&prev.dir!==(e.op==='dir')){
      // Removal completed before creation. Do not publish this intermediate
      // absence as a user deletion, even across another restart.
      state.known[e.path]={...prev,replacing:true};
    }
    if(kind!==e.op||(kind==='file'&&await existingHash(files,e.path)!==e.hash))return false;
  }else if(kind){
    // Unchanged preimage: retry normally. A different file is a local
    // recreation and must descend from the deletion, never be removed.
    if(kind==='dir'?e.op==='rmdir':e.op==='remove'&&await existingHash(files,e.path)===prev?.hash)return false;
  }
  state.known[e.path]=known(e);
  finish(state,e);
  return true;
}

export type Restore=(tip:Tip,path:string)=>Promise<Uint8Array<ArrayBuffer>|undefined>;
async function restoreTip(files:Files,path:string,t:Tip,restore?:Restore){
  const source=t.source??legacyConflictPath(path,t.id);
  if(new TextEncoder().encode(source.split('/').at(-1)).length<=255&&await files.kind(source)==='file'){
    const bytes=await files.read(source);
    if(await digest(bytes)===t.hash)return bytes;
  }
  const bytes=await restore?.(t,path);
  return bytes&&await digest(bytes)===t.hash?bytes:undefined;
}

export async function apply(files:Files,state:State,e:Operation,body:IncomingBody,prepare?:Prepare,restore?:Restore,settling=false){
  let next:Known|undefined;
  let prepared=false;
  const copies:{path:string;revision:FileRevision;content?:Uint8Array<ArrayBuffer>}[]=[];
  async function before(copyOnly=false){
    if(prepared)return;
    const planned=copies.map(({path,revision})=>({path,revision}));
    const projection=next&&(next.id!==e.id||next.others||next.missing||planned.length)?next:undefined;
    const first=planned[0];
    const intent:ApplyIntent={event:e};
    if(projection)intent.next=projection;
    if(first){
      intent.copyOnly=copyOnly;
      if(planned.length===1){intent.copy=first.revision;intent.copyPath=first.path;}
      else intent.copies=planned;
    }
    await prepare?.(intent);
    prepared=true;
    for(const {path,content} of copies)if(content)await files.write(path,content,null);
  }
  async function planConflict({id,hash,modifiedMs}:FileRevision,content:Uint8Array<ArrayBuffer>){
    if(await digest(content)!==hash)throw Error('workspaceChanged');
    for(let n=12;n<=32;n+=4){
      const path=conflictPath(e.path,id,n);
      if(next?.others?.some(t=>t.id!==id&&t.source===path))continue;
      const kind=await files.kind(path);
      if(kind && (kind!=='file'||await existingHash(files,path)!==hash))continue;
      const loser=next?.others?.find(t=>t.id===id);
      if(loser){
        loser.source=path;
        for(const t of next!.others!)if(t.hash===hash&&!t.source)t.source=path;
      }
      copies.push({path,revision:{id,hash,modifiedMs},content:kind?undefined:content});
      return;
    }
    throw Error('conflictNameOccupied');
  }
  if(!safePath(e.path)||e.path.split('/').some(p=>p.toLowerCase()==='.tessera-trash'))throw Error('unsupportedPath');
  if(state.seen[e.id]&&!settling)return;
  let result:'updated'|'removed'|'conflict'|undefined;
  const prev=state.known[e.path];
  if(e.op==='file'||e.op==='dir'){
    const parents=e.path.split('/');
    parents.pop();
    let ancestor='';
    for(const component of parents){
      ancestor=ancestor?ancestor+'/'+component:component;
      const tracked=state.known[ancestor];
      if(tracked&&!tracked.deleted&&!tracked.dir&&await files.kind(ancestor)==='file')return 'deferred';
    }
  }
  function deferRemoval(){
    state.deferredRemovals??={};
    state.deferredRemovals[e.id]=e;
  }
  if(!settling && (e.op==='remove'||e.op==='rmdir') && e.base && prev?.id!==e.base && !state.seen[e.base]){
    deferRemoval();
    return;
  }
  if(e.op==='dir'){
    if(prev?.origin?.base===e.id||prev?.missing?.includes(e.id)){
      finish(state,e);
      return;
    }
    const present=await files.kind(e.path);
    if(present==='file'){
      if(!prev||prev.dir||prev.deleted)return 'deferred';
      const concurrent=prev.id!==e.base;
      if(concurrent)await planConflict(prev,await files.read(e.path));
      await before();
      await files.remove(e.path,prev.hash,concurrent);
      result=concurrent?'conflict':'removed';
    }
    if(!present)await before();
    await files.mkdir(e.path);
    state.known[e.path]=known(e);
  }
  else if(e.op==='rmdir'){
    if(prev?.dir && prev.id===e.base){
      const present=await files.kind(e.path);
      if(present==='dir'&&(await files.list(undefined,e.path)).some(x=>x.path.startsWith(e.path+'/'))){
        deferRemoval();
        return;
      }
      if(present==='dir'){await before();await files.rmdir(e.path);}
      state.known[e.path]=known(e);
    }
  }else{
    let bytes:Uint8Array<ArrayBuffer>|undefined;
    if(e.op==='file'&&!settling){
      const checked=checkedFiles.get(body);
      if(checked)checkedFiles.delete(body);
      const data=checked?.bytes??body;
      if(!(data instanceof Uint8Array)||data.length!==e.size||
        (checked?.hash??await digest(data))!==e.hash)throw Error('invalidFile');
      bytes=data;
    }
    const present=await files.kind(e.path);
    if(prev?.dir||present==='dir'){
      if(e.op==='file'){
        if(present==='dir'&&(!prev?.dir||prev.deleted||prev.id!==e.base)){
          await planConflict(known(e),bytes!);
          await before(true);
          result='conflict';
        }else{
          if(present==='dir'){
            if((await files.list(undefined,e.path)).some(row=>row.path.startsWith(e.path+'/')))return 'deferred';
            await before();
            await files.rmdir(e.path);
          }
          await before();
          await files.write(e.path,bytes!,null);
          state.known[e.path]=known(e);
          result='updated';
        }
      }
    }else{
      const plan=advance(prev,e,state.seen);
      next=plan.next;
      const changes=next.id!==prev?.id;
      const replace=changes&&(next.deleted?!prev?.deleted:prev?.deleted||prev?.hash!==next.hash);
      const winnerBytes=replace&&!next.deleted
        ?next.id===e.id?bytes:await restoreTip(files,e.path,next,restore):undefined;
      if(replace&&!next.deleted&&!winnerBytes)return 'deferred';
      const localLoses=prev&&!prev.deleted&&changes&&next.others?.some(t=>t.id===prev.id);
      const incomingLoses=bytes&&!plan.ancestor&&next.id!==e.id;
      // Equal hashes can share the working file until its branch changes.
      const shared=prev&&!prev.deleted&&replace&&next.others?.find(t=>!t.source&&t.hash===prev.hash);
      if(shared&&!localLoses&&shared.id!==e.id){
        await planConflict(shared,await files.read(e.path));
        result='conflict';
      }
      if(localLoses&&prev.hash!==next.hash){
        await planConflict(prev,await files.read(e.path));
        result='conflict';
      }
      if(incomingLoses&&e.hash!==next.hash){
        await planConflict(known(e),bytes!);
        result='conflict';
      }
      if(copies.length)await before(!replace);
      if(replace){
        if(next.deleted){
          if(present==='file'&&prev){
            await before();
            await files.remove(e.path,prev.hash,!!localLoses||!!shared);
            result??='removed';
          }
        }else{
          const actual=present==='file'?await existingHash(files,e.path):null;
          const expected=prev&&!prev.deleted?prev.hash:null;
          if(actual!==next.hash){
            if(actual!==expected)throw Error('workspaceChanged');
            if(!winnerBytes)throw Error('missingStagedChange');
            await before();
            await files.write(e.path,winnerBytes,expected);
            result??='updated';
          }
        }
      }
      state.known[e.path]=next;
    }
  }
  finish(state,e);
  return result;
}

export async function applyDeferredRemovals(files:Files,state:State,ignore:(path:string)=>boolean,record:(outcome:Awaited<ReturnType<typeof apply>>)=>void,
  save:()=>Promise<void>,prepare?:Prepare,restore?:Restore){
  const pending=Object.values(state.deferredRemovals??{}).sort((a,b)=>b.path.length-a.path.length);
  for(const event of pending){
    if(ignore(event.path))continue;
    record(await apply(files,state,event,new Uint8Array(),prepare,restore));
    if(state.seen[event.id])await save();
  }
}
