import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { browserLfsUpload, desktopLfsUpload, MAX_BROWSER_LFS_UPLOAD } from '../src/lfs-upload';
import { createHash } from 'node:crypto';
import { FILE_CHUNK, type FileSource } from '../src/file-io';
import { Lfs, pointerBytes } from '../src/lfs';
import type { Storage } from '../src/storage';

function fixture(status = 200) {
  const writes: number[] = []; let options: any;
  const https = { request(_url: string, value: unknown, callback: (response: any) => void) {
    options = value;
    const request = new EventEmitter() as any;
    request.setTimeout = () => request;
    request.write = (chunk: Uint8Array, done: (error?: Error) => void) => { writes.push(chunk.length); queueMicrotask(() => done()); return true; };
    request.end = () => { const response = new EventEmitter() as any; response.statusCode = status; response.resume = () => {};
      callback(response); queueMicrotask(() => response.emit('end')); };
    request.destroy = () => request;
    return request;
  } } as unknown as typeof import('node:https');
  return { https, writes, options: () => options };
}

function source(size: number): FileSource {
  return { size, oid: '', sha1: '', read: async (start, end) => new Uint8Array(end - start), close: async () => {} };
}

test('disabled mobile LFS never sends or reads an attachment and leaves ordinary bytes alone', async () => {
  let accesses = 0;
  const storage = { adapter: { exists: async () => { accesses++; return false; } }, read: async () => { accesses++; throw new Error('unexpected'); } } as unknown as Storage;
  const lfs = new Lfs(storage, async () => { accesses++; throw new Error('unexpected network'); }, () => 'example/notes', () => 'token', () => {});
  lfs.transfersEnabled = false;
  const pointer = { oid: 'a'.repeat(64), size: 100 };
  await lfs.upload([]);
  await assert.rejects(lfs.upload([pointer]), /移动设备已停用/);
  await assert.rejects(lfs.batch('download', [pointer]), /移动设备已停用/);
  await assert.rejects(lfs.downloadToCache(pointer), /移动设备已停用/);
  await assert.rejects(lfs.smudge(pointerBytes(pointer)), /移动设备已停用/);
  const plain = new Uint8Array([1, 2]); assert.equal(await lfs.smudge(plain), plain);
  assert.equal(accesses, 0);
});

test('desktop LFS upload reads bounded chunks and sends the exact object length', async () => {
  const mock = fixture(); const progress: number[] = []; const size = 10 * FILE_CHUNK + 7;
  await desktopLfsUpload(mock.https)('https://example.test/object', { 'X-Signature': 'signed' }, source(size), async count => { progress.push(count); });
  assert.equal(mock.options().headers['Content-Length'], String(size));
  assert.equal(mock.options().headers['X-Signature'], 'signed');
  assert.equal(mock.writes.reduce((a, b) => a + b, 0), size);
  assert.ok(mock.writes.every(length => length <= FILE_CHUNK));
  assert.equal(progress.at(-1), size);
});

test('desktop LFS upload rejects invalid URLs, lengths and server failures', async () => {
  const mock = fixture(403); const upload = desktopLfsUpload(mock.https); const data = source(3);
  await assert.rejects(upload('http://example.test/object', {}, data, async () => {}), /HTTPS/);
  await assert.rejects(upload('https://example.test/object', { 'content-length': '4' }, data, async () => {}), /长度/);
  await assert.rejects(upload('https://example.test/object', {}, data, async () => {}), /403/);
});

test('browser LFS upload verifies the Blob and sends only permitted headers', async () => {
  const bytes = new Uint8Array([0, 1, 2, 3, 255]);
  const data = { ...source(bytes.length), oid: createHash('sha256').update(bytes).digest('hex') };
  const requests: { url: string; init?: RequestInit }[] = [];
  const fakeFetch = (async (url: string, init?: RequestInit) => {
    requests.push({ url, init });
    return url.startsWith('https:') ? new Response('ok') : new Response(new Blob([bytes]));
  }) as typeof fetch;
  const progress: number[] = []; const phases: (string | undefined)[] = [];
  const upload = browserLfsUpload(oid => `resource://${oid}`, async () => {}, () => false, () => false, fakeFetch);
  await upload('https://example.test/object', { 'Content-Length': String(bytes.length), 'X-Signature': 'signed' }, data, async (n, detail) => { progress.push(n); phases.push(detail?.phase); });
  const sent = requests[1].init!;
  assert.equal(sent.method, 'PUT'); assert.equal(sent.redirect, 'error'); assert.equal(sent.credentials, 'omit');
  assert.equal((sent.headers as Record<string, string>)['Content-Length'], undefined);
  assert.equal((sent.headers as Record<string, string>)['X-Signature'], 'signed');
  assert.deepEqual([...new Uint8Array(await (sent.body as Blob).arrayBuffer())], [...bytes]);
  assert.deepEqual(progress, [0, bytes.length]); assert.equal(phases[0], '上传中');
  await assert.rejects(upload('https://example.test/object', { 'Host': 'bad' }, data, async () => {}), /请求头/);
});

test('browser LFS upload does not send a damaged or unexpected cached object', async () => {
  let uploads = 0; const bytes = new Uint8Array([1, 2, 3]);
  const fakeFetch = (async (url: string) => { if (url.startsWith('https:')) uploads++; return new Response(new Blob([bytes])); }) as typeof fetch;
  const upload = browserLfsUpload(() => 'resource://file', async () => {}, () => false, () => false, fakeFetch);
  const data = { ...source(3), oid: createHash('sha256').update(new Uint8Array([3, 2, 1])).digest('hex') };
  await assert.rejects(upload('https://example.test/object', {}, data, async () => {}), /校验失败/);
  assert.equal(uploads, 0);
});

test('browser LFS upload refuses a missing original when no selector is available', async () => {
  let reads = 0;
  const fakeFetch = (async () => { reads++; throw new Error('unexpected read'); }) as typeof fetch;
  const upload = browserLfsUpload(() => 'resource://file', async () => {}, () => false, () => false, fakeFetch);
  await assert.rejects(upload('https://example.test/object', {}, { ...source(MAX_BROWSER_LFS_UPLOAD + 1), oid: 'a'.repeat(64), requiresSelection: true }, async () => {}), /缺少/);
  assert.equal(reads, 0);
});

test('browser LFS upload asks for a large original and rejects a wrong selection', async () => {
  let selections = 0; let requests = 0;
  const fakeFetch = (async () => { requests++; throw new Error('unexpected request'); }) as typeof fetch;
  const upload = browserLfsUpload(() => 'resource://file', async () => {}, () => false, () => false, fakeFetch,
    async () => { selections++; return new Blob([new Uint8Array([1])]); });
  await assert.rejects(upload('https://example.test/object', {}, { ...source(MAX_BROWSER_LFS_UPLOAD + 1), oid: 'a'.repeat(64), requiresSelection: true }, async () => {}), /大小/);
  assert.equal(selections, 1); assert.equal(requests, 0);
});

test('LFS checks the mobile limit before taking a local file snapshot', async () => {
  let reads = 0; let uploads = 0;
  const storage = { adapter: { stat: async () => null, openRead: async function* () { reads++; yield new Uint8Array(); } } } as unknown as Storage;
  const pointer = { oid: 'a'.repeat(64), size: MAX_BROWSER_LFS_UPLOAD + 1 };
  const lfs = new Lfs(storage, async () => { throw new Error('unexpected request'); }, () => 'example/notes', () => 'token', () => {});
  lfs.batch = async () => [{ ...pointer, actions: { upload: { href: 'https://example.test/object' } } }];
  lfs.maximumStreamSize = MAX_BROWSER_LFS_UPLOAD;
  lfs.uploadFile = async () => { uploads++; };
  await assert.rejects(lfs.upload([pointer]), /256 MiB/);
  assert.equal(reads, 0); assert.equal(uploads, 0);
});

test('LFS respects the device buffer limit before reading a large upload', async () => {
  let reads = 0;
  const storage = { adapter: { exists: async () => true }, read: async () => { reads++; return new Uint8Array(); } } as unknown as Storage;
  const pointer = { oid: 'b'.repeat(64), size: 17 * 1048576 };
  const lfs = new Lfs(storage, async () => { throw new Error('unexpected request'); }, () => 'example/notes', () => 'token', () => {});
  lfs.batch = async () => [{ ...pointer, actions: { upload: { href: 'https://example.test/object' } } }];
  lfs.maximumBufferedObject = 16 * 1048576;
  await assert.rejects(lfs.upload([pointer]), /16 MiB/);
  assert.equal(reads, 0);
});

test('LFS routes large mobile objects to a selected original without reading the cache', async () => {
  let reads = 0; let chosen = 0; let verified = false;
  const storage = { adapter: { stat: async () => null, openRead: async function* () { reads++; yield new Uint8Array(); } } } as unknown as Storage;
  const pointer = { oid: 'a'.repeat(64), size: MAX_BROWSER_LFS_UPLOAD + 1 };
  const lfs = new Lfs(storage, async (_url, method) => { verified = method === 'POST'; return { status: 200, headers: {}, body: new Uint8Array() }; }, () => 'example/notes', () => 'token', () => {});
  lfs.batch = async () => [{ ...pointer, actions: { upload: { href: 'https://example.test/object' }, verify: { href: 'https://example.test/verify' } } }];
  lfs.manualSelectionSize = MAX_BROWSER_LFS_UPLOAD + 1;
  lfs.uploadFile = async () => { throw new Error('unexpected automatic upload'); };
  lfs.uploadLargeFile = async (_url, _headers, file) => { chosen++; assert.equal(file.oid, pointer.oid); assert.equal(file.size, pointer.size); assert.equal(file.requiresSelection, true); };
  await lfs.upload([pointer]);
  assert.equal(chosen, 1); assert.equal(reads, 0); assert.equal(verified, true);
});

test('browser LFS upload reports blocked cross-origin requests without exposing a signed address', async () => {
  const bytes = new Uint8Array([1, 2, 3]);
  const data = { ...source(3), oid: createHash('sha256').update(bytes).digest('hex') };
  const fakeFetch = (async (url: string) => {
    if (url.startsWith('https:')) throw new TypeError(`failed at ${url}`);
    return new Response(new Blob([bytes]));
  }) as typeof fetch;
  const upload = browserLfsUpload(() => 'resource://file', async () => {}, () => false, () => false, fakeFetch);
  await assert.rejects(upload('https://example.test/object?token=secret', {}, data, async () => {}), error => {
    assert.match((error as Error).message, /不允许/); assert.doesNotMatch((error as Error).message, /secret/); return true;
  });
});

test('browser LFS upload aborts on pause and restarts after resume', async () => {
  const bytes = new Uint8Array([1, 2, 3]); const data = { ...source(3), oid: createHash('sha256').update(bytes).digest('hex') };
  let paused = false; let uploads = 0; let resume!: () => void;
  const waiting = new Promise<void>(resolve => { resume = resolve; });
  const fakeFetch = (async (url: string, init?: RequestInit) => {
    if (!url.startsWith('https:')) return new Response(new Blob([bytes]));
    uploads++;
    if (uploads === 1) return new Promise<Response>((_resolve, reject) => {
      init!.signal!.addEventListener('abort', () => reject(new Error('aborted'))); paused = true;
      setTimeout(() => { paused = false; resume(); }, 300);
    });
    return new Response('ok');
  }) as typeof fetch;
  const upload = browserLfsUpload(() => 'resource://file', async () => { if (paused) await waiting; }, () => paused, () => false, fakeFetch);
  await upload('https://example.test/object', {}, data, async () => {});
  assert.equal(uploads, 2);
});

test('LFS avoids buffering an oversized attachment when streaming upload is unavailable', async () => {
  let reads = 0; let uploads = 0;
  const storage = { adapter: { exists: async () => true }, read: async () => { reads++; throw new Error('whole file read'); } } as unknown as Storage;
  const pointer = { oid: 'a'.repeat(64), size: 1024 * 1024 * 1024 };
  const lfs = new Lfs(storage, async () => { uploads++; throw new Error('unexpected upload'); }, () => 'example/notes', () => 'token', () => {});
  lfs.batch = async () => [{ ...pointer, actions: { upload: { href: 'https://example.test/object' } } }];
  await assert.rejects(lfs.upload([pointer]), /128 MiB|流式上传/);
  assert.equal(reads, 0); assert.equal(uploads, 0);
});

test('buffering guard allows the default 100 MiB threshold and skips objects already on the server', async () => {
  let reads = 0;
  const storage = { adapter: { exists: async () => true }, read: async () => { reads++; throw new Error('read requested'); } } as unknown as Storage;
  const pointer = { oid: 'b'.repeat(64), size: 100 * 1048576 };
  const lfs = new Lfs(storage, async () => { throw new Error('unexpected request'); }, () => 'example/notes', () => 'token', () => {});
  lfs.batch = async () => [{ ...pointer, actions: { upload: { href: 'https://example.test/object' } } }];
  await assert.rejects(lfs.upload([pointer]), /read requested/); assert.equal(reads, 1);
  const huge = { ...pointer, size: 1024 * 1048576 };
  lfs.batch = async () => [{ ...huge }]; await lfs.upload([huge]); assert.equal(reads, 1);
});

test('LFS preview refuses an oversized whole-file read before accessing cache or network', async () => {
  let accesses = 0;
  const storage = { adapter: { exists: async () => { accesses++; return true; } }, read: async () => { accesses++; throw new Error('whole file read'); } } as unknown as Storage;
  const lfs = new Lfs(storage, async () => { accesses++; throw new Error('unexpected download'); }, () => 'example/notes', () => 'token', () => {});
  await assert.rejects(lfs.smudge(pointerBytes({ oid: 'a'.repeat(64), size: 1024 * 1048576 })), /过大|分段/);
  assert.equal(accesses, 0);
});
