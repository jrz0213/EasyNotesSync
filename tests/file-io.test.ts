import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { FileStore, FILE_CHUNK } from '../src/file-io';
import { Storage, type StorageAdapter } from '../src/storage';
import { CloudSync, type CloudDrive } from '../src/cloud';
import { Transfers } from '../src/transfers';
import { QuarkDrive } from '../src/quark-drive';
import type { Quark } from '../src/quark';
import { hash } from '../src/storage';
import { downloadOneDriveFile } from '../src/onedrive-download';
import { OneDriveDrive } from '../src/onedrive-drive';
import { OneDriveUploadConflictError, OneDriveUploadExpiredError } from '../src/onedrive-upload';
import { OneDrive } from '../src/onedrive';
import { mobileAttachmentGuard } from '../src/mobile-install-guard';
import { splitLfsObject, parseLfsChunks, lfsChunkPins, downloadChunkedLfs } from '../src/lfs-chunks';

test('small cloud uploads keep a stable snapshot without writing a local object', async () => {
  const { storage } = fixture();
  const files = new FileStore(storage);
  const bytes = new Uint8Array(1048576).fill(7);
  const expected = await hash(bytes);
  const pending = files.uploadSource(bytes);
  bytes.fill(9);
  const source = await pending;
  try {
    assert.equal(source.oid, expected);
    assert.deepEqual([...await source.read(0, 2)], [7, 7]);
    await assert.rejects(source.read(-1, 1), /范围/);
    assert.equal(await storage.adapter.exists('.easy-github/cloud-objects'), false);
  } finally { await source.close(); }
});

test('desktop resumed uploads read only requested offsets including backwards seeks', async () => {
  const data = fixture();
  const size = 8 * 1048576;
  data.virtual('video', size, 7);
  const ranges: number[][] = [];
  const storage = new Storage(data.storage.adapter, undefined, undefined, undefined, undefined, undefined, false,
    async (path, start, end) => {
      assert.equal(path, 'video');
      ranges.push([start, end]);
      return new Uint8Array(end - start).fill(7);
    });
  const files = new FileStore(storage);
  const source = await files.source((await files.snapshot('video'))!);
  try {
    assert.deepEqual([...await source.read(size - 1, size)], [7]);
    assert.deepEqual([...await source.read(1, 3)], [7, 7]);
    assert.deepEqual(ranges, [[size - 1, size], [1, 3]]);
  } finally { await source.close(); }
});

test('native upload range rejects truncated reads and same-size concurrent edits', async () => {
  const data = fixture();
  data.virtual('sample', 32, 1);
  let changeFile = false;
  const storage = new Storage(data.storage.adapter, undefined, undefined, undefined, undefined, undefined, false,
    async (path, start, end) => {
      if (changeFile) data.virtual(path, 32, 2);
      return new Uint8Array(end - start - (changeFile ? 0 : 1));
    });
  const files = new FileStore(storage);
  const source = await files.source((await files.snapshot('sample', false, { metadataOnly: true }))!);
  try {
    await assert.rejects(source.read(16, 32), /读取不完整/);
    changeFile = true;
    await assert.rejects(source.read(16, 32), /传输期间发生变化/);
  } finally { await source.close(); }
});

test('whole and streamed local reads share the sync read budget', async () => {
  const data = fixture();
  data.virtual('note', 65536, 7);
  const storage = new Storage(data.storage.adapter, undefined, undefined, undefined, undefined, () => 1);
  const started = performance.now();
  await Promise.all([new FileStore(storage).snapshot('note'), storage.read('note')]);
  assert.ok(performance.now() - started >= 120);
});

test('small reads share a bounded burst before the cumulative budget is paced', async t => {
  const { storage: { adapter }, virtual } = fixture();
  virtual('note', 1024, 7);
  let clock = 10;
  t.mock.method(performance, 'now', () => clock);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let reads = 0;
  const load = adapter.readBinary;
  adapter.readBinary = async path => { reads++; return load(path); };
  const storage = new Storage(adapter, undefined, undefined, undefined, undefined, () => 1);
  const batch = Promise.all(Array.from({ length: 5 }, () => storage.read('note')));
  for (let step = 0; step < 100; step++) await Promise.resolve();
  assert.equal(reads, 4, 'small reads should batch, while the fifth read waits for the budget');
  clock += 5;
  t.mock.timers.tick(5);
  assert.equal((await batch).length, 5);
  assert.equal(reads, 5);
});

test('small status files bypass a blocked read while other files stay queued', async () => {
  const data = fixture();
  const adapter = data.storage.adapter;
  const storage = new Storage(adapter, undefined, undefined, undefined, undefined, () => 1024);
  const small = '.easy-github/transfers.json.tmp';
  const large = '.easy-github/sync-records.json';
  const unrelated = 'folder/transfers.json';
  for (const path of [small, unrelated, 'busy']) data.virtual(path, 5, 7);
  data.virtual(large, 500000, 7);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let started!: () => void;
  const waiting = new Promise<void>(resolve => { started = resolve; });
  const read = adapter.readBinary;
  const calls: string[] = [];
  adapter.readBinary = async path => {
    calls.push(path);
    if (path === 'busy') { started(); await gate; }
    return read(path);
  };
  const busy = storage.read('busy');
  await waiting;
  const queued = Promise.all([storage.read(large), storage.read(unrelated)]);
  try {
    assert.equal((await storage.read(small)).length, 5);
    assert.deepEqual(calls, ['busy', small]);
  } finally { release(); }
  await Promise.all([busy, queued]);
});

test('whole reads wait before allocation and release their wait when pacing is disabled', async () => {
  const data = fixture();
  data.virtual('note', 65536, 7);
  let rate = 0.001;
  const storage = new Storage(data.storage.adapter, undefined, undefined, undefined, undefined, () => rate);
  const reading = storage.read('note');
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(data.limits().largestRead, 0);
  rate = 0;
  assert.equal((await reading).length, 65536);
});

function fixture() {
  const files = new Map<string, { size: number; fill?: number; bytes?: Uint8Array; mtime: number }>();
  const folders = new Set(['']); let time = 0; let largestRead = 0; let largestAppend = 0;
  const put = (path: string, bytes: Uint8Array) => {
    const fill = bytes.length && bytes.every(value => value === bytes[0]) ? bytes[0] : undefined;
    files.set(path, { size: bytes.length, fill, bytes: fill === undefined ? bytes.slice() : undefined, mtime: ++time });
  };
  const adapter: StorageAdapter = {
    exists: async path => files.has(path) || folders.has(path),
    stat: async path => {
      const file = files.get(path);
      return file ? { type: 'file', size: file.size, mtime: file.mtime, ctime: 1 } : folders.has(path) ? { type: 'folder', size: 0, mtime: 1, ctime: 1 } : null;
    },
    list: async path => ({ files: [...files.keys()].filter(key => key.slice(0, key.lastIndexOf('/')) === path),
      folders: [...folders].filter(key => key && key.slice(0, key.lastIndexOf('/')) === path) }),
    readBinary: async path => {
      const file = files.get(path)!; largestRead = Math.max(largestRead, file.size);
      assert.ok(file.size <= FILE_CHUNK, 'whole-file read exceeded the chunk size');
      return new Uint8Array(file.bytes ?? new Uint8Array(file.size).fill(file.fill!)).buffer;
    },
    openRead: async function* (path) {
      const file = files.get(path)!;
      for (let offset = 0; offset < file.size; offset += 524288) {
        yield file.bytes?.subarray(offset, offset + 524288) ?? new Uint8Array(Math.min(524288, file.size - offset)).fill(file.fill!);
      }
    },
    writeBinary: async (path, buffer) => put(path, new Uint8Array(buffer)),
    appendBinary: async (path, buffer) => {
      const bytes = new Uint8Array(buffer); largestAppend = Math.max(largestAppend, bytes.length);
      assert.ok(bytes.length <= FILE_CHUNK);
      const old = files.get(path)!;
      if ((!old.size || old.fill === bytes[0]) && bytes.every(value => value === bytes[0])) {
        files.set(path, { size: old.size + bytes.length, fill: bytes[0], mtime: ++time });
      } else {
        const joined = new Uint8Array(old.size + bytes.length);
        joined.set(old.bytes ?? new Uint8Array(old.size).fill(old.fill!)); joined.set(bytes, old.size); put(path, joined);
      }
    },
    mkdir: async path => { folders.add(path); }, remove: async path => { files.delete(path); }, rmdir: async path => { folders.delete(path); },
    rename: async (from, to) => { assert.ok(files.has(from)); if (files.has(to)) throw Object.assign(new Error('destination exists'), { code: 'EEXIST' }); files.set(to, files.get(from)!); files.delete(from); },
  };
  const storage = new Storage(adapter);
  return { storage, files, put, virtual(path: string, size: number, fill: number) { files.set(path, { size, fill, mtime: ++time }); },
    limits: () => ({ largestRead, largestAppend }) };
}

test('chunked LFS download verifies historical pins and restores only a verified staged file', async () => {
  const data = fixture(); const bytes = new Uint8Array(FILE_CHUNK + 3).fill(7);
  const oid = await hash(bytes); const parts = new Map<string, Uint8Array>();
  const source = { size: bytes.length, oid, sha1: '', read: async (start: number, end: number) => bytes.slice(start, end), close: async () => {} };
  const encoded = await splitLfsObject(source, async (key, value) => { parts.set(key, value); });
  const manifest = parseLfsChunks(encoded)!; const pins = lfsChunkPins(manifest); let requests = 0;
  const fetchPart = async (key: string) => { requests++; return parts.get(key)!; };
  await assert.rejects(downloadChunkedLfs(new FileStore(data.storage), manifest, async () => null, fetchPart), /引用/);
  assert.equal(requests, 0);
  const result = await downloadChunkedLfs(new FileStore(data.storage), manifest, async path => pins.get(path) ?? null, fetchPart);
  assert.equal(result.oid, oid); assert.equal(result.size, bytes.length); assert.equal(requests, 2);
  assert.ok(data.limits().largestRead <= FILE_CHUNK);
});

test('a damaged LFS chunk never replaces the locally saved attachment', async () => {
  const data = fixture(); const bytes = new Uint8Array([1, 2, 3]); const oid = await hash(bytes);
  const source = { size: bytes.length, oid, sha1: '', read: async (start: number, end: number) => bytes.slice(start, end), close: async () => {} };
  const manifest = parseLfsChunks(await splitLfsObject(source, async () => {}))!; const pins = lfsChunkPins(manifest);
  await data.storage.write('attachment.zip', new Uint8Array([9, 8, 7]));
  await assert.rejects(downloadChunkedLfs(new FileStore(data.storage), manifest, async path => pins.get(path) ?? null,
    async () => new Uint8Array([1, 2, 4])), /校验失败/);
  assert.deepEqual(await data.storage.read('attachment.zip'), new Uint8Array([9, 8, 7]));
  assert.equal(await data.storage.adapter.exists(`.easy-github/lfs-assembled/${oid}`), false);
});

test('OneDrive download renews an expired link and validates the assembled file', async () => {
  const data = fixture(); const bytes = new TextEncoder().encode('附件内容'); const oid = await hash(bytes);
  let links = 0; let requests = 0;
  const result = await downloadOneDriveFile(new FileStore(data.storage), 'downloads/file', bytes.length, oid,
    async () => ({ url: `https://files.1drv.com/secret-${++links}`, size: bytes.length, etag: 'version' }),
    async (_url, _method, headers) => {
      requests++; assert.equal(headers?.Authorization, undefined);
      if (requests === 1) return { status: 403, headers: {} as Record<string, string>, body: new Uint8Array() };
      assert.equal(headers?.Range, `bytes=0-${bytes.length - 1}`);
      return { status: 206, headers: { 'content-range': `bytes 0-${bytes.length - 1}/${bytes.length}` }, body: bytes };
    }, async () => {}, async () => {});
  assert.equal(result.oid, oid); assert.equal(links, 2); assert.equal(requests, 2);
  assert.deepEqual(await data.storage.read('downloads/file'), bytes);
});

test('OneDrive download stops when a renewed link points to a changed version', async () => {
  const data = fixture();
  const bytes = new Uint8Array(FILE_CHUNK + 17).fill(9);
  const oid = await hash(bytes), path = 'downloads/file';
  const ranges: string[] = [];
  const progress: number[] = [];
  let links = 0;
  const successfulPart = (start: number, end: number) => ({ status: 206,
    headers: { 'content-range': `bytes ${start}-${end - 1}/${bytes.length}` }, body: bytes.slice(start, end) });
  await assert.rejects(downloadOneDriveFile(new FileStore(data.storage), path, bytes.length, oid,
    async () => ({ url: 'https://files.1drv.com/secret', size: bytes.length, etag: ++links === 1 ? 'one' : 'two' }),
    async (_url, _method, headers) => {
      ranges.push(headers?.Range ?? '');
      return ranges.length === 1 ? successfulPart(0, FILE_CHUNK) : { status: 403, headers: {}, body: new Uint8Array() };
    }, async () => {}, async n => { progress.push(n); }), /版本.*变化/);
  assert.deepEqual(progress, [FILE_CHUNK]);
  assert.deepEqual(ranges, [`bytes=0-${FILE_CHUNK - 1}`, `bytes=${FILE_CHUNK}-${bytes.length - 1}`]);
  assert.equal(await data.storage.adapter.exists(path), false);

  ranges.length = 0;
  await downloadOneDriveFile(new FileStore(data.storage), path, bytes.length, oid,
    async () => ({ url: 'https://files.1drv.com/secret', size: bytes.length, etag: 'one' }),
    async (_url, _method, headers) => {
      ranges.push(headers?.Range ?? '');
      return successfulPart(FILE_CHUNK, bytes.length);
    }, async () => {}, async () => {});
  assert.deepEqual(ranges, [`bytes=${FILE_CHUNK}-${bytes.length - 1}`]);
  const assembled = createHash('sha256');
  for await (const bytes of data.storage.adapter.openRead!(path)) assembled.update(bytes);
  assert.equal(assembled.digest('hex'), oid);
});

test('OneDrive download rejects damaged content and keeps the destination absent', async () => {
  const data = fixture(); const expected = new TextEncoder().encode('good'); const damaged = new TextEncoder().encode('bad!');
  await assert.rejects(downloadOneDriveFile(new FileStore(data.storage), 'downloads/file', expected.length, await hash(expected),
    async () => ({ url: 'https://files.1drv.com/secret', size: expected.length, etag: 'one' }),
    async () => ({ status: 206, headers: { 'Content-Range': `bytes 0-3/4` }, body: damaged }), async () => {}, async () => {}), /校验失败/);
  assert.equal(await data.storage.adapter.exists('downloads/file'), false);
});

test('OneDrive restores a zero-byte file without making a ranged request', async () => {
  const data = fixture(); let requests = 0; const oid = await hash(new Uint8Array());
  const result = await downloadOneDriveFile(new FileStore(data.storage), 'downloads/empty', 0, oid,
    async () => ({ url: '', size: 0, etag: 'v1' }), async () => { requests++; throw new Error('unexpected'); }, async () => {}, async () => {});
  assert.equal(result.size, 0); assert.equal((await data.storage.read('downloads/empty')).length, 0); assert.equal(requests, 0);
});

test('OneDrive sync adapter traverses directories and refuses an occupied Trash target', async () => {
  const data = fixture(); let moved = false;
  const api = { listEntries: async (parent: string) => parent === 'root'
    ? [{ id: 'upload', name: '上传', directory: true, size: 0, etag: '' }, { id: 'trash', name: 'Trash', directory: true, size: 0, etag: '' }]
    : [{ id: parent === 'upload' ? 'source' : 'existing', name: 'object', directory: false, size: 3, etag: 'v1' }],
  moveItem: async () => { moved = true; } } as unknown as OneDrive;
  const drive = new OneDriveDrive(api, data.storage, 'root', 'account', {} as never, () => async () => { throw new Error('unexpected'); });
  assert.deepEqual(await drive.list('objects'), ['objects/object']);
  await assert.rejects(drive.move('objects/object', 'Trash/object'), /同名|冲突/);
  assert.equal(moved, false);
});

test('OneDrive sync directory reads wait at the next pagination request while paused', async () => {
  const { storage } = fixture();
  const transfers = new Transfers(storage, () => {});
  const auth = { clientId: 'client', accessToken: 'token', refreshToken: 'refresh', expiresAt: Date.now() + 3600000,
    driveId: 'account', accountName: 'User' };
  const requests: string[] = [];
  const inFlight: number[] = [];
  const api = new OneDrive(async input => {
    const url = new URL(input);
    inFlight.push(transfers.requests);
    requests.push(url.searchParams.get('$skiptoken') ?? url.pathname);
    let payload: unknown;
    if (requests.length === 1) {
      transfers.pause();
      payload = { value: [], '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/drive/root/children?$skiptoken=second' };
    } else if (requests.length === 2) payload = { value: [{ id: 'upload', name: '上传', folder: {} }] };
    else payload = { value: [{ id: 'sample', name: 'sample.pdf', file: {}, size: 1, eTag: 'v1' }] };
    return { status: 200, headers: {}, body: new TextEncoder().encode(JSON.stringify(payload)) };
  }, () => auth, async () => {});
  const drive = new OneDriveDrive(api, storage, 'root', 'account', {} as never, () => async () => { throw new Error('unexpected'); },
    () => transfers.wait(), () => {}, operation => transfers.network(operation));
  const pending = drive.list('objects');
  await new Promise(resolve => setTimeout(resolve, 0));
  const whilePaused = requests.length;
  transfers.resume();
  assert.deepEqual(await pending, ['objects/sample.pdf']);
  assert.equal(whilePaused, 1);
  assert.equal(requests.length, 3);
  assert.deepEqual(inFlight, [1, 1, 1]);
  assert.equal(transfers.requests, 0);
});

test('OneDrive sync metadata downloads renew an expired link without changing versions', async () => {
  const data = fixture(); const bytes = new TextEncoder().encode('metadata'); let links = 0; let calls = 0;
  const api = { listEntries: async (parent: string) => parent === 'root'
    ? [{ id: 'system', name: '.easy-sync', directory: true, size: 0, etag: '' }]
    : [{ id: 'record', name: 'entry', directory: false, size: bytes.length, etag: 'v1' }],
    getDownloadLink: async () => ({ url: `https://files.1drv.com/${++links}`, size: bytes.length, etag: 'v1' }) } as unknown as OneDrive;
  const drive = new OneDriveDrive(api, data.storage, 'root', 'account', {} as never, () => async () => {
    if (++calls === 1) throw Object.assign(new Error('expired'), { status: 403 });
    return { status: 206, headers: { 'content-range': `bytes 0-${bytes.length - 1}/${bytes.length}` }, body: bytes };
  });
  assert.deepEqual(await drive.download('entry'), bytes); assert.equal(links, 2);
});

test('OneDrive sync metadata downloads reject a changed version after link expiration', async () => {
  const data = fixture(); let links = 0;
  const api = { listEntries: async (parent: string) => parent === 'root'
    ? [{ id: 'system', name: '.easy-sync', directory: true, size: 0, etag: '' }]
    : [{ id: 'record', name: 'entry', directory: false, size: 1, etag: 'v1' }],
    getDownloadLink: async () => ({ url: 'https://files.1drv.com/secret', size: 1, etag: ++links === 1 ? 'v1' : 'v2' }) } as unknown as OneDrive;
  const drive = new OneDriveDrive(api, data.storage, 'root', 'account', {} as never,
    () => async () => ({ status: 403, headers: {}, body: new Uint8Array() }));
  await assert.rejects(drive.download('entry'), /版本发生变化/);
});

test('OneDrive sync adapter detects case-insensitive cloud name collisions', async () => {
  const data = fixture();
  const api = { listEntries: async () => [{ id: 'one', name: '上传', directory: true, size: 0, etag: '' },
    { id: 'two', name: '上传', directory: true, size: 0, etag: '' }] } as unknown as OneDrive;
  const drive = new OneDriveDrive(api, data.storage, 'root', 'account', {} as never, () => async () => { throw new Error('unexpected'); });
  await assert.rejects(drive.list('objects'), /同名/);
});

test('OneDrive sync adapter safely reuses a folder concurrently created by another client', async () => {
  const data = fixture(); let folderCreated = false; let uploads = 0;
  const api = { listEntries: async (parent: string) => parent === 'root' && folderCreated
    ? [{ id: 'folder', name: '上传', directory: true, size: 0, etag: '' }] : [],
  createFolder: async () => { folderCreated = true; throw Object.assign(new Error('conflict'), { status: 409 }); } } as unknown as OneDrive;
  const uploader = { upload: async (target: { parent: string }) => { assert.equal(target.parent, 'folder'); uploads++; return { id: 'file' }; } };
  const drive = new OneDriveDrive(api, data.storage, 'root', 'account', uploader as never, () => async () => { throw new Error('unexpected'); });
  await drive.upload('objects/object', new TextEncoder().encode('data')); assert.equal(uploads, 1);
});

test('OneDrive sync adapter refuses a file created concurrently where a folder was expected', async () => {
  const data = fixture(); let occupied = false; let uploads = 0;
  const api = { listEntries: async (parent: string) => parent === 'root' && occupied
    ? [{ id: 'file', name: '上传', directory: false, size: 1, etag: 'v1' }] : [],
  createFolder: async () => { occupied = true; throw Object.assign(new Error('conflict'), { status: 409 }); } } as unknown as OneDrive;
  const uploader = { upload: async () => { uploads++; return { id: 'file' }; } };
  const drive = new OneDriveDrive(api, data.storage, 'root', 'account', uploader as never, () => async () => { throw new Error('unexpected'); });
  await assert.rejects(drive.upload('objects/object', new TextEncoder().encode('data')), /目录.*文件占用/);
  assert.equal(uploads, 0);
});

test('OneDrive sync adapter uploads, downloads and moves an object using a simulated drive', async () => {
  const data = fixture(); let serial = 0;
  const entries = new Map<string, { id: string; parent: string; name: string; directory: boolean; bytes: Uint8Array; etag: string }>();
  const api = {
    listEntries: async (parent: string) => [...entries.values()].filter(item => item.parent === parent).map(item => ({ id: item.id, name: item.name, directory: item.directory, size: item.bytes.length, etag: item.etag })),
    createFolder: async (parent: string, name: string) => { const id = `id-${++serial}`; entries.set(id, { id, parent, name, directory: true, bytes: new Uint8Array(), etag: '' }); return { id, name }; },
    getDownloadLink: async (id: string) => { const item = entries.get(id)!; return { url: `https://files.1drv.com/${id}`, size: item.bytes.length, etag: item.etag }; },
    moveItem: async (id: string, parent: string, etag: string) => { const item = entries.get(id)!; assert.equal(item.etag, etag); item.parent = parent; },
  };
  const uploader = { upload: async (target: { parent: string; name: string }, source: { size: number; read(a: number, b: number): Promise<Uint8Array> }) => {
    const bytes = await source.read(0, source.size); const id = `id-${++serial}`;
    entries.set(id, { id, parent: target.parent, name: target.name, directory: false, bytes, etag: 'v1' }); return { id };
  } };
  const drive = new OneDriveDrive(api as unknown as OneDrive, data.storage, 'root', 'account', uploader as never, () => async (url, _method, headers) => {
    const item = entries.get(new URL(url).pathname.slice(1))!;
    const match = /^bytes=(\d+)-(\d+)$/.exec(headers!.Range)!; const start = Number(match[1]); const end = Number(match[2]);
    return { status: 206, headers: { 'content-range': `bytes ${start}-${end}/${item.bytes.length}` }, body: item.bytes.slice(start, end + 1) };
  });
  const bytes = new TextEncoder().encode('笔记附件'); const oid = await hash(bytes); const key = `objects/${oid}`;
  await drive.upload(key, bytes); drive.reset();
  assert.deepEqual(await drive.list('objects'), [key]);
  await drive.downloadFile(key, 'downloads/file', async () => {});
  assert.deepEqual(await data.storage.read('downloads/file'), bytes);
  await drive.move(key, `Trash/${oid}`); drive.reset();
  assert.deepEqual(await drive.list('objects'), []); assert.deepEqual(await drive.list('Trash'), [`Trash/${oid}`]);
});

test('OneDrive sync adapter requests protected creation for an empty object', async () => {
  const data = fixture(); let created = false; const oid = await hash(new Uint8Array());
  const api = { listEntries: async (parent: string) => parent === 'root'
    ? [{ id: 'folder', name: '上传', directory: true, size: 0, etag: '' }] : [],
    createEmptyFile: async (parent: string, name: string) => { assert.equal(parent, 'folder'); assert.equal(name, oid); created = true; return { id: 'empty' }; } } as unknown as OneDrive;
  const drive = new OneDriveDrive(api, data.storage, 'root', 'account', {} as never, () => async () => { throw new Error('unexpected'); });
  await drive.upload(`objects/${oid}`, new Uint8Array());
  assert.equal(created, true);
});

test('OneDrive retry verifies an existing object before clearing its resumable session', async () => {
  const data = fixture(); const bytes = new TextEncoder().encode('existing'); const oid = await hash(bytes); let cleared = 0;
  const api = { listEntries: async (parent: string) => parent === 'root'
    ? [{ id: 'upload', name: '上传', directory: true, size: 0, etag: '' }]
    : [{ id: 'file', name: oid, directory: false, size: bytes.length, etag: 'v1' }],
    getDownloadLink: async () => ({ url: 'https://files.1drv.com/secret', size: bytes.length, etag: 'v1' }) } as unknown as OneDrive;
  const uploader = { clearAfterVerified: async (target: { parent: string; name: string }, source: { oid: string }) => {
    assert.equal(target.parent, 'upload'); assert.equal(target.name, oid); assert.equal(source.oid, oid); cleared++;
  } };
  const drive = new OneDriveDrive(api, data.storage, 'root', 'account', uploader as never, () => async () => ({
    status: 206, headers: { 'content-range': `bytes 0-${bytes.length - 1}/${bytes.length}` }, body: bytes }));
  await drive.upload(`objects/${oid}`, bytes); assert.equal(cleared, 1);
  const damaged = new OneDriveDrive(api, data.storage, 'root', 'account', uploader as never, () => async () => ({
    status: 206, headers: { 'content-range': `bytes 0-${bytes.length - 1}/${bytes.length}` }, body: new Uint8Array(bytes.length) }));
  await assert.rejects(damaged.upload(`objects/${oid}`, bytes), /校验失败/); assert.equal(cleared, 1);
  let temporary = '';
  damaged.downloadFile = async (_key, path) => {
    temporary = path; await data.storage.write(path, bytes); throw new Error('connection changed after download');
  };
  await assert.rejects(damaged.upload(`objects/${oid}`, bytes), /connection changed/);
  assert.equal(await data.storage.adapter.exists(temporary), false);
  assert.equal(cleared, 1);
});

test('expired OneDrive session rechecks remote before allowing a fresh upload', async () => {
  const data = fixture(); const bytes = new TextEncoder().encode('retry'); const oid = await hash(bytes);
  let cleared = 0; let lists = 0; let uploads = 0;
  const api = { listEntries: async (parent: string) => { lists++; return parent === 'root' ? [{ id: 'folder', name: '上传', directory: true, size: 0, etag: '' }] : []; } } as unknown as OneDrive;
  const uploader = { upload: async () => { if (++uploads === 1) throw new OneDriveUploadExpiredError(); },
    clearAfterExpired: async () => { cleared++; } };
  const drive = new OneDriveDrive(api, data.storage, 'root', 'account', uploader as never, () => async () => { throw new Error('unexpected'); });
  await assert.rejects(drive.upload(`objects/${oid}`, bytes), /已过期.*重试/);
  assert.equal(uploads, 1); assert.equal(cleared, 1); assert.ok(lists >= 4);
  await drive.upload(`objects/${oid}`, bytes);
  assert.equal(uploads, 2); assert.equal(cleared, 1);
});

test('expired OneDrive session verifies an object that appeared before clearing the record', async () => {
  const data = fixture(); const bytes = new TextEncoder().encode('completed'); const oid = await hash(bytes); let appeared = false; let cleared = 0;
  const api = { listEntries: async (parent: string) => parent === 'root'
    ? [{ id: 'folder', name: '上传', directory: true, size: 0, etag: '' }]
    : appeared ? [{ id: 'file', name: oid, directory: false, size: bytes.length, etag: 'v1' }] : [],
    getDownloadLink: async () => ({ url: 'https://files.1drv.com/secret', size: bytes.length, etag: 'v1' }) } as unknown as OneDrive;
  const uploader = { upload: async () => { appeared = true; throw new OneDriveUploadExpiredError(); },
    clearAfterVerified: async () => { cleared++; }, clearAfterExpired: async () => { throw new Error('must verify'); } };
  const drive = new OneDriveDrive(api, data.storage, 'root', 'account', uploader as never, () => async () => ({
    status: 206, headers: { 'content-range': `bytes 0-${bytes.length - 1}/${bytes.length}` }, body: bytes }));
  await drive.upload(`objects/${oid}`, bytes); assert.equal(cleared, 1);
});

test('concurrent OneDrive uploads reuse a verified identical object after conflict', async () => {
  const data = fixture(); const bytes = new TextEncoder().encode('shared'); const oid = await hash(bytes); let appeared = false; let cleared = 0;
  const api = { listEntries: async (parent: string) => parent === 'root'
    ? [{ id: 'folder', name: '上传', directory: true, size: 0, etag: '' }]
    : appeared ? [{ id: 'file', name: oid, directory: false, size: bytes.length, etag: 'v1' }] : [],
    getDownloadLink: async () => ({ url: 'https://files.1drv.com/secret', size: bytes.length, etag: 'v1' }) } as unknown as OneDrive;
  const uploader = { upload: async () => { appeared = true; throw new OneDriveUploadConflictError(); }, clearAfterVerified: async () => { cleared++; } };
  const drive = new OneDriveDrive(api, data.storage, 'root', 'account', uploader as never, () => async () => ({
    status: 206, headers: { 'content-range': `bytes 0-${bytes.length - 1}/${bytes.length}` }, body: bytes }));
  await drive.upload(`objects/${oid}`, bytes); assert.equal(cleared, 1);
});

test('Quark drive rejects ambiguous duplicate synchronization files', async () => {
  const data = fixture();
  const api = { list: async (parent: string) => parent === 'root'
    ? [{ fid: 'system', file_name: '.easy-sync', dir: true, size: 0 }]
    : parent === 'system' ? [{ fid: 'changes', file_name: 'changes', dir: true, size: 0 }]
      : [{ fid: 'one', file_name: '000000000001-id', dir: false, size: 2 },
        { fid: 'two', file_name: '000000000001-id', dir: false, size: 3 }] } as unknown as Quark;
  const drive = new QuarkDrive(api, data.storage, 'root', 'test');
  await assert.rejects(drive.list('changes'), /同名/);
  await assert.rejects(drive.stat('changes/000000000001-id'), /同名/);
});

test('Quark removes a temporary verification file after an interrupted duplicate check', async () => {
  const data = fixture(); const bytes = new TextEncoder().encode('existing'); const oid = await hash(bytes);
  const api = { list: async (parent: string) => parent === 'root'
    ? [{ fid: 'upload', file_name: '上传', dir: true, size: 0 }]
    : [{ fid: 'file', file_name: oid, dir: false, size: bytes.length }] } as unknown as Quark;
  const drive = new QuarkDrive(api, data.storage, 'root', 'test');
  let temporary = '';
  drive.downloadFile = async (_key, path) => {
    temporary = path; await data.storage.write(path, bytes); throw new Error('connection changed after download');
  };
  await assert.rejects(drive.upload(`objects/${oid}`, bytes), /connection changed/);
  assert.equal(await data.storage.adapter.exists(temporary), false);
});

test('Quark stores objects above 50 MiB as 40 MiB files and restores the verified original', async () => {
  const data = fixture(); const fileSize = 50 * 1048576 + 123;
  data.virtual('video.zip', fileSize, 42);
  const store = new FileStore(data.storage); const snapshot = (await store.snapshot('video.zip'))!;
  const entries = new Map<string, { fid: string; file_name: string; dir: boolean; size: number; parent: string; bytes?: Uint8Array }>();
  let id = 0; const uploaded: number[] = [];
  const api = {
    list: async (parent: string) => [...entries.values()].filter(item => item.parent === parent),
    createFolder: async (parent: string, name: string) => { const fid = String(++id); entries.set(fid, { fid, file_name: name, dir: true, size: 0, parent }); return { fid }; },
    upload: async (parent: string, name: string, source: { size: number; read(a: number, b: number): Promise<Uint8Array> }) => {
      const bytes = await source.read(0, source.size); const fid = String(++id); uploaded.push(bytes.length);
      entries.set(fid, { fid, file_name: name, dir: false, size: bytes.length, parent, bytes }); return fid;
    },
    download: async (fid: string) => entries.get(fid)!.bytes!,
    downloadLink: async (fid: string) => ({ fid, size: entries.get(fid)!.size }),
    downloadPart: async (link: { fid: string }, start: number, end: number) => entries.get(link.fid)!.bytes!.slice(start, end),
  } as unknown as Quark;
  const drive = new QuarkDrive(api, data.storage, 'root', 'test'); const source = await store.source(snapshot);
  try { await drive.uploadFile(`objects/${snapshot.oid}`, source); } finally { await source.close(); }
  assert.equal(uploaded[0], 40 * 1048576); assert.equal(uploaded[1], 10 * 1048576 + 123); assert.ok(uploaded[2] < 1048576);
  const manifestFile = [...entries.values()].find(item => !item.dir && item.file_name === snapshot.oid)!;
  const manifest = JSON.parse(new TextDecoder().decode(manifestFile.bytes!).split('\n')[1]);
  assert.equal(manifest.oid, snapshot.oid);
  assert.equal(manifest.modifiedAt, snapshot.identity.mtime);
  assert.equal(manifest.createdAt, snapshot.identity.ctime);
  assert.equal((await drive.stat(`objects/${snapshot.oid}`))?.size, fileSize);
  const result = await drive.downloadFile(`objects/${snapshot.oid}`, 'download/result', async () => {});
  assert.equal(result.oid, snapshot.oid); assert.equal(result.size, fileSize);

  const manual = await store.source(snapshot);
  try {
    const smaller = new QuarkDrive(api, data.storage, 'root', 'test', undefined, undefined,
      () => ({ enabled: true, threshold: 30 * 1048576, partSize: 30 * 1048576 }));
    const existing = await smaller.downloadFile(`objects/${snapshot.oid}`, 'download/existing', async () => {});
    assert.equal(existing.oid, snapshot.oid);
    const count = uploaded.length;
    await smaller.uploadFile(`objects/${snapshot.oid}`, manual);
    assert.equal(uploaded.length, count);
    await smaller.uploadFile('manual/video.zip', manual);
    assert.equal(uploaded[count], 30 * 1048576);
    const restored = await smaller.downloadFile('manual/video.zip', 'download/manual', async () => {}, snapshot.oid);
    assert.equal(restored.oid, snapshot.oid);
    const disabled = new QuarkDrive(api, data.storage, 'root', 'test', undefined, undefined, () => ({ enabled: false, threshold: Infinity }), true);
    await assert.rejects(disabled.uploadFile('manual/video.zip', manual), /开启夸克分片/);
    await assert.rejects(disabled.uploadFile(`objects/${snapshot.oid}`, { ...manual, size: 101 * 1048576 }), /手机端.*100 MiB/);
  } finally { await manual.close(); }
});

test('Quark clients with different split settings exchange whole files and detect attachment conflicts', async () => {
  const entries = new Map<string, { fid: string; file_name: string; parent: string; dir: boolean; size: number; bytes?: Uint8Array }>();
  let id = 0;
  let rangedReads = 0;
  const api = {
    list: async (parent: string) => [...entries.values()].filter(item => item.parent === parent),
    createFolder: async (parent: string, name: string) => {
      const fid = String(++id); entries.set(fid, { fid, file_name: name, parent, dir: true, size: 0 }); return { fid };
    },
    upload: async (parent: string, name: string, source: { size: number; read(start: number, end: number): Promise<Uint8Array> }) => {
      const fid = String(++id); const bytes = await source.read(0, source.size);
      entries.set(fid, { fid, file_name: name, parent, dir: false, size: bytes.length, bytes }); return fid;
    },
    download: async (fid: string) => entries.get(fid)!.bytes!,
    downloadLink: async (fid: string) => ({ fid, size: entries.get(fid)!.size }),
    downloadPart: async (link: { fid: string }, start: number, end: number) => {
      rangedReads++; return entries.get(link.fid)!.bytes!.slice(start, end);
    },
  } as unknown as Quark;
  const path = 'video.bin'; const size = 5 * 1048576 + 23; const partSize = 1048576;
  const connect = (data: ReturnType<typeof fixture>, enabled: boolean) => {
    const drive = new QuarkDrive(api, data.storage, 'root', 'shared', undefined, undefined,
      () => ({ enabled, threshold: partSize, partSize }));
    const sync = new CloudSync(data.storage, drive, '.easy-github/cloud/mixed.json',
      async () => [path], new Transfers(data.storage, () => {}), '夸克');
    return { drive, sync };
  };
  const left = fixture(); const right = fixture();
  const a = connect(left, true); const b = connect(right, false);
  left.virtual(path, size, 21);
  await a.sync.sync(); await b.sync.sync();
  assert.equal(right.files.get(path)?.size, size);
  assert.equal(right.files.get(path)?.fill, 21);
  const initialOid = createHash('sha256').update(new Uint8Array(size).fill(21)).digest('hex');
  assert.equal(await right.storage.adapter.exists(`.easy-github/cloud-downloads/${initialOid}`), false);
  assert.ok([...entries.values()].some(file => file.size === partSize));

  right.virtual(path, size, 22);
  await b.sync.sync(); await a.sync.sync();
  assert.ok([...entries.values()].some(file => !file.dir && file.size === size && file.bytes?.[0] === 22));
  assert.equal(left.files.get(path)?.fill, 22);

  left.virtual(path, size, 23); right.virtual(path, size, 24);
  await a.sync.sync();
  const before = rangedReads;
  await assert.rejects(b.sync.sync(), /冲突/);
  assert.equal(rangedReads, before);
  assert.equal(right.files.get(path)?.fill, 24);
  const conflict = await b.sync.conflictReference(path);
  assert.notEqual(conflict.local, conflict.remote);
  const partDirectory = [...entries.values()].find(file => file.dir && file.file_name === conflict.remote)!;
  const damagedPart = [...entries.values()].find(file => file.parent === partDirectory.fid && !file.dir)!;
  const originalPart = damagedPart.bytes!;
  damagedPart.bytes = originalPart.slice(); damagedPart.bytes[0] ^= 0xff;
  await assert.rejects(b.sync.resolve(path, 'remote', conflict), /校验/);
  assert.equal(right.files.get(path)?.fill, 24);
  assert.equal((await b.sync.conflicts()).length, 1);
  damagedPart.bytes = originalPart;
  await b.sync.resolve(path, 'remote', conflict);
  assert.equal(right.files.get(path)?.fill, 23);
  await b.sync.sync();

  const oldEntries = new Set(entries.keys());
  await left.storage.remove(path);
  await a.sync.sync(); await b.sync.sync();
  assert.equal(right.files.has(path), false);
  const trash = [...entries.values()].find(file => file.dir && file.file_name === 'Trash')!;
  const archived = [...entries.values()].find(file => !file.dir && file.parent === trash.fid)!;
  assert.ok(archived.size < 1048576);
  assert.ok([...entries.values()].filter(file => !oldEntries.has(file.fid)).every(file => file.size < 1048576));
  const restored = await b.drive.downloadFile(`Trash/${archived.file_name}`, 'restored.bin', async () => {}, conflict.remote!);
  assert.equal(restored.size, size);
  assert.equal(right.files.get('restored.bin')?.fill, 23);
});

test('a truncated assembled file keeps its download record until a verified retry', async () => {
  const data = fixture();
  const bytes = new TextEncoder().encode('complete attachment');
  const oid = createHash('sha256').update(bytes).digest('hex');
  const target = 'download/test.bin';
  const directory = `.easy-github/cloud-downloads/${oid}`;
  const rename = data.storage.adapter.rename;
  let truncated = false;
  data.storage.adapter.rename = async (from, to) => {
    await rename(from, to);
    if (to === target && !truncated) {
      truncated = true;
      data.put(target, bytes.subarray(0, 2));
    }
  };
  const files = new FileStore(data.storage);
  let requests = 0;
  const download = () => files.download(target, bytes.length, oid, async (start, end) => {
    requests++;
    return bytes.slice(start, end);
  }, async () => {});
  await assert.rejects(download(), /移动后的大小不一致/);
  assert.equal(await data.storage.adapter.exists(`${directory}/parts.json`), true);
  assert.equal((await download()).size, bytes.length);
  assert.equal(requests, 1);
  assert.equal(await data.storage.adapter.exists(directory), false);
});

test('Quark drive rejects a file where a synchronization directory is expected', async () => {
  const data = fixture();
  const api = { list: async () => [{ fid: 'one', file_name: '上传', dir: false, size: 2 }] } as unknown as Quark;
  const drive = new QuarkDrive(api, data.storage, 'root', 'test');
  await assert.rejects(drive.list('objects'), /目录/);
});

test('Quark drive stops directory traversal after its connection changes', async () => {
  const data = fixture(); let connected = true; const calls: string[] = [];
  const api = { list: async (parent: string) => {
    calls.push(parent); connected = false;
    return [{ fid: 'system', file_name: '.easy-sync', dir: true, size: 0 }];
  } } as unknown as Quark;
  const drive = new QuarkDrive(api, data.storage, 'root', 'test', async () => {}, () => {
    if (!connected) throw new Error('网盘连接已变化');
  });
  await assert.rejects(drive.list('changes'), /连接已变化/);
  assert.deepEqual(calls, ['root']);
});

test('verified existing Quark objects release temporary files and stale upload sessions', async () => {
  const data = fixture(); const store = new FileStore(data.storage);
  const bytes = new TextEncoder().encode('attachment');
  const snapshot = await store.store(bytes); const source = await store.source(snapshot);
  const key = `objects/${snapshot.oid}`; const identity = 'account/root';
  const record = `.easy-github/quark-uploads/${await hash(new TextEncoder().encode(`${identity}/${key}`))}.json`;
  await data.storage.write(record, '{}');
  await data.storage.write(`${record}.tmp`, '{"taskId":"stale"}');
  const api = { list: async (parent: string) => parent === 'root'
    ? [{ fid: 'objects', file_name: '上传', dir: true, size: 0 }]
    : [{ fid: 'file', file_name: snapshot.oid, dir: false, size: bytes.length }] } as unknown as Quark;
  const drive = new QuarkDrive(api, data.storage, 'root', identity);
  drive.downloadFile = async (_key, path) => { await data.storage.write(path, bytes); return (await store.snapshot(path))!; };
  try { await drive.uploadFile(key, source); } finally { await source.close(); }
  assert.equal(data.files.has(`.easy-github/cloud-verify/${snapshot.oid}`), false);
  assert.equal(data.files.has(record), false);
  assert.equal(data.files.has(`${record}.tmp`), false);
});

test('Quark retries inspect completed remote upload when saving progress failed', async () => {
  const data = fixture(); const store = new FileStore(data.storage);
  const bytes = new TextEncoder().encode('attachment');
  const snapshot = await store.store(bytes); const source = await store.source(snapshot);
  let uploaded = false; let uploads = 0;
  const api = {
    list: async (parent: string) => parent === 'root'
      ? [{ fid: 'objects', file_name: '上传', dir: true, size: 0 }]
      : uploaded ? [{ fid: 'file', file_name: snapshot.oid, dir: false, size: bytes.length }] : [],
    upload: async (_parent: string, _name: string, _source: unknown, _checkpoint: unknown, progress: (size: number) => void) => {
      uploads++; uploaded = true; progress(bytes.length); return 'file';
    },
  } as unknown as Quark;
  const drive = new QuarkDrive(api, data.storage, 'root', 'test');
  drive.downloadFile = async (_key, path) => { await data.storage.write(path, bytes); return (await store.snapshot(path))!; };
  try {
    await assert.rejects(drive.uploadFile(`objects/${snapshot.oid}`, source, async () => { throw new Error('progress failed'); }), /progress failed/);
    await drive.uploadFile(`objects/${snapshot.oid}`, source);
    assert.equal(uploads, 1);
  } finally { await source.close(); }
});

test('Quark retry refreshes the directory when upload completion response is lost', async () => {
  const data = fixture(); const store = new FileStore(data.storage);
  const bytes = new TextEncoder().encode('attachment');
  const snapshot = await store.store(bytes); const source = await store.source(snapshot);
  let uploaded = false; let attempts = 0;
  const api = {
    list: async (parent: string) => parent === 'root'
      ? [{ fid: 'objects', file_name: '上传', dir: true, size: 0 }]
      : uploaded ? [{ fid: 'file', file_name: snapshot.oid, dir: false, size: bytes.length }] : [],
    upload: async () => { attempts++; uploaded = true; throw new Error('completion response lost'); },
  } as unknown as Quark;
  const drive = new QuarkDrive(api, data.storage, 'root', 'test');
  drive.downloadFile = async (_key, path) => { await data.storage.write(path, bytes); return (await store.snapshot(path))!; };
  try {
    await assert.rejects(drive.uploadFile(`objects/${snapshot.oid}`, source), /completion response lost/);
    await drive.uploadFile(`objects/${snapshot.oid}`, source);
    assert.equal(attempts, 1);
  } finally { await source.close(); }
});

test('Quark retry keeps the unfinished multipart session after a network failure', async () => {
  const data = fixture(); const store = new FileStore(data.storage);
  const snapshot = await store.store(new TextEncoder().encode('attachment')); const source = await store.source(snapshot);
  let attempts = 0;
  const session = { taskId: 'task', parent: 'objects', name: snapshot.oid, size: snapshot.size, sha1: snapshot.sha1, partSize: 5, parts: [] };
  const api = {
    list: async (parent: string) => parent === 'root' ? [{ fid: 'objects', file_name: '上传', dir: true, size: 0 }] : [],
    upload: async (_parent: string, _name: string, _source: unknown, checkpoint: (value: typeof session) => Promise<void>, _progress: unknown, previous?: typeof session) => {
      attempts++;
      if (attempts === 1) { await checkpoint(session); throw new Error('offline'); }
      assert.deepEqual(previous, session); return 'file';
    },
  } as unknown as Quark;
  const drive = new QuarkDrive(api, data.storage, 'root', 'test');
  try {
    await assert.rejects(drive.uploadFile(`objects/${snapshot.oid}`, source), /offline/);
    await drive.uploadFile(`objects/${snapshot.oid}`, source);
    assert.equal(attempts, 2);
  } finally { await source.close(); }
});

test('streamed snapshots, forward and backward ranges preserve hashes and detect mutations', async () => {
  const data = fixture(); const store = new FileStore(data.storage);
  data.virtual('large.bin', 9 * 1048576 + 9, 7);
  const file = (await store.snapshot('large.bin', true))!;
  assert.equal(file.bytes, undefined);
  assert.equal(file.oid, createHash('sha256').update(new Uint8Array(file.size).fill(7)).digest('hex'));
  assert.equal(file.gitOid, createHash('sha1').update(`blob ${file.size}\0`).update(new Uint8Array(file.size).fill(7)).digest('hex'));
  const source = await store.source(file);
  assert.deepEqual(await source.read(FILE_CHUNK, FILE_CHUNK + 9), new Uint8Array(9).fill(7));
  assert.deepEqual(await source.read(0, 7), new Uint8Array(7).fill(7));
  await assert.rejects(store.copy(file, 'large.bin'), /源文件相同/);
  data.virtual('large.bin', file.size, 8);
  await assert.rejects(source.read(8, 10), /发生变化/); await source.close();
});

test('resource URLs support bounded file reads when the adapter has no native stream', async () => {
  const data = fixture(); const size = FILE_CHUNK + 19; data.virtual('mobile.bin', size, 9);
  delete data.storage.adapter.openRead;
  data.storage.adapter.getResourcePath = path => `https://local.test/${path}`;
  const oldFetch = globalThis.fetch; let requests = 0;
  globalThis.fetch = async input => {
    assert.equal(String(input), 'https://local.test/mobile.bin'); requests++;
    let sent = 0;
    return new Response(new ReadableStream({ pull(controller) {
      if (sent === size) { controller.close(); return; }
      const length = Math.min(524288, size - sent); sent += length; controller.enqueue(new Uint8Array(length).fill(9));
    } }));
  };
  try {
    const store = new FileStore(data.storage); const snapshot = (await store.snapshot('mobile.bin'))!;
    assert.equal(snapshot.oid, createHash('sha256').update(new Uint8Array(size).fill(9)).digest('hex'));
    const source = await store.source(snapshot);
    try { assert.deepEqual(await source.read(FILE_CHUNK, size), new Uint8Array(19).fill(9)); }
    finally { await source.close(); }
    assert.equal(requests, 2); assert.equal(data.limits().largestRead, 0);
  } finally { globalThis.fetch = oldFetch; }
});

test('streamed Git text normalization handles split CRLF, UTF-8 and binary files', async () => {
  const data = fixture(); const store = new FileStore(data.storage);
  const text = '\ufeff' + 'a'.repeat(1048572) + '\r\n中😀\r\nlast\r';
  data.put('text.md', new TextEncoder().encode(text));
  const file = (await store.snapshot('text.md'))!;
  const normalized = new TextEncoder().encode(text.replace(/\r\n/g, '\n'));
  const expected = createHash('sha1').update(`blob ${normalized.length}\0`).update(normalized).digest('hex');
  assert.equal(await store.normalizedGitOid(file), expected);
  data.put('binary.bin', new Uint8Array([65, 0, 66]));
  assert.equal(await store.normalizedGitOid((await store.snapshot('binary.bin'))!), null);
  data.put('invalid.bin', new Uint8Array([65, 255, 66]));
  assert.equal(await store.normalizedGitOid((await store.snapshot('invalid.bin'))!), null);
});

test('streamed text comparison detects edits between normalization passes', async () => {
  const data = fixture(); const store = new FileStore(data.storage);
  data.virtual('large.md', FILE_CHUNK + 1, 65);
  const file = (await store.snapshot('large.md'))!;
  const open = data.storage.adapter.openRead!; let passes = 0;
  data.storage.adapter.openRead = async function* (path) {
    if (++passes === 2) data.virtual(path, FILE_CHUNK + 1, 66);
    yield* open(path);
  };
  await assert.rejects(store.normalizedGitOid(file), /发生变化/);
});

test('download resumes missing parts, repairs corrupted parts and rejects mismatched content', async () => {
  const data = fixture(); const size = FILE_CHUNK * 2 + 17;
  const oid = createHash('sha256').update(new Uint8Array(size).fill(3)).digest('hex');
  const store = new FileStore(data.storage); const calls: number[] = [];
  await assert.rejects(store.download('result', size, oid, async (start, end) => {
    calls.push(start); if (start === FILE_CHUNK) throw new Error('offline'); return new Uint8Array(end - start).fill(3);
  }, async () => {}), /offline/);
  data.virtual(`.easy-github/cloud-downloads/${oid}/0`, FILE_CHUNK, 8);
  calls.length = 0;
  const file = await store.download('result', size, oid, async (start, end) => { calls.push(start); return new Uint8Array(end - start).fill(3); }, async () => {});
  assert.deepEqual(calls, [0, FILE_CHUNK, FILE_CHUNK * 2]); assert.equal(file.oid, oid);
  await assert.rejects(store.download('bad', 17, oid, async () => new Uint8Array(17), async () => {}), /校验失败/);
  assert.equal(data.files.has(`.easy-github/cloud-downloads/${oid}/parts.json`), false);
  assert.equal(data.files.has('bad'), false);
});

test('a download can stop during final hashing and resume without fetching its verified block again', async () => {
  const data = fixture();
  const bytes = new Uint8Array(FILE_CHUNK).fill(9);
  const oid = createHash('sha256').update(bytes).digest('hex');
  let assembling = false, checkpoints = 0;
  const store = new FileStore(data.storage, async () => {
    if (assembling && ++checkpoints === 3) throw new Error('paused');
  });
  await assert.rejects(store.download('note.bin', bytes.length, oid, async () => bytes,
    async () => { assembling = true; }), /paused/);
  assert.equal(data.files.has('note.bin'), false);
  const result = await store.download('note.bin', bytes.length, oid, async () => {
    throw new Error('unexpected network read');
  }, async () => {});
  assert.equal(result.oid, oid);
  assert.equal(result.sha1, createHash('sha1').update(bytes).digest('hex'));
});

test('downloads of the same object serialize across stores and release the queue on failure', async () => {
  const data = fixture(); const bytes = new Uint8Array(17).fill(4);
  const oid = createHash('sha256').update(bytes).digest('hex');
  let unblock!: () => void; let started!: () => void; let secondStarted = false;
  const blocked = new Promise<void>(resolve => { unblock = resolve; });
  const firstStarted = new Promise<void>(resolve => { started = resolve; });
  const first = new FileStore(data.storage).download('first', bytes.length, oid, async () => {
    started(); await blocked; throw new Error('interrupted');
  }, async () => {});
  await firstStarted;
  const second = new FileStore(data.storage).download('second', bytes.length, oid, async () => {
    secondStarted = true; return bytes;
  }, async () => {});
  const otherBytes = new Uint8Array(17).fill(5);
  const otherOid = createHash('sha256').update(otherBytes).digest('hex');
  assert.equal((await new FileStore(data.storage).download('other', otherBytes.length, otherOid,
    async () => otherBytes, async () => {})).oid, otherOid);
  assert.equal(secondStarted, false);
  unblock();
  await assert.rejects(first, /interrupted/);
  assert.equal((await second).oid, oid);
  assert.equal(secondStarted, true);
});

test('interrupted installation preserves originals and surfaces intervening edits for selection', async () => {
  const data = fixture(); const store = new FileStore(data.storage);
  data.virtual('note.bin', FILE_CHUNK + 1, 1); data.virtual('incoming', FILE_CHUNK + 1, 2);
  const before = (await store.snapshot('note.bin'))!; const after = (await store.snapshot('incoming'))!;
  const rename = data.storage.adapter.rename;
  data.storage.adapter.rename = async (from, to) => {
    if (from.endsWith('/payload')) throw new Error('interrupted'); await rename(from, to);
  };
  await assert.rejects(store.install('note.bin', before, after), /interrupted/);
  assert.equal(data.files.has('note.bin'), false);
  data.virtual('note.bin', FILE_CHUNK + 1, 9); data.storage.adapter.rename = rename;
  let conflict = '';
  await store.recover(async value => { conflict = value.path; assert.equal(value.remote, after.oid); });
  assert.equal(conflict, 'note.bin'); assert.equal(data.files.get('note.bin')!.fill, 9);
  assert.ok([...data.files].some(([path, value]) => path.startsWith('.easy-github/cloud-recovery/') && value.fill === 1));
  await store.recover();
});

test('mobile large attachment installation pauses before modifying local or downloaded files', async () => {
  const data = fixture(); data.virtual('target.bin', FILE_CHUNK + 1, 1); data.virtual('incoming', FILE_CHUNK + 1, 2);
  const storage = new Storage(data.storage.adapter, undefined, undefined, mobileAttachmentGuard);
  const store = new FileStore(storage); const before = (await store.snapshot('target.bin'))!; const after = (await store.snapshot('incoming'))!;
  await assert.rejects(store.install('target.bin', before, after), /暂停自动处理.*incoming/);
  assert.equal(data.files.get('target.bin')!.fill, 1); assert.equal(data.files.get('incoming')!.fill, 2);
  assert.equal([...data.files.keys()].some(path => path.endsWith('/install.json')), false);
  await assert.rejects(store.install('new.bin', null, after), /暂停自动处理/);
  assert.equal(data.files.has('new.bin'), false);
  data.virtual('small', 5, 3); const small = (await store.snapshot('small'))!;
  await assert.rejects(store.install('target.bin', before, small), /暂停自动处理/);
  await assert.rejects(store.install('small-target.bin', null, small), /暂停自动处理/);
  await store.install('small-target.md', null, small);
  assert.equal(data.files.get('small-target.md')!.fill, 3);
});

test('mobile recovery pauses old large-file installs and identifies the original backup', async () => {
  const data = fixture(); data.virtual('target.bin', FILE_CHUNK + 1, 1); data.virtual('incoming', FILE_CHUNK + 1, 2);
  const old = new FileStore(data.storage); const before = (await old.snapshot('target.bin'))!; const after = (await old.snapshot('incoming'))!;
  const rename = data.storage.adapter.rename;
  data.storage.adapter.rename = async (from, to) => { if (from.endsWith('/payload')) throw new Error('interrupted'); await rename(from, to); };
  await assert.rejects(old.install('target.bin', before, after), /interrupted/);
  data.storage.adapter.rename = rename;
  const mobile = new FileStore(new Storage(data.storage.adapter, undefined, undefined, mobileAttachmentGuard));
  await assert.rejects(mobile.recover(), /暂停自动处理.*原文件保存在.*下载副本保存在/);
  assert.equal(data.files.has('target.bin'), false);
  assert.ok([...data.files].some(([path, file]) => path.startsWith('.easy-github/cloud-recovery/') && file.fill === 1));
  assert.ok([...data.files].some(([path, file]) => path.endsWith('/payload') && file.fill === 2));
});

test('completed and abandoned empty installation folders are removed without touching payloads', async () => {
  const data = fixture(); const store = new FileStore(data.storage);
  const incoming = await store.store(new Uint8Array([1, 2, 3]));
  await store.install('image.bin', null, incoming);
  const root = '.easy-github/cloud-installs';
  assert.deepEqual((await data.storage.adapter.list(root)).folders, []);
  const empty = `${root}/${crypto.randomUUID()}`; const retained = `${root}/${crypto.randomUUID()}`;
  await data.storage.mkdir(empty); await data.storage.write(`${retained}/payload`, new Uint8Array([9]));
  await store.recover();
  assert.equal(await data.storage.adapter.exists(empty), false);
  assert.equal(await data.storage.adapter.exists(`${retained}/payload`), true);
});

test('a corrupt staged attachment does not move the original during installation', async () => {
  const data = fixture(); data.virtual('target.bin', FILE_CHUNK + 1, 1); data.virtual('incoming', FILE_CHUNK + 1, 2);
  const store = new FileStore(data.storage); const before = (await store.snapshot('target.bin'))!; const after = (await store.snapshot('incoming'))!;
  const save = data.storage.atomicJson.bind(data.storage);
  data.storage.atomicJson = async (path, value) => {
    await save(path, value);
    if (path.endsWith('/install.json')) data.virtual(`${path.slice(0, -'/install.json'.length)}/payload`, FILE_CHUNK + 1, 7);
  };
  await assert.rejects(store.install('target.bin', before, after), /暂存校验失败/);
  assert.equal(data.files.get('target.bin')?.fill, 1);
});

test('a local change during staging leaves no orphaned temporary attachment', async () => {
  const data = fixture(); data.virtual('target.bin', FILE_CHUNK + 1, 1); data.virtual('incoming', FILE_CHUNK + 1, 2);
  const store = new FileStore(data.storage); const before = (await store.snapshot('target.bin'))!; const after = (await store.snapshot('incoming'))!;
  const append = data.storage.adapter.appendBinary!; let changed = false;
  data.storage.adapter.appendBinary = async (path, bytes) => {
    await append(path, bytes);
    if (!changed && path.endsWith('/payload')) { changed = true; data.virtual('target.bin', FILE_CHUNK + 1, 9); }
  };
  await assert.rejects(store.install('target.bin', before, after), /发生变化/);
  assert.equal(data.files.get('target.bin')!.fill, 9);
  assert.equal([...data.files.keys()].some(path => path.endsWith('/payload')), false);
});

test('a failed staging cleanup reports its location while preserving the local edit', async () => {
  const data = fixture(); data.virtual('target.bin', FILE_CHUNK + 1, 1); data.virtual('incoming', FILE_CHUNK + 1, 2);
  const store = new FileStore(data.storage); const before = (await store.snapshot('target.bin'))!; const after = (await store.snapshot('incoming'))!;
  const append = data.storage.adapter.appendBinary!; const remove = data.storage.adapter.remove; let changed = false;
  data.storage.adapter.appendBinary = async (path, bytes) => {
    await append(path, bytes);
    if (!changed && path.endsWith('/payload')) { changed = true; data.virtual('target.bin', FILE_CHUNK + 1, 9); }
  };
  data.storage.adapter.remove = async path => { if (path.endsWith('/payload')) throw new Error('disk error'); await remove(path); };
  let message = '';
  try { await store.install('target.bin', before, after); } catch (error) { message = (error as Error).message; }
  const staged = [...data.files.keys()].find(path => path.endsWith('/payload'))!;
  assert.ok(staged); assert.match(message, /清理失败/); assert.ok(message.includes(staged));
  assert.equal(data.files.get('target.bin')!.fill, 9);
});

test('recovery removes an interrupted staging copy without changing the original', async () => {
  const data = fixture(); data.virtual('target.bin', FILE_CHUNK + 1, 1); data.virtual('incoming', FILE_CHUNK + 1, 2);
  const store = new FileStore(data.storage); const before = (await store.snapshot('target.bin'))!; const after = (await store.snapshot('incoming'))!;
  const append = data.storage.adapter.appendBinary!; const remove = data.storage.adapter.remove;
  data.storage.adapter.appendBinary = async (path, bytes) => { await append(path, bytes); if (path.endsWith('/payload')) throw new Error('interrupted'); };
  data.storage.adapter.remove = async path => { if (path.endsWith('/payload')) throw new Error('cleanup interrupted'); await remove(path); };
  await assert.rejects(store.install('target.bin', before, after), /清理失败/);
  assert.ok([...data.files.keys()].some(path => path.endsWith('/install.json')));
  data.storage.adapter.appendBinary = append; data.storage.adapter.remove = remove;
  await store.recover();
  assert.equal(data.files.get('target.bin')!.fill, 1);
  assert.equal([...data.files.keys()].some(path => path.endsWith('/payload')), false);
});

test('recovery waits for an active attachment installation before inspecting staging files', async () => {
  const data = fixture(); data.virtual('target.bin', FILE_CHUNK + 1, 1); data.virtual('incoming', FILE_CHUNK + 1, 2);
  const store = new FileStore(data.storage); const other = new FileStore(data.storage);
  const before = (await store.snapshot('target.bin'))!; const after = (await store.snapshot('incoming'))!;
  let entered!: () => void; let release!: () => void; let paused = false;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const append = data.storage.adapter.appendBinary!;
  data.storage.adapter.appendBinary = async (path, bytes) => {
    await append(path, bytes);
    if (!paused && path.endsWith('/payload')) { paused = true; entered(); await gate; }
  };
  const installing = store.install('target.bin', before, after); await started;
  const recovering = other.recover();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok([...data.files.keys()].some(path => path.endsWith('/payload')));
  release(); await Promise.all([installing, recovering]);
  assert.equal(data.files.get('target.bin')!.fill, 2);
  assert.equal([...data.files.keys()].some(path => path.endsWith('/install.json')), false);
});

test('atomic installation preserves a file created after the final existence check', async () => {
  const data = fixture();
  data.virtual('incoming', FILE_CHUNK + 1, 2);
  const storage = new Storage(data.storage.adapter, undefined, async (_source, destination) => {
    data.virtual(destination, FILE_CHUNK + 1, 9);
    throw Object.assign(new Error('exists'), { code: 'EEXIST' });
  });
  const store = new FileStore(storage); const after = (await store.snapshot('incoming'))!;
  await assert.rejects(store.install('target.bin', null, after), /新修改/);
  assert.equal(data.files.get('target.bin')!.fill, 9);
  assert.ok([...data.files.keys()].some(path => path.endsWith('/payload')));
});

test('atomic installation failure never falls back to an overwriting rename', async () => {
  const data = fixture(); data.virtual('incoming', FILE_CHUNK + 1, 2);
  let targetRenames = 0; const rename = data.storage.adapter.rename;
  data.storage.adapter.rename = async (from, to) => { if (to === 'target.bin') targetRenames++; await rename(from, to); };
  const storage = new Storage(data.storage.adapter, undefined, async () => { throw Object.assign(new Error('unsupported'), { code: 'EXDEV' }); });
  const store = new FileStore(storage); const after = (await store.snapshot('incoming'))!;
  await assert.rejects(store.install('target.bin', null, after), /unsupported/);
  assert.equal(targetRenames, 0);
  assert.equal(data.files.has('target.bin'), false);
  assert.ok([...data.files.keys()].some(path => path.endsWith('/payload')));
});

test('an unsupported atomic install identifies the preserved original for recovery', async () => {
  const data = fixture(); data.virtual('target.bin', FILE_CHUNK + 1, 1); data.virtual('incoming', FILE_CHUNK + 1, 2);
  const storage = new Storage(data.storage.adapter, undefined, async () => { throw new Error('not supported'); });
  const store = new FileStore(storage); const before = (await store.snapshot('target.bin'))!; const after = (await store.snapshot('incoming'))!;
  let message = '';
  try { await store.install('target.bin', before, after); } catch (error) { message = (error as Error).message; }
  const backup = [...data.files.keys()].find(path => path.startsWith('.easy-github/cloud-recovery/') && path.endsWith('/target.bin'))!;
  assert.ok(backup); assert.match(message, /原文件保存在/); assert.ok(message.includes(backup));
  assert.equal(data.files.get(backup)!.fill, 1);
});

test('failed atomic preflight leaves the original at its current path', async () => {
  const data = fixture(); data.virtual('target.bin', FILE_CHUNK + 1, 1); data.virtual('incoming', FILE_CHUNK + 1, 2);
  let attempted = false;
  const install = Object.assign(async () => { attempted = true; }, { preflight: async () => { throw new Error('unsupported filesystem'); } });
  const storage = new Storage(data.storage.adapter, undefined, install);
  const store = new FileStore(storage);
  const before = (await store.snapshot('target.bin'))!; const after = (await store.snapshot('incoming'))!;
  await assert.rejects(store.install('target.bin', before, after), /unsupported filesystem/);
  assert.equal(attempted, false); assert.equal(data.files.get('target.bin')!.fill, 1);
});

test('recovery removes the staged link after installation was interrupted during cleanup', async () => {
  const data = fixture(); data.virtual('incoming', FILE_CHUNK + 1, 2);
  const storage = new Storage(data.storage.adapter, undefined, async (source, destination) => {
    data.files.set(destination, data.files.get(source)!);
  });
  const store = new FileStore(storage); const after = (await store.snapshot('incoming'))!;
  const remove = data.storage.adapter.remove; let interrupted = false;
  data.storage.adapter.remove = async path => {
    if (!interrupted && path.endsWith('/payload')) { interrupted = true; throw new Error('interrupted'); }
    await remove(path);
  };
  await assert.rejects(store.install('target.bin', null, after), /interrupted/);
  assert.ok([...data.files.keys()].some(path => path.endsWith('/payload')));
  await store.recover();
  assert.equal(data.files.get('target.bin')!.fill, 2);
  assert.equal([...data.files.keys()].some(path => path.endsWith('/payload')), false);
});

test('interrupted file installations are recovered only by their originating connection', async () => {
  const data = fixture(); data.virtual('note.bin', 9, 1); data.virtual('incoming', 9, 2);
  const a = new FileStore(data.storage, async () => {}, () => {}, '.easy-github/installs', '.easy-github/recovery', 'account-a');
  const b = new FileStore(data.storage, async () => {}, () => {}, '.easy-github/installs', '.easy-github/recovery', 'account-b');
  const before = (await a.snapshot('note.bin'))!; const after = (await a.snapshot('incoming'))!;
  const rename = data.storage.adapter.rename;
  data.storage.adapter.rename = async (from, to) => {
    if (from.endsWith('/payload')) throw new Error('interrupted'); await rename(from, to);
  };
  await assert.rejects(a.install('note.bin', before, after), /interrupted/);
  data.storage.adapter.rename = rename;
  await assert.rejects(b.recover(), /切回原网盘/);
  assert.equal(data.files.has('note.bin'), false);
  assert.ok([...data.files].some(([path, value]) => path.startsWith('.easy-github/recovery/') && value.fill === 1));
  await a.recover();
  assert.equal(data.files.get('note.bin')?.fill, 2);
});

test('legacy installation records with no connection are preserved for manual review', async () => {
  const data = fixture(); data.virtual('note.bin', 9, 1); data.virtual('incoming', 9, 2);
  const legacy = new FileStore(data.storage); const current = new FileStore(data.storage, async () => {}, () => {},
    '.easy-github/cloud-installs', '.easy-github/cloud-recovery', 'account-a');
  const before = (await legacy.snapshot('note.bin'))!; const after = (await legacy.snapshot('incoming'))!;
  const rename = data.storage.adapter.rename;
  data.storage.adapter.rename = async (from, to) => { if (from.endsWith('/payload')) throw new Error('interrupted'); await rename(from, to); };
  await assert.rejects(legacy.install('note.bin', before, after), /interrupted/);
  data.storage.adapter.rename = rename;
  await assert.rejects(current.recover(), /旧版恢复记录.*\.easy-github\/cloud-recovery/);
  assert.ok([...data.files].some(([path, value]) => path.startsWith('.easy-github/cloud-recovery/') && value.fill === 1));
  assert.ok([...data.files].some(([path]) => path.endsWith('/install.json')));
});

test('each connection can finish its own interrupted tasks before reporting other connections', async () => {
  const data = fixture();
  const a = new FileStore(data.storage, async () => {}, () => {}, '.easy-github/installs', '.easy-github/recovery', 'account-a');
  const b = new FileStore(data.storage, async () => {}, () => {}, '.easy-github/installs', '.easy-github/recovery', 'account-b');
  data.virtual('a.bin', 9, 1); data.virtual('b.bin', 9, 2); data.virtual('incoming', 9, 3);
  const after = (await a.snapshot('incoming'))!; const rename = data.storage.adapter.rename;
  data.storage.adapter.rename = async (from, to) => { if (from.endsWith('/payload')) throw new Error('interrupted'); await rename(from, to); };
  // Put B first to ensure recovery does not depend on directory listing order.
  await assert.rejects(b.install('b.bin', (await b.snapshot('b.bin'))!, after), /interrupted/);
  await assert.rejects(a.install('a.bin', (await a.snapshot('a.bin'))!, after), /interrupted/);
  data.storage.adapter.rename = rename;
  await assert.rejects(a.recover(), /切回原网盘/);
  assert.equal(data.files.get('a.bin')?.fill, 3);
  assert.equal(data.files.has('b.bin'), false);
  await b.recover();
  assert.equal(data.files.get('b.bin')?.fill, 3);
  await a.recover();
});


test('a new local edit created during staging validation survives final installation', async () => {
  const data = fixture(); const store = new FileStore(data.storage);
  data.virtual('note.bin', FILE_CHUNK + 1, 1); data.virtual('incoming', FILE_CHUNK + 1, 2);
  const before = (await store.snapshot('note.bin'))!; const after = (await store.snapshot('incoming'))!;
  let held = false; const rename = data.storage.adapter.rename; const openRead = data.storage.adapter.openRead!;
  data.storage.adapter.rename = async (from, to) => { await rename(from, to); if (from === 'note.bin') held = true; };
  data.storage.adapter.openRead = async function* (path) {
    if (held && path.endsWith('/payload')) { data.virtual('note.bin', FILE_CHUNK + 1, 9); held = false; }
    yield* openRead(path);
  };
  await assert.rejects(store.install('note.bin', before, after), /出现新修改/);
  assert.equal(data.files.get('note.bin')!.fill, 9);
});

test('recovery rejects protected destinations and modified journal paths before touching files', async () => {
  const data = fixture(); const id = crypto.randomUUID(); const directory = `.easy-github/cloud-installs/${id}`;
  const store = new FileStore(data.storage, async () => {}, path => { if (path.startsWith('.git/')) throw new Error('protected'); });
  const task = { path: '.git/config', before: null, after: null, stage: `${directory}/payload`, backup: `.easy-github/cloud-recovery/${id}/.git/config`, phase: 'held' };
  await data.storage.atomicJson(`${directory}/install.json`, task);
  await assert.rejects(store.recover(), /protected/);
  await data.storage.atomicJson(`${directory}/install.json`, { ...task, path: 'note.md', backup: 'outside' });
  await assert.rejects(store.recover(), /恢复记录格式/);
});

test('one GiB production snapshot and resumed download keep reads and writes bounded', { timeout: 300000 }, async () => {
  const data = fixture(); const size = 1024 * 1048576;
  data.virtual('one-gib.bin', size, 6);
  const store = new FileStore(data.storage); const file = (await store.snapshot('one-gib.bin'))!;
  const expected256 = createHash('sha256'); const expected1 = createHash('sha1'); const chunk = new Uint8Array(FILE_CHUNK).fill(6);
  for (let index = 0; index < 256; index++) { expected256.update(chunk); expected1.update(chunk); }
  assert.equal(file.oid, expected256.digest('hex')); assert.equal(file.sha1, expected1.digest('hex'));
  let calls = 0;
  await assert.rejects(store.download('downloaded', size, file.oid, async () => { if (++calls === 128) throw new Error('offline'); return chunk; }, async () => {}), /offline/);
  calls = 0;
  const downloaded = await store.download('downloaded', size, file.oid, async () => { calls++; return chunk; }, async () => {});
  assert.equal(calls, 129); assert.equal(downloaded.oid, file.oid); assert.equal(downloaded.sha1, file.sha1);
  assert.equal(data.files.get('downloaded')!.size, size);
  assert.ok(data.limits().largestRead <= FILE_CHUNK); assert.ok(data.limits().largestAppend <= FILE_CHUNK);
});

test('cloud large-file production paths upload, download, resolve conflicts and retain deleted content', { timeout: 120000 }, async () => {
  const remote = fixture(); let downloaded = 0;
  const connect = (data: ReturnType<typeof fixture>) => {
    const drive: CloudDrive = {
      list: async prefix => [...remote.files.keys()].filter(key => key.startsWith(prefix + '/')),
      upload: async (key, bytes) => { await remote.storage.write(key, bytes); },
      download: key => remote.storage.read(key),
      stat: async key => { const file = remote.files.get(key); return file ? { size: file.size } : null; },
      move: (from, to) => remote.storage.adapter.rename(from, to),
      uploadFile: async (key, source, progress) => {
        await remote.storage.write(key, new Uint8Array());
        for (let offset = 0; offset < source.size; offset += FILE_CHUNK) {
          const bytes = await source.read(offset, Math.min(offset + FILE_CHUNK, source.size));
          await remote.storage.adapter.appendBinary!(key, new Uint8Array(bytes).buffer);
          await progress?.(offset + bytes.length);
        }
      },
      downloadFile: async (key, target, progress) => {
        const file = remote.files.get(key)!; downloaded++;
        return new FileStore(data.storage).download(target, file.size, key.slice('objects/'.length),
          async (start, end) => new Uint8Array(end - start).fill(file.fill!), progress);
      },
    };
    return new CloudSync(data.storage, drive, '.easy-github/cloud/test.json', async () => [...data.files.keys()].filter(path => !path.startsWith('.')),
      new Transfers(data.storage, () => {}), 'cloud');
  };
  const one = fixture(); const two = fixture(); const a = connect(one); const b = connect(two);
  const size = 32 * 1048576 + 1;
  one.virtual('large.bin', size, 1); await a.sync(); await b.sync();
  assert.equal(two.files.get('large.bin')!.size, size); assert.equal(two.files.get('large.bin')!.fill, 1);
  assert.equal(await a.needsSync(), false);
  one.virtual('large.bin', size, 4); await a.sync(); await b.sync();
  assert.equal(two.files.get('large.bin')!.fill, 4);
  one.virtual('large.bin', size, 2); two.virtual('large.bin', size, 3); await b.sync();
  const before = downloaded;
  await assert.rejects(a.sync(), /冲突/); assert.equal(downloaded, before);
  const versions = await a.versions('large.bin'); assert.equal(versions.local, null); assert.equal(versions.remote, null);
  assert.equal(versions.attachments.local!.size, size); assert.equal(versions.attachments.remote!.size, size);
  await a.resolve('large.bin', 'remote', versions.conflict); assert.equal(one.files.get('large.bin')!.fill, 3);
  await a.sync(); await one.storage.remove('large.bin'); await a.sync(); await b.sync();
  assert.equal(two.files.has('large.bin'), false);
  assert.ok([...remote.files.keys()].some(key => key.startsWith('Trash/')));
});
