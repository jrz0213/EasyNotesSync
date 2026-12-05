import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DropboxAuth } from '../src/dropbox-auth';
const reply = (data: unknown, status = 200) => ({ status, headers: {}, body: new TextEncoder().encode(JSON.stringify(data)) });

test('Dropbox PKCE login builds matching challenge and exchanges a copied code', async () => {
  let expectedVerifier = '';
  const auth = new DropboxAuth(async (url, method, headers, body) => {
    assert.equal(url, 'https://api.dropboxapi.com/oauth2/token'); assert.equal(method, 'POST');
    assert.equal(headers?.['Content-Type'], 'application/x-www-form-urlencoded');
    const form = new URLSearchParams(body as string);
    assert.equal(form.get('code'), 'code'); assert.equal(form.get('client_id'), 'appkey123');
    assert.equal(form.get('code_verifier'), expectedVerifier); assert.equal(form.has('client_secret'), false);
    return reply({ access_token: 'access', refresh_token: 'refresh', account_id: 'account', expires_in: 3600 });
  }, () => 1000);
  const login = await auth.begin('appkey123'); expectedVerifier = login.verifier; const address = new URL(login.url);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(login.verifier)));
  const expected = btoa(String.fromCharCode(...digest)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  assert.equal(address.origin, 'https://www.dropbox.com'); assert.equal(address.searchParams.get('code_challenge'), expected);
  assert.equal(address.searchParams.get('token_access_type'), 'offline');
  assert.equal(address.searchParams.has('redirect_uri'), false);
  const token = await auth.finish(login, 'code', new AbortController().signal);
  assert.equal(token.accountId, 'account'); assert.equal(token.expiresAt, 3601000);
});

test('Dropbox refresh preserves account and refresh token without sending app secret', async () => {
  const auth = new DropboxAuth(async (_url, _method, _headers, body) => {
    const form = new URLSearchParams(body as string);
    assert.equal(form.get('grant_type'), 'refresh_token'); assert.equal(form.has('client_secret'), false);
    return reply({ access_token: 'new', expires_in: 60 });
  }, () => 1000);
  const result = await auth.refresh('appkey123', { accessToken: 'old', refreshToken: 'refresh', accountId: 'account', expiresAt: 0 }, new AbortController().signal);
  assert.equal(result.accessToken, 'new'); assert.equal(result.refreshToken, 'refresh'); assert.equal(result.expiresAt, 61000);
});

test('Dropbox rejects cancellation, incomplete results and does not expose codes on network failure', async () => {
  const auth = new DropboxAuth(async () => { throw new Error('secret-code'); });
  const login = await auth.begin('appkey123');
  await assert.rejects(auth.finish(login, 'secret-code', new AbortController().signal), error => { assert.doesNotMatch(String(error), /secret-code/); return true; });
  const controller = new AbortController(); controller.abort();
  await assert.rejects(auth.finish(login, 'code', controller.signal));
  const incomplete = new DropboxAuth(async () => reply({ access_token: 'a', expires_in: 3600 }));
  await assert.rejects(incomplete.finish(login, 'code', new AbortController().signal), /结果不完整/);
});
