import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DROPBOX_CHUNK, uploadDropboxSession, type DropboxUploadSession } from '../src/dropbox-upload';
import type { FileSource } from '../src/file-io';
import { createHash } from 'node:crypto';
const reply = (data: unknown, status = 200) => ({ status, headers: {}, body: new TextEncoder().encode(JSON.stringify(data)) });
const source = (size: number): FileSource => ({ size, oid: createHash('sha256').update(Buffer.alloc(size, 42)).digest('hex'), sha1: 'b'.repeat(40), read: async (a, b) => new Uint8Array(b - a).fill(42), close: async () => {} });
const contentHash = (size: number) => { const outer = createHash('sha256'); for (let a = 0; a < size; a += DROPBOX_CHUNK) outer.update(createHash('sha256').update(Buffer.alloc(Math.min(DROPBOX_CHUNK, size - a), 42)).digest()); return outer.digest('hex'); };

test('Dropbox upload sends bounded parts and creates one complete file without overwrite', async () => {
  const size = DROPBOX_CHUNK + 7, offsets: number[] = [], saves: DropboxUploadSession[] = [], progress: number[] = [];
  const result = await uploadDropboxSession(async (url, _method, headers, body) => {
    assert.equal(headers?.Authorization, 'Bearer token');
    assert.ok(!/[^\x00-\x7f]/.test(headers?.['Dropbox-API-Arg'] ?? ''));
    const arg = JSON.parse(headers!['Dropbox-API-Arg']);
    if (url.endsWith('/start')) return reply({ session_id: 'session' });
    if (url.endsWith('/append_v2')) { offsets.push(arg.cursor.offset); assert.ok((body as Uint8Array).length <= DROPBOX_CHUNK); return reply({}); }
    assert.equal(arg.cursor.offset, size); assert.equal(arg.commit.mode, 'add'); assert.equal(arg.commit.autorename, false);
    return reply({ id: 'id:1', size, path_display: '/笔记/file.bin', content_hash: contentHash(size) });
  }, 'token', '/笔记/file.bin', source(size), async () => {}, async state => { saves.push(state); }, async done => { progress.push(done); });
  assert.deepEqual(offsets, [0, DROPBOX_CHUNK]); assert.equal(saves.at(-1)?.offset, size);
  assert.equal(progress.at(-1), size); assert.equal(result.size, size);
});

test('fresh Dropbox uploads read each block once, including an empty upload', async () => {
  for (const size of [0, 17, DROPBOX_CHUNK + 1]) {
    const file = source(size), read = file.read.bind(file);
    let bytesRead = 0, appends = 0;
    file.read = async (a, b) => { bytesRead += b - a; return read(a, b); };
    const result = await uploadDropboxSession(async (url, _method, headers, body) => {
      if (url.endsWith('/start')) {
        const bytes = body as Uint8Array;
        assert.equal(bytes.length, size <= DROPBOX_CHUNK ? size : 0);
        assert.ok(bytes.every(byte => byte === 42));
        return reply({ session_id: 'session' });
      }
      if (url.endsWith('/finish')) assert.equal(JSON.parse(headers!['Dropbox-API-Arg']).cursor.offset, size);
      if (url.endsWith('/append_v2')) { appends++; return reply({}); }
      return reply({ id: 'id:1', size, path_display: '/file', content_hash: contentHash(size) });
    }, 'token', '/file', file, async () => {}, async () => {});
    assert.equal(result.size, size);
    assert.equal(bytesRead, size);
    assert.equal(appends, size <= DROPBOX_CHUNK ? 0 : Math.ceil(size / DROPBOX_CHUNK));
  }
});

test('resuming Dropbox reads the file once and sends only bytes after the saved offset', async () => {
  const size = DROPBOX_CHUNK + 17;
  for (const offset of [DROPBOX_CHUNK, DROPBOX_CHUNK - 3, size]) {
    const file = source(size), read = file.read.bind(file);
    let readBytes = 0, accepted = offset;
    file.read = async (a, b) => { readBytes += b - a; return read(a, b); };
    await uploadDropboxSession(async (url, _method, headers, body) => {
      const arg = JSON.parse(headers!['Dropbox-API-Arg']);
      assert.equal(arg.cursor.offset, accepted);
      if (url.endsWith('/append_v2')) { accepted += (body as Uint8Array).length; return reply({}); }
      assert.ok(url.endsWith('/finish'));
      assert.equal(accepted, size);
      return reply({ id: 'id:1', size, path_display: '/file', content_hash: contentHash(size) });
    }, 'token', '/file', file, async () => {}, async () => {}, async () => {}, { id: 's', path: '/file', oid: file.oid, size, offset });
    assert.equal(readBytes, size);
  }
});

test('Dropbox resumes after an uncertain append without duplicating data', async () => {
  const size = DROPBOX_CHUNK + 1; let saved: DropboxUploadSession | undefined, call = 0;
  const send = async (url: string) => {
    if (url.endsWith('/start')) return reply({ session_id: 'session' });
    if (url.endsWith('/append_v2')) {
      call++;
      if (call === 1) throw new Error('network token');
      if (call === 2) return reply({ error: { '.tag': 'incorrect_offset', correct_offset: DROPBOX_CHUNK } }, 409);
      return reply({});
    }
    return reply({ id: 'id:1', size, path_display: '/file.bin', content_hash: contentHash(size) });
  };
  const persist = async (value: DropboxUploadSession) => { saved = value; };
  await assert.rejects(uploadDropboxSession(send, 'token', '/file.bin', source(size), async () => {}, persist), error => {
    assert.doesNotMatch(String(error), /network token/); return true;
  });
  assert.equal(saved?.offset, 0);
  await uploadDropboxSession(send, 'token', '/file.bin', source(size), async () => {}, persist, async () => {}, saved);
  assert.equal(saved?.offset, size); assert.equal(call, 3);
});

test('Dropbox refuses mismatched sessions and incomplete or uncertain final results', async () => {
  const session = { id: 's', offset: 0, oid: 'c'.repeat(64), size: 1, path: '/file' };
  await assert.rejects(uploadDropboxSession(async () => reply({}), 'token', '/file', source(1), async () => {}, async () => {}, async () => {}, session), /不一致/);
  let attempts = 0;
  await assert.rejects(uploadDropboxSession(async url => {
    attempts++; if (url.endsWith('/start')) return reply({ session_id: 's' });
    if (url.endsWith('/append_v2')) return reply({});
    return reply({ id: 'id', size: 4, path_display: '/file' });
  }, 'token', '/file', source(3), async () => {}, async () => {}), /结果不完整/);
  assert.equal(attempts, 2);
});

test('Dropbox refuses a server hash that differs from the uploaded source', async () => {
  await assert.rejects(uploadDropboxSession(async url => {
    if (url.endsWith('/start')) return reply({ session_id: 'session' });
    if (url.endsWith('/append_v2')) return reply({});
    return reply({ id: 'id', size: 3, path_display: '/file', content_hash: '0'.repeat(64) });
  }, 'token', '/file', source(3), async () => {}, async () => {}), /校验失败/);
});
