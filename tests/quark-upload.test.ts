import test from 'node:test';
import assert from 'node:assert/strict';
import { browserQuarkUpload } from '../src/quark-upload';

test('Quark signed upload sends raw bytes without adding a content type', async () => {
  let options: RequestInit | undefined;
  const fetcher = (async (_url: string, init?: RequestInit) => {
    options = init;
    return new Response(null, { status: 200, headers: { ETag: 'part-tag' } });
  }) as typeof fetch;
  const send = browserQuarkUpload(fetcher);
  const data = new Uint8Array([0, 1, 255]);
  const result = await send('https://upload.example/part', 'PUT', { Authorization: 'signed', 'X-Oss-Date': 'date' }, data);
  assert.equal(result.status, 200); assert.equal(result.headers.etag, 'part-tag');
  assert.equal(options?.method, 'PUT'); assert.equal(options?.credentials, 'omit'); assert.equal(options?.redirect, 'error');
  assert.equal(Object.keys(options?.headers as object).some(k => k.toLowerCase() === 'content-type'), false);
  assert.deepEqual([...new Uint8Array(options?.body as ArrayBuffer)], [...data]);
});

test('Quark signed upload hides network addresses and rejects unsafe requests', async () => {
  const send = browserQuarkUpload((async () => { throw new TypeError('https://secret.example/token'); }) as typeof fetch);
  await assert.rejects(send('https://upload.example/part', 'PUT', {}, new Uint8Array([1])), error => {
    assert.match((error as Error).message, /上传/); assert.doesNotMatch((error as Error).message, /secret/); return true;
  });
  await assert.rejects(send('http://upload.example/part', 'PUT', {}, new Uint8Array([1])), /HTTPS/);
});

test('Quark upload reuses a sliced view without sending unrelated bytes', async () => {
  const backing = new Uint8Array([7, 1, 2, 3, 9]); const data = backing.subarray(1, 4);
  let body: BodyInit | null | undefined;
  const send = browserQuarkUpload((async (_url, init) => { body = init?.body; return new Response(null, { status: 200 }); }) as typeof fetch);
  await send('https://upload.example/part', 'PUT', {}, data);
  assert.equal(body, data);
  assert.deepEqual([...new Uint8Array(await new Response(body).arrayBuffer())], [1, 2, 3]);
});
