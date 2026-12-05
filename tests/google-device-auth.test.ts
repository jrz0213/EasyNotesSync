import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GoogleDeviceAuth } from '../src/google-device-auth';
const clientId = '123-test.apps.googleusercontent.com';
const scope = 'https://www.googleapis.com/auth/drive.file';
const reply = (data: unknown, status = 200) => ({ status, headers: {}, body: new TextEncoder().encode(JSON.stringify(data)) });
const device = { device_code: 'private', user_code: 'ABCD', verification_url: 'https://www.google.com/device', interval: 5, expires_in: 60 };

test('Google device authorization handles pending and backoff before returning scoped credentials', async () => {
  let now = 0, polls = 0; const delays: number[] = [];
  const client = new GoogleDeviceAuth(async (url, method, headers, body) => {
    assert.equal(method, 'POST'); assert.equal(headers?.['Content-Type'], 'application/x-www-form-urlencoded');
    const form = new URLSearchParams(body as string); assert.equal(form.get('client_id'), clientId);
    if (url.endsWith('/device/code')) { assert.equal(form.get('scope'), scope); return reply(device); }
    assert.equal(form.get('client_secret'), 'app-secret');
    if (++polls === 1) return reply({ error: 'authorization_pending' }, 428);
    if (polls === 2) return reply({ error: 'slow_down' }, 403);
    return reply({ access_token: 'access', refresh_token: 'refresh', expires_in: 3600, scope });
  }, async ms => { delays.push(ms); now += ms; }, () => now);
  const result = await client.finish(await client.begin(clientId), 'app-secret', new AbortController().signal);
  assert.deepEqual(delays, [5000, 5000, 10000]);
  assert.equal(result.refreshToken, 'refresh'); assert.equal(result.expiresAt, 3620000);
});

test('Google device authorization rejects unsafe URLs, missing scope and cancellation', async () => {
  const untrusted = new GoogleDeviceAuth(async () => reply({ ...device, verification_url: 'https://google.com.attacker.invalid/device' }));
  await assert.rejects(untrusted.begin(clientId), /地址校验/);
  const missingScope = new GoogleDeviceAuth(async url => url.endsWith('/device/code') ? reply(device)
    : reply({ access_token: 'access', refresh_token: 'refresh', expires_in: 3600, scope: 'openid' }), async () => {});
  await assert.rejects(missingScope.finish(await missingScope.begin(clientId), 'secret', new AbortController().signal), /结果不完整/);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(missingScope.finish(await missingScope.begin(clientId), 'secret', controller.signal));
});

test('Google transient DNS errors retry without exposing application secrets', async () => {
  let now = 0, polls = 0;
  const client = new GoogleDeviceAuth(async url => {
    if (url.endsWith('/device/code')) return reply(device);
    if (++polls === 1) throw new Error('UnknownHostException');
    throw new Error('sensitive-secret');
  }, async ms => { now += ms; }, () => now);
  await assert.rejects(client.finish(await client.begin(clientId), 'sensitive-secret', new AbortController().signal), error => {
    assert.doesNotMatch(String(error), /sensitive-secret/); return true;
  });
  assert.equal(polls, 2);
});
