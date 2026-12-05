import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import { createHash, randomBytes } from 'node:crypto';
import { decodePackEntry, decodePackEntryStream, type PackBaseReader } from '../src/pack-entry';

const oid = (value: string) => createHash('sha1').update(`blob ${Buffer.byteLength(value)}\0${value}`).digest('hex');
const bases: PackBaseReader = { offset: async () => ({ type: 'blob', bytes: new TextEncoder().encode('xyz') }), oid: async () => { throw new Error('unexpected'); } };
test('bounded packed blob and offset delta decode and verify object identity', async () => {
  const plain = new Uint8Array([0x33, ...deflateSync(Buffer.from('abc'))]);
  const ranges: number[][] = [];
  await decodePackEntryStream(12, 12 + plain.length, oid('abc'), bases, 32, async (start, end) => {
    ranges.push([start, end]); return plain.subarray(start - 12, end - 12);
  });
  assert.deepEqual(ranges, [[12, 12 + plain.length]]);
  assert.equal(new TextDecoder().decode((await decodePackEntry(plain, 12, oid('abc'), bases, 32)).bytes), 'abc');
  const delta = new Uint8Array([0x66, 1, ...deflateSync(Buffer.from([3, 3, 3, 97, 98, 99]))]);
  assert.equal(new TextDecoder().decode((await decodePackEntry(delta, 13, oid('abc'), bases, 32)).bytes), 'abc');
  await assert.rejects(decodePackEntry(plain, 12, '0'.repeat(40), bases, 32), /校验/);
  await assert.rejects(decodePackEntry(plain, 12, oid('abc'), bases, 2), /超过/);
  await assert.rejects(decodePackEntry(new Uint8Array([0x66, 0]), 13, oid('abc'), bases, 32), /偏移/);
});

test('large packed object decompresses through bounded range requests and uses asynchronous verification', async t => {
  const bytes = randomBytes(5 * 1048576); let remaining = bytes.length;
  const header = [(3 << 4) | (remaining & 15)]; remaining = Math.floor(remaining / 16);
  while (remaining) { header[header.length - 1] |= 128; header.push(remaining & 127); remaining = Math.floor(remaining / 128); }
  const entry = Buffer.concat([Buffer.from(header), deflateSync(bytes)]);
  const expected = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
  const digest = t.mock.method(crypto.subtle, 'digest');
  let largest = 0, next = 12;
  const result = await decodePackEntryStream(12, 12 + entry.length, expected, bases, bytes.length, async (start, end) => {
    assert.equal(start, next); next = end;
    largest = Math.max(largest, end - start); return entry.subarray(start - 12, end - 12);
  });
  assert.ok(largest <= 256 * 1024);
  assert.deepEqual(result.bytes, new Uint8Array(bytes));
  assert.equal(digest.mock.callCount(), 1);
  assert.equal(digest.mock.calls[0].arguments[0], 'SHA-1');
  digest.mock.mockImplementation(async () => new Uint8Array(20).buffer);
  await assert.rejects(decodePackEntry(entry, 12, expected, bases, bytes.length), /校验/);
  digest.mock.mockImplementation(async () => { throw new DOMException('Unavailable', 'NotSupportedError'); });
  assert.deepEqual((await decodePackEntry(entry, 12, expected, bases, bytes.length)).bytes, result.bytes);
});
