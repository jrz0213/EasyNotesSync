import ignore from 'ignore';
import { Buffer } from 'buffer';
import { hash, Storage } from './storage';
import { decodeJson, type Request } from './network';
import { FILE_CHUNK, FileStore, type FileSnapshot, type FileSource } from './file-io';
import type { StreamUpload } from './lfs-upload';
import type { TransferProgress } from './transfers';

export interface Pointer { oid: string; size: number }
interface Action { href: string; header?: Record<string, string> }
interface LfsObject extends Pointer { error?: { code: number; message: string }; actions?: { upload?: Action; download?: Action; verify?: Action } }
const encoder = new TextEncoder();
// requestUrl buffers the complete body and may create additional native copies.
export const MAX_BUFFERED_OBJECT = 128 * 1048576;
export const MIN_POINTER_BYTES = pointerBytes({ oid: '0'.repeat(64), size: 0 }).length;
export const MAX_POINTER_BYTES = 1024;
export function parsePointer(bytes: Uint8Array): Pointer | null {
  if (bytes.length < MIN_POINTER_BYTES || bytes.length > MAX_POINTER_BYTES) return null;
  const match = /^version https:\/\/git-lfs.github.com\/spec\/v1\noid sha256:([a-f0-9]{64})\nsize (\d+)\n$/.exec(new TextDecoder().decode(bytes));
  if (!match || !Number.isSafeInteger(Number(match[2]))) return null;
  return { oid: match[1], size: Number(match[2]) };
}
export function pointerBytes(pointer: Pointer): Uint8Array {
  return encoder.encode(`version https://git-lfs.github.com/spec/v1\noid sha256:${pointer.oid}\nsize ${pointer.size}\n`);
}
export function attributeLines(path: string, attributes: string): string[] {
  const result: string[] = [];
  for (const line of attributes.split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const match = /^("(?:[^"\\]|\\.)*"|\S+)\s+(.*)$/.exec(line);
    if (!match) continue;
    let pattern = match[1];
    if (pattern.startsWith('"')) {
      try { pattern = JSON.parse(pattern) as string; } catch { continue; }
    }
    if (!pattern || pattern.startsWith('!')) continue;
    if (ignore().add(pattern).ignores(path)) result.push(match[2]);
  }
  return result;
}
export function lfsAttribute(path: string, attributes: string): boolean | undefined {
  let tracked: boolean | undefined;
  for (const value of attributeLines(path, attributes)) {
    if (/(?:^|\s)filter=lfs(?:\s|$)/.test(value)) tracked = true;
    if (/(?:^|\s)(?:-filter|!filter|filter=(?!lfs\b)\S+)(?:\s|$)/.test(value)) tracked = false;
  }
  return tracked;
}
export function trackedByLfs(path: string, attributes: string): boolean { return lfsAttribute(path, attributes) === true; }

export class Lfs {
  /** Disabled per device; never changes the repository or shared settings. */
  transfersEnabled = true;
  private requireTransfers() { if (!this.transfersEnabled) throw new Error('此移动设备已停用 Git LFS，请在电脑处理或调整规则为不上传'); }
  prepareAuth: () => Promise<void> = async () => {};
  uploadOrder: (pointers: Pointer[]) => Iterable<Pointer> = pointers => pointers;
  uploadFile?: StreamUpload;
  uploadLargeFile?: StreamUpload;
  minimumStreamSize = FILE_CHUNK + 1;
  maximumStreamSize = Infinity;
  maximumBufferedObject = MAX_BUFFERED_OBJECT;
  manualSelectionSize = Infinity;
  repair?: (pointer: Pointer) => Promise<boolean>;
  downloadPart?: (url: string, headers: Record<string, string>, start: number, end: number, size: number) => Promise<Uint8Array>;
  checkpoint: () => Promise<void> = async () => {};
  constructor(private storage: Storage, private send: Request, private repository: () => string,
    private token: () => string, private report: (message: string) => void,
    private connection?: () => { url: string; username: string; provider: { name: string } },
    private transfer: <T>(pointer: Pointer, operation: (progress: (completed: number, details?: TransferProgress) => Promise<void>) => Promise<T>, direction?: 'upload' | 'download', path?: string, manual?: boolean) => Promise<T> = (_pointer, operation) => operation(async () => {})) {}
  objectPath(oid: string) { return `.easy-github/lfs/objects/${oid.slice(0, 2)}/${oid.slice(2, 4)}/${oid}`; }
  async clean(bytes: Uint8Array): Promise<Uint8Array> {
    if (parsePointer(bytes) || bytes.length === 0) return bytes;
    const pointer = { oid: await hash(bytes), size: bytes.length };
    const path = this.objectPath(pointer.oid);
    if (!await this.storage.adapter.exists(path)) await this.storage.write(path, bytes);
    return pointerBytes(pointer);
  }
  async batch(operation: 'upload' | 'download', pointers: Pointer[]): Promise<LfsObject[]> {
    if (!pointers.length) return [];
    this.requireTransfers();
    await this.prepareAuth();
    const connection = this.connection?.() ?? { url: `https://github.com/${this.repository()}.git`, username: 'x-access-token', provider: { name: 'GitHub' } };
    if (!connection.username || !this.token()) throw new Error('请先填写当前平台的 Git 账号和访问凭据');
    const result = decodeJson<{ transfer?: string; objects: LfsObject[] }>(await this.send(
      `${connection.url}/info/lfs/objects/batch`, 'POST', {
        Authorization: `Basic ${Buffer.from(`${connection.username}:${this.token()}`).toString('base64')}`,
        Accept: 'application/vnd.git-lfs+json', 'Content-Type': 'application/vnd.git-lfs+json',
      }, JSON.stringify({ operation, transfers: ['basic'], objects: pointers })), connection.provider.name);
    if (result.transfer && result.transfer !== 'basic') throw new Error('附件服务器返回了暂不支持的传输方式');
    for (const pointer of pointers) {
      const object = result.objects?.find(item => item.oid === pointer.oid && item.size === pointer.size);
      if (!object || object.error) throw new Error('大附件传输失败，请检查当前仓库的 LFS 权限、功能开通状态及剩余额度');
    }
    return result.objects;
  }
  private async action(action: Action, method: string, body?: Uint8Array | string) {
    if (new URL(action.href).protocol !== 'https:') throw new Error('附件服务器返回了不安全的下载地址');
    // Signed LFS URLs supply their own headers. Repository credentials stay on the batch endpoint.
    const result = await this.send(action.href, method, action.header ?? {}, body);
    if (result.status < 200 || result.status >= 300) throw new Error(`附件传输失败（${result.status}），稍后可重试`);
    return result;
  }
  async smudge(bytes: Uint8Array, name?: string): Promise<Uint8Array> {
    const pointer = parsePointer(bytes);
    if (!pointer) return bytes;
    this.requireTransfers();
    if (pointer.size > this.maximumBufferedObject) throw new Error('附件过大，当前操作无法安全读取；请使用支持分段下载的设备');
    const path = this.objectPath(pointer.oid);
    if (await this.storage.adapter.exists(path)) {
      const cached = await this.storage.read(path);
      if (cached.length === pointer.size && await hash(cached) === pointer.oid) return cached;
      await this.storage.remove(path);
    }
    return this.transfer(pointer, async () => {
      this.report(`正在下载附件（${(pointer.size / 1048576).toFixed(1)} MiB）`);
      const [object] = await this.batch('download', [pointer]);
      if (!object.actions?.download) throw new Error('远程仓库中缺少这个附件，请检查上传端是否完成附件上传');
      const response = await this.action(object.actions.download, 'GET');
      if (response.body.length !== pointer.size || await hash(response.body) !== pointer.oid) throw new Error('附件校验失败，请重新同步');
      await this.storage.write(path, response.body);
      return response.body;
    }, 'download', name);
  }
  /** Download large objects to a verified local cache without allocating their full contents. */
  async downloadToCache(pointer: Pointer, name?: string): Promise<FileSnapshot> {
    this.requireTransfers();
    if (!this.downloadPart) throw new Error('当前设备不支持分段下载附件');
    const files = new FileStore(this.storage, this.checkpoint);
    const path = this.objectPath(pointer.oid);
    const cached = await files.snapshot(path);
    if (cached?.size === pointer.size && cached.oid === pointer.oid) return cached;
    if (cached) await this.storage.remove(path);
    return this.transfer(pointer, async progress => {
      this.report(`正在下载附件（${(pointer.size / 1048576).toFixed(1)} MiB）`);
      const [object] = await this.batch('download', [pointer]);
      const action = object.actions?.download;
      if (!action) throw new Error('远程仓库中缺少这个附件，请检查上传端是否完成附件上传');
      if (new URL(action.href).protocol !== 'https:') throw new Error('附件服务器返回了不安全的下载地址');
      return files.download(path, pointer.size, pointer.oid,
        (start, end) => this.downloadPart!(action.href, action.header ?? {}, start, end, pointer.size), progress);
    }, 'download', name);
  }
  async upload(pointers: Pointer[], path?: string): Promise<void> {
    if (pointers.length) this.requireTransfers();
    const unique = [...new Map(pointers.map(pointer => [pointer.oid, pointer])).values()];
    const objects = new Map<string, LfsObject>();
    for (const pointer of this.uploadOrder(unique)) {
      if (!objects.has(pointer.oid)) {
        const batch = [...this.uploadOrder(unique.filter(item => !objects.has(item.oid)))].slice(0, 50);
        for (const object of await this.batch('upload', batch)) objects.set(object.oid, object);
      }
      const object = objects.get(pointer.oid)!;
      if (!object.actions?.upload) continue;
      const upload = object.actions.upload; const verify = object.actions.verify;
      await this.transfer(object, async progress => {
        this.report(`正在上传附件（${(object.size / 1048576).toFixed(1)} MiB）`);
        const path = this.objectPath(object.oid);
        if (this.uploadFile && object.size >= this.minimumStreamSize && (this.storage.adapter.openRead || this.storage.adapter.getResourcePath)) {
          if (object.size > this.maximumStreamSize) throw new Error(`当前设备的大附件上传暂限 ${Math.floor(this.maximumStreamSize / 1048576)} MiB，请使用电脑端上传`);
          const files = new FileStore(this.storage, this.checkpoint);
          let snapshot = await files.snapshot(path);
          if ((!snapshot || snapshot.size !== object.size || snapshot.oid !== object.oid) && await this.repair?.(object)) snapshot = await files.snapshot(path);
          if (!snapshot || snapshot.size !== object.size || snapshot.oid !== object.oid) {
            if (!this.uploadLargeFile || object.size < this.manualSelectionSize) throw new Error('本地附件校验失败，请从原设备恢复该版本后重试');
            const selected: FileSource = { oid: object.oid, size: object.size, sha1: '', requiresSelection: true,
              read: async () => { throw new Error('请选择附件原文件'); }, close: async () => {} };
            await this.uploadLargeFile(upload.href, upload.header ?? {}, selected, progress);
          } else {
            const source = await files.source(snapshot);
            try { await this.uploadFile(upload.href, upload.header ?? {}, source, progress); }
            finally { await source.close(); }
          }
        } else {
          if (object.size > this.maximumBufferedObject) throw new Error(`当前设备暂不支持安全上传超过 ${Math.floor(this.maximumBufferedObject / 1048576)} MiB 的 LFS 附件，请使用电脑端上传后再同步`);
          let bytes = await this.storage.adapter.exists(path) ? await this.storage.read(path) : undefined;
          if ((!bytes || bytes.length !== object.size || await hash(bytes) !== object.oid) && await this.repair?.(object)) bytes = await this.storage.read(path);
          if (!bytes) throw new Error('缺少待上传附件的本地副本，请从原设备恢复后重试');
          if (bytes.length !== object.size || await hash(bytes) !== object.oid) throw new Error('本地附件校验失败，请从原设备恢复该版本后重试');
          await this.action(upload, 'PUT', bytes);
        }
        if (verify) await this.action({ ...verify,
          header: { 'Content-Type': 'application/vnd.git-lfs+json', ...verify.header } },
        'POST', JSON.stringify({ oid: object.oid, size: object.size }));
      }, 'upload', path, path !== undefined);
    }
  }
}
