import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import { googleDesktopLogin } from '../src/google-desktop-auth';

test('desktop login uses PKCE, rejects incorrect state and exchanges only the matching callback', async () => {
  let exchanged = false;
  let listener: http.Server | undefined;
  const localHttp = { createServer: () => (listener = http.createServer()) } as typeof http;
  const result = await googleDesktopLogin('123-example.apps.googleusercontent.com', async (_url, _method, _headers, body) => {
    const fields = new URLSearchParams(body as string);
    assert.equal(listener?.listening, false);
    assert.equal(fields.get('code'), 'test-code'); assert.ok(fields.get('code_verifier')); exchanged = true;
    return { status: 200, headers: {}, body: new TextEncoder().encode(JSON.stringify({ access_token: 'access', refresh_token: 'refresh', expires_in: 3600, scope: 'https://www.googleapis.com/auth/drive.file' })) };
  }, localHttp, url => {
    const auth = new URL(url); assert.equal(auth.searchParams.get('code_challenge_method'), 'S256');
    const redirect = new URL(auth.searchParams.get('redirect_uri')!);
    void (async () => {
      redirect.search = new URLSearchParams({ state: 'wrong', code: 'wrong' }).toString();
      assert.equal((await fetch(redirect)).status, 400); assert.equal(exchanged, false);
      redirect.search = new URLSearchParams({ state: auth.searchParams.get('state')!, code: 'test-code' }).toString();
      assert.equal((await fetch(redirect)).status, 200);
    })();
  }, new AbortController().signal);
  assert.equal(result.refreshToken, 'refresh'); assert.equal(exchanged, true);
});

test('desktop login cancellation stops listening', async () => {
  const controller = new AbortController();
  await assert.rejects(googleDesktopLogin('123-example.apps.googleusercontent.com', async () => { throw new Error('unexpected'); }, http,
    () => controller.abort(), controller.signal), /取消/);
});
