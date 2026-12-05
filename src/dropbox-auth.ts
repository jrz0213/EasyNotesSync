import type { Request } from './network';

export interface DropboxLogin { appKey: string; verifier: string; url: string }
export interface DropboxTokens { accessToken: string; refreshToken: string; accountId: string; expiresAt: number }
const base64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/** Public-client PKCE flow: the browser presents a one-time code for the user to paste. */
export class DropboxAuth {
  constructor(private send: Request, private now = () => Date.now()) {}
  async begin(appKey: string): Promise<DropboxLogin> {
    appKey = appKey.trim();
    if (!/^[a-z0-9_-]{8,128}$/i.test(appKey)) throw new Error('请填写有效的 Dropbox App Key');
    const verifier = base64url(crypto.getRandomValues(new Uint8Array(48)));
    const challenge = base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
    const url = new URL('https://www.dropbox.com/oauth2/authorize');
    url.search = new URLSearchParams({ client_id: appKey, response_type: 'code', token_access_type: 'offline', code_challenge_method: 'S256', code_challenge: challenge }).toString();
    return { appKey, verifier, url: url.href };
  }
  async finish(login: DropboxLogin, code: string, signal: AbortSignal): Promise<DropboxTokens> {
    signal.throwIfAborted(); code = code.trim();
    if (!code || code.length > 4096 || /\s/.test(code)) throw new Error('请填写有效的 Dropbox 授权码');
    if (!/^[a-z0-9_-]{8,128}$/i.test(login.appKey) || !/^[A-Za-z0-9_-]{43,128}$/.test(login.verifier)) throw new Error('Dropbox 登录已失效，请重新登录');
    let response;
    try {
      response = await this.send('https://api.dropboxapi.com/oauth2/token', 'POST',
        { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        new URLSearchParams({ code, grant_type: 'authorization_code', client_id: login.appKey, code_verifier: login.verifier }).toString());
    } catch { signal.throwIfAborted(); throw new Error('Dropbox 授权请求失败，请重试'); }
    signal.throwIfAborted();
    if (response.status < 200 || response.status >= 300) throw new Error(`Dropbox 授权失败（${response.status}），请重新登录`);
    let data: Record<string, unknown>;
    try { data = JSON.parse(new TextDecoder().decode(response.body)); } catch { throw new Error('Dropbox 授权结果有误'); }
    if (!data || typeof data !== 'object' || Array.isArray(data) || typeof data.access_token !== 'string' || !data.access_token
      || typeof data.refresh_token !== 'string' || !data.refresh_token || typeof data.account_id !== 'string' || !data.account_id
      || typeof data.expires_in !== 'number' || !Number.isSafeInteger(data.expires_in) || data.expires_in <= 0
      || !Number.isSafeInteger(this.now() + data.expires_in * 1000)) throw new Error('Dropbox 授权结果不完整');
    return { accessToken: data.access_token, refreshToken: data.refresh_token, accountId: data.account_id, expiresAt: this.now() + data.expires_in * 1000 };
  }
  async refresh(appKey: string, current: DropboxTokens, signal: AbortSignal): Promise<DropboxTokens> {
    signal.throwIfAborted();
    if (!/^[a-z0-9_-]{8,128}$/i.test(appKey) || !current.refreshToken || !current.accountId) throw new Error('Dropbox 连接信息不完整');
    let response;
    try {
      response = await this.send('https://api.dropboxapi.com/oauth2/token', 'POST',
        { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        new URLSearchParams({ grant_type: 'refresh_token', refresh_token: current.refreshToken, client_id: appKey }).toString());
    } catch { signal.throwIfAborted(); throw new Error('Dropbox 授权刷新失败，请重试'); }
    signal.throwIfAborted();
    if (response.status < 200 || response.status >= 300) throw new Error(`Dropbox 授权刷新失败（${response.status}）`);
    let data: Record<string, unknown>;
    try { data = JSON.parse(new TextDecoder().decode(response.body)); } catch { throw new Error('Dropbox 授权结果有误'); }
    if (!data || typeof data !== 'object' || Array.isArray(data) || typeof data.access_token !== 'string' || !data.access_token
      || typeof data.expires_in !== 'number' || !Number.isSafeInteger(data.expires_in) || data.expires_in <= 0
      || !Number.isSafeInteger(this.now() + data.expires_in * 1000)) throw new Error('Dropbox 授权结果不完整');
    return { ...current, accessToken: data.access_token, expiresAt: this.now() + data.expires_in * 1000 };
  }
}
