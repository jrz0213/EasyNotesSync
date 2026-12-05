import createHash from 'sha.js';
import { applyGitDelta } from './git-delta';

export interface DecodedPackObject { type: 'commit' | 'tree' | 'blob' | 'tag'; bytes: Uint8Array }
export interface PackBaseReader {
  offset(value: number): Promise<DecodedPackObject>;
  oid(value: string): Promise<DecodedPackObject>;
}

async function objectDigest(type: DecodedPackObject['type'], bytes: Uint8Array): Promise<string> {
  const header = new TextEncoder().encode(`${type} ${bytes.length}\0`);
  const subtle = globalThis.crypto?.subtle;
  if (bytes.length >= 256 * 1024 && subtle) {
    const input = new Uint8Array(header.length + bytes.length);
    input.set(header);
    input.set(bytes, header.length);
    try {
      const digest = new Uint8Array(await subtle.digest('SHA-1', input));
      return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
    } catch (error) {
      if (!(error instanceof Error && error.name === 'NotSupportedError')) throw error;
    }
  }
  return createHash('sha1').update(header).update(bytes).digest('hex');
}

/** Decode exactly one bounded pack entry and verify its final Git object ID. */
export async function decodePackEntry(entry: Uint8Array, offset: number, expectedOid: string,
  bases: PackBaseReader, maxBytes: number): Promise<DecodedPackObject> {
  return decodePackEntryStream(offset, offset + entry.length, expectedOid, bases, maxBytes,
    async (start, end) => entry.subarray(start - offset, end - offset));
}

/** Decode an entry through bounded range reads, including large compressed entries. */
export async function decodePackEntryStream(offset: number, end: number, expectedOid: string,
  bases: PackBaseReader, maxBytes: number, read: (start: number, end: number) => Promise<Uint8Array>): Promise<DecodedPackObject> {
  if (!/^[0-9a-f]{40}$/.test(expectedOid) || !Number.isSafeInteger(offset) || offset < 12 ||
      !Number.isSafeInteger(end) || end <= offset || !Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new Error('Git 对象参数无效');
  const firstEnd = end - offset <= 4096 ? end : offset + 64;
  const entry = await read(offset, firstEnd);
  if (entry.length !== firstEnd - offset) throw new Error('Git 对象数据不完整');
  let pos = 0;
  const byte = () => { if (pos >= entry.length) throw new Error('Git 对象数据不完整'); return entry[pos++]; };
  let c = byte(); const kind = (c >> 4) & 7; let size = c & 15, multiplier = 16;
  while (c & 128) {
    c = byte(); size += (c & 127) * multiplier; multiplier *= 128;
    if (!Number.isSafeInteger(size) || !Number.isSafeInteger(multiplier)) throw new Error('Git 对象大小无效');
  }
  if (size > maxBytes) throw new Error('Git 对象超过安全读取大小');
  let base: DecodedPackObject | undefined;
  if (kind === 6) {
    c = byte(); let distance = c & 127;
    while (c & 128) {
      c = byte(); distance = (distance + 1) * 128 + (c & 127);
      if (!Number.isSafeInteger(distance)) throw new Error('Git 增量偏移无效');
    }
    if (!distance || distance > offset - 12) throw new Error('Git 增量偏移无效');
    base = await bases.offset(offset - distance);
  } else if (kind === 7) {
    if (pos + 20 > entry.length) throw new Error('Git 对象数据不完整');
    const oid = [...entry.subarray(pos, pos + 20)].map(value => value.toString(16).padStart(2, '0')).join(''); pos += 20;
    base = await bases.oid(oid);
  }
  const types = { 1: 'commit', 2: 'tree', 3: 'blob', 4: 'tag' } as const;
  const type = base?.type ?? types[kind as keyof typeof types];
  if (!type) throw new Error('不支持的 Git 对象类型');
  let next = firstEnd;
  const input = new ReadableStream<Uint8Array>({
    start(controller) {
      if (pos < entry.length) controller.enqueue(entry.subarray(pos));
    },
    async pull(controller) {
      if (next >= end) { controller.close(); return; }
      const until = Math.min(next + 256 * 1024, end);
      try {
        const part = await read(next, until);
        if (part.length !== until - next) throw new Error('Git 对象数据不完整');
        next = until; controller.enqueue(part);
      } catch (error) { controller.error(error); }
    },
  });
  const decompressor = new DecompressionStream('deflate') as unknown as ReadableWritablePair<Uint8Array, Uint8Array>;
  const reader = input.pipeThrough(decompressor).getReader();
  const inflated = new Uint8Array(size); let written = 0;
  try {
    for (;;) {
      const part = await reader.read(); if (part.done) break;
      if (written + part.value.length > size) throw new Error('Git 对象解压长度错误');
      inflated.set(part.value, written); written += part.value.length;
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
  if (written !== size) throw new Error('Git 对象解压长度错误');
  const bytes = base ? applyGitDelta(base.bytes, inflated, maxBytes) : inflated;
  const digest = await objectDigest(type, bytes);
  if (digest !== expectedOid) throw new Error('Git 对象校验失败');
  return { type, bytes };
}
