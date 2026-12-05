import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { privateUploadSnapshot } from '../src/private-upload';
import { Transfers } from '../src/transfers';
import type { Storage } from '../src/storage';

function temporaryStorage(quota = 1000) {
  const files = new Map<string, Blob>();
  const directory = {
    async *entries() { for (const name of files.keys()) yield [name, { kind: 'file' }] as const; },
    async getFileHandle(name: string) {
      const parts: ArrayBuffer[] = [];
      return {
        async createWritable() { return {
          async write(bytes: Uint8Array) { parts.push(new Uint8Array(bytes).buffer); },
          async close() { files.set(name, new Blob(parts)); },
          async abort() {},
        }; },
        async getFile() { return files.get(name)!; },
      };
    },
    async removeEntry(name: string) { files.delete(name); },
  };
  return { files, storage: { async getDirectory() { return directory; }, async estimate() { return { quota, usage: 0 }; } } as unknown as Pick<StorageManager, 'getDirectory' | 'estimate'> };
}

test('private upload snapshot remains unchanged when the selected source changes', async () => {
  const { storage, files } = temporaryStorage(); let current = new Uint8Array([1, 2, 3]);
  const selected = { size: current.length, slice: (start: number, end: number) => new Blob([current.slice(start, end)]) } as Blob;
  const oid = createHash('sha256').update(current).digest('hex');
  const progress: number[] = [];
  const snapshot = await privateUploadSnapshot(selected, oid, async () => {}, storage, undefined, async n => { progress.push(n); });
  current = new Uint8Array([3, 2, 1]);
  assert.deepEqual([...new Uint8Array(await snapshot.file.arrayBuffer())], [1, 2, 3]);
  assert.deepEqual(progress, [3]);
  assert.equal(files.size, 1); await snapshot.cleanup(); assert.equal(files.size, 0);
});

test('private upload snapshot can copy a file source in bounded chunks without a picker', async () => {
  const data = temporaryStorage(10 * 1048576); const bytes = new Uint8Array(4 * 1048576 + 7).fill(3);
  const oid = createHash('sha256').update(bytes).digest('hex'); const ranges: number[] = [];
  const source = { oid, size: bytes.length, sha1: '', close: async () => {}, read: async (start: number, end: number) => {
    ranges.push(end - start); return bytes.slice(start, end);
  } };
  const snapshot = await privateUploadSnapshot(source, oid, async () => {}, data.storage);
  assert.deepEqual(ranges, [4 * 1048576, 7]); assert.equal(snapshot.file.size, bytes.length);
  await snapshot.cleanup(); assert.equal(data.files.size, 0);
});

test('copy phase progress is not reported as uploaded bytes', async () => {
  const storage = { json: async () => [], atomicJson: async () => {} } as unknown as Storage;
  const transfers = new Transfers(storage, () => {});
  await transfers.run('test', 'large.bin', 100, async progress => {
    await progress(0, { phase: '复制并校验', loaded: 100, total: 100, phaseOnly: true });
    let row = (await transfers.list())[0]; assert.equal(row.completedBytes, undefined); assert.equal(row.loaded, 100);
    await progress(0, { phase: '上传中', phaseOnly: true });
    row = (await transfers.list())[0]; assert.equal(row.phase, '上传中'); assert.equal(row.total, undefined); assert.equal(row.completedBytes, undefined);
  });
});

test('orphan cleanup respects active cross-window locks and unrelated files', async () => {
  const data = temporaryStorage(); const held = new Set<string>();
  const locks = { async request(name: string, options: unknown, callback?: (lock: object | null) => Promise<unknown>) {
    const fn = typeof options === 'function' ? options as (lock: object | null) => Promise<unknown> : callback!;
    if (held.has(name)) return fn(null);
    held.add(name); try { return await fn({ name }); } finally { held.delete(name); }
  } } as unknown as LockManager;
  const selected = new Blob([new Uint8Array([1, 2, 3])]);
  const oid = createHash('sha256').update(new Uint8Array([1, 2, 3])).digest('hex');
  const first = await privateUploadSnapshot(selected, oid, async () => {}, data.storage, locks);
  const active = [...data.files.keys()][0];
  const orphan = 'easy-github-upload-12345678-1234-4123-8123-123456789abc';
  data.files.set(orphan, new Blob(['old'])); data.files.set('unrelated-file', new Blob(['keep']));
  const second = await privateUploadSnapshot(selected, oid, async () => {}, data.storage, locks);
  assert.equal(data.files.has(active), true); assert.equal(data.files.has(orphan), false); assert.equal(data.files.has('unrelated-file'), true);
  await first.cleanup(); await second.cleanup(); assert.deepEqual([...data.files.keys()], ['unrelated-file']);
});

test('private upload snapshot removes incomplete data on mismatch and rejects insufficient quota', async () => {
  const data = temporaryStorage(); const selected = new Blob([new Uint8Array([1, 2, 3])]);
  await assert.rejects(privateUploadSnapshot(selected, 'a'.repeat(64), async () => {}, data.storage), /不同/);
  assert.equal(data.files.size, 0);
  await assert.rejects(privateUploadSnapshot(selected, 'a'.repeat(64), async () => {}, temporaryStorage(1).storage), /空间不足/);
});

test('changing a selected file during the copy aborts and removes its partial snapshot', async () => {
  const data = temporaryStorage(10 * 1048576); const current = new Uint8Array(4 * 1048576 + 1).fill(1);
  const oid = createHash('sha256').update(current).digest('hex');
  const selected = { size: current.length, slice: (start: number, end: number) => new Blob([current.slice(start, end)]) } as Blob;
  let checks = 0;
  await assert.rejects(privateUploadSnapshot(selected, oid, async () => { if (++checks === 2) current[current.length - 1] = 2; }, data.storage), /不同/);
  assert.equal(data.files.size, 0);
});
