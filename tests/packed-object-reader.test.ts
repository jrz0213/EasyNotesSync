import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, open, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PackIndex } from '../src/pack-index';
import { PackedObjectReader } from '../src/packed-object-reader';
import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';

test('packed reader reconstructs real Git history and checks pack identity', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ens-packed-reader-'));
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  try {
    git('init', '-b', 'main'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.invalid');
    const oids: string[] = [];
    for (let i = 0; i < 5; i++) {
      await writeFile(join(root, 'note.md'), 'long note with repeated text\n'.repeat(2000) + `version ${i}`);
      git('add', 'note.md'); git('commit', '-m', `version ${i}`); oids.push(git('rev-parse', 'HEAD:note.md'));
    }
    git('repack', '-adf', '--depth=40', '--window=40');
    const directory = join(root, '.git', 'objects', 'pack'); const files = await readdir(directory);
    const idx = files.find(name => name.endsWith('.idx'))!, pack = files.find(name => name.endsWith('.pack'))!;
    const index = await PackIndex.open(new Uint8Array(await readFile(join(directory, idx))));
    const file = await open(join(directory, pack), 'r');
    try {
      const size = (await file.stat()).size;
      const range = async (start: number, end: number) => { const bytes = new Uint8Array(end - start); const read = await file.read(bytes, 0, bytes.length, start); return bytes.subarray(0, read.bytesRead); };
      const reader = await PackedObjectReader.open(index, size, range, 1024 * 1024);
      for (const object of oids) assert.deepEqual((await reader.object(object))?.bytes, new Uint8Array(execFileSync('git', ['-C', root, 'cat-file', 'blob', object])));
      for (const oid of oids) assert.equal(await reader.objectSize(oid), Number(git('cat-file', '-s', oid)));
      assert.equal(await reader.object('0'.repeat(40)), null);
      await assert.rejects(PackedObjectReader.open(index, size, async (start, end) => end === size ? new Uint8Array(20) : range(start, end), 1024 * 1024), /不匹配/);
    } finally { await file.close(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('reference delta can resolve a verified base in another pack', async () => {
  const digest = (bytes: Uint8Array | string) => createHash('sha1').update(bytes).digest();
  const objectId = (value: string) => digest(`blob ${value.length}\0${value}`).toString('hex');
  const baseOid = objectId('abc'), targetOid = objectId('abZ');
  const make = async (oid: string, entry: Buffer) => {
    const header = Buffer.alloc(12); header.write('PACK'); header.writeUInt32BE(2, 4); header.writeUInt32BE(1, 8);
    const payload = Buffer.concat([header, entry]); const packHash = digest(payload); const pack = Buffer.concat([payload, packHash]);
    const idxHeader = Buffer.alloc(1032); idxHeader.writeUInt32BE(0xff744f63, 0); idxHeader.writeUInt32BE(2, 4);
    const first = parseInt(oid.slice(0, 2), 16); for (let i = first; i < 256; i++) idxHeader.writeUInt32BE(1, 8 + i * 4);
    const table = Buffer.alloc(8); table.writeUInt32BE(12, 4);
    const data = Buffer.concat([idxHeader, Buffer.from(oid, 'hex'), table, packHash]);
    const index = await PackIndex.open(new Uint8Array(Buffer.concat([data, digest(data)])));
    return PackedObjectReader.open(index, pack.length, async (start, end) => new Uint8Array(pack.subarray(start, end)), 1024);
  };
  const base = await make(baseOid, Buffer.concat([Buffer.from([0x33]), deflateSync(Buffer.from('abc'))]));
  const target = await make(targetOid, Buffer.concat([Buffer.from([0x76]), Buffer.from(baseOid, 'hex'), deflateSync(Buffer.from([3, 3, 0x90, 2, 1, 90]))]));
  const result = await target.object(targetOid, async (oid, active, depth) => (await base.object(oid, undefined, active, depth)) ?? undefined);
  assert.equal(await target.objectSize(targetOid), 3);
  assert.equal(new TextDecoder().decode(result?.bytes), 'abZ');
  await assert.rejects(target.object(targetOid), /不可用/);
  await assert.rejects(target.object(targetOid, async (_oid, active, depth) => (await target.object(targetOid, undefined, active, depth)) ?? undefined), /无效或过深/);
});
