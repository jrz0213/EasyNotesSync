import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { checkParentRemote, parentIncomingCommits, parentNeedsSync, pushParentHandoff, synchronizeParent, type ParentGit } from '../src/parent-sync';
import { adoptParentHandoff } from '../src/parent-commit';
import { observeGitProgress } from '../src/native-transfer';

test('parent remote refresh and handoff pass the network URL to the Git runner', async () => {
  const url = 'git@github.com:owner/notes.git';
  const binding = { branch: 'main', remote: 'origin', remoteBranch: 'main', url, prefix: 'vault' };
  const head = 'a'.repeat(40), commit = 'b'.repeat(40);
  const transfers: [string, string | undefined][] = [];
  const git: ParentGit = async (args, _env, _progress, transferUrl) => {
    if (args[0] === 'symbolic-ref') return 'main';
    if (args[0] === 'remote') return url;
    if (args[0] === 'rev-parse') return args.includes('HEAD^{commit}') ? head : commit;
    if (args[0] === 'rev-list') return commit + ' ' + head;
    if (args[0] === 'ls-remote') {
      assert.equal(transferUrl, url);
      return head + '\trefs/heads/main';
    }
    assert.ok(args.includes('--progress'));
    transfers.push([args.includes('fetch') ? 'fetch' : 'push', transferUrl]);
    return '';
  };
  assert.equal(await checkParentRemote(git, binding), commit);
  await pushParentHandoff(git, binding, { head, commit });
  assert.deepEqual(transfers, [['fetch', url], ['push', url]]);
});

test('parent handoff push keeps local refs unchanged and rejects a concurrent remote update', async () => {
  const temp = await fs.promises.mkdtemp(path.join(tmpdir(), 'ens-parent-handoff-'));
  const bare = path.join(temp, 'remote.git'), root = path.join(temp, 'work'), peer = path.join(temp, 'peer');
  const run = async (cwd: string, ...args: string[]) => (await promisify(execFile)('git', ['-C', cwd, ...args])).stdout;
  const git = (args: string[]) => run(root, ...args);
  try {
    await run(temp, 'init', '--bare', '-b', 'main', bare);
    await run(temp, 'clone', bare, root);
    await git(['config', 'user.name', 'Tester']); await git(['config', 'user.email', 'test@example.invalid']);
    await fs.promises.writeFile(path.join(root, 'outside.md'), 'base');
    await git(['add', 'outside.md']); await git(['commit', '-m', 'base']); await git(['push', 'origin', 'main']);
    await run(temp, 'clone', bare, peer);
    const head = (await git(['rev-parse', 'HEAD'])).trim();
    for (const location of [root, peer]) {
      await fs.promises.mkdir(path.join(location, 'vault'));
      await fs.promises.writeFile(path.join(location, 'vault/note.md'), 'cloud file');
      await fs.promises.writeFile(path.join(location, 'outside.md'), location === root ? 'sender staged' : 'receiver staged');
      await run(location, 'add', 'outside.md');
    }
    const temporaryIndex = { GIT_INDEX_FILE: path.join(temp, 'handoff-index') };
    const native = (location: string) => (args: string[], env?: { GIT_INDEX_FILE: string }) =>
      promisify(execFile)('git', ['-C', location, ...args], { env: { ...process.env, ...env } }).then(result => result.stdout);
    await native(root)(['read-tree', head], temporaryIndex);
    await native(root)(['add', 'vault/note.md'], temporaryIndex);
    const tree = (await native(root)(['write-tree'], temporaryIndex)).trim();
    const commit = (await git(['commit-tree', tree, '-p', head, '-m', 'handoff'])).trim();
    const originalTree = (await git(['rev-parse', 'HEAD^{tree}'])).trim();
    const other = (await git(['commit-tree', originalTree, '-p', head, '-m', 'other'])).trim();
    const binding = { branch: 'main', remote: 'origin', remoteBranch: 'main', url: bare, prefix: 'vault' };
    await assert.rejects(pushParentHandoff(git, binding, { head, commit }, async () => {
      await git(['push', 'origin', other + ':refs/heads/main']);
    }), { code: 'CLOUD_GIT_BASE_CHANGED' });
    assert.equal((await run(bare, 'rev-parse', 'main')).trim(), other);
    await assert.rejects(pushParentHandoff(git, binding, { head, commit }), /远程 Git 分支已变化/);
    await git(['push', '--force', 'origin', head + ':refs/heads/main']);
    let verified = 0;
    await pushParentHandoff(git, binding, { head, commit }, async () => { verified++; });
    await pushParentHandoff(git, binding, { head, commit }, async () => { verified++; });
    assert.equal(verified, 1);
    assert.equal((await run(bare, 'rev-parse', 'main')).trim(), commit);
    assert.equal((await git(['rev-parse', 'HEAD'])).trim(), head);
    assert.deepEqual(await parentIncomingCommits(native(peer), binding), [commit]);
    for (const location of [root, peer]) {
      assert.equal(await checkParentRemote(native(location), binding), commit);
      await adoptParentHandoff(native(location), fs, path, location, 'refs/heads/main', 'vault/note.md', head, commit,
        async () => assert.equal(await fs.promises.readFile(path.join(location, 'vault/note.md'), 'utf8'), 'cloud file'));
      assert.equal((await run(location, 'rev-parse', 'HEAD')).trim(), commit);
      assert.equal(await run(location, 'show', ':outside.md'), location === root ? 'sender staged' : 'receiver staged');
      assert.equal(await fs.promises.readFile(path.join(location, 'vault/note.md'), 'utf8'), 'cloud file');
    }
    assert.deepEqual(await parentIncomingCommits(native(peer), binding), []);
    await native(root)(['read-tree', commit], temporaryIndex);
    await native(root)(['rm', '--cached', 'vault/note.md'], temporaryIndex);
    const removalTree = (await native(root)(['write-tree'], temporaryIndex)).trim();
    const removal = (await git(['commit-tree', removalTree, '-p', commit, '-m', 'move to cloud'])).trim();
    const note = path.join(root, 'vault/note.md');
    await fs.promises.writeFile(note, 'staged edit');
    await git(['add', 'vault/note.md']);
    const untrack = () => adoptParentHandoff(native(root), fs, path, root, 'refs/heads/main', 'vault/note.md',
      commit, removal, async () => {}, 'remove');
    await assert.rejects(untrack(), /已有暂存内容/);
    assert.equal(await git(['show', ':vault/note.md']), 'staged edit');
    await git(['restore', '--staged', 'vault/note.md']);
    await untrack();
    assert.equal((await git(['rev-parse', 'HEAD'])).trim(), removal);
    assert.equal(await git(['ls-files', 'vault/note.md']), '');
    assert.equal(await fs.promises.readFile(note, 'utf8'), 'staged edit');
    assert.equal(await git(['show', ':outside.md']), 'sender staged');
  } finally { await fs.promises.rm(temp, { recursive: true, force: true }); }
});

for (const whole of [false, true]) test('parent fetch, commit and push preserve partially staged files, whole=' + whole, async () => {
  const temp = await fs.promises.mkdtemp(path.join(tmpdir(), 'ens-parent-'));
  const root = path.join(temp,'work'), bare = path.join(temp,'remote.git');
  const run = async (cwd: string, ...args: string[]) => (await promisify(execFile)('git',['-C',cwd,...args])).stdout;
  const pushes: string[][] = [];
  const metadataCalls: string[][] = [];
  const git = (args: string[], env?: { GIT_INDEX_FILE: string }) => { if (args.includes('push')) pushes.push(args); if (args.includes('ls-tree') || args.includes('cat-file')) metadataCalls.push(args); return env ? promisify(execFile)('git',['-C',root,...args],{env:{...process.env,...env}}).then(result => result.stdout) : run(root,...args); };
  try {
    await run(temp,'init','--bare','-b','main',bare); await run(temp,'clone',bare,root);
    await git(['config','user.name','Tester']); await git(['config','user.email','test@example.invalid']);
    await fs.promises.mkdir(path.join(root,'vault'));
    const put = (file: string, value: string) => fs.promises.writeFile(path.join(root,file), value);
    await put('vault/edit.md','base'); await put('outside.txt','base'); await git(['add','.']); await git(['commit','-m','base']); await git(['push','origin','main']);
    const url = pathToFileURL(bare).href;
    await git(['remote', 'set-url', 'origin', url]);
    const precheckBinding = { branch: 'main', remote: 'origin', remoteBranch: 'main', url, prefix: 'vault' };
    const precheck = (binding = precheckBinding) => parentNeedsSync(git, fs, path, root, binding, whole, name => name.endsWith('.md'));
    assert.equal((await precheck()).changed, false);
    const changeRemoteDuringCheck: ParentGit = async args => {
      const result = await git(args);
      if (args[0] === 'ls-remote') await git(['remote', 'set-url', 'origin', bare]);
      return result;
    };
    await assert.rejects(parentNeedsSync(changeRemoteDuringCheck, fs, path, root, precheckBinding, whole, () => true), /重新接入/);
    await git(['remote', 'set-url', 'origin', url]);
    const beforeExternalCommit = (await git(['rev-parse', 'HEAD'])).trim();
    const commitDuringCheck: ParentGit = async args => {
      const result = await git(args);
      if (args[0] === 'ls-remote') await git(['commit', '--allow-empty', '-m', 'external commit']);
      return result;
    };
    assert.equal((await parentNeedsSync(commitDuringCheck, fs, path, root, precheckBinding, whole, () => true)).changed, true);
    await git(['update-ref', 'HEAD', beforeExternalCommit]);
    await put('vault/manual.bin', 'manual file');
    assert.equal((await precheck()).changed, false);
    await fs.promises.unlink(path.join(root, 'vault/manual.bin'));
    const vanished = (args: string[]) => args.includes('status') ? Promise.resolve('?? vault/moved.md\0') : git(args);
    assert.equal((await parentNeedsSync(vanished, fs, path, root, precheckBinding, whole, () => true)).changed, false);
    await put('vault/edit.md', 'staged only');
    await git(['add', 'vault/edit.md']);
    assert.equal((await precheck()).changed, false);
    assert.equal((await git(['show', ':vault/edit.md'])).trim(), 'staged only');
    await git(['restore', '--staged', 'vault/edit.md']);
    await put('vault/edit.md', 'base');
    await put('outside.txt', 'outside edited');
    assert.equal((await precheck()).changed, whole);
    await put('outside.txt', 'base');
    await put('vault/edit.md', 'vault edited');
    assert.equal((await precheck()).changed, true);
    await put('vault/edit.md', 'base');
    const peer = path.join(temp,'peer'); await run(temp,'clone',bare,peer);
    await fs.promises.writeFile(path.join(peer,'vault','incoming.md'),'from peer');
    await fs.promises.writeFile(path.join(peer,'vault','another note.md'),'second');
    await run(peer,'add','.'); await run(peer,'-c','user.name=Peer','-c','user.email=p@example.invalid','commit','-m','incoming'); await run(peer,'push');
    const binding = precheckBinding;
    const oldHead = await git(['rev-parse','HEAD']);
    const oldTracking = await git(['rev-parse', 'refs/remotes/origin/main']);
    assert.equal((await precheck(binding)).changed, true);
    assert.equal(await git(['rev-parse', 'refs/remotes/origin/main']), oldTracking);
    assert.equal(await git(['rev-parse', 'HEAD']), oldHead);
    assert.equal(fs.existsSync(path.join(root, 'vault/incoming.md')), false);
    await assert.rejects(precheck({ ...binding, branch: 'another' }), /重新接入/);
    const previouslyFetched = (await run(peer,'rev-parse','HEAD')).trim();
    assert.equal(await checkParentRemote(git, binding), previouslyFetched);
    const examined: string[][] = [];
    assert.equal(await checkParentRemote(async args => { examined.push(args); return git(args); }, binding, true), previouslyFetched);
    assert.ok(examined.some(args => args[0] === 'ls-remote'));
    assert.ok(examined.every(args => args[0] !== 'fetch'));
    assert.equal(await git(['rev-parse','HEAD']), oldHead);
    assert.equal(fs.existsSync(path.join(root,'vault/incoming.md')), false);
    await assert.rejects(checkParentRemote(git, { ...binding, branch: 'another' }), /重新接入/);
    await run(peer, '-c', 'user.name=Peer', '-c', 'user.email=p@example.invalid', 'commit', '--allow-empty', '-m', 'after precheck');
    await run(peer, 'push');
    const skipped: string[] = [];
    const received: string[][] = [];
    const transfers: string[] = [];
    const phases: string[] = [];
    const sync = () => synchronizeParent(git,fs,path,root,binding,whole,'sync',{name:'Test',email:'t@example.invalid'},p=>p.endsWith('.md'),p=>skipped.push(p), whole ? 2 : undefined,
      async (fetched, incoming) => { if (incoming.length) received.push([fetched, ...incoming]); },
      async (direction, args, verify) => {
        await verify();
        assert.ok(args.includes('--progress'));
        transfers.push(direction);
        if (direction === 'upload') pushes.push(args);
        await new Promise<void>((resolve, reject) => {
          const gitProcess = execFile('git', ['-C', root, ...args], { env: { ...process.env, LC_ALL: 'C' } },
            error => error ? reject(error) : void waitForProgress().then(resolve));
          const waitForProgress = observeGitProgress(gitProcess.stderr, async event => {
            phases.push(direction + ':' + event.phase);
          });
        });
      });
    const bisectLog = path.join(root, '.git', 'BISECT_LOG');
    await fs.promises.writeFile(bisectLog, 'bisect start\n');
    await assert.rejects(sync(), /请在 GitHub Desktop 中完成当前操作/);
    assert.deepEqual(transfers, []);
    await fs.promises.unlink(bisectLog);
    const beforePull = pushes.length;
    await sync();
    assert.deepEqual(transfers, ['download']);
    assert.ok(phases.some(phase => phase.startsWith('download:')));
    const peerHead = (await run(peer, 'rev-parse', 'HEAD')).trim();
    assert.deepEqual(received[0], [peerHead, previouslyFetched, peerHead]);
    assert.equal(pushes.length, beforePull);
    assert.equal(metadataCalls.length, 1);
    assert.equal(await fs.promises.readFile(path.join(root,'vault/incoming.md'),'utf8'),'from peer');
    assert.equal((await precheck(binding)).changed, false);
    await put('vault/edit.md','staged'); await git(['add','vault/edit.md']); await put('vault/edit.md','working');
    await put('vault/new.md','new'); await put('vault/ignored.bin','ignored'); await put('outside.txt','modified');
    await sync();
    assert.deepEqual(transfers, ['download', 'upload']);
    assert.deepEqual(pushes.at(-1)?.slice(0, 3), ['-c', 'pack.threads=' + (whole ? 2 : 4), 'push']);
    assert.ok(phases.includes('upload:Writing objects'));
    assert.equal((await run(bare,'show','main:vault/new.md')).trim(),'new');
    assert.equal((await run(bare,'show','main:outside.txt')).trim(),whole?'modified':'base');
    assert.equal((await git(['show',':vault/edit.md'])).trim(),'staged');
    assert.equal((await run(bare,'show','main:vault/edit.md')).trim(),'base');
    assert.deepEqual(skipped,['vault/edit.md']); assert.equal(await fs.promises.readFile(path.join(root,'vault/edit.md'),'utf8'),'working');
    await assert.rejects(run(bare,'show','main:vault/ignored.bin'));
    const secondRemote = path.join(temp, 'second.git');
    await run(temp, 'init', '--bare', '-b', 'main', secondRemote);
    await git(['remote', 'set-url', '--add', '--push', 'origin', bare]);
    await git(['remote', 'set-url', '--add', '--push', 'origin', secondRemote]);
    const pushesBefore = pushes.length;
    await assert.rejects(sync(), /推送地址/);
    assert.equal(pushes.length, pushesBefore);
    assert.equal(await run(secondRemote, 'for-each-ref'), '');
  } finally { await fs.promises.rm(temp,{recursive:true,force:true}); }
});
