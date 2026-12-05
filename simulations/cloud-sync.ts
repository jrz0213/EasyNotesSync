import * as fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { mergeText, textFile } from '../src/merge';

const encode = (value: unknown) => Buffer.from(JSON.stringify(value, null, 2));
const digest = (value: Uint8Array) => createHash('sha256').update(value).digest('hex');
const equal = (a: Uint8Array | null, b: Uint8Array | null) => a === null || b === null ? a === b : digest(a) === digest(b);

function within(root: string, name: string) {
  if (!name || name.includes('\\') || name.split('/').some(part => !part || part === '.' || part === '..')) throw new Error('Invalid relative path');
  const target = path.resolve(root, name);
  if (!target.startsWith(path.resolve(root) + path.sep)) throw new Error('Path escaped root');
  return target;
}
async function readOptional(file: string): Promise<Buffer | null> {
  try { return await fs.readFile(file); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
}
async function write(file: string, bytes: Uint8Array) {
  await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, bytes);
}

// Only the adapter knows the remote filesystem. Clients receive this interface.
export interface Drive {
  list(prefix: string): Promise<string[]>;
  upload(name: string, bytes: Uint8Array, displayName?: string): Promise<void>;
  download(name: string): Promise<Buffer>;
  move(from: string, to: string): Promise<void>;
}
export class FolderDrive implements Drive {
  readonly calls: { operation: string; name: string; bytes?: number }[] = [];
  failNextManifest = false;
  constructor(private readonly root: string) {}
  async list(prefix: string) {
    this.calls.push({ operation: 'list', name: prefix });
    const directory = within(this.root, prefix);
    try { return (await fs.readdir(directory)).sort().map(name => `${prefix}/${name}`); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
  }
  async upload(name: string, bytes: Uint8Array) {
    if (this.failNextManifest && name.startsWith('changes/')) {
      this.failNextManifest = false; throw new Error('Simulated connection interruption');
    }
    const file = within(this.root, name);
    const previous = await readOptional(file);
    if (previous && !equal(previous, bytes)) throw new Error('Immutable remote object changed');
    await write(file, bytes);
    this.calls.push({ operation: 'upload', name, bytes: bytes.length });
  }
  async download(name: string) {
    this.calls.push({ operation: 'download', name }); return fs.readFile(within(this.root, name));
  }
  async move(from: string, to: string) {
    const source = within(this.root, from); const target = within(this.root, to);
    await fs.mkdir(path.dirname(target), { recursive: true });
    if (await readOptional(target)) throw new Error('Move destination exists');
    await fs.rename(source, target); this.calls.push({ operation: 'move', name: `${from} -> ${to}` });
  }
}
interface Operation { path: string; before: string | null; after: string | null }
interface Batch { id: string; device: string; clock: number; operations: Operation[] }
interface Conflict { path: string; local: string | null; remote: string | null }
interface State {
  seen: string[]; base: Record<string, string>; clock: number;
  conflicts: Conflict[]; pending?: Batch; bound: boolean;
}
interface SharedConfig {
  schemaVersion: number; intervalMinutes: number;
  rules: { name: string; pattern: string; channel: string; minimumMB?: number }[];
}

export class Terminal {
  private readonly stateFile: string;
  constructor(readonly root: string, readonly id: string, private readonly drive: Drive, connection = 'default') {
    if (!/^[a-zA-Z0-9_-]+$/.test(connection)) throw new Error('Invalid connection identity');
    this.stateFile = connection === 'default' ? path.join(root, '.sim/state.json')
      : path.join(root, '.sim/connections', connection, 'state.json');
  }
  private async load(): Promise<State> {
    const saved = await readOptional(this.stateFile);
    return saved ? JSON.parse(saved.toString()) : { seen: [], base: {}, clock: 0, conflicts: [], bound: false };
  }
  private async save(state: State) {
    const file = this.stateFile;
    await write(file + '.tmp', encode(state)); await fs.rename(file + '.tmp', file);
  }
  async edit(name: string, value: string | Uint8Array) { await write(within(this.root, name), Buffer.from(value)); }
  async text(name: string) { return (await fs.readFile(within(this.root, name))).toString(); }
  async remove(name: string) { await fs.unlink(within(this.root, name)); }
  private async bytes(name: string) { return readOptional(within(this.root, name)); }
  private async object(hash: string | null) {
    if (!hash) return null;
    const bytes = await this.drive.download(`objects/${hash}`);
    if (digest(bytes) !== hash) throw new Error('Remote checksum mismatch');
    return bytes;
  }
  private async remember(bytes: Uint8Array, displayName?: string) {
    const hash = digest(bytes); await this.drive.upload(`objects/${hash}`, bytes, displayName); return hash;
  }
  private async replace(name: string, bytes: Uint8Array | null) {
    const before = await this.bytes(name);
    if (before) await write(path.join(this.root, '.sim/recovery', randomUUID(), name), before);
    if (bytes) await write(within(this.root, name), bytes);
    else if (before) await fs.unlink(within(this.root, name));
  }
  async bind(copyPlugin = true) {
    const state = await this.load(); if (state.bound) return;
    const releases = await this.drive.list('bootstrap');
    if (!releases.length) throw new Error('No manually published configuration');
    const release = JSON.parse((await this.drive.download(releases.at(-1)!)).toString());
    const config = await this.object(release.config);
    await write(path.join(this.root, '.sim/shared-config.json'), config!);
    if (copyPlugin) {
      const files = ['manifest.json', 'main.js', 'styles.css'];
      const manifest = JSON.parse((await this.object(release.plugin['manifest.json']))!.toString());
      if (manifest.id !== 'easynotessync') throw new Error('Unexpected plugin identity');
      for (const name of files) {
        await write(path.join(this.root, '.obsidian/plugins/easynotessync', name), (await this.object(release.plugin[name]))!);
      }
    }
    state.bound = true; await this.save(state);
    await this.sync();
  }
  private async files(directory = ''): Promise<string[]> {
    const result: string[] = [];
    for (const entry of await fs.readdir(directory ? within(this.root, directory) : this.root, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      const name = directory ? `${directory}/${entry.name}` : entry.name;
      if (entry.isDirectory()) result.push(...await this.files(name)); else result.push(name);
    }
    return result.sort();
  }
  private async publish(state: State) {
    const batch = state.pending!;
    await this.drive.upload(`changes/${String(batch.clock).padStart(8, '0')}-${batch.id}.json`, encode(batch));
    for (const operation of batch.operations) {
      if (operation.after) state.base[operation.path] = operation.after; else delete state.base[operation.path];
    }
    state.seen.push(batch.id); delete state.pending; await this.save(state);
  }
  async sync() {
    const state = await this.load();
    if (state.pending) await this.publish(state);
    if (state.conflicts.length) return;
    for (const name of await this.drive.list('changes')) {
      const batch: Batch = JSON.parse((await this.drive.download(name)).toString());
      if (state.seen.includes(batch.id)) continue;
      for (const operation of batch.operations) {
        within(this.root, operation.path);
        const local = await this.bytes(operation.path);
        const before = await this.object(operation.before); const remote = await this.object(operation.after);
        let desired = remote;
        if (!equal(local, before) && !equal(local, remote)) {
          if (local && before && remote && textFile(local) && textFile(before) && textFile(remote)) {
            const merged = mergeText([before.toString(), local.toString(), remote.toString()]);
            if (merged.cleanMerge) desired = Buffer.from(merged.mergedText);
            else {
              state.conflicts.push({ path: operation.path, local: await this.remember(local), remote: operation.after }); continue;
            }
          } else {
            state.conflicts.push({ path: operation.path, local: local ? await this.remember(local) : null, remote: operation.after }); continue;
          }
        }
        await this.replace(operation.path, desired);
        if (operation.after) state.base[operation.path] = operation.after; else delete state.base[operation.path];
      }
      state.clock = Math.max(state.clock, batch.clock); state.seen.push(batch.id); await this.save(state);
      if (state.conflicts.length) return;
    }
    const operations: Operation[] = [];
    for (const name of new Set([...await this.files(), ...Object.keys(state.base)])) {
      const bytes = await this.bytes(name); const hash = bytes ? digest(bytes) : null;
      if (hash === (state.base[name] ?? null)) continue;
      if (bytes) await this.remember(bytes, name);
      else {
        const previous = await this.object(state.base[name]);
        const staging = `staging/${randomUUID()}`;
        await this.drive.upload(staging, previous!);
        await this.drive.move(staging, `Trash/${randomUUID()}-${encodeURIComponent(name)}`);
      }
      operations.push({ path: name, before: state.base[name] ?? null, after: hash });
    }
    if (!operations.length) return;
    state.clock++; state.pending = { id: `${this.id}-${randomUUID()}`, device: this.id, clock: state.clock, operations };
    await this.save(state); await this.publish(state);
  }
  async conflicts() { return (await this.load()).conflicts; }
  async resolve(name: string, choice: 'local' | 'remote' | string) {
    const state = await this.load(); const conflict = state.conflicts.find(item => item.path === name);
    if (!conflict) throw new Error('Conflict missing');
    const current = await this.bytes(name);
    if ((current ? digest(current) : null) !== conflict.local) throw new Error('File changed after conflict preview');
    const desired = choice === 'local' ? current : choice === 'remote' ? await this.object(conflict.remote) : Buffer.from(choice);
    await this.replace(name, desired);
    if (conflict.remote) state.base[name] = conflict.remote; else delete state.base[name];
    state.conflicts = state.conflicts.filter(item => item !== conflict); await this.save(state);
  }
}

export async function publishBootstrap(drive: Drive, source: string, config: SharedConfig) {
  // Explicit manual publication. Only allow shared fields; credentials stay local.
  const shared: SharedConfig = { schemaVersion: config.schemaVersion, intervalMinutes: config.intervalMinutes,
    rules: config.rules.map(rule => ({ name: rule.name, pattern: rule.pattern, channel: rule.channel,
      ...(rule.minimumMB === undefined ? {} : { minimumMB: rule.minimumMB }) })) };
  const bytes = encode(shared); const hash = digest(bytes); await drive.upload(`objects/${hash}`, bytes);
  const plugin: Record<string, string> = {};
  for (const name of ['manifest.json', 'main.js', 'styles.css']) {
    const content = await fs.readFile(path.join(source, name)); plugin[name] = digest(content);
    await drive.upload(`objects/${plugin[name]}`, content);
  }
  await drive.upload(`bootstrap/${Date.now()}-${randomUUID()}.json`, encode({ config: hash, plugin }));
}

async function main() {
  const root = path.resolve('.runtime-check', `cloud-simulation-${Date.now()}`);
  await fs.mkdir(root, { recursive: true });
  const drive = new FolderDrive(path.join(root, 'cloud'));
  await fs.mkdir(path.join(root, 'cloud'));
  const terminals = Array.from({ length: 5 }, (_, index) => new Terminal(path.join(root, `terminal-${index + 1}`), `device-${index + 1}`, drive));
  for (const terminal of terminals) await fs.mkdir(terminal.root);
  const [a, b, c, d, e] = terminals;
  const results: string[] = [];
  const pass = (text: string) => { results.push(text); console.log(`PASS ${text}`); };
  await assert.rejects(a.bind(), /No manually/);
  const config = { schemaVersion: 1, intervalMinutes: 30, rules: [{ name: '大附件', pattern: '', minimumMB: 100, channel: 'cloud' }], token: 'must-stay-local' };
  await publishBootstrap(drive, path.resolve('dist/easynotessync'), config);
  for (const terminal of terminals) await terminal.bind();
  for (const terminal of terminals) {
    assert.equal((await fs.readFile(path.join(terminal.root, '.obsidian/plugins/easynotessync/main.js'))).equals(await fs.readFile('dist/easynotessync/main.js')), true);
    assert.ok(!(await fs.readFile(path.join(terminal.root, '.sim/shared-config.json'), 'utf8')).includes('must-stay-local'));
  }
  pass('手动发布配置和真实插件包；五端首次绑定复制并校验；配置不携带令牌');
  await a.edit('note.md', 'first\n\nmiddle\n\nlast\n'); await a.sync();
  for (const terminal of [b, c, d, e]) await terminal.sync();
  pass('首次同步到五端，空终端加入后保留云端文件');
  await a.edit('note.md', 'A first\n\nmiddle\n\nlast\n');
  await b.edit('note.md', 'first\n\nmiddle\n\nB last\n');
  await Promise.all([a.sync(), b.sync()]);
  for (const terminal of terminals) await terminal.sync();
  for (const terminal of terminals) assert.equal(await terminal.text('note.md'), 'A first\n\nmiddle\n\nB last\n');
  pass('两端并发修改不同段落，自动合并并收敛到五端');
  await c.edit('note.md', 'C conflict\n'); await d.edit('note.md', 'D conflict\n');
  await c.sync(); await d.sync(); assert.equal((await d.conflicts()).length, 1);
  const restarted = new Terminal(d.root, d.id, drive);
  assert.equal((await restarted.conflicts()).length, 1);
  await restarted.resolve('note.md', '用户保存的合并结果\n'); await restarted.sync();
  for (const terminal of terminals) await terminal.sync();
  for (const terminal of terminals) assert.equal(await terminal.text('note.md'), '用户保存的合并结果\n');
  pass('重叠冲突持久化，终端重启后选中保存，再同步到五端');
  await e.edit('offline.md', 'offline edit'); await e.sync();
  await a.edit('new.md', 'new'); await a.sync(); await e.sync();
  assert.equal(await e.text('new.md'), 'new'); assert.equal(await e.text('offline.md'), 'offline edit');
  pass('落后基准的终端保留本机新增，同时接收云端新增');
  await a.edit('delete.md', 'keep in trash'); await a.sync(); await b.sync();
  await b.edit('delete.md', 'edited while offline'); await a.remove('delete.md'); await a.sync();
  await b.sync(); assert.ok((await b.conflicts()).some(item => item.path === 'delete.md'));
  await b.resolve('delete.md', 'local'); await b.sync(); await a.sync();
  assert.equal(await a.text('delete.md'), 'edited while offline');
  assert.ok((await drive.list('Trash')).length > 0);
  pass('删除进入 Trash；离线修改与删除冲突，选择保留后恢复传播');
  await a.edit('retry.md', 'retry'); drive.failNextManifest = true;
  await assert.rejects(a.sync(), /interruption/);
  const retry = new Terminal(a.root, a.id, drive); await retry.sync();
  const published = await drive.list('changes'); await retry.sync();
  assert.deepEqual(await drive.list('changes'), published);
  await c.sync(); assert.equal(await c.text('retry.md'), 'retry');
  pass('文件上传后清单发布失败；重启重试复用操作编号，无重复版本');
  const before = drive.calls.filter(call => call.operation === 'upload' && call.name.startsWith('objects/')).length;
  await retry.sync();
  assert.equal(drive.calls.filter(call => call.operation === 'upload' && call.name.startsWith('objects/')).length, before);
  pass('无修改同步不上传文件内容');
  for (let round = 0; round < 3; round++) {
    await Promise.all(terminals.map(async (terminal, index) => {
      await terminal.edit(`round-${round}/device-${index}.md`, `device ${index}, round ${round}`);
      await terminal.sync();
    }));
    for (const terminal of [...terminals].reverse()) await terminal.sync();
    for (const terminal of terminals) {
      for (let index = 0; index < 5; index++) assert.equal(await terminal.text(`round-${round}/device-${index}.md`), `device ${index}, round ${round}`);
    }
  }
  pass('五端并发创建，三轮不同接收顺序后文件内容一致');
  await a.edit('image.bin', new Uint8Array([0, 1, 2])); await a.sync(); await b.sync();
  await a.edit('image.bin', new Uint8Array([0, 3, 4])); await b.edit('image.bin', new Uint8Array([0, 5, 6]));
  await a.sync(); await b.sync(); assert.ok((await b.conflicts()).some(item => item.path === 'image.bin'));
  await b.edit('image.bin', new Uint8Array([0, 7, 8]));
  await assert.rejects(b.resolve('image.bin', 'remote'), /File changed/);
  await b.edit('image.bin', new Uint8Array([0, 5, 6])); await b.resolve('image.bin', 'remote'); await b.sync();
  assert.deepEqual(await fs.readFile(path.join(b.root, 'image.bin')), Buffer.from([0, 3, 4]));
  pass('二进制双方修改进入冲突；预览后新修改会阻止旧选择覆盖');
  const localConfig = await fs.readFile(path.join(a.root, '.sim/shared-config.json'));
  await publishBootstrap(drive, path.resolve('dist/easynotessync'), { ...config, intervalMinutes: 60 });
  await a.bind(); assert.deepEqual(await fs.readFile(path.join(a.root, '.sim/shared-config.json')), localConfig);
  pass('再次绑定已绑定终端，不自动覆盖已有配置或插件');
  for (const terminal of terminals) await terminal.sync();
  const inventory = async (root: string, prefix = ''): Promise<Record<string, string>> => {
    const found: Record<string, string> = {};
    for (const entry of await fs.readdir(prefix ? path.join(root, prefix) : root, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      const name = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) Object.assign(found, await inventory(root, name));
      else found[name] = digest(await fs.readFile(path.join(root, name)));
    }
    return Object.fromEntries(Object.entries(found).sort(([a], [b]) => a.localeCompare(b)));
  };
  const expected = await inventory(a.root);
  for (const terminal of terminals) {
    assert.deepEqual(await inventory(terminal.root), expected);
    assert.equal((await terminal.conflicts()).length, 0);
  }
  pass('最终逐文件校验五端路径与内容完全一致，待处理冲突为零');
  await write(path.join(root, 'operations.json'), encode(drive.calls));
  const report = `# 五端网盘模拟结果\n\n${results.map(text => `- 通过：${text}`).join('\n')}\n\n网盘只通过 list/upload/download/move 访问。使用实际 0.1.25 插件发行文件进行复制校验，未执行下载的插件。\n\n边界：这是同步协议原型，尚未接入 Obsidian 页面、真实网盘、完整规则迁移、同步代次整理与分片传输。共享配置保存在终端 .sim/shared-config.json，正式插件尚未读取此文件。\n\n重新运行：node --import tsx simulations/cloud-sync.ts\n`;
  await fs.writeFile(path.join(root, 'report.md'), report);
  console.log(`RESULT ${root}`);
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(error => { console.error(error); process.exitCode = 1; });
}
