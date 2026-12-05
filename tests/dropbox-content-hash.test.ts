import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { dropboxContentHash } from '../src/dropbox-content-hash';
import { DROPBOX_CHUNK } from '../src/dropbox-upload';
import type { FileSource } from '../src/file-io';
const digest = (data: Uint8Array) => createHash('sha256').update(data).digest();

test('Dropbox content hash matches the official block algorithm with bounded reads', async () => {
  for (const size of [0, 1, DROPBOX_CHUNK, DROPBOX_CHUNK + 17]) {
    const bytes = new Uint8Array(size).fill(42), oid = digest(bytes).toString('hex'); let largest = 0;
    const source: FileSource = { size, oid, sha1: '', read: async (a, b) => { largest = Math.max(largest, b - a); return bytes.slice(a, b); }, close: async () => {} };
    const hashes: Buffer[] = []; for (let offset = 0; offset < size; offset += DROPBOX_CHUNK) hashes.push(digest(bytes.subarray(offset, offset + DROPBOX_CHUNK)));
    assert.equal(await dropboxContentHash(source), digest(Buffer.concat(hashes)).toString('hex'));
    assert.ok(largest <= DROPBOX_CHUNK);
  }
});

test('Dropbox content hash refuses changed and truncated input', async () => {
  const bytes = new Uint8Array([1, 2, 3]);
  const source: FileSource = { size: bytes.length, oid: '0'.repeat(64), sha1: '', read: async () => bytes, close: async () => {} };
  await assert.rejects(dropboxContentHash(source), /校验失败/);
  source.oid = digest(bytes).toString('hex'); source.read = async () => bytes.slice(0, 2);
  await assert.rejects(dropboxContentHash(source), /发生变化/);
});
