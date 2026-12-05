import type * as Fs from 'node:fs';
import type * as Path from 'node:path';
import type { ParentGit } from './parent-sync';
import createHash from 'sha.js';

async function indexFingerprint(fs: typeof Fs, file: string) {
  const digest = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) digest.update(chunk);
  return digest.digest('hex');
}

export async function requireIdleParentGit(git: ParentGit, fs: typeof Fs, path: typeof Path, root: string) {
  const markers = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'BISECT_LOG'];
  const locations = (await git(['rev-parse', ...markers.flatMap(marker => ['--git-path', marker])])).trimEnd().split(/\r?\n/);
  if (locations.length !== markers.length || locations.some(location => !location))
    throw new Error('无法确认上级仓库的 Git 操作状态');
  if (locations.some(location => fs.existsSync(path.resolve(root, location))))
    throw new Error('请在 GitHub Desktop 中完成当前操作后继续同步');
}

export async function requireParentHandoffPathFree(git: ParentGit, file: string, env?: { GIT_INDEX_FILE: string }) {
  if (await git(['ls-files', '--unmerged', '-z'], env)) throw new Error('请先处理上级仓库的合并冲突');
  const fileKey = file.toLowerCase();
  const indexed = (await git(['ls-files', '-z'], env)).toLowerCase().split('\0').filter(Boolean);
  if (indexed.some(name => name === fileKey || name.startsWith(fileKey + '/') || fileKey.startsWith(name + '/')))
    throw Object.assign(new Error('迁移路径已有暂存内容，请先处理'), { code: 'CLOUD_HANDOFF_FILE_NOT_READY' });
}

export async function requireParentRemovalBaseline(git: ParentGit, file: string, base: string, env?: { GIT_INDEX_FILE: string }) {
  if (await git(['ls-files', '--unmerged', '-z'], env)) throw new Error('请先处理上级仓库的合并冲突');
  const treeEntry = await git(['--literal-pathspecs', 'ls-tree', '-z', base, '--', file]);
  const baseline = /^(100644|100755) blob ([a-f0-9]{40})\t/.exec(treeEntry);
  const indexed = await git(['--literal-pathspecs', 'ls-files', '--stage', '-z', '--', file], env);
  if (!baseline || indexed !== `${baseline[1]} ${baseline[2]} 0\t${file}\0`)
    throw Object.assign(new Error('迁移路径已有暂存内容，请先处理'), { code: 'CLOUD_HANDOFF_FILE_NOT_READY' });
}

export async function adoptParentHandoff(git: ParentGit, fs: typeof Fs, path: typeof Path, root: string,
  ref: string, file: string, base: string, commit: string, verifyFile: () => Promise<void>, direction: 'add' | 'remove' = 'add') {
  if (!ref.startsWith('refs/heads/') || ![base, commit].every(oid => /^[a-f0-9]{40}$/.test(oid))
      || file.split('/').some(part => !part || part === '.' || part === '..') || /[\\\0]/.test(file))
    throw new Error('Git 交接路径或提交无效');
  const head = async () => (await git(['rev-parse', '--verify', 'HEAD'])).trim();
  const verifyHead = async () => {
    if ((await git(['symbolic-ref', 'HEAD'])).trimEnd() !== ref || await head() !== base)
      throw new Error('本机 Git 分支已变化，请重新准备迁移');
  };
  await requireIdleParentGit(git, fs, path, root);
  const status = direction === 'add' ? 'A' : 'D';
  if ((await git(['rev-list', '--parents', '-n', '1', commit])).trim() !== `${commit} ${base}`
      || await git(['diff-tree', '--no-commit-id', '--name-status', '--no-renames', '-r', '-z', base, commit]) !== `${status}\0${file}\0`)
    throw new Error('Git 交接提交包含其他文件');
  const index = path.resolve(root, (await git(['rev-parse', '--git-path', 'index'])).trimEnd());
  const lock = index + '.lock';
  const receipt = index + '.easynotessync-handoff.json';
  let saved: { ref: string; file: string; base: string; commit: string; before: string; after: string; pid: number } | undefined;
  try { saved = JSON.parse(await fs.promises.readFile(receipt, 'utf8')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  if (saved) {
    const matches = saved.ref === ref && saved.file === file && saved.base === base && saved.commit === commit;
    let stillRunning = true;
    try { if (Number.isSafeInteger(saved.pid) && saved.pid > 0) process.kill(saved.pid, 0); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') stillRunning = false; else throw error; }
    const recoveryError = () => new Error('Git 交接状态需要人工确认。已保留暂存区文件 ' + lock);
    if (!matches || stillRunning || (await git(['symbolic-ref', 'HEAD'])).trimEnd() !== ref) throw recoveryError();
    const current = await head();
    const indexHash = await indexFingerprint(fs, index);
    let lockHash: string | undefined;
    try { lockHash = await indexFingerprint(fs, lock); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    if (current === commit && indexHash === saved.after && !lockHash) {
      await fs.promises.unlink(receipt);
      return;
    }
    if (indexHash !== saved.before || (lockHash ?? saved.after) !== saved.after ||
        (current !== base && (current !== commit || !lockHash))) throw recoveryError();
    if (current === commit) {
      await fs.promises.rename(lock, index);
      await fs.promises.unlink(receipt);
      return;
    }
    if (lockHash) await fs.promises.unlink(lock);
    await fs.promises.unlink(receipt);
  }
  if (await head() === commit && (await git(['symbolic-ref', 'HEAD'])).trimEnd() === ref) return;
  await verifyHead();
  const env = { GIT_INDEX_FILE: lock };
  const handle = await fs.promises.open(lock, 'wx');
  let ownsLock = true;
  let ownsReceipt = false;
  let published = false;
  try {
    await handle.close();
    await fs.promises.copyFile(index, lock);
    if (direction === 'add') await requireParentHandoffPathFree(git, file, env);
    else await requireParentRemovalBaseline(git, file, base, env);
    await git(['--literal-pathspecs', 'reset', '-q', commit, '--', file], env);
    await verifyFile();
    await verifyHead();
    await requireIdleParentGit(git, fs, path, root);
    await fs.promises.writeFile(receipt, JSON.stringify({
      ref, file, base, commit, before: await indexFingerprint(fs, index), after: await indexFingerprint(fs, lock), pid: process.pid,
    }), { flag: 'wx' });
    ownsReceipt = true;
    let branchUpdated = false;
    try {
      await git(['update-ref', ref, commit, base]);
      branchUpdated = true;
      await fs.promises.rename(lock, index);
      ownsLock = false;
      published = true;
    } catch (error) {
      try {
        const current = (await git(['rev-parse', '--verify', ref])).trim();
        if (current === commit && branchUpdated) await git(['update-ref', ref, base, commit]);
        else if (current !== base) ownsLock = false;
      } catch { ownsLock = false; }
      if (!ownsLock) throw new Error('Git 交接状态需要人工确认。已保留暂存区文件 ' + lock);
      throw error;
    }
  } finally {
    if (ownsLock) await fs.promises.unlink(lock);
    if (ownsReceipt && (ownsLock || published)) await fs.promises.unlink(receipt);
  }
}

export async function commitParentFiles(git: ParentGit, fs: typeof Fs, path: typeof Path, root: string,
  selected: string[], added: string[], message: string, author: {name: string; email: string},
  verify: () => Promise<void>, skipped: (file: string) => void, branch: string) {
  const index = path.resolve(root, (await git(['rev-parse','--git-path','index'])).trimEnd());
  const lock = index + '.lock';
  const temporary = await fs.promises.mkdtemp(path.join(path.dirname(index), 'ens-paths-'));
  const names = path.join(temporary, 'paths');
  const env = { GIT_INDEX_FILE: lock };
  let ownsLock = false;
  try {
    const handle = await fs.promises.open(lock, 'wx');
    ownsLock = true;
    await handle.close();
    // Native Git writes the alternate index via index.lock.lock. The public
    // lock remains in place until rename publishes the completed index.
    await fs.promises.copyFile(index, lock);
    await verify();
    const protectedPaths = new Set((await git(['diff','--cached','--ita-visible-in-index','--no-renames','--name-only','-z'], env)).split('\0').filter(Boolean));
    // A directory/file replacement can collide with staged descendants or
    // ancestors even when no exact pathname matches.
    const ancestors = (file: string) => {
      const parents = [];
      for (let offset = file.indexOf('/'); offset !== -1; offset = file.indexOf('/', offset + 1)) {
        parents.push(file.slice(0, offset));
      }
      return parents;
    };
    const stagedDirectories = new Set<string>();
    for (const file of protectedPaths) {
      for (const directory of ancestors(file)) stagedDirectories.add(directory);
    }
    const candidates = selected.filter(file => {
      if (!protectedPaths.has(file) && !stagedDirectories.has(file) && !ancestors(file).some(parent => protectedPaths.has(parent))) return true;
      skipped(file);
      return false;
    });
    if (!candidates.length) return;
    const allowed = new Set(candidates);
    const newFiles = added.filter(file => allowed.has(file));
    const pathspec = ['--pathspec-from-file=' + names, '--pathspec-file-nul'];
    const before = (await git(['rev-parse','HEAD'])).trimEnd();
    if (newFiles.length) {
      await fs.promises.writeFile(names, newFiles.join('\0') + '\0');
      await git(['--literal-pathspecs','add','-N',...pathspec], env);
    }
    await fs.promises.writeFile(names, candidates.join('\0') + '\0');
    await verify();
    const recoveryError = () => {
      ownsLock = false;
      return new Error('Git 提交状态需要人工确认。已保留暂存区文件 ' + lock +
        '。请暂停同步，备份该文件和原暂存区，然后检查分支历史与暂存内容。');
    };
    try {
      await git(['--literal-pathspecs','-c','user.name=' + author.name,'-c','user.email=' + author.email,
        'commit','--only','-m',message,...pathspec], env);
    } catch (error) {
      // A timeout can arrive after HEAD moved (for example in a post-commit hook).
      // Only discard the private index when the original branch is still at before.
      let head: string;
      try {
        await verify();
        head = (await git(['rev-parse','HEAD'])).trimEnd();
      } catch {
        throw recoveryError();
      }
      if (head !== before) throw recoveryError();
      throw error;
    }
    try {
      await fs.promises.rename(lock, index);
      ownsLock = false;
    } catch (error) {
      let restored = false;
      try {
        await verify();
        const after = (await git(['rev-parse','HEAD'])).trimEnd();
        if ((await git(['rev-parse', after + '^'])).trimEnd() === before) {
          await git(['update-ref','refs/heads/' + branch,before,after]);
          restored = true;
        }
      } catch {
        throw recoveryError();
      }
      if (!restored) throw recoveryError();
      throw error;
    }
  } finally {
    if (ownsLock) await fs.promises.unlink(lock);
    await fs.promises.rm(temporary, {recursive: true, force: true});
  }
}
