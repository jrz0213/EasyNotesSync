import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OneDriveDrive } from '../src/onedrive-drive';
import type { OneDrive, OneDriveEntry } from '../src/onedrive';
import { hash, type Storage } from '../src/storage';
import type { OneDriveResumableUpload } from '../src/onedrive-resume';
import type { FileSource } from '../src/file-io';
import { OneDriveUploadExpiredError } from '../src/onedrive-upload';

function fixture(entries: Record<string, OneDriveEntry[]>) {
  let calls = 0;
  const api = { listEntries: async (parent: string) => { calls++; return entries[parent] ?? []; } } as unknown as OneDrive;
  const drive = new OneDriveDrive(api, {} as Storage, 'root', 'drive', {} as OneDriveResumableUpload,
    () => async () => { throw new Error('unexpected request'); });
  return { drive, calls: () => calls };
}
const entry = (id: string, name: string, directory: boolean, size = 0): OneDriveEntry => ({ id, name, directory, size, etag: id });

test('OneDrive inventories keep real empty objects and Trash files while hiding incomplete uploads', async () => {
  const empty = await hash(new Uint8Array()), unfinished = 'a'.repeat(64);
  const { drive } = fixture({
    root: [entry('upload', '上传', true), entry('trash', 'Trash', true)],
    upload: [entry('empty', empty, false), entry('stub', unfinished, false)],
    trash: [entry('backup', 'empty-backup', false)],
  });
  assert.deepEqual(await drive.list('objects'), [`objects/${empty}`]);
  assert.deepEqual(await drive.stat(`objects/${unfinished}`), { size: 0 });
  assert.deepEqual(await drive.list('Trash'), ['Trash/empty-backup']);
});

test('OneDrive resumes its own pending session when the destination is a zero-byte placeholder', async () => {
  const api = { listEntries: async (parent: string) => parent === 'root' ? [entry('upload', '上传', true)] : [entry('placeholder', 'abc', false)] } as unknown as OneDrive;
  let resumed = 0;
  const uploader = { resumePending: async () => { resumed++; return true; } } as unknown as OneDriveResumableUpload;
  const drive = new OneDriveDrive(api, {} as Storage, 'root', 'drive', uploader, () => async () => { throw Error('unexpected download'); });
  const source = { size: 10, oid: 'a'.repeat(64), sha1: 'b'.repeat(40), read: async () => new Uint8Array(), close: async () => {} } as FileSource;
  await drive.uploadFile('objects/abc', source);
  assert.equal(resumed, 1);
});

test('OneDrive never treats an unrelated zero-byte file as a pending upload', async () => {
  const api = { listEntries: async (parent: string) => parent === 'root' ? [entry('upload', '上传', true)] : [entry('user-file', 'abc', false)] } as unknown as OneDrive;
  let resumed = 0;
  const uploader = { resumePending: async () => { resumed++; return false; } } as unknown as OneDriveResumableUpload;
  const drive = new OneDriveDrive(api, {} as Storage, 'root', 'drive', uploader, () => async () => { throw Error('unexpected download'); });
  const source = { size: 10, oid: 'a'.repeat(64), sha1: 'b'.repeat(40), read: async () => new Uint8Array(), close: async () => {} } as FileSource;
  await assert.rejects(drive.uploadFile('objects/abc', source), /同名文件/);
  assert.equal(resumed, 1);
});

test('an expired OneDrive session does not overwrite a remaining empty item', async () => {
  let exists = true;
  let pending = true;
  let uploads = 0;
  const api = { listEntries: async (parent: string) => parent === 'root' ? [entry('upload', '上传', true)]
    : exists ? [entry('placeholder', 'abc', false)] : [] } as unknown as OneDrive;
  const uploader = {
    async resumePending() { if (pending) throw new OneDriveUploadExpiredError(); return false; },
    async clearAfterExpired() { pending = false; },
    async upload() { uploads++; },
  } as unknown as OneDriveResumableUpload;
  const drive = new OneDriveDrive(api, {} as Storage, 'root', 'drive', uploader, () => async () => { throw Error('unexpected download'); });
  const source = { size: 10, oid: 'a'.repeat(64), sha1: 'b'.repeat(40) } as FileSource;
  await assert.rejects(drive.uploadFile('objects/abc', source), /同名文件/);
  assert.equal(pending, false);
  assert.equal(uploads, 0);
  exists = false;
  drive.reset();
  await drive.uploadFile('objects/abc', source);
  assert.equal(uploads, 1);
});

test('OneDrive adapter resolves object paths without accepting traversal', async () => {
  const { drive, calls } = fixture({ root: [entry('upload', '上传', true)], upload: [entry('file', 'abc', false, 42)] });
  assert.deepEqual(await drive.stat('objects/abc'), { size: 42 });
  assert.equal(await drive.stat('objects/missing'), null);
  const before = calls();
  for (const path of ['objects/../abc', 'objects//abc', 'objects/abc\\def']) {
    await assert.rejects(drive.stat(path), /路径有误/);
  }
  assert.equal(calls(), before);
});

test('OneDrive batches object name lookups without repeatedly scanning the same directory', async () => {
  let reads = 0;
  let objects = Array.from({ length: 1000 }, (_, index): OneDriveEntry => ({
    id: String(index), get name() { reads++; return `item-${index}`; }, directory: false, size: index, etag: String(index),
  }));
  const api = { listEntries: async (parent: string) => parent === 'root' ? [entry('upload', '上传', true)] : objects } as unknown as OneDrive;
  const drive = new OneDriveDrive(api, {} as Storage, 'root', 'drive', {} as OneDriveResumableUpload,
    () => async () => { throw new Error('unexpected request'); });
  const results = await Promise.all(Array.from({ length: 100 }, (_, index) => drive.stat(`objects/item-${index}`)));
  assert.deepEqual(results, Array.from({ length: 100 }, (_, size) => ({ size })));
  assert.ok(reads <= 1100, `Directory names read ${reads} times`);
  objects = [entry('updated', 'item-0', false, 42)];
  drive.reset();
  assert.deepEqual(await drive.stat('objects/item-0'), { size: 42 });
  assert.equal(await drive.stat('objects/item-1'), null);
});

test('OneDrive adapter rejects ambiguous names and directories occupying object paths', async () => {
  const duplicate = fixture({ root: [entry('upload', '上传', true)], upload: [entry('a', 'abc', false), entry('b', 'ABC', false)] });
  await assert.rejects(duplicate.drive.stat('objects/abc'), /同名/);
  const occupied = fixture({ root: [entry('upload', '上传', true)], upload: [entry('dir', 'abc', true)] });
  await assert.rejects(occupied.drive.stat('objects/abc'), /同名目录/);
  const changedCase = fixture({ root: [entry('upload', '上传', true)], upload: [entry('a', 'ABC', false)] });
  await assert.rejects(changedCase.drive.stat('objects/abc'), /大小写/);
});

test('OneDrive shares simultaneous lookups and discards a stale folder ID after refresh', async () => {
  let calls = 0;
  let finish!: (entries: OneDriveEntry[]) => void;
  const api = { listEntries: async (parent: string) => {
    if (parent === 'root') {
      if (++calls === 1) return new Promise<OneDriveEntry[]>(resolve => { finish = resolve; });
      return [entry('new', '上传', true)];
    }
    assert.equal(parent, 'new');
    return [entry('file', 'abc', false, 42)];
  } } as unknown as OneDrive;
  const drive = new OneDriveDrive(api, {} as Storage, 'root', 'drive', {} as OneDriveResumableUpload,
    () => async () => { throw new Error('unexpected request'); });
  const first = Promise.all([drive.stat('objects/abc'), drive.stat('objects/abc')]);
  assert.equal(calls, 1);
  drive.reset();
  assert.deepEqual(await drive.stat('objects/abc'), { size: 42 });
  finish([entry('old', '上传', true)]);
  assert.deepEqual(await first, [{ size: 42 }, { size: 42 }]);
  assert.equal(calls, 2);
});
