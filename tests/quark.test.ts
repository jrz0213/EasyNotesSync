import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Quark, type QuarkAuth } from '../src/quark';
import type { QuarkUploadSession } from '../src/quark';
import { hash } from '../src/storage';
import { QUARK_CLIENT_ID, QUARK_SIGN_KEY } from '../src/quark-client';
import type { Request } from '../src/network';

const reply = (data: unknown, status = 0, errno?: number) => ({ status: 200, headers: {}, body: new TextEncoder().encode(JSON.stringify({ status, errno, data })) });
test('Quark server errors do not expose authorization codes or stored credentials', async () => {
  const response = (message: string) => ({ status: 400, headers: {}, body: new TextEncoder().encode(JSON.stringify({ status: 1, errno: 42, agent_msg: message })) });
  const code = 'arbitrary-authorization-value';
  const login = new Quark(async () => response(`rejected ${code}`), () => null, async () => {});
  await assert.rejects(login.loginWithCode(code), error => error instanceof Error && !error.message.includes(code) && error.message.includes('42'));
  const auth = { accessToken: 'arbitrary-access-value', refreshToken: 'arbitrary-refresh-value', userId: 'u', deviceId: 'd' };
  const client = new Quark(async () => response(`rejected ${auth.accessToken} ${auth.refreshToken}`), () => auth, async () => {});
  await assert.rejects(client.list('0'), error => error instanceof Error && !error.message.includes(auth.accessToken) && !error.message.includes(auth.refreshToken));
});
test('official folder metadata normalizes names and numeric file types across pages', async () => {
  let page = 0;
  const client = new Quark(async (_url, _method, _headers, body) => {
    assert.equal(JSON.parse(body as string).parent_fid, '0');
    page++;
    return reply(page === 1 ? {
      file_list: [{ fid: 'folder-a', filename: '笔记', file_type: '0', size: 0 }, { fid: 'file', filename: 'photo.png', file_type: '1', size: '42' }],
      last_page: false, next_query_cursor: { version: 'v1', token: 'next' },
    } : { file_list: [{ fid: 'folder-b', filename: '附件', file_type: 0 }, { fid: 'folder-a', filename: '笔记', file_type: 0 }], last_page: true });
  }, () => ({ accessToken: 'a', refreshToken: 'r', userId: 'u', deviceId: 'd' }), async () => {});
  assert.deepEqual(await client.list('0'), [
    { fid: 'folder-a', file_name: '笔记', dir: true, size: 0 },
    { fid: 'file', file_name: 'photo.png', dir: false, size: 42 },
    { fid: 'folder-b', file_name: '附件', dir: true, size: 0 },
  ]);
});

test('incomplete directory metadata fails visibly instead of appearing empty', async () => {
  for (const file of [
    { fid: 'folder', filename: '笔记' }, { filename: '笔记', file_type: 0 },
    { fid: 'folder', file_type: 0 }, { fid: 'file', filename: 'note.md', file_type: 1, size: -1 },
  ]) {
    const client = new Quark(async () => reply({ file_list: [file], last_page: true }),
      () => ({ accessToken: 'a', refreshToken: 'r', userId: 'u', deviceId: 'd' }), async () => {});
    await assert.rejects(client.list('0'), /文件信息|文件类型|文件大小/);
  }
});
test('AAC login exchanges the supplied code and rejects incomplete credentials', async () => {
  let saved: QuarkAuth | null = null;
  let calls = 0;
  const client = new Quark(async input => {
    calls++;
    const url = new URL(input);
    assert.equal(url.pathname, '/agent/v1/oauth/agent_auth_code');
    assert.equal(url.searchParams.get('agent_auth_code'), 'AAC-test');
    assert.equal(url.searchParams.get('agent_id'), 'obsidian');
    assert.ok(url.searchParams.get('client_device_id'));
    return reply({ access_token: 'a', refresh_token: 'r', device_id: 'd', user_id: 'u' });
  }, () => saved, async value => { saved = value; });
  await assert.rejects(client.loginWithCode('  '), /授权码/);
  assert.equal(calls, 0);
  await client.loginWithCode(' AAC-test ');
  assert.equal((saved as QuarkAuth | null)?.deviceId, 'd');
  const incomplete = new Quark(async () => reply({ access_token: 'a', refresh_token: 'r', user_id: 'u' }), () => null, async () => { throw new Error('must not save'); });
  await assert.rejects(incomplete.loginWithCode('AAC-test'), /授权结果不完整/);
});
test('Quark rejects malformed authorization results without saving credentials', async () => {
  for (const data of [null, { access_token: 42, refresh_token: 'r', device_id: 'd', user_id: 'u' },
    { access_token: 'a', refresh_token: {}, device_id: 'd', user_id: 'u' },
    { access_token: 'a', refresh_token: 'r', device_id: 'd', user_id: 42 }]) {
    let saved = false;
    const client = new Quark(async () => reply(data), () => null, async () => { saved = true; });
    await assert.rejects(client.loginWithCode('AAC-test'), /授权结果不完整/);
    assert.equal(saved, false);
  }
  for (const address of ['https://user:password@pan.quark.cn/auth', 'https://pan.quark.cn:444/auth', 'not-a-url']) {
    const client = new Quark(async () => reply({ authorize_page_url: address, page_code: 'page', device_id: 'device' }), () => null, async () => {});
    await assert.rejects(client.beginLogin(), /授权地址校验失败/);
  }
});
test('Quark official authorization uses an honest Obsidian identity and persists tokens through the secret callback', async () => {
  let auth: QuarkAuth | null = null;
  const request: Request = async (input, method = 'GET', headers = {}, body) => {
    const url = new URL(input);
    assert.equal(url.hostname, 'open-api-drive.quark.cn');
    assert.equal(headers['x-pan-client-id'], QUARK_CLIENT_ID);
    assert.equal(headers['x-pan-token'], await hash(new TextEncoder().encode(`${method}&${url.pathname}&${headers['x-pan-tm']}&${QUARK_SIGN_KEY}`)));
    if (url.pathname.endsWith('get_authorize_page_url')) {
      assert.equal(JSON.parse(body as string).agent_id, 'obsidian');
      return reply({ authorize_page_url: 'https://pan.quark.cn/auth', page_code: 'page', device_id: 'device' });
    }
    if (url.pathname.endsWith('get_aac_by_pagecode')) return reply({ agent_auth_code: 'code', status: 'confirmed' });
    if (url.pathname.endsWith('agent_auth_code')) return reply({ access_token: 'access', refresh_token: 'refresh', user_id: 'user', device_id: 'device' });
    throw new Error('Unexpected endpoint');
  };
  const client = new Quark(request, () => auth, async value => { auth = value; });
  assert.equal(await client.finishLogin(await client.beginLogin()), true);
  assert.equal((auth as QuarkAuth | null)?.userId, 'user');
});
test('Quark list reads every cursor page, retries expired authorization once and keeps tokens off download URLs', async () => {
  let auth: QuarkAuth = { accessToken: 'expired', refreshToken: 'refresh', userId: 'u', deviceId: 'd' };
  let refreshes = 0;
  const request: Request = async (input, _method, headers, body) => {
    const url = new URL(input);
    if (url.hostname === 'download.example') { assert.equal(headers, undefined); assert.equal(url.searchParams.has('access_token'), false); return { status: 200, headers: {}, body: new Uint8Array([1]) }; }
    if (url.pathname.endsWith('/rotate')) { refreshes++; return reply({ access_token: 'new', refresh_token: 'next' }); }
    if (url.searchParams.get('access_token') === 'expired') return reply({}, 1, 11001);
    if (url.pathname.endsWith('/list')) {
      const next = Boolean(JSON.parse(body as string).query_cursor);
      return reply({ file_list: [{ fid: next ? 'second' : 'first', file_name: next ? 'B' : 'A', dir: true, size: 0 }], next_query_cursor: { version: 'v1', token: 'page-2' }, last_page: next });
    }
    if (url.pathname.endsWith('get_download_url')) return reply({ download_url: 'https://download.example/file', size: 1 });
    throw new Error('Unexpected endpoint');
  };
  const client = new Quark(request, () => auth, async value => { auth = value; });
  assert.equal((await client.list('folder')).length, 2); assert.equal(refreshes, 1);
  assert.equal((await client.download('file')).length, 1);
});
test('Quark rejects unexpected authorization domains and incomplete pagination', async () => {
  const auth: QuarkAuth = { accessToken: 'a', refreshToken: 'r', userId: 'u', deviceId: 'd' };
  const bad = new Quark(async () => reply({ authorize_page_url: 'https://evil.example/auth', page_code: 'p', device_id: 'd' }), () => null, async () => {});
  await assert.rejects(bad.beginLogin(), /地址校验/);
  const list = new Quark(async () => reply({ file_list: [], last_page: false }), () => auth, async () => {});
  await assert.rejects(list.list('folder'), /分页/);
});

test('Quark stops on a repeated page token even when response metadata changes', async () => {
  const auth = { accessToken: 'a', refreshToken: 'r', userId: 'u', deviceId: 'd' };
  let pages = 0;
  const client = new Quark(async () => {
    pages++;
    assert.ok(pages <= 2, 'requested the same page again');
    return reply({ file_list: [], last_page: false,
      next_query_cursor: { token: 'same', version: 'v1', request: pages } });
  }, () => auth, async () => {});
  await assert.rejects(client.list('folder'), /分页/);
  assert.equal(pages, 2);
});

test('Quark refreshes once when an unauthorized response has an empty body', async () => {
  let auth: QuarkAuth = { accessToken: 'expired', refreshToken: 'refresh', userId: 'u', deviceId: 'd' };
  let refreshes = 0;
  const client = new Quark(async input => {
    const url = new URL(input);
    if (url.pathname.endsWith('/rotate')) { refreshes++; return reply({ access_token: 'new', refresh_token: 'next' }); }
    if (url.searchParams.get('access_token') === 'expired') return { status: 401, headers: {}, body: new Uint8Array() };
    return reply({ file_list: [], last_page: true });
  }, () => auth, async value => { auth = value; });
  assert.deepEqual(await client.list('folder'), []);
  assert.equal(refreshes, 1);
});

test('Quark does not retry an old account operation after switching accounts', async () => {
  for (const status of [200, 401]) {
    let auth: QuarkAuth = { accessToken: 'old', refreshToken: 'r1', userId: 'one', deviceId: 'd1' };
    let release!: () => void; let entered!: () => void; let calls = 0;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const client = new Quark(async () => {
      calls++; entered(); await gate;
      return status === 401 ? { status, headers: {}, body: new Uint8Array() } : reply({ fid: 'old-folder' });
    }, () => auth, async value => { auth = value; });
    const operation = client.createFolder('root', 'notes'); await started;
    auth = { accessToken: 'new', refreshToken: 'r2', userId: 'two', deviceId: 'd2' }; release();
    await assert.rejects(operation, /连接已变化/);
    assert.equal(calls, 1);
  }
});

test('Quark multipart upload stops when the account changes while reading a chunk', async () => {
  let auth: QuarkAuth = { accessToken: 'old', refreshToken: 'r1', userId: 'one', deviceId: 'd1' };
  let sentParts = 0;
  const client = new Quark(async input => {
    const url = new URL(input);
    if (url.pathname.endsWith('upload_pre')) return reply({ task_id: 'task', part_size: 4, finish: false });
    if (url.pathname.endsWith('get_upload_urls')) return reply({ upload_urls: [{ part_number: 1, upload_url: 'https://upload.example/1', signature_info: { signature: 's' } }] });
    if (url.hostname === 'upload.example') { sentParts++; return { status: 200, headers: { etag: 'e' }, body: new Uint8Array() }; }
    throw new Error('Unexpected endpoint');
  }, () => auth, async value => { auth = value; });
  const source = { size: 4, sha1: 'a'.repeat(40), read: async () => {
    auth = { accessToken: 'new', refreshToken: 'r2', userId: 'two', deviceId: 'd2' };
    return new Uint8Array(4);
  } };
  await assert.rejects(client.upload('root', 'file', source, async () => {}, () => {}), /连接已变化/);
  assert.equal(sentParts, 0);
});

test('Quark sends signed parts through the dedicated upload transport', async () => {
  let uploaded = 0;
  const api: Request = async input => {
    const path = new URL(input).pathname;
    if (path.endsWith('upload_pre')) return reply({ task_id: 'task', part_size: 3, finish: false });
    if (path.endsWith('get_upload_urls')) return reply({ common_headers: { 'X-Oss-Date': 'date' },
      upload_urls: [{ part_number: 1, upload_url: 'https://upload.example/part', signature_info: { signature: 'signed' } }] });
    if (path.endsWith('upload_finish')) return reply({ finish: true, fid: 'result' });
    throw new Error('upload should not use the API transport');
  };
  const upload: Request = async (_url, method, headers, body) => {
    uploaded++; assert.equal(method, 'PUT'); assert.equal(headers?.Authorization, 'signed');
    assert.deepEqual(body, new Uint8Array([1, 2, 3]));
    return { status: 200, headers: { etag: 'tag' }, body: new Uint8Array() };
  };
  const client = new Quark(api, () => ({ accessToken: 'a', refreshToken: 'r', userId: 'u', deviceId: 'd' }), async () => {}, undefined, upload);
  const fid = await client.upload('folder', 'file', { size: 3, sha1: 'a'.repeat(40), read: async () => new Uint8Array([1, 2, 3]) }, async () => {}, () => {});
  assert.equal(fid, 'result'); assert.equal(uploaded, 1);
});

test('a late unauthorized response reuses a refreshed Quark token', async () => {
  let auth: QuarkAuth = { accessToken: 'old', refreshToken: 'refresh', userId: 'user', deviceId: 'device' };
  let oldCalls = 0; let refreshes = 0; let release!: () => void; let entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const client = new Quark(async input => {
    const url = new URL(input);
    if (url.pathname.endsWith('/rotate')) { refreshes++; return reply({ access_token: 'new', refresh_token: 'next' }); }
    if (url.searchParams.get('access_token') === 'old') {
      if (++oldCalls === 1) { entered(); await gate; }
      return { status: 401, headers: {}, body: new Uint8Array() };
    }
    return reply({ file_list: [], last_page: true });
  }, () => auth, async value => { auth = value; });
  const delayed = client.list('folder'); await started;
  assert.deepEqual(await client.list('folder'), []);
  release(); assert.deepEqual(await delayed, []);
  assert.equal(refreshes, 1);
});

test('official multipart interface handles a virtual 1 GiB source with bounded reads and resumes missing parts', async () => {
  const parts = new Map<number, string>(); let fail = true; let reads = 0; let largest = 0; let completed = 0;
  const chunk = new Uint8Array(4 * 1048576);
  const request: Request = async (input, method, headers, body) => {
    const url = new URL(input);
    if (url.hostname === 'upload.example') {
      assert.equal(method, 'PUT'); assert.equal(headers?.Authorization, 'part-signature');
      assert.equal(url.searchParams.has('access_token'), false);
      const number = Number(url.pathname.slice(1));
      if (number === 128 && fail) { fail = false; throw new Error('network'); }
      parts.set(number, `etag-${number}`); return { status: 200, headers: { ETag: `etag-${number}` }, body: new Uint8Array() };
    }
    if (url.pathname.endsWith('upload_pre')) return reply({ task_id: 'upload-task', part_size: chunk.length, finish: false });
    if (url.pathname.endsWith('get_upload_urls')) {
      const number = JSON.parse(body as string).part_info_list[0].part_number;
      return reply({ upload_urls: [{ part_number: number, upload_url: `https://upload.example/${number}`, signature_info: { signature: 'part-signature' } }] });
    }
    if (url.pathname.endsWith('list_uploaded_parts')) return reply({ uploaded_parts: [...parts].map(([part_number, etag]) => ({ part_number, etag })) });
    if (url.pathname.endsWith('upload_finish')) { assert.equal(JSON.parse(body as string).part_info_list.length, 256); return reply({ finish: true, fid: 'uploaded' }); }
    throw new Error('Unexpected endpoint');
  };
  const client = new Quark(request, () => ({ accessToken: 'access', refreshToken: 'refresh', deviceId: 'device', userId: 'user' }), async () => {});
  const source = { size: 1024 * 1048576, sha1: 'a'.repeat(40), read: async (start: number, end: number) => {
    reads++; largest = Math.max(largest, end - start); return chunk.subarray(0, end - start);
  } };
  let checkpoint: QuarkUploadSession | undefined;
  const save = async (value: QuarkUploadSession) => { checkpoint = structuredClone(value); };
  await assert.rejects(client.upload('folder', 'one-gib.bin', source, save, bytes => { completed = bytes; }), /network/);
  assert.equal(parts.size, 127);
  assert.equal(await client.upload('folder', 'one-gib.bin', source, save, bytes => { completed = bytes; }, checkpoint), 'uploaded');
  assert.equal(completed, source.size); assert.equal(largest, 4 * 1048576); assert.equal(reads, 257);
});

test('disconnect during refresh prevents old authorization from being written back', async () => {
  let auth: QuarkAuth | null = { accessToken: 'a', refreshToken: 'r', userId: 'u', deviceId: 'd' };
  let release!: () => void; let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; }); const gate = new Promise<void>(resolve => { release = resolve; });
  let saves = 0;
  const client = new Quark(async url => {
    if (url.includes('/rotate')) { entered(); await gate; return reply({ access_token: 'new', refresh_token: 'new-refresh' }); }
    return reply({}, 1, 11001);
  }, () => auth, async value => { saves++; auth = value; });
  const pending = client.userInfo(); await started; auth = null; release();
  await assert.rejects(pending, /连接已变化/); assert.equal(saves, 0);
});

test('ranged downloads validate boundaries and reject full responses and expired links', async () => {
  let status = 206;
  const client = new Quark(async (_url, method, headers) => {
    assert.equal(method, 'GET'); assert.equal(headers?.Range, 'bytes=2-4');
    return { status, headers: { 'Content-Range': 'bytes 2-4/9' }, body: new Uint8Array([2, 3, 4]) };
  }, () => null, async () => {});
  const link = { url: 'https://download.example/object', headers: undefined, size: 9 };
  assert.deepEqual(await client.downloadPart(link, 2, 5, 9), new Uint8Array([2, 3, 4]));
  status = 200; await assert.rejects(client.downloadPart(link, 2, 5, 9), /正确的下载分片/);
  status = 403; await assert.rejects(client.downloadPart(link, 2, 5, 9), /过期/);
  await assert.rejects(client.downloadPart(link, -1, 5, 9), /范围/);
});
