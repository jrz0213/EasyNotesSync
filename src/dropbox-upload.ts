import type { Request, ResponseData } from './network';
import type { FileSource } from './file-io';
import { dropboxContentHash, DROPBOX_CHUNK } from './dropbox-content-hash';

export { DROPBOX_CHUNK } from './dropbox-content-hash';
export interface DropboxUploadSession { id: string; offset: number; oid: string; size: number; path: string }
export class DropboxSessionNotFound extends Error {
  constructor() { super('Dropbox 上传会话已失效，重试时将重新检查文件并上传'); }
}
const asciiJson = (value: unknown) => JSON.stringify(value).replace(/[\u007f-\uffff]/g, character => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`);
function payload(response: ResponseData) {
  try { const data = JSON.parse(new TextDecoder().decode(response.body)); if (data && typeof data === 'object' && !Array.isArray(data)) return data as Record<string, unknown>; } catch { /* sanitized below */ }
  throw new Error('Dropbox 上传响应有误');
}
function validPath(path: string) {
  return path.startsWith('/') && path.length <= 2000 && !path.endsWith('/') && !/[\x00-\x1f\\]/.test(path)
    && !path.split('/').some((part, index) => index > 0 && (!part || part === '.' || part === '..'));
}
function correctOffset(value: unknown, depth = 0): number | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value) || depth > 4) return undefined;
  const data = value as Record<string, unknown>;
  if (data['.tag'] === 'incorrect_offset' && Number.isSafeInteger(data.correct_offset)) return data.correct_offset as number;
  for (const child of Object.values(data)) { const found = correctOffset(child, depth + 1); if (found !== undefined) return found; }
  return undefined;
}

/** Upload bounded segments into one Dropbox file; persist the session in protected storage. */
export async function uploadDropboxSession(send: Request, token: string, path: string, source: FileSource,
  checkpoint: () => Promise<void>, save: (session: DropboxUploadSession) => Promise<void>,
  progress: (completed: number) => Promise<void> = async () => {}, resume?: DropboxUploadSession) {
  if (!token || !validPath(path) || !Number.isSafeInteger(source.size) || source.size < 0 || !/^[a-f0-9]{64}$/.test(source.oid)) throw new Error('Dropbox 上传信息有误');
  const request = async (endpoint: 'start' | 'append_v2' | 'finish', arg: object, bytes: Uint8Array) => {
    await checkpoint(); let response: ResponseData;
    try { response = await send(`https://content.dropboxapi.com/2/files/upload_session/${endpoint}`, 'POST',
      { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream', 'Dropbox-API-Arg': asciiJson(arg) }, bytes); }
    catch { throw new Error('Dropbox 上传结果未知，请检查后重试'); }
    await checkpoint();
    if (response.status === 409 && endpoint !== 'start') {
      const error = payload(response).error as { '.tag'?: string; lookup_failed?: { '.tag'?: string } } | undefined;
      const tag = endpoint === 'append_v2' ? error?.['.tag']
        : error?.['.tag'] === 'lookup_failed' ? error.lookup_failed?.['.tag'] : undefined;
      if (tag === 'not_found') throw new DropboxSessionNotFound();
    }
    return response;
  };
  let session: DropboxUploadSession;
  let singleBlockHash: string | undefined;
  if (resume) {
    if (!resume.id || resume.path !== path || resume.oid !== source.oid || resume.size !== source.size
      || !Number.isSafeInteger(resume.offset) || resume.offset < 0 || resume.offset > source.size) throw new Error('Dropbox 上传记录与文件不一致');
    session = { ...resume };
  } else {
    const { size, oid } = source;
    let initialBytes: Uint8Array = new Uint8Array();
    if (source.size <= DROPBOX_CHUNK) {
      singleBlockHash = await dropboxContentHash(source, checkpoint, async (_start, _end, bytes) => { initialBytes = bytes; });
    }
    const response = await request('start', { close: false }, initialBytes);
    if (response.status !== 200) throw new Error(`Dropbox 上传会话创建失败（${response.status}）`);
    const id = payload(response).session_id;
    if (typeof id !== 'string' || !id || id.length > 4096) throw new Error('Dropbox 上传会话信息有误');
    session = { id, offset: initialBytes.length, oid, size, path };
    await save({ ...session });
  }
  await progress(session.offset);
  if (source.size !== session.size || source.oid !== session.oid) throw new Error('Dropbox 上传文件已变化');
  const expectedHash = singleBlockHash ?? await dropboxContentHash(source, checkpoint, async (start, end, bytes) => {
    if (end <= session.offset) return;
    const offset = session.offset;
    const response = await request('append_v2', { cursor: { session_id: session.id, offset }, close: false }, bytes.subarray(offset - start));
    if (response.status !== 200) {
      const accepted = response.status === 409 ? correctOffset(payload(response)) : undefined;
      if (accepted !== end) throw new Error(`Dropbox 上传分段失败（${response.status}），请检查后重试`);
    }
    session.offset = end; await save({ ...session }); await progress(end);
  });
  const response = await request('finish', { cursor: { session_id: session.id, offset: session.size },
    commit: { path, mode: 'add', autorename: false, mute: true } }, new Uint8Array());
  if (response.status !== 200) throw new Error(`Dropbox 上传完成状态未知（${response.status}），请检查云端文件`);
  const result = payload(response);
  if (typeof result.id !== 'string' || !result.id || result.size !== source.size || typeof result.path_display !== 'string'
    || result.path_display.toLowerCase() !== path.toLowerCase()) throw new Error('Dropbox 上传结果不完整，请检查云端文件');
  if (typeof result.content_hash !== 'string' || !/^[a-f0-9]{64}$/.test(result.content_hash)) throw new Error('Dropbox 上传校验信息缺失，请检查云端文件');
  if (expectedHash !== result.content_hash) throw new Error('Dropbox 上传文件校验失败，请检查云端文件');
  return { id: result.id, size: source.size };
}
