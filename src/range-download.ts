import { Buffer } from 'buffer';
import type { Request, ResponseData } from './network';

export interface NativeDownloads {
  downloadFile(options: { url: string; path: string; directory: string; headers: Record<string, string>; connectTimeout: number; readTimeout: number; disableRedirects: boolean }): Promise<unknown>;
  stat(options: { path: string; directory: string }): Promise<{ size: number }>;
  readFile(options: { path: string; directory: string }): Promise<{ data: string }>;
  deleteFile(options: { path: string; directory: string }): Promise<unknown>;
}
function check(response: Pick<ResponseData, 'status' | 'headers'>, expected: string) {
  if (response.status === 401 || response.status === 403) throw Object.assign(new Error('附件下载地址已过期'), { status: response.status });
  const range = Object.entries(response.headers).find(([name]) => name.toLowerCase() === 'content-range')?.[1];
  if (response.status !== 206 || range !== expected) throw new Error('网盘未返回正确的下载分片，请重试');
}

/** Native Android downloads go to disk. Browser downloads stop before reading an oversized body. */
export function rangedDownloads(totalSize: number, native?: NativeDownloads, fetcher: typeof fetch = fetch): Request {
  return async (url, method = 'GET', headers = {}) => {
    const range = /^bytes=(\d+)-(\d+)$/.exec(headers.Range ?? '');
    if (method !== 'GET' || !range || new URL(url).protocol !== 'https:') throw new Error('附件分段请求有误');
    const size = Number(range[2]) - Number(range[1]) + 1;
    if (!Number.isSafeInteger(totalSize) || totalSize < 0 || !Number.isSafeInteger(size) || size <= 0 || size > 4 * 1048576
      || Number(range[2]) >= totalSize) throw new Error('下载分片范围有误');
    if (native) {
      const options = { path: `easy-github-range-${crypto.randomUUID()}`, directory: 'CACHE' };
      try {
        await native.downloadFile({ ...options, url, headers, connectTimeout: 30000, readTimeout: 60000, disableRedirects: true });
        if ((await native.stat(options)).size !== size) throw new Error('附件下载分片大小不一致');
        const result = await native.readFile(options);
        const body = new Uint8Array(Buffer.from(result.data, 'base64'));
        if (body.length !== size) throw new Error('附件下载分片大小不一致');
        // This bridge exposes no response headers. Size is checked before reading,
        // and FileStore verifies the complete content hash before installation.
        return { status: 206, headers: { 'content-range': `bytes ${range[1]}-${range[2]}/${totalSize}` }, body };
      } catch (error) {
        if (/\b(?:401|403)\b/.test((error as Error).message)) throw Object.assign(new Error('附件下载地址已过期'), { status: 403 });
        throw error;
      } finally { await native.deleteFile(options).catch(() => {}); }
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 60000);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const response = await fetcher(url, { method, headers, signal: controller.signal, cache: 'no-store', credentials: 'omit' });
      const result = { status: response.status, headers: Object.fromEntries(response.headers.entries()) };
      check(result, `bytes ${range[1]}-${range[2]}/${totalSize}`);
      if (!response.body) throw new Error('附件下载连接未返回内容');
      reader = response.body.getReader();
      const body = new Uint8Array(size); let offset = 0;
      for (;;) {
        const part = await reader.read(); if (part.done) break;
        if (offset + part.value.length > size) throw new Error('附件下载超出分片大小');
        body.set(part.value, offset); offset += part.value.length;
      }
      if (offset !== size) throw new Error('附件下载分片大小不一致');
      return { ...result, body };
    } finally {
      clearTimeout(timer); controller.abort();
      await reader?.cancel().catch(() => {}); reader?.releaseLock();
    }
  };
}

/** Desktop uses its built-in HTTPS stream so signed URLs also work without browser CORS. */
export function desktopRanges(https: typeof import('node:https'), totalSize: number): Request {
  const read = (url: string, headers: Record<string, string>, redirects = 0): Promise<ResponseData> => new Promise((resolve, reject) => {
    const range = /^bytes=(\d+)-(\d+)$/.exec(headers.Range ?? '');
    const size = range ? Number(range[2]) - Number(range[1]) + 1 : 0;
    if (!range || !Number.isSafeInteger(size) || size <= 0 || size > 4 * 1048576 || Number(range[2]) >= totalSize
      || new URL(url).protocol !== 'https:') { reject(new Error('下载分片范围有误')); return; }
    const request = https.get(url, { headers }, response => {
      const responseHeaders = Object.fromEntries(Object.entries(response.headers).filter(([, value]) => value !== undefined)
        .map(([name, value]) => [name, Array.isArray(value) ? value.join(', ') : value!]));
      if ([301, 302, 303, 307, 308].includes(response.statusCode ?? 0) && response.headers.location) {
        response.destroy();
        if (redirects >= 5) { reject(new Error('附件下载重定向过多')); return; }
        const next = new URL(response.headers.location, url);
        if (next.protocol !== 'https:') { reject(new Error('附件下载地址必须使用 HTTPS')); return; }
        const forwarded = { ...headers };
        if (next.origin !== new URL(url).origin) for (const name of Object.keys(forwarded)) {
          if (['cookie', 'authorization', 'proxy-authorization'].includes(name.toLowerCase())) delete forwarded[name];
        }
        resolve(read(next.toString(), forwarded, redirects + 1)); return;
      }
      try { check({ status: response.statusCode ?? 0, headers: responseHeaders }, `bytes ${range[1]}-${range[2]}/${totalSize}`); }
      catch (error) { response.destroy(); reject(error); return; }
      const body = new Uint8Array(size); let offset = 0;
      response.on('data', (chunk: Uint8Array) => {
        if (offset + chunk.length > size) { response.destroy(); reject(new Error('附件下载超出分片大小')); return; }
        body.set(chunk, offset); offset += chunk.length;
      });
      response.on('end', () => {
        if (offset !== size) reject(new Error('附件下载分片大小不一致'));
        else resolve({ status: response.statusCode!, headers: responseHeaders, body });
      });
      response.on('error', reject);
      response.on('aborted', () => reject(new Error('附件下载连接已中断')));
    });
    request.setTimeout(60000, () => request.destroy(new Error('附件下载连接超时')));
    request.on('error', reject);
  });
  return async (url, method = 'GET', headers = {}) => {
    if (method !== 'GET') throw new Error('附件分段请求有误');
    return read(url, headers);
  };
}
