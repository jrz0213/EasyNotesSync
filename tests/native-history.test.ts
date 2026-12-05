import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { NativeHistory } from '../src/native-history';

test('native Git case configuration honors system, user and repository precedence', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ens-git-system-config-'));
  const repo = join(root, 'repo'), global = join(root, 'global'), system = join(root, 'system');
  const env = { ...process.env, GIT_CONFIG_GLOBAL: global, GIT_CONFIG_SYSTEM: system, GIT_CONFIG_NOSYSTEM: '0' };
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    await mkdir(repo); await writeFile(global, ''); await writeFile(system, '[core]\nignorecase = true\n'); git('init', '-q');
    try { git('config', '--local', '--unset-all', 'core.ignorecase'); } catch { /* Already absent. */ }
    const native = new NativeHistory(execFile as never, repo, () => '.git', undefined, '', undefined, {
      ...env, GIT_COMMON_DIR: join(root, 'unrelated-git-dir'),
      GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.ignorecase', GIT_CONFIG_VALUE_0: 'false',
    });
    assert.equal(await native.ignoreCase(), true);
    await writeFile(global, '[core]\nignorecase = false\n');
    assert.equal(await native.ignoreCase(), false);
    git('config', '--local', 'core.ignorecase', 'true');
    assert.equal(await native.ignoreCase(), true);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('native Git case configuration honors user and repository precedence', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ens-git-case-config-'));
  const repo = join(root, 'repo'), global = join(root, 'global');
  const env = { ...process.env, GIT_CONFIG_GLOBAL: global, GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    await mkdir(repo); git('init', '-q');
    const native = new NativeHistory(((file: string, args: string[], options: any, callback: any) => execFile(file, args, { ...options, env }, callback)) as never, repo, () => '.git');
    for (const [user, local, expected] of [
      ['true', undefined, true], ['false', undefined, false],
      ['true', 'false', false], ['false', 'true', true], [undefined, undefined, undefined],
    ] as const) {
      await writeFile(global, user ? `[core]\nignorecase = ${user}\n` : '');
      try { git('config', '--local', '--unset-all', 'core.ignorecase'); } catch { /* Already absent. */ }
      if (local) git('config', '--local', 'core.ignorecase', local);
      assert.equal(await native.ignoreCase(), expected);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('aborting a path scan closes both outstanding native Git processes', async () => {
  const controller = new AbortController();
  const closed: Promise<void>[] = [];
  const native = new NativeHistory((file, args, options, callback) => {
    if (args.includes('rev-parse')) { callback(null, 'a'.repeat(40), ''); return; }
    // Wait for stdin so even a tiny repository exercises in-flight cancellation.
    const child = execFile(file, ['hash-object', '--stdin'], { ...options, timeout: 5000 }, callback);
    closed.push(new Promise(resolve => child.once('close', () => resolve())));
    if (closed.length === 2) queueMicrotask(() => controller.abort());
  }, '.', () => '.git');
  await assert.rejects(native.paths(20, controller.signal), { name: 'AbortError' });
  assert.equal(closed.length, 2);
  await Promise.all(closed);
});

test('cancelling a revision comparison closes its native Git process', async () => {
  const controller = new AbortController();
  let closed: Promise<void> | undefined;
  const native = new NativeHistory((file, args, options, callback) => {
    assert.ok(args.includes('diff-tree'));
    const child = execFile(file, ['hash-object', '--stdin'], { ...options, timeout: 5000 }, callback);
    closed = new Promise(resolve => child.once('close', () => resolve()));
    child.once('spawn', () => controller.abort());
  }, '.', () => '.git');
  await assert.rejects(native.changedTrees('a'.repeat(40), 'HEAD', controller.signal), { name: 'AbortError' });
  assert.ok(closed);
  await closed;
});

test('cancelling the initial history page closes the native Git process', async () => {
  const controller = new AbortController();
  let closed: Promise<void> | undefined;
  const native = new NativeHistory((file, args, options, callback) => {
    if (args.includes('rev-parse')) { callback(null, 'a'.repeat(40), ''); return; }
    assert.ok(args.includes('--max-count=21'));
    if (!options.signal) { callback(null, '', ''); return; }
    const child = execFile(file, ['hash-object', '--stdin'], { ...options, timeout: 5000 }, callback);
    closed = new Promise(resolve => child.once('close', () => resolve()));
    child.once('spawn', () => controller.abort());
  }, '.', () => '.git');
  await assert.rejects(native.pagedSnapshot(undefined, 20, controller.signal), { name: 'AbortError' });
  assert.ok(closed);
  await closed;
});

test('native history exposes newest author timestamps across pages', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ens-history-sort-'));
  const run = (args: string[], env = process.env) => execFileSync('git', ['-C', root, ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  try {
    run(['init', '-q']); run(['config', 'user.name', 'Test']); run(['config', 'user.email', 'test@example.invalid']);
    for (let i = 0; i < 22; i++) {
      await writeFile(join(root, 'note.md'), String(i)); run(['add', 'note.md']);
      const env = { ...process.env, GIT_AUTHOR_DATE: i === 0 ? '2030-01-01T00:00:00+0000' : '2020-01-01T00:00:00+0000', GIT_COMMITTER_DATE: '2025-01-01T00:00:00+0000' };
      run(['commit', '-qm', String(i)], env);
    }
    const detailBatches: string[][] = [];
    const history = new NativeHistory((file, args, options, callback) => {
      if (args.includes('--no-walk=unsorted')) detailBatches.push(args.filter(arg => /^[a-f0-9]{40}$/.test(arg)));
      return execFile(file, args, options, callback);
    }, root, () => '.git');
    const first = await history.pagedSnapshot(undefined, 20);
    assert.equal(first.entries[0].commit.author.timestamp, 1893456000);
    assert.deepEqual(detailBatches, [[first.entries[0].oid]]);
    const second = await first.nextPage!(20);
    assert.ok(second.entries.every(entry => entry.commit.author.timestamp <= first.entries.at(-1)!.commit.author.timestamp));
    assert.equal(second.entries.length, 2);
    assert.equal(new Set([...first.entries, ...second.entries].map(entry => entry.oid)).size, 22);
    assert.equal(detailBatches[1].length, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('native history reads commits, paging, deleted paths and literal file names', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ens-native-history-'));
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    git('init', '-b', 'main'); git('config', 'user.name', 'Test Author'); git('config', 'user.email', 'author@example.invalid');
    const native = new NativeHistory(execFile as never, root, () => '.git');
    assert.deepEqual(await native.page(undefined, 50), { entries: [], hasMore: false });
    const missing = new NativeHistory(execFile as never, root, () => 'absent.git');
    for (const filepath of [undefined, '笔记.md']) {
      assert.deepEqual(await native.pagedSnapshot(filepath, 20), { entries: [], hasMore: false });
      await assert.rejects(missing.pagedSnapshot(filepath, 20), { code: 128 });
    }
    assert.deepEqual(await native.paths(50), []);
    await writeFile(join(root, '笔记.md'), 'first'); await writeFile(join(root, 'deleted.md'), 'keep history');
    await writeFile(join(root, 'video.ptr'), `version https://git-lfs.github.com/spec/v1\noid sha256:${'1'.repeat(64)}\nsize 146800640\n`);
    git('add', '--all'); git('commit', '-m', 'first');
    const first = git('rev-parse', 'HEAD').trim();
    await rm(join(root, 'deleted.md')); await writeFile(join(root, '笔记.md'), 'second');
    git('add', '--all'); git('commit', '-m', 'second');
    const second = git('rev-parse', 'HEAD').trim();
    const changes = await native.changedTrees(first, second);
    assert.deepEqual([...changes.before.keys()].sort(), ['deleted.md', '笔记.md']);
    assert.deepEqual([...changes.after.keys()], ['笔记.md']);
    assert.equal(changes.before.get('笔记.md')?.oid, git('rev-parse', first + ':笔记.md').trim());
    assert.equal(changes.after.get('笔记.md')?.mode, 0o100644);
    assert.equal((await native.changedTrees(second, second)).before.size, 0);
    assert.equal(await native.blobSize(first, '笔记.md', true), 5);
    assert.equal(await native.blobSize(first, 'video.ptr', true), 146800640);
    assert.equal(await native.blobSize(second, 'deleted.md'), null);
    const page = await native.page(undefined, 1); assert.equal(page.entries.length, 1); assert.equal(page.hasMore, true);
    assert.equal(page.entries[0].commit.message.trim(), 'second'); assert.equal(page.entries[0].commit.author.name, 'Test Author');
    assert.deepEqual((await native.page('deleted.md', 50)).entries.map(item => item.commit.message.trim()), ['second', 'first']);
    const paths = await native.paths(50); assert.ok(paths.includes('deleted.md')); assert.ok(paths.includes('笔记.md'));
    assert.deepEqual([...await native.smallBlobs(first, 5)].map(([name]) => name), ['笔记.md']);
    assert.deepEqual([...await native.smallBlobs(first, 1024, 100)].map(([name]) => name), ['video.ptr']);
    assert.ok((await native.tree(first)).has('deleted.md'));
    assert.ok(!(await native.tree(second)).has('deleted.md'));
    assert.deepEqual([...((await native.tree(second, '笔记.md')).keys())], ['笔记.md']);
    assert.notEqual((await native.tree(first)).get('笔记.md')?.oid, (await native.tree(second)).get('笔记.md')?.oid);
    await assert.rejects(native.tree('--help'), /版本编号/);
    await assert.rejects(native.page('../outside', 50), /路径/);
    const snapshot = await native.pagedSnapshot('笔记.md', 1);
    const whole = await native.pagedSnapshot(undefined, 1);
    assert.equal(snapshot.entries[0].oid, second);
    const controller = new AbortController();
    let closed: Promise<void> | undefined;
    const cancellable = new NativeHistory((file, args, options, callback) => {
      if (!args.includes('--no-walk=unsorted') || !options.signal) return execFile(file, args, options, callback);
      const child = execFile(file, ['hash-object', '--stdin'], { ...options, timeout: 5000 }, callback);
      closed = new Promise(resolve => child.once('close', () => resolve()));
      child.once('spawn', () => controller.abort());
    }, root, () => '.git');
    const cancellablePage = await cancellable.pagedSnapshot(undefined, 1);
    await assert.rejects(cancellablePage.nextPage!(1, controller.signal), { name: 'AbortError' });
    assert.ok(closed);
    await closed;
    await writeFile(join(root, '笔记.md'), 'third');
    git('add', '--all'); git('commit', '-m', 'third');
    const next = await snapshot.nextPage!(1);
    assert.deepEqual((await whole.nextPage!(1)).entries.map(entry => entry.oid), [first]);
    const third = git('rev-parse', 'HEAD').trim();
    assert.deepEqual(await native.versionCounts(third, first), { outgoing: 2, incoming: 0 });
    assert.deepEqual(await native.versionCounts(first, third), { outgoing: 0, incoming: 2 });
    assert.deepEqual(await native.versionCounts(undefined, second), { outgoing: 0, incoming: 2 });
    assert.deepEqual(await native.versionCounts(third, undefined), { outgoing: 3, incoming: 0 });
    const pending = await native.versionPage(third, first, 1);
    assert.deepEqual(pending.entries.map(entry => entry.oid), [third]);
    const last = await pending.nextPage!(1);
    assert.deepEqual(last.entries.map(entry => entry.oid), [second]);
    assert.equal(last.hasMore, false);
    assert.deepEqual(next.entries.map(entry => entry.oid), [first]);
    assert.equal(next.hasMore, false);
    assert.equal((await native.pagedSnapshot('笔记.md', 1)).entries[0].commit.message.trim(), 'third');
  } finally { await rm(root, { recursive: true, force: true }); }
});


test('parent history filters a literal vault and filename containing Git wildcard characters', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ens-literal-history-'));
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: 'pipe' }).trim();
  try {
    git('init', '-b', 'main'); git('config', 'user.name', 'Tester'); git('config', 'user.email', 't@example.invalid');
    const vault = '读书 [12]', file = '摘录 [ab].md';
    await mkdir(join(root, vault));
    await writeFile(join(root, vault, file), 'hello');
    git('add', '.'); git('commit', '-m', 'literal note');
    const first = git('rev-parse', 'HEAD');
    await mkdir(join(root, '读书 1'));
    await writeFile(join(root, '读书 1', '其他.md'), 'outside');
    await writeFile(join(root, vault, '摘录 a.md'), 'inside');
    git('add', '.'); git('commit', '-m', 'similar names');
    const history = new NativeHistory(execFile as never, root, () => '.git', undefined, vault);
    assert.deepEqual((await history.pagedSnapshot(file, 20)).entries.map(entry => entry.oid), [first]);
    assert.deepEqual((await history.paths(20)).sort(), [file, '摘录 a.md'].sort());
    assert.deepEqual([...(await history.tree('HEAD', file)).keys()], [file]);
    assert.equal(await history.blobSize('HEAD', file), 5);
    assert.deepEqual([...(await history.changedTrees(first, 'HEAD')).after.keys()], ['摘录 a.md']);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('native history retries an available desktop Git when Git is absent from PATH', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ens-native-fallback-'));
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    git('init', '-b', 'main'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.invalid');
    await writeFile(join(root, 'note.md'), 'test'); git('add', '--all'); git('commit', '-m', 'first');
    const gitExecutable = process.platform === 'win32' ? execFileSync('where.exe', ['git'], { encoding: 'utf8' }).split(/\r?\n/)[0] : 'git';
    let fallbackCalls = 0, missingPathCalls = 0;
    let desktop = 'desktop-git';
    const wrapped = (file: string, args: string[], options: any, callback: any) => {
      if (file === 'git') { missingPathCalls++; queueMicrotask(() => callback(Object.assign(new Error('missing'), { code: 'ENOENT' }), '', '')); return; }
      if (file !== desktop) { queueMicrotask(() => callback(Object.assign(new Error('moved'), { code: 'ENOENT' }), '', '')); return; }
      fallbackCalls++; return execFile(gitExecutable, args, options, callback);
    };
    const native = new NativeHistory(wrapped as never, root, () => '.git', () => desktop);
    assert.equal((await native.page(undefined, 50)).entries.length, 1); assert.equal(fallbackCalls, 1);
    assert.equal(missingPathCalls, 1);
    desktop = 'updated-desktop-git';
    assert.equal((await native.page(undefined, 50)).entries.length, 1);
    assert.equal(missingPathCalls, 2);
  } finally { await rm(root, { recursive: true, force: true }); }
});


test('parent history returns vault-relative names and omits commits outside the vault', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ens-parent-history-'));
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { stdio: 'pipe' });
  try {
    git('init','-b','main'); git('config','user.name','Tester'); git('config','user.email','t@example.invalid');
    await mkdir(join(root,'notes')); await writeFile(join(root,'notes','a.md'),'in');
    git('add','.'); git('commit','-m','note');
    await writeFile(join(root,'outside.md'),'out'); git('add','.'); git('commit','-m','outside');
    const native = new NativeHistory(execFile as never, root, () => '.git', undefined, 'notes');
    const scoped = await native.changedTrees(git('rev-parse', 'HEAD^').toString().trim(), 'HEAD');
    assert.equal(scoped.after.size, 0);
    assert.deepEqual((await native.page(undefined,20)).entries.map(e => e.commit.message.trim()), ['note']);
    assert.deepEqual(await native.paths(20), ['a.md']);
    assert.deepEqual([...(await native.tree('HEAD','a.md')).keys()], ['a.md']);
    await rm(join(root,'notes','a.md')); git('add','.'); git('commit','-m','delete note');
    await writeFile(join(root,'outside.md'),'new'); git('add','.'); git('commit','-m','outside again');
    assert.deepEqual(await native.paths(1), ['a.md']);

    await writeFile(join(root,'notes','empty.md'), '');
    await writeFile(join(root,'notes','unavailable.md'), 'temporarily unavailable');
    git('add','.'); git('commit','-m','two files');
    assert.deepEqual([...(await native.changedTrees(git('rev-parse', 'HEAD^').toString().trim(), 'HEAD')).after.keys()], ['empty.md', 'unavailable.md']);
    const oid = git('rev-parse', 'HEAD:notes/unavailable.md').toString().trim();
    await rename(join(root,'.git','objects',oid.slice(0,2),oid.slice(2)), join(root,'held-blob'));
    assert.equal(await native.blobSize('HEAD','empty.md'), 0);
    assert.equal(await native.blobSize('HEAD','a.md'), null);
    assert.equal(await native.blobSize('HEAD','unavailable.md'), undefined);

  } finally { await rm(root, {recursive:true,force:true}); }
});
test('SHA-256 parent commit details resolve the exact selected version', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ens-parent-detail-'));
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  try {
    git('init', '--object-format=sha256', '-b', 'main');
    git('config', 'user.name', 'Tester'); git('config', 'user.email', 't@example.invalid');
    await mkdir(join(root, 'notes'));
    await writeFile(join(root, 'notes', 'a.md'), 'first');
    git('add', '.'); git('commit', '-m', 'first');
    const selected = git('rev-parse', 'HEAD');
    const binary = Buffer.from([255, 0, 128, 13, 10]);
    await writeFile(join(root, 'notes', 'a.md'), binary);
    git('add', '.'); git('commit', '-m', 'second');
    const history = new NativeHistory(execFile as never, root, () => '.git', undefined, 'notes');
    assert.deepEqual(await history.blob('HEAD', 'a.md'), binary);
    assert.deepEqual(await history.blob(selected, 'a.md'), Buffer.from('first'));
    assert.equal(await history.blob(selected, 'absent.md'), null);
    const entry = await history.commit(selected);
    assert.equal(entry.oid, selected);
    assert.equal(entry.commit.message.trim(), 'first');
    assert.equal(entry.commit.tree, git('rev-parse', selected + '^{tree}'));
  } finally { await rm(root, { recursive: true, force: true }); }
});
