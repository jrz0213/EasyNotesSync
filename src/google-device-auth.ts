import type { Request } from './network';

export interface GoogleDeviceLogin { clientId: string; deviceCode: string; userCode: string; verificationUrl: string; interval: number; expiresAt: number }
export interface GoogleDeviceTokens { accessToken: string; refreshToken: string; expiresAt: number }
const scope = 'https://www.googleapis.com/auth/drive.file';
const wait = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  signal.throwIfAborted();
  const cancel = () => { clearTimeout(timer); reject(signal.reason); };
  const timer = setTimeout(() => { signal.removeEventListener('abort', cancel); resolve(); }, ms);
  signal.addEventListener('abort', cancel, { once: true });
});

/** Google's device-code flow; credentials are returned only to the caller for protected storage. */
export class GoogleDeviceAuth {
  constructor(private send: Request, private sleep = wait, private now = () => Date.now()) {}
  private async post(endpoint: 'device/code' | 'token', values: Record<string, string>) {
    const response = await this.send(`https://oauth2.googleapis.com/${endpoint}`, 'POST',
      { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, new URLSearchParams(values).toString());
    let data: Record<string, unknown>;
    try { data = JSON.parse(new TextDecoder().decode(response.body)); }
    catch { throw new Error('Google 授权接口返回内容有误'); }
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Google 授权接口返回内容有误');
    if ((response.status < 200 || response.status >= 300) && !data.error) throw new Error(`Google 授权请求失败（${response.status}）`);
    return data;
  }
  async begin(clientId: string): Promise<GoogleDeviceLogin> {
    clientId = clientId.trim();
    if (!/^[A-Za-z0-9_-]+\.apps\.googleusercontent\.com$/.test(clientId)) throw new Error('请填写有效的 Google Client ID');
    const data = await this.post('device/code', { client_id: clientId, scope });
    if (data.error) throw new Error('Google 授权请求失败，请检查应用配置');
    const { device_code, user_code, verification_url, interval, expires_in } = data;
    if (typeof device_code !== 'string' || !device_code || typeof user_code !== 'string' || !user_code
      || typeof verification_url !== 'string' || typeof interval !== 'number' || !Number.isSafeInteger(interval) || interval < 1
      || typeof expires_in !== 'number' || !Number.isSafeInteger(expires_in) || expires_in <= 0
      || !Number.isSafeInteger(this.now() + expires_in * 1000)) throw new Error('Google 登录信息不完整');
    let url: URL; try { url = new URL(verification_url); } catch { throw new Error('Google 登录地址校验失败'); }
    if (url.protocol !== 'https:' || !(url.hostname === 'google.com' || url.hostname.endsWith('.google.com')) || url.port || url.username || url.password || url.hash)
      throw new Error('Google 登录地址校验失败');
    return { clientId, deviceCode: device_code, userCode: user_code, verificationUrl: url.href, interval, expiresAt: this.now() + expires_in * 1000 };
  }
  async finish(login: GoogleDeviceLogin, clientSecret: string, signal: AbortSignal): Promise<GoogleDeviceTokens> {
    if (!clientSecret.trim()) throw new Error('请配置 Google 应用密钥');
    let interval = login.interval;
    while (this.now() < login.expiresAt) {
      signal.throwIfAborted(); await this.sleep(Math.min(interval * 1000, login.expiresAt - this.now(), 2147483647), signal);
      signal.throwIfAborted(); if (this.now() >= login.expiresAt) break;
      let data: Record<string, unknown>;
      try { data = await this.post('token', { client_id: login.clientId, client_secret: clientSecret, device_code: login.deviceCode, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' }); }
      catch (error) {
        signal.throwIfAborted();
        if (/UnknownHostException|Unable to resolve host|ENOTFOUND|EAI_AGAIN|network request failed|failed to fetch/i.test(String(error))) continue;
        throw new Error('Google 授权请求失败，请重试');
      }
      signal.throwIfAborted();
      if (data.error === 'authorization_pending') continue;
      if (data.error === 'slow_down') { interval += 5; continue; }
      if (data.error === 'access_denied') throw new Error('已取消 Google 授权');
      if (data.error === 'expired_token') throw new Error('Google 登录码已过期，请重新登录');
      if (data.error) throw new Error('Google 授权失败，请检查应用配置');
      if (typeof data.access_token !== 'string' || !data.access_token || typeof data.refresh_token !== 'string' || !data.refresh_token
        || typeof data.expires_in !== 'number' || !Number.isSafeInteger(data.expires_in) || data.expires_in <= 0
        || !Number.isSafeInteger(this.now() + data.expires_in * 1000)
        || typeof data.scope !== 'string' || !data.scope.split(/\s+/).includes(scope)) throw new Error('Google 授权结果不完整');
      return { accessToken: data.access_token, refreshToken: data.refresh_token, expiresAt: this.now() + data.expires_in * 1000 };
    }
    throw new Error('Google 登录码已过期，请重新登录');
  }
}
