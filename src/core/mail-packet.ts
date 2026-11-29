// Only ciphertext and a protocol prefix leave this module for the mail transport.
const encoder = new TextEncoder();
const batchMagic = encoder.encode('TESSERA3');
const legacyMagic = encoder.encode('TESSERA2');
const ivSize = 12;
const legacyPacketLimit = 512 * 1024;
export const packetLimit = 4 * 1024 * 1024;

export async function importWorkspaceKey(raw: Uint8Array<ArrayBuffer>) {
  if (raw.length !== 32) throw new Error('Invalid workspace key');
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

export async function sealPacket(key: CryptoKey, bytes: Uint8Array<ArrayBuffer>) {
  if (bytes.length > packetLimit) throw new Error('Packet too large');
  const compressed = await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
  const useGzip = compressed.byteLength < bytes.length;
  const payload = new Uint8Array(1 + (useGzip ? compressed.byteLength : bytes.length));
  payload[0] = Number(useGzip);
  payload.set(useGzip ? new Uint8Array(compressed) : bytes, 1);
  const iv = crypto.getRandomValues(new Uint8Array(ivSize));
  const ciphertext = await crypto.subtle.encrypt({name:'AES-GCM', iv, additionalData:batchMagic}, key, payload);
  const wire = new Uint8Array(batchMagic.length + ivSize + ciphertext.byteLength);
  wire.set(batchMagic);
  wire.set(iv, batchMagic.length);
  wire.set(new Uint8Array(ciphertext), batchMagic.length + ivSize);
  return wire;
}

export async function openPacket(key: CryptoKey, wire: Uint8Array<ArrayBuffer>, legacy=false): Promise<Uint8Array<ArrayBuffer>> {
  const limit = legacy ? legacyPacketLimit : packetLimit;
  const magic = legacy ? legacyMagic : batchMagic;
  const start = magic.length + ivSize;
  if (wire.length < start + 17 || wire.length > start + limit + 17 ||
      !magic.every((byte, i) => wire[i] === byte)) throw new Error('Invalid packet');
  const decrypted = new Uint8Array(await crypto.subtle.decrypt({
    name:'AES-GCM', iv:wire.slice(magic.length,start), additionalData:magic
  }, key, wire.slice(start)));
  if (decrypted[0] === 0) return decrypted.slice(1);
  if (decrypted[0] !== 1) throw new Error('Invalid compression');
  const reader = new Blob([decrypted.subarray(1)]).stream().pipeThrough(new DecompressionStream('gzip')).getReader();
  const parts: Uint8Array[] = [];
  let length = 0;
  while (true) {
    const item = await reader.read();
    if (item.done) break;
    length += item.value.length;
    if (length > limit) {
      await reader.cancel();
      throw new Error('Expanded packet too large');
    }
    parts.push(item.value);
  }
  const result = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) { result.set(part,offset); offset += part.length; }
  return result;
}
