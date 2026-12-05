import type { Request } from './network';
import { OneDriveUploadConflictError, validateOneDriveUploadUrl } from './onedrive-upload';
import { validateOneDriveDownloadUrl } from './onedrive-download';

export interface OneDriveAuth {
  clientId: string; accessToken: string; refreshToken: string; expiresAt: number;
  driveId: string; accountName: string;
}
export interface OneDriveLogin {
  clientId: string; deviceCode: string; userCode: string; verificationUri: string;
  interval: number; expiresAt: number;
}
export interface OneDriveEntry { id: string; name: string; directory: boolean; size: number; etag: string }
interface TokenResponse { access_token: string; refresh_token?: string; expires_in: number; error?: string; error_description?: string }
type DirectoryRequest = <T>(operation: () => Promise<T>) => Promise<T>;
const AUTHORITY = 'https://login.microsoftonline.com/common/oauth2/v2.0';
const SCOPE = 'offline_access https://graph.microsoft.com/Files.ReadWrite';
function wait(milliseconds: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    const cancel = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', cancel); resolve(); }, milliseconds);
    signal.addEventListener('abort', cancel, { once: true });
  });
}
export class OneDrive {
  private refreshing?: Promise<OneDriveAuth>;
  private lastRefresh?: { before: OneDriveAuth; after: OneDriveAuth };
  constructor(private send: Request, private readAuth: () => OneDriveAuth | null, private saveAuth: (auth: OneDriveAuth, signal?: AbortSignal, expected?: OneDriveAuth) => Promise<void>,
    private sleep = wait, private now = () => Date.now()) {}
  private async oauth(endpoint: 'devicecode' | 'token', parameters: Record<string, string>) {
    const response = await this.send(`${AUTHORITY}/${endpoint}`, 'POST', { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      new URLSearchParams(parameters).toString());
    let data: Record<string, unknown>;
    try { data = JSON.parse(new TextDecoder().decode(response.body)); }
    catch { throw new Error('微软授权接口返回内容有误'); }
    if (!data || typeof data !== 'object') throw new Error('微软授权接口返回内容有误');
    if ((response.status < 200 || response.status >= 300) && !data.error) throw new Error(`微软授权请求失败（${response.status}）`);
    return data;
  }
  private failure(data: Record<string, unknown>) {
    if (data.error === 'authorization_declined' || data.error === 'access_denied') return new Error('已取消微软授权');
    if (data.error === 'expired_token') return new Error('登录码已过期，请重新登录');
    if (data.error === 'invalid_client' || data.error === 'unauthorized_client') return new Error('请检查 Client ID、应用账号类型和公共客户端流设置');
    const code = String(data.error_description ?? '').match(/AADSTS\d+/)?.[0];
    return new Error(`OneDrive 授权失败${code ? `（${code}）` : ''}，请重新登录`);
  }
  async begin(clientId: string): Promise<OneDriveLogin> {
    clientId = clientId.trim();
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(clientId)) throw new Error('请填写有效的 Microsoft 应用 Client ID');
    const data = await this.oauth('devicecode', { client_id: clientId, scope: SCOPE });
    if (data.error) throw this.failure(data);
    const { device_code, user_code, verification_uri, interval = 5, expires_in } = data;
    if (typeof device_code !== 'string' || !device_code || typeof user_code !== 'string' || !user_code || typeof verification_uri !== 'string'
      || typeof interval !== 'number' || !Number.isSafeInteger(interval) || interval < 1
      || typeof expires_in !== 'number' || !Number.isSafeInteger(expires_in) || expires_in <= 0
      || !Number.isSafeInteger(this.now() + expires_in * 1000)) throw new Error('微软登录信息不完整');
    const url = new URL(verification_uri);
    const knownOrigin = ['https://microsoft.com', 'https://www.microsoft.com', 'https://login.microsoftonline.com'].includes(url.origin);
    const deviceEndpoint = url.origin === 'https://login.microsoft.com' && url.pathname === '/device';
    if (url.username || url.password || (!knownOrigin && !deviceEndpoint)) throw new Error('微软登录地址校验失败');
    return { clientId, deviceCode: device_code, userCode: user_code, verificationUri: url.toString(), interval, expiresAt: this.now() + expires_in * 1000 };
  }
  private async drive(accessToken: string) {
    const response = await this.send('https://graph.microsoft.com/v1.0/me/drive?$select=id,name,driveType,owner', 'GET', { Authorization: `Bearer ${accessToken}` });
    if (response.status < 200 || response.status >= 300) throw Object.assign(new Error(`OneDrive 账号读取失败（${response.status}），请确认账号已开通网盘`), { status: response.status });
    let data: { id?: string; name?: string; owner?: { user?: { displayName?: string } } };
    try { data = JSON.parse(new TextDecoder().decode(response.body)); } catch { throw new Error('OneDrive 账号信息有误'); }
    if (!data || typeof data.id !== 'string' || !data.id) throw new Error('OneDrive 账号信息不完整');
    return { driveId: data.id, accountName: data.owner?.user?.displayName || data.name || 'OneDrive' };
  }
  async finish(login: OneDriveLogin, signal: AbortSignal): Promise<void> {
    let interval = login.interval;
    while (this.now() < login.expiresAt) {
      signal.throwIfAborted(); await this.sleep(Math.min(interval * 1000, login.expiresAt - this.now(), 2147483647), signal); signal.throwIfAborted();
      if (this.now() >= login.expiresAt) break;
      let data: Record<string, unknown>;
      try {
        data = await this.oauth('token', { client_id: login.clientId, device_code: login.deviceCode, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' });
      } catch (error) {
        signal.throwIfAborted();
        if (/UnknownHostException|Unable to resolve host|ENOTFOUND|EAI_AGAIN|network request failed|failed to fetch/i.test(String(error))) continue;
        throw error;
      }
      signal.throwIfAborted();
      if (data.error === 'authorization_pending') continue;
      if (data.error === 'slow_down') { interval += 5; continue; }
      if (data.error) throw this.failure(data);
      const token = data as unknown as TokenResponse;
      if (typeof token.access_token !== 'string' || !token.access_token || typeof token.refresh_token !== 'string' || !token.refresh_token
        || !Number.isSafeInteger(token.expires_in) || token.expires_in <= 0 || !Number.isSafeInteger(this.now() + token.expires_in * 1000)) throw new Error('微软授权结果不完整');
      const drive = await this.drive(token.access_token); signal.throwIfAborted();
      await this.saveAuth({ clientId: login.clientId, accessToken: token.access_token, refreshToken: token.refresh_token,
        expiresAt: this.now() + token.expires_in * 1000, ...drive }, signal);
      signal.throwIfAborted();
      return;
    }
    throw new Error('登录码已过期，请重新登录');
  }
  async checkConnection() {
    let auth = this.readAuth(); if (!auth) throw new Error('请先登录 OneDrive');
    auth = { ...auth };
    if (auth.expiresAt <= this.now() + 60000) auth = await this.refresh();
    const verify = async (current: OneDriveAuth) => {
      const result = await this.drive(current.accessToken);
      const saved = this.readAuth();
      if (!saved || saved.clientId !== current.clientId || saved.driveId !== current.driveId || saved.accessToken !== current.accessToken) throw new Error('OneDrive 连接已变化，请重新检查');
      if (result.driveId !== current.driveId) throw new Error('OneDrive 账号与已保存的连接不一致，请重新登录');
      return result;
    };
    try { return await verify(auth); }
    catch (error) {
      if ((error as { status?: number }).status !== 401) throw error;
      const current = this.readAuth();
      const refreshed = this.lastRefresh;
      if (current && refreshed && refreshed.before.clientId === auth.clientId && refreshed.before.driveId === auth.driveId
        && refreshed.before.accessToken === auth.accessToken && refreshed.before.refreshToken === auth.refreshToken
        && refreshed.after.clientId === current.clientId && refreshed.after.driveId === current.driveId
        && refreshed.after.accessToken === current.accessToken && refreshed.after.refreshToken === current.refreshToken)
        return verify(current);
      if (!current || current.clientId !== auth.clientId || current.driveId !== auth.driveId || current.refreshToken !== auth.refreshToken || current.accessToken !== auth.accessToken)
        throw new Error('OneDrive 连接已变化，请重新检查');
      return verify(await this.refresh());
    }
  }
  async getDownloadLink(id: string) {
    if (!id || id.length > 512) throw new Error('OneDrive 文件编号有误');
    let auth = this.readAuth(); if (!auth) throw new Error('请先登录 OneDrive');
    const original = { ...auth };
    const verify = () => {
      const current = this.readAuth();
      if (!current || current.clientId !== original.clientId || current.driveId !== original.driveId) throw new Error('OneDrive 连接已变化，请重试');
      return current;
    };
    if (auth.expiresAt <= this.now() + 60000) { auth = await this.refresh(); verify(); }
    const url = `https://graph.microsoft.com/v1.0/me/drive/items/${encodeURIComponent(id)}`;
    let response = await this.send(url, 'GET', { Authorization: `Bearer ${auth.accessToken}` });
    let current = verify();
    if (response.status === 401) {
      auth = current.accessToken === auth.accessToken && current.refreshToken === auth.refreshToken ? await this.refresh() : current;
      current = verify();
      if (auth.accessToken !== current.accessToken) throw new Error('OneDrive 连接已变化，请重试');
      response = await this.send(url, 'GET', { Authorization: `Bearer ${auth.accessToken}` }); verify();
    }
    if (response.status < 200 || response.status >= 300) throw new Error(`OneDrive 文件信息读取失败（${response.status}）`);
    let data: { id?: unknown; size?: unknown; eTag?: unknown; file?: unknown; '@microsoft.graph.downloadUrl'?: unknown };
    try { data = JSON.parse(new TextDecoder().decode(response.body)); } catch { throw new Error('OneDrive 文件信息有误'); }
    if (!data || data.id !== id || typeof data.size !== 'number' || !Number.isSafeInteger(data.size) || data.size < 0
      || typeof data.eTag !== 'string' || !data.eTag || !data.file || typeof data.file !== 'object' || Array.isArray(data.file)
      || (data.size > 0 && typeof data['@microsoft.graph.downloadUrl'] !== 'string')) throw new Error('OneDrive 文件信息不完整');
    const raw = data['@microsoft.graph.downloadUrl'];
    const address = typeof raw === 'string' && raw ? validateOneDriveDownloadUrl(raw).href : '';
    if (data.size > 0 && !address) throw new Error('OneDrive 文件信息不完整');
    return { url: address, size: data.size, etag: data.eTag };
  }
  /** Experimental until no-overwrite behavior is verified on both OneDrive account types. */
  async createEmptyFile(parent: string, name: string) {
    return this.createSmallFile(parent, name, new Uint8Array());
  }
  async createSmallFile(parent: string, name: string, bytes: Uint8Array) {
    if (bytes.length >= 4_000_000) throw new Error('OneDrive 直传文件过大');
    if (!parent || parent.length > 512 || !name || name === '.' || name === '..' || /[\\/:*?"<>|]/.test(name) || name.endsWith('.'))
      throw new Error('OneDrive 文件名或目录有误');
    let auth = this.readAuth(); if (!auth) throw new Error('请先登录 OneDrive');
    const original = { ...auth };
    const verify = () => {
      const current = this.readAuth();
      if (!current || current.clientId !== original.clientId || current.driveId !== original.driveId) throw new Error('OneDrive 连接已变化，请检查云端结果');
    };
    if (auth.expiresAt <= this.now() + 60000) { auth = await this.refresh(); verify(); }
    const location = parent === 'root' ? 'root' : `items/${encodeURIComponent(parent)}`;
    const url = `https://graph.microsoft.com/v1.0/me/drive/${location}:/${encodeURIComponent(name)}:/content?%40microsoft.graph.conflictBehavior=fail`;
    verify(); let response;
    try { response = await this.send(url, 'PUT', { Authorization: `Bearer ${auth.accessToken}`, 'Content-Type': 'application/octet-stream', 'If-None-Match': '*' }, bytes); }
    catch { throw new Error('OneDrive 操作结果未知，请检查云端后重试'); }
    verify();
    if (response.status === 409 || response.status === 412) throw new OneDriveUploadConflictError();
    if (response.status !== 201) throw new Error(`OneDrive ${bytes.length ? '小文件' : '空文件'}创建结果不明确（${response.status}），请检查云端`);
    let data: { id?: unknown; name?: unknown; size?: unknown; file?: unknown };
    try { data = JSON.parse(new TextDecoder().decode(response.body)); } catch { throw new Error('OneDrive 空文件结果有误，请检查云端'); }
    if (!data || typeof data.id !== 'string' || !data.id || data.name !== name || data.size !== bytes.length || !data.file || typeof data.file !== 'object')
      throw new Error('OneDrive 空文件结果有误，请检查云端');
    return { id: data.id };
  }
  async createUploadSession(parent: string, name: string) {
    if (!parent || parent.length > 512 || !name || name === '.' || name === '..' || /[\\/:*?"<>|]/.test(name) || name.endsWith('.'))
      throw new Error('OneDrive 文件名或目录有误');
    let auth = this.readAuth(); if (!auth) throw new Error('请先登录 OneDrive');
    const original = { ...auth };
    const verify = () => {
      const current = this.readAuth();
      if (!current || current.clientId !== original.clientId || current.driveId !== original.driveId) throw new Error('OneDrive 连接已变化，请重试');
    };
    if (auth.expiresAt <= this.now() + 60000) { auth = await this.refresh(); verify(); }
    const location = parent === 'root' ? 'root' : `items/${encodeURIComponent(parent)}`;
    verify();
    const response = await this.send(`https://graph.microsoft.com/v1.0/me/drive/${location}:/${encodeURIComponent(name)}:/createUploadSession`,
      'POST', { Authorization: `Bearer ${auth.accessToken}`, 'Content-Type': 'application/json' },
      JSON.stringify({ item: { '@microsoft.graph.conflictBehavior': 'fail' } }));
    verify();
    if (response.status === 409) throw new OneDriveUploadConflictError();
    if (response.status < 200 || response.status >= 300) throw new Error(`OneDrive 上传会话创建失败（${response.status}）`);
    let data: { uploadUrl?: unknown; expirationDateTime?: unknown };
    try { data = JSON.parse(new TextDecoder().decode(response.body)); } catch { throw new Error('OneDrive 上传会话信息有误'); }
    if (!data || typeof data.uploadUrl !== 'string' || typeof data.expirationDateTime !== 'string'
      || !Number.isFinite(Date.parse(data.expirationDateTime))) throw new Error('OneDrive 上传会话信息有误');
    return { uploadUrl: validateOneDriveUploadUrl(data.uploadUrl).href, expiresAt: Date.parse(data.expirationDateTime) };
  }
  async listFolders(parent: string, signal?: AbortSignal): Promise<{ id: string; name: string }[]> {
    return (await this.fetchEntries(parent, true, signal)).map(({ id, name }) => ({ id, name }));
  }
  async listEntries(parent: string, request?: DirectoryRequest): Promise<OneDriveEntry[]> {
    return this.fetchEntries(parent, false, undefined, request);
  }
  private async fetchEntries(parent: string, foldersOnly: boolean, signal?: AbortSignal,
    request: DirectoryRequest = operation => operation()): Promise<OneDriveEntry[]> {
    if (!parent || parent.length > 512) throw new Error('OneDrive 目录编号有误');
    const saved = this.readAuth(); if (!saved) throw new Error('请先登录 OneDrive');
    const original = { ...saved };
    let auth = original;
    const sameConnection = () => {
      const current = this.readAuth();
      if (!current || current.clientId !== original.clientId || current.driveId !== original.driveId)
        throw new Error('OneDrive 连接已变化，请重新检查');
      return current;
    };
    const run = <T>(operation: (current: OneDriveAuth) => Promise<T>) => request(() => {
      signal?.throwIfAborted();
      return operation(sameConnection());
    });
    const refresh = () => run(current => current.accessToken === auth.accessToken && current.refreshToken === auth.refreshToken
      ? this.refresh() : Promise.resolve(current));
    if (auth.expiresAt <= this.now() + 60000) { auth = await refresh(); sameConnection(); }
    const path = parent === 'root' ? '/v1.0/me/drive/root/children' : `/v1.0/me/drive/items/${encodeURIComponent(parent)}/children`;
    let url = `https://graph.microsoft.com${path}?%24select=id,name,folder,file,size,eTag&%24top=200`;
    const seen = new Set<string>(); const entries: OneDriveEntry[] = []; const ids = new Set<string>();
    for (let page = 0; page < 10000; page++) {
      signal?.throwIfAborted();
      const address = new URL(url);
      if (address.protocol !== 'https:' || address.host !== 'graph.microsoft.com' || address.pathname !== path || address.username || address.password || address.hash || seen.has(address.href))
        throw new Error('OneDrive 分页地址有误');
      seen.add(address.href);
      const read = () => run(current => {
        auth = { ...current };
        return this.send(address.href, 'GET', { Authorization: `Bearer ${current.accessToken}` });
      });
      let response = await read();
      signal?.throwIfAborted();
      sameConnection();
      if (response.status === 401) {
        auth = await refresh();
        response = await read();
        signal?.throwIfAborted();
        sameConnection();
      }
      if (response.status < 200 || response.status >= 300) throw new Error(`OneDrive 目录读取失败（${response.status}）`);
      let data: { value?: unknown; '@odata.nextLink'?: unknown };
      try { data = JSON.parse(new TextDecoder().decode(response.body)); } catch { throw new Error('OneDrive 目录数据有误'); }
      if (!data || !Array.isArray(data.value)) throw new Error('OneDrive 目录数据有误');
      for (const entry of data.value) {
        if (foldersOnly && entry && typeof entry === 'object' && !entry.folder) continue;
        if (!entry || typeof entry !== 'object' || typeof entry.id !== 'string' || !entry.id || typeof entry.name !== 'string' || !entry.name)
          throw new Error('OneDrive 目录信息不完整');
        const directory = Boolean(entry.folder && typeof entry.folder === 'object');
        if (foldersOnly && !directory) throw new Error('OneDrive 目录信息不完整');
        if (!directory && (!entry.file || typeof entry.file !== 'object' || typeof entry.size !== 'number'
          || !Number.isSafeInteger(entry.size) || entry.size < 0 || typeof entry.eTag !== 'string' || !entry.eTag)) throw new Error('OneDrive 文件信息不完整');
        if (!ids.has(entry.id)) { ids.add(entry.id); entries.push({ id: entry.id, name: entry.name, directory,
          size: directory ? 0 : entry.size, etag: typeof entry.eTag === 'string' ? entry.eTag : '' }); }
      }
      if (data['@odata.nextLink'] === undefined) return entries;
      if (typeof data['@odata.nextLink'] !== 'string') throw new Error('OneDrive 分页地址有误');
      url = data['@odata.nextLink'];
    }
    throw new Error('OneDrive 列表页数超出范围');
  }
  private async mutate(path: string, method: 'POST' | 'PATCH', data: object, etag?: string) {
    let auth = this.readAuth(); if (!auth) throw new Error('请先登录 OneDrive');
    const original = { ...auth };
    const verify = () => {
      const current = this.readAuth();
      if (!current || current.clientId !== original.clientId || current.driveId !== original.driveId) throw new Error('OneDrive 连接已变化，请检查云端结果');
    };
    if (auth.expiresAt <= this.now() + 60000) { auth = await this.refresh(); verify(); }
    verify();
    const headers: Record<string, string> = { Authorization: `Bearer ${auth.accessToken}`, 'Content-Type': 'application/json' };
    if (etag) headers['If-Match'] = etag;
    let response;
    try { response = await this.send(`https://graph.microsoft.com/v1.0/me/drive/${path}`, method, headers, JSON.stringify(data)); }
    catch { throw new Error('OneDrive 操作结果未知，请检查云端后重试'); }
    verify();
    if (response.status === 412) throw new Error('OneDrive 文件版本已变化，请重新同步');
    if (response.status === 409) throw Object.assign(new Error('OneDrive 存在同名文件，请先处理冲突'), { status: 409 });
    if (response.status < 200 || response.status >= 300) throw new Error(`OneDrive 操作失败（${response.status}）`);
    try { return JSON.parse(new TextDecoder().decode(response.body)) as Record<string, unknown>; }
    catch { throw new Error('OneDrive 操作结果有误，请检查云端'); }
  }
  async createFolder(parent: string, name: string) {
    if (!parent || parent.length > 512 || !name || name === '.' || name === '..' || /[\\/:*?"<>|]/.test(name) || name.endsWith('.'))
      throw new Error('OneDrive 文件夹名称或目录有误');
    const location = parent === 'root' ? 'root' : `items/${encodeURIComponent(parent)}`;
    const result = await this.mutate(`${location}/children`, 'POST', { name, folder: {}, '@microsoft.graph.conflictBehavior': 'fail' });
    if (!result || typeof result.id !== 'string' || !result.id || result.name !== name || !result.folder || typeof result.folder !== 'object')
      throw new Error('OneDrive 文件夹结果有误，请检查云端');
    return { id: result.id, name };
  }
  async moveItem(id: string, parent: string, etag: string) {
    if (!id || !parent || parent === 'root' || !etag || id.length > 512 || parent.length > 512) throw new Error('OneDrive 移动信息不完整');
    const result = await this.mutate(`items/${encodeURIComponent(id)}`, 'PATCH', { parentReference: { id: parent } }, etag);
    if (!result || result.id !== id || !result.parentReference || typeof result.parentReference !== 'object'
      || (result.parentReference as { id?: unknown }).id !== parent) throw new Error('OneDrive 移动结果有误，请检查云端');
  }
  private async refresh(): Promise<OneDriveAuth> {
    if (this.refreshing) return this.refreshing;
    const task = (async () => {
      const saved = this.readAuth(); if (!saved) throw new Error('请重新登录 OneDrive');
      const previous = { ...saved };
      const data = await this.oauth('token', { client_id: previous.clientId, refresh_token: previous.refreshToken, grant_type: 'refresh_token', scope: SCOPE });
      if (data.error) throw this.failure(data);
      const token = data as unknown as TokenResponse;
      if (typeof token.access_token !== 'string' || !token.access_token
        || token.refresh_token !== undefined && (typeof token.refresh_token !== 'string' || !token.refresh_token)
        || !Number.isSafeInteger(token.expires_in) || token.expires_in <= 0 || !Number.isSafeInteger(this.now() + token.expires_in * 1000)) throw new Error('OneDrive 登录刷新失败');
      const current = this.readAuth();
      if (!current || current.clientId !== previous.clientId || current.refreshToken !== previous.refreshToken) throw new Error('OneDrive 连接已变化');
      const next = { ...previous, accessToken: token.access_token, refreshToken: token.refresh_token || previous.refreshToken, expiresAt: this.now() + token.expires_in * 1000 };
      await this.saveAuth(next, undefined, previous); this.lastRefresh = { before: previous, after: next }; return next;
    })();
    this.refreshing = task;
    try { return await task; } finally { if (this.refreshing === task) this.refreshing = undefined; }
  }
}
