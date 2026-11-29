// Invitations are shared directly between trusted devices.
export function parseSyncInvitation(value: string): Uint8Array<ArrayBuffer> {
  const prefix = 'tessera-workspace:1:';
  if (!value.startsWith(prefix)) throw new Error('invalidSyncInvitation');
  const encoded = value.slice(prefix.length);
  if (!/^[A-Za-z0-9+/]{43}=$/.test(encoded)) throw new Error('invalidSyncInvitation');
  const raw = atob(encoded);
  if (raw.length !== 32 || btoa(raw) !== encoded) throw new Error('invalidSyncInvitation');
  return Uint8Array.from(raw, ch => ch.charCodeAt(0));
}
