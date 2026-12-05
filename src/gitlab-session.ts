import type { GitLabDeviceAuth, GitLabDeviceToken } from './gitlab-auth';

/** Stored only in the device's secret storage, never in exported settings. */
export interface GitLabSessionData extends GitLabDeviceToken { clientId: string; refreshPending?: boolean }

function same(a: GitLabSessionData | null, b: GitLabSessionData) {
  return !!a && a.clientId === b.clientId && a.accessToken === b.accessToken && a.refreshToken === b.refreshToken
    && a.expiresAt === b.expiresAt && !!a.refreshPending === !!b.refreshPending;
}

/** The save callback must compare the expected record atomically before writing. */
export class GitLabSession {
  private refreshing?: Promise<string>;
  constructor(private auth: Pick<GitLabDeviceAuth, 'refresh'>, private read: () => GitLabSessionData | null,
    private save: (next: GitLabSessionData, expected: GitLabSessionData) => Promise<void>, private now = () => Date.now()) {}

  async token(): Promise<string> {
    if (this.refreshing) return this.refreshing;
    const current = this.read();
    if (!current || current.refreshPending) throw new Error('GitLab 登录状态不完整，请重新登录');
    if (current.expiresAt > this.now() + 60000) return current.accessToken;
    if (!current.refreshToken) throw new Error('GitLab 登录已过期，请重新登录');
    const before = { ...current };
    const task = (async () => {
      // The server may rotate a token even if its response is lost. Record that
      // uncertainty first so retries cannot silently reuse a revoked credential.
      const pending = { ...before, refreshPending: true };
      await this.save(pending, before);
      if (!same(this.read(), pending)) throw new Error('GitLab 连接已变化，请重新登录');
      const rotated = await this.auth.refresh(before.clientId, before.refreshToken!);
      if (!same(this.read(), pending)) throw new Error('GitLab 连接已变化，请重新登录');
      const next = { ...rotated, clientId: before.clientId };
      await this.save(next, pending);
      if (!same(this.read(), next)) throw new Error('GitLab 连接已变化，请重新登录');
      return next.accessToken;
    })();
    this.refreshing = task;
    try { return await task; } finally { if (this.refreshing === task) this.refreshing = undefined; }
  }
}
