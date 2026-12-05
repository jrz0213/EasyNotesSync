import type { Request } from './network';
import type { DropboxTokens } from './dropbox-auth';

export interface DropboxConnection extends DropboxTokens { appKey: string }
export interface DropboxFolder { id: string; name: string; path: string }
export type DropboxEntry = DropboxFolder & ({ kind: 'folder' } | { kind: 'file'; rev: string; size: number });

/** Read-only Dropbox account and folder API; callers provide a refreshed connection. */
export class Dropbox {
  constructor(private send: Request, private current: () => DropboxConnection | null, private prepare: () => Promise<DropboxConnection>) {}
  private assertConnection(original: DropboxConnection) {
    const current = this.current();
    if (!current || current.appKey !== original.appKey || current.accountId !== original.accountId
      || current.accessToken !== original.accessToken || current.refreshToken !== original.refreshToken)
      throw new Error('Dropbox 连接已变化，请重新操作');
  }
  private async post(endpoint: 'users/get_current_account' | 'files/get_metadata' | 'files/list_folder' | 'files/list_folder/continue' | 'files/create_folder_v2' | 'files/move_v2', body: object | null, auth: DropboxConnection) {
    this.assertConnection(auth);
    let response;
    try {
      response = await this.send(`https://api.dropboxapi.com/2/${endpoint}`, 'POST',
        body === null ? { Authorization: `Bearer ${auth.accessToken}` } : { Authorization: `Bearer ${auth.accessToken}`, 'Content-Type': 'application/json' },
        body === null ? undefined : JSON.stringify(body));
    } catch { throw new Error('Dropbox 请求失败，请检查网络后重试'); }
    this.assertConnection(auth);
    if (response.status === 401) throw new Error('Dropbox 授权已过期，请重新登录');
    if (response.status < 200 || response.status >= 300) throw new Error(`Dropbox 请求失败（${response.status}）`);
    let data: unknown;
    try { data = JSON.parse(new TextDecoder().decode(response.body)); } catch { throw new Error('Dropbox 返回内容有误'); }
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Dropbox 返回内容有误');
    return data as Record<string, unknown>;
  }
  async account() {
    const auth = { ...await this.prepare() }; this.assertConnection(auth);
    const data = await this.post('users/get_current_account', null, auth);
    const name = data.name as { display_name?: unknown } | undefined;
    if (data.account_id !== auth.accountId || typeof name?.display_name !== 'string' || !name.display_name)
      throw new Error('Dropbox 账号信息不一致，请重新登录');
    return { accountId: auth.accountId, displayName: name.display_name };
  }
  async listFolders(path: string, signal?: AbortSignal): Promise<DropboxFolder[]> {
    return (await this.list(path, true, signal)).map(({ id, name, path }) => ({ id, name, path }));
  }
  async listEntries(path: string): Promise<DropboxEntry[]> {
    return this.list(path, false);
  }
  async currentContentHash(entry: Extract<DropboxEntry, { kind: 'file' }>) {
    const auth = { ...await this.prepare() };
    const data = await this.post('files/get_metadata', { path: entry.path }, auth);
    if (data['.tag'] !== 'file' || data.id !== entry.id || data.rev !== entry.rev ||
        data.size !== entry.size || data.path_display !== entry.path) throw new Error('Dropbox 远端文件版本已变化');
    if (data.content_hash === undefined) return null;
    if (typeof data.content_hash !== 'string' || !/^[a-f0-9]{64}$/.test(data.content_hash)) throw new Error('Dropbox 文件信息有误');
    return data.content_hash;
  }
  async createFolder(path: string): Promise<void> {
    if (!path.startsWith('/') || path.endsWith('/') || path.split('/').some((part, index) => index > 0 && (!part || part === '.' || part === '..' || /[\\\x00-\x1f]/.test(part)))) throw new Error('Dropbox 目录路径有误');
    const auth = { ...await this.prepare() };
    await this.post('files/create_folder_v2', { path, autorename: false }, auth);
  }
  async moveFile(id: string, destination: string, expectedRev: string): Promise<void> {
    if (!id.startsWith('id:') || !destination.startsWith('/') || destination.endsWith('/') || destination.split('/').some((part, index) => index > 0 && (!part || part === '.' || part === '..' || /[\\\x00-\x1f]/.test(part)))) throw new Error('Dropbox 移动路径无效');
    const auth = { ...await this.prepare() };
    const result = await this.post('files/move_v2', { from_path: id, to_path: destination, autorename: false, allow_ownership_transfer: false }, auth);
    const entry = result.metadata as Record<string, unknown> | undefined;
    if (!entry || entry['.tag'] !== 'file' || entry.id !== id || entry.rev !== expectedRev || typeof entry.path_display !== 'string' || entry.path_display.toLowerCase() !== destination.toLowerCase())
      throw new Error('Dropbox 移动结果或版本不一致，请检查云端');
  }
  private async list(path: string, foldersOnly: boolean, signal?: AbortSignal): Promise<DropboxEntry[]> {
    if (typeof path !== 'string' || path.length > 2000 || path !== '' && (!path.startsWith('/') || path.endsWith('/') || path.split('/').some(part => part === '.' || part === '..')))
      throw new Error('Dropbox 目录路径有误');
    const auth = { ...await this.prepare() }; this.assertConnection(auth);
    const result: DropboxEntry[] = []; const seen = new Set<string>(); const ids = new Set<string>(); let cursor = '';
    for (let page = 0; page < 10000; page++) {
      signal?.throwIfAborted();
      const data = await this.post(page ? 'files/list_folder/continue' : 'files/list_folder',
        page ? { cursor } : { path, recursive: false, include_deleted: false, limit: 200 }, auth);
      signal?.throwIfAborted();
      if (!Array.isArray(data.entries) || typeof data.has_more !== 'boolean' || typeof data.cursor !== 'string' || !data.cursor || data.cursor.length > 16384)
        throw new Error('Dropbox 目录信息有误');
      for (const raw of data.entries) {
        if (!raw || typeof raw !== 'object') throw new Error('Dropbox 目录信息有误');
        const item = raw as Record<string, unknown>;
        if (item['.tag'] !== 'folder' && item['.tag'] !== 'file') continue;
        if (foldersOnly && item['.tag'] !== 'folder') continue;
        if (typeof item.id !== 'string' || !item.id || typeof item.name !== 'string' || !item.name || /[\/\\\x00-\x1f]/.test(item.name)
          || item.name === '.' || item.name === '..' || typeof item.path_display !== 'string'
          || item.path_display.toLowerCase() !== `${path}/${item.name}`.toLowerCase())
          throw new Error('Dropbox 目录信息有误');
        if (item['.tag'] === 'file' && (typeof item.rev !== 'string' || !/^[a-z0-9_-]{1,512}$/i.test(item.rev)
          || typeof item.size !== 'number' || !Number.isSafeInteger(item.size) || item.size < 0)) throw new Error('Dropbox 文件信息有误');
        if (!ids.has(item.id)) {
          ids.add(item.id);
          result.push(item['.tag'] === 'folder' ? { id: item.id, name: item.name, path: item.path_display, kind: 'folder' }
            : { id: item.id, name: item.name, path: item.path_display, kind: 'file', rev: item.rev as string, size: item.size as number });
        }
      }
      if (!data.has_more) return result;
      if (seen.has(data.cursor)) throw new Error('Dropbox 目录分页重复');
      seen.add(data.cursor); cursor = data.cursor;
    }
    throw new Error('Dropbox 目录页数超出范围');
  }
}
