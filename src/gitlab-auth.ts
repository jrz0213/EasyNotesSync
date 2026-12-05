import type { Request } from './network';

export interface GitLabDeviceLogin {
  clientId: string; deviceCode: string; userCode: string; verificationUri: string; interval: number; expiresAt: number;
}
export interface GitLabDeviceToken { accessToken: string; refreshToken?: string; expiresAt: number }

function wait(milliseconds: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    const cancel = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', cancel); resolve(); }, milliseconds);
    signal.addEventListener('abort', cancel, { once: true });
  });
}

/** Public-client device authorization; never accepts arbitrary server URLs. */
export class GitLabDeviceAuth {
  constructor(private send: Request, private sleep = wait, private now = () => Date.now()) {}

  private async request(path: '/oauth/authorize_device' | '/oauth/token', fields: Record<string, string>) {
    const response = await this.send(`https://gitlab.com${path}`, 'POST',
      { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, new URLSearchParams(fields).toString());
    let data: unknown;
    try { data = JSON.parse(new TextDecoder().decode(response.body)); } catch { throw new Error('GitLab 授权接口返回内容有误'); }
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('GitLab 授权接口返回内容有误');
    const result = data as Record<string, unknown>;
    if ((response.status < 200 || response.status >= 300) && typeof result.error !== 'string') throw new Error('GitLab 授权请求失败，请重试');
    return result;
  }

  async begin(value: string): Promise<GitLabDeviceLogin> {
    const clientId = value.trim();
    if (!clientId || clientId.length > 256 || /\s/.test(clientId)) throw new Error('请填写有效的 GitLab 应用 ID');
    const data = await this.request('/oauth/authorize_device', { client_id: clientId, scope: 'read_repository write_repository' });
    if (data.error) throw new Error('GitLab 无法开始授权，请检查应用 ID 和设备授权设置');
    if (typeof data.device_code !== 'string' || !data.device_code || typeof data.user_code !== 'string' || !data.user_code
      || typeof data.verification_uri !== 'string' || !Number.isSafeInteger(data.interval) || (data.interval as number) < 1
      || !Number.isSafeInteger(data.expires_in) || (data.expires_in as number) <= 0
      || !Number.isSafeInteger(this.now() + (data.expires_in as number) * 1000)) throw new Error('GitLab 登录信息不完整');
    let url: URL;
    try { url = new URL(data.verification_uri); } catch { throw new Error('GitLab 登录地址校验失败'); }
    if (url.origin !== 'https://gitlab.com' || url.pathname !== '/oauth/device' || url.username || url.password || url.search || url.hash)
      throw new Error('GitLab 登录地址校验失败');
    return { clientId, deviceCode: data.device_code, userCode: data.user_code, verificationUri: url.toString(),
      interval: data.interval as number, expiresAt: this.now() + (data.expires_in as number) * 1000 };
  }

  private parseToken(data: Record<string, unknown>): GitLabDeviceToken {
    // OAuth may omit scope when it is unchanged; when present, check that
    // the returned token can push rather than accepting a read-only login.
    if (data.scope !== undefined && (typeof data.scope !== 'string' || !data.scope.split(/\s+/).includes('write_repository')))
      throw new Error('GitLab 授权缺少仓库写入权限，请重新授权');
    if (typeof data.access_token !== 'string' || !data.access_token
      || data.token_type !== undefined && (typeof data.token_type !== 'string' || data.token_type.toLowerCase() !== 'bearer')
      || data.refresh_token !== undefined && (typeof data.refresh_token !== 'string' || !data.refresh_token)
      || !Number.isSafeInteger(data.expires_in) || (data.expires_in as number) <= 0
      || !Number.isSafeInteger(this.now() + (data.expires_in as number) * 1000)) throw new Error('GitLab 授权结果不完整');
    return { accessToken: data.access_token, ...(typeof data.refresh_token === 'string' ? { refreshToken: data.refresh_token } : {}),
      expiresAt: this.now() + (data.expires_in as number) * 1000 };
  }

  async refresh(clientId: string, refreshToken: string): Promise<GitLabDeviceToken> {
    if (!clientId.trim() || !refreshToken) throw new Error('GitLab 登录已过期，请重新登录');
    const data = await this.request('/oauth/token', { client_id: clientId.trim(), refresh_token: refreshToken, grant_type: 'refresh_token' });
    if (data.error) throw new Error('GitLab 登录刷新失败，请重新登录');
    const token = this.parseToken(data);
    // Rotation invalidates the previous refresh token. Never retain it as a fallback.
    if (!token.refreshToken) throw new Error('GitLab 登录刷新失败，请重新登录');
    return token;
  }

  async finish(login: GitLabDeviceLogin, signal: AbortSignal): Promise<GitLabDeviceToken> {
    let interval = login.interval;
    while (this.now() < login.expiresAt) {
      signal.throwIfAborted(); await this.sleep(Math.min(interval * 1000, login.expiresAt - this.now(), 2147483647), signal); signal.throwIfAborted();
      if (this.now() >= login.expiresAt) break;
      const data = await this.request('/oauth/token', { client_id: login.clientId, device_code: login.deviceCode,
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code' });
      signal.throwIfAborted();
      if (data.error === 'authorization_pending') continue;
      if (data.error === 'slow_down') { interval += 5; continue; }
      if (data.error === 'expired_token') break;
      if (data.error) throw new Error('GitLab 授权已取消或失败，请重新登录');
      return this.parseToken(data);
    }
    throw new Error('GitLab 登录码已过期，请重新登录');
  }
}
