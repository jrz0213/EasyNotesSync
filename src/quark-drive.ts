import { Quark, type QuarkUploadSession } from './quark';
import type { QuarkFile } from './quark';
import { Storage, hash } from './storage';
import { CloudObjectMissingError, type CloudDrive } from './cloud';
import { FileStore, type FileSource } from './file-io';
import createHash from 'sha.js';

const LEGACY_PART_SIZE = 8 * 1048576;
export const QUARK_PART_MIB = 40;
export const QUARK_THRESHOLD_MIB = 50;
const PART_SIZE = QUARK_PART_MIB * 1048576;
const MAX_PART_SIZE = 50 * 1048576;
const MOBILE_WHOLE_LIMIT = 100 * 1048576;
const MANIFEST_MAGIC = 'easy-git-quark-parts/v1\n';
interface PartsManifest { oid: string; size: number; parts: string[]; chunkSize?: number; modifiedAt?: number; createdAt?: number }

export class QuarkDrive implements CloudDrive {
  private folders = new Map<string, string>();
  private children = new Map<string, QuarkFile[]>();
  constructor(private api: Quark, private storage: Storage, private root: string, private identity: string,
    private checkpoint: () => Promise<void> = async () => {}, readonly assertConnection: () => void = () => {},
    private chunkSettings: () => { enabled: boolean; threshold: number; partSize?: number } = () => ({ enabled: true, threshold: QUARK_THRESHOLD_MIB * 1048576 }),
    private mobile = false) { this.folders.set('', root); }
  reset() { this.folders.clear(); this.folders.set('', this.root); this.children.clear(); }
  private async entries(parent: string) {
    this.assertConnection();
    if (!this.children.has(parent)) {
      const entries = await this.api.list(parent);
      this.assertConnection(); this.children.set(parent, entries);
    }
    return this.children.get(parent)!;
  }
  private components(key: string) {
    const parts = key.split('/');
    if (parts.some(part => !part || part === '.' || part === '..' || part.includes('\\'))) throw new Error('云端路径有误');
    if (parts[0] === 'objects') return ['上传', ...parts.slice(1)];
    if (parts[0] === 'manual') return ['上传', '手动', ...parts.slice(1)];
    if (parts[0] === 'Trash') return parts;
    return ['.easy-sync', ...parts];
  }
  private folderCreation: Promise<unknown> = Promise.resolve();
  private folder(parts: string[], create: boolean) {
    if (!create) return this.resolveFolder(parts, false);
    const result = this.folderCreation.then(() => this.resolveFolder(parts, true));
    this.folderCreation = result.catch(() => {});
    return result;
  }
  private async resolveFolder(parts: string[], create: boolean): Promise<string | null> {
    let fid = this.root;
    for (let index = 0; index < parts.length; index++) {
      this.assertConnection();
      const key = parts.slice(0, index + 1).join('/');
      if (this.folders.has(key)) { fid = this.folders.get(key)!; continue; }
      const named = (await this.entries(fid)).filter(file => file.file_name === parts[index]);
      if (named.some(file => !file.dir)) throw new Error('云端同步目录被同名文件占用，请先整理');
      const matches = named.filter(file => file.dir);
      if (matches.length > 1) throw new Error('云端存在同名同步目录，请先整理');
      const found = matches[0]?.fid ?? (create ? (await this.api.createFolder(fid, parts[index])).fid : null);
      this.assertConnection();
      if (!found) return null;
      if (!matches.length) this.children.delete(fid);
      fid = found; this.folders.set(key, fid);
    }
    return fid;
  }
  async list(prefix: string) {
    const folder = await this.folder(this.components(prefix), false);
    if (!folder) return [];
    const files = (await this.entries(folder)).filter(file => !file.dir);
    if (new Set(files.map(file => file.file_name)).size !== files.length) throw new Error('云端存在同名同步文件，请先整理');
    return files.map(file => `${prefix}/${file.file_name}`);
  }
  private async find(key: string) {
    const parts = this.components(key); const parent = await this.folder(parts.slice(0, -1), false);
    if (!parent) return null;
    const named = (await this.entries(parent)).filter(file => file.file_name === parts.at(-1));
    if (named.some(file => file.dir)) throw new Error('云端同步文件被同名目录占用，请先整理');
    const matches = named.filter(file => !file.dir);
    if (matches.length > 1) throw new Error('云端存在同名同步文件，请先整理');
    return matches[0] ?? null;
  }
  async download(key: string) {
    const file = await this.find(key); if (!file) throw new CloudObjectMissingError();
    if (file.size > 4 * 1048576) throw new Error('请使用附件分段下载接口');
    this.assertConnection(); const bytes = await this.api.download(file.fid); this.assertConnection(); return bytes;
  }
  private async manifest(key: string, file: QuarkFile, expectedOid?: string): Promise<PartsManifest | null> {
    const object = key.startsWith('objects/');
    const oid = object ? key.slice(8) : /^(manual|Trash)\//.test(key) ? expectedOid ?? '' : '';
    if (!/^[a-f0-9]{64}$/.test(oid) || file.size > 1048576) return null;
    const bytes = await this.api.download(file.fid);
    if (await hash(bytes) === oid) return null;
    const text = new TextDecoder().decode(bytes);
    if (!text.startsWith(MANIFEST_MAGIC)) {
      if (!object) return null;
      throw new Error('云端附件校验失败');
    }
    let data: PartsManifest;
    try { data = JSON.parse(text.slice(MANIFEST_MAGIC.length)); } catch { throw new Error('云端分片记录损坏'); }
    const chunkSize = data.chunkSize ?? LEGACY_PART_SIZE;
    if (!Number.isSafeInteger(chunkSize) || chunkSize < 1048576 || chunkSize > MAX_PART_SIZE || data.oid !== oid || !Number.isSafeInteger(data.size) || data.size <= 0 ||
      !Array.isArray(data.parts) || data.parts.length !== Math.ceil(data.size / chunkSize) ||
      data.parts.length > 10000 || data.parts.some(part => typeof part !== 'string' || !/^[a-f0-9]{64}$/.test(part))) throw new Error('云端分片记录无效');
    return data;
  }
  async stat(key: string) { const file = await this.find(key); if (!file) return null; const manifest = await this.manifest(key, file); return { size: manifest?.size ?? file.size }; }
  async downloadFile(key: string, path: string, progress: (completed: number) => Promise<void>, oid = key.split('/').at(-1)!) {
    const file = await this.find(key); if (!file) throw new CloudObjectMissingError();
    const manifest = await this.manifest(key, file, oid);
    if (manifest) {
      if (manifest.oid !== oid) throw new Error('云端分片版本不匹配');
      const links = new Map<number, Awaited<ReturnType<Quark['downloadLink']>>>();
      const chunkSize = manifest.chunkSize ?? LEGACY_PART_SIZE;
      return new FileStore(this.storage, async () => { this.assertConnection(); await this.checkpoint(); }).download(path, manifest.size, oid,
        async (start, end) => {
          const result = new Uint8Array(end - start);
          for (let position = start; position < end;) {
          const index = Math.floor(position / chunkSize); const offset = index * chunkSize;
          const limit = Math.min(end, offset + chunkSize);
          const partKey = `quark-parts/${oid}/${index}-${manifest.parts[index]}`;
          let part = await this.find(partKey);
          for (let attempt = 0; !part && attempt < 4; attempt++) {
            await this.checkpoint(); this.assertConnection();
            await new Promise(resolve => setTimeout(resolve, 500 * (attempt + 1)));
            this.children.clear(); part = await this.find(partKey);
          }
          if (!part || part.size !== Math.min(chunkSize, manifest.size - offset)) throw new Error(`云端第 ${index + 1} 个分片缺失或大小不符，请稍后重试`);
          let link = links.get(index) ?? await this.api.downloadLink(part.fid); links.set(index, link);
          let bytes: Uint8Array;
          try { bytes = await this.api.downloadPart(link, position - offset, limit - offset, part.size); }
          catch (error) {
            if (![401, 403].includes((error as { status?: number }).status ?? 0)) throw error;
            link = await this.api.downloadLink(part.fid); links.set(index, link);
            bytes = await this.api.downloadPart(link, position - offset, limit - offset, part.size);
          }
          result.set(bytes, position - start); position = limit;
          }
          return result;
        }, progress);
    }
    if (this.mobile && file.size > MOBILE_WHOLE_LIMIT) throw new Error('手机端同步超过 100 MiB 的文件需要分片，请在电脑端确认并重新上传分片版本');
    this.assertConnection();
    let link = await this.api.downloadLink(file.fid);
    this.assertConnection();
    if (link.size !== undefined && link.size !== file.size) throw new Error('远程附件大小发生变化');
    return new FileStore(this.storage, async () => { this.assertConnection(); await this.checkpoint(); this.assertConnection(); }).download(path, file.size, oid,
      async (start, end) => {
        this.assertConnection();
        try { return await this.api.downloadPart(link, start, end, file.size); }
        catch (error) {
          this.assertConnection();
          if (![401, 403].includes((error as { status?: number }).status ?? 0)) throw error;
          link = await this.api.downloadLink(file.fid);
          this.assertConnection();
          if (link.size !== undefined && link.size !== file.size) throw new Error('远程附件大小发生变化');
          return this.api.downloadPart(link, start, end, file.size);
        }
      }, progress);
  }
  async upload(key: string, bytes: Uint8Array, progress?: (completed: number) => Promise<void>) {
    const source = await new FileStore(this.storage, this.checkpoint).uploadSource(bytes);
    try { await this.uploadFile(key, source, progress); } finally { await source.close(); }
  }
  async archiveSplitObject(oid: string, id: string) {
    this.assertConnection();
    const key = `objects/${oid}`;
    const file = await this.find(key);
    if (!file) return false;
    const manifest = await this.manifest(key, file);
    if (!manifest) return false;
    this.assertConnection();
    await this.upload(`Trash/${id}`, new TextEncoder().encode(MANIFEST_MAGIC + JSON.stringify(manifest)));
    return true;
  }
  private uploadsByContent = new Map<string, Promise<void>>();
  async uploadFile(key: string, source: FileSource, progress?: (completed: number) => Promise<void>) {
    // Equal content shares remote parts and local verification paths.
    const previous = this.uploadsByContent.get(source.oid);
    const task = (previous ?? Promise.resolve()).catch(() => {}).then(() => this.uploadContent(key, source, progress));
    this.uploadsByContent.set(source.oid, task);
    try { await task; }
    finally { if (this.uploadsByContent.get(source.oid) === task) this.uploadsByContent.delete(source.oid); }
  }
  private async uploadContent(key: string, source: FileSource, progress?: (completed: number) => Promise<void>) {
    this.assertConnection();
    const settings = this.chunkSettings();
    const partSize = settings.partSize ?? PART_SIZE;
    if (!Number.isSafeInteger(partSize) || partSize < 1048576 || partSize > MAX_PART_SIZE) throw new Error('夸克分片大小无效');
    const manual = key.startsWith('manual/');
    const splittable = manual || key === `objects/${source.oid}`;
    const needsMobileParts = this.mobile && source.size > MOBILE_WHOLE_LIMIT;
    if (manual && !settings.enabled) throw new Error('请先开启夸克分片，才能手动上传');
    if (splittable && needsMobileParts && !settings.enabled) throw new Error('手机端同步超过 100 MiB 的文件需要开启分片');
    if (splittable && /^[a-f0-9]{64}$/.test(source.oid) && settings.enabled && (source.size > settings.threshold || needsMobileParts)) {
      if (Math.ceil(source.size / partSize) > 10000) throw new Error('文件分片数量超出限制');
      const previous = await this.find(key);
      if (previous) {
        await this.verifyExisting(key, source);
        if (progress) await progress(source.size); return;
      }
      const hashes: string[] = []; const whole = createHash('sha256');
      for (let start = 0; start < source.size; start += partSize) {
        this.assertConnection(); await this.checkpoint();
        const bytes = await source.read(start, Math.min(source.size, start + partSize));
        if (bytes.length !== Math.min(partSize, source.size - start)) throw new Error('文件分片读取不完整');
        whole.update(bytes); const oid = createHash('sha256').update(bytes).digest('hex'); hashes.push(oid);
        const sha1 = createHash('sha1').update(bytes).digest('hex');
        const part: FileSource = { size: bytes.length, oid, sha1, read: async (a, b) => bytes.subarray(a, b), close: async () => {} };
        await this.uploadWhole(`quark-parts/${source.oid}/${hashes.length - 1}-${oid}`, part,
          progress ? async count => progress(start + count) : undefined);
      }
      if (whole.digest('hex') !== source.oid) throw new Error('文件在上传期间发生变化，请重试');
      const manifest = new TextEncoder().encode(MANIFEST_MAGIC + JSON.stringify({
        oid: source.oid, size: source.size, chunkSize: partSize, parts: hashes,
        modifiedAt: source.identity?.mtime, createdAt: source.identity?.ctime,
      } satisfies PartsManifest));
      if (manifest.length > 1048576 || hashes.length > 10000) throw new Error('文件分片数量超出限制');
      const files = new FileStore(this.storage, this.checkpoint);
      const manifestSource = await files.source(await files.store(manifest));
      try { await this.uploadWhole(key, manifestSource); } finally { await manifestSource.close(); }
      return;
    }
    await this.uploadWhole(key, source, progress);
  }
  private async uploadWhole(key: string, source: FileSource, progress?: (completed: number) => Promise<void>) {
    this.assertConnection();
    const record = `.easy-github/quark-uploads/${await hash(new TextEncoder().encode(`${this.identity}/${key}`))}.json`;
    const previous = await this.find(key);
    if (previous) {
      if (previous.size !== source.size && (!key.startsWith('manual/') || !await this.manifest(key, previous, source.oid))) {
        throw new Error('云端同名版本大小不同，请处理冲突');
      }
      await this.verifyExisting(key, source);
      await this.storage.remove(`${record}.tmp`);
      await this.storage.remove(record);
      if (progress) await progress(source.size); return;
    }
    const parts = this.components(key); const parent = (await this.folder(parts.slice(0, -1), true))!;
    const name = parts.at(-1)!;
    const old = await this.storage.json<QuarkUploadSession>(record) ?? undefined;
    this.assertConnection();
    let pending = Promise.resolve(); let progressError: unknown;
    let fid: string;
    try {
      fid = await this.api.upload(parent, name, source,
        async session => { this.assertConnection(); await this.storage.atomicJson(record, session); this.assertConnection(); },
        completed => { if (progress) pending = pending.then(() => progress(completed)).catch(error => { progressError = error; }); }, old);
    } catch (error) {
      this.children.delete(parent);
      await pending;
      throw error;
    }
    this.assertConnection();
    this.children.get(parent)?.push({ fid, file_name: name, size: source.size, dir: false });
    await pending;
    if (progressError) throw progressError;
    await this.storage.remove(`${record}.tmp`);
    await this.storage.remove(record);
  }
  private async verifyExisting(key: string, source: FileSource) {
    const verification = `.easy-github/cloud-verify/${crypto.randomUUID()}`;
    try {
      const existing = await this.downloadFile(key, verification, async () => {}, source.oid);
      if (existing.size !== source.size || existing.oid !== source.oid) throw new Error('云端同名版本内容不同，请处理冲突');
    } finally { await this.storage.remove(verification); }
  }
  async move(from: string, to: string) {
    const source = await this.find(from); if (!source) throw new Error('移动的云端文件不存在');
    const parts = this.components(to); const destination = (await this.folder(parts.slice(0, -1), true))!;
    if (parts.at(-1) !== this.components(from).at(-1)) throw new Error('网盘移动需要保留版本文件名');
    this.assertConnection();
    const result = await this.api.move(source.fid, destination);
    this.assertConnection();
    if (!result.finish) throw new Error('网盘移动尚未完成，请重试');
    this.children.clear();
  }
}
