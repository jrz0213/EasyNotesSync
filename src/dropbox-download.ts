import type { FileStore } from './file-io';

export interface DropboxDownloadMetadata { id: string; rev: string; size: number; oid: string }

/** Downloads a fixed Dropbox revision into an internal staging path; FileStore verifies SHA-256. */
export async function downloadDropboxFile(store: FileStore, stagingPath: string, token: string, metadata: DropboxDownloadMetadata,
  checkpoint: () => Promise<void>, progress: (completed: number) => Promise<void>, fetcher: typeof fetch = fetch,
  network: (read: () => Promise<Uint8Array>) => Promise<Uint8Array> = read => read()) {
  if (!stagingPath.startsWith('.easy-github/') || stagingPath.includes('\\') || stagingPath.split('/').some(part => !part || part === '.' || part === '..')
    || !token || typeof metadata.id !== 'string' || !metadata.id || typeof metadata.rev !== 'string' || !/^[a-z0-9_-]{1,512}$/i.test(metadata.rev)
    || !Number.isSafeInteger(metadata.size) || metadata.size < 0 || !/^[a-f0-9]{64}$/.test(metadata.oid))
    throw new Error('Dropbox 下载信息有误');
  return store.download(stagingPath, metadata.size, metadata.oid, async (start, end) => {
    await checkpoint();
    const bytes = await network(async () => {
      const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 60000);
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      try {
        let response: Response;
        try {
          response = await fetcher('https://content.dropboxapi.com/2/files/download', {
            method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Dropbox-API-Arg': JSON.stringify({ path: `rev:${metadata.rev}` }), Range: `bytes=${start}-${end - 1}` },
            signal: controller.signal, credentials: 'omit', redirect: 'error', cache: 'no-store',
          });
        } catch { throw new Error('Dropbox 下载请求失败，请检查网络后重试'); }
        if (response.status !== 206 || response.headers.get('content-range') !== `bytes ${start}-${end - 1}/${metadata.size}`)
          throw new Error('Dropbox 未返回正确的下载分段');
        let result: { id?: unknown; rev?: unknown; size?: unknown };
        try { result = JSON.parse(response.headers.get('dropbox-api-result') ?? ''); } catch { throw new Error('Dropbox 下载版本信息有误'); }
        if (result.id !== metadata.id || result.rev !== metadata.rev || result.size !== metadata.size) throw new Error('Dropbox 远端文件版本已变化');
        if (!response.body) throw new Error('Dropbox 下载连接未返回内容');
        reader = response.body.getReader(); const data = new Uint8Array(end - start); let offset = 0;
        for (;;) {
          const chunk = await reader.read(); if (chunk.done) break;
          if (offset + chunk.value.length > data.length) throw new Error('Dropbox 下载分段超出预期大小');
          data.set(chunk.value, offset); offset += chunk.value.length;
        }
        if (offset !== data.length) throw new Error('Dropbox 下载分段大小不一致');
        return data;
      } finally {
        clearTimeout(timer); controller.abort(); await reader?.cancel().catch(() => {}); reader?.releaseLock();
      }
    });
    await checkpoint();
    return bytes;
  }, progress);
}
