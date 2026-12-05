import git from 'isomorphic-git';
import { readFileTree } from './existing';
import { safePath } from './storage';
import { Buffer } from 'buffer';
import { assertNoUnmergedIndex } from './index-validation';

type GitFs = Parameters<typeof git.readTree>[0]['fs'];
type TreeOptions = Pick<Parameters<typeof git.readTree>[0], 'fs' | 'dir' | 'gitdir'>;
interface FilePromises {
  readFile(path: string, ...args: unknown[]): Promise<unknown>;
  writeFile(path: string, ...args: unknown[]): Promise<unknown>;
  unlink(path: string, ...args: unknown[]): Promise<unknown>;
  stat(path: string, ...args: unknown[]): Promise<unknown>;
  lstat(path: string, ...args: unknown[]): Promise<unknown>;
  [name: string]: unknown;
}

/** Compare immutable commits before moving a parent repository's branch. */
export async function parentOutsideChanges(options: TreeOptions, before: string, after: string, vaultPath: string): Promise<string[]> {
  if (!vaultPath || safePath(vaultPath) !== vaultPath) throw new Error('笔记库的仓库内路径无效');
  if (!/^[a-f0-9]{40}$/.test(before) || !/^[a-f0-9]{40}$/.test(after)) throw new Error('Git 版本编号无效');
  const [oldTree, newTree] = await Promise.all([readFileTree(options, before), readFileTree(options, after)]);
  const prefix = `${vaultPath}/`;
  return [...new Set([...oldTree.keys(), ...newTree.keys()])].filter(path => {
    const old = oldTree.get(path); const next = newTree.get(path);
    return !path.startsWith(prefix) && (old?.oid !== next?.oid || old?.mode !== next?.mode);
  }).sort();
}

/** Identify tracked links that need explicit handling before applying a tree to a vault. */
export async function parentSpecialVaultPaths(options: TreeOptions, ref: string, vaultPath: string): Promise<{ path: string; kind: 'symlink' | 'submodule' }[]> {
  if (!vaultPath || safePath(vaultPath) !== vaultPath) throw new Error('笔记库的仓库内路径无效');
  if (!/^[a-f0-9]{40}$/.test(ref)) throw new Error('Git 版本编号无效');
  const tree = await readFileTree(options, ref); const prefix = `${vaultPath}/`;
  const result: { path: string; kind: 'symlink' | 'submodule' }[] = [];
  for (const [path, entry] of tree) {
    if (!path.startsWith(prefix)) continue;
    if (entry.mode === 0o120000) result.push({ path, kind: 'symlink' });
    else if (entry.mode === 0o160000) result.push({ path, kind: 'submodule' });
  }
  return result.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

/** Read-only preflight: unknown or multiple merge bases must not be treated as safe. */
export async function inspectParentUpdate(options: TreeOptions, local: string, remote: string, vaultPath: string): Promise<{
  relation: 'same' | 'ahead' | 'behind' | 'diverged' | 'unrelated' | 'ambiguous'; base: string | null; remoteOutside: string[] | null;
}> {
  if (!vaultPath || safePath(vaultPath) !== vaultPath) throw new Error('笔记库的仓库内路径无效');
  if (!/^[a-f0-9]{40}$/.test(local) || !/^[a-f0-9]{40}$/.test(remote)) throw new Error('Git 版本编号无效');
  await Promise.all([git.readCommit({ ...options, oid: local }), git.readCommit({ ...options, oid: remote })]);
  if (local === remote) return { relation: 'same', base: local, remoteOutside: [] };
  const bases: string[] = await git.findMergeBase({ ...options, oids: [local, remote] });
  if (!bases.length) return { relation: 'unrelated', base: null, remoteOutside: null };
  if (bases.length !== 1) return { relation: 'ambiguous', base: null, remoteOutside: null };
  const base = bases[0];
  const relation = base === local ? 'behind' : base === remote ? 'ahead' : 'diverged';
  return { relation, base, remoteOutside: await parentOutsideChanges(options, base, remote, vaultPath) };
}

/** Serialize a v2 index in one pass, preserving the tree's exact object IDs and modes. */
export async function indexFromTree(files: Map<string, { oid: string; mode: number }>): Promise<Uint8Array> {
  const entries = [...files].map(([path, entry]) => {
    if (!path || safePath(path) !== path || !/^[a-f0-9]{40}$/.test(entry.oid)) throw new Error('Git 历史包含不支持的路径或对象');
    return { name: Buffer.from(path, 'utf8'), ...entry };
  }).sort((a, b) => Buffer.compare(a.name, b.name));
  const length = 12 + entries.reduce((sum, entry) => sum + Math.ceil((62 + entry.name.length + 1) / 8) * 8, 0);
  if (!Number.isSafeInteger(length) || length > 0x7fffffff) throw new Error('仓库文件过多，无法构建暂存区');
  const body = Buffer.alloc(length);
  body.write('DIRC', 0, 'ascii'); body.writeUInt32BE(2, 4); body.writeUInt32BE(entries.length, 8);
  let position = 12;
  for (const entry of entries) {
    body.writeUInt32BE(entry.mode, position + 24);
    Buffer.from(entry.oid, 'hex').copy(body, position + 40);
    body.writeUInt16BE(Math.min(entry.name.length, 0xfff), position + 60);
    entry.name.copy(body, position + 62);
    position += Math.ceil((62 + entry.name.length + 1) / 8) * 8;
  }
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-1', new Uint8Array(body).buffer));
  const index = new Uint8Array(body.length + digest.length);
  index.set(body); index.set(digest, body.length);
  return index;
}

/** Build a private index from HEAD so unrelated staged files never enter a notes commit. */
export class ParentIndex {
  readonly options: { fs: GitFs; dir: string; gitdir: string };
  private modes = new Map<string, number>();
  private protectedPaths = new Set<string>();
  private index: string;
  private base: FilePromises;
  private sharedIndex: string;
  constructor(fs: GitFs, dir: string, gitdir: string, privateIndex: string, private vaultPath: string) {
    if (!vaultPath || safePath(vaultPath) !== vaultPath) throw new Error('笔记库的仓库内路径无效');
    dir = dir.replace(/\\/g, '/'); gitdir = gitdir.replace(/\\/g, '/');
    const base = (fs as unknown as { promises: FilePromises }).promises;
    const index = `${gitdir.replace(/[\\/]+$/, '')}/index`.replace(/\\/g, '/');
    if (privateIndex.replace(/\\/g, '/') === index) throw new Error('私有暂存区不能覆盖仓库暂存区');
    this.base = base; this.sharedIndex = index;
    this.options = { fs: this.mappedFs(privateIndex), dir, gitdir };
    this.index = privateIndex;
  }
  private mappedFs(privateIndex: string): GitFs {
    const base = this.base; const index = this.sharedIndex;
    const mapped = (file: string) => file.replace(/\\/g, '/') === index ? privateIndex : file;
    const wrap = (method: 'readFile' | 'writeFile' | 'unlink' | 'stat' | 'lstat') =>
      async (file: string, ...args: unknown[]) => base[method](mapped(file), ...args);
    return { promises: { ...base, readFile: wrap('readFile'), writeFile: wrap('writeFile'),
      unlink: wrap('unlink'), stat: wrap('stat'), lstat: wrap('lstat') } } as unknown as GitFs;
  }
  async initialize() {
    const fs = (this.options.fs as unknown as { promises: FilePromises }).promises;
    try { await fs.unlink(this.index); }
    catch (error) { if ((error as { code?: string }).code !== 'ENOENT') throw error; }
    const head = await git.resolveRef({ ...this.options, ref: 'HEAD' });
    const files = await readFileTree(this.options, head);
    // Compare the shared index with HEAD before creating the plugin's private index.
    const selected = new Set<string>();
    this.protectedPaths.clear();
    await git.walk({ ...this.options, fs: this.mappedFs(this.sharedIndex), trees: [git.STAGE()], map: async (filepath, [entry]) => {
      if (!entry || await entry.type() === 'tree') return;
      selected.add(filepath);
      const original = files.get(filepath);
      if (!original || original.oid !== await entry.oid() || original.mode !== await entry.mode()) this.protectedPaths.add(filepath);
    } });
    for (const filepath of files.keys()) if (!selected.has(filepath)) this.protectedPaths.add(filepath);
    this.modes = new Map([...files].map(([path, entry]) => [path, entry.mode]));
    await fs.writeFile(this.index, await indexFromTree(files));
  }
  async stage(relativePath: string, contents: Uint8Array | null) {
    if (!relativePath || safePath(relativePath) !== relativePath) throw new Error('笔记路径无效');
    const filepath = `${this.vaultPath}/${relativePath}`;
    if (this.protectedPaths.has(filepath)) return 'skipped-staged' as const;
    if (contents === null) {
      await git.updateIndex({ ...this.options, filepath, remove: true, force: true });
      return;
    }
    const oid = await git.writeBlob({ ...this.options, blob: contents });
    await git.updateIndex({ ...this.options, filepath, oid, mode: this.modes.get(filepath) ?? 0o100644, add: true });
  }
  async preparePublication(before: string, after: string, sharedIndex: Uint8Array | null, output: string) {
    if (output.replace(/\\/g, '/') === this.sharedIndex || output === this.index) throw new Error('暂存区输出路径无效');
    if (sharedIndex) await assertNoUnmergedIndex(sharedIndex);
    const previous = await readFileTree(this.options, before);
    const current = await readFileTree(this.options, after);
    await this.base.writeFile(output, sharedIndex ?? await indexFromTree(new Map()));
    const options = { ...this.options, fs: this.mappedFs(output) };
    const prefix = `${this.vaultPath}/`;
    const staged = new Map<string, { oid: string; mode: number }>();
    await git.walk({ ...options, trees: [git.STAGE()], map: async (filepath, [entry]) => {
      if (!entry || !filepath.startsWith(prefix) || await entry.type() === 'tree') return;
      const oid = await entry.oid(); const mode = await entry.mode();
      if (oid && mode !== undefined) staged.set(filepath, { oid, mode });
    } });
    for (const filepath of new Set([...previous.keys(), ...current.keys()])) {
      if (!filepath.startsWith(prefix)) continue;
      const old = previous.get(filepath); const next = current.get(filepath);
      if (old?.oid === next?.oid && old?.mode === next?.mode) continue;
      const selected = staged.get(filepath);
      // A staged edit or deletion is owned by the user. Keep it relative to the new HEAD.
      if (selected?.oid !== old?.oid || selected?.mode !== old?.mode) continue;
      if (next) await git.updateIndex({ ...options, filepath, oid: next.oid, mode: next.mode, add: true });
      else await git.updateIndex({ ...options, filepath, remove: true, force: true });
    }
    return new Uint8Array(await this.base.readFile(output) as Uint8Array);
  }
}
