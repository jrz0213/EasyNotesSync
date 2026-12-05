import type * as Fs from 'node:fs';
import type * as Path from 'node:path';
import { safePath } from './storage';

async function inside(root: string, fs: typeof Fs, path: typeof Path, relative: string) {
  if (!relative || safePath(relative) !== relative) throw new Error('附件安装路径无效');
  const base = await fs.promises.realpath(root);
  const absolute = path.resolve(base, ...relative.split('/'));
  const parent = await fs.promises.realpath(path.dirname(absolute));
  const child = path.relative(base, parent);
  if (child === '..' || child.startsWith(`..${path.sep}`) || path.isAbsolute(child)) throw new Error('附件安装路径超出笔记库');
  return path.join(parent, path.basename(absolute));
}

export function desktopRemoveEmptyDirectory(root: string, fs: typeof Fs, path: typeof Path) {
  return async (relative: string) => fs.promises.rmdir(await inside(root, fs, path, relative));
}

export function desktopReadRange(root: string, fs: typeof Fs, path: typeof Path) {
  return async (relative: string, start: number, end: number) => {
    const absolute = await inside(root, fs, path, relative);
    if ((await fs.promises.lstat(absolute)).isSymbolicLink()) throw new Error('无法读取符号链接');
    const file = await fs.promises.open(absolute, 'r');
    try {
      const bytes = new Uint8Array(end - start);
      let offset = 0;
      while (offset < bytes.length) {
        const result = await file.read(bytes, offset, bytes.length - offset, start + offset);
        if (!result.bytesRead) throw new Error('Git 对象文件读取不完整');
        offset += result.bytesRead;
      }
      return bytes;
    } finally { await file.close(); }
  };
}

/** Create the target without replacing an existing file; both paths must stay in the vault. */
export function desktopAtomicInstall(root: string, fs: typeof Fs, path: typeof Path) {
  const resolve = async (source: string, destination: string) => {
    if (!source || !destination || safePath(source) !== source || safePath(destination) !== destination) throw new Error('附件安装路径无效');
    const from = await inside(root, fs, path, source);
    const to = await inside(root, fs, path, destination);
    const stat = await fs.promises.lstat(from);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('附件暂存文件无效');
    return { from, to, stat };
  };
  const link = async (from: string, to: string) => {
    try { await fs.promises.link(from, to); }
    catch (error) {
      if (['EXDEV', 'ENOTSUP', 'EOPNOTSUPP', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) {
        throw new Error('当前文件系统不支持安全安装附件，文件已保留，请更换位置后重试');
      }
      throw error;
    }
  };
  const install = async (source: string, destination: string) => {
    const { from, to } = await resolve(source, destination);
    await link(from, to);
  };
  install.preflight = async (source: string, destination: string) => {
    const { to, stat } = await resolve(source, destination);
    const parent = path.dirname(to);
    if (stat.dev !== (await fs.promises.stat(parent)).dev) throw new Error('目标与暂存文件不在同一文件系统，原文件未移动');
    const name = `.easy-github-probe-${crypto.randomUUID()}`;
    const probe = path.join(parent, name); const linked = `${probe}.link`;
    let created = false; let linkedCreated = false;
    try {
      const handle = await fs.promises.open(probe, 'wx'); created = true; await handle.close();
      await link(probe, linked); linkedCreated = true;
    } finally {
      if (linkedCreated) await fs.promises.unlink(linked);
      if (created) await fs.promises.unlink(probe);
    }
  };
  return install;
}
