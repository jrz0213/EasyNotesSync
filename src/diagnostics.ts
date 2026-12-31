import { readHistoryRows, type Storage } from './storage';
import type { SyncPhase } from './engine';

export interface SyncRecord {
  destinationId?: string;
  operation?: string; path?: string; trigger?: 'manual' | 'automatic';
  id: string; startedAt: number; finishedAt: number;
  result: 'running' | 'success' | 'failure' | 'interrupted'; phase: SyncPhase; message: string;
}
const PATH = '.easy-github/sync-records.json';

export function normalizeGitDiagnostic(value: string): string {
  if (/^Request Failed\. (?:IOException unexpected end of stream on com\.android\.okhttp\.|ConnectException Failed to connect to )/i.test(value))
    return '网络连接失败，请检查网络后重试';
  if (/^(?:remote: |ERROR: )Repository not found\.?\s*$/im.test(value) || /^fatal: repository .+ not found\s*$/im.test(value))
    return '无法访问 Git 仓库，请检查仓库地址和当前账号或密钥的访问权限';
  if (/^[^\r\n]*:\s*Permission denied \(publickey\)\.?\s*$/im.test(value))
    return 'SSH 身份验证失败，请检查当前密钥是否已授权';
  return /^(?:fatal|error):[^\r\n]*(?:Recv failure: Connection was reset|Connection reset by peer)\b/im.test(value)
    ? 'Git 网络连接中断，请检查网络后重试' : value;
}

export function redact(value: string, credentials: Iterable<string> = []): string {
  for (const credential of credentials) if (credential) value = value.split(credential).join('[已隐藏凭据]');
  return value.replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g, '[已隐藏私钥]')
    .replace(/(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|glpat-[A-Za-z0-9_-]+)/g, '[已隐藏令牌]')
    .replace(/\b(?:Bearer|Basic)\s+[^\s,;]+/gi, '[已隐藏授权]')
    .replace(/\b(?:(?:access[_-]?|refresh[_-]?|id[_-]?)?token|password|authorization|client[_-]?secret)["']?\s*[=:]\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;]+)/gi, '[已隐藏凭据]')
    .replace(/https?:\/\/[^\s<>"']+/gi, '[连接地址]');
}

export class SyncRecords {
  constructor(private storage: Storage, private credentials: () => Iterable<string> = () => []) {}
  private pending = Promise.resolve();
  private unsaved: SyncRecord[] = [];
  private preview?: Promise<SyncRecord[]>;
  get hasPendingRecords() { return this.unsaved.length > 0; }
  private sanitized(record: SyncRecord, credentials: readonly string[]): SyncRecord {
    return { ...record, message: redact(record.message, credentials).slice(0, 500),
      ...(record.operation ? { operation: redact(record.operation, credentials).slice(0, 500) } : {}),
      ...(record.path ? { path: redact(record.path, credentials).slice(0, 500) } : {}) };
  }
  async previewRecords(refresh = false): Promise<SyncRecord[]> {
    if (refresh || !this.preview) this.preview = this.read();
    const current = this.preview;
    try {
      const records = await current;
      const credentials = records.length ? [...this.credentials()] : [];
      return records.map(record => this.sanitized(record, credentials));
    } catch (error) {
      if (this.preview === current) this.preview = undefined;
      throw error;
    }
  }
  async read(): Promise<SyncRecord[]> {
    const saved = await readHistoryRows<SyncRecord>(this.storage, PATH, row =>
      typeof row.id === 'string' && Number.isFinite(row.startedAt) && typeof row.message === 'string' &&
      ['running', 'success', 'failure', 'interrupted'].includes(row.result) &&
      ['idle', 'prepare', 'fetch', 'merge', 'apply', 'attachments', 'push'].includes(row.phase) &&
      [row.operation, row.path, row.destinationId].every(value => value === undefined || typeof value === 'string'));
    const unsavedIds = new Set(this.unsaved.map(record => record.id));
    const records = [...this.unsaved, ...saved.filter(record => !unsavedIds.has(record.id))];
    if (records.length === 0) return [];
    const credentials = [...this.credentials()];
    return records.slice(0, 20).map(record => this.sanitized(record, credentials));
  }
  async recover() {
    const records = await this.read();
    if (!records.some(record => record.result === 'running')) return;
    try {
      await this.storage.atomicJson(PATH, records.map(record => record.result === 'running'
        ? { ...record, result: 'interrupted', finishedAt: Date.now(), message: '应用退出时同步尚未完成，可以重试' } : record));
    } finally { this.preview = undefined; }
  }
  async save(record: SyncRecord) {
    const snapshot = this.sanitized(record, [...this.credentials()]);
    return this.writePending(snapshot);
  }
  async retryPending() { return this.writePending(); }
  private async writePending(snapshot?: SyncRecord) {
    const task = this.pending.then(async () => {
      if (snapshot) this.unsaved = [snapshot, ...this.unsaved.filter(item => item.id !== snapshot.id)].slice(0, 20);
      if (!this.hasPendingRecords) return;
      await this.storage.atomicJson(PATH, await this.read());
      this.unsaved = [];
    });
    this.pending = task.catch(() => {});
    try { await task; } finally { this.preview = undefined; }
  }
}
