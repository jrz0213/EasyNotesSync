import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PackIndex } from '../src/pack-index';

test('pack index locates an object in a real Git pack and rejects corruption', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ens-pack-index-'));
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  try {
    git('init', '-b', 'main'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.invalid');
    await writeFile(join(root, 'note.md'), 'hello'); git('add', 'note.md'); git('commit', '-m', 'first');
    const oid = git('rev-parse', 'HEAD:note.md'); git('repack', '-ad');
    const directory = join(root, '.git', 'objects', 'pack');
    const filename = (await readdir(directory)).find(name => name.endsWith('.idx'))!;
    const bytes = new Uint8Array(await readFile(join(directory, filename)));
    const index = await PackIndex.open(bytes); const offset = index.find(oid);
    assert.ok(offset !== null && offset >= 12);
    const native = git('verify-pack', '-v', join(directory, filename)).split(/\r?\n/).find(line => line.startsWith(oid + ' '));
    assert.ok(native);
    assert.equal(Number(native.trim().split(/\s+/)[4]), offset);
    assert.equal(index.find('0'.repeat(40)), null);
    assert.throws(() => index.find('--bad'), /编号/);
    const corrupted = bytes.slice(); corrupted[1032] ^= 1;
    await assert.rejects(PackIndex.open(corrupted), /校验/);
    await assert.rejects(PackIndex.open(bytes.subarray(0, 30)), /不完整/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
