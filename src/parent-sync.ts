import { commitParentFiles, requireIdleParentGit } from './parent-commit';
import type * as Fs from 'node:fs';
import type * as Path from 'node:path';
import { validBranch } from './providers';
import type { TransferProgress } from './transfers';

export type ParentGit = (args: string[], env?: { GIT_INDEX_FILE: string },
  onProgress?: (event: TransferProgress) => Promise<void>, transferUrl?: string) => Promise<string>;
type ParentTransfer = (direction: 'download' | 'upload', args: string[], verify: () => Promise<void>) => Promise<void>;
export interface ParentBinding { branch: string; remote: string; remoteBranch: string; url: string; prefix: string }

const commitOid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

export function nativePackThreads(value?: number) {
  return value === 1 || value === 2 || value === 3 ? value : 4;
}

type EligibleParentFile = (path: string, size: number, tracked: boolean) => boolean;

async function verifyParentRemote(git: ParentGit, { branch, remote, url }: ParentBinding) {
  if ((await git(['symbolic-ref', '--short', 'HEAD'])).trimEnd() !== branch ||
      (await git(['remote', 'get-url', remote])).trimEnd() !== url)
    throw new Error('上级仓库分支或远程地址已变化，请重新接入');
}

async function advertisedParentBranch(git: ParentGit, { remoteBranch, url }: ParentBinding) {
  return (await git(['ls-remote', '--refs', '--', url, `refs/heads/${remoteBranch}`], undefined, undefined, url)).trim();
}

async function currentParentTracking(git: ParentGit, binding: ParentBinding) {
  const tracking = `refs/remotes/${binding.remote}/${binding.remoteBranch}^{commit}`;
  let known: string;
  try { known = (await git(['rev-parse', '--verify', '--quiet', tracking])).trim(); }
  catch (error) {
    if ((error as { code?: number }).code === 1) return undefined;
    throw error;
  }
  return commitOid.test(known) && await advertisedParentBranch(git, binding) === `${known}\trefs/heads/${binding.remoteBranch}`
    ? known : undefined;
}

async function* parentChanges(
  git: ParentGit, fs: typeof Fs, path: typeof Path, root: string, prefix: string,
  wholeRepository: boolean, eligible: EligibleParentFile, skipped: (path: string) => void,
) {
  const status = ['--no-optional-locks', '--literal-pathspecs', 'status', '--porcelain=v1', '--untracked-files=all', '--no-renames', '-z'];
  for (const entry of (await git(wholeRepository ? status : [...status, '--', prefix])).split('\0').filter(Boolean)) {
    const file = entry.slice(3);
    const inVault = file.startsWith(prefix + '/');
    if (!wholeRepository && !inVault) continue;
    const added = entry.startsWith('??');
    if (entry[0] !== ' ' && !added) { skipped(file); continue; }
    if (file.split('/').some(p => ['.git', '.easy-github', '.obsidian', '.trash'].includes(p.toLowerCase()))) continue;
    let size = 0;
    if (entry[1] !== 'D') {
      const stat = await fs.promises.lstat(path.join(root, file)).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined;
        throw error;
      });
      if (!stat?.isFile()) continue;
      size = stat.size;
    }
    if (!inVault || eligible(file.slice(prefix.length + 1), size, !added)) yield { file, added };
  }
}

export async function parentNeedsSync(
  git: ParentGit, fs: typeof Fs, path: typeof Path, root: string, binding: ParentBinding,
  wholeRepository: boolean, eligible: EligibleParentFile,
) {
  const { branch, remote, remoteBranch, prefix } = binding;
  if (![branch, remote, remoteBranch].every(validBranch) || remote.startsWith('-')) throw new Error('Git 分支或远端名称无效');
  await verifyParentRemote(git, binding);
  for await (const _ of parentChanges(git, fs, path, root, prefix, wholeRepository, eligible, () => {})) return { changed: true } as const;
  const ref = `refs/heads/${remoteBranch}`;
  const refs = await advertisedParentBranch(git, binding);
  const local = (await git(['rev-parse', '--verify', 'HEAD^{commit}'])).trim();
  await verifyParentRemote(git, binding);
  return commitOid.test(local) && refs === `${local}\t${ref}`
    ? { changed: false, oid: local } as const : { changed: true } as const;
}

export async function checkParentRemote(git: ParentGit, binding: ParentBinding, skipUnchanged = false) {
  const { branch, remote, remoteBranch, url } = binding;
  if (![branch, remote, remoteBranch].every(validBranch) || remote.startsWith('-')) throw new Error('Git 分支或远端名称无效');
  const verify = () => verifyParentRemote(git, binding);
  await verify();
  const tracking = `refs/remotes/${remote}/${remoteBranch}`;
  if (skipUnchanged) {
    const known = await currentParentTracking(git, binding);
    await verify();
    if (known) return known;
  }
  await git(['fetch', '--progress', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', '--refmap=', remote, `+refs/heads/${remoteBranch}:${tracking}`],
    undefined, undefined, url);
  await verify();
  const oid = (await git(['rev-parse', '--verify', tracking + '^{commit}'])).trim();
  if (!commitOid.test(oid)) throw new Error('无法确定拉取的提交');
  return oid;
}

export async function parentIncomingCommits(git: ParentGit, binding: ParentBinding): Promise<string[]> {
  const remote = await checkParentRemote(git, binding);
  const head = (await git(['rev-parse', '--verify', 'HEAD^{commit}'])).trim();
  if (!commitOid.test(head)) throw new Error('无法确定本机提交');
  if (head === remote) return [];
  return (await git(['rev-list', '--reverse', '--topo-order', `${head}..${remote}`])).split(/\r?\n/).filter(oid => commitOid.test(oid));
}

export async function pushParentHandoff(git: ParentGit, binding: ParentBinding,
  prepared: { head: string; commit: string }, verifySource?: () => Promise<void>, packThreads = 4) {
  const { branch, remote, remoteBranch, url } = binding;
  const { head, commit } = prepared;
  if (![branch, remote, remoteBranch].every(validBranch) || !commitOid.test(head) || !commitOid.test(commit))
    throw new Error('Git 交接提交或分支无效');
  const verifyTarget = async () => {
    if ((await git(['symbolic-ref', '--short', 'HEAD'])).trimEnd() !== branch ||
        (await git(['rev-parse', '--verify', 'HEAD^{commit}'])).trim() !== head ||
        (await git(['remote', 'get-url', remote])).trimEnd() !== url ||
        (await git(['remote', 'get-url', '--push', '--all', remote])).trimEnd() !== url)
      throw new Error('上级仓库分支或远程地址已变化，请重新接入');
  };
  await verifyTarget();
  if ((await git(['rev-list', '--parents', '-n', '1', commit])).trim() !== `${commit} ${head}`)
    throw new Error('Git 交接提交与迁移基准不一致');
  const ref = `refs/heads/${remoteBranch}`;
  const remoteHead = () => advertisedParentBranch(git, binding);
  const advertised = await remoteHead();
  const changed = () => Object.assign(new Error('远程 Git 分支已变化，请先同步再迁移'), { code: 'CLOUD_GIT_BASE_CHANGED' });
  if (advertised === `${commit}\t${ref}`) return;
  if (advertised !== `${head}\t${ref}`)
    throw changed();
  await verifySource?.();
  await verifyTarget();
  try {
    await git(['-c', `pack.threads=${nativePackThreads(packThreads)}`, 'push', '--progress',
      `--force-with-lease=${ref}:${head}`, '--', url, `${commit}:${ref}`], undefined, undefined, url);
  } catch (error) {
    const current = await remoteHead().catch(() => undefined);
    if (current === `${commit}\t${ref}`) return;
    if (current !== undefined && current !== advertised) throw changed();
    throw error;
  }
}

// Native Git's --no-overwrite-ignore protects fast-forwards, but a three-way
// merge can still overwrite ignored files. Include ignored paths and collapse
// untracked directories so unrelated caches never need to be enumerated.
async function protectUntrackedPaths(git: ParentGit, fs: typeof Fs, path: typeof Path, root: string, writes: string[]) {
  if (!writes.length) return;
  const key = (file: string) => path.sep === '\\' ? file.toLowerCase() : file;
  const listing = await git(['ls-files', '--others', '--directory', '--no-empty-directory', '-z']);
  if (!listing) return;
  const blocked = (file: string) => new Error('合并可能覆盖本机未跟踪的文件或目录，请先移到仓库外再同步：' + file);
  const targets = new Set(writes.map(key));
  const untracked = new Set<string>();
  for (const file of listing.split('\0')) {
    if (!file) continue;
    const name = key(file.replace(/\/$/, ''));
    // Git lists individual children of directories that also contain tracked files.
    for (let slash = name.indexOf('/'); slash !== -1; slash = name.indexOf('/', slash + 1)) {
      if (targets.has(name.slice(0, slash))) throw blocked(file);
    }
    untracked.add(name);
  }
  for (const file of writes) {
    let current = '', insideUntracked = false;
    for (const part of file.split('/')) {
      current = current ? current + '/' + part : part;
      if (!insideUntracked && !untracked.has(key(current))) continue;
      const entry = await fs.promises.lstat(path.join(root, current)).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return undefined;
        throw error;
      });
      if (!entry) break;
      if (current === file || !entry.isDirectory()) throw blocked(current);
      insideUntracked = true;
    }
  }
}

export async function verifyParentMerge(
  git: ParentGit, fs: typeof Fs, path: typeof Path, root: string, prefix: string,
  head: string, fetched: string, eligible: EligibleParentFile,
) {
  if (!commitOid.test(head) || !commitOid.test(fetched)) throw new Error('无法确定待合并的提交');
  if (head === fetched) return;
  const base = (await git(['merge-base', head, fetched])).trimEnd();
  if (base === fetched) return;
  // A checkout writes across the repository even for vault-only commits.
  // Apply routing rules to vault paths and protect untracked files everywhere.
  const incoming = (await git(['diff', '--name-status', '--no-renames', '-z', base, fetched, '--'])).split('\0');
  const paths: string[] = [], writes: string[] = [];
  for (let i = 0; i < incoming.length - 1; i += 2) {
    const file = incoming[i + 1];
    if (file.startsWith(prefix + '/')) paths.push(file);
    if (incoming[i] !== 'D') writes.push(file);
  }
  for (let index = 0; index < paths.length;) {
    // Keep native command lines below the Windows limit, even with quoted paths.
    const batch: string[] = [];
    let length = 0;
    while (index < paths.length && length < 8000 && batch.length < 128) {
      const file = paths[index++];
      batch.push(file); length += file.length + 4;
    }
    const entries = new Map<string, number>();
    const listing = await git(['--literal-pathspecs', 'ls-tree', '-l', '-z', fetched, '--', ...batch]);
    for (const entry of listing.split('\0').filter(Boolean)) {
      const separator = entry.indexOf('\t');
      const file = entry.slice(separator + 1);
      const metadata = /^(100644|100755) blob [a-f0-9]+ +([0-9]+)$/.exec(entry.slice(0, separator));
      if (!metadata || separator < 0 || !Number.isSafeInteger(Number(metadata[2])))
        throw new Error('请在 GitHub Desktop 检查特殊文件：' + file);
      entries.set(file, Number(metadata[2]));
    }
    for (const file of batch) {
      let size = entries.get(file);
      if (size === undefined) {
        try { size = (await fs.promises.lstat(path.join(root, file))).size; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; size = 0; }
      }
      if (!eligible(file.slice(prefix.length + 1), size, true)) throw new Error('远端包含当前规则排除的文件，请检查后继续：' + file);
    }
  }
  await protectUntrackedPaths(git, fs, path, root, writes);
}

/** The running Git process owns ref updates and index locks, including partial commits. */
export async function synchronizeParent(
  git: ParentGit, fs: typeof Fs, path: typeof Path, root: string, binding: ParentBinding,
  wholeRepository: boolean, message: string, author: { name: string; email: string },
  eligible: EligibleParentFile, skipped: (path: string) => void, packThreads = 4,
  beforeMerge?: (fetched: string, incoming: readonly string[]) => Promise<void>,
  transfer?: ParentTransfer,
) {
  const { branch, remote, remoteBranch, prefix } = binding;
  if (![branch, remote, remoteBranch].every(validBranch) || remote.startsWith('-')) throw new Error('Git 分支或远端名称无效');
  const verify = async () => {
    await verifyParentRemote(git, binding);
    if ((await git(['remote', 'get-url', '--push', '--all', remote])).trimEnd() !== binding.url)
      throw new Error('请确认上级仓库只有一个推送地址，且与绑定的仓库一致');
  };
  await verify();
  await requireIdleParentGit(git, fs, path, root);
  const saveLocal = async () => {
    const selected: string[] = [], added: string[] = [];
    for await (const change of parentChanges(git, fs, path, root, prefix, wholeRepository, eligible, skipped)) {
      selected.push(change.file);
      if (change.added) added.push(change.file);
    }
    if (selected.length) await commitParentFiles(git, fs, path, root, selected, added, message, author, verify, skipped, branch);
  };
  if (!beforeMerge) await saveLocal();
  await verify();
  let fetchRef: string | undefined;
  try {
    let fetched = await currentParentTracking(git, binding);
    await verify();
    if (!fetched) {
      fetchRef = 'refs/easynotessync/fetch/' + crypto.randomUUID();
      const fetch = ['fetch', '--progress', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', remote, 'refs/heads/' + remoteBranch + ':' + fetchRef];
      if (transfer) await transfer('download', fetch, verify);
      else await git(fetch, undefined, undefined, binding.url);
      await verify();
      fetched = (await git(['rev-parse', '--verify', fetchRef + '^{commit}'])).trim();
    }
    if (!commitOid.test(fetched)) throw new Error('无法确定拉取的提交');
    if (beforeMerge) {
      const incoming = (await git(['rev-list', '--reverse', '--topo-order', `HEAD..${fetched}`])).split(/\r?\n/).filter(Boolean);
      if (incoming.some(oid => !commitOid.test(oid))) throw new Error('无法确定拉取的提交');
      await beforeMerge(fetched, incoming);
      await verify();
      await saveLocal();
    }
    const checkedHead = (await git(['rev-parse', '--verify', 'HEAD^{commit}'])).trim();
    await verifyParentMerge(git, fs, path, root, prefix, checkedHead, fetched, eligible);
    const staged = await git(['diff', '--cached', '--name-only', '-z']);
    await verify();
    if ((await git(['rev-parse', '--verify', 'HEAD^{commit}'])).trim() !== checkedHead)
      throw new Error('本机 Git 分支已变化，请重新同步');
    await git(['-c','user.name=' + author.name,'-c','user.email=' + author.email,'-c','submodule.recurse=false','merge',
      ...(staged ? ['--ff-only'] : []), '--no-overwrite-ignore', '--no-edit', fetched]);
    await verify();
    const tip = (await git(['rev-parse', '--verify', 'refs/heads/' + branch + '^{commit}'])).trim();
    if (!commitOid.test(tip)) throw new Error('无法确定待推送的提交');
    if (tip === fetched) return tip;
    const push = ['-c', 'pack.threads=' + nativePackThreads(packThreads), 'push', '--progress', '--recurse-submodules=no', remote, tip + ':refs/heads/' + remoteBranch];
    if (transfer) await transfer('upload', push, verify);
    else await git(push, undefined, undefined, binding.url);
    return tip;
  } finally {
    if (fetchRef) await git(['update-ref', '-d', fetchRef]);
  }
}
