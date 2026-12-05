import createHash from 'sha.js';
import { Storage, arrayBuffer, hash, safePath } from './storage';

export const FILE_CHUNK = 4 * 1048576;
export const TEXT_LIMIT = 1048576;
interface Identity { size: number; mtime: number; ctime: number }
export interface FileSnapshot {
  path: string; size: number; oid: string; sha1: string; gitOid?: string; identity: Identity; bytes?: Uint8Array;
}
export interface FileSource {
  size: number; oid: string; sha1: string;
  identity?: Identity;
  requiresSelection?: boolean;
  read(start: number, end: number): Promise<Uint8Array>;
  close(): Promise<void>;
}
interface Install { path: string; stage: string; backup: string; before: string | null; after: string | null; phase: 'staging' | 'prepared' | 'held'; scope?: string }
class BinaryContent extends Error {}
// Downloads of the same object share resumable parts and the assembled file.
// Keep their complete lifetime serialized across FileStore instances using the
// same adapter, while allowing different objects to transfer concurrently.
const downloadQueues = new WeakMap<object, Map<string, Promise<void>>>();
const installQueues = new WeakMap<object, Map<string, Promise<void>>>();
export class FileInstallConflict extends Error {
  constructor(readonly path: string, readonly remote: string | null) { super(`“${path}”发生变化，出现新修改，请选择保留的版本`); }
}

export class FileStore {
  private lastYield = Date.now();
  constructor(private storage: Storage, private checkpoint: () => Promise<void> = async () => {}, private validatePath: (path: string) => void = () => {},
    private installs = '.easy-github/cloud-installs', private recovery = '.easy-github/cloud-recovery', private scope?: string) {}
  private async serializeInstall<T>(operation: () => Promise<T>): Promise<T> {
    const adapter = this.storage.adapter;
    let queues = installQueues.get(adapter);
    if (!queues) { queues = new Map(); installQueues.set(adapter, queues); }
    const previous = queues.get(this.installs) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>(resolve => { release = resolve; });
    const tail = previous.then(() => current); queues.set(this.installs, tail);
    await previous;
    try { return await operation(); }
    finally { release(); if (queues.get(this.installs) === tail) queues.delete(this.installs); }
  }
  private async cooperate() {
    await this.checkpoint();
    if (Date.now() - this.lastYield >= 12) {
      await new Promise<void>(resolve => setTimeout(resolve, 0));
      this.lastYield = Date.now();
    }
  }
  private async identity(path: string): Promise<Identity | null> {
    const stat = await this.storage.adapter.stat(path);
    if (!stat) return null;
    if (stat.type !== 'file') throw new Error(`“${path}”是文件夹，无法作为附件读取`);
    if (!Number.isSafeInteger(stat.size) || stat.size < 0) throw new Error('文件大小有误');
    return { size: stat.size, mtime: stat.mtime, ctime: stat.ctime };
  }
  private async unchanged(file: Pick<FileSnapshot, 'path' | 'identity'>) {
    const current = await this.identity(file.path);
    if (!current || current.size !== file.identity.size || current.mtime !== file.identity.mtime || current.ctime !== file.identity.ctime) throw new Error(`“${file.path}”在传输期间发生变化，请重试`);
  }
  private async *input(path: string, size: number): AsyncGenerator<Uint8Array> {
    if (this.storage.adapter.openRead) {
      for await (const part of this.storage.adapter.openRead(path)) {
        await this.storage.paceStreamChunk(part.length);
        yield part;
      }
      return;
    }
    if (!this.storage.adapter.getResourcePath) {
      if (size > FILE_CHUNK) throw new Error('当前文件适配器缺少流式读取接口');
      yield await this.storage.read(path); return;
    }
    const response = await fetch(this.storage.adapter.getResourcePath(path), { cache: 'no-store' });
    if (!response.ok || !response.body) throw new Error(`无法流式读取“${path}”`);
    const reader = response.body.getReader();
    try {
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        await this.storage.paceStreamChunk(part.value.length);
        yield part.value;
      }
    } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
  }
  async matchesBytes(path: string, expected: Uint8Array) {
    const identity = await this.identity(path);
    if (!identity || identity.size !== expected.length) return false;
    let offset = 0;
    for await (const part of this.input(path, identity.size)) {
      if (part.length > expected.length - offset || !part.every((byte, index) => byte === expected[offset + index])) return false;
      offset += part.length;
    }
    if (offset !== expected.length) return false;
    await this.unchanged({ path, identity });
    return true;
  }
  async snapshot(path: string, withGitOid = false, options: { metadataOnly?: boolean } = {}): Promise<FileSnapshot | null> {
    const identity = await this.identity(path); if (!identity) return null;
    const sha256 = createHash('sha256'); const sha1 = createHash('sha1');
    const gitSha1 = withGitOid ? createHash('sha1').update(new TextEncoder().encode(`blob ${identity.size}\0`)) : undefined; let count = 0;
    const retainBytes = !options.metadataOnly && identity.size <= TEXT_LIMIT;
    const parts: Uint8Array[] = [];
    for await (const part of this.input(path, identity.size)) {
      if (count + part.length > identity.size) throw new Error(`“${path}”在读取期间发生变化`);
      for (let start = 0; start < part.length; start += 524288) {
        await this.cooperate(); const bytes = part.subarray(start, start + 524288); sha256.update(bytes); sha1.update(bytes); gitSha1?.update(bytes);
      }
      if (retainBytes) parts.push(new Uint8Array(part));
      count += part.length;
    }
    if (count !== identity.size) throw new Error(`“${path}”的读取长度不一致`);
    await this.unchanged({ path, identity });
    const file: FileSnapshot = { path, size: count, oid: sha256.digest('hex'), sha1: sha1.digest('hex'), identity };
    if (gitSha1) file.gitOid = gitSha1.digest('hex');
    if (retainBytes) {
      file.bytes = new Uint8Array(count); let offset = 0;
      for (const part of parts) { file.bytes.set(part, offset); offset += part.length; }
    }
    return file;
  }
  async source(file: FileSnapshot): Promise<FileSource> {
    let iterator: AsyncIterator<Uint8Array> | undefined;
    let pending: Uint8Array = new Uint8Array(); let offset = 0;
    const close = async () => { await iterator?.return?.(); iterator = undefined; pending = new Uint8Array(); offset = 0; };
    const read = async (start: number, end: number) => {
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || end > file.size) throw new Error('文件分段范围有误');
      await this.cooperate();
      if (file.bytes) return file.bytes.slice(start, end);
      await this.unchanged(file);
      if (this.storage.readNativeRange) {
        const bytes = await this.storage.readNativeRange(file.path, start, end);
        if (bytes.length !== end - start) throw new Error('文件分段读取不完整');
        await this.storage.paceStreamChunk(bytes.length);
        await this.unchanged(file);
        return bytes;
      }
      if (start < offset) await close();
      iterator ??= this.input(file.path, file.size)[Symbol.asyncIterator]();
      const result = new Uint8Array(end - start); let written = 0;
      while (offset < end) {
        await this.cooperate();
        if (!pending.length) { const next = await iterator.next(); if (next.done) throw new Error('文件在读取期间被截短'); pending = next.value; }
        const length = Math.min(pending.length, end - offset);
        const skip = Math.min(length, Math.max(0, start - offset));
        if (length > skip) { result.set(pending.subarray(skip, length), written); written += length - skip; }
        offset += length; pending = pending.subarray(length);
      }
      await this.unchanged(file);
      return result;
    };
    return { size: file.size, oid: file.oid, sha1: file.sha1, identity: file.identity, read, close };
  }
  private async *normalizedText(file: FileSnapshot): AsyncGenerator<Uint8Array> {
    const source = await this.source(file); const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    const encoder = new TextEncoder(); let trailingCR = false;
    const normalize = (value: string, final: boolean) => {
      if (trailingCR) value = '\r' + value;
      trailingCR = !final && value.endsWith('\r');
      if (trailingCR) value = value.slice(0, -1);
      return encoder.encode(value.replace(/\r\n/g, '\n'));
    };
    try {
      for (let start = 0; start < file.size; start += 1048576) {
        const bytes = await source.read(start, Math.min(file.size, start + 1048576));
        if (bytes.includes(0)) throw new BinaryContent();
        let value: string;
        try { value = decoder.decode(bytes, { stream: true }); } catch { throw new BinaryContent(); }
        yield normalize(value, false);
      }
      let tail: string;
      try { tail = decoder.decode(); } catch { throw new BinaryContent(); }
      yield normalize(tail, true);
    } finally { await source.close(); }
  }
  async normalizedGitOid(file: FileSnapshot): Promise<string | null> {
    let size = 0;
    try { for await (const part of this.normalizedText(file)) size += part.length; }
    catch (error) { if (error instanceof BinaryContent) return null; throw error; }
    const digest = createHash('sha1').update(new TextEncoder().encode(`blob ${size}\0`));
    try { for await (const part of this.normalizedText(file)) digest.update(part); }
    catch (error) { if (error instanceof BinaryContent) throw new Error('文件在比较期间发生变化，请重试'); throw error; }
    return digest.digest('hex');
  }
  async append(path: string, bytes: Uint8Array) {
    if (this.storage.adapter.appendBinary) await this.storage.adapter.appendBinary(path, arrayBuffer(bytes));
    else {
      const previous = await this.storage.read(path);
      if (previous.length + bytes.length > FILE_CHUNK) throw new Error('当前文件适配器缺少分段追加接口');
      const joined = new Uint8Array(previous.length + bytes.length); joined.set(previous); joined.set(bytes, previous.length);
      await this.storage.write(path, joined);
    }
  }
  async copy(file: FileSnapshot, path: string): Promise<FileSnapshot> {
    if (safePath(file.path) === safePath(path)) throw new Error('复制目标与源文件相同');
    await this.storage.write(path, new Uint8Array());
    const source = await this.source(file); const sha256 = createHash('sha256');
    try {
      for (let start = 0; start < file.size; start += FILE_CHUNK) {
        const bytes = await source.read(start, Math.min(start + FILE_CHUNK, file.size));
        sha256.update(bytes); await this.append(path, bytes);
      }
    } finally { await source.close(); }
    if (sha256.digest('hex') !== file.oid) throw new Error('复制过程中附件内容发生变化');
    const identity = await this.identity(path);
    if (!identity || identity.size !== file.size) throw new Error('附件落盘大小不一致');
    return { ...file, path, identity };
  }
  async store(bytes: Uint8Array): Promise<FileSnapshot> {
    const oid = createHash('sha256').update(bytes).digest('hex');
    const path = `.easy-github/cloud-objects/${oid}`;
    await this.storage.write(path, bytes);
    return { path, size: bytes.length, oid, sha1: createHash('sha1').update(bytes).digest('hex'), identity: (await this.identity(path))!,
      ...(bytes.length <= TEXT_LIMIT ? { bytes } : {}) };
  }
  async uploadSource(bytes: Uint8Array): Promise<FileSource> {
    if (bytes.length > TEXT_LIMIT) return this.source(await this.store(bytes));
    const data = new Uint8Array(bytes);
    await this.checkpoint();
    return {
      size: data.length, oid: await hash(data), sha1: createHash('sha1').update(data).digest('hex'),
      read: async (start, end) => {
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || end > data.length)
          throw new Error('文件分段范围有误');
        await this.checkpoint();
        return data.slice(start, end);
      },
      close: async () => {}
    };
  }
  async download(path: string, size: number, oid: string, part: (start: number, end: number) => Promise<Uint8Array>, progress: (bytes: number) => Promise<void>): Promise<FileSnapshot> {
    if (!Number.isSafeInteger(size) || size < 0 || !/^[a-f0-9]{64}$/.test(oid)) throw new Error('附件下载信息有误');
    const adapter = this.storage.adapter;
    let queues = downloadQueues.get(adapter);
    if (!queues) { queues = new Map(); downloadQueues.set(adapter, queues); }
    const previous = queues.get(oid) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>(resolve => { release = resolve; });
    queues.set(oid, current);
    await previous;
    try { return await this.downloadObject(path, size, oid, part, progress); }
    finally {
      release();
      if (queues.get(oid) === current) queues.delete(oid);
    }
  }
  private async downloadObject(path: string, size: number, oid: string, part: (start: number, end: number) => Promise<Uint8Array>, progress: (bytes: number) => Promise<void>): Promise<FileSnapshot> {
    const directory = `.easy-github/cloud-downloads/${oid}`;
    const marker = `${directory}/parts.json`;
    let saved = await this.storage.json<{ size: number; parts: Record<string, string> }>(marker);
    if (saved && (saved.size !== size || !saved.parts || typeof saved.parts !== 'object')) throw new Error('附件续传信息有误');
    saved ??= { size, parts: {} };
    const count = Math.ceil(size / FILE_CHUNK);
    const clearDownload = async () => {
      for (let index = 0; index < count; index++) await this.storage.remove(`${directory}/${index}`);
      await this.storage.remove(marker); await this.storage.remove(marker + '.tmp');
      await this.storage.remove(`${directory}/assembled`);
      try { await this.storage.removeEmptyDirectory(directory); }
      catch { /* The directory might be absent or contain unexpected data. */ }
    };
    const readPart = async (index: number, length: number) => {
      if (!saved!.parts[index]) return null;
      const key = `${directory}/${index}`;
      const stat = await this.storage.adapter.stat(key);
      if (stat?.size !== length) return null;
      const bytes = await this.storage.read(key);
      return await hash(bytes) === saved!.parts[index] ? bytes : null;
    };
    let completed = 0;
    for (let index = 0; index < count; index++) {
      await this.cooperate();
      const start = index * FILE_CHUNK; const end = Math.min(size, start + FILE_CHUNK);
      if (!await readPart(index, end - start)) {
        const bytes = await part(start, end);
        if (bytes.length !== end - start) throw new Error('附件下载分片大小不一致');
        const key = `${directory}/${index}`;
        await this.storage.write(key, bytes); saved.parts[index] = await hash(bytes);
        await this.storage.atomicJson(marker, saved);
      }
      completed = end; await progress(completed);
    }
    const assembled = `${directory}/assembled`;
    await this.storage.write(assembled, new Uint8Array());
    const sha256 = createHash('sha256'); const sha1 = createHash('sha1');
    for (let index = 0; index < count; index++) {
      await this.cooperate();
      const length = Math.min(FILE_CHUNK, size - index * FILE_CHUNK);
      const bytes = await readPart(index, length);
      if (!bytes) throw new Error('已下载的附件分片发生变化，请重试');
      for (let offset = 0; offset < bytes.length; offset += 128 * 1024) {
        await this.cooperate();
        const slice = bytes.subarray(offset, offset + 128 * 1024);
        sha256.update(slice); sha1.update(slice);
      }
      await this.append(assembled, bytes);
    }
    if (sha256.digest('hex') !== oid) {
      await clearDownload();
      throw new Error('附件校验失败，已清除异常续传分片，请重试');
    }
    const identity = await this.identity(assembled);
    if (!identity || identity.size !== size) throw new Error('附件落盘大小不一致');
    await this.storage.mkdir(path.split('/').slice(0, -1).join('/'));
    await this.storage.remove(path);
    await this.storage.adapter.rename(assembled, path);
    const installed = await this.identity(path);
    if (!installed || installed.size !== size) throw new Error('附件移动后的大小不一致，已保留续传分片');
    await clearDownload();
    return { path, size, oid, sha1: sha1.digest('hex'), identity: installed,
      ...(size <= TEXT_LIMIT ? { bytes: await this.storage.read(path) } : {}) };
  }
  async install(path: string, before: FileSnapshot | null, after: FileSnapshot | null) {
    return this.serializeInstall(() => this.installExclusive(path, before, after));
  }
  private async pruneEmptyInstallDirectory(directory: string) {
    const id = directory.slice(this.installs.length + 1);
    if (directory !== `${this.installs}/${id}` || !/^[a-f0-9-]{36}$/.test(id)) return;
    try {
      const listing = await this.storage.adapter.list(directory);
      if (!listing.files.length && !listing.folders.length) await this.storage.adapter.rmdir(directory, false);
    } catch { /* Cleanup is optional; never remove a nonempty recovery folder. */ }
  }
  private async installExclusive(path: string, before: FileSnapshot | null, after: FileSnapshot | null) {
    this.validatePath(path);
    this.storage.installGuard?.({ path, beforeSize: before?.size ?? null, afterSize: after?.size ?? null, downloadedPath: after?.path ?? null });
    const id = crypto.randomUUID(); const directory = `${this.installs}/${id}`;
    const task: Install = { path, stage: `${directory}/payload`, backup: `${this.recovery}/${id}/${path}`,
      before: before?.oid ?? null, after: after?.oid ?? null, phase: 'staging', ...(this.scope === undefined ? {} : { scope: this.scope }) };
    const marker = `${directory}/install.json`;
    await this.storage.atomicJson(marker, task);
    try {
      if (after) await this.copy(after, task.stage);
      if ((await this.snapshot(path))?.oid !== before?.oid) throw new FileInstallConflict(path, after?.oid ?? null);
    } catch (error) {
      try { await this.storage.remove(task.stage); await this.storage.remove(marker); await this.storage.remove(`${marker}.tmp`); await this.pruneEmptyInstallDirectory(directory); }
      catch (cleanupError) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(`${detail}；临时附件清理失败，请检查 ${task.stage}`, { cause: cleanupError });
      }
      throw error;
    }
    task.phase = 'prepared'; await this.storage.atomicJson(marker, task);
    await this.finishInstall(directory, task);
  }
  private async finishInstall(directory: string, task: Install) {
    const id = directory.slice(this.installs.length + 1);
    if (!/^[a-f0-9-]{36}$/.test(id) || directory !== `${this.installs}/${id}` || !task || typeof task.path !== 'string'
      || !task.path || safePath(task.path) !== task.path || task.stage !== `${directory}/payload`
      || task.backup !== `${this.recovery}/${id}/${task.path}`
      || !['staging', 'prepared', 'held'].includes(task.phase)
      || task.scope !== this.scope
      || [task.before, task.after].some(oid => oid !== null && (typeof oid !== 'string' || !/^[a-f0-9]{64}$/.test(oid)))) throw new Error('附件恢复记录格式有误');
    this.validatePath(task.path);
    const marker = `${directory}/install.json`;
    if (task.phase === 'staging') {
      await this.storage.remove(task.stage); await this.storage.remove(marker); await this.storage.remove(`${marker}.tmp`); await this.pruneEmptyInstallDirectory(directory); return;
    }
    let current = await this.snapshot(task.path);
    if ((current?.oid ?? null) === task.after && !(task.phase === 'prepared' && task.before === task.after)) {
      await this.storage.remove(task.stage);
      await this.storage.remove(marker); await this.storage.remove(marker + '.tmp'); await this.pruneEmptyInstallDirectory(directory); return;
    }
    if (this.storage.installGuard) {
      const backup = await this.storage.adapter.stat(task.backup);
      const stage = await this.storage.adapter.stat(task.stage);
      this.storage.installGuard({ path: task.path, beforeSize: current?.size ?? backup?.size ?? null,
        afterSize: stage?.size ?? null, downloadedPath: stage ? task.stage : null, ...(backup ? { backupPath: task.backup } : {}) });
    }
    if (task.phase === 'prepared') {
      if (task.after && (await this.snapshot(task.stage))?.oid !== task.after) throw new Error('附件暂存校验失败，请检查原文件和恢复目录');
      if (task.after && task.before && this.storage.atomicInstall?.preflight) await this.storage.atomicInstall.preflight(task.stage, task.path);
      if (await this.storage.adapter.exists(task.backup)) {
        if ((await this.snapshot(task.backup))?.oid !== task.before) throw new Error('附件恢复副本发生变化，请保留副本后重试');
      } else if (task.before) {
        if (current?.oid !== task.before) throw new FileInstallConflict(task.path, task.after);
        await this.storage.mkdir(task.backup.slice(0, task.backup.lastIndexOf('/')));
        await this.storage.adapter.rename(task.path, task.backup);
        if ((await this.snapshot(task.backup))?.oid !== task.before) {
          if (!await this.storage.adapter.exists(task.path)) await this.storage.adapter.rename(task.backup, task.path);
          throw new Error('附件在替换期间发生变化，已保留原文件');
        }
      }
      task.phase = 'held'; await this.storage.atomicJson(marker, task);
    }
    if (task.after) {
      if ((await this.snapshot(task.stage))?.oid !== task.after) throw new Error('附件暂存校验失败，原文件保存在恢复目录');
      await this.storage.mkdir(task.path.slice(0, task.path.lastIndexOf('/')));
    }
    current = await this.snapshot(task.path);
    if (current) throw new FileInstallConflict(task.path, task.after);
    this.validatePath(task.path);
    if (task.after) {
      if (this.storage.atomicInstall) {
        try { await this.storage.atomicInstall(task.stage, task.path); }
        catch (error) {
          if ((error as { code?: string })?.code === 'EEXIST') throw new FileInstallConflict(task.path, task.after);
          if (task.before) {
            const detail = error instanceof Error ? error.message : String(error);
            throw new Error(`${detail}；原文件保存在 ${task.backup}`, { cause: error });
          }
          throw error;
        }
        await this.storage.remove(task.stage);
      } else await this.storage.adapter.rename(task.stage, task.path);
    }
    await this.storage.remove(marker); await this.storage.remove(marker + '.tmp'); await this.pruneEmptyInstallDirectory(directory);
  }
  async recover(onConflict?: (conflict: FileInstallConflict) => Promise<void>) {
    return this.serializeInstall(() => this.recoverExclusive(onConflict));
  }
  private async recoverExclusive(onConflict?: (conflict: FileInstallConflict) => Promise<void>) {
    if (!await this.storage.adapter.exists(this.installs)) return;
    const listing = await this.storage.adapter.list(this.installs);
    const own: { directory: string; task: Install }[] = [];
    let legacy = false; let foreign = false;
    for (const directory of listing.folders) {
      const task = await this.storage.json<Install>(`${directory}/install.json`);
      if (task) {
        if (this.scope !== undefined && task.scope === undefined) { legacy = true; continue; }
        if (typeof task.scope === 'string' && task.scope !== this.scope) { foreign = true; continue; }
        own.push({ directory, task });
      } else await this.pruneEmptyInstallDirectory(directory);
    }
    for (const { directory, task } of own) {
        try { await this.finishInstall(directory, task); }
        catch (error) {
          if (!(error instanceof FileInstallConflict) || !onConflict) throw error;
          await onConflict(error);
          await this.storage.remove(`${directory}/install.json`);
          await this.storage.remove(`${directory}/install.json.tmp`);
        }
    }
    if (legacy) throw new Error(`旧版恢复记录未标明网盘连接，请先在笔记库中检查 ${this.recovery} 文件夹`);
    if (foreign) throw new Error('存在另一网盘的未完成恢复，请切回原网盘完成恢复');
  }
}
