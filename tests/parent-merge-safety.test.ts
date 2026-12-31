import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { synchronizeParent, verifyParentMerge, type ParentGit } from '../src/parent-sync';

async function pair(t: test.TestContext) {
  const temp = await fs.promises.mkdtemp(path.join(tmpdir(), 'ens-parent-merge-'));
  t.after(() => fs.promises.rm(temp, { recursive: true, force: true }));
  const remote = path.join(temp, 'remote.git'), root = path.join(temp, 'work'), peer = path.join(temp, 'peer');
  const run = async (cwd: string, ...args: string[]) => (await promisify(execFile)('git', ['-C', cwd, ...args])).stdout;
  const git: ParentGit = async (args, env) =>
    (await promisify(execFile)('git', ['-C', root, ...args], { env: { ...process.env, ...env } })).stdout;
  const put = async (cwd: string, file: string, contents: string) => {
    const target = path.join(cwd, file);
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    await fs.promises.writeFile(target, contents);
  };
  const commit = async (cwd: string) => {
    await run(cwd, 'add', '.');
    await run(cwd, '-c', 'user.name=Tester', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'test');
  };
  await run(temp, 'init', '--bare', '-b', 'main', remote);
  await run(temp, 'clone', remote, peer);
  await put(peer, 'vault/base.md', 'base');
  await put(peer, 'vault/mixed/base.md', 'base');
  await put(peer, 'outside.md', 'base');
  await commit(peer);
  await run(peer, 'push', 'origin', 'main');
  await run(temp, 'clone', remote, root);
  const publish = async () => { await commit(peer); await run(peer, 'push', 'origin', 'main'); };
  const binding = { branch: 'main', remote: 'origin', remoteBranch: 'main', url: remote, prefix: 'vault' };
  const sync = () => synchronizeParent(git, fs, path, root, binding, false, 'sync',
    { name: 'Tester', email: 'test@example.invalid' }, () => true, () => {});
  return { root, peer, remote, run, put, commit, publish, sync, git };
}

for (const diverged of [false, true]) {
  test('parent sync protects ignored files on ' + (diverged ? 'a diverged merge' : 'a fast-forward'), async t => {
    const { root, peer, remote, run, put, commit, publish, sync } = await pair(t);
    const folder = diverged ? 'outside' : 'vault';
    const file = folder + '/本机 记录.md';
    if (diverged) {
      await put(root, 'vault/independent.md', 'unpublished');
      await commit(root);
    } else {
      await put(root, 'outside.md', 'staged');
      await run(root, 'add', 'outside.md');
      await put(root, 'outside.md', 'working');
    }
    await put(root, '.git/info/exclude', '本机 记录.md\n');
    await put(root, file, 'local only');
    await put(root, 'vault/unrelated/本机 记录.md', 'different folder');
    await put(peer, file, 'incoming');
    await put(peer, 'vault/unrelated/new.md', 'different name');
    await publish();
    const before = await run(root, 'rev-parse', 'HEAD');
    const incoming = await run(remote, 'rev-parse', 'main');
    await assert.rejects(sync(), error => {
      assert.ok(error instanceof Error && error.message.includes('未跟踪') && error.message.includes(file));
      return true;
    });
    assert.equal(await fs.promises.readFile(path.join(root, file), 'utf8'), 'local only');
    assert.equal(await run(root, 'rev-parse', 'HEAD'), before);
    assert.equal(await run(remote, 'rev-parse', 'main'), incoming);
    assert.equal(await run(root, 'for-each-ref', 'refs/easynotessync'), '');
    assert.equal(fs.existsSync(path.join(root, '.git/MERGE_HEAD')), false);
    await fs.promises.rename(path.join(root, file), path.join(root, 'saved-local.md'));
    await sync();
    assert.equal(await fs.promises.readFile(path.join(root, file), 'utf8'), 'incoming');
    assert.equal(await fs.promises.readFile(path.join(root, 'saved-local.md'), 'utf8'), 'local only');
    assert.equal(await fs.promises.readFile(path.join(root, 'vault/unrelated/本机 记录.md'), 'utf8'), 'different folder');
    assert.equal(await fs.promises.readFile(path.join(root, 'vault/unrelated/new.md'), 'utf8'), 'different name');
    if (diverged) {
      assert.equal(await run(root, 'rev-parse', 'HEAD^2'), incoming);
      assert.equal(await run(remote, 'show', 'main:vault/independent.md'), 'unpublished');
    } else {
      assert.equal(await run(root, 'rev-parse', 'HEAD'), incoming);
      assert.equal(await run(root, 'show', ':outside.md'), 'staged');
      assert.equal(await fs.promises.readFile(path.join(root, 'outside.md'), 'utf8'), 'working');
    }
  });
}

test('parent merge preflight checks vault rules and both directions of untracked file/directory collisions', async t => {
  const { root, peer, run, put, publish, git } = await pair(t);
  await put(root, '.git/info/exclude', '/vault/new/\n/local/\n');
  await put(root, 'vault/new/folder', 'local file');
  await put(root, 'local/content.md', 'inside a local directory');
  await put(peer, 'vault/new/folder/note.md', 'incoming child');
  await put(peer, 'local', 'incoming file');
  await publish();
  await run(root, 'fetch', 'origin', 'main');
  const head = (await run(root, 'rev-parse', 'HEAD')).trim();
  const tip = (await run(root, 'rev-parse', 'origin/main')).trim();
  const verify = (eligible = true) => verifyParentMerge(git, fs, path, root, 'vault', head, tip, (name, size, tracked) => {
    assert.equal(name, 'new/folder/note.md');
    assert.equal(size, Buffer.byteLength('incoming child'));
    assert.ok(tracked);
    return eligible;
  });
  await assert.rejects(verify(false), /当前规则排除.*vault\/new\/folder\/note\.md/);
  await assert.rejects(verify(), /未跟踪.*local/);
  await fs.promises.rename(path.join(root, 'local'), path.join(root, 'other'));
  await assert.rejects(verify(), /未跟踪.*vault\/new\/folder/);
  await fs.promises.rename(path.join(root, 'vault/new/folder'), path.join(root, 'vault/new/folder2'));
  await verify();
  assert.equal(await fs.promises.readFile(path.join(root, 'vault/new/folder2'), 'utf8'), 'local file');
  assert.equal(await fs.promises.readFile(path.join(root, 'other/content.md'), 'utf8'), 'inside a local directory');
  assert.equal((await run(root, 'rev-parse', 'HEAD')).trim(), head);
});

test('parent merge cannot replace a tracked directory containing an ignored local sibling', async t => {
  const { root, peer, run, put, publish, git } = await pair(t);
  await put(root, '.git/info/exclude', '/vault/mixed/local.md\n');
  await put(root, 'vault/mixed/local.md', 'not in Git');
  await run(peer, 'rm', 'vault/mixed/base.md');
  await put(peer, 'vault/mixed', 'a file in place of a directory');
  await publish();
  await run(root, 'fetch', 'origin', 'main');
  const head = (await run(root, 'rev-parse', 'HEAD')).trim();
  const tip = (await run(root, 'rev-parse', 'origin/main')).trim();
  await assert.rejects(verifyParentMerge(git, fs, path, root, 'vault', head, tip, () => true), /未跟踪.*vault\/mixed\/local\.md/);
  assert.equal(await fs.promises.readFile(path.join(root, 'vault/mixed/local.md'), 'utf8'), 'not in Git');
});
