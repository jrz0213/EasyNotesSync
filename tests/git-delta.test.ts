import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyGitDelta } from '../src/git-delta';

test('Git delta combines copy and insertion instructions', () => {
  const base = new TextEncoder().encode('abcdef');
  const delta = new Uint8Array([6, 6, 0x90, 2, 2, 88, 89, 0x91, 4, 2]);
  assert.equal(new TextDecoder().decode(applyGitDelta(base, delta, 100)), 'abXYef');
});

test('Git delta refuses bad base, truncation, oversized and out-of-range data', () => {
  const base = new Uint8Array([1, 2, 3]);
  assert.throws(() => applyGitDelta(base, new Uint8Array([4, 0]), 10), /基础/);
  assert.throws(() => applyGitDelta(base, new Uint8Array([3, 100]), 10), /超过/);
  assert.throws(() => applyGitDelta(base, new Uint8Array([3, 2, 0x91, 2, 2]), 10), /范围/);
  assert.throws(() => applyGitDelta(base, new Uint8Array([3, 2, 2, 1]), 10), /范围/);
  assert.throws(() => applyGitDelta(base, new Uint8Array([3, 1, 0]), 10), /范围/);
  assert.throws(() => applyGitDelta(base, new Uint8Array([0x80]), 10), /不完整/);
  assert.throws(() => applyGitDelta(base, new Uint8Array([3, 1]), 10), /大小/);
});

test('Git delta supports the implicit 65536 byte copy length', () => {
  const base = new Uint8Array(65536).fill(42);
  const delta = new Uint8Array([0x80, 0x80, 4, 0x80, 0x80, 4, 0x80]);
  assert.deepEqual(applyGitDelta(base, delta, 65536), base);
});
