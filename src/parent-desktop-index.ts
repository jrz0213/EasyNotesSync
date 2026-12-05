import type * as Fs from 'node:fs';
import type * as Path from 'node:path';
import { hash } from './storage';
import type { SharedIndex } from './parent-publication';

/** Coordinate index replacement with native Git's exclusive index.lock. */
export class DesktopSharedIndex implements SharedIndex {
  private index: string;
  private lock: string;
  constructor(root: string, private fs: typeof Fs, path: typeof Path, readonly head: () => Promise<string | null>, gitDirectory = path.join(root, '.git')) {
    if (!path.isAbsolute(gitDirectory)) throw new Error('Git 目录路径无效');
    this.index = path.join(gitDirectory, 'index');
    this.lock = `${this.index}.lock`;
  }
  async read() {
    try { return new Uint8Array(await this.fs.promises.readFile(this.index)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  }
  async replace(expectedHead: string, expectedHash: string | null, contents: Uint8Array) {
    let handle: Fs.promises.FileHandle;
    try { handle = await this.fs.promises.open(this.lock, 'wx'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('Git 正被其他操作使用，请稍后重试（.git/index.lock）');
      throw error;
    }
    let owner: Fs.Stats | undefined;
    let closed = false; let installed = false;
    try {
      owner = await handle.stat();
      const previous = await this.read();
      if (await this.head() !== expectedHead || (previous ? await hash(previous) : null) !== expectedHash) return false;
      await handle.writeFile(contents); await handle.sync(); await handle.close(); closed = true;
      if (await this.head() !== expectedHead) return false;
      await this.fs.promises.rename(this.lock, this.index); installed = true;
      return true;
    } finally {
      if (!closed) await handle.close();
      if (!installed) {
        try {
          const current = await this.fs.promises.stat(this.lock);
          if (owner && current.dev === owner.dev && current.ino === owner.ino) await this.fs.promises.unlink(this.lock);
        } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      }
    }
  }
}
