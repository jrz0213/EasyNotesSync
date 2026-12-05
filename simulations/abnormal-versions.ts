import * as fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { FolderDrive, type Drive } from './cloud-sync';
import { compareVersions, choose, hash, type Version, type Comparison } from './version-conflicts';

const root = path.resolve('.runtime-check', `abnormal-versions-${Date.now()}`);
const text = (value: string) => Buffer.from(value);
const initial = 'first\n\nmiddle\n\nlast\n';
function version(revision: string, files: Record<string, string | Buffer>, overrides: Partial<Version> = {}): Version {
  return { account: 'account-A', library: 'notes-1', epoch: 'initial', revision, schema: 1,
    files: Object.fromEntries(Object.entries(files).map(([name, value]) => [name, Buffer.from(value)])), ...overrides };
}
async function upload(drive: Drive, value: Version) {
  const files: Record<string, string> = {};
  for (const [name, bytes] of Object.entries(value.files)) {
    const key = `objects/${hash(bytes)}`; await drive.upload(key, bytes); files[name] = key;
  }
  const name = `versions/${value.revision}.json`;
  await drive.upload(name, Buffer.from(JSON.stringify({ ...value, files }))); return name;
}
async function download(drive: Drive, name: string): Promise<Version> {
  const saved = JSON.parse((await drive.download(name)).toString());
  const files: Record<string, Buffer> = {};
  for (const [name, key] of Object.entries(saved.files as Record<string, string>)) {
    const bytes = await drive.download(key);
    if (key !== `objects/${hash(bytes)}`) throw new Error('远程内容校验失败，暂停下载并重试');
    files[name] = bytes;
  }
  return { ...saved, files };
}
async function saveResult(plan: Comparison, terminal: string, confirmBoundaries = false) {
  if (plan.blocked.length) throw new Error(plan.blocked.join('；'));
  if (plan.boundary.length && !confirmBoundaries) throw new Error('需要确认账号、笔记库或整理基准');
  if (plan.conflicts.length) throw new Error('请选择需要保存的版本');
  const existing = path.join(terminal, 'files');
  const backup = path.join(terminal, '.sim', 'recovery', randomUUID());
  await fs.mkdir(path.dirname(backup), { recursive: true });
  await fs.cp(existing, backup, { recursive: true });
  // Test fixtures contain flat note names. Validate before touching local files.
  for (const name of Object.keys(plan.files)) if (name.includes('/') || name.includes('\\') || name === '..') throw new Error('测试保存器仅接受平铺文件');
  for (const name of await fs.readdir(existing)) await fs.unlink(path.join(existing, name));
  for (const [name, bytes] of Object.entries(plan.files)) await fs.writeFile(path.join(existing, name), bytes);
  await fs.writeFile(path.join(terminal, '.sim', 'saved-baseline.json'), JSON.stringify({ account: plan.remote.account,
    library: plan.remote.library, epoch: plan.remote.epoch, revision: plan.remote.revision }));
}

async function main() {
  await fs.mkdir(root, { recursive: true });
  const cloudA = new FolderDrive(path.join(root, 'cloud-account-A'));
  const cloudB = new FolderDrive(path.join(root, 'cloud-account-B'));
  const terminals = Array.from({ length: 5 }, (_, i) => path.join(root, `terminal-${i + 1}`));
  for (const terminal of terminals) {
    await fs.mkdir(path.join(terminal, 'files'), { recursive: true });
    await fs.writeFile(path.join(terminal, 'files', 'original.md'), '覆盖前保留的本地内容');
  }
  const results: string[] = [];
  const previews: string[] = ['# 异常版本待选择清单', '', '以下为模拟冲突预览，验证选择保存后仍保留原内容恢复副本。', ''];
  const pass = (name: string) => { results.push(name); console.log('PASS ' + name); };
  const preview = async (name: string, plan: Comparison) => {
    previews.push(`## ${name}`, '', `本机 ${plan.local.account} / ${plan.local.revision} / ${plan.local.epoch}`, '',
      `云端 ${plan.remote.account} / ${plan.remote.revision} / ${plan.remote.epoch}`, '');
    for (const notice of [...plan.boundary, ...plan.blocked]) previews.push('- ' + notice);
    for (const item of plan.conflicts) {
      previews.push('', `### ${item.path}`, '', item.reason, '', `可选操作：${item.choices.join('、')}`, '',
        '本机内容', '', '```text', item.local === null ? '（已删除）' : item.local.toString(), '```', '',
        '云端内容', '', '```text', item.remote === null ? '（已删除）' : item.remote.toString(), '```', '');
    }
    await fs.writeFile(path.join(root, 'choices.md'), previews.join('\n'));
  };
  const base = version('V10', { 'note.md': initial });
  const remote = version('V12', { 'note.md': 'first\n\nmiddle\n\nB last\n' });
  const key = await upload(cloudA, remote);
  const fetched = await download(cloudA, key);
  let plan = compareVersions(version('V11', { 'note.md': 'A first\n\nmiddle\n\nlast\n' }), fetched, base);
  assert.equal(plan.conflicts.length, 0); assert.equal(plan.files['note.md'].toString(), 'A first\n\nmiddle\n\nB last\n');
  await saveResult(plan, terminals[0]); pass('基准版本不同但存在共同祖先，不同段落自动合并并保存');

  for (const choice of ['保留本机', '保留云端', '保留两份', '编辑后保存']) {
    plan = compareVersions(version('A-overlap', { 'note.md': '本机修改' }), version('B-overlap', { 'note.md': '云端修改' }), base);
    await preview('重叠修改 — ' + choice, plan);
    await assert.rejects(saveResult(plan, terminals[1]), /请选择/);
    choose(plan, 'note.md', choice, text('本机修改'), text('云端修改'), text('手动整理后的内容'));
    await saveResult(plan, terminals[1]);
    const expected = choice === '保留云端' ? '云端修改' : choice === '编辑后保存' ? '手动整理后的内容' : '本机修改';
    assert.equal(await fs.readFile(path.join(terminals[1], 'files/note.md'), 'utf8'), expected);
    if (choice === '保留两份') assert.equal(await fs.readFile(path.join(terminals[1], 'files/note.md.remote'), 'utf8'), '云端修改');
    pass('重叠冲突 — ' + choice + '，选择前阻止保存，选择后校验结果');
  }
  await assert.rejects(download(cloudA, 'versions/nonexistent-base.json'), /ENOENT/);
  plan = compareVersions(version('old-offline', { 'note.md': '旧基准本机修改' }), fetched, null);
  assert.equal(plan.conflicts[0].reason, '共同基准缺失'); await preview('历史已缺失', plan);
  choose(plan, 'note.md', '保留两份', text('旧基准本机修改'), fetched.files['note.md']);
  await saveResult(plan, terminals[2]); pass('共同基准丢失，列出双方版本，保留两份后保存');

  const secondAccount = version('account-B-version', { 'note.md': '另一个账号的数据' }, { account: 'account-B' });
  const remoteB = await download(cloudB, await upload(cloudB, secondAccount));
  plan = compareVersions(version('account-A-version', { 'note.md': '本账号本机数据' }), remoteB, null);
  await preview('不同账号', plan); assert.ok(plan.boundary.some(item => item.includes('账号')));
  choose(plan, 'note.md', '保留云端', text('本账号本机数据'), text('另一个账号的数据'));
  await assert.rejects(saveResult(plan, terminals[3]), /需要确认/);
  await saveResult(plan, terminals[3], true);
  assert.equal(await fs.readFile(path.join(terminals[3], 'files/note.md'), 'utf8'), '另一个账号的数据');
  pass('不同账号连接同一终端，先确认账号切换，再选择文件版本');

  plan = compareVersions(version('library-A', { 'note.md': '库A' }), version('library-B', { 'note.md': '库B' }, { library: 'notes-2' }), base);
  assert.ok(plan.boundary.some(item => item.includes('笔记库'))); await preview('不同笔记库', plan);
  await assert.rejects(saveResult(plan, terminals[4]), /需要确认/); pass('笔记库编号不一致，阻止自动混合并列出确认项');

  for (const pair of [['initial', 'reset-A'], ['reset-A', 'reset-B']]) {
    plan = compareVersions(version('offline', { 'note.md': '离线未提交内容' }, { epoch: pair[0] }),
      version('organized', { 'note.md': '整理后的内容' }, { epoch: pair[1] }), base);
    await preview('整理基准不同 ' + pair.join(' / '), plan);
    assert.ok(plan.boundary.some(item => item.includes('整理')));
    choose(plan, 'note.md', '编辑后保存', text('离线未提交内容'), text('整理后的内容'), text('用户确认的新基准结果'));
    await saveResult(plan, terminals[4], true);
    assert.equal(await fs.readFile(path.join(terminals[4], 'files/note.md'), 'utf8'), '用户确认的新基准结果');
    pass('整理代次分叉 ' + pair.join(' / ') + '，明确选择并保存新基准');
  }
  for (const localDeleted of [true, false]) {
    const a = version('delete-side', localDeleted ? {} : { 'note.md': '本机新修改' });
    const b = version('edit-side', localDeleted ? { 'note.md': '云端新修改' } : {});
    plan = compareVersions(a, b, base); await preview(localDeleted ? '本机删除 / 云端修改' : '本机修改 / 云端删除', plan);
    assert.equal(plan.conflicts[0].reason, '删除与修改冲突');
    choose(plan, 'note.md', localDeleted ? '保留云端' : '保留本机', a.files['note.md'] ?? null, b.files['note.md'] ?? null);
    await saveResult(plan, terminals[4]); assert.ok(await fs.readFile(path.join(terminals[4], 'files/note.md')));
    pass(localDeleted ? '本机删除与云端修改，选择保留修改' : '云端删除与本机修改，选择保留修改');
  }
  plan = compareVersions(version('local-new', { 'new.md': 'new A' }), version('remote-new', { 'new.md': 'new B' }), version('empty', {}));
  assert.equal(plan.conflicts[0].reason, '同名新增内容不同'); await preview('同名新增', plan); pass('同名新增不同内容，列出双版本');
  plan = compareVersions(version('binary-A', { 'image.bin': Buffer.from([0, 1]) }), version('binary-B', { 'image.bin': Buffer.from([0, 2]) }), version('binary-base', { 'image.bin': Buffer.from([0, 0]) }));
  assert.equal(plan.conflicts[0].reason, '二进制附件双方修改'); await preview('附件版本分叉', plan); pass('附件双方修改，提供本机、云端、两份选择');
  plan = compareVersions(version('stale-A', { 'note.md': 'A' }), version('stale-B', { 'note.md': 'B' }), base);
  assert.throws(() => choose(plan, 'note.md', '保留云端', text('A再次修改'), text('B')), /版本发生变化/);
  assert.throws(() => choose(plan, 'note.md', '保留本机', text('A'), text('B再次修改')), /版本发生变化/);
  pass('选择前任意一端再次变化，拒绝应用旧预览');
  plan = compareVersions(version('old-plugin', {}), version('new-format', {}, { schema: 2 }), null);
  await preview('插件版本过旧', plan); await assert.rejects(saveResult(plan, terminals[0]), /格式版本/);
  pass('同步格式不兼容，要求更新插件后处理');
  const damaged: Drive = { list: cloudA.list.bind(cloudA), upload: cloudA.upload.bind(cloudA), move: cloudA.move.bind(cloudA),
    download: async name => name.startsWith('objects/') ? text('损坏的网络响应') : cloudA.download(name) };
  await assert.rejects(download(damaged, key), /校验失败/); pass('下载内容损坏，阻止应用并要求重试');
  for (const [name, files] of [
    ['大小写冲突', { 'Note.md': 'A', 'note.md': 'B' }],
    ['路径穿越', { '../escape.md': 'bad' }],
    ['文件目录冲突', { 'folder': 'A', 'folder/note.md': 'B' }],
  ] as const) {
    plan = compareVersions(version('path-local', files), version('path-remote', files), null);
    assert.ok(plan.blocked.length); await preview(name, plan); await assert.rejects(saveResult(plan, terminals[0])); pass(name + '，要求修正路径后同步');
  }
  await fs.writeFile(path.join(root, 'report.md'), '# 异常版本模拟结果\n\n' + results.map(item => '- 通过：' + item).join('\n')
    + '\n\n选择预览见 choices.md。使用两个账号的模拟网盘和五个终端目录。所有覆盖前保存恢复副本。\n\n边界：版本比较与保存原型，尚未接入前一版 Terminal 的自动同步循环、Obsidian 冲突界面或真实网盘。整理快照由测试预置，未实现完整整理发布协议。\n');
  console.log(`SCENARIOS ${results.length}\nRESULT ${root}`);
}
main().catch(error => { console.error(error); process.exitCode = 1; });
