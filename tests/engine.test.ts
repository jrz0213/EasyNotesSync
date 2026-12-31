import { conflictPlan, conflictFingerprint, assembleConflict } from '../src/conflicts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as nodeFs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import git from 'isomorphic-git';
import { Storage, hash, nativeFileIdentity, type StorageAdapter } from '../src/storage';
import { Engine, defaults, TREE, GITDIR, due, exclusionRule } from '../src/engine';
import { ExistingGit } from '../src/existing';
import { adoptParentHandoff, requireParentHandoffPathFree } from '../src/parent-commit';
import { checkParentRemote, pushParentHandoff, synchronizeParent } from '../src/parent-sync';
import { presetRules, formerPresetRules } from '../src/routing';
import { Transfers } from '../src/transfers';
import { Lfs, parsePointer, pointerBytes, trackedByLfs } from '../src/lfs';
import { generateKeys } from '../src/keys';
import { createPrivateKey, createPublicKey, randomBytes } from 'node:crypto';
import type { Request, ResponseData } from '../src/network';
import { SyncRecords, redact } from '../src/diagnostics';
import { lineHistory } from '../src/attribution';
import { remoteConnection, type ProviderId } from '../src/providers';
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { NativeHistory } from '../src/native-history';
import { nativeGitTransfer } from '../src/native-transfer';
import { PackedStore } from '../src/packed-store';
import { CloudSync, type CloudDrive } from '../src/cloud';
import { MobileAttachmentDecision } from '../src/mobile-install-guard';
import { browserLfsUpload } from '../src/lfs-upload';
import { GitLabDeviceAuth } from '../src/gitlab-auth';
import { GitLabSession, type GitLabSessionData } from '../src/gitlab-session';

async function fixture(vaultPath = '') {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'easy-github-test-'));
  const root = path.join(directory, vaultPath);
  const resolve = (value: string) => path.join(root, value);
  const adapter: StorageAdapter = {
    exists: async value => { try { await fs.access(resolve(value)); return true; } catch { return false; } },
    stat: async value => {
      try { const stat = await fs.stat(resolve(value)); return { type: stat.isDirectory() ? 'folder' : 'file', size: stat.size, mtime: stat.mtimeMs, ctime: stat.ctimeMs }; }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
    },
    list: async value => {
      const entries = await fs.readdir(resolve(value), { withFileTypes: true });
      return { files: entries.filter(item => item.isFile()).map(item => value ? `${value}/${item.name}` : item.name),
        folders: entries.filter(item => item.isDirectory()).map(item => value ? `${value}/${item.name}` : item.name) };
    },
    readBinary: async value => { const bytes = await fs.readFile(resolve(value)); return new Uint8Array(bytes).buffer; },
    writeBinary: async (value, bytes) => { await fs.writeFile(resolve(value), new Uint8Array(bytes)); },
    mkdir: async value => { await fs.mkdir(resolve(value)); },
    remove: async value => { await fs.unlink(resolve(value)); },
    rmdir: async (value, recursive) => { if (recursive) await fs.rm(resolve(value), { recursive: true }); else await fs.rmdir(resolve(value)); },
    rename: async (oldPath, newPath) => { await fs.rename(resolve(oldPath), resolve(newPath)); },
  };
  const storage = new Storage(adapter);
  const failNetwork: Request = async () => { throw new Error('network disabled'); };
  const settings = { ...defaults, repository: 'example/notes' };
  const engine = new Engine(storage, failNetwork, settings, () => 'test');
  return { root, directory, storage, engine, cleanup: () => fs.rm(directory, { recursive: true, force: true }) };
}

test('a failed status refresh cannot leave synchronization permanently busy', async () => {
  const { storage, cleanup } = await fixture();
  try {
    const engine = new Engine(storage, async () => { throw new Error('network disabled'); }, { ...defaults }, () => '', () => { throw new Error('view failed'); });
    assert.equal(await engine.exclusive(async () => 'done', { repository: false }), 'done');
    assert.equal(engine.running, false);
    assert.equal(await engine.exclusive(async () => 'again', { repository: false }), 'again');
  } finally { await cleanup(); }
});

test('a failed final status refresh cannot turn a successful operation into a failure', async () => {
  const { storage, cleanup } = await fixture();
  try {
    let notifications = 0;
    const engine = new Engine(storage, async () => { throw new Error('network disabled'); }, { ...defaults }, () => '', () => { if (++notifications === 2) throw new Error('view failed'); });
    assert.equal(await engine.exclusive(async () => 'saved', { repository: false }), 'saved');
    assert.equal(engine.running, false);
  } finally { await cleanup(); }
});

test('a failed final status refresh does not replace the synchronization error', async () => {
  const { storage, cleanup } = await fixture();
  try {
    let notifications = 0;
    const engine = new Engine(storage, async () => { throw new Error('network disabled'); }, { ...defaults }, () => '', () => { if (++notifications === 2) throw new Error('view failed'); });
    await assert.rejects(engine.exclusive(async () => { throw new Error('network failed'); }, { repository: false }), /network failed/);
    assert.equal(engine.running, false);
  } finally { await cleanup(); }
});

test('a failed status refresh does not prevent the status message from being set', async () => {
  const { storage, cleanup } = await fixture();
  try {
    const engine = new Engine(storage, async () => { throw new Error('network disabled'); }, { ...defaults }, () => '', () => { throw new Error('view failed'); });
    engine.report('同步中'); assert.equal(engine.status, '同步中');
  } finally { await cleanup(); }
});

test('a failed status refresh does not prevent an operation from returning to idle', async () => {
  const { storage, cleanup } = await fixture();
  try {
    let notifications = 0;
    const engine = new Engine(storage, async () => { throw new Error('network disabled'); }, { ...defaults }, () => '', () => { if (++notifications === 2) throw new Error('view failed'); });
    await engine.exclusive(async () => { engine.phase = 'merge'; }, { repository: false });
    assert.equal(engine.phase, 'idle'); assert.equal(engine.running, false);
  } finally { await cleanup(); }
});

test('a closed historical comparison skips the second blob and ignores stale read errors', async () => {
  const { engine, cleanup } = await fixture();
  try {
    for (const fail of [false, true]) {
      let current = true, finish!: () => void;
      const calls: string[] = [];
      engine.blob = async ref => {
        calls.push(ref);
        if (ref !== 'previous') return new Uint8Array();
        await new Promise<void>(resolve => { finish = resolve; });
        if (fail) throw new Error('stale read error');
        return new Uint8Array();
      };
      const comparison = engine.comparison('note.md', 'previous', 'selected', () => current);
      current = false;
      finish();
      assert.equal(await comparison, undefined);
      assert.deepEqual(calls, ['previous']);
    }
  } finally { await cleanup(); }
});

test('idle routing reuses the root ignore file only while its native identity matches', async () => {
  const { engine, storage, cleanup } = await fixture();
  try {
    engine.settings.storageRules = presetRules();
    await storage.write('note.md', 'content');
    await storage.write('.gitignore', '# manually maintained\n');
    engine.enableRoutingEvents();
    let identity = 'first', reads = 0;
    storage.rootIgnoreIdentity = async () => identity;
    const read = storage.adapter.readBinary;
    storage.adapter.readBinary = async path => {
      if (path === '.gitignore') reads++;
      return read(path);
    };
    await engine.refreshRoutingIgnores();
    await engine.refreshRoutingIgnores();
    reads = 0;
    await engine.refreshRoutingIgnores();
    assert.equal(reads, 0);
    const previous = await storage.text('.gitignore');
    await storage.write('.gitignore', previous + '# external edit\n');
    identity = 'changed';
    reads = 0;
    await engine.refreshRoutingIgnores();
    assert.ok(reads >= 1);
    assert.match(await storage.text('.gitignore'), /# external edit/);
  } finally { await cleanup(); }
});

test('file selection reads a tracked root ignore only for Git matching', async () => {
  const { engine, storage, cleanup } = await fixture();
  try {
    engine.settings.storageRules = [];
    await storage.write('.gitignore', 'ignored.md\n');
    await storage.write('ignored.md', 'content');
    await storage.write('note.md', 'content');
    let reads = 0;
    const read = storage.adapter.readBinary;
    storage.adapter.readBinary = async name => {
      if (name === '.gitignore') reads++;
      return read(name);
    };
    assert.deepEqual(await engine.localFiles(false, ['.gitignore']), ['.gitignore', 'note.md']);
    assert.equal(reads, 1);
  } finally { await cleanup(); }
});

test('engine scans files using the repository core.ignorecase setting', async () => {
  const { engine, storage, cleanup } = await fixture();
  try {
    engine.settings.storageRules = [];
    await engine.initialize();
    await storage.write('.gitignore', '*.PDF\n'); await storage.write('report.pdf', 'content');
    engine.enableRoutingEvents();
    await git.setConfig({ ...engine.options, path: 'core.ignorecase', value: 'false' });
    assert.ok((await engine.localFiles()).includes('report.pdf'));
    await git.setConfig({ ...engine.options, path: 'core.ignorecase', value: 'true' });
    assert.ok(!(await engine.localFiles()).includes('report.pdf'));
  } finally { await cleanup(); }
});

test('engine uses native user-level Git case setting when the repository has no local value', async () => {
  const { engine, storage, cleanup } = await fixture();
  try {
    engine.settings.storageRules = []; await engine.initialize();
    const configPath = `${engine.gitdir}/config`;
    await storage.write(configPath, (await storage.text(configPath)).replace(/^\s*ignorecase\s*=.*(?:\r?\n|$)/im, ''));
    await storage.write('.gitignore', '*.PDF\n'); await storage.write('report.pdf', 'content');
    let effective = true;
    engine.nativeHistory = { ignoreCase: async () => effective } as unknown as NativeHistory;
    engine.enableRoutingEvents();
    assert.ok(!(await engine.localFiles()).includes('report.pdf'));
    effective = false;
    assert.ok((await engine.localFiles()).includes('report.pdf'));
    await git.setConfig({ ...engine.options, path: 'core.ignorecase', value: 'true' });
    assert.ok(!(await engine.localFiles()).includes('report.pdf'));
  } finally { await cleanup(); }
});

test('engine and native Git agree on inherited system and user case rules', async () => {
  const { engine, storage, root, directory, cleanup } = await fixture();
  const system = path.join(directory, 'system-config'), global = path.join(directory, 'user-config');
  const env = { ...process.env, GIT_CONFIG_SYSTEM: system, GIT_CONFIG_GLOBAL: global, GIT_CONFIG_NOSYSTEM: '0' };
  const nativeGit = (...args: string[]) => spawnSync('git', [`--git-dir=${path.join(root, engine.gitdir)}`, `--work-tree=${root}`, ...args], { env, encoding: 'utf8' });
  try {
    engine.settings.storageRules = []; await engine.initialize();
    const config = `${engine.gitdir}/config`;
    await storage.write(config, (await storage.text(config)).replace(/^\s*ignorecase\s*=.*(?:\r?\n|$)/im, ''));
    await storage.write('.gitignore', '*.PDF\n'); await storage.write('report.pdf', 'content');
    engine.nativeHistory = new NativeHistory(((file: string, args: string[], options: any, callback: any) => execFile(file, args, { ...options, env }, callback)) as never, root, () => engine.gitdir);
    engine.enableRoutingEvents();
    for (const [systemValue, userValue] of [['true', ''], ['true', 'false'], ['false', 'true'], ['false', '']] as const) {
      await fs.writeFile(system, `[core]\nignorecase = ${systemValue}\n`);
      await fs.writeFile(global, userValue ? `[core]\nignorecase = ${userValue}\n` : '');
      const check = nativeGit('check-ignore', '--no-index', '-q', '--', 'report.pdf');
      assert.ok(check.status === 0 || check.status === 1, check.stderr);
      assert.equal(!(await engine.localFiles()).includes('report.pdf'), check.status === 0);
    }
  } finally { await cleanup(); }
});

test('engine and native Git agree on an external excludes file', async () => {
  const { engine, storage, root, directory, cleanup } = await fixture();
  const excludes = path.join(directory, 'global-ignore');
  const env = { ...process.env, GIT_CONFIG_GLOBAL: path.join(directory, 'user-config'), GIT_CONFIG_NOSYSTEM: '1' };
  const nativeGit = (...args: string[]) => spawnSync('git', [`--git-dir=${path.join(root, engine.gitdir)}`, `--work-tree=${root}`, ...args], { env, encoding: 'utf8' });
  try {
    await fs.writeFile(excludes, '*.tmp\n');
    await fs.writeFile(env.GIT_CONFIG_GLOBAL, `[core]\nexcludesfile = ${excludes.replace(/\\/g, '/')}\n`);
    engine.settings.storageRules = []; await engine.initialize();
    engine.nativeHistory = new NativeHistory(((file: string, args: string[], options: any, callback: any) => execFile(file, args, { ...options, env }, callback)) as never, root, () => engine.gitdir);
    engine.nativeHistory.readGlobalIgnore = async configured => configured ? fs.readFile(configured, 'utf8') : '';
    engine.enableRoutingEvents();
    await storage.write('scratch.tmp', 'temporary');
    const native = nativeGit('check-ignore', '--no-index', '-q', '--', 'scratch.tmp');
    assert.equal(native.status, 0, native.stderr);
    assert.ok(!(await engine.localFiles()).includes('scratch.tmp'));
    await fs.writeFile(excludes, '');
    assert.ok((await engine.localFiles()).includes('scratch.tmp'));
    await fs.writeFile(excludes, '*.tmp\n'); await storage.write('.gitignore', '!scratch.tmp\n');
    assert.equal(nativeGit('check-ignore', '--no-index', '-q', '--', 'scratch.tmp').status, 1);
    assert.ok((await engine.localFiles()).includes('scratch.tmp'));
  } finally { await cleanup(); }
});

test('parent repository respects root-anchored external Git ignores', async () => {
  const prefix = 'section/vault';
  const data = await fixture(prefix);
  const { engine, storage, root, directory, cleanup } = data;
  const excludes = path.join(directory, 'global-ignore'), global = path.join(directory, 'global-config');
  const env = { ...process.env, GIT_CONFIG_GLOBAL: global, GIT_CONFIG_NOSYSTEM: '1' };
  const run = (...args: string[]) => spawnSync('git', ['-C', directory, ...args], { env, encoding: 'utf8' });
  try {
    await fs.writeFile(excludes, `/${prefix}/scratch.tmp\n`);
    await fs.writeFile(global, `[core]\nexcludesfile = ${excludes.replace(/\\/g, '/')}\n`);
    assert.equal(run('init', '-q').status, 0); await fs.mkdir(root, { recursive: true });
    await fs.writeFile(path.join(directory, 'seed.md'), 'seed');
    assert.equal(run('add', 'seed.md').status, 0);
    assert.equal(run('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'seed').status, 0);
    const history = new NativeHistory(((file: string, args: string[], options: any, callback: any) => execFile(file, args, { ...options, env }, callback)) as never, directory, () => '.git', undefined, prefix);
    history.readGlobalIgnore = async configured => configured ? fs.readFile(configured, 'utf8') : '';
    engine.settings.parentBinding = { root: directory, prefix, remote: 'origin', remoteBranch: 'main' };
    engine.settings.storageRules = [];
    engine.parentRead = async () => ({ options: { fs: nodeFs, dir: directory, gitdir: path.join(directory, '.git') }, prefix, history });
    await storage.write('scratch.tmp', 'temporary');
    assert.equal(run('check-ignore', '--no-index', '-q', '--', prefix + '/scratch.tmp').status, 0);
    assert.ok(!(await engine.localFiles()).includes('scratch.tmp'));
    await fs.writeFile(excludes, '');
    engine.enableRoutingEvents();
    assert.ok((await engine.localFiles()).includes('scratch.tmp'));
    await fs.writeFile(path.join(directory, '.git', 'info', 'exclude'), `/${prefix}/scratch.tmp\n`);
    assert.equal(run('check-ignore', '--no-index', '-q', '--', prefix + '/scratch.tmp').status, 0);
    assert.ok(!(await engine.localFiles()).includes('scratch.tmp'));
    await fs.writeFile(path.join(directory, '.git', 'info', 'exclude'), '');
    assert.ok((await engine.localFiles()).includes('scratch.tmp'));
    const parentIgnore = path.join(directory, '.gitignore');
    const parentRule = `/${prefix}/scratch.tmp\n`;
    await fs.writeFile(parentIgnore, '#'.repeat(parentRule.length - 1) + '\n');
    assert.ok((await engine.localFiles()).includes('scratch.tmp'));
    await fs.writeFile(parentIgnore, parentRule);
    assert.equal(run('check-ignore', '--no-index', '-q', '--', prefix + '/scratch.tmp').status, 0);
    assert.ok(!(await engine.localFiles()).includes('scratch.tmp'));
    await fs.writeFile(path.join(directory, 'section', '.gitignore'), '!/vault/scratch.tmp\n');
    assert.equal(run('check-ignore', '--no-index', '-q', '--', prefix + '/scratch.tmp').status, 1);
    assert.ok((await engine.localFiles()).includes('scratch.tmp'));
  } finally { await cleanup(); }
});

test('local file lists see root ignore edits without Obsidian events', async () => {
  const { engine, storage, cleanup } = await fixture();
  try {
    engine.settings.storageRules = [];
    await engine.initialize();
    engine.enableRoutingEvents();
    await storage.write('example.md', 'content');
    await storage.write('.gitignore', '# edit\n');
    assert.ok((await engine.localFiles()).includes('example.md'));
    await storage.write('.gitignore', '/example.md\n');
    assert.ok(!(await engine.localFiles()).includes('example.md'));
    await storage.remove('.gitignore');
    assert.ok((await engine.localFiles()).includes('example.md'));
  } finally { await cleanup(); }
});

test('local file list cache responds to external info/exclude changes without vault events', async () => {
  const { engine, storage, cleanup } = await fixture();
  try {
    engine.settings.storageRules = [];
    await engine.initialize();
    engine.enableRoutingEvents();
    await storage.write('example.md', 'content');
    assert.ok((await engine.localFiles()).includes('example.md'));
    const exclude = engine.gitdir + '/info/exclude';
    await storage.write(exclude, 'example.md\n');
    assert.ok(!(await engine.localFiles()).includes('example.md'));
    await storage.remove(exclude);
    assert.ok((await engine.localFiles()).includes('example.md'));
  } finally { await cleanup(); }
});

test('missing native Git falls back to case-sensitive ignore rules', async () => {
  const { engine, storage, cleanup } = await fixture();
  try {
    engine.settings.storageRules = []; await engine.initialize();
    const config = `${engine.gitdir}/config`;
    await storage.write(config, (await storage.text(config)).replace(/^\s*ignorecase\s*=.*(?:\r?\n|$)/im, ''));
    await storage.write('.gitignore', '*.PDF\n'); await storage.write('report.pdf', 'content');
    engine.nativeHistory = { ignoreCase: async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); } } as unknown as NativeHistory;
    assert.ok((await engine.localFiles()).includes('report.pdf'));
  } finally { await cleanup(); }
});

test('unset native Git case configuration falls back to case-sensitive matching', async () => {
  const { engine, storage, cleanup } = await fixture();
  try {
    engine.settings.storageRules = []; await engine.initialize();
    const config = `${engine.gitdir}/config`;
    await storage.write(config, (await storage.text(config)).replace(/^\s*ignorecase\s*=.*(?:\r?\n|$)/im, ''));
    await storage.write('.gitignore', '*.PDF\n'); await storage.write('report.pdf', 'content');
    engine.nativeHistory = { ignoreCase: async () => undefined } as unknown as NativeHistory;
    assert.ok((await engine.localFiles()).includes('report.pdf'));
  } finally { await cleanup(); }
});

test('repository Git case setting avoids querying a missing native Git', async () => {
  const { engine, storage, cleanup } = await fixture();
  try {
    engine.settings.storageRules = []; await engine.initialize();
    await git.setConfig({ ...engine.options, path: 'core.ignorecase', value: 'true' });
    await storage.write('.gitignore', '*.PDF\n'); await storage.write('report.pdf', 'content');
    engine.nativeHistory = { ignoreCase: async () => assert.fail('native Git should not be called') } as unknown as NativeHistory;
    assert.ok(!(await engine.localFiles()).includes('report.pdf'));
  } finally { await cleanup(); }
});

test('a native Git configuration read error is reported instead of silently changing rules', async () => {
  const { engine, storage, cleanup } = await fixture();
  try {
    engine.settings.storageRules = []; await engine.initialize();
    const config = `${engine.gitdir}/config`;
    await storage.write(config, (await storage.text(config)).replace(/^\s*ignorecase\s*=.*(?:\r?\n|$)/im, ''));
    await storage.write('report.pdf', 'content');
    engine.nativeHistory = { ignoreCase: async () => { throw Object.assign(new Error('permission denied'), { code: 'EACCES' }); } } as unknown as NativeHistory;
    await assert.rejects(engine.localFiles(), /permission denied/);
  } finally { await cleanup(); }
});

test('a repository without a Git configuration does not launch native Git during initial scanning', async () => {
  const { engine, storage, cleanup } = await fixture();
  try {
    engine.settings.storageRules = []; await storage.write('report.pdf', 'content');
    engine.nativeHistory = { ignoreCase: async () => assert.fail('native Git should not be called') } as unknown as NativeHistory;
    assert.ok((await engine.localFiles()).includes('report.pdf'));
  } finally { await cleanup(); }
});

test('manual upload validation inspects only selected eligible paths and preserves rule precedence', async () => {
  const { engine, storage, cleanup } = await fixture();
  try {
    engine.settings.storageRules = [
      { id: 'skip', name: 'skip', pattern: 'skip.bin', channel: 'ignore', enabled: true },
      { id: 'manual', name: 'manual', pattern: '*.bin', channel: 'manual', enabled: true },
    ];
    for (const path of ['keep.bin', 'owned.bin', 'skip.bin', 'note.md']) await storage.write(path, 'content');
    engine.cloudOwned.add('owned.bin');
    const expected = (await engine.routingPreview()).filter(row => row.channel === 'manual' && !row.tracked);
    assert.deepEqual(await engine.routingPreview({ manualOnly: true }), expected);
    assert.deepEqual(expected.map(row => row.path), ['keep.bin', 'owned.bin']);
    storage.files = async () => { throw Error('unexpected full scan'); };
    const reads: string[] = [];
    const stat = storage.adapter.stat;
    storage.adapter.stat = async path => { reads.push(path); return stat(path); };
    const rows = await engine.routingPreview({ manualOnly: true, paths: ['keep.bin', 'keep.bin', 'owned.bin', 'note.md', '.obsidian/p.bin', 'missing.bin'] });
    assert.deepEqual(rows, expected);
    assert.equal(reads.filter(path => path === 'keep.bin').length, 1);
    assert.equal(reads.filter(path => path === 'owned.bin').length, 1);
    assert.ok(!reads.includes('note.md'));
    engine.settings.storageRules = [];
    assert.deepEqual(await engine.routingPreview({ manualOnly: true }), []);
  } finally { await cleanup(); }
});

test('manual file scanning stops after the current adapter read when cancelled', async () => {
  const { engine, storage, cleanup } = await fixture();
  try {
    engine.settings.storageRules = [{ id: 'manual', name: 'manual', pattern: '*.bin', channel: 'manual', enabled: true }];
    await storage.write('first.bin', 'content'); await storage.write('second.bin', 'content');
    const controller = new AbortController();
    const stat = storage.adapter.stat.bind(storage.adapter);
    const checked: string[] = [];
    storage.adapter.stat = async path => {
      const result = await stat(path);
      if (path.endsWith('.bin')) { checked.push(path); controller.abort(); }
      return result;
    };
    await assert.rejects(engine.routingPreview({ manualOnly: true, signal: controller.signal }), { name: 'AbortError' });
    assert.deepEqual(checked, ['first.bin']);
  } finally { await cleanup(); }
});

test('parent binding cannot initialize or mutate a separate private repository', async () => {
  const { engine, storage, cleanup } = await fixture();
  try {
    engine.settings.parentBinding = { root: 'parent', prefix: 'vault', remote: 'origin', remoteBranch: 'main' };
    await assert.rejects(engine.initialize(), /原生 Git/);
    await assert.rejects(engine.migrateTracked(['paper.pdf']), /上级仓库/);
    await assert.rejects(engine.stopTracking('paper.pdf'), /上级仓库/);
    assert.equal(await storage.adapter.exists(GITDIR), false);
    assert.equal(await storage.adapter.exists(TREE), false);
  } finally { await cleanup(); }
});

test('ordinary Git snapshot rejects an oversized file without reading its contents', async () => {
  const { engine, storage, root, cleanup } = await fixture();
  try {
    engine.settings.lfs = false;
    engine.settings.storageRules = [];
    await storage.write('large.bin', '');
    await fs.truncate(path.join(root, 'large.bin'), 100 * 1048576 + 1);
    const read = storage.adapter.readBinary;
    storage.adapter.readBinary = file => {
      assert.notEqual(file, 'large.bin', 'oversized file was read');
      return read(file);
    };
    await assert.rejects(engine.commitLocal('size check'), /超过 GitHub 普通文件上限/);
  } finally { await cleanup(); }
});

test('embedded history sizes use loose headers and report logical LFS attachment size', async () => {
  const { engine, storage, cleanup } = await fixture();
  try {
    await storage.write('folder/note.md', 'example');
    await storage.write('folder/asset.txt', `version https://git-lfs.github.com/spec/v1\noid sha256:${'1'.repeat(64)}\nsize 105906176\n`);
    await engine.commitLocal('sizes');
    const ref = (await engine.head())!;
    const blob = engine.blob;
    engine.blob = async () => { throw new Error('unexpected full Git blob lookup during size check'); };
    try {
      assert.equal(await engine.historyFileSize('HEAD', 'folder/note.md'), 7);
      assert.equal(await engine.historyFileSize(ref, 'folder/asset.txt'), 105906176);
      assert.equal(await engine.historyFileSize(ref, 'missing.md'), null);
    } finally { engine.blob = blob; }
    const hash = await git.hashBlob({ object: new TextEncoder().encode('example') });
    const object = GITDIR + '/objects/' + hash.oid.slice(0, 2) + '/' + hash.oid.slice(2);
    await storage.adapter.rename(object, object + '.held');
    assert.equal(await engine.blob(ref, 'missing.md'), null);
    await assert.rejects(engine.blob(ref, 'folder/note.md'));
    await storage.write('folder/note.md', 'current working copy');
    await assert.rejects(engine.restore(ref, 'folder/note.md'));
    assert.equal(await storage.text('folder/note.md'), 'current working copy');
  } finally { await cleanup(); }
});

test('parent history fallback reads only the bound vault subtree', async () => {
  const { engine, root, cleanup } = await fixture();
  try {
    const run = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { stdio: 'pipe', encoding: 'utf8' }).trim();
    run('init', '-b', 'main');
    await fs.writeFile(path.join(root, 'same.md'), 'outside');
    run('add', '.'); run('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'outside');
    const before = run('rev-parse', 'HEAD');
    await fs.mkdir(path.join(root, 'group/notes'), { recursive: true });
    await fs.writeFile(path.join(root, 'group/notes/same.md'), 'inside');
    run('add', '.'); run('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'inside');
    const after = run('rev-parse', 'HEAD');
    engine.settings.parentBinding = { root, prefix: 'group/notes', remote: 'origin', remoteBranch: 'main' };
    engine.parentRead = async () => ({ options: { fs: { promises: fs }, dir: root, gitdir: path.join(root, '.git') }, prefix: 'group/notes',
      history: new NativeHistory((_file, _args, _options, callback) => callback(Object.assign(new Error('Git missing'), { code: 'ENOENT' }), '', ''), root, () => '.git', undefined, 'group/notes') });
    assert.equal((await engine.commit(before)).commit.message.trim(), 'outside');
    assert.equal(new TextDecoder().decode(await engine.blob(after, 'same.md') ?? undefined), 'inside');
    assert.equal(await engine.blob(before, 'same.md'), null);
    assert.deepEqual(await engine.changedFileEntries(before, after), [
      { path: 'same.md', previousOid: null, currentOid: run('rev-parse', 'HEAD:group/notes/same.md'), kind: '新增' },
    ]);
    await fs.writeFile(path.join(root, 'same.md'), 'staged outside');
    run('add', 'same.md');
    const index = await fs.readFile(path.join(root, '.git/index'));
    await engine.storage.write('return.md', 'cloud contents');
    engine.settings.storageRules = presetRules();
    engine.cloudOwned.add('return.md');
    const snapshot = await engine.prepareCloudGitCommit('return.md', await hash(new TextEncoder().encode('cloud contents')));
    assert.equal(snapshot.head, after);
    assert.equal(run('rev-parse', 'HEAD'), after);
    assert.equal(run('show', snapshot.commit + ':group/notes/return.md'), 'cloud contents');
    assert.equal(run('show', snapshot.commit + ':same.md'), 'outside');
    assert.deepEqual(await fs.readFile(path.join(root, '.git/index')), index);
    const nativeFs = await import('node:fs');
    const gitCommand = async (args: string[], env?: { GIT_INDEX_FILE: string }) =>
      execFileSync('git', ['-C', root, ...args], { stdio: 'pipe', encoding: 'utf8', env: { ...process.env, ...env } });
    await fs.writeFile(path.join(root, 'group/notes/return.md'), 'cloud contents');
    const adopt = (verify: () => Promise<void>) => adoptParentHandoff(gitCommand, nativeFs, path, root,
      'refs/heads/main', 'group/notes/return.md', snapshot.head, snapshot.commit, verify);
    const mergeHead = path.join(root, '.git/MERGE_HEAD');
    await fs.writeFile(mergeHead, before + '\n');
    await assert.rejects(adopt(async () => assert.fail('Merge must block the handoff')), /完成当前操作/);
    await fs.unlink(mergeHead);
    await assert.rejects(adopt(async () => { throw new Error('file changed'); }), /file changed/);
    assert.equal(run('rev-parse', 'HEAD'), after);
    assert.deepEqual(await fs.readFile(path.join(root, '.git/index')), index);
    const indexPath = path.join(root, '.git/index');
    const receiptPath = indexPath + '.easynotessync-handoff.json';
    let interrupted: { index: Uint8Array; receipt: Record<string, unknown> } | undefined;
    const faultyFs = { ...nativeFs, promises: { ...nativeFs.promises, rename: async () => {
      interrupted = { index: await fs.readFile(indexPath + '.lock'), receipt: JSON.parse(await fs.readFile(receiptPath, 'utf8')) };
      throw new Error('index write failed');
    } } };
    await assert.rejects(adoptParentHandoff(gitCommand, faultyFs, path, root, 'refs/heads/main',
      'group/notes/return.md', snapshot.head, snapshot.commit, async () => {}), /index write failed/);
    assert.equal(run('rev-parse', 'HEAD'), after);
    assert.deepEqual(await fs.readFile(path.join(root, '.git/index')), index);
    const handoff = { ...snapshot, path: 'return.md', oid: await hash(new TextEncoder().encode('cloud contents')) };
    engine.parentAdoptHandoff = async (_prepared, verify) => adopt(verify);
    engine.parentCheckRemote = async () => after;
    await assert.rejects(engine.adoptPreparedParentHandoff(handoff), /尚未确认/);
    engine.parentCheckRemote = async () => snapshot.commit;
    await engine.storage.write('return.md', 'changed locally');
    await assert.rejects(engine.adoptPreparedParentHandoff(handoff), /本机文件已变化/);
    assert.equal(run('rev-parse', 'HEAD'), after);
    await engine.storage.write('return.md', 'cloud contents');
    await engine.adoptPreparedParentHandoff(handoff);
    assert.equal(run('rev-parse', 'HEAD'), snapshot.commit);
    assert.equal(await engine.containsCloudGitCommit(snapshot.commit), true);
    assert.equal(run('show', ':same.md'), 'staged outside');
    assert.equal(run('show', ':group/notes/return.md'), 'cloud contents');
    assert.equal(await fs.readFile(path.join(root, 'group/notes/return.md'), 'utf8'), 'cloud contents');
    assert.ok(interrupted);
    const exitedPid = Number(execFileSync(process.execPath, ['-p', 'process.pid'], { encoding: 'utf8' }).trim());
    await fs.writeFile(indexPath, index);
    await fs.writeFile(indexPath + '.lock', interrupted.index);
    await fs.writeFile(receiptPath, JSON.stringify({ ...interrupted.receipt, pid: exitedPid }));
    await adopt(async () => assert.fail('Recovery must not repeat the adoption'));
    assert.equal(run('rev-parse', 'HEAD'), snapshot.commit);
    assert.equal(run('show', ':same.md'), 'staged outside');
    assert.equal(run('show', ':group/notes/return.md'), 'cloud contents');
    await assert.rejects(fs.access(receiptPath), { code: 'ENOENT' });
    run('reset', '--hard', before);
    await fs.mkdir(path.join(root, 'group/notes'), { recursive: true });
    await fs.writeFile(path.join(root, 'group/notes/return.md'), 'cloud contents');
    await fs.writeFile(path.join(root, 'same.md'), 'staged on the older device');
    run('add', 'same.md');
    engine.parentAdvanceHandoffBase = async (oldHead, base) => {
      assert.equal(oldHead, before);
      assert.equal(base, after);
      run('merge', '--ff-only', base);
    };
    await engine.adoptPreparedParentHandoff({ path: handoff.path, oid: handoff.oid, commit: handoff.commit });
    assert.equal(run('rev-parse', 'HEAD'), snapshot.commit);
    assert.equal(run('show', ':same.md'), 'staged on the older device');
    assert.equal(run('show', ':group/notes/return.md'), 'cloud contents');
    const laterIndex = path.join(root, '.git', 'test-later-index');
    const alternate = { GIT_INDEX_FILE: laterIndex };
    await gitCommand(['read-tree', snapshot.commit], alternate);
    await fs.writeFile(path.join(root, 'group/notes/return.md'), 'edited on the remote');
    await gitCommand(['add', 'group/notes/return.md'], alternate);
    const laterTree = (await gitCommand(['write-tree'], alternate)).trim();
    const later = (await gitCommand(['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
      'commit-tree', laterTree, '-p', snapshot.commit, '-m', 'remote edit'])).trim();
    await fs.writeFile(path.join(root, 'group/notes/return.md'), 'cloud contents');
    engine.parentCheckRemote = async () => later;
    await assert.rejects(engine.adoptPreparedParentHandoff(handoff), /远端迁移文件已变化/);
    assert.equal(run('rev-parse', 'HEAD'), snapshot.commit);
    assert.equal(await fs.readFile(path.join(root, 'group/notes/return.md'), 'utf8'), 'cloud contents');
    run('update-ref', 'refs/heads/main', later, snapshot.commit);
    await assert.rejects(engine.adoptPreparedParentHandoff({ path: handoff.path, oid: handoff.oid, commit: handoff.commit }),
      /远端迁移文件已变化/);
  } finally { await cleanup(); }
});

test('parent binding rejects private history writes before accessing the repository', async () => {
  const { engine, root, cleanup } = await fixture();
  try {
    engine.settings.parentBinding = { root, prefix: 'notes', remote: 'origin', remoteBranch: 'main' };
    let blobReads = 0;
    engine.blob = async () => { blobReads++; return new TextEncoder().encode('parent history'); };
    await assert.rejects(engine.restore('parent-commit', 'note.md'), /上级仓库/);
    await assert.rejects(engine.commitLocal('local only'), /上级仓库/);
    engine.settings.commitTemplate = '自动标题';
    let parentMessage = '';
    engine.parentSync = async message => { parentMessage = message; return 'b'.repeat(40); };
    await engine.sync(engine.commitMessage('', '上级仓库正文'));
    assert.equal(parentMessage, '自动标题\n\n上级仓库正文');
    assert.equal(blobReads, 0);
    assert.equal((await engine.storage.json<{oid: string}>('.easy-github/remote-state.json'))?.oid, 'b'.repeat(40));
    engine.parentSync = async () => { throw new Error('push rejected'); };
    await assert.rejects(engine.sync(), /push rejected/);
    assert.equal((await engine.storage.json<{oid: string}>('.easy-github/remote-state.json'))?.oid, 'b'.repeat(40));
    assert.equal(await engine.storage.adapter.exists(GITDIR), false);
    await assert.rejects(engine.checkRemote(), /上级仓库/);
    engine.parentCheckRemote = async () => 'c'.repeat(40);
    await engine.checkRemote();
    assert.equal(await engine.storage.adapter.exists(GITDIR), false);
    const cached = await engine.storage.json<{oid: string; remoteBranch: string}>('.easy-github/remote-state.json');
    assert.equal(cached?.oid, 'c'.repeat(40));
    assert.equal(cached?.remoteBranch, 'main');
    engine.parentNeedsSync = async () => ({ changed: false, oid: 'd'.repeat(40) });
    assert.equal(await engine.needsSync(), false);
    assert.equal((await engine.storage.json<{ oid: string }>('.easy-github/remote-state.json'))?.oid, 'd'.repeat(40));
    engine.parentNeedsSync = async () => ({ changed: true });
    assert.equal(await engine.needsSync(), true);
    assert.equal((await engine.storage.json<{ oid: string }>('.easy-github/remote-state.json'))?.oid, 'd'.repeat(40));
  } finally { await cleanup(); }
});

test('archiving a private Git repo preserves notes, native Git and cloud state and releases the old transaction', async () => {
  const { storage, engine, cleanup } = await fixture();
  try {
    for (const path of [GITDIR + '/HEAD', TREE + '/note.md', '.git/HEAD', 'note.md', '.easy-github/cloud-owned.json'])
      await storage.write(path, 'original');
    await storage.atomicJson('.easy-github/transaction.json', { phase: 'apply', applied: ['note.md'] });
    await assert.rejects(engine.archivePrivateGit(async () => { throw new Error('save failed'); }), /save failed/);
    assert.equal(engine.settings.repository, 'example/notes');
    engine.settings.repositoryMode = 'existing';
    await assert.rejects(engine.archivePrivateGit(async () => {}), /没有可移除/);
    delete engine.settings.repositoryMode;
    const rename = storage.adapter.rename.bind(storage.adapter);
    storage.adapter.rename = async (from, to) => {
      if (from === GITDIR) throw new Error('repository is locked');
      await rename(from, to);
    };
    let persisted = '';
    await assert.rejects(engine.archivePrivateGit(async () => { persisted = engine.settings.repository; }), /locked/);
    assert.equal(persisted, 'example/notes');
    assert.equal(await engine.hasHistory(), true);
    assert.ok(await engine.transaction());
    storage.adapter.rename = rename;
    const backup = await engine.archivePrivateGit(async () => {});
    assert.equal(await engine.hasHistory(), false);
    assert.equal(await engine.transaction(), null);
    assert.equal(engine.settings.repository, '');
    for (const path of [backup + '/repo/HEAD', backup + '/tree/note.md', '.git/HEAD', 'note.md', '.easy-github/cloud-owned.json'])
      assert.equal(await storage.text(path), 'original');
    assert.ok(await storage.adapter.exists(backup + '/transaction.json'));
  } finally { await cleanup(); }
});

test('pausing transfers blocks the next progress checkpoint even when updates are throttled', async () => {
  const data = await fixture();
  try {
    const transfers = new Transfers(data.storage, () => {}); let started!: () => void; let proceed!: () => void; let advanced = false;
    const ready = new Promise<void>(resolve => { started = resolve; }); const gate = new Promise<void>(resolve => { proceed = resolve; });
    const task = transfers.run('test', 'attachment', 100, async progress => {
      await progress(1); started(); await gate; await progress(2); advanced = true;
    });
    await ready; transfers.pause(); proceed();
    await new Promise(resolve => setTimeout(resolve, 20)); assert.equal(advanced, false);
    transfers.resume(); await task; assert.equal(advanced, true);
  } finally { await data.cleanup(); }
});

test('stopping while a transfer checkpoint is paused ends the task cleanly', async () => {
  const data = await fixture();
  try {
    const transfers = new Transfers(data.storage, () => {}); let started!: () => void; let proceed!: () => void;
    const ready = new Promise<void>(resolve => { started = resolve; }); const gate = new Promise<void>(resolve => { proceed = resolve; });
    const task = transfers.run('test', 'attachment', 100, async progress => { await progress(1); started(); await gate; await progress(2); });
    await ready; transfers.pause(); proceed(); await new Promise(resolve => setTimeout(resolve, 10)); transfers.stop();
    await assert.rejects(task, /已卸载/);
    const rows = await transfers.list(); assert.equal(rows[0].status, '中断');
    assert.equal(rows[0].completedBytes, 1);
    assert.match(rows[0].error!, /已卸载/);
  } finally { await data.cleanup(); }
});

test('an active sync operation blocks plugin restore and stop-tracking changes', async () => {
  const data = await fixture(); let release!: () => void; let entered!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  try {
    await data.storage.write('note.md', 'keep');
    const active = data.engine.exclusive(async () => { entered(); await waiting; });
    await started;
    await assert.rejects(data.engine.restore('any', 'note.md'), /已有操作/);
    await assert.rejects(data.engine.stopTracking('note.md'), /已有操作/);
    assert.equal(await data.storage.text('note.md'), 'keep');
    release(); await active;
  } finally { release(); await data.cleanup(); }
});

test('large LFS conflict without streaming stops before reading the entire local file', async () => {
  const data = await fixture();
  try {
    const pointer = { oid: 'a'.repeat(64), size: 1024 * 1048576 }; let reads = 0;
    data.engine.transaction = async () => ({ id: 'tx', ours: null, theirs: null, base: {}, phase: 'apply', conflicts: ['large.bin'] }) as never;
    data.engine.head = async () => 'head'; data.engine.blob = async () => pointerBytes(pointer);
    const originalStat = data.storage.adapter.stat; data.storage.adapter.stat = async name => name === 'large.bin'
      ? { type: 'file', size: pointer.size, mtime: 1, ctime: 1 } : originalStat(name);
    const originalRead = data.storage.adapter.readBinary; data.storage.adapter.readBinary = async name => {
      if (name === 'large.bin') { reads++; throw new Error('whole file read'); } return originalRead(name);
    };
    await assert.rejects(data.engine.conflictVersions('large.bin'), /过大|分段/); assert.equal(reads, 0);
  } finally { await data.cleanup(); }
});

async function remoteFixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'easy-github-remote-'));
  execFileSync('git', ['init', '--bare', '--initial-branch=main', path.join(root, 'notes.git')]);
  execFileSync('git', ['-C', path.join(root, 'notes.git'), 'config', 'http.receivepack', 'true']);
  const objects = new Map<string, Uint8Array>();
  const send: Request = async (url, method = 'GET', headers = {}, body): Promise<ResponseData> => {
    if (url.startsWith('https://lfs.example/')) {
      const oid = new URL(url).pathname.slice(1);
      if (method === 'PUT') objects.set(oid, new Uint8Array(body as Uint8Array));
      return { status: method === 'GET' && !objects.has(oid) ? 404 : 200, headers: {}, body: method === 'GET' ? objects.get(oid)! : new Uint8Array() };
    }
    if (url.includes('/info/lfs/')) {
      const data = JSON.parse(body as string) as { operation: string; objects: { oid: string; size: number }[] };
      return { status: 200, headers: {}, body: new TextEncoder().encode(JSON.stringify({ objects: data.objects.map(pointer => ({ ...pointer,
        actions: data.operation === 'download' ? { download: { href: `https://lfs.example/${pointer.oid}` } }
          : objects.has(pointer.oid) ? {} : { upload: { href: `https://lfs.example/${pointer.oid}` } } })) })) };
    }
    const parsed = new URL(url);
    const data = body === undefined ? Buffer.alloc(0) : Buffer.from(body);
    const advertise = method === 'GET';
    const service = advertise ? parsed.searchParams.get('service')! : parsed.pathname.split('/').pop()!;
    assert.ok(['git-upload-pack', 'git-receive-pack'].includes(service));
    const command = service.slice(4);
    const args = [command, '--stateless-rpc', ...(advertise ? ['--advertise-refs'] : []), path.join(root, 'notes.git')];
    const output = await new Promise<Buffer>((resolve, reject) => {
      const child = spawn('git', args, { env: { ...process.env,
        GIT_PROTOCOL: headers['Git-Protocol'] || headers['git-protocol'] || '' } });
      const chunks: Buffer[] = []; const errors: Buffer[] = [];
      child.stdout.on('data', chunk => chunks.push(chunk)); child.stderr.on('data', chunk => errors.push(chunk));
      child.on('error', reject); child.on('close', code => code === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error(Buffer.concat(errors).toString())));
      child.stdin.on('error', reject); child.stdin.end(data);
    });
    const header = `# service=${service}\n`;
    const prefix = advertise ? Buffer.from(`${(Buffer.byteLength(header) + 4).toString(16).padStart(4, '0')}${header}0000`) : Buffer.alloc(0);
    return { status: 200, headers: { 'content-type': `application/x-${service}-${advertise ? 'advertisement' : 'result'}` },
      body: new Uint8Array(Buffer.concat([prefix, output])) };
  };
  return { root, send, cleanup: () => fs.rm(root, { recursive: true, force: true }) };
}

test('Git sync does not request write access when it only receives the remote version', async () => {
  const remote = await remoteFixture(), publisher = await fixture(), receiver = await fixture();
  const settings = () => ({ ...defaults, repository: 'example/notes' });
  const writer = new Engine(publisher.storage, remote.send, settings(), () => 'token');
  let writes = 0, remoteChecks = 0;
  const readOnly: Request = async (url, method, headers, body) => {
    if (url.includes('git-receive-pack')) { writes++; throw new Error('write permission denied'); }
    if (url.includes('git-upload-pack')) remoteChecks++;
    return remote.send(url, method, headers, body);
  };
  const reader = new Engine(receiver.storage, readOnly, settings(), () => 'token');
  try {
    await publisher.storage.write('note.md', 'first'); await writer.sync();
    await reader.sync();
    assert.equal(await receiver.storage.text('note.md'), 'first');
    await publisher.storage.write('note.md', 'updated'); await writer.sync();
    const update = receiver.storage.guardedUpdate.bind(receiver.storage);
    receiver.storage.guardedUpdate = async (path, ...args) => {
      if (path === 'note.md') throw new Error('interrupted local write');
      return update(path, ...args);
    };
    await assert.rejects(reader.sync(), /interrupted local write/);
    assert.equal((await reader.transaction())?.phase, 'apply');
    receiver.storage.guardedUpdate = update;
    const beforeResume = remoteChecks;
    await reader.sync();
    assert.ok(remoteChecks > beforeResume, 'resumed sync verifies the remote commit again');
    assert.equal(await receiver.storage.text('note.md'), 'updated');
    assert.equal(await reader.head(), await writer.head());
    assert.equal(await reader.transaction(), null);
    assert.equal(reader.status, '同步完成');
    await reader.sync();
    assert.equal(writes, 0);
    await receiver.storage.write('local.md', 'unpublished');
    await assert.rejects(reader.sync(), /write permission denied/);
    assert.equal(writes, 1);
    assert.notEqual(await reader.head(), await writer.head());
  } finally { await Promise.all([remote.cleanup(), publisher.cleanup(), receiver.cleanup()]); }
});

test('a shallow merge retains both parents and sync preserves an unpublished local commit', async () => {
  const remote = await remoteFixture(), device = await fixture(), other = await fixture();
  const settings = { ...defaults, repository: 'example/notes' };
  const engine = new Engine(device.storage, remote.send, { ...settings }, () => 'test');
  const peer = new Engine(other.storage, remote.send, { ...settings }, () => 'test');
  const server = path.join(remote.root, 'notes.git');
  const native = (...args: string[]) => execFileSync('git', ['--git-dir=' + path.join(device.root, GITDIR), ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  try {
    await device.storage.write('note.md', 'old'); await engine.sync('first');
    const old = (await engine.head())!;
    const onServer = (...args: string[]) => execFileSync('git', ['-C', server, '-c', 'user.name=Peer', '-c', 'user.email=peer@example.invalid', ...args], { encoding: 'utf8' }).trim();
    const tree = onServer('rev-parse', 'main^{tree}');
    const left = onServer('commit-tree', tree, '-p', old, '-m', 'left');
    const right = onServer('commit-tree', tree, '-p', old, '-m', 'right');
    const merge = onServer('commit-tree', tree, '-p', left, '-p', right, '-m', 'merge');
    onServer('update-ref', 'refs/heads/main', merge, old);
    await engine.sync();
    assert.deepEqual(await engine.previewHistoryRetention(2), { depth: 2, count: 3, hasOlder: true });
    assert.deepEqual(await engine.previewHistoryRetention(4), { depth: 3, count: 4, hasOlder: false });

    const tip = await engine.head();
    let automaticRequested = true;
    engine.nativeHistory = new NativeHistory(execFile as never, device.root, () => GITDIR, undefined, '', async () => {
      automaticRequested = false;
    });
    await assert.rejects(engine.cleanLocalHistory(2, tip!, 3, () => automaticRequested), /自动清理已取消/);
    assert.equal(native('rev-list', '--count', 'HEAD'), '4');
    assert.equal(await device.storage.adapter.exists(GITDIR + '/shallow'), false);

    engine.nativeHistory = new NativeHistory(execFile as never, device.root, () => GITDIR, undefined, '', async () => {});
    await engine.cleanLocalHistory(2, tip!, 3);
    assert.equal(native('rev-list', '--count', 'HEAD'), '3');
    assert.equal(onServer('rev-list', '--count', 'main'), '4');
    assert.equal(await device.storage.text('note.md'), 'old');
    assert.deepEqual(await engine.previewHistoryRetention(100), { depth: 2, count: 3, hasOlder: false });
    // Normal GC observes Git’s grace period for recently created objects.
    assert.equal(await engine.head(), tip);
    assert.equal((await engine.historyPage(undefined, 20, false)).entries.length, 3);
    await device.storage.write('local.md', 'from device'); await engine.commitLocal('unpublished');
    const unpublished = (await engine.head())!;
    assert.notEqual(unpublished, onServer('rev-parse', 'main'));
    await assert.rejects(engine.cleanLocalHistory(1, unpublished, 1), /请先同步/);
    await peer.sync();
    await other.storage.write('remote.md', 'from peer'); await peer.sync('peer');
    await engine.sync(); assert.equal(await device.storage.text('remote.md'), 'from peer');
    onServer('merge-base', '--is-ancestor', unpublished, 'main');
    await peer.sync(); assert.equal(await other.storage.text('local.md'), 'from device');
    execFileSync('git', ['-C', server, 'cat-file', '-e', old]);
  } finally { await device.cleanup(); await other.cleanup(); await remote.cleanup(); }
});

test('blank commit descriptions generate timestamped random titles through save and sync', async () => {
  const remote = await remoteFixture(); const local = await fixture();
  const engine = new Engine(local.storage, remote.send, { ...defaults, repository: 'example/notes' }, () => 'test');
  const format = /^easynotessync-\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}-\d{5}$/;
  try {
    await local.storage.write('note.md', 'first'); await engine.sync();
    const initial = (await engine.history())[0].commit.message.trim();
    assert.match(initial, format);
    await local.storage.write('note.md', 'second'); await engine.commitLocal('  ');
    const saved = (await engine.history())[0].commit.message.trim();
    assert.match(saved, format); assert.notEqual(saved, initial);
    await local.storage.write('note.md', 'third'); await engine.sync('  ');
    assert.match((await engine.history())[0].commit.message.trim(), format);
    await local.storage.write('note.md', 'fourth');
    assert.equal(await engine.commitLocal('手动说明'), true);
    const savedHead = await engine.head();
    assert.equal(await engine.commitLocal('下次使用'), false);
    assert.equal(await engine.head(), savedHead);
    assert.equal(engine.status, '没有需要保存的修改');
    assert.equal((await engine.history())[0].commit.message.trim(), '手动说明');
    await local.storage.write('note.md', 'body only'); await engine.commitLocal(engine.commitMessage('', '第一段\n\n第二段'));
    const [generated, ...body] = (await engine.history())[0].commit.message.trimEnd().split('\n');
    assert.match(generated, format); assert.deepEqual(body, ['', '第一段', '', '第二段']);
    await local.storage.write('note.md', 'title and body'); await engine.sync(engine.commitMessage('新标题', '正文'));
    assert.equal((await engine.history())[0].commit.message.trimEnd(), '新标题\n\n正文');
    engine.settings.commitTemplate = '备份-{rand(5)}';
    await local.storage.write('note.md', 'fifth'); await engine.commitLocal('');
    assert.match((await engine.history())[0].commit.message.trim(), /^备份-\d{5}$/);
    engine.settings.commitTemplate = '备份-{time}-{rand(6)}';
    await local.storage.write('note.md', 'sixth'); await engine.commitLocal('');
    assert.match((await engine.history())[0].commit.message.trim(), /^备份-\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}-\d{6}$/);
  } finally { await local.cleanup(); await remote.cleanup(); }
});

test('embedded sync pulls and pushes after local history is shortened and older commits are pruned', async () => {
  const remote = await remoteFixture(), first = await fixture(), second = await fixture();
  const open = (storage: Storage) => new Engine(storage, remote.send, { ...defaults, repository: 'example/notes' }, () => 'test');
  const peer = open(first.storage);
  try {
    for (const title of ['one', 'two', 'three', 'four']) {
      await first.storage.write('note.md', title);
      await peer.sync(title);
    }
    await open(second.storage).sync();
    const opts = ['--git-dir=' + path.join(second.root, GITDIR), '--work-tree=' + path.join(second.root, TREE)];
    const remoteDir = path.join(remote.root, 'notes.git');
    const oldest = execFileSync('git', [...opts, 'rev-parse', 'HEAD~3'], { encoding: 'utf8' }).trim();
    execFileSync('git', [...opts, 'fetch', '--depth=2', pathToFileURL(remoteDir).href, 'main'], { stdio: 'pipe' });
    execFileSync('git', [...opts, 'gc', '--prune=now'], { stdio: 'pipe' });
    assert.throws(() => execFileSync('git', [...opts, 'cat-file', '-e', oldest], { stdio: 'pipe' }));
    const retained = open(second.storage);
    assert.equal((await retained.historyPage(undefined, 20, false)).entries.length, 2);
    await first.storage.write('from-peer.md', 'incoming');
    await peer.sync('incoming');
    await retained.sync();
    assert.equal(await second.storage.text('from-peer.md'), 'incoming');
    await second.storage.write('from-mobile.md', 'outgoing');
    await retained.sync('outgoing');
    await peer.sync();
    assert.equal(await first.storage.text('from-mobile.md'), 'outgoing');
    assert.equal(execFileSync('git', ['--git-dir=' + remoteDir, 'rev-list', '--count', 'main'], { encoding: 'utf8' }).trim(), '6');
  } finally { await Promise.all([first.cleanup(), second.cleanup(), remote.cleanup()]); }
});

test('upload preflight visits only new linear commits and skips large ordinary Git blob contents', async () => {
  const remote = await remoteFixture(), local = await fixture();
  const engine = new Engine(local.storage, remote.send, { ...defaults, repository: 'example/notes' }, () => 'test');
  try {
    await local.storage.write('large.txt', 'z'.repeat(1048576));
    await engine.sync('base');
    await local.storage.write('note.md', 'first');
    await engine.commitLocal('first');
    const first = await engine.head();
    await local.storage.write('note.md', 'second');
    const reads: string[] = [];
    const parents = engine['commitParents'].bind(engine);
    engine['commitParents'] = async (...args) => { if (engine.phase === 'attachments') reads.push(args[0]); return parents(...args); };
    const large = await git.hashBlob({ object: 'z'.repeat(1048576) });
    const read = git.readBlob, packedRead = PackedStore.prototype.blob;
    let fullReads = 0;
    git.readBlob = async args => { if (engine.phase === 'attachments' && args.oid === large.oid) fullReads++; return read(args); };
    PackedStore.prototype.blob = async function(oid) {
      if (engine.phase === 'attachments' && oid === large.oid) fullReads++;
      return packedRead.call(this, oid);
    };
    try { await engine.sync('second'); }
    finally { git.readBlob = read; PackedStore.prototype.blob = packedRead; }
    assert.deepEqual(reads, [await engine.head(), first]);
    assert.equal(fullReads, 0);
  } finally { await local.cleanup(); await remote.cleanup(); }
});

test('mobile Git object writes publish complete bytes and can retry an interrupted append', async () => {
  const fixtureData = await fixture();
  try {
    const adapter = fixtureData.storage.adapter;
    const storage = new Storage(adapter, undefined, undefined, undefined, undefined, undefined, true);
    const object = GITDIR + '/objects/ab/' + '1'.repeat(38);
    const bytes = randomBytes(1048576 + 17);
    let fail = true;
    adapter.appendBinary = async (name, chunk) => {
      assert.ok(chunk.byteLength <= 256 * 1024);
      assert.equal(await adapter.exists(object), false);
      if (fail) throw Error('fixture interruption');
      await fs.appendFile(path.join(fixtureData.root, name), new Uint8Array(chunk));
    };
    await assert.rejects(storage.write(object, bytes), /fixture interruption/);
    assert.deepEqual((await adapter.list(GITDIR + '/objects/ab')).files, []);
    fail = false;
    await storage.write(object, bytes);
    assert.deepEqual(Buffer.from(await storage.read(object)), bytes);
    assert.deepEqual((await adapter.list(GITDIR + '/objects/ab')).files, [object]);
  } finally { await fixtureData.cleanup(); }
});

test('mobile Git detects silent truncation and leaves an incomplete new object unpublished', async () => {
  const local = await fixture();
  try {
    const adapter = local.storage.adapter;
    const storage = new Storage(adapter, undefined, undefined, undefined, undefined, undefined, true);
    const write = adapter.writeBinary;
    let attempts = 0, dropped = 1;
    adapter.writeBinary = async (path, bytes) => write(path, ++attempts <= dropped ? new ArrayBuffer(0) : bytes);
    const bytes = new Uint8Array([1, 2, 3]);
    const index = GITDIR + '/index';
    await storage.write(index, bytes);
    assert.equal(attempts, 2);
    assert.deepEqual(await storage.read(index), bytes);
    const object = GITDIR + '/objects/ab/' + '1'.repeat(38);
    attempts = 0; dropped = 5;
    await assert.rejects(storage.write(object, bytes), /Git 文件写入不完整/);
    assert.equal(attempts, 3);
    assert.deepEqual((await adapter.list(GITDIR + '/objects/ab')).files, []);
  } finally { await local.cleanup(); }
});

test('mobile snapshot keeps a truncated mirror out of Git history and retries from the vault', async () => {
  const local = await fixture();
  try {
    const adapter = local.storage.adapter;
    const storage = new Storage(adapter, undefined, undefined, undefined, undefined, undefined, true);
    const engine = new Engine(storage, async () => { throw Error('unexpected network'); }, { ...defaults, repository: 'example/notes' }, () => 'test');
    const file = '笔记.md';
    await storage.write(file, 'first');
    await engine.commitLocal('first');
    const first = await engine.head();
    await storage.write(file, '第二版');
    const write = adapter.writeBinary;
    let failures = 3;
    adapter.writeBinary = (path, bytes) => write(path, path === TREE + '/' + file && failures-- > 0 ? new ArrayBuffer(0) : bytes);
    await assert.rejects(engine.commitLocal('second'), /写入不完整/);
    assert.equal(await engine.head(), first);
    assert.equal(await storage.text(file), '第二版');
    failures = 1;
    await engine.commitLocal('retry');
    assert.equal(new TextDecoder().decode((await engine.blob((await engine.head())!, file))!), '第二版');
    await storage.write(file, '');
    await engine.commitLocal('intentionally empty');
    assert.equal((await engine.blob((await engine.head())!, file))!.length, 0);
  } finally { await local.cleanup(); }
});

test('mobile loose object reads validate ranges and retry through the adapter on a partial failure', async () => {
  const local = await fixture(), originalFetch = globalThis.fetch;
  try {
    const name = GITDIR + '/objects/ab/' + '2'.repeat(38);
    const bytes = randomBytes(4 * 1048576 + 37);
    await local.storage.write(name, bytes);
    const adapter = local.storage.adapter;
    adapter.getResourcePath = () => 'https://fixture.invalid/object';
    const read = adapter.readBinary; let fallback = 0, broken = false;
    adapter.readBinary = async path => { fallback++; return read(path); };
    globalThis.fetch = async (_url, options) => {
      const header = new Headers(options?.headers).get('range')!;
      const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(header)!;
      if (broken && +start) return new Response(null, { status: 416 });
      return new Response(bytes.subarray(+start, +end + 1), { status: 206, headers: { 'content-range': 'bytes ' + start + '-' + end + '/' + bytes.length } });
    };
    const fs = new Storage(adapter, undefined, undefined, undefined, undefined, undefined, true).fs();
    assert.deepEqual(await fs.promises.readFile(name), bytes);
    assert.equal(fallback, 0);
    broken = true;
    assert.deepEqual(await fs.promises.readFile(name), bytes);
    assert.equal(fallback, 1);
  } finally { globalThis.fetch = originalFetch; await local.cleanup(); }
});

test('repeated saves preserve unchanged private files and track edits, renames and deletions', async () => {
  const { engine, storage, cleanup } = await fixture();
  try {
    await storage.write('one.md', 'first'); await storage.write('two.md', 'other');
    await engine.commitLocal('base');
    const initial = await engine.head();
    const write = storage.adapter.writeBinary, writes: string[] = [];
    storage.adapter.writeBinary = async (path, data) => { writes.push(path); await write(path, data); };
    await engine.commitLocal('unchanged');
    assert.equal(await engine.head(), initial);
    assert.ok(!writes.includes(TREE + '/one.md') && !writes.includes(TREE + '/two.md'));
    await storage.write('one.md', 'other');
    await storage.adapter.rename('two.md', 'renamed.md');
    await engine.commitLocal('edit and rename');
    assert.equal(new TextDecoder().decode((await engine.blob((await engine.head())!, 'one.md'))!), 'other');
    assert.deepEqual(await engine.committedFiles(), ['one.md', 'renamed.md']);
    await storage.remove('one.md');
    await storage.write('one.md/inside.md', 'nested');
    await engine.commitLocal('replace file with folder');
    assert.deepEqual(await engine.committedFiles(), ['one.md/inside.md', 'renamed.md']);
  } finally { await cleanup(); }
});

test('embedded pending pages stop at the shared commit', async () => {
  const remote = await remoteFixture(), local = await fixture();
  const engine = new Engine(local.storage, remote.send, { ...defaults, repository: 'example/notes' }, () => 'test');
  try {
    await local.storage.write('note.md', 'shared'); await engine.sync('base');
    await local.storage.write('note.md', 'first'); await engine.commitLocal('first');
    const earlier = await engine.head();
    await local.storage.write('note.md', 'second'); await engine.commitLocal('second');
    const page = await engine.versionPage('outgoing', 1);
    assert.deepEqual(page.entries.map(entry => entry.oid), [await engine.head()]);
    const next = await page.nextPage!(1);
    assert.deepEqual(next.entries.map(entry => entry.oid), [earlier]);
    assert.equal(next.hasMore, false);
  } finally { await local.cleanup(); await remote.cleanup(); }
});

test('structured state counts the commit graph and remote checks preserve working notes', async () => {
  const remote = await remoteFixture(); const a = await fixture(); const b = await fixture();
  const first = new Engine(a.storage, remote.send, { ...defaults, repository: 'example/notes' }, () => 'test');
  const second = new Engine(b.storage, remote.send, { ...defaults, repository: 'example/notes' }, () => 'test');
  try {
    assert.equal((await first.state()).incoming, null);
    await a.storage.write('note.md', 'one\n\ntwo\n'); await first.sync('initial description');
    assert.equal((await first.history())[0].commit.message.trim(), 'initial description');
    await second.sync();
    await a.storage.write('note.md', 'ONE\n\ntwo\n'); await first.commitLocal('local');
    const localHead = await first.head();
    assert.equal((await first.state()).outgoing, 1);
    await b.storage.write('note.md', 'one\n\nTWO\n'); await second.sync();
    const remoteHead = await second.head();
    await first.checkRemote();
    const state = await first.state();
    assert.equal(state.outgoing, 1); assert.equal(state.incoming, 1);
    first.nativeHistory = new NativeHistory(execFile as never, a.root, () => first.gitdir);
    const desktop = await first.state(0);
    assert.deepEqual([desktop.outgoing, desktop.incoming], [1, 1]);
    first.nativeHistory = undefined;
    assert.deepEqual((await first.versionPage('outgoing')).entries.map(entry => entry.oid), [localHead]);
    assert.deepEqual((await first.versionPage('incoming')).entries.map(entry => entry.oid), [remoteHead]);
    assert.ok(state.remoteCheckedAt > 0);
    const priorTransfers = (await first.transfers.list()).length;
    await first.checkRemote();
    assert.equal((await first.transfers.list()).length, priorTransfers);
    assert.deepEqual((await first.versionPage('incoming')).entries.map(entry => entry.oid), [remoteHead]);
    assert.equal(await a.storage.text('note.md'), 'ONE\n\ntwo\n');
    await first.sync();
    const recordedTransfers = await first.transfers.list();
    assert.equal(recordedTransfers.length, priorTransfers + 1);
    assert.ok(recordedTransfers.every(row => row.channel === 'git' && row.connectionId === first.gitTransferConnectionId));
    assert.equal((await first.state()).outgoing, 0);
    assert.equal((await first.state()).incoming, 0);
    assert.equal(await a.storage.text('note.md'), 'ONE\n\nTWO\n');
    const origins = await lineHistory(first, 'note.md', 'ONE\n\nTWO\n', 0, 2);
    assert.equal(origins[0].oid, localHead); assert.equal(origins[2].oid, remoteHead);
    await a.storage.write('note.md', 'offline edit');
    const offline = new Engine(a.storage, async () => { throw new Error('offline'); }, first.settings, () => 'test');
    await assert.rejects(offline.sync(), /offline/);
    assert.equal((await offline.state()).outgoing, 1);
    assert.equal(offline.lastFailurePhase, 'fetch');
  } finally { await a.cleanup(); await b.cleanup(); await remote.cleanup(); }
});

test('unchanged ordinary files are checked without reading their historical blobs', async () => {
  const data = await fixture();
  try {
    await data.storage.write('one.md', 'first'); await data.storage.write('two.md', 'second');
    await data.engine.commitLocal('initial');
    const blob = data.engine.blob.bind(data.engine); let reads = 0;
    data.engine.blob = async (...args) => { reads++; return blob(...args); };
    assert.deepEqual(await data.engine.changes(), []); assert.equal(reads, 0);
    await data.storage.write('one.md', 'changed');
    assert.deepEqual(await data.engine.changes(), [{ path: 'one.md', kind: '修改' }]); assert.equal(reads, 0);
  } finally { await data.cleanup(); }
});

test('automatic Git checks stop reading file contents after finding one modification', async () => {
  const data = await fixture();
  try {
    await data.storage.write('a.md', 'first');
    await data.storage.write('z.md', 'last');
    await data.engine.commitLocal('initial');
    await data.storage.write('a.md', 'first change');
    await data.storage.write('z.md', 'last change');
    const read = data.storage.read.bind(data.storage);
    const bodies: string[] = [];
    data.storage.read = async path => {
      if (path === 'a.md' || path === 'z.md') bodies.push(path);
      return read(path);
    };
    assert.equal(await data.engine.needsSync(), true);
    assert.deepEqual(bodies, ['a.md']);
    assert.deepEqual((await data.engine.changes()).map(change => change.path), ['a.md', 'z.md']);
  } finally { await data.cleanup(); }
});

test('automatic Git checks detect unsaved, unpushed and remote changes without fetching packs', async () => {
  const remote = await remoteFixture(); const a = await fixture(); const b = await fixture();
  let packs = 0;
  let onRemoteResponse: (() => void) | undefined;
  const first = new Engine(a.storage, async (...args) => {
    if (args[1] === 'POST' && Buffer.from(args[3] ?? '').includes('want ')) packs++;
    const response = await remote.send(...args);
    onRemoteResponse?.();
    return response;
  }, { ...defaults, repository: 'example/notes' }, () => 'test');
  const second = new Engine(b.storage, remote.send, { ...defaults, repository: 'example/notes' }, () => 'test');
  try {
    const unchecked = await first.state(null);
    assert.equal(unchecked.remoteCheckedAt, 0);
    assert.equal(unchecked.incoming, null);
    assert.equal(await first.needsSync(), false);
    const empty = await first.state(null);
    assert.ok(empty.remoteCheckedAt > 0);
    assert.deepEqual([empty.outgoing, empty.incoming, empty.localChanges], [0, 0, null]);
    assert.equal(await first.head(), undefined);
    await a.storage.write('note.md', 'base'); await first.sync(); await second.sync();
    packs = 0; const head = await first.head();
    assert.equal(await first.needsSync(), false); assert.equal(packs, 0); assert.equal(await first.head(), head);
    const cached = await a.storage.text('.easy-github/remote-state.json');
    onRemoteResponse = () => { first.settings.repository = 'example/elsewhere'; };
    await assert.rejects(first.needsSync(), /仓库连接已变化/);
    onRemoteResponse = undefined;
    first.settings.repository = 'example/notes';
    assert.equal(await a.storage.text('.easy-github/remote-state.json'), cached);
    await a.storage.write('note.md', 'edit'); assert.equal(await first.needsSync(), true);
    await first.commitLocal('offline'); assert.equal(await first.needsSync(), true);
    await first.sync(); await second.sync();
    await b.storage.write('note.md', 'remote'); await second.sync();
    packs = 0; assert.equal(await first.needsSync(), true); assert.equal(packs, 0);
    assert.equal(await a.storage.text('note.md'), 'edit');
  } finally { await a.cleanup(); await b.cleanup(); await remote.cleanup(); }
});

test('Git and LFS prepare credentials immediately before remote operations', async () => {
  const remote = await remoteFixture(); const data = await fixture();
  let prepared = 0;
  const engine = new Engine(data.storage, remote.send, { ...defaults, repository: 'example/notes', lfsThresholdMB: 0.00001 }, () => 'token');
  engine.prepareAuth = async () => { prepared++; };
  try {
    await data.storage.write('image.png', new Uint8Array(64).fill(42));
    await engine.sync();
    assert.ok(prepared >= 3, 'fetch, LFS and push must each prepare authorization');
    prepared = 0; assert.equal(await engine.needsSync(), false); assert.equal(prepared, 1);
    engine.prepareAuth = async () => { throw new Error('reauthorization required'); };
    await assert.rejects(engine.needsSync(), /reauthorization required/);
  } finally { await data.cleanup(); await remote.cleanup(); }
});

test('five additional providers synchronize two devices with scoped Git and LFS credentials', async t => {
  for (const provider of ['codeup', 'gitlab', 'gitee', 'gitcode', 'bitbucket'] as ProviderId[]) {
    await t.test(provider, async () => {
      const remote = await remoteFixture(); const a = await fixture(); const b = await fixture();
      const settings = { ...defaults, provider, repository: provider === 'codeup' ? 'company/group/notes' : 'team/notes', gitUsername: 'clone-user', lfsThresholdMB: 0.00002 };
      const connection = remoteConnection(settings);
      const expectedAuth = `Basic ${Buffer.from(`${connection.username}:provider-token`).toString('base64')}`;
      let gitRequests = 0; let lfsRequests = 0;
      const send: Request = async (url, method, headers = {}, body) => {
        const authorization = headers.Authorization ?? headers.authorization;
        if (url.startsWith('https://lfs.example/')) {
          assert.equal(authorization, undefined);
          return remote.send(url, method, headers, body);
        }
        assert.ok(url.startsWith(connection.url + '/'), url);
        if (!authorization) return { status: 401, headers: { 'www-authenticate': 'Basic realm="Git"' }, body: new Uint8Array() };
        assert.equal(authorization, expectedAuth);
        if (url.includes('/info/lfs/')) lfsRequests++; else gitRequests++;
        return remote.send(url, method, headers, body);
      };
      const first = new Engine(a.storage, send, { ...settings }, () => 'provider-token');
      const second = new Engine(b.storage, send, { ...settings }, () => 'provider-token');
      try {
        const image = new Uint8Array(64); image.set([137, 80, 78, 71, 13, 10, 26, 10]);
        await a.storage.write('note.md', 'one\n\ntwo\n'); await a.storage.write('image.png', image);
        await first.sync(); await second.sync();
        assert.deepEqual(await b.storage.read('image.png'), image);
        await a.storage.write('note.md', 'ONE\n\ntwo\n'); await first.commitLocal('local');
        await b.storage.write('note.md', 'one\n\nTWO\n'); await second.sync();
        await first.sync(); await second.sync();
        assert.equal(await a.storage.text('note.md'), 'ONE\n\nTWO\n');
        assert.equal(await b.storage.text('note.md'), 'ONE\n\nTWO\n');
        assert.equal((await first.state()).outgoing, 0);
        assert.ok(gitRequests > 0); assert.ok(lfsRequests > 0);
      } finally { await a.cleanup(); await b.cleanup(); await remote.cleanup(); }
    });
  }
});

test('GitLab rotated device credentials authorize real Git and LFS protocol operations', async () => {
  const remote = await remoteFixture(); const a = await fixture(); const b = await fixture();
  const settings = { ...defaults, provider: 'gitlab' as const, repository: 'team/notes', lfsThresholdMB: 0.00002 };
  const connection = remoteConnection(settings); let gitRequests = 0; let lfsRequests = 0; let refreshes = 0;
  let credential: GitLabSessionData = { clientId: 'app', accessToken: 'expired', refreshToken: 'refresh', expiresAt: 1 };
  const oauth = new GitLabDeviceAuth(async (url, _method, _headers, body) => {
    assert.equal(url, 'https://gitlab.com/oauth/token');
    assert.equal(new URLSearchParams(body as string).get('refresh_token'), 'refresh'); refreshes++;
    return { status: 200, headers: {}, body: new TextEncoder().encode(JSON.stringify({ access_token: 'rotated', refresh_token: 'next', expires_in: 3600 })) };
  });
  const session = new GitLabSession(oauth, () => credential, async (next, expected) => {
    assert.deepEqual(credential, expected); credential = next;
  });
  const send: Request = async (url, method, headers = {}, body) => {
    const authorization = headers.Authorization ?? headers.authorization;
    if (url.startsWith('https://lfs.example/')) { assert.equal(authorization, undefined); return remote.send(url, method, headers, body); }
    assert.ok(url.startsWith(connection.url + '/'));
    if (!authorization) return { status: 401, headers: { 'www-authenticate': 'Basic realm="Git"' }, body: new Uint8Array() };
    assert.equal(authorization, `Basic ${Buffer.from('oauth2:rotated').toString('base64')}`);
    if (url.includes('/info/lfs/')) lfsRequests++; else gitRequests++;
    return remote.send(url, method, headers, body);
  };
  const first = new Engine(a.storage, send, { ...settings }, () => credential.accessToken);
  const second = new Engine(b.storage, send, { ...settings }, () => credential.accessToken);
  first.prepareAuth = async () => { await session.token(); }; second.prepareAuth = async () => { await session.token(); };
  try {
    const image = new Uint8Array(64).fill(42);
    await a.storage.write('note.md', 'Hello'); await a.storage.write('image.png', image);
    await first.sync(); await second.sync();
    assert.equal(await b.storage.text('note.md'), 'Hello'); assert.deepEqual(await b.storage.read('image.png'), image);
    assert.equal(refreshes, 1); assert.ok(gitRequests > 0); assert.ok(lfsRequests > 0);
  } finally { await a.cleanup(); await b.cleanup(); await remote.cleanup(); }
});

test('remote cache and existing history remain tied to their hosting platform', async () => {
  const remote = await remoteFixture(); const a = await fixture();
  const engine = new Engine(a.storage, remote.send, { ...defaults, repository: 'team/notes' }, () => 'test');
  try {
    await a.storage.write('note.md', 'base'); await engine.sync();
    assert.ok((await engine.state()).remoteCheckedAt);
    const cached = (await a.storage.json<Record<string, unknown>>('.easy-github/remote-state.json'))!;
    delete cached.url;
    delete cached.remoteBranch;
    await a.storage.atomicJson('.easy-github/remote-state.json', cached);
    assert.ok((await engine.state()).remoteCheckedAt);
    engine.settings.repositoryMode = 'existing';
    engine.settings.existingRemoteBranch = 'different-upstream';
    assert.equal((await engine.state(null)).remoteCheckedAt, 0);
    await assert.rejects(engine.versionPage('incoming'), /检查远程更新/);
    delete engine.settings.repositoryMode;
    delete engine.settings.existingRemoteBranch;
    engine.settings.provider = 'gitee'; engine.settings.gitUsername = 'writer';
    assert.equal((await engine.state()).remoteCheckedAt, 0);
    await assert.rejects(engine.versionPage('outgoing'), /检查远程更新/);
    await assert.rejects(engine.initialize(), /另一个仓库/);
  } finally { await a.cleanup(); await remote.cleanup(); }
});

test('review markers persist and invalidate when content or the saved baseline changes', async () => {
  const { engine, storage, cleanup } = await fixture();
  try {
    await storage.write('note.md', 'base'); await engine.commitLocal('base');
    await storage.write('note.md', 'review me');
    const fingerprint = await engine.changeFingerprint('note.md');
    const legacy = await engine.changeFingerprint('note.md', {}, false, true);
    await storage.atomicJson('.easy-github/reviewed.json', { 'note.md': legacy });
    assert.equal((await engine.reviewStatus(await engine.changes())).get('note.md')?.reviewed, true);
    await engine.markReviewed('note.md', legacy, false);
    await engine.markReviewed('note.md', fingerprint, true);
    assert.equal((await engine.reviewStatus(await engine.changes())).get('note.md')?.reviewed, true);
    const reopened = new Engine(storage, async () => { throw new Error('offline'); }, engine.settings, () => 'test');
    assert.equal((await reopened.reviewStatus(await reopened.changes())).get('note.md')?.reviewed, true);
    await storage.write('note.md', 'new edit');
    assert.equal((await engine.reviewStatus(await engine.changes())).get('note.md')?.reviewed, false);
    await assert.rejects(engine.markReviewed('note.md', fingerprint, true), /新修改/);
    const latest = await engine.changeFingerprint('note.md');
    await engine.markReviewed('note.md', latest, true); await engine.markReviewed('note.md', latest, false);
    assert.equal((await engine.reviewStatus(await engine.changes())).get('note.md')?.reviewed, false);
    await engine.commitLocal('save');
    await storage.write('note.md', 'review me');
    assert.notEqual(await engine.changeFingerprint('note.md'), fingerprint);
  } finally { await cleanup(); }
});

test('exclusion preview respects nested ignore rules and retains tracked files', async () => {
  const { engine, storage, cleanup } = await fixture();
  try {
    await storage.write('keep.md', 'tracked'); await engine.commitLocal('base');
    await storage.write('new.md', 'new'); await storage.write('folder/a.md', 'a');
    await storage.write('folder/.gitignore', 'a.md'); await storage.write('.obsidian/secret', 'hidden');
    const preview = await engine.exclusionPreview('/keep.md\n/new.md');
    assert.equal(preview.find(item => item.path === 'keep.md')?.excluded, false);
    assert.equal(preview.find(item => item.path === 'keep.md')?.matched, true);
    assert.equal(preview.find(item => item.path === 'new.md')?.excluded, true);
    assert.equal(preview.find(item => item.path === 'folder/a.md')?.excluded, true);
    assert.equal(preview.some(item => item.path.startsWith('.obsidian')), false);
    engine.settings.exclude = '/keep.md\n/new.md';
    assert.deepEqual((await engine.localFiles()).sort(), preview.filter(item => !item.excluded).map(item => item.path).sort());
    await storage.write('literal [1].md', 'literal'); await storage.write('literal 1.md', 'other');
    const literal = await engine.exclusionPreview(exclusionRule('literal [1].md'));
    assert.equal(literal.find(item => item.path === 'literal [1].md')?.excluded, true);
    assert.equal(literal.find(item => item.path === 'literal 1.md')?.excluded, false);
    assert.throws(() => exclusionRule('../notes'), /不安全/);
  } finally { await cleanup(); }
});

test('cancel ignore restores nested files and explains matching rules', async () => {
  const { engine, storage, cleanup } = await fixture();
  try {
    await engine.initialize();
    await storage.write('.gitignore', '/folder/\n');
    await storage.write('folder/.gitignore', '*.md\n');
    await storage.write('folder/deep/.gitignore', '*\n');
    await storage.write('folder/a.md', 'a'); await storage.write('folder/deep/b.md', 'b');
    engine.settings.exclude = '/folder/';
    const before = await engine.exclusionPreview(engine.settings.exclude);
    assert.match(before.find(item => item.path === 'folder/a.md')!.reason, /插件规则/);
    await engine.includePath('folder', true);
    const after = await engine.exclusionPreview(engine.settings.exclude);
    assert.equal(after.find(item => item.path === 'folder/a.md')!.excluded, false);
    assert.equal(after.find(item => item.path === 'folder/deep/b.md')!.excluded, false);
    await storage.write('folder/.gitignore', '*.md\n');
    const explained = await engine.exclusionPreview('');
    assert.match(explained.find(item => item.path === 'folder/a.md')!.reason, /folder\/.gitignore.*\*\.md/);
    await engine.includePath('folder/a.md', false);
    assert.ok((await engine.localFiles()).includes('folder/a.md'));
    await storage.write('.gitignore', '/folder/\n'); engine.settings.exclude = '/folder/';
    await engine.includePath('folder/a.md', false);
    const isolated = await engine.exclusionPreview(engine.settings.exclude);
    assert.equal(isolated.find(item => item.path === 'folder/a.md')!.excluded, false);
    assert.equal(isolated.find(item => item.path === 'folder/deep/b.md')!.excluded, true);
    await assert.rejects(engine.includePath('.obsidian', true), /保护/);
    const expected = await storage.read('.gitignore');
    await storage.write('.gitignore', 'new rule');
    await assert.rejects(engine.updateIgnoreFile('.gitignore', expected, 'overwrite'), /变化/);
    assert.equal(await storage.text('.gitignore'), 'new rule');
  } finally { await cleanup(); }
});

test('a newly added empty ignore file merges with newly added migration rules', async () => {
  const remote = await remoteFixture(); const a = await fixture(); const b = await fixture();
  const first = new Engine(a.storage, remote.send, { ...defaults, storageRules: [], repository: 'example/notes' }, () => 'test');
  const second = new Engine(b.storage, remote.send, { ...first.settings }, () => 'test');
  try {
    await a.storage.write('note.md', 'initial');
    await first.sync(); await second.sync();
    await b.storage.write('.gitignore', '');
    const rules = '# BEGIN easy-github routing\n/report.pdf\n# END easy-github routing\n'
      + '# BEGIN easy-github cloud paths\n# /report.pdf\n# END easy-github cloud paths\n';
    await a.storage.write('.gitignore', rules);
    await first.sync();
    await second.sync();
    assert.equal(await b.storage.text('.gitignore'), rules);
    assert.equal(await second.transaction(), null);
  } finally { await a.cleanup(); await b.cleanup(); await remote.cleanup(); }
});

test('automatically generated shared ignore changes merge without enabling content previews', async () => {
  const remote = await remoteFixture(); const a = await fixture(); const b = await fixture();
  const first = new Engine(a.storage, remote.send, { ...defaults, storageRules: [], routingIgnoreScope: 'none', repository: 'example/notes' }, () => 'test');
  const second = new Engine(b.storage, remote.send, { ...first.settings }, () => 'test');
  const initial = '# BEGIN EasyNotesSync Git allowlist\n*\n!*/\n!.gitignore\n# END EasyNotesSync Git allowlist\n'
    + '/keep-manual.pdf\n# BEGIN easy-github routing\n/report.pdf\n# END easy-github routing\n'
    + '# BEGIN easy-github cloud paths\n# /report.pdf\n# END easy-github cloud paths\n';
  const hiddenFolders = initial.replace('# END EasyNotesSync Git allowlist', '.*/\n# END EasyNotesSync Git allowlist');
  const released = hiddenFolders.split('# BEGIN easy-github routing')[0];
  try {
    await a.storage.write('.gitignore', initial);
    await first.sync(); await second.sync();
    await b.storage.write('.gitignore', hiddenFolders);
    await a.storage.write('.gitignore', released);
    await first.sync(); await second.sync();
    assert.equal(await b.storage.text('.gitignore'), released);
    assert.equal(await second.transaction(), null);

    await a.storage.write('.gitignore', released.replace('/keep-manual.pdf', '/remote-manual.pdf'));
    await b.storage.write('.gitignore', released.replace('/keep-manual.pdf', '/local-manual.pdf'));
    await first.sync();
    await assert.rejects(second.sync(), /冲突/);
    assert.deepEqual((await second.transaction())?.conflicts, ['.gitignore']);
  } finally { await a.cleanup(); await b.cleanup(); await remote.cleanup(); }
});

test('large shared ignore files merge changes to separate generated sections', async () => {
  const remote = await remoteFixture(), a = await fixture(), b = await fixture();
  const settings = { ...defaults, storageRules: [], routingIgnoreScope: 'none' as const, repository: 'example/notes' };
  const first = new Engine(a.storage, remote.send, { ...settings }, () => 'test');
  const second = new Engine(b.storage, remote.send, { ...settings }, () => 'test');
  const entries = Array.from({ length: 13000 }, (_, i) => '/attachments/' + 'synthetic-'.repeat(7) + i + '.pdf');
  const initial = ['# BEGIN EasyNotesSync Git allowlist', '*', '!*/', '!.gitignore', '# END EasyNotesSync Git allowlist',
    '/manual.pdf', '# BEGIN easy-github routing', ...entries, '/report.pdf', '# END easy-github routing',
    '# BEGIN easy-github cloud paths', '# /report.pdf', '# END easy-github cloud paths', ''].join('\n');
  const local = initial.replace('# END EasyNotesSync Git allowlist', '.*/\n# END EasyNotesSync Git allowlist');
  const unroute = (text: string) => text.replace('/report.pdf\n', '/replacement.pdf\n').replace('# /report.pdf\n', '# /replacement.pdf\n');
  try {
    assert.ok(Buffer.byteLength(initial) > 1048576);
    await a.storage.write('.gitignore', initial);
    await first.sync(); await second.sync();
    await a.storage.write('.gitignore', unroute(initial));
    await b.storage.write('.gitignore', local);
    await first.sync(); await second.sync();
    assert.equal(await b.storage.text('.gitignore') === unroute(local), true);
    assert.equal(await second.transaction(), null);
  } finally { await a.cleanup(); await b.cleanup(); await remote.cleanup(); }
});

test('stop tracking preserves local notes, propagates removal and can be reversed', async () => {
  const remote = await remoteFixture(); const a = await fixture(); const b = await fixture();
  const first = new Engine(a.storage, remote.send, { ...defaults, repository: 'example/notes' }, () => 'test');
  const second = new Engine(b.storage, remote.send, { ...defaults, repository: 'example/notes' }, () => 'test');
  try {
    await a.storage.write('private/a.md', 'a'); await a.storage.write('private/b.md', 'b');
    await first.sync(); await second.sync();
    await a.storage.write('private/a.md', 'unsaved changes');
    await first.stopTracking('private', true);
    assert.equal(await a.storage.text('private/a.md'), 'unsaved changes');
    assert.equal((await first.committedFiles()).includes('private/a.md'), false);
    assert.ok((await first.history()).some(entry => entry.commit.message.includes('停止跟踪前保存')));
    await first.sync(); await second.sync();
    assert.equal(await a.storage.text('private/a.md'), 'unsaved changes');
    assert.equal(await b.storage.text('private/a.md'), 'a');
    assert.equal(await b.storage.text('private/b.md'), 'b');
    await first.includePath('private', true); await first.sync(); await second.sync();
    assert.equal(await b.storage.text('private/a.md'), 'unsaved changes');
    await assert.rejects(first.stopTracking('.gitignore'), /保护|配置/);
    await assert.rejects(first.stopTracking('.obsidian', true), /保护|配置/);
  } finally { await a.cleanup(); await b.cleanup(); await remote.cleanup(); }
});

test('retracking a preserved file raises a conflict when its local copy was edited', async () => {
  const remote = await remoteFixture(); const a = await fixture(); const b = await fixture();
  const first = new Engine(a.storage, remote.send, { ...defaults, repository: 'example/notes' }, () => 'test');
  const second = new Engine(b.storage, remote.send, { ...defaults, repository: 'example/notes' }, () => 'test');
  try {
    await a.storage.write('file.md', 'initial'); await first.sync(); await second.sync();
    await first.stopTracking('file.md'); await first.sync(); await second.sync();
    await b.storage.write('file.md', 'local after untracking');
    await a.storage.write('file.md', 'other device version'); await first.includePath('file.md', false); await first.sync();
    await assert.rejects(second.sync(), /冲突/);
    assert.equal(await b.storage.text('file.md'), 'local after untracking');
    assert.deepEqual((await second.transaction())?.conflicts, ['file.md']);
  } finally { await a.cleanup(); await b.cleanup(); await remote.cleanup(); }
});

test('line history follows shifted lines and identifies unsaved edits', async () => {
  const { engine, storage, cleanup } = await fixture();
  try {
    await storage.write('note.md', 'a\nb\nc'); await engine.commitLocal('original');
    const original = await engine.head();
    await storage.write('note.md', 'A\ninserted\nb\nc'); await engine.commitLocal('changed');
    const changed = await engine.head();
    const origins = await lineHistory(engine, 'note.md', 'unsaved\nA\ninserted\nb\nc', 0, 4);
    assert.deepEqual(origins.map(item => item.oid), [null, changed, changed, original, original]);
    assert.equal(origins[0].author, '本机尚未保存到历史');
    await storage.write('note.md', new Uint8Array([0, 1, 2])); await engine.commitLocal('binary version');
    await storage.write('note.md', 'text again'); await engine.commitLocal('back to text');
    assert.equal((await lineHistory(engine, 'note.md', 'text again', 0, 0))[0].oid, await engine.head());
    const controller = new AbortController(); controller.abort();
    await assert.rejects(lineHistory(engine, 'note.md', 'text', 0, 0, controller.signal));
  } finally { await cleanup(); }
});

test('built-in file history pagination stays on the original head through edits and deletions', async t => {
  const { engine, storage, cleanup } = await fixture();
  try {
    for (let i = 0; i < 5; i++) {
      await storage.write('note.md', String(i));
      await engine.commitLocal('note ' + i);
      await storage.write('other.md', String(i));
      await engine.commitLocal('other ' + i);
    }
    const expected = (await git.log({ ...engine.options, filepath: 'note.md', force: true })).map(e => e.oid);
    const reads = new Set<string>();
    let objectReads = 0;
    const originalRead = storage.adapter.readBinary.bind(storage.adapter);
    storage.adapter.readBinary = async path => {
      if (/\/objects\/[0-9a-f]{2}\/[0-9a-f]{38}$/.test(path)) { reads.add(path); objectReads++; }
      return originalRead(path);
    };
    const first = await engine.historyPage('note.md', 2, false);
    const originalHead = await engine.head();
    const firstReads = new Set(reads);
    assert.ok(firstReads.size > 0);
    await storage.remove('note.md'); await engine.commitLocal('delete note');
    await storage.write('note.md', 'recreated'); await engine.commitLocal('recreate note');
    reads.clear();
    objectReads = 0;
    const nextRead = first.nextPage!(2);
    assert.equal(first.nextPage!(2), nextRead);
    const second = await nextRead;
    assert.ok([...reads].every(path => !firstReads.has(path)));
    const cachedReads = objectReads;
    objectReads = 0;
    const baseline = await git.log({ ...engine.options, ref: originalHead!, filepath: 'note.md', depth: 5, force: true });
    assert.deepEqual(second.entries.map(e => e.oid), baseline.slice(2, 4).map(e => e.oid));
    assert.ok(cachedReads < objectReads);
    t.diagnostic(`Second page loose-object reads: ${cachedReads} cached, ${objectReads} uncached`);
    const third = await second.nextPage!(2);
    assert.deepEqual([...first.entries, ...second.entries, ...third.entries].map(e => e.oid), expected);
    assert.equal(third.hasMore, false);
    const afterRecreate = await engine.historyPage('note.md', 2, false);
    assert.equal(afterRecreate.entries[0].commit.message.trim(), 'recreate note');
    const all = [...afterRecreate.entries];
    let page = afterRecreate;
    while (page.hasMore) {
      page = await page.nextPage!(2);
      all.push(...page.entries);
    }
    assert.deepEqual(all.map(e => e.oid), (await git.log({ ...engine.options, filepath: 'note.md', force: true })).map(e => e.oid));
  } finally { await cleanup(); }
});

test('abandoning built-in file history stops object reads and allows a fresh request', async () => {
  const { engine, storage, cleanup } = await fixture();
  try {
    for (let i = 0; i < 4; i++) {
      await storage.write('note.md', String(i));
      await engine.commitLocal('note ' + i);
    }
    const read = storage.adapter.readBinary.bind(storage.adapter);
    let controller = new AbortController(), reads = 0, cancelOnRead = true;
    storage.adapter.readBinary = async path => {
      if (/\/objects\/[0-9a-f]{2}\/[0-9a-f]{38}$/.test(path)) {
        reads++;
        if (cancelOnRead) controller.abort();
      }
      return read(path);
    };
    await assert.rejects(engine.historyPage('note.md', 1, false, controller.signal), { name: 'AbortError' });
    assert.equal(reads, 1);
    cancelOnRead = false;
    const first = await engine.historyPage('note.md', 1, false);
    assert.equal(first.entries[0].commit.message.trim(), 'note 3');
    controller = new AbortController();
    reads = 0;
    cancelOnRead = true;
    await assert.rejects(first.nextPage!(1, controller.signal), { name: 'AbortError' });
    assert.equal(reads, 1);
    cancelOnRead = false;
    const second = await first.nextPage!(1);
    assert.equal(second.entries[0].commit.message.trim(), 'note 2');
  } finally { await cleanup(); }
});

test('history pagination, parent comparison and deleted file recovery preserve versions', async () => {
  const { engine, storage, cleanup } = await fixture();
  try {
    for (let index = 0; index < 52; index++) {
      await storage.write('note.md', `version ${index}`);
      await engine.commitLocal(`version ${index}`);
    }
    const page = await engine.historyPage('note.md');
    assert.equal(page.entries.length, 50); assert.equal(page.hasMore, true);
    const full = await engine.historyPage('note.md', 100);
    assert.equal(full.entries.length, 52); assert.equal(full.hasMore, false);
    const latest = page.entries[0];
    const comparison = await engine.comparison('note.md', latest.commit.parent[0], latest.oid);
    assert.ok(comparison);
    assert.equal(new TextDecoder().decode(comparison.previous!), 'version 50');
    assert.equal(new TextDecoder().decode(comparison.current!), 'version 51');
    await storage.remove('note.md'); await engine.commitLocal('delete');
    const deletion = (await engine.history())[0];
    assert.deepEqual(await engine.changedFiles(deletion.commit.parent[0], deletion.oid), ['note.md']);
    await engine.restore(deletion.commit.parent[0], 'note.md');
    assert.equal(await storage.text('note.md'), 'version 51');
  } finally { await cleanup(); }
});

test('exact Git exclusions distinguish leading spaces and preserve escaped trailing spaces on append', async () => {
  const { engine, storage, root, cleanup } = await fixture();
  try {
    execFileSync('git', ['init', '-q', root]);
    const check = (file: string) => spawnSync('git', ['-C', root, 'check-ignore', '--no-index', '-q', '--', file]).status;
    await storage.write('.gitignore', exclusionRule(' note.md') + '\r\n/archived\\ \r\n');
    assert.equal(check(' note.md'), 0);
    assert.equal(check('note.md'), 1);
    assert.throws(() => exclusionRule('   '));
    assert.throws(() => exclusionRule('note.md\n'));
    await engine.includePath('other.md', false, 'git');
    assert.ok((await storage.text('.gitignore')).startsWith('/\\ note.md\r\n/archived\\ \r\n'));
  } finally { await cleanup(); }
});

test('unreadable recovery journals never silently roll back to an older transaction', async () => {
  const { storage, cleanup } = await fixture();
  try {
    const journal = '.easy-github/transaction.json';
    await storage.write(journal, '{"step":1}');
    await storage.write(journal + '.tmp', '{"step":2}');
    const read = storage.adapter.readBinary;
    storage.adapter.readBinary = async file => {
      if (file === journal + '.tmp') throw Object.assign(new Error('read failed'), { code: 'EIO' });
      return read(file);
    };
    await assert.rejects(storage.json(journal), { code: 'EIO' });
    storage.adapter.readBinary = read;
    assert.deepEqual(await storage.json(journal), { step: 2 });
    await storage.write(journal + '.tmp', '{"step":');
    assert.deepEqual(await storage.json(journal), { step: 1 });
  } finally { await cleanup(); }
});

test('sync logs recover healthy entries alongside malformed records and accept new saves', async () => {
  const { storage, cleanup } = await fixture();
  try {
    const file = '.easy-github/sync-records.json';
    const records = new SyncRecords(storage);
    const row = { id: 'keep', startedAt: 5, finishedAt: 6, result: 'success', phase: 'idle', message: 'done' } as const;
    await storage.atomicJson(file, [null, row, { ...row, message: {} }, { ...row, path: 7 }]);
    assert.deepEqual(await records.read(), [row]);
    await records.save({ ...row, id: 'new' });
    assert.deepEqual((await records.read()).map(item => item.id), ['new', 'keep']);
  } finally { await cleanup(); }
});

test('broken sync log JSON is kept separately and no longer prevents writing the next record', async () => {
  const { storage, cleanup } = await fixture();
  try {
    const file = '.easy-github/sync-records.json';
    const records = new SyncRecords(storage);
    await storage.write(file, '[{"unfinished":');
    await records.recover();
    await records.save({ id: 'new', startedAt: 1, finishedAt: 2, result: 'success', phase: 'idle', message: 'done' });
    const backup = (await storage.adapter.list('.easy-github')).files.find(path => path.startsWith(file + '.damaged-'));
    assert.ok(backup);
    assert.equal(await storage.text(backup), '[{"unfinished":');
    assert.equal((await new SyncRecords(storage).read())[0].id, 'new');
  } finally { await cleanup(); }
});

test('malformed transfer rows do not hide completed files or block the next upload', async () => {
  const { storage, cleanup } = await fixture();
  try {
    const row = { id: 'ok', connection: 'cloud', path: 'old.md', size: 2, status: '完成', startedAt: 1 };
    await storage.atomicJson('.easy-github/transfers.json', [null, row, { ...row, path: 42 }, { ...row, error: true }]);
    const transfers = new Transfers(storage, () => {});
    assert.deepEqual(await transfers.list(), [row]);
    await transfers.run('cloud', 'new.md', 1, async () => {});
    assert.deepEqual((await transfers.list()).map(item => item.path), ['new.md', 'old.md']);
  } finally { await cleanup(); }
});

test('diagnostics hide quoted provider fields and refresh tokens before saving', async () => {
  const { storage, cleanup } = await fixture();
  try {
    const records = new SyncRecords(storage);
    const message = JSON.stringify({ access_token: 'sample "escaped" credential', refreshToken: 'sample2', message: 'retry later' });
    await records.save({ id: 'error', startedAt: 1, finishedAt: 2, phase: 'push', result: 'failure',
      operation: 'refresh_token=temporary-value', message });
    const text = await storage.text('.easy-github/sync-records.json');
    assert.doesNotMatch(text, /sample|escaped|credential|temporary-value/);
    assert.match(text, /retry later/);
    assert.equal(redact('tokenizer.md'), 'tokenizer.md');
  } finally { await cleanup(); }
});

test('sync diagnostics retain twenty entries, redact secrets and recover interrupted runs', async () => {
  const { storage, cleanup } = await fixture();
  try {
    const records = new SyncRecords(storage);
    const secrets = 'Bearer abc123 password=hunter2 github_pat_secret https://storage.example/a?sig=private';
    for (let index = 0; index < 21; index++) await records.save({ id: String(index), startedAt: index, finishedAt: index,
      result: 'failure', phase: 'push', message: secrets });
    assert.equal((await records.read()).length, 20);
    const raw = await storage.text('.easy-github/sync-records.json');
    for (const secret of ['abc123', 'hunter2', 'github_pat_secret', 'sig=private']) assert.equal(raw.includes(secret), false);
    await records.save({ id: 'unfinished', startedAt: 22, finishedAt: 0, result: 'running', phase: 'fetch', message: 'started' });
    await records.recover(); assert.equal((await records.read())[0].result, 'interrupted');
    assert.equal(redact('-----BEGIN OPENSSH PRIVATE KEY-----\nsecret\n-----END OPENSSH PRIVATE KEY-----').includes('secret'), false);
    assert.equal(redact('provider said arbitrary-secret-value', ['arbitrary-secret-value']).includes('arbitrary-secret-value'), false);
    let credentialReads = 0;
    const scoped = new SyncRecords(storage, () => { credentialReads++; return ['unlabelled-platform-secret']; });
    await scoped.save({ id: 'provider-error', startedAt: 23, finishedAt: 23, result: 'failure', phase: 'fetch', message: 'server echoed unlabelled-platform-secret' });
    assert.equal((await storage.text('.easy-github/sync-records.json')).includes('unlabelled-platform-secret'), false);
    credentialReads = 0;
    assert.equal((await scoped.read())[0].message, 'server echoed [已隐藏凭据]');
    assert.equal(credentialReads, 1);
    let reads = 0;
    const read = scoped.read.bind(scoped);
    scoped.read = async () => { reads++; return read(); };
    const [first, second] = await Promise.all([scoped.previewRecords(), scoped.previewRecords()]);
    first[0].message = 'edited locally';
    assert.notEqual(second[0].message, first[0].message);
    assert.equal(reads, 1);
    await scoped.previewRecords(true);
    assert.equal(reads, 2);
    await scoped.save({ ...second[0], id: 'new-record' });
    assert.equal((await scoped.previewRecords())[0].id, 'new-record');
  } finally { await cleanup(); }
});

test('unsaved sync diagnostics replace the running record and can be written later', async () => {
  const { storage, cleanup } = await fixture();
  try {
    const records = new SyncRecords(storage);
    const started = { id: 'same-sync', startedAt: 1, finishedAt: 0, result: 'running', phase: 'prepare', message: 'starting' } as const;
    await records.save(started);
    assert.equal((await records.previewRecords())[0].result, 'running');
    const atomic = storage.atomicJson.bind(storage);
    storage.atomicJson = async () => { throw new Error('disk write failed'); };
    const finished = { ...started, finishedAt: 2, result: 'success', phase: 'idle', message: 'done' } as const;
    await assert.rejects(records.save(finished), /disk write failed/);
    assert.deepEqual(await records.previewRecords(), [finished]);
    assert.deepEqual(await new SyncRecords(storage).read(), [started]);
    const second = { ...finished, id: 'second-sync', startedAt: 3, finishedAt: 4, result: 'failure', message: 'network unavailable' } as const;
    await assert.rejects(records.save(second), /disk write failed/);
    storage.atomicJson = atomic;
    await Promise.all([records.retryPending(), records.retryPending()]);
    assert.deepEqual(await new SyncRecords(storage).read(), [second, finished]);
  } finally { await cleanup(); }
});

test('end-to-end HTTP sync across two devices, merge, conflict resolution and deletion', async () => {
  const remote = await remoteFixture(); const a = await fixture(); const b = await fixture();
  const first = new Engine(a.storage, remote.send, { ...defaults, repository: 'example/notes', lfs: false }, () => 'test');
  const second = new Engine(b.storage, remote.send, { ...defaults, repository: 'example/notes', lfs: false }, () => 'test');
  try {
    await a.storage.write('note.md', 'one\n\ntwo\n\nthree\n'); await first.sync();
    await second.sync();
    assert.equal(await b.storage.text('note.md'), 'one\n\ntwo\n\nthree\n');
    await a.storage.write('note.md', 'ONE\n\ntwo\n\nthree\n');
    await b.storage.write('note.md', 'one\n\ntwo\n\nTHREE\n');
    await first.sync(); await second.sync(); await first.sync();
    assert.equal(await a.storage.text('note.md'), 'ONE\n\ntwo\n\nTHREE\n');
    assert.equal(await b.storage.text('note.md'), 'ONE\n\ntwo\n\nTHREE\n');
    await a.storage.write('note.md', 'AAA\n\ntwo\n\nTHREE\n'); await first.sync();
    await b.storage.write('note.md', 'BBB\n\ntwo\n\nTHREE\n');
    await assert.rejects(second.sync(), /双方修改/);
    assert.equal(await b.storage.text('note.md'), 'BBB\n\ntwo\n\nTHREE\n');
    await second.resolve('note.md', 'edit', 'MERGED\n\ntwo\n\nTHREE\n');
    await second.sync(); await first.sync();
    assert.equal(await a.storage.text('note.md'), 'MERGED\n\ntwo\n\nTHREE\n');
    await a.storage.remove('note.md'); await first.sync(); await second.sync();
    assert.equal(await b.storage.adapter.exists('note.md'), false);
    const head = await first.head(); await first.sync();
    assert.equal(await first.head(), head);
  } finally { await a.cleanup(); await b.cleanup(); await remote.cleanup(); }
});

test('resolving a note conflict preserves independent remote additions and deletions', async () => {
  const remote = await remoteFixture(); const a = await fixture(); const b = await fixture();
  const settings = { ...defaults, repository: 'example/notes' };
  const first = new Engine(a.storage, remote.send, { ...settings }, () => 'test');
  const second = new Engine(b.storage, remote.send, { ...settings }, () => 'test');
  try {
    await a.storage.write('conflict.md', 'original');
    await a.storage.write('old.md', 'remove me');
    await first.sync(); await second.sync();
    await a.storage.remove('old.md');
    await a.storage.write('new.md', 'remote addition');
    await a.storage.write('conflict.md', 'remote edit');
    await first.sync();
    await b.storage.write('conflict.md', 'local edit');
    await assert.rejects(second.sync(), /双方修改/);
    await second.resolve('conflict.md', 'local');
    await second.sync();
    assert.deepEqual((await second.committedFiles()).sort(), ['conflict.md', 'new.md']);
    assert.equal(await b.storage.text('new.md'), 'remote addition');
    assert.equal(await b.storage.adapter.exists('old.md'), false);
    assert.equal(await b.storage.text('conflict.md'), 'local edit');
  } finally { await a.cleanup(); await b.cleanup(); await remote.cleanup(); }
});

test('mobile attachment pause is persisted as a Git conflict and local choice can continue', async () => {
  const remote = await remoteFixture(); const a = await fixture(); const b = await fixture();
  const settings = { ...defaults, repository: 'example/notes', lfs: false };
  const first = new Engine(a.storage, remote.send, { ...settings }, () => 'test');
  let second = new Engine(b.storage, remote.send, { ...settings }, () => 'test');
  try {
    await a.storage.write('image.png', new Uint8Array([1, 2])); await first.sync(); await second.sync();
    const mobile = new Storage(b.storage.adapter, async (name, before, after) => {
      if (name === 'image.png') throw new MobileAttachmentDecision({ path: name, beforeSize: before?.length ?? null,
        afterSize: after?.length ?? null, downloadedPath: null });
      return b.storage.guardedUpdate(name, before, after);
    });
    second = new Engine(mobile, remote.send, { ...settings }, () => 'test');
    await a.storage.write('image.png', new Uint8Array([3, 4])); await first.sync();
    await assert.rejects(second.sync(), /冲突/);
    assert.deepEqual([...await b.storage.read('image.png')], [1, 2]);
    assert.deepEqual((await second.transaction())?.conflicts, ['image.png']);
    await second.resolve('image.png', 'local'); await second.sync(); await first.sync();
    assert.deepEqual([...await a.storage.read('image.png')], [1, 2]);
  } finally { await a.cleanup(); await b.cleanup(); await remote.cleanup(); }
});

test('manually installed Git attachment can be accepted without another unsafe write', async () => {
  const remote = await remoteFixture(); const a = await fixture(); const b = await fixture();
  const settings = { ...defaults, repository: 'example/notes', lfs: false };
  const first = new Engine(a.storage, remote.send, { ...settings }, () => 'test');
  let second = new Engine(b.storage, remote.send, { ...settings }, () => 'test');
  try {
    await a.storage.write('image.png', new Uint8Array([1, 2])); await first.sync(); await second.sync();
    const mobile = new Storage(b.storage.adapter, async (name, before, after) => {
      if (name === 'image.png') throw new MobileAttachmentDecision({ path: name, beforeSize: before?.length ?? null,
        afterSize: after?.length ?? null, downloadedPath: null });
      return b.storage.guardedUpdate(name, before, after);
    });
    second = new Engine(mobile, remote.send, { ...settings }, () => 'test');
    await a.storage.write('image.png', new Uint8Array([3, 4])); await first.sync();
    await assert.rejects(second.sync(), /冲突/);
    await b.storage.write('image.png', new Uint8Array([3, 4]));
    await second.resolve('image.png', 'remote'); await second.sync();
    assert.deepEqual([...await b.storage.read('image.png')], [3, 4]);
  } finally { await a.cleanup(); await b.cleanup(); await remote.cleanup(); }
});

test('first import protects same-name local notes, preserves local-only files and remote device settings', async () => {
  const remote = await remoteFixture(); const a = await fixture(); const b = await fixture();
  const first = new Engine(a.storage, remote.send, { ...defaults, repository: 'example/notes', lfs: false }, () => 'test');
  const second = new Engine(b.storage, remote.send, { ...defaults, repository: 'example/notes', lfs: false }, () => 'test');
  try {
    await a.storage.write('same.md', 'remote'); await first.sync();
    // Simulate a repository created by another Git client with tracked Obsidian settings.
    await a.storage.write(`${TREE}/.obsidian/app.json`, '{"remote":true}');
    await git.add({ ...first.options, filepath: '.obsidian/app.json' });
    await git.commit({ ...first.options, author: first.author, message: 'device settings' });
    await first.sync();
    await b.storage.write('same.md', 'local'); await b.storage.write('local-only.md', 'keep');
    await b.storage.write('.obsidian/app.json', '{"local":true}');
    await assert.rejects(second.sync(), /本地内容/);
    assert.equal(await b.storage.text('same.md'), 'local');
    await second.resolve('same.md', 'local'); await second.sync(); await first.sync();
    assert.equal(await a.storage.text('same.md'), 'local');
    assert.equal(await a.storage.text('local-only.md'), 'keep');
    assert.equal(await b.storage.text('.obsidian/app.json'), '{"local":true}');
    assert.ok((await second.committedFiles()).includes('.obsidian/app.json'));
  } finally { await a.cleanup(); await b.cleanup(); await remote.cleanup(); }
});

test('end-to-end LFS hydrates images on second device and uploads historical local attachments', async () => {
  const remote = await remoteFixture(); const a = await fixture(); const b = await fixture();
  const settings = { ...defaults, repository: 'example/notes', lfsThresholdMB: 0.001 };
  const first = new Engine(a.storage, remote.send, { ...settings }, () => 'test');
  const second = new Engine(b.storage, remote.send, { ...settings }, () => 'test');
  try {
    const image = crypto.getRandomValues(new Uint8Array(8192));
    await a.storage.write('图片/with space.png', image); await first.commitLocal('first image');
    const firstVersion = (await first.head())!;
    await a.storage.write('图片/with space.png', new Uint8Array([1, 2, 3])); await first.commitLocal('small replacement');
    await first.sync(); await second.sync();
    assert.deepEqual(await b.storage.read('图片/with space.png'), new Uint8Array([1, 2, 3]));
    await second.restore(firstVersion, '图片/with space.png');
    assert.deepEqual(await b.storage.read('图片/with space.png'), image);
    await second.sync(); await first.sync();
    assert.deepEqual(await a.storage.read('图片/with space.png'), image);
    assert.deepEqual(await first.changes(), []);
  } finally { await a.cleanup(); await b.cleanup(); await remote.cleanup(); }
});

test('packed range reader participates in real Git and LFS synchronization', async () => {
  const remote = await remoteFixture(); const data = await fixture(); const originalFetch = globalThis.fetch;
  try {
    const engine = new Engine(data.storage, remote.send, { ...defaults, repository: 'example/notes', lfsThresholdMB: 0.001 }, () => 'test');
    await data.storage.write('attachment.bin', crypto.getRandomValues(new Uint8Array(8192))); await engine.commitLocal('attachment');
    const previous = (await engine.head())!;
    await data.storage.write('note.md', 'another commit'); await engine.commitLocal('note');
    const current = (await engine.head())!;
    execFileSync('git', [`--git-dir=${path.join(data.root, GITDIR)}`, `--work-tree=${path.join(data.root, TREE)}`, 'repack', '-ad'], { stdio: 'pipe' });
    const expectedHistory = await engine.historyPage(undefined, 50, false);
    data.storage.adapter.getResourcePath = name => `https://local.invalid/${name}`;
    let ranges = 0;
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const requested = /^bytes=(\d+)-(\d+)$/.exec(new Headers(init?.headers).get('range') ?? '');
      if (!requested) throw new Error('missing range');
      const start = Number(requested[1]), end = Number(requested[2]);
      const file = path.join(data.root, new URL(String(url)).pathname.slice(1));
      const contents = await fs.readFile(file); ranges++;
      return new Response(contents.subarray(start, end + 1), { status: 206, headers: { 'content-range': `bytes ${start}-${end}/${contents.length}` } });
    }) as typeof fetch;
    const readBinary = data.storage.adapter.readBinary;
    data.storage.adapter.readBinary = async name => {
      if (name.endsWith('.pack')) throw new Error('unexpected full pack read during status scan');
      return readBinary(name);
    };
    assert.deepEqual(await engine.changes(), []);
    assert.deepEqual(await engine.changedFiles(previous, current), ['note.md']);
    assert.deepEqual(await engine.changedFiles(previous, 'HEAD'), ['note.md']);
    assert.deepEqual((await engine.committedFiles()).sort(), ['.gitattributes', 'attachment.bin', 'note.md']);
    const fastHistory = await engine.historyPage(undefined, 50, false);
    assert.deepEqual(fastHistory, expectedHistory);
    let wholePacks = 0;
    let pathLookupsDuringApply = 0;
    const readBlob = engine.blob.bind(engine);
    engine.blob = async (...args) => {
      if (engine.phase === 'apply') pathLookupsDuringApply++;
      return readBlob(...args);
    };
    data.storage.adapter.readBinary = async name => {
      if (name.endsWith('.pack') && ['merge', 'apply', 'attachments'].includes(engine.phase)) wholePacks++;
      return readBinary(name);
    };
    await engine.sync();
    assert.equal(wholePacks, 0);
    assert.equal(pathLookupsDuringApply, 0);
    assert.ok(ranges > 2, 'sync should read packed objects through ranges');
    assert.equal(await data.storage.text('note.md'), 'another commit');
    assert.ok(execFileSync('git', ['-C', path.join(remote.root, 'notes.git'), 'rev-parse', '--verify', 'refs/heads/main'], { encoding: 'utf8' }).trim());
  } finally { globalThis.fetch = originalFetch; await data.cleanup(); await remote.cleanup(); }
});

test('tracked file lists reuse the current commit and refresh after a new commit', async () => {
  const data = await fixture();
  try {
    await data.storage.write('one.md', 'one'); await data.engine.commitLocal('one');
    let calls = 0;
    const native = { trackedPaths: async () => { calls++; return ['one.md']; } };
    data.engine.nativeHistory = native as never;
    const first = await data.engine.committedFiles(); first.push('not-tracked');
    assert.deepEqual(await data.engine.committedFiles(), ['one.md']); assert.equal(calls, 1);
    data.engine.nativeHistory = undefined;
    await data.storage.write('two.md', 'two'); await data.engine.commitLocal('two');
    data.engine.nativeHistory = native as never;
    await data.engine.committedFiles(); assert.equal(calls, 2);
  } finally { await data.cleanup(); }
});

test('a resource without range support does not rewrite an unchanged Git worktree file', async () => {
  const data = await fixture();
  const originalFetch = globalThis.fetch;
  try {
    const file = 'asset.bin';
    const content = randomBytes(1048576);
    await data.storage.write(file, content);
    assert.equal(await data.engine.commitLocal('initial'), true);
    data.storage.adapter.getResourcePath = name => 'https://local.invalid/' + name;
    globalThis.fetch = async () => new Response(new Uint8Array(content), { status: 200 });
    const write = data.storage.write.bind(data.storage);
    let writes = 0;
    data.storage.write = async (name, bytes) => {
      if (name === `${TREE}/${file}`) writes++;
      await write(name, bytes);
    };
    assert.equal(await data.engine.commitLocal('unchanged'), false);
    assert.equal(writes, 0);
    const changed = Buffer.from(content);
    changed[0] ^= 1;
    await data.storage.write(file, changed);
    assert.equal(await data.engine.commitLocal('same size edit'), true);
    assert.equal(writes, 1);
  } finally { globalThis.fetch = originalFetch; await data.cleanup(); }
});

test('packed history reads a small fraction of a large pack and preserves commit metadata', async t => {
  const data = await fixture(); const originalFetch = globalThis.fetch;
  try {
    await data.storage.write('large.bin', randomBytes(12 * 1048576)); await data.engine.commitLocal('large');
    await data.storage.write('note.md', 'small'); await data.engine.commitLocal('note');
    execFileSync('git', [`--git-dir=${path.join(data.root, GITDIR)}`, `--work-tree=${path.join(data.root, TREE)}`, 'repack', '-ad'], { stdio: 'pipe' });
    const expected = await data.engine.historyPage(undefined, 50, false);
    data.storage.adapter.getResourcePath = name => `https://local.invalid/${name}`;
    let packBytes = 0; let packSize = 0;
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const match = /^bytes=(\d+)-(\d+)$/.exec(new Headers(init?.headers).get('range') ?? '');
      if (!match) throw new Error('missing range');
      const start = Number(match[1]), end = Number(match[2]);
      const filename = path.join(data.root, new URL(String(url)).pathname.slice(1));
      const file = await fs.open(filename, 'r');
      try {
        const size = (await file.stat()).size, bytes = Buffer.alloc(end - start + 1);
        const result = await file.read(bytes, 0, bytes.length, start);
        if (filename.endsWith('.pack')) { packBytes += result.bytesRead; packSize = size; }
        return new Response(bytes.subarray(0, result.bytesRead), { status: 206, headers: { 'content-range': `bytes ${start}-${end}/${size}` } });
      } finally { await file.close(); }
    }) as typeof fetch;
    const readBinary = data.storage.adapter.readBinary;
    data.storage.adapter.readBinary = async name => { if (name.endsWith('.pack')) throw new Error('full pack read'); return readBinary(name); };
    assert.deepEqual(await data.engine.historyPage(undefined, 50, false), expected);
    assert.ok(packSize > 10 * 1048576);
    assert.ok(packBytes < packSize / 4, `read ${packBytes} bytes of ${packSize}`);
    t.diagnostic(`Repository history read ${packBytes} of ${packSize} pack bytes`);
    packBytes = 0;
    const note = await data.engine.historyPage('note.md', 20, false);
    assert.deepEqual(note.entries.map(entry => entry.commit.message.trim()), ['note']);
    assert.ok(packBytes > 0 && packBytes < packSize / 4);
    t.diagnostic(`Single-file history read ${packBytes} of ${packSize} pack bytes`);
  } finally { globalThis.fetch = originalFetch; await data.cleanup(); }
});

test('single-file history paginates a packed repository containing an unrelated attachment', async t => {
  const data = await fixture();
  const originalFetch = globalThis.fetch;
  try {
    await data.storage.write('attachment.bin', randomBytes(256 * 1024));
    for (let i = 0; i < 5; i++) {
      await data.storage.write('note.md', String(i));
      await data.engine.commitLocal('revision ' + i);
    }
    execFileSync('git', [`--git-dir=${path.join(data.root, GITDIR)}`, 'repack', '-ad']);
    const readBinary = data.storage.adapter.readBinary;
    let bytes = 0;
    data.storage.adapter.readBinary = async name => {
      const result = await readBinary(name);
      if (name.endsWith('.pack')) bytes += result.byteLength;
      return result;
    };
    const first = await data.engine.historyPage('note.md', 2, false);
    const firstBytes = bytes;
    bytes = 0;
    const second = await first.nextPage!(2);
    assert.deepEqual([...first.entries, ...second.entries].map(entry => entry.commit.message.trim()),
      ['revision 4', 'revision 3', 'revision 2', 'revision 1']);
    t.diagnostic(`Pack bytes read through the storage adapter: first page ${firstBytes}, second page ${bytes}`);
    assert.ok(firstBytes > 256 * 1024);
    assert.equal(bytes, 0);
    let probes = 0;
    data.storage.adapter.getResourcePath = name => `https://local.invalid/${name}`;
    globalThis.fetch = async () => {
      probes++;
      return new Response('range unavailable', { status: 200 });
    };
    const fallback = await data.engine.historyPage('note.md', 2, false);
    assert.deepEqual(fallback.entries, first.entries);
    assert.deepEqual((await fallback.nextPage!(2)).entries, second.entries);
    assert.equal(probes, 1);
    assert.equal(bytes, firstBytes);
  } finally { globalThis.fetch = originalFetch; await data.cleanup(); }
});

test('packed merge history matches Git traversal without loading the whole pack', async () => {
  const data = await fixture(); const originalFetch = globalThis.fetch;
  try {
    await data.storage.write('base.md', 'base'); await data.engine.commitLocal('base');
    const args = [`--git-dir=${path.join(data.root, GITDIR)}`, `--work-tree=${path.join(data.root, TREE)}`];
    const run = (...commands: string[]) => execFileSync('git', [...args, ...commands], { stdio: 'pipe' });
    const branch = (await data.engine.settings.branch) || 'main';
    run('checkout', '-b', 'feature');
    await fs.writeFile(path.join(data.root, TREE, 'feature.md'), 'feature'); run('add', 'feature.md');
    run('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'feature');
    await fs.writeFile(path.join(data.root, TREE, 'feature.md'), 'updated on feature');
    run('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-am', 'edit feature');
    run('checkout', branch);
    await fs.writeFile(path.join(data.root, TREE, 'main.md'), 'main'); run('add', 'main.md');
    run('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'main');
    run('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'merge', '--no-ff', 'feature', '-m', 'merge');
    run('repack', '-ad');
    const revisions = run('log', '--format=%H', 'HEAD').toString().trim().split(/\r?\n/);
    const expected = { entries: await Promise.all(revisions.map(oid => data.engine.commit(oid))), hasMore: false };
    const fileHistory = await git.log({ ...data.engine.options, filepath: 'feature.md', force: true });
    assert.ok(fileHistory.length > 1);
    assert.deepEqual(await data.engine.historyPage(undefined, 50, false), expected);
    const first = await data.engine.historyPage(undefined, 2, false);
    assert.deepEqual(first.entries, expected.entries.slice(0, 2));
    assert.equal(first.hasMore, true);
    const second = await first.nextPage!(2);
    assert.deepEqual(second.entries, expected.entries.slice(2, 4));
    assert.deepEqual((await second.nextPage!(2)).entries, expected.entries.slice(4));
    data.storage.adapter.getResourcePath = name => `https://local.invalid/${name}`;
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const match = /^bytes=(\d+)-(\d+)$/.exec(new Headers(init?.headers).get('range') ?? '');
      if (!match) throw new Error('missing range');
      const start = Number(match[1]), end = Number(match[2]);
      const content = await fs.readFile(path.join(data.root, new URL(String(url)).pathname.slice(1)));
      return new Response(content.subarray(start, end + 1), { status: 206, headers: { 'content-range': `bytes ${start}-${end}/${content.length}` } });
    }) as typeof fetch;
    const oldRead = data.storage.adapter.readBinary;
    data.storage.adapter.readBinary = async name => { if (name.endsWith('.pack')) throw new Error('full pack read'); return oldRead(name); };
    assert.deepEqual(await data.engine.historyPage(undefined, 50, false), expected);
    assert.ok(expected.entries.some(entry => entry.commit.parent.length === 2));
    let filePage = await data.engine.historyPage('feature.md', 1, false);
    for (const [index, revision] of fileHistory.entries()) {
      assert.deepEqual(filePage.entries, [revision]);
      assert.equal(filePage.hasMore, index + 1 < fileHistory.length);
      if (filePage.hasMore) filePage = await filePage.nextPage!(1);
    }
  } finally { globalThis.fetch = originalFetch; await data.cleanup(); }
});

test('a Git-tracked file stays in Git inside the size buffer and migrates only beyond it', async () => {
  const data = await fixture();
  try {
    data.engine.settings.storageRules = formerPresetRules();
    await data.storage.write('archive.zip', 'original'); await data.engine.commitLocal('base');
    const original = data.storage.adapter.stat.bind(data.storage.adapter); let fakeSize = 60 * 1048576;
    data.storage.adapter.stat = async name => {
      const stat = await original(name);
      return name === 'archive.zip' && stat?.type === 'file' ? { ...stat, size: fakeSize } : stat;
    };
    assert.deepEqual(await data.engine.routedTracked(), []);
    assert.deepEqual(await data.engine.cloudCandidates(), []);
    await data.engine.refreshRoutingIgnores();
    fakeSize++;
    assert.deepEqual(await data.engine.routedTracked(), [{ path: 'archive.zip', channel: 'cloud' }]);
  } finally { await data.cleanup(); }
});

test('Git handoff proof requires a reachable commit and matching content at HEAD', async () => {
  const { engine, storage, cleanup } = await fixture();
  try {
    const path = 'note.md';
    await storage.write(path, 'shared version');
    await engine.commitLocal('handoff');
    const commit = (await engine.head())!;
    const oid = await hash(new TextEncoder().encode('shared version'));
    assert.equal(await engine.verifyCloudGitHandoff(path, oid, commit), true);
    await storage.write(path, 'local edit before handoff');
    assert.equal(await engine.verifyCloudGitHandoff(path, oid, commit), false);
    await storage.write(path, 'shared version');
    assert.equal(await engine.verifyCloudGitHandoff(path, 'a'.repeat(64), commit), false);
    assert.equal(await engine.verifyCloudGitHandoff(path, oid, 'b'.repeat(40)), false);
    await storage.write('other.md', 'unrelated');
    await engine.commitLocal('unrelated edit');
    assert.equal(await engine.verifyCloudGitHandoff(path, oid, commit), true);
    await storage.write(path, 'diverged');
    await engine.commitLocal('later edit');
    assert.equal(await engine.verifyCloudGitHandoff(path, oid, commit), false);
  } finally { await cleanup(); }
});

function memoryHandoffDrive(): CloudDrive {
  const objects = new Map<string, Uint8Array>();
  return {
    list: async prefix => [...objects.keys()].filter(path => path.startsWith(prefix + '/')),
    stat: async path => objects.has(path) ? { size: objects.get(path)!.length } : null,
    upload: async (path, bytes) => { objects.set(path, new Uint8Array(bytes)); },
    move: async (from, to) => {
      const bytes = objects.get(from);
      if (!bytes) throw new Error('missing cloud object');
      objects.set(to, bytes);
      objects.delete(from);
    },
    download: async path => {
      const bytes = objects.get(path);
      if (!bytes) throw new Error('missing cloud object');
      return bytes;
    },
  };
}

for (const multipleVersions of [false, true]) test(`a fresh Git-first device can receive an earlier cloud-to-Git handoff with multiple versions=${multipleVersions}`, async () => {
  const sender = await fixture(), receiving = await fixture(), remote = await remoteFixture();
  const drive = memoryHandoffDrive();
  const settings = { ...defaults, repository: 'example/notes', lfs: false, storageRules: presetRules() };
  const engine = new Engine(sender.storage, remote.send, structuredClone(settings), () => 'test');
  const receiver = new Engine(receiving.storage, remote.send, structuredClone(settings), () => 'test');
  const cloud = new CloudSync(sender.storage, drive, '.easy-github/cloud/handoff-test.json',
    async () => ['note.md'], engine.transfers, 'cloud');
  const incoming = new CloudSync(receiving.storage, drive, '.easy-github/cloud/handoff-test.json',
    async () => [], receiver.transfers, 'cloud');
  try {
    await sender.storage.write('base.md', 'baseline'); await engine.sync(); await receiver.sync();
    await sender.storage.write('note.md', multipleVersions ? 'earlier contents' : 'handoff contents'); await cloud.sync();
    if (multipleVersions) {
      const [name] = await drive.list('changes');
      const record = JSON.parse(new TextDecoder().decode(await drive.download(name)));
      record.changes[0].gitBase = 'a'.repeat(40);
      await drive.upload(name, new TextEncoder().encode(JSON.stringify(record)));
    }
    if (multipleVersions) { await sender.storage.write('note.md', 'handoff contents'); await cloud.sync(); }
    engine.cloudOwned.add('note.md');
    const [{ oid }] = await cloud.prepareGitHandoff(['note.md']);
    const prepared = await engine.prepareCloudGitCommit('note.md', oid);
    await engine.pushPreparedCloudGitCommit(prepared);
    await engine.sync();
    await cloud.publishGitHandoff(['note.md'], prepared.commit,
      (p, h, c) => engine.verifyPushedCloudGitHandoff(p, h, c));
    await receiver.sync();
    incoming.blockedPaths = new Set(await receiver.committedFiles());
    incoming.verifyEarlyGitHandoff = async () => false;
    await assert.rejects(incoming.sync(), /已由 Git/);
    assert.equal(await receiving.storage.text('note.md'), 'handoff contents');
    incoming.verifyEarlyGitHandoff = (p, h, c) => receiver.verifyCloudGitHandoff(p, h, c);
    if (multipleVersions) {
      const download = drive.download;
      let interrupted = false;
      drive.download = async name => {
        const state = await receiving.storage.json<{ base: Record<string, string> }>('.easy-github/cloud/handoff-test.json');
        if (!interrupted && name.startsWith('changes/') && state?.base?.['note.md']) {
          interrupted = true; throw new Error('simulated interruption');
        }
        return download(name);
      };
      await assert.rejects(incoming.sync(), /simulated interruption/);
      assert.equal(interrupted, true);
      drive.download = download;
    }
    await incoming.sync();
    const released = await incoming.releaseVerifiedGitHandoffs((p, h, c) => receiver.verifyCloudGitHandoff(p, h, c));
    assert.deepEqual(released, ['note.md']);
    assert.equal(await receiving.storage.text('note.md'), 'handoff contents');
    const newer = await hash(new TextEncoder().encode('later cloud edit'));
    const id = 'later-cloud-update';
    await drive.upload(`changes/999999999999-${id}`, new TextEncoder().encode(JSON.stringify({
      id, clock: 999999999999, library: 'cloud-library-v1',
      changes: [{ path: 'note.md', before: oid, after: newer }],
    })));
    await assert.rejects(incoming.sync(), /已由 Git/);
    assert.equal(await receiving.storage.text('note.md'), 'handoff contents');
  } finally { await sender.cleanup(); await receiving.cleanup(); await remote.cleanup(); }
});

for (const gitFirst of [false, true]) test(`Git handoff preserves both local copies with Git received first=${gitFirst}`, async () => {
  const data = await fixture(), remote = await remoteFixture(), receiving = await fixture();
  const engine = new Engine(data.storage, remote.send,
    { ...defaults, repository: 'example/notes', lfs: false, storageRules: presetRules() }, () => 'test');
  const drive = memoryHandoffDrive();
  const cloud = new CloudSync(data.storage, drive, '.easy-github/cloud/handoff-test.json',
    async () => ['note.md'], engine.transfers, 'cloud');
  const receiver = new Engine(receiving.storage, remote.send,
    { ...defaults, repository: 'example/notes', lfs: false, storageRules: presetRules() }, () => 'test');
  const receivingCloud = new CloudSync(receiving.storage, drive, '.easy-github/cloud/handoff-test.json',
    async () => ['note.md'], receiver.transfers, 'cloud');
  try {
    await data.storage.write('base.md', 'baseline');
    await engine.sync();
    await receiver.sync();
    await data.storage.write('note.md', 'handoff contents');
    await cloud.sync();
    engine.cloudOwned.add('note.md');
    await receivingCloud.sync();
    receiver.cloudOwned.add('note.md');
    const [{ oid }] = await cloud.prepareGitHandoff(['note.md']);
    const prepared = await engine.prepareCloudGitCommit('note.md', oid);
    const { commit } = prepared;
    assert.equal(await engine.verifyPushedCloudGitHandoff('note.md', oid, commit), false);
    const verify = (path: string, hash: string, ref: string) => engine.verifyPushedCloudGitHandoff(path, hash, ref);
    await assert.rejects(cloud.publishGitHandoff(['note.md'], commit, verify), /尚未确认/);
    await engine.pushPreparedCloudGitCommit(prepared);
    assert.deepEqual(await cloud.ownedPaths(), ['note.md']);
    await engine.sync();
    assert.equal(await engine.verifyPushedCloudGitHandoff('note.md', oid, commit), true);
    await cloud.publishGitHandoff(['note.md'], commit, verify);
    assert.deepEqual(await cloud.pendingGitHandoffs(), [{ path: 'note.md', oid, commit }]);
    cloud.blockedPaths = new Set(await engine.committedFiles());
    assert.ok(cloud.blockedPaths.has('note.md'));
    await cloud.sync();
    assert.deepEqual(await cloud.releaseVerifiedGitHandoffs((path, oid, commit) =>
      engine.verifyCloudGitHandoff(path, oid, commit)), ['note.md']);
    assert.deepEqual(await cloud.ownedPaths(), []);
    assert.equal(await data.storage.text('note.md'), 'handoff contents');
    assert.equal(new TextDecoder().decode((await engine.blob((await engine.head())!, 'note.md'))!), 'handoff contents');
    const verifyReceived = (path: string, oid: string, commit: string) => receiver.verifyCloudGitHandoff(path, oid, commit);
    if (gitFirst) await receiver.sync();
    receivingCloud.blockedPaths = new Set(await receiver.committedFiles());
    assert.equal(receivingCloud.blockedPaths.has('note.md'), gitFirst);
    await receivingCloud.sync();
    if (!gitFirst) {
      assert.deepEqual(await receivingCloud.releaseVerifiedGitHandoffs(verifyReceived), []);
      assert.deepEqual(await receivingCloud.ownedPaths(), ['note.md']);
      await receiver.sync();
    }
    assert.deepEqual(await receivingCloud.releaseVerifiedGitHandoffs(verifyReceived), ['note.md']);
    assert.deepEqual(await receivingCloud.ownedPaths(), []);
    assert.equal(await receiving.storage.text('note.md'), 'handoff contents');
  } finally { await data.cleanup(); await receiving.cleanup(); await remote.cleanup(); }
});

test('two native parent repositories complete a cloud-to-Git handoff end to end', async () => {
  const server = await fixture(), sender = await fixture('vault'), receiver = await fixture('vault');
  const nativeFs = await import('node:fs');
  const drive = memoryHandoffDrive();
  const command = (root: string) => async (args: string[], env?: { GIT_INDEX_FILE: string }) =>
    execFileSync('git', ['-C', root, ...args], { stdio: 'pipe', encoding: 'utf8', env: { ...process.env, ...env } });
  const binding = { branch: 'main', remote: 'origin', remoteBranch: 'main', url: server.root, prefix: 'vault' };
  const git = command(sender.directory);
  try {
    await command(server.root)(['init', '--bare', '-b', 'main']);
    await git(['clone', server.root, '.']);
    await fs.mkdir(sender.root);
    await sender.storage.write('seed.md', 'seed');
    await fs.writeFile(path.join(sender.directory, 'outside.md'), 'base');
    await git(['add', '.']);
    await git(['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'seed']);
    await git(['push', 'origin', 'main']);
    await command(receiver.directory)(['clone', server.root, '.']);
    const connect = async ({ engine, storage, directory }: typeof sender) => {
      const run = command(directory);
      const history = new NativeHistory(execFile as never, directory, () => '.git', undefined, binding.prefix);
      engine.settings.parentBinding = { root: directory, prefix: binding.prefix, remote: binding.remote, remoteBranch: binding.remoteBranch };
      engine.settings.storageRules = presetRules();
      engine.parentRead = async () => ({ options: { fs: nativeFs, dir: directory, gitdir: path.join(directory, '.git') }, prefix: binding.prefix, history });
      engine.parentCheckRemote = () => checkParentRemote(run, binding);
      engine.parentPushHandoff = (prepared, verify) => pushParentHandoff(run, binding, prepared, async () => {
        await verify?.();
        await requireParentHandoffPathFree(run, `vault/${prepared.path}`);
      });
      engine.parentAdoptHandoff = ({ head, commit, path: file }, verify, direction) => adoptParentHandoff(run, nativeFs, path, directory,
        'refs/heads/main', `vault/${file}`, head, commit, verify, direction);
      engine.parentSync = title => synchronizeParent(run, nativeFs, path, directory, binding, false, title, engine.author,
        name => !engine.cloudOwned.has(name), () => {});
      await fs.writeFile(path.join(directory, 'outside.md'), 'staged elsewhere');
      await run(['add', 'outside.md']);
      return new CloudSync(storage, drive, '.easy-github/cloud/native-handoff.json', async () =>
        await storage.adapter.exists('return.md') ? ['return.md'] : [], engine.transfers, 'fixture');
    };
    const from = await connect(sender), to = await connect(receiver);
    const file = 'return.md';
    await sender.storage.write(file, 'cloud contents');
    await from.sync(); await to.sync();
    sender.engine.cloudOwned.add(file); receiver.engine.cloudOwned.add(file);
    const [{ oid }] = await from.prepareGitHandoff([file]);
    const handoff = { ...await sender.engine.prepareCloudGitCommit(file, oid), path: file, oid };
    await git(['add', 'vault/return.md']);
    await assert.rejects(sender.engine.pushPreparedCloudGitCommit(handoff), /已有暂存内容/);
    assert.equal((await command(server.root)(['rev-parse', 'main'])).trim(), handoff.head);
    assert.equal(await git(['show', ':vault/return.md']), 'cloud contents');
    await git(['restore', '--staged', 'vault/return.md']);
    await sender.engine.pushPreparedCloudGitCommit(handoff);
    await sender.engine.adoptPreparedParentHandoff(handoff);
    await from.publishGitHandoff([file], handoff.commit, (path, digest, commit) => sender.engine.verifyPushedCloudGitHandoff(path, digest, commit));
    await to.sync();
    const [incoming] = await to.pendingGitHandoffs();
    assert.equal(incoming.commit, handoff.commit);
    await receiver.engine.adoptPreparedParentHandoff(incoming);
    for (const [device, cloud] of [[sender, from], [receiver, to]] as const) {
      await device.engine.sync();
      assert.deepEqual(await cloud.releaseVerifiedGitHandoffs((path, digest, commit) =>
        device.engine.verifyCloudGitHandoff(path, digest, commit)), [file]);
      assert.deepEqual(await cloud.ownedPaths(), []);
      assert.equal(await device.storage.text(file), 'cloud contents');
      assert.equal(await command(device.directory)(['show', ':outside.md']), 'staged elsewhere');
      assert.equal((await command(device.directory)(['rev-parse', 'HEAD'])).trim(), handoff.commit);
    }
    sender.engine.settings.storageRules = [{ id: 'cloud', name: '网盘', pattern: file, channel: 'cloud', enabled: true }];
    await fs.writeFile(path.join(sender.directory, 'intermediate.md'), 'incoming before removal');
    await git(['add', 'intermediate.md']);
    await git(['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--only', '-m', 'before migration', '--', 'intermediate.md']);
    await git(['push', 'origin', 'main']);
    const incomingBase = (await git(['rev-parse', 'HEAD'])).trim();
    const removal = await sender.engine.prepareParentCloudRemoval(file);
    assert.equal(removal.head, incomingBase);
    assert.equal(await git(['diff-tree', '--no-commit-id', '--name-status', '-r', removal.head, removal.commit]), 'D\tvault/return.md\n');
    assert.equal((await git(['rev-parse', 'HEAD'])).trim(), incomingBase);
    assert.equal(await sender.storage.text(file), 'cloud contents');
    assert.equal(await git(['show', ':outside.md']), 'staged elsewhere');
    const announced = await from.announceGitRemoval(file, removal.head, removal.commit, removal.gitBlob);
    await assert.rejects(sender.engine.adoptPreparedParentRemoval(announced, async () => assert.fail('Unpushed removal')),
      /尚未确认/);
    await pushParentHandoff(git, binding, removal);
    assert.equal(await sender.engine.verifyPushedParentCloudRemoval(announced), false);
    await sender.engine.adoptPreparedParentRemoval(announced, async () => assert.deepEqual(await from.readGitRemoval(removal.commit), announced));
    assert.equal(await sender.engine.verifyPushedParentCloudRemoval(announced), true);
    await from.publishGitRemoval(removal.commit, record => sender.engine.verifyPushedParentCloudRemoval(record));
    const receiveGit = command(receiver.directory);
    receiver.engine.cloudOwned.delete(file);
    await receiver.storage.write('independent.md', 'keep this edit');
    await synchronizeParent(receiveGit, nativeFs, path, receiver.directory, binding, false, 'receive', receiver.engine.author,
      name => !receiver.engine.cloudOwned.has(name), () => {}, undefined, async (tip, incoming) => {
        const [record] = await to.gitRemovalsForCommits(incoming);
        assert.deepEqual(record, announced);
        assert.equal(await receiver.engine.verifyParentRemovalAt(record, tip), true);
        await to.verifyGitRemovalObject(record);
        assert.equal((await receiveGit(['rev-parse', 'HEAD'])).trim(), handoff.commit);
        await receiveGit(['merge', '--ff-only', record.head]);
        receiver.engine.cloudOwned.add(record.path);
        await adoptParentHandoff(receiveGit, nativeFs, path, receiver.directory, 'refs/heads/main',
          `vault/${record.path}`, record.head, record.commit, async () => {}, 'remove');
      });
    assert.equal(await receiver.storage.text('independent.md'), 'keep this edit');
    assert.equal(await fs.readFile(path.join(receiver.directory, 'intermediate.md'), 'utf8'), 'incoming before removal');
    assert.equal(await receiveGit(['show', 'HEAD:vault/independent.md']), 'keep this edit');
    assert.equal(await receiveGit(['ls-files', 'vault/return.md']), '');
    to.blockedPaths = new Set(await receiver.engine.committedFiles());
    await to.sync();
    assert.deepEqual(await to.ownedPaths(), [file]);
    assert.equal(await receiver.storage.text(file), 'cloud contents');
    assert.equal(await command(receiver.directory)(['show', ':outside.md']), 'staged elsewhere');
  } finally { await sender.cleanup(); await receiver.cleanup(); await server.cleanup(); }
});

test('preparing a cloud Git commit includes only the selected file and leaves HEAD unchanged', async () => {
  const { engine, storage, cleanup } = await fixture();
  try {
    await storage.write('keep.md', 'baseline');
    await storage.write('Attachments/existing.md', 'tracked sibling');
    await engine.commitLocal('base');
    const head = await engine.head();
    await storage.write('keep.md', 'uncommitted edit');
    await storage.write('attachments/note.md', 'cloud contents');
    engine.settings.storageRules = presetRules();
    engine.cloudOwned.add('attachments/note.md');
    const oid = await hash(new TextEncoder().encode('cloud contents'));
    await assert.rejects(engine.prepareCloudGitCommit('attachments/note.md', oid), /大小写冲突/);
    const path = 'Attachments/note.md';
    await storage.write(path, 'cloud contents');
    engine.cloudOwned.add(path);
    const result = await engine.prepareCloudGitCommit(path, oid);
    assert.equal(result.head, head);
    assert.equal(await engine.head(), head);
    assert.equal(new TextDecoder().decode((await engine.blob(result.commit, path))!), 'cloud contents');
    assert.equal(new TextDecoder().decode((await engine.blob(result.commit, 'keep.md'))!), 'baseline');
    assert.ok(engine.cloudOwned.has(path));
  } finally { await cleanup(); }
});

for (const native of [false, true]) test(`prepared Git handoff pushes only on its original remote base, native=${native}`, async () => {
  const data = await fixture(), remote = await remoteFixture(), other = await fixture();
  const settings = { ...defaults, repository: 'example/notes', lfs: false, storageRules: presetRules() };
  const engine = new Engine(data.storage, remote.send, { ...settings }, () => 'test');
  const writer = new Engine(other.storage, remote.send, { ...settings }, () => 'test');
  try {
    await data.storage.write('base.md', 'baseline');
    await engine.sync();
    await writer.sync();
    const cloudPath = 'cloud.md';
    await data.storage.write(cloudPath, 'cloud contents');
    engine.cloudOwned.add(cloudPath);
    const oid = await hash(new TextEncoder().encode('cloud contents'));
    const prepared = await engine.prepareCloudGitCommit(cloudPath, oid);
    let nativePushes = 0;
    if (native) engine.nativeTransfer = async (direction, _url, refspec, progress, expectedRemote) => {
      if (!expectedRemote) return false;
      nativePushes++;
      assert.equal(direction, 'push');
      assert.deepEqual(expectedRemote, { ref: 'refs/heads/main', oid: prepared.head });
      return nativeGitTransfer(execFile, 'git', path.join(data.root, engine.gitdir),
        data.root, direction, pathToFileURL(path.join(remote.root, 'notes.git')).href, refspec, 4, undefined, process.env, progress, expectedRemote);
    };
    await assert.rejects(engine.pushPreparedCloudGitCommit(prepared, async () => { throw new Error('source changed'); }), /source changed/);
    let checks = 0;
    await engine.pushPreparedCloudGitCommit(prepared, async () => { checks++; });
    await engine.pushPreparedCloudGitCommit(prepared, async () => { checks++; });
    assert.equal(checks, 1);
    assert.equal(nativePushes, native ? 1 : 0);
    assert.equal(await engine.head(), prepared.head);
    assert.ok(engine.cloudOwned.has(cloudPath));
    await data.storage.write('base.md', 'local edit');
    await engine.sync();
    const synchronizedHead = await engine.head();
    assert.notEqual(synchronizedHead, prepared.commit);
    assert.equal(new TextDecoder().decode(await data.storage.read('base.md')), 'local edit');
    assert.equal(await engine.verifyPushedCloudGitHandoff(cloudPath, oid, prepared.commit), true);
    assert.ok(engine.cloudOwned.has(cloudPath));
    await writer.sync();
    assert.equal(new TextDecoder().decode(await other.storage.read(cloudPath)), 'cloud contents');
    await other.storage.write('new.md', 'remote advanced');
    await writer.sync();
    await data.storage.write('cloud-second.md', 'second cloud file');
    engine.cloudOwned.add('cloud-second.md');
    const secondOid = await hash(new TextEncoder().encode('second cloud file'));
    const second = await engine.prepareCloudGitCommit('cloud-second.md', secondOid);
    await assert.rejects(engine.pushPreparedCloudGitCommit(second), /远程 Git 分支已变化/);
    assert.equal(await engine.head(), synchronizedHead);
  } finally { await data.cleanup(); await other.cleanup(); await remote.cleanup(); }
});

test('cloud to Git candidates cross the lower buffer without changing ownership', async () => {
  const data = await fixture();
  try {
    data.engine.settings.storageRules = formerPresetRules();
    await data.storage.write('archive.zip', 'local');
    data.engine.cloudOwned.add('archive.zip'); data.engine.cloudOwned.add('missing.zip');
    const original = data.storage.adapter.stat.bind(data.storage.adapter); let fakeSize = 40 * 1048576;
    data.storage.adapter.stat = async name => {
      const stat = await original(name);
      return name === 'archive.zip' && stat?.type === 'file' ? { ...stat, size: fakeSize } : stat;
    };
    assert.deepEqual(await data.engine.cloudToGitCandidates(), []);
    fakeSize--;
    assert.deepEqual(await data.engine.cloudToGitCandidates(), ['archive.zip']);
    assert.ok(data.engine.cloudOwned.has('archive.zip'));
    assert.equal(await data.storage.text('archive.zip'), 'local');
  } finally { await data.cleanup(); }
});

test('packed Git synchronization falls back when the resource ignores range requests', async () => {
  const remote = await remoteFixture(); const data = await fixture(); const originalFetch = globalThis.fetch;
  try {
    const engine = new Engine(data.storage, remote.send, { ...defaults, repository: 'example/notes', lfsThresholdMB: 0.001 }, () => 'test');
    const attachment = crypto.getRandomValues(new Uint8Array(8192));
    await data.storage.write('attachment.bin', attachment); await engine.commitLocal('attachment');
    execFileSync('git', [`--git-dir=${path.join(data.root, GITDIR)}`, `--work-tree=${path.join(data.root, TREE)}`, 'repack', '-ad'], { stdio: 'pipe' });
    data.storage.adapter.getResourcePath = name => `https://local.invalid/${name}`;
    let attempted = 0;
    globalThis.fetch = (async () => { attempted++; return new Response('range not supported', { status: 200 }); }) as typeof fetch;
    await engine.sync();
    assert.ok(attempted > 0);
    assert.deepEqual(await data.storage.read('attachment.bin'), attachment);
    assert.ok(execFileSync('git', ['-C', path.join(remote.root, 'notes.git'), 'rev-parse', '--verify', 'refs/heads/main'], { encoding: 'utf8' }).trim());
  } finally { globalThis.fetch = originalFetch; await data.cleanup(); await remote.cleanup(); }
});

test('interrupted fetch resumes the same local commit on retry', async () => {
  const remote = await remoteFixture(); const a = await fixture();
  let fail = true;
  const send: Request = async (...args) => { if (fail) throw new Error('offline'); return remote.send(...args); };
  const engine = new Engine(a.storage, send, { ...defaults, repository: 'example/notes', lfs: false }, () => 'test');
  try {
    await a.storage.write('note.md', 'offline note');
    await assert.rejects(engine.sync(), /offline/);
    assert.ok(await engine.transaction());
    fail = false; await engine.sync();
    assert.equal(await a.storage.text('note.md'), 'offline note');
    assert.equal(await engine.transaction(), null);
    assert.equal((await engine.history()).length, 1);
  } finally { await a.cleanup(); await remote.cleanup(); }
});

test('local conflict choice is uploaded during the same continued synchronization', async () => {
  const remote = await remoteFixture(); const a = await fixture(); const b = await fixture();
  const settings = { ...defaults, repository: 'example/notes', lfs: false };
  const first = new Engine(a.storage, remote.send, { ...settings }, () => 'test');
  let editDuringFetch = false;
  const send: Request = async (...args) => {
    if (editDuringFetch && args[0].includes('/info/refs')) {
      editDuringFetch = false;
      await b.storage.write('note.md', 'edited during sync');
    }
    return remote.send(...args);
  };
  const second = new Engine(b.storage, send, { ...settings }, () => 'test');
  try {
    await a.storage.write('note.md', 'base'); await first.sync(); await second.sync();
    await a.storage.write('note.md', 'remote change'); await first.sync();
    editDuringFetch = true;
    await assert.rejects(second.sync(), /本地内容/);
    await second.resolve('note.md', 'local'); await second.sync(); await first.sync();
    assert.equal(await a.storage.text('note.md'), 'edited during sync');
    assert.deepEqual(await second.changes(), []);
  } finally { await a.cleanup(); await b.cleanup(); await remote.cleanup(); }
});

test('ignored local files survive synchronization, including nested ignore rules', async () => {
  const remote = await remoteFixture(); const a = await fixture();
  const engine = new Engine(a.storage, remote.send, { ...defaults, repository: 'example/notes', lfs: false }, () => 'test');
  try {
    await a.storage.write('.gitignore', '*.tmp\n');
    await a.storage.write('nested/.gitignore', '*.secret\n');
    await a.storage.write('nested/password.secret', 'private');
    await a.storage.write('cache.tmp', 'cached');
    await a.storage.write('note.md', 'note'); await engine.sync();
    assert.equal(await a.storage.text('cache.tmp'), 'cached');
    assert.equal(await a.storage.text('nested/password.secret'), 'private');
    assert.ok(!(await engine.committedFiles()).includes('cache.tmp'));
    assert.ok(!(await engine.committedFiles()).includes('nested/password.secret'));
  } finally { await a.cleanup(); await remote.cleanup(); }
});

test('simultaneous binary edits require selection and preserve exact bytes', async () => {
  const remote = await remoteFixture(); const a = await fixture(); const b = await fixture();
  const settings = { ...defaults, repository: 'example/notes', lfs: false };
  const first = new Engine(a.storage, remote.send, { ...settings }, () => 'test');
  const second = new Engine(b.storage, remote.send, { ...settings }, () => 'test');
  try {
    await a.storage.write('picture.png', new Uint8Array([0, 255, 1])); await first.sync(); await second.sync();
    const imageA = new Uint8Array([0, 254, 2]); const imageB = new Uint8Array([0, 253, 3]);
    await a.storage.write('picture.png', imageA); await b.storage.write('picture.png', imageB);
    await first.sync(); await assert.rejects(second.sync(), /双方修改/);
    await second.resolve('picture.png', 'local'); await second.sync(); await first.sync();
    assert.deepEqual(await a.storage.read('picture.png'), imageB);
    assert.deepEqual(await b.storage.read('picture.png'), imageB);
  } finally { await a.cleanup(); await b.cleanup(); await remote.cleanup(); }
});

test('mobile journal replacement and interrupted rename recover the latest state', async () => {
  const fixtureData = await fixture(); const { storage } = fixtureData;
  try {
    await storage.atomicJson('.easy-github/test.json', { step: 1 });
    const rename = storage.adapter.rename;
    storage.adapter.rename = async (source, destination) => {
      if (await storage.adapter.exists(destination)) throw new Error('destination exists');
      await rename(source, destination);
    };
    await storage.atomicJson('.easy-github/test.json', { step: 2 });
    assert.deepEqual(await storage.json('.easy-github/test.json'), { step: 2 });
    await storage.write('.easy-github/test.json.tmp', '{"step":3}');
    assert.deepEqual(await storage.json('.easy-github/test.json'), { step: 3 });
  } finally { await fixtureData.cleanup(); }
});

test('mobile journal verifies the temporary write and preserves the last recoverable record', async () => {
  const data = await fixture();
  try {
    const adapter = data.storage.adapter;
    const storage = new Storage(adapter, undefined, undefined, undefined, undefined, undefined, true);
    const journal = '.easy-github/transaction.json';
    const previous = { step: 1 }, next = { step: 2, path: '笔记.md' };
    await storage.atomicJson(journal, previous);
    const write = adapter.writeBinary;
    let failures = 3;
    adapter.writeBinary = (path, bytes) => write(path, path === journal + '.tmp' && failures-- > 0 ? new ArrayBuffer(0) : bytes);
    await assert.rejects(storage.atomicJson(journal, next), /写入不完整/);
    assert.deepEqual(await storage.json(journal), previous);
    await adapter.rename(journal, journal + '.tmp');
    failures = 3;
    await assert.rejects(storage.atomicJson(journal, next), /写入不完整/);
    assert.deepEqual(await storage.json(journal), previous);
    failures = 1;
    await storage.atomicJson(journal, next);
    assert.deepEqual(await storage.json(journal), next);
  } finally { await data.cleanup(); }
});

test('journal replacement preserves the previous record when rename fails for an unrelated reason', async () => {
  const data = await fixture();
  try {
    await data.storage.atomicJson('.easy-github/test.json', { step: 1 });
    data.storage.adapter.rename = async () => { throw Object.assign(new Error('storage unavailable'), { code: 'EIO' }); };
    await assert.rejects(data.storage.atomicJson('.easy-github/test.json', { step: 2 }), /storage unavailable/);
    assert.equal(await data.storage.adapter.exists('.easy-github/test.json'), true);
    assert.equal(JSON.parse(await data.storage.text('.easy-github/test.json')).step, 1);
  } finally { await data.cleanup(); }
});

test('concurrent journal updates serialize without losing the latest record', async () => {
  const data = await fixture();
  try {
    const rename = data.storage.adapter.rename; let release!: () => void; let entered!: () => void; let first = true;
    const started = new Promise<void>(resolve => { entered = resolve; }); const gate = new Promise<void>(resolve => { release = resolve; });
    data.storage.adapter.rename = async (source, destination) => {
      if (first && destination === '.easy-github/test.json') { first = false; entered(); await gate; }
      await rename(source, destination);
    };
    const one = data.storage.atomicJson('.easy-github/test.json', { step: 1 }); await started;
    const two = data.storage.atomicJson('.easy-github/test.json', { step: 2 });
    await new Promise(resolve => setTimeout(resolve, 20)); release();
    await Promise.all([one, two]);
    assert.deepEqual(await data.storage.json('.easy-github/test.json'), { step: 2 });
  } finally { await data.cleanup(); }
});

test('local commits, nested files, deletion, history restore and protected paths', async () => {
  const fixtureData = await fixture(); const { engine, storage } = fixtureData;
  try {
    await storage.write('笔记/你好.md', '第一段\n\n第三段\n');
    await storage.write('.obsidian/plugins/easy-github/data.json', 'secret');
    await engine.commitLocal('initial');
    const initial = (await engine.head())!;
    assert.deepEqual(await engine.committedFiles(), ['笔记/你好.md']);
    assert.deepEqual(await engine.changes(), []);
    await storage.write('笔记/你好.md', '第一段修改\n\n第三段\n');
    assert.equal((await engine.changes())[0].kind, '修改');
    await engine.commitLocal('edit');
    await storage.remove('笔记/你好.md');
    assert.equal((await engine.changes())[0].kind, '删除');
    await engine.commitLocal('delete');
    assert.deepEqual(await engine.committedFiles(), []);
    assert.deepEqual((await engine.history())[0].commit.changes?.map(change => [change[0], change[2]]), [[null, '笔记/你好.md']]);
    await engine.restore(initial, '笔记/你好.md');
    assert.equal(await storage.text('笔记/你好.md'), '第一段\n\n第三段\n');
    assert.equal(await storage.text('.obsidian/plugins/easy-github/data.json'), 'secret');
  } finally { await fixtureData.cleanup(); }
});

test('three-way merge keeps changes to separate paragraphs and flags overlapping edits', async () => {
  const fixtureData = await fixture(); const { engine, storage } = fixtureData;
  try {
    const options = engine.options;
    await storage.write('note.md', 'one\n\ntwo\n\nthree\n'); await engine.commitLocal('base');
    const base = (await engine.head())!;
    await storage.write('note.md', 'ONE\n\ntwo\n\nthree\n'); await engine.commitLocal('ours');
    const ours = (await engine.head())!;
    await git.writeRef({ ...options, ref: 'refs/heads/other', value: base });
    await git.checkout({ ...options, ref: 'other', force: true });
    await storage.write(`${TREE}/note.md`, 'one\n\ntwo\n\nTHREE\n');
    await git.add({ ...options, filepath: 'note.md' });
    const theirs = await git.commit({ ...options, author: engine.author, message: 'theirs' });
    await git.checkout({ ...options, ref: 'main', force: true });
    const merged = await git.merge({ ...options, ours: 'main', theirs, author: engine.author });
    assert.equal(new TextDecoder().decode((await git.readBlob({ ...options, oid: merged.oid!, filepath: 'note.md' })).blob), 'ONE\n\ntwo\n\nTHREE\n');
    await git.writeRef({ ...options, ref: 'refs/heads/conflict', value: base });
    await git.checkout({ ...options, ref: 'conflict', force: true });
    await storage.write(`${TREE}/note.md`, 'different\n\ntwo\n\nthree\n'); await git.add({ ...options, filepath: 'note.md' });
    const conflict = await git.commit({ ...options, author: engine.author, message: 'overlap' });
    await git.writeRef({ ...options, ref: 'refs/heads/main', value: ours, force: true });
    await git.checkout({ ...options, ref: 'main', force: true });
    await assert.rejects(git.merge({ ...options, ours: 'main', theirs: conflict, author: engine.author, abortOnConflict: false }), { code: 'MergeConflictError' });
  } finally { await fixtureData.cleanup(); }
});

test('LFS snapshot writes pointers, retains original image and handles small replacement', async () => {
  const fixtureData = await fixture(); const { engine, storage } = fixtureData;
  try {
    engine.settings.lfsThresholdMB = 0.001;
    const image = crypto.getRandomValues(new Uint8Array(4096));
    await storage.write('附件/photo.png', image); await engine.commitLocal('image');
    const blob = (await engine.blob((await engine.head())!, '附件/photo.png'))!;
    const pointer = parsePointer(blob); assert.ok(pointer); assert.equal(pointer.size, image.length);
    assert.deepEqual(await storage.read('附件/photo.png'), image);
    assert.deepEqual(await engine.lfs.smudge(blob), image);
    await storage.write('附件/photo.png', new Uint8Array([1, 2, 3])); await engine.commitLocal('small image');
    assert.equal(parsePointer((await engine.blob((await engine.head())!, '附件/photo.png'))!)?.size, 3);
    assert.deepEqual(await engine.changes(), []);
  } finally { await fixtureData.cleanup(); }
});

test('default LFS threshold is 100 MB, with files below the boundary stored as ordinary Git blobs', async () => {
  const fixtureData = await fixture(); const { engine, storage } = fixtureData;
  try {
    assert.equal(engine.settings.lfsThresholdMB, 100);
    const threshold = 100 * 1048576;
    await storage.write('at-threshold.bin', new Uint8Array(threshold));
    await storage.write('below-threshold.bin', new Uint8Array(threshold - 1));
    await engine.commitLocal('threshold boundary');
    const head = (await engine.head())!;
    assert.equal(parsePointer((await engine.blob(head, 'at-threshold.bin'))!)?.size, threshold);
    const below = (await engine.blob(head, 'below-threshold.bin'))!;
    assert.equal(parsePointer(below), null);
    assert.equal(below.length, threshold - 1);
  } finally { await fixtureData.cleanup(); }
});

test('a damaged LFS cache can be rebuilt from the unchanged original during sync', async () => {
  const remote = await remoteFixture(); const data = await fixture();
  const nodeFs = await import('node:fs');
  try {
    const file = 'attachment.bin'; const size = 5 * 1048576;
    await data.storage.write(file, ''); await fs.truncate(path.join(data.root, file), size);
    data.storage.adapter.openRead = async function* (name) {
      for await (const chunk of nodeFs.createReadStream(path.join(data.root, name), { highWaterMark: 524288 })) yield new Uint8Array(chunk as Buffer);
    };
    data.storage.adapter.appendBinary = async (name, bytes) => { await fs.appendFile(path.join(data.root, name), new Uint8Array(bytes)); };
    const engine = new Engine(data.storage, remote.send, { ...defaults, repository: 'example/notes', lfsThresholdMB: 1 }, () => 'test');
    engine.lfs.uploadFile = async (url, headers, source) => {
      const bytes = new Uint8Array(source.size);
      for (let offset = 0; offset < source.size; offset += 1048576) bytes.set(await source.read(offset, Math.min(offset + 1048576, source.size)), offset);
      await remote.send(url, 'PUT', headers, bytes);
    };
    await engine.commitLocal('prepare attachment');
    const pointer = parsePointer((await engine.blob((await engine.head())!, file))!)!;
    const cache = path.join(data.root, engine.lfs.objectPath(pointer.oid));
    await fs.truncate(cache, size - 1);
    await engine.commitLocal('repair truncated cache');
    assert.equal((await fs.stat(cache)).size, size);
    const handle = await fs.open(cache, 'r+'); try { await handle.write(new Uint8Array([9]), 0, 1, 0); } finally { await handle.close(); }
    await engine.sync();
    assert.equal(await hash(await fs.readFile(cache)), pointer.oid);
    assert.equal((await fs.stat(path.join(data.root, file))).size, size);
  } finally { await data.cleanup(); await remote.cleanup(); }
});

test('a changed local attachment is never used to repair a different historical LFS object', async () => {
  const remote = await remoteFixture(); const data = await fixture();
  try {
    const engine = new Engine(data.storage, remote.send, { ...defaults, repository: 'example/notes', lfsThresholdMB: 0.000001 }, () => 'test');
    await data.storage.write('attachment.bin', 'old attachment'); await engine.commitLocal('old version');
    const old = parsePointer((await engine.blob((await engine.head())!, 'attachment.bin'))!)!;
    await data.storage.write(engine.lfs.objectPath(old.oid), 'damaged');
    await data.storage.write('attachment.bin', 'new local content');
    await assert.rejects(engine.sync(), /附件校验失败/);
    assert.equal(await data.storage.text('attachment.bin'), 'new local content');
    assert.equal(await data.storage.text(engine.lfs.objectPath(old.oid)), 'damaged');
    assert.throws(() => execFileSync('git', ['-C', path.join(remote.root, 'notes.git'), 'rev-parse', '--verify', 'refs/heads/main'], { stdio: 'pipe' }));
  } finally { await data.cleanup(); await remote.cleanup(); }
});

test('failed LFS upload keeps local files and does not publish the Git commit before retry', async () => {
  const remote = await remoteFixture(); const data = await fixture();
  try {
    const engine = new Engine(data.storage, remote.send, { ...defaults, repository: 'example/notes', lfsThresholdMB: 0.000001 }, () => 'test');
    await data.storage.write('attachment.bin', 'attachment contents');
    await data.storage.write('note.md', 'note contents');
    const upload = engine.lfs.upload.bind(engine.lfs);
    engine.lfs.upload = async () => { throw new Error('attachment upload failed'); };
    await assert.rejects(engine.sync(), /attachment upload failed/);
    assert.equal(await data.storage.text('attachment.bin'), 'attachment contents');
    assert.equal(await data.storage.text('note.md'), 'note contents');
    assert.throws(() => execFileSync('git', ['-C', path.join(remote.root, 'notes.git'), 'rev-parse', '--verify', 'refs/heads/main'], { stdio: 'pipe' }));
    engine.lfs.upload = upload;
    await engine.sync();
    assert.equal(await data.storage.text('attachment.bin'), 'attachment contents');
    assert.match(execFileSync('git', ['-C', path.join(remote.root, 'notes.git'), 'rev-parse', '--verify', 'refs/heads/main'], { encoding: 'utf8' }), /^[a-f0-9]{40}/);
  } finally { await data.cleanup(); await remote.cleanup(); }
});

test('LFS cache recovery finds an identical file when another historical path was deleted', async () => {
  const remote = await remoteFixture(); const data = await fixture();
  try {
    const engine = new Engine(data.storage, remote.send, { ...defaults, repository: 'example/notes', lfsThresholdMB: 0.000001 }, () => 'test');
    await data.storage.write('a.bin', 'same attachment'); await data.storage.write('z.bin', 'same attachment');
    await engine.commitLocal('both copies');
    const pointer = parsePointer((await engine.blob((await engine.head())!, 'a.bin'))!)!;
    await data.storage.write(engine.lfs.objectPath(pointer.oid), 'damaged');
    await data.storage.remove('z.bin');
    await engine.sync();
    assert.equal(await hash(await data.storage.read(engine.lfs.objectPath(pointer.oid))), pointer.oid);
    assert.equal(await data.storage.text('a.bin'), 'same attachment');
    assert.equal(await data.storage.adapter.exists('z.bin'), false);
  } finally { await data.cleanup(); await remote.cleanup(); }
});

test('reviewing a deleted 101 MiB Git attachment never opens its historical object', async () => {
  const data = await fixture();
  try {
    const native = (...args: string[]) => execFileSync('git', ['-C', data.root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    data.engine.settings.repositoryMode = 'existing';
    native('init', '-b', 'main');
    const file = 'attachments/old.bin';
    await data.storage.write(file, ''); await fs.truncate(path.join(data.root, file), 101 * 1048576);
    native('add', '--', file); native('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'attachment');
    const oid = native('rev-parse', 'HEAD:' + file);
    await data.storage.remove(file);
    const read = data.storage.adapter.readBinary.bind(data.storage.adapter);
    data.storage.adapter.readBinary = async name => {
      assert.ok(!name.endsWith(oid.slice(0, 2) + '/' + oid.slice(2)), 'historical blob read');
      return read(name);
    };
    const status = await data.engine.reviewStatus([{ path: file, kind: '删除' }]);
    assert.equal(status.get(file)?.fingerprint, 'git:' + oid + '/absent');
  } finally { await data.cleanup(); }
});

test('review fingerprints read large attachments in bounded chunks', async () => {
  const data = await fixture(); const nodeFs = await import('node:fs');
  try {
    const file = 'review-large.bin'; const size = 6 * 1048576 + 1;
    await data.storage.write(file, ''); await fs.truncate(path.join(data.root, file), size);
    data.storage.adapter.openRead = async function* (name) {
      for await (const chunk of nodeFs.createReadStream(path.join(data.root, name), { highWaterMark: 524288 })) yield new Uint8Array(chunk as Buffer);
    };
    data.storage.adapter.appendBinary = async (name, bytes) => { await fs.appendFile(path.join(data.root, name), new Uint8Array(bytes)); };
    data.engine.settings.lfsThresholdMB = 1; await data.engine.commitLocal('initial');
    const read = data.storage.adapter.readBinary;
    data.storage.adapter.readBinary = async name => { if (name === file) throw new Error('unexpected whole-file read'); return read(name); };
    const original = await data.engine.changeFingerprint(file);
    const handle = await fs.open(path.join(data.root, file), 'r+');
    try { await handle.write(new Uint8Array([1]), 0, 1, 0); } finally { await handle.close(); }
    const changed = await data.engine.changeFingerprint(file); assert.notEqual(changed, original);
    await data.engine.markReviewed(file, changed, true);
    assert.equal((await data.engine.reviewStatus([{ path: file, kind: '修改' }])).get(file)?.reviewed, true);
  } finally { await data.cleanup(); }
});

test('changed ordinary Git content is detected without a second SHA-256 comparison', async t => {
  const data = await fixture();
  try {
    const file = 'edited.md';
    await data.storage.write(file, 'original');
    await data.engine.commitLocal('initial');
    await data.storage.write(file, 'modified');
    const digest = t.mock.method(crypto.subtle, 'digest');
    assert.deepEqual(await data.engine.changes(), [{ path: file, kind: '修改' }]);
    assert.ok(!digest.mock.calls.some(call => call.arguments[0] === 'SHA-256' && call.arguments[1].byteLength === 8));
  } finally { await data.cleanup(); }
});

test('a folder rename invalidates cached descendants even if replacement notes have identical metadata', async () => {
  const data = await fixture();
  const { engine, storage } = data;
  try {
    const note = 'notes/nested/file.md', sibling = 'notes-old/file.md';
    await storage.write(note, 'aaa');
    await storage.write(sibling, 'untouched');
    await engine.commitLocal('baseline');
    engine.enableRoutingEvents();
    const stat = storage.adapter.stat;
    storage.adapter.stat = async path => {
      const result = await stat(path);
      return path === note && result ? { ...result, mtime: 100, ctime: 100 } : result;
    };
    assert.deepEqual(await engine.changes(), []);
    await storage.adapter.rename('notes', 'archive');
    await storage.write(note, 'bbb');
    engine.invalidateFile('notes', true);
    engine.invalidateFile('archive', true);
    const read = storage.adapter.readBinary;
    const inspected: string[] = [];
    storage.adapter.readBinary = async path => { inspected.push(path); return read(path); };
    const changes = await engine.changes();
    assert.deepEqual(new Map(changes.map(change => [change.path, change.kind])), new Map([
      [note, '修改'], ['archive/nested/file.md', '新增'],
    ]));
    assert.ok(inspected.includes(note));
    assert.ok(!inspected.includes(sibling));
  } finally { await data.cleanup(); }
});

test('working status reuses unchanged file bodies and invalidates edits, rules and commits', async () => {
  const data = await fixture();
  const { engine, storage } = data;
  try {
    await storage.write('one.md', 'abc'); await storage.write('two.md', 'def');
    await engine.commitLocal('initial'); engine.enableRoutingEvents();
    const read = storage.adapter.readBinary;
    const paths: string[] = [];
    let objectReads = 0;
    storage.adapter.readBinary = async path => {
      if (path.endsWith('.md')) paths.push(path);
      if (path.startsWith(GITDIR + '/objects/')) objectReads++;
      return read(path);
    };
    await engine.changes();
    assert.deepEqual(paths.sort(), ['one.md', 'two.md']); paths.length = 0;
    assert.ok(objectReads > 0); objectReads = 0;
    (await engine.committedFiles()).length = 0;
    assert.deepEqual(await engine.changes(), []); assert.deepEqual(paths, []);
    assert.equal(objectReads, 0);
    await storage.write('one.md', 'xyz'); engine.invalidateFile('one.md');
    assert.deepEqual(await engine.changes(), [{ path: 'one.md', kind: '修改' }]);
    assert.deepEqual(paths, ['one.md']); paths.length = 0;
    assert.deepEqual(await engine.changes(), [{ path: 'one.md', kind: '修改' }]); assert.deepEqual(paths, []);
    engine.settings.storageRules = [{ id: 'notes', name: 'Notes', enabled: true, pattern: '**/*.md', channel: 'git' }];
    await engine.changes(); assert.deepEqual(paths.sort(), ['one.md', 'two.md']);
    await engine.commitLocal('edited'); paths.length = 0;
    assert.deepEqual(await engine.changes(), []); assert.deepEqual(paths.sort(), ['one.md', 'two.md']);
  } finally { await data.cleanup(); }
});

test('large attachment status and review share a snapshot but file events invalidate it', async () => {
  const data = await fixture(); const nodeFs = await import('node:fs');
  try {
    const file = 'attachments/large.bin'; const size = 5 * 1048576;
    await data.storage.write(file, ''); await fs.truncate(path.join(data.root, file), size);
    let reads = 0;
    data.storage.adapter.openRead = async function* (name) {
      if (name === file) reads++;
      for await (const chunk of nodeFs.createReadStream(path.join(data.root, name), { highWaterMark: 524288 })) yield new Uint8Array(chunk as Buffer);
    };
    data.storage.adapter.appendBinary = async (name, bytes) => { await fs.appendFile(path.join(data.root, name), new Uint8Array(bytes)); };
    data.engine.settings.lfsThresholdMB = 1; await data.engine.commitLocal('initial');
    data.engine.enableRoutingEvents();
    const handle = await fs.open(path.join(data.root, file), 'r+');
    try { await handle.write(new Uint8Array([1]), 0, 1, 0); } finally { await handle.close(); }
    reads = 0; const changes = await data.engine.changes();
    await data.engine.reviewStatus(changes); assert.equal(reads, 1);
    await data.engine.reviewStatus(await data.engine.changes()); assert.equal(reads, 1);
    data.engine.invalidateFile('attachments', true);
    await data.engine.reviewStatus(changes); assert.equal(reads, 2);
    await data.engine.changes();
    const beforeFileEvent = reads;
    data.engine.invalidateFile(file);
    const reviews = await data.engine.reviewStatus(changes); assert.equal(reads, beforeFileEvent + 1);
    const later = await fs.open(path.join(data.root, file), 'r+');
    try { await later.write(new Uint8Array([2]), 0, 1, 0); } finally { await later.close(); }
    await assert.rejects(data.engine.markReviewed(file, reviews.get(file)!.fingerprint, true), /新修改/);
  } finally { await data.cleanup(); }
});

test('large LFS snapshots use bounded local streams before a cloud migration', async () => {
  const data = await fixture();
  try {
    const nodeFs = await import('node:fs');
    const file = 'large.bin'; const size = 6 * 1048576 + 1;
    await data.storage.write(file, ''); await fs.truncate(path.join(data.root, file), size);
    data.storage.adapter.openRead = async function* (name) {
      for await (const chunk of nodeFs.createReadStream(path.join(data.root, name), { highWaterMark: 524288 })) yield new Uint8Array(chunk as Buffer);
    };
    data.storage.adapter.appendBinary = async (name, bytes) => { await fs.appendFile(path.join(data.root, name), new Uint8Array(bytes)); };
    const read = data.storage.adapter.readBinary;
    data.storage.adapter.readBinary = async name => {
      if (name === file || name.includes('/lfs/objects/')) throw new Error('unexpected full attachment read');
      return read(name);
    };
    data.engine.settings.lfsThresholdMB = 1;
    await data.engine.commitLocal('large attachment');
    const pointer = parsePointer((await data.engine.blob((await data.engine.head())!, file))!);
    assert.equal(pointer?.size, size);
    assert.equal((await fs.stat(path.join(data.root, data.engine.lfs.objectPath(pointer!.oid)))).size, size);
    assert.ok(!(await data.engine.changes()).some(change => change.path === file));
    const handle = await fs.open(path.join(data.root, file), 'r+');
    try { await handle.write(new Uint8Array([1]), 0, 1, 0); } finally { await handle.close(); }
    assert.ok((await data.engine.changes()).some(change => change.path === file && change.kind === '修改'));
    const restore = await fs.open(path.join(data.root, file), 'r+');
    try { await restore.write(new Uint8Array([0]), 0, 1, 0); } finally { await restore.close(); }
    let uploaded = 0; let verified = false;
    const send: Request = async (url, method) => ({ status: 200, headers: {}, body: new TextEncoder().encode(
      url.endsWith('/objects/batch') ? JSON.stringify({ objects: [{ ...pointer, actions: {
        upload: { href: 'https://storage.example/object' }, verify: { href: 'https://storage.example/verify' } } }] })
        : (verified = method === 'POST', '{}')) });
    const lfs = new Lfs(data.storage, send, () => 'example/notes', () => 'token', () => {});
    lfs.uploadFile = async (_url, _headers, source, progress) => {
      for (let start = 0; start < source.size; start += 1048576) {
        const bytes = await source.read(start, Math.min(source.size, start + 1048576)); uploaded += bytes.length;
        await progress(uploaded);
      }
    };
    await lfs.upload([pointer!]);
    assert.equal(uploaded, size); assert.equal(verified, true);
    verified = false; let browserUploaded = 0;
    const fakeFetch = (async (url: string, init?: RequestInit) => {
      if (url.startsWith('resource:')) return new Response(new Blob([await fs.readFile(path.join(data.root, lfs.objectPath(pointer!.oid)))]));
      assert.equal(url, 'https://storage.example/object');
      const blob = init!.body as Blob; browserUploaded = blob.size; return new Response('ok');
    }) as typeof fetch;
    lfs.uploadFile = browserLfsUpload(() => 'resource://cached-object', async () => {}, () => false, () => false, fakeFetch);
    await lfs.upload([pointer!]);
    assert.equal(browserUploaded, size); assert.equal(verified, true);
    data.engine.settings.storageRules = [{ id: 'cloud', name: '大附件', pattern: '**/*.bin', channel: 'cloud', enabled: true },
      { id: 'git', name: '其他', pattern: '', channel: 'git', enabled: true }];
    data.engine.cloudEnabled = true;
    await data.engine.migrateTracked([file]);
    assert.ok(!(await data.engine.committedFiles()).includes(file));
    assert.equal((await fs.stat(path.join(data.root, file))).size, size);
  } finally { await data.cleanup(); }
});

test('large ordinary Git file status does not load current or historical content whole', async () => {
  const data = await fixture();
  try {
    data.engine.settings.lfs = false;
    await data.storage.write('large.raw', new Uint8Array(5 * 1048576 + 1).fill(17));
    await data.engine.commitLocal('ordinary file');
    data.engine.enableRoutingEvents();
    const nodeFs = await import('node:fs');
    let streamedReads = 0;
    data.storage.adapter.openRead = async function* (name) {
      if (name === 'large.raw') streamedReads++;
      for await (const chunk of nodeFs.createReadStream(path.join(data.root, name), { highWaterMark: 524288 })) yield new Uint8Array(chunk as Buffer);
    };
    const read = data.storage.adapter.readBinary;
    data.storage.adapter.readBinary = async name => {
      if (name === 'large.raw') throw new Error('unexpected whole current file read');
      return read(name);
    };
    const blob = data.engine.blob.bind(data.engine);
    data.engine.blob = async (ref, name, cache) => {
      if (name === 'large.raw') throw new Error('unexpected whole historical file read');
      return blob(ref, name, cache);
    };
    assert.deepEqual(await data.engine.changes(), []);
    assert.deepEqual(await data.engine.changes(), []);
    assert.equal(streamedReads, 1);
    const file = await fs.open(path.join(data.root, 'large.raw'), 'r+');
    try { await file.write(new Uint8Array([18]), 0, 1, 0); } finally { await file.close(); }
    data.engine.invalidateFile('large.raw');
    assert.deepEqual(await data.engine.changes(), [{ path: 'large.raw', kind: '修改' }]);
    assert.equal(streamedReads, 2);
  } finally { await data.cleanup(); }
});

test('large LFS downloads are verified and installed without whole-file reads', async () => {
  const remote = await remoteFixture(); const one = await fixture(); const two = await fixture();
  const settings = { ...defaults, repository: 'example/notes', lfsThresholdMB: 1 };
  const first = new Engine(one.storage, remote.send, { ...settings }, () => 'test');
  const second = new Engine(two.storage, remote.send, { ...settings }, () => 'test');
  try {
    const nodeFs = await import('node:fs');
    two.storage.adapter.openRead = async function* (name) {
      for await (const chunk of nodeFs.createReadStream(path.join(two.root, name), { highWaterMark: 524288 })) yield new Uint8Array(chunk as Buffer);
    };
    two.storage.adapter.appendBinary = async (name, bytes) => { await fs.appendFile(path.join(two.root, name), new Uint8Array(bytes)); };
    const read = two.storage.adapter.readBinary;
    two.storage.adapter.readBinary = async name => {
      if (name === 'video.bin' || name.includes('/lfs/objects/')) throw new Error('unexpected full attachment read');
      return read(name);
    };
    const original = new Uint8Array(6 * 1048576 + 3).fill(42);
    await one.storage.write('video.bin', original); await first.sync();
    const ranges: number[] = []; let interrupted = false;
    second.lfs.downloadPart = async (url, _headers, start, end) => {
      ranges.push(end - start);
      if (start && !interrupted) { interrupted = true; throw new Error('connection interrupted'); }
      return (await remote.send(url, 'GET')).body.slice(start, end);
    };
    await assert.rejects(second.sync(), /connection interrupted/);
    assert.equal(await two.storage.adapter.exists('video.bin'), false);
    ranges.length = 0;
    await second.sync();
    assert.deepEqual(await fs.readFile(path.join(two.root, 'video.bin')), Buffer.from(original));
    assert.deepEqual(ranges, [2 * 1048576 + 3]);
    await one.storage.write('video.bin', new Uint8Array(original.length).fill(77)); await first.sync();
    second.lfs.downloadPart = async (url, _headers, start, end) => (await remote.send(url, 'GET')).body.slice(start, end);
    await second.sync();
    assert.deepEqual(await fs.readFile(path.join(two.root, 'video.bin')), Buffer.alloc(original.length, 77));
    await one.storage.write('video.bin', new Uint8Array(original.length).fill(88)); await first.sync();
    let fetched = false; let editedDuringDownload = false;
    second.lfs.downloadPart = async (url, _headers, start, end) => {
      fetched = true;
      if (!editedDuringDownload) { editedDuringDownload = true; await fs.writeFile(path.join(two.root, 'video.bin'), 'edited while downloading'); }
      return (await remote.send(url, 'GET')).body.slice(start, end);
    };
    await assert.rejects(second.sync(), /冲突/);
    assert.equal(fetched, true);
    assert.equal(await fs.readFile(path.join(two.root, 'video.bin'), 'utf8'), 'edited while downloading');
    const versions = await second.conflictVersions('video.bin');
    assert.equal(parsePointer(versions.local!)?.size, Buffer.byteLength('edited while downloading'));
    assert.ok((await second.transaction())?.conflicts.includes('video.bin'));
    await second.resolve('video.bin', 'remote');
    assert.equal(fetched, true);
    assert.deepEqual(await fs.readFile(path.join(two.root, 'video.bin')), Buffer.alloc(original.length, 88));
  } finally { await one.cleanup(); await two.cleanup(); await remote.cleanup(); }
});

test('restoring a large LFS version saves current content and avoids whole-file reads', async () => {
  const remote = await remoteFixture(); const local = await fixture();
  const settings = { ...defaults, repository: 'example/notes', lfsThresholdMB: 1 };
  const engine = new Engine(local.storage, remote.send, settings, () => 'test');
  try {
    const nodeFs = await import('node:fs');
    local.storage.adapter.openRead = async function* (name) {
      for await (const chunk of nodeFs.createReadStream(path.join(local.root, name), { highWaterMark: 524288 })) yield new Uint8Array(chunk as Buffer);
    };
    local.storage.adapter.appendBinary = async (name, bytes) => { await fs.appendFile(path.join(local.root, name), new Uint8Array(bytes)); };
    const original = new Uint8Array(6 * 1048576 + 1).fill(31);
    const changed = new Uint8Array(original.length).fill(45);
    await local.storage.write('video.bin', original); await engine.sync();
    const old = (await engine.head())!;
    await local.storage.write('video.bin', changed);
    const read = local.storage.adapter.readBinary;
    local.storage.adapter.readBinary = async name => {
      if (name === 'video.bin' || name.includes('/lfs/objects/')) throw new Error('unexpected full attachment read');
      return read(name);
    };
    engine.lfs.downloadPart = async (url, _headers, start, end) => (await remote.send(url, 'GET')).body.slice(start, end);
    await engine.restore(old, 'video.bin');
    assert.deepEqual(await fs.readFile(path.join(local.root, 'video.bin')), Buffer.from(original));
    const saved = parsePointer((await engine.blob((await engine.head())!, 'video.bin'))!);
    assert.equal(saved?.oid, await hash(changed));
  } finally { await local.cleanup(); await remote.cleanup(); }
});

test('large LFS files still require a choice when streaming file interfaces are unavailable', async () => {
  const remote = await remoteFixture(); const one = await fixture(); const two = await fixture();
  const settings = { ...defaults, repository: 'example/notes', lfsThresholdMB: 1 };
  let downloads = 0;
  const send: Request = async (...args) => { if (args[0].startsWith('https://lfs.example/') && args[1] === 'GET') downloads++; return remote.send(...args); };
  const first = new Engine(one.storage, remote.send, { ...settings }, () => 'test');
  const second = new Engine(two.storage, send, { ...settings }, () => 'test');
  try {
    const original = new Uint8Array(5 * 1048576).fill(12);
    await one.storage.write('video.bin', original); await first.sync(); await second.sync();
    await one.storage.write('video.bin', new Uint8Array(original.length).fill(33)); await first.sync(); downloads = 0;
    await assert.rejects(second.sync(), /冲突/);
    assert.equal(downloads, 0); assert.deepEqual(await two.storage.read('video.bin'), original);
    await second.resolve('video.bin', 'local'); await second.sync();
    assert.equal(downloads, 0); assert.deepEqual(await two.storage.read('video.bin'), original);
    await assert.rejects(first.sync(), /冲突/); await first.resolve('video.bin', 'remote'); await first.sync();
    await one.storage.write('video.bin', new Uint8Array(original.length).fill(33)); await first.sync();
    await assert.rejects(second.sync(), /冲突/);
    await second.resolve('video.bin', 'remote');
    assert.equal(downloads, 1); assert.equal((await two.storage.read('video.bin'))[0], 33);
  } finally { await one.cleanup(); await two.cleanup(); await remote.cleanup(); }
});

test('LFS sends authorization only to GitHub and checks downloaded hashes', async () => {
  const fixtureData = await fixture(); const { storage } = fixtureData;
  try {
    const calls: { url: string; headers: Record<string, string> }[] = [];
    const original = new TextEncoder().encode('image-data');
    let pointer: { oid: string; size: number };
    const send: Request = async (url, method, headers = {}, body) => {
      calls.push({ url, headers });
      if (url.endsWith('/objects/batch')) {
        const data = JSON.parse(body as string); const operation = data.operation;
        return { status: 200, headers: {}, body: new TextEncoder().encode(JSON.stringify({ objects: [{ ...pointer,
          actions: operation === 'upload' ? { upload: { href: 'https://storage.example/object', header: { 'X-Signed': 'yes' } } } : { download: { href: 'https://storage.example/object' } } }] })) };
      }
      return { status: 200, headers: {}, body: method === 'GET' ? original : new Uint8Array() };
    };
    const lfs = new Lfs(storage, send, () => 'example/notes', () => 'secret-token', () => {});
    const bytes = await lfs.clean(original); pointer = parsePointer(bytes)!;
    await lfs.upload([pointer]); await storage.remove(lfs.objectPath(pointer.oid));
    assert.deepEqual(await lfs.smudge(bytes), original);
    assert.ok(calls.filter(call => call.url.includes('github.com')).every(call => call.headers.Authorization));
    assert.ok(calls.filter(call => call.url.includes('storage.example')).every(call => !call.headers.Authorization));
  } finally { await fixtureData.cleanup(); }
});

test('apply validates preservation rules only when a path could be removed', async () => {
  const data = await fixture();
  try {
    await data.storage.write('note.md', 'retained');
    await data.engine.commitLocal('known state');
    const malformed = '# BEGIN easy-github routing\n/missing-end.md\n';
    await data.storage.write('.gitignore', malformed);
    await data.storage.write(TREE + '/.gitignore', malformed);
    await git.add({ ...data.engine.options, filepath: '.gitignore' });
    await git.commit({ ...data.engine.options, message: 'malformed remote rules', author: data.engine.author });
    const apply = Reflect.get(data.engine, 'apply').bind(data.engine);
    const pending = { phase: 'apply', base: {}, bootstrap: false, conflicts: [], resolved: [], applied: [] };
    await apply(pending);
    assert.equal(await data.storage.text('note.md'), 'retained');
    const protectedFile = '.obsidian/plugins/easynotessync/preferences.json';
    const cloudFile = 'cloud-copy.pdf';
    const completedFile = 'already-applied.md';
    const saved = 'keep these exact bytes';
    const savedHash = await hash(new TextEncoder().encode(saved));
    const skipped = [protectedFile, cloudFile, completedFile];
    for (const path of skipped) await data.storage.write(path, saved);
    data.engine.cloudOwned.add(cloudFile);
    const base = Object.fromEntries(skipped.map(path => [path, savedHash]));
    await apply({ ...pending, base, applied: [completedFile] });
    for (const path of skipped) assert.equal(await data.storage.text(path), saved);

    const deletion = 'untracked-copy.md';
    await data.storage.write(deletion, saved);
    await assert.rejects(apply({ ...pending, applied: [completedFile], base: { ...base, [deletion]: savedHash } }), /插件规则区域不完整/);
    for (const path of [...skipped, deletion]) assert.equal(await data.storage.text(path), saved);
  } finally { await data.cleanup(); }
});

test('applying a remote change checkpoints that file and batches unchanged paths', async () => {
  const remote = await remoteFixture(); const source = await fixture(); const receiver = await fixture();
  const settings = { ...defaults, repository: 'example/notes', lfs: false };
  const writer = new Engine(source.storage, remote.send, { ...settings }, () => 'test');
  const reader = new Engine(receiver.storage, remote.send, { ...settings }, () => 'test');
  try {
    for (let index = 0; index < 8; index++) await source.storage.write(`note-${index}.md`, 'initial');
    await writer.sync(); await reader.sync();
    await source.storage.write('note-3.md', 'remote edit');
    await writer.sync();
    const original = receiver.storage.atomicJson.bind(receiver.storage);
    const checkpoints: string[][] = [];
    receiver.storage.atomicJson = async (path, value) => {
      if (path === '.easy-github/transaction.json' && (value as { phase?: string }).phase === 'apply')
        checkpoints.push([...(value as { applied: string[] }).applied]);
      return original(path, value);
    };
    await reader.sync();
    assert.equal(await receiver.storage.text('note-3.md'), 'remote edit');
    assert.equal(await reader.transaction(), null);
    assert.equal(checkpoints.length, 3);
    assert.ok(checkpoints[1].includes('note-3.md'));
    assert.equal(checkpoints[2].length, 8);
  } finally { await receiver.cleanup(); await source.cleanup(); await remote.cleanup(); }
});

test('apply journal preserves edits made during synchronization and survives restart', async () => {
  const fixtureData = await fixture(); const { engine, storage } = fixtureData;
  try {
    await storage.write('note.md', 'before'); await engine.commitLocal('base');
    const { hash } = await import('../src/storage');
    await storage.atomicJson('.easy-github/transaction.json', { phase: 'apply', base: { 'note.md': await hash(new TextEncoder().encode('before')) },
      bootstrap: false, conflicts: [], resolved: [], applied: [] });
    await storage.write(`${TREE}/note.md`, 'remote'); await git.add({ ...engine.options, filepath: 'note.md' });
    await git.commit({ ...engine.options, author: engine.author, message: 'remote' });
    await storage.write('note.md', 'new edit while syncing');
    // No network is reached until local apply is resolved.
    await assert.rejects(engine.sync(), /本地内容/);
    assert.equal(await storage.text('note.md'), 'new edit while syncing');
    assert.deepEqual((await engine.transaction())?.conflicts, ['note.md']);
    await engine.resolve('note.md', 'local');
    await assert.rejects(engine.sync(), /network disabled/);
    assert.equal(await storage.text('note.md'), 'new edit while syncing');
    assert.equal(await engine.transaction(), null);
  } finally { await fixtureData.cleanup(); }
});

test('history restore uses the application writer and preserves edits made before replacement', async () => {
  const fixtureData = await fixture(); const { storage } = fixtureData;
  let writeAttempts = 0;
  const appStorage = new Storage(storage.adapter, async () => {
    writeAttempts++;
    await storage.write('note.md', 'new edit before replacement');
    return false;
  });
  const engine = new Engine(appStorage, async () => { throw new Error('offline'); }, { ...defaults, repository: 'example/notes' }, () => 'test');
  try {
    await storage.write('note.md', 'old version'); await engine.commitLocal('old');
    const old = (await engine.head())!;
    await storage.write('note.md', 'before restore');
    await assert.rejects(engine.restore(old, 'note.md'), /发生修改/);
    assert.equal(writeAttempts, 1);
    assert.equal(await storage.text('note.md'), 'new edit before replacement');
    assert.equal(new TextDecoder().decode((await engine.blob((await engine.head())!, 'note.md'))!), 'before restore');
  } finally { await fixtureData.cleanup(); }
});

test('history restore rejects changes made after the confirmation preview', async () => {
  const { engine, storage, cleanup } = await fixture();
  try {
    await storage.write('note.md', 'old version'); await engine.commitLocal('old');
    const old = (await engine.head())!;
    await storage.write('note.md', 'before restore');
    const preview = await engine.previewFileState('note.md');
    await storage.write('note.md', 'edited after preview');
    await assert.rejects(engine.restore(old, 'note.md', preview.signature), /发生修改/);
    assert.equal(await storage.text('note.md'), 'edited after preview');
    assert.equal(await engine.head(), old);
    const refreshed = await engine.previewFileState('note.md');
    await engine.restore(old, 'note.md', refreshed.signature);
    assert.equal(await storage.text('note.md'), 'old version');
    assert.equal(new TextDecoder().decode((await engine.blob((await engine.head())!, 'note.md'))!), 'edited after preview');
  } finally { await cleanup(); }
});

test('conflict replacement keeps the conflict open when the application reports a newer edit', async () => {
  const fixtureData = await fixture(); const { storage } = fixtureData;
  const appStorage = new Storage(storage.adapter, async () => {
    await storage.write('note.md', 'newer local edit');
    return false;
  });
  const engine = new Engine(appStorage, async () => { throw new Error('offline'); }, { ...defaults, repository: 'example/notes' }, () => 'test');
  try {
    await storage.write('note.md', 'remote'); await engine.commitLocal('remote');
    await storage.write('note.md', 'local');
    await storage.atomicJson('.easy-github/transaction.json', { phase: 'apply', base: {}, bootstrap: false,
      conflicts: ['note.md'], resolved: [], applied: [] });
    await assert.rejects(engine.resolve('note.md', 'remote'), /发生修改/);
    assert.equal(await storage.text('note.md'), 'newer local edit');
    assert.deepEqual((await engine.transaction())?.conflicts, ['note.md']);
  } finally { await fixtureData.cleanup(); }
});

test('timers, attributes and OpenSSH key structure', () => {
  assert.equal(due({ autoSync: true, intervalMinutes: 30, lastSuccess: 1000 }, 1801000), true);
  assert.equal(due({ autoSync: true, intervalMinutes: 30, lastSuccess: 1000 }, 1800999), false);
  assert.equal(due({ autoSync: true, intervalMinutes: 30, lastSuccess: 1000 }, 1801000, 2000000), false);
  assert.equal(trackedByLfs('images/a.png', '*.png filter=lfs diff=lfs merge=lfs -text'), true);
  const keys = generateKeys('test');
  const bytes = Buffer.from(keys.privateKey.split('\n').slice(1, -2).join(''), 'base64');
  assert.equal(bytes.subarray(0, 15).toString(), 'openssh-key-v1\0');
  // Node does not import OpenSSH private keys, so validate public encoding and seed via PKCS#8.
  const blob = Buffer.from(keys.publicKey.split(' ')[1], 'base64');
  assert.equal(blob.subarray(4, 15).toString(), 'ssh-ed25519');
  let cursor = 15;
  const readField = () => { const size = bytes.readUInt32BE(cursor); cursor += 4; const value = bytes.subarray(cursor, cursor + size); cursor += size; return value; };
  readField(); readField(); readField(); cursor += 4; readField();
  const privateBlob = readField();
  assert.equal(privateBlob.readUInt32BE(0), privateBlob.readUInt32BE(4));
  const seedOffset = 8 + 4 + 11 + 4 + 32 + 4;
  const seed = privateBlob.subarray(seedOffset, seedOffset + 32);
  const privateKey = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]), format: 'der', type: 'pkcs8' });
  const publicKey = createPublicKey(privateKey).export({ format: 'der', type: 'spki' });
  assert.deepEqual(publicKey.subarray(-32), blob.subarray(-32));
});

test('whole merge choice rejects a replaced transaction and applies the selected commit without a diff', async () => {
  const remote = await remoteFixture(); const a = await fixture(); const b = await fixture();
  const settings = { ...defaults, repository: 'example/notes', lfs: false };
  const first = new Engine(a.storage, remote.send, { ...settings }, () => 'test');
  const second = new Engine(b.storage, remote.send, { ...settings }, () => 'test');
  try {
    await a.storage.write('note.md', 'base'); await first.sync(); await second.sync();
    await a.storage.write('note.md', 'remote'); await first.sync();
    await b.storage.write('note.md', 'local'); await assert.rejects(second.sync(), /双方修改/);
    const txn = (await second.transaction())!;
    second.conflictVersions = async () => { throw Error('unexpected conflict content preview'); };
    await assert.rejects(second.resolveMergeSide('note.md', 'remote', { ...txn, theirs: 'stale' }), /冲突内容已发生变化/);
    await second.resolveMergeSide('note.md', 'remote', txn);
    await second.sync();
    assert.equal(await b.storage.text('note.md'), 'remote');
  } finally { await a.cleanup(); await b.cleanup(); await remote.cleanup(); }
});

test('batch region choices synchronize mixed results and reject stale sources before any write', async () => {
  const remote = await remoteFixture(); const a = await fixture(); const b = await fixture();
  const settings = { ...defaults, repository: 'example/notes', lfs: false };
  const first = new Engine(a.storage, remote.send, { ...settings }, () => 'test');
  const second = new Engine(b.storage, remote.send, { ...settings }, () => 'test');
  try {
    await a.storage.write('note.md', 'one\n\ntwo\n\nthree\n'); await first.sync(); await second.sync();
    await a.storage.write('note.md', 'remote one\n\ntwo\n\nremote three\n'); await first.sync();
    await b.storage.write('note.md', 'local one\n\ntwo\n\nlocal three\n');
    await assert.rejects(second.sync(), /双方修改/);
    const versions = await second.conflictVersions('note.md');
    const plan = conflictPlan(versions);
    assert.equal(plan.blocks.length, 2);
    const fingerprint = await conflictFingerprint(versions);
    const transaction = (await second.transaction())!;
    transaction.base['unrelated.md'] = 'a'.repeat(64);
    await b.storage.atomicJson('.easy-github/transaction.json', transaction);
    assert.equal(await conflictFingerprint(await second.conflictVersions('note.md')), fingerprint);
    delete transaction.base['unrelated.md'];
    await b.storage.atomicJson('.easy-github/transaction.json', transaction);
    const edited = assembleConflict(plan, ['local', 'remote']);
    await assert.rejects(second.resolveConflicts([{ path: 'note.md', choice: 'edit', edited, fingerprint: 'stale' }]), /发生变化/);
    assert.deepEqual((await second.transaction())?.conflicts, ['note.md']);
    await second.resolveConflicts([{ path: 'note.md', choice: 'edit', edited, fingerprint }]);
    await second.sync(); await first.sync();
    assert.equal(await a.storage.text('note.md'), 'local one\n\ntwo\n\nremote three\n');
    assert.equal(await b.storage.text('note.md'), await a.storage.text('note.md'));

    // Apply-stage conflicts read the live vault, so a changed second file must prevent the entire batch.
    await b.storage.write('other.md', 'local other');
    await b.storage.atomicJson('.easy-github/transaction.json', { id: 'apply-batch', phase: 'apply', base: {}, bootstrap: false,
      conflicts: ['note.md', 'other.md'], resolved: [], applied: [] });
    const selections = await Promise.all(['note.md', 'other.md'].map(async path => ({ path, choice: 'remote' as const,
      fingerprint: await conflictFingerprint(await second.conflictVersions(path)) })));
    const applyTxn = (await second.transaction())!;
    const applyHead = await second.head();
    const oldStat = await b.storage.adapter.stat('other.md');
    const beforeEdit = (await second.previewFileState('other.md')).signature;
    await b.storage.write('other.md', 'newer local');
    const stat = b.storage.adapter.stat.bind(b.storage.adapter);
    b.storage.adapter.stat = path => path === 'other.md' ? Promise.resolve(oldStat) : stat(path);
    second.invalidateFile('other.md');
    await assert.rejects(second.resolveApplySide('other.md', 'remote', applyTxn, applyHead, beforeEdit), /发生变化/);
    assert.equal(await b.storage.text('other.md'), 'newer local');
    const nativeFs = await import('node:fs');
    const filename = path.join(b.root, 'other.md');
    const fixedTime = 1700000000;
    await fs.utimes(filename, fixedTime, fixedTime);
    b.storage.nativeVaultFileIdentity = name => nativeFileIdentity(nativeFs, path.join(b.root, name));
    const beforeExternalEdit = await second.previewFileState('other.md');
    const replacement = filename + '.replacement';
    await fs.writeFile(replacement, 'third local');
    await fs.utimes(replacement, fixedTime, fixedTime);
    await fs.rename(replacement, filename);
    await assert.rejects(second.resolveApplySide('other.md', 'remote', applyTxn, applyHead, beforeExternalEdit.signature), /发生变化/);
    assert.equal(await b.storage.text('other.md'), 'third local');
    b.storage.adapter.stat = stat;
    await assert.rejects(second.resolveConflicts(selections), /发生变化/);
    assert.deepEqual((await second.transaction())?.conflicts, ['note.md', 'other.md']);
    const retry = await Promise.all(['note.md', 'other.md'].map(async path => ({ path, choice: 'remote' as const,
      fingerprint: await conflictFingerprint(await second.conflictVersions(path)) })));
    const update = b.storage.guardedUpdate.bind(b.storage);
    b.storage.guardedUpdate = async (path, before, after) => {
      if (path === 'other.md') throw new Error('simulated write failure');
      return update(path, before, after);
    };
    await assert.rejects(second.resolveConflicts(retry), /simulated write failure/);
    assert.deepEqual((await second.transaction())?.conflicts, ['other.md']);
    assert.ok((await second.transaction())?.resolved.includes('note.md'));
    b.storage.guardedUpdate = update;
    const live = await second.previewFileState('other.md');
    await second.resolveApplySide('other.md', 'remote', applyTxn, applyHead, live.signature);
    assert.deepEqual((await second.transaction())?.conflicts, []);
  } finally { await a.cleanup(); await b.cleanup(); await remote.cleanup(); }
});

async function existingFixture(remote: Awaited<ReturnType<typeof remoteFixture>>, options: { autocrlf?: boolean } = {}) {
  const data = await fixture();
  const native = (...args: string[]) => execFileSync('git', ['-C', data.root, ...args], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
  execFileSync('git', ['clone', '--no-hardlinks', path.join(remote.root, 'notes.git'), data.root], { stdio: 'pipe', env: { ...process.env, GIT_LFS_SKIP_SMUDGE: '1' } });
  native('config', 'user.name', 'Desktop author'); native('config', 'user.email', 'desktop@example.com');
  native('config', 'core.autocrlf', String(options.autocrlf ?? false));
  native('remote', 'set-url', 'origin', 'git@github.com:example/notes.git');
  const engine = new Engine(data.storage, remote.send, { ...defaults, repository: 'example/notes', lfs: false,
    repositoryMode: 'existing', existingRemote: 'origin' }, () => 'test');
  return { ...data, native, engine };
}

test('remote check discards the result if repository configuration is replaced during the request', async () => {
  const remote = await remoteFixture(); const seed = await fixture();
  let clone: Awaited<ReturnType<typeof existingFixture>> | undefined;
  try {
    const source = new Engine(seed.storage, remote.send, { ...defaults, repository: 'example/notes', lfs: false }, () => 'test');
    await seed.storage.write('base.md', 'base'); await source.sync();
    let beforeResponse: (() => Promise<void>) | undefined;
    clone = await existingFixture({ ...remote, send: async (...args) => {
      await beforeResponse?.();
      return remote.send(...args);
    } });
    const { engine, storage } = clone;
    await engine.checkRemote();
    const statePath = '.easy-github/remote-state.json';
    const previous = await storage.text(statePath);
    const config = await storage.text('.git/config');
    for (const [original, replacement, expected] of [
      ['refs/heads/main', 'refs/heads/different', /远程分支配置已变化/],
      ['git@github.com:example/notes.git', 'git@github.com:example/other.git', /本地远程地址已变化/],
    ] as const) {
      beforeResponse = async () => {
        beforeResponse = undefined;
        await storage.write('.git/config', config.replace(original, replacement));
      };
      await assert.rejects(engine.checkRemote(), expected);
      assert.equal(await storage.text(statePath), previous);
      await storage.write('.git/config', config);
    }
  } finally { await clone?.cleanup(); await seed.cleanup(); await remote.cleanup(); }
});

test('automatic Git check rejects a changed Desktop binding and detects a new commit on the same branch', async () => {
  const remote = await remoteFixture(); const seed = await fixture();
  let clone: Awaited<ReturnType<typeof existingFixture>> | undefined;
  try {
    const source = new Engine(seed.storage, remote.send, { ...defaults, repository: 'example/notes', lfs: false }, () => 'test');
    await seed.storage.write('base.md', 'base'); await source.sync();
    let change: (() => void) | undefined;
    clone = await existingFixture({ ...remote, send: async (...args) => {
      const response = await remote.send(...args);
      const action = change;
      change = undefined;
      action?.();
      return response;
    } });
    const { engine, storage, native } = clone;
    assert.equal(await engine.needsSync(), false);
    const statePath = '.easy-github/remote-state.json';
    const previous = await storage.text(statePath);
    change = () => { native('switch', '-c', 'other'); };
    await assert.rejects(engine.needsSync(), /本地分支已切换/);
    assert.equal(await storage.text(statePath), previous);
    native('switch', 'main');
    change = () => { native('remote', 'set-url', 'origin', 'git@github.com:example/other.git'); };
    await assert.rejects(engine.needsSync(), /本地远程地址已变化/);
    assert.equal(await storage.text(statePath), previous);
    native('remote', 'set-url', 'origin', 'git@github.com:example/notes.git');
    change = () => { native('commit', '--allow-empty', '-m', 'Desktop update'); };
    assert.equal(await engine.needsSync(), true);
    assert.equal(await storage.text(statePath), previous);
  } finally { await clone?.cleanup(); await seed.cleanup(); await remote.cleanup(); }
});

test('sync packed cache reuses compressible objects and skips oversized compressed entries', async () => {
  const data = await fixture();
  try {
    data.storage.adapter.getResourcePath = name => 'https://local.invalid/' + name;
    const packed = new PackedStore(data.storage, GITDIR);
    const objects = new Map([
      ['a'.repeat(40), new Uint8Array(1024 * 1024).fill(65)],
      ['b'.repeat(40), new Uint8Array(randomBytes(600 * 1024))],
    ]);
    const reads: string[] = [];
    packed.object = async oid => {
      reads.push(oid);
      return { type: 'blob', bytes: objects.get(oid)! };
    };
    const engine = data.engine as unknown as { syncReadOptions(store: PackedStore): typeof data.engine.options };
    const { fs: gitFs } = engine.syncReadOptions(packed);
    for (const oid of objects.keys()) {
      const file = `/${GITDIR}/objects/${oid.slice(0, 2)}/${oid.slice(2)}`;
      const first = await gitFs.promises.readFile(file);
      const second = await gitFs.promises.readFile(file);
      assert.deepEqual(second, first);
    }
    assert.deepEqual(reads, ['a'.repeat(40), 'b'.repeat(40), 'b'.repeat(40)]);
  } finally { await data.cleanup(); }
});

test('applying a packed checkout reuses the same pack across tree, checkout and blob reads', async () => {
  const remote = await remoteFixture(); const seed = await fixture();
  let clone: Awaited<ReturnType<typeof existingFixture>> | undefined;
  try {
    const source = new Engine(seed.storage, remote.send, { ...defaults, repository: 'example/notes', lfs: false }, () => 'test');
    await seed.storage.write('note.md', 'retained note');
    await seed.storage.mkdir('folder');
    await seed.storage.write('folder/another.md', 'another note');
    await source.sync();
    clone = await existingFixture(remote);
    const { engine, storage, native } = clone;
    native('gc', '--prune=now');
    const head = await engine.head();
    await storage.atomicJson('.easy-github/transaction.json', { phase: 'apply', base: {}, ours: head, theirs: head,
      sharedHead: head, bootstrap: false, conflicts: [], resolved: [], applied: [] });
    const read = storage.adapter.readBinary.bind(storage.adapter);
    let packsDuringApply = 0;
    storage.adapter.readBinary = async file => {
      if (engine.phase === 'apply' && /^\.git\/objects\/pack\/.*\.pack$/.test(file)) packsDuringApply++;
      return read(file);
    };
    await engine.sync();
    assert.equal(packsDuringApply, 1);
    assert.equal(await storage.text('note.md'), 'retained note');
    assert.equal(await storage.text('folder/another.md'), 'another note');
  } finally { await clone?.cleanup(); await seed.cleanup(); await remote.cleanup(); }
});

test('remote verification, merge and apply share packed objects when the local branch is ahead', async () => {
  const remote = await remoteFixture(); const seed = await fixture();
  let clone: Awaited<ReturnType<typeof existingFixture>> | undefined;
  try {
    const source = new Engine(seed.storage, remote.send, { ...defaults, repository: 'example/notes', lfs: false }, () => 'test');
    await seed.storage.write('note.md', 'initial');
    await source.sync();
    clone = await existingFixture(remote);
    const { engine, storage, native } = clone;
    await storage.write('note.md', 'local edit');
    native('add', 'note.md'); native('commit', '-m', 'external local commit');
    native('gc', '--prune=now');
    const localHead = await engine.head();
    const read = storage.adapter.readBinary.bind(storage.adapter);
    let packReads = 0;
    storage.adapter.readBinary = async file => {
      if (['fetch', 'merge', 'apply'].includes(engine.phase) && /^\.git\/objects\/pack\/.*\.pack$/.test(file)) packReads++;
      return read(file);
    };
    await engine.sync();
    assert.equal(packReads, 1);
    assert.equal(await engine.head(), localHead);
    assert.equal(await storage.text('note.md'), 'local edit');
  } finally { await clone?.cleanup(); await seed.cleanup(); await remote.cleanup(); }
});

test('existing clone fetch and push can run through external Git under the plugin locks', async () => {
  const remote = await remoteFixture(); const seed = await fixture();
  let clone: Awaited<ReturnType<typeof existingFixture>> | undefined;
  try {
    const settings = { ...defaults, repository: 'example/notes', lfs: false };
    const source = new Engine(seed.storage, remote.send, settings, () => 'test');
    await seed.storage.write('base.md', 'base'); await source.sync();
    clone = await existingFixture(remote);
    const { engine, storage, root, native } = clone;
    const url = pathToFileURL(path.join(remote.root, 'notes.git')).href;
    // Configure a URL rewrite so native Git resolves the request locally while the binding remains a hosted URL.
    native('config', 'url.' + url + '.insteadOf', remoteConnection(settings).url);
    native('config', '--add', 'url.' + url + '.insteadOf', 'git@github.com:example/notes.git');
    const calls: string[] = [];
    let resetNextFetch = false;
    engine.nativeTransfer = (direction, target, refspec, progress, expected) => {
      calls.push(direction);
      if (direction === 'fetch' && resetNextFetch) {
        resetNextFetch = false;
        return Promise.reject(new Error('fatal: unable to access remote: Recv failure: Connection was reset'));
      }
      return nativeGitTransfer(execFile, 'git', path.join(root, engine.gitdir), root, direction, target, refspec,
        4, undefined, process.env, progress, expected);
    };
    await seed.storage.write('incoming.md', 'remote update'); await source.sync();
    await engine.checkRemote();
    assert.equal(native('rev-parse', 'refs/remotes/origin/main'), await source.head());
    await storage.write('outgoing.md', 'local update'); await engine.sync();
    assert.equal(native('rev-parse', 'refs/remotes/origin/main'), await engine.head());
    await storage.write('outgoing.md', 'another local update'); await engine.sync();
    assert.deepEqual(calls, ['fetch', 'push', 'push']);
    assert.equal(await storage.text('incoming.md'), 'remote update');
    assert.equal(execFileSync('git', ['--git-dir=' + path.join(remote.root, 'notes.git'), 'show', 'main:outgoing.md'], { encoding: 'utf8' }), 'another local update');
    await source.sync();
    await seed.storage.write('incoming.md', 'a newer remote update'); await source.sync();
    await storage.write('unpublished.md', 'retained during failed pull');
    resetNextFetch = true;
    await assert.rejects(engine.sync(), /Connection was reset/);
    const pending = await engine.transaction();
    assert.equal(pending?.phase, 'merge');
    assert.deepEqual(pending?.conflicts, []);
    assert.equal(pending?.theirs, undefined);
    assert.equal(pending?.sharedHead, await engine.head());
    await engine.sync();
    assert.deepEqual(calls, ['fetch', 'push', 'push', 'fetch', 'fetch', 'push']);
    assert.equal(await storage.text('incoming.md'), 'a newer remote update');
    assert.equal(native('log', '--format=%H', '--', 'unpublished.md'), pending?.ours);
    assert.equal(await engine.transaction(), null);
    assert.equal(native('for-each-ref', 'refs/easynotessync'), '');
  } finally { await clone?.cleanup(); await seed.cleanup(); await remote.cleanup(); }
});

test('a Desktop merge can resume a pending unsupported merge only after both histories are included', async () => {
  const remote = await remoteFixture(); const seed = await fixture();
  let clone: Awaited<ReturnType<typeof existingFixture>> | undefined;
  try {
    const source = new Engine(seed.storage, remote.send, { ...defaults, repository: 'example/notes', lfs: false }, () => 'test');
    await seed.storage.write('base.md', 'base'); await source.sync();
    clone = await existingFixture(remote);
    const { native, engine, storage } = clone;
    native('checkout', '-b', 'incoming');
    await storage.write('remote.md', 'remote'); native('add', 'remote.md'); native('commit', '-m', 'incoming');
    const theirs = native('rev-parse', 'HEAD');
    native('checkout', 'main');
    await storage.write('local.md', 'local'); native('add', 'local.md'); native('commit', '-m', 'local');
    const ours = native('rev-parse', 'HEAD');
    await storage.atomicJson('.easy-github/transaction.json', { phase: 'merge', externalMerge: true, ours, theirs,
      sharedHead: ours, base: {}, bootstrap: false, applied: [], resolved: [], conflicts: [] });
    native('commit', '--allow-empty', '-m', 'unrelated local edit');
    await assert.rejects(engine.sync(), /合并本机与远程版本/);
    native('merge', '--no-edit', 'incoming');
    await engine.sync();
    assert.equal(await engine.transaction(), null);
    assert.equal(await storage.text('local.md'), 'local');
    assert.equal(await storage.text('remote.md'), 'remote');
  } finally { await clone?.cleanup(); await seed.cleanup(); await remote.cleanup(); }
});

test('existing Desktop clones reuse packed history and preserve staged protected files, modes and remote config', async () => {
  const remote = await remoteFixture(); const seed = await fixture();
  const first = new Engine(seed.storage, remote.send, { ...defaults, repository: 'example/notes', lfs: false }, () => 'test');
  let clone: Awaited<ReturnType<typeof existingFixture>> | undefined;
  try {
    await seed.storage.write('note.md', 'base\n'); await seed.storage.write('delete.md', 'delete'); await first.sync();
    clone = await existingFixture(remote);
    const { engine, storage, native } = clone;
    await storage.write('.obsidian/state.txt', 'protected base'); await storage.write('script.sh', '#!/bin/sh\necho base\n');
    native('add', '.obsidian/state.txt', 'script.sh'); native('update-index', '--chmod=+x', 'script.sh'); native('commit', '-m', 'desktop history');
    native('gc', '--prune=now'); native('pack-refs', '--all', '--prune');
    const head = native('rev-parse', 'HEAD'); const configuration = await storage.text('.git/config');
const found = await engine.validateExisting();
    assert.equal(found.branch, 'main'); assert.equal(found.repository, 'example/notes'); assert.equal(found.authorName, 'Desktop author');
    assert.equal(await engine.head(), head); assert.equal((await engine.history())[0].oid, head);
    await storage.write('.obsidian/state.txt', 'protected staged'); native('add', '.obsidian/state.txt');
    await storage.write('note.md', 'local change\n'); await storage.write('script.sh', '#!/bin/sh\necho changed\n'); await storage.remove('delete.md');
    await engine.commitLocal('plugin history');
    assert.equal(native('log', '-1', '--format=%s'), 'plugin history');
    assert.equal(native('show', 'HEAD:note.md'), 'local change');
    assert.equal(native('show', 'HEAD:.obsidian/state.txt'), 'protected base');
    assert.equal(native('diff', '--cached', '--name-only'), '.obsidian/state.txt');
    assert.equal(native('show', ':.obsidian/state.txt'), 'protected staged');
    assert.match(native('ls-tree', 'HEAD', 'script.sh'), /^100755 /);
    assert.equal(await storage.text('.git/config'), configuration);
    assert.equal(native('merge-base', '--is-ancestor', head, 'HEAD'), '');
    assert.match(native('check-ignore', '.easy-github/existing-index'), /existing-index/);
    assert.deepEqual(await engine.changes(), []);
    assert.equal(await storage.adapter.exists('.git/index.lock'), false);
  } finally { await clone?.cleanup(); await seed.cleanup(); await remote.cleanup(); }
});

test('existing clone keeps a separately staged version of a note after plugin commit', async () => {
  const remote = await remoteFixture(); const seed = await fixture();
  const first = new Engine(seed.storage, remote.send, { ...defaults, repository: 'example/notes', lfs: false }, () => 'test');
  let clone: Awaited<ReturnType<typeof existingFixture>> | undefined;
  try {
    await seed.storage.write('note.md', 'base'); await first.sync();
    clone = await existingFixture(remote);
    clone.engine.enableRoutingEvents();
    assert.deepEqual(await clone.engine.changes(), []);
    const fs = clone.engine.options.fs.promises;
    const originalReaddir = fs.readdir;
    let mirrorScans = 0;
    fs.readdir = async (path: string) => {
      if (path === '/' + TREE) mirrorScans++;
      return originalReaddir(path);
    };
    await clone.storage.write('note.md', 'staged in Desktop'); clone.native('add', 'note.md');
    await clone.storage.write('note.md', 'later Obsidian edit');
    assert.equal(await clone.engine.commitLocal('plugin save'), true);
    assert.equal(mirrorScans, 1, 'checking staged content should not scan the mirror again');
    assert.equal(clone.native('show', 'HEAD:note.md'), 'later Obsidian edit');
    assert.equal(clone.native('show', ':note.md'), 'staged in Desktop');
    assert.equal(await clone.storage.text('note.md'), 'later Obsidian edit');
    const unchangedHead = clone.native('rev-parse', 'HEAD');
    mirrorScans = 0;
    assert.equal(await clone.engine.commitLocal('no content change'), false);
    assert.equal(mirrorScans, 1);
    assert.equal(clone.native('rev-parse', 'HEAD'), unchangedHead);
    assert.equal(clone.native('show', ':note.md'), 'staged in Desktop');
    clone.native('rm', '--cached', '-f', 'note.md');
    await clone.storage.write('note.md', 'another local edit');
    await clone.engine.commitLocal('second plugin save');
    assert.equal(clone.native('show', 'HEAD:note.md'), 'another local edit');
    assert.throws(() => clone!.native('show', ':note.md'));
    assert.equal(await clone.storage.text('note.md'), 'another local edit');
    await clone.storage.write('new.md', 'new staged'); clone.native('add', 'new.md');
    await clone.storage.write('new.md', 'new working copy');
    await clone.engine.commitLocal('save added note');
    assert.equal(clone.native('show', 'HEAD:new.md'), 'new working copy');
    assert.equal(clone.native('show', ':new.md'), 'new staged');
  } finally { await clone?.cleanup(); await seed.cleanup(); await remote.cleanup(); }
});

test('existing clone rejects an unmerged index before committing local changes', async () => {
  const remote = await remoteFixture(); const seed = await fixture();
  const first = new Engine(seed.storage, remote.send, { ...defaults, repository: 'example/notes', lfs: false }, () => 'test');
  let clone: Awaited<ReturnType<typeof existingFixture>> | undefined;
  try {
    await seed.storage.write('note.md', 'base'); await first.sync();
    clone = await existingFixture(remote);
    const head = clone.native('rev-parse', 'HEAD'); const oid = clone.native('rev-parse', 'HEAD:note.md');
    const entries = `0 ${'0'.repeat(40)}\tnote.md\n100644 ${oid} 1\tnote.md\n100644 ${oid} 2\tnote.md\n`;
    execFileSync('git', ['-C', clone.root, 'update-index', '--index-info'], { input: entries, stdio: ['pipe', 'pipe', 'pipe'] });
    const before = await clone.storage.read('.git/index');
    await clone.storage.write('note.md', 'local edit');
    await assert.rejects(clone.engine.commitLocal('plugin save'), /暂存区.*未解决.*冲突/);
    assert.equal(clone.native('rev-parse', 'HEAD'), head);
    assert.deepEqual(await clone.storage.read('.git/index'), before);
    assert.equal(await clone.storage.text('note.md'), 'local edit');
  } finally { await clone?.cleanup(); await seed.cleanup(); await remote.cleanup(); }
});

test('a Desktop clone rejects incomplete worktrees before saving or syncing and accepts intent-to-add', async t => {
  const remote = await remoteFixture(); const seed = await fixture();
  const source = new Engine(seed.storage, remote.send, { ...defaults, repository: 'example/notes', lfs: false }, () => 'test');
  try {
    await seed.storage.write('note.md', 'original');
    await seed.storage.write('other/private.md', 'tracked outside the selection');
    await source.sync();
    for (const mode of ['--skip-worktree', '--assume-unchanged', '--no-sparse-index', '--sparse-index', '--intent-to-add']) {
      await t.test(mode, async () => {
        const { engine, native, storage, cleanup } = await existingFixture(remote);
        try {
          const file = 'other/private.md';
          if (mode === '--intent-to-add') {
            await storage.write('later.md', 'pending');
            native('add', '-N', 'later.md');
          } else if (mode === '--skip-worktree' || mode === '--assume-unchanged') {
            native('update-index', mode, file);
            await storage.remove(file);
          } else {
            native('sparse-checkout', 'set', '--cone', mode, 'visible');
            assert.equal(await storage.adapter.exists(file), false);
            if (mode === '--sparse-index') assert.match(native('ls-files', '--sparse'), /other\//);
          }
          const head = native('rev-parse', 'HEAD');
          const index = await storage.read('.git/index');
          await storage.write('note.md', 'unsaved edit');
          if (mode === '--intent-to-add') {
            const intent = native('ls-files', '--debug', 'later.md');
            assert.equal(await engine.commitLocal('local edit'), true);
            assert.equal(native('show', 'HEAD:note.md'), 'unsaved edit');
            assert.equal(native('ls-files', '--debug', 'later.md'), intent);
            return;
          }
          const reason = mode === '--assume-unchanged' ? /assume-unchanged/ : /稀疏检出|skip-worktree/;
          await assert.rejects(engine.commitLocal('local edit'), reason);
          await assert.rejects(engine.sync(), reason);
          assert.equal(native('rev-parse', 'HEAD'), head);
          assert.equal(native('show', 'HEAD:' + file), 'tracked outside the selection');
          assert.deepEqual(await storage.read('.git/index'), index);
          assert.equal(await storage.adapter.exists('.git/index.lock'), false);
          assert.equal(await storage.adapter.exists(file), false);
          assert.equal(await storage.text('note.md'), 'unsaved edit');
          assert.equal(await engine.transaction(), null);
        } finally { await cleanup(); }
      });
    }
  } finally { await seed.cleanup(); await remote.cleanup(); }
});

test('an explicitly staged ignored file remains staged and stays out of plugin commits', async () => {
  const remote = await remoteFixture(); const seed = await fixture();
  const first = new Engine(seed.storage, remote.send, { ...defaults, repository: 'example/notes', lfs: false }, () => 'test');
  let clone: Awaited<ReturnType<typeof existingFixture>> | undefined;
  try {
    await seed.storage.write('note.md', 'base'); await first.sync();
    clone = await existingFixture(remote);
    await clone.storage.write('.gitignore', '*.private\n');
    await clone.storage.write('manual.private', 'staged manually'); clone.native('add', '-f', 'manual.private');
    await clone.storage.write('note.md', 'plugin edit'); await clone.engine.commitLocal('plugin save');
    assert.equal(clone.native('show', 'HEAD:note.md'), 'plugin edit');
    assert.throws(() => clone!.native('show', 'HEAD:manual.private'));
    assert.equal(clone.native('show', ':manual.private'), 'staged manually');
    assert.equal(await clone.storage.text('manual.private'), 'staged manually');
  } finally { await clone?.cleanup(); await seed.cleanup(); await remote.cleanup(); }
});

test('remote merge preserves a separately staged Desktop version', async () => {
  const remote = await remoteFixture(); const seed = await fixture(); const other = await fixture();
  const settings = { ...defaults, repository: 'example/notes', lfs: false };
  const first = new Engine(seed.storage, remote.send, { ...settings }, () => 'test');
  const second = new Engine(other.storage, remote.send, { ...settings }, () => 'test');
  let clone: Awaited<ReturnType<typeof existingFixture>> | undefined;
  try {
    await seed.storage.write('note.md', 'first\n\nmiddle\n\nlast\n'); await first.sync(); await second.sync();
    clone = await existingFixture(remote);
    clone.engine.enableRoutingEvents();
    await clone.engine.changes();
    await clone.storage.write('note.md', 'staged first\n\nmiddle\n\nlast\n'); clone.native('add', 'note.md');
    await clone.storage.write('note.md', 'local first\n\nmiddle\n\nlast\n');
    await other.storage.write('note.md', 'first\n\nmiddle\n\nremote last\n'); await second.sync();
    await clone.engine.sync();
    assert.equal(await clone.storage.text('note.md'), 'local first\n\nmiddle\n\nremote last\n');
    assert.equal(clone.native('show', ':note.md'), 'staged first\n\nmiddle\n\nlast');
    await second.sync(); assert.equal(await other.storage.text('note.md'), await clone.storage.text('note.md'));
  } finally { await clone?.cleanup(); await seed.cleanup(); await other.cleanup(); await remote.cleanup(); }
});

test('shared .git synchronization merges both devices and keeps Desktop commits in the same graph', async () => {
  const remote = await remoteFixture(); const seed = await fixture(); const other = await fixture();
  const settings = { ...defaults, repository: 'example/notes', lfs: false };
  const first = new Engine(seed.storage, remote.send, { ...settings }, () => 'test');
  const second = new Engine(other.storage, remote.send, { ...settings }, () => 'test');
  let clone: Awaited<ReturnType<typeof existingFixture>> | undefined;
  try {
    await seed.storage.write('note.md', 'one\n\ntwo\n\nthree\n'); await first.sync(); await second.sync();
    clone = await existingFixture(remote); const { engine, storage, native } = clone;
    await storage.write('note.md', 'desktop one\n\ntwo\n\nthree\n'); native('add', 'note.md'); native('commit', '-m', 'Desktop commit');
    const desktop = native('rev-parse', 'HEAD');
    await other.storage.write('note.md', 'one\n\ntwo\n\nmobile three\n'); await second.sync();
    await engine.sync(); await second.sync();
    assert.equal(await storage.text('note.md'), 'desktop one\n\ntwo\n\nmobile three\n');
    assert.equal(await other.storage.text('note.md'), await storage.text('note.md'));
    assert.equal(native('diff', '--cached', '--name-only'), '');
    assert.equal(native('diff', '--name-only'), '');
    assert.equal(native('merge-base', '--is-ancestor', desktop, 'HEAD'), '');
    await storage.write('note.md', 'left\n'); await other.storage.write('note.md', 'right\n'); await second.sync();
    await assert.rejects(engine.sync(), /双方修改/);
    assert.equal(native('show', 'HEAD:note.md'), 'left');
    assert.equal(native('diff', '--cached', '--name-only'), '');
    const versions = await engine.conflictVersions('note.md');
    await engine.resolveConflicts([{ path: 'note.md', choice: 'remote', fingerprint: await conflictFingerprint(versions) }]);
    await engine.sync(); await second.sync();
    assert.equal(await storage.text('note.md'), 'right\n');
    assert.equal(native('diff', '--name-only'), '');
  } finally { await clone?.cleanup(); await seed.cleanup(); await other.cleanup(); await remote.cleanup(); }
});

test('cloud migration in a Desktop clone preserves unrelated staged settings', async () => {
  const remote = await remoteFixture(); const seed = await fixture();
  const first = new Engine(seed.storage, remote.send, { ...defaults, repository: 'example/notes', lfs: false }, () => 'test');
  let clone: Awaited<ReturnType<typeof existingFixture>> | undefined;
  try {
    await seed.storage.write('video.mp4', 'base'); await first.sync();
    clone = await existingFixture(remote);
    await clone.storage.write('.obsidian/local.json', 'preserve staged'); clone.native('add', '.obsidian/local.json');
    await clone.storage.write('video.mp4', 'changed');
    clone.engine.settings.storageRules = [{ id: 'cloud', name: '视频', pattern: '**/*.mp4', channel: 'cloud', enabled: true },
      { id: 'git', name: '其他', pattern: '', channel: 'git', enabled: true }];
    clone.engine.cloudEnabled = true;
    await clone.engine.migrateTracked(['video.mp4']);
    assert.equal(await clone.storage.text('video.mp4'), 'changed');
    assert.throws(() => clone!.native('show', 'HEAD:video.mp4'));
    assert.equal(clone.native('show', ':.obsidian/local.json'), 'preserve staged');
    assert.equal(clone.native('diff', '--cached', '--name-only'), '.obsidian/local.json');
  } finally { await clone?.cleanup(); await seed.cleanup(); await remote.cleanup(); }
});

test('existing Windows CRLF worktrees remain clean and retain CRLF after receiving remote changes', async () => {
  const remote = await remoteFixture(); const seed = await fixture();
  const first = new Engine(seed.storage, remote.send, { ...defaults, repository: 'example/notes', lfs: false }, () => 'test');
  let clone: Awaited<ReturnType<typeof existingFixture>> | undefined;
  try {
    await seed.storage.write('note.md', 'base\nline\n'); await first.sync();
    clone = await existingFixture(remote, { autocrlf: true });
    await clone.storage.write('note.md', 'base\r\nline\r\n');
    assert.deepEqual(await clone.engine.changes(), []);
    const before = await clone.engine.head(); await clone.engine.commitLocal('no change');
    assert.equal(await clone.engine.head(), before);
    await seed.storage.write('note.md', 'remote\nline\n'); await first.sync(); await clone.engine.sync();
    assert.equal(await clone.storage.text('note.md'), 'remote\r\nline\r\n');
    assert.deepEqual(await clone.engine.changes(), []);
    assert.equal(clone.native('diff', '--name-only'), '');
  } finally { await clone?.cleanup(); await seed.cleanup(); await remote.cleanup(); }
});

test('native locks and branch changes protect shared repository operations', async () => {
  const remote = await remoteFixture(); const seed = await fixture();
  const first = new Engine(seed.storage, remote.send, { ...defaults, repository: 'example/notes', lfs: false }, () => 'test');
  let clone: Awaited<ReturnType<typeof existingFixture>> | undefined;
  try {
    await seed.storage.write('note.md', 'base'); await first.sync(); clone = await existingFixture(remote);
    await clone.storage.write('.git/index.lock', 'native lock');
    await assert.rejects(clone.engine.commitLocal('blocked'), /其他操作/);
    assert.equal(clone.engine.lastFailurePhase, 'prepare');
    assert.equal(await clone.storage.text('.git/index.lock'), 'native lock'); await clone.storage.remove('.git/index.lock');
    await clone.engine.exclusive(async () => {
      assert.throws(() => clone!.native('update-ref', 'refs/heads/main', clone!.native('rev-parse', 'HEAD')), /lock/);
    });
    clone.native('checkout', '-b', 'other');
    const index = await clone.storage.read('.git/index');
    await assert.rejects(clone.engine.commitLocal('wrong branch'), /分支已切换/);
    assert.deepEqual(await clone.storage.read('.git/index'), index);
    clone.native('checkout', 'main'); await clone.storage.write('.git/MERGE_HEAD', clone.native('rev-parse', 'HEAD'));
    await assert.rejects(clone.engine.commitLocal('unfinished'), /完成当前操作/);
  } finally { await clone?.cleanup(); await seed.cleanup(); await remote.cleanup(); }
});

test('interrupted shared index publication recovers before retry and preserves the committed graph', async () => {
  const remote = await remoteFixture(); const seed = await fixture();
  const first = new Engine(seed.storage, remote.send, { ...defaults, repository: 'example/notes', lfs: false }, () => 'test');
  let clone: Awaited<ReturnType<typeof existingFixture>> | undefined;
  try {
    await seed.storage.write('note.md', 'base'); await first.sync(); clone = await existingFixture(remote);
    await clone.storage.write('note.md', 'new');
    const rename = clone.storage.adapter.rename.bind(clone.storage.adapter);
    clone.storage.adapter.rename = async (from, to) => { if (from === '.git/obsidian-export-index') throw new Error('simulated crash'); return rename(from, to); };
    await assert.rejects(clone.engine.commitLocal('one commit'), /simulated crash/);
    const committed = await clone.engine.head();
    clone.storage.adapter.rename = rename;
    await clone.engine.commitLocal('retry');
    assert.equal(await clone.engine.head(), committed);
    assert.equal(clone.native('diff', '--cached', '--name-only'), '');
    assert.equal(await clone.storage.adapter.exists('.easy-github/index-publication.json'), false);
    assert.equal(await clone.storage.adapter.exists('.git/index.lock'), false);
  } finally { await clone?.cleanup(); await seed.cleanup(); await remote.cleanup(); }
});

test('existing repository locks recover after an interrupted stale lease and clean partial acquisition', async () => {
  const remote = await remoteFixture(); const seed = await fixture();
  const first = new Engine(seed.storage, remote.send, { ...defaults, repository: 'example/notes', lfs: false }, () => 'test');
  let clone: Awaited<ReturnType<typeof existingFixture>> | undefined;
  try {
    await seed.storage.write('note.md', 'base'); await first.sync(); clone = await existingFixture(remote);
    const paths = ['.git/index.lock', '.git/HEAD.lock'];
    for (const path of paths) await clone.storage.write(path + '/obsidian-owner.json', JSON.stringify({ id: 'crashed', updatedAt: Date.now() - 600000, paths }));
    await clone.engine.commitLocal('recovered');
    assert.equal(await clone.storage.adapter.exists('.git/index.lock'), false);
    const mkdir = clone.storage.adapter.mkdir.bind(clone.storage.adapter);
    const denied = new Error('permission denied');
    clone.storage.adapter.mkdir = async path => { if (path === '.git/HEAD.lock') throw denied; return mkdir(path); };
    await assert.rejects(clone.engine.commitLocal('blocked'), error => error === denied);
    await clone.storage.write('.git/HEAD.lock', 'native lock');
    await assert.rejects(clone.engine.commitLocal('blocked'), /其他操作.*\.git\/HEAD\.lock/);
    assert.equal(await clone.storage.text('.git/HEAD.lock'), 'native lock');
    assert.equal(await clone.storage.adapter.exists('.git/index.lock'), false);
  } finally { await clone?.cleanup(); await seed.cleanup(); await remote.cleanup(); }
});

test('legacy empty lock directories recover only with a stale complete set and a plugin journal', async () => {
  const data = await fixture();
  const rmdir = data.storage.adapter.rmdir.bind(data.storage.adapter);
  data.storage.adapter.rmdir = async (directory, recursive) => {
    if (!recursive) throw Object.assign(new Error('Path is a directory'), { code: 'EISDIR' });
    return rmdir(directory, recursive);
  };
  const nativeFs = await import('node:fs');
  const { desktopRemoveEmptyDirectory } = await import('../src/desktop-atomic-install');
  const storage = new Storage(data.storage.adapter, undefined, undefined, undefined, desktopRemoveEmptyDirectory(data.root, nativeFs, path));
  const bridge = new ExistingGit(storage, '.easy-github/tree') as unknown as {
    acquire(branch: string, remote: string, remoteBranch: string): Promise<() => Promise<void>>;
  };
  const paths = ['.git/index.lock', '.git/HEAD.lock', '.git/config.lock', '.git/packed-refs.lock',
    '.git/refs/heads/main.lock', '.git/refs/remotes/origin/main.lock'];
  try {
    for (const lock of paths) await data.storage.mkdir(lock);
    const old = new Date(Date.now() - 600000);
    for (const lock of paths) await fs.utimes(path.join(data.root, lock), old, old);
    await assert.rejects(bridge.acquire('main', 'origin', 'main'), /其他操作/);
    await data.storage.atomicJson('.easy-github/transaction.json', { phase: 'merge' });
    await data.storage.write('.git/HEAD.lock/unknown', 'keep');
    await assert.rejects(bridge.acquire('main', 'origin', 'main'), /其他操作/);
    await data.storage.remove('.git/HEAD.lock/unknown');
    await assert.rejects(bridge.acquire('main', 'origin', 'main'), /其他操作/);
    for (const lock of paths) await fs.utimes(path.join(data.root, lock), old, old);
    const release = await bridge.acquire('main', 'origin', 'main');
    await assert.rejects(bridge.acquire('main', 'origin', 'main'), /EasyNotesSync.*\d+ 秒后重试/);
    await release();
    for (const lock of paths) assert.equal(await data.storage.adapter.exists(lock), false);
    assert.equal(await data.storage.adapter.exists('.easy-github/git-lock-owner.json'), false);
    await data.storage.mkdir('.git/index.lock');
    await fs.utimes(path.join(data.root, '.git/index.lock'), old, old);
    await data.storage.atomicJson('.easy-github/git-lock-owner.json', { id: 'interrupted', updatedAt: old.getTime(), paths: ['.git/index.lock'] });
    const recovered = await bridge.acquire('main', 'origin', 'main'); await recovered();
    assert.equal(await data.storage.adapter.exists('.git/index.lock'), false);
  } finally { await data.cleanup(); }
});

test('directory removal accommodates Obsidian desktop and refuses nonempty folders', async () => {
  const data = await fixture();
  try {
    const removed: string[] = [];
    const rmdir = data.storage.adapter.rmdir.bind(data.storage.adapter);
    data.storage.adapter.rmdir = async (directory, recursive) => {
      assert.equal(recursive, false); removed.push(directory); return rmdir(directory, recursive);
    };
    await data.storage.write('keep/note.md', 'keep');
    await assert.rejects(data.storage.removeEmptyDirectory('keep'), { code: 'ENOTEMPTY' });
    await assert.rejects(data.storage.removeEmptyDirectory('keep/note.md'), { code: 'ENOTDIR' });
    await assert.rejects(data.storage.removeEmptyDirectory('missing'), { code: 'ENOENT' });
    await assert.rejects(data.storage.removeEmptyDirectory('/'), /根目录/);
    assert.deepEqual(removed, []);
    await data.storage.mkdir('empty'); await data.storage.fs().promises.rmdir('/empty');
    assert.deepEqual(removed, ['empty']);
    assert.equal(await data.storage.text('keep/note.md'), 'keep');
  } finally { await data.cleanup(); }
});
test('existing repository LFS files share normal Git pointers and hydrate on the other device', async () => {
  const remote = await remoteFixture(); const seed = await fixture(); const other = await fixture();
  const settings = { ...defaults, repository: 'example/notes', lfsThresholdMB: 0.000001 };
  const first = new Engine(seed.storage, remote.send, { ...settings }, () => 'test');
  const second = new Engine(other.storage, remote.send, { ...settings }, () => 'test');
  let clone: Awaited<ReturnType<typeof existingFixture>> | undefined;
  try {
    const image = new Uint8Array([0, 1, 2, 3]);
    await seed.storage.write('image.png', image); await first.sync();
    clone = await existingFixture(remote); Object.assign(clone.engine.settings, settings);
    await clone.storage.write('image.png', image);
    const changed = new Uint8Array([0, 5, 6, 7, 8]); await clone.storage.write('image.png', changed);
    await clone.engine.sync(); await second.sync();
    assert.deepEqual(await other.storage.read('image.png'), changed);
    assert.ok(parsePointer(new TextEncoder().encode(clone.native('show', 'HEAD:image.png') + '\n')));
    assert.deepEqual(await clone.engine.changes(), []);
  } finally { await clone?.cleanup(); await seed.cleanup(); await other.cleanup(); await remote.cleanup(); }
});

test('existing Desktop LFS and binary status scans stream large files without changing results', async () => {
  const remote = await remoteFixture(); const seed = await fixture();
  const first = new Engine(seed.storage, remote.send, { ...defaults, repository: 'example/notes', lfsThresholdMB: 1 }, () => 'test');
  let clone: Awaited<ReturnType<typeof existingFixture>> | undefined;
  try {
    const original = new Uint8Array(5 * 1048576 + 1).fill(7);
    await seed.storage.write('attachment.bin', original); await first.sync();
    clone = await existingFixture(remote); await clone.storage.write('attachment.bin', original);
    await clone.storage.write('normal.raw', original);
    await clone.storage.write('normal.md', 'line\r\n'.repeat(900000));
    await clone.storage.write('.gitattributes', (await clone.storage.text('.gitattributes')) + '\n*.raw -text\n*.md text\n');
    clone.native('config', 'core.autocrlf', 'true');
    clone.native('add', '.gitattributes', 'normal.raw', 'normal.md'); clone.native('commit', '-m', 'track files');
    const nodeFs = await import('node:fs');
    clone.storage.adapter.openRead = async function* (name) {
      for await (const chunk of nodeFs.createReadStream(path.join(clone!.root, name), { highWaterMark: 524288 })) yield new Uint8Array(chunk as Buffer);
    };
    const read = clone.storage.adapter.readBinary;
    clone.storage.adapter.readBinary = async name => {
      if (name === 'attachment.bin' || name === 'normal.raw' || name === 'normal.md') throw new Error('unexpected full attachment read');
      return read(name);
    };
    assert.deepEqual(await clone.engine.changes(), []);
    const handle = await fs.open(path.join(clone.root, 'attachment.bin'), 'r+');
    try { await handle.write(new Uint8Array([8]), 0, 1, 0); } finally { await handle.close(); }
    assert.deepEqual((await clone.engine.changes()).filter(change => change.path === 'attachment.bin'), [{ path: 'attachment.bin', kind: '修改' }]);
    const raw = await fs.open(path.join(clone.root, 'normal.raw'), 'r+');
    try { await raw.write(new Uint8Array([9]), 0, 1, 0); } finally { await raw.close(); }
    assert.ok((await clone.engine.changes()).some(change => change.path === 'normal.raw' && change.kind === '修改'));
    const text = await fs.open(path.join(clone.root, 'normal.md'), 'r+');
    try { await text.write(new Uint8Array([88]), 0, 1, 0); } finally { await text.close(); }
    assert.ok((await clone.engine.changes()).some(change => change.path === 'normal.md' && change.kind === '修改'));
  } finally { await clone?.cleanup(); await seed.cleanup(); await remote.cleanup(); }
});

test('existing local branches track a differently named upstream branch', async () => {
  const remote = await remoteFixture(); const seed = await fixture();
  const first = new Engine(seed.storage, remote.send, { ...defaults, repository: 'example/notes', lfs: false }, () => 'test');
  let clone: Awaited<ReturnType<typeof existingFixture>> | undefined;
  try {
    await seed.storage.write('note.md', 'base'); await first.sync(); clone = await existingFixture(remote);
    clone.native('branch', '-m', 'writing');
    const found = await clone.engine.validateExisting();
    assert.equal(found.branch, 'writing'); assert.equal(found.remoteBranch, 'main');
    clone.engine.settings.branch = 'writing'; clone.engine.settings.existingRemoteBranch = 'main';
    await clone.storage.write('note.md', 'local'); await clone.engine.sync(); await first.sync();
    assert.equal(await seed.storage.text('note.md'), 'local');
    assert.equal(clone.native('branch', '--show-current'), 'writing');
    assert.equal(clone.native('rev-parse', 'HEAD'), clone.native('rev-parse', 'refs/remotes/origin/main'));
  } finally { await clone?.cleanup(); await seed.cleanup(); await remote.cleanup(); }
});

test('existing Git status reuses unchanged file content and invalidates edits', async () => {
  const remote = await remoteFixture(), seed = await fixture();
  const first = new Engine(seed.storage, remote.send, { ...defaults, repository: 'example/notes', lfs: false }, () => 'test');
  let clone: Awaited<ReturnType<typeof existingFixture>> | undefined;
  try {
    await seed.storage.write('one.md', 'original'); await seed.storage.write('two.md', 'unchanged'); await first.sync();
    clone = await existingFixture(remote); clone.engine.enableRoutingEvents();
    clone.engine.settings.storageRules = [{ id: 'git', name: 'Git', pattern: '', channel: 'git', enabled: true }];
    const read = clone.storage.adapter.readBinary; const hits: string[] = [];
    clone.storage.adapter.readBinary = async path => { if (path === 'one.md' || path === 'two.md') hits.push(path); return read(path); };
    assert.deepEqual(await clone.engine.changes(), []); assert.equal(hits.length, 2);
    const stat = clone.storage.adapter.stat; const lookups: string[] = [];
    clone.storage.adapter.stat = async path => { if (path === 'one.md' || path === 'two.md') lookups.push(path); return stat(path); };
    hits.length = 0; assert.deepEqual(await clone.engine.changes(), []); assert.deepEqual(hits, []);
    assert.deepEqual(lookups.sort(), ['one.md', 'two.md']);
    await clone.storage.write('one.md', 'modified'); clone.engine.invalidateFile('one.md'); hits.length = 0;
    assert.deepEqual(await clone.engine.changes(), [{ path: 'one.md', kind: '修改' }]); assert.deepEqual(hits, ['one.md']);
  } finally { await clone?.cleanup(); await seed.cleanup(); await remote.cleanup(); }
});

test('existing Git status detects external edits without a vault event', async () => {
  const remote = await remoteFixture(), seed = await fixture();
  const first = new Engine(seed.storage, remote.send, { ...defaults, repository: 'example/notes', lfs: false }, () => 'test');
  let clone: Awaited<ReturnType<typeof existingFixture>> | undefined;
  try {
    await seed.storage.write('note.md', 'before'); await first.sync();
    clone = await existingFixture(remote); clone.engine.enableRoutingEvents();
    assert.deepEqual(await clone.engine.changes(), []);
    await fs.writeFile(path.join(clone.root, 'note.md'), 'after!');
    assert.deepEqual(await clone.engine.changes(), [{ path: 'note.md', kind: '修改' }]);
    clone.native('add', '--', 'note.md');
    clone.native('-c', 'user.name=Tester', '-c', 'user.email=test@example.com', 'commit', '-m', 'external');
    assert.deepEqual(await clone.engine.changes(), []);
  } finally { await clone?.cleanup(); await seed.cleanup(); await remote.cleanup(); }
});

test('existing Git status reuses the root ignore result only while its native identity matches', async () => {
  const remote = await remoteFixture(), seed = await fixture();
  const first = new Engine(seed.storage, remote.send, { ...defaults, repository: 'example/notes', lfs: false }, () => 'test');
  let clone: Awaited<ReturnType<typeof existingFixture>> | undefined;
  try {
    const ignore = '.gitignore';
    await seed.storage.write(ignore, '#before\n'); await first.sync();
    clone = await existingFixture(remote); clone.engine.enableRoutingEvents();
    const { storage, engine } = clone;
    await storage.write(ignore, '#before\n');
    let fingerprint: string | undefined = 'before';
    storage.rootIgnoreIdentity = async () => fingerprint;
    const stat = storage.adapter.stat;
    const initial = await stat(ignore);
    storage.adapter.stat = path => path === ignore ? Promise.resolve(initial) : stat(path);
    assert.deepEqual(await engine.changes(), []);
    const read = storage.adapter.readBinary; let hits = 0;
    storage.adapter.readBinary = path => { if (path === ignore) hits++; return read(path); };
    assert.deepEqual(await engine.changes(), []);
    assert.equal(hits, 0);
    await storage.write(ignore, '#after!\n');
    fingerprint = 'after';
    assert.deepEqual(await engine.changes(), [{ path: ignore, kind: '修改' }]);
    assert.equal(hits, 1);
    fingerprint = undefined;
    assert.deepEqual(await engine.changes(), [{ path: ignore, kind: '修改' }]);
    assert.equal(hits, 2);
  } finally { await clone?.cleanup(); await seed.cleanup(); await remote.cleanup(); }
});

test('existing Git status invalidates cached files after a folder rename', async () => {
  const remote = await remoteFixture(), seed = await fixture();
  const first = new Engine(seed.storage, remote.send, { ...defaults, repository: 'example/notes', lfs: false }, () => 'test');
  let clone: Awaited<ReturnType<typeof existingFixture>> | undefined;
  try {
    await seed.storage.write('old/note.md', 'original'); await first.sync();
    clone = await existingFixture(remote); clone.engine.enableRoutingEvents();
    await clone.engine.changes();
    await fs.rename(path.join(clone.root, 'old'), path.join(clone.root, 'new'));
    clone.engine.invalidateFile('old', true); clone.engine.invalidateFile('new', true);
    const changes = await clone.engine.changes();
    assert.ok(changes.some(change => change.path === 'old/note.md' && change.kind === '删除'));
    assert.ok(changes.some(change => change.path === 'new/note.md' && change.kind === '新增'));
  } finally { await clone?.cleanup(); await seed.cleanup(); await remote.cleanup(); }
});

test('existing Git status reuses the commit tree until an external commit changes HEAD', async () => {
  const remote = await remoteFixture(); const seed = await fixture();
  const first = new Engine(seed.storage, remote.send, { ...defaults, repository: 'example/notes', lfs: false }, () => 'test');
  let clone: Awaited<ReturnType<typeof existingFixture>> | undefined;
  try {
    await seed.storage.write('note.md', 'base'); await first.sync();
    clone = await existingFixture(remote);
    const existing = new ExistingGit(clone.storage, '.easy-github/tree');
    const readTree = existing.tree.bind(existing);
    let treeReads = 0;
    existing.tree = async ref => { treeReads++; return readTree(ref); };
    assert.deepEqual(await existing.changes(['note.md'], () => true), []);
    await clone.storage.write('note.md', 'edited');
    assert.deepEqual(await existing.changes(['note.md'], () => true), [{ path: 'note.md', kind: '修改' }]);
    assert.equal(treeReads, 1);
    clone.native('add', '--', 'note.md');
    clone.native('-c', 'user.name=Tester', '-c', 'user.email=test@example.com', 'commit', '-m', 'external commit');
    assert.deepEqual(await existing.changes(['note.md'], () => true), []);
    assert.equal(treeReads, 2);
  } finally { await clone?.cleanup(); await seed.cleanup(); await remote.cleanup(); }
});

test('existing status cache follows external Git attribute changes', async () => {
  const remote = await remoteFixture(), seed = await fixture();
  const first = new Engine(seed.storage, remote.send, { ...defaults, repository: 'example/notes', lfs: false }, () => 'test');
  let clone: Awaited<ReturnType<typeof existingFixture>> | undefined;
  try {
    await seed.storage.write('note.md', 'first\nsecond\n'); await first.sync();
    clone = await existingFixture(remote, { autocrlf: true });
    await clone.storage.write('note.md', 'first\r\nsecond\r\n');
    const existing = new ExistingGit(clone.storage, '.easy-github/tree');
    assert.deepEqual(await existing.changes(['note.md'], () => true, Infinity, true), []);
    await clone.storage.write('.git/info/attributes', '*.md -text\n');
    assert.deepEqual(await existing.changes(['note.md'], () => true, Infinity, true), [{ path: 'note.md', kind: '修改' }]);
    await clone.storage.write('.git/info/attributes', '*.md text\n');
    assert.deepEqual(await existing.changes(['note.md'], () => true, Infinity, true), []);
  } finally { await clone?.cleanup(); await seed.cleanup(); await remote.cleanup(); }
});

test('existing status cache follows external Git line ending configuration', async () => {
  const remote = await remoteFixture(), seed = await fixture();
  const first = new Engine(seed.storage, remote.send, { ...defaults, repository: 'example/notes', lfs: false }, () => 'test');
  let clone: Awaited<ReturnType<typeof existingFixture>> | undefined;
  try {
    await seed.storage.write('note.md', 'first\nsecond\n'); await first.sync();
    clone = await existingFixture(remote, { autocrlf: true });
    await clone.storage.write('note.md', 'first\r\nsecond\r\n');
    const existing = new ExistingGit(clone.storage, '.easy-github/tree');
    assert.deepEqual(await existing.changes(['note.md'], () => true, Infinity, true), []);
    clone.native('config', 'core.autocrlf', 'false');
    assert.deepEqual(await existing.changes(['note.md'], () => true, Infinity, true), [{ path: 'note.md', kind: '修改' }]);
    clone.native('config', 'core.autocrlf', 'true');
    assert.deepEqual(await existing.changes(['note.md'], () => true, Infinity, true), []);
  } finally { await clone?.cleanup(); await seed.cleanup(); await remote.cleanup(); }
});

test('existing attributes preserve binary text bytes and explicit LF with Windows autocrlf', async () => {
  const remote = await remoteFixture(); const seed = await fixture();
  const first = new Engine(seed.storage, remote.send, { ...defaults, repository: 'example/notes', lfs: false }, () => 'test');
  let clone: Awaited<ReturnType<typeof existingFixture>> | undefined;
  try {
    await seed.storage.write('.gitattributes', '*.raw -text\n*.md text eol=lf\n');
    await seed.storage.write('exact.raw', '\ufefffirst\r\nsecond\r\n'); await seed.storage.write('note.md', 'base\n'); await first.sync();
    clone = await existingFixture(remote, { autocrlf: true });
    await clone.storage.write('note.md', 'base\n');
    assert.deepEqual(await clone.engine.changes(), []);
    const previous = await clone.engine.head(); await clone.engine.commitLocal('no changes'); assert.equal(await clone.engine.head(), previous);
    await clone.storage.write('exact.raw', '\ufeffchanged\r\nsecond\r\n'); await clone.engine.commitLocal('exact bytes');
    assert.deepEqual(await clone.engine.blob((await clone.engine.head())!, 'exact.raw'), new TextEncoder().encode('\ufeffchanged\r\nsecond\r\n'));
    assert.equal(clone.native('diff', '--name-only'), '');
    await seed.storage.write('note.md', 'remote\n'); await first.sync(); await clone.engine.sync();
    assert.equal(await clone.storage.text('note.md'), 'remote\n');
    assert.equal(clone.native('diff', '--name-only'), '');
  } finally { await clone?.cleanup(); await seed.cleanup(); await remote.cleanup(); }
});

test('history restoration is available as the first operation on an existing clone', async () => {
  const remote = await remoteFixture(); const seed = await fixture();
  const first = new Engine(seed.storage, remote.send, { ...defaults, repository: 'example/notes', lfs: false }, () => 'test');
  let clone: Awaited<ReturnType<typeof existingFixture>> | undefined;
  try {
    await seed.storage.write('note.md', 'old\n'); await first.sync(); const old = (await first.head())!;
    await seed.storage.write('note.md', 'new\n'); await first.sync(); clone = await existingFixture(remote, { autocrlf: true });
    await clone.engine.restore(old, 'note.md');
    assert.equal(await clone.storage.text('note.md'), 'old\r\n');
    assert.equal(clone.native('show', 'HEAD:note.md'), 'new');
    assert.deepEqual((await clone.engine.changes()).map(change => change.path), ['note.md']);
  } finally { await clone?.cleanup(); await seed.cleanup(); await remote.cleanup(); }
});

test('regex exclusions skip new files and respect include overrides and tracked-file handling', async () => {
  const data = await fixture();
  try {
    const { storage, engine } = data;
    await storage.write('tracked.log', 'tracked'); await engine.commitLocal('initial');
    engine.settings.excludeRegex = '\\.(log|tmp)$';
    await storage.write('new.log', 'skip'); await storage.write('cache/one.tmp', 'include later'); await storage.write('cache/two.tmp', 'skip');
    await storage.write('note.md', 'note'); await storage.write('tracked.log', 'tracked changes');
    assert.deepEqual((await engine.changes()).map(change => change.path), ['note.md', 'tracked.log']);
    const preview = await engine.exclusionPreview(engine.settings.exclude);
    assert.ok(preview.find(entry => entry.path === 'new.log')?.excluded);
    assert.equal(preview.find(entry => entry.path === 'tracked.log')?.excluded, false);
    assert.match(preview.find(entry => entry.path === 'tracked.log')!.reason, /正则/);
    await engine.includePath('cache/one.tmp', false);
    assert.ok((await engine.localFiles()).includes('cache/one.tmp'));
    assert.ok(!(await engine.localFiles()).includes('cache/two.tmp'));
    await engine.stopTracking('tracked.log', false);
    assert.equal(await storage.text('tracked.log'), 'tracked changes');
    assert.ok(!(await engine.committedFiles()).includes('tracked.log'));
  } finally { await data.cleanup(); }
});
test('files excluded by Glob storage rules stay local during synchronization', async () => {
  const remote = await remoteFixture(); const one = await fixture(); const two = await fixture();
  const settings = { ...defaults, repository: 'example/notes', storageRules: [
    { id: 'ignore', name: '临时文件', pattern: '**/*.tmp\n**/Thumbs.db', channel: 'ignore' as const, enabled: true },
    { id: 'rest', name: '其他', pattern: '', channel: 'git' as const, enabled: true },
  ] };
  const first = new Engine(one.storage, remote.send, { ...settings }, () => 'test');
  const second = new Engine(two.storage, remote.send, { ...settings }, () => 'test');
  try {
    await one.storage.write('note.md', 'normal'); await one.storage.write('local.tmp', 'temporary'); await one.storage.write('Thumbs.db', 'cache');
    await first.sync(); await second.sync();
    assert.equal(await two.storage.text('note.md'), 'normal');
    assert.equal(await two.storage.adapter.exists('local.tmp'), false);
    assert.equal(await two.storage.adapter.exists('Thumbs.db'), false);
    assert.equal(await one.storage.text('local.tmp'), 'temporary');
  } finally { await one.cleanup(); await two.cleanup(); await remote.cleanup(); }
});
test('packed repository traversal caches object reads and coalesces concurrent status requests', async () => {
  const remote = await remoteFixture(); const seed = await fixture();
  const first = new Engine(seed.storage, remote.send, { ...defaults, repository: 'example/notes', lfs: false }, () => 'test');
  let clone: Awaited<ReturnType<typeof existingFixture>> | undefined;
  try {
    for (const name of ['a/one.md', 'b/two.md', 'c/d/three.md']) await seed.storage.write(name, 'note');
    await first.sync(); clone = await existingFixture(remote); clone.native('gc', '--prune=now');
    let reads = 0;
    const read = clone.storage.adapter.readBinary.bind(clone.storage.adapter);
    clone.storage.adapter.readBinary = async file => { if (file.endsWith('.pack')) reads++; return read(file); };
    await clone.engine.validateExisting(); assert.ok(reads <= 1, `tree pack reads ${reads}`);
    reads = 0;
    const [firstState, secondState] = await Promise.all([clone.engine.state(), clone.engine.state()]);
    assert.equal(firstState.localChanges, 0); assert.equal(secondState.localChanges, 0);
    assert.ok(reads <= 2, `status pack reads ${reads}`);
  } finally { await clone?.cleanup(); await seed.cleanup(); await remote.cleanup(); }
});

test('status reads repeat after a concurrent repository operation changes their inputs', async () => {
  const data = await fixture();
  try {
    let release!: () => void; let entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    let reads = 0;
    data.engine.changes = async () => {
      reads++;
      if (reads === 1) { entered(); await gate; return [{ path: 'old.md', kind: '新增' }]; }
      return [];
    };
    const pending = data.engine.state(); await started;
    await data.engine.exclusive(async () => {}); release();
    assert.equal((await pending).localChanges, 0); assert.equal(reads, 2);
  } finally { await data.cleanup(); }
});

test('status reads repeat when a file change arrives during the scan', async () => {
  const data = await fixture();
  try {
    let release!: () => void; let entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    let reads = 0;
    data.engine.changes = async () => {
      reads++;
      if (reads === 1) { entered(); await gate; return []; }
      return [{ path: 'note.md', kind: '修改' }];
    };
    const pending = data.engine.state(); await started;
    data.engine.invalidateFile('note.md'); release();
    assert.equal((await pending).localChanges, 1); assert.equal(reads, 2);
  } finally { await data.cleanup(); }
});

test('the file list is rescanned when a note changes during its read', async () => {
  const data = await fixture();
  try {
    await data.storage.write('note.md', 'before'); await data.engine.commitLocal('initial');
    const read = data.storage.adapter.readBinary; let release!: () => void; let entered!: () => void; let blocked = false;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    data.storage.adapter.readBinary = async path => {
      const bytes = await read(path);
      if (path === 'note.md' && !blocked) { blocked = true; entered(); await gate; }
      return bytes;
    };
    const pending = data.engine.changes(); await started;
    await data.storage.write('note.md', 'after'); data.engine.invalidateFile('note.md'); release();
    assert.deepEqual(await pending, [{ path: 'note.md', kind: '修改' }]);
  } finally { await data.cleanup(); }
});

test('continuous file changes stop status rescanning instead of blocking indefinitely', async () => {
  const data = await fixture();
  try {
    await data.storage.write('note.md', 'before'); await data.engine.commitLocal('initial');
    const read = data.storage.adapter.readBinary; let reads = 0;
    data.storage.adapter.readBinary = async path => {
      const bytes = await read(path);
      if (path === 'note.md') { reads++; data.engine.invalidateFile(path); }
      return bytes;
    };
    await assert.rejects(data.engine.changes(), /文件.*持续变化/);
    assert.ok(reads <= 3);
  } finally { await data.cleanup(); }
});

test('storage routing uses explicit LFS and refuses implicit migration or unconnected cloud uploads', async () => {
  const data = await fixture();
  try {
    data.engine.settings.storageRules = [{ id: 'one', name: '图片', pattern: '**/*.png', channel: 'lfs', enabled: true }];
    data.engine.settings.lfs = false;
    await data.storage.write('image.png', new Uint8Array([0, 1, 2])); await data.engine.commitLocal('explicit LFS');
    assert.ok(parsePointer((await data.engine.blob((await data.engine.head())!, 'image.png'))!));
    data.engine.settings.storageRules[0].channel = 'ignore';
    await data.engine.commitLocal('ignore');
    assert.ok((await data.engine.committedFiles()).includes('image.png'));
    await data.engine.migrateTracked(['image.png']);
    assert.ok(!(await data.engine.committedFiles()).includes('image.png'));
    assert.match(await data.storage.text('.gitignore'), /\/image\.png/);
    assert.deepEqual(await data.storage.read('image.png'), new Uint8Array([0, 1, 2]));
    data.engine.settings.storageRules[0].channel = 'cloud';
    await data.engine.commitLocal('cloud');
    assert.ok(!(await data.engine.committedFiles()).includes('image.png'));
  } finally { await data.cleanup(); }
});

test('switching a tracked file to manual preserves its Git entry until migration is approved', async () => {
  const data = await fixture();
  try {
    const { storage, engine } = data;
    const path = 'code/c++/.vscode/c_cpp_properties.json';
    const gitRule = { id: 'git', name: 'Git', pattern: '', channel: 'git' as const, enabled: true };
    engine.settings.storageRules = [gitRule];
    await storage.write(path, 'first');
    await engine.commitLocal('initial');
    assert.ok((await engine.committedFiles()).includes(path));
    await storage.write(path, 'local edit');
    engine.settings.storageRules = [{ ...gitRule, id: 'hidden', pattern: '**/.*/**', channel: 'manual' }, gitRule];
    await engine.refreshRoutingIgnores();
    await engine.commitLocal('apply routing');
    assert.ok((await engine.committedFiles()).includes(path));
    await engine.migrateTracked([path]);
    assert.ok(!(await engine.committedFiles()).includes(path));
    assert.equal(await storage.text(path), 'local edit');
    engine.settings.storageRules = [gitRule];
    await engine.refreshRoutingIgnores();
    assert.ok(!(await storage.text('.gitignore')).includes(path));
    await engine.commitLocal('track again');
    assert.ok((await engine.committedFiles()).includes(path));
  } finally { await data.cleanup(); }
});

test('rebuilding Git ignore groups safe suffixes and keeps per-file Git exceptions', async () => {
  const { storage, engine, cleanup } = await fixture();
  try {
    const pdf = { id: 'pdf', name: 'PDF', pattern: '**/*.pdf', channel: 'cloud' as const, enabled: true };
    const notes = { id: 'notes', name: 'Notes', pattern: '**/*.md', channel: 'git' as const, enabled: true };
    engine.settings.storageRules = [{ ...pdf, channel: 'ignore' }, notes];
    await storage.write('.gitignore', '# handwritten\nmanual.tmp\n');
    await storage.write('papers/a.pdf', 'paper');
    await storage.write('papers/b.PDF', 'paper');
    await storage.write('folder.pdf/readme.md', 'keep');
    await engine.refreshRoutingIgnores();
    engine.settings.storageRules = [pdf, notes];
    assert.deepEqual(await engine.rebuildRoutingIgnores(), { git: 1, excluded: 2, trackedExcluded: 0, suffixes: 1 });
    const compact = await storage.text('.gitignore');
    assert.ok(compact.includes('!/**/*.[mM][dD]'));
    assert.ok(!compact.includes('/papers/a.pdf'));
    assert.ok(compact.includes('# handwritten\nmanual.tmp\n'));
    assert.ok((await engine.localFiles()).includes('folder.pdf/readme.md'));
    assert.ok((await engine.cloudCandidates()).includes('papers/a.pdf'));
    engine.settings.storageRules = [{ ...notes, id: 'one-pdf', pattern: 'papers/a.pdf' }, pdf, notes];
    await engine.refreshRoutingIgnores();
    const withException = await storage.text('.gitignore');
    assert.ok(!withException.includes('/**/*.[pP][dD][fF]'));
    assert.ok(withException.includes('/papers/b.PDF'));
    assert.ok((await engine.localFiles()).includes('papers/a.pdf'));
    const local = engine.localGitIgnorePath!;
    await engine.updateIgnoreFile(local, null, '*.pdf\n');
    assert.ok(!(await engine.localFiles()).includes('papers/a.pdf'));
    assert.equal(await storage.text('.gitignore'), withException);
  } finally { await cleanup(); }
});

test('routing removes an obsolete untracked ignore after a folder rename', async () => {
  const { engine, storage, cleanup } = await fixture();
  try {
    engine.settings.storageRules = [{ id: 'pdf', name: 'PDF', pattern: '**/*.pdf', channel: 'git', sizeCondition: '(,0.00001]', enabled: true }];
    await storage.write('old/large.pdf', 'a file that exceeds ten bytes');
    engine.enableRoutingEvents();
    await engine.refreshRoutingIgnores();
    assert.match(await storage.text('.gitignore'), /old\/large\.pdf/);
    const list = storage.adapter.list.bind(storage.adapter);
    let rootScans = 0;
    storage.adapter.list = dir => { if (!dir) rootScans++; return list(dir); };
    await storage.adapter.rename('old', 'new');
    engine.invalidateFile('old', true);
    engine.invalidateFile('new', true);
    await engine.refreshRoutingPaths(['old', 'new']);
    const updated = await storage.text('.gitignore');
    assert.doesNotMatch(updated, /old\/large\.pdf/);
    assert.match(updated, /new\/large\.pdf/);
    assert.equal(rootScans, 0);
  } finally { await cleanup(); }
});

test('an ignored file replaced by a folder no longer hides Git-eligible files inside it', async () => {
  const { engine, root, storage, cleanup } = await fixture();
  try {
    execFileSync('git', ['init', '-q', root]);
    engine.settings.repositoryMode = 'existing';
    engine.settings.storageRules = [
      { id: 'pdf', name: 'Small PDFs', pattern: '**/*.pdf', channel: 'git', sizeCondition: '(,0.00001]', enabled: true },
      { id: 'notes', name: 'Notes', pattern: '**/*.md', channel: 'git', enabled: true },
    ];
    await storage.write('.gitignore', '# handwritten\n*.bak\n');
    await storage.write('item.pdf', 'too large for the small PDF rule');
    engine.enableRoutingEvents();
    await engine.refreshRoutingIgnores();
    assert.match(await storage.text('.gitignore'), /^\/item\.pdf$/m);
    await storage.remove('item.pdf');
    await storage.write('item.pdf/note.md', 'allowed');
    await storage.write('item.pdf/large.pdf', 'still too large for the small PDF rule');
    const list = storage.adapter.list.bind(storage.adapter);
    let rootScans = 0;
    storage.adapter.list = dir => { if (!dir) rootScans++; return list(dir); };
    engine.invalidateFile('item.pdf', true);
    await engine.refreshRoutingPaths(['item.pdf']);
    const updated = await storage.text('.gitignore');
    assert.doesNotMatch(updated, /^\/item\.pdf$/m);
    assert.match(updated, /^\/item\.pdf\/large\.pdf$/m);
    assert.match(updated, /^\*\.bak$/m);
    const ignored = (name: string) => spawnSync('git', ['-C', root, 'check-ignore', '--no-index', '-q', '--', name]).status;
    assert.equal(ignored('item.pdf/note.md'), 1);
    assert.equal(ignored('item.pdf/large.pdf'), 0);
    assert.equal(rootScans, 0);
    await fs.unlink(path.join(root, 'item.pdf', 'large.pdf'));
    await fs.unlink(path.join(root, 'item.pdf', 'note.md'));
    await fs.rmdir(path.join(root, 'item.pdf'));
    await storage.write('item.pdf', 'small');
    engine.invalidateFile('item.pdf', true);
    await engine.refreshRoutingPaths(['item.pdf']);
    assert.doesNotMatch(await storage.text('.gitignore'), /^\/item\.pdf\//m);
    assert.equal(ignored('item.pdf'), 1);
    assert.equal(rootScans, 0);
    await storage.write('item.pdf', 'too large again');
    await engine.rebuildRoutingIgnores();
    await storage.remove('item.pdf');
    await storage.write('item.pdf/note.md', 'allowed after a rebuild');
    await engine.rebuildRoutingIgnores();
    assert.doesNotMatch(await storage.text('.gitignore'), /^\/item\.pdf$/m);
    assert.equal(ignored('item.pdf/note.md'), 1);
  } finally { await cleanup(); }
});

test('Git allowlist matches native Git across size changes and all write scopes', async () => {
  const { engine, root, storage, cleanup } = await fixture();
  try {
    execFileSync('git', ['init', '-q', root]);
    const excluded = (file: string) => {
      const result = spawnSync('git', ['-C', root, 'check-ignore', '--no-index', '-q', '--', file]);
      assert.ok(result.status === 1 || result.status === 0);
      return result.status === 0;
    };
    engine.settings.repositoryMode = 'existing';
    engine.settings.storageRules = presetRules();
    await storage.write('docs/note.md', 'hello');
    await storage.write('docs/manual.blob', 'blob');
    await storage.write('nested/Dockerfile', 'FROM scratch');
    await storage.write('folder.png/a.PNG', '');
    await storage.write('folder.png/small.png', 'small');
    const picture = 'folder.png/a.PNG';
    await storage.write('.gitignore', '# handwritten\n');
    engine.settings.routingIgnoreScope = 'local';
    await engine.rebuildRoutingIgnores();
    assert.equal(await storage.text('.gitignore'), '# handwritten\n');
    assert.equal(excluded('docs/manual.blob'), true);
    assert.equal(excluded('nested/Dockerfile'), false);
    assert.equal(excluded(picture), false);
    for (const scope of ['both', 'shared'] as const) {
      engine.settings.routingIgnoreScope = scope;
      await fs.truncate(path.join(root, picture), 50 * 1048576 + 1);
      await engine.rebuildRoutingIgnores();
      assert.equal(excluded(picture), true);
      assert.equal(excluded('folder.png/small.png'), false);
      assert.ok(!(await storage.text('.gitignore')).includes('/docs/note.md'));
      await fs.truncate(path.join(root, picture), 50 * 1048576);
      await engine.refreshRoutingPaths([picture]);
      assert.equal(excluded(picture), false);
    }
    const before = await storage.text('.gitignore');
    engine.settings.routingIgnoreScope = 'none';
    await fs.truncate(path.join(root, picture), 70 * 1048576);
    await engine.refreshRoutingPaths([picture]);
    assert.equal(await storage.text('.gitignore'), before);
    engine.settings.routingIgnoreScope = 'local';
    const report = await engine.rebuildRoutingIgnores();
    assert.equal(report?.overrideExample, picture);
    assert.equal(excluded(picture), false);
    engine.settings.routingIgnoreScope = 'shared';
    await engine.rebuildRoutingIgnores();
    assert.equal(excluded(picture), true);
    await fs.truncate(path.join(root, picture), 50 * 1048576);
    engine.settings.routingIgnoreScope = 'local';
    assert.equal((await engine.rebuildRoutingIgnores())?.overrideExample, picture);
    assert.equal(excluded(picture), true);
  } finally { await cleanup(); }
});

test('Git routing exclusions remain separate from cloud selection and preserve manual rules', async () => {
  const data = await fixture();
  try {
    const { storage, engine } = data;
    engine.settings.storageRules = [
      { id: 'cloud', name: '视频', pattern: '**/*.mp4', channel: 'cloud', enabled: true },
      { id: 'git', name: '笔记和图片', pattern: '**/*.{md,png}', channel: 'git', enabled: true },
    ];
    await storage.write('.gitignore', '# 用户规则\ncache/\n');
    await storage.write('note.md', 'note'); await storage.write('image.png', 'image');
    await storage.write('cache/video.mp4', 'video'); await storage.write('other.bin', 'other');
    await engine.initialize();
    await storage.write('video.mp4', 'video');
    assert.ok(!(await engine.localFiles()).includes('video.mp4'), 'unconnected cloud files must never fall back to Git');
    await storage.remove('video.mp4');
    engine.cloudEnabled = true;
    await engine.refreshRoutingIgnores();
    const ignore = await storage.text('.gitignore');
    assert.match(ignore, /# 用户规则\ncache\//);
    assert.ok(ignore.includes('!/**/*.[pP][nN][gG]')); assert.ok(!ignore.includes('/other.bin'));
    assert.ok(!ignore.includes('/image.png')); assert.ok(!ignore.includes('/note.md'));
    assert.deepEqual(await engine.cloudCandidates(), ['cache/video.mp4']);
    assert.deepEqual(await engine.localFiles(), ['.gitignore', 'image.png', 'note.md']);
    await engine.includePath('cache/video.mp4', false, 'local');
    assert.equal(await storage.text('.gitignore'), ignore);
    await engine.commitLocal('save');
    assert.deepEqual((await engine.committedFiles()).sort(), ['.gitignore', 'image.png', 'note.md']);
    assert.deepEqual(await engine.cloudCandidates(), ['cache/video.mp4']);
    const preview = await engine.routingPreview();
    assert.equal(preview.find(row => row.path === 'cache/video.mp4')?.channel, 'cloud');
    await storage.write('new folder/unmatched.bin', 'unmatched');
    const stat = storage.adapter.stat.bind(storage.adapter);
    let nestedChecks = 0;
    storage.adapter.stat = path => { if (path === 'new folder/unmatched.bin') nestedChecks++; return stat(path); };
    await engine.refreshRoutingPaths(['new folder/unmatched.bin', 'new folder', 'new folder/unmatched.bin']);
    assert.equal(nestedChecks, 1);
    assert.ok(!(await storage.text('.gitignore')).includes('/new\\ folder/unmatched.bin'));
    engine.settings.storageRules[0].channel = 'git';
    await engine.refreshRoutingIgnores();
    assert.ok(!(await storage.text('.gitignore')).includes('/cache/video.mp4'));
    assert.match(await storage.text('.gitignore'), /cache\//);
    execFileSync('git', ['init', '-q', data.root]);
    execFileSync('git', ['-C', data.root, 'check-ignore', '-q', 'new folder/unmatched.bin']);
    assert.throws(() => execFileSync('git', ['-C', data.root, 'check-ignore', '-q', 'image.png']));
  } finally { await data.cleanup(); }
});

test('cached file selection applies create, modify, move and delete without rescanning the vault root', async () => {
  const data = await fixture();
  try {
    const { engine, storage } = data;
    await engine.initialize(); engine.enableRoutingEvents();
    engine.settings.storageRules = [{ id: 'text', name: 'notes', pattern: '**/*.md', channel: 'git', enabled: true }];
    const list = storage.adapter.list.bind(storage.adapter);
    let scans = 0;
    storage.adapter.list = dir => { if (!dir) scans++; return list(dir); };
    assert.deepEqual(await engine.localFiles(), []);
    await storage.write('new.md','one'); engine.invalidateFile('new.md');
    assert.deepEqual(await engine.localFiles(), ['new.md']);
    await storage.write('new.md','two'); engine.invalidateFile('new.md');
    assert.deepEqual(await engine.localFiles(), ['new.md']);
    await storage.adapter.rename('new.md','moved.md'); engine.invalidateFile('new.md'); engine.invalidateFile('moved.md');
    assert.deepEqual(await engine.localFiles(), ['moved.md']);
    await storage.remove('moved.md'); engine.invalidateFile('moved.md');
    assert.deepEqual(await engine.localFiles(), []);
    assert.equal(scans, 1);
    // Simulate a file created externally without an Obsidian event.
    await storage.write('missed.md', 'external change');
    engine.reconcileFileIndex(Date.now() + 1000);
    assert.deepEqual(await engine.localFiles(), []);
    assert.equal(scans, 1);
    engine.reconcileFileIndex(Date.now() + 3600000);
    assert.deepEqual(await engine.localFiles(), ['missed.md']);
    assert.equal(scans, 2);
  } finally { await data.cleanup(); }
});
test('routing events avoid vault scans and invalidate on rule, HEAD or branch changes', async () => {
  const data = await fixture();
  try {
    const { engine, storage } = data;
    engine.settings.storageRules = [{ id: 'media', name: 'Media', pattern: '**/*.bin', channel: 'ignore', enabled: true }];
    await engine.initialize();
    await storage.write('old.bin', 'old');
    engine.enableRoutingEvents();
    const list = storage.adapter.list.bind(storage.adapter);
    let scans = 0;
    storage.adapter.list = path => { if (!path) scans++; return list(path); };
    await engine.refreshRoutingIgnores();
    assert.equal(scans, 1);
    await storage.write('new.bin', 'new'); engine.invalidateFile('new.bin');
    const stat = storage.adapter.stat.bind(storage.adapter);
    let newFileChecks = 0;
    storage.adapter.stat = path => { if (path === 'new.bin') newFileChecks++; return stat(path); };
    await engine.refreshRoutingIgnores(); await engine.refreshRoutingIgnores();
    assert.equal(newFileChecks, 1);
    assert.equal(scans, 1);
    assert.ok((await storage.text('.gitignore')).includes('# BEGIN EasyNotesSync Git allowlist'));
    engine.settings.storageRules[0].channel = 'git';
    await engine.refreshRoutingIgnores();
    assert.equal(scans, 2);
    const git = (...args: string[]) => execFileSync('git', [`--git-dir=${path.join(data.root, GITDIR)}`, `--work-tree=${path.join(data.root, TREE)}`,
      '-c', 'user.name=Tester', '-c', 'user.email=test@example.com', ...args], { stdio: 'pipe' });
    git('commit', '--allow-empty', '-m', 'external');
    await engine.refreshRoutingIgnores(); assert.equal(scans, 3);
    git('checkout', '-b', 'other');
    await engine.refreshRoutingIgnores(); assert.equal(scans, 4);
  } finally { await data.cleanup(); }
});

test('manual files stay out of automatic Git and remain distinct from ignored files', async () => {
  const data = await fixture();
  try {
    data.engine.settings.storageRules = [
      { id: 'manual', name: '手动', pattern: '**/*.zip', channel: 'manual', enabled: true },
      { id: 'ignore', name: '忽略', pattern: '**/*.tmp', channel: 'ignore', enabled: true },
      { id: 'rest', name: '其他', pattern: '', channel: 'git', enabled: true },
    ];
    await data.storage.write('folder/archive.zip', 'archive');
    await data.storage.write('folder/cache.tmp', 'temporary');
    await data.storage.write('note.md', 'note');
    await data.engine.initialize(); await data.engine.refreshRoutingIgnores();
    assert.ok(!(await data.engine.localFiles()).includes('folder/archive.zip'));
    const preview = await data.engine.routingPreview();
    assert.equal(preview.find(item => item.path === 'folder/archive.zip')?.channel, 'manual');
    assert.equal(preview.find(item => item.path === 'folder/cache.tmp')?.channel, 'ignore');
  } finally { await data.cleanup(); }
});

test('parent cloud selection skips tracked files waiting for migration and includes independent attachments', async () => {
  const { engine, storage, cleanup, root } = await fixture();
  try {
    engine.settings.parentBinding = { root, prefix: 'notes', remote: 'origin', remoteBranch: 'main' };
    engine.settings.storageRules = presetRules();
    await storage.write('tracked.pdf', 'tracked');
    await storage.write('new.pdf', 'new');
    engine.committedFiles = async () => ['tracked.pdf'];
    engine.localFiles = async () => ['tracked.pdf', 'new.pdf'];
    assert.deepEqual(await engine.cloudCandidates(), ['new.pdf']);
  } finally { await cleanup(); }
});

test('Git exclusions follow size-based channels for files of the same type', async () => {
  const data = await fixture();
  try {
    data.engine.settings.storageRules = [
      { id: 'large', name: '大视频', pattern: '**/*.mp4', sizeCondition: '[20,)', channel: 'cloud', enabled: true },
      { id: 'small', name: '小视频', pattern: '**/*.mp4', sizeCondition: '(,20)', channel: 'git', enabled: true },
    ];
    data.engine.cloudEnabled = true;
    await data.storage.write('small.mp4', 'small'); await data.storage.write('large.mp4', '');
    await fs.truncate(path.join(data.root, 'large.mp4'), 21 * 1048576);
    await data.engine.initialize(); await data.engine.refreshRoutingIgnores();
    const ignore = await data.storage.text('.gitignore');
    assert.ok(ignore.includes('/large.mp4')); assert.ok(!ignore.includes('/small.mp4'));
    assert.deepEqual(await data.engine.cloudCandidates(), ['large.mp4']);
  } finally { await data.cleanup(); }
});

test('untracking a routed file preserves the other device copy while normal deletions still propagate', async () => {
  const remote = await remoteFixture(); const one = await fixture(); const two = await fixture();
  const settings = { ...defaults, repository: 'example/notes', lfs: false };
  const first = new Engine(one.storage, remote.send, { ...settings }, () => 'test');
  const second = new Engine(two.storage, remote.send, { ...settings }, () => 'test');
  try {
    await one.storage.write('attachment.bin', 'preserve on both'); await one.storage.write('delete.md', 'remove normally');
    await first.sync(); await second.sync();
    first.settings.storageRules = [
      { id: 'ignore', name: '附件', pattern: '**/*.bin', channel: 'ignore', enabled: true },
      { id: 'git', name: '其他', pattern: '', channel: 'git', enabled: true },
    ];
    await first.migrateTracked(['attachment.bin']); await one.storage.remove('delete.md'); await first.sync(); await second.sync();
    assert.equal(await one.storage.text('attachment.bin'), 'preserve on both');
    assert.equal(await two.storage.text('attachment.bin'), 'preserve on both');
    assert.equal(await two.storage.adapter.exists('delete.md'), false);
    assert.ok(!(await second.committedFiles()).includes('attachment.bin'));
  } finally { await one.cleanup(); await two.cleanup(); await remote.cleanup(); }
});

test('tracked cloud-routed files migrate without deleting copies on another Git device', async () => {
  const remote = await remoteFixture(); const one = await fixture(); const two = await fixture();
  const settings = { ...defaults, repository: 'example/notes', lfs: false };
  const first = new Engine(one.storage, remote.send, { ...settings }, () => 'test');
  const second = new Engine(two.storage, remote.send, { ...settings }, () => 'test');
  try {
    await one.storage.write('attachments/movie.mp4', 'original'); await one.storage.write('note.md', 'note');
    await first.sync(); await second.sync();
    await one.storage.write('attachments/movie.mp4', 'latest local content');
    first.settings.storageRules = [
      { id: 'cloud', name: '视频', pattern: '**/*.mp4', channel: 'cloud', enabled: true },
      { id: 'rest', name: '其他', pattern: '', channel: 'git', enabled: true },
    ];
    first.cloudEnabled = true;
    assert.deepEqual(await first.routedTracked(), [{ path: 'attachments/movie.mp4', channel: 'cloud' }]);
    await first.migrateTracked(['attachments/movie.mp4']);
    assert.equal(await one.storage.text('attachments/movie.mp4'), 'latest local content');
    assert.ok(!(await first.committedFiles()).includes('attachments/movie.mp4'));
    const previous = (await first.history())[1].oid;
    assert.equal(new TextDecoder().decode((await first.blob(previous, 'attachments/movie.mp4'))!), 'latest local content');
    await first.sync(); await second.sync();
    assert.equal(await two.storage.text('attachments/movie.mp4'), 'original');
    assert.ok(second.cloudOwned.has('attachments/movie.mp4'));
    assert.ok(!(await second.committedFiles()).includes('attachments/movie.mp4'));
    assert.deepEqual(await second.cloudCandidates(), ['attachments/movie.mp4']);
  } finally { await one.cleanup(); await two.cleanup(); await remote.cleanup(); }
});

test('a concurrent Git edit remains available when another device moves the file to cloud', async () => {
  const remote = await remoteFixture(); const one = await fixture(); const two = await fixture();
  const settings = { ...defaults, repository: 'example/notes', lfs: false };
  const first = new Engine(one.storage, remote.send, { ...settings }, () => 'test');
  const second = new Engine(two.storage, remote.send, { ...settings }, () => 'test');
  try {
    await one.storage.write('video.mp4', 'base'); await first.sync(); await second.sync();
    await two.storage.write('video.mp4', 'edited on second device');
    first.settings.storageRules = [{ id: 'cloud', name: '视频', pattern: '**/*.mp4', channel: 'cloud', enabled: true },
      { id: 'git', name: '其他', pattern: '', channel: 'git', enabled: true }];
    first.cloudEnabled = true;
    await first.migrateTracked(['video.mp4']); await first.sync();
    await assert.rejects(second.sync(), /冲突/);
    assert.equal(await two.storage.text('video.mp4'), 'edited on second device');
    assert.ok((await second.transaction())?.conflicts.includes('video.mp4'));
    await second.resolve('video.mp4', 'local'); await second.sync();
    assert.ok(second.cloudOwned.has('video.mp4'));
    assert.deepEqual(await second.routedTracked(), [{ path: 'video.mp4', channel: 'cloud' }]);
    assert.equal(await two.storage.text('video.mp4'), 'edited on second device');
  } finally { await one.cleanup(); await two.cleanup(); await remote.cleanup(); }
});

test('Git-to-cloud migration transfers a newer version to another device using the Git baseline', async () => {
  const remote = await remoteFixture(); const one = await fixture(); const two = await fixture();
  const settings = { ...defaults, repository: 'example/notes', lfs: false };
  let first = new Engine(one.storage, remote.send, { ...settings }, () => 'test');
  let second = new Engine(two.storage, remote.send, { ...settings }, () => 'test');
  const objects = new Map<string, Uint8Array>();
  const drive: CloudDrive = {
    list: async prefix => [...objects.keys()].filter(key => key.startsWith(prefix + '/')).sort(),
    stat: async name => { const bytes = objects.get(name); return bytes ? { size: bytes.length } : null; },
    upload: async (name, bytes) => { objects.set(name, new Uint8Array(bytes)); },
    download: async name => { const bytes = objects.get(name); if (!bytes) throw new Error('missing object'); return new Uint8Array(bytes); },
    move: async (from, to) => { const bytes = objects.get(from); if (!bytes) throw new Error('missing object'); objects.set(to, bytes); objects.delete(from); },
  };
  const a = new CloudSync(one.storage, drive, '.easy-github/cloud/test.json', () => first.cloudCandidates(), first.transfers, 'cloud');
  const b = new CloudSync(two.storage, drive, '.easy-github/cloud/test.json', () => second.cloudCandidates(), second.transfers, 'cloud');
  try {
    await one.storage.write('video.mp4', 'original'); await first.sync(); await second.sync();
    await one.storage.write('video.mp4', 'new version');
    first.settings.storageRules = [{ id: 'cloud', name: '视频', pattern: '**/*.mp4', channel: 'cloud', enabled: true },
      { id: 'git', name: '其他', pattern: '', channel: 'git', enabled: true }];
    first.cloudEnabled = true;
    await a.stageFile('video.mp4'); await first.migrateTracked(['video.mp4']);
    first = new Engine(one.storage, remote.send, first.settings, () => 'test'); first.cloudEnabled = true;
    await a.importGitOrigins(await first.pendingCloudOrigins()); await first.clearCloudOrigins();
    a.blockedPaths = new Set(await first.committedFiles()); await a.sync();
    for (const item of await a.ownedPaths()) first.cloudOwned.add(item);
    await first.sync();
    b.blockedPaths = new Set(await second.committedFiles());
    await assert.rejects(b.sync(), error => (error as { code?: string }).code === 'GIT_CLOUD_OWNERSHIP');
    await second.sync();
    second = new Engine(two.storage, remote.send, second.settings, () => 'test');
    second.cloudOwned = new Set(await two.storage.json<string[]>('.easy-github/cloud-owned.json') ?? []);
    const bases = await second.pendingCloudBases();
    assert.equal(bases['video.mp4'].local, await hash(new TextEncoder().encode('original')));
    assert.equal(bases['video.mp4'].git, (await git.hashBlob({ object: new TextEncoder().encode('original') })).oid);
    await b.importGitBases(bases); await second.clearCloudBases();
    b.blockedPaths = new Set(await second.committedFiles()); await b.sync();
    assert.equal(await two.storage.text('video.mp4'), 'new version');
    assert.deepEqual(await b.conflicts(), []);
    assert.equal((await b.ownedPaths()).includes('video.mp4'), true);
  } finally { await one.cleanup(); await two.cleanup(); await remote.cleanup(); }
});

test('upload list records real success, redacts failures and recovers interrupted rows', async () => {
  const data = await fixture();
  try {
    const rows = new Transfers(data.storage, () => {});
    await rows.run('repository', 'note.md', 10, async () => {});
    await assert.rejects(rows.run('repository', 'image.png', 20, async () => { throw new Error('token=secret https://host/file?access_token=secret'); }));
    const saved = await rows.list();
    assert.equal(saved[0].status, '失败'); assert.ok(!saved[0].error!.includes('secret'));
    assert.equal(saved[1].status, '完成');
    await data.storage.atomicJson('.easy-github/transfers.json', [{ id: 'old', connection: 'r', path: 'p', size: 1, status: '上传中', startedAt: 1 }]);
    assert.equal((await new Transfers(data.storage, () => {}).list())[0].status, '中断');
  } finally { await data.cleanup(); }
});

test('tracked files matching the same ignore rule can be migrated one at a time', async () => {
  const data = await fixture();
  try {
    await data.storage.write('one.md', 'one'); await data.storage.write('two.md', 'two'); await data.engine.commitLocal('seed');
    data.engine.settings.storageRules = [{ id: 'ignore', name: 'notes', pattern: '**/*.md', channel: 'ignore', enabled: true }];
    await data.engine.stopTracking('one.md'); await data.engine.stopTracking('two.md');
    assert.equal((await data.engine.committedFiles()).includes('one.md'), false);
    assert.equal((await data.engine.committedFiles()).includes('two.md'), false);
    assert.equal(await data.storage.text('one.md'), 'one'); assert.equal(await data.storage.text('two.md'), 'two');
  } finally { await data.cleanup(); }
});

test('scanning prunes Git-ignored directories while retaining their tracked files', async () => {
  const data = await fixture();
  try {
    await data.storage.write('cache/tracked.md', 'tracked');
    await data.engine.commitLocal('initial');
    await data.storage.write('.gitignore', 'cache/\n');
    await data.storage.write('cache/untracked.md', 'ignored');
    await data.storage.write('cache/tracked.md', 'changed');
    const visited: string[] = [];
    const list = data.storage.adapter.list.bind(data.storage.adapter);
    data.storage.adapter.list = async path => { visited.push(path); return list(path); };
    const changes = await data.engine.changes();
    assert.ok(!visited.includes('cache'));
    assert.ok(changes.some(change => change.path === 'cache/tracked.md' && change.kind === '修改'));
    assert.ok(!changes.some(change => change.path === 'cache/untracked.md'));
    await data.storage.write('.gitignore', '');
    assert.ok((await data.engine.localFiles()).includes('cache/untracked.md'));
  } finally { await data.cleanup(); }
});

test('a first unconditional hidden-folder rule prunes the subtree while retaining tracked paths', async () => {
  const { engine, storage, cleanup } = await fixture();
  try {
    await storage.write('notes/.cache/tracked.md', 'tracked');
    await engine.commitLocal('initial');
    await storage.write('notes/.cache/untracked.md', 'ignored');
    engine.settings.storageRules = presetRules();
    const visited: string[] = [];
    const list = storage.adapter.list.bind(storage.adapter);
    storage.adapter.list = async path => { visited.push(path); return list(path); };
    const selected = await engine.localFiles();
    assert.ok(!visited.includes('notes/.cache'));
    assert.ok(selected.includes('notes/.cache/tracked.md'));
    assert.ok(!selected.includes('notes/.cache/untracked.md'));
    await storage.write('notes/.cache/hidden.pdf', 'hidden');
    await storage.write('notes/visible.pdf', 'visible');
    visited.length = 0;
    assert.deepEqual(await engine.cloudCandidates(), ['notes/visible.pdf']);
    assert.ok(!visited.includes('notes/.cache'));
    await storage.write('notes/.cache/hidden.bin', 'hidden');
    await storage.write('notes/.visible.bin', 'visible dotfile');
    visited.length = 0;
    assert.deepEqual((await engine.routingPreview({ manualOnly: true })).map(row => row.path), ['notes/.visible.bin']);
    assert.ok(!visited.includes('notes/.cache'));
    assert.ok((await engine.routingPreview()).some(row => row.path === 'notes/.cache/hidden.bin' && row.channel === 'ignore'));
    engine.settings.storageRules[0].enabled = false;
    assert.ok((await engine.localFiles()).includes('notes/.cache/untracked.md'));
    assert.deepEqual(await engine.cloudCandidates(), ['notes/.cache/hidden.pdf', 'notes/visible.pdf']);
  } finally { await cleanup(); }
});

test('shared ignore rebuild skips covered hidden folders and checks exceptions', async () => {
  const { engine, storage, cleanup } = await fixture();
  try {
    await storage.write('notes/.cache/tracked.md', 'tracked');
    await engine.commitLocal('initial');
    await storage.write('notes/.cache/untracked.md', 'ignored');
    await storage.write('notes/.open/untracked.md', 'ignored by exact path');
    await storage.write('notes/.gitignore', '!.open/\n');
    engine.settings.storageRules = presetRules();
    const visited: string[] = [];
    const list = storage.adapter.list.bind(storage.adapter);
    storage.adapter.list = async path => { visited.push(path); return list(path); };
    const result = await engine.rebuildRoutingIgnores();
    assert.ok(!visited.includes('notes/.cache'));
    assert.ok(visited.includes('notes/.open'));
    assert.equal(result?.trackedExcluded, 1);
    assert.match(await storage.text('.gitignore'), /\/notes\/\.open\/untracked\.md/);
  } finally { await cleanup(); }
});

test('local ignore rebuild preserves a concurrent edit to info exclude', async () => {
  const { engine, storage, cleanup } = await fixture();
  try {
    engine.settings.storageRules = presetRules();
    engine.settings.routingIgnoreScope = 'local';
    const file = `${engine.gitdir}/info/exclude`;
    await storage.mkdir(`${engine.gitdir}/info`);
    await storage.write(file, '# original\n');
    const guarded = storage.guardedUpdate.bind(storage);
    storage.guardedUpdate = async (target, expected, desired) => {
      if (target === file) await storage.write(file, '# external change\n');
      return guarded(target, expected, desired);
    };
    await assert.rejects(engine.rebuildRoutingIgnores(), /Git 忽略文件发生变化/);
    assert.equal(await storage.text(file), '# external change\n');
  } finally { await cleanup(); }
});

test('local ignore rebuild prunes hidden folders only when shared rules keep them ignored', async () => {
  const { engine, storage, cleanup } = await fixture();
  try {
    engine.settings.storageRules = presetRules();
    engine.settings.routingIgnoreScope = 'local';
    await storage.write('.cache/hidden.md', 'hidden');
    await storage.write('.open/visible.md', 'visible');
    await storage.write('.gitignore', '!.open/\n!.open/visible.md\n');
    const visited: string[] = [];
    const list = storage.adapter.list.bind(storage.adapter);
    storage.adapter.list = async name => { visited.push(name); return list(name); };
    const result = await engine.rebuildRoutingIgnores();
    assert.ok(!visited.includes('.cache'));
    assert.ok(visited.includes('.open'));
    assert.equal(result?.overrideExample, '.open/visible.md');
  } finally { await cleanup(); }
});

test('two-location rebuild skips a hidden subtree covered in both locations', async () => {
  const { engine, storage, cleanup } = await fixture();
  try {
    engine.settings.storageRules = presetRules();
    engine.settings.routingIgnoreScope = 'both';
    await storage.write('.cache/hidden.md', 'hidden');
    const visited: string[] = [];
    const list = storage.adapter.list.bind(storage.adapter);
    storage.adapter.list = async name => { visited.push(name); return list(name); };
    await engine.rebuildRoutingIgnores();
    assert.ok(!visited.includes('.cache'));
  } finally { await cleanup(); }
});

test('local ignore rebuild keeps cloud ownership records inside hidden directories', async () => {
  const { engine, storage, cleanup } = await fixture();
  try {
    engine.settings.storageRules = presetRules();
    engine.settings.routingIgnoreScope = 'local';
    await storage.write('.cache/cloud.pdf', 'cloud');
    engine.cloudOwned.add('.cache/cloud.pdf');
    await engine.rebuildRoutingIgnores();
    const text = await storage.text(`${engine.gitdir}/info/exclude`);
    assert.match(text, /# \/\.cache\/cloud\.pdf/);
  } finally { await cleanup(); }
});

test('local ignore rebuild still counts tracked files in pruned hidden directories', async () => {
  const { engine, storage, cleanup } = await fixture();
  try {
    await storage.write('.cache/tracked.md', 'tracked');
    await engine.commitLocal('initial');
    engine.settings.storageRules = presetRules();
    engine.settings.routingIgnoreScope = 'local';
    const visited: string[] = [];
    const list = storage.adapter.list.bind(storage.adapter);
    storage.adapter.list = async name => { visited.push(name); return list(name); };
    const result = await engine.rebuildRoutingIgnores();
    assert.ok(!visited.includes('.cache'));
    assert.equal(result?.trackedExcluded, 1);
  } finally { await cleanup(); }
});

test('local ignore rebuild scans hidden folders after the hidden rule is disabled', async () => {
  const { engine, storage, cleanup } = await fixture();
  try {
    engine.settings.storageRules = presetRules();
    engine.settings.storageRules[0].enabled = false;
    engine.settings.routingIgnoreScope = 'local';
    await storage.write('.cache/manual.bin', 'manual');
    const visited: string[] = [];
    const list = storage.adapter.list.bind(storage.adapter);
    storage.adapter.list = async name => { visited.push(name); return list(name); };
    await engine.rebuildRoutingIgnores();
    assert.ok(visited.includes('.cache'));
  } finally { await cleanup(); }
});

test('local ignore rebuild honors a higher-priority rule for a hidden folder', async () => {
  const { engine, storage, cleanup } = await fixture();
  try {
    engine.settings.storageRules = [
      { id: 'special', name: 'special', pattern: '.cache/**', channel: 'git', enabled: true },
      ...presetRules(),
    ];
    engine.settings.routingIgnoreScope = 'local';
    await storage.write('.cache/note.md', 'note');
    const visited: string[] = [];
    const list = storage.adapter.list.bind(storage.adapter);
    storage.adapter.list = async name => { visited.push(name); return list(name); };
    await engine.rebuildRoutingIgnores();
    assert.ok(visited.includes('.cache'));
  } finally { await cleanup(); }
});

test('parent local ignore rebuild reports rules from the parent repository', async () => {
  const data = await fixture('vault');
  const { engine, storage, directory, cleanup } = data;
  try {
    await fs.mkdir(data.root, { recursive: true });
    execFileSync('git', ['init', '-q', directory]);
    await fs.writeFile(path.join(directory, '.gitignore'), 'vault/note.md\n');
    await storage.write('note.md', 'note');
    engine.settings.storageRules = presetRules();
    engine.settings.routingIgnoreScope = 'local';
    engine.settings.parentBinding = { root: directory, prefix: 'vault', remote: 'origin', remoteBranch: 'main' };
    engine.parentRead = async () => ({ options: { fs: nodeFs, dir: directory, gitdir: path.join(directory, '.git') },
      prefix: 'vault', history: { trackedPaths: async () => [] } as unknown as NativeHistory });
    engine.parentIgnoreEditor = async () => ({ expected: null, save: async () => {} });
    const git = spawnSync('git', ['-C', directory, 'check-ignore', '--no-index', '-q', '--', 'vault/note.md']);
    assert.equal(git.status, 0);
    assert.equal((await engine.rebuildRoutingIgnores())?.overrideExample, 'note.md');
  } finally { await cleanup(); }
});

test('parent local ignore rebuild follows the parent repository case setting', async () => {
  const data = await fixture('vault');
  const { engine, storage, directory, cleanup } = data;
  try {
    await fs.mkdir(data.root, { recursive: true }); execFileSync('git', ['init', '-q', directory]);
    await fs.writeFile(path.join(directory, '.gitignore'), 'vault/NOTE.md\n');
    await storage.write('note.md', 'note'); engine.settings.storageRules = presetRules(); engine.settings.routingIgnoreScope = 'local';
    engine.settings.parentBinding = { root: directory, prefix: 'vault', remote: 'origin', remoteBranch: 'main' };
    engine.parentRead = async () => ({ options: { fs: nodeFs, dir: directory, gitdir: path.join(directory, '.git') },
      prefix: 'vault', history: { trackedPaths: async () => [] } as unknown as NativeHistory });
    engine.parentIgnoreEditor = async () => ({ expected: null, save: async () => {} });
    for (const insensitive of ['false', 'true']) {
      execFileSync('git', ['-C', directory, 'config', 'core.ignorecase', insensitive]);
      const gitResult = spawnSync('git', ['-C', directory, 'check-ignore', '--no-index', '-q', '--', 'vault/note.md']);
      assert.equal((await engine.rebuildRoutingIgnores())?.overrideExample === 'note.md', gitResult.status === 0);
    }
  } finally { await cleanup(); }
});

test('parent local ignore refresh observes changed ancestor ignore rules', async () => {
  const data = await fixture('vault');
  const { engine, storage, directory, cleanup } = data;
  try {
    await fs.mkdir(data.root, { recursive: true });
    execFileSync('git', ['init', '-q', directory]);
    execFileSync('git', ['-C', directory, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'initial']);
    await storage.write('note.md', 'note');
    engine.settings.storageRules = presetRules();
    engine.settings.routingIgnoreScope = 'local';
    engine.settings.parentBinding = { root: directory, prefix: 'vault', remote: 'origin', remoteBranch: 'main' };
    engine.parentRead = async () => ({ options: { fs: nodeFs, dir: directory, gitdir: path.join(directory, '.git') },
      prefix: 'vault', history: { trackedPaths: async () => [] } as unknown as NativeHistory });
    let content: Uint8Array | null = null;
    engine.parentIgnoreEditor = async () => ({ expected: content, save: async text => { content = new TextEncoder().encode(text); } });
    engine.enableRoutingEvents();
    await engine.refreshRoutingIgnores();
    await fs.writeFile(path.join(directory, '.gitignore'), 'vault/note.md\n');
    assert.equal((await engine.refreshRoutingIgnores())?.overrideExample, 'note.md');
  } finally { await cleanup(); }
});

test('parent local ignore refresh handles a large hidden directory', async t => {
  const data = await fixture('vault');
  const { engine, directory, cleanup } = data;
  try {
    await fs.mkdir(data.root, { recursive: true });
    execFileSync('git', ['init', '-q', directory]);
    execFileSync('git', ['-C', directory, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'initial']);
    await fs.mkdir(path.join(data.root, '.cache'));
    await Promise.all(Array.from({ length: 1000 }, (_, i) => fs.writeFile(path.join(data.root, '.cache', i + '.bin'), '')));
    engine.settings.storageRules = presetRules();
    engine.settings.routingIgnoreScope = 'local';
    engine.settings.parentBinding = { root: directory, prefix: 'vault', remote: 'origin', remoteBranch: 'main' };
    engine.parentRead = async () => ({ options: { fs: nodeFs, dir: directory, gitdir: path.join(directory, '.git') },
      prefix: 'vault', history: { trackedPaths: async () => [] } as unknown as NativeHistory });
    let content: Uint8Array | null = null;
    engine.parentIgnoreEditor = async () => ({ expected: content, save: async text => { content = new TextEncoder().encode(text); } });
    engine.enableRoutingEvents();
    const start = performance.now();
    await engine.refreshRoutingIgnores();
    t.diagnostic(`Parent local refresh: 1000 hidden files in ${Math.round(performance.now() - start)} ms`);
  } finally { await cleanup(); }
});

test('parent local ignore rebuild prunes ignored hidden folders but visits ancestor exceptions', async () => {
  const data = await fixture('vault');
  const { engine, storage, directory, cleanup } = data;
  try {
    await fs.mkdir(data.root, { recursive: true });
    execFileSync('git', ['init', '-q', directory]);
    await fs.writeFile(path.join(directory, '.gitignore'), '!vault/.open/\n!vault/.open/visible.md\n');
    await storage.write('.cache/hidden.md', 'hidden');
    await storage.write('.open/visible.md', 'visible');
    engine.settings.storageRules = presetRules(); engine.settings.routingIgnoreScope = 'local';
    engine.settings.parentBinding = { root: directory, prefix: 'vault', remote: 'origin', remoteBranch: 'main' };
    engine.parentRead = async () => ({ options: { fs: nodeFs, dir: directory, gitdir: path.join(directory, '.git') },
      prefix: 'vault', history: { trackedPaths: async () => [] } as unknown as NativeHistory });
    engine.parentIgnoreEditor = async () => ({ expected: null, save: async () => {} });
    const visited: string[] = []; const list = storage.adapter.list.bind(storage.adapter);
    storage.adapter.list = async name => { visited.push(name); return list(name); };
    const result = await engine.rebuildRoutingIgnores();
    assert.ok(!visited.includes('.cache')); assert.ok(visited.includes('.open'));
    assert.equal(result?.overrideExample, '.open/visible.md');
  } finally { await cleanup(); }
});

test('parent pruning retains tracked and cloud-owned files under hidden folders', async () => {
  const data = await fixture('vault');
  const { engine, storage, directory, cleanup } = data;
  try {
    await fs.mkdir(data.root, { recursive: true }); execFileSync('git', ['init', '-q', directory]);
    await storage.write('.cache/tracked.md', 'tracked'); await storage.write('.cache/cloud.pdf', 'cloud');
    engine.settings.storageRules = presetRules(); engine.settings.routingIgnoreScope = 'local';
    engine.settings.parentBinding = { root: directory, prefix: 'vault', remote: 'origin', remoteBranch: 'main' };
    engine.parentRead = async () => ({ options: { fs: nodeFs, dir: directory, gitdir: path.join(directory, '.git') },
      prefix: 'vault', history: { trackedPaths: async () => ['.cache/tracked.md'] } as unknown as NativeHistory });
    engine.committedFiles = async () => ['.cache/tracked.md']; engine.cloudOwned.add('.cache/cloud.pdf');
    let content = ''; engine.parentIgnoreEditor = async () => ({ expected: null, save: async text => { content = text; } });
    const visited: string[] = []; const list = storage.adapter.list.bind(storage.adapter);
    storage.adapter.list = async name => { visited.push(name); return list(name); };
    const result = await engine.rebuildRoutingIgnores();
    assert.ok(!visited.includes('.cache')); assert.equal(result?.trackedExcluded, 1);
    assert.match(content, /cloud\.pdf/);
  } finally { await cleanup(); }
});

test('parent hidden-directory pruning agrees with native Git on ancestor exceptions', async () => {
  const data = await fixture('vault'); const { engine, storage, directory, cleanup } = data;
  try {
    await fs.mkdir(data.root, { recursive: true }); execFileSync('git', ['init', '-q', directory]);
    await fs.writeFile(path.join(directory, '.gitignore'), '!vault/.open/\n!vault/.open/visible.md\n');
    await storage.write('.cache/hidden.md', 'hidden'); await storage.write('.open/visible.md', 'visible');
    engine.settings.storageRules = presetRules(); engine.settings.routingIgnoreScope = 'local';
    engine.settings.parentBinding = { root: directory, prefix: 'vault', remote: 'origin', remoteBranch: 'main' };
    engine.parentRead = async () => ({ options: { fs: nodeFs, dir: directory, gitdir: path.join(directory, '.git') },
      prefix: 'vault', history: { trackedPaths: async () => [] } as unknown as NativeHistory });
    const exclude = path.join(directory, '.git', 'info', 'exclude');
    engine.parentIgnoreEditor = async () => ({ expected: new Uint8Array(await fs.readFile(exclude)), save: async text => { await fs.writeFile(exclude, text); } });
    const visited: string[] = []; const list = storage.adapter.list.bind(storage.adapter);
    storage.adapter.list = async name => { visited.push(name); return list(name); };
    const result = await engine.rebuildRoutingIgnores();
    const ignored = (name: string) => spawnSync('git', ['-C', directory, 'check-ignore', '--no-index', '-q', name]).status;
    assert.equal(ignored('vault/.cache/hidden.md'), 0); assert.ok(!visited.includes('.cache'));
    assert.equal(ignored('vault/.open/visible.md'), 1); assert.ok(visited.includes('.open'));
    assert.equal(result?.overrideExample, '.open/visible.md');
  } finally { await cleanup(); }
});

test('parent both-location rebuild reports an ignored parent directory', async () => {
  const data = await fixture('vault');
  const { engine, storage, directory, cleanup } = data;
  try {
    await fs.mkdir(data.root, { recursive: true });
    execFileSync('git', ['init', '-q', directory]);
    await fs.writeFile(path.join(directory, '.gitignore'), 'vault/\n');
    await storage.write('note.md', 'note');
    engine.settings.storageRules = presetRules();
    engine.settings.routingIgnoreScope = 'both';
    engine.settings.parentBinding = { root: directory, prefix: 'vault', remote: 'origin', remoteBranch: 'main' };
    engine.parentRead = async () => ({ options: { fs: nodeFs, dir: directory, gitdir: path.join(directory, '.git') },
      prefix: 'vault', history: { trackedPaths: async () => [] } as unknown as NativeHistory });
    engine.parentIgnoreEditor = async () => ({ expected: null, save: async () => {} });
    assert.equal((await engine.rebuildRoutingIgnores())?.overrideExample, 'note.md');
  } finally { await cleanup(); }
});

test('parent both-location refresh observes new ancestor ignores', async () => {
  const data = await fixture('vault');
  const { engine, storage, directory, cleanup } = data;
  try {
    await fs.mkdir(data.root, { recursive: true });
    execFileSync('git', ['init', '-q', directory]);
    execFileSync('git', ['-C', directory, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'initial']);
    await storage.write('note.md', 'note');
    engine.settings.storageRules = presetRules();
    engine.settings.routingIgnoreScope = 'both';
    engine.settings.parentBinding = { root: directory, prefix: 'vault', remote: 'origin', remoteBranch: 'main' };
    engine.parentRead = async () => ({ options: { fs: nodeFs, dir: directory, gitdir: path.join(directory, '.git') },
      prefix: 'vault', history: { trackedPaths: async () => [] } as unknown as NativeHistory });
    let content: Uint8Array | null = null;
    engine.parentIgnoreEditor = async () => ({ expected: content, save: async text => { content = new TextEncoder().encode(text); } });
    engine.enableRoutingEvents();
    await engine.refreshRoutingIgnores();
    await fs.writeFile(path.join(directory, '.gitignore'), 'vault/\n');
    assert.equal((await engine.refreshRoutingIgnores())?.overrideExample, 'note.md');
  } finally { await cleanup(); }
});

test('parent both-location refresh clears a resolved ancestor conflict', async () => {
  const data = await fixture('vault');
  const { engine, storage, directory, cleanup } = data;
  try {
    await fs.mkdir(data.root, { recursive: true });
    execFileSync('git', ['init', '-q', directory]);
    execFileSync('git', ['-C', directory, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'initial']);
    await fs.writeFile(path.join(directory, '.gitignore'), 'vault/\n');
    await storage.write('note.md', 'note');
    engine.settings.storageRules = presetRules();
    engine.settings.routingIgnoreScope = 'both';
    engine.settings.parentBinding = { root: directory, prefix: 'vault', remote: 'origin', remoteBranch: 'main' };
    engine.parentRead = async () => ({ options: { fs: nodeFs, dir: directory, gitdir: path.join(directory, '.git') },
      prefix: 'vault', history: { trackedPaths: async () => [] } as unknown as NativeHistory });
    let content: Uint8Array | null = null;
    engine.parentIgnoreEditor = async () => ({ expected: content, save: async text => { content = new TextEncoder().encode(text); } });
    engine.enableRoutingEvents();
    assert.equal((await engine.refreshRoutingIgnores())?.overrideExample, 'note.md');
    await fs.writeFile(path.join(directory, '.gitignore'), '');
    assert.equal((await engine.refreshRoutingIgnores())?.overrideExample, undefined);
  } finally { await cleanup(); }
});

test('parent manual rebuild notices ancestor rules changed after a prior scan', async () => {
  const data = await fixture('vault');
  const { engine, storage, directory, cleanup } = data;
  try {
    await fs.mkdir(data.root, { recursive: true });
    execFileSync('git', ['init', '-q', directory]);
    await storage.write('note.md', 'note');
    engine.settings.storageRules = presetRules();
    engine.settings.routingIgnoreScope = 'local';
    engine.settings.parentBinding = { root: directory, prefix: 'vault', remote: 'origin', remoteBranch: 'main' };
    engine.parentRead = async () => ({ options: { fs: nodeFs, dir: directory, gitdir: path.join(directory, '.git') },
      prefix: 'vault', history: { trackedPaths: async () => [] } as unknown as NativeHistory });
    engine.parentIgnoreEditor = async () => ({ expected: null, save: async () => {} });
    await engine.rebuildRoutingIgnores();
    await fs.writeFile(path.join(directory, '.gitignore'), 'vault/note.md\n');
    assert.equal((await engine.rebuildRoutingIgnores())?.overrideExample, 'note.md');
  } finally { await cleanup(); }
});

test('parent local ignore rebuild reports an ancestor rule allowing a cloud file', async () => {
  const data = await fixture('vault');
  const { engine, storage, directory, cleanup } = data;
  try {
    await fs.mkdir(data.root, { recursive: true });
    execFileSync('git', ['init', '-q', directory]);
    await fs.writeFile(path.join(directory, '.gitignore'), '!vault/\n!vault/video.mp4\n');
    await storage.write('video.mp4', 'video');
    engine.settings.storageRules = presetRules();
    engine.settings.routingIgnoreScope = 'local';
    engine.settings.parentBinding = { root: directory, prefix: 'vault', remote: 'origin', remoteBranch: 'main' };
    engine.parentRead = async () => ({ options: { fs: nodeFs, dir: directory, gitdir: path.join(directory, '.git') },
      prefix: 'vault', history: { trackedPaths: async () => [] } as unknown as NativeHistory });
    engine.parentIgnoreEditor = async () => ({ expected: null, save: async () => {} });
    assert.equal((await engine.rebuildRoutingIgnores())?.overrideExample, 'video.mp4');
  } finally { await cleanup(); }
});

test('parent local ignore rebuild surfaces unreadable ancestor rules', async () => {
  const data = await fixture('vault');
  const { engine, storage, directory, cleanup } = data;
  try {
    await fs.mkdir(data.root, { recursive: true });
    await storage.write('note.md', 'note');
    engine.settings.storageRules = presetRules();
    engine.settings.routingIgnoreScope = 'local';
    engine.settings.parentBinding = { root: directory, prefix: 'vault', remote: 'origin', remoteBranch: 'main' };
    const brokenFs = { promises: { readFile: async () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); } } };
    engine.parentRead = async () => ({ options: { fs: brokenFs as unknown as typeof nodeFs, dir: directory, gitdir: path.join(directory, '.git') },
      prefix: 'vault', history: { trackedPaths: async () => [] } as unknown as NativeHistory });
    let saved = false;
    engine.parentIgnoreEditor = async () => ({ expected: null, save: async () => { saved = true; } });
    await assert.rejects(engine.rebuildRoutingIgnores(), /denied/);
    assert.equal(saved, false);
  } finally { await cleanup(); }
});

test('parent both-location rebuild stops on unreadable ancestor rules', async () => {
  const data = await fixture('vault');
  const { engine, storage, directory, cleanup } = data;
  try {
    await fs.mkdir(data.root, { recursive: true });
    await storage.write('note.md', 'note');
    engine.settings.storageRules = presetRules();
    engine.settings.routingIgnoreScope = 'both';
    engine.settings.parentBinding = { root: directory, prefix: 'vault', remote: 'origin', remoteBranch: 'main' };
    const brokenFs = { promises: { readFile: async () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); } } };
    engine.parentRead = async () => ({ options: { fs: brokenFs as unknown as typeof nodeFs, dir: directory, gitdir: path.join(directory, '.git') },
      prefix: 'vault', history: { trackedPaths: async () => [] } as unknown as NativeHistory });
    let saved = false;
    engine.parentIgnoreEditor = async () => ({ expected: null, save: async () => { saved = true; } });
    await assert.rejects(engine.rebuildRoutingIgnores(), /denied/);
    assert.equal(saved, false);
    assert.equal(await storage.adapter.exists('.gitignore'), false);
  } finally { await cleanup(); }
});

test('two-location rebuild retries after shared ignore write fails', async () => {
  const { engine, storage, cleanup } = await fixture();
  try {
    engine.settings.storageRules = presetRules();
    engine.settings.routingIgnoreScope = 'both';
    await storage.write('note.md', 'note');
    const localPath = `${engine.gitdir}/info/exclude`;
    await storage.write(localPath, '# local manual\n');
    await storage.write('.gitignore', '# shared manual\n');
    const guarded = storage.guardedUpdate.bind(storage);
    let fail = true;
    storage.guardedUpdate = async (path, expected, desired) => {
      if (path === '.gitignore' && fail) {
        await storage.write(path, '# shared manual\n*.bak\n');
      }
      return guarded(path, expected, desired);
    };
    await assert.rejects(engine.rebuildRoutingIgnores(), /本机忽略规则已处理，共享 \.gitignore 更新失败 · Git 忽略文件发生变化/);
    const local = await storage.text(localPath);
    assert.ok(local.includes('# local manual\n'));
    assert.match(local, /EasyNotesSync Git allowlist/);
    assert.equal(await storage.text('.gitignore'), '# shared manual\n*.bak\n');
    fail = false;
    await engine.rebuildRoutingIgnores();
    assert.equal(await storage.text(localPath), local);
    assert.ok((await storage.text('.gitignore')).includes('# shared manual\n*.bak\n'));
    assert.match(await storage.text('.gitignore'), /EasyNotesSync Git allowlist/);
  } finally { await cleanup(); }
});

test('two-location rebuild leaves shared rules alone when local write fails', async () => {
  const { engine, storage, cleanup } = await fixture();
  try {
    engine.settings.storageRules = presetRules();
    engine.settings.routingIgnoreScope = 'both';
    await storage.write('note.md', 'note');
    await storage.write('.gitignore', '# original\n');
    const guarded = storage.guardedUpdate.bind(storage);
    storage.guardedUpdate = async (path, expected, desired) =>
      path.endsWith('/info/exclude') ? false : guarded(path, expected, desired);
    await assert.rejects(engine.rebuildRoutingIgnores(), /Git 忽略文件发生变化/);
    assert.equal(await storage.text('.gitignore'), '# original\n');
  } finally { await cleanup(); }
});

test('disabled routing ignore rebuild leaves both ignore files untouched', async () => {
  const { engine, storage, cleanup } = await fixture();
  try {
    engine.settings.storageRules = presetRules();
    engine.settings.routingIgnoreScope = 'none';
    await storage.write('.gitignore', '# shared manual\n');
    await storage.write(`${engine.gitdir}/info/exclude`, '# local manual\n');
    await engine.rebuildRoutingIgnores();
    assert.equal(await storage.text('.gitignore'), '# shared manual\n');
    assert.equal(await storage.text(`${engine.gitdir}/info/exclude`), '# local manual\n');
  } finally { await cleanup(); }
});

test('two-location rebuild is repeatable and preserves hand-written rules', async () => {
  const { engine, storage, cleanup } = await fixture();
  try {
    engine.settings.storageRules = presetRules();
    engine.settings.routingIgnoreScope = 'both';
    await storage.write('note.md', 'note');
    await storage.write('.gitignore', '# shared manual\nprivate.txt\n');
    await storage.write(`${engine.gitdir}/info/exclude`, '# local manual\nlocal.txt\n');
    await engine.rebuildRoutingIgnores();
    const shared = await storage.text('.gitignore');
    const local = await storage.text(`${engine.gitdir}/info/exclude`);
    await engine.rebuildRoutingIgnores();
    assert.equal(await storage.text('.gitignore'), shared);
    assert.equal(await storage.text(`${engine.gitdir}/info/exclude`), local);
    assert.match(shared, /# shared manual\nprivate\.txt/);
    assert.match(local, /# local manual\nlocal\.txt/);
  } finally { await cleanup(); }
});

test('two-location retry preserves a concurrent shared ignore edit', async () => {
  const { engine, storage, cleanup } = await fixture();
  try {
    engine.settings.storageRules = presetRules();
    engine.settings.routingIgnoreScope = 'both';
    await storage.write('note.md', 'note');
    await storage.write('.gitignore', '# original\n');
    const guarded = storage.guardedUpdate.bind(storage);
    let intercept = true;
    storage.guardedUpdate = async (path, expected, desired) => {
      if (path === '.gitignore' && intercept) {
        intercept = false;
        await storage.write('.gitignore', '# concurrent edit\ncustom.txt\n');
      }
      return guarded(path, expected, desired);
    };
    await assert.rejects(engine.rebuildRoutingIgnores(), /Git 忽略文件发生变化/);
    assert.equal(await storage.text('.gitignore'), '# concurrent edit\ncustom.txt\n');
    await engine.rebuildRoutingIgnores();
    assert.match(await storage.text('.gitignore'), /# concurrent edit\ncustom\.txt/);
  } finally { await cleanup(); }
});

test('parent local ignore rebuild honors intermediate and vault ignore overrides', async () => {
  const data = await fixture('folder/vault');
  const { engine, storage, directory, cleanup } = data;
  try {
    await fs.mkdir(data.root, { recursive: true });
    execFileSync('git', ['init', '-q', directory]);
    await fs.writeFile(path.join(directory, '.gitignore'), '*.md\n');
    await fs.writeFile(path.join(directory, 'folder/.gitignore'), '!vault/note.md\n');
    await storage.write('.gitignore', 'note.md\n');
    await storage.write('note.md', 'note');
    engine.settings.storageRules = presetRules();
    engine.settings.routingIgnoreScope = 'local';
    engine.settings.parentBinding = { root: directory, prefix: 'folder/vault', remote: 'origin', remoteBranch: 'main' };
    engine.parentRead = async () => ({ options: { fs: nodeFs, dir: directory, gitdir: path.join(directory, '.git') },
      prefix: 'folder/vault', history: { trackedPaths: async () => [] } as unknown as NativeHistory });
    engine.parentIgnoreEditor = async () => ({ expected: null, save: async () => {} });
    assert.equal(spawnSync('git', ['-C', directory, 'check-ignore', '--no-index', '-q', '--', 'folder/vault/note.md']).status, 0);
    assert.equal((await engine.rebuildRoutingIgnores())?.overrideExample, 'note.md');
  } finally { await cleanup(); }
});

test('parent local ignore rebuild reports paths containing spaces and unicode', async () => {
  const data = await fixture('笔记 [A]/vault');
  const { engine, storage, directory, cleanup } = data;
  try {
    await fs.mkdir(data.root, { recursive: true });
    execFileSync('git', ['init', '-q', directory]);
    await fs.writeFile(path.join(directory, '.gitignore'), '*.md\n');
    await storage.write('子目录/笔记 #1.md', 'note');
    engine.settings.storageRules = presetRules();
    engine.settings.routingIgnoreScope = 'local';
    const prefix = '笔记 [A]/vault';
    engine.settings.parentBinding = { root: directory, prefix, remote: 'origin', remoteBranch: 'main' };
    engine.parentRead = async () => ({ options: { fs: nodeFs, dir: directory, gitdir: path.join(directory, '.git') },
      prefix, history: { trackedPaths: async () => [] } as unknown as NativeHistory });
    engine.parentIgnoreEditor = async () => ({ expected: null, save: async () => {} });
    assert.equal((await engine.rebuildRoutingIgnores())?.overrideExample, '子目录/笔记 #1.md');
  } finally { await cleanup(); }
});

test('shared ignore rebuild does not require parent filesystem access', async () => {
  const { engine, storage, cleanup } = await fixture();
  try {
    await storage.write('note.md', 'note');
    engine.settings.storageRules = presetRules();
    engine.settings.routingIgnoreScope = 'shared';
    engine.settings.parentBinding = { root: 'parent', prefix: 'vault', remote: 'origin', remoteBranch: 'main' };
    engine.parentRead = async () => { throw new Error('unexpected parent access'); };
    // Shared rebuild still requires the tracked paths, so supply its snapshot separately.
    engine.committedFiles = async () => [];
    await engine.rebuildRoutingIgnores();
    assert.ok((await storage.text('.gitignore')).includes('EasyNotesSync Git allowlist'));
  } finally { await cleanup(); }
});

test('review fingerprints share a batch cache and status accepts a counted file list', async () => {
  const data = await fixture();
  try {
    await data.storage.write('a.md', 'a'); await data.storage.write('b.md', 'b');
    await data.engine.commitLocal('initial');
    const caches: object[] = [];
    const fingerprint = data.engine.changeFingerprint.bind(data.engine);
    data.engine.changeFingerprint = async (path, cache, reuse, legacy) => { caches.push(cache!); return fingerprint(path, cache, reuse, legacy); };
    data.engine.blob = async () => { throw new Error('review list read the historical file contents'); };
    await data.engine.reviewStatus([{ path: 'a.md', kind: '修改' }, { path: 'b.md', kind: '修改' }]);
    assert.equal(caches.length, 2); assert.ok(caches[0] === caches[1]);
    data.engine.changes = async () => { throw new Error('unexpected duplicate scan'); };
    assert.equal((await data.engine.state(2)).localChanges, 2);
  } finally { await data.cleanup(); }
});


test('history file lists compare tree object IDs without reading attachment blobs', async () => {
  const { engine, storage, root, cleanup } = await fixture();
  try {
    assert.deepEqual(await engine.changedFiles(null, 'HEAD'), []);
    await storage.write('changed.md', 'old'); await storage.write('deleted.md', 'delete');
    await storage.write('keep.bin', new Uint8Array(2 * 1048576)); await engine.commitLocal('base');
    const before = await engine.head();
    await storage.write('changed.md', 'new'); await storage.remove('deleted.md');
    await storage.write('new.md', 'added'); await engine.commitLocal('next');
    const after = (await engine.head())!;
    let reads = 0; const original = engine.blob.bind(engine);
    engine.blob = async (...args) => { reads++; return original(...args); };
    assert.deepEqual((await engine.changedFiles(before!, after)).sort(), ['changed.md', 'deleted.md', 'new.md']);
    assert.equal(reads, 0);
    const entries = await engine.changedFileEntries(before!, after);
    assert.deepEqual(entries.map(entry => [entry.path, entry.kind]).sort(), [['changed.md', '修改'], ['deleted.md', '删除'], ['new.md', '新增']]);
    const same = await engine.changedFileEntries(before!, after, 'keep.bin');
    assert.equal(same[0].kind, '内容相同'); assert.equal(reads, 0);
    assert.deepEqual(await engine.changedFileEntries(before!, after, 'absent.md'), []);
    const light = await engine.historyPage(undefined, 50, false);
    assert.ok(light.entries.length >= 2);
    assert.ok(light.entries.every(entry => entry.commit.changes === undefined));
    assert.ok(!(await engine.historyFilePaths(1)).includes('deleted.md'));
    assert.ok((await engine.historyFilePaths(1, true)).includes('deleted.md'));
    assert.equal(reads, 0);
    assert.ok((await engine.historyPage()).entries.some(entry => entry.commit.changes?.length));
    assert.equal(await engine.isHistoryBoundary(after), false);
    await storage.write(`${engine.gitdir}/shallow`, after + '\n');
    assert.equal(await engine.isHistoryBoundary(after), true);
    assert.equal(await engine.isHistoryBoundary(before!), false);
    assert.ok(!(await engine.historyFilePaths(1, true)).includes('deleted.md'));
    const run = (...args: string[]) => execFileSync('git', [`--git-dir=${path.join(root, GITDIR)}`, `--work-tree=${path.join(root, TREE)}`, ...args], { encoding: 'utf8', stdio: 'pipe' }).trim();
    run('update-index', '--chmod=+x', 'keep.bin');
    run('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'mode only');
    const modeChanges = await engine.changedFileEntries(after, run('rev-parse', 'HEAD'));
    assert.deepEqual(modeChanges.map(file => [file.path, file.kind]), [['keep.bin', '文件模式变更']]);
    assert.equal(modeChanges[0].previousOid, modeChanges[0].currentOid);
    engine.nativeHistory = new NativeHistory(execFile as never, root, () => GITDIR);
    assert.deepEqual(await engine.changedFileEntries(before!, after), entries);
    assert.deepEqual(await engine.changedFileEntries(after, run('rev-parse', 'HEAD')), modeChanges);
    assert.deepEqual(await engine.changedFileEntries(before!, after, 'keep.bin'), same);
    assert.equal(reads, 0);
  } finally { await cleanup(); }
});

test('automatic scans never open a tracked PDF that grows to 201 MiB or an untracked manual video', async () => {
  const data = await fixture();
  try {
    data.engine.settings.storageRules = presetRules();
    await data.storage.write('notes.pdf', 'old');
    await data.engine.commitLocal('base');
    await data.storage.write('clip.mp4', '');
    for (const name of ['notes.pdf', 'clip.mp4']) await fs.truncate(path.join(data.root, name), 201 * 1048576);
    const read = data.storage.adapter.readBinary;
    data.storage.adapter.readBinary = name => {
      assert.ok(!['notes.pdf', 'clip.mp4'].includes(name), 'unexpected content read: ' + name);
      return read(name);
    };
    await data.engine.refreshRoutingIgnores();
    assert.ok(!(await data.engine.changes()).some(row => ['notes.pdf', 'clip.mp4'].includes(row.path)));
    data.engine.cloudOwned.add('clip.mp4');
    assert.deepEqual(await data.engine.cloudCandidates(), []);
  } finally { await data.cleanup(); }
});
