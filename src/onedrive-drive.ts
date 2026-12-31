import type { OneDrive, OneDriveEntry } from './onedrive';
import type { OneDriveResumableUpload } from './onedrive-resume';
import type { Request } from './network';
import { Storage, hash } from './storage';
import { CloudObjectMissingError, type CloudDrive } from './cloud';
import { FileStore, type FileSource } from './file-io';
import { downloadOneDriveFile } from './onedrive-download';
import { OneDriveUploadConflictError, OneDriveUploadExpiredError } from './onedrive-upload';

interface OneDriveDirectory {
  entries: OneDriveEntry[];
  byName?: Map<string, OneDriveEntry | null>;
}

export class OneDriveDrive implements CloudDrive {
  private children = new Map<string, Promise<OneDriveDirectory>>();
  constructor(private api: OneDrive, private storage: Storage, private root: string, private driveId: string,
    private uploader: OneDriveResumableUpload, private rangeRequest: (size: number) => Request,
    private checkpoint: () => Promise<void> = async () => {}, readonly assertConnection: () => void = () => {},
    private directoryNetwork: <T>(operation: () => Promise<T>) => Promise<T> = operation => operation()) {}
  reset() { this.children.clear(); }
  private async check() { this.assertConnection(); await this.checkpoint(); this.assertConnection(); }
  private async requestDirectory<T>(operation: () => Promise<T>) {
    await this.check();
    return this.directoryNetwork(() => { this.assertConnection(); return operation(); });
  }
  private async directory(parent: string): Promise<OneDriveDirectory> {
    for (;;) {
      this.assertConnection();
      const pending = this.children.get(parent) ?? this.api.listEntries(parent, operation => this.requestDirectory(operation)).then(entries => ({ entries }));
      this.children.set(parent, pending);
      try {
        const directory = await pending;
        this.assertConnection();
        if (this.children.get(parent) === pending) return directory;
      } catch (error) {
        if (this.children.get(parent) === pending) this.children.delete(parent);
        throw error;
      }
    }
  }
  private components(key: string) {
    const parts = key.split('/');
    if (parts.some(part => !part || part === '.' || part === '..' || /[\\\x00-\x1f]/.test(part))) throw new Error('云端路径有误');
    if (parts[0] === 'objects') return ['上传', ...parts.slice(1)];
    if (parts[0] === 'manual') return ['上传', '手动', ...parts.slice(1)];
    return parts[0] === 'Trash' ? parts : ['.easy-sync', ...parts];
  }
  private async named(parent: string, name: string) {
    const directory = await this.directory(parent);
    if (!directory.byName) {
      const names = new Map<string, OneDriveEntry | null>();
      for (const entry of directory.entries) {
        const key = entry.name.toLowerCase();
        names.set(key, names.has(key) ? null : entry);
      }
      directory.byName = names;
    }
    const match = directory.byName.get(name.toLowerCase());
    if (match === null) throw new Error('云端存在同名文件或目录，请先整理');
    if (match && match.name !== name) throw new Error('云端存在大小写不同的同名文件，请先整理');
    return match ?? null;
  }
  private async folder(parts: string[], create: boolean): Promise<string | null> {
    let parent = this.root;
    for (let index = 0; index < parts.length; index++) {
      this.assertConnection();
      let found = await this.named(parent, parts[index]);
      if (found && !found.directory) throw new Error('云端同步目录被同名文件占用');
      if (!found && !create) return null;
      let child = found?.id;
      if (!child) {
        try { child = (await this.requestDirectory(() => this.api.createFolder(parent, parts[index]))).id; }
        catch (error) {
          this.assertConnection();
          if ((error as { status?: number })?.status !== 409) throw error;
          this.children.delete(parent); found = await this.named(parent, parts[index]);
          if (!found) throw error;
          if (!found.directory) throw new Error('云端同步目录被同名文件占用');
          child = found.id;
        }
      }
      this.assertConnection(); if (!found) this.children.delete(parent);
      parent = child;
    }
    return parent;
  }
  private async find(key: string) {
    const parts = this.components(key); const parent = await this.folder(parts.slice(0, -1), false);
    if (!parent) return null;
    const entry = await this.named(parent, parts.at(-1)!);
    if (entry?.directory) throw new Error('云端同步文件被同名目录占用');
    return entry;
  }
  async list(prefix: string) {
    const parent = await this.folder(this.components(prefix), false); if (!parent) return [];
    const files = (await this.directory(parent)).entries.filter(entry => !entry.directory);
    const keys = files.map(entry => entry.name.toLowerCase());
    if (new Set(keys).size !== keys.length) throw new Error('云端存在同名文件，请先整理');
    // OneDrive can expose an upload session as a zero-byte item. Keep it
    // visible to find() for session verification, but out of completed lists.
    const emptyOid = prefix === 'objects' && files.some(entry => entry.size === 0) ? await hash(new Uint8Array()) : undefined;
    const complete = files.filter(entry => {
      if (entry.size !== 0) return true;
      if (prefix === 'changes') return false;
      return prefix !== 'objects' || !/^[a-f0-9]{64}$/.test(entry.name) || entry.name === emptyOid;
    });
    return complete.map(entry => `${prefix}/${entry.name}`);
  }
  async stat(key: string) { const entry = await this.find(key); return entry ? { size: entry.size } : null; }
  async downloadFile(key: string, path: string, progress: (completed: number) => Promise<void>, oid = key.split('/').at(-1)!) {
    const entry = await this.find(key); if (!entry) throw new CloudObjectMissingError();
    const checkpoint = () => this.check();
    return downloadOneDriveFile(new FileStore(this.storage, checkpoint), path, entry.size, oid,
      async () => { await checkpoint(); const link = await this.api.getDownloadLink(entry.id); await checkpoint();
        if (link.etag !== entry.etag) throw new Error('OneDrive 远端文件版本发生变化，请重新同步'); return link; },
      this.rangeRequest(entry.size), checkpoint, progress);
  }
  async download(key: string) {
    const entry = await this.find(key); if (!entry) throw new CloudObjectMissingError();
    if (entry.size > 4 * 1048576) throw new Error('请使用附件分段下载接口');
    const getLink = async () => {
      await this.check(); const result = await this.api.getDownloadLink(entry.id); await this.check();
      if (result.size !== entry.size || result.etag !== entry.etag) throw new Error('OneDrive 远端文件版本发生变化');
      return result;
    };
    let link = await getLink();
    if (!entry.size) return new Uint8Array();
    const part = async () => {
      let response;
      try { response = await this.rangeRequest(entry.size)(link.url, 'GET', { Range: `bytes=0-${entry.size - 1}` }); }
      catch (error) {
        const status = (error as { status?: number })?.status;
        if (status === 401 || status === 403) throw Object.assign(new Error('OneDrive 下载地址已过期'), { status });
        throw new Error('OneDrive 下载请求失败，请重试');
      }
      await this.check();
      if (response.status === 401 || response.status === 403) throw Object.assign(new Error('OneDrive 下载地址已过期'), { status: response.status });
      const range = Object.entries(response.headers).find(([name]) => name.toLowerCase() === 'content-range')?.[1];
      if (response.status !== 206 || range !== `bytes 0-${entry.size - 1}/${entry.size}` || response.body.length !== entry.size)
        throw new Error('OneDrive 下载分片有误，请重试');
      return response.body;
    };
    try { return await part(); }
    catch (error) {
      if (![401, 403].includes((error as { status?: number })?.status ?? 0)) throw error;
      link = await getLink(); return part();
    }
  }
  async upload(key: string, bytes: Uint8Array, progress?: (completed: number) => Promise<void>) {
    const source = await new FileStore(this.storage, () => this.check()).uploadSource(bytes);
    try { await this.uploadFile(key, source, progress); } finally { await source.close(); }
  }
  async uploadFile(key: string, source: FileSource, progress?: (completed: number) => Promise<void>): Promise<void> {
    const existing = await this.find(key);
    if (existing) {
      if (existing.size !== source.size) {
        if (existing.size === 0 && source.size > 0) {
          const parts = this.components(key), parent = await this.folder(parts.slice(0, -1), false);
          if (!parent) throw new Error('OneDrive 目录已变化，请重试');
          try {
            if (await this.uploader.resumePending({ driveId: this.driveId, parent, name: parts.at(-1)! }, source, () => this.check(), progress)) return;
          } catch (error) {
            if (!(error instanceof OneDriveUploadExpiredError)) throw error;
            return this.expiredUpload(key, source, parent, parts.at(-1)!, error, progress);
          } finally { this.children.delete(parent); }
        }
        throw new Error('云端存在不同的同名文件，请处理冲突');
      }
      const verification = `.easy-github/cloud-verify/${crypto.randomUUID()}`;
      try { await this.downloadFile(key, verification, async () => {}, source.oid); }
      finally { await this.storage.remove(verification); }
      if (source.size > 0) {
        const parts = this.components(key); const parent = await this.folder(parts.slice(0, -1), false);
        if (!parent) throw new Error('OneDrive 目录已变化，请重试');
        await this.uploader.clearAfterVerified({ driveId: this.driveId, parent, name: parts.at(-1)! }, source, () => this.check());
      }
      if (progress) await progress(source.size); return;
    }
    if (source.size === 0 && source.oid !== await hash(new Uint8Array())) throw new Error('OneDrive 空文件校验值有误');
    const parts = this.components(key); const parent = (await this.folder(parts.slice(0, -1), true))!;
    const target = { driveId: this.driveId, parent, name: parts.at(-1)! };
    try {
      if (source.size === 0) { await this.check(); await this.api.createEmptyFile(parent, target.name); await this.check(); if (progress) await progress(0); }
      else await this.uploader.upload(target, source, () => this.check(), progress);
    }
    catch (error) {
      if (error instanceof OneDriveUploadExpiredError)
        return this.expiredUpload(key, source, parent, target.name, error, progress);
      if (error instanceof OneDriveUploadConflictError) {
        this.reset(); await this.check();
        if (await this.find(key)) return this.uploadFile(key, source, progress);
      }
      throw error;
    }
    finally { this.children.delete(parent); }
  }
  private async expiredUpload(key: string, source: FileSource, parent: string, name: string, error: OneDriveUploadExpiredError,
    progress?: (completed: number) => Promise<void>): Promise<void> {
    this.reset(); await this.check();
    const current = await this.find(key);
    if (current?.size === source.size) return this.uploadFile(key, source, progress);
    await this.uploader.clearAfterExpired({ driveId: this.driveId, parent, name }, source, () => this.check(), error);
    if (current) throw new Error('云端存在不同的同名文件，请处理冲突');
    throw error;
  }
  async move(from: string, to: string) {
    this.reset(); const entry = await this.find(from); if (!entry) throw new CloudObjectMissingError();
    const parts = this.components(to);
    if (parts.at(-1) !== this.components(from).at(-1)) throw new Error('网盘移动需要保留版本文件名');
    const destination = (await this.folder(parts.slice(0, -1), true))!;
    if (await this.named(destination, parts.at(-1)!)) throw new Error('云端目标存在同名文件，请先处理冲突');
    try { await this.check(); await this.api.moveItem(entry.id, destination, entry.etag); await this.check(); }
    finally { this.reset(); }
  }
}
