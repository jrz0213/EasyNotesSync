import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { providerFor, remoteConnection, validBranch } from '../src/providers';
import { GitHub, repositoryName } from '../src/github';
import { gitHttp } from '../src/network';

test('generic Git accepts explicit HTTPS repositories and rejects embedded credentials', () => {
  const base = { provider: 'generic' as const, gitUsername: 'writer' };
  assert.equal(remoteConnection({ ...base, repository: 'https://git.example.com:8443/team/notes.git' }).url, 'https://git.example.com:8443/team/notes.git');
  for (const repository of ['http://git.example.com/team/notes', 'https://alice:secret@git.example.com/team/notes', 'https://git.example.com/team/notes?token=secret', 'git.example.com/team/notes']) {
    assert.throws(() => remoteConnection({ ...base, repository }), /HTTPS/);
  }
});

test('provider connections normalize hosted repository URLs and preserve legacy GitHub settings', () => {
  assert.equal(remoteConnection({ repository: 'example/notes' }).url, 'https://github.com/example/notes.git');
  assert.equal(remoteConnection({ repository: 'https://github.com/example/notes.git.git' }).url, 'https://github.com/example/notes.git.git');
  assert.equal(remoteConnection({ repository: 'example/notes.git' }).url, 'https://github.com/example/notes.git.git');
  assert.equal(repositoryName('example/notes.git'), 'example/notes.git');
  assert.equal(repositoryName('https://github.com/example/notes.git.git'), 'example/notes.git');
  assert.equal(remoteConnection({ provider: 'codeup', repository: 'https://codeup.aliyun.com/company/group/notes.git/', gitUsername: 'clone-user' }).repository, 'company/group/notes');
  assert.equal(remoteConnection({ provider: 'gitlab', repository: 'group/subgroup/notes' }).username, 'oauth2');
  assert.equal(remoteConnection({ provider: 'bitbucket', repository: 'space/notes' }).username, 'x-bitbucket-api-token-auth');
  assert.equal(remoteConnection({ provider: 'gitcode', repository: 'https://atomgit.com/team/notes.git', gitUsername: 'writer' }).url, 'https://atomgit.com/team/notes.git');
  assert.equal(remoteConnection({ provider: 'gitee', repository: 'team/笔记', gitUsername: 'writer' }).url, 'https://gitee.com/team/%E7%AC%94%E8%AE%B0.git');
  assert.equal(remoteConnection({ provider: 'gitee', repository: 'https://gitee.com/team/%E7%AC%94%E8%AE%B0.git', gitUsername: 'writer' }).repository, 'team/笔记');
  for (const repository of ['https://github.com.attacker.example/team/notes', 'https://user:token@gitee.com/team/notes',
    'https://gitee.com/team/notes?access_token=secret', 'https://gitee.com/team/../notes', 'https://gitee.com/team/%2e%2e/notes',
    'https://gitee.com/team/notes#key', 'http://gitee.com/team/notes', 'git@gitee.com:team/notes', 'team/..', 'team//notes']) {
    assert.throws(() => remoteConnection({ provider: 'gitee', repository, gitUsername: 'writer' }), repository);
  }
  assert.throws(() => repositoryName('owner/..'));
  assert.throws(() => providerFor({ provider: 'unknown' as never }));
});

test('GitHub checks configuration package size before requesting the blob', async () => {
  const limit = 24 * 1048576;
  let size: number | undefined;
  let downloads = 0;
  const github = new GitHub(async url => {
    const path = new URL(url).pathname.replace('/repos/example/notes', '');
    let result: unknown;
    switch (path) {
      case '': result = { private: true }; break;
      case '/git/ref/heads/easy-github-config-backup': result = { object: { sha: 'head' } }; break;
      case '/git/commits/head': result = { tree: { sha: 'tree' } }; break;
      case '/git/trees/tree': result = { tree: [{ path: 'obsidian-config.ens-config', type: 'blob', sha: 'file', size }] }; break;
      case '/git/blobs/file': downloads++; throw new Error('download started');
      default: throw new Error(path);
    }
    return { status: 200, headers: {}, body: new TextEncoder().encode(JSON.stringify(result)) };
  }, () => 'test-token');
  for (size of [undefined, -1, 1.5]) {
    await assert.rejects(github.configPackage('example/notes'), /无法确认 Git 配置包大小/);
  }
  size = limit + 1;
  await assert.rejects(github.configPackage('example/notes'), /超过 24 MiB/);
  assert.equal(downloads, 0);
  size = limit;
  await assert.rejects(github.configPackage('example/notes'), /download started/);
  assert.equal(downloads, 1);
});

test('GitHub restore reports an absent backup only after accessing the repository', async () => {
  for (const status of [404, 409, 403]) {
    const github = new GitHub(async url => ({
      status: url.endsWith('/example/notes') ? 200 : status, headers: {},
      body: new TextEncoder().encode('{"private":true}')
    }), () => 'test-token');
    await assert.rejects(github.configPackage('example/notes'), status === 403 ? /拒绝访问/ : /暂无配置备份/);
  }
});

test('GitHub stops reading a configuration package if its picker is cancelled mid-request', async () => {
  let calls = 0, release!: () => void;
  const abort = new AbortController();
  const github = new GitHub(async () => {
    calls++;
    if (calls === 1) await new Promise<void>(resolve => { release = resolve; });
    else throw Error('unexpected follow-up request');
    return { status: 200, headers: {}, body: new TextEncoder().encode('{"private":true}') };
  }, () => 'test-token');
  const pending = github.configPackage('example/notes', undefined, () => abort.signal.throwIfAborted());
  abort.abort(); release();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(calls, 1);
});

test('GitHub configuration export stops after a blob write if the binding changes', async () => {
  const writes: string[] = [];
  let bound = true;
  const github = new GitHub(async (url, method) => {
    const path = new URL(url).pathname;
    if (method === 'POST') {
      writes.push(path);
      bound = false;
    }
    return {
      status: path.includes('/git/ref/') ? 404 : 200,
      headers: {}, body: new TextEncoder().encode('{"private":true,"sha":"object"}'),
    };
  }, () => 'test-token');
  await assert.rejects(github.configPackage('example/notes', new Uint8Array([1]), () => {
    if (!bound) throw new Error('binding changed');
  }), /binding changed/);
  assert.deepEqual(writes, ['/repos/example/notes/git/blobs']);
});

test('GitHub configuration download verifies the decoded length and Git blob hash', async () => {
  const expected = Buffer.from('backup');
  const sha = createHash('sha1').update(`blob ${expected.length}\0`).update(expected).digest('hex');
  let content = expected.toString('base64').replace(/^(.{4})/, '$1\n');
  const github = new GitHub(async url => {
    const path = new URL(url).pathname.replace('/repos/example/notes', '');
    const responses = {
      '': { private: true },
      '/git/ref/heads/easy-github-config-backup': { object: { sha: 'head' } },
      '/git/commits/head': { tree: { sha: 'tree' } },
      '/git/trees/tree': { tree: [{ path: 'obsidian-config.ens-config', type: 'blob', sha, size: expected.length }] },
      ['/git/blobs/' + sha]: { encoding: 'base64', content, size: expected.length, sha },
    };
    return { status: 200, headers: {}, body: new TextEncoder().encode(JSON.stringify(responses[path])) };
  }, () => 'test-token');
  assert.equal((await github.configPackage('example/notes'))?.toString(), expected.toString());
  for (const invalid of ['short', 'broken']) {
    content = Buffer.from(invalid).toString('base64');
    await assert.rejects(github.configPackage('example/notes'), /配置包校验失败/);
  }
});

test('GitHub repository lookup preserves a canonical name ending in .git', async () => {
  let requested = '';
  const github = new GitHub(async url => {
    requested = url;
    return { status: 200, headers: {}, body: new TextEncoder().encode('{}') };
  }, () => 'test-token');
  await github.repository('example/notes.git');
  assert.equal(requested, 'https://api.github.com/repos/example/notes.git');
});

test('GitHub rejects repository results when the account changes during a request', async () => {
  let token = 'old-token'; let release!: () => void; let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const github = new GitHub(async (_url, _method, headers) => {
    assert.equal(headers?.Authorization, 'Bearer old-token'); entered(); await gate;
    return { status: 200, headers: {}, body: new TextEncoder().encode('[]') };
  }, () => token);
  const pending = github.repositories(); await started;
  token = 'new-token'; release();
  await assert.rejects(pending, /连接已变化/);
});

test('branch validation accepts nested branches and rejects names Git cannot use', () => {
  for (const branch of ['main', 'master', 'notes/mobile', '笔记']) assert.equal(validBranch(branch), true, branch);
  for (const branch of ['', 'HEAD', '@', '-main', 'main.lock', '.hidden', 'notes/.hidden', 'notes//main', 'main.', 'x..y', 'main\n']) assert.equal(validBranch(branch), false, branch);
});

test('Git HTTP requests remain scoped to the selected repository', async () => {
  const requests: string[] = [];
  const http = gitHttp(async url => { requests.push(url); return { status: 200, headers: {}, body: new Uint8Array() }; }, 'https://gitlab.com/team/notes.git');
  await http.request({ url: 'https://gitlab.com/team/notes.git/info/refs?service=git-upload-pack' });
  for (const url of ['https://github.com/team/notes.git/info/refs', 'https://gitlab.com/other/notes.git/info/refs', 'https://gitlab.com/team/notes.git.evil/info/refs']) {
    await assert.rejects(http.request({ url }), /当前仓库不一致/);
  }
  assert.equal(requests.length, 1);
});
