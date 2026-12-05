import type { Request } from './network';
import type { FileStore } from './file-io';
import { oneDriveTransferUrl } from './onedrive-transfer-url';

interface DownloadLink { url: string; size: number; etag: string }

export function validateOneDriveDownloadUrl(raw: string): URL {
  return oneDriveTransferUrl(raw, 'OneDrive 下载地址有误');
}

export async function downloadOneDriveFile(store: FileStore, path: string, size: number, oid: string,
  getLink: () => Promise<DownloadLink>, send: Request, checkpoint: () => Promise<void>, progress: (completed: number) => Promise<void>) {
  await checkpoint(); let link = await getLink(); await checkpoint();
  if (size > 0) validateOneDriveDownloadUrl(link.url);
  if (link.size !== size || !link.etag) throw new Error('OneDrive 远端文件大小或版本有误');
  const version = link.etag;
  return store.download(path, size, oid, async (start, end) => {
    const part = async () => {
      await checkpoint();
      let response;
      try { response = await send(link.url, 'GET', { Range: `bytes=${start}-${end - 1}` }); }
      catch (error) {
        const status = (error as { status?: number })?.status;
        if (status === 401 || status === 403) throw Object.assign(new Error('OneDrive 下载地址已过期'), { status });
        throw new Error('OneDrive 下载请求失败，请检查网络后重试');
      }
      await checkpoint();
      if (response.status === 401 || response.status === 403) throw Object.assign(new Error('OneDrive 下载地址已过期'), { status: response.status });
      const range = Object.entries(response.headers).find(([name]) => name.toLowerCase() === 'content-range')?.[1];
      if (response.status !== 206 || range !== `bytes ${start}-${end - 1}/${size}` || response.body.length !== end - start)
        throw new Error('OneDrive 下载分片有误，请重试');
      return response.body;
    };
    try { return await part(); }
    catch (error) {
      if (![401, 403].includes((error as { status?: number })?.status ?? 0)) throw error;
      await checkpoint(); link = await getLink(); await checkpoint(); validateOneDriveDownloadUrl(link.url);
      if (link.size !== size || link.etag !== version) throw new Error('OneDrive 远端文件版本发生变化，请重新同步');
      return part();
    }
  }, progress);
}
