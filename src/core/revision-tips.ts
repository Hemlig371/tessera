import type {Operation,State} from './folder-sync';
import type {FileRevision} from './file-revisions';

export type Tip=FileRevision & {
  dir:boolean;deleted:boolean;
  origin?:Pick<Operation,'base'|'device'|'supersedes'>;
  source?:string;
  mail?:{validity:string;uids:number[]};
};
export type Known=Tip & {
  replacing?:boolean;
  others?:Tip[];
  missing?:string[];
  retired?:boolean;
};

export function known(e:Operation):Tip{
  return {id:e.id,hash:e.hash,modifiedMs:e.time,deleted:e.op==='remove'||e.op==='rmdir',dir:e.op==='dir'||e.op==='rmdir',
    origin:{base:e.base,device:e.device,supersedes:e.supersedes}};
}

export function tip(k:Known):Tip{
  const {id,hash,modifiedMs,dir,deleted,origin}=k;
  return {id,hash,modifiedMs,dir,deleted,origin};
}

export function newer(a:Tip,b:Tip){
  return a.modifiedMs>b.modifiedMs||(a.modifiedMs===b.modifiedMs&&a.id>b.id);
}

// A received parent can close a gap and invalidate another tip even when
// the parent itself must never be materialized.
export function advance(prev:Known|undefined,e:Operation,seen:State['seen']){
  const incoming=known(e);
  if(!prev?.others&&!prev?.missing&&!prev?.retired&&e.base===(prev?.id??null))
    return {next:incoming as Known,ancestor:false};
  const parents=new Set(e.supersedes);
  if(e.base)parents.add(e.base);
  const missing=new Set(prev?.missing);
  const ancestor=missing.delete(e.id)||prev?.origin?.base===e.id||!!prev?.origin?.supersedes?.includes(e.id);
  const tips=(prev?.others??[]).filter(t=>!parents.has(t.id)&&t.id!==e.id);
  if(prev&&!prev.retired&&!parents.has(prev.id)&&prev.id!==e.id)tips.push(tip(prev));
  if(e.base&&e.id!==prev?.id&&e.base!==prev?.id&&!seen[e.base]&&!prev?.others?.some(t=>t.id===e.base))missing.add(e.base);
  if(!ancestor)tips.push(incoming);
  if(!tips.length)throw Error('invalidPacket');
  const winner=tips.reduce((a,b)=>newer(a,b)?a:b);
  const next:Known={...winner};
  const others=tips.filter(t=>t!==winner).map(t=>({...t}));
  if(others.length)next.others=others;
  if(missing.size)next.missing=[...missing];
  return {next,ancestor};
}

// A local edit is already on disk. Commit its SMTP receipt before attempting
// a second filesystem transaction to promote a previously losing tip.
export function published(prev:Known|undefined,e:Operation):Known{
  if(prev?.id===e.id)return prev;
  const next:Known=known(e);
  if(!prev||prev.dir||next.dir)return next;
  if(prev.missing)next.missing=prev.missing;
  const others=prev.others?.filter(t=>t.id!==e.base&&!e.supersedes?.includes(t.id));
  if(others?.length)next.others=others;
  return next;
}
