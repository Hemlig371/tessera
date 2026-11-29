/** A file revision keeps its original timestamp when another device materializes it.
 * An event may be replayed, even after a different file has reused the path.
 */
export interface FileRevision {
  id: string;
  hash: string;
  modifiedMs: number;
}
export type FileChange =
  | {kind: 'write'; base: string | null; revision: FileRevision}
  | {kind: 'remove'; base: string};
export type FileAction = 'apply' | 'ignore' | 'keep-local-copy' | 'keep-incoming-copy';

/** The caller verifies mail authentication and records each applied event ID
 * durably, including ignored deletes. Existing files are rechecked before apply.
 */
export function resolveFileChange(
  local: FileRevision | null, incoming: FileChange, alreadyApplied: boolean,
  deletedLocally: boolean
): FileAction {
  if (alreadyApplied) return 'ignore';
  if (incoming.kind === 'remove') {
    return local && local.id === incoming.base ? 'apply' : 'ignore';
  }
  const next = incoming.revision;
  if (!local) return deletedLocally && incoming.base !== null ? 'keep-incoming-copy' : 'apply';
  if (local.id === next.id || local.id === incoming.base) return 'apply';
  const incomingWins = next.modifiedMs > local.modifiedMs ||
    (next.modifiedMs === local.modifiedMs && next.id > local.id);
  if (local.hash === next.hash) return incomingWins ? 'apply' : 'ignore';
  return incomingWins ? 'keep-local-copy' : 'keep-incoming-copy';
}
