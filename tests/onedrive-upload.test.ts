import { test } from 'node:test';
import assert from 'node:assert/strict';
import { uploadOneDriveSession, OneDriveUploadExpiredError, ONEDRIVE_CHUNK } from '../src/onedrive-upload';
import type { FileSource } from '../src/file-io';

const response = (status: number, value: unknown) => ({ status, headers: {}, body: new TextEncoder().encode(JSON.stringify(value)) });
const source = (size: number): FileSource => ({ size, oid: 'a'.repeat(64), sha1: 'b'.repeat(40), async read(start, end) { return new Uint8Array(end - start); }, async close() {} });
const url = 'https://sn3302.up.1drv.com/up/session-secret';

test('OneDrive detects expiration while sending a fragment', async () => {
  await assert.rejects(uploadOneDriveSession(async (_url, method) => method === 'GET'
    ? response(200, { nextExpectedRanges: ['0-'] }) : response(404, {}), url, source(1), async () => {}),
  OneDriveUploadExpiredError);
});

test('a 140 MB OneDrive Personal upload covers the full file in bounded fragments', async () => {
  const size = 140_000_000;
  let position = 0;
  let fragments = 0;
  const uploaded = await uploadOneDriveSession(async (_url, method, headers, data) => {
    if (method === 'GET') return response(200, { nextExpectedRanges: ['0-'] });
    const length = (data as Uint8Array).byteLength;
    const end = Math.min(position + ONEDRIVE_CHUNK, size);
    assert.equal(length, end - position);
    assert.equal(headers?.['Content-Range'], `bytes ${position}-${end - 1}/${size}`);
    position = end;
    fragments++;
    return end === size ? response(201, { id: 'large-file', size }) : response(202, { nextExpectedRanges: [`${end}-${size - 1}`] });
  }, 'https://my.microsoftpersonalcontent.com/upload', source(size), async () => {});
  assert.equal(uploaded.id, 'large-file');
  assert.equal(position, size);
  assert.equal(fragments, 43);
});

test('OneDrive upload session resumes and sends aligned fragments without bearer credentials', async () => {
  const size = ONEDRIVE_CHUNK * 2 + 123; const ranges: string[] = []; const progress: number[] = [];
  const result = await uploadOneDriveSession(async (_url, method, headers, bytes) => {
    assert.equal(headers?.Authorization, undefined);
    if (method === 'GET') return response(200, { nextExpectedRanges: [`${ONEDRIVE_CHUNK}-`] });
    ranges.push(headers!['Content-Range']);
    assert.equal((bytes as Uint8Array).length, ranges.length === 1 ? ONEDRIVE_CHUNK : 123);
    return ranges.length === 1 ? response(202, { nextExpectedRanges: [`${ONEDRIVE_CHUNK * 2}-`] }) : response(201, { id: 'file-id', size });
  }, url, source(size), async () => {}, async completed => { progress.push(completed); });
  assert.deepEqual(ranges, [`bytes ${ONEDRIVE_CHUNK}-${ONEDRIVE_CHUNK * 2 - 1}/${size}`, `bytes ${ONEDRIVE_CHUNK * 2}-${size - 1}/${size}`]);
  assert.deepEqual(progress, [ONEDRIVE_CHUNK, ONEDRIVE_CHUNK * 2, size]); assert.equal(result.id, 'file-id');
});

test('OneDrive resumes an old upload using a smaller configured fragment limit', async () => {
  const alignment = 320 * 1024;
  const size = ONEDRIVE_CHUNK + 4 * alignment;
  const lengths: number[] = [];
  let uploaded = ONEDRIVE_CHUNK;
  await uploadOneDriveSession(async (_url, method, _headers, body) => {
    if (method === 'GET') return response(200, { nextExpectedRanges: [`${uploaded}-`] });
    lengths.push((body as Uint8Array).length);
    uploaded += lengths.at(-1)!;
    return uploaded === size ? response(201, { id: 'file', size }) : response(202, { nextExpectedRanges: [`${uploaded}-`] });
  }, url, source(size), async () => {}, undefined, 2 * alignment + 1);
  assert.deepEqual(lengths, [2 * alignment, 2 * alignment]);
});

test('OneDrive upload rejects unsafe sessions, invalid offsets, and changed connections', async () => {
  let calls = 0;
  const send = async () => { calls++; return response(200, { nextExpectedRanges: ['1-'] }); };
  await assert.rejects(uploadOneDriveSession(send, 'https://example.com/upload', source(ONEDRIVE_CHUNK), async () => {}), /上传地址/);
  assert.equal(calls, 0);
  await assert.rejects(uploadOneDriveSession(send, url, source(ONEDRIVE_CHUNK * 2), async () => {}), /进度/);
  let checks = 0;
  await assert.rejects(uploadOneDriveSession(async () => response(200, { nextExpectedRanges: ['0-'] }), url, source(10), async () => {
    if (++checks > 1) throw new Error('连接已变化');
  }), /连接已变化/);
});

test('an interrupted OneDrive upload resumes from the server position without resending earlier data', async () => {
  const size = ONEDRIVE_CHUNK + 15; let stored = 0; let interrupted = false; const ranges: string[] = [];
  const send = async (_url: string, method?: string, headers?: Record<string, string>) => {
    if (method === 'GET') return response(200, { nextExpectedRanges: [`${stored}-`] });
    ranges.push(headers!['Content-Range']);
    if (!stored) { stored = ONEDRIVE_CHUNK; interrupted = true; throw new Error('network interrupted'); }
    return response(201, { id: 'file', size });
  };
  await assert.rejects(uploadOneDriveSession(send, url, source(size), async () => {}), /上传请求失败/);
  assert.equal(interrupted, true);
  await uploadOneDriveSession(send, url, source(size), async () => {});
  assert.deepEqual(ranges, [`bytes 0-${ONEDRIVE_CHUNK - 1}/${size}`, `bytes ${ONEDRIVE_CHUNK}-${size - 1}/${size}`]);
});

test('OneDrive request errors never expose the preauthorized upload URL', async () => {
  await assert.rejects(uploadOneDriveSession(async input => { throw new Error(`failed ${input}`); }, url, source(1), async () => {}), error => {
    assert.doesNotMatch(String(error), /session-secret|1drv\.com/); return true;
  });
});

test('a simulated 1 GiB OneDrive upload resumes after interruption with bounded chunks', async () => {
  const size = 1024 * 1024 * 1024; const buffer = new Uint8Array(ONEDRIVE_CHUNK);
  let stored = 0; let reads = 0; let puts = 0; let interrupted = false; let maxRead = 0;
  const large: FileSource = { size, oid: 'a'.repeat(64), sha1: 'b'.repeat(40), async read(start, end) {
    reads++; maxRead = Math.max(maxRead, end - start); assert.equal(start, stored); return buffer.subarray(0, end - start);
  }, async close() {} };
  const send = async (_url: string, method?: string, headers?: Record<string, string>, bytes?: Uint8Array | string) => {
    if (method === 'GET') return response(200, { nextExpectedRanges: [`${stored}-`] });
    const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(headers!['Content-Range'])!;
    assert.equal(Number(match[1]), stored); assert.equal(Number(match[3]), size);
    assert.equal((bytes as Uint8Array).length, Number(match[2]) - stored + 1);
    stored = Number(match[2]) + 1; puts++;
    if (!interrupted && puts === 100) { interrupted = true; throw new Error('lost response'); }
    return stored === size ? response(201, { id: 'complete', size }) : response(202, { nextExpectedRanges: [`${stored}-`] });
  };
  await assert.rejects(uploadOneDriveSession(send, url, large, async () => {}), /上传请求失败/);
  assert.equal(stored, 100 * ONEDRIVE_CHUNK);
  assert.equal((await uploadOneDriveSession(send, url, large, async () => {})).id, 'complete');
  assert.equal(stored, size); assert.equal(puts, Math.ceil(size / ONEDRIVE_CHUNK));
  assert.equal(reads, puts); assert.equal(maxRead, ONEDRIVE_CHUNK);
});

test('OneDrive resolves an already-received fragment using server status', async () => {
  const size = ONEDRIVE_CHUNK + 3; let checks = 0; let puts = 0;
  const send = async (_url: string, method?: string, headers?: Record<string, string>) => {
    if (method === 'GET') return response(200, { nextExpectedRanges: [`${checks++ ? ONEDRIVE_CHUNK : 0}-`] });
    puts++;
    if (puts === 1) return response(416, {});
    assert.equal(headers?.['Content-Range'], `bytes ${ONEDRIVE_CHUNK}-${size - 1}/${size}`);
    return response(201, { id: 'done', size });
  };
  assert.equal((await uploadOneDriveSession(send, url, source(size), async () => {})).id, 'done');
  assert.equal(checks, 2); assert.equal(puts, 2);
});

test('OneDrive stops if the server repeatedly rejects the same fragment', async () => {
  let puts = 0;
  await assert.rejects(uploadOneDriveSession(async (_url, method) => method === 'GET'
    ? response(200, { nextExpectedRanges: ['0-'] }) : (puts++, response(416, {})), url, source(20), async () => {}), /进度/);
  assert.equal(puts, 4);
});

test('OneDrive uploads multiple missing ranges without reuploading stored bytes', async () => {
  const alignment = 320 * 1024; const size = 4 * alignment; const ranges: string[] = [];
  const result = await uploadOneDriveSession(async (_url, method, headers) => {
    if (method === 'GET') return response(200, { nextExpectedRanges: [`0-${alignment - 1}`, `${2 * alignment}-`] });
    ranges.push(headers!['Content-Range']);
    return ranges.length === 1 ? response(202, { nextExpectedRanges: [`${2 * alignment}-`] }) : response(201, { id: 'done', size });
  }, url, source(size), async () => {});
  assert.deepEqual(ranges, [`bytes 0-${alignment - 1}/${size}`, `bytes ${2 * alignment}-${size - 1}/${size}`]);
  assert.equal(result.id, 'done');
});

test('OneDrive can finish an upload with a bounded missing range', async () => {
  const alignment = 320 * 1024; const size = 4 * alignment; const ranges: string[] = [];
  const result = await uploadOneDriveSession(async (_url, method, headers) => {
    if (method === 'GET') return response(200, { nextExpectedRanges: [`0-${alignment - 1}`] });
    ranges.push(headers!['Content-Range']); return response(201, { id: 'done', size });
  }, url, source(size), async () => {});
  assert.deepEqual(ranges, [`bytes 0-${alignment - 1}/${size}`]);
  assert.equal(result.id, 'done');
});

test('OneDrive resumes after 416 when status advances past an already stored gap', async () => {
  const a = 320 * 1024; const size = 4 * a; let gets = 0; const ranges: string[] = [];
  const result = await uploadOneDriveSession(async (_url, method, headers) => {
    if (method === 'GET') return response(200, { nextExpectedRanges: gets++ === 0 ? [`0-${a - 1}`, `${3 * a}-`] : [`${3 * a}-`] });
    ranges.push(headers!['Content-Range']);
    return ranges.length === 1 ? response(416, {}) : response(201, { id: 'done', size });
  }, url, source(size), async () => {});
  assert.equal(result.id, 'done');
  assert.deepEqual(ranges, [`bytes 0-${a - 1}/${size}`, `bytes ${3 * a}-${size - 1}/${size}`]);
});

test('OneDrive rejects malformed missing ranges before uploading bytes', async () => {
  const a = 320 * 1024; const size = 4 * a;
  for (const range of [[`0-${size}`], [`${a}-${a - 1}`], ['0-5'], ['bad-range'], [`0-${a - 1}`, `1-${a - 1}`]]) {
    let puts = 0;
    await assert.rejects(uploadOneDriveSession(async (_url, method) => {
      if (method === 'PUT') puts++;
      return response(200, { nextExpectedRanges: range });
    }, url, source(size), async () => {}), /进度/);
    assert.equal(puts, 0);
  }
});

test('OneDrive refuses a server response that repeats an accepted range', async () => {
  const a = 320 * 1024; const size = 4 * a; let puts = 0;
  await assert.rejects(uploadOneDriveSession(async (_url, method) => {
    if (method === 'GET') return response(200, { nextExpectedRanges: ['0-'] });
    puts++; return response(202, { nextExpectedRanges: ['0-'] });
  }, url, source(size), async () => {}, undefined, a), /进度/);
  assert.equal(puts, 1);
});

test('OneDrive rejects completion while known missing ranges remain', async () => {
  const a = 320 * 1024; const size = 4 * a;
  for (const ranges of [['0-'], [`0-${a - 1}`, `${3 * a}-`]]) {
    await assert.rejects(uploadOneDriveSession(async (_url, method) => method === 'GET'
      ? response(200, { nextExpectedRanges: ranges }) : response(201, { id: 'premature', size }),
    url, source(size), async () => {}, undefined, a), /上传结果不完整/);
  }
});
