import { test } from 'node:test';
import assert from 'node:assert/strict';
import { codeupRepositories, codeupRepository } from '../src/codeup-repositories';
const reply = (data: unknown) => ({ status: 200, headers: {}, body: new TextEncoder().encode(JSON.stringify(data)) });
test('Codeup central listing and repository details use the official host and token header', async () => {
  const send = async (url: string, _method?: string, headers?: Record<string, string>) => {
    assert.equal(new URL(url).hostname, 'openapi-rdc.aliyuncs.com');
    assert.equal(headers?.['x-yunxiao-token'], 'test-token'); assert.ok(!url.includes('test-token'));
    if (url.includes('/platform/organizations')) return reply([{ id: 'org123' }]);
    if (url.includes('/repositories?')) return reply([{ id: 42, pathWithNamespace: 'org123/notes' }]);
    return reply({ httpUrlToRepo: 'https://codeup.aliyun.com/org123/notes.git', defaultBranch: 'main' });
  };
  const list = await codeupRepositories(send, 'test-token');
  assert.deepEqual(list, [{ organization: 'org123', id: 42, name: 'org123/notes' }]);
  assert.deepEqual(await codeupRepository(send, 'test-token', list[0]), { url: 'https://codeup.aliyun.com/org123/notes.git', branch: 'main' });
  await assert.rejects(codeupRepository(async () => reply({ httpUrlToRepo: 'https://evil.invalid/repo' }), 'token', list[0]), /地址有误/);
});
