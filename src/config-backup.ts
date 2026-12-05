import { FileInstallConflict, FileStore, type FileSnapshot } from './file-io';
import { safePath, Storage } from './storage';
import type { CloudDrive } from './cloud';
import { Transfers } from './transfers';
import { ConfigPackage } from './config-package';

export interface BackupEntry { path: string; oid: string; size: number }
export interface BackupManifest { version: 1; id: string; createdAt: number; files: BackupEntry[] }
const ownPluginData = /^plugins\/(?:easynotessync|easy-github)\/data\.json$/i;
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const localIdentityKeys = ['tokenSecret', 'keySecret', 'publicKey', 'providerSecrets', 'gitlabClientId', 'quark', 'onedrive', 'cloudProvider',
  'dropboxSecret', 'dropboxAppKey', 'dropboxFolders', 'googleDriveSecret', 'googleDriveClientId', 'jianguoyunSecret', 'webdavSecret'] as const;
const localGitKeys = ['parentBinding', 'commitWholeRepository', 'provider', 'gitUsername', 'repositoryMode', 'existingRemote',
  'existingRemoteBranch', 'repository', 'branch', 'gitBackend', 'routingIgnoreScope', 'lastSuccess', 'retryPending'] as const;

function preserveLocalKeys(data: Record<string, unknown>, current: Record<string, unknown> = {}) {
  for (const name of localIdentityKeys) {
    if (Object.hasOwn(current, name)) data[name] = current[name]; else delete data[name];
  }
  if (data.settings !== undefined && (!data.settings || typeof data.settings !== 'object' || Array.isArray(data.settings)))
    throw new Error('插件配置格式有误');
  if (data.settings === undefined && current.settings) data.settings = {};
  if (data.settings && typeof data.settings === 'object' && !Array.isArray(data.settings)) {
    const settings = data.settings as Record<string, unknown>;
    const local = current.settings as Record<string, unknown> | undefined;
    for (const name of localGitKeys) {
      if (local && Object.hasOwn(local, name)) settings[name] = local[name]; else delete settings[name];
    }
  }
}
export function ownPluginPackage(path: string) {
  return /^plugins\/(?:easynotessync|easy-github)\/(main\.js|styles\.css|manifest\.json)$/i.test(path);
}

function validatePath(path: string) {
  if (!path || safePath(path) !== path || path.split('/').some(part => /[<>:"|?*]|[. ]$/.test(part)
    || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) throw new Error('配置备份包含无效路径');
}

/** Explicitly selected configuration files are saved independently of ordinary sync. */
export class ConfigBackup {
  private files: FileStore;
  constructor(private storage: Storage, private drive: CloudDrive, private transfers: Transfers, private connection: string, private configDir = '.obsidian', private scope?: string) {
    if (!configDir || safePath(configDir) !== configDir) throw new Error('配置目录无效');
    this.files = new FileStore(storage, async () => { this.drive.assertConnection?.(); await transfers.wait(); this.drive.assertConnection?.(); }, path => {
      this.drive.assertConnection?.();
      if (!path.startsWith(`${this.configDir}/`)) throw new Error('配置恢复路径无效');
      validatePath(path.slice(this.configDir.length + 1));
    }, '.easy-github/config-installs', '.easy-github/config-recovery', this.scope);
  }
  async publish(directory: string, paths: string[]) {
    this.drive.assertConnection?.();
    if (!directory || safePath(directory) !== directory) throw new Error('配置目录无效');
    const entries: BackupEntry[] = [];
    const names = new Set<string>();
    const distinctSizes = new Set<number>();
    let minimumPackageBytes = 0;
    this.drive.reset?.();
    for (const path of paths) {
      validatePath(path);
      if (ownPluginPackage(path)) throw new Error('配置备份会跳过本插件的安装文件');
      const key = path.toLowerCase();
      if (names.has(key)) throw new Error('配置备份包含重复文件名');
      names.add(key);
      if (this.drive instanceof ConfigPackage && !ownPluginData.test(path)) {
        const stat = await this.storage.adapter.stat(`${directory}/${path}`);
        if (stat?.type === 'file' && !distinctSizes.has(stat.size)) {
          // Identical content is stored only once, but files of different sizes cannot be identical.
          distinctSizes.add(stat.size);
          minimumPackageBytes += stat.size;
          ConfigPackage.checkSize(minimumPackageBytes);
        }
      }
    }
    for (const path of paths) {
      let file = await this.files.snapshot(`${directory}/${path}`);
      if (!file) throw new Error(`配置文件已不存在：${path}`);
      if (ownPluginData.test(path)) {
        if (!file.bytes) throw new Error('插件配置文件过大，无法筛选本机连接信息');
        const data = JSON.parse(new TextDecoder().decode(file.bytes)) as Record<string, unknown>;
        if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('插件配置格式有误');
        preserveLocalKeys(data);
        file = await this.files.store(encode(data));
      }
      await this.upload(file, path);
      entries.push({ path, oid: file.oid, size: file.size });
    }
    if (!entries.length) throw new Error('请选择要上传的配置文件');
    const manifest: BackupManifest = { version: 1, id: crypto.randomUUID(), createdAt: Date.now(), files: entries };
    this.drive.assertConnection?.();
    await this.drive.upload(`config-backups/${manifest.id}`, encode(manifest));
    return manifest;
  }
  private async upload(file: FileSnapshot, path: string) {
    await this.transfers.run(this.connection, path, file.size, async progress => {
      if (this.drive.uploadFile) {
        const source = await this.files.source(file);
        try { await this.drive.uploadFile(`objects/${file.oid}`, source, progress); } finally { await source.close(); }
      } else {
        if (!file.bytes) throw new Error('当前网盘缺少文件分段上传功能');
        await this.drive.upload(`objects/${file.oid}`, file.bytes, progress);
      }
    }, { manual: true, connectionId: this.scope });
  }
  private async readManifest(name: string) {
    if (!/^config-backups\/[a-f0-9-]{36}$/.test(name)) throw new Error('配置备份清单格式有误');
    const manifest = JSON.parse(new TextDecoder().decode(await this.drive.download(name))) as BackupManifest;
    if (!manifest || manifest.version !== 1 || typeof manifest.id !== 'string' || name !== `config-backups/${manifest.id}`
      || !/^[a-f0-9-]{36}$/.test(manifest.id) || !Number.isSafeInteger(manifest.createdAt) || !Array.isArray(manifest.files)) throw new Error('配置备份清单格式有误');
    const names = new Set<string>();
    for (const file of manifest.files) {
      if (!file || typeof file.path !== 'string') throw new Error('配置备份文件信息有误');
      validatePath(file.path);
      if (names.has(file.path.toLowerCase()) || !/^[a-f0-9]{64}$/.test(file.oid) || !Number.isSafeInteger(file.size) || file.size < 0) throw new Error('配置备份文件信息有误');
      names.add(file.path.toLowerCase());
    }
    for (const path of names) {
      const parts = path.split('/');
      if (parts.some((_, index) => index > 0 && names.has(parts.slice(0, index).join('/')))) throw new Error('配置备份存在文件与目录冲突');
    }
    return manifest;
  }
  private async manifestNames() {
    this.drive.assertConnection?.();
    this.drive.reset?.();
    const names = await this.drive.list('config-backups');
    this.drive.assertConnection?.();
    return names;
  }
  async hasBackupEntries() {
    return (await this.manifestNames()).length > 0;
  }
  async list(onUnavailable?: (error: unknown) => void, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const result: BackupManifest[] = [];
    for (const name of await this.manifestNames()) {
      signal?.throwIfAborted();
      this.drive.assertConnection?.();
      try { result.push(await this.readManifest(name)); }
      catch (error) { signal?.throwIfAborted(); if (!onUnavailable) throw error; onUnavailable(error); }
    }
    signal?.throwIfAborted();
    return result.sort((a, b) => b.createdAt - a.createdAt);
  }
  async stage(id: string, paths: string[]) {
    this.drive.assertConnection?.();
    this.drive.reset?.();
    const manifest = await this.readManifest('config-backups/' + id);
    const available = new Set(manifest.files.map(file => file.path));
    const selected = new Set(paths);
    if (!selected.size || selected.size !== paths.length || paths.some(path => !available.has(path))) throw new Error('请选择备份中的文件');
    if (paths.some(ownPluginPackage)) throw new Error('不能通过配置恢复覆盖本插件安装文件');
    const directory = `.easy-github/config-backups/${manifest.id}`;
    for (const file of manifest.files.filter(item => selected.has(item.path))) {
      const target = `${directory}/${file.path}`;
      await this.transfers.run(this.connection, file.path, file.size, async progress => {
        if (this.drive.downloadFile) {
          const snapshot = await this.drive.downloadFile(`objects/${file.oid}`, target, progress);
          if (snapshot.oid !== file.oid || snapshot.size !== file.size) throw new Error('配置文件校验失败');
        } else {
          const bytes = await this.drive.download(`objects/${file.oid}`);
          const snapshot = await this.files.store(bytes);
          if (snapshot.oid !== file.oid || snapshot.size !== file.size) throw new Error('配置文件校验失败');
          await this.files.copy(snapshot, target);
          await progress(bytes.length);
        }
      }, { direction: 'download', manual: true, connectionId: this.scope });
    }
    return directory;
  }
  async restore(id: string, paths: string[]) {
    this.drive.assertConnection?.();
    await this.files.recover();
    const originals = new Map<string, FileSnapshot | null>();
    for (const path of paths) {
      validatePath(path);
      originals.set(path, await this.files.snapshot(`${this.configDir}/${path}`, false, { metadataOnly: true }));
    }
    const directory = await this.stage(id, paths);
    // Check every selected destination before replacing the first file. Each
    // individual installation still checks its baseline at the point of use.
    for (const path of paths) {
      const target = `${this.configDir}/${path}`;
      const current = await this.files.snapshot(target, false, { metadataOnly: true });
      if (current?.oid !== originals.get(path)?.oid) {
        const desired = await this.files.snapshot(`${directory}/${path}`, false, { metadataOnly: true });
        throw new FileInstallConflict(target, desired?.oid ?? null);
      }
    }
    for (const path of paths) {
      validatePath(path);
      const target = `${this.configDir}/${path}`;
      const previous = originals.get(path) ?? null;
      let desired = await this.files.snapshot(`${directory}/${path}`);
      if (!desired) throw new Error(`备份文件缺失：${path}`);
      if (ownPluginData.test(path)) {
        const local = await this.files.snapshot(target);
        if (local?.oid !== previous?.oid) throw new FileInstallConflict(target, desired.oid);
        if (!desired.bytes || local && !local.bytes) throw new Error('插件配置文件过大，无法保留本机连接信息');
        const data = JSON.parse(new TextDecoder().decode(desired.bytes)) as Record<string, unknown>;
        const current = local?.bytes ? JSON.parse(new TextDecoder().decode(local.bytes)) as Record<string, unknown> : {};
        if (!data || typeof data !== 'object' || Array.isArray(data) || !current || typeof current !== 'object' || Array.isArray(current)) throw new Error('插件配置格式有误');
        preserveLocalKeys(data, current);
        desired = await this.files.store(encode(data));
      }
      if (previous?.oid !== desired.oid) await this.files.install(target, previous, desired);
    }
  }
}
