import { hash, Storage } from './storage';

/** The repository implementation must hold the shared Git lock during replacement. */
export interface SharedIndex {
  head(): Promise<string | null>;
  read(): Promise<Uint8Array | null>;
  replace(expectedHead: string, expectedHash: string | null, contents: Uint8Array): Promise<boolean>;
}
interface Publication { version: 1; head: string; before: string | null; after: string }
const JOURNAL = '.easy-github/parent-index-publication.json';
const STAGED = '.easy-github/parent-index-publication.bin';
const validOid = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const validHash = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const activePublications = new WeakSet<object>();

/** Retains a validated replacement until the repository index has been safely updated. */
export class ParentPublication {
  constructor(private storage: Storage, private shared: SharedIndex) {}
  private async exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const key = this.storage.adapter;
    if (activePublications.has(key)) throw new Error('暂存区恢复或更新正在进行，请稍后重试');
    activePublications.add(key);
    try { return await operation(); } finally { activePublications.delete(key); }
  }
  async start(head: string, before: string | null, contents: Uint8Array) {
    return this.exclusive(() => this.startExclusive(head, before, contents));
  }
  private async startExclusive(head: string, before: string | null, contents: Uint8Array) {
    if (!validOid(head) || before !== null && !validHash(before)) throw new Error('暂存区发布信息无效');
    if (await this.storage.json<Publication>(JOURNAL)) throw new Error('请先恢复之前中断的暂存区更新');
    await this.storage.write(STAGED, contents);
    await this.storage.atomicJson(JOURNAL, { version: 1, head, before, after: await hash(contents) } satisfies Publication);
    await this.recoverExclusive();
  }
  async recover() {
    return this.exclusive(() => this.recoverExclusive());
  }
  private async recoverExclusive() {
    const task = await this.storage.json<Publication>(JOURNAL);
    if (!task) return false;
    if (task.version !== 1 || !validOid(task.head) || task.before !== null && !validHash(task.before) || !validHash(task.after)) throw new Error('暂存区恢复记录格式有误');
    if (await this.shared.head() !== task.head) throw new Error('Git 历史在中断后发生变化，请先检查仓库');
    const current = await this.shared.read();
    const currentHash = current ? await hash(current) : null;
    if (currentHash !== task.after) {
      if (currentHash !== task.before) throw new Error('暂存区在中断后发生变化，请先检查仓库');
      if (!await this.storage.adapter.exists(STAGED)) throw new Error('暂存区恢复文件缺失');
      const staged = await this.storage.read(STAGED);
      if (await hash(staged) !== task.after) throw new Error('暂存区恢复文件校验失败');
      if (!await this.shared.replace(task.head, task.before, staged)) throw new Error('Git 暂存区发生变化，请重新检查仓库');
    }
    await this.storage.remove(JOURNAL); await this.storage.remove(`${JOURNAL}.tmp`); await this.storage.remove(STAGED);
    return true;
  }
}
