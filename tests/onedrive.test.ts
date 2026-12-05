import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OneDrive, type OneDriveAuth } from '../src/onedrive';
import type { Request } from '../src/network';
const clientId = '12345678-1234-1234-1234-123456789abc';
const reply = (data: unknown, status = 200) => ({ status, headers: {}, body: new TextEncoder().encode(JSON.stringify(data)) });
const device = { device_code: 'private-device', user_code: 'ABCD-EFGH', verification_uri: 'https://login.microsoft.com/device', expires_in: 900, interval: 5 };
test('OneDrive device authorization uses form data, official endpoints and polling backoff', async () => {
  let auth: OneDriveAuth | null = null; let time = 1000; let attempts = 0; const waits: number[] = [];
  const send: Request = async (input, method, headers, body) => {
    const url = new URL(input); assert.equal(method === 'POST' || method === 'GET', true);
    if (url.hostname === 'graph.microsoft.com') {
      assert.equal(headers?.Authorization, 'Bearer access'); return reply({ id: 'drive', owner: { user: { displayName: 'Test account' } } });
    }
    assert.equal(url.hostname, 'login.microsoftonline.com');
    assert.equal(headers?.['Content-Type'], 'application/x-www-form-urlencoded');
    const form = new URLSearchParams(body as string); assert.equal(form.get('client_id'), clientId);
    assert.equal(form.has('client_secret'), false);
    if (url.pathname.endsWith('devicecode')) { assert.match(form.get('scope')!, /offline_access/); return reply(device); }
    assert.equal(form.get('device_code'), 'private-device');
    assert.equal(form.get('grant_type'), 'urn:ietf:params:oauth:grant-type:device_code');
    attempts++;
    if (attempts === 1) return reply({ error: 'authorization_pending' }, 400);
    if (attempts === 2) return reply({ error: 'slow_down' }, 400);
    return reply({ access_token: 'access', refresh_token: 'refresh', expires_in: 3600 });
  };
  const client = new OneDrive(send, () => auth, async value => { auth = value; }, async ms => { waits.push(ms); time += ms; }, () => time);
  await client.finish(await client.begin(clientId), new AbortController().signal);
  assert.deepEqual(waits, [5000, 5000, 10000]);
  assert.equal((auth as OneDriveAuth | null)?.driveId, 'drive');
  assert.equal((auth as OneDriveAuth | null)?.accountName, 'Test account');
});
test('OneDrive rejects invalid app IDs, untrusted login URLs and declined consent', async () => {
  let calls = 0;
  const client = new OneDrive(async () => { calls++; return reply({ ...device, verification_uri: 'https://example.com/login' }); }, () => null, async () => {});
  await assert.rejects(client.begin('not-an-id'), /Client ID/); assert.equal(calls, 0);
  await assert.rejects(client.begin(clientId), /地址校验/);
  const declined = new OneDrive(async input => new URL(input).pathname.endsWith('devicecode') ? reply(device) : reply({ error: 'authorization_declined' }, 400),
    () => null, async () => { throw new Error('must not save'); }, async () => {});
  await assert.rejects(declined.finish(await declined.begin(clientId), new AbortController().signal), /已取消/);
});
test('OneDrive keeps polling after a temporary DNS failure', async () => {
  let now = 0; let polls = 0; let saved = false;
  const client = new OneDrive(async input => {
    const url = new URL(input);
    if (url.pathname.endsWith('devicecode')) return reply(device);
    if (url.hostname === 'graph.microsoft.com') return reply({ id: 'drive' });
    if (++polls === 1) throw new Error('Request Failed. UnknownHostException Unable to resolve host');
    return reply({ access_token: 'access', refresh_token: 'refresh', expires_in: 3600 });
  }, () => null, async () => { saved = true; }, async ms => { now += ms; }, () => now);
  await client.finish(await client.begin(clientId), new AbortController().signal);
  assert.equal(polls, 2); assert.equal(saved, true);
});
test('OneDrive cancellation prevents a late token response from storing credentials', async () => {
  const controller = new AbortController(); let saved = false;
  const client = new OneDrive(async input => {
    if (new URL(input).pathname.endsWith('devicecode')) return reply(device);
    controller.abort(); return reply({ access_token: 'late', refresh_token: 'late', expires_in: 3600 });
  }, () => null, async () => { saved = true; }, async () => {});
  await assert.rejects(client.finish(await client.begin(clientId), controller.signal)); assert.equal(saved, false);
});
test('OneDrive device authorization does not poll after an unusually short expiry', async () => {
  let now = 1000; let polls = 0;
  const client = new OneDrive(async input => {
    if (new URL(input).pathname.endsWith('devicecode')) return reply({ ...device, interval: 999999999, expires_in: 5 });
    polls++; return reply({});
  }, () => null, async () => {}, async ms => { assert.equal(ms, 5000); now += ms; }, () => now);
  await assert.rejects(client.finish(await client.begin(clientId), new AbortController().signal), /已过期/);
  assert.equal(polls, 0);
});
test('OneDrive rejects malformed login and refresh tokens without saving them', async () => {
  for (const badToken of [
    { access_token: 7, refresh_token: 'refresh', expires_in: 3600 },
    { access_token: 'access', refresh_token: {}, expires_in: 3600 },
    { access_token: 'access', refresh_token: 'refresh', expires_in: 1e20 },
  ]) {
    let saved = false; let driveCalls = 0;
    const client = new OneDrive(async input => {
      if (new URL(input).hostname === 'graph.microsoft.com') { driveCalls++; return reply({ id: 'drive' }); }
      return new URL(input).pathname.endsWith('devicecode') ? reply(device) : reply(badToken);
    }, () => null, async () => { saved = true; }, async () => {});
    await assert.rejects(client.finish(await client.begin(clientId), new AbortController().signal), /授权结果不完整/);
    assert.equal(saved, false); assert.equal(driveCalls, 0);
  }
  const old: OneDriveAuth = { clientId, accessToken: 'old', refreshToken: 'refresh', expiresAt: 0, driveId: 'drive', accountName: 'Test' };
  let saved = false;
  const client = new OneDrive(async () => reply({ access_token: 'new', refresh_token: 123, expires_in: 3600 }), () => old, async () => { saved = true; });
  await assert.rejects(client.checkConnection(), /刷新失败/);
  assert.equal(saved, false); assert.equal(old.accessToken, 'old');
});
test('OneDrive passes cancellation through to credential storage', async () => {
  const controller = new AbortController(); let saved = false;
  const client = new OneDrive(async input => {
    if (new URL(input).hostname === 'graph.microsoft.com') return reply({ id: 'drive' });
    if (new URL(input).pathname.endsWith('devicecode')) return reply(device);
    return reply({ access_token: 'access', refresh_token: 'refresh', expires_in: 3600 });
  }, () => null, async (_auth, signal) => {
    controller.abort(); signal?.throwIfAborted(); saved = true;
  }, async () => {});
  await assert.rejects(client.finish(await client.begin(clientId), controller.signal));
  assert.equal(saved, false);
});
test('OneDrive shares token refresh and disconnect prevents credentials from reappearing', async () => {
  let auth: OneDriveAuth | null = { clientId, accessToken: 'expired', refreshToken: 'old', expiresAt: 0, driveId: 'd', accountName: 'Test' };
  let refreshes = 0;
  const client = new OneDrive(async input => {
    if (new URL(input).hostname === 'graph.microsoft.com') return reply({ id: 'd' });
    refreshes++; await Promise.resolve(); return reply({ access_token: 'new', refresh_token: 'next', expires_in: 3600 });
  }, () => auth, async value => { auth = value; });
  await Promise.all([client.checkConnection(), client.checkConnection()]); assert.equal(refreshes, 1);
  auth!.expiresAt = 0;
  const disconnected = new OneDrive(async () => { auth = null; return reply({ access_token: 'late', expires_in: 3600 }); }, () => auth,
    async value => { auth = value; });
  await assert.rejects(disconnected.checkConnection(), /连接已变化/); assert.equal(auth, null);
});

test('OneDrive connection checks reject a different account or a concurrent disconnect', async () => {
  let auth: OneDriveAuth | null = { clientId, accessToken: 'token', refreshToken: 'refresh', expiresAt: Date.now() + 3600000, driveId: 'original', accountName: 'Original' };
  const mismatch = new OneDrive(async () => reply({ id: 'different' }), () => auth, async () => {});
  await assert.rejects(mismatch.checkConnection(), /账号.*不一致/);
  const disconnected = new OneDrive(async () => { auth = null; return reply({ id: 'original' }); }, () => auth, async () => {});
  await assert.rejects(disconnected.checkConnection(), /连接已变化/);
  auth = { clientId, accessToken: 'old', refreshToken: 'refresh', expiresAt: Date.now() + 3600000, driveId: 'original', accountName: 'Original' };
  const reconnected = new OneDrive(async () => { auth = { ...auth!, accessToken: 'new' }; return reply({ id: 'original' }); }, () => auth, async () => {});
  await assert.rejects(reconnected.checkConnection(), /连接已变化/);
});

test('a late OneDrive unauthorized response cannot refresh a newly connected account', async () => {
  let auth: OneDriveAuth = { clientId, accessToken: 'old', refreshToken: 'old-refresh', expiresAt: Date.now() + 3600000, driveId: 'old-drive', accountName: 'Old' };
  let release!: () => void; let entered!: () => void; let refreshes = 0;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const client = new OneDrive(async input => {
    if (new URL(input).hostname === 'graph.microsoft.com') { entered(); await gate; return reply({}, 401); }
    refreshes++; return reply({ access_token: 'new', expires_in: 3600 });
  }, () => auth, async value => { auth = value; });
  const checking = client.checkConnection(); await started;
  auth = { ...auth, accessToken: 'other', refreshToken: 'other-refresh', driveId: 'other-drive', accountName: 'Other' };
  release();
  await assert.rejects(checking, /连接已变化/);
  assert.equal(refreshes, 0);
  assert.equal(auth.accessToken, 'other');
});

test('a late OneDrive unauthorized response reuses an already refreshed connection', async () => {
  let auth: OneDriveAuth = { clientId, accessToken: 'old', refreshToken: 'old-refresh', expiresAt: Date.now() + 3600000, driveId: 'drive', accountName: 'User' };
  let release!: () => void; let entered!: () => void; let requests = 0; let refreshes = 0;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const client = new OneDrive(async (input, _method, headers) => {
    if (new URL(input).hostname !== 'graph.microsoft.com') { refreshes++; return reply({ access_token: 'new', refresh_token: 'new-refresh', expires_in: 3600 }); }
    if (headers?.Authorization === 'Bearer new') return reply({ id: 'drive' });
    requests++;
    if (requests === 1) { entered(); await gate; }
    return reply({}, 401);
  }, () => auth, async value => { auth = value; });
  const delayed = client.checkConnection(); await started;
  assert.equal((await client.checkConnection()).driveId, 'drive');
  release();
  assert.equal((await delayed).driveId, 'drive');
  assert.equal(refreshes, 1);
});

test('OneDrive lists every folder page and refuses untrusted pagination links', async () => {
  const auth: OneDriveAuth = { clientId, accessToken: 'token', refreshToken: 'refresh', expiresAt: Date.now() + 3600000, driveId: 'drive', accountName: 'User' };
  let calls = 0;
  const client = new OneDrive(async (input, _method, headers) => {
    assert.equal(headers?.Authorization, 'Bearer token'); calls++;
    const url = new URL(input); assert.equal(url.hostname, 'graph.microsoft.com');
    return calls === 1 ? reply({ value: [{ id: 'one', name: '笔记', folder: {} }, { id: 'file', name: 'a.md', file: {}, size: 1, eTag: 'v1' }],
      '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/drive/root/children?$skiptoken=next' })
      : reply({ value: [{ id: 'two', name: '附件', folder: {} }] });
  }, () => auth, async () => {});
  assert.deepEqual(await client.listFolders('root'), [{ id: 'one', name: '笔记' }, { id: 'two', name: '附件' }]);
  const untrusted = new OneDrive(async () => reply({ value: [], '@odata.nextLink': 'https://example.com/steal' }), () => auth, async () => {});
  await assert.rejects(untrusted.listFolders('root'), /分页地址/);
});

test('OneDrive folder picker ignores shortcuts and special files but validates actual folders', async () => {
  const auth: OneDriveAuth = { clientId, accessToken: 'token', refreshToken: 'refresh', expiresAt: Date.now() + 3600000, driveId: 'drive', accountName: 'User' };
  const client = new OneDrive(async () => reply({ value: [
    { id: 'folder', name: '笔记', folder: {} }, { id: 'shortcut', name: '共享快捷方式', remoteItem: {} },
    { id: 'package', name: '特殊文件', package: {} }, { id: 'doc', name: 'note.md', file: {} },
  ] }), () => auth, async () => {});
  assert.deepEqual(await client.listFolders('root'), [{ id: 'folder', name: '笔记' }]);
  await assert.rejects(client.listEntries('root'), /文件信息/);
  const malformed = new OneDrive(async () => reply({ value: [{ name: '坏目录', folder: {} }] }), () => auth, async () => {});
  await assert.rejects(malformed.listFolders('root'), /目录信息/);
});

test('OneDrive folder listing refreshes an expired token and rejects repeated pagination', async () => {
  let auth: OneDriveAuth = { clientId, accessToken: 'old', refreshToken: 'refresh', expiresAt: Date.now() + 3600000, driveId: 'drive', accountName: 'User' };
  let refreshes = 0; let pages = 0;
  const client = new OneDrive(async (input, _method, headers) => {
    if (new URL(input).hostname !== 'graph.microsoft.com') { refreshes++; return reply({ access_token: 'new', refresh_token: 'next', expires_in: 3600 }); }
    if (headers?.Authorization === 'Bearer old') return reply({}, 401);
    pages++; return reply({ value: [], '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/drive/root/children?$skiptoken=again' });
  }, () => auth, async value => { auth = value; });
  await assert.rejects(client.listFolders('root'), /分页地址/);
  assert.equal(refreshes, 1); assert.equal(pages, 2);
});

test('OneDrive discards folder results when the connected account changes', async () => {
  let auth: OneDriveAuth = { clientId, accessToken: 'token', refreshToken: 'refresh', expiresAt: Date.now() + 3600000, driveId: 'one', accountName: 'User' };
  const client = new OneDrive(async () => { auth = { ...auth, driveId: 'two', accessToken: 'other' }; return reply({ value: [] }); }, () => auth, async () => {});
  await assert.rejects(client.listFolders('root'), /连接已变化/);
});

test('OneDrive upload session creation uses conflict fail and refuses a changed account', async () => {
  let auth: OneDriveAuth = { clientId, accessToken: 'token', refreshToken: 'refresh', expiresAt: Date.now() + 3600000, driveId: 'one', accountName: 'User' };
  let changed = false;
  const client = new OneDrive(async (input, method, headers, body) => {
    assert.equal(method, 'POST'); assert.equal(headers?.Authorization, 'Bearer token');
    assert.equal(new URL(input).pathname, '/v1.0/me/drive/items/folder:/note.md:/createUploadSession');
    assert.equal(JSON.parse(body as string).item['@microsoft.graph.conflictBehavior'], 'fail');
    if (changed) auth = { ...auth, driveId: 'two' };
    return reply({ uploadUrl: 'https://sn3302.up.1drv.com/up/session', expirationDateTime: '2099-01-01T00:00:00Z' });
  }, () => auth, async () => {});
  const session = await client.createUploadSession('folder', 'note.md');
  assert.match(session.uploadUrl, /^https:/);
  changed = true;
  await assert.rejects(client.createUploadSession('folder', 'note.md'), /连接已变化/);
});

test('OneDrive reads protected download metadata without exposing it to a different account', async () => {
  let auth: OneDriveAuth = { clientId, accessToken: 'token', refreshToken: 'refresh', expiresAt: Date.now() + 3600000, driveId: 'one', accountName: 'User' };
  let changed = false;
  const client = new OneDrive(async (input, method, headers) => {
    assert.equal(method, 'GET'); assert.equal(headers?.Authorization, 'Bearer token');
    assert.equal(new URL(input).pathname, '/v1.0/me/drive/items/file-id');
    if (changed) auth = { ...auth, driveId: 'two' };
    return reply({ id: 'file-id', size: 42, eTag: 'version', file: {}, '@microsoft.graph.downloadUrl': 'https://files.1drv.com/download/secret' });
  }, () => auth, async () => {});
  const link = await client.getDownloadLink('file-id');
  assert.equal(link.size, 42); assert.equal(link.etag, 'version');
  changed = true;
  await assert.rejects(client.getDownloadLink('file-id'), /连接已变化/);
});

test('OneDrive accepts a zero-byte file without a download URL but rejects directories', async () => {
  const auth: OneDriveAuth = { clientId, accessToken: 'token', refreshToken: 'refresh', expiresAt: Date.now() + 3600000, driveId: 'drive', accountName: 'User' };
  let directory = false;
  const client = new OneDrive(async () => reply({ id: 'empty', size: 0, eTag: 'v1', ...(directory ? { folder: {} } : { file: {} }) }), () => auth, async () => {});
  assert.deepEqual(await client.getDownloadLink('empty'), { url: '', size: 0, etag: 'v1' });
  directory = true; await assert.rejects(client.getDownloadLink('empty'), /文件信息/);
});

test('OneDrive rejects stale folder and file responses after in-place account changes', async () => {
  for (const operation of ['list', 'download'] as const) {
    const auth: OneDriveAuth = { clientId, accessToken: 'token', refreshToken: 'refresh', expiresAt: Date.now() + 3600000, driveId: 'one', accountName: 'User' };
    const client = new OneDrive(async () => {
      auth.driveId = 'two';
      return operation === 'list' ? reply({ value: [] }) : reply({ id: 'f', size: 0, eTag: 'v', file: {} });
    }, () => auth, async () => {});
    await assert.rejects(operation === 'list' ? client.listFolders('root') : client.getDownloadLink('f'), /连接已变化/);
  }
});

test('OneDrive lists file metadata and safely creates and moves items', async () => {
  const auth: OneDriveAuth = { clientId, accessToken: 'token', refreshToken: 'refresh', expiresAt: Date.now() + 3600000, driveId: 'drive', accountName: 'User' };
  const client = new OneDrive(async (input, method, headers, body) => {
    const path = new URL(input).pathname; assert.equal(headers?.Authorization, 'Bearer token');
    if (method === 'GET') return reply({ value: [{ id: 'folder', name: 'Folder', folder: {} }, { id: 'file', name: 'x', file: {}, size: 12, eTag: 'v1' }] });
    if (method === 'POST') {
      assert.equal(path, '/v1.0/me/drive/items/parent/children');
      assert.equal(JSON.parse(body as string)['@microsoft.graph.conflictBehavior'], 'fail');
      return reply({ id: 'created', name: 'Folder', folder: {} }, 201);
    }
    assert.equal(method, 'PATCH'); assert.equal(headers?.['If-Match'], 'v1');
    assert.equal(JSON.parse(body as string).parentReference.id, 'trash');
    return reply({ id: 'file', parentReference: { id: 'trash' } });
  }, () => auth, async () => {});
  assert.deepEqual(await client.listEntries('parent'), [
    { id: 'folder', name: 'Folder', directory: true, size: 0, etag: '' },
    { id: 'file', name: 'x', directory: false, size: 12, etag: 'v1' },
  ]);
  assert.equal((await client.createFolder('parent', 'Folder')).id, 'created');
  await client.moveItem('file', 'trash', 'v1');
});

test('OneDrive refuses a stale move and never retries uncertain mutations', async () => {
  const auth: OneDriveAuth = { clientId, accessToken: 'token', refreshToken: 'refresh', expiresAt: Date.now() + 3600000, driveId: 'drive', accountName: 'User' };
  let calls = 0;
  const client = new OneDrive(async () => { calls++; return reply({}, 412); }, () => auth, async () => {});
  await assert.rejects(client.moveItem('file', 'trash', 'old'), /版本.*变化/);
  assert.equal(calls, 1);
});

test('OneDrive empty-file creation requests no-overwrite and checks the returned item', async () => {
  const auth: OneDriveAuth = { clientId, accessToken: 'token', refreshToken: 'refresh', expiresAt: Date.now() + 3600000, driveId: 'drive', accountName: 'User' };
  let calls = 0;
  const client = new OneDrive(async (input, method, headers, body) => {
    calls++; const address = new URL(input);
    assert.equal(method, 'PUT'); assert.equal(address.pathname, '/v1.0/me/drive/items/parent:/empty.md:/content');
    assert.equal(address.searchParams.get('@microsoft.graph.conflictBehavior'), 'fail');
    assert.equal(headers?.['If-None-Match'], '*'); assert.equal((body as Uint8Array).length, 0);
    return reply({ id: 'empty', name: 'empty.md', size: 0, file: {} }, 201);
  }, () => auth, async () => {});
  assert.deepEqual(await client.createEmptyFile('parent', 'empty.md'), { id: 'empty' }); assert.equal(calls, 1);
});

test('OneDrive empty-file creation refuses unexpected success and conflict responses', async () => {
  const auth: OneDriveAuth = { clientId, accessToken: 'token', refreshToken: 'refresh', expiresAt: Date.now() + 3600000, driveId: 'drive', accountName: 'User' };
  for (const status of [200, 409, 412]) {
    let calls = 0;
    const client = new OneDrive(async () => { calls++; return reply({ id: 'x', name: 'empty.md', size: 0, file: {} }, status); }, () => auth, async () => {});
    await assert.rejects(client.createEmptyFile('parent', 'empty.md'), /同名|检查云端/); assert.equal(calls, 1);
  }
});
