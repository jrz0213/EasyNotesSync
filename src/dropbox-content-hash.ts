import createHash from 'sha.js';
import { Buffer } from 'buffer';
import type { FileSource } from './file-io';
export const DROPBOX_CHUNK = 4 * 1048576;

/** Dropbox hashes each 4 MiB block, then hashes the binary block hashes. */
export async function dropboxContentHash(source: FileSource, checkpoint: () => Promise<void> = async () => {},
  onBlock?: (start: number, end: number, bytes: Uint8Array) => Promise<void>) {
  if (!Number.isSafeInteger(source.size) || source.size < 0 || !/^[a-f0-9]{64}$/.test(source.oid)) throw new Error('Dropbox 文件信息有误');
  const expectedSize = source.size, expectedOid = source.oid;
  const whole = createHash('sha256'), blocks = createHash('sha256');
  let lastYield = performance.now();
  for (let start = 0; start < expectedSize; start += DROPBOX_CHUNK) {
    await checkpoint();
    if (source.size !== expectedSize || source.oid !== expectedOid) throw new Error('Dropbox 文件在校验期间发生变化');
    const end = Math.min(start + DROPBOX_CHUNK, expectedSize), bytes = await source.read(start, end);
    await checkpoint();
    if (bytes.length !== end - start || source.size !== expectedSize || source.oid !== expectedOid) throw new Error('Dropbox 文件在校验期间发生变化');
    // For a single block the whole-file digest is also its block digest.
    const block = expectedSize > DROPBOX_CHUNK ? createHash('sha256') : undefined;
    for (let offset = 0; offset < bytes.length; offset += 128 * 1024) {
      const slice = bytes.subarray(offset, offset + 128 * 1024);
      whole.update(slice); block?.update(slice);
      if (performance.now() - lastYield >= 12) {
        await new Promise<void>(resolve => setTimeout(resolve, 0));
        await checkpoint();
        lastYield = performance.now();
      }
    }
    if (block) blocks.update(Buffer.from(block.digest('hex'), 'hex'));
    if (onBlock) await onBlock(start, end, bytes);
  }
  await checkpoint();
  const wholeDigest = whole.digest('hex');
  if (source.size !== expectedSize || source.oid !== expectedOid || wholeDigest !== expectedOid) throw new Error('Dropbox 文件校验失败');
  if (expectedSize > 0 && expectedSize <= DROPBOX_CHUNK) blocks.update(Buffer.from(wholeDigest, 'hex'));
  return blocks.digest('hex');
}
