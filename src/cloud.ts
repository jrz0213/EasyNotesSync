import { Storage, hash, safePath } from './storage';
import { mergeText, textFile, allowsContentDiff } from './merge';
import { Transfers } from './transfers';
import { publishSettings, readSettings, type SharedSettings } from './cloud-bootstrap';
import { FILE_CHUNK, FileInstallConflict, FileStore, TEXT_LIMIT, type FileSnapshot, type FileSource } from './file-io';
import { NotePriority } from './priority';
import type { GitCloudBase } from './engine';
import { ConfigBackup } from './config-backup';
import { MobileAttachmentDecision } from './mobile-install-guard';
import { localConflictCopyPath } from './conflicts';

export interface CloudDrive {
  reset?(): void;
  assertConnection?(): void;
  list(prefix: string): Promise<string[]>;
  upload(name: string, bytes: Uint8Array, progress?: (completed: number) => Promise<void>): Promise<void>;
  download(name: string): Promise<Uint8Array>;
  move(from: string, to: string): Promise<void>;
  archiveSplitObject?(oid: string, id: string): Promise<boolean>;
  stat?(name: string): Promise<{ size: number } | null>;
  uploadFile?(name: string, source: FileSource, progress?: (completed: number) => Promise<void>): Promise<void>;
  downloadFile?(name: string, path: string, progress: (completed: number) => Promise<void>): Promise<FileSnapshot>;
}
interface Change { path: string; before: string | null; after: string | null; gitBase?: string; gitHandoff?: { commit: string }; size?: number; createdAt?: number; modifiedAt?: number }
interface Publication { id: string; clock: number; library: string; changes: Change[] }
interface CloudSyncOptions { skipLocal?: ReadonlySet<string> }
const publicationKey = (record: Publication) => `changes/${String(record.clock).padStart(12, '0')}-${record.id}`;
export interface GitCloudRemoval { path: string; head: string; commit: string; gitBlob: string; oid: string; size: number }
export interface CloudConflict { path: string; local: string | null; remote: string | null; reason: string; remoteSize?: number; remoteCreatedAt?: number; remoteModifiedAt?: number }
export class CloudObjectMissingError extends Error {
  constructor() { super('云端版本文件缺失'); }
}
export class CloudGitOwnershipError extends Error {
  readonly code = 'GIT_CLOUD_OWNERSHIP';
}
interface CloudState {
  library: string; clock: number; seen: string[]; base: Record<string, string>;
  baseSizes?: Record<string, { oid: string; size: number }>;
  publishLocal?: string[];
  conflicts: CloudConflict[]; pending?: Publication;
  pinned?: string[];
  deferredReads?: Record<string, { path: string; size?: number }[]>;
  gitBases?: Record<string, GitCloudBase>;
  gitOrigins?: Record<string, string>;
  gitHandoffs?: Record<string, { oid: string; commit: string }>;
  releasedGitHandoffs?: Record<string, { oid: string; commit: string }>;
  applying?: { id: string; paths: string[]; resolved?: string[] };
}
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const decode = <T>(value: Uint8Array) => JSON.parse(new TextDecoder().decode(value)) as T;

export const DEFAULT_CLOUD_HASH_LIMIT_MIB = 50;

export class CloudSync {
  allowsContentDiff = (path: string) => allowsContentDiff(path);
  verifyLargeChanges: () => boolean = () => true;
  hashLimitMiB: () => number = () => DEFAULT_CLOUD_HASH_LIMIT_MIB;
  skipLocalBySize?: (path: string, size: number) => boolean;
  /** Verify an already-received Git handoff before replaying older cloud records. */
  verifyEarlyGitHandoff?: (path: string, oid: string, commit: string) => Promise<boolean>;
  private async remoteObjectSize(oid: string) {
    const remote = await this.drive.stat?.(`objects/${oid}`);
    if (!remote || !Number.isSafeInteger(remote.size) || remote.size < 0) throw new Error('无法确认云端文件大小，请检查网盘连接后重试');
    return remote.size;
  }
  private async skipLocalScan(path: string, state: CloudState, incomingSize?: number) {
    if (!this.skipLocalBySize) return false;
    if (incomingSize !== undefined && this.skipLocalBySize(path, incomingSize)) return true;
    const stat = await this.storage.adapter.stat(path);
    const base = state.baseSizes?.[path];
    let size = stat?.type === 'file' ? stat.size : base?.oid === state.base[path] ? base?.size : undefined;
    if (size === undefined && stat?.type !== 'file' && state.base[path]) size = await this.remoteObjectSize(state.base[path]);
    return size !== undefined && this.skipLocalBySize(path, size);
  }
  priority = new NotePriority(() => []);
  waitingForGitMigration = 0;
  private busy = false;
  blockedPaths = new Set<string>();
  private blockedPathKeys = new Set<string>();
  private blockedDirectoryKeys = new Set<string>();
  private knownObjects?: Set<string>;
  private files: FileStore;
  private localCache = new Map<string, { file: FileSnapshot; revision: string }>();
  private localRevision = new Map<string, number>();
  private cacheGeneration = 0;
  reconcileFileIndex() {
    this.cacheGeneration++;
    this.localCache.clear(); this.localRevision.clear();
  }
  invalidate(path: string) {
    this.localCache.delete(path);
    this.localRevision.set(path, (this.localRevision.get(path) ?? 0) + 1);
  }
  private revisionFor(path: string) {
    const parts = path.split('/');
    return [this.cacheGeneration, ...parts.map((_, index) => this.localRevision.get(parts.slice(0, index + 1).join('/')) ?? 0)].join(':');
  }
  constructor(private storage: Storage, private drive: CloudDrive, private statePath: string,
    private selected: () => Promise<string[]>, private transfers: Transfers, readonly connection: string,
    readonly libraryIdentity = 'cloud-library-v1', private protectedPath: (path: string) => boolean = () => false, private pluginDirectory = '.obsidian/plugins/easynotessync') {
    this.files = new FileStore(storage, async () => { this.drive.assertConnection?.(); await transfers.wait(); this.drive.assertConnection?.(); }, path => {
      this.drive.assertConnection?.(); this.validatePath(path, false);
    }, '.easy-github/cloud-installs', '.easy-github/cloud-recovery', libraryIdentity);
  }
  get running() { return this.busy; }
  configBackup(configDir: string) { return new ConfigBackup(this.storage, this.drive, this.transfers, this.connection, configDir, this.libraryIdentity); }
  async publishSetup(config: SharedSettings, files: Record<string, Uint8Array>) {
    if (this.busy) throw new Error('请等待网盘任务完成'); this.busy = true;
    try { this.drive.reset?.(); await publishSettings(this.drive, config, files); } finally { this.busy = false; }
  }
  async readSetup() {
    if (this.busy) throw new Error('请等待网盘任务完成'); this.busy = true;
    try { this.drive.reset?.(); return await readSettings(this.drive); } finally { this.busy = false; }
  }
  private async readState() {
    const state = await this.storage.json<CloudState>(this.statePath);
    if (state) {
      // Disk records are keyed by filenames, which may also be object property names.
      for (const map of [state.base, state.baseSizes, state.gitBases, state.gitOrigins, state.gitHandoffs, state.releasedGitHandoffs]) {
        if (map && typeof map === 'object' && !Array.isArray(map)) Object.setPrototypeOf(map, null);
      }
    }
    return state;
  }
  private async load(): Promise<CloudState> {
    const saved = await this.readState();
    if (saved) return saved;
    const identities = await this.drive.list('libraries');
    const library = this.libraryIdentity;
    if (identities.some(name => name !== `libraries/${library}`)) throw new Error('此目录已有其他笔记库，请确认同步目录');
    if (!identities.length) await this.drive.upload(`libraries/${library}`, encode({ library }));
    return { library, clock: 0, seen: [], base: Object.create(null), conflicts: [] };
  }
  private save(state: CloudState) { this.drive.assertConnection?.(); return this.storage.atomicJson(this.statePath, state); }
  private rememberBase(state: CloudState, path: string, oid: string | null, size?: number) {
    const sizes = state.baseSizes ??= Object.create(null);
    if (oid) state.base[path] = oid; else delete state.base[path];
    if (oid && size !== undefined) sizes[path] = { oid, size }; else delete sizes[path];
  }
  private async sameLargeSize(state: CloudState, path: string) {
    const oid = Object.hasOwn(state.base, path) ? state.base[path] : undefined;
    if (!oid || this.verifyLargeChanges() || state.publishLocal?.includes(path)) return false;
    const stat = await this.storage.adapter.stat(path);
    if (!stat || stat.type !== 'file' || stat.size <= this.hashLimitMiB() * 1048576) return false;
    const baseline = state.baseSizes && Object.hasOwn(state.baseSizes, path) ? state.baseSizes[path] : undefined;
    const size = baseline?.oid === oid ? baseline.size : (await this.drive.stat?.(`objects/${oid}`))?.size;
    return stat.size === size;
  }
  private async deferredReady(entries: { path: string; size?: number }[], state: CloudState, blocked: Set<string>) {
    for (const entry of entries) if (!blocked.has(entry.path) && !await this.skipLocalScan(entry.path, state, entry.size)) return true;
    return false;
  }
  private async local(path: string, content = true) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const revision = this.revisionFor(path);
      const entry = this.localCache.get(path);
      const cached = entry?.revision === revision ? entry.file : undefined;
      const stat = cached ? await this.storage.adapter.stat(path) : null;
      if (revision !== this.revisionFor(path)) continue;
      if (cached && stat?.type === 'file' && stat.size === cached.size && stat.mtime === cached.identity.mtime && stat.ctime === cached.identity.ctime
        && (!content || cached.size > TEXT_LIMIT)) return cached;
      this.localCache.delete(path);
      let file: FileSnapshot | null;
      try { file = await this.files.snapshot(path, false, { metadataOnly: !content }); }
      catch (error) {
        if (revision !== this.revisionFor(path)) continue;
        throw error;
      }
      if (revision !== this.revisionFor(path)) continue;
      if (file) this.localCache.set(path, { file: { ...file, bytes: undefined }, revision });
      return file;
    }
    throw new Error(`“${path}”持续发生变化，请稍后重试`);
  }
  async needsSync() {
    if (this.busy) return false;
    const state = await this.readState();
    if (!state || state.pending || state.applying) return true;
    if (state.conflicts.length) return false;
    this.drive.reset?.();
    const seen = new Set(state.seen);
    if ((await this.drive.list('changes')).some(name => !seen.has(name.slice(name.lastIndexOf('/') + 1).slice(13)))) return true;
    const waiting = new Set<string>();
    for (const entries of Object.values(state.deferredReads ?? {})) {
      if (await this.deferredReady(entries, state, waiting)) return true;
      for (const entry of entries) waiting.add(entry.path);
    }
    const selected = (await this.selected()).filter(path => !this.pluginFile(path));
    for (const path of new Set([...selected, ...Object.keys(state.base), ...state.pinned ?? []])) {
      if (waiting.has(path) || state.gitBases?.[path] || state.gitHandoffs?.[path] || await this.skipLocalScan(path, state)) continue;
      if (await this.sameLargeSize(state, path)) continue;
      if (((await this.local(path, false))?.oid ?? null) !== (state.base[path] ?? null)) return true;
    }
    return false;
  }
  private async object(oid: string | null, path = '历史附件') {
    if (!oid) return null;
    const target = `.easy-github/cloud-objects/${oid}`;
    const cached = await this.files.snapshot(target);
    if (cached?.oid === oid) return cached;
    return this.remoteObject(oid, path, target);
  }
  private async remoteObject(oid: string, path: string, target: string) {
    const info = await this.drive.stat?.(`objects/${oid}`);
    return this.transfers.run(this.connection, path, info?.size ?? 0, async progress => {
      if (this.drive.downloadFile) {
        const downloaded = await this.drive.downloadFile(`objects/${oid}`, target, progress);
        if (downloaded.oid !== oid || info && downloaded.size !== info.size) throw new Error('云端附件校验失败，请重试');
        return downloaded;
      }
      if (info && info.size > 4 * 1048576) throw new Error('当前网盘适配器缺少分段下载接口');
      const bytes = await this.drive.download(`objects/${oid}`);
      if (await hash(bytes) !== oid) throw new Error('云端附件校验失败，请重试');
      await progress(bytes.length, { totalBytes: bytes.length }); return this.files.store(bytes);
    }, { direction: 'download', connectionId: this.libraryIdentity });
  }
  private async upload(key: string, file: FileSnapshot, progress?: (bytes: number) => Promise<void>) {
    if (this.drive.uploadFile) {
      const source = await this.files.source(file);
      try { await this.drive.uploadFile(key, source, progress); } finally { await source.close(); }
    } else {
      if (!file.bytes) throw new Error('当前网盘适配器缺少文件源上传接口');
      await this.drive.upload(key, file.bytes, progress);
    }
  }
  private async remember(file: FileSnapshot, path: string) {
    const oid = file.oid;
    if (!this.knownObjects) this.knownObjects = new Set(await this.drive.list('objects'));
    const key = `objects/${oid}`;
    if (!this.knownObjects.has(key)) {
      await this.transfers.run(this.connection, path, file.size, progress => this.upload(key, file, progress), { connectionId: this.libraryIdentity });
      this.knownObjects.add(key);
    }
    return oid;
  }
  private async replace(path: string, previous: FileSnapshot | null, desired: FileSnapshot | null) {
    this.drive.assertConnection?.();
    this.invalidate(path);
    if ((!previous || previous.bytes) && (!desired || desired.bytes)) {
      if (previous) await this.storage.write(`.easy-github/cloud-recovery/${crypto.randomUUID()}/${path}`, previous.bytes!);
      this.drive.assertConnection?.();
      if (!await this.storage.guardedUpdate(path, previous?.bytes ?? null, desired?.bytes ?? null)) throw new FileInstallConflict(path, desired?.oid ?? null);
    } else await this.files.install(path, previous, desired);
  }
  private pluginFile(path: string) {
    if (typeof path !== 'string' || safePath(path) !== path) return false;
    const root = this.pluginDirectory.toLowerCase();
    const parent = root.slice(0, root.lastIndexOf('/') + 1);
    const candidate = path.toLowerCase();
    return [root, parent + 'easy-github', parent + 'easynotessync']
      .some(directory => candidate === directory || candidate.startsWith(directory + '/'));
  }
  private validatePath(path: string, ownership = true) {
    const normalized = safePath(path);
    if (!path || path.split('/').some(part => /[<>:"|?*]|[. ]$/.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) throw new Error(`此路径无法跨设备使用，请重命名：${path}`);
    if (normalized !== path || this.pluginFile(path) || this.protectedPath(path) || path.split('/').some(part => ['.git', '.easy-github', '.obsidian', '.trash', '.easy-sync'].includes(part.toLowerCase()))) throw new Error('云端记录包含受保护路径');
    const key = path.toLowerCase(); const parts = key.split('/');
    if (ownership && (this.blockedPathKeys.has(key) || this.blockedDirectoryKeys.has(key)
      || parts.some((_, index) => index > 0 && this.blockedPathKeys.has(parts.slice(0, index).join('/'))))) throw new CloudGitOwnershipError(`“${path}”已由 Git 跟踪，请先迁移后同步`);
  }
  private validatePaths(paths: string[], ownership = true) {
    const names = new Set(paths); const folded = new Map<string, string>();
    const keys = new Set([...names].map(path => path.toLowerCase()));
    for (const path of names) {
      this.validatePath(path, ownership); const key = path.toLowerCase();
      if (folded.has(key) && folded.get(key) !== path) throw new Error(`大小写路径冲突：${folded.get(key)} / ${path}`);
      folded.set(key, path);
      const parts = path.split('/');
      if (parts.some((_, index) => index > 0 && keys.has(parts.slice(0, index).join('/').toLowerCase()))) throw new Error(`文件与目录路径冲突：${path}`);
    }
  }
  private checkCaseRenames(state: CloudState, paths: string[]) {
    const previous = new Map(Object.keys(state.base).map(path => [path.toLowerCase(), path]));
    for (const path of paths) {
      const before = previous.get(path.toLowerCase());
      if (before && before !== path) throw new Error(`“${before}”与“${path}”仅大小写不同。请先改为临时名称并同步所有设备，再改为目标名称并同步。`);
    }
  }
  private async publish(state: CloudState) {
    const pending = state.pending!;
    await this.drive.upload(publicationKey(pending), encode(pending));
    await this.confirmPublication(state);
  }
  private async retryPublication(state: CloudState, options: CloudSyncOptions | 'verified-migration') {
    const pending = state.pending!;
    // A lost upload response may leave an immutable, already visible publication.
    // Reconcile it before consulting today's rules or changing the pending batch.
    const matches = (await this.drive.list('changes')).filter(name => name.endsWith(`-${pending.id}`));
    if (matches.length) {
      if (matches.length !== 1 || matches[0] !== publicationKey(pending)) throw new Error('云端修改清单编号不一致');
      const actual = await this.drive.download(matches[0]), expected = encode(pending);
      if (actual.length !== expected.length || !actual.every((byte, index) => byte === expected[index]))
        throw new Error('云端存在不同的同名文件，请处理冲突');
      return this.confirmPublication(state);
    }
    if (options !== 'verified-migration') {
      const changes: Change[] = [];
      for (const change of pending.changes) {
        const { path } = change;
        this.validatePath(path, false);
        // Explicit migrations require a fresh Git proof. Ordinary Git imports
        // retain their origin in gitOrigins until their publication succeeds.
        if (change.gitHandoff || change.gitBase && state.gitOrigins?.[path] !== change.gitBase)
          throw new Error('Git 交接内容尚未确认');
        if (options.skipLocal?.has(path) || state.gitBases?.[path] || state.gitHandoffs?.[path]) continue;
        let size = change.size;
        if (size === undefined && change.after && this.skipLocalBySize) size = await this.remoteObjectSize(change.after);
        if (await this.skipLocalScan(path, state, size)) continue;
        this.validatePath(path);
        changes.push(change);
      }
      if (changes.length !== pending.changes.length) {
        // Skipped paths keep their old baselines and can be rediscovered on a
        // later scan. Never reuse the old ID for different publication bytes.
        if (changes.length) state.pending = { ...pending, id: crypto.randomUUID(), clock: ++state.clock, changes };
        else delete state.pending;
        await this.save(state);
        if (!state.pending) return;
      }
    }
    await this.publish(state);
  }
  private async confirmPublication(state: CloudState) {
    const pending = state.pending!;
    for (const change of pending.changes) {
      this.rememberBase(state, change.path, change.after, change.size);
      if (state.gitOrigins) delete state.gitOrigins[change.path];
      if (change.gitHandoff) {
        const handoffs = state.gitHandoffs ??= Object.create(null);
        handoffs[change.path] = { oid: change.after!, commit: change.gitHandoff.commit };
      }
    }
    if (state.publishLocal) {
      const published = new Set(pending.changes.map(change => change.path));
      state.publishLocal = state.publishLocal.filter(path => !published.has(path));
    }
    state.seen.push(pending.id); delete state.pending; await this.save(state);
  }
  async conflicts() { return (await this.storage.json<CloudState>(this.statePath))?.conflicts ?? []; }
  async importGitBases(bases: Record<string, GitCloudBase>) {
    if (this.busy) throw new Error('请等待网盘任务完成');
    const entries = Object.entries(bases);
    if (!entries.length) return;
    this.busy = true;
    try {
      this.drive.reset?.();
      const state = await this.load();
      const gitBases = state.gitBases ??= Object.create(null);
      for (const [path, base] of entries) {
        this.validatePath(path, false);
        if (!base || !/^[a-f0-9]{64}$/.test(base.local) || !/^[a-f0-9]{40}$/.test(base.git)) throw new Error('Git 迁移基准记录格式有误');
        if (!Object.hasOwn(state.base, path) && !Object.hasOwn(gitBases, path)) gitBases[path] = base;
      }
      await this.save(state);
    } finally { this.busy = false; }
  }
  async importGitOrigins(origins: Record<string, string>) {
    if (this.busy) throw new Error('请等待网盘任务完成');
    const entries = Object.entries(origins);
    if (!entries.length) return;
    this.busy = true;
    try {
      this.drive.reset?.();
      const state = await this.load();
      const gitOrigins = state.gitOrigins ??= Object.create(null);
      for (const [path, oid] of entries) {
        this.validatePath(path, false);
        if (!/^[a-f0-9]{40}$/.test(oid)) throw new Error('Git 迁移来源记录格式有误');
        if (!Object.hasOwn(gitOrigins, path)) gitOrigins[path] = oid;
      }
      await this.save(state);
    } finally { this.busy = false; }
  }
  async stageFile(path: string) { this.validatePath(path, false); this.drive.reset?.(); this.knownObjects = undefined; const bytes = await this.local(path); if (!bytes) throw new Error('迁移文件不存在'); return this.remember(bytes, path); }
  async stageVerifiedFile(path: string, expectedOid?: string) {
    if (this.busy) throw new Error('请等待网盘任务完成');
    this.busy = true;
    try {
      this.validatePath(path, false);
      this.drive.reset?.(); this.drive.assertConnection?.(); this.knownObjects = undefined;
      this.invalidate(path);
      const file = await this.local(path);
      if (!file || expectedOid !== undefined && file.oid !== expectedOid) throw new Error('本机文件已变化，请先同步或处理冲突');
      const { oid, size } = file;
      await this.remember(file, path);
      const target = `.easy-github/cloud-objects/${oid}.verify-${crypto.randomUUID()}`;
      try {
        const remote = await this.remoteObject(oid, path, target);
        if (remote.size !== size) throw new Error('云端附件校验失败，请重试');
        const current = await this.local(path, false);
        if (current?.oid !== oid) throw new Error('本机文件已变化，请先同步或处理冲突');
        this.drive.assertConnection?.();
        return { oid, size };
      } finally { await this.storage.remove(target); }
    } finally { this.busy = false; }
  }
  async announceGitRemoval(path: string, head: string, commit: string, gitBlob: string, expectedOid?: string): Promise<GitCloudRemoval> {
    if (![head, commit, gitBlob].every(value => /^[a-f0-9]{40}$/.test(value)) || head === commit)
      throw new Error('Git 迁移提交无效');
    const { oid, size } = await this.stageVerifiedFile(path, expectedOid);
    const record = { path, head, commit, gitBlob, oid, size };
    this.drive.assertConnection?.();
    const key = `git-removals/${commit}`;
    if ((await this.drive.list('git-removals')).includes(key)) {
      const previous = await this.readGitRemoval(commit);
      if (previous.path !== path || previous.head !== head || previous.gitBlob !== gitBlob || previous.oid !== oid || previous.size !== size)
        throw new Error('网盘中的 Git 迁移记录与本机不一致');
    } else await this.drive.upload(key, encode({ ...record, library: this.libraryIdentity }));
    this.drive.assertConnection?.();
    return record;
  }
  async readGitRemoval(commit: string): Promise<GitCloudRemoval> {
    if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error('Git 迁移提交无效');
    this.drive.assertConnection?.();
    const record = decode<GitCloudRemoval & { library: string }>(await this.drive.download(`git-removals/${commit}`));
    if (!record || typeof record.path !== 'string' || record.library !== this.libraryIdentity || record.commit !== commit || !/^[a-f0-9]{40}$/.test(record.head)
        || !/^[a-f0-9]{40}$/.test(record.gitBlob) || record.head === commit
        || !/^[a-f0-9]{64}$/.test(record.oid) || !Number.isSafeInteger(record.size) || record.size < 0)
      throw new Error('网盘 Git 迁移记录格式有误');
    this.validatePath(record.path, false);
    this.drive.assertConnection?.();
    const { path, head, gitBlob, oid, size } = record;
    return { path, head, commit, gitBlob, oid, size };
  }
  async gitRemovalsForCommits(commits: readonly string[]): Promise<GitCloudRemoval[]> {
    if (!commits.length) return [];
    this.drive.assertConnection?.();
    this.drive.reset?.();
    const available = new Set(await this.drive.list('git-removals'));
    const records = [];
    for (const commit of new Set(commits)) {
      if (/^[a-f0-9]{40}$/.test(commit) && available.has(`git-removals/${commit}`))
        records.push(await this.readGitRemoval(commit));
    }
    this.drive.assertConnection?.();
    return records;
  }
  async verifyGitRemovalObject(record: GitCloudRemoval) {
    const saved = await this.readGitRemoval(record.commit);
    if (saved.path !== record.path || saved.head !== record.head || saved.gitBlob !== record.gitBlob
        || saved.oid !== record.oid || saved.size !== record.size) throw new Error('网盘中的 Git 迁移记录与本机不一致');
    const target = `.easy-github/cloud-objects/${saved.oid}.verify-${crypto.randomUUID()}`;
    try {
      const remote = await this.remoteObject(saved.oid, saved.path, target);
      if (remote.size !== saved.size) throw new Error('云端附件校验失败，请重试');
      this.drive.assertConnection?.();
    } finally { await this.storage.remove(target); }
  }
  async publishGitRemoval(commit: string, verifyRemoved: (record: GitCloudRemoval) => Promise<boolean>) {
    if (this.busy) throw new Error('请等待网盘任务完成');
    this.busy = true;
    try {
      this.drive.reset?.();
      const record = await this.readGitRemoval(commit);
      if (!await verifyRemoved(record)) throw new Error('尚未确认 Git 已解除跟踪');
      const state = await this.load();
      if (state.applying || state.conflicts.length) throw new Error('请先完成网盘同步并处理冲突');
      const { path, oid, size } = record;
      if (state.pending) {
        const [change] = state.pending.changes;
        if (state.pending.changes.length !== 1 || change.path !== path || change.after !== oid
            || change.gitBase !== record.gitBlob || change.size !== size)
          throw new Error('请先完成网盘同步并处理冲突');
        await this.retryPublication(state, 'verified-migration');
        return;
      }
      if (state.base[path] === oid) return;
      if (Object.hasOwn(state.base, path)) throw new Error('网盘文件已变化，请先同步或处理冲突');
      const seen = new Set(state.seen);
      if ((await this.drive.list('changes')).some(name => !seen.has(name.slice(name.lastIndexOf('/') + 1).slice(13))))
        throw Object.assign(new Error('网盘有未处理更新，请先同步'), { code: 'CLOUD_HANDOFF_SYNC_REQUIRED' });
      state.clock++;
      state.pending = { id: crypto.randomUUID(), clock: state.clock, library: state.library,
        changes: [{ path, before: null, after: oid, size, gitBase: record.gitBlob }] };
      await this.save(state);
      await this.publish(state);
    } finally { this.busy = false; }
  }
  /** Read-only preflight; callers must recheck before committing any ownership handoff. */
  async prepareGitHandoff(paths: string[]) {
    if (this.busy) throw new Error('请等待网盘任务完成');
    if (!paths.length || new Set(paths).size !== paths.length) throw new Error('请选择不同的迁移文件');
    this.busy = true;
    try {
      this.drive.reset?.(); this.drive.assertConnection?.();
      const state = await this.readState();
      if (!state || state.library !== this.libraryIdentity || state.pending || state.applying || state.conflicts.length)
        throw Object.assign(new Error('请先完成网盘同步并处理冲突'), { code: 'CLOUD_HANDOFF_SYNC_REQUIRED' });
      if (!state.base || !Array.isArray(state.seen)) throw new Error('网盘同步记录格式有误');
      const seen = new Set(state.seen);
      const checkPublications = async () => {
        const publications = await this.drive.list('changes');
        if (publications.some(name => !seen.has(name.slice(name.lastIndexOf('/') + 1).slice(13))))
          throw Object.assign(new Error('网盘有未处理更新，请先同步'), { code: 'CLOUD_HANDOFF_SYNC_REQUIRED' });
      };
      await checkPublications();
      const verified: { file: FileSnapshot; revision: string }[] = [];
      for (const path of paths) {
        this.validatePath(path, false);
        const base = Object.hasOwn(state.base, path) ? state.base[path] : undefined;
        if (!base || !/^[a-f0-9]{64}$/.test(base) || state.gitBases?.[path] || state.gitOrigins?.[path] || state.gitHandoffs?.[path] || state.publishLocal?.includes(path))
          throw Object.assign(new Error('网盘文件尚未完成同步，请先同步'), { code: 'CLOUD_HANDOFF_FILE_NOT_READY' });
        this.invalidate(path);
        const local = await this.local(path);
        if (!local || local.oid !== base)
          throw Object.assign(new Error('本机文件已变化，请先同步或处理冲突'), { code: 'CLOUD_HANDOFF_FILE_NOT_READY' });
        verified.push({ file: local, revision: this.revisionFor(path) });
      }
      this.drive.reset?.();
      await checkPublications();
      for (const { file, revision } of verified) {
        const stat = await this.storage.adapter.stat(file.path);
        if (this.revisionFor(file.path) !== revision || stat?.type !== 'file' || stat.size !== file.size
            || stat.mtime !== file.identity.mtime || stat.ctime !== file.identity.ctime)
          throw Object.assign(new Error('本机文件已变化，请先同步或处理冲突'), { code: 'CLOUD_HANDOFF_FILE_NOT_READY' });
      }
      this.drive.assertConnection?.();
      return verified.map(({ file: { path, oid, size } }) => ({ path, oid, size }));
    } finally { this.busy = false; }
  }
  async ownedPaths() {
    const state = await this.storage.json<CloudState>(this.statePath);
    if (state === null) return [];
    const maps = [state.base, state.gitBases ?? {}, state.gitHandoffs ?? {}];
    const pinned = state.pinned ?? [];
    const applying = state.applying ? state.applying.paths : [];
    const pending = state.pending ? state.pending.changes : [];
    const lists = [state.conflicts, pinned, applying, pending];
    if (maps.some(map => !map || typeof map !== 'object' || Array.isArray(map)) || lists.some(list => !Array.isArray(list)))
      throw new Error('网盘文件归属记录格式有误');
    const paths = [...maps.flatMap(map => Object.keys(map)), ...state.conflicts.map(item => item?.path),
      ...pinned, ...applying, ...pending.map(item => item?.path)];
    if (paths.some(path => typeof path !== 'string')) throw new Error('网盘文件归属记录格式有误');
    return [...new Set(paths)];
  }
  async pendingGitHandoffs() {
    const state = await this.storage.json<CloudState>(this.statePath);
    return Object.entries(state?.gitHandoffs ?? {}).map(([path, value]) => ({ path, ...value }));
  }
  /** The verifier must confirm the indicated commit has already been pushed. */
  async publishGitHandoff(paths: string[], commit: string, verifyPushed: (path: string, oid: string, commit: string) => Promise<boolean>) {
    if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error('Git 交接提交无效');
    if (!paths.length || new Set(paths).size !== paths.length) throw new Error('请选择不同的迁移文件');
    for (const path of paths) this.validatePath(path, false);
    if (this.busy) throw new Error('请等待网盘任务完成');
    this.busy = true;
    try {
      this.drive.assertConnection?.();
      const state = await this.load();
      const matches = (path: string) => state.gitHandoffs?.[path]?.commit === commit
        || state.releasedGitHandoffs?.[path]?.commit === commit;
      if (paths.every(matches)) return;
      const pending = state.pending;
      if (pending && pending.changes.length === paths.length
          && pending.changes.every(change => paths.includes(change.path) && change.gitHandoff?.commit === commit)) {
        for (const { path, before } of pending.changes) {
          if (!before || !await verifyPushed(path, before, commit)) throw new Error('Git 交接内容尚未确认');
        }
        this.drive.reset?.();
        await this.retryPublication(state, 'verified-migration');
        return;
      }
    } finally { this.busy = false; }
    const prepared = await this.prepareGitHandoff(paths);
    if (this.busy) throw new Error('请等待网盘任务完成');
    this.busy = true;
    try {
      const state = await this.load();
      if (state.library !== this.libraryIdentity || state.pending || state.applying || state.conflicts.length)
        throw new Error('请先完成网盘同步并处理冲突');
      for (const { path, oid } of prepared) {
        if (state.base[path] !== oid || state.gitHandoffs?.[path] || !await verifyPushed(path, oid, commit))
          throw new Error('Git 交接内容尚未确认');
      }
      this.drive.reset?.();
      const seen = new Set(state.seen);
      if ((await this.drive.list('changes')).some(name => !seen.has(name.slice(name.lastIndexOf('/') + 1).slice(13))))
        throw new Error('网盘有未处理更新，请先同步');
      state.clock++;
      state.pending = { id: crypto.randomUUID(), clock: state.clock, library: state.library, changes: prepared.map(({ path, oid, size }) =>
        ({ path, before: oid, after: oid, size, gitHandoff: { commit } })) };
      await this.save(state);
      await this.publish(state);
    } finally { this.busy = false; }
  }
  async releaseVerifiedGitHandoffs(verify: (path: string, oid: string, commit: string) => Promise<boolean>) {
    if (this.busy) throw new Error('请等待网盘任务完成');
    this.busy = true;
    try {
      this.drive.assertConnection?.();
      const state = await this.storage.json<CloudState>(this.statePath);
      if (!state || state.library !== this.libraryIdentity || state.pending || state.applying) return [];
      const released = Object.assign(Object.create(null), state.releasedGitHandoffs) as NonNullable<CloudState['releasedGitHandoffs']>;
      const conflicts = new Set(state.conflicts.map(item => item.path));
      const confirmed = new Set<string>();
      let changed = false;
      for (const [path, handoff] of Object.entries(state.gitHandoffs ?? {})) {
        if (state.base[path] !== handoff.oid || conflicts.has(path) || state.pinned?.includes(path)
            || state.publishLocal?.includes(path) || !await verify(path, handoff.oid, handoff.commit)) continue;
        released[path] = handoff;
        confirmed.add(path);
        delete state.gitHandoffs![path];
        delete state.base[path];
        if (state.baseSizes) delete state.baseSizes[path];
        changed = true;
      }
      if (changed) {
        state.releasedGitHandoffs = released;
        await this.save(state);
      }
      const owned = new Set(await this.ownedPaths());
      const result: string[] = [];
      for (const [path, handoff] of Object.entries(released)) {
        if (!owned.has(path) && (confirmed.has(path) || await verify(path, handoff.oid, handoff.commit))) result.push(path);
      }
      return result;
    } finally { this.busy = false; }
  }
  async sync(options: CloudSyncOptions = {}) {
    if (this.busy) throw new Error('网盘任务正在进行');
    this.busy = true;
    try {
      this.drive.reset?.();
      this.knownObjects = undefined;
      this.blockedPathKeys = new Set([...this.blockedPaths].map(path => path.toLowerCase()));
      this.blockedDirectoryKeys = new Set([...this.blockedPathKeys].flatMap(path => {
        const parts = path.split('/'); return parts.slice(0, -1).map((_, index) => parts.slice(0, index + 1).join('/'));
      }));
      const state = await this.load();
      await this.files.recover(async conflict => {
        this.invalidate(conflict.path);
        const local = await this.local(conflict.path);
        if (local) await this.remember(local, conflict.path);
        state.conflicts = state.conflicts.filter(item => item.path !== conflict.path);
        state.conflicts.push({ path: conflict.path, local: local?.oid ?? null, remote: conflict.remote, reason: '同步中断后出现本地修改' });
        await this.save(state);
      });
      const selected = (await this.selected()).filter(path => !this.pluginFile(path));
      this.validatePaths([...selected, ...Object.keys(state.gitBases ?? {})], false);
      for (const path of [...selected, ...Object.keys(state.gitBases ?? {})])
        if (!Object.hasOwn(state.base, path) && !state.gitHandoffs?.[path] && !await this.skipLocalScan(path, state)) this.validatePath(path);
      if (state.pending) await this.retryPublication(state, options);
      if (state.conflicts.length) throw new Error('有网盘冲突，请选择并保存处理结果');
      const seen = new Set(state.seen);
      const waiting = new Set<string>();
      const publications = (await this.drive.list('changes')).sort();
      const verifiedHistory = new Map<string, Map<string, string>>();
      const verifyHistories = async (paths: string[], start: number) => {
        if (!this.verifyEarlyGitHandoff) return;
        const candidates = new Map<string, { current: string | null; records: Map<string, string> }>();
        for (const path of paths) {
          if (this.blockedPaths.has(path) && !this.blockedDirectoryKeys.has(path.toLowerCase())
              && !state.gitHandoffs?.[path] && !state.pinned?.includes(path) && !verifiedHistory.has(path))
            candidates.set(path, { current: state.base[path] ?? null, records: new Map() });
        }
        for (let index = start; index < publications.length && candidates.size; index++) {
          const name = publications[index];
          const id = name.slice(name.lastIndexOf('/') + 1).slice(13);
          if (seen.has(id)) return;
          const record = decode<Publication>(await this.drive.download(name));
          if (!record || record.id !== id || record.library !== state.library || !Number.isSafeInteger(record.clock)
              || record.clock < 1 || !Array.isArray(record.changes)) throw new Error('云端修改清单格式有误');
          const encountered = new Set<string>();
          for (const change of record.changes) {
            const candidate = candidates.get(change.path);
            if (!candidate) continue;
            if (encountered.has(change.path)) throw new Error('云端清单包含重复路径');
            encountered.add(change.path);
            if (change.before !== candidate.current || change.after === null || !/^[a-f0-9]{64}$/.test(change.after)
                || change.gitBase !== undefined && (change.before !== null || typeof change.gitBase !== 'string' || !/^[a-f0-9]{40}$/.test(change.gitBase))
                || change.size !== undefined && (!Number.isSafeInteger(change.size) || change.size < 0)) {
              candidates.delete(change.path); continue;
            }
            candidate.records.set(id, JSON.stringify(change)); candidate.current = change.after;
            if (!change.gitHandoff) continue;
            candidates.delete(change.path);
            if (change.before === change.after && /^[a-f0-9]{40}$/.test(change.gitHandoff.commit)
                && await this.verifyEarlyGitHandoff(change.path, change.after, change.gitHandoff.commit))
              verifiedHistory.set(change.path, candidate.records);
          }
        }
      };
      for (let publicationIndex = 0; publicationIndex < publications.length; publicationIndex++) {
        const name = publications[publicationIndex];
        const publicationId = name.slice(name.lastIndexOf('/') + 1).slice(13);
        const deferred = Object.hasOwn(state.deferredReads ?? {}, publicationId) ? state.deferredReads![publicationId] : undefined;
        if (seen.has(publicationId) && (!deferred || !await this.deferredReady(deferred, state, waiting))) {
          for (const entry of deferred ?? []) waiting.add(entry.path);
          continue;
        }
        const publication = decode<Publication>(await this.drive.download(name));
        if (!publication || typeof publication.id !== 'string' || !Number.isSafeInteger(publication.clock) || publication.clock < 1 || !Array.isArray(publication.changes)) throw new Error('云端修改清单格式有误');
        if (publication.id !== publicationId) throw new Error('云端修改清单编号不一致');
        const replayPaths = deferred && new Map(deferred.map(entry => [entry.path, entry.size]));
        if (publication.library !== state.library) throw new Error('云端笔记库编号不同，请确认连接目录');
        publication.changes = publication.changes.filter(change => !this.pluginFile(change.path) && (!replayPaths || replayPaths.has(change.path)));
        const paths = new Set<string>();
        for (const change of publication.changes) {
          this.validatePath(change.path, false);
          if (paths.has(change.path)) throw new Error('云端清单包含重复路径'); paths.add(change.path);
          for (const oid of [change.before, change.after]) if (oid !== null && (typeof oid !== 'string' || !/^[a-f0-9]{64}$/.test(oid))) throw new Error('云端版本校验值格式有误');
          if (change.gitBase !== undefined && (typeof change.gitBase !== 'string' || !/^[a-f0-9]{40}$/.test(change.gitBase))) throw new Error('云端 Git 迁移基准格式有误');
          if (change.gitHandoff !== undefined && (!change.gitHandoff || typeof change.gitHandoff !== 'object' || typeof change.gitHandoff.commit !== 'string'
            || !/^[a-f0-9]{40}$/.test(change.gitHandoff.commit) || !change.after || change.before !== change.after)) throw new Error('云端 Git 交接记录格式有误');
          if (change.size !== undefined && (!Number.isSafeInteger(change.size) || change.size < 0 || change.after === null)) throw new Error('云端文件大小格式有误');
        }
        const allPaths = [...new Set([...paths, ...Object.keys(state.base), ...Object.keys(state.gitBases ?? {}), ...selected])];
        this.validatePaths(allPaths, false);
        const deferredByRule = new Set<string>();
        const incomingSizes = new Map<string, number>();
        for (const change of publication.changes) {
          if (state.applying?.id === publication.id && state.applying.resolved?.includes(change.path)) continue;
          if (waiting.has(change.path)) { deferredByRule.add(change.path); continue; }
          if (change.gitHandoff) continue;
          let size = change.size ?? replayPaths?.get(change.path);
          if (size === undefined && change.after && this.skipLocalBySize) size = await this.remoteObjectSize(change.after);
          if (size !== undefined) incomingSizes.set(change.path, size);
          if (await this.skipLocalScan(change.path, state, size)) deferredByRule.add(change.path);
        }
        await verifyHistories(publication.changes.filter(change => !change.gitHandoff && !deferredByRule.has(change.path)
          && !(state.applying?.id === publication.id && state.applying.resolved?.includes(change.path))
          && verifiedHistory.get(change.path)?.get(publication.id) !== JSON.stringify(change)).map(change => change.path), publicationIndex);
        for (const change of publication.changes) {
          if (state.applying?.id === publication.id && state.applying.resolved?.includes(change.path)) continue;
          if (!change.gitHandoff && !deferredByRule.has(change.path)
              && verifiedHistory.get(change.path)?.get(publication.id) !== JSON.stringify(change)) this.validatePath(change.path);
        }
        state.applying = { id: publication.id, paths: [...paths], resolved: state.applying?.id === publication.id ? state.applying.resolved : [] }; await this.save(state);
        const held: { path: string; size?: number }[] = [];
        const ordered = this.priority.ordered(publication.changes, change => change.path);
        for (const batch of this.transfers.batches(ordered)) {
          // Only prefetch independent additions. Apply files and journal entries in publication order.
          const downloads = new Map<string, Promise<FileSnapshot | null>>();
          if (batch.length > 1) await this.transfers.parallel(batch, async change => {
            if (!change.after || change.before || change.gitBase || change.gitHandoff || waiting.has(change.path)
              || state.applying?.resolved?.includes(change.path) || await this.storage.adapter.exists(change.path)
              || deferredByRule.has(change.path)) return;
            let pending = downloads.get(change.after);
            if (!pending) { pending = this.object(change.after, change.path); downloads.set(change.after, pending); }
            await pending;
          });
          for (const change of batch) {
            if (state.applying.resolved?.includes(change.path)) continue;
            const size = incomingSizes.get(change.path) ?? change.size ?? replayPaths?.get(change.path);
            if (deferredByRule.has(change.path) || waiting.has(change.path) || !change.gitHandoff && await this.skipLocalScan(change.path, state, size)) {
              held.push({ path: change.path, size }); waiting.add(change.path); continue;
            }
            if (change.gitHandoff) {
              const previous = state.gitHandoffs?.[change.path];
              if (previous && (previous.oid !== change.after || previous.commit !== change.gitHandoff.commit)) throw new Error('云端 Git 交接记录发生冲突，请先处理');
              const handoffs = state.gitHandoffs ??= Object.create(null);
              handoffs[change.path] = { oid: change.after!, commit: change.gitHandoff.commit };
              state.applying.resolved = [...state.applying.resolved ?? [], change.path]; await this.save(state);
              continue;
            }
            if (verifiedHistory.get(change.path)?.get(publication.id) === JSON.stringify(change)) {
              this.rememberBase(state, change.path, change.after, change.size);
              state.applying.resolved = [...state.applying.resolved ?? [], change.path]; await this.save(state);
              continue;
            }
            this.validatePath(change.path);
            const local = await this.local(change.path); const localHash = local?.oid ?? null;
            if (localHash === change.after) {
              this.rememberBase(state, change.path, change.after, local?.size);
              if (state.gitBases) delete state.gitBases[change.path];
              state.applying.resolved = [...state.applying.resolved ?? [], change.path]; await this.save(state);
              continue;
            }
            const actualInfo = change.after ? await this.drive.stat?.(`objects/${change.after}`) : null;
            if (actualInfo && change.size !== undefined && actualInfo.size !== change.size) throw new Error('云端文件大小与修改记录不一致');
            const info = actualInfo ?? (change.size === undefined ? null : { size: change.size });
            const remoteTimes = { remoteCreatedAt: change.createdAt, remoteModifiedAt: change.modifiedAt };
            const gitBase = state.gitBases?.[change.path];
            const knownGitBase = change.before === null && Boolean(change.gitBase && gitBase?.git === change.gitBase && gitBase.local === localHash);
            if (local && change.after && !knownGitBase && localHash !== change.before && (local.size > FILE_CHUNK || !info || info.size > FILE_CHUNK)) {
              state.conflicts.push({ path: change.path, local: localHash, remote: change.after, ...remoteTimes, reason: '大文件内容不同，请选择保留的版本', ...(info ? { remoteSize: info.size } : {}) });
              await this.save(state); continue;
            }
            if (!knownGitBase && localHash !== change.before && localHash !== change.after) {
              if (!this.allowsContentDiff(change.path) || !local?.bytes || !textFile(local.bytes) || !change.after || info && info.size > TEXT_LIMIT) {
                if (local) await this.remember(local, change.path);
                state.conflicts.push({ path: change.path, local: localHash, remote: change.after, ...remoteTimes, ...(info ? { remoteSize: info.size } : {}),
                  reason: !local || !change.after ? '删除与修改冲突' : '双方内容不同' });
                await this.save(state); continue;
              }
            }
            const remote = localHash === change.after ? local : await ((change.after && downloads.get(change.after)) || this.object(change.after, change.path));
            let desired = remote; let reason = '';
            if (!knownGitBase && localHash !== change.before && localHash !== change.after) {
              let base: FileSnapshot | null = null;
              try { base = await this.object(change.before, change.path); }
              catch (error) { if (error instanceof CloudObjectMissingError) reason = '共同基准缺失'; else throw error; }
              if (!reason && local?.bytes && base?.bytes && remote?.bytes && textFile(local.bytes) && textFile(base.bytes) && textFile(remote.bytes)) {
                const result = mergeText([base.bytes, local.bytes, remote.bytes].map(value => new TextDecoder().decode(value)));
                if (result.cleanMerge) desired = await this.files.store(new TextEncoder().encode(result.mergedText)); else reason = '双方修改同一段落';
              } else if (!reason) reason = !local || !remote ? '删除与修改冲突' : '双方内容不同';
            }
            if (reason) {
              if (local) await this.remember(local, change.path);
              state.conflicts.push({ path: change.path, local: localHash, remote: change.after, ...remoteTimes, reason, ...(info ? { remoteSize: info.size } : {}) }); await this.save(state); continue;
            }
            if (localHash !== (desired?.oid ?? null)) {
              try { await this.replace(change.path, local, desired); }
              catch (error) {
                if (!(error instanceof MobileAttachmentDecision) && !(error instanceof FileInstallConflict)) throw error;
                this.invalidate(change.path);
                const latest = await this.local(change.path);
                if (latest) await this.remember(latest, change.path);
                state.conflicts.push({ path: change.path, local: latest?.oid ?? null, remote: change.after, ...remoteTimes,
                  reason: error instanceof FileInstallConflict ? '同步期间本机文件发生变化' : '安卓附件需要选择保留的版本', ...(info ? { remoteSize: info.size } : {}) });
                await this.save(state); continue;
              }
            }
            this.rememberBase(state, change.path, change.after, info?.size ?? remote?.size);
            if (state.gitBases) delete state.gitBases[change.path];
            state.applying.resolved = [...state.applying.resolved ?? [], change.path];
            await this.save(state);
          }
        }
        if (held.length) state.deferredReads = { ...state.deferredReads, [publication.id]: held };
        else if (state.deferredReads) delete state.deferredReads[publication.id];
        state.clock = Math.max(state.clock, publication.clock);
        if (!seen.has(publication.id)) { state.seen.push(publication.id); seen.add(publication.id); }
        delete state.applying; await this.save(state);
        if (state.conflicts.length) throw new Error('有网盘冲突，请选择并保存处理结果');
      }
      this.checkCaseRenames(state, [...selected, ...state.pinned ?? []]);
      const changes: Change[] = [];
      const deferredPaths = new Set(Object.values(state.deferredReads ?? {}).flat().map(entry => entry.path));
      const uploads = new Map<string, { file: FileSnapshot; path: string }>();
      const flushUploads = async () => {
        if (!uploads.size) return;
        this.knownObjects ??= new Set(await this.drive.list('objects'));
        await this.transfers.parallel([...uploads.values()], item => this.remember(item.file, item.path).then(() => {}));
        uploads.clear();
      };
      let clearedOrigins = false;
      for (const path of this.priority.ordered(new Set([...selected, ...Object.keys(state.base), ...state.pinned ?? []]), path => path)) {
        this.validatePath(path, false);
        if (options.skipLocal?.has(path)) continue;
        if (deferredPaths.has(path) || state.gitBases?.[path] || state.gitHandoffs?.[path] || await this.skipLocalScan(path, state)) continue;
        this.validatePath(path);
        if (await this.sameLargeSize(state, path)) continue;
        const local = await this.local(path); const current = local?.oid ?? null;
        if (current === (state.base[path] ?? null)) {
          if (state.gitOrigins?.[path]) { delete state.gitOrigins[path]; clearedOrigins = true; }
          if (state.publishLocal?.includes(path)) {
            state.publishLocal = state.publishLocal.filter(item => item !== path);
            clearedOrigins = true;
          }
          continue;
        }
        if (local) {
          uploads.set(local.oid, { file: local, path });
          if (uploads.size >= this.transfers.concurrency) await flushUploads();
        } else {
          await flushUploads();
          const oid = state.base[path];
          const id = await hash(encode([state.library, state.clock, path, oid]));
          if (!await this.drive.archiveSplitObject?.(oid, id)) {
            const old = await this.object(oid, path);
            const staging = `staging/${crypto.randomUUID()}`;
            await this.upload(staging, old!);
            await this.drive.move(staging, `Trash/${staging.slice('staging/'.length)}`);
          }
        }
        const gitBase = state.base[path] ? undefined : state.gitOrigins?.[path];
        changes.push({ path, before: state.base[path] ?? null, after: current, ...(local ? { size: local.size, createdAt: local.identity.ctime, modifiedAt: local.identity.mtime } : {}), ...(gitBase ? { gitBase } : {}) });
      }
      await flushUploads();
      if (changes.length) {
        state.clock++; state.pending = { id: crypto.randomUUID(), clock: state.clock, library: state.library, changes };
        await this.save(state); await this.publish(state);
      } else if (clearedOrigins) await this.save(state);
      this.waitingForGitMigration = Object.keys(state.gitBases ?? {}).length;
    } finally { this.busy = false; }
  }
  async versions(path: string) {
    if (this.busy) throw new Error('请等待网盘任务完成');
    this.busy = true;
    try {
      this.validatePath(path, false);
      const state = await this.load(); const conflict = state.conflicts.find(item => item.path === path);
      if (!conflict) throw new Error('网盘冲突已变化');
      const info = conflict.remote ? conflict.remoteSize === undefined ? await this.drive.stat?.(`objects/${conflict.remote}`) : { size: conflict.remoteSize } : null;
      const comparable = this.allowsContentDiff(path) && (!conflict.remote || !!info && info.size <= TEXT_LIMIT);
      const local = await this.local(path, comparable); const current = local?.oid ?? null;
      if (current !== conflict.local) { conflict.local = current; await this.save(state); }
      const remoteIsAttachment = Boolean(conflict.remote && (!comparable || local && (!local.bytes || !textFile(local.bytes))));
      const remote = remoteIsAttachment ? null : await this.object(conflict.remote, path);
      return { conflict: { ...conflict }, local: local?.bytes ?? null, remote: remote?.bytes ?? null,
        attachments: { local: local && (!local.bytes || !textFile(local.bytes) || remoteIsAttachment) ? { oid: local.oid, size: local.size, createdAt: local.identity.ctime, modifiedAt: local.identity.mtime } : null,
          remote: remoteIsAttachment ? { oid: conflict.remote!, size: info?.size, createdAt: conflict.remoteCreatedAt, modifiedAt: conflict.remoteModifiedAt } : remote && (!remote.bytes || !textFile(remote.bytes) || local && !local.bytes) ? { oid: remote.oid, size: remote.size, createdAt: conflict.remoteCreatedAt, modifiedAt: conflict.remoteModifiedAt } : null } };
    } finally { this.busy = false; }
  }
  /** Refresh the local fingerprint without downloading the remote file. */
  async conflictReference(path: string): Promise<CloudConflict> {
    if (this.busy) throw new Error('请等待网盘任务完成');
    this.busy = true;
    try {
      this.validatePath(path, false);
      const state = await this.load(); const conflict = state.conflicts.find(item => item.path === path);
      if (!conflict) throw new Error('网盘冲突已变化');
      this.invalidate(path);
      const local = await this.local(path); const current = local?.oid ?? null;
      if (current !== conflict.local) { conflict.local = current; await this.save(state); }
      return { ...conflict };
    } finally { this.busy = false; }
  }
  async resolve(path: string, choice: 'local' | 'remote' | 'both' | 'rename-local' | 'edited', expected: CloudConflict, edited?: Uint8Array) {
    if (this.busy) throw new Error('请等待网盘任务完成');
    this.busy = true;
    try {
      this.validatePath(path, false);
      const state = await this.load(); const current = state.conflicts.find(item => item.path === path);
      if (!current || JSON.stringify(current) !== JSON.stringify(expected)) throw new Error('冲突已变化，请重新比较');
      this.invalidate(path);
      const local = await this.local(path);
      if ((local?.oid ?? null) !== expected.local) throw new Error('本机文件出现新修改，请重新比较');
      if (choice === 'rename-local') {
        if (!local || !current.remote) throw new Error('需要本机和远程文件都存在才能保留两份');
        const remote = await this.object(current.remote, path);
        if (!remote) throw new Error('云端版本文件缺失');
        const copy = await localConflictCopyPath(path, candidate => this.storage.adapter.exists(candidate));
        this.validatePath(copy);
        await this.replace(copy, null, local);
        await this.replace(path, local, remote);
      }
      if (choice === 'remote' && (local?.oid ?? null) !== current.remote) await this.replace(path, local, await this.object(current.remote, path));
      if (choice === 'edited') {
        if (!edited) throw new Error('请填写整理后的内容');
        await this.replace(path, local, await this.files.store(edited));
      }
      if (choice === 'both') {
        const remote = await this.object(current.remote, path);
        if (!local || !remote) throw new Error('删除冲突请选择保留的一端');
        const dot = path.lastIndexOf('.'); const split = dot > path.lastIndexOf('/') ? dot : path.length;
        let suffix = 1; let copy: string;
        do { copy = `${path.slice(0, split)} (远程副本 ${suffix++})${path.slice(split)}`; } while (await this.storage.adapter.exists(copy));
        await this.replace(copy, null, remote); state.pinned = [...state.pinned ?? [], copy];
      }
      this.rememberBase(state, path, current.remote, current.remoteSize);
      if (choice === 'local' || choice === 'edited' || choice === 'both') {
        state.publishLocal = [...new Set([...(state.publishLocal ?? []), path])];
      }
      if (state.gitBases) delete state.gitBases[path];
      if (state.applying?.paths.includes(path)) state.applying.resolved = [...new Set([...state.applying.resolved ?? [], path])];
      state.conflicts = state.conflicts.filter(item => item !== current); await this.save(state);
    } finally { this.busy = false; }
  }
}
