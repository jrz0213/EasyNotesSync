import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DropboxDrive } from '../src/dropbox-drive';
import { Storage, type StorageAdapter } from '../src/storage';
import type { Dropbox, DropboxEntry } from '../src/dropbox';
import type { DropboxResumableUpload } from '../src/dropbox-resume';
import { CloudSync } from '../src/cloud';
import { Transfers } from '../src/transfers';
import type { Request } from '../src/network';

test('Dropbox sync confines operations to the selected folder and archives by file id', async () => {
  const folders = new Set(['', '/选中']); const files = new Map<string, { id: string; rev: string; bytes: Uint8Array }>();
  const api = {
    currentContentHash: async (entry: { path: string }) => {
      const digest = createHash('sha256').update(files.get(entry.path)!.bytes).digest();
      return createHash('sha256').update(digest).digest('hex');
    },
    listEntries: async (parent: string) => [
      ...[...folders].filter(path => path && path.slice(0, path.lastIndexOf('/')) === parent).map(path => ({ kind: 'folder', id: `id:${path}`, name: path.split('/').at(-1)!, path })),
      ...[...files].filter(([path]) => path.slice(0, path.lastIndexOf('/')) === parent).map(([path, file]) => ({ kind: 'file', id: file.id, name: path.split('/').at(-1)!, path, rev: file.rev, size: file.bytes.length })),
    ] as DropboxEntry[],
    createFolder: async (path: string) => { folders.add(path); },
    moveFile: async (id: string, dest: string, rev: string) => {
      assert.equal(files.has(dest), false); const found = [...files].find(([, value]) => value.id === id && value.rev === rev);
      assert.ok(found); files.set(dest, found[1]); files.delete(found[0]);
    },
  } as unknown as Dropbox;
  const local = new Map<string, Uint8Array>(); const localFolders = new Set(['']);
  const storage = new Storage({ exists: async p => local.has(p) || localFolders.has(p),
    stat: async p => local.has(p) ? { type: 'file', size: local.get(p)!.length, mtime: 1, ctime: 1 } : localFolders.has(p) ? { type: 'folder', size: 0, mtime: 1, ctime: 1 } : null,
    mkdir: async p => { localFolders.add(p); }, writeBinary: async (p, b) => { local.set(p, new Uint8Array(b)); },
    readBinary: async p => new Uint8Array(local.get(p)!).buffer, remove: async p => { local.delete(p); },
  } as StorageAdapter);
  const uploader = { clearAfterVerified: async () => {}, upload: async (target: { path: string }, _token: string, source: { size: number; read(a: number, b: number): Promise<Uint8Array> }) => {
    assert.ok(!files.has(target.path)); files.set(target.path, { id: 'id:file', rev: 'abc123', bytes: await source.read(0, source.size) });
  } } as unknown as DropboxResumableUpload;
  const auth = { accountId: 'test', appKey: 'app', accessToken: 'token', refreshToken: 'refresh', expiresAt: Date.now() + 3600000 };
  const drive = new DropboxDrive(api, storage, uploader, async () => { throw new Error('unexpected'); }, async () => auth, () => {}, async () => {}, '/选中');
  const data = new TextEncoder().encode('archive');
  await drive.upload('staging/unique', data); drive.reset();
  await drive.upload('staging/unique', data);
  await assert.rejects(drive.upload('staging/unique', new Uint8Array(data.length)), /不同内容/);
  assert.deepEqual(await drive.list('staging'), ['staging/unique']);
  await drive.move('staging/unique', 'Trash/unique');
  assert.ok(files.has('/选中/EasyNotesSync/Trash/unique'));
  assert.equal(files.has('/选中/EasyNotesSync/staging/unique'), false);
  await assert.rejects(drive.move('../escape', 'Trash/escape'), /路径无效/);
});

test('concurrent Dropbox lookups share requests and an invalidated response cannot hide a new file', async () => {
  let calls = 0;
  let finish!: (rows: DropboxEntry[]) => void;
  let started!: () => void;
  const waiting = new Promise<void>(resolve => { started = resolve; });
  const api = { listEntries: async (path: string) => {
    if (path) return [{ kind: 'file', name: 'note', size: 7 }];
    calls++;
    if (calls === 1) { started(); return new Promise<DropboxEntry[]>(resolve => { finish = resolve; }); }
    return [{ kind: 'folder', name: 'EasyNotesSync' }];
  } } as unknown as Dropbox;
  const drive = new DropboxDrive(api, {} as Storage, {} as DropboxResumableUpload, async () => { throw Error(); },
    async () => { throw Error(); }, () => {});
  const old = Promise.all([drive.stat('note'), drive.stat('note')]);
  await waiting;
  drive.reset();
  assert.deepEqual(await drive.stat('note'), { size: 7 });
  finish([]);
  assert.deepEqual(await old, [{ size: 7 }, { size: 7 }]);
  assert.equal(calls, 2);
});

test('two Dropbox clients synchronize edits and archive deletions', async () => {
  const folders = new Set(['']);
  const files = new Map<string, { id: string; rev: string; bytes: Uint8Array }>(); let sequence = 0;
  const api = {
    currentContentHash: async () => null,
    listEntries: async (parent: string) => [
      ...[...folders].filter(path => path && path.slice(0, path.lastIndexOf('/')) === parent).map(path => ({ kind: 'folder', id: `id:${path}`, name: path.split('/').at(-1)!, path })),
      ...[...files].filter(([path]) => path.slice(0, path.lastIndexOf('/')) === parent).map(([path, file]) => ({ kind: 'file', id: file.id, name: path.split('/').at(-1)!, path, rev: file.rev, size: file.bytes.length })),
    ] as DropboxEntry[],
    createFolder: async (path: string) => { folders.add(path); },
    moveFile: async (id: string, dest: string, rev: string) => {
      if (files.has(dest)) throw new Error('conflict'); const found = [...files].find(([, value]) => value.id === id && value.rev === rev);
      if (!found) throw new Error('missing'); files.set(dest, found[1]); files.delete(found[0]);
    },
  } as unknown as Dropbox;
  const byRev = (rev: string) => [...files.values()].find(file => `rev:${file.rev}` === rev);
  let corruptDownload = false;
  const send: Request = async (_url, _method, headers) => {
    const args = JSON.parse(headers!['Dropbox-API-Arg']); const item = byRev(args.path);
    if (!item) return { status: 404, headers: {} as Record<string, string>, body: new Uint8Array() };
    const digest = createHash('sha256').update(item.bytes.length ? createHash('sha256').update(item.bytes).digest() : Buffer.alloc(0)).digest('hex');
    return { status: 200, headers: { 'Dropbox-API-Result': JSON.stringify({ id: item.id, rev: item.rev, size: item.bytes.length, content_hash: digest }) },
      body: corruptDownload ? new Uint8Array(item.bytes.length) : item.bytes };
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, options: RequestInit) => {
    const headers = new Headers(options.headers); const item = byRev(JSON.parse(headers.get('Dropbox-API-Arg')!).path);
    if (!item) return new Response('', { status: 404 });
    const match = /^bytes=(\d+)-(\d+)$/.exec(headers.get('Range')!)!; const start = Number(match[1]), end = Number(match[2]);
    return new Response(item.bytes.slice(start, end + 1), { status: 206, headers: { 'content-range': `bytes ${start}-${end}/${item.bytes.length}`,
      'dropbox-api-result': JSON.stringify({ id: item.id, rev: item.rev, size: item.bytes.length }) } });
  }) as typeof fetch;
  const uploader = { clearAfterVerified: async () => {}, upload: async (target: { path: string }, _token: string, source: { size: number; read(a: number, b: number): Promise<Uint8Array> }) => {
    if (files.has(target.path)) throw new Error('duplicate'); const id = ++sequence;
    files.set(target.path, { id: `id:${id}`, rev: id.toString(16), bytes: await source.read(0, source.size) });
  } } as unknown as DropboxResumableUpload;
  const auth = { accountId: 'test', appKey: 'app', accessToken: 'token', refreshToken: 'refresh', expiresAt: Date.now() + 3600000 };
  const make = () => {
    const local = new Map<string, Uint8Array>(), dirs = new Set(['']); let clock = 1; const times = new Map<string, number>();
    const adapter = { exists: async (p: string) => local.has(p) || dirs.has(p),
      stat: async (p: string) => local.has(p) ? { type: 'file', size: local.get(p)!.length, mtime: times.get(p) ?? 1, ctime: 1 } : dirs.has(p) ? { type: 'folder', size: 0, mtime: 1, ctime: 1 } : null,
      list: async (p: string) => ({ files: [...local.keys()].filter(x => x.slice(0, x.lastIndexOf('/')) === p || !p && !x.includes('/')),
        folders: [...dirs].filter(x => x && (x.slice(0, x.lastIndexOf('/')) === p || !p && !x.includes('/'))) }),
      mkdir: async (p: string) => { dirs.add(p); }, readBinary: async (p: string) => new Uint8Array(local.get(p)!).buffer,
      writeBinary: async (p: string, b: ArrayBuffer) => { local.set(p, new Uint8Array(b)); times.set(p, ++clock); },
      appendBinary: async (p: string, b: ArrayBuffer) => { const prior = local.get(p) ?? new Uint8Array(); const next = new Uint8Array(prior.length + b.byteLength); next.set(prior); next.set(new Uint8Array(b), prior.length); local.set(p, next); times.set(p, ++clock); },
      remove: async (p: string) => { local.delete(p); }, rename: async (a: string, b: string) => { local.set(b, local.get(a)!); local.delete(a); times.set(b, ++clock); },
    } as StorageAdapter;
    const storage = new Storage(adapter); const drive = new DropboxDrive(api, storage, uploader, send, async () => auth, () => {});
    const sync = new CloudSync(storage, drive, '.easy-github/state.json', async () => [...local.keys()].filter(p => !p.startsWith('.')), new Transfers(storage, () => {}), 'Dropbox');
    return { storage, sync };
  };
  try {
    const a = make(), b = make();
    await a.storage.write('note.md', 'one'); await a.sync.sync();
    corruptDownload = true;
    await assert.rejects(b.sync.sync(), /Dropbox 下载内容或版本不一致/);
    assert.equal(await b.storage.adapter.exists('note.md'), false);
    corruptDownload = false;
    await b.sync.sync();
    assert.equal(await b.storage.text('note.md'), 'one');
    await a.storage.write('note.md', 'changed'); a.sync.invalidate('note.md'); await a.sync.sync(); await b.sync.sync();
    assert.equal(await b.storage.text('note.md'), 'changed');
    await a.storage.remove('note.md'); a.sync.invalidate('note.md'); await a.sync.sync(); await b.sync.sync();
    assert.equal(await b.storage.adapter.exists('note.md'), false);
    assert.ok([...files.keys()].some(path => path.includes('/Trash/')));
    await a.storage.write('conflict.md', 'base'); a.sync.invalidate('conflict.md'); await a.sync.sync(); await b.sync.sync();
    await a.storage.write('conflict.md', 'device A'); a.sync.invalidate('conflict.md');
    await b.storage.write('conflict.md', 'device B'); b.sync.invalidate('conflict.md');
    await a.sync.sync(); await assert.rejects(b.sync.sync(), /冲突/);
    assert.equal(await b.storage.text('conflict.md'), 'device B');
  } finally { globalThis.fetch = originalFetch; }
});
