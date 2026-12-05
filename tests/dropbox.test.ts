import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Dropbox, type DropboxConnection } from '../src/dropbox';
const connection = (): DropboxConnection => ({ appKey: 'appkey123', accountId: 'account', accessToken: 'secret', refreshToken: 'refresh', expiresAt: Date.now() + 3600000 });
const reply = (data: unknown, status = 200) => ({ status, headers: {}, body: new TextEncoder().encode(JSON.stringify(data)) });

test('Dropbox reads account and all directory pages using a stable connection', async () => {
  const auth = connection(), calls: string[] = [];
  const api = new Dropbox(async (url, _method, headers, body) => {
    calls.push(url); assert.equal(headers?.Authorization, 'Bearer secret');
    if (url.endsWith('/users/get_current_account')) { assert.equal(body, undefined); return reply({ account_id: 'account', name: { display_name: 'User' } }); }
    if (url.endsWith('/files/list_folder')) {
      assert.equal(JSON.parse(body as string).path, '');
      return reply({ entries: [{ '.tag': 'folder', id: 'id:1', name: 'Notes', path_display: '/Notes' }, { '.tag': 'file', name: 'a' }], cursor: 'next', has_more: true });
    }
    assert.equal(JSON.parse(body as string).cursor, 'next');
    return reply({ entries: [{ '.tag': 'folder', id: 'id:2', name: 'Photos', path_display: '/Photos' }], cursor: 'done', has_more: false });
  }, () => auth, async () => auth);
  assert.equal((await api.account()).displayName, 'User');
  assert.deepEqual((await api.listFolders('')).map(item => item.name), ['Notes', 'Photos']);
  assert.equal(calls.length, 3);
});

test('Dropbox refuses repeated cursors, outside paths and changed accounts', async () => {
  let auth: DropboxConnection | null = connection();
  const repeated = new Dropbox(async () => reply({ entries: [], cursor: 'same', has_more: true }), () => auth, async () => auth!);
  await assert.rejects(repeated.listFolders(''), /分页重复/);
  const outside = new Dropbox(async () => reply({ entries: [{ '.tag': 'folder', id: 'id', name: 'bad', path_display: '/other/bad' }], cursor: 'c', has_more: false }), () => auth, async () => auth!);
  await assert.rejects(outside.listFolders(''), /目录信息有误/);
  const changed = new Dropbox(async () => { auth = null; return reply({ account_id: 'account', name: { display_name: 'User' } }); }, () => auth, async () => auth!);
  await assert.rejects(changed.account(), /连接已变化/);
});

test('closing the Dropbox picker during a page stops further directory requests', async () => {
  const auth = connection(), read = new AbortController();
  let requests = 0;
  const api = new Dropbox(async () => {
    requests++;
    read.abort();
    return reply({ entries: [], has_more: true, cursor: 'next' });
  }, () => auth, async () => auth);
  await assert.rejects(api.listFolders('', read.signal), { name: 'AbortError' });
  assert.equal(requests, 1);
});

test('Dropbox verifies current path and revision before trusting a content hash', async () => {
  const auth = connection();
  const entry = { kind: 'file' as const, name: 'one.md', path: '/Notes/one.md', id: 'id:1', rev: '123', size: 7 };
  const metadata: Record<string, unknown> = { '.tag': 'file', path_display: entry.path, id: entry.id, rev: entry.rev, size: entry.size };
  const api = new Dropbox(async (url, method, _headers, body) => {
    assert.ok(url.endsWith('/files/get_metadata'));
    assert.equal(method, 'POST');
    assert.deepEqual(JSON.parse(body as string), { path: entry.path });
    return reply(metadata);
  }, () => auth, async () => auth);
  assert.equal(await api.currentContentHash(entry), null);
  metadata.content_hash = 'unexpected';
  await assert.rejects(api.currentContentHash(entry), /文件信息有误/);
  metadata.content_hash = 'a'.repeat(64);
  assert.equal(await api.currentContentHash(entry), metadata.content_hash);
  metadata.rev = '456';
  await assert.rejects(api.currentContentHash(entry), /版本已变化/);
});

test('Dropbox file listings preserve versions and reject malformed file metadata', async () => {
  const auth = connection(); let malformed = false;
  const api = new Dropbox(async () => reply({ entries: [
    { '.tag': 'file', id: 'id:1', name: 'one.md', path_display: '/Notes/one.md', rev: malformed ? '' : 'rev123', size: 123 },
    { '.tag': 'folder', id: 'id:2', name: 'Images', path_display: '/Notes/Images' },
  ], cursor: 'done', has_more: false }), () => auth, async () => auth);
  const entries = await api.listEntries('/Notes');
  assert.deepEqual(entries[0], { id: 'id:1', name: 'one.md', path: '/Notes/one.md', kind: 'file', rev: 'rev123', size: 123 });
  assert.equal(entries[1].kind, 'folder');
  malformed = true;
  await assert.rejects(api.listEntries('/Notes'), /文件信息有误/);
  assert.deepEqual((await api.listFolders('/Notes')).map(item => item.name), ['Images']);
});
