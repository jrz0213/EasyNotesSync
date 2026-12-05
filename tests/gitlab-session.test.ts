import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GitLabSession, type GitLabSessionData } from '../src/gitlab-session';

function fixture(refresh: (client: string, token: string) => Promise<{ accessToken: string; refreshToken?: string; expiresAt: number }>) {
  let value: GitLabSessionData | null = { clientId: 'client', accessToken: 'old', refreshToken: 'old-refresh', expiresAt: 100 };
  const save = async (next: GitLabSessionData, expected: GitLabSessionData) => {
    if (JSON.stringify(value) !== JSON.stringify(expected)) throw new Error('connection changed');
    value = { ...next };
  };
  return { session: new GitLabSession({ refresh }, () => value, save, () => 1000), get: () => value, set: (next: GitLabSessionData | null) => { value = next; } };
}

test('concurrent GitLab requests share one rotated credential', async () => {
  let calls = 0;
  const data = fixture(async (client, token) => {
    calls++; assert.equal(client, 'client'); assert.equal(token, 'old-refresh');
    await Promise.resolve(); return { accessToken: 'new', refreshToken: 'new-refresh', expiresAt: 3600000 };
  });
  assert.deepEqual(await Promise.all([data.session.token(), data.session.token()]), ['new', 'new']);
  assert.equal(calls, 1); assert.equal(data.get()?.refreshToken, 'new-refresh');
  assert.equal(data.get()?.refreshPending, undefined);
});

test('uncertain GitLab refresh requires sign-in again instead of retrying a possibly revoked token', async () => {
  let calls = 0;
  const data = fixture(async () => { calls++; throw new Error('network disconnected'); });
  await assert.rejects(data.session.token(), /network disconnected/);
  assert.equal(data.get()?.refreshPending, true);
  await assert.rejects(data.session.token(), /重新登录/); assert.equal(calls, 1);
});

test('a late GitLab refresh does not overwrite a different connection', async () => {
  let release!: () => void; let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const wait = new Promise<void>(resolve => { release = resolve; });
  const data = fixture(async () => { started(); await wait; return { accessToken: 'late', refreshToken: 'late-refresh', expiresAt: 3600000 }; });
  const pending = data.session.token(); await ready;
  data.set({ clientId: 'other', accessToken: 'other-token', expiresAt: 3600000 }); release();
  await assert.rejects(pending, /连接已变化/);
  assert.equal(data.get()?.accessToken, 'other-token');
});
