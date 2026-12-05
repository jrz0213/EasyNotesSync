import type { ReadCommitResult } from 'isomorphic-git';
import { safePath } from './storage';
import { MIN_POINTER_BYTES, MAX_POINTER_BYTES, parsePointer } from './lfs';
import { nativeGitEnvironment } from './native-transfer';

type Exec = (file: string, args: string[], options: { encoding: 'utf8' | 'buffer'; maxBuffer: number; timeout: number; windowsHide: boolean; signal?: AbortSignal; env: NodeJS.ProcessEnv }, callback: (error: (Error & { code?: string | number | null }) | null, stdout: string | Uint8Array, stderr: string | Uint8Array) => void) => unknown;
export const nativeOid = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
const format = '%H%x00%T%x00%P%x00%an%x00%ae%x00%at%x00%aI%x00%cn%x00%ce%x00%ct%x00%cI%x00%B';
export interface HistoryPage {
  entries: ReadCommitResult[];
  hasMore: boolean;
  nextPage?: (count: number, signal?: AbortSignal) => Promise<HistoryPage>;
}
function offset(value: string) {
  const match = /([+-])(\d{2}):(\d{2})$/.exec(value);
  if (!match) return 0;
  return (match[1] === '+' ? -1 : 1) * (Number(match[2]) * 60 + Number(match[3]));
}
export class NativeHistory {
  private workingGit = 'git';
  readGlobalIgnore?: (configuredPath?: string) => Promise<string>;
  constructor(private exec: Exec, private base: string, private gitdir: () => string, private alternateGit?: () => string | undefined,
    private prefix = '', private verifyPrivateDirectory?: () => Promise<void>, private environment = process.env) {}
  private run(args: string[], timeout?: number, signal?: AbortSignal): Promise<string>;
  private run(args: string[], timeout: number, signal: undefined, bytes: number): Promise<Uint8Array>;
  private run(args: string[], timeout = 30000, signal?: AbortSignal, bytes?: number) {
    return new Promise<string | Uint8Array>((resolve, reject) => {
      const arguments_ = [...(this.prefix ? ['-C', this.base] : []), '--no-optional-locks', '--literal-pathspecs', `--git-dir=${this.base}/${this.gitdir()}`, `--work-tree=${this.base}`, '-c', 'core.quotepath=false', ...args];
      const options = { encoding: bytes === undefined ? 'utf8' as const : 'buffer' as const, maxBuffer: bytes === undefined ? 16 * 1048576 : Math.max(1, bytes), timeout, windowsHide: true,
        env: nativeGitEnvironment(this.environment) };
      const attempted = new Set<string>();
      const run = (file: string) => {
        if (signal?.aborted) { reject(signal.reason); return; }
        attempted.add(file);
        this.exec(file, arguments_, { ...options, signal }, (error, stdout) => {
          if (error?.code === 'ENOENT') {
            const next = attempted.has('git') ? this.alternateGit?.() : 'git';
            if (next && !attempted.has(next)) { run(next); return; }
          }
          if (error) { reject(error); return; }
          this.workingGit = file;
          resolve(stdout);
        });
      };
      run(this.workingGit);
    });
  }
  async ignoreCase(): Promise<boolean | undefined> {
    try {
      const value = (await this.run(['config', '--bool', '--get', 'core.ignorecase'])).trim();
      if (value === 'true') return true;
      if (value === 'false') return false;
      throw new Error('Git 大小写配置格式有误');
    } catch (error) {
      if ((error as { code?: string | number }).code === 1) return undefined;
      throw error;
    }
  }
  async globalIgnore(): Promise<string> {
    if (!this.readGlobalIgnore) return '';
    let configured: string | undefined;
    try { configured = (await this.run(['config', '--path', '--get', 'core.excludesfile'])).trim() || undefined; }
    catch (error) { if ((error as { code?: string | number }).code !== 1) throw error; }
    return this.readGlobalIgnore(configured);
  }
  async trimPrivateHistory(tip: string, depth: number, stillRequested = () => true) {
    if (this.prefix || this.gitdir() !== '.easy-github/repo' || !/^[a-f0-9]{40}$/.test(tip) ||
      !Number.isSafeInteger(depth) || depth < 1 || depth > 10000) throw new Error('本机历史清理参数无效');
    if (!this.verifyPrivateDirectory) throw new Error('清理需要桌面 Git 和插件管理的本地仓库');
    await this.verifyPrivateDirectory();
    if (await this.head() !== tip) throw new Error('本机历史已变化，请重新预览');
    const branch = (await this.run(['symbolic-ref', 'HEAD'])).trim();
    const refs = (await this.run(['for-each-ref', '--format=%(refname)'])).trim().split('\n').map(ref => ref.trim());
    if (refs.some(ref => ref !== branch && ref !== 'refs/remotes/origin/' + branch.slice('refs/heads/'.length)))
      throw new Error('仓库还有其他引用，请在 Git 客户端管理历史');
    const directory = this.base + '/' + this.gitdir();
    if (!stillRequested()) throw new Error('自动清理已取消');
    // Read the verified tip locally. No remote ref is updated by this operation.
    await this.run(['fetch', '--no-auto-maintenance', '--no-tags', '--no-write-fetch-head',
      '--depth=' + depth, '--', directory, tip], 300000);
    await this.run(['gc'], 300000);
    return Number((await this.run(['rev-list', '--count', tip])).trim());
  }
  private async head(signal?: AbortSignal) {
    try { return (await this.run(['rev-parse', '--verify', '--quiet', 'HEAD'], undefined, signal)).trim(); }
    catch (error) { if ((error as { code?: number }).code === 1) return null; throw error; }
  }
  async pagedSnapshot(filepath: string | undefined, limit: number, signal?: AbortSignal): Promise<HistoryPage> {
    const head = await this.head(signal);
    if (!head) return { entries: [], hasMore: false };
    const first = await this.readPage(filepath, limit, head, 0, undefined, signal);
    const byDate = (a: ReadCommitResult, b: ReadCommitResult) => b.commit.author.timestamp - a.commit.author.timestamp;
    if (!first.hasMore) { first.entries.sort(byDate); return first; }
    const scope = filepath ? [this.prefix, safePath(filepath)].filter(Boolean).join('/') : this.prefix;
    const raw = await this.run(['log', '--format=%H %at', head, '--', ...(scope ? [scope] : [])], undefined, signal);
    const ordered = raw.trimEnd().split('\n').map(line => {
      const [oid, time] = line.trimEnd().split(' ');
      if (!nativeOid.test(oid) || !/^\d+$/.test(time)) throw new Error('Git 历史数据格式有误');
      return { oid, time: Number(time) };
    }).sort((a, b) => b.time - a.time);
    const initialEntries = new Map(first.entries.map(entry => [entry.oid, entry]));
    const read = async (offset: number, count: number, signal?: AbortSignal): Promise<HistoryPage> => {
      if (!Number.isSafeInteger(count) || count < 1 || count > 10000) throw new Error('历史加载数量无效');
      signal?.throwIfAborted();
      const ids = ordered.slice(offset, offset + count).map(item => item.oid);
      const missing = ids.filter(oid => !initialEntries.has(oid));
      const fetched = new Map<string, ReadCommitResult>();
      for (let i = 0; i < missing.length; i += 100) {
        const batch = missing.slice(i, i + 100);
        const data = await this.run(['log', '--no-walk=unsorted', '-z', '--format=' + format, ...batch, '--'], undefined, signal);
        for (const entry of this.parseCommits(data)) fetched.set(entry.oid, entry);
      }
      const entries = ids.map(oid => {
        const entry = initialEntries.get(oid) ?? fetched.get(oid);
        if (!entry) throw new Error('Git 历史数据格式有误');
        return entry;
      });
      const end = offset + ids.length;
      return end < ordered.length ? { entries, hasMore: true, nextPage: (n, abort) => read(end, n, abort) } : { entries, hasMore: false };
    };
    return read(0, limit, signal);
  }
  async page(filepath: string | undefined, limit: number, signal?: AbortSignal) {
    return this.readPage(filepath, limit, 'HEAD', 0, undefined, signal);
  }
  async versionPage(tip: string, other: string | undefined, limit: number) {
    if (![tip, ...(other ? [other] : [])].every(ref => nativeOid.test(ref))) throw new Error('Git 版本编号无效');
    return this.readPage(undefined, limit, tip, 0, other);
  }
  async versionCounts(local?: string, remote?: string) {
    const refs = [local, remote].filter((ref): ref is string => ref !== undefined);
    if (refs.some(ref => !nativeOid.test(ref))) throw new Error('Git 版本编号无效');
    if (local === remote) return { outgoing: 0, incoming: 0 };
    const both = Boolean(local && remote);
    const range = both ? ['--left-right', `${local}...${remote}`] : refs;
    const raw = (await this.run(['rev-list', '--count', ...range, '--', ...(this.prefix ? [this.prefix] : [])])).trim();
    if (!(both ? /^\d+\s+\d+$/ : /^\d+$/).test(raw)) throw new Error('Git 历史数据格式有误');
    const counts = raw.split(/\s+/).map(Number);
    if (!counts.every(Number.isSafeInteger)) throw new Error('Git 历史数据格式有误');
    return { outgoing: local ? counts[0] : 0, incoming: both ? counts[1] : remote ? counts[0] : 0 };
  }
  private async readPage(filepath: string | undefined, limit: number, ref: string, offsetCount: number, excluded?: string, signal?: AbortSignal): Promise<HistoryPage> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10000) throw new Error('历史加载数量无效');
    const file = filepath ? [this.prefix, safePath(filepath)].filter(Boolean).join('/') : this.prefix || undefined;
    let raw: string;
    try {
      raw = await this.run(['log', '-z', `--max-count=${limit + 1}`, ...(offsetCount ? [`--skip=${offsetCount}`] : []), `--format=${format}`, ref, ...(excluded ? ['^' + excluded] : []), '--', ...(file ? [file] : [])], undefined, signal);
    } catch (error) {
      if (ref === 'HEAD' && (error as { code?: number }).code === 128 && !await this.head(signal)) return { entries: [], hasMore: false };
      throw error;
    }
    const entries = this.parseCommits(raw);
    const hasMore = entries.length > limit;
    const page: HistoryPage = { entries: entries.slice(0, limit), hasMore };
    if (hasMore && ref !== 'HEAD') page.nextPage = (count, signal) => this.readPage(filepath, count, ref, offsetCount + limit, excluded, signal);
    return page;
  }
  async commit(oid: string) {
    if (!nativeOid.test(oid)) throw new Error('Git 版本编号无效');
    const raw = await this.run(['log', '--no-walk', '-z', `--format=${format}`, oid, '--']);
    const entries = this.parseCommits(raw);
    if (entries.length !== 1 || entries[0].oid !== oid) throw new Error('Git 历史数据格式有误');
    return entries[0];
  }
  private parseCommits(raw: string) {
    const fields = raw.split('\0'); if (fields.at(-1) === '') fields.pop();
    if (fields.length % 12 !== 0) throw new Error('Git 历史数据格式有误');
    const entries: ReadCommitResult[] = [];
    for (let i = 0; i < fields.length; i += 12) {
      const [oid, tree, parents, an, ae, at, ai, cn, ce, ct, ci, message] = fields.slice(i, i + 12);
      if (!nativeOid.test(oid) || !nativeOid.test(tree) || !/^\d+$/.test(at) || !/^\d+$/.test(ct)) throw new Error('Git 历史数据格式有误');
      entries.push({ oid, payload: '', commit: { tree, parent: parents ? parents.split(' ') : [], message,
        author: { name: an, email: ae, timestamp: Number(at), timezoneOffset: offset(ai) },
        committer: { name: cn, email: ce, timestamp: Number(ct), timezoneOffset: offset(ci) } } });
    }
    return entries;
  }
  async trackedPaths(ref: string, signal?: AbortSignal) {
    if (ref !== 'HEAD' && !nativeOid.test(ref)) throw new Error('Git 版本编号无效');
    const scope = this.prefix ? [this.prefix] : [];
    const raw = await this.run(['ls-tree', '-r', '-z', '--name-only', '--full-tree', ref, '--', ...scope], undefined, signal);
    return this.relativePaths(raw);
  }
  private relativePaths(raw: string) {
    return raw.split('\0').filter(name => name && (!this.prefix || name.startsWith(this.prefix + '/')))
      .map(name => this.prefix ? name.slice(this.prefix.length + 1) : name);
  }
  async paths(limit: number, signal?: AbortSignal) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10000) throw new Error('历史加载数量无效');
    const scope = this.prefix ? ['--', this.prefix] : [];
    const head = await this.head(signal);
    if (!head) return [];
    const [tracked, changed] = await Promise.all([
      this.trackedPaths(head, signal),
      this.run(['log', '--no-renames', '--name-only', '--pretty=format:', '-z', `--max-count=${limit}`, head, ...scope], undefined, signal),
    ]);
    return [...new Set([...tracked, ...this.relativePaths(changed)])];
  }
  private async blobInfo(ref: string, filepath: string) {
    if (!nativeOid.test(ref) && ref !== 'HEAD') throw new Error('Git 版本编号无效');
    const file = [this.prefix, safePath(filepath)].filter(Boolean).join('/');
    const raw = await this.run(['ls-tree', '-l', '-z', '--full-tree', ref, '--', file]);
    if (!raw || /^\d+ (tree|commit) /.test(raw)) return null;
    const match = /^\d+ blob ([a-f0-9]{40}(?:[a-f0-9]{24})?) +(\d+)\t/.exec(raw);
    if (!match) return undefined;
    const size = Number(match[2]);
    if (!Number.isSafeInteger(size)) return undefined;
    return { oid: match[1], size };
  }
  async blob(ref: string, filepath: string) {
    const info = await this.blobInfo(ref, filepath);
    if (info === null) return null;
    if (!info) throw new Error('Git 文件大小未知');
    return this.run(['cat-file', 'blob', info.oid], 30000, undefined, info.size);
  }
  async blobSize(ref: string, filepath: string, resolvePointer = false) {
    const info = await this.blobInfo(ref, filepath);
    if (!info) return info;
    const { size } = info;
    if (resolvePointer && size >= MIN_POINTER_BYTES && size <= MAX_POINTER_BYTES) {
      const contents = await this.run(['cat-file', 'blob', info.oid]);
      return parsePointer(new TextEncoder().encode(contents))?.size ?? size;
    }
    return size;
  }
  async smallBlobs(ref: string, maxBytes: number, minBytes = 0) {
    if (!nativeOid.test(ref)) throw new Error('Git revision must be a commit ID');
    const raw = await this.run(['ls-tree', '-r', '-l', '-z', '--full-tree', ref]);
    const entries = new Map<string, { oid: string }>();
    for (const row of raw.split('\0')) {
      if (!row) continue;
      const match = /^(\d+) (blob|commit) ([a-f0-9]{40}(?:[a-f0-9]{24})?) +([0-9]+|-)\t([\s\S]+)$/.exec(row);
      if (!match) throw new Error('Invalid Git tree record');
      const size = Number(match[4]);
      if (match[2] === 'blob' && size >= minBytes && size <= maxBytes) entries.set(match[5], { oid: match[3] });
    }
    return entries;
  }
  async changedTrees(previous: string, current: string, signal?: AbortSignal) {
    for (const ref of [previous, current]) {
      if (!nativeOid.test(ref) && ref !== 'HEAD') throw new Error('Git 版本编号无效');
    }
    const raw = await this.run(['diff-tree', '-r', '--raw', '-z', '--no-commit-id', '--no-renames', '--no-abbrev', '--no-relative',
      '--ignore-submodules=none', previous, current, '--', ...(this.prefix ? [this.prefix] : [])], undefined, signal);
    const before = new Map<string, { oid: string; mode: number }>();
    const after = new Map<string, { oid: string; mode: number }>();
    const fields = raw.split('\0');
    for (let i = 0; i < fields.length - 1; i += 2) {
      const record = /^:(\d{6}) (\d{6}) ([a-f0-9]{40}(?:[a-f0-9]{24})?) ([a-f0-9]{40}(?:[a-f0-9]{24})?) [ADMT]$/.exec(fields[i]);
      const name = fields[i + 1];
      if (!record || !name) throw new Error('Git 文件列表格式有误');
      if (this.prefix && !name.startsWith(this.prefix + '/')) continue;
      const path = this.prefix ? name.slice(this.prefix.length + 1) : name;
      if (record[1] !== '000000') before.set(path, { oid: record[3], mode: parseInt(record[1], 8) });
      if (record[2] !== '000000') after.set(path, { oid: record[4], mode: parseInt(record[2], 8) });
    }
    return { before, after };
  }
  async tree(ref: string | null, filepath?: string, signal?: AbortSignal) {
    const entries = new Map<string, { oid: string; mode: number }>();
    if (!ref) return entries;
    // History callers pass commit IDs. Restrict revisions so they cannot be
    // interpreted as command options or revision expressions.
    if (!nativeOid.test(ref) && ref !== 'HEAD') throw new Error('Git 版本编号无效');
    const file = filepath ? [this.prefix, safePath(filepath)].filter(Boolean).join('/') : this.prefix || undefined;
    const raw = await this.run(['ls-tree', '-r', '-z', '--full-tree', ref, '--', ...(file ? [file] : [])], undefined, signal);
    for (const record of raw.split('\0')) {
      if (!record) continue;
      const match = /^(\d+) (blob|commit) ([a-f0-9]{40}(?:[a-f0-9]{24})?)\t([\s\S]+)$/.exec(record);
      if (!match) throw new Error('Git 文件列表格式有误');
      if (this.prefix && !match[4].startsWith(this.prefix + '/')) continue;
      entries.set(this.prefix ? match[4].slice(this.prefix.length + 1) : match[4], { oid: match[3], mode: parseInt(match[1], 8) });
    }
    return entries;
  }
}
