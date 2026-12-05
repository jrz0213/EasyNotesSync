import { Buffer } from 'buffer';
import type { CloudDrive } from './cloud';
import type { FileSource } from './file-io';

const MAX_BYTES = 12 * 1024 * 1024;
export const MAX_CONFIG_PACKAGE_BYTES = MAX_BYTES * 2;
const validKey = /^(objects\/[a-f0-9]{64}|config-backups\/[a-f0-9-]{36})$/;
const gitCredentialNames = new Set(['github', 'codeup', 'gitee', 'gitlab', 'ssh-private-key']);

export class ConfigPackage implements CloudDrive {
  static checkSize(size: number) {
    if (size > MAX_BYTES) throw new Error('配置包超过 12 MiB，请减少选中的文件');
  }
  private entries = new Map<string, Uint8Array>();
  private credentials = new Map<string, string>();
  private size = 0;
  constructor(bytes?: Uint8Array) {
    if (!bytes) return;
    if (bytes.length > MAX_CONFIG_PACKAGE_BYTES) throw new Error('配置包过大');
    const pack = (() => {
      try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
      catch { throw new Error('配置包格式有误'); }
    })();
    if (pack?.plugin === 'easynotessync' && pack.settings) throw new Error('这是 EasyNotesSync 配置，请使用「导入本插件配置」');
    if (pack?.version !== 1 || !Array.isArray(pack.objects)) throw new Error('配置包格式有误');
    if (pack.credentials !== undefined) {
      if (!Array.isArray(pack.credentials)) throw new Error('配置包凭据格式有误');
      for (const item of pack.credentials) {
        if (!Array.isArray(item) || item.length !== 2 || typeof item[0] !== 'string' || typeof item[1] !== 'string') throw new Error('配置包凭据格式有误');
        this.setCredential(item[0], item[1]);
      }
    }
    for (const entry of pack.objects) {
      if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string' || typeof entry[1] !== 'string'
        || entry[1].length % 4 !== 0 || !/^[a-z0-9+/]*={0,2}$/i.test(entry[1])) throw new Error('配置包内容有误');
      const encoded = entry[1];
      const padding = encoded.endsWith('==') ? 2 : encoded.endsWith('=') ? 1 : 0;
      ConfigPackage.checkSize(this.size + encoded.length / 4 * 3 - padding);
      this.add(entry[0], Buffer.from(encoded, 'base64'));
    }
  }
  private add(key: string, bytes: Uint8Array) {
    if (!validKey.test(key) || this.entries.has(key)) throw new Error('配置包包含无效或重复的记录');
    ConfigPackage.checkSize(this.size + bytes.length);
    this.entries.set(key, bytes);
    this.size += bytes.length;
  }
  async upload(key: string, bytes: Uint8Array) {
    if (!this.entries.has(key)) this.add(key, bytes);
  }
  async uploadFile(key: string, source: FileSource, progress?: (completed: number) => Promise<void>) {
    if (!this.entries.has(key)) {
      ConfigPackage.checkSize(this.size + source.size);
      const bytes = await source.read(0, source.size);
      if (bytes.length !== source.size) throw new Error('配置文件读取不完整');
      this.add(key, bytes);
    }
    await progress?.(source.size);
  }
  async download(key: string) {
    const bytes = this.entries.get(key);
    if (!bytes) throw new Error('配置包缺少文件');
    return bytes;
  }
  async list(prefix: string) { return [...this.entries.keys()].filter(key => key.startsWith(prefix + '/')); }
  async move() { throw new Error('配置包不支持移动记录'); }
  setCredential(name: string, value: string) {
    if (!gitCredentialNames.has(name) || !value || value.length > 65536 || this.credentials.has(name)) throw new Error('配置包凭据格式有误');
    this.credentials.set(name, value);
  }
  getCredentials() { return new Map(this.credentials); }
  encode() {
    return new TextEncoder().encode(JSON.stringify({ version: 1,
      objects: [...this.entries].map(([key, bytes]) => [key, Buffer.from(bytes).toString('base64')]),
      ...(this.credentials.size ? { credentials: [...this.credentials] } : {}) }));
  }
}
