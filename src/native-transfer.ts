import type { ChildProcess, execFile } from 'node:child_process';
import type { Readable } from 'node:stream';
import type { TransferProgress } from './transfers';

const progressLine = /^(?:remote: )?(Counting objects|Compressing objects|Receiving objects|Resolving deltas|Writing objects):\s+\d+%\s+\((\d+)\/(\d+)\)/;

export function gitTransferLimits(url: string | undefined, localTimeout: number) {
  // Network transfers can remain healthy beyond the deadline used for local Git commands.
  if (url && /^https?:\/\//i.test(url))
    return { config: ['-c', 'http.lowSpeedLimit=1', '-c', 'http.lowSpeedTime=300'], timeout: undefined };
  if (url && /^(?:ssh:\/\/|git@[^:\/]+:)/i.test(url))
    return { config: [], timeout: undefined, idleTimeout: 300000 };
  return { config: [], timeout: localTimeout };
}

export function watchGitTransferActivity(child: Pick<ChildProcess, 'stdout' | 'stderr' | 'kill'>, idleTimeout?: number) {
  if (idleTimeout === undefined) return () => false;
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout>;
  const onActivity = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      child.stdout?.off('data', onActivity);
      child.stderr?.off('data', onActivity);
      timedOut = child.kill();
    }, idleTimeout);
  };
  child.stdout?.on('data', onActivity);
  child.stderr?.on('data', onActivity);
  onActivity();
  return () => {
    clearTimeout(timer);
    child.stdout?.off('data', onActivity);
    child.stderr?.off('data', onActivity);
    return timedOut;
  };
}

export const gitTransferIdleError = 'SSH Git 传输长时间没有进展，请检查连接后重试';

export type GitBackend = 'auto' | 'system' | 'github' | 'builtin';
export type ExpectedGitRef = { ref: string; oid: string };

// Keep the user's transport and global configuration, but start a new repository context.
const gitRepositoryVariables = new Set([
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_ATTR_SOURCE', 'GIT_COMMON_DIR', 'GIT_CONFIG', 'GIT_CONFIG_COUNT',
  'GIT_CONFIG_PARAMETERS', 'GIT_DIR', 'GIT_GRAFT_FILE', 'GIT_IMPLICIT_WORK_TREE', 'GIT_INDEX_FILE',
  'GIT_NAMESPACE', 'GIT_NO_REPLACE_OBJECTS', 'GIT_OBJECT_DIRECTORY', 'GIT_PREFIX', 'GIT_QUARANTINE_PATH',
  'GIT_REPLACE_REF_BASE', 'GIT_SHALLOW_FILE', 'GIT_WORK_TREE',
]);
export function nativeGitEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(environment).filter(([key]) => {
    const name = key.toUpperCase();
    return !gitRepositoryVariables.has(name) && !/^GIT_CONFIG_(?:KEY|VALUE)_\d+$/.test(name);
  }));
}

export async function runSelectedGit<T>(mode: GitBackend | undefined,
  desktopGit: () => string | undefined, run: (executable: string, backend: 'system' | 'github') => Promise<T>, whenMissing?: () => T): Promise<T> {
  if (mode === 'builtin') {
    if (whenMissing) return whenMissing();
    throw new Error('上级仓库需要使用外部 Git');
  }
  const missing = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
  if (mode === 'system') {
    try { return await run('git', 'system'); }
    catch (error) { if (!missing(error)) throw error; throw new Error('未找到系统 Git'); }
  }
  const desktop = desktopGit();
  if (mode === 'github') {
    if (!desktop) throw new Error('未找到 GitHub Desktop 的 Git');
    try { return await run(desktop, 'github'); }
    catch (error) { if (!missing(error)) throw error; throw new Error('未找到 GitHub Desktop 的 Git'); }
  }
  if (desktop) {
    try { return await run(desktop, 'github'); }
    catch (error) { if (!missing(error)) throw error; }
  }
  try { return await run('git', 'system'); }
  catch (error) {
    if (whenMissing && missing(error)) return whenMissing();
    if (!missing(error)) throw error;
    throw new Error('未找到可用的外部 Git');
  }
}

export function observeGitProgress(stderr: Readable | null, onProgress?: (event: TransferProgress) => Promise<void>) {
  let tail = '';
  let pending: TransferProgress | undefined;
  let reporting = false;
  let reported = Promise.resolve();
  const report = async () => {
    reporting = true;
    while (pending) {
      const event = pending;
      pending = undefined;
      try { await onProgress?.(event); } catch { /* Progress reporting cannot undo a Git operation. */ }
    }
    reporting = false;
  };
  if (onProgress) stderr?.setEncoding('utf8').on('data', (chunk: string) => {
    const lines = (tail + chunk).split(/[\r\n]/);
    tail = lines.pop()!.slice(-1024);
    for (const line of lines) {
      const match = progressLine.exec(line);
      if (match) pending = { phase: match[1], loaded: Number(match[2]), total: Number(match[3]) };
    }
    if (pending && !reporting) reported = report();
  });
  return () => reported;
}

export function nativeGitTransfer(exec: typeof execFile, executable: string, gitdir: string, workTree: string,
  direction: 'fetch' | 'push', url: string, refspec: string, threads: number, auth: string | undefined,
  environment: NodeJS.ProcessEnv,
  onProgress?: (event: TransferProgress) => Promise<void>, expectedRemote?: ExpectedGitRef): Promise<boolean> {
  const { config, timeout, idleTimeout } = gitTransferLimits(url, 300000);
  const args = ['--git-dir=' + gitdir, '--work-tree=' + workTree, ...config, '-c', 'pack.threads=' + threads,
    direction, '--recurse-submodules=no', ...(direction === 'fetch' ? ['--no-tags', '--refmap='] : []),
    ...(direction === 'push' && expectedRemote ? [`--force-with-lease=${expectedRemote.ref}:${expectedRemote.oid}`] : []),
    '--progress', '--', url, refspec];
  const env = { ...nativeGitEnvironment(environment), GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' };
  if (auth) {
    Object.assign(env, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.' + url + '.extraHeader',
      GIT_CONFIG_VALUE_0: 'Authorization: Basic ' + auth });
  }
  return new Promise((resolve, reject) => {
    const child = exec(executable, args, { windowsHide: true, timeout, env }, error => {
      const timedOut = finishActivity();
      if (!error) void waitForProgress().then(() => resolve(true));
      else reject(timedOut ? new Error(gitTransferIdleError) : error);
    });
    const finishActivity = watchGitTransferActivity(child, idleTimeout);
    const waitForProgress = observeGitProgress(child.stderr, onProgress);
  });
}
