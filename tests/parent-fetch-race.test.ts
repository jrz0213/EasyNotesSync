import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { synchronizeParent } from '../src/parent-sync';

test('parent sync only merges its own fetched branch during a concurrent Desktop fetch', async () => {
  const temp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ens-fetch-race-'));
  const remote = path.join(temp, 'remote.git'), repo = path.join(temp, 'repo'), peer = path.join(temp, 'peer');
  const run = async (cwd: string, args: string[], env = {}) =>
    (await promisify(execFile)('git', ['-C', cwd, ...args], { env: { ...process.env, ...env } })).stdout;
  try {
    await run(temp, ['init', '--bare', '-b', 'main', remote]);
    await run(temp, ['clone', remote, peer]);
    await run(peer, ['config','user.name','Test']); await run(peer, ['config','user.email','test@example.invalid']);
    const commit = async (name: string) => {
      await fs.promises.writeFile(path.join(peer, 'vault', name), name);
      await run(peer, ['add', '.']); await run(peer, ['commit', '-m', name]);
    };
    await fs.promises.mkdir(path.join(peer, 'vault'));
    await commit('base.md'); await run(peer, ['push','origin','main']);
    await run(temp,['clone',remote,repo]);
    await run(repo,['-c','user.name=Desktop','-c','user.email=d@example.invalid','commit','--allow-empty','-m','unpublished local version']);
    await run(peer,['checkout','-b','other']); await commit('other.md'); await run(peer,['push','origin','other']);
    await run(peer,['checkout','main']); await commit('main.md'); await run(peer,['push','origin','main']);
    let interleaved = false;
    const git = async (args: string[], env = {}, _progress?: unknown, transferUrl?: string) => {
      if (args.includes('push')) {
        assert.equal(transferUrl, remote);
        await run(repo, ['-c','user.name=Desktop','-c','user.email=d@example.invalid','commit','--allow-empty','-m','next local version']);
      }
      const value = await run(repo,args,env);
      if (args[0] === 'fetch' && !interleaved) {
        assert.ok(args.includes('--no-recurse-submodules'));
        interleaved = true;
        await run(repo,['fetch','origin','refs/heads/other']);
      }
      return value;
    };
    const pushed = await synchronizeParent(git,fs,path,repo,{branch:'main',remote:'origin',remoteBranch:'main',url:remote,prefix:'vault'},
      false,'sync',{name:'Test',email:'test@example.invalid'},() => true,() => {});
    assert.ok(interleaved);
    assert.equal(await run(repo,['rev-parse','HEAD~1^2']), await run(peer,['rev-parse','main']));
    assert.equal(pushed, (await run(remote,['rev-parse','main'])).trim());
    assert.equal((await run(repo,['rev-parse','HEAD^'])).trim(), pushed);
    assert.equal(await run(repo,['for-each-ref','refs/easynotessync']), '');
  } finally { await fs.promises.rm(temp,{recursive:true,force:true}); }
});

test('parent sync rejects a local head change after checking incoming paths', async () => {
  const temp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ens-parent-head-race-'));
  const remote = path.join(temp, 'remote.git'), repo = path.join(temp, 'repo'), peer = path.join(temp, 'peer');
  const run = async (cwd: string, ...args: string[]) => (await promisify(execFile)('git', ['-C', cwd, ...args])).stdout.trim();
  const author = ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid'];
  try {
    await run(temp, 'init', '--bare', '-b', 'main', remote);
    await run(temp, 'clone', remote, peer);
    await fs.promises.mkdir(path.join(peer, 'vault'));
    await fs.promises.writeFile(path.join(peer, 'vault', 'base.md'), 'base');
    await run(peer, 'add', '.'); await run(peer, ...author, 'commit', '-m', 'base'); await run(peer, 'push', 'origin', 'main');
    await run(temp, 'clone', remote, repo);
    await fs.promises.writeFile(path.join(peer, 'vault', 'incoming.md'), 'incoming');
    await run(peer, 'add', '.'); await run(peer, ...author, 'commit', '-m', 'incoming'); await run(peer, 'push', 'origin', 'main');
    const binding = { branch: 'main', remote: 'origin', remoteBranch: 'main', url: remote, prefix: 'vault' };
    const identity = { name: 'Test', email: 'test@example.invalid' };
    const head = await run(repo, 'rev-parse', 'HEAD');
    await assert.rejects(synchronizeParent(args => run(repo, ...args), fs, path, repo, binding, false, 'sync', identity,
      file => file !== 'incoming.md', () => {}), /远端包含当前规则排除的文件.*vault\/incoming\.md/);
    assert.equal(await run(repo, 'rev-parse', 'HEAD'), head);
    assert.equal(fs.existsSync(path.join(repo, 'vault', 'incoming.md')), false);
    let interleaved: string | undefined, merges = 0, pushes = 0;
    const git = async (args: string[]) => {
      if (args.includes('merge')) merges++;
      if (args.includes('push')) pushes++;
      if (args[0] === 'diff' && args.includes('--cached') && !interleaved) {
        await run(repo, ...author, 'commit', '--allow-empty', '-m', 'another client advanced HEAD');
        interleaved = await run(repo, 'rev-parse', 'HEAD');
      }
      return run(repo, ...args);
    };
    await assert.rejects(synchronizeParent(git, fs, path, repo, binding, false, 'sync', identity,
      () => true, () => {}), /本机 Git 分支已变化/);
    assert.ok(interleaved);
    assert.equal(await run(repo, 'rev-parse', 'HEAD'), interleaved);
    assert.equal(fs.existsSync(path.join(repo, 'vault', 'incoming.md')), false);
    assert.deepEqual([merges, pushes], [0, 0]);
    assert.equal(await run(repo, 'for-each-ref', 'refs/easynotessync'), '');
  } finally { await fs.promises.rm(temp, { recursive: true, force: true }); }
});
