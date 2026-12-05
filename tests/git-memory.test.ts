import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Storage } from '../src/storage';
import { gitHttp } from '../src/network';

test('Git filesystem returns the original pack ArrayBuffer and preserves ordinary binary reads', async () => {
  const data = new Uint8Array([80, 65, 67, 75]).buffer;
  const storage = new Storage({ exists: async () => true, readBinary: async () => data } as never);
  const files = storage.fs().promises;
  const pack = '/.git/objects/pack/pack-' + 'a'.repeat(40) + '.pack';
  assert.equal(await files.readFile(pack), data);
  assert.equal(await files.readFile(pack, 'utf8'), 'PACK');
  const result = await files.readFile('/attachment.bin');
  assert.ok(result instanceof Uint8Array);
  assert.equal(result.buffer, data);
  assert.deepEqual([...result], [80, 65, 67, 75]);
});

test('Git HTTP reuses a single chunk and preserves multiple chunk contents', async () => {
  let received: Uint8Array | string | undefined;
  const http = gitHttp(async (_url, _method, _headers, body) => {
    received = body;
    return { status: 200, headers: {}, body: new Uint8Array() };
  });
  const chunk = new Uint8Array([1, 2, 3]);
  await http.request({ url: 'https://example.invalid/repo', body: (async function* () { yield chunk; })() });
  assert.equal(received, chunk);
  await http.request({ url: 'https://example.invalid/repo', body: (async function* () { yield chunk; yield new Uint8Array([4]); })() });
  assert.deepEqual(received, new Uint8Array([1, 2, 3, 4]));
});
