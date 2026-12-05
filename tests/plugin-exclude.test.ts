import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { protectPluginDirectory } from '../src/plugin-exclude';

test('startup exclusion is scoped to the installed folder and untracking preserves local files', async () => {
  const root = await fs.promises.mkdtemp(path.join(tmpdir(), 'ens-exclude-'));
  try {
    const vault = path.join(root, 'notes [1]');
    const dir = '.obsidian/plugins/EasyNotesSync';
    const legacy = '.obsidian/plugins/easy-github';
    const installed = path.join(vault, dir);
    const previousInstall = path.join(vault, legacy);
    await fs.promises.mkdir(installed, {recursive: true});
    await fs.promises.mkdir(previousInstall, {recursive: true});
    const git = async (args: string[]) => (await promisify(execFile)('git', ['-C', vault, ...args])).stdout;
    await git(['init', root]);
    await fs.promises.writeFile(path.join(installed, 'main.js'), 'local');
    await fs.promises.writeFile(path.join(previousInstall, 'main.js'), 'legacy');
    await git(['add', '--', dir, legacy]);
    const protection = await protectPluginDirectory(fs, path, git, dir, legacy);
    assert.equal(protection.tracked, true);
    const exclude = path.join(root, '.git/info/exclude');
    const rules = await fs.promises.readFile(exclude, 'utf8');
    await protectPluginDirectory(fs, path, git, dir, legacy);
    assert.equal(await fs.promises.readFile(exclude, 'utf8'), rules);
    await git(['config', 'core.ignorecase', 'true']);
    const renamed = await protectPluginDirectory(fs, path, git, dir.toLowerCase(), legacy);
    assert.equal(renamed.tracked, true);
    await renamed.untrack();
    assert.equal((await protectPluginDirectory(fs, path, git, dir, legacy)).tracked, false);
    assert.equal(await fs.promises.readFile(path.join(installed, 'main.js'), 'utf8'), 'local');
    assert.equal(await fs.promises.readFile(path.join(previousInstall, 'main.js'), 'utf8'), 'legacy');
    assert.equal(await git(['status', '--porcelain']), '');
    await git(['init']);
    await git(['add', '--', dir, legacy]);
    await assert.rejects(renamed.untrack(), /仓库已变化/);
    assert.equal((await git(['ls-files', '--', dir, legacy])).trim().split(/\r?\n/).length, 2);
  } finally { await fs.promises.rm(root, {recursive: true, force: true}); }
});

test('startup protection detects a nested plugin Git repository and preserves its staged state', async () => {
  const root = await fs.promises.mkdtemp(path.join(tmpdir(), 'ens-exclude-gitlink-'));
  const directory = '.obsidian/plugins/easynotessync';
  const install = path.join(root, directory);
  const git = async (cwd: string, args: string[]) => (await promisify(execFile)('git', ['-C', cwd, ...args])).stdout;
  try {
    await fs.promises.mkdir(install, { recursive: true });
    await git(root, ['init']);
    await git(install, ['init']);
    await fs.promises.writeFile(path.join(install, 'main.js'), 'plugin checkout');
    await git(install, ['add', 'main.js']);
    await git(install, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'plugin']);
    const revision = (await git(install, ['rev-parse', 'HEAD'])).trim();
    await git(install, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'local update']);
    const localRevision = (await git(install, ['rev-parse', 'HEAD'])).trim();
    await git(root, ['update-index', '--add', '--cacheinfo', `160000,${revision},${directory}`]);
    const protection = await protectPluginDirectory(fs, path, args => git(root, args), directory);
    assert.equal(protection.tracked, true);
    await assert.rejects(protection.untrack(), { code: 1 });
    assert.match(await git(root, ['ls-files', '--stage', '--', directory]), new RegExp(`^160000 ${revision} `));
    await git(root, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'tracked plugin']);
    await protection.untrack();
    assert.equal(await git(root, ['ls-files', '--', directory]), '');
    assert.equal((await git(install, ['rev-parse', 'HEAD'])).trim(), localRevision);
    assert.equal(await fs.promises.readFile(path.join(install, 'main.js'), 'utf8'), 'plugin checkout');
  } finally { await fs.promises.rm(root, { recursive: true, force: true }); }
});
