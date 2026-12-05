import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { inspectParentRepository, parentRepositories, parentGitStorageBytes } from '../src/parent-repository';
import { DesktopSharedIndex } from '../src/parent-desktop-index';
import { hash } from '../src/storage';

test('parent storage tolerates Git files and directories removed during a measurement', async () => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ens-parent-storage-'));
  try {
    const gitDir = path.join(root, '.git');
    const objects = path.join(gitDir, 'objects');
    const temporaryDir = path.join(objects, 'temporary');
    const disappearingFile = path.join(objects, 'old-pack');
    const submodule = path.join(gitDir, 'modules', 'lfs');
    for (const directory of [temporaryDir, path.join(gitDir, 'lfs'), path.join(submodule, 'objects'), path.join(submodule, 'lfs')]) {
      await fs.promises.mkdir(directory, { recursive: true });
    }
    for (const [name, size] of [[path.join(gitDir, 'HEAD'), 5], [path.join(objects, 'keep'), 7],
      [disappearingFile, 99], [path.join(gitDir, 'lfs', 'ignored'), 100], [path.join(submodule, 'HEAD'), 3],
      [path.join(submodule, 'objects', 'keep'), 11], [path.join(submodule, 'lfs', 'ignored'), 100], [path.join(root, 'note.pdf'), 100]] as const) {
      await fs.promises.writeFile(name, Buffer.alloc(size));
    }
    const methods = {
      async opendir(name: string) {
        if (name === temporaryDir) await fs.promises.rmdir(name);
        return fs.promises.opendir(name);
      },
      async lstat(name: string) {
        if (name === disappearingFile) await fs.promises.unlink(name);
        return fs.promises.lstat(name);
      },
    };
    let checkpoints = 0;
    assert.equal(await parentGitStorageBytes(gitDir, methods, path, () => { checkpoints++; }), 26);
    assert.ok(checkpoints > 1);
    await assert.rejects(parentGitStorageBytes(path.join(root, 'missing'), methods, path, () => {}), { code: 'ENOENT' });
    await assert.rejects(parentGitStorageBytes(gitDir, { ...methods, async lstat() {
      throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    } }, path, () => {}), { code: 'EACCES' });
  } finally { await fs.promises.rm(root, { recursive: true, force: true }); }
});

test('parent index replacement aborts if Git HEAD changes while its lock is held', async () => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'easy-parent-head-race-'));
  try {
    const gitDir = path.join(root, '.git'); await fs.promises.mkdir(gitDir);
    const indexPath = path.join(gitDir, 'index');
    const original = new Uint8Array([1, 2, 3]); await fs.promises.writeFile(indexPath, original);
    const expected = 'a'.repeat(40); let checks = 0;
    const index = new DesktopSharedIndex(root, fs, path, async () => ++checks === 1 ? expected : 'b'.repeat(40));
    assert.equal(await index.replace(expected, await hash(original), new Uint8Array([4, 5, 6])), false);
    assert.deepEqual(new Uint8Array(await fs.promises.readFile(indexPath)), original);
    await assert.rejects(fs.promises.stat(`${indexPath}.lock`), { code: 'ENOENT' });
  } finally { await fs.promises.rm(root, { recursive: true, force: true }); }
});

test('finds one- and two-level parent repositories without modifying them', async () => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'easy-parent-'));
  try {
    const vault = path.join(root, 'project', 'notes');
    await fs.promises.mkdir(vault, { recursive: true });
    await fs.promises.mkdir(path.join(root, '.git'));
    await fs.promises.writeFile(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    await fs.promises.mkdir(path.join(root, 'shared'));
    await fs.promises.writeFile(path.join(root, 'shared', 'HEAD'), 'ref: refs/heads/worktree\n');
    await fs.promises.writeFile(path.join(root, 'project', '.git'), 'gitdir: ../shared\n');
    const found = await parentRepositories(vault, fs, path);
    assert.deepEqual(found, [
      { root: path.join(root, 'project'), gitDirectory: path.join(root, 'shared'), vaultPath: 'notes', levels: 1, kind: 'gitfile' },
    ]);
    assert.equal(await fs.promises.readFile(path.join(root, '.git', 'HEAD'), 'utf8'), 'ref: refs/heads/main\n');
  } finally { await fs.promises.rm(root, { recursive: true, force: true }); }
});

test('parent inspection reports branch, sanitized remote and in-progress Git operations without changing the repository', async () => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'easy-parent-inspect-'));
  const run = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  try {
    run('init', '-b', 'main'); run('config', 'user.name', 'Test'); run('config', 'user.email', 'test@example.invalid');
    await fs.promises.mkdir(path.join(root, 'notes'));
    await fs.promises.writeFile(path.join(root, 'notes', 'note.md'), 'initial');
    run('add', '.'); run('commit', '-m', 'initial');
    run('remote', 'add', 'origin', 'https://user:secret@github.com/example/notes.git');
    run('config', 'branch.main.remote', 'origin'); run('config', 'branch.main.merge', 'refs/heads/docs');
    await fs.promises.writeFile(path.join(root, '.git', 'MERGE_HEAD'), run('rev-parse', 'HEAD') + '\n');
    const [repository] = await parentRepositories(path.join(root, 'notes'), fs, path);
    const before = await fs.promises.readFile(path.join(root, '.git', 'index'));
    const info = await inspectParentRepository(repository, fs, path);
    assert.equal(info.branch, 'main'); assert.equal(info.remote, 'origin'); assert.equal(info.remoteBranch, 'docs');
    assert.equal(info.provider, 'GitHub'); assert.equal(info.repository, 'example/notes');
    assert.deepEqual(info.pending, ['合并']);
    assert.doesNotMatch(JSON.stringify(info), /secret/);
    assert.deepEqual(await fs.promises.readFile(path.join(root, '.git', 'index')), before);
  } finally { await fs.promises.rm(root, { recursive: true, force: true }); }
});

test('parent inspection handles a detached branch and missing remote', async () => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'easy-parent-detached-'));
  const run = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
  try {
    run('init', '-b', 'main'); run('config', 'user.name', 'Test'); run('config', 'user.email', 'test@example.invalid');
    await fs.promises.mkdir(path.join(root, 'notes')); await fs.promises.writeFile(path.join(root, 'notes', 'note.md'), 'initial');
    run('add', '.'); run('commit', '-m', 'initial'); run('checkout', '--detach');
    const [repository] = await parentRepositories(path.join(root, 'notes'), fs, path);
    const info = await inspectParentRepository(repository, fs, path);
    assert.equal(info.branch, null); assert.equal(info.remote, null); assert.equal(info.provider, null); assert.deepEqual(info.pending, []);
  } finally { await fs.promises.rm(root, { recursive: true, force: true }); }
});

test('parent inspection uses cached remote refs and reports outside changes without modifying the repository', async () => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'easy-parent-cached-'));
  const run = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
  try {
    run('init', '-b', 'main'); run('config', 'user.name', 'Test'); run('config', 'user.email', 'test@example.invalid');
    await fs.promises.mkdir(path.join(root, 'notes')); await fs.promises.writeFile(path.join(root, 'notes', 'note.md'), 'initial');
    await fs.promises.writeFile(path.join(root, 'outside.txt'), 'old'); run('add', '.'); run('commit', '-m', 'base');
    const before = run('rev-parse', 'HEAD');
    await fs.promises.writeFile(path.join(root, 'outside.txt'), 'new'); run('add', '.');
    const link = execFileSync('git', ['-C', root, 'hash-object', '-w', '--stdin'], { input: '../../outside.txt', encoding: 'utf8' }).trim();
    run('update-index', '--add', '--cacheinfo', `120000,${link},notes/link`); run('commit', '-m', 'remote');
    const remote = run('rev-parse', 'HEAD'); run('update-ref', 'refs/remotes/origin/main', remote);
    run('reset', '--hard', before); run('remote', 'add', 'origin', 'https://github.com/example/notes.git');
    run('config', 'branch.main.remote', 'origin'); run('config', 'branch.main.merge', 'refs/heads/main');
    const [repository] = await parentRepositories(path.join(root, 'notes'), fs, path);
    const info = await inspectParentRepository(repository, fs, path);
    assert.equal(info.remoteUpdate?.relation, 'behind'); assert.deepEqual(info.remoteUpdate?.remoteOutside, ['outside.txt']);
    assert.deepEqual(info.cachedSpecial, [{ path: 'notes/link', kind: 'symlink' }]);
    assert.equal(run('rev-parse', 'HEAD'), before); assert.equal(await fs.promises.readFile(path.join(root, 'outside.txt'), 'utf8'), 'old');
    await fs.promises.writeFile(path.join(root, '.git', 'refs', 'remotes', 'origin', 'main'), `${'a'.repeat(40)}\n`);
    await assert.rejects(inspectParentRepository(repository, fs, path));
  } finally { await fs.promises.rm(root, { recursive: true, force: true }); }
});

test('an unsupported remote does not hide the branch or pending operations', async () => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'easy-parent-remote-'));
  const run = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
  try {
    run('init', '-b', 'main'); run('config', 'user.name', 'Test'); run('config', 'user.email', 'test@example.invalid');
    await fs.promises.mkdir(path.join(root, 'notes')); await fs.promises.writeFile(path.join(root, 'notes', 'note.md'), 'initial');
    run('add', '.'); run('commit', '-m', 'initial'); run('remote', 'add', 'origin', 'ssh://git@internal.example/team/notes.git');
    await fs.promises.writeFile(path.join(root, '.git', 'MERGE_HEAD'), run('rev-parse', 'HEAD') + '\n');
    const [repository] = await parentRepositories(path.join(root, 'notes'), fs, path);
    const info = await inspectParentRepository(repository, fs, path);
    assert.equal(info.branch, 'main'); assert.equal(info.remote, 'origin'); assert.equal(info.provider, null);
    assert.deepEqual(info.pending, ['合并']);
  } finally { await fs.promises.rm(root, { recursive: true, force: true }); }
});

test('parent inspection reports unmerged index and a native Git lock without changing them', async () => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'easy-parent-conflict-'));
  const run = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
  try {
    run('init', '-b', 'main'); run('config', 'user.name', 'Test'); run('config', 'user.email', 'test@example.invalid');
    await fs.promises.mkdir(path.join(root, 'notes')); await fs.promises.writeFile(path.join(root, 'notes', 'note.md'), 'original');
    run('add', '.'); run('commit', '-m', 'initial');
    const oid = run('rev-parse', 'HEAD:notes/note.md');
    const conflict = `0 ${'0'.repeat(40)}\tnotes/note.md\n100644 ${oid} 1\tnotes/note.md\n100644 ${oid} 2\tnotes/note.md\n`;
    execFileSync('git', ['-C', root, 'update-index', '--index-info'], { input: conflict });
    const indexPath = path.join(root, '.git', 'index'); const before = await fs.promises.readFile(indexPath);
    await fs.promises.writeFile(`${indexPath}.lock`, 'other operation');
    const [repository] = await parentRepositories(path.join(root, 'notes'), fs, path);
    const info = await inspectParentRepository(repository, fs, path);
    assert.match(info.indexIssue!, /未解决的冲突/); assert.equal(info.indexLocked, true);
    assert.deepEqual(await fs.promises.readFile(indexPath), before);
    assert.equal(await fs.promises.readFile(`${indexPath}.lock`, 'utf8'), 'other operation');
  } finally { await fs.promises.rm(root, { recursive: true, force: true }); }
});

test('does not treat arbitrary or broken .git files as repositories', async () => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'easy-parent-invalid-'));
  try {
    const vault = path.join(root, 'project', 'notes');
    await fs.promises.mkdir(vault, { recursive: true });
    const marker = path.join(root, 'project', '.git');
    for (const value of ['not a git directory', 'gitdir: ../missing\n', 'gitdir: \n', 'gitdir: ../missing\nextra']) {
      await fs.promises.writeFile(marker, value);
      assert.deepEqual(await parentRepositories(vault, fs, path), []);
    }
  } finally { await fs.promises.rm(root, { recursive: true, force: true }); }
});

test('recognizes a real Git worktree containing a nested vault', async () => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'easy-parent-worktree-'));
  try {
    const repository = path.join(root, 'repository'); const worktree = path.join(root, 'worktree');
    await fs.promises.mkdir(repository);
    execFileSync('git', ['init', '-q', repository]);
    await fs.promises.writeFile(path.join(repository, 'tracked.txt'), 'initial');
    execFileSync('git', ['-C', repository, 'add', 'tracked.txt']);
    execFileSync('git', ['-C', repository, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'initial']);
    execFileSync('git', ['-C', repository, 'worktree', 'add', '--detach', worktree], { stdio: 'ignore' });
    const vault = path.join(worktree, 'notes'); await fs.promises.mkdir(vault);
    const [found] = await parentRepositories(vault, fs, path);
    assert.equal(found.root, worktree); assert.equal(found.vaultPath, 'notes'); assert.equal(found.kind, 'gitfile');
    const gitDirectory = await fs.promises.realpath(execFileSync('git', ['-C', worktree, 'rev-parse', '--absolute-git-dir'], { encoding: 'utf8' }).trim());
    assert.equal(found.gitDirectory, gitDirectory);
    const head = async () => execFileSync('git', ['-C', worktree, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const shared = new DesktopSharedIndex(worktree, fs, path, head, found.gitDirectory);
    const index = await shared.read(); assert.ok(index);
    await fs.promises.writeFile(path.join(gitDirectory, 'index.lock'), 'other operation');
    await assert.rejects(shared.replace(await head(), await hash(index!), index!), /其他操作/);
    await fs.promises.unlink(path.join(gitDirectory, 'index.lock'));
    assert.equal(await shared.replace(await head(), await hash(index!), index!), true);
    assert.equal(execFileSync('git', ['-C', worktree, 'status', '--porcelain'], { encoding: 'utf8' }).trim(), '');
  } finally { await fs.promises.rm(root, { recursive: true, force: true }); }
});

test('ignores incomplete Git directories and finds distant ancestors', async () => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'easy-parent-'));
  try {
    const vault = path.join(root, 'a', 'b', 'notes');
    await fs.promises.mkdir(path.join(root, '.git'), { recursive: true });
    await fs.promises.writeFile(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    await fs.promises.mkdir(path.join(root, 'a', 'b', '.git'), { recursive: true });
    await fs.promises.mkdir(vault);
    assert.equal((await parentRepositories(vault, fs, path))[0]?.levels, 3);
  } finally { await fs.promises.rm(root, { recursive: true, force: true }); }
});
