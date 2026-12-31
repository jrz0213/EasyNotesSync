import { Buffer } from 'buffer';
import { readResourceRange } from './resource-range';

export async function nativeFileIdentity(fs: typeof import('node:fs'), path: string) {
  try {
    const stat = await fs.promises.lstat(path, { bigint: true });
    if (stat.isFile()) return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return '';
  }
}

export interface StorageAdapter {
  exists(path: string): Promise<boolean>;
  stat(path: string): Promise<{ type: string; size: number; mtime: number; ctime: number } | null>;
  list(path: string): Promise<{ files: string[]; folders: string[] }>;
  readBinary(path: string): Promise<ArrayBuffer>;
  getResourcePath?(path: string): string;
  openRead?(path: string): AsyncIterable<Uint8Array>;
  writeBinary(path: string, data: ArrayBuffer): Promise<void>;
  appendBinary?(path: string, data: ArrayBuffer): Promise<void>;
  mkdir(path: string): Promise<void>;
  remove(path: string): Promise<void>;
  rmdir(path: string, recursive: boolean): Promise<void>;
  rename(oldPath: string, newPath: string): Promise<void>;
}

export function safePath(path: string): string {
  const normalized = path.replace(/^\/+|\/+$/g, '');
  if (normalized.split('/').some(part => part === '..') || /[\\\x00-\x1f]/.test(normalized)) {
    throw new Error('文件路径不安全');
  }
  return normalized.split('/').filter(part => part && part !== '.').join('/');
}

export function arrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return new Uint8Array(bytes).buffer;
}

export async function hash(bytes: Uint8Array): Promise<string> {
  const input = bytes.buffer instanceof ArrayBuffer ? bytes as Uint8Array<ArrayBuffer> : arrayBuffer(bytes);
  const digest = await crypto.subtle.digest('SHA-256', input);
  return Buffer.from(digest).toString('hex');
}

export type AtomicInstall = ((source: string, destination: string) => Promise<void>) & {
  preflight?: (source: string, destination: string) => Promise<void>;
};
export interface InstallGuardInfo {
  path: string; beforeSize: number | null; afterSize: number | null; downloadedPath: string | null; backupPath?: string;
}
const jsonWrites = new WeakMap<object, Map<string, Promise<void>>>();
async function serializeJson<T>(storage: Storage, path: string, operation: () => Promise<T>) {
  const key = storage.adapter ?? storage;
  let queue = jsonWrites.get(key);
  if (!queue) { queue = new Map(); jsonWrites.set(key, queue); }
  const task = (queue.get(path) ?? Promise.resolve()).then(operation);
  const tail = task.then(() => {}, () => {});
  queue.set(path, tail);
  try { return await task; } finally { if (queue.get(path) === tail) queue.delete(path); }
}

// Only disposable histories may be quarantined. Never apply this to sync journals.
export function readHistoryRows<T>(storage: Storage, path: '.easy-github/sync-records.json' | '.easy-github/transfers.json',
  valid: (row: T) => boolean): Promise<T[]> {
  return serializeJson(storage, path, async () => {
    for (const suffix of ['.tmp', '']) {
      try {
        const rows = await storage.json<T[]>(path);
        if (rows === null) return [];
        if (Array.isArray(rows)) return rows.filter(row => row && typeof row === 'object' && valid(row));
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
      }
      const source = path + suffix;
      if (await storage.adapter.exists(source)) {
        await storage.adapter.rename(source, source + '.damaged-' + crypto.randomUUID());
      }
    }
    return [];
  });
}
const statusFile = /^\.easy-github\/(?:transfers|sync-records|transaction|remote-state)\.json(?:\.tmp)?$/;
const statusReadLimit = 256 * 1024;
const privateLooseObject = /^\.easy-github\/repo\/objects\/[a-f0-9]{2}\/[a-f0-9]{38}$/;
const gitPackFile = /^(?:\.git|\.easy-github\/repo)\/objects\/pack\/pack-[a-f0-9]{40}\.pack$/;

export class Storage {
  rootIgnoreIdentity?: () => Promise<string | undefined>;
  nativeVaultFileIdentity?: (path: string) => Promise<string | undefined>;
  private readQueue: Promise<void> = Promise.resolve();
  private readDebt = 0;
  private readBudgetAt?: number;
  constructor(public adapter: StorageAdapter,
    private guardedWriter?: (path: string, expected: Uint8Array | null, desired: Uint8Array | null) => Promise<boolean>,
    readonly atomicInstall?: AtomicInstall,
    readonly installGuard?: (info: InstallGuardInfo) => void,
    private readonly removeNativeEmptyDirectory?: (path: string) => Promise<void>,
    private readonly readRateMiB?: () => number,
    private readonly chunkGitObjects = false,
    readonly readNativeRange?: (path: string, start: number, end: number) => Promise<Uint8Array>) {}

  private queueRead<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.readQueue.then(operation);
    this.readQueue = result.then(() => {}, () => {});
    return result;
  }
  private async waitForBytes(bytes: number): Promise<void> {
    if (bytes <= 0) return;
    const readRate = () => (this.readRateMiB?.() ?? 0) * 1048576 / 1000;
    const now = performance.now();
    let rate = readRate();
    if (!(rate > 0) || !Number.isFinite(rate)) {
      this.readDebt = 0;
      this.readBudgetAt = now;
      return;
    }
    this.readDebt = Math.max(0, this.readDebt - (now - (this.readBudgetAt ?? now)) * rate) + bytes;
    this.readBudgetAt = now;
    // Share one timer across small reads. Keep the lead within 4 ms and 64 KiB.
    if (this.readDebt <= Math.min(64 * 1024, rate * 4)) return;
    while (this.readDebt > 0) {
      const started = performance.now();
      await new Promise<void>(resolve => setTimeout(resolve, Math.min(100, Math.ceil(this.readDebt / rate))));
      this.readBudgetAt = performance.now();
      this.readDebt = Math.max(0, this.readDebt - (this.readBudgetAt - started) * rate);
      rate = readRate();
      if (!(rate > 0) || !Number.isFinite(rate)) this.readDebt = 0;
    }
  }
  async paceStreamChunk(bytes: number): Promise<void> {
    if ((this.readRateMiB?.() ?? 0) > 0) await this.queueRead(() => this.waitForBytes(bytes));
  }
  async guardedUpdate(path: string, expected: Uint8Array | null, desired: Uint8Array | null): Promise<boolean> {
    if (this.guardedWriter) {
      try { return await this.guardedWriter(path, expected, desired); }
      catch (error) {
        if (error instanceof Error && Object.isExtensible(error)) Object.assign(error, { vaultPath: path });
        throw error;
      }
    }
    const current = await this.adapter.exists(path) ? await this.read(path) : null;
    if (current === null ? expected !== null : expected === null || !Buffer.from(current).equals(Buffer.from(expected))) return false;
    if (desired === null) await this.remove(path);
    else await this.write(path, desired);
    return true;
  }
  async mkdir(path: string): Promise<void> {
    const parts = safePath(path).split('/').filter(Boolean);
    let current = '';
    for (const part of parts) {
      current = current ? `${current}/${part}` : part;
      if (!await this.adapter.exists(current)) {
        try { await this.adapter.mkdir(current); }
        catch (error) { if ((await this.adapter.stat(current))?.type !== 'folder') throw error; }
      }
    }
  }
  async read(path: string): Promise<Uint8Array> {
    path = safePath(path);
    const load = async () => new Uint8Array(await this.adapter.readBinary(path));
    if (!((this.readRateMiB?.() ?? 0) > 0)) return load();
    if (statusFile.test(path)) {
      const stat = await this.adapter.stat(path);
      if (stat?.type === 'file' && stat.size >= 0 && stat.size <= statusReadLimit) {
        const bytes = await load();
        if (bytes.length > statusReadLimit) await this.paceStreamChunk(bytes.length);
        return bytes;
      }
    }
    return this.queueRead(async () => {
      const size = (await this.adapter.stat(path))?.size ?? 0;
      await this.waitForBytes(size);
      const bytes = await load();
      await this.waitForBytes(bytes.length - size);
      return bytes;
    });
  }
  async text(path: string): Promise<string> { return new TextDecoder().decode(await this.read(path)); }
  async write(path: string, value: Uint8Array | string): Promise<void> {
    path = safePath(path);
    await this.mkdir(path.split('/').slice(0, -1).join('/'));
    const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value;
    if (this.chunkGitObjects && this.adapter.appendBinary && bytes.length >= 1048576 &&
        privateLooseObject.test(path) && !await this.adapter.exists(path)) {
      const temporary = path.slice(0, path.lastIndexOf('/') + 1) + 'tmp_obj_' + crypto.randomUUID();
      const chunkSize = 256 * 1024;
      try {
        await this.adapter.writeBinary(temporary, arrayBuffer(bytes.subarray(0, chunkSize)));
        for (let start = chunkSize; start < bytes.length; start += chunkSize)
          await this.adapter.appendBinary(temporary, arrayBuffer(bytes.subarray(start, start + chunkSize)));
        if ((await this.adapter.stat(temporary))?.size !== bytes.length) throw new Error('Git 对象写入不完整');
        await this.adapter.rename(temporary, path);
      } finally { await this.remove(temporary); }
      return;
    }
    if (this.chunkGitObjects && (path.startsWith('.easy-github/repo/') || path.startsWith('.easy-github/tree/'))) {
      const temporary = privateLooseObject.test(path) && !await this.adapter.exists(path)
        ? path.slice(0, path.lastIndexOf('/') + 1) + 'tmp_obj_' + crypto.randomUUID() : undefined;
      const destination = temporary ?? path;
      try {
        await this.writeVerified(destination, bytes, `Git 文件写入不完整 · ${path}`);
        if (temporary) await this.adapter.rename(temporary, path);
        return;
      } finally { if (temporary) await this.remove(temporary); }
    }
    await this.adapter.writeBinary(path, arrayBuffer(bytes));
  }
  private async writeVerified(path: string, bytes: Uint8Array, failure: string) {
    // Mobile writeBinary can resolve successfully after creating an empty file.
    for (let attempt = 0; attempt < 3; attempt++) {
      await this.adapter.writeBinary(path, arrayBuffer(bytes));
      if ((await this.adapter.stat(path))?.size === bytes.length) return;
      if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw new Error(failure);
  }
  async remove(path: string): Promise<void> {
    if (await this.adapter.exists(safePath(path))) await this.adapter.remove(safePath(path));
  }
  async removeEmptyDirectory(path: string): Promise<void> {
    path = safePath(path);
    if (!path) throw new Error('不能删除笔记库根目录');
    const stat = await this.adapter.stat(path);
    if (!stat) throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
    if (stat?.type !== 'folder') throw Object.assign(new Error(`ENOTDIR: ${path}`), { code: 'ENOTDIR' });
    const listing = await this.adapter.list(path);
    if (listing.files.length || listing.folders.length) throw Object.assign(new Error(`ENOTEMPTY: ${path}`), { code: 'ENOTEMPTY' });
    if (this.removeNativeEmptyDirectory) await this.removeNativeEmptyDirectory(path);
    else await this.adapter.rmdir(path, false);
  }
  async json<T>(path: string): Promise<T | null> {
    if (await this.adapter.exists(`${path}.tmp`)) {
      const temporary = path + '.tmp';
      try { return JSON.parse(await this.text(temporary)) as T; }
      catch (error) {
        // A partial write or a completed rename can expose the previous file.
        // An unreadable recovery file may still contain the newest transaction.
        if (!(error instanceof SyntaxError) && await this.adapter.exists(temporary)) throw error;
      }
    }
    if (!await this.adapter.exists(path)) return null;
    return JSON.parse(await this.text(path)) as T;
  }
  async atomicJson(path: string, value: unknown): Promise<void> {
    path = safePath(path);
    return serializeJson(this, path, () => this.atomicJsonWrite(path, value));
  }
  private async atomicJsonWrite(path: string, value: unknown): Promise<void> {
    const temporary = `${path}.tmp`;
    const serialized = JSON.stringify(value);
    if (serialized === undefined) throw new TypeError('Expected a JSON value');
    if (this.chunkGitObjects) {
      // Finish an interrupted replacement before reusing its recovery path.
      if (await this.adapter.exists(temporary)) {
        let valid = true;
        try { JSON.parse(await this.text(temporary)); }
        catch (error) { if (!(error instanceof SyntaxError)) throw error; valid = false; }
        if (valid) await this.publishJson(temporary, path);
      }
      await this.mkdir(path.split('/').slice(0, -1).join('/'));
      try { await this.writeVerified(temporary, new TextEncoder().encode(serialized), `同步记录写入不完整 · ${path}`); }
      catch (error) { await this.remove(temporary); throw error; }
    } else await this.write(temporary, serialized);
    await this.publishJson(temporary, path);
  }
  private async publishJson(temporary: string, path: string) {
    try { await this.adapter.rename(temporary, path); }
    catch (error) {
      // Some mobile adapters refuse to replace an existing file. The temporary
      // copy remains readable if the app exits between removal and rename.
      const failure = error as { code?: string; message?: string };
      const destinationExists = failure?.code === 'EEXIST' || /^(?:destination file already exists!?|destination exists)$/i.test(failure?.message ?? '');
      if (!destinationExists || !await this.adapter.exists(temporary) || !await this.adapter.exists(path)) throw error;
      await this.adapter.remove(path);
      await this.adapter.rename(temporary, path);
    }
  }
  async files(path = '', skip: (path: string, folder: boolean) => boolean = () => false, signal?: AbortSignal,
    skipFolder?: (path: string) => Promise<boolean>): Promise<string[]> {
    const result: string[] = [];
    const visit = async (directory: string) => {
      signal?.throwIfAborted();
      const listing = await this.adapter.list(directory);
      signal?.throwIfAborted();
      for (const file of listing.files) if (!skip(file, false)) result.push(file);
      for (const folder of listing.folders) if (!skip(folder, true) && !await skipFolder?.(folder)) await visit(folder);
    };
    await visit(path);
    return result.sort();
  }
  async removeEmptyFolders(path: string): Promise<void> {
    const listing = await this.adapter.list(safePath(path));
    for (const folder of listing.folders) {
      await this.removeEmptyFolders(folder);
      const children = await this.adapter.list(folder);
      if (!children.files.length && !children.folders.length) await this.removeEmptyDirectory(folder);
    }
  }
  fs() {
    const fail = (code: string, path: string): never => {
      throw Object.assign(new Error(`${code}: ${path}`), { code });
    };
    const stat = async (path: string) => {
      const entry = await this.adapter.stat(safePath(path));
      if (!entry) return fail('ENOENT', path);
      return {
        type: entry.type, size: entry.size, mtimeMs: entry.mtime, ctimeMs: entry.ctime,
        mtime: new Date(entry.mtime), ctime: new Date(entry.ctime),
        dev: 0, ino: 0, uid: 0, gid: 0, mode: entry.type === 'folder' ? 0o40755 : 0o100644,
        isFile: () => entry.type === 'file', isDirectory: () => entry.type === 'folder', isSymbolicLink: () => false,
      };
    };
    return { promises: {
      readFile: async (path: string, options?: string | { encoding?: string }) => {
        const name = safePath(path);
        let bytes: Uint8Array | undefined;
        if (this.chunkGitObjects && privateLooseObject.test(name) && this.adapter.getResourcePath) {
          const stat = await this.adapter.stat(name);
          if (!stat) return fail('ENOENT', path);
          if (stat.type === 'file' && stat.size >= 1048576 && stat.size <= 128 * 1048576) {
            const url = this.adapter.getResourcePath(name);
            const chunkSize = 4 * 1048576;
            try {
              const end = Math.min(stat.size, chunkSize);
              await this.paceStreamChunk(end);
              const first = await readResourceRange(url, 0, end, stat.size);
              if (end === stat.size) bytes = first;
              else {
                const result = new Uint8Array(stat.size);
                result.set(first);
                for (let start = end; start < stat.size; start += chunkSize) {
                  const next = Math.min(start + chunkSize, stat.size);
                  await this.paceStreamChunk(next - start);
                  result.set(await readResourceRange(url, start, next, stat.size), start);
                }
                bytes = result;
              }
            } catch { /* Some mobile adapters only support readBinary. */ }
          }
        } else if (!await this.adapter.exists(name)) return fail('ENOENT', path);
        bytes ??= await this.read(name);
        const encoding = typeof options === 'string' ? options : options?.encoding;
        // isomorphic-git wraps ArrayBuffers without copying, but copies Buffer inputs.
        if (!encoding && gitPackFile.test(name) && bytes.buffer instanceof ArrayBuffer
          && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) return bytes.buffer;
        const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        return encoding ? data.toString('utf8') : data;
      },
      writeFile: async (path: string, data: Uint8Array | string) => this.write(path, data),
      unlink: async (path: string) => {
        if (!await this.adapter.exists(safePath(path))) return fail('ENOENT', path);
        await this.adapter.remove(safePath(path));
      },
      readdir: async (path: string) => {
        if (!await this.adapter.exists(safePath(path))) return fail('ENOENT', path);
        const listing = await this.adapter.list(safePath(path));
        return [...listing.files, ...listing.folders].map(file => file.split('/').pop()!);
      },
      mkdir: async (path: string) => {
        if (await this.adapter.exists(safePath(path))) return fail('EEXIST', path);
        await this.adapter.mkdir(safePath(path));
      },
      rmdir: async (path: string) => this.removeEmptyDirectory(path),
      stat, lstat: stat,
      readlink: async (path: string) => fail('ENOTSUP', path),
      symlink: async (_target: string, path: string) => fail('ENOTSUP', path),
      chmod: async () => {},
    } };
  }
}
