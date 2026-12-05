import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import git from 'isomorphic-git';
import { ParentIndex, indexFromTree, parentOutsideChanges, inspectParentUpdate, parentSpecialVaultPaths } from '../src/parent-index';
import { Storage, hash, type StorageAdapter } from '../src/storage';
import { ParentPublication } from '../src/parent-publication';
import { DesktopSharedIndex } from '../src/parent-desktop-index';

test('parent index publication rejects overlapping recovery and publication on the same vault', async () => {
  const data = new Map<string, Uint8Array>();
  const adapter = {
    exists: async (key: string) => data.has(key),
    stat: async (key: string) => data.has(key) ? { type: 'file', size: data.get(key)!.length, mtime: 1, ctime: 1 } : null,
    list: async () => ({ files: [], folders: [] }),
    mkdir: async () => {}, remove: async (key: string) => { data.delete(key); }, rmdir: async () => {},
    readBinary: async (key: string) => new Uint8Array(data.get(key)!).buffer,
    writeBinary: async (key: string, value: ArrayBuffer) => { data.set(key, new Uint8Array(value)); },
    rename: async (from: string, to: string) => { data.set(to, data.get(from)!); data.delete(from); },
  } satisfies StorageAdapter;
  // Treat parent directories as already present for this in-memory adapter.
  adapter.exists = async key => !key.includes('.') || data.has(key) || key === '.easy-github';
  const storage = new Storage(adapter); const head = 'a'.repeat(40); let entered!: () => void; let release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  let current: Uint8Array | null = null;
  const shared = { head: async () => { entered(); await gate; return head; }, read: async () => current,
    replace: async (_head: string, _before: string | null, bytes: Uint8Array) => { current = bytes; return true; } };
  const first = new ParentPublication(storage, shared); const second = new ParentPublication(storage, shared);
  const pending = first.start(head, null, new Uint8Array([1])); await started;
  await assert.rejects(second.recover(), /正在进行/);
  await assert.rejects(second.start(head, null, new Uint8Array([2])), /正在进行/);
  release(); await pending;
  assert.deepEqual(current, new Uint8Array([1]));
  assert.equal(await second.recover(), false);
});

test('parent repository version comparison identifies changes outside the nested vault', async () => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'easy-parent-scope-'));
  const run = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  try {
    run('init', '-b', 'main'); run('config', 'user.name', 'Tester'); run('config', 'user.email', 'test@example.com');
    await fs.promises.mkdir(path.join(root, 'project', 'notes'), { recursive: true });
    await fs.promises.writeFile(path.join(root, 'project', 'notes', 'note.md'), 'old');
    await fs.promises.writeFile(path.join(root, 'outside.txt'), 'old');
    run('add', '.'); run('commit', '-m', 'base'); const before = run('rev-parse', 'HEAD');
    await fs.promises.writeFile(path.join(root, 'project', 'notes', 'note.md'), 'new');
    run('add', '.'); run('commit', '-m', 'notes'); const notes = run('rev-parse', 'HEAD');
    const options = { fs, dir: root, gitdir: path.join(root, '.git') };
    assert.deepEqual(await parentOutsideChanges(options, before, notes, 'project/notes'), []);
    await fs.promises.rm(path.join(root, 'outside.txt'));
    await fs.promises.mkdir(path.join(root, 'project', 'notes-other'));
    await fs.promises.writeFile(path.join(root, 'project', 'notes-other', 'other.md'), 'outside');
    run('add', '-A'); run('commit', '-m', 'outside'); const after = run('rev-parse', 'HEAD');
    assert.deepEqual(await parentOutsideChanges(options, notes, after, 'project/notes'), ['outside.txt', 'project/notes-other/other.md']);
    await assert.rejects(parentOutsideChanges(options, before, after, '../project/notes'), /路径/);
    assert.equal(run('rev-parse', 'HEAD'), after);
  } finally { await fs.promises.rm(root, { recursive: true, force: true }); }
});

test('parent update inspection distinguishes history direction and remote changes outside the vault', async () => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'easy-parent-plan-'));
  const run = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  try {
    run('init', '-b', 'main'); run('config', 'user.name', 'Tester'); run('config', 'user.email', 'test@example.com');
    await fs.promises.mkdir(path.join(root, 'notes')); await fs.promises.writeFile(path.join(root, 'notes', 'a.md'), 'base');
    await fs.promises.writeFile(path.join(root, 'outside.txt'), 'base'); run('add', '.'); run('commit', '-m', 'base');
    const base = run('rev-parse', 'HEAD');
    await fs.promises.writeFile(path.join(root, 'outside.txt'), 'local'); run('add', '.'); run('commit', '-m', 'local outside');
    const local = run('rev-parse', 'HEAD');
    run('checkout', '-b', 'remote', base);
    await fs.promises.writeFile(path.join(root, 'notes', 'a.md'), 'remote'); run('add', '.'); run('commit', '-m', 'remote notes');
    const remoteNotes = run('rev-parse', 'HEAD');
    await fs.promises.writeFile(path.join(root, 'outside.txt'), 'remote'); run('add', '.'); run('commit', '-m', 'remote outside');
    const remoteOutside = run('rev-parse', 'HEAD'); const options = { fs, dir: root, gitdir: path.join(root, '.git') };
    assert.deepEqual(await inspectParentUpdate(options, base, base, 'notes'), { relation: 'same', base, remoteOutside: [] });
    assert.deepEqual(await inspectParentUpdate(options, base, remoteNotes, 'notes'), { relation: 'behind', base, remoteOutside: [] });
    assert.deepEqual(await inspectParentUpdate(options, local, base, 'notes'), { relation: 'ahead', base, remoteOutside: [] });
    assert.deepEqual(await inspectParentUpdate(options, local, remoteNotes, 'notes'), { relation: 'diverged', base, remoteOutside: [] });
    assert.deepEqual(await inspectParentUpdate(options, local, remoteOutside, 'notes'), { relation: 'diverged', base, remoteOutside: ['outside.txt'] });
    const emptyTree = execFileSync('git', ['mktree'], { cwd: root, input: '', encoding: 'utf8' }).trim();
    const unrelated = run('commit-tree', emptyTree, '-m', 'unrelated');
    assert.deepEqual(await inspectParentUpdate(options, local, unrelated, 'notes'), { relation: 'unrelated', base: null, remoteOutside: null });
    const localTree = run('rev-parse', `${local}^{tree}`);
    const crossA = run('commit-tree', localTree, '-p', local, '-p', remoteNotes, '-m', 'cross a');
    const crossB = run('commit-tree', localTree, '-p', remoteNotes, '-p', local, '-m', 'cross b');
    assert.deepEqual(await inspectParentUpdate(options, crossA, crossB, 'notes'), { relation: 'ambiguous', base: null, remoteOutside: null });
    await assert.rejects(inspectParentUpdate(options, local, 'a'.repeat(40), 'notes'));
    assert.equal(run('rev-parse', 'HEAD'), remoteOutside);
  } finally { await fs.promises.rm(root, { recursive: true, force: true }); }
});

test('parent repository inspection flags symlinks and submodules inside the vault', async () => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'easy-parent-special-'));
  const run = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
  try {
    run('init', '-b', 'main'); run('config', 'user.name', 'Tester'); run('config', 'user.email', 'test@example.com');
    await fs.promises.mkdir(path.join(root, 'notes')); await fs.promises.writeFile(path.join(root, 'notes', 'note.md'), 'base');
    run('add', '.'); run('commit', '-m', 'base'); const base = run('rev-parse', 'HEAD');
    const link = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: root, input: '../../outside', encoding: 'utf8' }).trim();
    run('update-index', '--add', '--cacheinfo', `120000,${link},notes/link`);
    run('update-index', '--add', '--cacheinfo', `160000,${base},notes/module`);
    run('update-index', '--add', '--cacheinfo', `120000,${link},outside-link`);
    run('commit', '-m', 'special'); const target = run('rev-parse', 'HEAD');
    const options = { fs, dir: root, gitdir: path.join(root, '.git') };
    assert.deepEqual(await parentSpecialVaultPaths(options, target, 'notes'), [
      { path: 'notes/link', kind: 'symlink' }, { path: 'notes/module', kind: 'submodule' },
    ]);
    assert.deepEqual(await parentSpecialVaultPaths(options, base, 'notes'), []);
    assert.equal(run('rev-parse', 'HEAD'), target);
  } finally { await fs.promises.rm(root, { recursive: true, force: true }); }
});

test('a nested vault commit preserves other repository files and independently staged changes', async () => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'easy-parent-index-'));
  const run = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  try {
    run('init', '-b', 'main'); run('config', 'user.name', 'Tester'); run('config', 'user.email', 'test@example.com');
    await fs.promises.mkdir(path.join(root, 'project', 'notes'), { recursive: true });
    await fs.promises.writeFile(path.join(root, 'project', 'notes', 'note.md'), 'old note');
    await fs.promises.writeFile(path.join(root, 'project', 'notes', 'staged.md'), 'old staged note');
    await fs.promises.writeFile(path.join(root, 'project', 'notes', 'deleted.md'), 'old deleted note');
    await fs.promises.writeFile(path.join(root, 'outside.txt'), 'original');
    run('add', '.'); run('commit', '-m', 'initial');
    await fs.promises.writeFile(path.join(root, 'outside.txt'), 'outside staged'); run('add', 'outside.txt');
    await fs.promises.writeFile(path.join(root, 'project', 'notes', 'staged.md'), 'user staged'); run('add', 'project/notes/staged.md');
    await fs.promises.appendFile(path.join(root, 'project', 'notes', 'staged.md'), '\nunstaged line');
    run('rm', '--cached', 'project/notes/deleted.md');
    const before = run('rev-parse', 'HEAD');
    const sharedIndex = new Uint8Array(await fs.promises.readFile(path.join(root, '.git', 'index')));
    const resolve = (value: string) => path.join(root, value);
    const adapter: StorageAdapter = {
      exists: async value => { try { await fs.promises.access(resolve(value)); return true; } catch { return false; } },
      stat: async value => { try { const stat = await fs.promises.stat(resolve(value)); return { type: stat.isDirectory() ? 'folder' : 'file', size: stat.size, mtime: stat.mtimeMs, ctime: stat.ctimeMs }; } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; } },
      list: async value => { const entries = await fs.promises.readdir(resolve(value), { withFileTypes: true }); return {
        files: entries.filter(entry => entry.isFile()).map(entry => value ? `${value}/${entry.name}` : entry.name),
        folders: entries.filter(entry => entry.isDirectory()).map(entry => value ? `${value}/${entry.name}` : entry.name) }; },
      readBinary: async value => new Uint8Array(await fs.promises.readFile(resolve(value))).buffer,
      writeBinary: async (value, bytes) => { await fs.promises.writeFile(resolve(value), new Uint8Array(bytes)); },
      mkdir: async value => { await fs.promises.mkdir(resolve(value)); }, remove: async value => { await fs.promises.unlink(resolve(value)); },
      rmdir: async value => { await fs.promises.rmdir(resolve(value)); }, rename: async (from, to) => { await fs.promises.rename(resolve(from), resolve(to)); },
    };
    const storage = new Storage(adapter);
    const index = new ParentIndex(storage.fs(), '/', '/.git', '/project/notes/private-index', 'project/notes');
    await index.initialize(); await index.stage('note.md', new TextEncoder().encode('new note'));
    assert.equal(await index.stage('staged.md', new TextEncoder().encode('user staged\nunstaged line')), 'skipped-staged');
    await index.stage('deleted.md', new TextEncoder().encode('plugin update'));
    await git.commit({ ...index.options, author: { name: 'Tester', email: 'test@example.com' }, message: 'notes update' });
    assert.equal(run('show', 'HEAD:project/notes/note.md'), 'new note');
    assert.equal(run('show', 'HEAD:outside.txt'), 'original');
    assert.equal(run('show', ':outside.txt'), 'outside staged');
    assert.equal(await fs.promises.readFile(path.join(root, 'outside.txt'), 'utf8'), 'outside staged');
    const after = run('rev-parse', 'HEAD');
    const prepared = await index.preparePublication(before, after, sharedIndex, '/project/notes/export-index');
    const exportFile = path.join(root, 'project', 'notes', 'export-index');
    assert.deepEqual(prepared, new Uint8Array(await fs.promises.readFile(exportFile)));
    const show = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', env: { ...process.env, GIT_INDEX_FILE: exportFile } }).trim();
    assert.equal(show('show', ':project/notes/note.md'), 'new note');
    assert.equal(show('show', ':outside.txt'), 'outside staged');
    assert.equal(show('show', ':project/notes/staged.md'), 'user staged');
    assert.throws(() => show('show', ':project/notes/deleted.md'));
    const conflictFile = path.join(root, 'project', 'notes', 'conflict-index');
    await fs.promises.writeFile(conflictFile, sharedIndex);
    const oid = run('rev-parse', 'HEAD:project/notes/note.md');
    const conflict = `0 ${'0'.repeat(40)}\tproject/notes/note.md\n100644 ${oid} 1\tproject/notes/note.md\n100644 ${oid} 2\tproject/notes/note.md\n`;
    execFileSync('git', ['update-index', '--index-info'], { cwd: root, input: conflict, env: { ...process.env, GIT_INDEX_FILE: conflictFile } });
    await assert.rejects(index.preparePublication(before, after, new Uint8Array(await fs.promises.readFile(conflictFile)), '/project/notes/conflict-export'), /未解决的冲突/);
    assert.equal(run('show', 'HEAD:project/notes/staged.md'), 'old staged note');
    assert.equal(run('show', ':project/notes/note.md'), 'old note');
    await assert.rejects(index.preparePublication(before, after, sharedIndex, '/.git/index'), /路径/);
    let current = sharedIndex; let interrupt = true;
    const publication = new ParentPublication(storage, {
      head: async () => after,
      read: async () => current,
      replace: async (head, expected, bytes) => {
        assert.equal(head, after); assert.equal(expected, await hash(current));
        current = new Uint8Array(bytes);
        if (interrupt) { interrupt = false; throw new Error('interrupted after replacement'); }
        return true;
      },
    });
    await assert.rejects(publication.start(after, await hash(sharedIndex), prepared), /interrupted/);
    assert.equal(await publication.recover(), true);
    assert.deepEqual(current, prepared);
    assert.equal(await storage.adapter.exists('.easy-github/parent-index-publication.json'), false);
    current = new Uint8Array([9]);
    await assert.rejects(publication.start(after, await hash(sharedIndex), prepared), /暂存区.*变化/);
    assert.deepEqual(current, new Uint8Array([9]));
    const native = new DesktopSharedIndex(root, fs, path, async () => run('rev-parse', 'HEAD'));
    const nativeLock = path.join(root, '.git', 'index.lock');
    await fs.promises.writeFile(nativeLock, 'another Git operation');
    await assert.rejects(native.replace(after, await hash(sharedIndex), prepared), /其他操作/);
    assert.equal(await fs.promises.readFile(nativeLock, 'utf8'), 'another Git operation');
    await fs.promises.unlink(nativeLock);
    assert.equal(await native.replace(after, '0'.repeat(64), prepared), false);
    assert.deepEqual(await native.read(), sharedIndex);
    assert.equal(await native.replace(after, await hash(sharedIndex), prepared), true);
    assert.equal(run('show', ':project/notes/note.md'), 'new note');
    assert.equal(run('show', ':outside.txt'), 'outside staged');
    assert.equal(run('show', ':project/notes/staged.md'), 'user staged');
    await assert.rejects(index.stage('../outside.txt', new Uint8Array()), /路径/);
  } finally { await fs.promises.rm(root, { recursive: true, force: true }); }
});

test('shared index preserves skip-worktree flags on unrelated files', async () => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'easy-parent-flags-'));
  const run = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  try {
    run('init', '-b', 'main'); run('config', 'user.name', 'Tester'); run('config', 'user.email', 'test@example.com');
    await fs.promises.mkdir(path.join(root, 'notes'));
    await fs.promises.writeFile(path.join(root, 'notes', 'note.md'), 'initial');
    await fs.promises.writeFile(path.join(root, 'other.txt'), 'unrelated');
    run('add', '.'); run('commit', '-m', 'initial');
    const before = run('rev-parse', 'HEAD');
    const index = new ParentIndex(fs, root, path.join(root, '.git'), path.join(root, 'private-index'), 'notes');
    await index.initialize(); await index.stage('note.md', new TextEncoder().encode('updated'));
    await git.commit({ ...index.options, author: { name: 'Tester', email: 'test@example.com' }, message: 'update note' });
    const after = run('rev-parse', 'HEAD');
    run('update-index', '--skip-worktree', 'other.txt');
    const shared = new Uint8Array(await fs.promises.readFile(path.join(root, '.git', 'index')));
    const candidate = path.join(root, 'candidate-index');
    await index.preparePublication(before, after, shared, candidate);
    const flags = execFileSync('git', ['ls-files', '-v', 'other.txt'], { cwd: root, encoding: 'utf8', env: { ...process.env, GIT_INDEX_FILE: candidate } }).trim();
    assert.equal(flags, 'S other.txt');
  } finally { await fs.promises.rm(root, { recursive: true, force: true }); }
});

test('shared split indexes are rejected before preparing a replacement', async () => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'easy-parent-split-'));
  const run = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  try {
    run('init', '-b', 'main'); run('config', 'user.name', 'Tester'); run('config', 'user.email', 'test@example.com');
    await fs.promises.mkdir(path.join(root, 'notes'));
    await fs.promises.writeFile(path.join(root, 'notes', 'note.md'), 'initial');
    run('add', '.'); run('commit', '-m', 'initial'); run('update-index', '--split-index');
    const head = run('rev-parse', 'HEAD');
    const shared = new Uint8Array(await fs.promises.readFile(path.join(root, '.git', 'index')));
    const index = new ParentIndex(fs, root, path.join(root, '.git'), path.join(root, 'private-index'), 'notes');
    await assert.rejects(index.preparePublication(head, head, shared, path.join(root, 'candidate-index')), /暂存区.*不支持/);
    assert.deepEqual(new Uint8Array(await fs.promises.readFile(path.join(root, '.git', 'index'))), shared);
  } finally { await fs.promises.rm(root, { recursive: true, force: true }); }
});

test('a corrupted shared index is rejected before producing a replacement', async () => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'easy-parent-corrupt-'));
  const run = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  try {
    run('init', '-b', 'main'); run('config', 'user.name', 'Tester'); run('config', 'user.email', 'test@example.com');
    await fs.promises.mkdir(path.join(root, 'notes'));
    await fs.promises.writeFile(path.join(root, 'notes', 'note.md'), 'initial');
    run('add', '.'); run('commit', '-m', 'initial');
    const head = run('rev-parse', 'HEAD');
    const shared = new Uint8Array(await fs.promises.readFile(path.join(root, '.git', 'index')));
    shared[shared.length - 1] ^= 1;
    const index = new ParentIndex(fs, root, path.join(root, '.git'), path.join(root, 'private-index'), 'notes');
    await assert.rejects(index.preparePublication(head, head, shared, path.join(root, 'candidate-index')), /校验/);
    await assert.rejects(fs.promises.access(path.join(root, 'candidate-index')), { code: 'ENOENT' });
  } finally { await fs.promises.rm(root, { recursive: true, force: true }); }
});

test('Git reads a generated index containing thousands of nested and Unicode paths', async () => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'easy-parent-large-index-'));
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: root, stdio: 'ignore' });
    const entries = new Map<string, { oid: string; mode: number }>();
    for (let index = 0; index < 5000; index++) entries.set(`目录/${String(index).padStart(5, '0')}.md`, { oid: '1'.repeat(40), mode: 0o100644 });
    entries.set('script.sh', { oid: '2'.repeat(40), mode: 0o100755 });
    const file = path.join(root, 'test-index');
    await fs.promises.writeFile(file, await indexFromTree(entries));
    const result = execFileSync('git', ['ls-files', '--stage', '-z'], { cwd: root, env: { ...process.env, GIT_INDEX_FILE: file } });
    const records = result.toString('utf8').split('\0').filter(Boolean);
    assert.equal(records.length, 5001);
    assert.ok(records.includes(`100755 ${'2'.repeat(40)} 0\tscript.sh`));
    assert.ok(records.includes(`100644 ${'1'.repeat(40)} 0\t目录/04999.md`));
  } finally { await fs.promises.rm(root, { recursive: true, force: true }); }
});
