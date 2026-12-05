import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { createServer } from 'node:http';
import { gitTransferLimits, nativeGitTransfer, runSelectedGit, watchGitTransferActivity } from '../src/native-transfer';

test('the built-in selection never starts an external Git executable', async () => {
  const lookup = () => assert.fail('unexpected GitHub Desktop lookup');
  const run = async () => assert.fail('unexpected external Git command');
  assert.equal(await runSelectedGit('builtin', lookup, run, () => false), false);
  await assert.rejects(runSelectedGit('builtin', lookup, run), /上级仓库.*外部 Git/);
});

test('automatic selection tries system Git if bundled Git cannot start', async () => {
  const missing = Object.assign(new Error('missing executable'), { code: 'ENOENT' });
  const failed = Object.assign(new Error('push rejected'), { code: 1 });
  const attempts: string[] = [];
  const run = async (executable: string) => {
    attempts.push(executable);
    if (executable === 'bundled') throw missing;
    return 'done';
  };
  assert.equal(await runSelectedGit('auto', () => 'bundled', run), 'done');
  assert.deepEqual(attempts, ['bundled', 'git']);
  attempts.length = 0;
  await assert.rejects(runSelectedGit('github', () => 'bundled', run), /未找到 GitHub Desktop 的 Git/);
  assert.deepEqual(attempts, ['bundled']);
  await assert.rejects(runSelectedGit('auto', () => 'bundled', async executable => {
    assert.equal(executable, 'bundled');
    throw failed;
  }), error => error === failed);
  assert.equal(await runSelectedGit('auto', () => undefined, async () => { throw missing; }, () => false), false);
});

test('Git delegation reports the selected tool and gives a clear error for missing system Git', async () => {
  assert.deepEqual(await runSelectedGit('auto', () => 'bundled', async (executable, backend) => [executable, backend]), ['bundled', 'github']);
  assert.deepEqual(await runSelectedGit('system', () => assert.fail('unexpected bundled lookup'),
    async (executable, backend) => [executable, backend]), ['git', 'system']);
  await assert.rejects(runSelectedGit('system', () => undefined, async () => {
    throw Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' });
  }), /未找到系统 Git/);
});

test('native transfer reports recognized Git phases before the process exits', async () => {
  const stderr = new PassThrough();
  let complete!: () => void;
  let actualArgs: string[] = [];
  const exec = ((_: string, args: string[], _options: unknown, callback: (error: null) => void) => {
    actualArgs = args;
    complete = () => callback(null);
    return { stderr };
  }) as unknown as typeof execFile;
  const events: unknown[] = [];
  const transfer = nativeGitTransfer(exec, 'git', '.git', '.', 'fetch', 'remote', 'ref',
    4, undefined, {}, async event => { events.push(event); });
  stderr.write('remote: Count');
  stderr.write('ing objects: 100% (2/2), done.\rremote: private message\n');
  complete();
  assert.equal(await transfer, true);
  assert.ok(actualArgs.includes('--progress'));
  assert.deepEqual(events, [{ phase: 'Counting objects', loaded: 2, total: 2 }]);
});

test('HTTPS Git transfers allow active transfers beyond five minutes', async () => {
  let args: string[] = [];
  let timeout: number | undefined;
  const exec = ((_: string, command: string[], options: { timeout?: number }, callback: (error: null) => void) => {
    args = command;
    timeout = options.timeout;
    queueMicrotask(() => callback(null));
    return { stderr: null };
  }) as unknown as typeof execFile;
  await nativeGitTransfer(exec, 'git', '.git', '.', 'fetch', 'https://example.invalid/repo.git', 'ref', 4, undefined, {});
  assert.equal(timeout, undefined);
  assert.ok(args.includes('http.lowSpeedLimit=1'));
  assert.ok(args.includes('http.lowSpeedTime=300'));
});

test('SSH transfers use an inactivity deadline while local commands keep a total deadline', () => {
  for (const url of ['ssh://git@github.com/owner/repo.git', 'git@github.com:owner/repo.git']) {
    const limits = gitTransferLimits(url, 180000);
    assert.equal(limits.timeout, undefined);
    assert.equal(limits.idleTimeout, 300000);
    assert.deepEqual(limits.config, []);
  }
  for (const url of [undefined, 'file:///tmp/repo.git', 'C:/repositories/repo.git']) {
    assert.equal(gitTransferLimits(url, 180000).timeout, 180000);
  }
});

test('the SSH activity watchdog terminates only after uninterrupted silence and releases stream listeners', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stdout = new PassThrough(), stderr = new PassThrough();
  let kills = 0;
  const finish = watchGitTransferActivity({ stdout, stderr, kill: () => { kills++; return true; } }, 100);
  for (const stream of [stderr, stdout, stderr]) {
    t.mock.timers.tick(80);
    stream.write('Git activity');
  }
  assert.equal(kills, 0);
  t.mock.timers.tick(99);
  assert.equal(kills, 0);
  t.mock.timers.tick(1);
  assert.equal(kills, 1);
  assert.equal(finish(), true);
  assert.equal(stdout.listenerCount('data') + stderr.listenerCount('data'), 0);
});

test('an inactive SSH Git command reports its timeout to the caller', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stderr = new PassThrough();
  const exec = ((_: string, _args: string[], options: { timeout?: number }, callback: (error: Error) => void) => {
    assert.equal(options.timeout, undefined);
    return { stderr, kill: () => {
      queueMicrotask(() => callback(new Error('process terminated')));
      return true;
    } };
  }) as unknown as typeof execFile;
  const transfer = nativeGitTransfer(exec, 'git', '.git', '.', 'fetch', 'git@github.com:owner/notes.git', 'ref', 4, undefined, {});
  t.mock.timers.tick(299999);
  stderr.write('Progress');
  t.mock.timers.tick(299999);
  const rejected = assert.rejects(transfer, /SSH Git.*长时间没有进展/);
  t.mock.timers.tick(1);
  await rejected;
});

test('native transfer replaces repository-local shell variables but keeps user transport settings', async () => {
  let actual: NodeJS.ProcessEnv = {};
  const exec = ((_: string, _args: string[], options: { env: NodeJS.ProcessEnv }, callback: (error: null) => void) => {
    actual = options.env;
    queueMicrotask(() => callback(null));
    return { stderr: null };
  }) as unknown as typeof execFile;
  const url = 'https://example.invalid/repo.git';
  await nativeGitTransfer(exec, 'git', 'bound.git', '.', 'fetch', url, 'ref', 4, 'synthetic',
    { Git_Dir: 'another.git', GIT_INDEX_FILE: 'external-index', GIT_OBJECT_DIRECTORY: 'external-objects',
      GIT_CONFIG_COUNT: '5', GIT_CONFIG_KEY_4: 'remote.origin.url', GIT_CONFIG_VALUE_4: 'file:///another',
      GIT_CONFIG_GLOBAL: 'user-settings', HTTPS_PROXY: 'http://local.invalid' });
  assert.deepEqual(actual, {
    GIT_CONFIG_GLOBAL: 'user-settings', HTTPS_PROXY: 'http://local.invalid', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C',
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.' + url + '.extraHeader', GIT_CONFIG_VALUE_0: 'Authorization: Basic synthetic',
  });
});

test('real Git push and fetch report progress and exchange the same commit', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ens-native-transfer-'));
  try {
    const source = join(directory, 'source');
    const remote = join(directory, 'remote.git');
    const target = join(directory, 'target');
    const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8', stdio: 'pipe' }).trim();
    git('init', '--bare', remote);
    git('init', '-b', 'main', source);
    git('init', '-b', 'main', target);
    git('-C', source, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'Test');
    const url = pathToFileURL(remote).href;
    const push: string[] = [];
    const fetch: string[] = [];
    assert.equal(await nativeGitTransfer(execFile, 'git', join(source, '.git'), source, 'push', url,
      'refs/heads/main:refs/heads/main', 4, undefined, process.env, async event => { push.push(event.phase!); }), true);
    assert.equal(await nativeGitTransfer(execFile, 'git', join(target, '.git'), target, 'fetch', url,
      '+refs/heads/main:refs/remotes/origin/main', 4, undefined, {
        ...process.env, GIT_COMMON_DIR: join(source, '.git'), GIT_OBJECT_DIRECTORY: join(source, '.git', 'objects'),
      }, async event => { fetch.push(event.phase!); }), true);
    assert.ok(push.includes('Writing objects'));
    assert.ok(fetch.length > 0);
    assert.equal(git('-C', source, 'rev-parse', 'HEAD'), git('-C', target, 'rev-parse', 'refs/remotes/origin/main'));
    assert.equal(git('-C', source, 'for-each-ref', 'refs/remotes/origin/main'), '');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('a native handoff rejects a remote base change even if Git could fast-forward', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ens-native-handoff-'));
  try {
    const source = join(directory, 'source');
    const remote = join(directory, 'remote.git');
    const ref = 'refs/heads/main';
    const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8', stdio: 'pipe' }).trim();
    const commit = (message: string) => {
      git('-C', source, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', message);
      return git('-C', source, 'rev-parse', 'HEAD');
    };
    git('init', '--bare', remote);
    git('init', '-b', 'main', source);
    const first = commit('First');
    const base = commit('Migration base');
    git('-C', source, 'push', remote, ref);
    const candidate = commit('Migration');
    git('--git-dir=' + remote, 'update-ref', ref, first, base);
    const push = () => nativeGitTransfer(execFile, 'git', join(source, '.git'), source, 'push', pathToFileURL(remote).href,
      `${candidate}:${ref}`, 4, undefined, process.env, undefined, { ref, oid: base });
    await assert.rejects(push(), /stale info/);
    assert.equal(git('--git-dir=' + remote, 'rev-parse', ref), first);
    git('--git-dir=' + remote, 'update-ref', ref, base, first);
    assert.equal(await push(), true);
    assert.equal(git('--git-dir=' + remote, 'rev-parse', ref), candidate);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('real Git aborts an idle HTTP response through the low speed policy', { timeout: 10000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ens-native-idle-'));
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/x-git-upload-pack-advertisement' });
    response.flushHeaders();
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    execFileSync('git', ['init', '--bare', directory], { stdio: 'pipe' });
    await assert.rejects(nativeGitTransfer(execFile, 'git', directory, directory, 'fetch',
      `http://127.0.0.1:${address.port}/remote.git`, '+refs/heads/main:refs/remotes/origin/main', 4, undefined,
      { ...process.env, NO_PROXY: '127.0.0.1', GIT_HTTP_LOW_SPEED_TIME: '1', GIT_HTTP_LOW_SPEED_LIMIT: '1' }),
    /operation too slow/i);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});
