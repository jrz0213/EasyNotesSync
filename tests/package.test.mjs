import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

test('plugin packaging refuses to overwrite a version with different files', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'easynotessync-package-'));
  try {
    await fs.mkdir(path.join(root, 'scripts'), { recursive: true });
    await fs.mkdir(path.join(root, 'dist', 'easynotessync'), { recursive: true });
    await fs.copyFile('scripts/package.py', path.join(root, 'scripts', 'package.py'));
    const manifest = JSON.stringify({ id: 'easynotessync', version: '9.9.9' });
    await fs.writeFile(path.join(root, 'manifest.json'), manifest);
    await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({ version: '9.9.9' }));
    await fs.writeFile(path.join(root, 'dist', 'easynotessync', 'manifest.json'), manifest);
    await fs.writeFile(path.join(root, 'dist', 'easynotessync', 'main.js'), 'original');
    await fs.writeFile(path.join(root, 'dist', 'easynotessync', 'styles.css'), 'style');
    const run = () => execFileSync('python', [path.join(root, 'scripts', 'package.py')], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    run(); const output = path.join(root, 'dist', 'easynotessync-9.9.9.zip');
    const original = await fs.readFile(output);
    assert.match(run(), /matches/);
    await fs.writeFile(path.join(root, 'dist', 'easynotessync', 'main.js'), 'changed');
    assert.throws(run, /increase the version/);
    assert.deepEqual(await fs.readFile(output), original);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});
