import type { CloudDrive } from './cloud';
import { CloudObjectMissingError } from './cloud';
import type { Dropbox, DropboxConnection, DropboxEntry } from './dropbox';
import type { DropboxResumableUpload } from './dropbox-resume';
import { downloadDropboxFile } from './dropbox-download';
import { DROPBOX_CHUNK, dropboxContentHash } from './dropbox-content-hash';
import { FileStore, type FileSource } from './file-io';
import { hash, Storage } from './storage';
import { Buffer } from 'buffer';
import type { Request } from './network';

/** Dropbox adapter scoped to a selected folder within the app folder. */
export class DropboxDrive implements CloudDrive {
  private entries = new Map<string, Promise<DropboxEntry[]>>();
  constructor(private api: Dropbox, private storage: Storage, private uploader: DropboxResumableUpload,
    private send: Request, private prepare: () => Promise<DropboxConnection>, private assertLive: () => void,
    private checkpoint: () => Promise<void> = async () => {}, private root = '',
    private network?: (read: () => Promise<Uint8Array>) => Promise<Uint8Array>) {
    if (root && (!root.startsWith('/') || root.endsWith('/') || root.split('/').slice(1).some(part => !part || part === '.' || part === '..' || /[\\\x00-\x1f]/.test(part)))) throw new Error('Dropbox 同步目录无效');
  }
  reset() { this.entries.clear(); }
  assertConnection() { this.assertLive(); }
  private async check() { this.assertLive(); await this.checkpoint(); this.assertLive(); }
  private path(key: string) {
    const parts = key.split('/');
    if (parts.some(part => !part || part === '.' || part === '..' || /[\\\x00-\x1f]/.test(part))) throw new Error('Dropbox 路径无效');
    return `${this.root}/EasyNotesSync/${parts.join('/')}`;
  }
  private async children(path: string): Promise<DropboxEntry[]> {
    await this.check();
    let pending = this.entries.get(path);
    if (!pending) {
      pending = this.api.listEntries(path).then(list => {
        const names = list.map(entry => entry.name.toLowerCase());
        if (new Set(names).size !== names.length) throw new Error('Dropbox 存在同名文件');
        return list;
      });
      this.entries.set(path, pending);
    }
    try {
      const list = await pending;
      await this.check();
      return this.entries.get(path) === pending ? list : this.children(path);
    } catch (error) {
      if (this.entries.get(path) === pending) this.entries.delete(path);
      throw error;
    }
  }
  private async folder(path: string, create: boolean) {
    let parent = '';
    for (const part of path.split('/').filter(Boolean)) {
      const found = (await this.children(parent)).find(entry => entry.name.toLowerCase() === part.toLowerCase());
      if (found && (found.kind !== 'folder' || found.name !== part)) throw new Error('Dropbox 目录被同名项目占用');
      const next = `${parent}/${part}`;
      if (!found) {
        if (!create) return false;
        try { await this.api.createFolder(next); }
        catch (error) {
          this.entries.delete(parent);
          const current = (await this.children(parent)).find(entry => entry.name === part && entry.kind === 'folder');
          if (!current) throw error;
        }
        this.entries.delete(parent);
      }
      parent = next;
    }
    return true;
  }
  private async find(key: string) {
    const path = this.path(key); const index = path.lastIndexOf('/'); const parent = path.slice(0, index);
    if (!await this.folder(parent, false)) return null;
    const name = path.slice(index + 1);
    const entry = (await this.children(parent)).find(item => item.name.toLowerCase() === name.toLowerCase());
    if (entry && (entry.name !== name || entry.kind !== 'file')) throw new Error('Dropbox 文件被同名项目占用');
    return entry?.kind === 'file' ? entry : null;
  }
  async list(prefix: string) {
    const path = this.path(prefix); if (!await this.folder(path, false)) return [];
    return (await this.children(path)).filter(item => item.kind === 'file').map(item => `${prefix}/${item.name}`);
  }
  async stat(key: string) { const entry = await this.find(key); return entry ? { size: entry.size } : null; }
  async download(key: string) {
    const entry = await this.find(key); if (!entry) throw new CloudObjectMissingError();
    if (entry.size > DROPBOX_CHUNK) throw new Error('Dropbox 元数据文件过大');
    const connection = await this.prepare(); await this.check();
    const result = await this.send('https://content.dropboxapi.com/2/files/download', 'POST',
      { Authorization: `Bearer ${connection.accessToken}`, 'Dropbox-API-Arg': JSON.stringify({ path: `rev:${entry.rev}` }) });
    await this.check();
    const header = Object.entries(result.headers).find(([name]) => name.toLowerCase() === 'dropbox-api-result')?.[1];
    let metadata: { id?: string; rev?: string; size?: number; content_hash?: string }; try { metadata = JSON.parse(header ?? ''); } catch { throw new Error('Dropbox 下载版本信息有误'); }
    if (result.status !== 200 || !metadata || metadata.id !== entry.id || metadata.rev !== entry.rev || metadata.size !== entry.size || result.body.length !== entry.size) throw new Error('Dropbox 下载内容或版本不一致');
    if (metadata.content_hash !== undefined) {
      // Metadata fits in one Dropbox hash block. An empty file has no blocks.
      const block = entry.size ? Buffer.from(await hash(result.body), 'hex') : new Uint8Array();
      if (await hash(block) !== metadata.content_hash) throw new Error('Dropbox 下载内容或版本不一致');
      await this.check();
    }
    return result.body;
  }
  async downloadFile(key: string, path: string, progress: (completed: number) => Promise<void>) {
    const oid = key.split('/').at(-1)!;
    const entry = await this.find(key); if (!entry) throw new CloudObjectMissingError();
    if (!/^[a-f0-9]{64}$/.test(oid)) throw new Error('Dropbox 文件校验信息无效');
    const auth = await this.prepare(); await this.check();
    return downloadDropboxFile(new FileStore(this.storage, () => this.check()), path, auth.accessToken,
      { id: entry.id, rev: entry.rev, size: entry.size, oid }, () => this.check(), progress, undefined, this.network);
  }
  async upload(key: string, bytes: Uint8Array, progress?: (completed: number) => Promise<void>) {
    const source = await new FileStore(this.storage, () => this.check()).uploadSource(bytes);
    try { await this.uploadFile(key, source, progress); } finally { await source.close(); }
  }
  async uploadFile(key: string, source: FileSource, progress?: (completed: number) => Promise<void>) {
    const existing = await this.find(key);
    if (existing) {
      if (existing.size !== source.size) throw new Error('Dropbox 已有不同内容的同名文件');
      const auth = await this.prepare();
      await this.check();
      const remoteHash = await this.api.currentContentHash(existing);
      await this.check();
      if (remoteHash !== null) {
        if (await dropboxContentHash(source, () => this.check()) !== remoteHash) throw new Error('Dropbox 已有不同内容的同名文件');
      } else {
        const temporary = `.easy-github/cloud-verify/${crypto.randomUUID()}`;
        try {
          await downloadDropboxFile(new FileStore(this.storage, () => this.check()), temporary, auth.accessToken,
            { id: existing.id, rev: existing.rev, size: existing.size, oid: source.oid }, () => this.check(), async () => {});
        } finally { await this.storage.remove(temporary); }
      }
      await this.uploader.clearAfterVerified({ accountId: auth.accountId, path: this.path(key) }, source, () => this.check());
      await progress?.(source.size); return;
    }
    const path = this.path(key); const parent = path.slice(0, path.lastIndexOf('/'));
    await this.folder(parent, true); const auth = await this.prepare(); await this.check();
    try { await this.uploader.upload({ accountId: auth.accountId, path }, auth.accessToken, source, () => this.check(), progress); }
    finally { this.entries.delete(parent); }
    await this.uploader.clearAfterVerified({ accountId: auth.accountId, path }, source, () => this.check());
  }
  async move(from: string, to: string): Promise<void> {
    if (!from.startsWith('staging/') || !to.startsWith('Trash/') || from.slice('staging/'.length) !== to.slice('Trash/'.length)) throw new Error('Dropbox 归档路径无效');
    this.reset(); const source = await this.find(from); if (!source) throw new CloudObjectMissingError();
    const destination = this.path(to); const parent = destination.slice(0, destination.lastIndexOf('/'));
    if (await this.find(to)) throw new Error('Dropbox 归档目标已存在');
    await this.folder(parent, true); await this.check();
    try { await this.api.moveFile(source.id, destination, source.rev); await this.check(); }
    finally { this.reset(); }
  }
}
