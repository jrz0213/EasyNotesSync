import { test } from 'node:test';
import assert from 'node:assert/strict';
import { localRoutingBlock, mergeLargeGeneratedIgnore, updateGitAllowlist, gitIgnoreScan, routingIgnore, routingIgnored, updateLocallyPreserved, locallyPreserved, ROUTING_IGNORE_START, ROUTING_IGNORE_END } from '../src/git-routing-ignore';
import { Storage, type StorageAdapter } from '../src/storage';

test('Git ignore scans reuse rules while preserving nested overrides and directory exclusions', async () => {
  const rules = new Map([
    ['.git/info/exclude', '*.log\n'],
    ['.gitignore', '!keep.log\nblocked/\n*.tmp\n'],
    ['nested/.gitignore', '!keep.tmp\n'],
    ['blocked/.gitignore', '!keep.tmp\n'],
  ]);
  const reads = new Map<string, number>();
  const read = async (path: string) => {
    reads.set(path, (reads.get(path) ?? 0) + 1);
    return rules.get(path) ?? '';
  };
  const scan = gitIgnoreScan(read, '.git');
  for (const [path, expected] of [
    ['a.log', true], ['keep.log', false], ['nested/keep.tmp', false],
    ['nested/discard.tmp', true], ['nested/note.md', false], ['blocked/keep.tmp', true],
    ['blocked/', true], ['nested/.git', true],
  ] as const) assert.equal(await scan(path), expected, path);
  assert.deepEqual([...reads], [['.git/info/exclude', 1], ['.gitignore', 1], ['nested/.gitignore', 1]]);
  rules.set('.gitignore', '*.log\n');
  assert.equal(await gitIgnoreScan(read, '.git')('keep.log'), true);
});

test('Git ignore scanning honors repository case sensitivity like native Git', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'ens-ignore-case-'));
  try {
    execFileSync('git', ['init', '-q', repo]);
    for (const [pattern, file, insensitive] of [
      ['*.PDF\n', 'report.pdf', false], ['*.PDF\n', 'report.pdf', true],
      ['/Secret/\n', 'secret/a.md', false], ['/Secret/\n', 'secret/a.md', true],
      ['*.PDF\n', 'report.PDF', false],
    ] as const) {
      await writeFile(join(repo, '.gitignore'), pattern);
      const scan = gitIgnoreScan(async name => name === '.gitignore' ? pattern : '', '.git', insensitive);
      const native = spawnSync('git', ['-C', repo, '-c', `core.ignorecase=${insensitive}`, 'check-ignore', '--no-index', '-q', '--', file]);
      assert.equal(await scan(file), native.status === 0, `${pattern.trim()} ${file} ${insensitive}`);
    }
  } finally { await rm(repo, { recursive: true, force: true }); }
});

test('large vault subtrees and managed ignore sections exceed the JavaScript argument limit safely', async () => {
  const files = Array.from({ length: 150000 }, (_, index) => 'nested/' + index);
  const adapter: Pick<StorageAdapter, 'list'> = { list: async path => path === '' ? { files: [], folders: ['nested', 'skip'] }
    : path === 'nested' ? { files, folders: [] } : assert.fail('excluded directory visited') };
  const listed = await new Storage(adapter as StorageAdapter).files('', path => path === 'skip');
  assert.deepEqual(listed, [...files].sort());
  const decisions = new Map(files.map(path => ['/' + path, 'cloud'] as const));
  const text = routingIgnore('# manual\r\n', decisions);
  const changed = routingIgnore(text, new Map([['/nested/1', false]]));
  assert.equal(routingIgnored(changed).size, files.length - 1);
  assert.ok(changed.startsWith('# manual\r\n'));
  const keep = updateLocallyPreserved('', [...decisions.keys()]);
  assert.equal(locallyPreserved(updateLocallyPreserved(keep, [], path => path === '/nested/1')).size, files.length - 1);
});

test('large root ignore files preserve rule order across fixed and wildcard prefixes', async () => {
  const padding = Array.from({ length: 12000 }, (_, index) => `/LLM/examples/hidden-file-${index}.bin`);
  const text = [...padding, '/LLM/examples/HOLD.bin', '!/llm/examples/hold.bin',
    '/LLM/*/all.bin', '!/LLM/examples/all.bin', 'all.bin', '/LLM/报告/file.bin',
    '/blocked/', '!/blocked/keep.md', '/LLM/examples/', '!/LLM/examples/'].join('\r\n');
  const scan = gitIgnoreScan(async path => path === '.gitignore' ? text : '', '.git');
  for (const [path, expected] of [
    ['LLM/examples/hidden-file-11999.bin', true], ['LLM/examples/hold.bin', false],
    ['LLM/examples/all.bin', true], ['LLM/报告/file.bin', true], ['LLM/another/hold.bin', false],
    ['blocked/keep.md', true], ['elsewhere/hidden-file-11999.bin', false],
  ] as const) assert.equal(await scan(path), expected, path);
});

test('large literal ignore lists agree with Git for files, directories and overrides', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'ens-ignore-literals-'));
  try {
    execFileSync('git', ['init', '-q', repo]);
    const padding = Array.from({ length: 15000 }, (_, index) => `/notes/attachments/archive-${index}.pdf`);
    const text = [...padding, '/notes/blocked', '/notes/special name.pdf', '/notes/UPPER.pdf',
      '!/notes/special name.pdf', '/notes/sub/', '!/notes/sub/keep.md', '/notes/unicode-论文.pdf'].join('\n');
    await writeFile(join(repo, '.gitignore'), text);
    for (const insensitive of [true, false]) {
      const scan = gitIgnoreScan(async name => name === '.gitignore' ? text : '', '.git', insensitive);
      for (const file of ['notes/attachments/archive-14999.pdf', 'notes/attachments/other.pdf',
        'notes/blocked/child.md', 'notes/special name.pdf', 'notes/upper.pdf', 'notes/sub/keep.md', 'notes/unicode-论文.pdf']) {
        const native = spawnSync('git', ['-C', repo, '-c', `core.ignorecase=${insensitive}`, 'check-ignore', '--no-index', '-q', '--', file]);
        assert.ok(native.status === 0 || native.status === 1, native.stderr?.toString());
        assert.equal(await scan(file), native.status === 0, `${file} ignorecase=${insensitive}`);
      }
    }
  } finally { await rm(repo, { recursive: true, force: true }); }
});

test('large literal lists preserve Git precedence for special names and nested overrides', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'ens-ignore-order-'));
  try {
    execFileSync('git', ['init', '-q', repo]);
    const padding = Array.from({ length: 16000 }, (_, i) => `/archive/shared/unused-${i}.dat`);
    const rules = [...padding, '*.tmp', '!/notes/allowed.tmp', '/notes/allowed.tmp',
      '!/notes/allowed.tmp', '/notes/a#b.md', '/notes/file with spaces.md', '/notes/路径.md',
      '/notes/parent/', '!/notes/parent/keep.md', '/notes/UPPER.txt', '!/notes/upper.txt',
      '/notes/bracket[12].md', '/notes/star\\*.md'].join('\n');
    await writeFile(join(repo, '.gitignore'), rules);
    for (const caseInsensitive of [true, false]) {
      const scan = gitIgnoreScan(async file => file === '.gitignore' ? rules : '', '.git', caseInsensitive);
      for (const file of ['notes/allowed.tmp', 'notes/other.tmp', 'notes/a#b.md', 'notes/file with spaces.md',
        'notes/路径.md', 'notes/parent/keep.md', 'notes/upper.txt', 'notes/bracket1.md', 'notes/star*.md',
        'archive/shared/unused-0.dat', 'archive/shared/unused-15999.dat', 'archive/shared/missing.dat']) {
        const git = spawnSync('git', ['-C', repo, '-c', `core.ignorecase=${caseInsensitive}`, 'check-ignore', '--no-index', '-q', '--', file]);
        assert.ok(git.status === 0 || git.status === 1, git.stderr?.toString());
        assert.equal(await scan(file), git.status === 0, `${file}, ignorecase=${caseInsensitive}`);
      }
    }
  } finally { await rm(repo, { recursive: true, force: true }); }
});

test('generated Git exclusions preserve manual content and update only known file paths', () => {
  const original = '# manual\r\n*.tmp\r\n';
  const first = routingIgnore(original, new Map([['/视频/a.mp4', true], ['/notes.md', false], ['/a\\ b.pdf', true]]));
  assert.ok(first.startsWith(original));
  assert.ok(first.includes(`${ROUTING_IGNORE_START}\r\n`));
  assert.ok(first.includes('/a\\ b.pdf\r\n')); assert.ok(first.includes('/视频/a.mp4\r\n'));
  assert.equal(routingIgnore(first, new Map([['/视频/a.mp4', true]])), first);
  const changed = routingIgnore(first, new Map([['/视频/a.mp4', false]]));
  assert.ok(!changed.includes('/视频/a.mp4')); assert.ok(changed.includes('/a\\ b.pdf'));
  assert.ok(changed.includes(ROUTING_IGNORE_END));
  assert.equal(routingIgnore('manual without newline', new Map()), 'manual without newline');
});

test('cloud origin labels remain outside the Git ignore block used by earlier plugin versions', () => {
  const value = routingIgnore('# user\n', new Map([['/video.mp4', 'cloud'], ['/private.bin', 'ignore']]));
  const body = value.split(`${ROUTING_IGNORE_START}\n`)[1].split(`\n${ROUTING_IGNORE_END}`)[0].split('\n');
  assert.ok(body.every(line => line.startsWith('/')));
  assert.equal(routingIgnored(value).get('/video.mp4'), 'cloud');
  assert.equal(routingIgnored(value).get('/private.bin'), 'ignore');
  assert.equal(routingIgnore(value, new Map()), value);
});

test('whole-section merges preserve line endings and reject ambiguous rule changes', () => {
  const base = ['# BEGIN EasyNotesSync Git allowlist', '*', '!*/', '# END EasyNotesSync Git allowlist', '/manual.pdf',
    ROUTING_IGNORE_START, '/a.pdf', '/b.pdf', ROUTING_IGNORE_END,
    '# BEGIN easy-github cloud paths', '# /a.pdf', '# END easy-github cloud paths', ''].join('\r\n');
  const local = base.replace('!*/', '!*/\r\n.*/');
  const remote = base.replace('/b.pdf', '/c.pdf');
  assert.equal(mergeLargeGeneratedIgnore([base, local, remote]), local.replace('/b.pdf', '/c.pdf'));
  assert.equal(mergeLargeGeneratedIgnore([base, local, remote.replace('/manual.pdf', '/another-manual.pdf')]), undefined);
  assert.equal(mergeLargeGeneratedIgnore([base, local, remote.replace(ROUTING_IGNORE_END, '')]), undefined);
  assert.equal(mergeLargeGeneratedIgnore([base, base.replace('/b.pdf', '/d.pdf'), remote]), undefined);
  assert.equal(mergeLargeGeneratedIgnore([base, base.replace('# /a.pdf', '# /b.pdf'), base.replace('/b.pdf\r\n', '')]), undefined);
});

test('incomplete or modified managed blocks are preserved and reported', () => {
  assert.throws(() => routingIgnore(`${ROUTING_IGNORE_START}\n/foo\n`, new Map()), /不完整/);
  assert.throws(() => routingIgnore(`${ROUTING_IGNORE_START}\n*.jpg\n${ROUTING_IGNORE_END}\n`, new Map()), /无法识别/);
});

test('parent local block round-trips and confines its generated patterns to the vault', async () => {
  const vault = 'docs/my [notes]';
  const raw = '# user rules\n*.log\n';
  const generated = updateGitAllowlist('', new Set(['pdf']), '/.obsidian/');
  const result = localRoutingBlock(raw, vault).replace(routingIgnore(generated, new Map([['/large.pdf', true]])));
  assert.ok(result.endsWith(raw));
  assert.equal(localRoutingBlock(result, vault).replace(localRoutingBlock(result, vault).text), result);
  const scan = gitIgnoreScan(async path => path === '.git/info/exclude' ? result : '', '.git');
  const repo = await mkdtemp(join(tmpdir(), 'ens-parent-ignore-'));
  try {
    execFileSync('git', ['init', '-q', repo]);
    await writeFile(join(repo, '.git/info/exclude'), result);
    for (const [file, ignored] of [['other.txt', false], [vault + '/large.pdf', true],
      [vault + '/a/B.PDF', false], [vault + '/a/other.bin', true], ['other/a.bin', false], ['mine.log', true]] as const) {
      assert.equal(await scan(file), ignored, file);
      const native = spawnSync('git', ['-C', repo, 'check-ignore', '--no-index', '-q', '--', file]);
      assert.equal(native.status, ignored ? 0 : 1, file);
    }
  } finally { await rm(repo, { recursive: true, force: true }); }
});
import { spawnSync, execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
