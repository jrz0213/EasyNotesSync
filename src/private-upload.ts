import createHash from 'sha.js';
import { FILE_CHUNK, type FileSource } from './file-io';

const uploadPrefix = 'easy-github-upload-';
const uploadName = /^easy-github-upload-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Only reclaim our own files when their cross-window lock is not held. */
async function reclaimUploads(directory: FileSystemDirectoryHandle, locks?: LockManager) {
  if (!locks) return;
  const entryDirectory = directory as FileSystemDirectoryHandle & { entries?: () => AsyncIterableIterator<[string, FileSystemHandle]> };
  if (!entryDirectory.entries) return;
  const entries = entryDirectory.entries();
  for await (const [name, handle] of entries) {
    if (handle.kind !== 'file' || !uploadName.test(name)) continue;
    await locks.request(name, { ifAvailable: true }, async lock => {
      if (lock) await directory.removeEntry(name).catch(error => { if ((error as { name?: string }).name !== 'NotFoundError') throw error; });
    });
  }
}

async function holdUploadLock(name: string, locks?: LockManager): Promise<() => Promise<void>> {
  if (!locks) return async () => {};
  let release!: () => void; let acquired!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const ready = new Promise<void>(resolve => { acquired = resolve; });
  const task = locks.request(name, async () => { acquired(); await held; });
  await Promise.race([ready, task.then(() => { throw new Error('无法锁定临时附件'); })]);
  return async () => { release(); await task; };
}

/** Create an app-private copy whose bytes cannot change with the selected file. */
export async function privateUploadSnapshot(selected: Blob | FileSource, oid: string, checkpoint: () => Promise<void>,
  storage: Pick<StorageManager, 'getDirectory' | 'estimate'> = navigator.storage,
  locks: LockManager | undefined = globalThis.navigator?.locks,
  progress: (completed: number) => Promise<void> = async () => {}) {
  if (!storage?.getDirectory) throw new Error('当前设备缺少安全的临时文件空间，请使用电脑端上传');
  const directory = await storage.getDirectory();
  await reclaimUploads(directory, locks);
  const estimate = await storage.estimate?.();
  if (estimate?.quota !== undefined && estimate.usage !== undefined && estimate.quota - estimate.usage < selected.size) {
    throw new Error('临时空间不足，请释放空间或使用电脑端上传');
  }
  const name = `${uploadPrefix}${crypto.randomUUID()}`;
  const unlock = await holdUploadLock(name, locks);
  let writer: FileSystemWritableFileStream | undefined;
  let created = false; let cleaned = false;
  const cleanup = async () => {
    if (cleaned) return; cleaned = true;
    try { if (created) await directory.removeEntry(name); } finally { await unlock(); }
  };
  try {
    const handle = await directory.getFileHandle(name, { create: true }); created = true;
    writer = await handle.createWritable();
    const digest = createHash('sha256');
    for (let start = 0; start < selected.size; start += FILE_CHUNK) {
      await checkpoint();
      const end = Math.min(selected.size, start + FILE_CHUNK);
      const bytes = 'read' in selected ? await selected.read(start, end) : new Uint8Array(await selected.slice(start, end).arrayBuffer());
      if (bytes.length !== Math.min(FILE_CHUNK, selected.size - start)) throw new Error('附件读取长度不一致');
      digest.update(bytes); await writer.write(new Uint8Array(bytes));
      await progress(start + bytes.length);
    }
    if (digest.digest('hex') !== oid) throw new Error('附件内容与待上传版本不同，请重新同步');
    await writer.close(); writer = undefined;
    const file = await handle.getFile();
    if (file.size !== selected.size) throw new Error('临时副本大小不一致，请重试');
    return { file, cleanup };
  } catch (error) {
    await writer?.abort().catch(() => {});
    await cleanup().catch(() => {});
    if ((error as { name?: string }).name === 'QuotaExceededError') throw new Error('临时空间不足，请释放空间或使用电脑端上传');
    throw error;
  }
}
