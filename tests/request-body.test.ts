import { test } from 'node:test';
import assert from 'node:assert/strict';
import { requestBody } from '../src/network';
import { hash } from '../src/storage';
import { createHash } from 'node:crypto';

test('request bodies reuse whole buffers and isolate subarray ranges', () => {
  const bytes = new Uint8Array([1, 2, 3, 4]);
  assert.equal(requestBody(bytes), bytes.buffer);
  const result = requestBody(bytes.subarray(1, 3));
  assert.notEqual(result, bytes.buffer);
  assert.deepEqual([...new Uint8Array(result)], [2, 3]);
});

test('hashing a view ignores surrounding bytes', async () => {
  const bytes = new Uint8Array([9, 1, 2, 3, 9]).subarray(1, 4);
  assert.equal(await hash(bytes), createHash('sha256').update(bytes).digest('hex'));
});
