import * as fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { FolderDrive, Terminal, publishBootstrap } from './cloud-sync';
import { TransferList, renderUploads } from './transfer-list';

async function main() {
  const root = path.resolve('.runtime-check', `switching-uploads-${Date.now()}`);
  await fs.mkdir(root, { recursive: true });
  const rawA = new FolderDrive(path.join(root, 'cloud-account-A'));
  const rawB = new FolderDrive(path.join(root, 'cloud-account-B'));
  const recordA = path.join(root, 'upload-list-A.json'); const recordB = path.join(root, 'upload-list-B.json');
  const cloudA = new TransferList(rawA, '网盘 A', recordA);
  let cloudB = new TransferList(rawB, '网盘 B', recordB);
  const config = { schemaVersion: 1, intervalMinutes: 30, rules: [{ name: '全部文件', pattern: '', channel: 'cloud' }] };
  await publishBootstrap(rawA, path.resolve('dist/easynotessync'), config);
  await publishBootstrap(rawB, path.resolve('dist/easynotessync'), config);
  const deviceRoot = path.join(root, 'terminal-1'); await fs.mkdir(deviceRoot);
  const otherRoot = path.join(root, 'terminal-2'); await fs.mkdir(otherRoot);
  const a = new Terminal(deviceRoot, 'device-1', cloudA, 'account-A-folder-1');
  let b = new Terminal(deviceRoot, 'device-1', cloudB, 'account-B-folder-1');
  const otherA = new Terminal(otherRoot, 'device-2', rawA, 'account-A-folder-1');
  const results: string[] = [];
  const pass = (value: string) => { results.push(value); console.log('PASS ' + value); };
  await a.bind(false); await a.edit('note.md', 'first\n\nmiddle\n\nlast\n'); await a.sync();
  await otherA.bind(false);
  await b.bind(false);
  assert.ok((await rawB.list('changes')).length > 0);
  assert.ok((await rawA.list('changes')).length > 0);
  pass('A 切换到空 B，迁移当前文件并分别保存两个连接的同步基准');
  await b.edit('note.md', 'first\n\nmiddle\n\nB last\n'); await b.sync();
  await otherA.edit('note.md', 'A first\n\nmiddle\n\nlast\n'); await otherA.sync();
  await a.sync();
  assert.equal(await a.text('note.md'), 'A first\n\nmiddle\n\nB last\n');
  await otherA.sync(); assert.equal(await otherA.text('note.md'), await a.text('note.md'));
  await b.sync();
  pass('B 使用期间 A 被其他终端修改，切回 A 后基于 A 的旧基准自动合并');
  await b.edit('note.md', 'B overlapping\n'); await b.sync();
  await otherA.edit('note.md', 'A overlapping\n'); await otherA.sync();
  await a.sync(); assert.equal((await a.conflicts()).length, 1);
  await a.resolve('note.md', '选择保存的结果\n'); await a.sync(); await otherA.sync();
  assert.equal(await otherA.text('note.md'), '选择保存的结果\n'); await b.sync();
  pass('切回后同段修改产生冲突，选择保存后两连接接收合并结果');
  await a.sync(); await b.sync();
  const count = cloudA.rows.length + cloudB.rows.length;
  for (let i = 0; i < 3; i++) { await a.sync(); await b.sync(); }
  assert.equal(cloudA.rows.length + cloudB.rows.length, count);
  pass('连续三轮 A/B 切换，无修改时跳过文件上传');

  await b.edit('失败后重试.txt', '文件内容'); cloudB.failFile = '失败后重试.txt';
  await assert.rejects(b.sync(), /网络中断/);
  const failed = cloudB.rows.find(row => row.file === '失败后重试.txt')!;
  assert.equal(failed.status, '失败待重试'); assert.ok(failed.error);
  await renderUploads(path.join(root, 'upload-list-failed.html'), [...cloudA.rows, ...cloudB.rows]);
  await a.sync();
  const reloadedB = new TransferList(rawB, '网盘 B', recordB); await reloadedB.load();
  const restartedB = new Terminal(deviceRoot, 'device-1', reloadedB, 'account-B-folder-1');
  await restartedB.sync();
  const retried = reloadedB.rows.find(row => row.id === failed.id)!;
  assert.equal(retried.attempts, 2); assert.equal(retried.status, '完成'); assert.equal(retried.progress, 100);
  cloudB = reloadedB; b = restartedB;
  pass('上传列表显示失败原因；切到 A 后重新进入 B，重启恢复原任务并重试');

  await b.edit('pending.txt', 'pending'); rawB.failNextManifest = true;
  await assert.rejects(b.sync(), /interruption/);
  const stateBFile = path.join(deviceRoot, '.sim/connections/account-B-folder-1/state.json');
  const pending = JSON.parse(await fs.readFile(stateBFile, 'utf8')).pending;
  assert.ok(pending);
  await a.sync();
  assert.equal(JSON.parse(await fs.readFile(stateBFile, 'utf8')).pending.id, pending.id);
  const aRecords = await rawA.list('changes'); assert.ok(!aRecords.some(name => name.includes(pending.id)));
  await b.sync(); assert.equal(JSON.parse(await fs.readFile(stateBFile, 'utf8')).pending, undefined);
  pass('B 清单发布中断后切换 A，B 的待发布任务留在原连接，返回 B 后继续');

  const git = (...args: string[]) => execFileSync('git', ['-C', deviceRoot, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '--initial-branch=main'); git('config', 'user.name', 'Simulation'); git('config', 'user.email', 'simulation@example.invalid');
  await fs.writeFile(path.join(deviceRoot, '.gitignore'), '.sim/\n.obsidian/\n');
  git('add', '.gitignore', 'note.md'); git('commit', '-m', '网盘文件迁入 Git');
  const originalHead = git('rev-parse', 'HEAD').trim();
  assert.equal(git('show', 'HEAD:note.md'), await a.text('note.md'));
  pass('网盘转 Git，完整本地文件写入真实 Git 提交');
  await a.edit('note.md', 'Git 中修改的内容\n'); git('add', 'note.md'); git('commit', '-m', 'Git 内容更新');
  await a.sync(); await otherA.sync(); assert.equal(await otherA.text('note.md'), 'Git 中修改的内容\n');
  git('rm', '--cached', 'note.md');
  await fs.appendFile(path.join(deviceRoot, '.gitignore'), '/note.md\n');
  git('add', '.gitignore'); git('commit', '-m', '校验网盘副本后停止 Git 跟踪');
  assert.equal(git('ls-files', '--', 'note.md').trim(), '');
  assert.equal(git('show', `${originalHead}:note.md`), '选择保存的结果\n');
  assert.equal(await a.text('note.md'), 'Git 中修改的内容\n');
  pass('Git 转网盘，上传校验后停止跟踪，本地文件及旧 Git 历史可读取');
  await a.edit('note.md', '网盘后续编辑\n'); await a.sync(); await otherA.sync();
  assert.equal(git('status', '--porcelain', '--', 'note.md').trim(), '');
  assert.equal(await otherA.text('note.md'), '网盘后续编辑\n');
  pass('迁移后的网盘修改继续同步，Git 忽略规则生效');

  const allRows = [...cloudA.rows, ...cloudB.rows];
  assert.ok(allRows.every(row => row.status === '完成'));
  await renderUploads(path.join(root, 'upload-list-completed.html'), allRows);
  await fs.writeFile(path.join(root, 'report.md'), '# 连接切换与上传列表模拟\n\n'
    + results.map(value => '- 通过：' + value).join('\n')
    + '\n\n上传列表包含文件名、连接、大小、进度、状态、失败原因、尝试次数。失败和完成快照分别见 HTML 文件。\n\n边界：列表进度为模拟状态，未进行真实分片或网络速度测量；未接入 Obsidian 原生页面。Git 迁移使用真实本地 Git 提交，尚未覆盖 LFS 迁移和真实远程推送。连接切换覆盖失败或已暂停任务，未实现正在传输时的取消协议。\n');
  console.log(`SCENARIOS ${results.length}\nRESULT ${root}`);
}
main().catch(error => { console.error(error); process.exitCode = 1; });
