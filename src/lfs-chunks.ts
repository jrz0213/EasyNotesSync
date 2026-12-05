import createHash from 'sha.js';
import { FILE_CHUNK, type FileSource, type FileStore } from './file-io';
import { parsePointer, pointerBytes } from './lfs';

const magic = 'easy-git-lfs-chunks/v1\n';
const maxParts = 200000;
const maxManifestBytes = 32 * 1048576;
const validOid = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
export interface LfsChunks { size: number; oid: string; chunkSize: number; parts: { oid: string; size: number }[] }

function validate(value: unknown): LfsChunks {
  const data = value as Partial<LfsChunks> | null;
  if (!data || typeof data !== 'object' || !Number.isSafeInteger(data.size) || data.size! < 0 || !validOid(data.oid)
    || !Number.isSafeInteger(data.chunkSize) || data.chunkSize! < 1 || data.chunkSize! > FILE_CHUNK || !Array.isArray(data.parts)
    || data.parts.length > maxParts || data.parts.length !== Math.ceil(data.size! / data.chunkSize!)) throw new Error('附件分片记录有误');
  for (let index = 0; index < data.parts.length; index++) {
    const part = data.parts[index];
    if (!part || !validOid(part.oid) || part.size !== Math.min(data.chunkSize!, data.size! - index * data.chunkSize!))
      throw new Error('附件分片记录有误');
  }
  return data as LfsChunks;
}

/** Returns null for ordinary files; a corrupt marked manifest is an error. */
export function parseLfsChunks(bytes: Uint8Array): LfsChunks | null {
  const prefix = new TextEncoder().encode(magic);
  if (bytes.length < prefix.length || !prefix.every((byte, index) => bytes[index] === byte)) return null;
  if (bytes.length > maxManifestBytes) throw new Error('附件分片记录过大');
  try { return validate(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(prefix.length)))); }
  catch { throw new Error('附件分片记录有误'); }
}

/** Write parts to a private cache; publish the returned manifest only after success. */
export async function splitLfsObject(source: FileSource, put: (oid: string, bytes: Uint8Array) => Promise<void>,
  checkpoint: () => Promise<void> = async () => {}, chunkSize = FILE_CHUNK): Promise<Uint8Array> {
  if (!Number.isSafeInteger(source.size) || source.size < 0 || !validOid(source.oid) || !Number.isSafeInteger(chunkSize)
    || chunkSize < 1 || chunkSize > FILE_CHUNK || Math.ceil(source.size / chunkSize) > maxParts) throw new Error('附件分片参数有误');
  const whole = createHash('sha256'); const parts: LfsChunks['parts'] = [];
  for (let start = 0; start < source.size; start += chunkSize) {
    await checkpoint(); const end = Math.min(start + chunkSize, source.size);
    const bytes = await source.read(start, end);
    if (bytes.length !== end - start) throw new Error('附件读取长度变化，请重试');
    whole.update(bytes); const oid = createHash('sha256').update(bytes).digest('hex');
    await put(oid, new Uint8Array(bytes)); parts.push({ oid, size: bytes.length });
  }
  if (whole.digest('hex') !== source.oid) throw new Error('附件内容发生变化，校验失败');
  return new TextEncoder().encode(magic + JSON.stringify({ size: source.size, oid: source.oid, chunkSize, parts }));
}

/** The caller must supply a temporary destination and install only after this returns. */
export async function assembleLfsChunks(manifest: LfsChunks, get: (oid: string, size: number) => Promise<Uint8Array>,
  write: (bytes: Uint8Array) => Promise<void>, checkpoint: () => Promise<void> = async () => {}): Promise<void> {
  const data = validate(manifest); const whole = createHash('sha256');
  for (const part of data.parts) {
    await checkpoint(); const bytes = await get(part.oid, part.size);
    if (bytes.length !== part.size || createHash('sha256').update(bytes).digest('hex') !== part.oid) throw new Error('附件分片校验失败');
    whole.update(bytes); await write(bytes);
  }
  if (whole.digest('hex') !== data.oid) throw new Error('附件完整内容校验失败');
}

/** Keep each part reachable from Git history through a standard LFS pointer. */
export function lfsChunkPins(manifest: LfsChunks): Map<string, Uint8Array> {
  const data = validate(manifest); const result = new Map<string, Uint8Array>();
  for (const part of data.parts) {
    const path = `.easy-github/lfs-pins/v1/${part.oid}`;
    const existing = result.get(path);
    if (existing && parsePointer(existing)?.size !== part.size) throw new Error('附件分片引用冲突');
    result.set(path, pointerBytes(part));
  }
  return result;
}

/** Validate pointers from the selected Git version, never from another version. */
export async function verifyLfsChunkPins(manifest: LfsChunks, read: (path: string) => Promise<Uint8Array | null>): Promise<void> {
  for (const [path, expected] of lfsChunkPins(manifest)) {
    const actual = await read(path); const wanted = parsePointer(expected); const found = actual && parsePointer(actual);
    if (!wanted || !found || wanted.oid !== found.oid || wanted.size !== found.size) throw new Error('附件分片引用缺失或损坏');
  }
}

/** Download to a resumable private staging area; the caller installs the verified result. */
export async function downloadChunkedLfs(store: FileStore, manifest: LfsChunks,
  readPin: (path: string) => Promise<Uint8Array | null>, getPart: (oid: string, size: number) => Promise<Uint8Array>,
  progress: (completed: number) => Promise<void> = async () => {}) {
  const data = validate(manifest);
  if (data.chunkSize !== FILE_CHUNK) throw new Error('附件分片大小不受支持');
  await verifyLfsChunkPins(data, readPin);
  return store.download(`.easy-github/lfs-assembled/${data.oid}`, data.size, data.oid, async (start, end) => {
    const part = data.parts[start / FILE_CHUNK];
    if (!part || part.size !== end - start) throw new Error('附件分片记录有误');
    const bytes = await getPart(part.oid, part.size);
    if (bytes.length !== part.size || createHash('sha256').update(bytes).digest('hex') !== part.oid) throw new Error('附件分片校验失败');
    return bytes;
  }, progress);
}
