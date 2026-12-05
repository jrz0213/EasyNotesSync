import { Storage } from './storage';
import { redact } from './diagnostics';
import type { Request } from './network';
const transferHistory = '.easy-github/transfers.json';
export interface TransferProgress { phase?: string; loaded?: number; total?: number; totalBytes?: number; phaseOnly?: boolean }
type TransferOperation<T> = (progress: (completed: number, details?: TransferProgress) => Promise<void>,
  observeInFlight: (details: TransferProgress) => Promise<void>) => Promise<T>;
type TransferChannel = 'cloud' | 'git' | 'lfs';
interface TransferOptions { connectionId?: string; direction?: 'upload' | 'download'; kind?: 'git' | 'file'; manual?: boolean; channel?: TransferChannel; manualSourceMtime?: number }
export interface Transfer {
  id: string; connection: string; connectionId?: string; path: string; size: number; status: '上传中' | '下载中' | '完成' | '失败' | '中断';
  startedAt: number; finishedAt?: number; error?: string;
  completedBytes?: number; manual?: boolean; channel?: TransferChannel;
  manualSourceMtime?: number;
  direction?: 'upload' | 'download'; source?: string; destination?: string;
  phase?: string; loaded?: number; total?: number; phaseOnly?: boolean;
}
function inProgress(row: Transfer) { return row.status === '上传中' || row.status === '下载中'; }
type ActiveProgress = Pick<Transfer, 'size' | 'completedBytes' | 'phase' | 'loaded' | 'total' | 'phaseOnly'>;
class TransferInterrupted extends Error {
  constructor() { super('插件已卸载，传输已中断'); }
}
export class Transfers {
  private task: Promise<unknown> = Promise.resolve();
  private active = new Set<string>();
  private progress = new Map<string, ActiveProgress>();
  paused = false;
  requests = 0;
  private waiters: (() => void)[] = [];
  private stopped = false;
  private rowsTask?: Promise<Transfer[]>;
  historySavePending = false;
  constructor(private storage: Storage, private changed: () => void, private credentials: () => Iterable<string> = () => [],
    private configuredConcurrency: () => number = () => 3) {}
  private notify() {
    try { this.changed(); } catch { /* A view refresh must not interrupt a transfer. */ }
  }
  get hasActiveTransfers() { return this.active.size > 0; }
  get concurrency() {
    const n = this.configuredConcurrency();
    return Number.isInteger(n) && n >= 1 && n <= 3 ? n : 3;
  }
  *batches<T>(items: Iterable<T>, limit = this.concurrency) {
    let batch: T[] = [];
    for (const item of items) {
      batch.push(item);
      if (batch.length === limit) { yield batch; batch = []; }
    }
    if (batch.length) yield batch;
  }
  async parallel<T>(items: readonly T[], operation: (item: T) => Promise<void>, limit = this.concurrency) {
    for (const batch of this.batches(items, limit)) {
      const outcomes = await Promise.allSettled(batch.map(item => this.whenReady(() => operation(item))));
      for (const outcome of outcomes) if (outcome.status === 'rejected') throw outcome.reason;
    }
  }
  pause() { this.paused = true; this.notify(); }
  resume() { this.paused = false; for (const resolve of this.waiters.splice(0)) resolve(); this.notify(); }
  stop() { this.stopped = true; this.resume(); }
  async wait() {
    while (this.paused && !this.stopped) await new Promise<void>(resolve => this.waiters.push(resolve));
    if (this.stopped) throw new TransferInterrupted();
  }
  async request(send: Request, ...args: Parameters<Request>) {
    return this.network(() => send(...args));
  }
  private async whenReady<T>(operation: () => Promise<T>): Promise<T> {
    do { await this.wait(); } while (this.paused && !this.stopped);
    if (this.stopped) throw new TransferInterrupted();
    return operation();
  }
  network<T>(operation: () => Promise<T>): Promise<T> {
    return this.whenReady(async () => {
      this.requests++; this.notify();
      try { const result = await operation(); if (this.stopped) throw new TransferInterrupted(); return result; }
      finally { this.requests--; this.notify(); }
    });
  }
  private rows() {
    if (!this.rowsTask) this.rowsTask = this.readRows().catch(error => { this.rowsTask = undefined; throw error; });
    return this.rowsTask;
  }
  private async readRows(): Promise<Transfer[]> {
    try {
      const rows = await this.storage.json<Transfer[]>(transferHistory);
      if (rows === null || Array.isArray(rows)) return rows ?? [];
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    const damaged = transferHistory + '.damaged-' + crypto.randomUUID();
    const adapter = this.storage.adapter;
    for (const suffix of ['', '.tmp']) {
      const source = transferHistory + suffix;
      if (await adapter.exists(source)) await adapter.rename(source, damaged + suffix);
    }
    return [];
  }
  private async update(mutate: (rows: Transfer[]) => void | false, keepOnWriteFailure = false) {
    const task = this.task.then(async () => {
      const rows = (await this.rows()).map(row => ({ ...row }));
      if (mutate(rows) === false) return;
      const active = rows.filter(inProgress);
      const history = rows.filter(row => !inProgress(row)).slice(-50);
      const saved = [...history, ...active];
      try {
        await this.storage.atomicJson(transferHistory, saved);
        this.historySavePending = false;
      } catch (error) {
        if (!keepOnWriteFailure) throw error;
        this.historySavePending = true;
      }
      this.rowsTask = Promise.resolve(saved);
      this.notify();
    });
    this.task = task.catch(() => {}); await task;
  }
  async retryHistorySave() {
    if (this.historySavePending) await this.update(() => { if (!this.historySavePending) return false; }, true);
  }
  async list(snapshot: 'latest' | 'saved' = 'latest') {
    if (snapshot === 'latest') await this.task;
    const rows = await this.rows();
    const credentials = rows.some(row => row.error) ? [...this.credentials()] : [];
    return rows.map(row => ({ ...row, ...(inProgress(row) ? this.progress.get(row.id) : undefined),
      ...(row.error ? { error: redact(row.error, credentials) } : {}),
      status: inProgress(row) && !this.active.has(row.id) ? '中断' as const : row.status })).reverse();
  }
  run<T>(connection: string, path: string, size: number, operation: TransferOperation<T>, options: TransferOptions = {}): Promise<T> {
    return this.whenReady(() => this.runActive(connection, path, size, operation, options));
  }
  private async runActive<T>(connection: string, path: string, size: number, operation: TransferOperation<T>, options: TransferOptions): Promise<T> {
    const id = crypto.randomUUID(); this.active.add(id);
    const direction = options.direction ?? 'upload';
    let progress: ActiveProgress = { size };
    try {
      await this.update(rows => {
        for (const row of rows) if (inProgress(row) && !this.active.has(row.id)) row.status = '中断';
        rows.push({ id, connection, ...(options.connectionId ? { connectionId: options.connectionId } : {}), path, size, direction, status: direction === 'upload' ? '上传中' : '下载中', startedAt: Date.now(),
          source: direction === 'upload' ? '本机' : connection, destination: direction === 'upload' ? connection : '本机',
          ...(options.manual ? { manual: true, manualSourceMtime: options.manualSourceMtime } : {}), channel: options.channel ?? (options.kind === 'git' ? 'git' : 'cloud') });
      });
      await this.wait();
      let lastNotice = -Infinity;
      const report = (completed: number, details: TransferProgress = {}) => {
        if (this.stopped) throw new TransferInterrupted();
        const totalBytes = details.totalBytes ?? progress.size;
        const completedBytes = details.phaseOnly ? undefined : options.kind === 'git' ? progress.completedBytes
          : Math.min(totalBytes || completed, Math.max(0, completed));
        const phaseChanged = details.phase !== progress.phase || details.phaseOnly !== progress.phaseOnly;
        if (progress.size === totalBytes && progress.completedBytes === completedBytes && !phaseChanged &&
          progress.loaded === details.loaded && progress.total === details.total) return;
        progress = { size: totalBytes, completedBytes, phase: details.phase, loaded: details.loaded, total: details.total, phaseOnly: details.phaseOnly };
        this.progress.set(id, progress);
        const finished = totalBytes > 0 && completed >= totalBytes || details.total !== undefined && details.loaded === details.total;
        const now = Date.now();
        if (finished || phaseChanged || now - lastNotice >= 250) {
          lastNotice = now;
          this.notify();
        }
      };
      const result = await operation(async (completed, details) => {
        await this.wait();
        report(completed, details);
      }, async details => report(0, details));
      await this.update(rows => {
        if (this.stopped) throw new TransferInterrupted();
        const row = rows.find(item => item.id === id)!;
        Object.assign(row, progress);
        row.status = '完成'; row.finishedAt = Date.now(); if (row.size) row.completedBytes = row.size;
      }, true);
      return result;
    } catch (error) {
      const description = error && typeof error === 'object' && 'message' in error && typeof error.message === 'string' ? error.message : String(error);
      await this.update(rows => {
        const row = rows.find(item => item.id === id);
        if (!row) return false;
        Object.assign(row, progress);
        row.status = error instanceof TransferInterrupted ? '中断' : '失败'; row.finishedAt = Date.now(); row.error = redact(description, this.credentials());
      }, true).catch(() => {});
      throw error;
    } finally {
      this.active.delete(id);
      this.progress.delete(id);
      if (!this.hasActiveTransfers) this.notify();
    }
  }
}
