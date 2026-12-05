import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gitLabRepositories } from '../src/gitlab-repositories';
const response = (value: unknown) => ({ status: 200, headers: {}, body: new TextEncoder().encode(JSON.stringify(value)) });

test('GitLab repository listing uses bearer authorization and validates returned hosts', async () => {
  const rows = await gitLabRepositories(async (url, _method, headers) => {
    assert.equal(new URL(url).hostname, 'gitlab.com');
    assert.equal(headers?.Authorization, 'Bearer example-token');
    return response([{ path_with_namespace: 'team/notes', http_url_to_repo: 'https://gitlab.com/team/notes.git', default_branch: 'main' }]);
  }, 'example-token');
  assert.deepEqual(rows, [{ path: 'team/notes', url: 'https://gitlab.com/team/notes.git', branch: 'main' }]);
  await assert.rejects(gitLabRepositories(async () => response([{ path_with_namespace: 'team/notes', http_url_to_repo: 'https://evil.invalid/repo' }]), 'token'), /地址有误/);
});
