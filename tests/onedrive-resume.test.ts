import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OneDriveResumableUpload } from '../src/onedrive-resume';
import { ONEDRIVE_CHUNK, OneDriveUploadExpiredError } from '../src/onedrive-upload';
import type { FileSource } from '../src/file-io';

const response = (status: number, value: unknown) => ({ status, headers: {}, body: new TextEncoder().encode(JSON.stringify(value)) });
const file = (size: number, oid = 'a'.repeat(64)): FileSource => ({ size, oid, sha1: 'b'.repeat(40), async read(a, b) { return new Uint8Array(b - a); }, async close() {} });
const target = { driveId: 'account', parent: 'directory', name: 'object' };
const url = 'https://upload.up.1drv.com/session-secret';

test('late expiry cleanup keeps a replacement OneDrive session', async () => {
  const secrets = new Map<string, string>();
  const store = { getSecret: (key: string) => secrets.get(key) ?? null,
    setSecret: (key: string, value: string) => { secrets.set(key, value); } };
  let created = 0;
  const uploader = new OneDriveResumableUpload(async address => {
    if (address.endsWith('/first')) return response(404, {});
    throw new Error('network interrupted on replacement');
  }, store, async () => ({ uploadUrl: url + (++created === 1 ? '/first' : '/replacement'), expiresAt: 1 }));
  const source = file(1);
  const check = async () => {};
  const expired: OneDriveUploadExpiredError[] = [];
  await assert.rejects(uploader.upload(target, source, check), error => {
    if (!(error instanceof OneDriveUploadExpiredError)) return false;
    expired.push(error); return true;
  });
  await assert.rejects(uploader.resumePending(target, source, check), error => {
    if (!(error instanceof OneDriveUploadExpiredError)) return false;
    expired.push(error); return true;
  });
  await uploader.clearAfterExpired(target, source, check, expired[0]);
  assert.deepEqual([...secrets.values()], ['']);
  await assert.rejects(uploader.upload(target, source, check), /请求失败/);
  const replacement = [...secrets.values()][0];
  assert.ok(replacement.includes('/replacement'));
  await uploader.clearAfterExpired(target, source, check, expired[1]);
  assert.deepEqual([...secrets.values()], [replacement]);
  assert.equal(created, 2);
});

test('placeholder recovery resumes only a matching saved session without creating a new session', async () => {
  const secrets = new Map<string, string>(); let created = 0, sent = 0;
  const store = { getSecret(key: string) { return secrets.get(key) ?? null; }, async setSecret(key: string, value: string) { secrets.set(key, value); } };
  const uploader = new OneDriveResumableUpload(async (_url, method) => {
    if (method === 'GET') return response(200, { nextExpectedRanges: ['0-'] });
    if (++sent === 1) throw Error('interrupted');
    return response(201, { id: 'complete', size: 1 });
  }, store, async () => { created++; return { uploadUrl: url, expiresAt: Date.now() + 3600000 }; });
  assert.equal(await uploader.resumePending(target, file(1), async () => {}), false);
  assert.equal(created, 0);
  await assert.rejects(uploader.upload(target, file(1), async () => {}));
  assert.equal(await uploader.resumePending({ ...target, driveId: 'other' }, file(1), async () => {}), false);
  assert.equal(await uploader.resumePending(target, file(1), async () => {}), true);
  assert.equal(created, 1); assert.deepEqual([...secrets.values()], ['']);
});

test('placeholder recovery refuses a malformed saved session without sending or replacing it', async () => {
  const secrets = new Map<string, string>(); let requests = 0;
  const store = { getSecret(key: string) { return secrets.get(key) ?? null; }, async setSecret(key: string, value: string) { secrets.set(key, value); } };
  const uploader = new OneDriveResumableUpload(async () => { requests++; throw Error('offline'); }, store,
    async () => ({ uploadUrl: url, expiresAt: Date.now() + 3600000 }));
  await assert.rejects(uploader.upload(target, file(1), async () => {}));
  const key = [...secrets.keys()][0]; secrets.set(key, '{bad'); const before = requests;
  await assert.rejects(uploader.resumePending(target, file(1), async () => {}), /记录有误/);
  assert.equal(requests, before); assert.equal(secrets.get(key), '{bad');
});

test('OneDrive upload session survives reconstruction using protected storage', async () => {
  const secrets = new Map<string, string>(); let stored = 0; let created = 0; let interrupted = false;
  const size = ONEDRIVE_CHUNK + 7;
  const store = { getSecret(key: string) { return secrets.get(key) ?? null; }, async setSecret(key: string, value: string) { secrets.set(key, value); } };
  const send = async (_url: string, method?: string) => {
    if (method === 'GET') return response(200, { nextExpectedRanges: [`${stored}-`] });
    if (!stored) { stored = ONEDRIVE_CHUNK; interrupted = true; throw new Error('connection interrupted'); }
    return response(201, { id: 'complete', size });
  };
  const create = async () => { created++; return { uploadUrl: url, expiresAt: Date.now() + 3600000 }; };
  const first = new OneDriveResumableUpload(send, store, create);
  await assert.rejects(first.upload(target, file(size), async () => {}), /上传请求失败/);
  assert.equal(interrupted, true); assert.equal(created, 1); assert.equal(secrets.size, 1);
  assert.match([...secrets.keys()][0], /^[a-z0-9-]{1,64}$/);
  assert.ok([...secrets.values()][0].includes('session-secret'));
  const second = new OneDriveResumableUpload(send, store, create);
  assert.equal((await second.upload(target, file(size), async () => {})).id, 'complete');
  assert.equal(created, 1); assert.deepEqual([...secrets.values()], ['']);
});

test('OneDrive resume isolates accounts and content and stops before creating after connection change', async () => {
  const secrets = new Map<string, string>(); let creates = 0;
  const store = { getSecret(key: string) { return secrets.get(key) ?? null; }, async setSecret(key: string, value: string) { secrets.set(key, value); } };
  const uploader = new OneDriveResumableUpload(async () => { throw new Error('offline'); }, store,
    async () => { creates++; return { uploadUrl: url, expiresAt: Date.now() + 3600000 }; });
  for (const [destination, object] of [[target, file(1)], [{ ...target, driveId: 'other' }, file(1)], [target, file(1, 'c'.repeat(64))]] as const)
    await assert.rejects(uploader.upload(destination, object, async () => {}), /上传请求失败/);
  assert.equal(creates, 3); assert.equal(secrets.size, 3);
  await assert.rejects(uploader.upload(target, file(1), async () => { throw new Error('连接已变化'); }), /连接已变化/);
  assert.equal(creates, 3);
});

test('a verified completed OneDrive object clears only its own protected session', async () => {
  const secrets = new Map<string, string>();
  const store = { getSecret(key: string) { return secrets.get(key) ?? null; }, async setSecret(key: string, value: string) { secrets.set(key, value); } };
  const uploader = new OneDriveResumableUpload(async () => { throw new Error('offline'); }, store,
    async () => ({ uploadUrl: url, expiresAt: Date.now() + 3600000 }));
  const other = { ...target, driveId: 'another' };
  await assert.rejects(uploader.upload(target, file(1), async () => {}));
  await assert.rejects(uploader.upload(other, file(1), async () => {}));
  await uploader.clearAfterVerified(target, file(1), async () => {});
  assert.equal([...secrets.values()].filter(Boolean).length, 1);
  await assert.rejects(uploader.clearAfterVerified(other, file(1), async () => { throw new Error('连接已变化'); }), /连接已变化/);
  assert.equal([...secrets.values()].filter(Boolean).length, 1);
});

test('OneDrive session refuses target mutation during session creation', async () => {
  const secrets = new Map<string, string>(); let release!: () => void; let started!: () => void; let requests = 0;
  const gate = new Promise<void>(resolve => { release = resolve; }); const entered = new Promise<void>(resolve => { started = resolve; });
  const store = { getSecret(key: string) { return secrets.get(key) ?? null; }, async setSecret(key: string, value: string) { secrets.set(key, value); } };
  const uploader = new OneDriveResumableUpload(async () => { requests++; throw new Error('unexpected'); }, store,
    async () => { started(); await gate; return { uploadUrl: url, expiresAt: Date.now() + 3600000 }; });
  const destination = { ...target }; const task = uploader.upload(destination, file(1), async () => {});
  await entered; destination.parent = 'another'; release();
  await assert.rejects(task, /目标.*变化/); assert.equal(requests, 0); assert.equal(secrets.size, 0);
});
