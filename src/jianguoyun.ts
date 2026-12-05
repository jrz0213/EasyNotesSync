import type { Request, ResponseData } from './network';
import { tr, trf } from './i18n';

export interface JianguoyunEntry { name: string; directory: boolean; size: number; etag?: string }
const ORIGIN = 'https://dav.jianguoyun.com';
const BASE = '/dav/';
const MAX_LIST = 750;
const MAX_BUFFERED = 32 * 1048576;
const bytes64 = (value: string) => btoa(Array.from(new TextEncoder().encode(value), x => String.fromCharCode(x)).join(''));

function normalizedPath(url: URL) {
  return url.pathname.replace(/%[0-9a-f]{2}/gi, encoded => {
    const char = String.fromCharCode(parseInt(encoded.slice(1), 16));
    return /^[A-Za-z0-9._~-]$/.test(char) ? char : encoded.toUpperCase();
  });
}

export function webDavAddress(url: string, account: string, password: string) {
  let target: URL;
  try { target = new URL(url); } catch { throw new Error('请输入有效的 WebDAV 地址'); }
  if (target.protocol !== 'https:' || target.username || target.password || target.search || target.hash ||
    !account.trim() || /[:\r\n]/.test(account) || !password || /[\r\n]/.test(password)) throw new Error('请填写 HTTPS 地址、账号和应用密码');
  return target;
}
export async function verifyWebDavDirectory(send: Request, url: string, account: string, password: string) {
  const target = webDavAddress(url, account, password);
  return checkDirectory(send, target, 'Basic ' + bytes64(account.trim() + ':' + password));
}
export async function testWebDavTransfer(send: Request, url: string, account: string, password: string) {
  const target = webDavAddress(url, account, password);
  const name = `EasyNotesSync-test-${crypto.randomUUID()}.txt`;
  target.pathname = target.pathname.replace(/\/?$/, '/') + name;
  const Authorization = 'Basic ' + bytes64(account.trim() + ':' + password);
  const bytes = new TextEncoder().encode('EasyNotesSync ' + crypto.randomUUID());
  const etag = (response: ResponseData) => {
    const value = Object.entries(response.headers).find(([key]) => key.toLowerCase() === 'etag')?.[1];
    return value && /^"[\x21\x23-\x7e]*"$/.test(value) ? value : undefined;
  };
  let created: ResponseData;
  try {
    created = await send(target.href, 'PUT', { Authorization, 'If-None-Match': '*', 'Content-Type': 'text/plain' }, bytes);
  } catch {
    throw new Error(trf`上传结果未知，请检查测试文件 ${name}`);
  }
  if (created.status !== 201) throw new Error(trf`测试上传未确认创建（HTTP ${created.status}），请检查 ${name}`);
  let version = etag(created);
  let verified = false;
  try {
    const result = await send(target.href, 'GET', { Authorization, ...(version ? { 'If-Match': version } : {}) });
    if (result.status !== 200 || result.body.length !== bytes.length || !bytes.every((byte, i) => result.body[i] === byte)) {
      throw new Error(tr('测试文件读回校验失败'));
    }
    verified = true;
    version ??= etag(result);
  } finally {
    let removed = false;
    if (version) {
      try {
        const result = await send(target.href, 'DELETE', { Authorization, 'If-Match': version });
        removed = [200, 204, 404].includes(result.status);
      } catch { /* Report the exact file for manual cleanup. */ }
    }
    if (!removed) throw new Error(verified ? trf`读回校验通过，请手动检查并清理 ${name}`
      : trf`读回校验失败，请手动检查并清理 ${name}`);
  }
}
function davChildren(parent: Element, name: string) {
  return Array.from(parent.childNodes).filter((node): node is Element => node.nodeType === 1
    && (node as Element).namespaceURI === 'DAV:' && (node as Element).localName === name);
}
function successfulProperties(response: Element) {
  const values = new Map<string, Element>();
  for (const group of davChildren(response, 'propstat')) {
    if (!/^HTTP\/\d+(?:\.\d+)?\s+200(?:\s|$)/i.test(davChildren(group, 'status')[0]?.textContent?.trim() ?? '')) continue;
    const prop = davChildren(group, 'prop')[0];
    if (prop) for (const child of Array.from(prop.childNodes)) {
      const element = child as Element;
      if (child.nodeType === 1 && element.namespaceURI === 'DAV:') values.set(element.localName, element);
    }
  }
  return values;
}
async function checkDirectory(send: Request, target: URL, authorization: string) {
  const result = await send(target.href, 'PROPFIND', { Depth: '0', Authorization: authorization,
    'Content-Type': 'application/xml' }, '<d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>');
  if (result.status !== 207) throw new Error('WebDAV HTTP ' + result.status);
  const doc = new DOMParser().parseFromString(new TextDecoder().decode(result.body), 'application/xml');
  const root = doc.documentElement;
  if (doc.doctype || root?.localName !== 'multistatus' || root.namespaceURI !== 'DAV:') throw new Error('WebDAV 目录验证失败');
  for (const response of davChildren(root, 'response')) {
    const href = davChildren(response, 'href')[0]?.textContent?.trim();
    if (!href) continue;
    const resolved = new URL(href, target);
    if (resolved.origin !== target.origin || resolved.username || resolved.password || resolved.search || resolved.hash ||
      normalizedPath(resolved).replace(/\/$/, '') !== normalizedPath(target).replace(/\/$/, '')) continue;
    const type = successfulProperties(response).get('resourcetype');
    if (type && davChildren(type, 'collection').length) return;
  }
  throw new Error('WebDAV 目录验证失败');
}

/** The official WebDAV endpoint, scoped to one configured root directory. */
export class Jianguoyun {
  private authorization: string;
  constructor(private send: Request, account: string, password: string, private root = '') {
    if (!account.trim() || !password || /[\r\n:]/.test(account) || /[\r\n]/.test(password)) throw new Error('请填写坚果云账号和第三方应用密码');
    this.authorization = `Basic ${bytes64(`${account.trim()}:${password}`)}`;
    this.parts(root);
  }
  private parts(path: string) {
    if (!path) return [];
    const parts = path.split('/');
    if (parts.some(part => !part || part === '.' || part === '..' || /[\\\x00-\x1f]/.test(part))) throw new Error('坚果云路径无效');
    return parts;
  }
  private url(path = '', directory = false) {
    const parts = [...this.parts(this.root), ...this.parts(path)];
    return ORIGIN + BASE + parts.map(encodeURIComponent).join('/') + (directory && parts.length ? '/' : '');
  }
  private async request(url: string, method: string, headers: Record<string, string> = {}, body?: Uint8Array | string) {
    if (new URL(url).origin !== ORIGIN || !new URL(url).pathname.startsWith(BASE)) throw new Error('坚果云地址无效');
    const result = await this.send(url, method, { ...headers, Authorization: this.authorization }, body);
    if (result.status === 401 || result.status === 403) throw new Error('坚果云授权失败，请检查账号和应用密码');
    if (result.status === 429 || result.status === 503) throw new Error('坚果云请求过于频繁，请稍后重试');
    return result;
  }
  private xml(response: ResponseData) {
    const document = new DOMParser().parseFromString(new TextDecoder().decode(response.body), 'application/xml');
    if (document.getElementsByTagName('parsererror').length || document.doctype || document.documentElement?.localName !== 'multistatus' || document.documentElement?.namespaceURI !== 'DAV:') throw new Error('坚果云目录响应无效');
    return document;
  }
  async list(path = ''): Promise<JianguoyunEntry[]> {
    const target = this.url(path, true);
    const result = await this.request(target, 'PROPFIND', { Depth: '1', 'Content-Type': 'application/xml' },
      '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getcontentlength/><d:getetag/></d:prop></d:propfind>');
    if (result.status === 404) return [];
    if (result.status !== 207) throw new Error(`坚果云读取目录失败（${result.status}）`);
    const responses = davChildren(this.xml(result).documentElement, 'response');
    if (!responses.length) throw new Error('坚果云目录响应为空');
    // The service may truncate a directory at 750 entries. Do not use a
    // potentially incomplete listing to infer missing files or deletions.
    if (responses.length >= MAX_LIST) throw new Error('坚果云目录文件过多，列表可能不完整，请拆分目录后重试');
    const expected = normalizedPath(new URL(target)).replace(/\/+$/, '') + '/';
    const entries: JianguoyunEntry[] = [];
    let confirmedDirectory = false;
    for (const item of responses) {
      const href = davChildren(item, 'href')[0]?.textContent?.trim();
      if (!href) throw new Error('坚果云目录响应缺少路径');
      const parsed = new URL(href, ORIGIN); if (parsed.origin !== ORIGIN) throw new Error('坚果云目录响应路径无效');
      const pathname = normalizedPath(parsed);
      const props = successfulProperties(item);
      const type = props.get('resourcetype');
      if (!type) throw new Error('坚果云文件属性读取失败');
      const directory = davChildren(type, 'collection').length > 0;
      if (pathname.replace(/\/+$/, '') === expected.replace(/\/+$/, '')) {
        if (!directory || confirmedDirectory) throw new Error('坚果云目录响应无效');
        confirmedDirectory = true;
        continue;
      }
      if (!pathname.startsWith(expected)) throw new Error('坚果云目录响应路径无效');
      const relative = pathname.slice(expected.length).replace(/\/$/, '');
      if (!relative || relative.includes('/')) throw new Error('坚果云目录响应层级无效');
      let name: string; try { name = decodeURIComponent(relative); } catch { throw new Error('坚果云文件名无效'); }
      if (this.parts(name).length !== 1) throw new Error('坚果云文件名无效');
      const raw = props.get('getcontentlength')?.textContent?.trim() ?? (directory ? '0' : '');
      if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw new Error('坚果云文件大小无效');
      entries.push({ name, directory, size: Number(raw), etag: props.get('getetag')?.textContent ?? undefined });
    }
    if (!confirmedDirectory) throw new Error('坚果云目录响应无效');
    if (new Set(entries.map(item => item.name)).size !== entries.length) throw new Error('坚果云目录存在重复文件');
    return entries;
  }
  async mkdir(path: string) {
    const url = this.url(path, true);
    const response = await this.request(url, 'MKCOL');
    if (response.status === 405) return checkDirectory(this.send, new URL(url), this.authorization);
    if (response.status !== 201) throw new Error(`坚果云创建目录失败（${response.status}）`);
  }
  async get(path: string) {
    const response = await this.request(this.url(path), 'GET');
    if (response.status !== 200) throw new Error(`坚果云下载失败（${response.status}）`);
    if (response.body.byteLength > MAX_BUFFERED) throw new Error('文件过大，当前坚果云下载接口无法安全处理');
    return response.body;
  }
  async putNew(path: string, bytes: Uint8Array) {
    if (bytes.byteLength > MAX_BUFFERED) throw new Error('文件过大，当前坚果云上传接口无法安全处理');
    const response = await this.request(this.url(path), 'PUT', { 'If-None-Match': '*', 'Content-Type': 'application/octet-stream' }, bytes);
    if (response.status === 412 || response.status === 409) throw new Error('坚果云文件已存在或目录发生变化');
    if (![200, 201, 204].includes(response.status)) throw new Error(`坚果云上传失败（${response.status}）`);
  }
}
