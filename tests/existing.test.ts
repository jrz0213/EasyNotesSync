import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hostedRemote, ExistingGit } from '../src/existing';
import { Storage } from '../src/storage';

test('hosted remotes normalize Desktop SSH addresses without importing embedded credentials', () => {
  for (const remote of ['git@github.com:team/notes.git', 'ssh://git@github.com/team/notes.git', 'https://user:secret@github.com/team/notes.git']) {
    assert.equal(hostedRemote(remote).url, 'https://github.com/team/notes.git');
  }
  assert.equal(hostedRemote('git@gitlab.com:group/subgroup/notes.git').provider.id, 'gitlab');
  assert.throws(() => hostedRemote('file:///some/repo'), /HTTPS/);
  assert.throws(() => hostedRemote('https://unknown.example/team/notes.git'), /暂未支持/);
});
test('linked worktree pointers are identified before following filesystem paths', async () => {
  const storage = new Storage({ stat: async () => ({ type: 'file' }) } as never);
  await assert.rejects(new ExistingGit(storage, '.easy-github/tree').detect(), /worktree/);
});

test('existing repository line endings preserve binary data and reuse unchanged buffers', async () => {
  const encode = (value: string) => new TextEncoder().encode(value);
  const storage = new Storage({
    exists: async (path: string) => path.endsWith('.gitattributes'),
    readBinary: async () => encode('* text eol=crlf').buffer,
  } as never);
  const repo = new ExistingGit(storage, '.easy-github/tree');
  const prefix = '\uFEFF' + 'a'.repeat(64 * 1024 - 4) + '中文';
  const mixed = encode(prefix + '\nleft\r\nright\r');
  const lf = encode(prefix + '\nleft\nright\r');
  const crlf = encode(prefix + '\r\nleft\r\nright\r');
  assert.deepEqual(await repo.canonical(mixed, 'note.md'), lf);
  assert.deepEqual(await repo.working(mixed, 'note.md'), crlf);
  assert.equal(await repo.canonical(lf, 'note.md'), lf);
  assert.equal(await repo.working(crlf, 'note.md'), crlf);
  for (const binary of [Uint8Array.of(13, 10, 10, 0), Uint8Array.of(13, 10, 10, 0xe2)]) {
    assert.equal(await repo.canonical(binary, 'raw'), binary);
    assert.equal(await repo.working(binary, 'raw'), binary);
  }
});
