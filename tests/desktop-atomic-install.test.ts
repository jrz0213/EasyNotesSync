import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { desktopAtomicInstall } from '../src/desktop-atomic-install';

test('desktop atomic install never replaces an existing target', async () => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'easy-atomic-install-'));
  try {
    await fs.promises.writeFile(path.join(root, 'stage'), 'download');
    await fs.promises.writeFile(path.join(root, 'target'), 'local edit');
    const install = desktopAtomicInstall(root, fs, path);
    await install.preflight('stage', 'target');
    assert.deepEqual((await fs.promises.readdir(root)).sort(), ['stage', 'target']);
    await assert.rejects(install('stage', 'target'), { code: 'EEXIST' });
    assert.equal(await fs.promises.readFile(path.join(root, 'target'), 'utf8'), 'local edit');
    await fs.promises.unlink(path.join(root, 'target'));
    await install('stage', 'target');
    await fs.promises.unlink(path.join(root, 'stage'));
    assert.equal(await fs.promises.readFile(path.join(root, 'target'), 'utf8'), 'download');
    await assert.rejects(install('../outside', 'target'), /路径/);
  } finally { await fs.promises.rm(root, { recursive: true, force: true }); }
});

test('unsupported atomic links stop with an actionable error and keep the staged file', async () => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'easy-atomic-unsupported-'));
  try {
    await fs.promises.writeFile(path.join(root, 'stage'), 'download');
    const mocked = { ...fs, promises: { ...fs.promises, link: async () => { throw Object.assign(new Error('cross-device'), { code: 'EXDEV' }); } } } as typeof fs;
    const install = desktopAtomicInstall(root, mocked, path);
    await assert.rejects(install.preflight('stage', 'target'), /不支持安全安装/);
    assert.deepEqual(await fs.promises.readdir(root), ['stage']);
    await assert.rejects(install('stage', 'target'), /不支持安全安装/);
    assert.equal(await fs.promises.readFile(path.join(root, 'stage'), 'utf8'), 'download');
    await assert.rejects(fs.promises.stat(path.join(root, 'target')), { code: 'ENOENT' });
  } finally { await fs.promises.rm(root, { recursive: true, force: true }); }
});

test('desktop atomic install refuses a directory link that escapes the vault', async () => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'easy-atomic-vault-'));
  const outside = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'easy-atomic-outside-'));
  try {
    await fs.promises.writeFile(path.join(root, 'stage'), 'download');
    await fs.promises.symlink(outside, path.join(root, 'linked'), 'junction');
    const install = desktopAtomicInstall(root, fs, path);
    await assert.rejects(install('stage', 'linked/target'), /超出笔记库/);
    await assert.rejects(install.preflight('stage', 'linked/target'), /超出笔记库/);
    assert.deepEqual(await fs.promises.readdir(outside), []);
    assert.equal(await fs.promises.readFile(path.join(root, 'stage'), 'utf8'), 'download');
  } finally {
    await fs.promises.rm(root, { recursive: true, force: true });
    await fs.promises.rm(outside, { recursive: true, force: true });
  }
});
