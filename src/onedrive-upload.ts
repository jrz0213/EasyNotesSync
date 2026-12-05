import type { Request, ResponseData } from './network';
import type { FileSource } from './file-io';
import { oneDriveTransferUrl } from './onedrive-transfer-url';

// Microsoft requires every non-final fragment to be a multiple of 320 KiB.
const ALIGNMENT = 320 * 1024;
export const ONEDRIVE_CHUNK = 10 * ALIGNMENT;
export class OneDriveUploadExpiredError extends Error {
  constructor() { super('OneDrive 上传会话已过期，请检查云端后重试'); }
}
export class OneDriveUploadConflictError extends Error {
  constructor() { super('OneDrive 存在同名文件，请检查后重试'); }
}

function payload(response: ResponseData): Record<string, unknown> {
  try {
    const value = JSON.parse(new TextDecoder().decode(response.body));
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch { /* Return a generic error without exposing the preauthorized URL. */ }
  throw new Error('OneDrive 上传响应有误');
}

function missingRange(data: Record<string, unknown>, size: number): { start: number; end: number; hasLater: boolean } {
  const ranges = data.nextExpectedRanges;
  if (!Array.isArray(ranges) || !ranges.length) throw new Error('OneDrive 上传进度有误，请重新检查');
  const parsed = ranges.map(value => {
    const match = typeof value === 'string' ? /^(\d+)-(\d*)$/.exec(value) : null;
    if (!match) throw new Error('OneDrive 上传进度有误，请重新检查');
    const start = Number(match[1]);
    const end = match[2] ? Number(match[2]) + 1 : size;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= end || end > size
      || start % ALIGNMENT !== 0 || (end !== size && end % ALIGNMENT !== 0))
      throw new Error('OneDrive 上传进度有误，请重新检查');
    return { start, end };
  }).sort((a, b) => a.start - b.start);
  if (parsed.some((range, index) => index > 0 && parsed[index - 1].end > range.start))
    throw new Error('OneDrive 上传进度有误，请重新检查');
  return { ...parsed[0], hasLater: parsed.length > 1 };
}

export function validateOneDriveUploadUrl(sessionUrl: string): URL {
  return oneDriveTransferUrl(sessionUrl, 'OneDrive 上传地址有误');
}

/** Transfer an existing preauthorized session. The URL is a secret and must not be logged. */
export async function uploadOneDriveSession(send: Request, sessionUrl: string, source: FileSource,
  checkpoint: () => Promise<void>, progress: (completed: number) => Promise<void> = async () => {}, partLimit = ONEDRIVE_CHUNK) {
  const address = validateOneDriveUploadUrl(sessionUrl);
  if (!Number.isSafeInteger(source.size) || source.size <= 0) throw new Error('OneDrive 上传文件大小有误');
  if (!Number.isFinite(partLimit) || partLimit < ALIGNMENT) throw new Error('OneDrive 分段大小有误');
  const partSize = Math.floor(Math.min(partLimit, 50 * 1048576) / ALIGNMENT) * ALIGNMENT;
  const request: Request = async (...args) => {
    try { return await send(...args); } catch { throw new Error('OneDrive 上传请求失败，请检查网络后重试'); }
  };
  await checkpoint();
  const status = await request(address.href, 'GET');
  await checkpoint();
  if (status.status === 404) throw new OneDriveUploadExpiredError();
  if (status.status !== 200) throw new Error(`OneDrive 上传进度读取失败（${status.status}）`);
  let range = missingRange(payload(status), source.size);
  let start = range.start;
  let rejected = 0;
  await progress(start);
  while (start < source.size) {
    await checkpoint();
    const end = Math.min(start + partSize, range.end);
    const bytes = await source.read(start, end);
    await checkpoint();
    if (bytes.length !== end - start) throw new Error('OneDrive 文件读取长度不一致');
    const response = await request(address.href, 'PUT', { 'Content-Length': String(bytes.length),
      'Content-Range': `bytes ${start}-${end - 1}/${source.size}`, 'Content-Type': 'application/octet-stream' }, bytes);
    await checkpoint();
    if (response.status === 404) throw new OneDriveUploadExpiredError();
    if (response.status === 416) {
      if (++rejected > 3) throw new Error('OneDrive 上传进度反复不一致，请重试');
      const current = await request(address.href, 'GET'); await checkpoint();
      if (current.status === 404) throw new OneDriveUploadExpiredError();
      if (current.status !== 200) throw new Error(`OneDrive 上传进度读取失败（${current.status}）`);
      const next = missingRange(payload(current), source.size);
      if (next.start !== start && next.start < end) throw new Error('OneDrive 上传进度有误，请重新检查');
      if (next.start !== start) { range = next; start = next.start; rejected = 0; await progress(start); }
      else range = next;
      continue;
    }
    if (response.status === 202) {
      const next = missingRange(payload(response), source.size);
      if (next.start < end) throw new Error('OneDrive 上传进度有误，请重新检查');
      range = next; start = next.start; rejected = 0; await progress(start); continue;
    }
    if (response.status === 409) throw new OneDriveUploadConflictError();
    if (response.status !== 200 && response.status !== 201) throw new Error(`OneDrive 分段上传失败（${response.status}）`);
    const result = payload(response);
    if (end !== range.end || range.hasLater || typeof result.id !== 'string' || !result.id || result.size !== source.size)
      throw new Error('OneDrive 上传结果不完整，请检查云端文件');
    await progress(source.size); return { id: result.id };
  }
  throw new Error('OneDrive 上传结果不完整，请检查云端文件');
}
