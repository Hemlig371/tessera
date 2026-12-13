// Only ciphertext and a protocol prefix leave this module for the mail transport.
const encoder = new TextEncoder();
const ivSize = 12;
export const mailFormats = [2,3,4,5] as const;
export type MailFormat = typeof mailFormats[number];
export const currentMailFormat = 5;
const limits = {2:512*1024,3:4*1024*1024,4:7*1024*1024,5:32*1024*1024};
export const packetLimit = limits[currentMailFormat];
export class InvalidMailPacket extends Error {}

export async function importWorkspaceKey(raw: Uint8Array<ArrayBuffer>) {
  if (raw.length !== 32) throw new Error('Invalid workspace key');
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

const currentMagic = encoder.encode('TESSERA'+currentMailFormat);
const tagSize = 16;
export const wireOverhead = currentMagic.length + ivSize + tagSize + 1;

type Bytes = Uint8Array<ArrayBuffer>;

function chunks(segments: readonly Bytes[]) {
  let index = 0, position = 0;
  return new ReadableStream<Bytes>({
    pull(controller) {
      while (index < segments.length) {
        const bytes = segments[index]!;
        if (position < bytes.length) {
          // Bound each write even when a probe is cancelled early.
          const end = Math.min(position + 64 * 1024, bytes.length);
          controller.enqueue(bytes.subarray(position, end));
          position = end;
          return;
        }
        index++;
        position = 0;
      }
      controller.close();
    }
  });
}

export function preparePacket(bytes: Bytes, maxBody = packetLimit) {
  return prepareSegments([bytes], maxBody);
}

export async function prepareSegments(segments: readonly Bytes[], maxBody: number) {
  const size = segments.reduce((n, segment) => n + segment.length, 0);
  if (size > packetLimit) throw new Error('Packet too large');
  const gzipLimit = Math.min(maxBody, size - 1);
  if (gzipLimit >= 0) {
    const reader = chunks(segments).pipeThrough(new CompressionStream('gzip')).getReader();
    const parts: Uint8Array[] = [];
    let length = 0;
    for (;;) {
      const item = await reader.read();
      if (item.done) {
        const payload = new Uint8Array(1 + length);
        payload[0] = 1;
        let offset = 1;
        for (const part of parts) {
          payload.set(part, offset);
          offset += part.length;
        }
        return payload;
      }
      length += item.value.length;
      // Emitted bytes cannot shrink, even if the remaining input compresses well.
      if (length > gzipLimit) {
        await reader.cancel();
        break;
      }
      parts.push(item.value);
    }
  }
  if (size > maxBody) return;
  const payload = new Uint8Array(1 + size);
  let offset = 1;
  for (const segment of segments) {
    payload.set(segment, offset);
    offset += segment.length;
  }
  return payload;
}

export async function sealPacket(key: CryptoKey, bytes: Uint8Array<ArrayBuffer>) {
  const payload = await preparePacket(bytes);
  if (!payload) throw new Error('Packet too large');
  return encryptPacket(key, payload);
}

export async function encryptPacket(key: CryptoKey, payload: Uint8Array<ArrayBuffer>) {
  const magic = currentMagic;
  const iv = crypto.getRandomValues(new Uint8Array(ivSize));
  const ciphertext = await crypto.subtle.encrypt({name:'AES-GCM', iv, additionalData:magic}, key, payload);
  const wire = new Uint8Array(magic.length + ivSize + ciphertext.byteLength);
  wire.set(magic);
  wire.set(iv, magic.length);
  wire.set(new Uint8Array(ciphertext), magic.length + ivSize);
  return wire;
}

export async function openPacket(key: CryptoKey, wire: Uint8Array<ArrayBuffer>, format:MailFormat=currentMailFormat): Promise<Uint8Array<ArrayBuffer>> {
  const limit = limits[format];
  const magic = encoder.encode('TESSERA'+format);
  const start = magic.length + ivSize;
  if (wire.length < start + 17 || wire.length > start + limit + 17 ||
      !magic.every((byte, i) => wire[i] === byte)) throw new InvalidMailPacket('Invalid packet');
  const decrypted = new Uint8Array(await crypto.subtle.decrypt({
    name:'AES-GCM', iv:wire.subarray(magic.length,start), additionalData:magic
  }, key, wire.subarray(start)));
  if (decrypted[0] === 0) return decrypted.subarray(1);
  if (decrypted[0] !== 1) throw new InvalidMailPacket('Invalid compression');
  const reader = chunks([decrypted.subarray(1)]).pipeThrough(new DecompressionStream('gzip')).getReader();
  const parts: Uint8Array[] = [];
  let length = 0;
  while (true) {
    const item = await reader.read().catch(error => {
      if (error instanceof TypeError) throw new InvalidMailPacket('Invalid compression', {cause:error});
      throw error;
    });
    if (item.done) break;
    length += item.value.length;
    if (length > limit) {
      await reader.cancel();
      throw new InvalidMailPacket('Expanded packet too large');
    }
    parts.push(item.value);
  }
  const result = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) { result.set(part,offset); offset += part.length; }
  return result;
}
