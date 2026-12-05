import { exclusionRegexes } from './exclusions';
import { ExistingGit, readFileTree } from './existing';
import { conflictFingerprint, localConflictCopyPath, type ConflictVersions, type ConflictResolution } from './conflicts';
import git from 'isomorphic-git';
import { Buffer } from 'buffer';
import createHash from 'sha.js';
import ignore from 'ignore';
import { Storage, hash, nativeFileIdentity, safePath } from './storage';
import { gitHttp, type Request } from './network';
import { MIN_POINTER_BYTES, MAX_POINTER_BYTES, Lfs, parsePointer, pointerBytes, lfsAttribute, MAX_BUFFERED_OBJECT, type Pointer } from './lfs';
import { FileInstallConflict, FileStore, FILE_CHUNK } from './file-io';
import { remoteConnection, remoteRefs, validBranch, type ProviderId } from './providers';
import { textFile, mergeText, allowsContentDiff, DEFAULT_DIFF_EXTENSIONS } from './merge';
import { allowedGitSuffixes, compileRules, mayIgnoreGit, nonGitSuffixes, routeFile, routeWithMargin, type StorageRule } from './routing';
import { Transfers, type TransferProgress } from './transfers';
import { ROUTING_IGNORE_START, gitIgnoreScan, hasRoutingSuffixes, localRoutingBlock, mergeLargeGeneratedIgnore, onlyGeneratedIgnoreChanges, updateGitAllowlist, routingIgnore, routingIgnored, sharedIgnoreDefaults, locallyPreserved, updateLocallyPreserved } from './git-routing-ignore';
import { NotePriority } from './priority';
import { MobileAttachmentDecision } from './mobile-install-guard';
import { nativeOid, type HistoryPage, type NativeHistory } from './native-history';
import { deflateGitObject, PackedStore } from './packed-store';
import { readResourceRange } from './resource-range';
import { packedChangedTrees, packedCommitParents, packedTree } from './packed-tree';
import { historyFromHead, parsePackedCommit } from './packed-history';
import type { ExpectedGitRef, GitBackend } from './native-transfer';

export const REGULAR_GIT_LIMIT_MIB = 100;
function ignoresHiddenFolders(rules: ReturnType<typeof compileRules>): boolean {
  const first = rules[0];
  return first?.rule.channel === 'ignore' && first.rule.pattern === '**/.*/**' &&
    !first.bounds.hasMinimum && first.bounds.maximum === Infinity;
}

export type RoutingIgnoreScope = 'local' | 'shared' | 'both' | 'none';
export interface Settings {
  routingIgnoreScope?: RoutingIgnoreScope;
  diffExtensions?: string;
  gitPreviewLimitMiB?: number;
  gitPreviewFollowRules?: boolean;
  parentBinding?: { root: string; prefix: string; remote: string; remoteBranch: string }; commitWholeRepository?: boolean;
  provider?: ProviderId; gitUsername?: string; repositoryMode?: 'existing'; existingRemote?: string; existingRemoteBranch?: string;
  repository: string; branch: string; authorName: string; authorEmail: string;
  autoSync: boolean; intervalMinutes: number; syncOnOpen: boolean; startupDelaySeconds?: number; commitTemplate?: string; lastSuccess: number;
  historyCleanupDays?: number; historyCleanupKeep?: number;
  gitBackend?: GitBackend;
  nativePackThreads?: number; transferConcurrency?: number; syncReadMiBPerSecond?: number; retryDelayMinutes?: number; refreshIntervalSeconds?: number;
  lfs: boolean; lfsThresholdMB: number; exclude: string; excludeRegex: string; clientId: string;
  retryPending: boolean;
  storageRules?: StorageRule[];
  routingMarginMB?: number;
  quarkChunkEnabled?: boolean; quarkChunkThresholdMB?: number;
  storageChunkEnabled?: boolean; storageChunkMB?: number;
  verifyLargeCloudChanges?: boolean;
  cloudHashLimitMiB?: number;
}
export const defaults: Settings = {
  diffExtensions: DEFAULT_DIFF_EXTENSIONS,
  gitPreviewLimitMiB: REGULAR_GIT_LIMIT_MIB,
  provider: 'github', gitUsername: '',
  repository: '', branch: 'main', authorName: '', authorEmail: '',
  historyCleanupDays: 30, historyCleanupKeep: 100, nativePackThreads: 4, transferConcurrency: 3, syncReadMiBPerSecond: 16, autoSync: false, intervalMinutes: 30, syncOnOpen: true, startupDelaySeconds: 30, lastSuccess: 0,
  quarkChunkEnabled: true, quarkChunkThresholdMB: 50,
  storageChunkEnabled: true, storageChunkMB: 50,
  routingMarginMB: 10,
  lfs: true, lfsThresholdMB: 100, exclude: '', excludeRegex: '', clientId: '', retryPending: false,
};
interface Transaction {
  id?: string;
  phase: 'merge' | 'conflict' | 'apply'; base: Record<string, string>; ours?: string; theirs?: string;
  sharedHead?: string; externalMerge?: boolean;
  bootstrap: boolean; conflicts: string[]; resolved: string[]; applied: string[];
}
export interface Change { path: string; kind: '新增' | '修改' | '删除' }
export type SyncPhase = 'idle' | 'prepare' | 'fetch' | 'merge' | 'apply' | 'attachments' | 'push';
export interface SyncState {
  phase: SyncPhase; running: boolean; message: string; localChanges: number | null;
  outgoing: number | null; incoming: number | null; remoteCheckedAt: number; conflicts: number;
}
interface RemoteState { repository: string; branch: string; remoteBranch?: string; parentRoot?: string; checkedAt: number; oid: string | null; url?: string }
export interface GitCloudBase { local: string; git: string }
export const TREE = '.easy-github/tree';
export const GITDIR = '.easy-github/repo';
const JOURNAL = '.easy-github/transaction.json';

export function protectedPath(path: string): boolean {
  const parts = safePath(path).toLowerCase().split('/');
  return parts.some(part => ['.git', '.easy-github', '.obsidian', '.trash'].includes(part));
}
export function exclusionRule(path: string, folder = false): string {
  const selected = safePath(path.trim());
  if (!selected) throw new Error('请选择要排除的文件或文件夹路径');
  return `/${selected.replace(/[!*?\[\]# ]/g, character => `\\${character}`)}${folder ? '/' : ''}`;
}

export function due(settings: Pick<Settings, 'autoSync' | 'intervalMinutes' | 'lastSuccess'>, now: number, retryAfter = 0): boolean {
  return settings.autoSync && now >= retryAfter && now - settings.lastSuccess >= settings.intervalMinutes * 60000;
}

export class RestoreFileChanged extends Error {
  constructor() { super('此文件在恢复期间发生修改，请重新检查后恢复'); }
}

export class Engine {
  nativeHistory?: NativeHistory;
  parentRead?: () => Promise<{ options: Pick<Parameters<typeof git.readTree>[0], 'fs' | 'dir' | 'gitdir'>; prefix: string; history: NativeHistory }>;
  private async parentReader() {
    if (!this.parentRead) throw new Error('此设备无法访问已绑定的上级仓库');
    return this.parentRead();
  }
  prepareAuth: () => Promise<void> = async () => {};
  priority = new NotePriority(() => []);
  readonly fs;
  private existing: ExistingGit;
  readonly lfs: Lfs;
  readonly transfers: Transfers;
  private lfsNames = new Map<string, string>();
  private lfsCandidates = new Map<string, Set<string>>();
  cloudEnabled = false;
  cloudOwned = new Set<string>();
  cloudOwnershipError = '';
  private busy = false;
  private revision = 0;
  private trackedFileCache?: { gitdir: string; head: string; files: string[] | Awaited<ReturnType<typeof readFileTree>> };
  private reviewSnapshots = new Map<string, { oid: string; size: number; mtime: number; ctime: number }>();
  private statusCache = new Map<string, { oid: string; size: number; mtime: number; ctime: number; modified: boolean; contentOid?: string }>();
  private statusCacheKey?: string;
  private migrationCache?: { key: string; entries: Map<string, 'cloud' | 'ignore'>; tracked: Set<string> };
  private fileLists = new Map<boolean, { key: string; paths: Set<string>; dirty: Set<string> }>();
  private listGeneration = 0;
  private previewFileRevisions = new Map<string, number>();
  private nextPreviewFileRevision = 0;
  private previewFileRevision(path: string) {
    const key = path.toLowerCase();
    const previous = this.previewFileRevisions.get(key);
    if (previous !== undefined) return previous;
    const revision = ++this.nextPreviewFileRevision;
    this.previewFileRevisions.set(key, revision);
    if (this.previewFileRevisions.size > 100) this.previewFileRevisions.delete(this.previewFileRevisions.keys().next().value!);
    return revision;
  }
  async previewFileState(path: string) {
    const [stat, native] = await Promise.all([this.storage.adapter.stat?.(path), this.storage.nativeVaultFileIdentity?.(path)]);
    return { stat, signature: JSON.stringify([stat?.type, stat?.size, stat?.mtime, stat?.ctime, native, this.previewFileRevision(path)]) };
  }
  private migrationDirty = new Map<string, number>();
  private routingEventsEnabled = false;
  private routingDirty = new Map<string, number>();
  private routingCache = new Map<boolean, { key: string; text: string; tracked: Set<string>; identity?: string }>();
  private lastIndexReconciliation = 0;
  enableRoutingEvents() { this.routingEventsEnabled = true; this.routingCache.clear(); this.migrationCache = undefined; this.lastIndexReconciliation = Date.now(); }
  reconcileFileIndex(now = Date.now()) {
    if (!this.routingEventsEnabled || now >= this.lastIndexReconciliation && now - this.lastIndexReconciliation < 3600000) return false;
    this.lastIndexReconciliation = now;
    this.listGeneration++; this.revision++;
    this.fileLists.clear(); this.routingCache.clear(); this.migrationCache = undefined;
    this.statusCache.clear(); this.reviewSnapshots.clear(); this.existing.invalidateStatus();
    this.previewFileRevisions.clear();
    return true;
  }
  invalidateFile(path: string, folder = false) {
    const key = path.toLowerCase();
    this.previewFileRevisions.delete(key);
    this.reviewSnapshots.delete(path); this.revision++;
    this.statusCache.delete(path);
    this.existing.invalidateStatus(path, folder);
    if (folder) {
      for (const name of this.previewFileRevisions.keys()) if (name.startsWith(key + '/')) this.previewFileRevisions.delete(name);
      for (const name of this.reviewSnapshots.keys()) if (name.startsWith(path + '/')) this.reviewSnapshots.delete(name);
      for (const name of this.statusCache.keys()) if (name.startsWith(path + '/')) this.statusCache.delete(name);
    }
    this.listGeneration++;
    if (['.gitignore', '.gitattributes'].includes(path.split('/').pop()!)) this.fileLists.clear();
    else for (const list of this.fileLists.values()) list.dirty.add(path);
    if (this.routingEventsEnabled) {
      this.routingDirty.set(path, this.revision);
      this.migrationDirty.set(path, this.revision);
    }
  }
  status = '尚未同步';
  phase: SyncPhase = 'idle';
  lastFailurePhase: SyncPhase = 'idle';
  private stateTask?: Promise<SyncState>;
  private lastState: SyncState = { phase: 'idle', running: false, message: '尚未同步', localChanges: null,
    outgoing: null, incoming: null, remoteCheckedAt: 0, conflicts: 0 };
  constructor(public storage: Storage, private send: Request, public settings: Settings,
    private token: () => string, private changed: (refreshFiles?: boolean) => void = () => {}, private configurationDirectory = '.obsidian',
    credentials: () => Iterable<string> = () => []) {
    this.fs = storage.fs();
    this.existing = new ExistingGit(storage, TREE);
    this.transfers = new Transfers(storage, () => this.changed(false), credentials, () => this.settings.transferConcurrency ?? 3);
    this.send = (...args) => this.transfers.request(send, ...args);
    this.lfs = new Lfs(storage, this.send, () => remoteConnection(settings).repository, token,
      message => this.report(message), () => remoteConnection(settings),
      (pointer, operation, direction, path, manual) => this.transfers.run(`${remoteConnection(settings).provider.name} / ${settings.repository}`,
        path || this.lfsNames.get(pointer.oid) || `附件 ${pointer.oid.slice(0, 8)}`, pointer.size, operation, { direction, manual, channel: 'lfs' }));
    this.lfs.prepareAuth = () => this.prepareAuth();
    this.lfs.uploadOrder = pointers => this.priority.ordered(pointers, pointer => this.lfsNames.get(pointer.oid) ?? '');
    this.lfs.repair = async pointer => {
      const files = new FileStore(this.storage, () => this.transfers.wait());
      let original: Awaited<ReturnType<FileStore['snapshot']>> = null;
      for (const path of this.lfsCandidates.get(pointer.oid) ?? []) {
        if (this.protected(path) || (await this.storage.adapter.stat(path))?.type !== 'file') continue;
        const candidate = await files.snapshot(path);
        if (candidate?.size === pointer.size && candidate.oid === pointer.oid) { original = candidate; break; }
      }
      if (!original) return false;
      const object = this.lfs.objectPath(pointer.oid); const temporary = `${object}.tmp-${crypto.randomUUID()}`;
      try {
        await files.copy(original, temporary);
        const current = await this.storage.adapter.stat(object);
        if (current && current.type !== 'file') throw new Error('附件缓存路径不是文件，请检查后重试');
        if (current) await this.storage.remove(object);
        await this.storage.adapter.rename(temporary, object);
        return true;
      } finally { await this.storage.remove(temporary); }
    };
  }
  get gitdir() { return this.settings.repositoryMode === 'existing' ? '.git' : GITDIR; }
  private routeMargin() { const value = this.settings.routingMarginMB; return Number.isFinite(value) && value! >= 0 && value! <= 100 ? value! : 10; }
  lfsName(oid: string) { return this.lfsNames.get(oid); }
  private get remote() { return this.settings.repositoryMode === 'existing' ? this.settings.existingRemote || 'origin' : 'origin'; }
  private get remoteBranch() { return this.settings.parentBinding?.remoteBranch ?? (this.settings.repositoryMode === 'existing' ? this.settings.existingRemoteBranch || this.settings.branch : this.settings.branch); }
  get gitTransferConnectionId() {
    const { provider, repository, branch, parentBinding } = this.settings;
    const scope = parentBinding ? [parentBinding.root, parentBinding.prefix, parentBinding.remote] : null;
    const identity = JSON.stringify([this.gitdir, provider ?? 'github', repository, branch, this.remote, this.remoteBranch, scope]);
    return createHash('sha256').update(new TextEncoder().encode(identity)).digest('hex');
  }
  get options() { return { fs: this.settings.repositoryMode === 'existing' ? this.existing.fs : this.fs, dir: `/${TREE}`, gitdir: `/${this.gitdir}` }; }
  async archivePrivateGit(persist: () => Promise<void>): Promise<string> {
    return this.exclusive(async () => {
      const { adapter } = this.storage;
      if (this.settings.repositoryMode || this.settings.parentBinding || !await adapter.exists(GITDIR))
        throw new Error('没有可移除的插件独立仓库');
      const backup = '.easy-github/git-backups/' + crypto.randomUUID();
      await this.storage.mkdir(backup);
      const previous = { ...this.settings };
      await this.storage.atomicJson(backup + '/binding.json', {
        provider: previous.provider, branch: previous.branch, repository: previous.repository.replace(/(https?:\/\/)[^/@]+@/gi, '$1').split(/[?#]/)[0],
        autoSync: previous.autoSync, syncOnOpen: previous.syncOnOpen
      });
      // Disable automatic operations before moving state. Move the repo last so
      // an interrupted archive can be finished without starting a new history.
      const disconnected = { repository: '', lastSuccess: 0, autoSync: false, syncOnOpen: false, retryPending: false };
      Object.assign(this.settings, disconnected);
      try { await persist(); } catch (error) { Object.assign(this.settings, previous); throw error; }
      const names = ['transaction', 'remote-state', 'reviewed', 'git-cloud-bases', 'git-cloud-origins', 'git-kept-bases']
        .flatMap(name => [name + '.json.tmp', name + '.json']);
      const moved: string[] = [];
      try {
        for (const name of [...names, 'tree', 'repo']) {
          const source = '.easy-github/' + name;
          if (!await adapter.exists(source)) continue;
          await adapter.rename(source, backup + '/' + name);
          moved.push(name);
        }
      } catch (error) {
        for (const name of moved.reverse()) await adapter.rename(backup + '/' + name, '.easy-github/' + name);
        Object.assign(this.settings, previous);
        try { await persist(); }
        catch (saveError) { Object.assign(this.settings, disconnected); throw saveError; }
        throw error;
      }
      this.trackedFileCache = undefined; this.routingCache.clear(); this.migrationCache = undefined;
      this.fileLists.clear(); this.reviewSnapshots.clear();
      this.report('已移除插件的本地仓库');
      return backup;
    }, { repository: false });
  }
  async hasHistory() { return this.storage.adapter.exists(`${this.gitdir}/HEAD`); }
  async existingRepository() { return this.existing.detect(); }
  async protectExistingFiles() { await this.existing.excludeInternal(); }
  async validateExisting() {
    const found = await this.existing.detect();
    if (!found) throw new Error('没有找到本地 Git 仓库');
    await this.existing.validate(found.branch);
    await this.existing.configure();
    return found;
  }
  get author() { return { name: this.settings.authorName || 'Obsidian', email: this.settings.authorEmail || 'obsidian@local.invalid' }; }
  get running() { return this.busy; }
  private protected(path: string): boolean {
    const normalized = safePath(path).toLowerCase();
    const configuration = safePath(this.configurationDirectory).toLowerCase();
    return protectedPath(path) || normalized === configuration || normalized.startsWith(configuration + '/');
  }
  private notify(refreshFiles?: boolean) {
    try { this.changed(refreshFiles); } catch { /* A view refresh must not change synchronization state. */ }
  }
  report(message: string) { this.status = message; this.notify(); }
  private stage(phase: SyncPhase, message: string) { this.phase = phase; this.report(message); }
  async exclusive<T>(operation: () => Promise<T>, options: { refreshFiles?: boolean; repository?: boolean; resumeExternalMerge?: boolean; preserveStatusCache?: boolean } = {}): Promise<T> {
    if (this.busy) throw new Error('已有操作正在进行，请稍候');
    this.reviewSnapshots.clear();
    if (!options.preserveStatusCache) this.statusCache.clear();
    this.revision++; this.busy = true; this.notify();
    try {
      if (this.settings.repositoryMode !== 'existing' || options.repository === false) return await operation();
      const pending = await this.transaction();
      return await this.existing.run(this.settings.branch, this.remote, Boolean(pending && !pending.externalMerge), async () => {
        const head = pending?.sharedHead ? await this.head() : undefined;
        if (pending?.sharedHead && pending.sharedHead !== head) {
          if (!options.resumeExternalMerge || !pending.externalMerge || !head || !pending.ours || !pending.theirs)
            throw new Error('外部 Git 修改了当前历史，请先检查未完成的同步');
          for (const ancestor of [pending.ours, pending.theirs]) {
            if (head !== ancestor && !await git.isDescendent({ ...this.options, oid: head, ancestor }))
              throw new Error('请在 GitHub Desktop 合并本机与远程版本后继续同步');
          }
          pending.phase = 'apply';
          pending.externalMerge = false;
          pending.sharedHead = head;
          await this.save(pending);
        }
        try { return await operation(); }
        finally {
          const current = await this.transaction();
          if (current) { current.sharedHead = await this.head(); await this.save(current); }
        }
      }, this.remoteBranch);
    }
    catch (error) { this.lastFailurePhase = this.phase === 'idle' ? 'prepare' : this.phase; throw error; }
    finally { this.revision++; this.busy = false; this.phase = 'idle'; this.notify(options.refreshFiles ?? true); }
  }
  async initialize(): Promise<void> {
    if (this.settings.parentBinding) throw new Error('上级仓库需通过原生 Git 操作，请检查当前仓库绑定');
    const { url } = remoteConnection(this.settings);
    if (!validBranch(this.settings.branch)) throw new Error('分支名称格式不正确，请检查连接设置');
    await this.storage.mkdir(TREE);
    if (this.settings.repositoryMode === 'existing') {
      await this.verifyExistingConnection(url);
      return;
    }
    if (!await this.storage.adapter.exists(`${GITDIR}/HEAD`)) {
      await git.init({ ...this.options, defaultBranch: this.settings.branch });
    }
    const current = await git.currentBranch(this.options);
    if (current !== this.settings.branch) throw new Error('当前分支与连接设置不一致，请在仓库页面切换分支');
    const remotes = await git.listRemotes(this.options);
    const origin = remotes.find(remote => remote.remote === 'origin');
    if (origin && origin.url !== url) throw new Error('本地历史属于另一个仓库，请使用独立笔记库连接新仓库');
    if (!origin) await git.addRemote({ ...this.options, remote: 'origin', url });
    await git.setConfig({ ...this.options, path: `branch.${this.settings.branch}.remote`, value: 'origin' });
    await git.setConfig({ ...this.options, path: `branch.${this.settings.branch}.merge`, value: `refs/heads/${this.settings.branch}` });
  }
  private async verifyExistingConnection(url: string) {
    const found = await this.existing.detect(this.remote);
    if (!found) throw new Error('本地 Git 仓库已移动，请检查 .git 文件夹');
    if (found.branch !== this.settings.branch) throw new Error('本地分支已切换，请在设置中重新识别仓库');
    if (found.remoteBranch !== this.remoteBranch) throw new Error('远程分支配置已变化，请在设置中重新识别仓库');
    if (found.provider !== (this.settings.provider ?? 'github') || found.url !== url) throw new Error('本地远程地址已变化，请在设置中重新识别仓库');
    await this.existing.validate(this.settings.branch);
  }
  async head(): Promise<string | undefined> {
    if (this.settings.parentBinding) return git.resolveRef({ ...(await this.parentReader()).options, ref: 'HEAD' });
    try { return await git.resolveRef({ ...this.options, ref: 'HEAD' }); }
    catch (error) {
      if ((error as { code?: string }).code === 'NotFoundError') return undefined;
      throw error;
    }
  }
  async transaction() { return this.storage.json<Transaction>(JOURNAL); }
  async pendingCloudBases() {
    const saved = await this.storage.json<Record<string, GitCloudBase>>('.easy-github/git-cloud-bases.json') ?? {};
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) throw new Error('Git 迁移基准记录格式有误');
    for (const [path, base] of Object.entries(saved)) {
      if (!path || safePath(path) !== path || this.protected(path) || !base || !/^[a-f0-9]{64}$/.test(base.local) || !/^[a-f0-9]{40}$/.test(base.git)) throw new Error('Git 迁移基准记录格式有误');
    }
    return Object.assign(Object.create(null), saved) as Record<string, GitCloudBase>;
  }
  async clearCloudBases() { await this.storage.remove('.easy-github/git-cloud-bases.json'); await this.storage.remove('.easy-github/git-cloud-bases.json.tmp'); }
  async pendingCloudOrigins() {
    const saved = await this.storage.json<Record<string, string>>('.easy-github/git-cloud-origins.json') ?? {};
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) throw new Error('Git 迁移来源记录格式有误');
    for (const [path, oid] of Object.entries(saved)) {
      if (!path || safePath(path) !== path || this.protected(path) || typeof oid !== 'string' || !/^[a-f0-9]{40}$/.test(oid)) throw new Error('Git 迁移来源记录格式有误');
    }
    return Object.assign(Object.create(null), saved) as Record<string, string>;
  }
  async clearCloudOrigins() { await this.storage.remove('.easy-github/git-cloud-origins.json'); await this.storage.remove('.easy-github/git-cloud-origins.json.tmp'); }
  private async keptBases() {
    const saved = await this.storage.json<Record<string, string>>('.easy-github/git-kept-bases.json') ?? {};
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) throw new Error('本地保留记录格式有误');
    for (const [path, oid] of Object.entries(saved)) {
      if (!path || safePath(path) !== path || this.protected(path) || typeof oid !== 'string' || !/^[a-f0-9]{64}$/.test(oid)) throw new Error('本地保留记录格式有误');
    }
    return Object.assign(Object.create(null), saved) as Record<string, string>;
  }
  private async rememberRemote(oid?: string) {
    await this.storage.atomicJson('.easy-github/remote-state.json', {
      repository: this.settings.repository, branch: this.settings.branch, checkedAt: Date.now(), oid: oid ?? null,
      url: remoteConnection(this.settings).url, remoteBranch: this.remoteBranch, parentRoot: this.settings.parentBinding?.root,
    } satisfies RemoteState);
  }
  private captureRemoteBinding() {
    const settings = { ...this.settings };
    const connection = remoteConnection(settings);
    const remote = this.remote, remoteBranch = this.remoteBranch;
    const verifySettings = () => {
      if (this.settings.parentBinding || this.settings.repositoryMode !== settings.repositoryMode
        || this.settings.branch !== settings.branch || this.settings.repository !== settings.repository
        || this.remote !== remote || this.remoteBranch !== remoteBranch || remoteConnection(this.settings).url !== connection.url)
        throw new Error('仓库连接已变化，请重试');
    };
    return { settings, connection, remote, remoteBranch, verifySettings };
  }
  private matchesRemote(cached: RemoteState) {
    return cached.repository === this.settings.repository && cached.branch === this.settings.branch
      && cached.parentRoot === this.settings.parentBinding?.root
      && (cached.remoteBranch ?? cached.branch) === this.remoteBranch
      && (cached.url ? cached.url === remoteConnection(this.settings).url : (this.settings.provider ?? 'github') === 'github');
  }
  async remoteCheckTime(): Promise<number> {
    const cached = await this.storage.json<RemoteState>('.easy-github/remote-state.json');
    return cached && this.matchesRemote(cached) ? cached.checkedAt : 0;
  }
  private async reachable(oid: string | undefined, shallow: ReadonlySet<string>, cache = {}, packed = new PackedStore(this.storage, this.gitdir)): Promise<Set<string>> {
    const result = new Set<string>();
    const pending = oid ? [oid] : [];
    while (pending.length) {
      const current = pending.pop()!;
      if (result.has(current)) continue;
      result.add(current);
      if (shallow.has(current)) continue;
      pending.push(...await this.commitParents(current, cache, packed));
    }
    return result;
  }
  private async commitParents(oid: string, cache: object, packed: PackedStore) {
    return packedCommitParents(await packed.object(oid)) ??
      (await git.readCommit({ ...this.options, cache, oid })).commit.parent;
  }
  private async outgoingCommits(local: string | undefined, remote: string | undefined, cache: object, packed: PackedStore) {
    const outgoing = new Set<string>();
    if (!local || local === remote) return outgoing;
    const shallow = await this.shallowHistoryBoundary();
    let current = local;
    while (current !== remote) {
      outgoing.add(current);
      if (shallow.has(current)) break;
      const parents = await this.commitParents(current, cache, packed);
      if (parents.length === 0) break;
      if (parents.length > 1) {
        // A merged side branch can contain commits already on the remote.
        const uploaded = await this.reachable(remote, shallow, cache, packed);
        for (const oid of await this.reachable(current, shallow, cache, packed)) outgoing.add(oid);
        for (const oid of uploaded) outgoing.delete(oid);
        return outgoing;
      }
      current = parents[0];
    }
    if (remote && current !== remote) {
      for (const oid of await this.reachable(remote, shallow, cache, packed)) outgoing.delete(oid);
    }
    return outgoing;
  }
  async state(localChanges?: number | null): Promise<SyncState> {
    if (this.running) return { ...this.lastState, phase: this.phase, running: true, message: this.status, localChanges: null };
    if (localChanges === null) return this.readState(null);
    if (this.stateTask) return this.stateTask;
    const task = this.readState(localChanges);
    this.stateTask = task;
    try { return await task; }
    finally { if (this.stateTask === task) this.stateTask = undefined; }
  }
  private async readState(localChanges?: number | null, attempt = 0): Promise<SyncState> {
    const revision = this.revision;
    if (this.running) return { ...this.lastState, phase: this.phase, running: true, message: this.status, localChanges: null };
    const transaction = await this.transaction();
    const cached = await this.storage.json<RemoteState>('.easy-github/remote-state.json');
    const remote = cached && this.matchesRemote(cached) ? cached : null;
    const head = await this.head();
    const diverged = remote && remote.oid !== (head ?? null);
    const counts = remote && !diverged ? { outgoing: 0, incoming: 0 }
      : diverged && localChanges !== null ? await this.pendingCounts(head, remote.oid ?? undefined)
      : { outgoing: null, incoming: null };
    const state = { phase: this.phase, running: this.running, message: this.status,
      localChanges: this.running || transaction || localChanges === null ? null : localChanges ?? (await this.changes()).length,
      ...counts,
      remoteCheckedAt: remote?.checkedAt ?? 0, conflicts: transaction?.conflicts.length ?? 0 };
    if (this.running) return { ...this.lastState, phase: this.phase, running: true, message: this.status, localChanges: null };
    if (revision !== this.revision) {
      if (attempt >= 2) throw new Error('文件正在持续变化，请稍后刷新状态');
      return this.readState(localChanges === null ? null : undefined, attempt + 1);
    }
    this.lastState = state;
    return state;
  }
  private async pendingCounts(local?: string, remote?: string) {
    if (this.settings.parentBinding) return (await this.parentReader()).history.versionCounts(local, remote);
    if (this.nativeHistory && !this.busy) {
      try { return await this.nativeHistory.versionCounts(local, remote); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
    const cache = {}, packed = new PackedStore(this.storage, this.gitdir);
    const shallow = await this.shallowHistoryBoundary();
    const left = await this.reachable(local, shallow, cache, packed);
    const right = await this.reachable(remote, shallow, cache, packed);
    let shared = 0;
    for (const oid of left) if (right.has(oid)) shared++;
    return { outgoing: left.size - shared, incoming: right.size - shared };
  }
  async checkRemote(): Promise<void> {
    if (this.settings.parentBinding) return this.exclusive(async () => {
      if (await this.transaction()) throw new Error('请先继续当前同步或处理冲突');
      if (!this.parentCheckRemote) throw new Error('此设备无法访问已绑定的上级仓库');
      this.stage('fetch', '正在检查远程更新');
      await this.rememberRemote(await this.parentCheckRemote(true));
      this.report('远程状态已更新');
    }, { repository: false });
    await this.exclusive(async () => {
      if (await this.transaction()) throw new Error('请先继续当前同步或处理冲突');
      await this.initialize();
      this.stage('fetch', '正在检查远程更新');
      await this.fetchRemote();
      this.report('远程状态已更新');
    });
  }
  async needsSync(): Promise<boolean> {
    if (this.settings.parentBinding) {
      if (!this.parentNeedsSync) return true;
      const result = await this.parentNeedsSync();
      if (!result.changed) await this.rememberRemote(result.oid);
      return result.changed;
    }
    if (await this.transaction()) return true;
    if ((await (this.pendingChanges ?? this.readChanges(1))).length) return true;
    return this.exclusive(async () => {
      await this.prepareAuth();
      const { settings, connection, remoteBranch, verifySettings } = this.captureRemoteBinding();
      const refs = await remoteRefs(this.send, settings, this.token());
      verifySettings();
      if (settings.repositoryMode === 'existing') await this.verifyExistingConnection(connection.url);
      const head = await this.head();
      verifySettings();
      const branch = refs.find(ref => ref.ref === `refs/heads/${remoteBranch}`);
      if (!branch && refs.length) throw new Error('远程仓库中没有所选分支，请检查分支名称');
      if (branch?.oid !== head) return true;
      await this.rememberRemote(branch?.oid);
      return false;
    }, { refreshFiles: false, repository: false });
  }
  async versionPage(direction: 'outgoing' | 'incoming', limit = 20): Promise<HistoryPage> {
    const cached = await this.storage.json<RemoteState>('.easy-github/remote-state.json');
    if (!cached || !this.matchesRemote(cached)) throw new Error('请先检查远程更新');
    const local = await this.head();
    const tip = direction === 'outgoing' ? local : cached.oid;
    const other = direction === 'outgoing' ? cached.oid ?? undefined : local;
    if (!tip || tip === other) return { entries: [], hasMore: false };
    if (this.settings.parentBinding) return (await this.parentReader()).history.versionPage(tip, other, limit);
    if (this.nativeHistory && !this.busy) {
      try { return await this.nativeHistory.versionPage(tip, other, limit); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
    const shallow = await this.shallowHistoryBoundary();
    const excluded = await this.reachable(other, shallow);
    if (excluded.has(tip)) return { entries: [], hasMore: false };
    return this.embeddedHistoryPage(tip, limit, shallow, excluded);
  }
  private async gitIgnoreCase() {
    const parent = this.settings.parentBinding ? await this.parentReader() : undefined;
    const options = parent?.options ?? this.options;
    const configured: unknown = await git.getConfig({ ...options, path: 'core.ignorecase' });
    if (configured !== undefined) return configured === true || typeof configured === 'string' && /^(true|yes|on|1)$/i.test(configured.trim());
    const native = parent?.history ?? this.nativeHistory;
    if (!native?.ignoreCase) return false;
    try { await (options.fs as typeof import('node:fs')).promises.stat(options.gitdir + '/config'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
    try { return await native.ignoreCase() ?? false; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
  }
  private async globalGitIgnore() {
    const parent = this.settings.parentBinding ? await this.parentReader() : undefined;
    const native = parent?.history ?? this.nativeHistory;
    if (!native?.globalIgnore) return '';
    const options = parent?.options ?? this.options;
    try { await (options.fs as typeof import('node:fs')).promises.stat(options.gitdir + '/config'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''; throw error; }
    try { return await native.globalIgnore(); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''; throw error; }
  }
  private async readGitIgnoreFile(fs: { promises: { readFile(path: string, encoding: 'utf8'): Promise<unknown> } }, file: string) {
    try { return String(await fs.promises.readFile(file, 'utf8')); }
    catch (error) {
      if (['ENOENT', 'ENOTDIR', 'EISDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return '';
      throw error;
    }
  }
  private gitIgnoreScan(globalIgnore: () => Promise<string> = () => this.globalGitIgnore(), localExclude?: () => Promise<string>) {
    if (this.settings.parentBinding) {
      const scanner = this.parentReader().then(parent => {
        const fs = parent.options.fs as typeof import('node:fs');
        const root = parent.options.dir;
        const gitdir = parent.options.gitdir ?? root + '/.git';
        const scan = gitIgnoreScan(path => {
          if (localExclude && path === gitdir + '/info/exclude') return localExclude();
          const target = path.startsWith(gitdir + '/') ? path : root + '/' + path;
          return this.readGitIgnoreFile(fs, target);
        }, gitdir, () => this.gitIgnoreCase(), globalIgnore);
        return (path: string) => scan(parent.prefix.replace(/\/$/, '') + '/' + path);
      });
      return async (path: string) => (await scanner)(path);
    }
    const { fs, gitdir } = this.options;
    return gitIgnoreScan(path => localExclude && path === gitdir + '/info/exclude'
      ? localExclude() : this.readGitIgnoreFile(fs, path), gitdir, () => this.gitIgnoreCase(), globalIgnore);
  }
  async exclusionPreview(rules: string) {
    const gitIgnores = this.gitIgnoreScan();
    const matcher = ignore().add(rules.split(/\r?\n/).filter(Boolean));
    const expressions = exclusionRegexes(this.settings.excludeRegex || '');
    const tracked = new Set(await this.committedFiles());
    const sources = await Promise.all((await this.ignoreSources()).map(async source => ({
      source, prefix: source.slice(0, -'.gitignore'.length), matcher: ignore().add(await this.storage.text(source)),
    })));
    const result: { path: string; tracked: boolean; matched: boolean; excluded: boolean; reason: string; localMatched: boolean; gitMatched: boolean }[] = [];
    for (const path of await this.storage.files('', value => this.protected(value))) {
      const own = matcher.test(path);
      const expression = !own.unignored && expressions.find(item => item.matches(path));
      const localMatched = own.ignored || Boolean(expression);
      const gitMatched = await gitIgnores(path);
      const matched = localMatched || gitMatched;
      let reason = own.ignored ? `插件规则 ${own.rule?.pattern ?? ''}` : expression ? `正则 ${expression.source}` : '';
      if (matched && !reason) {
        for (const source of sources) {
          if (!path.startsWith(source.prefix)) continue;
          const relative = path.slice(source.prefix.length);
          const match = source.matcher.test(relative);
          if (match.ignored) reason = `${source.source} · ${match.rule?.pattern ?? ''}`;
          const parts = relative.split('/');
          if (parts.slice(0, -1).some((_, index) => source.matcher.ignores(parts.slice(0, index + 1).join('/') + '/'))) break;
        }
        if (!reason) reason = 'Git 忽略规则';
      }
      result.push({ path, tracked: tracked.has(path), matched, excluded: matched && !tracked.has(path), reason, localMatched, gitMatched });
    }
    return result;
  }
  async ignoreSources(path = '', folder = false): Promise<string[]> {
    const result: string[] = [];
    for (const file of await this.storage.files('', value => this.protected(value))) {
      if (file.split('/').pop() !== '.gitignore') continue;
      const prefix = file.slice(0, -'.gitignore'.length);
      if (!path || path.startsWith(prefix) || folder && prefix.startsWith(path + '/')) result.push(file);
    }
    return result.sort((a, b) => a.split('/').length - b.split('/').length);
  }
  async updateIgnoreFile(path: string, expected: Uint8Array | null, text: string) {
    await this.exclusive(async () => {
      const local = path === this.localGitIgnorePath;
      if (!local && (this.protected(path) || path.split('/').pop() !== '.gitignore')) throw new Error('请选择笔记库中的 .gitignore 文件');
      if (local) await this.storage.mkdir(this.gitdir + '/info');
      if (!await this.storage.guardedUpdate(path, expected, new TextEncoder().encode(text))) throw new Error('规则文件已经变化，请重新打开后编辑');
      this.fileLists.clear();
      this.listGeneration++;
    }, { repository: false });
  }
  get localGitIgnorePath() { return this.settings.parentBinding ? undefined : this.gitdir + '/info/exclude'; }
  async includePath(path: string, folder: boolean, scope: 'both' | 'local' | 'git' = 'both'): Promise<string> {
    return this.exclusive(async () => {
      path = safePath(path);
      if (!path || this.protected(path)) throw new Error('受保护目录始终排除');
      const exceptions = (relative: string, original: string) => {
        if (!relative) return ['!/**'];
        const parts = relative.split('/');
        const matcher = ignore().add(original);
        const rules: string[] = [];
        for (let index = 1; index < parts.length; index++) {
          const parent = parts.slice(0, index).join('/');
          const rule = exclusionRule(parent, true);
          rules.push(`!${rule}`);
          if (matcher.ignores(parent + '/')) rules.push(rule + '*');
        }
        rules.push(`!${exclusionRule(relative, folder)}`);
        if (folder) rules.push(`!${exclusionRule(relative, true)}**`);
        return rules;
      };
      const own = this.settings.exclude.trimEnd() + '\n' + exceptions(path, this.settings.exclude).join('\n') + '\n';
      if (scope !== 'local') for (const source of await this.ignoreSources(path, folder)) {
        const prefix = source.slice(0, -'.gitignore'.length);
        const relative = path.startsWith(prefix) ? path.slice(prefix.length) : '';
        const expected = await this.storage.read(source);
        const original = new TextDecoder().decode(expected);
        let text = original.trimEnd() + '\n' + exceptions(relative, original).join('\n') + '\n';
        if (source === '.gitignore') {
          const selected = exclusionRule(path);
          text = updateLocallyPreserved(text, [], rule => rule === selected || folder && rule.startsWith(`${selected}/`));
        }
        if (!await this.storage.guardedUpdate(source, expected, new TextEncoder().encode(text))) throw new Error('规则文件已经变化，请重新检查后重试');
      }
      if (scope !== 'git') this.settings.exclude = own;
      return this.settings.exclude;
    });
  }
  async stopTracking(path: string, folder = false): Promise<void> {
    if (this.settings.parentBinding) throw new Error('请在上级仓库的 Git 客户端停止跟踪文件');
    await this.exclusive(async () => {
      path = safePath(path);
      if (!path || this.protected(path) || path === '.gitignore') throw new Error('此路径用于配置或保护同步，无法停止跟踪');
      if (await this.transaction()) throw new Error('请先完成当前同步或处理冲突');
      await this.initialize();
      const override = (file: string) => file === path || folder && file.startsWith(path + '/');
      await this.snapshot(override); await this.commitSnapshot('停止跟踪前保存当前修改');
      const affected = (await this.committedFiles()).filter(file => file === path || folder && file.startsWith(path + '/'));
      const expected = await this.storage.adapter.exists('.gitignore') ? await this.storage.read('.gitignore') : null;
      const text = new TextDecoder().decode(expected ?? new Uint8Array());
      const rule = exclusionRule(path, folder);
      const ignored = text.split(/\r?\n/).includes(rule) ? text : text.trimEnd() + '\n' + rule + '\n';
      const updated = updateLocallyPreserved(ignored, affected.map(file => exclusionRule(file)));
      if (!await this.storage.guardedUpdate('.gitignore', expected, new TextEncoder().encode(updated))) throw new Error('规则文件已经变化，请重试');
      await this.snapshot(override);
      for (const file of affected) if (!this.protected(file)) await this.storage.remove(`${TREE}/${file}`);
      await this.commitSnapshot(`停止跟踪 ${path}`);
      this.report('已停止跟踪并保存到历史，可以同步这次变更');
    });
  }
  async routedTracked() {
    const rules = compileRules(this.settings.storageRules ?? []);
    if (!mayIgnoreGit(rules) && !this.cloudOwned.size) {
      this.migrationCache = undefined; this.migrationDirty.clear(); return [];
    }
    const dirty = new Map(this.migrationDirty);
    const key = this.routingEventsEnabled ? await this.routingStateKey() : undefined;
    const cached = key !== undefined && this.migrationCache?.key === key ? this.migrationCache : undefined;
    const entries = new Map(cached?.entries);
    const tracked = cached?.tracked ?? new Set(await this.committedFiles());
    const candidates = new Set<string>();
    if (cached) {
      for (const path of dirty.keys()) {
        if (tracked.has(path)) candidates.add(path);
        else for (const file of tracked) if (file.startsWith(path + '/')) candidates.add(file);
      }
    }
    for (const path of cached ? candidates : tracked) {
      entries.delete(path);
      if (this.protected(path) || ['.gitignore', '.gitattributes'].includes(path.split('/').pop()!)) continue;
      const stat = await this.storage.adapter.stat(path);
      if (!stat || stat.type !== 'file') continue;
      const channel = this.cloudOwned.has(path) ? 'cloud' : routeWithMargin(path, stat.size, rules, 'git', this.routeMargin())?.channel ?? (rules.length ? 'ignore' : 'git');
      if (channel === 'cloud' || channel === 'ignore' || channel === 'manual') entries.set(path, channel === 'manual' ? 'ignore' : channel);
    }
    if (key !== undefined) {
      this.migrationCache = { key, entries, tracked };
      for (const [path, revision] of dirty) if (this.migrationDirty.get(path) === revision) this.migrationDirty.delete(path);
    }
    return [...entries].map(([path, channel]) => ({ path, channel }));
  }
  /** Identify cloud files that crossed a Git boundary; this does not transfer ownership. */
  async cloudToGitCandidates(): Promise<string[]> {
    if (this.cloudOwnershipError) throw new Error(this.cloudOwnershipError);
    const rules = compileRules(this.settings.storageRules ?? []);
    const result: string[] = [];
    for (const path of this.cloudOwned) {
      if (this.protected(path) || ['.gitignore', '.gitattributes'].includes(path.split('/').pop()!)) continue;
      const stat = await this.storage.adapter.stat(path);
      if (stat?.type !== 'file') continue;
      if (routeWithMargin(path, stat.size, rules, 'cloud', this.routeMargin())?.channel === 'git') result.push(path);
    }
    return result.sort();
  }
  async verifyCloudGitHandoff(path: string, oid: string, commit: string): Promise<boolean> {
    if (!path || safePath(path) !== path || this.protected(path)
        || !/^[a-f0-9]{64}$/.test(oid) || !/^[a-f0-9]{40}$/.test(commit)) return false;
    const head = await this.head();
    if (!head) return false;
    const options = this.settings.parentBinding ? (await this.parentReader()).options : this.options;
    try {
      if (head !== commit && !await git.isDescendent({ ...options, oid: head, ancestor: commit })) return false;
      const cache = {};
      const object = await this.historicalBlobOid(commit, path, cache);
      if (!object || head !== commit && await this.historicalBlobOid(head, path, cache) !== object) return false;
      const bytes = await this.blob(commit, path, cache);
      if (!bytes || parsePointer(bytes) || await hash(bytes) !== oid) return false;
      const local = await new FileStore(this.storage).snapshot(path, false, { metadataOnly: true });
      return local?.oid === oid && await this.head() === head;
    } catch (error) {
      if ((error as { code?: string }).code === 'NotFoundError') return false;
      throw error;
    }
  }
  async verifyPushedCloudGitHandoff(path: string, oid: string, commit: string): Promise<boolean> {
    if (!this.settings.repository || !await this.verifyCloudGitHandoff(path, oid, commit)) return false;
    const branch = this.remoteBranch;
    const url = remoteConnection(this.settings).url;
    let remote: string | undefined;
    if (this.settings.parentBinding) remote = await this.parentCheckRemote?.();
    else {
      await this.prepareAuth();
      const refs = await remoteRefs(this.send, this.settings, this.token());
      remote = refs.find(ref => ref.ref === `refs/heads/${branch}`)?.oid;
    }
    if (!remote || branch !== this.remoteBranch || url !== remoteConnection(this.settings).url) return false;
    if (remote === commit) return true;
    const options = this.settings.parentBinding ? (await this.parentReader()).options : this.options;
    try {
      const cache = {};
      if (!await git.isDescendent({ ...options, oid: remote, ancestor: commit, cache })) return false;
      const object = await this.historicalBlobOid(commit, path, cache);
      return Boolean(object && await this.historicalBlobOid(remote, path, cache) === object);
    } catch (error) {
      if ((error as { code?: string }).code === 'NotFoundError') return false;
      throw error;
    }
  }
  async prepareCloudGitCommit(path: string, oid: string): Promise<{ head: string; commit: string }> {
    return this.exclusive(async () => {
      if (await this.transaction()) throw new Error('当前仓库无法准备 Git 交接');
      if (!/^[a-f0-9]{64}$/.test(oid) || !(await this.cloudToGitCandidates()).includes(path))
        throw new Error('文件已不符合迁回 Git 的规则');
      const parent = this.settings.parentBinding ? await this.parentReader() : undefined;
      const options = parent?.options ?? this.options;
      const head = await this.head();
      if (!head) throw new Error('缺少 Git 迁移基准，请重新同步');
      const stat = await this.storage.adapter.stat(path);
      if (!stat || stat.type !== 'file') throw Object.assign(new Error('迁移文件不存在'), { code: 'CLOUD_HANDOFF_FILE_NOT_READY' });
      this.checkRegularGitSize(path, stat.size);
      const bytes = await this.storage.read(path);
      this.checkRegularGitSize(path, bytes.length);
      if (parsePointer(bytes) || await hash(bytes) !== oid)
        throw Object.assign(new Error('本机文件已变化，请先同步或处理冲突'), { code: 'CLOUD_HANDOFF_FILE_NOT_READY' });
      const parts = (parent ? `${parent.prefix}/${path}` : path).split('/');
      const object = await this.handoffTree(options, head, parts, bytes);
      if (await this.head() !== head || parent && (await this.parentReader()).options.gitdir !== options.gitdir)
        throw new Error('Git 分支已变化，请重试');
      const commit = await git.commit({ ...options, tree: object, parent: [head], noUpdateBranch: true,
        author: this.author, message: '将网盘文件迁回 Git' });
      return { head, commit };
    }, { repository: false });
  }
  private async handoffTree(options: Pick<Parameters<typeof git.readTree>[0], 'fs' | 'dir' | 'gitdir'>,
    head: string, parts: string[], bytes?: Uint8Array) {
    const cache = {};
    const directories: import('isomorphic-git').TreeEntry[][] = [];
    let current: string | undefined = head;
    for (const [depth, name] of parts.entries()) {
      const entries: import('isomorphic-git').TreeEntry[] = current ? (await git.readTree({ ...options, oid: current, cache })).tree : [];
      const child = entries.find(entry => entry.path === name);
      if (entries.some(entry => entry.path !== name && entry.path.toLowerCase() === name.toLowerCase()))
        throw new Error('迁回路径与 Git 中的路径大小写冲突');
      const leaf = depth === parts.length - 1;
      if (bytes ? child && (leaf || child.type !== 'tree') : !child || child.type !== (leaf ? 'blob' : 'tree'))
        throw new Error(bytes ? '迁回路径已被 Git 占用' : '迁移文件已不在 Git 中');
      directories.push(entries);
      current = child?.oid;
    }
    let object = bytes ? await git.writeBlob({ ...options, blob: bytes }) : undefined;
    for (let depth = parts.length - 1; depth >= 0; depth--) {
      const leaf = depth === parts.length - 1;
      const name = parts[depth];
      const entries = directories[depth].filter(entry => entry.path !== name);
      if (object) entries.push({ path: name, oid: object, type: leaf ? 'blob' : 'tree', mode: leaf ? '100644' : '040000' });
      object = entries.length || depth === 0 ? await git.writeTree({ ...options, tree: entries }) : undefined;
    }
    return object!;
  }
  async prepareParentCloudRemoval(path: string): Promise<{ head: string; commit: string; gitBlob: string }> {
    return this.exclusive(async () => {
      if (!this.settings.parentBinding || await this.transaction()) throw new Error('当前仓库无法准备 Git 交接');
      if (!(await this.routedTracked()).some(file => file.path === path && file.channel === 'cloud'))
        throw new Error('文件已不符合迁往网盘的规则');
      const { options, prefix } = await this.parentReader();
      const head = await this.head();
      if (!head) throw new Error('缺少 Git 迁移基准，请重新同步');
      const gitBlob = await this.historicalBlobOid(head, path);
      if (!gitBlob) throw new Error('迁移文件已不在 Git 中');
      const tree = await this.handoffTree(options, head, `${prefix}/${path}`.split('/'));
      if (await this.head() !== head || (await this.parentReader()).options.gitdir !== options.gitdir)
        throw new Error('Git 分支已变化，请重试');
      const commit = await git.commit({ ...options, tree, parent: [head], noUpdateBranch: true,
        author: this.author, message: '将 Git 文件迁往网盘' });
      return { head, commit, gitBlob };
    }, { repository: false });
  }
  private async verifyParentRemovalRemote(record: { path: string; head: string; commit: string; gitBlob: string }) {
    if (!this.settings.parentBinding || !this.parentCheckRemote) return false;
    return this.verifyParentRemovalAt(record, await this.parentCheckRemote());
  }
  async verifyParentRemovalAt(record: { path: string; head: string; commit: string; gitBlob: string }, remote: string) {
    if (!this.settings.parentBinding || !record.path || safePath(record.path) !== record.path
        || this.protected(record.path) || ![record.head, record.commit, record.gitBlob, remote].every(oid => /^[a-f0-9]{40}$/.test(oid))) return false;
    const { options } = await this.parentReader();
    if (remote !== record.commit && !await git.isDescendent({ ...options, oid: remote, ancestor: record.commit })) return false;
    const { commit } = await git.readCommit({ ...options, oid: record.commit });
    const cache = {};
    return commit.parent.length === 1 && commit.parent[0] === record.head
      && await this.historicalBlobOid(record.head, record.path, cache) === record.gitBlob
      && !await this.historicalBlobOid(record.commit, record.path, cache)
      && (remote === record.commit || !await this.historicalBlobOid(remote, record.path, cache));
  }
  async adoptPreparedParentRemoval(record: { path: string; head: string; commit: string; gitBlob: string },
    verifyCloud: () => Promise<void>) {
    await this.exclusive(async () => {
      if (!this.parentAdoptHandoff || await this.transaction()) throw new Error('当前仓库无法接收 Git 交接');
      if (!await this.verifyParentRemovalRemote(record))
        throw Object.assign(new Error('尚未确认 Git 已解除跟踪'), { code: 'CLOUD_GIT_HANDOFF_NOT_PUSHED' });
      await verifyCloud();
      await this.parentAdoptHandoff(record, async () => {}, 'remove');
    }, { repository: false });
  }
  async verifyPushedParentCloudRemoval(record: { path: string; head: string; commit: string; gitBlob: string }) {
    if (!await this.verifyParentRemovalRemote(record) || !await this.containsCloudGitCommit(record.commit)) return false;
    const head = await this.head();
    return Boolean(head && !await this.historicalBlobOid(head, record.path));
  }
  async containsCloudGitCommit(commit: string): Promise<boolean> {
    if (!/^[a-f0-9]{40}$/.test(commit)) return false;
    const head = await this.head();
    if (!head || head === commit) return head === commit;
    const options = this.settings.parentBinding ? (await this.parentReader()).options : this.options;
    return git.isDescendent({ ...options, oid: head, ancestor: commit });
  }
  async adoptPreparedParentHandoff(prepared: { head?: string; commit: string; path: string; oid: string }) {
    await this.exclusive(async () => {
      if (!this.settings.parentBinding || !this.parentAdoptHandoff || !this.parentCheckRemote || await this.transaction())
        throw new Error('当前仓库无法接收 Git 交接');
      const { path, oid, commit } = prepared;
      if (!path || safePath(path) !== path || this.protected(path) || !/^[a-f0-9]{64}$/.test(oid) || !/^[a-f0-9]{40}$/.test(commit))
        throw new Error('Git 交接路径或提交无效');
      const remote = await this.parentCheckRemote();
      const options = (await this.parentReader()).options;
      if (remote !== commit && !await git.isDescendent({ ...options, oid: remote, ancestor: commit }))
        throw Object.assign(new Error('Git 交接内容尚未确认'), { code: 'CLOUD_GIT_HANDOFF_NOT_PUSHED' });
      const { commit: entry } = await git.readCommit({ ...options, oid: commit });
      const base = prepared.head ?? entry.parent[0];
      if (entry.parent.length !== 1 || entry.parent[0] !== base) throw new Error('Git 交接提交与迁移基准不一致');
      const localHead = await this.head();
      const cache = {};
      const object = await this.historicalBlobOid(commit, path, cache);
      if (!object || remote !== commit && await this.historicalBlobOid(remote, path, cache) !== object)
        throw new Error('远端迁移文件已变化，请先核对 Git 与网盘内容');
      const content = await this.blob(commit, path);
      if (!content || parsePointer(content) || await hash(content) !== oid)
        throw new Error('Git 交接内容尚未确认');
      if (prepared.head === undefined && localHead !== commit && await this.containsCloudGitCommit(commit)) return;
      const verifyLocal = async () => {
        const local = await new FileStore(this.storage).snapshot(path, false, { metadataOnly: true });
        if (local?.oid !== oid) throw new Error('本机文件已变化，请先同步或处理冲突');
      };
      if (prepared.head === undefined && localHead && localHead !== base && localHead !== commit
          && this.parentAdvanceHandoffBase && await git.isDescendent({ ...options, oid: base, ancestor: localHead })) {
        await verifyLocal();
        await this.parentAdvanceHandoffBase(localHead, base);
      }
      await this.parentAdoptHandoff({ ...prepared, head: base }, verifyLocal);
    }, { repository: false });
  }
  async pushPreparedCloudGitCommit(prepared: { head: string; commit: string; path?: string; direction?: 'remove' }, verifySource?: () => Promise<void>): Promise<void> {
    await this.exclusive(async () => {
      if (!this.settings.repository || await this.transaction())
        throw new Error('当前仓库无法发布 Git 交接');
      if (this.settings.parentBinding) {
        if (!this.parentPushHandoff) throw new Error('此设备无法访问已绑定的上级仓库');
        const { path } = prepared;
        if (!path || safePath(path) !== path || this.protected(path)) throw new Error('Git 交接路径无效');
        return this.parentPushHandoff({ ...prepared, path }, verifySource);
      }
      if (prepared.direction) throw new Error('当前仓库无法发布 Git 交接');
      const { head, commit } = prepared;
      if (!/^[a-f0-9]{40}$/.test(commit) || await this.head() !== head)
        throw new Error('本机 Git 分支已变化，请重新准备迁移');
      const { commit: candidate } = await git.readCommit({ ...this.options, oid: commit });
      if (candidate.parent.length !== 1 || candidate.parent[0] !== head)
        throw new Error('Git 交接提交与迁移基准不一致');
      await this.prepareAuth();
      const connection = remoteConnection(this.settings);
      const remoteRef = `refs/heads/${this.remoteBranch}`;
      const remoteHead = async () => (await remoteRefs(this.send, this.settings, this.token())).find(ref => ref.ref === remoteRef)?.oid;
      const changed = () => Object.assign(new Error('远程 Git 分支已变化，请先同步再迁移'), { code: 'CLOUD_GIT_BASE_CHANGED' });
      const verify = async (advertised?: string) => {
        if (advertised !== head && advertised !== commit) throw changed();
        if (advertised === head) await verifySource?.();
        if (await this.head() !== head) throw new Error('本机 Git 分支已变化，请重新准备迁移');
      };
      await this.transfers.run(`${connection.provider.name} / ${this.settings.repository}`, `Git · ${this.settings.branch}`, 0, async (progress, observeInFlight) => {
        if (this.nativeTransfer && this.settings.gitBackend !== 'builtin') {
          const advertised = await remoteHead();
          await verify(advertised);
          if (advertised === commit) return;
          try {
            if (await this.nativeTransfer('push', connection.url, `${commit}:${remoteRef}`,
              observeInFlight, { ref: remoteRef, oid: head })) return;
          } catch (error) {
            const current = await remoteHead().catch(() => null);
            if (current === commit) return;
            if (current !== null && current !== head) throw changed();
            throw error;
          }
        }
        await git.push({ ...this.options, http: gitHttp(this.send, connection.url), remote: this.remote,
          url: connection.url, ref: commit, remoteRef,
          onAuth: () => ({ username: connection.username, password: this.token() }),
          onPrePush: async ({ remoteRef: advertised }) => {
            await verify(advertised.oid);
            return true;
          },
          onProgress: async event => { await this.transfers.wait(); await progress(0, event); },
        });
      }, { kind: 'git', connectionId: this.gitTransferConnectionId });
    });
  }
  async migrateTracked(paths: string[]) {
    if (this.settings.parentBinding) throw new Error('上级仓库暂不支持自动迁移已跟踪文件，请检查存储规则');
    await this.exclusive(async () => {
      if (await this.transaction()) throw new Error('请先完成当前同步或处理冲突');
      await this.initialize();
      const current = new Map((await this.routedTracked()).map(item => [item.path, item.channel]));
      if (!paths.length || paths.some(path => !current.has(path)) || new Set(paths).size !== paths.length) throw new Error('存储规则或文件已发生变化，请重试');
      const head = await this.head();
      if (!head) throw new Error('缺少 Git 迁移基准，请重新同步');
      const tree = await readFileTree(this.options, head);
      const origins = await this.pendingCloudOrigins();
      if (this.settings.routingIgnoreScope === 'local' || this.settings.routingIgnoreScope === 'none') {
        const shared = routingIgnored(await this.storage.adapter.exists('.gitignore') ? await this.storage.text('.gitignore') : '');
        if (paths.some(path => shared.get(exclusionRule(path)) !== current.get(path)))
          throw new Error('迁移已跟踪文件需要共享迁移记录。请在同步设置中选择仓库共享并重建规则，本地文件仍保留。');
      }
      for (const path of paths) if (current.get(path) === 'cloud' && !origins[path]) {
        const entry = tree.get(path);
        if (!entry) throw new Error(`“${path}”的 Git 版本已变化，请重试`);
        origins[path] = entry.oid;
      }
      if (Object.keys(origins).length) await this.storage.atomicJson('.easy-github/git-cloud-origins.json', origins);
      const selected = new Set(paths);
      const override = (path: string) => selected.has(path);
      await this.snapshot(override, true); await this.commitSnapshot('迁移前保存当前修改');
      const preservedPaths = paths.filter(path => current.get(path) === 'ignore').map(path => exclusionRule(path));
      if (preservedPaths.length) {
        const before = await this.storage.read('.gitignore');
        const original = new TextDecoder().decode(before);
        const updated = updateLocallyPreserved(original, preservedPaths);
        if (updated !== original && !await this.storage.guardedUpdate('.gitignore', before, new TextEncoder().encode(updated)))
          throw new Error('Git 忽略文件发生变化，请重试');
      }
      await this.snapshot(override, true);
      for (const path of selected) await this.storage.remove(`${TREE}/${path}`);
      await this.commitSnapshot('更新文件存储位置');
      this.report('已更新文件存储位置');
    });
  }
  private async historicalBlobOid(ref: string, path: string, cache = {}) {
    const parent = this.settings.parentBinding ? await this.parentReader() : undefined;
    const parts = [parent?.prefix, safePath(path)].filter(Boolean).join('/').split('/');
    let directory = ref;
    for (let i = 0; i < parts.length; i++) {
      const { tree } = await git.readTree({ ...(parent?.options ?? this.options), oid: directory, cache });
      const entry = tree.find(item => item.path === parts[i]);
      if (i === parts.length - 1) return entry?.type === 'blob' ? entry.oid : undefined;
      if (entry?.type !== 'tree') return undefined;
      directory = entry.oid;
    }
  }
  async changeFingerprint(path: string, cache = {}, reuseSnapshot = false, legacy = false) {
    const head = await this.head();
    let baseline: string | undefined;
    if (head && legacy) {
      const bytes = await this.blob(head, path, cache);
      if (bytes) baseline = await hash(bytes);
    } else if (head) baseline = await this.historicalBlobOid(head, path, cache);
    const stat = await this.storage.adapter.stat(path);
    let current: string | undefined;
    if (stat?.type === 'file' && stat.size > FILE_CHUNK && (this.storage.adapter.openRead || this.storage.adapter.getResourcePath)) {
      const saved = reuseSnapshot ? this.reviewSnapshots.get(path) : undefined;
      current = saved && saved.size === stat.size && saved.mtime === stat.mtime && saved.ctime === stat.ctime ? saved.oid : undefined;
      if (!current) current = (await new FileStore(this.storage).snapshot(path))?.oid;
    } else if (stat) current = await hash(await this.storage.read(path));
    return `${legacy ? '' : 'git:'}${baseline ?? 'absent'}/${current ?? 'absent'}`;
  }
  async reviewStatus(changes: Change[], current = () => true) {
    const saved: Record<string, string> = Object.assign(Object.create(null), await this.storage.json<Record<string, string>>('.easy-github/reviewed.json') ?? {});
    const result = new Map<string, { fingerprint: string; reviewed: boolean }>();
    const cache = {};
    for (const change of changes) {
      if (!current()) break;
      if (result.size > 0 && result.size % 16 === 0) await new Promise(resolve => setTimeout(resolve, 8));
      const marker = saved[change.path];
      const fingerprint = await this.changeFingerprint(change.path, cache, true, typeof marker === 'string' && !marker.startsWith('git:'));
      result.set(change.path, { fingerprint, reviewed: saved[change.path] === fingerprint });
    }
    return result;
  }
  async markReviewed(path: string, fingerprint: string, reviewed: boolean) {
    await this.exclusive(async () => {
      if (await this.changeFingerprint(path, {}, false, !fingerprint.startsWith('git:')) !== fingerprint) throw new Error('文件发生了新修改，请重新查看后标记');
      const saved: Record<string, string> = Object.assign(Object.create(null), await this.storage.json<Record<string, string>>('.easy-github/reviewed.json') ?? {});
      if (reviewed) saved[path] = fingerprint;
      else delete saved[path];
      await this.storage.atomicJson('.easy-github/reviewed.json', saved);
    });
  }
  private async save(transaction: Transaction) { await this.storage.atomicJson(JOURNAL, transaction); }
  private async matcher() {
    const matcher = ignore().add(this.settings.exclude.split(/\r?\n/).filter(Boolean));
    return matcher;
  }
  private async sharedIgnoreIdentity() {
    if (this.settings.parentBinding) {
      const parent = await this.parentReader();
      const fs = parent.options.fs as typeof import('node:fs');
      const ancestors = [parent.options.dir];
      for (const component of parent.prefix.split('/').filter(Boolean)) ancestors.push(ancestors.at(-1) + '/' + component);
      const identities = await Promise.all(ancestors.map(directory => nativeFileIdentity(fs, directory + '/.gitignore')));
      return identities.includes(undefined) ? undefined : identities;
    }
    const identity = await this.storage.rootIgnoreIdentity?.();
    if (identity !== undefined) return ['native', identity];
    const stat = await this.storage.adapter.stat('.gitignore');
    if (!stat) return ['missing'];
    if (!this.storage.rootIgnoreIdentity && stat.type === 'file') return ['adapter', stat.size, stat.mtime, stat.ctime];
  }
  async localFiles(includeCloud = false, trackedFiles?: Iterable<string>): Promise<string[]> {
    let globalIgnore: Promise<string> | undefined;
    const getGlobalIgnore = () => globalIgnore ??= this.globalGitIgnore();
    let excludeText: Promise<string> | undefined;
    const getLocalExclude = () => excludeText ??= (async () => {
      const parent = this.settings.parentBinding ? await this.parentReader() : undefined;
      if (!parent) return this.readGitIgnoreFile(this.options.fs, this.gitdir + '/info/exclude');
      const { fs, gitdir, dir } = parent.options;
      return this.readGitIgnoreFile(fs as typeof import('node:fs'), `${gitdir ?? dir + '/.git'}/info/exclude`);
    })();
    const gitIgnores = this.gitIgnoreScan(getGlobalIgnore, getLocalExclude);
    if (this.cloudOwnershipError) throw new Error(this.cloudOwnershipError);
    const rules = compileRules(this.settings.storageRules ?? []);
    const matcher = await this.matcher();
    const expressions = exclusionRegexes(this.settings.excludeRegex || '');
    const tracked = new Set(trackedFiles ?? await this.committedFiles());
    const generation = this.listGeneration;
    let key: string | undefined;
    if (this.routingEventsEnabled && !trackedFiles) {
      const identity = await this.sharedIgnoreIdentity();
      if (identity !== undefined) key = JSON.stringify([await this.routingStateKey(getGlobalIgnore),
        this.settings.exclude, this.settings.excludeRegex, await getLocalExclude(), identity]);
    }
    const previous = this.fileLists.get(includeCloud);
    const cached = previous && previous.key === key ? previous : undefined;
    const selected = new Set(cached?.paths);
    const ignoreHiddenFolders = ignoresHiddenFolders(rules);
    const hiddenFolder = (path: string) => ignoreHiddenFolders && path.split('/').some(part => part.startsWith('.'));
    const consider = async (path: string) => {
      if (this.protected(path)) return;
      if (!includeCloud && this.cloudOwned.has(path)) return;
      if (tracked.has(path)) { selected.add(path); return; }
      if (hiddenFolder(path.slice(0, path.lastIndexOf('/') + 1))) return;
      if (this.cloudOwned.has(path)) { selected.add(path); return; }
      if (path === '.gitignore') {
        const content = await this.storage.text(path);
        if (hasRoutingSuffixes(content) || content.split(/\r?\n/).includes(ROUTING_IGNORE_START)) { selected.add(path); return; }
      }
      const own = matcher.test(path);
      if (own.ignored || !own.unignored && expressions.some(expression => expression.matches(path))) return;
      const stat = rules.length ? await this.storage.adapter.stat(path) : null;
      const metadata = ['.gitignore', '.gitattributes'].includes(path.split('/').pop()!);
      const route = metadata ? 'git' : routeFile(path, stat?.size ?? 0, rules)?.channel ?? (rules.length ? 'ignore' : 'git');
      if (route === 'ignore' || route === 'manual' || !includeCloud && route === 'cloud') return;
      if (!(includeCloud && route === 'cloud') && await gitIgnores(path)) return;
      selected.add(path);
    };
    const visit = async (directory: string) => {
      const listing = await this.storage.adapter.list(directory);
      for (const path of listing.files) await consider(path);
      for (const folder of listing.folders) {
        if (this.protected(folder)) continue;
        if (hiddenFolder(folder)) continue;
        if (matcher.ignores(folder + '/')) continue;
        if (includeCloud || !await gitIgnores(folder + '/')) await visit(folder);
      }
    };
    if (cached) {
      for (const path of [...cached.dirty]) {
        selected.delete(path);
        const stat = await this.storage.adapter.stat(path);
        if (stat?.type !== 'file') {
          for (const old of selected) if (old.startsWith(path + '/')) selected.delete(old);
        }
        if (this.protected(path) || !stat) continue;
        if (!tracked.has(path) && !(includeCloud && this.cloudOwned.has(path)) && matcher.ignores(path)) continue;
        if (stat.type === 'file') await consider(path);
        else if (!hiddenFolder(path)) await visit(path);
        else for (const file of tracked) {
          if (file.startsWith(path + '/') && (await this.storage.adapter.stat(file))?.type === 'file') await consider(file);
        }
      }
    } else {
      await visit('');
      // Tracked files remain eligible even inside a directory ignored later.
      for (const path of tracked) {
        if (!this.protected(path) && !selected.has(path) && (await this.storage.adapter.stat(path))?.type === 'file') selected.add(path);
      }
    }
    if (key !== undefined && generation === this.listGeneration) this.fileLists.set(includeCloud, { key, paths: selected, dirty: new Set() });
    return [...selected].sort();
  }
  async cloudCandidates() {
    const rules = compileRules(this.settings.storageRules ?? []); const tracked = new Set(await this.committedFiles());
    const selected: string[] = [];
    for (const path of await this.localFiles(true)) {
      if (['.gitignore', '.gitattributes'].includes(path.split('/').pop()!)) continue;
      const stat = await this.storage.adapter.stat(path);
      const channel = routeWithMargin(path, stat?.size ?? 0, rules, this.cloudOwned.has(path) ? 'cloud' : tracked.has(path) ? 'git' : undefined, this.routeMargin())?.channel;
      if (channel === 'manual' || channel === 'ignore') continue;
      if (channel === 'cloud' || this.cloudOwned.has(path)) {
        if (this.settings.parentBinding && tracked.has(path)) continue;
        if (tracked.has(path)) throw Object.assign(new Error(`“${path}”已由 Git 跟踪，请先通过迁移处理后切换到网盘`), { code: 'GIT_CLOUD_OWNERSHIP' });
        selected.push(path);
      }
    }
    return selected;
  }
  async routingPreview(options: { manualOnly?: boolean; paths?: readonly string[]; signal?: AbortSignal } = {}) {
    const gitIgnores = this.gitIgnoreScan();
    const signal = options.signal;
    signal?.throwIfAborted();
    const rules = compileRules(this.settings.storageRules ?? []);
    const manual = rules.filter(({ rule }) => rule.channel === 'manual');
    if (options.manualOnly && !manual.length) return [];
    const matcher = await this.matcher(); const expressions = exclusionRegexes(this.settings.excludeRegex || '');
    const tracked = new Set(await this.committedFiles('HEAD', {}, signal));
    const rows = [];
    const pruneHidden = !!options.manualOnly && ignoresHiddenFolders(rules);
    const paths = options.paths ? new Set(options.paths) : await this.storage.files('', (value, folder) =>
      this.protected(value) || (pruneHidden && folder && value.split('/').at(-1)!.startsWith('.')), signal);
    for (const path of paths) {
      signal?.throwIfAborted();
      if (options.paths && (!path || safePath(path) !== path || this.protected(path))) continue;
      if (options.manualOnly && (tracked.has(path)
        || !manual.some(({ expressions }) => !expressions.length || expressions.some(expression => expression.test(path))))) continue;
      const stat = await this.storage.adapter.stat(path);
      if (options.manualOnly && stat?.type !== 'file') continue;
      const rule = routeWithMargin(path, stat?.size ?? 0, rules, this.cloudOwned.has(path) ? 'cloud' : tracked.has(path) ? 'git' : undefined, this.routeMargin());
      const metadata = ['.gitignore', '.gitattributes'].includes(path.split('/').pop()!);
      const channel = metadata ? 'git' : rule?.channel ?? (rules.length ? 'ignore' : 'git');
      if (options.manualOnly && channel !== 'manual') continue;
      const own = matcher.test(path);
      const managed = path === '.gitignore' && (await this.storage.text(path)).split(/\r?\n/).includes(ROUTING_IGNORE_START);
      const ignored = !managed && !tracked.has(path) && !this.cloudOwned.has(path) && (own.ignored || !own.unignored && expressions.some(item => item.matches(path)) || channel !== 'cloud' && channel !== 'manual' && await gitIgnores(path));
      if (options.manualOnly && (ignored || own.ignored || !own.unignored && expressions.some(item => item.matches(path)))) continue;
      rows.push({ path, size: stat?.size ?? 0, mtime: stat?.mtime ?? 0, channel: ignored ? 'ignore' : channel, rule: ignored ? '兼容忽略设置' : rule?.name ?? (rules.length ? '未匹配规则' : '默认'), ruleId: ignored ? undefined : rule?.id, tracked: tracked.has(path) });
    }
    signal?.throwIfAborted();
    return rows;
  }
  async committedFiles(ref = 'HEAD', cache = {}, signal?: AbortSignal): Promise<string[]> {
    signal?.throwIfAborted();
    if (this.settings.parentBinding) return (await this.parentReader()).history.trackedPaths(ref, signal);
    const head = await this.head();
    signal?.throwIfAborted();
    if (!head) return [];
    if (ref === 'HEAD' && this.trackedFileCache?.head === head && this.trackedFileCache.gitdir === this.gitdir)
      return Array.isArray(this.trackedFileCache.files) ? [...this.trackedFileCache.files] : [...this.trackedFileCache.files.keys()];
    const remember = (paths: string[]) => {
      signal?.throwIfAborted();
      if (ref === 'HEAD' && paths.length <= 100000) this.trackedFileCache = { head, gitdir: this.gitdir, files: [...paths] };
      return paths;
    };
    if (this.nativeHistory && (ref === 'HEAD' || nativeOid.test(ref))) {
      try { return remember(await this.nativeHistory.trackedPaths(ref === 'HEAD' ? head : ref, signal)); }
      catch (error) { if ((error as { code?: string }).code !== 'ENOENT') throw error; }
    }
    const oid = await git.resolveRef({ ...this.options, ref });
    const packed = new PackedStore(this.storage, this.gitdir);
    const tree = await packedTree(oid, id => packed.object(id), undefined, signal);
    if (tree) return remember([...tree.keys()]);
    return remember(await git.listFiles({ ...this.options, ref, cache }));
  }
  historyComparisonSizes(path: string, before: string | null, after: string | null, beforeOid?: string | null, afterOid?: string | null) {
    const packed = new PackedStore(this.storage, this.gitdir);
    return Promise.all([this.historyFileSize(before, path, beforeOid, packed), this.historyFileSize(after, path, afterOid, packed)]);
  }
  async historyFileSize(ref: string | null, path: string, oid?: string | null, sharedStore?: PackedStore): Promise<number | null | undefined> {
    if (!ref || oid === null) return null;
    const native = this.settings.parentBinding ? (await this.parentReader()).history : this.nativeHistory;
    let size: number | null | undefined;
    if (native) {
      try { size = await native.blobSize(ref, path, true); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
    if (size === undefined && !this.settings.parentBinding) {
      const packed = sharedStore ?? new PackedStore(this.storage, this.gitdir);
      if (!oid) {
        const filepath = safePath(path);
        const commit = /^[a-f0-9]{40}$/.test(ref) ? ref : await git.resolveRef({ ...this.options, ref });
        const tree = await packedTree(commit, id => packed.object(id), filepath);
        if (!tree) return undefined;
        const entry = tree.get(filepath);
        if (!entry || entry.mode === 0o160000) return null;
        oid = entry.oid;
      }
      size = await packed.blobSize(oid);
      if (typeof size === 'number' && size >= MIN_POINTER_BYTES && size <= MAX_POINTER_BYTES) {
        const bytes = await packed.blob(oid);
        return bytes ? parsePointer(bytes)?.size ?? size : undefined;
      }
      return size;
    }
    return size;
  }
  async blob(ref: string, path: string, cache = {}, options = this.options): Promise<Uint8Array | null> {
    const parent = this.settings.parentBinding ? await this.parentReader() : null;
    if (parent) {
      try { return await parent.history.blob(ref, path); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || ref.length !== 40) throw error; }
    }
    const filepath = parent ? [parent.prefix, safePath(path)].filter(Boolean).join('/') : path;
    try { return (await git.readBlob({ ...(parent?.options ?? options), oid: ref, filepath, cache })).blob; }
    catch (error) {
      if (['NotFoundError', 'TreeOrBlobNotFoundError'].includes((error as { code: string }).code)
        && !await this.historicalBlobOid(ref, path, cache)) return null;
      throw error;
    }
  }
  private pendingChanges?: Promise<Change[]>;
  changes(): Promise<Change[]> {
    if (!this.pendingChanges) this.pendingChanges = this.readChanges().finally(() => { this.pendingChanges = undefined; });
    return this.pendingChanges;
  }
  private async readChanges(limit = Infinity): Promise<Change[]> {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (this.busy) return [];
      const revision = this.revision;
      const result = await this.scanChanges(limit);
      if (this.busy) return [];
      if (revision === this.revision) return result;
    }
    throw new Error('文件正在持续变化，请稍后刷新状态');
  }
  private async scanChanges(limit: number): Promise<Change[]> {
    const revision = this.revision;
    this.reviewSnapshots.clear();
    const rules = compileRules(this.settings.storageRules ?? []);
    const eligible = (path: string) => !this.protected(path) && !this.cloudOwned.has(path);
    const allowed = async (path: string, metadata: () => ReturnType<Storage['adapter']['stat']>) => {
      if (!rules.length || ['.gitignore', '.gitattributes'].includes(path.split('/').pop()!)) return true;
      const stat = await metadata();
      if (stat?.type !== 'file') return true;
      const channel = routeWithMargin(path, stat.size, rules, 'git', this.routeMargin())?.channel;
      return channel === 'git' || channel === 'lfs';
    };
    if (this.settings.repositoryMode === 'existing') return this.existing.changes(await this.localFiles(),
      (path, metadata) => eligible(path) && allowed(path, metadata), limit, this.routingEventsEnabled && !this.settings.parentBinding);
    const cache = {};
    const head = await this.head();
    const statusKey = JSON.stringify([this.gitdir, head, this.settings.parentBinding, this.settings.storageRules, this.routeMargin(), await this.gitIgnoreCase()]);
    const reuse = this.routingEventsEnabled && !this.settings.parentBinding;
    if (!reuse || this.statusCacheKey !== statusKey) this.statusCache.clear();
    this.statusCacheKey = statusKey;
    const nextCache: typeof this.statusCache = new Map();
    const packed = new PackedStore(this.storage, this.gitdir);
    const cachedFiles = reuse && this.trackedFileCache?.gitdir === this.gitdir && this.trackedFileCache.head === head
      ? this.trackedFileCache.files : undefined;
    const tracked = cachedFiles instanceof Map ? cachedFiles : this.settings.parentBinding ? await (await this.parentReader()).history.tree('HEAD')
      : (head ? await packedTree(head, oid => packed.object(oid)) : undefined) ?? await readFileTree(this.options, head, cache);
    if (reuse && head && tracked.size <= 100000) this.trackedFileCache = { head, gitdir: this.gitdir, files: tracked };
    const files = new Set(await this.localFiles(false, tracked.keys()));
    const changes: Change[] = [];
    let processed = 0;
    for (const path of new Set([...files, ...tracked.keys()])) {
      if (changes.length >= limit) return changes;
      if (++processed % 64 === 0) await new Promise(resolve => setTimeout(resolve, 8));
      if (!eligible(path)) continue;
      const present = files.has(path);
      const entry = tracked.get(path);
      const stat = present && entry ? await this.storage.adapter.stat(path) : undefined;
      if (!await allowed(path, async () => stat === undefined ? this.storage.adapter.stat(path) : stat)) continue;
      if (!present) { changes.push({ path, kind: '删除' }); continue; }
      if (!entry) { changes.push({ path, kind: '新增' }); continue; }
      const canCache = reuse && !path.split('/').some(part => part.startsWith('.'))
        && !path.startsWith(this.configurationDirectory + '/');
      const cached = this.statusCache.get(path);
      if (cached && stat?.type === 'file' && cached.oid === entry.oid && cached.size === stat.size &&
          cached.mtime === stat.mtime && cached.ctime === stat.ctime) {
        nextCache.set(path, cached);
        if (cached.contentOid) this.reviewSnapshots.set(path, {
          oid: cached.contentOid, size: cached.size, mtime: cached.mtime, ctime: cached.ctime,
        });
        if (cached.modified) changes.push({ path, kind: '修改' });
        continue;
      }
      if (stat?.type === 'file' && stat.size > FILE_CHUNK && (this.storage.adapter.openRead || this.storage.adapter.getResourcePath)) {
        const current = await new FileStore(this.storage).snapshot(path, true, { metadataOnly: true });
        if (!current) { changes.push({ path, kind: '删除' }); continue; }
        this.reviewSnapshots.set(path, { oid: current.oid, size: current.size, mtime: current.identity.mtime, ctime: current.identity.ctime });
        const pointer = pointerBytes({ oid: current.oid, size: current.size });
        const modified = current.gitOid !== entry.oid && (await git.hashBlob({ object: pointer })).oid !== entry.oid;
        if (canCache) nextCache.set(path, {
          oid: entry.oid, size: current.size, mtime: current.identity.mtime, ctime: current.identity.ctime, modified, contentOid: current.oid,
        });
        if (modified) changes.push({ path, kind: '修改' });
        continue;
      }
      const bytes = await this.storage.read(path);
      const remember = (modified: boolean) => {
        if (canCache && stat?.type === 'file' && stat.size === bytes.length) nextCache.set(path, {
          oid: entry.oid, size: stat.size, mtime: stat.mtime, ctime: stat.ctime, modified,
        });
      };
      if (!parsePointer(bytes) && (await git.hashBlob({ object: bytes })).oid === entry.oid) { remember(false); continue; }
      const previous = head ? (await packed.blob(entry.oid) ?? await this.blob(head, path, cache)) : null;
      if (!previous) { changes.push({ path, kind: '新增' }); continue; }
      const pointer = parsePointer(previous);
      // Matching ordinary blobs already returned above. Only an LFS pointer
      // can represent the working file through a different Git object ID.
      const modified = !pointer || bytes.length !== pointer.size || await hash(bytes) !== pointer.oid;
      if (modified) changes.push({ path, kind: '修改' });
      remember(modified);
    }
    if (revision === this.revision) this.statusCache = nextCache;
    return changes;
  }
  private async routingStateKey(globalIgnore: () => Promise<string> = () => this.globalGitIgnore()) {
    const parent = this.settings.parentBinding;
    const refPath = this.gitdir + '/HEAD';
    const ref = parent ? await git.currentBranch((await this.parentReader()).options) : await this.storage.adapter.exists(refPath) ? await this.storage.text(refPath) : '';
    return JSON.stringify([this.gitdir, parent, ref, await this.head(), this.settings.storageRules, this.routeMargin(), [...this.cloudOwned].sort(), await this.gitIgnoreCase(), await globalIgnore()]);
  }
  parentIgnoreEditor?: () => Promise<{ expected: Uint8Array | null; save: (text: string) => Promise<void> }>;
  private async updateRoutingIgnoreFile(changedPaths?: string[], rebuild = false) {
    const scope = this.settings.routingIgnoreScope ?? 'shared';
    if (scope === 'none') return;
    if (scope === 'both' || scope === 'local') {
      const result = await this.writeRoutingTarget(changedPaths, rebuild, true);
      if (scope === 'local') return result;
      try {
        const shared = await this.writeRoutingTarget(changedPaths, rebuild, false);
        return result?.overrideExample ? { ...(shared ?? result), overrideExample: result.overrideExample } : shared;
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(`本机忽略规则已处理，共享 .gitignore 更新失败 · ${reason}`, { cause: error });
      }
    }
    return this.writeRoutingTarget(changedPaths, rebuild, false);
  }
  private async writeRoutingTarget(changedPaths: string[] | undefined, rebuild: boolean, local: boolean) {
    const rules = compileRules(this.settings.storageRules ?? []);
    const prefix = this.settings.parentBinding?.prefix ?? '';
    const external = local && this.settings.parentBinding ? await this.parentIgnoreEditor?.() : undefined;
    if (local && this.settings.parentBinding && !external) throw new Error('此设备无法访问已绑定的上级仓库');
    const file = local ? this.gitdir + '/info/exclude' : '.gitignore';
    const cachedIdentity = !local && !rebuild && this.routingEventsEnabled ? this.routingCache.get(false) : undefined;
    let key: string | undefined;
    if (cachedIdentity?.identity && !changedPaths?.length && !this.routingDirty.size) {
      key = 'shared' + await this.routingStateKey();
    }
    const identity = !local && this.routingEventsEnabled ? await this.storage.rootIgnoreIdentity?.() : undefined;
    if (identity && key !== undefined && cachedIdentity?.identity === identity && cachedIdentity.key === key &&
      this.routingCache.get(false) === cachedIdentity && !this.routingDirty.size) return;
    const before = external ? external.expected : await this.storage.adapter.exists(file) ? await this.storage.read(file) : null;
    const raw = new TextDecoder().decode(before ?? new Uint8Array());
    const block = local ? localRoutingBlock(raw, prefix) : undefined;
    const original = block?.text ?? raw;
    const allowed = allowedGitSuffixes(rules);
    const base = rebuild && !local ? sharedIgnoreDefaults(original) : original;
    const hideFolders = ignoresHiddenFolders(rules);
    const text = updateGitAllowlist(base, allowed, exclusionRule(this.configurationDirectory, true), hideFolders);
    if (text !== base) changedPaths = undefined;
    const suffixes = allowed ? new Set<string>() : rebuild || hasRoutingSuffixes(text) ? nonGitSuffixes(rules) : undefined;
    if (text === original && !rebuild && !suffixes && !mayIgnoreGit(rules) && !this.cloudOwned.size && !text.split(/\r?\n/).includes(ROUTING_IGNORE_START)) {
      this.routingCache.clear();
      this.routingDirty.clear();
      return;
    }
    const dirty = new Map(this.routingDirty);
    let cached = this.routingCache.get(local);
    if (this.routingEventsEnabled) {
      key ??= (local ? 'local' : 'shared') + await this.routingStateKey();

      if (!rebuild && !(local && prefix) && text === original && cached?.key === key && cached.text === text) {
        changedPaths = [...new Set([...(changedPaths ?? []), ...dirty.keys()])];
        if (!changedPaths.length) {
          cached.identity = identity && identity === await this.storage.rootIgnoreIdentity?.() ? identity : undefined;
          return;
        }
      } else { changedPaths = undefined; cached = undefined; }
    }
    const decisions = new Map<string, boolean | 'cloud' | 'ignore'>();
    const tracked = cached?.tracked ?? new Set(await this.committedFiles());
    const previous = routingIgnored(text);
    let overrideExample: string | undefined;
    // Shared and nested .gitignore files have higher priority than info/exclude.
    const readShared = async (file: string) => {
      return await this.storage.adapter.exists(file) ? this.storage.text(file) : '';
    };
    const checkShared = local && (this.settings.routingIgnoreScope === 'local' || Boolean(prefix));
    const parent = checkShared && prefix ? await this.parentReader() : undefined;
    const parentRead = async (file: string) => {
      try { return String(await (parent!.options.fs as typeof import('node:fs')).promises.readFile(parent!.options.dir + '/' + file, 'utf8')); }
      catch (error) {
        if (['ENOENT', 'ENOTDIR', 'EISDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return '';
        throw error;
      }
    };
    const sharedReader = parent ? parentRead : readShared;
    const sharedPath = (path: string) => parent ? prefix + '/' + path : path;
    const sharedCheck = checkShared ? gitIgnoreScan(file => file === 'local/info/exclude'
      ? Promise.resolve('*\n!*/\n') : sharedReader(file), 'local', () => this.gitIgnoreCase()) : undefined;
    const sharedBlocks = checkShared ? gitIgnoreScan(file => file === 'local/info/exclude'
      ? Promise.resolve('') : sharedReader(file), 'local', () => this.gitIgnoreCase()) : undefined;
    let git = 0;
    let excluded = 0;
    let trackedExcluded = 0;
    const preserved = locallyPreserved(text);
    const restored = new Set<string>();
    const pending = changedPaths ? new Set(changedPaths) : undefined;
    const checkedRules = changedPaths && new Set(changedPaths.filter(path => !this.protected(path)).map(path => exclusionRule(path)));
    const sharedHiddenCheck = allowed && hideFolders ? gitIgnoreScan(path => {
      if (path === '.gitignore') return local ? sharedReader(path) : Promise.resolve(text);
      return path === 'local/info/exclude' ? Promise.resolve(local ? block ? block.replace(text) : text : '') : sharedReader(path);
    }, 'local', () => this.gitIgnoreCase()) : undefined;
    const hidden = new Set<string>();
    const paths = pending ?? new Set(await this.storage.files('', value => this.protected(value), undefined,
      sharedHiddenCheck && (async folder => {
        if (!folder.split('/').at(-1)!.startsWith('.') || !await sharedHiddenCheck(sharedPath(folder + '/'))) return false;
        hidden.add(folder);
        return true;
      })));
    if (!pending && hidden.size) for (const path of [...tracked, ...this.cloudOwned]) {
      let directory = path.slice(0, path.lastIndexOf('/'));
      while (directory && !hidden.has(directory)) directory = directory.slice(0, directory.lastIndexOf('/'));
      if (directory) paths.add(path);
    }
    for (const path of paths) {
      if (this.protected(path)) continue;
      const stat = await this.storage.adapter.stat(path);
      if (stat?.type === 'folder' && pending) {
        for (const file of await this.storage.files(path, value => this.protected(value))) pending.add(file);
      }
      if (stat?.type !== 'file' || ['.gitignore', '.gitattributes'].includes(path.split('/').pop()!)) continue;
      const channel = routeWithMargin(path, stat.size, rules, this.cloudOwned.has(path) ? 'cloud' : tracked.has(path) ? 'git' : undefined, this.routeMargin())?.channel ?? (rules.length ? 'ignore' : 'git');
      const rule = exclusionRule(path);
      const destination = this.cloudOwned.has(path) || channel === 'cloud' ? 'cloud' : channel === 'ignore' || channel === 'manual' ? 'ignore' : false;
      const direct = tracked.has(path) || this.cloudOwned.has(path) || previous?.get(rule) === 'cloud';
      const suffix = /\.([a-z0-9]+)$/i.exec(path)?.[1].toLowerCase();
      const covered = allowed ? !(suffix && allowed.has(suffix) || allowed.has('=' + path.split('/').pop()!.toLowerCase())) : suffix && suffixes?.has(suffix);
      decisions.set(rule, destination && !direct && covered ? false : destination);
      if (destination) {
        excluded++;
        if (sharedCheck && !overrideExample && !await sharedCheck(sharedPath(path))) overrideExample = path;
        if (tracked.has(path)) trackedExcluded++;
      } else {
        git++;
        if (sharedBlocks && !overrideExample && !tracked.has(path) && await sharedBlocks(sharedPath(path))) overrideExample = path;
        if (preserved.has(rule)) restored.add(rule);
      }
    }
    if (previous.size && (!checkedRules || checkedRules.size)) {
      const retained = new Set([...tracked, ...this.cloudOwned].map(path => exclusionRule(path)));
      for (const rule of preserved) retained.add(rule);
      for (const [rule, destination] of previous) {
        if (destination !== 'ignore' || retained.has(rule) || decisions.has(rule)) continue;
        if (!checkedRules) { decisions.set(rule, false); continue; }
        let ancestor = rule;
        while (ancestor && !checkedRules.has(ancestor)) ancestor = ancestor.slice(0, ancestor.lastIndexOf('/'));
        if (ancestor) decisions.set(rule, false);
      }
    }
    if (!changedPaths) for (const path of this.cloudOwned) if (!this.protected(path)) decisions.set(exclusionRule(path), 'cloud');
    const routed = routingIgnore(text, decisions, suffixes);
    const updated = restored.size ? updateLocallyPreserved(routed, [], rule => restored.has(rule)) : routed;
    if (updated !== original) {
      const next = block ? block.replace(updated) : updated;
      if (external) await external.save(next);
      else {
        if (local) await this.storage.mkdir(this.gitdir + '/info');
        if (!await this.storage.guardedUpdate(file, before, new TextEncoder().encode(next))) throw new Error('Git 忽略文件发生变化，请重试');
      }
    }
    if (key !== undefined) {
      const unchangedIdentity = updated === original && identity && identity === await this.storage.rootIgnoreIdentity?.() ? identity : undefined;
      this.routingCache.set(local, { key, text: updated, tracked, identity: unchangedIdentity });
      if (!local || this.settings.routingIgnoreScope !== 'both') {
        for (const [path, revision] of dirty) if (this.routingDirty.get(path) === revision) this.routingDirty.delete(path);
      }
    }
    return { git, excluded, trackedExcluded, suffixes: allowed?.size ?? suffixes?.size ?? 0, ...(overrideExample ? { overrideExample } : {}) };
  }
  async refreshRoutingIgnores() {
    return this.exclusive(() => this.updateRoutingIgnoreFile(), { repository: false });
  }
  async rebuildRoutingIgnores() {
    return this.exclusive(() => this.updateRoutingIgnoreFile(undefined, true), { repository: false, refreshFiles: false });
  }
  async refreshRoutingPaths(paths: string[]) {
    await this.exclusive(() => this.updateRoutingIgnoreFile(paths), { repository: false, refreshFiles: false, preserveStatusCache: true });
  }
  private async attributes(path: string, files: Map<string, Uint8Array>): Promise<boolean> {
    let tracked = false;
    const segments = path.split('/');
    for (let depth = 0; depth < segments.length; depth++) {
      const prefix = segments.slice(0, depth).join('/');
      const attr = files.get(prefix ? `${prefix}/.gitattributes` : '.gitattributes');
      const value = attr ? lfsAttribute(segments.slice(depth).join('/'), new TextDecoder().decode(attr)) : undefined;
      if (value !== undefined) tracked = value;
    }
    return tracked;
  }
  private checkRegularGitSize(path: string, size: number) {
    if (size > REGULAR_GIT_LIMIT_MIB * 1048576) throw new Error(`“${path}”超过 GitHub 普通文件上限，请开启大附件传输后重试`);
  }
  private async snapshot(override?: (path: string) => boolean, migrating = false): Promise<Record<string, string>> {
    await this.updateRoutingIgnoreFile();
    const cache = {};
    const trackedForOverride = new Set(await this.committedFiles('HEAD', cache));
    const candidates = await this.localFiles(false, trackedForOverride);
    const paths: string[] = [];
    const keepFromHead = new Set<string>();
    const routes = compileRules(this.settings.storageRules ?? []);
    const decisions = new Map<string, ReturnType<typeof routeFile>>();
    for (const path of candidates) {
      const stat = routes.length ? await this.storage.adapter.stat(path) : null;
      const matched = routeWithMargin(path, stat?.size ?? 0, routes, this.cloudOwned.has(path) ? 'cloud' : trackedForOverride.has(path) ? 'git' : undefined, this.routeMargin());
      const preserveTracked = Boolean(override) && trackedForOverride.has(path) && (matched?.channel === 'cloud' || matched?.channel === 'ignore' || matched?.channel === 'manual');
      const metadata = ['.gitignore', '.gitattributes'].includes(path.split('/').pop()!);
      const decision = metadata || override?.(path) || preserveTracked ? undefined : matched;
      decisions.set(path, decision);
      if (!metadata && trackedForOverride.has(path) && (!matched && routes.length || matched && ['ignore', 'manual', 'cloud'].includes(matched.channel))) {
        const preserve = override ? !override(path) : matched?.channel !== 'cloud';
        if (preserve || migrating && stat && stat.size > REGULAR_GIT_LIMIT_MIB * 1048576) {
          keepFromHead.add(path);
          continue;
        }
      }
      if (decision?.channel === 'cloud') throw new Error(`“${path}”需要网盘连接；当前尚未接通独立网盘，请先调整规则`);
      if (!metadata && !override?.(path) && routes.length && (!matched || matched.channel === 'ignore' || matched.channel === 'manual')) continue;
      paths.push(path);
    }
    const files = new Map<string, Uint8Array>();
    const base: Record<string, string> = {};
    const head = await this.head();
    // Read one attachment at a time, keeping only attribute files in memory.
    for (const path of paths.filter(path => path.split('/').pop() === '.gitattributes')) {
      files.set(path, await this.storage.read(path));
    }
    let attributes = new TextDecoder().decode(files.get('.gitattributes') ?? new Uint8Array());
    const autoLfs = new Set<string>();
    if (this.settings.lfs || [...decisions.values()].some(rule => rule?.channel === 'lfs')) {
      for (const path of paths) {
        if (path.endsWith('.gitattributes') || path.endsWith('.gitignore')) continue;
        const stat = await this.storage.adapter.stat(path);
        const rule = decisions.get(path);
        const useLfs = rule ? rule.channel === 'lfs' : this.settings.lfs && Boolean(stat && stat.size >= this.settings.lfsThresholdMB * 1048576);
        if (useLfs && !await this.attributes(path, files)) {
          const escaped = '/' + path.replace(/[*?\[\]]/g, character => `\\${character}`);
          attributes += `\n${JSON.stringify(escaped)} filter=lfs diff=lfs merge=lfs -text\n`;
          autoLfs.add(path);
        }
      }
      if (autoLfs.size) {
        const generated = new TextEncoder().encode(attributes);
        const existing = await this.storage.adapter.exists('.gitattributes') ? await hash(await this.storage.read('.gitattributes')) : undefined;
        const original = files.get('.gitattributes');
        if (existing !== (original ? await hash(original) : undefined)) throw new Error('附件规则在同步期间发生修改，请重试');
        await this.storage.write('.gitattributes', generated);
        files.set('.gitattributes', generated);
        if (!paths.includes('.gitattributes')) paths.push('.gitattributes');
      }
    }
    const protectedPaths = [...trackedForOverride].filter(path => this.protected(path) || keepFromHead.has(path));
    const keep = new Set([...paths, ...protectedPaths].map(path => `${TREE}/${path}`));
    const retained = new Set<string>();
    for (const path of await this.storage.files(TREE)) {
      if (keep.has(path)) retained.add(path);
      else await this.storage.remove(path);
    }
    await this.storage.removeEmptyFolders(TREE);
    // Keep remote device settings in history without applying them to this device.
    for (const path of protectedPaths) {
      const bytes = await this.blob(head!, path, cache);
      if (bytes) await this.writeMirror(path, bytes, retained);
    }
    const packed = new PackedStore(this.storage, this.gitdir);
    for (const path of paths) {
      let lfs = autoLfs.has(path) || await this.attributes(path, files);
      if (!lfs && head && trackedForOverride.has(path)) {
        const oid = await this.historicalBlobOid(head, path, cache);
        if (oid) {
          const size = await packed.blobSize(oid);
          if (size === undefined || (size >= MIN_POINTER_BYTES && size <= MAX_POINTER_BYTES)) {
            const previous = await packed.blob(oid) ?? (await git.readBlob({ ...this.options, oid, cache })).blob;
            lfs = Boolean(parsePointer(previous));
          }
        }
      }
      const stat = await this.storage.adapter.stat(path);
      if (!lfs && stat?.type === 'file') this.checkRegularGitSize(path, stat.size);
      let bytes: Uint8Array;
      if (lfs && stat && stat.size > FILE_CHUNK && (this.storage.adapter.openRead || this.storage.adapter.getResourcePath)) {
        const store = new FileStore(this.storage, () => this.transfers.wait());
        const file = await store.snapshot(path);
        if (!file) throw new Error(`“${path}”在读取期间被移除`);
        base[path] = file.oid;
        const object = this.lfs.objectPath(file.oid);
        const existing = await this.storage.adapter.stat(object);
        if (existing && existing.type !== 'file') throw new Error('附件缓存路径不是文件，请检查后重试');
        if (!existing || existing.size !== file.size) {
          const temporary = `${object}.tmp-${crypto.randomUUID()}`;
          try {
            await store.copy(file, temporary);
            if (existing) await this.storage.remove(object);
            if (!await this.storage.adapter.exists(object)) await this.storage.adapter.rename(temporary, object);
          } finally { await this.storage.remove(temporary); }
        }
        bytes = pointerBytes({ oid: file.oid, size: file.size });
      } else {
        const original = await this.storage.read(path);
        if (!lfs) this.checkRegularGitSize(path, original.length);
        base[path] = await hash(original);
        bytes = lfs ? await this.lfs.clean(original) : original;
      }
      await this.writeMirror(path, bytes, retained);
    }
    return base;
  }
  private async writeMirror(path: string, bytes: Uint8Array, retained: Set<string>) {
    const target = `${TREE}/${path}`;
    if (retained.has(target) && (await this.storage.adapter.stat(target))?.size === bytes.length) {
      const url = bytes.length >= 1048576 && this.storage.adapter.getResourcePath?.(target);
      if (url) {
        if (await this.rangeMatches(url, bytes, target)) return;
      } else {
        const existing = await this.storage.read(target);
        if (existing.length === bytes.length && existing.every((value, i) => value === bytes[i])) return;
      }
    }
    await this.storage.write(target, bytes);
  }
  private async rangeMatches(url: string, bytes: Uint8Array, path: string): Promise<boolean> {
    try {
      for (let offset = 0; offset < bytes.length; offset += 524288) {
        const end = Math.min(offset + 524288, bytes.length);
        await this.storage.paceStreamChunk(end - offset);
        const chunk = await readResourceRange(url, offset, end, bytes.length);
        if (!chunk.every((value, i) => value === bytes[offset + i])) return false;
      }
      return true;
    } catch {
      return new FileStore(this.storage).matchesBytes(path, bytes).catch(() => false);
    }
  }
  private async stageAll(matrix?: Awaited<ReturnType<typeof git.statusMatrix>>): Promise<void> {
    for (const [path, head, worktree, stage] of matrix ?? await git.statusMatrix(this.options)) {
      // Unchanged files already have the correct index entry. Re-staging them
      // needlessly reads and hashes every file on each commit.
      if (head === 1 && worktree === 1 && stage === 1) continue;
      if (worktree === 0) await git.remove({ ...this.options, filepath: path });
      else if (this.settings.repositoryMode === 'existing') await this.existing.stage(path);
      else await git.add({ ...this.options, filepath: path, force: true });
    }
  }
  async commitLocal(message: string): Promise<boolean> {
    if (this.settings.parentBinding) throw new Error('请使用同步按钮提交上级仓库的改动');
    return this.exclusive(async () => {
      if (await this.transaction()) throw new Error('请先完成当前同步或处理冲突');
      await this.initialize();
      await this.snapshot();
      const saved = await this.commitSnapshot(message);
      this.report(saved ? '修改已保存到本地历史' : '没有需要保存的修改');
      return saved;
    });
  }
  private async commitSnapshot(message: string): Promise<boolean> {
    if (this.settings.repositoryMode === 'existing') {
      await this.stageAll();
      if (!await this.existing.hasStagedContentChanges()) return false;
    } else {
      const matrix = await git.statusMatrix(this.options);
      if (!matrix.some(([, head, worktree, stage]) => head !== worktree || head !== stage)) return false;
      await this.stageAll(matrix);
    }
    await git.commit({ ...this.options, author: this.author, message: this.commitTitle(message) });
    return true;
  }
  commitMessage(title: string, body: string) {
    const subject = this.commitTitle(title);
    return body.trim() ? `${subject}\n\n${body.trimEnd()}` : subject;
  }
  commitTitle(message: string) {
    let title = message.trim();
    if (!title) {
      const now = new Date();
      const date = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map(value => String(value).padStart(2, '0')).join('-');
      const time = [now.getHours(), now.getMinutes(), now.getSeconds()].map(value => String(value).padStart(2, '0')).join(':');
      const template = this.settings.commitTemplate?.trim() || 'easynotessync-{time}-{rand(5)}';
      title = template.replaceAll('{time}', `${date} ${time}`).replace(/\{rand\((\d+)\)\}/g, (whole, digits: string) => {
        const count = Number(digits);
        if (!Number.isInteger(count) || count < 1 || count > 12) return whole;
        return Array.from(crypto.getRandomValues(new Uint32Array(count)), value => String(value % 10)).join('');
      }).replace(/[\r\n]+/g, ' ').slice(0, 200);
    }
    return title;
  }
  private async fetchRemote(cache = {}): Promise<string | undefined> {
    await this.prepareAuth();
    const { settings, connection, remote, remoteBranch, verifySettings } = this.captureRemoteBinding();
    const tracking = `refs/remotes/${remote}/${remoteBranch}`;
    const source = `refs/heads/${remoteBranch}`;
    const publish = async (oid?: string) => {
      if (settings.repositoryMode === 'existing') await this.verifyExistingConnection(connection.url);
      verifySettings();
      await this.rememberRemote(oid);
    };
    const http = gitHttp(this.send, connection.url);
    const onAuth = () => ({ username: connection.username, password: this.token() });
    const refs = await remoteRefs(this.send, settings, this.token());
    verifySettings();
    const branch = refs.find(ref => ref.ref === source);
    if (!branch) {
      if (refs.some(ref => ref.ref.startsWith('refs/heads/'))) throw new Error('远程仓库中没有所选分支，请检查分支名称');
      await publish();
      return undefined;
    }
    try {
      const local = await git.resolveRef({ ...this.options, ref: tracking });
      if (local === branch.oid) {
        await this.commitParents(local, cache, new PackedStore(this.storage, this.gitdir));
        await publish(local);
        return local;
      }
    } catch (error) {
      if ((error as { code?: string }).code !== 'NotFoundError') throw error;
    }
    if (settings.repositoryMode === 'existing') await this.verifyExistingConnection(connection.url);
    verifySettings();
    await this.transfers.run(`${connection.provider.name} / ${settings.repository}`, `Git · ${settings.branch}`, 0,
      async (progress, observeInFlight) => {
        if (this.nativeTransfer && settings.gitBackend !== 'builtin') {
          // The plugin holds the tracking ref lock in an existing checkout. Publish the
          // fetched commit under that lock after native Git has written a separate ref.
          const destination = settings.repositoryMode === 'existing' ? 'refs/easynotessync/fetched' : tracking;
          try {
            if (await this.nativeTransfer('fetch', connection.url, `+${source}:${destination}`, observeInFlight)) {
              if (destination !== tracking) {
                verifySettings();
                await this.verifyExistingConnection(connection.url);
                const fetched = await git.resolveRef({ ...this.options, ref: destination });
                await git.writeRef({ ...this.options, ref: tracking, value: fetched, force: true });
              }
              return;
            }
          } finally {
            if (destination !== tracking) await this.storage.remove('.git/' + destination);
          }
        }
        await git.fetch({ ...this.options, http, remote, url: connection.url, ref: remoteBranch, singleBranch: true, onAuth,
        cache, onProgress: async event => { await this.transfers.wait(); await progress(0, event); } }); },
      { direction: 'download', kind: 'git', connectionId: this.gitTransferConnectionId });
    const oid = await git.resolveRef({ ...this.options, ref: tracking });
    await publish(oid);
    return oid;
  }
  nativeTransfer?: (direction: 'fetch' | 'push', url: string, refspec: string, onProgress: (event: TransferProgress) => Promise<void>,
    expectedRemote?: ExpectedGitRef) => Promise<boolean>;
  parentCheckRemote?: (skipUnchanged?: boolean) => Promise<string>;
  parentPushHandoff?: (prepared: { head: string; commit: string; path: string; direction?: 'remove' }, verifySource?: () => Promise<void>) => Promise<void>;
  parentAdoptHandoff?: (prepared: { head: string; commit: string; path: string }, verifyFile: () => Promise<void>,
    direction?: 'add' | 'remove') => Promise<void>;
  parentAdvanceHandoffBase?: (head: string, base: string) => Promise<void>;
  parentNeedsSync?: () => Promise<{ changed: true } | { changed: false; oid: string }>;
  parentSync?: (message: string) => Promise<string>;
  private syncReadOptions(packed: PackedStore) {
    const options = this.options;
    if ((!this.storage.readNativeRange && !this.storage.adapter.getResourcePath) || typeof CompressionStream === 'undefined') return options;
    const prefix = options.gitdir + '/objects/';
    const promises = options.fs.promises;
    const compressedObjects = new Map<string, ArrayBuffer>();
    let cachedBytes = 0;
    let pending = Promise.resolve();
    const readFile: typeof promises.readFile = async (file, encoding) => {
      try { return await promises.readFile(file, encoding); }
      catch (error) {
        if ((typeof encoding === 'string' ? encoding : encoding?.encoding) || (error as NodeJS.ErrnoException).code !== 'ENOENT' || !file.startsWith(prefix)) throw error;
        const loose = /^([a-f0-9]{2})\/([a-f0-9]{38})$/.exec(file.slice(prefix.length));
        if (!loose) throw error;
        const oid = loose[1] + loose[2];
        // Bound concurrent decoding when checkout requests many entries together.
        const task = pending.then(async () => {
          const cached = compressedObjects.get(oid);
          if (cached) return cached;
          const object = await packed.object(oid);
          if (!object) throw error;
          let compressed: ArrayBuffer;
          try { compressed = await deflateGitObject(object); }
          catch { throw error; }
          if (compressed.byteLength <= 512 * 1024 && compressedObjects.size < 2048 && cachedBytes + compressed.byteLength <= 8 * 1048576) {
            compressedObjects.set(oid, compressed);
            cachedBytes += compressed.byteLength;
          }
          return compressed;
        });
        pending = task.then(() => {}, () => {});
        return task;
      }
    };
    return { ...options, fs: { promises: { ...promises, readFile } } };
  }
  async sync(description = ''): Promise<void> {
    if (this.settings.parentBinding) return this.exclusive(async () => {
      if (!this.parentSync) throw new Error('此设备无法访问已绑定的上级仓库');
      this.stage('prepare', '正在同步上级 Git 仓库');
      const pushed = await this.parentSync(this.commitTitle(description));
      await this.rememberRemote(pushed);
      this.settings.lastSuccess = Date.now(); this.report('同步完成');
    }, { repository: false });
    return this.exclusive(async () => {
      this.stage('prepare', '正在打开本地仓库');
      await this.initialize();
      const binding = this.captureRemoteBinding();
      const complete = async () => {
        await this.rememberRemote(await this.head());
        this.settings.lastSuccess = Date.now();
        this.report('同步完成');
      };
      let transaction = await this.transaction();
      if (transaction?.phase === 'conflict') {
        if (transaction.conflicts.length) throw new Error('有笔记需要处理，请打开“冲突”页面');
        await this.finishMerge(transaction);
      }
      if (!transaction) {
        this.stage('prepare', '正在检查本地文件');
        const base = await this.snapshot();
        const initialHead = await this.head();
        // On an existing remote, import its history before committing local files.
        if (initialHead) { this.stage('prepare', '正在保存本地版本'); await this.commitSnapshot(description); }
        transaction = { id: crypto.randomUUID(), phase: 'merge', base, ours: await this.head(), bootstrap: !initialHead,
          conflicts: [], resolved: [], applied: [] };
        await this.save(transaction);
      }
      const cache = {};
      const packed = new PackedStore(this.storage, this.gitdir);
      const options = this.syncReadOptions(packed);
      let fetchedThisRun = false;
      if (transaction.phase === 'merge') {
        this.stage('fetch', '正在获取另一端的更新');
        const theirs = await this.fetchRemote(cache);
        fetchedThisRun = true;
        this.stage('merge', '正在合并笔记修改');
        transaction.theirs = theirs;
        await this.save(transaction);
        if (theirs && !transaction.ours) {
          await git.writeRef({ ...this.options, ref: `refs/heads/${this.settings.branch}`, value: theirs, force: true });
        } else if (theirs && transaction.ours) {
          try {
            await git.merge({ ...options, ours: this.settings.branch, theirs, author: this.author,
              abortOnConflict: false, message: '合并另一端的笔记修改', cache,
              mergeDriver: async ({ path, contents }) => {
                if (path === '.gitignore' && contents.some(text => text.length > 1048576)) {
                  const mergedText = mergeLargeGeneratedIgnore(contents);
                  if (mergedText !== undefined) return { cleanMerge: true, mergedText };
                }
                const emptyIgnoreMerge = path === '.gitignore' && contents[0] === '' && (contents[1] === '' || contents[2] === '');
                const generatedIgnoreMerge = path === '.gitignore' && contents.every(text => text.length <= 1048576)
                  && onlyGeneratedIgnoreChanges(contents);
                if (!emptyIgnoreMerge && !generatedIgnoreMerge && !allowsContentDiff(path, this.settings.diffExtensions))
                  return { cleanMerge: false, mergedText: contents[1] };
                const local = await this.blob(transaction.ours!, path, cache, options);
                const remote = await this.blob(theirs, path, cache, options);
                if (!textFile(local) || !textFile(remote) || local && (local.length > 1048576 || parsePointer(local)) || remote && (remote.length > 1048576 || parsePointer(remote))) {
                  return { cleanMerge: false, mergedText: contents[1] };
                }
                return mergeText(contents);
              } });
          } catch (error) {
            if ((error as { code?: string }).code === 'MergeNotSupportedError') {
              transaction.externalMerge = true;
              await this.save(transaction);
              throw new Error('内置 Git 无法合并此变更，请打开冲突页处理');
            }
            if ((error as { code?: string }).code !== 'MergeConflictError') throw error;
            transaction.phase = 'conflict';
            transaction.conflicts = (error as { data: { filepaths: string[] } }).data.filepaths;
            await this.save(transaction);
            this.report('有笔记需要处理');
            throw new Error('双方修改了同一处内容，请打开“冲突”页面');
          }
        } else if (!transaction.ours) {
          await this.commitSnapshot(description);
        }
        transaction.externalMerge = false;
        transaction.phase = 'apply'; await this.save(transaction);
      }
      this.stage('apply', '正在更新本机笔记');
      await this.apply(transaction, cache, options, packed);
      const localHead = await this.head();
      if (!localHead) { this.report('笔记库为空，添加笔记后即可同步'); return; }
      if (localHead === transaction.theirs) {
        const { settings, connection, remoteBranch, verifySettings } = binding;
        verifySettings();
        // A journal resumed after a restart may describe an older remote branch tip.
        if (!fetchedThisRun) await this.prepareAuth();
        const matchesRemote = fetchedThisRun || (await remoteRefs(this.send, settings, this.token()))
          .some(ref => ref.ref === `refs/heads/${remoteBranch}` && ref.oid === localHead);
        if (settings.repositoryMode === 'existing') await this.verifyExistingConnection(connection.url);
        verifySettings();
        if (matchesRemote) { await complete(); return; }
      }
      this.stage('attachments', '正在上传附件');
      // Walk outgoing commits, including earlier local commits left by a failed push.
      const pointers = new Map<string, Pointer>();
      this.lfsNames.clear();
      this.lfsCandidates.clear();
      let remoteHead: string | undefined;
      try { remoteHead = await git.resolveRef({ ...this.options, ref: `refs/remotes/${this.remote}/${this.remoteBranch}` }); } catch {}
      const outgoing = await this.outgoingCommits(localHead, remoteHead, cache, packed);
      // A file object can occur in many outgoing commits and at multiple paths.
      // Parse it once, while retaining every path for LFS recovery candidates.
      const scanned = new Map<string, Pointer | null>();
      for (const oid of outgoing) {
        let smallBlobs: Map<string, { oid: string }> | undefined;
        if (this.nativeHistory) {
          try { smallBlobs = await this.nativeHistory.smallBlobs(oid, MAX_POINTER_BYTES, MIN_POINTER_BYTES); }
          catch (error) { if ((error as { code?: string }).code !== 'ENOENT') throw error; }
        }
        const tree = smallBlobs ?? await packedTree(oid, id => packed.object(id)) ?? await readFileTree(options, oid, cache);
        for (const [path, entry] of tree) {
          let pointer = scanned.get(entry.oid);
          if (pointer === undefined) {
            const size = smallBlobs ? undefined : await packed.blobSize(entry.oid);
            pointer = null;
            if (size === undefined || (size >= MIN_POINTER_BYTES && size <= MAX_POINTER_BYTES)) {
              const blob = await packed.blob(entry.oid) ?? (await git.readBlob({ ...options, oid: entry.oid, cache })).blob;
              pointer = parsePointer(blob) ?? null;
            }
            scanned.set(entry.oid, pointer);
          }
          if (pointer) {
            this.lfsNames.set(pointer.oid, path);
            if (!this.lfsCandidates.has(pointer.oid)) this.lfsCandidates.set(pointer.oid, new Set());
            this.lfsCandidates.get(pointer.oid)!.add(path);
          }
          if (pointer) pointers.set(pointer.oid, pointer);
        }
      }
      await this.lfs.upload([...pointers.values()]);
      this.stage('push', '正在上传笔记');
      await this.prepareAuth();
      const connection = remoteConnection(this.settings);
      await this.transfers.run(`${connection.provider.name} / ${this.settings.repository}`, `Git · ${this.settings.branch}`, 0, async (progress, observeInFlight) => {
        const remoteBranch = this.remoteBranch;
        const tracking = `refs/remotes/${this.remote}/${remoteBranch}`;
        if (this.settings.gitBackend !== 'builtin'
          && await this.nativeTransfer?.('push', connection.url, `${localHead}:refs/heads/${remoteBranch}`, observeInFlight)) {
          // A push by URL does not advance this repository's named remote ref.
          await git.writeRef({ ...this.options, ref: tracking, value: localHead, force: true });
          return;
        }
        await git.push({ ...this.options, http: gitHttp(this.send, connection.url), remote: this.remote, url: connection.url, ref: this.settings.branch, remoteRef: `refs/heads/${this.remoteBranch}`,
          onAuth: () => ({ username: connection.username, password: this.token() }),
          onProgress: async event => { await this.transfers.wait(); await progress(0, event); } });
      }, { kind: 'git', connectionId: this.gitTransferConnectionId });
      await complete();
    }, { resumeExternalMerge: true });
  }
  private streamedFiles() {
    return this.lfs.downloadPart && this.storage.adapter.appendBinary && (this.storage.adapter.openRead || this.storage.adapter.getResourcePath)
      ? new FileStore(this.storage, () => this.transfers.wait(), path => {
        if (this.protected(path)) throw new Error('无法替换受保护路径');
      }, '.easy-github/git-lfs-installs', '.easy-github/git-lfs-recovery') : undefined;
  }
  private async apply(transaction: Transaction, cache = {}, options = this.options, packed?: PackedStore): Promise<void> {
    if (this.settings.repositoryMode === 'existing') await this.existing.configure(cache);
    const head = await this.head();
    if (head) await git.checkout({ ...options, ref: this.settings.branch, force: true, cache });
    const entries = head && packed && (this.storage.readNativeRange || this.storage.adapter.getResourcePath)
      ? await packedTree(head, id => packed.object(id)) : undefined;
    const targetFiles = entries ? [...entries.keys()] : await this.committedFiles('HEAD', cache);
    const target = new Set(targetFiles);
    const readTargetBlob = async (path: string) => {
      const entry = entries?.get(path);
      if (entry && (entry.mode === 0o100644 || entry.mode === 0o100755))
        return (await git.readBlob({ ...options, oid: entry.oid, cache })).blob;
      return this.blob(head!, path, cache, options);
    };
    const applyRules = compileRules(this.settings.storageRules ?? []);
    let preserved: ReturnType<typeof routingIgnored> | undefined;
    const kept = await this.keptBases();
    const clearKept = async (path: string) => {
      delete kept[path];
      await this.storage.atomicJson('.easy-github/git-kept-bases.json', kept);
    };
    const alreadyApplied = new Set(transaction.applied);
    let oldTree: Awaited<ReturnType<typeof readFileTree>> | undefined;
    const paths = [...new Set([...targetFiles, ...Object.keys(transaction.base)])]
      .sort((a, b) => Number(target.has(a)) - Number(target.has(b)) || b.split('/').length - a.split('/').length);
    const conflicts: string[] = [];
    const streamed = this.streamedFiles();
    await streamed?.recover(async conflict => { conflicts.push(conflict.path); });
    for (const path of this.priority.ordered(paths, path => path, path => target.has(path) ? 1 : 0)) {
      if (this.protected(path)) continue;
      if (this.cloudOwned.has(path)) continue;
      if (alreadyApplied.has(path)) continue;
      if (conflicts.includes(path)) continue;
      if (transaction.bootstrap && !target.has(path)) continue;
      let destination;
      if (!target.has(path)) {
        if (!preserved) {
          const bytes = head && target.has('.gitignore') ? await readTargetBlob('.gitignore') : null;
          const text = new TextDecoder().decode(bytes ?? new Uint8Array());
          preserved = routingIgnored(text);
          for (const rule of locallyPreserved(text)) if (!preserved.has(rule)) preserved.set(rule, 'ignore');
        }
        destination = preserved.get(exclusionRule(path));
      }
      if (destination) {
        if (destination === 'ignore' && transaction.base[path]) {
          kept[path] = transaction.base[path];
          await this.storage.atomicJson('.easy-github/git-kept-bases.json', kept);
        }
        if (destination === 'cloud') {
          if (!oldTree) oldTree = transaction.ours ? await readFileTree(options, transaction.ours, cache) : new Map();
          const previous = oldTree.get(path);
          if (transaction.base[path] && previous) {
            const bases = await this.pendingCloudBases(); bases[path] = { local: transaction.base[path], git: previous.oid };
            await this.storage.atomicJson('.easy-github/git-cloud-bases.json', bases);
          }
          this.cloudOwned.add(path);
          await this.storage.atomicJson('.easy-github/cloud-owned.json', [...this.cloudOwned]);
        }
        transaction.applied.push(path); await this.save(transaction); continue;
      }
      const checkRule = target.has(path) && applyRules.length > 0 && !['.gitignore', '.gitattributes'].includes(path.split('/').pop()!);
      const localStat = checkRule ? await this.storage.adapter.stat(path) : null;
      const skipSize = (size: number) => {
        const channel = routeWithMargin(path, size, applyRules, 'git', this.routeMargin())?.channel;
        return !channel || channel === 'ignore' || channel === 'manual';
      };
      if (localStat?.type === 'file' && skipSize(localStat.size)) {
        transaction.applied.push(path); continue;
      }
      const blob = target.has(path) ? (await readTargetBlob(path))! : null;
      const pointer = blob && parsePointer(blob);
      if (blob && checkRule && localStat?.type !== 'file' && skipSize(pointer?.size ?? blob.length)) {
        transaction.applied.push(path); continue;
      }
      if (pointer && pointer.size <= FILE_CHUNK) {
        const stat = await this.storage.adapter.stat(path);
        if (stat?.type === 'file' && stat.size === pointer.size && await hash(await this.storage.read(path)) === pointer.oid) {
          transaction.applied.push(path);
          if (Object.hasOwn(kept, path)) { await clearKept(path); await this.save(transaction); }
          continue;
        }
      }
      if (pointer && pointer.size > FILE_CHUNK && streamed) {
        const stat = await this.storage.adapter.stat(path);
        if (stat?.type === 'folder') {
          await this.storage.removeEmptyFolders(path);
          const remaining = await this.storage.adapter.list(path);
          if (remaining.files.length || remaining.folders.length) throw new Error(`“${path}”文件夹中有本地文件，请移到其他位置后继续同步`);
          await this.storage.removeEmptyDirectory(path);
        }
        const current = await streamed.snapshot(path);
        const currentHash = current?.oid; const desiredHash = pointer.oid;
        const unchangedKeptCopy = kept[path] !== undefined && currentHash === kept[path];
        const changedWhileSyncing = currentHash !== transaction.base[path] && !unchangedKeptCopy;
        if (currentHash !== desiredHash && changedWhileSyncing) { conflicts.push(path); continue; }
        if (currentHash !== desiredHash) {
          const desired = await this.lfs.downloadToCache(pointer, path);
          try { await streamed.install(path, current, desired); }
          catch (error) { if (error instanceof FileInstallConflict || error instanceof MobileAttachmentDecision) { conflicts.push(path); continue; } throw error; }
        }
        const keptCopy = Object.hasOwn(kept, path);
        if (keptCopy) await clearKept(path);
        transaction.applied.push(path);
        if (currentHash !== desiredHash || keptCopy) await this.save(transaction);
        continue;
      }
      if (pointer && pointer.size > FILE_CHUNK && !streamed) {
        const existing = await this.storage.adapter.stat(path);
        if (existing?.type === 'file' && existing.size > MAX_BUFFERED_OBJECT) throw new Error('本地附件过大，当前设备无法安全读取，请使用支持分段读取的设备处理');
        const current = existing?.type === 'file' ? await this.storage.read(path) : null;
        const currentHash = current ? await hash(current) : undefined;
        if (currentHash === pointer.oid) {
          transaction.applied.push(path); continue;
        }
        if (current !== null || currentHash !== transaction.base[path]) { conflicts.push(path); continue; }
      }
      let desired = blob ? await this.lfs.smudge(blob, path) : null;
      if (desired && this.settings.repositoryMode === 'existing' && !parsePointer(blob!)) desired = await this.existing.working(desired, path);
      const stat = await this.storage.adapter.stat(path);
      if (stat?.type === 'folder' && desired !== null) {
        await this.storage.removeEmptyFolders(path);
        const remaining = await this.storage.adapter.list(path);
        if (remaining.files.length || remaining.folders.length) throw new Error(`“${path}”文件夹中有本地文件，请移到其他位置后继续同步`);
        await this.storage.removeEmptyDirectory(path);
      }
      if (desired && desired.length >= 1048576 && stat?.type === 'file' && stat.size === desired.length) {
        const url = this.storage.adapter.getResourcePath?.(path);
        if (url && await this.rangeMatches(url, desired, path)) {
          const after = await this.storage.adapter.stat(path);
          if (after?.type === 'file' && after.size === stat.size && after.mtime === stat.mtime && after.ctime === stat.ctime) {
            transaction.applied.push(path);
            if (Object.hasOwn(kept, path)) { await clearKept(path); await this.save(transaction); }
            continue;
          }
        }
      }
      const current = await this.storage.adapter.exists(path) ? await this.storage.read(path) : null;
      const currentHash = current === null ? undefined : await hash(current);
      const desiredHash = desired === null ? undefined : await hash(desired);
      const unchangedKeptCopy = kept[path] !== undefined && currentHash === kept[path];
      const changedWhileSyncing = currentHash !== transaction.base[path] && !unchangedKeptCopy;
      const initialCollision = transaction.bootstrap && current !== null && currentHash !== desiredHash;
      if (currentHash !== desiredHash && (changedWhileSyncing || initialCollision)) {
        conflicts.push(path); continue;
      }
      if (currentHash !== desiredHash) {
        try { if (!await this.storage.guardedUpdate(path, current, desired)) { conflicts.push(path); continue; } }
        catch (error) { if (error instanceof MobileAttachmentDecision) { conflicts.push(path); continue; } throw error; }
      }
      const keptCopy = Object.hasOwn(kept, path);
      if (keptCopy) await clearKept(path);
      transaction.applied.push(path);
      // Rechecking untouched paths after an interruption is safe. Checkpoint each actual change.
      if (currentHash !== desiredHash || keptCopy) await this.save(transaction);
    }
    transaction.conflicts = conflicts; await this.save(transaction);
    if (conflicts.length) {
      this.report('同步期间有本地修改需要处理');
      throw new Error('有本地内容与下载版本不同，请打开“冲突”页面');
    }
    // Commit explicit choices before pushing, including edits made during a fetch.
    // Retain the journal until the commit completes so an interrupted continuation can retry.
    if (transaction.bootstrap || transaction.resolved.length) {
      await this.snapshot();
      await this.commitSnapshot(transaction.bootstrap ? '接入现有笔记库' : '保存冲突处理结果');
    }
    await this.storage.remove(JOURNAL);
  }
  async conflictVersions(path: string): Promise<ConflictVersions> {
    const transaction = await this.transaction();
    if (!transaction || !transaction.conflicts.includes(path)) throw new Error('该冲突已处理');
    const revision = JSON.stringify([transaction.id, transaction.ours, transaction.theirs, path, transaction.base[path], transaction.phase]);
    if (transaction.phase === 'conflict') {
      const bases = transaction.ours && transaction.theirs ? await git.findMergeBase({ ...this.options, oids: [transaction.ours, transaction.theirs] }) : [];
      return { revision, base: bases[0] ? await this.blob(bases[0], path) : undefined, local: transaction.ours ? await this.blob(transaction.ours, path) : null,
        remote: transaction.theirs ? await this.blob(transaction.theirs, path) : null,
        merged: await this.storage.adapter.exists(`${TREE}/${path}`) ? await this.storage.read(`${TREE}/${path}`) : null };
    }
    const head = await this.head();
    const remote = head ? await this.blob(head, path) : null;
    const pointer = remote && parsePointer(remote); const streamed = this.streamedFiles();
    if (pointer && pointer.size > FILE_CHUNK && streamed) {
      const local = await streamed.snapshot(path);
      return { revision, local: local ? pointerBytes({ oid: local.oid, size: local.size }) : null, remote, merged: null };
    }
    const localStat = await this.storage.adapter.stat(path);
    if (localStat?.type === 'file' && localStat.size > MAX_BUFFERED_OBJECT) throw new Error('本地附件过大，当前设备无法安全读取，请使用支持分段读取的设备处理');
    return { revision, local: await this.storage.adapter.exists(path) ? await this.storage.read(path) : null,
      remote, merged: null };
  }
  async resolve(path: string, choice: 'local' | 'remote' | 'edit', edited?: string): Promise<void> {
    await this.exclusive(() => this.resolveConflict(path, choice, edited));
  }
  async resolveMergeSide(path: string, side: 'local' | 'remote' | 'both', expected: Pick<Transaction, 'id' | 'ours' | 'theirs'>): Promise<void> {
    await this.exclusive(async () => {
      const transaction = await this.transaction();
      if (!transaction || transaction.phase !== 'conflict' || !transaction.conflicts.includes(path)
        || transaction.id !== expected.id || transaction.ours !== expected.ours || transaction.theirs !== expected.theirs
        || await this.head() !== transaction.ours) throw new Error('冲突内容已发生变化，请刷新页面后重新选择');
      if (side === 'both') {
        const versions = await this.conflictVersions(path);
        await this.copyLocalConflict(path, versions, await conflictFingerprint(versions));
        return;
      }
      const ref = side === 'local' ? transaction.ours : transaction.theirs;
      const bytes = ref ? await this.blob(ref, path) : null;
      await this.applyConflictChoice(transaction, path, side, bytes, null);
    });
  }
  async resolveConflicts(selections: ConflictResolution[]): Promise<void> {
    await this.exclusive(async () => {
      for (const selection of selections) await this.validateConflict(selection.path, selection.fingerprint);
      for (const selection of selections) await this.resolveConflict(selection.path, selection.choice, selection.edited, selection.fingerprint);
    });
  }
  async resolveApplySide(path: string, side: 'local' | 'remote' | 'both', expected: Pick<Transaction, 'id' | 'ours' | 'theirs'>,
    head: string | undefined, signature: string): Promise<void> {
    await this.exclusive(async () => {
      const txn = await this.transaction();
      const changed = () => new Error('冲突内容已发生变化，请刷新页面后重新选择');
      if (!txn || txn.phase !== 'apply' || !txn.conflicts.includes(path) || txn.id !== expected.id
        || txn.ours !== expected.ours || txn.theirs !== expected.theirs) throw changed();
      const check = async () => {
        if (await this.head() !== head || (await this.previewFileState(path)).signature !== signature) throw changed();
      };
      await check();
      if (side === 'local') {
        await this.applyConflictChoice(txn, path, side, null, null);
        return;
      }
      const versions = await this.conflictVersions(path);
      await check();
      if (side === 'both') await this.copyLocalConflict(path, versions, await conflictFingerprint(versions));
      else await this.applyConflictChoice(txn, path, side, versions.remote, versions.local);
    });
  }
  async keepLocalConflictCopy(path: string, expected: string): Promise<void> {
    await this.exclusive(async () => {
      const versions = await this.conflictVersions(path);
      if (await conflictFingerprint(versions) !== expected) throw new Error('冲突内容已变化，请重新比较');
      await this.copyLocalConflict(path, versions, expected);
    });
  }
  private async copyLocalConflict(path: string, versions: ConflictVersions, expected: string) {
      if (!versions.local || !versions.remote) throw new Error('需要本机和远程文件都存在才能保留两份');
      const files = new FileStore(this.storage);
      const local = await files.snapshot(path);
      if (!local || local.oid !== (parsePointer(versions.local)?.oid ?? await hash(versions.local))) {
        throw new Error('当前文件与冲突中的本机版本不一致，请先核对文件');
      }
      const copy = await localConflictCopyPath(path, candidate => this.storage.adapter.exists(candidate));
      if (local.bytes) {
        if (!await this.storage.guardedUpdate(copy, null, local.bytes)) throw new Error('本机副本文件名已被占用，请重试');
      } else await files.install(copy, null, local);
      await this.resolveConflict(path, 'remote', undefined, expected);
  }
  private async validateConflict(path: string, expected: string): Promise<void> {
    if (await conflictFingerprint(await this.conflictVersions(path)) !== expected) {
      throw new Error('冲突内容已发生变化，请刷新页面后重新选择');
    }
  }
  private async resolveConflict(path: string, choice: 'local' | 'remote' | 'edit', edited?: string, expected?: string): Promise<void> {
    const transaction = await this.transaction();
    if (!transaction || !transaction.conflicts.includes(path)) throw new Error('该冲突已处理');
    const versions = await this.conflictVersions(path);
    if (expected && await conflictFingerprint(versions) !== expected) throw new Error('冲突内容已发生变化，请刷新页面后重新选择');
    const bytes = choice === 'edit' ? new TextEncoder().encode(edited ?? '') : versions[choice];
    await this.applyConflictChoice(transaction, path, choice, bytes, versions.local);
  }
  private async applyConflictChoice(transaction: Transaction, path: string, choice: 'local' | 'remote' | 'edit', bytes: Uint8Array | null, local: Uint8Array | null): Promise<void> {
    if (transaction.phase === 'conflict') {
      if (bytes !== null && transaction.theirs) {
        const remoteIgnore = await this.blob(transaction.theirs, '.gitignore');
        if (remoteIgnore && routingIgnored(new TextDecoder().decode(remoteIgnore)).get(exclusionRule(path)) === 'cloud') {
          this.cloudOwned.add(path);
          await this.storage.atomicJson('.easy-github/cloud-owned.json', [...this.cloudOwned]);
        }
      }
      if (bytes === null) {
        await this.storage.remove(`${TREE}/${path}`);
        await git.remove({ ...this.options, filepath: path });
      } else {
        await this.storage.write(`${TREE}/${path}`, bytes);
        if (this.settings.repositoryMode === 'existing') await this.existing.stage(path);
        else await git.add({ ...this.options, filepath: path, force: true });
      }
      transaction.resolved.push(path);
    } else {
      if (choice !== 'local') {
        const pointer = bytes && parsePointer(bytes); const streamed = this.streamedFiles();
        if (choice === 'remote' && pointer && pointer.size > FILE_CHUNK && streamed) {
          const current = await streamed.snapshot(path);
          const expectedLocal = local && parsePointer(local);
          if ((current?.oid ?? null) !== (expectedLocal?.oid ?? null)) throw new Error('此文件在处理期间发生修改，请重新检查后选择');
          if (current?.oid !== pointer.oid) {
            const desired = await this.lfs.downloadToCache(pointer, path);
            try { await streamed.install(path, current, desired); }
            catch (error) { if (error instanceof FileInstallConflict) throw new Error('此文件在处理期间发生修改，请重新检查后选择'); throw error; }
          }
        } else {
        let desired = bytes === null ? null : await this.lfs.smudge(bytes, path);
        if (desired && this.settings.repositoryMode === 'existing' && !parsePointer(bytes!)) desired = await this.existing.working(desired, path);
        const unchanged = local === null ? desired === null : desired !== null && await hash(local) === await hash(desired);
        if (!unchanged && !await this.storage.guardedUpdate(path, local, desired)) {
          throw new Error('此文件在处理期间发生修改，请重新检查后选择');
        }
        }
      }
      transaction.applied.push(path);
      transaction.resolved.push(path);
    }
    transaction.conflicts = transaction.conflicts.filter(file => file !== path); await this.save(transaction);
    if (transaction.phase === 'conflict' && transaction.conflicts.length === 0) await this.finishMerge(transaction);
    this.report(transaction.conflicts.length ? '还有笔记需要处理' : '处理完成，点击同步继续');
  }
  private async finishMerge(transaction: Transaction): Promise<void> {
    if (await this.head() === transaction.ours) {
      const options = { ...this.options, cache: {} };
      const [base] = await git.findMergeBase({ ...options, oids: [transaction.ours!, transaction.theirs!] });
      const before = await readFileTree(options, base, options.cache);
      const ours = await readFileTree(options, transaction.ours, options.cache);
      const theirs = await readFileTree(options, transaction.theirs, options.cache);
      const resolved = new Set(transaction.resolved);
      // isomorphic-git's conflict index leaves one-sided remote changes at the local HEAD.
      for (const [filepath, entry] of before) {
        const local = ours.get(filepath);
        if (!resolved.has(filepath) && !theirs.has(filepath) && local?.oid === entry.oid && local.mode === entry.mode) {
          await git.updateIndex({ ...options, filepath, remove: true, force: true });
        }
      }
      for (const [filepath, entry] of theirs) {
        if (resolved.has(filepath)) continue;
        const original = before.get(filepath);
        const local = ours.get(filepath);
        if (local?.oid === original?.oid && local?.mode === original?.mode &&
            (entry.oid !== original?.oid || entry.mode !== original.mode)) {
          await git.updateIndex({ ...options, filepath, oid: entry.oid, mode: entry.mode, add: true });
        }
      }
      await git.commit({ ...this.options, author: this.author, message: '解决笔记合并冲突', parent: [transaction.ours!, transaction.theirs!] });
    }
    transaction.phase = 'apply'; await this.save(transaction);
  }
  async history(filepath?: string, limit = 50) {
    if (this.settings.parentBinding) return (await (await this.parentReader()).history.page(filepath, limit)).entries;
    if (this.busy || !await this.head()) return [];
    return git.log({ ...this.options, depth: limit, filepath, force: true, includeChanges: true });
  }
  async commit(oid: string) {
    const parent = this.settings.parentBinding ? await this.parentReader() : undefined;
    if (parent) {
      try { return await parent.history.commit(oid); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || oid.length !== 40) throw error; }
    }
    return git.readCommit({ ...(parent?.options ?? this.options), oid });
  }
  async historyPage(filepath?: string, limit = 50, includeChanges = true, signal?: AbortSignal): Promise<HistoryPage> {
    signal?.throwIfAborted();
    const readPage = (history: NativeHistory) => includeChanges ? history.page(filepath, limit, signal) : history.pagedSnapshot(filepath, limit, signal);
    if (this.settings.parentBinding) return readPage((await this.parentReader()).history);
    if (this.nativeHistory && !this.busy) {
      try { return await readPage(this.nativeHistory); }
      catch (error) {
        if ((error as { code?: string }).code !== 'ENOENT') throw error;
        this.nativeHistory = undefined;
      }
    }
    let entries: Awaited<ReturnType<typeof git.log>>;
    if (includeChanges) entries = await this.history(filepath, limit + 1);
    else {
      const head = !this.busy && await this.head();
      signal?.throwIfAborted();
      if (!head) entries = [];
      else {
        if (filepath) {
          // Keep isomorphic-git's path, mode and deletion semantics across pages.
          const options = this.options;
          // File-filtered log starts at the same tip on each page. Keep a bounded
          // prefix of immutable objects and small packs for this browsing session.
          const fs = options.fs.promises;
          const packed = this.storage.adapter.getResourcePath && typeof CompressionStream !== 'undefined'
            ? new PackedStore(this.storage, this.gitdir) : undefined;
          const prefix = new Map<string, Exclude<Awaited<ReturnType<typeof fs.readFile>>, string>>();
          let cachedBytes = 0;
          const readObject = async (path: Parameters<typeof fs.readFile>[0], encoding?: Parameters<typeof fs.readFile>[1],
            cancellation?: AbortSignal) => {
            if ((typeof encoding === 'string' ? encoding : encoding?.encoding) ||
              !/\/objects\/(?:[0-9a-f]{2}\/[0-9a-f]{38}|pack\/pack-[0-9a-f]{40}\.(?:pack|idx))$/.test(path)) return fs.readFile(path, encoding);
            const cached = prefix.get(path);
            if (cached) return cached;
            const value = await fs.readFile(path).catch(async error => {
              cancellation?.throwIfAborted();
              const loose = /\/objects\/([0-9a-f]{2})\/([0-9a-f]{38})$/.exec(path);
              if (!packed || !loose || error?.code !== 'ENOENT') throw error;
              const object = await packed.object(loose[1] + loose[2]).catch(() => undefined);
              cancellation?.throwIfAborted();
              if (!object || (object.type !== 'commit' && object.type !== 'tree')) throw error;
              // Present the verified metadata through Git's normal loose-object reader.
              return deflateGitObject(object);
            });
            const capacity = path.includes('/objects/pack/') ? 512 * 1024 : 256 * 1024;
            if (typeof value !== 'string' && prefix.size < 256 && !prefix.has(path)) {
              const bytes = value instanceof ArrayBuffer ? value.byteLength : value.buffer.byteLength;
              if (bytes + cachedBytes <= capacity) { prefix.set(path, value); cachedBytes += bytes; }
            }
            return value;
          };
          const read = async (offset: number, count: number, cancellation?: AbortSignal): Promise<HistoryPage> => {
            if (!Number.isSafeInteger(count) || count < 1 || count > 10000) throw new Error('历史加载数量无效');
            const readFile: typeof fs.readFile = async (path, encoding) => {
              cancellation?.throwIfAborted();
              const value = await readObject(path, encoding, cancellation);
              cancellation?.throwIfAborted();
              return value;
            };
            const historyFs = { promises: { ...fs, readFile } };
            const end = offset + count;
            cancellation?.throwIfAborted();
            const log = await git.log({ ...options, fs: historyFs, ref: head, filepath, depth: end + 1, force: true })
              .finally(() => cancellation?.throwIfAborted());
            const page: HistoryPage = { entries: log.slice(offset, end), hasMore: log.length > end };
            if (page.hasMore) {
              const pending = new Map<number, Promise<HistoryPage>>();
              page.nextPage = (next, nextSignal) => {
                if (nextSignal) return read(end, next, nextSignal);
                const existing = pending.get(next);
                if (existing) return existing;
                const task = read(end, next).finally(() => pending.delete(next));
                pending.set(next, task);
                return task;
              };
            }
            return page;
          };
          return read(0, limit, signal);
        }
        if (Number.isSafeInteger(limit) && limit >= 1 && limit <= 10000) {
          const shallow = await this.shallowHistoryBoundary();
          if (limit !== 20) return this.embeddedHistoryPage(head, limit, shallow);
          const key = JSON.stringify([this.gitdir, head, ...shallow]);
          if (this.historyFrontPage?.key !== key) {
            const task = this.embeddedHistoryPage(head, limit, shallow);
            this.historyFrontPage = { key, task };
            try {
              const page = await task;
              if (this.historyFrontPage?.task === task && page.entries.reduce((n, entry) => n + entry.payload.length, 0) > 256 * 1024)
                this.historyFrontPage = undefined;
              return { ...page, entries: page.entries.slice() };
            } catch (error) {
              if (this.historyFrontPage?.task === task) this.historyFrontPage = undefined;
              throw error;
            }
          }
          const page = await this.historyFrontPage.task;
          return { ...page, entries: page.entries.slice() };
        }
        entries = await git.log({ ...this.options, depth: limit + 1, filepath, force: true });
      }
    }
    return { entries: entries.slice(0, limit), hasMore: entries.length > limit };
  }
  private historyFrontPage?: { key: string; task: Promise<HistoryPage> };
  private async embeddedHistoryPage(head: string, limit: number, shallow: ReadonlySet<string>, excluded?: ReadonlySet<string>) {
    return historyFromHead(head, limit, shallow, () => {
      const packed = new PackedStore(this.storage, this.gitdir, 64 * 1024);
      const decoder = new TextDecoder('utf-8', { fatal: true });
      const cache = {};
      return async oid => {
        try {
          const object = await packed.object(oid);
          const entry = object && parsePackedCommit(oid, object, decoder);
          if (entry) return entry;
        } catch { /* Git also handles unusual commit encodings and pack formats. */ }
        return git.readCommit({ ...this.options, oid, cache });
      };
    }, excluded);
  }
  async previewHistoryRetention(minimum: number, signal?: AbortSignal) {
    if (!Number.isSafeInteger(minimum) || minimum < 1 || minimum > 10000) throw new Error('请输入 1 到 10000 之间的整数');
    if (this.settings.parentBinding || this.settings.repositoryMode === 'existing') throw new Error('仅适用于插件管理的本地仓库');
    const head = await this.head();
    const boundary = await this.shallowHistoryBoundary();
    const packed = new PackedStore(this.storage, this.gitdir), cache = {};
    const retained = new Set<string>();
    let layer = head ? [head] : [], depth = 0;
    while (layer.length) {
      depth++;
      for (const oid of layer) retained.add(oid);
      const next = new Set<string>();
      for (const oid of layer) {
        signal?.throwIfAborted();
        if (boundary.has(oid)) continue;
        for (const parent of await this.commitParents(oid, cache, packed)) {
          if (!retained.has(parent)) next.add(parent);
        }
      }
      if (retained.size >= minimum || !next.size) return { count: retained.size, depth, hasOlder: next.size > 0 };
      layer = [...next];
    }
    return { count: 0, depth, hasOlder: false };
  }
  async cleanLocalHistory(minimum: number, expectedHead: string, expectedCount: number, stillRequested = () => true) {
    return this.exclusive(async () => {
      if (!this.nativeHistory || this.settings.parentBinding || this.settings.repositoryMode === 'existing')
        throw new Error('清理需要桌面 Git 和插件管理的本地仓库');
      if (await this.transaction()) throw new Error('请先完成当前同步');
      if (await this.head() !== expectedHead) throw new Error('本机历史已变化，请重新预览');
      const preview = await this.previewHistoryRetention(minimum);
      if (preview.count !== expectedCount) throw new Error('本机历史已变化，请重新预览');
      if (!preview.hasOlder) return preview.count;
      await this.prepareAuth();
      const origin = await git.getConfig({ ...this.options, path: 'remote.origin.url' });
      if (origin !== remoteConnection(this.settings).url) throw new Error('仓库连接已变化，请重新检查绑定');
      const refs = await remoteRefs(this.send, this.settings, this.token());
      if (!refs.some(ref => ref.ref === 'refs/heads/' + this.remoteBranch && ref.oid === expectedHead))
        throw new Error('请先同步本机与远程版本，再清理历史');
      const branch = await git.currentBranch(this.options);
      if (branch !== this.settings.branch) throw new Error('本机历史已变化，请重新预览');
      if (!stillRequested()) throw new Error('自动清理已取消');
      return this.nativeHistory.trimPrivateHistory(expectedHead, preview.depth, stillRequested);
    }, { repository: false });
  }
  private async shallowHistoryBoundary() {
    const boundaryFile = `${this.gitdir}/shallow`;
    return await this.storage.adapter.exists(boundaryFile)
      ? new Set((await this.storage.text(boundaryFile)).trim().split(/\s+/)) : new Set<string>();
  }
  async isHistoryBoundary(oid: string) {
    if (!this.settings.parentBinding) return (await this.shallowHistoryBoundary()).has(oid);
    const { options } = await this.parentReader();
    const fs = options.fs as typeof import('node:fs');
    try {
      const boundaries = await fs.promises.readFile(`${options.gitdir}/shallow`, 'utf8');
      return boundaries.trim().split(/\s+/).includes(oid);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }
  async historyFilePaths(limit = 50, includeDeleted = false, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (!includeDeleted) return (await this.committedFiles('HEAD', {}, signal)).filter(path => !this.protected(path));
    if (this.settings.parentBinding) return (await (await this.parentReader()).history.paths(limit, signal)).filter(path => !this.protected(path));
    if (this.nativeHistory && !this.busy) {
      try { return (await this.nativeHistory.paths(limit, signal)).filter(path => !this.protected(path)); }
      catch (error) {
        if ((error as { code?: string }).code !== 'ENOENT') throw error;
        this.nativeHistory = undefined;
      }
    }
    const { entries } = await this.historyPage(undefined, limit, false, signal);
    if (!entries.length) return [];
    const shallow = await this.shallowHistoryBoundary();
    const refs = new Set([entries[0].oid, ...entries.flatMap(entry => shallow.has(entry.oid) ? [] : entry.commit.parent)]);
    const paths = new Set<string>();
    const packed = new PackedStore(this.storage, this.gitdir);
    const cache = {};
    for (const ref of refs) {
      signal?.throwIfAborted();
      const tree = await packedTree(ref, oid => packed.object(oid), undefined, signal);
      const names = tree?.keys() ?? await git.listFiles({ ...this.options, ref, cache });
      for (const path of names) if (!this.protected(path)) paths.add(path);
    }
    return [...paths];
  }
  async comparison(path: string, previousRef: string | null, currentRef: string | null, stillRequested = () => true) {
    if (!stillRequested()) return;
    try {
      const previous = previousRef ? await this.blob(previousRef, path) : null;
      if (!stillRequested()) return;
      const current = currentRef ? await this.blob(currentRef, path) : null;
      if (stillRequested()) return { previous, current };
    } catch (error) {
      if (stillRequested()) throw error;
    }
  }
  async changedFiles(previousRef: string | null, currentRef: string): Promise<string[]> {
    return (await this.changedFileEntries(previousRef, currentRef)).map(entry => entry.path);
  }
  async changedFileEntries(previousRef: string | null, currentRef: string, filepath?: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (!await this.head()) return [];
    const cache = {};
    let before: Awaited<ReturnType<typeof readFileTree>>;
    let after: Awaited<ReturnType<typeof readFileTree>>;
    try {
      const history = this.settings.parentBinding ? (await this.parentReader()).history : this.nativeHistory;
      if (!history || this.busy) throw Object.assign(new Error('native unavailable'), { code: 'ENOENT' });
      if (previousRef && !filepath) {
        ({ before, after } = await history.changedTrees(previousRef, currentRef, signal));
      } else {
        before = await history.tree(previousRef, filepath, signal);
        after = previousRef === currentRef ? before : await history.tree(currentRef, filepath, signal);
      }
    } catch (error) {
      signal?.throwIfAborted();
      if ((error as { code?: string }).code !== 'ENOENT') throw error;
      const parent = this.settings.parentBinding ? await this.parentReader() : null;
      const packed = new PackedStore(this.storage, this.gitdir);
      const tree = async (ref: string | null) => {
        if (!ref) return new Map<string, { oid: string; mode: number }>();
        if (parent) return readFileTree(parent.options, ref, cache, parent.prefix, filepath, signal);
        const oid = await git.resolveRef({ ...this.options, ref });
        return await packedTree(oid, id => packed.object(id), filepath, signal) ?? await readFileTree(this.options, ref, cache, '', filepath, signal);
      };
      const changes = previousRef && !parent && !filepath
        ? await packedChangedTrees(await git.resolveRef({ ...this.options, ref: previousRef }),
          await git.resolveRef({ ...this.options, ref: currentRef }), oid => { signal?.throwIfAborted(); return packed.object(oid); })
        : undefined;
      signal?.throwIfAborted();
      if (changes) ({ before, after } = changes);
      else {
        before = await tree(previousRef);
        after = previousRef === currentRef ? before : await tree(currentRef);
      }
    }
    signal?.throwIfAborted();
    const paths = filepath ? [filepath] : [...new Set([...before.keys(), ...after.keys()])];
    return paths.flatMap(path => {
      const previous = before.get(path), current = after.get(path);
      if (this.protected(path) || (!previous && !current)) return [];
      const previousOid = previous?.oid ?? null, currentOid = current?.oid ?? null;
      const kind = !current ? '删除' : !previous ? '新增' : previousOid !== currentOid ? '修改'
        : previous.mode !== current.mode ? '文件模式变更' : '内容相同';
      if (!filepath && kind === '内容相同') return [];
      return [{ path, previousOid, currentOid, kind }];
    });
  }
  async attachment(bytes: Uint8Array, path?: string): Promise<Uint8Array> {
    return this.exclusive(async () => {
      const previousStatus = this.status;
      try { return await this.lfs.smudge(bytes, path); }
      finally { this.status = previousStatus; }
    }, { refreshFiles: false, repository: false });
  }
  async restore(ref: string, path: string, expectedSignature?: string): Promise<void> {
    if (this.settings.parentBinding) throw new Error('请在上级仓库的 Git 客户端恢复此文件');
    await this.exclusive(async () => {
      if (await this.transaction()) throw new Error('请先完成当前同步');
      if (this.protected(path)) throw new Error('无法恢复受保护路径');
      const checkPreview = async () => {
        if (expectedSignature !== undefined && (await this.previewFileState(path)).signature !== expectedSignature) throw new RestoreFileChanged();
      };
      await checkPreview();
      const bytes = await this.blob(ref, path);
      if (bytes === null) throw new Error('这个版本中没有该文件');
      const pointer = parsePointer(bytes); const streamed = this.streamedFiles();
      if (pointer && pointer.size > FILE_CHUNK && streamed) {
        await streamed.recover();
        const desired = await this.lfs.downloadToCache(pointer, path);
        await checkPreview();
        const base = await this.snapshot(); await this.commitSnapshot('恢复历史前保存当前修改');
        const current = await streamed.snapshot(path);
        await checkPreview();
        if (current?.oid !== base[path]) throw new RestoreFileChanged();
        try { await streamed.install(path, current, desired); }
        catch (error) { if (error instanceof FileInstallConflict) throw new RestoreFileChanged(); throw error; }
        this.report('已恢复文件，下次同步会上传这个修改');
        return;
      }
      let desired = await this.lfs.smudge(bytes, path);
      await checkPreview();
      // Save current content before replacing it, so restore itself is recoverable.
      const base = await this.snapshot(); await this.commitSnapshot('恢复历史前保存当前修改');
      if (desired && this.settings.repositoryMode === 'existing' && !parsePointer(bytes!)) desired = await this.existing.working(desired, path);
      const current = await this.storage.adapter.exists(path) ? await this.storage.read(path) : null;
      await checkPreview();
      if ((current === null ? undefined : await hash(current)) !== base[path] || !await this.storage.guardedUpdate(path, current, desired)) {
        throw new RestoreFileChanged();
      }
      this.report('已恢复文件，下次同步会上传这个修改');
    });
  }
}
