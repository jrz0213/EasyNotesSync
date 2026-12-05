
export interface ResponseData { status: number; headers: Record<string, string>; body: Uint8Array }
export type Request = (url: string, method?: string, headers?: Record<string, string>, body?: Uint8Array | string) => Promise<ResponseData>;

/** Avoid duplicating complete request buffers while never exposing adjacent bytes. */
export function requestBody(bytes: Uint8Array): ArrayBuffer {
  if (bytes.buffer instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) return bytes.buffer;
  return new Uint8Array(bytes).buffer;
}

export function gitHttp(send: Request, repositoryUrl?: string) {
  return { request: async (options: { url: string; method?: string; headers?: Record<string, string>; body?: AsyncIterable<Uint8Array> }) => {
    if (repositoryUrl) {
      const expected = new URL(repositoryUrl);
      const target = new URL(options.url);
      if (target.origin !== expected.origin || !target.pathname.startsWith(expected.pathname + '/')) {
        throw new Error('Git 请求地址与当前仓库不一致，请检查连接设置');
      }
    }
    let body: Uint8Array | undefined;
    if (options.body) {
      const chunks: Uint8Array[] = [];
      for await (const chunk of options.body) chunks.push(chunk);
      if (chunks.length === 1) body = chunks[0];
      else {
        body = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
        let offset = 0;
        for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.length; }
      }
    }
    const response = await send(options.url, options.method, options.headers, body);
    return { url: options.url, method: options.method ?? 'GET', statusCode: response.status,
      statusMessage: String(response.status), headers: response.headers,
      body: (async function* () { yield response.body; })() };
  } };
}

export function decodeJson<T>(response: ResponseData, service = 'GitHub'): T {
  const text = new TextDecoder().decode(response.body);
  if (response.status < 200 || response.status >= 300) {
    if (response.status === 401) throw new Error(`登录已过期或凭据无效，请重新连接 ${service}`);
    if (response.status === 403) throw new Error(`${service} 拒绝访问，请检查授权范围或接口调用额度`);
    throw new Error(`请求失败（${response.status}），请检查仓库权限和网络连接`);
  }
  return text ? JSON.parse(text) as T : {} as T;
}
