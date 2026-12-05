import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DropboxResumableUpload } from '../src/dropbox-resume';
import { DROPBOX_CHUNK } from '../src/dropbox-upload';
import type { FileSource } from '../src/file-io';
import { createHash } from 'node:crypto';
const file = (size: number, oid = createHash('sha256').update(Buffer.alloc(size)).digest('hex')): FileSource => ({ size, oid, sha1: 'b'.repeat(40), read: async (a, b) => new Uint8Array(b - a), close: async () => {} });
const contentHash = (size: number) => { const outer = createHash('sha256'); for (let a = 0; a < size; a += DROPBOX_CHUNK) outer.update(createHash('sha256').update(Buffer.alloc(Math.min(DROPBOX_CHUNK, size - a))).digest()); return outer.digest('hex'); };
const reply = (data: unknown, status = 200) => ({ status, headers: {}, body: new TextEncoder().encode(JSON.stringify(data)) });
const target = { accountId: 'account', path: '/file.bin' };

for (const endpoint of ['append_v2', 'finish']) test('Dropbox retries a missing upload session after ' + endpoint, async () => {
  const size = endpoint === 'append_v2' ? DROPBOX_CHUNK + 1 : 1;
  let secret = '', starts = 0;
  const store = { getSecret: () => secret, setSecret: (_key: string, value: string) => { secret = value; } };
  const send = async (url: string) => {
    if (url.endsWith('/start')) return reply({ session_id: String(++starts) });
    if (starts === 1 && url.endsWith('/' + endpoint)) {
      const missing = { '.tag': 'not_found' };
      return reply({ error: endpoint === 'finish' ? { '.tag': 'lookup_failed', lookup_failed: missing } : missing }, 409);
    }
    if (url.endsWith('/append_v2')) return reply({});
    return reply({ id: 'id:1', size, path_display: target.path, content_hash: contentHash(size) });
  };
  const upload = () => new DropboxResumableUpload(send, store).upload(target, 'token', file(size), async () => {});
  await assert.rejects(upload(), /会话已失效/);
  assert.equal(secret, '');
  assert.equal((await upload()).size, size);
  assert.equal(starts, 2);
});

test('Dropbox protected upload session survives reconstruction and uncertain append', async () => {
  const secrets = new Map<string, string>(); const store = { getSecret: (key: string) => secrets.get(key) ?? null, setSecret: async (key: string, value: string) => { secrets.set(key, value); } };
  const size = DROPBOX_CHUNK + 2; let started = 0, calls = 0;
  const send = async (url: string) => {
    if (url.endsWith('/start')) { started++; return reply({ session_id: 'private-session' }); }
    if (url.endsWith('/append_v2')) {
      if (++calls === 1) throw new Error('interrupted');
      if (calls === 2) return reply({ error: { '.tag': 'incorrect_offset', correct_offset: DROPBOX_CHUNK } }, 409);
      return reply({});
    }
    return reply({ id: 'id:1', size, path_display: target.path, content_hash: contentHash(size) });
  };
  await assert.rejects(new DropboxResumableUpload(send, store).upload(target, 'token', file(size), async () => {}), /结果未知/);
  assert.equal(started, 1); assert.match([...secrets.keys()][0], /^[a-z0-9-]{1,64}$/);
  const restored = new DropboxResumableUpload(send, store);
  assert.equal((await restored.upload(target, 'token', file(size), async () => {})).size, size);
  assert.equal(started, 1); assert.ok([...secrets.values()][0]);
  await restored.clearAfterVerified(target, file(size), async () => {}); assert.equal([...secrets.values()][0], '');
});

test('Dropbox sessions separate accounts and refuse changed targets', async () => {
  const secrets = new Map<string, string>(); const store = { getSecret: (key: string) => secrets.get(key) ?? null, setSecret: async (key: string, value: string) => { secrets.set(key, value); } };
  const upload = new DropboxResumableUpload(async url => url.endsWith('/start') ? reply({ session_id: 'session' }) : Promise.reject(new Error('offline')), store);
  await assert.rejects(upload.upload(target, 'token', file(1), async () => {}));
  await assert.rejects(upload.upload({ ...target, accountId: 'other' }, 'token', file(1), async () => {}));
  assert.equal(secrets.size, 2);
  await assert.rejects(upload.clearAfterVerified(target, file(1), async () => { throw new Error('account changed'); }), /account changed/);
  assert.equal([...secrets.values()].filter(Boolean).length, 2);
});

test('Dropbox will not clear another target if the target changes during a checkpoint', async () => {
  const secrets = new Map<string, string>(); const store = { getSecret: (key: string) => secrets.get(key) ?? null, setSecret: async (key: string, value: string) => { secrets.set(key, value); } };
  const upload = new DropboxResumableUpload(async url => url.endsWith('/start') ? reply({ session_id: 'session' }) : Promise.reject(new Error('offline')), store);
  const destination = { ...target };
  await assert.rejects(upload.upload(destination, 'token', file(1), async () => {}));
  await assert.rejects(upload.clearAfterVerified(destination, file(1), async () => { destination.path = '/other.bin'; }), /目标或文件已变化/);
  assert.equal([...secrets.values()].filter(Boolean).length, 1);
});
