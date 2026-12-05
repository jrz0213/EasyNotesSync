import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { rangedDownloads, desktopRanges, type NativeDownloads } from '../src/range-download';

test('browser range requests reject full responses before reading and bound streamed bytes', async () => {
  let reads = 0;
  const full = new Response(new ReadableStream({ pull(controller) { reads++; controller.enqueue(new Uint8Array(1)); } }), { status: 200 });
  const send = rangedDownloads(1024 * 1048576, undefined, async () => full);
  await assert.rejects(send('https://file.example/a', 'GET', { Range: 'bytes=0-3' }), /正确的下载分片/);
  assert.ok(reads <= 1, 'a full body must not be consumed');
  const good = rangedDownloads(8, undefined, async () => new Response(new Uint8Array([1, 2, 3, 4]), { status: 206, headers: { 'Content-Range': 'bytes 0-3/8' } }));
  assert.deepEqual((await good('https://file.example/a', 'GET', { Range: 'bytes=0-3' })).body, new Uint8Array([1, 2, 3, 4]));
  const tooLong = rangedDownloads(8, undefined, async () => new Response(new Uint8Array(5), { status: 206, headers: { 'Content-Range': 'bytes 0-3/8' } }));
  await assert.rejects(tooLong('https://file.example/a', 'GET', { Range: 'bytes=0-3' }), /超出分片/);
  const wrongTotal = rangedDownloads(8, undefined, async () => new Response(new Uint8Array(4), { status: 206, headers: { 'Content-Range': 'bytes 0-3/9' } }));
  await assert.rejects(wrongTotal('https://file.example/a', 'GET', { Range: 'bytes=0-3' }), /正确的下载分片/);
});

test('native download never reads an oversized temporary file and always cleans its cache', async () => {
  let size = 1024 * 1048576; let reads = 0; let cleaned = 0;
  const native: NativeDownloads = {
    downloadFile: async options => { assert.equal(options.directory, 'CACHE'); assert.equal(options.headers.Range, 'bytes=0-3'); },
    stat: async () => ({ size }),
    readFile: async () => { reads++; return { data: 'AQIDBA==' }; },
    deleteFile: async () => { cleaned++; },
  };
  const send = rangedDownloads(1024 * 1048576, native);
  await assert.rejects(send('https://file.example/a', 'GET', { Range: 'bytes=0-3' }), /分片大小/);
  assert.equal(reads, 0); assert.equal(cleaned, 1);
  size = 4;
  assert.deepEqual((await send('https://file.example/a', 'GET', { Range: 'bytes=0-3' })).body, new Uint8Array([1, 2, 3, 4]));
  assert.equal(cleaned, 2);
});

test('native range downloads clean temporary files after authorization and network failures', async () => {
  let cleaned = 0; let read = false; let failure = 'HTTP 403';
  const native: NativeDownloads = {
    downloadFile: async () => { throw new Error(failure); },
    stat: async () => { throw new Error('stat should not be called'); },
    readFile: async () => { read = true; return { data: '' }; },
    deleteFile: async () => { cleaned++; },
  };
  const send = rangedDownloads(8, native);
  await assert.rejects(send('https://file.example/a', 'GET', { Range: 'bytes=0-3' }), error =>
    (error as { status?: number }).status === 403 && /过期/.test((error as Error).message));
  failure = 'connection interrupted';
  await assert.rejects(send('https://file.example/a', 'GET', { Range: 'bytes=0-3' }), /interrupted/);
  assert.equal(read, false); assert.equal(cleaned, 2);
});

test('desktop range streams stop oversized responses and strip account headers on redirected hosts', async () => {
  let status = 200; let dataListeners = 0; let redirected = false;
  const fake = { get(url: string, options: { headers: Record<string, string> }, callback: (response: unknown) => void) {
    const request = new EventEmitter() as EventEmitter & { setTimeout: () => void; destroy: () => void };
    request.setTimeout = () => {}; request.destroy = () => {};
    queueMicrotask(() => {
      const response = new EventEmitter() as EventEmitter & { headers: Record<string, string>; statusCode: number; destroy: () => void };
      response.headers = { 'content-range': 'bytes 0-3/8' }; response.statusCode = status; response.destroy = () => {};
      if (redirected && url.includes('first.example')) { response.statusCode = 302; response.headers = { location: 'https://second.example/data' }; }
      if (url.includes('second.example')) assert.equal(options.headers.Cookie, undefined);
      callback(response);
      dataListeners += response.listenerCount('data');
      if (response.listenerCount('data')) { response.emit('data', new Uint8Array(4)); response.emit('end'); }
    });
    return request;
  } };
  const send = desktopRanges(fake as unknown as typeof import('node:https'), 8);
  await assert.rejects(send('https://first.example/data', 'GET', { Range: 'bytes=0-3' }), /正确的下载分片/);
  assert.equal(dataListeners, 0);
  status = 206; redirected = true;
  const result = await send('https://first.example/data', 'GET', { Range: 'bytes=0-3', Cookie: 'test' });
  assert.equal(result.body.length, 4);
});
