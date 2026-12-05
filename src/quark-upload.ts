import type { Request } from './network';

/** Do not add Content-Type: Quark's signed OSS request may exclude it. */
export function browserQuarkUpload(fetcher: typeof fetch = fetch): Request {
  return async (url, method = 'PUT', supplied = {}, body) => {
    if (new URL(url).protocol !== 'https:') throw new Error('附件上传地址必须使用 HTTPS');
    if (method !== 'PUT' || !(body instanceof Uint8Array)) throw new Error('附件上传请求有误');
    const headers = { ...supplied };
    for (const name of Object.keys(headers)) {
      const lower = name.toLowerCase();
      if (lower === 'content-length') {
        if (headers[name] !== String(body.length)) throw new Error('附件上传长度不一致');
        delete headers[name];
      } else if (['host', 'cookie', 'origin', 'transfer-encoding'].includes(lower)) throw new Error('附件上传请求头不受支持');
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 120000);
    try {
      const response = await fetcher(url, { method, headers, body: body as BodyInit,
        credentials: 'omit', redirect: 'error', signal: controller.signal });
      return { status: response.status, headers: Object.fromEntries(response.headers.entries()), body: new Uint8Array() };
    } catch { throw new Error('夸克附件上传连接失败，请检查网络后重试'); }
    finally { clearTimeout(timer); }
  };
}
