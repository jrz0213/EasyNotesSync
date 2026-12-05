import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GitLabDeviceAuth } from '../src/gitlab-auth';
import type { Request } from '../src/network';

const reply = (value: unknown, status = 200) => ({ status, headers: {}, body: new TextEncoder().encode(JSON.stringify(value)) });
const device = { device_code: 'device', user_code: 'ABCD', verification_uri: 'https://gitlab.com/oauth/device', interval: 5, expires_in: 300 };

test('GitLab device authorization uses official endpoints and respects polling backoff', async () => {
  let time = 0; let attempts = 0; const waits: number[] = [];
  const send: Request = async (url, method, headers, body) => {
    assert.equal(new URL(url).origin, 'https://gitlab.com'); assert.equal(method, 'POST');
    assert.equal(headers?.['Content-Type'], 'application/x-www-form-urlencoded');
    const form = new URLSearchParams(body as string); assert.equal(form.get('client_id'), 'app-id');
    if (url.endsWith('/oauth/authorize_device')) { assert.equal(form.get('scope'), 'read_repository write_repository'); return reply(device); }
    assert.equal(form.get('device_code'), 'device'); attempts++;
    if (attempts === 1) return reply({ error: 'authorization_pending' }, 400);
    if (attempts === 2) return reply({ error: 'slow_down' }, 400);
    return reply({ access_token: 'access', token_type: 'Bearer', expires_in: 7200 });
  };
  const client = new GitLabDeviceAuth(send, async ms => { waits.push(ms); time += ms; }, () => time);
  const token = await client.finish(await client.begin('app-id'), new AbortController().signal);
  assert.deepEqual(waits, [5000, 5000, 10000]);
  assert.deepEqual(token, { accessToken: 'access', expiresAt: time + 7200000 });
});

test('GitLab rejects untrusted addresses, malformed tokens and cancellation', async () => {
  for (const url of ['https://evil.example/oauth/device', 'https://gitlab.com/redirect', 'https://user@gitlab.com/oauth/device']) {
    const client = new GitLabDeviceAuth(async () => reply({ ...device, verification_uri: url }));
    await assert.rejects(client.begin('app-id'), /地址校验失败/);
  }
  const controller = new AbortController();
  const cancelled = new GitLabDeviceAuth(async url => url.endsWith('authorize_device') ? reply(device) : (controller.abort(), reply({ access_token: 'late', expires_in: 3600 })), async () => {});
  await assert.rejects(cancelled.finish(await cancelled.begin('app-id'), controller.signal));
  const bad = new GitLabDeviceAuth(async url => url.endsWith('authorize_device') ? reply(device) : reply({ access_token: 123, expires_in: 3600 }), async () => {});
  await assert.rejects(bad.finish(await bad.begin('app-id'), new AbortController().signal), /结果不完整/);
});

test('GitLab stops polling when a device code expires', async () => {
  let now = 0; let polls = 0;
  const client = new GitLabDeviceAuth(async url => { if (url.endsWith('authorize_device')) return reply({ ...device, interval: 999999999, expires_in: 5 }); polls++; return reply({}); },
    async ms => { assert.equal(ms, 5000); now += ms; }, () => now);
  await assert.rejects(client.finish(await client.begin('app-id'), new AbortController().signal), /已过期/);
  assert.equal(polls, 0);
});

test('GitLab refresh returns the rotated credential and never falls back to a revoked token', async () => {
  const client = new GitLabDeviceAuth(async (_url, _method, _headers, body) => {
    const form = new URLSearchParams(body as string);
    assert.equal(form.get('grant_type'), 'refresh_token'); assert.equal(form.get('client_id'), 'app-id');
    assert.equal(form.get('refresh_token'), 'old-refresh');
    return reply({ access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 7200 });
  }, undefined, () => 1000);
  assert.deepEqual(await client.refresh('app-id', 'old-refresh'), { accessToken: 'new-access', refreshToken: 'new-refresh', expiresAt: 7201000 });
  const noReplacement = new GitLabDeviceAuth(async () => reply({ access_token: 'new-access', expires_in: 7200 }));
  await assert.rejects(noReplacement.refresh('app-id', 'old-refresh'), /刷新失败/);
});

test('GitLab rejects explicitly read-only authorization and accepts write scope', async () => {
  const make = (scope: unknown) => new GitLabDeviceAuth(async url => url.endsWith('authorize_device') ? reply(device)
    : reply({ access_token: 'access', expires_in: 3600, scope }), async () => {});
  const readonly = make('read_repository');
  await assert.rejects(readonly.finish(await readonly.begin('app-id'), new AbortController().signal), /缺少仓库写入权限/);
  const writable = make('write_repository');
  assert.equal((await writable.finish(await writable.begin('app-id'), new AbortController().signal)).accessToken, 'access');
});
