import { FILE_CHUNK, type FileSource } from './file-io';
import createHash from 'sha.js';
import { privateUploadSnapshot } from './private-upload';
import type { TransferProgress } from './transfers';

export type StreamUpload = (url: string, headers: Record<string, string>, source: FileSource,
  progress: (completed: number, details?: TransferProgress) => Promise<void>) => Promise<void>;
// The mobile WebView must materialize a Blob. Very large Blobs can fail or
// exhaust device storage even though the JavaScript heap stays small.
export const MAX_BROWSER_LFS_UPLOAD = 256 * 1048576;

/** Browser-backed upload avoids sending the whole file over the native bridge. */
export function browserLfsUpload(resource: (oid: string) => string, checkpoint: () => Promise<void>,
  isPaused: () => boolean, isStopped: () => boolean, fetcher: typeof fetch = fetch,
  selectFile?: (source: FileSource) => Promise<Blob | null>): StreamUpload {
  return async (url, supplied, source, progress) => {
    if (new URL(url).protocol !== 'https:') throw new Error('附件上传地址必须使用 HTTPS');
    if (!/^[a-f0-9]{64}$/.test(source.oid)) throw new Error('附件校验值无效');
    if (source.requiresSelection && !selectFile) throw new Error('缺少附件原文件，请使用电脑端上传');
    const headers = { ...supplied };
    for (const name of Object.keys(headers)) {
      const lower = name.toLowerCase();
      if (lower === 'content-length') {
        if (headers[name] !== String(source.size)) throw new Error('附件上传长度不一致');
        delete headers[name]; // The browser supplies the Blob length.
      } else if (['transfer-encoding', 'host', 'cookie', 'origin'].includes(lower)) {
        throw new Error('附件上传请求头不受支持');
      }
    }
    if (!Object.keys(headers).some(name => name.toLowerCase() === 'content-type')) headers['Content-Type'] = 'application/octet-stream';
    await checkpoint();
    let body: Blob; let cleanup: (() => Promise<void>) | undefined;
    if (source.size > MAX_BROWSER_LFS_UPLOAD) {
      const selected = source.requiresSelection ? await selectFile!(source) : source;
      if (!selected) throw new Error('已取消选择附件，请重新同步');
      if (selected.size !== source.size) throw new Error('附件大小不一致，请重新同步');
      const snapshot = await privateUploadSnapshot(selected, source.oid, checkpoint, undefined, undefined,
        loaded => progress(0, { phase: '复制并校验', loaded, total: source.size, phaseOnly: true }));
      body = snapshot.file; cleanup = snapshot.cleanup;
    } else {
      try {
        const local = await fetcher(resource(source.oid), { cache: 'no-store' });
        if (!local.ok) throw new Error('资源读取失败');
        body = await local.blob();
      } catch { throw new Error('当前设备无法读取待上传附件，请检查可用空间或使用电脑端上传'); }
    }
    try {
    if (body.size !== source.size) throw new Error(source.size > MAX_BROWSER_LFS_UPLOAD ? '选择的文件大小不一致，请选择原文件' : '附件读取长度不一致');
    const digest = createHash('sha256');
    for (let start = 0; !cleanup && start < body.size; start += FILE_CHUNK) {
      await checkpoint();
      digest.update(new Uint8Array(await body.slice(start, start + FILE_CHUNK).arrayBuffer()));
    }
    if (!cleanup && digest.digest('hex') !== source.oid) throw new Error('附件上传前校验失败，请重试');
    await progress(0, { phase: '上传中', phaseOnly: true });
    for (;;) {
      await checkpoint();
      const controller = new AbortController(); let paused = false;
      const monitor = setInterval(() => {
        if (isPaused() || isStopped()) { paused = true; controller.abort(); }
      }, 200);
      try {
        const result = await fetcher(url, { method: 'PUT', headers, body, redirect: 'error', credentials: 'omit', signal: controller.signal });
        if (!result.ok) throw new Error(`附件上传失败（${result.status}），稍后可重试`);
        await checkpoint(); await progress(source.size); return;
      } catch (error) {
        if (paused) { await checkpoint(); continue; }
        if (error instanceof TypeError) throw new Error('上传连接失败，或附件服务器不允许此设备直接上传；请检查网络或使用电脑端重试');
        throw error;
      } finally { clearInterval(monitor); }
    }
    } finally { if (cleanup) await cleanup(); }
  };
}

/** Git LFS basic uploads are a single PUT; a retry restarts the object. */
export function desktopLfsUpload(https: typeof import('node:https')): StreamUpload {
  return async (url, supplied, source, progress) => {
    if (new URL(url).protocol !== 'https:') throw new Error('附件上传地址必须使用 HTTPS');
    const headers = { ...supplied };
    const length = Object.keys(headers).find(name => name.toLowerCase() === 'content-length');
    if (length && headers[length] !== String(source.size)) throw new Error('附件上传长度不一致');
    if (Object.keys(headers).some(name => name.toLowerCase() === 'transfer-encoding')) throw new Error('附件上传请求头不受支持');
    if (!length) headers['Content-Length'] = String(source.size);
    if (!Object.keys(headers).some(name => name.toLowerCase() === 'content-type')) headers['Content-Type'] = 'application/octet-stream';
    let request: import('node:http').ClientRequest | undefined;
    const response = new Promise<void>((resolve, reject) => {
      request = https.request(url, { method: 'PUT', headers }, result => {
        const status = result.statusCode ?? 0;
        result.resume();
        result.on('error', reject);
        result.on('aborted', () => reject(new Error('附件服务器中断了响应，请重试')));
        result.on('end', () => status >= 200 && status < 300 ? resolve() : reject(new Error(`附件上传失败（${status}），稍后可重试`)));
      });
      request.on('error', reject);
      request.setTimeout(60000, () => request?.destroy(new Error('附件上传连接超时，请重试')));
    });
    // Attach a handler immediately; the request can fail while a file chunk is read.
    void response.catch(() => {});
    try {
      for (let start = 0; start < source.size; start += FILE_CHUNK) {
        const chunk = await Promise.race([source.read(start, Math.min(start + FILE_CHUNK, source.size)), response.then(() => { throw new Error('附件服务器提前结束上传'); })]);
        if (chunk.length !== Math.min(FILE_CHUNK, source.size - start)) throw new Error('附件读取长度不一致');
        await Promise.race([new Promise<void>((resolve, reject) => request!.write(chunk, error => error ? reject(error) : resolve())), response.then(() => { throw new Error('附件服务器提前结束上传'); })]);
        await progress(start + chunk.length);
      }
      request!.end();
      await response;
    } catch (error) {
      request?.destroy();
      throw error;
    }
  };
}
