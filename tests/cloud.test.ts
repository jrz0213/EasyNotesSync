import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CloudObjectMissingError, CloudSync, type CloudDrive } from '../src/cloud';
import { hash, Storage, type StorageAdapter } from '../src/storage';
import { Transfers } from '../src/transfers';
import { publishSettings } from '../src/cloud-bootstrap';
import { ConfigBackup } from '../src/config-backup';
import { ConfigPackage } from '../src/config-package';
import { FileStore } from '../src/file-io';
import { OneDriveDrive } from '../src/onedrive-drive';
import { OneDrive } from '../src/onedrive';
import { createOneDriveBinding } from '../src/onedrive-binding';
import type { Request } from '../src/network';
import { OneDriveUploadConflictError } from '../src/onedrive-upload';
import { MobileAttachmentDecision } from '../src/mobile-install-guard';
import { assembleConflict, textConflictPlan } from '../src/conflicts';
import { compileRules, presetRules, routeWithMargin } from '../src/routing';

test('cloud ownership rejects malformed path maps and lists', async () => {
  const data = fixture();
  const sync = client(data, remote().drive);
  for (const invalid of [{ base: 'note.md' }, { base: ['note.md'] }, { pinned: 'note.md' },
    { conflicts: [null] }, { pending: {} }, { applying: { paths: [42] } }]) {
    await data.storage.atomicJson('.easy-github/cloud/test.json', { base: {}, conflicts: [], ...invalid });
    await assert.rejects(sync.ownedPaths(), /归属记录格式有误/);
  }
});

test('multiple Git handoffs do not repeatedly download the same history', async () => {
  const server = remote(), target = fixture();
  const paths = Array.from({ length: 5 }, (_, index) => `note-${index}.md`);
  const oid = await hash(new TextEncoder().encode('same content'));
  for (const path of paths) await target.storage.write(path, 'same content');
  const commit = 'a'.repeat(40);
  for (const [clock, id, handoff] of [[1, 'start', false], [2, 'finish', true]] as const) {
    const changes = paths.map(path => ({ path, before: handoff ? oid : null, after: oid,
      ...(handoff ? { gitHandoff: { commit } } : {}) }));
    await server.drive.upload(`changes/${String(clock).padStart(12, '0')}-${id}`,
      new TextEncoder().encode(JSON.stringify({ id, clock, library: 'cloud-library-v1', changes })));
  }
  let downloads = 0;
  const drive = { ...server.drive, download: async (name: string) => {
    if (name.startsWith('changes/')) downloads++;
    return server.drive.download(name);
  } };
  const sync = new CloudSync(target.storage, drive, '.easy-github/cloud/test.json', async () => [], new Transfers(target.storage, () => {}), 'cloud');
  sync.blockedPaths = new Set(paths);
  sync.verifyEarlyGitHandoff = async () => true;
  await sync.sync();
  assert.ok(downloads <= 4, `downloaded ${downloads} publication records`);
  assert.equal((await sync.pendingGitHandoffs()).length, paths.length);
});

test('cloud publishes a mixed text resolution and rejects stale selections', async () => {
  const server = remote(), first = fixture(), second = fixture();
  const sender = client(first, server.drive), receiver = client(second, server.drive);
  const path = 'note.md';
  await first.storage.write(path, 'base one\nshared\nbase two\n');
  await sender.sync();
  await receiver.sync();
  await first.storage.write(path, 'remote one\nshared\nremote two\n');
  sender.invalidate(path);
  await sender.sync();
  const local = 'local one\nshared\nlocal two\n';
  await second.storage.write(path, local);
  receiver.invalidate(path);
  await assert.rejects(receiver.sync(), /网盘冲突/);

  const versions = await receiver.versions(path);
  const plan = textConflictPlan(versions.local, versions.remote);
  assert.ok(plan);
  assert.equal(plan.blocks.length, 2);
  const mixed = new TextEncoder().encode(assembleConflict(plan, ['local', 'remote']));
  await second.storage.write(path, 'new local edit');
  await assert.rejects(receiver.resolve(path, 'edited', versions.conflict, mixed), /新修改/);
  assert.equal(await second.storage.text(path), 'new local edit');
  assert.equal((await receiver.conflicts()).length, 1);
  await second.storage.write(path, local);
  await receiver.resolve(path, 'edited', versions.conflict, mixed);
  assert.equal(await second.storage.text(path), 'local one\nshared\nremote two\n');
  assert.deepEqual(await receiver.conflicts(), []);
  await receiver.sync();
  await sender.sync();
  assert.deepEqual(await first.storage.read(path), mixed);
});

test('cloud file cache retries when a change arrives during its status check', async () => {
  const data = fixture(); const server = remote(); const sync = client(data, server.drive);
  await data.storage.write('note.md', 'old');
  const local = (sync as unknown as { local(path: string, content: boolean): Promise<{ oid: string; bytes?: Uint8Array } | null> }).local.bind(sync);
  assert.equal((await local('note.md', false))?.bytes, undefined);
  const stat = data.storage.adapter.stat; let changed = false;
  data.storage.adapter.stat = async path => {
    const result = await stat(path);
    if (path === 'note.md' && !changed) {
      changed = true; data.files.set(path, new TextEncoder().encode('new')); sync.invalidate(path);
    }
    return result;
  };
  assert.equal((await local('note.md', false))?.oid, await hash(new TextEncoder().encode('new')));
  sync.invalidate('note.md');
  const read = data.storage.adapter.readBinary; let edited = false;
  data.storage.adapter.readBinary = async path => {
    const result = await read(path);
    if (path === 'note.md' && !edited) {
      edited = true; data.files.set(path, new TextEncoder().encode('end')); sync.invalidate(path);
    }
    return result;
  };
  assert.equal((await local('note.md', false))?.oid, await hash(new TextEncoder().encode('end')));
  sync.invalidate('note.md');
  let wrote = false;
  data.storage.adapter.readBinary = async path => {
    const result = await read(path);
    if (path === 'note.md' && !wrote) {
      wrote = true; await data.storage.write(path, 'newer'); sync.invalidate(path);
    }
    return result;
  };
  assert.equal((await local('note.md', false))?.oid, await hash(new TextEncoder().encode('newer')));
});

test('invalidating a folder also invalidates cached descendant files', async () => {
  const data = fixture(); const server = remote(); const sync = client(data, server.drive);
  await data.storage.write('folder/note.md', 'old');
  const local = (sync as unknown as { local(path: string, content: boolean): Promise<{ oid: string } | null> }).local.bind(sync);
  await local('folder/note.md', false);
  // Simulate a moved-in file with the same size and filesystem timestamps.
  data.files.set('folder/note.md', new TextEncoder().encode('new'));
  sync.invalidate('folder');
  assert.equal((await local('folder/note.md', false))?.oid, await hash(new TextEncoder().encode('new')));
  sync.invalidate('folder/note.md');
  const read = data.storage.adapter.readBinary; let changed = false;
  data.storage.adapter.readBinary = async path => {
    const result = await read(path);
    if (path === 'folder/note.md' && !changed) {
      changed = true; data.files.set(path, new TextEncoder().encode('end')); sync.invalidate('folder');
    }
    return result;
  };
  assert.equal((await local('folder/note.md', false))?.oid, await hash(new TextEncoder().encode('end')));
  // A periodic reconciliation catches missed events even when timestamps match.
  data.files.set('folder/note.md', new TextEncoder().encode('new'));
  sync.reconcileFileIndex();
  assert.equal((await local('folder/note.md', false))?.oid, await hash(new TextEncoder().encode('new')));
});

test('cloud does not replace a local note after its connection changes during download', async () => {
  const r = remote(); const one = fixture(); const two = fixture();
  const a = client(one, r.drive); const b = client(two, r.drive);
  await one.storage.write('note.md', 'before'); await a.sync(); await b.sync();
  await one.storage.write('note.md', 'after'); a.invalidate('note.md'); await a.sync();
  let connected = true; const download = r.drive.download;
  r.drive.download = async key => { const bytes = await download(key); if (key.startsWith('objects/')) connected = false; return bytes; };
  (r.drive as CloudDrive & { assertConnection(): void }).assertConnection = () => { if (!connected) throw new Error('网盘连接已变化'); };
  await assert.rejects(b.sync(), /连接已变化/);
  assert.equal(await two.storage.text('note.md'), 'before');
});

test('configuration restore stops before replacement when its connection changes', async () => {
  const data = fixture(); const r = remote();
  const backup = new ConfigBackup(data.storage, r.drive, new Transfers(data.storage, () => {}), 'cloud');
  await data.storage.write('.obsidian/app.json', 'old');
  const manifest = await backup.publish('.obsidian', ['app.json']);
  await data.storage.write('.obsidian/app.json', 'current');
  let connected = true; const download = r.drive.download;
  r.drive.download = async key => { const bytes = await download(key); if (key.startsWith('objects/')) connected = false; return bytes; };
  (r.drive as CloudDrive & { assertConnection(): void }).assertConnection = () => { if (!connected) throw new Error('网盘连接已变化'); };
  await assert.rejects(backup.restore(manifest.id, ['app.json']), /连接已变化/);
  assert.equal(await data.storage.text('.obsidian/app.json'), 'current');
});

function fixture() {
  const files = new Map<string, Uint8Array>(); const folders = new Set(['']);
  const modified = new Map<string, number>(); let clock = 1;
  const adapter: StorageAdapter = {
    exists: async name => files.has(name) || folders.has(name),
    stat: async name => files.has(name) ? { type: 'file', size: files.get(name)!.length, mtime: modified.get(name) ?? 1, ctime: 1 } : folders.has(name) ? { type: 'folder', size: 0, mtime: 1, ctime: 1 } : null,
    list: async name => ({ files: [...files.keys()].filter(key => key.slice(0, key.lastIndexOf('/')) === name || !name && !key.includes('/')),
      folders: [...folders].filter(key => key && (key.slice(0, key.lastIndexOf('/')) === name || !name && !key.includes('/'))) }),
    readBinary: async name => { const bytes = files.get(name); if (!bytes) throw new Error('missing'); return new Uint8Array(bytes).buffer; },
    writeBinary: async (name, bytes) => { files.set(name, new Uint8Array(bytes)); modified.set(name, ++clock); },
    mkdir: async name => { folders.add(name); }, remove: async name => { files.delete(name); },
    rmdir: async name => { folders.delete(name); },
    rename: async (from, to) => { const bytes = files.get(from); if (!bytes) throw new Error('missing'); files.set(to, bytes); files.delete(from); modified.set(to, ++clock); },
  };
  const storage = new Storage(adapter); return { storage, files };
}
function remote() {
  const files = new Map<string, Uint8Array>(); let failPublication = false;
  const drive: CloudDrive = {
    list: async prefix => [...files.keys()].filter(key => key.startsWith(prefix + '/')).sort(),
    stat: async name => { const bytes = files.get(name); return bytes ? { size: bytes.length } : null; },
    upload: async (name, bytes, progress) => {
      if (failPublication && name.startsWith('changes/')) { failPublication = false; throw new Error('network'); }
      files.set(name, new Uint8Array(bytes)); if (progress) await progress(bytes.length);
    },
    download: async name => { const bytes = files.get(name); if (!bytes) throw new Error('missing'); return new Uint8Array(bytes); },
    move: async (from, to) => { const bytes = files.get(from); if (!bytes) throw new Error('missing'); files.set(to, bytes); files.delete(from); },
  };
  return { files, drive, fail: () => { failPublication = true; } };
}
function client(data: ReturnType<typeof fixture>, drive: CloudDrive, state = '.easy-github/cloud/test.json') {
  return new CloudSync(data.storage, drive, state, async () => [...data.files.keys()].filter(path => !path.startsWith('.')), new Transfers(data.storage, () => {}), 'test cloud');
}

test('staging a file for Git removal verifies the remote object even when a local cache exists', async () => {
  const r = remote(), data = fixture();
  const sync = client(data, r.drive);
  const text = 'cloud copy';
  const oid = await hash(new TextEncoder().encode(text));
  await data.storage.write('note.md', text);
  assert.deepEqual(await sync.stageVerifiedFile('note.md'), { oid, size: text.length });
  await data.storage.write(`.easy-github/cloud-objects/${oid}`, text);
  r.files.set(`objects/${oid}`, new TextEncoder().encode('wrong data'));
  await assert.rejects(sync.stageVerifiedFile('note.md', oid), /云端附件校验失败/);
  assert.equal(await data.storage.text('note.md'), text);
  assert.deepEqual(await sync.ownedPaths(), []);
});

test('a Git removal announcement is visible to another device without changing cloud ownership', async () => {
  const r = remote(), one = fixture(), two = fixture();
  const sender = client(one, r.drive), receiver = client(two, r.drive);
  const path = 'note.md', head = 'a'.repeat(40), commit = 'b'.repeat(40);
  const gitBlob = 'c'.repeat(40);
  await one.storage.write(path, 'original');
  const announcement = await sender.announceGitRemoval(path, head, commit, gitBlob);
  assert.deepEqual(await receiver.readGitRemoval(commit), announcement);
  assert.deepEqual(await receiver.gitRemovalsForCommits([head, commit, commit]), [announcement]);
  assert.deepEqual(await receiver.gitRemovalsForCommits([head]), []);
  assert.deepEqual(await sender.announceGitRemoval(path, head, commit, gitBlob, announcement.oid), announcement);
  await one.storage.write(path, 'changed');
  await assert.rejects(sender.announceGitRemoval(path, head, commit, gitBlob), /与本机不一致/);
  assert.deepEqual(await receiver.readGitRemoval(commit), announcement);
  assert.deepEqual(await receiver.ownedPaths(), []);
  assert.deepEqual(await sender.ownedPaths(), []);
  await assert.rejects(sender.publishGitRemoval(commit, async () => false), /尚未确认/);
  assert.deepEqual(await sender.ownedPaths(), []);
  r.fail();
  await assert.rejects(sender.publishGitRemoval(commit, async () => true), /network/);
  await assert.rejects(sender.sync(), /尚未确认/);
  assert.equal((await r.drive.list('changes')).length, 0);
  await sender.publishGitRemoval(commit, async record => record.gitBlob === gitBlob);
  await receiver.sync();
  assert.equal(await two.storage.text(path), 'original');
  assert.deepEqual(await receiver.ownedPaths(), [path]);
});

test('cloud to Git preflight rejects unsynchronized remote or local changes without changing files', async () => {
  const r = remote(), one = fixture(), two = fixture();
  const a = client(one, r.drive), b = client(two, r.drive);
  await one.storage.write('note.md', 'first'); await a.sync(); await b.sync();
  const ready = await a.prepareGitHandoff(['note.md']);
  assert.equal(ready[0].oid, await hash(new TextEncoder().encode('first')));
  assert.equal(ready[0].size, 5);
  assert.deepEqual(await a.ownedPaths(), ['note.md']);
  await two.storage.write('note.md', 'remote'); b.invalidate('note.md'); await b.sync();
  await assert.rejects(a.prepareGitHandoff(['note.md']), /未处理更新/);
  assert.equal(await one.storage.text('note.md'), 'first');
  await a.sync();
  await one.storage.write('note.md', 'local edit'); a.invalidate('note.md');
  await assert.rejects(a.prepareGitHandoff(['note.md']), /本机文件已变化/);
  assert.equal(await one.storage.text('note.md'), 'local edit');
  assert.deepEqual(await a.ownedPaths(), ['note.md']);
  await assert.rejects(a.prepareGitHandoff(['note.md', 'note.md']), /不同/);
});

test('cloud to Git preflight rechecks updates after reading local files', async () => {
  const r = remote(), data = fixture(), sync = client(data, r.drive);
  await data.storage.write('note.md', 'base'); await sync.sync();
  const list = r.drive.list.bind(r.drive);
  let checks = 0;
  r.drive.list = async path => {
    const files = await list(path);
    return path === 'changes' && ++checks === 2 ? [...files, 'changes/000000000999-new'] : files;
  };
  await assert.rejects(sync.prepareGitHandoff(['note.md']), /未处理更新/);
  assert.equal(checks, 2);
  assert.equal(await data.storage.text('note.md'), 'base');
  assert.deepEqual(await sync.ownedPaths(), ['note.md']);
});

test('cloud to Git preflight pauses for interrupted uploads and conflicts', async () => {
  const r = remote(), data = fixture(), sync = client(data, r.drive);
  await data.storage.write('note.md', 'base'); await sync.sync();
  await data.storage.write('note.md', 'changed'); sync.invalidate('note.md'); r.fail();
  await assert.rejects(sync.sync(), /network/);
  await assert.rejects(sync.prepareGitHandoff(['note.md']), /先完成网盘同步/);
  assert.equal(await data.storage.text('note.md'), 'changed');
  await sync.sync();
  const statePath = '.easy-github/cloud/test.json';
  const state = (await data.storage.json<Record<string, unknown>>(statePath))!;
  state.conflicts = [{ path: 'note.md', local: null, remote: null, reason: 'conflict' }];
  await data.storage.atomicJson(statePath, state);
  await assert.rejects(sync.prepareGitHandoff(['note.md']), /处理冲突/);
  assert.equal(await data.storage.text('note.md'), 'changed');
});

test('cloud to Git preflight rejects a local edit during the final remote check', async () => {
  const r = remote(), data = fixture(), sync = client(data, r.drive);
  await data.storage.write('note.md', 'base');
  await sync.sync();
  const list = r.drive.list.bind(r.drive);
  let checks = 0;
  r.drive.list = async path => {
    if (path === 'changes' && ++checks === 2) {
      await data.storage.write('note.md', 'edit');
      sync.invalidate('note.md');
    }
    return list(path);
  };
  await assert.rejects(sync.prepareGitHandoff(['note.md']), /本机文件已变化/);
  assert.equal(checks, 2);
  assert.equal(await data.storage.text('note.md'), 'edit');
  assert.deepEqual(await sync.ownedPaths(), ['note.md']);
});

test('cloud to Git preflight verifies content even in size-only sync mode', async () => {
  const r = remote(), data = fixture(), sync = client(data, r.drive);
  sync.hashLimitMiB = () => 0;
  await data.storage.write('note.md', 'base');
  await sync.sync();
  await data.storage.write('note.md', 'edit');
  sync.invalidate('note.md');
  sync.verifyLargeChanges = () => false;
  assert.equal(await sync.needsSync(), false);
  await assert.rejects(sync.prepareGitHandoff(['note.md']), /本机文件已变化/);
  assert.equal(await data.storage.text('note.md'), 'edit');
  assert.deepEqual(await sync.ownedPaths(), ['note.md']);
});

test('receiving a Git handoff marker preserves the file and retains cloud ownership pending verification', async () => {
  const r = remote(), one = fixture(), two = fixture();
  const a = client(one, r.drive), b = client(two, r.drive);
  await one.storage.write('note.md', 'content'); await a.sync(); await b.sync();
  const oid = await hash(new TextEncoder().encode('content')), commit = 'a'.repeat(40);
  const publication = { id: 'handoff-1', clock: 999, library: 'cloud-library-v1',
    changes: [{ path: 'note.md', before: oid, after: oid, gitHandoff: { commit } }] };
  r.files.set('changes/000000000999-handoff-1', new TextEncoder().encode(JSON.stringify(publication)));
  b.blockedPaths.add('note.md');
  await one.storage.write('unrelated.md', 'other change');
  await a.sync();
  await b.sync();
  assert.equal(await two.storage.text('note.md'), 'content');
  assert.equal(await two.storage.text('unrelated.md'), 'other change');
  assert.equal(await b.needsSync(), false);
  assert.deepEqual(await b.pendingGitHandoffs(), [{ path: 'note.md', oid, commit }]);
  assert.ok((await b.ownedPaths()).includes('note.md'));
  await assert.rejects(b.prepareGitHandoff(['note.md']), /尚未完成同步/);
  assert.deepEqual(await b.releaseVerifiedGitHandoffs(async () => false), []);
  assert.deepEqual(await b.ownedPaths(), ['note.md', 'unrelated.md']);
  assert.deepEqual(await b.releaseVerifiedGitHandoffs(async (path, actualOid, actualCommit) =>
    path === 'note.md' && actualOid === oid && actualCommit === commit), ['note.md']);
  assert.deepEqual(await b.ownedPaths(), ['unrelated.md']);
  assert.equal(await two.storage.text('note.md'), 'content');
  const reopened = client(two, r.drive);
  assert.deepEqual(await reopened.releaseVerifiedGitHandoffs(async () => false), []);
  assert.deepEqual(await reopened.releaseVerifiedGitHandoffs(async (path, actualOid, actualCommit) =>
    path === 'note.md' && actualOid === oid && actualCommit === commit), ['note.md']);
});

test('Git handoff publication waits for pushed proof and retries a failed upload', async () => {
  const r = remote(), one = fixture(), two = fixture();
  const a = client(one, r.drive), b = client(two, r.drive);
  await one.storage.write('note.md', 'content'); await a.sync(); await b.sync();
  const commit = 'a'.repeat(40), oid = await hash(new TextEncoder().encode('content'));
  await assert.rejects(a.publishGitHandoff(['note.md'], commit, async () => false), /尚未确认/);
  assert.deepEqual(await a.pendingGitHandoffs(), []);
  r.fail();
  await assert.rejects(a.publishGitHandoff(['note.md'], commit, async () => true), /network/);
  assert.deepEqual(await a.ownedPaths(), ['note.md']);
  await assert.rejects(a.sync(), /尚未确认/);
  assert.equal((await r.drive.list('changes')).length, 1);
  await assert.rejects(a.publishGitHandoff(['note.md'], commit, async () => false), /尚未确认/);
  await a.publishGitHandoff(['note.md'], commit, async () => true);
  const published = r.files.size;
  await a.publishGitHandoff(['note.md'], commit, async () => true);
  assert.equal(r.files.size, published);
  await b.sync();
  const expected = [{ path: 'note.md', oid, commit }];
  assert.deepEqual(await a.pendingGitHandoffs(), expected);
  assert.deepEqual(await b.pendingGitHandoffs(), expected);
  assert.equal(await two.storage.text('note.md'), 'content');
});

test('invalid Git handoff markers never delete or replace files', async () => {
  const r = remote(), data = fixture(), sync = client(data, r.drive);
  await data.storage.write('note.md', 'content'); await sync.sync();
  const oid = await hash(new TextEncoder().encode('content'));
  const publication = { id: 'invalid-handoff', clock: 999, library: 'cloud-library-v1',
    changes: [{ path: 'note.md', before: oid, after: null, gitHandoff: { commit: 'a'.repeat(40) } }] };
  r.files.set('changes/000000000999-invalid-handoff', new TextEncoder().encode(JSON.stringify(publication)));
  await assert.rejects(sync.sync(), /交接记录格式有误/);
  assert.equal(await data.storage.text('note.md'), 'content');
  assert.ok((await sync.ownedPaths()).includes('note.md'));
});

test('size-only cloud checks skip a known same-size large file without reading it', async () => {
  const data = fixture(); const server = remote(); const sync = client(data, server.drive);
  const path = 'large.bin'; const size = 51 * 1048576;
  await data.storage.write(path, 'different content');
  await data.storage.atomicJson('.easy-github/cloud/test.json', {
    library: 'cloud-library-v1', clock: 0, seen: [], conflicts: [],
    base: { [path]: 'a'.repeat(64) }, baseSizes: { [path]: { oid: 'a'.repeat(64), size } },
  });
  const stat = data.storage.adapter.stat;
  const read = data.storage.adapter.readBinary;
  let reads = 0;
  data.storage.adapter.stat = async name => name === path ? { ...await stat(name), type: 'file', size, ctime: 1, mtime: 2 } : stat(name);
  data.storage.adapter.readBinary = async name => {
    if (name === path) reads++;
    return read(name);
  };
  sync.verifyLargeChanges = () => false;
  assert.equal(await sync.needsSync(), false);
  await sync.sync();
  assert.equal(reads, 0);
  data.storage.adapter.stat = stat;
  sync.verifyLargeChanges = () => true;
  assert.equal(await sync.needsSync(), true);
  assert.equal(reads, 1);
});

test('mobile attachment pause becomes a recoverable cloud conflict and a local choice is published', async () => {
  const r = remote(); const first = fixture(); const second = fixture();
  const a = client(first, r.drive); let b = client(second, r.drive);
  await first.storage.write('image.png', new Uint8Array([1, 2]));
  await a.sync(); await b.sync();
  second.storage = new Storage(second.storage.adapter, async (path, expected, desired) => {
    if (path === 'image.png') throw new MobileAttachmentDecision({ path, beforeSize: expected?.length ?? null,
      afterSize: desired?.length ?? null, downloadedPath: null });
    throw new Error('unexpected update');
  });
  b = client(second, r.drive);
  await first.storage.write('image.png', new Uint8Array([3, 4])); a.invalidate('image.png'); await a.sync();
  await assert.rejects(b.sync(), /网盘冲突/);
  assert.deepEqual([...await second.storage.read('image.png')], [1, 2]);
  const originalDownload = r.drive.download; let downloads = 0;
  r.drive.download = async name => { downloads++; return originalDownload(name); };
  const reference = await b.conflictReference('image.png');
  assert.equal(reference.path, 'image.png'); assert.equal(downloads, 0);
  const versions = await b.versions('image.png');
  assert.match(versions.conflict.reason, /安卓附件/);
  await b.resolve('image.png', 'local', versions.conflict);
  await b.sync(); await a.sync();
  assert.deepEqual([...await first.storage.read('image.png')], [1, 2]);
});

test('cloud preserves a file changed during installation and reports a conflict', async () => {
  const r = remote(); const first = fixture(); const second = fixture();
  const a = client(first, r.drive); let b = client(second, r.drive);
  await first.storage.write('image.png', new Uint8Array([1, 2])); await a.sync(); await b.sync();
  const original = second.storage;
  second.storage = new Storage(original.adapter, async (path, expected, desired) => {
    if (path === 'image.png') { await original.write(path, new Uint8Array([9, 9])); return false; }
    return original.guardedUpdate(path, expected, desired);
  });
  b = client(second, r.drive);
  await first.storage.write('image.png', new Uint8Array([3, 4])); a.invalidate('image.png'); await a.sync();
  await assert.rejects(b.sync(), /冲突/);
  assert.deepEqual([...await second.storage.read('image.png')], [9, 9]);
  const conflict = (await b.conflicts())[0]; assert.equal(conflict.local, await hash(new Uint8Array([9, 9])));
});

test('manually installed cloud attachment can be accepted without another unsafe write', async () => {
  const r = remote(); const first = fixture(); const second = fixture();
  const a = client(first, r.drive); let b = client(second, r.drive);
  await first.storage.write('image.png', new Uint8Array([1, 2])); await a.sync(); await b.sync();
  second.storage = new Storage(second.storage.adapter, async (path, expected, desired) => {
    throw new MobileAttachmentDecision({ path, beforeSize: expected?.length ?? null, afterSize: desired?.length ?? null, downloadedPath: null });
  });
  b = client(second, r.drive);
  await first.storage.write('image.png', new Uint8Array([3, 4])); a.invalidate('image.png'); await a.sync();
  await assert.rejects(b.sync(), /网盘冲突/);
  await second.storage.write('image.png', new Uint8Array([3, 4])); b.invalidate('image.png');
  const versions = await b.versions('image.png'); await b.resolve('image.png', 'remote', versions.conflict);
  await b.sync(); assert.deepEqual([...await second.storage.read('image.png')], [3, 4]);
});

test('cloud conflict resolution detects a large attachment edit even when file timestamps do not change', async () => {
  const data = fixture(); const r = remote(); const sync = client(data, r.drive);
  const before = new Uint8Array(1048577).fill(1); const after = new Uint8Array(before).fill(2);
  await data.storage.write('image.png', before);
  await data.storage.atomicJson('.easy-github/cloud/test.json', { library: 'cloud-library-v1', clock: 0, seen: [], base: {},
    conflicts: [{ path: 'image.png', local: await hash(before), remote: 'a'.repeat(64), reason: 'different' }] });
  const expected = await sync.conflictReference('image.png');
  // Some external writers preserve the size and timestamps; no vault event is delivered.
  data.files.set('image.png', after);
  await assert.rejects(sync.resolve('image.png', 'local', expected), /新修改/);
  assert.equal((await sync.conflictReference('image.png')).local, await hash(after));
});

function simulatedOneDrive(interrupt?: { directory: '上传' | 'changes'; canResume: boolean }) {
  let serial = 0; let failPublication = false;
  let placeholder: string | undefined;
  const objects = new Map<string, { id: string; parent: string; name: string; directory: boolean; bytes: Uint8Array; etag: string }>();
  const api = {
    listEntries: async (parent: string) => [...objects.values()].filter(item => item.parent === parent)
      .map(item => ({ id: item.id, name: item.name, directory: item.directory, size: item.bytes.length, etag: item.etag })),
    createFolder: async (parent: string, name: string) => {
      if ([...objects.values()].some(item => item.parent === parent && item.name.toLowerCase() === name.toLowerCase())) throw Object.assign(new Error('同名冲突'), { status: 409 });
      const id = `item-${++serial}`; objects.set(id, { id, parent, name, directory: true, bytes: new Uint8Array(), etag: '' }); return { id, name };
    },
    createEmptyFile: async (parent: string, name: string) => {
      if ([...objects.values()].some(item => item.parent === parent && item.name.toLowerCase() === name.toLowerCase())) throw new OneDriveUploadConflictError();
      const id = `item-${++serial}`; objects.set(id, { id, parent, name, directory: false, bytes: new Uint8Array(), etag: `v-${serial}` }); return { id };
    },
    getDownloadLink: async (id: string) => { const item = objects.get(id)!; return { url: `https://files.1drv.com/${id}`, size: item.bytes.length, etag: item.etag }; },
    moveItem: async (id: string, parent: string, etag: string) => { const item = objects.get(id)!; assert.equal(item.etag, etag); item.parent = parent; },
  };
  const uploader = {
    upload: async (target: { parent: string; name: string }, source: { size: number; read(a: number, b: number): Promise<Uint8Array> }) => {
      if (failPublication && objects.get(target.parent)?.name === 'changes') { failPublication = false; throw new Error('network interrupted'); }
      if (interrupt && !placeholder && objects.get(target.parent)?.name === interrupt.directory) {
        placeholder = (await api.createEmptyFile(target.parent, target.name)).id;
        throw new Error('interrupted with a placeholder');
      }
      if ([...objects.values()].some(item => item.parent === target.parent && item.name.toLowerCase() === target.name.toLowerCase())) throw new OneDriveUploadConflictError();
      const bytes = await source.read(0, source.size);
      if ([...objects.values()].some(item => item.parent === target.parent && item.name.toLowerCase() === target.name.toLowerCase())) throw new OneDriveUploadConflictError();
      const id = `item-${++serial}`;
      objects.set(id, { id, parent: target.parent, name: target.name, directory: false, bytes, etag: `v-${serial}` }); return { id };
    },
    resumePending: async (target: { parent: string; name: string }, source: { size: number; read(a: number, b: number): Promise<Uint8Array> }) => {
      const item = placeholder && objects.get(placeholder);
      if (!interrupt?.canResume || !item || item.parent !== target.parent || item.name !== target.name) return false;
      item.bytes = await source.read(0, source.size);
      return true;
    },
    clearAfterVerified: async () => {},
  };
  const drive = (storage: Storage) => new OneDriveDrive(api as unknown as OneDrive, storage, 'root', 'account', uploader as never, () => async (url, _method, headers) => {
    const item = objects.get(new URL(url).pathname.slice(1))!;
    const match = /^bytes=(\d+)-(\d+)$/.exec(headers!.Range)!; const start = Number(match[1]); const end = Number(match[2]);
    return { status: 206, headers: { 'content-range': `bytes ${start}-${end}/${item.bytes.length}` }, body: item.bytes.slice(start, end + 1) };
  });
  return { drive, objects, failNextPublication: () => { failPublication = true; } };
}

test('five simulated OneDrive clients merge offline edits through the actual cloud adapter', async () => {
  const server = simulatedOneDrive(); const devices = Array.from({ length: 5 }, () => fixture());
  const clients = devices.map(device => client(device, server.drive(device.storage)));
  const paragraphs = ['one', 'two', 'three', 'four', 'five'];
  await devices[0].storage.write('note.md', paragraphs.join('\n\n') + '\n');
  await clients[0].sync();
  for (let i = 1; i < clients.length; i++) await clients[i].sync();
  for (let i = 0; i < devices.length; i++) {
    const changed = [...paragraphs]; changed[i] = `edited ${i}`;
    await devices[i].storage.write('note.md', changed.join('\n\n') + '\n'); clients[i].invalidate('note.md');
  }
  for (const sync of clients) await sync.sync();
  for (const sync of clients) await sync.sync();
  const expected = paragraphs.map((_, i) => `edited ${i}`).join('\n\n') + '\n';
  for (const device of devices) assert.equal(await device.storage.text('note.md'), expected);
});

test('two simulated OneDrive clients can initialize and publish identical notes concurrently', async () => {
  const server = simulatedOneDrive(); const first = fixture(); const second = fixture();
  const a = client(first, server.drive(first.storage)); const b = client(second, server.drive(second.storage));
  await first.storage.write('note.md', 'identical\n'); await second.storage.write('note.md', 'identical\n');
  await Promise.all([a.sync(), b.sync()]); await a.sync(); await b.sync();
  assert.equal(await first.storage.text('note.md'), 'identical\n');
  assert.equal(await second.storage.text('note.md'), 'identical\n');
  assert.deepEqual(await a.conflicts(), []); assert.deepEqual(await b.conflicts(), []);
});

test('five simulated OneDrive clients retain overlapping offline edits for conflict resolution', async () => {
  const server = simulatedOneDrive(); const devices = Array.from({ length: 5 }, () => fixture());
  const clients = devices.map(device => client(device, server.drive(device.storage)));
  await devices[0].storage.write('note.md', 'base\n'); await clients[0].sync();
  for (const sync of clients.slice(1)) await sync.sync();
  for (let i = 0; i < devices.length; i++) {
    await devices[i].storage.write('note.md', `device ${i}\n`); clients[i].invalidate('note.md');
  }
  await Promise.all(clients.map(sync => sync.sync()));
  for (let i = 0; i < devices.length; i++) {
    const oid = await hash(new TextEncoder().encode(`device ${i}\n`));
    assert.ok([...server.objects.values()].some(item => item.name === oid));
    await assert.rejects(clients[i].sync(), /冲突/);
    assert.equal(await devices[i].storage.text('note.md'), `device ${i}\n`);
    assert.equal((await clients[i].conflicts()).length, 1);
  }
});

test('OneDrive adapter resumes after a publication upload fails', async () => {
  const server = simulatedOneDrive(); const first = fixture(); const second = fixture();
  const a = client(first, server.drive(first.storage)); const b = client(second, server.drive(second.storage));
  await first.storage.write('note.md', 'before\n'); await a.sync(); await b.sync();
  await first.storage.write('note.md', 'after\n'); a.invalidate('note.md'); server.failNextPublication();
  await assert.rejects(a.sync(), /network interrupted/);
  assert.equal(await first.storage.text('note.md'), 'after\n');
  await a.sync(); await b.sync();
  assert.equal(await second.storage.text('note.md'), 'after\n');
});

for (const [directory, kind] of [['上传', 'object'], ['changes', 'publication']] as const) {
  test(`OneDrive cloud sync resumes the ${kind} upload before advertising it`, async () => {
    const server = simulatedOneDrive({ directory, canResume: true }), first = fixture(), second = fixture();
    const path = 'report.pdf', receiver = client(second, server.drive(second.storage));
    await first.storage.write(path, 'report');
    await assert.rejects(client(first, server.drive(first.storage)).sync(), /interrupted with a placeholder/);
    await receiver.sync();
    assert.equal(second.files.has(path), false);
    await client(first, server.drive(first.storage)).sync();
    await receiver.sync();
    assert.equal(await second.storage.text(path), 'report');
    assert.equal((await server.drive(first.storage).list('changes')).length, 1);
  });

  test(`OneDrive cloud sync rejects the ${kind} placeholder without a matching session`, async () => {
    const server = simulatedOneDrive({ directory, canResume: false }), data = fixture();
    await data.storage.write('report.pdf', 'report');
    await assert.rejects(client(data, server.drive(data.storage)).sync(), /interrupted with a placeholder/);
    await assert.rejects(client(data, server.drive(data.storage)).sync(), /同名文件/);
    assert.equal((await server.drive(data.storage).list('changes')).length, 0);
    assert.equal([...server.objects.values()].filter(item => !item.directory && !item.bytes.length).length, 1);
  });
}

test('OneDrive adapter preserves a deleted note in Trash and propagates deletion', async () => {
  const server = simulatedOneDrive(); const first = fixture(); const second = fixture();
  const a = client(first, server.drive(first.storage)); const b = client(second, server.drive(second.storage));
  await first.storage.write('note.md', 'keep a copy\n'); await a.sync(); await b.sync();
  await first.storage.remove('note.md'); a.invalidate('note.md'); await a.sync(); await b.sync();
  assert.equal(await second.storage.adapter.exists('note.md'), false);
  const trash = [...server.objects.values()].find(item => item.name === 'Trash' && item.directory);
  assert.ok(trash);
  const retained = [...server.objects.values()].filter(item => item.parent === trash.id && !item.directory);
  assert.ok(retained.some(item => new TextDecoder().decode(item.bytes) === 'keep a copy\n'));
});

test('OneDrive binding synchronizes through real Graph client and upload session against simulated HTTP', async () => {
  type Item = { id: string; parent: string; name: string; directory: boolean; bytes: Uint8Array; etag: string };
  const items = new Map<string, Item>(); const sessions = new Map<string, { parent: string; name: string; bytes: Uint8Array }>();
  let serial = 0; let writes = 0;
  const json = (status: number, value: unknown) => ({ status, headers: {}, body: new TextEncoder().encode(JSON.stringify(value)) });
  const request: Request = async (input, method = 'GET', headers = {}, body) => {
    const url = new URL(input);
    if (url.hostname === 'upload.up.1drv.com') {
      assert.equal(headers.Authorization, undefined);
      const session = sessions.get(url.pathname.slice(1))!;
      if (method === 'GET') return json(200, { nextExpectedRanges: [`${session.bytes.length}-`] });
      const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(headers['Content-Range'])!;
      assert.equal(Number(match[1]), session.bytes.length);
      const bytes = body as Uint8Array; const joined = new Uint8Array(session.bytes.length + bytes.length);
      joined.set(session.bytes); joined.set(bytes, session.bytes.length); session.bytes = joined;
      if (session.bytes.length < Number(match[3])) return json(202, { nextExpectedRanges: [`${session.bytes.length}-`] });
      if ([...items.values()].some(item => item.parent === session.parent && item.name === session.name)) return json(409, {});
      const id = `item-${++serial}`; items.set(id, { id, parent: session.parent, name: session.name, directory: false, bytes: joined, etag: `v-${serial}` });
      writes++; return json(201, { id, size: joined.length });
    }
    assert.equal(url.hostname, 'graph.microsoft.com'); assert.equal(headers.Authorization, 'Bearer token');
    const path = url.pathname;
    const children = /^\/v1\.0\/me\/drive\/(?:items\/([^/]+)|root)\/children$/.exec(path);
    if (children) {
      const parent = children[1] ? decodeURIComponent(children[1]) : 'root';
      if (method === 'GET') return json(200, { value: [...items.values()].filter(item => item.parent === parent)
        .map(item => item.directory ? { id: item.id, name: item.name, folder: {} } : { id: item.id, name: item.name, file: {}, size: item.bytes.length, eTag: item.etag }) });
      const value = JSON.parse(body as string); assert.equal(value['@microsoft.graph.conflictBehavior'], 'fail');
      if ([...items.values()].some(item => item.parent === parent && item.name === value.name)) return json(409, {});
      const id = `item-${++serial}`; items.set(id, { id, parent, name: value.name, directory: true, bytes: new Uint8Array(), etag: '' });
      return json(201, { id, name: value.name, folder: {} });
    }
    const upload = /^\/v1\.0\/me\/drive\/(?:items\/([^/:]+)|root):\/([^/]+):\/createUploadSession$/.exec(path);
    if (upload && method === 'POST') {
      const parent = upload[1] ? decodeURIComponent(upload[1]) : 'root'; const name = decodeURIComponent(upload[2]);
      assert.equal(JSON.parse(body as string).item['@microsoft.graph.conflictBehavior'], 'fail');
      const id = `session-${++serial}`; sessions.set(id, { parent, name, bytes: new Uint8Array() });
      return json(200, { uploadUrl: `https://upload.up.1drv.com/${id}`, expirationDateTime: '2099-01-01T00:00:00Z' });
    }
    const empty = /^\/v1\.0\/me\/drive\/(?:items\/([^/:]+)|root):\/([^/]+):\/content$/.exec(path);
    if (empty && method === 'PUT') {
      const parent = empty[1] ? decodeURIComponent(empty[1]) : 'root'; const name = decodeURIComponent(empty[2]);
      assert.equal(url.searchParams.get('@microsoft.graph.conflictBehavior'), 'fail'); assert.equal(headers['If-None-Match'], '*');
      if ([...items.values()].some(item => item.parent === parent && item.name === name)) return json(409, {});
      const id = `item-${++serial}`; items.set(id, { id, parent, name, directory: false, bytes: new Uint8Array(), etag: `v-${serial}` });
      return json(201, { id, name, size: 0, file: {} });
    }
    const itemPath = /^\/v1\.0\/me\/drive\/items\/([^/]+)$/.exec(path);
    if (itemPath && method === 'GET') {
      const item = items.get(decodeURIComponent(itemPath[1]))!;
      return json(200, { id: item.id, size: item.bytes.length, eTag: item.etag, file: {}, '@microsoft.graph.downloadUrl': `https://files.1drv.com/${item.id}` });
    }
    if (itemPath && method === 'PATCH') {
      const item = items.get(decodeURIComponent(itemPath[1]))!; assert.equal(headers['If-Match'], item.etag);
      const parent = JSON.parse(body as string).parentReference.id;
      if ([...items.values()].some(other => other.parent === parent && other.name === item.name)) return json(409, {});
      item.parent = parent; return json(200, { id: item.id, parentReference: { id: parent } });
    }
    throw new Error(`unexpected Graph operation ${method} ${path}`);
  };
  const create = async (device: ReturnType<typeof fixture>) => {
    const auth = { clientId: 'app', accessToken: 'token', refreshToken: 'refresh', expiresAt: Date.now() + 3600000, driveId: 'drive', accountName: 'User' };
    const api = new OneDrive(request, () => auth, async () => {}); const secrets = new Map<string, string>();
    const connection = { provider: 'onedrive', clientId: 'app', driveId: 'drive', folderId: 'root', folderName: 'Root' };
    return createOneDriveBinding({ readConnection: () => connection, api, storage: device.storage,
      transfers: new Transfers(device.storage, () => {}), secrets: { getSecret: key => secrets.get(key) ?? null, setSecret: async (key, value) => { secrets.set(key, value); } },
      request, ranges: () => async (input, _method, headers) => {
        const item = items.get(new URL(input).pathname.slice(1))!; const match = /^bytes=(\d+)-(\d+)$/.exec(headers!.Range)!;
        const start = Number(match[1]); const end = Number(match[2]);
        return { status: 206, headers: { 'content-range': `bytes ${start}-${end}/${item.bytes.length}` }, body: item.bytes.slice(start, end + 1) };
      }, candidates: async () => [...device.files.keys()].filter(path => !path.startsWith('.')), checkpoint: async () => {}, protectedPath: () => false });
  };
  const first = fixture(); const second = fixture(); const a = await create(first); const b = await create(second);
  await first.storage.write('note.md', 'before\n'); await a.cloud.sync();
  assert.equal(await b.cloud.needsSync(), true);
  await b.cloud.sync();
  assert.equal(await second.storage.text('note.md'), 'before\n');
  assert.equal(await a.cloud.needsSync(), false);
  assert.equal(await b.cloud.needsSync(), false);
  await second.storage.write('note.md', 'after\n'); b.cloud.invalidate('note.md');
  assert.equal(await b.cloud.needsSync(), true);
  await b.cloud.sync();
  assert.equal(await a.cloud.needsSync(), true);
  await a.cloud.sync();
  assert.equal(await first.storage.text('note.md'), 'after\n'); assert.ok(writes > 0);
  await first.storage.write('empty.md', ''); a.cloud.invalidate('empty.md'); await a.cloud.sync(); await b.cloud.sync();
  assert.equal((await second.storage.read('empty.md')).length, 0);
  await first.storage.remove('empty.md'); a.cloud.invalidate('empty.md'); await a.cloud.sync(); await b.cloud.sync();
  assert.equal(await second.storage.adapter.exists('empty.md'), false);
  const trash = [...items.values()].find(item => item.name === 'Trash' && item.directory); assert.ok(trash);
  assert.ok([...items.values()].some(item => item.parent === trash.id && !item.directory && item.bytes.length === 0));
});

test('simulated OneDrive synchronizes and retains an empty file in Trash', async () => {
  const server = simulatedOneDrive(); const first = fixture(); const second = fixture();
  const a = client(first, server.drive(first.storage)); const b = client(second, server.drive(second.storage));
  await first.storage.write('empty.md', ''); await a.sync(); await b.sync();
  assert.equal(await second.storage.adapter.exists('empty.md'), true);
  assert.equal((await second.storage.read('empty.md')).length, 0);
  await first.storage.remove('empty.md'); a.invalidate('empty.md'); await a.sync(); await b.sync();
  assert.equal(await second.storage.adapter.exists('empty.md'), false);
  const trash = [...server.objects.values()].find(item => item.name === 'Trash' && item.directory);
  assert.ok(trash); assert.ok([...server.objects.values()].some(item => item.parent === trash.id && !item.directory && item.bytes.length === 0));
});

test('simulated OneDrive concurrent empty files converge without duplicate objects', async () => {
  const server = simulatedOneDrive(); const first = fixture(); const second = fixture();
  const a = client(first, server.drive(first.storage)); const b = client(second, server.drive(second.storage));
  await first.storage.write('empty.md', ''); await second.storage.write('empty.md', '');
  await Promise.all([a.sync(), b.sync()]); await a.sync(); await b.sync();
  const emptyOid = await hash(new Uint8Array());
  assert.equal([...server.objects.values()].filter(item => item.name === emptyOid).length, 1);
  assert.equal((await first.storage.read('empty.md')).length, 0);
  assert.equal((await second.storage.read('empty.md')).length, 0);
});
test('cloud sync rejects a streamed download whose content does not match the requested version', async () => {
  const source = fixture(); const target = fixture(); const remoteDrive = remote();
  await source.storage.write('note.md', 'original');
  await client(source, remoteDrive.drive).sync();
  remoteDrive.drive.downloadFile = async (_key, _path, _progress) => new FileStore(target.storage).store(new TextEncoder().encode('modified'));
  await assert.rejects(client(target, remoteDrive.drive).sync(), /校验失败/);
  assert.equal(await target.storage.adapter.exists('note.md'), false);
});
test('closing a backup list stops before downloading the next manifest', async () => {
  const data = fixture(), server = remote(), read = new AbortController();
  const drive = server.drive;
  drive.list = async () => ['1', '2'].map(n => 'config-backups/' + n.repeat(36));
  let reads = 0, warnings = 0;
  drive.download = async () => { reads++; read.abort(new Error('closed')); throw new Error('late error'); };
  const backup = new ConfigBackup(data.storage, drive, new Transfers(data.storage, () => {}), 'cloud');
  await assert.rejects(backup.list(() => { warnings++; }, read.signal), /closed/);
  assert.equal(reads, 1);
  assert.equal(warnings, 0);
});

test('selected configuration backup keeps paths and verifies its versioned manifest', async () => {
  const data = fixture(); const remoteDrive = remote();
  await data.storage.write('.obsidian/app.json', '{"theme":"dark"}');
  await data.storage.write('.obsidian/plugins/example/data.json', '{"enabled":true}');
  const backup = new ConfigBackup(data.storage, remoteDrive.drive, new Transfers(data.storage, () => {}), 'cloud');
  const saved = await backup.publish('.obsidian', ['app.json', 'plugins/example/data.json']);
  const reads: string[] = [];
  const download = remoteDrive.drive.download.bind(remoteDrive.drive);
  remoteDrive.drive.download = async name => { reads.push(name); return download(name); };
  assert.equal(await backup.hasBackupEntries(), true);
  assert.deepEqual(reads, []);
  assert.deepEqual(saved.files.map(file => file.path), ['app.json', 'plugins/example/data.json']);
  assert.deepEqual(await backup.list(), [saved]);
  assert.deepEqual(reads, [`config-backups/${saved.id}`]);
  assert.equal(remoteDrive.files.has(`objects/${saved.files[0].oid}`), true);
  const unavailable = 'config-backups/' + crypto.randomUUID();
  remoteDrive.files.set(unavailable, new Uint8Array());
  let warnings = 0;
  assert.deepEqual(await backup.list(() => { warnings++; }), [saved]);
  assert.equal(warnings, 1);
  const staged = await backup.stage(saved.id, ['app.json']);
  assert.equal(await data.storage.text(`${staged}/app.json`), '{"theme":"dark"}');
  remoteDrive.files.delete(unavailable);
  assert.equal(data.files.has(`${staged}/plugins/example/data.json`), false);
  await assert.rejects(backup.stage(saved.id, ['../note.md']), /选择/);
  await assert.rejects(backup.publish('.obsidian', ['../note.md']), /路径/);
  await assert.rejects(backup.publish('.obsidian', ['app.json', 'APP.json']), /重复/);
  await assert.rejects(backup.publish('.obsidian', ['plugins/easy-github/main.js']), /安装文件/);
  const invalid = { ...saved, files: [{ path: '../note.md', oid: 'a'.repeat(64), size: 1 }] };
  remoteDrive.files.set(`config-backups/${saved.id}`, new TextEncoder().encode(JSON.stringify(invalid)));
  await assert.rejects(backup.list(), /路径/);
});
test('oversized backup selection is rejected before reading any file contents', async () => {
  const data = fixture(), pack = new ConfigPackage();
  const backup = new ConfigBackup(data.storage, pack, new Transfers(data.storage, () => {}), 'local');
  data.storage.adapter.stat = async path => ({ type: 'file', size: path.endsWith('.bin') ? 13 * 1048576 : 2, mtime: 1, ctime: 1 });
  let reads = 0;
  data.storage.adapter.readBinary = async () => { reads++; throw Error('unexpected read'); };
  await assert.rejects(backup.publish('.obsidian', ['app.json', 'plugins/example/large.bin']), /12 MiB/);
  assert.equal(reads, 0);
  const key = 'objects/' + 'a'.repeat(64);
  await assert.rejects(pack.upload(key, new Uint8Array(12 * 1048576 + 1)), /12 MiB/);
  await pack.upload(key, new Uint8Array([42]));
  assert.deepEqual([...await new ConfigPackage(pack.encode()).download(key)], [42]);
});

test('distinct file sizes can establish an oversized package before any content is read', async () => {
  const data = fixture();
  const backup = new ConfigBackup(data.storage, new ConfigPackage(), new Transfers(data.storage, () => {}), 'local');
  data.storage.adapter.stat = async path => ({
    type: 'file', size: (path.endsWith('a.bin') ? 7 : 6) * 1048576, mtime: 1, ctime: 1,
  });
  data.storage.adapter.readBinary = async () => assert.fail('oversized package must be rejected before reading contents');
  await assert.rejects(backup.publish('.obsidian', ['plugins/example/a.bin', 'plugins/example/b.bin']), /12 MiB/);
});

test('configuration packages round-trip without changing the current Git connection', async () => {
  const data = fixture(); const pack = new ConfigPackage();
  const transactions = new Transfers(data.storage, () => {});
  const path = '.obsidian/plugins/easy-github/data.json';
  await data.storage.write(path, JSON.stringify({ settings: { intervalMinutes: 60, repository: 'old/notes' } }));
  const manifest = await new ConfigBackup(data.storage, pack, transactions, 'local').publish('.obsidian', ['plugins/easy-github/data.json']);
  await data.storage.write(path, JSON.stringify({ settings: { intervalMinutes: 30, repository: 'new/notes' } }));
  const restored = new ConfigBackup(data.storage, new ConfigPackage(pack.encode()), transactions, 'local');
  await restored.restore(manifest.id, ['plugins/easy-github/data.json']);
  assert.deepEqual(JSON.parse(await data.storage.text(path)).settings, { intervalMinutes: 60, repository: 'new/notes' });
});

test('configuration restore keeps device credentials and preserves the previous file', async () => {
  const data = fixture(); const cloud = remote(); const backup = new ConfigBackup(data.storage, cloud.drive, new Transfers(data.storage, () => {}), 'cloud');
  const path = '.obsidian/plugins/easy-github/data.json';
  await data.storage.write(path, JSON.stringify({ settings: { intervalMinutes: 60 }, tokenSecret: 'old-id', quark: { secret: 'old-cloud' } }));
  const saved = await backup.publish('.obsidian', ['plugins/easy-github/data.json']);
  const uploaded = JSON.parse(new TextDecoder().decode(cloud.files.get(`objects/${saved.files[0].oid}`)!));
  assert.equal(uploaded.tokenSecret, undefined); assert.equal(uploaded.quark, undefined);
  await data.storage.write(path, JSON.stringify({ settings: { intervalMinutes: 30 }, tokenSecret: 'current-id', quark: { secret: 'current-cloud' } }));
  await backup.restore(saved.id, ['plugins/easy-github/data.json']);
  const result = JSON.parse(await data.storage.text(path));
  assert.equal(result.settings.intervalMinutes, 60); assert.equal(result.tokenSecret, 'current-id');
  assert.equal(result.quark.secret, 'current-cloud');
  const copies = [...data.files.keys()].filter(name => name.startsWith('.easy-github/config-recovery/'));
  assert.equal(copies.length, 1); assert.match(await data.storage.text(copies[0]), /current-id/);
});

test('configuration backups remove all device connection references and restore local identities', async () => {
  const data = fixture(); const cloud = remote(); const backup = new ConfigBackup(data.storage, cloud.drive, new Transfers(data.storage, () => {}), 'cloud');
  const relative = 'plugins/easy-github/data.json'; const path = `.obsidian/${relative}`;
  const original = { settings: { intervalMinutes: 60, parentBinding: { root: '/old', prefix: 'vault' }, commitWholeRepository: true, provider: 'github', gitUsername: 'old-user', repositoryMode: 'existing',
    existingRemote: 'origin', existingRemoteBranch: 'main', repository: 'old/repo', branch: 'main', lastSuccess: 1, retryPending: true,
    gitBackend: 'github', routingIgnoreScope: 'shared' },
    tokenSecret: 'old-token', keySecret: 'old-key', publicKey: 'old-public', providerSecrets: { gitlab: 'old-gitlab' }, gitlabClientId: 'old-app',
    quark: { secret: 'old-quark' }, onedrive: { secret: 'old-one' }, cloudProvider: 'quark',
    dropboxSecret: 'old-dropbox', dropboxFolders: [{ accountId: 'old', path: '/old' }], webdavSecret: 'old-webdav' };
  await data.storage.write(path, JSON.stringify(original));
  const saved = await backup.publish('.obsidian', [relative]);
  const uploaded = JSON.parse(new TextDecoder().decode(cloud.files.get(`objects/${saved.files[0].oid}`)!));
  assert.deepEqual(uploaded, { settings: { intervalMinutes: 60 } });
  const current = { settings: { ...original.settings, intervalMinutes: 30, provider: 'gitlab', repository: 'new/repo',
    gitBackend: 'system', routingIgnoreScope: 'local' },
    tokenSecret: 'current-token', keySecret: 'current-key', publicKey: 'current-public', providerSecrets: { gitlab: 'current-gitlab' }, gitlabClientId: 'current-app',
    quark: { secret: 'current-quark' }, onedrive: { secret: 'current-one' }, cloudProvider: 'onedrive',
    dropboxSecret: 'current-dropbox', dropboxFolders: [{ accountId: 'new', path: '/new' }], webdavSecret: 'current-webdav' };
  await data.storage.write(path, JSON.stringify(current));
  await backup.restore(saved.id, [relative]);
  assert.deepEqual(JSON.parse(await data.storage.text(path)), { ...current, settings: { ...current.settings, intervalMinutes: 60 } });
});
test('configuration restore cannot overwrite the running plugin package from a remote manifest', async () => {
  const data = fixture(); const cloud = remote();
  const backup = new ConfigBackup(data.storage, cloud.drive, new Transfers(data.storage, () => {}), 'cloud');
  const target = '.obsidian/plugins/easy-github/main.js';
  await data.storage.write(target, 'current plugin');
  const bytes = new TextEncoder().encode('unexpected replacement'); const oid = await hash(bytes);
  const id = crypto.randomUUID();
  cloud.files.set(`objects/${oid}`, bytes);
  cloud.files.set(`config-backups/${id}`, new TextEncoder().encode(JSON.stringify({ version: 1, id, createdAt: Date.now(),
    files: [{ path: 'plugins/easy-github/main.js', oid, size: bytes.length }] })));
  await assert.rejects(backup.restore(id, ['plugins/easy-github/main.js']), /安装文件/);
  assert.equal(await data.storage.text(target), 'current plugin');
});
test('configuration restore detects edits made while the backup is downloading', async () => {
  const data = fixture(); const cloud = remote();
  const backup = new ConfigBackup(data.storage, cloud.drive, new Transfers(data.storage, () => {}), 'cloud');
  await data.storage.write('.obsidian/app.json', 'remote');
  const saved = await backup.publish('.obsidian', ['app.json']);
  await data.storage.write('.obsidian/app.json', 'before');
  const download = cloud.drive.download;
  cloud.drive.download = async name => {
    if (name.startsWith('objects/')) await data.storage.write('.obsidian/app.json', 'new edit');
    return download(name);
  };
  await assert.rejects(backup.restore(saved.id, ['app.json']), /发生变化/);
  assert.equal(await data.storage.text('.obsidian/app.json'), 'new edit');
});
test('configuration restore does not overwrite a file created during download', async () => {
  const source = fixture(); const target = fixture(); const cloud = remote();
  const upload = new ConfigBackup(source.storage, cloud.drive, new Transfers(source.storage, () => {}), 'cloud');
  const restore = new ConfigBackup(target.storage, cloud.drive, new Transfers(target.storage, () => {}), 'cloud');
  await source.storage.write('.obsidian/app.json', 'backup configuration');
  const saved = await upload.publish('.obsidian', ['app.json']);
  const download = cloud.drive.download;
  cloud.drive.download = async name => {
    if (name.startsWith('objects/')) await target.storage.write('.obsidian/app.json', 'created during restore');
    return download(name);
  };
  await assert.rejects(restore.restore(saved.id, ['app.json']), /发生变化/);
  assert.equal(await target.storage.text('.obsidian/app.json'), 'created during restore');
});

test('configuration restore checks all destinations before replacing the first file', async () => {
  const data = fixture(); const cloud = remote();
  const backup = new ConfigBackup(data.storage, cloud.drive, new Transfers(data.storage, () => {}), 'cloud');
  await data.storage.write('.obsidian/app.json', 'backup app');
  await data.storage.write('.obsidian/appearance.json', 'backup appearance');
  const saved = await backup.publish('.obsidian', ['app.json', 'appearance.json']);
  await data.storage.write('.obsidian/app.json', 'local app');
  await data.storage.write('.obsidian/appearance.json', 'local appearance');
  const download = cloud.drive.download;
  cloud.drive.download = async name => {
    if (name.startsWith('objects/')) await data.storage.write('.obsidian/appearance.json', 'new appearance');
    return download(name);
  };
  await assert.rejects(backup.restore(saved.id, ['app.json', 'appearance.json']), /发生变化/);
  assert.equal(await data.storage.text('.obsidian/app.json'), 'local app');
  assert.equal(await data.storage.text('.obsidian/appearance.json'), 'new appearance');
});

test('a Git migration baseline waits for the cloud version and detects later local edits', async () => {
  const r = remote(); const source = fixture(); const target = fixture();
  const first = client(source, r.drive); const second = client(target, r.drive);
  await target.storage.write('video.mp4', 'old Git version');
  const base = await hash(new TextEncoder().encode('old Git version'));
  await second.importGitBases({ 'video.mp4': { local: base, git: 'a'.repeat(40) } });
  assert.equal(await second.needsSync(), false);
  await second.sync(); assert.equal((await r.drive.list('changes')).length, 0);
  assert.equal(second.waitingForGitMigration, 1);
  await source.storage.write('video.mp4', 'new cloud version'); await first.sync();
  await target.storage.write('video.mp4', 'edited after Git migration');
  await assert.rejects(second.sync(), /冲突/);
  assert.equal(await target.storage.text('video.mp4'), 'edited after Git migration');
  const conflict = (await second.conflicts())[0];
  await second.resolve('video.mp4', 'local', conflict); await second.sync(); await first.sync();
  assert.equal(await source.storage.text('video.mp4'), 'edited after Git migration');
});
test('a matching local file is not replaced when the incoming cloud version has a different Git origin', async () => {
  const r = remote(); const source = fixture(); const target = fixture();
  const first = client(source, r.drive); const second = client(target, r.drive);
  await target.storage.write('video.mp4', 'local base');
  await second.importGitBases({ 'video.mp4': { local: await hash(new TextEncoder().encode('local base')), git: 'a'.repeat(40) } });
  await source.storage.write('video.mp4', 'unrelated cloud version');
  await first.importGitOrigins({ 'video.mp4': 'b'.repeat(40) }); await first.sync();
  await assert.rejects(second.sync(), /冲突/);
  assert.equal(await target.storage.text('video.mp4'), 'local base');
});
test('an interrupted Git-to-cloud publication retains its origin and can be resumed', async () => {
  const r = remote(); const source = fixture(); const target = fixture();
  const first = client(source, r.drive); const second = client(target, r.drive);
  await source.storage.write('video.mp4', 'new'); await target.storage.write('video.mp4', 'old');
  const origin = 'a'.repeat(40);
  await first.importGitOrigins({ 'video.mp4': origin });
  await second.importGitBases({ 'video.mp4': { local: await hash(new TextEncoder().encode('old')), git: origin } });
  r.fail(); await assert.rejects(first.sync(), /network/);
  await first.sync();
  const key = (await r.drive.list('changes'))[0];
  const publication = JSON.parse(new TextDecoder().decode(r.files.get(key)!));
  assert.equal(publication.changes[0].gitBase, origin);
  await second.sync(); assert.equal(await target.storage.text('video.mp4'), 'new');
});

test('a legacy cloud record without a Git origin requires a choice when content differs', async () => {
  const r = remote(); const source = fixture(); const target = fixture();
  const first = client(source, r.drive); const second = client(target, r.drive);
  await source.storage.write('video.mp4', 'new'); await target.storage.write('video.mp4', 'old');
  await second.importGitBases({ 'video.mp4': { local: await hash(new TextEncoder().encode('old')), git: 'a'.repeat(40) } });
  await first.sync(); await assert.rejects(second.sync(), /冲突/);
  assert.equal(await target.storage.text('video.mp4'), 'old');
});
test('a pending migrated file cannot be replaced by a conflicting cloud directory', async () => {
  const r = remote(); const target = fixture(); const sync = client(target, r.drive);
  await sync.importGitBases({ 'photo': { local: 'a'.repeat(64), git: 'b'.repeat(40) } });
  await target.storage.write('photo/child.md', 'local');
  await assert.rejects(sync.sync(), /文件与目录路径冲突/);
  assert.equal(await target.storage.text('photo/child.md'), 'local');
});
test('production cloud sync merges independent edits, preserves conflicts across restart and saves explicit choices', async () => {
  const r = remote(); const one = fixture(); const two = fixture();
  let a = client(one, r.drive); const b = client(two, r.drive);
  assert.equal((await a.conflicts()).length, 0); assert.equal(r.files.size, 0);
  await one.storage.write('note.md', 'first\n\nmiddle\n\nlast\n'); await a.sync(); await b.sync();
  await one.storage.write('note.md', 'A first\n\nmiddle\n\nlast\n');
  await two.storage.write('note.md', 'first\n\nmiddle\n\nB last\n');
  await Promise.all([a.sync(), b.sync()]); await a.sync(); await b.sync();
  assert.equal(await one.storage.text('note.md'), await two.storage.text('note.md'));
  await one.storage.write('note.md', 'one'); await two.storage.write('note.md', 'two');
  await b.sync(); await assert.rejects(a.sync(), /冲突/);
  a = client(one, r.drive); const conflict = (await a.conflicts())[0];
  await one.storage.write('note.md', 'new edit'); await assert.rejects(a.resolve('note.md', 'remote', conflict), /新修改/);
  await one.storage.write('note.md', 'one'); await a.resolve('note.md', 'edited', conflict, new TextEncoder().encode('saved')); await a.sync(); await b.sync();
  assert.equal(await two.storage.text('note.md'), 'saved');
});

test('offline rename and edit preserve both paths after explicit conflict resolution', async () => {
  const r = remote(); const one = fixture(); const two = fixture();
  const a = client(one, r.drive); const b = client(two, r.drive);
  await one.storage.write('old.md', 'base'); await a.sync(); await b.sync();
  await one.storage.adapter.rename('old.md', 'new.md');
  a.invalidate('old.md'); a.invalidate('new.md');
  await two.storage.write('old.md', 'edited'); b.invalidate('old.md');
  await a.sync(); await assert.rejects(b.sync(), /冲突/);
  assert.equal(await two.storage.text('old.md'), 'edited');
  assert.equal(await two.storage.text('new.md'), 'base');
  const conflict = (await b.conflicts()).find(item => item.path === 'old.md')!;
  await b.resolve('old.md', 'local', conflict); await b.sync(); await a.sync();
  for (const item of [one, two]) {
    assert.equal(await item.storage.text('old.md'), 'edited');
    assert.equal(await item.storage.text('new.md'), 'base');
  }
});

test('cloud files outside the comparison list require a whole-file selection even for independent text edits', async () => {
  const r = remote(); const one = fixture(); const two = fixture();
  const a = client(one, r.drive); const b = client(two, r.drive);
  await one.storage.write('data.csv', 'first\nmiddle\nlast\n'); await a.sync(); await b.sync();
  await one.storage.write('data.csv', 'A first\nmiddle\nlast\n');
  await two.storage.write('data.csv', 'first\nmiddle\nB last\n');
  await a.sync(); await assert.rejects(b.sync(), /冲突/);
  const conflict = (await b.conflicts())[0];
  assert.equal(conflict.path, 'data.csv');
  const originalDownload = r.drive.download; let downloads = 0;
  r.drive.download = async key => { if (key.startsWith('objects/')) downloads++; return originalDownload(key); };
  const versions = await b.versions('data.csv');
  assert.equal(versions.remote, null);
  assert.equal(versions.attachments.remote?.size, new TextEncoder().encode('A first\nmiddle\nlast\n').length);
  assert.equal(downloads, 0);
  await b.resolve('data.csv', 'remote', conflict); await b.sync();
  assert.equal(await two.storage.text('data.csv'), 'A first\nmiddle\nlast\n');
});

test('network errors while loading a merge base do not become missing-base conflicts', async () => {
  const r = remote(); const one = fixture(); const two = fixture();
  const a = client(one, r.drive); const b = client(two, r.drive);
  const base = 'first\n\nlast\n';
  await one.storage.write('note.md', base); await a.sync(); await b.sync();
  await one.storage.write('note.md', 'FIRST\n\nlast\n'); await a.sync();
  await two.storage.write('note.md', 'first\n\nLAST\n');
  const baseOid = await hash(new TextEncoder().encode(base));
  await two.storage.remove(`.easy-github/cloud-objects/${baseOid}`);
  const download = r.drive.download;
  r.drive.download = async name => { if (name === `objects/${baseOid}`) throw new Error('offline'); return download(name); };
  await assert.rejects(b.sync(), /offline/);
  assert.deepEqual(await b.conflicts(), []);
  assert.equal(await two.storage.text('note.md'), 'first\n\nLAST\n');
  r.drive.download = download;
  await b.sync();
  assert.equal(await two.storage.text('note.md'), 'FIRST\n\nLAST\n');
});

test('five offline devices converge after editing different paragraphs', async () => {
  const r = remote(); const devices = Array.from({ length: 5 }, () => fixture());
  const clients = devices.map(device => client(device, r.drive));
  const paragraphs = ['one', 'two', 'three', 'four', 'five'];
  await devices[0].storage.write('note.md', paragraphs.join('\n\n') + '\n');
  await clients[0].sync();
  for (const sync of clients.slice(1)) await sync.sync();
  for (let i = 0; i < devices.length; i++) {
    const updated = paragraphs.map((part, index) => index === i ? `${part} edited` : part);
    await devices[i].storage.write('note.md', updated.join('\n\n') + '\n');
  }
  // Each device publishes against the same base before observing its peers.
  await Promise.all(clients.map(sync => sync.sync()));
  const simultaneous = [...r.files.entries()].filter(([name]) => name.startsWith('changes/'))
    .map(([, bytes]) => JSON.parse(new TextDecoder().decode(bytes)))
    .filter(record => record.clock === 2);
  assert.equal(simultaneous.length, 5);
  assert.ok(simultaneous.every(record => record.changes[0].before === simultaneous[0].changes[0].before));
  for (let round = 0; round < 5; round++) for (const sync of clients) await sync.sync();
  const expected = paragraphs.map(part => `${part} edited`).join('\n\n') + '\n';
  for (const device of devices) assert.equal(await device.storage.text('note.md'), expected);
  for (const sync of clients) assert.deepEqual(await sync.conflicts(), []);
});

test('five offline devices editing the same paragraph retain each version for conflict handling', async () => {
  const r = remote(); const devices = Array.from({ length: 5 }, () => fixture());
  const clients = devices.map(device => client(device, r.drive));
  await devices[0].storage.write('note.md', 'base\n'); await clients[0].sync();
  for (const sync of clients.slice(1)) await sync.sync();
  for (let i = 0; i < devices.length; i++) await devices[i].storage.write('note.md', `device ${i}\n`);
  await Promise.all(clients.map(sync => sync.sync()));
  const publications = [...r.files.entries()].filter(([name]) => name.startsWith('changes/'))
    .map(([, bytes]) => JSON.parse(new TextDecoder().decode(bytes)))
    .filter(record => record.clock === 2);
  assert.equal(publications.length, 5);
  for (let i = 0; i < devices.length; i++) {
    const oid = await hash(new TextEncoder().encode(`device ${i}\n`));
    assert.ok(publications.some(record => record.changes[0].after === oid));
    assert.ok(r.files.has(`objects/${oid}`));
    await assert.rejects(clients[i].sync(), /冲突/);
    assert.equal(await devices[i].storage.text('note.md'), `device ${i}\n`);
    assert.equal((await clients[i].conflicts()).length, 1);
  }
});

test('a crash after an automatic merge preserves both edits on retry', async () => {
  const r = remote(); const one = fixture(); const two = fixture();
  const a = client(one, r.drive); const b = client(two, r.drive);
  await one.storage.write('note.md', 'first\n\nlast\n'); await a.sync(); await b.sync();
  await one.storage.write('note.md', 'FIRST\n\nlast\n'); await a.sync();
  await two.storage.write('note.md', 'first\n\nLAST\n');
  const atomic = two.storage.atomicJson.bind(two.storage); let interrupted = false;
  two.storage.atomicJson = async (path, value) => {
    const state = value as { applying?: { resolved?: string[] } };
    if (!interrupted && path.endsWith('/test.json') && state.applying?.resolved?.includes('note.md')) {
      interrupted = true; throw new Error('simulated crash');
    }
    return atomic(path, value);
  };
  await assert.rejects(b.sync(), /simulated crash/);
  assert.equal(await two.storage.text('note.md'), 'FIRST\n\nLAST\n');
  two.storage.atomicJson = atomic;
  await b.sync(); await a.sync();
  assert.equal(await two.storage.text('note.md'), 'FIRST\n\nLAST\n');
  assert.equal(await one.storage.text('note.md'), 'FIRST\n\nLAST\n');
});

test('a genuinely missing merge base remains a conflict for the user to resolve', async () => {
  const r = remote(); const one = fixture(); const two = fixture();
  const a = client(one, r.drive); const b = client(two, r.drive);
  const base = 'first\n\nlast\n';
  await one.storage.write('note.md', base); await a.sync(); await b.sync();
  await one.storage.write('note.md', 'FIRST\n\nlast\n'); await a.sync();
  await two.storage.write('note.md', 'first\n\nLAST\n');
  const baseOid = await hash(new TextEncoder().encode(base));
  await two.storage.remove(`.easy-github/cloud-objects/${baseOid}`);
  const download = r.drive.download;
  r.drive.download = async name => { if (name === `objects/${baseOid}`) throw new CloudObjectMissingError(); return download(name); };
  await assert.rejects(b.sync(), /冲突/);
  assert.equal((await b.conflicts())[0].reason, '共同基准缺失');
  assert.equal(await two.storage.text('note.md'), 'first\n\nLAST\n');
});

test('matching cloud files skip download and large differing files wait for an explicit choice', async () => {
  const r = remote(); const one = fixture(); const two = fixture();
  const a = client(one, r.drive); const b = client(two, r.drive);
  const download = r.drive.download; const stat = r.drive.stat!; let objects = 0; let large = false;
  r.drive.download = async name => { if (name.startsWith('objects/')) objects++; return download(name); };
  r.drive.stat = async name => { const value = await stat(name); return value && large && name.startsWith('objects/') ? { size: 5 * 1048576 } : value; };
  r.drive.downloadFile = async (name, _path, progress) => {
    const bytes = await r.drive.download(name); await progress(bytes.length); return new FileStore(two.storage).store(bytes);
  };
  await one.storage.write('attachment.bin', 'same'); await two.storage.write('attachment.bin', 'same');
  await a.sync(); await b.sync(); assert.equal(objects, 0);
  const markLarge = async (text: string) => {
    const oid = await hash(new TextEncoder().encode(text));
    for (const [name, bytes] of r.files) if (name.startsWith('changes/')) {
      const record = JSON.parse(new TextDecoder().decode(bytes));
      const item = record.changes.find((change: { after: string }) => change.after === oid);
      if (item) { item.size = 5 * 1048576; r.files.set(name, new TextEncoder().encode(JSON.stringify(record))); }
    }
  };
  await two.storage.write('attachment.bin', 'local edit'); b.invalidate('attachment.bin');
  await one.storage.write('attachment.bin', 'remote'); await a.sync(); await markLarge('remote'); large = true; objects = 0;
  await assert.rejects(b.sync(), /冲突/); assert.equal(objects, 0);
  assert.equal(await two.storage.text('attachment.bin'), 'local edit');
  const conflict = (await b.conflicts())[0];
  large = false; // The mock only reports a large size to exercise the choice UI.
  await b.resolve('attachment.bin', 'remote', conflict);
  assert.equal(objects, 1); assert.equal(await two.storage.text('attachment.bin'), 'remote');
  await b.sync(); await two.storage.write('attachment.bin', 'another local'); b.invalidate('attachment.bin');
  await one.storage.write('attachment.bin', 'another remote'); await a.sync(); await markLarge('another remote'); large = true; objects = 0;
  await assert.rejects(b.sync(), /冲突/); assert.equal(objects, 0);
  await b.resolve('attachment.bin', 'local', (await b.conflicts())[0]);
  assert.equal(objects, 0); assert.equal(await two.storage.text('attachment.bin'), 'another local');
});

test('opening a cloud conflict with unknown remote size does not download the attachment', async () => {
  const r = remote(); const one = fixture(); const two = fixture();
  const a = client(one, r.drive); const b = client(two, r.drive);
  await one.storage.write('attachment.bin', 'initial'); await a.sync(); await b.sync();
  await two.storage.write('attachment.bin', 'local change'); b.invalidate('attachment.bin');
  await one.storage.write('attachment.bin', 'new remote'); await a.sync();
  const oid = await hash(new TextEncoder().encode('new remote'));
  for (const [name, bytes] of r.files) if (name.startsWith('changes/')) {
    const record = JSON.parse(new TextDecoder().decode(bytes));
    const item = record.changes.find((change: { after: string }) => change.after === oid);
    if (item) { delete item.size; r.files.set(name, new TextEncoder().encode(JSON.stringify(record))); }
  }
  const download = r.drive.download; let objects = 0;
  r.drive.stat = undefined;
  r.drive.download = async name => { if (name.startsWith('objects/')) objects++; return download(name); };
  await assert.rejects(b.sync(), /冲突/);
  const versions = await b.versions('attachment.bin');
  assert.equal(objects, 0); assert.equal(versions.remote, null);
  assert.equal(versions.attachments.remote?.size, undefined);
  assert.equal(await two.storage.text('attachment.bin'), 'local change');
});

test('previewing a large local cloud conflict reuses its fingerprint and skips the small remote object', async () => {
  const server = remote(), source = fixture(), target = fixture(), path = 'note.md';
  server.drive.uploadFile = async (name, file) => {
    try { await server.drive.upload(name, await file.read(0, file.size)); }
    finally { await file.close(); }
  };
  const sender = client(source, server.drive), receiver = client(target, server.drive);
  await source.storage.write(path, 'baseline');
  await sender.sync(); await receiver.sync();
  const size = 1048577;
  await target.storage.write(path, 'x'.repeat(size));
  receiver.invalidate(path);
  await source.storage.write(path, 'small remote');
  await sender.sync();
  await assert.rejects(receiver.sync(), /冲突/);
  const download = server.drive.download;
  const read = target.storage.adapter.readBinary;
  let remoteReads = 0, localReads = 0;
  server.drive.download = async name => { if (name.startsWith('objects/')) remoteReads++; return download(name); };
  target.storage.adapter.readBinary = async name => { if (name === path) localReads++; return read(name); };
  const first = await receiver.versions(path);
  const second = await receiver.versions(path);
  assert.equal(remoteReads, 0);
  assert.equal(localReads, 0);
  assert.equal(first.local, null);
  assert.equal(first.remote, null);
  assert.equal(first.attachments.local?.size, size);
  assert.equal(first.attachments.remote?.size, 12);
  assert.deepEqual(first.conflict, second.conflict);
  await target.storage.write(path, 'new edit');
  await assert.rejects(receiver.resolve(path, 'remote', second.conflict), /新修改/);
  assert.equal(remoteReads, 0);
  assert.equal(await target.storage.text(path), 'new edit');
});

test('cloud metadata allows small text merges without a remote size API', async () => {
  const r = remote(); r.drive.stat = undefined;
  const one = fixture(); const two = fixture(); const a = client(one, r.drive); const b = client(two, r.drive);
  await one.storage.write('note.md', 'first\n\nmiddle\n\nlast\n'); await a.sync(); await b.sync();
  await one.storage.write('note.md', 'first A\n\nmiddle\n\nlast\n');
  await two.storage.write('note.md', 'first\n\nmiddle\n\nlast B\n');
  await a.sync(); await b.sync(); await a.sync();
  assert.equal(await one.storage.text('note.md'), 'first A\n\nmiddle\n\nlast B\n');
  assert.equal(await two.storage.text('note.md'), await one.storage.text('note.md'));
});
test('production cloud deletion moves data to Trash and retry reuses publication identity', async () => {
  const r = remote(); const data = fixture(); let a = client(data, r.drive);
  await data.storage.write('note.md', 'note'); r.fail(); await assert.rejects(a.sync(), /network/);
  const pending = (await data.storage.json<{ pending: { id: string } }>('.easy-github/cloud/test.json'))!.pending.id;
  a = client(data, r.drive); await a.sync();
  assert.equal([...r.files.keys()].filter(key => key.startsWith('changes/') && key.includes(pending)).length, 1);
  await data.storage.remove('note.md'); await a.sync(); assert.ok([...r.files.keys()].some(key => key.startsWith('Trash/')));
});

test('cloud deletion is not published if moving the backup to Trash fails', async () => {
  const server = remote(); const first = fixture(); const second = fixture();
  const sender = client(first, server.drive); const receiver = client(second, server.drive);
  await first.storage.write('note.md', 'original'); await sender.sync(); await receiver.sync();
  const count = (await server.drive.list('changes')).length;
  const move = server.drive.move!;
  let fail = true;
  server.drive.move = async (from, to) => {
    if (fail && to.startsWith('Trash/')) throw new Error('archive failed');
    await move(from, to);
  };
  await first.storage.remove('note.md'); sender.invalidate('note.md');
  await assert.rejects(sender.sync(), /archive failed/);
  assert.equal((await server.drive.list('changes')).length, count);
  await receiver.sync(); assert.equal(await second.storage.text('note.md'), 'original');
  fail = false; await sender.sync(); await receiver.sync();
  assert.equal(await second.storage.adapter.exists('note.md'), false);
  assert.ok((await server.drive.list('Trash')).length > 0);
});

test('cloud deletion waits if the old remote object cannot be read', async () => {
  const server = remote(); const first = fixture(); const second = fixture();
  const sender = client(first, server.drive); const receiver = client(second, server.drive);
  await first.storage.write('note.md', 'original'); await sender.sync(); await receiver.sync();
  const count = (await server.drive.list('changes')).length;
  const download = server.drive.download;
  server.drive.download = async name => {
    if (name.startsWith('objects/')) throw new Error('object unavailable');
    return download(name);
  };
  await first.storage.remove('note.md'); sender.invalidate('note.md');
  await assert.rejects(sender.sync(), /object unavailable/);
  assert.equal((await server.drive.list('changes')).length, count);
  await receiver.sync(); assert.equal(await second.storage.text('note.md'), 'original');
  server.drive.download = download;
  await sender.sync(); await receiver.sync();
  assert.equal(await second.storage.adapter.exists('note.md'), false);
});

test('cloud deletion retry after an uncertain Trash move preserves the remote backup', async () => {
  const server = remote(); const first = fixture(); const second = fixture();
  const sender = client(first, server.drive); const receiver = client(second, server.drive);
  await first.storage.write('note.md', 'original'); await sender.sync(); await receiver.sync();
  const move = server.drive.move!; let uncertain = true;
  server.drive.move = async (from, to) => {
    await move(from, to);
    if (uncertain && to.startsWith('Trash/')) { uncertain = false; throw new Error('response lost'); }
  };
  await first.storage.remove('note.md'); sender.invalidate('note.md');
  await assert.rejects(sender.sync(), /response lost/);
  await receiver.sync(); assert.equal(await second.storage.text('note.md'), 'original');
  await sender.sync(); await receiver.sync();
  assert.equal(await second.storage.adapter.exists('note.md'), false);
  const trash = await server.drive.list('Trash');
  assert.ok(trash.length > 0);
  assert.equal(new TextDecoder().decode(await server.drive.download(trash[0])), 'original');
});

test('cloud deletion retries a failed publication after backup without losing the file', async () => {
  const server = remote(); const first = fixture(); const second = fixture();
  let sender = client(first, server.drive); const receiver = client(second, server.drive);
  await first.storage.write('note.md', 'original'); await sender.sync(); await receiver.sync();
  const count = (await server.drive.list('changes')).length;
  await first.storage.remove('note.md'); sender.invalidate('note.md'); server.fail();
  await assert.rejects(sender.sync(), /network/);
  assert.equal((await server.drive.list('changes')).length, count);
  assert.ok((await server.drive.list('Trash')).length > 0);
  await receiver.sync(); assert.equal(await second.storage.text('note.md'), 'original');
  sender = client(first, server.drive); await sender.sync(); await receiver.sync();
  assert.equal(await second.storage.adapter.exists('note.md'), false);
  assert.equal((await server.drive.list('changes')).length, count + 1);
});

test('a pending cloud deletion respects temporary skips and new storage rules after restart', async () => {
  for (const mode of ['temporary', 'ignore', 'manual'] as const) {
    const server = remote(), first = fixture(), second = fixture(), path = 'report.pdf';
    const sender = client(first, server.drive), receiver = client(second, server.drive);
    await first.storage.write(path, 'original'); await sender.sync(); await receiver.sync();
    await first.storage.remove(path); server.fail();
    await assert.rejects(sender.sync(), /network/);
    const retry = client(first, server.drive);
    if (mode !== 'temporary') {
      const rules = compileRules([{ id: 'changed', name: 'changed', pattern: path, channel: mode, enabled: true }]);
      retry.skipLocalBySize = (name, size) => routeWithMargin(name, size, rules, 'cloud', 10)?.channel === mode;
    }
    await retry.sync(mode === 'temporary' ? { skipLocal: new Set([path]) } : {});
    assert.equal((await server.drive.list('changes')).length, 1, mode);
    await receiver.sync(); assert.equal(await second.storage.text(path), 'original');
    assert.equal(await retry.needsSync(), mode === 'temporary');
    retry.skipLocalBySize = undefined;
    await retry.sync(); await receiver.sync();
    assert.equal(second.files.has(path), false);
  }
});

test('a filtered cloud publication retries with a fresh identity and retains skipped Git origins', async () => {
  const server = remote(), first = fixture(), second = fixture(), path = 'held.pdf';
  const sender = client(first, server.drive), receiver = client(second, server.drive);
  const statePath = '.easy-github/cloud/test.json', origin = 'a'.repeat(40);
  await first.storage.write(path, 'large'); await first.storage.write('ok.pdf', 'ok');
  await sender.importGitOrigins({ [path]: origin });
  server.fail(); await assert.rejects(sender.sync(), /network/);
  type Pending = { pending: { id: string; clock: number; changes: { path: string }[] } };
  const original = (await first.storage.json<Pending>(statePath))!.pending;
  const retry = client(first, server.drive);
  retry.skipLocalBySize = (_, size) => size > 3;
  server.fail(); await assert.rejects(retry.sync(), /network/);
  const filtered = (await first.storage.json<Pending>(statePath))!.pending;
  assert.deepEqual(filtered.changes.map(change => change.path), ['ok.pdf']);
  assert.notEqual(filtered.id, original.id); assert.ok(filtered.clock > original.clock);
  await retry.sync(); await receiver.sync();
  assert.equal(second.files.has(path), false);
  assert.equal(await second.storage.text('ok.pdf'), 'ok');
  assert.deepEqual(await server.drive.list('changes'), [`changes/${String(filtered.clock).padStart(12, '0')}-${filtered.id}`]);
  retry.skipLocalBySize = undefined;
  await retry.sync();
  const keys = await server.drive.list('changes');
  assert.equal(keys.length, 2);
  assert.equal(JSON.parse(new TextDecoder().decode(server.files.get(keys[1]))).changes[0].gitBase, origin);
});

test('an acknowledged cloud deletion is reconciled without re-upload after a lost response and a new skip', async () => {
  const server = remote(), first = fixture(), second = fixture(), path = 'report.pdf';
  const sender = client(first, server.drive), receiver = client(second, server.drive);
  await first.storage.write(path, 'original'); await sender.sync(); await receiver.sync();
  const upload = server.drive.upload;
  let attempts = 0;
  server.drive.upload = async (key, bytes, progress) => {
    await upload(key, bytes, progress);
    if (key.startsWith('changes/')) { attempts++; throw new Error('response lost'); }
  };
  await first.storage.remove(path); await assert.rejects(sender.sync(), /response lost/);
  const retry = client(first, server.drive);
  retry.skipLocalBySize = () => true;
  await retry.sync(); await receiver.sync();
  assert.equal(attempts, 1);
  assert.equal((await server.drive.list('changes')).length, 2);
  assert.equal(second.files.has(path), false);
  assert.deepEqual(await retry.ownedPaths(), []);
  assert.equal(await retry.needsSync(), false);
});

test('a cloud retry preserves a mismatching remote manifest and the local pending record', async () => {
  const server = remote(), data = fixture(), sender = client(data, server.drive);
  await data.storage.write('report.pdf', 'data'); server.fail(); await assert.rejects(sender.sync(), /network/);
  const statePath = '.easy-github/cloud/test.json';
  const state = (await data.storage.json<{ pending: { clock: number; id: string } }>(statePath))!;
  const key = `changes/${String(state.pending.clock).padStart(12, '0')}-${state.pending.id}`;
  const different = new TextEncoder().encode(JSON.stringify({ ...state.pending, changes: [] }));
  server.files.set(key, different);
  await assert.rejects(client(data, server.drive).sync(), /同名文件/);
  assert.deepEqual(server.files.get(key), different);
  assert.deepEqual(await data.storage.json(statePath), state);
});

test('a pending cloud update cannot publish after another channel takes ownership', async () => {
  const server = remote(), first = fixture(), sender = client(first, server.drive), path = 'report.pdf';
  await first.storage.write(path, 'original'); await sender.sync();
  await first.storage.write(path, 'update'); server.fail(); await assert.rejects(sender.sync(), /network/);
  const retry = client(first, server.drive); retry.blockedPaths.add(path);
  await assert.rejects(retry.sync(), /已由 Git/);
  assert.equal((await server.drive.list('changes')).length, 1);
  retry.blockedPaths.clear(); await retry.sync();
  assert.equal((await server.drive.list('changes')).length, 2);
});

test('a file recreated during cloud deletion is eventually published again', async () => {
  const server = remote(); const first = fixture(); const second = fixture();
  const sender = client(first, server.drive); const receiver = client(second, server.drive);
  await first.storage.write('note.md', 'original'); await sender.sync(); await receiver.sync();
  const move = server.drive.move!; let recreated = false;
  server.drive.move = async (from, to) => {
    await move(from, to);
    if (!recreated && to.startsWith('Trash/')) {
      recreated = true; await first.storage.write('note.md', 'recreated'); sender.invalidate('note.md');
    }
  };
  await first.storage.remove('note.md'); sender.invalidate('note.md'); await sender.sync();
  assert.equal(await first.storage.text('note.md'), 'recreated');
  await sender.sync(); await receiver.sync();
  assert.equal(await second.storage.text('note.md'), 'recreated');
});

test('cloud currently propagates multiple local deletions in one publication', async () => {
  const server = remote(); const first = fixture(); const second = fixture();
  const sender = client(first, server.drive); const receiver = client(second, server.drive);
  for (const name of ['a.md', 'b.md', 'c.md']) await first.storage.write(name, name);
  await sender.sync(); await receiver.sync();
  const count = (await server.drive.list('changes')).length;
  for (const name of ['a.md', 'b.md', 'c.md']) { await first.storage.remove(name); sender.invalidate(name); }
  await sender.sync();
  assert.equal((await server.drive.list('changes')).length, count + 1);
  const files = await server.drive.list('changes');
  const records = await Promise.all(files.map(async key => JSON.parse(new TextDecoder().decode(await server.drive.download(key)))));
  assert.ok(records.some(record => record.changes.filter((change: { after: string | null }) => change.after === null).length === 3));
  await receiver.sync();
  for (const name of ['a.md', 'b.md', 'c.md']) assert.equal(await second.storage.adapter.exists(name), false);
  assert.equal((await server.drive.list('Trash')).length, 3);
});

test('cloud deletion refuses a corrupted old object instead of publishing deletion', async () => {
  const server = remote(); const first = fixture(); const second = fixture();
  const sender = client(first, server.drive); const receiver = client(second, server.drive);
  await first.storage.write('note.md', 'original'); await sender.sync(); await receiver.sync();
  const count = (await server.drive.list('changes')).length;
  const download = server.drive.download;
  server.drive.download = async name => name.startsWith('objects/') ? new TextEncoder().encode('corrupted') : download(name);
  await first.storage.remove('note.md'); sender.invalidate('note.md');
  await assert.rejects(sender.sync());
  assert.equal((await server.drive.list('changes')).length, count);
  assert.equal((await server.drive.list('Trash')).length, 0);
  await receiver.sync(); assert.equal(await second.storage.text('note.md'), 'original');
});

test('temporarily skipped cloud path does not publish its local deletion', async () => {
  const server = remote(); const first = fixture(); const second = fixture();
  const sender = client(first, server.drive); const receiver = client(second, server.drive);
  await first.storage.write('note.md', 'original'); await sender.sync(); await receiver.sync();
  const count = (await server.drive.list('changes')).length;
  await first.storage.remove('note.md'); sender.invalidate('note.md');
  await sender.sync({ skipLocal: new Set(['note.md']) });
  assert.equal((await server.drive.list('changes')).length, count);
  await receiver.sync(); assert.equal(await second.storage.text('note.md'), 'original');
  await sender.sync(); await receiver.sync();
  assert.equal(await second.storage.adapter.exists('note.md'), false);
});

test('deletion on one device and edits on another require a choice and can restore the edit', async () => {
  const r = remote(); const one = fixture(); const two = fixture();
  const a = client(one, r.drive); const b = client(two, r.drive);
  await one.storage.write('note.md', 'original'); await a.sync(); await b.sync();
  await one.storage.remove('note.md'); await two.storage.write('note.md', 'edited while offline');
  await a.sync();
  await assert.rejects(b.sync(), /冲突/);
  assert.equal(await two.storage.text('note.md'), 'edited while offline');
  const [conflict] = await b.conflicts();
  assert.equal(conflict.remote, null);
  await b.resolve('note.md', 'local', conflict); await b.sync(); await a.sync();
  assert.equal(await one.storage.text('note.md'), 'edited while offline');
  assert.ok([...r.files.keys()].some(key => key.startsWith('Trash/')));
});
test('production cloud keeps each connection baseline and supports keeping both versions', async () => {
  const first = remote(); const second = remote(); const data = fixture(); const peer = fixture();
  const a = client(data, first.drive, '.easy-github/cloud/A.json'); const b = client(data, second.drive, '.easy-github/cloud/B.json');
  const other = client(peer, first.drive);
  await data.storage.write('note.md', 'base'); await a.sync(); await other.sync(); await b.sync();
  await data.storage.write('note.md', 'B'); await b.sync(); await peer.storage.write('note.md', 'A'); await other.sync();
  await assert.rejects(a.sync(), /冲突/); await a.resolve('note.md', 'both', (await a.conflicts())[0]); await a.sync();
  await other.sync(); assert.equal(await peer.storage.text('note.md'), 'B'); assert.equal(await peer.storage.text('note (远程副本 1).md'), 'A');
});

test('distinct directory identities preserve their own baselines when switching back', async () => {
  const first = remote(); const second = remote(); const device = fixture(); const peer = fixture();
  const connect = (data: ReturnType<typeof fixture>, drive: CloudDrive, identity: string) => new CloudSync(
    data.storage, drive, `.easy-github/cloud/${identity}.json`, async () => [...data.files.keys()].filter(path => !path.startsWith('.')),
    new Transfers(data.storage, () => {}), identity, identity);
  const a = connect(device, first.drive, 'folder-a'); const b = connect(device, second.drive, 'folder-b');
  const aPeer = connect(peer, first.drive, 'folder-a');
  await device.storage.write('note.md', 'base'); await a.sync(); await aPeer.sync(); await b.sync();
  await device.storage.write('note.md', 'local from B'); await b.sync();
  await peer.storage.write('note.md', 'remote on A'); await aPeer.sync();
  await assert.rejects(a.sync(), /冲突/);
  const conflict = (await a.conflicts())[0];
  assert.equal(await device.storage.text('note.md'), 'local from B');
  await a.resolve('note.md', 'both', conflict); await a.sync(); await aPeer.sync();
  assert.equal(await peer.storage.text('note.md'), 'local from B');
  assert.equal(await peer.storage.text('note (远程副本 1).md'), 'remote on A');
  assert.equal((await second.drive.list('libraries'))[0], 'libraries/folder-b');
});

test('switching clouds cannot publish a temporary absence left by interrupted recovery', async () => {
  const cloud = remote(); const data = fixture();
  const b = new CloudSync(data.storage, cloud.drive, '.easy-github/cloud/B.json',
    async () => [...data.files.keys()].filter(path => !path.startsWith('.')), new Transfers(data.storage, () => {}), 'B', 'connection-b');
  await data.storage.write('note.md', 'original'); await b.sync();
  await data.storage.write('.easy-github/incoming', 'remote A');
  const files = new FileStore(data.storage, async () => {}, () => {}, '.easy-github/cloud-installs', '.easy-github/cloud-recovery', 'connection-a');
  const before = (await files.snapshot('note.md'))!; const after = (await files.snapshot('.easy-github/incoming'))!;
  const rename = data.storage.adapter.rename;
  data.storage.adapter.rename = async (from, to) => { if (from.endsWith('/payload')) throw new Error('interrupted'); await rename(from, to); };
  await assert.rejects(files.install('note.md', before, after), /interrupted/);
  data.storage.adapter.rename = rename;
  const count = (await cloud.drive.list('changes')).length;
  await assert.rejects(b.sync(), /切回原网盘/);
  assert.equal((await cloud.drive.list('changes')).length, count);
  await files.recover();
  assert.equal(await data.storage.text('note.md'), 'remote A');
  await b.sync();
  const peer = fixture(); const peerSync = new CloudSync(peer.storage, cloud.drive, '.easy-github/cloud/B.json',
    async () => [...peer.files.keys()].filter(path => !path.startsWith('.')), new Transfers(peer.storage, () => {}), 'B', 'connection-b');
  await peerSync.sync();
  assert.equal(await peer.storage.text('note.md'), 'remote A');
});

test('concurrent empty-cloud initialization converges on a deterministic library identity', async () => {
  const r = remote(); const a = fixture(); const b = fixture();
  await a.storage.write('a.md', 'a'); await b.storage.write('b.md', 'b');
  const one = client(a, r.drive); const two = client(b, r.drive);
  await Promise.all([one.sync(), two.sync()]); await one.sync(); await two.sync();
  assert.equal((await r.drive.list('libraries')).length, 1);
  assert.equal(await a.storage.text('b.md'), 'b'); assert.equal(await b.storage.text('a.md'), 'a');
});

test('reopening a conflict refreshes the local fingerprint and permits saving the newer edit', async () => {
  const r = remote(); const one = fixture(); const two = fixture(); const a = client(one, r.drive); const b = client(two, r.drive);
  await one.storage.write('note.md', 'base'); await a.sync(); await b.sync();
  await one.storage.write('note.md', 'a'); await two.storage.write('note.md', 'b'); await b.sync(); await assert.rejects(a.sync());
  await one.storage.write('note.md', 'new local'); const preview = await a.versions('note.md');
  await a.resolve('note.md', 'local', preview.conflict); await a.sync(); await b.sync();
  assert.equal(await two.storage.text('note.md'), 'new local');
});

test('cloud sync skips its own installation in both directions and still receives notes', async () => {
  const r = remote(), source = fixture(), target = fixture();
  const path = 'custom/plugins/EasyNotesSync/main.js';
  const legacy = 'custom/plugins/easy-github/main.js';
  await source.storage.write(path, 'remote plugin'); await source.storage.write('note.md', 'note');
  await source.storage.write(legacy, 'remote legacy plugin');
  await client(source, r.drive).sync();
  await target.storage.write(path, 'installed plugin');
  await target.storage.write(legacy, 'installed legacy plugin');
  const localConfig = 'custom/plugins/easynotessync/data.json';
  await target.storage.write(localConfig, 'device only');
  const before = await r.drive.list('changes');
  const beforeObjects = await r.drive.list('objects');
  const sync = new CloudSync(target.storage, r.drive, '.easy-github/cloud/test.json', async () => [path, legacy, localConfig, 'note.md'],
    new Transfers(target.storage, () => {}), 'cloud', 'cloud-library-v1', p => p.startsWith('custom/'), 'custom/plugins/easynotessync');
  await sync.sync(); await sync.sync();
  assert.equal(await target.storage.text(path), 'installed plugin');
  assert.equal(await target.storage.text(legacy), 'installed legacy plugin');
  assert.equal(await target.storage.text('note.md'), 'note');
  assert.equal(await target.storage.text(localConfig), 'device only');
  assert.deepEqual(await r.drive.list('objects'), beforeObjects);
  assert.deepEqual(await r.drive.list('changes'), before);
});

test('custom settings paths and case-only path collisions are rejected before applying files', async () => {
  const r = remote(); const source = fixture(); const target = fixture();
  const a = client(source, r.drive);
  await source.storage.write('private-settings/plugin.js', 'code'); await a.sync();
  const b = new CloudSync(target.storage, r.drive, '.easy-github/cloud/test.json', async () => [], new Transfers(target.storage, () => {}), 'cloud', 'cloud-library-v1', path => path.startsWith('private-settings/'));
  await assert.rejects(b.sync(), /受保护/); assert.equal(target.files.has('private-settings/plugin.js'), false);
  const another = fixture(); const drive = remote(); const conflicting = client(another, drive.drive);
  await another.storage.write('Note.md', 'one'); await another.storage.write('note.md', 'two');
  await assert.rejects(conflicting.sync(), /大小写路径冲突/);
  assert.equal((await drive.drive.list('changes')).length, 0);
  assert.equal(await another.storage.text('Note.md'), 'one'); assert.equal(await another.storage.text('note.md'), 'two');
  const invalid = fixture(); const blocked = client(invalid, remote().drive);
  await invalid.storage.write('AUX.md', 'keep'); await assert.rejects(blocked.sync(), /跨设备/);
  assert.equal(await invalid.storage.text('AUX.md'), 'keep');
});

test('manual cloud configuration strips credentials and rereads remote publications after another device updates them', async () => {
  const r = remote(); const data = fixture(); const cached = new Map<string, string[]>();
  const drive: CloudDrive = { ...r.drive, reset: () => cached.clear(), list: async prefix => {
    if (!cached.has(prefix)) cached.set(prefix, await r.drive.list(prefix)); return cached.get(prefix)!;
  } };
  const sync = client(data, drive);
  const files = { 'main.js': new TextEncoder().encode('module.exports={}'), 'styles.css': new Uint8Array(),
    'manifest.json': await (await import('node:fs/promises')).readFile('manifest.json') };
  const config = { version: 4 as const, intervalMinutes: 30, autoSync: false, rules: [{ id: 'video', name: '视频', pattern: '**/*.mp4\n视频/**', sizeCondition: '<100,>20', channel: 'cloud' as const, enabled: true }], token: 'private' };
  await sync.publishSetup(config, files); assert.equal((await sync.readSetup())?.config.intervalMinutes, 30);
  await publishSettings(r.drive, { ...config, intervalMinutes: 60 }, files);
  const received = await sync.readSetup(); assert.equal(received?.config.intervalMinutes, 60);
  assert.equal(received?.config.version, 4);
  assert.equal(JSON.stringify(received?.config).includes('private'), false);
  assert.equal(received?.config.rules[0].sizeCondition, '(20,100)');
  assert.equal(received?.config.rules[0].pattern, '**/*.mp4\n视频/**');
  assert.deepEqual(received?.files['main.js'], files['main.js']);
});

test('old cloud configurations cannot be misinterpreted as Glob patterns', async () => {
  for (const version of [1, 2]) {
    const r = remote(); const sync = client(fixture(), r.drive);
    const files = { 'main.js': new Uint8Array(), 'styles.css': new Uint8Array(),
      'manifest.json': new TextEncoder().encode(JSON.stringify({ id: 'easy-github', version: '0.1.30' })) };
    await sync.publishSetup({ version: 1, intervalMinutes: 30, autoSync: false, rules: [] }, files);
    const rule = { id: 'old', name: '旧规则', pattern: '^视频/', channel: 'cloud', enabled: true,
      ...(version === 1 ? { minimumMB: 20, maximumMB: 80 } : { sizeCondition: '>20,<=80' }) };
    const config = new TextEncoder().encode(JSON.stringify({ version, intervalMinutes: 30, autoSync: false, rules: [rule] }));
    const oid = await hash(config); r.files.set(`objects/${oid}`, config);
    const key = (await r.drive.list('bootstrap'))[0];
    const publication = JSON.parse(new TextDecoder().decode(r.files.get(key)));
    publication.config = oid; r.files.set(key, new TextEncoder().encode(JSON.stringify(publication)));
    await assert.rejects(sync.readSetup(), /旧版云配置使用正则规则/);
  }
});


test('cloud sync reads the object inventory once per run and skips identical incoming content', async () => {
  const r = remote(); const one = fixture(); let inventories = 0; let downloads = 0;
  const drive: CloudDrive = { ...r.drive,
    list: async prefix => { if (prefix === 'objects') inventories++; return r.drive.list(prefix); },
    download: async key => { if (key.startsWith('objects/')) downloads++; return r.drive.download(key); },
  };
  const first = client(one, drive);
  for (let index = 0; index < 5; index++) await one.storage.write(`note-${index}.md`, `content ${index}`);
  await first.sync(); assert.equal(inventories, 1);
  const two = fixture();
  for (let index = 0; index < 5; index++) await two.storage.write(`note-${index}.md`, `content ${index}`);
  await client(two, drive).sync(); assert.equal(downloads, 0);
  await one.storage.write('extra.md', 'extra'); await first.sync(); assert.equal(inventories, 2);
});

test('case-insensitive file-folder collisions and Git ownership fail before cloud application', async () => {
  const r = remote(); const source = fixture();
  await source.storage.write('Foo', 'file'); await source.storage.write('foo/bar.md', 'child');
  await assert.rejects(client(source, r.drive).sync(), /文件与目录路径冲突/);
  assert.equal((await r.drive.list('changes')).length, 0);
  const first = fixture(); await first.storage.write('note.md', 'remote'); await client(first, r.drive).sync();
  const target = fixture(); await target.storage.write('Note.md', 'Git content');
  const second = new CloudSync(target.storage, r.drive, '.easy-github/cloud/test.json', async () => [], new Transfers(target.storage, () => {}), 'cloud');
  second.blockedPaths = new Set(['Note.md']);
  await assert.rejects(second.sync(), /已由 Git/);
  assert.equal(await target.storage.text('Note.md'), 'Git content'); assert.equal(target.files.has('note.md'), false);
});


test('cloud file-directory replacements cannot overlap Git-owned ancestors or descendants', async () => {
  for (const [cloudPath, gitPath] of [['Foo', 'foo/child.md'], ['foo/file.md', 'Foo']]) {
    const r = remote(); const source = fixture(); const target = fixture();
    await source.storage.write(cloudPath, 'remote'); await client(source, r.drive).sync();
    await target.storage.write(gitPath, 'Git content');
    const sync = new CloudSync(target.storage, r.drive, '.easy-github/cloud/test.json', async () => [], new Transfers(target.storage, () => {}), 'cloud');
    sync.blockedPaths = new Set([gitPath]);
    await assert.rejects(sync.sync(), /已由 Git/);
    assert.equal(await target.storage.text(gitPath), 'Git content'); assert.equal(target.files.has(cloudPath), false);
  }
});


test('cloud conflict preview excludes concurrent resolution and honors changed protected paths', async () => {
  const r = remote(); const one = fixture(); const two = fixture(); let protectedNow = false;
  const drive: CloudDrive = { ...r.drive };
  const a = new CloudSync(one.storage, drive, '.easy-github/cloud/test.json', async () => ['note.md'], new Transfers(one.storage, () => {}), 'cloud', 'cloud-library-v1', path => protectedNow && path === 'note.md');
  const b = client(two, r.drive);
  await one.storage.write('note.md', 'base'); await a.sync(); await b.sync();
  await one.storage.write('note.md', 'local'); await two.storage.write('note.md', 'remote'); await b.sync(); await assert.rejects(a.sync(), /冲突/);
  const conflict = (await a.conflicts())[0];
  await one.storage.remove(`.easy-github/cloud-objects/${conflict.remote}`);
  let release!: () => void; let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  drive.download = async name => {
    entered(); await new Promise<void>(resolve => { release = resolve; }); return r.drive.download(name);
  };
  const preview = a.versions('note.md'); await started;
  try { await assert.rejects(a.resolve('note.md', 'local', conflict), /等待网盘任务/); }
  finally { release(); await preview; }
  protectedNow = true;
  await assert.rejects(a.versions('note.md'), /受保护/);
  await assert.rejects(a.resolve('note.md', 'remote', conflict), /受保护/);
  assert.equal(await one.storage.text('note.md'), 'local');
});

test('automatic cloud checks skip unchanged content and discover remote changes and deletions', async () => {
  const r = remote(); const one = fixture(); const two = fixture(); const a = client(one, r.drive);
  let selections = 0;
  const b = new CloudSync(two.storage, r.drive, '.easy-github/cloud/test.json', async () => {
    selections++;
    return [...two.files.keys()].filter(path => !path.startsWith('.'));
  }, new Transfers(two.storage, () => {}), 'test cloud');
  await one.storage.write('note.md', 'base'); assert.equal(await a.needsSync(), true);
  await a.sync(); await b.sync();
  assert.equal(await a.needsSync(), false);
  await one.storage.write('note.md', 'edit'); assert.equal(await a.needsSync(), true);
  await a.sync();
  const selectionsBeforeCheck = selections;
  assert.equal(await b.needsSync(), true);
  assert.equal(selections, selectionsBeforeCheck);
  await b.sync();
  assert.equal(await b.needsSync(), false);
  await two.storage.remove('note.md'); assert.equal(await b.needsSync(), true);
});

test('cloud publication prioritizes referenced files while keeping publication dependencies ordered', async () => {
  const r = remote(); const source = fixture(); const target = fixture(); const a = client(source, r.drive); const b = client(target, r.drive);
  await source.storage.write('z.bin', 'other'); await source.storage.write('note.md', 'note'); await source.storage.write('pic.png', 'image'); await a.sync();
  const written: string[] = []; const write = target.storage.adapter.writeBinary;
  target.storage.adapter.writeBinary = async (path, bytes) => { if (!path.startsWith('.')) written.push(path); await write(path, bytes); };
  let activate!: () => void;
  const { NotePriority } = await import('../src/priority');
  b.priority = new NotePriority(() => ['pic.png'], callback => { activate = callback; return 1; }, () => {});
  b.priority.focus('note.md'); activate(); await b.sync();
  assert.deepEqual(written, ['note.md', 'pic.png', 'z.bin']);
});
test('case-only rename cannot publish a change that other devices cannot replay', async () => {
  const server = remote(); const source = fixture(); const sync = client(source, server.drive);
  await source.storage.write('note.md', 'first'); await sync.sync();
  await source.storage.adapter.rename('note.md', 'Note.md');
  await assert.rejects(sync.sync(), /仅大小写.*临时名称/);
  assert.equal((await server.drive.list('changes')).length, 1);
  const target = fixture(); const receiver = client(target, server.drive); await receiver.sync();
  assert.equal(await target.storage.text('note.md'), 'first');
  await source.storage.adapter.rename('Note.md', 'temp.md');
  await sync.sync(); await receiver.sync();
  await source.storage.adapter.rename('temp.md', 'Note.md');
  await sync.sync(); await receiver.sync();
  assert.equal(await target.storage.text('Note.md'), 'first');
  assert.equal(await target.storage.adapter.exists('note.md'), false);
});
test('restoring many small configuration files keeps only metadata for originals', async () => {
  const data = fixture(); const server = remote();
  const backup = new ConfigBackup(data.storage, server.drive, new Transfers(data.storage, () => {}), 'cloud');
  const paths = Array.from({ length: 12 }, (_, index) => `plugins/example/config-${index}.json`);
  for (const path of paths) await data.storage.write(`.obsidian/${path}`, 'saved');
  const manifest = await backup.publish('.obsidian', paths);
  for (const path of paths) await data.storage.write(`.obsidian/${path}`, 'local');
  const store = (backup as unknown as { files: FileStore }).files;
  const install = store.install.bind(store); let checked = 0;
  store.install = async (path, before, after) => {
    assert.ok(before); assert.equal(before.bytes, undefined); checked++;
    await install(path, before, after);
  };
  await backup.restore(manifest.id, paths);
  assert.equal(checked, paths.length);
  for (const path of paths) assert.equal(await data.storage.text(`.obsidian/${path}`), 'saved');
});
test('metadata-only configuration restore preserves edits made during download', async () => {
  for (const path of ['app.json', 'plugins/easynotessync/data.json']) {
    const data = fixture(); const server = remote();
    const backup = new ConfigBackup(data.storage, server.drive, new Transfers(data.storage, () => {}), 'cloud');
    const target = `.obsidian/${path}`;
    await data.storage.write(target, '{"state":"saved"}'); const manifest = await backup.publish('.obsidian', [path]);
    await data.storage.write(target, '{"state":"before"}');
    const download = server.drive.download;
    server.drive.download = async key => {
      if (key.startsWith('objects/')) await data.storage.write(target, '{"state":"edited"}');
      return download(key);
    };
    await assert.rejects(backup.restore(manifest.id, [path]), /出现新修改/);
    assert.equal(await data.storage.text(target), '{"state":"edited"}');
  }
});

test('automatic cloud scans skip manual files before content reads, retaining the old cloud version', async () => {
  const data = fixture(), server = remote(), sync = client(data, server.drive);
  const path = 'video.mp4';
  await data.storage.write(path, 'small');
  await sync.sync();
  const old = new Map(server.files);
  await data.storage.write(path, 'now larger');
  sync.skipLocalBySize = (name, size) => name === path && size > 5;
  const read = data.storage.adapter.readBinary;
  data.storage.adapter.readBinary = name => {
    assert.notEqual(name, path, 'manual file was opened');
    return read(name);
  };
  assert.equal(await sync.needsSync(), false);
  await sync.sync();
  assert.deepEqual(server.files, old);
  data.storage.adapter.readBinary = read;
  sync.skipLocalBySize = undefined;
  assert.equal(await sync.needsSync(), true);
});

test('a cloud file above the new default limit is skipped without reading or publishing it', async () => {
  const data = fixture(), server = remote(), sync = client(data, server.drive);
  const path = 'paper.pdf'; await data.storage.write(path, 'original'); await sync.sync();
  const before = new Map(server.files), rules = compileRules(presetRules()), stat = data.storage.adapter.stat;
  data.storage.adapter.stat = async name => {
    const entry = await stat(name);
    return name === path && entry ? { ...entry, size: 200 * 1048576 + 1 } : entry;
  };
  sync.skipLocalBySize = (name, size) => ['manual', 'ignore'].includes(routeWithMargin(name, size, rules, 'cloud', 10)?.channel ?? '');
  const read = data.storage.adapter.readBinary;
  data.storage.adapter.readBinary = name => { assert.notEqual(name, path); return read(name); };
  await sync.sync(); assert.deepEqual(server.files, before);
});

test('a locally missing ignored cloud file with a known large baseline does not publish deletion', async () => {
  const data = fixture(), server = remote(), sync = client(data, server.drive);
  const path = 'paper.pdf'; await data.storage.write(path, 'original'); await sync.sync();
  const statePath = '.easy-github/cloud/test.json';
  const state = (await data.storage.json<any>(statePath))!;
  state.baseSizes[path].size = 200 * 1048576 + 1;
  await data.storage.atomicJson(statePath, state); await data.storage.remove(path); sync.invalidate(path);
  const rules = compileRules(presetRules());
  sync.skipLocalBySize = (name, size) => ['manual', 'ignore'].includes(routeWithMargin(name, size, rules, 'cloud', 10)?.channel ?? '');
  const before = new Map(server.files); await sync.sync(); assert.deepEqual(server.files, before);
});

test('an absent cloud file with missing baseline size consults the remote size before deletion', async () => {
  const data = fixture(), server = remote(), sync = client(data, server.drive);
  const path = 'paper.pdf'; await data.storage.write(path, 'original'); await sync.sync();
  const statePath = '.easy-github/cloud/test.json'; const state = (await data.storage.json<any>(statePath))!;
  delete state.baseSizes[path]; await data.storage.atomicJson(statePath, state);
  await data.storage.remove(path); sync.invalidate(path);
  const stat = server.drive.stat!;
  server.drive.stat = async name => name.startsWith('objects/') ? { size: 200 * 1048576 + 1 } : stat(name);
  const rules = compileRules(presetRules());
  sync.skipLocalBySize = (name, size) => ['manual', 'ignore'].includes(routeWithMargin(name, size, rules, 'cloud', 10)?.channel ?? '');
  const before = new Map(server.files); await sync.sync(); assert.deepEqual(server.files, before);
});

test('an absent cloud file with no available size is not deleted without knowing its rule', async () => {
  const data = fixture(), server = remote(), sync = client(data, server.drive);
  const path = 'paper.pdf'; await data.storage.write(path, 'original'); await sync.sync();
  const statePath = '.easy-github/cloud/test.json'; const state = (await data.storage.json<any>(statePath))!;
  delete state.baseSizes[path]; await data.storage.atomicJson(statePath, state);
  await data.storage.remove(path); sync.invalidate(path); server.drive.stat = undefined;
  const rules = compileRules(presetRules());
  sync.skipLocalBySize = (name, size) => ['manual', 'ignore'].includes(routeWithMargin(name, size, rules, 'cloud', 10)?.channel ?? '');
  const before = new Map(server.files); await assert.rejects(sync.sync(), /无法确认云端文件大小/); assert.deepEqual(server.files, before);
});

test('an absent cloud file with an eligible remote size can still be deleted', async () => {
  const data = fixture(), server = remote(), sync = client(data, server.drive);
  const path = 'paper.pdf'; await data.storage.write(path, 'original'); await sync.sync();
  const statePath = '.easy-github/cloud/test.json'; const state = (await data.storage.json<any>(statePath))!;
  delete state.baseSizes[path]; await data.storage.atomicJson(statePath, state);
  await data.storage.remove(path); sync.invalidate(path);
  const rules = compileRules(presetRules());
  sync.skipLocalBySize = (name, size) => ['manual', 'ignore'].includes(routeWithMargin(name, size, rules, 'cloud', 10)?.channel ?? '');
  const count = (await server.drive.list('changes')).length;
  await sync.sync(); assert.equal((await server.drive.list('changes')).length, count + 1);
});

test('missing cloud baseline size respects network failures when checking deletion', async () => {
  const data = fixture(), server = remote(), sync = client(data, server.drive);
  await data.storage.write('paper.pdf', 'original'); await sync.sync();
  const statePath = '.easy-github/cloud/test.json'; const state = (await data.storage.json<any>(statePath))!;
  delete state.baseSizes['paper.pdf']; await data.storage.atomicJson(statePath, state);
  await data.storage.remove('paper.pdf'); sync.invalidate('paper.pdf');
  sync.skipLocalBySize = () => false; server.drive.stat = async () => { throw new Error('network unavailable'); };
  const before = new Map(server.files); await assert.rejects(sync.sync(), /network unavailable/);
  assert.deepEqual(server.files, before);
});

test('missing cloud baseline size rejects an invalid remote size', async () => {
  const data = fixture(), server = remote(), sync = client(data, server.drive);
  await data.storage.write('paper.pdf', 'original'); await sync.sync();
  const statePath = '.easy-github/cloud/test.json'; const state = (await data.storage.json<any>(statePath))!;
  delete state.baseSizes['paper.pdf']; await data.storage.atomicJson(statePath, state);
  await data.storage.remove('paper.pdf'); sync.invalidate('paper.pdf');
  sync.skipLocalBySize = () => false; server.drive.stat = async () => ({ size: -1 });
  const before = new Map(server.files); await assert.rejects(sync.sync(), /无法确认云端文件大小/);
  assert.deepEqual(server.files, before);
});

test('missing cloud baseline size checks metadata without downloading ignored content', async () => {
  const data = fixture(), server = remote(), sync = client(data, server.drive);
  await data.storage.write('paper.pdf', 'original'); await sync.sync();
  const statePath = '.easy-github/cloud/test.json'; const state = (await data.storage.json<any>(statePath))!;
  delete state.baseSizes['paper.pdf']; await data.storage.atomicJson(statePath, state);
  await data.storage.remove('paper.pdf'); sync.invalidate('paper.pdf');
  sync.skipLocalBySize = (_name, size) => size > 200 * 1048576;
  server.drive.stat = async () => ({ size: 200 * 1048576 + 1 });
  const download = server.drive.download;
  server.drive.download = async name => { assert.ok(!name.startsWith('objects/')); return download(name); };
  assert.equal(await sync.needsSync(), false); await sync.sync();
});

test('missing cloud baseline size permits a zero-byte eligible file to be deleted', async () => {
  const data = fixture(), server = remote(), sync = client(data, server.drive);
  await data.storage.write('paper.pdf', ''); await sync.sync();
  const statePath = '.easy-github/cloud/test.json'; const state = (await data.storage.json<any>(statePath))!;
  delete state.baseSizes['paper.pdf']; await data.storage.atomicJson(statePath, state);
  await data.storage.remove('paper.pdf'); sync.invalidate('paper.pdf');
  sync.skipLocalBySize = (_name, size) => size > 200 * 1048576;
  const count = (await server.drive.list('changes')).length;
  await sync.sync(); assert.equal((await server.drive.list('changes')).length, count + 1);
});

test('missing cloud baseline size cannot publish deletion when the remote object is absent', async () => {
  const data = fixture(), server = remote(), sync = client(data, server.drive);
  await data.storage.write('paper.pdf', 'original'); await sync.sync();
  const statePath = '.easy-github/cloud/test.json'; const state = (await data.storage.json<any>(statePath))!;
  delete state.baseSizes['paper.pdf']; await data.storage.atomicJson(statePath, state);
  await data.storage.remove('paper.pdf'); sync.invalidate('paper.pdf');
  sync.skipLocalBySize = () => false; server.drive.stat = async () => null;
  const before = new Map(server.files); await assert.rejects(sync.sync(), /无法确认云端文件大小/);
  assert.deepEqual(server.files, before);
});

test('cloud precheck and synchronization accept filenames matching object properties', async () => {
  const server = remote(), source = fixture(), target = fixture();
  const publisher = client(source, server.drive), receiver = client(target, server.drive);
  await publisher.sync();
  await publisher.importGitBases({ 'waiting.pdf': { local: 'a'.repeat(64), git: 'b'.repeat(40) } });
  await publisher.importGitOrigins({ 'previous.pdf': 'c'.repeat(40) });
  const filenames = ['constructor', 'toString', '__proto__'];
  for (const path of filenames) await source.storage.write(path, `body of ${path}`);
  assert.equal(await publisher.needsSync(), true);
  await publisher.sync();
  await receiver.sync();
  for (const path of filenames) assert.equal(await target.storage.text(path), `body of ${path}`);
  assert.deepEqual((await publisher.prepareGitHandoff(filenames)).map(entry => entry.path), filenames);
  assert.equal(await publisher.needsSync(), false);
});

test('incoming records without size use object metadata before applying storage rules', async () => {
  const server = remote(), source = fixture(), target = fixture();
  await source.storage.write('old-video.mp4', 'legacy video');
  await source.storage.write('.archive/reference.pdf', 'hidden file');
  await source.storage.write('readme.pdf', 'eligible');
  const paths = ['old-video.mp4', '.archive/reference.pdf', 'readme.pdf'];
  const publisher = new CloudSync(source.storage, server.drive, '.easy-github/cloud/test.json',
    async () => paths, new Transfers(source.storage, () => {}), 'test cloud');
  await publisher.sync();
  const [name] = await server.drive.list('changes');
  const publication = JSON.parse(new TextDecoder().decode(server.files.get(name)));
  for (const change of publication.changes) delete change.size;
  server.files.set(name, new TextEncoder().encode(JSON.stringify(publication)));
  const heldObjects = new Set(publication.changes.filter((change: { path: string }) => change.path !== 'readme.pdf')
    .map((change: { after: string }) => `objects/${change.after}`));
  const sync = client(target, server.drive);
  sync.skipLocalBySize = (path, size) => path.startsWith('.archive/') || size > 10;
  const download = server.drive.download;
  server.drive.download = async key => {
    assert.ok(!heldObjects.has(key), 'excluded content must not be downloaded');
    return download(key);
  };
  await sync.sync();
  assert.equal(await target.storage.text('readme.pdf'), 'eligible');
  assert.equal(await target.storage.adapter.exists('old-video.mp4'), false);
  assert.equal(await target.storage.adapter.exists('.archive/reference.pdf'), false);
  assert.equal(await sync.needsSync(), false);
  server.drive.download = download;
  sync.skipLocalBySize = path => path.startsWith('.archive/');
  assert.equal(await sync.needsSync(), true);
  await sync.sync();
  assert.equal(await target.storage.text('old-video.mp4'), 'legacy video');
  assert.equal(await target.storage.adapter.exists('.archive/reference.pdf'), false);
});

test('held cloud updates do not open local content and replay after the rule changes', async () => {
  const server = remote(), one = fixture(), two = fixture();
  const a = client(one, server.drive), b = client(two, server.drive);
  await one.storage.write('video.mp4', 'original'); await a.sync(); await b.sync();
  await one.storage.write('video.mp4', 'larger version'); await one.storage.write('note.md', 'visible'); await a.sync();
  b.skipLocalBySize = (path, size) => path === 'video.mp4' && size > 8;
  const read = two.storage.adapter.readBinary;
  two.storage.adapter.readBinary = path => { assert.notEqual(path, 'video.mp4'); return read(path); };
  await b.sync();
  assert.equal(await two.storage.text('note.md'), 'visible');
  assert.equal(await b.needsSync(), false);
  two.storage.adapter.readBinary = read;
  b.skipLocalBySize = undefined;
  assert.equal(await b.needsSync(), true);
  await b.sync();
  assert.equal(await two.storage.text('video.mp4'), 'larger version');
});

test('ignored incoming Git-owned files do not block independent cloud updates', async () => {
  const server = remote(), one = fixture(), two = fixture();
  const a = client(one, server.drive);
  const b = new CloudSync(two.storage, server.drive, '.easy-github/cloud/test.json', async () => [], new Transfers(two.storage, () => {}), 'cloud');
  await one.storage.write('tracked.pdf', 'remote version');
  await one.storage.write('note.md', 'independent'); await a.sync();
  await two.storage.write('tracked.pdf', 'local Git version');
  b.blockedPaths = new Set(['tracked.pdf']);
  b.skipLocalBySize = path => path === 'tracked.pdf';
  await b.sync();
  assert.equal(await two.storage.text('note.md'), 'independent');
  assert.equal(await two.storage.text('tracked.pdf'), 'local Git version');
  assert.equal(await b.needsSync(), false);
  b.skipLocalBySize = undefined;
  await assert.rejects(b.sync(), /已由 Git/);
  assert.equal(await two.storage.text('tracked.pdf'), 'local Git version');
});

test('cloud file transfers honor 1, 2 and 3 slots in both directions', async () => {
  for (const limit of [1, 2, 3]) {
    const server = remote(), one = fixture(), two = fixture();
    let running = 0, peak = 0;
    const measure = async <T>(operation: () => Promise<T>) => {
      running++; peak = Math.max(peak, running);
      try { await new Promise(resolve => setTimeout(resolve, 20)); return await operation(); }
      finally { running--; }
    };
    const { upload, download } = server.drive;
    server.drive.upload = (name, bytes, progress) => name.startsWith('objects/')
      ? measure(() => upload(name, bytes, progress)) : upload(name, bytes, progress);
    server.drive.download = name => name.startsWith('objects/') ? measure(() => download(name)) : download(name);
    const make = (data: ReturnType<typeof fixture>) => new CloudSync(data.storage, server.drive, '.easy-github/test.json',
      async () => [...data.files.keys()].filter(path => !path.startsWith('.')),
      new Transfers(data.storage, () => {}, () => [], () => limit), 'cloud');
    for (let n = 0; n < 6; n++) await one.storage.write(n + '.md', String(n % 5));
    await make(one).sync(); assert.equal(peak, limit);
    peak = 0;
    await make(two).sync(); assert.equal(peak, limit);
    for (let n = 0; n < 6; n++) assert.equal(await two.storage.text(n + '.md'), String(n % 5));
  }
});

test('a failed parallel batch drains its siblings before releasing the sync lock', async () => {
  const data = fixture(), transfers = new Transfers(data.storage, () => {});
  const finished: number[] = [];
  transfers.pause();
  const job = transfers.parallel([1, 2, 3, 4], async n => {
    if (n === 1) throw new Error('offline');
    await new Promise(resolve => setTimeout(resolve, 10)); finished.push(n);
  });
  await new Promise(resolve => setTimeout(resolve, 15)); assert.deepEqual(finished, []);
  transfers.resume();
  await assert.rejects(job, /offline/); assert.deepEqual(finished.sort(), [2, 3]);
});
