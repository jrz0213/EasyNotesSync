import type * as Fs from 'node:fs';
import type * as Path from 'node:path';
import git from 'isomorphic-git';
import { hostedRemote } from './existing';
import { validBranch } from './providers';
import { assertNoUnmergedIndex } from './index-validation';
import { inspectParentUpdate, parentSpecialVaultPaths } from './parent-index';

export interface ParentRepository {
  root: string;
  vaultPath: string;
  levels: number;
  kind: 'directory' | 'gitfile';
  gitDirectory: string;
}
export interface ParentRepositoryInfo {
  branch: string | null; remote: string | null; remoteBranch: string | null;
  provider: string | null; repository: string | null; pending: string[]; indexIssue: string | null; indexLocked: boolean;
  remoteUpdate: Awaited<ReturnType<typeof inspectParentUpdate>> | null;
  cachedSpecial: Awaited<ReturnType<typeof parentSpecialVaultPaths>> | null;
}

export async function parentGitStorageBytes(gitDirectory: string,
  fs: { lstat(name: string): Promise<Fs.Stats>; opendir(name: string): Promise<Fs.Dir> },
  path: typeof Path, checkActive: () => void) {
  const disappeared = (error: unknown) => ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '');
  const folders = [gitDirectory];
  let bytes = 0;
  while (folders.length) {
    const folder = folders.pop()!;
    checkActive();
    const entries = await fs.opendir(folder).catch(error => {
      if (folder !== gitDirectory && disappeared(error)) return undefined;
      throw error;
    });
    if (!entries) continue;
    let hasHead = false, hasObjects = false, lfsFolder: string | undefined;
    for await (const entry of entries) {
      checkActive();
      const name = path.join(folder, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'objects') hasObjects = true;
        if (entry.name === 'lfs') lfsFolder = name;
        else folders.push(name);
      } else if (entry.isFile()) {
        const stat = await fs.lstat(name).catch(error => { if (!disappeared(error)) throw error; });
        if (stat?.isFile()) {
          if (entry.name === 'HEAD') hasHead = true;
          bytes += stat.size;
        }
      }
    }
    if (lfsFolder && folder !== gitDirectory && !(hasHead && hasObjects)) folders.push(lfsFolder);
  }
  return bytes;
}

export async function parentConnection(repository: ParentRepository, fs: typeof Fs) {
  if (repository.kind !== 'directory') throw new Error('Git worktree 或子模块的连接检查尚未支持');
  const options = { fs, dir: repository.root.replace(/\\/g, '/'), gitdir: repository.gitDirectory.replace(/\\/g, '/') };
  const branch = await git.currentBranch(options) ?? null;
  if (branch && !validBranch(branch)) throw new Error('本地分支名称格式不正确');
  const remotes = await git.listRemotes(options);
  const tracking = branch ? await git.getConfig({ ...options, path: `branch.${branch}.remote` }) : undefined;
  const remote = tracking && tracking !== '.' ? tracking : remotes.some(item => item.remote === 'origin') ? 'origin' : remotes.length === 1 ? remotes[0].remote : null;
  const selected = remotes.find(item => item.remote === remote);
  let provider: string | null = null; let name: string | null = null;
  if (selected) {
    try {
      const connection = hostedRemote(selected.url);
      provider = connection.provider.name; name = connection.repository;
    } catch { /* Keep local Git status available even when the remote is unsupported. */ }
  }
  const merge = branch ? await git.getConfig({ ...options, path: `branch.${branch}.merge` }) : undefined;
  const remoteBranch = merge?.startsWith('refs/heads/') ? merge.slice('refs/heads/'.length) : branch;
  if (remoteBranch && !validBranch(remoteBranch)) throw new Error('远程分支配置不正确');
  return { branch, remote: selected?.remote ?? null, remoteBranch, provider, repository: name };
}

export async function inspectParentRepository(repository: ParentRepository, fs: typeof Fs, path: typeof Path): Promise<ParentRepositoryInfo> {
  const connection = await parentConnection(repository, fs);
  const { branch, remote, remoteBranch } = connection;
  const options = { fs, dir: repository.root.replace(/\\/g, '/'), gitdir: repository.gitDirectory.replace(/\\/g, '/') };
  const pending: string[] = [];
  for (const [entry, label] of [['MERGE_HEAD', '合并'], ['CHERRY_PICK_HEAD', '拣选'], ['REVERT_HEAD', '撤销'], ['rebase-merge', '变基'], ['rebase-apply', '变基'], ['BISECT_LOG', '二分查找']] as const) {
    try { await fs.promises.stat(path.join(repository.gitDirectory, entry)); if (!pending.includes(label)) pending.push(label); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  const index = path.join(repository.gitDirectory, 'index');
  let indexLocked = false; let indexIssue: string | null = null;
  try { await fs.promises.stat(`${index}.lock`); indexLocked = true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  let bytes: Uint8Array | undefined;
  try { bytes = new Uint8Array(await fs.promises.readFile(index)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  if (bytes) try { await assertNoUnmergedIndex(bytes); }
  catch (error) { indexIssue = error instanceof Error ? error.message : '暂存区检查失败'; }
  let remoteUpdate: ParentRepositoryInfo['remoteUpdate'] = null;
  let cachedSpecial: ParentRepositoryInfo['cachedSpecial'] = null;
  if (branch && remote && remoteBranch) {
    const ref = `refs/remotes/${remote}/${remoteBranch}`;
    let refs: [string, string] | undefined;
    try {
      refs = await Promise.all([git.resolveRef({ ...options, ref: 'HEAD' }), git.resolveRef({ ...options, ref })]);
    } catch (error) {
      if ((error as { code?: string })?.code !== 'NotFoundError') throw error;
    }
    if (refs) {
      [remoteUpdate, cachedSpecial] = await Promise.all([
        inspectParentUpdate(options, refs[0], refs[1], repository.vaultPath), parentSpecialVaultPaths(options, refs[1], repository.vaultPath),
      ]);
    }
  }
  return { ...connection, pending, indexIssue, indexLocked, remoteUpdate, cachedSpecial };
}

/** Discover ancestor repositories without changing Git state. */
export async function parentRepositories(vaultPath: string, fs: typeof Fs, path: typeof Path): Promise<ParentRepository[]> {
  const vault = await fs.promises.realpath(vaultPath);
  let directory = vault;
  const repositories: ParentRepository[] = [];
  for (let levels = 1; ; levels++) {
    const parent = path.dirname(directory);
    if (parent === directory) break;
    directory = parent;
    let stat: import('node:fs').Stats;
    try { stat = await fs.promises.stat(path.join(directory, '.git')); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    if (!stat.isDirectory() && !stat.isFile()) continue;
    let gitDirectory = path.join(directory, '.git');
    if (stat.isFile()) {
      if (stat.size > 4096) continue;
      const value = await fs.promises.readFile(gitDirectory, 'utf8');
      const match = /^gitdir: ([^\r\n\0]+)\r?\n?$/.exec(value);
      if (!match || !match[1].trim()) continue;
      gitDirectory = path.resolve(directory, match[1]);
    }
    try {
      if (!(await fs.promises.stat(path.join(gitDirectory, 'HEAD'))).isFile()) continue;
    } catch (error) {
      if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) continue;
      throw error;
    }
    repositories.push({ root: directory, gitDirectory: await fs.promises.realpath(gitDirectory), vaultPath: path.relative(directory, vault).split(path.sep).join('/'), levels,
      kind: stat.isDirectory() ? 'directory' : 'gitfile' });
    break;
  }
  return repositories;
}
