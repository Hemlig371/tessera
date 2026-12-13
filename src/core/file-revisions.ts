/** A file revision keeps its original timestamp when another device materializes it.
 * An event may be replayed, even after a different file has reused the path.
 */
export interface FileRevision {
  id: string;
  hash: string;
  modifiedMs: number;
}
type Revision=FileRevision & {deleted:boolean;dir:boolean};
export type FileAction='apply'|'ignore'|'keep-local-copy'|'keep-incoming-copy';

export function resolveFileChange(local:Revision|null,next:Revision,sequential:boolean):FileAction{
  if(!local||sequential||local.id===next.id)return 'apply';
  const wins=next.modifiedMs>local.modifiedMs||
    (next.modifiedMs===local.modifiedMs&&next.id>local.id);
  if(local.hash===next.hash)return wins?'apply':'ignore';
  if(wins)return local.deleted||local.dir?'apply':'keep-local-copy';
  return next.deleted?'ignore':'keep-incoming-copy';
}
