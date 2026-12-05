import { test } from 'node:test';
import assert from 'node:assert/strict';
import { giteeRepositories } from '../src/gitee-repositories';
const reply = (data: unknown) => ({ status: 200, headers: {}, body: new TextEncoder().encode(JSON.stringify(data)) });
test('Gitee repository listing keeps tokens in headers and rejects untrusted links', async () => {
  const rows = await giteeRepositories(async (url, _method, headers) => {
    assert.equal(new URL(url).hostname, 'gitee.com'); assert.ok(!url.includes('test-token'));
    assert.equal(headers?.Authorization, 'token test-token');
    return reply([{ full_name: 'team/notes', html_url: 'https://gitee.com/team/notes', default_branch: 'main' }]);
  }, 'test-token');
  assert.deepEqual(rows, [{ path: 'team/notes', url: 'https://gitee.com/team/notes', branch: 'main' }]);
  await assert.rejects(giteeRepositories(async () => reply([{ full_name: 'team/notes', html_url: 'https://other.invalid/repo' }]), 'token'), /地址有误/);
});
