import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createOneDriveBinding, type OneDriveConnection } from '../src/onedrive-binding';
import type { Storage } from '../src/storage';
import type { Transfers } from '../src/transfers';
import type { OneDrive } from '../src/onedrive';

const connection = (): OneDriveConnection => ({ provider: 'onedrive', clientId: 'app', driveId: 'one', folderId: 'folder', folderName: '笔记' });
const make = async (readConnection: () => OneDriveConnection | null) => createOneDriveBinding({
  readConnection, api: {} as OneDrive, storage: {} as Storage, transfers: {} as Transfers,
  secrets: { getSecret: () => null, setSecret: async () => {} }, request: async () => { throw new Error('unexpected'); },
  ranges: () => async () => { throw new Error('unexpected'); }, candidates: async () => [], checkpoint: async () => {}, protectedPath: () => false,
});

test('OneDrive binding isolates each account and directory and rejects stale connections', async () => {
  let current: OneDriveConnection | null = connection();
  const first = await make(() => current); first.drive.assertConnection();
  current = { ...connection(), driveId: 'two' };
  assert.throws(() => first.drive.assertConnection(), /连接已变化/);
  const second = await make(() => current); assert.notEqual(first.identity, second.identity);
  current = { ...connection(), folderId: 'another' };
  const third = await make(() => current); assert.notEqual(first.identity, third.identity);
  current = connection(); first.drive.assertConnection();
  assert.equal((await make(() => current)).identity, first.identity);
  current = { ...connection(), provider: 'quark' }; assert.throws(() => first.drive.assertConnection(), /连接已变化/);
});

test('OneDrive identity encodes account and folder without ambiguous separators', async () => {
  let current: OneDriveConnection | null = { ...connection(), driveId: 'a/b', folderId: 'c' };
  const first = await make(() => current);
  current = { ...connection(), driveId: 'a', folderId: 'b/c' };
  assert.notEqual(first.identity, (await make(() => current)).identity);
  current = null; await assert.rejects(make(() => current), /连接/);
});

test('switching OneDrive folders reads separate local sync state and returns to the original', async () => {
  let current = connection(); const stored = new Map<string, unknown>();
  const storage = { json: async (path: string) => stored.get(path) ?? null } as unknown as Storage;
  const options = { readConnection: () => current, api: {} as OneDrive, storage, transfers: {} as Transfers,
    secrets: { getSecret: () => null, setSecret: async () => {} }, request: async () => { throw new Error('unexpected'); },
    ranges: () => async () => { throw new Error('unexpected'); }, candidates: async () => [], checkpoint: async () => {}, protectedPath: () => false };
  const first = await createOneDriveBinding(options);
  stored.set(`.easy-github/cloud/${first.identity}.json`, { base: { 'first.md': 'a' }, conflicts: [] });
  current = { ...current, folderId: 'other' };
  const second = await createOneDriveBinding(options);
  stored.set(`.easy-github/cloud/${second.identity}.json`, { base: { 'second.md': 'b' }, conflicts: [] });
  assert.deepEqual(await second.cloud.ownedPaths(), ['second.md']);
  current = connection();
  assert.deepEqual(await (await createOneDriveBinding(options)).cloud.ownedPaths(), ['first.md']);
});

test('OneDrive binding detects in-place changes to the original connection object', async () => {
  const current = connection(); const binding = await make(() => current);
  current.folderId = 'another';
  assert.throws(() => binding.drive.assertConnection(), /连接已变化/);
});
