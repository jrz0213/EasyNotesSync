import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { downloadDropboxFile } from '../src/dropbox-download';
import { FileStore } from '../src/file-io';
import { Storage, type StorageAdapter } from '../src/storage';
import { Transfers } from '../src/transfers';

const content = new TextEncoder().encode('hello world');
const metadata = { id: 'id:file', rev: 'abc123', size: content.length, oid: createHash('sha256').update(content).digest('hex') };
function store() {
  return { async download(_path: string, size: number, oid: string, part: (a: number, b: number) => Promise<Uint8Array>, progress: (n: number) => Promise<void>) {
    const parts = [await part(0, 5), await part(5, size)]; const bytes = Buffer.concat(parts);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), oid); await progress(size); return { size: bytes.length, oid };
  } } as unknown as FileStore;
}
const fetcher = (changes: { status?: number; rev?: string; range?: string } = {}) => (async (url: string | URL | Request, init?: RequestInit) => {
  assert.equal(String(url), 'https://content.dropboxapi.com/2/files/download'); assert.equal(init?.method, 'POST');
  const headers = new Headers(init?.headers), range = headers.get('range')!;
  assert.equal(headers.get('authorization'), 'Bearer token');
  assert.equal(JSON.parse(headers.get('dropbox-api-arg')!).path, 'rev:abc123');
  const match = /^bytes=(\d+)-(\d+)$/.exec(range)!; const start = Number(match[1]), end = Number(match[2]);
  return new Response(content.slice(start, end + 1), { status: changes.status ?? 206, headers: {
    'content-range': changes.range ?? `bytes ${start}-${end}/${content.length}`,
    'dropbox-api-result': JSON.stringify({ id: metadata.id, rev: changes.rev ?? metadata.rev, size: content.length }),
  } });
}) as typeof fetch;

test('Dropbox downloads fixed revision in bounded parts and verifies the complete hash', async () => {
  let progress = 0;
  const result = await downloadDropboxFile(store(), '.easy-github/staging/file', 'token', metadata, async () => {}, async n => { progress = n; }, fetcher());
  assert.equal(result.oid, metadata.oid); assert.equal(progress, content.length);
});

test('Dropbox can finish the current download range while paused and waits before fetching the next', async () => {
  const transfers = new Transfers(new Storage({} as StorageAdapter), () => {});
  let ranges = 0;
  let finishedRange!: () => void;
  const firstRange = new Promise<void>(resolve => { finishedRange = resolve; });
  const request = fetcher();
  const download = downloadDropboxFile(store(), '.easy-github/staging/file', 'token', metadata,
    () => transfers.wait(), async () => {}, async (...args) => {
      assert.equal(transfers.requests, 1);
      if (++ranges === 1) transfers.pause();
      return request(...args);
    }, async read => {
      const data = await transfers.network(read);
      if (ranges === 1) finishedRange();
      return data;
    });
  try {
    await Promise.race([firstRange, download]);
    assert.equal(transfers.requests, 0);
    assert.equal(ranges, 1);
  } finally { transfers.resume(); }
  assert.equal((await download).oid, metadata.oid);
  assert.equal(ranges, 2);
});

test('Dropbox rejects incorrect ranges, changed revisions and unsafe staging paths', async () => {
  await assert.rejects(downloadDropboxFile(store(), '.easy-github/staging/file', 'token', metadata, async () => {}, async () => {}, fetcher({ status: 200 })), /正确的下载分段/);
  await assert.rejects(downloadDropboxFile(store(), '.easy-github/staging/file', 'token', metadata, async () => {}, async () => {}, fetcher({ rev: 'changed' })), /版本已变化/);
  await assert.rejects(downloadDropboxFile(store(), '.easy-github/../note.md', 'token', metadata, async () => {}, async () => {}, fetcher()), /下载信息有误/);
});

test('Dropbox stages verified content through FileStore and rejects a bad hash', async () => {
  const files = new Map<string, Uint8Array>(), folders = new Set(['']);
  const adapter: StorageAdapter = {
    exists: async path => files.has(path) || folders.has(path),
    stat: async path => files.has(path) ? { type: 'file', size: files.get(path)!.length, mtime: 1, ctime: 1 }
      : folders.has(path) ? { type: 'folder', size: 0, mtime: 1, ctime: 1 } : null,
    list: async path => ({ files: [...files.keys()].filter(name => name.startsWith(path + '/') && !name.slice(path.length + 1).includes('/')),
      folders: [...folders].filter(name => name.startsWith(path + '/') && !name.slice(path.length + 1).includes('/')) }),
    readBinary: async path => files.get(path)!.slice().buffer,
    writeBinary: async (path, data) => { files.set(path, new Uint8Array(data)); },
    appendBinary: async (path, data) => { files.set(path, new Uint8Array(Buffer.concat([files.get(path)!, new Uint8Array(data)]))); },
    mkdir: async path => { folders.add(path); }, remove: async path => { files.delete(path); }, rmdir: async path => { folders.delete(path); },
    rename: async (from, to) => { const bytes = files.get(from); if (!bytes) throw new Error('missing'); files.set(to, bytes); files.delete(from); },
  };
  const local = new Storage(adapter), fileStore = new FileStore(local);
  const result = await downloadDropboxFile(fileStore, '.easy-github/staging/good', 'token', metadata, async () => {}, async () => {}, fetcher());
  assert.equal(result.oid, metadata.oid); assert.equal(await local.text('.easy-github/staging/good'), 'hello world');
  await assert.rejects(downloadDropboxFile(fileStore, '.easy-github/staging/bad', 'token', { ...metadata, oid: '0'.repeat(64) }, async () => {}, async () => {}, fetcher()), /校验失败/);
  assert.equal(await adapter.exists('.easy-github/staging/bad'), false);
  const empty = { ...metadata, size: 0, oid: createHash('sha256').update('').digest('hex') };
  const emptyFile = await downloadDropboxFile(fileStore, '.easy-github/staging/empty', 'token', empty,
    async () => {}, async () => {}, async () => { throw new Error('an empty file has no byte range'); });
  assert.equal(emptyFile.oid, empty.oid);
  assert.equal((await local.read('.easy-github/staging/empty')).length, 0);
});
