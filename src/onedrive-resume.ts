import type { Request } from './network';
import type { FileSource } from './file-io';
import { hash } from './storage';
import { OneDriveUploadExpiredError, uploadOneDriveSession, validateOneDriveUploadUrl } from './onedrive-upload';

interface ProtectedSessions { getSecret(key: string): string | null; setSecret(key: string, value: string): void | Promise<void> }
interface Target { driveId: string; parent: string; name: string }
interface Session { target: Target; oid: string; size: number; uploadUrl: string; expiresAt: number }
const queues = new WeakMap<object, Map<string, Promise<void>>>();

export class OneDriveResumableUpload {
  private expiredSessions = new WeakMap<OneDriveUploadExpiredError, { key: string; record: string }>();
  constructor(private send: Request, private secrets: ProtectedSessions,
    private create: (parent: string, name: string) => Promise<{ uploadUrl: string; expiresAt: number }>,
    private partLimit?: () => number | undefined) {}

  private async key(target: Target, source: FileSource) {
    if (!target.driveId || !target.parent || !target.name || !/^[a-f0-9]{64}$/.test(source.oid)
      || !Number.isSafeInteger(source.size) || source.size <= 0) throw new Error('OneDrive 上传信息不完整');
    const digest = await hash(new TextEncoder().encode(JSON.stringify([target.driveId, target.parent, target.name, source.oid, source.size])));
    return `eg-od-upload-${digest.slice(0, 51)}`;
  }
  private async exclusive<T>(key: string, action: () => Promise<T>): Promise<T> {
    let active = queues.get(this.secrets);
    if (!active) { active = new Map(); queues.set(this.secrets, active); }
    const previous = active.get(key) ?? Promise.resolve();
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const tail = previous.then(() => pending);
    active.set(key, tail); await previous;
    try {
      return await action();
    } finally {
      release();
      if (active.get(key) === tail) active.delete(key);
    }
  }
  async clearAfterVerified(target: Target, source: FileSource, checkpoint: () => Promise<void>) {
    await checkpoint(); const key = await this.key(target, source);
    await this.exclusive(key, async () => { await checkpoint(); await this.secrets.setSecret(key, ''); });
  }
  async clearAfterExpired(target: Target, source: FileSource, checkpoint: () => Promise<void>, error: OneDriveUploadExpiredError) {
    await checkpoint();
    const key = await this.key(target, source);
    const expired = this.expiredSessions.get(error);
    if (expired?.key !== key) return;
    await this.exclusive(key, async () => {
      await checkpoint();
      if (this.secrets.getSecret(key) === expired.record) await this.secrets.setSecret(key, '');
    });
  }
  private async transfer(key: string, record: string, uploadUrl: string, source: FileSource,
    checkpoint: () => Promise<void>, progress?: (completed: number) => Promise<void>) {
    try {
      return await uploadOneDriveSession(this.send, uploadUrl, source, checkpoint, progress, this.partLimit?.());
    } catch (error) {
      if (error instanceof OneDriveUploadExpiredError) this.expiredSessions.set(error, { key, record });
      throw error;
    }
  }
  async resumePending(target: Target, source: FileSource, checkpoint: () => Promise<void>, progress?: (completed: number) => Promise<void>) {
    const expectedTarget = { ...target }, expectedOid = source.oid, expectedSize = source.size;
    const check = async () => {
      await checkpoint();
      if (target.driveId !== expectedTarget.driveId || target.parent !== expectedTarget.parent || target.name !== expectedTarget.name
        || source.oid !== expectedOid || source.size !== expectedSize) throw new Error('OneDrive 上传目标或文件已变化，请重试');
    };
    await check(); const key = await this.key(expectedTarget, source);
    return this.exclusive(key, async () => {
      await check(); const saved = this.secrets.getSecret(key);
      if (!saved) return false;
      let session: Session;
      try { session = JSON.parse(saved) as Session; } catch { throw new Error('OneDrive 上传记录有误，请检查云端文件'); }
      if (!session || session.target?.driveId !== expectedTarget.driveId || session.target.parent !== expectedTarget.parent
        || session.target.name !== expectedTarget.name || session.oid !== expectedOid || session.size !== expectedSize
        || typeof session.uploadUrl !== 'string' || !Number.isFinite(session.expiresAt)) throw new Error('OneDrive 上传记录有误，请检查云端文件');
      validateOneDriveUploadUrl(session.uploadUrl);
      await this.transfer(key, saved, session.uploadUrl, source, check, progress);
      await check(); await this.secrets.setSecret(key, '');
      return true;
    });
  }
  async upload(target: Target, source: FileSource, checkpoint: () => Promise<void>, progress?: (completed: number) => Promise<void>) {
    const expectedTarget = { ...target }; const expectedOid = source.oid; const expectedSize = source.size;
    const check = async () => {
      await checkpoint();
      if (target.driveId !== expectedTarget.driveId || target.parent !== expectedTarget.parent || target.name !== expectedTarget.name
        || source.oid !== expectedOid || source.size !== expectedSize) throw new Error('OneDrive 上传目标或文件已变化，请重试');
    };
    await check(); const key = await this.key(expectedTarget, source);
    return this.exclusive(key, async () => {
      await check();
      let saved = this.secrets.getSecret(key);
      let session: Session;
      if (saved) {
        try { session = JSON.parse(saved) as Session; } catch { throw new Error('OneDrive 上传记录有误，请检查云端文件'); }
        if (!session || session.target?.driveId !== target.driveId || session.target.parent !== target.parent || session.target.name !== target.name
          || session.oid !== source.oid || session.size !== source.size || typeof session.uploadUrl !== 'string' || !Number.isFinite(session.expiresAt))
          throw new Error('OneDrive 上传记录有误，请检查云端文件');
        validateOneDriveUploadUrl(session.uploadUrl);
      } else {
        const created = await this.create(expectedTarget.parent, expectedTarget.name);
        await check();
        validateOneDriveUploadUrl(created.uploadUrl);
        if (!Number.isFinite(created.expiresAt)) throw new Error('OneDrive 上传记录有误');
        session = { target: expectedTarget, oid: expectedOid, size: expectedSize, ...created };
        saved = JSON.stringify(session);
        await this.secrets.setSecret(key, saved);
        await check();
      }
      const result = await this.transfer(key, saved, session.uploadUrl, source, check, progress);
      await check(); await this.secrets.setSecret(key, '');
      return result;
    });
  }
}
