import { gitTransferIdleError, gitTransferLimits, nativeGitEnvironment, nativeGitTransfer, observeGitProgress, runSelectedGit, watchGitTransferActivity, type GitBackend } from './native-transfer';
import type { Transfer, TransferProgress } from './transfers';
import { Buffer } from 'buffer';
import { conflictPlan, conflictFingerprint, assembleConflict, type ConflictSide } from './conflicts';
import { Plugin, ItemView, WorkspaceLeaf, Notice, Setting, SettingGroup, Modal, Platform, PluginSettingTab, MarkdownView, TFile, TFolder, setIcon, type TAbstractFile, type Editor, requestUrl } from 'obsidian';
import { NativeHistory } from './native-history';
import { Engine, RestoreFileChanged, defaults, due, protectedPath, exclusionRule, type Settings, type RoutingIgnoreScope, type SyncState, GITDIR, REGULAR_GIT_LIMIT_MIB } from './engine';
import { allowsContentDiff, DEFAULT_DIFF_EXTENSIONS } from './merge';
import { Storage, arrayBuffer, hash as hashBytes, nativeFileIdentity } from './storage';
import createHash from 'sha.js';
import { GitHub, type Repository } from './github';
import { decodeJson, type Request } from './network';
import { parsePointer } from './lfs';
import { Comparison } from './comparison';
import { SyncRecords, normalizeGitDiagnostic, redact, type SyncRecord } from './diagnostics';
import { lineHistory } from './attribution';
import { applyDeviceLayout, buttonLabel } from './ui';
import { diagnostic as formatDiagnostic, language, setLanguage, tr, trf, transferPhaseLabel, type Language } from './i18n';
import { providers, providerFor, remoteConnection, remoteRefs, validBranch, type ProviderId } from './providers';
import { renderRouting } from './routing-ui';
import { Quark, type QuarkAuth, type QuarkLogin } from './quark';
import { CloudSync, DEFAULT_CLOUD_HASH_LIMIT_MIB } from './cloud';
import { QuarkDrive, QUARK_THRESHOLD_MIB } from './quark-drive';
import { OneDriveDrive } from './onedrive-drive';
import { OneDriveResumableUpload } from './onedrive-resume';
import { browserQuarkUpload } from './quark-upload';
import { compileRules, formerSplitTypePreset, priorTypePreset, gitRoutingSignature, routeWithMargin, mayIgnoreGit, migrateRule, presetRules, previousPresetRules, formerPresetRules, legacyPresetRules, sizePresetRules } from './routing';
import { cloudProviders, type CloudProviderId } from './cloud-providers';
import { OneDrive, type OneDriveAuth } from './onedrive';
import { DropboxAuth, type DropboxTokens } from './dropbox-auth';
import { Dropbox, type DropboxConnection } from './dropbox';
import { DropboxDrive } from './dropbox-drive';
import { DropboxResumableUpload } from './dropbox-resume';
import { googleDesktopLogin } from './google-desktop-auth';
import { testWebDavTransfer, verifyWebDavDirectory, webDavAddress } from './jianguoyun';
import { applyPortable, checkSettingsFileSize, exportPortableSettings, parsePortable, portableSettings, readPortable, readPortableResource, settingsFilename } from './portable-settings';
import { GitLabDeviceAuth } from './gitlab-auth';
import { GitLabSession, type GitLabSessionData } from './gitlab-session';
import { gitLabRepositories } from './gitlab-repositories';
import { giteeRepositories } from './gitee-repositories';
import { codeupRepositories, codeupRepository } from './codeup-repositories';
import { NotePriority, unresolvedAttachment } from './priority';
import { checkParentRemote, nativePackThreads, parentNeedsSync, pushParentHandoff, synchronizeParent } from './parent-sync';
import { adoptParentHandoff, requireIdleParentGit, requireParentHandoffPathFree, requireParentRemovalBaseline } from './parent-commit';
import { hostedRemote } from './existing';
import { protectPluginDirectory } from './plugin-exclude';
import { inspectParentRepository, parentConnection, parentGitStorageBytes, parentRepositories } from './parent-repository';
import { desktopAtomicInstall, desktopReadRange, desktopRemoveEmptyDirectory } from './desktop-atomic-install';
import { sharedIgnoreDefaults } from './git-routing-ignore';
import { mobileAttachmentPath } from './mobile-install-guard';
import { ConfigBackup } from './config-backup';
import { ConfigPackage, MAX_CONFIG_PACKAGE_BYTES } from './config-package';
import { rangedDownloads, desktopRanges, type NativeDownloads } from './range-download';
import { desktopLfsUpload } from './lfs-upload';
import { requestBody } from './network';
import { FILE_CHUNK, FileInstallConflict, FileStore } from './file-io';

const VIEW = 'easy-github';
const CONFLICT_VIEW = 'easynotessync-conflicts';
const PLUGIN_NAME = 'EasyNotesSync';
const DEFAULT_ONEDRIVE_CLIENT_ID = '2cec7d0e-2bd3-4d95-b86e-11115f24529e';
const DEFAULT_GOOGLE_CLIENT_ID = '814410695726-l7hu5cc4idr5j5t7ccqniipkvvoo9q4m.apps.googleusercontent.com';
const DEFAULT_DROPBOX_APP_KEY = 'q1kyabvqcyfyg50';
const GITLAB_SESSION_PREFIX = 'easynotessync-gitlab-oauth-v1:';
const send: Request = async (url, method = 'GET', headers = {}, body) => {
  if (new URL(url).protocol !== 'https:') throw new Error('连接地址必须使用 HTTPS');
  const result = await requestUrl({ url, method, headers, body: body instanceof Uint8Array ? requestBody(body) : body, throw: false });
  return { status: result.status, headers: result.headers, body: new Uint8Array(result.arrayBuffer) };
};
interface PluginData { settings: Settings; settingsVersion: number; tokenSecret: string; keySecret: string; publicKey: string;
  pendingPortable?: ReturnType<typeof readPortable>;
  readPortableOnSync?: boolean;
  lastPortableHash?: string;
  previousRegexRules?: unknown;
  previousLocalExclusions?: { rules: string; regex: string };
  language?: Language;
  dismissGitSizeWarning?: boolean;
  historyCleanup?: { binding: string; last: number };
  gitlabClientId?: string;
  googleDriveClientId?: string;
  googleDriveSecret?: string;
  jianguoyunSecret?: string;
  webdavSecret?: string;
  dropboxAppKey?: string;
  dropboxSecret?: string;
  dropboxFolders?: { accountId: string; path: string; name: string }[];
  providerSecrets?: Partial<Record<ProviderId, string>>;
  cloudProvider?: CloudProviderId;
  quark?: { secret: string; accountId?: string; folder?: { fid: string; name: string };
    accountFolders?: { userId: string; folder: { fid: string; name: string } }[]; login?: QuarkLogin };
  onedrive?: { clientId: string; secret: string; accountFolders?: { driveId: string; id: string; name: string }[] } }
type Tab = '同步' | '历史与恢复' | '需要处理' | '传输';
type PageTarget = { tab: Tab; path: string; revision?: string };
type UploadTarget = CloudProviderId | 'lfs';
type BackupDestination = CloudProviderId | 'git' | 'local';
type SettingsSection = '网盘连接' | '连接与仓库' | '自动同步' | '文件与附件' | '配置备份' | '日志';
function rememberGroups(root: HTMLElement, states: Map<string, boolean>) {
  for (const group of root.querySelectorAll<HTMLDetailsElement>('details[data-eg-group]')) {
    const key = group.dataset.egGroup!;
    if (!group.open && key.startsWith('transfer/info/')) states.delete(key);
    else states.set(key, group.open);
  }
}
function disclosure(parent: HTMLElement, key: string, title: string, states: Map<string, boolean>, open = true, literal = false) {
  const group = parent.createEl('details', { cls: 'eg-disclosure', attr: { 'data-eg-group': key } });
  group.open = states.get(key) ?? open;
  group.createEl('summary', { text: literal ? title : tr(title) });
  return group;
}
function date(time: number) { return time ? new Date(time).toLocaleString(language() === 'en' ? 'en' : 'zh-CN') : tr('尚未同步'); }
function fileSizeLabel(bytes: number, decimals = 1) {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1048576) return (bytes / 1024).toFixed(decimals) + ' KiB';
  return (bytes / 1048576).toFixed(decimals) + ' MiB';
}
function showRecordDetail(row: HTMLElement, record: SyncRecord) {
  const context = [record.trigger && tr(record.trigger === 'manual' ? '手动同步' : '自动同步'), record.operation && tr(record.operation), record.path].filter(Boolean);
  if (record.finishedAt > record.startedAt && record.result !== 'running') {
    const seconds = (record.finishedAt - record.startedAt) / 1000;
    context.push(trf`耗时 ${Number(seconds.toFixed(1))} 秒`);
  }
  if (context.length) row.createEl('p', { cls: 'eg-muted', text: context.join(' · ') });
  row.createEl('p', { text: formatDiagnostic(record.message) });
}
function displayConnection(value: string) {
  return value.startsWith('夸克 / ') ? `${tr('夸克')} / ${value.slice('夸克 / '.length)}` : tr(value);
}

// Language changes rebuild the interface. Keep in-progress form input in memory,
// including credentials that have not yet been submitted, without saving it.
function captureDrafts(root: HTMLElement) {
  const selector = 'input:not([type]), input[type="text"], input[type="search"], input[type="password"], input[type="number"], input[type="url"], input[type="email"], textarea';
  const fields = Array.from(root.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(selector));
  const group = (field: Element) => field.closest<HTMLElement>('[data-eg-group]')?.dataset.egGroup ?? '';
  const drafts = fields.map(field => ({ tag: field.tagName, type: field.type, group: group(field), value: field.value }));
  return (target = root) => {
    const next = Array.from(target.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(selector));
    // Do not apply a draft to a different form if an async render changed it.
    if (next.length !== drafts.length || next.some((field, i) => field.tagName !== drafts[i].tag || field.type !== drafts[i].type || group(field) !== drafts[i].group)) return;
    next.forEach((field, i) => {
      if (field.value === drafts[i].value) return;
      field.value = drafts[i].value;
      field.dispatchEvent(new field.ownerDocument.defaultView!.Event('input', { bubbles: true }));
    });
  };
}

export default class EasyGitHub extends Plugin {
  get refreshIntervalSeconds() {
    const value = this.data.settings.refreshIntervalSeconds;
    return typeof value === 'number' && Number.isFinite(value) && value >= 0.1 && value <= 60 ? value : 1;
  }
  get retryDelayMinutes() {
    const value = this.data.settings.retryDelayMinutes;
    return Number.isInteger(value) && value! >= 1 && value! <= 1440 ? value! : 3;
  }
  readonly manualUploads = new Map<string, { size: number; mtime: number }>();
  private storageChunkLimit() {
    const { storageChunkEnabled, storageChunkMB } = this.data.settings;
    return storageChunkEnabled === false ? undefined : this.chunkMiB(storageChunkMB, 50);
  }

  chunkMiB(value: number | undefined, fallback: number) {
    return Number.isInteger(value) && value! >= 1 && value! <= 100 ? value! : fallback;
  }

  quarkChunkSettings = () => {
    const local = this.chunkMiB(this.data.settings.quarkChunkThresholdMB, QUARK_THRESHOLD_MIB);
    const bytes = Math.min(local, this.storageChunkLimit() ?? local, 50) * 1048576;
    return { enabled: this.data.settings.quarkChunkEnabled !== false, threshold: bytes, partSize: bytes };
  };

  uploadDestination(target: UploadTarget) {
    if (target === 'lfs') {
      if (Platform.isMobile) return '';
      if (!this.data.settings.repository || !this.token) return '';
      try { return remoteConnection(this.data.settings).username ? `${this.provider.name} · Git LFS` : ''; }
      catch { return ''; }
    }
    if (target === 'quark') {
      const auth = this.quarkAuth;
      const binding = this.data.quark;
      return auth && binding?.folder && (!binding.accountId || binding.accountId === auth.userId) ? `夸克 / ${binding.folder.name}` : '';
    }
    if (target === 'dropbox') {
      const auth = this.dropboxAuth; const folder = this.data.dropboxFolders?.find(item => item.accountId === auth?.accountId);
      return auth && folder ? `Dropbox / ${folder.name}` : '';
    }
    const auth = this.onedriveAuth;
    const folder = this.data.onedrive?.accountFolders?.find(item => item.driveId === auth?.driveId);
    return auth && folder ? `OneDrive / ${folder.name}` : '';
  }

  manualUploadConnection(target: UploadTarget) {
    const connection = target === 'quark' ? [this.quarkAuth?.userId, this.quarkAuth?.deviceId, this.data.quark?.folder?.fid]
      : target === 'onedrive' ? [this.onedriveAuth?.driveId, this.onedriveAuth?.clientId, this.data.onedrive?.accountFolders?.find(item => item.driveId === this.onedriveAuth?.driveId)?.id]
      : target === 'dropbox' ? [this.dropboxAuth?.accountId, this.dropboxAuth?.appKey, this.data.dropboxFolders?.find(item => item.accountId === this.dropboxAuth?.accountId)?.path]
      : [remoteConnection(this.data.settings).url];
    return JSON.stringify([target, ...connection]);
  }
  manualUploadConnectionId(connection: string) {
    return createHash('sha256').update(new TextEncoder().encode(connection)).digest('hex');
  }

  async ignoredUploadFiles(paths?: readonly string[], signal?: AbortSignal) {
    return this.engine.routingPreview({ manualOnly: true, paths, signal });
  }

  async setManualPathIgnored(path: string, ignored: boolean) {
    await this.engine.exclusive(async () => {
      const settings = this.data.settings;
      const original = settings.exclude || '';
      const rule = exclusionRule(path);
      const lines = original.split(/\r?\n/);
      if (lines.includes(rule) === ignored) return;
      settings.exclude = ignored ? original.trimEnd() + '\n' + rule + '\n' : lines.filter(line => line !== rule).join('\n');
      try { await this.persist(); } catch (error) { settings.exclude = original; throw error; }
      this.engine.invalidateFile(path);
    }, { repository: false, refreshFiles: false });
  }
  async uploadPending(target: UploadTarget, paths: string[], selectedConnection?: string, onUploaded?: (path: string) => void) {
    if (!paths.length) return;
    if (target === 'lfs' && Platform.isMobile) throw new Error('此移动设备已停用 Git LFS，请在电脑处理或调整规则为不上传');
    const destination = this.uploadDestination(target);
    if (!destination) throw new Error('请先在连接设置中配置上传目标');
    const connection = selectedConnection ?? this.manualUploadConnection(target);
    const check = () => {
      if (this.manualUploadConnection(target) !== connection || !this.uploadDestination(target)) throw new Error('上传目录已变化，请重试');
    };
    const { storage, transfers, lfs } = this.engine;
    await this.engine.exclusive(async () => {
      check();
      const eligible = new Set((await this.ignoredUploadFiles(paths)).map(file => file.path));
      check();
      if (paths.some(path => !eligible.has(path))) throw new Error('手动规则或文件已变化，请刷新列表后重试');
      const files = new FileStore(storage, () => transfers.wait());
      const quark = this.quarkAuth;
      const quarkFolder = this.data.quark?.folder;
      const one = this.onedriveAuth;
      const oneFolder = this.data.onedrive?.accountFolders?.find(item => item.driveId === one?.driveId);
      const dropbox = this.dropboxAuth;
      const dropboxFolder = this.data.dropboxFolders?.find(item => item.accountId === dropbox?.accountId);
      const drive = target === 'quark' && quark && quarkFolder
        ? new QuarkDrive(this.quark, storage, quarkFolder.fid, `${quark.userId}/${quarkFolder.fid}`, () => transfers.wait(), check, this.quarkChunkSettings, Platform.isMobile)
        : target === 'onedrive' && one && oneFolder ? this.makeOneDrive(oneFolder.id, one.driveId, check)
        : target === 'dropbox' && dropbox && dropboxFolder ? this.makeDropbox(dropboxFolder.path, check) : null;
      await transfers.parallel([...new Set(paths)], async path => {
        check();
        if (protectedPath(path) || path.toLowerCase().startsWith(this.app.vault.configDir.toLowerCase() + '/')) {
          throw new Error('无法上传插件配置或内部文件');
        }
        const file = await files.snapshot(path);
        check();
        if (!file) throw new Error(`找不到待上传文件：${path}`);
        if (target === 'lfs') {
          const object = lfs.objectPath(file.oid);
          const cached = await files.snapshot(object);
          if (cached?.oid !== file.oid) {
            const temporary = `${object}.tmp-${crypto.randomUUID()}`;
            try {
              await files.copy(file, temporary);
              if (cached) await storage.remove(object);
              await storage.adapter.rename(temporary, object);
            } finally { await storage.remove(temporary); }
          }
          check();
          await lfs.upload([file], path);
        } else if (drive) {
          check();
          await transfers.run(destination, path, file.size, async progress => {
            const source = await files.source(file);
            try { await drive.uploadFile(`manual/${file.oid}/${path}`, source, progress); check(); }
            finally { await source.close(); }
          }, { manual: true, channel: 'cloud', connectionId: this.manualUploadConnectionId(connection), manualSourceMtime: file.identity.mtime });
        } else throw new Error('上传目标未连接');
        check();
        this.manualUploads.set(JSON.stringify([connection, path]), { size: file.size, mtime: file.identity.mtime });
        onUploaded?.(path);
      }, target === 'lfs' ? 1 : transfers.concurrency);
    }, { repository: false, refreshFiles: false });
  }

  makeDropbox(root: string, check: () => void) {
    const request: Request = (...args) => this.engine.transfers.request(send, ...args);
    return new DropboxDrive(new Dropbox(request, () => this.dropboxAuth, () => this.prepareDropbox()), this.engine.storage,
      new DropboxResumableUpload(request, this.app.secretStorage), request, () => this.prepareDropbox(), check,
      () => this.engine.transfers.wait(), root, read => this.engine.transfers.network(read));
  }
  makeOneDrive(folder: string, driveId: string, check: () => void) {
    const uploadRequest: Request = async (url, method, headers, body) => {
      if (method !== 'PUT') return this.engine.transfers.request(send, url, method, headers, body);
      if (!(body instanceof Uint8Array)) throw new Error('OneDrive 分片内容无效');
      const requestHeaders = new Headers(headers);
      requestHeaders.delete('Content-Length');
      return this.engine.transfers.network(async () => {
        const result = await fetch(url, { method, headers: requestHeaders, body: requestBody(body),
          credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(120_000) });
        return { status: result.status, headers: Object.fromEntries(result.headers.entries()),
          body: new Uint8Array(await result.arrayBuffer()) };
      });
    };
    const uploader = new OneDriveResumableUpload(uploadRequest, this.app.secretStorage,
      (parent, file) => this.onedrive.createUploadSession(parent, file),
      () => (this.storageChunkLimit() ?? 0) * 1048576 || undefined);
    const requireHttps = (window as unknown as { require?: (name: string) => typeof import('node:https') }).require;
    const capacitor = (window as unknown as { Capacitor?: { Plugins?: { Filesystem?: NativeDownloads } } }).Capacitor;
    const ranges = (size: number): Request => {
      const request = requireHttps && !Platform.isMobile
        ? desktopRanges(requireHttps('https'), size)
        : rangedDownloads(size, capacitor?.Plugins?.Filesystem);
      return (...args) => this.engine.transfers.request(request, ...args);
    };
    return new OneDriveDrive(this.onedrive, this.engine.storage, folder, driveId, uploader, ranges,
      () => this.engine.transfers.wait(), check, operation => this.engine.transfers.network(operation));
  }
  data!: PluginData;
  engine!: Engine;
  github!: GitHub;
  quark!: Quark;
  onedrive!: OneDrive;
  private onedriveAbort?: AbortController;
  private quarkLoginAbort?: AbortController;
  private dropboxAbort?: AbortController;
  private googleLoginModal?: Modal;
  private googleLoginPending = false;
  private dropboxWrites: Promise<void> = Promise.resolve();
  private dropboxRefresh?: Promise<DropboxConnection>;
  private onedriveWrites: Promise<void> = Promise.resolve();
  private quarkWrites: Promise<void> = Promise.resolve();
  private settingsWrites: Promise<void> = Promise.resolve();
  cloud?: CloudSync;
  private cloudIdentity?: string;
  private cloudSetup: Promise<void> = Promise.resolve();
  records!: SyncRecords;
  recordError = '';
  retryAfter = 0;
  private statusElement!: HTMLElement;
  private stopped = false;
  settingsTab!: SettingsTab;
  private loginAbort?: AbortController;
  private gitlabAbort?: AbortController;
  gitlabDevice!: GitLabDeviceAuth;
  private gitlabSession!: GitLabSession;
  private activeRecordId = '';
  async visibleRecords(refresh = false) {
    if (refresh && this.records.hasPendingRecords) {
      try { await this.records.retryPending(); this.recordError = ''; }
      catch (error) { this.recordError = message(error); }
    }
    const records = await this.records.previewRecords(refresh);
    return records.map(record => record.id === this.activeRecordId && record.result === 'running' && this.engine.running
      ? { ...record, phase: this.engine.phase, message: rawMessage(this.engine.status, this.credentials()) } : record);
  }
  private currentSync?: Promise<void>;
  diagnosticJson(records: SyncRecord[]) {
    const credentials = this.credentials();
    return JSON.stringify(records, (_key, value) => typeof value === 'string' ? redact(value, credentials) : value, 2);
  }
  private openingConflictDocument?: Promise<void>;
  private initialPages = new WeakMap<WorkspaceLeaf, PageTarget>();
  private restoringViews?: Promise<void>;
  refreshConflictSummary() {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW)) {
      if (leaf.view instanceof SyncView && leaf.view.tab === '同步') leaf.view.refreshFiles();
    }
  }
  private openViews() {
    return [...this.app.workspace.getLeavesOfType(VIEW), ...this.app.workspace.getLeavesOfType(CONFLICT_VIEW)];
  }
  get syncing() { return Boolean(this.currentSync); }
  private updateSyncControls() {
    this.settingsTab?.updateStatus();
    for (const leaf of this.openViews()) {
      if (leaf.view instanceof SyncView) leaf.view.updateSyncControls();
    }
  }
  prechecking = false;
  precheckStatus = '正在检查更新';
  private showPrecheckStep(status: string) {
    this.precheckStatus = status;
    this.updateSyncControls();
  }
  private queuedManualSync?: Promise<void>;
  private filePickers = new Set<Modal>();
  private refreshTimer?: number;
  private ignoreTimer?: number;
  private ignorePaths = new Set<string>();
  private lastAutoCheck = 0;
  private autoChecking = false;
  private notePriority = new NotePriority(path => {
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) return [];
    const cache = this.app.metadataCache.getFileCache(file);
    return [...cache?.embeds ?? [], ...cache?.links ?? []].flatMap<string | { exact: string; suffix?: string }>(link => {
      const target = this.app.metadataCache.getFirstLinkpathDest(link.link, path);
      if (target) return target.extension.toLowerCase() !== 'md' ? [target.path] : [];
      const missing = unresolvedAttachment(path, link.link);
      return missing ? [missing] : [];
    });
  }, callback => window.setTimeout(callback, 10000), timer => window.clearTimeout(timer as number));
  get provider() { return providerFor(this.data.settings); }
  get tokenSecret() { return this.provider.id === 'github' ? this.data.tokenSecret : this.data.providerSecrets?.[this.provider.id]; }
  get token() {
    const raw = this.tokenSecret ? this.app.secretStorage.getSecret(this.tokenSecret) ?? '' : '';
    return this.provider.id === 'gitlab' && raw.startsWith(GITLAB_SESSION_PREFIX) ? this.gitlabCredential(raw)?.accessToken ?? '' : raw;
  }
  private gitlabCredential(raw: string): GitLabSessionData | null {
    if (!raw.startsWith(GITLAB_SESSION_PREFIX)) return null;
    try {
      const value = JSON.parse(raw.slice(GITLAB_SESSION_PREFIX.length)) as GitLabSessionData;
      if (!value || typeof value.clientId !== 'string' || !value.clientId || typeof value.accessToken !== 'string' || !value.accessToken
        || !Number.isSafeInteger(value.expiresAt) || value.expiresAt <= 0
        || value.refreshToken !== undefined && (typeof value.refreshToken !== 'string' || !value.refreshToken)
        || value.refreshPending !== undefined && typeof value.refreshPending !== 'boolean') return null;
      return value;
    } catch { return null; }
  }
  private gitlabCurrent() {
    const key = this.data.providerSecrets?.gitlab;
    return key ? this.gitlabCredential(this.app.secretStorage.getSecret(key) ?? '') : null;
  }
  private async prepareGitAuth() {
    if (this.provider.id !== 'gitlab') return;
    const key = this.data.providerSecrets?.gitlab;
    const raw = key ? this.app.secretStorage.getSecret(key) ?? '' : '';
    if (!raw.startsWith(GITLAB_SESSION_PREFIX)) return;
    await this.gitlabSession.token();
  }
  get quarkAuth(): QuarkAuth | null {
    try { const value = this.data.quark && this.app.secretStorage.getSecret(this.data.quark.secret); return value ? JSON.parse(value) : null; }
    catch { return null; }
  }
  get onedriveAuth(): OneDriveAuth | null {
    try {
      const value = this.data.onedrive && this.app.secretStorage.getSecret(this.data.onedrive.secret);
      return value ? JSON.parse(value) : null;
    } catch { return null; }
  }
  get dropboxAuth(): (DropboxTokens & { appKey: string }) | null {
    try {
      const value = this.data.dropboxSecret && this.app.secretStorage.getSecret(this.data.dropboxSecret);
      return value ? JSON.parse(value) : null;
    } catch { return null; }
  }
  get googleDriveAuth(): { accessToken: string; refreshToken: string; expiresAt: number; clientId: string } | null {
    try { const value = this.data.googleDriveSecret && this.app.secretStorage.getSecret(this.data.googleDriveSecret); return value ? JSON.parse(value) : null; }
    catch { return null; }
  }
  get jianguoyunAuth(): { account: string; password: string } | null {
    try { const value = this.data.jianguoyunSecret && this.app.secretStorage.getSecret(this.data.jianguoyunSecret); return value ? JSON.parse(value) : null; }
    catch { return null; }
  }
  async loginJianguoyun() {
    const modal = new Modal(this.app); modal.titleEl.setText(tr('连接坚果云'));
    modal.contentEl.createEl('p', { text: tr('请填写坚果云账号和第三方应用密码。当前仅验证连接，同步功能尚未开放。') });
    let account = '', password = '', closed = false, pending = false;
    new Setting(modal.contentEl).setName(tr('坚果云账号')).addText(text => text.onChange(value => { account = value.trim(); }));
    new Setting(modal.contentEl).setName(tr('第三方应用密码')).addText(text => { text.inputEl.type = 'password'; text.onChange(value => { password = value; }); });
    const status = modal.contentEl.createEl('p', { attr: { role: 'status' } });
    button(modal.contentEl, '打开应用密码设置', async () => { window.open('https://www.jianguoyun.com/d/home#account'); });
    button(modal.contentEl, '连接', async () => {
      if (pending) return; pending = true; status.setText(tr('正在验证…'));
      try {
        const candidate = { account, password };
        if (!candidate.account || !candidate.password || /[:\r\n]/.test(candidate.account) || /[\r\n]/.test(candidate.password))
          throw new Error('请填写坚果云账号和第三方应用密码');
        await verifyWebDavDirectory(send, 'https://dav.jianguoyun.com/dav/', candidate.account, candidate.password);
        if (closed || this.stopped) return;
        if (account !== candidate.account || password !== candidate.password) { status.setText(tr('配置已变化，请重新检查连接')); return; }
        await this.app.secretStorage.setSecret(this.data.jianguoyunSecret!, JSON.stringify(candidate));
        if (closed || this.stopped) { await this.app.secretStorage.setSecret(this.data.jianguoyunSecret!, ''); return; }
        modal.close(); await this.settingsTab.render(); new Notice(tr('坚果云连接成功；文件同步尚未开放'));
      } catch (error) { if (!closed) status.setText(message(error)); } finally { pending = false; }
    }, true);
    button(modal.contentEl, '取消', async () => modal.close());
    modal.onClose = () => { closed = true; password = ''; }; modal.open();
  }
  async loginGoogleDesktop() {
    if (this.googleLoginModal || this.googleLoginPending || this.googleDriveAuth) return;
    const native = (window as unknown as { require?: (name: string) => unknown }).require;
    if (Platform.isMobile || !native) throw new Error(tr('Google Drive 桌面登录仅在电脑上可用'));
    const clientId = this.data.googleDriveClientId?.trim() ?? '';
    const controller = new AbortController();
    const modal = new Modal(this.app); modal.titleEl.setText(tr('登录 Google Drive'));
    modal.contentEl.createEl('p', { text: tr('请在浏览器完成授权，完成后返回 Obsidian。') });
    const status = modal.contentEl.createEl('p', { text: tr('等待授权…'), attr: { role: 'status' } });
    button(modal.contentEl, '取消', async () => modal.close());
    this.googleLoginModal = modal; this.googleLoginPending = true;
    modal.onClose = () => { controller.abort(); this.googleLoginModal = undefined; }; modal.open();
    try {
      const tokens = await googleDesktopLogin(clientId, send, native('http') as typeof import('node:http'), url => window.open(url), controller.signal);
      const result = await send('https://www.googleapis.com/drive/v3/about?fields=user(displayName)', 'GET', { Authorization: `Bearer ${tokens.accessToken}` });
      controller.signal.throwIfAborted();
      if (result.status !== 200) throw new Error(`Google Drive 访问检查失败（${result.status}）`);
      if (this.data.googleDriveClientId?.trim() !== clientId || this.stopped) throw new Error(tr('登录配置已变化，请重新登录'));
      await this.app.secretStorage.setSecret(this.data.googleDriveSecret!, JSON.stringify(tokens));
      if (controller.signal.aborted || this.stopped) { await this.app.secretStorage.setSecret(this.data.googleDriveSecret!, ''); return; }
      modal.close(); await this.settingsTab.render(); new Notice(tr('Google Drive 已授权；文件同步尚未开放'));
    } catch (error) { if (!controller.signal.aborted) { status.setText(message(error)); status.addClass('eg-error'); } }
    finally { this.googleLoginPending = false; }
  }
  private credentials(): string[] {
    const keys = [this.data.tokenSecret, this.data.keySecret, ...Object.values(this.data.providerSecrets ?? {})];
    const gitAndKeys = keys.map(key => key ? this.app.secretStorage.getSecret(key) ?? '' : '');
    const quark = this.quarkAuth; const one = this.onedriveAuth; const gitlab = this.gitlabCurrent();
    const dropbox = this.dropboxAuth; const google = this.googleDriveAuth; const nutstore = this.jianguoyunAuth;
    let webdavPassword = ''; try { webdavPassword = JSON.parse(this.app.secretStorage.getSecret(this.data.webdavSecret!) || '{}').password || ''; } catch {}
    return [...gitAndKeys, gitlab?.accessToken ?? '', gitlab?.refreshToken ?? '', quark?.accessToken ?? '', quark?.refreshToken ?? '', one?.accessToken ?? '', one?.refreshToken ?? '', dropbox?.accessToken ?? '', dropbox?.refreshToken ?? '', google?.accessToken ?? '', google?.refreshToken ?? '', nutstore?.password ?? '', webdavPassword].filter(Boolean);
  }
  async loginOneDrive() {
    if (this.data.cloudProvider !== 'onedrive') throw new Error(tr('请先在网盘平台中选择 OneDrive'));
    this.onedriveAbort?.abort();
    const controller = new AbortController(); this.onedriveAbort = controller;
    let status: HTMLElement | undefined;
    try {
      const login = await this.onedrive.begin(this.data.onedrive!.clientId);
      if (controller.signal.aborted || this.stopped || this.data.cloudProvider !== 'onedrive') return;
      const modal = new Modal(this.app); modal.titleEl.setText(tr('登录 OneDrive'));
      modal.modalEl.addClass('easy-github', 'eg-modal');
      modal.contentEl.createEl('p', { text: tr('复制登录码，在微软页面确认。') });
      modal.contentEl.createEl('code', { text: login.userCode });
      button(modal.contentEl, '复制登录码', async () => navigator.clipboard.writeText(login.userCode));
      button(modal.contentEl, '打开微软登录', async () => { window.open(login.verificationUri); });
      status = modal.contentEl.createEl('p', { text: tr('等待浏览器授权…'), cls: 'eg-muted', attr: { role: 'status' } });
      button(modal.contentEl, '取消', async () => modal.close());
      this.openCloudLoginModal(modal, controller, () => {
        if (this.onedriveAbort === controller) this.onedriveAbort = undefined;
      });
      await this.onedrive.finish(login, controller.signal);
      if (controller.signal.aborted || this.stopped) return;
      modal.close();
      await this.setupCloud();
      if (this.stopped || this.data.cloudProvider !== 'onedrive' || !this.onedriveAuth) return;
      await this.settingsTab.render();
      new Notice(tr('OneDrive 已登录'));
    } catch (error) {
      if (controller.signal.aborted || this.stopped) return;
      if (!status) throw error;
      status.setText(message(error)); status.addClass('eg-error');
    } finally {
      if (!status && this.onedriveAbort === controller) this.onedriveAbort = undefined;
    }
  }
  async disconnectOneDrive() {
    this.onedriveAbort?.abort();
    await this.writeOneDrive(async () => { await this.app.secretStorage.setSecret(this.data.onedrive!.secret, ''); });
    await this.setupCloud();
  }
  cancelCloudLogin(provider: CloudProviderId) {
    if (provider === 'quark') this.quarkLoginAbort?.abort();
    if (provider === 'onedrive') this.onedriveAbort?.abort();
    if (provider === 'dropbox') this.dropboxAbort?.abort();
  }
  private openCloudLoginModal(modal: Modal, controller: AbortController, onClose: () => void) {
    const close = () => modal.close();
    controller.signal.addEventListener('abort', close, { once: true });
    modal.onClose = () => {
      controller.signal.removeEventListener('abort', close);
      controller.abort();
      onClose();
    };
    modal.open();
  }
  startQuarkLogin() {
    if (this.stopped || (this.data.cloudProvider ?? 'quark') !== 'quark') throw new Error('网盘连接已变化，请重试');
    this.quarkLoginAbort?.abort();
    return this.quarkLoginAbort = new AbortController();
  }
  private async writeDropbox(operation: () => Promise<void>) {
    const task = this.dropboxWrites.then(operation); this.dropboxWrites = task.catch(() => {}); await task;
  }
  async loginDropbox() {
    if (this.data.cloudProvider !== 'dropbox') throw new Error(tr('请先在网盘平台中选择 Dropbox'));
    this.dropboxAbort?.abort();
    const controller = new AbortController(); this.dropboxAbort = controller;
    const appKey = this.data.dropboxAppKey?.trim() ?? '';
    const current = () => !controller.signal.aborted && !this.stopped && this.data.cloudProvider === 'dropbox' && this.data.dropboxAppKey?.trim() === appKey;
    const client = new DropboxAuth(send); const login = await client.begin(appKey);
    if (!current()) return;
    const modal = new Modal(this.app); modal.titleEl.setText(tr('登录 Dropbox')); modal.modalEl.addClass('easy-github', 'eg-modal');
    modal.contentEl.createEl('p', { text: tr('在浏览器授权后，复制授权码并粘贴到这里。') });
    button(modal.contentEl, '打开 Dropbox 登录', async () => { window.open(login.url); });
    let code = '';
    new Setting(modal.contentEl).setName(tr('授权码')).addText(text => {
      text.inputEl.type = 'password'; text.inputEl.setAttribute('aria-label', tr('Dropbox 授权码'));
      text.onChange(value => { code = value; });
    });
    const status = modal.contentEl.createEl('p', { cls: 'eg-muted', attr: { role: 'status' } });
    button(modal.contentEl, '确认授权', async () => {
      try {
        const tokens = await client.finish(login, code, controller.signal); code = '';
        const candidate: DropboxConnection = { ...tokens, appKey };
        await new Dropbox(send, () => candidate, async () => candidate).account();
        controller.signal.throwIfAborted();
        await this.writeDropbox(async () => {
          controller.signal.throwIfAborted();
          if (!current()) throw new Error('Dropbox 应用配置已变化，请重新登录');
          const key = this.data.dropboxSecret!; const previous = this.app.secretStorage.getSecret(key) ?? '';
          await this.app.secretStorage.setSecret(key, JSON.stringify({ ...tokens, appKey }));
          if (!current()) {
            await this.app.secretStorage.setSecret(key, previous); throw new Error('Dropbox 登录已取消');
          }
        });
        modal.close();
        await this.setupCloud();
        if (this.stopped || this.data.cloudProvider !== 'dropbox' || this.dropboxAuth?.accountId !== tokens.accountId) return;
        await this.settingsTab.render();
        new Notice(tr('Dropbox 已授权'));
      } catch { if (!controller.signal.aborted && !this.stopped) { status.setText(tr('Dropbox 授权失败，请检查后重试')); status.addClass('eg-error'); } }
    }, true);
    button(modal.contentEl, '取消', async () => modal.close());
    this.openCloudLoginModal(modal, controller, () => {
      code = '';
      if (this.dropboxAbort === controller) this.dropboxAbort = undefined;
    });
  }
  async disconnectDropbox() {
    this.dropboxAbort?.abort();
    await this.writeDropbox(async () => { await this.app.secretStorage.setSecret(this.data.dropboxSecret!, ''); });
    await this.setupCloud();
  }
  async prepareDropbox(): Promise<DropboxConnection> {
    if (this.dropboxRefresh) return this.dropboxRefresh;
    const current = this.dropboxAuth;
    if (!current || current.appKey !== this.data.dropboxAppKey?.trim()) throw new Error('请先登录 Dropbox');
    if (current.expiresAt > Date.now() + 60000) return { ...current };
    const before = { ...current }; const controller = new AbortController();
    const task = (async () => {
      const refreshed = await new DropboxAuth(send).refresh(before.appKey, before, controller.signal);
      await this.writeDropbox(async () => {
        const live = this.dropboxAuth;
        if (this.stopped || !live || this.data.dropboxAppKey?.trim() !== before.appKey || live.appKey !== before.appKey
          || live.accountId !== before.accountId || live.accessToken !== before.accessToken || live.refreshToken !== before.refreshToken)
          throw new Error('Dropbox 连接已变化，请重新操作');
        const key = this.data.dropboxSecret!, previous = this.app.secretStorage.getSecret(key) ?? '';
        await this.app.secretStorage.setSecret(key, JSON.stringify({ ...refreshed, appKey: before.appKey }));
        if (this.stopped || this.data.dropboxAppKey?.trim() !== before.appKey) {
          await this.app.secretStorage.setSecret(key, previous); throw new Error('Dropbox 连接已变化，请重新操作');
        }
      });
      return { ...refreshed, appKey: before.appKey };
    })();
    this.dropboxRefresh = task;
    try { return await task; } finally { if (this.dropboxRefresh === task) this.dropboxRefresh = undefined; }
  }
  private async writeOneDrive(operation: () => Promise<void>) {
    const task = this.onedriveWrites.then(operation);
    this.onedriveWrites = task.catch(() => {});
    await task;
  }
  async writeQuark(operation: () => Promise<void>) {
    const task = this.quarkWrites.then(operation);
    this.quarkWrites = task.catch(() => {});
    await task;
  }
  setupCloud() {
    const task = this.cloudSetup.then(() => this.loadCloudConnection());
    this.cloudSetup = task.catch(() => {});
    return task;
  }
  private async loadCloudConnection() {
    this.engine.cloudEnabled = false; this.cloud = undefined; this.cloudIdentity = undefined;
    this.engine.cloudOwnershipError = '';
    const readFailure = '网盘文件归属记录读取失败，请先恢复记录后同步：';
    let failurePrefix = readFailure;
    try {
      const owned = await this.engine.storage.json<string[]>('.easy-github/cloud-owned.json') ?? [];
      if (!Array.isArray(owned) || owned.some(path => typeof path !== 'string')) throw new Error('网盘文件归属记录格式有误');
      this.engine.cloudOwned = new Set(owned);
      failurePrefix = '';
      let connection: CloudSync, connectionId: string, checkCurrent: () => void;
      if (this.data.cloudProvider === 'dropbox') {
        const account = this.dropboxAuth;
        const selected = this.data.dropboxFolders?.find(item => item.accountId === account?.accountId);
        if (!account || !selected) return;
        const root = selected.path;
        const identity = await hashBytes(new TextEncoder().encode(JSON.stringify(['dropbox', account.accountId, root])));
        const assertConnection = () => {
          const current = this.dropboxAuth;
          const currentFolder = this.data.dropboxFolders?.find(item => item.accountId === current?.accountId);
          if (this.data.cloudProvider !== 'dropbox' || !current || current.accountId !== account.accountId || current.appKey !== account.appKey || currentFolder?.path !== root) throw new Error('Dropbox 连接或目录已变化，请重试');
        };
        const drive = this.makeDropbox(root, assertConnection);
        checkCurrent = assertConnection; connectionId = identity;
        connection = new CloudSync(this.engine.storage, drive, `.easy-github/cloud/${identity}.json`,
          () => this.engine.cloudCandidates(), this.engine.transfers, `Dropbox / ${selected.name}`, identity,
          path => path.toLowerCase() === this.app.vault.configDir.toLowerCase() || path.toLowerCase().startsWith(this.app.vault.configDir.toLowerCase() + '/'),
          this.pluginDirectory);
      } else if (this.data.cloudProvider === 'onedrive') {
        const one = this.onedriveAuth;
        const selected = this.data.onedrive?.accountFolders?.find(item => item.driveId === one?.driveId);
        if (!one || !selected) return;
        const folderId = selected.id; const folderName = selected.name;
        const identity = await hashBytes(new TextEncoder().encode(JSON.stringify(['onedrive', one.driveId, folderId])));
        const assertConnection = () => {
          const current = this.onedriveAuth;
          const currentFolder = this.data.onedrive?.accountFolders?.find(item => item.driveId === current?.driveId);
          if (this.data.cloudProvider !== 'onedrive' || !current || current.clientId !== one.clientId
            || current.driveId !== one.driveId || currentFolder?.id !== folderId) throw new Error('网盘连接已变化，请重试');
        };
        checkCurrent = assertConnection; connectionId = identity;
        connection = new CloudSync(this.engine.storage, this.makeOneDrive(folderId, one.driveId, assertConnection),
          `.easy-github/cloud/${identity}.json`, () => this.engine.cloudCandidates(), this.engine.transfers,
          `OneDrive / ${folderName}`, identity,
          path => path.toLowerCase() === this.app.vault.configDir.toLowerCase() || path.toLowerCase().startsWith(this.app.vault.configDir.toLowerCase() + '/'),
          this.pluginDirectory);
      } else {
        const auth = this.quarkAuth; const folder = this.data.quark?.folder;
        if (!auth || !folder) return;
        if (this.data.quark?.accountId && this.data.quark.accountId !== auth.userId) throw new Error('授权账号与同步目录所属账号不一致');
        const identity = await hashBytes(new TextEncoder().encode(`${auth.userId}/${folder.fid}`));
        connectionId = identity;
        const assertConnection = () => {
          const current = this.quarkAuth;
          if ((this.data.cloudProvider ?? 'quark') !== 'quark' || !current || current.userId !== auth.userId || current.deviceId !== auth.deviceId
            || this.data.quark?.folder?.fid !== folder.fid) throw new Error('网盘连接已变化，请重试');
        };
        checkCurrent = assertConnection;
        connection = new CloudSync(this.engine.storage, new QuarkDrive(this.quark, this.engine.storage, folder.fid, identity, () => this.engine.transfers.wait(), assertConnection,
          this.quarkChunkSettings, Platform.isMobile),
          `.easy-github/cloud/${identity}.json`, () => this.engine.cloudCandidates(), this.engine.transfers, `夸克 / ${folder.name}`, identity,
          path => path.toLowerCase() === this.app.vault.configDir.toLowerCase() || path.toLowerCase().startsWith(this.app.vault.configDir.toLowerCase() + '/'),
            this.pluginDirectory);
      }
      checkCurrent();
      failurePrefix = readFailure;
      let ownershipChanged = false;
      for (const path of await connection.ownedPaths()) {
        if (!this.engine.cloudOwned.has(path)) ownershipChanged = true;
        this.engine.cloudOwned.add(path);
      }
      if (ownershipChanged) {
        failurePrefix = '网盘文件归属记录保存失败，请检查本地存储后重试：';
        await this.engine.storage.atomicJson('.easy-github/cloud-owned.json', [...this.engine.cloudOwned]);
      }
      failurePrefix = '';
      checkCurrent();
      let lastRules: typeof this.data.settings.storageRules, compiled = compileRules([]);
      connection.skipLocalBySize = (path, size) => {
        const rules = this.data.settings.storageRules;
        if (rules !== lastRules) { compiled = compileRules(rules ?? []); lastRules = rules; }
        const channel = routeWithMargin(path, size, compiled, 'cloud', this.data.settings.routingMarginMB ?? 10)?.channel;
        return channel === 'manual' || channel === 'ignore' || channel === undefined && compiled.length > 0;
      };
      connection.priority = this.notePriority;
      connection.verifyEarlyGitHandoff = (path, oid, commit) => this.engine.verifyCloudGitHandoff(path, oid, commit);
      connection.verifyLargeChanges = () => this.data.settings.verifyLargeCloudChanges === true;
      connection.allowsContentDiff = path => allowsContentDiff(path, this.data.settings.diffExtensions);
      connection.hashLimitMiB = () => this.cloudHashLimitMiB;
      this.cloud = connection; this.cloudIdentity = connectionId; this.engine.cloudEnabled = true;
    } catch (error) {
      this.engine.cloudOwnershipError = failurePrefix + rawMessage(error);
      this.engine.cloudEnabled = false; this.cloud = undefined;
    }
  }
  get cloudHashLimitMiB() {
    const value = this.data.settings.cloudHashLimitMiB;
    return value !== undefined && Number.isSafeInteger(value) && value >= 1 && value <= 100000
      ? value : DEFAULT_CLOUD_HASH_LIMIT_MIB;
  }
  async configBackupDialog(mode: 'upload' | 'restore', destination: BackupDestination = 'quark', input?: File) {
    if (this.syncing || this.engine.running) throw new Error('请等待当前任务结束');
    const directory = this.app.vault.configDir;
    const { storage, transfers } = this.engine;
    const repository = this.data.settings.repository;
    const githubToken = destination === 'git' ? this.github.token() : '';
    const readGit = () => {
      if (this.provider.id !== 'github' || !repository || this.data.settings.repository !== repository) throw new Error('请连接私有 GitHub 仓库');
      if (this.github.token() !== githubToken) throw new Error(tr('GitHub 连接已变化，请重新打开配置备份。'));
    };
    let backup: ConfigBackup;
    const packageBackup = (pack: ConfigPackage) =>
      new ConfigBackup(storage, pack, transfers, destination === 'git' ? 'GitHub / 配置备份' : '本地', directory);
    if (destination === 'local' || destination === 'git') {
      if (destination === 'git') readGit();
      if (input && input.size > MAX_CONFIG_PACKAGE_BYTES) throw new Error('配置包过大');
      if (mode === 'restore' && destination === 'local' && !input) throw new Error('请选择配置包');
    } else if (destination === 'dropbox') {
      const auth = this.dropboxAuth; const folder = this.data.dropboxFolders?.find(item => item.accountId === auth?.accountId);
      if (!auth || !folder) throw new Error('请先选择 Dropbox 目录');
      const check = () => { if (this.dropboxAuth?.accountId !== auth.accountId || this.dropboxAuth?.appKey !== auth.appKey || this.data.dropboxFolders?.find(item => item.accountId === auth.accountId)?.path !== folder.path) throw new Error('Dropbox 连接已变化'); };
      const identity = await hashBytes(new TextEncoder().encode(JSON.stringify(['dropbox', auth.accountId, folder.path])));
      backup = new ConfigBackup(storage, this.makeDropbox(folder.path, check), transfers, `Dropbox / ${folder.name}`, directory, identity);
    } else if (destination === 'onedrive') {
      const auth = this.onedriveAuth;
      const folder = this.data.onedrive?.accountFolders?.find(item => item.driveId === auth?.driveId);
      if (!auth || !folder) throw new Error('请先选择 OneDrive 上传目录');
      const check = () => {
        if (this.onedriveAuth?.driveId !== auth.driveId || this.onedriveAuth?.clientId !== auth.clientId
          || this.data.onedrive?.accountFolders?.find(item => item.driveId === auth.driveId)?.id !== folder.id) throw new Error('OneDrive 连接已变化');
      };
      backup = new ConfigBackup(storage, this.makeOneDrive(folder.id, auth.driveId, check), transfers, `OneDrive / ${folder.name}`, directory, `onedrive/${auth.driveId}/${folder.id}`);
    } else if (this.cloud && (this.data.cloudProvider ?? 'quark') === 'quark') {
      backup = this.cloud.configBackup(directory);
    } else {
      const auth = this.quarkAuth;
      const folder = this.data.quark?.folder;
      if (!auth || !folder || (this.data.quark?.accountId && this.data.quark.accountId !== auth.userId)) throw new Error('请先选择夸克目录');
      const check = () => {
        if (this.quarkAuth?.userId !== auth.userId || this.quarkAuth?.deviceId !== auth.deviceId || this.data.quark?.folder?.fid !== folder.fid) throw new Error('夸克连接已变化');
      };
      const identity = await hashBytes(new TextEncoder().encode(`${auth.userId}/${folder.fid}`));
      const drive = new QuarkDrive(this.quark, storage, folder.fid, identity, () => transfers.wait(), check,
        this.quarkChunkSettings, Platform.isMobile);
      backup = new ConfigBackup(storage, drive, transfers, `夸克 / ${folder.name}`, directory, identity);
    }
    const modal = new Modal(this.app);
    modal.modalEl.addClass('easy-github', 'eg-modal');
    modal.titleEl.setText(mode === 'upload' ? tr('导出配置') : tr('导入配置'));
    modal.contentEl.createEl('p', { text: tr('正在读取…'), cls: 'eg-muted', attr: { role: 'status' } });
    const read = new AbortController();
    modal.onClose = () => {
      this.filePickers.delete(modal);
      read.abort();
      modal.contentEl.empty();
    };
    this.filePickers.add(modal);
    modal.open();
    const checkRestoreSource = () => {
      read.signal.throwIfAborted();
      if (destination === 'git') readGit();
    };
    const included = (path: string) => !/^plugins\/(?:easy-github|easynotessync)\//i.test(path);
    const showFiles = (files: string[], action: (paths: string[]) => Promise<void>, label: string, loadPlugins?: () => Promise<string[]>) => {
      if (!modal.contentEl.isConnected) return;
      modal.contentEl.empty();
      modal.contentEl.createEl('p', { text: mode === 'upload' ? tr('已勾选 Obsidian 配置。其他插件可按需备份，其配置可能含账号信息。') : tr('选择要恢复的文件，现有文件会保留恢复副本。'), cls: 'eg-muted' });
      const selected = new Set<string>();
      const includePlugins = mode === 'upload' ? modal.contentEl.createEl('label', { cls: 'eg-config-choice' }) : null;
      const plugins = includePlugins?.createEl('input', { attr: { type: 'checkbox', 'aria-label': tr('备份插件') } });
      includePlugins?.createSpan({ text: tr('备份插件') });
      const all = modal.contentEl.createEl('label', { cls: 'eg-config-choice' });
      const allInput = all.createEl('input', { attr: { type: 'checkbox', 'aria-label': tr('全选配置文件') } });
      all.createSpan({ text: tr('全选') });
      const list = modal.contentEl.createDiv({ cls: 'eg-config-files' });
      const baseFiles = files;
      let withPlugins: string[] | undefined;
      let visibleFiles = baseFiles;
      let rendered = 0;
      if (mode === 'upload') for (const path of baseFiles) selected.add(path);
      const more = button(modal.contentEl, '显示更多文件', async () => {
        const firstNew = rendered;
        appendPage();
        list.children[firstNew]?.querySelector('input')?.focus();
      });
      const updateAll = () => {
        const count = visibleFiles.length;
        allInput.checked = count > 0 && selected.size === count;
        allInput.indeterminate = selected.size > 0 && selected.size < count;
        allInput.disabled = !count || Boolean(plugins?.disabled);
        submit.disabled = submit.dataset.egPending === 'true' || !selected.size || Boolean(plugins?.disabled);
      };
      const appendPage = () => {
        const end = Math.min(rendered + 20, visibleFiles.length);
        for (; rendered < end; rendered++) {
          const path = visibleFiles[rendered];
          const row = list.createEl('label', { cls: 'eg-config-choice' });
          const input = row.createEl('input', { attr: { type: 'checkbox', 'aria-label': path } });
          row.createSpan({ text: path });
          input.checked = selected.has(path);
          input.addEventListener('change', () => {
            if (input.checked) selected.add(path); else selected.delete(path);
            updateAll();
          });
        }
        more.hidden = rendered >= visibleFiles.length;
      };
      allInput.addEventListener('change', () => {
        selected.clear();
        if (allInput.checked) for (const path of visibleFiles) selected.add(path);
        list.querySelectorAll('input').forEach(input => { input.checked = allInput.checked; });
        updateAll();
      });
      plugins?.addEventListener('change', async () => {
        if (plugins.checked && !withPlugins && loadPlugins) {
          plugins.disabled = allInput.disabled = submit.disabled = true;
          status.setText(tr('正在读取…'));
          try { withPlugins = [...baseFiles, ...await loadPlugins()]; }
          catch (error) { plugins.checked = false; if (list.isConnected) new Notice(message(error)); }
          finally { plugins.disabled = allInput.disabled = submit.disabled = false; }
        }
        if (!list.isConnected) return;
        visibleFiles = plugins.checked && withPlugins ? withPlugins : baseFiles;
        status.setText(visibleFiles.length ? '' : tr('没有可选文件'));
        if (!plugins.checked) for (const path of selected) {
          if (/^plugins\//i.test(path)) selected.delete(path);
        }
        list.empty();
        rendered = 0;
        appendPage();
        updateAll();
      });
      appendPage();
      const status = modal.contentEl.createSpan({ text: files.length ? '' : tr('没有可选文件'), cls: 'eg-muted', attr: { role: 'status' } });
      const submit = button(modal.contentEl, label, async () => {
        if (this.syncing) throw new Error('请等待当前任务结束');
        if (!selected.size) throw new Error('请选择文件');
        const paths = [...selected];
        await this.engine.exclusive(() => action(paths), { repository: false });
        modal.close(); new Notice(mode === 'upload' ? tr('配置已导出') : tr('配置已导入，请重启 Obsidian 以加载设置'));
      }, true, () => !selected.size || Boolean(plugins?.disabled));
      updateAll();
      return list.querySelector('input');
    };
    try {
      if (mode === 'upload') {
        const readFiles = async (pluginFiles: boolean) => {
          const paths = await storage.files(directory, path => {
            const relative = path.slice(directory.length + 1);
            return /^plugins(?:\/|$)/i.test(relative) !== pluginFiles || !included(relative + '/');
          }, read.signal);
          return paths.map(path => path.slice(directory.length + 1));
        };
        showFiles(await readFiles(false), async paths => {
          if (destination === 'git') readGit();
          const pack = destination === 'git' || destination === 'local' ? new ConfigPackage() : undefined;
          await (pack ? packageBackup(pack) : backup).publish(directory, paths);
          if (pack && destination === 'git') await this.github.configPackage(repository, pack.encode(), readGit);
          if (pack && destination === 'local') {
            const path = `.easy-github/exports/obsidian-config-${Date.now()}.ens-config`;
            await storage.write(path, pack.encode());
            const result = new Modal(this.app);
            result.titleEl.setText(tr('本地配置包已保存'));
            result.contentEl.createEl('p', { text: tr('文件保存在当前笔记库。') });
            result.contentEl.createEl('pre', { text: path });
            button(result.contentEl, '复制路径', async () => navigator.clipboard.writeText(path));
            result.open();
          }
        }, '导出所选', () => readFiles(true));
      } else {
        if (destination === 'local' || destination === 'git') {
          const bytes = input ? new Uint8Array(await input.arrayBuffer()) : await this.github.configPackage(repository, undefined, checkRestoreSource);
          if (!modal.contentEl.isConnected) return;
          checkRestoreSource();
          if (!bytes) throw new Error('请选择配置包');
          backup = packageBackup(new ConfigPackage(bytes));
        }
        let unavailable = 0;
        const versions = await this.engine.exclusive(() => backup.list(() => { unavailable++; }, read.signal), { repository: false });
        if (!modal.contentEl.isConnected) return;
        const hasVersions = versions.length > 0;
        const choices = versions.map(({ id, createdAt, files: entries }) => {
          const files: string[] = [];
          for (const entry of entries) if (included(entry.path)) files.push(entry.path);
          return { id, createdAt, files };
        }).filter(choice => choice.files.length);
        let visibleVersions = 20;
        const showVersions = (focusIndex?: number) => {
          modal.contentEl.empty();
          if (unavailable) modal.contentEl.createEl('p', { text: tr('无法读取的备份') + ' · ' + unavailable, cls: 'eg-muted' });
          const list = modal.contentEl.createDiv();
          let rendered = 0;
          const appendVersions = () => {
            const end = Math.min(visibleVersions, choices.length);
            while (rendered < end) {
              const index = rendered++;
              const { id, createdAt, files } = choices[index];
              button(list, trf`${date(createdAt)} · ${files.length} 个文件`, async () => {
                const firstFile = showFiles(files, paths => {
                  checkRestoreSource();
                  return backup.restore(id, paths);
                }, '恢复所选');
                if (choices.length > 1) {
                  const back = button(modal.contentEl, '返回备份列表', async () => {
                    if (!this.engine.running) showVersions(index);
                  });
                  modal.contentEl.prepend(back);
                }
                firstFile?.focus();
              });
            }
          };
          appendVersions();
          if (rendered < choices.length) {
            const more = button(modal.contentEl, '显示更多版本', async () => {
              const firstNew = rendered;
              visibleVersions += 20;
              appendVersions();
              if (rendered === choices.length) more.remove();
              list.querySelectorAll('button')[firstNew]?.focus();
            });
          }
          if (!choices.length) modal.contentEl.createEl('p', { text: tr(hasVersions ? '没有可选文件' : '暂无配置备份'), cls: 'eg-muted' });
          if (focusIndex !== undefined) list.querySelectorAll('button')[focusIndex]?.focus();
        };
        showVersions();
      }
    } catch (error) { if (modal.contentEl.isConnected) { modal.close(); throw error; } }
  }
  async importCloudSetup(firstBinding = false) {
    let hasBackup = false;
    await this.engine.exclusive(async () => {
    if (!this.cloud || !this.cloudIdentity) throw new Error('请先选择网盘目录');
    const marker = `.easy-github/cloud/bootstrap-${this.cloudIdentity}.json`;
    if (firstBinding && await this.engine.storage.adapter.exists(marker)) return;
    const setup = await this.cloud.readSetup();
    if (firstBinding) {
      try {
        hasBackup = await this.cloud.configBackup(this.app.vault.configDir).hasBackupEntries();
      } catch (error) { new Notice(trf`配置备份读取失败 · ${message(error)}`, 8000); }
    }
    if (!setup) { if (firstBinding) await this.engine.storage.atomicJson(marker, { id: null }); return; }
    const before = { ...this.data.settings }; const directory = `.easy-github/plugin-updates/${await hashBytes(new TextEncoder().encode(setup.id))}`;
    await this.engine.storage.atomicJson(`${directory}/previous-settings.json`, before);
    for (const name of ['main.js', 'styles.css', 'manifest.json']) await this.engine.storage.write(`${directory}/${name}`, setup.files[name]);
    this.data.settings.storageRules = setup.config.rules; this.data.settings.autoSync = setup.config.autoSync;
    this.data.settings.intervalMinutes = setup.config.intervalMinutes;
    try { await this.persist(); } catch (error) { Object.assign(this.data.settings, before); throw error; }
    await this.engine.storage.atomicJson(marker, { id: setup.id });
    const modal = new Modal(this.app); modal.titleEl.setText(tr('云配置已复制'));
    modal.contentEl.createEl('p', { text: trf`已应用规则和自动同步配置。插件包版本 ${setup.pluginVersion} 已下载并校验。` });
    modal.contentEl.createEl('p', { text: tr('插件包已保存在笔记库内，可手动安装。') });
    modal.contentEl.createEl('code', { text: directory });
    button(modal.contentEl, '复制插件包路径', async () => { await navigator.clipboard.writeText(directory); }); modal.open();
    }, { repository: false });
    if (hasBackup && !this.stopped) await this.configBackupDialog('restore');
  }
  async openTransfers() { await this.openPage('传输'); }
  async onload() {
    const saved = await this.loadData() as Partial<PluginData> | null;
    if (saved?.pendingPortable) {
      try {
        const next = readPortable(saved.pendingPortable);
        saved.settings = applyPortable(saved.settings ?? defaults, next);
        saved.language = next.language;
      } catch { new Notice(tr('本插件配置 JSON 格式或数值无效')); }
    }
    const concurrency = saved?.settings?.transferConcurrency;
    const rate = saved?.settings?.syncReadMiBPerSecond;
    this.data = {
      readPortableOnSync: saved?.readPortableOnSync === true,
      lastPortableHash: saved?.lastPortableHash,
      settings: { ...defaults, ...saved?.settings, nativePackThreads: nativePackThreads(saved?.settings?.nativePackThreads),
        transferConcurrency: concurrency === 1 || concurrency === 2 ? concurrency : 3, syncReadMiBPerSecond:
        typeof rate === 'number' && Number.isInteger(rate) && rate >= 0 && rate <= 256 ? rate : defaults.syncReadMiBPerSecond },
      historyCleanup: typeof saved?.historyCleanup?.binding === 'string' && Number.isSafeInteger(saved.historyCleanup.last) && saved.historyCleanup.last > 0
        ? saved.historyCleanup : undefined,
      language: saved?.language === 'en' ? 'en' : 'zh',
      dismissGitSizeWarning: saved?.dismissGitSizeWarning === true,
      gitlabClientId: typeof saved?.gitlabClientId === 'string' ? saved.gitlabClientId : '',
      googleDriveClientId: saved?.googleDriveClientId?.trim() || DEFAULT_GOOGLE_CLIENT_ID,
      googleDriveSecret: saved?.googleDriveSecret || `easy-github-google-${crypto.randomUUID()}`,
      jianguoyunSecret: saved?.jianguoyunSecret || `easy-github-jianguoyun-${crypto.randomUUID()}`,
      webdavSecret: saved?.webdavSecret || `easy-github-webdav-${crypto.randomUUID()}`,
      dropboxAppKey: saved?.dropboxAppKey?.trim() || DEFAULT_DROPBOX_APP_KEY,
      dropboxSecret: saved?.dropboxSecret || `easy-github-dropbox-${crypto.randomUUID()}`,
      dropboxFolders: Array.isArray(saved?.dropboxFolders) ? saved.dropboxFolders.filter(folder => typeof folder?.accountId === 'string' && typeof folder?.path === 'string' && typeof folder?.name === 'string') : [],
      settingsVersion: 9,
      previousRegexRules: saved?.previousRegexRules,
      previousLocalExclusions: saved?.previousLocalExclusions,
      tokenSecret: saved?.tokenSecret || `easy-github-token-${crypto.randomUUID()}`,
      keySecret: saved?.keySecret || `easy-github-key-${crypto.randomUUID()}`,
      publicKey: saved?.publicKey || '',
      providerSecrets: saved?.providerSecrets ?? {},
      cloudProvider: saved?.cloudProvider === 'onedrive' || saved?.cloudProvider === 'dropbox' ? saved.cloudProvider : 'quark',
      quark: saved?.quark ?? { secret: `easy-github-quark-${crypto.randomUUID()}` },
      onedrive: {
        secret: saved?.onedrive?.secret ?? `easy-github-onedrive-${crypto.randomUUID()}`,
        ...saved?.onedrive,
        clientId: saved?.onedrive?.clientId?.trim() || DEFAULT_ONEDRIVE_CLIENT_ID,
      },
    };
    if (!this.data.settings.authorName) this.data.settings.authorName = `ENSYC-${Array.from(crypto.getRandomValues(new Uint32Array(8)), value => String(value % 10)).join('')}`;
    if ((saved?.settingsVersion ?? 0) < 2 && [10, 30].includes(saved?.settings?.lfsThresholdMB ?? 100)) this.data.settings.lfsThresholdMB = 100;
    if ((saved?.settingsVersion ?? 0) < 4 && saved?.settings?.quarkChunkThresholdMB === 49) {
      this.data.settings.quarkChunkThresholdMB = QUARK_THRESHOLD_MIB;
    }
    if ((saved?.settingsVersion ?? 0) < 6 && (this.data.settings.exclude || this.data.settings.excludeRegex)) {
      this.data.previousLocalExclusions = { rules: this.data.settings.exclude, regex: this.data.settings.excludeRegex };
      this.data.settings.exclude = ''; this.data.settings.excludeRegex = '';
      this.data.settings.autoSync = false; this.data.settings.syncOnOpen = false;
    }
    if ((saved?.settingsVersion ?? 0) < 5 && saved?.settings?.storageRules) {
      this.data.previousRegexRules = saved.settings.storageRules;
      this.data.settings.storageRules = presetRules(this.data.settings.lfsThresholdMB);
      this.data.settings.autoSync = false;
      this.data.settings.syncOnOpen = false;
    }
    if (!this.data.settings.storageRules) {
      this.data.settings.storageRules = presetRules(this.data.settings.lfsThresholdMB);
    }
    this.data.settings.storageRules = this.data.settings.storageRules.map(migrateRule);
    if ([formerPresetRules(), priorTypePreset(), formerSplitTypePreset()].some(preset => {
      const savedRules = this.data.settings.storageRules!;
      return preset.length === savedRules.length && preset.every((entry, index) => {
        const expected = migrateRule(entry), current = savedRules[index];
        return current.id === expected.id && current.name === expected.name && current.pattern === expected.pattern
          && current.sizeCondition === expected.sizeCondition && current.channel === expected.channel && current.enabled === expected.enabled;
      });
    })) this.data.settings.storageRules = presetRules();
    if (saved?.settingsVersion === 8 && [previousPresetRules(), legacyPresetRules(this.data.settings.lfsThresholdMB)].some(rules => JSON.stringify(this.data.settings.storageRules) === JSON.stringify(rules.map(migrateRule)))) this.data.settings.storageRules = presetRules();
    if (saved?.settingsVersion === 6 || saved?.settingsVersion === 7) {
      const comparable = (rules: ReturnType<typeof presetRules>) => rules.map(rule => {
        const { id, name, pattern, sizeCondition, channel, enabled } = migrateRule(rule);
        return { id, name, pattern, sizeCondition, channel, enabled };
      });
      const previous = saved.settingsVersion === 6 ? legacyPresetRules(this.data.settings.lfsThresholdMB) : sizePresetRules();
      if (JSON.stringify(comparable(this.data.settings.storageRules)) === JSON.stringify(comparable(previous))) {
        this.data.settings.storageRules = presetRules();
      }
    }
    setLanguage(this.data.language ?? 'zh');
    await this.persist();
    this.gitlabDevice = new GitLabDeviceAuth(send);
    this.gitlabSession = new GitLabSession(this.gitlabDevice, () => this.gitlabCurrent(), async (next, expected) => {
      const key = this.data.providerSecrets?.gitlab;
      const current = this.gitlabCurrent();
      if (this.stopped || this.provider.id !== 'gitlab' || !key || !current
        || current.clientId !== expected.clientId || current.accessToken !== expected.accessToken
        || current.refreshToken !== expected.refreshToken || current.expiresAt !== expected.expiresAt
        || !!current.refreshPending !== !!expected.refreshPending) throw new Error('GitLab 连接已变化，请重新登录');
      this.app.secretStorage.setSecret(key, GITLAB_SESSION_PREFIX + JSON.stringify(next));
    });
    this.onedrive = new OneDrive(send, () => this.onedriveAuth, (auth, signal, expected) => this.writeOneDrive(async () => {
      signal?.throwIfAborted();
      if (this.stopped || this.data.onedrive!.clientId.trim() !== auth.clientId) throw new Error('OneDrive 应用配置已变化，请重新登录');
      const key = this.data.onedrive!.secret; const previous = this.app.secretStorage.getSecret(key) ?? '';
      const current = this.onedriveAuth;
      if (expected && (!current || current.clientId !== expected.clientId || current.driveId !== expected.driveId || current.refreshToken !== expected.refreshToken || current.accessToken !== expected.accessToken)) throw new Error('OneDrive 连接已变化');
      await this.app.secretStorage.setSecret(key, JSON.stringify(auth));
      const clientChanged = this.data.onedrive!.clientId.trim() !== auth.clientId;
      if (signal?.aborted || this.stopped || clientChanged) {
        await this.app.secretStorage.setSecret(key, previous);
        signal?.throwIfAborted();
        if (clientChanged) throw new Error('OneDrive 应用配置已变化，请重新登录');
        throw new Error('插件已卸载，请重新连接');
      }
    }));
    this.quark = new Quark((...args) => this.engine.transfers.request(send, ...args), () => this.quarkAuth, (auth, signal, expected) => this.writeQuark(async () => {
      signal?.throwIfAborted();
      if (this.stopped) throw new Error('插件已卸载，请重新连接');
      const connection = this.data.quark!;
      const current = this.quarkAuth;
      if (expected && (!current || current.userId !== expected.userId || current.deviceId !== expected.deviceId || current.refreshToken !== expected.refreshToken || current.accessToken !== expected.accessToken)) throw new Error('网盘连接已变化，请重试');
      const previousSecret = this.app.secretStorage.getSecret(connection.secret) ?? '';
      const previousAccount = connection.accountId; const previousFolder = connection.folder; const previousFolders = connection.accountFolders;
      const previousOwner = previousAccount || current?.userId;
      if (previousFolder && !previousOwner) throw new Error('原同步目录所属账号不明，请先连接原账号');
      let settingsChanged = false;
      try {
        await this.app.secretStorage.setSecret(connection.secret, JSON.stringify(auth));
        signal?.throwIfAborted(); if (this.stopped) throw new Error('插件已卸载，请重新连接');
        if (previousOwner && previousOwner !== auth.userId) {
          const folders = (Array.isArray(previousFolders) ? previousFolders : []).filter(item => item && typeof item.userId === 'string'
            && item.folder && typeof item.folder.fid === 'string' && typeof item.folder.name === 'string' && item.userId !== previousOwner);
          if (previousFolder) folders.push({ userId: previousOwner, folder: previousFolder });
          connection.accountFolders = folders;
          connection.folder = folders.find(item => item.userId === auth.userId)?.folder;
          settingsChanged = true;
        }
        if (connection.accountId !== auth.userId) { connection.accountId = auth.userId; settingsChanged = true; }
        if (settingsChanged) await this.persist();
        signal?.throwIfAborted(); if (this.stopped) throw new Error('插件已卸载，请重新连接');
      } catch (error) {
        await this.app.secretStorage.setSecret(connection.secret, previousSecret);
        connection.accountId = previousAccount; connection.folder = previousFolder; connection.accountFolders = previousFolders;
        if (settingsChanged && !this.stopped) await this.persist();
        throw error;
      }
    }), (url, headers, _start, _end, size) => {
      const capacitor = (window as unknown as { Capacitor?: { Plugins?: { Filesystem?: NativeDownloads } } }).Capacitor;
      const desktopRequire = (window as unknown as { require?: (name: string) => typeof import('node:https') }).require;
      const transport = !Platform.isMobile && desktopRequire ? desktopRanges(desktopRequire('https'), size)
        : rangedDownloads(size, capacitor?.Plugins?.Filesystem);
      return this.engine.transfers.request(transport, url, 'GET', headers);
    }, (...args) => this.engine.transfers.request(browserQuarkUpload(), ...args));
    this.statusElement = this.addStatusBarItem();
    this.statusElement.setText(trf`${this.provider.name} · 尚未同步`);
    this.statusElement.addEventListener('click', () => void this.open());
    const nativeRequire = (window as unknown as { require?: (name: string) => unknown }).require;
    const adapter = this.app.vault.adapter;
    const nativeAdapter = adapter as typeof adapter & { getBasePath?: () => string };
    const atomicInstall = !Platform.isMobile && nativeRequire && nativeAdapter.getBasePath
      ? desktopAtomicInstall(nativeAdapter.getBasePath(), nativeRequire('fs') as typeof import('node:fs'), nativeRequire('path') as typeof import('node:path'))
      : undefined;
    let mobileFiles: FileStore;
    const mobileConflicts = new Set<string>();
    const storage = new Storage(this.app.vault.adapter, async (path, expected, desired) => {
      if (Platform.isMobile && (mobileAttachmentPath(path) || !isText(expected) || !isText(desired))) {
        await mobileFiles.recover(async conflict => { mobileConflicts.add(conflict.path); });
        if (mobileConflicts.delete(path)) return false;
        const before = await mobileFiles.snapshot(path);
        if ((before?.oid ?? null) !== (expected === null ? null : await hashBytes(expected))) return false;
        const after = desired === null ? null : await mobileFiles.store(desired);
        try { await mobileFiles.install(path, before, after); }
        catch (error) {
          if (!(error instanceof FileInstallConflict)) throw error;
          await mobileFiles.recover(async conflict => { if (conflict.path !== path) mobileConflicts.add(conflict.path); });
          return false;
        }
        return true;
      }
      const file = this.app.vault.getAbstractFileByPath(path);
      if (file instanceof TFile && expected && desired && isText(expected) && isText(desired)) {
        const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
        let matched = true;
        await this.app.vault.process(file, current => {
          if (current !== decoder.decode(expected)) { matched = false; return current; }
          return decoder.decode(desired);
        });
        return matched;
      }
      const exists = await this.app.vault.adapter.exists(path);
      if (exists !== (expected !== null)) return false;
      if (exists) {
        const current = await storage.read(path);
        if (await hashBytes(current) !== await hashBytes(expected!)) return false;
      }
      if (desired === null) {
        if (file instanceof TFile) await this.app.vault.delete(file);
        else await storage.remove(path);
      } else if (file instanceof TFile) await this.app.vault.modifyBinary(file, arrayBuffer(desired));
      else if (exists) await storage.adapter.writeBinary(path, arrayBuffer(desired));
      else {
        await storage.mkdir(path.split('/').slice(0, -1).join('/'));
        await this.app.vault.createBinary(path, arrayBuffer(desired));
      }
      return true;
    }, atomicInstall, undefined, !Platform.isMobile && nativeRequire && nativeAdapter.getBasePath
      ? desktopRemoveEmptyDirectory(nativeAdapter.getBasePath(), nativeRequire('fs') as typeof import('node:fs'), nativeRequire('path') as typeof import('node:path')) : undefined,
      () => this.syncing ? this.data.settings.syncReadMiBPerSecond ?? 16 : 0, Platform.isMobile,
      !Platform.isMobile && nativeRequire && nativeAdapter.getBasePath
        ? desktopReadRange(nativeAdapter.getBasePath(), nativeRequire('fs') as typeof import('node:fs'), nativeRequire('path') as typeof import('node:path'))
        : undefined);
    mobileFiles = new FileStore(storage, () => this.engine.transfers.wait(), undefined,
      '.easy-github/mobile-installs', '.easy-github/mobile-recovery');
    this.engine = new Engine(storage, send, this.data.settings, () => this.token, (refreshFiles = true) => {
      this.statusElement?.setText(`${tr(this.provider.name)} · ${formatDiagnostic(this.engine?.status ?? '准备中')}`);
      for (const leaf of this.openViews()) {
        if (leaf.view instanceof SyncView) leaf.view.updateStatus(refreshFiles);
      }
      this.settingsTab?.updateStatus();
    }, this.app.vault.configDir, () => this.credentials());
    if (!Platform.isMobile && nativeRequire && nativeAdapter.getBasePath) {
      const child = nativeRequire('child_process') as typeof import('node:child_process');
      const fs = nativeRequire('fs') as typeof import('node:fs');
      const path = nativeRequire('path') as typeof import('node:path');
      const processInfo = nativeRequire('process') as typeof import('node:process');
      const desktopGit = () => {
        if (processInfo.platform !== 'win32' || !processInfo.env.LOCALAPPDATA) return undefined;
        const root = path.join(processInfo.env.LOCALAPPDATA, 'GitHubDesktop');
        try {
          const versions = fs.readdirSync(root).filter(name => /^app-\d+(?:\.\d+)+$/.test(name)).sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
          return versions.map(version => path.join(root, version, 'resources', 'app', 'git', 'cmd', 'git.exe')).find(file => fs.existsSync(file));
        } catch { return undefined; }
      };
      const vaultRoot = nativeAdapter.getBasePath();
      this.gitSyncTool = (mode, parent) => runSelectedGit<Exclude<GitBackend, 'auto'>>(mode, desktopGit,
        (executable, backend) => new Promise((resolve, reject) => {
          child.execFile(executable, ['--version'], { windowsHide: true, timeout: 5000, env: nativeGitEnvironment(processInfo.env) },
            error => error ? reject(error) : resolve(backend));
        }), parent ? undefined : () => 'builtin');
      const vaultFileIdentity = async (file: string) => {
        const location = path.resolve(vaultRoot, file);
        const relative = path.relative(vaultRoot, location);
        if (!relative || path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep)) return undefined;
        return nativeFileIdentity(fs, location);
      };
      storage.nativeVaultFileIdentity = vaultFileIdentity;
      storage.rootIgnoreIdentity = async () => await vaultFileIdentity('.gitignore') || undefined;
      this.engine.nativeTransfer = async (direction, url, refspec, onProgress, expectedRemote) => {
        const settings = this.data.settings;
        const connection = remoteConnection(settings);
        const token = this.token;
        const auth = Buffer.from(connection.username + ':' + token).toString('base64');
        return this.engine.transfers.network(() => runSelectedGit(settings.gitBackend, desktopGit, executable =>
          nativeGitTransfer(child.execFile, executable, path.join(vaultRoot, this.engine.gitdir), vaultRoot,
            direction, url, refspec, nativePackThreads(settings.nativePackThreads), token ? auth : undefined,
            processInfo.env, onProgress, expectedRemote), () => false))
          .catch(error => { throw new Error(message(error, [token, auth])); });
      };
      const readGlobalIgnore = (base: string) => async (configured?: string) => {
        const home = processInfo.env.HOME || (nativeRequire('os') as typeof import('node:os')).homedir();
        const target = configured ? path.resolve(base, configured)
          : path.join(processInfo.env.XDG_CONFIG_HOME || path.join(home, '.config'), 'git', 'ignore');
        try { return await fs.promises.readFile(target, 'utf8'); }
        catch (error) { if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return ''; throw error; }
      };
      this.engine.nativeHistory = new NativeHistory(child.execFile as never, vaultRoot, () => this.engine.gitdir, desktopGit, '', async () => {
        const expected = path.join(await fs.promises.realpath(vaultRoot), '.easy-github', 'repo');
        for (const entry of ['', 'objects', 'refs']) {
          const target = path.join(expected, entry);
          if (path.relative(target, await fs.promises.realpath(target)) !== '') throw new Error('仓库路径已变化，无法清理');
        }
      }, processInfo.env);
      this.engine.nativeHistory.readGlobalIgnore = readGlobalIgnore(vaultRoot);
      const boundRepository = async () => {
        const settings = this.data.settings, bound = settings.parentBinding;
        const [nearest] = await parentRepositories(vaultRoot, fs, path);
        if (!bound || !nearest || nearest.root !== bound.root || nearest.vaultPath !== bound.prefix || fs.existsSync(path.join(vaultRoot, '.git')))
          throw new Error('笔记库所属仓库已变化，请重新接入');
        return { bound, nearest };
      };
      this.engine.parentRead = async () => {
        const { nearest } = await boundRepository();
        const history = new NativeHistory(child.execFile as never, nearest.root, () => '.git', desktopGit, nearest.vaultPath, undefined, processInfo.env);
        history.readGlobalIgnore = readGlobalIgnore(nearest.root);
        return { options: { fs, dir: nearest.root, gitdir: nearest.gitDirectory }, prefix: nearest.vaultPath,
          history };
      };
      this.engine.parentIgnoreEditor = async () => {
        const { nearest } = await boundRepository();
        const target = await runSelectedGit(this.data.settings.gitBackend, desktopGit, executable => new Promise<string>((resolve, reject) => {
          child.execFile(executable, ['-C', nearest.root, 'rev-parse', '--path-format=absolute', '--git-path', 'info/exclude'],
            { windowsHide: true, encoding: 'utf8', env: nativeGitEnvironment(processInfo.env) },
            (error, stdout) => error ? reject(error) : resolve(stdout.trimEnd()));
        }));
        const read = async () => {
          try { return await fs.promises.readFile(target); }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
            throw error;
          }
        };
        const expected = await read();
        return { expected, save: async text => {
          const { nearest: current } = await boundRepository();
          if (current.gitDirectory !== nearest.gitDirectory) throw new Error('仓库连接已变化，请重试');
          await fs.promises.mkdir(path.dirname(target), { recursive: true });
          const lock = target + '.lock';
          const handle = await fs.promises.open(lock, 'wx');
          let published = false;
          try {
            try {
              const value = await read();
              if (value ? !expected || !value.equals(expected) : expected) throw new Error('规则文件已经变化，请重新打开后编辑');
              await handle.writeFile(text, 'utf8');
            } finally { await handle.close(); }
            await fs.promises.rename(lock, target);
            published = true;
            this.engine.invalidateFile('.gitignore');
          } finally { if (!published) await fs.promises.unlink(lock); }
        } };
      };
      this.parentConflicts = async () => {
        const { nearest } = await boundRepository();
        const raw = await runSelectedGit(this.data.settings.gitBackend, desktopGit, executable => new Promise<string>((resolve, reject) => {
          child.execFile(executable, ['-C', nearest.root, 'diff', '--name-only', '--diff-filter=U', '-z'],
            { windowsHide: true, timeout: 30000, encoding: 'utf8', env: nativeGitEnvironment(processInfo.env) },
            (error, stdout) => error ? reject(error) : resolve(stdout));
        }));
        return raw.split('\0').filter(Boolean);
      };
      this.parentMergePending = async () => {
        const { nearest } = await boundRepository();
        try { await fs.promises.stat(path.join(nearest.gitDirectory, 'MERGE_HEAD')); return true; }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
      };
      this.parentStorageBytes = async checkActive => {
        const { nearest } = await boundRepository();
        return parentGitStorageBytes(nearest.gitDirectory, fs.promises, path, checkActive);
      };
      const parentCommand = async () => {
        const settings = this.data.settings;
        const destination = this.syncDestinationId();
        const { bound, nearest } = await boundRepository();
        const mode = settings.gitBackend;
        const bundled = mode === 'system' ? undefined : desktopGit();
        const launch = (args: string[], indexEnv?: { GIT_INDEX_FILE: string }, onProgress?: (event: TransferProgress) => Promise<void>, transferUrl?: string) =>
          runSelectedGit(mode, () => bundled, executable => new Promise<string>((resolve, reject) => {
            const { config, timeout, idleTimeout } = gitTransferLimits(transferUrl, 180000);
            const gitProcess = child.execFile(executable, ['-C', nearest.root, ...config, ...args], { windowsHide: true, timeout, maxBuffer: 16 * 1048576,
              env: { ...nativeGitEnvironment(processInfo.env), ...indexEnv, GIT_TERMINAL_PROMPT: '0', ...(onProgress ? { LC_ALL: 'C' } : {}) }, encoding: 'utf8' },
              (error, stdout) => {
                const timedOut = finishActivity();
                if (error) reject(timedOut ? new Error(gitTransferIdleError) : error);
                else void waitForProgress().then(() => resolve(stdout));
              });
            const finishActivity = watchGitTransferActivity(gitProcess, idleTimeout);
            const waitForProgress = observeGitProgress(gitProcess.stderr, onProgress);
          }));
        const run = (args: string[], indexEnv?: { GIT_INDEX_FILE: string }, onProgress?: (event: TransferProgress) => Promise<void>, transferUrl?: string) => {
          // Sync fetch and push already run inside the transfer's network scope.
          if (!transferUrl || onProgress) return launch(args, indexEnv, onProgress, transferUrl);
          const transfers = this.engine.transfers;
          const wasPaused = transfers.paused;
          return transfers.network(async () => {
            if (wasPaused) {
              const push = args[0] === '-c' && args[2] === 'push';
              do {
                await transfers.wait();
                const [currentBranch, currentUrl] = await Promise.all([
                  launch(['symbolic-ref', '--short', 'HEAD']),
                  launch(['remote', 'get-url', ...(push ? ['--push', '--all'] : []), bound.remote]),
                ]);
                if (currentBranch.trimEnd() !== settings.branch || currentUrl.trimEnd() !== transferUrl)
                  throw new Error('上级仓库分支或远程地址已变化，请重新接入');
              } while (transfers.paused);
            }
            if (destination !== this.syncDestinationId()) throw new Error('同步目标已变化，请重试');
            return launch(args, indexEnv, onProgress, transferUrl);
          });
        };
        const url = (await run(['remote', 'get-url', bound.remote])).trimEnd();
        const connection = hostedRemote(url);
        if (connection.provider.id !== settings.provider || connection.repository !== settings.repository) throw new Error('远程仓库已变化，请重新接入');
        return { run, nearest, binding: { ...bound, branch: settings.branch, url } };
      };
      this.engine.parentCheckRemote = async skipUnchanged => {
        const { run, binding } = await parentCommand();
        return checkParentRemote(run, binding, skipUnchanged);
      };
      this.engine.parentPushHandoff = async (prepared, verifySource) => {
        const { run, binding, nearest } = await parentCommand();
        await this.engine.transfers.run(this.provider.name, `Git · ${binding.branch}`, 0,
          () => pushParentHandoff(run, binding, prepared, async () => {
            await verifySource?.();
            await requireIdleParentGit(run, fs, path, nearest.root);
            const file = `${binding.prefix}/${prepared.path}`;
            if (prepared.direction === 'remove') await requireParentRemovalBaseline(run, file, prepared.head);
            else await requireParentHandoffPathFree(run, file);
          }, this.data.settings.nativePackThreads), { kind: 'git', connectionId: this.engine.gitTransferConnectionId });
      };
      this.engine.parentAdoptHandoff = async ({ head, commit, path: file }, verifyFile, direction) => {
        const { run, binding, nearest } = await parentCommand();
        await adoptParentHandoff(run, fs, path, nearest.root, `refs/heads/${binding.branch}`,
          `${binding.prefix}/${file}`, head, commit, verifyFile, direction);
      };
      this.engine.parentAdvanceHandoffBase = async (head, base) => {
        const { run, binding, nearest } = await parentCommand();
        await requireIdleParentGit(run, fs, path, nearest.root);
        if ((await run(['symbolic-ref', '--short', 'HEAD'])).trimEnd() !== binding.branch ||
            (await run(['rev-parse', '--verify', 'HEAD'])).trim() !== head)
          throw new Error('本机 Git 分支已变化，请重新准备迁移');
        await run(['merge', '--ff-only', base]);
        if ((await run(['rev-parse', '--verify', 'HEAD'])).trim() !== base)
          throw new Error('本机 Git 分支已变化，请重新准备迁移');
      };
      const parentFileEligibility = () => {
        const settings = this.data.settings;
        const rules = compileRules(settings.storageRules ?? []);
        return (name: string, size: number, tracked: boolean) => {
          if (protectedPath(name) || name.toLowerCase().startsWith(this.app.vault.configDir.toLowerCase() + '/') || this.engine.cloudOwned.has(name)) return false;
          if (['.gitignore', '.gitattributes'].includes(name.split('/').pop()!)) return true;
          return !rules.length || routeWithMargin(name, size, rules, tracked ? 'git' : undefined, settings.routingMarginMB ?? 10)?.channel === 'git';
        };
      };
      this.engine.parentNeedsSync = async () => {
        const destination = this.syncDestinationId();
        const { run, nearest, binding } = await parentCommand();
        const result = await parentNeedsSync(run, fs, path, nearest.root, binding,
          this.data.settings.commitWholeRepository === true, parentFileEligibility());
        if (destination !== this.syncDestinationId()) throw new Error('同步目标已变化，请重试');
        return result;
      };
      this.engine.parentSync = async title => {
        const settings = this.data.settings;
        const cloud = this.cloud;
        const { run, nearest, binding } = await parentCommand();
        const skipped: string[] = [];
        try {
          return await synchronizeParent(run, fs, path, nearest.root, binding,
            settings.commitWholeRepository === true, title, this.engine.author, parentFileEligibility(),
            file => skipped.push(file), settings.nativePackThreads, cloud ? async (tip, incoming) => {
              const verifyConnection = () => {
                if (this.stopped || this.cloud !== cloud) throw new Error('网盘连接已变化，请重试');
              };
              verifyConnection();
              for (const record of await cloud.gitRemovalsForCommits(incoming)) {
                verifyConnection();
                if (!await this.engine.verifyParentRemovalAt(record, tip)) throw new Error('尚未确认 Git 已解除跟踪');
                await cloud.verifyGitRemovalObject(record);
                verifyConnection();
                const head = (await run(['rev-parse', '--verify', 'HEAD'])).trim();
                if (head !== record.head && head !== record.commit) {
                  await this.engine.parentAdvanceHandoffBase!(head, record.head);
                  verifyConnection();
                }
                if (!this.engine.cloudOwned.has(record.path)) {
                  await this.engine.storage.atomicJson('.easy-github/cloud-owned.json', [...this.engine.cloudOwned, record.path]);
                  this.engine.cloudOwned.add(record.path);
                  this.engine.invalidateFile(record.path);
                }
                verifyConnection();
                await adoptParentHandoff(run, fs, path, nearest.root, `refs/heads/${binding.branch}`,
                  `${binding.prefix}/${record.path}`, record.head, record.commit, async () => verifyConnection(), 'remove');
              }
            } : undefined, async (direction, args, verify) => {
              await this.engine.transfers.run(`${this.provider.name} / ${settings.repository}`, `Git · ${binding.branch}`, 0,
                (_progress, observeInFlight) => this.engine.transfers.network(async () => {
                  await verify();
                  return run(args, undefined, observeInFlight, binding.url);
                }), { direction, kind: 'git', connectionId: this.engine.gitTransferConnectionId });
            });
        } finally {
          if (skipped.length) await this.saveRecord({ id: crypto.randomUUID(), startedAt: Date.now(), finishedAt: Date.now(), phase: 'prepare',
            result: 'interrupted', operation: '保留用户暂存内容', message: skipped.join('\n') });
        }
      };
      const directory = this.pluginDirectory;
      try {
        let root = vaultRoot;
        while (!fs.existsSync(path.join(root, '.git')) && path.dirname(root) !== root) root = path.dirname(root);
        if (fs.existsSync(path.join(root, '.git'))) {
          const executable = desktopGit() ?? 'git';
          const run = (args: string[]) => new Promise<string>((resolve, reject) => {
            child.execFile(executable, ['-C', vaultRoot, ...args], { windowsHide: true, timeout: 30000, encoding: 'utf8', env: nativeGitEnvironment(processInfo.env) },
              (error, stdout) => error ? reject(error) : resolve(stdout));
          });
          this.pluginProtection = await protectPluginDirectory(fs, path, run, directory, `${this.app.vault.configDir}/plugins/easy-github`);
        }
      } catch (error) { this.pluginProtectionError = message(error); }

    }
    this.engine.prepareAuth = () => this.prepareGitAuth();
    this.engine.lfs.transfersEnabled = !Platform.isMobile;
    const desktopRequire = (window as unknown as { require?: (name: string) => typeof import('node:https') }).require;
    this.engine.lfs.checkpoint = () => this.engine.transfers.wait();
    this.engine.lfs.downloadPart = async (url, headers, start, end, size) => {
      const capacitor = (window as unknown as { Capacitor?: { Plugins?: { Filesystem?: NativeDownloads } } }).Capacitor;
      const transport = !Platform.isMobile && desktopRequire ? desktopRanges(desktopRequire('https'), size)
        : rangedDownloads(size, capacitor?.Plugins?.Filesystem);
      const requestHeaders = Object.fromEntries(Object.entries(headers).filter(([name]) => name.toLowerCase() !== 'range'));
      requestHeaders.Range = `bytes=${start}-${end - 1}`;
      return (await this.engine.transfers.request(transport, url, 'GET', requestHeaders)).body;
    };
    if (!Platform.isMobile && desktopRequire) {
      const upload = desktopLfsUpload(desktopRequire('https'));
      this.engine.lfs.uploadFile = (...args) => this.engine.transfers.network(() => upload(...args));
    }
    await this.setupCloud();
    this.records = new SyncRecords(storage, () => this.credentials());
    try { await this.records.recover(); } catch (error) { this.recordError = message(error); }
    this.github = new GitHub(send, () => this.app.secretStorage.getSecret(this.data.tokenSecret) ?? '');
    this.registerView(VIEW, leaf => {
      const initial = this.initialPages.get(leaf);
      this.initialPages.delete(leaf);
      return new SyncView(leaf, this, initial);
    });
    this.registerView(CONFLICT_VIEW, leaf => new ConflictDocumentView(leaf, this));
    this.addRibbonIcon('git-branch', trf`打开${PLUGIN_NAME}`, () => void this.open());
    this.registerLocalizedCommands();
    this.registerEvent(this.app.workspace.on('editor-menu', (menu, editor, view) => {
      if (!view.file) return;
      menu.addItem(item => item.setTitle(tr('查看所选段落最后修改记录')).setIcon('history').onClick(() => {
        if (view.file) this.showLineHistory(view.file.path, editor);
      }));
    }));
    this.registerEvent(this.app.workspace.on('file-menu', (menu, file) => {
      if (protectedPath(file.path)) return;
      if (file instanceof TFile || file instanceof TFolder) {
        menu.addItem(item => item.setTitle(file instanceof TFolder ? tr('忽略此文件夹') : tr('忽略此文件')).setIcon('eye-off').onClick(() => {
          void this.ignoreDialog(file.path, file instanceof TFolder).catch(error => new Notice(message(error)));
        }));
      }
      if (!(file instanceof TFile)) return;
      menu.addItem(item => item.setTitle(tr('查看当前笔记改动')).setIcon('git-compare').onClick(() => {
        void this.openFileDiff(file.path).catch(error => new Notice(message(error)));
      }));
      menu.addItem(item => item.setTitle(tr('查看当前笔记历史')).setIcon('history').onClick(() => {
        void this.openPage('历史与恢复', file.path).catch(error => new Notice(message(error)));
      }));
    }));
    this.settingsTab = new SettingsTab(this);
    this.engine.priority = this.notePriority;
    this.registerEvent(this.app.workspace.on('file-open', file => this.notePriority.focus(file?.path ?? null)));
    this.registerEvent(this.app.metadataCache.on('changed', file => this.notePriority.refresh(file.path)));
    this.addSettingTab(this.settingsTab);
    this.registerInterval(window.setInterval(() => void this.tick(), 30000));
    if (!Platform.isMobile) this.registerInterval(window.setInterval(() => void this.runHistoryCleanup(), 5 * 60000));
    this.registerDomEvent(document, 'visibilitychange', () => { if (!document.hidden) void this.tick(); });
    this.registerDomEvent(window, 'online', () => { this.retryAfter = 0; void this.tick(); });
    let previousRules: Settings['storageRules'];
    let rulesMayIgnoreGit = false;
    const queueRefresh = (path: string, folder = false) => {
      const config = this.app.vault.configDir;
      if (protectedPath(path) || path === config || path.startsWith(config + '/')) return;
      this.cloud?.invalidate(path);
      this.engine.invalidateFile?.(path, folder);
      const rules = this.data.settings.storageRules;
      if (rules !== previousRules) {
        rulesMayIgnoreGit = mayIgnoreGit(compileRules(rules ?? []));
        previousRules = rules;
      }
      if ((rulesMayIgnoreGit || this.engine.cloudOwned?.size) && !['.gitignore', '.gitattributes'].includes(path.split('/').pop()!)) {
        this.ignorePaths.add(path);
        this.scheduleRoutingIgnore();
      }
      window.clearTimeout(this.refreshTimer);
      this.refreshTimer = window.setTimeout(() => {
        if (this.stopped) return;
        for (const leaf of this.app.workspace.getLeavesOfType(VIEW)) {
          if (leaf.view instanceof SyncView) leaf.view.refreshFiles();
        }
      }, this.refreshIntervalSeconds * 1000);
    };
    const refreshFile = (file: TAbstractFile) => queueRefresh(file.path, file instanceof TFolder);
    this.registerEvent(this.app.vault.on('modify', refreshFile));
    this.registerEvent(this.app.vault.on('delete', refreshFile));
    this.registerEvent(this.app.vault.on('rename', (file, oldPath) => { queueRefresh(oldPath, file instanceof TFolder); refreshFile(file); }));
    this.app.workspace.onLayoutReady(() => {
      if (this.stopped) return;
      const stale = this.openViews().filter(leaf => !leaf.isDeferred &&
        !(leaf.view instanceof SyncView && leaf.view.ownedBy(this)));
      if (stale.length) this.restoringViews = (async () => {
        for (const leaf of stale) {
          if (this.stopped) return;
          const type = leaf.getViewState().type;
          if (type === VIEW || type === CONFLICT_VIEW) await this.replaceStaleView(leaf, type);
        }
      })().catch(error => this.engine.report(rawMessage(error))).finally(() => { this.restoringViews = undefined; });
      // Obsidian emits create for existing files while loading the vault.
      this.registerEvent(this.app.vault.on('create', refreshFile));
      this.engine.enableRoutingEvents();
      const measureWhenIdle = () => {
        if (this.stopped || this.data.dismissGitSizeWarning) return;
        if (this.engine.running || this.syncing) gitSizeTimer = window.setTimeout(measureWhenIdle, 30000);
        else void this.checkGitSize();
      };
      let gitSizeTimer = window.setTimeout(measureWhenIdle, 5 * 60 * 1000);
      this.register(() => window.clearTimeout(gitSizeTimer));
      this.notePriority.focus(this.app.workspace.getActiveFile()?.path ?? null);
      this.scheduleStartupSync();
    });
  }

  private scheduleStartupSync() {
    const { startupDelaySeconds: delay, lastSuccess } = this.data.settings;
    const lastAutoCheck = this.lastAutoCheck;
    const seconds = Number.isInteger(delay) && delay! >= 0 && delay! <= 86400 ? delay! : 30;
    const attempt = () => {
      if (this.stopped || !this.data.settings.syncOnOpen || !this.hasSyncTarget() || this.currentSync ||
        this.lastAutoCheck !== lastAutoCheck || this.data.settings.lastSuccess !== lastSuccess) return;
      if (document.hidden || this.autoChecking || this.engine.running || this.engine.transfers.paused) {
        startupTimer = window.setTimeout(attempt, 5000);
        return;
      }
      void this.synchronize(false);
    };
    let startupTimer = window.setTimeout(attempt, seconds * 1000);
    this.register(() => window.clearTimeout(startupTimer));
  }
  private scheduleRoutingIgnore(delay = 2000, retry = false) {
    window.clearTimeout(this.ignoreTimer);
    this.ignoreTimer = window.setTimeout(() => {
      this.ignoreTimer = undefined;
      void this.flushRoutingIgnore(retry);
    }, delay);
  }

  private async flushRoutingIgnore(retry: boolean) {
    if (this.stopped || !this.ignorePaths.size) return;
    if (this.engine.running || this.currentSync) {
      this.scheduleRoutingIgnore(2000, retry);
      return;
    }
    const paths = [...this.ignorePaths];
    this.ignorePaths.clear();
    try {
      await this.engine.refreshRoutingPaths?.(paths);
    } catch (error) {
      if (this.stopped) return;
      for (const path of paths) this.ignorePaths.add(path);
      if (!retry && this.ignoreTimer === undefined) this.scheduleRoutingIgnore(5000, true);
      if (retry) this.engine.report(`Git 忽略更新失败 · ${rawMessage(error)}`);
    }
  }

  onunload() { this.settingsTab?.hide(); this.stopped = true; this.quarkLoginAbort?.abort(); this.googleLoginModal?.close(); this.bindingDialog?.close(); for (const modal of this.filePickers) modal.close(); this.notePriority.stop(); this.loginAbort?.abort(); this.gitlabAbort?.abort(); this.onedriveAbort?.abort(); this.dropboxAbort?.abort(); this.engine?.transfers?.stop?.(); window.clearTimeout(this.refreshTimer); window.clearTimeout(this.ignoreTimer); }
  private get pluginDirectory() {
    return this.manifest?.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest?.id ?? 'easynotessync'}`;
  }
  pluginProtection?: Awaited<ReturnType<typeof protectPluginDirectory>>;
  pluginProtectionError?: string;
  gitSyncTool?: (mode: GitBackend, parent: boolean) => Promise<Exclude<GitBackend, 'auto'>>;
  private checkingGitSize = false;
  parentConflicts?: () => Promise<string[]>;
  parentMergePending?: () => Promise<boolean>;
  async parentConflictState() {
    const paths = await this.parentConflicts?.() ?? [];
    return { paths, pending: paths.length > 0 || await this.parentMergePending?.() === true };
  }
  private parentStorageBytes?: (checkActive: () => void) => Promise<number>;
  private gitSizeScan?: { key: string; task: Promise<number>; callers: Set<AbortSignal | undefined> };
  private gitStorageKey() {
    const s = this.data.settings;
    return JSON.stringify([this.engine.gitdir, s.provider, s.repository, s.branch, s.parentBinding]);
  }
  syncDestinationId() {
    const settings = this.data.settings;
    const destination = [this.gitStorageKey(), this.cloudIdentity];
    if (settings.repositoryMode === 'existing' && !settings.parentBinding) {
      destination.push(settings.existingRemote || 'origin', settings.existingRemoteBranch || settings.branch);
    }
    const identity = JSON.stringify(destination);
    return createHash('sha256').update(new TextEncoder().encode(identity)).digest('hex');
  }
  private gitStorageBytes(signal?: AbortSignal) {
    const directory = this.engine.gitdir;
    const parent = this.data.settings.parentBinding;
    const key = this.gitStorageKey();
    if (this.gitSizeScan?.key === key) {
      this.gitSizeScan.callers.add(signal);
      return this.gitSizeScan.task;
    }
    // An unsignalled caller is the startup size check and needs the full result.
    const callers = new Set([signal]);
    const checkActive = () => {
      if (this.stopped) throw new Error('插件已卸载');
      for (const caller of callers) if (!caller?.aborted) return;
      throw new DOMException('Storage dialog closed', 'AbortError');
    };
    const task = this.measureGitStorage(directory, Boolean(parent), checkActive).finally(() => {
      if (this.gitSizeScan?.task === task) this.gitSizeScan = undefined;
    });
    this.gitSizeScan = { key, task, callers };
    return task;
  }
  private async measureGitStorage(directory: string, parent: boolean, checkActive: () => void) {
    if (parent) {
      if (!this.parentStorageBytes) throw new Error('此设备无法访问已绑定的上级仓库');
      return this.parentStorageBytes(checkActive);
    }
    const adapter = this.engine.storage.adapter;
    if ((await adapter.stat(directory))?.type !== 'folder') return 0;
    let bytes = 0;
    const folders = [directory];
    while (folders.length) {
      checkActive();
      const folder = folders.pop()!;
      const { files, folders: children } = await adapter.list(folder);
      for (const path of files) {
        checkActive();
        const stat = await adapter.stat(path);
        if (stat?.type === 'file') bytes += stat.size;
      }
      const gitDirectory = folder === directory || (files.includes(`${folder}/HEAD`) && children.includes(`${folder}/objects`));
      for (const child of children) if (!gitDirectory || child !== `${folder}/lfs`) folders.push(child);
    }
    return bytes;
  }
  async showGitStorage(measured?: number) {
    const key = this.gitStorageKey();
    const checkBinding = () => {
      if (key !== this.gitStorageKey()) throw new Error('仓库已变化，请重新检查');
    };
    const modal = new Modal(this.app);
    modal.titleEl.setText(tr('仓库空间'));
    const summary = modal.contentEl.createEl('p', { text: language() === 'en' ? 'Measuring local Git storage…' : '正在统计本机 Git 占用…', attr: { role: 'status' } });
    const controller = new AbortController();
    modal.onClose = () => { controller.abort(); };
    modal.open();
    let bytes: number;
    try { bytes = measured ?? await this.gitStorageBytes(controller.signal); checkBinding(); }
    catch (error) {
      if (!controller.signal.aborted && !this.stopped) summary.setText(message(error));
      return;
    }
    if (controller.signal.aborted || this.stopped) return;
    const size = bytes < 1024 ** 3 ? fileSizeLabel(bytes, 2) : `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
    summary.setText(language() === 'en' ? `Local Git data: ${size} (excluding LFS and working files).` : `本机 Git 数据占用 ${size}，已排除 LFS 对象和工作目录文件。`);
    if (!this.data.settings.parentBinding && this.data.settings.repositoryMode !== 'existing') {
      if (!this.engine.nativeHistory) modal.contentEl.createEl('p', { cls: 'eg-muted', text: tr('此设备可以预览保留结果。清理本机历史需要桌面 Git。') });
      const row = new Setting(modal.contentEl).setName(tr('本机历史保留条数'));
      const input = row.controlEl.createEl('input', { attr: { type: 'number', min: '1', max: '10000', step: '1', 'aria-label': tr('本机历史保留条数') } });
      input.value = '100';
      const output = modal.contentEl.createEl('p', { cls: 'eg-muted', attr: { role: 'status' } });
      const valid = () => /^\d+$/.test(input.value) && Number(input.value) >= 1 && Number(input.value) <= 10000;
      let selection: { minimum: number; head: string; count: number } | undefined;
      let cleaning = false;
      const preview = button(row.controlEl, '预览保留结果', async () => {
        selection = undefined; clean.hidden = true; input.disabled = true;
        output.setText(tr('正在读取提交历史…'));
        try {
          const minimum = Number(input.value);
          checkBinding();
          const head = this.engine.nativeHistory ? await this.engine.head() : undefined;
          const result = await this.engine.previewHistoryRetention(minimum, controller.signal);
          checkBinding();
          const bound = Boolean(this.data.settings.repository);
          if (!controller.signal.aborted && result.hasOlder && bound && head && head === await this.engine.head()) {
            selection = { head, count: result.count, minimum };
            clean.hidden = false;
          }
          if (!controller.signal.aborted) output.setText(result.hasOlder
            ? trf`预计保留 ${result.count} 条提交。`
            : trf`当前分支共有 ${result.count} 条本机历史，全部保留。`);
          if (selection) output.append(tr(' 清理后，较早版本只能从远端重新获取。'));
          else if (!controller.signal.aborted && result.hasOlder && !bound)
            output.append(' ' + tr('连接 Git 仓库并同步后，才能清理本机历史。'));
        } catch (error) {
          if (!controller.signal.aborted) output.setText(message(error));
        } finally { input.disabled = false; }
      }, false, () => cleaning || !valid());
      const clean = button(modal.contentEl, '确认清理本机历史', async () => {
        if (!selection) return;
        const { minimum, head, count } = selection;
        selection = undefined; cleaning = true;
        clean.hidden = true; input.disabled = true; preview.disabled = true;
        output.setText(tr('正在清理本机历史…'));
        try {
          checkBinding();
          const retained = await this.engine.cleanLocalHistory(minimum, head, count, () => key === this.gitStorageKey());
          output.setText(trf`已保留 ${retained} 条本机提交。空间回收时间取决于 Git。`);
          if (!controller.signal.aborted) {
            try {
              checkBinding();
              const updated = await this.gitStorageBytes(controller.signal);
              if (controller.signal.aborted) return;
              checkBinding();
              summary.setText(trf`本机 Git 数据占用 ${fileSizeLabel(updated, 2)}。`);
            } catch (error) {
              if (!controller.signal.aborted) summary.setText(trf`清理后空间统计失败 · ${message(error)}`);
            }
          }
        } catch (error) { if (!controller.signal.aborted) output.setText(message(error)); }
        finally { cleaning = false; input.disabled = false; preview.disabled = !valid(); }
      });
      clean.hidden = true;
      input.addEventListener('input', () => { selection = undefined; clean.hidden = true; output.empty(); preview.disabled = !valid(); });
    } else modal.contentEl.createEl('p', { cls: 'eg-muted', text: tr('历史清理仅适用于由 EasyNotesSync 管理的本地仓库。') });
    button(modal.contentEl, '查看历史', async () => { modal.close(); await this.openPage('历史与恢复'); });
  }
  private cleanupInProgress = false;
  private cleanupRetryAt = 0;
  historyCleanupBinding() {
    const s = this.data.settings;
    if (Platform.isMobile || !this.engine.nativeHistory || !s.repository || s.parentBinding || s.repositoryMode === 'existing') return '';
    try { return JSON.stringify([remoteConnection(s).url, s.branch]); } catch { return ''; }
  }
  async runHistoryCleanup() {
    const schedule = this.data.historyCleanup, settings = this.data.settings, startedAt = Date.now();
    const available = () => !document.hidden && !this.engine.transfers.paused;
    if (!schedule?.binding || this.stopped || !available() || this.cleanupInProgress || this.currentSync || this.engine.running ||
        startedAt < this.cleanupRetryAt) return;
    const days = settings.historyCleanupDays ?? 30, keep = settings.historyCleanupKeep ?? 100;
    if (!Number.isInteger(days) || days < 1 || days > 365 || !Number.isInteger(keep) || keep < 1 || keep > 10000 ||
        startedAt - schedule.last < days * 86400000) return;
    this.cleanupInProgress = true;
    const requested = () => !this.stopped && this.data.historyCleanup === schedule && this.historyCleanupBinding() === schedule.binding &&
      (settings.historyCleanupKeep ?? 100) === keep && (settings.historyCleanupDays ?? 30) === days;
    const active = () => requested() && available();
    try {
      if (!active() || await this.engine.transaction()) return;
      const head = await this.engine.head();
      if (!head) return;
      const result = await this.engine.previewHistoryRetention(keep);
      const currentHead = await this.engine.head();
      if (!active() || this.currentSync || this.engine.running || head !== currentHead) return;
      if (result.hasOlder) {
        const count = await this.engine.cleanLocalHistory(keep, head, result.count, active);
        await this.saveRecord({ id: crypto.randomUUID(), trigger: 'automatic', operation: '自动清理本机历史', startedAt,
          finishedAt: Date.now(), phase: 'idle', result: 'success', message: trf`已保留 ${count} 条本机提交。空间回收时间取决于 Git。` });
      }
      if (!requested()) return;
      const last = schedule.last;
      schedule.last = Date.now();
      try { await this.persist(); } catch (error) { schedule.last = last; throw error; }
      this.cleanupRetryAt = 0;
    } catch (error) {
      if (!active()) return;
      this.cleanupRetryAt = Date.now() + 24 * 3600000;
      await this.saveRecord({ id: crypto.randomUUID(), trigger: 'automatic',
        operation: '自动清理本机历史', startedAt, finishedAt: Date.now(), phase: 'prepare', result: 'failure', message: rawMessage(error, this.credentials()) });
    } finally { this.cleanupInProgress = false; }
  }
  private async checkGitSize() {
    if (this.stopped || this.checkingGitSize || this.data.dismissGitSizeWarning) return;
    this.checkingGitSize = true;
    const key = this.gitStorageKey();
    try {
      const bytes = await this.gitStorageBytes();
      if (this.stopped || key !== this.gitStorageKey()) return;
      if (bytes < 5 * 1024 ** 3) return;
      const modal = new Modal(this.app);
      modal.titleEl.setText(language() === 'en' ? 'Git repository storage' : 'Git 仓库存储');
      modal.contentEl.createEl('p', { text: language() === 'en'
        ? `This device's Git repository uses ${(bytes / 1024 ** 3).toFixed(2)} GiB. You can review its history.`
        : `本机 Git 仓库已占用 ${(bytes / 1024 ** 3).toFixed(2)} GiB，可以查看历史版本并考虑清理。` });
      let dismiss = false;
      new Setting(modal.contentEl).setName(language() === 'en' ? 'Do not remind me again' : '不再提醒')
        .addToggle(toggle => toggle.setValue(false).onChange(value => { dismiss = value; }));
      modal.onClose = () => {
        if (!dismiss || this.data.dismissGitSizeWarning) return;
        this.data.dismissGitSizeWarning = true;
        void this.persist().catch(error => {
          this.data.dismissGitSizeWarning = false;
          new Notice(trf`提醒设置保存失败 · ${message(error)}`);
        });
      };
      const actions = modal.contentEl.createDiv({ cls: 'eg-actions' });
      button(actions, '仓库空间', async () => {
        modal.close(); await this.showGitStorage(key === this.gitStorageKey() ? bytes : undefined);
      });
      button(actions, language() === 'en' ? 'Close' : '关闭', async () => {
        modal.close();
      });
      modal.open();
    } catch (error) {
      if (!this.stopped) this.engine.report(`Git 仓库大小检查失败 · ${rawMessage(error)}`);
    } finally { this.checkingGitSize = false; }
  }
  async persist() {
    if (this.stopped) throw new Error('插件已卸载，设置未写入');
    const task = this.settingsWrites.then(async () => {
      if (this.stopped) throw new Error('插件已卸载，设置未写入');
      await this.saveData(this.data);
    });
    this.settingsWrites = task.catch(() => {});
    await task;
  }
  async exportPortable() {
    const data = exportPortableSettings(this.data.language ?? 'zh', this.data.settings);
    const json = JSON.stringify(data, null, 2) + '\n';
    const bytes = new TextEncoder().encode(json);
    checkSettingsFileSize(bytes.length);
    const digest = await hashBytes(bytes);
    const vault = this.app.vault;
    const existing = vault.getAbstractFileByPath(settingsFilename);
    if (!existing) await vault.create(settingsFilename, json);
    else if (existing instanceof TFile) {
      checkSettingsFileSize(existing.stat.size);
      await vault.process(existing, before => { parsePortable(before); return json; });
    } else throw new Error('本插件配置 JSON 格式或数值无效');
    const previous = this.data.lastPortableHash;
    this.data.lastPortableHash = digest;
    try { await this.persist(); }
    catch (error) {
      if (this.data.lastPortableHash === digest) this.data.lastPortableHash = previous;
      throw error;
    }
  }
  private manualImportPending = false;
  async stagePortable(json: string, fromSync = false) {
    if (fromSync && (this.manualImportPending || !this.data.readPortableOnSync)) return;
    checkSettingsFileSize(json.length);
    const bytes = new TextEncoder().encode(json);
    checkSettingsFileSize(bytes.length);
    const digest = fromSync ? await hashBytes(bytes) : undefined;
    if (fromSync && (this.manualImportPending || this.data.lastPortableHash === digest || !this.data.readPortableOnSync)) return;
    const next = parsePortable(json);
    const current = portableSettings(this.data.language ?? 'zh', this.data.settings);
    const effective = portableSettings(next.language, applyPortable(this.data.settings, next));
    const changed = JSON.stringify(effective) !== JSON.stringify(current);
    const previous = this.data.pendingPortable, previousHash = this.data.lastPortableHash;
    const previousManual = this.manualImportPending;
    this.data.pendingPortable = changed ? next : undefined;
    if (fromSync) this.data.lastPortableHash = digest;
    else this.manualImportPending = changed;
    try { await this.persist(); }
    catch (error) {
      if (this.data.pendingPortable === (changed ? next : undefined) && (!fromSync || this.data.lastPortableHash === digest)) {
        this.data.pendingPortable = previous;
        this.data.lastPortableHash = previousHash;
        this.manualImportPending = previousManual;
      }
      throw error;
    }
    this.settingsTab.updateStatus();
    if (changed || !fromSync) new Notice(tr(changed ? '配置已导入，请重启 Obsidian 以加载设置' : '本插件配置已是最新'));
  }
  async open(tab?: Tab, path = '', revision?: string) {
    if (this.restoringViews) await this.restoringViews;
    let leaf = this.app.workspace.getLeavesOfType(VIEW)[0];
    const create = !leaf;
    leaf ??= this.app.workspace.getRightLeaf(false) ?? this.app.workspace.getLeaf('tab');
    const initial = tab ? { tab, path, revision } : undefined;
    if (initial) this.initialPages.set(leaf, initial);
    try {
      if (create) await leaf.setViewState({ type: VIEW, active: true });
      await leaf.loadIfDeferred?.();
      await this.replaceStaleView(leaf, VIEW);
      const view = leaf.view as SyncView;
      const change = initial && this.initialPages.get(leaf) === initial ? view.showPage(initial.tab, path, revision) : undefined;
      await Promise.all([this.app.workspace.revealLeaf(leaf), change]);
      view.containerEl.ownerDocument.defaultView?.focus();
      return view;
    } finally {
      if (this.initialPages.get(leaf) === initial) this.initialPages.delete(leaf);
    }
  }
  private async replaceStaleView(leaf: WorkspaceLeaf, type: typeof VIEW | typeof CONFLICT_VIEW) {
    const view = leaf.view;
    if (view instanceof SyncView && view.ownedBy(this)) return;
    const state = leaf.getViewState();
    await leaf.setViewState({ type: 'empty' });
    if (!this.stopped) await leaf.setViewState({ ...state, type });
  }
  async openSettings(section?: SettingsSection) {
    this.settingsTab.requestedSection = section;
    const settings = (this.app as typeof this.app & { setting: { open(): void; openTabById(id: string): void } }).setting;
    settings.open();
    settings.openTabById(this.manifest.id);
    this.settingsTab.ensureSection(section);
    await this.settingsTab.renderTask;
  }
  private registerLocalizedCommands() {
    this.addCommand({ id: 'open', name: tr('打开同步页面'), callback: () => void this.open() });
    this.addCommand({ id: 'sync', name: tr('保存并同步'), callback: () => void this.synchronize(true) });
    this.addCommand({ id: 'conflicts', name: tr('打开冲突处理'), callback: () => void this.openPage('需要处理') });
    this.addCommand({ id: 'file-diff', name: tr('查看当前笔记改动'), checkCallback: checking => {
      const file = this.app.workspace.getActiveFile();
      if (!file) return false;
      if (!checking) void this.openFileDiff(file.path).catch(error => new Notice(message(error)));
      return true;
    } });
    this.addCommand({ id: 'file-history', name: tr('查看当前笔记历史'), checkCallback: checking => {
      const file = this.app.workspace.getActiveFile();
      if (!file) return false;
      if (!checking) void this.openPage('历史与恢复', file.path).catch(error => new Notice(message(error)));
      return true;
    } });
    this.addCommand({ id: 'selection-history', name: tr('查看所选段落最后修改记录'), editorCallback: (editor, view) => {
      if (view.file) this.showLineHistory(view.file.path, editor);
    } });
  }
  languageSwitch(parent: HTMLElement) {
    const target: Language = language() === 'zh' ? 'en' : 'zh';
    const control = button(parent, target === 'en' ? 'EN' : '中', async () => {
      const previous = this.data.language;
      this.data.language = target;
      try { await this.persist(); } catch (error) { this.data.language = previous; throw error; }
      this.settingsTab.rememberDrafts();
      const views = this.openViews().filter(leaf => leaf.view instanceof SyncView);
      const restoreViews = views.map(leaf => captureDrafts((leaf.view as SyncView).contentEl));
      setLanguage(target);
      this.statusElement?.setText(`${tr(this.provider.name)} · ${formatDiagnostic(this.engine?.status ?? '准备中')}`);
      for (const id of ['open', 'sync', 'conflicts', 'logs', 'file-diff', 'file-history', 'selection-history']) this.removeCommand?.(id);
      this.registerLocalizedCommands();
      const doc = control.ownerDocument;
      const restoreFocus = control.isConnected && !control.closest('[hidden]') &&
        (doc.activeElement === control || doc.activeElement === doc.body);
      await this.settingsTab.render();
      if (restoreFocus && doc.activeElement === doc.body) {
        this.settingsTab.containerEl.querySelector<HTMLElement>('[data-eg-settings-navigation]:not([hidden]) .eg-language-switch')?.focus({ preventScroll: true });
      }
      for (let i = 0; i < views.length; i++) {
        await (views[i].view as SyncView).render();
        restoreViews[i]();
      }
    });
    control.addClass('eg-language-switch');
    const label = tr(target === 'en' ? '切换到英文' : '切换到中文');
    control.setAttribute('aria-label', label);
    control.setAttribute('title', label);
    control.setAttribute('lang', target);
  }
  async openPage(tab: Tab, path = '') {
    if (tab === '需要处理') {
      this.openingConflictDocument ??= this.openConflictDocument().finally(() => { this.openingConflictDocument = undefined; });
      await this.openingConflictDocument;
      return;
    }
    await this.open(tab, path);
  }
  private async openConflictDocument() {
    if (this.restoringViews) await this.restoringViews;
    const workspace = this.app.workspace;
    let leaf = workspace.getLeavesOfType(CONFLICT_VIEW)[0];
    const existing = Boolean(leaf);
    if (!leaf) {
      leaf = workspace.getLeaf('tab');
      await leaf.setViewState({ type: CONFLICT_VIEW, active: true });
    }
    await leaf.loadIfDeferred?.();
    await this.replaceStaleView(leaf, CONFLICT_VIEW);
    if (existing && leaf.view instanceof ConflictDocumentView) await leaf.view.refreshOnOpen();
    await workspace.revealLeaf(leaf);
  }
  async openFileDiff(path: string) {
    await this.saveOpenNotes();
    const view = await this.open();
    const head = await this.engine.head();
    await view.compareCurrent(path, head ?? null);
  }
  async includeFile(path: string, folder = false) {
    await this.saveOpenNotes(); await this.engine.includePath(path, folder, 'local'); await this.persist();
    new Notice(tr('已取消本机忽略'));
    await this.openPage('同步');
  }
  async ignoreDialog(path: string, folder = false) {
    const modal = new Modal(this.app); modal.titleEl.setText(folder ? tr('忽略文件夹') : tr('忽略文件'));
    const affected = (await this.engine.committedFiles()).filter(file => file === path || folder && file.startsWith(path + '/'));
    modal.contentEl.createEl('p', { text: path });
    modal.contentEl.createEl('p', { text: affected.length && this.data.settings.parentBinding ? tr('请在上级仓库的 Git 客户端停止跟踪文件') : affected.length ? trf`${affected.length} 个文件已经进入历史，添加忽略规则后仍会跟踪。可选择下方的停止跟踪操作。` : tr('添加规则后，匹配的新文件将从同步列表中排除。') });
    button(modal.contentEl, '添加到共享 .gitignore', async () => {
      await this.saveOpenNotes();
      const expected = await this.engine.storage.adapter.exists('.gitignore') ? await this.engine.storage.read('.gitignore') : null;
      const original = new TextDecoder().decode(expected ?? new Uint8Array());
      const rule = exclusionRule(path, folder);
      const updated = original.split(/\r?\n/).includes(rule) ? original : original.trimEnd() + '\n' + rule + '\n';
      await this.engine.updateIgnoreFile('.gitignore', expected, updated);
      modal.close(); await this.openPage('同步');
    });
    if (affected.length && !this.data.settings.parentBinding) {
      modal.contentEl.createEl('p', { text: tr('当前修改会保存到历史。推送后，远程分支将移除这些文件。本机和使用 EasyNotesSync 同步的设备会保留已有副本。其他 Git 客户端拉取时可能删除本地副本。') });
      button(modal.contentEl, '确认停止跟踪并保留本地文件', async () => {
        await this.saveOpenNotes(); await this.engine.stopTracking(path, folder); modal.close();
        await this.openPage('同步');
      });
    }
    modal.open();
  }
  async editIgnoreFile(path: string) {
    const expected = await this.engine.storage.adapter.exists(path) ? await this.engine.storage.read(path) : null;
    const local = path === this.engine.localGitIgnorePath;
    this.showIgnoreEditor(path, expected, local, text => this.engine.updateIgnoreFile(path, expected, text));
  }
  private showIgnoreEditor(path: string, expected: Uint8Array | null, local: boolean, save: (text: string) => Promise<void>) {
    const modal = new Modal(this.app); modal.titleEl.setText(trf`编辑 ${path}`); modal.modalEl.addClass('eg-modal');
    applyDeviceLayout(modal.modalEl);
    const editor = modal.contentEl.createEl('textarea', { cls: 'eg-editor', attr: { 'aria-label': trf`${path} 规则` } });
    editor.value = path === '.gitignore' && !expected ? sharedIgnoreDefaults('') : new TextDecoder().decode(expected ?? new Uint8Array());
    button(modal.contentEl, local ? '保存本机规则' : '保存共享规则', async () => {
      if (this.syncing || this.engine.running) throw new Error('请先完成当前同步');
      await save(editor.value);
      modal.close();
    }, true); modal.open();
  }
  async editLocalGitIgnore() {
    const path = this.engine.localGitIgnorePath;
    if (path) { await this.editIgnoreFile(path); return; }
    if (!this.engine.parentIgnoreEditor) throw new Error('此设备无法访问已绑定的上级仓库');
    const editor = await this.engine.parentIgnoreEditor();
    this.showIgnoreEditor('.git/info/exclude', editor.expected, true, text => this.engine.exclusive(() => editor.save(text), { repository: false }));
  }
  showLineHistory(path: string, editor: Editor) {
    const from = editor.getCursor('from');
    const to = editor.getCursor('to');
    let first = from.line;
    let last = to.line;
    if (editor.somethingSelected()) {
      if (to.ch === 0 && last > first) last--;
    } else if (editor.getLine(first).trim()) {
      while (first > 0 && editor.getLine(first - 1).trim()) first--;
      while (last + 1 < editor.lineCount() && editor.getLine(last + 1).trim()) last++;
    }
    const modal = new Modal(this.app); modal.titleEl.setText(tr('段落最后修改记录'));
    modal.modalEl.addClass('eg-modal');
    applyDeviceLayout(modal.modalEl);
    const controller = new AbortController();
    modal.onClose = () => controller.abort();
    modal.contentEl.createEl('p', { text: tr('正在按当前文件路径追溯所选内容…'), attr: { role: 'status' } });
    const text = editor.getValue();
    modal.open();
    void lineHistory(this.engine, path, text, first, last, controller.signal).then(origins => {
      if (controller.signal.aborted) return;
      modal.contentEl.empty();
      modal.contentEl.createEl('p', { text: trf`${path} · 第 ${first + 1}–${last + 1} 行` });
      for (const origin of origins) {
        const row = modal.contentEl.createDiv({ cls: 'eg-history' });
        row.createEl('p', { text: trf`第 ${origin.line} 行 · ${origin.author}${origin.timestamp ? ' · ' + date(origin.timestamp) : ''}` });
        row.createEl('pre', { text: origin.text });
        row.createEl('p', { text: origin.message });
        const revision = origin.oid;
        if (revision) button(row, trf`查看版本 ${revision.slice(0, 7)}`, async () => {
          modal.close(); await this.open('历史与恢复', path, revision);
        });
      }
    }).catch(error => {
      if (!controller.signal.aborted) { modal.contentEl.empty(); modal.contentEl.createEl('p', { text: message(error), cls: 'eg-error' }); }
    });
  }
  private hasSyncTarget() {
    const settings = this.data.settings;
    return Boolean(this.cloud || settings.repository && (settings.parentBinding || this.token));
  }
  private automaticSyncDue(now: number) {
    if (this.currentSync || this.stopped || document.hidden || this.engine.running || this.engine.transfers.paused) return false;
    const settings = this.data.settings;
    return this.hasSyncTarget() && settings.autoSync && now >= this.retryAfter &&
      (settings.retryPending || due({ ...settings, lastSuccess: Math.max(settings.lastSuccess, this.lastAutoCheck) }, now));
  }
  async tick() {
    if (this.autoChecking || !this.automaticSyncDue(Date.now())) return;
    this.autoChecking = true;
    try { if ((await this.engine.transaction())?.conflicts.length) return; }
    catch (error) { this.engine.report(`同步记录读取失败 · ${message(error)}`); return; }
    finally { this.autoChecking = false; }
    const now = Date.now();
    if (!this.automaticSyncDue(now)) return;
    this.lastAutoCheck = now;
    await this.synchronize(false);
  }
  synchronize(manual: boolean, description = '', onSaved?: () => void): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.currentSync) {
      if (manual && this.prechecking) {
        this.queuedManualSync ??= this.currentSync.then(() => this.synchronize(true, description, onSaved))
          .finally(() => { this.queuedManualSync = undefined; });
        return this.queuedManualSync;
      }
      return this.currentSync;
    }
    if (this.engine.running) {
      if (manual) new Notice(tr('已有操作正在进行，完成后可以同步'));
      return Promise.resolve();
    }
    this.currentSync = Promise.resolve().then(() => this.performSync(manual, description, onSaved)).finally(() => { this.currentSync = undefined; this.activeRecordId = ''; this.updateSyncControls(); });
    this.updateSyncControls();
    return this.currentSync;
  }
  private async pickLargeAttachment(oid: string, size: number): Promise<File | null> {
    if (this.stopped) return null;
    const cachedPath = this.engine.lfs.objectPath(oid);
    const cached = await this.engine.storage.adapter.exists(cachedPath);
    if (this.stopped) return null;
    return new Promise(resolve => {
      const modal = new Modal(this.app); this.filePickers.add(modal);
      modal.titleEl.setText(tr('选择大附件'));
      const name = this.engine.lfsName(oid);
      modal.contentEl.createEl('p', { text: name ? trf`请选择原文件：${name}` : trf`请选择要上传的原文件（${(size / 1048576).toFixed(1)} MiB）。` });
      modal.contentEl.createEl('p', { text: tr('将创建并校验临时副本，需要额外空间；完成后自动清理。'), cls: 'eg-muted' });
      if (cached) {
        modal.contentEl.createEl('p', { text: tr('原文件已改变时，可选择笔记库隐藏目录中的缓存副本。'), cls: 'eg-muted' });
        button(modal.contentEl, '复制缓存位置', async () => navigator.clipboard.writeText(cachedPath));
      }
      const input = modal.contentEl.createEl('input', { attr: { type: 'file', 'aria-label': tr('选择大附件原文件') } });
      input.hidden = true;
      let selected: File | null = null;
      input.addEventListener('change', () => { selected = input.files?.[0] ?? null; if (selected) modal.close(); });
      button(modal.contentEl, '选择文件', async () => input.click(), true);
      button(modal.contentEl, '取消', async () => modal.close());
      modal.onClose = () => { this.filePickers.delete(modal); resolve(selected); };
      modal.open();
    });
  }
  private async confirmTrackedMigration(items: { path: string; channel: 'cloud' | 'ignore' }[]): Promise<boolean> {
    return new Promise(resolve => {
      const modal = new Modal(this.app); modal.titleEl.setText(tr('更新文件存储位置'));
      modal.contentEl.createEl('p', { text: trf`这些文件将从 Git 当前版本移除，本机文件会保留。请先更新其他设备上的 ${PLUGIN_NAME}，旧版可能将此变更识别为删除。其他 Git 工具也可能删除对应的本地文件，请先备份。` });
      const list = modal.contentEl.createEl('ul');
      for (const item of items.slice(0, 20)) list.createEl('li', { text: `${item.path} · ${tr(item.channel === 'cloud' ? '网盘' : '忽略')}` });
      if (items.length > 20) modal.contentEl.createEl('p', { text: trf`还有 ${items.length - 20} 个文件` });
      let accepted = false;
      modal.onClose = () => resolve(accepted);
      button(modal.contentEl, '暂不迁移', async () => modal.close());
      button(modal.contentEl, '其他设备已更新，继续', async () => { accepted = true; modal.close(); });
      modal.open();
    });
  }
  private async confirmCloudGitMigration(path: string): Promise<boolean> {
    return new Promise(resolve => {
      const modal = new Modal(this.app);
      modal.titleEl.setText(tr('更新文件存储位置'));
      modal.contentEl.createEl('p', { text: path });
      modal.contentEl.createEl('p', { text: tr('此文件将从网盘同步迁回 Git。本机文件会保留，请先更新其他设备上的 EasyNotesSync。') });
      let accepted = false;
      modal.onClose = () => resolve(accepted);
      button(modal.contentEl, '暂不迁移', async () => modal.close());
      button(modal.contentEl, '其他设备已更新，继续', async () => { accepted = true; modal.close(); });
      modal.open();
    });
  }
  private bindingDialog?: Modal;
  private confirmedBinding = '';
  private deferredBinding = '';
  private async verifySyncDestination(manual: boolean, description: string, onSaved?: () => void) {
    const settings = this.data.settings;
    if (!settings.repository || settings.repositoryMode === 'existing') return true;
    const local = await this.engine.existingRepository();
    if (!local) return true;
    const bound = remoteConnection(settings);
    if (local.url === bound.url && local.remoteBranch === settings.branch) return true;
    const bindingKey = (url: string, detected: typeof local) =>
      JSON.stringify([url, settings.branch, detected.url, detected.branch, detected.remote, detected.remoteBranch]);
    const key = bindingKey(bound.url, local);
    if (this.confirmedBinding === key) return true;
    this.engine.report(tr('仓库绑定不一致，请确认同步目标'));
    if (this.bindingDialog || (!manual && this.deferredBinding === key)) return false;
    this.deferredBinding = key;
    const modal = new Modal(this.app);
    this.bindingDialog = modal;
    modal.titleEl.setText(tr('确认同步目标'));
    new Setting(modal.contentEl).setName(tr('插件当前绑定')).setDesc(`${bound.provider.name} · ${bound.repository} · ${settings.branch}`);
    const branches = local.branch === local.remoteBranch ? local.branch : `${local.branch} → ${local.remote}/${local.remoteBranch}`;
    new Setting(modal.contentEl).setName(tr('笔记库的 Git 仓库')).setDesc(`${providers[local.provider].name} · ${local.repository} · ${branches}`);
    const actions = modal.contentEl.createDiv({ cls: 'eg-actions' });
    const check = async () => {
      if (this.currentSync) await this.currentSync;
      const latest = await this.engine.existingRepository();
      if (!settings.repository || settings.repositoryMode || !latest ||
          bindingKey(remoteConnection(settings).url, latest) !== key)
        throw new Error('仓库已变化，请重新检查');
    };
    button(actions, '暂不处理', async () => modal.close());
    button(actions, '解绑插件仓库', async () => { await check(); await this.unbindRepository(); modal.close(); await this.openSettings('连接与仓库'); });
    let privateRepoExists = false;
    try { privateRepoExists = await this.engine.storage.adapter.exists(GITDIR); }
    catch (error) {
      modal.contentEl.createEl('p', { text: tr('无法检查插件的本地仓库') + ' · ' + message(error), cls: 'eg-error', attr: { role: 'alert' } });
    }
    if (privateRepoExists) button(actions, '移除插件的本地仓库', async () => {
      await check();
      this.confirmArchivePrivateGit(async () => { modal.close(); await this.openSettings('连接与仓库'); });
    });
    button(actions, '继续使用插件绑定', async () => {
      await check(); this.confirmedBinding = key; modal.close(); await this.synchronize(true, description, onSaved);
    });
    modal.onClose = () => { this.bindingDialog = undefined; };
    modal.open();
    return false;
  }
  private async performSync(manual: boolean, description: string, onSaved?: () => void) {
    if (!this.data.settings.repository && !this.cloud) {
      await this.open(manual ? '同步' : undefined);
      return;
    }
    try { if (!await this.verifySyncDestination(manual, description, onSaved)) return; }
    catch (error) { this.engine.report(message(error)); if (manual) new Notice(message(error)); return; }
    if (this.stopped) return;
    if (this.engine.reconcileFileIndex?.()) this.cloud?.reconcileFileIndex?.();
    const initialCredentials = this.credentials();
    const destinationId = this.syncDestinationId();
    const parentMigrationWarning = '上级仓库的待迁移文件已跳过，其他文件可继续同步。';
    const handoffJournal = `.easy-github/cloud-git-handoff-${destinationId}.json`;
    const removalJournal = `.easy-github/git-cloud-handoff-${destinationId}.json`;
    type Handoff = { path: string; oid: string; head: string; commit: string };
    type Removal = { path: string; head: string; commit: string; gitBlob: string };
    const syncCredentials = () => [...initialCredentials, ...this.credentials()];
    if (!manual) {
      const precheckStarted = Date.now();
      this.prechecking = true;
      this.showPrecheckStep('正在检查同步记录');
      try {
        const initialTransaction = await this.engine.transaction();
        if (this.stopped) return;
        if (initialTransaction?.externalMerge) {
          this.engine.report('合并等待手动处理，自动同步已跳过');
          this.lastAutoCheck = Date.now();
          this.retryAfter = this.lastAutoCheck + this.data.settings.intervalMinutes * 60000;
          return;
        }
        this.showPrecheckStep('正在保存打开的笔记');
        await this.saveOpenNotes();
        if (this.stopped) return;
        this.showPrecheckStep('正在检查存储规则');
        await this.engine.refreshRoutingIgnores();
        if (this.stopped) return;
        const transaction = await this.engine.transaction();
        if (this.stopped) return;
        const migrations = this.data.settings.repository && !transaction ? await this.engine.routedTracked() : [];
        if (this.stopped) return;
        if (migrations.length && !this.data.settings.parentBinding) {
          this.lastAutoCheck = Date.now();
          this.retryAfter = this.lastAutoCheck + Math.max(1, this.data.settings.intervalMinutes) * 60000;
          const warning = '有文件需要更新存储位置，请先更新其他设备，再手动同步确认';
          if (!this.stopped && this.engine.status !== warning) this.engine.report(warning);
          return;
        }
        let pending = this.data.settings.retryPending || Boolean(transaction)
          || Boolean(this.cloud && this.data.settings.repository && (await this.engine.storage.json<Handoff>(handoffJournal)
            || this.data.settings.parentBinding && await this.engine.storage.json<Removal>(removalJournal)));
        if (!pending && this.cloud) {
          this.showPrecheckStep('正在检查网盘更新');
          pending = await this.cloud.needsSync();
        }
        if (this.stopped) return;
        let changed = pending;
        if (!pending && this.data.settings.repository) {
          this.showPrecheckStep('正在检查 Git 更新');
          changed = await this.engine.needsSync();
        }
        this.lastAutoCheck = Date.now();
        if (this.stopped) return;
        if (!changed && !this.data.settings.retryPending) {
          if (migrations.length && this.engine.status !== parentMigrationWarning) this.engine.report(parentMigrationWarning);
          for (const leaf of this.app.workspace.getLeavesOfType(VIEW)) {
            if (leaf.view instanceof SyncView) void leaf.view.refreshRemoteCheckTime();
          }
          return;
        }
      } catch (error) {
        if (this.stopped) return;
        this.retryAfter = Date.now() + this.retryDelayMinutes * 60000;
        this.data.settings.retryPending = true;
        if (!this.stopped) {
          const detail = rawMessage(error, syncCredentials());
          this.engine.report(detail.includes('需要网盘连接；当前尚未接通独立网盘') ? '同步失败，请查看日志' : detail);
          await this.saveRecord({ id: crypto.randomUUID(), destinationId, startedAt: precheckStarted, finishedAt: Date.now(), result: 'failure', phase: 'prepare', trigger: 'automatic', operation: '自动同步预检', message: detail });
          if (this.stopped) return;
          try { await this.persist(); }
          catch (saveError) { new Notice(trf`重试状态保存失败 · ${message(saveError, syncCredentials())}`, 8000); }
        }
        return;
      } finally {
        this.prechecking = false;
        this.showPrecheckStep('正在检查更新');
      }
    }
    let operation = '保存打开的笔记';
    const record: SyncRecord = { trigger: manual ? 'manual' : 'automatic', id: crypto.randomUUID(), destinationId, startedAt: Date.now(), finishedAt: 0,
      result: 'running', phase: 'prepare', message: '同步开始' };
    const cloud = this.cloud;
    const checkSync = () => {
      if (this.stopped) throw new Error('插件卸载时同步尚未完成，可以重试');
      if (this.cloud !== cloud) throw new Error('网盘连接已变化，请重试');
      if (this.syncDestinationId() !== destinationId) throw new Error('同步目标已变化，请重试');
    };
    const releaseHandoffs = async () => {
      if (!cloud?.releaseVerifiedGitHandoffs || !this.data.settings.repository || !this.engine.cloudOwned.size) return;
      checkSync();
      await this.engine.exclusive(async () => {
        checkSync();
        const released = await cloud.releaseVerifiedGitHandoffs((path, oid, commit) => {
          checkSync();
          return this.engine.cloudOwned.has(path) ? this.engine.verifyCloudGitHandoff(path, oid, commit) : Promise.resolve(false);
        });
        checkSync();
        if (!released.length) return;
        const next = new Set(this.engine.cloudOwned);
        for (const path of released) next.delete(path);
        await this.engine.storage.atomicJson('.easy-github/cloud-owned.json', [...next]);
        for (const path of released) {
          this.engine.cloudOwned.delete(path);
          this.engine.invalidateFile(path);
        }
      }, { repository: false });
    };
    this.activeRecordId = record.id;
    await this.saveRecord(record);
    try {
      this.engine.lastFailurePhase = 'prepare';
      checkSync();
      await this.saveOpenNotes();
      checkSync();
      operation = '更新 Git 忽略规则';
      await this.engine.refreshRoutingIgnores();
      checkSync();
      operation = '检查存储位置';
      await releaseHandoffs();
      const routed = this.data.settings.repository && !await this.engine.transaction() ? await this.engine.routedTracked() : [];
      let parentRemovalPath: string | undefined;
      let deferredRemovalPublish: (() => Promise<void>) | undefined;
      if (cloud && this.data.settings.parentBinding && this.engine.parentAdoptHandoff && this.engine.parentPushHandoff) {
        let removal = await this.engine.storage.json<Removal>(removalJournal);
        if (!removal && manual) {
          const candidate = routed.find(file => file.channel === 'cloud');
          if (candidate && await this.confirmTrackedMigration([candidate])) {
            checkSync();
            operation = '准备将 Git 文件迁往网盘';
            removal = { ...await this.engine.prepareParentCloudRemoval(candidate.path), path: candidate.path };
            checkSync();
            await this.engine.storage.atomicJson(removalJournal, removal);
          }
        }
        if (removal) {
          const { path, head, commit, gitBlob } = removal;
          operation = '将 Git 文件迁往网盘';
          try {
            const [existing] = await cloud.gitRemovalsForCommits([commit]);
            const announced = existing ?? await cloud.announceGitRemoval(path, head, commit, gitBlob);
            if (announced.path !== path || announced.head !== head || announced.gitBlob !== gitBlob) throw new Error('网盘中的 Git 迁移记录与本机不一致');
            checkSync();
            const localHead = await this.engine.head();
            let remoteAdvanced = false;
            if (localHead === head) {
              try { await this.engine.pushPreparedCloudGitCommit({ ...removal, direction: 'remove' }, async () => {
                checkSync();
                await cloud.stageVerifiedFile(path, announced.oid);
                checkSync();
              }); }
              catch (error) {
                if ((error as { code?: string }).code !== 'CLOUD_GIT_BASE_CHANGED') throw error;
                remoteAdvanced = true;
              }
            }
            let skippedRemoval = false;
            if (localHead === head || localHead === commit) {
              try {
                await this.engine.adoptPreparedParentRemoval(announced, async () => {
                  checkSync();
                  await cloud.verifyGitRemovalObject(announced);
                  checkSync();
                  if (!this.engine.cloudOwned.has(path)) {
                    await this.engine.storage.atomicJson('.easy-github/cloud-owned.json', [...this.engine.cloudOwned, path]);
                    this.engine.cloudOwned.add(path);
                    this.engine.invalidateFile(path);
                  }
                });
              } catch (error) {
                if (!remoteAdvanced || (error as { code?: string }).code !== 'CLOUD_GIT_HANDOFF_NOT_PUSHED') throw error;
                skippedRemoval = true;
              }
            } else skippedRemoval = !await this.engine.containsCloudGitCommit(commit);
            checkSync();
            const clearRemoval = async () => {
              checkSync();
              await this.engine.storage.remove(`${removalJournal}.tmp`);
              await this.engine.storage.remove(removalJournal);
            };
            if (skippedRemoval) await clearRemoval();
            else {
              const publish = async () => {
                await cloud.publishGitRemoval(commit, record => {
                  checkSync();
                  return this.engine.verifyPushedParentCloudRemoval(record);
                });
                await clearRemoval();
              };
              try { await publish(); }
              catch (error) {
                if ((error as { code?: string }).code !== 'CLOUD_HANDOFF_SYNC_REQUIRED') throw error;
                deferredRemovalPublish = publish;
              }
              parentRemovalPath = path;
            }
          } catch (error) {
            record.path = redact(path, syncCredentials());
            throw error;
          }
        }
      }
      const deferredParentMigrations = Boolean(this.data.settings.parentBinding && routed.some(file => file.path !== parentRemovalPath));
      const migrations = this.data.settings.parentBinding ? [] : routed;
      checkSync();
      if (migrations.length && (!manual || !await this.confirmTrackedMigration(migrations))) {
        const warning = '有文件需要更新存储位置，请先更新其他设备，再手动同步确认';
        record.result = 'interrupted'; record.message = warning; record.finishedAt = Date.now();
        if (!this.stopped) { this.engine.report(warning); if (manual) new Notice(tr(warning), 8000); }
        await this.saveRecord(record);
        return;
      }
      if (migrations.length) operation = '迁移文件';
      checkSync();
      if (migrations.some(item => item.channel === 'cloud')) {
        if (!cloud) throw new Error('请先连接网盘，再迁移已由 Git 跟踪的文件');
        await this.engine.exclusive(async () => {
          for (const item of migrations) if (item.channel === 'cloud') { checkSync(); await cloud.stageFile(item.path); }
        }, { repository: false });
      }
      checkSync();
      checkSync();
      if (migrations.length) await this.engine.migrateTracked(migrations.map(item => item.path));
      let gitCompleted = false;
      let parentAdoptedCommit: string | undefined;
      if (cloud && this.data.settings.repository &&
          (!this.data.settings.parentBinding || this.engine.parentAdoptHandoff && this.engine.parentPushHandoff)) {
        let handoff = await this.engine.storage.json<Handoff>(handoffJournal);
        const transaction = await this.engine.transaction();
        if (!handoff && manual && !parentRemovalPath && !deferredParentMigrations && !migrations.length && !transaction && this.engine.cloudOwned.size) {
          const candidates = await this.engine.cloudToGitCandidates();
          const owned = new Set(candidates.length ? await cloud.ownedPaths() : []);
          for (const path of candidates) {
            if (!owned.has(path)) continue;
            checkSync();
            operation = '准备将网盘文件迁回 Git';
            try {
              const [{ oid }] = await cloud.prepareGitHandoff([path]);
              checkSync();
              if (!await this.confirmCloudGitMigration(path)) break;
              checkSync();
              const prepared = await this.engine.prepareCloudGitCommit(path, oid);
              checkSync();
              handoff = { path, oid, ...prepared };
              await this.engine.storage.atomicJson(handoffJournal, handoff);
              break;
            } catch (error) {
              const code = (error as { code?: string }).code;
              if (code === 'CLOUD_HANDOFF_SYNC_REQUIRED') break;
              if (code !== 'CLOUD_HANDOFF_FILE_NOT_READY') throw error;
            }
          }
        }
        if (handoff) {
          const { path, head, oid, commit } = handoff;
          checkSync();
          operation = '将网盘文件迁回 Git';
          const localHead = await this.engine.head();
          let pushed = false;
          let remoteAdvanced = false;
          let migrationBlocked: string | undefined;
          if (!transaction && localHead === head) {
            try {
              await this.engine.pushPreparedCloudGitCommit(handoff, async () => {
                checkSync();
                const [{ oid: current }] = await cloud.prepareGitHandoff([path]);
                if (current !== oid) throw Object.assign(new Error('迁移文件已变化'), { code: 'CLOUD_HANDOFF_FILE_NOT_READY' });
                checkSync();
              });
              pushed = true;
            }
            catch (error) {
              const code = (error as { code?: string }).code;
              remoteAdvanced = code === 'CLOUD_GIT_BASE_CHANGED';
              if (code !== 'CLOUD_GIT_BASE_CHANGED' && code !== 'CLOUD_HANDOFF_SYNC_REQUIRED' && code !== 'CLOUD_HANDOFF_FILE_NOT_READY') throw error;
              migrationBlocked = rawMessage(error, syncCredentials());
            }
          }
          checkSync();
          if (this.data.settings.parentBinding && !transaction && (pushed || remoteAdvanced || localHead === commit)) {
            try {
              await this.engine.adoptPreparedParentHandoff(handoff);
              parentAdoptedCommit = commit;
            } catch (error) {
              if (!remoteAdvanced || (error as { code?: string }).code !== 'CLOUD_GIT_HANDOFF_NOT_PUSHED') throw error;
            }
            checkSync();
          }
          if (transaction || !await this.engine.verifyCloudGitHandoff(path, oid, commit)) {
            await this.engine.sync(description);
            gitCompleted = true;
          } else gitCompleted = !this.data.settings.parentBinding;
          checkSync();
          if (await this.engine.containsCloudGitCommit(commit)) {
            await cloud.publishGitHandoff([path], commit, (path, oid, commit) => {
              checkSync();
              return this.engine.verifyPushedCloudGitHandoff(path, oid, commit);
            });
            await releaseHandoffs();
          } else {
            record.operation = '迁移条件已变化，本次迁移已跳过。文件仍由网盘同步。';
            record.path = redact(path, syncCredentials());
            if (manual) new Notice(migrationBlocked ? formatDiagnostic(migrationBlocked) : tr(record.operation), 8000);
          }
          checkSync();
          await this.engine.storage.remove(`${handoffJournal}.tmp`);
          await this.engine.storage.remove(handoffJournal);
        }
      }
      if (cloud) {
        const synchronizeCloud = () => this.engine.exclusive(async () => {
          operation = '同步网盘';
          checkSync(); cloud.blockedPaths = new Set(await this.engine.committedFiles());
          try {
            const bases = await this.engine.pendingCloudBases();
            if (Object.keys(bases).length) {
              checkSync(); await cloud.importGitBases(bases); checkSync();
              await this.engine.clearCloudBases();
            }
            const origins = await this.engine.pendingCloudOrigins();
            if (Object.keys(origins).length) {
              checkSync(); await cloud.importGitOrigins(origins); checkSync();
              await this.engine.clearCloudOrigins();
            }
            checkSync();
            await cloud.sync(deferredRemovalPublish && parentRemovalPath ? { skipLocal: new Set([parentRemovalPath]) } : undefined);
            checkSync();
          }
          finally {
            for (const path of await cloud.ownedPaths()) this.engine.cloudOwned.add(path);
            await this.engine.storage.atomicJson('.easy-github/cloud-owned.json', [...this.engine.cloudOwned]);
          }
          this.engine.report(cloud.waitingForGitMigration ? `等待另一端上传 ${cloud.waitingForGitMigration} 个迁移文件` : '网盘同步完成');
        }, { repository: false });
        try { await synchronizeCloud(); }
        catch (error) {
          if ((error as { code?: string }).code !== 'GIT_CLOUD_OWNERSHIP' || !this.data.settings.repository) throw error;
          checkSync();
          operation = '同步 Git';
          await this.engine.sync(description); gitCompleted = true;
          await synchronizeCloud();
        }
      }
      checkSync();
      if (deferredRemovalPublish) {
        operation = '发布迁往网盘的文件';
        await deferredRemovalPublish();
      }
      if (cloud && this.data.settings.parentBinding) {
        for (const handoff of await cloud.pendingGitHandoffs()) {
          if (handoff.commit === parentAdoptedCommit) continue;
          checkSync();
          operation = '接收网盘迁回 Git 的文件';
          try { await this.engine.adoptPreparedParentHandoff(handoff); }
          catch (error) {
            record.path = redact(handoff.path, syncCredentials());
            throw error;
          }
        }
      }
      if (this.data.settings.repository && !gitCompleted) { operation = '同步 Git'; await this.engine.sync(description); }
      else this.data.settings.lastSuccess = Date.now();
      await releaseHandoffs();
      if (cloud?.waitingForGitMigration) this.engine.report(`等待另一端上传 ${cloud.waitingForGitMigration} 个迁移文件`);
      else if (deferredParentMigrations) {
        const deferred = routed.filter(file => file.path !== parentRemovalPath);
        record.operation = trf`已暂缓迁移 ${deferred.length} 个文件`;
        record.path = redact(deferred[0].path, syncCredentials());
        this.engine.report(parentMigrationWarning);
      }
      record.result = 'success'; record.phase = 'idle'; record.message = this.engine.status;
      if (!this.stopped && this.data.readPortableOnSync && !this.manualImportPending) {
        try {
          const storage = this.engine.storage;
          const file = await storage.adapter.stat(settingsFilename);
          if (file?.type === 'file' && !this.stopped && this.data.readPortableOnSync && !this.manualImportPending) {
            checkSettingsFileSize(file.size);
            const bytes = await (storage.readNativeRange ? storage.readNativeRange(settingsFilename, 0, file.size)
              : storage.adapter.getResourcePath ? readPortableResource(storage.adapter.getResourcePath(settingsFilename), file.size)
                : storage.read(settingsFilename));
            const after = await storage.adapter.stat(settingsFilename);
            if (after?.type === 'file') checkSettingsFileSize(after.size);
            if (after?.type !== 'file' || after.size !== file.size || after.mtime !== file.mtime ||
              after.ctime !== file.ctime || bytes.length !== file.size)
              throw new Error(`“${settingsFilename}”在读取期间发生变化`);
            if (!this.stopped) await this.stagePortable(new TextDecoder().decode(bytes), true);
          }
        } catch (error) { record.message += ' · ' + tr('本插件配置读取失败') + ' · ' + message(error); }
      }
      if (this.data.settings.repository && !this.stopped) onSaved?.();
      this.retryAfter = 0;
      this.data.settings.retryPending = false;
      if (manual && !this.stopped) new Notice(formatDiagnostic(this.engine.status));
    } catch (error) {
      record.operation = operation;
      const path = (error as { vaultPath?: unknown } | null)?.vaultPath;
      if (typeof path === 'string') record.path = redact(path, syncCredentials());
      record.result = 'failure'; record.phase = this.engine.lastFailurePhase; record.message = rawMessage(error, syncCredentials());
      this.retryAfter = Date.now() + this.retryDelayMinutes * 60000;
      this.data.settings.retryPending = true;
      if (!this.stopped) {
        const quietFailure = record.message.includes('需要网盘连接；当前尚未接通独立网盘');
        let pending = false;
        try {
          const transaction = await this.engine.transaction();
          pending = Boolean(transaction?.externalMerge || transaction?.conflicts.length
            || (await this.cloud?.conflicts())?.length
            || (this.data.settings.parentBinding && (await this.parentConflictState()).pending));
        } catch { /* Keep the original failure when conflict status cannot be read. */ }
        this.engine.report(pending ? '待处理冲突' : quietFailure ? '同步失败，请查看日志' : record.message);
        if (manual && !pending) new Notice(quietFailure ? tr('同步失败，请查看日志') : message(error, syncCredentials()), 8000);
      }
    }
    if (this.stopped) {
      record.result = 'interrupted'; record.finishedAt = Date.now();
      record.message = '插件卸载时同步尚未完成，可以重试';
      await this.saveRecord(record); return;
    }
    try { await this.persist(); }
    catch (error) { new Notice(trf`同步结果设置保存失败 · ${message(error, syncCredentials())}`, 8000); }
    record.finishedAt = Date.now();
    await this.saveRecord(record);
    for (const leaf of this.openViews()) {
      if (leaf.view instanceof SyncView) leaf.view.refreshAfterSync();
    }
  }
  private async saveRecord(record: SyncRecord) {
    try { await this.records.save(record); this.recordError = ''; }
    catch (error) { this.recordError = message(error); }
  }
  async saveOpenNotes(): Promise<void> {
    const views: MarkdownView[] = [];
    this.app.workspace.iterateAllLeaves(leaf => { if (leaf.view instanceof MarkdownView) views.push(leaf.view); });
    for (const view of views) await view.save();
  }
  async connectToken(token: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (this.provider.id !== 'github') throw new Error('请在 GitHub 连接页面设置 GitHub 访问令牌');
    token = token.trim();
    if (!token) throw new Error('请先粘贴访问令牌');
    const temporary = new GitHub(send, () => token);
    const user = await temporary.user();
    signal?.throwIfAborted();
    if (!user || typeof user.login !== 'string' || !user.login.trim() || /[\r\n]/.test(user.login)
      || !Number.isSafeInteger(user.id) || user.id <= 0 || user.name !== null && typeof user.name !== 'string') throw new Error('GitHub 账号信息不完整，请重新连接');
    if (this.provider.id !== 'github') throw new Error('代码托管平台已更改，请在当前平台页面重新连接');
    await this.engine.exclusive(async () => {
      signal?.throwIfAborted();
      if (this.provider.id !== 'github') throw new Error('代码托管平台已更改，请在当前平台页面重新连接');
      const previousToken = this.app.secretStorage.getSecret(this.data.tokenSecret) ?? '';
      const previousSettings = { ...this.data.settings };
      this.app.secretStorage.setSecret(this.data.tokenSecret, token);
      if (!this.data.settings.authorName) this.data.settings.authorName = user.name || user.login;
      this.data.settings.authorEmail = `${user.id}+${user.login}@users.noreply.github.com`;
      try {
        await this.persist();
        if (signal?.aborted) {
          this.app.secretStorage.setSecret(this.data.tokenSecret, previousToken);
          Object.assign(this.data.settings, previousSettings);
          await this.persist(); signal.throwIfAborted();
        }
      }
      catch (error) {
        this.app.secretStorage.setSecret(this.data.tokenSecret, previousToken);
        Object.assign(this.data.settings, previousSettings); throw error;
      }
      this.engine.report(this.data.settings.repository ? 'GitHub 已连接，可以同步' : 'GitHub 已连接，请选择仓库');
    });
    return user.login;
  }
  async connectHostedAccount(username: string, credential: string) {
    const provider = this.provider.id;
    if (!['gitlab', 'gitee', 'codeup'].includes(provider)) throw new Error('当前平台不支持独立验证账号');
    username = username.trim(); credential = credential.trim();
    if (!credential) throw new Error('请先粘贴访问令牌');
    if ((provider === 'gitee' || provider === 'codeup') && (!username || /[\r\n:]/.test(username))) throw new Error('请填写正确的 Git 账号');
    if (provider === 'gitlab') await gitLabRepositories(send, credential);
    else if (provider === 'gitee') await giteeRepositories(send, credential);
    else await codeupRepositories(send, credential);
    await this.engine.exclusive(async () => {
      if (this.provider.id !== provider) throw new Error('代码托管平台已更改，请在当前平台页面重新连接');
      const previousSecrets = { ...this.data.providerSecrets };
      const previousUsername = this.data.settings.gitUsername;
      const key = previousSecrets[provider] || `easy-github-${provider}-${crypto.randomUUID()}`;
      const previousToken = this.app.secretStorage.getSecret(key) ?? '';
      this.app.secretStorage.setSecret(key, credential);
      this.data.providerSecrets = { ...previousSecrets, [provider]: key };
      this.data.settings.gitUsername = username;
      try { await this.persist(); }
      catch (error) {
        this.app.secretStorage.setSecret(key, previousToken);
        this.data.providerSecrets = previousSecrets; this.data.settings.gitUsername = previousUsername;
        throw error;
      }
    }, { repository: false });
  }
  async adoptExistingRepository() {
    await this.engine.exclusive(async () => {
      if (await this.engine.transaction()) throw new Error('请先完成当前同步');
      if (!this.data.settings.repositoryMode && await this.engine.storage.adapter.exists(`${GITDIR}/HEAD`)) throw new Error('此笔记库已有独立同步历史，请使用单独的笔记库接入现有 Git 仓库');
      const found = await this.engine.validateExisting();
      // Protect internal files before enabling the repository, so a failure
      // cannot leave an active connection that could publish plugin state.
      await this.engine.protectExistingFiles();
      const previous = { ...this.data.settings };
      const previousSecrets = { ...this.data.providerSecrets };
      Object.assign(this.data.settings, { repositoryMode: 'existing', existingRemote: found.remote, existingRemoteBranch: found.remoteBranch, provider: found.provider,
        repository: found.repository, branch: found.branch, lastSuccess: 0, retryPending: false,
        authorName: previous.authorName || found.authorName, authorEmail: previous.authorEmail || found.authorEmail });
      if (found.provider !== 'github') {
        this.data.providerSecrets ??= {};
        this.data.providerSecrets[found.provider] ||= `easy-github-${found.provider}-${crypto.randomUUID()}`;
      }
      try { await this.persist(); }
      catch (error) {
        Object.assign(this.data.settings, previous);
        for (const key of ['repositoryMode', 'existingRemote', 'existingRemoteBranch'] as const) {
          if (!Object.hasOwn(previous, key)) delete this.data.settings[key];
        }
        this.data.providerSecrets = previousSecrets;
        throw error;
      }
      this.engine.report('已接入本地 Git 仓库');
    }, { repository: false });
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW)) if (leaf.view instanceof SyncView) await leaf.view.render();
  }
  async selectProvider(provider: ProviderId) {
    providerFor({ provider });
    await this.engine.exclusive(async () => {
      if (provider === this.provider.id) return;
      if (this.data.settings.repository) throw new Error('请先解绑当前仓库');
      if (await this.engine.hasHistory()) throw new Error('当前笔记库已有同步历史，请在独立笔记库中选择其他平台');
      this.loginAbort?.abort();
      this.gitlabAbort?.abort();
      const previous = { ...this.data.settings };
      Object.assign(this.data.settings, { provider, repository: '', branch: 'main', gitUsername: '', lastSuccess: 0, retryPending: false });
      try { await this.persist(); }
      catch (error) { Object.assign(this.data.settings, previous); throw error; }
    });
  }
  async setGitHubClientId(value: string) {
    const next = value.trim();
    if (next === this.data.settings.clientId) return;
    this.loginAbort?.abort();
    const previous = this.data.settings.clientId;
    this.data.settings.clientId = next;
    try { await this.persist(); } catch (error) { if (this.data.settings.clientId === next) this.data.settings.clientId = previous; throw error; }
  }
  async setGitLabClientId(value: string) {
    const next = value.trim(); const previous = this.data.gitlabClientId ?? '';
    if (next === previous) return;
    this.gitlabAbort?.abort(); this.data.gitlabClientId = next;
    try { await this.persist(); } catch (error) { if (this.data.gitlabClientId === next) this.data.gitlabClientId = previous; throw error; }
  }
  async disconnectProvider() {
    this.loginAbort?.abort(); this.gitlabAbort?.abort();
    await this.engine.exclusive(async () => {
      const key = this.tokenSecret;
      if (key) this.app.secretStorage.setSecret(key, '');
    }, { repository: false });
  }
  confirmArchivePrivateGit(after: () => Promise<void>) {
    const settings = this.data.settings;
    const binding = JSON.stringify([settings.provider, settings.repository, settings.branch]);
    const modal = new Modal(this.app);
    modal.titleEl.setText(tr('移除插件的本地仓库'));
    new Setting(modal.contentEl).setName(settings.repository || tr('插件独立仓库')).setDesc(GITDIR);
    modal.contentEl.createEl('p', { text: tr('将旧历史和未完成的同步记录移到本地备份，并关闭自动同步。笔记、网盘和 GitHub Desktop 仓库会保留。') });
    const actions = modal.contentEl.createDiv({ cls: 'eg-actions' });
    button(actions, '取消', async () => modal.close());
    button(actions, '备份并移除', async () => {
      if (this.currentSync || this.engine.running) throw new Error('同步操作正在执行，请等待本次操作结束后解绑');
      if (binding !== JSON.stringify([settings.provider, settings.repository, settings.branch])) throw new Error('仓库已变化，请重新检查');
      const backup = await this.engine.archivePrivateGit(() => this.persist());
      this.confirmedBinding = ''; this.deferredBinding = '';
      modal.close();
      new Notice(tr('备份位置') + ' · ' + backup, 12000);
      await after();
    });
    modal.open();
  }
  async unbindRepository() {
    if (this.currentSync) throw new Error('同步操作正在执行，请等待本次操作结束后解绑');
    await this.engine.exclusive(async () => {
      const pending = await this.engine.transaction();
      if (this.data.settings.repositoryMode === 'existing') throw new Error('此笔记库使用现有 Git 仓库，暂不支持解绑，请使用新的笔记库');
      if (pending && !(pending.phase === 'merge' && pending.externalMerge && !pending.applied.length))
        throw new Error('请先完成当前同步');
      const previous = { ...this.data.settings };
      this.data.settings.repository = '';
      delete this.data.settings.parentBinding;
      this.data.settings.commitWholeRepository = false;
      if (pending) Object.assign(this.data.settings, { autoSync: false, syncOnOpen: false, retryPending: false });
      try { await this.persist(); } catch (error) { Object.assign(this.data.settings, previous); throw error; }
      if (pending) this.engine.report('已解绑仓库，未完成的合并记录已保留');
    }, { repository: false });
  }
  async connectRepository(repository: string, branch: string, username: string, password: string,
    options?: { gitlab?: GitLabSessionData; signal?: AbortSignal }) {
    options?.signal?.throwIfAborted();
    if (this.provider.id === 'github') throw new Error('请通过 GitHub 连接页面选择仓库');
    if (options?.gitlab && this.provider.id !== 'gitlab') throw new Error('GitLab 连接已变化，请重新登录');
    const candidate = { ...this.data.settings, repository: repository.trim(), branch: branch.trim(), gitUsername: username.trim() };
    if (!validBranch(candidate.branch)) throw new Error('分支名称格式不正确');
    const connection = remoteConnection(candidate);
    await this.engine.exclusive(async () => {
      options?.signal?.throwIfAborted();
      if (this.data.settings.repository && (connection.url !== remoteConnection(this.data.settings).url || candidate.branch !== this.data.settings.branch)) throw new Error('请先解绑当前仓库');
      if (await this.engine.hasHistory()
        && (!this.data.settings.repository || connection.url !== remoteConnection(this.data.settings).url || candidate.branch !== this.data.settings.branch)) {
        throw new Error('此笔记库已有同步历史，请使用新的笔记库连接其他仓库或分支');
      }
      if (!password && !options?.gitlab) await this.prepareGitAuth();
      const credential = options?.gitlab?.accessToken || password || this.token;
      const refs = await remoteRefs(send, candidate, credential);
      options?.signal?.throwIfAborted();
      if (options?.gitlab && (this.provider.id !== 'gitlab' || this.data.gitlabClientId !== options.gitlab.clientId)) throw new Error('GitLab 连接已变化，请重新登录');
      if (refs.length && !refs.some(ref => ref.ref === `refs/heads/${candidate.branch}`)) throw new Error('仓库中没有这个分支，请检查分支名称');
      const secrets = { ...this.data.providerSecrets };
      const key = secrets[connection.provider.id] || `easy-github-${connection.provider.id}-${crypto.randomUUID()}`;
      const previousToken = this.app.secretStorage.getSecret(key) ?? '';
      const previousSettings = { ...this.data.settings };
      const storedCredential = options?.gitlab ? GITLAB_SESSION_PREFIX + JSON.stringify(options.gitlab)
        : connection.provider.id === 'gitlab' && !password && previousToken.startsWith(GITLAB_SESSION_PREFIX) ? previousToken : credential;
      this.app.secretStorage.setSecret(key, storedCredential);
      this.data.providerSecrets = { ...secrets, [connection.provider.id]: key };
      Object.assign(this.data.settings, candidate, { repository: connection.url, autoSync: true });
      try {
        await this.persist();
        if (options?.signal?.aborted || options?.gitlab && this.data.gitlabClientId !== options.gitlab.clientId) {
          Object.assign(this.data.settings, previousSettings); this.data.providerSecrets = secrets;
          this.app.secretStorage.setSecret(key, previousToken); await this.persist();
          options?.signal?.throwIfAborted(); throw new Error('GitLab 连接已变化，请重新登录');
        }
      }
      catch (error) {
        Object.assign(this.data.settings, previousSettings); this.data.providerSecrets = secrets;
        this.app.secretStorage.setSecret(key, previousToken); throw error;
      }
      this.engine.report('仓库读取验证成功，可以保存并同步');
    });
  }
  async loginGitLab(repository: string, branch: string) {
    if (this.provider.id !== 'gitlab') throw new Error('请先选择 GitLab 平台');
    if (!validBranch(branch.trim())) throw new Error('分支名称格式不正确');
    remoteConnection({ ...this.data.settings, repository: repository.trim() });
    const clientId = (this.data.gitlabClientId ?? '').trim();
    this.gitlabAbort?.abort(); const controller = new AbortController(); this.gitlabAbort = controller;
    const login = await this.gitlabDevice.begin(clientId);
    if (controller.signal.aborted || this.stopped) return;
    if (this.provider.id !== 'gitlab' || this.data.gitlabClientId !== clientId) throw new Error('GitLab 连接已变化，请重新登录');
    const modal = new Modal(this.app); modal.titleEl.setText(tr('登录 GitLab'));
    modal.modalEl.addClass('easy-github', 'eg-modal');
    modal.contentEl.createEl('p', { text: tr('复制登录码，在 GitLab 页面确认。') });
    modal.contentEl.createEl('code', { text: login.userCode });
    button(modal.contentEl, '复制登录码', async () => navigator.clipboard.writeText(login.userCode));
    button(modal.contentEl, '打开 GitLab 登录', async () => { window.open(login.verificationUri); });
    const status = modal.contentEl.createEl('p', { text: tr('等待浏览器授权…'), cls: 'eg-muted', attr: { role: 'status' } });
    button(modal.contentEl, '取消', async () => modal.close());
    modal.onClose = () => controller.abort(); modal.open();
    const sensitive = [login.deviceCode];
    try {
      const token = await this.gitlabDevice.finish(login, controller.signal);
      sensitive.push(token.accessToken); if (token.refreshToken) sensitive.push(token.refreshToken);
      controller.signal.throwIfAborted();
      await this.connectRepository(repository, branch, '', '', { gitlab: { ...token, clientId }, signal: controller.signal });
      if (controller.signal.aborted || this.stopped) return;
      modal.close(); await this.settingsTab.render(); new Notice(tr('GitLab 已连接'));
    } catch (error) {
      if (!controller.signal.aborted && !this.stopped) { status.setText(message(error, sensitive)); status.addClass('eg-error'); }
    } finally { if (this.gitlabAbort === controller) this.gitlabAbort = undefined; }
  }
  async deviceLogin(): Promise<void> {
    if (this.provider.id !== 'github') throw new Error('请先选择 GitHub 平台');
    const clientId = this.data.settings.clientId.trim();
    if (!clientId) throw new Error('一键登录需要开发者提供 GitHub 应用 Client ID，请先使用访问令牌连接');
    this.loginAbort?.abort();
    const controller = new AbortController(); this.loginAbort = controller;
    const response = decodeJson<{ device_code: string; user_code: string; verification_uri: string; interval: number; expires_in: number }>(await send(
      'https://github.com/login/device/code', 'POST', { Accept: 'application/json', 'Content-Type': 'application/json' },
      JSON.stringify({ client_id: clientId, scope: 'repo admin:public_key' })));
    if (controller.signal.aborted || this.stopped) return;
    if (this.data.settings.clientId.trim() !== clientId) throw new Error('GitHub 应用配置已变化，请重新登录');
    if (typeof response.device_code !== 'string' || !response.device_code || typeof response.user_code !== 'string' || !response.user_code
      || response.verification_uri !== 'https://github.com/login/device' || !Number.isSafeInteger(response.interval) || response.interval < 1
      || !Number.isSafeInteger(response.expires_in) || response.expires_in <= 0 || !Number.isSafeInteger(Date.now() + response.expires_in * 1000)) throw new Error('GitHub 设备登录信息不完整或地址无效');
    const modal = new Modal(this.app);
    modal.titleEl.setText(tr('在 GitHub 完成登录'));
    modal.contentEl.createEl('p', { text: tr('打开 GitHub，输入下面的验证码并确认授权。') });
    modal.contentEl.createEl('pre', { text: response.user_code });
    button(modal.contentEl, '复制验证码并打开 GitHub', async () => {
      await navigator.clipboard.writeText(response.user_code); window.open(response.verification_uri);
    });
    modal.onClose = () => controller.abort(); modal.open();
    let interval = Math.max(5, response.interval);
    const deadline = Date.now() + response.expires_in * 1000;
    try {
      while (Date.now() < deadline && !controller.signal.aborted && !this.stopped) {
        await new Promise<void>(resolve => {
          const finish = () => { window.clearTimeout(handle); controller.signal.removeEventListener('abort', finish); resolve(); };
          const handle = window.setTimeout(finish, Math.min(interval * 1000, Math.max(0, deadline - Date.now()), 2147483647));
          controller.signal.addEventListener('abort', finish, { once: true });
          if (controller.signal.aborted) finish();
        });
        if (controller.signal.aborted) return;
        if (Date.now() >= deadline) break;
        const result = decodeJson<{ access_token?: string; error?: string }>(await send(
          'https://github.com/login/oauth/access_token', 'POST', { Accept: 'application/json', 'Content-Type': 'application/json' },
          JSON.stringify({ client_id: clientId, device_code: response.device_code, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' })));
        if (controller.signal.aborted || this.stopped) return;
        if (this.data.settings.clientId.trim() !== clientId) throw new Error('GitHub 应用配置已变化，请重新登录');
        if (result.access_token) { await this.connectToken(result.access_token, controller.signal); modal.close(); new Notice(tr('GitHub 已连接')); return; }
        if (result.error === 'slow_down') interval += 5;
        else if (result.error !== 'authorization_pending') throw new Error('授权已取消或过期，请重新登录');
      }
      if (!controller.signal.aborted) throw new Error('验证码已过期，请重新登录');
    } finally { modal.close(); }
  }
}

function rawMessage(error: unknown, credentials: Iterable<string> = []): string {
  const detail = error instanceof Error ? error.message : String(error);
  return redact(normalizeGitDiagnostic(detail), credentials).slice(0, 500);
}
function message(error: unknown, credentials: Iterable<string> = []): string { return formatDiagnostic(rawMessage(error, credentials)); }
function button(parent: HTMLElement, label: string, action: (wasFocused: boolean) => Promise<unknown>, primary = false, unavailable = () => false) {
  const element = parent.createEl('button', { text: label, cls: primary ? 'eg-button mod-cta' : 'eg-button' });
  if (Platform.isMobile) element.addClass('eg-touch-button');
  buttonLabel(element, label);
  element.disabled = unavailable();
  element.addEventListener('click', () => {
    if (element.dataset.egPending === 'true' || unavailable()) return;
    const wasFocused = element.ownerDocument.activeElement === element;
    element.dataset.egPending = 'true';
    element.disabled = true;
    void action(wasFocused).catch(error => new Notice(message(error), 8000)).finally(() => { delete element.dataset.egPending; element.disabled = unavailable(); });
  });
  return element;
}
function literalButton(parent: HTMLElement, label: string, action: () => Promise<unknown>) {
  const element = button(parent, label, action);
  buttonLabel(element, label, true);
  return element;
}
function submitFolderOnEnter(setting: Setting, create: HTMLButtonElement) {
  setting.controlEl.querySelector('input')?.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229 || event.repeat) return;
    event.preventDefault();
    create.click();
  });
}

function folderList(parent: HTMLElement, folders: { name: string; open: () => Promise<void> }[]) {
  const wrap = parent.createDiv({ cls: 'eg-folder-picker' });
  const search = wrap.createEl('input', { attr: { type: 'search', placeholder: tr('筛选文件夹'), 'aria-label': tr('筛选文件夹') } });
  const list = wrap.createDiv({ cls: 'eg-folder-list', attr: { role: 'group', 'aria-label': tr('子文件夹') } });
  const empty = wrap.createEl('p', { text: tr('没有匹配的文件夹'), cls: 'eg-muted', attr: { role: 'status' } });
  let matches = folders;
  const searchKey = (name: string) => name.normalize('NFC').toLocaleLowerCase();
  let searchKeys: string[] | undefined;
  let shown = 0;
  const more = button(wrap, '显示更多文件夹', async () => {
    const firstNew = shown;
    appendPage();
    (list.children[firstNew] as HTMLElement | undefined)?.focus();
  });
  function appendPage() {
    const end = Math.min(matches.length, shown + 20);
    for (; shown < end; shown++) {
      const folder = matches[shown];
      const row = literalButton(list, folder.name, folder.open);
      row.addClass('eg-folder-row');
      const icon = document.createElement('span'); icon.className = 'eg-folder-icon'; icon.setAttribute('aria-hidden', 'true'); setIcon(icon, 'folder'); row.prepend(icon);
      const arrow = row.createSpan({ cls: 'eg-folder-arrow', attr: { 'aria-hidden': 'true' } }); setIcon(arrow, 'chevron-right');
    }
    more.hidden = shown >= matches.length;
    empty.hidden = matches.length !== 0;
  }
  appendPage();
  search.addEventListener('input', () => {
    const query = searchKey(search.value.trim());
    if (query) {
      const keys = searchKeys ??= folders.map(folder => searchKey(folder.name));
      matches = folders.filter((_, index) => keys[index].includes(query));
    } else matches = folders;
    shown = 0;
    list.empty();
    list.scrollTop = 0;
    appendPage();
  });
}

class SyncView extends ItemView {
  tab: Tab = '同步';
  private historyFile = '';
  private historyLimit = 20;
  private stopHistoryScroll?: () => void;
  private historyPathsRead?: AbortController;
  private historyQuery = '';
  private historyAuthor = '';
  private historyFrom = '';
  private historyTo = '';
  private comparisonStart = '';
  private previewRequest = 0;
  private beginPreview(panel?: HTMLElement) {
    const request = ++this.previewRequest;
    const generation = this.generation;
    return () => request === this.previewRequest && generation === this.generation && (!panel || panel.isConnected);
  }
  private selectedCommit = '';
  private historyPath = '';
  private selectedChange = '';
  private comparisons: Comparison[] = [];
  private scrollPositions = new Map<string, number>();
  private currentScrollKey = '';
  private historyParents = new Map<string, number>();
  private commitTitleDraft = '';
  private commitBodyDraft = '';
  private pendingFileRefresh = false;
  private viewingChanges = false;
  private refreshingFiles = false;
  private statusRefreshTimer?: number;
  private queuedContentsRefresh = false;
  private status?: HTMLElement;
  private externalConflict = false;
  private parentScan?: { binding: string; started: number; state: ReturnType<EasyGitHub['parentConflictState']> };
  private summary?: HTMLElement;
  private remoteChecked?: HTMLElement;
  private remoteError = '';
  private stateGeneration = 0;
  private conflictChoices = new Map<string, { fingerprint: string; choices: Array<ConflictSide | undefined>; whole?: ConflictSide }>();
  private selectedConflict = '';
  private resolvedConflict = false;
  private pickerLimit = 20;
  private pendingConflictPreview?: Promise<unknown>;
  private conflictSession = '';
  private gitConflicts = 0;
  private cloudConflicts = 0;
  private transactionError = '';
  protected generation = 0;
  constructor(leaf: WorkspaceLeaf, protected plugin: EasyGitHub, initial?: PageTarget) {
    super(leaf);
    if (initial) this.selectPage(initial.tab, initial.path, initial.revision);
  }
  private groupStates = new Map<string, boolean>();
  getViewType() { return VIEW; }
  ownedBy(plugin: EasyGitHub) { return this.plugin === plugin; }
  getDisplayText() { return PLUGIN_NAME; }
  getIcon() { return 'git-branch'; }
  async onOpen() {
    this.viewingChanges = false;
    this.registerDomEvent(window, 'resize', () => applyDeviceLayout(this.contentEl));
    this.registerDomEvent(this.contentEl, 'focusout', event => {
      const next = event.relatedTarget as HTMLElement | null;
      if (this.pendingFileRefresh && !next?.closest?.('button')) window.setTimeout(() => this.refreshFiles(), 0);
    });
    await this.render();
  }
  async onClose() {
    this.stopHistoryScroll?.(); this.stopHistoryScroll = undefined;
    this.releasePageElements();
    this.scrollPositions.clear(); this.historyParents.clear(); this.groupStates.clear();
    this.currentScrollKey = '';
    window.clearTimeout(this.statusRefreshTimer);
    this.generation++;
    this.stateGeneration++;
    this.clearComparisons();
    this.conflictChoices.clear();
    this.selectedConflict = '';
    this.resolvedConflict = false;
    this.pickerLimit = 20;
  }
  private selectPage(tab: Tab, path: string, revision?: string) {
    this.viewingChanges = false;
    if (tab !== this.tab) this.parentScan = undefined;
    this.tab = tab;
    if (tab === '历史与恢复' && (path !== this.historyFile || revision)) {
      this.historyFile = path; this.historyLimit = 20; this.selectedCommit = revision ?? ''; this.historyPath = revision ? path : ''; this.comparisonStart = '';
    }
  }
  async showPage(tab: Tab, path = '', revision?: string) {
    this.selectPage(tab, path, revision);
    await this.render();
  }
  private async showVersions(direction: 'outgoing' | 'incoming') {
    const modal = new Modal(this.app);
    modal.titleEl.setText(direction === 'outgoing' ? tr('已保存待上传的版本') : tr('已知远程待合并版本'));
    modal.contentEl.createEl('p', { text: tr('正在读取版本…') });
    let closed = false; modal.onClose = () => { closed = true; }; modal.open();
    let previewRequest = 0;
    try {
      const first = await this.plugin.engine.versionPage(direction);
      if (closed) return;
      const pages = [first];
      let index = 0;
      const renderPage = () => {
        const page = pages[index], entries = page.entries;
        previewRequest++;
        modal.contentEl.empty();
        if (!entries.length) modal.contentEl.createEl('p', { text: tr('目前没有待处理版本') });
        if (page.hasMore || index > 0) {
          const nav = modal.contentEl.createDiv({ cls: 'eg-actions' });
          button(nav, '上一页', async () => { index--; renderPage(); }, false, () => index === 0);
          nav.createSpan({ text: String(index + 1) });
          button(nav, '下一页', async () => {
            const next = index + 1;
            const result = pages[next] ?? await page.nextPage!(20);
            if (closed || pages[index] !== page) return;
            pages[next] = result;
            page.nextPage = undefined;
            index = next; renderPage();
          }, false, () => !page.hasMore);
        }
        for (const entry of entries) {
          const row = modal.contentEl.createDiv({ cls: 'eg-history' });
          row.createEl('p', { text: `${entry.commit.author.name} · ${date(entry.commit.author.timestamp * 1000)}` });
          row.createEl('p', { text: entry.commit.message.trim() });
          const detail = row.createDiv();
          button(row, trf`查看修改 ${entry.oid.slice(0, 7)}`, async () => {
            const boundary = await this.plugin.engine.isHistoryBoundary(entry.oid);
            if (closed || pages[index] !== page) return;
            if (boundary) { detail.setText(tr('更早版本未保存在本机。')); return; }
            const parent = entry.commit.parent[0] ?? null;
            const files = await this.plugin.engine.changedFiles(parent, entry.oid);
            if (closed || pages[index] !== page) return;
            let start = 0;
            const draw = () => {
              detail.empty();
              for (const path of files.slice(start, start + 20)) literalButton(detail, path, async () => {
                const request = ++previewRequest;
                const active = () => !closed && detail.isConnected && request === previewRequest;
                try {
                  const sizes = await this.plugin.engine.historyComparisonSizes(path, parent, entry.oid);
                  if (!active() || this.sizeOnly(path, sizes, ['父版本', '所选版本'])) return;
                  const versions = await this.plugin.engine.comparison(path, parent, entry.oid, active);
                  if (versions && active()) this.compare(path, versions.previous, versions.current, ['父版本', '所选版本']);
                } catch (error) { if (active()) throw error; }
              });
              if (files.length <= 20) return;
              const actions = detail.createDiv({ cls: 'eg-actions' });
              button(actions, '上一页', async () => { previewRequest++; start -= 20; draw(); }, false, () => start === 0);
              actions.createSpan({ text: `${1 + start / 20} / ${Math.ceil(files.length / 20)}` });
              button(actions, '下一页', async () => { previewRequest++; start += 20; draw(); }, false, () => start + 20 >= files.length);
            };
            draw();
          });
        }
      };
      renderPage();
    } catch (error) { if (!closed) { modal.contentEl.empty(); modal.contentEl.createEl('p', { text: message(error), cls: 'eg-error' }); } }
  }
  private clearComparisons() {
    for (const comparison of this.comparisons) comparison.dispose();
    this.comparisons = [];
  }
  private comparison(parent: HTMLElement, path: string, previous: Uint8Array | null, current: Uint8Array | null, labels?: string[]) {
    const comparison = new Comparison(parent, this.plugin.engine, path, previous, current, labels);
    comparison.render(); this.comparisons.push(comparison);
  }
  refreshFiles() {
    if (!this.contentEl.isConnected) return;
    if (this.tab !== '同步' && this.tab !== '需要处理') { this.pendingFileRefresh = false; return; }
    if (this.plugin.engine.running) { this.pendingFileRefresh = true; return; }
    if (this.refreshingFiles) { this.pendingFileRefresh = true; return; }
    const active = this.contentEl.ownerDocument.activeElement;
    if (active && this.contentEl.contains(active) && active.matches('input, textarea, select')) {
      this.pendingFileRefresh = true;
      return;
    }
    this.pendingFileRefresh = false;
    this.refreshingFiles = true;
    void this.render().finally(() => {
      this.refreshingFiles = false;
      if (this.pendingFileRefresh) this.refreshFiles();
    });
  }
  refreshAfterSync() {
    this.parentScan = undefined;
    this.refreshFiles();
  }
  private get pauseStatus() {
    const transfers = this.plugin.engine.transfers;
    return transfers.paused ? (transfers.requests ? '暂停中' : '已暂停') : undefined;
  }
  private updateHeaderStatus() {
    const label = this.contentEl.querySelector<HTMLElement>('.eg-header-status');
    if (!label) return;
    const state = this.pauseStatus ?? (this.plugin.prechecking ? '正在检查更新' : this.plugin.syncing ? '正在同步'
      : this.plugin.engine.transfers.hasActiveTransfers ? '正在传输'
      : this.gitConflicts || this.cloudConflicts || this.externalConflict ? '待处理冲突' : this.plugin.data.settings.retryPending ? '同步失败' : !this.plugin.data.settings.repository && !this.plugin.cloud ? '未连接' : '空闲');
    if (label.textContent !== tr(state)) label.setText(tr(state));
  }
  protected get operationsBusy() { return this.plugin.syncing || this.plugin.engine.running; }
  updateSyncControls() {
    this.updateHeaderStatus();
    this.updateTransferState();
    const busy = this.operationsBusy;
    if (this.historyWaiting && !busy) {
      this.historyWaiting = false;
      if (this.tab === '历史与恢复' && this.contentEl.isConnected) void this.render();
    }
    for (const control of this.contentEl.querySelectorAll<HTMLButtonElement>('[data-eg-operation]')) {
      control.disabled = busy || control.dataset.egPending === 'true' || control.dataset.egBlocked === 'true';
    }
    if (this.tab === '需要处理') {
      for (const control of this.contentEl.querySelectorAll<HTMLInputElement | HTMLSelectElement>(
        '[data-eg-conflict-select], [data-eg-conflict-choice], [data-eg-conflict-all], [data-eg-cloud-choice]',
      )) control.disabled = busy;
    }
  }
  updateStatus(refreshContents = true) {
    this.status?.setText(formatDiagnostic(this.pauseStatus ?? this.plugin.engine.status));
    this.updateSyncControls();
    this.queuedContentsRefresh ||= refreshContents;
    if (this.statusRefreshTimer !== undefined) return;
    this.statusRefreshTimer = window.setTimeout(() => {
      this.statusRefreshTimer = undefined;
      const refresh = this.queuedContentsRefresh; this.queuedContentsRefresh = false;
      if (!this.contentEl.isConnected) return;
      if (this.tab === '传输') { void this.refreshTransfers(); return; }
      if (!this.plugin.engine.running && (refresh || this.pendingFileRefresh)) this.refreshFiles();
      else if (this.tab === '同步' && this.plugin.engine.running) void this.updateSummary();
    }, this.plugin.refreshIntervalSeconds * 1000);
  }
  private async updateSummary() {
    if (!this.plugin.data.settings.repository) return;
    const generation = ++this.stateGeneration;
    try {
      const state = await this.plugin.engine.state(null);
      if (generation !== this.stateGeneration) return;
      this.showState(state);
    } catch { /* The full page retains the journal error and settings entry. */ }
  }
  async refreshRemoteCheckTime() {
    const target = this.remoteChecked;
    if (!target?.isConnected || !this.plugin.data.settings.repository) return;
    const destination = this.plugin.syncDestinationId();
    try {
      const remoteCheckedAt = await this.plugin.engine.remoteCheckTime();
      if (target === this.remoteChecked && target.isConnected && destination === this.plugin.syncDestinationId() && remoteCheckedAt)
        target.setText(trf`远程检查时间　${date(remoteCheckedAt)}`);
    } catch { /* Keep the last displayed check time. */ }
  }
  private showState(state: SyncState) {
    this.gitConflicts = state.conflicts; this.updateHeaderStatus();
    if (!this.plugin.engine.running && !this.plugin.data.settings.retryPending) {
      let summary = this.plugin.engine.status;
      if (state.conflicts || this.cloudConflicts || this.externalConflict) summary = '待处理冲突';
      else if (state.localChanges) summary = '有修改等待保存并同步';
      else if (state.outgoing && state.incoming) summary = '本机与远程都有更新，等待同步';
      else if (state.outgoing) summary = '本地历史已保存，等待上传';
      else if (state.incoming) summary = '有远程更新等待同步';
      else if (state.localChanges === 0 && state.remoteCheckedAt) summary = '与上次检查的远程版本一致';
      this.status?.setText(formatDiagnostic(summary));
    }
    this.remoteChecked?.setText(state.remoteCheckedAt ? trf`远程检查时间　${date(state.remoteCheckedAt)}` : tr('远程状态待检查'));
    if (!this.summary?.isConnected) return;
    this.summary.empty();
    this.summary.createSpan({ text: trf`本机改动　${state.localChanges ?? tr(state.running ? '同步完成后统计' : '待查')}` });
    const outgoing = button(this.summary, trf`待上传　${state.outgoing ?? tr('待查')}`, async () => this.showVersions('outgoing'));
    outgoing.disabled = state.outgoing === null || state.running;
    const incoming = button(this.summary, trf`远程更新　${state.incoming ?? tr('待查')}`, async () => this.showVersions('incoming'));
    incoming.disabled = state.incoming === null || state.running;
  }
  private operation(parent: HTMLElement, label: string, action: () => Promise<unknown>, primary = false, blocked = false) {
    const control = button(parent, label, action, primary, () => this.operationsBusy || blocked);
    control.setAttribute('data-eg-operation', 'true');
    control.setAttribute('data-eg-blocked', String(blocked));
    return control;
  }
  async render(historyPage?: Awaited<ReturnType<Engine['historyPage']>>, historyFocus?: 'detail' | { oid: string }) {
    this.stopHistoryScroll?.(); this.stopHistoryScroll = undefined;
    const generation = ++this.generation;
    this.stateGeneration++;
    if (this.currentScrollKey) {
      this.scrollPositions.delete(this.currentScrollKey);
      this.scrollPositions.set(this.currentScrollKey, this.contentEl.scrollTop);
      if (this.scrollPositions.size > 100) this.scrollPositions.delete(this.scrollPositions.keys().next().value!);
    }
    this.currentScrollKey = this.tab === '历史与恢复' ? JSON.stringify([this.tab, this.historyFile, this.selectedCommit])
      : this.tab === '同步' ? JSON.stringify([this.tab, this.selectedChange]) : this.tab;
    this.clearComparisons();
    const root = this.contentEl; rememberGroups(root, this.groupStates); root.addClass('easy-github', 'eg-sync-view');
    applyDeviceLayout(root);
    const header = root.querySelector<HTMLElement>('.eg-header') ?? root.createDiv({ cls: 'eg-header' });
    const heading = header.querySelector<HTMLElement>('.eg-header-line') ?? header.createDiv({ cls: 'eg-header-line' });
    const title = heading.querySelector<HTMLElement>('.eg-view-title') ?? heading.createEl('h2', { cls: 'eg-view-title', text: PLUGIN_NAME });
    if (!heading.querySelector('.eg-header-status')) heading.createSpan({ cls: 'eg-header-status', attr: { role: 'status', 'aria-live': 'polite' } });
    if (!this.plugin.cloud) this.cloudConflicts = 0;
    this.updateHeaderStatus();
    const settings = this.plugin.data.settings;
    let repository: string | undefined, connectionError = '';
    try { if (settings.repository) repository = remoteConnection(settings).repository.split('/').pop(); }
    catch (error) { connectionError = message(error); }
    const drive = this.plugin.cloud ? tr(cloudProviders[this.plugin.data.cloudProvider ?? 'quark'].name) : '—';
    title.title = `Git: ${repository ? repository + '.' + settings.branch : '—'}　${tr('网盘')}: ${drive}`;
    const navigation = header.querySelector<HTMLElement>('nav') ?? header.createEl('nav', { cls: 'eg-tabs eg-main-tabs' });
    navigation.setAttribute('aria-label', tr('同步页面导航'));
    const tabs = ['同步', '传输', '历史与恢复'] as const;
    const labels = { 同步: '同步', 历史与恢复: '历史', 传输: '传输' };
    for (const tab of tabs) {
      const label = labels[tab];
      const item = navigation.querySelector<HTMLButtonElement>(`[data-tab="${tab}"]`) ?? button(navigation, label, async () => this.showPage(tab));
      item.dataset.tab = tab;
      if (item.getAttribute('aria-label') !== tr(label)) buttonLabel(item, label);
      item.classList.toggle('is-active', this.tab === tab);
      item.setAttribute('aria-pressed', String(this.tab === tab));
    }
    const settingsButton = navigation.querySelector<HTMLButtonElement>('[data-tab="设置"]') ?? button(navigation, '设置', async () => this.plugin.openSettings());
    settingsButton.dataset.tab = '设置';
    if (settingsButton.getAttribute('aria-label') !== tr('设置')) buttonLabel(settingsButton, '设置');
    root.querySelector('.eg-body')?.remove();
    this.releasePageElements();
    const body = root.createDiv({ cls: 'eg-body' });
    if (connectionError && this.tab === '同步') {
      body.createEl('p', { text: connectionError, cls: 'eg-error', attr: { role: 'alert' } });
      button(body, 'Git 连接', async () => this.plugin.openSettings('连接与仓库'));
      root.scrollTop = 0;
      return;
    }
    let transaction: Awaited<ReturnType<Engine['transaction']>> = null;
    this.transactionError = '';
    if (this.tab === '同步' && !settings.repository && !this.plugin.cloud) {
      this.gitConflicts = 0;
      this.conflictSession = '';
      this.conflictChoices.clear();
      this.updateHeaderStatus();
    } else if (this.tab === '同步' || this.tab === '需要处理') {
      const loading = body.createEl('p', { text: tr('正在读取…'), cls: 'eg-muted', attr: { role: 'status' } });
      try { transaction = await this.plugin.engine.transaction(); }
      catch (error) { if (generation === this.generation) this.transactionError = message(error); }
      loading.remove();
      if (generation !== this.generation) return;
      this.gitConflicts = transaction?.conflicts.length ?? 0; this.updateHeaderStatus();
      const session = transaction ? transaction.id ?? JSON.stringify([transaction.ours, transaction.theirs, transaction.base]) : '';
      if (session !== this.conflictSession) { this.conflictChoices.clear(); this.conflictSession = session; }
    }
    try {
      if (this.transactionError) body.createEl('p', { text: trf`同步记录读取失败 · ${this.transactionError}`, cls: 'eg-error' });
      if (this.tab === '传输') await this.transfers(body);
      else if (this.tab === '需要处理') await this.conflicts(body);
      else if (this.tab === '历史与恢复') await this.history(body, historyPage, historyFocus);
      else if (!this.plugin.data.settings.repository && !this.plugin.cloud) {
        const setup = new Setting(body).setName(tr('选择同步方式'));
        button(setup.controlEl, 'Git 连接', async () => this.plugin.openSettings('连接与仓库'));
        button(setup.controlEl, '网盘连接', async () => this.plugin.openSettings('网盘连接'));
      } else if (this.tab === '同步') await this.home(body, transaction);
    } catch (error) {
      if (generation === this.generation) {
        body.createEl('p', { text: message(error), cls: 'eg-error', attr: { role: 'alert' } });
        if (this.tab === '历史与恢复') button(body, '重试', async () => this.render());
      }
    }
    if (generation === this.generation) {
      const position = this.scrollPositions.get(this.currentScrollKey);
      this.contentEl.scrollTop = position ?? 0;
      if (position === undefined) root.querySelector('.eg-workspace.eg-has-detail')?.scrollIntoView({ block: 'start' });
    }
  }
  async home(body: HTMLElement, transaction: Awaited<ReturnType<Engine['transaction']>>) {
    const { settings } = this.plugin.data;
    const overview = body.createDiv({ cls: 'eg-sync-overview' });
    this.status = overview.createEl('p', { text: formatDiagnostic(this.pauseStatus ?? this.plugin.engine.status), cls: 'eg-status', attr: { role: 'status', 'aria-live': 'polite' } });
    const overviewDetails = disclosure(overview, 'home/details', language() === 'en' ? 'Details' : '详情', this.groupStates, false);
    const details = overviewDetails.createEl('dl', { cls: 'eg-sync-details' });
    const detail = (label: string, value: string) => {
      const row = details.createDiv();
      row.createEl('dt', { text: tr(label) });
      row.createEl('dd', { text: value });
    };
    detail('上次成功', date(settings.lastSuccess));
    if (settings.autoSync) detail('自动同步', trf`每 ${settings.intervalMinutes} 分钟`);
    const paths = new Set(transaction?.conflicts);
    const cloud = this.plugin.cloud;
    if (cloud) detail('网盘', cloud.connection);
    const binding = settings.parentBinding;
    if (binding && this.plugin.parentConflicts) {
      const key = JSON.stringify(binding);
      const now = Date.now();
      if (!this.parentScan || this.parentScan.binding !== key || now - this.parentScan.started >= 5000) {
        this.parentScan = { binding: key, started: now, state: this.plugin.parentConflictState() };
      }
    } else this.parentScan = undefined;
    const [cloudResult, parentResult] = await Promise.allSettled([cloud?.conflicts(), this.parentScan?.state]);
    if (!body.isConnected) return;
    const cloudConflicts = cloudResult.status === 'fulfilled' ? cloudResult.value ?? [] : [];
    const parentState = parentResult.status === 'fulfilled' ? parentResult.value : undefined;
    if (cloudResult.status === 'rejected') body.createEl('p', { text: trf`网盘冲突读取失败 · ${message(cloudResult.reason)}`, cls: 'eg-error' });
    if (parentResult.status === 'rejected') body.createEl('p', { text: trf`上级仓库冲突读取失败 · ${message(parentResult.reason)}`, cls: 'eg-error' });
    this.cloudConflicts = cloudConflicts.length;
    for (const conflict of cloudConflicts) paths.add(conflict.path);
    for (const path of parentState?.paths ?? []) paths.add(path);
    this.externalConflict = Boolean(transaction?.externalMerge || parentState?.pending);
    this.updateHeaderStatus();
    if (paths.size || this.externalConflict || transaction) {
      this.status.remove();
      this.status = undefined;
      const next = overview.createDiv({ cls: 'eg-sync-next' });
      overview.insertBefore(next, overviewDetails);
      next.createSpan({ text: paths.size ? trf`${paths.size} 个文件需要处理冲突`
        : tr(this.externalConflict ? '待处理冲突' : '上次同步尚未完成') });
      if (paths.size || this.externalConflict) button(next, '处理', async () => this.plugin.openPage('需要处理'));
      else this.operation(next, '继续同步', async () => this.plugin.synchronize(true), true);
      return;
    }
    if (this.transactionError) return;
    if (!settings.repository && this.plugin.cloud) {
      const actions = body.createDiv({ cls: 'eg-actions' });
      this.operation(actions, this.plugin.engine.running ? '正在同步…' : '同步网盘', async () => {
        await this.plugin.synchronize(true);
        await this.render();
      }, true);
      return;
    }
    if (!this.plugin.engine.running) this.commitControls(body);
    const changes = this.viewingChanges && !this.plugin.engine.running ? await this.plugin.engine.changes() : undefined;
    if (!body.isConnected) return;
    if (!this.plugin.engine.running) {
      const state = await this.plugin.engine.state(changes?.length ?? null);
      if (!body.isConnected) return;
      this.summary = overviewDetails.createDiv({ cls: 'eg-summary' });
      this.remoteChecked = overviewDetails.createEl('p', { cls: 'eg-muted' });
      this.showState(state);
    }
    if (this.remoteError) {
      const error = body.createDiv({ cls: 'eg-attention', attr: { role: 'alert' } });
      error.createEl('p', { text: trf`远程检查失败 · ${this.remoteError}` });
      error.createEl('p', { text: tr('可点击「检查远程更新」重试，连接配置在 Obsidian 插件设置中。'), cls: 'eg-muted' });
    }
    if (!this.plugin.engine.running) {
      button(body, this.viewingChanges ? '刷新本地改动' : '查看本地改动', async () => {
        this.viewingChanges = true;
        await this.render();
      });
      if (changes) await this.changes(body, changes);
    }
    else this.operation(body, '正在同步…', async () => this.plugin.synchronize(true), true);
    const actions = overviewDetails.createDiv({ cls: 'eg-actions' });
    this.operation(actions, '检查远程更新', async () => {
      try { await this.plugin.engine.checkRemote(); this.remoteError = ''; }
      catch (error) { this.remoteError = message(error); }
      await this.render();
    }, false, Boolean(transaction));
    if (this.plugin.data.settings.retryPending) {
      this.operation(actions, '重试同步', async () => this.plugin.synchronize(true));
    }
  }
  private commitControls(body: HTMLElement) {
    const commit = body.createEl('section', { cls: 'eg-commit' });
    const primary = commit.createDiv({ cls: 'eg-actions' });
    const draft = () => {
      const title = this.commitTitleDraft, body = this.commitBodyDraft;
      const message = this.plugin.engine.commitMessage(title, body);
      const clear = () => {
        if (this.commitTitleDraft === title && this.commitBodyDraft === body) {
          this.commitTitleDraft = ''; this.commitBodyDraft = '';
        }
      };
      return { message, clear };
    };
    this.operation(primary, '保存并同步', async () => {
      const { message, clear } = draft();
      await this.plugin.synchronize(true, message, clear);
      await this.render();
    }, true);
    if (!this.plugin.data.settings.parentBinding) {
      this.operation(primary, '仅保存到本地历史', async () => {
        const { message, clear } = draft();
        await this.plugin.saveOpenNotes();
        if (await this.plugin.engine.commitLocal(message)) clear();
        await this.render();
      });
    }
    const note = disclosure(commit, 'home/commit-message', '提交说明', this.groupStates, true);
    const titleLabel = note.createEl('label', { text: tr('标题') });
    const title = titleLabel.createEl('input', { type: 'text', attr: { 'aria-label': tr('标题'), placeholder: tr('留空自动生成标题') } });
    title.value = this.commitTitleDraft;
    title.addEventListener('input', () => { this.commitTitleDraft = title.value; });
    const bodyLabel = note.createEl('label', { text: tr('说明') });
    const description = bodyLabel.createEl('textarea', { attr: { rows: '3', 'aria-label': tr('说明'), placeholder: tr('添加修改详情（可选）') } });
    description.value = this.commitBodyDraft;
    description.addEventListener('input', () => { this.commitBodyDraft = description.value; });
  }
  async changes(body: HTMLElement, files?: Awaited<ReturnType<Engine['changes']>>) {
    if (this.plugin.engine.running) { body.createEl('p', { text: tr('同步正在进行，完成后可查看修改。') }); return; }
    const changes = files ?? await this.plugin.engine.changes();
    if (!body.isConnected) return;
    const workspace = body.createDiv({ cls: 'eg-workspace' });
    const list = workspace.createDiv({ cls: 'eg-list-pane' });
    if (!changes.length) list.createEl('p', { text: tr('本地修改已保存'), cls: 'eg-muted' });
    const changeList = changes.length
      ? disclosure(list, 'changes/list', trf`${changes.length} 个文件有修改`, this.groupStates)
      : undefined;
    changeList?.addClass('eg-change-list');
    for (const kind of ['修改', '新增', '删除'] as const) {
      const files = changes.filter(change => change.kind === kind);
      if (!files.length || !changeList) continue;
      const group = disclosure(changeList, `changes/${kind}`, `${kind} · ${files.length}`, this.groupStates);
      group.addClass('eg-change-group');
      const rows = group.createDiv();
      let drawn = 0;
      let requested = 20;
      let loading = false;
      const visible = () => body.isConnected && group.open && changeList.open;
      const more = files.length > requested ? button(group, '更多', async () => { requested += 20; await draw(); }) : undefined;
      const draw = async () => {
        if (loading || !visible() || drawn >= Math.min(requested, files.length)) return;
        loading = true;
        if (more) more.disabled = true;
        try {
          const batch = files.slice(drawn, requested);
          const reviews = await this.plugin.engine.reviewStatus(batch, visible);
          if (!visible()) return;
          for (const change of batch) {
            if (!reviews.has(change.path)) break;
            const row = rows.createDiv({ cls: 'eg-row' }); row.createSpan({ text: change.path });
            const review = reviews.get(change.path)!;
            const label = row.createEl('label', { cls: 'eg-reviewed' });
            const checkbox = label.createEl('input', { attr: { type: 'checkbox', 'aria-label': trf`标记已查看 ${change.path}` } });
            checkbox.checked = review.reviewed;
            label.createSpan({ text: tr('已查看') });
            checkbox.addEventListener('change', () => {
              checkbox.disabled = true;
              const checked = checkbox.checked;
              void this.plugin.engine.markReviewed(change.path, review.fingerprint, checked).then(() => { review.reviewed = checked; }).catch(error => {
                checkbox.checked = review.reviewed; new Notice(message(error));
              }).finally(() => { checkbox.disabled = false; });
            });
            button(row, '查看内容', async () => { this.selectedChange = change.path; await this.render(); });
            button(row, '文件历史', async () => this.showPage('历史与恢复', change.path));
            button(row, '忽略…', async () => this.plugin.ignoreDialog(change.path));
            const parent = change.path.split('/').slice(0, -1).join('/');
            if (parent) button(row, '忽略所在文件夹…', async () => this.plugin.ignoreDialog(parent, true));
            drawn++;
          }
        } finally {
          loading = false;
          if (more) { more.disabled = false; more.hidden = drawn >= files.length; }
        }
      };
      const onToggle = () => { void draw().catch(error => new Notice(message(error))); };
      group.addEventListener('toggle', onToggle);
      changeList.addEventListener('toggle', onToggle);
      await draw();
    }
    if (changes.some(change => change.path === this.selectedChange)) {
      body.addClass('eg-detail-page');
      workspace.addClass('eg-has-detail');
      const detail = workspace.createDiv({ cls: 'eg-detail-pane' });
      button(detail, '返回文件列表', async () => { this.selectedChange = ''; await this.render(); });
      detail.createEl('h3', { text: this.selectedChange });
      const head = await this.plugin.engine.head();
      if (body.isConnected) await this.compareCurrent(this.selectedChange, head ?? null, undefined, detail);
    }
  }

  private transferList?: HTMLElement;
  private transferState?: HTMLElement;
  private transferPause?: HTMLButtonElement;
  private historyWaiting = false;
  private transferDrawing = false;
  private transferPending = false;
  private transferRowSignatures: string[] = [];
  private transferItemSignatures = new WeakMap<HTMLElement, string>();
  private transferItemUpdates = new WeakMap<HTMLElement, (row: Transfer) => boolean>();
  private manualTransferRead?: AbortController;
  private releasePageElements() {
    this.historyPathsRead?.abort(); this.historyPathsRead = undefined;
    this.manualTransferRead?.abort(); this.manualTransferRead = undefined;
    this.transferList = undefined; this.transferState = undefined; this.transferPause = undefined;
    this.transferRowSignatures = [];
    this.status = undefined; this.summary = undefined; this.remoteChecked = undefined;
  }
  async transfers(body: HTMLElement) {
    const pending = disclosure(body, 'transfer/manual', '手动传输', this.groupStates, false);
    pending.addClass('eg-pending-uploads', 'eg-transfer-group');
    const controls = pending.createDiv({ cls: 'eg-transfer-toolbar' });
    const target = controls.createEl('select', { attr: { 'aria-label': tr('上传目标') } });
    target.createEl('option', { text: tr('选择传输目标'), attr: { value: '' } });
    for (const [value, provider] of Object.entries(cloudProviders)) {
      target.createEl('option', { text: tr(provider.name), attr: { value } });
    }
    if (!Platform.isMobile) target.createEl('option', { text: tr('Git LFS'), attr: { value: 'lfs' } });
    target.value = '';
    const targetInfo = pending.createEl('p', { cls: 'eg-muted' });
    const list = pending.createDiv();
    list.createEl('p', { text: tr('请选择传输目标'), cls: 'eg-muted', attr: { role: 'status' } });
    let selection = 0;
    let scan: ReturnType<typeof this.plugin.ignoredUploadFiles> | undefined;
    const rowActions = (row: HTMLElement, file: { path: string }, upload: () => Promise<unknown>, refresh: () => void) => {
      button(row, '上传', upload, false, () => this.plugin.engine.running);
      button(row, '忽略', async () => {
        const modal = new Modal(this.app);
        modal.titleEl.setText(tr('忽略文件'));
        modal.contentEl.createEl('p', { text: file.path });
        modal.contentEl.createEl('p', { text: tr('此文件将从待传输列表移除。你可以在忽略设置中管理这条规则。') });
        const actions = modal.contentEl.createDiv({ cls: 'eg-actions' });
        button(actions, '取消', async () => modal.close());
        button(actions, '确认忽略', async () => {
          await this.plugin.setManualPathIgnored(file.path, true);
          modal.close();
          refresh();
        }, true, () => this.plugin.engine.running);
        modal.open();
      }, false, () => this.plugin.engine.running);
    };
    const chooseUpload = async (path: string) => {
      const modal = new Modal(this.app);
      modal.titleEl.setText(tr('选择传输目标'));
      const available = (Object.keys(cloudProviders) as UploadTarget[]).concat(Platform.isMobile ? [] : ['lfs'])
        .filter(key => this.plugin.uploadDestination(key));
      if (!available.length) modal.contentEl.createEl('p', { text: tr('请先在设置中连接此目标。') });
      for (const key of available) {
        button(modal.contentEl, key === 'lfs' ? 'Git LFS' : cloudProviders[key].name, async () => {
          await this.plugin.uploadPending(key, [path]); modal.close();
          target.value = key; reloadManual();
        });
      }
      modal.open();
    };
    const showUnselected = async (revision: number) => {
      this.manualTransferRead?.abort();
      const controller = this.manualTransferRead = new AbortController();
      const files = await this.plugin.ignoredUploadFiles(undefined, controller.signal).finally(() => {
        if (this.manualTransferRead === controller) this.manualTransferRead = undefined;
      });
      if (revision !== selection || !list.isConnected || controller.signal.aborted) return;
      list.empty();
      const showEmpty = () => list.createEl('p', { text: tr('没有待上传的手动文件'), cls: 'eg-muted', attr: { role: 'status' } });
      if (!files.length) { showEmpty(); return; }
      let cursor = 0;
      const append = () => {
        const page = files.slice(cursor, cursor + 20);
        for (const file of page) {
          const row = new Setting(list).setName(file.path);
          rowActions(row.controlEl, file, () => chooseUpload(file.path), () => {
            if (revision !== selection || !row.settingEl.isConnected) return;
            const index = files.indexOf(file);
            if (index < 0) return;
            files.splice(index, 1);
            cursor--;
            row.settingEl.remove();
            if (!files.length) showEmpty();
          });
        }
        cursor += page.length;
        if (cursor < files.length) {
          const more = button(list, '更多', async () => { more.remove(); append(); });
        }
      };
      append();
    };
    const loadUnselected = () => {
      const revision = ++selection;
      void showUnselected(revision).catch(error => {
        if (revision === selection && list.isConnected && pending.open && error?.name !== 'AbortError') list.setText(message(error));
      });
    };
    let reloadOnExpand = false;
    pending.addEventListener('toggle', event => {
      if (event.target !== pending) return;
      if (pending.open) {
        if (!target.value) loadUnselected();
        else if (reloadOnExpand) reloadManual();
        return;
      }
      if (!target.value || scan) {
        reloadOnExpand = Boolean(target.value);
        selection++;
        this.manualTransferRead?.abort();
        scan = undefined;
      }
    });
    const loadPending = async (destinationType: UploadTarget, revision: number, status: HTMLElement) => {
      try {
        const quarkBlocked = () => destinationType === 'quark' && !this.plugin.quarkChunkSettings().enabled;
        const canList = () => {
          const reason = !this.plugin.uploadDestination(destinationType) ? '请先在设置中连接此目标。'
            : quarkBlocked() ? '夸克手动上传需要开启分片。' : '';
          if (reason) status.setText(tr(reason));
          return !reason;
        };
        if (!canList()) return;
        const connection = this.plugin.manualUploadConnection(destinationType);
        const destination = this.plugin.uploadDestination(destinationType);
        const isCurrent = () => {
          if (!list.isConnected || revision !== selection || !canList()) return false;
          if (connection === this.plugin.manualUploadConnection(destinationType)) return true;
          list.empty(); list.appendChild(status); targetInfo.empty();
          status.setText(tr('上传目录已变化，请重试'));
          button(list, '重试', async () => reloadManual());
          return false;
        };
        if (!scan) {
          this.manualTransferRead?.abort();
          const controller = this.manualTransferRead = new AbortController();
          const task = this.plugin.ignoredUploadFiles(undefined, controller.signal).finally(() => {
            if (scan === task) scan = undefined;
            if (this.manualTransferRead === controller) this.manualTransferRead = undefined;
          });
          scan = task;
        }
        const files = await scan;
        if (!isCurrent()) return;
        let showCompleted = false;
        if (destinationType !== 'lfs') {
          const connectionId = this.plugin.manualUploadConnectionId(connection);
          const records = await this.plugin.engine.transfers.list('saved');
          if (!isCurrent()) return;
          for (const row of records) {
            if (!row.manual || row.status !== '完成' || row.direction === 'download' || row.connectionId !== connectionId || !Number.isFinite(row.manualSourceMtime)) continue;
            const key = JSON.stringify([connection, row.path]);
            if (!this.plugin.manualUploads.has(key)) this.plugin.manualUploads.set(key, { size: row.size, mtime: row.manualSourceMtime! });
          }
        }
        const renderSelection = (retry?: { completed: number; paths: Set<string> }) => {
          if (!isCurrent()) return;
          list.empty();
          if (retry) list.createEl('p', { text: trf`已上传 ${retry.completed} 个文件，剩余 ${retry.paths.size} 个待上传`,
            cls: 'eg-muted', attr: { role: 'status' } });
          targetInfo.setText(destinationType === 'lfs'
            ? tr('上传 LFS 对象。文件仍需提交并推送才能在仓库中看到。') : `${destination} / manual · ${tr('按内容版本保存')}`);
          const pendingFiles = files.filter(file => {
            const uploaded = connection && this.plugin.manualUploads.get(JSON.stringify([connection, file.path]));
            return !uploaded || uploaded.size !== file.size || uploaded.mtime !== file.mtime;
          });
          const remaining = showCompleted ? files : pendingFiles;
          if (pendingFiles.length < files.length) button(list, showCompleted ? '隐藏已上传文件' : '显示已上传文件', async () => {
            showCompleted = !showCompleted; renderSelection();
          });
          if (!remaining.length) { list.createEl('p', { text: tr('没有待上传的手动文件'), cls: 'eg-muted' }); return; }
          const allLabel = list.createEl('label', { cls: 'eg-upload-choice' });
          const all = allLabel.createEl('input', { attr: { type: 'checkbox', 'aria-label': tr('全选未上传文件') } });
          allLabel.createSpan({ text: tr('全选') + ' (' + remaining.length + ')' });
          const rows = list.createDiv({ cls: 'eg-upload-choices' });
          let selectAll = false;
          const exceptions = new Set(remaining.filter(file => retry?.paths.has(file.path)).map(file => file.path));
          const selected = (path: string) => selectAll !== exceptions.has(path);
          const count = () => selectAll ? remaining.length - exceptions.size : exceptions.size;
          const choices: HTMLInputElement[] = [];
          const append = () => {
            for (const file of remaining.slice(choices.length, choices.length + 20)) {
              const row = rows.createDiv({ cls: 'eg-row' });
              const label = row.createEl('label', { cls: 'eg-upload-choice' });
              const check = label.createEl('input', { attr: { type: 'checkbox' } });
              label.createSpan({ text: file.path });
              rowActions(row, file, async () => {
                await this.plugin.uploadPending(destinationType, [file.path], connection);
                renderSelection();
              }, () => {
                const index = files.indexOf(file);
                if (index < 0) return;
                files.splice(index, 1);
                renderSelection();
              });
              choices.push(check);
              check.checked = selected(file.path);
              check.addEventListener('change', () => {
                if (check.checked === selectAll) exceptions.delete(file.path);
                else exceptions.add(file.path);
                update();
              });
            }
            if (more) more.hidden = choices.length >= remaining.length;
          };
          const more = remaining.length > 20 ? button(list, '更多', async () => append()) : undefined;
          const blocked = () => !connection || quarkBlocked() || !this.plugin.uploadDestination(destinationType) || !count();
          const unavailable = () => this.plugin.engine.running || blocked();
          const start = button(list, '开始上传', async () => {
            const paths = remaining.filter(file => selected(file.path)).map(file => file.path);
            const completed = new Set<string>();
            let retry;
            target.disabled = all.disabled = true;
            if (more) more.disabled = true;
            for (const check of choices) check.disabled = true;
            try { await this.plugin.uploadPending(destinationType, paths, connection, path => { completed.add(path); }); }
            catch (error) {
              retry = { completed: completed.size, paths: new Set(paths.filter(path => !completed.has(path))) };
              throw error;
            }
            finally {
              if (list.isConnected && revision === selection) {
                target.disabled = false;
                if (canList()) renderSelection(retry);
                else { list.empty(); list.appendChild(status); targetInfo.empty(); }
              }
            }
          }, true, unavailable);
          start.dataset.egOperation = 'true';
          start.dataset.egBlocked = 'true';
          const update = () => {
            all.checked = count() === remaining.length;
            all.indeterminate = count() > 0 && !all.checked;
            start.dataset.egBlocked = String(blocked());
            start.disabled = unavailable() || start.dataset.egPending === 'true';
          };
          all.addEventListener('change', () => {
            selectAll = all.checked;
            exceptions.clear();
            for (const check of choices) check.checked = selectAll;
            update();
          });
          append();
          update();
        };
        renderSelection();
      } catch (error) {
        if (revision === selection && status.isConnected) { status.setText(message(error)); status.addClass('eg-error'); }
      }
    };
    const reloadManual = () => {
      reloadOnExpand = false;
      const revision = ++selection;
      targetInfo.empty();
      if (!target.value) {
        this.manualTransferRead?.abort(); this.manualTransferRead = undefined; scan = undefined;
        list.empty(); if (pending.open) loadUnselected(); return;
      }
      list.empty();
      const status = list.createEl('p', { text: tr('正在读取手动文件…'), cls: 'eg-muted', attr: { role: 'status' } });
      void loadPending(target.value as UploadTarget, revision, status);
    };
    target.addEventListener('change', reloadManual);
    if (pending.open && !target.value) loadUnselected();
    const toolbar = body.createDiv({ cls: 'eg-transfer-toolbar' });
    this.transferState = toolbar.createSpan({ attr: { role: 'status', 'aria-live': 'polite' } });
    const toolbarActions = toolbar.createDiv({ cls: 'eg-transfer-actions' });
    this.transferPause = button(toolbarActions, '暂停传输', async () => {
      const transfers = this.plugin.engine.transfers;
      if (transfers.paused) transfers.resume(); else transfers.pause();
      void this.refreshTransfers();
    });
    button(toolbarActions, '刷新', async () => {
      await this.plugin.engine.transfers.retryHistorySave?.();
      await this.refreshTransfers();
    });
    this.transferList = body.createDiv({ cls: 'eg-transfer-list' });
    this.transferRowSignatures = [];
    this.transferList.addEventListener('toggle', event => {
      const group = event.target as HTMLDetailsElement;
      if (group.matches('details[data-eg-group^="transfer/active"],details[data-eg-group^="transfer/finished"]')) void this.refreshTransfers();
    }, true);
    for (const [bucket, title] of [['active', '传输中'], ['finished', '已结束']] as const) {
      const section = disclosure(this.transferList, 'transfer/' + bucket, title, this.groupStates);
      if (bucket === 'active') section.appendChild(pending);
      for (const [channel, label] of [['git', 'Git'], ['lfs', 'LFS'], ['cloud', '网盘']]) {
        if (channel === 'lfs' && Platform.isMobile) continue;
        const group = disclosure(section, 'transfer/' + bucket + '/' + channel, label, this.groupStates, false);
        group.addClass('eg-transfer-group'); group.setAttribute('aria-label', tr(label));
        group.createEl('p', { text: tr('暂无记录'), cls: 'eg-transfer-empty eg-muted' });
      }
    }
    await this.refreshTransfers();
  }
  private updateTransferState() {
    if (this.tab !== '传输' || !this.transferState?.isConnected) return;
    const { engine, prechecking, precheckStatus, syncing } = this.plugin;
    const pauseLabel = engine.transfers.paused ? '继续传输' : '暂停传输';
    if (this.transferPause && this.transferPause.getAttribute('aria-label') !== tr(pauseLabel)) {
      buttonLabel(this.transferPause, pauseLabel);
    }
    const phase = engine.transfers.paused && engine.transfers.requests > 0
      ? '正在暂停，等待当前请求结束'
      : this.pauseStatus ?? (prechecking ? precheckStatus
        : !syncing && engine.transfers.hasActiveTransfers ? '正在传输'
        : engine.running ? engine.status : syncing ? '正在准备同步' : '空闲');
    const base = trf`${formatDiagnostic(phase)} · 当前并发 ${engine.transfers.requests ?? 0}`;
    const state = engine.transfers.historySavePending ? base + ' · ' + tr('有传输记录尚未保存') : base;
    if (this.transferState.textContent !== state) this.transferState.setText(state);
  }
  async refreshTransfers() {
    if (this.tab !== '传输' || !this.transferList?.isConnected) return;
    this.updateHeaderStatus();
    this.updateTransferState();
    if (this.transferDrawing) { this.transferPending = true; return; }
    this.transferDrawing = true;
    const generation = this.generation;
    try {
      do {
        this.transferPending = false;
        const transfers = this.plugin.engine.transfers;
        const list = this.transferList;
        const groups = new Map(Array.from(list.querySelectorAll<HTMLDetailsElement>('details[open] > .eg-transfer-group[aria-label][open]'),
          group => [group.dataset.egGroup!, group]));
        const allRows = groups.size ? await transfers.list('saved') : [];
        if (generation !== this.generation || this.tab !== '传输' || !list.isConnected) return;
        const groupKey = (row: typeof allRows[number]) => {
          const channel = row.channel ?? (row.path.startsWith('Git · ') ? 'git'
            : Object.values(providers).some(provider => row.connection.startsWith(provider.name + ' / ')) ? 'lfs' : 'cloud');
          return 'transfer/' + (row.status === '上传中' || row.status === '下载中' ? 'active' : 'finished') + '/' + channel;
        };
        const rows = allRows.filter(row => groups.has(groupKey(row)));
        const signatures = rows.map(row => JSON.stringify(row));
        if (signatures.length === this.transferRowSignatures.length && signatures.every((value, index) => value === this.transferRowSignatures[index])) continue;
        this.transferRowSignatures = signatures;

        const existing = new Map(Array.from(list.querySelectorAll<HTMLElement>('.eg-transfer-item[data-transfer-id]'),
          item => [item.dataset.transferId!, item]));
        const present = new Set(rows.map(row => row.id));
        for (const [id, item] of existing) if (!present.has(id)) {
          this.groupStates.set('transfer/info/' + id, Boolean(item.querySelector('details')?.open));
          item.remove();
        }
        if (groups.size) {
          const retained = new Set(allRows.map(row => row.id));
          for (const key of this.groupStates.keys()) if (key.startsWith('transfer/info/') && !retained.has(key.slice('transfer/info/'.length))) this.groupStates.delete(key);
        }
        const lastInGroup = new Map<string, HTMLElement>();
        for (const [index, row] of rows.entries()) {
          const active = row.status === '上传中' || row.status === '下载中';
          const key = groupKey(row);
          const group = groups.get(key)!;
          const old = existing.get(row.id);
          const rowSignature = signatures[index];
          if (old && old.parentElement === group && (this.transferItemSignatures.get(old) === rowSignature ||
            this.transferItemUpdates.get(old)?.(row))) {
            this.transferItemSignatures.set(old, rowSignature);
            const prior = lastInGroup.get(key); const expected = prior ? prior.nextElementSibling : group.querySelector('summary')?.nextElementSibling;
            if (expected !== old) group.insertBefore(old, expected ?? null);
            lastInGroup.set(key, old); continue;
          }
          const oldInfo = old?.querySelector('details');
          const restoreFocus = oldInfo?.querySelector('summary') === list.ownerDocument.activeElement;
          const item = document.createElement('div'); item.className = 'eg-transfer-item';
          item.dataset.transferId = row.id; this.transferItemSignatures.set(item, rowSignature);
          if (old && old.parentElement === group) old.replaceWith(item); else { old?.remove(); group.appendChild(item); }
          const prior = lastInGroup.get(key); const expected = prior ? prior.nextElementSibling : group.querySelector('summary')?.nextElementSibling;
          if (expected !== item) group.insertBefore(item, expected ?? null);
          lastInGroup.set(key, item);
          const heading = item.createDiv({ cls: 'eg-row' });
          heading.createEl('strong', { text: row.path.split('/').pop() || row.path });
          heading.createSpan({ text: tr(row.direction === 'download' ? '下载' : '上传'), cls: 'eg-muted' });
          const failed = row.status === '失败' || row.status === '中断';
          const status = heading.createSpan({ cls: `eg-transfer-status${failed ? ' is-failed' : active ? ' is-active' : ''}` });
          let displayed = row;
          let inlinePhase: HTMLElement | undefined;
          let phaseText = '', waitingForGit = false, gitObjectPhase = false;
          const refreshProgress = () => {
            const { loaded, total, phase, phaseOnly } = displayed;
            const count = total ? `${loaded ?? 0}/${total}`
              : typeof loaded === 'number' ? (phaseOnly ? fileSizeLabel(loaded) : String(loaded)) : '';
            gitObjectPhase = key.endsWith('/git') && !phaseOnly;
            waitingForGit = Boolean(active && gitObjectPhase && phase && total && (loaded ?? 0) >= total);
            phaseText = phase ? [transferPhaseLabel(phase), count, waitingForGit ? tr('等待 Git 完成') : ''].filter(Boolean).join(' · ') : '';
            status.setText(transferPhaseLabel(active && phaseOnly && phase ? phase : displayed.status));
            if (active && gitObjectPhase && phaseText) {
              if (!inlinePhase) {
                inlinePhase = document.createElement('p');
                inlinePhase.className = 'eg-muted eg-transfer-phase';
                heading.after(inlinePhase);
              }
              inlinePhase.setText(phaseText);
            } else {
              inlinePhase?.remove();
              inlinePhase = undefined;
            }
          };
          refreshProgress();
          const downloading = row.direction === 'download';
          const info = disclosure(item, 'transfer/info/' + row.id, language() === 'en' ? 'Details' : '详情', this.groupStates, false);
          if (oldInfo) info.open = oldInfo.open;
          if (restoreFocus) info.querySelector('summary')?.focus({ preventScroll: true });
          const drawDetails = () => {
            const previous = info.querySelector('.eg-transfer-detail-content');
            if (!info.open) { previous?.remove(); return; }
            if (previous) return;
            const row = displayed;
            const content = info.createDiv({ cls: 'eg-transfer-detail-content' });
            if (row.path.includes('/')) content.createEl('p', { text: row.path });
            content.createEl('p', { text: `${displayConnection(row.source ?? (downloading ? row.connection : '本机'))} → ${displayConnection(row.destination ?? (downloading ? '本机' : row.connection))}`, cls: 'eg-muted' });
            if (row.phaseOnly && row.total && row.phase) content.createEl('p', { text: `${transferPhaseLabel(row.phase)} · ${fileSizeLabel(row.loaded ?? 0)} / ${fileSizeLabel(row.total)}`, cls: 'eg-muted' });
            else if (row.size) content.createEl('p', { text: row.completedBytes === undefined
              ? `${fileSizeLabel(row.size)}${active ? ` · ${tr('进度未知')}` : ''}`
              : `${fileSizeLabel(row.completedBytes)} / ${fileSizeLabel(row.size)}`, cls: 'eg-muted' });
            if (active) {
              const phase = row.phase && (gitObjectPhase || row.phaseOnly && row.total) ? row.phase : downloading ? '下载' : '上传';
              const progress = content.createEl('progress', { attr: { 'aria-label': waitingForGit
                ? `${row.path} · ${tr('等待 Git 完成')}` : trf`${row.path} ${transferPhaseLabel(phase)}进度` } });
              if (row.size && row.completedBytes !== undefined) { progress.max = row.size; progress.value = row.completedBytes; }
              else if (row.total && !waitingForGit) { progress.max = row.total; progress.value = row.loaded ?? 0; }
            }
            if (phaseText && !inlinePhase && !(row.phaseOnly && row.total)) {
              content.createEl('p', { text: phaseText, cls: 'eg-muted' });
            }
            if (row.error) content.createEl('p', { text: formatDiagnostic(redact(row.error)), cls: 'eg-error' });
          };
          info.addEventListener('toggle', drawDetails);
          if (info.open) drawDetails();
          if (active) {
            const stableFields = (value: Transfer) => JSON.stringify([value.path, value.direction, value.status, value.connection,
              value.source, value.destination, value.error]);
            const identity = stableFields(row);
            this.transferItemUpdates.set(item, next => {
              if (stableFields(next) !== identity) return false;
              displayed = next;
              refreshProgress();
              if (info.open) {
                info.querySelector('.eg-transfer-detail-content')?.remove();
                drawDetails();
              }
              return true;
            });
          }
          const cloudRecord = key.endsWith('/cloud');
          if (failed && !row.manual && (!cloudRecord || row.connectionId)) this.operation(item, '重试同步', async () => {
            const settings = this.plugin.data.settings;
            const current = `${this.plugin.provider.name} / ${settings.repository}`;
            if (cloudRecord ? row.connectionId !== this.plugin.cloud?.libraryIdentity : row.connection !== current) throw new Error('请先切回此记录对应的连接');
            if (key.endsWith('/git')) {
              if (row.connectionId && row.connectionId !== this.plugin.engine.gitTransferConnectionId)
                throw new Error('请先切回此记录对应的分支');
              if (!row.connectionId && (settings.repositoryMode === 'existing' || settings.parentBinding))
                throw new Error('此旧记录无法确认原远端，请从同步页重新发起同步');
              if (row.path.startsWith('Git · ') && row.path.slice('Git · '.length) !== settings.branch)
                throw new Error('请先切回此记录对应的分支');
            }
            await this.plugin.synchronize(true); await this.refreshTransfers();
          });
        }
        for (const section of list.querySelectorAll<HTMLElement>('.eg-transfer-group[aria-label]')) {
          const empty = section.querySelector<HTMLElement>('.eg-transfer-empty');
          if (empty) empty.hidden = Boolean(section.querySelector('.eg-transfer-item'));
        }
      } while (this.transferPending);
    } catch (error) { if (generation === this.generation) this.transferState?.setText(message(error)); }
    finally {
      this.transferDrawing = false;
      if ((this.transferPending || generation !== this.generation) && this.tab === '传输') void this.refreshTransfers();
    }
  }
  compare(title: string, previous: Uint8Array | null, current: Uint8Array | null, labels?: string[]) {
    const modal = new Modal(this.app); modal.titleEl.setText(title); modal.modalEl.addClass('eg-modal');
    applyDeviceLayout(modal.modalEl);
    const comparison = new Comparison(modal.contentEl, this.plugin.engine, title, previous, current, labels);
    comparison.render(); modal.onClose = () => comparison.dispose(); modal.open();
  }
  async history(body: HTMLElement, loadedPage?: Awaited<ReturnType<Engine['historyPage']>>, focus?: 'detail' | { oid: string }) {
    button(body, '仓库空间', async () => this.plugin.showGitStorage());
    if (this.plugin.syncing || this.plugin.engine.running) { this.historyWaiting = true; body.createEl('p', { text: tr('同步完成后可查看历史。') }); return; }
    this.historyWaiting = false;
    const loading = !loadedPage && body.createEl('p', { text: tr('正在读取版本…'), cls: 'eg-muted', attr: { role: 'status' } });
    const historyRead = this.historyPathsRead ??= new AbortController();
    const initialPage = loadedPage ?? await this.plugin.engine.historyPage(this.historyFile || undefined, this.historyLimit, false, historyRead.signal)
      .catch(error => { if (!historyRead.signal.aborted) throw error; })
      .finally(() => { if (loading) loading.remove(); });
    if (!initialPage || historyRead.signal.aborted || !body.isConnected) return;
    let page = initialPage;
    if (!page.entries.length && !this.historyFile && !this.plugin.data.settings.repository) {
      const setup = new Setting(body).setName(tr('连接 Git 后可查看提交历史'));
      button(setup.controlEl, 'Git 连接', async () => this.plugin.openSettings('连接与仓库'));
      return;
    }
    const entry = this.selectedCommit
      ? page.entries.find(item => item.oid === this.selectedCommit) ?? await this.plugin.engine.commit(this.selectedCommit)
      : undefined;
    if (!body.isConnected) return;
    const paths = new Set<string>();
    if (this.historyFile) paths.add(this.historyFile);
    for (const entry of page.entries) for (const change of entry.commit.changes ?? []) if (change[2]) paths.add(change[2]);
    const options = disclosure(body, 'history/filters', language() === 'en' ? 'Filters' : '筛选', this.groupStates, Boolean(this.historyFile || this.historyFrom || this.historyTo || this.historyAuthor));
    const scopeSetting = new Setting(options).setName(tr('查看历史'));
    const historySelect = scopeSetting.controlEl.createEl('select', { cls: 'dropdown', attr: { 'aria-label': tr('查看历史') } });
    historySelect.createEl('option', { value: '', text: tr('整个笔记库') });
    for (const path of [...paths].sort()) historySelect.createEl('option', { value: path, text: path });
    historySelect.value = this.historyFile;
    historySelect.addEventListener('change', async () => {
      this.historyFile = historySelect.value; this.historyLimit = 20; this.selectedCommit = ''; this.historyPath = ''; this.comparisonStart = ''; await this.render();
    });
    const appendPaths = async (candidates: string[]) => {
      const files = candidates.filter(path => !paths.has(path)).sort();
      for (let start = 0; start < files.length; start += 100) {
        if (!body.isConnected) return;
        const batch = historySelect.ownerDocument.createDocumentFragment();
        for (const path of files.slice(start, start + 100)) {
          if (paths.has(path)) continue;
          const option = historySelect.ownerDocument.createElement('option');
          option.value = path;
          option.textContent = path;
          batch.appendChild(option);
          paths.add(path);
        }
        historySelect.appendChild(batch);
        if (start + 100 < files.length) await new Promise(resolve => window.setTimeout(resolve, 0));
      }
    };
    let pathsLoading = false;
    const loadFilterPaths = async () => {
      if (!options.open || pathsLoading || !page.entries.length) return;
      pathsLoading = true;
      const read = this.historyPathsRead ??= new AbortController();
      try {
        const files = await (this.plugin.engine.historyFilePaths?.(this.historyLimit, false, read.signal) ?? this.plugin.engine.committedFiles());
        if (!body.isConnected) return;
        await appendPaths(files);
      } catch (error) {
        pathsLoading = false;
        if (!read.signal.aborted && body.isConnected) new Notice(message(error));
      }
    };
    options.addEventListener('toggle', () => void loadFilterPaths());
    if (options.open) void loadFilterPaths();
    let deletedLoaded = false;
    const deletedButton = button(options, '加载已删除文件', async () => {
      const limit = this.historyLimit;
      const read = this.historyPathsRead ??= new AbortController();
      let files: string[];
      try { files = await this.plugin.engine.historyFilePaths(limit, true, read.signal); }
      catch (error) { if (read.signal.aborted) return; throw error; }
      if (read.signal.aborted || !body.isConnected || limit !== this.historyLimit) return;
      await appendPaths(files);
      if (!body.isConnected) return;
      deletedLoaded = true;
      buttonLabel(deletedButton, '已加载已删除文件');
    }, false, () => deletedLoaded);
    const workspace = body.createDiv({ cls: 'eg-workspace' });
    const list = workspace.createDiv({ cls: 'eg-list-pane' });
    const input = list.createEl('input', { cls: 'eg-history-search', attr: { type: 'search', placeholder: tr('搜索说明、作者或版本编号'), 'aria-label': tr('搜索已加载历史') } });
    input.value = this.historyQuery;
    const filters = options.createDiv({ cls: 'eg-history-filters' });
    const author = filters.createEl('select', { attr: { 'aria-label': tr('按作者筛选') } });
    const authors = new Set(page.entries.map(entry => entry.commit.author.name));
    if (this.historyAuthor) authors.add(this.historyAuthor);
    const addAuthor = (name: string) => author.createEl('option', { text: name, attr: { value: name } });
    author.createEl('option', { text: tr('所有作者'), attr: { value: '' } });
    for (const name of authors) addAuthor(name);
    author.value = this.historyAuthor;
    const from = filters.createEl('label', { text: tr('起始日期') }).createEl('input', { attr: { type: 'date', 'aria-label': tr('起始日期') } }); from.value = this.historyFrom;
    const to = filters.createEl('label', { text: tr('结束日期') }).createEl('input', { attr: { type: 'date', 'aria-label': tr('结束日期') } }); to.value = this.historyTo;
    if (this.comparisonStart) {
      list.createEl('p', { text: trf`比较起点 ${this.comparisonStart.slice(0, 7)}，请选择结束版本。` });
      button(list, '清除比较起点', async () => { this.comparisonStart = ''; await this.render(page); });
    }
    const scope = list.createEl('p', { cls: 'eg-muted', attr: { role: 'status' } });
    const timeline = list.createDiv({ cls: 'eg-timeline' });
    const doc = body.ownerDocument;
    const focusIfIdle = (element: HTMLElement) => {
      if (doc.activeElement === doc.body) element.focus({ preventScroll: true });
    };
    const orderedEntries = [...page.entries].sort((a, b) => b.commit.author.timestamp - a.commit.author.timestamp);
    let searchableText: string[] | undefined;
    const visibleRows = new Map<string, HTMLElement>();
    const renderList = () => {
      const query = this.historyQuery.trim().toLocaleLowerCase();
      const start = this.historyFrom ? new Date(`${this.historyFrom}T00:00:00`).getTime() : -Infinity;
      const end = this.historyTo ? new Date(`${this.historyTo}T00:00:00`) : null;
      const reversed = end !== null && start > end.getTime();
      from.max = this.historyTo;
      to.min = this.historyFrom;
      end?.setDate(end.getDate() + 1);
      if (query && !reversed && !searchableText) {
        searchableText = orderedEntries.map(entry => `${entry.commit.message} ${entry.commit.author.name} ${entry.oid}`.toLocaleLowerCase());
      }
      const filtering = Boolean(query || this.historyAuthor || this.historyFrom || this.historyTo);
      const entries = !filtering ? orderedEntries : reversed ? [] : orderedEntries.filter((entry, index) => {
        const timestamp = entry.commit.author.timestamp * 1000;
        return (!query || searchableText![index].includes(query))
          && (!this.historyAuthor || entry.commit.author.name === this.historyAuthor)
          && timestamp >= start && timestamp < (end?.getTime() ?? Infinity);
      });
      scope.setText(reversed ? tr('起始日期不能晚于结束日期') : !page.entries.length && !page.hasMore ? tr('暂无版本记录')
        : trf`搜索范围为已加载的 ${page.entries.length} 个版本，匹配 ${entries.length} 个`);
      scope.hidden = Boolean(entries.length) && !filtering;
      if (filtering) {
        const matching = new Set(entries.map(entry => entry.oid));
        for (const [oid, row] of visibleRows) {
          if (matching.has(oid)) continue;
          row.remove();
          visibleRows.delete(oid);
        }
      }
      let cursor = timeline.firstElementChild;
      for (const entry of entries) {
        const existing = visibleRows.get(entry.oid);
        if (existing) { cursor = existing.nextElementSibling; continue; }
        const row = timeline.createDiv();
        if (cursor) timeline.insertBefore(row, cursor);
        visibleRows.set(entry.oid, row);
        const title = entry.commit.message.trim().split(/\r?\n/, 1)[0];
        const revisionLabel = `${date(entry.commit.author.timestamp * 1000)} · ${entry.oid.slice(0, 7)}`;
        const item = button(row, `${title} · ${revisionLabel}`, async wasFocused => {
          this.selectedCommit = entry.oid; this.historyPath = '';
          await this.render(page, wasFocused ? 'detail' : undefined);
        });
        item.empty();
        item.createSpan({ text: title, cls: 'eg-history-message' });
        const metadata = item.createSpan({ text: `${entry.commit.author.name} · ${revisionLabel}`, cls: 'eg-history-meta' });
        metadata.id = 'eg-history-version-' + crypto.randomUUID();
        const start = button(row, '起点', async () => { this.comparisonStart = entry.oid; this.selectedCommit = ''; await this.render(page); });
        start.title = tr('设为比较起点');
        start.setAttribute('aria-label', start.title);
        start.setAttribute('aria-describedby', metadata.id);
        item.classList.add('eg-history-entry'); item.setAttribute('aria-pressed', String(this.selectedCommit === entry.oid));
      }
    };
    input.addEventListener('input', () => { this.historyQuery = input.value; renderList(); });
    author.addEventListener('change', () => { this.historyAuthor = author.value; renderList(); });
    from.addEventListener('change', () => { this.historyFrom = from.value; renderList(); });
    to.addEventListener('change', () => { this.historyTo = to.value; renderList(); });
    renderList();
    if (focus && focus !== 'detail') focusIfIdle(visibleRows.get(focus.oid)?.querySelector<HTMLButtonElement>('.eg-history-entry') ?? input);
    if (page.hasMore && body.isConnected) {
      const pagination = new AbortController();
      let loading = false;
      let retryRequired = false;
      const loadMore = async () => {
        if (loading || !body.isConnected) return;
        loading = true;
        more.setAttribute('aria-disabled', 'true');
        more.setAttribute('aria-busy', 'true');
        try {
          const next = await page.nextPage?.(20, pagination.signal);
          if (pagination.signal.aborted || !body.isConnected) return;
          if (retryRequired) {
            retryRequired = false;
            buttonLabel(more, '继续加载 20 个版本');
          }
          this.historyLimit += 20;
          if (!next) { await this.render(); return; }
          page = { ...next, entries: page.entries.concat(next.entries) };
          if (entry || pathsLoading || deletedLoaded || options.open || next.entries.some(item => item.commit.changes?.length)) {
            await this.render(page); return;
          }
          for (const item of next.entries) {
            const name = item.commit.author.name;
            if (!authors.has(name)) { authors.add(name); addAuthor(name); }
          }
          orderedEntries.push(...next.entries);
          orderedEntries.sort((a, b) => b.commit.author.timestamp - a.commit.author.timestamp);
          searchableText = undefined;
          renderList();
          if (!next.hasMore) {
            this.stopHistoryScroll?.();
            this.stopHistoryScroll = undefined;
            if (more.ownerDocument.activeElement === more) {
              const incoming = new Set(next.entries.map(item => item.oid));
              const firstVisible = orderedEntries.find(item => incoming.has(item.oid) && visibleRows.has(item.oid));
              const nextRow = firstVisible && visibleRows.get(firstVisible.oid);
              (nextRow?.querySelector<HTMLButtonElement>('.eg-history-entry') ?? input).focus({ preventScroll: true });
            }
            more.remove();
          }
        } catch (error) {
          if (!pagination.signal.aborted && body.isConnected) {
            retryRequired = true;
            buttonLabel(more, '重试');
            new Notice(message(error));
          }
        } finally {
          loading = false;
          more.removeAttribute('aria-disabled');
          more.removeAttribute('aria-busy');
        }
      };
      const more = list.createEl('button', { cls: 'eg-button', attr: { type: 'button' } });
      if (Platform.isMobile) more.addClass('eg-touch-button');
      buttonLabel(more, '继续加载 20 个版本');
      more.addEventListener('click', () => void loadMore());
      const root = this.contentEl;
      const onScroll = () => {
        if (retryRequired || root.scrollTop <= 0 || !more.getClientRects().length) return;
        if (more.getBoundingClientRect().top <= root.getBoundingClientRect().bottom + 24) void loadMore();
      };
      let timer: number | undefined;
      const scheduleCheck = () => {
        if (timer !== undefined) return;
        timer = window.setTimeout(() => {
          timer = undefined;
          onScroll();
        }, 80);
      };
      root.addEventListener('scroll', scheduleCheck, { passive: true });
      this.stopHistoryScroll = () => {
        pagination.abort();
        root.removeEventListener('scroll', scheduleCheck);
        window.clearTimeout(timer);
      };

    }
    if (!page.entries.length && !entry) list.createEl('p', { text: tr('完成首次保存后，这里会显示版本记录。') });
    if (!entry) return;
    body.addClass('eg-detail-page');
    workspace.addClass('eg-has-detail');
    const detail = workspace.createDiv({ cls: 'eg-detail-pane' });
    const back = button(detail, '返回历史列表', async wasFocused => {
      this.selectedCommit = ''; this.historyPath = '';
      await this.render(page, wasFocused ? { oid: entry.oid } : undefined);
    });
    if (focus === 'detail') focusIfIdle(back);
    const [title, ...lines] = entry.commit.message.trim().split(/\r?\n/);
    detail.createEl('h3', { text: title });
    const description = lines.join('\n').trim();
    if (description) detail.createEl('p', { text: description, cls: 'eg-history-description' });
    const metadata = disclosure(detail, 'history/metadata', '版本信息', this.groupStates, false);
    metadata.createEl('p', { text: `${entry.commit.author.name} · ${date(entry.commit.author.timestamp * 1000)} · ${entry.oid}`, cls: 'eg-muted' });
    const parentIndex = this.historyParents.get(entry.oid) ?? 0;
    const boundary = await this.plugin.engine.isHistoryBoundary(entry.oid);
    if (!body.isConnected) return;
    if (boundary && !this.comparisonStart) {
      detail.createEl('p', { text: tr('更早版本未保存在本机。可选择另一个已保留版本作为比较起点。'), cls: 'eg-muted' });
      return;
    }
    const parent = this.comparisonStart || entry.commit.parent[parentIndex] || null;
    detail.createEl('p', { text: parent ? trf`比较 ${parent.slice(0, 7)} → ${entry.oid.slice(0, 7)}` : tr('与首次保存前比较'), cls: 'eg-muted' });
    if (!this.comparisonStart && entry.commit.parent.length > 1) new Setting(detail).setName(tr('比较父版本')).addDropdown(dropdown => {
      entry.commit.parent.forEach((oid, index) => dropdown.addOption(String(index), trf`父版本 ${index + 1} · ${oid.slice(0, 7)}`));
      dropdown.setValue(String(parentIndex)).onChange(async value => { this.historyParents.set(entry.oid, Number(value)); await this.render(page); });
    });
    const read = this.historyPathsRead ??= new AbortController();
    const files = await this.plugin.engine.changedFileEntries(parent, entry.oid, this.historyFile || undefined, read.signal)
      .catch(error => { if (read.signal.aborted) return []; throw error; });
    if (read.signal.aborted) return;
    if (!body.isConnected) return;
    if (!files.length) detail.createEl('p', { text: tr('这两个版本没有文件差异。') });
    const firstParent = boundary ? undefined : entry.commit.parent[0];
    const pageSize = 20;
    const pageCount = Math.ceil(files.length / pageSize);
    let pageIndex = this.historyPath ? Math.floor(Math.max(0, files.findIndex(file => file.path === this.historyPath)) / pageSize) : 0;
    let firstParentPaths: Promise<Set<string>> | undefined;
    const navigation = pageCount > 1 ? detail.createDiv({ cls: 'eg-actions' }) : undefined;
    const changes = detail.createDiv();
    let previous: HTMLButtonElement, next: HTMLButtonElement, pageNumber: HTMLElement;
    const drawPage = async () => {
      changes.empty();
      const pageBody = changes.createDiv();
      if (navigation) {
        previous.disabled = pageIndex === 0;
        next.disabled = pageIndex + 1 >= pageCount;
        pageNumber.setText(`${pageIndex + 1} / ${pageCount}`);
      }
      const visible = files.slice(pageIndex * pageSize, (pageIndex + 1) * pageSize);
      let parentFiles: Set<string> | undefined;
      if (!this.plugin.data.settings.parentBinding && firstParent && parent !== firstParent && visible.some(file => !file.currentOid)) {
        firstParentPaths ??= this.plugin.engine.committedFiles(firstParent).then(paths => new Set(paths));
        parentFiles = await firstParentPaths;
        if (!pageBody.isConnected) return;
      }
      for (const file of visible) {
        const path = file.path;
        const row = pageBody.createDiv({ cls: 'eg-row' }); row.createSpan({ text: `${tr(file.kind)}　${path}` });
        if (file.kind !== '文件模式变更') button(row, '查看本次修改', async () => { this.historyPath = path; await this.render(page); });
        button(row, '与当前内容比较', async () => this.compareCurrent(path, entry.oid, file.currentOid));
        if (file.kind === '文件模式变更') continue;
        const inFirstParent = parent === firstParent ? file.previousOid : parentFiles?.has(path);
        const source = file.currentOid ? entry.oid : inFirstParent ? firstParent : '';
        if (source && !this.plugin.data.settings.parentBinding) button(row, file.currentOid ? '恢复此文件' : '恢复删除前内容', async () => this.restoreFile(source, path));
        if (this.historyPath === path) {
          const sizes = await this.plugin.engine.historyComparisonSizes(path, parent, entry.oid, file.previousOid, file.currentOid);
          if (!pageBody.isConnected) return;
          if (this.sizeOnly(path, sizes, [this.comparisonStart ? '比较起点' : '父版本', '所选版本'], pageBody)) continue;
          const versions = await this.plugin.engine.comparison(path, parent, entry.oid, () => !read.signal.aborted && pageBody.isConnected);
          if (!versions || !pageBody.isConnected) return;
          this.comparison(pageBody.createDiv(), path, versions.previous, versions.current, [this.comparisonStart ? '比较起点' : '父版本', '所选版本']);
        }
      }
    };
    if (navigation) {
      previous = button(navigation, '上一页', async () => { pageIndex--; await drawPage(); }, false, () => pageIndex === 0);
      pageNumber = navigation.createSpan({ attr: { 'aria-live': 'polite' } });
      next = button(navigation, '下一页', async () => { pageIndex++; await drawPage(); }, false, () => pageIndex + 1 >= pageCount);
    }
    await drawPage();
  }
  private sizeOnly(path: string, sizes: (number | null | undefined)[], labels: string[], parent?: HTMLElement, changed = false) {
    const settings = this.plugin.data.settings;
    const configured = settings.gitPreviewLimitMiB ?? REGULAR_GIT_LIMIT_MIB;
    const follow = settings.gitPreviewFollowRules ?? (configured === 0);
    const limit = !follow && Number.isSafeInteger(configured) && configured > 0 ? configured : REGULAR_GIT_LIMIT_MIB;
    const excluded = !allowsContentDiff(path, settings.diffExtensions);
    const exceedsLimit = excluded || sizes.some(size => size === undefined || typeof size === 'number' && size > limit * 1048576);
    if (!exceedsLimit && !changed) {
      if (!follow) return false;
      const rules = compileRules(settings.storageRules ?? []);
      if (!rules.length || !sizes.some(size => typeof size === 'number' &&
        routeWithMargin(path, size, rules, 'git', settings.routingMarginMB ?? 10)?.channel !== 'git')) return false;
    }
    const modal = parent ? undefined : new Modal(this.app);
    modal?.titleEl.setText(path);
    const panel = parent ?? modal!.contentEl;
    if (excluded) panel.createEl('p', { text: tr('该文件类型不显示内容差异。') });
    if (changed) panel.createEl('p', { text: tr('本地文件已变化，请重新打开预览。') });
    sizes.forEach((size, i) => {
      let value = size === undefined ? tr('大小未知') : tr('此版本中没有该文件');
      if (typeof size === 'number') {
        value = fileSizeLabel(size, 2);
        if (size > limit * 1048576 && value === fileSizeLabel(limit * 1048576, 2)) value = `> ${limit} MiB`;
      }
      panel.createEl('p', { text: tr(labels[i]) + ' · ' + value });
    });
    modal?.open();
    return true;
  }
  private async currentPreviewSize(path: string): Promise<number | null | undefined> {
    return this.previewSize(await this.plugin.engine.storage.adapter.stat?.(path));
  }
  private previewSize(stat: Awaited<ReturnType<Storage['adapter']['stat']>> | undefined): number | null | undefined {
    if (stat === null) return null;
    if (stat?.type === 'file' && Number.isSafeInteger(stat.size) && stat.size >= 0) return stat.size;
    return undefined;
  }
  private async readCurrentPreview(path: string, expected: number | null | undefined, active: () => boolean) {
    const before = await this.currentPreviewSize(path);
    if (!active()) return;
    if (before !== expected || before === undefined) return { size: before };
    if (before === null) return { size: before, bytes: null };
    const storage = this.plugin.engine.storage;
    try {
      const bytes = storage.readNativeRange ? await storage.readNativeRange(path, 0, before) : await storage.read(path);
      if (!active()) return;
      const after = await this.currentPreviewSize(path);
      if (after !== before || bytes.length > before) return { size: after === before ? bytes.length : after };
      return { size: after, bytes };
    } catch (error) {
      if (!active()) return;
      const after = await this.currentPreviewSize(path);
      if (after !== before) return { size: after };
      throw error;
    }
  }
  async compareCurrent(path: string, ref: string | null, oid?: string | null, panel?: HTMLElement) {
    const engine = this.plugin.engine;
    const isCurrent = this.beginPreview(panel);
    const [previous, currentSize] = await Promise.all([engine.historyFileSize(ref, path, oid), this.currentPreviewSize(path)]);
    const labels = ['所选历史版本', '当前内容'];
    if (!isCurrent() || this.sizeOnly(path, [previous, currentSize], labels, panel)) return;
    const historical = ref ? await engine.blob(ref, path) : null;
    if (!isCurrent()) return;
    const current = await this.readCurrentPreview(path, currentSize, isCurrent);
    if (!current || !isCurrent()) return;
    if (current.bytes === undefined) {
      this.sizeOnly(path, [previous, current.size], labels, panel, true);
      return;
    }
    if (panel) {
      if (panel.isConnected) this.comparison(panel.createDiv(), path, historical, current.bytes, labels);
    } else this.compare(path, historical, current.bytes, labels);
  }
  async restoreFile(ref: string, path: string) {
    if (this.plugin.data.settings.parentBinding) throw new Error(tr('请在上级仓库的 Git 客户端恢复此文件'));
    const isCurrent = this.beginPreview();
    const confirmation = new Modal(this.app); confirmation.titleEl.setText(tr('恢复这个文件')); confirmation.modalEl.addClass('eg-modal');
    applyDeviceLayout(confirmation.modalEl);
    confirmation.contentEl.createEl('p', { text: trf`将“${path}”恢复到 ${ref.slice(0, 7)}。当前内容会先保存到本地历史。` });
    const engine = this.plugin.engine;
    const labels = ['当前内容', '恢复后的内容'];
    const [local, historicalSize] = await Promise.all([engine.previewFileState(path), engine.historyFileSize(ref, path)]);
    const currentSize = this.previewSize(local.stat);
    if (!isCurrent()) return;
    if (!this.sizeOnly(path, [currentSize, historicalSize], labels, confirmation.contentEl)) {
      const historical = await engine.blob(ref, path);
      if (!isCurrent()) return;
      const current = await this.readCurrentPreview(path, currentSize, isCurrent);
      if (!current || !isCurrent()) return;
      if (current.bytes === undefined) this.sizeOnly(path, [current.size, historicalSize], labels, confirmation.contentEl, true);
      else {
        const comparison = new Comparison(confirmation.contentEl.createDiv(), engine, path, current.bytes, historical, labels);
        comparison.render(); confirmation.onClose = () => comparison.dispose();
      }
    }
    const confirm = this.operation(confirmation.contentEl, '确认恢复', async () => {
      await this.plugin.saveOpenNotes();
      try { await engine.restore(ref, path, local.signature); }
      catch (error) {
        if (!(error instanceof RestoreFileChanged) || !confirmation.contentEl.isConnected) throw error;
        confirmation.contentEl.createEl('p', { text: message(error), cls: 'eg-error', attr: { role: 'alert' } });
        const preview = button(confirmation.contentEl, '重新预览', async () => { confirmation.close(); await this.restoreFile(ref, path); });
        confirm.remove();
        preview.focus();
        return;
      }
      confirmation.close();
      const result = new Modal(this.app); result.titleEl.setText(tr('文件已恢复'));
      button(result.contentEl, '查看恢复结果', async () => { result.close(); const file = this.app.vault.getAbstractFileByPath(path); if (file instanceof TFile) await this.app.workspace.getLeaf('tab').openFile(file); });
      button(result.contentEl, '同步恢复结果', async () => { result.close(); await this.plugin.synchronize(true); }, true);
      result.open(); await this.render();
    }, true); confirmation.open();
  }
  protected conflictInventoryKey = '';
  protected conflictPreviewFile?: { path: string; signature: string };
  protected async conflictInventory() {
    return Promise.allSettled([
      this.plugin.cloud?.conflicts() ?? [],
      this.plugin.engine.transaction(),
      this.plugin.data.settings.parentBinding && this.plugin.parentConflicts ? this.plugin.parentConflictState() : { paths: [], pending: false },
    ]);
  }
  protected inventoryKey(results: Awaited<ReturnType<SyncView['conflictInventory']>>) {
    return JSON.stringify(results.map((result, index) => {
      if (result.status === 'rejected') return ['error', message(result.reason)];
      if (index !== 1 || !result.value) return ['ok', result.value];
      const transaction = result.value as Awaited<ReturnType<Engine['transaction']>>;
      if (!transaction) return ['ok', null];
      return ['ok', transaction.id, transaction.phase, transaction.ours, transaction.theirs,
        transaction.externalMerge, transaction.conflicts, transaction.resolved,
        transaction.conflicts.map(path => transaction.base?.[path])];
    }));
  }
  async conflicts(body: HTMLElement, loaded?: Awaited<ReturnType<SyncView['conflictInventory']>>) {
    const generation = this.generation;
    const cloud = this.plugin.cloud;
    const inventory = loaded ?? await this.conflictInventory();
    const [cloudResult, gitResult, parentResult] = inventory;
    if (generation !== this.generation) return;
    this.conflictInventoryKey = this.inventoryKey(inventory);
    this.conflictPreviewFile = undefined;
    const records = cloudResult.status === 'fulfilled' ? cloudResult.value : [];
    const transaction = gitResult.status === 'fulfilled' ? gitResult.value : null;
    const parentPaths = parentResult.status === 'fulfilled' ? parentResult.value.paths : [];
    const parentPending = parentResult.status === 'fulfilled' && parentResult.value.pending;
    const cloudError = cloudResult.status === 'rejected' ? trf`网盘冲突读取失败 · ${message(cloudResult.reason)}` : '';
    const gitError = gitResult.status === 'rejected' ? trf`同步记录读取失败 · ${message(gitResult.reason)}` : '';
    const parentError = parentResult.status === 'rejected' ? trf`上级仓库冲突读取失败 · ${message(parentResult.reason)}` : '';
    for (const error of [cloudError, gitError, parentError]) {
      if (error) body.createEl('p', { text: error, cls: 'eg-error', attr: { role: 'alert' } });
    }
    if (!cloudError) this.cloudConflicts = records.length;
    if (!parentError && !gitError) this.externalConflict = Boolean(parentPending || transaction?.externalMerge);
    this.updateHeaderStatus();
    const entries = [
      ...records.map(record => ({ source: 'cloud', path: record.path })),
      ...(transaction?.externalMerge || parentPending || parentError ? [] : transaction?.conflicts ?? []).map(path => ({ source: 'git', path })),
    ].map(entry => ({ ...entry, key: entry.source + '/' + entry.path }));
    const session = transaction ? transaction.id ?? JSON.stringify([transaction.ours, transaction.theirs, transaction.base]) : '';
    if (!gitError && session !== this.conflictSession) {
      for (const key of this.conflictChoices.keys()) if (key.startsWith('git/')) this.conflictChoices.delete(key);
      if (this.selectedConflict.startsWith('git/')) {
        this.selectedConflict = '';
        this.pickerLimit = 20;
      }
      this.conflictSession = session;
    }
    const keys = new Set(entries.map(entry => entry.key));
    for (const key of this.conflictChoices.keys()) {
      const unavailable = key.startsWith('git/') ? gitError || parentError : cloudError;
      if (!unavailable && !keys.has(key)) this.conflictChoices.delete(key);
    }
    if (entries.length === 1) this.selectedConflict = entries[0].key;
    const selected = entries.find(entry => entry.key === this.selectedConflict);
    if (!selected) this.selectedConflict = '';
    if (entries.length > 1) {
      const list = body.createDiv({ cls: 'eg-conflict-picker', attr: { 'aria-label': tr('选择文件') } });
      const pathCounts = new Map<string, number>();
      for (const { path } of entries) pathCounts.set(path, (pathCounts.get(path) ?? 0) + 1);
      const options = list.createDiv({ cls: 'eg-conflict-picker-options' });
      let displayed = 0;
      const more = entries.length > this.pickerLimit
        ? button(list, '更多', async () => { this.pickerLimit += 20; appendFiles(); }) : undefined;
      const appendFiles = () => {
        const end = Math.min(entries.length, this.pickerLimit);
        for (; displayed < end; displayed++) {
          const entry = entries[displayed];
          const label = pathCounts.get(entry.path)! > 1
            ? entry.path + ' · ' + (entry.source === 'git' ? 'Git' : tr('网盘冲突')) : entry.path;
          const control = literalButton(options, label, async () => {
            this.selectedConflict = entry.key;
            await this.render();
          });
          control.setAttribute('aria-pressed', String(selected === entry));
          control.setAttribute('data-eg-conflict-focus', '');
        }
        if (more) more.hidden = displayed === entries.length;
      };
      appendFiles();
    }
    if (parentPending) {
      body.createEl('p', { text: tr(parentPaths.length ? '请在 GitHub Desktop 中合并本机与远程版本，完成后点继续同步。' : '文件冲突已处理，请在 Git 客户端完成合并提交后继续同步。') });
      const list = body.createEl('ul');
      for (const path of parentPaths) list.createEl('li', { text: path });
      this.operation(body, '继续同步', async () => this.plugin.synchronize(true), true).setAttribute('data-eg-conflict-focus', '');
      if (!entries.length) return;
    } else if (transaction?.externalMerge) {
      const instruction = this.plugin.data.settings.repositoryMode === 'existing'
        ? '请在 GitHub Desktop 中合并本机与远程版本，完成后点继续同步。'
        : '请在另一份已连接的 Git 仓库中合并双方版本并推送，再回来点继续同步。';
      body.createEl('p', { text: tr(instruction) });
      this.operation(body, '继续同步', async () => this.plugin.synchronize(true), true).setAttribute('data-eg-conflict-focus', '');
      if (!entries.length) return;
    }
    if (!entries.length) {
      if (parentError || cloudError || gitError) return;
      const summary = transaction?.resolved?.length ? '处理已完成，可以继续同步。'
        : transaction ? '上次同步尚未完成，可以继续同步。' : '目前没有需要处理的冲突。';
      body.createEl('p', { text: tr(summary) });
      if (transaction || this.plugin.cloud || this.resolvedConflict)
        this.operation(body, '继续同步', async () => this.plugin.synchronize(true), true).setAttribute('data-eg-conflict-focus', '');
      return;
    }
    if (!selected) return;
    const path = selected.path;
    const key = selected.key;
    const saveResolution = async (write: () => Promise<void>) => {
      const doc = body.ownerDocument;
      const initialFocus = doc.activeElement;
      await this.plugin.saveOpenNotes();
      try { await write(); }
      catch (error) {
        if (generation === this.generation && !this.plugin.engine.running && !this.plugin.syncing) await this.render();
        throw error;
      }
      this.resolvedConflict = true;
      this.conflictChoices.delete(key);
      this.plugin.refreshConflictSummary();
      if (generation === this.generation) {
        const focus = doc.activeElement;
        const moveFocus = focus === doc.body || focus === initialFocus && body.contains(focus);
        await this.render();
        if (moveFocus && this.tab === '需要处理' && doc.activeElement === doc.body) {
          this.contentEl.querySelector<HTMLElement>('[data-eg-conflict-focus]:not(:disabled)')?.focus({ preventScroll: true });
        }
      }
    };
    if (this.pendingConflictPreview) await this.pendingConflictPreview.catch(() => {});
    if (generation !== this.generation) return;
    if (selected.source === 'git' && transaction && (transaction.phase === 'apply'
      || transaction.phase === 'conflict' && transaction.ours && transaction.theirs)) {
      const engine = this.plugin.engine;
      const applying = transaction.phase === 'apply';
      const [local, head] = applying ? await Promise.all([engine.previewFileState(path), engine.head()]) : [null, undefined];
      const stat = local?.stat ?? null;
      const sizes = applying
        ? [stat === null ? null : stat.type === 'file' ? stat.size : undefined, await engine.historyFileSize(head ?? null, path)]
        : await engine.historyComparisonSizes(path, transaction.ours!, transaction.theirs!);
      if (generation !== this.generation) return;
      if (local) this.conflictPreviewFile = { path, signature: local.signature };
      const summary = document.createElement('div');
      if (this.sizeOnly(path, sizes, ['本机', '远程'], summary)) {
        body.createEl('strong', { text: path });
        body.appendChild(summary);
        const select = body.createEl('select', { attr: { 'aria-label': tr('整份文件选择'), 'data-eg-conflict-focus': '', 'data-eg-conflict-select': '' } });
        select.createEl('option', { attr: { value: '' }, text: tr('选择要保留的内容') });
        select.createEl('option', { attr: { value: 'local' }, text: tr(sizes[0] === null ? '采用本机删除' : '本机') });
        select.createEl('option', { attr: { value: 'remote' }, text: tr(sizes[1] === null ? '采用远程删除' : '远程') });
        if (sizes.every(size => size !== null)) select.createEl('option', { attr: { value: 'both' }, text: tr('重命名本机，保留两份') });
        const apply = this.operation(body, '应用选择', async () => {
          const side = select.value;
          if (side !== 'local' && side !== 'remote' && side !== 'both') return;
          await saveResolution(() => local
            ? engine.resolveApplySide(path, side, transaction, head, local.signature)
            : engine.resolveMergeSide(path, side, transaction));
        }, true);
        const update = () => {
          apply.setAttribute('data-eg-blocked', String(!select.value));
          select.disabled = this.operationsBusy;
          apply.disabled = this.operationsBusy || !select.value || apply.dataset.egPending === 'true';
        };
        select.addEventListener('change', update);
        update();
        return;
      }
    }
    const readPreview = async () => {
      const local = selected.source === 'cloud' ? await this.plugin.engine.previewFileState(path) : null;
      if (generation !== this.generation) return;
      if (local) this.conflictPreviewFile = { path, signature: local.signature };
      const preview = selected.source === 'cloud' && cloud
        ? await this.plugin.engine.exclusive(() => cloud.versions(path), { repository: false, refreshFiles: false })
        : undefined;
      const versions = preview ? { local: preview.local, remote: preview.remote, merged: null } : await this.plugin.engine.conflictVersions(path);
      if (generation !== this.generation) return;
      const fingerprint = preview ? JSON.stringify(preview.conflict) : await conflictFingerprint(versions);
      if (generation !== this.generation) return;
      const allowed = allowsContentDiff(path, this.plugin.data.settings.diffExtensions);
      const plan = !allowed || preview?.attachments?.local || preview?.attachments?.remote
        ? { blocks: [{ local: '', remote: '', localLine: undefined, remoteLine: undefined }], wholeFile: true, sections: [0], identicalText: false }
        : conflictPlan(versions);
      const details = async (side: 'local' | 'remote') => {
        if (preview) return preview.attachments?.[side];
        const bytes = versions[side];
        if (!plan.wholeFile || !bytes || isText(bytes)) return null;
        const pointer = parsePointer(bytes);
        const oid = pointer?.oid ?? await hashBytes(bytes);
        const storage = this.plugin.engine.storage;
        const stat = side === 'local' ? await storage.adapter.stat(path) : null;
        const snapshot = stat?.type === 'file' && (stat.size <= FILE_CHUNK || storage.adapter.openRead || storage.adapter.getResourcePath)
          ? await new FileStore(storage).snapshot(path) : null;
        const identity = snapshot?.oid === oid ? snapshot.identity : undefined;
        return { oid, size: pointer?.size ?? bytes.length, createdAt: identity?.ctime, modifiedAt: identity?.mtime };
      };
      return { preview, path, versions, fingerprint, plan, allowed, details: { local: await details('local'), remote: await details('remote') } };
    };
    const pending = readPreview();
    this.pendingConflictPreview = pending;
    let file;
    try { file = await pending; }
    finally { if (this.pendingConflictPreview === pending) this.pendingConflictPreview = undefined; }
    if (!file) return;
    const { preview, fingerprint, plan } = file;
    if (generation !== this.generation) return;
    if (this.conflictChoices.get(key)?.fingerprint !== fingerprint) {
      this.conflictChoices.set(key, { fingerprint, choices: new Array(plan.blocks.length) });
    }
    const draft = this.conflictChoices.get(key)!;
    body.addClass('eg-conflict-page');
    const toolbar = body.createDiv({ cls: 'eg-conflict-toolbar' });
    const progress = toolbar.createSpan({ cls: 'eg-conflict-progress', attr: { 'aria-live': 'polite' } });
    const actions = toolbar.createDiv({ cls: 'eg-actions' });
    const wholeInputs: HTMLInputElement[] = [];
    const refresh = () => {
      const total = plan.blocks.length;
      const selected = draft.whole ? total : draft.choices.filter(Boolean).length;
      for (const input of wholeInputs) input.checked = 'whole-' + draft.whole === input.value;
      progress.setText(trf`已选择 ${selected} / ${total} 处`);
      apply.setAttribute('data-eg-blocked', String(selected !== total));
      apply.disabled = this.operationsBusy || selected !== total || apply.dataset.egPending === 'true';
      for (const input of body.querySelectorAll<HTMLInputElement>('[data-eg-conflict-choice]')) {
        input.checked = draft.choices[Number(input.getAttribute('data-eg-block'))] === input.value;
        input.closest('label')!.classList.toggle('is-selected', input.checked);
      }
      for (const input of body.querySelectorAll<HTMLInputElement>('[data-eg-conflict-all]')) {
        const count = draft.choices.filter(choice => choice === input.dataset.egConflictAll).length;
        input.checked = count === total;
        input.indeterminate = count > 0 && count < total;
        input.setAttribute('aria-checked', input.indeterminate ? 'mixed' : String(input.checked));
        input.disabled = this.operationsBusy;
      }
    };
    const apply = this.operation(actions, preview ? '保存处理结果' : '应用选择', async () => {
      const side = draft.whole ?? (plan.wholeFile ? draft.choices[0] : undefined);
      const edited = side ? undefined : assembleConflict(plan, draft.choices);
      await saveResolution(async () => {
        if (preview && cloud) {
          await this.plugin.engine.exclusive(() => cloud.resolve(path, side ?? 'edited', preview.conflict,
            edited === undefined ? undefined : new TextEncoder().encode(edited)), { repository: false });
        } else {
          await this.plugin.engine.resolveConflicts([{ path, fingerprint, choice: side ?? 'edit', edited }]);
        }
      });
    }, true);
    const whole = body.createDiv({ cls: 'eg-actions' });
    whole.createSpan({ text: tr('整份文件选择') });
    for (const side of ['local', 'remote'] as const) {
      const title = tr(side === 'local' ? '本机' : '远程');
      const label = whole.createEl('label', { text: title });
      const input = label.createEl('input', { attr: { type: 'radio', name: 'eg-whole-' + key, value: 'whole-' + side,
        'data-eg-cloud-choice': 'true', 'aria-label': path + ' ' + title } });
      if (side === 'local') input.setAttribute('data-eg-conflict-focus', '');
      input.disabled = this.operationsBusy;
      wholeInputs.push(input);
      input.addEventListener('change', () => { draft.whole = side; draft.choices.fill(undefined); refresh(); });
    }
    body.createEl('p', { text: tr('选择要保留的内容'), cls: 'eg-muted eg-conflict-hint' });
    const list = body.createDiv({ cls: 'eg-conflict-list', attr: { 'aria-label': tr('冲突内容对照') } });
    const columns = list.createDiv({ cls: 'eg-conflict-columns' });
    for (const [side, title] of [['local', '本机'], ['remote', '远程']] as const) {
      const label = columns.createEl('label', { cls: 'eg-conflict-column' });
      label.createSpan({ text: tr(title) });
      const input = label.createEl('input', { attr: { type: 'checkbox', 'data-eg-conflict-all': side,
        'aria-label': trf`全选${tr(title)}内容` } });
      input.addEventListener('change', () => {
        const checked = input.checked;
        draft.whole = undefined;
        plan.blocks.forEach((_, index) => {
          if (checked) draft.choices[index] = side;
          else if (draft.choices[index] === side) draft.choices[index] = undefined;
        });
        refresh();
      });
    }
    const group = disclosure(list, key, '', this.groupStates);
    if (preview) group.addClass('eg-cloud-conflict');
    group.addClass('eg-conflict-file');
    const heading = group.querySelector('summary')!;
    heading.addClass('eg-conflict-file-heading');
    heading.createSpan({ text: file.path });
    if (preview) group.createEl('p', { text: tr(preview.conflict.reason), cls: 'eg-muted' });
    else heading.createSpan({ text: file.plan.wholeFile ? tr('整份文件选择') : trf`${file.plan.blocks.length} 处冲突`, cls: 'eg-muted' });
    if (preview ? preview.conflict.local && preview.conflict.remote : file.versions.local && file.versions.remote) {
      this.operation(group, '重命名本机，保留两份', async () => {
        await saveResolution(async () => {
          if (preview && cloud) await this.plugin.engine.exclusive(() => cloud.resolve(path, 'rename-local', preview.conflict), { repository: false });
          else await this.plugin.engine.keepLocalConflictCopy(file.path, file.fingerprint);
        });
      });
    }
    const rows = group.createDiv();
    let displayed = 0;
    const more = button(group, '更多', async () => appendRows());
    const appendRows = () => {
      const end = Math.min(displayed + 40, plan.blocks.length);
      for (; displayed < end; displayed++) {
        const index = displayed;
        const block = plan.blocks[index];
        const row = rows.createDiv({ cls: preview ? 'eg-conflict-row eg-cloud-difference' : 'eg-conflict-row', attr: { role: 'radiogroup', 'aria-label': trf`${file.path} 第 ${index + 1} 处冲突` } });
        for (const [side, title] of [['local', '本机'], ['remote', '远程']] as const) {
          const label = row.createEl('label', { cls: 'eg-conflict-option' });
          const input = label.createEl('input', { attr: { type: 'radio', name: `conflict-${key}-${index}`,
            value: side, 'data-eg-conflict-choice': 'true', 'data-eg-path': file.path, 'data-eg-block': String(index),
            'aria-label': trf`${file.path} 第 ${index + 1} 处冲突 ${tr(title)}` } });
          input.disabled = this.operationsBusy;
          label.createSpan({ text: tr(title), cls: 'eg-conflict-side-name' });
          const line = side === 'local' ? block.localLine : block.remoteLine;
          if (line) label.createSpan({ text: trf`第 ${line} 行起`, cls: 'eg-conflict-line' });
          const content = !file.allowed
            ? typeof file.details[side]?.size === 'number' ? fileSizeLabel(file.details[side]!.size!, 2) : file.details[side] ? tr('大小未知') : file.versions[side] ? fileSizeLabel(file.versions[side]!.length, 2) : tr('此版本中没有该文件')
            : file.plan.wholeFile
            ? file.plan.identicalText ? tr('两边文本相同') : readable(file.versions[side])
            : block[side] || tr('此处内容已删除');
          label.createEl('pre', { text: !file.allowed ? content : file.details[side] ? conflictFileDetails(file.details[side]!) : content });
          input.addEventListener('change', () => {
            draft.whole = undefined;
            draft.choices[index] = side;
            refresh();
          });
        }
      }
      more.hidden = displayed >= plan.blocks.length;
      refresh();
    };
    appendRows();
  }

}
class ConflictDocumentView extends SyncView {
  tab: Tab = '需要处理';
  getViewType() { return CONFLICT_VIEW; }
  getDisplayText() { return tr('冲突处理'); }
  getIcon() { return 'git-merge'; }
  private controlsBusy?: boolean;
  async refreshOnOpen() {
    const generation = this.generation;
    const destination = this.plugin.syncDestinationId();
    const cloud = this.plugin.cloud;
    const file = this.conflictPreviewFile;
    const [inventory, current] = await Promise.all([
      this.conflictInventory(),
      file ? this.plugin.engine.previewFileState(file.path).then(state => state.signature, () => undefined) : undefined,
    ]);
    if (generation !== this.generation) return;
    if (destination !== this.plugin.syncDestinationId() || cloud !== this.plugin.cloud) await this.render();
    else if (this.inventoryKey(inventory) !== this.conflictInventoryKey || file && file.signature !== current) await this.renderInventory(inventory);
  }
  updateStatus() { this.updateSyncControls(); }
  updateSyncControls() {
    const busy = this.operationsBusy;
    if (this.controlsBusy === busy) return;
    this.controlsBusy = busy;
    super.updateSyncControls();
  }
  async render() {
    await this.renderInventory();
  }
  private async renderInventory(inventory?: Awaited<ReturnType<SyncView['conflictInventory']>>) {
    const generation = ++this.generation;
    const root = this.contentEl;
    root.empty();
    root.addClass('easy-github', 'eg-conflict-document');
    applyDeviceLayout(root);
    const body = root.createDiv({ cls: 'eg-body' });
    const loading = body.createEl('p', { text: tr('正在读取…'), cls: 'eg-muted', attr: { role: 'status' } });
    try {
      await this.conflicts(body, inventory);
    } catch (error) {
      if (generation === this.generation) body.createEl('p', { text: message(error), cls: 'eg-error' });
    } finally {
      loading.remove();
      if (generation === this.generation) {
        this.controlsBusy = undefined;
        this.updateStatus();
      }
    }
  }
  async onClose() {
    await super.onClose();
    this.contentEl.empty();
  }
}

function conflictFileDetails(file: { oid: string; size?: number; createdAt?: number; modifiedAt?: number }) {
  const time = (value?: number) => typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 8.64e15
    ? date(value) : tr('未知');
  return [
    file.size === undefined ? tr('大小未知') : trf`大小 ${fileSizeLabel(file.size, 2)}`,
    trf`创建时间 ${time(file.createdAt)}`,
    trf`上次修改时间 ${time(file.modifiedAt)}`,
    `SHA-256 ${file.oid}`,
  ].join('\n');
}
function isText(bytes: Uint8Array | null): boolean {
  if (!bytes) return true;
  if (parsePointer(bytes) || bytes.length > 1024 * 1024 || bytes.includes(0)) return false;
  try { new TextDecoder('utf-8', { fatal: true }).decode(bytes); return true; } catch { return false; }
}
function readable(bytes: Uint8Array | null): string {
  if (bytes === null) return tr('此版本中没有该文件');
  const pointer = parsePointer(bytes);
  if (pointer) return `${trf`大附件 · ${(pointer.size / 1048576).toFixed(1)} MiB`}\nSHA-256 ${pointer.oid}`;
  return isText(bytes) ? new TextDecoder().decode(bytes) : trf`二进制附件 · ${(bytes.length / 1048576).toFixed(1)} MiB`;
}
class SettingsTab extends PluginSettingTab {
  requestedSection?: SettingsSection;
  private activeSection?: SettingsSection;
  renderTask: Promise<void> = Promise.resolve();
  private visible = false;
  private generation = 0;
  private groupStates = new Map<string, boolean>();
  private autoRepoAttempt?: { provider: string; token: string };
  private resize = () => applyDeviceLayout(this.containerEl);
  constructor(private plugin: EasyGitHub) { super(plugin.app, plugin); }
  private numericSetting(row: Setting, key: 'historyCleanupDays' | 'historyCleanupKeep' | 'syncReadMiBPerSecond' | 'startupDelaySeconds' | 'retryDelayMinutes' | 'refreshIntervalSeconds', fallback: number, min: number, max: number) {
    const settings = this.plugin.data.settings;
    row.addText(text => {
      const input = text.inputEl;
      const decimals = key === 'refreshIntervalSeconds';
      input.inputMode = decimals ? 'decimal' : 'numeric';
      input.setAttribute('aria-label', row.nameEl.textContent ?? '');
      const saved = () => {
        const value = settings[key];
        return typeof value === 'number' && value >= min && value <= max && (decimals || Number.isInteger(value)) ? value : fallback;
      };
      const restore = () => text.setValue(String(saved()));
      restore();
      const save = async () => {
        const value = Number(input.value);
        if (!(decimals ? /^(?:\d+\.?\d*|\.\d+)$/ : /^\d+$/).test(input.value) || value < min || value > max) { restore(); return; }
        const previous = settings[key];
        if (value === saved()) { restore(); return; }
        settings[key] = value;
        restore();
        try { await this.plugin.persist(); }
        catch (error) {
          if (settings[key] === value) {
            settings[key] = previous;
            if (input.value === String(value)) restore();
          }
          new Notice(message(error));
        }
      };
      input.addEventListener('blur', () => void save());
      input.addEventListener('keydown', event => {
        if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); void save(); }
      });
    });
  }
  private drafts = new Map<SettingsSection, ReturnType<typeof captureDrafts>>();
  rememberDrafts() {
    if (!this.visible) return;
    for (const page of this.containerEl.querySelectorAll<HTMLElement>('[data-eg-settings-section]')) {
      this.drafts.set(page.dataset.egSettingsSection as SettingsSection, captureDrafts(page));
    }
  }
  display() {
    this.visible = true;
    window.removeEventListener('resize', this.resize);
    window.addEventListener('resize', this.resize);
    this.renderTask = this.render();
  }
  ensureSection(section?: SettingsSection) {
    // Opening and selecting a native tab can trigger separate display calls.
    if (!section || this.visible && this.activeSection === section) return;
    this.requestedSection = section;
    this.display();
  }
  hide() {
    this.visible = false;
    this.drafts.clear();
    this.activeSection = undefined;
    this.generation++;
    window.removeEventListener('resize', this.resize);
  }
  async render() {
    if (!this.visible) return;
    const generation = ++this.generation;
    const root = this.containerEl;
    const position = root.scrollTop;
    const requested = this.requestedSection;
    this.requestedSection = undefined;
    if (requested) this.activeSection = requested;
    rememberGroups(root, this.groupStates);
    root.empty(); root.addClass('easy-github', 'eg-native-settings');
    applyDeviceLayout(root);
    const heading = root.createDiv({ cls: 'eg-language-heading' });
    heading.createEl('h2', { text: PLUGIN_NAME });
    root.createEl('p', { cls: 'eg-muted', attr: { 'data-eg-settings-status': 'true', role: 'status', 'aria-live': 'polite' } });
    const sections: SettingsSection[] = ['网盘连接', '连接与仓库', '自动同步', '文件与附件', '配置备份', '日志'];
    const titles: Record<SettingsSection, string> = { '网盘连接': '网盘连接', '连接与仓库': 'Git 连接', '自动同步': '自动同步', '文件与附件': '同步设置', '配置备份': '插件与配置同步', '日志': '日志' };
    const navigation = root.createDiv({ cls: 'eg-settings-navigation setting-items', attr: { 'data-eg-settings-navigation': 'true' } });
    const back = button(root, '返回设置', async () => { const previous = this.activeSection; this.activeSection = undefined; showPage();
      navigation.querySelector<HTMLElement>(`[data-eg-settings-target="${previous}"]`)?.focus(); });
    back.addClass('eg-settings-back');
    for (const section of sections) {
      if (section === '日志') {
        const languageRow = new Setting(navigation).setName('语言：Language');
        this.plugin.languageSwitch(languageRow.controlEl);
      }
      const row = new Setting(navigation).setName(tr(titles[section]));
      const item = row.settingEl;
      item.addClass('eg-settings-nav-item'); item.setAttribute('role', 'button'); item.setAttribute('tabindex', '0');
      item.setAttribute('aria-label', tr(titles[section]));
      item.setAttribute('data-eg-settings-target', section);
      const arrow = row.controlEl.createSpan({ attr: { 'aria-hidden': 'true' } }); setIcon(arrow, 'chevron-right');
      const open = () => { this.activeSection = section; this.renderTask = mount(section); showPage(); back.focus(); };
      item.addEventListener('click', open);
      item.addEventListener('keydown', event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); open(); } });
    }
    const showPage = () => {
      navigation.hidden = Boolean(this.activeSection); back.hidden = !this.activeSection;
      for (const section of sections) {
        const element = root.querySelector<HTMLDetailsElement>(`[data-eg-settings-section="${section}"]`);
        if (element) { element.hidden = this.activeSection !== section; if (!element.hidden) element.open = true; }
      }
      root.scrollTop = 0;
    };
    const mount = async (section: SettingsSection) => {
      if (root.querySelector(`[data-eg-settings-section="${section}"]`)) {
        if (section === '日志') await this.renderSettingsLog(root);
        return;
      }
      if (!this.visible || generation !== this.generation) return;
      const flatPage = section === '日志' || section === '配置备份';
      const container = flatPage ? root.createEl('section') : disclosure(root, `settings/${section}`, titles[section], this.groupStates);
      if (flatPage) container.createEl('h3', { text: tr(titles[section]) });
      container.addClass('eg-settings-section'); container.setAttribute('data-eg-settings-section', section);
      container.hidden = this.activeSection !== section;
      if (!container.hidden && container.tagName === 'DETAILS') container.setAttribute('open', '');
      const content = container.createDiv({ cls: section === '配置备份' ? 'eg-config-settings' : section === '日志' ? 'eg-settings-log'
        : section === '连接与仓库' || section === '网盘连接' ? 'eg-connection-cards' : 'eg-settings-card setting-items' });
      try {
        if (section === '连接与仓库') {
          const git = disclosure(content, 'connection/git', 'Git', this.groupStates);
          git.addClass('eg-settings-card', 'eg-connection-card', 'setting-items');
          const gitBody = git.createDiv({ cls: 'eg-connection-body' });
          try { await this.connection(gitBody); }
          catch (error) {
            if (!this.visible || generation !== this.generation) return;
            gitBody.createEl('p', { text: message(error), cls: 'eg-error' });
          }
          if (!this.visible || generation !== this.generation) return;
          if (!Platform.isMobile) {
          const lfs = disclosure(content, 'connection/lfs', 'Git LFS', this.groupStates);
          lfs.addClass('eg-settings-card', 'eg-connection-card', 'setting-items');
          new Setting(lfs).setName(tr('大文件 LFS')).setDesc(tr('未命中存储规则时生效；规则中选择 LFS 不受此开关影响。服务支持和配额需向平台确认。'))
            .addToggle(toggle => toggle.setValue(this.plugin.data.settings.lfs).onChange(async value => {
              const previous = this.plugin.data.settings.lfs; this.plugin.data.settings.lfs = value;
              try { await this.plugin.persist(); } catch (error) { this.plugin.data.settings.lfs = previous; toggle.setValue(previous); throw error; }
            }));
          lfs.createEl('p', { text: tr('使用标准 Git LFS；网盘分片设置不适用于 LFS，手机端大文件可能受传输限制。'), cls: 'eg-muted' });
          new Setting(lfs).setName(tr('平台状态')).setDesc(`${this.plugin.provider.name} · ${tr('尚未检查服务和配额')}`);
          const recentLfs = lfs.createEl('p', { cls: 'eg-muted', attr: { role: 'status', 'aria-live': 'polite' } });
          button(lfs, '查看最近 LFS 传输', async () => {
            const connection = `${this.plugin.provider.name} / ${this.plugin.data.settings.repository}`;
            const rows = await this.plugin.engine.transfers.list();
            if (connection !== `${this.plugin.provider.name} / ${this.plugin.data.settings.repository}`) throw new Error('仓库连接已变化，请重试');
            const latest = rows.filter(row => row.channel === 'lfs' && row.connection === connection)
              .sort((a, b) => b.startedAt - a.startedAt)[0];
            recentLfs.setText(latest ? `${tr('最近 LFS 传输')} · ${tr(latest.status)} · ${date(latest.finishedAt ?? latest.startedAt)}` : tr('当前仓库没有 LFS 传输记录'));
          });
          const lfsHelp: Partial<Record<ProviderId, string>> = {
            github: 'https://docs.github.com/en/billing/concepts/product-billing/git-lfs',
            codeup: 'https://help.aliyun.com/zh/yunxiao/user-guide/codeup-git-lfs-feature-introduction',
            gitlab: 'https://docs.gitlab.com/topics/git/lfs/',
            gitee: 'https://help.gitee.com/',
          };
          const helpUrl = lfsHelp[this.plugin.provider.id];
          if (helpUrl) button(lfs, '平台 LFS 说明', async () => { window.open(helpUrl); });
          new Setting(lfs).setName(tr('阈值（MB）')).addText(text => text.setValue(String(this.plugin.data.settings.lfsThresholdMB)).onChange(async value => {
            const amount = Number(value);
            if (!Number.isFinite(amount) || amount <= 0 || amount > 100) return;
            const previous = this.plugin.data.settings.lfsThresholdMB; this.plugin.data.settings.lfsThresholdMB = amount;
            try { await this.plugin.persist(); } catch (error) { this.plugin.data.settings.lfsThresholdMB = previous; throw error; }
          }));
          }
          const author = disclosure(content, 'connection/author', '提交身份', this.groupStates);
          author.addClass('eg-settings-card', 'eg-connection-card', 'setting-items');
          this.advancedSettings(author.createDiv({ cls: 'eg-connection-body' }));
          this.gitIgnoreSettings(disclosure(content, 'settings/git-advanced', '高级设置', this.groupStates, false));
        }
        else if (section === '网盘连接') {
          const cloud = disclosure(content, 'connection/cloud', '网盘', this.groupStates);
          cloud.addClass('eg-settings-card', 'eg-connection-card', 'setting-items');
          this.quarkConnection(cloud.createDiv({ cls: 'eg-connection-body' }));
        }
        else if (section === '自动同步') {
          this.syncSettings(content);
          this.retrySettings(disclosure(content, 'settings/auto-advanced', '高级设置', this.groupStates, false));
        }
        else if (section === '文件与附件') {
          this.fileSettings(content);
          this.syncGitIgnoreSettings(content);
          const advanced = disclosure(content, 'settings/sync-advanced', '高级设置', this.groupStates, false);
          this.routingMarginSetting(advanced);
          this.refreshIntervalSetting(advanced);
        }
        else if (section === '配置备份') this.backupSettings(content);
        else if (section === '日志') { content.setAttribute('data-eg-settings-log', 'true'); }
      } catch (error) { content.createEl('p', { text: message(error), cls: 'eg-error' }); }
      if (generation !== this.generation) return;
      this.drafts.get(section)?.(container);
      this.drafts.delete(section);
      if (section === '日志') await this.renderSettingsLog(root);
      this.updateStatus();
    };
    if (this.activeSection) await mount(this.activeSection);
    if (!this.visible || generation !== this.generation) return;
    showPage();
    this.updateStatus();
    if (!requested) root.scrollTop = position;
    if (requested) root.querySelector(`[data-eg-settings-section="${requested}"]`)?.scrollIntoView({ block: 'start' });
  }
  private async renderSettingsLog(root: HTMLElement, reload = false) {
    const log = root.querySelector<HTMLElement>('[data-eg-settings-log]');
    if (!log) return;
    let refresh = log.querySelector<HTMLButtonElement>('[data-eg-log-refresh]');
    if (!refresh) {
      const diagnostic = new Setting(log).setName(tr('同步记录'));
      const control = diagnostic.controlEl.createEl('button', { cls: 'eg-button', attr: { type: 'button', 'data-eg-log-refresh': '' } });
      if (Platform.isMobile) control.addClass('eg-touch-button');
      buttonLabel(control, '刷新');
      control.addEventListener('click', () => {
        if (!control.hasAttribute('aria-busy')) void this.renderSettingsLog(root, true);
      });
      refresh = control;
      log.createDiv({ attr: { 'data-eg-log-rows': '' } });
    }
    const body = log.querySelector<HTMLElement>('[data-eg-log-rows]')!;
    const controls = refresh.parentElement!;
    for (const status of log.querySelectorAll('[data-eg-log-status]')) status.remove();
    const loading = log.createEl('p', { text: tr('正在读取…'), cls: 'eg-muted', attr: { role: 'status', 'data-eg-log-status': '' } });
    body.before(loading);
    refresh.setAttribute('aria-disabled', 'true');
    refresh.setAttribute('aria-busy', 'true');
    try {
      const records = await this.plugin.visibleRecords(reload);
      if (!loading.isConnected || !this.visible || this.activeSection !== '日志') return;
      const expanded = new Set(Array.from(body.querySelectorAll<HTMLDetailsElement>('details[data-eg-record][open]'), row => row.dataset.egRecord));
      body.empty();
      controls.querySelector('[data-eg-copy-log]')?.remove();
      button(controls, '复制诊断信息', async () => navigator.clipboard.writeText(this.plugin.diagnosticJson(records)))
        .setAttribute('data-eg-copy-log', '');
      if (!records.length) body.createEl('p', { text: tr('暂无记录'), cls: 'eg-muted' });
      const phases = { idle: '完成', prepare: '准备', fetch: '获取更新', merge: '合并', apply: '更新本机', attachments: '附件上传', push: '上传版本' };
      const results = { running: '进行中', success: '成功', failure: '失败', interrupted: '中断' };
      for (const record of records.sort((a, b) => b.startedAt - a.startedAt)) {
        const row = body.createEl('details', { cls: 'eg-disclosure eg-log-record' });
        row.dataset.egRecord = record.id;
        const summary = row.createEl('summary').createSpan();
        summary.createEl('strong', { text: date(record.startedAt) });
        const phase = record.phase === 'idle' && record.result !== 'success' ? undefined : phases[record.phase];
        summary.createSpan({ text: ` · ${tr(results[record.result])}${phase ? ' · ' + tr(phase) : ''}` });
        const updateDetail = () => {
          const existing = row.querySelector('.eg-log-detail');
          if (!row.open) { existing?.remove(); return; }
          if (existing) return;
          const detail = row.createDiv({ cls: 'eg-log-detail' });
          showRecordDetail(detail, record);
          if (record.destinationId && (record.result === 'failure' || record.result === 'interrupted')) {
            const retry = button(detail, '重试同步', async () => {
              if (record.destinationId !== this.plugin.syncDestinationId()) throw new Error('请先切回此记录对应的连接');
              await this.plugin.synchronize(true);
            }, false, () => this.plugin.syncing || this.plugin.engine.running);
            retry.dataset.egSyncRetry = 'true';
          }
        };
        row.addEventListener('toggle', updateDetail);
        if (expanded.has(record.id)) {
          row.open = true;
          updateDetail();
        }
      }
    } catch (error) {
      if (loading.isConnected && this.visible && this.activeSection === '日志') {
        loading.before(log.createEl('p', { text: trf`同步记录读取失败 · ${message(error)}`, cls: 'eg-error', attr: { 'data-eg-log-status': '' } }));
      }
    } finally {
      if (loading.isConnected) {
        if (this.plugin.recordError) {
          body.before(log.createEl('p', { text: trf`记录保存失败 · ${this.plugin.recordError}`, cls: 'eg-error', attr: { 'data-eg-log-status': '' } }));
        }
        loading.remove();
        refresh.removeAttribute('aria-disabled');
        refresh.removeAttribute('aria-busy');
      }
    }
  }
  updateStatus() {
    if (!this.visible) return;
    const pending = this.containerEl.querySelector<HTMLElement>('[data-eg-pending-config]');
    for (const retry of this.containerEl.querySelectorAll<HTMLButtonElement>('[data-eg-sync-retry]')) {
      retry.disabled = retry.dataset.egPending === 'true' || this.plugin.syncing || this.plugin.engine.running;
    }
    if (pending) pending.hidden = !this.plugin.data.pendingPortable;
    const status = this.containerEl.querySelector<HTMLElement>('[data-eg-settings-status]');
    if (status) {
      const phase = this.plugin.prechecking ? this.plugin.precheckStatus : this.plugin.engine.running ? this.plugin.engine.status : this.plugin.syncing ? '正在准备同步' : '';
      const text = phase ? formatDiagnostic(phase) : '';
      status.hidden = !phase;
      if (status.textContent !== text) status.setText(text);
    }
    for (const control of this.containerEl.querySelectorAll<HTMLSelectElement>('[data-eg-cloud-provider], [data-eg-git-tool]')) {
      control.disabled = this.plugin.syncing || this.plugin.engine.running || control.dataset.egSaving === 'true' || control.dataset.egBound === 'true';
    }
    for (const control of this.containerEl.querySelectorAll<HTMLButtonElement>('[data-eg-operation]')) {
      control.disabled = control.dataset.egPending === 'true' || control.dataset.egBlocked === 'true' || this.plugin.syncing || this.plugin.engine.running;
    }
  }
  private operation(parent: HTMLElement, label: string, action: () => Promise<unknown>, primary = false, blocked = () => false) {
    const control = button(parent, label, action, primary, () => this.plugin.syncing || this.plugin.engine.running || blocked());
    control.setAttribute('data-eg-operation', 'true');
    control.dataset.egBlocked = String(blocked());
    return control;
  }
  private backupSettings(body: HTMLElement) {
    const personal = new SettingGroup(body).setHeading('EasyNotesSync').listEl;
    const exportRow = new Setting(personal).setName(tr('备份当前设置')).setDesc(
      trf`保存到笔记库根目录的 ${settingsFilename}。` + ' ' + tr('如需跨设备同步，请在存储规则中包含此文件。'));
    const importRow = new Setting(personal).setName(tr('从 JSON 恢复')).setDesc(tr('选择配置文件，重启 Obsidian 后生效。'));
    const pending = importRow.descEl.createEl('p', { cls: 'eg-muted', text: tr('配置已导入，请重启 Obsidian 以加载设置'), attr: { 'data-eg-pending-config': '', role: 'status' } });
    pending.hidden = !this.plugin.data.pendingPortable;
    const jsonFile = body.createEl('input', { attr: { type: 'file', accept: '.json,application/json', 'aria-label': tr('从 JSON 恢复') } });
    jsonFile.hidden = true;
    this.operation(exportRow.controlEl, '导出 JSON', async () => {
      await this.plugin.engine.exclusive(() => this.plugin.exportPortable(), { repository: false });
      new Notice(trf`配置已保存到笔记库根目录：${settingsFilename}`);
    });
    this.operation(importRow.controlEl, '导入本插件配置', async () => { jsonFile.value = ''; jsonFile.click(); });
    jsonFile.addEventListener('change', () => {
      const selected = jsonFile.files?.[0];
      if (!selected) return;
      if (this.plugin.syncing) {
        new Notice(formatDiagnostic('请先完成当前同步'));
        return;
      }
      void this.plugin.engine.exclusive(async () => {
        checkSettingsFileSize(selected.size);
        await this.plugin.stagePortable(await selected.text());
      }, { repository: false }).catch(error => new Notice(message(error)));
    });
    new Setting(personal).setName(tr('同步后读取本插件配置')).setDesc(tr('同步成功后检查该 JSON，有更新时在下次启动应用。'))
      .addToggle(toggle => toggle.setValue(Boolean(this.plugin.data.readPortableOnSync)).onChange(async enabled => {
        const previous = this.plugin.data.readPortableOnSync;
        this.plugin.data.readPortableOnSync = enabled;
        try { await this.plugin.persist(); } catch (error) {
          if (this.plugin.data.readPortableOnSync === enabled) { this.plugin.data.readPortableOnSync = previous; toggle.setValue(Boolean(previous)); }
          new Notice(message(error));
        }
      }));
    const general = new SettingGroup(body).setHeading(tr('Obsidian 与其他插件')).listEl;
    const location = new Setting(general).setName(tr('配置备份位置'));
    const target = location.controlEl.createEl('select', { cls: 'dropdown', attr: { 'aria-label': tr('配置备份位置') } });
    target.createEl('option', { attr: { value: 'local' }, text: tr('本地') });
    target.createEl('option', { attr: { value: 'git' }, text: 'GitHub' });
    for (const [value, provider] of Object.entries(cloudProviders)) {
      target.createEl('option', { attr: { value }, text: tr(provider.name) });
    }
    const controls = new Setting(general).setName(tr('配置备份包')).setDesc(tr('备份 Obsidian 配置和所选插件，跳过 EasyNotesSync。导入后请重启。')).controlEl;
    const file = body.createEl('input', { attr: { type: 'file', accept: '.ens-config,.json,application/json', 'aria-label': tr('选择本地配置包') } });
    file.hidden = true;
    const destination = () => target.value as BackupDestination;
    const connect = button(location.controlEl, '网盘连接', async () => {
      await this.plugin.openSettings(target.value === 'git' ? '连接与仓库' : '网盘连接');
    });
    const blocked = () => {
      const selected = destination();
      if (selected === 'local') return false;
      if (selected === 'git') {
        return !(this.plugin.provider.id === 'github' && this.plugin.data.settings.repository && this.plugin.token);
      }
      return !this.plugin.uploadDestination(selected);
    };
    const exportButton = this.operation(controls, '导出配置', async () => this.plugin.configBackupDialog('upload', destination()), true, blocked);
    const importButton = this.operation(controls, '导入配置', async () => {
      if (target.value === 'local') { file.value = ''; file.click(); }
      else await this.plugin.configBackupDialog('restore', destination());
    }, false, blocked);
    const update = () => {
      const unavailable = blocked();
      connect.hidden = !unavailable;
      buttonLabel(connect, target.value === 'git' ? 'Git 连接' : '网盘连接');
      exportButton.dataset.egBlocked = importButton.dataset.egBlocked = String(unavailable);
      location.setDesc(unavailable ? tr(target.value === 'git' ? '请先连接私有 GitHub 仓库。' : '请先授权并选择网盘目录。') : '');
      this.updateStatus();
    };
    target.addEventListener('change', update);
    update();
    file.addEventListener('change', () => {
      const selected = file.files?.[0];
      if (selected) void this.plugin.configBackupDialog('restore', 'local', selected).catch(error => new Notice(message(error)));
    });
  }
  quarkConnection(body: HTMLElement) {
    const plugin = this.plugin;
    if (plugin.engine.cloudOwnershipError) {
      body.createEl('p', { text: formatDiagnostic(plugin.engine.cloudOwnershipError), cls: 'eg-error' });
      this.operation(body, '重试读取', async () => { await plugin.setupCloud(); await this.render(); });
    }
    const connected = () => {
      switch (plugin.data.cloudProvider ?? 'quark') {
        case 'dropbox': return Boolean(plugin.dropboxAuth);
        case 'onedrive': return Boolean(plugin.onedriveAuth);
        case 'quark': return Boolean(plugin.quarkAuth);
        default: return false;
      }
    };
    const target = new Setting(body).setName(tr('网盘同步目标'));
    const bound = connected();
    if (bound) target.setDesc(tr('请先断开当前网盘，再连接其他网盘'));
    const select = target.controlEl.createEl('select', { cls: 'dropdown', attr: { 'aria-label': tr('网盘平台'), 'data-eg-cloud-provider': 'true' } });
    select.dataset.egBound = String(bound);
    select.disabled = bound || plugin.syncing || plugin.engine.running;
    for (const [value, provider] of Object.entries(cloudProviders)) {
      select.createEl('option', { attr: { value }, text: tr(provider.name) });
    }
    select.value = plugin.data.cloudProvider ?? 'quark';
    select.addEventListener('change', async () => {
      const value = select.value;
      const previous = plugin.data.cloudProvider ?? 'quark';
      if (value !== previous && connected()) {
        select.value = previous; new Notice(tr('请先断开当前网盘，再连接其他网盘')); return;
      }
      if (plugin.syncing || plugin.engine.running || !cloudProviders[value as CloudProviderId]?.ready) {
        select.value = previous; this.updateStatus(); return;
      }
      select.dataset.egSaving = 'true'; select.disabled = true;
      try {
        await plugin.engine.exclusive(async () => {
          if (value !== previous) plugin.cancelCloudLogin(previous);
          const quark = previous === 'quark' && value !== previous ? plugin.data.quark : undefined;
          const pendingLogin = quark?.login;
          if (quark) delete quark.login;
          plugin.data.cloudProvider = value as CloudProviderId;
          try { await plugin.persist(); }
          catch (error) {
            plugin.data.cloudProvider = previous;
            if (quark && pendingLogin) quark.login = pendingLogin;
            throw error;
          }
          await plugin.setupCloud();
        }, { repository: false });
        await this.render();
      } catch (error) { select.value = plugin.data.cloudProvider ?? previous; new Notice(message(error)); }
      finally { delete select.dataset.egSaving; this.updateStatus(); }
    });
    if (plugin.data.cloudProvider === 'dropbox') {
      this.dropboxConnection(body.createDiv({ cls: 'eg-connection-body' }));
    } else if (plugin.data.cloudProvider === 'onedrive') {
      this.onedriveConnection(body.createDiv({ cls: 'eg-connection-body' }));
    } else {
      const quark = body.createDiv({ cls: 'eg-connection-body' });
      this.quarkTransferSettings(quark);
      this.renderQuarkConnection(quark);
    }
    const upcoming = disclosure(body, 'connection/other-apps', '其他网盘应用配置', this.groupStates, false);
    const dav = disclosure(upcoming, 'connection/webdav-test', 'WebDAV（实验中）', this.groupStates, false);
    const davBody = dav.createDiv();
    const showWebDav = () => {
      if (upcoming.open && dav.open && !davBody.childElementCount) this.webdavConnection(davBody);
    };
    dav.addEventListener('toggle', showWebDav);
    const apps = upcoming.createDiv();
    const showApps = () => {
      if (!upcoming.open) return;
      showWebDav();
      if (!apps.childElementCount) this.otherCloudApplications(apps);
    };
    upcoming.addEventListener('toggle', showApps);
    showApps();
  }
  private otherCloudApplications(upcoming: HTMLElement) {
    const plugin = this.plugin;
    upcoming.createEl('p', { text: tr('Google Drive 桌面授权测试；文件同步尚未开放。'), cls: 'eg-muted' });
    if (plugin.jianguoyunAuth) {
      new Setting(upcoming).setName(tr('坚果云已连接')).setDesc(tr('文件同步尚未开放'));
      this.operation(upcoming, '断开坚果云', async () => { await plugin.app.secretStorage.setSecret(plugin.data.jianguoyunSecret!, ''); await this.render(); });
    } else this.operation(upcoming, '连接坚果云（测试）', async () => plugin.loginJianguoyun());
    this.cloudApplicationId(upcoming, 'googleDriveClientId');
    if (plugin.googleDriveAuth) {
      new Setting(upcoming).setName(tr('Google Drive 已授权')).setDesc(tr('文件同步尚未开放'));
      this.operation(upcoming, '断开 Google Drive', async () => { await plugin.app.secretStorage.setSecret(plugin.data.googleDriveSecret!, ''); await this.render(); });
    } else if (!Platform.isMobile) this.operation(upcoming, '登录 Google Drive（桌面测试）', async () => plugin.loginGoogleDesktop());
    if (plugin.data.cloudProvider !== 'dropbox') this.cloudApplicationId(upcoming, 'dropboxAppKey');
    if (plugin.data.cloudProvider !== 'dropbox' && plugin.dropboxAuth) {
      new Setting(upcoming).setName(tr('Dropbox 已授权'));
      this.operation(upcoming, '检查 Dropbox 连接', async () => {
        const api = new Dropbox(send, () => plugin.dropboxAuth, () => plugin.prepareDropbox());
        const account = await api.account(); new Notice(trf`Dropbox 连接正常 · ${account.displayName}`);
      });
      this.operation(upcoming, '断开 Dropbox', async () => { await plugin.disconnectDropbox(); await this.render(); });
    }
  }
  private cloudApplicationId(body: HTMLElement, key: 'googleDriveClientId' | 'dropboxAppKey') {
    const plugin = this.plugin;
    const google = key === 'googleDriveClientId';
    const locked = () => Boolean(google ? plugin.googleDriveAuth : plugin.dropboxAuth);
    const fallback = google ? DEFAULT_GOOGLE_CLIENT_ID : DEFAULT_DROPBOX_APP_KEY;
    new Setting(body).setName(google ? 'Google Drive Client ID' : 'Dropbox App Key').addText(text => {
      const input = text.inputEl;
      input.disabled = locked();
      text.setValue(plugin.data[key] || fallback);
      const save = async () => {
        const previous = plugin.data[key];
        const value = input.value.trim() || fallback;
        if (locked()) { text.setValue(previous || fallback); return; }
        text.setValue(value);
        if (value === (previous || fallback)) return;
        plugin.data[key] = value;
        try { await plugin.persist(); }
        catch (error) {
          if (plugin.data[key] === value) {
            plugin.data[key] = previous;
            if (input.value === value) text.setValue(previous || fallback);
          }
          new Notice(message(error));
        }
      };
      input.addEventListener('blur', () => void save());
      input.addEventListener('keydown', event => {
        if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); void save(); }
      });
    });
  }
  private webdavConnection(body: HTMLElement) {
    const plugin = this.plugin; let saved: { url?: string; account?: string; password?: string } = {};
    try {
      const stored = JSON.parse(plugin.app.secretStorage.getSecret(plugin.data.webdavSecret!) || '{}');
      for (const key of ['url', 'account', 'password'] as const) {
        if (typeof stored?.[key] === 'string') saved[key] = stored[key];
      }
    } catch { /* invalid configuration can be replaced */ }
    let url = saved.url || 'https://dav.jianguoyun.com/dav/', account = saved.account || '', password = saved.password || '';
    body.createEl('p', { text: tr('仅用于检查目录连接和测试传输。测试上传和下载会创建临时文件。'), cls: 'eg-muted' });
    new Setting(body).setName(tr('服务器地址')).setDesc(tr('默认是坚果云，也可以填写其他 HTTPS WebDAV 地址。')).addText(text => text.setValue(url).onChange(value => { url = value.trim(); }));
    new Setting(body).setName(tr('账号')).addText(text => text.setValue(account).onChange(value => { account = value.trim(); }));
    new Setting(body).setName(tr('应用密码')).addText(text => { text.inputEl.type = 'password'; text.setValue(password).onChange(value => { password = value; }); });
    this.operation(body, '保存配置', async () => {
      const address = webDavAddress(url, account, password);
      await plugin.app.secretStorage.setSecret(plugin.data.webdavSecret!, JSON.stringify({ url: address.href, account, password }));
      new Notice(tr('WebDAV 配置已保存'));
    }, true);
    this.operation(body, '检查连接', async () => {
      const candidate = { url, account, password };
      await verifyWebDavDirectory(send, candidate.url, candidate.account, candidate.password);
      if (body.isConnected) new Notice(tr(candidate.url === url && candidate.account === account && candidate.password === password
        ? 'WebDAV 目录连接成功' : '配置已变化，请重新检查连接'));
    });
    this.operation(body, '测试上传和下载', async () => {
      const candidate = { url, account, password };
      await testWebDavTransfer(send, candidate.url, candidate.account, candidate.password);
      if (body.isConnected) new Notice(tr(candidate.url === url && candidate.account === account && candidate.password === password
        ? '上传和下载校验通过，测试文件已清理' : '配置已变化，请重新检查连接'));
    });
    this.operation(body, '清除配置', async () => { await plugin.app.secretStorage.setSecret(plugin.data.webdavSecret!, ''); await this.render(); });
  }
  private dropboxConnection(body: HTMLElement) {
    const plugin = this.plugin; const auth = plugin.dropboxAuth;
    this.cloudApplicationId(body, 'dropboxAppKey');
    body.createEl('p', { text: tr('Dropbox 使用应用专用文件夹；首次同步前请先选择目录。'), cls: 'eg-muted' });
    if (!auth) { this.operation(body, '登录 Dropbox', async () => plugin.loginDropbox()); return; }
    new Setting(body).setName(tr('Dropbox 已授权'));
    this.operation(body, '检查连接', async () => {
      const result = await new Dropbox(send, () => plugin.dropboxAuth, () => plugin.prepareDropbox()).account();
      new Notice(tr('Dropbox 连接正常 · ') + result.displayName);
    });
    const selected = plugin.data.dropboxFolders?.find(item => item.accountId === auth.accountId);
    new Setting(body).setName(tr('同步目录')).setDesc(selected ? selected.path ? selected.name : tr('应用文件夹') : tr('尚未选择'));
    this.operation(body, '选择 Dropbox 目录', async () => {
      const initial = JSON.stringify(plugin.data.dropboxFolders ?? []);
      const check = (expected = initial) => {
        const live = plugin.dropboxAuth;
        if (plugin.data.cloudProvider !== 'dropbox' || !live || live.accountId !== auth.accountId || live.appKey !== auth.appKey || JSON.stringify(plugin.data.dropboxFolders ?? []) !== expected)
          throw new Error(tr('Dropbox 连接或目录已变化，请重新选择'));
      };
      const api = new Dropbox(send, () => plugin.dropboxAuth, () => plugin.prepareDropbox());
      const modal = new Modal(plugin.app); modal.titleEl.setText(tr('选择 Dropbox 目录')); modal.open();
      const read = new AbortController();
      let closed = false, generation = 0; modal.onClose = () => { closed = true; generation++; read.abort(); };
      const browse = async (path: string) => {
        const id = ++generation; modal.contentEl.setText(tr('正在读取…'));
        try {
          check(); const folders = await api.listFolders(path, read.signal); check(); if (closed || id !== generation) return;
          modal.contentEl.empty(); modal.contentEl.createEl('p', { text: path || tr('应用文件夹'), cls: 'eg-folder-path' });
          const actions = modal.contentEl.createDiv({ cls: 'eg-folder-actions' });
          this.operation(actions, '使用此目录', async () => {
            await plugin.engine.exclusive(async () => {
              check(); const previous = plugin.data.dropboxFolders;
              const selected = [...(previous ?? []).filter(item => item.accountId !== auth.accountId), { accountId: auth.accountId, path, name: path || '应用文件夹' }];
              const expected = JSON.stringify(selected);
              plugin.data.dropboxFolders = selected;
              try {
                await plugin.persist(); check(expected);
                await plugin.setupCloud(); check(expected);
                if (plugin.engine.cloudOwnershipError) throw new Error(plugin.engine.cloudOwnershipError);
              } catch (error) {
                if (plugin.data.dropboxFolders === selected && JSON.stringify(selected) === expected) {
                  plugin.data.dropboxFolders = previous; await plugin.persist(); await plugin.setupCloud();
                }
                throw error;
              }
            }, { repository: false });
            modal.close(); await this.render(); new Notice(tr('Dropbox 目录已选择'));
          }, true);
          if (path) button(actions, '上一级', async () => browse(path.slice(0, path.lastIndexOf('/'))));
          if (!folders.length) modal.contentEl.createEl('p', { text: tr('暂无子文件夹'), cls: 'eg-muted' });
          else folderList(modal.contentEl, folders.sort((a, b) => a.name.localeCompare(b.name)).map(folder => ({ name: folder.name, open: async () => browse(folder.path) })));
          let name = ''; const row = new Setting(modal.contentEl).setName(tr('新文件夹')); row.settingEl.addClass('eg-folder-create');
          row.addText(text => { text.inputEl.setAttribute('aria-label', tr('新文件夹')); text.onChange(value => { name = value.trim(); }); });
          submitFolderOnEnter(row, this.operation(row.controlEl, '创建文件夹', async () => {
            check(); if (!name || name === '.' || name === '..' || /[\/\\\x00-\x1f]/.test(name)) throw new Error(tr('文件夹名称无效'));
            await api.createFolder(`${path}/${name}`); check(); if (!closed && generation === id) await browse(path);
          }));
        } catch (error) { if (!closed && generation === id) { modal.contentEl.empty(); modal.contentEl.createEl('p', { text: message(error), cls: 'eg-error' }); button(modal.contentEl, '重试', async () => browse(path)); } }
      };
      await browse('');
    });
    this.operation(body, '断开 Dropbox', async () => { await plugin.disconnectDropbox(); await this.render(); });
  }
  private quarkTransferSettings(body: HTMLElement) {
    const settings = this.plugin.data.settings;
    body.createEl('p', { text: tr('夸克当前下载接口无法整文件下载超过 50 MiB 的文件，需要分片传输。'), cls: 'eg-muted' });
    new Setting(body).setName(tr('启用夸克分片')).setDesc(tr('关闭后无法手动上传。云端分片需要合并后才能打开。'))
      .addToggle(toggle => toggle.setValue(settings.quarkChunkEnabled !== false).onChange(async value => {
        settings.quarkChunkEnabled = value; await this.plugin.persist();
      }));
    this.chunkSizeSetting(body, '夸克分片大小（MiB）', '夸克取两处设置中的较小值，实际每片最多 50 MiB。',
      'quarkChunkThresholdMB', QUARK_THRESHOLD_MIB);
  }
  private chunkSizeSetting(body: HTMLElement, name: string, description: string, key: 'quarkChunkThresholdMB' | 'storageChunkMB', fallback: number) {
    const settings = this.plugin.data.settings;
    let draft = String(this.plugin.chunkMiB(settings[key], fallback));
    const row = new Setting(body).setName(tr(name)).setDesc(tr(description));
    row.addText(text => {
      text.inputEl.inputMode = 'numeric';
      text.inputEl.setAttribute('aria-label', tr(name));
      text.setValue(draft).onChange(value => { draft = value; });
    });
    this.operation(row.controlEl, '应用分片大小', async () => {
      const size = Number(draft);
      if (!/^\d+$/.test(draft.trim()) || size < 1 || size > 100) throw new Error('请输入 1 至 100 的整数');
      const previous = settings[key];
      if (size === this.plugin.chunkMiB(previous, fallback)) return;
      const modal = new Modal(this.app);
      modal.titleEl.setText(tr('确认修改分片大小'));
      modal.contentEl.createEl('p', { text: tr('已有云端记录继续按原清单还原。新上传使用新设置；如需把旧文件改成新分片，需另外重新上传。') });
      this.operation(modal.contentEl, '确定', async () => {
        if (settings[key] !== previous) throw new Error('分片设置已变化，请重新确认');
        settings[key] = size;
        try { await this.plugin.persist(); } catch (error) { settings[key] = previous; throw error; }
        modal.close();
        await this.render();
      }, true);
      button(modal.contentEl, '取消', async () => modal.close());
      modal.open();
    });
  }
  private renderQuarkConnection(body: HTMLElement) {
    const plugin = this.plugin;
    const connection = plugin.data.quark!;
    if (!plugin.quarkAuth) {
      this.operation(body, '连接夸克', async () => {
        const { signal } = plugin.startQuarkLogin();
        const login = await plugin.quark.beginLogin();
        if (signal.aborted) return;
        connection.login = login; await plugin.persist();
        if (signal.aborted) return;
        window.open(login.url);
        await this.render(); new Notice(tr('请在浏览器完成授权，再点击“完成授权”'));
      });
      this.operation(body, '授权码登录', async () => {
        const modal = new Modal(plugin.app); modal.titleEl.setText(tr('授权码登录'));
        const controller = plugin.startQuarkLogin();
        modal.modalEl.addClass('easy-github', 'eg-modal');
        let input!: HTMLInputElement;
        new Setting(modal.contentEl).setName(tr('授权码')).addText(text => {
          input = text.inputEl; input.type = 'password'; input.autocomplete = 'off';
          input.setAttribute('aria-label', tr('夸克授权码')); input.placeholder = 'AAC-…';
        });
        const error = modal.contentEl.createEl('p', { cls: 'eg-error', attr: { role: 'alert' } });
        const submit = button(modal.contentEl, '登录', async () => {
          error.setText(''); input.disabled = true;
          try {
            await plugin.engine.exclusive(async () => {
              const login = connection.login;
              await plugin.quark.loginWithCode(input.value, login?.clientDeviceId, login?.deviceId, controller.signal);
              delete connection.login; await plugin.persist(); await plugin.setupCloud();
            }, { repository: false });
            modal.close(); await this.render(); new Notice(connection.folder ? trf`夸克已连接 · ${connection.folder.name}` : tr('夸克已连接，请选择同步目录'));
          } catch (cause) { error.setText(message(cause)); }
          finally { input.disabled = false; }
        }, true);
        modal.onClose = () => { controller.abort(); input.value = ''; submit.disabled = true; };
        modal.open(); input.focus();
      });
      if (connection.login) {
        button(body, '打开授权页面', async () => { window.open(connection.login!.url); });
        this.operation(body, '完成授权', async () => {
          const { signal } = plugin.startQuarkLogin();
          if (!await plugin.quark.finishLogin(connection.login!, signal)) { new Notice(tr('授权尚未完成，请先在浏览器确认')); return; }
          if (signal.aborted) return;
          delete connection.login; await plugin.persist(); await plugin.setupCloud(); await this.render();
          new Notice(connection.folder ? trf`夸克已连接 · ${connection.folder.name}` : tr('夸克已连接，请选择同步目录'));
        });
      }
    } else {
      new Setting(body).setName(tr('夸克已连接')).setDesc(connection.folder ? connection.folder.fid === '0' ? tr('网盘根目录') : connection.folder.name : tr('请选择同步目录'));
      this.operation(body, '选择网盘目录', async () => {
        const account = plugin.quarkAuth;
        if (!account) throw new Error('请先连接夸克网盘');
        const initialFolder = connection.folder?.fid;
        const checkAccount = () => {
          const current = plugin.quarkAuth;
          if (plugin.data.quark !== connection || !current
            || current.userId !== account.userId || current.deviceId !== account.deviceId) throw new Error('网盘连接已变化，请重新选择目录');
        };
        const checkPicker = () => {
          checkAccount();
          if (connection.folder?.fid !== initialFolder) throw new Error('同步目录已变化，请重新选择目录');
        };
        const modal = new Modal(plugin.app); modal.titleEl.setText(tr('选择同步目录')); modal.open();
        let generation = 0;
        const read = new AbortController();
        modal.onClose = () => { generation++; read.abort(); };
        const browse = async (fid: string, name: string, parents: { fid: string; name: string }[]) => {
          const request = ++generation;
          modal.contentEl.setText(tr('正在读取…'));
          try {
            checkPicker(); const files = await plugin.quark.list(fid, read.signal);
            if (request !== generation) return;
            checkPicker(); modal.contentEl.empty();
            modal.contentEl.createEl('p', { text: [...parents.map(item => item.fid === '0' ? tr('网盘根目录') : item.name), fid === '0' ? tr('网盘根目录') : name].join(' / '), cls: 'eg-folder-path' });
            const actions = modal.contentEl.createDiv({ cls: 'eg-folder-actions' });
            this.operation(actions, '使用此目录', async () => {
              await plugin.engine.exclusive(async () => {
                checkPicker();
                const previous = connection.folder;
                connection.folder = { fid, name };
                try {
                  await plugin.persist(); checkAccount(); await plugin.setupCloud(); checkAccount();
                  if (plugin.engine.cloudOwnershipError) throw new Error(plugin.engine.cloudOwnershipError);
                } catch (error) {
                  connection.folder = previous;
                  try { await plugin.persist(); }
                  catch (rollbackError) {
                    plugin.cloud = undefined; plugin.engine.cloudEnabled = false;
                    plugin.engine.cloudOwnershipError = `未能保存原目录，请检查设置后重新选择：${rawMessage(rollbackError)}`;
                    throw new Error(plugin.engine.cloudOwnershipError);
                  }
                  await plugin.setupCloud();
                  throw error;
                }
              }, { repository: false });
              modal.close();
              checkAccount(); await plugin.importCloudSetup(true); await this.render();
            }, true);
            if (parents.length) button(actions, '上一级', async () => {
              const parent = parents.at(-1)!; await browse(parent.fid, parent.name, parents.slice(0, -1));
            });
            const folders = files.filter(file => file.dir).sort((left, right) => left.file_name.localeCompare(right.file_name));
            if (!folders.length) modal.contentEl.createEl('p', { text: tr('暂无子文件夹'), cls: 'eg-muted' });
            if (folders.length) folderList(modal.contentEl, folders.map(file => ({ name: file.file_name, open: async () => browse(file.fid, file.file_name, [...parents, { fid, name }]) })));
            let folderName = '';
            const folderSetting = new Setting(modal.contentEl).setName(tr('新文件夹'));
            folderSetting.settingEl.addClass('eg-folder-create');
            folderSetting.addText(text => text.onChange(value => { folderName = value; }));
            submitFolderOnEnter(folderSetting, button(folderSetting.controlEl, '创建文件夹', async () => {
              checkPicker(); await plugin.quark.createFolder(fid, folderName);
              if (request !== generation) return;
              checkPicker(); await browse(fid, name, parents);
            }));
          } catch (error) {
            if (request !== generation) return;
            modal.contentEl.empty(); modal.contentEl.createEl('p', { text: message(error), cls: 'eg-error' });
            button(modal.contentEl, '重试', async () => browse(fid, name, parents));
          }
        };
        await browse('0', '网盘根目录', []);
      });
      this.operation(body, '断开网盘', async () => {
        if (plugin.engine.running) throw new Error('请等待同步结束');
        await plugin.writeQuark(async () => { await plugin.app.secretStorage.setSecret(connection.secret, ''); }); await plugin.setupCloud(); await this.render();
      });
    }
  }
  onedriveConnection(body: HTMLElement) {
    const plugin = this.plugin; const connection = plugin.data.onedrive!; const auth = plugin.onedriveAuth;
    body.createEl('p', { text: tr('选择目录后，按自动同步设置同步 OneDrive。切换网盘后仅同步当前选择的网盘。'), cls: 'eg-muted' });
    if (!auth) this.operation(body, '登录 OneDrive', async () => plugin.loginOneDrive(), true);
    else {
      new Setting(body).setName(tr('已登录')).setDesc(auth.accountName);
      this.operation(body, '检查 OneDrive 连接', async () => { await plugin.onedrive.checkConnection(); new Notice(tr('OneDrive 连接正常')); });
      const selected = connection.accountFolders?.find(folder => folder.driveId === auth.driveId);
      new Setting(body).setName(tr('上传目录')).setDesc(selected ? selected.id === 'root' ? tr('网盘根目录') : selected.name : tr('尚未选择'));
      this.operation(body, '选择 OneDrive 目录', async () => {
        const initial = JSON.stringify(connection.accountFolders ?? []);
        const checkConnection = () => {
          const current = plugin.onedriveAuth;
          if (plugin.data.cloudProvider !== 'onedrive' || plugin.data.onedrive !== connection || !current
            || current.clientId !== auth.clientId || current.driveId !== auth.driveId) throw new Error('网盘连接或目录已变化，请重新选择');
        };
        const check = () => {
          checkConnection();
          if (JSON.stringify(connection.accountFolders ?? []) !== initial) throw new Error('网盘连接或目录已变化，请重新选择');
        };
        const modal = new Modal(plugin.app); modal.titleEl.setText(tr('选择 OneDrive 目录')); modal.open();
        const read = new AbortController();
        let closed = false; let generation = 0; modal.onClose = () => { closed = true; generation++; read.abort(); };
        const browse = async (id: string, name: string, parents: { id: string; name: string }[]) => {
          const currentGeneration = ++generation;
          modal.contentEl.setText(tr('正在读取…'));
          try {
            check(); const folders = await plugin.onedrive.listFolders(id, read.signal); check(); if (closed || generation !== currentGeneration) return;
            modal.contentEl.empty(); modal.contentEl.createEl('p', { text: [...parents.map(item => item.id === 'root' ? tr('网盘根目录') : item.name), id === 'root' ? tr('网盘根目录') : name].join(' / '), cls: 'eg-folder-path' });
            const actions = modal.contentEl.createDiv({ cls: 'eg-folder-actions' });
            this.operation(actions, '使用此目录', async () => {
              await plugin.engine.exclusive(async () => {
                check(); const previous = connection.accountFolders;
                const selected = [...(previous ?? []).filter(folder => folder.driveId !== auth.driveId), { driveId: auth.driveId, id, name }];
                connection.accountFolders = selected;
                const checkSelected = () => {
                  checkConnection();
                  if (connection.accountFolders !== selected) throw new Error('网盘连接或目录已变化，请重新选择');
                };
                try {
                  await plugin.persist(); checkSelected(); await plugin.setupCloud(); checkSelected();
                  if (plugin.engine.cloudOwnershipError) throw new Error(plugin.engine.cloudOwnershipError);
                } catch (error) {
                  if (plugin.data.onedrive === connection && connection.accountFolders === selected) {
                    connection.accountFolders = previous; await plugin.persist(); await plugin.setupCloud();
                  }
                  throw error;
                }
              }, { repository: false });
              modal.close(); await this.render(); new Notice(tr('OneDrive 同步目录已选择'));
            }, true);
            if (parents.length) button(actions, '上一级', async () => { const parent = parents.at(-1)!; await browse(parent.id, parent.name, parents.slice(0, -1)); });
            if (!folders.length) modal.contentEl.createEl('p', { text: tr('暂无子文件夹'), cls: 'eg-muted' });
            if (folders.length) folderList(modal.contentEl, folders.sort((a, b) => a.name.localeCompare(b.name)).map(folder => ({ name: folder.name, open: async () => browse(folder.id, folder.name, [...parents, { id, name }]) })));
            let folderName = '';
            const folderSetting = new Setting(modal.contentEl).setName(tr('新文件夹'));
            folderSetting.settingEl.addClass('eg-folder-create');
            folderSetting.addText(text => {
              text.inputEl.setAttribute('aria-label', tr('OneDrive 新文件夹名称'));
              text.onChange(value => { folderName = value; });
            });
            submitFolderOnEnter(folderSetting, this.operation(folderSetting.controlEl, '创建文件夹', async () => {
              check(); await plugin.onedrive.createFolder(id, folderName); check();
              if (!closed && generation === currentGeneration) await browse(id, name, parents);
            }));
          } catch (error) {
            if (closed || generation !== currentGeneration) return;
            modal.contentEl.empty(); modal.contentEl.createEl('p', { text: message(error), cls: 'eg-error' });
            button(modal.contentEl, '重试', async () => browse(id, name, parents));
          }
        };
        await browse('root', '网盘根目录', []);
      });
      this.operation(body, '断开 OneDrive', async () => { await plugin.disconnectOneDrive(); await this.render(); });
    }
  }
  syncSettings(body: HTMLElement) {
    const settings = this.plugin.data.settings;
    const interval = body.createDiv({ cls: 'eg-sync-settings-group' });
    interval.createEl('h3', { text: tr('定期同步') });
    new Setting(interval).setName(tr('自动同步'))
      .addToggle(toggle => toggle.setValue(settings.autoSync).onChange(async value => { settings.autoSync = value; await this.plugin.persist(); }));
    new Setting(interval).setName(tr('间隔（分钟）')).addText(text => text.setValue(String(settings.intervalMinutes)).onChange(async value => {
      const minutes = Number(value);
      if (Number.isInteger(minutes) && minutes >= 1 && minutes <= 10080) { settings.intervalMinutes = minutes; await this.plugin.persist(); }
    }));
    new Setting(body).setName(tr('同时传输的文件数')).setDesc(tr('网盘传输默认同时处理 3 个文件。')).addDropdown(dropdown => {
      for (const n of [1, 2, 3]) dropdown.addOption(String(n), String(n));
      dropdown.selectEl.setAttribute('aria-label', tr('同时传输的文件数'));
      dropdown.setValue(String(settings.transferConcurrency ?? 3)).onChange(async value => {
        const previous = settings.transferConcurrency;
        settings.transferConcurrency = Number(value);
        try { await this.plugin.persist(); }
        catch (error) { settings.transferConcurrency = previous; dropdown.setValue(String(previous ?? 3)); throw error; }
      });
    });
    this.numericSetting(new Setting(body).setName(tr('同步读取限速（MiB/s）')).setDesc(tr('仅对本设备生效。默认 16，可设为 1–256，填 0 表示不限速。')), 'syncReadMiBPerSecond', 16, 0, 256);
    const startup = body.createDiv({ cls: 'eg-sync-settings-group' });
    startup.createEl('h3', { text: tr('启动时同步') });
    new Setting(startup).setName(tr('启动同步')).addToggle(toggle => toggle.setValue(settings.syncOnOpen).onChange(async value => {
      settings.syncOnOpen = value; await this.plugin.persist();
    }));
    this.numericSetting(new Setting(startup).setName(tr('启动后延迟（秒）')).setDesc(tr('默认 30 秒，设为 0 时立即同步。')), 'startupDelaySeconds', 30, 0, 86400);
    const commit = body.createDiv({ cls: 'eg-sync-settings-group' });
    commit.createEl('h3', { text: tr('Git 自动提交') });
    new Setting(commit).setName(tr('默认提交标题')).setDesc(tr('{time} 为年月日时分秒；{rand(5)} 为 5 位随机数，数字可设为 1–12。'))
      .addText(text => {
        text.inputEl.maxLength = 200;
        text.setValue(settings.commitTemplate ?? 'easynotessync-{time}-{rand(5)}').onChange(async value => {
          if (value.length <= text.inputEl.maxLength && !/[\r\n]/.test(value)) { settings.commitTemplate = value; await this.plugin.persist(); }
        });
      });
  }
  async connection(body: HTMLElement) {
    const protection = this.plugin.pluginProtection;
    if (this.plugin.pluginProtectionError) body.createEl('p', { cls: 'eg-error', text: this.plugin.pluginProtectionError });
    if (protection?.tracked) {
      const row = new Setting(body).setName(tr('Git 正在跟踪本插件目录')).setDesc(tr('停止跟踪会暂存删除记录。推送后其他设备会收到该删除，本机文件保留。'));
      this.operation(row.controlEl, '停止跟踪，保留本机文件', async () => {
        const modal = new Modal(this.plugin.app);
        modal.titleEl.setText(tr('确认停止跟踪并保留本地文件'));
        modal.contentEl.createEl('p', { text: tr('停止跟踪会暂存删除记录。推送后其他设备会收到该删除，本机文件保留。') });
        const list = modal.contentEl.createEl('ul');
        for (const directory of protection.directories) list.createEl('li', { text: directory });
        const actions = modal.contentEl.createDiv({ cls: 'eg-actions' });
        button(actions, '取消', async () => modal.close());
        this.operation(actions, '确认停止跟踪并保留本地文件', async () => {
          await this.plugin.engine.exclusive(() => protection.untrack(), { repository: false });
          protection.tracked = false;
          modal.close();
          await this.render();
        }, true);
        modal.open();
      });
    }
    const settings = this.plugin.data.settings;
    const binding = this.plugin.historyCleanupBinding();
    if (binding) {
      const enabled = this.plugin.data.historyCleanup?.binding === binding;
      const row = new Setting(body).setName(tr('自动清理本机历史')).setDesc(tr('仅清理本机已同步的历史。首次清理从开启当天计算。'));
      const options = body.createDiv();
      options.hidden = !enabled;
      this.numericSetting(new Setting(options).setName(tr('本机历史保留条数')), 'historyCleanupKeep', 100, 1, 10000);
      this.numericSetting(new Setting(options).setName(tr('清理间隔（天）')), 'historyCleanupDays', 30, 1, 365);
      row.addToggle(toggle => toggle.setValue(enabled).onChange(async value => {
        const previous = this.plugin.data.historyCleanup;
        if (this.plugin.historyCleanupBinding() !== binding) return;
        const requested = value ? { binding, last: Date.now() } : undefined;
        this.plugin.data.historyCleanup = requested;
        options.hidden = !value;
        try { await this.plugin.persist(); }
        catch (error) {
          if (this.plugin.data.historyCleanup === requested) {
            this.plugin.data.historyCleanup = previous; options.hidden = previous?.binding !== binding; toggle.setValue(!options.hidden);
          }
          new Notice(message(error));
        }
      }));
    }
    const preview = new Setting(body);
    const follow = settings.gitPreviewFollowRules ?? (settings.gitPreviewLimitMiB === 0);
    const describePreview = (useRules: boolean) => {
      preview.setName(tr(useRules ? 'Git 差异预览' : 'Git 差异预览上限（MiB）'));
      let description = '超过输入的上限时，只显示文件大小。';
      if (useRules) description = settings.storageRules?.some(rule => rule.enabled)
        ? '仅预览分配给 Git 且不超过 100 MiB 的文件，其他文件只显示大小。'
        : '当前没有启用规则。超过 100 MiB 的文件只显示大小。';
      preview.setDesc(tr(description));
    };
    describePreview(follow);
    let limitInput: HTMLInputElement;
    preview.addDropdown(dropdown => {
      dropdown.selectEl.setAttribute('aria-label', tr('预览模式'));
      dropdown.addOption('fixed', tr('固定上限')).addOption('rules', tr('跟随 Git 规则'));
      dropdown.setValue(follow ? 'rules' : 'fixed').onChange(async mode => {
        const previous = settings.gitPreviewFollowRules;
        settings.gitPreviewFollowRules = mode === 'rules';
        limitInput.hidden = settings.gitPreviewFollowRules;
        describePreview(limitInput.hidden);
        try { await this.plugin.persist(); }
        catch (error) {
          if (dropdown.selectEl.value === mode) {
            settings.gitPreviewFollowRules = previous;
            limitInput.hidden = previous ?? (settings.gitPreviewLimitMiB === 0);
            dropdown.setValue(limitInput.hidden ? 'rules' : 'fixed');
            describePreview(limitInput.hidden);
          }
          new Notice(message(error));
        }
      });
    }).addText(text => {
      limitInput = text.inputEl; limitInput.hidden = follow;
      text.inputEl.type = 'number'; text.inputEl.min = '1'; text.inputEl.step = '1';
      text.inputEl.setAttribute('aria-label', tr('Git 差异预览上限（MiB）'));
      const displaySaved = () => text.setValue(String(settings.gitPreviewLimitMiB || REGULAR_GIT_LIMIT_MIB));
      displaySaved();
      const commit = async () => {
        const value = limitInput.value, limit = Number(value);
        if (!/^\d+$/.test(value) || !Number.isSafeInteger(limit) || limit < 1) { displaySaved(); return; }
        const previous = settings.gitPreviewLimitMiB;
        if (limit === (previous || REGULAR_GIT_LIMIT_MIB)) { displaySaved(); return; }
        settings.gitPreviewLimitMiB = limit;
        displaySaved();
        try { await this.plugin.persist(); }
        catch (error) {
          if (settings.gitPreviewLimitMiB === limit) {
            settings.gitPreviewLimitMiB = previous;
            if (limitInput.value === String(limit)) displaySaved();
          }
          new Notice(message(error));
        }
      };
      limitInput.addEventListener('blur', () => void commit());
      limitInput.addEventListener('keydown', event => {
        if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); void commit(); }
      });
    });
    new Setting(body).setName(tr('比较内容的文件类型')).setDesc(tr('输入扩展名，用逗号分隔。其他文件只显示大小，冲突时选择整份文件。')).addText(text => {
      text.setValue(settings.diffExtensions ?? DEFAULT_DIFF_EXTENSIONS);
      text.inputEl.addEventListener('change', () => {
        const previous = settings.diffExtensions;
        settings.diffExtensions = text.getValue().slice(0, 2000);
        void this.plugin.persist().catch(error => { settings.diffExtensions = previous; text.setValue(previous ?? DEFAULT_DIFF_EXTENSIONS); new Notice(message(error)); });
      });
    });
    if (!Platform.isMobile) {
      const setting = new Setting(body).setName(tr('Git 同步工具')).setDesc(tr(Platform.isWin
      ? settings.parentBinding
        ? '上级仓库使用外部 Git。自动优先使用 GitHub Desktop 自带的 Git，其次使用系统 Git。'
        : '用于拉取和推送。自动依次尝试 GitHub Desktop 自带的 Git、系统 Git、插件内置 Git。'
      : settings.parentBinding
        ? '上级仓库使用系统 Git。'
        : '用于拉取和推送。自动优先使用系统 Git，找不到时使用插件内置 Git。'));
      const status = setting.descEl.createDiv({ attr: { role: 'status' } });
      const labels = { system: '系统 Git', github: 'GitHub Desktop 自带的 Git', builtin: '插件内置 Git' };
      let generation = 0;
      const refreshTool = async () => {
        const probe = this.plugin.gitSyncTool;
        if (!probe) return;
        const current = ++generation;
        status.setText(tr('正在检查 Git 工具'));
        try {
          const tool = await probe(settings.gitBackend ?? 'auto', !!settings.parentBinding);
          if (current === generation) status.setText(trf`将使用 · ${tr(labels[tool])}`);
        } catch (error) {
          if (current === generation) status.setText(message(error));
        }
      };
      setting.addDropdown(dropdown => {
        dropdown.selectEl.setAttribute('aria-label', tr('Git 同步工具'));
        dropdown.selectEl.setAttribute('data-eg-git-tool', '');
        dropdown.addOption('auto', tr('自动')).addOption('system', tr(labels.system));
        if (Platform.isWin) dropdown.addOption('github', 'GitHub Desktop');
        if (!settings.parentBinding) dropdown.addOption('builtin', tr(labels.builtin));
        dropdown.setValue(settings.gitBackend ?? 'auto').onChange(async value => {
          const previous = settings.gitBackend;
          if (this.plugin.syncing || this.plugin.engine.running || dropdown.selectEl.dataset.egSaving === 'true') {
            dropdown.setValue(previous ?? 'auto');
            return;
          }
          dropdown.selectEl.dataset.egSaving = 'true';
          settings.gitBackend = value as GitBackend;
          this.updateStatus();
          void refreshTool();
          try { await this.plugin.persist(); }
          catch (error) {
            if (settings.gitBackend === value) {
              settings.gitBackend = previous;
              dropdown.setValue(previous ?? 'auto');
              void refreshTool();
            }
            new Notice(message(error));
          }
          finally {
            delete dropdown.selectEl.dataset.egSaving;
            this.updateStatus();
          }
        });
      });
      void refreshTool();
    }
    if (settings.parentBinding) {
      new Setting(body).setName(tr('上级 Git 仓库')).setDesc(`${settings.repository} · ${settings.branch} · ${settings.parentBinding.prefix}`);
      new Setting(body).setName(tr('Git 打包线程数')).setDesc(tr('用于原生 Git 推送。默认 4，调低可减少打包时的内存占用。')).addDropdown(dropdown => {
        for (const n of [1, 2, 3, 4]) dropdown.addOption(String(n), String(n));
        dropdown.setValue(String(nativePackThreads(settings.nativePackThreads))).onChange(async value => {
          const previous = settings.nativePackThreads;
          settings.nativePackThreads = nativePackThreads(Number(value));
          try { await this.plugin.persist(); }
          catch (error) { settings.nativePackThreads = previous; dropdown.setValue(String(nativePackThreads(previous))); throw error; }
        });
      });
      new Setting(body).setName(tr('提交整个仓库的改动')).setDesc(tr('推送会包含当前分支已有的本地提交，包括笔记库外的提交。'))
        .addToggle(toggle => toggle.setValue(settings.commitWholeRepository === true).onChange(async value => {
          const previous = settings.commitWholeRepository; settings.commitWholeRepository = value;
          try { await this.plugin.persist(); } catch (error) { settings.commitWholeRepository = previous; toggle.setValue(previous === true); throw error; }
        }));
      this.operation(body, '解绑仓库', async () => { await this.plugin.unbindRepository(); await this.render(); });
      return;
    }
    const [existing, historyExists] = await Promise.all([
      this.plugin.engine.existingRepository().catch(error => {
        body.createEl('p', { text: message(error), cls: 'eg-error' });
        return null;
      }),
      this.plugin.engine.hasHistory()
    ]);
    if (existing) {
      const local = body.createDiv({ cls: 'eg-existing-repository' });
      local.createEl('p', { text: `${existing.remote} · ${existing.branch}`, cls: 'eg-muted' });
      this.operation(local, this.plugin.data.settings.repositoryMode === 'existing' ? '重新识别' : '接入仓库', async () => {
        await this.plugin.adoptExistingRepository(); await this.render();
      });
    }
    const adapter = this.plugin.app.vault.adapter as import('obsidian').App['vault']['adapter'] & { getBasePath?: () => string };
    const desktopRequire = (window as unknown as { require?: (name: string) => unknown }).require;
    if (!Platform.isMobile && adapter.getBasePath && desktopRequire) {
      if (!existing && !this.plugin.data.settings.repository && !this.plugin.data.settings.repositoryMode) {
        try {
          const fs = desktopRequire('fs') as typeof import('node:fs');
          const path = desktopRequire('path') as typeof import('node:path');
          const parents = await parentRepositories(adapter.getBasePath(), fs, path);
          if (parents.length) {
            const detected = body.createDiv({ cls: 'eg-existing-repository' });
            detected.createEl('p', { text: tr('检测到上级 Git 仓库'), cls: 'eg-muted' });
            for (const parent of parents) {
              detected.createEl('p', { text: parent.root });
              if (parent.kind === 'directory') {
                const info = await parentConnection(parent, fs);
                const branches = info.remoteBranch && info.remoteBranch !== info.branch ? `${info.branch} → ${info.remote}/${info.remoteBranch}` : info.branch;
                detected.createEl('p', { text: [info.provider, info.repository, branches].filter(Boolean).join(' · '), cls: 'eg-muted' });
                detected.createEl('p', { text: parent.vaultPath });
                if (!info.remote) detected.createEl('p', { text: tr('请先为上级仓库配置远端') });
                const provider = Object.entries(providers).find(([, item]) => item.name === info.provider)?.[0] as ProviderId | undefined;
                if (provider && info.repository && info.branch && info.remote && info.remoteBranch && this.plugin.engine.parentSync) {
                  this.operation(detected, '接入上级仓库', async () => {
                    await this.plugin.engine.exclusive(async () => {
                      if (settings.repository || await this.plugin.engine.hasHistory() || await this.plugin.engine.transaction()) throw new Error('请先处理已有同步历史');
                      const [nearest] = await parentRepositories(adapter.getBasePath!(), fs, path);
                      if (!nearest || nearest.kind !== 'directory' || nearest.root !== parent.root || nearest.vaultPath !== parent.vaultPath
                        || await this.plugin.engine.storage.adapter.exists('.git'))
                        throw new Error('笔记库所属仓库已变化，请重新接入');
                      const current = await parentConnection(nearest, fs);
                      if (current.repository !== info.repository || current.provider !== info.provider || current.branch !== info.branch
                        || current.remote !== info.remote || current.remoteBranch !== info.remoteBranch)
                        throw new Error('笔记库所属仓库已变化，请重新接入');
                      const previous = { ...settings };
                      Object.assign(settings, { parentBinding: { root: parent.root, prefix: parent.vaultPath, remote: info.remote, remoteBranch: info.remoteBranch },
                        provider, repository: info.repository, branch: info.branch, commitWholeRepository: false,
                        ...(settings.gitBackend === 'builtin' ? { gitBackend: 'auto' } : {}) });
                      try { await this.plugin.persist(); } catch (error) { delete settings.parentBinding; Object.assign(settings, previous); throw error; }
                    }, { repository: false });
                    await this.render();
                  });
                }
                const details = disclosure(detected, 'connection/parent-details', '详情', this.groupStates, false);
                let loaded = false;
                const feedback = details.createEl('p', { cls: 'eg-muted' });
                feedback.hidden = true;
                const loadDetails = async () => {
                  if (!details.open || loaded) return;
                  loaded = true;
                  feedback.hidden = false;
                  feedback.setText(tr('正在读取…'));
                  try {
                    const snapshot = await inspectParentRepository(parent, fs, path);
                    if (snapshot.indexLocked) details.createEl('p', { text: tr('暂存区正被其他 Git 操作使用') });
                    if (snapshot.indexIssue) details.createEl('p', { text: formatDiagnostic(snapshot.indexIssue) });
                    if (snapshot.remoteUpdate) {
                      const labels = { same: '一致', ahead: '本地领先', behind: '本地落后', diverged: '已分叉', unrelated: '历史无关', ambiguous: '合并基点不唯一' };
                      details.createEl('p', { text: tr('远程缓存') + ' · ' + tr(labels[snapshot.remoteUpdate.relation]) });
                    }
                    for (const entry of snapshot.cachedSpecial ?? []) details.createEl('p', { text: tr(entry.kind === 'symlink' ? '符号链接' : '子模块') + ' · ' + entry.path });
                    feedback.hidden = true;
                  } catch (error) {
                    feedback.setText(message(error));
                    loaded = false;
                  }
                };
                details.addEventListener('toggle', () => void loadDetails());
                void loadDetails();

              }
            }

          }
        } catch (error) { body.createEl('p', { text: trf`上级仓库检查失败：${message(error)}`, cls: 'eg-error' }); }
      }

    }
    if (!settings.repositoryMode && !settings.parentBinding && (historyExists || await this.plugin.engine.storage.adapter.exists(GITDIR))) {
      const row = new Setting(body).setName(tr('插件独立仓库')).setDesc(settings.repository || GITDIR);
      this.operation(row.controlEl, '移除插件的本地仓库', async () => this.plugin.confirmArchivePrivateGit(() => this.render()));
    }
    const locked = this.plugin.engine.running || Boolean(this.plugin.data.settings.repository) || historyExists;
    new Setting(body).setName(tr('托管平台')).setDesc(this.plugin.data.settings.repository ? tr('请先解绑当前仓库。') : locked ? tr('已有同步历史，更换平台请使用新笔记库。') : '')
      .addDropdown(dropdown => {
        dropdown.selectEl.setAttribute('aria-label', tr('代码托管平台'));
        for (const id of ['github', 'codeup', 'gitee', 'gitlab', 'generic'] as const) dropdown.addOption(id, tr(providers[id].name));
        const legacyProvider = !['github', 'codeup', 'gitee', 'gitlab', 'generic'].includes(this.plugin.provider.id);
        dropdown.selectEl.disabled = locked;
        dropdown.setValue(this.plugin.provider.id).onChange(async value => {
          dropdown.selectEl.disabled = true;
          try {
            await this.plugin.selectProvider(value as ProviderId);
            await this.render();
          } catch (error) {
            new Notice(message(error)); dropdown.setValue(this.plugin.provider.id);
          } finally { dropdown.selectEl.disabled = this.plugin.engine.running || locked; }
        });
        if (legacyProvider) dropdown.selectEl.selectedIndex = -1;
      });
    if (!['github', 'codeup', 'gitee', 'gitlab', 'generic'].includes(this.plugin.provider.id)) {
      body.createEl('p', { text: tr('当前仓库使用已移除的平台，请在保留原有数据的前提下另建笔记库连接受支持的平台。'), cls: 'eg-error' });
      return;
    }
    if (this.plugin.provider.id !== 'github') { this.otherConnection(body); return; }
    body.createEl('h3', { text: this.plugin.token ? tr('GitHub 已连接') : tr('连接 GitHub') });
    if (!this.plugin.token) {
      if (this.plugin.data.settings.repository) this.repositoryBindingStatus(body);
      body.createEl('p', { text: tr('访问令牌保存在此设备。') });
      button(body, '打开 GitHub 创建访问令牌', async () => {
        window.open(`https://github.com/settings/tokens/new?description=${encodeURIComponent(PLUGIN_NAME)}&scopes=repo`);
      });
      const help = body.createEl('details', { cls: 'eg-help' });
      help.createEl('summary', { text: tr('授权说明') });
      help.createEl('p', { text: tr('选择 repo 仓库读写权限和有效期，生成后将令牌粘贴到下方。') });
      let token = '';
      new Setting(body).setName(tr('访问令牌')).setDesc(tr('在 GitHub 创建令牌后复制到这里。')).addText(text => {
        text.inputEl.type = 'password'; text.inputEl.autocomplete = 'off'; text.setPlaceholder(tr('粘贴 GitHub 访问令牌')).onChange(value => { token = value; });
      });
      button(body, '检查并连接', async () => { const login = await this.plugin.connectToken(token); token = ''; new Notice(trf`已连接 ${login}`); await this.render(); }, true);
    } else {
      this.operation(body, '断开此设备的授权', async () => {
        await this.plugin.disconnectProvider();
        await this.render();
      });
      await this.repositorySettings(body);
    }
  }
  private repositoryBindingStatus(parent: HTMLElement) {
    const settings = this.plugin.data.settings;
    const status = parent.createDiv({ cls: 'eg-existing-repository' });
    if (!settings.repository) {
      status.createEl('p', { text: tr('仓库未绑定'), cls: 'eg-muted' });
      return;
    }
    status.createEl('p', { text: tr('仓库已绑定') });
    status.createEl('p', { text: `${settings.repository} · ${settings.branch}`, cls: 'eg-muted' });
    this.operation(status, '解绑仓库', async () => { await this.plugin.unbindRepository(); await this.render(); });
    if (!this.plugin.token) { status.createEl('p', { text: tr('账号未授权，请先连接账号。'), cls: 'eg-muted' }); return; }
    button(status, '打开同步页面', async () => {
      await this.plugin.open('同步');
      (this.plugin.app as typeof this.plugin.app & { setting?: { close?: () => void } }).setting?.close?.();
    }, true);
    status.createEl('p', { text: tr('在同步页点击“同步”。'), cls: 'eg-muted' });
  }
  otherConnection(body: HTMLElement) {
    const provider = this.plugin.provider;
    const settings = this.plugin.data.settings;
    const form = body.createDiv({ cls: 'eg-connection-form' });
    form.createEl('h3', { text: this.plugin.token ? trf`${provider.name} 已连接` : trf`连接 ${provider.name}` });
    if (!this.plugin.token) form.createEl('p', { text: tr(provider.hint), cls: 'eg-muted' });
    if (!this.plugin.token) {
      if ('tokenPage' in provider) button(form, '打开令牌创建页面', async () => { window.open(provider.tokenPage); });
      else button(form, '查看平台连接说明', async () => { window.open(provider.help); });
    }
    let repository = settings.repository;
    let branch = settings.branch;
    let username = settings.gitUsername || '';
    let password = '';
    let repositoryInput!: HTMLInputElement; let branchInput!: HTMLInputElement;
    const repositorySection = document.createElement('div');
    repositorySection.classList.add('eg-repository-section');
    repositorySection.createEl('h3', { text: tr('仓库') });
    new Setting(repositorySection).setName(tr('仓库地址')).setDesc(provider.id === 'generic' ? tr('填写完整 HTTPS 仓库地址。') : trf`从仓库页面复制，例如 https://${provider.hosts[0]}/组织/仓库.git`)
      .addText(text => { repositoryInput = text.inputEl; text.setValue(repository).setPlaceholder(provider.id === 'generic' ? 'https://example.com/team/repo.git' : `https://${provider.hosts[0]}/…`).onChange(value => { repository = value; }); });
    new Setting(repositorySection).setName(tr('分支'))
      .addText(text => { branchInput = text.inputEl; text.setValue(branch).onChange(value => { branch = value; }); });
    if (!this.plugin.token && (!provider.username || provider.id === 'gitlab')) new Setting(form).setName(tr('Git 账号'))
      .setDesc(provider.id === 'codeup' ? tr('在个人设置中点击“HTTPS 密码”查看账号。') : provider.id === 'gitee' ? tr('填写你的 Gitee 用户名。') : provider.id === 'generic' ? tr('通常填写服务商账号；具体以服务商要求为准。') : provider.id === 'gitlab' ? tr('可填写 GitLab 用户名；连接使用令牌。') : '')
      .addText(text => text.setValue(username).onChange(value => { username = value; }));
    const tokenHint = provider.id === 'codeup' ? tr('在个人设置中点击“个人访问令牌”创建令牌。令牌仅保存在此设备。')
      : provider.id === 'gitlab' ? tr('创建令牌时选择 read_repository 和 write_repository 权限。')
      : provider.id === 'gitee' ? tr('在 Gitee 创建具有仓库读写权限的令牌，然后复制到这里。')
      : tr('填写访问令牌，仅保存在此设备。');
    if (!this.plugin.token) new Setting(form).setName(tr('Git 访问凭据')).setDesc(this.plugin.token ? `${tokenHint} ${tr('留空沿用现有凭据。')}` : tokenHint)
      .addText(text => {
        text.inputEl.type = 'password'; text.inputEl.autocomplete = 'off';
        text.setPlaceholder(tr('访问令牌')).onChange(value => { password = value; });
      });
    if (provider.id !== 'generic' && !this.plugin.token) {
      if (provider.id === 'gitlab') form.createEl('p', { text: tr('获取仓库列表需要令牌具有 read_api 权限。'), cls: 'eg-muted' });
      if (provider.id === 'codeup') form.createEl('p', { text: tr('中国大陆中心版；令牌需要组织及仓库读取权限。'), cls: 'eg-muted' });
      this.operation(form, '检查并连接', async () => {
        await this.plugin.connectHostedAccount(username, password); password = ''; this.autoRepoAttempt = undefined;
        new Notice(tr('令牌验证成功，请选择仓库；Git 账号将在连接仓库时验证。')); await this.render();
      }, true);
      if (!this.plugin.token) { if (settings.repository) this.repositoryBindingStatus(form); return; }
    }
    if (this.plugin.token) this.operation(form, '断开此设备的授权', async () => {
      await this.plugin.disconnectProvider(); this.autoRepoAttempt = undefined; await this.render();
    });
    form.appendChild(repositorySection);
    this.repositoryBindingStatus(repositorySection);
    if (settings.repository) {
      repositorySection.querySelectorAll<HTMLElement>('.setting-item').forEach(row => row.remove());
      return;
    }
    if (provider.id === 'gitlab') {
      const list = repositorySection.createDiv();
      const load = this.operation(repositorySection, '获取 GitLab 仓库', async () => {
        const credential = password || this.plugin.token; const originalProvider = this.plugin.provider.id;
        const found = await gitLabRepositories(send, credential);
        if (this.plugin.provider.id !== originalProvider || (password || this.plugin.token) !== credential) throw new Error('连接信息已变化，请重试');
        list.empty();
        if (!found.length) list.createEl('p', { text: tr('没有可访问的仓库'), cls: 'eg-muted' });
        for (const item of found) literalButton(list, item.path, async () => {
          repository = item.url; branch = item.branch || branch; repositoryInput.value = repository; branchInput.value = branch;
        });
      });
      form.createEl('p', { text: tr('获取仓库列表需要令牌具有 read_api 权限。'), cls: 'eg-muted' });
      setTimeout(() => {
        const token = this.plugin.token;
        if (!token || !this.containerEl.contains(load) || this.plugin.provider.id !== provider.id
          || this.autoRepoAttempt?.provider === provider.id && this.autoRepoAttempt.token === token) return;
        if (load.disabled) return;
        this.autoRepoAttempt = { provider: provider.id, token }; load.click();
      }, 0);
    }
    if (provider.id === 'gitee') {
      const list = repositorySection.createDiv();
      const load = this.operation(repositorySection, '获取 Gitee 仓库', async () => {
        const credential = password || this.plugin.token; const originalProvider = this.plugin.provider.id;
        const found = await giteeRepositories(send, credential);
        if (this.plugin.provider.id !== originalProvider || (password || this.plugin.token) !== credential) throw new Error('连接信息已变化，请重试');
        list.empty();
        if (!found.length) list.createEl('p', { text: tr('没有可访问的仓库'), cls: 'eg-muted' });
        for (const item of found) literalButton(list, item.path, async () => {
          repository = item.url; branch = item.branch || branch; repositoryInput.value = repository; branchInput.value = branch;
        });
      });
      setTimeout(() => {
        const token = this.plugin.token;
        if (!token || !this.containerEl.contains(load) || this.plugin.provider.id !== provider.id
          || this.autoRepoAttempt?.provider === provider.id && this.autoRepoAttempt.token === token) return;
        if (load.disabled) return;
        this.autoRepoAttempt = { provider: provider.id, token }; load.click();
      }, 0);
    }
    if (provider.id === 'codeup') {
      const list = repositorySection.createDiv();
      const load = this.operation(repositorySection, '获取云效仓库', async () => {
        const credential = password || this.plugin.token; const originalProvider = this.plugin.provider.id;
        const check = () => { if (this.plugin.provider.id !== originalProvider || (password || this.plugin.token) !== credential) throw new Error('连接信息已变化，请重试'); };
        const found = await codeupRepositories(send, credential); check(); list.empty();
        if (!found.length) list.createEl('p', { text: tr('没有可访问的仓库'), cls: 'eg-muted' });
        for (const item of found) literalButton(list, item.name, async () => {
          check(); const detail = await codeupRepository(send, credential, item); check();
          repository = detail.url; branch = detail.branch || branch; repositoryInput.value = repository; branchInput.value = branch;
        });
      });
      form.createEl('p', { text: tr('中国大陆中心版；令牌需要组织及仓库读取权限。'), cls: 'eg-muted' });
      setTimeout(() => {
        const token = this.plugin.token;
        if (!token || !this.containerEl.contains(load) || this.plugin.provider.id !== provider.id
          || this.autoRepoAttempt?.provider === provider.id && this.autoRepoAttempt.token === token) return;
        if (load.disabled) return;
        this.autoRepoAttempt = { provider: provider.id, token }; load.click();
      }, 0);
    }
    this.operation(repositorySection, settings.repository && this.plugin.token ? '重新验证仓库' : '检查并连接仓库', async () => {
      await this.plugin.connectRepository(repository, branch, username, password);
      password = ''; await this.render();
      new Notice(tr('仓库读取验证成功，点击“同步”开始'));
    }, true);
  }
  advancedSettings(body: HTMLElement) {
    const settings = this.plugin.data.settings;
    new Setting(body).setName(tr('作者'))
      .addText(text => text.setValue(settings.authorName).onChange(async value => { settings.authorName = value; await this.plugin.persist(); }));
    new Setting(body).setName(tr('邮箱'))
      .addText(text => text.setValue(settings.authorEmail).onChange(async value => { settings.authorEmail = value.trim(); await this.plugin.persist(); }));
  }
  async repositorySettings(body: HTMLElement) {
    const settings = this.plugin.data.settings;
    body.createEl('h3', { text: tr('仓库') });
    this.repositoryBindingStatus(body);
    if (settings.repository) return;
    let repository = settings.repository;
    let branch = settings.branch;
    new Setting(body).setName(tr('已有仓库')).setDesc('owner/repository')
      .addText(text => text.setValue(repository).setPlaceholder(tr('用户名/仓库名')).onChange(value => { repository = value; }));
    new Setting(body).setName(tr('分支')).addText(text => text.setValue(branch).onChange(value => { branch = value.trim(); }));
    const list = body.createDiv();
    button(body, '列出我的仓库', async () => {
      list.empty(); const token = this.plugin.token; const repositories = await this.plugin.github.repositories();
      if (this.plugin.token !== token) throw new Error('GitHub 连接已变化，请重试');
      for (const item of repositories.filter(item => item.permissions?.push !== false)) {
        literalButton(list, `${item.full_name} · ${tr(item.private ? '私有' : '公开')}`, async () => { await this.select(item, item.default_branch || 'main', token); });
      }
      if (!repositories.length) list.createEl('p', { text: tr('还没有仓库，可以在下面创建。') });
    });
    button(body, '连接这个仓库', async () => {
      if (!validBranch(branch)) throw new Error('分支名称格式不正确');
      const token = this.plugin.token;
      const item = await this.plugin.github.repository(repository);
      await this.select(item, branch, token);
    }, true);
    body.createEl('h3', { text: tr('新建仓库') });
    let name = this.plugin.app.vault.getName().replace(/[^a-z\d_.-]/gi, '-') || 'obsidian-notes';
    let privateRepo = true;
    new Setting(body).setName(tr('仓库名称')).addText(text => text.setValue(name).onChange(value => { name = value.trim(); }));
    new Setting(body).setName(tr('私有'))
      .addToggle(toggle => toggle.setValue(true).onChange(value => { privateRepo = value; }));
    button(body, '创建并连接', async () => {
      if (await this.plugin.engine.hasHistory()) throw new Error('此笔记库已经有同步历史，请在新笔记库中创建另一个远程仓库');
      const token = this.plugin.token; const item = await this.plugin.github.create(name, privateRepo);
      // Save the created repository before initialization, making retries use the same repository.
      try { await this.select(item, item.default_branch || 'main', token); }
      catch (error) {
        if (this.plugin.token !== token) throw new Error('GitHub 连接已变化；仓库可能已创建，请先在 GitHub 检查');
        throw error;
      }
    });
  }
  fileSettings(body: HTMLElement) {
    const settings = this.plugin.data.settings;
    if (this.plugin.data.previousRegexRules) body.createEl('p', {
      text: tr('旧正则规则已备份，新规则使用 Glob。自动同步已关闭，请检查规则后再开启。'), cls: 'eg-error',
    });
    renderRouting(body, { app: this.plugin.app, rules: settings.storageRules, threshold: settings.lfsThresholdMB, mobileNoLfs: Platform.isMobile,
      cloudReady: Boolean(this.plugin.cloud),
      transferSettings: root => {
        new Setting(root).setName(tr('网盘分片')).setDesc(tr('手机端整体传输超过 100 MiB 的文件受限，需要支持分片的渠道。'))
          .addToggle(toggle => toggle.setValue(settings.storageChunkEnabled !== false).onChange(async value => {
            settings.storageChunkEnabled = value; await this.plugin.persist();
          }));
        this.chunkSizeSetting(root, '网盘分片大小（MiB）', '可设 1–100，实际每片大小受上传渠道限制。', 'storageChunkMB', 50);
        new Setting(root).setName(tr('大文件改动比较 SHA-256'))
          .setDesc(tr('默认关闭。超过下方阈值的网盘文件只比较大小，同大小改动会被跳过。分片合并仍校验完整内容。'))
          .addToggle(toggle => toggle.setValue(settings.verifyLargeCloudChanges === true).onChange(async value => {
            settings.verifyLargeCloudChanges = value; await this.plugin.persist();
          }));
        const hashLimitLabel = '仅比较大小的阈值（MiB）';
        new Setting(root).setName(tr(hashLimitLabel)).setDesc(tr('默认 50 MiB，超过此值才跳过改动哈希。'))
          .addText(text => {
            text.inputEl.inputMode = 'numeric';
            text.inputEl.setAttribute('aria-label', tr(hashLimitLabel));
            text.setValue(String(this.plugin.cloudHashLimitMiB)).onChange(async value => {
              const size = Number(value);
              if (!/^\d+$/.test(value.trim()) || size < 1 || size > 100000) return;
              settings.cloudHashLimitMiB = size; await this.plugin.persist();
            });
          });
      },
      locked: () => this.plugin.syncing || this.plugin.engine.running,
      save: async (rules, expected) => {
        if (this.plugin.syncing || this.plugin.engine.running) throw new Error(tr('请等待当前任务结束'));
        const previous = settings.storageRules;
        if (settings !== this.plugin.data.settings || previous !== expected) throw new Error(tr('规则已经变化，请重新打开设置'));
        const oldScope = settings.routingIgnoreScope;
        const changed = gitRoutingSignature(previous ?? []) !== gitRoutingSignature(rules ?? []);
        if (changed) {
          const scope = await this.pickRoutingScope();
          if (!scope) throw new Error(tr('已取消修改'));
          if (this.plugin.syncing || this.plugin.engine.running) throw new Error(tr('请等待当前任务结束'));
          if (settings !== this.plugin.data.settings || settings.storageRules !== previous || settings.routingIgnoreScope !== oldScope)
            throw new Error(tr('规则已经变化，请重新打开设置'));
          settings.routingIgnoreScope = scope;
        }
        settings.storageRules = rules;
        try { await this.plugin.persist(); } catch (error) { settings.storageRules = previous; settings.routingIgnoreScope = oldScope; throw error; }
        this.refreshRoutingScopeLabel?.();
        try {
          const report = await this.plugin.engine.refreshRoutingIgnores();
          if (report?.overrideExample) new Notice(trf`共享 .gitignore 优先，请检查该文件的规则：${report.overrideExample}`, 8000);
        }
        catch (error) { new Notice(trf`Git 忽略规则更新失败 · ${message(error)}`, 8000); }
      }, preview: signal => this.plugin.engine.routingPreview({ signal }) });
    if (this.plugin.data.previousLocalExclusions) {
      body.createEl('p', { text: tr('旧本机忽略已停用并备份。请检查存储规则后再开启自动同步。'), cls: 'eg-error' });
      const previous = body.createEl('details', { cls: 'eg-help' });
      previous.createEl('summary', { text: tr('查看旧规则备份') });
      previous.createEl('pre', { text: [this.plugin.data.previousLocalExclusions.rules, this.plugin.data.previousLocalExclusions.regex].filter(Boolean).join('\n') });
    }
  }
  transferOptions(transferOptions: HTMLElement) {
    const settings = this.plugin.data.settings;
    if (!Platform.isMobile) new Setting(transferOptions).setName(tr('大文件 LFS')).setDesc(tr('LFS 始终校验文件 SHA-256。')).addToggle(toggle => toggle.setValue(settings.lfs).onChange(async value => {
      const previous = settings.lfs; settings.lfs = value;
      try { await this.plugin.persist(); } catch (error) { settings.lfs = previous; toggle.setValue(previous); throw error; }
    }));
    new Setting(transferOptions).setName(tr('网盘分片')).addToggle(toggle => toggle.setValue(settings.storageChunkEnabled !== false).onChange(async value => {
      const previous = settings.storageChunkEnabled; settings.storageChunkEnabled = value;
      try { await this.plugin.persist(); } catch (error) { settings.storageChunkEnabled = previous; toggle.setValue(previous !== false); throw error; }
    }));
    this.chunkSizeSetting(transferOptions, '网盘分片大小（MiB）', '可设 1–100，实际每片大小受上传渠道限制。', 'storageChunkMB', 50);
    new Setting(transferOptions).setName(tr('网盘大文件改动比较 SHA-256')).setDesc(tr('仅影响网盘改动检测，不影响 LFS 校验。')).addToggle(toggle => toggle.setValue(settings.verifyLargeCloudChanges === true).onChange(async value => {
      const previous = settings.verifyLargeCloudChanges; settings.verifyLargeCloudChanges = value;
      try { await this.plugin.persist(); } catch (error) { settings.verifyLargeCloudChanges = previous; toggle.setValue(previous === true); throw error; }
    }));
    new Setting(transferOptions).setName(tr('网盘仅比较大小的阈值（MiB）')).addText(text => {
      text.inputEl.inputMode = 'numeric'; text.setValue(String(this.plugin.cloudHashLimitMiB)).onChange(async value => {
        const size = Number(value); if (!/^\d+$/.test(value.trim()) || size < 1 || size > 100000) return;
        const previous = settings.cloudHashLimitMiB; settings.cloudHashLimitMiB = size;
        try { await this.plugin.persist(); } catch (error) { settings.cloudHashLimitMiB = previous; throw error; }
      });
    });
  }
  private routingMarginSetting(body: HTMLElement) {
    new Setting(body).setName(tr('存储切换缓冲（MiB）')).setDesc(tr('默认 10 MiB；文件大小在边界附近变化时保留原位置。设为 0 可关闭。'))
      .addText(text => {
        text.inputEl.inputMode = 'decimal';
        const current = this.plugin.data.settings.routingMarginMB;
        text.setValue(String(Number.isFinite(current) && current! >= 0 && current! <= 100 ? current : 10)).onChange(async value => {
          const amount = Number(value);
          if (!value.trim() || !Number.isFinite(amount) || amount < 0 || amount > 100) return;
          const previous = this.plugin.data.settings.routingMarginMB;
          this.plugin.data.settings.routingMarginMB = amount;
          try { await this.plugin.persist(); } catch (error) { this.plugin.data.settings.routingMarginMB = previous; throw error; }
        });
      });
  }
  private retrySettings(body: HTMLElement) {
    this.numericSetting(new Setting(body).setName(tr('失败后重试间隔（分钟）')).setDesc(tr('默认 3 分钟；适用于自动同步失败后的等待。')), 'retryDelayMinutes', 3, 1, 1440);
  }
  private refreshIntervalSetting(body: HTMLElement) {
    this.numericSetting(new Setting(body).setName(tr('页面刷新间隔（秒）')).setDesc(tr('默认 1 秒；范围 0.1–60 秒。操作按钮立即更新。')), 'refreshIntervalSeconds', 1, 0.1, 60);
  }
  private gitIgnoreSettings(body: HTMLElement) {
    body.createEl('h3', { text: tr('Git 忽略') });
    body.createEl('p', { text: tr('仓库中的 .gitignore 仍由 Git 使用。'), cls: 'eg-muted' });
    const list = body.createDiv();
    button(body, '查看共享规则', async () => {
      list.empty();
      for (const source of await this.plugin.engine.ignoreSources()) button(list, `编辑 ${source}`, async () => this.plugin.editIgnoreFile(source));
    });
  }
  private pickRoutingScope(): Promise<RoutingIgnoreScope | undefined> {
    return new Promise(resolve => {
      const modal = new Modal(this.plugin.app);
      modal.titleEl.setText(tr('是否更新 Git 忽略规则？'));
      modal.contentEl.createEl('p', { text: tr('插件按文件大小生成路径规则。在插件关闭期间修改的大文件，请先打开插件更新规则，再用 GitHub Desktop 提交。') });
      modal.contentEl.createEl('p', { text: tr('已跟踪的文件会继续被 Git 跟踪。本机规则遇到共享规则时，共享规则优先。') });
      modal.contentEl.createEl('p', { text: tr('本次选择只更新选定位置。其他位置已有的规则仍会生效。') });
      const choices = [
        ['shared', '仓库共享', '本机立即生效，其他设备拉取后生效。'],
        ['local', '仅本机', '写入当前仓库的 info/exclude。'],
        ['both', '两处都写', '同时更新共享规则和本机规则。'],
        ['none', '仅保存传输规则', '保留现有 Git 忽略文件。'],
      ] as const;
      for (const [value, title, description] of choices) {
        const row = new Setting(modal.contentEl).setName(tr(title)).setDesc(tr(description));
        button(row.controlEl, title, async () => { resolve(value); modal.close(); }, value === 'shared');
      }
      modal.onClose = () => resolve(undefined);
      modal.open();
    });
  }
  private refreshRoutingScopeLabel?: () => void;
  private syncGitIgnoreSettings(body: HTMLElement) {
    const local = new Setting(body).setName(tr('本机 Git 忽略')).setDesc(tr('保存在当前仓库的 info/exclude，仅此设备生效。与 .gitignore 冲突时，以 .gitignore 为准。'));
    const canEdit = () => this.plugin.syncing || this.plugin.engine.running;
    const chooseScope = async () => {
      const settings = this.plugin.data.settings;
      const previous = settings.routingIgnoreScope;
      const scope = await this.pickRoutingScope();
      if (!scope) return;
      if (canEdit()) throw new Error(tr('请等待当前任务结束'));
      if (settings !== this.plugin.data.settings || settings.routingIgnoreScope !== previous)
        throw new Error(tr('规则已经变化，请重新打开设置'));
      return scope;
    };
    const operation = (element: HTMLButtonElement) => { element.dataset.egOperation = 'true'; };
    operation(button(local.controlEl, '编辑本机忽略', () => this.plugin.editLocalGitIgnore(), false, canEdit));
    const shared = new Setting(body).setName(tr('仓库共享 Git 忽略')).setDesc(tr('同步规则自动写入笔记库的 .gitignore。提交并推送后，其他设备拉取即可使用。手写规则保留。'));
    operation(button(shared.controlEl, '编辑共享 .gitignore', () => this.plugin.editIgnoreFile('.gitignore'), false, canEdit));
    const scopeLabels = { shared: '仓库共享', local: '仅本机', both: '两处都写', none: '仅保存传输规则' };
    const mode = new Setting(body).setName(tr('自动更新位置')).setDesc(tr(scopeLabels[this.plugin.data.settings.routingIgnoreScope ?? 'shared']));
    this.refreshRoutingScopeLabel = () => mode.setDesc(tr(scopeLabels[this.plugin.data.settings.routingIgnoreScope ?? 'shared']));
    operation(button(mode.controlEl, '更改', async () => {
      const scope = await chooseScope();
      if (!scope) return;
      const settings = this.plugin.data.settings, previous = settings.routingIgnoreScope;
      settings.routingIgnoreScope = scope;
      try { await this.plugin.persist(); } catch (error) { settings.routingIgnoreScope = previous; throw error; }
      mode.setDesc(tr(scopeLabels[scope]));
      const result = await this.plugin.engine.rebuildRoutingIgnores();
      if (result?.overrideExample) new Notice(trf`共享 .gitignore 优先，请检查该文件的规则：${result.overrideExample}`, 8000);
    }, false, canEdit));
    const rebuild = new Setting(body).setName(tr('根据同步规则重建')).setDesc(tr('重新检查文件大小与去向，更新自动生成的区块，保留手写规则。'));
    const status = body.createEl('p', { cls: 'eg-muted', attr: { role: 'status', 'aria-live': 'polite' } });
    operation(button(rebuild.controlEl, '重建 Git 忽略规则', async () => {
      status.setText(tr('正在检查存储规则'));
      try {
        if (this.plugin.data.settings.routingIgnoreScope === 'none') {
          const scope = await chooseScope();
          if (!scope || scope === 'none') { status.empty(); return; }
          this.plugin.data.settings.routingIgnoreScope = scope;
          try { await this.plugin.persist(); } catch (error) { this.plugin.data.settings.routingIgnoreScope = 'none'; throw error; }
          this.refreshRoutingScopeLabel?.();
        }
        const result = await this.plugin.engine.rebuildRoutingIgnores();
        if (result?.overrideExample) new Notice(trf`共享 .gitignore 优先，请检查该文件的规则：${result.overrideExample}`, 8000);
        if (result) status.setText(trf`按同步规则判定 · 走 Git ${result.git} · 不走 Git ${result.excluded} · 已跟踪待处理 ${result.trackedExcluded} · 合并后缀 ${result.suffixes}`);
      } catch (error) { status.setText(message(error)); throw error; }
    }, false, canEdit));
  }
  private async exclusionSettings(body: HTMLElement) {
    body.createEl('h3', { text: tr('本机忽略') });
    let path = '';
    let folder = false;
    new Setting(body).setName(tr('路径')).addText(text => text.setPlaceholder(tr('例如：附件/临时图片.png')).onChange(value => { path = value; }));
    new Setting(body).setName(tr('类型')).addDropdown(dropdown => dropdown.addOption('file', tr('文件')).addOption('folder', tr('文件夹'))
      .onChange(value => { folder = value === 'folder'; }));
    const preview = body.createDiv();
    const showPreview = async () => {
      const entries = await this.plugin.engine.exclusionPreview(this.plugin.data.settings.exclude);
      preview.empty();
      const matched = entries.filter(entry => entry.localMatched ?? entry.matched);
      preview.createEl('p', { text: trf`已排除 ${matched.filter(entry => entry.excluded).length} · 已跟踪 ${matched.filter(entry => entry.tracked).length}` });
      for (const entry of matched) {
        const row = preview.createDiv({ cls: 'eg-history' });
        row.createEl('p', { text: `${entry.path} · ${tr(entry.tracked ? '已跟踪，继续同步' : '已排除')}` });
        row.createEl('p', { text: tr(entry.reason || '忽略规则匹配'), cls: 'eg-muted' });
        button(row, '取消本机忽略', async () => this.plugin.includeFile(entry.path));
        if (entry.tracked) button(row, '停止跟踪…', async () => this.plugin.ignoreDialog(entry.path));
      }
    };
    button(body, '添加排除规则', async () => {
      const rule = exclusionRule(path, folder);
      const settings = this.plugin.data.settings;
      if (!settings.exclude.split(/\r?\n/).includes(rule)) settings.exclude = `${settings.exclude.trimEnd()}\n${rule}\n`;
      await this.plugin.persist(); await this.render();
    });
    button(body, '预览实际匹配结果', showPreview);
    body.createEl('h3', { text: tr('规则') });
    const original = this.plugin.data.settings.exclude;
    original.split(/\r?\n/).forEach((rule, index) => {
      if (!rule || rule.startsWith('#')) return;
      const row = body.createDiv({ cls: 'eg-row' }); row.createSpan({ text: rule });
      button(row, '移除规则', async () => {
        if (this.plugin.data.settings.exclude !== original) throw new Error('规则已经变化，请重新打开设置');
        this.plugin.data.settings.exclude = original.split(/\r?\n/).filter((_, line) => line !== index).join('\n');
        await this.plugin.persist(); await this.render();
      });
    });
    const shared = body.createDiv();
    body.createEl('h3', { text: tr('Git 忽略') });
    const gitPreview = body.createDiv();
    button(body, '预览 Git 忽略', async () => {
      const entries = await this.plugin.engine.exclusionPreview(this.plugin.data.settings.exclude);
      gitPreview.empty();
      const matched = entries.filter(entry => entry.gitMatched);
      gitPreview.createEl('p', { text: trf`匹配 ${matched.length} · 已跟踪 ${matched.filter(entry => entry.tracked).length}` });
      for (const entry of matched) gitPreview.createEl('p', { text: `${entry.path} · ${tr(entry.tracked ? '已跟踪' : 'Git 忽略')}` });
    });
    button(body, '查看共享规则', async () => {
      const sources = await this.plugin.engine.ignoreSources();
      shared.empty();
      for (const source of sources) button(shared, `编辑 ${source}`, async () => this.plugin.editIgnoreFile(source));
      if (!sources.includes('.gitignore')) button(shared, '创建共享 .gitignore', async () => this.plugin.editIgnoreFile('.gitignore'));
    });
  }
  async select(item: Repository, branch = item.default_branch || 'main', token = this.plugin.token) {
    await this.plugin.engine.exclusive(async () => {
      if (this.plugin.provider.id !== 'github') throw new Error('请在 GitHub 连接页面选择 GitHub 仓库');
      if (this.plugin.token !== token) throw new Error('GitHub 连接已变化，请重试');
      if (!validBranch(branch)) throw new Error('分支名称格式不正确');
      const settings = this.plugin.data.settings;
      if (settings.repository && (settings.repository !== item.full_name || settings.branch !== branch)) throw new Error('请先解绑当前仓库');
      const existing = await this.plugin.engine.hasHistory();
      if (this.plugin.token !== token) throw new Error('GitHub 连接已变化，请重试');
      if (existing && (settings.repository !== item.full_name || settings.branch !== branch)) throw new Error('此笔记库已有同步历史，请使用新的笔记库连接其他仓库或分支');
      const previous = { ...settings };
      settings.repository = item.full_name; settings.branch = branch; settings.autoSync = true;
      try {
        await this.plugin.persist();
        if (this.plugin.token !== token) {
          Object.assign(settings, previous); await this.plugin.persist();
          throw new Error('GitHub 连接已变化，请重试');
        }
      }
      catch (error) { Object.assign(settings, previous); throw error; }
      this.plugin.engine.report('仓库已连接，可以保存并同步');
    });
    await this.render();
    new Notice(tr('仓库已连接，点击“同步”开始'));
  }

}

