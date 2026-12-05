import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readResourceRange } from '../src/resource-range';

test('resource ranges require exact partial responses and preserve bytes', async () => {
  let requested = '';
  const fetcher = async (_url: unknown, init?: RequestInit) => {
    requested = new Headers(init?.headers).get('range')!;
    return new Response(new Uint8Array([3, 4]), { status: 206, headers: { 'content-range': 'bytes 2-3/8', 'content-length': '2' } });
  };
  assert.deepEqual(await readResourceRange('https://local.invalid/file', 2, 4, 8, fetcher as typeof fetch), new Uint8Array([3, 4]));
  assert.equal(requested, 'bytes=2-3');
});

test('Android byte streams receive bounded buffers and are cancelled at the requested end', async () => {
  const requested: number[] = [];
  let cancelled = false, offset = 0;
  const stream = new ReadableStream({
    type: 'bytes',
    pull(controller: ReadableByteStreamController) {
      const request = controller.byobRequest!;
      const target = request.view!;
      requested.push(target.byteLength);
      const bytes = new Uint8Array(target.buffer, target.byteOffset, target.byteLength);
      const count = Math.min(bytes.length, 16384);
      for (let i = 0; i < count; i++) bytes[i] = (offset + i) % 251;
      offset += count; request.respond(count);
    },
    cancel() { cancelled = true; },
  });
  const length = 70000;
  const send = async () => new Response(stream, { status: 206, headers: { 'content-range': 'bytes 0-69999/9999999' } });
  const bytes = await readResourceRange('https://local.invalid', 0, length, 9999999, send);
  assert.equal(cancelled, true); assert.equal(offset, length);
  assert.equal(Math.max(...requested), 65536);
  assert.deepEqual(bytes, Uint8Array.from({ length }, (_, i) => i % 251));
});

test('resource ranges reject ignored, incorrect and truncated responses and stop at the requested length', async () => {
  const response = (status: number, range: string, bytes: number[]) => async () => new Response(new Uint8Array(bytes), { status, headers: { 'content-range': range } });
  await assert.rejects(readResourceRange('https://local.invalid', 0, 2, 8, response(200, 'bytes 0-1/8', [1, 2]) as typeof fetch), /不支持/);
  await assert.rejects(readResourceRange('https://local.invalid', 0, 2, 8, response(206, 'bytes 1-2/8', [1, 2]) as typeof fetch), /不支持/);
  await assert.rejects(readResourceRange('https://local.invalid', 0, 2, 8, response(206, 'bytes 0-1/8', [1]) as typeof fetch), /长度/);
  assert.deepEqual(await readResourceRange('https://local.invalid', 0, 2, 8, response(206, 'bytes 0-1/8', [1, 2, 3]) as typeof fetch), new Uint8Array([1, 2]));
  await assert.rejects(readResourceRange('https://local.invalid', 0, 5 * 1048576, 5 * 1048576), /范围/);
});
