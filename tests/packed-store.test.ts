import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as nativePath from 'node:path';
import * as nativeFs from 'node:fs';
import { desktopReadRange } from '../src/desktop-atomic-install';
import { Storage, type StorageAdapter } from '../src/storage';
import { PackedStore } from '../src/packed-store';
import { packedChangedTrees, packedCommitParents, packedTree } from '../src/packed-tree';
import { deflateSync, inflateSync } from 'node:zlib';
import { randomBytes } from 'node:crypto';
import { readFileTree } from '../src/existing';
import { defaults, Engine } from '../src/engine';

test('commit comparisons skip unchanged directories and handle file-directory replacements in both directions', async () => {
  const root = await fs.mkdtemp(join(tmpdir(), 'ens-changed-trees-'));
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: 'pipe' }).trim();
  try {
    git('init', '-b', 'main'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.invalid');
    await fs.mkdir(join(root, 'keep')); await fs.writeFile(join(root, 'keep', 'note.md'), 'untouched');
    await fs.writeFile(join(root, 'swap'), 'old'); git('add', '.'); git('commit', '-m', 'before');
    const before = git('rev-parse', 'HEAD'), stable = git('rev-parse', 'HEAD:keep');
    await fs.unlink(join(root, 'swap')); await fs.mkdir(join(root, 'swap')); await fs.writeFile(join(root, 'swap', 'new.md'), 'new');
    git('add', '-A'); git('commit', '-m', 'after');
    const after = git('rev-parse', 'HEAD');
    const visited = new Set<string>();
    const read = async (oid: string) => {
      visited.add(oid);
      const data = inflateSync(await fs.readFile(join(root, '.git', 'objects', oid.slice(0, 2), oid.slice(2))));
      const type = data.toString('ascii', 0, data.indexOf(32));
      if (type !== 'commit' && type !== 'tree') throw new Error('unexpected content read');
      return { type, bytes: data.subarray(data.indexOf(0) + 1) } as const;
    };
    for (const [left, right, removed, added] of [[before, after, 'swap', 'swap/new.md'], [after, before, 'swap/new.md', 'swap']]) {
      const delta = await packedChangedTrees(left, right, read);
      assert.deepEqual([...delta!.before.keys()], [removed]);
      assert.deepEqual([...delta!.after.keys()], [added]);
    }
    assert.ok(!visited.has(stable));
    const missing = git('rev-parse', 'HEAD:swap');
    assert.equal(await packedChangedTrees(before, after, oid => oid === missing ? Promise.resolve(undefined) : read(oid)), undefined);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('preview size stays unknown if the device ignores a large loose object range', async () => {
  let wholeReads = 0;
  const adapter = {
    stat: async () => ({ type: 'file', size: 2 * 1048576 }),
    getResourcePath: () => 'data:text/plain,unsupported',
    readBinary: async () => { wholeReads++; throw new Error('whole object read'); },
  } as unknown as StorageAdapter;
  const store = new PackedStore(new Storage(adapter), '.git');
  assert.equal(await store.blobSize('a'.repeat(40)), undefined);
  assert.equal(wholeReads, 0);
});

test('desktop preview reads only the header of a large loose blob', async () => {
  const contents = randomBytes(256 * 1024);
  const compressed = deflateSync(Buffer.concat([Buffer.from(`blob ${contents.length}\0`), contents]));
  let bytesRead = 0;
  const adapter = {
    stat: async () => ({ type: 'file', size: compressed.length }),
    readBinary: async () => { assert.fail('unexpected whole object read'); },
  } as unknown as StorageAdapter;
  const read = async (_path: string, start: number, end: number) => {
    bytesRead += end - start;
    return compressed.subarray(start, end);
  };
  const store = new PackedStore(new Storage(adapter, undefined, undefined, undefined, undefined, undefined, false, read), '.git');
  assert.equal(await store.blobSize('a'.repeat(40)), contents.length);
  assert.ok(bytesRead > 0 && bytesRead < compressed.length);
});

test('packed store uses bounded resource ranges and falls back if ranges are unavailable', async () => {
  const root = await fs.mkdtemp(join(tmpdir(), 'ens-packed-store-'));
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const original = globalThis.fetch;
  try {
    git('init', '-b', 'main'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.invalid');
    await fs.writeFile(join(root, 'note.md'), 'hello packed world');
    await fs.mkdir(join(root, 'nested')); await fs.writeFile(join(root, 'nested', '另一篇.md'), 'nested');
    git('add', '.'); git('commit', '-m', 'first');
    const oid = git('rev-parse', 'HEAD:note.md'), nested = git('rev-parse', 'HEAD:nested/另一篇.md'), parent = git('rev-parse', 'HEAD');
    const siblingTree = git('rev-parse', 'HEAD:nested');
    const siblingObject = join(root, '.git', 'objects', siblingTree.slice(0, 2), siblingTree.slice(2));
    // Only the unrelated subtree is inaccessible. A path-specific query still works.
    const held = join(root, 'held-tree');
    await fs.rename(siblingObject, held);
    try {
      const options = { fs: { promises: fs }, dir: root };
      const files = await readFileTree(options, parent, {}, '', 'note.md');
      assert.deepEqual([...files.keys()], ['note.md']);
      assert.equal(files.get('note.md')?.oid, oid);
      await assert.rejects(readFileTree(options, parent, {}, '', 'nested/另一篇.md'));
    } finally { await fs.rename(held, siblingObject); }
    git('commit', '--allow-empty', '-m', 'second'); const head = git('rev-parse', 'HEAD'); git('repack', '-ad');
    let indexReads = 0;
    const adapter = {
      exists: async (p: string) => fs.access(join(root, p)).then(() => true, () => false),
      stat: async (p: string) => { try { const s = await fs.stat(join(root, p)); return { type: s.isDirectory() ? 'folder' : 'file', size: s.size, mtime: s.mtimeMs, ctime: s.ctimeMs }; } catch { return null; } },
      list: async (p: string) => ({ files: (await fs.readdir(join(root, p))).map(name => `${p}/${name}`), folders: [] }),
      readBinary: async (p: string) => {
        if (p.endsWith('.idx')) indexReads++;
        return new Uint8Array(await fs.readFile(join(root, p))).buffer;
      },
      getResourcePath: (p: string) => `https://local.invalid/${p}`,
    } as unknown as StorageAdapter;
    let calls = 0;
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls++; const range = /^bytes=(\d+)-(\d+)$/.exec(new Headers(init?.headers).get('range')!)!;
      const start = Number(range[1]), end = Number(range[2]);
      const path = new URL(String(url)).pathname.slice(1); const bytes = await fs.readFile(join(root, path));
      return new Response(bytes.subarray(start, end + 1), { status: 206, headers: { 'content-range': `bytes ${start}-${end}/${bytes.length}` } });
    }) as typeof fetch;
    const engine = new Engine(new Storage(adapter), async () => { throw Error('unexpected network request'); },
      { ...defaults, repositoryMode: 'existing' }, () => '');
    assert.deepEqual(await engine.historyComparisonSizes('note.md', parent, head), [18, 18]);
    assert.equal(indexReads, 1);
    const store = new PackedStore(new Storage(adapter), '.git');
    assert.equal(new TextDecoder().decode(await store.blob(oid)), 'hello packed world'); assert.ok(calls >= 3);
    const beforeNative = calls;
    const nativeAdapter = { ...adapter, readBinary: async (file: string) => {
      assert.ok(!file.endsWith('.pack'), 'native reads must not load a complete pack');
      return adapter.readBinary(file);
    } };
    const nativeRead = desktopReadRange(root, nativeFs, nativePath);
    const nativeStore = new PackedStore(new Storage(nativeAdapter, undefined, undefined, undefined, undefined, undefined, false, nativeRead), '.git');
    assert.equal(new TextDecoder().decode(await nativeStore.blob(oid)), 'hello packed world');
    assert.equal(calls, beforeNative, 'desktop reads must not request an Obsidian resource URL');
    const tree = await packedTree(head, id => store.object(id));
    assert.equal(tree?.get('note.md')?.oid, oid); assert.equal(tree?.get('nested/另一篇.md')?.oid, nested);
    const visited: string[] = [];
    const single = await packedTree(head, async id => { visited.push(id); return store.object(id); }, 'note.md');
    assert.deepEqual([...single!.keys()], ['note.md']);
    assert.deepEqual(visited, [head, git('rev-parse', 'HEAD^{tree}')]);
    const nestedOnly = await packedTree(head, id => store.object(id), 'nested/另一篇.md');
    assert.deepEqual([...nestedOnly!], [['nested/另一篇.md', tree!.get('nested/另一篇.md')]]);
    const cancelled = new AbortController();
    let objectsRead = 0;
    await assert.rejects(packedTree(head, async id => {
      objectsRead++;
      cancelled.abort(new Error('left history'));
      return store.object(id);
    }, undefined, cancelled.signal), /left history/);
    assert.equal(objectsRead, 1);
    const beforeCachedCommit = calls;
    assert.deepEqual(packedCommitParents(await store.object(head)), [parent]);
    assert.equal(calls, beforeCachedCommit, 'verified commit is reused within the same operation');
    assert.equal(await packedTree(head, async () => undefined), undefined);
    const requested: string[] = [];
    globalThis.fetch = (async (url: string | URL | Request) => {
      const pathname = new URL(String(url)).pathname.slice(1); requested.push(pathname);
      const contents = await fs.readFile(join(root, pathname));
      return new Response(contents, { status: 206, headers: { 'content-range': `bytes 0-0/${contents.length}`, 'content-length': '1' } });
    }) as typeof fetch;
    assert.equal(await new PackedStore(new Storage(adapter), '.git').blob(oid), undefined);
    assert.ok(requested.some(name => name.endsWith('.idx')));
    assert.ok(!requested.some(name => name.endsWith('.pack')), 'a broken resource handler must never be probed on a large pack');
    globalThis.fetch = (async () => new Response('unsupported', { status: 200 })) as typeof fetch;
    assert.equal(await new PackedStore(new Storage(adapter), '.git').blob(oid), undefined);
    git('commit', '--allow-empty', '-m', 'loose'); const looseHead = git('rev-parse', 'HEAD');
    assert.deepEqual(packedCommitParents(await new PackedStore(new Storage(adapter), '.git').object(looseHead)), [head]);
  } finally { globalThis.fetch = original; await fs.rm(root, { recursive: true, force: true }); }
});
