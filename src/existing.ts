import { PackedStore } from './packed-store';
import { packedTree } from './packed-tree';
import git from 'isomorphic-git';
import { Storage, hash, arrayBuffer, safePath } from './storage';
import { providers, remoteConnection, validBranch, type ProviderId } from './providers';
import { textFile } from './merge';
import { attributeLines, pointerBytes } from './lfs';
import { FILE_CHUNK, FileStore } from './file-io';
import { assertNoUnmergedIndex } from './index-validation';

const EXPORTED_INDEX = '.git/obsidian-export-index';
const LEASE_MS = 300000;
export interface ExistingRepository {
  branch: string;
  remote: string;
  remoteBranch: string;
  repository: string;
  provider: ProviderId;
  url: string;
  authorName: string;
  authorEmail: string;
  remotes: string[];
}
interface TreeEntry { oid: string; mode: number }
export async function readFileTree(options: Pick<Parameters<typeof git.readTree>[0], 'fs' | 'dir' | 'gitdir'>, ref?: string | null, cache = {}, directory = '', filepath?: string, signal?: AbortSignal): Promise<Map<string, TreeEntry>> {
  const entries = new Map<string, TreeEntry>();
  if (!ref) return entries;
  const visit = async (oid: string, prefix = '') => {
    signal?.throwIfAborted();
    const { tree } = await git.readTree({ ...options, cache, oid });
    signal?.throwIfAborted();
    for (const entry of tree) {
      const path = prefix + entry.path;
      if (filepath && !(entry.type === 'tree' ? filepath.startsWith(path + '/') : filepath === path)) continue;
      if (entry.type === 'tree') await visit(entry.oid, path + '/');
      else entries.set(path, { oid: entry.oid, mode: parseInt(entry.mode, 8) });
    }
  };
  let root = await git.resolveRef({ ...options, ref });
  for (const name of directory.split('/').filter(Boolean)) {
    signal?.throwIfAborted();
    const { tree } = await git.readTree({ ...options, cache, oid: root });
    const child = tree.find(entry => entry.path === name && entry.type === 'tree');
    if (!child) return entries;
    root = child.oid;
  }
  await visit(root);
  return entries;
}
interface Checkpoint { before?: string; after?: string; indexHash: string | null; branch: string }
interface Lease { id: string; updatedAt: number; paths: string[] }
interface Publication { head: string; before: string | null; after: string }

function convertLineEndings(bytes: Uint8Array, crlf: boolean) {
  let changes = 0;
  for (let lf = bytes.indexOf(10); lf !== -1; lf = bytes.indexOf(10, lf + 1)) {
    if ((bytes[lf - 1] === 13) !== crlf) changes++;
  }
  if (!changes || !textFile(bytes)) return bytes;
  const converted = new Uint8Array(bytes.length + (crlf ? changes : -changes));
  let target = 0;
  for (let index = 0; index < bytes.length; index++) {
    if (crlf && bytes[index] === 10 && bytes[index - 1] !== 13) converted[target++] = 13;
    if (!crlf && bytes[index] === 13 && bytes[index + 1] === 10) continue;
    converted[target++] = bytes[index];
  }
  return converted;
}

export function hostedRemote(value: string) {
  const ssh = /^(?:git@)([^:]+):(.+)$/.exec(value);
  let url: URL;
  try { url = new URL(ssh ? `https://${ssh[1]}/${ssh[2]}` : value); }
  catch { throw new Error('请选择支持的平台仓库地址'); }
  if (!['https:', 'ssh:'].includes(url.protocol) || url.port) throw new Error('仓库需要使用平台默认的 HTTPS 或 SSH 地址');
  const provider = (Object.keys(providers) as ProviderId[]).find(id => providers[id].hosts.includes(url.hostname.toLowerCase()));
  if (!provider) throw new Error('此仓库的托管平台暂未支持');
  return remoteConnection({ provider, repository: `https://${url.hostname}${url.pathname}` });
}
export class ExistingGit {
  private modes = new Map<string, number>();
  private attributeCache = new Map<string, string>();
  private statusTree?: { head: string; entries: Map<string, TreeEntry> };
  private statusCache = new Map<string, { oid: string; size: number; mtime: number; ctime: number; normalize: boolean;
    modified: boolean; ignoreIdentity?: string }>();
  private statusConfig = '';
  private statusRevision = 0;
  invalidateStatus(path?: string, folder = false) {
    this.statusRevision++;
    if (!path || path.split('/').pop() === '.gitattributes' || path === '.git/config') { this.statusCache.clear(); return; }
    this.statusCache.delete(path);
    if (folder) for (const key of this.statusCache.keys()) if (key.startsWith(path + '/')) this.statusCache.delete(key);
  }
  private eol: string | undefined;
  private autocrlf: string | undefined;
  readonly fs;
  constructor(private storage: Storage, private mirror: string, private stateDirectory = '.easy-github', private scope = '') {
    if (safePath(stateDirectory) !== stateDirectory || !stateDirectory || safePath(scope) !== scope) throw new Error('仓库工作目录无效');
    this.fs = this.indexFilesystem(this.privateIndex, true);
  }
  private get privateIndex() { return `${this.stateDirectory}/existing-index`; }
  private get checkpoint() { return `${this.stateDirectory}/existing-operation.json`; }
  private get publication() { return `${this.stateDirectory}/index-publication.json`; }
  private get lockOwner() { return `${this.stateDirectory}/git-lock-owner.json`; }
  private indexFilesystem(index: string, preserveModes = false) {
    const base = this.storage.fs().promises;
    const mapped = (path: string) => safePath(path) === '.git/index' ? '/' + index : path;
    const stat = async (path: string) => {
      const result = await base.stat(mapped(path));
      if (preserveModes) {
        const relative = safePath(path).slice(this.mirror.length + 1);
        const mode = safePath(path).startsWith(this.mirror + '/') && this.modes.get(relative);
        if (mode) result.mode = mode;
      }
      return result;
    };
    return { promises: { ...base,
      readFile: async (path: string, options?: string | { encoding?: string }) => base.readFile(mapped(path), options),
      writeFile: async (path: string, bytes: Uint8Array | string) => base.writeFile(mapped(path), bytes),
      unlink: async (path: string) => base.unlink(mapped(path)), stat, lstat: stat,
    } };
  }
  get options() { return { fs: this.storage.fs(), dir: '/', gitdir: '/.git' }; }
  async detect(remoteName?: string): Promise<ExistingRepository | null> {
    const stat = await this.storage.adapter.stat('.git');
    if (!stat) return null;
    if (stat.type !== 'folder') throw new Error('此目录使用 Git worktree 或子模块，请打开包含完整 .git 文件夹的仓库');
    if (!await this.storage.adapter.exists('.git/HEAD')) throw new Error('本地 Git 仓库缺少 HEAD');
    const options = this.options;
    const readFile = options.fs.promises.readFile;
    let config: ReturnType<typeof readFile> | undefined;
    options.fs.promises.readFile = (path, encoding) => {
      const format = typeof encoding === 'string' ? encoding : encoding?.encoding;
      if (path === '/.git/config' && format === 'utf8') return config ??= readFile(path, encoding);
      return readFile(path, encoding);
    };
    const branch = await git.currentBranch(options);
    if (!branch || !validBranch(branch)) throw new Error('请先在 GitHub Desktop 中切换到一个分支');
    const remotes = await git.listRemotes(options);
    const tracking = await git.getConfig({ ...options, path: `branch.${branch}.remote` });
    const selected = remoteName || (tracking && tracking !== '.' ? tracking : undefined)
      || (remotes.some(remote => remote.remote === 'origin') ? 'origin' : remotes.length === 1 ? remotes[0].remote : undefined);
    if (selected && !validBranch(selected)) throw new Error('远程仓库名称格式不正确');
    const remote = remotes.find(item => item.remote === selected);
    if (!remote) throw new Error('请先为当前分支设置远程仓库');
    const connection = hostedRemote(remote.url);
    const merge = await git.getConfig({ ...options, path: `branch.${branch}.merge` });
    const remoteBranch = merge?.startsWith('refs/heads/') ? merge.slice('refs/heads/'.length) : branch;
    if (!validBranch(remoteBranch)) throw new Error('远程分支配置不正确');
    return { branch, remoteBranch, remote: remote.remote, repository: connection.provider.id === 'github' ? connection.repository : connection.url,
      provider: connection.provider.id, url: connection.url, remotes: remotes.map(item => item.remote),
      authorName: await git.getConfig({ ...options, path: 'user.name' }) || '',
      authorEmail: await git.getConfig({ ...options, path: 'user.email' }) || '' };
  }
  async validate(branch: string) {
    const current = await git.currentBranch(this.options);
    if (current !== branch) throw new Error('本地分支已切换，请在设置中重新识别仓库');
    for (const path of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'BISECT_LOG']) {
      if (await this.storage.adapter.exists('.git/' + path)) throw new Error('请先在 GitHub Desktop 或 Git 中完成当前操作');
    }
  }
  async head() {
    try { return await git.resolveRef({ ...this.options, ref: 'HEAD' }); }
    catch (error) { if ((error as { code?: string }).code === 'NotFoundError') return undefined; throw error; }
  }
  async tree(ref?: string, cache = {}): Promise<Map<string, TreeEntry>> {
    const store = new PackedStore(this.storage, '.git');
    const packed = ref && /^[a-f0-9]{40}$/.test(ref)
      ? await packedTree(ref, oid => store.object(oid))
      : undefined;
    const entries = packed ?? await readFileTree(this.options, ref, cache);
    for (const [path, entry] of entries) if (![0o100644, 0o100755].includes(entry.mode)) throw new Error(`“${path}”包含符号链接或子模块，当前版本暂不支持接入`);
    return entries;
  }
  private async textAttributes(path: string, mirror = false) {
    let text: string | boolean | undefined;
    let eol: string | undefined;
    const parts = path.split('/');
    const sources = parts.map((_, index) => ({ prefix: parts.slice(0, index).join('/'), internal: false }));
    sources.push({ prefix: '.git/info', internal: true });
    for (const source of sources) {
      const file = source.internal ? '.git/info/attributes' : `${mirror ? this.mirror + '/' : ''}${source.prefix ? source.prefix + '/' : ''}.gitattributes`;
      if (!this.attributeCache.has(file)) this.attributeCache.set(file, await this.storage.adapter.exists(file) ? await this.storage.text(file) : '');
      const relative = source.internal || !source.prefix ? path : path.slice(source.prefix.length + 1);
      for (const line of attributeLines(relative, this.attributeCache.get(file)!)) {
        for (const attribute of line.split(/\s+/)) {
          if (attribute === 'text') text = true;
          else if (attribute === '-text' || attribute === 'binary') text = false;
          else if (attribute === '!text') text = undefined;
          else if (attribute.startsWith('text=')) text = attribute.slice(5);
          else if (attribute.startsWith('eol=')) eol = attribute.slice(4);
          else if (attribute === '!eol' || attribute === '-eol') eol = undefined;
        }
      }
    }
    const platformCrlf = typeof navigator !== 'undefined' && /Windows/.test(navigator.userAgent);
    const defaultCrlf = this.autocrlf === 'true' || this.autocrlf !== 'input' &&
      (this.eol === 'crlf' || (!this.eol || this.eol === 'native') && platformCrlf);
    return { normalize: text !== false && (text !== undefined || eol !== undefined || ['true', 'input'].includes(this.autocrlf || '')),
      crlf: eol === 'crlf' || eol !== 'lf' && defaultCrlf };
  }
  async canonical(bytes: Uint8Array, path: string, mirror = false) {
    if (!bytes.includes(10) || !(await this.textAttributes(path, mirror)).normalize) return bytes;
    return convertLineEndings(bytes, false);
  }
  async working(bytes: Uint8Array, path: string) {
    if (!bytes.includes(10)) return bytes;
    const attributes = await this.textAttributes(path, true);
    return attributes.normalize ? convertLineEndings(bytes, attributes.crlf) : bytes;
  }
  async changes(paths: string[], allowed: (path: string, stat: () => ReturnType<Storage['adapter']['stat']>) => boolean | Promise<boolean>,
    limit = Infinity, reuse = false) {
    await this.loadConfig();
    const config = JSON.stringify([this.eol, this.autocrlf]);
    if (!reuse || config !== this.statusConfig) this.statusCache.clear();
    this.statusConfig = config;
    const head = await this.head();
    const cached = this.statusTree;
    const tracked = cached && cached.head === head ? cached.entries : await this.tree(head);
    if (head && tracked.size <= 100000) this.statusTree = { head, entries: tracked };
    else this.statusTree = undefined;
    const selected = new Set(paths);
    const changes: Array<{ path: string; kind: '新增' | '修改' | '删除' }> = [];
    let processed = 0;
    for (const path of new Set([...selected, ...tracked.keys()])) {
      if (changes.length >= limit) break;
      if (++processed % 64 === 0) await new Promise(resolve => setTimeout(resolve, 8));
      let statTask: ReturnType<Storage['adapter']['stat']> | undefined;
      const metadata = () => statTask ??= this.storage.adapter.stat(path);
      if (!await allowed(path, metadata)) continue;
      if (!selected.has(path)) { changes.push({ path, kind: '删除' }); continue; }
      const previous = tracked.get(path);
      if (!previous) { changes.push({ path, kind: '新增' }); continue; }
      const stat = await metadata();
      const ignoreIdentity = reuse && path === '.gitignore' && stat?.type === 'file'
        ? await this.storage.rootIgnoreIdentity?.() : undefined;
      const canCache = reuse && stat?.type === 'file' && (ignoreIdentity !== undefined || !path.split('/').some(part => part.startsWith('.')));
      const normalize = canCache && (await this.textAttributes(path)).normalize;
      const cached = this.statusCache.get(path);
      if (canCache && cached && cached.ignoreIdentity === ignoreIdentity && cached.normalize === normalize && cached.oid === previous.oid && cached.size === stat.size
          && cached.mtime === stat.mtime && cached.ctime === stat.ctime) {
        if (cached.modified) changes.push({ path, kind: '修改' });
        continue;
      }
      const revision = this.statusRevision;
      const remember = async (modified: boolean) => {
        if (canCache && (!ignoreIdentity || await this.storage.rootIgnoreIdentity?.() === ignoreIdentity)
          && revision === this.statusRevision) this.statusCache.set(path, {
          oid: previous.oid, size: stat.size, mtime: stat.mtime, ctime: stat.ctime, normalize, modified, ignoreIdentity,
        });
        if (modified) changes.push({ path, kind: '修改' });
      };
      if (stat?.type === 'file' && stat.size > FILE_CHUNK && (this.storage.adapter.openRead || this.storage.adapter.getResourcePath)) {
        const files = new FileStore(this.storage); const current = await files.snapshot(path, true);
        if (!current) { changes.push({ path, kind: '删除' }); continue; }
        const pointer = pointerBytes({ oid: current.oid, size: current.size });
        if ((await git.hashBlob({ object: pointer })).oid === previous.oid) { await remember(false); continue; }
        const oid = (await this.textAttributes(path)).normalize ? await files.normalizedGitOid(current) ?? current.gitOid : current.gitOid;
        await remember(oid !== previous.oid);
        continue;
      }
      const bytes = await this.storage.read(path);
      const canonical = await this.canonical(bytes, path);
      if ((await git.hashBlob({ object: canonical })).oid === previous.oid) { await remember(false); continue; }
      const pointer = pointerBytes({ oid: await hash(bytes), size: bytes.length });
      await remember((await git.hashBlob({ object: pointer })).oid !== previous.oid);
    }
    return changes;
  }
  async stage(path: string) {
    const blob = await this.canonical(await this.storage.read(`${this.mirror}/${path}`), path, true);
    const oid = await git.writeBlob({ ...this.options, blob });
    await git.updateIndex({ ...this.options, fs: this.fs, dir: '/' + this.mirror, filepath: path, oid,
      mode: this.modes.get(path) || 0o100644, add: true });
  }
  async hasStagedContentChanges() {
    // Compare the plugin's private index with HEAD without reading the mirror again.
    // The snapshot commits content and preserves the user's independently staged modes.
    return git.walk({
      ...this.options, fs: this.fs, dir: '/' + this.mirror, trees: [git.TREE({ ref: 'HEAD' }), git.STAGE()],
      map: async (_path, [head, staged]) => {
        const [headType, stageType] = await Promise.all([head?.type(), staged?.type()]);
        if (headType === 'commit' || stageType === 'commit') return null;
        const before = headType === 'blob' ? await head!.oid() : undefined;
        const after = stageType === 'blob' ? await staged!.oid() : undefined;
        return before !== after;
      },
      reduce: async (changed, children) => (changed === true || children.some(Boolean)) || undefined,
    });
  }
  async loadConfig() {
    this.attributeCache.clear();
    this.eol = await git.getConfig({ ...this.options, path: 'core.eol' });
    this.autocrlf = await git.getConfig({ ...this.options, path: 'core.autocrlf' });
  }
  async configure(cache = {}) {
    await this.loadConfig();
    this.modes = new Map([...await this.tree(await this.head(), cache)].map(([path, entry]) => [path, entry.mode]));
  }
  async excludeInternal() {
    const path = '.git/info/exclude';
    const before = await this.storage.adapter.exists(path) ? await this.storage.read(path) : null;
    const original = before ? new TextDecoder().decode(before) : '';
    const rule = `/${this.stateDirectory}/`;
    if (original.split(/\r?\n/).includes(rule)) return;
    await this.storage.mkdir('.git/info');
    const desired = new TextEncoder().encode(original + (original.endsWith('\n') || !original ? '' : '\n') + rule + '\n');
    const current = await this.storage.adapter.exists(path) ? await this.storage.read(path) : null;
    if (current === null ? before !== null : before === null || await hash(current) !== await hash(before)) throw new Error('Git 忽略配置发生变化，请重试');
    await this.storage.write(path, desired);
  }
  private async fileHash(path: string) {
    return await this.storage.adapter.exists(path) ? hash(await this.storage.read(path)) : null;
  }
  private async replaceIndex() {
    try { await this.storage.adapter.rename(EXPORTED_INDEX, '.git/index'); }
    catch (error) {
      if (!await this.storage.adapter.exists('.git/index')) throw error;
      await this.storage.remove('.git/index');
      await this.storage.adapter.rename(EXPORTED_INDEX, '.git/index');
    }
  }
  private async recoverPublication() {
    const pending = await this.storage.json<Publication>(this.publication);
    if (!pending) return false;
    if (await this.head() !== pending.head) throw new Error('Git 历史在中断后发生变化，请先检查本地仓库');
    const current = await this.fileHash('.git/index');
    if (current !== pending.after) {
      if (current !== null && current !== pending.before) throw new Error('暂存内容在中断后发生变化，请先检查本地仓库');
      if (await this.fileHash(EXPORTED_INDEX) !== pending.after) throw new Error('暂存恢复文件校验失败');
      await this.replaceIndex();
    }
    await this.storage.remove(this.publication);
    return true;
  }
  private async publish(before: string | undefined, after: string | undefined, indexHash: string | null) {
    if (!after || before === after) return;
    if (await this.fileHash('.git/index') !== indexHash) throw new Error('外部 Git 修改了暂存区，请重新检查仓库');
    const previous = await this.tree(before); const current = await this.tree(after);
    await this.storage.remove(EXPORTED_INDEX);
    const hasIndex = await this.storage.adapter.exists('.git/index');
    if (hasIndex) await this.storage.write(EXPORTED_INDEX, await this.storage.read('.git/index'));
    const options = { ...this.options, fs: this.indexFilesystem(EXPORTED_INDEX) };
    const staged = new Map<string, TreeEntry>();
    if (hasIndex) await git.walk({ ...options, trees: [git.STAGE()], map: async (path, [entry]) => {
      if (!entry || await entry.type() === 'tree') return;
      const oid = await entry.oid(); const mode = await entry.mode();
      if (oid && mode !== undefined) staged.set(path, { oid, mode });
    } });
    for (const path of new Set([...previous.keys(), ...current.keys()])) {
      if (this.scope && !path.startsWith(`${this.scope}/`)) continue;
      const old = previous.get(path); const next = current.get(path);
      if (old?.oid === next?.oid && old?.mode === next?.mode) continue;
      const selected = staged.get(path);
      if (selected?.oid !== old?.oid || selected?.mode !== old?.mode) continue;
      if (next) await git.updateIndex({ ...options, filepath: path, oid: next.oid, mode: next.mode, add: true });
      else await git.updateIndex({ ...options, filepath: path, remove: true, force: true });
    }
    if (!await this.storage.adapter.exists(EXPORTED_INDEX)) return;
    await this.storage.atomicJson(this.publication, { head: after, before: indexHash, after: await this.fileHash(EXPORTED_INDEX) });
    await this.replaceIndex();
    await this.storage.remove(this.publication);
  }
  private async acquire(branch: string, remote: string, remoteBranch: string) {
    const paths = ['.git/index.lock', '.git/HEAD.lock', '.git/config.lock', '.git/packed-refs.lock',
      `.git/refs/heads/${branch}.lock`, `.git/refs/remotes/${remote}/${remoteBranch}.lock`];
    const marker = (path: string) => path + '/obsidian-owner.json';
    const emptyStale = async (path: string) => {
      const stat = await this.storage.adapter.stat(path);
      if (stat?.type !== 'folder' || Date.now() - stat.mtime < LEASE_MS) return false;
      const listing = await this.storage.adapter.list(path);
      return !listing.files.length && !listing.folders.length;
    };
    if (await this.storage.adapter.exists('.git/index.lock')) {
      const stat = await this.storage.adapter.stat('.git/index.lock');
      const receipt = await this.storage.json<Lease>(this.lockOwner);
      const owner = stat?.type === 'folder' ? await this.storage.json<Lease>(marker('.git/index.lock')) : null;
      let old = owner ?? (stat?.type === 'folder' && receipt?.paths.includes('.git/index.lock') ? receipt : null);
      if (!old && (await this.storage.adapter.exists(this.checkpoint) || await this.storage.adapter.exists(this.stateDirectory + '/transaction.json'))) {
        // Legacy releases could leave the complete directory set without markers.
        // Native Git uses files. Require the entire old, empty directory set.
        let legacy = true;
        for (const path of paths) if (!await emptyStale(path)) legacy = false;
        if (legacy) old = { id: 'legacy-empty-directories', updatedAt: 0, paths };
      }
      if (!old || !Number.isFinite(old.updatedAt)) throw new Error('Git 正被其他操作使用，请稍后重试（.git/index.lock）');
      const remaining = Math.ceil((old.updatedAt + LEASE_MS - Date.now()) / 1000);
      if (remaining > 0) throw new Error(`EasyNotesSync 正在保护上一次同步。如果同步已中断，可在 ${remaining} 秒后重试`);
      // Only remove our owned, stale lock directories, leaving native Git lock files intact.
      for (const path of [...old.paths].reverse()) {
        if (!paths.includes(path)) throw new Error('中断的 Git 锁属于另一分支，请切回原分支后重试');
        if ((await this.storage.adapter.stat(path))?.type !== 'folder') continue;
        const owner = await this.storage.json<Lease>(marker(path));
        if (owner?.id === old.id || !owner && await emptyStale(path)) {
          await this.storage.remove(marker(path)); await this.storage.removeEmptyDirectory(path);
        }
      }
    }
    const lease: Lease = { id: crypto.randomUUID(), updatedAt: Date.now(), paths };
    const acquired: string[] = [];
    const release = async () => {
      for (const path of [...acquired].reverse()) {
        const owner = await this.storage.json<Lease>(marker(path));
        if (!owner || owner.id === lease.id) {
          await this.storage.remove(marker(path)); await this.storage.removeEmptyDirectory(path);
        }
      }
      if ((await this.storage.json<Lease>(this.lockOwner))?.id === lease.id) await this.storage.remove(this.lockOwner);
    };
    try {
      for (const path of paths) {
        await this.storage.mkdir(path.slice(0, path.lastIndexOf('/')));
        try { await this.storage.adapter.mkdir(path); }
        catch (error) {
          if (await this.storage.adapter.exists(path)) throw new Error(`Git 正被其他操作使用，请稍后重试（${path}）`);
          throw error;
        }
        acquired.push(path);
        await this.storage.atomicJson(this.lockOwner, { ...lease, paths: [...acquired] });
        await this.storage.write(marker(path), JSON.stringify(lease));
      }
    } catch (error) { await release(); throw error; }
    let heartbeats = Promise.resolve();
    const timer = setInterval(() => {
      heartbeats = heartbeats.then(async () => {
        lease.updatedAt = Date.now();
        await this.storage.adapter.writeBinary(marker(paths[0]), arrayBuffer(new TextEncoder().encode(JSON.stringify(lease))));
        await this.storage.atomicJson(this.lockOwner, { ...lease, paths: [...acquired] });
      }).catch(() => {});
    }, 10000);
    return async () => { clearInterval(timer); await heartbeats; await release(); };
  }
  async run<T>(branch: string, remote: string, continuation: boolean, action: () => Promise<T>, remoteBranch = branch): Promise<T> {
    const release = await this.acquire(branch, remote, remoteBranch);
    try {
      await this.validate(branch);
      const recovered = await this.recoverPublication();
      if (await this.storage.adapter.exists('.git/index'))
        await assertNoUnmergedIndex(await this.storage.read('.git/index'), { requireFullWorktree: true });
      const previous = await this.storage.json<Checkpoint>(this.checkpoint);
      if (previous) {
        if (previous.branch !== branch || previous.after && previous.after !== await this.head()) throw new Error('Git 状态在中断后发生变化，请先检查仓库');
        if (!recovered) await this.publish(previous.before, await this.head(), previous.indexHash);
        await this.storage.remove(this.checkpoint);
      }
      await this.configure();
      await this.excludeInternal();
      await this.storage.mkdir(this.mirror);
      const before = await this.head(); const indexHash = await this.fileHash('.git/index');
      await this.storage.atomicJson(this.checkpoint, { before, indexHash, branch });
      if (!continuation || !await this.storage.adapter.exists(this.privateIndex)) {
        await this.storage.remove(this.privateIndex);
        if (await this.storage.adapter.exists('.git/index')) await this.storage.write(this.privateIndex, await this.storage.read('.git/index'));
      }
      try { return await action(); }
      finally {
        const after = await this.head();
        await this.storage.atomicJson(this.checkpoint, { before, after, indexHash, branch });
        await this.publish(before, after, indexHash);
        await this.storage.remove(this.checkpoint);
      }
    } finally { await release(); }
  }
}
