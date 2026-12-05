import type { Request } from './network';
import { hash } from './storage';
import { QUARK_CLIENT_ID, QUARK_SIGN_KEY } from './quark-client';
import { redact } from './diagnostics';

export interface QuarkAuth {
  accessToken: string; refreshToken: string; deviceId: string; userId: string;
}
export interface QuarkLogin { clientDeviceId: string; pageCode: string; url: string; deviceId: string }
export interface QuarkFile { fid: string; file_name: string; dir: boolean; size: number }
export interface QuarkUploadSource { size: number; sha1: string; read(start: number, end: number): Promise<Uint8Array> }
export interface QuarkUploadSession { taskId: string; parent: string; name: string; size: number; sha1: string; partSize: number; parts: { part_number: number; etag: string }[] }
interface Envelope<T> { status: number; errno?: number; error_info?: string; agent_msg?: string; data: T }

export class Quark {
  private refreshTask?: Promise<void>;
  constructor(private send: Request, private readAuth: () => QuarkAuth | null, private saveAuth: (auth: QuarkAuth, signal?: AbortSignal, expected?: QuarkAuth) => Promise<void>,
    private rangeSend?: (url: string, headers: Record<string, string>, start: number, end: number, size: number) => ReturnType<Request>,
    private uploadSend?: Request) {}
  private async request<T>(endpoint: string, method: 'GET' | 'POST', data: Record<string, unknown> = {}, authenticated = true, retried = false): Promise<T> {
    const url = new URL('https://open-api-drive.quark.cn' + endpoint);
    url.searchParams.set('req_id', crypto.randomUUID());
    const auth = this.readAuth();
    if (authenticated) {
      if (!auth) throw new Error('请先连接夸克网盘');
      url.searchParams.set('access_token', auth.accessToken); url.searchParams.set('device_id', auth.deviceId);
    }
    if (method === 'GET') for (const [key, value] of Object.entries(data)) url.searchParams.set(key, String(value));
    const timestamp = String(Date.now());
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json', 'x-pan-client-id': QUARK_CLIENT_ID,
      'x-pan-tm': timestamp, 'x-pan-token': await hash(new TextEncoder().encode(`${method}&${endpoint}&${timestamp}&${QUARK_SIGN_KEY}`)) };
    const currentAuth = () => {
      const current = this.readAuth();
      if (!auth || !current || current.userId !== auth.userId || current.deviceId !== auth.deviceId) throw new Error('网盘连接已变化，请重试');
      return current;
    };
    if (authenticated) currentAuth();
    const response = await this.send(url.toString(), method, headers, method === 'POST' ? JSON.stringify(data) : undefined);
    if (authenticated) currentAuth();
    const retry = async () => {
      if (currentAuth().accessToken === auth!.accessToken) await this.refresh();
      currentAuth();
      return this.request<T>(endpoint, method, data, authenticated, true);
    };
    if (authenticated && !retried && response.status === 401) {
      return retry();
    }
    let result: Envelope<T>;
    try { result = JSON.parse(new TextDecoder().decode(response.body)); } catch { throw new Error('夸克接口返回了无法识别的内容'); }
    if (authenticated && !retried && [11001, -1408].includes(result.errno ?? 0)) {
      return retry();
    }
    if (response.status < 200 || response.status >= 300 || result.status !== 0) {
      const credentials = [auth?.accessToken, auth?.refreshToken, data.agent_auth_code, data.refresh_token]
        .filter((value): value is string => typeof value === 'string' && value.length > 0);
      const detail = redact(String(result.agent_msg || result.error_info || '请求失败'), credentials).slice(0, 500);
      throw new Error(`夸克 ${result.errno ?? response.status} · ${detail}`);
    }
    return result.data;
  }
  async beginLogin(): Promise<QuarkLogin> {
    const clientDeviceId = crypto.randomUUID();
    const result = await this.request<{ authorize_page_url: string; page_code: string; device_id: string }>('/agent/v1/get_authorize_page_url', 'POST', {
      client_device_id: clientDeviceId, device_name: 'Obsidian', agent_id: 'obsidian', client_id: QUARK_CLIENT_ID,
      work_dir: '', is_cloud_agent: 'false', is_unsure_agent: 'true',
    }, false);
    if (!result || typeof result.authorize_page_url !== 'string') throw new Error('授权信息不完整');
    let url: URL;
    try { url = new URL(result.authorize_page_url); } catch { throw new Error('授权地址校验失败'); }
    if (url.protocol !== 'https:' || url.username || url.password || url.port || !(url.hostname === 'quark.cn' || url.hostname.endsWith('.quark.cn'))) throw new Error('授权地址校验失败');
    if (typeof result.page_code !== 'string' || !result.page_code || typeof result.device_id !== 'string' || !result.device_id) throw new Error('授权信息不完整');
    return { clientDeviceId, pageCode: result.page_code, url: url.toString(), deviceId: result.device_id };
  }
  async finishLogin(login: QuarkLogin, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const page = await this.request<{ status: string; agent_auth_code?: string }>('/agent/v1/oauth/get_aac_by_pagecode', 'GET', { page_code: login.pageCode }, false);
    signal?.throwIfAborted();
    if (!page?.agent_auth_code) return false;
    if (typeof page.agent_auth_code !== 'string') throw new Error('授权信息不完整');
    await this.loginWithCode(page.agent_auth_code, login.clientDeviceId, login.deviceId, signal);
    return true;
  }
  async loginWithCode(code: string, clientDeviceId: string = crypto.randomUUID(), fallbackDeviceId = '', signal?: AbortSignal) {
    signal?.throwIfAborted();
    const authorizationCode = code.trim();
    if (!authorizationCode) throw new Error('请输入授权码');
    const result = await this.request<{ access_token: string; refresh_token: string; device_id: string; user_id: string }>('/agent/v1/oauth/agent_auth_code', 'GET', {
      agent_auth_code: authorizationCode, client_device_id: clientDeviceId, device_name: 'Obsidian', agent_id: 'obsidian', work_dir: '',
    }, false);
    const deviceId = result?.device_id || fallbackDeviceId;
    signal?.throwIfAborted();
    if (!result || typeof result.access_token !== 'string' || !result.access_token || typeof result.refresh_token !== 'string' || !result.refresh_token
      || typeof result.user_id !== 'string' || !result.user_id || typeof deviceId !== 'string' || !deviceId) throw new Error('授权结果不完整');
    await this.saveAuth({ accessToken: result.access_token, refreshToken: result.refresh_token, deviceId, userId: result.user_id }, signal);
    signal?.throwIfAborted();
  }
  private async refresh() {
    if (this.refreshTask) return this.refreshTask;
    const task = (async () => {
      const previous = this.readAuth(); if (!previous) throw new Error('请重新连接夸克网盘');
      const result = await this.request<{ access_token: string; refresh_token: string }>('/agent/v1/oauth/access_token/rotate', 'POST', {
        refresh_token: previous.refreshToken, device_id: previous.deviceId,
      }, false);
      if (!result || typeof result.access_token !== 'string' || !result.access_token || typeof result.refresh_token !== 'string' || !result.refresh_token) throw new Error('夸克凭据刷新失败，请重新连接');
      const current = this.readAuth();
      if (!current || current.userId !== previous.userId || current.refreshToken !== previous.refreshToken) throw new Error('网盘连接已变化，请重试');
      await this.saveAuth({ ...previous, accessToken: result.access_token, refreshToken: result.refresh_token }, undefined, previous);
    })();
    this.refreshTask = task;
    try { await task; } finally { if (this.refreshTask === task) this.refreshTask = undefined; }
  }
  userInfo() { return this.request<Record<string, unknown>>('/open/v1/user/info', 'GET'); }
  async list(parent: string, signal?: AbortSignal): Promise<QuarkFile[]> {
    const files: QuarkFile[] = []; const seen = new Set<string>(); const cursors = new Set<string>();
    let cursor: { version: string; token: string } | undefined;
    for (let page = 0; page < 10000; page++) {
      signal?.throwIfAborted();
      const result = await this.request<{ file_list: Record<string, unknown>[]; last_page: boolean; next_query_cursor?: { version: string; token: string } }>('/open/v1/file/list', 'POST', {
        parent_fid: parent, size: 100, query_cursor: cursor, sort: 'updated_at:desc',
      });
      signal?.throwIfAborted();
      if (!result || typeof result.last_page !== 'boolean') throw new Error('夸克分页信息不完整，请重试');
      const entries = result.file_list ?? [];
      if (!Array.isArray(entries)) throw new Error('夸克文件列表格式有误');
      for (const entry of entries) {
        const name = entry?.filename ?? entry?.file_name;
        if (!entry || typeof entry.fid !== 'string' || !entry.fid || typeof name !== 'string' || !name) throw new Error('夸克文件信息不完整，请刷新目录');
        let directory: boolean;
        if (entry.file_type === '0' || entry.file_type === 0) directory = true;
        else if (entry.file_type === '1' || entry.file_type === 1) directory = false;
        else if (typeof entry.dir === 'boolean') directory = entry.dir;
        else throw new Error('夸克文件类型无法识别，请刷新目录');
        const size = Number(entry.size ?? (directory ? 0 : undefined));
        if (!Number.isSafeInteger(size) || size < 0) throw new Error('夸克文件大小有误，请刷新目录');
        if (seen.has(entry.fid)) continue;
        seen.add(entry.fid);
        files.push({ fid: entry.fid, file_name: name, dir: directory, size });
      }
      if (result.last_page) return files;
      const next = result.next_query_cursor;
      if (!next || typeof next.version !== 'string' || typeof next.token !== 'string' || !next.token) throw new Error('夸克分页信息不完整，请重试');
      const key = JSON.stringify([next.version, next.token]);
      if (cursors.has(key)) throw new Error('夸克分页信息不完整，请重试');
      cursors.add(key);
      cursor = next;
    }
    throw new Error('夸克列表页数超出范围');
  }
  createFolder(parent: string, name: string) {
    if (!name.trim() || /[\\/]/.test(name)) throw new Error('请输入单个文件夹名称');
    return this.request<{ fid: string }>('/open/v1/dir', 'POST', { pdir_fid: parent, dir_path: name });
  }
  async download(fid: string) {
    const result = await this.downloadLink(fid);
    if (result.size !== undefined && result.size > 4 * 1048576) throw new Error('请使用附件分段下载接口');
    const response = await this.send(result.url, 'GET', result.headers);
    if (response.status < 200 || response.status >= 300) throw new Error('附件下载失败');
    if (result.size !== undefined && response.body.length !== result.size) throw new Error('附件下载大小不一致');
    return response.body;
  }
  async downloadLink(fid: string) {
    const result = await this.request<{ download_url: string; size?: number }>('/open/v1/file/get_download_url', 'POST', { fid });
    const url = new URL(result.download_url);
    if (url.protocol !== 'https:') throw new Error('附件下载地址必须使用 HTTPS');
    const auth = this.readAuth();
    const headers = auth && (url.hostname === 'quark.cn' || url.hostname.endsWith('.quark.cn'))
      ? { Cookie: `x_pan_client_id=${QUARK_CLIENT_ID};x_pan_access_token=${auth.accessToken}` } : undefined;
    return { url: url.toString(), headers, size: result.size };
  }
  async downloadPart(link: Awaited<ReturnType<Quark['downloadLink']>>, start: number, end: number, size: number) {
    if (!Number.isSafeInteger(size) || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start || end > size || end - start > 4 * 1048576) throw new Error('下载分片范围有误');
    const headers = { ...link.headers, Range: `bytes=${start}-${end - 1}` };
    const response = this.rangeSend ? await this.rangeSend(link.url, headers, start, end, size) : await this.send(link.url, 'GET', headers);
    if (response.status === 401 || response.status === 403) throw Object.assign(new Error('附件下载地址已过期'), { status: response.status });
    const range = Object.entries(response.headers).find(([name]) => name.toLowerCase() === 'content-range')?.[1];
    if (response.status !== 206 || range !== `bytes ${start}-${end - 1}/${size}` || response.body.length !== end - start) throw new Error('网盘未返回正确的下载分片，请重试');
    return response.body;
  }
  async move(fid: string, parent: string) {
    const result = await this.request<{ finish: boolean; task_id?: string }>('/open/v1/file/move', 'POST', { fid_list: [fid], to_pdir_fid: parent, action_type: 2 });
    if (result.finish || !result.task_id) return result;
    for (let attempt = 0; attempt < 30; attempt++) {
      const task = await this.request<{ status: number }>('/open/v1/file/query_task', 'GET', { task_id: result.task_id });
      if (task.status === 2) return { ...result, finish: true };
      if (task.status === 3) throw new Error('夸克移动任务失败，请重试');
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    throw new Error('夸克移动任务尚未完成，请稍后重试');
  }
  async upload(parent: string, name: string, source: QuarkUploadSource,
    checkpoint: (session: QuarkUploadSession) => Promise<void>, progress: (bytes: number) => void,
    previous?: QuarkUploadSession): Promise<string> {
    const initial = this.readAuth();
    if (!initial) throw new Error('请先连接夸克网盘');
    const sameAccount = () => {
      const current = this.readAuth();
      if (!current || current.userId !== initial.userId || current.deviceId !== initial.deviceId) throw new Error('网盘连接已变化，请重试');
    };
    if (!Number.isSafeInteger(source.size) || source.size < 0 || !/^[a-f0-9]{40}$/i.test(source.sha1)) throw new Error('文件大小或 SHA-1 有误');
    if (!name || /[\\/]/.test(name)) throw new Error('上传名称有误');
    let session = previous;
    if (session && (session.parent !== parent || session.name !== name || session.size !== source.size || session.sha1 !== source.sha1)) throw new Error('文件或目标位置已变化，请重新建立上传任务');
    if (!session) {
      const prepared = await this.request<{ task_id: string; part_size: number; finish: boolean; fid?: string }>('/open/v1/file/upload_pre', 'POST', {
        file_name: name, pdir_fid: parent, size: source.size, sha1: source.sha1,
        format_type: 'application/octet-stream', parallel_upload: false, hash_update: false,
        same_path_file_reuse: false, device_id: this.readAuth()?.deviceId, device_name: 'Obsidian', agent_id: 'obsidian',
      });
      if (prepared.finish && prepared.fid) { progress(source.size); return prepared.fid; }
      session = { taskId: prepared.task_id, parent, name, size: source.size, sha1: source.sha1, partSize: prepared.part_size, parts: [] };
    } else {
      const uploaded = await this.request<{ uploaded_parts: { part_number: number; etag: string }[] }>('/open/v1/file/list_uploaded_parts', 'POST', { task_id: session.taskId });
      if (!Array.isArray(uploaded.uploaded_parts)) throw new Error('远程续传记录格式有误');
      session = { ...session, parts: uploaded.uploaded_parts };
    }
    sameAccount();
    if (!session.taskId || !Number.isSafeInteger(session.partSize) || session.partSize <= 0 || session.partSize > 64 * 1048576) throw new Error('夸克分片参数不受支持');
    const count = Math.max(1, Math.ceil(source.size / session.partSize));
    const parts = new Map<number, string>();
    for (const part of session.parts) {
      if (!Number.isInteger(part.part_number) || part.part_number < 1 || part.part_number > count || !part.etag) throw new Error('续传分片记录有误');
      parts.set(part.part_number, part.etag);
    }
    await checkpoint(session);
    let completed = [...parts.keys()].reduce((sum, number) => sum + Math.min(session!.partSize, source.size - (number - 1) * session!.partSize), 0);
    progress(completed);
    for (let number = 1; number <= count; number++) {
      sameAccount();
      if (parts.has(number)) continue;
      const start = (number - 1) * session.partSize; const end = Math.min(start + session.partSize, source.size);
      const urls = await this.request<{ upload_urls: { part_number: number; upload_url: string; signature_info: { signature: string } }[]; common_headers?: Record<string, string> }>('/open/v1/file/get_upload_urls', 'POST', {
        task_id: session.taskId, part_info_list: [{ part_number: number, part_size: end - start }],
      });
      const part = urls.upload_urls.find(item => item.part_number === number);
      if (!part || new URL(part.upload_url).protocol !== 'https:' || !part.signature_info?.signature) throw new Error('分片上传地址不完整');
      const bytes = await source.read(start, end);
      sameAccount();
      if (bytes.length !== end - start) throw new Error('本地文件在上传期间发生变化');
      const result = await (this.uploadSend ?? this.send)(part.upload_url, 'PUT', { ...urls.common_headers, Authorization: part.signature_info.signature }, bytes);
      sameAccount();
      const etag = Object.entries(result.headers).find(([key]) => key.toLowerCase() === 'etag')?.[1];
      if (result.status < 200 || result.status >= 300 || !etag) throw new Error(`第 ${number} 个分片上传失败，可继续重试`);
      parts.set(number, etag);
      session.parts = [...parts].map(([part_number, etag]) => ({ part_number, etag }));
      await checkpoint(session); completed += bytes.length; progress(completed);
    }
    sameAccount();
    const finished = await this.request<{ finish: boolean; fid: string }>('/open/v1/file/upload_finish', 'POST', { task_id: session.taskId, part_info_list: session.parts });
    if (!finished.finish || !finished.fid) throw new Error('夸克文件尚未完成合并，请重试');
    return finished.fid;
  }
}
