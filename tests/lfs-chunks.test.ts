import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { splitLfsObject, parseLfsChunks, assembleLfsChunks, lfsChunkPins, verifyLfsChunkPins } from '../src/lfs-chunks';

const sha256 = (value: Uint8Array) => createHash('sha256').update(value).digest('hex');
function source(bytes: Uint8Array) {
  return { size: bytes.length, oid: sha256(bytes), sha1: '', read: async (start: number, end: number) => bytes.slice(start, end), close: async () => {} };
}

test('chunked backup round trips arbitrary ZIP-like bytes and verifies each part', async () => {
  const bytes = new Uint8Array([0x50, 0x4b, 3, 4, 0, 255, 1, 2, 3, 4, 5]);
  const parts = new Map<string, Uint8Array>();
  const manifest = await splitLfsObject(source(bytes), async (oid, part) => { parts.set(oid, part); }, async () => {}, 4);
  const parsed = parseLfsChunks(manifest)!; const output: Uint8Array[] = [];
  await assembleLfsChunks(parsed, async oid => parts.get(oid)!, async bytes => { output.push(bytes); });
  assert.deepEqual(Buffer.concat(output), Buffer.from(bytes));
  assert.deepEqual(parsed.parts.map(part => part.size), [4, 4, 3]);
  parts.set(parsed.parts[0].oid, new Uint8Array(4));
  await assert.rejects(assembleLfsChunks(parsed, async oid => parts.get(oid)!, async () => {}), /校验/);
});

test('chunked backup rejects source mutation and malformed manifests', async () => {
  const data = new Uint8Array([1, 2, 3]); const original = source(data);
  original.read = async () => new Uint8Array([3, 2, 1]);
  await assert.rejects(splitLfsObject(original, async () => {}, async () => {}, 4), /变化|校验/);
  assert.equal(parseLfsChunks(new TextEncoder().encode('ordinary file')), null);
  const invalid = new TextEncoder().encode('easy-git-lfs-chunks/v1\n{"size":3,"oid":"' + 'a'.repeat(64) + '","chunkSize":4,"parts":[]}');
  assert.throws(() => parseLfsChunks(invalid), /分片/);
});

test('empty backup is restored only if its whole-file checksum matches', async () => {
  const manifest = await splitLfsObject(source(new Uint8Array()), async () => { throw new Error('unexpected part'); });
  const parsed = parseLfsChunks(manifest)!; let writes = 0;
  await assembleLfsChunks(parsed, async () => { throw new Error('unexpected read'); }, async () => { writes++; });
  assert.equal(writes, 0);
  parsed.oid = 'a'.repeat(64);
  await assert.rejects(assembleLfsChunks(parsed, async () => new Uint8Array(), async () => {}), /校验/);
});

test('each unique chunk has an immutable Git LFS reference and missing references are rejected', async () => {
  const bytes = new Uint8Array([1, 2, 1, 2, 3]);
  const encoded = await splitLfsObject(source(bytes), async () => {}, async () => {}, 2);
  const manifest = parseLfsChunks(encoded)!;
  const pins = lfsChunkPins(manifest);
  assert.equal(pins.size, 2);
  assert.ok([...pins.keys()].every(path => /^\.easy-github\/lfs-pins\/v1\/[a-f0-9]{64}$/.test(path)));
  await verifyLfsChunkPins(manifest, async path => pins.get(path) ?? null);
  const first = [...pins.keys()][0]; pins.delete(first);
  await assert.rejects(verifyLfsChunkPins(manifest, async path => pins.get(path) ?? null), /分片引用/);
  pins.set(first, new TextEncoder().encode('not a pointer'));
  await assert.rejects(verifyLfsChunkPins(manifest, async path => pins.get(path) ?? null), /分片引用/);
});

test('interrupted splitting stops before a manifest can be published', async () => {
  const bytes = new Uint8Array([1, 2, 3, 4, 5]); let checks = 0; let saved = 0;
  await assert.rejects(splitLfsObject(source(bytes), async () => { saved++; }, async () => {
    if (++checks === 2) throw new Error('paused');
  }, 2), /paused/);
  assert.equal(saved, 1);
});


test('whole-file SHA-256 stays identical across fragment sizes and localized edits reuse unchanged fragments', async () => {
  const original = new Uint8Array(1027); for (let i = 0; i < original.length; i++) original[i] = (i * 17) % 251;
  const whole = sha256(original);
  for (const size of [7, 64, 256]) {
    const parts = new Map<string, Uint8Array>();
    const encoded = await splitLfsObject(source(original), async (oid, bytes) => { parts.set(oid, bytes); }, async () => {}, size);
    const manifest = parseLfsChunks(encoded)!;
    assert.equal(manifest.oid, whole);
    const restored: Uint8Array[] = [];
    await assembleLfsChunks(manifest, async oid => parts.get(oid)!, async bytes => { restored.push(bytes); });
    assert.equal(sha256(Buffer.concat(restored)), whole);
    const changed = original.slice(); changed[3] ^= 1;
    const next = parseLfsChunks(await splitLfsObject(source(changed), async () => {}, async () => {}, size))!;
    assert.notEqual(next.oid, whole);
    assert.notEqual(next.parts[0].oid, manifest.parts[0].oid);
    assert.deepEqual(next.parts.slice(1), manifest.parts.slice(1));
  }
});
