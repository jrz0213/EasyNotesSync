import type { Request } from './network';
import type { FileSource } from './file-io';
import { hash } from './storage';
import { DropboxSessionNotFound, uploadDropboxSession, type DropboxUploadSession } from './dropbox-upload';

interface ProtectedSessions { getSecret(key: string): string | null; setSecret(key: string, value: string): void | Promise<void> }
interface Target { accountId: string; path: string }
const queues = new WeakMap<object, Map<string, Promise<void>>>();

export class DropboxResumableUpload {
  constructor(private send: Request, private secrets: ProtectedSessions) {}
  private async key(target: Target, source: FileSource) {
    if (!target.accountId || !target.path || !/^[a-f0-9]{64}$/.test(source.oid) || !Number.isSafeInteger(source.size) || source.size < 0)
      throw new Error('Dropbox 上传信息不完整');
    const digest = await hash(new TextEncoder().encode(JSON.stringify([target.accountId, target.path, source.oid, source.size])));
    return `eg-db-upload-${digest.slice(0, 51)}`;
  }
  private async exclusive<T>(key: string, action: () => Promise<T>): Promise<T> {
    let active = queues.get(this.secrets); if (!active) { active = new Map(); queues.set(this.secrets, active); }
    const previous = active.get(key) ?? Promise.resolve(); let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; }); const tail = previous.then(() => pending);
    active.set(key, tail); await previous;
    try { return await action(); } finally { release(); if (active.get(key) === tail) active.delete(key); }
  }
  async clearAfterVerified(target: Target, source: FileSource, checkpoint: () => Promise<void>) {
    const expected = { ...target }, oid = source.oid, size = source.size;
    const check = async () => {
      await checkpoint();
      if (target.accountId !== expected.accountId || target.path !== expected.path || source.oid !== oid || source.size !== size)
        throw new Error('Dropbox 上传目标或文件已变化，请重试');
    };
    await check(); const key = await this.key(expected, source);
    await this.exclusive(key, async () => { await check(); await this.secrets.setSecret(key, ''); });
  }
  async upload(target: Target, token: string, source: FileSource, checkpoint: () => Promise<void>, progress?: (completed: number) => Promise<void>) {
    const expected = { ...target }, oid = source.oid, size = source.size;
    const check = async () => {
      await checkpoint();
      if (target.accountId !== expected.accountId || target.path !== expected.path || source.oid !== oid || source.size !== size)
        throw new Error('Dropbox 上传目标或文件已变化，请重试');
    };
    await check(); const key = await this.key(expected, source);
    return this.exclusive(key, async () => {
      await check(); const saved = this.secrets.getSecret(key); let session: DropboxUploadSession | undefined;
      if (saved) {
        try { session = JSON.parse(saved) as DropboxUploadSession; } catch { throw new Error('Dropbox 上传记录有误，请检查云端文件'); }
        if (!session || session.path !== expected.path || session.oid !== oid || session.size !== size || typeof session.id !== 'string'
          || !session.id || !Number.isSafeInteger(session.offset) || session.offset < 0 || session.offset > size)
          throw new Error('Dropbox 上传记录有误，请检查云端文件');
      }
      const persist = async (next: DropboxUploadSession) => {
        await check(); await this.secrets.setSecret(key, JSON.stringify(next)); await check();
      };
      try { return await uploadDropboxSession(this.send, token, expected.path, source, check, persist, progress, session); }
      catch (error) {
        if (error instanceof DropboxSessionNotFound) {
          await check();
          await this.secrets.setSecret(key, '');
        }
        throw error;
      }
    });
  }
}
